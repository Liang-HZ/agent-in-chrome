// Service Worker 共享状态表、持久化、认领账本与基础工具函数

// 跨模块共享的可变标量状态单例（兼容 CLI chrome-shim 原地换绑）
const S = {
  version: "0.64.0",
  port: null,
  agentWindowId: null,
  netSeq: 0,
  cursorOn: true,
  attachWatchdogMs: 25_000,
  recoverExecMs: 1_500,
  idleInjectMs: 3_000,
  fastSubframeCheckMs: 450,
  immediateInjectMs: 8_000,
  profileId: null,
  runtimeId: null,
  profileMeta: { label: "", note: "" },
  clusterState: null,
  pendingUpdateVersion: null,
};

// 低层模块到高层生命周期函数的单向回调槽（打破循环依赖，由高层模块加载时同步挂载）
const SW_HOOKS = {};

/* 这个 service worker 实例是什么时候起来的（= 磁盘上的代码是什么时候读进来的），见 hello */
const SW_BOOTED_AT = Date.now();
/* agent 开的标签页统一收进这一组，跟用户自己的标签页视觉隔离 */
const GROUP_TITLE = "Agent";
/* 任务状态 → 标签组颜色。出事的组变红/变琥珀、休眠的褪成灰，平时保持会话自己的那个色 */
/**
 * 0.41.0 之前状态是写在组名里的 emoji 前缀（`🟢 查域名`）。那套有两个毛病：
 * 折叠胶囊的宽度就是标题宽度，组一多就得把标题往死里缩，缩到最后只剩一个孤零零
 * 的大彩色 emoji——又丑又占地方；而组本身**已经有颜色**了，胶囊里再放个绿球是
 * 拿两个通道说同一件事。
 *
 * 现在状态走颜色：出事的组变红/变琥珀、休眠的褪成灰，平时保持会话自己的那个色
 * （不同会话一眼能分开）。标题于是彻底让给任务名，窄档只留首字（见 groupTitle）。
 */
const STATE_COLORS = { failed: "red", attention: "yellow" };
/* 休眠色。灰是「这里没人了」最直白的说法，而且不跟任何会话色撞 */
const DORMANT_COLOR = "grey";
/* 合法的任务状态。running 不在 STATE_COLORS 里（它用会话自己的颜色），所以单列一张表 */
const STATES = ["running", "attention", "failed"];
// 旧版本写进组名的状态前缀。**只用于「认」，永远不用于「写」**——新组的身份不靠标题，见 isOurGroup。
/**
 * 旧版本（0.40.x 及更早）写进组名的状态前缀。升级瞬间浏览器里还开着这些组，
 * 认领它们（close_all / orphanGroups）时不认，那批组就永远清不掉了。
 * **只用于「认」，永远不用于「写」**——新组的身份不再靠标题，见 isOurGroup。
 */
const LEGACY_MARKS = ["🟢", "🙋", "⚠️", "💤", "⏳"];
/*
 * 休眠：会话的 MCP server 已退出（收到 session-end），组褪成灰，
 * 免得一个早没人的组一直顶着会话色说「agent 正在干活」。
 * 注意 server 退出 ≠ 对话结束（MCP 客户端会按需拉起、闲置回收 server 进程），
 * 所以休眠**只改组色不动标签页**；该 sid 再有调用进来就取消休眠。
 */
/* 休眠多久之后才回收（宽限期）。server 只是被闲置回收的话，远在此之前就会有新调用进来 */
const DORMANT_GRACE_MS = 15 * 60 * 1000;
// 组账本条目的「认回来」窗口：扩展重载后组不会立刻被解散，这段时间内等原主认领（reclaimForSid）。
/**
 * 组账本条目留出多久的「认回来」窗口。扩展一重载，会话表（storage.session）就空了，
 * 组却还开着——那一刻**所有** agent 组都成了孤儿，冷启动家务会当场把它们解散，
 * 而对话其实还在进行、下一句话就要用。这个窗口内不自动解散，等原主来认（reclaimForSid）。
 * 跟休眠同一个量级：都是在赌「这个 agent 还会回来」，赌注也一样（几个组多留一会儿）。
 */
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
/**
 * 一次读页最多给多少个可交互元素。
 *
 * 这个数存在的理由是**上下文预算**，不是 CDP 或链路的限制（链路实测能过 16MB）。
 * 实测 200 个元素约 61.9KB，海德堡大学选课页整页 548 个外推约 170KB ≈ 4.8 万 token，
 * 一次调用就吃掉这么多是很坏的默认值——所以上限该留，只是截断必须可恢复：
 * elementsTotal 报出真实总数、truncatedHint 说清下一步、container 收窄子树、
 * 而超出上限拿不到 ref 的元素，click 可以用 selector 直接寻址。
 *
 * read_page 和 refresh_refs 曾经一个 150 一个 200 —— 同一个底层函数两个默认值，
 * 没有任何理由，纯属历史。同一页调两个工具拿到的元素数不一样，且无任何提示。
 */
const DEFAULT_MAX_ELEMENTS = 200;
// browser_wait_for 的默认轮询间隔。循环整个跑在页面里（见 wait_for），一轮不花任何进程往返。
/**
 * browser_wait_for 的默认轮询间隔。
 *
 * 以前是 250ms，因为**每一轮都是一到两次进程往返**，密了就是纯烧往返。
 * 现在循环整个跑在页面里（见 wait_for），一轮不花任何往返，间隔就该按
 * 「条件成立后多久能被发现」来定：50ms 意味着平均只多等 25ms，而 250ms 是 125ms。
 */
const WAIT_POLL_MS = 50;
// 点击见证用的绑定名。Runtime.addBinding 在页面全局上装一个函数，页面调用它就会**同步**
// 发出 Runtime.bindingCalled 到这边——CDP 里唯一一条「页面主动告诉我刚刚发生了什么」的通道，
// 跨导航存活、自动应用到之后新建的上下文。
/**
 * 为什么非它不可：CDP 没有任何事件会报「这次输入事件被哪个节点收到了」
 * （整份协议 54 个域筛过，报节点的只有 DOM 变更事件和 Overlay 的 inspect 模式，
 * 而 inspect 模式会把点击吞掉）。所以答案只能由页面自己给，绑定负责把它推回来。
 */
const HIT_BINDING = "__aicHit";
/* tabId -> [{mark, type, ts}]，见证监听器报上来的「谁真的收到了这次事件」 */
const hitReports = new Map();
/* tabId -> 最近一次主框架导航的时间戳。用来把「点中了、然后跳走了」和「点歪了」分开 */
const lastNav = new Map();
/** tabId -> 最近一次同文档 URL/hash 跳转时间戳（Page.navigatedWithinDocument） */
const lastSameDocNav = new Map();
/** tabId -> Map<requestId, { ts, type }>，跟踪在途的 Document / XHR / Fetch 请求 */
const inflightNet = new Map();
/** tabId -> 单调递增的动作相关网络请求计数 */
const netActionSeq = new Map();
/** tabId -> 最近一次在途动作网络请求（Document/XHR/Fetch）完结时间戳 */
const lastNetDoneAt = new Map();
/** tabId -> Map<sid, string>，记录各会话最近一次完整快照的确定性指纹，用于动作后零变化折叠 */
const lastSnapSig = new Map();
const ACTION_NET_TYPES = new Set(["Document", "XHR", "Fetch"]);
const INFLIGHT_NET_TTL_MS = 10_000;
/** 操作系统级滚动条是否占布局宽度的进程内缓存（避免重复截图每次插入探针触发同步重排，且不污染页面主世界） */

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

/** 上次断开的原因，给 popup 显示用——否则用户只看得到"未连接"，不知道断在哪一环 */
// host 那头「到 agent 的 socket 通不通」：host 在自己那条 socket 通/断时各推一帧
// {type:"agent-link", up}，弹窗显示的「已连接」= port 在 + 这个标志。
/**
 * host 那头「到 agent 的 socket 通不通」。
 *
 * `port` 只说明**本机组件（native host）**这根管子在——而 host 是 Chrome 拉起的，
 * 一个 agent 都没开它照样活着、照样每 20s ping。只看 port 的话弹窗会一直显示
 * 「已连接 agent」，而工具一条都发不出去，最费解的那种状态。host 在自己那条 socket
 * 通/断时各推一帧 {type:"agent-link", up}，这里存下来，和 port 一起判。
 *
 * **默认 true**：老版本的 host 根本不发这帧（新扩展 + 老 host 是升级期的常态），
 * 默认 false 会让那些人永远看到「未连接」——一个如实但没用的假象，而且会把他们
 * 推去做本来不必做的重装。默认 true 则退化成老行为（connected === !!port），
 * 顶多是「host 老、显示偏乐观」，和升级前一模一样。取舍就是这个：
 * **新装的人拿到准确状态，升级期的人不倒退。**
 */

/* 按会话隔离的状态：sessionId -> { tabs: [{tabId,url,title}], groupId, label, color }。
 *  一个会话可以同时持有多个标签页；目标标签页和标签组都挂在会话上，会话之间互不干扰 */
/**
 * 按会话隔离的状态。
 *
 * agent 可以同时开多个会话，它们各自在不同的标签页上干不同的活。
 * 如果"当前接管的标签页"是个全局变量，会话 B 一接管就把会话 A 的踢掉了——
 * 所以目标标签页、标签组都必须挂在会话上。
 *
 * **一个会话可以同时持有多个标签页。** 早先每个会话只有一个 target 单槽，
 * 谁开新页谁就顺手把上一个的调试器摘掉。agent 只为顶层会话起一个 MCP 进程、
 * 并行的 subagent 复用它（所以它们共享同一个 sessionId），于是这个单槽就成了
 * 并行任务互相拆台的根因：CDP 命令发给一个刚被 detach 的标签页会**永不返回**，
 * 症状是 60s 超时，而不是看得出来的"点错了页面"。
 *
 * sessionId -> { tabs: [{tabId,url,title}], groupId, label, color }
 */
const sessions = new Map();
/* tabId -> sessionId，用来判断某个标签页归谁，避免互相抢 */
const tabOwner = new Map();
/* agent 自己开的标签页。借来的用户标签页在 release 时要还回原处，自己开的不用 */
const ourTabs = new Set();
const attached = new Set(); // 已 attach debugger 的 tabId（CDP 状态是按标签页的，与会话无关）
// tabId -> {url, ids:[backendNodeId]}：上一次扫到这一页上开着哪些浮层。
// click 靠它回答「刚才那一下有没有冒出一个弹窗」。
/**
 * tabId -> {url, ids:[backendNodeId]}：上一次扫到这一页上开着哪些浮层。
 *
 * click 靠它回答「刚才那一下有没有冒出一个弹窗」。**必须跟着 persist()**：
 * MV3 的 service worker 随时被回收，内存态一丢，之后每一次点击都会把早就开着的
 * 浮层报成「刚冒出来的」。见交接简报第二节那条规矩。
 */
const dialogSeen = new Map();
/* 成功开启焦点模拟的标签页。开了就不必抢前台 */
const focusEmulated = new Set();

// tabId -> browser_emulate 在这张页上设过的覆盖：
// `{viewport, colorScheme, network, geolocation, permissions:[{origin,name}]}`。
// **记账的唯一目的是能还原**：放开 / 关页 / 会话收尾都要清干净，收口在 detach()。
/**
 * tabId -> browser_emulate 在这张页上设过的覆盖：
 * `{viewport, colorScheme, network, geolocation, permissions:[{origin,name}]}`。
 *
 * **记账的唯一目的是能还原。** 借来的用户标签页上留下一个 390px 的视口、一档 Slow 4G
 * 或者一个假的定位，用户下次自己用这张页时看到的就是一个坏掉的浏览器，而且他不会
 * 想到那是 agent 干的——这正是「静默做错事」的另一种形态。所以放开 / 关页 / 会话
 * 收尾都要清干净，收口在 detach()（见那里的调用）。
 *
 * 不进 persist()：这些覆盖本来就活在那条调试器连接上，调试器一断（SW 被回收后
 * 就会断）浏览器自己会把它们全部丢掉——存下来只会让账本说出页面上并不存在的东西。
 * 唯一的例外是**权限授予**：它是浏览器级的，不跟着调试器走，所以 detach 之前
 * 一定要把它还原掉（resetEmulation 里那一段）。
 */
const emulated = new Map();

// 「这一页上有我放进去的内容」。撞上外来扩展帧时，最后一级自救是重新加载页面；这道闸让它
// **只在这一页还没被我们写过东西时才做**，写过就不动它、改为如实报错。判据只认往页面里放
// 内容的那几个工具（set/type/press_key/upload_file/eval_js），主框架一导航就清掉。
/**
 * 「这一页上有我放进去的内容」——决定出事时能不能重新加载它来自救。
 *
 * 撞上外来扩展帧时，最后一级自救是把页面重新加载（见 recoverForeignFrame）。
 * 那一下能把标签页救回来，但会**把填了一半的表单冲掉**。2026-08-10 真机 e2e 实测
 * 撞过一次：Bitwarden 在 /forms 那页的密码框上弹了浮层，自救 reload 成功、
 * 标签页活了，可接着提交上去的每个字段都是空串——工具全程没报错，
 * 服务端收到一份空表单。这正是这个项目最不能出的那类「静默做错事」。
 *
 * 所以 reload 这一级加一道闸：**只在这一页还没被我们写过东西时才做**。
 * 写过就不动它，改为如实报错，把「要不要重来」交给调用方——它知道自己填了什么，
 * 我们不知道。判据只认「往页面里放内容」的那几个工具（set/type/press_key/
 * upload_file/eval_js），不认点击和导航：那样几乎每页都脏，闸就等于焊死了。
 * 主框架一导航就清掉——新文档上什么都还没填。
 */
const tabDirty = new Set();
function markTabDirty(tabId) {
  if (tabId != null) tabDirty.add(tabId);
}

// 用户手动接管中的标签页（弹窗里点「手动接管」）。语义是**暂停，不是放弃**：归属留在会话
// 账上、页面留在标签组里，但调试器已断开，agent 的每一次触碰都吃同一句固定叫停语
// （throwIfHeld）。恢复两条路都要人先点头：弹窗「交给AI接管」，或用户叫 agent 用
// tab_use({takeover:true}) 重新认领。闸挂在**目标解析**上而不是工具名上，cdp_raw 和 batch
// 走的也是同一条目标解析路，绕不开。
/**
 * 用户手动接管中的标签页（弹窗里点「手动接管」）。
 *
 * 语义是**暂停，不是放弃**：归属保留在会话账上，页面留在标签组里，但调试器
 * 已断开（黄条、光晕、焦点模拟随之消失），agent 的每一次触碰都吃同一句固定
 * 叫停语（throwIfHeld）。这和「放开」（releaseTab，连归属一起清）是两回事——
 * 用户要的往往是「我改两个字，你等会儿再继续」，放开会让 agent 转头开一张
 * 新页重做，正好毁掉用户手上的现场。
 *
 * 恢复有两条路，都要求人先点头：弹窗「交给AI接管」清掉标记并**立刻重挂**
 * （黄条和光晕马上回来，用户一眼确认已交还——这一下是用户自己点的，不算
 * 自动路径动他的页面）；或用户直接叫 agent 继续，agent 用
 * tab_use({takeover:true}) 重新认领——那条路本来就闸在「用户明确点头」
 * 之后，正好当 ego-lite claimTaskSpace 的等价物。
 *
 * 可视化（光标/光晕）**跟状态走，不跟操作走**：点亮收口在 attach（装机即亮），
 * 擦除收口在 detach 与 onDetach（外力断开），接管/交还本身不碰可视化。
 *
 * 闸挂在**目标解析**上而不是工具名上（withTarget / close_tab / tab_use 各自的
 * 入口），cdp_raw 和 batch 走的也是同一条目标解析路，绕不开（gates-hang-on-
 * tool-names 那个教训的反面）。跟着 persist 落 storage.session：SW 一被回收
 * 标记就丢的话，「暂停」会在 30 秒后自己失效。
 */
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
  if (!agent || typeof agent !== "object") return; // 没报家门的客户端：保留上一次记下的，别抹掉
  const str = (v, max) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
  const a = {
    name: str(agent.name, 40),
    title: str(agent.title, 40),
    version: str(agent.version, 20),
    brand: str(agent.brand, 40),
    // 形态只认这两个值：别的一律当没报，宁可不显示形态也不显示一个看不懂的词
    surface: agent.surface === "cli" || agent.surface === "app" ? agent.surface : null,
    workspace: str(agent.workspace, 40),
    workspaceKind: agent.workspaceKind === "git" || agent.workspaceKind === "dir" ? agent.workspaceKind : null,
    // 会话名只进不退：server 重启后的头几帧可能还没读到标题，不该把已经显示
    // 出来的名字抹掉。改名是新值非空，照常覆盖。SW 被回收后 agentBySid 是空的，
    // 上一个名字在会话对象的持久化副本里
    session: str(agent.session, 60) || agentBySid.get(sid)?.session || sessions.get(sid)?.agent?.session || null,
    // 发这一帧的是主会话，还是它派出去的哪个子任务（`task` = 派它出去时写的任务名）。
    // 和 session 那行**相反**：这个字段只进不退是错的——子任务跑完之后主会话继续发帧，
    // 卡片必须跟着变回去。所以按「键在不在」来判断：带 task 键的帧（每一帧 call 都带）
    // 说了算，缺这个键的帧（server 的 agent-update 心跳、老版本 server）保留上一次的值。
    task: "task" in agent ? str(agent.task, 60) : agentBySid.get(sid)?.task || null,
    taskType: "task" in agent ? str(agent.taskType, 40) : agentBySid.get(sid)?.taskType || null,
  };
  // 一段身份都没有的帧不算「报了家门」——它连不上任何显示，记下来只会把上一次覆盖掉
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
      // 建会话这一刻就把身份带上：第一张标签页往往就是这个会话唯一的一张，
      // 等下一次调用再补的话，用户看到的第一眼是一张没有名字的卡
      agent: agentBySid.get(sid) || null,
    };
    sessions.set(sid, s);
  }
  // 旧版本存进 storage.session 的是单槽 target 形状，升级后第一次读到要就地转成列表，
  // 否则用户不重启浏览器就会看到"会话里一个标签页都没有"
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
const PENDING_UPDATE_KEY = "aic-pending-update-ver";
let restoring = null;

/**
 * 上一次真的写进 storage.session 的那份快照（序列化后的字符串）。
 *
 * persist 挂在「状态一变就落盘」这条收口上（见下面那段注释），代价是**绝大多数调用
 * 其实什么都没变**：一次 click 的 withTarget → holdTab 只是把同样的 url/title 又写了
 * 一遍。序列化本来就要做（要比对），省下的是那次真正的 storage 写（2026-09-02）。
 */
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
      if (SW_HOOKS.scheduleProfileState) SW_HOOKS.scheduleProfileState();
    }
  } catch {}
  // 工具栏图标跟着状态走。挂在 persist 上而不是逐个调用点上：状态一变就会 persist，
  // 这里是唯一的收口，不用去数「还有哪儿改了会话」——那种清单迟早会漏一处。
  if (SW_HOOKS.syncActionIcon) await SW_HOOKS.syncActionIcon();
  SW_HOOKS.maybeApplyPendingUpdate?.();
}

async function restore() {
  try {
    const [got, updGot] = await Promise.all([
      chrome.storage.session.get(STATE_KEY),
      chrome.storage.session.get(PENDING_UPDATE_KEY).catch(() => ({})),
    ]);
    const pendingVer = updGot?.[PENDING_UPDATE_KEY];
    if (typeof pendingVer === "string" && pendingVer) {
      if (pendingVer === S.version) {
        S.pendingUpdateVersion = null;
        await chrome.storage.session.set({ [PENDING_UPDATE_KEY]: null }).catch(() => {});
      } else if (!S.pendingUpdateVersion) {
        S.pendingUpdateVersion = pendingVer;
      }
    }
    const d = got && got[STATE_KEY];
    if (!d) return;
    for (const [k, v] of d.sessions || []) if (!sessions.has(k)) sessions.set(k, v);
    for (const [k, v] of d.tabOwner || []) if (!tabOwner.has(Number(k))) tabOwner.set(Number(k), v);
    // 不恢复的话，SW 回收后自己开的页会被当成「借来的」，release 时被误移出标签组
    for (const id of d.ourTabs || []) ourTabs.add(Number(id));
    for (const [k, v] of d.dialogSeen || []) if (!dialogSeen.has(Number(k))) dialogSeen.set(Number(k), v);
    // 不恢复的话，SW 一被回收（空闲 30s 就会）用户的「手动接管」就自己失效了
    for (const id of d.humanHold || []) humanHold.add(Number(id));
    if (typeof d.colorCursor === "number") colorCursor = Math.max(colorCursor, d.colorCursor);
    if (S.agentWindowId == null && typeof d.agentWindowId === "number") S.agentWindowId = d.agentWindowId;
  } catch {}
}

/* 每次处理调用前确保状态已从存储恢复（只做一次） */
function ensureRestored() {
  // **不要写成 `.finally(housekeeping)`**：finally 的回调返回 promise 时会等它落定，
  // 于是「工具调用不等家务」这条承诺（见下面 housekeeping 的头注释）
  // 悄悄不成立了——冷启动后的第一条调用要多等两次 storage.local 全量读 + 两次
  // tabs.query + 两次 tabGroups.query。踢起来就走（2026-09-02）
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
//
// 以前这个问题靠组名里的 emoji 前缀回答，代价是标题被一个标记永久占着（见
// STATE_COLORS 的注释）。现在改为：agent 自己开的页在 storage.local 里另记一份，
// 一页一个 key（aic-our-<tabId>），值是它当时的 url；组的身份由**它里面的页**反推。
//
// 一页一 key 是刻意的：写入点分散（开页、导航、释放、关闭），整表读改写会互相
// 覆盖，按 key 各写各的没有这个问题。
//
// **账本里不存 url，判身份也不看 url。** 曾经存过：想拿它当「浏览器重启后 tabId
// 全变」的第二把钥匙。但 url 不是身份——它是内容，而且是**共享**的内容。账本条目
// 只在 tabs.onRemoved 里删，浏览器整体退出那一批根本不触发，于是 www.google.com、
// www.xiaohongshu.com 这些逛过一次的地址会永久留在表里；此后用户自己建的组只要
// 装了同一个网址，就会被判成「agent 的遗留组」，弹窗当场给出「关闭这组」。
// 用一条永不过期的猜测去换一点点召回，赔的是用户自己的标签页。
// 页账本键前缀：agent 自己开的每一张页在 storage.local 里记一条 `aic-our-<tabId>`，
// 组的身份由**它里面的页**反推。账本里不存 url，判身份也不看 url。
const LEDGER_PREFIX = "aic-our-";
// 组账本：建组时记一笔，组没了就删。gid 和 tabId 一样，在一次浏览器会话内不复用。
/**
 * 组账本：建组时记一笔，组没了就删。gid 和 tabId 一样在一次浏览器会话内不复用。
 *
 * **这个前缀被页账本的前缀完全包含**（`aic-our-group-500` 也 startsWith `aic-our-`），
 * 看着像个定时炸弹，其实分开靠的不是判断顺序，而是**紧接着的纯数字判据**：
 * `"aic-our-group-500".slice("aic-our-".length)` = `"group-500"`，`/^\d+$/` 不认，
 * `Number()` 是 NaN。ledgerRead 与 pruneLedgers 两处都先按数字过滤，所以就算哪天
 * 有人把两个分支的顺序颠倒过来，组条目也不会被当成页条目。改前缀反而要付「老键还
 * 认不认」的兼容成本，不值当——留这段注释，另有一条守护测试盯着（2026-09-02）。
 */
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
    v.t = Date.now(); // 认回来的窗口从这一刻算（见 RECLAIM_GRACE_MS）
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
const groupTouchedAt = new Map(); // gid -> 上次续期时刻
async function groupLedgerTouch(gid, sid) {
  if (gid == null || !sid) return;
  const now = Date.now();
  if (now - (groupTouchedAt.get(gid) || 0) < GROUP_TOUCH_MS) return;
  groupTouchedAt.set(gid, now);
  const key = GROUP_LEDGER_PREFIX + gid;
  const got = await chrome.storage.local.get(key).catch(() => null);
  const v = got && got[key];
  // 账本上记的不是这个会话（组易主了、或是老的裸条目）就不碰：续期是给「还在干活的
  // 那一个」用的，替别人续等于替别人挡住自动解散
  if (!v || typeof v !== "object" || v.s !== sid) return;
  v.t = now;
  ledgerInvalidate();
  await chrome.storage.local.set({ [key]: v }).catch(() => {});
}
function groupLedgerDrop(gid) {
  // 节流表跟着账本条目一起走。它原来只增不减：长会话里解散过的组永远留在表上
  groupTouchedAt.delete(gid);
  ledgerInvalidate();
  chrome.storage.local.remove(GROUP_LEDGER_PREFIX + gid).catch(() => {});
}

// 账本读缓存，TTL 1s：只给「同一次调用里连着读好几遍」兜底，写入点都会主动失效它。
/**
 * 账本读缓存。`ledgerRead` 要**全量**读 storage.local，而一次开页里
 * `agentGroupCount` / `orphanGroups` / `windowLooksOurs` / `reclaimForSid` 会各读一遍。
 *
 * TTL 取得很短（1s）：账本的写入点都在扩展自己手里（下面几个 write/drop 都会主动
 * 失效），TTL 只是给「同一次调用里连着读好几遍」兜底，不是拿来赌一致性的。
 * 读到的 Map 是共享对象，调用方只读不改——目前四处都是只读（2026-09-02）。
 */
const LEDGER_CACHE_MS = 1000;
let ledgerCache = null; // {at, val}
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
      // 值是 `{l: 开它时的任务名}`，老条目是裸 `1`（照常认领，只是没有任务名）。
      // 这一份要活过扩展重载：重载会清空 storage.session，会话里那份 openedAs 跟着没了，
      // 而 close_all 的「只清本次任务」全靠它——丢了就悄悄退回「全关」，
      // 那正好是信息最少、最该保守的时候反而最激进（见 close_all 头注释）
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
    // `snap` 是调用方已经读到手的整份 storage.local（家务那条路一次读、两处用）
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
const consoleRing = new Map(); // tabId -> [{level,text,ts}]
const networkRing = new Map(); // tabId -> [{method,url,status,type,ts,seq}]
const wsRing = new Map(); // tabId -> [{id,url,state,frames:[{dir,data,...}]}]
/* tabId -> [ts]：环形缓冲经历过 detach 的时刻（只留最近 5 个）。network 工具据此如实报告 */
const ringBreaks = new Map();
// 这个标签页的 `Network` 域**确实开成了**。没开成时 browser_network / browser_network_wait
// 会如实说，而不是回一个空列表冒充「没有请求」；attach 之后每次再碰这张页都会补开。
/**
 * 这个标签页的 `Network` 域**确实开成了**。
 *
 * 为什么要单记一笔：attach 里那五条开域命令走的是 `capped()`，而 `capped` 把失败
 * 和超时**一起静静吞掉**（它就是为「谁超时谁算了，别把 attach 焊死」写的）。于是
 * 「调试器挂上了、Network 从来没开成」是一个真实存在、而且**从外面完全看不出来**
 * 的状态：网络环形缓冲空空如也，`ringBreaks` 也是空的（那只记 detach），于是
 * `browser_network` 老老实实回 `totalCaptured: 0`，`browser_network_wait` 回
 * 「确认操作真的触发了请求」——而请求明明发生了。这正是本项目最忌讳的那类事：
 * 工具报了一个看起来正常的答案，实际是没测到。
 *
 * 2026-09-06 真机复现（`npm run e2e:browser` 连着三轮同一处红）：第 10i 节填完整张
 * 表单点「提交表单」，页面上 `#result` 里明明已经是服务端的回包，`browser_network`
 * 却 `totalCaptured: 0` 且没有任何 bufferBreaks。那一刻同时挂着 16 个标签页的调试器，
 * 每个都带 64MB 的 `maxTotalBufferSize`。
 *
 * 有了这张表，两件事才做得成：① attach 之后每次再碰这个标签页时补开（见 attach 开头）；
 * ② 网络那两个工具在没开成时**如实说**，而不是回一个空列表冒充「没有请求」。
 */
const netEnabled = new Set();
/** tabId -> 上一次开 Network 域没开成的原因（超时 / 报错原文），报给模型看 */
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
/**
 * 「已读水位」：browser_network({clear:true}) 之后，seq 不大于它的请求默认不再列出。
 *
 * 以前 clear 是真的把 networkRing 清空，于是出现了一种**必然发生**的自毁：
 * 列表刚把 requestId 交出去，同一次调用就把这些记录删了，模型紧接着拿这个
 * requestId 调 browser_request_detail，百分之百报「没有这条记录」。
 * 真实 trace 里 request_detail 的失败有一半是这么来的，而报错文案还把人往
 * 「被环形缓冲挤掉了」上引——查不出所以然。
 *
 * 现在 clear 只推水位、不删记录：「清空→操作一下→只看这次产生的请求」这个意图
 * 照旧成立（列表默认只给水位之后的），而 requestId 一直有效到被环形缓冲挤掉为止。
 */
const netMark = new Map(); // tabId -> seq（不大于它的请求算「已读」）


// 被客户端取消掉的调用 id → 收到取消的时刻。长等待的工具在自己的轮询循环里查
// `ctx.cancelled()`，查到就当场抛；短工具不查。记录按时间过期，落表时顺手把过期的扫掉。
/**
 * 被客户端取消掉的调用 id → 收到取消的时刻。
 *
 * 为什么是「表 + 协作检查」而不是别的：JS 抢占不了，一个正在 `await` 的处理器只能
 * **自己**去看一眼「我还该继续吗」。所以长等待的工具在自己的轮询循环里查
 * `ctx.cancelled()`，查到就当场抛。短工具不查——它们本来就在几十毫秒内回来，
 * 加检查点只是噪声。
 *
 * 为什么要记时刻：取消可能**晚于**调用结束才到（规范 cancellation「Timing
 * Considerations」明说这是常态）。那时这条记录没人会来消费，不清就是无界增长。
 * 每次落表顺手把过期的扫掉，上限是时间不是条数。
 */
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


/**
 * 一次 attach 的总时限。到点就放弃等待并**报错**，而不是继续挂着。
 *
 * 下界看合法的最慢一次 attach：recoverForeignFrame 最坏 ~7s（2.8s 递增睡眠 + 4 次
 * 重挂，再加 4 轮摘浮层重试）＋ 那批开域命令封顶 5s ≈ 12s。取 25s 是留一倍余量——
 * 宁可让真的在恢复中的 attach 跑完，也不要误杀（误杀的代价见 detach 里的说明）。
 * 上界由 MCP 的 60s 调用超时定死：必须明显小于它，否则用户看到的仍然是「浏览器无响应」。
 *
 * 是 let 不是 const：单元测试要把它调小（见 test-sw.mjs 的 __setAttachWatchdog），
 * 不然光「卡住的 attach 不该拖死清理」这两条用例就要真等将近一分钟。
 */

/** chrome.debugger.detach 的回执时限：它不回执时，inFlightDetach 会重演上面那一出 */
const DEBUGGER_DETACH_MS = 5_000;

/**
 * 「谁超时谁算了」：到点就当它完成，**不抛**。用在失败无所谓、卡住才要命的地方。
 * 定时器在 settle 之后清掉——不清的话每次调用都留一个活着的定时器。
 */
function capped(pr, ms) {
  let timer;
  return Promise.race([
    Promise.resolve(pr).catch(() => {}),
    new Promise((r) => {
      timer = setTimeout(r, ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** 同上，但到点是**报错**：用在「等不到就必须让调用方知道」的地方 */
function deadline(pr, ms, msg) {
  let timer;
  return Promise.race([
    pr,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(msg)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Chrome 拒绝「一个扩展去调试另一个扩展的页面」时给的那句话。
 *
 * 触发它的不是标签页本身的地址，而是**里面任意一个帧**：Chrome 那道
 * 「这个扩展能不能调试这个标签页」的检查会走遍整棵帧树，撞见一个属于别的扩展的
 * chrome-extension:// 帧就整体拒绝，并且把已经挂着的调试器一并强行断开
 * （正在跑的那条命令于是报 "Detached while handling command"）。
 *
 * 现实里最常见的来源是密码管理器：聚焦密码框/卡号框的那一下，它往页面里塞一个
 * 自己的自动填充菜单。2026-08-04 在装了 Bitwarden 的 Chrome 150 上实测到的形态是
 * body 下两个随机标签名的 popover 元素（`<PB-UPLCJFVNSM>` 这种），各带一个
 * **closed** shadow root，里面才是 chrome-extension://<它的 id>/… 的 iframe。
 * 于是「让 agent 去登录某个站点」这条最常见的任务会在碰到密码框之后整页哑掉，
 * 而且**不会自愈**——焦点不动，浮层就一直挂着（实测挂了 9s 仍在）。
 */
const FOREIGN_EXT_FRAME = /chrome-extension:\/\/ URL of different extension/i;

/** 挂调试器：成功返回 null，失败返回 Chrome 给的原话 */
function tryDebuggerAttach(tabId) {
  return new Promise((resolve) => {
    chrome.debugger.attach({ tabId }, CDP_VERSION, () => {
      resolve(chrome.runtime.lastError?.message || null);
    });
  });
}

/** 只在恢复路径上用的小睡，避免把 setTimeout 那句话抄四遍 */
const nap = (ms) => new Promise((r) => setTimeout(r, ms));


const bodyBytes = new Map();

/**
 * 用户偏好的读写：**sync 优先、local 兜底、写时双写**。
 *
 * 偏好该跟人走，不是跟机器走——Mac 上开的「独立窗口」到 Windows 上就该还开着
 * （storage.sync 随 Google 账号在设备间漫游；2026-08-20 真机踩过：Windows 上
 * 「打开 Agent 窗口」整个入口不见了，其实只是本机 local 里的 sepWin 还是默认值）。
 * local 双写有两个作用：sync 被企业策略禁用/未登录账号/配额限流时的兜底，
 * 以及**升级迁移**——老版本只写 local，prefGet 读不到 sync 时正好取回老值。
 */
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


/**
 * 凭据 autocomplete 的判据，**唯一一份源文**。
 *
 * cdpElementInfo 拼 functionDeclaration 时直接用这个常量；pageAgent 的 isSecretField
 * 里有一份逐字相同的字面量——它整个被 chrome.scripting 送进页面，引用不到这里的
 * 作用域，共用不了对象，只能共用源文，test-sw 有断言盯着两边别再走散。
 * 加边界（`(^|\s|-)`…`(\s|$)`）是为了不把 `foo-cc-numbering` 这类自造值算成卡号；
 * cc-exp-month / cc-exp-year 因此必须显式列出来。
 */
const SECRET_AC_RE_SRC =
  "(^|\\s|-)(current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp|cc-exp-month|cc-exp-year)(\\s|$)";

/** tabId -> Page.addScriptToEvaluateOnNewDocument 给的 identifier，用于关掉时摘干净 */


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
    // 页在导航中途被关掉（用户手动关、或者并发的 close_all）时 onUpdated 再也不会来：
    // 白等满 timeoutMs，然后由调用方后面那次 tabs.get 报一句「No tab with id」——
    // 那句话把人引向「标签页不存在？」，而真正发生的是「你等的这一页刚被关了」。
    // 口径和下面那条补探一致，都报 "gone"。2026-09-02
    const closed = (id) => {
      if (id === tabId) finish("gone");
    };
    const timer = setTimeout(() => finish("timeout"), timeoutMs);
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.onRemoved.addListener(closed);
    // 有可能在监听器挂上之前页面就已经加载完了，补一次当前状态
    chrome.tabs.get(tabId).then(
      (t) => {
        if (t && t.status === "complete") finish("complete");
      },
      () => finish("gone")
    );
  });
}


// ------------------------------------------------ 多配置文件身份与客观元信息
//
// `aic-profile-id` 严禁落 storage.sync（同一 Google 账号同步到多机/多配置时会撞 ID），
// 只落本配置独享的 chrome.storage.local；`aic-runtime-id` 落 storage.session（扛 30s SW 回收，
// 浏览器重启或扩展重载时重发，用于区分同盘克隆目录并发打开的冲突）。
const PROFILE_ID_KEY = "aic-profile-id";
const RUNTIME_ID_KEY = "aic-runtime-id";
const PROFILE_META_KEY = "aic-profile-meta";
const PROFILE_ID_RE = /^[a-z][a-z0-9_-]{1,31}$/;

function randomHex(len) {
  try {
    const u = globalThis.crypto?.randomUUID?.();
    if (typeof u === "string") return u.replace(/-/g, "").slice(0, len);
  } catch {}
  let out = "";
  while (out.length < len) out += Math.floor(Math.random() * 0x100000000).toString(16).padStart(8, "0");
  return out.slice(0, len);
}

function genProfileId() {
  return "p_" + randomHex(8);
}

function genRuntimeId() {
  try {
    const u = globalThis.crypto?.randomUUID?.();
    if (typeof u === "string") return u;
  } catch {}
  return "r_" + Date.now().toString(36) + "_" + randomHex(12);
}

function isValidProfileId(id) {
  return typeof id === "string" && PROFILE_ID_RE.test(id);
}

function sanitizeProfileMeta(raw) {
  const label = typeof raw?.label === "string" ? raw.label.trim().slice(0, 40) : "";
  const note = typeof raw?.note === "string" ? raw.note.trim().slice(0, 120) : "";
  return { label, note };
}

function detectBrowserName() {
  try {
    const brands = globalThis.navigator?.userAgentData?.brands;
    if (Array.isArray(brands) && brands.length) {
      const pick = (re, name) => {
        const hit = brands.find((b) => typeof b?.brand === "string" && re.test(b.brand));
        if (!hit) return null;
        const ver = typeof hit.version === "string" && /^\d+/.test(hit.version) ? ` ${hit.version.split(".")[0]}` : "";
        return `${name}${ver}`;
      };
      return (
        pick(/brave/i, "Brave") ||
        pick(/edge/i, "Edge") ||
        pick(/google chrome/i, "Chrome") ||
        pick(/chromium/i, "Chromium") ||
        ""
      );
    }
    const ua = String(globalThis.navigator?.userAgent || "");
    const edg = /\bEdg\/(\d+)/.exec(ua);
    if (edg) return `Edge ${edg[1]}`;
    const chr = /\bChrome\/(\d+)/.exec(ua);
    if (chr) return `Chrome ${chr[1]}`;
    const crm = /\bChromium\/(\d+)/.exec(ua);
    if (crm) return `Chromium ${crm[1]}`;
  } catch {}
  return "";
}

// 客观已开域名摘要：仅保留 http(s) 的 u.host（零路径/参数/用户信息/标题/内部页），按数量降序截前 6 个
function collectOpenHosts(tabs) {
  const counts = new Map();
  for (const t of Array.isArray(tabs) ? tabs : []) {
    const raw = typeof t?.url === "string" ? t.url : "";
    if (!raw) continue;
    let u;
    try {
      u = new URL(raw);
    } catch {
      continue;
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") continue;
    const h = String(u.host || "").toLowerCase();
    if (!h) continue;
    counts.set(h, (counts.get(h) || 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, 6)
    .map(([host, count]) => ({ host, count }));
}

function activeSessionCounts() {
  let activeSessions = 0;
  let heldTabCount = 0;
  for (const [k, s] of sessions) {
    if (s.dormantAt) continue;
    let n = 0;
    for (const t of tabsOf(s)) if (tabOwner.get(t.tabId) === k) n++;
    if (n > 0) {
      activeSessions++;
      heldTabCount += n;
    }
  }
  return { activeSessions, heldTabCount };
}

let profileIdentityPromise = null;
function ensureProfileIdentity() {
  if (!profileIdentityPromise) {
    // 捕获启动时刻的 storage.session.set，避免冷启动异步写回 aic-runtime-id 污染后续业务 persist() 监控
    const bootSessionSet = chrome.storage?.session?.set?.bind(chrome.storage.session);
    profileIdentityPromise = (async () => {
      const [idGot, metaGot, rtGot] = await Promise.all([
        chrome.storage.local.get(PROFILE_ID_KEY).catch(() => ({})),
        chrome.storage.local.get(PROFILE_META_KEY).catch(() => ({})),
        chrome.storage.session.get(RUNTIME_ID_KEY).catch(() => ({})),
      ]);
      let pid = idGot?.[PROFILE_ID_KEY];
      if (!isValidProfileId(pid)) {
        pid = genProfileId();
        await chrome.storage.local.set({ [PROFILE_ID_KEY]: pid }).catch(() => {});
      }
      let rid = typeof rtGot?.[RUNTIME_ID_KEY] === "string" && rtGot[RUNTIME_ID_KEY] ? rtGot[RUNTIME_ID_KEY] : null;
      if (!rid) {
        rid = S.runtimeId || genRuntimeId();
        if (bootSessionSet) await bootSessionSet({ [RUNTIME_ID_KEY]: rid }).catch(() => {});
      }
      S.profileId = pid;
      S.runtimeId = rid;
      S.profileMeta = sanitizeProfileMeta(metaGot?.[PROFILE_META_KEY]);
      return { profileId: pid, runtimeId: rid, meta: S.profileMeta };
    })();
  }
  return profileIdentityPromise;
}

async function setProfileId(nextId) {
  if (!isValidProfileId(nextId)) return false;
  S.profileId = nextId;
  await chrome.storage.local.set({ [PROFILE_ID_KEY]: nextId }).catch(() => {});
  return true;
}

async function setProfileMeta(patch) {
  const clean = sanitizeProfileMeta({
    label: patch && "label" in patch ? patch.label : S.profileMeta.label,
    note: patch && "note" in patch ? patch.note : S.profileMeta.note,
  });
  const changed = clean.label !== S.profileMeta.label || clean.note !== S.profileMeta.note;
  S.profileMeta = clean;
  if (changed) {
    await chrome.storage.local.set({ [PROFILE_META_KEY]: clean }).catch(() => {});
  }
  return clean;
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
  PENDING_UPDATE_KEY,
  PROFILE_ID_KEY,
  PROFILE_ID_RE,
  PROFILE_META_KEY,
  RECLAIM_GRACE_MS,
  RUNTIME_ID_KEY,
  S,
  SECRET_AC_RE_SRC,
  STATES,
  STATE_COLORS,
  SW_BOOTED_AT,
  SW_HOOKS,
  WAIT_POLL_MS,
  activeSessionCounts,
  agentBySid,
  agentLabel,
  attached,
  bodyBytes,
  cancelledCalls,
  capped,
  clearSnapSigForSid,
  collectOpenHosts,
  consoleRing,
  countInflightActionNet,
  deadline,
  detectBrowserName,
  dialogPolicy,
  dialogSeen,
  emulated,
  ensureProfileIdentity,
  ensureRestored,
  focusEmulated,
  genProfileId,
  genRuntimeId,
  getSnapSig,
  groupLedgerDrop,
  groupLedgerTouch,
  groupLedgerWrite,
  hitReports,
  humanHold,
  inflightNet,
  isOurGroup,
  isValidProfileId,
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
  sanitizeProfileMeta,
  sess,
  sessions,
  setProfileId,
  setProfileMeta,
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
