// ref/CDP 节点解析、跨帧几何偏移合成、输入聚焦、点击命中校验与截图准备

import { cdp, cdpSession, cursorTo, holdOopifSessions, inAllFrames, inFrame, nodeSendTarget, oopifSessions, releaseOopifSessions } from "./cdp-core.js";
import { boxOfRefInPage, pageAgent, removeStampInPage, stampRefInPage, witnessRefInPage } from "./injected-page.js";
import { HIT_BINDING, SECRET_AC_RE_SRC, focusEmulated, hitReports, lastNav, nap, sessions } from "./state.js";

let overlayBarsCache = null;

// ---------------------------------------------------------- ref 寻址与换算

/**
 * ref 格式：主框架 `ref_3`；iframe 内 `ref_3@f7`（7 是 Chrome 的 frameId）。
 *
 * 把帧写进 ref 本身，而不是在 service worker 里维护一张映射表——
 * MV3 的 SW 随时会被回收，映射表活不过一次回收，而 ref 是模型攥在手里的东西。
 */
function parseRef(ref) {
  const m = /^ref_(\d+)(?:@f(\d+))?$/.exec(String(ref || "").trim());
  if (!m) return null;
  return { idx: Number(m[1]), frameId: m[2] ? Number(m[2]) : 0 };
}

/**
 * CDP 句柄形态：`ref_b<backendNodeId>`，或 `ref_b<backendNodeId>@t<targetId>`（OOPIF 里的）。
 *
 * backendNodeId 与节点同生命周期，比 ref_N 还稳。但它**只在一条 CDP 会话的节点空间里
 * 有意义**：OOPIF 是独立进程、独立节点空间，同一个数字在标签页会话里指的是另一个元素。
 * 实测（Chrome 150，见 scanDialogs 那一节的实测表）：OOPIF 里 `#btn` 的 backendNodeId
 * 是 10，把这个 10 拿到标签页会话上 `DOM.describeNode`，**不报错**，返回的是页面上的
 * `<h1>`——静默操作错对象，正是这个项目最不能出的那类问题。
 *
 * 所以 OOPIF 里的节点必须把会话一起写进句柄。写的是 targetId 而不是 sessionId：
 * sessionId 每次 auto-attach 都换一个，而 targetId 在这一帧的整个生命周期里不变
 * （实测 targetId 就等于它的 frameId），跟「ref 里写死 frameId 而不在 SW 里维护
 * 映射表」是同一条理由——MV3 的 SW 随时被回收，表活不过一次回收。
 */
function parseNodeRef(ref) {
  // targetId 只做形态校验（十六进制），长度不设下限：真实 Chrome 给的是 32 位十六进制，
  // 但「这个 id 是不是真有那么一帧」不靠正则把关——靠 oopifSessionFor 去比对已 attach
  // 的会话，对不上就**报错**。正则收得再紧也换不来安全，只会让别处（测试桩、以后
  // 换了编号形式的 Chrome）无端对不上
  const m = /^ref_b(\d+)(?:@t([0-9A-Fa-f]{1,64}))?$/.exec(String(ref || "").trim());
  if (!m) return null;
  return { backendNodeId: Number(m[1]), targetId: m[2] ? m[2].toUpperCase() : null };
}

/** 组装 CDP 句柄。targetId 只有 OOPIF 里的节点才有 */
function nodeRefOf(backendNodeId, targetId = null) {
  return `ref_b${backendNodeId}${targetId ? `@t${targetId}` : ""}`;
}

/**
 * 「页面上唯一带这个属性的元素」→ backendNodeId。sessionId 为 null 表示标签页会话。
 *
 * 用 performSearch 而不是 DOM.querySelector：它一趟穿同进程帧和 shadow DOM
 * （find 那条路就是靠它才追得上整棵树），querySelector 只从给定根往下找、穿不进影子。
 *
 * resultCount 不是恰好 1 就**报错，绝不挑一个用**：记号是本次调用现生成的随机属性，
 * 命中 2 个说明我们对这一页的认知错了，猜一个就是本项目最忌讳的「静默操作错对象」。
 */
async function searchOneNode(tabId, sessionId, selector, shown) {
  const send = (m, prm) => (sessionId ? cdpSession(tabId, sessionId, m, prm) : cdp(tabId, m, prm));
  await send("DOM.enable", {}).catch(() => {});
  // 每条会话的前端节点表要先有根节点，performSearch 才有得搜（同 cdpPrimeDom：depth:0，
  // 整棵树一个字节都不用序列化过来）
  await send("DOM.getDocument", { depth: 0 }).catch(() => {});
  let res = null;
  try {
    res = await send("DOM.performSearch", { query: selector, includeUserAgentShadowDOM: false });
  } catch {
    return null; // 这条会话搜不了（帧刚被移除之类）——换下一条，不是致命错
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

/**
 * 任意 ref → CDP 句柄。两种形状都收：
 *   · `ref_b123` / `ref_b123@tABCD…`（browser_find、activeDialog 给的）—— 直接解析
 *   · `ref_3` / `ref_3@f7`（browser_read_page 给的）—— 在页面里给槽位元素打一个随机名
 *     临时属性，再用 CDP 按属性搜回 backendNodeId
 *
 * 为什么要这条桥：按句柄写的工具（browser_set）只认 ref_b，就逼着调用方每填一个控件
 * 先跑一次 browser_find 重新定位——实测填一张 8 字段的表单要多 6 次 find。桥放在入口，
 * 下游的分派（nodeSendTarget / cdpElementInfo / 各控件分支）一行都不用改。
 *
 * 属性名带随机后缀：页面上可能已经有别的东西在用固定属性名，撞了就会选错元素。
 * upload_file 里的 `stamped` 是**反方向**的同一条桥（ref_b → selector），两边对称。
 *
 * 返回 { handle, unstamp, held }：
 *   · `unstamp` 收尾时必须调用——页面上不能留我们的记号（「force 路见证记号永留」
 *     就是这么坏的：记号留在 DOM 上，页面自己的属性选择器行为跟着变）。它自己吞错：
 *     摘不掉是收尾问题，不该盖住调用本身的结果。ref_b 那条路没记号，为 null。
 *   · `held` 为真表示这趟已经替调用方握住了 OOPIF 子会话（句柄指的就是那些会话里的
 *     节点，中途放手它当场失效），调用方收尾时 releaseOopifSessions 一次。
 */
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
  // 口径同 resolveRef 的「ref 失效」：号没发过、元素被回收、或它已经离开 DOM，
  // 出路都是重读一次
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

    // 标签页会话搜不到 = 元素在 OOPIF 里：跨进程帧有自己的进程和节点空间，
    // performSearch 穿不进去（穿的只有同进程帧和 shadow DOM）。逐条子会话搜，
    // 找到的那条的 targetId **必须**写进句柄——不写的话这个 backendNodeId 拿到
    // 标签页会话上解释不报错，只是指到另一个元素（见 parseNodeRef 的实测记录）。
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
    // 失败路上同样要摘记号、还回会话：这两件事漏一件都是留给下一次调用的坑
    await unstamp();
    if (held) await releaseOopifSessions(tabId);
    throw e;
  }
}

// ================================================================ CDP 寻址
//
// 这一整段是「能交给浏览器算的，就别注入 JS 自己算」。实测（本仓库 /frames-hard，
// 12 个同进程文档 + 20 个 shadow root）：
//
//   DOM.getDocument{depth:-1,pierce:true}   24ms   一次拿到全部同进程帧 + 全部 shadow root
//   DOM.performSearch                      4~36ms 文本/选择器/XPath 搜全页，穿帧穿 shadow，**没有元素数上限**
//   DOM.getContentQuads                    2ms    直接给**顶层视口坐标**，旋转/缩放的帧也对
//   DOM.getNodeForLocation                 2~4ms  原生穿帧命中测试，还能说出遮挡者是谁
//   DOM.scrollIntoViewIfNeeded             2ms    不触发平滑滚动，不用等它停
//
// 对照现行注入式：find 要先 read_page 扫到 maxScan（默认 3000）个元素、逐个算可访问名
// 和坐标，再在 SW 里打分；click 要注入两趟（resolve + boxof）中间夹 40ms 让动画露头。
// 前者的成本随页面大小涨，后者是固定的 ~85ms 起步——而且两者都得自己处理跨帧坐标换算。
//
// **一个硬边界：pierce 到不了 OOPIF**（跨进程 iframe，独立 CDP target）。实测
// /frames-hard 上 15 个 iframe 元素只 pierce 到 11 个子文档，差的 4 个正是 OOPIF。
// 所以注入式那条路**不删**：它是 OOPIF 的唯一通道，也是 read_page 批量快照的更优解
// （一次注入拿 200 个元素，比 200×3 次 CDP 往返便宜得多）。两条路各管各的强项。

/**
 * performSearch 返回的 nodeId 要先有前端节点表才解析得了；这一趟顺带把 DOM 域打开。
 *
 * **深度是 0，不是 -1。** 这一条实测过（2026-08-05，Chrome 150，本仓库 fixture，
 * 每轮开一张全新标签页免得沾上一轮已填好的节点表）：
 *
 *   /heavy（4501 个元素）         prime 耗时 / 字节        performSearch 之后 getSearchResults
 *   ────────────────────────────────────────────────────────────────────────────
 *   完全不 prime                      0ms /     0B        nodeIds = [0,0,0] ← 解析不出来
 *   depth:0                          47ms /   284B        [1517,1527,1537] ✓
 *   depth:1                           8ms /   626B        [1517,1527,1537] ✓
 *   depth:-1,pierce（从前用的）      1402ms / 3954823B     [19,32,45] ✓
 *
 * 所以「performSearch 之前必须先 getDocument」是**成立**的（不 prime 那一行就是证据，
 * resultCount 照样是 2251，但 nodeId 全是 0），而**深度从来不必要**：
 * getSearchResults 返回 nodeId 时自己就会把节点路径推到前端，只要 document 根存在即可。
 *
 * 收益是重页面上每次 browser_find 省掉一整棵树的序列化 + 跨进程传输：
 * 30× 耗时、13900× 字节。轻页面（/frames-hard）上 14ms → 5ms，也不亏。
 *
 * pierce 一并去掉：depth:0 只返回根节点，没有可穿的下层，留着是句空话。
 * 穿 shadow / 穿同进程帧的能力在 performSearch 自己身上，不在这一趟里。
 */
async function cdpPrimeDom(tabId) {
  await cdp(tabId, "DOM.enable").catch(() => {});
  return await cdp(tabId, "DOM.getDocument", { depth: 0 });
}

/**
 * 文本节点 → 承载它的元素。
 *
 * performSearch 按文字命中时给的是 #text 节点，而 #text 是点不了的：它自己有 quads
 * （文字的矩形），所以「拿得到坐标」骗得过所有几何检查，一直到真的下发那一下才发现
 * 打空。必须在交出 ref 之前就换成元素，换不上就整条丢掉。
 * describeNode 的 parentId 不一定带得回来，所以直接问页面要 parentElement。
 */
async function cdpParentElement(tabId, backendNodeId) {
  try {
    const o = await cdp(tabId, "DOM.resolveNode", { backendNodeId });
    const r = await cdp(tabId, "Runtime.callFunctionOn", {
      objectId: o.object.objectId,
      functionDeclaration: "function(){return this.nodeType===1?this:this.parentElement}",
    });
    if (!r?.result?.objectId) return null;
    // describeNode 直接吃 objectId —— 中间那趟 DOM.requestNode（把远程对象换成 nodeId）
    // 是白花的一次往返。find 每命中一个文本节点就走一遍这条路，省下来的是实打实的
    return (await cdp(tabId, "DOM.describeNode", { objectId: r.result.objectId })).node || null;
  } catch {
    return null;
  }
}

/**
 * 截图前把页面按住，截完还原。
 *
 * 不做这件事，同一个页面连截两张都不一样：动画停在不同的中间帧、字体还没换完、
 * 文本光标一闪一闪。对「让模型看一眼版式对不对」来说这些全是噪音，还会让
 * 「截图前后对比」这类用法彻底不可靠。Playwright 专门有一段 _preparePageForScreenshot
 * 干同样的事，那是它的截图看着干净的原因，不是它用了什么别的截图 API。
 *
 * 四件事：动画/过渡/滚动行为停死、caret 透明、藏掉 overlay 滚动条、等
 * document.fonts.ready（最多等 500ms——字体没加载完也得把图交出去，等不到不是不给图的理由）。
 *
 * 外加一件与 stabilize 无关、**每次截图都要做**的事：把我们自己画的操作光标藏起来。
 * 那只箭头是给人看的，不是页面的一部分；留在图里模型会把它当成页面元素。
 * 所以这个函数现在无论 stabilize 真假都会被调用，只是假的时候只做藏光标那一半——
 * 合在同一次 Runtime.evaluate 里，默认路径一次往返都没多花。
 *
 * ---- caret 那条为什么是 `:focus` 而不是 `*` ----
 *
 * Playwright 用的是 `*{caret-color:transparent}`，我们照抄过，然后发现它自己就是
 * 一个「连截两张不一样」的来源：**给一个元素设上 caret-color 再撤掉，Chrome 的
 * 栅格化结果就永久挪了一点点，回不去**（挪的那一下发生在撤掉时，不是设上时）。
 * 不信可以量：测试站 /forms 刚加载完、谁也没碰过，注入 `*{caret-color:transparent}`
 * 再撤掉，整页 PNG 从 73902 字节变成 73966，之后再怎么注入-撤销都稳定在 73966；
 * 换成 outline-color / text-decoration-color / opacity 做同样的注入-撤销，
 * 字节数一动不动。差的是圆角控件边缘那几个抗锯齿像素
 * （量出来 112 个像素、每通道最多差 4/255）。
 *
 * 后果正好落在第一张图上：第 1 张截的还是页面原始的那份栅格，撤样式表时页面被挪一次，
 * 第 2 张之后截的全是挪过之后的那份——于是「连截两张」永远差那么几十字节。
 *
 * 收窄到 `:focus` 之后，规则最多命中一个元素：没有焦点（截图时的常态）就一个都不命中，
 * 页面碰都不碰。而光标本来也只会出现在获得焦点的那个可编辑元素里，`*` 从一开始
 * 就是多余的。caret-color 是继承属性，焦点落在 shadow DOM 里时命中宿主元素也照样管用。
 *
 * ---- 滚动条那条 ----
 *
 * macOS 这类 overlay 滚动条在滚动停下后会**自己淡出**，全程一秒多。而 click / type
 * 下发前都会把目标滚进视野，等于每次操作都点着了这段淡出动画——紧接着连截两张，
 * 两张就差着一条 14px 宽的竖条（量出来 9482 个像素、每通道最多差 128）。
 * 它是 compositor 上的滚动条动画，不是 CSS 动画，上面那条 animation-play-state 按不住。
 *
 * 只在 overlay 滚动条上藏：overlay 滚动条本来就不占布局，藏掉页面不会重排；
 * 经典滚动条占着宽度，藏掉整页会横向变宽，截出来就不是用户看到的那个页面了。
 * 而会淡出的恰恰只有 overlay 这一种，所以这个条件既是安全边界也正好是问题边界。
 *
 * 藏掉的代价是图里看不出「这页还能往下滚」。但 overlay 滚动条本来也只在滚完那一两秒里
 * 看得见，而它之所以出现在图里，多半正是因为我们自己刚把目标滚进了视野——
 * 那是工具留下的痕迹，不是页面的内容。要量页面到底多长，用 fullPage 或 read_page。
 *
 * 探针量的是**这台机器的默认滚动条**，所以还剩一种漏网的：页面自己写了
 * `.某个类::-webkit-scrollbar{width:8px}` 这种局部规则——被它命中的元素在 macOS 上
 * 也会变成占布局的经典滚动条，而探针那个干净的 div 量不到，于是这里照样把它藏了，
 * 那一块的内容在图里会横向宽出 8px。真要收，得能分辨「这条滚动条是不是页面自己画的」，
 * CSS 里表达不出来。写在这里是为了标清边界，不是让人顺手把这段删了。
 */
async function cdpPrepareScreenshot(tabId, { stabilize = true } = {}) {
  const tag = "zs" + Math.random().toString(36).slice(2, 8);
  // ---- caret 是我们自己招来的：截图时把焦点模拟关掉，它和它带来的一串麻烦一起没了 ----
  //
  // 关键认识（2026-07-30 查这条偶发红查到底之后才想清楚的）：
  // **后台标签页本来不画文本光标**。它之所以画，是因为 attach 时我们用
  // `Emulation.setFocusEmulationEnabled` 骗它「你是聚焦的」——那是为了让后台标签页
  // 收得到 CDP 输入事件，是操作路径的需要，**截图路径不需要**。
  // 所以过去那条链是自己给自己挖的坑：我们制造 caret → 又注入
  // `:focus{caret-color:transparent}` 去藏它 → 这条 CSS 让焦点元素的栅格化变得不稳定
  // → 于是「同一页连截两张」偶发不一致。
  //
  // 现在的做法：截图前把焦点模拟关掉，截完开回来。caret 根本不存在，CSS 也就不用注入。
  //
  // 四组实测（各连跑 5~10 轮，判据是像素级 diff，不是字节数）：
  //   ① 有焦点 + 注入 caret 规则（老做法）        第 1 张 ≠ 第 2 张，≈100% 复现
  //      差 8 个像素、每通道最多 21，包围盒与那个焦点输入框的矩形逐像素重合
  //      （就是它四个圆角上各两个抗锯齿像素）
  //   ② 有焦点 + 先用完全相同的表文本空跑一次装/摘   8/8 照旧 —— 证伪了「设/撤挪栅格」
  //      这个 0.22.1 时的解释：真正的噪声源是 **caret 每次闪烁都让那块局部失效重绘**，
  //      而局部重绘与整块重绘在圆角上的抗锯齿不完全一致。caret-color:transparent
  //      只让它不可见，**并没有让它停止闪烁**。
  //   ③ 没有焦点（规则一个元素都不命中）            5/5 稳定
  //   ④ **截图时关掉焦点模拟**（现在这条）           10/10 稳定
  //
  // 代价量过：同页同焦点，关掉焦点模拟与开着相比差 3415 个像素，但其中 2731 个的
  // 单通道差 ≤8（肉眼不可见），真正显眼的是 336 个「整块换掉」的像素——
  // 就是那**一个输入框的蓝色焦点环**（旧 [0,95,204] → 新白底），外加 344 个环的抗锯齿。
  // 换句话说：截图里少了一个焦点环。而那个焦点本来就是 agent 自己 type/click 造成的，
  // 不是页面固有状态；后台标签页真实的样子也确实没有焦点环。这个代价值得付。
  //
  // 关掉焦点模拟安全吗：实测后台标签页在没有焦点模拟时截图仍是 25~51ms 正常返回
  // （只有鼠标类命令会卡到 5s 硬超时，见交接简报第五节第 7 条那张表），截图路径不发鼠标。
  // cdpFinishScreenshot 一定会把它开回来——那条路上任何分支出错都走到那里，
  // 不开回来这张标签页在后台就再也收不到输入了。
  //
  // 活动标签页上这条路救不了（页面真的有焦点、caret 是真实存在的、用户也看得见），
  // 那时才退回注入 caret CSS，判据是页面侧的 document.hasFocus()——焦点模拟已经关掉，
  // 它说的就是实话。那条路上仍然有上面 ① 的 8 像素抖动，属于已知且量化的残留。
  // 关焦点模拟和停动画互不依赖，一起发出去再一起等：同一个 target 的 CDP 命令
  // 按**发送**顺序处理，所以并发发出不会打乱先后，只是省掉中间那次进程往返。
  const focusOffP =
    stabilize && focusEmulated.has(tabId)
      ? cdp(tabId, "Emulation.setFocusEmulationEnabled", { enabled: false }).then(
          () => true,
          () => false
        )
      : Promise.resolve(false);

  // 停动画问浏览器要，不自己注 CSS。
  //
  // 以前是一张 `*{animation-play-state:paused;transition:none}` 的样式表。它有两个
  // 够不着的地方，而且都不报错、只表现为「连截两张不一样」：
  //   · **WAAPI 动画**（`element.animate()` 建的）根本不看这两条 CSS 属性——
  //     现在很多组件库的入场/加载动画就是这么写的
  //   · 导航之后样式表没了，得重注一次；而 playbackRate 实测**跨导航仍然是 0**
  //
  // 实测（2026-07-30，Chrome 150）：rate=0 之后 CSS animation、CSS transition
  // （包括**设完之后才触发的**那些）、WAAPI 动画全部静止——同一个 transform
  // 800ms 两次采样逐字相同，而对照组 119→189 在动。
  //
  // 两条边界：对 `scroll-behavior:smooth` **完全无效**（那半条 CSS 因此留着），
  // 不穿 OOPIF（顶层 rate=0 时帧里的动画照动 24→66）——后者和原来的 CSS 注入
  // 是同一个覆盖面，不是新增的缺口。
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
      // 这次是怎么处理 caret 的：cdp = 关掉焦点模拟（常态）；
      // css = 页面真的是活动窗口，退回注入了那条规则（残留 8 像素抖动就在这条路上）。
      // 排查「连截两张不一样」时第一眼看它。
      caretVia: v.caretCss ? "css" : focusOff ? "cdp" : "无需处理",
      // 只在没做到时才报：字体 500ms 没加载完，图里就是后备字体，
      // 版式看起来不对可能是这个原因而不是页面本身
      degraded: v.fonts ? null : "字体 500ms 内没加载完，图里可能还是后备字体，版式可能与最终效果有出入",
    };
  } catch {
    // 注入那半条没做成，**前面已经改过的浏览器状态一样要还原**。这条路返回 null，
    // cdpFinishScreenshot 见 prep 为空就提前退出，所以恢复只能在这里做。
    //
    // 焦点模拟排在最前，理由和 cdpFinishScreenshot 里那段一样、后果更严重：不开回来
    // 这张标签页在后台就**再也收不到 CDP 输入事件**（点了没反应，工具还照报成功），
    // 而 focusEmulated 里仍留着这个 tab，ensureInteractive 见 has 就早退，不会自愈。
    // 2026-09-02 补：以前这里只放动画，准备阶段一抛错整张页的输入就静默废掉。
    if (focusOff) {
      await cdp(tabId, "Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {});
    }
    // 动画也要放回去，不然页面上的动画就永久停在那儿了
    if (animPaused) {
      await cdp(tabId, "Animation.setPlaybackRate", { playbackRate: 1 }).catch(() => {});
      await cdp(tabId, "Animation.disable").catch(() => {});
    }
    return null; // 按不住就照常截，只是别声称按住了
  }
}

/**
 * 还原：摘掉那张样式表、把光标放回来。
 * 截图路径上任何一条分支出错都必须走到这里，否则用户页面上会留一张
 * 「所有动画停死」的样式表，或者一只再也不出现的光标。
 */
async function cdpFinishScreenshot(tabId, prep) {
  if (!prep) return;
  // 焦点模拟必须开回来，而且要**先于**别的还原：不开回来这张标签页在后台就再也收不到
  // CDP 输入事件（点了没反应，而且工具还会报成功）。截图路径上任何一条分支出错都会
  // 走到这里，所以恢复放在这里而不是放在成功路径上。
  // 还原的几条彼此不依赖，全部发出去再一起等（同 target 按发送顺序处理，顺序仍是稳的）。
  const restores = [];
  if (prep.focusOff) {
    restores.push(cdp(tabId, "Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {}));
  }
  // 动画放回去。和焦点模拟同一个道理：不恢复的话这张标签页上的动画**永久**停死，
  // 而且 playbackRate 跨导航存活，用户后面自己打开这个页面看到的也是停的。
  if (prep.animPaused) {
    restores.push(cdp(tabId, "Animation.setPlaybackRate", { playbackRate: 1 }).catch(() => {}));
    // 关掉 Animation 域：开着的话页面每个 CSS/WAAPI 动画都会往 SW 推
    // animationCreated/animationStarted（我们一个分支都不处理），一次截图之后
    // 对这个标签页终身生效——纯浪费的跨进程流量。顺序刻意是「先恢复 rate 再 disable」：
    // 文档没说 disable 会不会重置 playbackRate，这个顺序下两种情况结果都对。
    restores.push(cdp(tabId, "Animation.disable").catch(() => {}));
  }
  if (restores.length) await Promise.all(restores);
  if (!prep.tag && !prep.cursor) return;
  const parts = [];
  if (prep.tag) parts.push(`document.getElementById(${JSON.stringify(prep.tag)})?.remove()`);
  if (prep.cursor) parts.push(`(document.getElementById("__aic_cursor__")||{style:{}}).style.display=""`);
  await cdp(tabId, "Runtime.evaluate", { expression: parts.join(";") }).catch(() => {});
}

/**
 * 不经过调试器的截图。
 *
 * chrome.tabs.captureVisibleTab 拍的是「这个窗口当前显示的那一张」，跟调试器毫无关系，
 * 所以「SW 被回收 / 调试器掉线」那一整类失败它天生免疫。代价是它**只能拍活动标签页**，
 * 而我们刻意不为了截图去抢用户的前台，所以它只能当最后一条退路。
 * （Claude in Chrome 的「框选截图」走的正是这条路，而且它会先把标签页切到前台。）
 */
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

/**
 * 当前滚动位置（页面坐标下视口左上角在哪）。
 *
 * **截图的 clip 用的是页面坐标，不是视口坐标**——这是 CDP 的规定，
 * `Page.captureScreenshot` 的 clip 是个 Viewport，x/y 从**文档原点**算起。
 * 而这套工具对外一律用视口坐标（read_page 的 box、click 的 x/y、getContentQuads
 * 给的都是视口坐标），所以交给 CDP 之前必须加回滚动量。
 *
 * 页面没滚动过时两者重合，所以这个错能藏很久：截出来的图看着「像那么回事」
 * （是页面上真实存在的一块），只是**不是你要的那一块**，而且什么错都不报。
 * 走 Page.getLayoutMetrics 而不是问页面要 scrollX/scrollY：它是原生的，
 * 还顺带把视口尺寸一起给了，一次调用顶两次。
 */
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

/** 视口坐标的 clip → 页面坐标的 clip。截图路径上每一处 clip 都必须过这一道 */
async function toPageClip(tabId, clip) {
  const off = await cdpScrollOffset(tabId);
  return { ...clip, x: Math.max(0, Math.round(clip.x + off.x)), y: Math.max(0, Math.round(clip.y + off.y)) };
}

/**
 * 没给 clip 时，重截要用的那一块就是当前视口（同样要换算到页面坐标）。
 *
 * 视口尺寸和滚动偏移是**同一条 `Page.getLayoutMetrics`** 里的两个字段，所以这里
 * 自己发一次就把两样都拿到了——以前是 `cdpViewport` 一次 + `toPageClip` 里再一次，
 * 白跑一趟往返问的还是同一条命令。
 */
async function autoClip(tabId) {
  let vp = { w: 1280, h: 800 };
  let off = { x: 0, y: 0 };
  try {
    const lm = await cdp(tabId, "Page.getLayoutMetrics");
    const l = lm?.cssLayoutViewport;
    if (l?.clientWidth) vp = { w: l.clientWidth, h: l.clientHeight };
    // 滚动偏移取**视觉**视口的 pageX/pageY：截图 clip 说的是页面坐标，
    // 而「现在看到的是页面的哪一块」正是视觉视口回答的（见 cdpScrollOffset）
    const v = lm?.cssVisualViewport || l;
    if (v) off = { x: Math.round(v.pageX || 0), y: Math.round(v.pageY || 0) };
  } catch {}
  return { x: Math.max(0, off.x), y: Math.max(0, off.y), width: vp.w, height: vp.h, scale: 1 };
}

/**
 * 视口尺寸。问浏览器要（`Page.getLayoutMetrics`），不问页面要 innerWidth/innerHeight。
 *
 * 给了 OOPIF 的 sessionId 时量的是**那一帧自己的视口**——那正是它的 quads 所在的
 * 坐标系（实测：400×300 的 OOPIF 上 cssLayoutViewport 就是 400×300），
 * 所以「坐标在视口内吗」这类判断在两条会话上是同一套算法，不用分叉。
 *
 * **只认 `cssLayoutViewport`，绝不用 `cssVisualViewport`**（2026-07-30 实测 Chrome 150）：
 *
 *   · `setPageScaleFactor(2)` 时 visual 给的是缩放后的视觉视口（500×356），
 *     layout 恒等于 `innerWidth/innerHeight`（1000×713）
 *   · **OOPIF 子会话上 visual 给的是顶层页面的视口**（帧 640×480、visual 仍报 1000×713），
 *     而且顶层 clearDeviceMetricsOverride 之后它还卡着过期值不恢复。layout 一直是帧自己的。
 *
 * 和 `innerWidth` 的**唯一**差别要知道：`innerWidth` 含滚动条，`cssLayoutViewport`
 * （= `documentElement.clientWidth`）不含。mac 是 overlay 滚动条，两者相等；
 * Windows / Linux 的经典滚动条上会差 15~17px（实测造出占布局的滚动条后 1000 vs 983）。
 * **这里要的正是不含滚动条的那个**：命中测试、可点区域、截图 clip 说的都是内容区，
 * 把滚动条那一条算进视口只会让「坐标在视口内」把打在滚动条上的点判成合法。
 */
async function cdpViewport(tabId, { sessionId = null } = {}) {
  try {
    const lm = await cdpSession(tabId, sessionId, "Page.getLayoutMetrics", {});
    const v = lm?.cssLayoutViewport;
    return v && v.clientWidth ? { w: v.clientWidth, h: v.clientHeight } : null;
  } catch {
    return null;
  }
}

/**
 * 元素在视口里的中心点。拿不到 quads 就是「渲染不出来」——不可见、被裁掉、display:none。
 *
 * 坐标系跟着会话走：标签页会话给的是**顶层视口**坐标（iframe 里的也换算好了），
 * OOPIF 会话给的是**那一帧自己的**局部坐标（实测 left:20/top:120 的按钮在帧偏移
 * 300/200 的 OOPIF 里给的就是 20/120，不是 320/320）。两者都不用我们再换算：
 * 下发也发在同一条会话上，浏览器自己知道该打到哪——连旋转 20° 的帧都对（实测）。
 */
async function cdpCenter(tabId, backendNodeId, { sessionId = null, onError = null } = {}) {
  let quads;
  try {
    quads = await cdpSession(tabId, sessionId, "DOM.getContentQuads", { backendNodeId });
  } catch (e) {
    // 「量不出矩形」有两种，调用方分不清就会说错话：**真的没有 quads**（display:none
    // 那类，点不了，丢掉是对的）和**这一次调用报错了**（调试器刚断过、节点句柄失效）。
    // 后者丢掉就成了「搜到了却说没找到」——本项目最忌讳的那一类。想分清的调用方
    // 传 onError 接住原因（见 find 里 measureErrs 那段）；不传的照旧只看 null。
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

/**
 * 从某个节点往上，列出承载它的每一层 `<iframe>` 元素（backendNodeId）。
 *
 * 三步都是 CDP 原生的，跨源帧照样成立：
 *   节点 → 它的 documentElement（describeNode 上带着 frameId）
 *   frameId → DOM.getFrameOwner 给出那个 <iframe> 元素
 *   父帧 id → Page.getFrameTree 里的父子关系
 * 目标就在顶层文档时返回空数组，一次多余的调用都不发。
 */
async function cdpFrameOwnerChain(tabId, backendNodeId, { sessionId = null } = {}) {
  const send = (m, p) => cdpSession(tabId, sessionId, m, p);
  const out = [];
  // 帧树和「这个节点在哪一帧」互不依赖：早发出去，等下面真要用它时多半已经回来了。
  // 原来是三步串完才去问，白串一次进程往返（每次 click/type/set 都要走一遍）。
  const treeP = send("Page.getFrameTree").catch(() => null);
  try {
    const o = await send("DOM.resolveNode", { backendNodeId });
    const de = await send("Runtime.callFunctionOn", {
      objectId: o.object.objectId,
      functionDeclaration: "function(){return this.ownerDocument.documentElement}",
    });
    if (!de?.result?.objectId) return out; // 帧树那趟已经 catch 过，丢掉不管

    // describeNode 直接吃 objectId，不必先 DOM.requestNode 换成 nodeId
    const d = await send("DOM.describeNode", { objectId: de.result.objectId });
    let frameId = d?.node?.frameId;
    if (!frameId) return out;

    // 会话给到 OOPIF 时，这里走的是**那个 OOPIF 自己的帧树**：它里面还可以再嵌
    // 同进程的帧（实测嵌一层的按钮 quads 是 OOPIF 局部根坐标），链条一样要标。
    // 它到不了父页面那一层——父页面的遮挡由 cdpResolveNode 拿宿主元素单独验。
    const tree = await treeP;
    const parentOf = new Map();
    (function walk(t, parent) {
      if (!t?.frame) return;
      parentOf.set(t.frame.id, parent);
      for (const c of t.childFrames || []) walk(c, t.frame.id);
    })(tree?.frameTree, null);

    // 帧的父子关系已经全在 parentOf 这张本地表里了，往上走一步都不用问浏览器。
    // 所以先把整条链在本地列完，再把 getFrameOwner 一次性并发发出去——
    // 嵌套三层的帧原来是三次串行往返，现在是一次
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

/**
 * 这个点上浏览器实际会命中谁。
 *
 * **主判据刻意不用 DOM.getNodeForLocation。** 它看着正是为这件事准备的，实测却在页面
 * 滚动过之后对**所有**元素一律报 "No node found at given location"（同一页未滚动时
 * 完全正常），而同一坐标页面自己的 elementFromPoint 稳稳返回目标。
 * 这种「安静地给出错误答案」正是这套工具最不能有的东西：它会把「没被挡」判成
 * 「被挡了」，好端端的点击全被拦下，而报错还振振有词地让人去找遮挡物。
 * （它唯一还在用的地方是 crossFrameHitCheck 的第②道——那里只当补充判据，报错即作罢，
 * 主判据是这条路同一个 cdpProbeHit。别再把它提回主判据。）
 *
 * 改用页面自己的命中测试——那就是浏览器派发点击时走的同一条路，没有比它更权威的答案。
 * 跨执行上下文比不了对象身份（目标可能在 iframe 里，命中结果在顶层文档），
 * 所以用打记号的办法：先给目标、以及承载它的每一层 iframe 元素打上同一个随机记号，
 * 再在顶层问「这个点上的元素（穿 shadow）身上有没有这个记号」。
 * 全程走 CDP 的 Runtime 域，不注入内容脚本。
 */
async function cdpHitCheck(tabId, backendNodeId, x, y, ctx = null, { sessionId = null } = {}) {
  const send = (m, p) => cdpSession(tabId, sessionId, m, p);
  // 打记号是这条路唯一贵的一步（跨源帧还要沿帧树往上标）。同一次点击要验两遍
  // （下发前、下发后），ctx 让两遍共用同一批记号：标一次、测两次、最后统一清掉。
  // 不共用的话一次点击要多跑一整轮标记 + 清理，实测把点击从 30ms 拖到 130ms。
  if (ctx?.mark) {
    return await cdpProbeHit(tabId, ctx.mark, x, y, { sessionId });
  }
  const mark = "h" + Math.random().toString(36).slice(2, 10);
  let marked = false;
  let ownerMarked = false;
  try {
    // 给目标打记号，和「算出它上面有哪几层 iframe」是两件互不依赖的事——
    // 一起开工。以前是先标完目标再去问帧链，白串了一整条链的往返
    const markTarget = send("DOM.resolveNode", { backendNodeId }).then((o) =>
      send("Runtime.callFunctionOn", {
        objectId: o.object.objectId,
        returnByValue: true,
        arguments: [{ value: mark }],
        // 打记号的同时，在**目标元素自己身上**挂一个捕获阶段的见证监听器。
        //
        // 为什么必须挂在元素自己身上而不是 document/window：shadow DOM 会把事件的
        // target 重定向成宿主元素，挂在外面就会把所有 shadow 里的元素冤枉成「点歪了」
        // （closed shadow root 连 composedPath() 都救不了）。
        //
        // 为什么走 __aicHit 这个绑定而不是「事后再问一次页面」：绑定是
        // Runtime.addBinding 建的，调用它会**在事件派发的那一刻同步**发出
        // Runtime.bindingCalled。点链接、提交表单这类操作紧接着就导航，执行上下文
        // 随之销毁——事后再问是问不到的，而这恰恰是最常见的成功路径。
        // 捕获阶段：页面自己 stopPropagation 也拦不住我们看见。
        // 记号每次点击都是新的随机值，而监听器只装一次（重复装会越攒越多）。
        // 所以监听器**不能把记号闭包进去**，必须在触发时现读元素上的当前值——
        // 否则同一个元素点第二次，老监听器报的还是上一次的记号，被过滤掉之后
        // 见证就静悄悄失效了，退回更弱的几何判据而没有任何提示。
        // （真机上正是这么露出来的：点同一个链接，第一次 hit，之后全是 navigated。）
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
    // 承载它的每一层 iframe 元素也打上同一个记号：顶层的 elementFromPoint 看到的是
    // 那个 <iframe>，不认这一条就会把「其实没被挡」误判成「被 iframe 挡住了」。
    //
    // 走 CDP 的 DOM.getFrameOwner 而不是页面里的 window.frameElement：跨源子帧读
    // frameElement 会抛 SecurityError，于是**恰恰是最需要这条的跨源 iframe** 一个都
    // 标不上。getFrameOwner 由浏览器进程回答，不受同源策略约束（实测跨源帧照样给得出宿主）。
    const [put, owners] = await Promise.all([
      markTarget,
      cdpFrameOwnerChain(tabId, backendNodeId, { sessionId }),
    ]);
    marked = put?.result?.value === true;

    // 各层 iframe 之间也没有先后关系，一起标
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

    if (ctx) ctx.mark = marked ? mark : null; // 交给调用方复用，由它负责最后清掉
    return await cdpProbeHit(tabId, mark, x, y, { sessionId });
  } catch (e) {
    // 命中测试本身没做成（页面导航走了、执行上下文没了）就如实说，不假装验过
    return { ok: false, kind: "nohit", why: `命中测试没做成：${String(e?.message || e).slice(0, 80)}`, blocker: null };
  } finally {
    // 没人接手复用就当场清掉。判据是「有没有东西被标上」而不是「目标标上没有」：
    // 目标那一步失败、祖先 iframe 却标上了的时候，ctx.mark 是 null（调用方那趟
    // cdpClearHit 拿着 null 什么也清不掉），data-aic-hit 就留在用户页面的 iframe 上了。
    if ((marked || ownerMarked) && !ctx?.mark) await cdpClearHit(tabId, mark, { sessionId });
  }
}

/** 问页面：这个点上的元素（穿 shadow）身上有没有那个记号 */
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

/**
 * 裸坐标点击的事前检查：坐标在不在视口里、那个点上是什么。
 *
 * 和 cdpProbeHit 是同一套穿 shadow 的命中测试，区别只在这里没有「本该命中谁」
 * 可比对——裸坐标没有目标元素这个参照物，能做的就是**如实说出打在了什么上面**，
 * 让调用方自己判断点对了没有。
 *
 * 一次 Runtime.evaluate 把视口和命中一起问回来，不注入内容脚本。
 */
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
  if (!v) return null; // 问不出来就别拦（页面可能正在导航），后面的下发照常
  if (v.outside) {
    return {
      error:
        `坐标 (${Math.round(x)}, ${Math.round(y)}) 落在视口之外（视口 ${v.vw}×${v.vh}），点下去不会有任何效果。` +
        `先 browser_scroll 滚到目标位置，或者改用 browser_read_page 拿 ref 来点（推荐，ref 会自动滚动并检查遮挡）。`,
    };
  }
  return { ok: true, hit: v.hit };
}

/** 收尾：把这一轮打的记号全清掉。留在页面上会污染用户的 DOM */
async function cdpClearHit(tabId, mark, { sessionId = null } = {}) {
  if (!mark) return;
  hitReports.delete(tabId);
  // 记号和见证监听器一起收：留一个一直在录的监听器在用户页面上，比留个属性糟得多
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

/**
 * CDP 句柄 → 可下发的坐标，全程 CDP，一次注入都不做。
 *
 * 和注入式那条路做的是同一套检查（滚进视口、可见、没被挡、坐标在视口内），
 * 只是每一项都换成浏览器自己的答案：
 *   · 可见性  = getContentQuads 给不给得出 quads（display:none / 被裁掉 / 零尺寸都给不出）
 *   · 遮挡    = 页面自己的 elementFromPoint（穿 shadow，打记号跨上下文比对），
 *              连外层遮罩压住跨源 iframe 都测得到
 *   · 坐标    = quads 本来就是这条会话的视口坐标，旋转/缩放的帧也已经算进去了
 * 于是「跨源帧的坐标算不出来」这一整类失败在这条路上不存在。
 *
 * 句柄带 `@t<targetId>`（OOPIF 里的节点）时，上面每一条都改发到**那个 OOPIF 自己的
 * 会话**上，坐标也就成了那一帧的局部坐标——下发同样发在那条会话上，不做任何换算
 * （实测连旋转 20° 的帧都点得准，换算反而会算错）。多出来的只有一件事：
 * 帧内的命中测试看不见父页面盖在帧上的遮罩，得拿宿主 <iframe> 元素在父页面里另验一次。
 *
 * handle 兼容裸数字：内部有几处（find、上传）拿着的就是标签页会话里的 backendNodeId。
 */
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
  // describeNode 和「问 AX 树要可访问名」互不依赖，一起发。
  //
  // AX 那一趟是**投机**的：属性里挑得出名字（aria-label / placeholder / alt / title）
  // 就用不上它。但用得上才是常态——按钮上的字只存在于文本节点里，属性里什么都没有。
  // 所以这里宁可在少数情况下白打一次很便宜的 getPartialAXTree(fetchRelatives:false)，
  // 也不要在多数情况下白串一整次进程往返。
  const [nodeRes, axRes] = await Promise.all([
    send("DOM.describeNode", { backendNodeId }).catch(() => null),
    send("Accessibility.getPartialAXTree", { backendNodeId, fetchRelatives: false }).catch(() => null),
    // 见证绑定是按会话装的（attach 那趟只给了标签页会话），OOPIF 会话上得自己装一次，
    // 否则帧内那个 __aicHit 调用会抛 ReferenceError，事后校验静悄悄退回更弱的几何判据。
    // 实测装得上，而且 bindingCalled 带着子会话 id 送到 onEvent（那条在子会话过滤之前处理）
    sessionId ? send("Runtime.addBinding", { name: HIT_BINDING }).catch(() => {}) : null,
  ]);
  if (!nodeRes) {
    throw new Error(
      `${shown} 指向的元素已经不在页面上了（多半是页面导航或那一块被重新渲染过）。重新 browser_find 或 browser_read_page。`
    );
  }
  const node = nodeRes.node;
  const tag = String(node?.nodeName || "").toLowerCase();
  // 返回值里那句「点了什么」，模型就靠它确认点对了没有——一个空名字等于没有确认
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
    // OOPIF 场景下子会话只能滚子帧内部，先让父页把宿主 iframe 滚进视口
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
    // 隔一帧以上再复核（同 resolveRef），否则两次 quads 采样落在同一帧里（~2ms），
    // 正在跑的动画/MessageChannel 看起来像「没动」。见 SETTLE_GAP_MS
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
    // force 跳过的是**检查**，不是滚动：注入路（actionable）在 force 早退之前就已经
    // scrollIn 过了，这条路不滚的话，同一个 click({force:true}) 在 ref_N 上会滚进视口、
    // 在 ref_b 上却拿着视口外的坐标直接下发。滚不动就算了，坐标照量。
    await send("DOM.scrollIntoViewIfNeeded", { backendNodeId }).catch(() => {});
    c = await cdpCenter(tabId, backendNodeId, { sessionId });
  } else if (preSettledCenter) {
    c = preSettledCenter;
  } else {
    await send("DOM.scrollIntoViewIfNeeded", { backendNodeId }).catch(() => {});
    // scrollIntoViewIfNeeded 只保证「滚了」，不保证「滚到了」：目标在内层滚动容器里、
    // 只露 <6px 窄边、或页面已经滚到底但它仍在折线以下时，它会安安静静地返回成功。
    // 所以自己复核一次，不到位或窄边就再用页面自己的 scrollIntoView({block:"center"}) 试一把。
    //
    // 量矩形和量视口是两件互不依赖的事，一起发；视口顺带留着，下面那条 offscreen
    // 报错也要用，不必再问一次
    const [probe, vpNow] = await Promise.all([
      cdpCenter(tabId, backendNodeId, { sessionId }),
      cdpViewport(tabId, { sessionId }),
    ]);
    vp = vpNow;
    const inViewport = !vp || (probe && probe.x >= 0 && probe.y >= 0 && probe.x < vp.w && probe.y < vp.h);
    if (probe && (!inViewport || isSliver(probe, vp))) {
      await scrollToCenter();
      c = await cdpCenter(tabId, backendNodeId, { sessionId }); // 又滚过一次，坐标肯定变了，必须重量
    } else {
      // 没有重新滚，上面量的就是最终位置。以前这里无条件再量一次，纯属白花一次往返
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
    // 中心点被小徽标/图标局部覆盖时，在可见交集内换 4 个四分位点复测（复用已打好的 hitCtx.mark，不增标记开销）
    if (!force && !hit.ok && hit.kind === "occluded" && !hit.blockerCoversVp && !isTransientLoaderText(hit.blocker)) {
      const alt = await tryInsetPoints();
      if (alt) {
        c = { ...c, x: alt.x, y: alt.y };
        hit = alt.hit;
      }
    }
    // 命中失败时最多做一次居中补滚自救：救内层可滚容器裁剪（nohit）或贴边/fixed-sticky 顶底栏压住；
    // 绝不对全屏模态框（blockerCoversVp）白滚乱页面；滚动前先清旧记号，滚后坐标真动了才重跑 settle 与命中测试。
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
      if (!vp) vp = await cdpViewport(tabId, { sessionId }); // 上面多半已经量过了，别再问一遍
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
    // OOPIF 专属的第二道遮挡检查：上面那道问的是**帧内**的 elementFromPoint，
    // 它对父页面盖在这一帧上的遮罩一无所知，而实测（探针 4）发在子会话上的点击
    // **会直接穿透父页面的遮罩打进去**——遮罩自己一个事件都收不到。
    // 也就是说，真人点不到的东西我们点到了，还报成功。所以拿宿主 <iframe> 元素
    // 回父页面里再验一次；验的是它的中心点，跟注入式那条路对 covered 帧的判法一致。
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
      // 坐标属于哪条会话，下发就得发到哪条会话上——两者分开就等于拿局部坐标打顶层页面
      sessionId,
      // 记号留着给下发后那一次复核用，验完由 clickVerifiedNode 清掉
      hitCtx,
      scrolled: scrolledToCenter || undefined,
      forced: force || undefined,
      hitCheck: hit.ok ? "命中目标" : undefined,
    };
  } catch (e) {
    // 事前命中检查打上的 data-aic-hit 与捕获监听器在任何抛错路径都必须立刻清干净，
    // 否则失败的点击会把记号与监听器永久留在用户页面上。
    if (hitCtx.mark) await cdpClearHit(tabId, hitCtx.mark, { sessionId }).catch(() => {});
    throw e;
  }
}

/**
 * role → CSS 选择器。
 *
 * 为什么不用 Accessibility.queryAXTree 按 role 查：它**不跨 iframe、也不进 shadow DOM**
 * （实测顶层文档查 role=button，页面里 shadow DOM 里的按钮一个都不返回）。
 * 逐个文档查一遍要 1225ms（12 个文档）还照样漏 shadow。
 * performSearch 一次 10ms 就把同一批（还更多）都拿到了。
 */
function roleSelector(role) {
  const r = String(role || "").toLowerCase();
  const map = {
    button: 'button, [role="button"], input[type="button"], input[type="submit"], input[type="reset"]',
    link: 'a[href], [role="link"]',
    // contenteditable 的口径和 read_page 的 SEL 保持一字不差：只写 ="true" 的话，
    // 裸 `contenteditable`（HTML 允许，本仓库测试页就是这么写的）和 plaintext-only
    // 都漏掉——find role:textbox 找不到页面上唯一那个备注框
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

/**
 * CDP 路的「下发后验命中」。
 *
 * **以「事件真的落在谁身上」为准，不再以「事后那个点上还是不是它」为准。**
 *
 * 老做法是下发后再量一次几何：那一点上现在是谁？这在最常见的成功路径上必然误报——
 * 点链接、提交表单、打开浮层，点中之后页面本来就变了，于是「成功」和「点歪」
 * 长得一模一样，一律报成 moved。实测点 example.com 的链接：页面确实跳走了，
 * 却报「(343,204) 这个点上已经是 <label> 了」——那是新页面在同一坐标上的元素。
 * 这种误报比漏报更坏：真的点歪时，模型会因为「上次 moved 也点中了」而忽略它。
 *
 * 现在的证据链，从强到弱：
 *   ① 见证监听器报了我们的记号 —— 浏览器在派发那一刻把事件交给了目标本身。
 *      这是最硬的证据，而且**导航也带不走它**（绑定是同步发的）。
 *   ② 没有见证，但事后几何仍然命中目标 —— 页面没动过，等价于命中。
 *   ③ 没有见证，但主框架导航了 —— 这一下让页面跳走了，如实说 navigated，
 *      不假装验过，也不诬告它点歪。
 *   ④ 都没有，且那个点上换成了别人 —— 这才是真的可疑，报 moved。
 */
async function clickVerifiedNode(tabId, backendNodeId, x, y, opts = {}, hitCtx = null) {
  // 进来时可能还没有记号：force 路的 cdpResolveNode 不做事前 hitCheck，hitCtx 里
  // 只有 sessionId。下面那趟 cdpHitCheck 会现打一个新记号并写回 hitCtx.mark——
  // 所以清理和见证过滤都必须用**回来之后**的那个值，不能用这里读到的 null，
  // 否则 data-aic-hit 和捕获阶段的见证监听器就永久留在用户页面上了。
  const mark = hitCtx?.mark || null;
  // 坐标和会话是一对，从 cdpResolveNode 一路带过来：下发、事后复核、清记号都得发在
  // 同一条会话上。发错会话的表现是「坐标看着对、命中测试说没命中」——最难认的那种
  const sessionId = hitCtx?.sessionId || null;
  hitReports.delete(tabId); // 只认这一次点击产生的见证
  const navBefore = lastNav.get(tabId) || 0;
  const sentAt = Date.now();

  let after = null;
  let seen = [];
  let cleared = false;
  try {
    await clickAt(tabId, x, y, { ...opts, sessionId });

    // 这一趟几何复核照旧发（它同时也是给绑定事件到达留的时间：bindingCalled 是
    // 在派发那一刻发出的，一次进程往返之后必然已经在手上了），不额外多花往返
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
    // 按下落在了目标上，却没合成 click：按下和抬起之间目标动了，页面不会当成一次点击。
    // 少数站点在捕获阶段把 click 吃掉，那时 force 可以跳过这一条
    if (leftClick && !kinds.includes("click") && (kinds.includes("mousedown") || kinds.includes("pointerdown"))) {
      // 页面跳走了就别苛求 click：导航会打断事件序列，这是成功的样子
      if ((lastNav.get(tabId) || 0) > navBefore) return markEventsSeen({ verified: "hit", verifyNote: "这一下之后页面导航了。" });
      return markEventsSeen({ verified: "hit", verifyNote: "只观测到按下落在目标上，没看到合成的 click（页面可能在捕获阶段拦掉了它）。" });
    }
    return markEventsSeen({ verified: "hit" });
  }

  // 一个见证都没有。**先问护盾**再谈几何：下面那句 `after?.ok` 只是「那个点上现在
  // 仍然是目标」，事件被自家护盾吃掉时它照样为真——于是工具报 verified:"hit"，
  // 而页面上一个事件都没发生。那正是本项目最忌讳的静默做错事（2026-09-04 真机）。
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

/** 密码/卡号这类字段的值一律不回显——它会进模型上下文和对话记录 */
function redactIfSecret(info, v) {
  if (!info?.secret) return v;
  return `（${String(v ?? "").length} 字符，值已隐去）`;
}

/**
 * 问清楚这是个什么控件：类型、当前值、是不是凭据字段。
 * 走 Runtime.callFunctionOn，不用 chrome.scripting——给了 OOPIF 的会话时，
 * 连跨进程 iframe 里的控件也够得着（objectId 是那条会话里的，别拿到别处用）。
 */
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
  // 这一份**不抛**：它是「先问清楚这是个什么控件」的探路调用，问不出来时退成
  // kind:"other" 让上层按不认识的控件处理，比在探路阶段就把整个调用炸掉有用。
  // 真正要报的异常在 cdpSetValue 那一步（那里是「动作」，失败必须响）。
  return r?.result?.value || { kind: "other", probeError: cdpExceptionText(r) || undefined };
}

/**
 * 设值并**回读校验**。
 *
 * 两个事件都必须派：只派 change 的话 React 那类受控组件收不到（它监听 input），
 * 只派 input 的话原生表单校验和很多 jQuery 代码收不到。少任何一个都会表现成
 * 「值看着填上了，提交的时候是空的」——最难查的一种。
 */
async function cdpSetValue(tabId, backendNodeId, value, kind, { sessionId = null, secret = false } = {}) {
  const send = (m, p) => cdpSession(tabId, sessionId, m, p);
  const o = await send("DOM.resolveNode", { backendNodeId });
  const r = await send("Runtime.callFunctionOn", {
    objectId: o.object.objectId,
    returnByValue: true,
    // 多选下拉要一次收一组值，所以数组原样传进去（CDP 的 arguments.value 支持
    // 任意可 JSON 序列化的值）；其余控件仍按字符串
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
  // 「页面把异常抛回来了」和「页面根本没回话」是两件事，报错必须分得清。
  // 合成一句之后，任何一种页面侧异常（不支持的控件、页面自己给 value 装了会抛的
  // setter、CSP 之类）都被说成「可能刚刚导航过」——调用方于是去查一个不存在的
  // 导航问题，而真正的原因原原本本躺在 exceptionDetails 里没人看（2026-08-31 复现）。
  const ex = cdpExceptionText(r);
  if (ex) throw new Error(`设值时页面里抛了异常：${ex}`);
  return { error: "设值时页面没有返回结果，可能刚刚导航过。" };
}

/**
 * 从 `Runtime.callFunctionOn` / `Runtime.evaluate` 的回包里抽出人能读的异常原文。
 *
 * CDP 把页面抛出来的东西放在 `exceptionDetails` 里，**而且不当成协议错误**——
 * 调用照样 resolve，`result.value` 只是没了。不看这个字段就等于把「页面炸了」
 * 和「没返回值」混成一句话。优先取 `exception.description`（带栈的那份），
 * 退回到 `text`（"Uncaught" 之类）。
 */
function cdpExceptionText(r) {
  const d = r?.exceptionDetails;
  if (!d) return null;
  const s = d.exception?.description || d.exception?.value || d.text || "";
  return String(s).split("\n")[0].slice(0, 300) || null;
}

/**
 * 「从这个元素往上找最近的可滚动祖先」——两段页面代码共用的同一份判据。
 * 找和读必须用同一份，分头写就会出现「滚的是 A、读的是 B」这种查不出来的错。
 */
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

/**
 * 滚**某个元素所在的那个容器**，不是整页。
 *
 * 病灶：browser_scroll 从前只会给顶层视口派轮子事件。页面本身没有滚动量时
 * （内容全在一个 overflow:auto 的容器里，最常见的懒加载列表就是这个形状）
 * 那一发轮子哪儿也去不了，顶层 movedBy 是 0、容器一动没动，于是
 * IntersectionObserver 永远不触发、下一批永远不加载。
 *
 * 走 scrollBy 而不是轮子事件：轮子要坐标、要过遮挡判定，而容器可能被别的东西盖着
 * 一角；scrollBy 同样会派 scroll 事件，懒加载监听的正是它。
 *
 * amount:0 是「把这个元素滚进可视区」（scrollIntoView），不是「滚 0 像素」——
 * 「我要看到它」和「往下翻一屏」是两件不同的事，两个工具太多，一个参数刚好。
 *
 * 平滑滚动（scroll-behavior:smooth）时位移是动画出来的，所以下发之后要轮询回读。
 * 轮询放在扩展这边而不是页面里：后台标签页的 setTimeout 被节流到 1s 起，
 * 在页面里等 5 轮就是 5 秒。
 */
async function scrollTarget(tabId, { direction, amount, ref, selector }) {
  const d = Number(amount);
  if (!Number.isFinite(d) || d < 0) throw new Error(`amount 得是非负数字，收到 ${JSON.stringify(amount)}`);
  const delta = { down: [0, d], up: [0, -d], right: [d, 0], left: [-d, 0] }[direction];
  if (!delta) throw new Error("direction 只能是 up/down/left/right");
  const intoView = d === 0;
  const [dx, dy] = intoView ? [0, 0] : delta;

  // 目标解析：ref 走和 click / set 同一套桥（read_page 的 ref_N 和 find 的 ref_b 都收，
  // OOPIF 里的元素也够得着）；selector 在主文档里查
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
      // amount:0 走的是 scrollIntoView，报一个方向出去只会误导——那一趟没有方向
      scrolled: intoView ? "intoView" : direction,
      ...(intoView ? {} : { amount: d }),
      ...(ref ? { ref } : { selector }),
      container: doIt.container,
      scrolledPage: !!doIt.pageRoot,
    };
    if (!after) return out; // 回读不到就别编造校验结论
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

/** 从 describeNode 的结果里挑一个人能看懂的名字（真正的可访问名由 AX 树给，这里只是兜底） */
function cdpNodeLabel(node) {
  const at = node?.attributes || [];
  const get = (k) => {
    for (let i = 0; i < at.length; i += 2) if (at[i] === k) return at[i + 1];
    return "";
  };
  // 只认**真的是标签**的那几个属性。id / name 不在里面：它们是给代码用的标识符，
  // 拿它当名字会让返回值里那句「点了什么」显示成 "ok"、"btn-3" 这种——
  // 和 browser_find 列出来的可访问名对不上，模型就没法确认点的是不是同一个东西。
  // 属性给不出名字时由调用方去问 AX 树要真正的可访问名。
  return (get("aria-label") || get("placeholder") || get("title") || get("alt") || "").toString().slice(0, 80);
}

/** 每次帧几何调用现生成的随机前缀，页面猜不到，也不会跨调用复用 */
function frameNonce() {
  return "zf" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

/**
 * 把「每个帧在顶层视口里的偏移」拼出来。
 *
 * 同源帧自己沿 frameElement 就能走上去（exact=true），直接用，一分钱不花。
 * 跨源帧（含 OOPIF）走身份握手：父帧给每个 iframe 元素发了随机 token 并量了它的
 * 位置，子帧把收到的 token 报上来，于是「父帧的第 i 个 iframe 里装的就是数字帧 N」
 * 是**被证实的**，不是按 URL 猜的。
 *
 * 拼不出来、或者证据自相矛盾（同一个 token 被多个帧报上来 = 页面在转发消息、
 * 或者帧刚换过），就老实标成坐标未知，绝不猜一个坐标出来点。
 *
 * @param frames [{frameId, isTop, offset:{exact}, childFrames:[{tok,x,y,w,h,...}], got:[tok], viewport}]
 * @returns {offsets: Map<frameId,{x,y,viaParent?}>, notes: Map<frameId,{reason}>}
 */
function composeOffsets(frames) {
  const offsets = new Map();
  const notes = new Map();
  for (const f of frames) {
    if (f.isTop) offsets.set(f.frameId, { x: 0, y: 0 });
    else if (f.offset && f.offset.exact) offsets.set(f.frameId, { x: f.offset.x, y: f.offset.y });
  }

  // token -> 报上它的帧。一个 token 被多个帧报上来说明页面转发过消息，不可信
  const claim = new Map();
  for (const f of frames) {
    for (const t of f.got || []) {
      if (!claim.has(t)) claim.set(t, new Set());
      claim.get(t).add(f.frameId);
    }
  }
  // token -> 父帧里那个 iframe 元素的位置
  const slot = new Map();
  for (const p of frames) {
    for (const k of p.childFrames || []) slot.set(k.tok, { parent: p.frameId, ...k });
  }

  const byId = new Map(frames.map((f) => [f.frameId, f]));
  for (let pass = 0; pass < 12; pass++) {
    let progress = false;
    for (const f of frames) {
      if (offsets.has(f.frameId) || notes.has(f.frameId)) continue;
      // 本帧收到的 token 里，哪些是「确实有人认领的槽位」
      const mine = (f.got || []).filter((t) => slot.has(t));
      const solid = mine.filter((t) => claim.get(t).size === 1);
      if (!solid.length) {
        if (mine.length) notes.set(f.frameId, { reason: "身份 token 被多个帧同时报上来（页面可能在转发 postMessage），不可信" });
        continue;
      }
      // 同一个帧可能连着收到过几轮 token（每次 read_page 一轮），取最后一个——
      // 那是本次调用发的，位置也是本次量的
      const tok = solid[solid.length - 1];
      const s = slot.get(tok);
      const po = offsets.get(s.parent);
      if (!po) continue; // 父帧的偏移还没算出来，下一轮再说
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
      // 被 transform:scale 过时，帧内 1px ≠ 顶层 1px，只加偏移量会算错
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
  // 同源帧的偏移是它自己沿 frameElement 算出来的（exact），上面那条循环从没给它记
  // 「装在父帧的哪个 iframe 元素里」。chainOf 走到这种帧就断了，于是「跨源 iframe 嵌在
  // 同源 iframe 里」时，顶层那个 <iframe> 元素一个记号都没打上——而顶层的
  // elementFromPoint 返回的正是它，closest('[data-aic-hit]') 为空，点击必被误判成
  // occluded（2026-09-02 修）。握手信息是现成的：同源帧同样收得到父帧发的 token。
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

/**
 * 跑一趟帧几何：所有帧各报一次自己的偏移 + 子帧槽位，再补一趟 collect 把
 * postMessage 送达的 token 收回来（postMessage 是下一个任务才送达，同一趟拿不到）。
 */
async function frameGeometry(tabId, { snapshotRes = null, args = {}, immediate = false } = {}) {
  const nonce = frameNonce();
  const injOpts = immediate ? { injectImmediately: true } : undefined;
  const res = snapshotRes || (await inAllFrames(tabId, pageAgent, ["frames", { ...args, nonce }], injOpts));
  let frames = res.map((r) => ({ frameId: r.frameId, ...r.result }));
  const needProbe = frames.some((f) => !f.isTop && !(f.offset && f.offset.exact));
  if (needProbe) {
    // 一趟通常就够（executeScript 往返本身就给了页面事件循环喘息的机会）；
    // 页面正忙时再补两趟，别为了极端情况让常见情况变慢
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

/** 页面还在动时最多等多久。够覆盖一次平滑滚动（实测约 500ms），又不至于把调用挂住 */
const SETTLE_BUDGET_MS = 900;
/**
 * 复核矩形之前必须先等过至少一个渲染帧。
 *
 * 这是真机（Chrome 150）上打出来的血：`scrollIntoView({behavior:"instant"})` 会
 * **立刻**把页面跳到位，但正在跑的那个平滑滚动动画**还会再落一帧**（实测再挪
 * 32~40px）才真正停下——任何写法都拦不住（试过先 scrollTo 到当前位置打断、
 * 临时把 scroll-behavior 改成 auto、事后再 scrollTo 一次，五种写法一个样）。
 * 而 resolve 和 boxof 两次注入只隔约 5ms，**落在同一帧里**，于是两次量到的
 * 完全一样、判定「没动」，坐标随后就过期了。
 * 实测后果：15 次里 14 次「工具报成功、页面根本没反应」——click 事件确实合成了，
 * 但 mousedown 的 target 是垫片 <div> 而不是那个按钮。
 * 40ms 比 60Hz 的一帧（16.7ms）宽裕一倍多，足够让残留的那一帧落下来被看见。
 */
const SETTLE_GAP_MS = 40;
/** 两次采样之间的间隔。SW 自己的定时器，不受页面节流影响 */
const SETTLE_STEP_MS = 20;

/** 两个矩形算不算「没动」。±1px 是量测噪声，不是移动 */
function sameBox(a, b) {
  if (!a || !b) return false;
  for (let i = 0; i < 4; i++) if (Math.abs(a[i] - b[i]) > 1) return false;
  return true;
}

/**
 * 解析 ref → 顶层视口坐标，并保证元素**真的可以被操作**。
 *
 * 任何一项检查不过就抛错，绝不返回一个「看起来能用」的坐标。
 * 这个函数是 click / type / selector 寻址唯一的入口，几条路径的保证才一致。
 *
 * label：报错里用来称呼这个目标的说法。按 selector 寻址时 ref 是当场生成的，
 * 直接说「ref_12 不可操作」调用方会一头雾水（他压根没见过这个号），
 * 所以那条路会传 `selector "#apply"（ref_12）` 进来。不传就还是用 ref 本身。
 */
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

  // ------------------------------------------------------------- 等它停稳
  //
  // resolve 在页面里量坐标，回到这里再经 CDP 下发点击，中间隔着好几次进程往返。
  // 页面这期间还在动（平滑滚动、惯性、懒加载撑开布局），下发时坐标就过期了。
  // 实测复现：页面正在平滑滚动时点一个当前在视口里的按钮，8 次里 4 次
  // 「工具报点了按钮3，页面实际记的是按钮4 / 什么也没发生」——本项目最忌讳的
  // 「报成功、做错事」。
  //
  // 所以每次 resolve 之后再单量一次矩形，确认这段时间里它没动过；动了就重来。
  // 顺带解决另一件事：页面正在滚的时候 resolve 可能瞬时报 offscreen（元素刚好
  // 滚出去了），只要发现它还在动就重试，而不是把这个瞬时状态当成结论 ——
  // 用户抱怨的「offscreen 处理太死板」有一半是这个。
  //
  // 采样放在 SW、不放在页面里，是踩出来的：真实标签页里窗口一被遮挡
  // requestAnimationFrame 就完全不触发（实测 400ms 内 rAF 0 次 / setTimeout 24 次），
  // 把等待写进页面会让 click 一路挂到 60s 超时。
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

    // 隔一帧以上再复核，否则两次采样落在同一帧里，正在跑的动画看起来像「没动」。见 SETTLE_GAP_MS
    await new Promise((s) => setTimeout(s, SETTLE_GAP_MS));
    const after = await inFrame(tabId, p.frameId, boxOfRefInPage, ["boxof", { idx: p.idx }]).catch(() => null);
    if (!after || !after.ok || sameBox(after.box, r.box)) break; // 没动，可以下发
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
    // 跨源帧自己滚不动承载自己的那个 iframe（frameElement 拿不到），
    // 得先握手认出它是父帧的哪一个 iframe，再请父帧把它滚进视口，然后重新量一遍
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
  // 跨源帧里的元素：帧内的 elementFromPoint 看不见外层的遮罩，父帧文档又拿不到，
  // 所以这里补一次**穿帧**的命中测试。没有它，「点在 cookie 横幅上」会被当成点中了
  // ——这正是 README 里那条「外层遮罩挡住跨源 iframe 时检测不到」的已知限制。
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
    // 顶层视口坐标下的矩形。页面量到的 r.box 是**帧内**坐标，和 x/y 一样要加上
    // 帧偏移才说得上「在顶层页面的哪一块」。以前这里只往上交中心点，于是需要矩形的
    // 调用方（截图）只能拿中心点凑一个 80×40 的框——图上截到的经常不是那个元素。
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

/**
 * CSS 选择器 → ref。只解决「是页面上的哪一个元素」，找到之后原样交给 resolveRef。
 *
 * 为什么要有这条路：ref 必须先 browser_read_page 才拿得到，而 read_page 有元素数
 * 上限（默认 200，两个工具一致）。实测海德堡大学 all-subjects 页展开 "All Filters"
 * 浮层后，页面上有 593 个可见可交互元素，浮层里的 "Apply filters" 排在第 548 位——
 * 超出上限，拿不到 ref，于是那个按钮**完全点不了**。selector 不受这个上限约束。
 *
 * 为什么只做「解析」这一步：selector 不是降级方案。解析完得到的是一个真 ref，
 * 后面走的是和 ref 完全相同的那条管线（滚进视口、等停稳、遮挡/禁用/裁剪检查、
 * CDP 可信事件、下发后验命中）。多加一条平行的点击路径迟早会和主路径分叉，
 * 而分叉出去的那一半没有校验兜底。
 */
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

  // 帧之间没有「文档序」可言，多个帧都匹配到时随便挑一个就是把操作打到不该打的地方。
  // 主文档是唯一有默认地位的那个（选择器八成就是照着它写的），所以主文档命中就用主文档；
  // 只有若干个 iframe 命中、又不止一个时，才拦下来让调用方点名。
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
    // 跨帧求和：调用方要判断的是「这个选择器在这一页上够不够精确」，不是某一帧里的局部情况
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

/**
 * 顶层视口 (x,y) 处命中的到底是不是目标元素本身。
 *
 * 做法：先让目标帧给元素打一个随机记号（data-aic-hit）、承载它的每一层 iframe
 * 元素也打上同一个记号，然后两道核对：
 *
 * ① **顶层页面自己的命中测试**（cdpProbeHit，elementFromPoint 穿 shadow）。这一道
 *    才是主判据：它走的是浏览器派发点击的同一条路，**页面滚动过照样工作**。顶层看到
 *    的最多是最外层那个 iframe 元素——被标过，算命中；压着别的东西，就是真被挡了。
 * ② DOM.getNodeForLocation 补一道**穿同进程帧**的深检查（中间帧里的遮罩只有它看得
 *    见）。但它只能当补充、不能当主判据：实测页面滚动过之后它对**所有**元素一律报
 *    "No node found at given location"（见 cdpHitCheck 头上那段），0.27.0 之前这里把
 *    它当唯一判据，报错被 catch 吃掉 → 返回「没被挡」——**滚动过的页面上这道保护
 *    整个静默失效**，正是「工具报成功、实际点在遮罩上」那类事故。所以它报错就只当
 *    「这道查不了」，①已经守住了顶层。
 *
 * 返回 null 表示没被挡；否则返回遮挡物的描述。
 * 两道都不可用时返回 null——不能因为查不了就把本来能点的也拦掉。
 */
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
  // 祖先 iframe 元素也要打上同一个记号：OOPIF（真正跨站的帧）里的节点顶层命中测试
  // 和 getNodeForLocation 都穿不进去，命中的是承载它的那个 <iframe> 元素本身。
  // 不认这一条就会把「其实没被挡」误判成「被 iframe 挡住了」。
  // 各层之间没有先后关系，一起标：嵌三层原来是三次串行注入往返
  await Promise.all((chain || []).map((link) => put(link.parent, { tok: link.tok })));
  try {
    // ① 顶层命中测试：主判据，滚动过的页面上也可靠
    const probe = await cdpProbeHit(tabId, mark, x, y);
    if (probe && probe.ok === false && probe.kind === "occluded") return probe.blocker || "(顶层页面压着别的元素)";

    // ② 深检查：能用时连中间帧里的遮罩也看得见；报错（滚动过就会）只作罢，不放行也不拦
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
    if (attrs["data-aic-hit"] === mark) return null; // 打到的就是它（或承载它的那层 iframe）
    return (
      "<" +
      String(node?.nodeName || "?").toLowerCase() +
      (attrs.id ? ` id="${String(attrs.id).slice(0, 40)}"` : "") +
      (attrs.class ? ` class="${String(attrs.class).slice(0, 40)}"` : "") +
      ">"
    );
  } finally {
    // 清记号同理，一起发
    await Promise.all(
      marked.map(([fid, args]) => inFrame(tabId, fid, pageAgent, ["markhit", { ...args, clear: true }]).catch(() => {}))
    );
  }
}

/** 从某个帧一路往上，列出「它被装在哪个父帧的哪个 iframe 元素里」 */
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

/**
 * 单字符键的 code/keyCode（US 布局），键位规格照 Playwright 的 USKeyboardLayout 提炼
 * （key/code/keyCode 三元组），不自己现编。KEYS 那 14 个白名单曾是能力边界：
 * 「按 / 聚焦搜索」「Cmd+K 命令面板」「列表里按 j/k」这类快捷键根本发不出来，
 * 而报错还把它钉成了正确行为。
 */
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

/** key 字符串 → {key, code, keyCode, text?, shift?}；认不出返回 null */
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


/**
 * 把「ref / selector / x-y 三选一」解析成一对视口坐标，连同「打在什么上面」的说明。
 *
 * click 和 hover 共用这一段。抽出来不是为了少写几行，是为了**不可能写歪**：
 * 只要哪个动作自己又写一遍寻址，迟早会漏掉三选一互斥、或漏掉可操作性检查，
 * 而漏掉之后的表现是「工具报成功、其实动的是别的元素」——最难认的那一类。
 *
 * verb 只进报错文案（「什么都没点」/「什么都没悬停」）。
 */
/**
 * 把键盘的目标先聚焦好，并回答「焦点落到了谁身上」。
 *
 * type_text 和 press_key 共用这一条——**不是两份**。键盘事件是发给「有焦点的那个」的，
 * 而聚焦的正确做法在这个项目里不是 `DOM.focus`，是**照 click 那条完整管线点一下**：
 * 可操作性检查（被遮住/禁用的输入框打字同样是静默失败）、事后验命中（点歪了的话
 * 后面的字会打进别的输入框，比点歪一次更糟）、OOPIF 里的目标要把会话一起带回来
 * （帧内元素聚焦后仍按标签页会话发键，等于对着父页面打字）。这些每一条都是踩出来的，
 * 复制第二份的那一刻就会漏掉其中一条。
 *
 * 返回 sessionId（OOPIF 里的目标才非空，随后的 Input.* 必须发到它上面）和一句
 * 人能看懂的 what——调用方拿它当返回值里的 `focused`，让模型确认聚焦对了没有。
 */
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
    // 帧内坐标画到顶层就是指错地方（同 click / hover），跨进程帧里干脆不画箭头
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

/**
 * 点完之后**回页面问一句焦点到底落上了没有**。落在 `<body>` 上就是没落上，当场报错。
 *
 * 为什么非要多问这一句：命中见证（clickVerified）验的是「这一下打中了谁」，它
 * 在事件**进得了页面**的前提下才有意义。2026-09-04 真机（Chrome 152、装了十几个扩展
 * 的日常 profile、后台标签页）撞到过一种更坏的形态——焦点模拟开着、`document.hasFocus()`
 * 为真、调试器活着、紧跟其后的 `Runtime.evaluate` 一切正常，可
 * `Input.dispatchMouseEvent` / `Input.insertText` **一条都没进渲染进程**：页面上
 * 没有 click、没有 focus、没有 input 事件，输入框的值一个字符都没变，
 * 而工具照报 `{"typed":"..."}`。**这正是本项目最忌讳的静默做错事**，
 * 而且它比点歪还难查：返回值、见证、后续求值全都是好的。
 *
 * （成因 0.53.5 查到底了：是 agent 自己的输入护盾把自己的输入吃掉了——放行窗是
 * 时间括号，而护盾在渲染进程派发那一刻才判，事件迟到 2.27s 就落在窗外。
 * 根因已修，这条断言留着当第二道闸。）
 *
 * 判据取**最保守**的那一档——只在焦点仍停在 `<body>`/无处时报错。落到包装元素、
 * shadow 宿主、iframe 上都算落上了（那些都是正常形态），所以不会误伤。
 * 目标本来就是 `<body>`（designMode 那种）时跳过这条。
 * 问不出来（求值失败）也不报错：这条是补刀，不是新的失败源。
 */
async function assertFocusLanded(tabId, sessionId, ref, tag, verb, clickHit = false) {
  if (String(tag || "").toLowerCase() === "body") return;
  // **点中了却没聚焦上，是合法形态，不许报错。**见证真的看到了事件（clickHit 来自
  // eventsSeen，不是宽一档的 verified:"hit"）就意味着事件确实进了页面（浏览器自己报的
  // pointerdown/mousedown 落点），那么焦点仍在 <body> 只说明这个
  // 目标本来就不可聚焦——`press_key(ref=<li>, key:"j")` 这种「先指一下列表再按 j/k」
  // 正是这个样子，键本来就该打给页面。0.53.4 刚加这条断言时漏了这一档，把它误伤成
  // 「什么都没按」。事件真的没进页面时见证一定看不到事件（它靠的就是那些事件），
  // 所以收窄之后要抓的那一类一个都不会漏。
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
  // 只给了 x 或只给了 y 也算「打算按坐标点」：那时该报「坐标要成对给」，
  // 而不是当没看见、转头按 ref 点——后者是在替调用方猜他想干嘛
  const hasXY = (x !== undefined && x !== null) || (y !== undefined && y !== null);
  const rn = normRoleNameSpec({ role, name });
  if (rn.provided && !rn.valid && !hasRef && !hasSel && !hasXY) {
    throw new Error(`role / name 不能为空字符串，什么都没${verb}。请提供非空的 name 或 role（或改用 ref / selector / x,y）。`);
  }
  // 同时给多个的话，「到底按哪个点的」只有实现自己知道，返回值里看不出来——
  // 那正是「报成功、做错事」的温床。宁可拦下让调用方明确。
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

  // browser_find 和 activeDialog 给的 ref_b… 走全程 CDP 那条路：
  // 滚进视口、可见性、遮挡、坐标全由浏览器自己回答，一次注入都不做。
  // 这里**不是**平行的第二条点击管线——它只负责把 ref 变成一对坐标 + 一份校验结论，
  // 之后下发事件、事后验命中还是同一段代码。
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
        // 坐标是那一帧自己的局部坐标，跟顶层视口不是一套。不说明的话，返回值里
        // 一个 (80, 25) 会被当成顶层坐标去和别的元素比位置
        ...(r.sessionId ? { coordSpace: "跨进程 iframe（OOPIF）内部坐标" } : {}),
      },
      target: null, // 事后验命中走 CDP 那套（见 clickVerifiedNode），不是注入式的 witness
      backendNodeId: nodeHandle.backendNodeId,
      hitCtx: r.hitCtx,
    };
  }

  if (hasSel) {
    // 选择器只负责把目标变成一个真 ref，随后的一切与 ref 寻址完全相同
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
      // 裸坐标没有「目标元素」可比对，至少保证坐标在视口内、并告诉调用方打在了什么上面
      // 走 CDP 的 Runtime 域，不再为这一件小事注入内容脚本：
      // 一次 chrome.scripting.executeScript 要装载注入框架、序列化整个 pageAgent
      // （近千行）再编译，而这里只需要「视口多大 + 这个点上是谁」。
      // 裸坐标点击是唯一还剩注入的一条点击路径，收掉它之后 click 全线不再注入。
      const p = await cdpPointInfo(tabId, Number(cx), Number(cy));
      if (p && p.error) throw new Error(p.error);
      if (p && p.hit) info.hit = p.hit;
    }
  }
  return { cx, cy, what, info, target };
}

/**
 * 一次点击 = 移过去 + 按下 + 抬起。
 *
 * 三条**一次性发出去，不逐条 await**。顺序照样是对的，两条理由：
 *   · chrome.debugger.sendCommand 是同步入队的，同一个 target 上 CDP 按发出顺序处理；
 *   · 渲染进程的输入事件队列本身也是有序的，所以 mouseMoved 引起的 :hover 仍然在
 *     mousePressed 被处理**之前**生效——逐条 await 并不会带来额外的保证。
 *
 * 换来的是把三次进程往返压成一次。平时这是几毫秒的事，但后台标签页不产帧时
 * 实测单条 mouseMoved 要 5 秒（见交接简报第五节），那里差的是 5s 与 15s。
 */
/** Input.dispatchMouseEvent 的 buttons 位掩码（协议：Left=1/Right=2/Middle=4/Back=8/Forward=16） */
const BUTTONS_MASK = { left: 1, right: 2, middle: 4, back: 8, forward: 16 };

async function clickAt(tabId, x, y, { button = "left", clickCount = 1, modifiers = 0, sessionId = null } = {}) {
  const base = { x, y, button, clickCount, modifiers };
  // 目标在 OOPIF 里时发到它自己的会话上，坐标就是那一帧的局部坐标——**不要换算成
  // 顶层坐标再发给标签页会话**。实测两条都能点中，但换算那条要自己合成父帧的变换，
  // 旋转/缩放的帧上必然算歪；发给本会话是浏览器自己算，旋转 20° 的帧也照样准。
  const send = (p) => cdpSession(tabId, sessionId, "Input.dispatchMouseEvent", p);
  // buttons 必须传：不传的话页面里 mousedown 期间 event.buttons 恒为 0，
  // 判它的东西不少——拖拽库、滑块（mousemove 里 e.buttons===1 才跟手）、canvas、地图。
  // Playwright 在 move/down/up 每一条上都传。语义：事件发生时**按着**的键的掩码
  // （released 那一刻键已抬起，回 0）。
  const bm = BUTTONS_MASK[button] || 0;
  await Promise.all([
    send({ ...base, type: "mouseMoved", button: "none", buttons: 0 }),
    send({ ...base, type: "mousePressed", buttons: bm }),
    send({ ...base, type: "mouseReleased", buttons: 0 }),
  ]);
}

/**
 * 问页面：刚才那一下是不是被 **agent 自己的输入护盾**吃掉了。
 *
 * 只在「一个事件都没观测到」时问，正常路径一次往返都不多花。
 * 护盾分辨真人和 agent 靠的是放行窗这个时间括号（事件层面分不出，见 installShield），
 * 而括号的判定发生在**渲染进程派发那一刻**。页面被拖住时 agent 自己的输入会迟到到
 * 窗外被自家护盾拦下，而 Input.* 的回执、调试器、后续 Runtime.evaluate 全是好的——
 * `window.__aicShieldAte` 是那种情况唯一的物证。
 */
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
  // 认死这条记录的形状再用它。这条探针问的是页面，而页面上什么都可能有——
  // 形状对不上就当没问出来，绝不能凭一个说不清的返回值去报「被护盾吃了」
  if (!o || !Number.isFinite(o.n) || !Number.isFinite(o.wall) || o.wall < since) return null;
  return o;
}

/**
 * 给校验结果打一个「见证**真的看到了事件**」的暗记。
 *
 * 非枚举是有意的：这几个结果对象会被 `Object.assign(info, v)` / `{...v}` 铺进工具的
 * 返回值给模型看，而这是一条内部判据，不是给模型的信息。非枚举的属性两种铺法都带不走，
 * 又不必在每个铺的地方记得 delete 一次（那种清单迟早会漏一处）。
 */
function markEventsSeen(o) {
  return Object.defineProperty(o, "eventsSeen", { value: true, enumerable: false });
}

/** 被自家护盾吃掉时的那句话：谁吃的、迟到多久、下一步做什么 */
function shieldAteError(ate, verb = "点") {
  return new Error(
    `这一下被 agent 自己的输入护盾拦下了——**什么都没${verb}**（不要当成做过了）。` +
      `护盾靠放行窗的时间括号分辨真人和 agent（事件层面分不出谁是谁），而这一次事件晚了 ` +
      `${ate.lateMs}ms 才被渲染进程派发（被拦下的是 ${ate.type}），那时窗已经关了。` +
      `页面此刻多半正被别的扩展注入的框架或一次导航拖住。直接重试这一步；` +
      `反复如此就让用户把这张页切到前台看一眼，或改用 browser_set 直接设值（它不走输入管线）。`
  );
}

/**
 * 按 ref 点击：下发前后各问一次页面，确认浏览器在**下发那一刻**命中的就是目标。
 *
 * 下发前的可操作性检查再严也只管得到「量的时候」；坐标要经好几次进程往返才变成
 * 真的点击，中间页面动一下就全废了。所以这里补一道事后校验，拿的是浏览器自己的
 * 命中结果（pointerdown/mousedown 的 target），比我们算的任何东西都硬。
 *
 * 三种结局：
 *   · 命中的是目标（或它的后代）→ 正常返回 verified:"hit"
 *   · 命中的是别人            → **抛错**，并说清实际打在了什么上面
 *   · 一个事件都没观测到       → 多半是这一下触发了导航（注入世界被换掉了），
 *                              如实返回 verified:"unknown"，不假装验证过
 * 右键/中键没有 click 事件，只校验 down 的落点。
 */
async function clickVerified(tabId, frameId, idx, x, y, opts = {}) {
  const armed = await inFrame(tabId, frameId, witnessRefInPage, ["witness", { arm: true, idx }]).catch(() => null);
  const sentAt = Date.now();
  try {
    await clickAt(tabId, x, y, opts);
  } catch (e) {
    // 下发本身炸了也要把监听器收掉，不能在用户页面上留一个一直录着的东西
    if (armed && armed.ok) await inFrame(tabId, frameId, witnessRefInPage, ["witness", { idx }]).catch(() => {});
    throw e;
  }
  if (!armed || !armed.ok) return { verified: "unknown", why: "页面没能装上校验监听器" };

  const seen = await inFrame(tabId, frameId, witnessRefInPage, ["witness", { idx }]).catch(() => null);
  if (!seen || !seen.ok) {
    // 注入世界没了 = 页面导航了 = 这一下多半是生效了（点了个链接/提交了表单）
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
  // eventsSeen 是**见证真的看到了事件**，比 verified:"hit" 严：node 那条路上
  // `after?.ok`（那个点上现在还是目标）也会报 hit，可它证明不了事件进过页面。
  // assertFocusLanded 要的正是「事件进没进页面」这一件事，所以只认 eventsSeen
  if (hitTarget) return markEventsSeen({ verified: "hit" });
  // 一个事件都没观测到——「页面在捕获阶段拦掉了」这句话有一个具体得多的答案要先排除：
  // **拦掉它的可能正是 agent 自己的输入护盾**（见 shieldAteSince）。是的话必须报错，
  // 不能含糊成 unknown：unknown 的意思是「没法确认」，而这一种是确定没做成。
  {
    const ate = await shieldAteSince(tabId, null, sentAt - 50);
    if (ate) throw shieldAteError(ate);
  }
  return {
    verified: "unknown",
    why: "没有观测到落在目标上的 pointerdown/mousedown，也没看到打在别处（页面可能在捕获阶段拦掉了事件）",
  };
}


/**
 * 把 `upload_file` 的 ref_b 那条路临时打上的属性从页面上摘掉。
 *
 * 摘不掉不算失败——文件可能已经放进去了，为了一个残留属性把整次上传报成错是本末倒置。
 * 但**必须尽力摘**：留在用户 DOM 上的每一个属性都可能改变页面的 CSS 选择器行为。
 * 走的是和 grabMarkedElement 同一套「主文档 + 所有帧」的表达式，因为元素可能在子帧里。
 */
async function clearStamp(tabId, frameId, attr) {
  try {
    // 摘到了就收工。绝大多数上传都在这一帧里，不必再为它多花一次全帧往返
    if (Number(await inFrame(tabId, frameId || 0, removeStampInPage, [attr])) > 0) return;
  } catch {}
  // 这一帧里没有：元素在别的帧里（ref_b 不带帧号，帧是下面那轮探测才定下来的）。
  // 补一次全帧扫。失败一样不作数——为一个残留属性把整次上传报成错是本末倒置。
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
