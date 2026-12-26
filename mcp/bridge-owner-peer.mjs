// 一主多从本地桥接层（socket/命名管道竞争、双向认证握手、版本让位与 CDP 直连托管）

import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import {
  getToken,
  timingSafeEqualStr,
  unauthorizedMessage,
  ensureDataDir,
  bridgeEndpoint,
  dataDirFor,
  handshakeNonce,
  handshakeProof,
  pruneDeadSocks,
} from "./token.mjs";
import { readEnv } from "./env.mjs";
import { CHROME_PROFILE_ID_RE, loadSync as loadConfigSync, defaults as defaultConfig } from "./config.mjs";
import { foregroundGuard } from "./foreground-guard.mjs";
import { deriveSessionId, pruneClaims } from "./session-id.mjs";
import {
  probeLocal,
  readSessionIdentity,
  composeAgent,
  procSource,
  readClaudeSubagent,
  readDshSubagent,
  antigravityConversationId,
  codexThreadId,
  workbuddyConversationId,
  isOpencodeClient,
} from "./agent-identity.mjs";
import {
  PROFILE_DIR as CLI_PROFILE_DIR,
  DEFAULT_PROFILE_DIR as CLI_DEFAULT_PROFILE_DIR,
  BRIDGE_GRACE_MS as CDP_BRIDGE_GRACE_MS,
  LAUNCH_MODE as CDP_LAUNCH,
} from "./cdp/browser-launch.mjs";
import { isZh } from "./i18n.mjs";
import { diagnoseBridgeOffline } from "./bridge-diag.mjs";

// ------------------------------------------------------------------- 桥接层
//
// agent 每个会话都会起一个 MCP server 进程，但 Chrome 那头只有一条 native
// messaging 通道。所以拓扑是「一主多从」，而不是抢锁：
//
//   会话A(主) ──socket服务端── native host ── 扩展 ── 浏览器
//        ▲
//        └── 会话B(从)、会话C(从)  把调用转给主代发
//
//   - 抢到 socket 的当主：既服务 native host，也服务其他会话
//   - 抢不到的自动降级成从：调用经主转发，结果原路返回
//   - 主退出后，从会重新竞争，谁抢到谁当主
//
// 对用户来说就是：开几个会话都能用，不需要关掉别的，也不需要重启 agent。

/**
 * a 是不是**严格**新于 b（semver 的数字段逐段比，字符串比较在这里是错的：
 * "0.9.0" > "0.10.0" 按字典序成立，按版本号不成立）。
 *
 * 认不出的一律回 false——失败方向必须是「不让位」：多一跳转发只是慢一点，
 * 而错让位会让一群进程互相踢皮球，谁都不在服务。
 * 后缀（-beta.1 / +build）只做丢弃处理：我们从不发预发布版本，认成同版本即可。
 */
function isNewerVersion(a, b) {
  const parse = (v) => {
    if (typeof v !== "string") return null;
    const core = v.trim().split(/[-+]/)[0];
    if (!/^\d+(\.\d+)*$/.test(core)) return null;
    return core.split(".").map(Number);
  };
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) return false;
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const p = x[i] ?? 0;
    const q = y[i] ?? 0;
    if (p !== q) return p > q;
  }
  return false;
}

function createBridgeRuntime({
  version,
  processStartedAt,
  devMode,
  maxForwardTtlMs,
  logErr,
  cancelledError,
  onExtensionVersion,
  getConfig,
}) {
  /**
   * CLI 模式默认走另一条 socket，不和桌面那条共用。
   *
   * 共用会串台：桌面 Chrome 的 native host 和 CLI 模式的自启浏览器会连上同一个服主，
   * 命令落到哪个浏览器全看谁先连上——而且从返回值上看不出来操作错了对象。
   *
   * CLI 模式里换了 profile 的实例，默认 sock 也跟着 profile 错开（路径掺 profile 的
   * hash）。0.39.0 之前默认所有 CLI 实例共用一条 sock，于是「只设了
   * AGENT_IN_CHROME_PROFILE、忘了设 AGENT_IN_CHROME_SOCK」的第二个实例会静默降级成
   * 从会话——它的 PROFILE 根本没人读，所有命令都落到**第一个实例的浏览器**上，
   * 返回值看不出任何异样。并发起十几个实例（一实例一 profile）时这是必踩的坑，
   * 所以把隔离做成默认：同一个 profile 的会话照旧共用一条 sock（主从共用一个浏览器），
   * 不同 profile 天然各一条。显式给 AGENT_IN_CHROME_SOCK 仍然最优先。
   * hash 而不是把 profile 路径拼进 sock 路径：unix socket 路径有 104 字节的硬上限。
   * （这一段的落点是下面 defaultSockName()，CDP_LAUNCH 本身来自 browser-launch.mjs。）
   */

  /*
   * Windows 的 CLI/headless 模式（现已支持）。
   */
  /**
   *
   * 0.55.x 及以前这里有一道硬闸：`win32 + AGENT_IN_CHROME_LAUNCH=1` 当场拒绝启动。
   * 拦的理由是「起得来收不回」——进程管理的三个数据源（/bin/ps 找子进程、按 profile
   * 认领、SingletonLock 符号链接）在 Windows 上全部失效，2026-08-18 实测父进程退出后
   * 留下一堆 chrome.exe，还带着一个没有访问控制、任何本机进程都能接管的调试端口。
   * 「起得来但收不回」比「起不来」危险得多，所以进程管理补齐之前这条路必须关着。
   *
   * 现在三个数据源已在 browser-launch.mjs 里补齐（进程表走 PowerShell CIM、
   * 占用者从进程表认、子进程核对用 spawn 句柄），闸就没有理由再拦着文档公开的入口了。
   * Windows 特有的差异都在那边注释着：kill 是 TerminateProcess 一刀、没有进程组、
   * UA 版本号从安装目录读。
   */

  function defaultSockName() {
    if (!CDP_LAUNCH) return "bridge.sock";
    // 默认 profile 用不带 hash 的固定名字，其余按 profile 路径 hash 隔离
    if (CLI_PROFILE_DIR === CLI_DEFAULT_PROFILE_DIR) return "cli.sock";
    const h = crypto.createHash("sha1").update(CLI_PROFILE_DIR).digest("hex").slice(0, 8);
    return `cli-${h}.sock`;
  }
  const SOCK = readEnv("SOCK") || path.join(os.homedir(), ".stagefinch", defaultSockName());
  /**
   * 真正 bind/connect 的端点。macOS/Linux 上就是 SOCK 本身；Windows 上是由 SOCK
   * 派生的命名管道（\\.\pipe\stagefinch-<hash>）。SOCK 继续当「身份」用
   * （令牌目录、多 profile 隔离都看它），所有 net 调用一律走 ENDPOINT——
   * 两者的分工见 token.mjs 的 bridgeEndpoint 注释。
   */
  const ENDPOINT = bridgeEndpoint(SOCK);
  /** 端点是不是命名管道：管道不落盘，unlink/chmod/existsSync 那套文件操作全部不适用 */
  const ENDPOINT_IS_PIPE = ENDPOINT !== SOCK || process.platform === "win32";
  /**
   * 一次工具调用等浏览器多久。
   *
   * **必须校验**（2026-09-02）：原来是裸的 `Number(...)`，`Number("abc")` → NaN，
   * 而 `setTimeout(fn, NaN)` 等价于 0ms——每一次调用都在发出去的那一刻就超时，
   * 报出来的还是「浏览器 NaNms 未响应，多半是 Chrome 卡住了」，把人往浏览器上引，
   * 而真正的原因在一个环境变量的拼写上。0 和负数同理（0ms 立刻超时）。
   * 值不可用时退回默认并在 stderr 上说一句：不说的话这条闸等于没有。
   */
  const CALL_TIMEOUT_MS = (() => {
    const raw = readEnv("TIMEOUT_MS");
    if (raw === undefined || raw === "") return 60_000;
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) return n;
    console.error(
      `[stagefinch] STAGEFINCH_TIMEOUT_MS=${JSON.stringify(raw)} 不是正数，已忽略，用默认 60000ms。`
    );
    return 60_000;
  })();
  /*
   * 本**会话**的身份。扩展据此把目标标签页、标签组按会话隔离——
   * 否则两个 agent 会话会互相抢标签页。
   */
  /**
   *
   * 绑的是**父进程（= MCP 客户端）**而不是本进程：客户端会按需拉起、闲置回收
   * MCP server，绑自己的 pid 会让身份在一次对话中途反复变，已接管的标签页
   * 当场变成「别人的」。推导与那段事故记录见 session-id.mjs。
   *
   * 注意它已经不是发给扩展的 sid 本身了，只是 sid 的前缀 / 回落值：真正发出去的那个
   * 由 sidFor() 按**调用方**派生，见那里的长注释。
   */
  /**
   * 本机取证的那几段身份。在启动时先采证，避免父进程随后退出丢失进程链；
   * session-*.json 认领文件延迟到首次真正用到 sid（tools/call 等）时才落盘，
   * 让仅做 initialize + tools/list 的探测进程零落盘。
   */
  const LOCAL_ID_AT_START = (() => {
    try {
      return probeLocal({ snap: procSource() });
    } catch {
      return null;
    }
  })();
  let _sessionId = null;
  function getSessionId() {
    if (_sessionId === null) {
      _sessionId = deriveSessionId({
        identity: LOCAL_ID_AT_START,
        anchor: Number.isInteger(LOCAL_ID_AT_START?.clientPid) ? () => ({ pid: LOCAL_ID_AT_START.clientPid, hops: 0 }) : null,
      });
    }
    return _sessionId;
  }
  // 认领文件是每个客户端一份，机器用久了会积。启动时顺手清掉主人早已不在的那些
  // （自带兜底，失败只返回 0，不影响启动）
  pruneClaims();
  // 同理，CLI 模式的桥接 socket 名里掺着 profile 的 hash（一个 profile 一个名字），
  // 被 SIGKILL / 崩掉的进程留下的那些文件谁也不会来收——实测一台开发机上攒了 42 个，
  // 活的只有 2 个。不阻塞启动（要挨个探活），失败也不影响任何事。
  // 自己这条 SOCK 一定要摘出去：它可能正是待会儿要 bind 的那个路径。
  pruneDeadSocks({ dir: dataDirFor(SOCK), keep: [SOCK] }).catch(() => {});
  /**
   * 开发这个扩展本身时才打开（AGENT_IN_CHROME_DEV=1）。
   *
   * 它控制的是「哪些工具进 tools/list」。每多注册一个工具，它的 description 就多占
   * 一份每个 agent 的系统提示预算，还多给模型一个选错的机会——所以只对开发者有用的
   * 工具不该出现在正常浏览任务的工具表里。见下面的 DEV_TOOLS。
   */
  /**
   * CLI / headless 模式：本进程自己起一个浏览器，用直连 CDP 驱动，不需要扩展。
   *
   * 为什么要显式开关而不是「桌面 Chrome 连不上就自动起一个」：自动起会在用户只是
   * 临时关了 Chrome 的时候悄悄开出第二个浏览器——那是惊喜，不是功能。
   * 详见 mcp/cdp/browser-launch.mjs 和 mcp/cdp/bridge.mjs 的文件头。
   */
  const CDP_MODE = CDP_LAUNCH;
  let cdp = null; // CDP 模式下的桥接句柄
  let cdpStarting = false;
  let cdpError = null; // 起桥接时的失败原因，要能原样报给模型
  let cdpRecovering = false; // 浏览器退出后正在本进程内重新拉起（见 recoverCdp）

  /**
   * 桥接的确定性记账，挂在 browser_status 上给 e2e 读（见那里的注释）。
   *
   * 三个条件缺一不可，缺了就当没有这回事、一个字段都不加：**开发模式**（对正常浏览
   * 任务零价值，不占模型的预算）、**CLI 模式**（桌面模式的工具层跑在 Chrome 里，
   * 没有这个计数器）、**本进程是 socket 的主**（工具层和计数器都在主那一侧，从会话的
   * post 是在自己进程里跑的，问不到）。所以 e2e 要用主那个客户端来读它。
   */
  function bridgeCounters() {
    if (!devMode || !CDP_MODE) return {};
    try {
      const c = cdp?.stats?.()?.counters;
      return c ? { bridge: { counters: { ...c } } } : {};
    } catch {
      return {};
    }
  }

  /**
   * 让位协议里报给对面、以及拿来比较的版本号。
   *
   * 正常就是 version。`AGENT_IN_CHROME_FAKE_VERSION` **只给 scripts/test-protocol.mjs 用**：
   * 那一节要在同一份代码上造出「新从连老主」的现场，否则只能往仓库里塞两份 server.mjs 拷贝。
   * 它只改这一处——peer hello 里报的版本、以及让位判据的比较基准。serverInfo.version、
   * 更新提示、扩展版本不一致提示读的都还是 version，对外行为一个字都不变。
   */
  const BRIDGE_VERSION = readEnv("FAKE_VERSION") || version;
  // 桌面多配置文件客户端固定环境变量（与 CLI 模式的 STAGEFINCH_PROFILE 严格分离）
  const ENV_CHROME_PROFILE = (() => {
    const raw = readEnv("CHROME_PROFILE");
    return typeof raw === "string" && raw.trim() ? raw.trim() : null;
  })();

  const COMPOSITE_TAB_RE = /^([a-z][a-z0-9_-]{1,31}):(\d+)$/;
  const RECENT_DISCONNECT_MS = 30_000;
  const HOST_PING_TIMEOUT_MS = 300;
  const CLUSTER_PUSH_DEBOUNCE_MS = 100;
  const PROVISIONAL_SETTLE_MS = 150;
  const CONFIG_PATH = path.join(dataDirFor(SOCK), "config.json");

  let role = null; // "owner" | "peer"
  // 多 Chrome 配置文件并发注册表：key -> HostEntry
  // key 为合法 profileId（如 p_3f8a1c02）、"legacy"（旧扩展无 profileId）、或临时非驱逐键 "anon:<connId>"
  const hosts = new Map();
  const hostByConn = new Map(); // conn -> HostEntry
  let hostConnSeq = 0;
  const recentlyDisconnected = new Map(); // profileId -> { at, label }
  const hostWaiters = new Set(); // () => void，host 上下线/晋升时立即唤醒等待中的调用
  const hostPings = new Map(); // pingId -> { conn, resolve, timer }
  let hostPingSeq = 0;
  const hostFocusReqs = new Map(); // focusId -> { requesterConn, reqId, targetConn, timer }
  let hostFocusSeq = 0;

  // 会话级路由状态（Owner 权威 + 本进程副本以便主切换后保活）
  const sessionBindings = new Map(); // Owner：sid -> profileId
  const localSessionBindings = new Map(); // 本进程（含 peer）：sid -> profileId
  const sessionProfiles = new Map(); // Owner：sid -> Set<profileId>（发过调用的配置文件，用于精准路由 session-end / agent-update）
  const ownedNumericTabs = new Map(); // Owner：sid -> Map<numTabId, Set<profileId>>（单→多热插拔兼容）
  let latestClusterState = null; // Peer 缓存的最新 cluster-state 视图

  const peers = new Set(); // 主：其他会话的连接
  let upstream = null; // 从：到主的连接
  let ownsSocket = false; // 只有真 bind 成功的才有资格删 socket 文件

  const pending = new Map(); // 本进程发出的调用 id -> {resolve,reject,timer,onPage,onProfile,hostConn,profileId,sid,isStatus}
  const forwarded = new Map(); // 主：代发的调用 innerId -> {conn, origId, timer, hostConn, profileId, sid, isStatus, qualify, usedComposite}
  /**
   * 代发条目的寿命。
   *
   * 扩展不回包（service worker 被回收、页面把渲染进程卡死）时，这条记录没有任何人来清：
   * 从会话那边按自己的超时报完错就走了，主这边的条目**永远**留着。它有两个代价：
   * 一是每次结果路由和连接断开都要 `[...forwarded]` 拷一份全表（O(n)），二是那条已经
   * 作废的 id 一旦被扩展迟到的回包命中，还会往（可能已经换了任务的）从会话补送一帧。
   * 比从会话自己的超时多 5s，让正常的回包先走 result 那条路。
   */
  const FORWARD_TTL_MS = (() => {
    const t = Number(readEnv("TEST_FORWARD_TTL_MS", process.env, { aliases: ["AIC_TEST_FORWARD_TTL_MS"] }));
    if (Number.isFinite(t) && t >= 200) return Math.min(maxForwardTtlMs, Math.round(t));
    return CALL_TIMEOUT_MS + 5000;
  })();
  function trackForwarded(inner, entry, ttlMs = FORWARD_TTL_MS) {
    const raw = Number(ttlMs);
    const effectiveTtl = Number.isFinite(raw)
      ? Math.min(maxForwardTtlMs, Math.max(FORWARD_TTL_MS, raw))
      : FORWARD_TTL_MS;
    const timer = setTimeout(() => forwarded.delete(inner), effectiveTtl);
    timer.unref?.();
    forwarded.set(inner, { ...entry, timer });
  }
  /** 取出并清掉一条代发记录（连它的定时器一起） */
  function dropForwarded(inner) {
    const f = forwarded.get(inner);
    if (!f) return null;
    clearTimeout(f.timer);
    forwarded.delete(inner);
    return f;
  }
  let seq = 0;

  /**
   * 本条 socket 的准入令牌。
   *
   * 令牌跟着 socket 所在目录走（不是跟着进程的 cwd 或 HOME），这样桌面那条和 CLI 那条
   * 共用同一份，测试指到临时目录时也自成一套。整个进程只算一次：每来一条连接就读一次盘
   * 既慢，也会在令牌被换掉时让「已连上的」和「刚连上的」对不上号。
   */
  let tokenCache = null;
  function authToken() {
    if (tokenCache === null) tokenCache = getToken(dataDirFor(SOCK));
    return tokenCache;
  }

  function sendLine(conn, obj) {
    if (!conn || conn.destroyed) return false;
    try {
      conn.write(JSON.stringify(obj) + "\n");
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 还没验令牌的连接，一行最多攒这么多字节。
   *
   * 认证之后的行必须不设上限：截图的 base64、read_page 的整棵树都从这条 socket 走，
   * 单行几十 MB 是正常的。但**认证之前**只可能是一行 hello（几百字节），
   * 一个不发换行符的连接却能让 buf 一直涨到把内存吃光——本机进程才连得上，
   * 算不上攻击面，但这是一条无声的自毁路径，堵住它不花什么代价。
   */
  const UNAUTHED_LINE_MAX = 64 * 1024;

  /**
   * 握手（出题 → 作答 → 反向证明）最多允许挂多久。
   *
   * 以前**一个超时都没有**，于是三种姿势都能让一条未认证连接永久占着 fd（都实测过）：
   *   ① 连上什么都不发 —— readLines 的 data 事件压根不触发；
   *   ② 只发 "\n" —— readLines 里 `if (!line) continue` 跳过，onMsg 永不触发；
   *   ③ 发 `null\n` —— JSON.parse("null") 是合法的 null，`msg.type` 抛 TypeError，
   *      被那个 catch{} 吞掉，rejecting 永远置不上。
   * unix socket 上目录 0700 让外人够不着这三条，命名管道上人人够得着。
   * 10s 对本机握手是天量（正常一个来回是毫秒级），只用来收尸。
   */
  const HANDSHAKE_TIMEOUT_MS = 10_000;

  /**
   * 桥接同时挂着的连接数上限。
   *
   * `net.createServer` 从来没设过 maxConnections，配合上面那三条就是「未认证连接可以
   * 无限堆」。Node 在超限时直接把新连接 destroy 掉，轮不到 onIncoming——这一道在
   * 我们的代码之前生效，是最省事的兜底。
   * 64 是按用途给的：这条桥上跑的是 1 个 host + 每个 agent 会话 1 条从连接，
   * e2e:concurrency 最多也就同时起十几个进程。
   */
  const MAX_BRIDGE_CONNS = 64;

  /**
   * 还认不认「第一行直接带明文令牌」这种老握手。
   *
   * · **主这一侧永远认**（两个平台都认）。拿得出令牌的人本来就已经赢了，认它不额外
   *   送出任何东西；而不认它会在混版本共存时（新 server + 旧 host / 旧从会话）
   *   把整条桥接打断，那是纯粹的自伤。
   * · **拨号那一侧只在 unix socket 上认**。真正要修的是「令牌明文过线」：unix socket
   *   在 0700 目录里，别人建不出那个路径，明文过线不额外送出任何东西；命名管道的
   *   名字可被任何本机进程抢先建出来（见 token.mjs 的 bridgeEndpoint），发过去就是白送。
   */
  const LEGACY_TOKEN_HELLO_OK = !ENDPOINT_IS_PIPE;

  /**
   * 拨号方等「主出题」等多久，超了就退回老握手（只在 unix socket 上会走到）。
   *
   * 存在的唯一理由是混版本：旧版本的主不会出题，新版本的从/host 要是死等就永远连不上。
   * 800ms 远大于本机一个来回，又远小于 e2e 里那些 5s 的 waitFor。
   */
  const LEGACY_HELLO_WAIT_MS = 800;

  /**
   * socket 上是换行分隔的 JSON，两个方向都要按行切。
   * @param limited 返回 true 表示「这条连接还没验过令牌」，此时单行有上限
   */
  function readLines(conn, onMsg, limited = () => false) {
    // 攒的是**块**，不是一个越滚越长的字符串。
    //
    // 以前每来一段就 `buf += chunk`，再对整个 buf 做 indexOf("\n") 和 slice——一帧 30MB
    // 分成 64KB 的块喂进来时，这三样都是 O(总长)×块数，实测约 1500ms 全花在拷贝和
    // 重复扫描上（改成块数组后约 1ms，见 P5 的微基准）。这条路上真有这么大的帧：
    // browser_eval 一次取回 16MB 是实测过的常规用法。
    // 新到的那一块里才可能有新的换行，所以只扫它；凑成一行时才 join 一次。
    let parts = [];
    let size = 0; // parts 里的字符总数（未认证连接的单行上限按它算）
    conn.setEncoding("utf8");
    conn.on("data", (chunk) => {
      let start = 0; // 本块里已经处理到哪了。用游标而不是反复 slice 掉块头
      for (;;) {
        const i = chunk.indexOf("\n", start);
        if (i < 0) break;
        const head = chunk.slice(start, i);
        start = i + 1;
        const line = (parts.length ? parts.join("") + head : head).trim();
        parts = [];
        size = 0;
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue; // 对面写了非 JSON。未认证的那条由握手超时收走，认证过的不该因为一行脏数据被断
        }
        // 帧一律是对象。`null` / 数字 / 数组都是合法 JSON，而下游第一件事就是读 `msg.type`
        // ——`null\n` 会在那里抛 TypeError，以前被下面那个 catch{} 吞掉，连接就永远停在
        // 「既没认证也没被拒」的状态挂着（实测挂得住）。挡在进 handler 之前。
        if (!msg || typeof msg !== "object" || Array.isArray(msg)) continue;
        try {
          onMsg(msg);
        } catch (e) {
          // 这里以前是空的 catch{}：handler 里任何异常都被咽掉，真 bug 的表现只是
          // 「那条命令石沉大海」，日志里一个字都没有，从现象反推不到这一行。
          // stdout 是 JSON-RPC 通道，日志一律走 stderr。
          logErr(`桥接帧处理出错（type=${msg.type ?? "无"}）：${e?.stack || e?.message || e}`);
        }
      }
      if (start < chunk.length) {
        const tail = start ? chunk.slice(start) : chunk;
        parts.push(tail);
        size += tail.length;
      }
      // 还没验过令牌的连接不许拿不带换行的字节流一直堆到握手死线
      if (size > UNAUTHED_LINE_MAX && limited()) {
        parts = [];
        size = 0;
        try {
          conn.destroy();
        } catch {}
      }
    });
  }

  // --------------------------------------------------- 多 Chrome 配置文件核心路由与资格化

  let cachedCfgFp = null;
  let cachedGoodCfg = null;
  function currentChromeProfilesConfig() {
    let base = getConfig?.() || cachedGoodCfg || defaultConfig();
    try {
      const st = fs.statSync(CONFIG_PATH);
      const fp = `${st.ino}:${st.size}:${st.mtimeMs}`;
      if (fp !== cachedCfgFp) {
        cachedCfgFp = fp;
        const loaded = loadConfigSync(CONFIG_PATH);
        if (loaded.value !== null) {
          cachedGoodCfg = loaded.value;
          base = loaded.value;
        }
      } else if (cachedGoodCfg) {
        base = cachedGoodCfg;
      }
    } catch (e) {
      if (e?.code === "ENOENT") {
        cachedCfgFp = "absent";
        cachedGoodCfg = getConfig?.() || defaultConfig();
        base = cachedGoodCfg;
      }
    }
    const cp = base?.chromeProfiles && typeof base.chromeProfiles === "object" ? base.chromeProfiles : {};
    return {
      defaultId: typeof cp.defaultId === "string" && CHROME_PROFILE_ID_RE.test(cp.defaultId) ? cp.defaultId : null,
      shareHostHints: cp.shareHostHints !== false,
      profiles: cp.profiles && typeof cp.profiles === "object" ? cp.profiles : {},
    };
  }

  function wakeHostWaiters() {
    for (const fn of [...hostWaiters]) {
      try {
        fn();
      } catch {}
    }
  }

  function effectiveHostId(entry) {
    if (!entry) return null;
    if (entry.profileId) return entry.profileId;
    if (entry.legacy) return "legacy";
    return entry.key;
  }

  function sanitizeOpenHosts(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const host = typeof item.host === "string" ? item.host.trim().toLowerCase() : "";
      const count = Number(item.count);
      if (!host || /[\s/?#@]/.test(host) || host.length > 128) continue;
      if (!Number.isFinite(count) || count <= 0) continue;
      out.push({ host, count: Math.trunc(count) });
      if (out.length >= 6) break;
    }
    return out;
  }

  function mergeHostMeta(entry, meta) {
    if (!entry || !meta || typeof meta !== "object") return;
    const m = entry.meta;
    if (typeof meta.browser === "string") m.browser = meta.browser.trim().slice(0, 48);
    if (typeof meta.label === "string") m.label = meta.label.trim().slice(0, 40);
    if (typeof meta.note === "string") m.note = meta.note.trim().slice(0, 120);
    if (Number.isFinite(Number(meta.openTabCount))) m.openTabCount = Math.max(0, Math.trunc(Number(meta.openTabCount)));
    if (Number.isFinite(Number(meta.activeSessions))) m.activeSessions = Math.max(0, Math.trunc(Number(meta.activeSessions)));
    const heldRaw = meta.heldTabCount ?? meta.heldTabs;
    if (heldRaw !== undefined && heldRaw !== null && heldRaw !== "" && Number.isFinite(Number(heldRaw))) {
      m.heldTabCount = Math.max(0, Math.trunc(Number(heldRaw)));
      m.heldTabs = m.heldTabCount;
    }
    if (Number.isFinite(Number(meta.cookieAsks))) m.cookieAsks = Math.max(0, Math.trunc(Number(meta.cookieAsks)));
    if (Array.isArray(meta.openHosts)) m.openHosts = sanitizeOpenHosts(meta.openHosts);
  }

  function effectiveLabel(entry, cpCfg) {
    const pid = effectiveHostId(entry);
    const cfgEntry = pid ? cpCfg.profiles[pid] : null;
    if (cfgEntry && typeof cfgEntry.label === "string") return cfgEntry.label;
    return entry?.meta?.label || "";
  }

  function effectiveNote(entry, cpCfg) {
    const pid = effectiveHostId(entry);
    const cfgEntry = pid ? cpCfg.profiles[pid] : null;
    if (cfgEntry && typeof cfgEntry.note === "string") return cfgEntry.note;
    return entry?.meta?.note || "";
  }

  function formatBootedAt(at) {
    if (typeof at !== "number" || !Number.isFinite(at)) return null;
    const mins = Math.max(0, Math.round((Date.now() - at) / 60000));
    return isZh()
      ? `${new Date(at).toLocaleString()}（${mins} 分钟前加载）`
      : `${new Date(at).toLocaleString()} (loaded ${mins}m ago)`;
  }

  /** 所有已就绪可路由的在线 host（剔除已断开与正在冲突探测中的连接） */
  function activeHosts({ includeProvisional = false } = {}) {
    const out = [];
    for (const h of hosts.values()) {
      if (!h.conn || h.conn.destroyed || h.conflictChecking) continue;
      if (h.provisional && !includeProvisional) continue;
      out.push(h);
    }
    const cpCfg = currentChromeProfilesConfig();
    out.sort((a, b) => {
      const aDef = cpCfg.defaultId && effectiveHostId(a) === cpCfg.defaultId ? 0 : 1;
      const bDef = cpCfg.defaultId && effectiveHostId(b) === cpCfg.defaultId ? 0 : 1;
      if (aDef !== bDef) return aDef - bDef;
      return a.connectedAt - b.connectedAt;
    });
    return out;
  }

  function hasOnlyProvisionalHosts() {
    if (hosts.size === 0) return false;
    let prov = 0;
    for (const h of hosts.values()) {
      if (!h.conn || h.conn.destroyed) continue;
      if (!h.provisional && !h.conflictChecking) return false;
      prov++;
    }
    return prov > 0;
  }

  function buildClusterState() {
    const cpCfg = currentChromeProfilesConfig();
    const list = activeHosts();
    const defaultProfileId = cpCfg.defaultId;
    const defaultOnline = !!(defaultProfileId && list.some((h) => effectiveHostId(h) === defaultProfileId));
    const offlineDefault =
      defaultProfileId && !defaultOnline
        ? {
            profileId: defaultProfileId,
            label: cpCfg.profiles[defaultProfileId]?.label || "",
            note: cpCfg.profiles[defaultProfileId]?.note || "",
          }
        : null;
    return {
      type: "cluster-state",
      ownerPid: process.pid,
      ownerVersion: version,
      defaultProfileId,
      defaultOnline,
      offlineDefault,
      shareHostHints: cpCfg.shareHostHints,
      profiles: list.map((h) => {
        const pid = effectiveHostId(h);
        return {
          profileId: pid,
          label: effectiveLabel(h, cpCfg),
          note: effectiveNote(h, cpCfg),
          isDefault: defaultProfileId === pid,
          legacy: !!h.legacy,
          browser: h.meta.browser || "",
          version: h.version || null,
          bootedAt: h.bootedAt || null,
          connectedAt: h.connectedAt,
          openTabCount: h.meta.openTabCount ?? 0,
          activeSessions: h.meta.activeSessions ?? 0,
          heldTabCount: h.meta.heldTabCount ?? h.meta.heldTabs ?? 0,
          heldTabs: h.meta.heldTabCount ?? h.meta.heldTabs ?? 0,
          cookieAsks: h.meta.cookieAsks ?? 0,
          ...(h.meta.openHosts?.length ? { openHosts: h.meta.openHosts } : {}),
        };
      }),
    };
  }

  let clusterBroadcastTimer = null;
  function broadcastClusterStateNow() {
    if (clusterBroadcastTimer) {
      clearTimeout(clusterBroadcastTimer);
      clusterBroadcastTimer = null;
    }
    if (role !== "owner" || CDP_MODE) return;
    const snap = buildClusterState();
    for (const h of hostByConn.values()) {
      if (h.conn && !h.conn.destroyed && !h.conflictChecking) sendLine(h.conn, snap);
    }
    for (const c of peers) sendLine(c, snap);
  }
  function scheduleClusterBroadcast() {
    if (role !== "owner" || CDP_MODE) return;
    if (clusterBroadcastTimer) return;
    clusterBroadcastTimer = setTimeout(broadcastClusterStateNow, CLUSTER_PUSH_DEBOUNCE_MS);
    clusterBroadcastTimer.unref?.();
  }

  function parseTabRef(raw) {
    if (raw === undefined || raw === null) return null;
    if (typeof raw === "number") {
      if (Number.isInteger(raw) && raw >= 0) return { profileId: null, rawTabId: raw, composite: false };
      return null;
    }
    if (typeof raw === "string") {
      const s = raw.trim();
      if (!s) return null;
      if (/^\d+$/.test(s)) return { profileId: null, rawTabId: Number(s), composite: false };
      const m = COMPOSITE_TAB_RE.exec(s);
      if (m) return { profileId: m[1], rawTabId: Number(m[2]), composite: true };
    }
    return null;
  }

  function qualifyTabId(pid, num) {
    return typeof num === "number" && Number.isInteger(num) ? `${pid}:${num}` : num;
  }

  function qualifyResultData(data, pid, origRawTabId = null) {
    if (!data || typeof data !== "object" || Array.isArray(data)) return data;
    const q = (v) => qualifyTabId(pid, v);
    const qArr = (arr) => (Array.isArray(arr) ? arr.map(q) : arr);
    const qObjTab = (o) => (o && typeof o === "object" && typeof o.tabId === "number" ? { ...o, tabId: q(o.tabId) } : o);
    const out = { ...data };
    const topNumTab = typeof data.tabId === "number" ? data.tabId : origRawTabId;
    if (typeof out.tabId === "number") out.tabId = q(out.tabId);
    if (out.target && typeof out.target === "object") out.target = qObjTab(out.target);
    if (Array.isArray(out.tabs)) out.tabs = out.tabs.map(qObjTab);
    if (Array.isArray(out.openedTabs)) out.openedTabs = out.openedTabs.map(qObjTab);
    if (typeof out.closed === "number") out.closed = q(out.closed);
    else if (Array.isArray(out.closed)) out.closed = out.closed.map(qObjTab);
    if (Array.isArray(out.released)) out.released = out.released.map(qObjTab);
    if (Array.isArray(out.releasedTabs)) out.releasedTabs = out.releasedTabs.map(qObjTab);
    if (Array.isArray(out.attachedTabs)) out.attachedTabs = qArr(out.attachedTabs);
    if (Array.isArray(out.otherSessions)) {
      out.otherSessions = out.otherSessions.map((o) => {
        if (!o || typeof o !== "object") return o;
        return {
          ...o,
          ...(typeof o.tabId === "number" ? { tabId: q(o.tabId) } : {}),
          ...(Array.isArray(o.tabIds) ? { tabIds: qArr(o.tabIds) } : {}),
        };
      });
    }
    if (Array.isArray(out.tasks)) {
      out.tasks = out.tasks.map((t) => (t && typeof t === "object" && Array.isArray(t.tabIds) ? { ...t, tabIds: qArr(t.tabIds) } : t));
    }
    if (Array.isArray(out.kept)) {
      out.kept = out.kept.map((t) => (t && typeof t === "object" && Array.isArray(t.tabIds) ? { ...t, tabIds: qArr(t.tabIds) } : t));
    }
    if (out.snapshot && typeof out.snapshot === "object" && !Array.isArray(out.snapshot)) {
      out.snapshot = qualifyResultData(out.snapshot, pid);
    }
    if (typeof out.useTabId === "string" && typeof topNumTab === "number") {
      out.useTabId = out.useTabId.replace(`tabId: ${topNumTab}`, `tabId: "${q(topNumTab)}"`);
    }
    return out;
  }

  function recordOwnedNumericTabs(sid, pid, data, page) {
    if (!sid || !pid) return;
    const nums = new Set();
    const collect = (obj) => {
      if (!obj || typeof obj !== "object") return;
      if (typeof obj.tabId === "number" && Number.isInteger(obj.tabId)) nums.add(obj.tabId);
      if (obj.target && typeof obj.target.tabId === "number") nums.add(obj.target.tabId);
      if (Array.isArray(obj.tabs)) {
        for (const t of obj.tabs) {
          if (t && typeof t.tabId === "number" && (t.ownedByMe === true || t.isTarget === true || !("ownedByMe" in t))) {
            nums.add(t.tabId);
          }
        }
      }
      if (Array.isArray(obj.openedTabs)) {
        for (const t of obj.openedTabs) if (t && typeof t.tabId === "number") nums.add(t.tabId);
      }
      if (obj.snapshot && typeof obj.snapshot === "object") collect(obj.snapshot);
    };
    collect(data);
    if (page && typeof page.tabId === "number") nums.add(page.tabId);
    if (!nums.size) return;
    let m = ownedNumericTabs.get(sid);
    if (!m) {
      m = new Map();
      ownedNumericTabs.set(sid, m);
    }
    for (const n of nums) {
      let s = m.get(n);
      if (!s) {
        s = new Set();
        m.set(n, s);
      }
      s.add(pid);
    }
  }

  function noteSessionProfile(sid, pid) {
    if (!sid || !pid) return;
    let set = sessionProfiles.get(sid);
    if (!set) {
      set = new Set();
      sessionProfiles.set(sid, set);
    }
    set.add(pid);
  }

  function isRecentlyDisconnected(pid) {
    if (!pid) return false;
    const rec = recentlyDisconnected.get(pid);
    if (!rec) return false;
    if (Date.now() - rec.at <= RECENT_DISCONNECT_MS) return true;
    recentlyDisconnected.delete(pid);
    return false;
  }

  function formatCandidateLine(h, cpCfg, includeOpenHosts) {
    const pid = effectiveHostId(h);
    const lbl = effectiveLabel(h, cpCfg);
    const note = effectiveNote(h, cpCfg);
    const isDef = cpCfg.defaultId === pid;
    const zh = isZh();
    const parts = [`${lbl || (zh ? "未命名" : "Unnamed")} (${pid})`];
    if (isDef) parts.push(zh ? "[默认]" : "[default]");
    if (h.meta.browser) parts.push(h.meta.browser);
    if (note) parts.push(zh ? `备注: ${note}` : `note: ${note}`);
    parts.push(
      zh
        ? `${h.meta.openTabCount ?? 0} 页 / ${h.meta.activeSessions ?? 0} 任务`
        : `${h.meta.openTabCount ?? 0} tabs / ${h.meta.activeSessions ?? 0} tasks`
    );
    if (includeOpenHosts && h.meta.openHosts?.length) {
      parts.push(
        `${zh ? "已开域名" : "open hosts"}: ${h.meta.openHosts.map((x) => `${x.host}(${x.count})`).join(", ")}`
      );
    }
    return `  - ${parts.join(" · ")}`;
  }

  function formatOnlineList(online, cpCfg) {
    if (!online.length) return isZh() ? "（当前无在线配置文件）" : "(no online profiles)";
    const includeOpenHosts = online.length >= 2 && cpCfg.shareHostHints !== false;
    return online.map((h) => formatCandidateLine(h, cpCfg, includeOpenHosts)).join("\n");
  }

  function lookupConfigLabelToId(spec, cpCfg) {
    const lower = String(spec || "").trim().toLowerCase();
    if (!lower) return null;
    const hits = [];
    for (const [pid, entry] of Object.entries(cpCfg.profiles || {})) {
      if (typeof entry?.label === "string" && entry.label.trim().toLowerCase() === lower) hits.push(pid);
    }
    return hits.length === 1 ? hits[0] : null;
  }

  function resolveProfileSpecifier(spec, online, cpCfg) {
    const s = String(spec || "").trim();
    if (!s) return { ok: false, code: "PROFILE_OFFLINE", wantId: s, reason: isZh() ? "空配置文件标识" : "empty profile specifier" };
    const byId = online.find((h) => effectiveHostId(h) === s);
    if (byId) return { ok: true, host: byId };
    const lower = s.toLowerCase();
    const byLabel = online.filter((h) => effectiveLabel(h, cpCfg).trim().toLowerCase() === lower);
    if (byLabel.length === 1) return { ok: true, host: byLabel[0] };
    if (byLabel.length > 1) {
      const zh = isZh();
      const list = byLabel.map((h) => `${effectiveLabel(h, cpCfg)} (${effectiveHostId(h)})`).join(zh ? "、" : ", ");
      return {
        ok: false,
        code: "PROFILE_AMBIGUOUS",
        message: zh
          ? `PROFILE_AMBIGUOUS: 配置文件名称「${s}」对应了 ${byLabel.length} 个在线配置文件（${list}），什么都没做。` +
              `请改传具体的 profileId。\n当前在线配置文件：\n${formatOnlineList(online, cpCfg)}`
          : `PROFILE_AMBIGUOUS: profile label "${s}" matches ${byLabel.length} online profiles (${list}); nothing was executed. ` +
              `Pass an explicit profileId instead.\nOnline profiles:\n${formatOnlineList(online, cpCfg)}`,
      };
    }
    const cfgId = lookupConfigLabelToId(s, cpCfg) || s;
    return { ok: false, code: "PROFILE_OFFLINE", wantId: cfgId, wantRaw: s };
  }

  /**
   * 权威确定性路由判定（仅在 Owner 侧执行，严格遵循 Law-0：零语义/关键词猜测）。
   */
  function resolveRoute({ tool, args, sid, envProfile, boundProfile, allowProvisionalFallback = false }) {
    const cpCfg = currentChromeProfilesConfig();
    const online = activeHosts({ includeProvisional: allowProvisionalFallback });
    const rawTabArg = args?.tabId;
    const hasTabArg = rawTabArg !== undefined && rawTabArg !== null && String(rawTabArg).trim() !== "";
    const parsedTab = hasTabArg ? parseTabRef(rawTabArg) : null;
    if (hasTabArg && !parsedTab) {
      return {
        action: "error",
        code: "INVALID_TAB_ID",
        message: isZh()
          ? `参数 tabId 无效（收到 ${JSON.stringify(rawTabArg)}），应为数字或 <profileId>:<tabId>。`
          : `Invalid tabId (${JSON.stringify(rawTabArg)}): expected a number or <profileId>:<tabId>.`,
      };
    }

    const explicitProfile = typeof args?.profile === "string" && args.profile.trim() ? args.profile.trim() : null;
    const effEnvProfile = typeof envProfile === "string" && envProfile.trim() ? envProfile.trim() : null;
    const effBoundProfile = (sid ? sessionBindings.get(sid) : null) || boundProfile || null;

    if (online.length === 0) {
      const wantId = parsedTab?.composite ? parsedTab.profileId : explicitProfile || effEnvProfile || effBoundProfile || cpCfg.defaultId || null;
      return { action: "wait", wantId, reason: hasOnlyProvisionalHosts() ? "provisional" : "no-hosts" };
    }

    const offlineFail = (wantId, wantRaw, prefix) => {
      const zh = isZh();
      const label = cpCfg.profiles[wantId]?.label || recentlyDisconnected.get(wantId)?.label || "";
      const display = label && label !== wantId ? (zh ? `「${label}」(${wantId})` : `"${label}" (${wantId})`) : String(wantRaw || wantId);
      return {
        action: "error",
        code: prefix,
        message: zh
          ? `${prefix}: 目标 Chrome 配置文件 ${display} 当前不在线，已拒绝执行（绝不静默切换到其他账号/配置文件）。\n` +
              `当前在线配置文件：\n${formatOnlineList(online, cpCfg)}\n` +
              `请向用户确认：重新打开该配置文件，或显式指定 profile 参数切换到其他在线配置文件。`
          : `${prefix}: target Chrome profile ${display} is currently offline; execution refused (never silently switching to another account/profile).\n` +
              `Online profiles:\n${formatOnlineList(online, cpCfg)}\n` +
              `Ask the user whether to reopen that profile or explicitly pass the \`profile\` parameter for another online profile.`,
      };
    };

    // 1. 复合 tabId（如 p_a1b2c3d4:42）：自路由最高优先级
    if (parsedTab?.composite) {
      const tabPid = parsedTab.profileId;
      if (explicitProfile) {
        const exp = resolveProfileSpecifier(explicitProfile, online, cpCfg);
        const expId = exp.ok ? effectiveHostId(exp.host) : exp.wantId || explicitProfile;
        if (expId !== tabPid) {
          return {
            action: "error",
            code: "PROFILE_CONFLICT",
            message: isZh()
              ? `PROFILE_CONFLICT: tabId "${rawTabArg}" 属于配置文件 ${tabPid}，与显式参数 profile="${explicitProfile}" 冲突，什么都没做。`
              : `PROFILE_CONFLICT: tabId "${rawTabArg}" belongs to profile ${tabPid}, conflicting with explicit profile="${explicitProfile}"; nothing was executed.`,
          };
        }
      }
      const hit = online.find((h) => effectiveHostId(h) === tabPid);
      if (hit) {
        return { action: "dispatch", host: hit, rawTabId: parsedTab.rawTabId, bindOnSuccess: !effBoundProfile, usedComposite: true };
      }
      if (isRecentlyDisconnected(tabPid)) return { action: "wait", wantId: tabPid, reason: "recent-disconnect" };
      return offlineFail(tabPid, tabPid, "PROFILE_OFFLINE");
    }

    // 2. 显式 args.profile
    if (explicitProfile) {
      const r = resolveProfileSpecifier(explicitProfile, online, cpCfg);
      if (r.ok) {
        return {
          action: "dispatch",
          host: r.host,
          rawTabId: parsedTab ? parsedTab.rawTabId : null,
          bindOnSuccess: tool !== "status",
          usedComposite: false,
        };
      }
      if (r.code === "PROFILE_AMBIGUOUS") return { action: "error", code: r.code, message: r.message };
      if (isRecentlyDisconnected(r.wantId)) return { action: "wait", wantId: r.wantId, reason: "recent-disconnect" };
      return offlineFail(r.wantId, r.wantRaw, "PROFILE_OFFLINE");
    }

    // 3. 调用方环境变量 STAGEFINCH_CHROME_PROFILE
    if (effEnvProfile) {
      const r = resolveProfileSpecifier(effEnvProfile, online, cpCfg);
      if (r.ok) {
        return {
          action: "dispatch",
          host: r.host,
          rawTabId: parsedTab ? parsedTab.rawTabId : null,
          bindOnSuccess: tool !== "status",
          usedComposite: false,
        };
      }
      if (r.code === "PROFILE_AMBIGUOUS") return { action: "error", code: r.code, message: r.message };
      if (isRecentlyDisconnected(r.wantId)) return { action: "wait", wantId: r.wantId, reason: "recent-disconnect" };
      return offlineFail(r.wantId, r.wantRaw, "PROFILE_OFFLINE");
    }

    // 特殊发现口：browser_status 未显式指定 profile 时，永不因多配置文件或默认离线失败关闭
    if (tool === "status") {
      const defaultOffline = !!(cpCfg.defaultId && !online.some((h) => effectiveHostId(h) === cpCfg.defaultId));
      const boundOffline = !!(effBoundProfile && !online.some((h) => effectiveHostId(h) === effBoundProfile));
      if (online.length === 1 && !defaultOffline && !boundOffline) {
        return { action: "dispatch", host: online[0], rawTabId: null, bindOnSuccess: false, usedComposite: false };
      }
      return { action: "status-aggregate", hosts: online, cpCfg, boundProfile: effBoundProfile };
    }

    // 4. 历史持有数字 tabId（单→多热插拔兼容）
    if (parsedTab && !parsedTab.composite && sid) {
      const ownedSet = ownedNumericTabs.get(sid)?.get(parsedTab.rawTabId);
      if (ownedSet && ownedSet.size === 1) {
        const [pid] = ownedSet;
        const hit = online.find((h) => effectiveHostId(h) === pid);
        if (hit) {
          return { action: "dispatch", host: hit, rawTabId: parsedTab.rawTabId, bindOnSuccess: false, usedComposite: false };
        }
        if (isRecentlyDisconnected(pid)) return { action: "wait", wantId: pid, reason: "recent-disconnect" };
        return offlineFail(pid, pid, "PROFILE_OFFLINE");
      }
      if (ownedSet && ownedSet.size > 1) {
        const opts = [...ownedSet].map((pid) => `${pid}:${parsedTab.rawTabId}`).join(" / ");
        return {
          action: "error",
          code: "PROFILE_AMBIGUOUS",
          message: isZh()
            ? `PROFILE_AMBIGUOUS: 数字 tabId ${parsedTab.rawTabId} 同时存在于多个配置文件中，请改传复合 tabId（${opts}），什么都没做。`
            : `PROFILE_AMBIGUOUS: numeric tabId ${parsedTab.rawTabId} exists in multiple profiles; pass a qualified tabId (${opts}) instead; nothing was executed.`,
        };
      }
    }

    // 5. 会话粘性绑定（含主切换后由 peer 带回的 boundProfile）
    if (effBoundProfile) {
      const hit = online.find((h) => effectiveHostId(h) === effBoundProfile);
      if (hit) {
        return { action: "dispatch", host: hit, rawTabId: parsedTab ? parsedTab.rawTabId : null, bindOnSuccess: false, usedComposite: false };
      }
      if (isRecentlyDisconnected(effBoundProfile)) return { action: "wait", wantId: effBoundProfile, reason: "recent-disconnect" };
      return offlineFail(effBoundProfile, effBoundProfile, "PROFILE_OFFLINE");
    }

    // 6. 全局默认配置文件（Approved 1A：默认离线时即使仅剩 1 个其他配置文件在线也严格失败关闭）
    if (cpCfg.defaultId) {
      const hit = online.find((h) => effectiveHostId(h) === cpCfg.defaultId);
      if (hit) {
        return { action: "dispatch", host: hit, rawTabId: parsedTab ? parsedTab.rawTabId : null, bindOnSuccess: true, usedComposite: false };
      }
      if (isRecentlyDisconnected(cpCfg.defaultId)) return { action: "wait", wantId: cpCfg.defaultId, reason: "recent-disconnect" };
      return offlineFail(cpCfg.defaultId, cpCfg.defaultId, "DEFAULT_PROFILE_OFFLINE");
    }

    // 7. 单配置文件零退化快路（仅在无默认冲突、无绑定冲突、仅 1 个在线配置文件时走）
    if (online.length === 1) {
      return { action: "dispatch", host: online[0], rawTabId: parsedTab ? parsedTab.rawTabId : null, bindOnSuccess: true, usedComposite: false };
    }

    // 8. 多配置文件未消歧 → 立即失败关闭（0 帧下发），列出客观候选清单
    return {
      action: "error",
      code: "PROFILE_AMBIGUOUS",
      message: isZh()
        ? `PROFILE_AMBIGUOUS: 当前有 ${online.length} 个 Chrome 配置文件同时在线，且未指定 profile 或默认配置文件，什么都没做（绝不猜测）。\n` +
            `当前在线配置文件：\n${formatOnlineList(online, cpCfg)}\n` +
            `请先根据用户明确意图或向用户确认目标配置文件，再在调用中传入 profile:"<profileId>"（或在扩展弹窗中设定默认配置文件）。`
        : `PROFILE_AMBIGUOUS: ${online.length} Chrome profiles are online with no profile specified and no default profile configured; nothing was executed (never guessing).\n` +
            `Online profiles:\n${formatOnlineList(online, cpCfg)}\n` +
            `Confirm the target profile with the user and pass profile:"<profileId>" (or set a default profile in the extension popup).`,
    };
  }

  /** native_host_missing 时跳过 4s 空等，只给短暂 250ms 窗口兼容本地测试/瞬时接入 */
  const FAST_NO_HOST_GRACE_MS = 250;

  /** 按需等待目标配置文件上线/晋升（非阻塞事件唤醒，绝不替错误/未知 profile 空等 4s） */
  async function waitForRoute(params, { noWait = false } = {}) {
    if (socketPathError) {
      const diag = diagnoseDesktopOffline();
      if (params.tool === "status" && !noWait) return { action: "status-offline", data: diag };
      return { action: "error", code: "SOCKET_PATH_TOO_LONG", message: diag.message };
    }
    let decision = resolveRoute(params);
    if (decision.action !== "wait") return decision;
    if (noWait) return { action: "error", code: "NOT_READY", message: notReadyMessage() };
    const preDiag = decision.reason === "no-hosts" ? diagnoseDesktopOffline() : null;
    const maxWait =
      decision.reason === "provisional"
        ? PROVISIONAL_SETTLE_MS
        : preDiag?.reason === "native_host_missing"
          ? FAST_NO_HOST_GRACE_MS
          : BRIDGE_GRACE_MS;
    const deadline = Date.now() + maxWait;
    return await new Promise((resolve) => {
      let finished = false;
      let timer = null;
      const done = (d) => {
        if (finished) return;
        finished = true;
        hostWaiters.delete(onWake);
        if (timer) clearTimeout(timer);
        resolve(d);
      };
      const checkNow = (timedOut = false) => {
        if (socketPathError) {
          const diag = diagnoseDesktopOffline();
          if (params.tool === "status") return done({ action: "status-offline", data: diag });
          return done({ action: "error", code: "SOCKET_PATH_TOO_LONG", message: diag.message });
        }
        const d = resolveRoute(params);
        if (d.action !== "wait") return done(d);
        if (timedOut || Date.now() >= deadline) {
          // 超过宽限：若是 bare mock 只发了 hello(role:"host") 未发 hello(role:"extension")，兜底认作可用
          if (hasOnlyProvisionalHosts()) {
            const fallback = resolveRoute({ ...params, allowProvisionalFallback: true });
            if (fallback.action !== "wait") return done(fallback);
          }
          if (d.wantId && activeHosts().length > 0) {
            const zh = isZh();
            const cpCfg = currentChromeProfilesConfig();
            const isDef = cpCfg.defaultId === d.wantId && !params.args?.profile && !params.envProfile && !params.boundProfile;
            const prefix = isDef ? "DEFAULT_PROFILE_OFFLINE" : "PROFILE_OFFLINE";
            const label = cpCfg.profiles[d.wantId]?.label || recentlyDisconnected.get(d.wantId)?.label || "";
            const display = label && label !== d.wantId ? (zh ? `「${label}」(${d.wantId})` : `"${label}" (${d.wantId})`) : d.wantId;
            return done({
              action: "error",
              code: prefix,
              message: zh
                ? `${prefix}: 目标 Chrome 配置文件 ${display} 当前不在线，已拒绝执行（绝不静默切换到其他账号/配置文件）。\n` +
                    `当前在线配置文件：\n${formatOnlineList(activeHosts(), cpCfg)}\n` +
                    `请向用户确认：重新打开该配置文件，或显式指定 profile 参数切换到其他在线配置文件。`
                : `${prefix}: target Chrome profile ${display} is currently offline; execution refused (never silently switching to another account/profile).\n` +
                    `Online profiles:\n${formatOnlineList(activeHosts(), cpCfg)}\n` +
                    `Ask the user whether to reopen that profile or explicitly pass the \`profile\` parameter for another online profile.`,
            });
          }
          const diag = preDiag && preDiag.reason === "native_host_missing" ? preDiag : diagnoseDesktopOffline();
          if (params.tool === "status") return done({ action: "status-offline", data: diag });
          return done({ action: "error", code: "NOT_READY", message: diag.message });
        }
      };
      const onWake = () => checkNow(false);
      hostWaiters.add(onWake);
      timer = setTimeout(() => checkNow(true), Math.max(20, maxWait));
      timer.unref?.();
      checkNow(false);
    });
  }

  function stripAndNormalizeOutgoingArgs(args, rawTabId) {
    const out = args && typeof args === "object" && !Array.isArray(args) ? { ...args } : {};
    delete out.profile;
    if (rawTabId !== null && rawTabId !== undefined) out.tabId = rawTabId;
    return out;
  }

  function decorateHostError(errMsg, host, cpCfg, multi) {
    const zh = isZh();
    const raw = String(errMsg || (zh ? "浏览器侧未知错误" : "Unknown browser error"));
    if (!multi || !host) return raw;
    const pid = effectiveHostId(host);
    const lbl = effectiveLabel(host, cpCfg);
    const tag = lbl ? `${lbl} (${pid})` : pid;
    if (raw.includes("凭据借出被拒") || raw.toLowerCase().includes("cookie export denied")) {
      return zh
        ? `[配置文件: ${tag}] ${raw}（请在「${lbl || pid}」对应的 Chrome 配置文件窗口中点击工具栏扩展图标 → 偏好 → 凭据借出）`
        : `[profile ${tag}] ${raw} (in the Chrome window for "${lbl || pid}", click the extension icon -> Preferences -> Cookie export)`;
    }
    if (raw.startsWith(`[配置文件:`) || raw.startsWith(`[profile `)) return raw;
    return `[profile ${tag}] ${raw}`;
  }

  function buildStatusProfileEntry(h, cpCfg, res, { includeOpenHosts, qualify }) {
    const pid = effectiveHostId(h);
    const heldRaw = Array.isArray(res?.tabs) ? res.tabs : [];
    const held = qualify ? heldRaw.map((t) => ({ ...t, tabId: qualifyTabId(pid, t.tabId), profileId: pid })) : heldRaw;
    const otherRaw = Array.isArray(res?.otherSessions) ? res.otherSessions : [];
    const otherSessions = qualify
      ? otherRaw.map((o) => ({
          ...o,
          ...(typeof o.tabId === "number" ? { tabId: qualifyTabId(pid, o.tabId) } : {}),
          ...(Array.isArray(o.tabIds) ? { tabIds: o.tabIds.map((id) => qualifyTabId(pid, id)) } : {}),
        }))
      : otherRaw;
    const liveOpenHosts = Array.isArray(res?.openHosts) ? sanitizeOpenHosts(res.openHosts) : h.meta.openHosts || [];
    const liveSessions =
      res && Array.isArray(res.otherSessions)
        ? (heldRaw.length > 0 ? 1 : 0) + otherRaw.length
        : h.meta.activeSessions ?? 0;
    return {
      profileId: pid,
      label: effectiveLabel(h, cpCfg),
      note: effectiveNote(h, cpCfg),
      isDefault: cpCfg.defaultId === pid,
      legacy: !!h.legacy,
      browser: h.meta.browser || "",
      version: (typeof res?.version === "string" && res.version) || h.version || null,
      extensionLoadedAt: formatBootedAt(h.bootedAt),
      openTabCount: res?.openTabCount ?? h.meta.openTabCount ?? 0,
      activeSessions: liveSessions,
      heldTabs: held,
      tabCount: held.length,
      otherSessions,
      cookieAsks: h.meta.cookieAsks ?? 0,
      ...(includeOpenHosts ? { openHosts: liveOpenHosts } : {}),
    };
  }

  function enrichSingleStatus(data, host, cpCfg, online) {
    const pid = effectiveHostId(host);
    const multi = online.length >= 2;
    const includeOpenHosts = multi && cpCfg.shareHostHints !== false;
    const defaultProfileId = cpCfg.defaultId;
    const defaultOnline = !!(defaultProfileId && online.some((h) => effectiveHostId(h) === defaultProfileId));
    const offlineDefault =
      defaultProfileId && !defaultOnline
        ? {
            profileId: defaultProfileId,
            label: cpCfg.profiles[defaultProfileId]?.label || "",
            note: cpCfg.profiles[defaultProfileId]?.note || "",
          }
        : null;
    const qualified = multi ? qualifyResultData(data, pid) : data;
    const profiles = online.map((h) =>
      buildStatusProfileEntry(h, cpCfg, h === host ? data : null, { includeOpenHosts, qualify: multi })
    );
    const fromPage = Array.isArray(qualified._fromPage) ? [...qualified._fromPage] : [];
    if (includeOpenHosts) {
      for (const k of ["profiles", "openHosts"]) if (!fromPage.includes(k)) fromPage.push(k);
    }
    return {
      ...qualified,
      ...(fromPage.length ? { _fromPage: fromPage } : {}),
      defaultProfileId,
      defaultOnline,
      offlineDefault,
      activeProfile: pid,
      profiles,
    };
  }

  function probeSingleHostStatus(host, sid, agent, timeoutMs) {
    return new Promise((resolve) => {
      if (!host?.conn || host.conn.destroyed) return resolve({ host, ok: false, data: null });
      const inner = `s${++seq}`;
      const cap = Math.min(Math.max(1000, timeoutMs || 5000), 5000);
      const timer = setTimeout(() => {
        pending.delete(inner);
        resolve({ host, ok: false, data: null });
      }, cap);
      timer.unref?.();
      pending.set(inner, {
        resolve: (data) => resolve({ host, ok: true, data }),
        reject: () => resolve({ host, ok: false, data: null }),
        timer,
        hostConn: host.conn,
        profileId: effectiveHostId(host),
        sid,
        isStatus: true,
        rawResult: true,
      });
      const frame = { type: "call", id: inner, tool: "status", args: {}, session: sid };
      if (agent) frame.agent = agent;
      if (!sendLine(host.conn, frame)) {
        clearTimeout(timer);
        pending.delete(inner);
        resolve({ host, ok: false, data: null });
      }
    });
  }

  async function runAggregatedStatus({ hosts: list, cpCfg, sid, agent, boundProfile, timeoutMs }) {
    const multi = list.length >= 2;
    const includeOpenHosts = multi && cpCfg.shareHostHints !== false;
    const defaultProfileId = cpCfg.defaultId;
    const defaultOnline = !!(defaultProfileId && list.some((h) => effectiveHostId(h) === defaultProfileId));
    const offlineDefault =
      defaultProfileId && !defaultOnline
        ? {
            profileId: defaultProfileId,
            label: cpCfg.profiles[defaultProfileId]?.label || "",
            note: cpCfg.profiles[defaultProfileId]?.note || "",
          }
        : null;

    const settled = await Promise.all(list.map((h) => probeSingleHostStatus(h, sid, agent, timeoutMs)));
    const profiles = [];
    const allHeld = [];
    let totalOpenTabs = 0;
    for (const { host, ok, data } of settled) {
      const entry = buildStatusProfileEntry(host, cpCfg, ok ? data : null, { includeOpenHosts, qualify: multi });
      profiles.push(entry);
      totalOpenTabs += entry.openTabCount;
      for (const t of entry.heldTabs) allHeld.push(t);
    }
    const activeProfile =
      boundProfile && list.some((h) => effectiveHostId(h) === boundProfile)
        ? boundProfile
        : defaultOnline
          ? defaultProfileId
          : null;
    const fromPage = ["tabs", "target"];
    if (includeOpenHosts) fromPage.push("profiles", "openHosts");
    const primary = settled.find((s) => s.ok && s.data)?.host || list[0] || null;
    return {
      version: primary?.version || toolLayerVersion() || null,
      extensionLoadedAt: formatBootedAt(primary?.bootedAt),
      connected: list.length > 0,
      mode: multi ? "multi-profile" : "single-profile",
      session: sid,
      _fromPage: fromPage,
      tabs: allHeld,
      tabCount: allHeld.length,
      target: allHeld.length === 1 ? allHeld[0] : null,
      openTabCount: totalOpenTabs,
      defaultProfileId,
      defaultOnline,
      offlineDefault,
      activeProfile,
      ...(boundProfile && !list.some((h) => effectiveHostId(h) === boundProfile) ? { boundProfileOffline: boundProfile } : {}),
      profiles,
    };
  }

  /**
   * 实时探活旧 host（用于克隆 Chrome 配置文件目录导致的同 profileId 并发冲突）。
   */
  function probeHostAlive(entry) {
    return new Promise((resolve) => {
      if (!entry?.conn || entry.conn.destroyed) return resolve(false);
      const pingId = `hp${++hostPingSeq}`;
      const timer = setTimeout(() => {
        hostPings.delete(pingId);
        resolve(false);
      }, HOST_PING_TIMEOUT_MS);
      timer.unref?.();
      hostPings.set(pingId, { conn: entry.conn, resolve, timer });
      if (!sendLine(entry.conn, { type: "host-ping", id: pingId })) {
        clearTimeout(timer);
        hostPings.delete(pingId);
        resolve(false);
      }
    });
  }

  function failCallsForHostConn(conn, why) {
    for (const [id, p] of [...pending]) {
      if (p.hostConn !== conn) continue;
      pending.delete(id);
      clearTimeout(p.timer);
      p.reject(new Error(why));
    }
    for (const [inner, f] of [...forwarded]) {
      if (f.hostConn !== conn) continue;
      dropForwarded(inner);
      sendLine(f.conn, { type: "result", id: f.origId, ok: false, error: why });
    }
    for (const [pingId, hp] of [...hostPings]) {
      if (hp.conn !== conn) continue;
      clearTimeout(hp.timer);
      hostPings.delete(pingId);
      hp.resolve(false);
    }
  }

  function generateUniqueProfileId() {
    const cpCfg = currentChromeProfilesConfig();
    for (let i = 0; i < 16; i++) {
      const cand = `p_${crypto.randomBytes(4).toString("hex")}`;
      if (!hosts.has(cand) && !(cand in cpCfg.profiles)) return cand;
    }
    return `p_${crypto.randomBytes(6).toString("hex")}`;
  }

  async function installHostWithKey(entry, targetKey, { isLegacy = false, runtimeId = null } = {}) {
    if (!entry || entry.conn.destroyed) return;
    if (entry.conflictChecking && entry.conflictCheckingKey === targetKey) {
      if (runtimeId) entry.runtimeId = runtimeId;
      return;
    }
    if (entry.provisionalTimer) {
      clearTimeout(entry.provisionalTimer);
      entry.provisionalTimer = null;
    }
    if (isLegacy && entry.legacy && entry.key && hosts.get(entry.key) === entry) return;
    const prevKey = entry.key;
    let resolvedKey = targetKey;
    const existing = hosts.get(resolvedKey);
    if (existing === entry) {
      entry.provisional = false;
      entry.legacy = isLegacy;
      entry.profileId = resolvedKey;
      entry.conflictIssuedKey = null;
      if (runtimeId) entry.runtimeId = runtimeId;
      recentlyDisconnected.delete(resolvedKey);
      wakeHostWaiters();
      scheduleClusterBroadcast();
      return;
    }

    if (existing && existing !== entry) {
      const sameRuntime = !!(existing.runtimeId && runtimeId && existing.runtimeId === runtimeId);
      const canReplaceImmediately = sameRuntime || !existing.conn || existing.conn.destroyed;
      let evictTarget = canReplaceImmediately ? existing : null;
      if (!canReplaceImmediately) {
        if (isLegacy) {
          // 两个不带 profileId 的旧版扩展同时在线：先 300ms 探活已有 legacy；存活则分配 legacy_2/legacy_3... 不互踢
          if (hosts.get(prevKey) === entry) hosts.delete(prevKey);
          const checkSeq = ++entry.conflictSeq;
          entry.conflictChecking = true;
          entry.conflictCheckingKey = resolvedKey;
          const alive = await probeHostAlive(existing);
          if (entry.conflictSeq !== checkSeq) return;
          entry.conflictChecking = false;
          entry.conflictCheckingKey = null;
          if (entry.conn.destroyed) return;
          const curLegacy = hosts.get("legacy");
          if (curLegacy && curLegacy !== entry && curLegacy.conn && !curLegacy.conn.destroyed && (alive || curLegacy !== existing)) {
            let n = 2;
            let slotKey = `legacy_${n}`;
            while (hosts.has(slotKey)) {
              n++;
              slotKey = `legacy_${n}`;
            }
            resolvedKey = slotKey;
          } else {
            evictTarget = curLegacy && curLegacy !== entry ? curLegacy : null;
          }
        } else {
          // 已向该连接发过同一 targetKey 的冲突轮换指令且旧连接仍存活：跳过重复探活与二次下发
          if (entry.provisional && entry.conflictIssuedKey === resolvedKey) {
            if (runtimeId) entry.runtimeId = runtimeId;
            return;
          }
          // 不同 runtimeId 且旧连接仍未断：发 300ms host-ping 鉴别是扩展重载残影还是双开克隆配置
          if (hosts.get(prevKey) === entry) hosts.delete(prevKey);
          const checkSeq = ++entry.conflictSeq;
          entry.conflictChecking = true;
          entry.conflictCheckingKey = resolvedKey;
          const alive = await probeHostAlive(existing);
          if (entry.conflictSeq !== checkSeq) return;
          entry.conflictChecking = false;
          entry.conflictCheckingKey = null;
          if (entry.conn.destroyed) return;
          if (alive && hosts.get(resolvedKey) === existing && !existing.conn.destroyed) {
            const suggestedId = generateUniqueProfileId();
            entry.conflictIssuedKey = resolvedKey;
            sendLine(entry.conn, { type: "profile-id-conflict", profileId: resolvedKey, suggestedId });
            // 保留在 hostByConn 等待新连接轮换后重发 hello，绝不踢掉旧连接
            entry.provisional = true;
            entry.profileId = null;
            return;
          }
          evictTarget = hosts.get(resolvedKey) === existing ? existing : null;
        }
      }
      if (evictTarget) {
        // 旧连接已死、同 runtimeId 重连或假死 legacy 替换：先清旧账再干净替换
        const oldConn = evictTarget.conn;
        if (hosts.get(resolvedKey) === evictTarget) hosts.delete(resolvedKey);
        hostByConn.delete(oldConn);
        failCallsForHostConn(oldConn, `浏览器配置文件 ${resolvedKey} 正在重连，请重试`);
        try {
          if (oldConn && !oldConn.destroyed) oldConn.destroy();
        } catch {}
      }
    }

    entry.conflictSeq++;
    entry.conflictChecking = false;
    entry.conflictCheckingKey = null;
    entry.conflictIssuedKey = null;
    if (prevKey && prevKey !== resolvedKey && hosts.get(prevKey) === entry) hosts.delete(prevKey);
    entry.key = resolvedKey;
    entry.profileId = resolvedKey;
    entry.provisional = false;
    entry.legacy = isLegacy;
    if (runtimeId) entry.runtimeId = runtimeId;
    recentlyDisconnected.delete(resolvedKey);
    hosts.set(resolvedKey, entry);
    wakeHostWaiters();
    scheduleClusterBroadcast();
  }

  /**
   * 从会话这条连接的握手走完了没有。becomePeer() 在 connect 时挂上自己的 shook()，
   * 没有从会话时恒为 false（这个函数只被 role==="peer" 那一支用到）。
   */
  let peerShook = () => false;

  function bridgeReady() {
    // 从会话两种模式都一样：桥接就是「到主的那条连接」。
    // **连上不等于能用**：握手（出题→作答→反向证明）还没走完时，主会把这条连接当成
    // 未认证连接——这时发过去的 call 不会被执行，而是直接把连接断掉，从会话那边看到的
    // 是「桥接断了」，重连回来还可能撞上同一个窗口。所以必须等握手。
    if (role === "peer") return !!(upstream && !upstream.destroyed && peerShook());
    // CDP 模式的主：工具层在本进程里，桥接就是那个句柄
    if (CDP_MODE) return !!(role === "owner" && cdp && cdp.ready());
    if (role === "owner") return activeHosts({ includeProvisional: true }).length > 0;
    return false;
  }

  /** Unix socket 路径超长（EINVAL / ENAMETOOLONG）时降级记录，避免 initialize 前直接崩进程 */
  let socketPathError = null;
  const roleWaiters = new Set();
  function wakeRoleWaiters() {
    for (const fn of [...roleWaiters]) {
      try {
        fn();
      } catch {}
    }
  }
  function waitForRole(maxMs = 1500) {
    if (role !== null || socketPathError) return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      let timer = null;
      const finish = () => {
        if (done) return;
        done = true;
        roleWaiters.delete(check);
        if (timer) clearTimeout(timer);
        resolve();
      };
      const check = () => {
        if (role !== null || socketPathError) finish();
      };
      roleWaiters.add(check);
      timer = setTimeout(finish, maxMs);
      timer.unref?.();
      check();
    });
  }

  function diagnoseDesktopOffline() {
    return diagnoseBridgeOffline({
      sockPath: SOCK,
      dataDir: dataDirFor(SOCK),
      socketPathTooLong: socketPathError,
    });
  }

  function notReadyMessage() {
    const zh = isZh();
    if (socketPathError) return diagnoseDesktopOffline().message;
    // 从会话先判：CDP 模式下浏览器是**主**起的，从这边不就绪只可能是「到主的连接断了」。
    // 反过来先判 CDP_MODE 的话，从会话断连会被报成「自启的浏览器还没就绪」——它自己
    // 根本不起浏览器，照着这句话去等冷启动只会白等。
    if (role === "peer") {
      return zh
        ? "与主会话的连接刚断开，正在重连或接管，请稍后重试。"
        : "Lost connection to the primary Stagefinch session; reconnecting or taking over — please retry shortly.";
    }
    if (CDP_MODE) {
      // 桥接一次都没建起来（cdp 还是 null）= 冷启动就失败了，那是环境问题
      if (cdpError && !cdp) {
        return zh ? `自启浏览器失败：${cdpError}` : `Failed to launch managed browser: ${cdpError}`;
      }
      // 建起来过、后来浏览器退出、重新拉起又没成：如实说，并说清还会再试——
      // 这条路不锁死，下一次工具调用会重新走一遍恢复
      if (cdpError) {
        return zh
          ? `浏览器退出后重新拉起失败：${cdpError}。下一次调用会再试一遍。`
          : `Failed to relaunch browser after exit: ${cdpError}. The next tool call will try again.`;
      }
      // 桥接建起来过、现在 ready() 是假 = 那个浏览器退出了（用户关掉、崩了、
      // 或者别人 `cli-browser.mjs --stop` 收了它）。本进程会自己重新拉起一个并把
      // 工具层换绑过去（见 recoverCdp / cdp/bridge.mjs 的 reconnect），不用重启 server。
      // 标签页和页面状态跟着旧浏览器一起没了——那是浏览器退出的固有代价，不是 bug。
      if (cdpRecovering || (cdp && !cdp.ready())) {
        return zh
          ? "自启的浏览器退出了，正在重新拉起一个（约 1~2s），稍后重试即可。" +
              "旧浏览器里的标签页没了，重试后用 browser_new_tab 重新开。" +
              "想让浏览器活过会话，用 STAGEFINCH_KEEP=1 起 server（见 docs/CLI.md）。"
          : "The managed browser exited and is relaunching (~1-2s); retry shortly. " +
              "Tabs from the previous browser are gone — use browser_new_tab after retrying. " +
              "To keep the browser alive across sessions, start the server with STAGEFINCH_KEEP=1 (see docs/CLI.md).";
      }
      return zh
        ? "自启的浏览器还没就绪（冷启动约 1~2s），稍等重试。"
        : "Managed browser is not ready yet (cold start takes ~1-2s); retry shortly.";
    }
    return diagnoseDesktopOffline().message;
  }

  /** 结算本进程发出的调用 */
  function settle(msg) {
    const p = pending.get(msg.id);
    if (!p) return false;
    pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.resolvedProfileId && p.sid && !p.isStatus) {
      if (!localSessionBindings.has(p.sid) || p.bindOnSuccess) {
        localSessionBindings.set(p.sid, msg.resolvedProfileId);
      }
      p.onProfile?.(msg.resolvedProfileId);
    } else if (msg.resolvedProfileId) {
      p.onProfile?.(msg.resolvedProfileId);
    }
    if ("page" in msg) p.onPage?.(msg.page);
    if (msg.ok) p.resolve(msg.data);
    else p.reject(new Error(msg.error || (isZh() ? "浏览器侧未知错误" : "Unknown browser error")));
    return true;
  }

  function failAllPending(why) {
    for (const [id, p] of pending) {
      clearTimeout(p.timer);
      p.reject(new Error(why));
      pending.delete(id);
    }
  }

  /**
   * 桥接就绪前给一小段宽限期。
   *
   * 进程刚起来时，从会话到主的 socket 连接还在建立中（或主刚重启、扩展刚重载），
   * 这个窗口只有几百毫秒。秒失败会让「agent 开个新会话，第一条命令就报浏览器没连上」
   * 成为常态——而只要等一下就好了。
   */
  // CDP 模式的第一次调用要等浏览器冷启动（实测 0.8~1.5s，加上连接和 sw.js 装载），
  // 4s 的宽限期不够，超时就会变成「第一条命令必失败」。
  // CDP 模式的宽限**不在这里拍**：它必须罩得住起浏览器那件事的预算，所以由
  // browser-launch.mjs 按各段预算算出来（见那边 STARTUP_BUDGET_MS 上面那段）。
  // 以前这里硬写 25s，而管道模式的预算是 22.5s、端口模式 32.5s——前者只剩 2.5s 余量、
  // 后者根本是负的，于是并发冷启动时偶尔有调用被打回「还没就绪」，而系统其实一切正常。
  // 扩展模式没有这件事（浏览器是用户开着的），4s 只是等扩展那条连接回来。
  const BRIDGE_GRACE_MS = CDP_MODE ? CDP_BRIDGE_GRACE_MS : 4000;
  function waitForBridge() {
    if (bridgeReady()) return Promise.resolve(true);
    // 按需拉起 CDP 浏览器：只在真正有工具调用过桥时启动，避免零调用探测会话冷启动 Chrome。
    const ensureCdp = () => {
      if (CDP_MODE && role === "owner" && !cdp && !cdpStarting) startCdpMode();
      recoverCdp();
    };
    ensureCdp();
    return new Promise((resolve) => {
      const deadline = Date.now() + BRIDGE_GRACE_MS;
      const tick = () => {
        if (bridgeReady()) return resolve(true);
        ensureCdp();
        if (Date.now() >= deadline) return resolve(false);
        setTimeout(tick, 100);
      };
      tick();
    });
  }

  // ------------------------------------------------ 这个进程背后是哪个 agent 客户端
  //
  // 用户同时开着 Claude Code、Claude 桌面端、Cursor 是常态，而标签条上的胶囊只有
  // 颜色和任务名——他看得出「有三个任务在跑」，看不出「谁在跑」。
  //
  // 身份分四段：**品牌 · 形态 · 工作区 · 会话名**（「Claude Code · 桌面端 ·
  // agent-in-chrome · 修 sid 漂移与组认领」）。只报品牌是不够的：同时开四个
  // Claude Code 会话时，四张卡片写着同一个词等于没写。
  //
  // 握手帧里的 clientInfo 只答得出第一段，而且**不总答得对**：Claude 桌面端的本地
  // agent 模式报的是 `local-agent-mode-<我们在它配置里的名字>`，一个字都不含身份。
  // 另外三段的证据全在本机（父进程链、cwd、客户端自己写的会话记录），怎么取见
  // agent-identity.mjs 的文件头，那里有各家客户端的真机 ps 样本。
  //
  // 为什么挂在**每一帧** call 上，而不是握手时单发一帧：扩展的 service worker 随时被
  // 回收，单发的那一帧过后就找不回来了；每帧都带，任何一次调用都能把它补回来，
  // 从会话经主代发那条路也不用多一次握手。代价是每帧一百来字节。
  let CLIENT_INFO = null; // 客户端自报的原文
  // 本机取证的那几段：一个进程里不变，只算一次——sid 那边启动时已经要过了，直接用那一份
  let LOCAL_ID = LOCAL_ID_AT_START;
  let AGENT_INFO = null; // 拼好、准备挂上帧的那个对象
  /**
   * 会话标题是**对话开始之后**才生成的，而 server 常常在那之前就被拉起来了——只在
   * 握手时读一次的话，那一整个会话都显示不出名字。所以每帧临取，带一道 TTL 挡住
   * 连续调用时的重复读盘。
   */
  const TITLE_TTL_MS = 5000;
  /**
   * 标题**已经拿到**之后的 TTL。
   *
   * 一次取证不便宜：readSessionIdentity 要解 zstd 读 dsh 的会话日志、顺序探几家客户端
   * （含 execFileSync），全是同步的，就压在 callBrowser 这条热路径上。而标题这东西
   * 一段对话里基本只生成一次——拿到之后每 5s 再扫一遍盘纯属白花。
   * 换会话时 noteRpcMeta() 会把 lastTitle 和 titleAt 一起清掉，新标题照样立刻跟上，
   * 所以拉长它不会让卡片顶着上一段对话的名字。
   */
  const TITLE_TTL_SETTLED_MS = 60_000;
  let titleAt = 0;
  // 读到过的标题黏住：某一次读盘瞬时失败（文件正被客户端重写）不该让已经显示出来的
  // 会话名从卡片上消失又出现。标题只会「后到」和「改名」，不会合法地变没
  let lastTitle = null;

  /**
   * 调用方在 `params._meta` 里报的会话身份，取最后一次看到的那份。
   *
   * 为什么要在这里存一份：`_meta` 只出现在 tools/call 上，而标题的刷新还发生在
   * 别的路径上（TTL 到期、20s 的 agent-update 心跳、握手后那次预热）——那些地方
   * 手里没有帧。ZCode 报 `session_id`、Trae 报 `chatSessionId`、Antigravity 报
   * `antigravity.google/conversation_id`、Codex 报 `x-codex-turn-metadata.thread_id`、
   * WorkBuddy 报 `workbuddy.ai/conversationId`，五家都在每一帧带，
   * 所以「最后一次」就是「当前这段对话」（换会话时下一帧就跟着换）。
   */
  let LAST_META = null;
  let lastMetaKey = null;
  /**
   * 最后一次看到的 `claudecode/toolUseId`。
   *
   * 它不是会话身份（同一段对话里每次调用都不一样），所以不进 LAST_META 那条路；
   * 但它**是**「这一帧是主会话发的还是哪个 subagent 发的」的唯一凭据——
   * 怎么用见 agent-identity.mjs 的 readClaudeSubagent。
   */
  let LAST_TOOL_USE = null;
  /**
   * 最后一次 tools/call 的**工具名与收到时刻**。`{tool, at}`。
   *
   * 为什么会话身份那条路（LAST_META）不够：**opencode 的帧里一个字都没有**
   * （2026-09-17 真机实测，`_meta` 只有 `progressToken`），而它的归属证据是
   * 「这一次调用是哪个工具、什么时候收到的」——拿这两个值回它的 part 表对账，
   * 见 agent-identity.mjs 的 opencodeSessionOf。所以这两个值要在 noteRpcMeta 的
   * 早退**之前**存下来：opencode 的帧没有会话身份，走不到后面那几行。
   */
  let LAST_CALL = null;
  function noteRpcMeta(m, tool) {
    if (typeof tool === "string" && tool) LAST_CALL = { tool, at: Date.now() };
    // opencode 换会话时没有「身份变了」这个信号（它的帧里本来就没有身份），所以
    // 上面那句换新键时顺手把标题的 TTL 也作废一次——否则上一次对账出来的名字会
    // 顶满 60s 的 settled TTL，期间切到另一段对话，卡片上还是旧名字。
    // **只作废 TTL，不清 lastTitle**：对账偶尔撞上写盘延迟读不到时，已经显示出来的
    // 名字不该从卡片上消失（同下面 lastTitle 那段「黏住」的理由）。
    if (LAST_CALL && isOpencodeClient(LOCAL_ID?.clientCommand)) titleAt = 0;
    if (!m || typeof m !== "object") return;
    if (typeof m["claudecode/toolUseId"] === "string") LAST_TOOL_USE = m["claudecode/toolUseId"];
    // 判「这一帧带没带会话身份」要看各段是不是都空，不能拿拼好的 key 跟某个字面量比：
    // 加第三家时分隔符从一个变成两个，而 `key === "|"` 那句没跟着改，于是只带
    // progressToken 的帧也被当成一段新对话——LAST_META 被没有身份的帧顶掉、
    // 黏住的标题被清掉一次。判据只写一遍，加第四家时不会再漏。
    //
    // 现在这一遍**连键名都不自己维护了**：谁算会话身份由 agent-identity.mjs 那几个形状锚
    // 说了算（它们同时决定这个 id 能不能进 SQL / 文件路径）。手维护那份又漏过一次——
    // Codex 和 WorkBuddy 接进协议级之后没跟着加，它们的帧被判成「没有身份」，
    // LAST_META 一直是 null，于是那个功能在真机上从来就没生效过。
    const ids = [
      m.session_id,
      m.chatSessionId,
      antigravityConversationId(m),
      codexThreadId(m),
      workbuddyConversationId(m),
    ].map((v) => v || "");
    if (!ids.some(Boolean)) return; // 只有 progressToken / toolUseId 这类的不算会话身份
    const key = ids.join("|");
    LAST_META = m;
    if (key === lastMetaKey) return;
    // 换了一段对话：黏住的旧标题必须立刻作废，否则新会话会顶着上一段的名字
    lastMetaKey = key;
    lastTitle = null;
    titleAt = 0;
  }

  // 会话级工作区也黏住（同 lastTitle 的理由）：dsh 这类常驻客户端的工作区跟着「当前
  // 活跃会话」走，归属瞬时分不出（两个会话同时活跃）不该让已显示的项目名闪没
  let lastWs = null;

  function refreshAgentInfo({ force = false } = {}) {
    if (!LOCAL_ID && !CLIENT_INFO) return null;
    const ttl = lastTitle ? TITLE_TTL_SETTLED_MS : TITLE_TTL_MS;
    if (!force && AGENT_INFO && Date.now() - titleAt < ttl) return AGENT_INFO;
    titleAt = Date.now();
    try {
      const idn = readSessionIdentity(LOCAL_ID, { meta: LAST_META, tool: LAST_CALL?.tool, at: LAST_CALL?.at });
      if (idn.title) lastTitle = idn.title;
      if (idn.workspace) lastWs = { name: idn.workspace, kind: idn.workspaceKind };
    } catch {}
    // 会话级工作区（会话日志里记的项目）比进程级的（我们被 spawn 时的 cwd）更接近
    // 「这段对话开在哪」——有它就盖过去，没有就照旧
    const localView = lastWs && LOCAL_ID ? { ...LOCAL_ID, workspace: lastWs.name, workspaceKind: lastWs.kind } : LOCAL_ID;
    AGENT_INFO = composeAgent(CLIENT_INFO, localView, lastTitle);
    return AGENT_INFO;
  }

  /**
   * 这一帧要挂上去的身份 = 四段会话身份（进程级，带 TTL）+ 这一次调用的**发起者**。
   *
   * 后半段是每帧现算的，不能进 AGENT_INFO 的缓存：主会话和它派出去的 subagent 共用
   * 同一个 MCP 进程（Claude Code 不给 subagent 单独的 session_id，sidFor 因此回落成
   * 「一个进程一个 sid」），一缓存就会把上一帧那个子任务的名字挂到下一帧头上。
   *
   * `task` 这个键**永远带上**（没有子任务时是 null）：扩展那头按「有没有这个键」判断
   * 该不该更新，缺键意味着「这一帧不知道」（agent-update 心跳就是这样），带 null 才是
   * 「现在是主会话在发」。两者混同的话，子任务跑完之后卡片会一直顶着它的名字。
   */
  function agentForFrame() {
    const agent = refreshAgentInfo();
    let task = null;
    try {
      if (LOCAL_ID && LAST_TOOL_USE) task = readClaudeSubagent({ "claudecode/toolUseId": LAST_TOOL_USE }, LOCAL_ID);
      // dsh 的子任务是**协议级**的：每一帧的 params._meta.session_id 就是发起这次调用的那个
      // agent 自己的会话 id（子任务调工具时它就是子会话），所以不用 Claude Code 那条
      // 「拿 toolUseId 回查子任务文件」的迂回。两家靠各自的 _meta 键区分，不会互相顶。
      if (!task && LOCAL_ID) task = readDshSubagent(LAST_META, LOCAL_ID);
    } catch {}
    if (!agent) return task ? { task: task.label, taskType: task.type } : null;
    return { ...agent, task: task?.label || null, taskType: task?.type || null };
  }

  /**
   * 把身份拼成给扩展看的那个对象，放在**回完 initialize 之后**做：读会话标题要扫几层
   * 目录，握手是所有客户端每次拉起 server 都要付的那一步，不该为了一行显示文字变慢；
   * 而第一次工具调用还隔着模型的一轮思考，那时候早算完了。
   *
   * 本机取证（那几次 ps）现在提前到了模块加载时——不是不在乎那点延迟，是 sid 必须
   * 拿着指纹才能派生（见 LOCAL_ID_AT_START）。这里只兜住它当时失败的情形。
   */
  function probeIdentityLater() {
    setTimeout(() => {
      if (!LOCAL_ID) {
        try {
          LOCAL_ID = probeLocal();
        } catch {
          LOCAL_ID = null;
        }
      }
      refreshAgentInfo({ force: true });
    }, 0);
  }

  // ---------------------------------------------- 会话名后到时，主动推给扩展
  //
  // 身份挂在每一帧 call 上，但**标题往往在第一帧之后才生成**（对话开始后客户端才起名）。
  // 靠「下一次工具调用把它带过去」有个洞：一次性任务开完标签页对话就闲下来了，再没有
  // 下一帧，卡片上永远缺着会话名。所以标题一旦出现/变化，就用一帧 agent-update 把最新
  // 身份推过去——只推给这个进程发过 call 的那些 sid（扩展不认识的 sid 推了也没意义）。
  // 老扩展不认识这种帧，安全忽略（sw.js 对未知 type 一律 return）。
  const AGENT_SIDS = new Set(); // 这个进程以哪些 sid 的名义发过 call 帧
  let lastPushedTitle = null;
  function pushAgentUpdateIfChanged() {
    if (AGENT_SIDS.size === 0) return;
    // 这里的 force 不能去掉：改名（标题从 A 变成 B）只有真去读一次才发现得了，
    // 而热路径上的 TTL 已经拉到 60s（TITLE_TTL_SETTLED_MS）。于是同步扫盘的节奏由
    // 这条 20s 的心跳单独定，不再挂在每次工具调用上。
    const agent = refreshAgentInfo({ force: true });
    if (!agent || !agent.session || agent.session === lastPushedTitle) return;
    lastPushedTitle = agent.session;
    for (const sid of AGENT_SIDS) {
      const frame = { type: "agent-update", session: sid, agent };
      try {
        if (role === "owner") {
          if (CDP_MODE) cdp && cdp.send(frame);
          else routeSessionControlFrame(sid, frame, { matchPrefix: false });
        } else if (upstream) {
          sendLine(upstream, frame); // 主那边原样转给扩展，同 session-end 那条路
        }
      } catch {}
    }
  }
  // 周期只给测试留了旋钮（e2e 等不起 20s），用户侧不是配置项
  setInterval(pushAgentUpdateIfChanged, Number(readEnv("AGENT_PUSH_MS")) || 20_000).unref();

  // ------------------------------------------------------- 这一次调用属于哪个 agent
  //
  // agent 只为顶层会话起**一个** MCP 进程，并行的 subagent **复用**它。所以
  // 「一个进程一个 sid」在扩展那头就等于「所有并行 agent 共用一份标签页清单」——
  // 这正是并行任务互相串页面的根因，光靠各自记住 tabId 只是打了个补丁。
  //
  // 但调用方的身份其实一直在包里：agent 在**每一次** tools/call 的 params._meta 里
  // 都带着它。实测（同一个 trace 文件里的 12 次调用）：
  //   主会话   {"runtime_scope":"main",    "session_id":"sess_3f1bc58e-d645-…"}
  //   subagent {"runtime_scope":"subagent","session_id":"sess_subagent_agent_a1100314-…"}
  //   subagent {"runtime_scope":"subagent","session_id":"sess_subagent_agent_9a05e99d-…"}
  // session_id 对同一个调用方的多次调用**完全稳定**（各 4 次一致），不同调用方之间
  // 互不相同。同一个 _meta 里的 trace_id 整个会话共用、span_id/parent_span_id 每次
  // 调用都变，两者都区分不出调用方——能用的只有 session_id 这一个字段。

  /*
   * 派生这一次调用该用的 sid，以及它是怎么来的（排查串页面时第一眼要看这个）。
   */
  /**
   *
   * 为什么是 `${SESSION_ID}::${_meta.session_id}` 而不是直接用 _meta.session_id：
   * 扩展侧的 sessions Map 是**浏览器全局**的一份，多个 agent 窗口共享它。sid 撞车
   * 的后果不是报错而是静默串页面——两个窗口的会话互相看见、互相操作对方的标签页，
   * 和这次要修的 bug 是同一类。直接用调用方给的字符串，唯一性就完全押在对方的命名
   * 空间上：agent 给的是 UUID，没问题；但这个 server 也接别的 MCP 客户端，谁都可能
   * 塞个 "1" / "default" 进来，那时两个进程就撞在一起了。加上本进程的 SESSION_ID
   * （父进程身份，或用户显式指定的 AGENT_IN_CHROME_SESSION_ID）作前缀，唯一性由我们自己
   * 保证，不依赖对方守规矩；顺带 AGENT_IN_CHROME_SESSION_ID 这个逃生舱也继续有效。
   *
   * SESSION_ID 绑的是**父进程（MCP 客户端）**，所以本进程被客户端回收重启后 sid 不变，
   * 上一轮接管的标签页还认得回来——这一条正是 session-id.mjs 里那段事故的修复点。
   */
  function sidFor(rpcMeta) {
    const m = rpcMeta && typeof rpcMeta === "object" ? rpcMeta : {};
    const zc = typeof m.session_id === "string" ? m.session_id.trim() : "";
    // Antigravity 每帧带 antigravity.google/conversation_id（实测 UUID 形状，一段对话
    // 一个）。sid 要进扩展侧的全局 sessions Map，所以同样锚定形状再认——格式没对上
    // 就当没报，回落成进程级 sid（少一段隔离，不出错）。形状判据借 agent-identity.mjs
    // 那一份：那边拿它拼文件路径，两处认的必须是同一个集合
    const ag = antigravityConversationId(m) || "";
    const caller = zc || ag;
    const from = zc ? "_meta.session_id" : ag ? "_meta.antigravity.google/conversation_id" : null;
    // 回落必须静默且正确：老版本 agent、以及别的 MCP 客户端都不带这个字段，
    // 它们看到的行为要和改动前**一模一样**（整个进程一个 sid）。这是兼容性底线，
    // 不许在这里报错、也不许在这里发警告。
    const baseSid = getSessionId();
    if (!caller) return { sid: baseSid, sidFrom: "fallback", sidCaller: null };
    return { sid: `${baseSid}::${caller}`, sidFrom: from, sidCaller: caller };
  }

  /**
   * 走 `chrome.scripting.executeScript` 往每一帧注入脚本的工具（扩展侧的名字）。
   * 名单只用来决定超时报错怎么措辞，见 timeoutError；对应的是 sw.js 里 inAllFrames 的调用点：
   * 快照/几何（read_page、refresh_refs）、按 selector 定位（upload_file 的探针）。
   * find 只在带 settleMs 时才注入，主路走 CDP，所以不在这里——宁可少说一句，不多说一句。
   */
  const INJECT_TOOLS = new Set(["read_page", "refresh_refs", "upload_file"]);

  /**
   * 桥接超时之后、报错之前先分型：这条错误信息的全部价值就在这里。
   *
   * 原来它一句话给两个猜测——「页面可能有未处理的弹窗，或标签页已关闭」。2026-08-14 撞上
   * 一次两个猜测**都不成立**的现场：页面上没有任何弹窗、标签页也活得好好的，同一张页上
   * `browser_eval` 当场就返回，只有 `read_page` / `refresh_refs` 每次都卡满 60 秒。
   * 换一张新标签页开同一个 URL，一切正常。
   *
   * 真实情况是**这一张标签页的注入路死了**：`read_page` 这类工具走
   * `chrome.scripting.executeScript`（见 sw.js 的 inAllFrames），而 eval 走 CDP 的
   * `Runtime.evaluate`——两条完全不同的路。`executeScript` 在某些标签页上会永远不回
   * （实测出现过挂起 269 秒不回、最后关掉标签页才收场的现场）。
   * 那时唯一有效的动作是**换一张标签页**，而原来那句话把人指向找弹窗、查标签页在不在——
   * 两个方向都是错的，而且会让人转头去怀疑自己刚改的代码。
   *
   * 所以超时之后花两次短调用把状态问清楚，每一句结论都对应一次真实观测：
   *
   * | status | 这张页的 CDP | 结论 |
   * |---|---|---|
   * | 不回 | — | 扩展/桥接整个没响应（SW 被回收、Chrome 卡死） |
   * | 回了 | 回了 | 桥接和这张页都活着 → 卡的是注入路，换标签页 |
   * | 回了 | 不回 | 这张标签页本身废了（关了、正在导航、渲染进程卡住） |
   * | 回了 | 报错 | 扩展活着，这张页的状态没验出来 → 如实说没验出来，不猜 |
   *
   * 代价只在超时这条路上付：正常调用一次探针都不发。
   */
  function routeSessionControlFrame(sessionKey, frame, { matchPrefix = false } = {}) {
    if (!sessionKey) return;
    const targetPids = new Set();
    const matchedSids = [];
    for (const [sid, pidSet] of sessionProfiles) {
      const hit = matchPrefix ? sid === sessionKey || sid.startsWith(`${sessionKey}::`) : sid === sessionKey;
      if (!hit) continue;
      matchedSids.push(sid);
      for (const pid of pidSet) targetPids.add(pid);
    }
    if (targetPids.size > 0) {
      for (const pid of targetPids) {
        const h = hosts.get(pid);
        if (h?.conn && !h.conn.destroyed) sendLine(h.conn, frame);
      }
    } else {
      const online = activeHosts({ includeProvisional: true });
      if (online.length === 1) sendLine(online[0].conn, frame);
    }
    if (frame.type === "session-end") {
      for (const sid of matchedSids) {
        sessionProfiles.delete(sid);
        sessionBindings.delete(sid);
        ownedNumericTabs.delete(sid);
      }
    }
  }

  /** 记录最近一次派发对应的 hostConn，供 abortOne() 先删 pending 后的 sendCancelFrame(id) 精准投递 */
  const cancelTargets = new Map();

  async function timeoutError(tool, args, sid, timeoutMs, probe, targetProfileId = null) {
    const zh = isZh();
    const base = zh ? `浏览器 ${timeoutMs}ms 未响应` : `Browser did not respond within ${timeoutMs}ms`;
    // 探针自己超时了就别再套娃：这一层只需要打上标记，让上面那层分得出
    // 「没回」和「回了但报错」——这两者结论完全不同
    if (!probe) {
      const e = new Error(zh ? `${base}（这是一次探针调用）` : `${base} (probe call)`);
      e.bridgeTimeout = true;
      return e;
    }
    const probeMs = Math.min(4000, Math.max(500, timeoutMs));
    /** "ok" = 回了且成功；"error" = 回了但报错（扩展活着，这一条本身不成立）；"dead" = 没回 */
    const ping = async (t, a) => {
      if (!bridgeReady()) return "dead";
      try {
        await callBrowser(t, a, sid, probeMs, {
          probe: false,
          ...(targetProfileId ? { profileHint: targetProfileId } : {}),
        });
        return "ok";
      } catch (e) {
        return e && e.bridgeTimeout ? "dead" : "error";
      }
    };
    const bridge = await ping("status", targetProfileId ? { profile: targetProfileId } : {});
    if (bridge === "dead") {
      return new Error(
        zh
          ? `${base}，扩展也不回应（${probeMs}ms 内连 status 都没回）。` +
              `多半是 Chrome 整个卡住、或扩展的 service worker 正被回收。等几秒重试；` +
              `一直这样就去 chrome://extensions 看扩展还在不在，或点扩展图标里的「立即重连」。`
          : `${base}, and the extension did not reply to status within ${probeMs}ms. ` +
              `Chrome may be frozen or the extension service worker is restarting. Wait a few seconds and retry; ` +
              `if it persists, check chrome://extensions or click "Reconnect" in the extension popup.`
      );
    }
    // 这张页的 CDP 通不通，用的正是 browser_eval 走的那条路（Runtime.evaluate），
    // 所以下面那句「eval 仍然可用」不是推断，是刚刚验过的
    const tabPart = args && args.tabId !== undefined ? { tabId: args.tabId } : {};
    const tab = await ping("cdp_raw", { method: "Runtime.evaluate", params: { expression: "1" }, ...tabPart });
    const which =
      args && args.tabId !== undefined
        ? zh
          ? `标签页 ${args.tabId}`
          : `tab ${args.tabId}`
        : zh
          ? "当前标签页"
          : "the target tab";
    if (tab === "error") {
      return new Error(
        zh
          ? `${base}。扩展本身正常（status 探得通），但${which}的状态没探出来（探针调用自己报错了）。` +
              `先用 browser_tabs_list 看这张页还在不在，再决定重试还是 browser_new_tab 换一张。`
          : `${base}. The extension is healthy (status responded), but the probe for ${which} returned an error. ` +
              `Call browser_tabs_list to verify whether the tab still exists before retrying or opening a new tab with browser_new_tab.`
      );
    }
    if (tab === "ok") {
      const alive = zh
        ? `${base}，但扩展和${which}都还活着（刚探过：status 正常，这张页上的 CDP 求值也正常）。`
        : `${base}, while both the extension and ${which} are alive (status and CDP evaluation just succeeded). `;
      return new Error(
        INJECT_TOOLS.has(tool)
          ? zh
            ? alive +
                `卡住的是**页面注入**这条路：这个工具要往每一帧注入脚本（chrome.scripting.executeScript）。` +
                `两种可能，动作不同：页面里有帧还在加载（跨域 iframe 最常见）时注入会一直等，` +
                `**加载完就好**——等几秒对同一张页重试一次；还是超时的话，就是这张标签页的注入路死了，` +
                `再重多少次都一样，用 browser_new_tab 开一张新的、地址照旧，在新页上重来。` +
                `这张页也没全废——browser_eval 走的是 CDP，仍然读得到东西。`
            : alive +
                `The stalled path is script injection (chrome.scripting.executeScript across frames). ` +
                `Either a frame (often a cross-origin iframe) is still loading — wait a few seconds and retry once — ` +
                `or script injection is permanently wedged on this tab, in which case open a fresh tab to the same URL via browser_new_tab. ` +
                `CDP still works on this tab, so browser_eval can still inspect it.`
          : zh
            ? alive +
                `也就是说没响应的是这一次调用本身，不是浏览器。这个工具可能在等页面上某个一直没发生的事；` +
                `先用 browser_eval 或 browser_read_page 看一眼页面此刻的状态，再决定重试还是换个做法。`
            : alive +
                `The browser itself is healthy — this specific call is likely waiting on a condition that never occurred. ` +
                `Inspect the current page with browser_eval or browser_read_page before retrying or changing approach.`
      );
    }
    return new Error(
      zh
        ? `${base}：扩展本身正常，但${which}不回应（连一次 CDP 求值都没回）。` +
            `这张页可能已经关了、正在导航、有未处理的弹窗挡着，或者它的渲染进程卡死了。` +
            `先用 browser_tabs_list 确认它还在，再重试；确实废了就 browser_new_tab 开一张新的。`
        : `${base}: the extension is healthy, but ${which} did not respond even to a CDP evaluation probe. ` +
            `The tab may be closed, navigating, blocked by an unhandled dialog, or have a hung renderer. ` +
            `Check browser_tabs_list before retrying, or open a new tab via browser_new_tab.`
    );
  }

  async function callBrowser(
    tool,
    args,
    sid = getSessionId(),
    timeoutMs = CALL_TIMEOUT_MS,
    {
      probe = true,
      onDispatch = null,
      onPage = null,
      onProfile = null,
      profileHint = undefined,
      agent: agentOpt = undefined,
      batchHint = null,
    } = {}
  ) {
    const callArgs =
      profileHint && (!args || args.profile === undefined)
        ? { ...(args && typeof args === "object" ? args : {}), profile: profileHint }
        : args && typeof args === "object"
          ? args
          : {};

    // CLI/headless 模式：不接受桌面多配置文件参数或复合 tabId，直接失败关闭
    if (CDP_MODE) {
      if (typeof callArgs.profile === "string" && callArgs.profile.trim()) {
        throw new Error(
          isZh()
            ? `CLI/headless 模式（STAGEFINCH_LAUNCH=1）不支持桌面多配置文件参数 profile=${JSON.stringify(callArgs.profile)}：` +
                `CLI 模式请用 STAGEFINCH_PROFILE=<目录> 隔离独立浏览器，去掉 profile 参数后重试。`
            : `CLI/headless mode (STAGEFINCH_LAUNCH=1) does not support desktop profile=${JSON.stringify(callArgs.profile)}: ` +
                `use STAGEFINCH_PROFILE=<dir> for isolated CLI browsers and retry without \`profile\`.`
        );
      }
      const parsedCliTab = parseTabRef(callArgs.tabId);
      if (parsedCliTab?.composite) {
        throw new Error(
          isZh()
            ? `CLI/headless 模式（STAGEFINCH_LAUNCH=1）不支持桌面复合 tabId（${JSON.stringify(callArgs.tabId)}）：` +
                `请传本 CLI 浏览器返回的数字 tabId。`
            : `CLI/headless mode (STAGEFINCH_LAUNCH=1) does not support desktop composite tabId (${JSON.stringify(callArgs.tabId)}): ` +
                `pass the numeric tabId returned by this CLI browser.`
        );
      }
    }

    // 桌面模式刚启动时（<5ms）等 listen / peer 角色定稿，避免 owner 误进 4s waitForBridge 空等
    if (!CDP_MODE && role === null && !socketPathError) {
      await waitForRole();
    }
    if (!CDP_MODE && socketPathError) {
      const diag = diagnoseDesktopOffline();
      if (tool === "status" && probe !== false) return diag;
      throw new Error(diag.message);
    }

    // 等待角色定稿（刚启动时 role 可能是 null；peer 要等握手；CDP 要等浏览器启动）
    if (CDP_MODE || role !== "owner") {
      if (!(await waitForBridge())) {
        // 桌面主：waitForBridge 返回 false 意味着当前没有任何 host，下面 waitForRoute 会给出精确报错
        if (CDP_MODE || role !== "owner") throw new Error(notReadyMessage());
      }
    }

    const agent = agentOpt !== undefined ? agentOpt : agentForFrame();
    AGENT_SIDS.add(sid);
    if (agent?.session) lastPushedTitle = agent.session;

    // 桌面模式 Owner：走权威确定性路由（不盲等，精准识别多配置聚合 / 失败关闭 / 单配置快路）
    if (!CDP_MODE && role === "owner") {
      const boundLocal = localSessionBindings.get(sid) || null;
      const decision = await waitForRoute(
        {
          tool,
          args: callArgs,
          sid,
          envProfile: ENV_CHROME_PROFILE,
          boundProfile: boundLocal,
        },
        { noWait: !probe }
      );
      if (decision.action === "status-offline") return decision.data;
      if (decision.action === "error") throw new Error(decision.message);
      if (decision.action === "status-aggregate") {
        return await runAggregatedStatus({
          hosts: decision.hosts,
          cpCfg: decision.cpCfg,
          sid,
          agent,
          boundProfile: decision.boundProfile,
          timeoutMs,
        });
      }
      const host = decision.host;
      const pid = effectiveHostId(host);
      const outArgs = stripAndNormalizeOutgoingArgs(callArgs, decision.rawTabId);
      noteSessionProfile(sid, pid);
      return await new Promise((resolve, reject) => {
        const id = `c${++seq}`;
        const timer = setTimeout(() => {
          pending.delete(id);
          cancelTargets.delete(id);
          timeoutError(tool, callArgs, sid, timeoutMs, probe, pid).then(reject, reject);
        }, timeoutMs);
        pending.set(id, {
          resolve,
          reject,
          timer,
          onPage,
          onProfile,
          hostConn: host.conn,
          profileId: pid,
          sid,
          isStatus: tool === "status",
          bindOnSuccess: decision.bindOnSuccess,
          rawTabId: decision.rawTabId,
        });
        cancelTargets.set(id, host.conn);
        if (onDispatch)
          onDispatch(id, () => {
            clearTimeout(timer);
            pending.delete(id);
            reject(new Error(cancelledError));
          });
        const frame = {
          type: "call",
          id,
          tool,
          args: outArgs,
          session: sid,
          ...(batchHint && typeof batchHint === "object"
            ? { batchHint: { stepIndex: batchHint.stepIndex, isLast: batchHint.isLast } }
            : {}),
        };
        foregroundGuard().arm();
        if (agent) frame.agent = agent;
        if (!sendLine(host.conn, frame)) {
          clearTimeout(timer);
          pending.delete(id);
          cancelTargets.delete(id);
          reject(
            new Error(
              isZh()
                ? `PROFILE_OFFLINE: 写入配置文件 ${pid} 桥接失败`
                : `PROFILE_OFFLINE: failed to write to profile ${pid} bridge`
            )
          );
        }
      });
    }

    // CDP 模式 Owner 或 Peer 转发
    return new Promise((resolve, reject) => {
      const id = `c${++seq}`;
      const boundLocal = localSessionBindings.get(sid) || null;
      const timer = setTimeout(() => {
        pending.delete(id);
        cancelTargets.delete(id);
        const hintPid =
          parseTabRef(callArgs?.tabId)?.profileId ||
          (typeof callArgs?.profile === "string" ? callArgs.profile : null) ||
          boundLocal ||
          ENV_CHROME_PROFILE ||
          null;
        timeoutError(tool, callArgs, sid, timeoutMs, probe, hintPid).then(reject, reject);
      }, timeoutMs);
      pending.set(id, {
        resolve,
        reject,
        timer,
        onPage,
        onProfile,
        hostConn: role === "peer" ? upstream : null,
        profileId: null,
        sid,
        isStatus: tool === "status",
        bindOnSuccess: tool !== "status" && !parseTabRef(callArgs?.tabId)?.composite,
      });
      if (onDispatch)
        onDispatch(id, () => {
          clearTimeout(timer);
          pending.delete(id);
          reject(new Error(cancelledError));
        });
      const frame = {
        type: "call",
        id,
        tool,
        args: callArgs,
        session: sid,
        ...(batchHint && typeof batchHint === "object"
          ? { batchHint: { stepIndex: batchHint.stepIndex, isLast: batchHint.isLast } }
          : {}),
        ...(role === "peer"
          ? {
              ttlMs: Math.min(maxForwardTtlMs, Math.max(FORWARD_TTL_MS, timeoutMs + 5000)),
              ...(ENV_CHROME_PROFILE ? { envProfile: ENV_CHROME_PROFILE } : {}),
              ...(boundLocal ? { boundProfile: boundLocal } : {}),
            }
          : {}),
      };
      if (role !== "peer") foregroundGuard().arm();
      if (agent) frame.agent = agent;
      if (CDP_MODE && role === "owner") {
        if (!cdp.send(frame)) {
          clearTimeout(timer);
          pending.delete(id);
          recoverCdp();
          reject(new Error(notReadyMessage()));
        }
        return;
      }
      if (!sendLine(upstream, frame)) {
        clearTimeout(timer);
        pending.delete(id);
        reject(new Error(isZh() ? "写入浏览器桥接失败" : "Failed to write to browser bridge"));
      }
    });
  }

  // ------------------------------------------------------------------ 主的职责

  function onIncoming(conn) {
    let kind = null; // "host" | "peer" | "diag"，由第一条 hello 决定
    let authed = false; // 第一行验过令牌之前，这条连接什么都干不了
    let rejecting = false; // 已经判了死刑，别再对同一条连接回第二遍

    /**
     * 先出题。
     *
     * 这一帧是整条修复的支点：以前是拨号方一连上就把令牌明文推过来，于是抢占了管道名的
     * 人白拿令牌（见 token.mjs 的 bridgeEndpoint）。现在换成主先给一个随机数，拨号方
     * 用令牌算 HMAC 作答——令牌一个字节都不上线。
     * 出题不挑对象（此刻还不知道对面是谁），nonce 本来就不是秘密。
     */
    const snonce = handshakeNonce();
    // 握手期的连接必须有命：三种「永久挂着」的姿势见 HANDSHAKE_TIMEOUT_MS 的注释
    const deadline = setTimeout(() => {
      if (authed) return;
      logErr(`桥接握手超时（${HANDSHAKE_TIMEOUT_MS}ms 内没等到有效 hello），断开这条连接`);
      try {
        conn.destroy();
      } catch {}
    }, HANDSHAKE_TIMEOUT_MS);
    deadline.unref?.();
    conn.on("close", () => clearTimeout(deadline));
    sendLine(conn, { type: "challenge", v: 1, nonce: snonce });

    readLines(conn, (msg) => {
      const asHost = (helloMsg = null) => {
        if (kind) return;
        kind = "host";
        const connId = ++hostConnSeq;
        const provKey = `anon:${connId}`;
        const entry = {
          key: provKey,
          profileId: null,
          runtimeId: typeof helloMsg?.runtimeId === "string" && helloMsg.runtimeId ? helloMsg.runtimeId : null,
          provisional: true,
          provisionalTimer: null,
          conflictChecking: false,
          conflictCheckingKey: null,
          conflictIssuedKey: null,
          conflictSeq: 0,
          legacy: false,
          conn,
          connId,
          pid: Number.isInteger(helloMsg?.pid) ? helloMsg.pid : null,
          version: null,
          bootedAt: null,
          connectedAt: Date.now(),
          meta: {
            browser: "",
            label: "",
            note: "",
            openTabCount: 0,
            activeSessions: 0,
            heldTabCount: 0,
            heldTabs: 0,
            cookieAsks: 0,
            openHosts: [],
          },
          lastExtHello: null,
        };
        hostByConn.set(conn, entry);
        hosts.set(provKey, entry);
        const initPid = typeof helloMsg?.profileId === "string" ? helloMsg.profileId.trim() : "";
        if (initPid && CHROME_PROFILE_ID_RE.test(initPid)) {
          installHostWithKey(entry, initPid, { isLegacy: false, runtimeId: entry.runtimeId }).catch(() => {});
        } else {
          // 兼容只发 hello(role:"host") 不发 hello(role:"extension") 的老客户端/裸测试桩：
          // 超过短暂等待窗自动晋升 legacy（若随后真收到带 profileId 的 hello 仍可平滑升级）。
          entry.provisionalTimer = setTimeout(() => {
            entry.provisionalTimer = null;
            if (entry.provisional && !entry.conn.destroyed && !entry.conflictChecking && hostByConn.get(conn) === entry) {
              installHostWithKey(entry, "legacy", { isLegacy: true, runtimeId: null }).catch(() => {});
            }
          }, PROVISIONAL_SETTLE_MS);
          entry.provisionalTimer.unref?.();
          wakeHostWaiters();
        }
      };
      const asPeer = () => {
        if (kind) return;
        kind = "peer";
        peers.add(conn);
      };

      // ------------------------------------------------------------ 准入
      if (!authed) {
        if (rejecting) return; // 已经在断这条连接了，后面的行一概不看
        const roleOk = msg.type === "hello" && (msg.role === "host" || msg.role === "peer" || msg.role === "diag");
        const cnonce = typeof msg.nonce === "string" ? msg.nonce : "";
        const byProof =
          !!cnonce &&
          typeof msg.proof === "string" &&
          timingSafeEqualStr(msg.proof, handshakeProof(authToken(), "client", snonce, cnonce));
        const byToken = typeof msg.token === "string" && timingSafeEqualStr(msg.token, authToken());
        if (!roleOk || !(byProof || byToken)) {
          rejecting = true;
          const line = JSON.stringify({ type: "error", code: "unauthorized", message: unauthorizedMessage(dataDirFor(SOCK)) }) + "\n";
          try {
            conn.end(line, () => conn.destroy());
          } catch {
            conn.destroy();
          }
          return;
        }
        authed = true;
        clearTimeout(deadline);
        sendLine(conn, { type: "welcome", proof: handshakeProof(authToken(), "server", snonce, cnonce) });

        // 认证只读诊断通道（stagefinch check）：发一帧实时 cluster-state 即收尾关闭
        if (msg.role === "diag") {
          kind = "diag";
          const snap = CDP_MODE
            ? {
                type: "cluster-state",
                mode: "cli",
                ownerPid: process.pid,
                ownerVersion: version,
                defaultProfileId: null,
                defaultOnline: false,
                offlineDefault: null,
                shareHostHints: false,
                profiles: [],
              }
            : buildClusterState();
          try {
            conn.end(JSON.stringify(snap) + "\n", () => conn.destroy());
          } catch {
            conn.destroy();
          }
          return;
        }

        if (msg.role === "host") asHost(msg);
        else asPeer();
        if (kind === "peer") {
          sendExtHello(conn);
          if (!CDP_MODE) sendLine(conn, buildClusterState());
          maybeYieldTo(conn, msg.version);
        }
        return;
      }

      if (msg.type === "hello") {
        if (msg.role === "extension") {
          const entry = hostByConn.get(conn);
          if (typeof msg.version === "string") {
            extHelloVersion = msg.version;
            if (entry) entry.version = msg.version;
            onExtensionVersion?.(msg.version);
          }
          if (typeof msg.bootedAt === "number") {
            extBootedAt = msg.bootedAt;
            if (entry) entry.bootedAt = msg.bootedAt;
          }
          if (entry) {
            if (typeof msg.runtimeId === "string" && msg.runtimeId) entry.runtimeId = msg.runtimeId;
            if (msg.meta && typeof msg.meta === "object") mergeHostMeta(entry, msg.meta);
            entry.lastExtHello = msg;
            const rawPid = typeof msg.profileId === "string" ? msg.profileId.trim() : "";
            if (rawPid && CHROME_PROFILE_ID_RE.test(rawPid)) {
              installHostWithKey(entry, rawPid, { isLegacy: false, runtimeId: entry.runtimeId }).catch(() => {});
            } else if (msg.provisional === true) {
              // 冷启动异步读 storage.local 之前的占位 hello：保持 anon:<connId>，清除 150ms 定时器改用 2000ms 安全兜底以免慢启动误晋升 legacy
              if (entry.provisionalTimer) {
                clearTimeout(entry.provisionalTimer);
                entry.provisionalTimer = null;
              }
              if (entry.provisional && !entry.conn.destroyed && !entry.conflictChecking && hostByConn.get(conn) === entry) {
                entry.provisionalTimer = setTimeout(() => {
                  entry.provisionalTimer = null;
                  if (entry.provisional && !entry.conn.destroyed && !entry.conflictChecking && hostByConn.get(conn) === entry) {
                    installHostWithKey(entry, "legacy", { isLegacy: true, runtimeId: null }).catch(() => {});
                  }
                }, 2000);
                entry.provisionalTimer.unref?.();
              }
              wakeHostWaiters();
            } else {
              // 旧版扩展 / 兼容测试桩（不带 profileId 且非 provisional）：晋升为 legacy，只替换旧 legacy
              installHostWithKey(entry, "legacy", { isLegacy: true, runtimeId: null }).catch(() => {});
            }
          }
          lastExtHello = msg;
          for (const c of peers) sendExtHello(c);
          return;
        }
        if (msg.role === "host") asHost(msg);
        else if (msg.role === "peer") {
          asPeer();
          maybeYieldTo(conn, msg.version);
        }
        return;
      }

      if (kind === "host" && msg.type === "host-pong") {
        const hp = hostPings.get(msg.id);
        if (hp && hp.conn === conn) {
          clearTimeout(hp.timer);
          hostPings.delete(msg.id);
          hp.resolve(true);
        }
        return;
      }

      if (kind === "host" && msg.type === "host-focus-profile") {
        const reqId = msg.id;
        const targetPid = typeof msg.profileId === "string" ? msg.profileId.trim() : "";
        const target = targetPid ? activeHosts().find((h) => effectiveHostId(h) === targetPid) : null;
        if (!target || !target.conn || target.conn.destroyed) {
          sendLine(conn, {
            type: "focus-profile-result",
            id: reqId,
            ok: false,
            error: isZh() ? "目标窗口当前不在线" : "Target browser window is offline",
          });
          return;
        }
        if (target.legacy) {
          sendLine(conn, {
            type: "focus-profile-result",
            id: reqId,
            ok: false,
            error: isZh() ? "该窗口扩展版本较旧，重载升级后即可定位" : "Reload that window's extension to v0.65+ to locate it",
          });
          return;
        }
        const fid = `hf_${++hostFocusSeq}`;
        const timer = setTimeout(() => {
          hostFocusReqs.delete(fid);
          if (!conn.destroyed) {
            sendLine(conn, {
              type: "focus-profile-result",
              id: reqId,
              ok: false,
              error: isZh() ? "目标窗口未响应定位请求" : "Target window did not respond",
            });
          }
        }, 2500);
        timer.unref?.();
        hostFocusReqs.set(fid, { requesterConn: conn, reqId, targetConn: target.conn, timer });
        sendLine(target.conn, { type: "focus-window", id: fid });
        return;
      }

      if (kind === "host" && msg.type === "focus-window-ack") {
        const fq = hostFocusReqs.get(msg.id);
        if (fq && fq.targetConn === conn) {
          clearTimeout(fq.timer);
          hostFocusReqs.delete(msg.id);
          if (fq.requesterConn && !fq.requesterConn.destroyed) {
            sendLine(fq.requesterConn, {
              type: "focus-profile-result",
              id: fq.reqId,
              ok: !!msg.ok,
              ...(msg.error ? { error: String(msg.error) } : {}),
            });
          }
        }
        return;
      }

      if (kind === "host" && msg.type === "profile-state") {
        const entry = hostByConn.get(conn);
        if (entry) {
          if (typeof msg.runtimeId === "string" && msg.runtimeId) entry.runtimeId = msg.runtimeId;
          if (msg.meta && typeof msg.meta === "object") mergeHostMeta(entry, msg.meta);
          const rawPid = typeof msg.profileId === "string" ? msg.profileId.trim() : "";
          if (rawPid && CHROME_PROFILE_ID_RE.test(rawPid) && (entry.provisional || entry.profileId !== rawPid)) {
            installHostWithKey(entry, rawPid, { isLegacy: false, runtimeId: entry.runtimeId }).catch(() => {});
          } else {
            scheduleClusterBroadcast();
          }
        }
        return;
      }

      // 从会话退出前的告别帧：精准路由到该会话触碰过的配置文件（绝不乱发给其他配置文件）
      if (kind === "peer" && msg.type === "session-end") {
        const frame = { type: "session-end", session: msg.session };
        if (CDP_MODE) cdp && cdp.send(frame);
        else routeSessionControlFrame(String(msg.session || ""), frame, { matchPrefix: true });
        return;
      }

      // 从会话的「会话名后到」推送：精准路由
      if (kind === "peer" && msg.type === "agent-update") {
        const frame = { type: "agent-update", session: msg.session, agent: msg.agent };
        if (CDP_MODE) cdp && cdp.send(frame);
        else routeSessionControlFrame(String(msg.session || ""), frame, { matchPrefix: false });
        return;
      }

      // 从会话取消代发调用：精准打向当初派发的那条 hostConn
      if (kind === "peer" && msg.type === "cancel") {
        for (const [inner, f] of forwarded) {
          if (f.conn !== conn || f.origId !== msg.id) continue;
          const targetHostConn = f.hostConn;
          dropForwarded(inner);
          const frame = { type: "cancel", id: inner };
          if (CDP_MODE) {
            try {
              cdp && cdp.send(frame);
            } catch {}
          } else if (targetHostConn && !targetHostConn.destroyed) {
            sendLine(targetHostConn, frame);
          }
          break;
        }
        return;
      }

      // 从会话请求代发
      if (kind === "peer" && msg.type === "call") {
        if (CDP_MODE) {
          if (typeof msg.args?.profile === "string" && msg.args.profile.trim()) {
            sendLine(conn, {
              type: "result",
              id: msg.id,
              ok: false,
              error: isZh()
                ? `CLI/headless 模式（STAGEFINCH_LAUNCH=1）不支持桌面多配置文件参数 profile=${JSON.stringify(msg.args.profile)}：` +
                    `CLI 模式请用 STAGEFINCH_PROFILE=<目录> 隔离独立浏览器。`
                : `CLI/headless mode (STAGEFINCH_LAUNCH=1) does not support desktop profile=${JSON.stringify(msg.args.profile)}: ` +
                    `use STAGEFINCH_PROFILE=<dir> for isolated CLI browsers.`,
            });
            return;
          }
          const inner = `f${++seq}`;
          trackForwarded(inner, { conn, origId: msg.id, hostConn: null, profileId: "cli", sid: msg.session, isStatus: msg.tool === "status" }, msg.ttlMs);
          const frame = { type: "call", id: inner, tool: msg.tool, args: msg.args, session: msg.session };
          foregroundGuard().arm();
          if (msg.agent) frame.agent = msg.agent;
          if (msg.batchHint && typeof msg.batchHint === "object") {
            frame.batchHint = { stepIndex: msg.batchHint.stepIndex, isLast: msg.batchHint.isLast };
          }
          const trySend = () => !!(cdp && cdp.send(frame));
          if (!trySend()) {
            waitForBridge().then((ok) => {
              if (!forwarded.has(inner)) return;
              if (conn.destroyed) {
                dropForwarded(inner);
                return;
              }
              if (ok && trySend()) return;
              dropForwarded(inner);
              sendLine(conn, { type: "result", id: msg.id, ok: false, error: notReadyMessage() });
            });
          }
          return;
        }

        // 桌面模式：统一走 Owner 权威路由
        (async () => {
          const decision = await waitForRoute({
            tool: msg.tool,
            args: msg.args || {},
            sid: msg.session,
            envProfile: msg.envProfile || null,
            boundProfile: msg.boundProfile || null,
          });
          if (conn.destroyed) return;
          if (decision.action === "status-offline") {
            sendLine(conn, { type: "result", id: msg.id, ok: true, data: decision.data });
            return;
          }
          if (decision.action === "error") {
            sendLine(conn, { type: "result", id: msg.id, ok: false, error: decision.message });
            return;
          }
          if (decision.action === "status-aggregate") {
            const data = await runAggregatedStatus({
              hosts: decision.hosts,
              cpCfg: decision.cpCfg,
              sid: msg.session,
              agent: msg.agent || null,
              boundProfile: decision.boundProfile,
              timeoutMs: msg.ttlMs || CALL_TIMEOUT_MS,
            });
            if (!conn.destroyed) sendLine(conn, { type: "result", id: msg.id, ok: true, data });
            return;
          }
          const host = decision.host;
          const pid = effectiveHostId(host);
          const inner = `f${++seq}`;
          trackForwarded(
            inner,
            {
              conn,
              origId: msg.id,
              hostConn: host.conn,
              profileId: pid,
              sid: msg.session,
              isStatus: msg.tool === "status",
              bindOnSuccess: decision.bindOnSuccess,
              rawTabId: decision.rawTabId,
            },
            msg.ttlMs
          );
          const outArgs = stripAndNormalizeOutgoingArgs(msg.args, decision.rawTabId);
          noteSessionProfile(msg.session, pid);
          const frame = { type: "call", id: inner, tool: msg.tool, args: outArgs, session: msg.session };
          foregroundGuard().arm();
          if (msg.agent) frame.agent = msg.agent;
          if (msg.batchHint && typeof msg.batchHint === "object") {
            frame.batchHint = { stepIndex: msg.batchHint.stepIndex, isLast: msg.batchHint.isLast };
          }
          if (!sendLine(host.conn, frame)) {
            dropForwarded(inner);
            sendLine(conn, {
              type: "result",
              id: msg.id,
              ok: false,
              error: isZh()
                ? `PROFILE_OFFLINE: 写入配置文件 ${pid} 桥接失败`
                : `PROFILE_OFFLINE: failed to write to profile ${pid} bridge`,
            });
          }
        })().catch((e) => {
          if (!conn.destroyed) {
            sendLine(conn, { type: "result", id: msg.id, ok: false, error: String(e?.message || e) });
          }
        });
        return;
      }

      // 前台归还的**结果因**（附带 profileId 供 FG_TRACE 溯源）
      if (msg.type === "foreground-restore") {
        const entry = hostByConn.get(conn);
        foregroundGuard().confirm(entry ? { ...msg, profileId: effectiveHostId(entry) } : msg);
        return;
      }

      if (msg.type === "result") {
        const entry = hostByConn.get(conn);
        const pid = effectiveHostId(entry);
        const cpCfg = currentChromeProfilesConfig();
        const online = activeHosts({ includeProvisional: true });
        const multi = online.length >= 2;

        const f = dropForwarded(msg.id);
        if (f) {
          if (msg.ok) {
            recordOwnedNumericTabs(f.sid, pid, msg.data, msg.page);
            if (f.bindOnSuccess && f.sid && pid) sessionBindings.set(f.sid, pid);
            let outData = msg.data;
            if (f.isStatus && entry) outData = enrichSingleStatus(msg.data, entry, cpCfg, online);
            else if (multi && pid) outData = qualifyResultData(msg.data, pid, f.rawTabId);
            const outPage =
              multi && pid && msg.page && typeof msg.page.tabId === "number"
                ? { ...msg.page, tabId: qualifyTabId(pid, msg.page.tabId) }
                : msg.page;
            sendLine(f.conn, {
              ...msg,
              id: f.origId,
              data: outData,
              ...(outPage !== undefined ? { page: outPage } : {}),
              ...(pid ? { resolvedProfileId: pid } : {}),
            });
          } else {
            const errText = decorateHostError(msg.error, entry, cpCfg, multi);
            const outPage =
              multi && pid && msg.page && typeof msg.page.tabId === "number"
                ? { ...msg.page, tabId: qualifyTabId(pid, msg.page.tabId) }
                : msg.page;
            sendLine(f.conn, {
              ...msg,
              id: f.origId,
              error: errText,
              ...(outPage !== undefined ? { page: outPage } : {}),
              ...(pid ? { resolvedProfileId: pid } : {}),
            });
          }
          return;
        }

        const p = pending.get(msg.id);
        if (p) {
          cancelTargets.delete(msg.id);
          if (p.rawResult) {
            settle(msg);
            return;
          }
          if (msg.ok) {
            recordOwnedNumericTabs(p.sid, pid, msg.data, msg.page);
            if (p.bindOnSuccess && p.sid && pid) {
              sessionBindings.set(p.sid, pid);
              localSessionBindings.set(p.sid, pid);
            }
            let outData = msg.data;
            if (p.isStatus && entry) outData = enrichSingleStatus(msg.data, entry, cpCfg, online);
            else if (multi && pid) outData = qualifyResultData(msg.data, pid, p.rawTabId);
            const outPage =
              multi && pid && msg.page && typeof msg.page.tabId === "number"
                ? { ...msg.page, tabId: qualifyTabId(pid, msg.page.tabId) }
                : msg.page;
            settle({
              ...msg,
              data: outData,
              ...(outPage !== undefined ? { page: outPage } : {}),
              ...(pid ? { resolvedProfileId: pid } : {}),
            });
          } else {
            const errText = decorateHostError(msg.error, entry, cpCfg, multi);
            const outPage =
              multi && pid && msg.page && typeof msg.page.tabId === "number"
                ? { ...msg.page, tabId: qualifyTabId(pid, msg.page.tabId) }
                : msg.page;
            settle({
              ...msg,
              error: errText,
              ...(outPage !== undefined ? { page: outPage } : {}),
              ...(pid ? { resolvedProfileId: pid } : {}),
            });
          }
          return;
        }
        settle(msg);
      }
    }, () => !authed);

    const gone = () => {
      if (kind === "host") {
        const entry = hostByConn.get(conn);
        hostByConn.delete(conn);
        let pid = null;
        let lbl = "";
        if (entry) {
          if (entry.provisionalTimer) {
            clearTimeout(entry.provisionalTimer);
            entry.provisionalTimer = null;
          }
          pid = effectiveHostId(entry);
          const cpCfg = currentChromeProfilesConfig();
          lbl = effectiveLabel(entry, cpCfg);
          if (hosts.get(entry.key) === entry) hosts.delete(entry.key);
          if (pid && !entry.provisional) {
            recentlyDisconnected.set(pid, { at: Date.now(), label: lbl });
            const cutoff = Date.now() - RECENT_DISCONNECT_MS;
            for (const [k, v] of recentlyDisconnected) if (v.at < cutoff) recentlyDisconnected.delete(k);
          }
        }
        const zh = isZh();
        const tag = lbl && pid && lbl !== pid ? (zh ? `「${lbl}」(${pid})` : `"${lbl}" (${pid})`) : pid || "";
        const why = tag
          ? zh
            ? `PROFILE_OFFLINE: 配置文件 ${tag} 桥接中断（未自动切换到其他配置文件）`
            : `PROFILE_OFFLINE: profile ${tag} bridge disconnected (did not switch to another profile)`
          : zh
            ? "浏览器桥接中断"
            : "Browser bridge disconnected";
        failCallsForHostConn(conn, why);
        wakeHostWaiters();
        scheduleClusterBroadcast();
      } else if (kind === "peer") {
        peers.delete(conn);
        for (const [inner, f] of [...forwarded]) if (f.conn === conn) dropForwarded(inner);
      }
    };
    conn.on("error", gone);
    conn.on("close", gone);
  }

  // ------------------------------------------------------------------ 从的职责

  /** 「握手没走完」只报一次：抢占者赖着不走的话，每 10s 一段长文案会把 stderr 刷爆 */
  let handshakeWarned = false;

  function becomePeer() {
    const conn = net.connect(ENDPOINT);
    // 被主以「令牌不对」断开过。记着它，别再回去重连——见下面 gone()
    let rejected = false;
    // 对面回的反向证明对不上 = 占着这个端点的不是主。管道被抢占就长这样
    let impostor = false;
    const cnonce = handshakeNonce();
    let greeted = false; // hello 已经发出去了
    let provedWith = null; // 作答时用的主随机数；走老握手时为 null
    let verified = false; // 对面证明了它握着同一份令牌

    /**
     * 打招呼。
     *
     * snonce 有值 = 质询-应答，令牌不上线；为 null = 退回老握手，明文带令牌。
     * **退回只在 unix socket 上允许**（LEGACY_TOKEN_HELLO_OK）：那条路径在 0700 目录里，
     * 别人建不出来，明文过线不多送任何东西；管道名谁都能抢先建出来，发过去就是白送。
     */
    const greet = (snonce) => {
      if (greeted || conn.destroyed) return;
      greeted = true;
      provedWith = snonce || null;
      // version 两条握手路都要带（质询-应答和退回老握手共用这一个对象）：主靠它决定
      // 要不要让位（见 maybeYieldTo）。<0.55 的从不报这个字段，那时主一律不让位。
      const frame = { type: "hello", role: "peer", pid: process.pid, version: BRIDGE_VERSION };
      if (snonce) {
        frame.nonce = cnonce;
        frame.proof = handshakeProof(authToken(), "client", snonce, cnonce);
      } else {
        frame.token = authToken();
      }
      sendLine(conn, frame);
    };

    /**
     * 握手算不算走完了。
     * 管道上必须拿到反向证明才算；unix socket 上「把 hello 发出去了」就算——
     * 那边可能是个不会出题的旧版本主，而那条路径本来就没有抢占问题。
     */
    const shook = () => greeted && (verified || LEGACY_TOKEN_HELLO_OK);
    const hs = setTimeout(() => {
      if (shook()) return;
      if (!handshakeWarned) {
        handshakeWarned = true;
        process.stderr.write(
          `[stagefinch] ${HANDSHAKE_TIMEOUT_MS}ms 内没能完成桥接握手：对面没出题、也没证明它握着同一份令牌。` +
            `令牌一个字节都没发出去。` +
            (ENDPOINT_IS_PIPE
              ? `如果有别的进程抢占了 ${ENDPOINT} 这个管道名，看到的就是这个样子（管道名可预测，谁先建谁独占）；`
              : "") +
            `也可能只是对面是旧版本——把两边升到同一版再试。\n`
        );
      }
      conn.destroy();
    }, HANDSHAKE_TIMEOUT_MS);
    hs.unref?.();

    conn.on("connect", () => {
      role = "peer";
      upstream = conn;
      peerShook = shook; // 这条连接的握手进度，给 bridgeReady() 用
      wakeRoleWaiters();
      // 不再一连上就把令牌推出去。等主出题；只有 unix socket 上才允许等不到就退回老握手
      if (LEGACY_TOKEN_HELLO_OK) {
        const t = setTimeout(() => greet(null), LEGACY_HELLO_WAIT_MS);
        t.unref?.();
      }
    });

    readLines(
      conn,
      (msg) => {
      if (msg.type === "challenge") {
        if (typeof msg.nonce === "string" && msg.nonce) greet(msg.nonce);
        return;
      }
      if (msg.type === "welcome") {
        // 走老握手时没有反向证明这回事，别把「旧版本的主」误判成抢占者。
        // （unix socket 上还有一种时序：题来晚了、我们已经按老握手发过 token，
        //   这时主回的 welcome 是按空 cnonce 算的，用我们的 cnonce 去比必然不等。）
        if (!provedWith) return;
        verified =
          typeof msg.proof === "string" &&
          timingSafeEqualStr(msg.proof, handshakeProof(authToken(), "server", provedWith, cnonce));
        if (!verified) {
          impostor = true;
          conn.destroy();
        }
        return;
      }
      // 「令牌不对」的拒绝帧必须排在下面那道 verified 闸**前面**。
      //
      // 主是在第一行 hello 就把这条连接判掉的，此后一个 welcome 都不会发——也就是说
      // 管道上 verified 永远置不上，闸在前面的话这一帧被原样丢掉：rejected 置不上、
      // gone() 里那条「不再重连」的路走不到，于是每 500ms 重连一次到永远，日志只报一次。
      // 放它进来的代价只有「抢占者可以让我们停止重连」——而抢占者本来就能靠反向证明
      // 对不上（impostor）达到同样效果，没有多让出任何东西。
      if (msg.type === "error" && msg.code === "unauthorized") {
        rejected = true;
        // 走 stderr：stdout 是 JSON-RPC 通道，写一个字进去就把协议弄坏了
        process.stderr.write(`[stagefinch] 桥接认证失败：${msg.message || "unauthorized"}\n`);
        return;
      }
      // 管道上：没验明正身之前，对面发什么都不算数。少了这一道，抢占者虽然拿不到令牌，
      // 却能一直往这条连接上灌假 result——模型会把它当成浏览器的回话。
      if (ENDPOINT_IS_PIPE && !verified) return;
      // 主转下来的扩展 hello（连上时补发一帧，之后扩展每次重连再转一帧）。
      // 旧版本的主不会转，那时这里永远收不到——所以「未知」的措辞要点破这一种
      if (msg.type === "hello" && msg.role === "extension") {
        if (typeof msg.version === "string") {
          extHelloVersion = msg.version;
          onExtensionVersion?.(msg.version);
        }
        if (typeof msg.bootedAt === "number") extBootedAt = msg.bootedAt;
        return;
      }
      if (msg.type === "cluster-state") {
        latestClusterState = msg;
        if (Array.isArray(msg.profiles) && msg.profiles.length > 0) {
          const primary = msg.profiles.find((p) => p.isDefault) || msg.profiles[0];
          if (primary?.version && !extHelloVersion) {
            extHelloVersion = primary.version;
            onExtensionVersion?.(primary.version);
          }
          if (typeof primary?.bootedAt === "number" && !extBootedAt) extBootedAt = primary.bootedAt;
        }
        return;
      }
      // 主主动让位：它已经停了 listen、把手上在飞的调用排空了，端点这会儿是空的。
      // 立刻断开回去竞争——gone() 里那 500ms 是给「主崩了」用的，这里等它纯属白等。
      if (msg.type === "yield") {
        yielded = true;
        process.stderr.write(
          `[stagefinch] 主会话（v${msg.from || "?"}）把桥接端点让给本进程（v${BRIDGE_VERSION}），正在接管\n`
        );
        conn.destroy();
        return;
      }
      if (msg.type === "result") settle(msg);
      },
      // 管道上验明正身之前，对面是「可能的抢占者」：不给换行的字节流不该能一直堆到
      // 握手死线（四条入站缓冲里这条原来是唯一没封顶的）。只限管道——unix 上对面若是
      // 旧版本的主，verified 永远不会置位，而正常 result 帧可以远大于这个上限
      () => ENDPOINT_IS_PIPE && !verified
    );

    let done = false;
    // 主发过 yield：这条连接是被让位断的，不是主崩了
    let yielded = false;
    const gone = () => {
      if (done) return;
      done = true;
      clearTimeout(hs);
      if (upstream === conn) {
        upstream = null;
        role = null;
        failAllPending(isZh() ? "与主会话的连接断开" : "Disconnected from primary session");
      }
      conn.destroy();
      // 令牌对不上的话，重连一万次也还是对不上。这种情况下的重试循环最难查：
      // 表面上只是「浏览器没连上」，日志里一片安静，实际是两边读的不是同一份令牌
      // （比如一边被指到了别的 AGENT_IN_CHROME_SOCK）。所以只报一次、就地停住。
      if (rejected) {
        process.stderr.write(
          "[stagefinch] 不再重连。两边读的多半不是同一份令牌：核对 STAGEFINCH_SOCK，" +
            "或删掉令牌文件后重启所有会话。\n"
        );
        return;
      }
      // 反向证明对不上：占着这个端点的进程拿不出令牌，它不是主。继续重连只会一遍遍
      // 撞上同一个抢占者，而且每撞一次都给它一次机会。就地停住、把话说明白。
      if (impostor) {
        process.stderr.write(
          `[stagefinch] 桥接端点 ${ENDPOINT} 被一个拿不出令牌的进程占着，已停止连接（令牌没有发出去）。` +
            `Windows 的管道名可预测、谁先建谁独占——请检查是不是有别的进程抢在前面，` +
            `或者只是另一个装了旧版本的会话。确认干净之后重启所有会话。\n`
        );
        return;
      }
      // 主主动让位：端点这会儿已经空出来了，立刻回去竞争。走的仍然是这条现成的自愈路
      // （没参与让位的那些从会话也走它，只是它们要等那 500ms）
      if (yielded) return void startBridge();
      // 主可能退出了，回去重新竞争
      setTimeout(startBridge, 500);
    };
    conn.on("error", gone);
    conn.on("close", gone);
  }

  // ---------------------------------------------------------- 版本感知的让位

  /**
   * 正在让位（已经停了 accept，在排空在飞的调用）。
   * 置上之后不再受理第二次：中途再让一次会把已经 close 的 server 再 close 一遍，
   * 也会给两个从各发一帧 yield —— 那是当场选出两个主。
   */
  let yielding = false;
  /**
   * 一个进程最多让几次位。
   *
   * 防的是**乒乓**：让完位我们自己也回去竞争，万一抢回了端点，对面又连上来报一个更新的
   * 版本，就会一路让下去。正常路径上让一次就到位（新主是更新的版本，它不会再让给我们），
   * 3 次是给「同时起了好几个不同版本」留的余量，到顶就老老实实当主，多一跳转发而已。
   */
  const YIELD_MAX = 3;
  const YIELD_COOLDOWN_MS = (() => {
    const raw = Number(readEnv("TEST_YIELD_COOLDOWN_MS"));
    return Number.isFinite(raw) && raw >= 50 ? Math.round(raw) : 30_000;
  })();
  let yieldsDone = 0;
  let lastYieldAt = 0;
  /**
   * 排空在飞调用最多等多久。超了就直接让位。
   *
   * 卡在这里的代价不对称：这个进程此刻既停了 accept 又还占着 host 连接，是整条桥上
   * 唯一能干活的人；而放弃排空最多让那一次调用走它自己的 CALL_TIMEOUT_MS 兜底。
   */
  const YIELD_DRAIN_MS = 5000;
  /** 让位之后隔多久自己回去竞争：给新主留出 bind 的时间，免得被我们抢回去 */
  const YIELD_REJOIN_MS = 750;

  /*
   * 从会话报了版本，主决定要不要把桥接端点让给它。
   * 判据只有一条：从**严格**比主新才让；同版本、更旧、没报版本一律不让，
   * 失败方向是「认不出就不让位」。
   * 只在桌面 / native-host 模式让位（!CDP_MODE）：CDP 模式下工具层与会话账本都在主进程内存里，
   * 交出端点等于把账本丢了。
   */
  /**
   * 从会话报了版本，主决定要不要把桥接端点让给它。
   *
   * **为什么需要**：socket 的主是「先起的那个进程」，跟版本没关系。升级安装之后，先起的
   * 老 server 继续当主，新版本的从会话发过来的新帧类型被老主静默丢掉——它的 readLines
   * 里没有那个分支，帧就地消失，两边都不报错。0.55 的 `foreground-restore` 是第三次撞上，
   * 症状每次都一样：`npm test` 全绿，真机上新功能完全不生效，只能靠人 kill 老主。
   *
   * **判据只有一条**：从**严格**比主新才让。同版本不让（否则同版本的进程互相让个没完）、
   * 从更旧不让、对方没报版本（<0.55 的从）不让。失败方向是「认不出就不让位」。
   *
   * **只在桌面/native-host 模式让位**（`!CDP_MODE`）：CDP 模式下工具层（sw.js）跑在主
   * 进程里，会话账本（谁占着哪张标签页、谁在忙、组归属）就在那份 import 的内存里，跟着
   * 进程走；把端点交出去等于把账本丢了，新主起的是一份空账本，用户看到的是所有标签页
   * 认领关系凭空消失。桌面模式下工具层在扩展里，账本在 `chrome.storage.session`，
   * 换主不丢——所以只有这一边让得起。
   */
  function maybeYieldTo(conn, version) {
    if (CDP_MODE) return;
    if (role !== "owner" || yielding) return;
    const now = Date.now();
    if (lastYieldAt && now - lastYieldAt >= YIELD_COOLDOWN_MS) {
      yieldsDone = 0;
    }
    if (yieldsDone >= YIELD_MAX) return;
    if (!isNewerVersion(version, BRIDGE_VERSION)) return;
    yielding = true;
    yieldsDone++;
    lastYieldAt = now;
    yieldTo(conn, version).catch((e) => {
      // 让位路上任何一步出岔子都不能把这个进程变成「既不是主也不是从」的孤儿
      // （startBridge 的 EEXIST 注释里记着那次事故：进程活着、没有桥接、再没有任何
      // 东西会把它拉回竞争，每一次调用都回「还没就绪」，等多久都不会好）。
      // 兜住之后无论走到哪一步，都把状态清干净再回竞争。
      process.stderr.write(`[stagefinch] 让位过程出错，回去重新竞争：${String(e?.message || e)}\n`);
      rejoinAfterYield();
    });
  }

  /** 让位的收尾：把自己彻底变回「谁都不是」，然后回去竞争。多叫无害 */
  function rejoinAfterYield() {
    role = null;
    upstream = null;
    ownsSocket = false; // cleanup 里那句 unlink 只许删自己 bind 的那个；端点已经不是我们的了
    server = null; // close 过的 net.Server 不再复用：下一轮竞争重新建，监听器也只挂一次
    yielding = false;
    const t = setTimeout(() => {
      if (role === null) startBridge();
    }, YIELD_REJOIN_MS);
    t.unref?.();
  }

  /**
   * 让位的时序（每一步都不能让正在跑的会话察觉到）：
   *   ① 停 accept —— server.close() 只停 listen，已有的 host / 从连接原封不动；
   *   ② 排空在飞的调用（pending + forwarded），期间照常收发；
   *   ③ 给新主那条连接发一帧 yield，让它**立刻**回去竞争，而不是干等重连节拍；
   *   ④ 断 host（1s 内自己重拨到新主）和其余从（走它们现成的 gone() 自愈）；
   *   ⑤ 自己转从。
   */
  async function yieldTo(conn, theirVersion) {
    process.stderr.write(
      `[stagefinch] 桥接让位：本进程 v${BRIDGE_VERSION}，连上来的会话 v${theirVersion}（更新）。` +
        `停止接新连接，排空在飞的调用后把端点交给它。\n`
    );
    // ① unix socket 的文件由 libuv 在 close 时 unlink 掉，**绝不能自己再 unlink 一次**：
    //    那一下删掉的会是新主刚建出来的那个（这正是 startBridge 里探活那段防的事故）。
    try {
      server && server.close();
    } catch {}
    // ② 排空。pending 是本进程自己发出的，forwarded 是替别的从代发的，两边都要有结果
    const deadline = Date.now() + YIELD_DRAIN_MS;
    while ((pending.size || forwarded.size) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    if (pending.size || forwarded.size) {
      process.stderr.write(
        `[stagefinch] 让位排空超时（${YIELD_DRAIN_MS}ms）：还有 ${pending.size + forwarded.size} 条在飞的调用，仍然让位\n`
      );
    }
    // ③ 新主收到这一帧就断开重连去抢端点（见 becomePeer 里的 yield 分支）
    sendLine(conn, { type: "yield", from: BRIDGE_VERSION, to: theirVersion, pid: process.pid });
    // 让那一帧冲出去再断连接：destroy() 会把还没写出去的字节丢掉
    await new Promise((r) => setTimeout(r, 30));
    // ④ 交出去：断掉全部已连的 Chrome 配置文件 host 与全部 peer，让它们 1s 内重连到新主
    for (const h of hostByConn.values()) {
      if (h.provisionalTimer) {
        clearTimeout(h.provisionalTimer);
        h.provisionalTimer = null;
      }
    }
    for (const c of [...hostByConn.keys()]) {
      try {
        c.destroy();
      } catch {}
    }
    hosts.clear();
    hostByConn.clear();
    for (const [pingId, hp] of [...hostPings]) {
      clearTimeout(hp.timer);
      hostPings.delete(pingId);
      hp.resolve(false);
    }
    for (const c of [...peers]) {
      try {
        c.destroy();
      } catch {}
    }
    peers.clear();
    for (const [inner] of [...forwarded]) dropForwarded(inner);
    cancelTargets.clear();
    failAllPending(
      isZh()
        ? "桥接已让位给更新版本的会话，请重试"
        : "Bridge yielded to a newer Stagefinch session; please retry"
    );
    // ⑤ 自己转从
    rejoinAfterYield();
  }

  // -------------------------------------------------------------------- 竞争

  let server = null;
  /**
   * 一轮竞争里「清掉死 socket 再抢」最多试几次。
   *
   * 没有上限的话，两个进程可以互相 unlink 对方刚建好的 socket 无限对抗下去。
   * 超了就当从：多一跳转发而已，而没有桥接的孤儿进程是彻底不能用。
   */
  const BIND_MAX_TRIES = 5;
  let bindTries = 0;
  /**
   * 认定「这是崩溃残留的死文件」之前，要连着探活失败几次、每次间隔多久。
   *
   * 活着的主在 accept 起来之后是**毫秒级**就能连上的，所以几十毫秒 × 几次足够把
   * 「正在 bind 与 listen 之间的活主」和「真尸体」分开；而判错的代价是不对称的：
   * 多等 150ms 只是启动慢一点，错删活主的 socket 会直接选出第二个主。
   */
  const PROBE_MAX_TRIES = 4;
  const PROBE_GAP_MS = 50;

  function recordSocketPathTooLong() {
    const n = Buffer.byteLength(SOCK);
    const maxBytes = process.platform === "darwin" ? 104 : 108;
    socketPathError = { sockPath: SOCK, bytes: n, maxBytes };
    logErr(
      isZh()
        ? `socket 路径过长（${n} 字节，上限 ${maxBytes}）：${SOCK}。` +
            `用 STAGEFINCH_SOCK 指到一个短路径，例如 STAGEFINCH_SOCK=$HOME/.sf/s（别用 /tmp——令牌目录跟着 socket 走，不能放进世界可写的目录）`
        : `Unix socket path too long (${n} bytes, limit ${maxBytes}): ${SOCK}. ` +
            `Set STAGEFINCH_SOCK=$HOME/.sf/s (never /tmp — the auth token directory follows the socket)`
    );
    wakeRoleWaiters();
    wakeHostWaiters();
  }

  function startBridge() {
    if (role === "owner") return;
    bindTries = 0; // 每一轮竞争各自计数（主退出后从会重新回到这里）
    // Unix domain socket 的 sockaddr_un.sun_path 有硬长度上限（macOS 104 字节、Linux 108 字节，含末尾 NUL）。
    // Node 24（libuv 1.50+）走 uv_pipe_bind2 会报 EINVAL，但 Node 22（libuv 1.48）走 uv_pipe_bind
    // 可能静默截断路径而不报 EINVAL；在 ensureDataDir / server.listen 前主动校验，确保各 Node 版本行为一致。
    if (!ENDPOINT_IS_PIPE) {
      const maxBytes = process.platform === "darwin" ? 104 : 108;
      if (Buffer.byteLength(SOCK) >= maxBytes) {
        recordSocketPathTooLong();
        return;
      }
    }
    // 0700，而且老目录（0755）也会被收紧：同机器上的别的用户不该能进来 connect 这条 socket
    // （Windows 上这层由令牌承担，见 bridgeEndpoint 注释；令牌目录本身仍要建出来）
    ensureDataDir(dataDirFor(SOCK));

    if (!server) {
      server = net.createServer(onIncoming);
      // listen 成功之后要做的那几件事挂在这里，**只挂一次**。
      //
      // 以前写成 `server.listen(ENDPOINT, cb)`：那等于每次都 once("listening", cb)，
      // 而失败的那次（EADDRINUSE→当从）根本不会触发，回调就留在监听器表里。
      // 「主退出→重新竞争→又当从」来回几轮之后终于抢到时，累积的回调会一起跑——
      // CDP 模式下那是**连着起好几个浏览器**。顺带补上另一个洞：错误分支里重试的那次
      // `server.listen(ENDPOINT)` 没带回调，走那条路抢到 socket 的进程从来没执行过
      // 这段（不改 socket 权限、不起 CDP），现在两条路都走得到。
      server.on("listening", onListening);
      // 连接数上限：Node 在超限时直接 destroy 新连接，onIncoming 都不会被调用——
      // 这一道排在我们自己的握手超时之前，是最省事的兜底。理由见 MAX_BRIDGE_CONNS
      server.maxConnections = MAX_BRIDGE_CONNS;
      server.on("error", (e) => {
        // unix socket 的路径有长度硬上限（macOS 104 字节、Linux 108），超了内核直接 EINVAL。
        // 不抛未捕获异常杀进程：降级成 socketPathError 状态，让 initialize / tools/list 正常响应，
        // 工具调用时再返回结构化、可操作的错误提示。
        if (e.code === "EINVAL" || (!ENDPOINT_IS_PIPE && e.code === "ENAMETOOLONG")) {
          recordSocketPathTooLong();
          return;
        }
        // EADDRINUSE 和 EEXIST 是**同一件事的两种报法**：这条路径上已经有东西了。
        // 前者是第一次 bind 就撞上已有的 socket；后者出现在「我们刚 unlink 完、正要重新
        // listen」的那一瞬被别人抢先建出来时——多个进程同时冷启动同一份 profile 必然互撞。
        //
        // 以前只认 EADDRINUSE，EEXIST 直接往外抛。抛出去被最外层兜底接住，进程活了下来，
        // 却**既不是主也不是从**：没有桥接，而且再没有任何东西会把它拉回竞争。此后每一次
        // 调用都回「自启的浏览器还没就绪」，等多久都不会好——它不是慢，是永远不会好。
        // e2e:concurrency 的 F 节（6 个进程同时冷启动一份干净 profile）实测约四轮一次撞上，
        // 现场就是失败进程的 stderr 里那句 `listen EEXIST` 的栈。
        if (e.code !== "EADDRINUSE" && e.code !== "EEXIST") throw e;
        if (++bindTries > BIND_MAX_TRIES) return becomePeer();
        // 探活：连得上就是有主，当从；连不上才考虑是崩溃残留的死文件。
        //
        // **一次连不上不算数**，必须连着探几次都失败才认定它是尸体。因为主可能正处在
        // bind 与 listen 之间——文件已经出现、还没开始 accept，这个窗口只有毫秒级，
        // 但几个进程同时冷启动时必然有人撞进去。把它当死文件 unlink 掉的后果是
        // **把一个活着的主的 socket 删了**：它自己还以为是主，后来的人却连不到它，
        // 于是又选出一个主。多主之后每个都会去起浏览器，管道模式下除了抢到冷启动锁的
        // 那一个，其余全报「这个 profile 上另一个进程正在起浏览器」。
        // 实测（6 个进程同时冷启动，30 轮）就是这么塌的。
        let probeTries = 0;
        const probe = () => {
          const c = net.connect(ENDPOINT);
          c.on("connect", () => {
            c.destroy();
            becomePeer(); // 已有主，当从
          });
          c.on("error", () => {
            c.destroy();
            if (++probeTries < PROBE_MAX_TRIES) return setTimeout(probe, PROBE_GAP_MS);
            // 命名管道随最后一个持有句柄的进程消失，没有「崩溃残留的死文件」这回事：
            // EADDRINUSE 却连不上，只能是主正好在退出的路上——直接重试 listen 即可，
            // unlink 无从谈起（管道不在文件系统里）。
            if (!ENDPOINT_IS_PIPE) {
              try {
                fs.unlinkSync(SOCK);
              } catch {}
            }
            server.listen(ENDPOINT);
          });
        };
        probe();
      });
    }

    server.listen(ENDPOINT);
  }

  /** 抢到桥接端点之后做的事（listen 成功时触发，见 startBridge 里的注册） */
  function onListening() {
    role = "owner";
    ownsSocket = true;
    wakeRoleWaiters();
    // socket 是按 umask 建出来的（通常 0755），谁都 connect 得上。这一下必须**紧挨着**
    // listen 成功做：中间隔一个 await，那段时间里别人就能连上来了。
    // 令牌是第二道，但第一道能挡掉的（别的用户）就别放进来。
    // （命名管道没有文件权限可收，这一道整个由令牌顶上——见 bridgeEndpoint 注释）
    if (!ENDPOINT_IS_PIPE) {
      try {
        fs.chmodSync(SOCK, 0o600);
      } catch {}
    }
    // 顺手把令牌建出来：等第一条连接进来才建，那一瞬要读盘/写盘，握手会莫名多几十毫秒
    try {
      authToken();
    } catch (e) {
      process.stderr.write(`[stagefinch] 建不出桥接令牌：${String(e?.message || e)}\n`);
    }
  }

  /** 起 CDP 模式的桥接（只有 socket 的主才调） */
  function startCdpMode() {
    if (cdp || cdpStarting) return;
    cdpStarting = true;
    import("./cdp/bridge.mjs")
      .then(({ startCdpBridge }) =>
        startCdpBridge({
          onFrame: (msg) => {
            // CLI 模式下 sw.js 就在本进程里，那一帧走 shim 的 connectNative 通道回来
            if (msg?.type === "foreground-restore") return void foregroundGuard().confirm(msg);
            if (msg?.type !== "result") return;
            const enrichCliStatus = (data) => {
              if (!data || typeof data !== "object" || Array.isArray(data)) return data;
              const held = Array.isArray(data.tabs) ? data.tabs : [];
              const other = Array.isArray(data.otherSessions) ? data.otherSessions : [];
              return {
                ...data,
                defaultProfileId: null,
                defaultOnline: false,
                offlineDefault: null,
                activeProfile: "cli",
                profiles: [
                  {
                    profileId: "cli",
                    label: "CLI",
                    note: "",
                    isDefault: true,
                    legacy: false,
                    browser: cdp?.info?.kind || "Chrome",
                    version: cdp?.version || version,
                    extensionLoadedAt: formatBootedAt(processStartedAt),
                    openTabCount: data.openTabCount ?? 0,
                    activeSessions: (held.length > 0 ? 1 : 0) + other.length,
                    heldTabs: held,
                    tabCount: held.length,
                    otherSessions: other,
                    cookieAsks: 0,
                  },
                ],
              };
            };
            // 代发的结果要换回发起方的 id 送还，剩下的才是本进程自己的调用
            const f = dropForwarded(msg.id);
            if (f) {
              const outData = msg.ok && f.isStatus ? enrichCliStatus(msg.data) : msg.data;
              sendLine(f.conn, { ...msg, id: f.origId, data: outData });
              return;
            }
            const p = pending.get(msg.id);
            if (p && msg.ok && p.isStatus) {
              settle({ ...msg, data: enrichCliStatus(msg.data) });
              return;
            }
            settle(msg);
          },
        })
      )
      .then(
        (h) => {
          cdp = h;
          cdpStarting = false;
          // 浏览器那头断了只记一笔，**不在这里拉起**：恢复放到下一次工具调用（waitForBridge）。
          // 断连分不出「崩了」和「用户 `cli-browser.mjs --stop` 主动收了」——后者是明说
          // 不要这个浏览器，server 转头又起一个等于不听话（e2e:concurrency 的 C1 节就守着
          // 「收掉 B 之后 B 的浏览器没了」）。惰性拉起两头都对：真崩了，下一次调用照样在
          // 宽限期里等到新浏览器；主动收了，没人调用就一直不起。代价只是那次调用多等一个
          // 冷启动（1~2s），而不是省下它。
          h.onLost(() => {
            process.stderr.write("[stagefinch] 浏览器退出了，下一次工具调用时重新拉起\n");
          });
          // 从会话多半在浏览器起来之前就连上了（起浏览器要 1~2s），那时补发不出东西
          for (const c of peers) sendExtHello(c);
        },
        (e) => {
          // 起不来不能让整个 server 死掉：MCP 客户端只会看到 Connection closed，
          // 什么线索都没有。留着进程，把原因原样报进每一次工具调用。
          cdpStarting = false;
          cdpError = String(e?.message || e);
          process.stderr.write(`[stagefinch] 自启浏览器失败：${cdpError}\n`);
        }
      );
  }

  /**
   * 浏览器退出后在本进程内把它拉回来。
   *
   * 桌面模式里 host 断了会自动重拨，CLI 模式原来却只能让人重启 MCP server——两条传输层
   * 对「浏览器侧断了」的处理不一致，而用户看到的是同一件事。现在两边都自愈（2026-09-03）。
   *
   * 能自愈的关键在 shim 换绑（cdp/chrome-shim.mjs 的 rebind）：工具层 sw.js 是 ESM，
   * 一个进程只 import 得了一次，所以不能重建 shim，只能换掉 shim 脚下的浏览器。
   *
   * 只在 waitForBridge 里触发（惰性）：断连那一刻不拉起，原因见 startCdpMode 里 onLost
   * 那段——断连分不出真崩和用户主动 --stop，后者不该被 server 顶回来。自己防重入，多叫无害。
   * 恢复期间的工具调用会在 waitForBridge 的宽限期里等到新浏览器就位（多一个 1~2s 冷启动），
   * 多数情况下调用方察觉不到；等不及的拿到 notReadyMessage 那句「正在重新拉起，稍后重试」。
   */
  function recoverCdp() {
    if (!CDP_MODE || role !== "owner" || !cdp || cdpRecovering || cdp.ready()) return;
    cdpRecovering = true;
    // 上一次的失败原因不能留着：它会盖住「正在重新拉起」那句，让人以为还是老毛病
    cdpError = null;
    const t0 = Date.now();
    cdp.reconnect().then(
      () => {
        cdpRecovering = false;
        process.stderr.write(`[stagefinch] 浏览器退出了，已重新拉起（${Date.now() - t0}ms）\n`);
        // 新的工具层实例（同一个 sw.js，换了脚下的浏览器）要让从会话知道
        for (const c of peers) sendExtHello(c);
      },
      (e) => {
        // 失败不锁死：把原因原样报进工具调用，下一次调用会再试一遍。
        cdpRecovering = false;
        cdpError = String(e?.message || e);
        process.stderr.write(`[stagefinch] 浏览器重新拉起失败：${cdpError}\n`);
      }
    );
  }

  /**
   * 告诉扩展「本会话的 server 退了」。扩展只把组标成休眠（💤），不动标签页——
   * server 退出 ≠ 对话结束（客户端会闲置回收再拉起），sid 绑的是父进程所以拉起后
   * 还认得回来；真正的回收在扩展侧宽限期（15 分钟无新调用）之后。
   * 发一次就够；发不出去（桥接本来就断着）无所谓，扩展侧的手动清理是兜底。
   */
  let sessionEndSent = false;
  function sendSessionEnd() {
    if (sessionEndSent || _sessionId === null) return;
    sessionEndSent = true;
    const frame = { type: "session-end", session: _sessionId };
    try {
      if (role === "owner") {
        if (CDP_MODE) cdp && cdp.send(frame);
        else routeSessionControlFrame(_sessionId, frame, { matchPrefix: true });
      } else if (upstream) {
        sendLine(upstream, frame);
      }
    } catch {}
  }

  /** 扩展在 hello 里报的版本（桌面模式）。CDP 模式的主：工具层就在本进程，看 cdp.version */
  let extHelloVersion = null;
  /** 扩展那个 SW 实例是什么时候起来的（= 那份代码是什么时候从磁盘读进来的） */
  let extBootedAt = null;
  /** 主：最近一帧扩展 hello，转发给从会话用（形状原样，从那边按 hello 处理） */
  let lastExtHello = null;
  let versionMismatchSaid = false;
  /**
   * 工具层自报家门的那一帧，主发给从会话用。
   *
   * CDP 模式下没有扩展、也没有这一帧：工具层是主进程里 import 的 sw.js，
   * 版本就是本进程的，加载时刻就是本进程起来的时刻。按同一个形状造一份，
   * 从会话那头两种模式就不用各认一套。
   */
  function extHelloSnapshot() {
    if (CDP_MODE) return cdp ? { type: "hello", role: "extension", version: cdp.version, bootedAt: processStartedAt } : null;
    return lastExtHello;
  }
  function sendExtHello(conn) {
    const hello = extHelloSnapshot();
    if (hello) sendLine(conn, hello);
  }
  /** 只有 CDP 模式的**主**手里是本进程的工具层；从会话（两种模式）都只能听主转下来的那一帧 */
  function toolLayerIsLocal() {
    return CDP_MODE && role === "owner";
  }
  /** 工具层版本，两条传输层各有来处 */
  function toolLayerVersion() {
    return toolLayerIsLocal() ? cdp?.version || null : extHelloVersion;
  }
  /** 拿不到版本时说清楚是哪一种拿不到——笼统一句会把排查引到错的方向上去 */
  function toolLayerUnknown() {
    const zh = isZh();
    if (socketPathError) return zh ? "(未知：socket 路径过长)" : "(unknown: bridge socket path too long)";
    if (CDP_MODE) {
      return role === "owner"
        ? zh
          ? "(未知：自启的浏览器还没就绪)"
          : "(unknown: managed browser is not ready yet)"
        : zh
          ? "(未知：还没连上主会话，拿不到它那份工具层的版本)"
          : "(unknown: not connected to primary session yet)";
    }
    if (role === "peer") {
      return zh
        ? "(未知：主会话没把扩展的 hello 转下来——多半是主的版本比这个进程旧)"
        : "(unknown: primary session did not forward extension hello — primary may be running an older version)";
    }
    return zh
      ? "(未知：扩展还没连上，或版本太旧没在 hello 里报)"
      : "(unknown: extension not connected yet, or an older extension did not report its version)";
  }
  /** 工具层这份代码的加载时刻，人话形式；CDP 模式的主，工具层就是本进程 */
  function toolLayerBootedAt() {
    const at = toolLayerIsLocal() ? processStartedAt : extBootedAt;
    if (!at) return toolLayerUnknown();
    return formatBootedAt(at);
  }
  /**
   * minor 不一致时给模型的一句话，整个进程只说一次（复用 update-notice 的「追加在
   * 成功返回值尾部」机制）。目的不是让模型去修，是让它把「工具行为对不上」归因到
   * 版本而不是「工具坏了」，并有一句能转告用户的话。
   */
  function parseSemver3(v) {
    const core = String(v || "").trim().split(/[-+]/)[0];
    const parts = core.split(".");
    if (parts.length < 2 || parts.some((p) => !/^\d+$/.test(p))) return null;
    return [Number(parts[0]), Number(parts[1]), Number(parts[2] ?? 0)];
  }
  function versionMismatchNotice() {
    if (versionMismatchSaid) return null;
    const ext = toolLayerVersion();
    if (!ext) return null;
    const sv = parseSemver3(version);
    const ev = parseSemver3(ext);
    if (sv && ev ? sv[0] === ev[0] && sv[1] === ev[1] && sv[2] === ev[2] : String(version).trim() === String(ext).trim()) {
      return null;
    }
    versionMismatchSaid = true;
    return isZh()
      ? `（提示：Chrome 扩展是 v${ext}，本机组件是 v${version}，版本不一致——个别工具的行为或参数可能对不上。` +
          `转告用户：手动加载的扩展去 chrome://extensions 点刷新；商店版等商店自动更新；` +
          `本机组件跑 npx -y stagefinch@latest install。）`
      : `(Note: Chrome extension is v${ext}, local runtime is v${version} — version mismatch may cause subtle tool behavior differences. ` +
          `Tell the user: click Reload in chrome://extensions for unpacked installs, wait for Chrome Web Store auto-update for store installs, ` +
          `or run \`npx -y stagefinch@latest install\` to update local components.)`;
  }

  const cleanup = () => {
    // 进程要走了：把武装解掉并收走 helper，别留一个还会去动前台的孤儿
    try {
      foregroundGuard().stop();
    } catch {}
    try {
      // CDP 模式：浏览器是我们起的。「最后一个走的人关灯」——还有从会话连着就留着，
      // 它们会重新竞争出新主，新主收养这个浏览器（标签页和登录态都还在）。
      // AGENT_IN_CHROME_KEEP=1 则永远留着，下次冷启动省 1~2s。
      if (cdp) cdp.close({ keepBrowser: undefined, peersLeft: peers.size });
    } catch {}
    try {
      if (server) server.close();
      // 只删自己 bind 的那个：抢锁失败的进程退出时若删掉赢家的文件，
      // 赢家从此收不到新连接。（管道不落盘，随进程消失，没有可删的文件）
      if (ownsSocket && !ENDPOINT_IS_PIPE) fs.unlinkSync(SOCK);
    } catch {}
  };
  process.on("exit", cleanup);
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(sig, () => {
      // 先送 session-end 再 cleanup：cleanup 会关掉 CDP 桥接/socket，反过来就发不出去了。
      // 给 100ms 冲刷缓冲——信号路径本来就是尽力而为，扩展侧宽限回收是兜底
      sendSessionEnd();
      cleanup();
      setTimeout(() => process.exit(0), 100);
    });
  }

  /**
   * 把「停下来」这件事传到桥接另一头。
   *
   * 只发不等回执：取消本来就是 fire-and-forget。工具层认这一帧就会在下一次轮询时
   * 抛出来（见 extension/sw.js 的 cancelledCalls）；**不认**的（跨版本混用，旧扩展 /
   * 旧的 socket 主）会静默丢掉——那时至少 MCP 这一侧已经停了、也不回包，
   * 退化方向是「浏览器那头多跑一会儿」，不是「取消看起来生效了其实没有」。
   */
  function sendCancelFrame(id) {
    const frame = { type: "cancel", id };
    if (CDP_MODE && role === "owner") {
      try {
        cdp && cdp.send(frame);
      } catch {}
      return;
    }
    if (role === "owner") {
      const conn = cancelTargets.get(id) || pending.get(id)?.hostConn || null;
      cancelTargets.delete(id);
      if (conn && !conn.destroyed) sendLine(conn, frame);
      return;
    }
    if (upstream) sendLine(upstream, frame);
  }

  function onConfigUpdated(nextCfg) {
    if (nextCfg && typeof nextCfg === "object") {
      cachedGoodCfg = nextCfg;
      cachedCfgFp = null;
    }
    if (role === "owner" && !CDP_MODE) scheduleClusterBroadcast();
  }

  function boundProfileFor(sid) {
    if (!sid) return null;
    return sessionBindings.get(sid) || localSessionBindings.get(sid) || ENV_CHROME_PROFILE || null;
  }

  return {
    SOCK,
    ENDPOINT,
    ENDPOINT_IS_PIPE,
    CALL_TIMEOUT_MS,
    CDP_MODE,
    getSessionId,
    bridgeCounters,
    bridgeReady,
    notReadyMessage,
    waitForBridge,
    noteRpcMeta,
    refreshAgentInfo,
    agentForFrame,
    probeIdentityLater,
    sidFor,
    callBrowser,
    startBridge,
    sendSessionEnd,
    sendCancelFrame,
    toolLayerVersion,
    toolLayerUnknown,
    toolLayerBootedAt,
    versionMismatchNotice,
    onConfigUpdated,
    boundProfileFor,
    getClusterState: () => (role === "owner" && !CDP_MODE ? buildClusterState() : latestClusterState),
    getClientInfo: () => CLIENT_INFO,
    setClientInfo: (ci) => {
      CLIENT_INFO = ci;
    },
    cleanup,
  };
}

export { isNewerVersion, createBridgeRuntime };
