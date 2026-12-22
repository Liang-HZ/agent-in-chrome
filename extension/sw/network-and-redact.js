// 网络/控制台/WebSocket 环形缓冲、响应体预算、敏感内容打码与 CDP 事件分发

import { ACTION_NET_TYPES, HIT_BINDING, LOG_RING, S, bodyBytes, consoleRing, dialogPolicy, hitReports, inflightNet, lastNav, lastNetDoneAt, lastSameDocNav, lastSnapSig, netActionSeq, networkRing, pendingDialogs, tabDirty, wsRing } from "./state.js";
import { cdp, inputGate, noteWindowOpen, oopifSessions } from "./cdp-core.js";

const BODY_MAX = 200_000;
const HARD_DETAIL_BODY = 5_000_000;
const HARD_FETCH_MAX = 10_000_000;
const AUTO_BODY_TYPES = new Set(["XHR", "Fetch", "EventSource", "WebSocket"]);
const RAW_HEADERS_WAIT_MS = 250;

function isExtensionUrl(url) {
  return /^chrome-extension:\/\//i.test(String(url || ""));
}

function matchType(r, type) {
  const t = String(type).toLowerCase();
  if (!t || t === "all") return true;
  if (t === "api") return AUTO_BODY_TYPES.has(r.type);
  return String(r.type || "").toLowerCase() === t;
}

const SECRET_HEADER = /^(cookie|set-cookie|authorization|proxy-authorization)$|token|secret|api[-_]?key|password/i;

function redactHeaders(h, reveal = false) {
  if (!h) return undefined;
  const on = reveal === true;
  const out = {};
  for (const [k, v] of Object.entries(h)) {
    if (!on && SECRET_HEADER.test(k)) {
      const s = String(v);
      out[k] = `<已打码 ${s.length} 字符，开头 ${s.slice(0, 6)}…>`;
    } else {
      out[k] = typeof v === "string" && v.length > 2000 ? v.slice(0, 2000) + "…" : v;
    }
  }
  return out;
}

const SECRET_BODY_KEY = /token|secret|passwo?rd|passwd|api[-_]?key|credential|^code$|session[-_]?(id|key)/i;
const JWT_SHAPE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g;
const SECRET_BODY_MIN = 8;

function redactBody(text, reveal = false) {
  if (reveal === true || typeof text !== "string" || !text) return { text, hits: [] };
  const hits = [];
  const mask = (key, v) => {
    hits.push(key);
    return `<已打码 ${v.length} 字符>`;
  };
  let out = text;
  out = out.replace(/"([A-Za-z0-9_\-.]{1,64})"(\s*:\s*)"((?:[^"\\]|\\.)*)"/g, (m, k, sep, v) =>
    SECRET_BODY_KEY.test(k) && v.length >= SECRET_BODY_MIN ? `"${k}"${sep}"${mask(k, v)}"` : m
  );
  out = out.replace(/([A-Za-z0-9_\-.[\]]{1,64})=([^&\s]*)/g, (m, k, v) =>
    SECRET_BODY_KEY.test(k) && v.length >= SECRET_BODY_MIN ? `${k}=${mask(k, v)}` : m
  );
  out = out.replace(JWT_SHAPE, (m) => {
    hits.push("JWT");
    return `<JWT 已隐去，${m.length} 字符>`;
  });
  return { text: out, hits };
}

function bodyRedactNote(hits) {
  if (!hits.length) return null;
  const names = [...new Set(hits)].slice(0, 8).join("、");
  return `报文体里 ${hits.length} 处凭据已打码（${names}）。确需原文传 revealSecrets:true——那份别外发。`;
}

function redactText(str) {
  if (typeof str !== "string" || !str) return String(str || "");
  let out = str;
  out = out.replace(/((?:Proxy-)?Authorization\s*:\s*)([^\r\n]+)/gi, (_, pre, v) => `${pre}<已打码 ${v.length} 字符>`);
  out = out.replace(/((?:Set-)?Cookie\s*:\s*)([^\r\n]+)/gi, (_, pre, v) => `${pre}<已打码 ${v.length} 字符>`);
  out = out.replace(
    /\b(Bearer|Basic)\s+([A-Za-z0-9\-._~+/=]{4,})/gi,
    (_, scheme, tok) => `${scheme} <已打码 ${tok.length} 字符>`
  );
  out = redactBody(out, false).text;
  return out;
}

const SECRET_QUERY_KEY =
  /^(?:token|access_token|refresh_token|id_token|auth|secret|api[-_]?key|password|session|sid|ticket|sig|signature|code)$/i;

function redactUrlQuery(rawUrl) {
  const s = String(rawUrl || "");
  try {
    const u = new URL(s);
    for (const [k, v] of [...u.searchParams.entries()]) {
      if (SECRET_HEADER.test(k) || SECRET_QUERY_KEY.test(k) || redactText(v) !== v) {
        u.searchParams.set(k, "[REDACTED]");
      }
    }
    const out = (u.origin + u.pathname + u.search + u.hash).replace(/%5BREDACTED%5D/g, "[REDACTED]");
    return out.length > 120 ? out.slice(0, 120) + "…" : out;
  } catch {
    const out = redactText(s);
    return out.length > 120 ? out.slice(0, 120) + "…" : out;
  }
}

function matchWaitUrl(rawUrl, needle) {
  const raw = String(rawUrl || "");
  const n = String(needle || "");
  if (!n) return { matched: true, inQueryOnly: null };
  if (/[?&=#]/.test(n)) return { matched: raw.includes(n), inQueryOnly: null };
  let base;
  let queryDecoded = "";
  try {
    const u = new URL(raw);
    base = u.origin + u.pathname;
    try {
      queryDecoded = decodeURIComponent(u.search || "");
    } catch {
      queryDecoded = u.search || "";
    }
  } catch {
    const idx = raw.search(/[?#]/);
    base = idx >= 0 ? raw.slice(0, idx) : raw;
    queryDecoded = idx >= 0 ? raw.slice(idx) : "";
  }
  if (base.includes(n)) return { matched: true, inQueryOnly: null };
  const inQuery = raw.includes(n) || queryDecoded.includes(n);
  return { matched: false, inQueryOnly: inQuery ? base : null };
}

const WS_FRAME_MAX = 200;
const WS_PAYLOAD_MAX = 20_000;

function findWs(tabId, id) {
  const arr = wsRing.get(tabId);
  if (!arr) return null;
  for (let i = arr.length - 1; i >= 0; i--) if (arr[i].id === id) return arr[i];
  return null;
}

function pushFrame(tabId, id, dir, resp) {
  const ws = findWs(tabId, id);
  if (!ws) return;
  const raw = String(resp?.payloadData ?? "");
  ws.frames.push({
    dir,
    ts: Date.now(),
    opcode: resp?.opcode,
    binary: resp?.opcode === 2,
    len: raw.length,
    data: raw.slice(0, WS_PAYLOAD_MAX),
    truncated: raw.length > WS_PAYLOAD_MAX,
  });
  if (ws.frames.length > WS_FRAME_MAX) ws.frames.splice(0, ws.frames.length - WS_FRAME_MAX);
}

const BODY_BUDGET = 8_000_000;

function bodyBytesAdd(tabId, delta) {
  if (!delta) return;
  const n = (bodyBytes.get(tabId) || 0) + delta;
  bodyBytes.set(tabId, n > 0 ? n : 0);
}
function bodyBytesUsed(tabId) {
  return bodyBytes.get(tabId) || 0;
}
function makeBodyRoom(tabId, keep) {
  const arr = networkRing.get(tabId);
  if (!arr) return;
  for (const r of arr) {
    if (bodyBytesUsed(tabId) <= BODY_BUDGET) return;
    if (r === keep) continue;
    if (r.body === undefined && r.postData === undefined) continue;
    bodyBytesAdd(tabId, -(r.body ? r.body.length : 0));
    r.body = undefined;
    r.bodyBase64 = undefined;
    r.bodyTruncated = undefined;
    if (r.hasPostData) {
      bodyBytesAdd(tabId, -(r.postData ? r.postData.length : 0));
      r.postData = undefined;
      r.postDataTruncated = undefined;
    }
    r.bodyEvicted = true;
  }
}

function findReq(tabId, requestId) {
  const arr = networkRing.get(tabId);
  if (!arr) return null;
  for (let i = arr.length - 1; i >= 0; i--) if (arr[i].id === requestId) return arr[i];
  return null;
}

async function captureBody(tabId, entry, retry = false) {
  if (entry.body !== undefined) return;
  if (entry.bodyErr && !retry) return;
  if (entry.bodyPending) return entry.bodyPending;
  entry.bodyErr = undefined;
  const pending = (async () => {
    try {
      const r = await cdp(tabId, "Network.getResponseBody", { requestId: entry.id });
      const raw = r?.body ?? "";
      entry.bodyBase64 = !!r?.base64Encoded;
      entry.bodyTruncated = raw.length > BODY_MAX;
      entry.body = raw.slice(0, BODY_MAX);
      bodyBytesAdd(tabId, entry.body.length);
      entry.bodyEvicted = undefined;
      makeBodyRoom(tabId, entry);
    } catch (e) {
      entry.bodyErr = String(e?.message || e).replace(/^Network\.getResponseBody:\s*/, "");
    } finally {
      entry.bodyPending = undefined;
    }
  })();
  entry.bodyPending = pending;
  return pending;
}

async function ensurePostData(tabId, entry) {
  if (entry.postData || !entry.hasPostData) return;
  try {
    const got = await cdp(tabId, "Network.getRequestPostData", { requestId: entry.id });
    if (typeof got?.postData === "string") {
      entry.postDataTruncated = got.postData.length > BODY_MAX;
      entry.postData = got.postData.slice(0, BODY_MAX);
      bodyBytesAdd(tabId, entry.postData.length);
      makeBodyRoom(tabId, entry);
    }
  } catch (e) {
    entry.postDataErr = String(e?.message || e).replace(/^Network\.getRequestPostData:\s*/, "");
  }
}

const pendingExtraInfo = new Map();
const PENDING_EXTRA_MAX = 200;

function applyReqExtraInfo(entry, params) {
  entry.rawReqHeaders = params.headers || {};
}

function applyRespExtraInfo(entry, params) {
  entry.rawRespHeaders = params.headers || {};
  if (params.blockedCookies?.length) {
    entry.blockedCookies = params.blockedCookies
      .map((c) => `${c.cookie?.name || c.cookieLine?.slice(0, 40) || "?"}: ${(c.blockedReasons || []).join(",")}`)
      .slice(0, 10);
  }
}

function stashExtraInfo(requestId, side, params) {
  let slot = pendingExtraInfo.get(requestId);
  if (!slot) {
    slot = {};
    pendingExtraInfo.set(requestId, slot);
    if (pendingExtraInfo.size > PENDING_EXTRA_MAX) {
      pendingExtraInfo.delete(pendingExtraInfo.keys().next().value);
    }
  }
  slot[side] = params;
}

function drainExtraInfo(entry) {
  const slot = pendingExtraInfo.get(entry.id);
  if (!slot) return;
  pendingExtraInfo.delete(entry.id);
  if (slot.req) applyReqExtraInfo(entry, slot.req);
  if (slot.resp) applyRespExtraInfo(entry, slot.resp);
}

function noRawHeadersReason(r) {
  if (!/^https?:/i.test(String(r.url || ""))) return "这条不是 http(s) 请求，不经过网络栈";
  if (r.fromCache) return "这条命中了磁盘缓存，网络层没有真的收发过头";
  if (r.fromPrefetchCache) return "这条命中了预取缓存，网络层没有真的收发过头";
  if (r.fromServiceWorker) return "这条是 Service Worker 代答的，没经过网络栈";
  if (r.failed && r.status === undefined) return `这条在收到响应头之前就失败了（${r.failed}）`;
  return null;
}

const rawHeaderWaiters = new Map();

function wakeRawHeaderWaiters(requestId) {
  const set = rawHeaderWaiters.get(requestId);
  if (!set) return;
  for (const w of [...set]) {
    if (!w.ready()) continue;
    set.delete(w);
    w.resolve();
  }
  if (!set.size) rawHeaderWaiters.delete(requestId);
}

async function awaitRawHeaders(r, { budgetMs = RAW_HEADERS_WAIT_MS, side = "both" } = {}) {
  const have =
    side === "req"
      ? () => !!r.rawReqHeaders
      : side === "resp"
        ? () => !!r.rawRespHeaders
        : () => !!r.rawReqHeaders && !!r.rawRespHeaders;
  if (have()) return { raw: true, waitedMs: 0 };
  const why = noRawHeadersReason(r);
  if (why) return { raw: false, waitedMs: 0, why };

  const started = Date.now();
  const set = rawHeaderWaiters.get(r.id) || new Set();
  rawHeaderWaiters.set(r.id, set);
  const waiter = { ready: have, resolve: null, timer: null };
  try {
    await new Promise((resolve) => {
      waiter.resolve = resolve;
      set.add(waiter);
      waiter.timer = setTimeout(resolve, Math.max(0, Number(budgetMs) || 0));
    });
  } finally {
    clearTimeout(waiter.timer);
    set.delete(waiter);
    if (!set.size && rawHeaderWaiters.get(r.id) === set) rawHeaderWaiters.delete(r.id);
  }
  return have()
    ? { raw: true, waitedMs: Date.now() - started }
    : { raw: false, waitedMs: Date.now() - started, gaveUp: true };
}

function ring(map, tabId, entry) {
  const arr = map.get(tabId);
  if (!arr) return;
  arr.push(entry);
  if (arr.length > LOG_RING) {
    const gone = arr.splice(0, arr.length - LOG_RING);
    if (map === networkRing)
      for (const r of gone) bodyBytesAdd(tabId, -((r.body ? r.body.length : 0) + (r.postData ? r.postData.length : 0)));
  }
}

const handleDebuggerEvent = (source, method, params) => {
  const tabId = source.tabId;
  if (tabId == null) return;

  if (method === "Page.windowOpen") {
    noteWindowOpen(tabId, params).catch(() => {});
    return;
  }

  if (method === "Target.attachedToTarget") {
    if (!oopifSessions.has(tabId)) oopifSessions.set(tabId, new Map());
    oopifSessions.get(tabId).set(params.sessionId, {
      targetId: params.targetInfo?.targetId,
      url: String(params.targetInfo?.url || ""),
      type: params.targetInfo?.type,
      parentSessionId: source.sessionId || null,
    });
    return;
  }
  if (method === "Target.detachedFromTarget") {
    oopifSessions.get(tabId)?.delete(params.sessionId);
    return;
  }
  if (method === "Runtime.bindingCalled" && params?.name === HIT_BINDING) {
    let v = null;
    try {
      v = JSON.parse(String(params.payload || ""));
    } catch {}
    if (v && v.mark) {
      const arr = hitReports.get(tabId) || [];
      arr.push({ mark: v.mark, type: v.type, ts: Date.now() });
      if (arr.length > 20) arr.shift();
      hitReports.set(tabId, arr);
    }
    return;
  }
  if (method === "Page.frameNavigated" && !params?.frame?.parentId) {
    lastNav.set(tabId, Date.now());
    const inflight = inflightNet.get(tabId);
    if (inflight) {
      for (const [rid, info] of inflight) {
        if (info.type !== "Document") inflight.delete(rid);
      }
    }
    inputGate.delete(tabId);
    tabDirty.delete(tabId);
    lastSnapSig.delete(tabId);
  }
  if (method === "Page.navigatedWithinDocument" && !source.sessionId) {
    lastSameDocNav.set(tabId, Date.now());
  }
  if (source.sessionId) return;

  if (method === "Runtime.consoleAPICalled") {
    const text = (params.args || [])
      .map((a) => (a.value !== undefined ? String(a.value) : a.description || a.type))
      .join(" ");
    ring(consoleRing, tabId, { level: params.type, text: text.slice(0, 2000), ts: Date.now() });
  } else if (method === "Runtime.exceptionThrown") {
    const d = params.exceptionDetails || {};
    const text = d.exception?.description || d.text || "unknown exception";
    ring(consoleRing, tabId, { level: "error", text: String(text).slice(0, 2000), ts: Date.now() });
  } else if (method === "Log.entryAdded") {
    const e = params.entry || {};
    ring(consoleRing, tabId, { level: e.level, text: String(e.text || "").slice(0, 2000), ts: Date.now() });
  } else if (method === "Network.requestWillBeSent") {
    const req = params.request || {};
    const entry = {
      id: params.requestId,
      seq: ++S.netSeq,
      method: req.method,
      url: String(req.url || "").slice(0, 2000),
      type: params.type,
      ts: Date.now(),
      startedAt: params.timestamp,
      reqHeaders: req.headers || {},
      postData: typeof req.postData === "string" ? req.postData.slice(0, BODY_MAX) : undefined,
      postDataTruncated: typeof req.postData === "string" && req.postData.length > BODY_MAX,
      hasPostData: !!req.hasPostData,
      initiator: params.initiator?.type,
      initiatorStack: (params.initiator?.stack?.callFrames || [])
        .slice(0, 5)
        .map((f) => `${f.functionName || "<anonymous>"} (${String(f.url || "").slice(-80)}:${f.lineNumber + 1}:${f.columnNumber + 1})`),
    };
    ring(networkRing, tabId, entry);
    if (ACTION_NET_TYPES.has(params.type)) {
      netActionSeq.set(tabId, (netActionSeq.get(tabId) || 0) + 1);
      if (params.requestId != null) {
        let m = inflightNet.get(tabId);
        if (!m) {
          m = new Map();
          inflightNet.set(tabId, m);
        }
        m.set(params.requestId, { ts: entry.ts, type: params.type });
      }
    }
    if (entry.postData) {
      bodyBytesAdd(tabId, entry.postData.length);
      makeBodyRoom(tabId, entry);
    }
    drainExtraInfo(entry);
  } else if (method === "Network.responseReceived") {
    const hit = findReq(tabId, params.requestId);
    if (hit) {
      const r = params.response || {};
      hit.status = r.status;
      hit.statusText = r.statusText;
      hit.mimeType = r.mimeType;
      hit.respHeaders = r.headers || {};
      hit.remoteAddr = r.remoteIPAddress;
      hit.fromCache = !!r.fromDiskCache;
      hit.fromServiceWorker = !!r.fromServiceWorker;
      hit.fromPrefetchCache = !!r.fromPrefetchCache;
      hit.type = params.type || hit.type;
    }
  } else if (method === "Network.responseReceivedExtraInfo") {
    const hit = findReq(tabId, params.requestId);
    if (hit) {
      applyRespExtraInfo(hit, params);
      wakeRawHeaderWaiters(params.requestId);
    } else {
      stashExtraInfo(params.requestId, "resp", params);
    }
  } else if (method === "Network.requestWillBeSentExtraInfo") {
    const hit = findReq(tabId, params.requestId);
    if (hit) {
      applyReqExtraInfo(hit, params);
      wakeRawHeaderWaiters(params.requestId);
    } else {
      stashExtraInfo(params.requestId, "req", params);
    }
  } else if (method === "Network.dataReceived") {
    const hit = findReq(tabId, params.requestId);
    if (hit) hit.recvBytes = (hit.recvBytes || 0) + (params.encodedDataLength || params.dataLength || 0);
  } else if (method === "Network.loadingFinished") {
    if (inflightNet.get(tabId)?.delete(params.requestId)) lastNetDoneAt.set(tabId, Date.now());
    const hit = findReq(tabId, params.requestId);
    if (hit) {
      hit.sizeBytes =
        params.encodedDataLength ||
        hit.recvBytes ||
        Number(hit.respHeaders?.["content-length"] || hit.respHeaders?.["Content-Length"]) ||
        undefined;
      if (hit.startedAt && params.timestamp) {
        hit.durMs = Math.round((params.timestamp - hit.startedAt) * 1000);
      }
      if (AUTO_BODY_TYPES.has(hit.type)) {
        if (bodyBytesUsed(tabId) < BODY_BUDGET) captureBody(tabId, hit, true);
        else hit.bodySkipped = "超出预拷贝预算，要看请求体用 browser_request_detail 按需取";
      }
    }
  } else if (method === "Network.loadingFailed") {
    if (inflightNet.get(tabId)?.delete(params.requestId)) lastNetDoneAt.set(tabId, Date.now());
    const hit = findReq(tabId, params.requestId);
    if (hit) {
      hit.failed = params.errorText;
      hit.canceled = !!params.canceled;
    }
  } else if (method === "Network.webSocketCreated") {
    ring(wsRing, tabId, {
      id: params.requestId,
      url: String(params.url || "").slice(0, 500),
      openedAt: Date.now(),
      frames: [],
      state: "open",
    });
  } else if (method === "Network.webSocketWillSendHandshakeRequest") {
    const ws = findWs(tabId, params.requestId);
    if (ws) ws.reqHeaders = params.request?.headers || {};
  } else if (method === "Network.webSocketHandshakeResponseReceived") {
    const ws = findWs(tabId, params.requestId);
    if (ws) {
      ws.status = params.response?.status;
      ws.respHeaders = params.response?.headers || {};
    }
  } else if (method === "Network.webSocketFrameSent") {
    pushFrame(tabId, params.requestId, "sent", params.response);
  } else if (method === "Network.webSocketFrameReceived") {
    pushFrame(tabId, params.requestId, "received", params.response);
  } else if (method === "Network.webSocketFrameError") {
    const ws = findWs(tabId, params.requestId);
    if (ws) ws.error = params.errorMessage;
  } else if (method === "Network.webSocketClosed") {
    const ws = findWs(tabId, params.requestId);
    if (ws) {
      ws.state = "closed";
      ws.closedAt = Date.now();
    }
  } else if (method === "Page.javascriptDialogOpening") {
    const policy = dialogPolicy.get(tabId) || null;
    if (policy) dialogPolicy.delete(tabId);
    const accept = policy ? policy.accept : params.type === "alert" || params.type === "beforeunload";
    const list = pendingDialogs.get(tabId) || [];
    list.push({ type: params.type, message: params.message, ts: Date.now(), accept, byPolicy: !!policy });
    pendingDialogs.set(tabId, list.slice(-5));
    const hp = { accept };
    if (policy && policy.promptText !== undefined && accept) hp.promptText = policy.promptText;
    cdp(tabId, "Page.handleJavaScriptDialog", hp).catch(() => {});
  } else if (method === "Page.javascriptDialogClosed") {
    const list = pendingDialogs.get(tabId);
    const last = list && list[list.length - 1];
    if (last && last.result === undefined) {
      last.result = !!params.result;
      if (params.userInput) last.userInput = params.userInput;
    }
  }
};

export {
  BODY_MAX,
  HARD_DETAIL_BODY,
  HARD_FETCH_MAX,
  SECRET_HEADER,
  awaitRawHeaders,
  bodyRedactNote,
  captureBody,
  ensurePostData,
  findReq,
  findWs,
  handleDebuggerEvent,
  isExtensionUrl,
  matchType,
  matchWaitUrl,
  redactBody,
  redactHeaders,
  redactText,
  redactUrlQuery,
};
