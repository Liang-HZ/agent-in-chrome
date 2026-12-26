// Stagefinch — service worker
//
// 三件事：
//   1. 维持一条到 native host 的 stdio 通道（MV3 SW 会被杀，所以要能自愈）
//   2. 把收到的命令翻译成 chrome 调试器 API（CDP）/ chrome.tabs / chrome.scripting 调用
//   3. 只操作用户显式指定的那个已打开的标签页
//
// 它是全项目唯一的工具层：MCP server 经 native host 或 CDP 两条传输层打进来，
// 所有 browser_* 工具的实现都在这个文件里（工具表见 TOOLS）。

const HOST_NAME = "dev.stagefinch.host";
const LEGACY_HOST_NAME = "org.liangai.agent_in_chrome";

import { DEFAULT_STATE, DORMANT_SWEEP_ALARM, ORPHAN_SWEEP_ALARM, PENDING_UPDATE_KEY, S, SW_BOOTED_AT, SW_HOOKS, activeSessionCounts, agentBySid, agentLabel, attached, cancelledCalls, collectOpenHosts, detectBrowserName, ensureProfileIdentity, ensureRestored, genRuntimeId, groupLedgerDrop, groupLedgerTouch, humanHold, isValidProfileId, noteAgent, noteCancelled, ourTabs, persist, prefGet, prefSet, sanitizeProfileMeta, sessions, setProfileId, setProfileMeta, tabOwner, tabsOf } from "./sw/state.js";
import { ensureAgentWindow, envelopePageFor, groupColor, handleDebuggerDetach, handleTabCreated, handleTabGroupRemoved, handleTabRemoved, handleTabUpdated, housekeeping, onSessionEnd, openAgentWindow, orphanGroups, reclaimForSid, releaseTab, sweepDormant, sweepOrphanGroups, syncGroupTitle, ungroupIfEmptying } from "./sw/tabs-and-groups.js";
import { applyCursorPref, attach, collectAutoDismissed, collectFocusLosses, collectRecoveryReloads, detach, detachAll, ensureCursorPref, focusLossErrorSuffix, handleOverlayLeaseAlarm, handleStorageChanged, handleTabActivated, handleWindowFocusChanged } from "./sw/cdp-core.js";
import { COOKIE_ASK_PREFIX, COOKIE_GRANT_PREFIX, COOKIE_ONCE_PREFIX, cookieDomainKey, cookieGateStore, cookieGrantCovers, cookiePendingAskCountCached, isSensitiveCookieDomain, pruneCookieGate } from "./sw/cookie-gate.js";
import { tabTools } from "./sw/tools-tabs.js";
import { readTools } from "./sw/tools-read.js";
import { actTools } from "./sw/tools-act.js";
import { debugTools } from "./sw/tools-debug.js";
import { handleDebuggerEvent } from "./sw/network-and-redact.js";

const VERSION = "0.65.1";
S.version = VERSION;
if (!S.runtimeId) S.runtimeId = genRuntimeId();

const TOOLS = {
  ...tabTools,
  ...readTools,
  ...actTools,
  ...debugTools,
};

function buildSyncProfileMeta(tabs = null) {
  const { activeSessions, heldTabCount } = activeSessionCounts();
  return {
    browser: detectBrowserName(),
    label: S.profileMeta.label || "",
    note: S.profileMeta.note || "",
    openTabCount: Array.isArray(tabs) ? tabs.length : 0,
    activeSessions,
    heldTabCount,
    cookieAsks: cookiePendingAskCountCached(),
    openHosts: Array.isArray(tabs) ? collectOpenHosts(tabs) : [],
  };
}

let profileStateTimer = null;
async function pushProfileStateNow() {
  if (!S.port) return;
  await ensureProfileIdentity();
  if (!S.port || !S.profileId) return;
  const tabs = await chrome.tabs.query({}).catch(() => []);
  if (!S.port || !S.profileId) return;
  send({
    type: "profile-state",
    profileId: S.profileId,
    runtimeId: S.runtimeId,
    meta: buildSyncProfileMeta(tabs),
  });
}

function scheduleProfileState(delayMs = 500) {
  if (!S.port) return;
  if (delayMs <= 0) {
    if (profileStateTimer) {
      clearTimeout(profileStateTimer);
      profileStateTimer = null;
    }
    pushProfileStateNow().catch(() => {});
    return;
  }
  if (profileStateTimer) return;
  profileStateTimer = setTimeout(() => {
    profileStateTimer = null;
    pushProfileStateNow().catch(() => {});
  }, delayMs);
  profileStateTimer.unref?.();
}

function onMultiProfileTabEvent(info) {
  if ((S.clusterState?.profiles?.length || 0) < 2) return;
  if (info && typeof info === "object" && !("url" in info) && info.status !== "complete") return;
  scheduleProfileState(500);
}

SW_HOOKS.send = (...a) => send(...a);
SW_HOOKS.scheduleProfileState = scheduleProfileState;
SW_HOOKS.maybeApplyPendingUpdate = () => maybeApplyPendingUpdate();

const AUTO_RELOAD_GUARD_KEY = "aic-auto-reload-guard";
const AUTO_RELOAD_GUARD_MS = 60_000;
const AUTO_RELOAD_SETTLE_MS = 500;
let inFlightCalls = 0;
let pendingReloadTimer = null;
let checkingPendingUpdate = false;
let recheckPendingUpdate = false;

function isSwIdleForUpdate() {
  if (humanHold.size > 0 || attached.size > 0 || inFlightCalls > 0) return false;
  for (const s of sessions.values()) {
    if (tabsOf(s).length > 0) return false;
  }
  return true;
}

async function maybeApplyPendingUpdate() {
  if (!S.pendingUpdateVersion) return;
  if (checkingPendingUpdate) {
    recheckPendingUpdate = true;
    return;
  }
  checkingPendingUpdate = true;
  try {
    do {
      recheckPendingUpdate = false;
      await ensureRestored();
      const ver = S.pendingUpdateVersion;
      if (!ver || ver === VERSION) {
        if (ver === VERSION) {
          S.pendingUpdateVersion = null;
          await chrome.storage.session.set({ [PENDING_UPDATE_KEY]: null }).catch(() => {});
        }
        break;
      }
      if (!isSwIdleForUpdate() || pendingReloadTimer) continue;
      const got = await chrome.storage.local.get(AUTO_RELOAD_GUARD_KEY).catch(() => ({}));
      const guard = got?.[AUTO_RELOAD_GUARD_KEY];
      if (guard && guard.ver === ver && typeof guard.at === "number" && Date.now() - guard.at < AUTO_RELOAD_GUARD_MS) {
        continue;
      }
      if (!isSwIdleForUpdate() || pendingReloadTimer || S.pendingUpdateVersion !== ver) continue;
      pendingReloadTimer = setTimeout(async () => {
        pendingReloadTimer = null;
        if (!isSwIdleForUpdate() || S.pendingUpdateVersion !== ver) return;
        const got2 = await chrome.storage.local.get(AUTO_RELOAD_GUARD_KEY).catch(() => ({}));
        const g2 = got2?.[AUTO_RELOAD_GUARD_KEY];
        if (g2 && g2.ver === ver && typeof g2.at === "number" && Date.now() - g2.at < AUTO_RELOAD_GUARD_MS) {
          return;
        }
        if (!isSwIdleForUpdate() || S.pendingUpdateVersion !== ver) return;
        await chrome.storage.local.set({ [AUTO_RELOAD_GUARD_KEY]: { ver, at: Date.now() } }).catch(() => {});
        if (!isSwIdleForUpdate() || S.pendingUpdateVersion !== ver) {
          await chrome.storage.local.remove?.(AUTO_RELOAD_GUARD_KEY).catch?.(() => {});
          return;
        }
        try {
          chrome.runtime.reload();
        } catch {}
      }, AUTO_RELOAD_SETTLE_MS);
      pendingReloadTimer.unref?.();
    } while (recheckPendingUpdate);
  } finally {
    checkingPendingUpdate = false;
  }
}

// 顶层同步注册其余领域事件监听器（MV3 Service Worker 唤醒契约要求在模块首次同步求值阶段完成注册）
chrome.runtime.onUpdateAvailable?.addListener?.((details) => {
  const nextVer = details?.version ? String(details.version) : "";
  if (!nextVer || nextVer === VERSION) {
    S.pendingUpdateVersion = null;
    chrome.storage.session.set({ [PENDING_UPDATE_KEY]: null }).catch(() => {});
    return;
  }
  S.pendingUpdateVersion = nextVer;
  chrome.storage.session
    .set({ [PENDING_UPDATE_KEY]: nextVer })
    .catch(() => {})
    .then(() => maybeApplyPendingUpdate())
    .catch(() => {});
});
chrome.debugger.onDetach.addListener(handleDebuggerDetach);
chrome.debugger.onEvent.addListener(handleDebuggerEvent);
chrome.tabs.onActivated.addListener(handleTabActivated);
chrome.windows.onFocusChanged.addListener(handleWindowFocusChanged);
chrome.tabs.onRemoved.addListener((tabId, removeInfo) => {
  handleTabRemoved(tabId, removeInfo);
  onMultiProfileTabEvent();
});
chrome.tabGroups.onRemoved.addListener(handleTabGroupRemoved);
chrome.tabs.onCreated.addListener((tab) => {
  handleTabCreated(tab);
  onMultiProfileTabEvent();
});
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  handleTabUpdated(tabId, changeInfo, tab);
  onMultiProfileTabEvent(changeInfo);
});
chrome.storage.onChanged?.addListener?.(handleStorageChanged);
chrome.alarms.onAlarm.addListener(handleOverlayLeaseAlarm);

let lastDisconnect = null;
let agentUp = true;
let agentLinkUpAt = null;

// ---------------------------------------------------------------- native port

/* 把 Chrome 的原始报错翻译成能照着做的下一步（带结构化 code/myId，供弹窗双语渲染） */
function explainDisconnect(raw) {
  const s = String(raw || "");
  const myId = (globalThis.chrome?.runtime?.id) || "";
  // 先判 forbidden：它的原文里也含 "specified native messaging host"，
  // 放在 not-found 之后会被吃掉，两种截然不同的故障就分不开了
  if (/forbidden|not allowed/i.test(s)) {
    // 必须把实际 ID 打出来：商店版扩展的 ID 由商店分配，和仓库里记的开发版 ID
    // 不同，撞到这条的人多半没有克隆仓库——不给他实际 ID，他连自救的原料都没有
    const showId = myId || "(未知)";
    return {
      code: "forbidden",
      myId,
      raw: s,
      why: `host 配置里的扩展 ID 与本扩展不匹配（本扩展的实际 ID：${showId}）`,
      fix: "跑 npx -y stagefinch@latest install 重装（会把已知扩展 ID 都写进 host 配置）；装完不用重启 Chrome，扩展 30 秒内自动重连。若重装后仍不匹配，把上面的实际 ID 报给 https://github.com/Liang-HZ/stagefinch/issues",
    };
  }
  if (/not found|no such native/i.test(s)) {
    return {
      code: "not-found",
      myId,
      raw: s,
      why: "找不到 native host 配置",
      // 这条是**全新用户最可能撞到的一条**（只装了扩展、还没跑本机安装器）。以前这里写死
      // `node scripts/install.mjs`——那是维护者的敲法，商店/npx 装的人没有仓库，照着敲
      // 只会得到 Cannot find module。2026-09-10 用空 HOME + 全新 CfT profile 实测撞到本条。
      fix: "在终端里跑 npx -y stagefinch@latest install 装上本机组件，或把下面的指令发给你的 AI agent 代劳（git 克隆用户跑 node scripts/install.mjs）。不用重启 Chrome——装完 30 秒内自动重连，点「立即重连」即时生效",
    };
  }
  if (/exited|crashed|Native host has exited/i.test(s)) {
    return {
      code: "exited",
      myId,
      raw: s,
      why: "native host 启动后立刻退出了",
      fix: "看 ~/.stagefinch/host.log；多半是 launcher.sh 里的 node 路径失效了，重装可修",
    };
  }
  if (!s) return { code: "closed", myId, raw: "", why: "连接已断开", fix: "agent 没在跑就属正常；否则点上面的「立即重连」" };
  return { code: "unknown", myId, raw: s, why: "连接失败", fix: "看 ~/.stagefinch/host.log" };
}

function send(msg) {
  if (!S.port) return false;
  try {
    S.port.postMessage(msg);
    return true;
  } catch (e) {
    // 这里正是「通道已经断了，只是 onDisconnect 还没送到」。不记一笔的话，弹窗上
    // lastDisconnect 还停在上一次的原因（或者干脆是 null），用户看到的是「已连接」
    // 而实际一个字都发不出去（2026-09-02）
    lastDisconnect = explainDisconnect(String(e?.message || e));
    S.port = null;
    S.clusterState = null;
    agentLinkUpAt = null;
    return false;
  }
}

// 拨号退避。轮询在结构上是必须的（native messaging 永远由扩展发起，外部进程唤不醒 SW）：
// 连续几轮拨号都没等到一次 call 就把周期拉长（30s → 60s → 120s 封顶），一有 call 立刻复位。
// 弹窗上的「重连」按钮永远是即时兜底。
/**
 * 拨号退避。轮询在结构上是必须的（native messaging 永远由扩展发起，外部进程无法
 * 唤醒 SW），但没有 agent 时每 30 秒 fork 一个 host 进程纯属浪费——实测空闲时段
 * host 以 30~60s 一次的节奏反复启动，日志里紧跟着「丢弃（agent 未连接）」。
 * 所以：连续几轮拨号都没等到一次 call，就把周期拉长（30s → 60s → 120s 封顶）；
 * 一有 call 进来立刻复位。封顶刻意不超过 2 分钟——首装用户等太久会以为坏了，
 * popup 的「重连」按钮永远是即时兜底。档位存 storage.session，SW 被回收后还在。
 */
const DIAL_PERIODS_MIN = [0.5, 1, 2];
const DIAL_TIER_KEY = "aic-dial-tier";
const DIAL_FAILS_KEY = "aic-dial-fails";
/** 前 3 次连续空拨断开仍保持 30s 档，确保首装用户文档承诺的「30 秒内自动重连」真实成立；第 4 次才升到 60s → 120s */
const DIAL_GRACE_FAILS = 3;
const POPUP_DIAL_COOLDOWN_MS = 3000;
let dialTier = 0;
let dialFails = 0;
let lastPopupDialAt = 0;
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
    await chrome.storage.session.set({ [DIAL_TIER_KEY]: dialTier, [DIAL_FAILS_KEY]: dialFails });
  } catch {}
  scheduleDial();
}
async function noteDialFailure() {
  dialFails++;
  if (dialTier === 0 && dialFails <= DIAL_GRACE_FAILS) {
    try {
      await chrome.storage.session.set({ [DIAL_FAILS_KEY]: dialFails });
    } catch {}
    return;
  }
  await bumpDialTier();
}
async function resetDialTier() {
  const hadState = dialTier !== 0 || dialFails !== 0;
  dialTier = 0;
  dialFails = 0;
  if (!hadState) return;
  try {
    await chrome.storage.session.set({ [DIAL_TIER_KEY]: 0, [DIAL_FAILS_KEY]: 0 });
  } catch {}
  scheduleDial();
}

function connect(hostName = HOST_NAME, { allowLegacyFallback = true, passiveProbe = false } = {}) {
  if (S.port) return;
  let port;
  try {
    port = chrome.runtime.connectNative(hostName);
  } catch (e) {
    const explained = explainDisconnect(String(e?.message || e));
    if (allowLegacyFallback && hostName === HOST_NAME && explained.code === "not-found") {
      connect(LEGACY_HOST_NAME, { allowLegacyFallback: false, passiveProbe });
      return;
    }
    S.port = null;
    lastDisconnect = explained;
    return;
  }
  S.port = port;
  let receivedHostMessage = false;
  sawCallSinceConnect = false;
  // 新拉起的 host 会在自己连上/连不上 socket 时立刻推一帧过来把它盖掉；
  // 老 host 不推，就一直是 true（见 agentUp 的注释）
  agentUp = true;
  agentLinkUpAt = Date.now();
  port.onMessage.addListener((msg) => {
    receivedHostMessage = true;
    return onHostMessage(msg);
  });
  port.onDisconnect.addListener(() => {
    if (S.port !== port) return;
    // 必须读一次 lastError，否则 Chrome 只在控制台丢一句 Unchecked runtime.lastError，
    // 而用户在弹窗里只看得到"未连接"，无从判断断在哪一环
    const raw = chrome.runtime.lastError?.message || "";
    const explained = explainDisconnect(raw);
    S.port = null;
    S.clusterState = null;
    agentLinkUpAt = null;
    if (profileStateTimer) {
      clearTimeout(profileStateTimer);
      profileStateTimer = null;
    }
    // 兼容存量升级时差：若商店扩展已升级而用户本机尚未升级，主 host 名 dev.stagefinch.host
    // 会报 not-found；此时单次回落到旧名 org.liangai.agent_in_chrome，避免现有用户断链。
    if (allowLegacyFallback && hostName === HOST_NAME && !receivedHostMessage && explained.code === "not-found") {
      connect(LEGACY_HOST_NAME, { allowLegacyFallback: false, passiveProbe });
      return;
    }
    lastDisconnect = explained;
    // host 断开 ≠ agent 没了：SW 被回收也走到这里，短暂且频繁。以前在这里立即
    // detachAll，一次抖动就把黄条闪给用户、把 console/network 环形缓冲一起清掉
    // ——任务中途 browser_network 突然返回空，模型分不清「没有请求」和「缓冲没了」。
    // 现在延迟 2 分钟（alarm，扛得住 SW 回收），期间有 call 进来就取消；
    // 真没人了才把调试器还给用户。
    if (!sawCallSinceConnect && !passiveProbe) noteDialFailure();
    chrome.alarms.create("aic-late-detach", { delayInMinutes: 2 });
  });
  lastDisconnect = null;
  // bootedAt 是**这个 SW 实例**起来的时刻（= 磁盘上这份代码被读进来的时刻），browser_status 报它。
  if (S.profileId) {
    Promise.resolve()
      .then(() => chrome.tabs?.query?.({}))
      .catch(() => [])
      .then((tabs) => {
        if (S.port !== port || !S.profileId) return;
        send({
          type: "hello",
          role: "extension",
          version: VERSION,
          bootedAt: SW_BOOTED_AT,
          profileId: S.profileId,
          runtimeId: S.runtimeId,
          meta: buildSyncProfileMeta(Array.isArray(tabs) ? tabs : []),
        });
        scheduleProfileState(500);
      });
  } else {
    // 冷启动首帧先同步发 provisional hello（保住启动即握手与旧版测试），微任务读完 local profileId 与 tabs 后
    // 立刻补发完整 hello（带 profileId/runtimeId/meta），多配置 Bridge Owner 不会将 provisional 升格为 legacy。
    send({
      type: "hello",
      role: "extension",
      version: VERSION,
      bootedAt: SW_BOOTED_AT,
      runtimeId: S.runtimeId,
      provisional: true,
    });
    ensureProfileIdentity()
      .then(async () => {
        if (S.port !== port || !S.profileId) return;
        const tabs = await Promise.resolve()
          .then(() => chrome.tabs?.query?.({}))
          .catch(() => []);
        if (S.port !== port || !S.profileId) return;
        send({
          type: "hello",
          role: "extension",
          version: VERSION,
          bootedAt: SW_BOOTED_AT,
          profileId: S.profileId,
          runtimeId: S.runtimeId,
          meta: buildSyncProfileMeta(Array.isArray(tabs) ? tabs : []),
        });
        scheduleProfileState(500);
      })
      .catch(() => {});
  }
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

async function focusOwnBrowserWindow() {
  let win = null;
  try {
    win = await chrome.windows?.getLastFocused?.({ windowTypes: ["normal"] });
  } catch {}
  if (!win || win.id == null) {
    try {
      const all = await chrome.windows?.getAll?.({ windowTypes: ["normal"] });
      if (Array.isArray(all) && all.length) win = all.find((w) => w && w.focused) || all[0];
    } catch {}
  }
  if (!win || win.id == null) return { ok: false, error: "No open browser window" };
  const upd = { focused: true };
  if (win.state === "minimized") upd.state = "normal";
  await chrome.windows.update(win.id, upd);
  return { ok: true, windowId: win.id };
}


async function onHostMessage(msg) {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "ping") {
    send({ type: "pong", ts: Date.now() });
    return;
  }
  if (msg.type === "host-ping") {
    send({ type: "host-pong", id: msg.id });
    return;
  }
  if (msg.type === "agent-link") {
    // host 报「到 agent 的 socket 通了 / 断了」。只影响弹窗显示，不碰任何状态
    agentUp = msg.up !== false;
    if (!agentUp) {
      S.clusterState = null;
      agentLinkUpAt = null;
    } else {
      agentLinkUpAt = Date.now();
    }
    return;
  }
  if (msg.type === "profile-id-conflict") {
    // 克隆 profile 目录并发打开导致 profileId 碰撞：校验建议 ID 合法后立即轮换本机 aic-profile-id 并重发 hello
    await ensureProfileIdentity();
    if (!isValidProfileId(msg.suggestedId)) return;
    await setProfileId(msg.suggestedId);
    if (S.port) {
      const tabs = await Promise.resolve()
        .then(() => chrome.tabs?.query?.({}))
        .catch(() => []);
      if (!S.port) return;
      send({
        type: "hello",
        role: "extension",
        version: VERSION,
        bootedAt: SW_BOOTED_AT,
        profileId: S.profileId,
        runtimeId: S.runtimeId,
        meta: buildSyncProfileMeta(Array.isArray(tabs) ? tabs : []),
      });
      scheduleProfileState(0);
    }
    return;
  }
  if (msg.type === "cluster-state") {
    const prevCount = S.clusterState?.profiles?.length || 0;
    const nextCluster = {
      ownerPid: msg.ownerPid ?? null,
      ownerVersion: msg.ownerVersion ?? null,
      defaultProfileId: msg.defaultProfileId ?? null,
      defaultOnline: !!msg.defaultOnline,
      offlineDefault: msg.offlineDefault || null,
      shareHostHints: msg.shareHostHints !== false,
      profiles: Array.isArray(msg.profiles) ? msg.profiles : [],
    };
    S.clusterState = nextCluster;
    ensureProfileIdentity()
      .then(() => {
        if (!S.profileId) return;
        const mine = nextCluster.profiles.find((p) => p && p.profileId === S.profileId);
        if (mine && (typeof mine.label === "string" || typeof mine.note === "string")) {
          setProfileMeta({
            ...(typeof mine.label === "string" ? { label: mine.label } : {}),
            ...(typeof mine.note === "string" ? { note: mine.note } : {}),
          }).catch(() => {});
        }
      })
      .catch(() => {});
    if (nextCluster.profiles.length >= 2 && prevCount < 2) {
      scheduleProfileState(50);
    }
    return;
  }
  if (msg.type === "focus-window") {
    focusOwnBrowserWindow()
      .then((r) => send({ type: "focus-window-ack", id: msg.id, ok: !!r.ok, ...(r.error ? { error: r.error } : {}) }))
      .catch((e) => send({ type: "focus-window-ack", id: msg.id, ok: false, error: String(e?.message || e) }));
    return;
  }
  if (msg.type === "config-result" || msg.type === "focus-profile-result") {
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
    // 会话名往往在第一次调用之后才生成；对话闲下来就再没有帧能把它带过来，
    // 所以 server 在标题出现/变化时主动推这一帧。除了记身份什么都不做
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

  // agent 真的在：退避复位、别再把调试器还回去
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
  // 在 try 外面认这个 sid：catch 里也要用它（失败出口要报焦点损失，见下）
  const sidStr = String(msg.session || "default");
  const callId = String(msg.id);
  const callCtx = { id: callId, cancelled: () => cancelledCalls.has(callId) };
  inFlightCalls++;
  try {
    // SW 可能是刚被唤醒的，先把状态从 storage 捞回来再干活。
    // 光标开关同理：SW 一被回收 cursorOn 就回到默认值 true，用户关掉的设置会自己活过来
    await Promise.all([ensureRestored(), ensureCursorPref()]);
    // 记在 handler 之前：这一帧可能正是建会话的那一帧（new_tab），晚一步记，
    // 卡片第一次出现时就还没有名字
    noteAgent(sidStr, msg.agent);
    // 这个 sid 我们没有会话，但它可能只是**扩展重载**把会话表清空了，组还开着——
    // 先去账本上认一次，认回来了这次调用就还在原来那个组里干活（见 reclaimForSid）
    if (!sessions.has(sidStr)) await reclaimForSid(sidStr).catch(() => {});
    // 休眠的会话又有调用进来 = server 被重新拉起了，取消休眠标记
    const dormantS = sessions.get(sidStr);
    if (dormantS && dormantS.dormantAt) {
      delete dormantS.dormantAt;
      await syncGroupTitle(dormantS);
    }
    // 每个调用都带着发起它的会话 id，工具据此各管各的标签页。
    // 第三个参数是本次调用的可取消上下文（见 noteCancelled）：长等待的工具在自己的
    // 轮询循环里查它，别的工具原样忽略——加参数不改变任何既有工具的行为
    let data = await handler(msg.args || {}, sidStr, callCtx);
    // 干过活就把认回窗口往后推（节流见 groupLedgerTouch）：长任务的组不该因为
    // 「建组那一刻已经是半小时前」而在扩展重载时被解散掉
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
    // 失败路径也要落盘：抛出去之前改过的状态（比如 ensureInteractive 把会话标成
    // 「需要你介入」）不落盘的话，SW 一被回收就没了，用户永远等不到那个提示
    await persist();
    // **失败也是一个出口。** 上面三个收集器挂的是 data 上的字段，而这里只有一个字符串，
    // 于是 2026-09-04 真机撞到这一幕：恢复三级全败、工具抛「挂不上调试器…都不成」，
    // 而恢复第 ① 级早已把密码框 blur 掉了（页面自己的账为证），报错里一个字都没提，
    // 紧接着的那次调用也没提。所以把同一份说明的精简版接在报错末尾（见
    // focusLossErrorSuffix），并在这里消费掉——报过就不留到下一次。
    let text = String((e && e.message) || e);
    try {
      text += focusLossErrorSuffix(sidStr);
    } catch {}
    if (!cancelledCalls.delete(callId)) {
      send({ id: msg.id, type: "result", ok: false, error: text, page: envelopePageFor(sidStr, msg.args, null) });
    }
  } finally {
    inFlightCalls = Math.max(0, inFlightCalls - 1);
    await maybeApplyPendingUpdate().catch(() => {});
  }
}

// SW 被杀后靠 alarm 复活重连；host 侧每 20s 的 ping 负责在连着的时候续命。
// 启动先把退避档位从 storage.session 捞回来再排 alarm——SW 被回收不该把退避清零，
// 否则「回收 → 复位 30s → 又拨号 → 又回收」正是要修的那个循环
(async () => {
  try {
    const got = await chrome.storage.session.get([DIAL_TIER_KEY, DIAL_FAILS_KEY]);
    if (typeof got?.[DIAL_TIER_KEY] === "number") dialTier = Math.min(got[DIAL_TIER_KEY], DIAL_PERIODS_MIN.length - 1);
    if (typeof got?.[DIAL_FAILS_KEY] === "number" && got[DIAL_FAILS_KEY] >= 0) dialFails = got[DIAL_FAILS_KEY];
  } catch {}
  scheduleDial();
})();
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === "aic-keepalive") connect();
  // 必须用 alarm 而不能 setTimeout：MV3 的 SW 随时被回收，宽限期比 SW 的命长得多
  if (a.name === DORMANT_SWEEP_ALARM) sweepDormant().catch(() => {});
  if (a.name === ORPHAN_SWEEP_ALARM) sweepOrphanGroups().catch(() => {});
  // 延迟 detach 到点：期间没有任何 call（清 alarm 的那条路没走到）才把调试器还给用户
  if (a.name === "aic-late-detach" && !sawCallSinceConnect) {
    const ids = [...attached];
    detachAll();
    Promise.allSettled(ids.map((id) => detach(id)))
      .then(() => maybeApplyPendingUpdate())
      .catch(() => {});
  }
});
// 周期孤儿清扫必须常驻：冷启动家务（housekeeping）只在 SW 冷启动跑一次，而 native
// port 常连时 SW 可以几十小时不冷启动——复活组（见 ungroupIfEmptying）就在这种时段
// 出现并一直挂着。alarm 周期到点，孤儿最多活一个周期。
chrome.alarms.create(ORPHAN_SWEEP_ALARM, { periodInMinutes: 10, delayInMinutes: 10 });


// SW 一起来就把家务踢起来，不等谁来调用：遗留组要是等到「下一次有人用 agent」才清，
// 用户可能先关了窗口——那一下就是永久的保存组，再也够不着（见 dissolveOrphanGroups）
// SW 一起来就把家务踢起来，不等谁来调用：遗留组要是等到「下一次有人用 agent」才清，
// 用户可能先关了窗口——那一下就是永久的保存组，再也够不着（见 dissolveOrphanGroups）
ensureRestored()
  .then(() => maybeApplyPendingUpdate())
  .catch(() => {});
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
    // 欢迎页 Step 2 在未安装完成时带 dial:true 轮询：节流 >= 3s 主动拨号一次（不推进后台退避档位）。
    // 先把本轮已稳定的断开状态回出去、再异步拨号，避免同步置 S.port 导致在 onDisconnect 送达前误报 connected:true。
    const shouldDial = msg.dial === true && !S.port && Date.now() - lastPopupDialAt >= POPUP_DIAL_COOLDOWN_MS;
    if (shouldDial) lastPopupDialAt = Date.now();
    // 会话是多份的、每个会话又可能同时占着好几个标签页，弹窗要一条条列出来
    Promise.all([ensureRestored(), ensureProfileIdentity()])
      // 等家务跑完再算孤儿：能自动解散的这时已经解散了，剩下的才是真需要用户处置的
      .then(() => housekeeping())
      .then(() => orphanGroups())
      .then((orphans) => {
        const ownProfileId = S.profileId || null;
        const cs = S.clusterState;
        const selfFromCluster = cs?.profiles?.find((p) => p && p.profileId === ownProfileId) || null;
        const selfLabel = typeof selfFromCluster?.label === "string" ? selfFromCluster.label : S.profileMeta.label || "";
        const selfNote = typeof selfFromCluster?.note === "string" ? selfFromCluster.note : S.profileMeta.note || "";
        const isDefault = !!(ownProfileId && cs?.defaultProfileId === ownProfileId);
        const shareHostHints = cs ? cs.shareHostHints !== false : true;
        const { activeSessions, heldTabCount } = activeSessionCounts();
        const selfProfile = {
          profileId: ownProfileId,
          label: selfLabel,
          note: selfNote,
          browser: detectBrowserName(),
          isDefault,
          shareHostHints,
        };
        const cluster = cs || {
          ownerPid: null,
          ownerVersion: null,
          defaultProfileId: null,
          defaultOnline: false,
          offlineDefault: null,
          shareHostHints: true,
          profiles: ownProfileId
            ? [
                {
                  profileId: ownProfileId,
                  label: selfLabel,
                  note: selfNote,
                  browser: selfProfile.browser,
                  version: VERSION,
                  isDefault: false,
                  activeSessions,
                  heldTabCount,
                  openTabCount: 0,
                },
              ]
            : [],
        };
        reply({
          // 「连上了」= 本机组件这根管子在 **且** 它那头也连着 agent。
          // 只看 port 的话，Chrome 拉起了 host 而一个 agent 都没开时会显示「已连接」
          // 却什么都做不了（见 agentUp）。
          connected: !!S.port && agentUp,
          nativeInstalled: !!S.port,
          sawCall: !!sawCallSinceConnect,
          version: VERSION,
          pendingUpdateVersion: S.pendingUpdateVersion || null,
          staleBridgeOwner: !!(S.port && agentUp && !S.clusterState && agentLinkUpAt && Date.now() - agentLinkUpAt > 800),
          lastDisconnect,
          attached: [...attached],
          orphans,
          selfProfile,
          cluster,
          // 专属窗口的去向。全屏时它是收在 Dock 里出生的，弹窗得给用户一条**他自己
          // 点**的路过去看——自动把它拿出来是不行的，那正是拽走用户的那个动作
          agentWindow: S.agentWindowId == null ? null : { id: S.agentWindowId },
          sessions: [...sessions.entries()].flatMap(([k, v]) =>
            tabsOf(v).map((t) => ({
              session: k,
              label: v.label,
              state: v.state || DEFAULT_STATE,
              dormant: !!v.dormantAt,
              // 谁在开这一组、开在哪、这段对话叫什么。多客户端并用时，光看颜色和
              // 任务名分不出谁是谁；同一个客户端开好几个会话时，光看品牌也分不出
              agent: agentLabel(v.agent),
              agentVersion: v.agent?.version || null,
              agentSurface: v.agent?.surface || null,
              agentWorkspace: v.agent?.workspace || null,
              agentWorkspaceKind: v.agent?.workspaceKind || null,
              agentSession: v.agent?.session || null,
              // 现在正在驱动这个会话的子任务（页级的归属在每一行的 openedBy 上，
              // 由 ...t 一并带过去）。两者都要：卡头回答「这会儿是谁在动」，
              // 页上那一份回答「这页当初是谁开的」
              agentTask: v.agent?.task || null,
              agentTaskType: v.agent?.taskType || null,
              // 客户端自报的原文：只进 tooltip，用来回答「怎么显示成这样」
              agentReported: v.agent?.title || v.agent?.name || null,
              // 弹窗卡片的色点要跟标签条上那个胶囊的颜色对得上——包括状态抢色的时候
              // （失败=红、需要你=琥珀、休眠=灰），两处显示的是同一个东西
              color: groupColor(v),
              // 用户手动接管中：弹窗要在这一行上给出「交给AI接管」的出口
              held: humanHold.has(t.tabId),
              ...t,
            }))
          ),
        });
        if (shouldDial && !S.port) connect(HOST_NAME, { passiveProbe: true });
      });
  } else if (msg?.type === "popup-close-group" || msg?.type === "popup-ungroup-group") {
    // 孤儿组的两个出口：关闭这组（页面没了）/ 解散分组（页面保留，只是移出组）
    const gid = Number(msg.groupId);
    ensureRestored()
      .then(async () => {
        const tabs = (await chrome.tabs.query({}).catch(() => [])).filter((t) => t.groupId === gid);
        // 并发断开，理由同 close_all：这也是一条清理路径，一张坏页不能拖住其余的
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
      S.clusterState = null;
      agentLinkUpAt = null;
    }
    resetDialTier(); // 用户手动重连 = 期待立即恢复，退避从头来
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
            ourTabs.delete(t.tabId); // 放开 = 这页从此归用户，不再算「我们开的」
          }
          if (s.groupId != null) groupLedgerDrop(s.groupId);
        }
        detachAll(); // 会话表之外还挂着调试器的（被外力接管过的页）一并断开
        sessions.clear();
        tabOwner.clear();
        humanHold.clear();
        agentBySid.clear(); // 身份表和会话同生共死（同 sweepDormant）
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
          if (!tabOwner.has(tabId)) continue; // 没被会话持有的页无所谓接管，跳过不报错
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
    // 是不开 STAGEFINCH_DEV 时唯一的重载入口。
    // 先回包再重载：reload() 一执行，popup 和 SW 的消息通道立刻就断了
    reply({ reloading: true, versionBefore: VERSION });
    setTimeout(() => chrome.runtime.reload(), 300);
  } else if (msg?.type === "popup-close-all") {
    ensureRestored()
      .then(() => TOOLS.close_all({ scope: "all" }, "popup"))
      .then((r) => persist().then(() => reply(r)))
      .catch((e) => reply({ error: String(e?.message || e) }));
  } else if (msg?.type === "popup-config") {
    // 工具档位面板。真源是 ~/.stagefinch/config.json（见 mcp/config.mjs 头注释），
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
      // 开关一打开就把窗口建出来，别等到第一次开页。开页那一刻用户在干什么由不得
      // 我们（很可能正全屏），而按开关这一刻他人就在弹窗前——这是全场最适合建窗的
      // 时机。建完之后有锚点页保着，此后 agent 开页全是静默的。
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
          await pruneCookieGate(); // 写完压一次上限，两张名单都不许只增不减
        } else if (msg.action === "deny") {
          await chrome.storage.local.remove(COOKIE_ASK_PREFIX + cookieDomainKey(msg.domain)).catch(() => {});
        } else if (msg.action === "revoke") {
          const d = cookieDomainKey(msg.domain);
          await chrome.storage.local.remove([COOKIE_GRANT_PREFIX + d, COOKIE_ONCE_PREFIX + d]).catch(() => {});
        }
        const { grants, once, asks } = await cookieGateStore();
        if (msg.action) scheduleProfileState(500);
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
  } else if (msg?.type === "popup-profile-save") {
    ensureProfileIdentity()
      .then(async () => {
        const requestedId = typeof msg.profileId === "string" && msg.profileId.trim() ? msg.profileId.trim() : null;
        const isSelfTarget = !requestedId || requestedId === S.profileId;
        if (isSelfTarget) {
          const clean = await setProfileMeta({ label: msg.label, note: msg.note });
          if (!S.profileId) return { ok: false, error: "配置文件 ID 未就绪", meta: clean };
          const res = await hostConfig({
            type: "config-set",
            patch: { chromeProfiles: { profiles: { [S.profileId]: { label: clean.label, note: clean.note } } } },
          });
          if (S.clusterState && Array.isArray(S.clusterState.profiles)) {
            const mine = S.clusterState.profiles.find((p) => p && p.profileId === S.profileId);
            if (mine) {
              mine.label = clean.label;
              mine.note = clean.note;
            }
          }
          scheduleProfileState(0);
          return { ...res, profileId: S.profileId, meta: clean, savedLocalOnly: !res.ok };
        }
        if (!isValidProfileId(requestedId)) return { ok: false, error: "无效的窗口 ID" };
        const clean = sanitizeProfileMeta({ label: msg.label, note: msg.note });
        const res = await hostConfig({
          type: "config-set",
          patch: { chromeProfiles: { profiles: { [requestedId]: { label: clean.label, note: clean.note } } } },
        });
        if (res?.ok && S.clusterState && Array.isArray(S.clusterState.profiles)) {
          const hit = S.clusterState.profiles.find((p) => p && p.profileId === requestedId);
          if (hit) {
            hit.label = clean.label;
            hit.note = clean.note;
          }
        }
        return { ...res, profileId: requestedId, meta: clean };
      })
      .then(reply)
      .catch((e) => reply({ ok: false, error: String(e?.message || e) }));
  } else if (msg?.type === "popup-profile-focus") {
    ensureProfileIdentity()
      .then(async () => {
        const requestedId = typeof msg.profileId === "string" && msg.profileId.trim() ? msg.profileId.trim() : null;
        if (!requestedId || requestedId === S.profileId) return focusOwnBrowserWindow();
        if (!isValidProfileId(requestedId)) return { ok: false, error: "无效的窗口 ID" };
        return hostConfig({ type: "host-focus-profile", profileId: requestedId });
      })
      .then(reply)
      .catch((e) => reply({ ok: false, error: String(e?.message || e) }));
  } else if (msg?.type === "popup-profile-set-default") {
    const pid = msg.profileId === null || msg.profileId === undefined || msg.profileId === "" ? null : String(msg.profileId);
    if (pid !== null && !isValidProfileId(pid)) {
      reply({ ok: false, error: "无效的配置文件 ID" });
    } else {
      hostConfig({ type: "config-set", patch: { chromeProfiles: { defaultId: pid } } })
        .then((res) => {
          if (res?.ok && S.clusterState) {
            S.clusterState.defaultProfileId = pid;
            S.clusterState.defaultOnline = !!(pid && S.clusterState.profiles.some((p) => p && p.profileId === pid));
            if (S.clusterState.defaultOnline || !pid) S.clusterState.offlineDefault = null;
            for (const p of S.clusterState.profiles) {
              if (p) p.isDefault = !!(pid && p.profileId === pid);
            }
          }
          reply(res);
        })
        .catch((e) => reply({ ok: false, error: String(e?.message || e) }));
    }
  } else if (msg?.type === "popup-profile-share-hosts") {
    const enabled = !!msg.enabled;
    hostConfig({ type: "config-set", patch: { chromeProfiles: { shareHostHints: enabled } } })
      .then((res) => {
        if (res?.ok && S.clusterState) S.clusterState.shareHostHints = enabled;
        reply(res);
      })
      .catch((e) => reply({ ok: false, error: String(e?.message || e) }));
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

