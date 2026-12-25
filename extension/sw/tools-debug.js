// 脚本求值、原始 CDP、网络/控制台/WS 抓包、等待与设备仿真工具处理器

import { assertNavigable, requireTarget, withTarget } from "./tabs-and-groups.js";
import { S, WAIT_POLL_MS, attached, consoleRing, deadline, dialogPolicy, emulated, focusEmulated, humanHold, markTabDirty, netEnableWhy, netEnabled, netMark, networkRing, ringBreaks, throwIfCancelled, wsRing } from "./state.js";
import { parseSnapshotMode } from "./dialogs-and-settle.js";
import { EVAL_BUDGET_MS, EVAL_WAKE_MS, activityNote, attach, cdp, enableNetwork, ensureInteractive, inPage, isBrowserLevelRefusal, pageActivityProbe, wakeTab } from "./cdp-core.js";
import { attachActionSnapshot } from "./tools-read.js";
import { BODY_MAX, HARD_DETAIL_BODY, HARD_FETCH_MAX, SECRET_HEADER, awaitRawHeaders, bodyRedactNote, captureBody, ensurePostData, findReq, findWs, isExtensionUrl, matchType, matchWaitUrl, redactBody, redactHeaders, redactText, redactUrlQuery } from "./network-and-redact.js";
import { applyGeolocation, applyViewport, emuRec, grantPermissionsFor, netConditions, normalizePermRequest, permissionFailure, resetEmulation, setPermissionFor, tabOrigin } from "./emulation.js";

const FETCH_BATCH_CONCURRENCY = 4;
const DETAIL_BATCH_CONCURRENCY = 6;
const INPAGE_FETCH_FN = `async function(req) {
  const ctrl = typeof AbortController === "function" ? new AbortController() : null;
  const t = ctrl ? setTimeout(() => ctrl.abort(), req.timeoutMs) : null;
  try {
    const init = {
      method: req.method,
      headers: req.headers,
      credentials: "same-origin",
      redirect: req.redirect,
      ...(ctrl ? { signal: ctrl.signal } : {}),
      ...(req.body !== undefined && req.method !== "GET" && req.method !== "HEAD" ? { body: req.body } : {}),
    };
    const r = await fetch(req.url, init);
    if (r.url) {
      const finalOrigin = new URL(r.url, location.href).origin;
      if (finalOrigin !== location.origin) {
        return { crossOriginRedirect: true, finalOrigin, finalUrl: r.url, status: r.status };
      }
    }
    const txt = await r.text();
    const rh = {};
    try {
      r.headers.forEach((val, key) => { rh[key] = val; });
    } catch {}
    const bodyTruncated = txt.length > req.maxChars;
    return {
      ok: r.ok,
      status: r.status,
      statusText: r.statusText,
      url: r.url || req.url,
      contentType: r.headers.get("content-type") || "",
      sizeChars: txt.length,
      bodyTruncated,
      text: bodyTruncated ? txt.slice(0, req.maxChars) : txt,
      responseHeaders: rh,
    };
  } finally {
    if (t !== null) clearTimeout(t);
  }
}`;

async function runInPageFetchOne(tabId, objectId, reqArg, budget, redirMode) {
  const TIMEOUT_MARK = "__aic_fetch_timeout__";
  let timer = null;
  let res;
  try {
    res = await Promise.race([
      cdp(tabId, "Runtime.callFunctionOn", {
        objectId,
        functionDeclaration: INPAGE_FETCH_FN,
        arguments: [{ value: reqArg }],
        returnByValue: true,
        awaitPromise: true,
        userGesture: true,
      }),
      new Promise((_, rej) => {
        timer = setTimeout(() => rej(new Error(TIMEOUT_MARK)), budget + 2000);
      }),
    ]);
  } catch (e) {
    const msg = String(e?.message || e);
    if (msg === TIMEOUT_MARK) {
      throw new Error(`browser_fetch 请求超时（>${budget}ms）：${redactUrlQuery(reqArg.url)}`);
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
  if (res?.exceptionDetails) {
    const d = res.exceptionDetails;
    const errText = d.exception?.description || d.text || "fetch 请求失败";
    if (redirMode === "error" && /redirect|abort|Failed to fetch|NetworkError/i.test(errText)) {
      throw new Error(`browser_fetch 请求被中止（可能触发了重定向且 redirect:"error"）：${errText}`);
    }
    throw new Error(`browser_fetch 请求失败：${errText}`);
  }
  const v = res?.result?.value;
  if (!v || typeof v !== "object") {
    throw new Error("browser_fetch 未拿到有效响应（页面可能刚刚导航）");
  }
  return v;
}

function formatFetchResultItem(v, resolvedUrl, tabParsed, { wantMax, reveal, forOutFile, durMs, includeSingleNotes }) {
  let vOrigin = tabParsed.origin;
  if (v.url) {
    try {
      vOrigin = new URL(v.url, tabParsed.href).origin;
    } catch {}
  }
  if (v.crossOriginRedirect || vOrigin !== tabParsed.origin) {
    throw new Error(
      `browser_fetch 请求发生了跨源重定向（${tabParsed.origin} → ${v.finalOrigin || vOrigin}）：` +
        "已丢弃响应体并中止，以防跨源数据外泄。跨站请先用 browser_new_tab 打开目标站点。"
    );
  }
  const responseHeaders = redactHeaders(v.responseHeaders, reveal);
  let rawText = String(v.text ?? "");
  let bodyHits = [];
  if (!forOutFile) {
    const red = redactBody(rawText, reveal);
    rawText = red.text;
    bodyHits = red.hits;
  }
  let parsedJson;
  if (!v.bodyTruncated && (/json/i.test(v.contentType || "") || /^\s*[\[{]/.test(rawText))) {
    try {
      parsedJson = JSON.parse(rawText);
    } catch {}
  }
  const payloadField = parsedJson !== undefined ? { data: parsedJson } : { body: rawText };
  const bodyNote = !forOutFile ? bodyRedactNote(bodyHits) : null;
  const truncHint = v.bodyTruncated
    ? forOutFile
      ? `响应体原长 ${v.sizeChars ?? rawText.length} 字符，已按上限 ${wantMax} 字符截断（outFile 上限 10MB）。`
      : `响应体原长 ${v.sizeChars ?? rawText.length} 字符，已按 maxBody=${wantMax} 截断（未做 JSON 解析）。需完整结果请调大 maxBody（上限 500000）或传 outFile 落盘（上限 10MB）；仅需提取少数字段可用 browser_eval 页内 fetch 后投影。`
    : null;
  return {
    ok: !!v.ok,
    status: v.status,
    statusText: v.statusText || "",
    url: v.url || resolvedUrl.href,
    contentType: v.contentType || "",
    durMs,
    sizeChars: v.sizeChars ?? rawText.length,
    bodyTruncated: !!v.bodyTruncated,
    responseHeaders,
    ...payloadField,
    ...(truncHint ? { hint: truncHint } : {}),
    ...(bodyNote ? { bodyRedactNote: bodyNote } : {}),
    ...(includeSingleNotes
      ? {
          ...(!reveal && !forOutFile ? { headersNote: "凭据类响应头已打码；确需原文传 revealSecrets:true" } : {}),
          _fromPage: ["url", "responseHeaders", parsedJson !== undefined ? "data" : "body"],
        }
      : {}),
  };
}

async function buildSingleRequestDetail(tabId, rid, { includeBody, wantMaxBody, headers, revealSecrets, forOutFile, includeFromPage }) {
  const r = findReq(tabId, String(rid));
  if (!r) {
    throw new Error(`没有 requestId=${rid} 的记录。它可能已被环形缓冲挤掉，或发生在接管之前。`);
  }
  if (includeBody && r.body === undefined && !r.failed) {
    for (let i = 0; i < 3; i++) {
      await captureBody(tabId, r, true);
      if (r.body !== undefined) break;
      if (i < 2) await new Promise((s) => setTimeout(s, 150));
    }
  }

  const out = {
    requestId: r.id,
    method: r.method,
    url: r.url,
    type: r.type,
    initiator: r.initiator,
    status: r.status,
    statusText: r.statusText,
    mimeType: r.mimeType,
    remoteAddr: r.remoteAddr,
    fromCache: r.fromCache,
    sizeBytes: r.sizeBytes,
    durMs: r.durMs,
    failed: r.failed,
  };
  if (headers) {
    const rawWait = await awaitRawHeaders(r);
    out.requestHeaders = redactHeaders(r.rawReqHeaders || r.reqHeaders, revealSecrets);
    out.responseHeaders = redactHeaders(r.rawRespHeaders || r.respHeaders, revealSecrets);
    out.headersSource = rawWait.raw
      ? "网络层原始头（未经浏览器过滤）"
      : r.rawReqHeaders || r.rawRespHeaders
        ? `只拿到一半：请求头${r.rawReqHeaders ? "是网络层原始的" : "是浏览器过滤后的"}，` +
          `响应头${r.rawRespHeaders ? "是网络层原始的" : "是浏览器过滤后的"}`
        : "浏览器过滤后的头（网络层那一份没拿到）";
    if (!rawWait.raw) {
      const missing = [!r.rawReqHeaders && "请求头", !r.rawRespHeaders && "响应头"].filter(Boolean).join("和");
      out.headersSourceNote =
        (rawWait.gaveUp
          ? `等了 ${rawWait.waitedMs}ms 仍没等到${missing}那一侧的 ExtraInfo 事件。`
          : `${rawWait.why}，所以${missing}没有网络层那一份可给。`) +
        "浏览器过滤后的响应头里没有 Set-Cookie，跨源响应也只剩 Access-Control-Expose-Headers " +
        "放出来的那几个——要据此判断「cookie 为什么没种上」「限流头返回了没有」，先当心这一点。";
    }
    if (r.blockedCookies?.length) {
      out.blockedCookies = r.blockedCookies;
      out.blockedCookiesNote = "这些 Set-Cookie 被浏览器拒了，附带原因（SameSite / Secure / 域不匹配等）";
    }
    if (!revealSecrets) out.headersNote = "凭据类请求头已打码；确需原文传 revealSecrets:true";
  }
  if (r.initiatorStack?.length) out.initiatorStack = r.initiatorStack;
  await ensurePostData(tabId, r);
  const bodyHits = [];
  if (r.postData) {
    const red = redactBody(r.postData, revealSecrets);
    out.requestBody = red.text.slice(0, wantMaxBody);
    bodyHits.push(...red.hits);
    out.requestBodyTruncated = red.text.length > wantMaxBody || !!r.postDataTruncated;
  } else if (r.hasPostData) {
    out.requestBody = `(有请求体，但取不回来：${r.postDataErr || "原因未知"}。多半是它已经被 CDP 缓冲淘汰了)`;
  }
  if (includeBody) {
    let fullRespBody = r.body;
    let fullRespTruncated = !!r.bodyTruncated;
    let fullRespNote = null;
    if (r.body !== undefined && r.bodyTruncated && wantMaxBody > BODY_MAX && !r.failed) {
      try {
        const got = await cdp(tabId, "Network.getResponseBody", { requestId: r.id });
        if (got && typeof got.body === "string") {
          fullRespBody = got.body;
          fullRespTruncated = fullRespBody.length > wantMaxBody;
        }
      } catch {
        fullRespNote = `超过 ${BODY_MAX} 字符的部分已从浏览器缓冲淘汰，可改用 browser_fetch 重发请求并配 outFile 落盘`;
      }
    }
    if (fullRespBody !== undefined) {
      if (forOutFile) {
        out.responseBody = fullRespBody.slice(0, wantMaxBody);
        out.responseBodyTruncated = fullRespTruncated || fullRespBody.length > wantMaxBody;
      } else {
        const red = redactBody(fullRespBody, revealSecrets);
        out.responseBody = red.text.slice(0, wantMaxBody);
        bodyHits.push(...red.hits);
        out.responseBodyTruncated = fullRespTruncated || red.text.length > wantMaxBody;
      }
      out.responseBodyBase64 = r.bodyBase64 || undefined;
      if (fullRespNote) out.responseBodyNote = fullRespNote;
    } else if (r.bodyErr) {
      out.responseBodyError = r.bodyErr;
      if (r.bodyEvicted) out.responseBodyNote = "这条的响应体先前为了给新请求腾内存被丢掉过，刚才重取也没取回来（CDP 缓冲区多半已淘汰）";
      else {
        const breaks = (ringBreaks.get(tabId) || []).filter((ts) => !r.ts || ts >= r.ts - 1000);
        if (breaks.length)
          out.responseBodyNote =
            `调试器在这条请求前后断开过 ${breaks.length} 次（同 browser_network 的 bufferBreaks）。` +
            "响应体是在 loadingFinished 那一刻主动抓的，那时调试器不在就永远补不回来了——重试读不出来。" +
            "要拿到它，重做一次触发这条请求的操作再读。";
      }
    }
  }
  const bodyNote = bodyRedactNote(bodyHits);
  if (bodyNote) out.bodyRedactNote = bodyNote;
  if (includeFromPage) {
    out._fromPage = ["url", "responseBody", "responseHeaders", "requestBody"].filter((k) => k in out);
  }
  return out;
}

function couldBeUninvokedFunction(expr) {
  let s = String(expr || "").trim();
  for (;;) {
    const before = s;
    s = s.replace(/^\s*(?:\/\/[^\n]*\n?|\/\*[\s\S]*?\*\/\s*)+/, "").trim();
    if (s.startsWith("(") && s.endsWith(")")) {
      let depth = 0;
      let inStr = null;
      let esc = false;
      let wrapsAll = true;
      for (let i = 0; i < s.length; i++) {
        const ch = s[i];
        if (esc) {
          esc = false;
          continue;
        }
        if (inStr) {
          if (ch === "\\") esc = true;
          else if (ch === inStr) inStr = null;
          continue;
        }
        if (ch === "'" || ch === '"' || ch === "`") {
          inStr = ch;
          continue;
        }
        if (ch === "(") depth++;
        else if (ch === ")") {
          depth--;
          if (depth === 0 && i < s.length - 1) {
            wrapsAll = false;
            break;
          }
        }
      }
      if (wrapsAll && depth === 0) s = s.slice(1, -1).trim();
    }
    if (s === before) break;
  }
  const noAsync = s.replace(/^async\s+/, "");
  if (noAsync.startsWith("(")) {
    let depth = 0;
    let inStr = null;
    let esc = false;
    let closeIdx = -1;
    for (let i = 0; i < noAsync.length; i++) {
      const ch = noAsync[i];
      if (esc) { esc = false; continue; }
      if (inStr) {
        if (ch === "\\") esc = true;
        else if (ch === inStr) inStr = null;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === "`") { inStr = ch; continue; }
      if (ch === "(") depth++;
      else if (ch === ")") {
        depth--;
        if (depth === 0) { closeIdx = i; break; }
      }
    }
    if (closeIdx > 0) {
      const rest = noAsync.slice(closeIdx + 1).trim();
      return rest.startsWith("=>");
    }
  }
  if (/^(?:async\s+)?[A-Za-z_$][\w$]*\s*=>/.test(s)) return true;
  if (/^(?:async\s+)?function\b/.test(s)) return true;
  if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(s)) return true;
  return false;
}

const debugTools = {
  // 页面里求值。这条链路（页面 → CDP → 扩展 → native messaging → MCP）**一处都不截**，
  // 所以结果短了是模型客户端那一侧截的：这里总把 `valueLength`（字符串结果的真实长度）报出来，
  // 并提供 offset/length 显式分块。自己的超时预算比桥接短一截，要等更久就显式给 timeoutMs。
  async eval_js({ expression, awaitPromise = true, offset, length, timeoutMs, tabId: wantTab } = {}, sid) {
    if (!expression) throw new Error("需要 expression");
    const tabId = await withTarget(sid, wantTab);
    markTabDirty(tabId);
    const budget = Math.max(1000, Number(timeoutMs) > 0 ? Number(timeoutMs) : EVAL_BUDGET_MS);
    const TIMEOUT_MARK = "__aic_eval_timeout__";
    let timer = null;
    const beat = setInterval(() => {
      wakeTab(tabId).catch(() => {});
    }, EVAL_WAKE_MS);
    const res = await Promise.race([
      cdp(tabId, "Runtime.evaluate", {
        expression: String(expression),
        returnByValue: true,
        awaitPromise: !!awaitPromise,
        userGesture: true,
      }),
      new Promise((_, rej) => {
        timer = setTimeout(() => rej(new Error(TIMEOUT_MARK)), budget);
      }),
    ]).catch(async (e) => {
      const m = String(e?.message || e);
      if (m === TIMEOUT_MARK) {
        const note = activityNote(await pageActivityProbe(tabId));
        throw new Error(
          awaitPromise
            ? `求值 ${budget}ms 没有返回：awaitPromise 开着，说明它在等你这个表达式返回的 promise 兑现，而它一直没 resolve/reject。` +
                `要么这个 promise 真的永远不兑现，要么它等的东西在这张页上不会发生。` +
                `确实需要更久就显式给 timeoutMs；只想拿到同步部分就传 awaitPromise:false。` +
                note
            : `求值 ${budget}ms 没有返回，而且并没有在等 promise（awaitPromise:false）。` +
                `同步求值都回不来，多半是页面主线程被占死（死循环、同步 XHR、断点停住），或渲染进程卡住了。` +
                note
        );
      }
      if (/reference chain is too long|circular/i.test(m)) {
        throw new Error(
          `${m}\n返回值没法序列化回来：它含循环引用，或者是 window / DOM 节点 / 事件对象这类宿主对象。` +
            `请在表达式里自己转成可 JSON 化的数据再返回，例如 ` +
            `[...document.querySelectorAll('li')].map(e => e.textContent)。`
        );
      }
      throw e;
    }).finally(() => {
      clearTimeout(timer);
      clearInterval(beat);
    });
    if (res.exceptionDetails) {
      const d = res.exceptionDetails;
      throw new Error(d.exception?.description || d.text || "求值抛异常");
    }
    const r = res.result || {};
    let value = r.value ?? r.description ?? null;

    const out = {};
    if (typeof value === "string") {
      out.valueLength = value.length;
      const off = Number(offset);
      const len = Number(length);
      const hasOff = Number.isFinite(off) && off > 0;
      const hasLen = Number.isFinite(len) && len > 0;
      if (hasOff || hasLen) {
        const start = hasOff ? Math.min(off, value.length) : 0;
        const end = hasLen ? Math.min(start + len, value.length) : value.length;
        out.offset = start;
        out.returnedChars = end - start;
        out.hasMore = end < value.length;
        value = value.slice(start, end);
      }
    } else if (r.type === "undefined") {
      out.hint = "表达式返回 undefined。要取值记得让最后一条语句是表达式（别用 const x = …，直接写 x）。";
    } else if (r.type === "function" || (r.type === "object" && value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0)) {
      let isFn = r.type === "function";
      if (!isFn && couldBeUninvokedFunction(expression)) {
        let probeObjId = null;
        try {
          const r2 = await cdp(tabId, "Runtime.evaluate", {
            expression: String(expression),
            returnByValue: false,
            awaitPromise: false,
            userGesture: false,
          });
          probeObjId = r2?.result?.objectId || null;
          if (r2?.result?.type === "function") isFn = true;
        } catch {
        } finally {
          if (probeObjId) cdp(tabId, "Runtime.releaseObject", { objectId: probeObjId }).catch(() => {});
        }
      }
      if (isFn) {
        throw new Error(
          "expression 求值结果是一个未被调用的函数对象（如 `() => ...`）。" +
            "请改成立即执行表达式 `(() => { ... })()`，或直接写求值表达式，不要只传函数定义。"
        );
      }
      out.hint =
        "返回值序列化后是空对象 {}。DOM 节点、NodeList 项、Map/Set、函数这类宿主对象都会变成 {}。" +
        "改成返回可 JSON 化的数据，例如 el.textContent、[...nodes].map(n => n.id)。";
    }
    const emptyish =
      value === null ||
      value === undefined ||
      (typeof value === "string" && /^(|\[\]|\{\}|""|null|undefined)$/.test(value.trim())) ||
      (Array.isArray(value) && value.length === 0) ||
      (r.type === "object" && value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0);
    if (emptyish) {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (tab) {
        out.url = tab.url;
        out.emptyHint = "结果是空的——先确认 url 就是你要读的那一页（导航后 tabId 不变，读的可能已经是新页了）。";
      }
    }
    return { value, ...out, _fromPage: ["value"] };
  },

  /*
   * 原始 CDP 直通。上面那些工具是固定面，覆盖不到的场景（下载、拖拽、模拟设备、
   * 无障碍树、打印 PDF…）本来要改扩展代码再重载，有这个就能当场解决。
   * 作用域天然限于当前接管的标签页——调试器 API 的 target 就是标签页，
   * Browser.* / Target.* 这类浏览器级的域下发不了，炸不到别的会话。
   */
  async cdp_raw({ method, params = {}, maxChars = 20000, tabId: wantTab } = {}, sid) {
    if (!method) throw new Error("需要 method，形如 DOM.getDocument");
    if (typeof method !== "string" || !/^[A-Za-z][A-Za-z0-9]*\.[A-Za-z][A-Za-z0-9]*$/.test(method))
      throw new Error(`method 形如 Domain.command，收到 ${method}`);
    if (params !== null && params !== undefined && typeof params !== "object")
      throw new Error("params 得是对象");

    const p = params || {};
    if (method === "Page.navigate") {
      assertNavigable(p.url);
    } else if (method === "Page.setDownloadBehavior" || method === "Browser.setDownloadBehavior") {
      throw new Error(
        `不放行 ${method}：它能把浏览器下载重定向到任意本机路径（downloadPath），` +
          `等于绕开所有闸门往磁盘任意位置落盘。要取某个资源的内容，用 browser_request_detail ` +
          `读那条请求的响应体，或 browser_eval 里 fetch 到 blob 再把文本/ dataURL 带回来——` +
          `多数「要下载的东西」本来就是一次可读的请求。`
      );
    } else if (method === "DOM.setFileInputFiles") {
      throw new Error(
        `不放行 ${method}：它让浏览器进程直接读本机文件并交给当前网页，` +
          `而敏感路径拦截（~/.ssh、.env、钥匙串等）只挂在 browser_upload_file 上，` +
          `从这里走等于把它整个绕过。要上传文件就用 browser_upload_file——` +
          `那条路会先在本机核实文件存不存在、是不是敏感路径，该拦的拦、该让用户点头的点头。`
      );
    }

    const tabId = await withTarget(sid, wantTab);

    if (method.startsWith("Input.")) await ensureInteractive(tabId);

    let res;
    try {
      res = await cdp(tabId, method, params || {});
    } catch (e) {
      if (isBrowserLevelRefusal(e)) {
        throw new Error(
          `${method} 是浏览器级命令，chrome.debugger 挂的是标签页 target，这条路走不通（换写法也一样）。` +
            "下载文件请改用页面内的办法：browser_eval 里 fetch 到 blob 再取 dataURL/文本带回来，" +
            "或者 browser_request_detail 直接读那个请求的响应体——多数「要下载的东西」本来就是一次可读的请求。"
        );
      }
      throw e;
    }

    if (method === "Emulation.setFocusEmulationEnabled") {
      if (p.enabled === true) focusEmulated.add(tabId);
      else focusEmulated.delete(tabId);
    }

    const json = JSON.stringify(res ?? null);
    const cap = Number(maxChars) > 0 ? Number(maxChars) : 20000;
    if (json.length > cap) {
      return {
        truncated: true,
        chars: json.length,
        hint: "结果过大已截断。先缩小查询范围（多数 CDP 命令能带 depth/nodeId 收窄），实在需要全量再调大 maxChars",
        json: json.slice(0, cap) + "…",
      };
    }
    return { result: res ?? null };
  },

  // 取这张页的 console 记录（环形缓冲）：limit 限条数、level 只看某一级、clear:true 清空。
  async console_log({ limit = 50, level, clear = false, tabId: wantTab } = {}, sid) {
    const tabId = await requireTarget(sid, wantTab);
    let arr = consoleRing.get(tabId) || [];
    if (level) arr = arr.filter((e) => e.level === level);
    const out = arr.slice(-Number(limit));
    if (clear) consoleRing.set(tabId, []);
    return { entries: out, total: arr.length, _fromPage: ["entries"] };
  },

  /*
   * 概览列表：像 DevTools Network 面板的表格。要看请求/响应内容用 request_detail。
   *
   * clear:true 推「已读水位」而**不删记录**——见 netMark 的注释：删记录会把这次
   * 刚交出去的 requestId 当场作废，后面的 request_detail 必然扑空。
   */
  async network_log(
    {
      limit = 50,
      filter,
      type,
      onlyFailed = false,
      clear = false,
      includeSeen = false,
      includeExtensions = false,
      bodyContains,
      tabId: wantTab,
    } = {},
    sid
  ) {
    const tabId = await requireTarget(sid, wantTab);
    if (attached.has(tabId) && !netEnabled.has(tabId)) await enableNetwork(tabId).catch(() => {});
    const captureOff = attached.has(tabId) && !netEnabled.has(tabId);
    const all = networkRing.get(tabId) || [];
    const total = all.length;
    const mark = netMark.get(tabId) || 0;
    let arr = includeSeen ? all : all.filter((r) => (r.seq || 0) > mark);
    const hiddenByMark = total - arr.length;
    const extHidden = includeExtensions ? 0 : arr.filter((r) => isExtensionUrl(r.url)).length;
    if (!includeExtensions) arr = arr.filter((r) => !isExtensionUrl(r.url));
    if (filter) arr = arr.filter((r) => (r.url || "").includes(filter));
    if (type) arr = arr.filter((r) => matchType(r, type));
    if (onlyFailed) arr = arr.filter((r) => r.failed || (r.status && r.status >= 400));
    let searched = 0;
    let searchHits = null;
    let searchFailed = 0;
    let searchErr = "";
    if (bodyContains) {
      const q = String(bodyContains);
      if (!attached.has(tabId) && !humanHold.has(tabId)) await attach(tabId).catch(() => {});
      const pool = arr.slice(-Math.max(Number(limit), 30));
      searchHits = new Map();
      const found = await Promise.all(
        pool.map(async (r) => {
          try {
            const res = await cdp(tabId, "Network.searchInResponseBody", { requestId: r.id, query: q });
            const m = res?.result || [];
            return m.length
              ? [r.id, m.slice(0, 3).map((x) => redactBody(String(x.lineContent || "")).text.slice(0, 200))]
              : null;
          } catch (e) {
            searchFailed++;
            if (!searchErr) searchErr = String(e?.message || e).slice(0, 200);
            return null;
          }
        })
      );
      searched = pool.length;
      for (const f of found) if (f) searchHits.set(f[0], f[1]);
      arr = arr.filter((r) => searchHits.has(r.id));
    }

    const rows = arr.slice(-Number(limit)).map((r) => ({
      requestId: r.id,
      method: r.method,
      url: r.url.length > 160 ? r.url.slice(0, 160) + "…" : r.url,
      status: r.failed ? `failed: ${r.failed}` : r.status,
      type: r.type,
      size: r.sizeBytes,
      durMs: r.durMs,
      hasBody: r.body !== undefined,
      hasPostData: !!(r.postData || r.hasPostData),
      ...(searchHits?.has(r.id) ? { matchedLines: searchHits.get(r.id) } : {}),
    }));
    if (clear) netMark.set(tabId, all.length ? all[all.length - 1].seq || 0 : S.netSeq);
    const breaks = ringBreaks.get(tabId) || [];
    return {
      _fromPage: ["requests"],
      requests: rows,
      shown: rows.length,
      matched: arr.length,
      totalCaptured: total,
      ...(breaks.length
        ? { bufferBreaks: breaks, breakNote: "调试器在这些时刻断开过，断开期间的请求没有被记录。" }
        : {}),
      ...(captureOff
        ? {
            networkCaptureOff: true,
            captureOffNote:
              `这个标签页的 Network 域没开成（${netEnableWhy.get(tabId) || "原因不明"}），` +
              "所以上面这份列表**不代表页面没有发请求**——是根本没在录。刚才已经补开过一次仍未成功；" +
              "再调一次本工具会再补一发，还是不行就把这个标签页关掉重开。",
          }
        : {}),
      ...(hiddenByMark && !includeSeen
        ? {
            hiddenByMark,
            markHint: `另有 ${hiddenByMark} 条在上一次 clear 之前，默认不列；要看它们传 includeSeen:true。`,
          }
        : {}),
      ...(extHidden
        ? {
            hiddenExtensionRequests: extHidden,
            extensionHint: `另有 ${extHidden} 条是别的扩展的 chrome-extension:// 请求（内容脚本取自己的资源），默认不列；要看它们传 includeExtensions:true。`,
          }
        : {}),
      ...(bodyContains
        ? {
            bodyContains,
            searchedResponses: searched,
            ...(searchFailed ? { searchFailed } : {}),
            ...(rows.length
              ? {}
              : searchFailed === searched && searched > 0
                ? {
                    searchNote:
                      `这 ${searched} 条一条都没能搜成（浏览器侧报：${searchErr || "未知原因"}），` +
                      `所以**不知道**有没有含 ${JSON.stringify(bodyContains)}——别当成「没有」。` +
                      `最常见的原因是调试器不在这一页上（SW 被回收过、页面被手动接管过）：` +
                      `先随便调一个会挂调试器的工具（browser_read_page / browser_navigate 都行），` +
                      `重新跑一遍要查的操作，再来搜。`,
                  }
                : {
                    searchNote:
                      `翻了 ${searched} 条请求的响应体，没有一条含 ${JSON.stringify(bodyContains)}。` +
                      (searchFailed ? `（其中 ${searchFailed} 条搜不了，多半是响应体已被淘汰。）` : "") +
                      `注意只搜得到**还在 CDP 缓冲区里**的响应体（页面刷新过、或过了很久的会被淘汰），` +
                      `而且它是逐字节匹配：值在页面上被格式化过（千分位、日期、转义）就搜不到原样。`,
                  }),
          }
        : {}),
    };
  },

  /*
   * WebSocket 连接与收发的消息 —— DevTools Network 里点开 WS 请求的 Messages 那一栏。
   * 不传 id 给连接列表；传 id 给该连接的帧。
   */
  async websocket({ id, limit = 50, dir, filter, includeControl = false, clear = false, revealSecrets = false, tabId: wantTab } = {}, sid) {
    revealSecrets = revealSecrets === true;
    const tabId = await requireTarget(sid, wantTab);
    const conns = wsRing.get(tabId) || [];

    if (clear) {
      for (const c of conns) c.frames = [];
      return { cleared: conns.length };
    }

    if (!id) {
      return {
        connections: conns.map((c) => ({
          id: c.id,
          url: c.url,
          state: c.state,
          status: c.status,
          frames: c.frames.length,
          sent: c.frames.filter((f) => f.dir === "sent").length,
          received: c.frames.filter((f) => f.dir === "received").length,
          error: c.error,
        })),
        count: conns.length,
        _fromPage: ["connections"],
        ...(conns.length
          ? {}
          : {
              note: "没有 WebSocket 连接。只记录**接管之后**建立的连接——页面在接管前就连上的抓不到，刷新一下页面即可。",
            }),
      };
    }

    const c = findWs(tabId, String(id));
    if (!c) throw new Error(`没有 id=${id} 的 WebSocket 连接`);
    let frames = c.frames;
    if (!includeControl) frames = frames.filter((f) => f.opcode === 1 || f.opcode === 2);
    if (dir) frames = frames.filter((f) => f.dir === dir);
    if (filter) frames = frames.filter((f) => (f.data || "").includes(filter));
    const wsHits = [];
    const shown = frames.slice(-Number(limit)).map((f) => {
      const red = redactBody(f.data, revealSecrets);
      if (!red.hits.length) return f;
      wsHits.push(...red.hits);
      return { ...f, data: red.text };
    });
    const wsNote = bodyRedactNote(wsHits);
    return {
      id: c.id,
      url: c.url,
      state: c.state,
      status: c.status,
      totalFrames: c.frames.length,
      shown: shown.length,
      frames: shown,
      ...(wsNote ? { bodyRedactNote: wsNote } : {}),
      _fromPage: ["frames"],
    };
  },

  // 在当前已登录标签页上下文中发起同源 HTTP 请求（自动携带 HttpOnly Cookie）
  async fetch_http(
    {
      url,
      urls,
      method = "GET",
      query,
      headers,
      json,
      body,
      maxBody,
      maxBytes,
      timeoutMs = 30000,
      redirect = "follow",
      revealSecrets = false,
      _forOutFile = false,
      tabId: wantTab,
    } = {},
    sid
  ) {
    const isBatch = urls !== undefined;
    if (isBatch) {
      if (!Array.isArray(urls)) {
        throw new Error("urls 必须是 1..10 个同源 URL 的字符串数组");
      }
      if (url !== undefined && url !== null && String(url).trim() !== "") {
        throw new Error("url 和 urls 不能同时传，二选一");
      }
      if (urls.length < 1 || urls.length > 10) {
        throw new Error(`urls 数量须在 1..10 之间（收到 ${urls.length} 个）`);
      }
      for (let i = 0; i < urls.length; i++) {
        if (typeof urls[i] !== "string" || !urls[i].trim()) {
          throw new Error(`urls[${i}] 必须是非空 URL 字符串`);
        }
        assertNavigable(urls[i]);
      }
    } else if (!url || typeof url !== "string" || !url.trim()) {
      throw new Error("需要 url（同源绝对地址或以 / 开头的相对路径）");
    }
    if (json !== undefined && body !== undefined) {
      throw new Error("json 和 body 不能同时传，二选一");
    }
    const m = String(method || "GET").toUpperCase().trim();
    if (!["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"].includes(m)) {
      throw new Error(`不支持的 HTTP method: ${method}`);
    }
    const redirMode = redirect === "error" ? "error" : redirect === "follow" || redirect === undefined ? "follow" : null;
    if (!redirMode) throw new Error(`redirect 只支持 "follow" 或 "error"，收到 ${JSON.stringify(redirect)}`);

    if (!isBatch) assertNavigable(url);
    const tabId = await withTarget(sid, wantTab);
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    const tabUrl = tab?.url || "";
    assertNavigable(tabUrl);
    let tabParsed;
    try {
      tabParsed = new URL(tabUrl);
    } catch {
      throw new Error(`当前标签页地址不是有效页面: ${tabUrl}`);
    }
    if (tabParsed.protocol !== "http:" && tabParsed.protocol !== "https:") {
      throw new Error(`browser_fetch 仅支持在 http/https 页面上下文执行，当前页面是 ${tabParsed.protocol}`);
    }

    const resolveTargetUrl = (rawU, label) => {
      const cleanRaw = String(rawU).replace(/[\t\n\r\0]/g, "").trim();
      let resolved;
      try {
        resolved = new URL(cleanRaw, tabParsed.href);
      } catch {
        throw new Error(`无效的请求 URL${label ? ` (${label})` : ""}: ${rawU}`);
      }
      assertNavigable(resolved.href);
      if (resolved.origin !== tabParsed.origin) {
        throw new Error(
          `browser_fetch 仅支持同源请求（当前页面 ${tabParsed.origin}，${label ? `${label} ` : ""}目标 ${resolved.origin}）。` +
            "跨站请先用 browser_new_tab 打开目标站点再发起请求。"
        );
      }
      if (query && typeof query === "object" && !Array.isArray(query)) {
        for (const [k, v] of Object.entries(query)) {
          if (v === null || v === undefined) continue;
          resolved.searchParams.set(k, String(v));
        }
      }
      return resolved;
    };

    const resolvedList = isBatch
      ? urls.map((u, idx) => resolveTargetUrl(u, `urls[${idx}]`))
      : [resolveTargetUrl(url, "")];

    const reqHeaders = {};
    if (headers && typeof headers === "object" && !Array.isArray(headers)) {
      for (const [k, v] of Object.entries(headers)) {
        if (v !== undefined && v !== null) reqHeaders[String(k)] = String(v);
      }
    }
    let reqBody;
    if (json !== undefined) {
      reqBody = JSON.stringify(json);
      if (!Object.keys(reqHeaders).some((k) => k.toLowerCase() === "content-type")) {
        reqHeaders["Content-Type"] = "application/json";
      }
    } else if (body !== undefined) {
      reqBody = String(body);
    }

    const forOutFile = _forOutFile === true;
    const reveal = revealSecrets === true;
    const rawMax = Number(maxBody !== undefined ? maxBody : maxBytes);
    let wantMax;
    if (isBatch) {
      if (forOutFile) {
        const perOutCap = Math.floor(HARD_FETCH_MAX / resolvedList.length);
        wantMax = Number.isFinite(rawMax) && rawMax > 0 ? Math.min(perOutCap, Math.floor(rawMax)) : perOutCap;
      } else {
        const perReq = Number.isFinite(rawMax) && rawMax > 0 ? Math.min(50_000, Math.floor(rawMax)) : 20_000;
        wantMax = Math.min(perReq, Math.max(2000, Math.floor(80_000 / resolvedList.length)));
      }
    } else {
      const capLimit = forOutFile ? HARD_FETCH_MAX : 500_000;
      wantMax =
        Number.isFinite(rawMax) && rawMax > 0 ? Math.min(capLimit, Math.floor(rawMax)) : forOutFile ? HARD_FETCH_MAX : 50_000;
    }
    const budget = Math.max(1000, Number(timeoutMs) > 0 ? Number(timeoutMs) : 30_000);

    const hostObj = await cdp(tabId, "Runtime.evaluate", {
      expression: "globalThis",
      returnByValue: false,
    });
    const objectId = hostObj?.result?.objectId;
    if (!objectId) throw new Error("页面执行上下文不可用（可能正在导航）");

    const beat = setInterval(() => {
      wakeTab(tabId).catch(() => {});
    }, EVAL_WAKE_MS);
    try {
      if (!isBatch) {
        const t0 = Date.now();
        const v = await runInPageFetchOne(
          tabId,
          objectId,
          {
            url: resolvedList[0].href,
            method: m,
            headers: reqHeaders,
            body: reqBody,
            redirect: redirMode,
            maxChars: wantMax,
            timeoutMs: budget,
          },
          budget,
          redirMode
        );
        return formatFetchResultItem(v, resolvedList[0], tabParsed, {
          wantMax,
          reveal,
          forOutFile,
          durMs: Date.now() - t0,
          includeSingleNotes: true,
        });
      }

      const results = new Array(resolvedList.length);
      let cursor = 0;
      const workerCount = Math.min(FETCH_BATCH_CONCURRENCY, resolvedList.length);
      const workers = Array.from({ length: workerCount }, async () => {
        for (;;) {
          const idx = cursor++;
          if (idx >= resolvedList.length) return;
          const targetUrl = resolvedList[idx];
          const t0 = Date.now();
          const v = await runInPageFetchOne(
            tabId,
            objectId,
            {
              url: targetUrl.href,
              method: m,
              headers: reqHeaders,
              body: reqBody,
              redirect: redirMode,
              maxChars: wantMax,
              timeoutMs: budget,
            },
            budget,
            redirMode
          );
          results[idx] = formatFetchResultItem(v, targetUrl, tabParsed, {
            wantMax,
            reveal,
            forOutFile,
            durMs: Date.now() - t0,
            includeSingleNotes: false,
          });
        }
      });
      await Promise.all(workers);
      return {
        tabId,
        origin: tabParsed.origin,
        count: results.length,
        results,
        ...(!reveal && !forOutFile ? { headersNote: "凭据类响应头已打码；确需原文传 revealSecrets:true" } : {}),
        _fromPage: ["results"],
      };
    } finally {
      clearInterval(beat);
      cdp(tabId, "Runtime.releaseObject", { objectId }).catch(() => {});
    }
  },

  /* 点进某一条：请求头、请求体、响应头、响应体、耗时 —— DevTools 里点开那一栏 */
  async request_detail(
    {
      requestId,
      requestIds,
      includeBody = true,
      maxBody,
      headers = true,
      revealSecrets = false,
      _forOutFile = false,
      tabId: wantTab,
    } = {},
    sid
  ) {
    revealSecrets = revealSecrets === true;
    const forOutFile = _forOutFile === true;
    const rawMb = Number(maxBody);
    const isBatch = requestIds !== undefined;
    if (isBatch) {
      if (!Array.isArray(requestIds)) {
        throw new Error("requestIds 必须是 1..20 个 requestId 的字符串数组");
      }
      if (requestId !== undefined && requestId !== null && String(requestId).trim() !== "") {
        throw new Error("requestId 和 requestIds 不能同时传，二选一");
      }
      if (requestIds.length < 1 || requestIds.length > 20) {
        throw new Error(`requestIds 数量须在 1..20 之间（收到 ${requestIds.length} 个）`);
      }
      for (let i = 0; i < requestIds.length; i++) {
        if (typeof requestIds[i] !== "string" || !requestIds[i].trim()) {
          throw new Error(`requestIds[${i}] 必须是非空字符串`);
        }
      }
      const tabId = await withTarget(sid, wantTab);
      for (const rid of requestIds) {
        if (!findReq(tabId, String(rid))) {
          throw new Error(`没有 requestId=${rid} 的记录。它可能已被环形缓冲挤掉，或发生在接管之前。`);
        }
      }
      let wantMaxBody;
      if (forOutFile) {
        const perOutCap = Math.floor(HARD_DETAIL_BODY / requestIds.length);
        wantMaxBody = Number.isFinite(rawMb) && rawMb > 0 ? Math.min(perOutCap, Math.floor(rawMb)) : perOutCap;
      } else {
        const perReq = Number.isFinite(rawMb) && rawMb > 0 ? Math.min(50_000, Math.floor(rawMb)) : 4000;
        wantMaxBody = Math.min(perReq, Math.max(1000, Math.floor(60_000 / requestIds.length)));
      }
      const requests = new Array(requestIds.length);
      let cursor = 0;
      const workerCount = Math.min(DETAIL_BATCH_CONCURRENCY, requestIds.length);
      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          for (;;) {
            const idx = cursor++;
            if (idx >= requestIds.length) return;
            requests[idx] = await buildSingleRequestDetail(tabId, String(requestIds[idx]), {
              includeBody,
              wantMaxBody,
              headers,
              revealSecrets,
              forOutFile,
              includeFromPage: false,
            });
          }
        })
      );
      return {
        tabId,
        count: requests.length,
        requests,
        _fromPage: ["requests"],
      };
    }

    const cap = forOutFile ? HARD_DETAIL_BODY : 500_000;
    const wantMaxBody =
      Number.isFinite(rawMb) && rawMb > 0 ? Math.min(cap, Math.floor(rawMb)) : forOutFile ? HARD_DETAIL_BODY : 20000;
    const tabId = await withTarget(sid, wantTab);
    if (!requestId) throw new Error("需要 requestId（来自 browser_network）");
    return buildSingleRequestDetail(tabId, String(requestId), {
      includeBody,
      wantMaxBody,
      headers,
      revealSecrets,
      forOutFile,
      includeFromPage: true,
    });
  },

  // 等一个匹配的请求跑完。**先回看，再等待**：默认先在最近 lookbackMs 内已经完成的请求里找，
  // 找不到再进等待循环；lookbackMs:0 退回「只认调用之后发生的」那种语义。
  async network_wait(
    { urlContains, method, type = "api", timeoutMs = 15000, pollMs = 150, lookbackMs = 30000, tabId: wantTab } = {},
    sid,
    ctx
  ) {
    const tabId = await requireTarget(sid, wantTab);
    const started = Date.now();
    const back = Math.max(0, Number(lookbackMs) || 0);
    const seenDone = new Set(
      (networkRing.get(tabId) || []).filter((r) => r.status !== undefined || r.failed).map((r) => r.id)
    );
    const hit = (r) => {
      if (urlContains && !(r.url || "").includes(urlContains)) return false;
      if (method && (r.method || "").toUpperCase() !== String(method).toUpperCase()) return false;
      if (type && !matchType(r, type)) return false;
      return r.status !== undefined || !!r.failed;
    };
    const answer = async (r, fromLookback) => {
      if (r.body === undefined && !r.bodyErr && !r.failed) await captureBody(tabId, r);
      return {
        matched: true,
        waitedMs: Date.now() - started,
        ageMs: Date.now() - r.ts,
        ...(fromLookback ? { matchedBeforeCall: true } : {}),
        requestId: r.id,
        method: r.method,
        url: r.url,
        _fromPage: ["url"],
        status: r.failed ? `failed: ${r.failed}` : r.status,
        durMs: r.durMs,
        ...(fromLookback
          ? {
              note:
                "这一条在你调用之前就已经跑完了（回看窗口内命中）；" +
                "要严格只认调用之后新发生的请求，传 lookbackMs:0。",
            }
          : {}),
      };
    };

    if (back) {
      const floor = started - back;
      const arr = networkRing.get(tabId) || [];
      for (let i = arr.length - 1; i >= 0; i--) {
        const r = arr[i];
        if (!r.ts || r.ts < floor) break;
        if (hit(r)) return await answer(r, true);
      }
    }

    const deadline = started + Number(timeoutMs);
    while (Date.now() < deadline) {
      throwIfCancelled(ctx);
      const arr = networkRing.get(tabId) || [];
      for (const r of arr) {
        if (seenDone.has(r.id)) continue;
        if (hit(r)) return await answer(r, false);
      }
      await new Promise((res) => setTimeout(res, Number(pollMs)));
    }

    const arr = networkRing.get(tabId) || [];
    const urlOnly = urlContains ? arr.filter((r) => (r.url || "").includes(urlContains)) : [];
    const wrongType = urlOnly.filter((r) => type && !matchType(r, type));
    const preCall = urlOnly.filter((r) => (!type || matchType(r, type)) && seenDone.has(r.id));
    let why = "确认操作真的触发了请求。";
    if (wrongType.length) {
      const types = [...new Set(wrongType.map((r) => r.type || "?"))].join("、");
      why =
        `URL 里含 ${JSON.stringify(urlContains)} 的请求其实有 ${wrongType.length} 条，type 是 ${types}，` +
        `被 type:${JSON.stringify(type)} 滤掉了——传 type:"all" 再试。`;
    } else if (preCall.length) {
      why =
        `URL 和 type 都对得上的请求有 ${preCall.length} 条，但它们在你调用之前就发生了，` +
        (back === 0
          ? "而 lookbackMs:0 只认调用之后新发生的——去掉 lookbackMs:0 就能拿到最近那一条。"
          : `也早于回看窗口 ${back}ms——把 lookbackMs 调大即可。`);
    }
    if (attached.has(tabId) && !netEnabled.has(tabId)) {
      await enableNetwork(tabId).catch(() => {});
      why = netEnabled.has(tabId)
        ? "这个标签页的 Network 域刚才没开成，整段等待期间没在录网络——所以「没匹配到」和请求有没有发生无关。现在已经补开成功，重做一次刚才那个操作就能等到了。"
        : `这个标签页的 Network 域没开成（${netEnableWhy.get(tabId) || "原因不明"}），` +
          "整段等待期间根本没在录网络——所以「没匹配到」和请求有没有发生无关。" +
          "刚补开过一次仍未成功；再调一次本工具会再补一发，还是不行就把这个标签页关掉重开。";
    }
    throw new Error(
      `等待超时（${timeoutMs}ms，含回看 ${back}ms）：没有请求匹配 ${JSON.stringify({ urlContains, method, type })}。` +
        why
    );
  },

  // 导出成 curl，方便在终端里重放、改参数。**头用的是网络层原始头那一份**（和 request_detail 同源）；
  // 敏感头默认打码，要原文得显式 revealSecrets:true。
  async as_curl({ requestId, revealSecrets = false, tabId: wantTab } = {}, sid) {
    revealSecrets = revealSecrets === true;
    const tabId = await requireTarget(sid, wantTab);
    const r = findReq(tabId, String(requestId));
    if (!r) throw new Error(`没有 requestId=${requestId} 的记录`);
    const rawWait = await awaitRawHeaders(r, { side: "req" });
    const reqHeaders = r.rawReqHeaders || r.reqHeaders || {};
    const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
    const parts = [`curl -X ${r.method || "GET"} ${q(r.url)}`];
    let redacted = 0;
    for (const [k, v] of Object.entries(reqHeaders)) {
      if (k.startsWith(":")) continue;
      if (/^(host|content-length|connection|accept-encoding)$/i.test(k)) continue;
      if (!revealSecrets && SECRET_HEADER.test(k)) {
        redacted++;
        parts.push(`  -H ${q(`${k}: <REDACTED>`)}`);
      } else {
        parts.push(`  -H ${q(`${k}: ${v}`)}`);
      }
    }
    await ensurePostData(tabId, r);
    const curlBody = r.postData ? redactBody(r.postData, revealSecrets) : { text: null, hits: [] };
    if (curlBody.text != null) parts.push(`  --data-raw ${q(curlBody.text)}`);

    const out = { curl: parts.join(" \\\n"), redactedHeaders: redacted };
    if (curlBody.hits.length) out.redactedBodyFields = [...new Set(curlBody.hits)];
    out.headersSource = rawWait.raw
      ? "网络层原始头（未经浏览器过滤，含真正发出去的 Cookie）"
      : "浏览器过滤后的头（网络层那一份没拿到）";
    if (!rawWait.raw) {
      out.headersSourceNote =
        (rawWait.gaveUp
          ? `等了 ${rawWait.waitedMs}ms 没等到这条请求的 ExtraInfo 事件。`
          : `${rawWait.why}。`) +
        "所以这条命令是按浏览器过滤后的请求头拼的，**真正发出去的 Cookie 很可能整个不在里面**" +
        "（Chrome 不把它放进 requestWillBeSent）。这种情况下重放会 401 / 跳登录，" +
        "而且传 revealSecrets:true 也补不回来——它只解打码，不解「头本身没拿到」。" +
        "要可重放的命令，就自己把 Cookie 补上（浏览器里 document.cookie 拿不到 HttpOnly 的那些）。";
    }
    if (redacted || curlBody.hits.length) {
      const half = [redacted && `${redacted} 个凭据请求头`, curlBody.hits.length && `请求体里 ${curlBody.hits.length} 处凭据`]
        .filter(Boolean)
        .join("、");
      out.note = `${half}已打码，直接跑会 401。要可执行的版本传 revealSecrets:true——但那份别外发。`;
    }
    if (r.hasPostData && !r.postData) {
      out.bodyNote = `这条请求有请求体，但取不回来（${r.postDataErr || "原因未知"}，多半已被 CDP 缓冲淘汰），` +
        "所以命令里没有 --data-raw——照这条跑等于发一个空 body 的同名请求。";
    } else if (r.postDataTruncated) {
      out.bodyNote = `请求体超过 ${BODY_MAX} 字符，--data-raw 里是被截断的那一段——照这条跑发出去的不是原请求。`;
    }
    out._fromPage = ["curl"];
    return out;
  },

  // 预设「下一个弹窗怎么处理」的一次性策略（accept / promptText）。CDP 的 javascriptDialogOpening
  // 一到就必须处理，弹窗活不到这个工具被调用的那一刻——所以这里是事前登记，不是「处理当前弹窗」。
  async handle_dialog({ accept = true, promptText, tabId: wantTab } = {}, sid) {
    const tabId = await withTarget(sid, wantTab);
    const policy = { accept: !!accept };
    if (promptText != null) policy.promptText = String(promptText);
    dialogPolicy.set(tabId, policy);
    return {
      armed: true,
      accept: policy.accept,
      ...(policy.promptText !== undefined ? { promptText: policy.promptText } : {}),
      note:
        "策略已登记，只对这个标签页的下一个弹窗生效一次。弹窗出现时会立即按它处理，" +
        "处理结果出现在触发那次操作的返回值 dialogAutoDismissed 里。",
    };
  },

  // 轮询等待条件成立：selector / urlContains / textContains，或用 `js` 给一段表达式，等它返回真值。
  // 求值抛异常算「还没满足」继续轮询；但如果一路抛到超时，报错里必须带上最后那个异常——
  // 否则「条件没满足」和「表达式写错了」看起来一模一样。**轮询在页面里进行，不在这边。**
  async wait_for(
    { selector, urlContains, textContains, js, timeoutMs = 15000, pollMs, snapshot, tabId: wantTab } = {},
    sid,
    ctx
  ) {
    const snapMode = parseSnapshotMode(snapshot);
    const badSelectorError = () =>
      new Error(`无效的 CSS selector ${JSON.stringify(selector)}（若要等待页面出现某段文字，请改传 textContains）`);
    if (
      selector !== undefined &&
      selector !== null &&
      (typeof selector !== "string" || (selector !== "" && (!selector.trim() || /^\d/.test(selector.trim()))))
    ) {
      throw badSelectorError();
    }
    if (!selector && !urlContains && !textContains && !js) {
      throw new Error(
        "wait_for 至少要给一个条件：selector / urlContains / textContains / js。" +
          "一个都不给会立刻返回成功，等于什么都没等——那是最容易让人误以为「页面已经好了」的失败方式。"
      );
    }
    const tabId = await withTarget(sid, wantTab);
    const started = Date.now();
    const deadline = started + Number(timeoutMs);
    const poll = Math.max(10, Number(pollMs) || WAIT_POLL_MS);
    const CHUNK_MS = 3000;
    const probe = (sel, txt) => {
      const r = {};
      if (sel) {
        let el = null;
        try {
          el = document.querySelector(sel);
        } catch (e) {
          return { badSelector: String((e && e.message) || e).slice(0, 200), url: location.href };
        }
        r.selector = !!el;
        if (el) r.matchedText = String(el.innerText || el.textContent || el.value || "").trim().slice(0, 200);
      }
      if (txt) r.text = ((document.body && document.body.innerText) || "").includes(txt);
      r.url = location.href;
      return r;
    };
    const brief = (v) => {
      let s;
      try {
        s = typeof v === "string" ? JSON.stringify(v) : JSON.stringify(v);
      } catch {
        s = String(v);
      }
      if (s === undefined) s = String(v);
      return s.length > 300 ? s.slice(0, 300) + `…（共 ${s.length} 字符）` : s;
    };

    let evals = 0;
    let lastValue;
    let lastUrl = null;
    let sawValue = false;
    let lastError = null;
    let everSucceeded = false;
    let inlineOk = true;
    let selSyntaxChecked = !selector;

    const pageLoop = (budgetMs) => `(async () => {
      // __AIC_WAIT__ 是给 mock 认的记号：单元测试要把这段循环在假 DOM 上真跑一遍，
      // 否则「等到了 / 没等到 / 求值了几次」在单元层全都测不到
      const SEL = ${JSON.stringify(selector || null)};
      const TXT = ${JSON.stringify(textContains || null)};
      const URLC = ${JSON.stringify(urlContains || null)};
      const POLL = ${poll}, BUDGET = ${budgetMs}, T0 = Date.now();
      const matchUrl = (rawUrl, needle) => {
        const raw = String(rawUrl || "");
        const n = String(needle || "");
        if (!n) return true;
        if (/[?&=#]/.test(n)) return raw.includes(n);
        let base;
        try {
          const u = new URL(raw);
          base = u.origin + u.pathname;
        } catch {
          const idx = raw.search(/[?#]/);
          base = idx >= 0 ? raw.slice(0, idx) : raw;
        }
        return base.includes(n);
      };
      // 返回值要能被 returnByValue 序列化：js 返回 DOM 节点/循环引用时，
      // 整个结果不能因此炸掉——那样连「等到没等到」都报不出来
      const safe = (v) => { try { JSON.parse(JSON.stringify(v)); return v; } catch (e) { return String(v).slice(0, 300); } };
      let evals = 0, sawValue = false, everSucceeded = false, lastValue, lastError = null;
      for (;;) {
        let ok = true;
        let selEl = null;
        if (SEL) {
          try {
            selEl = document.querySelector(SEL);
          } catch (e) {
            return { badSelector: String((e && e.message) || e).slice(0, 200), url: location.href };
          }
          if (!selEl) ok = false;
        }
        if (TXT && !((document.body && document.body.innerText) || "").includes(TXT)) ok = false;
        if (URLC && !matchUrl(location.href, URLC)) ok = false;
        ${
          js
            ? `/* __AIC_WAIT_JS__ */ evals++;
        try {
          let v = (${js});
          if (v && typeof v.then === "function") v = await v;
          everSucceeded = true; sawValue = true; lastValue = v;
          if (!v) ok = false;
        } catch (e) { lastError = String((e && (e.stack || e.message)) || e).slice(0, 300); ok = false; }`
            : ""
        }
        const done = ok || Date.now() - T0 >= BUDGET;
        if (done) {
          const matchedText = ok && selEl ? String(selEl.innerText || selEl.textContent || selEl.value || "").trim().slice(0, 200) : undefined;
          return { matched: ok, url: location.href, evals, sawValue, everSucceeded, lastError,
                   ...(matchedText !== undefined ? { matchedText } : {}),
                   jsValue: lastValue === undefined ? null : safe(lastValue) };
        }
        await new Promise((r) => setTimeout(r, POLL));
      }
    })()`;

    const beat = setInterval(() => {
      wakeTab(tabId).catch(() => {});
    }, EVAL_WAKE_MS);
    try {
      while (Date.now() < deadline) {
        throwIfCancelled(ctx);
        if (inlineOk) {
          const budget = Math.max(0, Math.min(CHUNK_MS, deadline - Date.now()));
          let res = null;
          try {
            res = await cdp(tabId, "Runtime.evaluate", {
              expression: pageLoop(budget),
              returnByValue: true,
              awaitPromise: true,
            });
          } catch (e) {
            lastError = String(e?.message || e).slice(0, 300);
            await new Promise((r2) => setTimeout(r2, poll));
            continue;
          }
          if (res?.exceptionDetails) {
            const d = res.exceptionDetails;
            const text = String(d.exception?.description || d.text || "");
            if (/SyntaxError/.test(text) && js) {
              inlineOk = false;
              continue;
            }
            if (selector && /querySelector|not a valid selector/i.test(text)) {
              throw badSelectorError();
            }
            lastError = text.slice(0, 300);
            await new Promise((r2) => setTimeout(r2, poll));
            continue;
          }
          const v = res?.result?.value;
          if (!v) {
            const tabNow = await chrome.tabs.get(tabId).catch(() => null);
            lastUrl = tabNow?.url || lastUrl || "";
            await new Promise((r2) => setTimeout(r2, poll));
            continue;
          }
          if (v.badSelector) throw badSelectorError();
          evals += Number(v.evals) || 0;
          lastUrl = v.url || lastUrl || "";
          if (v.sawValue) {
            sawValue = true;
            lastValue = v.jsValue;
          }
          if (v.everSucceeded) everSucceeded = true;
          if (v.lastError) lastError = v.lastError;
          if (v.matched) {
            const fromPage = [];
            if (js) fromPage.push("jsValue");
            if (selector && v.matchedText !== undefined) fromPage.push("matchedText");
            const out = {
              matched: true,
              url: v.url || "",
              waitedMs: Date.now() - started,
              ...(js ? { jsValue: v.jsValue, evals } : {}),
              ...(selector && v.matchedText !== undefined ? { matchedText: v.matchedText } : {}),
              ...(fromPage.length ? { _fromPage: fromPage } : {}),
            };
            return snapMode ? await attachActionSnapshot(tabId, sid, snapMode, out) : out;
          }
          if (!selSyntaxChecked) {
            selSyntaxChecked = true;
            const probeBad = await inPage(
              tabId,
              (s) => {
                try {
                  document.querySelector(s);
                  return null;
                } catch (e) {
                  return String((e && e.message) || e).slice(0, 200);
                }
              },
              [selector]
            ).catch(() => null);
            if (probeBad) throw badSelectorError();
          }
          continue;
        }

        const r = await inPage(tabId, probe, [selector || null, textContains || null]).catch(() => null);
        if (!r || typeof r !== "object") {
          const tabNow = await chrome.tabs.get(tabId).catch(() => null);
          lastUrl = tabNow?.url || lastUrl || "";
          await new Promise((r2) => setTimeout(r2, poll));
          continue;
        }
        if (r.badSelector) throw badSelectorError();
        lastUrl = r.url || "";
        const okSel = selector ? r.selector : true;
        const okTxt = textContains ? r.text : true;
        const okUrl = urlContains ? matchWaitUrl(lastUrl, urlContains).matched : true;
        let okJs = true;
        if (js) {
          evals++;
          okJs = false;
          try {
            const res = await cdp(tabId, "Runtime.evaluate", {
              expression: String(js),
              returnByValue: true,
              awaitPromise: true,
            });
            if (res.exceptionDetails) {
              const d = res.exceptionDetails;
              lastError = String(d.exception?.description || d.text || "求值抛异常").slice(0, 300);
            } else {
              everSucceeded = true;
              sawValue = true;
              lastValue = res.result?.value ?? res.result?.description ?? null;
              okJs = !!lastValue;
            }
          } catch (e) {
            lastError = String(e?.message || e).slice(0, 300);
          }
        }
        if (okSel && okTxt && okUrl && okJs) {
          const fromPage = [];
          if (js) fromPage.push("jsValue");
          if (selector && r.matchedText !== undefined) fromPage.push("matchedText");
          const out = {
            matched: true,
            url: lastUrl,
            waitedMs: Date.now() - started,
            ...(js ? { jsValue: lastValue, evals } : {}),
            ...(selector && r.matchedText !== undefined ? { matchedText: r.matchedText } : {}),
            ...(fromPage.length ? { _fromPage: fromPage } : {}),
          };
          return snapMode ? await attachActionSnapshot(tabId, sid, snapMode, out) : out;
        }
        await new Promise((r2) => setTimeout(r2, poll));
      }
    } finally {
      clearInterval(beat);
    }
    let msg = `等待超时（${timeoutMs}ms）: ${JSON.stringify({ selector, urlContains, textContains, js })}`;
    if (urlContains && lastUrl) {
      msg += `\n当前 URL：${redactUrlQuery(lastUrl)}`;
      const uDiag = matchWaitUrl(lastUrl, urlContains);
      if (uDiag.inQueryOnly) {
        msg += `\n（目标串 ${JSON.stringify(urlContains)} 仅出现在当前地址 ${uDiag.inQueryOnly} 的查询参数中——多半停在登录/OAuth 回调页，尚未进入目标站）`;
      }
    }
    if (js) {
      msg += `\njs 求值了 ${evals} 次。`;
      if (sawValue) msg += `最后一次返回：${brief(lastValue)}（需要它是真值才算满足）。`;
      if (lastError) {
        msg += everSucceeded
          ? `期间也抛过异常，最后一次：${lastError}`
          : `**每一次都抛异常**，最后一次：${lastError}——先确认表达式本身写对了（元素选择器、拼写），` +
            `再确认条件是否真的会成立。`;
      }
    }
    const netErrors = (networkRing.get(tabId) || [])
      .filter((r) => r.ts >= started && matchType(r, "api") && (r.failed || r.status >= 400))
      .slice(-5)
      .map((r) => `${r.method || "GET"} ${redactUrlQuery(r.url)} → ${r.failed ? "failed:" + r.failed : r.status}`);
    if (netErrors.length) {
      msg += `\n等待期间接口异常（最近 ${netErrors.length} 条）：\n  ${netErrors.join("\n  ")}`;
    }
    const conErrors = (consoleRing.get(tabId) || [])
      .filter((c) => c.ts >= started && (c.level === "error" || c.level === "assert"))
      .slice(-3)
      .map((c) => {
        const clean = redactText(redactBody(String(c.text || ""), false).text);
        return clean.length > 120 ? clean.slice(0, 120) + "…" : clean;
      });
    if (conErrors.length) {
      msg += `\n等待期间控制台报错（最近 ${conErrors.length} 条）：\n  ${conErrors.join("\n  ")}`;
    }
    msg += activityNote(await pageActivityProbe(tabId));
    throw new Error(msg);
  },

  // 设备 / 配色 / 网络 / 地理位置仿真，**一个工具收下全部仿真需求**。三件事直接发 CDP 拿不到：
  // ① 下发完**回读校验**（`setDeviceMetricsOverride` 从不报错，对不上就明说）；
  // ② 地理位置**连权限一起给**并回读页面侧的权限状态；
  // ③ **显式 reset**：`reset:true` 是一条能单独调、语义明确的还原路，放开 / 关页 / 收尾也会自动走一遍。
  async emulate(
    { viewport, colorScheme, network, geolocation, permissions, grant, revoke, reset = false, tabId: wantTab } = {},
    sid
  ) {
    const tabId = await withTarget(sid, wantTab);
    const permReq = normalizePermRequest(permissions, grant, revoke);
    const nothingAsked =
      !viewport && colorScheme == null && network == null && !geolocation && !permReq && reset !== true;
    if (nothingAsked)
      throw new Error(
        "browser_emulate 什么都没要求，所以什么都没做。给一样：viewport {width,height} / " +
          'colorScheme "dark"|"light" / network "slow-4g" / geolocation {latitude,longitude} / ' +
          "permissions {grant:[...]}，或者 reset:true 把这一页上的仿真全部还原。"
      );

    const applied = {};
    const warnings = [];
    const cleared = reset === true ? await resetEmulation(tabId) : null;
    if (cleared?.failed?.length)
      warnings.push(`还原时这几项没做成（多半是页面正在导航或调试器刚掉线）：${cleared.failed.join("；")}`);

    if (viewport !== undefined && viewport !== null) {
      applied.viewport = await applyViewport(tabId, viewport, warnings);
    }

    if (colorScheme !== undefined && colorScheme !== null) {
      const cs = String(colorScheme).trim().toLowerCase();
      if (cs !== "dark" && cs !== "light")
        throw new Error(`colorScheme 只能是 "dark" 或 "light"，收到 ${JSON.stringify(colorScheme)}（要还原用 reset:true）`);
      await cdp(tabId, "Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: cs }] });
      emuRec(tabId).colorScheme = cs;
      applied.colorScheme = cs;
    }

    if (network !== undefined && network !== null) {
      const cond = netConditions(network);
      await cdp(tabId, "Network.emulateNetworkConditions", cond.cdp);
      const throttled = cond.cdp.offline || cond.cdp.downloadThroughput > 0 || cond.cdp.latency > 0;
      if (throttled) emuRec(tabId).network = cond.name;
      else if (emulated.has(tabId)) delete emulated.get(tabId).network;
      applied.network = {
        preset: cond.name,
        offline: cond.cdp.offline,
        latencyMs: cond.cdp.latency,
        downloadKbps: cond.cdp.downloadThroughput > 0 ? Math.round((cond.cdp.downloadThroughput * 8) / 1000) : null,
        uploadKbps: cond.cdp.uploadThroughput > 0 ? Math.round((cond.cdp.uploadThroughput * 8) / 1000) : null,
      };
    }

    if (permReq) {
      const origin = permReq.origin || (await tabOrigin(tabId));
      if (permReq.grant.length) {
        const e = await grantPermissionsFor(tabId, origin, permReq.grant).catch((err) => err);
        if (e) throw new Error(permissionFailure(e, origin, permReq.grant, applied));
      }
      for (const name of permReq.revoke) {
        const e = await setPermissionFor(tabId, origin, name, "denied").catch((err) => err);
        if (e) throw new Error(permissionFailure(e, origin, [name], applied));
      }
      applied.permissions = { origin, granted: permReq.grant, revoked: permReq.revoke };
    }

    if (geolocation !== undefined && geolocation !== null) {
      const geo = await applyGeolocation(tabId, geolocation, applied, warnings);
      applied.geolocation = geo;
    }

    return {
      tabId,
      applied,
      reset: cleared ? cleared.cleared : undefined,
      warnings: warnings.length ? warnings : undefined,
      note: Object.keys(applied).length
        ? "用完这张页记得 browser_emulate({reset:true}) 还原；放开或关掉这张页时会自动还原。"
        : undefined,
    };
  },
};

export {
  debugTools,
};
