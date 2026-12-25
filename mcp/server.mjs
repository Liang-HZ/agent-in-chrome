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

import fs from "node:fs";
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

const NAME = "stagefinch";
const VERSION = "0.63.0";
/** 本进程起来的时刻。CDP 模式下工具层就在本进程里，它也是「工具层代码的加载时刻」 */
const PROCESS_STARTED_AT = Date.now();

if (process.argv[2] === "--compare-versions") {
  const out = process.argv.slice(3).map((pair) => {
    const [a, b] = pair.split(":");
    return `${pair} ${isNewerVersion(a, b) ? "newer" : "not-newer"}`;
  });
  fs.writeSync(1, out.join("\n") + "\n");
  process.exit(0);
}

const SUPPORTED_PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const MODERN_PROTOCOLS = ["2026-07-28"];
const ALL_PROTOCOLS = [...MODERN_PROTOCOLS, ...SUPPORTED_PROTOCOLS];
/** `_meta` 里那几个被规范保留的键。只在这里写一次，免得各处拼字符串拼错 */
const META_PROTOCOL_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_CLIENT_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
const META_CLIENT_INFO = "io.modelcontextprotocol/clientInfo";
const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";
const ERR_UNSUPPORTED_PROTOCOL_VERSION = -32022;
const TOOLS_TTL_MS = 60_000;
const DISCOVER_TTL_MS = 600_000;

const MAX_FORWARD_TTL_MS = WAIT_TIMEOUT_CAP_MS + 15_000;
const DEV_MODE = ["1", "true", "yes", "on"].includes(String(process.env.AGENT_IN_CHROME_DEV || "").toLowerCase());
const CANCELLED_ERROR = "调用已被客户端取消（notifications/cancelled）";

// ------------------------------------------------------------ JSON-RPC / stdio

function write(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}
/** stdout 是 JSON-RPC 通道，什么都不能往里写；日志一律走 stderr */
function logErr(s) {
  process.stderr.write(`[agent-in-chrome] ${s}\n`);
}

/*
 * stdout 护栏：把 console 上那几个默认写 stdout 的方法整体钉到 stderr。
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
function replyError(id, code, message, data) {
  if (id === undefined || id === null) return;
  const error = { code, message };
  if (data !== undefined) error.data = data;
  write({ jsonrpc: "2.0", id, error });
}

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
} = bridge;

// ----------------------------------------------------------- 操作留痕 trace
// 环境变量 AGENT_IN_CHROME_TRACE=off 可整体关掉（连落盘一起）。

const TRACE_ON = !/^(off|0|false|no)$/i.test(String(process.env.AGENT_IN_CHROME_TRACE || "").trim());
const trace = createTrace({ sessionId: getSessionId, enabled: TRACE_ON, version: VERSION });

// trace 只是记账，任何情况下都不许它把真正的工具调用搞砸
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

function pageFromResult(data, wantTab) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const { tabId, url, title } = data;
  if (typeof tabId !== "number" || typeof url !== "string" || typeof title !== "string") return null;
  if (wantTab != null && Number(wantTab) !== tabId) return null;
  return { tabId, url, title };
}

async function probeStepPage(wantTab, sid) {
  if (!TRACE_ON || !bridgeReady()) return null;
  try {
    const st = await callBrowser("status", {}, sid, 3000, { probe: false });
    if (wantTab != null) return (st?.tabs || []).find((t) => t.tabId === Number(wantTab)) || null;
    return st?.target || null;
  } catch {
    return null;
  }
}

async function probeCurrentPage(sid) {
  if (!bridgeReady()) return null;
  try {
    const r = await callBrowser("tabs_list", {}, sid, 5000, { probe: false });
    const mine = (r?.tabs || []).filter((x) => x.isTarget);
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
const NO_REPLAY =
  "trace 是给人和模型回看用的，**不是重放脚本**：ref 一定已经失效，页面可能已经导航走或登录态过期，" +
  "点过的「提交/下单/发送」再点一次就是重复执行。要接着做，先 browser_read_page 看清页面现在是什么状态、" +
  "确认前面那一步到底做成了没有，再决定下一步；涉及不可逆动作的先问用户。";

async function traceTool(args = {}, sid = getSessionId()) {
  const dir = defaultTraceDir();

  if (args.list) {
    const files = listTraceFiles(dir).slice(0, 20);
    return {
      dir,
      note: "本机最近的会话 trace 文件。要看某一个，用 browser_trace 传 session:'<name 或 session id>'。",
      current: trace.file,
      files,
      caution: NO_REPLAY,
    };
  }
  if (args.session) {
    const want = String(args.session);
    const found = resolveTraceFile(dir, want);
    if (!found)
      throw new Error(
        `没找到会话「${want}」的 trace。先用 browser_trace {list:true} 看有哪些，再用返回的 name 或 session。`
      );
    return {
      ...readTraceFile(found, { limit: args.limit, onlyFailed: !!args.onlyFailed, step: args.step ?? null }),
      caution: NO_REPLAY,
    };
  }

  if (!TRACE_ON)
    return { enabled: false, note: "本进程的 trace 被 AGENT_IN_CHROME_TRACE=off 关掉了，没有任何记录。" };

  const base =
    args.step != null
      ? trace.detail(args.step)
      : trace.list({ limit: args.limit, onlyFailed: !!args.onlyFailed });
  base.currentPage = await probeCurrentPage(sid);
  base.currentPageNote =
    "currentPage 是**现在**的实测页面；每一步里的 url/title 是**那一步执行时**接管的页面，两者可能不同。" +
    "本会话同时持有多个标签页时 currentPage 是 null——那时没有「当前页面」这回事，用 browser_status 看完整清单。";
  base.caution = NO_REPLAY;
  return base;
}

function pickFileField(data, field) {
  const names = Array.isArray(field) ? field : [field];
  for (const k of names) if (k in data) return data[k];
  return undefined;
}

async function runTool(spec, rawArgsIn, ctx) {
  let rawArgs = normalizeToolArgs(spec.name, rawArgsIn);
  const tierDenied = revealDenied(spec.name, rawArgs);
  if (tierDenied) throw new Error(tierDenied);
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
    if ("maxChars" in spec.inputSchema.properties) rawArgs.maxChars = Number.MAX_SAFE_INTEGER;
    if (spec.name === "browser_fetch" || spec.name === "browser_request_detail") {
      rawArgs._forOutFile = true;
      if (rawArgs.maxBody === undefined) {
        rawArgs.maxBody = spec.name === "browser_request_detail" ? 5_000_000 : 10_000_000;
      }
    }
  }
  const { sid } = ctx;
  const step = spec.local ? null : safeBegin(spec.name, rawArgs, ctx.rpcMeta, ctx.batch);
  let hasBridgePage = false;
  let bridgePage = null;
  try {
    const args = spec.prepare ? spec.prepare(rawArgs) : rawArgs;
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
    if (spec.post && data && typeof data === "object" && !Array.isArray(data)) {
      data = spec.post(data, ctx, rawArgs);
    }
    if (spec.imageFile && data && typeof data === "object" && data.image) {
      const saved = !rawArgs.inline || rawArgs.outFile ? saveShot(data, rawArgs.outFile) : null;
      data = rawArgs.inline ? { ...data, ...(saved || {}) } : saved;
    }
    if (outFile) {
      const raw = data && typeof data === "object" ? pickFileField(data, spec.fileField) : data;
      const payload = typeof raw === "string" ? raw : JSON.stringify(raw ?? null);
      const denied = spec.secretGuard ? fileSecretDenied(spec.name, raw, payload, rawArgs, outFile) : null;
      if (denied) throw new Error(denied);
      data = {
        ...saveToFile(outFile, appendMode, payload, raw),
        ...(data?.valueLength != null ? { valueLength: data.valueLength } : {}),
        ...(data?.chars != null ? { sourceChars: data.chars } : {}),
        ...(data?.hint ? { hint: data.hint } : {}),
      };
    }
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
      const page =
        pageFromResult(data, rawArgs?.tabId) ||
        (hasBridgePage ? bridgePage : await probeStepPage(rawArgs?.tabId, sid));
      safeEnd(step, { ok: true, data, page });
    }
    return data;
  } catch (e) {
    if (step) {
      const page = hasBridgePage ? bridgePage : await probeStepPage(rawArgs?.tabId, sid);
      safeEnd(step, { ok: false, error: e, page });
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
    if ((TIER_RANK[tier] ?? TIER_RANK.full) <= cap) on.add(t.name);
  }
  for (const n of enable) if (BY_NAME.has(n)) on.add(n);
  for (const n of disable) on.delete(n);
  return on;
}

let VISIBLE = null;
function visibleTools() {
  return TOOLS.filter((t) => VISIBLE.has(t.name));
}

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
    logErr(`配置读不了，继续用上一份好的：${loaded.problems.join("；")}`);
    return false;
  }
  for (const p of loaded.problems) logErr(`配置：${p}`);
  for (const n of loaded.notes || []) logErr(`配置：${n}`);
  CONFIG = loaded.value;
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
function disabledHint(name) {
  const on = TOOLS.filter((t) => VISIBLE.has(t.name)).map((t) => t.name);
  return `${name} 已被用户在 Stagefinch 的设置里关掉了（不是不存在，重试不会回来）。当前可用的工具：${on.join("、")}。`;
}

// ---------------------------------------------------------------- MCP 处理

function listedTools() {
  const clientInfo = bridge.getClientInfo();
  return visibleTools().map(({ name, description, inputSchema }) =>
    defuseForDsh({ name, description, inputSchema, annotations: TOOL_ANNOTATIONS[name] }, clientInfo)
  );
}

const SERVER_INFO = {
  name: NAME,
  version: VERSION,
  description: "让 AI agent 操作你已经登录的那个 Chrome，而不是另起一个空白浏览器",
  websiteUrl: "https://stagefinch.dev",
};

/*
 * 这一帧属于哪个时代。**整个双时代分流只看这一个判据**：这一帧带没带
 * `_meta["io.modelcontextprotocol/protocolVersion"]`。
 * 返回值：字符串 = 这一帧自报的 modern 协议版本；null = 没自报，按 legacy 处理。
 * 空串、非字符串都按「没自报」算——判据的失败方向必须是**退回 legacy**。
 */
function eraVersion(params) {
  const v = params && typeof params === "object" ? params._meta?.[META_PROTOCOL_VERSION] : undefined;
  return typeof v === "string" && v ? v : null;
}

/*
 * modern 帧的 result 外壳：补上必带的 `resultType`，以及 `_meta` 里的 serverInfo。
 * legacy 帧一个字节都不加——这是兼容性底线，`modern` 为 false 时走的就是原来那个 `reply`。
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

const inflightCalls = new Map();

/*
 * 会发进度通知的工具：**时长由页面决定、不由我们决定**的那些。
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
const DELAYED_PROGRESS_TOOLS = new Set(["browser_eval", "browser_fetch", "browser_cdp"]);
const PROGRESS_TICK_MS = 2500;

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
  const tick = (message) => {
    if (!wantsProgress) return;
    write({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: token, progress: ++n, message } });
  };
  if (immediateProgress) tick(`已发出 ${toolName}，等待浏览器返回`);
  if (wantsProgress) {
    timer = setInterval(() => tick(`${toolName} 仍在等待浏览器返回（已 ${Date.now() - t0}ms）`), PROGRESS_TICK_MS);
    timer.unref?.();
  }
  return {
    onBridgeCall(bid, abortOne) {
      if (entry.cancelled) {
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
    done() {
      if (timer) clearInterval(timer);
      bridge.clear();
      if (key !== null && inflightCalls.get(key) === entry) inflightCalls.delete(key);
      if (entry.cancelled) return false;
      if (immediateProgress || n > 0) tick(`${toolName} 完成（${Date.now() - t0}ms）`);
      return true;
    },
  };
}

async function handle(msg) {
  const { id, method, params } = msg;
  const askedVersion = eraVersion(params);
  const modern = askedVersion !== null && method !== "initialize";

  if (modern || method === "server/discover") {
    if (askedVersion !== null && !ALL_PROTOCOLS.includes(askedVersion)) {
      replyError(id, ERR_UNSUPPORTED_PROTOCOL_VERSION, "Unsupported protocol version", {
        supported: ALL_PROTOCOLS,
        requested: askedVersion,
      });
      return;
    }
    const caps = params && typeof params === "object" ? params._meta?.[META_CLIENT_CAPABILITIES] : undefined;
    if (askedVersion === null || !caps || typeof caps !== "object" || Array.isArray(caps)) {
      replyError(
        id,
        -32602,
        `${method} 缺少 2026-07-28 要求的每帧 _meta 字段（${META_PROTOCOL_VERSION}、${META_CLIENT_CAPABILITIES}）`
      );
      return;
    }
    const ci = params._meta?.[META_CLIENT_INFO];
    if (ci && typeof ci === "object" && !bridge.getClientInfo()) {
      bridge.setClientInfo(ci);
      probeIdentityLater();
    }
  }

  if (method === "server/discover") {
    reply(id, {
      resultType: "complete",
      supportedVersions: ALL_PROTOCOLS,
      capabilities: { tools: { listChanged: true } },
      instructions: INSTRUCTIONS,
      ttlMs: DISCOVER_TTL_MS,
      cacheScope: "private",
      _meta: { [META_SERVER_INFO]: SERVER_INFO },
    });
    return;
  }

  switch (method) {
    case "initialize": {
      updateNotice.start();
      bridge.setClientInfo(params?.clientInfo && typeof params.clientInfo === "object" ? params.clientInfo : null);
      probeIdentityLater();
      const asked = params?.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOLS.includes(asked) ? asked : SUPPORTED_PROTOCOLS[0];
      reply(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: true } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      });
      return;
    }
    case "notifications/initialized":
      return;
    case "notifications/cancelled": {
      const key = params?.requestId === undefined || params?.requestId === null ? null : String(params.requestId);
      const entry = key === null ? null : inflightCalls.get(key);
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
      replyEra(id, {}, modern);
      return;
    case "tools/list":
      replyEra(id, { tools: listedTools() }, modern, { ttlMs: TOOLS_TTL_MS, cacheScope: "private" });
      return;
    case "tools/call": {
      const spec = BY_NAME.get(params?.name);
      if (!spec) {
        replyError(id, -32602, `未知工具: ${params?.name}`);
        return;
      }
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
      const { sid, sidFrom, sidCaller } = sidFor(params?._meta);
      noteRpcMeta(params?._meta, params?.name);
      const agentInfo = agentForFrame();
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
      if (CDP_MODE && params?.name === "browser_reload_extension") {
        track.done();
        replyEra(
          id,
          {
            content: [
              {
                type: "text",
                text:
                  "CLI/headless 模式（AGENT_IN_CHROME_LAUNCH=1）没有扩展可重载：工具层是 MCP server " +
                  "进程里 import 的 extension/sw.js。改了代码请重启这个 MCP server 进程；" +
                  "浏览器不用重启（它是独立进程，下次会被自动收养，标签页和登录态都还在）。",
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
        const notice = updateNotice.take();
        if (notice) content.push({ type: "text", text: notice });
        const mismatch = versionMismatchNotice();
        if (mismatch) content.push({ type: "text", text: mismatch });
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
      replyError(id, -32601, `不支持的方法: ${method}`);
  }
}

// --------------------------------------------------------------------- 启动

if (CDP_MODE) {
  const guard = (kind) => (e) => {
    try {
      process.stderr.write(`[agent-in-chrome] 兜住一个${kind}：${e?.stack || e?.message || e}\n`);
    } catch {}
  };
  process.on("uncaughtException", guard("未捕获异常"));
  process.on("unhandledRejection", guard("未处理的 Promise 拒绝"));
}

initConfig();

// 两种模式都先竞争 socket：抢到的当主，抢不到的当从把调用转给主。
// CDP 模式下「主」额外负责起浏览器和跑工具层（见 startCdpMode）。
startBridge();

if (TRACE_ON) {
  const t = setTimeout(() => {
    try {
      pruneTraceDir(defaultTraceDir(), { keepFile: trace.file });
    } catch {}
  }, 1500);
  t.unref?.();
}
