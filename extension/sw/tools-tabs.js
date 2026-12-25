// 会话、标签页管理、标签组、Cookie 迁移与导航工具处理器

import { DEFAULT_STATE, GROUP_TITLE, S, STATES, attached, capped, countInflightActionNet, groupLedgerWrite, humanHold, isOurGroup, ledgerRead, nap, ourTabs, persist, sess, sessions, tabOwner, tabsOf, throwIfHeld, waitForLoad } from "./state.js";
import { agentGroupCount, anchorUrl, assertNavigable, cdpNavigate, createAgentTab, dropTab, groupInto, groupTitle, heldTabs, holdTab, inMyGroup, lastDocStatus, listTabs, releaseBookkeeping, releaseTab, requireTarget, setState, syncGroupTitle, ungroupIfEmptying, withTarget } from "./tabs-and-groups.js";
import { armActionSettle, parseSnapshotMode, settleAfterAction, stopActionSettle } from "./dialogs-and-settle.js";
import { RELOAD_WAIT_MS, attach, cdp, detach, inAllFramesImmediate, takeFocusLoss, wakeTab } from "./cdp-core.js";
import { pageAgent } from "./injected-page.js";
import { attachActionSnapshot } from "./tools-read.js";
import { clearCookiesForImport, cookieDomainKey, cookieLoanGate, cookieSentToHost } from "./cookie-gate.js";

const VALID_WAIT_UNTIL = new Set(["load", "domcontentloaded", "commit"]);

function parseWaitUntil(waitUntil) {
  if (waitUntil === undefined || waitUntil === null || waitUntil === "") return "load";
  if (typeof waitUntil === "string" && VALID_WAIT_UNTIL.has(waitUntil)) return waitUntil;
  throw new Error(`waitUntil 只能是 "load" | "domcontentloaded" | "commit"，收到 ${JSON.stringify(waitUntil)}`);
}

function parseNavSettleMs(settleMs) {
  if (settleMs === undefined || settleMs === null) return undefined;
  const n = Number(settleMs);
  if (typeof settleMs === "boolean" || !Number.isFinite(n) || n < 0 || n > 10000) {
    throw new Error(`settleMs 需在 0..10000 之间，收到 ${JSON.stringify(settleMs)}`);
  }
  return Math.trunc(n);
}

function armNavReadyWaiter(tabId, waitMode, timeoutMs = 30000) {
  const budget = Math.max(100, Number(timeoutMs) > 0 ? Number(timeoutMs) : 30000);
  if (waitMode === "load") {
    return {
      wait: () => waitForLoad(tabId, budget),
      cancel: () => {},
    };
  }
  let done = false;
  let early = null;
  let resolveWait = null;
  let timer = null;
  let pollTimer = null;
  let sawFrameNav = false;

  const cleanup = () => {
    chrome.debugger?.onEvent?.removeListener?.(onDbg);
    chrome.tabs.onUpdated.removeListener(onUpdated);
    chrome.tabs.onRemoved.removeListener(onRemoved);
    if (timer !== null) clearTimeout(timer);
    if (pollTimer !== null) clearInterval(pollTimer);
    timer = null;
    pollTimer = null;
  };

  const finish = (state) => {
    if (done) return;
    done = true;
    cleanup();
    if (resolveWait) resolveWait(state);
    else early = state;
  };

  const onDbg = (source, method, params) => {
    if (source?.tabId !== tabId || source?.sessionId) return;
    if (method === "Page.frameNavigated" && !params?.frame?.parentId) {
      sawFrameNav = true;
      if (waitMode === "commit") finish("committed");
      return;
    }
    if (method === "Page.navigatedWithinDocument") {
      sawFrameNav = true;
      finish(waitMode === "commit" ? "committed" : "domcontentloaded");
      return;
    }
    if (method === "Page.domContentEventFired") {
      finish(waitMode === "commit" ? "committed" : "domcontentloaded");
      return;
    }
    if (method === "Page.loadEventFired") {
      finish("complete");
    }
  };

  const onUpdated = (id, info) => {
    if (id !== tabId) return;
    if (info?.status === "complete") finish("complete");
    else if (waitMode === "commit" && (typeof info?.url === "string" || info?.status === "loading")) {
      finish("committed");
    }
  };

  const onRemoved = (id) => {
    if (id === tabId) finish("gone");
  };

  chrome.debugger?.onEvent?.addListener?.(onDbg);
  chrome.tabs.onUpdated.addListener(onUpdated);
  chrome.tabs.onRemoved.addListener(onRemoved);

  return {
    cancel: () => {
      if (!done) {
        done = true;
        cleanup();
      }
    },
    wait: ({ committedViaCdp = false } = {}) => {
      if (done) return Promise.resolve(early);
      if (waitMode === "commit" && committedViaCdp) {
        finish("committed");
        return Promise.resolve("committed");
      }
      return new Promise((resolve) => {
        resolveWait = resolve;
        timer = setTimeout(() => finish("timeout"), budget);
        const probeReady = () => {
          if (done) return;
          if (!committedViaCdp && !sawFrameNav) return;
          cdp(tabId, "Runtime.evaluate", { expression: "document.readyState", returnByValue: true })
            .then((r) => {
              const rs = r?.result?.value;
              if (rs === "complete") finish("complete");
              else if (waitMode === "domcontentloaded" && rs === "interactive") finish("domcontentloaded");
            })
            .catch(() => {});
        };
        chrome.tabs.get(tabId).then(
          (t) => {
            if (done) return;
            if (!t) {
              finish("gone");
              return;
            }
            if (t.status === "complete") {
              finish("complete");
              return;
            }
            if (waitMode === "domcontentloaded") {
              probeReady();
              if (!done) pollTimer = setInterval(probeReady, 50);
            }
          },
          () => finish("gone")
        );
      });
    },
  };
}

async function runPostNavSettle(tabId, wantSettle, snapMode, waitMode = "load") {
  if (wantSettle !== undefined) {
    if (wantSettle <= 0) return;
    await wakeTab(tabId);
    const baseline = await armActionSettle(tabId);
    try {
      await settleAfterAction(tabId, wantSettle, baseline, {
        explicitSettle: true,
        skipLoadWait: waitMode !== "load",
      });
    } catch {
      await stopActionSettle(tabId);
    }
    return;
  }
  if (!snapMode) return;
  await wakeTab(tabId);
  const t0 = Date.now();
  let armed = false;
  try {
    const first = await capped(inAllFramesImmediate(tabId, pageAgent, ["settle", {}]), 150);
    armed = Array.isArray(first) && first.length > 0;
    if (!armed) return;
    const readyExpr =
      waitMode === "load"
        ? 'document.readyState === "complete"'
        : '(document.readyState === "complete" || document.readyState === "interactive")';
    const probeInteractive = () =>
      cdp(tabId, "Runtime.evaluate", {
        expression:
          `${readyExpr} && !!document.querySelector('a[href],button,input,select,textarea,[role="button"],[role="link"],[role="tab"],[role="menuitem"],[contenteditable="true"]')`,
        returnByValue: true,
      })
        .then((r) => r?.result?.value === true)
        .catch(() => false);
    for (;;) {
      const rem = 150 - (Date.now() - t0);
      if (rem <= 0) break;
      await nap(Math.min(45, rem));
      const left = 150 - (Date.now() - t0);
      if (left <= 0) break;
      const [pollRes, hasControls] = await Promise.all([
        capped(inAllFramesImmediate(tabId, pageAgent, ["settle", {}]), Math.max(25, left)),
        probeInteractive(),
      ]);
      if (!Array.isArray(pollRes) || !pollRes.length) break;
      let totalMut = 0;
      let minQuiet = Infinity;
      for (const r of pollRes) {
        const v = r?.result || {};
        totalMut += Number(v.mutations) || 0;
        if (!v.ok) minQuiet = 0;
        else minQuiet = Math.min(minQuiet, Math.max(0, Number(v.quietMs) || 0));
      }
      const inflight = countInflightActionNet(tabId, t0 - 5).count;
      if (inflight === 0 && hasControls && (totalMut === 0 || minQuiet >= 45)) break;
      if (inflight === 0 && totalMut > 0 && minQuiet >= 45) break;
      if (Date.now() - t0 >= 150) break;
    }
  } catch {
  } finally {
    if (armed) await capped(stopActionSettle(tabId), 150);
  }
}

const tabTools = {
  // 报本会话现在持有哪些标签页、连接状态，以及别的会话手上占着哪些页。
  async status(_args, sid) {
    const tabs = await chrome.tabs.query({});
    const s = sess(sid);
    const byId = new Map(tabs.map((t) => [t.id, t]));
    const held = [];
    for (const rec of heldTabs(sid)) {
      const t = byId.get(rec.tabId);
      if (!t) {
        tabOwner.delete(rec.tabId);
        dropTab(sid, rec.tabId);
        continue;
      }
      held.push({ tabId: t.id, url: t.url, title: t.title, active: !!t.active });
      holdTab(sid, t.id, t.url, t.title);
    }
    return {
      version: S.version,
      connected: !!S.port,
      session: sid,
      _fromPage: ["tabs", "target"],
      tabs: held,
      tabCount: held.length,
      // 只持有一个时才存在"当前标签页"这个概念；多个时给 null 是**刻意**的：
      // 谁也说不清多个里哪个是"当前"，猜一个就是串页面
      target: held.length === 1 ? held[0] : null,
      ...(held.length > 1
        ? {
            note:
              `本会话持有 ${held.length} 个标签页，所有操作都必须带 tabId（见上面的 tabs）。` +
              `不带会直接报错，不会替你挑一个。`,
          }
        : {}),
      groupId: s.groupId,
      label: s.label,
      state: s.state || DEFAULT_STATE,
      attachedTabs: [...attached],
      openTabCount: tabs.length,
      otherSessions: [...sessions.entries()]
        .filter(([k]) => k !== sid)
        .map(([k, v]) => {
          const ids = tabsOf(v).map((t) => t.tabId);
          return { session: k, label: v.label, tabIds: ids, tabId: ids[0] ?? null };
        })
        .filter((o) => o.tabIds.length > 0),
    };
  },

  /*
   * 让扩展重载自己。改完扩展代码后不用再去 chrome://extensions 点刷新，
   * 更不用重启 Chrome —— 这是「总是要我重启浏览器」的解药。
   */
  async reload_extension() {
    setTimeout(() => chrome.runtime.reload(), 300);
    return {
      reloading: true,
      versionBefore: S.version,
      note:
        "扩展将在 0.3 秒后重载，桥接会短暂断开并自动重连（约 1-2 秒）。所有会话接管中的标签页会被放开。" +
        "**versionBefore 是重载前的版本号，不是重载后的**——等桥接恢复后用 browser_status 确认新版本。",
    };
  },

  // 列出当前窗口的标签页，标出哪些归本会话、哪些在本会话的标签组里、哪些归别的会话管。
  async tabs_list({ match } = {}, sid) {
    const anchor = anchorUrl();
    const tabs = (await chrome.tabs.query({})).filter((t) => !anchor || t.url !== anchor);
    const needle = match ? String(match).toLowerCase() : null;
    const s = sess(sid);
    const mine = new Set(heldTabs(sid).map((t) => t.tabId));
    const list = tabs
      .map((t) => {
        const isMe = mine.has(t.id);
        const isInMyGroup = s.groupId != null && t.groupId === s.groupId;
        const isOther = tabOwner.has(t.id) && tabOwner.get(t.id) !== sid;
        return {
          tabId: t.id,
          windowId: t.windowId,
          title: t.title || "",
          url: t.url || "",
          active: !!t.active,
          // 本会话持有的（可能不止一个）
          isTarget: isMe,
          ownedByMe: isMe,
          usableDirectly: isMe,
          // 用户自己拖进本会话标签组的 = 明确授权，可以直接 tab_use
          inMyGroup: isInMyGroup,
          // 已经归别的会话管的标签页，别去抢
          ownedByOther: isOther,
          ...(isMe
            ? {}
            : {
                claimHint: isOther
                  ? "归另一个会话持有，不要操作"
                  : isInMyGroup
                    ? "已在你的标签组中，需先 browser_tab_use({tabId}) 接管"
                    : "未归本会话；需要时传 tab_use({ tabId, takeover: true })",
              }),
        };
      })
      .filter(
        (t) =>
          !needle ||
          t.title.toLowerCase().includes(needle) ||
          t.url.toLowerCase().includes(needle)
      );
    return { tabs: list, count: list.length, _fromPage: ["tabs"] };
  },

  /* 新开一个标签页，收进本会话专属的标签组，然后接管它 */
  async new_tab({ url, group = true, label, waitUntil, settleMs, snapshot } = {}, sid) {
    const snapMode = parseSnapshotMode(snapshot);
    const waitMode = parseWaitUntil(waitUntil);
    const wantSettle = parseNavSettleMs(settleMs);
    const target0 = assertNavigable(url ? String(url) : "about:blank");
    // 先开空白页并挂上调试器，再导航到目标 URL。
    const tab = await createAgentTab();
    const s = sess(sid);
    ourTabs.add(tab.id);
    holdTab(sid, tab.id, tab.url, tab.title, label);
    await attach(tab.id);

    if (group) {
      try {
        await groupInto(sid, tab.id, label);
      } catch (e) {
        console.warn("分组失败:", e);
      }
    }

    if (target0 !== "about:blank") {
      const waiter = armNavReadyWaiter(tab.id, waitMode, 30000);
      try {
        await cdpNavigate(tab.id, target0);
        await waiter.wait({ committedViaCdp: true });
      } catch (e) {
        waiter.cancel();
        // **标签页留着，但必须把它的 tabId 交出去。**
        const label2 = sess(sid).label;
        throw new Error(
          `${String(e?.message || e)}\n` +
            `标签页已经开出来了（tabId: ${tab.id}），停在 about:blank——地址没打开，页面是空的。` +
            `它已经计入本会话，接下来不带 tabId 的调用会因此直接报错。三条路挑一条：` +
            `换个地址重试用 browser_navigate({tabId:${tab.id}, url:"…"})（省一次开页）；` +
            `不要了就 browser_close_tab({tabId:${tab.id}})；` +
            `整批收尾用 browser_close_all({scope:"task"${label2 ? `, label:"${label2}"` : ""}}）。`
        );
      }
      await runPostNavSettle(tab.id, wantSettle, snapMode, waitMode);
    } else if (wantSettle !== undefined && wantSettle > 0) {
      await runPostNavSettle(tab.id, wantSettle, false, waitMode);
    }
    const fresh = await chrome.tabs.get(tab.id);
    const rec = holdTab(sid, fresh.id, fresh.url, fresh.title);
    const held = heldTabs(sid);
    const baseOut = {
      // tabId 排最前：它是后续每一次调用都要带上的东西
      tabId: rec.tabId,
      url: rec.url,
      // title 是网页自己写的（document.title），和 useTabId 这类我方指示同层——标出来
      title: rec.title,
      _fromPage: ["title"],
      grouped: !!group,
      ...(group ? { groupId: s.groupId } : {}),
      label: s.label,
      sessionTabCount: held.length,
      useTabId: "并行多页时后续操作须显式带 tabId: " + rec.tabId + "（持有 >1 页时漏传报错）",
    };
    return snapMode
      ? attachActionSnapshot(rec.tabId, sid, snapMode, baseOut, {
          allowFold: false,
          skipLoadWait: waitMode !== "load",
        })
      : baseOut;
  },

  /* 给本会话的标签组改名（任务名），组不存在则等下次开标签页时生效 */
  async set_label({ label } = {}, sid) {
    if (!label) throw new Error("需要 label");
    const s = sess(sid);
    s.label = String(label).slice(0, 40);
    if (s.groupId != null) groupLedgerWrite(s.groupId, s.agent, sid, s.label);
    await syncGroupTitle(s);
    return { session: sid, label: s.label, state: s.state, groupId: s.groupId };
  },

  // 改本会话的任务状态（running / attention / failed）：标签组的颜色跟着变，
  // 这是 agent 唯一不打扰用户的表达通道。
  async set_task_state({ state } = {}, sid) {
    if (!state) throw new Error("需要 state");
    if (!STATES.includes(state)) {
      throw new Error(`state 只能是 ${STATES.join(" | ")}，收到的是 ${state}`);
    }
    const s = sess(sid);
    await setState(sid, state);
    return {
      session: sid,
      state: s.state,
      label: s.label,
      groupTitle: groupTitle(s, await agentGroupCount()),
      groupId: s.groupId,
    };
  },

  /*
   * 接管一个用户已经打开的标签页。
   *
   * 默认**拒绝**——静默征用用户的页面看不见、也不安全。两条正当路径：
   *   1. 用户把标签页拖进本会话的标签组（明确授权，直接放行）
   *   2. 用户在对话里明确说"就用我开着的那个"，模型传 takeover: true
   * 其余情况一律引导去 new_tab 开自己的页。
   */
  async tab_use({ tabId, match, expectUrl, expectTitle, takeover = false, snapshot } = {}, sid) {
    const snapMode = parseSnapshotMode(snapshot);
    takeover = takeover === true;
    let tab;
    if (tabId != null) {
      tab = await chrome.tabs.get(Number(tabId)).catch(() => null);
      if (!tab) throw new Error(`标签页 ${tabId} 不存在（可能已关闭）`);
    } else if (match) {
      const needle = String(match).toLowerCase();
      const all = await chrome.tabs.query({});
      const hits = all.filter(
        (t) =>
          (t.title || "").toLowerCase().includes(needle) ||
          (t.url || "").toLowerCase().includes(needle)
      );
      if (hits.length === 0) throw new Error(`没有标签页匹配 "${match}"`);
      if (hits.length > 1) {
        throw new Error(
          `"${match}" 匹配到 ${hits.length} 个标签页，请改用 tabId：` +
            hits.map((t) => `${t.id}=${(t.title || "").slice(0, 40)}`).join(" | ")
        );
      }
      tab = hits[0];
    } else {
      throw new Error("需要 tabId 或 match 之一");
    }

    const owner = tabOwner.get(tab.id);
    if (owner && owner !== sid) {
      throw new Error(
        `标签页 ${tab.id} 正被另一个 agent 会话使用中，别去抢。用 new_tab 开自己的页面。`
      );
    }
    const alreadyMine = owner === sid;
    if (alreadyMine && (!tab.url || /^about:blank$/i.test(tab.url) || tab.status === "loading")) {
      await waitForLoad(tab.id, 10000).catch(() => {});
      tab = (await chrome.tabs.get(tab.id).catch(() => null)) || tab;
    }

    // Chrome 重启后 tabId 会被复用，用 url/title 快照兜底防认错
    if (expectUrl && !(tab.url || "").includes(expectUrl)) {
      throw new Error(`标签页 ${tab.id} 的 URL 是 ${tab.url}，与预期 ${expectUrl} 不符`);
    }
    if (expectTitle && !(tab.title || "").includes(expectTitle)) {
      throw new Error(`标签页 ${tab.id} 的标题是 ${tab.title}，与预期 ${expectTitle} 不符`);
    }
    try {
      assertNavigable(String(tab.url || ""));
    } catch (e) {
      throw new Error(`这个标签页的地址无法被调试器接管：${String(e?.message || e)}`);
    }
    if (!alreadyMine && /^about:/i.test(tab.url || "")) {
      throw new Error(`这个标签页的地址无法被调试器接管：${tab.url}（只接管 http/https 页面）`);
    }

    if (humanHold.has(tab.id)) {
      if (!takeover) throwIfHeld(tab.id);
      humanHold.delete(tab.id);
      persist();
    }

    const invited = await inMyGroup(sid, tab.id);
    if (!alreadyMine && !invited && !takeover) {
      throw new Error(
        `不要静默征用用户的标签页。${tab.id}「${(tab.title || "").slice(0, 30)}」是用户自己的页面，` +
          `直接接管他看不出来，而且你一导航就毁了他的现场。\n` +
          `改用 new_tab 开一张自己的（要同一个页面就把 url 传进去：${tab.url}）。\n` +
          `确实必须用他这一张时（用户明说"就用我开着的那个"，或页面上有他填了一半的表单），` +
          `再传 takeover: true。用户也可以把标签页拖进本会话的标签组来授权。`
      );
    }

    const s = sess(sid);
    // 同 new_tab：不释放本会话已有的标签页。一个会话可以同时持有多个。
    const rec = holdTab(sid, tab.id, tab.url, tab.title);
    await attach(tab.id);
    // 接管一定要看得见：收进本会话的标签组，用户立刻知道这页归 agent 了
    let grouped = false;
    try {
      await groupInto(sid, tab.id);
      grouped = true;
    } catch (e) {
      console.warn("接管后分组失败:", e);
    }
    const held = heldTabs(sid);
    const out = {
      tabId: rec.tabId,
      url: rec.url,
      title: rec.title,
      _fromPage: ["title"],
      grouped,
      via: invited && !alreadyMine ? "用户拖入标签组" : alreadyMine && !takeover ? "本会话已持有" : invited ? "用户拖入标签组" : "显式 takeover",
      sessionTabCount: held.length,
      note:
        "已接管并收进本会话标签组；release 时会还回原处。" +
        (held.length > 1 ? `本会话现在持有 ${held.length} 个标签页，后续操作必须带 tabId: ${rec.tabId}。` : ""),
    };
    return snapMode ? await attachActionSnapshot(rec.tabId, sid, snapMode, out) : out;
  },

  /* 把标签页收进本会话的标签组 */
  async tab_group({ label, tabId: wantTab } = {}, sid) {
    const tabId = await requireTarget(sid, wantTab);
    const gid = await groupInto(sid, tabId, label);
    const s = sess(sid);
    return { tabId, groupId: gid, label: s.label || GROUP_TITLE };
  },

  /* 关掉标签页（不给 tabId 且本会话只持有一个时，关那一个） */
  async close_tab({ tabId } = {}, sid) {
    // 显式给了 tabId 时先单独报「归别的会话管」——requireTarget 也拦得住，但那句
    // 文案是给「你写错了 tabId」用的，替别人关页要说得更直白
    const named = tabId != null ? Number(tabId) : null;
    if (named != null) {
      const owner = tabOwner.get(named);
      if (owner !== undefined && owner !== sid) throw new Error(`标签页 ${named} 归另一个会话管，不能替它关`);
    }
    // 收口到 requireTarget，判据统一成「只能关本会话持有的页」；不给 tabId、
    // 只持有一页时关那一页的隐式行为由 requireTarget 自己保住。
    const id = await requireTarget(sid, tabId);
    throwIfHeld(id);
    const tab = await chrome.tabs.get(id).catch(() => null);
    if (!tab) throw new Error(`标签页 ${id} 不存在`);
    await releaseTab(sid, id);
    await ungroupIfEmptying([id]);
    await chrome.tabs.remove(id);
    return { closed: id, title: tab.title, url: tab.url, _fromPage: ["title"] };
  },

  // 清理标签页。三档，一档比一档宽：
  //   task（默认）  只清**本次任务**开的页
  //   session       清整份会话清单（这个 sid 名下的全部，可能含别轮对话开的页）
  //   all           跨会话大扫除，会关别的 agent 正在用的页，须用户明确要求
  // 只关自己开的：用户拖进标签组的那些是他的东西，移出组还给他，绝不删。
  // task 档下清单里混着两个及以上任务名时**一张都不关**，把按任务名分好的清单交回去，
  // 让调用方带 label:"我的任务名" 点名，或显式 scope:"session" 认下「连别的一起清」。
  async close_all({ scope = "task", label = null } = {}, sid) {
    const tracked = new Set(
      (scope === "all" ? [...sessions.values()] : [sess(sid)])
        .map((s) => s.groupId)
        .filter((g) => g != null && g >= 0)
    );

    // **组不是唯一的抓手。** 遗留组会被 dissolveOrphanGroups 自动解散（不解散的话，
    // 它活到关窗那一刻就会在书签栏上留一个永久的保存组），解散之后那些页就没有组
    // 可认了——只按组找的话，这个逃生舱会在最需要它的时候变哑。页账本认的是页本身，
    // 跟组在不在没关系。
    const trackedTabs = new Set();
    if (scope === "all") {
      try {
        const allGroups = await chrome.tabGroups.query({});
        const allTabs = await chrome.tabs.query({}).catch(() => []);
        const ledger = await ledgerRead();
        for (const g of allGroups) {
          if (isOurGroup(g, allTabs.filter((t) => t.groupId === g.id), ledger)) tracked.add(g.id);
        }
        for (const t of allTabs) if (ledger.has(t.id)) trackedTabs.add(t.id);
      } catch {}
    }

    const heldSet = new Set();
    for (const s of scope === "all" ? [...sessions.values()] : [sess(sid)])
      for (const t of tabsOf(s)) heldSet.add(t.tabId);

    if (tracked.size === 0 && trackedTabs.size === 0 && heldSet.size === 0)
      return { closed: [], released: [], note: "没有 agent 的标签页" };

    const tabs = await chrome.tabs.query({});
    const toClose = [];
    const toRelease = [];
    let partial = false;
    let keptTasks = null;
    for (const t of tabs) {
      if (!tracked.has(t.groupId) && !trackedTabs.has(t.id) && !heldSet.has(t.id)) continue;
      // 用户手动接管中的页：他正在上面干活，收尾大扫除也绝不能关——只释放归属。
      // 不设这条的话，「手动接管」挡得住每一次点击，却挡不住一句 close_all
      if (humanHold.has(t.id)) toRelease.push(t);
      // 用户拖进来的（我们记录了归属但不是自己开的）→ 还给他
      else if (tabOwner.has(t.id) && !ourTabs.has(t.id)) toRelease.push(t);
      // 自己开的关掉；重启后靠账本认回的那批（scope:"all" 才找）也算自己开的
      else if (ourTabs.has(t.id) || trackedTabs.has(t.id)) toClose.push(t);
      else toRelease.push(t);
    }

    // ---- task 档：这份清单里混着别的任务吗（见本函数头注释）
    if (scope === "task") {
      const openedAs = new Map(tabsOf(sess(sid)).map((t) => [t.tabId, t.openedAs ?? null]));
      const byTask = new Map();
      for (const t of toClose) {
        const k = openedAs.get(t.id) ?? null;
        if (!byTask.has(k)) byTask.set(k, []);
        byTask.get(k).push(t);
      }
      const named = [...byTask.keys()].filter((k) => k !== null);
      if (named.length > 1) {
        const want = typeof label === "string" && label.trim() ? label.trim() : null;
        const mine = want !== null ? byTask.get(want) : undefined;
        if (!mine) {
          // 一张都不动。名字没带对也算没带——宁可让调用方再来一次，也不能拿一个
          // 会漂的字段去猜「哪些是你的」，猜错就是把别人正在用的页关了
          return {
            closed: [],
            released: [],
            closedCount: 0,
            releasedCount: 0,
            blocked: "mixed-tasks",
            warning: "本次未关闭任何标签页（closedCount=0）：存在多任务标签页，请带上 label 或使用 browser_close_tab 逐页关闭",
            tasks: [...byTask.entries()].map(([k, v]) => ({
              label: k,
              tabCount: v.length,
              tabIds: v.map((t) => t.id),
            })),
            note:
              "没有关任何页：这份清单里混着不止一个任务开的页（上面 tasks 按任务名列出来了）。" +
              "这个客户端下一个 MCP 进程可能服务好几轮对话，它们共用这一份清单，" +
              "所以直接全关会关掉别轮对话正在用的页。" +
              "要清你自己那些：带上 label:\"<你的任务名>\"；" +
              "确实要连别的一起清：显式 scope:\"session\"；单张页用 browser_close_tab。" +
              (want ? ` 你带的 label:"${want}" 在这份清单里没有对应的页。` : ""),
          };
        }
        // 点到名了：只清这个任务的，别人的原样留着（连 release 都不做——
        // 借来的页是那一轮对话跟用户借的，不该由这一轮还回去）
        toClose.length = 0;
        toClose.push(...mine);
        toRelease.length = 0;
        partial = true;
        keptTasks = [...byTask.entries()]
          .filter(([k]) => k !== want)
          .map(([k, v]) => ({ label: k, tabCount: v.length, tabIds: v.map((t) => t.id) }));
      }
    }

    const closingIds = toClose.map((t) => t.id);
    const releaseIds = toRelease.map((t) => t.id);
    const closingSet = new Set(closingIds);
    const mine = [...closingIds, ...releaseIds];
    await Promise.allSettled(mine.map((id) => detach(id, { closing: closingSet.has(id) })));
    if (releaseIds.length === 1) {
      try {
        await chrome.tabs.ungroup(releaseIds[0]);
      } catch {}
    } else if (releaseIds.length > 1) {
      try {
        await chrome.tabs.ungroup(releaseIds);
      } catch {
        await Promise.allSettled(releaseIds.map((id) => Promise.resolve().then(() => chrome.tabs.ungroup(id))));
      }
    }
    for (const id of releaseIds) {
      // 账目走和 tab_release 同一段（归属、接管标记、持有列表、认领账本、自开标记）。
      releaseBookkeeping(tabOwner.get(id), id);
    }
    if (closingIds.length) {
      // 防复活：这一批会把哪个组关空，先解散哪个组（此时借来的/搭车的页已 ungroup 完，
      // 组里剩下的正是要关的这批）——否则组进「最近关闭」，一次 Cmd+Shift+T 就复活
      await ungroupIfEmptying(closingIds);
      try {
        await chrome.tabs.remove(closingIds);
      } catch {}
      for (const id of closingIds) {
        tabOwner.delete(id);
        ourTabs.delete(id);
      }
    }
    // 只清了一个任务时，清单上别的任务那几条**必须留着**：它们的页还开着，
    // 从清单里抹掉就等于把还活着的页变成谁也够不着的孤儿
    const gone = new Set([...toClose, ...toRelease].map((t) => t.id));
    for (const [k, s] of sessions) {
      if (scope !== "all" && k !== sid) continue;
      s.tabs = partial ? tabsOf(s).filter((t) => !gone.has(t.tabId)) : [];
      delete s.target;
      if (!tabsOf(s).length) s.groupId = null;
    }

    return {
      closed: toClose.map((t) => ({ tabId: t.id, title: t.title, url: t.url })),
      released: toRelease.map((t) => ({ tabId: t.id, title: t.title })),
      closedCount: toClose.length,
      releasedCount: toRelease.length,
      keptOtherTasks: partial ? tabsOf(sess(sid)).length : undefined,
      // 数字之外还要给句柄：没有 tabId 就等于告诉人「你还有东西没收拾」却不给他工具
      kept: partial ? keptTasks : undefined,
      note: partial
        ? `只清了 label:"${label}" 这个任务开的页；这份清单里还有 ${tabsOf(sess(sid)).length} 张是别的任务开的，一张都没动` +
          `（上面 kept 按任务名列了 tabId）。如果那些其实也是你这一轮开的——中途用 browser_tab_group ` +
          `改过任务名就会这样，openedAs 记的是**开每张页那一刻**的名字——照着 kept 里的 label 再调一次，` +
          `或者用 browser_close_tab 逐个关。`
        : toRelease.length
          ? "用户拖进来的标签页已移出标签组还给他，没有关闭"
          : undefined,
    };
  },

  // 导出浏览器的 cookie。用途只有一个：把一份登录态搬到**另一个实例**上去。全程走 CDP
  // 原生的 `Storage.getCookies`，一行注入都没有。
  // **导出的东西等价于可直接冒用的完整会话凭据**，所以默认在扩展侧就把 value 换成长度摘要，
  // 只报有哪些、多少条、每个值多长；要原文必须显式 revealSecrets:true。真正的搬运走 outFile
  // 那条路（由 MCP 侧落盘成 0600 文件，明文不进模型上下文、不进 trace）。
  // 脱敏下沉到扩展侧是刻意的：绕过或替换掉 MCP 那一层的路径，一样拿不到裸凭据。
  async cookies_export({ domains = null, revealSecrets = false, _internalReveal = false, tabId: wantTab } = {}, sid) {
    const tabId = await withTarget(sid, wantTab);
    const res = await cdp(tabId, "Storage.getCookies", {});
    let cookies = Array.isArray(res?.cookies) ? res.cookies : [];
    // 归一化和「一条授权覆不覆盖某个域」都用闸那边的同一份实现——两处口径必须一致
    // （cookieDomainKey / cookieGrantCovers 的头注释各自说过一遍），手抄一份迟早分叉
    const want = Array.isArray(domains) ? domains.map(cookieDomainKey).filter(Boolean) : null;
    if (want && want.length) {
      cookies = cookies.filter((c) => want.some((w) => cookieSentToHost(c, w)));
    }
    const domainCount = {};
    for (const c of cookies) domainCount[c.domain] = (domainCount[c.domain] || 0) + 1;
    // 统计（session/httpOnly/partitioned/domain）全都不看 value，所以对 value 脱敏
    // 不影响它们；脱敏只动 value 这一个字段，其余属性（name/domain/path/…）照旧。
    const reveal = revealSecrets === true || _internalReveal === true;
    // 真值要离开扩展了 —— 这是唯一的咽喉，两条路（进上下文 / 进磁盘）都从这儿过。
    // 没授权就在这里抛，一条 cookie 都不往外走。判据和取舍见 cookieLoanGate 上面
    // 那一整段；打码那条路（reveal 为假）刻意不拦。
    if (reveal) await cookieLoanGate(cookies, sid);
    const outCookies = reveal
      ? cookies
      : cookies.map((c) => ({ ...c, value: `«已打码 ${String(c.value ?? "").length} 字符»` }));
    return {
      count: cookies.length,
      domains: domainCount,
      sessionCookies: cookies.filter((c) => c.session || c.expires === -1).length,
      httpOnly: cookies.filter((c) => c.httpOnly).length,
      partitioned: cookies.filter((c) => c.partitionKey).length,
      // 明文只在两种情况下给出去：显式要原文（revealSecrets），或 MCP 侧要拿它落盘
      // （_internalReveal，见头注释的契约）。后者由协议层在 post 里摘掉，不会流进模型上下文。
      cookies: outCookies,
      revealed: reveal,
      note: reveal
        ? "cookies 里是**可直接冒用的完整会话凭据**（含 httpOnly 的明文值）。" +
          "搬到另一个实例用 browser_cookies_import；要落盘请用 outFile（会写成仅本人可读的文件），" +
          "别把它贴进聊天或提交进仓库。"
        : "cookie 的 value 已在扩展侧换成长度摘要（«已打码 N 字符»），不是真值。" +
          "要搬到另一个实例，走 browser_cookies_export 的 outFile（明文由 MCP 侧直接落成仅本人可读的文件，" +
          "不经过你），再把那个路径交给 browser_cookies_import 的 inFile；确需在上下文里看明文才传 revealSecrets:true。",
    };
  },

  // 把导出的 cookie 种进**本实例**，然后读回校验。用 CDP 原生的 `Storage.setCookies` 原样回灌。
  // **读回校验不是保险，是必需的**：setCookies 有好几种「返回成功但根本没落地」且一声不吭，
  // 所以这里一律读回来比对，把没种上的点名报出去。
  async cookies_import({ cookies, clearFirst = false, tabId: wantTab } = {}, sid) {
    if (!Array.isArray(cookies) || !cookies.length)
      throw new Error(
        "需要 cookies（browser_cookies_export 导出的那个数组），什么都没做。" +
          "从 export 落盘的文件导入的话，把路径传给 inFile——文件由 MCP 侧读，明文不用经过你。"
      );
    const tabId = await withTarget(sid, wantTab);
    // 只留 CDP 认的字段，别把导出时那些附加字段（size 之类）当规范字段传
    const payload = cookies.map((c) => {
      const out = { name: c.name, value: c.value, domain: c.domain, path: c.path };
      for (const k of ["secure", "httpOnly", "sameSite", "expires", "priority", "sameParty", "sourceScheme", "sourcePort", "partitionKey"])
        if (c[k] !== undefined && c[k] !== null) out[k] = c[k];
      return out;
    });
    const clearedDomains = clearFirst ? await clearCookiesForImport(tabId, payload) : [];
    await cdp(tabId, "Storage.setCookies", { cookies: payload });

    // 读回比对：键是 name+domain+path+分区，同名 cookie 在不同分区是**不同的行**
    const keyOf = (c) =>
      [c.name, c.domain, c.path, c.partitionKey ? JSON.stringify(c.partitionKey) : ""].join("\u0000");
    const after = new Set(((await cdp(tabId, "Storage.getCookies", {}))?.cookies || []).map(keyOf));
    const missing = payload.filter((c) => !after.has(keyOf(c)));
    const why = (c) => {
      if (c.sameSite === "None" && !c.secure) return "SameSite=None 但没有 secure，浏览器直接丢弃";
      if (c.expires !== undefined && c.expires !== -1 && c.expires * 1000 < Date.now()) return "expires 已经过期";
      return "没落地，最可能是同一个注册域 cookie 数超了上限（Chrome 到 180 条就淘汰到 150 条，丢最老的）";
    };
    return {
      requested: payload.length,
      imported: payload.length - missing.length,
      cleared: !!clearFirst,
      clearedDomains,
      ...(clearFirst
        ? {
            clearedNote:
              `clearFirst 只清了 payload 涉及的${clearedDomains.length ? ` ${clearedDomains.length} 个` : ""}域` +
              `（${clearedDomains.join("、") || "这几个域本来就没有旧行"}），**不动别的域**。` +
              "要清整个浏览器的 cookie 请用户自己在浏览器里做——那是不可逆的，不该由一次导入顺手带过去。",
          }
        : null),
      ...(missing.length
        ? {
            missing: missing.map((c) => ({ name: c.name, domain: c.domain, why: why(c) })),
            note:
              `有 ${missing.length} 条没种上。Storage.setCookies 对这几种情况**返回成功但不落地**，` +
              "所以这里是读回来比对过的，不是照抄返回值。",
          }
        : {
            note:
              "全部种上了（读回校验过）。注意：只迁 cookie **覆盖不了**把 token 放 localStorage / " +
              "IndexedDB 的站点（Firebase Auth、MSAL、Supabase 这类），那种站点的症状是「导入成功但仍然未登录」。",
          }),
    };
  },

  /*
   * 放开标签页。持有多个时必须点名 tabId（或 all:true 全放），
   * 同 requireTarget 的理由：替别人放开一个正在用的标签页，和串页面一样糟。
   */
  async tab_release({ tabId, all = false } = {}, sid) {
    const held = heldTabs(sid);
    if (!held.length) return { released: false, note: "本会话没接管任何标签页" };

    let targets;
    if (all) {
      targets = held.slice();
    } else if ((tabId === undefined || tabId === null) && held.length > 1) {
      throw new Error(
        `本会话持有 ${held.length} 个标签页，没说要放开哪一个，什么都没做。` +
          `带上 tabId，或传 all:true 全部放开：\n` +
          listTabs(held)
      );
    } else {
      const id = await requireTarget(sid, tabId);
      targets = [held.find((t) => t.tabId === id) || { tabId: id }];
    }

    const out = [];
    for (const t of targets) {
      // 借来的页要还回原处：移出标签组，恢复成用户原来那样。
      // 自己开的页留在组里（用户一眼知道哪些是 agent 开的），该关就 close_tab。
      let ungrouped = false;
      if (!ourTabs.has(t.tabId)) {
        try {
          await chrome.tabs.ungroup(t.tabId);
          ungrouped = true;
        } catch (e) {
          console.warn("移出标签组失败:", e);
        }
      }
      await releaseTab(sid, t.tabId);
      out.push({ ...t, ungrouped });
    }

    return {
      released: true,
      ...out[0],
      releasedTabs: out,
      count: out.length,
      remaining: heldTabs(sid).length,
      note: out.some((t) => t.ungrouped) ? "已还给用户，移出标签组" : "已放开",
    };
  },

  // 导航。本会话一个标签页都没有、而这次又是「去某个 URL」时，直接替它开一页。
  // 三条边界刻意不动：只有**零个**标签页才自动开（持有多个却没点名 tabId 照旧报错）；
  // action=back|forward|reload 不自动开；明确传了 tabId 的不自动开。
  async navigate(
    { url, action, timeoutMs = 30000, bypassCache = false, waitUntil, settleMs, snapshot, tabId: wantTab } = {},
    sid
  ) {
    const snapMode = parseSnapshotMode(snapshot);
    const waitMode = parseWaitUntil(waitUntil);
    const wantSettle = parseNavSettleMs(settleMs);
    const noTab = wantTab === undefined || wantTab === null || String(wantTab).trim() === "";
    if (url && !action && noTab && heldTabs(sid).length === 0) {
      const opened = await tabTools.new_tab(
        {
          url,
          group: true,
          ...(waitUntil !== undefined ? { waitUntil } : {}),
          ...(settleMs !== undefined ? { settleMs } : {}),
          ...(snapMode ? { snapshot: snapMode } : {}),
        },
        sid
      );
      return {
        ...opened,
        autoOpened: true,
        note:
          "本会话原本一个标签页都没有，已经替你开了一页并导航过去。" +
          "后续操作带上这个 tabId；用 browser_set_label 给标签组按当前任务命个名，用户就知道 agent 在动哪些页面。",
      };
    }
    if (!url && !action) throw new Error("需要 url 或 action(back|forward|reload)");
    if (action && action !== "reload" && action !== "back" && action !== "forward") {
      throw new Error(`未知 action: ${action}（只能是 back|forward|reload）`);
    }
    const target = url && !action ? assertNavigable(String(url)) : null;

    let tabId;
    let clearedForeignFrame = false;
    let rescuedFocusLoss = null;
    try {
      tabId = await withTarget(sid, wantTab);
    } catch (e) {
      // 外来扩展帧把标签页锁死时，这里用浏览器进程侧的 tabs.update / reload 换掉文档再挂调试器。
      // 边界：**只对 agent 自己开的页**，且只在调用方自己要求导航时；back/forward 不走这条。
      const id = Number(wantTab ?? heldTabs(sid)[0]?.tabId);
      const canRescue =
        e?.aicForeignExtFrame && Number.isFinite(id) && ourTabs.has(id) && (target || action === "reload");
      if (!canRescue) throw e;
      rescuedFocusLoss = takeFocusLoss(id);
      if (target) await chrome.tabs.update(id, { url: target });
      else await chrome.tabs.reload(id, { bypassCache: !!bypassCache });
      await capped(waitForLoad(id, RELOAD_WAIT_MS), RELOAD_WAIT_MS + 500).catch(() => {});
      tabId = await withTarget(sid, id);
      clearedForeignFrame = true;
    }

    let state;
    if (!clearedForeignFrame) {
      const waiter = armNavReadyWaiter(tabId, waitMode, timeoutMs);
      let committedViaCdp = false;
      try {
        if (action) {
          if (action === "reload") await chrome.tabs.reload(tabId, { bypassCache: !!bypassCache });
          else if (action === "back") await chrome.tabs.goBack(tabId);
          else if (action === "forward") await chrome.tabs.goForward(tabId);
        } else {
          await cdpNavigate(tabId, target);
          committedViaCdp = true;
        }
        state = await waiter.wait({ committedViaCdp });
      } catch (e) {
        waiter.cancel();
        throw e;
      }
    } else {
      state = await armNavReadyWaiter(tabId, waitMode, timeoutMs).wait({ committedViaCdp: true });
    }
    await runPostNavSettle(tabId, wantSettle, snapMode, waitMode);
    const tab = await chrome.tabs.get(tabId);
    if (tabOwner.get(tabId) === sid) holdTab(sid, tabId, tab.url, tab.title);
    // title 是网页自己写的（document.title），和 load 这类我方字段同层——标出来
    const baseOut = {
      tabId,
      url: tab.url,
      title: tab.title,
      _fromPage: ["title"],
      load: state,
      ...(lastDocStatus(tabId) || {}),
      // 走了救援路就必须说出来：这次导航顺带把页面上原有的东西冲掉了。
      // 调用方是主动要求导航的，所以这不是意外，但「填过的要重填」得让它知道
      ...(rescuedFocusLoss ? { focusLostToRecovery: rescuedFocusLoss } : {}),
      ...(clearedForeignFrame
        ? {
            clearedForeignExtFrame: true,
            note:
              "这一页原本被别的扩展注入的框架锁死（调试器挂不上）。这次导航是从浏览器进程侧直接换掉文档、" +
              "再把调试器挂回来的——外来框架随旧文档一起没了。页面上之前填过的内容也一起没了，要的话重填一遍。",
          }
        : {}),
    };
    return snapMode
      ? attachActionSnapshot(tabId, sid, snapMode, baseOut, {
          allowFold: false,
          skipLoadWait: waitMode !== "load",
        })
      : baseOut;
  },

};

export {
  tabTools,
};
