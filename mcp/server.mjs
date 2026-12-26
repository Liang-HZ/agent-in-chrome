#!/usr/bin/env node
// Stagefinch — MCP server
//
// agent 用 stdio 起这个进程。它同时是 unix socket 的服主，native host 作为客户端连进来。
//   agent  <--MCP/stdio-->  本进程  <--unix socket-->  native host  <--stdio-->  扩展  <--CDP-->  浏览器
//
// 动这个文件时要守住的两条不变量：
// ① 一个工具层（extension/sw.js）+ 两个传输层（native host 通道 / 直连 CDP），
//   全项目只在这一个文件里按模式（CDP_MODE）分流，别处不许再分第二次。
// ② stdout 是 JSON-RPC 流，任何日志都不许往 stdout 写，一律走 stderr（见 logErr）。
//
// 零依赖：MCP over stdio 本质就是换行分隔的 JSON-RPC 2.0，手写比拉 SDK 省事，
// 也免掉了插件目录里装 node_modules / 打包的麻烦。

import fs from "node:fs";
import { readEnv } from "./env.mjs";
import { createTrace, listTraceFiles, readTraceFile, pruneTraceDir, defaultTraceDir, resolveTraceFile } from "./trace.mjs";
import { createUpdateNotice } from "./update-notice.mjs";
import { createAutoUpdater } from "./auto-update.mjs";
import * as cfgFile from "./config.mjs";
import { TOOL_TIER, TIER_RANK } from "./tool-tiers.mjs";
import { redactSecrets, hasSecrets } from "./secret-shape.mjs";
import { isNewerVersion, createBridgeRuntime } from "./bridge-owner-peer.mjs";
import { resolveWritePath, saveToFile, saveShot, toContent } from "./file-guards.mjs";
import { createSecretGates } from "./secret-gates.mjs";
import { WAIT_TIMEOUT_CAP_MS, createBatchTool } from "./batch.mjs";
import { initToolRegistry } from "./tools-schema.mjs";
import { isZh } from "./i18n.mjs";

const NAME = "stagefinch";
const VERSION = "0.65.1";
/** 本进程起来的时刻。CDP 模式下工具层就在本进程里，它也是「工具层代码的加载时刻」 */
const PROCESS_STARTED_AT = Date.now();

// isNewerVersion 的纯函数自测入口（scripts/test-protocol.mjs 用）：
//   node mcp/server.mjs --compare-versions 0.9.0:0.10.0 1.0.0:1.0.0 ...
// 排在 initConfig()/startBridge()/bridge 初始化之前，不建 socket、不读令牌、不落 trace。
if (process.argv[2] === "--compare-versions") {
  const out = process.argv.slice(3).map((pair) => {
    const [a, b] = pair.split(":");
    return `${pair} ${isNewerVersion(a, b) ? "newer" : "not-newer"}`;
  });
  // writeSync：process.exit() 会把 stdout 管道里还没冲出去的字节丢掉
  fs.writeSync(1, out.join("\n") + "\n");
  process.exit(0);
}

/**
 * legacy（`initialize` 握手）时代能协商出来的版本，**顺序即优先级**：客户端报的版本
 * 在表里就回显，不在就回第 0 个。
 *
 * `2026-07-28` **刻意不在这张表里**：那一版根本没有 `initialize` 这个方法（见
 * MODERN_PROTOCOLS 的注释）。往这张表里加它，等于对一个 legacy 客户端说
 * 「我们按 2026-07-28 说话」，而它接下来发的每一帧都不会带 `_meta` 协议版本——
 * 那是我们自己造出来的不合规。它只出现在 `server/discover` 的 supportedVersions 里。
 */
const SUPPORTED_PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
/**
 * modern（无状态、每帧自带 `_meta` 协议版本）时代能服务的版本。
 *
 * 规范原文（2026-07-28 basic/versioning「Backward Compatibility with
 * Initialization-Based Versions」）：「A dual-era server selects its behavior from how
 * the client opens: A request carrying modern per-request `_meta` is served statelessly
 * according to this revision. An `initialize` request selects legacy semantics.」
 * ——分流判据就是这一句，我们一字不差地照做：**看这一帧带没带
 * `_meta["io.modelcontextprotocol/protocolVersion"]`**。
 */
const MODERN_PROTOCOLS = ["2026-07-28"];
/**
 * `server/discover` 的 supportedVersions，以及 `UnsupportedProtocolVersionError` 的
 * `data.supported`。两处必须是同一份：客户端拿 supported 里的版本重发，重发的那一帧
 * 又要过版本闸，两份不一致就会出现「按你给的版本重发、你又拒了」的死循环。
 *
 * 里面同时有 modern 和 legacy 版本，这是规范自己的例子就在做的事
 *（basic/versioning 的 -32022 样例 `"supported": ["2026-07-28", "2025-11-25"]`）。
 */
const ALL_PROTOCOLS = [...MODERN_PROTOCOLS, ...SUPPORTED_PROTOCOLS];
/** `_meta` 里那几个被规范保留的键。只在这里写一次，免得各处拼字符串拼错 */
const META_PROTOCOL_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_CLIENT_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
const META_CLIENT_INFO = "io.modelcontextprotocol/clientInfo";
const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";
/**
 * 规范给 MCP 自己留的错误码是 -32020..-32099，实现 **MUST NOT** 发这一段里没被规范
 * 定义过的码。我们只发得出这一个。
 *
 * 另两个不发，各有具体理由，不是没做完：
 *   · `-32020 HeaderMismatch` 只存在于 Streamable HTTP（比对 HTTP 头和帧里的版本），
 *     stdio 上没有头这一层。
 *   · `-32021 MissingRequiredClientCapability` 的语义是「处理这个请求需要一项客户端
 *     没声明的能力」。我们**从不**要求客户端具备任何能力（不发 sampling、不发
 *     elicitation、不发 roots，2026-07-28 里这些也已被 MRTR 取代），所以永远走不到它。
 *     缺 `clientCapabilities` 字段本身走的是 -32602（那是「帧不合法」，不是「能力不够」）。
 */
const ERR_UNSUPPORTED_PROTOCOL_VERSION = -32022;
/**
 * 可缓存结果的 TTL / 缓存域（2026-07-28 的 CacheableResult）。
 *
 * 一律 `"private"`，不是保守起见：`tools/list` 的内容**确实**因人而异——它按本机的
 * 配置文件裁剪（visibleTools），而配置是热更新的；描述还会按客户端改写
 *（defuseForDsh 只对 dsh 生效）。标成 public 就是在说「这份结果换个用户也一样」，
 * 那是假的。discover 同理：版本号是这台机器上装的那一份。
 */
const TOOLS_TTL_MS = 60_000;
const DISCOVER_TTL_MS = 600_000;

const MAX_FORWARD_TTL_MS = WAIT_TIMEOUT_CAP_MS + 15_000;
const DEV_MODE = ["1", "true", "yes", "on"].includes(String(readEnv("DEV") || "").toLowerCase());
/** 被取消的调用抛的那句话。不落到客户端（我们不回包），只用于把 await 链拆开 */
const CANCELLED_ERROR = "调用已被客户端取消（notifications/cancelled）";

// ------------------------------------------------------------ JSON-RPC / stdio

function write(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}
/** stdout 是 JSON-RPC 通道，什么都不能往里写；日志一律走 stderr */
function logErr(s) {
  process.stderr.write(`[stagefinch] ${s}\n`);
}

/*
 * stdout 护栏：把 console 上那几个默认写 stdout 的方法整体钉到 stderr。
 */
/**
 * stdout 护栏：把 `console.log/info/debug/dir/table/trace` 整体钉到 stderr。
 *
 * 规范原文（2026-07-28 basic/transports/stdio）：「The server **MUST NOT** write anything
 * to its `stdout` that is not a valid MCP message.」而 Node 的 `console.log/info/debug`
 * 默认写 stdout（实测 `node -e 'console.info("X");console.warn("Y")'`：X 落 stdout、
 * Y 落 stderr）。
 *
 * 为什么这是一条**必须**加的护栏，而不是洁癖：CLI/headless 模式把工具层
 * （extension/sw.js，16000 行）**import 进本进程**（见 cdp/bridge.mjs 的 importSw）。
 * 那份代码是按「跑在 Chrome 的 service worker 里、console 进 devtools」写的，
 * 里面每一句 `console.log` 在 CLI 模式下都会直接把一行非 JSON 灌进 JSON-RPC 流。
 * 客户端那头的症状是 parse error / 连接莫名其妙断掉，而且几乎不可能从症状追回原因。
 * 挂在这里（而不是挂在 startCdpMode 里）是因为它对两种模式都无害、对未来任何一句
 * 新加的 console.log 都有效——护栏要守的是「以后的人」，不是今天的这一行。
 *
 * `console.error` / `console.warn` 本来就走 stderr，不动它们。
 */
{
  const toStderr = new console.Console({ stdout: process.stderr, stderr: process.stderr });
  for (const m of ["log", "info", "debug", "dir", "table", "trace"]) {
    if (typeof toStderr[m] === "function") console[m] = toStderr[m].bind(toStderr);
  }
}

function reply(id, result) {
  if (id !== undefined && id !== null) write({ jsonrpc: "2.0", id, result });
}
/**
 * `data` 是 2026-07-28 的 `UnsupportedProtocolVersionError` / `MissingRequiredClientCapabilityError`
 * 要求的那一半（JSON-RPC 2.0 本来就允许 error.data）。不给就不发这个键——
 * legacy 那几条错误（-32601/-32602/-32603）的形状因此一字不变。
 */
function replyError(id, code, message, data) {
  if (id === undefined || id === null) return;
  const error = { code, message };
  if (data !== undefined) error.data = data;
  write({ jsonrpc: "2.0", id, error });
}

// 这里刻意**不**换成桥接那边的块数组（见 readLines）：进来的是 JSON-RPC 请求，
// 大的那一头（页面内容、截图、eval 结果）全在出去的方向，一帧顶天几十 KB，
// 滚动字符串的那点重复扫描量不出来。哪天有工具开始收 MB 级入参，再照 readLines 改。
let stdinBuf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  stdinBuf += chunk;
  let idx;
  while ((idx = stdinBuf.indexOf("\n")) >= 0) {
    const line = stdinBuf.slice(0, idx).trim();
    stdinBuf = stdinBuf.slice(idx + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    handle(msg).catch((e) => replyError(msg?.id, -32603, String(e?.message || e)));
  }
});
// stdin 被客户端关掉是 MCP server 退出的常规路径。退出前把 session-end 送出去，
// 让扩展把本会话的标签组标成休眠（💤）——协议里此前没有任何「会话结束」的帧，
// 组会一直顶着 🟢 活到浏览器关闭。给 150ms 冲刷 socket 缓冲，然后照常退出。
process.stdin.on("end", () => {
  sendSessionEnd();
  setTimeout(() => process.exit(0), 150);
});

// 后台查一次有没有新版，并按安全策略静默预装同主版本更新（见 update-notice.mjs / auto-update.mjs）
const autoUpdater = createAutoUpdater({ current: VERSION });
const updateNotice = createUpdateNotice({ current: VERSION, autoUpdater });

const bridge = createBridgeRuntime({
  version: VERSION,
  processStartedAt: PROCESS_STARTED_AT,
  devMode: DEV_MODE,
  maxForwardTtlMs: MAX_FORWARD_TTL_MS,
  logErr,
  cancelledError: CANCELLED_ERROR,
  onExtensionVersion: (v) => updateNotice.onExtensionVersion(v),
  getConfig: () => CONFIG,
});
const {
  CDP_MODE,
  getSessionId,
  bridgeCounters,
  bridgeReady,
  noteRpcMeta,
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
} = bridge;

// ----------------------------------------------------------- 操作留痕 trace
//
// 放在 MCP server 而不是扩展里，是因为这个进程和 agent 的会话同生共死，
// 而扩展的 service worker 随时会被 MV3 回收；而且这里天然就是「一个进程 = 一个会话」，
// 从会话的调用走它自己那个进程，记不到主会话名下。
//
// 环境变量 STAGEFINCH_TRACE=off 可整体关掉（连落盘一起）。

const TRACE_ON = !/^(off|0|false|no)$/i.test(String(readEnv("TRACE") || "").trim());
const trace = createTrace({ sessionId: getSessionId, enabled: TRACE_ON, version: VERSION });

// trace 只是记账，任何情况下都不许它把真正的工具调用搞砸
//
// rpcMeta 是 JSON-RPC 请求里的 params._meta（MCP 规定的元数据槽位，progressToken
// 就住在这儿）。记它是为了回答一个我们自己答不出的问题：**调用方到底有没有在
// _meta 里透传发起调用的 subagent 身份**。agent 内部确实有稳定唯一的 agentId
//（日志里形如 agent_249b96c8-…），如果它顺着 _meta 传下来了，多 agent 并发时的
// 标签页隔离就能零 API 变更地做掉——不传就得另想办法。这个答案只能从真实调用里看，
// 所以按长期诊断能力记进 trace，而不是临时加一行 console.error 看完就删。
const safeBegin = (name, args, rpcMeta, batch) => {
  try {
    return TRACE_ON ? trace.begin(name, args, rpcMeta, batch) : null;
  } catch {
    return null;
  }
};
const safeEnd = (step, info) => {
  try {
    if (step) trace.end(step, info);
  } catch {}
};

/**
 * 这一步落在哪个页面上——**结果里已经答了就别再问一遍**。
 * navigate / read_page / new_tab / click 这些本来就回 tabId+url+title，
 * 而探针问的正是这三样：不接住它们就等于每次工具调用都白发一帧 status 过桥。
 */
function pageFromResult(data, wantTab) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const { tabId, url, title } = data;
  if ((typeof tabId !== "number" && typeof tabId !== "string") || typeof url !== "string" || typeof title !== "string") return null;
  // 点名了另一张页就不算数：这时结果里的 tabId 和「这一步作用在哪」对不上，老老实实去探
  if (wantTab != null && String(wantTab) !== String(tabId)) return null;
  return { tabId, url, title };
}

function profileFromTabArg(wantTab) {
  if (typeof wantTab !== "string") return null;
  const m = /^([a-z][a-z0-9_-]{1,31}):(\d+)$/.exec(wantTab.trim());
  return m ? m[1] : null;
}

async function probeStepPage(wantTab, sid, targetProfile = null) {
  if (!TRACE_ON || !bridgeReady()) return null;
  try {
    const prof = targetProfile || profileFromTabArg(wantTab) || null;
    const st = await callBrowser(
      "status",
      prof ? { profile: prof } : {},
      sid,
      3000,
      { probe: false, ...(prof ? { profileHint: prof } : {}) }
    );
    if (wantTab != null) return (st?.tabs || []).find((t) => String(t.tabId) === String(wantTab)) || null;
    return st?.target || null;
  } catch {
    return null;
  }
}

/** 读 trace 的那一刻，页面**现在**是什么样——这个必须是实测值，所以走 tabs_list */
async function probeCurrentPage(sid) {
  if (!bridgeReady()) return null;
  try {
    const prof = boundProfileFor?.(sid) || null;
    // 同 probeStepPage：探针超时不该再套一轮探针（理由见那里）
    const r = await callBrowser(
      "tabs_list",
      prof ? { profile: prof } : {},
      sid,
      5000,
      { probe: false, ...(prof ? { profileHint: prof } : {}) }
    );
    const mine = (r?.tabs || []).filter((x) => x.isTarget);
    // 持有多个时没有「当前页面」这回事，宁可不给也不挑一个——挑错了比没有更误导
    if (mine.length !== 1) return null;
    const t = mine[0];
    return { tabId: t.tabId, url: t.url, title: t.title, active: t.active };
  } catch {
    return null;
  }
}

/**
 * 每次返回都跟着的这句话不是客套。浏览器状态基本不可重放：
 * ref 一定失效、页面可能已经导航走、点过的「提交」再点一次就是重复下单。
 * 模型很容易看到步骤编号就想「从第 N 步继续」，这里必须把话说死。
 */
function noReplayCaution() {
  return isZh()
    ? "trace 是给人和模型回看用的，**不是重放脚本**：ref 一定已经失效，页面可能已经导航走或登录态过期，" +
        "点过的「提交/下单/发送」再点一次就是重复执行。要接着做，先 browser_read_page 看清页面现在是什么状态、" +
        "确认前面那一步到底做成了没有，再决定下一步；涉及不可逆动作的先问用户。"
    : "Trace is for inspection, NOT a replay script: refs will be stale, the page may have navigated or logged out, " +
        "and repeating a submit/order/send action will duplicate it. Before continuing, call browser_read_page to verify " +
        "current page state and confirm whether prior steps succeeded; ask the user before irreversible actions.";
}

async function traceTool(args = {}, sid = getSessionId()) {
  const dir = defaultTraceDir();
  const caution = noReplayCaution();

  // 跨重启找回：agent 重开会话就是新的 session id、新的进程，内存里那份没了，
  // 但磁盘上还在。用户说的「只能从头再来」有一半是这个场景。
  if (args.list) {
    const files = listTraceFiles(dir).slice(0, 20);
    return {
      dir,
      note: isZh()
        ? "本机最近的会话 trace 文件。要看某一个，用 browser_trace 传 session:'<name 或 session id>'。"
        : "Recent local session trace files. Inspect one with browser_trace using session:'<name or session id>'.",
      current: trace.file,
      files,
      caution,
    };
  }
  if (args.session) {
    const want = String(args.session);
    // 目录穿越防线：resolveTraceFile 做 resolve + 目录前缀校验，`../` 和绝对路径
    // 一律弃掉（见 trace.mjs 里的注释）。别退回原来那种直接 path.join 候选的写法。
    const found = resolveTraceFile(dir, want);
    if (!found) {
      throw new Error(
        isZh()
          ? `没找到会话「${want}」的 trace。先用 browser_trace {list:true} 看有哪些，再用返回的 name 或 session。`
          : `No trace found for session "${want}". Call browser_trace {list:true} first, then pass a returned name or session.`
      );
    }
    // session + step 同给：以前 step 被静默吃掉，回的是整份清单——问「那一步到底怎么了」
    // 得到一屏摘要，而返回值里没有一个字说明 step 没生效。两个都给就按 step 取那一条。
    return {
      ...readTraceFile(found, { limit: args.limit, onlyFailed: !!args.onlyFailed, step: args.step ?? null }),
      caution,
    };
  }

  if (!TRACE_ON) {
    return {
      enabled: false,
      note: isZh()
        ? "本进程的 trace 被 STAGEFINCH_TRACE=off 关掉了，没有任何记录。"
        : "Trace is disabled for this process by STAGEFINCH_TRACE=off; no entries were recorded.",
    };
  }

  const base =
    args.step != null
      ? trace.detail(args.step)
      : trace.list({ limit: args.limit, onlyFailed: !!args.onlyFailed });
  base.currentPage = await probeCurrentPage(sid);
  base.currentPageNote = isZh()
    ? "currentPage 是**现在**的实测页面；每一步里的 url/title 是**那一步执行时**接管的页面，两者可能不同。" +
      "本会话同时持有多个标签页时 currentPage 是 null——那时没有「当前页面」这回事，用 browser_status 看完整清单。"
    : "currentPage is the live page right now; each step's url/title was recorded when that step ran and may differ. " +
      "When this session holds multiple tabs, currentPage is null — use browser_status to see the full list.";
  base.caution = caution;
  return base;
}

/**
 * 从工具返回值里取出「要落盘的那一坨」。
 *
 * `fileField` 允许给一串候选名，**按顺序取第一个真的存在的**。这不是为了灵活，
 * 是因为工具的返回形状可以按情况分叉，而 `outFile` 恰好只会走到其中一支：
 *
 *   `cdp_raw` 正常回 `{result}`，结果过大时回 `{truncated, chars, hint, json}`。
 *   `fileField` 原本写死成 `"json"`，可 outFile 那条路会先把 `maxChars` 顶到
 *   `MAX_SAFE_INTEGER`（落盘要的是全量，截断和它打架）——于是**截断分支永远不会走**，
 *   取的那个字段永远不存在，`JSON.stringify(undefined ?? null)` 落成 4 字节的 `null`。
 *   `browser_cdp` 的 outFile 因此从来没有真正写出过东西（2026-08-31 真浏览器复现）。
 *
 * 单名的老写法照样成立（`browser_eval` 的 `"value"` 不变），所以这里同时收字符串和数组。
 */
function pickFileField(data, field) {
  const names = Array.isArray(field) ? field : [field];
  for (const k of names) if (k in data) return data[k];
  return undefined;
}

async function runTool(spec, rawArgsIn, ctx) {
  let rawArgs = normalizeToolArgs(spec.name, rawArgsIn);
  // 档位闸的第二道。tools/call 那条路在 handle() 里查过一次，batch 的步骤在 plan
  // 阶段查过一次——但 batch 那一次查的是**代入占位符之前**的值。上面的
  // NO_PLACEHOLDER_ARGS 已经把那条缝堵在开跑之前（整批不动，这是 batch 一贯的规矩），
  // 这里再查一次是第二层：闸门和它守的那个值之间只要还隔着一次改写，就该在**紧挨执行**
  // 的地方再确认一遍实际生效的值。凭据面上宁可多查一次。
  const tierDenied = revealDenied(spec.name, rawArgs);
  if (tierDenied) throw new Error(tierDenied);
  // outFile 是 Node 这一侧的事，扩展不认识它；而且落盘要的是完整结果，
  // 分块/截断参数会和它打架，一并摘掉
  if (
    (spec.fileField || spec.imageFile || spec.name === "browser_cookies_export") &&
    typeof rawArgs.outFile === "string" &&
    rawArgs.outFile.trim() !== ""
  ) {
    resolveWritePath(rawArgs.outFile);
  }
  const outFile = spec.fileField ? rawArgs.outFile : undefined;
  const appendMode = spec.fileField ? !!rawArgs.append : false;
  if (outFile) {
    rawArgs = { ...rawArgs };
    delete rawArgs.outFile;
    delete rawArgs.append;
    delete rawArgs.offset;
    delete rawArgs.length;
    // cdp_raw 默认 20000 字符就截断，落盘时这个上限没有意义
    if ("maxChars" in spec.inputSchema.properties) rawArgs.maxChars = Number.MAX_SAFE_INTEGER;
    if (spec.name === "browser_fetch" || spec.name === "browser_request_detail") {
      rawArgs._forOutFile = true;
      if (rawArgs.maxBody === undefined) {
        rawArgs.maxBody = spec.name === "browser_request_detail" ? 5_000_000 : 10_000_000;
      }
    }
  }
  const { sid } = ctx;
  // 读日志这件事本身不该出现在日志里，否则一翻 trace 就把 trace 冲淡了
  const step = spec.local ? null : safeBegin(spec.name, rawArgs, ctx.rpcMeta, ctx.batch);
  let hasBridgePage = false;
  let bridgePage = null;
  let resolvedProfileId = null;
  try {
    // 少数工具需要在 Node 这一端先把关（目前只有上传：查文件存不存在、
    // 算字节数），扩展在浏览器里做不了这件事
    const args = spec.prepare ? spec.prepare(rawArgs) : rawArgs;
    // 等待类工具的 timeoutMs 是调用方定的，可能比桥接的默认超时还长。
    // 不按它放宽的话，桥接会先一步杀掉调用，报出来的是「浏览器 60000ms 未响应
    // （页面可能有未处理的弹窗，或标签页已关闭）」——把「条件没成立」说成
    // 「浏览器没响应」，指的方向完全不对。
    let dispatchedBid = null;
    let data;
    if (spec.local) {
      data = await spec.local(args, sid, ctx);
    } else {
      try {
        data = await callBrowser(spec.tool, args, sid, spec.timeoutFor ? spec.timeoutFor(args) : undefined, {
          onDispatch: (bid, abortOne) => {
            dispatchedBid = bid;
            ctx.onBridgeCall?.(bid, abortOne);
          },
          onPage: (pg) => {
            hasBridgePage = true;
            bridgePage = pg || null;
          },
          onProfile: (pid) => {
            if (pid) resolvedProfileId = pid;
          },
          profileHint: ctx.batchProfile,
          agent: ctx.agentInfo,
          batchHint:
            ctx.batch && typeof ctx.batch.stepIndex === "number"
              ? { stepIndex: ctx.batch.stepIndex, isLast: ctx.batch.isLast }
              : null,
        });
      } finally {
        if (dispatchedBid !== null) ctx.onBridgeDone?.(dispatchedBid);
      }
    }
    // 少数工具要在结果里补上只有 Node 这一侧知道的东西（目前只有 status 的
    // sessionOrigin：sid 是派生的还是回落的，扩展那头看不出来）。
    // 只加工真正的返回值——带 outFile 的工具下面会把 data 换成落盘摘要，
    // 那时补什么都没意义，所以 post 必须排在它前面
    if (spec.post && data && typeof data === "object" && !Array.isArray(data)) {
      // 第三个参数是**没经过 prepare 的**原始入参：有些 post 要看只属于 Node 这一侧的
      // 参数（cookies_export 的 outFile 就是——它会被 prepare 摘掉，不发给扩展）
      data = spec.post(data, ctx, rawArgs);
    }
    // 截图默认落盘、只回元信息。图片不进上下文是默认，不是选项
    if (spec.imageFile && data && typeof data === "object" && data.image) {
      // outFile 和 inline **不是二选一**：同时给就两件事都做——落盘，再把图也回给你。
      // 以前 inline 优先、outFile 被静默忽略：用户明确指了一个路径，返回里连提都不提，
      // 事后去那个路径找图只会找到空气（而且没有任何一句话说它没写）。
      const saved = !rawArgs.inline || rawArgs.outFile ? saveShot(data, rawArgs.outFile) : null;
      data = rawArgs.inline ? { ...data, ...(saved || {}) } : saved;
    }
    if (outFile) {
      const raw = data && typeof data === "object" ? pickFileField(data, spec.fileField) : data;
      const payload = typeof raw === "string" ? raw : JSON.stringify(raw ?? null);
      // 落盘前的凭据闸。**必须排在 saveToFile 前面**——下面那道 guardSecretResult 排在
      // 落盘之后，对磁盘上那份毫无作用（见 fileSecretDenied 的头注释：这正是
      // 「eval 读 cookie 写盘、再 cat 出来」那条链能闭合的原因）。命中就抛，一个字节不写。
      const denied = spec.secretGuard ? fileSecretDenied(spec.name, raw, payload, rawArgs, outFile) : null;
      if (denied) throw new Error(denied);
      // 摘要要盖掉 data，否则 trace 会把整份数据又写一遍到 trace 文件里
      data = {
        // raw 一并传下去：摘要要的那棵树就在手里，没必要把 payload 再 parse 回来
        ...saveToFile(outFile, appendMode, payload, raw),
        ...(data?.valueLength != null ? { valueLength: data.valueLength } : {}),
        ...(data?.chars != null ? { sourceChars: data.chars } : {}),
        ...(data?.hint ? { hint: data.hint } : {}),
      };
    }
    // 凭据闸排在落盘之后，顺序是刻意的：走 outFile 时明文由本进程直接写成 0600
    // 文件、不进上下文，这时 data 已经是文件摘要，没有明文可隐——那条路本来就是安全的，
    // 不该被这道闸打成码（否则用户要的那份文件里就全是 <已隐去>）
    if (spec.secretGuard) {
      data = guardSecretResult(spec.name, data, rawArgs);
    } else if (data && typeof data === "object" && !Array.isArray(data)) {
      const declaresReveal = !!spec.inputSchema?.properties?.revealSecrets;
      if (!(rawArgs?.revealSecrets === true && declaresReveal)) {
        if (spec.name === "browser_read_page" && (data?.text || data?.snapshot || data?.extracted)) {
          if (hasSecrets(data)) {
            const red = redactSecrets(data);
            if (red.hit) data = { ...red.value, secretsWithheld: true };
          }
        } else if (data.snapshot && typeof data.snapshot === "object" && hasSecrets(data.snapshot)) {
          const red = redactSecrets(data.snapshot);
          if (red.hit) data = { ...data, snapshot: red.value, secretsWithheld: true };
        }
      }
    }
    if (step) {
      const stepProfile = resolvedProfileId || rawArgs?.profile || ctx.batchProfile || profileFromTabArg(rawArgs?.tabId) || null;
      const page =
        pageFromResult(data, rawArgs?.tabId) ||
        (hasBridgePage ? bridgePage : await probeStepPage(rawArgs?.tabId, sid, stepProfile));
      safeEnd(step, { ok: true, data, page, profileId: resolvedProfileId });
    }
    return data;
  } catch (e) {
    if (step) {
      const stepProfile = resolvedProfileId || rawArgs?.profile || ctx.batchProfile || profileFromTabArg(rawArgs?.tabId) || null;
      const page = hasBridgePage
        ? bridgePage
        : !resolvedProfileId && !CDP_MODE
          ? null
          : await probeStepPage(rawArgs?.tabId, sid, stepProfile);
      safeEnd(step, { ok: false, error: e, page, profileId: resolvedProfileId });
    }
    throw e;
  }
}

const { guardSecretResult, fileSecretDenied, revealDenied } = createSecretGates({
  getByName: (name) => BY_NAME.get(name),
  getConfig: () => CONFIG,
});

const batchTool = createBatchTool({
  getByName: (name) => BY_NAME.get(name),
  hasTool: (name) => BY_NAME.has(name),
  isVisible: (name) => VISIBLE.has(name),
  disabledHint,
  normalizeToolArgs: (name, args) => normalizeToolArgs(name, args),
  revealDenied,
  runTool,
});

const { TOOLS, BY_NAME, TOOL_ANNOTATIONS, INSTRUCTIONS, normalizeToolArgs, defuseForDsh } = initToolRegistry({
  version: VERSION,
  devMode: DEV_MODE,
  traceTool,
  batchTool,
  bridgeCounters,
  toolLayerVersion,
  toolLayerUnknown,
  toolLayerBootedAt,
  updateNotice,
  getSessionId,
});

// ------------------------------------------------------------ 工具档位与裁剪


/** 当前生效的配置。启动时读一次；watch 到变化就换掉。坏配置不换（见 config.mjs 铁律 1）。 */
let CONFIG = null;

/**
 * 最严的那一档。**算出来，不写死**：档位表将来加一档时，这里要跟着走的是「最严」
 * 这个意思，不是 "observe" 这个字符串。启动读不了配置时按它起（见 initConfig）。
 */
const STRICTEST_PROFILE = [...cfgFile.PROFILES].sort((a, b) => (TIER_RANK[a] ?? 99) - (TIER_RANK[b] ?? 99))[0];

/**
 * 按当前配置算出「哪些工具可见」。
 *
 * 顺序：档位圈定大类 → enable 单独放行 → disable 一票否决。
 * disable 最后生效是刻意的：用户既写了档位又点名关掉某个工具时，
 * 「关掉」这个更具体、更保守的意图应该赢。
 */
function visibleNames(cfg = CONFIG) {
  const { profile, disable, enable } = cfg.tools;
  const cap = TIER_RANK[profile] ?? TIER_RANK.full;
  const on = new Set();
  for (const t of TOOLS) {
    const tier = TOOL_TIER[t.name];
    // 没登记档位的工具：当作 full（保守，不会误放进 readonly），
    // 同时这是个 bug，test-sw 会先一步把它拦下来
    if ((TIER_RANK[tier] ?? TIER_RANK.full) <= cap) on.add(t.name);
  }
  for (const n of enable) if (BY_NAME.has(n)) on.add(n);
  for (const n of disable) on.delete(n);
  return on;
}

let VISIBLE = null; // Set<string>，随配置变
function visibleTools() {
  return TOOLS.filter((t) => VISIBLE.has(t.name));
}

/**
 * 被配置关掉的工具被调用时说什么。
 *
 * 关键是**不能报「未知工具」**：模型手里的系统提示可能是配置改之前拉的，它调一个
 * 那时候还在的工具是合理行为。报「不存在」会让它以为自己记错了名字，接着换着法子重试；
 * 说清楚「用户关掉了、去哪儿开、拿什么替代」，它才会改道。
 */
/**
 * 装上配置：启动读一次，之后盯着文件热更新。
 *
 * 热更新到底能不能被客户端吃到，取决于对面认不认 notifications/tools/list_changed。
 * 认的（MCP SDK 那一系）当场重拉工具表；不认的要等它自己重连 MCP。
 * 我们这边能做的是**如实发通知**，以及在工具集合真的变了时才发——
 * 配置文件被碰了但可见工具没变（比如改的是别的字段），发通知只会让客户端白跑一趟。
 */
function applyConfig(loaded, { notify = false } = {}) {
  if (loaded.value === null) {
    // 失败关闭：保住上一份好的。绝不回落成默认值——默认比用户的设置宽松，
    // 那等于替他把关掉的工具打开，还没人告诉他
    logErr(`配置读不了，继续用上一份好的：${loaded.problems.join("；")}`);
    return false;
  }
  for (const p of loaded.problems) logErr(`配置：${p}`);
  for (const n of loaded.notes || []) logErr(`配置：${n}`);
  CONFIG = loaded.value;
  onConfigUpdated?.(CONFIG);
  const next = visibleNames(CONFIG);
  const changed = !VISIBLE || VISIBLE.size !== next.size || [...next].some((n) => !VISIBLE.has(n));
  VISIBLE = next;
  if (changed && notify) {
    write({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
    logErr(`工具表变了（${VISIBLE.size}/${TOOLS.length} 个可见），已发 tools/list_changed`);
  }
  return changed;
}

function initConfig() {
  const first = cfgFile.loadSync();
  if (first.value === null) {
    // 启动时就读不了：这时没有「上一份好的」可保。
    //
    // **不能用默认值起**（2026-09-06 修）：DEFAULTS.tools.profile 是 full，也就是最宽松
    // 的那一档。于是「把档位设成观察的用户，配置文件被截断（磁盘满、写到一半、手改打错
    // 一个字母）」下一次启动就悄悄回到了完全档——config.mjs 铁律 1 写的正是这件事：
    // 静默回落到比用户设置更宽松的值是安全事故，不是容错。热更新那条路（applyConfig）
    // 一直守着「保住上一份好的」，启动这条路以前是漏的。
    //
    // 改成按**最严档**起：失败方向从「悄悄放宽」翻成「当场变响」——模型第一次调
    // click/eval 就会撞到「已被用户关掉」，用户会来看这一行 stderr。宽松那侧没人会发现。
    const strict = cfgFile.defaults();
    strict.tools.profile = STRICTEST_PROFILE;
    CONFIG = strict;
    logErr(
      `配置文件有问题，本次按最严档位（${STRICTEST_PROFILE}）启动，你的设置没有生效——` +
        `修好 ${cfgFile.CONFIG_FILE} 再重启客户端：${first.problems.join("；")}`
    );
  } else {
    CONFIG = first.value;
    for (const p of first.problems) logErr(`配置：${p}`);
    for (const n of first.notes || []) logErr(`配置：${n}`);
  }
  VISIBLE = visibleNames(CONFIG);

  const w = cfgFile.watch((loaded) => applyConfig(loaded, { notify: true }));
  if (!w.ok) logErr(`配置热更新没起来（${w.error?.message}）：改了要重连 MCP 才生效`);
  return w;
}

/* 被关掉的工具被调用时说什么：报「这个工具已被用户关掉」而不是「未知工具」，并把现在还能用的工具名单一次给全。 */
/**
 * 被关掉的工具被调用时说什么。撞上这个错说明模型手里的工具表是配置改之前拉的。
 *
 * 只有两句：出了什么事 + 现在能用哪些。能用的名单必须给全——只说「这一个不能用」，
 * 模型会挨个去试别的，试一个撞一次。名单本身就是「别的都别试」，不用再叮嘱。
 * 档位/disable 这些是我们的内部机制，模型不需要懂它们才能改道，不解释。
 * 名单按 TOOLS 的顺序列（不按 Set 插入顺序）：同一份配置每次报错文本相同。
 */
function disabledHint(name) {
  const on = TOOLS.filter((t) => VISIBLE.has(t.name)).map((t) => t.name);
  return isZh()
    ? `${name} 已被用户在 Stagefinch 的设置里关掉了（不是不存在，重试不会回来）。当前可用的工具：${on.join("、")}。`
    : `${name} is disabled in the user's Stagefinch settings (it is not missing, and retrying will not enable it). Currently enabled tools: ${on.join(", ")}.`;
}

// ---------------------------------------------------------------- MCP 处理

/**
 * `tools/list` 的工具数组。两个时代用的是**同一份**——年代差别只体现在外面那层
 * result 上（modern 多 resultType / ttlMs / cacheScope / _meta），工具本身一字不差。
 */
function listedTools() {
  const clientInfo = bridge.getClientInfo();
  return visibleTools().map(({ name, description, inputSchema }) =>
    defuseForDsh({ name, description, inputSchema, annotations: TOOL_ANNOTATIONS[name] }, clientInfo)
  );
}

/**
 * 服务端身份。`description` / `websiteUrl` 是 `Implementation` 上的可选字段
 * （2025-11-25 起有），两个时代都带：更早的客户端把不认识的键忽略掉就是了，
 * JSON-RPC 的 result 本来就是开放对象。
 */
const SERVER_INFO = {
  name: NAME,
  version: VERSION,
  description: "Local AI browser automation & Chrome MCP server — drive your real signed-in Chrome instead of a blank browser",
  websiteUrl: "https://stagefinch.dev",
};

/*
 * 这一帧属于哪个时代。**整个双时代分流只看这一个判据**：这一帧带没带
 * `_meta["io.modelcontextprotocol/protocolVersion"]`。
 * 返回值：字符串 = 这一帧自报的 modern 协议版本；null = 没自报，按 legacy 处理。
 * 空串、非字符串都按「没自报」算——判据的失败方向必须是**退回 legacy**。
 */
/**
 *
 * 规范原文（2026-07-28 basic/versioning）：「A request carrying modern per-request
 * `_meta` is served statelessly according to this revision. An `initialize` request
 * selects legacy semantics.」
 *
 * 返回值：字符串 = 这一帧自报的 modern 协议版本；null = 没自报，按 legacy 处理。
 * 空串、非字符串都按「没自报」算——判据的失败方向必须是**退回 legacy**，
 * 因为 legacy 是今天所有客户端走的那条路，认错方向就是把能用的客户端弄坏。
 */
function eraVersion(params) {
  const v = params && typeof params === "object" ? params._meta?.[META_PROTOCOL_VERSION] : undefined;
  return typeof v === "string" && v ? v : null;
}

/*
 * modern 帧的 result 外壳：补上必带的 `resultType`，以及 `_meta` 里的 serverInfo。
 * legacy 帧一个字节都不加——这是兼容性底线，`modern` 为 false 时走的就是原来那个 `reply`。
 */
/**
 * modern 帧的 result 外壳：`resultType` 是 2026-07-28 **必带**的
 * （basic/index：「The `result` MUST include a `resultType` field」），
 * `_meta.io.modelcontextprotocol/serverInfo` 是 SHOULD。
 *
 * legacy 帧一个字节都不加——这是兼容性底线，`replyEra` 的 modern 参数为 false 时
 * 走的就是原来那个 `reply`。
 */
function replyEra(id, result, modern, extra) {
  if (!modern) {
    reply(id, result);
    return;
  }
  reply(id, {
    resultType: "complete",
    ...result,
    ...(extra || {}),
    _meta: { [META_SERVER_INFO]: SERVER_INFO },
  });
}

/**
 * 正在飞的 `tools/call`，按 JSON-RPC id 记账（键统一成字符串：id 可以是数字也可以是
 * 字符串，`notifications/cancelled` 的 requestId 同样两种都可能，不统一就配不上对）。
 *
 * 存在的唯一理由是 `notifications/cancelled` 要**真的**把活停掉：
 * 规范（basic/patterns/cancellation）说服务端 SHOULD「Stop processing the cancelled
 * request / Free associated resources / **Not send a response** for the cancelled request」。
 * 以前这一帧是收下就丢，浏览器那头照样跑完，客户端 Ctrl-C 之后动作还在继续。
 */
const inflightCalls = new Map();

/*
 * 会发进度通知的工具：**时长由页面决定、不由我们决定**的那些。
 */
/**
 *
 * 为什么不是「所有工具都发」：规范（basic/patterns/progress）说双方 SHOULD 做限流，
 * 而 `browser_status` 这类几十毫秒就回的调用，每次配两条通知只是噪声。
 * 为什么不是「只发这四个」：判据是「等的是页面」，凡符合的都该有，
 * 挑四个写死等于把判据换成清单，加新工具时没人知道该不该进。
 */
const PROGRESS_TOOLS = new Set([
  "browser_navigate",
  "browser_read_page",
  "browser_refresh_refs",
  "browser_find",
  "browser_wait_for",
  "browser_network_wait",
  "browser_screenshot",
  "browser_click",
  "browser_upload_file",
  "browser_batch",
]);
/**
 * 延迟进度工具：常见调用几十毫秒就回（p50 ~26ms），绝不该为每次短求值平白发 2 条通知；
 * 但一旦挂起超过 PROGRESS_TICK_MS（如长 async eval / 慢 fetch / 大型 fullAXTree），
 * 就按同样 2.5s 间隔发心跳，避免支持 progress-reset 的客户端在 60s 时以 -32001 强杀。
 */
const DELAYED_PROGRESS_TOOLS = new Set(["browser_eval", "browser_fetch", "browser_cdp"]);
/** 等待期间隔多久报一次「还在等」。慢工具动辄几十秒，2.5s 一条既看得见又不刷屏 */
const PROGRESS_TICK_MS = 2500;
/** 被取消的调用抛的那句话。不落到客户端（我们不回包），只用于把 await 链拆开 */

/**
 * 一次 `tools/call` 的记账：取消 + 进度。
 *
 * 两件事共用一个入口是刻意的——它们盯的是同一个东西：「这一次调用现在到哪一步了」。
 * 分成两套记账，就会出现「进度还在滴答、调用其实已经被取消」这种自相矛盾的输出。
 */
function beginCall(key, toolName, meta) {
  const token = meta && typeof meta === "object" ? meta.progressToken : undefined;
  const hasToken = typeof token === "string" || (typeof token === "number" && Number.isFinite(token));
  const immediateProgress = hasToken && PROGRESS_TOOLS.has(toolName);
  const delayedProgress = hasToken && DELAYED_PROGRESS_TOOLS.has(toolName);
  const wantsProgress = immediateProgress || delayedProgress;
  /** 这一次 tools/call 派生出的桥接调用（batch 会有好几次），值是「当场把它打回」的函数 */
  const bridge = new Map();
  const entry = {
    cancelled: false,
    reason: null,
    abort() {
      for (const [bid, abortOne] of [...bridge]) {
        bridge.delete(bid);
        try {
          abortOne();
        } catch {}
        sendCancelFrame(bid);
      }
    },
  };
  if (key !== null) inflightCalls.set(key, entry);
  const t0 = Date.now();
  let n = 0;
  let timer = null;
  /**
   * 三段都是**实测值**，没有一个是编的：发出去了、等了多久、花了多久。
   * 规范只要求 progress 单调递增（total 可以不给），所以这里用「第几条」当 progress，
   * 真正有信息量的东西放 message——凭空造一个 0.6/1.0 的百分比才是假进度。
   */
  const tick = (message) => {
    if (!wantsProgress) return;
    write({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: token, progress: ++n, message } });
  };
  if (immediateProgress) {
    tick(isZh() ? `已发出 ${toolName}，等待浏览器返回` : `Sent ${toolName}, waiting for browser response`);
  }
  if (wantsProgress) {
    timer = setInterval(
      () =>
        tick(
          isZh()
            ? `${toolName} 仍在等待浏览器返回（已 ${Date.now() - t0}ms）`
            : `${toolName} still waiting for browser response (${Date.now() - t0}ms elapsed)`
        ),
      PROGRESS_TICK_MS
    );
    timer.unref?.();
  }
  return {
    /** callBrowser 派出一次桥接调用时回调：登记它，好在取消时当场打回 */
    onBridgeCall(bid, abortOne) {
      if (entry.cancelled) {
        // 取消先到、调用后发（batch 的后续步骤）：不给它开始的机会
        try {
          abortOne();
        } catch {}
        sendCancelFrame(bid);
        return;
      }
      bridge.set(bid, abortOne);
    },
    onBridgeDone(bid) {
      if (bid != null) bridge.delete(bid);
    },
    /** 收尾。返回 false = 这一帧被取消了，**一个字都不许回** */
    done() {
      if (timer) clearInterval(timer);
      bridge.clear();
      if (key !== null && inflightCalls.get(key) === entry) inflightCalls.delete(key);
      if (entry.cancelled) return false;
      if (immediateProgress || n > 0) {
        tick(isZh() ? `${toolName} 完成（${Date.now() - t0}ms）` : `${toolName} completed (${Date.now() - t0}ms)`);
      }
      return true;
    },
  };
}

async function handle(msg) {
  const { id, method, params } = msg;
  const askedVersion = eraVersion(params);
  // `initialize` 永远按 legacy 处理，哪怕它带了 modern `_meta`——规范原文就是
  // 「An `initialize` request selects legacy semantics」，而且 2026-07-28 根本没有
  // 这个方法，带着它来的客户端要么是在探测，要么是自己写拧了
  const modern = askedVersion !== null && method !== "initialize";

  // ---- modern 帧的两道入口闸。两条都是 MUST，且都要排在真正干活之前 ----
  if (modern || method === "server/discover") {
    // ① 版本闸。规范（basic/versioning）：「If the server does not implement the
    //    requested version … it **MUST** respond with an UnsupportedProtocolVersionError
    //    listing the versions it does support」。
    //    这一条同时是 stdio 探测里那个「recognized modern error」——回它等于对双时代
    //    客户端说「我是 modern 服务端，别退回 initialize」，所以它必须真的正确。
    if (askedVersion !== null && !ALL_PROTOCOLS.includes(askedVersion)) {
      replyError(id, ERR_UNSUPPORTED_PROTOCOL_VERSION, "Unsupported protocol version", {
        supported: ALL_PROTOCOLS,
        requested: askedVersion,
      });
      return;
    }
    // ② 必填字段闸。规范（basic/index「Per-request protocol fields」）：
    //    protocolVersion 和 clientCapabilities 两个都是 Required，
    //    「A request missing any required field is malformed; the server **MUST** reject
    //    it with JSON-RPC error code `-32602`」。
    //    `server/discover` 只存在于 modern 时代，所以不带 `_meta` 的 discover 同样落这一条
    //    ——而 -32602 恰好也是 stdio 探测规定里「任何其它错误 → 判定为 legacy 服务端」
    //    的合法答案，legacy 客户端不会因此坏掉。
    const caps = params && typeof params === "object" ? params._meta?.[META_CLIENT_CAPABILITIES] : undefined;
    if (askedVersion === null || !caps || typeof caps !== "object" || Array.isArray(caps)) {
      replyError(
        id,
        -32602,
        isZh()
          ? `${method} 缺少 2026-07-28 要求的每帧 _meta 字段（${META_PROTOCOL_VERSION}、${META_CLIENT_CAPABILITIES}）`
          : `${method} is missing required 2026-07-28 per-request _meta fields (${META_PROTOCOL_VERSION}, ${META_CLIENT_CAPABILITIES})`
      );
      return;
    }
    // clientInfo 是 SHOULD 不是 MUST，有就收下当身份用——和 legacy 那条路
    // （initialize 的 clientInfo）落到同一个变量，下游一律不用知道是哪个时代给的
    const ci = params._meta?.[META_CLIENT_INFO];
    if (ci && typeof ci === "object" && !bridge.getClientInfo()) {
      bridge.setClientInfo(ci);
      probeIdentityLater();
    }
  }

  // `server/discover`：2026-07-28 规定服务端 **MUST** 实现。
  //
  // 为什么它必须和上面那两道闸、以及下面 modern 的 result 形状**同一次发版**：
  // 一旦这里回出 DiscoverResult，双时代客户端就判定我们是 modern 服务端，
  // **不会**再退回 `initialize`（stdio backward-compatibility 的三分支）。
  // 只上这一条、不上其余的，等于亲手把今天唯一能用的那条路掐了。
  if (method === "server/discover") {
    reply(id, {
      resultType: "complete",
      supportedVersions: ALL_PROTOCOLS,
      capabilities: { tools: { listChanged: true } },
      instructions: INSTRUCTIONS,
      // DiscoverResult extends CacheableResult：ttlMs / cacheScope 是必填
      ttlMs: DISCOVER_TTL_MS,
      cacheScope: "private",
      _meta: { [META_SERVER_INFO]: SERVER_INFO },
    });
    return;
  }

  switch (method) {
    case "initialize": {
      updateNotice.start(); // 握手时开查，等第一次工具调用返回时结果多半已经到了
      // 客户端自报的家门。它只是身份的第一段，另外三段（形态/工作区/会话名）在本机取证，
      // 放到回完这一帧之后再算。之后每一帧 call 都带着拼好的结果
      bridge.setClientInfo(params?.clientInfo && typeof params.clientInfo === "object" ? params.clientInfo : null);
      probeIdentityLater();
      const asked = params?.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOLS.includes(asked) ? asked : SUPPORTED_PROTOCOLS[0];
      reply(id, {
        protocolVersion,
        // 配置改了工具表要能当场跟着变（见 applyConfig）。认这个通知的客户端会重拉
        // tools/list；不认的要等它自己重连 MCP —— 我们只负责如实发出去。
        capabilities: { tools: { listChanged: true } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      });
      return;
    }
    case "notifications/initialized":
      return;
    case "notifications/cancelled": {
      // 真的把活停掉。以前这里是 `return;`——收下就丢，浏览器那头照样跑完。
      const key = params?.requestId === undefined || params?.requestId === null ? null : String(params.requestId);
      const entry = key === null ? null : inflightCalls.get(key);
      // 规范（cancellation「Error Handling」）：无效的取消通知一律**忽略**，
      // 不认识的 id、已经跑完的调用都算无效——通知没有回执，这里绝不能往回写任何东西
      if (!entry) return;
      entry.cancelled = true;
      entry.reason = typeof params?.reason === "string" ? params.reason : null;
      logErr(`收到取消：requestId=${key}${entry.reason ? `（${entry.reason}）` : ""}，正在中止`);
      try {
        entry.abort();
      } catch {}
      return;
    }
    case "ping":
      // 2026-07-28 把 ping 整个删掉了，所以正常情况下 modern 客户端不会发它；
      // 真发了也照答，只是 result 的壳跟着它自报的时代走
      replyEra(id, {}, modern);
      return;
    case "tools/list":
      // 两个时代的 tools 数组是**同一份**（见 listedTools）。modern 多的那三样是
      // ListToolsResult extends CacheableResult 要的：resultType / ttlMs / cacheScope
      replyEra(id, { tools: listedTools() }, modern, { ttlMs: TOOLS_TTL_MS, cacheScope: "private" });
      return;
    case "tools/call": {
      const spec = BY_NAME.get(params?.name);
      if (!spec) {
        replyError(id, -32602, isZh() ? `未知工具: ${params?.name}` : `Unknown tool: ${params?.name}`);
        return;
      }
      // 被用户关掉的工具：报「关掉了」而不是「不存在」。模型手里的工具表可能是配置改之前
      // 拉的，说它不存在会让它以为自己记错名字，接着换着法子重试。见 disabledHint。
      //
      // 走 `isError:true` 的**内容**而不是协议错误：SEP-1303（2025-11-25 minor #5）明说
      // 「Input validation errors should be returned as Tool Execution Errors … so the
      // model can self-correct」，2026-07-28 的 server/tools「Error Handling」把它固化成
      // 「Clients **SHOULD** provide tool execution errors to language models to enable
      // self-correction」。协议错误多数客户端会渲染成「MCP 报错」而不喂回模型，
      // 那样 disabledHint 里那份「现在能用哪些」的名单模型一个字都读不到——
      // 而那份名单正是这段注释的全部意图。
      if (!VISIBLE.has(params.name)) {
        replyEra(id, { content: [{ type: "text", text: disabledHint(params.name) }], isError: true }, modern);
        return;
      }
      let normArgs;
      try {
        normArgs = normalizeToolArgs(params.name, params?.arguments);
      } catch (e) {
        replyEra(id, { content: [{ type: "text", text: String(e?.message || e) }], isError: true }, modern);
        return;
      }
      {
        const denied = revealDenied(params.name, normArgs);
        if (denied) {
          replyEra(id, { content: [{ type: "text", text: denied }], isError: true }, modern);
          return;
        }
      }
      // 这一次调用属于哪个 agent。整条链路上只在这里派生一次，
      // 往下（过桥、从会话代发、trace 探针）一律透传这个值
      const { sid, sidFrom, sidCaller } = sidFor(params?._meta);
      // 同一份 _meta 还带着会话身份（ZCode 的 session_id / Trae 的 chatSessionId），
      // 会话标题就是靠它精确归属的——存下来给下一次 refreshAgentInfo 用。
      // opencode 的帧里没有会话身份，它靠的是**这一次调用的工具名 + 收到时刻**
      // （见 agent-identity.mjs 的 opencodeSessionOf），所以工具名也要一起存。
      // **排在 beginCall 之前**：beginCall 一旦落表，中间任何一句抛出去都会让这条记录
      // 永远留在 inflightCalls 里（handle 的调用方只会回一个 -32603，不经过 track.done）
      noteRpcMeta(params?._meta, params?.name);
      const agentInfo = agentForFrame();
      // 取消 / 进度的记账。两件事共用一个入口是刻意的：它们盯的是同一个东西
      // ——「这一次 tools/call 现在到哪一步了」
      const key = id === undefined || id === null ? null : String(id);
      const track = beginCall(key, params?.name, params?._meta);
      const ctx = {
        sid,
        sidFrom,
        sidCaller,
        rpcMeta: params?._meta,
        agentInfo,
        onBridgeCall: track.onBridgeCall,
        onBridgeDone: track.onBridgeDone,
      };
      // CDP 模式下「重载扩展」这件事不存在：工具层是本进程 import 进来的模块。
      // 在这里就报掉，别让它一路走到扩展侧变成一次「看起来成功了」的空动作——
      // 用它的人正是在改代码，误以为新代码生效了是最坏的结果。
      if (CDP_MODE && params?.name === "browser_reload_extension") {
        track.done();
        replyEra(
          id,
          {
            content: [
              {
                type: "text",
                text: isZh()
                  ? "CLI/headless 模式（STAGEFINCH_LAUNCH=1）没有扩展可重载：工具层是 MCP server " +
                    "进程里 import 的 extension/sw.js。改了代码请重启这个 MCP server 进程；" +
                    "浏览器不用重启（它是独立进程，下次会被自动收养，标签页和登录态都还在）。"
                  : "CLI/headless mode (STAGEFINCH_LAUNCH=1) has no Chrome extension to reload: the tool layer is " +
                    "extension/sw.js imported directly into this MCP server process. Restart this MCP server process " +
                    "after editing code; the browser itself does not need a restart (it runs independently and will be " +
                    "re-adopted with tabs and login state intact).",
              },
            ],
            isError: true,
          },
          modern
        );
        return;
      }
      try {
        const data = await runTool(spec, normArgs, ctx);
        const content = toContent(data);
        // 有新版就搭一条在末尾。只搭一次，且只搭在成功的返回上——
        // 失败的返回里，模型正在读错误原因，多一句无关的话只会干扰判断。
        const notice = updateNotice.take();
        if (notice) content.push({ type: "text", text: notice });
        const mismatch = versionMismatchNotice();
        if (mismatch) content.push({ type: "text", text: mismatch });
        // 被取消的调用**一个字都不回**（规范：「Not send a response for the cancelled
        // request」）。track.done() 报 false 就是这一种
        if (track.done()) replyEra(id, { content, isError: false }, modern);
      } catch (e) {
        if (track.done()) {
          replyEra(id, { content: [{ type: "text", text: String(e?.message || e) }], isError: true }, modern);
        }
      }
      return;
    }
    default:
      if (typeof method === "string" && method.startsWith("notifications/")) return;
      replyError(id, -32601, isZh() ? `不支持的方法: ${method}` : `Unsupported method: ${method}`);
  }
}

// --------------------------------------------------------------------- 启动

// CDP 模式：工具层跑在本进程里，于是它的异常也在本进程里。
//
// 桌面模式下工具层在 service worker 里，抛出去顶多废掉那一次调用；CDP 模式下
// 一个没人接的定时器异常会**把整个 MCP server 带走**，客户端只看到
// Connection closed，什么线索都没有。所以这里兜住，记下来，接着服务。
// （踩过一次：sw.js 的 reload_extension 在 setTimeout 里调 chrome.runtime.reload()，
// shim 当时抛了，进程当场没了，表现是下一次 tools/call 干等到超时。）
if (CDP_MODE) {
  const guard = (kind) => (e) => {
    try {
      process.stderr.write(`[stagefinch] 兜住一个${kind}：${e?.stack || e?.message || e}\n`);
    } catch {}
  };
  process.on("uncaughtException", guard("未捕获异常"));
  process.on("unhandledRejection", guard("未处理的 Promise 拒绝"));
}

// 配置要在 startBridge 之前装好：initialize / tools/list 可能在桥接就绪之前就到了，
// 那时候 VISIBLE 必须已经是对的。这也是配置放文件而不是问扩展要的原因——
// 这一刻扩展多半还没连上。
initConfig();

// 两种模式都先竞争 socket：抢到的当主，抢不到的当从把调用转给主。
// CDP 模式下「主」额外负责起浏览器和跑工具层（见 startCdpMode）。
startBridge();

// 每个会话一个 trace 文件，用久了目录里会堆上千个。启动后延迟清理，
// 不占启动路径——桥接就绪比这件事要紧得多。
if (TRACE_ON) {
  const t = setTimeout(() => {
    try {
      pruneTraceDir(defaultTraceDir(), { keepFile: trace.file });
    } catch {}
  }, 1500);
  t.unref?.();
}
