// Service Worker 共享状态表、持久化、认领账本与基础工具函数

// 跨模块共享的可变标量状态单例（兼容 CLI chrome-shim 原地换绑）
const S = {
  version: "0.62.2",
  port: null,
  agentWindowId: null,
  netSeq: 0,
  cursorOn: true,
  attachWatchdogMs: 25_000,
  recoverExecMs: 1_500,
  idleInjectMs: 3_000,
  fastSubframeCheckMs: 450,
  immediateInjectMs: 8_000,
};

// 低层模块到高层生命周期函数的单向回调槽（打破循环依赖，由高层模块加载时同步挂载）
const SW_HOOKS = {};

/* 这个 service worker 实例是什么时候起来的（= 磁盘上的代码是什么时候读进来的），见 hello */
const SW_BOOTED_AT = Date.now();
/* agent 开的标签页统一收进这一组，跟用户自己的标签页视觉隔离 */
const GROUP_TITLE = "Agent";
/* 任务状态 → 标签组颜色。出事的组变红/变琥珀、休眠的褪成灰，平时保持会话自己的那个色 */
const STATE_COLORS = { failed: "red", attention: "yellow" };
/* 休眠色。灰是「这里没人了」最直白的说法，而且不跟任何会话色撞 */
const DORMANT_COLOR = "grey";
/* 合法的任务状态。running 不在 STATE_COLORS 里（它用会话自己的颜色），所以单列一张表 */
const STATES = ["running", "attention", "failed"];
// 旧版本写进组名的状态前缀。**只用于「认」，永远不用于「写」**——新组的身份不靠标题，见 isOurGroup。
const LEGACY_MARKS = ["🟢", "🙋", "⚠️", "💤", "⏳"];
/*
 * 休眠：会话的 MCP server 已退出（收到 session-end），组褪成灰，
 * 免得一个早没人的组一直顶着会话色说「agent 正在干活」。
 * 注意 server 退出 ≠ 对话结束（MCP 客户端会按需拉起、闲置回收 server 进程），
 * 所以休眠**只改组色不动标签页**；该 sid 再有调用进来就取消休眠。
 */
const DORMANT_GRACE_MS = 15 * 60 * 1000;
// 组账本条目的「认回来」窗口：扩展重载后组不会立刻被解散，这段时间内等原主认领（reclaimForSid）。
const RECLAIM_GRACE_MS = 15 * 60 * 1000;
const DORMANT_SWEEP_ALARM = "aic-dormant-sweep";
const ORPHAN_SWEEP_ALARM = "aic-orphan-sweep";
/* 组标题带着旧版本的状态前缀吗（只认不写，见 LEGACY_MARKS） */
function hasMarkPrefix(title) {
  const t = String(title || "");
  return LEGACY_MARKS.some((m) => t === m || t.startsWith(`${m} `));
}
const DEFAULT_STATE = "running";
const CDP_VERSION = "1.3";
const LOG_RING = 300;
// 一次读页最多给多少个可交互元素（上限是上下文预算，不是链路限制）。截断必须可恢复：
// elementsTotal 报真实总数、truncatedHint 说清下一步、container 收窄子树；超出上限拿不到
// ref 的元素，click 可以用 selector 直接寻址。
const DEFAULT_MAX_ELEMENTS = 200;
// browser_wait_for 的默认轮询间隔。循环整个跑在页面里（见 wait_for），一轮不花任何进程往返。
const WAIT_POLL_MS = 50;
// 点击见证用的绑定名。Runtime.addBinding 在页面全局上装一个函数，页面调用它就会**同步**
// 发出 Runtime.bindingCalled 到这边——CDP 里唯一一条「页面主动告诉我刚刚发生了什么」的通道，
// 跨导航存活、自动应用到之后新建的上下文。
const HIT_BINDING = "__aicHit";
/* tabId -> [{mark, type, ts}]，见证监听器报上来的「谁真的收到了这次事件」 */
const hitReports = new Map();
/* tabId -> 最近一次主框架导航的时间戳。用来把「点中了、然后跳走了」和「点歪了」分开 */
const lastNav = new Map();
const lastSameDocNav = new Map();
const inflightNet = new Map();
const netActionSeq = new Map();
const lastNetDoneAt = new Map();
const lastSnapSig = new Map();
const ACTION_NET_TYPES = new Set(["Document", "XHR", "Fetch"]);
const INFLIGHT_NET_TTL_MS = 10_000;

function snapDigest(str) {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul((h2 + c) ^ (h2 >>> 13), 0x85ebca6b) >>> 0;
  }
  return `${str.length}:${h1.toString(36)}:${h2.toString(36)}`;
}

function snapshotSignature(snap, mode) {
  const maxSigText = mode === "compact" ? 4000 : 20000;
  return snapDigest(
    JSON.stringify({
      mode,
      url: snap.url ?? "",
      title: snap.title ?? "",
      scroll: snap.scroll ?? null,
      activeDialog: snap.activeDialog ?? null,
      injectDegraded: snap.injectDegraded ?? null,
      elementsTotal: snap.elementsTotal ?? 0,
      elementsTruncated: !!snap.elementsTruncated,
      truncatedHint: snap.truncatedHint ?? null,
      frames: snap.frames ?? null,
      canvases: snap.canvases ?? null,
      elements: mode === "compact" ? (snap.elementsCompact ?? null) : (snap.elements ?? null),
      text: snap.text === undefined ? null : String(snap.text).slice(0, maxSigText),
      textTotal: snap.textTotal ?? 0,
    })
  );
}

function getSnapSig(tabId, sid) {
  return lastSnapSig.get(tabId)?.get(sid) || null;
}

function rememberSnapSig(tabId, sid, sig) {
  if (!sid || !sig) return;
  let m = lastSnapSig.get(tabId);
  if (!m) {
    m = new Map();
    lastSnapSig.set(tabId, m);
  }
  m.set(sid, sig);
}

function clearSnapSigForSid(tabId, sid) {
  const m = lastSnapSig.get(tabId);
  if (!m) return;
  m.delete(sid);
  if (!m.size) lastSnapSig.delete(tabId);
}

function countInflightActionNet(tabId, sinceMs = 0) {
  const m = inflightNet.get(tabId);
  if (!m || !m.size) return { count: 0, hasDoc: false };
  const now = Date.now();
  let count = 0;
  let hasDoc = false;
  for (const [id, info] of m) {
    if (now - info.ts > INFLIGHT_NET_TTL_MS) {
      m.delete(id);
      continue;
    }
    if (info.ts >= sinceMs) {
      count++;
      if (info.type === "Document") hasDoc = true;
    }
  }
  return { count, hasDoc };
}

// host 那头「到 agent 的 socket 通不通」：host 在自己那条 socket 通/断时各推一帧
// {type:"agent-link", up}，弹窗显示的「已连接」= port 在 + 这个标志。

/* 按会话隔离的状态：sessionId -> { tabs: [{tabId,url,title}], groupId, label, color }。
 *  一个会话可以同时持有多个标签页；目标标签页和标签组都挂在会话上，会话之间互不干扰 */
const sessions = new Map();
/* tabId -> sessionId，用来判断某个标签页归谁，避免互相抢 */
const tabOwner = new Map();
/* agent 自己开的标签页。借来的用户标签页在 release 时要还回原处，自己开的不用 */
const ourTabs = new Set();
const attached = new Set();
// tabId -> {url, ids:[backendNodeId]}：上一次扫到这一页上开着哪些浮层。
// click 靠它回答「刚才那一下有没有冒出一个弹窗」。
const dialogSeen = new Map();
/* 成功开启焦点模拟的标签页。开了就不必抢前台 */
const focusEmulated = new Set();

// tabId -> browser_emulate 在这张页上设过的覆盖：
// `{viewport, colorScheme, network, geolocation, permissions:[{origin,name}]}`。
// **记账的唯一目的是能还原**：放开 / 关页 / 会话收尾都要清干净，收口在 detach()。
const emulated = new Map();

// 「这一页上有我放进去的内容」。撞上外来扩展帧时，最后一级自救是重新加载页面；这道闸让它
// **只在这一页还没被我们写过东西时才做**，写过就不动它、改为如实报错。判据只认往页面里放
// 内容的那几个工具（set/type/press_key/upload_file/eval_js），主框架一导航就清掉。
const tabDirty = new Set();
function markTabDirty(tabId) {
  if (tabId != null) tabDirty.add(tabId);
}

// 用户手动接管中的标签页（弹窗里点「手动接管」）。语义是**暂停，不是放弃**：归属留在会话
// 账上、页面留在标签组里，但调试器已断开，agent 的每一次触碰都吃同一句固定叫停语
// （throwIfHeld）。恢复两条路都要人先点头：弹窗「交给AI接管」，或用户叫 agent 用
// tab_use({takeover:true}) 重新认领。闸挂在**目标解析**上而不是工具名上，cdp_raw 和 batch
// 走的也是同一条目标解析路，绕不开。
const humanHold = new Set();
function throwIfHeld(tabId) {
  if (!humanHold.has(tabId)) return;
  throw new Error(
    `用户已手动接管标签页 ${tabId}，浏览器工具对它暂停服务。这是明确的叫停，不是可以绕过的障碍：` +
      `不要重试这条调用，不要开新页替代它，也不要自行夺回。把控制权交给用户，并告诉他：` +
      `「这个页面现在由你控制，回复『继续』我就接着做。」只有在用户明确说可以继续之后，` +
      `才用 browser_tab_use({tabId: ${tabId}, takeover: true}) 重新接管这一页；` +
      `他也可能在扩展弹窗里点「交给AI接管」直接交还。`
  );
}

/* 每个会话分一个颜色，两个会话的标签组一眼能分开 */
const GROUP_COLORS = ["blue", "green", "purple", "orange", "cyan", "pink", "yellow", "red"];
/*
 * 「独立窗口」偏好（sepWin，sync+local 双存，见 prefGet）开着时，agent 的页全开进这一个专属
 * 窗口——用户主窗口的标签条完全不被挤占。所有会话共用一个窗口（不是一个会话
 * 一个窗口，那是把标签条问题换成窗口问题），窗口里照旧按会话分组分色。
 * 用户把窗口关了就关了，下次开页再建。
 */
let colorCursor = 0;

/*
 * sid -> {brand,surface,workspace,workspaceKind,session,name,title,version}：
 * 这一组是**谁、在哪、在做哪一段对话**。四段身份由 server 在本机取证后挂在
 * **每一帧** call 上（怎么取见 mcp/agent-identity.mjs 的文件头）：
 *
 *   brand     品牌显示名，「Claude Code」「ZCode」
 *   surface   "cli" | "app"，跑在命令行还是桌面端
 *   workspace 工作区名（git 仓库名，或没有 git 时的目录名，kind 区分这两者）
 *   session   这段对话的标题
 *   task      这一帧的发起者是哪个子任务（subagent），主会话发的就是 null
 *
 * `name/title/version` 是客户端自报的原文，只进 tooltip：排查「怎么显示成这样」时，
 * 第一眼要看的就是客户端到底报了什么。
 *
 * 每帧都带，所以这张表不用持久化：SW 被回收清空了，下一次调用自己就补回来。
 * 真正要活过回收的是会话对象上的那份副本（跟着 persist 落 storage.session）——
 * 会话休眠期间一次调用都没有，全靠它才说得出「这一组当初是谁开的」。
 */
const agentBySid = new Map();
function noteAgent(sid, agent) {
  if (!agent || typeof agent !== "object") return;
  const str = (v, max) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
  const a = {
    name: str(agent.name, 40),
    title: str(agent.title, 40),
    version: str(agent.version, 20),
    brand: str(agent.brand, 40),
    surface: agent.surface === "cli" || agent.surface === "app" ? agent.surface : null,
    workspace: str(agent.workspace, 40),
    workspaceKind: agent.workspaceKind === "git" || agent.workspaceKind === "dir" ? agent.workspaceKind : null,
    session: str(agent.session, 60) || agentBySid.get(sid)?.session || sessions.get(sid)?.agent?.session || null,
    task: "task" in agent ? str(agent.task, 60) : agentBySid.get(sid)?.task || null,
    taskType: "task" in agent ? str(agent.taskType, 40) : agentBySid.get(sid)?.taskType || null,
  };
  if (!a.brand && !a.name && !a.title && !a.workspace && !a.session && !a.task) return;
  agentBySid.set(sid, a);
  const s = sessions.get(sid);
  if (s) s.agent = a;
}
/*
 * 给人看的那个名字。品牌是 server 那边定好的（clientInfo 的 title、认不出来时才是
 * 别的证据），这里不再做第二次推断；老会话/老账本里只有 title/name，照旧退回去用。
 */
function agentLabel(a) {
  return (a && (a.brand || a.title || a.name)) || null;
}

function sess(sid) {
  let s = sessions.get(sid);
  if (!s) {
    s = {
      tabs: [],
      groupId: null,
      label: null,
      state: DEFAULT_STATE,
      color: GROUP_COLORS[colorCursor++ % GROUP_COLORS.length],
      agent: agentBySid.get(sid) || null,
    };
    sessions.set(sid, s);
  }
  if (!Array.isArray(s.tabs)) {
    s.tabs = tabsOf(s);
    delete s.target;
  }
  return s;
}

/* 从会话对象里取标签页列表，兼容旧的单槽形状（持久化数据、popup 直接遍历 sessions 时会碰到） */
function tabsOf(s) {
  if (Array.isArray(s?.tabs)) return s.tabs;
  return s?.target ? [s.target] : [];
}

// ---------------------------------------------------------------- 状态持久化
//
// MV3 的 service worker 随时会被回收（日志里「扩展断开（SW 可能被回收）」就是它）。
// 一回收，上面那两个 Map 就没了——用户看到的就是「怎么突然没有目标标签页了」。
// 所以状态必须落盘。用 chrome.storage.session：只在内存、浏览器关闭即清，
// 语义正好对得上「一次浏览器会话内有效」。

const STATE_KEY = "aic-sessions-v1";
let restoring = null;

let persistedSig = null;
async function persist() {
  try {
    const snap = {
      sessions: [...sessions.entries()],
      tabOwner: [...tabOwner.entries()],
      ourTabs: [...ourTabs],
      dialogSeen: [...dialogSeen.entries()],
      humanHold: [...humanHold],
      colorCursor,
      agentWindowId: S.agentWindowId,
    };
    const sig = JSON.stringify(snap);
    if (sig !== persistedSig) {
      await chrome.storage.session.set({ [STATE_KEY]: snap });
      persistedSig = sig;
    }
  } catch {}
  if (SW_HOOKS.syncActionIcon) await SW_HOOKS.syncActionIcon();
}

async function restore() {
  try {
    const got = await chrome.storage.session.get(STATE_KEY);
    const d = got && got[STATE_KEY];
    if (!d) return;
    for (const [k, v] of d.sessions || []) if (!sessions.has(k)) sessions.set(k, v);
    for (const [k, v] of d.tabOwner || []) if (!tabOwner.has(Number(k))) tabOwner.set(Number(k), v);
    for (const id of d.ourTabs || []) ourTabs.add(Number(id));
    for (const [k, v] of d.dialogSeen || []) if (!dialogSeen.has(Number(k))) dialogSeen.set(Number(k), v);
    for (const id of d.humanHold || []) humanHold.add(Number(id));
    if (typeof d.colorCursor === "number") colorCursor = Math.max(colorCursor, d.colorCursor);
    if (S.agentWindowId == null && typeof d.agentWindowId === "number") S.agentWindowId = d.agentWindowId;
  } catch {}
}

/* 每次处理调用前确保状态已从存储恢复（只做一次） */
function ensureRestored() {
  if (!restoring)
    restoring = restore().finally(() => {
      if (SW_HOOKS.housekeeping) SW_HOOKS.housekeeping();
    });
  return restoring;
}

// ---------------------------------------------------------------- 认领账本
//
// 上面那份账落在 storage.session，扩展重载/更新、浏览器重启都会清掉——而标签组和
// 页面还开着。「这组是不是我们的」必须在那之后还答得上来，否则弹窗列不出遗留组、
// close_all 也清不掉它们。
// 一页一 key 是刻意的：写入点分散（开页、导航、释放、关闭），整表读改写会互相
// 覆盖，按 key 各写各的没有这个问题。
// 页账本键前缀：agent 自己开的每一张页在 storage.local 里记一条 `aic-our-<tabId>`，
// 组的身份由**它里面的页**反推。账本里不存 url，判身份也不看 url。
const LEDGER_PREFIX = "aic-our-";
// 组账本：建组时记一笔，组没了就删。gid 和 tabId 一样，在一次浏览器会话内不复用。
const GROUP_LEDGER_PREFIX = "aic-our-group-";

/*
 * 记一笔「这页是我们开的」。`l` 是**开它时的任务名**——和组账本上那个 `l` 同一个东西，
 * 只是记在页这一级：一个组里可能躺着好几轮对话开的页（见 close_all 头注释），
 * 组级的那一个答不了「这一张是谁开的」。
 *
 * 存不存 url 那条老规矩不变（见上面那段）：任务名是**开它的那一刻**定下来、此后
 * 不再变的标识，不是会随页面内容漂移的东西，跟 url 不是一类。
 */
function ledgerWrite(tabId, label = null) {
  const v = typeof label === "string" && label.trim() ? { l: label.trim().slice(0, 40) } : 1;
  ledgerInvalidate();
  chrome.storage.local.set({ [LEDGER_PREFIX + tabId]: v }).catch(() => {});
}
function ledgerDrop(tabId) {
  ledgerInvalidate();
  chrome.storage.local.remove(LEDGER_PREFIX + tabId).catch(() => {});
}
/*
 * 组账本条目：`{a: agent 名, ag: 四段身份, s: 会话 sid, l: 任务名, t: 最后活跃时刻}`。
 * 全都只在**认回来/显示**时用，一样都不进 isOurGroup 的判据——判据只认「记过的账」
 * 这件事本身，加一条按名字或按 url 匹配就又回到老路：拿一个会过期的猜测去换召回。
 * 老条目的值是裸 `1`（或只有 `a`），读出来就是缺什么少什么，照常认领。
 *
 * - `a` 给孤儿组用：会话表空了之后，它是「这组是谁留下的」唯一的线索。
 * - `ag` 是那一行名字背后的完整四段（品牌 · 形态 · 工作区 · 会话名）。只有 `a` 时
 *   遗留卡上只写得出品牌，而「哪个仓库、哪一段对话」恰恰是用户决定解散还是关掉时
 *   要看的。`a` 保留不动：老条目里只有它。
 * - `s` 给**认回来**用：扩展一重载 storage.session 就空了，组却还开着。有了 sid，
 *   下一次同一个会话来调用时对得上号，能把组连同里面的页认回去（见 reclaimForSid），
 *   而不是把它扔在那儿变成谁也够不着的遗留组。
 * - `l` 是任务名原文：组标题在标签条上会按组数降档缩短（≥6 组只剩首字），
 *   拿标题回填 label 等于把缩写写死成任务名。
 */
function groupLedgerWrite(gid, agent, sid, label) {
  const v = {};
  const name = agentLabel(agent);
  if (name) v.a = String(name).slice(0, 40);
  const ag = agentLedgerShape(agent);
  if (ag) v.ag = ag;
  if (sid) {
    v.s = String(sid).slice(0, 120);
    v.t = Date.now();
  }
  if (label) v.l = String(label).slice(0, 40);
  ledgerInvalidate();
  chrome.storage.local.set({ [GROUP_LEDGER_PREFIX + gid]: Object.keys(v).length ? v : 1 }).catch(() => {});
}
/*
 * 组账本上那份身份的形状。跟 popup 读的字段名保持一致（brand/surface/workspace/
 * workspaceKind/session），认回来时能原样塞回 s.agent，不用再翻译一道。
 * 一段都没有就返回 null——空对象存进去只是占地方。
 */
function agentLedgerShape(a) {
  if (!a || typeof a !== "object") return null;
  const v = {};
  if (a.brand || a.title || a.name) v.brand = String(a.brand || a.title || a.name).slice(0, 40);
  if (a.surface === "cli" || a.surface === "app") v.surface = a.surface;
  if (a.workspace) v.workspace = String(a.workspace).slice(0, 40);
  if (a.workspaceKind === "git" || a.workspaceKind === "dir") v.workspaceKind = a.workspaceKind;
  if (a.session) v.session = String(a.session).slice(0, 60);
  return Object.keys(v).length ? v : null;
}
/*
 * 组账本上的 `t` 按**活跃**续期。
 *
 * 没有这一步，`t` 只在建组和改任务名时写过一次：一个跑了半小时的任务，它的组在账本
 * 上的时间戳早就过了 15 分钟的认回窗口，扩展一重载就被 dissolveOrphanGroups 当场
 * 解散——而那个会话下一句话还要用它。续期之后窗口是从「最后一次干活」起算的。
 *
 * 节流是必须的：每帧写一次 storage.local 太糙。节流表放内存，SW 一回收就没了，
 * 代价只是多写一次，不会写错。
 */
const GROUP_TOUCH_MS = 60 * 1000;
const groupTouchedAt = new Map();
async function groupLedgerTouch(gid, sid) {
  if (gid == null || !sid) return;
  const now = Date.now();
  if (now - (groupTouchedAt.get(gid) || 0) < GROUP_TOUCH_MS) return;
  groupTouchedAt.set(gid, now);
  const key = GROUP_LEDGER_PREFIX + gid;
  const got = await chrome.storage.local.get(key).catch(() => null);
  const v = got && got[key];
  if (!v || typeof v !== "object" || v.s !== sid) return;
  v.t = now;
  ledgerInvalidate();
  await chrome.storage.local.set({ [key]: v }).catch(() => {});
}
function groupLedgerDrop(gid) {
  groupTouchedAt.delete(gid);
  ledgerInvalidate();
  chrome.storage.local.remove(GROUP_LEDGER_PREFIX + gid).catch(() => {});
}

// 账本读缓存，TTL 1s：只给「同一次调用里连着读好几遍」兜底，写入点都会主动失效它。
const LEDGER_CACHE_MS = 1000;
let ledgerCache = null;
function ledgerInvalidate() {
  ledgerCache = null;
}

/* 认领账本：`has(tabId)` 是页账本，`.groups` 是组账本（gid -> {a,s,l}，老条目是空对象） */
async function ledgerRead() {
  if (ledgerCache && Date.now() - ledgerCache.at < LEDGER_CACHE_MS) return ledgerCache.val;
  const all = await chrome.storage.local.get(null).catch(() => ({}));
  const out = new Map();
  out.groups = new Map();
  for (const k of Object.keys(all || {})) {
    if (k.startsWith(GROUP_LEDGER_PREFIX)) {
      const gid = k.slice(GROUP_LEDGER_PREFIX.length);
      const v = all[k];
      if (/^\d+$/.test(gid)) out.groups.set(Number(gid), (v && typeof v === "object" && v) || {});
    } else if (k.startsWith(LEDGER_PREFIX)) {
      const id = k.slice(LEDGER_PREFIX.length);
      if (/^\d+$/.test(id)) out.set(Number(id), (all[k] && typeof all[k] === "object" && all[k]) || 1);
    }
  }
  ledgerCache = { at: Date.now(), val: out };
  return out;
}

/*
 * 账本瘦身：把已经不存在的 tabId / groupId 条目删掉。
 *
 * 必须有这一步。删除只挂在 tabs.onRemoved / tabGroups.onRemoved 上，而**浏览器整体
 * 退出时这两个事件都不会送到**——不清理的话账本只增不减，越积越像一张「凡是 agent
 * 碰过的东西」的永久名单。SW 每次冷启动跑一遍，成本是一次 storage 读。
 */
async function pruneLedgers(snap) {
  try {
    const all = snap || (await chrome.storage.local.get(null).catch(() => ({})));
    const keys = Object.keys(all || {});
    if (!keys.length) return;
    const liveTabs = new Set((await chrome.tabs.query({}).catch(() => [])).map((t) => t.id));
    const liveGroups = new Set((await chrome.tabGroups.query({}).catch(() => [])).map((g) => g.id));
    const dead = [];
    for (const k of keys) {
      if (k.startsWith(GROUP_LEDGER_PREFIX)) {
        const gid = Number(k.slice(GROUP_LEDGER_PREFIX.length));
        if (Number.isFinite(gid) && !liveGroups.has(gid)) dead.push(k);
      } else if (k.startsWith(LEDGER_PREFIX)) {
        const id = Number(k.slice(LEDGER_PREFIX.length));
        if (Number.isFinite(id) && !liveTabs.has(id)) dead.push(k);
      }
    }
    if (dead.length) {
      await chrome.storage.local.remove(dead).catch(() => {});
      ledgerInvalidate();
    }
  } catch {}
}

/*
 * 这个标签组是不是 agent 的。
 *
 * **不看标题**（旧版带 emoji 前缀的用 hasMarkPrefix 兜住，否则升级瞬间开着的那批
 * 永远清不掉）。标题现在是纯任务名，为了让程序好认而把用户看的那行字弄难看，
 * 是本末倒置。**也不看 url**——理由见 LEDGER_PREFIX 上面那段。
 *
 * 剩下三条判据都是「我们自己记过的」，不是猜的：
 *   ① 组账本上有这个 gid —— 建组时记的
 *   ② 组里有一张页在页账本上 —— 开页时记的
 *   ③ 组在 agent 专属窗口里 —— 那个窗口由锚点页（扩展页，用户造不出来）认定
 *
 * ③ 是浏览器重启后唯一还成立的一条：重启后 tabId / groupId 全变，两本账同时作废，
 * 但会话恢复会把锚点页连同窗口一起恢复出来，adoptAgentWindow 据此认回窗口 id。
 * 用户自己窗口里的组在重启后就认不出来了——**这是有意的**：宁可漏掉一次清理，
 * 也不能拿用户的标签页去赌。
 */
function isOurGroup(group, tabsInGroup, ledger, agentWin = S.agentWindowId) {
  if (hasMarkPrefix(group?.title)) return true;
  if (group && ledger.groups?.has(group.id)) return true;
  if (group && agentWin != null && group.windowId === agentWin) return true;
  return (tabsInGroup || []).some((t) => ledger.has(t.id));
}
const consoleRing = new Map();
const networkRing = new Map();
const wsRing = new Map();
/* tabId -> [ts]：环形缓冲经历过 detach 的时刻（只留最近 5 个）。network 工具据此如实报告 */
const ringBreaks = new Map();
// 这个标签页的 `Network` 域**确实开成了**。没开成时 browser_network / browser_network_wait
// 会如实说，而不是回一个空列表冒充「没有请求」；attach 之后每次再碰这张页都会补开。
const netEnabled = new Set();
const netEnableWhy = new Map();
/* tabId -> 正在补开的那次 promise，防止同一张页并发发一堆 Network.enable */
const netEnabling = new Map();
/*
 * tabId -> [{type,message,ts,accept,byPolicy,result?,userInput?}]（最多留 5 条）。
 * 弹窗是被自动处理掉的（见 Page.javascriptDialogOpening 分支），这里是「处理过什么」
 * 的账本，由下一个工具返回值的 dialogAutoDismissed 消费并清空——自动处理不许不吭声。
 */
const pendingDialogs = new Map();
/* tabId -> {accept, promptText?}：handle_dialog 预设的一次性弹窗策略 */
const dialogPolicy = new Map();

// 「已读水位」：browser_network({clear:true}) 之后，seq 不大于它的请求默认不再列出。
// clear 只推水位、不删记录——requestId 一直有效到被环形缓冲挤掉为止。
const netMark = new Map();

// 被客户端取消掉的调用 id → 收到取消的时刻。长等待的工具在自己的轮询循环里查
// `ctx.cancelled()`，查到就当场抛；短工具不查。记录按时间过期，落表时顺手把过期的扫掉。
const cancelledCalls = new Map();
/* 取消记录的保命期。比任何一次工具调用的桥接超时都长，短了会漏掉真正要拦的那次 */
const CANCEL_TTL_MS = 5 * 60 * 1000;
function noteCancelled(id) {
  const now = Date.now();
  for (const [k, at] of cancelledCalls) if (now - at > CANCEL_TTL_MS) cancelledCalls.delete(k);
  cancelledCalls.set(id, now);
}
/* 轮询循环里的检查点。抛出去的这句话不会走到客户端（对面不回包），只用来把循环拆开 */
function throwIfCancelled(ctx) {
  if (ctx && typeof ctx.cancelled === "function" && ctx.cancelled()) {
    throw new Error("调用已被客户端取消（notifications/cancelled），已停止等待。");
  }
}

const DEBUGGER_DETACH_MS = 5_000;

function capped(pr, ms) {
  let timer;
  return Promise.race([
    Promise.resolve(pr).catch(() => {}),
    new Promise((r) => {
      timer = setTimeout(r, ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function deadline(pr, ms, msg) {
  let timer;
  return Promise.race([
    pr,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(msg)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

const FOREIGN_EXT_FRAME = /chrome-extension:\/\/ URL of different extension/i;

function tryDebuggerAttach(tabId) {
  return new Promise((resolve) => {
    chrome.debugger.attach({ tabId }, CDP_VERSION, () => {
      resolve(chrome.runtime.lastError?.message || null);
    });
  });
}

const nap = (ms) => new Promise((r) => setTimeout(r, ms));

const bodyBytes = new Map();

async function prefGet(key) {
  try {
    const v = await chrome.storage.sync.get(key);
    if (v && v[key] !== undefined) return v[key];
  } catch {}
  try {
    const v = await chrome.storage.local.get(key);
    return v ? v[key] : undefined;
  } catch {
    return undefined;
  }
}
async function prefSet(key, val) {
  try {
    await chrome.storage.sync.set({ [key]: val });
  } catch {}
  try {
    await chrome.storage.local.set({ [key]: val });
  } catch {}
}

const SECRET_AC_RE_SRC =
  "(^|\\s|-)(current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp|cc-exp-month|cc-exp-year)(\\s|$)";

function waitForLoad(tabId, timeoutMs = 30000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (r) => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(listener);
      chrome.tabs.onRemoved.removeListener(closed);
      clearTimeout(timer);
      resolve(r);
    };
    const listener = (id, info) => {
      if (id === tabId && info.status === "complete") finish("complete");
    };
    const closed = (id) => {
      if (id === tabId) finish("gone");
    };
    const timer = setTimeout(() => finish("timeout"), timeoutMs);
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.onRemoved.addListener(closed);
    chrome.tabs.get(tabId).then(
      (t) => {
        if (t && t.status === "complete") finish("complete");
      },
      () => finish("gone")
    );
  });
}

export {
  ACTION_NET_TYPES,
  DEBUGGER_DETACH_MS,
  DEFAULT_MAX_ELEMENTS,
  DEFAULT_STATE,
  DORMANT_COLOR,
  DORMANT_GRACE_MS,
  DORMANT_SWEEP_ALARM,
  FOREIGN_EXT_FRAME,
  GROUP_COLORS,
  GROUP_TITLE,
  HIT_BINDING,
  LOG_RING,
  ORPHAN_SWEEP_ALARM,
  RECLAIM_GRACE_MS,
  S,
  SECRET_AC_RE_SRC,
  STATES,
  STATE_COLORS,
  SW_BOOTED_AT,
  SW_HOOKS,
  WAIT_POLL_MS,
  agentBySid,
  agentLabel,
  attached,
  bodyBytes,
  cancelledCalls,
  capped,
  clearSnapSigForSid,
  consoleRing,
  countInflightActionNet,
  deadline,
  dialogPolicy,
  dialogSeen,
  emulated,
  ensureRestored,
  focusEmulated,
  getSnapSig,
  groupLedgerDrop,
  groupLedgerTouch,
  groupLedgerWrite,
  hitReports,
  humanHold,
  inflightNet,
  isOurGroup,
  lastNav,
  lastNetDoneAt,
  lastSameDocNav,
  lastSnapSig,
  ledgerDrop,
  ledgerInvalidate,
  ledgerRead,
  ledgerWrite,
  markTabDirty,
  nap,
  netActionSeq,
  netEnableWhy,
  netEnabled,
  netEnabling,
  netMark,
  networkRing,
  noteAgent,
  noteCancelled,
  ourTabs,
  pendingDialogs,
  persist,
  prefGet,
  prefSet,
  pruneLedgers,
  rememberSnapSig,
  ringBreaks,
  sess,
  sessions,
  snapshotSignature,
  tabDirty,
  tabOwner,
  tabsOf,
  throwIfCancelled,
  throwIfHeld,
  tryDebuggerAttach,
  waitForLoad,
  wsRing,
};
