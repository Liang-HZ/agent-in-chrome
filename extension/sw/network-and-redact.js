// 网络/控制台/WebSocket 环形缓冲、响应体预算、敏感内容打码与 CDP 事件分发

import { ACTION_NET_TYPES, HIT_BINDING, LOG_RING, S, bodyBytes, consoleRing, dialogPolicy, hitReports, inflightNet, lastNav, lastNetDoneAt, lastSameDocNav, lastSnapSig, netActionSeq, networkRing, pendingDialogs, tabDirty, wsRing } from "./state.js";
import { cdp, inputGate, noteWindowOpen, oopifSessions } from "./cdp-core.js";

/** 单条响应体保留上限。再大就截断——完整的几 MB JSON 对模型没用，只会撑爆上下文 */
const BODY_MAX = 200_000;
const HARD_DETAIL_BODY = 5_000_000;
const HARD_FETCH_MAX = 10_000_000;
/** 这几类是"接口"，响应体主动抓；图片/脚本/样式按需再取 */
const AUTO_BODY_TYPES = new Set(["XHR", "Fetch", "EventSource", "WebSocket"]);
/**
 * 等 ExtraInfo（网络层原始头）多久才放弃。事件到了是当场唤醒的，所以这个数只是
 * 「放弃线」，不是每次都要掏的成本。250ms 是按「它和 responseReceived 差的是毫秒级」
 * 定的，不是按网络耗时——真没有的那几种情况（见 noRawHeadersReason）等多久都不会有。
 */
const RAW_HEADERS_WAIT_MS = 250;

/**
 * 这条请求是不是某个扩展在取自己的资源。
 *
 * 判据只认协议前缀，不认具体扩展 id——**包括我们自己的**。我们的光标脚本走的是
 * `chrome.scripting` 注入，不产生 chrome-extension:// 的网络请求，所以这里滤掉的
 * 事实上全是别人的；真有一天我们自己也发了这种请求，它同样属于「不是页面的事」，
 * 一起滤掉才是对的。
 */
function isExtensionUrl(url) {
  return /^chrome-extension:\/\//i.test(String(url || ""));
}

/** type 过滤：api 是 XHR/Fetch/SSE/WS 的合称，也支持直接写 CDP 的 resourceType */
function matchType(r, type) {
  const t = String(type).toLowerCase();
  if (!t || t === "all") return true;
  if (t === "api") return AUTO_BODY_TYPES.has(r.type);
  return String(r.type || "").toLowerCase() === t;
}

const SECRET_HEADER = /^(cookie|set-cookie|authorization|proxy-authorization)$|token|secret|api[-_]?key|password/i;

/**
 * 默认给凭据打码。
 *
 * 真要 debug 是需要看 Authorization 的，但把 Cookie 原样灌进模型上下文有两个问题：
 * 页面内容可被攻击者控制（prompt injection 可诱导外传），以及这些值会落进对话记录。
 * 所以默认只显示"有、多长、前几位"，够判断"token 是不是对的/过期了"；
 * 真要原文，显式传 revealSecrets。
 *
 * **只认布尔 `true`**（2026-09-02）。原来这里按真值判，而 MCP 侧的档位闸
 * （server.mjs 的 revealDenied）判的是 `!== true`——于是 `revealSecrets:"yes"`
 * 从闸底下走过去，到了这里照样回显原始 Cookie / Authorization，整道档位闸绕空。
 * 两边对齐的方向只能是严格 true：安全开关上「像真的」不能算数。
 */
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

/**
 * 报文**体**里的凭据名。头那套按字段名认（SECRET_HEADER），体是自由格式，
 * 认的是「键叫什么」+「值长什么样」。
 *
 * `^code$` 只认**整个键就是 code**：OAuth 回调那个授权码的键名正是它，而
 * `code` 作为子串在正常业务 JSON 里满地都是（`{"code":200}`、`errorCode`、
 * `codeName`），不掐死边界就是给每个接口返回判死刑。
 * 刻意**不收** `state`、`auth`：前者是路由/UI 状态的通用词，后者会命中 `author`。
 */
const SECRET_BODY_KEY = /token|secret|passwo?rd|passwd|api[-_]?key|credential|^code$|session[-_]?(id|key)/i;
/** JWT：eyJ<header>.<payload>.<sig>。`eyJ` 就是 base64 的 `{"`，加两个点几乎撞不上 */
const JWT_SHAPE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g;
/**
 * 短于这个长度的值不打码。`"token_type":"Bearer"`、`"password":"***"` 这类
 * 装不下一个真凭据，打了码只是让人看不见字段本来的样子，没有任何安全收益。
 */
const SECRET_BODY_MIN = 8;

/**
 * 给请求体 / 响应体打码。
 *
 * 为什么非有不可：头字段这一侧一直是打码的（SECRET_HEADER → redactHeaders），
 * 体这一侧却原样切片返回。于是同一个 OAuth 流程里，`Authorization` 打了码，
 * 而 `{"access_token":"eyJ…"}` 和 `code=…&client_secret=…` 整个进了模型上下文
 * 和对话记录——挡住了正门，后门大开。实测（本地靶站，request_detail）
 * responseBody 里 JWT + refresh_token、requestBody 里 OAuth code + client_secret
 * 全是明文。
 *
 * 判据和 mcp/secret-shape.mjs 一个路子，但**在这里重写一份**：扩展跑在 MV3 的
 * service worker 里，没有模块系统 import 不了那个文件；而且两条出口本来就该各管各的
 * （那边管 browser_eval / browser_cdp 的返回值，这边管网络报文）。
 *
 * 只认三种「一眼就是凭据、不可能是正常业务数据」的形状：
 *   ① JSON 里凭据名的字符串值：`"access_token": "…"`
 *   ② 表单编码里凭据名的值：`code=…&client_secret=…`（OAuth 回调 POST 就长这样）
 *   ③ 任意位置的 JWT：兜住前两条够不着的（数组元素、裸 token、嵌套结构）
 *
 * **刻意不认「长长的随机 hex/base64」**：哈希、id、图片 data URI、压缩过的 JS
 * 全长那样，把正常数据打成码比不打码更难用——和 secret-shape.mjs 同一个取舍。
 *
 * @returns {{text, hits: string[]}} hits 是命中的键名，调用方据此决定要不要加一句说明
 */
function redactBody(text, reveal = false) {
  // 同 redactHeaders：只认布尔 true，别的真值一律当没给
  if (reveal === true || typeof text !== "string" || !text) return { text, hits: [] };
  const hits = [];
  const mask = (key, v) => {
    hits.push(key);
    return `<已打码 ${v.length} 字符>`;
  };
  let out = text;
  // ① JSON："key": "value"。值里的转义要照原样吃掉，否则 \" 会把匹配提前截断
  out = out.replace(/"([A-Za-z0-9_\-.]{1,64})"(\s*:\s*)"((?:[^"\\]|\\.)*)"/g, (m, k, sep, v) =>
    SECRET_BODY_KEY.test(k) && v.length >= SECRET_BODY_MIN ? `"${k}"${sep}"${mask(k, v)}"` : m
  );
  // ② 表单编码：key=value（& 或行尾为界）
  out = out.replace(/([A-Za-z0-9_\-.[\]]{1,64})=([^&\s]*)/g, (m, k, v) =>
    SECRET_BODY_KEY.test(k) && v.length >= SECRET_BODY_MIN ? `${k}=${mask(k, v)}` : m
  );
  // ③ 漏网的 JWT。放最后：前两条已经把带名字的那些换掉了，这里只剩没名字的
  out = out.replace(JWT_SHAPE, (m) => {
    hits.push("JWT");
    return `<JWT 已隐去，${m.length} 字符>`;
  });
  return { text: out, hits };
}

/** 打码提示语。命中了才说——没命中还挂一句「已打码」会让人以为看到的是残缺数据 */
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

/** 每条 WS 连接保留的帧数上限。聊天类应用一分钟能刷几百帧，不设上限会撑爆内存 */
const WS_FRAME_MAX = 200;
/** 单帧保留的字符数。心跳帧很短，但推送的业务数据可能很大 */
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
    // opcode 1=文本 2=二进制 8=关闭 9=ping 10=pong
    binary: resp?.opcode === 2,
    len: raw.length,
    data: raw.slice(0, WS_PAYLOAD_MAX),
    truncated: raw.length > WS_PAYLOAD_MAX,
  });
  if (ws.frames.length > WS_FRAME_MAX) ws.frames.splice(0, ws.frames.length - WS_FRAME_MAX);
}

/**
 * 每标签页「拷进 SW 内存的报文体」总预算。现算而不记账：环形缓冲会淘汰条目，
 * 增量记账迟早漂；300 条扫一遍是微秒级的事。
 *
 * **请求体和响应体都要数。** 原来只数 `body`，而 `postData` 同样常驻在条目上、
 * 同样按 BODY_MAX（200KB）截断，却完全不受这道闸管——闸门形同虚设：
 * 一张页最坏 300 条 × 400KB ≈ 120MB 常驻在随时被回收的 MV3 堆里，
 * 而注释里写着的上限是 8MB。上传站、批量 POST 的后台系统都够得着这个数。
 */
const BODY_BUDGET = 8_000_000;
/**
 * tabId -> 已经拷进内存的报文体字节数（响应体 + 请求体）。
 *
 * **增量维护**。原来每问一次就把整条环形缓冲（最多 300 条）重扫一遍求和，而
 * `makeBodyRoom` 每腾一条又问一次（O(n²)），`loadingFinished` 每条请求也要问一次
 * ——一张忙页面上光这一项就是每秒几万次字符串长度累加。写入点只有四处（下面各自
 * 记账），条目被环形缓冲挤掉时在 `ring` 里减回去（2026-09-02）。
 */

function bodyBytesAdd(tabId, delta) {
  if (!delta) return;
  const n = (bodyBytes.get(tabId) || 0) + delta;
  bodyBytes.set(tabId, n > 0 ? n : 0);
}
function bodyBytesUsed(tabId) {
  return bodyBytes.get(tabId) || 0;
}
/**
 * 腾地方：从最老的条目开始，把已经拷进内存的报文体丢掉，直到回到预算之内。
 *
 * **丢的只是缓存，不是记录**：条目本身留着（requestId 仍然有效），下次真要看
 * `request_detail` 会重新去 CDP 取一次（captureBody 见到 body === undefined 就会重取）。
 * 所以这是「可再生的缓存」而不是「数据丢失」——和直接拒绝取体不同，
 * 用户明确要看的那一条永远给得出来。
 *
 * 为什么不能只在自动预拷贝那条路上设闸（原来就是这样）：`request_detail` 和
 * `network_wait` 也会把体拷进来，而且完全不过闸。模型在一张页上翻查几百条请求，
 * 内存就一路涨到淘汰为止。
 */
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
    // 请求体只在**取得回来**的前提下丢。判据是 CDP 自己给的 hasPostData：
    // 实测（真 Chrome 151，10B / 5KB / 100KB / 3MB 四档 POST）它一律为 true，
    // 且 Network.getRequestPostData 四档全都原样取得回来。没有这个记号的
    // （理论上不该出现）就留着——宁可多占一点，也不能把取不回来的东西丢掉。
    if (r.hasPostData) {
      bodyBytesAdd(tabId, -(r.postData ? r.postData.length : 0));
      r.postData = undefined;
      r.postDataTruncated = undefined;
    }
    // 如实留痕：再问到这条时要说清「体是被腾地方腾掉的、可以重取」，
    // 而不是让 request_detail 报一句看不懂的「没有数据」
    r.bodyEvicted = true;
  }
}

function findReq(tabId, requestId) {
  const arr = networkRing.get(tabId);
  if (!arr) return null;
  // 从后往前找：同一个 requestId 只会有一条，而新请求都在尾部
  for (let i = arr.length - 1; i >= 0; i--) if (arr[i].id === requestId) return arr[i];
  return null;
}

/**
 * 把响应体从 CDP 缓冲区取出来存进条目。失败不抛，记原因即可。
 *
 * retry=true 表示「上一次失败不算数，再试一次」。
 * 这一条是踩出来的：network_wait 在 responseReceived 就认为请求完成了，
 * 于是可能抢在 loadingFinished 之前去取 body，CDP 回一句
 * "No data found for resource"——而这个错误一旦记下来就永久生效，
 * 后面 request_detail 看到 bodyErr 直接跳过重取，整条响应体就此丢失。
 * 表现是「偶发地拿不到响应体」，页面越忙越容易撞上。
 */
async function captureBody(tabId, entry, retry = false) {
  if (entry.body !== undefined) return;
  if (entry.bodyErr && !retry) return;
  // 已经有一路在取了就搭它的车。`loadingFinished` 的自动预拷和 `request_detail`
  // 的按需取会撞在一起（同一条请求刚完成、模型马上问它），两路各发一次
  // Network.getResponseBody 白花一次往返，几 MB 的体还要在内存里过两遍（2026-09-02）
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
      // 拿到之后再腾：这一条是调用方现在就要的，先保住它，让位的是更老的那些
      makeBodyRoom(tabId, entry);
    } catch (e) {
      // 常见原因：请求还没结束、body 已被淘汰、或该类型没有 body
      entry.bodyErr = String(e?.message || e).replace(/^Network\.getResponseBody:\s*/, "");
    } finally {
      entry.bodyPending = undefined;
    }
  })();
  entry.bodyPending = pending;
  return pending;
}

/**
 * 把请求体补齐到 `entry.postData`。
 *
 * 体积大的请求体不会随 `requestWillBeSent` 事件回来（事件里只有 `hasPostData: true`），
 * 但 CDP 有一条现取命令专门要它——**用那条原生命令，别自己想办法凑**。
 * 结果缓存在 entry 上：`request_detail` 和 `as_curl` 看的是同一条记录，
 * 谁先取到另一个就直接用。
 */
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

/**
 * 早到的 ExtraInfo 暂存处：requestId → { req?, resp? }。
 *
 * **这是实测出来的，别把它当多余的一层。** CDP 文档说 ExtraInfo「可能先于也可能后于」
 * 对应的 requestWillBeSent / responseReceived，而实测（2026-07-30，稳定版 Chrome 150，
 * 连续 POST 同一个接口）**先到是常态**：30 次里 22 次两侧都先到。
 * 那一刻环形缓冲里还没有这条记录，`findReq` 返回 null——原来的代码在这里
 * **把网络层原始头直接丢在地上**，而且事后无论等多久都等不回来，因为事件已经过去了。
 * 所以「等」只解决后到的那一半，先到的那一半必须存下来。
 */
const pendingExtraInfo = new Map();
/** 暂存上限：这条请求可能永远不进环形缓冲（比如属于我们不跟踪的标签页） */
const PENDING_EXTRA_MAX = 200;

/** 原始请求头落到条目上 */
function applyReqExtraInfo(entry, params) {
  entry.rawReqHeaders = params.headers || {};
}

/** 原始响应头 + 被拒 Cookie 落到条目上 */
function applyRespExtraInfo(entry, params) {
  entry.rawRespHeaders = params.headers || {};
  if (params.blockedCookies?.length) {
    entry.blockedCookies = params.blockedCookies
      .map((c) => `${c.cookie?.name || c.cookieLine?.slice(0, 40) || "?"}: ${(c.blockedReasons || []).join(",")}`)
      .slice(0, 10);
  }
}

/** 记录还不存在：先把这份 ExtraInfo 存着，等条目建出来再给它 */
function stashExtraInfo(requestId, side, params) {
  let slot = pendingExtraInfo.get(requestId);
  if (!slot) {
    slot = {};
    pendingExtraInfo.set(requestId, slot);
    // Map 保持插入序，超了就丢最老的那条——只增不减的表在 SW 里迟早出事
    if (pendingExtraInfo.size > PENDING_EXTRA_MAX) {
      pendingExtraInfo.delete(pendingExtraInfo.keys().next().value);
    }
  }
  slot[side] = params;
}

/** 条目刚建出来：把先到的那些 ExtraInfo 认领回去 */
function drainExtraInfo(entry) {
  const slot = pendingExtraInfo.get(entry.id);
  if (!slot) return;
  pendingExtraInfo.delete(entry.id);
  if (slot.req) applyReqExtraInfo(entry, slot.req);
  if (slot.resp) applyRespExtraInfo(entry, slot.resp);
}

/**
 * ExtraInfo 本来就不是每条请求都有的，这里判断「等它是白等吗」。
 * 有明确理由就返回那句理由，让返回值能说清「不是没等到，是根本没有」。
 */
function noRawHeadersReason(r) {
  if (!/^https?:/i.test(String(r.url || ""))) return "这条不是 http(s) 请求，不经过网络栈";
  // 下面三条都是 CDP 在 responseReceived 里自己给的结论，不是我们猜的
  if (r.fromCache) return "这条命中了磁盘缓存，网络层没有真的收发过头";
  if (r.fromPrefetchCache) return "这条命中了预取缓存，网络层没有真的收发过头";
  if (r.fromServiceWorker) return "这条是 Service Worker 代答的，没经过网络栈";
  if (r.failed && r.status === undefined) return `这条在收到响应头之前就失败了（${r.failed}）`;
  return null;
}

/**
 * requestId → 正在等它 ExtraInfo 的那些等待者。事件到了由事件处理器当场唤醒。
 *
 * 为什么不轮询：原始头**只以事件的形式存在**。CDP 的 Network 域给了
 * `getResponseBody` / `getRequestPostData` / `searchInResponseBody` 这些「现取」命令，
 * 但**没有** ExtraInfo 的命令版本——想按 requestId 把网络层原始头要回来，没有这个 API。
 * 唯一能原子地拿到原始响应头的原生路子是 `Fetch` 域（`Fetch.requestPaused` 在
 * Response 阶段的事件里直接带 `responseHeaders`），但那要拦下**每一条**请求再逐条放行，
 * 对一个浏览器 agent 来说代价和风险都太大（改全局时序、漏放行就是整页卡死）。
 * 所以这里的做法是**信任那条原生事件本身**：挂在事件上等它，它一到就醒，
 * 而不是自己拿定时器去采样一个字段。
 */
const rawHeaderWaiters = new Map();

/** ExtraInfo 到了：把条件已经满足的等待者当场唤醒 */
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

/**
 * 等这条请求的 ExtraInfo 落地，有上限。只负责等和判断该不该等，
 * 怎么说给模型听由调用方决定。
 *
 * **为什么需要等**：`Network.responseReceivedExtraInfo` 和 `Network.responseReceived`
 * 是两条独立的事件流，CDP 明说了不保证先后。而 `network_wait` 是在 responseReceived
 * （status 落地）那一刻就返回的，于是紧接着调 `request_detail` 可能赶在 ExtraInfo
 * 前面——那一刻 `rawRespHeaders` 还不存在，我们就把**浏览器过滤过**的头当原始头
 * 交出去了，而且一个字都不声明。调用方问的是原始头、拿到的是过滤头、无声，
 * 正是这个项目最不能出的那类问题（见交接简报第一节「静默做错事」）。
 *
 * **这一半（后到）只是问题的一半**：更常见的是 ExtraInfo **先到**，那种情况靠等
 * 是等不来的，见 `pendingExtraInfo`。两个方向都要管，缺一个就还是偶发丢头。
 *
 * **为什么还留一个定时器**：ExtraInfo 不是每条请求都有（缓存命中、Service Worker
 * 代答、data:/blob: 都没有网络层收发），只挂事件不设上限，就从「偶尔给错」变成
 * 「偶尔挂住」。所以定时器只干一件事——放弃。等不到就照实说给的是过滤头，
 * 不许假装拿到了原始头。
 *
 * **真站点上「等不到」是常态，不是异常**。2026-07-30 直连 CDP 实测
 * （headless 稳定版 Chrome 150，developer.chrome.com 一次完整加载）：
 * 72 条请求里只有 9 条带 `requestWillBeSentExtraInfo`，而 localhost 的
 * 测试站是 2/2 全带。所以别按 localhost 的表现推断线上——调用方必须把
 * 「拿到的是哪一份头」如实说出来，那句声明才是这套机制真正的产出。
 *
 * `side` 决定等哪一侧：`"req"` 只等请求头（导 curl 用），`"resp"` 只等响应头，
 * 默认 `"both"`。
 */
async function awaitRawHeaders(r, { budgetMs = RAW_HEADERS_WAIT_MS, side = "both" } = {}) {
  // 默认两侧都要：请求侧的 Cookie 和响应侧的 Set-Cookie 分别只在各自那个 ExtraInfo 里。
  // 但只要请求侧的调用方（as_curl：一条 curl 命令用不上响应头）不能跟着等响应侧——
  // 那两个 ExtraInfo 是各自独立到的，缺一个就等满上限，等出来的还是一句"没等到"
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
    // 只在表里还是**这一份** set 时才摘掉：唤醒那边清空后可能已经删过键，
    // 而同一个 requestId 的另一次调用会在那之后建一份新的——不认这一下就会把它孤立掉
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
    // 被挤掉的条目上拷着的报文体也跟着没了，增量账要减回去（见 bodyBytes）
    if (map === networkRing)
      for (const r of gone) bodyBytesAdd(tabId, -((r.body ? r.body.length : 0) + (r.postData ? r.postData.length : 0)));
  }
}


const handleDebuggerEvent = (source, method, params) => {
  const tabId = source.tabId;
  if (tabId == null) return;

  // 这张页刚开了个新窗（window.open / target=_blank / 表单 target）。**这是「谁开的我」
  // 的唯一可信来源**：事件从开窗那张页自己的会话上来，还带着目标 URL。
  // chrome.tabs.onCreated 的 openerTabId 实测指向的是活动标签页，不是真正的开窗页
  // （取证见 spawnIntents 那段），所以归属只认这条。
  if (method === "Page.windowOpen") {
    noteWindowOpen(tabId, params).catch(() => {});
    return;
  }

  // 上传要够到 OOPIF 时会临时开 Target.setAutoAttach，每个跨进程 iframe 会送来
  // 一个 sessionId。登记下来，用完（upload_file 的 finally）就清掉。
  if (method === "Target.attachedToTarget") {
    if (!oopifSessions.has(tabId)) oopifSessions.set(tabId, new Map());
    oopifSessions.get(tabId).set(params.sessionId, {
      targetId: params.targetInfo?.targetId,
      url: String(params.targetInfo?.url || ""),
      type: params.targetInfo?.type,
      // 这条事件是从哪条会话上送来的：标签页会话（undefined）= 第一层 OOPIF；
      // 另一个 OOPIF 的会话 = 跨进程帧里再嵌的跨进程帧。差别很实际——
      // 宿主 <iframe> 元素在**父那一层**的文档里，`DOM.getFrameOwner` 得往那条会话上发
      parentSessionId: source.sessionId || null,
    });
    return;
  }
  if (method === "Target.detachedFromTarget") {
    oopifSessions.get(tabId)?.delete(params.sessionId);
    return;
  }
  // 见证监听器报上来的「刚刚这个事件真的落在了带记号的那个元素上」。
  // 这是在事件派发的那一刻同步发出的，所以哪怕紧接着就导航、上下文被销毁，
  // 这条信息也已经到手了——事后再问页面是问不到的。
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
  // 主框架导航：点链接、提交表单之后页面就变了，这个时间戳让我们能说清
  // 「这一下之后页面跳走了」，而不是把成功当成「点歪了」
  if (method === "Page.frameNavigated" && !params?.frame?.parentId) {
    lastNav.set(tabId, Date.now());
    const inflight = inflightNet.get(tabId);
    if (inflight) {
      for (const [rid, info] of inflight) {
        if (info.type !== "Document") inflight.delete(rid);
      }
    }
    // 放行窗是**页面全局**（window.__aicPass），导航之后那个全局就没了。SW 侧还记着
    // 「窗开到 900ms 后」的话，紧接着的输入不再重新求值，新文档里的屏蔽器就把 agent
    // 自己的输入原地拦下——而工具照报成功。真机形态：press_key Enter 提交 → 页面
    // 加载完 → 紧接着的 click 静默无效（2026-09-02）
    inputGate.delete(tabId);
    // 新文档上什么都还没填，脏标记跟着旧文档一起作废（见 tabDirty）。
    // **只在这里和关页时清**——尤其不能在 forgetCdp 里清：那条路正是「被外来扩展帧
    // 顶掉调试器」走的，在那儿清等于把刚填好的页判成干净的，转头就被 reload 冲掉。
    tabDirty.delete(tabId);
    lastSnapSig.delete(tabId);
  }
  if (method === "Page.navigatedWithinDocument" && !source.sessionId) {
    lastSameDocNav.set(tabId, Date.now());
  }
  // 子会话（OOPIF）的其它事件不进本标签页的记录环：那些 console/network 属于
  // 另一个进程，混进来会让 console_log / network_log 的口径突然变宽，
  // 而且只在「刚好有人在上传」的那一小段时间里变宽——最难查的那种不一致。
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
      // 截断了要留个记号：导出的 curl 带一个被切短的 body，跑起来是**另一个请求**，
      // 而这事从命令本身看不出来
      postDataTruncated: typeof req.postData === "string" && req.postData.length > BODY_MAX,
      hasPostData: !!req.hasPostData,
      initiator: params.initiator?.type,
      // 「这个请求是哪段代码发的」——排查「页面为什么突然调了这个接口」时，
      // 这几行栈比 initiator.type（一个 "script" 而已）有用得多。
      // 只留最上面几层：再往下都是框架内部，占地方还不解决问题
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
    // 请求体是随事件白送来的，但存下来一样占内存，一样要过预算闸
    if (entry.postData) {
      bodyBytesAdd(tabId, entry.postData.length);
      makeBodyRoom(tabId, entry);
    }
    // 抢在本事件之前到的那些 ExtraInfo 现在有主了（实测这是常态，见 pendingExtraInfo）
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
      // 「这条到底有没有经过网络栈」用 CDP 自己给的判断，别自己猜：没经过网络栈就
      // 不会有 ExtraInfo，而 awaitRawHeaders 要靠这个决定「等它是不是白等」
      hit.fromServiceWorker = !!r.fromServiceWorker;
      hit.fromPrefetchCache = !!r.fromPrefetchCache;
      hit.type = params.type || hit.type;
    }
  } else if (method === "Network.responseReceivedExtraInfo") {
    // responseReceived 给的是**被浏览器过滤过**的响应头：跨源请求里没被
    // Access-Control-Expose-Headers 放出来的头一个都看不到，Set-Cookie 也不在里面。
    // ExtraInfo 给的是网络层真正收到的原始头——排查「为什么 cookie 没种上」、
    // 「限流头到底返回了没有」只能靠它。
    // 它可能先于 requestWillBeSent 到（实测是常态），那时还没有条目可落——
    // 存着，等条目建出来 drainExtraInfo 会来认领。丢掉就永远拿不回来了。
    const hit = findReq(tabId, params.requestId);
    if (hit) {
      applyRespExtraInfo(hit, params);
      // request_detail 可能正挂在这条事件上等（见 awaitRawHeaders）
      wakeRawHeaderWaiters(params.requestId);
    } else {
      stashExtraInfo(params.requestId, "resp", params);
    }
  } else if (method === "Network.requestWillBeSentExtraInfo") {
    // 同理：真正发出去的请求头（含 Cookie）在这里，requestWillBeSent 里没有
    const hit = findReq(tabId, params.requestId);
    if (hit) {
      applyReqExtraInfo(hit, params);
      wakeRawHeaderWaiters(params.requestId);
    } else {
      stashExtraInfo(params.requestId, "req", params);
    }
  } else if (method === "Network.dataReceived") {
    // encodedDataLength 在 loadingFinished 里常常是 0（数据已在 dataReceived 里计过），
    // 自己累加一份，免得体积一栏永远显示 0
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
      // 接口类的响应体主动抓：CDP 缓冲区会淘汰，等模型来问多半已经没了。
      // retry=true：这里才是「真的读得到」的时刻，之前 network_wait 抢跑失败的不算数。
      // 预算闸：最坏 300 条 × 200KB ≈ 60MB 常驻在随时被回收的 MV3 堆里，所以预拷贝
      // 有每标签页总量上限；超了就不再主动拷，留给 request_detail 按需取
      // （那条路本来就有完整的重试逻辑，浏览器侧 buffer 也调大过）。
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
    // 必须当场处理：协议原文说浏览器没有 dialog handler 时（Page 域开着）alert 会让
    // 页面执行停住，一切后续命令超时。CDP 里没有「事后再决定」的余地，所以策略只能
    // **事前**登记（handle_dialog），这里消费一次；没有策略走默认：alert/beforeunload
    // 接受、confirm/prompt 取消（取消是保守侧——宁可没删成，不可替用户确认删除）。
    // 无论怎么处理都**不许不吭声**：记进 pendingDialogs，由下一个工具返回值的
    // dialogAutoDismissed 如实报出。以前只记不报，点一个带 confirm 的按钮会返回
    // verified:"hit" 而什么都没发生——正在生效的「报成功、做错事」。
    const policy = dialogPolicy.get(tabId) || null;
    if (policy) dialogPolicy.delete(tabId); // 一次性：只对下一个弹窗生效
    const accept = policy ? policy.accept : params.type === "alert" || params.type === "beforeunload";
    const list = pendingDialogs.get(tabId) || [];
    list.push({ type: params.type, message: params.message, ts: Date.now(), accept, byPolicy: !!policy });
    pendingDialogs.set(tabId, list.slice(-5));
    const hp = { accept };
    if (policy && policy.promptText !== undefined && accept) hp.promptText = policy.promptText;
    cdp(tabId, "Page.handleJavaScriptDialog", hp).catch(() => {});
  } else if (method === "Page.javascriptDialogClosed") {
    // 最终怎么关的以浏览器的回执为准（带 result/userInput），不自己记账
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
