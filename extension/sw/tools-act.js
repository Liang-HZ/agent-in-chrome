// 页面交互动作工具处理器（click、hover、set_value、type_text、press_key、scroll、upload_file）

import { DOM_SETTLE_MAX_MS, POST_ACTION_REACTION_MS, armActionSettle, parseSnapshotMode, scanDialogsDiff, settleAfterAction, settleDom, stopActionSettle } from "./dialogs-and-settle.js";
import { pendingSpawnStatus, withTarget } from "./tabs-and-groups.js";
import { KEYS, aim, batchSettleTargets, cdpClearHit, cdpElementInfo, cdpResolveNode, cdpSetValue, clearStamp, clickAt, clickVerified, clickVerifiedNode, fastBatchResolveFrame0Fields, focusForKeys, handleFromRef, keySpec, modMask, parseNodeRef, parseRef, redactIfSecret, resolveRoleName, resolveSelector, resolveTarget, scrollTarget, tryTightOverlayFocus } from "./geometry-and-hit.js";
import { cdp, cdpSession, cursorPulse, cursorTo, ensureInteractive, grabMarkedElement, holdOopifSessions, inAllFrames, inFrame, nodeSendTarget, noteClickSpawn, releaseOopifSessions } from "./cdp-core.js";
import { attachActionSnapshot, capturePostActionSnapshot } from "./tools-read.js";
import { lastNav, markTabDirty, nap, sessions, tabOwner, tabsOf } from "./state.js";
import { markFileInputInPage, readFileInputInPage } from "./injected-page.js";

// ------------------------------------------------------------------- 工具集

async function dispatchSelectAll(send, { deleteSelection = false } = {}) {
  const cmds = [
    send("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      modifiers: 4,
      key: "a",
      code: "KeyA",
      windowsVirtualKeyCode: 65,
      nativeVirtualKeyCode: 65,
      commands: ["selectAll"],
    }),
    send("Input.dispatchKeyEvent", {
      type: "keyUp",
      modifiers: 4,
      key: "a",
      code: "KeyA",
      windowsVirtualKeyCode: 65,
    }),
  ];
  if (deleteSelection) {
    cmds.push(
      send("Input.dispatchKeyEvent", {
        type: "rawKeyDown",
        key: "Delete",
        code: "Delete",
        windowsVirtualKeyCode: 46,
        nativeVirtualKeyCode: 46,
        commands: ["delete"],
      }),
      send("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: "Delete",
        code: "Delete",
        windowsVirtualKeyCode: 46,
      })
    );
  }
  await Promise.all(cmds);
}

function snapshotOwnedTabIds(sid) {
  const s = new Set();
  for (const [tid, owner] of tabOwner.entries()) {
    if (owner === sid) s.add(tid);
  }
  return s;
}

async function collectCausalOpenedTabs(sid, ownedBefore, { openerTabId = null, sinceAt = 0 } = {}) {
  await Promise.resolve();
  const deadlineWindowOpen = Date.now() + 250;
  const deadlineClickOnly = Date.now() + 80;
  for (;;) {
    let found = false;
    for (const [tid, owner] of tabOwner.entries()) {
      if (owner === sid && !ownedBefore.has(tid)) {
        found = true;
        break;
      }
    }
    const pending = pendingSpawnStatus(sid, openerTabId, sinceAt);
    if (!pending) break;
    const cap = pending === "click" && !found ? deadlineClickOnly : deadlineWindowOpen;
    if (Date.now() >= cap) break;
    await nap(10);
  }
  const newIds = [];
  for (const [tid, owner] of tabOwner.entries()) {
    if (owner === sid && !ownedBefore.has(tid)) newIds.push(tid);
  }
  if (!newIds.length) return [];
  const sessMap = new Map(tabsOf(sessions.get(sid)).map((t) => [t.tabId, t]));
  const tabs = await Promise.all(newIds.map((tid) => chrome.tabs.get(tid).catch(() => null)));
  const out = [];
  for (let i = 0; i < newIds.length; i++) {
    const tid = newIds[i];
    if (tabOwner.get(tid) !== sid) continue;
    const t = tabs[i];
    const rec = sessMap.get(tid);
    if (!t && !rec) continue;
    out.push({
      tabId: tid,
      url: String(t?.pendingUrl || t?.url || rec?.url || ""),
      title: String(t?.title || rec?.title || ""),
    });
  }
  return out;
}

function normalizeSubmitArg(submit, verb = "设值") {
  if (submit === undefined || submit === null || submit === false) return null;
  if (typeof submit === "string") {
    const s = submit.trim();
    if (!s) throw new Error(`submit 不能为空字符串，什么都没${verb}。`);
    if (parseRef(s) || parseNodeRef(s)) return { ref: s };
    return { selector: s };
  }
  if (typeof submit === "object" && !Array.isArray(submit)) {
    const hasRef = submit.ref !== undefined && submit.ref !== null && String(submit.ref).trim() !== "";
    const hasSel = submit.selector !== undefined && submit.selector !== null && String(submit.selector).trim() !== "";
    const hasRole = submit.role !== undefined && submit.role !== null && String(submit.role).trim() !== "";
    const hasName = submit.name !== undefined && submit.name !== null && String(submit.name).trim() !== "";
    const given = [hasRef ? "ref" : null, hasSel ? "selector" : null, hasRole || hasName ? "role/name" : null].filter(Boolean);
    if (given.length !== 1) {
      throw new Error(`submit 对象必须且只能指定 ref、selector 或 role/name 之一，什么都没${verb}。`);
    }
    return {
      ...(hasRef ? { ref: String(submit.ref).trim() } : {}),
      ...(hasSel ? { selector: String(submit.selector).trim() } : {}),
      ...(hasRole ? { role: submit.role } : {}),
      ...(hasName ? { name: submit.name } : {}),
    };
  }
  throw new Error(`submit 必须是 ref / CSS selector 字符串，或含 { ref | selector | role, name } 的对象，什么都没${verb}。`);
}

async function runSubmitClick(tabId, sid, submitTarget, { force = false, keepObserver = false } = {}) {
  const ownedBefore = snapshotOwnedTabIds(sid);
  const clickStartedAt = Date.now();
  const navBefore = lastNav.get(tabId) || 0;
  const subHeld = submitTarget.ref && parseNodeRef(submitTarget.ref)?.targetId ? await holdOopifSessions(tabId) : null;
  let baseline = null;
  let settleCleaned = true;
  try {
    const { cx, cy, what, info, target, backendNodeId, hitCtx } = await aim(
      tabId,
      { ...submitTarget, force: !!force },
      "提交"
    );
    if (!hitCtx?.sessionId) cursorTo(tabId, cx, cy, "click", "提交");
    let cleaned = false;
    try {
      await ensureInteractive(tabId);
      if (keepObserver) {
        baseline = await armActionSettle(tabId);
        settleCleaned = !baseline.armed;
      }
      const opts = { button: "left", clickCount: 1, modifiers: 0 };
      noteClickSpawn(sid, tabId, { button: "left", mask: 0 });
      if (target && !force) {
        const p = parseRef(target);
        Object.assign(info, await clickVerified(tabId, p.frameId, p.idx, cx, cy, opts));
        cleaned = true;
      } else if (backendNodeId != null && !force) {
        Object.assign(info, await clickVerifiedNode(tabId, backendNodeId, cx, cy, opts, hitCtx));
        cleaned = true;
      } else {
        await clickAt(tabId, cx, cy, { ...opts, sessionId: hitCtx?.sessionId || null });
      }
    } finally {
      if (!cleaned && hitCtx?.mark) {
        await cdpClearHit(tabId, hitCtx.mark, { sessionId: hitCtx.sessionId || null }).catch(() => {});
      }
    }
    let settle = null;
    if (baseline) {
      try {
        settle = await settleAfterAction(tabId, POST_ACTION_REACTION_MS, baseline, {
          keepObserver,
          explicitSettle: false,
        });
        settleCleaned = !keepObserver;
      } catch {
        settleCleaned = true;
        await stopActionSettle(tabId);
      }
    }
    const openedTabs = await collectCausalOpenedTabs(sid, ownedBefore, {
      openerTabId: tabId,
      sinceAt: clickStartedAt,
    });
    const navigated = info.verified === "navigated" || !!settle?.navChanged || (lastNav.get(tabId) || 0) > navBefore;
    return {
      submitted: {
        clicked: what,
        at: [cx, cy],
        verified: info.verified || (force ? "forced" : "unknown"),
        ...(navigated ? { navigated: true } : {}),
        ...(openedTabs.length ? { openedTabs } : {}),
      },
      navTriggered: navigated,
      settleCleaned,
    };
  } finally {
    if (!keepObserver && !settleCleaned) await stopActionSettle(tabId);
    if (subHeld) await releaseOopifSessions(tabId);
  }
}

function isAtScrollEnd(pos, direction) {
  if (!pos) return false;
  if (direction === "down") return pos.ch > 0 && pos.y + pos.vh >= pos.ch - 1;
  if (direction === "up") return pos.y <= 0.5;
  if (direction === "right") return pos.cw > 0 && pos.x + pos.vw >= pos.cw - 1;
  return pos.x <= 0.5;
}


const actTools = {
  /*
   * 点击。
   *
   * 点完会顺手扫一遍浮层（scanDialogs，全程 CDP、不注入）：弹窗几乎都是「点了一下
   * 就冒出来」，在**动作发生的那一刻**就说出来，调用方才不用等到下一次主动
   * read_page 才发现。漏判模态弹窗的最常见形态正是这个——点开了却不知道自己点开了，
   * 接着去点底下的元素，然后收到一句读不懂的 occluded / offscreen。
   *
   * 只扫一趟（点完那一趟），不点前再扫一趟：基线在 dialogSeen 里跨调用存着。
   * 带进场动画的弹窗可能这一趟还没画出来，那时这里报不出，由下一次 read_page 的
   * activeDialog 兜住——工具描述里写明了这一点。
   */
  async click(
    { ref, selector, role, name, x, y, button = "left", clickCount = 1, modifiers, force = false, settleMs, snapshot, tabId: wantTab } = {},
    sid
  ) {
    const snapMode = parseSnapshotMode(snapshot);
    const tabId = await withTarget(sid, wantTab);
    const ownedBefore = snapshotOwnedTabIds(sid);
    const clickStartedAt = Date.now();
    // OOPIF 里的目标要整趟握着那条子会话：解析坐标、下发、事后验命中分散在下面好几步，
    // 中途会话没了就等于验不成，而验不成的样子和「页面导航了」一模一样
    const held = parseNodeRef(ref)?.targetId ? await holdOopifSessions(tabId) : null;
    const wantSettle = Math.min(DOM_SETTLE_MAX_MS, Math.max(0, Number(settleMs) || 0));
    const effSettle = wantSettle > 0 ? wantSettle : snapMode ? POST_ACTION_REACTION_MS : 0;
    let baseline = null;
    let settleCleaned = true;
    try {
      const { cx, cy, what, info, target, backendNodeId, hitCtx } = await aim(
        tabId,
        { ref, selector, role, name, x, y, force },
        "点"
      );
      // 尽早起步：后面还有 ensureInteractive 和装校验监听器两趟往返，
      // 箭头趁这段时间往目标滑，落差比放在下发前小。
      // OOPIF 里的坐标是帧内局部坐标，画在顶层页面上就是画错地方——那个箭头是给人看
      // 「刚才点了哪儿」的，指错比不画更糟，所以跨进程帧里干脆不画
      if (!hitCtx?.sessionId) cursorTo(tabId, cx, cy, "click", Number(clickCount) > 1 ? "双击" : "点击");
      // aim 已经在页面上打了见证记号（data-aic-hit + 一个监听器）。从这里往下**任何一条
      // 出口**都得把它摘掉，尤其是 ensureInteractive 抛出的那条（焦点模拟走不通时它抛）：
      // 那时记号和监听器就永久留在用户的页面上，页面自己的 CSS 选择器行为都可能跟着变。
      // hover 的顺序本来就是对的（先清再 ensure），click 这条以前是漏的。2026-09-02
      let cleaned = false;
      try {
        await ensureInteractive(tabId);
        if (effSettle > 0) {
          baseline = await armActionSettle(tabId);
          settleCleaned = !baseline.armed;
        }
        const opts = { button, clickCount: Number(clickCount), modifiers: modMask(modifiers) };
        // 这一下自带「在新标签页里打开」的语义时，先记一笔开窗意图再下发——那条路上
        // 浏览器不发 windowOpen、也不设 opener，事后没有任何东西能把新页绑回这次动作
        noteClickSpawn(sid, tabId, { button, mask: opts.modifiers });
        if (target && !force) {
          // 按 ref（含 selector 解析出来的那个）点才有「本该命中谁」可比对，裸坐标点击没有这个参照物
          const p = parseRef(target);
          const v = await clickVerified(tabId, p.frameId, p.idx, cx, cy, opts);
          Object.assign(info, v);
          cleaned = true; // 走校验的那两条自己会清（clickVerified* 内部的 cdpClearHit）
        } else if (backendNodeId != null && !force) {
          Object.assign(info, await clickVerifiedNode(tabId, backendNodeId, cx, cy, opts, hitCtx));
          cleaned = true;
        } else {
          await clickAt(tabId, cx, cy, { ...opts, sessionId: hitCtx?.sessionId || null });
        }
      } finally {
        if (!cleaned && hitCtx?.mark)
          await cdpClearHit(tabId, hitCtx.mark, { sessionId: hitCtx.sessionId || null }).catch(() => {});
      }
      let settle = null;
      let settleNote = null;
      if (effSettle > 0 && baseline) {
        try {
          settle = await settleAfterAction(tabId, effSettle, baseline, {
            keepObserver: !!snapMode,
            explicitSettle: wantSettle > 0,
          });
          settleCleaned = !snapMode;
        } catch (e) {
          settleCleaned = true;
          await stopActionSettle(tabId);
          if (wantSettle > 0) {
            settleNote = `沉降等待已降级（可能触发了导航或上下文销毁）：${String(e?.message || e)}`;
          }
        }
      }
      let snapRes = null;
      let dlg = null;
      if (snapMode) {
        snapRes = await capturePostActionSnapshot(tabId, sid, snapMode, {
          navTriggered: info.verified === "navigated" || !!settle?.navChanged,
        });
        settleCleaned = true;
        dlg = snapRes.snapshot?._dlg || (await scanDialogsDiff(tabId).catch(() => null));
      } else {
        dlg = await scanDialogsDiff(tabId);
      }
      const openedTabs = await collectCausalOpenedTabs(sid, ownedBefore, {
        openerTabId: tabId,
        sinceAt: clickStartedAt,
      });
      const fromPage = [
        "clicked",
        ...(dlg?.active ? ["activeDialog"] : []),
        ...(openedTabs.length ? ["openedTabs"] : []),
        ...(snapRes?.snapshot ? ["snapshot"] : []),
      ];
      return {
        clicked: what,
        at: [cx, cy],
        ...info,
        ...(openedTabs.length ? { openedTabs } : {}),
        ...(wantSettle > 0 && settle
          ? {
              settleMs: wantSettle,
              waitedMs: settle.waitedMs,
              domChanged: settle.domChanged,
              netTriggered: settle.netTriggered,
              navChanged: settle.navChanged,
              ...(settle.settled
                ? {}
                : {
                    settleWarning: `等到预算见底 DOM 还在变${settle.noisyFrames?.length ? `（${settle.noisyFrames.join("、")}）` : ""}。`,
                  }),
            }
          : {}),
        ...(settleNote ? { settleNote } : {}),
        ...(dlg?.active
          ? {
              ...(dlg.appeared ? { dialogAppeared: true } : {}),
              activeDialog: dlg.active,
            }
          : dlg?.dismissed
            ? { dialogDismissed: "刚才那一下把原来开着的浮层关掉了" }
            : {}),
        ...(snapRes
          ? snapRes.snapshot
            ? { snapshot: snapRes.snapshot }
            : { snapshot: null, snapshotError: snapRes.error }
          : {}),
        _fromPage: fromPage,
      };
    } finally {
      if (!settleCleaned) await stopActionSettle(tabId);
      if (held) await releaseOopifSessions(tabId);
    }
  },

  // 把鼠标移过去停住，不按下：一整类内容只有悬停才出现（顶栏下拉菜单、行尾操作按钮、tooltip）。
  // 走和 click 完全同一条寻址与校验管线，只是最后下发的是 mouseMoved 而不是 press+release。
  /**
   * 把鼠标移过去停住，不按下。
   *
   * 存在的理由：一整类内容只有悬停才出现——顶栏的下拉菜单、表格行尾的操作按钮、
   * 图表上的数值 tooltip、悬停才显形的「更多」。这些东西在 read_page 里根本不存在
   * （DOM 里还没有），模型看不见也就无从下手，实测的替代做法是转去 browser_eval
   * 手写 dispatchEvent('mouseover')——那是合成事件，:hover 伪类不生效，纯 CSS
   * 驱动的菜单一个都打不开，而且它「跑成功了」，看不出没生效。
   *
   * 走和 click 完全同一条寻址与校验管线（ref / selector / x-y、可操作性检查），
   * 只是最后下发的是 mouseMoved 而不是 press+release。
   */
  async hover({ ref, selector, role, name, x, y, force = false, settleMs, snapshot, tabId: wantTab } = {}, sid) {
    const snapMode = parseSnapshotMode(snapshot);
    const tabId = await withTarget(sid, wantTab);
    const held = parseNodeRef(ref)?.targetId ? await holdOopifSessions(tabId) : null;
    let baseline = null;
    let settleCleaned = true;
    try {
      const { cx, cy, what, info, hitCtx } = await aim(tabId, { ref, selector, role, name, x, y, force }, "悬停");
      const sessionId = hitCtx?.sessionId || null;
      if (!sessionId) cursorTo(tabId, cx, cy, "move", "悬停"); // 同 click：帧内坐标画在顶层就是指错
      await cdpClearHit(tabId, hitCtx?.mark, { sessionId });
      await ensureInteractive(tabId);
      if (settleMs === undefined) {
        baseline = await armActionSettle(tabId);
        settleCleaned = !baseline.armed;
      }
      // 有的站点认「先动到别处再动过来」才算一次真的进入（mouseenter 要有位置变化）。
      // 先在目标外面点一下位置，再移到目标上。两条一起发，顺序由 CDP 通道保证（同 clickAt）
      await Promise.all([
        cdpSession(tabId, sessionId, "Input.dispatchMouseEvent", { type: "mouseMoved", x: 0, y: 0, button: "none" }),
        cdpSession(tabId, sessionId, "Input.dispatchMouseEvent", { type: "mouseMoved", x: cx, y: cy, button: "none" }),
      ]);
      // 悬停出来的东西几乎都有过渡动画/延迟，移完立刻读会读到还没出现的状态——
      // 那正是「工具报成功、结果是错的」。
      //
      // 语义和 read_page / find 的同名参数**一致**：不是死等这么久，是「DOM 连续这么久
      // 没变才算稳」。同名异义是最坑的一种不一致——调用方按 read_page 的经验给一个 800，
      // 在 hover 上就变成实打实多花 800ms，而菜单早在 60ms 就画完了。
      // 上限同样是 DOM_SETTLE_MAX_MS。2026-09-02
      let settle = null;
      if (settleMs === undefined) {
        if (baseline) {
          try {
            settle = await settleAfterAction(tabId, 80, baseline, {
              keepObserver: !!snapMode,
              explicitSettle: false,
            });
            settleCleaned = !snapMode;
          } catch {
            settleCleaned = true;
            await stopActionSettle(tabId);
          }
        }
      } else {
        const wait = Math.min(DOM_SETTLE_MAX_MS, Math.max(0, Number(settleMs) || 0));
        settle = wait ? await settleDom(tabId, wait) : null;
      }
      const baseOut = {
        hovered: what,
        at: [cx, cy],
        // 报**真的等了多久**，不是要求等多久：DOM 早就安静时这一趟几乎不花时间
        waitedMs: settle ? settle.waitedMs : 0,
        ...(settle && !settle.settled
          ? { settleWarning: `等到预算见底 DOM 还在变${settle.noisyFrames?.length ? `（${settle.noisyFrames.join("、")}）` : ""}，读到的可能还是过渡中的状态。` }
          : {}),
        ...info,
        // 同 click 的 clicked：元素的可访问名/标签由页面写
        _fromPage: ["hovered"],
      };
      if (!snapMode) return baseOut;
      settleCleaned = true;
      return await attachActionSnapshot(tabId, sid, snapMode, baseOut, { navTriggered: !!settle?.navChanged });
    } finally {
      if (!settleCleaned) await stopActionSettle(tabId);
      if (held) await releaseOopifSessions(tabId);
    }
  },

  // 给表单控件设值——按控件类型选对机制，并且**设完回读校验**：checkbox / radio 与 ARIA 控件
  // 走真点击，select 按 value / 文本 / 序号匹配选项再派发 input+change，文本类走可信输入。
  /**
   * 给表单控件设值——按控件类型选对机制，并且**设完回读校验**。
   *
   * 为什么单有 browser_type 不够：`Input.insertText` 只对文本类控件有效。
   * `<select>`、`<input type=date|color|range|checkbox|radio>` 收到插入的文字
   * 什么反应都没有——而工具会「成功」返回。模型于是转去 browser_eval 手写
   * `el.value = x`，那条路既不派发 input/change（框架的 onChange 收不到，
   * React/Vue 的状态根本不更新），也不做任何校验。
   *
   * 这里按控件分派：
   *   · checkbox / radio       → **真点击**（CDP 可信事件），带完整点前校验和点后验命中
   *   · role=switch/checkbox/  → 同样**真点击**，回读 aria-checked / aria-pressed 验证。
   *     radio 等 ARIA 控件        它们没有 value，走设值那条路只会在 span 上挂个没人读的属性
   *   · select                 → 按 value / 文本 / 序号匹配选项，设 selectedIndex 再派发 input+change；
   *                              `multiple` 收一组值（values），这一组就是最终选中集
   *   · 既不是控件、原型链上也没 value → 直接报错，不假装成功
   *   · date/time/color/range 等 → 设 value 再派发 input+change（原生输入法对它们不成立）
   *                              （`number` **不在**这一档：cdpElementInfo 把它归进 text，走可信输入）
   *   · contenteditable        → 聚焦后 insertText（可信输入）
   *   · 其余文本类             → 交给 browser_type 那条路，不另起炉灶
   *
   * 「设 value 再派发事件」这件事本身和模型手写 eval 做的是同一件事，区别在于：
   * 我们**每次都派发 input 和 change 两个事件**（少任何一个都有框架收不到），
   * 而且**设完立刻回读**，值没变就直接报错——而不是报个成功让人以为填上了。
   */
  async set_value({ ref, selector, role, name, value, values, fields, submit, force = false, snapshot, tabId: wantTab } = {}, sid) {
    const snapMode = parseSnapshotMode(snapshot);
    const submitTarget = normalizeSubmitArg(submit, "设值");

    if (fields !== undefined) {
      if (!Array.isArray(fields) || fields.length < 1 || fields.length > 30) {
        throw new Error("fields 必须是包含 1..30 个字段项的数组（每项提供 ref / selector / role+name 与 value），什么都没设值。");
      }
      const hasTopSingle =
        (ref !== undefined && ref !== null && String(ref).trim() !== "") ||
        (selector !== undefined && selector !== null && String(selector).trim() !== "") ||
        (role !== undefined && role !== null) ||
        (name !== undefined && name !== null) ||
        value !== undefined ||
        values !== undefined;
      if (hasTopSingle) {
        throw new Error("fields 不能与顶层单字段参数（ref / selector / role / name / value）同时传，什么都没设值。");
      }
      for (let i = 0; i < fields.length; i++) {
        const f = fields[i];
        if (!f || typeof f !== "object" || Array.isArray(f)) {
          throw new Error(`fields[${i}] 必须是对象，什么都没设值。`);
        }
        const fHasRef = f.ref !== undefined && f.ref !== null && String(f.ref).trim() !== "";
        const fHasSel = f.selector !== undefined && f.selector !== null && String(f.selector).trim() !== "";
        const fRoleProv = f.role !== undefined && f.role !== null;
        const fNameProv = f.name !== undefined && f.name !== null;
        const fRoleValid = fRoleProv && String(f.role).trim() !== "";
        const fNameValid = fNameProv && String(f.name).trim() !== "";
        if ((fRoleProv || fNameProv) && !fRoleValid && !fNameValid) {
          throw new Error(`fields[${i}] 的 role / name 不能为空字符串，什么都没设值。`);
        }
        const fGiven = [fHasRef ? "ref" : null, fHasSel ? "selector" : null, fRoleProv || fNameProv ? "role/name" : null].filter(Boolean);
        if (fGiven.length === 0) {
          throw new Error(`fields[${i}] 缺少目标（需要 ref、selector 或 role/name 之一），什么都没设值。`);
        }
        if (fGiven.length > 1) {
          throw new Error(`fields[${i}] 的目标寻址方式只能给一个（收到了 ${fGiven.join(" 和 ")}），什么都没设值。`);
        }
        const fVals = Array.isArray(f.values) ? f.values : Array.isArray(f.value) ? f.value : null;
        if (fVals === null && (f.value === undefined || f.value === null)) {
          throw new Error(`fields[${i}] 缺少 value（清空传空字符串 ""），什么都没设值。`);
        }
      }

      const tabId = await withTarget(sid, wantTab);
      markTabDirty(tabId);
      const unstamps = [];
      let heldCount = 0;
      let settleCleaned = true;
      let baseline = null;
      const resultsSoFar = [];
      const failField = (idx, err) => {
        const msg = String((err && err.message) || err);
        const detail = { failedFieldIndex: idx, resultsSoFar };
        throw Object.assign(new Error(`fields[${idx}] 设值失败：${msg}｜${JSON.stringify(detail)}`), detail);
      };

      try {
        const preResolved = [];
        const fastBatch = await fastBatchResolveFrame0Fields(tabId, fields);
        if (fastBatch?.batchUnstamp) unstamps.push(fastBatch.batchUnstamp);

        for (let i = 0; i < fields.length; i++) {
          const f = fields[i];
          const fastHit = fastBatch?.resolved?.[i];
          if (fastHit?.ok && fastHit.handle) {
            preResolved.push({
              key: i,
              ref: fastHit.ref,
              handle: fastHit.handle,
              sessionId: null,
              info: null,
              force: !!(f.force ?? force),
            });
            continue;
          }
          try {
            const tgt = await resolveTarget(tabId, f, {
              verb: "设值",
              tool: "browser_set",
              singleSelectorControl: true,
            });
            const bridged = await handleFromRef(tabId, tgt.ref);
            if (bridged.unstamp) unstamps.push(bridged.unstamp);
            if (bridged.held) heldCount++;
            else if (bridged.handle.targetId) {
              await holdOopifSessions(tabId);
              heldCount++;
            }
            const { sessionId } = await nodeSendTarget(tabId, bridged.handle, tgt.ref);
            preResolved.push({
              key: i,
              ref: tgt.ref,
              handle: bridged.handle,
              sessionId,
              info: null,
              force: !!(f.force ?? force),
            });
          } catch (e) {
            if (i === 0) failField(0, e);
            preResolved.push({ key: i, deferred: true });
          }
        }

        await Promise.all(
          preResolved.map(async (p) => {
            if (p.deferred) return;
            p.info = await cdpElementInfo(tabId, p.handle.backendNodeId, { sessionId: p.sessionId });
          })
        );

        const preSettled = await batchSettleTargets(
          tabId,
          preResolved.filter((p) => !p.deferred)
        );

        let ensuredInteractive = false;
        let domMayHaveMutated = false;
        if (snapMode && !submitTarget) {
          baseline = await armActionSettle(tabId);
          settleCleaned = !baseline.armed;
        }

        for (let i = 0; i < fields.length; i++) {
          const f = fields[i];
          const fForce = !!(f.force ?? force);
          const fVals = Array.isArray(f.values) ? f.values : Array.isArray(f.value) ? f.value : null;
          const fScalar = fVals === null ? f.value : fVals.length === 1 ? fVals[0] : undefined;

          let entry = preResolved[i];
          try {
            if (!entry || entry.deferred) {
              const tgt = await resolveTarget(tabId, f, {
                verb: "设值",
                tool: "browser_set",
                singleSelectorControl: true,
              });
              const bridged = await handleFromRef(tabId, tgt.ref);
              if (bridged.unstamp) unstamps.push(bridged.unstamp);
              if (bridged.held) heldCount++;
              else if (bridged.handle.targetId) {
                await holdOopifSessions(tabId);
                heldCount++;
              }
              const { sessionId } = await nodeSendTarget(tabId, bridged.handle, tgt.ref);
              const info = await cdpElementInfo(tabId, bridged.handle.backendNodeId, { sessionId });
              entry = { key: i, ref: tgt.ref, handle: bridged.handle, sessionId, info, force: fForce };
            } else if (domMayHaveMutated) {
              entry.info = await cdpElementInfo(tabId, entry.handle.backendNodeId, { sessionId: entry.sessionId });
            }

            const { ref: fRef, handle: fHandle, sessionId: fSid, info } = entry;
            const nodeId = fHandle.backendNodeId;
            const at = { sessionId: fSid };
            const kind = info.kind;
            const isSecret = !!info.secret || info.type === "password" || info.type === "hidden";
            const point = (px, py, lbl) => {
              if (!fSid) cursorTo(tabId, px, py, "click", lbl);
            };

            if (fVals !== null && kind !== "select" && fVals.length !== 1) {
              throw new Error(`只有 <select multiple> 收一组值，<${info.tag}${info.type ? " type=" + info.type : ""}> 收不了（给了 ${fVals.length} 个）。`);
            }
            if (info.disabled) {
              throw new Error(`<${info.tag}${info.type ? " type=" + info.type : ""}> 是 disabled 的，设不进去。`);
            }
            if (info.readOnly) {
              throw new Error(`<${info.tag}${info.type ? " type=" + info.type : ""}> 是 readonly 的，设不进去。`);
            }
            if (kind === "file") {
              throw new Error(`<input type=file> 不能用 browser_set 设值，请改用 browser_upload_file。`);
            }
            if (kind === "other" && !info.hasValueProp) {
              throw new Error(
                `<${info.tag}>${info.role ? ` role="${info.role}"` : ""} 不是表单控件，也没有 value 属性，设不进去。` +
                  (info.controlHint ? `关联控件是 ${info.controlHint}。` : "")
              );
            }

            if (kind === "aria-toggle") {
              if (!ensuredInteractive) {
                await ensureInteractive(tabId);
                ensuredInteractive = true;
              }
              const want = fScalar === true || fScalar === "true" || fScalar === 1 || fScalar === "1" || fScalar === "on";
              const attr = info.toggleAttr;
              if (info.toggleRadio && !want) {
                throw new Error(`role=${info.role} 是单选语义，不能「取消选中」。`);
              }
              if (info.toggleState === String(want)) {
                resultsSoFar.push({ index: i, ref: fRef, kind, role: info.role, value: want, changed: false, ok: true, [attr]: info.toggleState });
                continue;
              }
              const r = await cdpResolveNode(tabId, fHandle, {
                force: fForce,
                preSettledCenter: preSettled.get(i) || null,
              });
              point(r.x, r.y, want ? "打开" : "关闭");
              const v = fForce
                ? (await clickAt(tabId, r.x, r.y, { sessionId: fSid }), { forced: true })
                : await clickVerifiedNode(tabId, nodeId, r.x, r.y, {}, r.hitCtx);
              const after = await cdpElementInfo(tabId, nodeId, at);
              if (after.toggleState !== String(want)) {
                throw new Error(`点了 <${info.tag} role="${info.role}"> 但 ${attr} 没变成 ${want}（当前 ${JSON.stringify(after.toggleState)}）。`);
              }
              domMayHaveMutated = true;
              resultsSoFar.push({ index: i, ref: fRef, kind, role: info.role, value: want, changed: true, ok: true, [attr]: after.toggleState, ...v });
              continue;
            }

            if (kind === "checkbox" || kind === "radio") {
              if (!ensuredInteractive) {
                await ensureInteractive(tabId);
                ensuredInteractive = true;
              }
              const want = fScalar === true || fScalar === "true" || fScalar === 1 || fScalar === "1" || fScalar === "on";
              if (kind === "radio" && !want) {
                throw new Error("单选框不能「取消选中」，只能选中同组里的另一个。");
              }
              if (info.checked === want) {
                resultsSoFar.push({ index: i, ref: fRef, kind, value: want, changed: false, ok: true });
                continue;
              }
              const r = await cdpResolveNode(tabId, fHandle, {
                force: fForce,
                preSettledCenter: preSettled.get(i) || null,
              });
              point(r.x, r.y, want ? "勾选" : "取消勾选");
              const v = fForce
                ? (await clickAt(tabId, r.x, r.y, { sessionId: fSid }), { forced: true })
                : await clickVerifiedNode(tabId, nodeId, r.x, r.y, {}, r.hitCtx);
              const after = await cdpElementInfo(tabId, nodeId, at);
              if (after.checked !== want) {
                throw new Error(`点了 ${info.tag}（${r.x}, ${r.y}）但状态没变成 ${want}（当前 ${after.checked}）。`);
              }
              domMayHaveMutated = true;
              resultsSoFar.push({ index: i, ref: fRef, kind, value: want, changed: true, ok: true, ...v });
              continue;
            }

            const targetVal = fVals !== null && kind === "select" ? fVals : fScalar;
            const res = await cdpSetValue(tabId, nodeId, targetVal, kind, { sessionId: fSid, secret: isSecret });
            if (res.error) throw new Error(res.error);
            if (kind === "select") domMayHaveMutated = true;
            if (isSecret) {
              resultsSoFar.push({ index: i, ref: fRef, kind, ok: res.ok !== false, valueRedacted: true });
            } else if (kind === "text" || kind === "contenteditable") {
              resultsSoFar.push({
                index: i,
                ref: fRef,
                kind,
                ok: res.ok !== false,
                value: String(fScalar),
                readBack: typeof res.value === "string" ? res.value : String(fScalar),
              });
            } else {
              resultsSoFar.push({ index: i, ref: fRef, kind, ...res });
            }
          } catch (e) {
            failField(i, e);
          }
        }

        let submitOut = null;
        let navTriggered = false;
        if (submitTarget) {
          const subRes = await runSubmitClick(tabId, sid, submitTarget, {
            force: !!force,
            keepObserver: !!snapMode,
          });
          submitOut = subRes.submitted;
          navTriggered = subRes.navTriggered;
          settleCleaned = subRes.settleCleaned;
        } else if (snapMode && baseline) {
          const settle = await settleAfterAction(tabId, POST_ACTION_REACTION_MS, baseline, { keepObserver: true }).catch(() => null);
          navTriggered = !!settle?.navChanged;
          settleCleaned = true;
        }

        const fromPage = [];
        if (resultsSoFar.some((r) => r.label !== undefined || r.labels !== undefined)) fromPage.push("results");
        if (submitOut) {
          fromPage.push("submitted");
          if (submitOut.openedTabs?.length) fromPage.push("openedTabs");
        }
        const multiOut = {
          ok: true,
          tabId,
          count: resultsSoFar.length,
          results: resultsSoFar,
          ...(submitOut ? { submitted: submitOut } : {}),
          ...(fromPage.length ? { _fromPage: fromPage } : {}),
        };
        if (!snapMode) return multiOut;
        settleCleaned = true;
        return await attachActionSnapshot(tabId, sid, snapMode, multiOut, { navTriggered });
      } finally {
        if (!settleCleaned) await stopActionSettle(tabId);
        if (unstamps.length) await Promise.all(unstamps.map((fn) => fn()));
        for (let h = 0; h < heldCount; h++) await releaseOopifSessions(tabId);
      }
    }

    const tabId = await withTarget(sid, wantTab);
    markTabDirty(tabId);
    const hasRef = ref !== undefined && ref !== null && String(ref).trim() !== "";
    const hasSel = selector !== undefined && selector !== null && String(selector).trim() !== "";
    const roleProv = role !== undefined && role !== null;
    const nameProv = name !== undefined && name !== null;
    const hasRoleName =
      (roleProv && String(role).trim() !== "") ||
      (nameProv && String(name).trim() !== "");
    if ((roleProv || nameProv) && !hasRoleName && !hasRef && !hasSel) {
      throw new Error("role / name 不能为空字符串，什么都没设值。");
    }
    const given = [hasRef ? "ref" : null, hasSel ? "selector" : null, roleProv || nameProv ? "role/name" : null].filter(Boolean);
    if (given.length > 1) {
      throw new Error(
        `${given.join(" 和 ")} 只能给一个，收到了多个（ref=${JSON.stringify(ref)}、selector=${JSON.stringify(selector)}），什么都没设值。` +
          `手上有 ref 就只给 ref；否则给能唯一匹配目标控件的 CSS selector 或精确的 role/name。`
      );
    }
    if (!given.length) {
      throw new Error(
        "需要 ref 或 selector 之一（或给精确的 role/name，批量设值传 fields）：ref 来自 browser_read_page（ref_N / ref_N@f7）或 browser_find（ref_b123）；" +
          "或者给唯一匹配目标表单控件的 CSS selector（如 \"#status-filter\"）。"
      );
    }
    // 多值只对 `<select multiple>` 成立。两条入口都收：显式的 values，以及调用方
    // 直接把数组塞进 value（inputSchema 写的是单值，但真有客户端照传不误）
    const vals = Array.isArray(values) ? values : Array.isArray(value) ? value : null;
    if (vals === null && (value === undefined || value === null))
      throw new Error('需要 value（要设的值）。清空传空字符串；多选下拉用 values: ["甲","乙"]（这一组就是最终选中集，传 [] 清空）。');
    // 分派用的标量值：单值时就是 value 本身，数组里只有一个时取那一个
    const scalar = vals === null ? value : vals.length === 1 ? vals[0] : undefined;
    if (hasSel) {
      const found = await resolveSelector(tabId, selector, { verb: "设值", tool: "browser_set" });
      // 设值比点击更容易「悄悄填错同名表单项」：同一页存在多个可见匹配（或全不可见且多于一个）时直接拦下，
      // 而不是静默挑第一个覆盖；只有一个可见项（其余是折叠/移动端隐藏副本）则按唯一可见目标放行。
      if (found.visibleCount > 1 || (found.visibleCount === 0 && found.matchCount > 1)) {
        throw new Error(
          `selector ${JSON.stringify(String(selector).trim())} 匹配到了多个控件（共 ${found.matchCount} 个，可见 ${found.visibleCount} 个），什么都没设值。` +
            `首项是 ${found.ref} ${found.what || ""}；请把 selector 写精确到唯一控件，或先 browser_read_page / browser_find 拿准确 ref 再调用 browser_set。`
        );
      }
      ref = found.ref;
    } else if (hasRoleName) {
      ref = (await resolveRoleName(tabId, { role, name }, { verb: "设值", tool: "browser_set" })).ref;
    }
    // 两种 ref 都收：read_page 的 ref_N（含 selector 刚解析出的）在这里桥成 CDP 句柄（见 handleFromRef），
    // 下游分派一行不用改。以前只认 ref_b，代价是填一张 8 字段的表单要多跑 6 次
    // browser_find 重新定位——而那些 ref read_page 早就给过了
    const bridged = await handleFromRef(tabId, ref);
    const handle = bridged.handle;
    const nodeId = handle.backendNodeId;
    // 目标在 OOPIF 里时，下面每一条都必须发到**那条子会话**上：resolveNode 给的
    // objectId、insertText 认的焦点、回读用的 elementInfo，全是会话本地的东西。
    // 混着发就是拿一条会话的 id 去另一条会话里解释——静默填到别的控件上。
    // 整趟握着会话：解析、下发、回读分散在好几步，中途会话没了就成了「报成功但没填进去」。
    // 桥可能已经替我们握住了（ref_N 落在跨进程帧里那条路，它是在子会话里搜到的节点），
    // 那就不重复握——两边都靠下面 finally 里那一次 release 归还
    const held = bridged.held || (handle.targetId ? await holdOopifSessions(tabId) : null);
    let baseline = null;
    let settleCleaned = true;
    try {
      const coreOut = await (async () => {
        const { sessionId } = await nodeSendTarget(tabId, handle, ref);
        const at = { sessionId };
        const send = (m, p) => cdpSession(tabId, sessionId, m, p);
        const point = (x, y, label) => {
          if (!sessionId) cursorTo(tabId, x, y, "click", label);
        };
        const info = await cdpElementInfo(tabId, nodeId, at);
        const kind = info.kind;

        if (vals !== null && kind !== "select" && vals.length !== 1) {
          throw new Error(
            `只有 <select multiple> 收一组值，<${info.tag}${info.type ? " type=" + info.type : ""}> 收不了（给了 ${vals.length} 个）。一次一个值。`
          );
        }
        if (info.disabled) {
          throw new Error(
            `<${info.tag}${info.type ? " type=" + info.type : ""}> 是 disabled 的，设不进去（页面上用户也点不了它）。` +
              `先让它可用（多半要先满足别的条件），或者你要填的根本是另一个控件。`
          );
        }
        if (info.readOnly) {
          throw new Error(`<${info.tag}${info.type ? " type=" + info.type : ""}> 是 readonly 的，设不进去。它的值多半由别处决定。`);
        }
        if (kind === "file") {
          throw new Error(
            `<input type=file> 不能用 browser_set 设值：浏览器不允许页面脚本凭空给文件框指定文件名（规范如此，赋值当场抛异常），` +
              `force:true 也绕不过——这是浏览器的规矩，不是我们的检查。` +
              `放文件请用 browser_upload_file（ref 用你现在这个就行），它走 CDP 的 setFileInputFiles，` +
              `会先在本机核实文件存不存在、是不是敏感路径，放完还回读 input.files 确认真的进去了。`
          );
        }

        if (kind === "checkbox" || kind === "radio" || kind === "text" || kind === "contenteditable" || kind === "aria-toggle")
          await ensureInteractive(tabId);

        if (snapMode && !submitTarget) {
          baseline = await armActionSettle(tabId);
          settleCleaned = !baseline.armed;
        }

        if (kind === "aria-toggle") {
          const want = scalar === true || scalar === "true" || scalar === 1 || scalar === "1" || scalar === "on";
          const attr = info.toggleAttr;
          if (info.toggleRadio && !want) {
            throw new Error(`role=${info.role} 是单选语义，不能「取消选中」，只能选中同组里的另一个。给那一个的 ref 再调一次。`);
          }
          if (info.toggleState === String(want)) {
            return { ref, kind, role: info.role, value: want, changed: false, [attr]: info.toggleState, note: `${attr} 本来就是 ${info.toggleState}，没有点它。` };
          }
          const r = await cdpResolveNode(tabId, handle, { force: !!force });
          point(r.x, r.y, want ? "打开" : "关闭");
          const v = force
            ? (await clickAt(tabId, r.x, r.y, { sessionId }), { forced: true })
            : await clickVerifiedNode(tabId, nodeId, r.x, r.y, {}, r.hitCtx);
          const after = await cdpElementInfo(tabId, nodeId, at);
          if (after.toggleState !== String(want)) {
            throw new Error(
              `点了 <${info.tag} role="${info.role}">（${r.x}, ${r.y}）但 ${attr} 没变成 ${want}` +
                `（点之前 ${JSON.stringify(info.toggleState)}，点之后 ${JSON.stringify(after.toggleState)}）。` +
                `**没有生效，别当成设好了**。这类控件可能要点它内部的某个元素，或者要键盘（browser_press_key Space）触发；` +
                `也可能它压根不写 ${attr}，那样就没法验证，只能自己 browser_eval 回读页面状态。`
            );
          }
          return { ref, kind, role: info.role, value: want, changed: true, [attr]: after.toggleState, ...v };
        }

        if (kind === "other" && !info.hasValueProp) {
          throw new Error(
            `<${info.tag}>${info.role ? ` role="${info.role}"` : ""} 不是表单控件，也没有 value 属性，设不进去。` +
              (info.controlHint
                ? `你给的是 <label>，真正的控件是 ${info.controlHint}——用它的 ref（read_page / find 都能给）再调一次。`
                : "") +
              `要触发它就用 browser_click；开关/勾选类的自定义控件请确认它带 role=switch/checkbox/radio 并写 aria-checked，` +
              `那样 browser_set 会走真点击并回读校验。`
          );
        }

        if (kind === "checkbox" || kind === "radio") {
          const want = scalar === true || scalar === "true" || scalar === 1 || scalar === "1" || scalar === "on";
          if (kind === "radio" && !want) {
            throw new Error("单选框不能「取消选中」，只能选中同组里的另一个。给那一个的 ref 再调一次。");
          }
          if (info.checked === want) {
            return { ref, kind, value: want, changed: false, note: "本来就是这个状态，没有点它。" };
          }
          const r = await cdpResolveNode(tabId, handle, { force: !!force });
          point(r.x, r.y, want ? "勾选" : "取消勾选");
          const v = await clickVerifiedNode(tabId, nodeId, r.x, r.y, {}, r.hitCtx);
          const after = await cdpElementInfo(tabId, nodeId, at);
          if (after.checked !== want) {
            throw new Error(
              `点了 ${info.tag}（${r.x}, ${r.y}）但状态没变成 ${want}（现在还是 ${after.checked}）。` +
                `可能它被 label 之外的东西拦了、或被脚本立刻改回去了——**没有生效，别当成填好了**。`
            );
          }
          return { ref, kind, value: want, changed: true, ...v };
        }

        if (kind === "text" || kind === "contenteditable") {
          let focusedViaOverlay = false;
          try {
            const r = await cdpResolveNode(tabId, handle, { force: !!force });
            point(r.x, r.y, "填写");
            if (force) await clickAt(tabId, r.x, r.y, { sessionId });
            else await clickVerifiedNode(tabId, nodeId, r.x, r.y, {}, r.hitCtx);
          } catch (e) {
            if (!force && /不可操作（occluded）/.test(String(e?.message || ""))) {
              const ov = await tryTightOverlayFocus(tabId, ref, { handle, sessionId });
              if (ov) {
                point(ov.x, ov.y, "填写");
                focusedViaOverlay = true;
              } else {
                throw e;
              }
            } else {
              throw e;
            }
          }
          void focusedViaOverlay;
          if (String(scalar) === "") {
            await dispatchSelectAll(send, { deleteSelection: true });
          } else {
            await dispatchSelectAll(send);
            await send("Input.insertText", { text: String(scalar) });
          }
          const after = await cdpElementInfo(tabId, nodeId, at);
          return {
            ref,
            kind,
            value: redactIfSecret(info, String(scalar)),
            readBack: redactIfSecret(info, after.value),
            ok: after.value === String(scalar),
            ...(after.value === String(scalar) ? {} : { note: "回读到的值和你给的不一样——可能有输入掩码/格式化，也可能没填进去，自己确认一下。" }),
          };
        }

        const isSecret = !!info.secret || info.type === "password" || info.type === "hidden";
        const res = await cdpSetValue(tabId, nodeId, vals !== null && kind === "select" ? vals : scalar, kind, {
          ...at,
          secret: isSecret,
        });
        if (res.error) throw new Error(res.error);
        return { ref, kind, ...res };
      })();

      let finalOut = coreOut;
      let navTriggered = false;
      if (submitTarget) {
        const subRes = await runSubmitClick(tabId, sid, submitTarget, {
          force: !!force,
          keepObserver: !!snapMode,
        });
        const fp = Array.isArray(finalOut._fromPage) ? [...finalOut._fromPage] : [];
        if (!fp.includes("submitted")) fp.push("submitted");
        if (subRes.submitted.openedTabs?.length && !fp.includes("openedTabs")) fp.push("openedTabs");
        finalOut = { ...finalOut, submitted: subRes.submitted, _fromPage: fp };
        navTriggered = subRes.navTriggered;
        settleCleaned = subRes.settleCleaned;
      } else if (snapMode && baseline) {
        const settle = await settleAfterAction(tabId, POST_ACTION_REACTION_MS, baseline, { keepObserver: true }).catch(() => null);
        navTriggered = !!settle?.navChanged;
        settleCleaned = true;
      }

      if (!snapMode) return finalOut;
      settleCleaned = true;
      return attachActionSnapshot(tabId, sid, snapMode, finalOut, { navTriggered });
    } finally {
      if (!settleCleaned) await stopActionSettle(tabId);
      if (bridged.unstamp) await bridged.unstamp();
      if (held) await releaseOopifSessions(tabId);
    }
  },

  // 打字。默认走可信输入（Input.insertText，perKey 时逐键发）；clear 先清空、pressEnter 打完回车；
  // 带 ref / selector / role+name 时先照 click 那条管线把目标聚焦好再打。
  async type_text(
    { text, ref, selector, role, name, clear = false, pressEnter = false, perKey = false, force = false, snapshot, tabId: wantTab } = {},
    sid
  ) {
    const snapMode = parseSnapshotMode(snapshot);
    const hasRef = ref !== undefined && ref !== null && String(ref).trim() !== "";
    const hasSel = selector !== undefined && selector !== null && String(selector).trim() !== "";
    const roleProv = role !== undefined && role !== null;
    const nameProv = name !== undefined && name !== null;
    const hasRoleName =
      (roleProv && String(role).trim() !== "") ||
      (nameProv && String(name).trim() !== "");
    if ((roleProv || nameProv) && !hasRoleName && !hasRef && !hasSel) {
      throw new Error("role / name 不能为空字符串，什么都没输入。");
    }
    const given = [hasRef ? "ref" : null, hasSel ? "selector" : null, roleProv || nameProv ? "role/name" : null].filter(Boolean);
    if (given.length > 1) {
      throw new Error(`ref、selector、role/name 只能给一个（收到了 ${given.join(" 和 ")}），什么都没输入。`);
    }
    const tabId = await withTarget(sid, wantTab);
    markTabDirty(tabId);
    if (hasSel) ref = (await resolveSelector(tabId, selector, { verb: "输入", tool: "browser_type" })).ref;
    else if (hasRoleName) ref = (await resolveRoleName(tabId, { role, name }, { verb: "输入", tool: "browser_type" })).ref;
    const handle = ref ? parseNodeRef(ref) : null;
    const held = handle?.targetId ? await holdOopifSessions(tabId) : null;
    let baseline = null;
    let settleCleaned = true;
    try {
      await ensureInteractive(tabId);
      let sessionId = null;
      if (ref) sessionId = (await focusForKeys(tabId, ref, { force: !!force })).sessionId;
      if (snapMode) {
        baseline = await armActionSettle(tabId);
        settleCleaned = !baseline.armed;
      }
      const send = (m, p) => cdpSession(tabId, sessionId, m, p);
      if (clear) {
        await dispatchSelectAll(send, { deleteSelection: !text });
      }
      if (text && perKey) {
        for (const ch of String(text)) {
          const spec = keySpec(ch);
          if (spec) {
            const base = {
              key: spec.key,
              code: spec.code,
              windowsVirtualKeyCode: spec.keyCode,
              nativeVirtualKeyCode: spec.keyCode,
              ...(spec.shift ? { modifiers: 8 } : {}),
            };
            await send("Input.dispatchKeyEvent", { ...base, type: "keyDown", text: ch });
            await send("Input.dispatchKeyEvent", { ...base, type: "keyUp" });
          } else {
            await send("Input.insertText", { text: ch });
          }
        }
      } else if (text) {
        await send("Input.insertText", { text: String(text) });
      }
      if (pressEnter) {
        const spec = KEYS.Enter;
        const base = {
          key: spec.key,
          code: spec.code,
          windowsVirtualKeyCode: spec.keyCode,
          nativeVirtualKeyCode: spec.keyCode,
        };
        if (!sessionId) cursorPulse(tabId, "Enter");
        await Promise.all([
          send("Input.dispatchKeyEvent", { ...base, type: "keyDown", text: spec.text }),
          send("Input.dispatchKeyEvent", { ...base, type: "keyUp" }),
        ]);
      }
      const baseOut = { typed: String(text ?? "").slice(0, 80), pressEnter: !!pressEnter, ...(perKey ? { perKey: true } : {}) };
      if (!snapMode) return baseOut;
      let settle = null;
      if (baseline) {
        settle = await settleAfterAction(tabId, POST_ACTION_REACTION_MS, baseline, { keepObserver: true }).catch(() => null);
      }
      settleCleaned = true;
      return attachActionSnapshot(tabId, sid, snapMode, baseOut, { navTriggered: !!settle?.navChanged });
    } finally {
      if (!settleCleaned) await stopActionSettle(tabId);
      if (held) await releaseOopifSessions(tabId);
    }
  },

  // 按一个键。**默认打给此刻有焦点的那个**；带 `ref` 时先照 click 那条完整管线把目标聚焦好再发键，
  // 并把聚焦到了谁写进 `focused`。**不在恢复路径里自动聚焦回去**——重新指目标由调用方来做。
  /**
   * 按一个键。**默认打给「此刻有焦点的那个」**——对 body 按 j/k、`/`、Escape 是最常见的
   * 合法用法，不给 ref 时行为一个字都不变。
   *
   * 可选的 `ref` 解决的是另一半：焦点不在你以为的地方时，这个工具会安安静静地把键
   * 打到别处去。真机时间线（2026-09-04，Chrome + Bitwarden）：type 把密码填进密码框 →
   * 密码管理器的浮层出现 → 下一次调用触发 recoverForeignFrame，第 ① 级把密码框撤了焦点 →
   * 之后的 Escape 打在 `<body>` 上，而工具照报 `{pressed:"Escape"}`。那次撤焦点现在会由
   * focusLostToRecovery 如实报出（见 pendingFocusLoss），而这里给出对应的出路：
   * 带 ref 就先照 click 那条完整管线把目标聚焦好再发键，并把聚焦到了谁写进 `focused`。
   *
   * **不在恢复路径里自动聚焦回去**，理由见 pendingFocusLoss：那会把浮层再招回来。
   * 重新指目标必须由调用方来做——只有它知道现在该操作哪一个。
   */
  async press_key({ key, ref, selector, force = false, modifiers, snapshot, tabId: wantTab } = {}, sid) {
    const snapMode = parseSnapshotMode(snapshot);
    const tabId = await withTarget(sid, wantTab);
    markTabDirty(tabId);
    if (selector && !ref) ref = (await resolveSelector(tabId, selector)).ref;
    const held = ref && parseNodeRef(ref)?.targetId ? await holdOopifSessions(tabId) : null;
    let baseline = null;
    let settleCleaned = true;
    try {
      await ensureInteractive(tabId);
      const spec = keySpec(key);
      if (!spec)
        throw new Error(
          `不支持的按键 ${key}。可用：单个字符（a-z、0-9、标点）、F1-F12、${Object.keys(KEYS).join(", ")}`
        );
      const focus = ref ? await focusForKeys(tabId, ref, { force: !!force, verb: "按键" }) : null;
      if (snapMode) {
        baseline = await armActionSettle(tabId);
        settleCleaned = !baseline.armed;
      }
      const sessionId = focus?.sessionId || null;
      const mods = modMask(modifiers) | (spec.shift ? 8 : 0);
      if (!sessionId) cursorPulse(tabId, [...(modifiers || []), key].join("+"));
      const base = {
        modifiers: mods,
        key: spec.key,
        code: spec.code,
        windowsVirtualKeyCode: spec.keyCode,
        nativeVirtualKeyCode: spec.keyCode,
      };
      await Promise.all([
        cdpSession(tabId, sessionId, "Input.dispatchKeyEvent", {
          ...base,
          type: spec.text ? "keyDown" : "rawKeyDown",
          text: spec.text,
        }),
        cdpSession(tabId, sessionId, "Input.dispatchKeyEvent", { ...base, type: "keyUp" }),
      ]);
      const baseOut = {
        pressed: key,
        modifiers: modifiers || [],
        ...(focus ? { focused: focus.what, _fromPage: ["focused"] } : {}),
      };
      if (!snapMode) return baseOut;
      let settle = null;
      if (baseline) {
        settle = await settleAfterAction(tabId, POST_ACTION_REACTION_MS, baseline, { keepObserver: true }).catch(() => null);
      }
      settleCleaned = true;
      return attachActionSnapshot(tabId, sid, snapMode, baseOut, { navTriggered: !!settle?.navChanged });
    } finally {
      if (!settleCleaned) await stopActionSettle(tabId);
      if (held) await releaseOopifSessions(tabId);
    }
  },

  // 滚动。**滚完要回答「到底滚没滚」**：mouseWheel 的回执只表示事件被派发出去了，落点不可滚、
  // 被 overscroll-behavior 吃掉、或落在 overflow:hidden 的元素上时页面纹丝不动。校验默认开、无开关。
  /**
   * 滚动。**滚完要回答「到底滚没滚」**。
   *
   * `Input.dispatchMouseEvent{type:"mouseWheel"}` 的回执只表示事件被派发出去了。
   * 落点不可滚、被 `overscroll-behavior` 吃掉、或者落在 `overflow:hidden` 的元素上时，
   * 页面纹丝不动而这个工具从前照样返回 `{scrolled:"down", amount:400}`——
   * 按本项目「报成功即做到」的标准，那是个缺口（审计 6.9d）。
   *
   * 那条审计项当时挂着「要不要做取决于 trace 里 scroll 的实际失败形态」。
   * 后来把本机 41 份 trace（2445 步）统计了一遍：scroll 只被调用 2 次、零报错、
   * 没有「反复同向滚」的挣扎模式。**这个数字反而把「别给热路径加往返」那条
   * 成本反驳推翻了**——它根本不是热路径，那两次往返的总代价可以忽略，
   * 而「报成功即做到」是硬标准。所以校验做成**默认开、无开关**：
   * 可选的诚实等于不诚实，没人会去打开它。
   *
   * 报的是 `movedBy`（顶层视口真实位移）而不是一个 ok 布尔值，因为「没动」有两种
   * 完全不同的成因，我们分得清其中一种：
   *   · 已经到底/到顶了 —— `atEnd:true`，这正是模型该停止翻页的信号
   *   · 其余 —— 如实说「顶层没动」，并点明可能是内层容器滚了（那种情况顶层本来就不动）
   *
   * 派发之后要轮询而不是读一次：开了平滑滚动时位移是动画出来的，
   * 紧挨着读多半还是原值——那会把成功的滚动报成「没动」，比不报更坏。
   */
  async scroll({ direction = "down", amount = 400, x = 300, y = 300, ref, selector, snapshot, tabId: wantTab } = {}, sid) {
    const snapMode = parseSnapshotMode(snapshot);
    const tabId = await withTarget(sid, wantTab);
    if (ref && selector)
      throw new Error(
        `ref 和 selector 只能给一个，收到了两个（ref=${JSON.stringify(ref)}、selector=${JSON.stringify(selector)}），什么都没滚。`
      );
    // 点名了目标就滚它所在的那个容器，不滚整页。整页没有滚动量时轮子事件哪儿也去不了，
    // 而懒加载列表的滚动条本来就在容器上——这条路以前根本没有
    if (ref || selector) {
      const targetOut = await scrollTarget(tabId, { direction, amount, ref, selector });
      return snapMode ? await attachActionSnapshot(tabId, sid, snapMode, targetOut) : targetOut;
    }
    await ensureInteractive(tabId);
    const d = Number(amount);
    const delta = {
      down: [0, d],
      up: [0, -d],
      right: [d, 0],
      left: [-d, 0],
    }[direction];
    if (!delta) throw new Error("direction 只能是 up/down/left/right");
    const arrow = { down: "↓", up: "↑", right: "→", left: "←" }[direction];
    cursorTo(tabId, Number(x), Number(y), "press", `滚动 ${arrow}${d}`);

    // 读位置。拿不到就返回 null——校验是加分项，绝不能因为它失败就让滚动本身失败
    const readPos = async () => {
      try {
        const m = await cdp(tabId, "Page.getLayoutMetrics", {});
        const v = m?.cssVisualViewport || m?.visualViewport;
        const c = m?.cssContentSize || m?.contentSize;
        if (!v) return null;
        return { x: v.pageX || 0, y: v.pageY || 0, vh: v.clientHeight || 0, vw: v.clientWidth || 0, ch: c?.height || 0, cw: c?.width || 0 };
      } catch {
        return null;
      }
    };

    const before = await readPos();
    await cdp(tabId, "Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: Number(x),
      y: Number(y),
      deltaX: delta[0],
      deltaY: delta[1],
    });

    const out = { scrolled: direction, amount: d };
    if (!before) return snapMode ? await attachActionSnapshot(tabId, sid, snapMode, out) : out; // 读不到基线就别编造校验结论

    // 动了就立刻返回，没动就再等等（平滑滚动是动画出来的）。
    // 上限 400ms：超过这个数还没动，多半是真没动，再等只是白等
    const wasAtEnd = isAtScrollEnd(before, direction);
    let after = before;
    for (const wait of [0, 16, 32, 80, 120]) {
      if (wait) await nap(wait);
      const p = await readPos();
      if (p) after = p;
      if (Math.abs(after.y - before.y) > 0.5 || Math.abs(after.x - before.x) > 0.5) break;
      if (wait === 0 && wasAtEnd && isAtScrollEnd(after, direction)) break;
    }
    const dy = Math.round(after.y - before.y);
    const dx = Math.round(after.x - before.x);
    out.movedBy = { x: dx, y: dy };
    if (dx === 0 && dy === 0) {
      const vertical = direction === "down" || direction === "up";
      // 到底/到顶：这不是失败，而是「别再翻了」——模型最需要的正是这个信号
      const atEnd = vertical
        ? direction === "down"
          ? after.ch > 0 && after.y + after.vh >= after.ch - 1
          : after.y <= 0.5
        : direction === "right"
          ? after.cw > 0 && after.x + after.vw >= after.cw - 1
          : after.x <= 0.5;
      if (atEnd) {
        out.atEnd = true;
        out.note = `顶层视口没有移动：已经到${direction === "down" ? "底" : direction === "up" ? "顶" : direction === "right" ? "最右" : "最左"}了，继续往这个方向滚不会有变化。`;
      } else {
        out.note =
          "顶层视口没有移动。可能是滚在了内层容器上（那种情况顶层本来就不动，看页面内容有没有变），" +
          "也可能是落点不可滚（overflow:hidden、overscroll-behavior 吃掉了）——" +
          "换个 x/y 落到真正要滚的区域上，或者用 browser_eval 里 el.scrollTop / scrollIntoView 直接滚那个容器。";
      }
    }
    return snapMode ? await attachActionSnapshot(tabId, sid, snapMode, out) : out;
  },


  /*
   * 把本机文件放进页面的 <input type=file>。
   *
   * files 是**本机绝对路径**，浏览器进程自己去读盘，内容不经过桥接。
   * expect 由 MCP server（Node 侧）填：每个文件在本机上的 basename 和字节数，
   * 用来验证浏览器真的读到了同一个文件——扩展跑在浏览器里，碰不到文件系统，
   * 这个分工不能反过来。
   */
  async upload_file({ ref, selector, frame, files, expect, tabId: wantTab } = {}, sid) {
    const paths = Array.isArray(files) ? files.map(String) : files ? [String(files)] : [];
    if (!paths.length) throw new Error("需要 files：本机文件的绝对路径数组");
    if (!ref && !selector)
      throw new Error(
        "需要 ref（来自 browser_read_page）或 selector 指出目标 <input type=file>。" +
          "文件输入框常被 display:none 藏起来，read_page 列不出来时直接用 selector，比如 selector: 'input[type=file]'。"
      );
    // 两个都给的话，实现里 selector 赢、ref 被静默丢掉——「到底放到哪个框里了」
    // 只有实现自己知道，而这是上传：放错地方比报错严重得多。口径同 aim 的三选一。
    if (ref && selector)
      throw new Error(
        `ref 和 selector 只能给一个，收到了两个（ref=${JSON.stringify(ref)}、selector=${JSON.stringify(selector)}），什么都没上传。` +
          `手上有 ref 就只给 ref（最准）；文件框被 display:none 藏着、read_page 列不出来时只给 selector。`
      );

    const tabId = await withTarget(sid, wantTab);
    markTabDirty(tabId);
    // 属性名带随机后缀：页面上可能已经有别的东西在用固定属性名，撞了就会选错元素
    const token = `data-aic-upload-${Math.random().toString(36).slice(2, 10)}`;

    // ---- 先决定往哪个帧下手（0 = 主框架，用的是 chrome.scripting 的数字帧号）
    let frameId = 0;
    let frameNamed = false; // 调用方点名了帧，就不要再去别的帧里找
    let stamped = null; // ref_b 那条路临时打在元素上的属性，收尾要摘掉
    if (ref && parseNodeRef(ref) !== null) {
      // ---- browser_find / activeDialog 给的 CDP 句柄（ref_b<backendNodeId>）
      //
      // 以前这里直接报「ref 格式不对」，只认 read_page 的 ref_N——而 find 是文档里
      // 推荐的定位方式（比 read_page 便宜一个数量级），且**文件输入框常被
      // display:none 藏着、read_page 根本列不出来**（本仓库的测试页上就是：6 个
      // 文件框，read_page 一个都没有）。于是「用 find 找到了、却传不进来」，
      // 调用方被逼着去跑一次拿不到东西的 read_page（2026-08-31 报出来的就是这条）。
      //
      // 接法是把句柄**变成本工具已有的那条 selector 路**，而不是另起一条上传管线：
      // 拿 backendNodeId 解析出 objectId，在元素上打一个全页唯一的临时属性，
      // 然后按 `[属性]` 走下面原样的流程——控件类型校验、multiple 校验、
      // 跨帧寻找、回读验证、change 补发，一项都不少（同 resolveSelector 的理由）。
      const handle = parseNodeRef(ref);
      const { sessionId } = await nodeSendTarget(tabId, handle, ref);
      stamped = `data-aic-ref-${Math.random().toString(36).slice(2, 10)}`;
      let o;
      try {
        o = await cdpSession(tabId, sessionId, "DOM.resolveNode", { backendNodeId: handle.backendNodeId });
        await cdpSession(tabId, sessionId, "Runtime.callFunctionOn", {
          objectId: o.object.objectId,
          arguments: [{ value: stamped }],
          functionDeclaration: `function(a){ this.setAttribute(a, ""); }`,
        });
      } catch (e) {
        throw new Error(
          `${ref} 指不到页面上的元素了：${String(e?.message || e)}。` +
            `browser_find 的句柄和节点同生命周期，页面重绘过就会失效——重新 browser_find 拿一个新的。`
        );
      } finally {
        if (o?.object?.objectId) cdpSession(tabId, sessionId, "Runtime.releaseObject", { objectId: o.object.objectId }).catch(() => {});
      }
      selector = `[${stamped}]`;
      ref = null;
      // 帧号未知（句柄里没有 chrome.scripting 的数字帧号），所以不点名帧：
      // 属性全页唯一，下面那轮「去每个帧里找一圈」正好把它定位出来，且不可能撞车。
    } else if (ref) {
      const p = parseRef(ref);
      if (!p)
        throw new Error(
          `ref 格式不对：${ref}。三种形状都收：ref_3（read_page，主框架）、ref_3@f7（read_page，iframe 内）、` +
            `ref_b123（browser_find 给的）。原样用工具给你的那个，别自己拼。` +
            `或者干脆用 selector——文件输入框常被 display:none 藏起来，read_page 列不出来，selector 不受这个影响。`
        );
      frameId = p.frameId;
      frameNamed = !!p.frameId;
    }
    if (frame !== undefined && frame !== null && String(frame).trim() !== "") {
      const m = /^f?(\d+)$/.exec(String(frame).trim());
      if (!m)
        throw new Error(
          `frame 形如 f7（帧号见 browser_read_page 返回的 frames 列表），收到 ${JSON.stringify(frame)}`
        );
      const n = Number(m[1]);
      if (frameId && n !== frameId)
        throw new Error(`ref ${ref} 指的是帧 f${frameId}，frame 参数却是 f${n}，两者对不上。去掉其中一个。`);
      frameId = n;
      frameNamed = true;
    }

    const markIn = (fid) =>
      inFrame(tabId, fid, markFileInputInPage, [
        ref ? String(ref) : null,
        selector ? String(selector) : null,
        token,
      ]).catch((e) => ({
        error:
          `往帧 f${fid} 里注入失败：${String(e?.message || e)}。` +
          `这个 iframe 可能已经导航或被移除了，重新 browser_read_page 再试。`,
      }));

    // ref_b 那条路在元素上留了个临时属性，**任何一条出口都得把它摘掉**——
    // 用户的 DOM 上不该留下我们的痕迹（一个属性就够让页面的 CSS 选择器行为变样）。
    // 幂等：摘过之后置空，重复调用不再发命令。
    const cleanStamp = async () => {
      if (!stamped) return;
      const attr = stamped;
      stamped = null;
      await clearStamp(tabId, frameId, attr);
    };
    const failAfterStamp = async (msg) => {
      await cleanStamp();
      throw new Error(msg);
    };

    let mark = await markIn(frameId);

    // 主文档里没找到、调用方又没点名帧：去 iframe 里找一圈。
    // 「本工具只作用于主文档」这条老限制就是在这里被解除的——setFileInputFiles
    // 认的是 objectId，元素在哪个帧、哪个进程都无所谓（实测，见 grabMarkedElement）。
    if (mark?.notFound && selector && !frameNamed) {
      // 探测轮不带 token：只问「哪个帧里有」，不在别人的帧上留属性和监听器
      const probes = await inAllFrames(tabId, markFileInputInPage, [null, String(selector), null]).catch(() => []);
      const hits = probes.filter((r) => r.result?.ok && r.frameId !== 0);
      if (hits.length === 1) {
        frameId = hits[0].frameId;
        mark = await markIn(frameId);
      } else if (hits.length > 1) {
        await failAfterStamp(
          `selector ${selector} 在 ${hits.length} 个 iframe 里都匹配到了：` +
            hits.map((h) => `f${h.frameId}（${h.result.url}）`).join("、") +
            `。随便挑一个就是把文件静默传错地方，所以这里直接拦下。` +
            `用 frame: "f${hits[0].frameId}" 点名是哪一帧（帧号和地址见 browser_read_page 返回的 frames 列表），` +
            `或者把 selector 写得更具体。`
        );
      } else {
        // 有帧报「找到了但不是 file input」之类的具体原因，那句比「没匹配到」有用
        const better = probes.map((r) => r.result).find((r) => r && r.error && !r.notFound);
        if (better) await failAfterStamp(better.error);
        const frames = Math.max(0, probes.length - 1);
        await failAfterStamp(
          `页面上没有匹配 ${selector} 的元素（主文档、shadow DOM、${frames} 个 iframe 里都找过了）。` +
            `先用 browser_read_page 看看页面结构，` +
            `或用 browser_eval 跑 [...document.querySelectorAll('input[type=file]')].map(i=>i.id||i.name) 把文件输入框找出来。`
        );
      }
    }
    if (!mark || mark.error) {
      // 点名了帧却没找着：多半是帧号过期（帧号来自上一次 read_page）或者选错了帧，
      // 这两条建议比光说「没找到」有用
      if (frameNamed && mark?.notFound)
        await failAfterStamp(
          `${mark.error}（找的是帧 f${frameId}${mark.url ? " " + mark.url : ""}）。` +
            `帧号来自 browser_read_page，页面重新加载过就会变——重新 read_page 确认 frames 列表里的帧号和地址。` +
            `也可能是上传框在别的帧里：不传 frame 让它自己找一圈，多帧同时匹配时会报出候选。`
        );
      await failAfterStamp(mark?.error || "定位上传目标失败");
    }

    const readBack = () =>
      inFrame(tabId, frameId, readFileInputInPage, [token]).catch((e) => ({
        error: `回读 input.files 失败：${String(e?.message || e)}`,
      }));

    // 单选 input 给多个文件时 Chrome 只留第一个且不报错（实测），
    // 放过去就是「工具说传了 3 个，实际只有 1 个」——必须在这里拦下
    if (!mark.multiple && paths.length > 1) {
      await readBack();
      // 走 failAfterStamp 而不是裸 throw：ref_b 那条路在元素上留着临时属性，
      // 上面写着「任何一条出口都得把它摘掉」，这条以前是漏的（2026-09-02）
      await failAfterStamp(
        `目标 <input type=file> 没有 multiple 属性，只能收 1 个文件，但给了 ${paths.length} 个。` +
          `浏览器遇到这种情况会静默只保留第一个、不报任何错，所以这里直接拦下。` +
          `要么只传一个文件，要么改用页面上支持多选的那个输入框。`
      );
    }

    let setErr = null;
    let grabbed = null;
    try {
      // 按标记把元素捞成 objectId（主文档 / 同进程子帧 / OOPIF 三条通道，见函数注释）
      grabbed = await grabMarkedElement(tabId, token, { frameUrl: mark.url, inMainFrame: !frameId });
      if (!grabbed.objectId) {
        // 这里是「找到了元素却下发不了」，和「压根没找到」不是一回事，
        // 报错要说清已经试过哪几条通道，否则没人知道下一步该干嘛
        const e = new Error(
          frameId
            ? `目标已经在帧 f${frameId}（${mark.url}）里标记好了，但 CDP 侧在主文档、` +
              `${grabbed.frameCount ?? 0} 个同进程子帧、${grabbed.sessionCount ?? 0} 个跨进程帧会话里都没能把它捞成 objectId，` +
              `没法下发 setFileInputFiles。可能是那个帧刚刚导航过（重新 browser_read_page 再试），` +
              `或者它嵌得太深、超出了跨进程帧的探测层数。` +
              `稳妥办法：browser_new_tab 直接打开 ${mark.url}，在那个页面里上传。`
            : `标记好的元素在主世界里找不到了，页面可能正在重新渲染。重新 read_page 后重试。`
        );
        e.aicRaw = true; // 已经是完整说明，外层不要再套一层「CDP 设置文件失败」
        throw e;
      }
      const send = (m, p) => cdpSession(tabId, grabbed.sessionId, m, p);
      try {
        await send("DOM.enable", {}).catch(() => {});
        await send("DOM.setFileInputFiles", { objectId: grabbed.objectId, files: paths });
      } finally {
        send("Runtime.releaseObject", { objectId: grabbed.objectId }).catch(() => {});
      }
    } catch (e) {
      setErr = e;
    }
    // OOPIF 的临时会话是 grabMarkedElement **交接过来**的（held:true，见那边的注释）：
    // objectId 只在那条会话里有意义，所以 hold 必须一直撑到 setFileInputFiles 发完，
    // 到这里才还。走引用计数还而不是直接断，是因为并发的浮层扫描可能还握着同一批会话。
    if (grabbed && grabbed.held) await releaseOopifSessions(tabId).catch(() => {});

    // 无论成败都要回读——它同时负责把标记属性和监听器从用户页面上清掉
    const back = await readBack();
    // ref_b 那条路自己额外打了一个临时属性（见上面），也要从用户页面上摘干净。
    // 用户的 DOM 上不该留下任何我们的痕迹——留一个就够让页面的 CSS 或脚本行为变样。
    await cleanStamp();

    if (setErr) throw new Error(setErr.aicRaw ? setErr.message : `CDP 设置文件失败：${setErr.message}`);
    if (back.error) throw new Error(back.error);

    // ---- 验证真的生效了。只报「成功」不验证，正是这个项目栽过的那类 bug
    const got = back.files;
    if (got.length !== paths.length)
      throw new Error(
        `上传没有生效：给了 ${paths.length} 个文件，input.files 里却是 ${got.length} 个` +
          `（${JSON.stringify(got.map((f) => f.name))}）。页面可能有脚本把选择清掉了。`
      );
    const exp = Array.isArray(expect) ? expect : null;
    if (exp) {
      for (let i = 0; i < exp.length; i++) {
        const e = exp[i];
        const g = got[i];
        if (!g || g.name !== e.name)
          throw new Error(
            `第 ${i + 1} 个文件对不上：期望 ${e.name}，浏览器里是 ${g ? g.name : "（空）"}。`
          );
        if (typeof e.sizeBytes === "number" && g.size !== e.sizeBytes)
          throw new Error(
            `「${e.name}」浏览器读到 ${g.size} 字节，本机上是 ${e.sizeBytes} 字节——文件没被真正读进去，` +
              `这时候提交表单会传上去一个空文件。常见原因：该目录 Chrome 没有权限` +
              `（macOS「隐私与安全性 → 文件与文件夹 / 完全磁盘访问权限」里给 Chrome 授权），` +
              `或文件刚好在上传瞬间被改写。把文件复制到 ~/Downloads 再试可以快速区分。`
          );
      }
    }

    return {
      // 如实列出把本机哪些文件送上了网页——这条会进对话记录，用户看得见
      uploaded: got.map((f, i) => ({
        name: f.name,
        sizeBytes: f.size,
        mimeType: f.type || undefined,
        path: paths[i],
      })),
      count: got.length,
      target: {
        matchedBy: mark.how,
        id: mark.id || undefined,
        name: mark.name || undefined,
        multiple: mark.multiple,
        accept: mark.accept || undefined,
        // 文件进的是哪个帧。用户看得见这条：同一个 selector 在主文档和 iframe 里
        // 都可能匹配，说清楚落在哪儿，才不会「以为传给了主页面」
        frame: frameId ? `f${frameId}` : undefined,
        frameUrl: frameId ? mark.url : undefined,
        crossProcessFrame: grabbed?.usedSessions || undefined,
      },
      // 页面的 onchange 有没有真的跑起来。false 意味着页面还不知道你选了文件，
      // 多半要再点一下它自己的「上传」按钮，或者这个输入框根本不是页面在用的那个。
      changeFired: back.changeFired,
      changeDispatchedManually: back.changeDispatchedManually || undefined,
      // 页面在 change 之后把 input 换掉了，所以这次是**在 change 时刻抓拍**验的，
      // 不是回读当前节点验的。文件数 / 字节数两道校验照样跑（依据是抓拍的那份），
      // 只是让调用方知道「校验依据换了」——不说的话，下次有人读代码会以为这里
      // 永远读的是活节点。
      elementReplaced: back.elementReplaced || undefined,
      hint: back.changeFired
        ? undefined
        : "页面没有收到 change 事件，说明它可能并不监听这个输入框。检查上传是否真的开始了。",
    };
  },

};

export {
  actTools,
};
