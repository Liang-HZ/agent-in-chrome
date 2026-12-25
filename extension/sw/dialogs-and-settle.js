// 因果 DOM 沉降观察、紧凑快照格式化与模态浮层多信号扫描

import { cdp, cdpSession, holdOopifSessions, inAllFrames, inAllFramesImmediate, releaseOopifSessions } from "./cdp-core.js";
import { pageAgent } from "./injected-page.js";
import { countInflightActionNet, dialogSeen, lastNav, lastNetDoneAt, lastSameDocNav, netActionSeq, persist, sessions, waitForLoad } from "./state.js";
import { cdpViewport, nodeRefOf } from "./geometry-and-hit.js";

// ---------------------------------------------------- DOM 沉降（read_page 的 settleMs）

const DOM_SETTLE_MAX_MS = 5000;
const DOM_SETTLE_BUDGET_X = 6;
const DOM_SETTLE_BUDGET_MIN_MS = 1000;
const DOM_SETTLE_BUDGET_MAX_MS = 10000;
const DOM_SETTLE_POLL_MIN_MS = 25;
const POST_ACTION_QUIET_MS = 80;
const POST_ACTION_REACTION_MS = 120;

async function stopActionSettle(tabId) {
  await inAllFramesImmediate(tabId, pageAgent, ["settle", { stop: true }]).catch(() => {});
}

async function armActionSettle(tabId) {
  const sentAt = Date.now();
  const nav0 = lastNav.get(tabId) || 0;
  const sameDocNav0 = lastSameDocNav.get(tabId) || 0;
  const netSeq0 = netActionSeq.get(tabId) || 0;
  const mutationsByFrame = new Map();
  let armed = false;
  try {
    const res = await inAllFramesImmediate(tabId, pageAgent, ["settle", {}]);
    armed = res.length > 0;
    for (const r of res) {
      const v = r.result || {};
      const key = v.isTop ? "top" : `f${r.frameId}`;
      mutationsByFrame.set(key, Number(v.mutations) || 0);
    }
  } catch {}
  return { sentAt, nav0, sameDocNav0, netSeq0, mutationsByFrame, armed };
}

async function settleAfterAction(
  tabId,
  settleMs,
  baseline,
  { keepObserver = false, explicitSettle = false, skipLoadWait = false } = {}
) {
  const started = Date.now();
  const budget = Math.min(
    DOM_SETTLE_BUDGET_MAX_MS,
    Math.max(DOM_SETTLE_BUDGET_MIN_MS, settleMs * (explicitSettle ? DOM_SETTLE_BUDGET_X : 3))
  );
  let cleaned = false;
  const finish = async (settled, noisyFrames, facts, why) => {
    if (!keepObserver && !cleaned) {
      cleaned = true;
      await stopActionSettle(tabId);
    }
    return {
      waitedMs: Date.now() - started,
      settled,
      noisyFrames,
      domChanged: !!facts.domChanged,
      netTriggered: !!facts.netTriggered,
      navChanged: !!facts.navChanged,
      ...(why ? { why } : {}),
    };
  };

  let domChanged = false;
  for (;;) {
    const crossDocNav = (lastNav.get(tabId) || 0) > baseline.nav0;
    const sameDocNav = (lastSameDocNav.get(tabId) || 0) > baseline.sameDocNav0;
    const navChanged = crossDocNav || sameDocNav;
    const netTriggered = (netActionSeq.get(tabId) || 0) > baseline.netSeq0;
    const inflight = countInflightActionNet(tabId, baseline.sentAt - 5);

    if (!skipLoadWait && (inflight.hasDoc || crossDocNav)) {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (tab?.status === "loading" || inflight.hasDoc) {
        const rem = Math.max(1000, Math.min(15000, budget - (Date.now() - started)));
        await waitForLoad(tabId, rem).catch(() => {});
      }
    }

    let res = null;
    try {
      res = await inAllFramesImmediate(tabId, pageAgent, ["settle", {}]);
    } catch (e) {
      const navNow = (lastNav.get(tabId) || 0) > baseline.nav0 || (lastSameDocNav.get(tabId) || 0) > baseline.sameDocNav0;
      const netNow = (netActionSeq.get(tabId) || 0) > baseline.netSeq0;
      return finish(false, [], { domChanged, netTriggered: netNow, navChanged: navNow }, `脚本注入失败：${String((e && e.message) || e).slice(0, 120)}`);
    }
    if (!res || !res.length) {
      return finish(false, [], { domChanged, netTriggered, navChanged }, "没有帧响应注入（页面可能正在导航）");
    }

    const quietGoal = explicitSettle
      ? settleMs
      : Math.min(settleMs, netTriggered || crossDocNav ? 120 : POST_ACTION_QUIET_MS);
    const noisyAll = [];
    const noisyTop = [];
    let minQuietAll = Infinity;
    for (const r of res) {
      const v = r.result || {};
      const key = v.isTop ? "top" : `f${r.frameId}`;
      const prevMut = baseline.mutationsByFrame.get(key);
      const curMut = Number(v.mutations) || 0;
      if (prevMut === undefined ? baseline.armed : curMut > prevMut) domChanged = true;
      if (!v.ok) {
        noisyAll.push(`${key}(无法观察)`);
        if (v.isTop) noisyTop.push(`${key}(无法观察)`);
        minQuietAll = 0;
        continue;
      }
      const q = Math.max(0, Number(v.quietMs) || 0);
      minQuietAll = Math.min(minQuietAll, q);
      if (q < quietGoal) {
        noisyAll.push(key);
        if (v.isTop) noisyTop.push(key);
      }
    }
    if (crossDocNav) domChanged = true;

    const nowInflight = countInflightActionNet(tabId, baseline.sentAt - 5).count;
    const netQuiet = Date.now() - Math.max(baseline.sentAt, lastNetDoneAt.get(tabId) || 0);

    if (explicitSettle) {
      const netQuietGoal = Math.min(settleMs, 120);
      if (
        nowInflight === 0 &&
        noisyAll.length === 0 &&
        minQuietAll >= settleMs &&
        Date.now() - baseline.sentAt >= settleMs &&
        (!netTriggered || netQuiet >= netQuietGoal)
      ) {
        return finish(true, [], { domChanged, netTriggered, navChanged });
      }
    } else {
      const reactionGoal = Math.min(settleMs, POST_ACTION_REACTION_MS);
      if ((domChanged || navChanged) && nowInflight === 0 && minQuietAll >= quietGoal && (!netTriggered || netQuiet >= quietGoal)) {
        return finish(true, [], { domChanged, netTriggered, navChanged });
      }
      if (netTriggered && !domChanged && !navChanged && nowInflight === 0 && netQuiet >= quietGoal && minQuietAll >= quietGoal) {
        return finish(true, [], { domChanged, netTriggered, navChanged });
      }
      if (!domChanged && !navChanged && !netTriggered && nowInflight === 0 && Date.now() - baseline.sentAt >= reactionGoal) {
        return finish(true, [], { domChanged, netTriggered, navChanged });
      }
      if (nowInflight === 0 && !noisyTop.length && Date.now() - started >= Math.max(300, settleMs)) {
        return finish(noisyAll.length === 0, noisyAll, { domChanged, netTriggered, navChanged });
      }
    }

    const left = budget - (Date.now() - started);
    if (left <= 0) {
      return finish(false, noisyAll, { domChanged, netTriggered, navChanged });
    }
    const gap = explicitSettle && nowInflight === 0
      ? Math.min(100, Math.max(40, settleMs - (Number.isFinite(minQuietAll) ? minQuietAll : 0)))
      : 40;
    await new Promise((s) => setTimeout(s, Math.max(DOM_SETTLE_POLL_MIN_MS, Math.min(left, gap))));
  }
}

function parseSnapshotMode(snapshot) {
  if (snapshot === undefined || snapshot === null || snapshot === false || snapshot === "" || snapshot === "none") {
    return null;
  }
  if (snapshot === true || snapshot === "true" || snapshot === "full") return "full";
  if (snapshot === "refs" || snapshot === "compact") return snapshot;
  throw new Error(`snapshot 只能是 "full" | "refs" | "compact"（或布尔 true），收到 ${JSON.stringify(snapshot)}`);
}

function formatCompactElement(e, pageOrigin = "") {
  const at =
    e.coordsUnknown || !Array.isArray(e.box)
      ? "@unknown"
      : `@${Math.round(e.box[0] + e.box[2] / 2)},${Math.round(e.box[1] + e.box[3] / 2)}`;
  const parts = [e.ref, e.role || "generic", JSON.stringify(String(e.name ?? "")), at];
  if (e.valueRedacted) parts.push("[valueRedacted]");
  else if (e.value !== undefined && e.value !== "") parts.push(`=${JSON.stringify(String(e.value))}`);
  if (e.checked === true) parts.push("[checked]");
  else if (e.checked === false) parts.push("[unchecked]");
  if (e.disabled === true) parts.push("[disabled]");
  if (e.inShadow) parts.push("[inShadow]");
  if (e.href !== undefined && e.href !== "") {
    const rawHref = String(e.href);
    const href =
      typeof pageOrigin === "string" && pageOrigin !== "" && rawHref.startsWith(pageOrigin + "/")
        ? rawHref.slice(pageOrigin.length)
        : rawHref;
    parts.push(`href=${JSON.stringify(href)}`);
  }
  if (e.options !== undefined) {
    parts.push(`options=${JSON.stringify(e.options)}${e.optionsTruncated ? `(total:${e.optionsTotal})` : ""}`);
  }
  return parts.join(" ");
}

async function settleDom(tabId, settleMs) {
  const started = Date.now();
  const budget = Math.min(
    DOM_SETTLE_BUDGET_MAX_MS,
    Math.max(DOM_SETTLE_BUDGET_MIN_MS, settleMs * DOM_SETTLE_BUDGET_X)
  );
  const done = (settled, noisyFrames, why) => ({
    waitedMs: Date.now() - started,
    settled,
    noisyFrames,
    ...(why ? { why } : {}),
  });
  for (;;) {
    let res;
    try {
      res = await inAllFrames(tabId, pageAgent, ["settle", {}]);
    } catch (e) {
      return done(false, [], `脚本注入失败：${String((e && e.message) || e).slice(0, 120)}`);
    }
    if (!res.length) return done(false, [], "没有帧响应注入（页面可能正在导航）");

    const noisy = [];
    let minQuiet = Infinity;
    for (const r of res) {
      const v = r.result || {};
      const tag = v.isTop ? "top" : `f${r.frameId}`;
      if (!v.ok) {
        noisy.push(`${tag}(无法观察)`);
        minQuiet = 0;
        continue;
      }
      const q = Math.max(0, Number(v.quietMs) || 0);
      if (q >= settleMs) continue;
      noisy.push(tag);
      minQuiet = Math.min(minQuiet, q);
    }
    if (!noisy.length) return done(true, []);

    const left = budget - (Date.now() - started);
    if (left <= 0) return done(false, noisy);
    const gap = settleMs - (Number.isFinite(minQuiet) ? minQuiet : 0);
    await new Promise((s) => setTimeout(s, Math.max(DOM_SETTLE_POLL_MIN_MS, Math.min(left, gap))));
  }
}

function axProp(node, name) {
  for (const p of node?.properties || []) if (p.name === name) return p.value?.value;
  return undefined;
}

function axFirstHeading(node, byId) {
  const out = [];
  const walk = (id, depth) => {
    if (out.length || depth > 4) return;
    const n = byId.get(id);
    if (!n) return;
    if (/heading/i.test(String(n.role?.value || ""))) {
      const t = String(n.name?.value || "").trim();
      if (t) { out.push(t); return; }
    }
    for (const c of n.childIds || []) walk(c, depth + 1);
  };
  for (const c of node.childIds || []) walk(c, 0);
  return out[0] || "";
}

async function cdpDialogNodes(tabId, frame) {
  const t = await cdpSession(
    tabId,
    frame.sessionId || null,
    "Accessibility.getFullAXTree",
    frame.isTop ? {} : { frameId: frame.id }
  ).catch(() => null);
  const nodes = t?.nodes || [];
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const out = [];
  let iframeCount = 0;
  for (const n of nodes) {
    const role = String(n.role?.value || "").toLowerCase();
    if (role === "iframe" || role === "iframepresentational") iframeCount++;
    if (role !== "dialog" && role !== "alertdialog") continue;
    if (n.ignored || n.backendDOMNodeId == null) continue;
    out.push({
      backendNodeId: n.backendDOMNodeId,
      role,
      modal: axProp(n, "modal") === true,
      axName: String(n.name?.value || "").trim(),
      heading: axFirstHeading(n, byId),
      frameUrl: frame.isTop ? "" : frame.url,
      sessionId: frame.sessionId || null,
      targetId: frame.targetId || null,
      nested: !!frame.nested,
    });
  }
  return { dialogs: out, iframeCount };
}

const DIALOG_CAND_QUERY =
  'dialog[open],[role="dialog"],[role="alertdialog"],[aria-modal="true"],[role~="dialog"],[role~="alertdialog"]';

async function cdpDialogNodesViaSearch(tabId, frames) {
  const sessionId = frames[0]?.sessionId || null;
  const send = (m, p) => cdpSession(tabId, sessionId, m, p);
  if (sessionId) await send("DOM.enable", {});
  const doc1 = await send("DOM.getDocument", { depth: 1 });
  const topDocBackendId = doc1?.root?.backendNodeId ?? null;
  const [s, si] = await Promise.all([
    send("DOM.performSearch", { query: DIALOG_CAND_QUERY, includeUserAgentShadowDOM: false }),
    sessionId ? null : send("DOM.performSearch", { query: "iframe,frame", includeUserAgentShadowDOM: false }),
  ]);
  let iframeCount = 0;
  if (si) {
    iframeCount = Number(si.resultCount || 0);
    send("DOM.discardSearchResults", { searchId: si.searchId }).catch(() => {});
  }
  const total = Number(s.resultCount || 0);
  if (!total) {
    send("DOM.discardSearchResults", { searchId: s.searchId }).catch(() => {});
    return { dialogs: [], iframeCount };
  }
  if (total > 64) {
    send("DOM.discardSearchResults", { searchId: s.searchId }).catch(() => {});
    throw new Error(`候选 ${total} 个，超过安全上限，退回整树`);
  }
  const rr = await send("DOM.getSearchResults", { searchId: s.searchId, fromIndex: 0, toIndex: total });
  send("DOM.discardSearchResults", { searchId: s.searchId }).catch(() => {});

  const hits = [];
  const seen = new Set();
  for (const nodeId of rr.nodeIds || []) {
    let quad = null;
    let d = null;
    try {
      const q = await send("DOM.getContentQuads", { nodeId });
      quad = q?.quads?.[0] || null;
      if (!quad) continue;
    } catch (err) {
      if (!/Could not find node with given id/i.test(String(err?.message || err))) continue;
      d = await send("DOM.describeNode", { nodeId });
      const bid0 = d?.node?.backendNodeId;
      if (bid0 == null) throw new Error("describeNode 没给 backendNodeId，退回整树");
      const q2 = await send("DOM.getContentQuads", { backendNodeId: bid0 }).catch(() => null);
      quad = q2?.quads?.[0] || null;
      if (!quad) continue;
    }
    if (!d) d = await send("DOM.describeNode", { nodeId });
    const backendNodeId = d?.node?.backendNodeId;
    if (backendNodeId == null) throw new Error("describeNode 没给 backendNodeId，退回整树");
    if (d.node.nodeType !== 1 || seen.has(backendNodeId)) continue;
    seen.add(backendNodeId);
    const attrs = new Map();
    const list = d.node.attributes || [];
    for (let i = 0; i + 1 < list.length; i += 2) attrs.set(list[i], list[i + 1]);
    hits.push({
      backendNodeId,
      quad,
      tag: String(d.node.nodeName || "").toLowerCase(),
      attrs,
      nodeFrameId: d.node.frameId || null,
    });
  }
  if (!hits.length) return { dialogs: [], iframeCount };

  const byFrameId = new Map(frames.map((f) => [f.id, f]));
  const topFrame = frames.find((f) => f.isTop) || frames[0] || null;
  let docBidToFrame = null;
  const resolveSubframeByDocBid = async (docBid) => {
    if (docBid == null || docBid === topDocBackendId || frames.length <= 1) return topFrame;
    if (!docBidToFrame) {
      docBidToFrame = new Map();
      await Promise.all(
        frames
          .filter((f) => !f.isTop && f.id)
          .map(async (f) => {
            const own = await send("DOM.getFrameOwner", { frameId: f.id }).catch(() => null);
            if (own?.backendNodeId == null) return;
            const od = await send("DOM.describeNode", { backendNodeId: own.backendNodeId }).catch(() => null);
            const cdocBid = od?.node?.contentDocument?.backendNodeId;
            if (cdocBid != null) docBidToFrame.set(cdocBid, f);
          })
      );
    }
    return docBidToFrame.get(docBid) || topFrame;
  };

  const out = [];
  for (const h of hits) {
    const { backendNodeId, quad, tag, attrs, nodeFrameId } = h;
    const pr = await send("Accessibility.getPartialAXTree", {
      backendNodeId,
      fetchRelatives: frames.length > 1,
    });
    if (!Array.isArray(pr?.nodes) || !pr.nodes.length) throw new Error("partial AX 回包形状不对，退回整树");
    const n = pr.nodes.find((x) => x.backendDOMNodeId === backendNodeId) || pr.nodes[0];
    const role = String(n.role?.value || "").toLowerCase();
    if (role !== "dialog" && role !== "alertdialog") continue;
    if (n.ignored) continue;
    let frame = (nodeFrameId && byFrameId.get(nodeFrameId)) || null;
    if (!frame && frames.length > 1) {
      const rootAx = pr.nodes.find((x) => x.role?.value === "RootWebArea" && x.backendDOMNodeId != null);
      frame = await resolveSubframeByDocBid(rootAx?.backendDOMNodeId);
    }
    if (!frame) frame = topFrame;
    const axName = String(n.name?.value || "").trim();
    let heading = "";
    if (!axName) {
      const qh = await send("Accessibility.queryAXTree", { backendNodeId, role: "heading" }).catch(() => null);
      for (const hn of qh?.nodes || []) {
        if (hn?.ignored) continue;
        const t = String(hn?.name?.value || "").trim();
        if (t) {
          heading = t;
          break;
        }
      }
    }
    out.push({
      backendNodeId,
      role,
      modal: axProp(n, "modal") === true,
      axName,
      heading,
      frameUrl: frame && !frame.isTop ? String(frame.url || "") : "",
      sessionId: frame?.sessionId || null,
      targetId: frame?.targetId || null,
      nested: !!frame?.nested,
      quad,
      tag,
      attrs,
    });
  }
  return { dialogs: out, iframeCount };
}

async function cdpDialogCandidates(tabId, frames) {
  try {
    return await cdpDialogNodesViaSearch(tabId, frames);
  } catch {
    const perFrame = await Promise.all(frames.map((f) => cdpDialogNodes(tabId, f)));
    return {
      dialogs: perFrame.flatMap((r) => r.dialogs),
      iframeCount: perFrame.reduce((s, r) => s + r.iframeCount, 0),
    };
  }
}

async function cdpTopLayer(tabId, { sessionId = null, primed = false } = {}) {
  const ids = new Set();
  const send = (m, p) => cdpSession(tabId, sessionId, m, p);
  if (!primed) {
    await send("DOM.enable", {}).catch(() => {});
    await send("DOM.getDocument", { depth: 1 }).catch(() => {});
  }
  const r = await send("DOM.getTopLayerElements", {}).catch(() => null);
  for (const nodeId of r?.nodeIds || []) {
    const d = await send("DOM.describeNode", { nodeId }).catch(() => null);
    const n = d?.node;
    if (n && n.backendNodeId != null && !String(n.nodeName || "").startsWith("::")) ids.add(n.backendNodeId);
  }
  return ids;
}

async function cdpDocAndScrollLock(tabId) {
  try {
    const doc = await cdp(tabId, "DOM.getDocument", { depth: 1 });
    const body = await cdp(tabId, "DOM.querySelector", { nodeId: doc.root.nodeId, selector: "body" });
    if (!body?.nodeId) return { note: "", docRoot: doc.root.nodeId };
    await cdp(tabId, "CSS.enable").catch(() => {});
    const cs = await cdp(tabId, "CSS.getComputedStyleForNode", { nodeId: body.nodeId });
    const get = (k) => (cs?.computedStyle || []).find((p) => p.name === k)?.value || "";
    const out = [];
    const hidden = (v) => v === "hidden" || v === "clip";
    if (hidden(get("overflow")) || hidden(get("overflow-y"))) out.push("body overflow:hidden");
    if (get("position") === "fixed") out.push("body position:fixed");
    return { note: out.join("、"), docRoot: doc.root.nodeId };
  } catch {
    return { note: "", docRoot: null };
  }
}

async function cdpDialogSelector(tabId, docRoot, cand, attrs) {
  if (!docRoot || cand.frameUrl) return "";
  const at = (k) => attrs.get(k) || "";
  const cands = [];
  const id = at("id");
  if (/^[A-Za-z_-][\w-]*$/.test(id)) cands.push("#" + id);
  const tag = cand.tag;
  const role = at("role").trim().toLowerCase();
  const modalAttr = at("aria-modal").trim().toLowerCase() === "true";
  if (tag === "dialog") cands.push("dialog[open]", "dialog");
  if (role && modalAttr) cands.push(`[role="${role}"][aria-modal="true"]`);
  if (modalAttr) cands.push('[aria-modal="true"]');
  if (role === "dialog" || role === "alertdialog") cands.push(`[role="${role}"]`);
  for (const c of at("class").trim().split(/\s+/).filter((x) => /^[A-Za-z_-][\w-]*$/.test(x)).slice(0, 2)) {
    cands.push(`${tag}.${c}`, `.${c}`);
  }
  const hits = await Promise.all(
    cands.map((sel) =>
      cdp(tabId, "DOM.querySelector", { nodeId: docRoot, selector: sel })
        .then((r) => (r?.nodeId ? cdp(tabId, "DOM.describeNode", { nodeId: r.nodeId }) : null))
        .then((d) => d?.node?.backendNodeId === cand.backendNodeId)
        .catch(() => false)
    )
  );
  const i = hits.indexOf(true);
  return i >= 0 ? cands[i] : "";
}

const OVERLAY_PROBE_EXPR = `(() => {
  try {
    const vw = innerWidth, vh = innerHeight;
    const seen = new Set(), facts = [], els = [];
    const stack = document.elementsFromPoint(vw / 2, vh / 2) || [];
    for (const hit of stack) {
      for (let el = hit; el && el !== document.documentElement; el = el.parentElement) {
        if (seen.has(el)) continue;
        seen.add(el);
        const cs = getComputedStyle(el);
        if (cs.position !== "fixed") continue;
        if (cs.visibility === "hidden" || cs.display === "none" || +cs.opacity === 0) continue;
        const r = el.getBoundingClientRect();
        const h = el.querySelector("h1,h2,h3,h4,h5,h6");
        els.push(el);
        facts.push({
          i: els.length - 1,
          rect: { x: r.x, y: r.y, w: r.width, h: r.height },
          textLen: (el.textContent || "").length,
          title: (el.getAttribute("aria-label") || (h ? h.textContent : "") || "").trim().slice(0, 120),
        });
        if (els.length >= 8) break;
      }
      if (els.length >= 8) break;
    }
    window.__aicOvEls = els;
    const bodyTextLen = facts.length > 0 ? ((document.body && document.body.textContent) || "").length : 0;
    return JSON.stringify({ vw, vh, bodyTextLen, facts });
  } catch (e) { return "null"; }
})()`;

function pickOverlayCandidates(probe) {
  if (!probe || !Array.isArray(probe.facts)) return [];
  const vw = Number(probe.vw) || 0;
  const vh = Number(probe.vh) || 0;
  if (vw <= 0 || vh <= 0) return [];
  const bodyLen = Number(probe.bodyTextLen) || 0;
  const out = [];
  for (const f of probe.facts) {
    const r = f && f.rect;
    if (!r) continue;
    const ix = Math.max(0, Math.min(r.x + r.w, vw) - Math.max(r.x, 0));
    const iy = Math.max(0, Math.min(r.y + r.h, vh) - Math.max(r.y, 0));
    const coverage = Math.round((ix * iy * 100) / (vw * vh));
    if (coverage < 60) continue;
    const share = bodyLen > 0 ? (Number(f.textLen) || 0) / bodyLen : 1;
    if (share > 0.6) continue;
    out.push({ i: Number(f.i), coverage, title: String(f.title || "").slice(0, 120) });
  }
  out.sort((a, b) => b.coverage - a.coverage);
  return out.slice(0, 3);
}

async function cdpOverlayProbe(tabId) {
  const run = cdp(tabId, "Runtime.evaluate", { expression: OVERLAY_PROBE_EXPR, returnByValue: true })
    .then((r) => {
      try { return JSON.parse((r && r.result && r.result.value) || "null"); } catch { return null; }
    })
    .catch(() => null);
  return Promise.race([run, new Promise((res) => setTimeout(() => res(null), 400))]);
}

async function scanDialogs(tabId) {
  const frames = [];
  const tree = await cdp(tabId, "Page.getFrameTree").catch(() => null);
  (function walk(n) {
    if (!n?.frame?.id) return;
    frames.push({ id: n.frame.id, url: String(n.frame.url || ""), isTop: !frames.length });
    for (const c of n.childFrames || []) walk(c);
  })(tree?.frameTree);
  if (!frames.length) frames.push({ id: null, url: "", isTop: true });

  const [perMain, ovProbe] = await Promise.all([
    cdpDialogCandidates(tabId, frames),
    cdpOverlayProbe(tabId),
  ]);
  const topIdsPending = perMain.dialogs.length ? cdpTopLayer(tabId, { primed: true }) : null;
  const cands = perMain.dialogs.slice();
  let vpPending = cands.length ? cdpViewport(tabId) : null;
  const iframeCount = perMain.iframeCount;

  const mightHaveOopif = iframeCount > 0 || frames.length > 1;
  const worthWaiting = iframeCount > Math.max(0, frames.length - 1);
  let heldOopif = false;
  const oopifFrames = [];
  if (mightHaveOopif) {
    try {
      const sessions = await holdOopifSessions(tabId, { waitTries: worthWaiting ? 2 : 0, waitMs: 20 });
      heldOopif = true;
      for (const [sid, info] of sessions) {
        if (info.type && info.type !== "iframe") continue;
        const sub = [];
        const st = await cdpSession(tabId, sid, "Page.getFrameTree", {}).catch(() => null);
        (function walk(n) {
          if (!n?.frame?.id) return;
          sub.push({
            id: n.frame.id,
            url: String(n.frame.url || info.url || ""),
            isTop: !sub.length,
            sessionId: sid,
            targetId: info.targetId,
            nested: !!info.parentSessionId,
          });
          for (const c of n.childFrames || []) walk(c);
        })(st?.frameTree);
        if (!sub.length)
          sub.push({
            id: null,
            url: info.url || "",
            isTop: true,
            sessionId: sid,
            targetId: info.targetId,
            nested: !!info.parentSessionId,
          });
        oopifFrames.push(...sub);
      }
    } catch {
    }
  }
  try {
    if (oopifFrames.length) {
      const bySid = new Map();
      for (const f of oopifFrames) {
        if (!bySid.has(f.sessionId)) bySid.set(f.sessionId, []);
        bySid.get(f.sessionId).push(f);
      }
      const perOopif = await Promise.all([...bySid.values()].map((fs) => cdpDialogCandidates(tabId, fs)));
      const oopifCands = perOopif.flatMap((r) => r.dialogs);
      cands.push(...oopifCands);
      const sids = [...new Set(oopifCands.map((c) => c.sessionId))];
      const tops = await Promise.all(sids.map((sid) => cdpTopLayer(tabId, { sessionId: sid })));
      const bySession = new Map(sids.map((sid, i) => [sid, tops[i]]));
      for (const c of cands) if (c.sessionId) c.topIds = bySession.get(c.sessionId);
    }
    if (!cands.length) {
      try {
        for (const o of pickOverlayCandidates(ovProbe)) {
          const ev = await cdp(tabId, "Runtime.evaluate", {
            expression: `window.__aicOvEls && window.__aicOvEls[${Number(o.i)}]`,
          }).catch(() => null);
          const oid = ev && ev.result && ev.result.objectId;
          if (!oid) continue;
          const d = await cdp(tabId, "DOM.describeNode", { objectId: oid }).catch(() => null);
          const bid = d && d.node && d.node.backendNodeId;
          if (bid == null) continue;
          const at = new Map();
          const list = (d.node && d.node.attributes) || [];
          for (let i = 0; i + 1 < list.length; i += 2) at.set(list[i], list[i + 1]);
          cands.push({
            backendNodeId: bid,
            role: "overlay",
            rolelessOverlay: true,
            modal: false,
            axName: "",
            heading: o.title,
            frameUrl: "",
            sessionId: null,
            targetId: null,
            nested: false,
            tag: String((d.node && d.node.nodeName) || "").toLowerCase(),
            attrs: at,
          });
        }
      } catch {
      }
    }
    if (!cands.length) return { active: null, ids: [] };
    const [vp, topIds] = await Promise.all([
      vpPending || (vpPending = cdpViewport(tabId)),
      topIdsPending || Promise.resolve(new Set()),
    ]);

    const vw = vp?.w || 0;
    const vh = vp?.h || 0;
    await Promise.all(
      cands.map(async (c) => {
        const send = (m, p) => cdpSession(tabId, c.sessionId || null, m, p);
        const [q, d] = await Promise.all([
          c.quad ? { quads: [c.quad] } : send("DOM.getContentQuads", { backendNodeId: c.backendNodeId }).catch(() => null),
          c.attrs ? null : send("DOM.describeNode", { backendNodeId: c.backendNodeId }).catch(() => null),
        ]);
        const quad = q?.quads?.[0];
        c.visible = !!quad;
        c.coverage = 0;
        if (quad && vw > 0 && vh > 0 && !c.sessionId) {
          const xs = [quad[0], quad[2], quad[4], quad[6]];
          const ys = [quad[1], quad[3], quad[5], quad[7]];
          const ix = Math.max(0, Math.min(Math.max(...xs), vw) - Math.max(Math.min(...xs), 0));
          const iy = Math.max(0, Math.min(Math.max(...ys), vh) - Math.max(Math.min(...ys), 0));
          c.coverage = Math.round((ix * iy * 100) / (vw * vh));
        }
        if (!c.attrs) {
          c.tag = String(d?.node?.nodeName || "").toLowerCase();
          const at = new Map();
          const list = d?.node?.attributes || [];
          for (let i = 0; i + 1 < list.length; i += 2) at.set(list[i], list[i + 1]);
          c.attrs = at;
        }
        c.topLayer = (c.sessionId ? c.topIds || new Set() : topIds).has(c.backendNodeId);
        if (c.sessionId && c.visible && !c.nested) {
          const own = await cdp(tabId, "DOM.getFrameOwner", { frameId: c.targetId }).catch(() => null);
          c.ownerBackendNodeId = own?.backendNodeId ?? null;
          const oq =
            c.ownerBackendNodeId != null
              ? await cdp(tabId, "DOM.getContentQuads", { backendNodeId: c.ownerBackendNodeId }).catch(() => null)
              : null;
          const oquad = oq?.quads?.[0];
          if (!oquad) c.visible = false;
          else if (vw > 0 && vh > 0) {
            const xs = [oquad[0], oquad[2], oquad[4], oquad[6]];
            const ys = [oquad[1], oquad[3], oquad[5], oquad[7]];
            const ix = Math.max(0, Math.min(Math.max(...xs), vw) - Math.max(Math.min(...xs), 0));
            const iy = Math.max(0, Math.min(Math.max(...ys), vh) - Math.max(Math.min(...ys), 0));
            c.coverage = Math.round((ix * iy * 100) / (vw * vh));
          }
        }
      })
    );
    const live = cands.filter((c) => c.visible);
    if (!live.length) return { active: null, ids: [] };

    const rank = (c) => (c.modal ? 8 : 0) + (c.topLayer ? 4 : 0) + (c.role === "alertdialog" ? 1 : 0);
    live.sort(
      (a, b) =>
        rank(b) - rank(a) ||
        b.coverage - a.coverage ||
        (a.sessionId === b.sessionId ? b.backendNodeId - a.backendNodeId : (a.sessionId ? 1 : 0) - (b.sessionId ? 1 : 0))
    );
    const win = live[0];

    const lock = await cdpDocAndScrollLock(tabId);
    win.selector = await cdpDialogSelector(tabId, lock.docRoot, win, win.attrs);

    const conf = (c) => {
      if (c.rolelessOverlay) return "低";
      if (c.modal || c.topLayer) return "高";
      if (c.role === "alertdialog" || c.coverage >= 60) return "中";
      return "低";
    };
    const sig = (c) => {
      const out = [];
      if (c.modal) out.push("浏览器判定为模态（AX modal=true）");
      if (c.topLayer) out.push("在顶层图层里（top layer）");
      if (c.rolelessOverlay) out.push("无 dialog 角色的 fixed 覆盖层（启发式识别）");
      else out.push(`role=${c.role}`);
      if (c.coverage > 0) out.push(`盖住视口 ${c.coverage}%`);
      if (c.sessionId) out.push(`在跨进程 iframe（OOPIF）里：${String(c.frameUrl).slice(0, 90)}`);
      else if (c.frameUrl) out.push(`在 iframe 里：${c.frameUrl.slice(0, 90)}`);
      return out;
    };
    const title = win.axName || win.heading || "";
    const signals = sig(win);
    if (lock.note) signals.push(`整页滚动被锁住（${lock.note}）`);

    const winRef = nodeRefOf(win.backendNodeId, win.targetId);
    const reread = win.selector
      ? `只读它：browser_read_page({container:${JSON.stringify(win.selector)}})（或更便宜的 browser_refresh_refs）。`
      : win.sessionId
        ?
          `它在一个跨进程 iframe（OOPIF）里：container 和 browser_find 都够不着它（那两条都从顶层文档起步）。` +
          `要操作里面的控件就用 browser_read_page 的元素表——注入式那条路进得去，挑带 @f 的 ref_N@fN 来点；` +
          `或者直接点 ${winRef} 这个浮层本身。`
        : `没有能唯一指住它的 CSS 选择器${win.frameUrl ? "（它在 iframe 里）" : "（多半在 shadow DOM 里，或同页有同款元素抢在前面）"}——` +
          `用 browser_find 按文字找里面的控件，或直接点 ${winRef} 这个浮层本身。`;
    const hint =
      conf(win) === "低"
        ? `信号不强，也可能只是 cookie 横幅、订阅提示或客服浮窗——看 title 自己判断。真要操作它：${reread}`
        : `先处理它，再动页面别处。${reread}`;

    return {
      ids: live.map((c) => nodeRefOf(c.backendNodeId, c.targetId)),
      active: {
        ref: winRef,
        role: win.role,
        title: title || undefined,
        container: win.selector || undefined,
        confidence: conf(win),
        signals,
        ...(win.frameUrl ? { frameUrl: win.frameUrl.slice(0, 200) } : {}),
        hint,
        _fromPage: ["title"],
        ...(live.length > 1
          ? {
              others: live.slice(1, 5).map((c) => ({
                ref: nodeRefOf(c.backendNodeId, c.targetId),
                title: c.axName || c.heading || undefined,
                confidence: conf(c),
                signals: sig(c),
                _fromPage: ["title"],
              })),
            }
          : {}),
      },
    };
  } finally {
    if (heldOopif) await releaseOopifSessions(tabId);
  }
}

async function scanDialogsDiff(tabId, url) {
  let r;
  try {
    r = await scanDialogs(tabId);
  } catch {
    return null;
  }
  if (!r) return null;
  const prev = dialogSeen.get(tabId);
  const sameUrl = !!prev && (!url || !prev.url || prev.url === url);
  const nextUrl = url || prev?.url || "";
  if (!prev || prev.url !== nextUrl || String(prev.ids) !== String(r.ids)) {
    dialogSeen.set(tabId, { url: nextUrl, ids: r.ids });
    persist();
  }
  if (!prev || !sameUrl) return { active: r.active, hadBaseline: false };
  const norm = (x) => (String(x).startsWith("ref_b") ? String(x) : `ref_b${x}`);
  const was = new Set((prev.ids || []).map(norm));
  const cur = r.active ? String(r.active.ref) : null;
  return {
    active: r.active,
    hadBaseline: true,
    appeared: cur != null && !was.has(cur),
    dismissed: (prev.ids || []).length > 0 && !r.active,
  };
}

export {
  DOM_SETTLE_MAX_MS,
  POST_ACTION_REACTION_MS,
  armActionSettle,
  formatCompactElement,
  parseSnapshotMode,
  scanDialogsDiff,
  settleAfterAction,
  settleDom,
  stopActionSettle,
};
