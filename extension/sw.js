// Stagefinch — service worker
//
// 三件事：
//   1. 维持一条到 native host 的 stdio 通道（MV3 SW 会被杀，所以要能自愈）
//   2. 把收到的命令翻译成 chrome 调试器 API（CDP）/ chrome.tabs / chrome.scripting 调用
//   3. 只操作用户显式指定的那个已打开的标签页
//
// 它是全项目唯一的工具层：MCP server 经 native host 或 CDP 两条传输层打进来，
// 所有 browser_* 工具的实现都在这个文件里（工具表见 TOOLS）。

const HOST_NAME = "org.liangai.agent_in_chrome";

import { DEFAULT_STATE, DORMANT_SWEEP_ALARM, ORPHAN_SWEEP_ALARM, S, SW_BOOTED_AT, SW_HOOKS, agentBySid, agentLabel, attached, cancelledCalls, ensureRestored, groupLedgerDrop, groupLedgerTouch, humanHold, noteAgent, noteCancelled, ourTabs, persist, prefGet, prefSet, sessions, tabOwner, tabsOf } from "./sw/state.js";
import { ensureAgentWindow, envelopePageFor, groupColor, handleDebuggerDetach, handleTabCreated, handleTabGroupRemoved, handleTabRemoved, handleTabUpdated, housekeeping, onSessionEnd, openAgentWindow, orphanGroups, reclaimForSid, releaseTab, sweepDormant, sweepOrphanGroups, syncGroupTitle, ungroupIfEmptying } from "./sw/tabs-and-groups.js";
import { applyCursorPref, attach, collectAutoDismissed, collectFocusLosses, collectRecoveryReloads, detach, detachAll, ensureCursorPref, focusLossErrorSuffix, handleOverlayLeaseAlarm, handleStorageChanged, handleTabActivated, handleWindowFocusChanged } from "./sw/cdp-core.js";
import { COOKIE_ASK_PREFIX, COOKIE_GRANT_PREFIX, COOKIE_ONCE_PREFIX, cookieDomainKey, cookieGateStore, cookieGrantCovers, isSensitiveCookieDomain, pruneCookieGate } from "./sw/cookie-gate.js";
import { tabTools } from "./sw/tools-tabs.js";
import { readTools } from "./sw/tools-read.js";
import { actTools } from "./sw/tools-act.js";
import { debugTools } from "./sw/tools-debug.js";
import { handleDebuggerEvent } from "./sw/network-and-redact.js";

const VERSION = "0.63.0";
S.version = VERSION;

const TOOLS = {
  ...tabTools,
  ...readTools,
  ...actTools,
  ...debugTools,
};

SW_HOOKS.send = (...a) => send(...a);

// 顶层同步注册其余领域事件监听器（MV3 Service Worker 唤醒契约要求在模块首次同步求值阶段完成注册）
chrome.debugger.onDetach.addListener(handleDebuggerDetach);
chrome.debugger.onEvent.addListener(handleDebuggerEvent);
chrome.tabs.onActivated.addListener(handleTabActivated);
chrome.windows.onFocusChanged.addListener(handleWindowFocusChanged);
chrome.tabs.onRemoved.addListener(handleTabRemoved);
chrome.tabGroups.onRemoved.addListener(handleTabGroupRemoved);
chrome.tabs.onCreated.addListener(handleTabCreated);
chrome.tabs.onUpdated.addListener(handleTabUpdated);
chrome.storage.onChanged?.addListener?.(handleStorageChanged);
chrome.alarms.onAlarm.addListener(handleOverlayLeaseAlarm);

let lastDisconnect = null;
let agentUp = true;

// ---------------------------------------------------------------- native port

/* 把 Chrome 的原始报错翻译成能照着做的下一步 */
function explainDisconnect(raw) {
  const s = String(raw || "");
  if (/forbidden|not allowed/i.test(s)) {
    const myId = (globalThis.chrome?.runtime?.id) || "(未知)";
    return {
      code: "forbidden",
      raw: s,
      why: `host 配置里的扩展 ID 与本扩展不匹配（本扩展的实际 ID：${myId}）`,
      fix: "跑 npx stagefinch@latest install 重装（会把已知扩展 ID 都写进 host 配置）；装完不用重启 Chrome，扩展 30 秒内自动重连。若重装后仍不匹配，把上面的实际 ID 报给 https://github.com/Liang-HZ/stagefinch/issues",
    };
  }
  if (/not found|no such native/i.test(s)) {
    return {
      code: "not-found",
      raw: s,
      why: "找不到 native host 配置",
      fix: "在终端里跑 npx stagefinch@latest install 装上本机组件，或把下面的指令发给你的 AI agent 代劳（git 克隆用户跑 node scripts/install.mjs）。不用重启 Chrome——装完 30 秒内自动重连，点「立即重连」即时生效",
    };
  }
  if (/exited|crashed|Native host has exited/i.test(s)) {
    return {
      code: "exited",
      raw: s,
      why: "native host 启动后立刻退出了",
      fix: "看 ~/.agent-in-chrome/agent-in-chrome-host.log；多半是 launcher.sh 里的 node 路径失效了，重装可修",
    };
  }
  if (!s) return { raw: "", why: "连接已断开", fix: "agent 没在跑就属正常；否则点上面的「重新连接」" };
  return { raw: s, why: "连接失败", fix: "看 ~/.agent-in-chrome/agent-in-chrome-host.log" };
}

function send(msg) {
  if (!S.port) return false;
  try {
    S.port.postMessage(msg);
    return true;
  } catch (e) {
    lastDisconnect = explainDisconnect(String(e?.message || e));
    S.port = null;
    return false;
  }
}

// 拨号退避。轮询在结构上是必须的（native messaging 永远由扩展发起，外部进程唤不醒 SW）：
// 连续几轮拨号都没等到一次 call 就把周期拉长（30s → 60s → 120s 封顶），一有 call 立刻复位。
// 弹窗上的「重连」按钮永远是即时兜底。
const DIAL_PERIODS_MIN = [0.5, 1, 2];
const DIAL_TIER_KEY = "aic-dial-tier";
let dialTier = 0;
/* 本条 host 连接期间有没有见过 agent 的 call——退避与延迟 detach 都看它 */
let sawCallSinceConnect = false;

function scheduleDial() {
  chrome.alarms.create("aic-keepalive", {
    periodInMinutes: DIAL_PERIODS_MIN[Math.min(dialTier, DIAL_PERIODS_MIN.length - 1)],
  });
}
async function bumpDialTier() {
  if (dialTier >= DIAL_PERIODS_MIN.length - 1) return;
  dialTier++;
  try {
    await chrome.storage.session.set({ [DIAL_TIER_KEY]: dialTier });
  } catch {}
  scheduleDial();
}
async function resetDialTier() {
  if (dialTier === 0) return;
  dialTier = 0;
  try {
    await chrome.storage.session.set({ [DIAL_TIER_KEY]: 0 });
  } catch {}
  scheduleDial();
}

function connect() {
  if (S.port) return;
  try {
    S.port = chrome.runtime.connectNative(HOST_NAME);
  } catch (e) {
    S.port = null;
    lastDisconnect = explainDisconnect(String(e?.message || e));
    return;
  }
  sawCallSinceConnect = false;
  agentUp = true;
  S.port.onMessage.addListener(onHostMessage);
  S.port.onDisconnect.addListener(() => {
    const raw = chrome.runtime.lastError?.message || "";
    lastDisconnect = explainDisconnect(raw);
    S.port = null;
    if (!sawCallSinceConnect) bumpDialTier();
    chrome.alarms.create("aic-late-detach", { delayInMinutes: 2 });
  });
  lastDisconnect = null;
// bootedAt 是**这个 SW 实例**起来的时刻（= 磁盘上这份代码被读进来的时刻），browser_status 报它。
  send({ type: "hello", role: "extension", version: VERSION, bootedAt: SW_BOOTED_AT });
}

/*
 * 弹窗发起的配置读写：SW 只是转发员，落盘在 host（弹窗没有文件系统）。
 * 应答按 id 关联；host 没回（老版本 host、或恰好断开）就超时回错，
 * 别让弹窗的开关卡在转圈上。
 */
let cfgSeq = 0;
const cfgPending = new Map();
function hostConfig(msg) {
  return new Promise((resolve) => {
    const id = `cfg${++cfgSeq}`;
    if (!send({ ...msg, id })) return resolve({ ok: false, error: "未连接到本机组件，先点「重新连接」" });
    const t = setTimeout(() => {
      cfgPending.delete(id);
      resolve({ ok: false, error: "本机组件没有响应（可能是旧版本，跑一次 npx stagefinch update 更新）" });
    }, 3000);
    cfgPending.set(id, (r) => {
      clearTimeout(t);
      resolve(r);
    });
  });
}

async function onHostMessage(msg) {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "ping") {
    send({ type: "pong", ts: Date.now() });
    return;
  }
  if (msg.type === "agent-link") {
    agentUp = msg.up !== false;
    return;
  }
  if (msg.type === "config-result") {
    const cb = cfgPending.get(msg.id);
    if (cb) {
      cfgPending.delete(msg.id);
      cb(msg);
    }
    return;
  }
  if (msg.type === "session-end") {
    // 主人（MCP server）退了：把该会话（含它派生的全部 subagent 会话）标成休眠。
    // 只改组名、记 dormantAt，**一张标签页都不动**——server 退出 ≠ 对话结束，
    // 客户端会闲置回收再按需拉起 server，直接关页会把多步任务拦腰砍断。
    onSessionEnd(String(msg.session || "")).catch(() => {});
    return;
  }
  if (msg.type === "agent-update") {
    try {
      await ensureRestored();
      noteAgent(String(msg.session || ""), msg.agent);
      await persist();
    } catch {}
    return;
  }
  if (msg.type === "cancel") {
    // MCP 那头收到了 notifications/cancelled。规范（basic/patterns/cancellation）说
    // 服务端 SHOULD「Stop processing the cancelled request」——而「停下来」这件事
    // 只有工具层做得到：MCP server 那边把 promise 打回，浏览器这头的轮询循环
    // （wait_for / network_wait 动辄等几十秒）还在跑，用户 Ctrl-C 之后动作照旧继续。
    // 这一帧就是把停止的信号送到轮询循环手边。
    if (msg.id !== undefined && msg.id !== null) noteCancelled(String(msg.id));
    return;
  }
  if (msg.type !== "call") return;

  sawCallSinceConnect = true;
  resetDialTier();
  try {
    chrome.alarms.clear("aic-late-detach");
  } catch {}

  // TOOLS 是普通对象字面量，直接 `TOOLS[msg.tool]` 会顺着原型链摸到 constructor /
  // toString / __defineGetter__ 这些——它们都是函数，能穿过下面的 `!handler` 检查被
  // 当成工具调进来。够不到提权，但让 trace 记下一个不存在的「工具」、错误信息也说不清，
  // 是「没注册的名字也能调到东西」这条路。只认自有属性就把这条路堵死。
  const handler = Object.prototype.hasOwnProperty.call(TOOLS, msg.tool) ? TOOLS[msg.tool] : undefined;
  if (!handler) {
    send({ id: msg.id, type: "result", ok: false, error: `未知工具: ${msg.tool}` });
    return;
  }
  const sidStr = String(msg.session || "default");
  const callId = String(msg.id);
  const callCtx = { id: callId, cancelled: () => cancelledCalls.has(callId) };
  try {
    await Promise.all([ensureRestored(), ensureCursorPref()]);
    noteAgent(sidStr, msg.agent);
    if (!sessions.has(sidStr)) await reclaimForSid(sidStr).catch(() => {});
    const dormantS = sessions.get(sidStr);
    if (dormantS && dormantS.dormantAt) {
      delete dormantS.dormantAt;
      await syncGroupTitle(dormantS);
    }
    // 每个调用都带着发起它的会话 id，工具据此各管各的标签页。
    // 第三个参数是本次调用的可取消上下文（见 noteCancelled）：长等待的工具在自己的
    // 轮询循环里查它，别的工具原样忽略——加参数不改变任何既有工具的行为
    let data = await handler(msg.args || {}, sidStr, callCtx);
    await groupLedgerTouch(sessions.get(sidStr)?.groupId ?? null, sidStr).catch(() => {});
    // 自动处理过的弹窗（confirm 被取消、beforeunload 被接受……）在这里如实报出。
    // 挂在调用出口而不是各工具里：哪个工具触发的弹窗都逃不出这一道，不用去数调用点
    const auto = collectAutoDismissed(sidStr);
    if (auto.length && data && typeof data === "object" && !Array.isArray(data)) {
      data = { ...data, dialogAutoDismissed: auto.length === 1 ? auto[0] : auto };
    }
    // 为了甩掉外来扩展帧而被迫重新加载过的页，同样在这里如实报出（理由见 pendingReloads）
    const reloaded = collectRecoveryReloads(sidStr);
    if (reloaded.length && data && typeof data === "object" && !Array.isArray(data)) {
      data = { ...data, pageReloadedToRecover: reloaded.length === 1 ? reloaded[0] : reloaded };
    }
    // 同一条规矩的第三个收集器：为了甩掉外来扩展帧而撤过页面焦点（见 pendingFocusLoss）。
    // 和 reload 那条**各说各的**：同一次调用里先撤焦点、最后仍走到 reload 时两个字段都在
    const lostFocus = collectFocusLosses(sidStr);
    if (lostFocus.length && data && typeof data === "object" && !Array.isArray(data)) {
      data = { ...data, focusLostToRecovery: lostFocus.length === 1 ? lostFocus[0] : lostFocus };
    }
    if (msg.batchHint?.isLast !== false) {
      await persist();
    }
    // 被取消的调用不回结果：MCP 那头早已把这条从 pending 里摘掉、也不会给客户端回包，
    // 再送一帧过去只会让对面多一次「认不出的 id」的日志
    if (!cancelledCalls.delete(callId)) {
      send({ id: msg.id, type: "result", ok: true, data, page: envelopePageFor(sidStr, msg.args, data) });
    }
  } catch (e) {
    await persist();
    let text = String((e && e.message) || e);
    try {
      text += focusLossErrorSuffix(sidStr);
    } catch {}
    if (!cancelledCalls.delete(callId)) {
      send({ id: msg.id, type: "result", ok: false, error: text, page: envelopePageFor(sidStr, msg.args, null) });
    }
  }
}

// SW 被杀后靠 alarm 复活重连；host 侧每 20s 的 ping 负责在连着的时候续命。
// 启动先把退避档位从 storage.session 捞回来再排 alarm——SW 被回收不该把退避清零，
// 否则「回收 → 复位 30s → 又拨号 → 又回收」正是要修的那个循环
(async () => {
  try {
    const got = await chrome.storage.session.get(DIAL_TIER_KEY);
    if (typeof got?.[DIAL_TIER_KEY] === "number") dialTier = Math.min(got[DIAL_TIER_KEY], DIAL_PERIODS_MIN.length - 1);
  } catch {}
  scheduleDial();
})();
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === "aic-keepalive") connect();
  // 必须用 alarm 而不能 setTimeout：MV3 的 SW 随时被回收，宽限期比 SW 的命长得多
  if (a.name === DORMANT_SWEEP_ALARM) sweepDormant().catch(() => {});
  if (a.name === ORPHAN_SWEEP_ALARM) sweepOrphanGroups().catch(() => {});
  if (a.name === "aic-late-detach" && !sawCallSinceConnect) detachAll();
});
// 周期孤儿清扫必须常驻：冷启动家务（housekeeping）只在 SW 冷启动跑一次，而 native
// port 常连时 SW 可以几十小时不冷启动——复活组（见 ungroupIfEmptying）就在这种时段
// 出现并一直挂着。alarm 周期到点，孤儿最多活一个周期。
chrome.alarms.create(ORPHAN_SWEEP_ALARM, { periodInMinutes: 10, delayInMinutes: 10 });

ensureRestored();
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener((details) => {
  connect();
  // 商店是「正门」，但本机那一半（native host + MCP 注册）扩展装不了——没有文件系统。
  // 首次安装打开欢迎页，把唯一省不掉的那行 npx 命令交到用户手上（带复制按钮，
  // 还有「贴给你的 agent」的版本）。只在 reason === "install" 时开：更新/重载不打扰。
  if (details && details.reason === "install") {
    try {
      chrome.tabs.create({ url: chrome.runtime.getURL("welcome.html") });
    } catch {}
  }
});
connect();

// popup 用：查状态 / 手动重连 / 手动放开标签页 / 手动重载扩展
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  // 纵深防御：只认本扩展自己页面发来的消息。当前 manifest 没有 externally_connectable，
  // 别的网站/扩展本就发不进来，所以此刻不可利用；但这些消息里有重活——popup-close-all
  // 会以 sid="popup" 调 close_all({scope:"all"}) 关掉全部标签页，popup-reload 直接重载
  // 整个扩展。哪天有人给 manifest 加上 externally_connectable，这道 sender 校验就是防止
  // 那扇门被顺带打开的那一行。（同源消息 sender.id === runtime.id；缺 id 的一律不认。）
  if (_sender && _sender.id !== chrome.runtime.id) return;
  if (msg?.type === "popup-status") {
    ensureRestored()
      // 等家务跑完再算孤儿：能自动解散的这时已经解散了，剩下的才是真需要用户处置的
      .then(() => housekeeping())
      .then(() => orphanGroups())
      .then((orphans) =>
        reply({
          // 「连上了」= 本机组件这根管子在 **且** 它那头也连着 agent。
          // 只看 port 的话，Chrome 拉起了 host 而一个 agent 都没开时会显示「已连接」
          // 却什么都做不了（见 agentUp）。
          connected: !!S.port && agentUp,
          nativeInstalled: !!S.port,
          sawCall: !!sawCallSinceConnect,
          version: VERSION,
          lastDisconnect,
          attached: [...attached],
          orphans,
          agentWindow: S.agentWindowId == null ? null : { id: S.agentWindowId },
          sessions: [...sessions.entries()].flatMap(([k, v]) =>
            tabsOf(v).map((t) => ({
              session: k,
              label: v.label,
              state: v.state || DEFAULT_STATE,
              dormant: !!v.dormantAt,
              agent: agentLabel(v.agent),
              agentVersion: v.agent?.version || null,
              agentSurface: v.agent?.surface || null,
              agentWorkspace: v.agent?.workspace || null,
              agentWorkspaceKind: v.agent?.workspaceKind || null,
              agentSession: v.agent?.session || null,
              agentTask: v.agent?.task || null,
              agentTaskType: v.agent?.taskType || null,
              agentReported: v.agent?.title || v.agent?.name || null,
              color: groupColor(v),
              held: humanHold.has(t.tabId),
              ...t,
            }))
          ),
        })
      );
  } else if (msg?.type === "popup-close-group" || msg?.type === "popup-ungroup-group") {
    // 孤儿组的两个出口：关闭这组（页面没了）/ 解散分组（页面保留，只是移出组）
    const gid = Number(msg.groupId);
    ensureRestored()
      .then(async () => {
        const tabs = (await chrome.tabs.query({}).catch(() => [])).filter((t) => t.groupId === gid);
        await Promise.all(tabs.map((t) => detach(t.id)));
        if (msg.type === "popup-close-group") {
          try {
            // 关空一个组必须先 ungroup（见 ungroupIfEmptying 的头注释）：直接 remove
            // 会让整个组进「最近关闭」存档，用户一次 Cmd+Shift+T 就把它连页带组复活成
            // 一个账本不认识的新组——弹窗上那张没有身份行的「遗留」卡就是这么来的
            await ungroupIfEmptying(tabs.map((t) => t.id));
            await chrome.tabs.remove(tabs.map((t) => t.id));
          } catch {}
        } else {
          for (const t of tabs) {
            try {
              await chrome.tabs.ungroup(t.id);
            } catch {}
          }
        }
        for (const t of tabs) {
          tabOwner.delete(t.id);
          ourTabs.delete(t.id);
        }
        await persist();
        reply({ ok: true, count: tabs.length });
      })
      .catch((e) => reply({ error: String(e?.message || e) }));
  } else if (msg?.type === "popup-reconnect") {
    if (S.port) {
      try {
        S.port.disconnect();
      } catch {}
      S.port = null;
    }
    resetDialTier();
    connect();
    reply({ connected: !!S.port && agentUp });
  } else if (msg?.type === "popup-release") {
    // 用户点「全部放开」：这是显式意图，连归属一起清掉。
    // 逐页走 releaseTab（tab_release 走的同一条路），别只清内存里那几张表：页账本
    // 留着的话，账上仍然认这些页是 agent 的，15 分钟后 dissolveOrphanGroups 会把
    // 用户正用着的组自动解散；组账本留着则会让下一轮同 sid 的调用把它们又认回去。
    ensureRestored()
      .then(async () => {
        for (const [sid, s] of [...sessions.entries()]) {
          for (const t of tabsOf(s)) {
            await releaseTab(sid, t.tabId).catch(() => {});
            ourTabs.delete(t.tabId);
          }
          if (s.groupId != null) groupLedgerDrop(s.groupId);
        }
        detachAll();
        sessions.clear();
        tabOwner.clear();
        humanHold.clear();
        agentBySid.clear();
        await persist();
        reply({ ok: true });
      })
      .catch((e) => reply({ error: String(e?.message || e) }));
  } else if (msg?.type === "popup-hold-tabs" || msg?.type === "popup-unhold-tabs") {
    // 用户手动接管 / 交还（弹窗里那对按钮）。语义与「放开」的根本区别见 humanHold
    // 的头注释：接管是暂停不是放弃，归属和标签组都留着，只断调试器、立标记。
    const hold = msg.type === "popup-hold-tabs";
    ensureRestored()
      .then(async () => {
        let count = 0;
        for (const raw of Array.isArray(msg.tabIds) ? msg.tabIds : []) {
          const tabId = Number(raw);
          if (!tabOwner.has(tabId)) continue;
          if (hold) {
            if (humanHold.has(tabId)) continue;
            humanHold.add(tabId);
            // 立刻把页面还到用户手上：黄条、光标、光晕、焦点模拟随调试器一起消失
            //（可视化的擦除在 detach 里统一做——跟状态走，不跟操作走）
            await detach(tabId);
            count++;
          } else if (humanHold.delete(tabId)) {
            // 交还**立刻**重挂调试器：黄条和光晕马上回来，用户一眼确认「已经交还」。
            // 这不违反「自动路径不动用户的页面」——这一下正是用户自己点的。
            // 挂不上也不要紧（页面卡死/被关），下一次工具调用的幂等 attach 还会再试
            await attach(tabId).catch(() => {});
            count++;
          }
        }
        await persist();
        reply({ ok: true, count });
      })
      .catch((e) => reply({ error: String(e?.message || e) }));
  } else if (msg?.type === "popup-reload") {
    // 开发这个扩展时用：改完代码点一下就生效，不用去 chrome://extensions 点刷新。
    // 同名的 MCP 工具默认不注册（见 mcp/server.mjs 的 DEV_TOOLS），所以这个按钮
    // 是不开 AGENT_IN_CHROME_DEV 时唯一的重载入口。
    // 先回包再重载：reload() 一执行，popup 和 SW 的消息通道立刻就断了
    reply({ reloading: true, versionBefore: VERSION });
    setTimeout(() => chrome.runtime.reload(), 300);
  } else if (msg?.type === "popup-close-all") {
    ensureRestored()
      .then(() => TOOLS.close_all({ scope: "all" }, "popup"))
      .then((r) => persist().then(() => reply(r)))
      .catch((e) => reply({ error: String(e?.message || e) }));
  } else if (msg?.type === "popup-config") {
    // 工具档位面板。真源是 ~/.agent-in-chrome/config.json（见 mcp/config.mjs 头注释），
    // 这里不留副本：弹窗每次打开现读，改动经 host 落盘，server 靠 fs.watch 热更新
    (msg.patch ? hostConfig({ type: "config-set", patch: msg.patch }) : hostConfig({ type: "config-get" })).then(reply);
  } else if (msg?.type === "popup-cursor") {
    // 光标开关。放弹窗而不是做成 MCP 工具：这是给人调的偏好，
    // 每多一个工具就多占一份每个 agent 的系统提示预算，还多一个选错的机会
    ensureCursorPref().then(() => {
      if (typeof msg.on === "boolean" && msg.on !== S.cursorOn) {
        applyCursorPref(msg.on);
        prefSet("cursorOn", S.cursorOn);
      }
      reply({ on: S.cursorOn });
    });
  } else if (msg?.type === "popup-sepwin") {
    // 独立窗口开关。同光标开关：给人调的偏好，不做成 MCP 工具。
    // 只影响之后开的页；已经开着的页不搬家——搬家会动用户正看着的东西
    (async () => {
      if (typeof msg.on === "boolean") await prefSet("sepWin", msg.on);
      const sepWin = !!(await prefGet("sepWin"));
      reply({ on: sepWin });
      if (sepWin) await ensureRestored().then(ensureAgentWindow).catch(() => {});
    })().catch(() => reply({ on: false }));
  } else if (msg?.type === "popup-cookie-gate") {
    // 凭据借出面板：列待授权 + 已授权，以及「允许 / 允许一次 / 拒绝 / 撤销」四个动作。
    //
    // 授权**只能从这里进来**——它是全代码里唯一往 aic-cookie-grant-/-once- 写入的地方，
    // 而这条消息只认本扩展自己的页面发来的（函数顶上那道 sender 校验）。做成 MCP 工具
    // 就等于让 agent 自己给自己授权，整道闸当场作废。
    ensureRestored()
      .then(async () => {
        const now = Date.now();
        if (msg.action === "allow" || msg.action === "once") {
          const d = cookieDomainKey(msg.domain);
          if (!d) return { error: "没给域名" };
          // 敏感域**没有**长期授权这个选项：就算 UI 那边传了 allow，这里也降成一次性。
          // 闸的判据必须在闸这一侧兜住，不能指望调用方（哪怕调用方是自家弹窗）传对。
          const once = msg.action === "once" || isSensitiveCookieDomain(d);
          await chrome.storage.local.set({ [(once ? COOKIE_ONCE_PREFIX : COOKIE_GRANT_PREFIX) + d]: { t: now } });
          // 待授权按**实际 cookie 域**一域一条，所以一次 google.com 的请求会摊成
          // google.com / mail.google.com / accounts.google.com… 好几条。授权是按
          // 「本域 + 子域」生效的，点了 google.com 那几条子域就已经通了——不把它们
          // 一起划掉的话，用户会对着一排「点了也没用」的按钮再点五次。
          const { asks } = await cookieGateStore();
          const covered = [...asks.keys()].filter((k) => cookieGrantCovers(d, k));
          await chrome.storage.local.remove(covered.map((k) => COOKIE_ASK_PREFIX + k)).catch(() => {});
          await pruneCookieGate();
        } else if (msg.action === "deny") {
          await chrome.storage.local.remove(COOKIE_ASK_PREFIX + cookieDomainKey(msg.domain)).catch(() => {});
        } else if (msg.action === "revoke") {
          const d = cookieDomainKey(msg.domain);
          await chrome.storage.local.remove([COOKIE_GRANT_PREFIX + d, COOKIE_ONCE_PREFIX + d]).catch(() => {});
        }
        const { grants, once, asks } = await cookieGateStore();
        return {
          ok: true,
          // 待授权按「最近的在前」：用户打开弹窗时最关心的是刚刚被拒的那次
          asks: [...asks.entries()]
            .sort((a, b) => b[1].t - a[1].t)
            .map(([domain, v]) => ({ domain, n: v.n, agent: v.a, label: v.l, sensitive: isSensitiveCookieDomain(domain) })),
          grants: [...grants.entries()]
            .sort((a, b) => b[1] - a[1])
            .map(([domain, t]) => ({ domain, t, once: false })),
          onceGrants: [...once.keys()].map((domain) => ({ domain, once: true })),
        };
      })
      .then(reply)
      .catch((e) => reply({ error: String(e?.message || e) }));
  } else if (msg?.type === "popup-open-agent-window") {
    // 用户主动要看 agent 窗口。全屏时它是收在 Dock 里出生的，这是把它拿出来的**唯一**
    // 入口——自动拿出来正是那个会把用户从全屏空间拽走的动作，见 ensureAgentWindow。
    ensureRestored()
      .then(openAgentWindow)
      .then(reply)
      .catch((e) => reply({ ok: false, reason: String(e?.message || e) }));
  }
  return true;
});
