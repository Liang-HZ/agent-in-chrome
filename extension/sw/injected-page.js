// 页面侧快照采集、命中探测与文件上传标记注入函数（零导入纯叶模块，供 executeScript 序列化）

function grabForeignOverlay() {
  const graveyard = (window.__aicOverlayGraveyard = window.__aicOverlayGraveyard || []);
  const gone = new Set(graveyard.map((g) => g.el));
  const mine = "chrome-extension://" + (globalThis.chrome?.runtime?.id || "-") + "/";
  const roots = [];
  if (document.body) roots.push(...document.body.children);
  if (document.documentElement) roots.push(...document.documentElement.children);
  const STRUCTURAL = new Set(["HTML", "HEAD", "BODY", "FRAMESET"]);
  const seen = new Set();
  const live = roots.filter((e) => {
    if (!e || gone.has(e) || seen.has(e)) return false;
    seen.add(e);
    if (STRUCTURAL.has(String(e.nodeName || "").toUpperCase())) return false;
    return !String(e.id || "").startsWith("__aic");
  });

  const hasForeignFrame = (e) => {
    const hit = (root) => {
      if (!root || typeof root.querySelectorAll !== "function") return false;
      for (const f of root.querySelectorAll('iframe[src^="chrome-extension://"]')) {
        if (!String(f.src || "").startsWith(mine)) return true;
      }
      return false;
    };
    try {
      return hit(e) || hit(e.shadowRoot);
    } catch {
      return false;
    }
  };
  const looksLikeClosedHost = (e) =>
    String(e.nodeName).includes("-") && (e.children ? e.children.length === 0 : true) && !e.shadowRoot;

  let el = live.filter(hasForeignFrame).pop() || live.filter(looksLikeClosedHost).pop();
  if (!el) return null;
  try {
    const frame = [...el.querySelectorAll('iframe[src^="chrome-extension://"]')].find(
      (f) => !String(f.src || "").startsWith(mine)
    );
    if (frame) {
      let n = frame;
      while (n.parentNode && n.parentNode !== el.parentNode && n.parentNode.children && n.parentNode.children.length === 1) {
        n = n.parentNode;
      }
      el = n;
    }
  } catch {}
  graveyard.push({ el, parent: el.parentNode, next: el.nextSibling });
  el.remove();
  return String(el.nodeName);
}

function putBackForeignOverlays() {
  const graveyard = window.__aicOverlayGraveyard || [];
  let n = 0;
  while (graveyard.length) {
    const g = graveyard.pop();
    try {
      g.parent.insertBefore(g.el, g.next);
      n++;
    } catch (e) {}
  }
  return n;
}

function listForeignExtFrames(mine) {
  const out = [];
  const seen = new Set();
  const scan = (root, depth) => {
    if (!root || depth > 8 || seen.has(root) || typeof root.querySelectorAll !== "function") return;
    seen.add(root);
    for (const e of root.querySelectorAll("*")) {
      if (e.tagName === "IFRAME") {
        const src = String(e.src || "");
        if (src.startsWith("chrome-extension://") && !src.startsWith(mine)) out.push(src);
      }
      if (e.shadowRoot) scan(e.shadowRoot, depth + 1);
    }
  };
  try {
    scan(document, 0);
  } catch {}
  return out;
}

function removeOverlayAgent(cutoff) {
  const el = document.getElementById("__aic_cursor__");
  if (!el || !el.dataset || el.dataset.aicCursor !== "1") return;
  if (cutoff && Number(el.dataset.aicBoot || 0) >= Number(cutoff)) return;
  el.remove();
}

function pageAgent(op, arg) {
  const A = arg || {};
  const W = typeof window !== "undefined" ? window : globalThis;
  if (A && A._reqId) {
    const seen = W.__aicDoneReq || (W.__aicDoneReq = new Set());
    if (seen.has(A._reqId)) return null;
    seen.add(A._reqId);
    if (seen.size > 128) seen.delete(seen.values().next().value);
  }

  const listenProbe = () => {
    if (W.__aicProbeOn) return;
    W.__aicProbeOn = true;
    if (!W.__aicGot) W.__aicGot = [];
    try {
      addEventListener("message", (e) => {
        const v = e && e.data && e.data.__aicFrameProbe;
        if (typeof v !== "string" || v.length > 80) return;
        try {
          if (e.source !== W.parent) return;
        } catch {
          return;
        }
        if (W.__aicGot.length > 60) W.__aicGot.splice(0, W.__aicGot.length - 30);
        W.__aicGot.push(v);
      });
    } catch {}
  };

  const measureFrameEl = (el) => {
    const b = box(el);
    const cs = styleOf(el);
    const bl = el.clientLeft || 0;
    const bt = el.clientTop || 0;
    const br = parseFloat(cs.borderRightWidth) || 0;
    const bb = parseFloat(cs.borderBottomWidth) || 0;
    const pl = parseFloat(cs.paddingLeft) || 0;
    const pt = parseFloat(cs.paddingTop) || 0;
    const out = {
      x: b.x + bl + pl,
      y: b.y + bt + pt,
      w: Math.max(0, b.w - bl - br - pl - (parseFloat(cs.paddingRight) || 0)),
      h: Math.max(0, b.h - bt - bb - pt - (parseFloat(cs.paddingBottom) || 0)),
    };
    if (b.w < 1 || b.h < 1 || cs.display === "none" || cs.visibility === "hidden") out.hidden = true;
    const tr = String(cs.transform || "none");
    if (tr && tr !== "none") {
      const nums = tr.match(/-?[\d.]+(?:e[-+]?\d+)?/g);
      if (nums && nums.length === 6) {
        if (Math.abs(parseFloat(nums[1])) > 0.001 || Math.abs(parseFloat(nums[2])) > 0.001) out.transformed = "旋转或斜切";
      } else if (nums && nums.length > 6) {
        out.transformed = "3D 变换";
      }
    }
    return out;
  };

  const probeChildFrames = (nonce, els) => {
    const kids = [];
    W.__aicKidEls = {};
    const mine = Math.random().toString(36).slice(2, 8);
    for (let i = 0; i < els.length; i++) {
      const el = els[i];
      const tok = nonce + "_" + mine + "_" + i;
      const m = measureFrameEl(el);
      m.tok = tok;
      try {
        m.src = String(el.getAttribute("src") || "").slice(0, 200);
      } catch {}
      W.__aicKidEls[tok] = el;
      try {
        el.contentWindow.postMessage({ __aicFrameProbe: tok }, "*");
      } catch (e) {
        m.postErr = String((e && e.message) || e).slice(0, 60);
      }
      kids.push(m);
    }
    return kids;
  };

  const SHADOW_HOSTS = new Set([
    "ARTICLE", "ASIDE", "BLOCKQUOTE", "BODY", "DIV", "FOOTER",
    "H1", "H2", "H3", "H4", "H5", "H6", "HEADER", "MAIN", "NAV", "P", "SECTION", "SPAN",
  ]);

  const SKIP_SUBTREE = new Set([
    "HEAD", "SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE",
    "defs", "symbol", "clipPath", "mask", "pattern", "marker", "linearGradient", "radialGradient", "filter",
  ]);

  const shadowOf = (el) => {
    try {
      if (el.shadowRoot) return el.shadowRoot;
    } catch {}
    const tag = el.tagName;
    if (!tag || (tag.indexOf("-") < 0 && !SHADOW_HOSTS.has(tag))) return null;
    try {
      if (typeof chrome !== "undefined" && chrome.dom && chrome.dom.openOrClosedShadowRoot) {
        return chrome.dom.openOrClosedShadowRoot(el) || null;
      }
    } catch {}
    return null;
  };

  const isSvgEl = (el) =>
    (typeof SVGElement !== "undefined" && el instanceof SVGElement) ||
    String((el && el.namespaceURI) || "") === "http://www.w3.org/2000/svg";

  const isPrunableHiddenSubtree = (el) => {
    if (!el) return false;
    if (el.hidden === true) return true;
    const tag = el.tagName;
    if (tag === "BODY" || tag === "HTML" || isSvgEl(el)) return false;
    const op = el.offsetParent;
    if (op === null || (op === undefined && !el.namespaceURI)) {
      if (styleOf(el).display === "none") return true;
    }
    return false;
  };

  const walk = (root, visit, budget, pruneHidden = false) => {
    const doc = root.ownerDocument || document;
    let w = null;
    try {
      w = doc.createTreeWalker(root, 1 , {
        acceptNode: (el) => {
          if (SKIP_SUBTREE.has(el.tagName) || el.id === "__aic_cursor__") return 2 ;
          if (pruneHidden && isPrunableHiddenSubtree(el)) return 2 ;
          return 1 ;
        },
      });
    } catch {
      w = null;
    }
    if (!w) {
      let list;
      try {
        list = root.querySelectorAll("*");
      } catch {
        return;
      }
      const skippedRoots = pruneHidden ? [] : null;
      for (let i = 0; i < list.length; i++) {
        if (budget.stop) return;
        const node = list[i];
        if (node.id === "__aic_cursor__" || SKIP_SUBTREE.has(node.tagName)) continue;
        if (skippedRoots && skippedRoots.length) {
          let underSkipped = false;
          for (let si = skippedRoots.length - 1; si >= 0; si--) {
            if (skippedRoots[si].contains && skippedRoots[si].contains(node)) {
              underSkipped = true;
              break;
            }
          }
          if (underSkipped) continue;
        }
        if (pruneHidden && isPrunableHiddenSubtree(node)) {
          skippedRoots.push(node);
          continue;
        }
        if (++budget.n > budget.max) {
          budget.stop = true;
          return;
        }
        visit(node);
        const sr = shadowOf(node);
        if (sr) walk(sr, visit, budget, pruneHidden);
      }
      return;
    }
    let el;
    while ((el = w.nextNode())) {
      if (budget.stop) return;
      if (++budget.n > budget.max) {
        budget.stop = true;
        return;
      }
      visit(el);
      const sr = shadowOf(el);
      if (sr) walk(sr, visit, budget, pruneHidden);
    }
  };

  const txt = (el) => {
    try {
      return String(el.innerText || el.textContent || "").trim().replace(/\s+/g, " ");
    } catch {
      return "";
    }
  };

  const desc = (el) => {
    if (!el) return "(空)";
    let s = "<" + String(el.tagName || "?").toLowerCase();
    try {
      if (el.id) s += ' id="' + String(el.id).slice(0, 40) + '"';
    } catch {}
    try {
      const c = el.getAttribute && el.getAttribute("class");
      if (c) s += ' class="' + String(c).slice(0, 40) + '"';
    } catch {}
    s += ">";
    const t = txt(el).slice(0, 40);
    return t ? s + " " + t : s;
  };

  const styleOf = (el) => {
    try {
      const v = el.ownerDocument && el.ownerDocument.defaultView;
      if (v && v.getComputedStyle) return v.getComputedStyle(el) || {};
    } catch {}
    try {
      return getComputedStyle(el) || {};
    } catch {
      return {};
    }
  };

  const box = (el) => {
    let r;
    try {
      r = el.getBoundingClientRect();
    } catch {
      r = null;
    }
    if (!r) return { x: 0, y: 0, w: 0, h: 0 };
    return {
      x: r.left !== undefined ? r.left : r.x || 0,
      y: r.top !== undefined ? r.top : r.y || 0,
      w: r.width || 0,
      h: r.height || 0,
    };
  };

  const accName = (el) => {
    try {
      const aria = el.getAttribute("aria-label");
      if (aria) return aria.trim().slice(0, 120);
      const by = el.getAttribute("aria-labelledby");
      if (by) {
        let root = document;
        try {
          const r = el.getRootNode && el.getRootNode();
          if (r && r.getElementById) root = r;
        } catch {}
        const t = by
          .split(/\s+/)
          .map((id) => (root.getElementById(id) || {}).textContent || "")
          .join(" ")
          .trim();
        if (t) return t.slice(0, 120);
      }
      if (el.tagName === "INPUT") {
        if (el.labels && el.labels.length) return (el.labels[0].textContent || "").trim().slice(0, 120);
        if (el.placeholder) return el.placeholder.trim().slice(0, 120);
        if (el.type === "image") {
          const alt = el.alt || (el.getAttribute && el.getAttribute("alt")) || "";
          if (alt) return String(alt).trim().slice(0, 120);
        }
        if (el.value && (el.type === "submit" || el.type === "button")) return String(el.value).trim().slice(0, 120);
      }
      if (el.tagName === "IMG" || el.tagName === "AREA") {
        return String(el.alt || (el.getAttribute && el.getAttribute("alt")) || "").trim().slice(0, 120);
      }
    } catch {}
    let secretCe = false;
    try {
      const ce = el.getAttribute("contenteditable");
      secretCe = ce !== null && ce !== "false" && isSecretField(el);
    } catch {}
    const t = secretCe ? "" : txt(el).slice(0, 120);
    if (t) return t;
    try {
      const ce = el.getAttribute("contenteditable");
      if (ce !== null && ce !== "false") {
        const ph = el.getAttribute("aria-placeholder") || el.getAttribute("data-placeholder");
        if (ph) return String(ph).trim().slice(0, 120);
      }
    } catch {}
    return t;
  };

  const isSecretField = (el) => {
    try {
      const t = String(el.type || "").toLowerCase();
      if (t === "password" || t === "hidden") return true;
      const ac = String(el.getAttribute("autocomplete") || "").toLowerCase();
      if (!ac) return false;
      return /(^|\s|-)(current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp|cc-exp-month|cc-exp-year)(\s|$)/.test(
        ac.replace(/\s+/g, " ")
      );
    } catch {
      return false;
    }
  };

  const roleOf = (el) => {
    let explicit = null;
    try {
      explicit = el.getAttribute("role");
    } catch {}
    if (explicit) {
      const first = String(explicit).trim().toLowerCase().split(/\s+/)[0];
      if (first) return first;
    }
    const tag = String(el.tagName || "").toLowerCase();
    if (tag === "a" || tag === "area") {
      let hasHref = false;
      try {
        hasHref = !!(el.hasAttribute && el.hasAttribute("href"));
      } catch {}
      return hasHref ? "link" : "generic";
    }
    if (tag === "button" || tag === "summary") return "button";
    if (tag === "select") {
      return el.multiple || Number(el.size) > 1 ? "listbox" : "combobox";
    }
    if (tag === "textarea") return "textbox";
    if (tag === "input") {
      const t = String(el.type || "text").toLowerCase();
      if (t === "checkbox") return "checkbox";
      if (t === "radio") return "radio";
      if (t === "submit" || t === "button" || t === "reset" || t === "image") return "button";
      if (t === "range") return "slider";
      if (t === "number") return "spinbutton";
      if (t === "search") return "searchbox";
      if (t === "hidden") return "generic";
      return "textbox";
    }
    try {
      const ce = el.getAttribute("contenteditable");
      if (ce !== null && String(ce).toLowerCase() !== "false") return "textbox";
    } catch {}
    return "generic";
  };

  const isVisibleEl = (el, pre) => {
    const b = pre || box(el);
    if (b.w < 1 || b.h < 1) return false;
    const s = styleOf(el);
    if (s.display === "none" || s.visibility === "hidden" || s.visibility === "collapse") return false;
    if (String(s.opacity) === "0") return false;
    return true;
  };

  const deepHit = (doc, x, y) => {
    let node = null;
    try {
      node = doc.elementFromPoint(x, y);
    } catch {
      return null;
    }
    let guard = 0;
    while (node && guard++ < 32) {
      const sr = shadowOf(node);
      if (!sr || !sr.elementFromPoint) break;
      let inner = null;
      try {
        inner = sr.elementFromPoint(x, y);
      } catch {
        inner = null;
      }
      if (!inner || inner === node) break;
      node = inner;
    }
    return node;
  };

  const inside = (target, node) => {
    let n = node;
    let guard = 0;
    while (n && guard++ < 400) {
      if (n === target) return true;
      let p = null;
      try {
        p = n.parentNode || null;
      } catch {}
      if (p && p.nodeType === 11) p = p.host || null;
      if (!p) {
        try {
          const r = n.getRootNode && n.getRootNode();
          p = r && r.host ? r.host : null;
        } catch {}
      }
      n = p;
    }
    return false;
  };

  const sameControl = (target, node) => {
    if (!target || !node) return false;
    if (inside(target, node)) return true;
    try {
      const lbl = node.closest && node.closest("label");
      if (lbl) {
        if (lbl.control === target) return true;
        const forId = lbl.htmlFor || (lbl.getAttribute && lbl.getAttribute("for"));
        if (forId && target.id && String(forId) === String(target.id)) return true;
        if (!forId && !lbl.control && inside(lbl, target)) {
          const firstCtrl = lbl.querySelector && lbl.querySelector('button,input:not([type="hidden" i]),select,textarea');
          if (firstCtrl === target) return true;
        }
      }
      if (target.labels && target.labels.length) {
        for (let i = 0; i < target.labels.length; i++) {
          const l = target.labels[i];
          if (l && (l === node || inside(l, node))) return true;
        }
      }
    } catch {}
    return false;
  };

  const frameChain = (px, py, doCheck) => {
    let ox = 0;
    let oy = 0;
    let w = W;
    let exact = true;
    let blocked = null;
    let hiddenFrame = false;
    let guard = 0;
    while (w && w.top && w !== w.top && guard++ < 20) {
      let fe = null;
      try {
        fe = w.frameElement;
      } catch {
        fe = null;
      }
      if (!fe) {
        exact = false;
        break;
      }
      let pwin = null;
      try {
        pwin = fe.ownerDocument.defaultView;
      } catch {}
      if (!pwin) {
        exact = false;
        break;
      }
      const r = box(fe);
      let cs = {};
      try {
        cs = pwin.getComputedStyle(fe) || {};
      } catch {}
      if (r.w < 1 || r.h < 1 || cs.display === "none" || cs.visibility === "hidden") hiddenFrame = true;
      ox += r.x + (fe.clientLeft || 0) + (parseFloat(cs.paddingLeft) || 0);
      oy += r.y + (fe.clientTop || 0) + (parseFloat(cs.paddingTop) || 0);
      if (doCheck && !blocked) {
        const hx = px + ox;
        const hy = py + oy;
        const pw = pwin.innerWidth || 0;
        const ph = pwin.innerHeight || 0;
        if (hx >= 0 && hy >= 0 && hx < pw && hy < ph) {
          let hit = null;
          try {
            hit = pwin.document.elementFromPoint(hx, hy);
          } catch {}
          if (hit && hit !== fe) blocked = desc(hit);
        }
      }
      w = pwin;
    }
    const atTop = exact && (!w || !w.top || w === w.top);
    let topViewport = null;
    if (atTop) {
      try {
        topViewport = { w: w.innerWidth || 0, h: w.innerHeight || 0 };
      } catch {}
    }
    return { ox, oy, exact: atTop, blocked, topViewport, hiddenFrame };
  };

  const scrollIn = (el, block) => {
    const inline = block === "center" ? "center" : "nearest";
    try {
      el.scrollIntoView({ block, inline, behavior: "instant" });
      return true;
    } catch {}
    try {
      el.scrollIntoView({ block, inline });
      return true;
    } catch {}
    try {
      el.scrollIntoView();
      return true;
    } catch {}
    return false;
  };

  const scrollAncestorFrames = () => {
    let w = W;
    let guard = 0;
    while (w && w.top && w !== w.top && guard++ < 20) {
      let fe = null;
      try {
        fe = w.frameElement;
      } catch {
        fe = null;
      }
      if (!fe) return;
      scrollIn(fe, "nearest");
      try {
        w = fe.ownerDocument.defaultView;
      } catch {
        return;
      }
    }
  };

  const parentOf = (n) => {
    let p = null;
    try {
      p = n.parentElement || null;
    } catch {}
    if (!p) {
      try {
        const q = n.parentNode;
        if (q && q.nodeType === 1) p = q;
      } catch {}
    }
    if (!p) {
      try {
        const r = n.getRootNode && n.getRootNode();
        if (r && r.host) p = r.host;
      } catch {}
    }
    return p;
  };

  const clipperOf = (el) => {
    const eb = box(el);
    let n = parentOf(el);
    let guard = 0;
    while (n && n.nodeType === 1 && guard++ < 60) {
      const cs = styleOf(n);
      const ov = [cs.overflow, cs.overflowX, cs.overflowY].filter(Boolean).join(" ");
      if (/hidden|clip|auto|scroll/.test(ov)) {
        const nb = box(n);
        if (nb.w >= 1 && nb.h >= 1) {
          const outside =
            eb.x + eb.w <= nb.x + 1 || eb.y + eb.h <= nb.y + 1 || eb.x >= nb.x + nb.w - 1 || eb.y >= nb.y + nb.h - 1;
          if (outside) {
            let canScroll = false;
            try {
              canScroll =
                !/\bclip\b/.test(ov) && (n.scrollHeight > n.clientHeight + 1 || n.scrollWidth > n.clientWidth + 1);
            } catch {}
            return { el: n, canScroll, ov: ov.trim() };
          }
        }
      }
      n = parentOf(n);
    }
    return null;
  };

  const stuckOf = (el) => {
    let n = el;
    let guard = 0;
    while (n && n.nodeType === 1 && guard++ < 60) {
      const p = String(styleOf(n).position || "");
      if (p === "fixed" || p === "sticky") return { el: n, position: p };
      n = parentOf(n);
    }
    return null;
  };

  const disabledOf = (el) => {
    try {
      if (el.disabled === true) return "disabled 属性";
      if (el.getAttribute && el.getAttribute("aria-disabled") === "true") return 'aria-disabled="true"';
      if (el.closest && el.closest("fieldset[disabled]")) return "所在的 <fieldset> 被 disabled";
    } catch {}
    return null;
  };

  const clipNote = (el) => {
    const c = clipperOf(el);
    const s = stuckOf(el);
    const out = {};
    if (c) out.clippedBy = { who: desc(c.el), canScroll: c.canScroll, overflow: c.ov };
    if (s) out.stuck = { who: desc(s.el), position: s.position };
    return out;
  };

  const actionable = (el, force) => {
    const vw = W.innerWidth || 0;
    const vh = W.innerHeight || 0;

    let b = box(el);
    let scrolled = false;
    const offscreen = (r) => r.x + r.w <= 0 || r.y + r.h <= 0 || r.x >= vw || r.y >= vh;
    const SLIVER_MIN_PX = 6;
    const sliver = (r) => {
      if (r.x < 0 && r.x + r.w > 0 && r.x + r.w < SLIVER_MIN_PX) return true;
      if (r.x < vw && r.x + r.w > vw && vw - r.x < SLIVER_MIN_PX) return true;
      if (r.y < 0 && r.y + r.h > 0 && r.y + r.h < SLIVER_MIN_PX) return true;
      if (r.y < vh && r.y + r.h > vh && vh - r.y < SLIVER_MIN_PX) return true;
      return false;
    };
    if (el.scrollIntoView) {
      if (offscreen(b)) {
        scrolled = scrollIn(el, "center");
        b = box(el);
      } else if (sliver(b)) {
        scrolled = scrollIn(el, "center") || scrolled;
        b = box(el);
      } else {
        const c0 = clipperOf(el);
        if (c0 && c0.canScroll) {
          scrolled = scrollIn(el, "center") || scrolled;
          b = box(el);
        }
      }
    }

    const center = { x: Math.round(b.x + b.w / 2), y: Math.round(b.y + b.h / 2) };
    if (force) return { ok: true, x: center.x, y: center.y, scrolled, forced: true };

    if (b.w < 1 || b.h < 1) {
      return { code: "hidden", msg: `尺寸为 0（${Math.round(b.w)}×${Math.round(b.h)}）`, scrolled };
    }
    const s = styleOf(el);
    if (s.display === "none") return { code: "hidden", msg: "CSS display:none", scrolled };
    if (s.visibility === "hidden" || s.visibility === "collapse") {
      return { code: "hidden", msg: `CSS visibility:${s.visibility}`, scrolled };
    }
    if (String(s.opacity) === "0") return { code: "hidden", msg: "CSS opacity:0", scrolled };

    const dis = disabledOf(el);
    if (dis) return { code: "disabled", msg: dis, scrolled };
    if (s.pointerEvents === "none") return { code: "pointerEvents", msg: "CSS pointer-events:none", scrolled };

    const ix0 = Math.max(0, b.x);
    const iy0 = Math.max(0, b.y);
    const ix1 = Math.min(vw, b.x + b.w);
    const iy1 = Math.min(vh, b.y + b.h);
    if (ix1 - ix0 < 1 || iy1 - iy0 < 1) {
      return {
        code: "offscreen",
        msg: `滚动后仍在视口外（元素在 ${Math.round(b.x)},${Math.round(b.y)} 尺寸 ${Math.round(b.w)}×${Math.round(b.h)}，视口 ${vw}×${vh}）`,
        scrolled,
        ...clipNote(el),
      };
    }

    const cx = (ix0 + ix1) / 2;
    const cy = (iy0 + iy1) / 2;
    const dx = Math.max(1, (ix1 - ix0) / 4);
    const dy = Math.max(1, (iy1 - iy0) / 4);
    const cand = [
      [cx, cy],
      [cx - dx, cy - dy],
      [cx + dx, cy - dy],
      [cx - dx, cy + dy],
      [cx + dx, cy + dy],
      [ix0 + 1, cy],
      [ix1 - 1, cy],
      [cx, iy0 + 1],
      [cx, iy1 - 1],
    ];
    let blocker;
    let sawAny = false;
    for (const pt of cand) {
      const px = pt[0];
      const py = pt[1];
      if (px < 0 || py < 0 || px >= vw || py >= vh) continue;
      const hit = deepHit(document, px, py);
      if (hit) sawAny = true;
      if (hit && sameControl(el, hit)) {
        return { ok: true, x: Math.round(px), y: Math.round(py), scrolled, hit: desc(hit) };
      }
      if (blocker === undefined) blocker = hit || null;
    }
    const note = clipNote(el);
    if (note.clippedBy) {
      return {
        code: "clipped",
        msg: `矩形算在视口里，但它被祖先容器 ${note.clippedBy.who}（overflow:${note.clippedBy.overflow}）裁掉了，那块像素没有画出来`,
        scrolled,
        ...note,
      };
    }
    let transientBusy = false;
    if (blocker) {
      try {
        const busyEl = blocker.closest && blocker.closest('[aria-busy="true"], [role="progressbar"]');
        if (busyEl) {
          const bs = styleOf(busyEl);
          transientBusy = bs.display !== "none" && bs.visibility !== "hidden" && String(bs.opacity) !== "0";
        }
      } catch {}
    }
    return {
      code: "occluded",
      msg: blocker ? `被 ${desc(blocker)} 挡住` : sawAny ? "命中的是别的元素" : "该位置命中不到任何元素（可能整块区域被裁掉了）",
      blockerClass: blocker ? String((blocker.getAttribute && blocker.getAttribute("class")) || blocker.className || "") : "",
      transientBusy,
      scrolled,
    };
  };

  const failMsg = (ref, el, res) => {
    const who = `${ref} ${desc(el)}`;
    const tail = "确需强行下发传 force:true（后果自负：可能点在别的东西上）。";
    if (res.code === "hidden") {
      return (
        `不可操作（hidden）：${who} 当前不可见（${res.msg}）。` +
        `它多半在折叠的面板、没展开的下拉或隐藏的标签页里——先点开承载它的容器，再重新 browser_read_page 取新的 ref。` +
        tail
      );
    }
    if (res.code === "disabled") {
      return (
        `不可操作（disabled）：${who} 处于禁用状态（${res.msg}），点下去不会触发任何处理函数，页面不会有任何反应。` +
        `先满足它的启用条件（常见：必填项没填完、协议没勾选、表单校验没过），再重试。` +
        tail
      );
    }
    if (res.code === "pointerEvents") {
      return (
        `不可操作（pointer-events）：${who} 的 ${res.msg}，它根本不接收鼠标事件，点击会穿透到下层元素。` +
        `这通常是禁用态的写法，也可能你要点的其实是它的父元素或子元素——重新 read_page 看看周围。` +
        tail
      );
    }
    if (res.code === "clipped") {
      const c = res.clippedBy || {};
      return (
        `不可操作（clipped）：${who} ${res.msg}。` +
        (c.canScroll
          ? `那个容器还能滚，**已经替你滚过一次了**，它仍然露不出来——多半是虚拟滚动（内容随滚动重建）` +
            `或者里面还有一层裁剪。把鼠标放到那个容器上用 browser_scroll 手动滚一段（x/y 就是滚轮落点），` +
            `滚完重新 browser_read_page 拿新的 ref；或者直接 browser_eval 调它的处理函数。`
          : `那个容器滚不动（overflow:clip 或内容没超出），再怎么滚也露不出来——换个入口：先展开/切换承载它的面板，或直接 browser_eval 调它的处理函数。`) +
        tail
      );
    }
    if (res.code === "offscreen") {
      const c = res.clippedBy;
      const s = res.stuck;
      let why = "可能被固定头部/侧栏挤出去了，或者它在一个内部滚动容器里——用 browser_scroll 滚动后重新 read_page。";
      if (c) {
        why = c.canScroll
          ? `它在内部滚动容器 ${c.who}（overflow:${c.overflow}）里，容器自己没滚到位——把滚轮落点放到那个容器上再 browser_scroll。`
          : `它被祖先容器 ${c.who}（overflow:${c.overflow}）裁掉了，而那个容器滚不动，再怎么滚也露不出来——换个入口：先展开/切换承载它的面板，或用 browser_eval 直接触发它的行为。`;
      } else if (s) {
        why = `它（或祖先 ${s.who}）是 position:${s.position}，位置不跟随页面滚动，滚多少都没用——多半是它被 CSS 放在了视口之外，检查是不是要先打开某个抽屉/菜单让它滑进来。`;
      }
      return `不可操作（offscreen）：${who} ${res.msg}。${why}${tail}`;
    }
    if (res.code === "occluded") {
      return (
        `不可操作（occluded）：${who} ${res.msg}，点下去会打在遮挡物上而不是它，页面会做出完全不同的反应。` +
        `遮挡物一般是 cookie 横幅、登录弹窗、加载遮罩或侧边抽屉——先把它关掉（read_page 找它的关闭按钮再点），或者滚动让它离开。` +
        tail
      );
    }
    return `不可操作：${who} ${res.msg || ""}`;
  };

  const slots = W.__aicRefs || (W.__aicRefs = []);
  let slotIndex = W.__aicRefIndex;
  if (!slotIndex) {
    try {
      slotIndex = W.__aicRefIndex = new WeakMap();
    } catch {
      slotIndex = null;
    }
  }
  const slotFor = (el) => {
    if (slotIndex) {
      const n = slotIndex.get(el);
      if (n && slots[n - 1] === el) return n;
    }
    slots.push(el);
    const n = slots.length;
    if (slotIndex) slotIndex.set(el, n);
    return n;
  };

  if (op === "boxof") {
    const el = (W.__aicRefs || [])[Number(A.idx) - 1];
    if (!el) return { ok: false };
    const b = box(el);
    return { ok: true, box: [Math.round(b.x), Math.round(b.y), Math.round(b.w), Math.round(b.h)] };
  }

  if (op === "witness") {
    const KINDS = ["pointerdown", "mousedown", "click"];
    let w = W.__aicWitness;
    if (!w) {
      w = W.__aicWitness = { armed: false, onTarget: [], elsewhere: [], el: null, fn: null };
      const global = (e) => {
        if (!w.armed) return;
        if (!e || !e.target) return;
        if (w.el && sameControl(w.el, e.target)) {
          if (w.onTarget.length < 8 && !inside(w.el, e.target)) w.onTarget.push(e.type);
          return;
        }
        if (w.elsewhere.length >= 8) return;
        try {
          w.elsewhere.push({ type: e.type, what: desc(e.target) });
        } catch {}
      };
      for (const t of KINDS) {
        try {
          addEventListener(t, global, true);
        } catch {}
      }
    }
    const detach = () => {
      if (w.el && w.fn) {
        for (const t of KINDS) {
          try {
            w.el.removeEventListener(t, w.fn, true);
          } catch {}
        }
      }
      w.el = null;
      w.fn = null;
    };

    const snapState = (target) => {
      try {
        if (!target) return null;
        return {
          expanded: target.getAttribute?.("aria-expanded") ?? null,
          state: target.getAttribute?.("data-state") ?? null,
          selected: target.getAttribute?.("aria-selected") ?? null,
          checked: target.getAttribute?.("aria-checked") ?? null,
          pressed: target.getAttribute?.("aria-pressed") ?? null,
          open: typeof target.hasAttribute === "function" ? target.hasAttribute("open") : false,
        };
      } catch {
        return null;
      }
    };
    const countPopups = () => {
      try {
        return document.querySelectorAll(
          '[role="listbox"],[role="menu"],[role="dialog"],[data-radix-popper-content-wrapper],[data-state="open"]'
        ).length;
      } catch {
        return 0;
      }
    };

    if (A.arm) {
      detach();
      w.armed = true;
      w.onTarget = [];
      w.elsewhere = [];
      const el = (W.__aicRefs || [])[Number(A.idx) - 1] || null;
      if (!el) return { ok: false };
      w.beforeState = snapState(el);
      w.beforePopups = countPopups();
      const fn = (e) => {
        if (!w.armed || w.onTarget.length >= 8) return;
        w.onTarget.push(e && e.type);
      };
      w.el = el;
      w.fn = fn;
      for (const t of KINDS) {
        try {
          el.addEventListener(t, fn, true);
        } catch {}
      }
      return { ok: true };
    }

    w.armed = false;
    let stateChanged = false;
    if (w.beforeState && w.el) {
      const afterState = snapState(w.el);
      if (afterState) {
        for (const k of ["expanded", "state", "selected", "checked", "pressed", "open"]) {
          if (afterState[k] !== w.beforeState[k]) {
            stateChanged = true;
            break;
          }
        }
      }
    }
    if (!stateChanged && typeof w.beforePopups === "number" && countPopups() > w.beforePopups) {
      stateChanged = true;
    }
    w.beforeState = null;
    w.beforePopups = 0;
    detach();
    const out = { ok: true, onTarget: w.onTarget.slice(), elsewhere: w.elsewhere.slice(), url: location.href, stateChanged };
    w.onTarget = [];
    w.elsewhere = [];
    return out;
  }

  if (op === "resolve") {
    const refs = W.__aicRefs || [];
    const el = refs[Number(A.idx) - 1];
    if (!el) {
      return {
        error:
          `${A.ref} 不存在或已失效——本页从来没发过这个号，或者它指向的元素已经被回收。` +
          `重新 browser_read_page（或 browser_refresh_refs，只回元素表不回正文）。`,
      };
    }
    let connected = true;
    try {
      connected = el.isConnected !== false;
    } catch {}
    if (!connected) {
      return {
        error:
          `${A.ref} 已从 DOM 移除（页面把这块内容重绘过了），请重新 browser_read_page 或 browser_refresh_refs。` +
          `注意：只是滚动或点击**不会**让 ref 失效，元素真的被换掉才会。`,
      };
    }

    scrollAncestorFrames();
    const res = actionable(el, !!A.force);
    const rb = box(el);
    const nowBox = [Math.round(rb.x), Math.round(rb.y), Math.round(rb.w), Math.round(rb.h)];
    if (!res.ok)
      return {
        error: failMsg(A.ref, el, res),
        code: res.code,
        blockerClass: res.blockerClass || "",
        transientBusy: !!res.transientBusy,
        box: nowBox,
      };

    const chain = frameChain(res.x, res.y, !A.force);
    if (chain.blocked) {
      return {
        code: "occluded",
        box: nowBox,
        error:
          `不可操作（occluded）：${A.ref} ${desc(el)} 在 iframe（${location.href}）里，而这个 iframe 在外层页面上` +
          `被 ${chain.blocked} 盖住了，点下去打的是外层那个元素。先在外层页面把它关掉，或改用 browser_new_tab 直接打开 ${location.href}。` +
          "确需强行下发传 force:true。",
      };
    }
    const isTop = !W.top || W === W.top;
    return {
      ok: true,
      x: res.x,
      y: res.y,
      box: nowBox,
      tag: String(el.tagName || "").toLowerCase(),
      name: accName(el).slice(0, 60),
      hit: res.hit,
      scrolled: res.scrolled,
      forced: res.forced,
      frameUrl: location.href,
      isTop,
      viewport: { w: W.innerWidth || 0, h: W.innerHeight || 0 },
      offset: { x: chain.ox, y: chain.oy, exact: chain.exact },
      topViewport: chain.topViewport,
    };
  }

  const SEL =
    'a[href], area[href], button, input:not([type="hidden" i]), select, textarea, summary, [role], [onclick], [tabindex]:not([tabindex="-1"]), [contenteditable]:not([contenteditable="false" i])';
  const TRUE_INTERACTIVE_SEL =
    'a[href], area[href], button, input:not([type="hidden" i]), select, textarea, summary, [onclick], [contenteditable]:not([contenteditable="false" i])';
  const CURSOR_WRAPPER_TAGS = new Set([
    "HTML", "BODY", "MAIN", "SECTION", "ARTICLE", "NAV", "ASIDE", "HEADER", "FOOTER",
    "UL", "OL", "TABLE", "TBODY", "THEAD", "TFOOT", "TR", "FORM", "FIELDSET",
  ]);
  const NONINTERACTIVE_ROLES = {
    presentation: 1, none: 1, list: 1, listitem: 1, group: 1, region: 1, main: 1, img: 1,
    banner: 1, contentinfo: 1, navigation: 1, article: 1, complementary: 1, separator: 1,
    paragraph: 1, figure: 1, definition: 1, term: 1, note: 1, document: 1, generic: 1,
  };
  const isContainerWrapper = (el) => {
    try {
      const cs = styleOf(el);
      const scrollable =
        ((cs.overflowY === "auto" || cs.overflowY === "scroll") && el.scrollHeight > el.clientHeight + 2) ||
        ((cs.overflowX === "auto" || cs.overflowX === "scroll") && el.scrollWidth > el.clientWidth + 2);
      if (scrollable) return true;
      if (el.querySelector && el.querySelector(TRUE_INTERACTIVE_SEL)) return true;
    } catch {}
    return false;
  };
  const childCountOf = (el) => {
    if (typeof el.childElementCount === "number") return el.childElementCount;
    if (el.children && typeof el.children.length === "number") return el.children.length;
    if (el._children && typeof el._children.length === "number") return el._children.length;
    return 0;
  };
  const classifyInteractiveEl = (el, cursorBudget, allowExplicitRole = "") => {
    const tag = el.tagName;
    if (tag === "IFRAME" || tag === "FRAME") return null;
    if (tag === "INPUT" && String(el.type || "").toLowerCase() === "hidden") return null;
    let m = false;
    try {
      m = !!(el.matches && el.matches(SEL));
    } catch {
      m = false;
    }
    if (m) {
      const b = box(el);
      if (!isVisibleEl(el, b)) return null;
      const role = roleOf(el);
      const roleLow = String(role).toLowerCase();
      if (NONINTERACTIVE_ROLES[roleLow] && (!allowExplicitRole || roleLow !== allowExplicitRole)) {
        let isTrueCtrl = false;
        try {
          isTrueCtrl = !!(el.matches && el.matches(TRUE_INTERACTIVE_SEL));
        } catch {}
        if (!isTrueCtrl) {
          const rawTab = el.getAttribute && el.getAttribute("tabindex");
          const focusable = rawTab !== null && rawTab !== undefined && String(rawTab).trim() !== "-1";
          if (role !== "generic" || !focusable || isContainerWrapper(el)) return null;
        }
      }
      return { b, role, name: accName(el) };
    }
    if (!cursorBudget || cursorBudget.n >= 600) return null;
    if (el.hidden === true || isSvgEl(el) || CURSOR_WRAPPER_TAGS.has(tag)) return null;
    const kids = childCountOf(el);
    if (kids > 12) return null;
    cursorBudget.n++;
    if (styleOf(el).cursor !== "pointer") return null;
    const p = parentOf(el);
    if (p && styleOf(p).cursor === "pointer") return null;
    const b = box(el);
    if (!isVisibleEl(el, b)) return null;
    if (tag === "LABEL") {
      let ctl = el.control || null;
      if (!ctl) {
        const forId = el.htmlFor || (el.getAttribute && el.getAttribute("for"));
        if (forId && document.getElementById) ctl = document.getElementById(forId);
      }
      if (ctl && isVisibleEl(ctl)) return null;
    }
    const nm = String(accName(el) || "").trim();
    if (!nm || nm.length > 120) return null;
    if (kids > 0 && el.querySelectorAll) {
      let sub = [];
      try {
        sub = el.querySelectorAll(SEL);
      } catch {}
      for (let i = 0; i < sub.length; i++) {
        const d = sub[i];
        if (!isVisibleEl(d)) continue;
        const dRole = String(roleOf(d)).toLowerCase();
        let dTrue = false;
        try {
          dTrue = !!(d.matches && d.matches(TRUE_INTERACTIVE_SEL));
        } catch {}
        const dRawTab = d.getAttribute && d.getAttribute("tabindex");
        const dFocusable = dRawTab !== null && dRawTab !== undefined && String(dRawTab).trim() !== "-1";
        if (dTrue || !NONINTERACTIVE_ROLES[dRole] || (dRole === "generic" && dFocusable && !isContainerWrapper(d))) {
          return null;
        }
      }
    }
    let explicitRole = "";
    try {
      const r = el.getAttribute && el.getAttribute("role");
      if (r) explicitRole = String(r).trim().toLowerCase().split(/\s+/)[0];
    } catch {}
    return { b, role: explicitRole || "button", name: nm };
  };

  const hasAnyFrames = () => {
    try {
      if (document.querySelector("iframe,frame")) return true;
    } catch {}
    return false;
  };

  const queryShadowRoots = (root, sel, sink, bud) => {
    walk(
      root,
      (el) => {
        const sr = shadowOf(el);
        if (!sr) return;
        try {
          const hits = sr.querySelectorAll(sel);
          for (let i = 0; i < hits.length; i++) sink.push(hits[i]);
        } catch {}
        queryShadowRoots(sr, sel, sink, bud);
      },
      bud,
      false
    );
  };

  if (op === "locateBatch") {
    const reqItems = Array.isArray(A.items) ? A.items : [];
    const framesExist = hasAnyFrames();
    const normWS = (s) => String(s == null ? "" : s).replace(/\s+/g, " ").trim();
    let interactiveList = null;
    const getInteractiveList = () => {
      if (interactiveList) return interactiveList;
      interactiveList = [];
      const locBudget = { n: 0, max: 30000, stop: false };
      const curBudget = { n: 0 };
      walk(
        document,
        (el) => {
          const info = classifyInteractiveEl(el, curBudget, "");
          if (!info) return;
          interactiveList.push({
            el,
            role: String(info.role || "").toLowerCase(),
            name: normWS(info.name),
            b: info.b,
          });
        },
        locBudget,
        true
      );
      return interactiveList;
    };

    const out = [];
    for (let i = 0; i < reqItems.length; i++) {
      const it = reqItems[i] || {};
      if (it.kind === "ref") {
        const el = (W.__aicRefs || [])[Number(it.idx) - 1];
        if (!el || el.isConnected === false) {
          out.push({ ok: false });
          continue;
        }
        try {
          el.setAttribute(String(it.attr), "");
          out.push({ ok: true, ref: `ref_${it.idx}`, idx: Number(it.idx), attr: it.attr });
        } catch {
          out.push({ ok: false });
        }
        continue;
      }
      if (it.kind === "selector") {
        const sel = String(it.selector || "").trim();
        let list = null;
        try {
          list = document.querySelectorAll(sel);
        } catch {
          out.push({ ok: false });
          continue;
        }
        const all = Array.prototype.slice.call(list || []);
        if (!all.length) {
          const bud = { n: 0, max: 30000, stop: false };
          queryShadowRoots(document, sel, all, bud);
        }
        if (!all.length) {
          out.push({ ok: false, hasFrames: framesExist });
          continue;
        }
        const visible = [];
        for (let k = 0; k < all.length; k++) {
          try {
            if (all[k].hidden !== true && isVisibleEl(all[k])) visible.push(all[k]);
          } catch {}
        }
        if (visible.length > 1 || (visible.length === 0 && all.length > 1) || framesExist) {
          out.push({ ok: false });
          continue;
        }
        const picked = visible[0] || all[0];
        const idx = slotFor(picked);
        try {
          picked.setAttribute(String(it.attr), "");
          out.push({ ok: true, ref: `ref_${idx}`, idx, attr: it.attr });
        } catch {
          out.push({ ok: false });
        }
        continue;
      }
      if (it.kind === "roleName") {
        if (framesExist) {
          out.push({ ok: false });
          continue;
        }
        const wantRole = it.role ? normWS(it.role).toLowerCase() : "";
        const wantName = it.name !== undefined && it.name !== null ? normWS(it.name) : "";
        if (wantRole && NONINTERACTIVE_ROLES[wantRole]) {
          out.push({ ok: false });
          continue;
        }
        const pool = getInteractiveList();
        let hitEl = null;
        let hits = 0;
        for (let k = 0; k < pool.length; k++) {
          const cand = pool[k];
          if (wantRole && cand.role !== wantRole) continue;
          if (wantName && cand.name !== wantName) continue;
          hits++;
          if (hits === 1) hitEl = cand.el;
          else break;
        }
        if (hits !== 1 || !hitEl) {
          out.push({ ok: false });
          continue;
        }
        const idx = slotFor(hitEl);
        try {
          hitEl.setAttribute(String(it.attr), "");
          out.push({ ok: true, ref: `ref_${idx}`, idx, attr: it.attr });
        } catch {
          out.push({ ok: false });
        }
        continue;
      }
      out.push({ ok: false });
    }
    return { ok: true, hasFrames: framesExist, items: out };
  }

  if (op === "locate") {
    if (A && A.byRoleName) {
      const normWS = (s) => String(s == null ? "" : s).replace(/\s+/g, " ").trim();
      const wantRole = A.role ? normWS(A.role).toLowerCase() : "";
      const wantName = A.name !== undefined && A.name !== null ? normWS(A.name) : "";
      const allowExplicit =
        wantRole && wantRole !== "generic" && wantRole !== "none" && wantRole !== "presentation" ? wantRole : "";
      const locBudget = { n: 0, max: 30000, stop: false };
      const curBudget = { n: 0 };
      const matches = [];
      let totalMatched = 0;
      walk(
        document,
        (el) => {
          const info = classifyInteractiveEl(el, curBudget, allowExplicit);
          if (!info) return;
          const rLow = String(info.role || "").toLowerCase();
          if (wantRole && rLow !== wantRole) return;
          const nm = normWS(info.name);
          if (wantName && nm !== wantName) return;
          totalMatched++;
          if (matches.length < 6) {
            matches.push({
              idx: slotFor(el),
              role: rLow,
              name: nm,
              x: Math.round(info.b.x + info.b.w / 2),
              y: Math.round(info.b.y + info.b.h / 2),
              w: Math.round(info.b.w),
              h: Math.round(info.b.h),
              what: desc(el),
            });
          }
        },
        locBudget,
        true
      );
      const chain = frameChain(0, 0, false);
      return {
        ok: totalMatched > 0,
        totalMatched,
        matches,
        isTop: !W.top || W === W.top,
        offset: { x: chain.ox, y: chain.oy, exact: chain.exact },
        hiddenFrame: chain.hiddenFrame,
        url: location.href,
        hasFrames: hasAnyFrames(),
      };
    }

    const sel = String(A.selector || "");
    let list = null;
    try {
      list = document.querySelectorAll(sel);
    } catch (e) {
      return {
        badSelector: true,
        error: `selector ${JSON.stringify(sel)} 不是合法的 CSS 选择器：${String((e && e.message) || e)}`,
      };
    }
    const all = Array.prototype.slice.call(list || []);
    if (!all.length) {
      const bud = { n: 0, max: 30000, stop: false };
      queryShadowRoots(document, sel, all, bud);
    }
    if (!all.length) return { notFound: true, url: location.href, count: 0, hasFrames: hasAnyFrames() };
    const visible = [];
    for (const el of all) {
      try {
        if (el.hidden !== true && isVisibleEl(el)) visible.push(el);
      } catch {}
    }
    const picked = visible[0] || all[0];
    return {
      ok: true,
      idx: slotFor(picked),
      count: all.length,
      visibleCount: visible.length,
      what: desc(picked),
      url: location.href,
      hasFrames: hasAnyFrames(),
    };
  }

  if (op === "focusoverlay") {
    const el = (W.__aicRefs || [])[Number(A.idx) - 1];
    if (!el || el.isConnected === false) return { ok: false };
    if (disabledOf(el)) return { ok: false };
    const tag = String(el.tagName || "").toLowerCase();
    const type = String(el.type || "").toLowerCase();
    let isEditable = false;
    if (tag === "textarea") isEditable = true;
    else if (tag === "input") {
      isEditable = !["button", "submit", "reset", "checkbox", "radio", "file", "hidden", "image"].includes(type);
    } else {
      const ce = el.getAttribute && el.getAttribute("contenteditable");
      isEditable = ce !== null && ce !== undefined && String(ce).toLowerCase() !== "false";
    }
    if (!isEditable) return { ok: false };
    const b = box(el);
    if (!isVisibleEl(el, b)) return { ok: false };
    const vw = W.innerWidth || 0;
    const vh = W.innerHeight || 0;
    const cx = Math.round(b.x + b.w / 2);
    const cy = Math.round(b.y + b.h / 2);
    if (cx < 0 || cy < 0 || (vw > 0 && cx >= vw) || (vh > 0 && cy >= vh)) return { ok: false };
    const hit = deepHit(document, cx, cy);
    if (!hit || sameControl(el, hit)) return { ok: false };
    const hitTag = String(hit.tagName || "").toUpperCase();
    if (["A", "BUTTON", "INPUT", "SELECT", "TEXTAREA"].includes(hitTag)) return { ok: false };
    const hitCe = hit.getAttribute && hit.getAttribute("contenteditable");
    if (hitCe !== null && hitCe !== undefined && String(hitCe).toLowerCase() !== "false") return { ok: false };
    const hitTabAttr = hit.getAttribute && hit.getAttribute("tabindex");
    if ((typeof hit.tabIndex === "number" && hit.tabIndex >= 0) || (hitTabAttr !== null && hitTabAttr !== undefined && Number(hitTabAttr) >= 0)) {
      return { ok: false };
    }
    const hitRole = String((hit.getAttribute && hit.getAttribute("role")) || "").trim().toLowerCase();
    if (hitRole && ["button", "link", "checkbox", "radio", "switch", "combobox", "listbox", "menuitem", "tab", "dialog", "alertdialog"].includes(hitRole)) {
      return { ok: false };
    }
    const hb = box(hit);
    if (vw > 0 && vh > 0 && hb.w * hb.h >= vw * vh * 0.6) return { ok: false };
    let sharedAnc = null;
    let cur = parentOf(el);
    for (let hop = 1; hop <= 3 && cur && cur.nodeType === 1; hop++) {
      const cTag = String(cur.tagName || "").toUpperCase();
      if (cTag === "BODY" || cTag === "HTML") break;
      if (inside(cur, hit)) {
        sharedAnc = cur;
        break;
      }
      cur = parentOf(cur);
    }
    if (!sharedAnc) return { ok: false };
    const ab = box(sharedAnc);
    if (vw > 0 && vh > 0 && ab.w * ab.h >= vw * vh * 0.6) return { ok: false };
    for (let n = hit, g = 0; n && n !== sharedAnc && g < 8; n = parentOf(n), g++) {
      const cs = styleOf(n);
      if (cs.position === "fixed") return { ok: false };
      if (n.getAttribute && n.getAttribute("aria-modal") === "true") return { ok: false };
    }
    if (styleOf(sharedAnc).position === "fixed") return { ok: false };
    let controls = [];
    try {
      controls = sharedAnc.querySelectorAll(
        'input:not([type="hidden" i]),textarea,select,button,a[href],[contenteditable]:not([contenteditable="false" i])'
      );
    } catch {
      return { ok: false };
    }
    if (controls.length !== 1 || controls[0] !== el) return { ok: false };
    try {
      if (typeof el.focus === "function") el.focus();
    } catch {}
    let active = document.activeElement;
    for (let g = 0; g < 16 && active && shadowOf(active) && shadowOf(active).activeElement; g++) {
      active = shadowOf(active).activeElement;
    }
    if (active !== el) return { ok: false };
    return {
      ok: true,
      x: cx,
      y: cy,
      tag,
      name: accName(el).slice(0, 60),
    };
  }

  if (op === "extract") {
    const utf8Len = (str) => {
      const s = String(str == null ? "" : str);
      if (typeof TextEncoder !== "undefined") return new TextEncoder().encode(s).length;
      let n = 0;
      for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        if (c < 0x80) n += 1;
        else if (c < 0x800) n += 2;
        else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
          const c2 = s.charCodeAt(i + 1);
          if (c2 >= 0xdc00 && c2 <= 0xdfff) {
            n += 4;
            i++;
          } else n += 3;
        } else n += 3;
      }
      return n;
    };
    const sliceSafe = (s, maxChars) => {
      let end = Math.max(0, Math.min(s.length, Math.floor(maxChars)));
      if (end > 0 && end < s.length) {
        const c = s.charCodeAt(end - 1);
        if (c >= 0xd800 && c <= 0xdbff) end--;
      }
      return s.slice(0, end);
    };
    const fieldsObj = A.fields;
    if (!fieldsObj || typeof fieldsObj !== "object" || Array.isArray(fieldsObj)) {
      return { badExtract: true, error: "extract.fields 必须是非空对象。" };
    }
    const fieldKeys = Object.keys(fieldsObj);
    if (fieldKeys.length < 1 || fieldKeys.length > 30) {
      return { badExtract: true, error: `extract.fields 字段数须在 1..30 之间，收到 ${fieldKeys.length} 个。` };
    }
    const limRaw = A.limit === undefined || A.limit === null ? 50 : Number(A.limit);
    if (!Number.isFinite(limRaw) || limRaw < 1 || limRaw > 200) {
      return { badExtract: true, error: `extract.limit 必须在 1..200 之间，收到 ${JSON.stringify(A.limit)}。` };
    }
    const limit = Math.trunc(limRaw);
    const budgetBytes = Math.max(512, Math.min(8000, Number(A.budgetBytes) || 8000));
    const rootSel = typeof A.root === "string" ? A.root.trim() : "";
    if (rootSel) {
      try {
        document.querySelector(rootSel);
      } catch (e) {
        return {
          badSelector: true,
          error: `extract.root ${JSON.stringify(rootSel)} 不是合法的 CSS 选择器：${String((e && e.message) || e)}`,
        };
      }
    }
    const parsedFields = [];
    for (let i = 0; i < fieldKeys.length; i++) {
      const key = fieldKeys[i];
      const rawSpec = String(fieldsObj[key] == null ? "" : fieldsObj[key]).trim();
      if (!rawSpec) {
        return { badExtract: true, error: `extract.fields[${JSON.stringify(key)}] 不能为空。` };
      }
      let subSel = rawSpec;
      let kind = "text";
      let attrName = "";
      const m = /^(.*?)@(text|href|value|attr:([A-Za-z_][A-Za-z0-9_.:-]*))$/.exec(rawSpec);
      if (m) {
        subSel = m[1].trim();
        if (m[3]) {
          kind = "attr";
          attrName = m[3];
        } else {
          kind = m[2];
        }
      }
      if (subSel) {
        try {
          document.querySelector(subSel);
        } catch (e) {
          return {
            badSelector: true,
            error: `extract.fields[${JSON.stringify(key)}] 的选择器 ${JSON.stringify(subSel)} 不是合法的 CSS 选择器：${String((e && e.message) || e)}`,
          };
        }
      }
      parsedFields.push({ key, subSel, kind, attrName });
    }

    const extContainerSel = typeof A.container === "string" && A.container.trim() ? A.container.trim() : "";
    let extScope = document;
    let extContainerMatched = false;
    let extContainerInvalid = false;
    if (extContainerSel) {
      try {
        const hit = document.querySelector(extContainerSel);
        if (hit) {
          extScope = hit;
          extContainerMatched = true;
        }
      } catch {
        extContainerInvalid = true;
      }
    }
    const chain = frameChain(0, 0, false);
    const isTopFrame = !W.top || W === W.top;
    if (extContainerInvalid) {
      return {
        url: location.href,
        title: document.title,
        isTop: isTopFrame,
        hiddenFrame: chain.hiddenFrame,
        containerInvalid: true,
        rows: [],
        count: 0,
        totalMatched: 0,
      };
    }
    if (extContainerSel && !extContainerMatched) {
      return {
        url: location.href,
        title: document.title,
        isTop: isTopFrame,
        hiddenFrame: chain.hiddenFrame,
        containerMatched: false,
        rows: [],
        count: 0,
        totalMatched: 0,
      };
    }

    const queryOneDeep = (scope, sel) => {
      if (!sel) return scope === document ? document.body || document.documentElement : scope;
      try {
        const direct = scope.querySelector(sel);
        if (direct) return direct;
      } catch {}
      let found = null;
      const bud = { n: 0, max: 30000, stop: false };
      const searchSr = (r) => {
        if (found) return;
        const sr0 = r.nodeType === 1 ? shadowOf(r) : null;
        if (sr0) {
          try {
            const h0 = sr0.querySelector(sel);
            if (h0) {
              found = h0;
              bud.stop = true;
              return;
            }
          } catch {}
          walk(
            sr0,
            (el) => {
              if (found) return;
              const sr = shadowOf(el);
              if (!sr) return;
              try {
                const h = sr.querySelector(sel);
                if (h) {
                  found = h;
                  bud.stop = true;
                }
              } catch {}
            },
            bud,
            false
          );
          if (found) return;
        }
        walk(
          r,
          (el) => {
            if (found) return;
            const sr = shadowOf(el);
            if (!sr) return;
            try {
              const h = sr.querySelector(sel);
              if (h) {
                found = h;
                bud.stop = true;
              }
            } catch {}
          },
          bud,
          false
        );
      };
      searchSr(scope);
      return found;
    };

    const queryAllDeep = (scope, sel) => {
      const out = [];
      const seenEls = typeof Set === "function" ? new Set() : null;
      const visitMatch = (el) => {
        if (!el) return;
        let hit = false;
        try {
          hit = !!(el.matches && el.matches(sel));
        } catch {}
        if (!hit) return;
        if (seenEls) {
          if (seenEls.has(el)) return;
          seenEls.add(el);
        }
        out.push(el);
      };
      const bud = { n: 0, max: 30000, stop: false };
      if (scope && scope.nodeType === 1) {
        const sr0 = shadowOf(scope);
        if (sr0) walk(sr0, visitMatch, bud, false);
      }
      walk(scope, visitMatch, bud, false);
      return out;
    };

    const isHiddenInputEl = (el) => {
      if (!el) return false;
      if (el.tagName === "INPUT" && String(el.type || (el.getAttribute && el.getAttribute("type")) || "").toLowerCase() === "hidden") {
        return true;
      }
      try {
        if (el.matches && el.matches('input[type="hidden" i]')) return true;
      } catch {}
      return false;
    };

    const scrubbedTxt = (el) => {
      let t = txt(el);
      if (!t || !el) return t;
      try {
        const ces = queryAllDeep(el, "[contenteditable]");
        for (let i = 0; i < ces.length; i++) {
          const ce = ces[i];
          const ceAttr = ce.getAttribute ? ce.getAttribute("contenteditable") : null;
          if (ceAttr === "false" || !isSecretField(ce)) continue;
          const ct = txt(ce);
          if (ct) t = t.split(ct).join("[REDACTED]");
        }
      } catch {}
      return t;
    };

    const readFieldVal = (targetEl, spec) => {
      if (!targetEl) return null;
      if (isHiddenInputEl(targetEl) || isSecretField(targetEl)) return "[REDACTED]";
      if (spec.kind === "value" || (spec.kind === "attr" && spec.attrName.toLowerCase() === "value")) {
        if (spec.kind === "value") {
          if (typeof targetEl.value === "string") return targetEl.value;
          if (targetEl.getAttribute) {
            const av = targetEl.getAttribute("value");
            if (av !== null && av !== undefined) return String(av);
          }
          return scrubbedTxt(targetEl);
        }
        return targetEl.getAttribute ? targetEl.getAttribute(spec.attrName) : null;
      }
      if (spec.kind === "href") {
        if (typeof targetEl.href === "string" && targetEl.href) return targetEl.href;
        return targetEl.getAttribute ? targetEl.getAttribute("href") : null;
      }
      if (spec.kind === "attr") {
        return targetEl.getAttribute ? targetEl.getAttribute(spec.attrName) : null;
      }
      return scrubbedTxt(targetEl);
    };

    const roots = rootSel ? queryAllDeep(extScope, rootSel) : [extScope];
    const totalMatched = roots.length;
    const takeCount = Math.min(totalMatched, limit);
    const rows = [];
    let truncated = totalMatched > limit;

    for (let ri = 0; ri < takeCount; ri++) {
      const rootNode = roots[ri];
      const row = {};
      for (let fi = 0; fi < parsedFields.length; fi++) {
        const pf = parsedFields[fi];
        const targetEl = queryOneDeep(rootNode, pf.subSel);
        row[pf.key] = readFieldVal(targetEl, pf);
      }
      const nextRows = rows.concat([row]);
      let bytes = utf8Len(JSON.stringify({ rows: nextRows, count: nextRows.length, totalMatched, truncated: true }));
      if (bytes > budgetBytes) {
        if (rows.length === 0) {
          let longestKey = null;
          for (let iter = 0; iter < 10 && bytes > budgetBytes; iter++) {
            longestKey = null;
            let longestLen = 0;
            for (let fi = 0; fi < parsedFields.length; fi++) {
              const k = parsedFields[fi].key;
              const v = row[k];
              if (typeof v === "string" && v !== "[REDACTED]" && v.length > longestLen) {
                longestLen = v.length;
                longestKey = k;
              }
            }
            if (!longestKey || longestLen <= 16) break;
            const excess = bytes - budgetBytes;
            const curBytes = Math.max(1, utf8Len(row[longestKey]));
            const ratio = Math.max(0.1, (curBytes - excess - 32) / curBytes);
            const nextLen = Math.max(16, Math.min(longestLen - 1, Math.floor(longestLen * ratio)));
            row[longestKey] = sliceSafe(row[longestKey], nextLen);
            bytes = utf8Len(JSON.stringify({ rows: [row], count: 1, totalMatched, truncated: true }));
          }
          rows.push(row);
          truncated = true;
          break;
        }
        truncated = true;
        break;
      }
      rows.push(row);
    }

    return {
      url: location.href,
      title: document.title,
      isTop: isTopFrame,
      hiddenFrame: chain.hiddenFrame,
      ...(extContainerSel ? { containerMatched: extContainerMatched } : {}),
      rows,
      count: rows.length,
      totalMatched,
      ...(truncated ? { truncated: true } : {}),
    };
  }

  if (op === "collect") {
    listenProbe();
    return { got: (W.__aicGot || []).slice(), url: location.href };
  }

  if (op === "scrollframe") {
    const el = (W.__aicKidEls || {})[String(A.tok)];
    if (!el) return { ok: false };
    scrollIn(el, "nearest");
    scrollAncestorFrames();
    return { ok: true, ...measureFrameEl(el) };
  }

  if (op === "markhit") {
    const el = A.tok ? (W.__aicKidEls || {})[String(A.tok)] : (W.__aicRefs || [])[Number(A.idx) - 1];
    if (!el) return { ok: false };
    try {
      if (A.clear) el.removeAttribute("data-aic-hit");
      else el.setAttribute("data-aic-hit", String(A.mark));
      return { ok: true };
    } catch {
      return { ok: false };
    }
  }

  if (op === "stampref") {
    const el = (W.__aicRefs || [])[Number(A.idx) - 1];
    if (!el) return { ok: false };
    try {
      if (el.isConnected === false) return { ok: false };
      if (A.clear) el.removeAttribute(String(A.attr));
      else el.setAttribute(String(A.attr), "");
      return { ok: true };
    } catch {
      return { ok: false };
    }
  }

  if (op === "point") {
    const vw = W.innerWidth || 0;
    const vh = W.innerHeight || 0;
    const x = Number(A.x);
    const y = Number(A.y);
    if (!(x >= 0 && y >= 0 && x < vw && y < vh)) {
      return {
        error:
          `坐标 (${x}, ${y}) 落在视口之外（视口 ${vw}×${vh}），点下去不会有任何效果。` +
          `先 browser_scroll 滚到目标位置，或者改用 browser_read_page 拿 ref 来点（推荐，ref 会自动滚动并检查遮挡）。`,
      };
    }
    const hit = deepHit(document, x, y);
    return { ok: true, hit: desc(hit), viewport: { w: vw, h: vh } };
  }

  if (op === "settle") {
    const now = Date.now();
    if (A && A.stop) {
      const cur0 = W.__aicSettle;
      if (cur0) {
        try {
          if (cur0.timer) clearTimeout(cur0.timer);
        } catch (e) {}
        try {
          if (cur0.obs) cur0.obs.disconnect();
        } catch (e) {}
        W.__aicSettle = null;
      }
      return { ok: true, stopped: true, isTop: !W.top || W === W.top, url: location.href };
    }
    const armSelfDestruct = (st) => {
      try {
        if (st.timer) clearTimeout(st.timer);
        st.timer = setTimeout(() => {
          if (W.__aicSettle !== st) return;
          try {
            st.obs.disconnect();
          } catch (e) {}
          W.__aicSettle = null;
        }, 30000);
      } catch (e) {}
    };
    const isOursMutation = (r) => {
      try {
        const t = r && r.target;
        const el = t && (t.nodeType === 1 ? t : t.parentElement);
        if (el && el.closest && el.closest("#__aic_cursor__")) return true;
        const moved = [...(r.addedNodes || []), ...(r.removedNodes || [])];
        if (moved.length && moved.every((n) => n && n.id === "__aic_cursor__")) return true;
      } catch (e) {}
      return false;
    };
    const cur = W.__aicSettle;
    if (cur && cur.obs) {
      cur.polledAt = now;
      armSelfDestruct(cur);
      return {
        ok: true,
        quietMs: Math.max(0, now - cur.at),
        mutations: cur.n,
        isTop: !W.top || W === W.top,
        url: location.href,
      };
    }
    let obs = null;
    try {
      obs = new MutationObserver((recs) => {
        const st = W.__aicSettle;
        if (!st) return;
        if (recs && recs.length && recs.every(isOursMutation)) return;
        st.n++;
        st.at = Date.now();
        if (st.at - st.polledAt > 30000) {
          try {
            if (st.timer) clearTimeout(st.timer);
          } catch {}
          try {
            st.obs.disconnect();
          } catch {}
          W.__aicSettle = null;
        }
      });
      obs.observe(document, {
        childList: true,
        subtree: true,
        attributes: true,
        characterData: true,
      });
    } catch (e) {
      return { ok: false, why: String((e && e.message) || e).slice(0, 120), isTop: !W.top || W === W.top, url: location.href };
    }
    W.__aicSettle = { obs, n: 0, at: now, polledAt: now, timer: null };
    armSelfDestruct(W.__aicSettle);
    return { ok: true, quietMs: 0, mutations: 0, isTop: !W.top || W === W.top, url: location.href };
  }

  const budget = { n: 0, max: 30000, stop: false };
  const cursorBudget = { n: 0 };
  const items = [];
  let total = 0;
  const wantElements = op === "snapshot";
  const wantMaxEl = Number(A.maxElements);
  const maxEl = Number.isFinite(wantMaxEl) ? Math.max(0, wantMaxEl) : 200;

  const containerSel =
    wantElements && typeof A.container === "string" && A.container.trim() ? A.container.trim() : "";
  let containerEl = null;
  let containerInvalid = false;
  if (containerSel) {
    try {
      containerEl = document.querySelector(containerSel) || null;
    } catch {
      containerInvalid = true;
    }
  }

  if (wantElements) {
    const st = W.__aicSettle;
    if (st && st.obs) {
      try {
        if (st.timer) clearTimeout(st.timer);
      } catch {}
      try {
        st.obs.disconnect();
      } catch {}
      W.__aicSettle = null;
    }
    for (let i = 0; i < slots.length; i++) {
      const e = slots[i];
      if (!e) continue;
      let gone = false;
      try {
        gone = e.isConnected === false;
      } catch {}
      if (gone) slots[i] = null;
    }
    if (slots.length > 20000) {
      slots.length = 0;
      try {
        slotIndex = W.__aicRefIndex = new WeakMap();
      } catch {}
    }
  }

  let selectOptionsBudget = 120;
  const collectedSet = typeof WeakSet === "function" ? new WeakSet() : null;
  const canvases = [];
  const collectEl = (el) => {
    const classified = classifyInteractiveEl(el, cursorBudget);
    if (!classified) return;
    const b = classified.b;
    const role = classified.role;
    if (collectedSet) {
      try {
        collectedSet.add(el);
      } catch {}
    }
    total++;
    if (items.length >= maxEl) return;
    const item = {
      i: slotFor(el),
      role,
      name: classified.name,
      box: [Math.round(b.x), Math.round(b.y), Math.round(b.w), Math.round(b.h)],
    };
    try {
      if ((el.tagName === "A" || el.tagName === "AREA") && el.href) item.href = String(el.href).slice(0, 300);
      if (typeof el.value === "string" && el.value) {
        if (isSecretField(el)) item.valueRedacted = `已填写（${el.value.length} 字符，值已隐去）`;
        else item.value = el.value.slice(0, 80);
      } else {
        const ce = el.getAttribute && el.getAttribute("contenteditable");
        if (ce !== null && ce !== undefined && String(ce).toLowerCase() !== "false") {
          const t = String(el.textContent || "").replace(/\s+/g, " ").trim();
          if (t) {
            if (isSecretField(el)) item.valueRedacted = `已填写（${t.length} 字符，值已隐去）`;
            else item.value = t.slice(0, 80);
          }
        }
      }
      if (el.disabled || (el.getAttribute && el.getAttribute("aria-disabled") === "true")) item.disabled = true;
      if (el.type === "checkbox" || el.type === "radio") item.checked = !!el.checked;
      if (el.tagName === "SELECT" && !isSecretField(el) && el.options && el.options.length) {
        const opts = Array.prototype.slice.call(el.options);
        const allow = Math.min(opts.length, 20, selectOptionsBudget);
        if (allow > 0) {
          const mapped = [];
          for (let oi = 0; oi < allow; oi++) {
            const o = opts[oi];
            const ov = String(o.value ?? "").slice(0, 60);
            const ot = String(o.textContent ?? o.label ?? "")
              .replace(/\s+/g, " ")
              .trim()
              .slice(0, 60);
            if (ov === ot && !o.disabled) mapped.push(ot);
            else mapped.push({ v: ov, ...(ot !== ov ? { t: ot } : {}), ...(o.disabled ? { disabled: true } : {}) });
          }
          item.options = mapped;
          selectOptionsBudget -= mapped.length;
        }
        if (opts.length > allow) {
          item.optionsTotal = opts.length;
          item.optionsTruncated = true;
        }
      }
      const r = el.getRootNode && el.getRootNode();
      if (r && r.host) item.inShadow = true;
    } catch {}
    items.push(item);
  };

  const collectCanvas = (el) => {
    if (el.tagName !== "CANVAS") return;
    if (collectedSet && collectedSet.has(el)) return;
    const b = box(el);
    if (b.w < 100 || b.h < 60) return;
    if (!isVisibleEl(el, b)) return;
    const cs = styleOf(el);
    if (cs.pointerEvents === "none") return;
    try {
      if (el.getAttribute && el.getAttribute("aria-hidden") === "true") return;
    } catch {}
    let label = "";
    try {
      label = String(
        (el.getAttribute && (el.getAttribute("aria-label") || el.getAttribute("title"))) || el.id || ""
      )
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 80);
    } catch {}
    canvases.push({
      box: [Math.round(b.x), Math.round(b.y), Math.round(b.w), Math.round(b.h)],
      ...(label ? { label } : {}),
    });
  };
  const visitNode = (el) => {
    collectEl(el);
    collectCanvas(el);
  };

  const frameEls = [];
  const frameSeen = typeof Set === "function" ? new Set() : null;
  const pushFrame = (el) => {
    if (!el) return;
    if (frameSeen) {
      if (frameSeen.has(el)) return;
      frameSeen.add(el);
    }
    frameEls.push(el);
  };
  try {
    const lightFrames = document.querySelectorAll("iframe,frame");
    for (let i = 0; i < lightFrames.length; i++) pushFrame(lightFrames[i]);
  } catch {}

  if (containerEl) {
    if (!isPrunableHiddenSubtree(containerEl)) {
      visitNode(containerEl);
      const csr = shadowOf(containerEl);
      if (csr) walk(csr, visitNode, budget, true);
      walk(containerEl, visitNode, budget, true);
    }
  }
  if (!containerSel) {
    walk(
      document,
      (el) => {
        const tag = el.tagName;
        if (tag === "IFRAME" || tag === "FRAME") {
          pushFrame(el);
          return;
        }
        if (!wantElements) return;
        visitNode(el);
      },
      budget,
      wantElements
    );
  }

  const chain = frameChain(0, 0, false);
  const isTopFrame = !W.top || W === W.top;
  listenProbe();
  const base = {
    url: location.href,
    title: document.title,
    isTop: isTopFrame,
    viewport: { w: W.innerWidth || 0, h: W.innerHeight || 0 },
    offset: { x: chain.ox, y: chain.oy, exact: chain.exact },
    hiddenFrame: chain.hiddenFrame,
    childFrames: A.nonce ? probeChildFrames(String(A.nonce), frameEls) : [],
    got: (W.__aicGot || []).slice(),
  };
  if (!wantElements) return base;

  const wantText = Number(A.maxText);
  const maxText = Math.max(0, Number.isFinite(wantText) ? wantText : 20000);
  const wantTextOff = isTopFrame ? Number(A.textOffset) : 0;
  const rawTextOff = Number.isFinite(wantTextOff) ? Math.trunc(wantTextOff) : 0;
  const textRoot = containerSel ? containerEl : document.body;
  let raw = "";
  try {
    raw = String((textRoot && textRoot.innerText) || "").replace(/\n{3,}/g, "\n\n").trim();
    for (const ce of document.querySelectorAll("[contenteditable]")) {
      if (!isSecretField(ce)) continue;
      const t = String(ce.innerText || ce.textContent || "")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
      if (t.length >= 2) raw = raw.split(t).join(`（可编辑的凭据字段，${t.length} 字符，值已隐去）`);
    }
  } catch {}
  const textOffset = rawTextOff < 0 ? Math.max(0, raw.length + rawTextOff) : Math.max(0, rawTextOff);
  return {
    ...base,
    scroll: {
      x: Math.round(W.scrollX || 0),
      y: Math.round(W.scrollY || 0),
      pageHeight: (document.documentElement && document.documentElement.scrollHeight) || 0,
      viewportHeight: W.innerHeight || 0,
    },
    elements: items,
    elementsTotal: total,
    elementsTruncated: total > items.length || budget.stop,
    ...(canvases.length ? { canvases } : {}),
    ...(budget.stop ? { scanIncomplete: true } : {}),
    ...(containerSel ? { containerMatched: !!containerEl } : {}),
    ...(containerInvalid ? { containerInvalid: true } : {}),
    text: raw.slice(textOffset, textOffset + maxText),
    textTotal: raw.length,
    ...(textOffset || rawTextOff < 0 ? { textOffset } : {}),
    textTruncated: raw.length > textOffset + maxText,
  };
}

// ---------------------------------------------------------------- 文件上传

function markFileInputInPage(ref, selector, token) {
  const probeOnly = !token;
  const frameInfo = {
    url: String(location.href || "").slice(0, 300),
    isTop: (() => {
      try {
        return window.top === window;
      } catch {
        return false;
      }
    })(),
  };
  let el = null;
  let how = "";
  if (selector) {
    how = `selector ${selector}`;
    try {
      el = document.querySelector(selector);
    } catch (e) {
      return { ...frameInfo, error: `selector 语法有误（${selector}）：${e.message}` };
    }
    if (!el) {
      const deep = (root) => {
        let hit = null;
        try {
          hit = root.querySelector(selector);
        } catch {}
        if (hit) return hit;
        let hosts = [];
        try {
          hosts = [...root.querySelectorAll("*")];
        } catch {}
        for (const h of hosts)
          if (h.shadowRoot) {
            const r = deep(h.shadowRoot);
            if (r) return r;
          }
        return null;
      };
      el = deep(document);
      if (el) how = `selector ${selector}（在 shadow DOM 里）`;
    }
    if (!el) {
      return { ...frameInfo, notFound: true, error: `本帧里没有匹配 ${selector} 的元素（shadow DOM 里也找过了）。` };
    }
  } else if (ref) {
    how = String(ref);
    const idx = parseInt(String(ref).replace(/^ref_/, ""), 10) - 1;
    el = (window.__aicRefs || [])[idx];
    if (!el) return { ...frameInfo, error: `${ref} 不存在或已失效，请重新 read_page` };
    if (!el.isConnected) return { ...frameInfo, error: `${ref} 已从 DOM 移除，请重新 read_page` };
  } else {
    return { ...frameInfo, error: "需要 ref（来自 browser_read_page）或 selector 指出目标 <input type=file>" };
  }

  const tag = String(el.tagName || "").toLowerCase();
  const type = String(el.type || "").toLowerCase();
  if (tag !== "input" || type !== "file") {
    const cands = [];
    const collect = (root) => {
      let all = [];
      try {
        all = [...root.querySelectorAll("input")];
      } catch {}
      for (const i of all) {
        if (String(i.tagName).toLowerCase() !== "input") continue;
        if (String(i.type || "").toLowerCase() !== "file") continue;
        cands.push({
          selector: i.id ? `#${i.id}` : i.name ? `input[type=file][name="${i.name}"]` : "input[type=file]",
          multiple: !!i.multiple,
          accept: i.accept || undefined,
        });
      }
      let hosts = [];
      try {
        hosts = [...root.querySelectorAll("*")];
      } catch {}
      for (const h of hosts) if (h.shadowRoot) collect(h.shadowRoot);
    };
    try {
      collect(document);
    } catch {}
    return {
      ...frameInfo,
      error:
        `${how} 指向的是 <${tag}${type ? ` type=${type}` : ""}>，不是 <input type=file>，不能往它上面放文件。` +
        (cands.length
          ? `本帧共有 ${cands.length} 个文件输入框，改用 selector 指定其中一个：` +
            `${JSON.stringify(cands.slice(0, 5))}。` +
            `（文件输入框常被 display:none 藏起来、browser_read_page 列不出来，直接用 selector 即可，隐藏的照样能上传。）`
          : `本帧里没有找到 <input type=file>。那个「上传」按钮多半只是普通按钮，点它会弹出系统文件选择框——` +
            `那个框在浏览器之外，CDP 碰不到，点了就卡住。上传区可能在 iframe 里（本工具穿得进去，` +
            `直接给 selector 即可，或用 browser_read_page 的 frames 列表确认帧号后传 frame: 'fN'），` +
            `也可能是页面要先做完某一步才会渲染出输入框。`),
    };
  }
  if (el.disabled)
    return {
      ...frameInfo,
      error: `目标 <input type=file> 处于 disabled 状态，浏览器不会接受文件。页面通常要先完成某个前置步骤才会启用它。`,
    };

  if (probeOnly) return { ...frameInfo, ok: true, probe: true, how, multiple: !!el.multiple, id: el.id || "", name: el.name || "" };

  el.setAttribute(token, "");
  const fired = (window.__aicUploadFired = window.__aicUploadFired || {});
  fired[token] = { change: false, input: false };
  const onChange = () => {
    fired[token].change = true;
    try {
      fired[token].filesAtChange = [...el.files].map((f) => ({
        name: f.name,
        size: f.size,
        type: f.type || "",
      }));
    } catch {}
  };
  const onInput = () => {
    fired[token].input = true;
  };
  el.addEventListener("change", onChange, true);
  el.addEventListener("input", onInput, true);
  const regs = (window.__aicUploadRegs = window.__aicUploadRegs || {});
  regs[token] = { el, onChange, onInput };

  return {
    ...frameInfo,
    ok: true,
    how,
    multiple: !!el.multiple,
    accept: el.accept || "",
    id: el.id || "",
    name: el.name || "",
  };
}

function readFileInputInPage(token) {
  const firedAll = window.__aicUploadFired || {};
  const fired = firedAll[token] || { change: false, input: false };
  const nativeChange = !!fired.change;
  const nativeInput = !!fired.input;
  const regs = window.__aicUploadRegs || {};
  const reg = regs[token];
  let el = reg && reg.el;
  if (!el || !el.isConnected) {
    const walk = (root) => {
      let hit = null;
      try {
        hit = root.querySelector(`[${token}]`);
      } catch {}
      if (hit) return hit;
      let hosts = [];
      try {
        hosts = [...root.querySelectorAll("*")];
      } catch {}
      for (const h of hosts)
        if (h.shadowRoot) {
          const r = walk(h.shadowRoot);
          if (r) return r;
        }
      return null;
    };
    el = walk(document);
  }
  if (!el) {
    const caught = fired.filesAtChange;
    if (caught) {
      try {
        delete regs[token];
      } catch {}
      try {
        delete firedAll[token];
      } catch {}
      return {
        files: caught,
        count: caught.length,
        changeFired: nativeChange,
        inputFired: nativeInput,
        elementReplaced: true,
      };
    }
    return {
      error:
        "上传目标在设置过程中从页面上消失了（页面可能重新渲染或导航过）。重新 browser_read_page 后再试一次。",
    };
  }

  const files = [];
  try {
    for (const f of el.files || []) files.push({ name: f.name, size: f.size, type: f.type || "" });
  } catch {}

  let dispatched = false;
  if (!nativeChange && files.length) {
    try {
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      dispatched = true;
    } catch {}
  }

  try {
    el.removeAttribute(token);
  } catch {}
  if (reg) {
    try {
      el.removeEventListener("change", reg.onChange, true);
      el.removeEventListener("input", reg.onInput, true);
    } catch {}
    delete regs[token];
  }
  delete firedAll[token];

  return {
    files,
    count: files.length,
    changeFired: nativeChange,
    inputFired: nativeInput,
    changeDispatchedManually: dispatched,
  };
}

function removeStampInPage(attr) {
  let n = 0;
  const walk = (root) => {
    let all = [];
    try {
      all = [...root.querySelectorAll(`[${attr}]`)];
    } catch {}
    for (const el of all) {
      try {
        el.removeAttribute(attr);
        n++;
      } catch {}
    }
    let hosts = [];
    try {
      hosts = [...root.querySelectorAll("*")];
    } catch {}
    for (const h of hosts) if (h.shadowRoot) walk(h.shadowRoot);
  };
  try {
    walk(document);
  } catch {}
  return n;
}

function boxOfRefInPage(_op, arg) {
  const W = typeof window !== "undefined" ? window : globalThis;
  const A = arg || {};
  const refs = W.__aicRefs || [];
  const measure = (el) => {
    let r = null;
    try {
      r = el.getBoundingClientRect();
    } catch {}
    if (!r) return [0, 0, 0, 0];
    const x = r.left !== undefined ? r.left : r.x || 0;
    const y = r.top !== undefined ? r.top : r.y || 0;
    return [Math.round(x), Math.round(y), Math.round(r.width || 0), Math.round(r.height || 0)];
  };
  if (Array.isArray(A.idxs)) {
    return A.idxs.map((idx) => {
      const el = refs[Number(idx) - 1];
      return el ? measure(el) : null;
    });
  }
  const el = refs[Number(A.idx) - 1];
  if (!el) return { ok: false };
  return { ok: true, box: measure(el) };
}

function witnessRefInPage(_op, arg) {
  const W = typeof window !== "undefined" ? window : globalThis;
  const A = arg || {};
  const KINDS = ["pointerdown", "mousedown", "click"];
  const descMini = (el) => {
    if (!el) return "(空)";
    let s = "<" + String(el.tagName || "?").toLowerCase();
    try {
      if (el.id) s += ' id="' + String(el.id).slice(0, 40) + '"';
    } catch {}
    try {
      const c = el.getAttribute && el.getAttribute("class");
      if (c) s += ' class="' + String(c).slice(0, 40) + '"';
    } catch {}
    s += ">";
    try {
      const t = String(el.innerText || el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 40);
      if (t) s += " " + t;
    } catch {}
    return s;
  };
  const insideEl = (target, node) => {
    let n = node;
    for (let g = 0; n && g < 400; g++) {
      if (n === target) return true;
      let p = null;
      try {
        p = n.parentNode || null;
      } catch {}
      if (p && p.nodeType === 11) p = p.host || null;
      if (!p) {
        try {
          const r = n.getRootNode && n.getRootNode();
          p = r && r.host ? r.host : null;
        } catch {}
      }
      n = p;
    }
    return false;
  };
  const sameCtrl = (target, node) => {
    if (!target || !node) return false;
    if (insideEl(target, node)) return true;
    try {
      const lbl = node.closest && node.closest("label");
      if (lbl) {
        if (lbl.control === target) return true;
        const forId = lbl.htmlFor || (lbl.getAttribute && lbl.getAttribute("for"));
        if (forId && target.id && String(forId) === String(target.id)) return true;
        if (!forId && !lbl.control && insideEl(lbl, target)) {
          const firstCtrl = lbl.querySelector && lbl.querySelector('button,input:not([type="hidden" i]),select,textarea');
          if (firstCtrl === target) return true;
        }
      }
      if (target.labels && target.labels.length) {
        for (let i = 0; i < target.labels.length; i++) {
          const l = target.labels[i];
          if (l && (l === node || insideEl(l, node))) return true;
        }
      }
    } catch {}
    return false;
  };
  let w = W.__aicWitness;
  if (!w) {
    w = W.__aicWitness = { armed: false, onTarget: [], elsewhere: [], el: null, fn: null };
    const global = (e) => {
      if (!w.armed || !e || !e.target) return;
      if (w.el && sameCtrl(w.el, e.target)) {
        if (w.onTarget.length < 8 && !insideEl(w.el, e.target)) w.onTarget.push(e.type);
        return;
      }
      if (w.elsewhere.length >= 8) return;
      try {
        w.elsewhere.push({ type: e.type, what: descMini(e.target) });
      } catch {}
    };
    for (const t of KINDS) {
      try {
        addEventListener(t, global, true);
      } catch {}
    }
  }
  const detach = () => {
    if (w.el && w.fn) {
      for (const t of KINDS) {
        try {
          w.el.removeEventListener(t, w.fn, true);
        } catch {}
      }
    }
    w.el = null;
    w.fn = null;
  };
  const snapState = (target) => {
    try {
      if (!target) return null;
      return {
        expanded: target.getAttribute?.("aria-expanded") ?? null,
        state: target.getAttribute?.("data-state") ?? null,
        selected: target.getAttribute?.("aria-selected") ?? null,
        checked: target.getAttribute?.("aria-checked") ?? null,
        pressed: target.getAttribute?.("aria-pressed") ?? null,
        open: typeof target.hasAttribute === "function" ? target.hasAttribute("open") : false,
      };
    } catch {
      return null;
    }
  };
  const countPopups = () => {
    try {
      return document.querySelectorAll(
        '[role="listbox"],[role="menu"],[role="dialog"],[data-radix-popper-content-wrapper],[data-state="open"]'
      ).length;
    } catch {
      return 0;
    }
  };
  if (A.arm) {
    detach();
    w.armed = true;
    w.onTarget = [];
    w.elsewhere = [];
    const el = (W.__aicRefs || [])[Number(A.idx) - 1] || null;
    if (!el) return { ok: false };
    w.beforeState = snapState(el);
    w.beforePopups = countPopups();
    const fn = (e) => {
      if (!w.armed || w.onTarget.length >= 8) return;
      w.onTarget.push(e && e.type);
    };
    w.el = el;
    w.fn = fn;
    for (const t of KINDS) {
      try {
        el.addEventListener(t, fn, true);
      } catch {}
    }
    return { ok: true };
  }
  w.armed = false;
  let stateChanged = false;
  if (w.beforeState && w.el) {
    const afterState = snapState(w.el);
    if (afterState) {
      for (const k of ["expanded", "state", "selected", "checked", "pressed", "open"]) {
        if (afterState[k] !== w.beforeState[k]) {
          stateChanged = true;
          break;
        }
      }
    }
  }
  if (!stateChanged && typeof w.beforePopups === "number" && countPopups() > w.beforePopups) {
    stateChanged = true;
  }
  w.beforeState = null;
  w.beforePopups = 0;
  detach();
  const out = { ok: true, onTarget: w.onTarget.slice(), elsewhere: w.elsewhere.slice(), url: location.href, stateChanged };
  w.onTarget = [];
  w.elsewhere = [];
  return out;
}

function stampRefInPage(_op, arg) {
  const W = typeof window !== "undefined" ? window : globalThis;
  const A = arg || {};
  const refs = W.__aicRefs || [];
  if (Array.isArray(A.entries)) {
    for (let i = 0; i < A.entries.length; i++) {
      const e = A.entries[i];
      const el = refs[Number(e.idx) - 1];
      if (!el) continue;
      try {
        if (A.clear) el.removeAttribute(String(e.attr));
        else if (el.isConnected !== false) el.setAttribute(String(e.attr), "");
      } catch {}
    }
    return { ok: true };
  }
  const el = refs[Number(A.idx) - 1];
  if (!el) return { ok: false };
  try {
    if (!A.clear && el.isConnected === false) return { ok: false };
    if (A.clear) el.removeAttribute(String(A.attr));
    else el.setAttribute(String(A.attr), "");
    return { ok: true };
  } catch {
    return { ok: false };
  }
}

export {
  boxOfRefInPage,
  grabForeignOverlay,
  listForeignExtFrames,
  markFileInputInPage,
  pageAgent,
  putBackForeignOverlays,
  readFileInputInPage,
  removeOverlayAgent,
  removeStampInPage,
  stampRefInPage,
  witnessRefInPage,
};
