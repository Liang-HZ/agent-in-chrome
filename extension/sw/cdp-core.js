// CDP 会话通道、调试器附着与三级自愈、分级页面注入、输入门与光标生命周期

import { DEBUGGER_DETACH_MS, FOREIGN_EXT_FRAME, HIT_BINDING, S, SW_HOOKS, attached, bodyBytes, capped, consoleRing, deadline, dialogPolicy, dialogSeen, emulated, ensureRestored, focusEmulated, hitReports, humanHold, inflightNet, lastNav, lastNetDoneAt, lastSameDocNav, lastSnapSig, nap, netActionSeq, netEnableWhy, netEnabled, netEnabling, netMark, networkRing, ourTabs, pendingDialogs, prefGet, ringBreaks, sessions, tabDirty, tabOwner, tabsOf, tryDebuggerAttach, waitForLoad, wsRing } from "./state.js";
import { grabForeignOverlay, listForeignExtFrames, pageAgent, putBackForeignOverlays } from "./injected-page.js";
import { cursorAgent } from "./injected-cursor.js";

// ------------------------------------------------------------------ CDP 基础

// 「Detached while handling command」在两种情况下都会出现：MV3 的 service worker 被回收
// 带走了调试器连接，以及别的扩展刚往这一页里塞了一个 chrome-extension:// 帧。
// 输入类的动作**不许自动重放**，所以这里只把话说清：这一下确实没做成、重试是对的，
// 而且下一次调用会先走恢复。
function explainDetach(msg) {
  if (!/Detached while handling command/i.test(msg)) return msg;
  return (
    `${msg}｜调试器在这条命令执行到一半时掉线了，**这一步没有做成**（不要当成做过了）。` +
    `最常见的两个原因：别的扩展刚往这一页塞了自己的框架（密码管理器在你聚焦输入框那一下弹的填充菜单就是），` +
    `或者扩展的 service worker 刚被回收。两种都会自愈：直接重试这一步，下一次调用会先把浮层清掉再重挂。`
  );
}

// agent 输入的「时间括号」。接管期间页面上的屏蔽器默认拦下一切**真人**输入，而 agent 的输入
// 和真人走的是同一条浏览器输入管线（CDP 合成的事件 isTrusted 同为 true），事件层面分不出谁
// 是谁——分辨只能靠时序：每条 Input.* 命令发出前，先在页面里开一扇短暂的放行窗
// （window.__aicPass），**开窗的求值必须 await 落地之后才许发输入**。同一突发里的多条输入
// 共享同一个在途 gate promise，输入内的先后顺序才不会被打乱。
const GATE_MS = 900;
const GATE_RENEW_MS = 300;
const GATE_CLOSE_MS = 150;

// tabId -> { until: 窗开到的时刻, pending: 在途的开窗求值, inflight: 在途输入条数, closeTimer }
const inputGate = new Map();
function openInputGate(tabId) {
  const now = Date.now();
  const g = inputGate.get(tabId);
  if (g && g.until - now > GATE_RENEW_MS) return g.pending;
  const until = now + GATE_MS;
  const entry = { until, pending: null, inflight: 0, closeTimer: null };
  entry.pending = cdp(tabId, "Runtime.evaluate", { expression: `window.__aicPass=${until}`, returnByValue: true }).then(
    () => {
      if (inputGate.get(tabId) === entry) entry.pending = null;
    },
    () => {
      if (inputGate.get(tabId) === entry) inputGate.delete(tabId);
    }
  );
  inputGate.set(tabId, entry);
  return entry.pending;
}

// 突发结束就把窗关掉：窗是**时间**做的，开着的那段时间里真人的点击/滚轮同样会被放行。
// 在途输入清零之后再等 GATE_CLOSE_MS 才关；**先摘账本，再发清窗求值**——下一条输入因此
// 一定会重新开窗并 await 它。
function closeInputGate(tabId, entry) {
  if (inputGate.get(tabId) !== entry || entry.inflight > 0) return;
  inputGate.delete(tabId);
  cdp(tabId, "Runtime.evaluate", { expression: "window.__aicPass=0", returnByValue: true }).catch(() => {});
}

/* 记一条在途输入；它是这一突发里最后一条时，安排把窗关上 */
function trackInput(tabId, p) {
  const entry = inputGate.get(tabId);
  if (!entry) return p;
  entry.inflight++;
  if (entry.closeTimer) {
    clearTimeout(entry.closeTimer);
    entry.closeTimer = null;
  }
  const settle = () => {
    if (inputGate.get(tabId) !== entry) return;
    if (--entry.inflight > 0) return;
    entry.closeTimer = setTimeout(() => {
      entry.closeTimer = null;
      closeInputGate(tabId, entry);
    }, GATE_CLOSE_MS);
  };
  p.then(settle, settle);
  return p;
}

/* 顶层文档的 CDP。它只是 cdpSession 的无会话形态——全项目下发命令的咽喉在 cdpSession 一处 */
function cdp(tabId, method, params = {}) {
  return cdpSession(tabId, null, method, params);
}

// 往标签页里某个**跨进程 iframe（OOPIF）**的会话下发 CDP。OOPIF 被 Chrome 放进独立进程、
// 自成一个 CDP target：`Page.getFrameTree` 里看不见它。唯一的入口是 flatten 会话——
// `Target.setAutoAttach({flatten:true})` 之后每个 OOPIF 会通过 `Target.attachedToTarget`
// 送来一个 sessionId，调试器 API 的 sendCommand({tabId, sessionId}, …) 就能打进那个进程。
function cdpSession(tabId, sessionId, method, params = {}, _gateTries = 0, _recoverTries = 0, _focusTried = false) {
  const gated = !sessionId && method.startsWith("Input.");
  if (gated && !_focusTried && !focusEmulated.has(tabId)) {
    return ensureInteractive(tabId).then(() =>
      cdpSession(tabId, sessionId, method, params, _gateTries, _recoverTries, true)
    );
  }
  // 开窗失败会把窗记录删掉（见 openInputGate），于是重入这里的那一趟又要开一次窗。
  // 目标真的没了的话它会一直失败，所以给次数封顶：第二次还开不出来就照发不误，
  // 让 Input.* 自己带着真正的报错回来，而不是在这儿空转
  if (gated && _gateTries < 2) {
    const gate = openInputGate(tabId);
    if (gate) return gate.then(() => cdpSession(tabId, sessionId, method, params, _gateTries + 1, _recoverTries, _focusTried));
  }
  const job = new Promise((resolve, reject) => {
    chrome.debugger.sendCommand(sessionId ? { tabId, sessionId } : { tabId }, method, params, (res) => {
      const err = chrome.runtime.lastError;
      if (err) reject(Object.assign(new Error(`${method}: ${err.message}`), { aicRaw: String(err.message) }));
      else resolve(res);
    });
  }).catch((e) => cdpAfterFailure(tabId, sessionId, method, params, _recoverTries, e));
  return gated ? trackInput(tabId, job) : job;
}

/* 「这条调试器连接已经不作数了」的两句话。两句都指同一件事，只是发作时机不同 */
const CDP_DEAD_SESSION = /Debugger is not attached|Detached while handling command/i;

/* 一轮命令级恢复的在途 Promise：tabId -> job（同 inFlightAttach，单飞） */
const inFlightCdpRecover = new Map();
/*
 * 此刻正在跑 attach 自己那批开域命令的标签页。
 * 只用来认「这条失败的命令是 attach 自己发的」——它们不许再触发恢复（会自我死锁）。
 * 不能拿 inFlightAttach 顶替：那张表在恢复期间对**所有**命令都是满的。
 */
const attachInternal = new Set();
/* tabId -> 命令级恢复刚重挂成功的时刻，给 onDetach 的迟到事件当宽限期用 */
const cdpRecoveredAt = new Map();
const CDP_RECOVER_GRACE_MS = 3_000;

/* 不经过 detach() 那套账本的裸断开：只要 Chrome 那侧把会话收掉，回执与否都往下走 */
function rawDebuggerDetach(tabId) {
  return new Promise((resolve) => {
    try {
      chrome.debugger.detach({ tabId }, () => {
        void chrome.runtime.lastError;
        resolve();
      });
    } catch {
      resolve();
    }
  });
}

// 命令级的断连自愈，收口在下发 CDP 的咽喉层：命中「这条调试器连接已经不作数了」就先清账、
// 把死会话收掉，再走 `attach()`（它自带 recoverForeignFrame 的两级恢复）。
// 重挂之后**只重发非 `Input.*` 的命令**——输入重放会把同一段文字打两遍、同一个按钮点两次，
// 所以输入改抛一句准确的话（已恢复、这一步没做成、请重发这一步）；带 sessionId 的 OOPIF
// 命令同样不重发：会话 id 随旧连接一起作废了。
async function cdpAfterFailure(tabId, sessionId, method, params, tries, e) {
  const raw = e?.aicRaw ?? String(e?.message || e);
  const foreign = FOREIGN_EXT_FRAME.test(raw);
  const dead = CDP_DEAD_SESSION.test(raw);
  const asIs = () => new Error(explainDetach(`${method}: ${raw}`));
  if (!foreign && !dead) throw asIs();
  if (tries >= 1 && foreign) throw await attachError(tabId, raw);
  if (tries >= 1) throw asIs();
  if (attachInternal.has(tabId)) throw asIs();
  const joining = inFlightCdpRecover.get(tabId) || inFlightAttach.get(tabId);
  const recoverDetached = foreign && tabOwner.has(tabId) && !inFlightDetach.has(tabId);
  if (!joining && !attached.has(tabId) && !recoverDetached) throw asIs();
  await (joining || recoverCdpConnection(tabId));
  if (sessionId) {
    throw new Error(
      `${method}: ${raw}｜调试器被踢掉了（多半是别的扩展往这一页塞了自己的框架），已经自动恢复并重新挂上。` +
        `但这条命令打的是某个跨进程 iframe（OOPIF）的会话，而**会话 id 是随那条调试器连接生的，重挂之后已经作废**，` +
        `原样重发只会打到一个不存在的会话上，所以这一步没有做成（不要当成做过了）。` +
        `重新 browser_read_page / browser_find 拿一个新的 ref 再来。`
    );
  }
  if (method.startsWith("Input.")) {
    throw new Error(
      `${method}: ${raw}｜调试器在这一步执行前后被踢掉了（最常见的是别的扩展刚往这一页塞了自己的框架——` +
        `密码管理器在你聚焦输入框那一下弹的填充菜单就是；也可能是扩展的 service worker 刚被回收）。` +
        `**浮层已经清掉、调试器已经重新挂上**，但**这一步没有做成**（不要当成做过了）：` +
        `输入类动作一律不自动重放，重放会把同一段文字打两遍、同一个按钮点两次。` +
        `直接重试这一步就行，现在这条连接是好的。`
    );
  }
  return cdpSession(tabId, null, method, params, 0, tries + 1);
}

async function clearForeignOverlays(tabId) {
  const blur = await blurToDismissOverlay(tabId);
  if (blur.blurred) noteFocusLoss(tabId, blur.blurred);
  let removed = 0;
  for (let i = 0; i < 4; i++) {
    const names = await removeForeignOverlays(tabId);
    if (!names.length) break;
    removed += names.length;
  }
  return removed;
}

function recoverCdpConnection(tabId) {
  const existing = inFlightCdpRecover.get(tabId);
  if (existing) return existing;
  const job = (async () => {
    forgetCdp(tabId);
    await capped(rawDebuggerDetach(tabId), DEBUGGER_DETACH_MS);
    cdpRecoveredAt.set(tabId, Date.now());
    try {
      await attach(tabId);
    } catch (e) {
      if (!/Another debugger is already attached/i.test(String(e?.message || e))) throw e;
      const removed = await clearForeignOverlays(tabId);
      await capped(rawDebuggerDetach(tabId), DEBUGGER_DETACH_MS);
      try {
        await attach(tabId);
      } catch (e2) {
        if (removed) await restoreForeignOverlays(tabId);
        throw e2;
      }
    }
  })().finally(() => {
    if (inFlightCdpRecover.get(tabId) === job) inFlightCdpRecover.delete(tabId);
  });
  inFlightCdpRecover.set(tabId, job);
  return job;
}

const oopifSessions = new Map();

const inFlightAttach = new Map();
const inFlightDetach = new Map();

const EVAL_BUDGET_MS = 45_000;
const EVAL_WAKE_MS = 2000;

function isBrowserLevelRefusal(e) {
  const m = String(e?.message || e || "");
  if (/browser-level commands/i.test(m)) return true;
  return /-32601/.test(m) && /'?Browser\.[A-Za-z]+'?\s+(wasn't|was not) found/i.test(m);
}

async function pageActivityProbe(tabId) {
  const evalSync = (expr) =>
    capped(
      cdp(tabId, "Runtime.evaluate", { expression: expr, returnByValue: true })
        .then((r) => r?.result?.value)
        .catch(() => undefined),
      1200
    );
  const base = await evalSync(
    `(()=>{try{window.__aicRafSeen=0;requestAnimationFrame(()=>{window.__aicRafSeen=1});` +
      `return JSON.stringify({vis:document.visibilityState,focus:document.hasFocus()})}catch(e){return null}})()`
  );
  if (typeof base !== "string") return null;
  let o = null;
  try {
    o = JSON.parse(base);
  } catch {
    return null;
  }
  await nap(350);
  const raf = await evalSync(`(()=>{try{return window.__aicRafSeen===1}catch(e){return null}})()`);
  return { ...o, raf: typeof raf === "boolean" ? raf : null };
}

function activityNote(act) {
  if (!act) return "";
  let s =
    `\n页面此刻：visibilityState=${act.vis}、document.hasFocus()=${act.focus}` +
    (act.raf === null ? "。" : `、requestAnimationFrame ${act.raf ? "在跑" : "**没在跑**"}。`);
  if (act.vis === "hidden" || act.raf === false) {
    s +=
      `\n**这张页在后台**——扩展模式下 agent 的标签页本来就一直在后台（不抢用户的前台是这个产品的硬边界）。` +
      `后台页不产生合成帧，requestAnimationFrame / IntersectionObserver / LCP / 图片懒加载这类**渲染驱动**的回调不跑，` +
      `等它们兑现就是等到超时——这和「表达式写错了」「条件不成立」是完全不同的三件事。` +
      `\n换条不依赖渲染的路：直接读 DOM 属性 / 网络结果（browser_network_wait）；` +
      `要逼懒加载出货就用 browser_scroll（带 ref 或 selector 时滚的是那个元素所在的容器）、` +
      `或在表达式里 el.scrollIntoView() 加 el.dispatchEvent(new Event("scroll",{bubbles:true}))；` +
      `非要触发交叉观察不可，就用 browser_cdp 下发 Emulation.setDeviceMetricsOverride 把视口缩小。`;
  }
  return s;
}

const RECOVER_BUDGET_MS = 12_000;

const injectCapped = (opts) => {
  try {
    return capped(chrome.scripting.executeScript(opts), S.recoverExecMs);
  } catch {
    return Promise.resolve(undefined);
  }
};

let blurProbeSeq = 0;

async function blurToDismissOverlay(tabId) {
  const token = ++blurProbeSeq;
  const res = await injectCapped({
    target: { tabId, allFrames: true },
    args: [token],
    func: (tok) => {
      const el = document.activeElement;
      if (!el || el === document.body || typeof el.blur !== "function") return null;
      const cut = (s) => String(s == null ? "" : s).trim().slice(0, 40);
      const label =
        cut(el.getAttribute?.("aria-label")) || cut(el.getAttribute?.("placeholder")) || cut(el.getAttribute?.("title"));
      const d = { tag: String(el.tagName || "").toLowerCase() };
      if (cut(el.id)) d.id = cut(el.id);
      if (cut(el.name)) d.name = cut(el.name);
      if (cut(el.type)) d.type = cut(el.type);
      if (label) d.label = label;
      globalThis.__aicBlurred = { tok, el: d };
      el.blur();
      return d;
    },
  });
  const blurred = res === undefined ? null : (res || []).map((r) => r && r.result).find((v) => v) || null;
  return { ok: res !== undefined, blurred, token };
}

async function readBackBlurredElement(tabId, token) {
  const res = await injectCapped({
    target: { tabId, allFrames: true },
    args: [token],
    func: (tok) => {
      const s = globalThis.__aicBlurred;
      if (!s || s.tok !== tok) return null;
      delete globalThis.__aicBlurred;
      return s.el;
    },
  });
  return res === undefined ? null : (res || []).map((r) => r && r.result).find((v) => v) || null;
}

async function removeForeignOverlays(tabId) {
  const res = await injectCapped({ target: { tabId, allFrames: true }, func: grabForeignOverlay });
  return (res || []).map((r) => r?.result).filter(Boolean);
}

async function restoreForeignOverlays(tabId) {
  await injectCapped({ target: { tabId, allFrames: true }, func: putBackForeignOverlays });
}

async function recoverForeignFrame(tabId, why) {
  const until = Date.now() + RECOVER_BUDGET_MS;
  let removed = 0;
  let blurProbe = null;
  const give = async (w) => {
    if (w && removed) {
      await restoreForeignOverlays(tabId);
      removed = 0;
    }
    if (blurProbe && !blurProbe.ok) {
      const late = await readBackBlurredElement(tabId, blurProbe.token);
      if (late) noteFocusLoss(tabId, late);
      blurProbe = null;
    }
    return w;
  };
  const retry = async (ms) => {
    if (Date.now() > until) return false;
    await nap(ms);
    why = await tryDebuggerAttach(tabId);
    return !why || !FOREIGN_EXT_FRAME.test(why);
  };

  const blur = await blurToDismissOverlay(tabId);
  blurProbe = blur;
  if (blur.blurred) noteFocusLoss(tabId, blur.blurred);
  if (await retry(250)) return await give(why);

  for (let i = 0; i < 4; i++) {
    if (Date.now() > until) break;
    const names = await removeForeignOverlays(tabId);
    if (!names.length) break;
    removed += names.length;
    await nap(120);
    why = await tryDebuggerAttach(tabId);
    if (!why || !FOREIGN_EXT_FRAME.test(why)) return await give(why);
  }

  for (const ms of [500, 900]) if (await retry(ms)) return await give(why);

  if (removed) {
    await restoreForeignOverlays(tabId);
    removed = 0;
  }
  if (Date.now() > until) return await give(why);

  if (!ourTabs.has(tabId) || tabDirty.has(tabId)) return await give(why);
  const before = (await chrome.tabs.get(tabId).catch(() => null))?.url || "";
  try {
    await chrome.tabs.reload(tabId);
  } catch {
    return await give(why);
  }
  await capped(waitForLoad(tabId, RELOAD_WAIT_MS), RELOAD_WAIT_MS + 500);
  const after = await tryDebuggerAttach(tabId);
  if (!after || !FOREIGN_EXT_FRAME.test(after)) {
    noteRecoveryReload(tabId, before);
    return after;
  }
  return after;
}

const RELOAD_WAIT_MS = 6_000;

const pendingReloads = new Map();

function noteRecoveryReload(tabId, url) {
  pendingReloads.set(tabId, { url, at: Date.now() });
}

function collectRecoveryReloads(sid) {
  const out = [];
  for (const t of tabsOf(sessions.get(sid))) {
    const r = pendingReloads.get(t.tabId);
    if (!r) continue;
    pendingReloads.delete(t.tabId);
    out.push({
      tabId: t.tabId,
      url: r.url,
      why:
        "这一页被别的扩展注入的框架挡住了，Chrome 因此拒绝挂调试器。撤掉浮层没成功，" +
        "所以把这一页重新加载了一次才接管上——**页面上没提交的内容（填了一半的表单等）已经没了**。" +
        "如果这一页上原本有你填好还没提交的东西，要重新填一遍。",
    });
  }
  return out;
}

const pendingFocusLoss = new Map();

function noteFocusLoss(tabId, el) {
  pendingFocusLoss.set(tabId, { el, at: Date.now() });
}

function takeFocusLoss(tabId) {
  const r = pendingFocusLoss.get(tabId);
  if (!r) return null;
  pendingFocusLoss.delete(tabId);
  return {
    tabId,
    element: r.el,
    why:
      "这一页被别的扩展注入的框架挡住了（密码管理器的自动填充浮层最常见），Chrome 因此拒绝挂调试器。" +
      "为了让那个浮层自己收回去，我把这一页的页面焦点撤掉了一次——原来聚焦的就是 element 里那个元素。" +
      "**没有自动聚焦回去**：重新聚焦它就会把同一个浮层再招来，可能让调试器又断。" +
      "所以现在焦点在 <body> 上：靠环境焦点的操作（browser_press_key 不带 ref、browser_type 不带 ref）" +
      "会打在页面而不是那个输入框上。要接着对它操作，先重新指定目标——" +
      "browser_press_key 可以带 ref（会先聚焦再按键），browser_type 带 ref 也会自己先聚焦。",
    _fromPage: ["element"],
  };
}

function collectFocusLosses(sid) {
  const out = [];
  for (const t of tabsOf(sessions.get(sid))) {
    const one = takeFocusLoss(t.tabId);
    if (one) out.push(one);
  }
  return out;
}

function describeBlurredEl(el) {
  if (!el || typeof el !== "object") return "刚才聚焦的那个元素";
  let s = String(el.tag || "元素");
  if (el.id) s += `#${el.id}`;
  else if (el.name) s += `[name=${el.name}]`;
  if (el.type) s += `[type=${el.type}]`;
  if (el.label) s += `「${el.label}」`;
  return s;
}

function focusLossErrorSuffix(sid) {
  const lost = collectFocusLosses(sid);
  if (!lost.length) return "";
  return lost
    .map(
      (l) =>
        `\n\n另外：为了甩掉那个浮层，这一页（tabId ${l.tabId}）的页面焦点已经被我撤掉了一次，` +
        `原来聚焦的是 ${describeBlurredEl(l.element)}（元素上的名字是页面自己写的）。` +
        `**没有自动聚焦回去**（重新聚焦它就会把同一个浮层再招来）：现在焦点在 <body> 上，` +
        `browser_press_key / browser_type 不带 ref 会打在页面上而不是那个输入框。` +
        `接着对它操作要先重新指定目标——这两个工具带 ref 都会自己先聚焦。`
    )
    .join("");
}

async function foreignExtFrames(tabId) {
  const mine = `chrome-extension://${chrome.runtime.id}/`;
  const res = await injectCapped({
    target: { tabId, allFrames: true },
    func: listForeignExtFrames,
    args: [mine],
  });
  const urls = (res || []).flatMap((r) => (Array.isArray(r?.result) ? r.result : []));
  return [...new Set(urls.map(String))];
}

/*
 * attach 失败时的报错。
 *
 * 必须说清**是哪个标签页、什么地址**：Chrome 给的那几句话只讲理由不讲对象，
 * 而一次工具调用可能牵扯好几个标签页，光看理由无从下手。
 */
async function attachError(tabId, why) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const where = `标签页 ${tabId}${tab ? ` ${tab.url || ""}` : "（已经不在了）"}`;
  if (!FOREIGN_EXT_FRAME.test(why)) return new Error(`attach 失败: ${why}（${where}）`);
  const frames = await foreignExtFrames(tabId);
  const sid = tabOwner.get(tabId);
  if (sid) {
    try {
      if (SW_HOOKS.setState) await SW_HOOKS.setState(sid, "attention");
    } catch {}
  }
  const err = new Error(
    `${where} 挂不上调试器：页面里有**别的扩展**注入的框架` +
      (frames.length
        ? `（${frames[0]}）`
        : "（最常见的是密码管理器在密码框/卡号框上弹的自动填充菜单）") +
      `，而 Chrome 不允许一个扩展调试另一个扩展的页面——整个标签页因此都碰不了，连只读也不行。` +
      `已经试过撤掉页面焦点让它自己收回、也试过把浮层的宿主元素摘掉（没救回来的都原位放回了），都不成。` +
      (ourTabs.has(tabId) && tabDirty.has(tabId)
        ? `重新加载这一页能把它救回来，但**这一页上已经有你填进去的内容，重新加载会全部冲掉**，所以我没有自动做。` +
          `要重来就显式调 browser_navigate 到同一个地址（那条路认这句话，会先把页面重新加载再挂回来），` +
          `然后把填过的重填一遍；不想丢就走下面这条。`
        : "") +
      `已把标签组标记成「🙋 需要你介入」：请用户在这一页把那个浮层关掉` +
      `（点它的关闭按钮、或点一下页面空白处），然后重试；每次都这样就请他在本站停用那个扩展。`
  );
  err.aicForeignExtFrame = true;
  return err;
}

async function enableNetwork(tabId) {
  const running = netEnabling.get(tabId);
  if (running) return running;
  const job = (async () => {
    let why = null;
    const once = async () => {
      try {
        await cdp(tabId, "Network.enable", {
          maxTotalBufferSize: 64 * 1024 * 1024,
          maxResourceBufferSize: 16 * 1024 * 1024,
        });
        return null;
      } catch (e) {
        try {
          await cdp(tabId, "Network.enable");
          return null;
        } catch (e2) {
          return String(e2?.message || e2 || e);
        }
      }
    };
    let timer;
    const timeout = new Promise((r) => {
      timer = setTimeout(() => r("Network.enable 5000ms 没有回执"), 5000);
    });
    try {
      why = await Promise.race([once(), timeout]);
    } catch (e) {
      why = String(e?.message || e);
    } finally {
      clearTimeout(timer);
    }
    if (why) {
      netEnabled.delete(tabId);
      netEnableWhy.set(tabId, why);
    } else {
      netEnabled.add(tabId);
      netEnableWhy.delete(tabId);
    }
    return !why;
  })().finally(() => {
    if (netEnabling.get(tabId) === job) netEnabling.delete(tabId);
  });
  netEnabling.set(tabId, job);
  return job;
}

// 给这张标签页挂上调试器并开好要用的 CDP 域。**幂等**：已经挂着就只补该补的（比如 Network 域），
// 所以 SW 被回收后调试器掉了，下一次工具调用会自动补上，调用方无感。
async function attach(tabId) {
  const pendingDetach = inFlightDetach.get(tabId);
  if (pendingDetach) await pendingDetach.catch(() => {});
  if (attached.has(tabId)) {
    if (!netEnabled.has(tabId)) enableNetwork(tabId).catch(() => {});
    return;
  }
  const existing = inFlightAttach.get(tabId);
  if (existing) return existing;

  const job = (async () => {
    let failed = await tryDebuggerAttach(tabId);
    if (failed && /Another debugger is already attached/i.test(failed)) {
      const removed = await clearForeignOverlays(tabId);
      await capped(rawDebuggerDetach(tabId), DEBUGGER_DETACH_MS);
      failed = await tryDebuggerAttach(tabId);
      if (failed && removed) await restoreForeignOverlays(tabId);
    }
    if (failed && FOREIGN_EXT_FRAME.test(failed)) failed = await recoverForeignFrame(tabId, failed);
    if (failed) throw await attachError(tabId, failed);
    attached.add(tabId);
    if (!consoleRing.has(tabId)) consoleRing.set(tabId, []);
    if (!networkRing.has(tabId)) {
      networkRing.set(tabId, []);
      netMark.delete(tabId);
      bodyBytes.delete(tabId);
    }
    if (!wsRing.has(tabId)) wsRing.set(tabId, []);
    focusEmulated.delete(tabId);

    const bestEffort = (pr, ms = 5000) => capped(pr, ms);
    attachInternal.add(tabId);
    try {
      await Promise.all([
        bestEffort(cdp(tabId, "Page.enable")),
        bestEffort(cdp(tabId, "Runtime.enable")),
        bestEffort(cdp(tabId, "Log.enable")),
        enableNetwork(tabId),
        bestEffort(cdp(tabId, "Runtime.addBinding", { name: HIT_BINDING })),
      ]);
      if (S.cursorOn) {
        await installCursorScript(tabId);
        chrome.alarms.create(LEASE_ALARM, { periodInMinutes: 1 });
      }
    } finally {
      attachInternal.delete(tabId);
    }
  })();

  const guarded = deadline(
    job,
    S.attachWatchdogMs,
    `标签页 ${tabId} 挂调试器超过 ${S.attachWatchdogMs}ms 没有回音，这次放弃。` +
      `可以直接重试；每次都这样就把这个标签页关掉重开。`
  ).finally(() => {
    if (inFlightAttach.get(tabId) === guarded) inFlightAttach.delete(tabId);
  });
  job.catch(() => {});

  inFlightAttach.set(tabId, guarded);
  return guarded;
}

// 断开调试器，把页面还给用户：黄条、操作光标、接管光晕、焦点模拟、browser_emulate 的覆盖
// 一起还原（可视化的擦除跟状态走，收口在这里和 onDetach）。
async function detach(tabId, opts = {}) {
  const closing = opts?.closing === true;
  const pendingAttach = inFlightAttach.get(tabId);
  if (pendingAttach) await capped(pendingAttach, S.attachWatchdogMs);
  if (!attached.has(tabId)) return;
  const existing = inFlightDetach.get(tabId);
  if (existing) return existing;

  attached.delete(tabId);
  focusEmulated.delete(tabId);
  netEnabled.delete(tabId);
  cursorScripts.delete(tabId);
  forgetOopifSessions(tabId);
  cursorInstalling.delete(tabId);
  if (closing) {
    const g = inputGate.get(tabId);
    if (g?.closeTimer) clearTimeout(g.closeTimer);
    inputGate.delete(tabId);
  }
  {
    const br = ringBreaks.get(tabId) || [];
    br.push(Date.now());
    ringBreaks.set(tabId, br.slice(-5));
  }

  const job = (async () => {
    if (!closing) {
      await capped(cursorClear(tabId), 1500);
      if (emulated.has(tabId) && SW_HOOKS.resetEmulation) await capped(SW_HOOKS.resetEmulation(tabId), 1500);
    } else if (emulated.has(tabId)) {
      const emu = emulated.get(tabId);
      if (emu?.permissions?.length && SW_HOOKS.resetEmulation) {
        emulated.set(tabId, { permissions: emu.permissions });
        await capped(SW_HOOKS.resetEmulation(tabId), 1500);
      } else {
        emulated.delete(tabId);
      }
    }
    hitReports.delete(tabId);
    lastNav.delete(tabId);
    lastSameDocNav.delete(tabId);
    inflightNet.delete(tabId);
    netActionSeq.delete(tabId);
    lastNetDoneAt.delete(tabId);
    lastSnapSig.delete(tabId);
    await capped(rawDebuggerDetach(tabId), DEBUGGER_DETACH_MS);
  })().finally(() => {
    if (inFlightDetach.get(tabId) === job) inFlightDetach.delete(tabId);
  });

  inFlightDetach.set(tabId, job);
  return job;
}

function detachAll() {
  for (const tabId of [...attached]) detach(tabId);
}

function collectAutoDismissed(sid) {
  const out = [];
  for (const t of tabsOf(sessions.get(sid))) {
    const list = pendingDialogs.get(t.tabId);
    if (list && list.length) {
      for (const d of list) out.push({ tabId: t.tabId, ...d, _fromPage: d.userInput !== undefined ? ["message", "userInput"] : ["message"] });
      pendingDialogs.delete(t.tabId);
    }
  }
  return out;
}

function forgetCdp(tabId) {
  attached.delete(tabId);
  focusEmulated.delete(tabId);
  {
    const emu = emulated.get(tabId);
    if (emu?.permissions?.length) emulated.set(tabId, { permissions: emu.permissions });
    else emulated.delete(tabId);
  }
  cursorScripts.delete(tabId);
  inputGate.delete(tabId);
  hitReports.delete(tabId);
  lastNav.delete(tabId);
  lastSameDocNav.delete(tabId);
  inflightNet.delete(tabId);
  netActionSeq.delete(tabId);
  lastNetDoneAt.delete(tabId);
  lastSnapSig.delete(tabId);
  {
    const br = ringBreaks.get(tabId) || [];
    br.push(Date.now());
    ringBreaks.set(tabId, br.slice(-5));
  }
  netEnabled.delete(tabId);
  netEnableWhy.delete(tabId);
  pendingDialogs.delete(tabId);
  dialogPolicy.delete(tabId);
  dialogSeen.delete(tabId);
  oopifHold.delete(tabId);
  oopifSessions.delete(tabId);
  pendingReloads.delete(tabId);
  cdpRecoveredAt.delete(tabId);
}

const lastActionAt = new Map();

const spawnIntents = [];
const SPAWN_ACTION_WINDOW_MS = 5000;
const SPAWN_INTENT_TTL_MS = 2000;
const SPAWN_CLICK_INTENT_TTL_MS = 500;
const SPAWN_INTENT_GRACE_MS = 250;

let creatingOwnTab = 0;
async function createOwnTab(fn) {
  creatingOwnTab++;
  try {
    return await fn();
  } finally {
    setTimeout(() => creatingOwnTab--, 0);
  }
}

function ttlOf(intent) {
  return intent.kind === "click" ? SPAWN_CLICK_INTENT_TTL_MS : SPAWN_INTENT_TTL_MS;
}

function pruneSpawnIntents(now = Date.now()) {
  while (spawnIntents.length && now - spawnIntents[0].at > ttlOf(spawnIntents[0])) spawnIntents.shift();
}

function takeSpawnIntent({ allowNoOpener = false } = {}) {
  pruneSpawnIntents();
  if (!spawnIntents.length) return null;
  if (allowNoOpener && spawnIntents[0].kind !== "click") return null;
  return spawnIntents.shift() || null;
}

const SPAWN_CLICK_MODS = { middle: true, cmd: 4, ctrl: 2, shift: 8 };

function noteClickSpawn(sid, tabId, { button = "left", mask = 0 } = {}) {
  const opensNewTab = button === "middle" || (mask & (SPAWN_CLICK_MODS.cmd | SPAWN_CLICK_MODS.ctrl | SPAWN_CLICK_MODS.shift)) !== 0;
  if (!opensNewTab) return false;
  if (tabOwner.get(tabId) !== sid) return false;
  spawnIntents.push({ sid, openerTabId: tabId, url: "", at: Date.now(), kind: "click" });
  if (spawnIntents.length > 16) spawnIntents.shift();
  return true;
}

function hasPendingSpawnIntent(sid, openerTabId, sinceAt = 0) {
  pruneSpawnIntents();
  for (const it of spawnIntents) {
    if (it.sid === sid && (openerTabId == null || it.openerTabId === openerTabId) && it.at >= sinceAt) {
      return it.kind === "click" ? "click" : "windowOpen";
    }
  }
  return null;
}

const activeByWindow = new Map();
const prevActiveByWindow = new Map();
let focusedWindowId = null;
let prevFocusedWindowId = null;

const handleTabActivated = ({ tabId, windowId }) => {
  const cur = activeByWindow.get(windowId);
  if (cur != null && cur !== tabId) prevActiveByWindow.set(windowId, cur);
  activeByWindow.set(windowId, tabId);
};

const handleWindowFocusChanged = (id) => {
  if (id === focusedWindowId) return;
  prevFocusedWindowId = focusedWindowId;
  focusedWindowId = id;
};

let foregroundPrimed = false;
function primeForeground() {
  if (foregroundPrimed) return;
  foregroundPrimed = true;
  (async () => {
    try {
      for (const t of await chrome.tabs.query({ active: true }))
        if (!activeByWindow.has(t.windowId)) activeByWindow.set(t.windowId, t.id);
      if (focusedWindowId == null) {
        const w = (await chrome.windows.getAll({ populate: false })).find((x) => x.focused);
        if (focusedWindowId == null) focusedWindowId = w ? w.id : chrome.windows.WINDOW_ID_NONE;
      }
    } catch {}
  })();
}

async function restoreForeground(tabId) {
  const out = { activeRestored: null, focusRestored: null };
  try {
    const t = await chrome.tabs.get(tabId).catch(() => null);
    if (!t) return out;
    const prevTab = prevActiveByWindow.get(t.windowId);
    if (t.active && prevTab != null && prevTab !== t.id) {
      const ok = await chrome.tabs
        .update(prevTab, { active: true })
        .then(() => true)
        .catch(() => false);
      if (ok) out.activeRestored = prevTab;
    }
    const prevWin = prevFocusedWindowId;
    if (
      focusedWindowId === t.windowId &&
      !prevActiveByWindow.has(t.windowId) &&
      prevWin != null &&
      prevWin !== t.windowId &&
      prevWin !== chrome.windows.WINDOW_ID_NONE
    ) {
      const to = await chrome.windows.get(prevWin).catch(() => null);
      if (to && to.type === "normal" && to.state !== "fullscreen") {
        const ok = await chrome.windows
          .update(prevWin, { focused: true })
          .then(() => true)
          .catch(() => false);
        if (ok) out.focusRestored = prevWin;
      }
    }
  } catch {}
  return out;
}

async function noteWindowOpen(tabId, params) {
  await ensureRestored();
  const sid = tabOwner.get(tabId);
  if (!sid) return;
  if (Date.now() - (lastActionAt.get(tabId) || 0) > SPAWN_ACTION_WINDOW_MS) return;
  spawnIntents.push({ sid, openerTabId: tabId, url: String(params?.url || ""), at: Date.now() });
  if (spawnIntents.length > 16) spawnIntents.shift();
}

// ------------------------------------------------------------- 页面注入辅助

/* 在页面主框架里跑一个自包含函数（ISOLATED world，__aicRefs 在导航前一直有效） */
async function inPage(tabId, func, args = []) {
  const { res } = await injectStaged({ target: { tabId }, func, args });
  return res?.[0]?.result;
}

/* 在指定帧里跑。frameId 为 0/空表示主框架 */
async function inFrame(tabId, frameId, func, args = []) {
  const target = frameId ? { tabId, frameIds: [Number(frameId)] } : { tabId };
  const { res } = await injectStaged({ target, func, args });
  return res?.[0]?.result;
}

let injectReqSeq = 0;

async function wakeTab(tabId) {
  if (tabId == null) return;
  await capped(cdp(tabId, "Page.setWebLifecycleState", { state: "active" }), 1000);
}

/*
 * 两段式注入的共用地基：inPage / inFrame / inAllFrames 全走这里。
 * 主路等 document_idle（帧就绪、文档完整）；超过 IDLE_INJECT_MS 说明目标里有帧
 * 挂在加载上，降级 injectImmediately 重注一趟；连降级都不回执才抛（措辞给出路）。
 *
 * 不止 read_page 那条 allFrames 的路要防：read_page 降级后能从「还在加载的帧」里
 * 拿到 ref，接下来对同一帧的 click（resolveRef→inFrame）、witness、wait_for 的
 * 探针（inPage）走的都是单帧默认注入——不一起防住，卡点只是往后挪了一步。
 */
async function injectStaged(opts) {
  const tabId = opts.target?.tabId;
  let stampedOpts = opts;
  if (opts.func === pageAgent && Array.isArray(opts.args)) {
    const reqId = `${Date.now().toString(36)}_${++injectReqSeq}`;
    const rawArg = opts.args[1];
    const stampedArg =
      rawArg && typeof rawArg === "object" && !Array.isArray(rawArg)
        ? { ...rawArg, _reqId: reqId }
        : { _reqId: reqId };
    stampedOpts = { ...opts, args: [opts.args[0], stampedArg, ...opts.args.slice(2)] };
  }
  let wakePending = null;
  const pulseWake = () => {
    if (tabId == null) return Promise.resolve();
    if (!wakePending) {
      wakePending = wakeTab(tabId)
        .catch(() => {})
        .finally(() => {
          wakePending = null;
        });
    }
    return wakePending;
  };
  const heartbeat = tabId == null ? null : setInterval(() => void pulseWake(), EVAL_WAKE_MS);
  try {
    if (stampedOpts.injectImmediately) {
      const res = await deadline(
        chrome.scripting.executeScript(stampedOpts),
        S.immediateInjectMs,
        `页面注入 ${S.immediateInjectMs}ms 没有回执（立即注入超时）：` +
          `这张标签页的注入路卡死了，重试大概率还是它。用 browser_new_tab 开一张新的、地址照旧，在新页上重来；` +
          `这张页也没全废——browser_eval 走 CDP，仍然读得到东西。`
      );
      return { res, degraded: false };
    }
    const started = Date.now();
    const idle = chrome.scripting.executeScript(stampedOpts);
    const PENDING = {};
    const raceIdle = async (ms) => {
      if (ms <= 0) return PENDING;
      let timer;
      return Promise.race([
        idle,
        new Promise((r) => {
          timer = setTimeout(() => r(PENDING), ms);
        }),
      ]).finally(() => clearTimeout(timer));
    };

    let first;
    const canFastSubframe =
      opts.target?.allFrames === true &&
      tabId != null &&
      S.fastSubframeCheckMs > 0 &&
      S.fastSubframeCheckMs < S.idleInjectMs;
    if (canFastSubframe) {
      first = await raceIdle(S.fastSubframeCheckMs);
      if (first === PENDING) {
        let topState = null;
        try {
          const probeRes = await capped(
            chrome.scripting.executeScript({
              target: { tabId, frameIds: [0] },
              injectImmediately: true,
              func: () => (typeof document !== "undefined" ? document.readyState : null),
            }),
            300
          );
          topState = probeRes?.[0]?.result ?? null;
        } catch {}
        if (topState !== "complete") {
          const rem = S.idleInjectMs - (Date.now() - started);
          first = await raceIdle(rem);
        }
      }
    } else {
      first = await raceIdle(S.idleInjectMs);
    }

    if (first !== PENDING) return { res: first, degraded: false };
    Promise.resolve(idle).catch(() => {});
    await pulseWake();
    const res = await deadline(
      chrome.scripting.executeScript({ ...stampedOpts, injectImmediately: true }),
      S.immediateInjectMs,
      `页面注入 ${S.idleInjectMs + S.immediateInjectMs}ms 没有回执（等帧就绪、立即注入两条路都试过了）：` +
        `这张标签页的注入路卡死了，重试大概率还是它。用 browser_new_tab 开一张新的、地址照旧，在新页上重来；` +
        `这张页也没全废——browser_eval 走 CDP，仍然读得到东西。`
    );
    return { res, degraded: true };
  } finally {
    if (heartbeat !== null) clearInterval(heartbeat);
  }
}

/*
 * 在所有帧里各跑一遍，每帧一个结果（带 frameId）。
 *
 * 这是「read_page 看得见 iframe 里的东西」的地基：querySelectorAll 穿不透帧边界，
 * 顶层文档里根本不存在 iframe 内的节点。唯一的办法是每个帧各自跑一遍再合并——
 * Chrome 官方扩展也是把无障碍树脚本配成 all_frames 的。
 *
 * 跨源 iframe 一样能注入（host_permissions 是 <all_urls>），拿不到的只是
 * 「它在顶层页面里的位置」，那部分靠父帧上报的 iframe 矩形补。
 *
 * 两段式：主路等 document_idle（帧就绪、文档完整），超过 IDLE_INJECT_MS 说明有帧
 * 挂在加载上，降级为 injectImmediately 重注一趟。降级结果带 injectDegraded 标记，
 * read_page 靠它告诉调用方「这份快照可能有帧没渲染完」。
 */
async function inAllFrames(tabId, func, args = [], opts = undefined) {
  const { res, degraded } = await injectStaged({
    target: { tabId, allFrames: true },
    func,
    args,
    ...(opts?.injectImmediately ? { injectImmediately: true } : {}),
  });
  const out = (res || []).filter((r) => r && r.result);
  if (degraded) out.injectDegraded = true;
  return out;
}

// ------------------------------------------------------- 操作光标 + 接管光晕可视化

let cursorLoaded = null;

async function ensureCursorPref() {
  if (cursorLoaded) return cursorLoaded;
  cursorLoaded = prefGet("cursorOn")
    .then((v) => {
      if (typeof v === "boolean") S.cursorOn = v;
    })
    .catch(() => {});
  return cursorLoaded;
}

function applyCursorPref(on) {
  if (typeof on !== "boolean" || on === S.cursorOn) return;
  S.cursorOn = on;
  if (S.cursorOn && attached.size) chrome.alarms.create(LEASE_ALARM, { periodInMinutes: 1 });
  for (const tabId of attached) {
    if (S.cursorOn) {
      installCursorScript(tabId);
    } else {
      cursorClear(tabId);
      uninstallCursorScript(tabId);
    }
  }
}

const handleStorageChanged = (changes, area) => {
  if (area !== "sync" || !changes.cursorOn) return;
  applyCursorPref(changes.cursorOn.newValue);
};

let cursorAgentSrc = null;
function cursorInstallSource(glowColor) {
  if (cursorAgentSrc === null) cursorAgentSrc = String(cursorAgent);
  const glow = glowColor
    ? `var __aicBoot=function(){var r=window.__aicCursor("glow",${JSON.stringify({ color: glowColor, ttl: OVERLAY_TTL_MS })});` +
      `if(r&&r.ok)window.__aicCursor("park",{});return r};` +
      `var __aicR=__aicBoot();if(!__aicR||!__aicR.ok)document.addEventListener("DOMContentLoaded",__aicBoot,{once:true});`
    : "";
  return `if (window === window.top) { window.__aicCursor = ${cursorAgentSrc};${glow} }`;
}

const GLOW_HEX = {
  blue: "#1A73E8",
  green: "#188038",
  purple: "#A142F4",
  orange: "#FA903E",
  cyan: "#12B5CB",
  pink: "#D01884",
  yellow: "#F9AB00",
  red: "#D93025",
  grey: "#5F6368",
};
function glowColorFor(tabId) {
  const s = sessions.get(tabOwner.get(tabId));
  return (s && GLOW_HEX[s.color]) || "#06B6D4";
}

const OVERLAY_TTL_MS = 150_000;
const LEASE_ALARM = "aic-overlay-lease";

function renewOverlay(tabId) {
  if (!S.cursorOn) return;
  const call = `typeof __aicCursor==="function"&&__aicCursor("lease",${JSON.stringify({ ttl: OVERLAY_TTL_MS })})`;
  cdp(tabId, "Runtime.evaluate", { expression: call, returnByValue: true })
    .then((r) => {
      const v = r?.result?.value;
      if (v && v.ok) return;
      return cdp(tabId, "Runtime.evaluate", {
        expression: cursorInstallSource(glowColorFor(tabId)),
        returnByValue: true,
      });
    })
    .catch(() => {});
}

const handleOverlayLeaseAlarm = (a) => {
  if (a.name !== LEASE_ALARM) return;
  ensureRestored()
    .then(async () => {
      const targets = await new Promise((r) => chrome.debugger.getTargets((t) => r(t || [])));
      const live = targets.filter((t) => t.attached && t.tabId != null && tabOwner.has(t.tabId) && !humanHold.has(t.tabId));
      if (!live.length) {
        Promise.resolve(chrome.alarms.clear(LEASE_ALARM)).catch(() => {});
        return;
      }
      for (const t of live) renewOverlay(t.tabId);
    })
    .catch(() => {});
};

const cursorScripts = new Map();

const cursorInstalling = new Map();

async function installCursorScript(tabId) {
  if (cursorScripts.has(tabId)) return;
  const flying = cursorInstalling.get(tabId);
  if (flying) return flying;
  const job = (async () => {
    try {
      const r = await cdp(tabId, "Page.addScriptToEvaluateOnNewDocument", {
        source: cursorInstallSource(glowColorFor(tabId)),
        runImmediately: true,
      });
      if (r?.identifier) cursorScripts.set(tabId, r.identifier);
    } catch {
    } finally {
      cursorInstalling.delete(tabId);
    }
  })();
  cursorInstalling.set(tabId, job);
  return job;
}

async function uninstallCursorScript(tabId) {
  const id = cursorScripts.get(tabId);
  cursorScripts.delete(tabId);
  if (!id) return;
  await cdp(tabId, "Page.removeScriptToEvaluateOnNewDocument", { identifier: id }).catch(() => {});
}

function cursorCall(tabId, op, arg) {
  const call = `typeof __aicCursor==="function"&&__aicCursor(${JSON.stringify(op)},${JSON.stringify(arg || {})})`;
  return cdp(tabId, "Runtime.evaluate", { expression: call, returnByValue: true })
    .then((r) => {
      if (r?.result?.value !== false) return;
      return cdp(tabId, "Runtime.evaluate", {
        expression: `${cursorInstallSource(glowColorFor(tabId))};${call}`,
        returnByValue: true,
      });
    })
    .catch(() => {});
}

function cursorTo(tabId, x, y, kind = "move", label = "") {
  if (!S.cursorOn) return;
  cursorCall(tabId, "show", { x, y, kind, label });
}

function cursorPulse(tabId, label) {
  if (!S.cursorOn) return;
  cursorCall(tabId, "show", { kind: "press", label, onlyIfExists: true });
}

function cursorClear(tabId) {
  return cdp(tabId, "Runtime.evaluate", {
    expression: `document.getElementById("__aic_cursor__")?.remove()`,
    returnByValue: true,
  }).catch(() => {});
}

async function isVisible(tabId) {
  const r = await cdp(tabId, "Runtime.evaluate", {
    expression: "document.visibilityState",
    returnByValue: true,
  }).catch(() => null);
  return r?.result?.value === "visible";
}

const inFlightInteractive = new Map();

function ensureInteractive(tabId) {
  if (focusEmulated.has(tabId)) return Promise.resolve();
  const flying = inFlightInteractive.get(tabId);
  if (flying) return flying;
  const job = ensureInteractiveOnce(tabId).finally(() => {
    if (inFlightInteractive.get(tabId) === job) inFlightInteractive.delete(tabId);
  });
  inFlightInteractive.set(tabId, job);
  return job;
}

async function ensureInteractiveOnce(tabId) {
  try {
    await cdp(tabId, "Emulation.setFocusEmulationEnabled", { enabled: true });
    focusEmulated.add(tabId);
    await capped(
      cdp(tabId, "Runtime.evaluate", {
        expression: "new Promise((r) => requestAnimationFrame(() => r(1)))",
        awaitPromise: true,
        returnByValue: true,
      }),
      1000
    );
    return;
  } catch {}

  if (await isVisible(tabId)) return;

  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) throw new Error(`标签页 ${tabId} 不存在了`);

  const sid = tabOwner.get(tabId);
  if (sid && SW_HOOKS.setState) await SW_HOOKS.setState(sid, "attention");
  throw new Error(
    `标签页 ${tabId} 收不到输入：焦点模拟没能生效，而 agent 不会自己把它切到前台` +
      `（那会把折叠的标签组当着用户的面掀开）。已把标签组标记成「🙋 需要你介入」。` +
      `请让用户点开标签条最右边那个标签组、切到这张页，然后重试。` +
      `（只读操作如 read_page / network 不受影响。）`
  );
}

function markedElementExpr(token) {
  return `(() => {
    const walk = (root) => {
      const hit = root.querySelector('[${token}]');
      if (hit) return hit;
      for (const h of root.querySelectorAll('*')) {
        if (h.shadowRoot) { const r = walk(h.shadowRoot); if (r) return r; }
      }
      return null;
    };
    return walk(document);
  })()`;
}

async function attachFrameSessions(tabId, { depth = 3, waitTries = 12, waitMs = 40 } = {}) {
  oopifSessions.set(tabId, new Map());
  await cdp(tabId, "Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
  const cur = () => oopifSessions.get(tabId) || new Map();
  await new Promise((r) => setTimeout(r, 0));
  for (let i = 0; i < waitTries && cur().size === 0; i++) await new Promise((r) => setTimeout(r, waitMs));
  const done = new Set();
  for (let d = 0; d < depth; d++) {
    const todo = [...cur().keys()].filter((s) => !done.has(s));
    if (!todo.length) break;
    for (const sid of todo) {
      done.add(sid);
      await cdpSession(tabId, sid, "Target.setAutoAttach", {
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: true,
      }).catch(() => {});
    }
    await new Promise((r) => setTimeout(r, 0));
  }
  return cur();
}

async function detachFrameSessions(tabId) {
  if ((oopifHold.get(tabId) || 0) > 0) return;
  oopifSessions.delete(tabId);
  await cdp(tabId, "Target.setAutoAttach", {
    autoAttach: false,
    waitForDebuggerOnStart: false,
    flatten: true,
  }).catch(() => {});
}

// ------------------------------------------------- OOPIF 会话的持有（浮层与操作共用）
const oopifHold = new Map();

async function holdOopifSessions(tabId, opts = {}) {
  oopifHold.set(tabId, (oopifHold.get(tabId) || 0) + 1);
  try {
    if (!oopifSessions.get(tabId)?.size) await attachFrameSessions(tabId, opts);
  } catch (e) {
    await releaseOopifSessions(tabId);
    throw e;
  }
  return oopifSessions.get(tabId) || new Map();
}

function forgetOopifSessions(tabId) {
  oopifSessions.delete(tabId);
  oopifHold.delete(tabId);
}

function releaseOopifSessions(tabId) {
  const n = (oopifHold.get(tabId) || 0) - 1;
  if (n > 0) {
    oopifHold.set(tabId, n);
    return Promise.resolve();
  }
  oopifHold.delete(tabId);
  return detachFrameSessions(tabId);
}

async function oopifSessionFor(tabId, targetId, shown) {
  const have = oopifSessions.get(tabId) || new Map();
  for (const [sid, info] of have) if (info.targetId === targetId) return sid;
  const opened = have.size ? have : await attachFrameSessions(tabId).catch(() => new Map());
  for (const [sid, info] of opened) if (info.targetId === targetId) return sid;
  throw new Error(
    `${shown} 指向的那个跨进程 iframe（OOPIF）已经不在这一页上了` +
      `（帧被移除、或它自己导航过——那会换一个 targetId）。` +
      `重新 browser_read_page 拿新的 activeDialog。`
  );
}

async function nodeSendTarget(tabId, handle, shown) {
  if (!handle.targetId) return { sessionId: null, ownerBackendNodeId: null };
  const sessionId = await oopifSessionFor(tabId, handle.targetId, shown);
  const own = await cdp(tabId, "DOM.getFrameOwner", { frameId: handle.targetId }).catch(() => null);
  return { sessionId, ownerBackendNodeId: own?.backendNodeId ?? null };
}

async function grabMarkedElement(tabId, token, { frameUrl, inMainFrame = false } = {}) {
  const expression = markedElementExpr(token);
  await cdp(tabId, "DOM.enable").catch(() => {});

  if (inMainFrame) {
    const only = await cdp(tabId, "Runtime.evaluate", { expression, returnByValue: false }).catch(() => null);
    return only?.result?.objectId
      ? { objectId: only.result.objectId, sessionId: null, where: "主文档", usedSessions: false }
      : { objectId: null, usedSessions: false, frameCount: 0, sessionCount: 0 };
  }

  const inTab = await grabInSession(tabId, null, expression, { frameUrl });
  if (inTab.objectId) return { ...inTab, sessionId: null, usedSessions: false };

  const sessions = await holdOopifSessions(tabId);
  let handedOver = false;
  try {
    let frameCount = inTab.frameCount || 0;
    const ordered = [...sessions.entries()].sort(
      (a, b) => (b[1].url === frameUrl ? 1 : 0) - (a[1].url === frameUrl ? 1 : 0)
    );
    for (const [sid, info] of ordered) {
      const hit = await grabInSession(tabId, sid, expression, { frameUrl });
      frameCount += hit.frameCount || 0;
      if (hit.objectId) {
        handedOver = true;
        return {
          ...hit,
          sessionId: sid,
          held: true,
          where: `跨进程 iframe（OOPIF）${info.url || ""}${hit.where === "主框架" ? "" : " 里的 " + hit.where}`,
          usedSessions: true,
        };
      }
    }
    return { objectId: null, usedSessions: true, sessionCount: sessions.size, frameCount };
  } finally {
    if (!handedOver) await releaseOopifSessions(tabId);
  }
}

async function grabInSession(tabId, sessionId, expression, { frameUrl } = {}) {
  const send = (m, p) => cdpSession(tabId, sessionId, m, p);
  const top = await send("Runtime.evaluate", { expression, returnByValue: false }).catch(() => null);
  if (top?.result?.objectId) return { objectId: top.result.objectId, where: "主框架", frameCount: 0 };

  let frames = [];
  try {
    const tree = await send("Page.getFrameTree", {});
    const flat = [];
    const walk = (n) => {
      if (n?.frame) flat.push(n.frame);
      for (const c of n?.childFrames || []) walk(c);
    };
    walk(tree?.frameTree);
    frames = flat.slice(1);
  } catch {}
  if (frameUrl) frames.sort((a, b) => (b.url === frameUrl ? 1 : 0) - (a.url === frameUrl ? 1 : 0));
  for (const f of frames) {
    try {
      const w = await send("Page.createIsolatedWorld", { frameId: f.id, worldName: "aic-upload" });
      const ev = await send("Runtime.evaluate", {
        expression,
        contextId: w.executionContextId,
        returnByValue: false,
      });
      if (ev?.result?.objectId)
        return { objectId: ev.result.objectId, where: `iframe ${f.url || ""}`, frameCount: frames.length };
    } catch {}
  }
  return { objectId: null, frameCount: frames.length };
}

async function inAllFramesImmediate(tabId, func, args = []) {
  const res = await deadline(
    chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func, args, injectImmediately: true }),
    S.immediateInjectMs,
    "页面沉降探针注入超时"
  );
  return (res || []).filter((r) => r && r.result);
}

export {
  CDP_RECOVER_GRACE_MS,
  EVAL_BUDGET_MS,
  EVAL_WAKE_MS,
  RELOAD_WAIT_MS,
  SPAWN_INTENT_GRACE_MS,
  activityNote,
  applyCursorPref,
  attach,
  cdp,
  cdpRecoveredAt,
  cdpSession,
  collectAutoDismissed,
  collectFocusLosses,
  collectRecoveryReloads,
  createOwnTab,
  creatingOwnTab,
  cursorPulse,
  cursorTo,
  detach,
  detachAll,
  enableNetwork,
  ensureCursorPref,
  ensureInteractive,
  focusLossErrorSuffix,
  forgetCdp,
  grabMarkedElement,
  handleOverlayLeaseAlarm,
  handleStorageChanged,
  handleTabActivated,
  handleWindowFocusChanged,
  hasPendingSpawnIntent,
  holdOopifSessions,
  inAllFrames,
  inAllFramesImmediate,
  inFrame,
  inPage,
  injectCapped,
  inputGate,
  isBrowserLevelRefusal,
  lastActionAt,
  nodeSendTarget,
  noteClickSpawn,
  noteWindowOpen,
  oopifSessions,
  pageActivityProbe,
  pendingFocusLoss,
  primeForeground,
  releaseOopifSessions,
  renewOverlay,
  restoreForeground,
  takeFocusLoss,
  takeSpawnIntent,
  wakeTab,
};
