// 页面交互动作工具处理器（click、hover、set_value、type_text、press_key、scroll、upload_file）

import { DOM_SETTLE_MAX_MS, POST_ACTION_REACTION_MS, armActionSettle, parseSnapshotMode, scanDialogsDiff, settleAfterAction, settleDom, stopActionSettle } from "./dialogs-and-settle.js";
import { withTarget } from "./tabs-and-groups.js";
import { KEYS, aim, cdpClearHit, cdpElementInfo, cdpResolveNode, cdpSetValue, clearStamp, clickAt, clickVerified, clickVerifiedNode, focusForKeys, handleFromRef, keySpec, modMask, parseNodeRef, parseRef, redactIfSecret, resolveSelector, scrollTarget } from "./geometry-and-hit.js";
import { cdp, cdpSession, cursorPulse, cursorTo, ensureInteractive, grabMarkedElement, holdOopifSessions, inAllFrames, inFrame, nodeSendTarget, noteClickSpawn, releaseOopifSessions } from "./cdp-core.js";
import { attachActionSnapshot, capturePostActionSnapshot } from "./tools-read.js";
import { markTabDirty, nap } from "./state.js";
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
    { ref, selector, x, y, button = "left", clickCount = 1, modifiers, force = false, settleMs, snapshot, tabId: wantTab } = {},
    sid
  ) {
    const snapMode = parseSnapshotMode(snapshot);
    const tabId = await withTarget(sid, wantTab);
    const held = parseNodeRef(ref)?.targetId ? await holdOopifSessions(tabId) : null;
    const wantSettle = Math.min(DOM_SETTLE_MAX_MS, Math.max(0, Number(settleMs) || 0));
    const effSettle = wantSettle > 0 ? wantSettle : snapMode ? POST_ACTION_REACTION_MS : 0;
    let baseline = null;
    let settleCleaned = true;
    try {
      const { cx, cy, what, info, target, backendNodeId, hitCtx } = await aim(tabId, { ref, selector, x, y, force }, "点");
      if (!hitCtx?.sessionId) cursorTo(tabId, cx, cy, "click", Number(clickCount) > 1 ? "双击" : "点击");
      let cleaned = false;
      try {
        await ensureInteractive(tabId);
        if (effSettle > 0) {
          baseline = await armActionSettle(tabId);
          settleCleaned = !baseline.armed;
        }
        const opts = { button, clickCount: Number(clickCount), modifiers: modMask(modifiers) };
        noteClickSpawn(sid, tabId, { button, mask: opts.modifiers });
        if (target && !force) {
          const p = parseRef(target);
          const v = await clickVerified(tabId, p.frameId, p.idx, cx, cy, opts);
          Object.assign(info, v);
          cleaned = true;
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
      const fromPage = ["clicked", ...(dlg?.active ? ["activeDialog"] : []), ...(snapRes?.snapshot ? ["snapshot"] : [])];
      return {
        clicked: what,
        at: [cx, cy],
        ...info,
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
  async hover({ ref, selector, x, y, force = false, settleMs, tabId: wantTab } = {}, sid) {
    const tabId = await withTarget(sid, wantTab);
    const held = parseNodeRef(ref)?.targetId ? await holdOopifSessions(tabId) : null;
    try {
      const { cx, cy, what, info, hitCtx } = await aim(tabId, { ref, selector, x, y, force }, "悬停");
      const sessionId = hitCtx?.sessionId || null;
      if (!sessionId) cursorTo(tabId, cx, cy, "move", "悬停");
      await cdpClearHit(tabId, hitCtx?.mark, { sessionId });
      await ensureInteractive(tabId);
      await Promise.all([
        cdpSession(tabId, sessionId, "Input.dispatchMouseEvent", { type: "mouseMoved", x: 0, y: 0, button: "none" }),
        cdpSession(tabId, sessionId, "Input.dispatchMouseEvent", { type: "mouseMoved", x: cx, y: cy, button: "none" }),
      ]);
      const wait = Math.min(DOM_SETTLE_MAX_MS, Math.max(0, settleMs === undefined ? 300 : Number(settleMs) || 0));
      const settle = wait ? await settleDom(tabId, wait) : null;
      return {
        hovered: what,
        at: [cx, cy],
        waitedMs: settle ? settle.waitedMs : 0,
        ...(settle && !settle.settled
          ? { settleWarning: `等到预算见底 DOM 还在变${settle.noisyFrames?.length ? `（${settle.noisyFrames.join("、")}）` : ""}，读到的可能还是过渡中的状态。` }
          : {}),
        ...info,
        _fromPage: ["hovered"],
      };
    } finally {
      if (held) await releaseOopifSessions(tabId);
    }
  },

  // 给表单控件设值——按控件类型选对机制，并且**设完回读校验**：checkbox / radio 与 ARIA 控件
  // 走真点击，select 按 value / 文本 / 序号匹配选项再派发 input+change，文本类走可信输入。
  async set_value({ ref, selector, value, values, force = false, snapshot, tabId: wantTab } = {}, sid) {
    const snapMode = parseSnapshotMode(snapshot);
    const tabId = await withTarget(sid, wantTab);
    markTabDirty(tabId);
    const hasRef = ref !== undefined && ref !== null && String(ref).trim() !== "";
    const hasSel = selector !== undefined && selector !== null && String(selector).trim() !== "";
    if (hasRef && hasSel) {
      throw new Error(
        `ref 和 selector 只能给一个，收到了两个（ref=${JSON.stringify(ref)}、selector=${JSON.stringify(selector)}），什么都没设值。` +
          `手上有 ref 就只给 ref；否则给能唯一匹配目标控件的 CSS selector。`
      );
    }
    if (!hasRef && !hasSel) {
      throw new Error(
        "需要 ref 或 selector 之一：ref 来自 browser_read_page（ref_N / ref_N@f7）或 browser_find（ref_b123）；" +
          "或者给唯一匹配目标表单控件的 CSS selector（如 \"#status-filter\"）。"
      );
    }
    const vals = Array.isArray(values) ? values : Array.isArray(value) ? value : null;
    if (vals === null && (value === undefined || value === null))
      throw new Error('需要 value（要设的值）。清空传空字符串；多选下拉用 values: ["甲","乙"]（这一组就是最终选中集，传 [] 清空）。');
    const scalar = vals === null ? value : vals.length === 1 ? vals[0] : undefined;
    if (hasSel) {
      const found = await resolveSelector(tabId, selector, { verb: "设值", tool: "browser_set" });
      if (found.visibleCount > 1 || (found.visibleCount === 0 && found.matchCount > 1)) {
        throw new Error(
          `selector ${JSON.stringify(String(selector).trim())} 匹配到了多个控件（共 ${found.matchCount} 个，可见 ${found.visibleCount} 个），什么都没设值。` +
            `首项是 ${found.ref} ${found.what || ""}；请把 selector 写精确到唯一控件，或先 browser_read_page / browser_find 拿准确 ref 再调用 browser_set。`
        );
      }
      ref = found.ref;
    }
    const bridged = await handleFromRef(tabId, ref);
    const handle = bridged.handle;
    const nodeId = handle.backendNodeId;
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

        if (snapMode) {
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
          const r = await cdpResolveNode(tabId, handle, { force: !!force });
          point(r.x, r.y, "填写");
          if (force) await clickAt(tabId, r.x, r.y, { sessionId });
          else await clickVerifiedNode(tabId, nodeId, r.x, r.y, {}, r.hitCtx);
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

        const res = await cdpSetValue(tabId, nodeId, vals !== null && kind === "select" ? vals : scalar, kind, at);
        if (res.error) throw new Error(res.error);
        return { ref, kind, ...res };
      })();

      if (!snapMode) return coreOut;
      let settle = null;
      if (baseline) {
        settle = await settleAfterAction(tabId, POST_ACTION_REACTION_MS, baseline, { keepObserver: true }).catch(() => null);
      }
      settleCleaned = true;
      return attachActionSnapshot(tabId, sid, snapMode, coreOut, { navTriggered: !!settle?.navChanged });
    } finally {
      if (!settleCleaned) await stopActionSettle(tabId);
      if (bridged.unstamp) await bridged.unstamp();
      if (held) await releaseOopifSessions(tabId);
    }
  },

  // 打字。默认走可信输入（Input.insertText，perKey 时逐键发）；clear 先清空、pressEnter 打完回车；
  // 带 ref / selector 时先照 click 那条管线把目标聚焦好再打。
  async type_text({ text, ref, selector, clear = false, pressEnter = false, perKey = false, force = false, snapshot, tabId: wantTab } = {}, sid) {
    const snapMode = parseSnapshotMode(snapshot);
    const tabId = await withTarget(sid, wantTab);
    markTabDirty(tabId);
    if (selector && !ref) ref = (await resolveSelector(tabId, selector)).ref;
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
  async scroll({ direction = "down", amount = 400, x = 300, y = 300, ref, selector, tabId: wantTab } = {}, sid) {
    const tabId = await withTarget(sid, wantTab);
    if (ref && selector)
      throw new Error(
        `ref 和 selector 只能给一个，收到了两个（ref=${JSON.stringify(ref)}、selector=${JSON.stringify(selector)}），什么都没滚。`
      );
    if (ref || selector) return scrollTarget(tabId, { direction, amount, ref, selector });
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
    if (!before) return out;

    const wasAtEnd = isAtScrollEnd(before, direction);
    let after = before;
    for (const wait of [0, 40, 80, 160, 120]) {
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
    return out;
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
    if (ref && selector)
      throw new Error(
        `ref 和 selector 只能给一个，收到了两个（ref=${JSON.stringify(ref)}、selector=${JSON.stringify(selector)}），什么都没上传。` +
          `手上有 ref 就只给 ref（最准）；文件框被 display:none 藏着、read_page 列不出来时只给 selector。`
      );

    const tabId = await withTarget(sid, wantTab);
    markTabDirty(tabId);
    const token = `data-aic-upload-${Math.random().toString(36).slice(2, 10)}`;

    let frameId = 0;
    let frameNamed = false;
    let stamped = null;
    if (ref && parseNodeRef(ref) !== null) {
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

    if (mark?.notFound && selector && !frameNamed) {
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

    if (!mark.multiple && paths.length > 1) {
      await readBack();
      await failAfterStamp(
        `目标 <input type=file> 没有 multiple 属性，只能收 1 个文件，但给了 ${paths.length} 个。` +
          `浏览器遇到这种情况会静默只保留第一个、不报任何错，所以这里直接拦下。` +
          `要么只传一个文件，要么改用页面上支持多选的那个输入框。`
      );
    }

    let setErr = null;
    let grabbed = null;
    try {
      grabbed = await grabMarkedElement(tabId, token, { frameUrl: mark.url, inMainFrame: !frameId });
      if (!grabbed.objectId) {
        const e = new Error(
          frameId
            ? `目标已经在帧 f${frameId}（${mark.url}）里标记好了，但 CDP 侧在主文档、` +
              `${grabbed.frameCount ?? 0} 个同进程子帧、${grabbed.sessionCount ?? 0} 个跨进程帧会话里都没能把它捞成 objectId，` +
              `没法下发 setFileInputFiles。可能是那个帧刚刚导航过（重新 browser_read_page 再试），` +
              `或者它嵌得太深、超出了跨进程帧的探测层数。` +
              `稳妥办法：browser_new_tab 直接打开 ${mark.url}，在那个页面里上传。`
            : `标记好的元素在主世界里找不到了，页面可能正在重新渲染。重新 read_page 后重试。`
        );
        e.aicRaw = true;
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
    if (grabbed && grabbed.held) await releaseOopifSessions(tabId).catch(() => {});

    const back = await readBack();
    await cleanStamp();

    if (setErr) throw new Error(setErr.aicRaw ? setErr.message : `CDP 设置文件失败：${setErr.message}`);
    if (back.error) throw new Error(back.error);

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
        frame: frameId ? `f${frameId}` : undefined,
        frameUrl: frameId ? mark.url : undefined,
        crossProcessFrame: grabbed?.usedSessions || undefined,
      },
      changeFired: back.changeFired,
      changeDispatchedManually: back.changeDispatchedManually || undefined,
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
