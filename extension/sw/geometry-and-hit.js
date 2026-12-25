// ref/CDP 节点解析、跨帧几何偏移合成、输入聚焦、点击命中校验与截图准备

import { cdp, cdpSession, cursorTo, holdOopifSessions, inAllFrames, inFrame, nodeSendTarget, oopifSessions, releaseOopifSessions } from "./cdp-core.js";
import { boxOfRefInPage, pageAgent, removeStampInPage, stampRefInPage, witnessRefInPage } from "./injected-page.js";
import { HIT_BINDING, SECRET_AC_RE_SRC, focusEmulated, hitReports, lastNav, nap, sessions } from "./state.js";

let overlayBarsCache = null;

// ---------------------------------------------------------- ref 寻址与换算

function parseRef(ref) {
  const m = /^ref_(\d+)(?:@f(\d+))?$/.exec(String(ref || "").trim());
  if (!m) return null;
  return { idx: Number(m[1]), frameId: m[2] ? Number(m[2]) : 0 };
}

function parseNodeRef(ref) {
  const m = /^ref_b(\d+)(?:@t([0-9A-Fa-f]{1,64}))?$/.exec(String(ref || "").trim());
  if (!m) return null;
  return { backendNodeId: Number(m[1]), targetId: m[2] ? m[2].toUpperCase() : null };
}

function nodeRefOf(backendNodeId, targetId = null) {
  return `ref_b${backendNodeId}${targetId ? `@t${targetId}` : ""}`;
}

async function searchOneNode(tabId, sessionId, selector, shown) {
  const send = (m, prm) => (sessionId ? cdpSession(tabId, sessionId, m, prm) : cdp(tabId, m, prm));
  await send("DOM.enable", {}).catch(() => {});
  await send("DOM.getDocument", { depth: 0 }).catch(() => {});
  let res = null;
  try {
    res = await send("DOM.performSearch", { query: selector, includeUserAgentShadowDOM: false });
  } catch {
    return null;
  }
  try {
    const count = Number(res?.resultCount || 0);
    if (count === 0) return null;
    if (count > 1) {
      throw new Error(
        `${shown} 的临时记号在同一页上命中了 ${count} 个元素，本该只有一个（记号是本次调用现生成的随机属性）。` +
          `不猜是哪一个，什么都没做。重新 browser_read_page 拿新的 ref 再试。`
      );
    }
    const ids = await send("DOM.getSearchResults", { searchId: res.searchId, fromIndex: 0, toIndex: 1 });
    const nodeId = ids?.nodeIds?.[0];
    if (nodeId == null) return null;
    const d = await send("DOM.describeNode", { nodeId });
    return d?.node?.backendNodeId ?? null;
  } finally {
    if (res?.searchId) await send("DOM.discardSearchResults", { searchId: res.searchId }).catch(() => {});
  }
}

async function handleFromRef(tabId, ref) {
  const direct = parseNodeRef(ref);
  if (direct !== null) return { handle: direct, unstamp: null, held: false };

  const p = parseRef(ref);
  if (!p) {
    throw new Error(
      `ref 格式不对：${JSON.stringify(ref)}。两种形状都收：` +
        `ref_3 / ref_3@f7（browser_read_page 给的，@f 后面是帧号）、` +
        `ref_b123 / ref_b123@tABCD…（browser_find、activeDialog 给的）。` +
        `原样用工具给你的那个别自己拼；手上一个都没有就先 browser_read_page 或 browser_find。`
    );
  }

  const attr = `data-aic-ref-${Math.random().toString(36).slice(2, 10)}`;
  const unstamp = async () => {
    try {
      await inFrame(tabId, p.frameId, stampRefInPage, ["stampref", { idx: p.idx, attr, clear: true }]);
    } catch {}
  };

  let stamped;
  try {
    stamped = await inFrame(tabId, p.frameId, stampRefInPage, ["stampref", { idx: p.idx, attr }]);
  } catch (e) {
    throw new Error(
      `${ref} 所在的帧（frameId=${p.frameId}）注入失败：${String(e?.message || e)}。` +
        `这个 iframe 可能已经导航或被移除了，重新 browser_read_page。`
    );
  }
  if (!stamped || !stamped.ok) {
    throw new Error(
      `${ref} 不存在或已失效——本页从来没发过这个号，或者它指向的元素已经被回收 / 移出 DOM。` +
        `重新 browser_read_page（或 browser_refresh_refs，只回元素表不回正文）。`
    );
  }

  const selector = `[${attr}]`;
  let held = false;
  try {
    const inTab = await searchOneNode(tabId, null, selector, ref);
    if (inTab != null) return { handle: { backendNodeId: inTab, targetId: null }, unstamp, held: false };

    const sessions = await holdOopifSessions(tabId);
    held = true;
    for (const [sessionId, info] of sessions) {
      const bn = await searchOneNode(tabId, sessionId, selector, ref);
      if (bn != null) return { handle: { backendNodeId: bn, targetId: info.targetId }, unstamp, held: true };
    }
    throw new Error(
      `${ref} 定位不到：记号在页面里打上了，CDP 却在这一页（含 ${sessions.size} 个跨进程 iframe）里搜不到它。` +
        `多半是元素刚被重绘掉了——重新 browser_read_page 拿新的 ref。`
    );
  } catch (e) {
    await unstamp();
    if (held) await releaseOopifSessions(tabId);
    throw e;
  }
}

async function cdpPrimeDom(tabId) {
  await cdp(tabId, "DOM.enable").catch(() => {});
  return await cdp(tabId, "DOM.getDocument", { depth: 0 });
}

async function cdpParentElement(tabId, backendNodeId) {
  try {
    const o = await cdp(tabId, "DOM.resolveNode", { backendNodeId });
    const r = await cdp(tabId, "Runtime.callFunctionOn", {
      objectId: o.object.objectId,
      functionDeclaration: "function(){return this.nodeType===1?this:this.parentElement}",
    });
    if (!r?.result?.objectId) return null;
    return (await cdp(tabId, "DOM.describeNode", { objectId: r.result.objectId })).node || null;
  } catch {
    return null;
  }
}

async function cdpPrepareScreenshot(tabId, { stabilize = true } = {}) {
  const tag = "zs" + Math.random().toString(36).slice(2, 8);
  const focusOffP =
    stabilize && focusEmulated.has(tabId)
      ? cdp(tabId, "Emulation.setFocusEmulationEnabled", { enabled: false }).then(
          () => true,
          () => false
        )
      : Promise.resolve(false);

  const animPausedP = stabilize
    ? cdp(tabId, "Animation.enable")
        .then(() => cdp(tabId, "Animation.setPlaybackRate", { playbackRate: 0 }))
        .then(
          () => true,
          () => false
        )
    : Promise.resolve(false);
  const [focusOff, animPaused] = await Promise.all([focusOffP, animPausedP]);
  try {
    const r = await cdp(tabId, "Runtime.evaluate", {
      awaitPromise: true,
      returnByValue: true,
      expression: `(async () => {
        const STABILIZE = ${stabilize ? "true" : "false"};
        let cursor = false;
        try {
          const c = document.getElementById("__aic_cursor__");
          if (c) { c.style.display = "none"; cursor = true; }
        } catch (e) {}
        if (!STABILIZE) return { fonts: true, cursor, skipped: true };
        // 量一把这台机器的滚动条占不占布局宽度：拿一个屏幕外的探针元素量，
        // 而不是量 innerWidth 和 documentElement.clientWidth 的差——后者在
        // 「整页 overflow:hidden、只有内层面板滚动」这种布局（各种 web app 的常见外壳）
        // 上会量出 0，于是把内层那条**占布局**的经典滚动条也藏掉，内容当场变宽
        let overlayBars = ${typeof overlayBarsCache === "boolean" ? String(overlayBarsCache) : "null"};
        if (overlayBars === null) {
          overlayBars = false;
          try {
            const probe = document.createElement("div");
            probe.style.cssText =
              "position:fixed;top:-9999px;left:-9999px;width:100px;height:100px;" +
              "overflow-y:scroll;visibility:hidden;pointer-events:none";
            (document.body || document.documentElement).appendChild(probe);
            overlayBars = probe.offsetWidth - probe.clientWidth === 0;
            probe.remove();
          } catch (e) {}
        }
        // caret 这条是**退路**：调用方（上面 focusOff 那段）已经先试过关掉焦点模拟，
        // 那条路一分钱 CSS 都不注入。只有页面真的是活动窗口时才走到这里——判据是
        // document.hasFocus()，焦点模拟已经关掉，它说的就是实话；后台标签页这里是
        // false，caret 压根不存在。
        // 选择器是 :focus 而不是 *（0.22.1 收窄的）：消掉了「页面上没有焦点」那一半
        // 抖动，有焦点时仍有约 8 像素的已知残留，就是焦点元素边框的抗锯齿。
        let caretCss = "";
        if (document.hasFocus() && document.querySelector(":focus")) {
          caretCss = ":focus{caret-color:transparent!important}";
        }
        // 停动画这件事**不在这张表里**，交给 CDP 的 Animation 域（见下面 pauseAnimations）。
        // 这里只留三样 CDP 给不了的：
        //   · scroll-behavior:auto —— 实测 playbackRate=0 对平滑滚动**完全无效**
        //     （逐帧采样照样 1768→1769→1771→…→2000），只有这条 CSS 按得住
        //   · caret 预热 —— 见上面那一大段
        //   · overlay 滚动条 —— 原生的 Emulation.setScrollbarsHidden **更差**，别换：
        //     mac 的 overlay 滚动条上它等于空操作，经典滚动条上它会把内容变宽 17px
        //     （正是这里特意要避免的），管不到内层滚动容器，加载后才设还会留下
        //     body 和 documentElement 宽度不一致的半吊子布局，而且 hidden:false 撤不回来。
        const sheetText =
          "*{scroll-behavior:auto!important}" + caretCss +
          (overlayBars ? "*::-webkit-scrollbar{display:none!important}" : "");
        const st = document.createElement("style");
        st.id = ${JSON.stringify(tag)};
        st.textContent = sheetText;
        (document.head || document.documentElement).appendChild(st);
        let fonts = false;
        try {
          await Promise.race([
            document.fonts.ready.then(() => { fonts = true; }),
            new Promise((r) => setTimeout(r, 500)),
          ]);
        } catch (e) {}
        // 这一页现在有没有焦点元素——决定上面那条 caret 规则有没有命中东西。
        // 用 :focus 而不是 activeElement：焦点落在 shadow DOM 里时宿主元素匹配 :focus，
        // 和那条 CSS 规则的命中范围完全一致。
        return { fonts, cursor, caretCss: !!caretCss, overlayBars };
      })()`,
    });
    const v = r?.result?.value || {};
    if (typeof v.overlayBars === "boolean") overlayBarsCache = v.overlayBars;
    return {
      tag: v.skipped ? null : tag,
      cursor: !!v.cursor,
      focusOff,
      animPaused,
      caretVia: v.caretCss ? "css" : focusOff ? "cdp" : "无需处理",
      degraded: v.fonts ? null : "字体 500ms 内没加载完，图里可能还是后备字体，版式可能与最终效果有出入",
    };
  } catch {
    if (focusOff) {
      await cdp(tabId, "Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {});
    }
    if (animPaused) {
      await cdp(tabId, "Animation.setPlaybackRate", { playbackRate: 1 }).catch(() => {});
      await cdp(tabId, "Animation.disable").catch(() => {});
    }
    return null;
  }
}

async function cdpFinishScreenshot(tabId, prep) {
  if (!prep) return;
  const restores = [];
  if (prep.focusOff) {
    restores.push(cdp(tabId, "Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {}));
  }
  if (prep.animPaused) {
    restores.push(cdp(tabId, "Animation.setPlaybackRate", { playbackRate: 1 }).catch(() => {}));
    restores.push(cdp(tabId, "Animation.disable").catch(() => {}));
  }
  if (restores.length) await Promise.all(restores);
  if (!prep.tag && !prep.cursor) return;
  const parts = [];
  if (prep.tag) parts.push(`document.getElementById(${JSON.stringify(prep.tag)})?.remove()`);
  if (prep.cursor) parts.push(`(document.getElementById("__aic_cursor__")||{style:{}}).style.display=""`);
  await cdp(tabId, "Runtime.evaluate", { expression: parts.join(";") }).catch(() => {});
}

async function captureVisibleFallback(tabId, format, quality) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) throw new Error(`标签页 ${tabId} 已经不在了。`);
  if (!tab.active) {
    throw new Error(
      `截图失败：调试器在命令执行期间掉线了（多半是扩展的 service worker 被回收），重连之后仍然没截成。` +
        `还有一条不经过调试器的路（chrome.tabs.captureVisibleTab），但它只拍**正在显示**的那张标签页，` +
        `而这一张在后台，agent 不会自己把它切到前台。改用 browser_read_page 看内容；` +
        `确实非要截这张图，就用 browser_set_task_state 标成 attention，请用户点开标签组切到这张页再重试。`
    );
  }
  const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, {
    format: format === "jpeg" ? "jpeg" : "png",
    ...(format === "jpeg" && quality ? { quality: Number(quality) } : {}),
  });
  return String(dataUrl || "").replace(/^data:image\/\w+;base64,/, "");
}

async function cdpScrollOffset(tabId) {
  try {
    const lm = await cdp(tabId, "Page.getLayoutMetrics");
    const v = lm?.cssVisualViewport || lm?.cssLayoutViewport;
    if (!v) return { x: 0, y: 0 };
    return { x: Math.round(v.pageX || 0), y: Math.round(v.pageY || 0) };
  } catch {
    return { x: 0, y: 0 };
  }
}

async function toPageClip(tabId, clip) {
  const off = await cdpScrollOffset(tabId);
  return { ...clip, x: Math.max(0, Math.round(clip.x + off.x)), y: Math.max(0, Math.round(clip.y + off.y)) };
}

async function autoClip(tabId) {
  let vp = { w: 1280, h: 800 };
  let off = { x: 0, y: 0 };
  try {
    const lm = await cdp(tabId, "Page.getLayoutMetrics");
    const l = lm?.cssLayoutViewport;
    if (l?.clientWidth) vp = { w: l.clientWidth, h: l.clientHeight };
    const v = lm?.cssVisualViewport || l;
    if (v) off = { x: Math.round(v.pageX || 0), y: Math.round(v.pageY || 0) };
  } catch {}
  return { x: Math.max(0, off.x), y: Math.max(0, off.y), width: vp.w, height: vp.h, scale: 1 };
}

async function cdpViewport(tabId, { sessionId = null } = {}) {
  try {
    const lm = await cdpSession(tabId, sessionId, "Page.getLayoutMetrics", {});
    const v = lm?.cssLayoutViewport;
    return v && v.clientWidth ? { w: v.clientWidth, h: v.clientHeight } : null;
  } catch {
    return null;
  }
}

async function cdpCenter(tabId, backendNodeId, { sessionId = null, onError = null } = {}) {
  let quads;
  try {
    quads = await cdpSession(tabId, sessionId, "DOM.getContentQuads", { backendNodeId });
  } catch (e) {
    onError?.(e);
    return null;
  }
  const q = quads?.quads?.[0];
  if (!q || q.length < 8) return null;
  const x = (q[0] + q[2] + q[4] + q[6]) / 4;
  const y = (q[1] + q[3] + q[5] + q[7]) / 4;
  const xs = [q[0], q[2], q[4], q[6]];
  const ys = [q[1], q[3], q[5], q[7]];
  const box = [
    Math.round(Math.min(...xs)),
    Math.round(Math.min(...ys)),
    Math.round(Math.max(...xs) - Math.min(...xs)),
    Math.round(Math.max(...ys) - Math.min(...ys)),
  ];
  return { x: Math.round(x), y: Math.round(y), box };
}

async function cdpFrameOwnerChain(tabId, backendNodeId, { sessionId = null } = {}) {
  const send = (m, p) => cdpSession(tabId, sessionId, m, p);
  const out = [];
  const treeP = send("Page.getFrameTree").catch(() => null);
  try {
    const o = await send("DOM.resolveNode", { backendNodeId });
    const de = await send("Runtime.callFunctionOn", {
      objectId: o.object.objectId,
      functionDeclaration: "function(){return this.ownerDocument.documentElement}",
    });
    if (!de?.result?.objectId) return out;

    const d = await send("DOM.describeNode", { objectId: de.result.objectId });
    let frameId = d?.node?.frameId;
    if (!frameId) return out;

    const tree = await treeP;
    const parentOf = new Map();
    (function walk(t, parent) {
      if (!t?.frame) return;
      parentOf.set(t.frame.id, parent);
      for (const c of t.childFrames || []) walk(c, t.frame.id);
    })(tree?.frameTree, null);

    const chain = [];
    for (let i = 0, f = frameId; i < 20 && f && parentOf.get(f); i++) {
      chain.push(f);
      f = parentOf.get(f);
    }
    const owners = await Promise.all(
      chain.map((f) => send("DOM.getFrameOwner", { frameId: f }).catch(() => null))
    );
    for (const own of owners) if (own?.backendNodeId) out.push(own.backendNodeId);
  } catch {}
  return out;
}

async function cdpHitCheck(tabId, backendNodeId, x, y, ctx = null, { sessionId = null } = {}) {
  const send = (m, p) => cdpSession(tabId, sessionId, m, p);
  if (ctx?.mark) {
    return await cdpProbeHit(tabId, ctx.mark, x, y, { sessionId });
  }
  const mark = "h" + Math.random().toString(36).slice(2, 10);
  let marked = false;
  let ownerMarked = false;
  try {
    const markTarget = send("DOM.resolveNode", { backendNodeId }).then((o) =>
      send("Runtime.callFunctionOn", {
        objectId: o.object.objectId,
        returnByValue: true,
        arguments: [{ value: mark }],
        functionDeclaration: `function(m){
          this.setAttribute("data-aic-hit", m);
          this.__aicMark = m;
          if (!this.__aicSeen) {
            this.__aicSeen = (e) => {
              try { __aicHit(JSON.stringify({ mark: this.__aicMark, type: e.type })); } catch (err) {}
            };
            for (const t of ["pointerdown", "mousedown", "click"]) {
              this.addEventListener(t, this.__aicSeen, true);
            }
          }
          return true;
        }`,
      })
    );
    const [put, owners] = await Promise.all([
      markTarget,
      cdpFrameOwnerChain(tabId, backendNodeId, { sessionId }),
    ]);
    marked = put?.result?.value === true;

    const ownerPuts = await Promise.all(
      owners.map((owner) =>
        send("DOM.resolveNode", { backendNodeId: owner })
          .then((r) =>
            send("Runtime.callFunctionOn", {
              objectId: r.object.objectId,
              arguments: [{ value: mark }],
              functionDeclaration: `function(m){ this.setAttribute("data-aic-hit", m); }`,
            }).then(() => true)
          )
          .catch(() => false)
      )
    );
    ownerMarked = ownerPuts.some(Boolean);

    if (ctx) ctx.mark = marked ? mark : null;
    return await cdpProbeHit(tabId, mark, x, y, { sessionId });
  } catch (e) {
    return { ok: false, kind: "nohit", why: `命中测试没做成：${String(e?.message || e).slice(0, 80)}`, blocker: null };
  } finally {
    if ((marked || ownerMarked) && !ctx?.mark) await cdpClearHit(tabId, mark, { sessionId });
  }
}

async function cdpProbeHit(tabId, mark, x, y, { sessionId = null } = {}) {
  const probe = await cdpSession(tabId, sessionId, "Runtime.evaluate", {
    returnByValue: true,
    expression: `(() => {
      const X = ${Math.round(x)}, Y = ${Math.round(y)};
      let e = document.elementFromPoint(X, Y);
      if (!e) return { none: true };
      // 穿进 shadow root：宿主元素挡在外面，不下探就永远命中不到影子里的东西
      for (let i = 0; i < 20 && e && e.shadowRoot; i++) {
        const inner = e.shadowRoot.elementFromPoint(X, Y);
        if (!inner || inner === e) break;
        e = inner;
      }
      const owner = e.closest ? e.closest('[data-aic-hit]') : null;
      const attrs = [];
      for (const k of ["id", "class", "role", "aria-label"]) {
        const v = e.getAttribute && e.getAttribute(k);
        if (v) attrs.push(k + '="' + String(v).slice(0, 40) + '"');
      }
      let gotMark = owner ? owner.getAttribute("data-aic-hit") : null;
      if (!gotMark) {
        try {
          const lbl = e.closest ? e.closest("label") : null;
          if (lbl) {
            let ctl = lbl.control || null;
            if (!ctl) {
              const forId = lbl.htmlFor || (lbl.getAttribute && lbl.getAttribute("for"));
              if (forId && document.getElementById) ctl = document.getElementById(forId);
            }
            if (ctl && ctl.getAttribute) gotMark = ctl.getAttribute("data-aic-hit") || null;
          }
        } catch {}
      }
      let fixed = false;
      let coversVp = false;
      let busy = false;
      if (!gotMark) {
        try {
          const vw = innerWidth || 0, vh = innerHeight || 0;
          const rb = e.getBoundingClientRect ? e.getBoundingClientRect() : null;
          if (rb && vw > 0 && vh > 0 && rb.width * rb.height >= vw * vh * 0.8) coversVp = true;
          for (let n = e, g = 0; n && n.nodeType === 1 && g < 20; n = n.parentElement, g++) {
            const pos = getComputedStyle(n).position;
            if (pos === "fixed" || pos === "sticky") { fixed = true; break; }
          }
          const busyEl = e.closest ? e.closest('[aria-busy="true"], [role="progressbar"]') : null;
          if (busyEl) {
            const bs = getComputedStyle(busyEl);
            busy = bs.display !== "none" && bs.visibility !== "hidden" && String(bs.opacity) !== "0";
          }
        } catch {}
      }
      return {
        mark: gotMark,
        desc: "<" + e.tagName.toLowerCase() + (attrs.length ? " " + attrs.join(" ") : "") + ">",
        fixed,
        coversVp,
        busy,
      };
    })()`,
  }).catch(() => null);
  const v = probe?.result?.value;
  if (!v) return { ok: false, kind: "nohit", why: "页面没有回答命中测试（可能刚刚导航走了）", blocker: null };
  if (v.none) return { ok: false, kind: "nohit", why: "这个位置上没有任何节点", blocker: null };
  if (v.mark === mark) return { ok: true };
  return {
    ok: false,
    kind: "occluded",
    why: "被别的元素压在上面",
    blocker: v.desc || null,
    blockerFixed: !!v.fixed,
    blockerCoversVp: !!v.coversVp,
    blockerBusy: !!v.busy,
  };
}

async function cdpPointInfo(tabId, x, y) {
  const r = await cdp(tabId, "Runtime.evaluate", {
    returnByValue: true,
    expression: `(() => { /* __AIC_POINT__ */
      const X = ${Math.round(x)}, Y = ${Math.round(y)};
      const vw = innerWidth || 0, vh = innerHeight || 0;
      if (!(X >= 0 && Y >= 0 && X < vw && Y < vh)) return { outside: true, vw, vh };
      let e = document.elementFromPoint(X, Y);
      // 穿进 shadow root：宿主元素挡在外面，不下探就永远说不出影子里那个是谁
      for (let i = 0; i < 20 && e && e.shadowRoot; i++) {
        const inner = e.shadowRoot.elementFromPoint(X, Y);
        if (!inner || inner === e) break;
        e = inner;
      }
      if (!e) return { ok: true, hit: "(空)", vw, vh };
      const attrs = [];
      for (const k of ["id", "class", "role", "aria-label"]) {
        const v = e.getAttribute && e.getAttribute(k);
        if (v) attrs.push(k + '="' + String(v).slice(0, 40) + '"');
      }
      const t = String(e.innerText || e.textContent || "").trim().replace(/\\s+/g, " ").slice(0, 40);
      return {
        ok: true,
        hit: "<" + e.tagName.toLowerCase() + (attrs.length ? " " + attrs.join(" ") : "") + ">" + (t ? " " + t : ""),
        vw, vh,
      };
    })()`,
  }).catch(() => null);
  const v = r?.result?.value;
  if (!v) return null;
  if (v.outside) {
    return {
      error:
        `坐标 (${Math.round(x)}, ${Math.round(y)}) 落在视口之外（视口 ${v.vw}×${v.vh}），点下去不会有任何效果。` +
        `先 browser_scroll 滚到目标位置，或者改用 browser_read_page 拿 ref 来点（推荐，ref 会自动滚动并检查遮挡）。`,
    };
  }
  return { ok: true, hit: v.hit };
}

async function cdpClearHit(tabId, mark, { sessionId = null } = {}) {
  if (!mark) return;
  hitReports.delete(tabId);
  await cdpSession(tabId, sessionId, "Runtime.evaluate", {
    expression: `document.querySelectorAll('[data-aic-hit="${mark}"]').forEach(e => {
      e.removeAttribute('data-aic-hit');
      if (e.__aicSeen) {
        for (const t of ["pointerdown", "mousedown", "click"]) e.removeEventListener(t, e.__aicSeen, true);
        delete e.__aicSeen;
        delete e.__aicMark;
      }
    })`,
  }).catch(() => {});
}

function isTransientLoaderText(str) {
  return /\b(?:el-loading-mask|el-loading-spinner|ant-spin|ant-spin-spinning|loading-mask|loading-spinner)\b|aria-busy=["']?true/i.test(
    String(str || "")
  );
}

async function cdpResolveNode(tabId, handle, { force = false, label = null, preSettledCenter = null } = {}) {
  const h = typeof handle === "number" ? { backendNodeId: handle, targetId: null } : handle;
  const backendNodeId = h.backendNodeId;
  const shown = label || nodeRefOf(backendNodeId, h.targetId);
  const { sessionId, ownerBackendNodeId } = await nodeSendTarget(tabId, h, shown);
  const send = (m, p) => cdpSession(tabId, sessionId, m, p);
  const [nodeRes, axRes] = await Promise.all([
    send("DOM.describeNode", { backendNodeId }).catch(() => null),
    send("Accessibility.getPartialAXTree", { backendNodeId, fetchRelatives: false }).catch(() => null),
    sessionId ? send("Runtime.addBinding", { name: HIT_BINDING }).catch(() => {}) : null,
  ]);
  if (!nodeRes) {
    throw new Error(
      `${shown} 指向的元素已经不在页面上了（多半是页面导航或那一块被重新渲染过）。重新 browser_find 或 browser_read_page。`
    );
  }
  const node = nodeRes.node;
  const tag = String(node?.nodeName || "").toLowerCase();
  let name = cdpNodeLabel(node);
  if (!name) {
    const n = (axRes?.nodes || []).find((x) => !x.ignored) || (axRes?.nodes || [])[0];
    name = String(n?.name?.value || "").slice(0, 80);
  }

  let c = null;
  let vp = null;
  let scrolledToCenter = false;
  const SLIVER_MIN_PX = 6;
  const isSliver = (p, v) => {
    if (!p?.box || !v) return false;
    const [bx, by, bw, bh] = p.box;
    if (bx < 0 && bx + bw > 0 && bx + bw < SLIVER_MIN_PX) return true;
    if (bx < v.w && bx + bw > v.w && v.w - bx < SLIVER_MIN_PX) return true;
    if (by < 0 && by + bh > 0 && by + bh < SLIVER_MIN_PX) return true;
    if (by < v.h && by + bh > v.h && v.h - by < SLIVER_MIN_PX) return true;
    return false;
  };
  const scrollToCenter = async () => {
    if (ownerBackendNodeId != null) {
      await cdp(tabId, "DOM.scrollIntoViewIfNeeded", { backendNodeId: ownerBackendNodeId }).catch(() => {});
    }
    try {
      const o = await send("DOM.resolveNode", { backendNodeId });
      await send("Runtime.callFunctionOn", {
        objectId: o.object.objectId,
        functionDeclaration:
          "function(){this.scrollIntoView({block:'center',inline:'center',behavior:'instant'})}",
      });
    } catch {}
    scrolledToCenter = true;
  };
  const settleCoords = async (pt) => {
    await new Promise((s) => setTimeout(s, SETTLE_GAP_MS));
    const again = await cdpCenter(tabId, backendNodeId, { sessionId });
    if (again && (Math.abs(again.x - pt.x) > 2 || Math.abs(again.y - pt.y) > 2)) {
      await new Promise((s) => setTimeout(s, SETTLE_GAP_MS));
      const third = await cdpCenter(tabId, backendNodeId, { sessionId });
      if (third && (Math.abs(third.x - again.x) > 2 || Math.abs(third.y - again.y) > 2)) {
        throw new Error(
          `不可操作（moving）：${shown} <${tag}> ${name} 一直在动` +
            `（${pt.x},${pt.y} → ${again.x},${again.y} → ${third.x},${third.y}）。` +
            `坐标要经几次进程往返才变成真的点击，现在下发多半打在别的元素上，所以直接报错而不是拿过期坐标点下去。` +
            `等它停下来：用 browser_wait_for 的 js 参数等一个明确条件，或等动画/懒加载结束。确需强行下发传 force:true。`
        );
      }
      return third || again;
    }
    return again || pt;
  };
  if (force) {
    await send("DOM.scrollIntoViewIfNeeded", { backendNodeId }).catch(() => {});
    c = await cdpCenter(tabId, backendNodeId, { sessionId });
  } else if (preSettledCenter) {
    c = preSettledCenter;
  } else {
    await send("DOM.scrollIntoViewIfNeeded", { backendNodeId }).catch(() => {});
    const [probe, vpNow] = await Promise.all([
      cdpCenter(tabId, backendNodeId, { sessionId }),
      cdpViewport(tabId, { sessionId }),
    ]);
    vp = vpNow;
    const inViewport = !vp || (probe && probe.x >= 0 && probe.y >= 0 && probe.x < vp.w && probe.y < vp.h);
    if (probe && (!inViewport || isSliver(probe, vp))) {
      await scrollToCenter();
      c = await cdpCenter(tabId, backendNodeId, { sessionId });
    } else {
      c = probe;
    }
  }
  if (!c) {
    if (force) throw new Error(`${shown} <${tag}> 渲染不出任何矩形，连 force 也没有坐标可下发。`);
    throw new Error(
      `不可操作（invisible）：${shown} <${tag}> ${name} 在页面上渲染不出矩形——` +
        `display:none、尺寸为 0、或者被祖先容器整个裁掉了。先把承载它的容器展开/滚出来，再重新定位。`
    );
  }
  if (!force && !preSettledCenter) {
    c = await settleCoords(c);
  }

  const hitCtx = { sessionId };
  const tryInsetPoints = async () => {
    if (!c.box) return null;
    if (!vp) vp = await cdpViewport(tabId, { sessionId });
    const [bx, by, bw, bh] = c.box;
    const ix0 = Math.max(0, bx);
    const iy0 = Math.max(0, by);
    const ix1 = vp ? Math.min(vp.w, bx + bw) : bx + bw;
    const iy1 = vp ? Math.min(vp.h, by + bh) : by + bh;
    if (ix1 - ix0 < 6 || iy1 - iy0 < 6) return null;
    const mx = (ix0 + ix1) / 2;
    const my = (iy0 + iy1) / 2;
    const dx = Math.max(1, (ix1 - ix0) / 4);
    const dy = Math.max(1, (iy1 - iy0) / 4);
    for (const [px, py] of [
      [mx - dx, my - dy],
      [mx + dx, my - dy],
      [mx - dx, my + dy],
      [mx + dx, my + dy],
    ]) {
      const rx = Math.round(px);
      const ry = Math.round(py);
      if (rx === c.x && ry === c.y) continue;
      const ptHit = await cdpHitCheck(tabId, backendNodeId, rx, ry, hitCtx, { sessionId });
      if (ptHit.ok) return { hit: ptHit, x: rx, y: ry };
    }
    return null;
  };
  try {
    let hit = force ? { ok: true } : await cdpHitCheck(tabId, backendNodeId, c.x, c.y, hitCtx, { sessionId });
    if (!force && !hit.ok && hit.kind !== "nohit" && isTransientLoaderText(hit.blocker)) {
      for (let lr = 0; lr < 2 && !hit.ok && hit.kind !== "nohit" && isTransientLoaderText(hit.blocker); lr++) {
        await new Promise((s) => setTimeout(s, 250));
        hit = await cdpHitCheck(tabId, backendNodeId, c.x, c.y, hitCtx, { sessionId });
      }
    } else if (!force && !hit.ok && hit.kind !== "nohit" && hit.blockerBusy) {
      for (const waitMs of [60, 120, 180, 240]) {
        if (hit.ok || hit.kind === "nohit" || !hit.blockerBusy) break;
        await new Promise((s) => setTimeout(s, waitMs));
        hit = await cdpHitCheck(tabId, backendNodeId, c.x, c.y, hitCtx, { sessionId });
      }
    }
    if (!force && !hit.ok && hit.kind === "occluded" && !hit.blockerCoversVp && !isTransientLoaderText(hit.blocker)) {
      const alt = await tryInsetPoints();
      if (alt) {
        c = { ...c, x: alt.x, y: alt.y };
        hit = alt.hit;
      }
    }
    if (!force && !hit.ok && !scrolledToCenter) {
      if (!vp) vp = await cdpViewport(tabId, { sessionId });
      const nearEdge = !!vp && (c.x < 80 || c.y < 80 || c.x > vp.w - 80 || c.y > vp.h - 80);
      const canRescue =
        hit.kind === "nohit" ||
        (hit.kind === "occluded" && !hit.blockerCoversVp && !isTransientLoaderText(hit.blocker) && (hit.blockerFixed || nearEdge));
      if (canRescue) {
        if (hitCtx.mark) {
          await cdpClearHit(tabId, hitCtx.mark, { sessionId }).catch(() => {});
          hitCtx.mark = null;
        }
        await scrollToCenter();
        const c2 = await cdpCenter(tabId, backendNodeId, { sessionId });
        if (c2 && (Math.abs(c2.x - c.x) > 1 || Math.abs(c2.y - c.y) > 1)) {
          c = await settleCoords(c2);
          hit = await cdpHitCheck(tabId, backendNodeId, c.x, c.y, hitCtx, { sessionId });
          if (!hit.ok && hit.kind === "occluded" && !hit.blockerCoversVp && !isTransientLoaderText(hit.blocker)) {
            const alt = await tryInsetPoints();
            if (alt) {
              c = { ...c, x: alt.x, y: alt.y };
              hit = alt.hit;
            }
          }
        }
      }
    }
    if (!hit.ok && hit.kind === "nohit") {
      if (!vp) vp = await cdpViewport(tabId, { sessionId });
      const outside = vp && (c.x < 0 || c.y < 0 || c.x >= vp.w || c.y >= vp.h);
      throw new Error(
        `不可操作（offscreen）：${shown} <${tag}> ${name} 算出来的落点是 (${c.x}, ${c.y})，` +
          (outside
            ? `而视口只有 ${vp.w}×${vp.h}——它在可视区之外，已经替它滚过仍然到不了` +
              (sessionId
                ? `（多半是承载它的 iframe 或容器自身滚不动）。先 browser_scroll 把对应容器滚进来。`
                : `（多半是浏览器窗口太矮，或者它在一个自身滚不动的容器里）。把 Chrome 窗口调大，或先 browser_scroll 把它所在的区域滚进来。`)
            : `那个位置上没有任何节点——多半是它被祖先容器裁掉了，或者刚好压在一个不接收命中的区域上。`) +
          `确需强行下发传 force:true。`
      );
    }
    if (!hit.ok) {
      throw new Error(
        `不可操作（occluded）：${shown} <${tag}> ${name} 在 (${c.x}, ${c.y}) 处${hit.why}` +
          (hit.blocker ? `——挡住它的是 ${hit.blocker}` : "") +
          `。点下去打的是它而不是目标。先把遮挡物关掉（cookie 横幅、浮层遮罩、置顶导航都是常见的），` +
          `或滚动一下让目标离开被压住的位置。确需强行下发传 force:true。`
      );
    }
    if (!force && ownerBackendNodeId != null) {
      const oc = await cdpCenter(tabId, ownerBackendNodeId);
      let ohit = oc ? await cdpHitCheck(tabId, ownerBackendNodeId, oc.x, oc.y) : null;
      if (oc && ohit && !ohit.ok && ohit.kind !== "nohit" && isTransientLoaderText(ohit.blocker)) {
        for (let lr = 0; lr < 2 && ohit && !ohit.ok && ohit.kind !== "nohit" && isTransientLoaderText(ohit.blocker); lr++) {
          await new Promise((s) => setTimeout(s, 250));
          ohit = await cdpHitCheck(tabId, ownerBackendNodeId, oc.x, oc.y);
        }
      }
      if (oc && ohit && !ohit.ok && ohit.kind !== "nohit") {
        throw new Error(
          `不可操作（occluded）：${shown} <${tag}> ${name} 本身在那个跨进程 iframe 里没被挡，` +
            `但**承载它的那个 iframe 被父页面挡住了**（父页面 (${oc.x}, ${oc.y}) 处${ohit.why}` +
            (ohit.blocker ? `——挡住它的是 ${ohit.blocker}` : "") +
            `）。真人在这一页上点不到它，所以这里也不点。先把父页面上的遮挡物关掉。` +
            `确需强行下发传 force:true。`
        );
      }
    }
    return {
      x: c.x,
      y: c.y,
      box: c.box,
      tag,
      name,
      backendNodeId,
      via: "cdp",
      sessionId,
      hitCtx,
      scrolled: scrolledToCenter || undefined,
      forced: force || undefined,
      hitCheck: hit.ok ? "命中目标" : undefined,
    };
  } catch (e) {
    if (hitCtx.mark) await cdpClearHit(tabId, hitCtx.mark, { sessionId }).catch(() => {});
    throw e;
  }
}

function roleSelector(role) {
  const r = String(role || "").toLowerCase();
  const map = {
    button: 'button, [role="button"], input[type="button"], input[type="submit"], input[type="reset"]',
    link: 'a[href], [role="link"]',
    textbox: 'input[type="text"], input[type="search"], input[type="email"], input[type="tel"], input[type="url"], input[type="password"], input:not([type]), textarea, [role="textbox"], [contenteditable]:not([contenteditable="false"])',
    checkbox: 'input[type="checkbox"], [role="checkbox"]',
    radio: 'input[type="radio"], [role="radio"]',
    combobox: 'select, [role="combobox"], [role="listbox"]',
    heading: "h1, h2, h3, h4, h5, h6, [role=\"heading\"]",
    image: 'img, [role="img"]',
    tab: '[role="tab"]',
    menuitem: '[role="menuitem"]',
  };
  return map[r] || `[role="${r.replace(/["\\]/g, "")}"]`;
}

async function clickVerifiedNode(tabId, backendNodeId, x, y, opts = {}, hitCtx = null) {
  const mark = hitCtx?.mark || null;
  const sessionId = hitCtx?.sessionId || null;
  hitReports.delete(tabId);
  const navBefore = lastNav.get(tabId) || 0;
  const sentAt = Date.now();

  let after = null;
  let seen = [];
  let cleared = false;
  try {
    await clickAt(tabId, x, y, { ...opts, sessionId });

    after = await cdpHitCheck(tabId, backendNodeId, x, y, hitCtx, { sessionId }).catch(() => null);
    const usedMark = hitCtx?.mark || mark;
    seen = (hitReports.get(tabId) || []).filter((r) => r.mark && r.mark === usedMark);
    await cdpClearHit(tabId, usedMark, { sessionId });
    cleared = true;
  } finally {
    if (!cleared) {
      const m = hitCtx?.mark || mark;
      if (m) await cdpClearHit(tabId, m, { sessionId }).catch(() => {});
    }
  }

  const kinds = [...new Set(seen.map((r) => r.type))];
  if (kinds.length) {
    const leftClick = (opts.button || "left") === "left";
    if (leftClick && !kinds.includes("click") && (kinds.includes("mousedown") || kinds.includes("pointerdown"))) {
      if ((lastNav.get(tabId) || 0) > navBefore) return markEventsSeen({ verified: "hit", verifyNote: "这一下之后页面导航了。" });
      return markEventsSeen({ verified: "hit", verifyNote: "只观测到按下落在目标上，没看到合成的 click（页面可能在捕获阶段拦掉了它）。" });
    }
    return markEventsSeen({ verified: "hit" });
  }

  {
    const ate = await shieldAteSince(tabId, sessionId, sentAt - 50);
    if (ate) throw shieldAteError(ate);
  }

  if (after?.ok) return { verified: "hit" };
  if ((lastNav.get(tabId) || 0) > navBefore) {
    return { verified: "navigated", verifyNote: "这一下之后主框架导航了——页面被这次点击带走了。" };
  }
  if (!after) return { verified: "unknown", verifyNote: "这一下之后页面变了，验不了实际命中的是谁。" };
  return {
    verified: "moved",
    verifyNote:
      `没有观测到事件落在目标上，而且下发之后 (${x}, ${y}) 这个点上已经是${after.blocker || "别的东西"}了。` +
      `多半是这一下触发了页面重排或弹出了浮层——这不代表点空了，但也没法确认打中的就是目标。`,
  };
}

function redactIfSecret(info, v) {
  if (!info?.secret) return v;
  return `（${String(v ?? "").length} 字符，值已隐去）`;
}

async function cdpElementInfo(tabId, backendNodeId, { sessionId = null } = {}) {
  const send = (m, p) => cdpSession(tabId, sessionId, m, p);
  const o = await send("DOM.resolveNode", { backendNodeId });
  const r = await send("Runtime.callFunctionOn", {
    objectId: o.object.objectId,
    returnByValue: true,
    functionDeclaration: `function(){
      const tag = this.tagName ? this.tagName.toLowerCase() : "";
      const type = (this.getAttribute && (this.getAttribute("type")||"")).toLowerCase();
      const ac = (this.getAttribute && (this.getAttribute("autocomplete")||"")).toLowerCase();
      // 凭据判据。**这是 pageAgent 里 isSecretField 的第二份**（那边有为什么没法共用
      // 一个函数的说明），口径必须一模一样：
      //   · type=hidden 也算——CSRF token、OAuth 的 state/code、会话标识都装在隐藏域里。
      //     以前这一份漏了它，于是同一个字段在 read_page 里打了码、在 browser_set 的
      //     回读里原样返回。
      //   · autocomplete 那串是**同一份源文**（SW 里的 SECRET_AC_RE_SRC 拼进来的），
      //     不再各写各的：以前这一份不加边界、那一份加，同一个 autocomplete 值
      //     在两条路上可以给出不同答案。
      const secret =
        type === "password" || type === "hidden" ||
        new RegExp(${JSON.stringify(SECRET_AC_RE_SRC)}).test(ac.replace(/\s+/g, " "));
      let kind = "text";
      if (tag === "select") kind = "select";
      else if (tag === "textarea") kind = "text";
      else if (tag === "input") {
        if (type === "checkbox") kind = "checkbox";
        else if (type === "radio") kind = "radio";
        else if (type === "file") kind = "file";
        else if (["date","time","datetime-local","month","week","color","range"].includes(type)) kind = "special";
        else kind = "text";
      } else if (this.isContentEditable) kind = "contenteditable";
      else kind = "other";
      // ARIA 控件（span role=switch / div role=checkbox 这一类）没有 value，
      // 只有 aria-checked / aria-pressed，状态是点出来的。走兜底那条设值路
      // 只会在 span 上挂个没人读的属性、回读还对得上，于是报假成功。
      // 原生分支在前，所以 input[type=checkbox][role=switch] 仍按原生 checkbox 走。
      const role = (this.getAttribute && (this.getAttribute("role")||"")).toLowerCase();
      const ariaChecked = this.getAttribute ? this.getAttribute("aria-checked") : null;
      const ariaPressed = this.getAttribute ? this.getAttribute("aria-pressed") : null;
      const CHECK_ROLES = ["switch","checkbox","radio","menuitemcheckbox","menuitemradio","option","treeitem"];
      const toggleAttr = (ariaChecked !== null || CHECK_ROLES.includes(role)) ? "aria-checked" : "aria-pressed";
      if (kind === "other" && (CHECK_ROLES.includes(role) || ariaPressed !== null)) kind = "aria-toggle";
      // 兜底分支（设 value + 派事件）只对**真有 value 属性**的元素成立。裸 <span>/<div>/<label>
      // 上赋值是新建一个同名的自有属性，回读当然一致——那正是假成功的来源。自定义元素
      // （原型链上真定义了 value 的 web component）不受影响，照旧走兜底
      let hasValueProp = false;
      for (let p = Object.getPrototypeOf(this); p && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
        if (Object.getOwnPropertyDescriptor(p, "value")) { hasValueProp = true; break; }
      }
      // <label> 最容易被当成控件本身传进来（browser_find 按可访问名命中的常常是 label）。
      // 报错时直接说出它关联的是哪个控件，比让人回去重新找一遍有用
      const ctl = tag === "label" && this.control ? this.control : null;
      const controlHint = ctl
        ? "<" + ctl.tagName.toLowerCase() + (ctl.type ? " type=" + ctl.type : "") +
          (ctl.id ? ' id="' + ctl.id + '"' : "") + (ctl.multiple ? " multiple" : "") + ">"
        : "";
      return {
        tag, type, kind, secret,
        role, ariaChecked, ariaPressed, toggleAttr,
        toggleState: toggleAttr === "aria-checked" ? ariaChecked : ariaPressed,
        toggleRadio: role === "radio" || role === "menuitemradio",
        hasValueProp, controlHint,
        multiple: tag === "select" ? !!this.multiple : undefined,
        value: kind === "contenteditable" ? (this.textContent||"") : (typeof this.value === "string" ? this.value : ""),
        checked: !!this.checked,
        disabled: !!this.disabled || this.getAttribute("aria-disabled") === "true",
        readOnly: !!this.readOnly,
        required: !!this.required,
        options: tag === "select"
          ? Array.from(this.options).map((o, i) => ({ i, value: o.value, label: (o.textContent||"").trim(), selected: o.selected, disabled: o.disabled }))
          : undefined,
        min: this.min, max: this.max, step: this.step,
      };
    }`,
  });
  return r?.result?.value || { kind: "other", probeError: cdpExceptionText(r) || undefined };
}

async function cdpSetValue(tabId, backendNodeId, value, kind, { sessionId = null, secret = false } = {}) {
  const send = (m, p) => cdpSession(tabId, sessionId, m, p);
  const o = await send("DOM.resolveNode", { backendNodeId });
  const r = await send("Runtime.callFunctionOn", {
    objectId: o.object.objectId,
    returnByValue: true,
    arguments: [
      { value: Array.isArray(value) ? value.map(String) : String(value) },
      { value: kind },
      { value: !!secret },
    ],
    functionDeclaration: `function(v, kind, isSecret){
      if (this.disabled) return { error: "这个控件是 disabled 的，设不进去（页面上也点不了）。先让它可用，或换一个。" };
      if (this.readOnly) return { error: "这个控件是 readonly 的，设不进去。" };
      const fire = () => {
        // 受控组件（React/Vue）把 value 记在自己的 state 里，直接赋值绕过了它们的 setter。
        // 用原生 setter 写进去再派事件，才是它们认的那条路
        this.dispatchEvent(new Event("input", { bubbles: true }));
        this.dispatchEvent(new Event("change", { bubbles: true }));
      };
      if (kind === "select") {
        const opts = Array.from(this.options);
        // 多选：一次给一组值，**这一组就是最终选中集**（不是往上追加）。
        // 老实现只认单值、每次都写 selectedIndex，于是第二次调用把第一次的选择冲掉，
        // 多选下拉压根选不出两个来
        const wants = Array.isArray(v) ? v : [v];
        if (!this.multiple && wants.length > 1) {
          return { error: "这是单选 <select>（没有 multiple），一次只能给一个值，收到 " + wants.length + " 个。" };
        }
        const idx = [];
        for (const w of wants) {
          let i = opts.findIndex(o => o.value === w);
          if (i < 0) i = opts.findIndex(o => (o.textContent||"").trim() === w);
          if (i < 0) i = opts.findIndex(o => (o.textContent||"").trim().includes(w));
          if (i < 0 && /^\\d+$/.test(w) && Number(w) < opts.length) i = Number(w);
          if (i < 0) {
            const shownW = isSecret ? "[REDACTED]" : JSON.stringify(w);
            return { error: "选项里没有 " + shownW + "。现有选项：" +
              JSON.stringify(opts.map(o => ({ value: o.value, label: (o.textContent||"").trim() })).slice(0, 30)) +
              "。value、显示文本、或序号都可以，但必须对得上。" };
          }
          if (opts[i].disabled) {
            const shownW = isSecret ? "[REDACTED]" : JSON.stringify(w);
            return { error: "选项 " + shownW + " 是 disabled 的，选不了。" };
          }
          idx.push(i);
        }
        if (this.multiple) {
          opts.forEach(o => { o.selected = false; });
          idx.forEach(i => { opts[i].selected = true; });
          fire();
          const sel = Array.from(this.selectedOptions);
          return {
            ok: sel.length === idx.length && idx.every(i => opts[i].selected),
            multiple: true,
            values: sel.map(o => o.value),
            labels: sel.map(o => (o.textContent||"").trim()),
            indexes: idx,
          };
        }
        this.selectedIndex = idx[0];
        fire();
        return { ok: this.value === opts[idx[0]].value, value: this.value, label: (opts[idx[0]].textContent||"").trim(), index: idx[0] };
      }
      if (kind === "contenteditable") {
        try { if (typeof this.focus === "function") this.focus({ preventScroll: true }); } catch (e) {}
        this.textContent = String(v);
        fire();
        const ceBack = String(this.textContent || "");
        return { ok: ceBack === String(v), value: ceBack };
      }
      try { if (typeof this.focus === "function") this.focus({ preventScroll: true }); } catch (e) {}
      const before = typeof this.value === "string" ? this.value : "";
      const proto = Object.getPrototypeOf(this);
      const desc = Object.getOwnPropertyDescriptor(proto, "value");
      if (desc && desc.set) desc.set.call(this, v); else this.value = v;
      try { if (this._valueTracker) this._valueTracker.setValue(before); } catch (e) {}
      fire();
      const back = typeof this.value === "string" ? this.value : "";
      if (back !== v) {
        // 原生控件拒绝一个不合法的值时会把自己**清空**。不还原的话，一次失败的
        // 尝试就把之前填好的值抹掉了——报错是对的，顺手毁掉数据不对
        if (before !== back) {
          if (desc && desc.set) desc.set.call(this, before); else this.value = before;
          try { if (this._valueTracker) this._valueTracker.setValue(back); } catch (e) {}
          fire();
        }
        const shownV = isSecret ? "[REDACTED]" : JSON.stringify(v);
        const shownBack = isSecret ? "[REDACTED]" : JSON.stringify(back);
        const shownBefore = isSecret ? "[REDACTED]" : JSON.stringify(before);
        // 原生控件会拒绝不合法的值（日期格式不对、range 超界、color 不是 #rrggbb），
        // 表现是**静悄悄地保持原值**。回读不一致就必须报出来
        return { error: "设成 " + shownV + " 之后回读到的是 " + shownBack +
          "——这个控件不接受这个值。" +
          (this.type ? "它是 <input type=" + this.type + ">" : "") +
          (this.min || this.max ? "，允许范围 " + (this.min||"?") + " ~ " + (this.max||"?") : "") +
          "。日期要 YYYY-MM-DD、时间要 HH:MM、颜色要 #rrggbb。" +
          (before !== back ? "（原来的值 " + shownBefore + " 已还原，没被这次尝试冲掉）" : "") };
      }
      return { ok: true, value: back };
    }`,
  });
  if (r?.result?.value) return r.result.value;
  const ex = cdpExceptionText(r);
  if (ex) throw new Error(`设值时页面里抛了异常：${ex}`);
  return { error: "设值时页面没有返回结果，可能刚刚导航过。" };
}

function cdpExceptionText(r) {
  const d = r?.exceptionDetails;
  if (!d) return null;
  const s = d.exception?.description || d.exception?.value || d.text || "";
  return String(s).split("\n")[0].slice(0, 300) || null;
}

const FIND_SCROLLER_SRC = `
  const CAN = (s) => /auto|scroll|overlay/.test(s);
  const root = document.scrollingElement || document.documentElement;
  let box = null;
  for (let n = el; n && n !== root; n = n.parentElement) {
    const cs = getComputedStyle(n);
    const vy = n.scrollHeight > n.clientHeight + 1 && CAN(cs.overflowY);
    const vx = n.scrollWidth > n.clientWidth + 1 && CAN(cs.overflowX);
    if ((dy && vy) || (dx && vx) || (!dx && !dy && (vy || vx))) { box = n; break; }
  }
  const target = box || root;`;

async function scrollTarget(tabId, { direction, amount, ref, selector }) {
  const d = Number(amount);
  if (!Number.isFinite(d) || d < 0) throw new Error(`amount 得是非负数字，收到 ${JSON.stringify(amount)}`);
  const delta = { down: [0, d], up: [0, -d], right: [d, 0], left: [-d, 0] }[direction];
  if (!delta) throw new Error("direction 只能是 up/down/left/right");
  const intoView = d === 0;
  const [dx, dy] = intoView ? [0, 0] : delta;

  let bridged = null;
  let sessionId = null;
  let objectId = null;
  let held = null;
  try {
    if (ref) {
      bridged = await handleFromRef(tabId, ref);
      held = bridged.held || (bridged.handle.targetId ? await holdOopifSessions(tabId) : null);
      ({ sessionId } = await nodeSendTarget(tabId, bridged.handle, ref));
      const o = await cdpSession(tabId, sessionId, "DOM.resolveNode", { backendNodeId: bridged.handle.backendNodeId });
      objectId = o?.object?.objectId;
      if (!objectId) throw new Error(`${ref} 解析不出节点，什么都没滚。重新 browser_read_page 或 browser_find。`);
    } else {
      const r = await cdp(tabId, "Runtime.evaluate", { expression: `document.querySelector(${JSON.stringify(String(selector))})` });
      objectId = r?.result?.objectId;
      if (!objectId) throw new Error(`selector ${JSON.stringify(selector)} 在这一页上没匹配到元素，什么都没滚。`);
    }
    const send = (m, p) => cdpSession(tabId, sessionId, m, p);
    const call = (fn) =>
      send("Runtime.callFunctionOn", {
        objectId,
        returnByValue: true,
        arguments: [{ value: dx }, { value: dy }, { value: intoView }],
        functionDeclaration: fn,
      }).then((r) => r?.result?.value ?? null);

    const doIt = await call(`function(dx, dy, intoView){
      const el = this;${FIND_SCROLLER_SRC}
      const before = {
        top: target.scrollTop,
        left: target.scrollLeft,
        maxTop: Math.max(0, target.scrollHeight - target.clientHeight),
        maxLeft: Math.max(0, target.scrollWidth - target.clientWidth),
      };
      if (intoView) el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
      else target.scrollBy(dx, dy);
      const id = target.id ? ' id="' + target.id + '"' : "";
      return {
        container: "<" + target.tagName.toLowerCase() + id + ">",
        pageRoot: target === root,
        before,
      };
    }`);
    if (!doIt) throw new Error("滚动时页面没有返回结果，可能刚刚导航过。");

    const readFn = `function(dx, dy){
      const el = this;${FIND_SCROLLER_SRC}
      return {
        top: target.scrollTop, left: target.scrollLeft,
        maxTop: target.scrollHeight - target.clientHeight,
        maxLeft: target.scrollWidth - target.clientWidth,
      };
    }`;
    const targetAtBoundary = (pos) => {
      if (!pos || intoView) return false;
      if (direction === "down") return pos.top >= pos.maxTop - 1;
      if (direction === "up") return pos.top <= 0.5;
      if (direction === "right") return pos.left >= pos.maxLeft - 1;
      return pos.left <= 0.5;
    };
    const wasAtEnd = targetAtBoundary(doIt.before);
    let after = null;
    for (const wait of [0, 16, 32, 80, 120]) {
      if (wait) await nap(wait);
      after = (await call(readFn)) || after;
      if (after && (Math.abs(after.top - doIt.before.top) > 0.5 || Math.abs(after.left - doIt.before.left) > 0.5)) break;
      if (wait === 0 && after && (intoView || (wasAtEnd && targetAtBoundary(after)))) break;
    }
    const out = {
      scrolled: intoView ? "intoView" : direction,
      ...(intoView ? {} : { amount: d }),
      ...(ref ? { ref } : { selector }),
      container: doIt.container,
      scrolledPage: !!doIt.pageRoot,
    };
    if (!after) return out;
    out.scrollTop = Math.round(after.top);
    out.scrollLeft = Math.round(after.left);
    out.movedBy = { x: Math.round(after.left - doIt.before.left), y: Math.round(after.top - doIt.before.top) };
    if (out.movedBy.x === 0 && out.movedBy.y === 0) {
      const vertical = direction === "down" || direction === "up";
      const atEnd = intoView
        ? false
        : vertical
          ? direction === "down"
            ? after.top >= after.maxTop - 1
            : after.top <= 0.5
          : direction === "right"
            ? after.left >= after.maxLeft - 1
            : after.left <= 0.5;
      if (atEnd) {
        out.atEnd = true;
        out.note = `${doIt.container} 已经到${direction === "down" ? "底" : direction === "up" ? "顶" : direction === "right" ? "最右" : "最左"}了，继续往这个方向滚不会有变化。`;
      } else if (doIt.pageRoot) {
        out.note =
          `这个元素往上一路到根都没有可滚的容器，滚的是整页（而整页也没动）。` +
          `要滚的多半是别的元素——用 browser_read_page / browser_find 拿列表本身的 ref 再试。`;
      } else {
        out.note = `${doIt.container} 没有移动。可能它的滚动被脚本接管了（虚拟列表常见），也可能这一次的量被吃掉了。`;
      }
    }
    if (intoView && !out.movedBy.x && !out.movedBy.y && !out.note) out.note = "元素本来就在可视区内，没有滚动。";
    return out;
  } finally {
    if (bridged?.unstamp) await bridged.unstamp();
    if (held) await releaseOopifSessions(tabId);
  }
}

function cdpNodeLabel(node) {
  const at = node?.attributes || [];
  const get = (k) => {
    for (let i = 0; i < at.length; i += 2) if (at[i] === k) return at[i + 1];
    return "";
  };
  return (get("aria-label") || get("placeholder") || get("title") || get("alt") || "").toString().slice(0, 80);
}

function frameNonce() {
  return "zf" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

function composeOffsets(frames) {
  const offsets = new Map();
  const notes = new Map();
  for (const f of frames) {
    if (f.isTop) offsets.set(f.frameId, { x: 0, y: 0 });
    else if (f.offset && f.offset.exact) offsets.set(f.frameId, { x: f.offset.x, y: f.offset.y });
  }

  const claim = new Map();
  for (const f of frames) {
    for (const t of f.got || []) {
      if (!claim.has(t)) claim.set(t, new Set());
      claim.get(t).add(f.frameId);
    }
  }
  const slot = new Map();
  for (const p of frames) {
    for (const k of p.childFrames || []) slot.set(k.tok, { parent: p.frameId, ...k });
  }

  const byId = new Map(frames.map((f) => [f.frameId, f]));
  for (let pass = 0; pass < 12; pass++) {
    let progress = false;
    for (const f of frames) {
      if (offsets.has(f.frameId) || notes.has(f.frameId)) continue;
      const mine = (f.got || []).filter((t) => slot.has(t));
      const solid = mine.filter((t) => claim.get(t).size === 1);
      if (!solid.length) {
        if (mine.length) notes.set(f.frameId, { reason: "身份 token 被多个帧同时报上来（页面可能在转发 postMessage），不可信" });
        continue;
      }
      const tok = solid[solid.length - 1];
      const s = slot.get(tok);
      const po = offsets.get(s.parent);
      if (!po) continue;
      if (s.transformed) {
        notes.set(f.frameId, { reason: `承载它的 iframe 被 CSS ${s.transformed} 过，帧内坐标没法用平移换算到顶层` });
        progress = true;
        continue;
      }
      if (s.hidden) {
        notes.set(f.frameId, { hidden: true, reason: "这个 iframe 本身不可见" });
        progress = true;
        continue;
      }
      const vw = f.viewport ? f.viewport.w : 0;
      const vh = f.viewport ? f.viewport.h : 0;
      if (vw && vh && (Math.abs(s.w - vw) > 2 || Math.abs(s.h - vh) > 2)) {
        notes.set(f.frameId, {
          reason: `承载它的 iframe 被缩放过（外面量到 ${Math.round(s.w)}×${Math.round(s.h)}，帧内自报 ${vw}×${vh}），帧内坐标没法用平移换算到顶层`,
        });
        progress = true;
        continue;
      }
      offsets.set(f.frameId, { x: po.x + s.x, y: po.y + s.y, viaParent: true, tok, parent: s.parent });
      progress = true;
    }
    if (!progress) break;
  }
  for (const f of frames) {
    if (f.isTop) continue;
    const cur = offsets.get(f.frameId);
    if (!cur || cur.tok !== undefined) continue;
    const solid = (f.got || []).filter((t) => slot.has(t) && claim.get(t).size === 1);
    if (!solid.length) continue;
    const s2 = slot.get(solid[solid.length - 1]);
    cur.tok = s2.tok;
    cur.parent = s2.parent;
  }
  for (const f of frames) {
    if (!offsets.has(f.frameId) && !notes.has(f.frameId)) {
      notes.set(f.frameId, {
        reason: byId.get(f.frameId)?.got?.length
          ? "父帧那一层的坐标也算不出来"
          : "没收到父帧发来的身份 token（帧可能刚导航、或父帧脚本注入失败）",
      });
    }
  }
  return { offsets, notes };
}

async function frameGeometry(tabId, { snapshotRes = null, args = {}, immediate = false } = {}) {
  const nonce = frameNonce();
  const injOpts = immediate ? { injectImmediately: true } : undefined;
  const res = snapshotRes || (await inAllFrames(tabId, pageAgent, ["frames", { ...args, nonce }], injOpts));
  let frames = res.map((r) => ({ frameId: r.frameId, ...r.result }));
  const needProbe = frames.some((f) => !f.isTop && !(f.offset && f.offset.exact));
  if (needProbe) {
    for (let i = 0; i < 3; i++) {
      const got = await inAllFrames(tabId, pageAgent, ["collect", {}], injOpts);
      const map = new Map(got.map((r) => [r.frameId, r.result?.got || []]));
      for (const f of frames) if (map.has(f.frameId)) f.got = map.get(f.frameId);
      const known = new Set();
      for (const p of frames) for (const k of p.childFrames || []) known.add(k.tok);
      const unresolved = frames.filter(
        (f) => !f.isTop && !(f.offset && f.offset.exact) && !(f.got || []).some((t) => known.has(t))
      );
      if (!unresolved.length) break;
      await new Promise((r) => setTimeout(r, 40));
    }
  }
  const { offsets, notes } = composeOffsets(frames);
  const top = frames.find((f) => f.isTop);
  return { frames, offsets, notes, topViewport: top ? top.viewport : null, nonce };
}

const SETTLE_BUDGET_MS = 900;
const SETTLE_GAP_MS = 40;
const SETTLE_STEP_MS = 20;

function sameBox(a, b) {
  if (!a || !b) return false;
  for (let i = 0; i < 4; i++) if (Math.abs(a[i] - b[i]) > 1) return false;
  return true;
}

async function resolveRef(tabId, ref, { force = false, label = null } = {}) {
  const p = parseRef(ref);
  const shown = label || String(ref);
  if (!p) {
    throw new Error(
      `ref 格式不对：${ref}。应该形如 ref_3（主框架）、ref_3@f7（iframe 内）、ref_b123（browser_find 给的），` +
        `或 ref_b123@tABCD…（activeDialog 给的，跨进程 iframe 里的浮层）。` +
        `原样用工具给你的那个，别自己拼——@t 后面那串是帧的身份，改一个字符就指不到了。`
    );
  }

  const started = Date.now();
  let r = null;
  let moveFrom = null;
  let moveTo = null;
  let loaderRetries = 0;
  let busyIdx = 0;
  const BUSY_WAITS = [60, 120, 180, 240];
  for (let attempt = 0; ; attempt++) {
    try {
      r = await inFrame(tabId, p.frameId, pageAgent, ["resolve", { ref: shown, idx: p.idx, force: !!force }]);
    } catch (e) {
      throw new Error(
        `${shown} 所在的帧（frameId=${p.frameId}）注入失败：${String(e?.message || e)}。` +
          `这个 iframe 可能已经导航或被移除了，重新 browser_read_page。`
      );
    }
    if (!r) {
      throw new Error(`${shown} 所在的帧没有返回结果，可能刚刚导航或被移除。重新 browser_read_page。`);
    }
    if (!force && r.code === "occluded" && loaderRetries < 2 && (isTransientLoaderText(r.error) || isTransientLoaderText(r.blockerClass))) {
      loaderRetries++;
      await new Promise((s) => setTimeout(s, 250));
      continue;
    }
    if (!force && r.code === "occluded" && r.transientBusy && busyIdx < BUSY_WAITS.length) {
      await new Promise((s) => setTimeout(s, BUSY_WAITS[busyIdx++]));
      continue;
    }
    if (force || !r.box) break;

    await new Promise((s) => setTimeout(s, SETTLE_GAP_MS));
    const after = await inFrame(tabId, p.frameId, boxOfRefInPage, ["boxof", { idx: p.idx }]).catch(() => null);
    if (!after || !after.ok || sameBox(after.box, r.box)) break;
    moveFrom = r.box;
    moveTo = after.box;
    if (Date.now() - started >= SETTLE_BUDGET_MS) {
      throw new Error(
        `不可操作（moving）：${shown} 在 ${Date.now() - started}ms 里一直在动` +
          `（${moveFrom[0]},${moveFrom[1]} → ${moveTo[0]},${moveTo[1]}，试了 ${attempt + 1} 轮）。` +
          `坐标要经好几次进程往返才变成真的点击，现在下发多半会打在别的元素上，所以这里直接报错，` +
          `而不是拿一个过期坐标点下去。等它停下来再点：用 browser_wait_for 的 js 参数等一个明确条件` +
          `（例如 js: "Math.abs(document.querySelector('#x').getBoundingClientRect().top - 100) < 2"），` +
          `或者等动画/懒加载结束。确需强行下发传 force:true（后果自负：可能点在别的东西上）。`
      );
    }
    await new Promise((s) => setTimeout(s, SETTLE_STEP_MS));
  }
  if (r.error) throw new Error(r.error);

  let off = r.offset;
  let topViewport = r.topViewport;
  let viaParent = false;
  let geoUsed = null;
  if (!off || !off.exact) {
    let geo = await frameGeometry(tabId);
    let hit = geo.offsets.get(p.frameId);
    if (hit && hit.tok && hit.parent !== undefined) {
      const sc = await inFrame(tabId, hit.parent, pageAgent, ["scrollframe", { tok: hit.tok }]);
      if (sc && sc.ok) {
        geo = await frameGeometry(tabId);
        hit = geo.offsets.get(p.frameId) || hit;
      }
    }
    geoUsed = geo;
    topViewport = topViewport || geo.topViewport;
    if (!hit) {
      const why = geo.notes.get(p.frameId)?.reason || "原因未知";
      throw new Error(
        `${shown} 在一个跨源 iframe（${r.frameUrl || "地址未知"}）里，算不出它在顶层页面里的坐标：${why}。` +
          `点下去会打在错误的位置，所以这里直接报错而不是猜一个坐标。` +
          `改用 browser_new_tab 直接打开这个 iframe 的地址再操作它。`
      );
    }
    off = { x: hit.x, y: hit.y };
    viaParent = true;
  }
  const x = Math.round(r.x + off.x);
  const y = Math.round(r.y + off.y);
  if (!force && topViewport && (x < 0 || y < 0 || x >= topViewport.w || y >= topViewport.h)) {
    throw new Error(
      `不可操作（offscreen）：${shown} 换算到顶层页面后的坐标是 (${x}, ${y})，落在视口 ` +
        `${topViewport.w}×${topViewport.h} 之外——多半是承载它的 iframe 自己没滚进可视区。` +
        `先 browser_scroll 把那个 iframe 滚出来，再重新 browser_read_page。`
    );
  }
  if (!force && viaParent) {
    let blocker = await crossFrameHitCheck(tabId, p.frameId, p.idx, x, y, chainOf(geoUsed, p.frameId));
    for (let lr = 0; lr < 2 && blocker && isTransientLoaderText(blocker); lr++) {
      await new Promise((s) => setTimeout(s, 250));
      blocker = await crossFrameHitCheck(tabId, p.frameId, p.idx, x, y, chainOf(geoUsed, p.frameId));
    }
    if (blocker) {
      throw new Error(
        `不可操作（occluded）：${shown} <${r.tag}> ${r.name} 在跨源 iframe（${r.frameUrl || "地址未知"}）里，` +
          `而顶层页面在 (${x}, ${y}) 处压着 ${blocker}，点下去打的是它而不是目标。` +
          `先在外层页面把遮挡物关掉（read_page 找它的关闭按钮再点），或改用 browser_new_tab 直接打开 ` +
          `${r.frameUrl || "该 iframe 的地址"}。确需强行下发传 force:true。`
      );
    }
  }
  return {
    x,
    y,
    box: Array.isArray(r.box) ? [Math.round(r.box[0] + off.x), Math.round(r.box[1] + off.y), r.box[2], r.box[3]] : undefined,
    tag: r.tag,
    name: r.name,
    frame: p.frameId ? `f${p.frameId}` : undefined,
    frameUrl: p.frameId ? r.frameUrl : undefined,
    scrolled: r.scrolled || undefined,
    forced: r.forced || undefined,
    hitCheck: r.hit,
    coordsViaParent: viaParent || undefined,
  };
}

async function isSingleFrameTab(tabId) {
  if (oopifSessions.get(tabId)?.size > 0) return false;
  try {
    const tree = await cdp(tabId, "Page.getFrameTree", {});
    const kids = tree?.frameTree?.childFrames;
    return Array.isArray(kids) ? kids.length === 0 : !kids;
  } catch {
    return false;
  }
}

async function locateInTabFrames(tabId, locateArg) {
  if (await isSingleFrameTab(tabId)) {
    const r0 = await inFrame(tabId, 0, pageAgent, ["locate", locateArg]);
    if (r0) {
      const hasMatch = locateArg.byRoleName ? (Number(r0.totalMatched) || 0) > 0 : !!r0.ok;
      if (r0.badSelector || hasMatch || !r0.hasFrames) {
        return [{ frameId: 0, result: r0 }];
      }
    }
  }
  return await inAllFrames(tabId, pageAgent, ["locate", locateArg]);
}

async function resolveSelector(tabId, selector, { verb = "点", tool = "browser_click" } = {}) {
  const sel = String(selector == null ? "" : selector).trim();
  if (!sel) {
    throw new Error(`selector 是空的。给一个能直接喂给 document.querySelector 的 CSS 选择器，例如 "#apply" 或 "button.filter-apply"。`);
  }
  let res;
  try {
    res = await locateInTabFrames(tabId, { selector: sel });
  } catch (e) {
    throw new Error(`按 selector 找元素时注入失败：${String(e?.message || e)}。页面可能正在导航，稍后重试。`);
  }
  const all = (res || []).map((r) => ({ frameId: r.frameId, ...(r.result || {}) }));
  const bad = all.find((r) => r.badSelector);
  if (bad) {
    throw new Error(
      `${bad.error}。什么都没${verb}。写成能直接喂给 document.querySelector 的形式（不支持 :contains()、XPath 这类非标准写法；` +
        `按文字找元素用 browser_find 或 browser_read_page 看可访问名，再用 ref ${verb}）。`
    );
  }
  const hits = all.filter((r) => r.ok);
  const refOf = (h) => `ref_${h.idx}${h.frameId ? `@f${h.frameId}` : ""}`;
  if (!hits.length) {
    const frames = Math.max(0, all.length - 1);
    throw new Error(
      `selector ${JSON.stringify(sel)} 在页面上一个元素都没匹配到（主文档、shadow DOM、${frames} 个 iframe 里都找过了）。` +
        `${verb === "点" ? "没有点任何东西" : `什么都没${verb}`}，页面没有任何变化。` +
        `先用 browser_find 按文字定位或 browser_read_page 看看页面结构（确需校验选择器可调 browser_eval 跑 document.querySelectorAll(${JSON.stringify(sel)}).length）。` +
        `目标在弹层/折叠面板里的话，得先把那层展开它才存在。`
    );
  }

  const pool = hits.filter((h) => (h.visibleCount || 0) > 0);
  const cands = pool.length ? pool : hits;
  let picked = cands.find((h) => !h.frameId);
  if (!picked) {
    if (cands.length > 1) {
      throw new Error(
        `selector ${JSON.stringify(sel)} 在 ${cands.length} 个 iframe 里都匹配到了：` +
          cands.map((h) => `f${h.frameId}（${h.url}）里的 ${refOf(h)} ${h.what}`).join("；") +
          `。挑错帧就是把${verb === "点" ? "点击" : verb}打到不该打的地方，所以这里直接拦下，什么都没${verb}。` +
          `上面这些 ref 是现成有效的，用 ${tool}({ref: "${refOf(cands[0])}"}) 点名要哪一个，` +
          `或者把 selector 写具体到只剩一个帧能匹配。`
      );
    }
    picked = cands[0];
  }
  const others = cands.filter((h) => h !== picked).map(refOf);
  return {
    ref: refOf(picked),
    frameId: picked.frameId || 0,
    what: picked.what,
    matchCount: hits.reduce((n, h) => n + (Number(h.count) || 0), 0),
    visibleCount: hits.reduce((n, h) => n + (Number(h.visibleCount) || 0), 0),
    frameMatches: hits.length,
    pickedVisible: (picked.visibleCount || 0) > 0,
    otherRefs: others.length ? others : undefined,
  };
}

function normRoleNameSpec(args) {
  const rawRole = args?.role;
  const rawName = args?.name;
  const roleProvided = rawRole !== undefined && rawRole !== null;
  const nameProvided = rawName !== undefined && rawName !== null;
  const role = roleProvided ? String(rawRole).replace(/\s+/g, " ").trim().toLowerCase() : "";
  const name = nameProvided ? String(rawName).replace(/\s+/g, " ").trim() : "";
  return {
    provided: roleProvided || nameProvided,
    valid: Boolean(role || name),
    role,
    name,
  };
}

function formatRoleNameLabel({ role, name }) {
  const parts = [];
  if (role) parts.push(`role=${JSON.stringify(role)}`);
  if (name) parts.push(`name=${JSON.stringify(name)}`);
  return `{ ${parts.join(", ")} }`;
}

async function resolveRoleName(tabId, { role, name } = {}, { verb = "点", tool = "browser_click" } = {}) {
  const spec = normRoleNameSpec({ role, name });
  if (!spec.valid) {
    throw new Error(`role / name 不能为空字符串，什么都没${verb}。请提供非空的 name 或 role（或改用 ref / selector）。`);
  }
  const label = formatRoleNameLabel(spec);
  let res;
  try {
    res = await locateInTabFrames(tabId, { byRoleName: true, role: spec.role, name: spec.name });
  } catch (e) {
    throw new Error(`按 ${label} 找元素时注入失败：${String(e?.message || e)}。页面可能正在导航，稍后重试。`);
  }
  const all = (res || []).map((r) => ({ frameId: r.frameId, ...(r.result || {}) }));
  const visibleFrames = all.filter((f) => f.isTop || !f.hiddenFrame);
  let totalMatched = 0;
  const cands = [];
  for (const f of visibleFrames) {
    const cnt = Number(f.totalMatched) || 0;
    if (!cnt) continue;
    totalMatched += cnt;
    const offExact = f.isTop || !!(f.offset && f.offset.exact);
    const ox = offExact && f.offset ? Number(f.offset.x) || 0 : 0;
    const oy = offExact && f.offset ? Number(f.offset.y) || 0 : 0;
    for (const m of f.matches || []) {
      if (cands.length >= 6) break;
      cands.push({
        ref: `ref_${m.idx}${f.frameId ? `@f${f.frameId}` : ""}`,
        frameId: f.frameId || 0,
        role: m.role,
        name: m.name,
        x: Math.round(m.x + ox),
        y: Math.round(m.y + oy),
        coordsExact: offExact,
        what: m.what,
      });
    }
  }
  if (totalMatched === 0) {
    throw new Error(
      `未找到精确匹配 ${label} 的可见交互元素（共 0 个匹配），什么都没${verb}。` +
        `请改用 browser_find 搜索相近文案，或调 browser_read_page({ compact: true }) 查看实际 role 与可访问名。`
    );
  }
  if (totalMatched > 1) {
    const shown = cands
      .slice(0, 5)
      .map((c) => `${c.ref} ${c.role} ${JSON.stringify(c.name)} ${c.coordsExact ? `@${c.x},${c.y}` : "@unknown"}`)
      .join("；");
    throw new Error(
      `${label} 匹配到了 ${totalMatched} 个可见交互元素（精确寻址要求唯一匹配，已失败关闭，什么都没${verb}）：` +
        `${shown}${totalMatched > 5 ? "（仅列前 5 个）" : ""}。` +
        `请直接传上面某个候选的 ref 调用 ${tool}({ ref: "${cands[0].ref}" })。`
    );
  }
  const one = cands[0];
  return {
    ref: one.ref,
    frameId: one.frameId,
    role: one.role,
    name: one.name,
    what: one.what,
    label,
    matchCount: 1,
    visibleCount: 1,
  };
}

async function resolveTarget(
  tabId,
  args = {},
  { verb = "点", tool = "browser_click", singleSelectorControl = false } = {}
) {
  const hasRef = args.ref !== undefined && args.ref !== null && String(args.ref).trim() !== "";
  const hasSel = args.selector !== undefined && args.selector !== null && String(args.selector).trim() !== "";
  const rn = normRoleNameSpec(args);
  if (rn.provided && !rn.valid && !hasRef && !hasSel) {
    throw new Error(`role / name 不能为空字符串，什么都没${verb}。请提供非空的 name 或 role（或改用 ref / selector）。`);
  }
  const given = [hasRef ? "ref" : null, hasSel ? "selector" : null, rn.provided ? "role/name" : null].filter(Boolean);
  if (given.length > 1) {
    throw new Error(
      `ref、selector、role/name 只能给一个，收到了 ${given.join(" 和 ")}，什么都没${verb}。` +
        `手上有 ref 就只给 ref；否则给唯一匹配目标控件的 CSS selector 或精确的 role/name。`
    );
  }
  if (!given.length) {
    throw new Error(
      `需要 ref 或 selector 之一（也可给精确的 role/name）：ref 来自 browser_read_page（ref_N / ref_N@f7）或 browser_find（ref_b123）；` +
        `或者给唯一匹配目标控件的 CSS selector。`
    );
  }
  if (hasRef) {
    const r = String(args.ref).trim();
    const p = parseRef(r);
    return { ref: r, frameId: p ? p.frameId : 0, via: "ref" };
  }
  if (hasSel) {
    const found = await resolveSelector(tabId, args.selector, { verb, tool });
    if (singleSelectorControl && (found.visibleCount > 1 || (found.visibleCount === 0 && found.matchCount > 1))) {
      throw new Error(
        `selector ${JSON.stringify(String(args.selector).trim())} 匹配到了多个控件（共 ${found.matchCount} 个，可见 ${found.visibleCount} 个），什么都没${verb}。` +
          `首项是 ${found.ref} ${found.what || ""}；请把 selector 写精确到唯一控件，或先 browser_read_page / browser_find 拿准确 ref 再调用 ${tool}。`
      );
    }
    return { ...found, via: "selector" };
  }
  const found = await resolveRoleName(tabId, args, { verb, tool });
  return { ...found, via: "roleName" };
}

async function fastBatchResolveFrame0Fields(tabId, fields) {
  if (!(await isSingleFrameTab(tabId))) return null;
  const batchSpec = [];
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    const attr = `data-aic-ref-${Math.random().toString(36).slice(2, 10)}`;
    const hasRef = f.ref !== undefined && f.ref !== null && String(f.ref).trim() !== "";
    const hasSel = f.selector !== undefined && f.selector !== null && String(f.selector).trim() !== "";
    if (hasRef) {
      const rStr = String(f.ref).trim();
      const nodeH = parseNodeRef(rStr);
      if (nodeH) {
        batchSpec.push({ kind: "nodeRef", ref: rStr, handle: nodeH });
        continue;
      }
      const p = parseRef(rStr);
      if (!p || p.frameId !== 0) return null;
      batchSpec.push({ kind: "ref", idx: p.idx, attr });
    } else if (hasSel) {
      batchSpec.push({ kind: "selector", selector: String(f.selector).trim(), attr });
    } else {
      const rn = normRoleNameSpec(f);
      batchSpec.push({ kind: "roleName", role: rn.role, name: rn.name, attr });
    }
  }

  const needInPage = batchSpec.some((s) => s.kind !== "nodeRef");
  let pageOut = null;
  if (needInPage) {
    pageOut = await inFrame(tabId, 0, pageAgent, ["locateBatch", { items: batchSpec }]).catch(() => null);
    if (!pageOut?.ok || !Array.isArray(pageOut.items)) return null;
  }

  const stampedEntries = [];
  for (let i = 0; i < batchSpec.length; i++) {
    const it = pageOut?.items?.[i];
    if (it?.ok && it.attr) stampedEntries.push({ idx: it.idx, attr: it.attr });
  }
  const batchUnstamp = stampedEntries.length
    ? async () => {
        try {
          await inFrame(tabId, 0, stampRefInPage, ["stampref", { entries: stampedEntries, clear: true }]);
        } catch {}
      }
    : null;

  const primed = stampedEntries.length ? await cdpPrimeDom(tabId).catch(() => null) : null;
  const rootNodeId = primed?.root?.nodeId || 1;

  const resolved = await Promise.all(
    batchSpec.map(async (spec, i) => {
      if (spec.kind === "nodeRef") {
        if (spec.handle.targetId) return { index: i, ok: false };
        return { index: i, ok: true, ref: spec.ref, handle: spec.handle };
      }
      const it = pageOut.items[i];
      if (!it?.ok) return { index: i, ok: false };
      const q = await cdp(tabId, "DOM.querySelector", {
        nodeId: rootNodeId,
        selector: `[${it.attr}]`,
      }).catch(() => null);
      if (q?.nodeId) {
        const d = await cdp(tabId, "DOM.describeNode", { nodeId: q.nodeId }).catch(() => null);
        if (d?.node?.backendNodeId != null) {
          return {
            index: i,
            ok: true,
            ref: it.ref,
            handle: { backendNodeId: d.node.backendNodeId, targetId: null },
          };
        }
      }
      return { index: i, ok: true, ref: it.ref, needDeepSearch: true, attr: it.attr };
    })
  );

  for (const r of resolved) {
    if (r.ok && r.needDeepSearch) {
      const bn = await searchOneNode(tabId, null, `[${r.attr}]`, r.ref).catch(() => null);
      if (bn != null) {
        r.handle = { backendNodeId: bn, targetId: null };
        delete r.needDeepSearch;
      } else {
        r.ok = false;
      }
    }
  }

  return { resolved, batchUnstamp };
}

async function batchSettleTargets(tabId, items) {
  const probe = items.filter((it) => it && it.handle && !it.force);
  if (!probe.length) return new Map();
  const readAll = () =>
    Promise.all(
      probe.map(async (it) => {
        await cdpSession(tabId, it.sessionId || null, "DOM.scrollIntoViewIfNeeded", {
          backendNodeId: it.handle.backendNodeId,
        }).catch(() => {});
        return await cdpCenter(tabId, it.handle.backendNodeId, { sessionId: it.sessionId || null });
      })
    );
  const first = await readAll();
  await nap(SETTLE_GAP_MS);
  const second = await Promise.all(
    probe.map((it) => cdpCenter(tabId, it.handle.backendNodeId, { sessionId: it.sessionId || null }))
  );
  const settled = new Map();
  for (let i = 0; i < probe.length; i++) {
    const a = first[i];
    const b = second[i];
    if (a && b && Math.abs(b.x - a.x) <= 2 && Math.abs(b.y - a.y) <= 2) {
      settled.set(probe[i].key, b);
    }
  }
  return settled;
}

async function tryTightOverlayFocus(tabId, ref, { handle = null, sessionId = null } = {}) {
  const p = parseRef(ref);
  if (p) {
    const res = await inFrame(tabId, p.frameId, pageAgent, ["focusoverlay", { idx: p.idx }]).catch(() => null);
    if (res && res.ok) {
      return { sessionId: null, x: res.x, y: res.y, what: `${String(ref).trim()} <${res.tag}> ${res.name}` };
    }
    return null;
  }
  const h = handle || parseNodeRef(ref);
  if (!h) return null;
  let sid = sessionId;
  if (sid === null && h.targetId) {
    const t = await nodeSendTarget(tabId, h, ref).catch(() => null);
    if (!t) return null;
    sid = t.sessionId;
  }
  const send = (m, prm) => cdpSession(tabId, sid, m, prm);
  const o = await send("DOM.resolveNode", { backendNodeId: h.backendNodeId }).catch(() => null);
  if (!o?.object?.objectId) return null;
  await send("DOM.focus", { backendNodeId: h.backendNodeId }).catch(() => {});
  const checkRes = await send("Runtime.callFunctionOn", {
    objectId: o.object.objectId,
    returnByValue: true,
    functionDeclaration: `function(){
      const el = this;
      if (!el || el.isConnected === false || el.disabled === true) return { ok: false };
      if (el.getAttribute && el.getAttribute("aria-disabled") === "true") return { ok: false };
      const tag = String(el.tagName || "").toLowerCase();
      const type = String(el.type || "").toLowerCase();
      let isEditable = false;
      if (tag === "textarea") isEditable = true;
      else if (tag === "input") isEditable = !["button","submit","reset","checkbox","radio","file","hidden","image"].includes(type);
      else isEditable = !!el.isContentEditable;
      if (!isEditable) return { ok: false };
      const r = el.getBoundingClientRect();
      if (!r || r.width < 1 || r.height < 1) return { ok: false };
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) return { ok: false };
      const vw = innerWidth || 0, vh = innerHeight || 0;
      const cx = Math.round(r.left + r.width / 2), cy = Math.round(r.top + r.height / 2);
      if (cx < 0 || cy < 0 || (vw > 0 && cx >= vw) || (vh > 0 && cy >= vh)) return { ok: false };
      let hit = document.elementFromPoint(cx, cy);
      for (let i = 0; i < 20 && hit && hit.shadowRoot; i++) {
        const inner = hit.shadowRoot.elementFromPoint(cx, cy);
        if (!inner || inner === hit) break;
        hit = inner;
      }
      if (!hit || hit === el || el.contains(hit)) return { ok: false };
      const hTag = String(hit.tagName || "").toUpperCase();
      if (["A","BUTTON","INPUT","SELECT","TEXTAREA"].includes(hTag) || hit.isContentEditable) return { ok: false };
      const hTabAttr = hit.getAttribute && hit.getAttribute("tabindex");
      if ((typeof hit.tabIndex === "number" && hit.tabIndex >= 0) || (hTabAttr !== null && Number(hTabAttr) >= 0)) return { ok: false };
      const hRole = String((hit.getAttribute && hit.getAttribute("role")) || "").trim().toLowerCase();
      if (hRole && ["button","link","checkbox","radio","switch","combobox","listbox","menuitem","tab","dialog","alertdialog"].includes(hRole)) return { ok: false };
      const hr = hit.getBoundingClientRect();
      if (vw > 0 && vh > 0 && hr.width * hr.height >= vw * vh * 0.6) return { ok: false };
      let anc = null;
      for (let cur = el.parentElement, hop = 1; hop <= 3 && cur; cur = cur.parentElement, hop++) {
        const cTag = String(cur.tagName || "").toUpperCase();
        if (cTag === "BODY" || cTag === "HTML") break;
        if (cur.contains(hit)) { anc = cur; break; }
      }
      if (!anc) return { ok: false };
      const ar = anc.getBoundingClientRect();
      if (vw > 0 && vh > 0 && ar.width * ar.height >= vw * vh * 0.6) return { ok: false };
      for (let n = hit, g = 0; n && n !== anc && g < 8; n = n.parentElement, g++) {
        if (getComputedStyle(n).position === "fixed") return { ok: false };
        if (n.getAttribute && n.getAttribute("aria-modal") === "true") return { ok: false };
      }
      if (getComputedStyle(anc).position === "fixed") return { ok: false };
      const ctrls = anc.querySelectorAll('input:not([type="hidden" i]),textarea,select,button,a[href],[contenteditable="true"]');
      if (ctrls.length !== 1 || ctrls[0] !== el) return { ok: false };
      try { if (typeof el.focus === "function") el.focus({ preventScroll: true }); } catch (e) {}
      let active = document.activeElement;
      for (let g = 0; g < 16 && active && active.shadowRoot && active.shadowRoot.activeElement; g++) {
        active = active.shadowRoot.activeElement;
      }
      if (active !== el) return { ok: false };
      const label = (el.getAttribute && (el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.getAttribute("title"))) || "";
      return { ok: true, x: cx, y: cy, tag, name: String(label).trim().slice(0, 60) };
    }`,
  }).catch(() => null);
  const v = checkRes?.result?.value;
  if (!v?.ok) return null;
  return { sessionId: sid, x: v.x, y: v.y, what: `${String(ref).trim()} <${v.tag}> ${v.name}` };
}

async function crossFrameHitCheck(tabId, frameId, idx, x, y, chain) {
  const mark = "h" + Math.random().toString(36).slice(2, 10);
  const marked = [];
  const put = async (fid, args) => {
    try {
      if ((await inFrame(tabId, fid, pageAgent, ["markhit", { ...args, mark }]))?.ok) marked.push([fid, args]);
    } catch {}
  };
  await put(frameId, { idx });
  if (!marked.length) return null;
  await Promise.all((chain || []).map((link) => put(link.parent, { tok: link.tok })));
  try {
    const probe = await cdpProbeHit(tabId, mark, x, y);
    if (probe && probe.ok === false && probe.kind === "occluded") return probe.blocker || "(顶层页面压着别的元素)";

    let hit;
    try {
      hit = await cdp(tabId, "DOM.getNodeForLocation", { x: Math.round(x), y: Math.round(y), includeUserAgentShadowDOM: false });
    } catch {
      return null;
    }
    if (!hit || hit.backendNodeId == null) return null;
    let node;
    try {
      node = (await cdp(tabId, "DOM.describeNode", { backendNodeId: hit.backendNodeId })).node;
    } catch {
      return null;
    }
    const attrs = {};
    const list = node?.attributes || [];
    for (let i = 0; i + 1 < list.length; i += 2) attrs[list[i]] = list[i + 1];
    if (attrs["data-aic-hit"] === mark) return null;
    return (
      "<" +
      String(node?.nodeName || "?").toLowerCase() +
      (attrs.id ? ` id="${String(attrs.id).slice(0, 40)}"` : "") +
      (attrs.class ? ` class="${String(attrs.class).slice(0, 40)}"` : "") +
      ">"
    );
  } finally {
    await Promise.all(
      marked.map(([fid, args]) => inFrame(tabId, fid, pageAgent, ["markhit", { ...args, clear: true }]).catch(() => {}))
    );
  }
}

function chainOf(geo, frameId) {
  const out = [];
  if (!geo) return out;
  let cur = frameId;
  for (let i = 0; i < 20; i++) {
    const o = geo.offsets.get(cur);
    if (!o || o.tok === undefined || o.parent === undefined) break;
    out.push({ parent: o.parent, tok: o.tok });
    cur = o.parent;
  }
  return out;
}

// ---------------------------------------------------------------- 输入模拟

const KEYS = {
  Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", keyCode: 9, text: "\t" },
  Escape: { key: "Escape", code: "Escape", keyCode: 27 },
  Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  Delete: { key: "Delete", code: "Delete", keyCode: 46 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  Home: { key: "Home", code: "Home", keyCode: 36 },
  End: { key: "End", code: "End", keyCode: 35 },
  PageUp: { key: "PageUp", code: "PageUp", keyCode: 33 },
  PageDown: { key: "PageDown", code: "PageDown", keyCode: 34 },
  Space: { key: " ", code: "Space", keyCode: 32, text: " " },
};

const PUNCT_KEYS = {
  "`": ["Backquote", 192],
  "-": ["Minus", 189],
  "=": ["Equal", 187],
  "[": ["BracketLeft", 219],
  "]": ["BracketRight", 221],
  "\\": ["Backslash", 220],
  ";": ["Semicolon", 186],
  "'": ["Quote", 222],
  ",": ["Comma", 188],
  ".": ["Period", 190],
  "/": ["Slash", 191],
};

function keySpec(key) {
  const k = String(key);
  if (KEYS[k]) return KEYS[k];
  if (/^F([1-9]|1[0-2])$/.test(k)) return { key: k, code: k, keyCode: 111 + Number(k.slice(1)) };
  if (k.length !== 1) return null;
  if (/[a-z]/.test(k)) return { key: k, code: `Key${k.toUpperCase()}`, keyCode: k.toUpperCase().charCodeAt(0), text: k };
  if (/[A-Z]/.test(k)) return { key: k, code: `Key${k}`, keyCode: k.charCodeAt(0), text: k, shift: true };
  if (/[0-9]/.test(k)) return { key: k, code: `Digit${k}`, keyCode: k.charCodeAt(0), text: k };
  if (PUNCT_KEYS[k]) return { key: k, code: PUNCT_KEYS[k][0], keyCode: PUNCT_KEYS[k][1], text: k };
  return null;
}

const MODS = { alt: 1, ctrl: 2, control: 2, meta: 4, cmd: 4, command: 4, shift: 8 };

function modMask(list = []) {
  return list.reduce((m, k) => m | (MODS[String(k).toLowerCase()] || 0), 0);
}

async function focusForKeys(tabId, ref, { force = false, verb = "输入" } = {}) {
  const handle = parseNodeRef(ref);
  if (handle !== null) {
    let r;
    try {
      r = await cdpResolveNode(tabId, handle, { force: !!force });
    } catch (e) {
      if (!force && /不可操作（occluded）/.test(String(e?.message || ""))) {
        const focused = await tryTightOverlayFocus(tabId, ref, { handle });
        if (focused) {
          if (!focused.sessionId) cursorTo(tabId, focused.x, focused.y, "click", verb);
          return { sessionId: focused.sessionId || null, what: focused.what };
        }
      }
      throw e;
    }
    if (!r.sessionId) cursorTo(tabId, r.x, r.y, "click", verb);
    let hit = false;
    if (force) await clickAt(tabId, r.x, r.y, { sessionId: r.sessionId });
    else hit = (await clickVerifiedNode(tabId, handle.backendNodeId, r.x, r.y, {}, r.hitCtx))?.eventsSeen === true;
    await assertFocusLanded(tabId, r.sessionId || null, ref, r.tag, verb, hit);
    return { sessionId: r.sessionId || null, what: `${String(ref).trim()} <${r.tag}> ${r.name}` };
  }
  let r;
  try {
    r = await resolveRef(tabId, ref, { force: !!force });
  } catch (e) {
    if (!force && /不可操作（occluded）/.test(String(e?.message || ""))) {
      const focused = await tryTightOverlayFocus(tabId, ref);
      if (focused) {
        cursorTo(tabId, focused.x, focused.y, "click", verb);
        return { sessionId: null, what: focused.what };
      }
    }
    throw e;
  }
  const p = parseRef(ref);
  cursorTo(tabId, r.x, r.y, "click", verb);
  let hit = false;
  if (force) await clickAt(tabId, r.x, r.y);
  else hit = (await clickVerified(tabId, p.frameId, p.idx, r.x, r.y))?.eventsSeen === true;
  await assertFocusLanded(tabId, null, ref, r.tag, verb, hit);
  return { sessionId: null, what: `${String(ref).trim()} <${r.tag}> ${r.name}` };
}

async function assertFocusLanded(tabId, sessionId, ref, tag, verb, clickHit = false) {
  if (String(tag || "").toLowerCase() === "body") return;
  if (clickHit) return;
  const got = await cdpSession(tabId, sessionId, "Runtime.evaluate", {
    expression: `(function(){var a=document.activeElement;return !a || a===document.body ? "body" : "ok"})()`,
    returnByValue: true,
  }).catch(() => null);
  if (got?.result?.value !== "body") return;
  throw new Error(
    `点了 ${String(ref).trim()} 之后焦点仍然停在 <body> 上，说明这一下的输入事件根本没有进到页面里——` +
      `**什么都没${verb}**（不要当成做过了）。这一类在返回值上看不出来：命中见证、后续求值全是好的，` +
      `只有焦点没动。常见成因：这张后台标签页此刻收不到 CDP 输入（页面里有别的扩展的框架、` +
      `或渲染进程被冻住）。先重试一次；还是这样就让用户把这张页切到前台看一眼，` +
      `或者改用 browser_set 直接设值（它不走输入管线）。`
  );
}

async function aim(tabId, { ref, selector, role, name, x, y, force = false } = {}, verb = "操作") {
  const hasRef = ref !== undefined && ref !== null && String(ref).trim() !== "";
  const hasSel = selector !== undefined && selector !== null && String(selector).trim() !== "";
  const hasXY = (x !== undefined && x !== null) || (y !== undefined && y !== null);
  const rn = normRoleNameSpec({ role, name });
  if (rn.provided && !rn.valid && !hasRef && !hasSel && !hasXY) {
    throw new Error(`role / name 不能为空字符串，什么都没${verb}。请提供非空的 name 或 role（或改用 ref / selector / x,y）。`);
  }
  const given = [hasRef ? "ref" : null, hasSel ? "selector" : null, hasXY ? "x/y" : null, rn.provided ? "role/name" : null].filter(Boolean);
  if (given.length > 1) {
    throw new Error(
      `ref、selector、x/y、role/name 寻址方式只能给一个，收到了 ${given.join(" 和 ")}，什么都没${verb}。` +
        `手上有 ref 就只给 ref（最准）；页面元素太多、目标超出 browser_read_page 上限拿不到 ref 时只给 selector 或精确的 role/name；` +
        `只知道坐标才给 x/y。`
    );
  }

  let cx = x;
  let cy = y;
  let what = `(${x}, ${y})`;
  let info = {};
  let target = hasRef ? String(ref).trim() : null;
  let label = null;

  const nodeHandle = hasRef ? parseNodeRef(target) : null;
  if (nodeHandle !== null) {
    const r = await cdpResolveNode(tabId, nodeHandle, { force: !!force });
    return {
      cx: r.x,
      cy: r.y,
      what: `${target} <${r.tag}> ${r.name}`,
      info: {
        via: "cdp",
        box: r.box,
        forced: r.forced,
        hit: r.hitCheck,
        ...(r.sessionId ? { coordSpace: "跨进程 iframe（OOPIF）内部坐标" } : {}),
      },
      target: null,
      backendNodeId: nodeHandle.backendNodeId,
      hitCtx: r.hitCtx,
    };
  }

  if (hasSel) {
    const found = await resolveSelector(tabId, selector, { verb });
    target = found.ref;
    label = `selector ${JSON.stringify(String(selector).trim())}（${found.ref}）`;
    info = {
      selector: String(selector).trim(),
      ref: found.ref,
      matchCount: found.matchCount,
      matchedFrames: found.frameMatches > 1 ? found.frameMatches : undefined,
      otherRefs: found.otherRefs,
    };
  } else if (rn.provided) {
    const toolName = verb === "悬停" ? "browser_hover" : "browser_click";
    const found = await resolveRoleName(tabId, { role, name }, { verb, tool: toolName });
    target = found.ref;
    label = `${found.label}（${found.ref}）`;
    info = {
      ref: found.ref,
      matchedRole: found.role,
      matchedName: found.name,
      matchCount: 1,
    };
  }
  if (target) {
    const r = await resolveRef(tabId, target, { force: !!force, label });
    cx = r.x;
    cy = r.y;
    what = hasSel || rn.provided ? `${label} <${r.tag}> ${r.name}` : `${target} <${r.tag}> ${r.name}`;
    Object.assign(info, {
      frame: r.frame,
      scrolled: r.scrolled,
      forced: r.forced,
      hit: r.hitCheck,
      coordsViaParent: r.coordsViaParent,
    });
  } else {
    if (cx == null || cy == null) {
      throw new Error(
        "需要 ref 或 x/y 或 selector（或精确的 role/name）之一：ref 来自 browser_read_page；" +
          "目标超出 read_page 元素数上限拿不到 ref 时给 selector（CSS 选择器）或 role/name；" +
          "x/y 是视口坐标，必须**成对**给（只给一个点不了）。"
      );
    }
    if (!force) {
      const p = await cdpPointInfo(tabId, Number(cx), Number(cy));
      if (p && p.error) throw new Error(p.error);
      if (p && p.hit) info.hit = p.hit;
    }
  }
  return { cx, cy, what, info, target };
}

const BUTTONS_MASK = { left: 1, right: 2, middle: 4, back: 8, forward: 16 };

async function clickAt(tabId, x, y, { button = "left", clickCount = 1, modifiers = 0, sessionId = null } = {}) {
  const base = { x, y, button, clickCount, modifiers };
  const send = (p) => cdpSession(tabId, sessionId, "Input.dispatchMouseEvent", p);
  const bm = BUTTONS_MASK[button] || 0;
  await Promise.all([
    send({ ...base, type: "mouseMoved", button: "none", buttons: 0 }),
    send({ ...base, type: "mousePressed", buttons: bm }),
    send({ ...base, type: "mouseReleased", buttons: 0 }),
  ]);
}

async function shieldAteSince(tabId, sessionId, since) {
  const r = await cdpSession(tabId, sessionId, "Runtime.evaluate", {
    expression: `(function(){var a=window.__aicShieldAte;return a&&a.wall>=${Number(since)}?JSON.stringify(a):""})()`,
    returnByValue: true,
  }).catch(() => null);
  const v = r?.result?.value;
  if (typeof v !== "string" || !v) return null;
  let o = null;
  try {
    o = JSON.parse(v);
  } catch {
    return null;
  }
  if (!o || !Number.isFinite(o.n) || !Number.isFinite(o.wall) || o.wall < since) return null;
  return o;
}

function markEventsSeen(o) {
  return Object.defineProperty(o, "eventsSeen", { value: true, enumerable: false });
}

function shieldAteError(ate, verb = "点") {
  return new Error(
    `这一下被 agent 自己的输入护盾拦下了——**什么都没${verb}**（不要当成做过了）。` +
      `护盾靠放行窗的时间括号分辨真人和 agent（事件层面分不出谁是谁），而这一次事件晚了 ` +
      `${ate.lateMs}ms 才被渲染进程派发（被拦下的是 ${ate.type}），那时窗已经关了。` +
      `页面此刻多半正被别的扩展注入的框架或一次导航拖住。直接重试这一步；` +
      `反复如此就让用户把这张页切到前台看一眼，或改用 browser_set 直接设值（它不走输入管线）。`
  );
}

async function clickVerified(tabId, frameId, idx, x, y, opts = {}) {
  const armed = await inFrame(tabId, frameId, witnessRefInPage, ["witness", { arm: true, idx }]).catch(() => null);
  const sentAt = Date.now();
  try {
    await clickAt(tabId, x, y, opts);
  } catch (e) {
    if (armed && armed.ok) await inFrame(tabId, frameId, witnessRefInPage, ["witness", { idx }]).catch(() => {});
    throw e;
  }
  if (!armed || !armed.ok) return { verified: "unknown", why: "页面没能装上校验监听器" };

  const seen = await inFrame(tabId, frameId, witnessRefInPage, ["witness", { idx }]).catch(() => null);
  if (!seen || !seen.ok) {
    return { verified: "unknown", why: "点击之后页面所在的帧已经导航或被换掉，校验不了" };
  }
  const onTarget = seen.onTarget || [];
  const elsewhere = seen.elsewhere || [];
  const hitTarget = onTarget.some((t) => t === "pointerdown" || t === "mousedown");
  const sawAnyDown = elsewhere.some((e) => e.type === "pointerdown" || e.type === "mousedown");

  if (!hitTarget && sawAnyDown) {
    const other = elsewhere.find((e) => e.type === "pointerdown" || e.type === "mousedown");
    throw new Error(
      `点击没有落在目标上：下发的那一刻浏览器在 (${x}, ${y}) 命中的是 ${other.what}，不是你要点的那个元素。` +
        `坐标是在下发之前量的，这中间页面动了（平滑滚动还没停、懒加载撑开布局、迟到的遮罩都会造成这个）。` +
        `页面**没有**按你的意图被操作。等页面稳定下来再点：用 browser_wait_for 的 js 参数等一个明确条件，` +
        `或者重新 browser_read_page 拿最新坐标。确需强行下发并跳过这项校验传 force:true。`
    );
  }
  const leftClick = (opts.button || "left") === "left";
  if (hitTarget && leftClick && !onTarget.includes("click")) {
    if (seen.stateChanged === true) {
      return markEventsSeen({
        verified: "hit",
        verifyNote: "目标响应了 pointerdown 并切换了交互/浮层状态（未产生 click，常见于 Radix 等组件）。",
      });
    }
    throw new Error(
      `按下落在了目标上，但浏览器没有合成 click 事件——按下和抬起之间目标动了，页面不会把它当成一次点击。` +
        `页面**没有**按你的意图被操作。等它停稳再点（browser_wait_for 的 js 参数），` +
        `或用 force:true 跳过这项校验（少数页面会在捕获阶段把 click 事件吃掉，那时校验会误判）。`
    );
  }
  if (hitTarget) return markEventsSeen({ verified: "hit" });
  {
    const ate = await shieldAteSince(tabId, null, sentAt - 50);
    if (ate) throw shieldAteError(ate);
  }
  return {
    verified: "unknown",
    why: "没有观测到落在目标上的 pointerdown/mousedown，也没看到打在别处（页面可能在捕获阶段拦掉了事件）",
  };
}

async function clearStamp(tabId, frameId, attr) {
  try {
    if (Number(await inFrame(tabId, frameId || 0, removeStampInPage, [attr])) > 0) return;
  } catch {}
  try {
    await inAllFrames(tabId, removeStampInPage, [attr]);
  } catch {}
}

export {
  KEYS,
  aim,
  autoClip,
  batchSettleTargets,
  captureVisibleFallback,
  cdpCenter,
  cdpClearHit,
  cdpElementInfo,
  cdpFinishScreenshot,
  cdpNodeLabel,
  cdpParentElement,
  cdpPrepareScreenshot,
  cdpPrimeDom,
  cdpResolveNode,
  cdpSetValue,
  cdpViewport,
  clearStamp,
  clickAt,
  clickVerified,
  clickVerifiedNode,
  fastBatchResolveFrame0Fields,
  focusForKeys,
  frameGeometry,
  frameNonce,
  handleFromRef,
  keySpec,
  modMask,
  nodeRefOf,
  parseNodeRef,
  parseRef,
  redactIfSecret,
  resolveRef,
  resolveRoleName,
  resolveSelector,
  resolveTarget,
  roleSelector,
  scrollTarget,
  toPageClip,
  tryTightOverlayFocus,
};
