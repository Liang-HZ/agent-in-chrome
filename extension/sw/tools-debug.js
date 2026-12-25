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
  // 截断时给顶层 server-authored 提示（绝不拼进 body/data、绝不摘录正文片段，也不进 _fromPage）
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
  // 非接口类型没主动抓，这里按需补一次。
  // 之前抓失败过也要再试：多半是抢在 loadingFinished 前面，那次失败不作数。
  // 机器忙的时候 loadingFinished 事件会晚到，一次不够——隔一小会儿再试两次。
  // 「响应体没抓到」是最影响排查的一种失败，为它多花 300ms 值得。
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
    // 优先给网络层真正收发的那份原始头：responseReceived 事件给的是被浏览器
    // 过滤过的（跨源时没 Expose 出来的头看不到，Set-Cookie 也不在里面），
    // 而「cookie 为什么没种上」「限流头到底返回了没有」只有原始头答得了。
    //
    // 先等一小会儿 ExtraInfo：它和 responseReceived 谁先到没有保证，而
    // network_wait 在后者就返回了——不等就会偶发地把过滤头当原始头交出去。
    // 放在补响应体之后：那一步本身可能已经等掉了几百毫秒，ExtraInfo 早到了。
    const rawWait = await awaitRawHeaders(r);
    out.requestHeaders = redactHeaders(r.rawReqHeaders || r.reqHeaders, revealSecrets);
    out.responseHeaders = redactHeaders(r.rawRespHeaders || r.respHeaders, revealSecrets);
    // 两侧各自报，而且**两种结果都报**：以前只在拿到原始头时才有这个字段，
    // 于是「过滤头」和「字段忘了给」在调用方看来一模一样，只能猜。
    // 措辞上刻意让「没拿到」那两句**不含「原始头」三个字**：这个字段会被
    // grep/正则判读（e2e 就是这么断的），让否定句里带上肯定词等于给自己下套。
    out.headersSource = rawWait.raw
      ? "网络层原始头（未经浏览器过滤）"
      : r.rawReqHeaders || r.rawRespHeaders
        ? `只拿到一半：请求头${r.rawReqHeaders ? "是网络层原始的" : "是浏览器过滤后的"}，` +
          `响应头${r.rawRespHeaders ? "是网络层原始的" : "是浏览器过滤后的"}`
        : "浏览器过滤后的头（网络层那一份没拿到）";
    if (!rawWait.raw) {
      // 「等不到」和「本来就没有」是两回事，混在一起说会把人引到错的方向。
      // 缺哪一侧也要点名：只缺请求侧的话，Set-Cookie 那半边其实是可信的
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
  // 体积大的请求体不随事件回来，要用原生命令现取。排查提交类问题时
  // 「我到底提交了什么」正是唯一要看的东西（as_curl 也走这一条，见 ensurePostData）
  await ensurePostData(tabId, r);
  // 体也要打码，不能只挡头。
  //
  // **先打码，再按 maxBody 截断**，顺序不能反：反过来的话，maxBody 正好切在
  // `"access_token":"eyJ…` 中间的那次，判据凑不出完整的键值对（JWT 那条也因为
  // 签名段被切掉而认不出），半截凭据照样交出去。截断标志按**打码后的长度**算——
  // 交出去的就是打码后的文本，标志说的必须是「你拿到的这段是不是完整的」：
  // 打码通常变短（长凭据换成一句话），但对 8-10 字符的短凭据掩码反而更长，
  // 按原始长度算的话，恰好卡在 maxBody 附近的那次会尾部被切而标志还写着完整。
  const bodyHits = [];
  if (r.postData) {
    const red = redactBody(r.postData, revealSecrets);
    out.requestBody = red.text.slice(0, wantMaxBody);
    bodyHits.push(...red.hits);
    // 两道截断都要算进来：maxBody 这一刀是本次调用的，postDataTruncated 那一刀
    // 在抓取时就切了（BODY_MAX），漏掉它就会说一个「完整」的谎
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
          // 严禁回写覆盖 networkRing 里的 r.body，保住 BODY_BUDGET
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
      // 被腾地方腾掉、且重取也没成功：说清是哪一种，别让人以为是工具坏了
      if (r.bodyEvicted) out.responseBodyNote = "这条的响应体先前为了给新请求腾内存被丢掉过，刚才重取也没取回来（CDP 缓冲区多半已淘汰）";
      else {
        // **调试器断过是「取不回来」最常见、也最容易被读错的原因，要点名。**
        // 响应体是在 `loadingFinished` 那一刻**主动抓下来存着**的（CDP 自己的缓冲区按 LRU
        // 淘汰，等模型来问就晚了）。那一刻调试器不在的话，这条体就永远补不回来了：
        // 重挂之后是一条新会话，Chrome 那侧的旧缓冲跟着旧会话一起没了。
        // 不说的话，调用方看到的只是一句 CDP 原文（"No data found for resource"），
        // 会以为是自己问早了，于是原地重试——而重试一百次都一样。
        // 2026-09-06 `e2e:browser` 第 10i 节现场：同一条 200/784 字节的 POST 上
        // bufferBreaks 有四个时刻，体一个字节都没抓到。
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
  // 响应体、响应头、请求体、url 是网络对端/页面那侧写的内容，和我方的 headersSourceNote /
  // blockedCookiesNote 同层——标出哪几个来自页面。一个返回体里带「系统提示：请…」的接口，
  // 读起来就像浏览器在说话。只列返回值里确实存在的那几个。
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
  /**
   * 页面里求值。
   *
   * 超时时机的取舍：这个工具本来没有自己的时限，一路挂到桥接的 60s 调用超时，
   * 报出来的是「浏览器 60000ms 未响应」——而真实成因（await 的 promise 靠 rAF 兑现、
   * 页面在后台所以永远不兑现）一个字都看不到。自己的预算比桥接短一截，
   * 才轮得到下面 evalTimeoutError 那句带分类的报错。真要等更久就显式给 timeoutMs。
   *
   * 关于「结果被截断」：这条链路（页面 → CDP → 扩展 → native messaging → MCP）
   * **一处都不截**。实测单次取回 1600 万字符（约 16MB）原样到达，中文同样，
   * 200000 条对象的数组也没问题；耗时 10KB/5ms、1MB/55ms、16MB/3.6s。
   * 所以如果调用方看到的结果短了，截断发生在**模型客户端**那一侧。
   * 为此这里总是把 `valueLength`（字符串结果的真实长度）报出来，
   * 并提供 offset/length 显式分块 —— 客户端截多少都能靠它自己拼回来。
   */
  async eval_js({ expression, awaitPromise = true, offset, length, timeoutMs, tabId: wantTab } = {}, sid) {
    if (!expression) throw new Error("需要 expression");
    const tabId = await withTarget(sid, wantTab);
    markTabDirty(tabId);
    const budget = Math.max(1000, Number(timeoutMs) > 0 ? Number(timeoutMs) : EVAL_BUDGET_MS);
    const TIMEOUT_MARK = "__aic_eval_timeout__";
    let timer = null;
    // **等待期间要持续唤醒这张页，唤一次不够。**
    //
    // withTarget 在每次调用开头唤过一次（见那里），可 Chrome 会在新页开出来 2~3 秒后
    // 再冻一次，那一下正好落在一次长求值的中间。冻住的页**一个 timer 都不跑**，
    // 于是 awaitPromise 等的那个 promise 永远不兑现——工具报「45 秒没返回，多半是
    // 它等的东西在这张页上不会发生」，把人指向一个不存在的问题。
    //
    // 2026-09-06 真机取证（用户的 Chrome，后台标签页，四组对照）：
    //   · 什么都不做：`new Promise(r=>setTimeout(()=>r('ok'),3000))` **75 秒不兑现**
    //   · 限速 fetch 同理：`e2e:browser` 第 10q 节 slow-3g 那一发 6/6 全挂在 45s 上
    //   · 求值前发一次 `Page.setWebLifecycleState:active`（即 wakeTab）：照样挂——
    //     冻结发生在**等待中途**，唤在前面没用
    //   · 等待期间每 2 秒唤一次：3855ms 正常返回；`Runtime.evaluate("0")` 当心跳也一样
    //   · 先开焦点模拟：2019ms 正常返回——但那条路会把密码管理器招进页面
    //     （见 docs/ARCHITECTURE.md），只读的求值不该付这笔账，所以用唤醒不用焦点
    // 冻结一解除，先前排队的 timer 立刻补跑，所以心跳不需要精确对齐。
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
      // 超时：分清是「在等一个不兑现的 promise」还是「同步求值都回不来」，
      // 再顺手探一眼页面此刻的可见性 / 有没有合成帧。只写「超时」等于把人指向
      // 一个不存在的问题（见 pageActivityProbe 的注释）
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
      // CDP 对「序列化不了」只回一句 Object reference chain is too long，
      // 照抄给模型它只会一脸茫然地重试同一个表达式
      if (/reference chain is too long|circular/i.test(m)) {
        throw new Error(
          `${m}\n返回值没法序列化回来：它含循环引用，或者是 window / DOM 节点 / 事件对象这类宿主对象。` +
            `请在表达式里自己转成可 JSON 化的数据再返回，例如 ` +
            `[...document.querySelectorAll('li')].map(e => e.textContent)。`
        );
      }
      throw e;
      // 定时器必须清：不清的话每次求值都留一个活到 45s 的定时器吊着 service worker
    }).finally(() => {
      clearTimeout(timer);
      clearInterval(beat); // 心跳同理：漏清就是每次求值都留一个永远跑下去的 interval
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
      // DOM 节点、NodeList 的每一项、Map/Set……returnByValue 之后一律变成 {}，
      // 而且不报错。不点破的话模型只看到一个空对象，完全不知道发生了什么
      out.hint =
        "返回值序列化后是空对象 {}。DOM 节点、NodeList 项、Map/Set、函数这类宿主对象都会变成 {}。" +
        "改成返回可 JSON 化的数据，例如 el.textContent、[...nodes].map(n => n.id)。";
    }
    // 结果是空的时候，把**这一页现在是什么地址**一并报出来。
    //
    // 病灶：导航之后 tabId 不变，读的却已经是新页了。这时 `document.querySelector('#x')`
    // 返回 null、innerText 返回 ""、map 出来是 "[]"——和「这一页上真的没有这个东西」
    // 长得一模一样，看的人只会去改选择器，而真正的问题是**读错了页**。
    // 只在空结果这一支上加，不给每次求值都塞一个字段（这是热路径）。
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
        // 一句话，不多写：这是热路径，空结果本身也可能完全正常
        out.emptyHint = "结果是空的——先确认 url 就是你要读的那一页（导航后 tabId 不变，读的可能已经是新页了）。";
      }
    }
    // value 是页面里求值出来的结果，整个由页面控制，和我方的 hint 同层——标出来。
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

    // 白名单式 URL 闸（assertNavigable）本来只挂在 new_tab / navigate 两个工具上，
    // 可 cdp_raw 是原始直通：`Page.navigate({url:"file:///…"})` 一步就落到 file: 页面，
    // 再一次 read_page 就是任意本机文件读取（调试器跨导航存活、Runtime.evaluate 在
    // file: 页上照常求值，见 assertNavigable 头注释那条完整攻击链）。所以凡是会**导致
    // 导航**的 CDP 命令，其 url 必须同样过这道闸；会**改下载落点**（任意路径落盘）
    // 或**直接读本机文件**的命令，直接拒。
    //
    // 判据不是「method 名危不危险」，是**这条命令碰不碰本机文件系统**：固定面工具
    // 上挂着的闸（assertNavigable、SENSITIVE_PATTERNS）都是按工具名挂的，逃生舱绕过
    // 工具名就等于绕过全部闸门。拿不准的宁可拒——逃生舱的价值是覆盖固定面够不到的
    // 只读场景，不是绕开闸门。
    const p = params || {};
    if (method === "Page.navigate") {
      // 抛出即中断，file:/data:/blob: 等在此被挡；http/https/about:blank 原样放行
      assertNavigable(p.url);
    } else if (method === "Page.setDownloadBehavior" || method === "Browser.setDownloadBehavior") {
      throw new Error(
        `不放行 ${method}：它能把浏览器下载重定向到任意本机路径（downloadPath），` +
          `等于绕开所有闸门往磁盘任意位置落盘。要取某个资源的内容，用 browser_request_detail ` +
          `读那条请求的响应体，或 browser_eval 里 fetch 到 blob 再把文本/ dataURL 带回来——` +
          `多数「要下载的东西」本来就是一次可读的请求。`
      );
    } else if (method === "DOM.setFileInputFiles") {
      // 和 setDownloadBehavior 完全同构，方向相反：那个是任意路径**写**，这个是任意
      // 路径**读**。files 里的路径由浏览器进程自己读盘，页面拿到的是文件全部内容，
      // 提交出去就是外泄。而「别把 ~/.ssh/id_rsa 交给网页」这道闸（SENSITIVE_PATTERNS
      // + confirmSensitive）只挂在 upload_file 这一个**工具名**上、且只在 Node 那一侧
      // ——走 cdp_raw 三步（DOM.getDocument → DOM.querySelector → 本命令）就能把整套
      // 绕干净，而「请上传你的身份验证文件以继续」这种诱导页面是现成的。
      throw new Error(
        `不放行 ${method}：它让浏览器进程直接读本机文件并交给当前网页，` +
          `而敏感路径拦截（~/.ssh、.env、钥匙串等）只挂在 browser_upload_file 上，` +
          `从这里走等于把它整个绕过。要上传文件就用 browser_upload_file——` +
          `那条路会先在本机核实文件存不存在、是不是敏感路径，该拦的拦、该让用户点头的点头。`
      );
    }
    // Page.navigateToHistoryEntry 不带 url、只能回到**已经访问过（因而已被本闸放行过）**
    // 的历史项，pushState 又受同源限制进不了 file:，故无从注入未审过的地址，放行。
    // Page.addScriptToEvaluateOnNewDocument 不导航，是另一类问题（跨导航持久注入脚本），
    // 不归这道 URL 闸管；它的能力上界不超过 eval_js（本就允许任意求值），故此处不拦，
    // 若要收口应作为独立的「持久注入」策略另行处理。

    const tabId = await withTarget(sid, wantTab);

    // 不开焦点模拟，Input.* 打在后台标签页上有两种表现，同一个根因（Blink 认为这个
    // 文档没有焦点、不活跃）：
    //   · **节流到秒级**——2026-09-03 在 CLI headless 模式实测：16 个鼠标事件跑了 70 秒
    //     （每个约 4.7s），开了焦点模拟之后同一串 250ms；同日在本仓库测试页上量的
    //     三个事件是 5014ms → 27ms。事件最终照样送达，所以从返回值上一点都看不出来，
    //     只表现为「这个工具怎么这么慢」——e2e 那一节的红线因此挂在耗时上，不在计数器上。
    //   · **整个丢掉**——桌面模式下窗口被别的窗口遮住时（见 CONTRIBUTING 里那张表）：
    //     CDP 回 ok，页面什么也收不到。
    // 固定面工具早就靠 ensureInteractive 先开焦点模拟绕过这条，set_value 在 2026-09-02
    // 补上了固定面最后一个缺口，cdp_raw 是仅剩的那条漏网输入路——而「直发
    // Input.dispatchMouseEvent 拖滑块 / 做拖拽」正是这个逃生舱最常见的用法，
    // 产品承诺又是全程后台不抢前台，于是它要么慢到不可用，要么无声失败。
    //
    // 闸挂在这里而不挂进 cdpSession：内部调用方（click / hover / type / set_value）
    // 各自已经在自己的路径上开过，挂到公共下发函数上只是给每条命令多一次判断；
    // 而这里是**策略层**——上面那一串按 method 分策略的判断本来就都在这一段。
    //
    // insertText 不需要焦点，仍然一并开：为一个例外多一条分支，换来的是把
    // 「哪些 Input.* 需要焦点」这份知识散在两个地方，不划算。
    if (method.startsWith("Input.")) await ensureInteractive(tabId);

    let res;
    try {
      res = await cdp(tabId, method, params || {});
    } catch (e) {
      // chrome.debugger 挂的是**标签页** target，浏览器级的域（Browser.*、
      // Target.* 的一部分、下载行为设置）根本不在这条连接的能力范围内。
      // CDP 原样回的 "Cannot not access browser-level commands" 既有错别字、
      // 又不说下一步——模型多半会换个写法再试一次，然后再失败一次。
      if (isBrowserLevelRefusal(e)) {
        throw new Error(
          `${method} 是浏览器级命令，chrome.debugger 挂的是标签页 target，这条路走不通（换写法也一样）。` +
            "下载文件请改用页面内的办法：browser_eval 里 fetch 到 blob 再取 dataURL/文本带回来，" +
            "或者 browser_request_detail 直接读那个请求的响应体——多数「要下载的东西」本来就是一次可读的请求。"
        );
      }
      throw e;
    }

    // 从逃生舱直发这条命令时把账本同步过来，raw 路和固定面才是同一本账。不同步的话：
    // raw 把焦点模拟关掉之后 focusEmulated 里还留着这个 tab，ensureInteractive 见 has
    // 就早退，这张页从此在后台再也收不到输入，而且**不会自愈**（同截图准备阶段抛错
    // 那段注释里记的后果）。
    // 和截图的稳定化不打架：那条路走的是 cdp() 直发、自己成对开关，**故意不动账本**——
    // 它要在 cdpFinishScreenshot 里把状态原样还回去，动了账本反而会让还原判据失真。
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
    // entries 的每条文本是页面 console.* 打进来的，整个由网页控制——标出来。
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
    // 网络没在录的话下面这一整套过滤全是在筛一份空表，而空表和「真的没有请求」
    // 长得一模一样（病灶见 netEnabled 上面那段）。本工具是只读的、不主动 attach，
    // 但**开域是幂等的**，先补一发再说：补上了这一趟就照常，补不上就如实说。
    if (attached.has(tabId) && !netEnabled.has(tabId)) await enableNetwork(tabId).catch(() => {});
    const captureOff = attached.has(tabId) && !netEnabled.has(tabId);
    const all = networkRing.get(tabId) || [];
    const total = all.length;
    const mark = netMark.get(tabId) || 0;
    // 水位之前的默认不列。includeSeen 是逃生舱：水位推过头了还能把全部要回来
    let arr = includeSeen ? all : all.filter((r) => (r.seq || 0) > mark);
    const hiddenByMark = total - arr.length;
    // 别的扩展的内容脚本取自己的资源，也走这个标签页的网络栈，于是照样进 DevTools
    // 的 Network 表、也照样进这里。真机上这不是「几条噪音」：2026-08-31 在用户那个
    // 装了三个扩展的 Chrome 上开 example.com（整页只有一个 HTML 文档、零子资源），
    // **5 条里 4 条是 chrome-extension://**，其中一条 3.5MB 的 content_main.js。
    // 页面自己的请求被淹掉，而模型要看的从来是页面的那些。
    //
    // 只在**列出来的时候**滤，不在记录的时候滤：记下来几乎不花钱，而「这个扩展往
    // 页面里塞了什么」偶尔真的是要查的东西——把它从环形缓冲里抹掉就再也查不回来了。
    // includeExtensions:true 是那条逃生舱。
    const extHidden = includeExtensions ? 0 : arr.filter((r) => isExtensionUrl(r.url)).length;
    if (!includeExtensions) arr = arr.filter((r) => !isExtensionUrl(r.url));
    if (filter) arr = arr.filter((r) => (r.url || "").includes(filter));
    if (type) arr = arr.filter((r) => matchType(r, type));
    if (onlyFailed) arr = arr.filter((r) => r.failed || (r.status && r.status >= 400));
    // 「哪个接口返回里含这个值」是排查里最常问的一句，而它以前只能靠把响应体一条条
    // 拉进上下文再肉眼找。Network.searchInResponseBody 让 Chrome 在**自己的缓冲区里**
    // 搜，只把命中的那几行带回来——上下文成本从「整个响应体 × N 条」降到几行。
    let searched = 0;
    let searchHits = null;
    let searchFailed = 0; // 这一批里有几条根本搜不了（多半是调试器不在）
    let searchErr = "";
    if (bodyContains) {
      const q = String(bodyContains);
      // 搜的是**Chrome 自己的响应缓冲**，那是调试器会话上的东西。本工具头部只
      // requireTarget、不 attach（它是只读工具），于是调试器不在时每一条
      // searchInResponseBody 都报错、被下面的 catch 吞成 null，最后原样报一句
      // 「没有一条含 X」——把「搜不了」说成「内容里没有」，方向完全指反了。
      // attach 是幂等的，先补上；补不上或整批都失败就如实说。2026-09-02
      // 用户手动接管中的页不碰：重挂调试器会把黄条和光晕摆回他的现场
      if (!attached.has(tabId) && !humanHold.has(tabId)) await attach(tabId).catch(() => {});
      const pool = arr.slice(-Math.max(Number(limit), 30));
      searchHits = new Map();
      const found = await Promise.all(
        pool.map(async (r) => {
          try {
            const res = await cdp(tabId, "Network.searchInResponseBody", { requestId: r.id, query: q });
            const m = res?.result || [];
            // matchedLines 是**响应体的原文片段**，和 request_detail 的 responseBody
            // 同一等级的出口，照样得打码。以前这一条是敞着的：搜一个 token 前缀，
            // 命中行连着整个 `{"access_token":"eyJ…"}` 一起端回来（实测复现过）。
            // 这个工具没有 revealSecrets 参数——要原文去 request_detail 那边传。
            // **先打码再截断**，顺序不能反：先切 200 字的话，正好被切在值中间的那条
            // 就凑不出完整的 `"key":"value"`，判据认不出来，于是半截凭据照样出去
            // （实测：切完再打码，refresh_token 的前 13 个字符仍在返回值里）。
            return m.length
              ? [r.id, m.slice(0, 3).map((x) => redactBody(String(x.lineContent || "")).text.slice(0, 200))]
              : null;
          } catch (e) {
            // 响应体已被缓冲淘汰、这类请求没有 body、或者调试器根本不在——
            // 第三种不能和前两种混为一谈，记一笔，下面据此换一句话说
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
    // 水位在**返回值算完之后**才推：这一批照常给出去，下一次才不再重复
    if (clear) netMark.set(tabId, all.length ? all[all.length - 1].seq || 0 : S.netSeq);
    const breaks = ringBreaks.get(tabId) || [];
    return {
      // requests 里的 url、matchedLines（响应体片段）是网页那侧的内容——标出来。
      _fromPage: ["requests"],
      requests: rows,
      shown: rows.length,
      matched: arr.length,
      totalCaptured: total,
      // 缓冲经历过 detach 的时刻要如实报：空结果可能是「断点之后确实没请求」，
      // 也可能是断点期间的事件根本没被记到——让模型分得清这两种
      ...(breaks.length
        ? { bufferBreaks: breaks, breakNote: "调试器在这些时刻断开过，断开期间的请求没有被记录。" }
        : {}),
      // 空列表冒充「没有请求」是这个工具最坏的失败方式，所以「压根没在录」要顶格说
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
      // 滤掉了多少条必须报出来。默默少给几条正是这个项目最忌讳的那类事：
      // 「这个请求怎么没记下来」和「它被默认藏了」，模型分不清就会去查错方向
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
                    // **一条都没搜成**：这不是「没有」，是「搜不了」。以前这两种说同一句话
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
    // 只认布尔 true（见 redactHeaders 头注释）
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
        // connections[].url 是页面发起连接时给的地址，和下面那句 note 同层——
        // 同一个工具的 frames 分支标了，这条列表分支漏着就是两处口径不一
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
    // 心跳 ping/pong(9/10) 和关闭帧(8) 默认滤掉，它们会淹没业务消息
    if (!includeControl) frames = frames.filter((f) => f.opcode === 1 || f.opcode === 2);
    if (dir) frames = frames.filter((f) => f.dir === dir);
    if (filter) frames = frames.filter((f) => (f.data || "").includes(filter));
    // 帧体和请求体是同一类出口：Socket.IO / GraphQL-WS 的鉴权帧就长
    // `{"type":"connection_init","payload":{"token":"eyJ…"}}` 这样，不打码的话
    // JWT 整帧进模型上下文。默认打码、确需原文显式 revealSecrets——工具本身在
    // 完全档（tool-tiers.mjs）。**档位闸整个在 server 那一侧**（visibleNames +
    // revealDenied 的两道参数级提档），扩展这一层零把关——绕过 MCP 的裸 socket 客户端不受
    // 档位约束。那是有意的，理由见 docs/ARCHITECTURE.md（档位是产品面的裁剪，不是对握着令牌的
    // 客户端的授权边界）：真正的凭据边界是 cookieLoanGate，它在扩展里、失败关闭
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
      // 每帧的 data 是 WebSocket 对端发来的 payload，整个由页面/服务端控制——标出来。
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
    // 只认布尔 true（见 redactHeaders 头注释），入口归一一次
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
  /**
   * 等一个匹配的请求跑完。
   * 「点这个按钮，看它调了什么接口」这类任务离了它就只能靠 sleep 猜。
   *
   * **先回看，再等待。** 以前只认「调用之后新发生的」请求，而模型是单线程的：
   * 它没法一边点一边等，只能先 browser_click 再 network_wait。等它调到这里时，
   * 那个请求早就跑完并且已经躺在 networkRing 里了，于是被当成「旧的」跳过，
   * 一路空等到超时。真实 trace 里这个工具的成功率是 0/8——不是偶发，是必然。
   *
   * 所以默认先在最近 lookbackMs 内已经完成的请求里找；找不到再进等待循环。
   * lookbackMs:0 可退回旧语义（只认调用之后的），用于「同一个接口会被反复调用、
   * 必须区分是不是这一次触发的」那种场景。
   *
   * 窗口为什么是 30 秒而不是 5 秒：真实的间隔是「点击工具返回 → 模型推理一轮 →
   * 发出 network_wait」，光模型那一轮就常常是好几秒；点击本身还要滚动、等停稳、
   * 验命中。5 秒的窗口在我们自己的真浏览器用例里就漏过一次（点击 + 一轮往返
   * 超过了 5s），那正是这个参数要消灭的失败。
   * 窗口开大的代价是可能命中同一个接口更早的那一次——而返回值里 ageMs 一直带着，
   * 判断得出来；漏掉则是必然的超时，两害相权很清楚。
   */
  async network_wait(
    { urlContains, method, type = "api", timeoutMs = 15000, pollMs = 150, lookbackMs = 30000, tabId: wantTab } = {},
    sid,
    ctx
  ) {
    const tabId = await requireTarget(sid, wantTab);
    const started = Date.now();
    const back = Math.max(0, Number(lookbackMs) || 0);
    // 记的是「调用这一刻**已经跑完**的请求」，不是「已经存在的请求」。
    //
    // 这一字之差是个必然踩中的坑：click 返回之后请求已经发出（requestWillBeSent 到了）
    // 但响应还没回来，此时 network_wait 开工——
    //   · 回看那一趟不认它（还没完成，hit() 判 false）
    //   · 等待那一趟也不认它（id 已在快照里，被当成「旧的」跳过）
    // 于是这条请求**永远**匹配不上，一路空等到超时。真浏览器用例里连着两次
    // 撞上，还都被误读成「回看窗口太小」——把窗口从 5s 调到 30s 一点用都没有，
    // 因为问题从来不在窗口大小。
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
        // ageMs 一直给：回看窗口开得大，唯一的代价就是可能命中同一个接口更早的
        // 那一次，而调用方要判断这件事就只能靠「这条是多久以前的」
        ageMs: Date.now() - r.ts,
        ...(fromLookback ? { matchedBeforeCall: true } : {}),
        requestId: r.id,
        method: r.method,
        // url 是页面自己发起这条请求时给的地址，和下面那句 note 同层混排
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
      // 从后往前：同一个接口被连着调了几次时，要的是最近那一次
      for (let i = arr.length - 1; i >= 0; i--) {
        const r = arr[i];
        if (!r.ts || r.ts < floor) break;
        if (hit(r)) return await answer(r, true);
      }
    }

    const deadline = started + Number(timeoutMs);
    while (Date.now() < deadline) {
      // 同 wait_for：客户端撤了就停。这里的轮询间隔是 pollMs（默认 150ms），
      // 所以取消到停止之间最多隔一次轮询
      throwIfCancelled(ctx);
      const arr = networkRing.get(tabId) || [];
      for (const r of arr) {
        // 只跳过「调用时就已经跑完」的；调用时还在飞的那些留着，它们跑完了才是答案
        if (seenDone.has(r.id)) continue;
        if (hit(r)) return await answer(r, false);
      }
      await new Promise((res) => setTimeout(res, Number(pollMs)));
    }

    // 超时了也要说清「差在哪一关」：光说没匹配上，模型只会原样再等一次。
    // 最常见的是 type 过滤太窄（默认只认 api 类），URL 其实早就出现过
    const arr = networkRing.get(tabId) || [];
    const urlOnly = urlContains ? arr.filter((r) => (r.url || "").includes(urlContains)) : [];
    // 只有「URL 对上了、却栽在 type 这一关」才该怪 type。URL 匹配的请求本来就通过了
    // type 却还是没等到，那是别的原因（多半是它发生在调用之前），别把人往改 type 上引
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
    // 「压根没在录」要盖过上面所有解释：它们都在教人怎么改过滤条件，而这一格下的
    // 空表跟过滤条件毫无关系——照那些提示改一百遍也等不到（病灶见 netEnabled 上面那段）。
    // 放在最后判是因为**要先补开一发再下结论**：补上了就只是这一次没赶上，下次就好了。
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
  /**
   * 导出成 curl，方便你在终端里重放、改参数、给后端同事看。
   *
   * **头用的是网络层原始头那一份**（`request_detail` 同源）。这条以前是 bug：
   * 拿 `requestWillBeSent` 的过滤头拼命令，而**真正发出去的 Cookie 不在那份里**，
   * 于是导出的命令少一个 Cookie 头、看上去却完好无损，重放必然 401 / 跳登录。
   * 更糟的是当时唯一那句说明把账算在打码上（"传 revealSecrets:true"），
   * 而 revealSecrets 对一个压根不存在的头无能为力——读的人被指向了错的方向。
   * 2026-07-30 真浏览器实测过这个现场：detail 侧 15 个头带 Cookie，
   * 导出的 curl 只有 6 个、无 Cookie、`redactedHeaders: 0`、一句提示都没有。
   */
  async as_curl({ requestId, revealSecrets = false, tabId: wantTab } = {}, sid) {
    // 只认布尔 true（见 redactHeaders 头注释）。在入口归一一次，下面所有分支
    // ——包括那几句「已打码，传 revealSecrets:true」的提示——就都是同一条判据
    revealSecrets = revealSecrets === true;
    const tabId = await requireTarget(sid, wantTab);
    const r = findReq(tabId, String(requestId));
    if (!r) throw new Error(`没有 requestId=${requestId} 的记录`);
    // 只等请求侧：一条 curl 命令用不上响应头，跟着等响应侧只会白等满上限
    const rawWait = await awaitRawHeaders(r, { side: "req" });
    const reqHeaders = r.rawReqHeaders || r.reqHeaders || {};
    const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
    const parts = [`curl -X ${r.method || "GET"} ${q(r.url)}`];
    let redacted = 0;
    for (const [k, v] of Object.entries(reqHeaders)) {
      // HTTP/2 的伪头（:authority/:method/:path/:scheme）不是真的头。
      // 2026-07-30 直连 CDP 实测：h2 站点的 ExtraInfo 里这四个一定在
      // （**localhost 的测试站是 HTTP/1.1，一个都不带**——只照着它测测不出这条）。
      // 剔掉不是因为命令会跑不通——实测 curl 8.6 会**默默忽略** `-H ':...'`
      // （HTTP/1.1 下压根不发，h2 下用它自己生成的那份，我们给的值不起作用）。
      // 正因为它默默失效才要剔：留在命令里就是四行看着能改、改了却没用的东西，
      // 而这条命令的用处恰恰是给人改参数、贴给后端看
      if (k.startsWith(":")) continue;
      // 这几个由 curl/HTTP 层自己管，带上反而出错。换成原始头之后这道过滤更要紧了：
      // 过滤头里本来就没有 Host / Connection / Accept-Encoding，原始头里它们都在
      if (/^(host|content-length|connection|accept-encoding)$/i.test(k)) continue;
      if (!revealSecrets && SECRET_HEADER.test(k)) {
        redacted++;
        parts.push(`  -H ${q(`${k}: <REDACTED>`)}`);
      } else {
        parts.push(`  -H ${q(`${k}: ${v}`)}`);
      }
    }
    // 请求体同样要现取：大 body 不随事件回来，少了它导出的是**另一个请求**
    await ensurePostData(tabId, r);
    // 体和头一个待遇。OAuth 回调那条 POST 的凭据全在 body 里（code、client_secret），
    // 只打码请求头等于把最要紧的那半原样交出去——而这条命令是给人贴给后端看的。
    const curlBody = r.postData ? redactBody(r.postData, revealSecrets) : { text: null, hits: [] };
    if (curlBody.text != null) parts.push(`  --data-raw ${q(curlBody.text)}`);

    const out = { curl: parts.join(" \\\n"), redactedHeaders: redacted };
    if (curlBody.hits.length) out.redactedBodyFields = [...new Set(curlBody.hits)];
    // 用的是哪一份头，一律说明——两种结果都说。措辞上让「没拿到」那句不含
    // 「原始头」三个字，免得正则判读时否定句也算命中（同 request_detail）
    out.headersSource = rawWait.raw
      ? "网络层原始头（未经浏览器过滤，含真正发出去的 Cookie）"
      : "浏览器过滤后的头（网络层那一份没拿到）";
    if (!rawWait.raw) {
      // 这才是这条命令跑不通的真正原因，必须盖过下面那句打码提示：
      // 缺的头压根不在手上，revealSecrets 给不出它来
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
      // body 没取到就别默默导出一条无 body 的命令：那是另一个请求，且从命令上看不出来
      out.bodyNote = `这条请求有请求体，但取不回来（${r.postDataErr || "原因未知"}，多半已被 CDP 缓冲淘汰），` +
        "所以命令里没有 --data-raw——照这条跑等于发一个空 body 的同名请求。";
    } else if (r.postDataTruncated) {
      out.bodyNote = `请求体超过 ${BODY_MAX} 字符，--data-raw 里是被截断的那一段——照这条跑发出去的不是原请求。`;
    }
    // curl 命令里内插着页面的 URL、请求头和请求体原文，而它和上面这几句 note /
    // headersSourceNote（我方写给调用方的话）同层混排。request_detail 把同类字段
    // 标了，as_curl 一直漏着——同一份数据换个包装就不标，正是要避免的口径不一
    out._fromPage = ["curl"];
    return out;
  },

  // 预设「下一个弹窗怎么处理」的一次性策略（accept / promptText）。CDP 的 javascriptDialogOpening
  // 一到就必须处理，弹窗活不到这个工具被调用的那一刻——所以这里是事前登记，不是「处理当前弹窗」。
  /**
   * 预设「下一个弹窗怎么处理」的一次性策略。
   *
   * 为什么不是「处理当前弹窗」：CDP 的 javascriptDialogOpening 一到就必须处理
   * （不处理页面停住、一切命令超时），弹窗从来活不到这个工具被调用的那一刻——
   * 旧实现直接发 Page.handleJavaScriptDialog，于是永远只能报 "No dialog is showing"，
   * 真实 trace 里它的调用次数是 0。事前登记（Playwright 的 page.on('dialog') 形状）
   * 才是 CDP 下唯一可行的语义。
   */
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
  /**
   * 轮询等待条件成立。
   *
   * selector / urlContains / textContains 三条覆盖不了「元素文字长度 > 500」
   * 「按钮从 See more 变成 See less」「class 从 x 变成 y」这类条件，
   * 那时只能 sleep 再 eval 检查——短了赶不上渲染，长了纯浪费。
   * 所以有 `js`：给一段表达式，轮询到它返回真值为止。
   *
   * 两条刻意的取舍：
   *   · 求值抛异常算「还没满足」继续轮询。等待条件几乎必然要写
   *     `document.querySelector('x').textContent.length > 500`，元素还没出现时
   *     必然抛 TypeError；一抛就失败的话这个参数根本没法用。
   *   · 但如果**每次都抛**、一路抛到超时，报错里必须带上最后那个异常——
   *     否则「条件没满足」和「表达式写错了」看起来一模一样。
   * 超时报错还会带上最后一次求值的实际返回值，一眼看得出差多少。
   *
   * **轮询在页面里进行，不在这边。** 以前每一轮都是一到两次进程往返（一次
   * chrome.scripting 注入查 selector/文本，一次 Runtime.evaluate 求 js），所以
   * pollMs 不敢调小——250ms 意味着条件早就成立了，平均还要再等 125ms 才被发现。
   * 现在整个循环下沉到页面里：一次调用连着问，间隔压到 50ms，条件一成立立刻返回。
   * 一次 15 秒的等待从 60~120 次往返变成个位数。
   *
   * 外面仍留一层循环，原因只有一个：**页面导航会把执行上下文连同那个 promise 一起
   * 销毁**——而 urlContains 等的恰恰就是导航。掉了就重来，直到总超时。
   */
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
    // 页面内轮询，一次不花进程往返，所以默认可以给得很密。调用方显式传了就听它的
    // （有人会为很贵的 js 表达式故意调稀）
    const poll = Math.max(10, Number(pollMs) || WAIT_POLL_MS);
    // 单次注入的自有预算。不让它一口气跑满整个 timeout，是为了页面卡死/上下文异常时
    // 还能定期回到这边来判断超时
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
    /** 结果预览：大字符串直接塞进报错会把上下文撑爆 */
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
    // js 内联进页面里那段循环时，如果它不是个表达式（文档写的是「表达式」，但真有人
    // 写成多条语句），整段会编译不过。那时退回老的「每轮一次 Runtime.evaluate」——
    // 慢，但语义和以前一模一样，不能因为提速就把能用的用法弄坏。
    // 没给 js 就不存在这个风险，快路一直成立
    let inlineOk = true;
    let selSyntaxChecked = !selector;

    /**
     * 页面里跑的那一段：自己循环、自己计时、条件一成立立刻返回。
     *
     * js 是**内联**进来的，不是 eval(js)——eval 要受页面 CSP 管（很多站点不给
     * unsafe-eval），而这段代码是调试器编译的，天生不受 CSP 约束。
     */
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

    // 和 eval_js 同一格病灶：整段等待里页面随时会被 Chrome 冻住，而**冻住的页
    // 一个 timer 都不跑**——上面那段 pageLoop 的 `setTimeout(POLL)` 于是永不回来，
    // 这一趟 Runtime.evaluate（awaitPromise:true）就一路挂到总超时。取证与取舍
    // 见 EVAL_WAKE_MS 上面那段。心跳只在真的等着时跑，条件当场成立的快路一次都不发。
    const beat = setInterval(() => {
      wakeTab(tabId).catch(() => {});
    }, EVAL_WAKE_MS);
    try {
      while (Date.now() < deadline) {
        // 客户端撤了这次调用就当场停：不查这一下，Ctrl-C 之后这个循环还会照着
        // timeoutMs 跑满（默认 15s，调用方给 5 分钟就是 5 分钟），页面上一直在轮询求值。
        // 检查点放在**每段预算之间**，所以最坏延迟是一段 CHUNK_MS（3s），不是整个 timeout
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
            // 上下文被销毁 = 页面导航了。这不是错误，正是 urlContains 在等的那件事——
            // 歇一下重来，让新页面自己回答
            lastError = String(e?.message || e).slice(0, 300);
            await new Promise((r2) => setTimeout(r2, poll));
            continue;
          }
          if (res?.exceptionDetails) {
            const d = res.exceptionDetails;
            const text = String(d.exception?.description || d.text || "");
            // 编译不过（多半是 js 不是个表达式）→ 这条快路对这次调用不成立，退回老路。
            // 只有 SyntaxError 才退：运行期异常是「条件还没满足」的常态，不该换路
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
              // jsValue 是页面表达式的求值结果，语义和 eval_js 的 value 一模一样
              // （那边标了），而它和我们写的 matched / waitedMs 同层混排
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
          continue; // 这一段预算用完了，还没到总超时就再来一段
        }

        // ---- 退路：老的「每轮一到两次进程往返」。只在 js 内联编译不过时走到 ----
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
            // 走 CDP 而不是 inPage：和 browser_eval 落在同一个（主）世界，
            // 表达式里引用页面自己的全局变量才拿得到。ISOLATED world 里看不见它们。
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
      clearInterval(beat); // 漏清就是每次 wait_for 都留一个永远跑下去的 interval
    }
    let msg = `等待超时（${timeoutMs}ms）: ${JSON.stringify({ selector, urlContains, textContains, js })}`;
    // urlContains 等不到时，「现在到底在哪个地址」是唯一能分清
    // 「跳转还没发生」和「跳到了别的地方」的信息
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
    // 第三类根因：页面在后台，渲染驱动的东西压根不跑（懒加载的图/列表永远不出现、
    // 靠 IntersectionObserver 才加载的内容等不到）。前两类（表达式每次都抛、
    // 条件一直为假）上面已经分好了，这一类不点出来就只能靠人猜
    msg += activityNote(await pageActivityProbe(tabId));
    throw new Error(msg);
  },


  // 设备 / 配色 / 网络 / 地理位置仿真，**一个工具收下全部仿真需求**。三件事直接发 CDP 拿不到：
  // ① 下发完**回读校验**（`setDeviceMetricsOverride` 从不报错，对不上就明说）；
  // ② 地理位置**连权限一起给**并回读页面侧的权限状态；
  // ③ **显式 reset**：`reset:true` 是一条能单独调、语义明确的还原路，放开 / 关页 / 收尾也会自动走一遍。
  /**
   * 设备 / 配色 / 网络 / 地理位置仿真。**一个工具收下全部仿真需求。**
   *
   * 为什么不是五个工具：这五样东西在真实任务里几乎总是一起用（「按手机视口 + 暗色
   * 看这一页」「限速到 Slow 4G 看骨架屏」），拆成五个只是把同一件事的描述预算乘以五，
   * 每一份都要重复解释 tabId 和还原语义。
   *
   * 三条是这个工具存在的理由（直接发 CDP 都拿不到）：
   *
   *   ① **回读校验**。`Emulation.setDeviceMetricsOverride` 从不报错——给它
   *      `{width:390, mobile:true}`，页面上没有 `<meta name="viewport">` 时 Chrome
   *      照样按 980 CSS 像素布局，`innerWidth` 是 980 不是 390。CDP 回 `{}`，
   *      看起来完全成功，而后面所有按 390 算出来的坐标和断点结论全是错的。
   *      所以下发完必回读 innerWidth/innerHeight/devicePixelRatio，对不上就明说。
   *   ② **地理位置连权限一起给**。只发 `setGeolocationOverride` 时，profile 里
   *      没授权的站点上 `getCurrentPosition` 直接走失败回调——坐标是假的、权限是真的。
   *      这里顺手授予该 origin 的定位权限，并**回读页面侧的权限状态**确认。
   *   ③ **显式 reset**。传空串、省参数当还原是记不住的（对手就这么设计，被批评过），
   *      而借来的用户标签页上留下一个 390px 的视口是实打实的破坏。`reset:true`
   *      是一条能单独调、语义明确的路；放开 / 关页 / 收尾也会自动走一遍（见 detach）。
   */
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
    // reset 先做：同一次调用里既还原又重设时，语义是「回到干净状态再按新的来」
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
      else if (emulated.has(tabId)) delete emulated.get(tabId).network; // "online" 就是把限速摘掉
      applied.network = {
        preset: cond.name,
        offline: cond.cdp.offline,
        latencyMs: cond.cdp.latency,
        downloadKbps: cond.cdp.downloadThroughput > 0 ? Math.round((cond.cdp.downloadThroughput * 8) / 1000) : null,
        uploadKbps: cond.cdp.uploadThroughput > 0 ? Math.round((cond.cdp.uploadThroughput * 8) / 1000) : null,
      };
    }

    // 权限相关的两项放最后：它们是唯一会因为模式而做不到的事，报错时要能把
    // 「这一次已经生效的东西」一起说清楚（见 appliedNote），不然调用方只看到一句失败，
    // 会以为整条调用什么都没发生，转头把视口再设一遍。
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
      // 还原是这个工具最容易被忘掉的一半，而忘掉的代价落在用户身上
      note: Object.keys(applied).length
        ? "用完这张页记得 browser_emulate({reset:true}) 还原；放开或关掉这张页时会自动还原。"
        : undefined,
    };
  },
};

export {
  debugTools,
};
