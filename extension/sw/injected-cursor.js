// 页面侧可视化光标与接管光晕注入函数（零导入纯叶模块，供函数源码序列化注入）

function cursorAgent(op, A) {
  const ID = "__aic_cursor__";
  const TTL = 150000;
  const doc = document;
  const root = doc.documentElement;
  if (!root) return { ok: false };
  let host = doc.getElementById(ID);
  if (host && host.dataset && host.dataset.aicCursor !== "1") host = null;

  const installShield = () => {
    if (window.__aicShieldOn) return;
    window.__aicShieldOn = true;
    const evts = ["pointerdown", "mousedown", "pointerup", "mouseup", "click", "dblclick", "contextmenu", "wheel", "touchstart", "touchmove", "keydown", "keyup", "paste", "drop"];
    let lastHint = 0;
    const off = () => {
      window.__aicShieldOn = false;
      for (const n of evts) window.removeEventListener(n, handler, true);
    };
    const handler = (e) => {
      const h = doc.getElementById(ID);
      if (!h || !h.dataset || h.dataset.aicCursor !== "1") {
        off();
        return;
      }
      if (!e.isTrusted) return;
      const pass = window.__aicPass || 0;
      if (Date.now() < pass + 5000) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      try {
        const ate = window.__aicShieldAte || (window.__aicShieldAte = { n: 0 });
        ate.n++;
        ate.type = e.type;
        ate.lateMs = pass ? Date.now() - pass : -1;
        ate.wall = Date.now();
      } catch (x2) {}
      const now = Date.now();
      if (now - lastHint < 2000) return;
      lastHint = now;
      try {
        const sr2 = h.shadowRoot;
        const sh = sr2 && sr2.querySelector(".sh");
        if (sh) {
          sh.textContent = "AI 正在操作此页 · 想自己操作：点工具栏扩展图标，选「手动接管」";
          sh.className = "sh";
          void sh.offsetWidth;
          sh.className = "sh on";
        }
        const g2 = sr2 && sr2.querySelector(".g");
        if (g2 && g2.className.indexOf("on") >= 0) {
          g2.className = "g on";
          void g2.offsetWidth;
          g2.className = "g on pulse";
        }
      } catch (x) {}
    };
    for (const n of evts) window.addEventListener(n, handler, { capture: true, passive: false });
    window.__aicShieldOff = off;
  };

  const renewLease = (h, ttl) => {
    if (h.__aicLease) clearTimeout(h.__aicLease);
    h.style.opacity = "";
    h.style.transition = "";
    h.__aicLease = setTimeout(() => {
      h.style.transition = "opacity 600ms ease";
      h.style.opacity = "0";
      setTimeout(() => h.remove(), 650);
    }, Math.max(15000, Number(ttl) || TTL));
  };

  if (op === "lease") {
    if (!host) return { ok: false };
    renewLease(host, A && A.ttl);
    return { ok: true };
  }

  if (!host && A && A.onlyIfExists) return { ok: false };

  if (op === "park") {
    const w0 = host && host.shadowRoot && host.shadowRoot.querySelector(".w");
    if (w0 && w0.style.getPropertyValue("--x")) return { ok: true };
    op = "show";
    A = {
      x: Math.round((window.innerWidth || 0) / 2),
      y: Math.round((window.innerHeight || 0) * 0.4),
      travelMs: 0,
      kind: "move",
      idle: true,
    };
  }

  if (!host) {
    host = doc.createElement("div");
    host.id = ID;
    host.dataset.aicCursor = "1";
    host.dataset.aicBoot = String(Date.now());
    host.setAttribute("aria-hidden", "true");
    host.style.cssText =
      "position:fixed;left:0;top:0;width:0;height:0;margin:0;padding:0;border:0;" +
      "z-index:2147483647;pointer-events:none;";
    let sr;
    try {
      sr = host.attachShadow({ mode: "open" });
    } catch (e) {
      return { ok: false, why: String((e && e.message) || e) };
    }
    const mkEl = (tag, cls) => {
      const n = doc.createElement(tag);
      if (cls) n.className = cls;
      return n;
    };
    const sty = doc.createElement("style");
    sty.textContent =
      ':host{all:initial}' +
      '.g{position:fixed;inset:0;pointer-events:none;display:none}' +
      '.g.on{display:block}' +
      '.g span{position:absolute;inset:0;pointer-events:none;will-change:opacity;opacity:0}' +
      '.g .g0{box-shadow:inset 0 0 0 3px var(--gc),inset 0 0 50px 8px var(--gs);' +
      'animation:zga 2.2s ease-in-out infinite alternate}' +
      '@keyframes zga{0%{opacity:.25}100%{opacity:.8}}' +
      '.g .e1{background:linear-gradient(to bottom,var(--gs),var(--gs2) 60px,transparent 170px);' +
      'animation:zge 3.2s ease-in-out infinite}' +
      '.g .e2{background:linear-gradient(to left,var(--gs),var(--gs2) 60px,transparent 170px);' +
      'animation:zge 3.2s ease-in-out -0.8s infinite}' +
      '.g .e3{background:linear-gradient(to top,var(--gs),var(--gs2) 60px,transparent 170px);' +
      'animation:zge 3.2s ease-in-out -1.6s infinite}' +
      '.g .e4{background:linear-gradient(to right,var(--gs),var(--gs2) 60px,transparent 170px);' +
      'animation:zge 3.2s ease-in-out -2.4s infinite}' +
      '@keyframes zge{0%{opacity:0}50%{opacity:.9}100%{opacity:0}}' +
      '.g .gp{box-shadow:inset 0 0 0 4px var(--gc),inset 0 0 130px 40px var(--gs)}' +
      '.g.pulse .gp{animation:zgp 650ms ease-out both}' +
      '@keyframes zgp{0%{opacity:1}100%{opacity:0}}' +
      '.sh{position:fixed;left:50%;bottom:28px;transform:translateX(-50%);max-width:80vw;' +
      'white-space:nowrap;overflow:hidden;text-overflow:ellipsis;' +
      'font:600 12px/1.7 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;' +
      'color:#fff;background:rgba(17,17,17,.88);border-radius:99px;padding:6px 14px;' +
      'opacity:0;pointer-events:none;box-shadow:0 2px 10px rgba(0,0,0,.35)}' +
      '.sh.on{animation:zsh 2.6s ease both}' +
      '@keyframes zsh{0%{opacity:0;transform:translate(-50%,6px)}8%{opacity:1;transform:translate(-50%,0)}' +
      '80%{opacity:1;transform:translate(-50%,0)}100%{opacity:0;transform:translate(-50%,0)}}' +
      '.w{position:absolute;left:0;top:0;pointer-events:none;' +
      'transform:translate3d(var(--x,-100px),var(--y,-100px),0);' +
      'transition:transform var(--t,120ms) cubic-bezier(.22,.61,.36,1);will-change:transform}' +
      '.a{position:absolute;left:0;top:0;display:block;overflow:visible}' +
      '.w.idle .a{animation:zf 3.4s ease-in-out infinite}' +
      '@keyframes zf{0%,100%{transform:translate3d(0,0,0)}30%{transform:translate3d(2px,-4px,0)}' +
      '65%{transform:translate3d(-2px,2px,0)}}' +
      '.r{position:absolute;left:-19px;top:-19px;width:38px;height:38px;border-radius:50%;' +
      'border:2.5px solid rgba(255,255,255,.95);box-sizing:border-box;opacity:0;transform:scale(.25);' +
      'box-shadow:0 0 0 1.5px rgba(0,0,0,.45),inset 0 0 0 1.5px rgba(0,0,0,.3)}' +
      '.w.click .r{animation:zr 420ms ease-out both}' +
      '.w.press .r{animation:zr 320ms ease-out both}' +
      '@keyframes zr{0%{opacity:1;transform:scale(.3)}100%{opacity:0;transform:scale(1.35)}}' +
      '.t{position:absolute;left:21px;top:24px;max-width:220px;white-space:nowrap;overflow:hidden;' +
      'text-overflow:ellipsis;font:600 11px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;' +
      'color:#fff;background:rgba(17,17,17,.86);border-radius:5px;padding:1px 6px;opacity:0;' +
      'box-shadow:0 1px 4px rgba(0,0,0,.35)}' +
      '.w.labeled .t{animation:zt 1.6s ease-out both}' +
      '@keyframes zt{0%{opacity:0}6%{opacity:1}70%{opacity:1}100%{opacity:0}}';
    sr.appendChild(sty);
    const gEl = mkEl("div", "g");
    for (const cls of ["g0", "e1", "e2", "e3", "e4", "gp"]) gEl.appendChild(mkEl("span", cls));
    sr.appendChild(gEl);
    sr.appendChild(mkEl("div", "sh"));
    const wEl = mkEl("div", "w");
    wEl.appendChild(mkEl("span", "r"));
    const SVGNS = "http://www.w3.org/2000/svg";
    const svgEl = doc.createElementNS(SVGNS, "svg");
    svgEl.setAttribute("class", "a");
    svgEl.setAttribute("width", "21");
    svgEl.setAttribute("height", "28");
    svgEl.setAttribute("viewBox", "0 0 21 28");
    svgEl.setAttribute("fill", "none");
    const pathEl = doc.createElementNS(SVGNS, "path");
    pathEl.setAttribute("d", "M0 0 L0 23.9 L6.7 17.7 L10.7 27.7 L15.4 25.8 L11.4 16.2 L20.4 16 Z");
    pathEl.setAttribute("fill", "#06B6D4");
    pathEl.setAttribute("stroke", "#fff");
    pathEl.setAttribute("stroke-width", "2.4");
    pathEl.setAttribute("stroke-linejoin", "round");
    svgEl.appendChild(pathEl);
    wEl.appendChild(svgEl);
    wEl.appendChild(mkEl("span", "t"));
    sr.appendChild(wEl);
    root.appendChild(host);
    installShield();
  }
  const sr = host.shadowRoot;
  if (!sr) return { ok: false };
  const g = sr.querySelector(".g");

  if (op === "glow") {
    if (!g) return { ok: false };
    if (A && A.off) {
      g.className = "g";
      return { ok: true };
    }
    const c = String((A && A.color) || "#06B6D4");
    g.style.setProperty("--gc", c);
    g.style.setProperty("--gs", c + "66");
    g.style.setProperty("--gs2", c + "33");
    g.className = "g on";
    renewLease(host, A && A.ttl);
    return { ok: true };
  }

  const w = sr.querySelector(".w");
  if (!w) return { ok: false };
  host.style.display = "";

  const kind = String((A && A.kind) || "move");
  const label = A && A.label ? String(A.label).slice(0, 40) : "";
  const travel =
    A && A.travelMs != null ? Math.max(0, Math.min(600, Number(A.travelMs) || 0)) : 0;

  w.className = "w";
  void w.offsetWidth;
  w.style.setProperty("--t", travel + "ms");
  if (A && Number.isFinite(Number(A.x)) && Number.isFinite(Number(A.y))) {
    w.style.setProperty("--x", Math.round(Number(A.x)) + "px");
    w.style.setProperty("--y", Math.round(Number(A.y)) + "px");
  }
  const t = sr.querySelector(".t");
  if (t) t.textContent = label;
  w.className = "w" + (kind ? " " + kind : "") + (label ? " labeled" : "") + (A && A.idle ? " idle" : "");
  if (g && g.className.indexOf("on") >= 0) {
    g.className = "g on";
    void g.offsetWidth;
    g.className = "g on pulse";
  }
  renewLease(host);
  return { ok: true };
}

export {
  cursorAgent,
};
