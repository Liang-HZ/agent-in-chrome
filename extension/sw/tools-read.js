// 页面观察类工具处理器（read_page、refresh_refs、find、screenshot 与操作后快照融合）

import { DEFAULT_MAX_ELEMENTS, S, getSnapSig, rememberSnapSig, snapshotSignature, tabOwner, waitForLoad } from "./state.js";
import { DOM_SETTLE_MAX_MS, formatCompactElement, scanDialogsDiff, settleDom, stopActionSettle } from "./dialogs-and-settle.js";
import { autoClip, captureVisibleFallback, cdpCenter, cdpFinishScreenshot, cdpNodeLabel, cdpParentElement, cdpPrepareScreenshot, cdpPrimeDom, cdpResolveNode, frameGeometry, frameNonce, nodeRefOf, parseNodeRef, resolveRef, resolveSelector, roleSelector, toPageClip } from "./geometry-and-hit.js";
import { cdp, inAllFrames, nodeSendTarget } from "./cdp-core.js";
import { pageAgent } from "./injected-page.js";
import { holdTab, withTarget } from "./tabs-and-groups.js";

async function readPageCore(
  tabId,
  {
    maxElements = DEFAULT_MAX_ELEMENTS,
    maxText = 20000,
    textOffset,
    container,
    settleMs,
    compact = false,
    immediate = false,
  } = {}
) {
  const wantSettle = Math.min(DOM_SETTLE_MAX_MS, Math.max(0, Number(settleMs) || 0));
  const settle = wantSettle ? await settleDom(tabId, wantSettle) : null;
  const wantEl = Number(maxElements);
  const maxEl = Number.isFinite(wantEl) ? Math.max(0, wantEl) : DEFAULT_MAX_ELEMENTS;
  const wantTx = Number(maxText);
  const maxTx = Math.max(0, Number.isFinite(wantTx) ? wantTx : 20000);
  const wantTxOff = Number(textOffset);
  const txOff = Number.isFinite(wantTxOff) ? Math.trunc(wantTxOff) : 0;
  const containerSel = typeof container === "string" && container.trim() ? container.trim() : "";
  const nonce = frameNonce();
  const res = await inAllFrames(
    tabId,
    pageAgent,
    [
      "snapshot",
      {
        maxElements: maxEl,
        maxText: maxTx,
        ...(txOff ? { textOffset: txOff } : {}),
        nonce,
        ...(containerSel ? { container: containerSel } : {}),
      },
    ],
    immediate ? { injectImmediately: true } : undefined
  );
  if (!res.length) {
    throw new Error(
      "页面没有响应脚本注入。可能正在导航、是浏览器内部页、或被 CSP 挡住。等一下重试，或先 browser_navigate 到目标页。"
    );
  }
  const geo = await frameGeometry(tabId, { snapshotRes: res, immediate });
  const frames = geo.frames;
  const offsets = geo.offsets;
  const notes = geo.notes;
  const top = frames.find((f) => f.isTop) || frames[0];
  const ordered = [top, ...frames.filter((f) => f !== top).sort((a, b) => a.frameId - b.frameId)];
  const hiddenFrame = (f) => f !== top && (f.hiddenFrame || notes.get(f.frameId)?.hidden);

  if (containerSel) {
    if (frames.some((f) => f.containerInvalid)) {
      throw new Error(
        `container 选择器 ${JSON.stringify(containerSel)} 不是合法的 CSS 选择器（页面的 querySelector 直接报错）。` +
          "改成合法选择器再试，例如 '[role=dialog]'、'#filter-panel'、'dialog'。"
      );
    }
    const matched = frames.filter((f) => f.containerMatched);
    if (!matched.some((f) => !hiddenFrame(f))) {
      throw new Error(
        matched.length
          ? `container 选择器 ${JSON.stringify(containerSel)} 只在不可见的 iframe 里匹配到，那里面的元素点不了。换个选择器，或去掉 container 读整页。`
          : `container 选择器 ${JSON.stringify(containerSel)} 在这一页的任何一帧里都没匹配到元素，什么都没读到。` +
            "这次没有回落到整页——否则你会以为读的是子树、其实读的是全页。" +
            "先不带 container 调 browser_read_page 看清结构，或用 browser_find 按文字定位目标元素；" +
            "浮层类容器常见的写法是 '[role=dialog]'、'[aria-modal=true]'、'dialog'。"
      );
    }
  }

  const dlg = await scanDialogsDiff(tabId, top.url);
  const activeDialog = dlg?.active || null;

  let elementsTotal = 0;
  for (const f of ordered) {
    if (hiddenFrame(f)) continue;
    elementsTotal += Number(f.elementsTotal) || 0;
  }
  const scanIncomplete = ordered.some((f) => !hiddenFrame(f) && f.scanIncomplete);

  const canvasesAll = [];
  for (const f of ordered) {
    if (hiddenFrame(f) || !Array.isArray(f.canvases) || !f.canvases.length) continue;
    const isTop = f === top;
    const off = offsets.get(f.frameId);
    const tag = isTop ? null : `f${f.frameId}`;
    for (const c of f.canvases) {
      if (!Array.isArray(c.box) || c.box.length < 4) continue;
      const item = {
        box: off ? [Math.round(c.box[0] + off.x), Math.round(c.box[1] + off.y), c.box[2], c.box[3]] : c.box,
        ...(off ? {} : { coordsUnknown: true }),
        ...(c.label ? { label: c.label } : {}),
        ...(tag ? { frame: tag } : {}),
      };
      canvasesAll.push(item);
    }
  }
  const canvases = canvasesAll
    .sort((a, b) => b.box[2] * b.box[3] - a.box[2] * a.box[3])
    .slice(0, 5);

  const elements = [];
  const frameInfo = [];
  let truncated = false;
  for (const f of ordered) {
    const isTop = f === top;
    const off = offsets.get(f.frameId);
    const tag = isTop ? null : `f${f.frameId}`;
    if (hiddenFrame(f)) {
      frameInfo.push({ frame: tag, url: f.url, skipped: "iframe 本身不可见", elements: 0 });
      continue;
    }
    let n = 0;
    for (const e of f.elements || []) {
      if (elements.length >= maxEl) {
        truncated = true;
        break;
      }
      const item = { ref: tag ? `ref_${e.i}@${tag}` : `ref_${e.i}`, role: e.role, name: e.name };
      if (off) item.box = [Math.round(e.box[0] + off.x), Math.round(e.box[1] + off.y), e.box[2], e.box[3]];
      else {
        item.box = e.box;
        item.coordsUnknown = true;
      }
      for (const k of ["href", "value", "valueRedacted", "disabled", "checked", "inShadow", "options", "optionsTotal", "optionsTruncated"]) {
        if (e[k] !== undefined) item[k] = e[k];
      }
      if (tag) item.frame = tag;
      elements.push(item);
      n++;
    }
    if (!isTop) {
      const bad = notes.get(f.frameId);
      frameInfo.push({
        frame: tag,
        url: f.url,
        elements: n,
        coords: off ? (off.viaParent ? "由父帧量出（跨源，已握手确认身份）" : "精确") : "未知",
        note: off
          ? undefined
          : `这个跨源 iframe 在顶层页面里的位置算不出来（${bad?.reason || "原因未知"}），它里面的元素点不了；` +
            "要操作请用 browser_new_tab 直接打开它的地址",
      });
    }
    if (truncated) break;
  }

  const topTotal = Number(top.textTotal) || 0;
  const topText = String(top.text || "").slice(0, maxTx);
  let text = topText;
  const txDropped = [];
  for (const f of ordered) {
    if (f === top || !f.text || hiddenFrame(f)) continue;
    const seg = `\n\n--- iframe f${f.frameId} ${f.url} ---\n${f.text}`;
    if (text.length + seg.length > maxTx) {
      txDropped.push(`f${f.frameId}`);
      continue;
    }
    text += seg;
  }
  const effOff = Number(top.textOffset) || 0;
  const topLeft = Math.max(0, topTotal - effOff - topText.length);
  const textTruncated = maxTx ? topLeft > 0 || txDropped.length > 0 : false;
  const textTotal = topTotal;
  const textHint = !maxTx
    ? topTotal
      ? `这次没要正文（maxText:0）。顶层正文共 ${topTotal} 字符，要读就把 maxText 调回去。`
      : ""
    : textTruncated
      ? (topLeft > 0
          ? `顶层正文共 ${topTotal} 字符，这次给了从 ${effOff} 起的 ${topText.length} 个，还剩 ${topLeft} 个：` +
            `续读把 textOffset 设成 ${effOff + topText.length}（textOffset 只作用于顶层帧）。`
          : `顶层正文已经给全了（${topTotal} 字符）。`) +
        (txDropped.length
          ? `iframe ${txDropped.join("、")} 的正文这次一个字都没给（额度不够）——它不随 textOffset 续读，` +
            `要读就调大 maxText，或用 container 只读那棵子树，或 browser_new_tab 直接打开该帧的地址。`
          : "") +
        `只要元素表不要正文就传 maxText:0；只要正文不要元素表就传 maxElements:0。`
      : "";

  const elementsTruncated = maxEl
    ? truncated || ordered.some((f) => !hiddenFrame(f) && f.elementsTruncated)
    : false;
  let truncatedHint;
  if (!maxEl) {
    truncatedHint = elementsTotal
      ? `这次没要元素表（maxElements:0），只给正文。本页${scanIncomplete ? "至少" : "共"} ${elementsTotal} 个可交互元素，` +
        `它们这次都没有 ref，也就点不了；要操作先照常读一趟（或用 browser_refresh_refs）。`
      : undefined;
  } else if (elementsTruncated) {
    const scope = containerSel ? `子树 ${containerSel} 里` : "本页";
    truncatedHint =
      elementsTotal > elements.length
        ? `${scope}的可交互元素${scanIncomplete ? "至少" : "共"} ${elementsTotal} 个，超过了上限 ${maxEl}，` +
          `这里只给出按文档顺序排在最前面的 ${elements.length} 个——后面那些没有 ref，也就点不了。` +
          `要够到它们，两条路：调大 maxElements（例如 maxElements:${elementsTotal}），` +
          (containerSel
            ? "或者把 container 换成更小的一棵子树。"
            : "或者用 container 只读你要操作的那棵子树（CSS 选择器，例如 '[role=dialog]'、'#filter-panel'）。" +
              "浮层/对话框打开着的时候优先用 container：底下那一整页元素还挂在 DOM 里没卸载，名额都被它们占着。")
        : "页面节点太多，遍历提前停了，元素表不完整（这次不是被 maxElements 截的）。" +
          "用 container 只读你要操作的那棵子树（CSS 选择器，例如 '[role=dialog]'），比整页扫靠谱得多。";
    if (activeDialog && activeDialog.container && !containerSel) {
      truncatedHint +=
        `这一页现在正开着一个浮层（${activeDialog.title || activeDialog.role || "见 activeDialog"}），` +
        `多半就是你要操作的那个：container:${JSON.stringify(activeDialog.container)}。`;
    }
  }

  const settleHint =
    settle && !settle.settled
      ? `settle：等了 ${settle.waitedMs}ms，页面始终没有连续 ${wantSettle}ms 不变` +
        (settle.why
          ? `（${settle.why}）`
          : settle.noisyFrames.length
            ? `（到最后还在变的是：${settle.noisyFrames.join("、")}）`
            : "") +
        "。这份快照是在页面还没稳定的时候取的，可能仍是旧内容。" +
        "知道自己在等什么就改用 browser_wait_for（selector / textContains / js）——它等的是条件成立，比等「不再变化」更准也更快；" +
        "还在变的只是广告位、轮播、倒计时这类永远动的东西时，这份结果照常可用。"
      : undefined;

  let pageOrigin = "";
  try {
    const u = new URL(String(top.url || ""));
    if (u.protocol === "http:" || u.protocol === "https:") pageOrigin = u.origin;
  } catch {}
  const elemField = compact ? { elementsCompact: elements.map((e) => formatCompactElement(e, pageOrigin)) } : { elements };
  const out = {
    tabId,
    url: top.url,
    title: top.title,
    ...(activeDialog ? { activeDialog } : {}),
    ...(res.injectDegraded
      ? {
          injectDegraded:
            `页面里有帧超过 ${S.idleInjectMs}ms 没进入就绪状态（多半在等一个不回话的资源），` +
            `这份快照改用「立即注入」取到：帧都在，但还在加载的帧可能内容不全。` +
            `通常等页面加载完再读一次就是完整版；一直这样的话该帧就是加载不完，这份就是能拿到的全部。`,
        }
      : {}),
    scroll: top.scroll,
    ...(settle
      ? {
          settleMs: wantSettle,
          settleWaitedMs: settle.waitedMs,
          settleTimedOut: !settle.settled,
          ...(settle.settled ? {} : { settleHint }),
          ...(settle.noisyFrames.length ? { settleNoisyFrames: settle.noisyFrames } : {}),
        }
      : {}),
    ...elemField,
    elementsTotal,
    elementsTruncated,
    truncatedHint,
    container: containerSel || undefined,
    frames: frameInfo.length ? frameInfo : undefined,
    ...(canvases.length ? { canvases } : {}),
    text,
    textTotal,
    ...(effOff || txOff < 0 ? { textOffset: effOff } : {}),
    textTruncated,
    ...(textHint ? { textHint } : {}),
    _fromPage: [
      "title",
      "text",
      compact ? "elementsCompact" : "elements",
      ...(frameInfo.length ? ["frames"] : []),
      ...(canvases.length ? ["canvases"] : []),
      ...(activeDialog ? ["activeDialog"] : []),
    ],
  };
  Object.defineProperty(out, "_dlg", { value: dlg, enumerable: false });
  return out;
}

const POST_ACTION_COMPACT_BUDGET_BYTES = 8500;
const EXTRACT_BUDGET_BYTES = 8000;
const FIND_DOC_META_TAGS = new Set(["html", "head", "body", "meta", "link", "title", "script", "style", "noscript", "template"]);

function readUtf8Bytes(str) {
  const s = String(str ?? "");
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
}

function sliceSurrogateSafeMin(str, targetChars, minChars = 0) {
  const s = String(str ?? "");
  if (targetChars >= s.length) return s;
  let end = Math.max(minChars, Math.min(s.length, Math.floor(targetChars)));
  if (end > 0 && end < s.length) {
    const code = s.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end = end - 1 >= minChars ? end - 1 : Math.min(s.length, end + 1);
    }
  }
  return s.slice(0, end);
}

function trimCompactPostActionSnapshot(snap) {
  let bytes = readUtf8Bytes(JSON.stringify(snap));
  if (bytes <= POST_ACTION_COMPACT_BUDGET_BYTES) return snap;

  if (Array.isArray(snap.elementsCompact) && snap.elementsCompact.length > 120) {
    snap.elementsCompact = snap.elementsCompact.slice(0, 120);
    snap.elementsTruncated = true;
    bytes = readUtf8Bytes(JSON.stringify(snap));
  }

  if (bytes > POST_ACTION_COMPACT_BUDGET_BYTES && typeof snap.text === "string" && snap.text.length > 200) {
    const origText = snap.text;
    const baseOff = Number(snap.textOffset) || 0;
    const total = Number(snap.textTotal) || origText.length;
    const minChars = Math.min(200, origText.length);
    let curLen = origText.length;
    for (let iter = 0; iter < 8 && bytes > POST_ACTION_COMPACT_BUDGET_BYTES && curLen > minChars; iter++) {
      const excess = bytes - POST_ACTION_COMPACT_BUDGET_BYTES;
      const textBytes = Math.max(1, readUtf8Bytes(snap.text));
      const keepBytes = Math.max(200, textBytes - excess - 140);
      let nextLen = Math.floor(curLen * (keepBytes / textBytes));
      if (nextLen >= curLen) nextLen = curLen - Math.max(1, Math.ceil((curLen - minChars) / 2));
      nextLen = Math.max(minChars, nextLen);
      snap.text = sliceSurrogateSafeMin(origText, nextLen, minChars);
      curLen = snap.text.length;
      const nextOff = baseOff + curLen;
      const left = Math.max(0, total - nextOff);
      snap.textTruncated = true;
      snap.nextTextOffset = nextOff;
      snap.textHint =
        `顶层正文共 ${total} 字符，操作后紧凑快照已控流返回 ${curLen} 字符（还剩 ${left} 字符）：` +
        `续读请传 browser_read_page({ textOffset: ${nextOff} })。`;
      bytes = readUtf8Bytes(JSON.stringify(snap));
      if (curLen <= minChars) break;
    }
  }

  while (
    bytes > POST_ACTION_COMPACT_BUDGET_BYTES &&
    Array.isArray(snap.elementsCompact) &&
    snap.elementsCompact.length > 10
  ) {
    const nextCount = Math.max(10, Math.floor(snap.elementsCompact.length * 0.75));
    if (nextCount >= snap.elementsCompact.length) break;
    snap.elementsCompact = snap.elementsCompact.slice(0, nextCount);
    snap.elementsTruncated = true;
    bytes = readUtf8Bytes(JSON.stringify(snap));
  }
  return snap;
}

async function capturePostActionSnapshot(
  tabId,
  sid,
  snapMode,
  { navTriggered = false, allowFold = true, skipLoadWait = false } = {}
) {
  try {
    const tab0 = await chrome.tabs.get(tabId).catch(() => null);
    if (!skipLoadWait && (navTriggered || tab0?.status === "loading")) {
      await waitForLoad(tabId, 15000).catch(() => {});
      const fresh = await chrome.tabs.get(tabId).catch(() => null);
      if (fresh && tabOwner.get(tabId) === sid) holdTab(sid, tabId, fresh.url, fresh.title);
    } else if (tab0 && tabOwner.get(tabId) === sid) {
      holdTab(sid, tabId, tab0.url, tab0.title);
    }
    const snap = await readPageCore(tabId, {
      maxElements: DEFAULT_MAX_ELEMENTS,
      maxText: snapMode === "refs" ? 0 : snapMode === "compact" ? 4000 : 20000,
      compact: snapMode === "compact",
      ...(skipLoadWait ? { immediate: true } : {}),
    });
    if (snap && tabOwner.get(tabId) === sid && typeof snap.url === "string" && typeof snap.title === "string") {
      holdTab(sid, tabId, snap.url, snap.title);
    }
    if (snapMode === "refs") {
      delete snap.text;
      delete snap.textTotal;
      delete snap.textTruncated;
      delete snap.textHint;
      if (Array.isArray(snap._fromPage)) snap._fromPage = snap._fromPage.filter((k) => k in snap);
      return { snapshot: snap, error: null };
    }
    const sig = snapshotSignature(snap, snapMode);
    const prevSig = allowFold ? getSnapSig(tabId, sid) : null;
    rememberSnapSig(tabId, sid, sig);
    if (prevSig && prevSig === sig) {
      const folded = {
        tabId: snap.tabId,
        url: snap.url,
        title: snap.title,
        ...(snap.activeDialog ? { activeDialog: snap.activeDialog } : {}),
        scroll: snap.scroll,
        unchanged: true,
        elementsTotal: snap.elementsTotal,
        textTotal: snap.textTotal,
        note: "页面状态与本会话上一次快照完全一致（URL、滚动位置、浮层、元素表与正文均无变化），已折叠重复内容；原有 ref 仍有效。如需重看全文请调 browser_read_page。",
        _fromPage: ["title", ...(snap.activeDialog ? ["activeDialog"] : [])],
      };
      Object.defineProperty(folded, "_dlg", { value: snap._dlg, enumerable: false });
      return { snapshot: folded, error: null };
    }
    if (snapMode === "compact") {
      trimCompactPostActionSnapshot(snap);
    }
    return { snapshot: snap, error: null };
  } catch (e) {
    await stopActionSettle(tabId);
    return { snapshot: null, error: String((e && e.message) || e) };
  }
}

async function attachActionSnapshot(tabId, sid, snapMode, baseOut, opts = {}) {
  const { snapshot, error } = await capturePostActionSnapshot(tabId, sid, snapMode, opts);
  if (snapshot) {
    const fp = Array.isArray(baseOut._fromPage) ? [...baseOut._fromPage] : [];
    if (!fp.includes("snapshot")) fp.push("snapshot");
    return { ...baseOut, snapshot, _fromPage: fp };
  }
  return { ...baseOut, snapshot: null, snapshotError: error };
}

function validateExtractSpec(extract) {
  if (!extract || typeof extract !== "object" || Array.isArray(extract)) {
    throw new Error('extract 必须是对象：{ root?: string, limit?: number, fields: { [key]: "selector[@text|@href|@value|@attr:name]" } }。');
  }
  const fields = extract.fields;
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) {
    throw new Error("extract.fields 必须是非空对象（键为输出字段名，值为选择器及属性后缀）。");
  }
  const keys = Object.keys(fields);
  if (keys.length < 1 || keys.length > 30) {
    throw new Error(`extract.fields 字段数须在 1..30 之间，收到 ${keys.length} 个。`);
  }
  for (const k of keys) {
    if (typeof fields[k] !== "string" || !fields[k].trim()) {
      throw new Error(`extract.fields[${JSON.stringify(k)}] 必须是非空字符串（例如 ".title" 或 "a@href"）。`);
    }
  }
  let root = "";
  if (extract.root !== undefined && extract.root !== null) {
    if (typeof extract.root !== "string") throw new Error("extract.root 必须是 CSS 选择器字符串。");
    root = extract.root.trim();
  }
  let limit = 50;
  if (extract.limit !== undefined && extract.limit !== null) {
    const n = Number(extract.limit);
    if (!Number.isFinite(n) || Math.trunc(n) !== n || n < 1 || n > 200) {
      throw new Error(`extract.limit 必须是 1..200 的整数，收到 ${JSON.stringify(extract.limit)}。`);
    }
    limit = n;
  }
  return { root, limit, fields };
}

async function runExtractCore(tabId, spec, { container, settleMs } = {}) {
  const wantSettle = Math.min(DOM_SETTLE_MAX_MS, Math.max(0, Number(settleMs) || 0));
  if (wantSettle) await settleDom(tabId, wantSettle);
  const containerSel = typeof container === "string" && container.trim() ? container.trim() : "";
  const res = await inAllFrames(tabId, pageAgent, [
    "extract",
    {
      root: spec.root,
      limit: spec.limit,
      fields: spec.fields,
      budgetBytes: EXTRACT_BUDGET_BYTES,
      ...(containerSel ? { container: containerSel } : {}),
    },
  ]);
  if (!res.length) {
    throw new Error(
      "页面没有响应脚本注入。可能正在导航、是浏览器内部页、或被 CSP 挡住。等一下重试，或先 browser_navigate 到目标页。"
    );
  }
  const frames = res.map((r) => ({ frameId: r.frameId, ...(r.result || {}) }));
  const bad = frames.find((f) => f.badSelector || f.badExtract);
  if (bad) throw new Error(bad.error);
  const top = frames.find((f) => f.isTop) || frames[0];
  const ordered = [top, ...frames.filter((f) => f !== top).sort((a, b) => a.frameId - b.frameId)];
  if (containerSel) {
    if (frames.some((f) => f.containerInvalid)) {
      throw new Error(
        `container 选择器 ${JSON.stringify(containerSel)} 不是合法的 CSS 选择器（页面的 querySelector 直接报错）。` +
          "改成合法选择器再试，例如 '[role=dialog]'、'#filter-panel'、'dialog'。"
      );
    }
    const matched = ordered.filter((f) => f.containerMatched && !(f !== top && f.hiddenFrame));
    if (!matched.length) {
      throw new Error(
        `container 选择器 ${JSON.stringify(containerSel)} 在这一页的任何可见帧里都没匹配到元素，什么都没提取到。` +
          "先不带 container 调 browser_read_page 看清结构，或用 browser_find 按文字定位目标元素。"
      );
    }
  }

  const rows = [];
  let totalMatched = 0;
  let truncated = false;
  const targets = !spec.root
    ? [containerSel ? ordered.find((f) => f.containerMatched && !(f !== top && f.hiddenFrame)) || top : top]
    : ordered.filter((f) => !(f !== top && f.hiddenFrame) && (!containerSel || f.containerMatched));

  for (const f of targets) {
    totalMatched += Number(f.totalMatched) || 0;
    if (f.truncated) truncated = true;
    for (const row of f.rows || []) {
      if (rows.length >= spec.limit) {
        truncated = true;
        break;
      }
      const candidate = [...rows, row];
      const probeBytes = readUtf8Bytes(
        JSON.stringify({ rows: candidate, count: candidate.length, totalMatched: Math.max(totalMatched, candidate.length), truncated: true })
      );
      if (probeBytes > EXTRACT_BUDGET_BYTES && rows.length > 0) {
        truncated = true;
        break;
      }
      rows.push(row);
    }
  }
  if (rows.length < totalMatched) truncated = true;

  return {
    url: top.url || "",
    title: top.title || "",
    containerSel,
    extracted: {
      rows,
      count: rows.length,
      totalMatched,
      ...(truncated ? { truncated: true } : {}),
    },
  };
}

const readTools = {
  // 读页面：所有帧各扫一遍再合并，shadow DOM 也穿进去。
  // container 是给「元素多到装不下」用的逃生舱：只读这棵子树；匹配不到直接报错，不会悄悄读成整页。
  // settleMs 是给「页面还在异步渲染」用的：先等 DOM 连续这么久没变过再快照，默认 0（不等）。
  async read_page(
    {
      maxElements = DEFAULT_MAX_ELEMENTS,
      maxText = 20000,
      textOffset,
      container,
      settleMs,
      compact = false,
      extract,
      includeSnapshot = false,
      tabId: wantTab,
    } = {},
    sid
  ) {
    const extractSpec = extract !== undefined ? validateExtractSpec(extract) : null;
    const tabId = await withTarget(sid, wantTab);
    if (extractSpec) {
      const extRes = await runExtractCore(tabId, extractSpec, { container, settleMs });
      if (!compact && !includeSnapshot) {
        return {
          tabId,
          url: extRes.url,
          title: extRes.title,
          ...(extRes.containerSel ? { container: extRes.containerSel } : {}),
          extracted: extRes.extracted,
          _fromPage: ["title", "extracted"],
        };
      }
      const out = await readPageCore(tabId, { maxElements, maxText, textOffset, container, settleMs: 0, compact });
      out.extracted = extRes.extracted;
      if (Array.isArray(out._fromPage) && !out._fromPage.includes("extracted")) out._fromPage.push("extracted");
      return out;
    }
    const out = await readPageCore(tabId, { maxElements, maxText, textOffset, container, settleMs, compact });
    const wantEl = Number(maxElements);
    const wantTx = Number(maxText);
    const wantOff = Number(textOffset);
    if (
      !container &&
      !(Number.isFinite(wantOff) && Math.trunc(wantOff) !== 0) &&
      (!Number.isFinite(wantEl) || wantEl === DEFAULT_MAX_ELEMENTS) &&
      (!Number.isFinite(wantTx) || wantTx > 0)
    ) {
      rememberSnapSig(tabId, sid, snapshotSignature(out, compact ? "compact" : "full"));
    }
    return out;
  },

  async refresh_refs({ maxElements = DEFAULT_MAX_ELEMENTS, container, settleMs, compact = false, tabId } = {}, sid) {
    const wantEl = Number(maxElements);
    const maxEl = Number.isFinite(wantEl) && wantEl >= 1 ? wantEl : DEFAULT_MAX_ELEMENTS;
    const tabIdResolved = await withTarget(sid, tabId);
    const r = await readPageCore(tabIdResolved, { maxElements: maxEl, maxText: 0, container, settleMs, compact });
    delete r.text;
    delete r.textTotal;
    delete r.textTruncated;
    delete r.textHint;
    if (Array.isArray(r._fromPage)) r._fromPage = r._fromPage.filter((k) => k in r);
    return r;
  },

  // 按文字找元素：给几个候选 ref，而不是把整页倾倒出来。搜索走 CDP 的 DOM.performSearch
  // （文本 / CSS 选择器 / XPath 都认，**穿 iframe、穿 shadow DOM、没有元素数上限**），
  // 只对命中的那几个再去算坐标和可访问名。返回 ref_b<backendNodeId>，句柄和节点同生命周期。
  async find({ query, role, limit = 8, maxCandidates = 60, minMatches = 0, container, settleMs, tabId: wantTab } = {}, sid) {
    const q = String(query ?? "").trim();
    const wantRole = String(role ?? "").trim();
    if (!q && !wantRole) throw new Error("需要 query（要找的文字）或 role（如 button / link / textbox）之一。");
    const tabId = await withTarget(sid, wantTab);

    const wantSettle = Math.min(DOM_SETTLE_MAX_MS, Math.max(0, Number(settleMs) || 0));
    if (wantSettle) await settleDom(tabId, wantSettle);

    const primed = await cdpPrimeDom(tabId);
    const rootNodeId = primed?.root?.nodeId;

    let containerIds = null;
    const containerSel = typeof container === "string" && container.trim() ? container.trim() : "";
    if (containerSel) {
      let cnid = 0;
      try {
        cnid = (await cdp(tabId, "DOM.querySelector", { nodeId: rootNodeId, selector: containerSel }))?.nodeId || 0;
      } catch (e) {
        throw new Error(`container 选择器有问题（${containerSel}）：${String(e?.message || e)}`);
      }
      if (!cnid)
        throw new Error(
          `container ${JSON.stringify(containerSel)} 在这一页上没匹配到元素，什么都没找。` +
            `container 走的是顶层文档的 querySelector（进不了 closed shadow DOM，也进不了跨进程 iframe）。` +
            `去掉 container 直接搜，或者先 browser_read_page 确认这个选择器指得到东西。`
        );
      const sub = await cdp(tabId, "DOM.describeNode", { nodeId: cnid, depth: -1, pierce: true }).catch(() => null);
      containerIds = new Set();
      (function walk(n) {
        if (!n) return;
        if (n.backendNodeId != null) containerIds.add(n.backendNodeId);
        for (const c of n.children || []) walk(c);
        for (const r of n.shadowRoots || []) walk(r);
        if (n.contentDocument) walk(n.contentDocument);
      })(sub?.node);
    }

    const roleTerm = wantRole ? roleSelector(wantRole) : null;
    const queries = [];
    if (q) queries.push(q);
    if (roleTerm) queries.push(roleTerm);
    const seen = new Set();
    const byRoleSel = new Set();
    let cssHitIds = null;
    const cssHitBackends = new Set();
    const looksXPath = /^\s*[(./]/.test(q) && /\//.test(q);
    let rawTotal = 0;
    const cand = [];
    const cap = Math.max(1, Math.min(200, Number(maxCandidates) || 60));
    for (const term of queries) {
      let res;
      try {
        res = await cdp(tabId, "DOM.performSearch", { query: term, includeUserAgentShadowDOM: false });
      } catch {
        continue;
      }
      rawTotal += res?.resultCount || 0;
      if (!res?.resultCount) continue;
      const take = Math.min(res.resultCount, cap);
      let ids;
      try {
        ids = await cdp(tabId, "DOM.getSearchResults", { searchId: res.searchId, fromIndex: 0, toIndex: take });
      } catch {
        continue;
      }
      const described = await Promise.all(
        (ids?.nodeIds || []).map((nodeId) => cdp(tabId, "DOM.describeNode", { nodeId }).catch(() => null))
      );
      const promoted = await Promise.all(
        described.map((d) =>
          d?.node && d.node.nodeType !== 1 && d.node.backendNodeId != null
            ? cdpParentElement(tabId, d.node.backendNodeId).catch(() => null)
            : Promise.resolve(null)
        )
      );
      for (let di = 0; di < described.length; di++) {
        const d = described[di];
        let node = d?.node;
        if (!node) continue;
        let backendNodeId = node?.backendNodeId;
        if (node.nodeType !== 1) {
          const up = promoted[di];
          if (!up) continue;
          node = up;
          backendNodeId = up.backendNodeId;
        }
        if (!backendNodeId || node?.nodeType !== 1) continue;
        if (containerIds && !containerIds.has(backendNodeId)) continue;
        if (term === roleTerm) byRoleSel.add(backendNodeId);
        if (seen.has(backendNodeId)) continue;
        seen.add(backendNodeId);
        cand.push(node);
      }
      if (term === q && cssHitIds === null) {
        cssHitIds = new Set();
        try {
          const hit = await cdp(tabId, "DOM.querySelectorAll", { nodeId: rootNodeId, selector: term });
          for (const id of hit?.nodeIds || []) cssHitIds.add(id);
        } catch {
        }
        for (let i = 0; i < (ids?.nodeIds || []).length; i++) {
          const nodeId = ids.nodeIds[i];
          const bn = described[i]?.node?.backendNodeId;
          if (bn != null && cssHitIds.has(nodeId)) cssHitBackends.add(bn);
        }
      }
      try {
        await cdp(tabId, "DOM.discardSearchResults", { searchId: res.searchId });
      } catch {}
    }

    if (cand.length) await cdp(tabId, "Page.getLayoutMetrics").catch(() => {});

    let measureErrs = 0;
    let measureErrMsg = "";
    const onMeasureError = (e) => {
      measureErrs++;
      if (!measureErrMsg) measureErrMsg = String(e?.message || e).slice(0, 200);
    };
    const details = await Promise.all(
      cand.map(async (node) => {
        const [c, ax] = await Promise.all([
          cdpCenter(tabId, node.backendNodeId, { onError: onMeasureError }),
          cdp(tabId, "Accessibility.getPartialAXTree", {
            backendNodeId: node.backendNodeId,
            fetchRelatives: false,
          }).catch(() => null),
        ]);
        return { node, c, ax };
      })
    );
    const items = [];
    for (const { node, c, ax } of details) {
      if (!c) continue;
      const axNode = (ax?.nodes || []).find((x) => !x.ignored) || (ax?.nodes || [])[0];
      const axRole = axNode?.role?.value || "";
      const axName = axNode?.name?.value || "";
      const attrs = {};
      for (let i = 0; i < (node.attributes || []).length; i += 2) attrs[node.attributes[i]] = node.attributes[i + 1];
      items.push({
        ref: nodeRefOf(node.backendNodeId),
        role: axRole || (node.nodeName || "").toLowerCase(),
        name: axName || cdpNodeLabel(node),
        box: c.box,
        ...(attrs.href ? { href: String(attrs.href).slice(0, 300) } : {}),
        ...(attrs.disabled !== undefined || attrs["aria-disabled"] === "true" ? { disabled: true } : {}),
        tag: (node.nodeName || "").toLowerCase(),
        _byRole: byRoleSel.has(node.backendNodeId),
        _bn: node.backendNodeId,
      });
    }

    if (cand.length && !items.length && measureErrs >= cand.length)
      throw new Error(
        `找到了 ${cand.length} 个候选，但一个都量不出位置（${measureErrMsg}）——这一页此刻碰不了，` +
          `多半是别的扩展（密码管理器的自动填充浮层最常见）正在这一页上，Chrome 因此拒绝挂调试器；` +
          `也可能是调试器刚断过、节点句柄跟着旧会话失效了。**不是查询词的问题**：搜索本身命中了。` +
          `等一两秒让浮层自己收回去再重试；每次都这样就在本站停用那个扩展。`
      );

    const norm = (s) => String(s ?? "").toLowerCase().replace(/\s+/g, " ").trim();
    const nq = norm(q);
    const tokens = nq ? nq.split(" ").filter(Boolean) : [];
    const ACTIONABLE = new Set(["button", "link", "textbox", "checkbox", "radio", "combobox", "menuitem", "tab", "option"]);
    const scoreOf = (el) => {
      const name = norm(el.name);
      let s = 0;
      let how = "";
      if (nq) {
        if (name && name === nq) ((s = 100), (how = "名字完全相同"));
        else if (name && name.startsWith(nq)) ((s = 82), (how = "名字以它开头"));
        else if (name && name.includes(nq)) ((s = 70), (how = "名字里含这串"));
        else if (tokens.length > 1 && tokens.every((t) => name.includes(t))) ((s = 55), (how = "名字里含全部词"));
        else {
          const other = norm([el.href, el.role, el.tag].filter(Boolean).join(" "));
          if (other.includes(nq)) ((s = 34), (how = "链接/role/标签名里含这串"));
          else if (cssHitBackends.has(el._bn)) ((s = 30), (how = "CSS 选择器命中"));
          else if (looksXPath) ((s = 30), (how = "XPath 命中"));
          else ((s = 30), (how = "属性值命中（名字上看不出来）"));
        }
        if (s >= 55 && name.length > nq.length) s -= Math.min(8, (name.length - nq.length) / 12);
      }
      let tier = 0;
      if (wantRole) {
        const textScore = s;
        if (norm(el.role) === norm(wantRole) || norm(el.tag) === norm(wantRole)) {
          if (!nq) ((s = 50), (how = "按 role 匹配"));
          else s += 6;
        } else if (el._byRole) {
          tier = 1;
          if (!nq) ((s = 25), (how = `功能上属于 ${wantRole} 一类（tag=${el.tag}），计算 role 是 ${el.role}`));
          else ((s += 3), (how += `；实际 role=${el.role}，不是要的 ${wantRole}`));
        } else {
          tier = 2;
          if (!nq || textScore < 47) return { s: -1, how: "", tier, queryHit: textScore > 0 };
          how += `；实际 role=${el.role}，不是要的 ${wantRole}`;
        }
      }
      if (s > 0 && ACTIONABLE.has(el.role)) s += 3;
      if (el.disabled) s -= 2;
      return { s, how, tier };
    };

    const scored = [];
    const nearRoles = new Set();
    for (const el of items) {
      if (FIND_DOC_META_TAGS.has(el.tag) && !cssHitBackends.has(el._bn) && !looksXPath && !el._byRole) continue;
      const { s, how, tier, queryHit } = scoreOf(el);
      if (s > 0) scored.push({ ...el, _s: s, _tier: tier, matchedBy: how });
      else if (queryHit && el.role) nearRoles.add(el.role);
    }
    const hasCore = scored.some((x) => x._tier <= 1);
    let kept = hasCore ? scored.filter((x) => x._tier <= 1) : scored;
    if (kept.some((x) => x._s >= 55)) {
      kept = kept.filter(
        (x) =>
          !(
            x._s <= 30 &&
            !norm(x.name) &&
            (x.role === "generic" || x.role === "none") &&
            !cssHitBackends.has(x._bn) &&
            !looksXPath
          )
      );
    }
    kept.sort((a, b) => a._tier - b._tier || b._s - a._s);
    const lim = Math.max(1, Math.min(50, Number(limit) || 8));
    const out = kept.slice(0, lim).map(({ _s, _tier, _byRole, _bn, ...rest }) => rest);
    const minNeed = Math.max(0, Math.floor(Number(minMatches) || 0));
    if (minNeed > 0 && out.length < minNeed) {
      throw new Error(
        `未找到匹配元素（期望至少 ${minNeed} 个，实际 ${out.length} 个）：query=${JSON.stringify(q || null)} role=${JSON.stringify(wantRole || null)}`
      );
    }
    const roleFellBack = !!wantRole && kept.length > 0 && kept[0]._tier > 0;
    const tab = await chrome.tabs.get(tabId).catch(() => null);

    return {
      tabId,
      url: tab?.url,
      query: q || undefined,
      role: wantRole || undefined,
      container: containerSel || undefined,
      matches: out,
      matched: kept.length,
      searchHits: rawTotal,
      _fromPage: ["matches"],
      ...(roleFellBack
        ? {
            roleFallback: true,
            roleHint:
              `按 role="${wantRole}" 没有精确命中。返回的是` +
              (kept[0]._tier === 1 ? `功能上属于这一类的元素` : `按文字命中的元素`) +
              `，实际 role 是 ${[...new Set(out.map((m) => m.role))].join("、")}（见各条的 role 字段）。` +
              `都不是要找的就用这些实际 role 再筛一次。`,
          }
        : {}),
      ...(rawTotal > cap
        ? {
            candidatesCapped: cap,
            capHint:
              `全页有 ${rawTotal} 处命中查询，这次只看了前 ${cap} 个候选。` +
              `要的不在里面就把查询写得更具体，或调大 maxCandidates。`,
          }
        : {}),
      ...(out.length
        ? {}
        : rawTotal > 0 && cand.length && items.length === 0
          ? {
              note:
                `查询命中了 ${rawTotal} 处，但命中的元素**一个都渲染不出矩形**——` +
                `display:none、尺寸为 0、在折叠起来的 <details>/未展开的浮层里，都是这样。` +
                `它们点不了，所以没列出来。要操作这类元素：文件输入框直接用 ` +
                `browser_upload_file 的 selector（隐藏的照样能传），其余的先把承载它的那块展开` +
                `（点开折叠面板 / 弹层）再 find；只是想确认它在不在，用 browser_eval 跑 ` +
                `document.querySelectorAll(...).length。`,
            }
          : {
            note:
              `一个都没匹配上。find 用的是 Chrome 自己的全页搜索（文本 / CSS 选择器 / XPath 都认，` +
              `穿 iframe 和 shadow DOM），比对的是页面上真实存在的字符串，` +
              `不理解「页面底部那个蓝色按钮」这类外观描述。` +
              `换成页面上真实出现的字样再试；` +
              `也可能目标在**跨进程 iframe（OOPIF）**里——这条路看不见它们，那时用 browser_read_page。` +
              (wantRole && nearRoles.size
                ? `另外：查询有命中的元素，但都对不上 role="${wantRole}" 且名字对不上查询词，` +
                  `它们的实际 role 是 ${[...nearRoles].join("、")}——目标若在其中，用实际 role 再筛。`
                : ``),
          }),
    };
  },

  // 截图。三种取景：默认可视区域；fullPage:true 整页；ref 只截那一个元素（在视口外会先滚进来）。
  // 都走 CDP 一条命令，没有注入。
  async screenshot(
    {
      format = "png",
      quality,
      region,
      scale,
      ref,
      selector,
      fullPage = false,
      maxHeight = 16000,
      maxBytes = 1500000,
      stabilize = true,
      tabId: wantTab,
    } = {},
    sid
  ) {
    const tabId = await withTarget(sid, wantTab);
    try {
      const tab = await chrome.tabs.get(tabId);
      const win = await chrome.windows.get(tab.windowId);
      if (win.state === "minimized") {
        throw new Error(
          "Chrome 窗口是最小化的：最小化的窗口不产帧，截图会一直挂到超时。先把窗口恢复（点任务栏图标即可，不必切过去）再试。"
        );
      }
    } catch (e) {
      if (/最小化的窗口/.test(String(e?.message || e))) throw e;
    }
    const given = [region ? "region" : null, ref ? "ref" : null, selector ? "selector" : null, fullPage ? "fullPage" : null].filter(Boolean);
    if (given.length > 1) {
      throw new Error(`region / ref / selector / fullPage 只能给一个，收到了 ${given.join(" 和 ")}，什么都没截。`);
    }
    if (selector) ref = (await resolveSelector(tabId, selector, { verb: "截", tool: "browser_screenshot" })).ref;
    const params = { format, captureBeyondViewport: false };
    if (format === "jpeg" && quality) params.quality = Number(quality);
    let clip;
    let note;
    let fallback = null;
    let prep = null;

    if (ref) {
      const h = parseNodeRef(ref);
      let box;
      if (h !== null && h.targetId) {
        const { ownerBackendNodeId } = await nodeSendTarget(tabId, h, ref);
        if (ownerBackendNodeId == null) {
          throw new Error(
            `${ref} 在一个跨进程 iframe（OOPIF）里，而它的宿主 <iframe> 已经找不到了，没法定位要截的区域。` +
              `重新 browser_read_page 拿新的 ref，或不带 ref 截整个视口。`
          );
        }
        await cdp(tabId, "DOM.scrollIntoViewIfNeeded", { backendNodeId: ownerBackendNodeId }).catch(() => {});
        const r = await cdpResolveNode(tabId, { backendNodeId: ownerBackendNodeId, targetId: null }, { force: true });
        box = r.box;
        note = `${ref} 在跨进程 iframe（OOPIF）里，截的是承载它的那个 <iframe> 的整块区域。`;
      } else if (h !== null) {
        await cdp(tabId, "DOM.scrollIntoViewIfNeeded", { backendNodeId: h.backendNodeId }).catch(() => {});
        const r = await cdpResolveNode(tabId, h, { force: true });
        box = r.box;
      } else {
        const r = await resolveRef(tabId, ref, { force: true });
        if (Array.isArray(r.box) && r.box[2] > 0 && r.box[3] > 0) {
          box = r.box;
        } else {
          box = [r.x - 40, r.y - 20, 80, 40];
          note = "量不出这个元素的矩形，框的是它中心点周围的一小块。";
        }
      }
      const pad = 4;
      clip = {
        x: Math.max(0, box[0] - pad),
        y: Math.max(0, box[1] - pad),
        width: box[2] + pad * 2,
        height: box[3] + pad * 2,
        scale: Math.min(8, Math.max(0.1, Number(scale) || 2)),
      };
      params.clip = await toPageClip(tabId, clip);
    } else if (fullPage) {
      const lm = await cdp(tabId, "Page.getLayoutMetrics").catch(() => null);
      const cs = lm?.cssContentSize;
      if (!cs || !cs.width || !cs.height) {
        throw new Error("量不出整页尺寸（Page.getLayoutMetrics 没给出 cssContentSize），改用默认的可视区域截图。");
      }
      const cap = Math.max(200, Number(maxHeight) || 16000);
      const h = Math.min(Math.round(cs.height), cap);
      clip = { x: 0, y: 0, width: Math.round(cs.width), height: h, scale: Math.min(8, Math.max(0.1, Number(scale) || 1)) };
      params.clip = clip;
      params.captureBeyondViewport = true;
      if (cs.height > cap) {
        note =
          `整页高 ${Math.round(cs.height)}px，超过上限 ${cap}px，只截了前 ${h}px。` +
          `要更多就调大 maxHeight（图会很大，先想清楚是不是真的需要）。`;
      }
    } else if (region) {
      const r = Array.isArray(region)
        ? { x: region[0], y: region[1], width: region[2], height: region[3] }
        : region;
      const w = Number(r?.width);
      const h = Number(r?.height);
      if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
        throw new Error(
          "region 要给 {x, y, width, height}（视口坐标，也可以是 [x, y, w, h]），width/height 必须是正数。" +
            "坐标可以直接用 browser_read_page 里元素的 box；只想截某个元素的话给 ref 更省事。"
        );
      }
      clip = {
        x: Number(r.x) || 0,
        y: Number(r.y) || 0,
        width: w,
        height: h,
        scale: Math.min(8, Math.max(0.1, Number(scale) || 2)),
      };
      params.clip = await toPageClip(tabId, clip);
    } else if (scale) {
      throw new Error("scale 只在给了 region / ref / fullPage 时有意义（整屏放大只会更大更糊，不会更清楚）。");
    }

    prep = await cdpPrepareScreenshot(tabId, { stabilize });

    let res;
    try {
      res = await cdp(tabId, "Page.captureScreenshot", params);
    } catch (e) {
      if (!/Detached while handling command|Debugger is not attached/i.test(String(e?.message || e))) throw e;
      {
        res = { data: await captureVisibleFallback(tabId, format, quality) };
        fallback = "chrome.tabs.captureVisibleTab（调试器掉线，改走不经过调试器的那条路）";
      }
    } finally {
      await cdpFinishScreenshot(tabId, prep);
    }

    const budget = Math.max(50_000, Number(maxBytes) || 1_500_000);
    if (res?.data && res.data.length > budget) {
      const shrink = Math.max(0.15, Math.sqrt(budget / res.data.length) * 0.95);
      const retryParams = { ...params, format: "jpeg", quality: 70 };
      retryParams.clip = { ...(params.clip || (await autoClip(tabId))), scale: (clip?.scale || 1) * shrink };
      const smaller = await cdp(tabId, "Page.captureScreenshot", retryParams).catch(() => null);
      if (smaller?.data && smaller.data.length < res.data.length) {
        note =
          (note ? note + " " : "") +
          `原图 ${Math.round(res.data.length / 1024)}KB 超过上限 ${Math.round(budget / 1024)}KB，` +
          `已按 ${shrink.toFixed(2)}× 缩小并转成 jpeg（${Math.round(smaller.data.length / 1024)}KB）。` +
          `要原始清晰度就调大 maxBytes，或改成只截你真正要看的那块（给 ref 或 region）。`;
        res = smaller;
        format = "jpeg";
        clip = clip
          ? { ...clip, scale: retryParams.clip.scale }
          : { ...retryParams.clip };
      }
    }

    return {
      image: res.data,
      mimeType: format === "jpeg" ? "image/jpeg" : "image/png",
      ...(clip ? { clip } : {}),
      ...(fullPage ? { fullPage: true } : {}),
      ...(prep?.degraded ? { stabilizeWarning: prep.degraded } : {}),
      ...(fallback ? { via: fallback } : {}),
      ...(note ? { note } : {}),
    };
  },

};

export {
  attachActionSnapshot,
  capturePostActionSnapshot,
  readTools,
};
