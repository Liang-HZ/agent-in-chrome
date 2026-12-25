// 页面侧快照采集、命中探测与文件上传标记注入函数（零导入纯叶模块，供 executeScript 序列化）

/**
 * 页面侧：摘掉一个「别的扩展塞进来的浮层宿主」，并记下原位好放回去。
 * 这是恢复的**主力**——它是唯一不需要页面配合、也不需要那个扩展点头的动作。
 *
 * 为什么摘元素才是主力（2026-08-10 真机对照，Chrome 151 / Bitwarden 2026.7.0）：
 * 撤焦点要 1.6s 才见效，而填充菜单的**列表**一旦展开就压根不吃 blur——
 * 连撤 15s 焦点都救不回来。摘宿主两次、**130ms**，六轮全中。
 * 而它的 iframe 在 closed shadow root 里够不着，只有把宿主摘掉那个帧才跟着消失。
 *
 * 判据分两档，**先确定的、后推定的**：
 *
 * ① **确定**：宿主的子树或它那个 open shadow root 里，真的挂着一个
 *    `chrome-extension://` 的 iframe，而且不是我们自己的。这一档没有猜的成分。
 * ② **推定**：自定义元素（标签名带连字符，标准 HTML 标签永远不带）+ 光 DOM 没有
 *    子节点 + 没有可访问的 shadow root ——「里面的东西全藏在 closed shadow root 里」
 *    的形状。Bitwarden 的填充菜单（`<MBNB-GCVB>` 这种随机名）和保存提示条
 *    （`<BIT-NOTIFICATION-BAR-ROOT>`）都是这一档，因为 closed shadow root 里的 iframe
 *    从页面侧根本看不见，① 认不出来。
 *
 * 第 ② 档挡不住「页面自己的根组件恰好长这样」——`<app-root>` 在水合之前就是这个形状，
 * 摘了就是把整页删掉。所以调用方**每摘一个就立刻重挂验证，到最后仍然挂不上就原位放回**
 * （见 recoverForeignFrame）：判据可以不完美，但绝不留下一个被我们拆过的页面。
 *
 * 同一档内从后往前摘：扩展是往 body 末尾追加的，先碰到的就是它。
 * 一次只摘一个，好让调用方能一个一个验——摘对了就停手，少动别人的界面一点。
 */
function grabForeignOverlay() {
  const graveyard = (window.__aicOverlayGraveyard = window.__aicOverlayGraveyard || []);
  const gone = new Set(graveyard.map((g) => g.el));
  // 内容脚本世界里 chrome.runtime.id 一定在
  const mine = "chrome-extension://" + (globalThis.chrome?.runtime?.id || "-") + "/";
  const roots = [];
  if (document.body) roots.push(...document.body.children);
  if (document.documentElement) roots.push(...document.documentElement.children);
  // **`<html>` / `<head>` / `<body>` 绝对不许进候选。**
  //
  // 2026-09-04 真机撞到（Chrome 152，靶页里一个 div 装着外来扩展帧）：`documentElement`
  // 的子节点里就有 `<body>`，而判据 ①「子树里有外来扩展的 iframe」对**任何祖先**都成立
  // ——`<body>` 自然成立，而且它排在 roots 最后，`.pop()` 第一个挑中的就是它。
  // 于是恢复路径直接把整个 `<body>` 摘走。更坏的是这一下**必定"成功"**：帧跟着 body
  // 一起没了，重挂当场就通，于是"摘错了原位放回"那条兜底根本不会触发——
  // 页面永久变成一张空白页，而工具全程报成功。这正是本项目最忌讳的静默做错事。
  const STRUCTURAL = new Set(["HTML", "HEAD", "BODY", "FRAMESET"]);
  const seen = new Set();
  const live = roots.filter((e) => {
    if (!e || gone.has(e) || seen.has(e)) return false;
    seen.add(e);
    if (STRUCTURAL.has(String(e.nodeName || "").toUpperCase())) return false;
    return !String(e.id || "").startsWith("__aic");
  });

  // ① 确定：宿主里看得见外来扩展的 iframe（open shadow root 也算得进来）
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
  // ② 推定：里面的东西全藏在 closed shadow root 里的自定义元素
  const looksLikeClosedHost = (e) =>
    String(e.nodeName).includes("-") && (e.children ? e.children.length === 0 : true) && !e.shadowRoot;

  let el = live.filter(hasForeignFrame).pop() || live.filter(looksLikeClosedHost).pop();
  if (!el) return null;
  // 再收窄一次，理由同上：判据 ① 对**祖先也成立**，所以顶层那个候选往往比该摘的大得多
  // （页面自己的 `<div id="root">` 里被塞了个浮层，照单摘走就是把整个应用删掉）。
  // 能在光 DOM 里够到那个 iframe 时，从它往上只走"独生子"链、且不越过原候选——
  // 摘掉的正好是那个帧连同包着它的空壳，页面别的东西一点不动。
  // 密码管理器那一类够不着（帧在 closed shadow root 里），照旧摘宿主，主力路径不变。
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

/** 页面侧：把摘掉的那些原位放回去（后摘的先放，位置才对得上） */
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


/**
 * 页面侧：把看得见的外来扩展帧的地址列出来（穿 open shadow root）。
 * 只在报错路径上跑一次，所以宁可老实遍历，也不为省时间漏掉一层。
 */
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

/**
 * 页面侧：摘掉我们的覆盖层宿主（光标+光晕）。身份用 dataset 确认，绝不误删同名元素。
 * `cutoff`（清扫/断开**决定**的时刻）挡竞速：注入落地总比决定晚，若此间原主已经
 * 回来重挂并点亮了新覆盖层（出生戳 ≥ cutoff），它不是孤儿，一根毫毛都不能动。
 */
function removeOverlayAgent(cutoff) {
  const el = document.getElementById("__aic_cursor__");
  if (!el || !el.dataset || el.dataset.aicCursor !== "1") return;
  if (cutoff && Number(el.dataset.aicBoot || 0) >= Number(cutoff)) return;
  el.remove();
}

/**
 * 所有跑在页面里的逻辑都塞进这一个函数。
 *
 * executeScript 是把函数序列化后注入的，函数体里引用不到外部作用域——
 * 拆成好几个注入函数，就得把「穿透 shadow」「深度命中测试」「帧坐标换算」
 * 这些公共辅助各复制一份，以后必然改一处漏一处。宁可一个函数长。
 *
 * op:
 *   snapshot — 本帧的可交互元素 + 正文 + 几何信息（read_page）
 *   frames   — 只要几何信息
 *   resolve  — 解析 ref 并做可操作性检查，返回帧内坐标
 *   locate   — 按 CSS 选择器找元素，登记成 ref 槽位（之后走的还是 resolve 那条路）
 *   point    — 直接给坐标点击时，确认坐标在视口内、并报出该处是什么元素
 */
function pageAgent(op, arg) {
  const A = arg || {};
  const W = typeof window !== "undefined" ? window : globalThis;
  // 幂等去重锁：同一次 injectStaged 的 idle 路与 injectImmediately 降级路共享同一个 _reqId；
  // 降级路已跑完时，日后迟到苏醒的 idle 路立刻返回 null，绝不覆盖 __aicRefs 或掐断 __aicSettle。
  if (A && A._reqId) {
    const seen = W.__aicDoneReq || (W.__aicDoneReq = new Set());
    if (seen.has(A._reqId)) return null;
    seen.add(A._reqId);
    if (seen.size > 128) seen.delete(seen.values().next().value);
  }

  /**
   * 帧身份握手：父帧给自己的每个 iframe 元素发一个随机 token，子帧把收到的 token
   * 报上来。SW 据此得到「这个数字 frameId 就在父帧那个 iframe 元素里」的**确证**。
   *
   * 为什么必须这样，而不是按 URL 配对（老做法）：
   *   - 页面上两个 src 相同的 iframe（广告位、重复卡片）根本分不出谁是谁
   *   - iframe 加载后自己跳转过，当前地址与 src 对不上
   *   - srcdoc / about:blank / JS 写入的帧压根没有可比的 URL
   * 配错的后果是**静默算出一个错坐标点下去**，比配不上危险得多。
   *
   * 为什么不用 CDP 直接问（Page.getFrameTree + DOM.getFrameOwner）：实测那条路对
   * 同进程的帧完全可行、坐标也准，但**看不见 OOPIF**——真正跨站的 iframe（YouTube
   * 嵌入、Stripe 表单、reCAPTCHA，以及任何 sandbox 不带 allow-same-origin 的帧）
   * 被 Chrome 放进独立进程，不在 Page.getFrameTree 里；Page.createIsolatedWorld 对
   * 它们报 "No frame for given id found"，chrome.debugger.attach({targetId}) 也说
   * "No target with given id"。postMessage 是唯一一条连 OOPIF 也走得通的通道。
   *
   * 安全：token 每次调用现生成。页面能看见发给自己的那条消息并转发给别的帧，
   * 但那会让同一个 token 被多个帧报上来——SW 侧一旦发现重复就判为不可信、拒绝换算，
   * 所以最坏结果是「点不了」，不会是「点错地方」。
   */
  const listenProbe = () => {
    if (W.__aicProbeOn) return;
    W.__aicProbeOn = true;
    if (!W.__aicGot) W.__aicGot = [];
    try {
      addEventListener("message", (e) => {
        const v = e && e.data && e.data.__aicFrameProbe;
        if (typeof v !== "string" || v.length > 80) return;
        // 只认**直接来自父窗口**的那条。真实站点上有页面把收到的消息原样往下转
        // （Stripe 的 m-outer 中继帧就是这么干的），转下去的 token 会让同一个 token
        // 被多个帧报上来，本来能算的帧反而被判成身份存疑。跨源也比较得了 window 引用。
        try {
          if (e.source !== W.parent) return;
        } catch {
          return;
        }
        // 只留最近几十个：页面不刷新时这个数组会一直涨，涨到上限就再也收不到新 token
        if (W.__aicGot.length > 60) W.__aicGot.splice(0, W.__aicGot.length - 30);
        W.__aicGot.push(v);
      });
    } catch {}
  };

  /** 量一个 iframe 元素：内容盒原点（= 子帧视口原点）+ 内容盒尺寸 + 有没有被 CSS 变换过 */
  const measureFrameEl = (el) => {
    const b = box(el);
    const cs = styleOf(el);
    const bl = el.clientLeft || 0;
    const bt = el.clientTop || 0;
    // 右/下边框单独量，不拿左/上的乘 2：四条边不等宽的 iframe（border-left 粗、
    // 别的细）算出来的内容盒宽高会差出好几个像素，composeOffsets 那道「外面量到的
    // 和帧内自报的差 2px 以上就算被缩放过」当场判它没法换算坐标，整帧点不了。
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
    // 旋转/斜切之后，「帧内坐标 + 一个偏移量」这套换算根本不成立，必须认出来并拒绝，
    // 不能硬算一个坐标下去。matrix(a,b,c,d,e,f) 里 b、c 非零就是转过或斜过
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

  /** 给本帧的每个 iframe 元素发身份 token；返回 [{tok, x, y, w, h, ...}] */
  const probeChildFrames = (nonce, els) => {
    const kids = [];
    // 每轮先清空：token 每次调用现生成，上一轮的键此后再也不会被问起，留着只会
    // 攒住已经卸载的 iframe 元素（SPA 长会话里就是一路涨的内存泄漏）。
    // __aicGot 有 60 条上限，这张表原来一条都不删（2026-09-02 修）。
    W.__aicKidEls = {};
    // nonce 是所有帧共用的一个随机串，光加序号会跨帧撞车（顶层的第 0 个子帧和
    // 某个中间帧的第 0 个子帧会拿到同一个 token，于是两个帧都来认领同一个槽位）。
    // 再掺一段本帧独有的随机串才是全局唯一的
    const mine = Math.random().toString(36).slice(2, 8);
    for (let i = 0; i < els.length; i++) {
      const el = els[i];
      const tok = nonce + "_" + mine + "_" + i;
      const m = measureFrameEl(el);
      m.tok = tok;
      try {
        m.src = String(el.getAttribute("src") || "").slice(0, 200);
      } catch {}
      // 记在注入世界的全局里（不是页面 DOM 上）：待会儿要按 token 把它滚进视口，
      // 而给页面 DOM 加属性会被页面自己的脚本和 MutationObserver 看见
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

  // ------------------------------------------------------------ shadow DOM
  //
  // chrome.dom.openOrClosedShadowRoot 是扩展内容脚本专有的 API：连 closed 的
  // shadow root 都拿得到。页面自己的脚本只能看到 open 的那些。
  // 拿不到就退回 el.shadowRoot（closed 的于是被跳过，这是能力上限不是 bug）。

  /**
   * 挂得上 shadow root 的元素只有这些（HTML 规范写死的白名单），外加自定义元素
   * （名字里必须有连字符）。别的元素上 attachShadow 直接抛 NotSupportedError，
   * 所以问 chrome.dom.openOrClosedShadowRoot 必然是 null。
   *
   * 这不是启发式，是规范保证的——按它过滤是**无损**的。
   * 为什么值得专门做：实测 6000 行的重页面（4.8 万节点，遍历上限 3 万），
   * 逐个元素调那个扩展 API 要 41ms，占 read_page 页内耗时的六成；
   * 按白名单过滤之后 24ms。它是这段代码里最贵的一笔，远超 getComputedStyle
   * （2000 个元素 0.8ms）和 getBoundingClientRect（2000 个元素 2.2ms）。
   */
  const SHADOW_HOSTS = new Set([
    "ARTICLE", "ASIDE", "BLOCKQUOTE", "BODY", "DIV", "FOOTER",
    "H1", "H2", "H3", "H4", "H5", "H6", "HEADER", "MAIN", "NAV", "P", "SECTION", "SPAN",
  ]);

  /**
   * 永远不渲染的容器，整棵子树跳过。
   *
   * 无损的理由：它们的后代根本不生成盒子，既不可见也点不到，现在这套逻辑
   * （isVisibleEl 要求 w/h ≥ 1）本来也一个都不会收。图标雪碧图的 <defs>/<symbol>
   * 在真实站点上动辄上千个节点，白扫一遍很亏。
   */
  const SKIP_SUBTREE = new Set([
    "HEAD", "SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE",
    "defs", "symbol", "clipPath", "mask", "pattern", "marker", "linearGradient", "radialGradient", "filter",
  ]);

  const shadowOf = (el) => {
    // 先走便宜的属性访问：open 的 shadow root 绝大多数是这一类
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

  /**
   * 深度遍历：本 root 的元素按文档序访问，遇到 shadow host 就地递归进去。
   *
   * 用 TreeWalker 而不是 querySelectorAll("*")：后者要把几万个节点先物化成一个
   * NodeList 再逐个下标取（实测 4.6ms/3 万节点），TreeWalker 边走边给（1.5ms），
   * 而且能在过滤器里对不渲染的子树直接 REJECT，整棵不下去。
   */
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
      w = doc.createTreeWalker(root, 1 /* SHOW_ELEMENT */, {
        // 我们自己画的操作光标（见 cursorAgent）整棵跳过：它是覆盖层，不是页面内容。
        // 比 tagName 那个 Set 多一次字符串比较，但 id 是属性直读，比 hasAttribute 便宜
        acceptNode: (el) => {
          if (SKIP_SUBTREE.has(el.tagName) || el.id === "__aic_cursor__") return 2 /* FILTER_REJECT */;
          if (pruneHidden && isPrunableHiddenSubtree(el)) return 2 /* FILTER_REJECT */;
          return 1 /* FILTER_ACCEPT */;
        },
      });
    } catch {
      w = null;
    }
    if (!w) {
      // 极老的实现没有 TreeWalker 时退回老路，功能不变、只是慢一点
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

  // ------------------------------------------------------------ 元素描述
  const txt = (el) => {
    try {
      return String(el.innerText || el.textContent || "").trim().replace(/\s+/g, " ");
    } catch {
      return "";
    }
  };

  /** 给人和模型看的元素标识，报错时用它指认「谁挡住了你」 */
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

  /** 统一成 {x,y,w,h}，同时兼容只给 x/y 不给 left/top 的实现 */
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
      // 三条路都要截到 120：aria-label 是站点自己写的字符串，长度没有任何约束——
      // 实测 Google 搜索页拿到过 "Press / to jump to the search box杭州天气 Choose
      // what you're giving feedback on…" 这种上百字符的名字。兜底那条早就截了，
      // 这两条不截，元素表就会被几个长名字吃掉大半预算
      const aria = el.getAttribute("aria-label");
      if (aria) return aria.trim().slice(0, 120);
      const by = el.getAttribute("aria-labelledby");
      if (by) {
        // 同一个 shadow root 内的 id 只能在该 root 里查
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
        // 这几条同样要截：<label> 可以包住整张卡片，它的 textContent 是整卡的文字，
        // 一个元素就能把元素表的预算吃掉大半（注释里一直说「三条路都截」，实际漏了）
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
    // 可编辑的凭据字段（「把恢复口令粘到这里」那类）：兜底的可访问名就是它自己的文字，
    // 也就是口令原文。正文那一趟和元素表的 value 都已经把它挡住了，名字这条不挡等于白挡
    let secretCe = false;
    try {
      const ce = el.getAttribute("contenteditable");
      secretCe = ce !== null && ce !== "false" && isSecretField(el);
    } catch {}
    const t = secretCe ? "" : txt(el).slice(0, 120);
    if (t) return t;
    // 空的可编辑区兜底：富文本编辑器（Quill / ProseMirror 一类，本仓库的测试页也是）
    // 的占位文字不写在 placeholder 属性上——那个属性只对 <input>/<textarea> 有效——
    // 而是 aria-placeholder / data-placeholder，再用 CSS ::before 显示出来。
    // 不看这两个属性的话，一个还没填的备注框在元素表里就是「没有名字的 textbox」，
    // 调用方分不出它是哪个框
    try {
      const ce = el.getAttribute("contenteditable");
      if (ce !== null && ce !== "false") {
        const ph = el.getAttribute("aria-placeholder") || el.getAttribute("data-placeholder");
        if (ph) return String(ph).trim().slice(0, 120);
      }
    } catch {}
    return t;
  };

  /**
   * 这个输入框里装的是不是凭据。
   *
   * type=password 只挡得住一半：信用卡号、CVV、有效期、短信验证码用的都是普通
   * text 输入框（很多站点还刻意用 inputmode=numeric 而不是 password，好让用户
   * 看得见自己输的卡号）。autocomplete 是这些字段唯一稳定的共同标记——它是
   * 规范定义的值，浏览器自动填充要靠它，站点不会乱写。
   *
   * **这份判据在本文件里有第二份**：cdpElementInfo 注入给 Runtime.callFunctionOn
   * 的那段（browser_set 的返回值靠它决定回不回显原文）。两处没法共用一个函数——
   * 这一份跟着 pageAgent 整个被 chrome.scripting 送进页面，那一份是拼进
   * functionDeclaration 的字符串，各自在不同的 realm 里跑。**改一处必须改另一处**，
   * 那边留了指回这里的注解。曾经就是没同步：那份漏了 type=hidden，于是 CSRF token、
   * OAuth 的 state/code、会话标识这些隐藏域从那条路原样返回。
   */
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
    // 可编辑区就是个文本框。判据用**属性**而不是 `el.isContentEditable`：后者会继承，
    // 编辑区里的每一个子元素都是 true，按它判角色会把富文本编辑器里的每个 <p>
    // 都算成 textbox（收集那一侧的 SEL 同理，见那里的注释）。放在原生标签之后：
    // `<textarea contenteditable>` 这种写法罕见但存在，原生语义更准
    try {
      const ce = el.getAttribute("contenteditable");
      if (ce !== null && String(ce).toLowerCase() !== "false") return "textbox";
    } catch {}
    return "generic";
  };

  // pre 是已经量过的矩形：collectEl 紧接着还要用同一个矩形，重页面上几千个候选
  // 就是几千次多余的 getBoundingClientRect（强制同步布局，是这一趟最贵的一步）
  const isVisibleEl = (el, pre) => {
    const b = pre || box(el);
    if (b.w < 1 || b.h < 1) return false;
    const s = styleOf(el);
    if (s.display === "none" || s.visibility === "hidden" || s.visibility === "collapse") return false;
    if (String(s.opacity) === "0") return false;
    return true;
  };

  // ------------------------------------------------------------ 命中测试
  //
  // document.elementFromPoint 只能看到顶层树：点在 shadow 内容上，它返回的是
  // shadow host。所以要一层层往里问——ShadowRoot 自己也有 elementFromPoint。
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

  /** node 是不是 target 本身或它的后代（向上找时要能跨过 shadow 边界） */
  const inside = (target, node) => {
    let n = node;
    let guard = 0;
    while (n && guard++ < 400) {
      if (n === target) return true;
      let p = null;
      try {
        p = n.parentNode || null;
      } catch {}
      if (p && p.nodeType === 11) p = p.host || null; // 越过 shadow 边界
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

  // ------------------------------------------------------------ 帧坐标换算
  //
  // 每个帧里的 getBoundingClientRect 都是相对**自己**的视口。CDP 的 Input 事件
  // 要的是顶层视口坐标，所以要把祖先 iframe 的位置一层层加上去。
  // 同源时靠 window.frameElement 直接走上去；跨源时这一步会被安全策略挡下，
  // exact=false，由 service worker 那边用父帧上报的 iframe 矩形来补。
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
      // iframe 的内容原点 = 边框盒原点 + 边框 + 内边距
      ox += r.x + (fe.clientLeft || 0) + (parseFloat(cs.paddingLeft) || 0);
      oy += r.y + (fe.clientTop || 0) + (parseFloat(cs.paddingTop) || 0);
      if (doCheck && !blocked) {
        // 外层页面可能有遮罩盖在整个 iframe 上——帧内的 elementFromPoint 看不见它
        const hx = px + ox;
        const hy = py + oy;
        // 点落在外层视口之外时不做命中测试：那时 elementFromPoint 命中的是别的东西，
        // 报成「被 X 挡住」会误导。这种情况交给最后的顶层视口越界检查，报 offscreen 更准确
        const pw = pwin.innerWidth || 0;
        const ph = pwin.innerHeight || 0;
        if (hx >= 0 && hy >= 0 && hx < pw && hy < ph) {
          let hit = null;
          try {
            hit = pwin.document.elementFromPoint(hx, hy);
          } catch {}
          // 只比 hit !== fe：父文档的 elementFromPoint 永远返回不到 iframe **内部**的
          // 节点（那是另一棵文档树），原来那句 fe.contains(hit) 恒为假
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

  /**
   * 滚动一律用 behavior:"instant"，绝不用默认值。
   *
   * 页面（或任意一层滚动容器）设了 `scroll-behavior: smooth` 时，默认的
   * scrollIntoView 是**动画**的：函数立刻返回，元素还在原处，紧跟着的
   * getBoundingClientRect 量到的仍是旧坐标——于是判定「滚动后仍在视口外」，
   * 整页折叠线以下的元素**全都点不了**。这是 offscreen 误报的头号原因，实测：
   * smooth 页面上 scrollIntoView() 之后元素 y 仍是 2666（视口高 810），
   * 换成 behavior:"instant" 立刻变成 726。
   *
   * 老浏览器不认这个枚举值会抛 TypeError，所以逐级降级，功能不变只是可能又变回动画。
   */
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

  /** 元素在内层 iframe 里时，祖先 iframe 自己也得滚进可视区，否则算出的坐标在视口外 */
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

  /** 向上一层：普通父元素 → （mock 里的）parentNode → 越过 shadow 边界到宿主 */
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

  /**
   * 找出「把这个元素裁在可视区之外」的那个祖先容器，并判断它还能不能滚。
   *
   * offscreen / occluded 报错必须靠它把两件事分开——下一步做什么完全不同：
   *   · 容器还能滚（overflow:auto/scroll/hidden 且 scrollHeight > clientHeight）
   *     → 滚那个容器就能把它露出来
   *   · 容器滚不动（overflow:clip，或内容本来就没超出）
   *     → 这个元素在当前视图下**根本露不出来**，再怎么滚也没用，得换入口
   * 笼统报一句 occluded 会让人去找根本不存在的遮罩。
   */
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

  /** 自己或祖先是 fixed/sticky 时，滚页面改变不了它的位置——报错要说清这一点 */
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

  // ------------------------------------------------------------ 可操作性
  //
  // 这一段存在的唯一理由：以前 click 只要能算出坐标就报成功，于是
  // 「点在遮罩上」「点了个 disabled 按钮」都会返回 {"clicked": "..."}。
  // 带着用户登录态在真实站点上，这种「静默做错事」比报错危险得多。
  const disabledOf = (el) => {
    try {
      if (el.disabled === true) return "disabled 属性";
      if (el.getAttribute && el.getAttribute("aria-disabled") === "true") return 'aria-disabled="true"';
      if (el.closest && el.closest("fieldset[disabled]")) return "所在的 <fieldset> 被 disabled";
    } catch {}
    return null;
  };

  /**
   * 把「为什么露不出来」压成可跨进程传输的纯数据。
   * 结果要经结构化克隆回 service worker，DOM 元素传过去只会变成 {}，所以只留描述串。
   */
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

    // 先滚进视口再判断——大量元素只是还没滚到，不是真的不可操作
    let b = box(el);
    let scrolled = false;
    const offscreen = (r) => r.x + r.w <= 0 || r.y + r.h <= 0 || r.x >= vw || r.y >= vh;
    // 矩形和视口有交叠、但沿被裁的那条轴只露出不足 SLIVER_MIN_PX 的一条窄边。
    // 命中测试照样能从这条窄边里找到「技术上命中目标」的采样点，可那个点离元素
    // 边缘只剩一两像素：坐标要经取整 + 跨进程换算才变成下发的位置，差出 1px 就
    // 落在邻居身上（下发的命中测试和 elementFromPoint 不是同一套量化，DPR 非整时
    // 尤其如此）。所以窄边不算「可见」，先滚出来再量；滚不动（根滚动器已到头、
    // 容器 clip）就按原样继续，后面的检查照旧有机会拦。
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
        // 矩形在视口里、但被一个**还能滚的**祖先容器裁着：同样先试着露出来。
        //
        // 不试的话，「拦下来」还是「点得到」完全取决于元素恰好在不在视口里——
        // 因为矩形一旦掉到折线以下就会走上面那个分支，而 scrollIntoView 本来就
        // **把所有可滚祖先一起滚**，容器顺带就滚开了、点击照样成功。
        // 实测过同一个按钮的两种结局：视口 657px 时矩形在视口内 → 报 clipped 拦下；
        // 前面的用例往页面里插了两个元素、矩形掉到 700px → 容器被一起滚开、点击成功。
        // 同一个操作在两种几何下结论相反，是这里最该消掉的不确定性。
        //
        // 统一成「先试着露出来，露不出来才报 clipped」。安全网仍在：坐标是滚完
        // 重新量的，下发那一刻还有 clickVerified 确认事件真落在目标身上——
        // 虚拟滚动把节点换掉的情况骗不过它。
        const c0 = clipperOf(el);
        if (c0 && c0.canScroll) {
          scrolled = scrollIn(el, "center") || scrolled;
          b = box(el);
        }
      }
    }

    const center = { x: Math.round(b.x + b.w / 2), y: Math.round(b.y + b.h / 2) };
    if (force) return { ok: true, x: center.x, y: center.y, scrolled, forced: true };

    // 1) 可见
    if (b.w < 1 || b.h < 1) {
      return { code: "hidden", msg: `尺寸为 0（${Math.round(b.w)}×${Math.round(b.h)}）`, scrolled };
    }
    const s = styleOf(el);
    if (s.display === "none") return { code: "hidden", msg: "CSS display:none", scrolled };
    if (s.visibility === "hidden" || s.visibility === "collapse") {
      return { code: "hidden", msg: `CSS visibility:${s.visibility}`, scrolled };
    }
    if (String(s.opacity) === "0") return { code: "hidden", msg: "CSS opacity:0", scrolled };

    // 2) 未禁用
    const dis = disabledOf(el);
    if (dis) return { code: "disabled", msg: dis, scrolled };
    if (s.pointerEvents === "none") return { code: "pointerEvents", msg: "CSS pointer-events:none", scrolled };

    // 3) 在视口内（取元素与视口的交集）
    const ix0 = Math.max(0, b.x);
    const iy0 = Math.max(0, b.y);
    const ix1 = Math.min(vw, b.x + b.w);
    const iy1 = Math.min(vh, b.y + b.h);
    if (ix1 - ix0 < 1 || iy1 - iy0 < 1) {
      return {
        code: "offscreen",
        msg: `滚动后仍在视口外（元素在 ${Math.round(b.x)},${Math.round(b.y)} 尺寸 ${Math.round(b.w)}×${Math.round(b.h)}，视口 ${vw}×${vh}）`,
        scrolled,
        // 「滚不进去」有好几种完全不同的成因，笼统报 offscreen 等于没说。见 clipperOf / stuckOf。
        // 注意只回描述字符串：结果要跨进程结构化克隆，DOM 元素传不过去（会变成 {}）
        ...clipNote(el),
      };
    }

    // 4) 未被遮挡：中心点优先；被挡就在可见区域里换几个点再试
    //    （长链接换行、元素中间压着个图标这类情况，只试中心点会误报）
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
    // 元素矩形明明在视口里、却一个采样点都命中不到自己，最常见的原因不是「被谁盖住」
    // 而是**被祖先容器裁掉了**（overflow:clip/hidden）——它的 getBoundingClientRect
    // 照样报一个视口内的位置，但那块像素根本没画出来。
    // 这两种情况下一步做的事完全相反（关遮罩 vs 滚容器/换入口），必须分开报。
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

  // ---------------------------------------------------------------- ref 槽位
  //
  // ref 号和元素是**永久绑定**的：同一个元素在这一页里永远是同一个号，新元素
  // 追加到末尾，元素离开 DOM 就把槽位置空（不搬动别人）。
  //
  // 老做法是每次 read_page 从 1 开始重建，那有两个后果，一个坑人一个害人：
  //   · 坑人：拿到的 ref 只在「下一次 read_page 之前」有效，用户被迫反复重读，
  //     十几次调用里大半不是为了看内容，只是为了刷新 ref。
  //   · 害人：页面顶部**插进来一个新元素**（横幅、通知、加载完才出现的按钮），
  //     后面所有编号整体位移一格 —— 旧的 ref_1 现在指向那个新元素，而 click
  //     照样返回 {"clicked": "ref_1 …"} 报告成功。实测复现过：页面上真正被点的是
  //     后插进来的那个按钮。这正是本项目最忌讳的「报成功、做错事」。
  // 绑死之后两件事一起解决：旧 ref 只要元素还在就一直能用，而且永远不会改指别人。
  //
  // 定义放在分派之前（而不是跟 snapshot 挤在一起），是因为 locate（按选择器寻址）
  // 也要往这张表里登记元素——两条路共用同一张表，同一个元素拿到的号才不会打架。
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

  // ------------------------------------------------------------------ 分派

  /**
   * 只量矩形，什么检查都不做。
   *
   * service worker 拿它做「元素停稳了没有」的采样：resolve 量完坐标之后要经好几次
   * 进程往返才真的下发点击，中间页面还在动的话坐标就过期了。
   * 为什么采样放在 SW 而不是页面里：**真实标签页里 requestAnimationFrame 会停**——
   * 窗口被遮挡/后台时实测 400ms 内 rAF 触发 0 次而 setTimeout 触发 24 次，
   * 把等待写在页面里靠 rAF 驱动，会让 click 整整挂死到 60s 超时（实测踩过）。
   * SW 自己的定时器不受页面节流影响，这条路才是可靠的。
   */
  if (op === "boxof") {
    const el = (W.__aicRefs || [])[Number(A.idx) - 1];
    if (!el) return { ok: false };
    const b = box(el);
    return { ok: true, box: [Math.round(b.x), Math.round(b.y), Math.round(b.w), Math.round(b.h)] };
  }

  /**
   * 下发前后各来一趟：记录浏览器**自己**在下发那一刻命中的是谁。
   *
   * 为什么光有下发前的检查不够：坐标是在页面里量的，回到 service worker 再经 CDP
   * 下发，中间隔着好几次进程往返。这期间页面只要动一下（平滑滚动残留的那一帧、
   * 懒加载撑开布局、迟到的遮罩），坐标就过期了，而工具照样报成功。
   * 实测真机上 15 次里 14 次如此：click 事件确实合成了，但 mousedown 的 target
   * 是页面里的垫片 <div>，不是那个按钮——「报成功、做错事」最隐蔽的一种。
   *
   * 判据取 pointerdown/mousedown 的 target：那是浏览器在真正下发的瞬间做的命中测试，
   * 比我们事先算的任何东西都硬。两个都记是因为页面在 pointerdown 里
   * preventDefault() 会把后面的 mousedown 吃掉（拖拽类库常这么写）。
   * 顺带记 click 有没有被合成——按下和抬起之间要是元素动了，Chrome 就不合成 click。
   *
   * 监听器只装一次并常驻（装了就摘、摘了再装会在页面上留下痕迹，也更容易漏），
   * 靠 armed 开关控制记不记。
   */
  if (op === "witness") {
    const KINDS = ["pointerdown", "mousedown", "click"];
    let w = W.__aicWitness;
    if (!w) {
      w = W.__aicWitness = { armed: false, onTarget: [], elsewhere: [], el: null, fn: null };
      // 全局这一路只用来「事后说清实际打在了什么上面」，不用来判定命中。
      // 它看到的 target 会被 shadow DOM 重定向成宿主元素，拿它判命中会冤枉
      // 所有 shadow 里的元素（mock 里当场就抓到了这一条）。
      const global = (e) => {
        if (!w.armed) return;
        // 没有 target 的事件说明不了「打在了谁身上」，记下来只会让判定变成瞎猜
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
      // 判定命中只认**挂在目标元素自己身上**的这一路。
      // 事件路径上只要经过它（它自己或它的后代被打中），这个监听器就会响；
      // 而且不受 shadow 重定向影响——closed shadow root 里的元素也照样认得出。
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
    // 每条返回都带上此刻量到的矩形：SW 据此判断「量完到下发之间元素动没动」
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

  /**
   * 按 CSS 选择器在本帧里找元素，登记成 ref 槽位，只把槽位号报上去。
   *
   * 为什么只做「找到是哪一个元素」这一步，不自己量坐标、更不自己下发点击：
   * click 的全部保证（滚进视口、等停稳、遮挡/禁用/裁剪检查、下发后验命中）都长在
   * ref → 坐标那条管线上。selector 要是自带一条平行路径，两条路的行为迟早分叉，
   * 而分叉出去的那一半没有任何校验兜底——那正是本项目最忌讳的「报成功、做错事」。
   * 所以这里把选择器**变成一个真 ref**，后面原样走 resolve / boxof / witness，
   * 一项检查都不少，selector 和 ref 的点击质量完全相同。
   *
   * 槽位来自 slotFor，和 read_page 用的是同一张表：同一个元素永远是同一个号，
   * 所以报上去的 ref 之后还能接着用，也不会和 read_page 给出的号打架。
   */
  // contenteditable 按**属性**收，不按 `el.isContentEditable` 收：后者会继承，
  // 编辑区里的每个子元素都是 true，按它收会把富文本编辑器里的每个 <p>、每个 <span>
  // 都列成一条，元素表的名额瞬间被一个编辑器吃光。`:not([contenteditable="false"])`
  // 排掉的是「在可编辑区里挖一块只读」的写法。裸 `contenteditable`（不写值）和
  // `plaintext-only` 都算可编辑，所以不能只匹配 ="true"。
  // 下游（cdpElementInfo 的 kind 判定、set_value 的 contenteditable 分支）本来就支持它，
  // 缺的只是上游没把它列进元素表——于是「页面上明明有个备注框，读页面读不到」
  const SEL =
    'a[href], area[href], button, input:not([type="hidden" i]), select, textarea, summary, [role], [onclick], [tabindex]:not([tabindex="-1"]), [contenteditable]:not([contenteditable="false" i])';
  // 真交互控件选择器（不含纯 [role] 与裸 [tabindex]）：既用来放行 <a href role="listitem"> /
  // <div onclick>，也用来识别包裹着子交互控件的焦点阱/弹窗外框容器
  const TRUE_INTERACTIVE_SEL =
    'a[href], area[href], button, input:not([type="hidden" i]), select, textarea, summary, [onclick], [contenteditable]:not([contenteditable="false" i])';
  const CURSOR_WRAPPER_TAGS = new Set([
    "HTML", "BODY", "MAIN", "SECTION", "ARTICLE", "NAV", "ASIDE", "HEADER", "FOOTER",
    "UL", "OL", "TABLE", "TBODY", "THEAD", "TFOOT", "TR", "FORM", "FIELDSET",
  ]);
  // 明确的**非交互**角色：纯语义/结构/装饰。它们靠 [role] 混进候选，占着元素表的名额，
  // 真正能点的东西被挤到 maxElements 之外——列表页、卡片流上一挤就是几十个。
  // 只列没有任何交互语义的那些；拿不准的（menuitem、tab、option、treeitem…）一律不列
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
      // [role] 什么角色都收，但纯语义角色（列表、分区、图片、generic…）默认不占元素表名额。
      // 真交互控件（<a href role="listitem">、<div onclick> 等）无条件放行；
      // 裸 tabindex="0" 的 generic 元素仅放行非滚动且不含子交互控件的叶节点自定义小部件，
      // 剔除 FocusTrap / ScrollArea / 表格滚动外框等容器，防止刷屏挤占 maxElements。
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
    // 光 DOM 里一个都没有，才去穿 shadow：querySelectorAll 穿不透 shadow 边界，
    // 而 read_page 是看得见影子里的元素的——两边的可达范围不该差一截，
    // 否则「read_page 列得出来、selector 却说没有」会像个 bug。
    // 只在没命中时才花这趟遍历的钱（重页面上几十毫秒）。
    if (!all.length) {
      const bud = { n: 0, max: 30000, stop: false };
      queryShadowRoots(document, sel, all, bud);
    }
    if (!all.length) return { notFound: true, url: location.href, count: 0, hasFrames: hasAnyFrames() };
    // 匹配到多个时取**第一个可见的**，而不是文档序第一个。
    // 真实站点上「同一个选择器在折叠面板/移动端副本里还有一份隐藏的」极常见，
    // 取第一个就会点到那份隐藏的上面，然后报 hidden——看起来像选择器写错了。
    // 一个可见的都没有就退回第一个，让后面的可操作性检查去说清「为什么不可见」，
    // 那句话比在这里含糊地说「没找到」有用得多。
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

  // 只收「本帧收到了哪些身份 token」。跨源帧的坐标要靠父帧那条链拼，
  // 而 postMessage 是下一个任务才送达，所以必须有这么一趟单独的、极便宜的回收。
  if (op === "collect") {
    listenProbe();
    return { got: (W.__aicGot || []).slice(), url: location.href };
  }

  // 把本帧里某个 iframe 元素滚进视口。跨源子帧自己够不着承载自己的那个 iframe，
  // 只能请父帧代劳——按 token 找，不按 URL 找（URL 会认错人）
  if (op === "scrollframe") {
    const el = (W.__aicKidEls || {})[String(A.tok)];
    if (!el) return { ok: false };
    scrollIn(el, "nearest");
    scrollAncestorFrames();
    return { ok: true, ...measureFrameEl(el) };
  }

  // 给目标元素临时打一个记号，让 SW 能用 CDP 的穿帧命中测试确认「打到的就是它」。
  // 跨源帧里的元素只有这一条路能查外层遮罩：帧内的 elementFromPoint 看不见外层，
  // 父帧文档又拿不到。用完立刻擦掉。
  if (op === "markhit") {
    // tok 给的是「本帧里那个 iframe 元素」，idx 给的是「本帧里那个 ref 元素」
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

  // ref_N（read_page 的槽位号）→ CDP 句柄的桥：给槽位元素打一个随机名的临时属性，
  // SW 侧再用 DOM.performSearch 按这个属性把它换成 backendNodeId（见 handleFromRef）。
  // 和上面的 markhit 是同一套做法，用途相反：那个是给命中测试留记号，
  // 这个是把「页面里的槽位」翻译成「CDP 的节点」。clear:true 是收尾摘记号那一趟。
  if (op === "stampref") {
    const el = (W.__aicRefs || [])[Number(A.idx) - 1];
    if (!el) return { ok: false };
    try {
      // 已经离开 DOM 的元素打了记号也搜不到，当场说不行，别让 SW 白搜一趟再报一个更糊的错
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

  /**
   * DOM 沉降的「观察」这一半：挂一个 MutationObserver 只记两件事——
   * 变过多少次、最后一次是什么时候。判定「连续安静够久了没有」在 SW 侧做，
   * 这里每被问一次就报一次「已经安静了多少毫秒」。read_page 的 settleMs 走这条路。
   *
   * 为什么观察在页面、计时在 SW（两半都放一边都不行）：
   *   · 观察只能在页面。SW 够不着 DOM 的变更通知，退而求其次只能反复取快照做比对，
   *     而「结构一样但整块换过一轮」这种变动比对不出来——那正是客户端渲染的常态。
   *   · 计时只能在 SW。后台标签页的 setTimeout 会被 Chrome 节流（隐藏满 5 分钟起
   *     intensive throttling 把定时器对齐到**每分钟**一次），把「连续安静 500ms」
   *     写成页面里的 setTimeout(500)，在这种标签页上要睡到下一个整分钟才醒；
   *     更糟的是总预算也是个定时器，跟着一起失灵，「最多等 3 秒」当场变成空话。
   *     agent 开的标签页大半时间就是后台标签页，这不是边角情况。
   *     SW 自己的定时器不受页面节流影响——和 resolveRef 那段「采样放 SW」同一个道理。
   *   MutationObserver 的回调是微任务，不受定时器节流影响，所以「记录」放在页面里是稳的。
   *
   * 观察范围一律是整个 document，即使调用方给了 container：container 说的是
   * 「读哪一棵子树」，而页面正在异步渲染时那棵子树本身可能还没出现、或正被整棵换掉，
   * 把观察钉在容器元素上，容器一被替换观察就落空了（还看不出来）。代价是容器外的
   * 变动也算数，由 SW 侧的总预算兜住。
   *
   * 谁来拆：read_page 由紧随其后的 snapshot 顺手拆（省一次往返，见下面 wantElements 那段）。
   * find({settleMs}) 后面没有快照，SW 也可能中途被回收——那两种都靠页面侧的自拆
   * （安静页面用定时器，一直在变的页面用回调里那道 30s 判定）。
   */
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
    // 自拆定时器：MV3 的 SW 随时被回收，而 find({settleMs}) 这条路后面**没有快照**
    // 来收摊（read_page 靠紧随其后的 snapshot 拆）。安静的页面上观察器回调一次都不跑，
    // 光靠回调里那道 30s 判定等于永远不拆——每次 find 都在每一帧上多挂一个观察器，
    // 而且它一直持有整份 document（2026-09-02 加）。
    // 用页面自己的定时器：这是纯清理，被后台节流推迟几十秒也无所谓；真正的计时
    // 仍然在 SW 侧（页面定时器不可信那条理由针对的是判定，不是收摊）。
    const armSelfDestruct = (st) => {
      try {
        if (st.timer) clearTimeout(st.timer);
        st.timer = setTimeout(() => {
          if (W.__aicSettle !== st) return; // 已经被别人收走了
          try {
            st.obs.disconnect();
          } catch (e) {}
          W.__aicSettle = null;
        }, 30000);
      } catch (e) {}
    };
    // 我们自己画的操作光标/光晕（覆盖层自愈、租约淡出、每次动作的箭头移动）不算
    // 页面变动：不排除的话，renewOverlay 每续一次租都把沉降推后一整个 settleMs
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
    // 第一趟只负责装上观察器，一律回 quietMs:0：装上之前页面变没变过我们无从得知，
    // 不能替它宣称「已经安静了一会儿」——那正好是最该被识破的那种旧 DOM
    let obs = null;
    try {
      obs = new MutationObserver((recs) => {
        const st = W.__aicSettle;
        if (!st) return;
        if (recs && recs.length && recs.every(isOursMutation)) return;
        st.n++;
        st.at = Date.now();
        // 自拆保险：MV3 的 service worker 随时会被回收，回收了就没人来收摊，
        // 观察器会一直挂在用户的页面上。超过 30s 没人来问就自己拆掉。
        // 判定写在回调里而不是另起一个定时器：不变动的页面上它一次都不跑（零开销），
        // 而真在疯狂变动的页面上它每次都跑——需要收摊的正是后者。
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
        // characterData 也要看：read_page 交出去的正文和可访问名都是由文本节点决定的，
        // 「只有文字变了」（倒计时、金额、状态字、流式输出的回答）在另外三项里一个都
        // 看不见，不观察它就会在文字还在刷的时候宣称「稳了」，交出一份旧正文
        characterData: true,
      });
    } catch (e) {
      // 装不上（内核太老、页面把 MutationObserver 改写过）就如实说没等成，
      // 绝不假装等过——SW 侧会把这一帧一直算作「没安静」
      return { ok: false, why: String((e && e.message) || e).slice(0, 120), isTop: !W.top || W === W.top, url: location.href };
    }
    W.__aicSettle = { obs, n: 0, at: now, polledAt: now, timer: null };
    armSelfDestruct(W.__aicSettle);
    return { ok: true, quietMs: 0, mutations: 0, isTop: !W.top || W === W.top, url: location.href };
  }

  // ---- snapshot / frames：都要几何信息，只有 snapshot 额外收集元素与正文 ----

  const budget = { n: 0, max: 30000, stop: false };
  const cursorBudget = { n: 0 };
  const items = [];
  // 本帧里够格的元素总数（不看上限）。超上限之后只加这个数、不再取名字和坐标——
  // 光给一个 elementsTruncated 布尔，调用方根本判断不出该把 maxElements 调到多大
  let total = 0;
  const wantElements = op === "snapshot";
  // 同 maxText，按「有没有传」判断：0 的本意是「只要正文，别给元素表」，
  // 用 `|| 200` 会把它吃成默认值。0 时照常走一遍 walk（只累加 total，不 slotFor、
  // 不量坐标、不算可访问名——花钱的是那几步），好让返回值里仍有 elementsTotal
  const wantMaxEl = Number(A.maxElements);
  const maxEl = Number.isFinite(wantMaxEl) ? Math.max(0, wantMaxEl) : 200; // 兜底值与 DEFAULT_MAX_ELEMENTS 对齐

  // ------------------------------------------------------------------ 子树限定
  //
  // container 给了就只收这棵子树里的元素和正文。存在的理由：浮层/对话框打开之后，
  // 底下那一整页元素**还挂在 DOM 里**——实测海德堡大学选课页打开筛选浮层：全页 593 个
  // 可交互元素，浮层里的「Apply filters」排在文档序第 548 位，默认上限 200 根本够不着，
  // 于是浮层里的按钮一个 ref 都拿不到，也就一个都点不了。
  //
  // 匹配不到就如实报上去（containerMatched:false），**绝不静默回落到整页**：那样调用方
  // 会以为自己读的是子树、实际读的是全页，是最坏的一种失败方式。
  // 多帧：选择器通常只命中其中一帧，别的帧报 false 是正常的，由 SW 侧汇总后再判断。
  const containerSel =
    wantElements && typeof A.container === "string" && A.container.trim() ? A.container.trim() : "";
  let containerEl = null;
  let containerInvalid = false;
  if (containerSel) {
    try {
      containerEl = document.querySelector(containerSel) || null;
    } catch {
      containerInvalid = true; // 选择器语法就是错的，跟「这一帧里没有」是两回事
    }
  }

  // ref 槽位表在上面（分派之前）就建好了，snapshot 这一趟只额外做一次清理：
  if (wantElements) {
    // 顺手把沉降观察器拆了。快照是每次 settle 等待之后必然紧跟的一步，在这里拆
    // 比专门再注入一趟「stop」省一次往返，而且 read_page 中途抛错也不会漏拆。
    // 两个会话盯同一个标签页时，这一趟可能拆掉另一个会话正在用的观察器——后果只是
    // 那边下一次轮询发现观察器没了、重装、重新从 0 开始等（最多多等一轮），不会误报稳定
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
    // 已经离开 DOM 的槽位置空：既释放引用（不然长页面反复重绘会一直攒着死节点），
    // 又保证幸存槽位的编号纹丝不动
    for (let i = 0; i < slots.length; i++) {
      const e = slots[i];
      if (!e) continue;
      let gone = false;
      try {
        gone = e.isConnected === false;
      } catch {}
      if (gone) slots[i] = null;
    }
    // 极端情况（无限滚动列表刷了几万个节点）下整体重置，宁可让旧 ref 明确报失效，
    // 也不要让槽位数组无限涨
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
    // 超上限之后到此为止：不 slotFor（不能给根本不返回的元素占 ref 号）、
    // 不量坐标、不算可访问名——那几步才是花钱的地方，光计数几乎不花钱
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
        // 快照层就把凭据挡住，而不是等它流到 trace 再打码：read_page 的返回值会进
        // 模型上下文、进对话记录，那两处都不该出现密码/卡号/验证码的原文。
        // 只按 type=password 挡是不够的——银行卡号、CVV、短信验证码用的都是普通
        // text 输入框，autocomplete 才是它们唯一的共同标记。
        if (isSecretField(el)) item.valueRedacted = `已填写（${el.value.length} 字符，值已隐去）`;
        else item.value = el.value.slice(0, 80);
      } else {
        // contenteditable 没有 value，内容只在 textContent 里。不取的话元素表上
        // 所有可编辑区永远显示成空的，调用方看不出填没填、填的对不对。
        // 打码判据沿用 isSecretField：正文那一趟（raw 里的 [contenteditable] 循环）
        // 已经把「被 autocomplete 标成凭据的可编辑区」挡住了，元素表不能开个后门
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
      // <select> 附带紧凑选项摘要：跳过凭据字段（如 autocomplete="cc-exp-month"），单控件上限 20 项、
      // 整页总预算 120 项，防止几十个长下拉把快照撑爆；超限时显式标 optionsTotal / optionsTruncated。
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

  // 子树那一趟先跑：遍历预算（30000 个节点）万一见底，宁可丢掉几个 iframe 的坐标，
  // 也不能丢掉调用方点名要的那棵子树
  if (containerEl) {
    // TreeWalker 不会返回 root 自己，而容器本身很可能就是可交互元素（<dialog>、
    // 带 role 的浮层壳子），这里补一次；它的 shadow root 同理，不补就整棵读不到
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
        // 帧身份握手要靠这一趟走遍全文档把 iframe 都找出来，所以 container 模式下
        // 它照跑（不然子树外的 iframe 拿不到 token，坐标就算不出来了），只是不收元素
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
    // 给自己的每个子帧发身份 token，并报出它们各自在本帧视口里的位置
    childFrames: A.nonce ? probeChildFrames(String(A.nonce), frameEls) : [],
    // 本帧此前收到过的 token（上一趟握手留下的，SW 会再补一趟 collect）
    got: (W.__aicGot || []).slice(),
  };
  if (!wantElements) return base;

  // maxText 必须按「有没有传」判断，不能用 `Number(x) || 20000`：
  // 传 0 的本意是「只要元素表，别给正文」，而 0 是 falsy，会被当成没传回落到 20000——
  // 「轻量刷新」这条路于是根本不存在（用户一直以为有，实测下来是没有的）。
  const wantText = Number(A.maxText);
  const maxText = Math.max(0, Number.isFinite(wantText) ? wantText : 20000);
  // 正文的续读起点。没有它的话，正文一旦被截断，后面那截就**永远拿不回来**了——
  // 元素表有 maxElements/container 两条退路，eval 有 offset/length，唯独正文是死路：
  // 调用方只能改用 browser_eval 重取一遍 innerText，而返回值里没有任何东西提示这条路。
  // 这是本工具最后一处「静默丢失且无逃生舱」，补上它是为了让截断一律可恢复。
  //
  // textOffset 只对**顶层帧**有意义。SW 把同一个偏移量下发给每一帧，iframe 要是也按它
  // 切一刀，它开头那 offset 个字符就任何一趟都拿不到：第一趟被 SW 的总额度挤掉，
  // 第二趟被这一刀切掉。iframe 段一律从头给，装不装得下由 SW 那边决定。
  const wantTextOff = isTopFrame ? Number(A.textOffset) : 0;
  const rawTextOff = Number.isFinite(wantTextOff) ? Math.trunc(wantTextOff) : 0;
  // container 给了就连正文也只取这棵子树的：读浮层却灌一整页背景文字，
  // 既费上下文又容易让人误以为看到的是浮层内容
  const textRoot = containerSel ? containerEl : document.body;
  let raw = "";
  try {
    raw = String((textRoot && textRoot.innerText) || "").replace(/\n{3,}/g, "\n\n").trim();
    // 正文是整棵树的 innerText，可编辑区里的内容一并端出来。绝大多数时候那正是
    // 要读的东西（富文本编辑器、评论框），但被 autocomplete 标成凭据的 contenteditable
    // 不是——「把恢复口令粘到这里」那类控件就长这样。
    //
    // 元素表那一趟够不着它：contenteditable 没有 `value`，走不到 valueRedacted 那条
    // 分支（实测 read_page 的 elements 里根本不列它）。于是同一页上密码框被挡住了、
    // 可编辑口令框却原样进了模型上下文和对话记录——实测复现过。
    // 只动被标成凭据的那几个，普通可编辑区一个字都不改（打码正常内容比不打码更难用）。
    for (const ce of document.querySelectorAll("[contenteditable]")) {
      if (!isSecretField(ce)) continue;
      // 和 raw 走**同一套**归一化（同一个来源还不够）：raw 上面做过
      // replace(/\n{3,}/g,"\n\n")，这里不做的话，连着 3 个以上换行的口令框
      // 字符串完全对不上，split/join 一个字都换不掉，凭据原样进模型上下文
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
    // 遍历预算见底了：total 只是个下限，SW 侧措辞要相应改成「至少」，不能张口就报一个准数
    ...(budget.stop ? { scanIncomplete: true } : {}),
    ...(containerSel ? { containerMatched: !!containerEl } : {}),
    ...(containerInvalid ? { containerInvalid: true } : {}),
    text: raw.slice(textOffset, textOffset + maxText),
    // 正文总字符数。和 elementsTotal 同一个道理：光给一个 truncated 布尔，
    // 调用方判断不出还剩多少、要续读几趟
    textTotal: raw.length,
    ...(textOffset || rawTextOff < 0 ? { textOffset } : {}),
    textTruncated: raw.length > textOffset + maxText,
  };
}


// ---------------------------------------------------------------- 文件上传
//
// 走 CDP 的 DOM.setFileInputFiles。它只吃**文件路径**，由浏览器进程自己读盘，
// 文件内容不经过 native messaging——所以「host→扩展单条 1MB」的限制与上传无关，
// 传 1GB 的文件也不需要分片。（实测确认，见 README「已知限制」）
//
// 但它有三个静默做错事的坑，全部实测复现过，必须在这一层拦住：
//   ① 路径不存在时它照样返回成功，input.files 里会出现一个 size=0 的幽灵文件
//   ② 单选 input 给多个文件时它只留第一个，不报错
//   ③ 文件所在目录浏览器进程无权读时（macOS TCC），size 可能对不上真实大小
// 所以：路径存在性在 MCP server（Node 侧）先查，设置完还要把 input.files 读回来
// 跟本机的名字/大小逐个对，对不上就报错——绝不只报「成功」。

/**
 * 在**当前帧**里定位上传目标，校验它确实是 <input type=file>，然后打一个随机属性做标记。
 *
 * 为什么要打标记而不是像点击那样取坐标：真实站点的文件输入框十有八九是
 * display:none 的（外面套一个好看的按钮），按坐标根本定位不到，
 * 而 setFileInputFiles 对隐藏元素照样有效（实测）。
 *
 * 标记留给 CDP 侧用 Runtime.evaluate 把元素捞成 objectId——注入脚本跑在
 * ISOLATED world，拿不到 CDP 的 objectId，两边只能靠 DOM 属性对接。
 * 属性挂在共享的 DOM 上，所以隔离世界打的标记主世界/别的会话都看得见，
 * 「跨帧上传」正是靠这一点串起来的。
 *
 * token 传 null = **只探测不改页面**：selector 没指定帧时要先问一圈
 * 「哪个帧里有这个元素」，那一圈不能在别人的帧上留下属性和监听器。
 */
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
    // 普通 querySelector 穿不进 shadow root，而 web component 做的上传控件正是
    // 把 <input type=file> 藏在里面。没命中就逐层 shadow root 再找一遍。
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
      // 「本帧里没有」不等于「页面上没有」——外层会再去别的帧里找一圈，
      // 最终那句面向模型的建议由外层拼（它才知道一共找过几个帧）。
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
    // 报错时顺便把页面上真正的文件输入框列出来——模型的下一步全靠这行字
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

  // 探测轮：只回答「这一帧里有没有」，不碰页面
  if (probeOnly) return { ...frameInfo, ok: true, probe: true, how, multiple: !!el.multiple, id: el.id || "", name: el.name || "" };

  el.setAttribute(token, "");
  // 装一个一次性监听器，好在回读时**如实**报告页面到底有没有收到 change。
  // 不装的话只能假设「Chrome 应该会触发」——这个项目吃过太多次「假设成立」的亏。
  // 注意用 window 而不是裸 globalThis：注入脚本每次执行都是新作用域，
  // 只有 window 上的东西能跨两次注入活下来（__aicRefs 也是这么存的）。
  const fired = (window.__aicUploadFired = window.__aicUploadFired || {});
  fired[token] = { change: false, input: false };
  const onChange = () => {
    fired[token].change = true;
    // 顺手把**这一刻**的 input.files 抓下来。原因是「事后回读」这个设计有个真实的
    // 盲区：文件确实进去了、change 也确实到了页面，但页面（Ant Design 的 ant-upload
    // 是典型）常在自己的 change 处理里把整个 input 节点换掉——旧节点脱离文档，新节点
    // 上没有任何我们的标记。等 readFileInputInPage 跑起来时，两条定位路（regs[token].el
    // 和按 [token] 遍历 DOM）都会落空，于是把一次**成功的上传**报成「目标消失了」。
    // 2026-10-12 闲鱼发帖页实测：t=7832 打标记 → t=7840 change 带文件触发 →
    // t=7847 旧 input 被删、新 input 建出，4/4 复现误报，而缩略图早已在页面上。
    // 证据只在这一刻存在于这个节点上，所以只能在这里抓；抓了不改变任何判定逻辑，
    // 只是让回读在「节点没了」时有一条如实的退路（见 readFileInputInPage）。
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

/** 回读 input.files 做验证，顺手把标记属性和监听器清干净（不能在用户页面上留痕） */
function readFileInputInPage(token) {
  const firedAll = window.__aicUploadFired || {};
  const fired = firedAll[token] || { change: false, input: false };
  const nativeChange = !!fired.change;
  const nativeInput = !!fired.input;
  const regs = window.__aicUploadRegs || {};
  const reg = regs[token];
  let el = reg && reg.el;
  if (!el || !el.isConnected) {
    // 兜底：页面可能重新渲染过，按标记再找一遍（含 shadow root）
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
    // 节点找不到了。两种成因必须分开，否则会把成功的上传报成失败：
    //   ① 页面在 change 之后把 input 换掉了（Ant Design / React 换节点是常态）。
    //      文件进去了、change 到了页面、页面也处理了——只有「事后回读」踩空。
    //      这种情况 onChange 里抓的 filesAtChange 有值，据实回报即可。
    //   ② 页面压根没让文件落地（导航走了、节点被清掉、标记没打上）。
    //      这时 filesAtChange 也是空的，仍然照原样报错。
    // 判据是「change 有没有带着文件触发过」，不是「节点还在不在」——后者是页面
    // 自己的渲染细节，跟上传成没成没有因果关系。
    const caught = fired.filesAtChange;
    if (caught) {
      // 早退也必须清理：注册表和 fired 记录都挂在 window 上，留着就是跨调用累积的
      // 垃圾（这个分支以前是漏的）。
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
        // 如实标注：这次是「change 时刻抓拍」验的，不是回读当前节点验的。
        // 调用方据此知道校验依据换了，而不是被蒙在鼓里。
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

  // Chrome 自己会在 setFileInputFiles 之后派发 change（实测），这里只是兜底：
  // 万一哪天不派发了，页面的 onchange 收不到就等于「文件放进去了但页面不知道」，
  // 那是最难查的一类故障。补发的是不可信事件，所以要如实报告补发过。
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


/** 在页面里摘掉临时属性。穿 shadow root——上传控件常把 input 藏在影子里 */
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
