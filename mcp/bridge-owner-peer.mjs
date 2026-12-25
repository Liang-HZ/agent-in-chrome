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
  RUNTIME_DIR as CLI_RUNTIME_DIR,
  BRIDGE_GRACE_MS as CDP_BRIDGE_GRACE_MS,
  LAUNCH_MODE as CDP_LAUNCH,
} from "./cdp/browser-launch.mjs";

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
}) {

  /*
   * Windows 的 CLI/headless 模式（现已支持）。
   */

  function defaultSockName() {
    if (!CDP_LAUNCH) return "agent-in-chrome.sock";
    if (CLI_PROFILE_DIR === path.join(CLI_RUNTIME_DIR, "cli-profile")) return "agent-in-chrome-cli.sock";
    const h = crypto.createHash("sha1").update(CLI_PROFILE_DIR).digest("hex").slice(0, 8);
    return `agent-in-chrome-cli-${h}.sock`;
  }
  const SOCK = process.env.AGENT_IN_CHROME_SOCK || path.join(os.homedir(), ".agent-in-chrome", defaultSockName());
  /**
   * 真正 bind/connect 的端点。macOS/Linux 上就是 SOCK 本身；Windows 上是由 SOCK
   * 派生的命名管道（\\.\pipe\agent-in-chrome-<hash>）。SOCK 继续当「身份」用
   * （令牌目录、多 profile 隔离都看它），所有 net 调用一律走 ENDPOINT——
   * 两者的分工见 token.mjs 的 bridgeEndpoint 注释。
   */
  const ENDPOINT = bridgeEndpoint(SOCK);
  /** 端点是不是命名管道：管道不落盘，unlink/chmod/existsSync 那套文件操作全部不适用 */
  const ENDPOINT_IS_PIPE = ENDPOINT !== SOCK || process.platform === "win32";
  const CALL_TIMEOUT_MS = (() => {
    const raw = process.env.AGENT_IN_CHROME_TIMEOUT_MS;
    if (raw === undefined || raw === "") return 60_000;
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) return n;
    console.error(
      `[agent-in-chrome] AGENT_IN_CHROME_TIMEOUT_MS=${JSON.stringify(raw)} 不是正数，已忽略，用默认 60000ms。`
    );
    return 60_000;
  })();
  /*
   * 本**会话**的身份。扩展据此把目标标签页、标签组按会话隔离——
   * 否则两个 agent 会话会互相抢标签页。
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
  pruneClaims();
  pruneDeadSocks({ dir: dataDirFor(SOCK), keep: [SOCK] }).catch(() => {});
  const CDP_MODE = CDP_LAUNCH;
  let cdp = null; // CDP 模式下的桥接句柄
  let cdpStarting = false;
  let cdpError = null;
  let cdpRecovering = false;

  function bridgeCounters() {
    if (!devMode || !CDP_MODE) return {};
    try {
      const c = cdp?.stats?.()?.counters;
      return c ? { bridge: { counters: { ...c } } } : {};
    } catch {
      return {};
    }
  }

  const BRIDGE_VERSION = process.env.AGENT_IN_CHROME_FAKE_VERSION || version;

  let role = null; // "owner" | "peer"
  let hostConn = null;
  const peers = new Set();
  let upstream = null;
  let ownsSocket = false;

  const pending = new Map();
  const forwarded = new Map();
  const FORWARD_TTL_MS = (() => {
    const t = Number(process.env.AIC_TEST_FORWARD_TTL_MS);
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
  function dropForwarded(inner) {
    const f = forwarded.get(inner);
    if (!f) return null;
    clearTimeout(f.timer);
    forwarded.delete(inner);
    return f;
  }
  let seq = 0;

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

  const UNAUTHED_LINE_MAX = 64 * 1024;

  const HANDSHAKE_TIMEOUT_MS = 10_000;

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

  const LEGACY_HELLO_WAIT_MS = 800;

  /**
   * socket 上是换行分隔的 JSON，两个方向都要按行切。
   * @param limited 返回 true 表示「这条连接还没验过令牌」，此时单行有上限
   */
  function readLines(conn, onMsg, limited = () => false) {
    let parts = [];
    let size = 0;
    conn.setEncoding("utf8");
    conn.on("data", (chunk) => {
      let start = 0;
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
          continue;
        }
        if (!msg || typeof msg !== "object" || Array.isArray(msg)) continue;
        try {
          onMsg(msg);
        } catch (e) {
          logErr(`桥接帧处理出错（type=${msg.type ?? "无"}）：${e?.stack || e?.message || e}`);
        }
      }
      if (start < chunk.length) {
        const tail = start ? chunk.slice(start) : chunk;
        parts.push(tail);
        size += tail.length;
      }
      if (size > UNAUTHED_LINE_MAX && limited()) {
        parts = [];
        size = 0;
        try {
          conn.destroy();
        } catch {}
      }
    });
  }

  let peerShook = () => false;

  function bridgeReady() {
    if (role === "peer") return !!(upstream && !upstream.destroyed && peerShook());
    if (CDP_MODE) return !!(role === "owner" && cdp && cdp.ready());
    if (role === "owner") return !!(hostConn && !hostConn.destroyed);
    return false;
  }

  function notReadyMessage() {
    if (role === "peer") return "与主会话的连接刚断开，正在重连或接管，请稍后重试。";
    if (CDP_MODE) {
      if (cdpError && !cdp) return `自启浏览器失败：${cdpError}`;
      if (cdpError) return `浏览器退出后重新拉起失败：${cdpError}。下一次调用会再试一遍。`;
      if (cdpRecovering || (cdp && !cdp.ready()))
        return (
          "自启的浏览器退出了，正在重新拉起一个（约 1~2s），稍后重试即可。" +
          "旧浏览器里的标签页没了，重试后用 browser_new_tab 重新开。" +
          "想让浏览器活过会话，用 AGENT_IN_CHROME_KEEP=1 起 server（见 docs/CLI.md）。"
        );
      return "自启的浏览器还没就绪（冷启动约 1~2s），稍等重试。";
    }
    return (
      "浏览器没连上。检查：① Chrome 是否在运行 ② chrome://extensions 里 Stagefinch 是否已启用 " +
      "③ 点扩展图标看弹窗里的断开原因。" +
      "如果是刚装完/刚改完配置：扩展每 30 秒自动重连一次，等一下重试即可；" +
      "想立刻生效就点扩展图标 →「重连」。**不需要重启 Chrome，也不需要重启 agent。**" +
      "如果这台机器上根本没有可用的桌面 Chrome，用 AGENT_IN_CHROME_LAUNCH=1 起 server，" +
      "它会自己起一个浏览器（直连 CDP，不需要扩展）。"
    );
  }

  function settle(msg) {
    const p = pending.get(msg.id);
    if (!p) return false;
    pending.delete(msg.id);
    clearTimeout(p.timer);
    if ("page" in msg) p.onPage?.(msg.page);
    if (msg.ok) p.resolve(msg.data);
    else p.reject(new Error(msg.error || "浏览器侧未知错误"));
    return true;
  }

  function failAllPending(why) {
    for (const [id, p] of pending) {
      clearTimeout(p.timer);
      p.reject(new Error(why));
      pending.delete(id);
    }
  }

  const BRIDGE_GRACE_MS = CDP_MODE ? CDP_BRIDGE_GRACE_MS : 4000;
  function waitForBridge() {
    if (bridgeReady()) return Promise.resolve(true);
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
  let CLIENT_INFO = null;
  let LOCAL_ID = LOCAL_ID_AT_START;
  let AGENT_INFO = null;
  const TITLE_TTL_MS = 5000;
  const TITLE_TTL_SETTLED_MS = 60_000;
  let titleAt = 0;
  let lastTitle = null;

  let LAST_META = null;
  let lastMetaKey = null;
  let LAST_TOOL_USE = null;
  let LAST_CALL = null;
  function noteRpcMeta(m, tool) {
    if (typeof tool === "string" && tool) LAST_CALL = { tool, at: Date.now() };
    if (LAST_CALL && isOpencodeClient(LOCAL_ID?.clientCommand)) titleAt = 0;
    if (!m || typeof m !== "object") return;
    if (typeof m["claudecode/toolUseId"] === "string") LAST_TOOL_USE = m["claudecode/toolUseId"];
    const ids = [
      m.session_id,
      m.chatSessionId,
      antigravityConversationId(m),
      codexThreadId(m),
      workbuddyConversationId(m),
    ].map((v) => v || "");
    if (!ids.some(Boolean)) return;
    const key = ids.join("|");
    LAST_META = m;
    if (key === lastMetaKey) return;
    lastMetaKey = key;
    lastTitle = null;
    titleAt = 0;
  }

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
    const localView = lastWs && LOCAL_ID ? { ...LOCAL_ID, workspace: lastWs.name, workspaceKind: lastWs.kind } : LOCAL_ID;
    AGENT_INFO = composeAgent(CLIENT_INFO, localView, lastTitle);
    return AGENT_INFO;
  }

  function agentForFrame() {
    const agent = refreshAgentInfo();
    let task = null;
    try {
      if (LOCAL_ID && LAST_TOOL_USE) task = readClaudeSubagent({ "claudecode/toolUseId": LAST_TOOL_USE }, LOCAL_ID);
      if (!task && LOCAL_ID) task = readDshSubagent(LAST_META, LOCAL_ID);
    } catch {}
    if (!agent) return task ? { task: task.label, taskType: task.type } : null;
    return { ...agent, task: task?.label || null, taskType: task?.type || null };
  }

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

  const AGENT_SIDS = new Set();
  let lastPushedTitle = null;
  function pushAgentUpdateIfChanged() {
    if (AGENT_SIDS.size === 0) return;
    const agent = refreshAgentInfo({ force: true });
    if (!agent || !agent.session || agent.session === lastPushedTitle) return;
    lastPushedTitle = agent.session;
    for (const sid of AGENT_SIDS) {
      const frame = { type: "agent-update", session: sid, agent };
      try {
        if (role === "owner") {
          if (CDP_MODE) cdp && cdp.send(frame);
          else sendLine(hostConn, frame);
        } else if (upstream) {
          sendLine(upstream, frame);
        }
      } catch {}
    }
  }
  setInterval(pushAgentUpdateIfChanged, Number(process.env.AGENT_IN_CHROME_AGENT_PUSH_MS) || 20_000).unref();

  // ------------------------------------------------------- 这一次调用属于哪个 agent

  /*
   * 派生这一次调用该用的 sid，以及它是怎么来的（排查串页面时第一眼要看这个）。
   */
  function sidFor(rpcMeta) {
    const m = rpcMeta && typeof rpcMeta === "object" ? rpcMeta : {};
    const zc = typeof m.session_id === "string" ? m.session_id.trim() : "";
    const ag = antigravityConversationId(m) || "";
    const caller = zc || ag;
    const from = zc ? "_meta.session_id" : ag ? "_meta.antigravity.google/conversation_id" : null;
    const baseSid = getSessionId();
    if (!caller) return { sid: baseSid, sidFrom: "fallback", sidCaller: null };
    return { sid: `${baseSid}::${caller}`, sidFrom: from, sidCaller: caller };
  }

  const INJECT_TOOLS = new Set(["read_page", "refresh_refs", "upload_file"]);

  async function timeoutError(tool, args, sid, timeoutMs, probe) {
    const base = `浏览器 ${timeoutMs}ms 未响应`;
    if (!probe) {
      const e = new Error(`${base}（这是一次探针调用）`);
      e.bridgeTimeout = true;
      return e;
    }
    const probeMs = Math.min(4000, Math.max(500, timeoutMs));
    const ping = async (t, a) => {
      if (!bridgeReady()) return "dead";
      try {
        await callBrowser(t, a, sid, probeMs, { probe: false });
        return "ok";
      } catch (e) {
        return e && e.bridgeTimeout ? "dead" : "error";
      }
    };
    const bridge = await ping("status", {});
    if (bridge === "dead") {
      return new Error(
        `${base}，扩展也不回应（${probeMs}ms 内连 status 都没回）。` +
          `多半是 Chrome 整个卡住、或扩展的 service worker 正被回收。等几秒重试；` +
          `一直这样就去 chrome://extensions 看扩展还在不在，或点扩展图标里的「重连」。`
      );
    }
    const tabPart = args && args.tabId !== undefined ? { tabId: args.tabId } : {};
    const tab = await ping("cdp_raw", { method: "Runtime.evaluate", params: { expression: "1" }, ...tabPart });
    const which = args && args.tabId !== undefined ? `标签页 ${args.tabId}` : "当前标签页";
    if (tab === "error") {
      return new Error(
        `${base}。扩展本身正常（status 探得通），但${which}的状态没探出来（探针调用自己报错了）。` +
          `先用 browser_tabs_list 看这张页还在不在，再决定重试还是 browser_new_tab 换一张。`
      );
    }
    if (tab === "ok") {
      const alive = `${base}，但扩展和${which}都还活着（刚探过：status 正常，这张页上的 CDP 求值也正常）。`;
      return new Error(
        INJECT_TOOLS.has(tool)
          ? alive +
            `卡住的是**页面注入**这条路：这个工具要往每一帧注入脚本（chrome.scripting.executeScript）。` +
            `两种可能，动作不同：页面里有帧还在加载（跨域 iframe 最常见）时注入会一直等，` +
            `**加载完就好**——等几秒对同一张页重试一次；还是超时的话，就是这张标签页的注入路死了，` +
            `再重多少次都一样，用 browser_new_tab 开一张新的、地址照旧，在新页上重来。` +
            `这张页也没全废——browser_eval 走的是 CDP，仍然读得到东西。`
          : alive +
            `也就是说没响应的是这一次调用本身，不是浏览器。这个工具可能在等页面上某个一直没发生的事；` +
            `先用 browser_eval 或 browser_read_page 看一眼页面此刻的状态，再决定重试还是换个做法。`
      );
    }
    return new Error(
      `${base}：扩展本身正常，但${which}不回应（连一次 CDP 求值都没回）。` +
        `这张页可能已经关了、正在导航、有未处理的弹窗挡着，或者它的渲染进程卡死了。` +
        `先用 browser_tabs_list 确认它还在，再重试；确实废了就 browser_new_tab 开一张新的。`
    );
  }

  async function callBrowser(
    tool,
    args,
    sid = getSessionId(),
    timeoutMs = CALL_TIMEOUT_MS,
    { probe = true, onDispatch = null, onPage = null, agent: agentOpt = undefined, batchHint = null } = {}
  ) {
    if (!(await waitForBridge())) throw new Error(notReadyMessage());
    return new Promise((resolve, reject) => {
      const id = `c${++seq}`;
      const timer = setTimeout(() => {
        pending.delete(id);
        timeoutError(tool, args, sid, timeoutMs, probe).then(reject, reject);
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer, onPage });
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
        args,
        session: sid,
        ...(batchHint && typeof batchHint === "object"
          ? { batchHint: { stepIndex: batchHint.stepIndex, isLast: batchHint.isLast } }
          : {}),
        ...(role === "peer"
          ? { ttlMs: Math.min(maxForwardTtlMs, Math.max(FORWARD_TTL_MS, timeoutMs + 5000)) }
          : {}),
      };
      if (role !== "peer") foregroundGuard().arm();
      const agent = agentOpt !== undefined ? agentOpt : agentForFrame();
      if (agent) frame.agent = agent;
      AGENT_SIDS.add(sid);
      if (agent?.session) lastPushedTitle = agent.session;
      if (CDP_MODE && role === "owner") {
        if (!cdp.send(frame)) {
          clearTimeout(timer);
          pending.delete(id);
          recoverCdp();
          reject(new Error(notReadyMessage()));
        }
        return;
      }
      const conn = role === "owner" ? hostConn : upstream;
      if (!sendLine(conn, frame)) {
        clearTimeout(timer);
        pending.delete(id);
        reject(new Error("写入浏览器桥接失败"));
      }
    });
  }

  // ------------------------------------------------------------------ 主的职责

  function onIncoming(conn) {
    let kind = null;
    let authed = false;
    let rejecting = false;

    const snonce = handshakeNonce();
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
      const asHost = () => {
        if (kind) return;
        if (hostConn && hostConn !== conn && !hostConn.destroyed) hostConn.destroy();
        kind = "host";
        hostConn = conn;
      };
      const asPeer = () => {
        if (kind) return;
        kind = "peer";
        peers.add(conn);
      };

      if (!authed) {
        if (rejecting) return;
        const roleOk = msg.type === "hello" && (msg.role === "host" || msg.role === "peer");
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
        if (msg.role === "host") asHost();
        else asPeer();
        if (kind === "peer") {
          sendExtHello(conn);
          maybeYieldTo(conn, msg.version);
        }
        return;
      }

      if (msg.type === "hello") {
        if (msg.role === "extension" && typeof msg.version === "string") {
          extHelloVersion = msg.version;
          onExtensionVersion?.(msg.version);
        }
        if (msg.role === "extension" && typeof msg.bootedAt === "number") extBootedAt = msg.bootedAt;
        if (msg.role === "extension") {
          lastExtHello = msg;
          for (const c of peers) sendExtHello(c);
        }
        if (msg.role === "host") asHost();
        else if (msg.role === "peer") {
          asPeer();
          maybeYieldTo(conn, msg.version);
        }
        return;
      }

      if (kind === "peer" && msg.type === "session-end") {
        const frame = { type: "session-end", session: msg.session };
        if (CDP_MODE) cdp && cdp.send(frame);
        else sendLine(hostConn, frame);
        return;
      }

      if (kind === "peer" && msg.type === "agent-update") {
        const frame = { type: "agent-update", session: msg.session, agent: msg.agent };
        if (CDP_MODE) cdp && cdp.send(frame);
        else sendLine(hostConn, frame);
        return;
      }

      if (kind === "peer" && msg.type === "cancel") {
        for (const [inner, f] of forwarded) {
          if (f.conn !== conn || f.origId !== msg.id) continue;
          dropForwarded(inner);
          const frame = { type: "cancel", id: inner };
          if (CDP_MODE) {
            try {
              cdp && cdp.send(frame);
            } catch {}
          } else if (hostConn) sendLine(hostConn, frame);
          break;
        }
        return;
      }

      if (kind === "peer" && msg.type === "call") {
        const inner = `f${++seq}`;
        trackForwarded(inner, { conn, origId: msg.id }, msg.ttlMs);
        const frame = { type: "call", id: inner, tool: msg.tool, args: msg.args, session: msg.session };
        foregroundGuard().arm();
        if (msg.agent) frame.agent = msg.agent;
        if (msg.batchHint && typeof msg.batchHint === "object") {
          frame.batchHint = { stepIndex: msg.batchHint.stepIndex, isLast: msg.batchHint.isLast };
        }
        const trySend = () => (CDP_MODE ? !!(cdp && cdp.send(frame)) : sendLine(hostConn, frame));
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

      if (msg.type === "foreground-restore") {
        foregroundGuard().confirm(msg);
        return;
      }

      if (msg.type === "result") {
        const f = dropForwarded(msg.id);
        if (f) {
          sendLine(f.conn, { ...msg, id: f.origId });
          return;
        }
        settle(msg);
      }
    }, () => !authed);

    const gone = () => {
      if (kind === "host" && hostConn === conn) {
        hostConn = null;
        failAllPending("浏览器桥接中断");
        for (const [inner, f] of [...forwarded]) {
          sendLine(f.conn, { type: "result", id: f.origId, ok: false, error: "浏览器桥接中断" });
          dropForwarded(inner);
        }
      } else if (kind === "peer") {
        peers.delete(conn);
        for (const [inner, f] of [...forwarded]) if (f.conn === conn) dropForwarded(inner);
      }
    };
    conn.on("error", gone);
    conn.on("close", gone);
  }

  // ------------------------------------------------------------------ 从的职责

  let handshakeWarned = false;

  function becomePeer() {
    const conn = net.connect(ENDPOINT);
    let rejected = false;
    let impostor = false;
    const cnonce = handshakeNonce();
    let greeted = false;
    let provedWith = null;
    let verified = false;

    const greet = (snonce) => {
      if (greeted || conn.destroyed) return;
      greeted = true;
      provedWith = snonce || null;
      const frame = { type: "hello", role: "peer", pid: process.pid, version: BRIDGE_VERSION };
      if (snonce) {
        frame.nonce = cnonce;
        frame.proof = handshakeProof(authToken(), "client", snonce, cnonce);
      } else {
        frame.token = authToken();
      }
      sendLine(conn, frame);
    };

    const shook = () => greeted && (verified || LEGACY_TOKEN_HELLO_OK);
    const hs = setTimeout(() => {
      if (shook()) return;
      if (!handshakeWarned) {
        handshakeWarned = true;
        process.stderr.write(
          `[agent-in-chrome] ${HANDSHAKE_TIMEOUT_MS}ms 内没能完成桥接握手：对面没出题、也没证明它握着同一份令牌。` +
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
      peerShook = shook;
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
      if (msg.type === "error" && msg.code === "unauthorized") {
        rejected = true;
        process.stderr.write(`[agent-in-chrome] 桥接认证失败：${msg.message || "unauthorized"}\n`);
        return;
      }
      if (ENDPOINT_IS_PIPE && !verified) return;
      if (msg.type === "hello" && msg.role === "extension") {
        if (typeof msg.version === "string") {
          extHelloVersion = msg.version;
          onExtensionVersion?.(msg.version);
        }
        if (typeof msg.bootedAt === "number") extBootedAt = msg.bootedAt;
        return;
      }
      if (msg.type === "yield") {
        yielded = true;
        process.stderr.write(
          `[agent-in-chrome] 主会话（v${msg.from || "?"}）把桥接端点让给本进程（v${BRIDGE_VERSION}），正在接管\n`
        );
        conn.destroy();
        return;
      }
      if (msg.type === "result") settle(msg);
      },
      () => ENDPOINT_IS_PIPE && !verified
    );

    let done = false;
    let yielded = false;
    const gone = () => {
      if (done) return;
      done = true;
      clearTimeout(hs);
      if (upstream === conn) {
        upstream = null;
        role = null;
        failAllPending("与主会话的连接断开");
      }
      conn.destroy();
      if (rejected) {
        process.stderr.write(
          "[agent-in-chrome] 不再重连。两边读的多半不是同一份令牌：核对 AGENT_IN_CHROME_SOCK，" +
            "或删掉令牌文件后重启所有会话。\n"
        );
        return;
      }
      if (impostor) {
        process.stderr.write(
          `[agent-in-chrome] 桥接端点 ${ENDPOINT} 被一个拿不出令牌的进程占着，已停止连接（令牌没有发出去）。` +
            `Windows 的管道名可预测、谁先建谁独占——请检查是不是有别的进程抢在前面，` +
            `或者只是另一个装了旧版本的会话。确认干净之后重启所有会话。\n`
        );
        return;
      }
      if (yielded) return void startBridge();
      setTimeout(startBridge, 500);
    };
    conn.on("error", gone);
    conn.on("close", gone);
  }

  // ---------------------------------------------------------- 版本感知的让位

  let yielding = false;
  const YIELD_MAX = 3;
  let yieldsDone = 0;
  const YIELD_DRAIN_MS = 5000;
  const YIELD_REJOIN_MS = 750;

  /*
   * 从会话报了版本，主决定要不要把桥接端点让给它。
   * 判据只有一条：从**严格**比主新才让；同版本、更旧、没报版本一律不让，
   * 失败方向是「认不出就不让位」。
   * 只在桌面 / native-host 模式让位（!CDP_MODE）：CDP 模式下工具层与会话账本都在主进程内存里，
   * 交出端点等于把账本丢了。
   */
  function maybeYieldTo(conn, version) {
    if (CDP_MODE) return;
    if (role !== "owner" || yielding || yieldsDone >= YIELD_MAX) return;
    if (!isNewerVersion(version, BRIDGE_VERSION)) return;
    yielding = true;
    yieldsDone++;
    yieldTo(conn, version).catch((e) => {
      process.stderr.write(`[agent-in-chrome] 让位过程出错，回去重新竞争：${String(e?.message || e)}\n`);
      rejoinAfterYield();
    });
  }

  function rejoinAfterYield() {
    role = null;
    upstream = null;
    ownsSocket = false;
    server = null;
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
      `[agent-in-chrome] 桥接让位：本进程 v${BRIDGE_VERSION}，连上来的会话 v${theirVersion}（更新）。` +
        `停止接新连接，排空在飞的调用后把端点交给它。\n`
    );
    try {
      server && server.close();
    } catch {}
    const deadline = Date.now() + YIELD_DRAIN_MS;
    while ((pending.size || forwarded.size) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    if (pending.size || forwarded.size) {
      process.stderr.write(
        `[agent-in-chrome] 让位排空超时（${YIELD_DRAIN_MS}ms）：还有 ${pending.size + forwarded.size} 条在飞的调用，仍然让位\n`
      );
    }
    sendLine(conn, { type: "yield", from: BRIDGE_VERSION, to: theirVersion, pid: process.pid });
    await new Promise((r) => setTimeout(r, 30));
    try {
      hostConn && hostConn.destroy();
    } catch {}
    hostConn = null;
    for (const c of [...peers]) {
      try {
        c.destroy();
      } catch {}
    }
    peers.clear();
    for (const [inner] of [...forwarded]) dropForwarded(inner);
    failAllPending("桥接已让位给更新版本的会话，请重试");
    rejoinAfterYield();
  }

  // -------------------------------------------------------------------- 竞争

  let server = null;
  const BIND_MAX_TRIES = 5;
  let bindTries = 0;
  const PROBE_MAX_TRIES = 4;
  const PROBE_GAP_MS = 50;

  function startBridge() {
    if (role === "owner") return;
    bindTries = 0;
    ensureDataDir(dataDirFor(SOCK));

    if (!server) {
      server = net.createServer(onIncoming);
      server.on("listening", onListening);
      server.maxConnections = MAX_BRIDGE_CONNS;
      server.on("error", (e) => {
        if (e.code === "EINVAL") {
          const n = Buffer.byteLength(SOCK);
          throw new Error(
            `socket 路径过长（${n} 字节，上限 104）：${SOCK}\n` +
              `用 AGENT_IN_CHROME_SOCK 指到一个短路径，例如 AGENT_IN_CHROME_SOCK=$HOME/.aic/s（别用 /tmp——令牌目录跟着 socket 走，不能放进世界可写的目录）`
          );
        }
        if (e.code !== "EADDRINUSE" && e.code !== "EEXIST") throw e;
        if (++bindTries > BIND_MAX_TRIES) return becomePeer();
        let probeTries = 0;
        const probe = () => {
          const c = net.connect(ENDPOINT);
          c.on("connect", () => {
            c.destroy();
            becomePeer();
          });
          c.on("error", () => {
            c.destroy();
            if (++probeTries < PROBE_MAX_TRIES) return setTimeout(probe, PROBE_GAP_MS);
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

  function onListening() {
    role = "owner";
    ownsSocket = true;
    if (!ENDPOINT_IS_PIPE) {
      try {
        fs.chmodSync(SOCK, 0o600);
      } catch {}
    }
    try {
      authToken();
    } catch (e) {
      process.stderr.write(`[agent-in-chrome] 建不出桥接令牌：${String(e?.message || e)}\n`);
    }
  }

  function startCdpMode() {
    if (cdp || cdpStarting) return;
    cdpStarting = true;
    import("./cdp/bridge.mjs")
      .then(({ startCdpBridge }) =>
        startCdpBridge({
          onFrame: (msg) => {
            if (msg?.type === "foreground-restore") return void foregroundGuard().confirm(msg);
            if (msg?.type !== "result") return;
            const f = dropForwarded(msg.id);
            if (f) {
              sendLine(f.conn, { ...msg, id: f.origId });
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
          h.onLost(() => {
            process.stderr.write("[agent-in-chrome] 浏览器退出了，下一次工具调用时重新拉起\n");
          });
          for (const c of peers) sendExtHello(c);
        },
        (e) => {
          cdpStarting = false;
          cdpError = String(e?.message || e);
          process.stderr.write(`[agent-in-chrome] 自启浏览器失败：${cdpError}\n`);
        }
      );
  }

  function recoverCdp() {
    if (!CDP_MODE || role !== "owner" || !cdp || cdpRecovering || cdp.ready()) return;
    cdpRecovering = true;
    cdpError = null;
    const t0 = Date.now();
    cdp.reconnect().then(
      () => {
        cdpRecovering = false;
        process.stderr.write(`[agent-in-chrome] 浏览器退出了，已重新拉起（${Date.now() - t0}ms）\n`);
        for (const c of peers) sendExtHello(c);
      },
      (e) => {
        cdpRecovering = false;
        cdpError = String(e?.message || e);
        process.stderr.write(`[agent-in-chrome] 浏览器重新拉起失败：${cdpError}\n`);
      }
    );
  }

  let sessionEndSent = false;
  function sendSessionEnd() {
    if (sessionEndSent || _sessionId === null) return;
    sessionEndSent = true;
    const frame = { type: "session-end", session: _sessionId };
    try {
      if (role === "owner") {
        if (CDP_MODE) cdp && cdp.send(frame);
        else sendLine(hostConn, frame);
      } else if (upstream) {
        sendLine(upstream, frame);
      }
    } catch {}
  }

  let extHelloVersion = null;
  let extBootedAt = null;
  let lastExtHello = null;
  let versionMismatchSaid = false;
  function extHelloSnapshot() {
    if (CDP_MODE) return cdp ? { type: "hello", role: "extension", version: cdp.version, bootedAt: processStartedAt } : null;
    return lastExtHello;
  }
  function sendExtHello(conn) {
    const hello = extHelloSnapshot();
    if (hello) sendLine(conn, hello);
  }
  function toolLayerIsLocal() {
    return CDP_MODE && role === "owner";
  }
  /** 工具层版本，两条传输层各有来处 */
  function toolLayerVersion() {
    return toolLayerIsLocal() ? cdp?.version || null : extHelloVersion;
  }
  function toolLayerUnknown() {
    if (CDP_MODE) return role === "owner" ? "(未知：自启的浏览器还没就绪)" : "(未知：还没连上主会话，拿不到它那份工具层的版本)";
    if (role === "peer") return "(未知：主会话没把扩展的 hello 转下来——多半是主的版本比这个进程旧)";
    return "(未知：扩展还没连上，或版本太旧没在 hello 里报)";
  }
  /** 工具层这份代码的加载时刻，人话形式；CDP 模式的主，工具层就是本进程 */
  function toolLayerBootedAt() {
    const at = toolLayerIsLocal() ? processStartedAt : extBootedAt;
    if (!at) return toolLayerUnknown();
    const mins = Math.max(0, Math.round((Date.now() - at) / 60000));
    return `${new Date(at).toLocaleString()}（${mins} 分钟前加载）`;
  }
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
    return (
      `（提示：Chrome 扩展是 v${ext}，本机组件是 v${version}，版本不一致——个别工具的行为或参数可能对不上。` +
      `转告用户：手动加载的扩展去 chrome://extensions 点刷新；商店版等商店自动更新；` +
      `本机组件跑 npx stagefinch@latest install。）`
    );
  }

  const cleanup = () => {
    try {
      foregroundGuard().stop();
    } catch {}
    try {
      if (cdp) cdp.close({ keepBrowser: undefined, peersLeft: peers.size });
    } catch {}
    try {
      if (server) server.close();
      if (ownsSocket && !ENDPOINT_IS_PIPE) fs.unlinkSync(SOCK);
    } catch {}
  };
  process.on("exit", cleanup);
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(sig, () => {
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
    const conn = role === "owner" ? hostConn : upstream;
    if (conn) sendLine(conn, frame);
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
    getClientInfo: () => CLIENT_INFO,
    setClientInfo: (ci) => {
      CLIENT_INFO = ci;
    },
    cleanup,
  };
}

export { isNewerVersion, createBridgeRuntime };
