// 用直连 CDP 实现 sw.js 需要的那部分 chrome.* API。
// 目的只有一个：**让 extension/sw.js 那 7000 行工具层一行都不用改**，就能跑在
// 没有扩展的浏览器上——同一份工具层，两个传输层，绝不分叉成两份实现。
// 入口是 createChromeShim(browser, opts)，返回 {chrome, sendToSw, setOnFromSw, rebind, stats}。
//
// 目的只有一个：**让 extension/sw.js 那 7000 行工具层一行都不用改**，就能跑在
// 没有扩展的浏览器上。点前可操作性检查、点后 clickVerified、ref 停稳检测、
// 见证监听器、跨帧几何换算——那些都是踩出来的，分叉成两份实现是最坏的选择。
//
// 已经量过的前提（2026-07-30）：sw.js 在 Node 里 import 只要 5ms，且**没有用到
// 任何 service worker 专属 API**（没有 self.、没有 install/activate、没有
// importScripts、没有 OffscreenCanvas）。它只碰 chrome.*，所以补齐 chrome.* 就够。
//
// ---------------------------------------------------------------------------
// 三处必须对准的地方，动这个文件先读完
//
// ① frameId 有两套，不能混。
//    chrome.scripting 给的是**整数**（主框架 0），ref 里的 `ref_3@f7` 就是它，
//    inFrame() 也按整数收。而 CDP 给的是**十六进制串**（DOM.describeNode、
//    DOM.getFrameOwner、Page.getFrameTree）。sw.js 两套都在用、各走各的路径。
//    所以 shim 必须把整数那套仿出来：frameNum() 双向映射，主框架恒为 0。
//    混了不会报错，只会静默定位到错的帧上。
//
// ② 隔离世界必须跨调用存活。
//    pageAgent 把 ref 表（idx -> 元素）存在世界的全局里。扩展的 executeScript
//    每次都落在**同一个**内容脚本世界，状态自然留着。如果 shim 每次调用都
//    Page.createIsolatedWorld，ref 会在下一次调用里全部失效——症状是
//    「read_page 拿到的 ref 一个都点不动」。所以按帧缓存 contextId，
//    只在导航/上下文销毁时作废（照 Puppeteer 的做法，靠 Runtime 的事件）。
//
// ③ OOPIF 要在它自己的会话里注入。
//    跨进程 iframe 自成 target，父会话对它报 "No frame for given id found"
//    （sw.js 里那条注释说的就是这个）。所以 executeScript 的 allFrames 要
//    遍历「本会话的帧树 + 每个已 attach 的子会话的帧树」。
// ---------------------------------------------------------------------------

import fs from "node:fs";
import path from "node:path";
import { log } from "./browser-launch.mjs";

const WORLD_NAME = "aic_isolated";

/* chrome.* 的 API 既支持回调也支持 Promise，两种都要接。错误按真 Chrome 的规矩放进 lastError，不往调用点扔 */
function dual(fn) {
  return function (...args) {
    const cb = typeof args[args.length - 1] === "function" ? args.pop() : null;
    // fn 同步抛（参数不对、byTabId 找不到）也要走回调那条路：真 Chrome 是把
    // 错误放进 lastError 再调回调，不是把异常扔回调用点。
    let p;
    try {
      p = Promise.resolve(fn(...args));
    } catch (e) {
      p = Promise.reject(e);
    }
    if (!cb) return p;
    // 回调自己抛出来的异常必须就地吞掉并记一行：这里返回的 promise 没有任何人接，
    // 漏出去就是一次 unhandledRejection——Node 默认直接把 MCP server 进程带走，
    // 而现场只剩「下一次 tools/call 干等到超时」。真 Chrome 同样是「记一条、
    // 别的监听器照常」（见 evt() 里同样的处理）。
    const safe = (fn2) => {
      try {
        fn2();
      } catch (e) {
        console.error("[shim] chrome.* 回调抛了:", e?.stack || e?.message || e);
      }
    };
    p.then(
      (v) => {
        lastError.value = undefined;
        safe(() => cb(v));
      },
      (e) => {
        // sw.js 的 cdp()/attach() 都是在回调里读 chrome.runtime.lastError 判成败，
        // 所以必须在**调回调之前**放上去，回调返回后立刻撤掉（和 Chrome 一致：
        // 出了这个回调再读就是 undefined）。
        lastError.value = { message: String(e?.message || e) };
        safe(() => cb(undefined));
        lastError.value = undefined;
      }
    );
    return undefined;
  };
}

const lastError = { value: undefined };

/** 极简事件源，形状和 chrome.events.Event 一致（addListener / removeListener / hasListener + 内部 emit） */
function evt() {
  const set = new Set();
  return {
    addListener: (fn) => set.add(fn),
    removeListener: (fn) => set.delete(fn),
    hasListener: (fn) => set.has(fn),
    emit(...args) {
      for (const fn of [...set]) {
        try {
          fn(...args);
        } catch (e) {
          // 一个监听器出错不该带塌其它的
          console.error("[shim] 监听器抛了:", e?.message || e);
        }
      }
    },
  };
}

/*
 * 文件落盘的 storage 区。多个 MCP 进程共享同一个浏览器时，状态也要共享。
 *
 * 反过来说：**不共享同一个浏览器的就不许共享这个文件**，所以 file 得按 profile 分——
 * 这里只管读写，分不分由调用方决定，别在这层想办法补救。
 */
function storageArea(file, { stamp = null, notify = null } = {}) {
  // stamp 可以是函数：换绑到新浏览器时印会变（见 createChromeShim 的 rebind），
  // 而这个区是在 shim 构造时就建好、之后一直用同一个对象的。
  const stampNow = () => (typeof stamp === "function" ? stamp() : stamp);
  const read = () => {
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      // session 区的语义是「浏览器关掉就清空」。文件不会自己消失，所以给它盖上
      // 浏览器实例的印；印不对说明是上一个浏览器留下的，当空的。
      // 印是什么、为什么不能用 wsUrl 里的 GUID，见 createChromeShim 里 instanceStamp。
      const st = stampNow();
      if (st && raw.stamp !== st) return {};
      return raw.data || {};
    } catch {
      return {};
    }
  };
  const write = (data) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ stamp: stampNow(), data }));
    fs.renameSync(tmp, file); // 原子替换：别让别的进程读到半个文件
  };
  return {
    get: dual(async (keys) => {
      const all = read();
      if (keys == null) return all;
      if (typeof keys === "string") return keys in all ? { [keys]: all[keys] } : {};
      if (Array.isArray(keys)) {
        const out = {};
        for (const k of keys) if (k in all) out[k] = all[k];
        return out;
      }
      // 对象形式：值是默认值
      const out = { ...keys };
      for (const k of Object.keys(keys)) if (k in all) out[k] = all[k];
      return out;
    }),
    // set/remove 要发 onChanged：真 chrome.storage 每次写都发，扩展侧完全可能
    // 靠它做「别的上下文改了配置就重画」。少了它不会报错，只会**静默不更新**
    // ——这个项目最不能出的那类问题。changes 的形状照 Chrome 来：
    // {键: {oldValue?, newValue?}}，值没变的键不进 changes。
    set: dual(async (obj) => {
      const before = read();
      write({ ...before, ...obj });
      if (!notify) return;
      const changes = {};
      for (const k of Object.keys(obj)) {
        if (k in before && JSON.stringify(before[k]) === JSON.stringify(obj[k])) continue;
        changes[k] = { newValue: obj[k], ...(k in before ? { oldValue: before[k] } : {}) };
      }
      if (Object.keys(changes).length) notify(changes);
    }),
    remove: dual(async (keys) => {
      const all = read();
      const changes = {};
      for (const k of [].concat(keys)) {
        if (k in all) changes[k] = { oldValue: all[k] };
        delete all[k];
      }
      write(all);
      if (notify && Object.keys(changes).length) notify(changes);
    }),
  };
}

/*
 * 造一套 chrome.*，装到 globalThis 上。
 *
 * @param browser  cdp/client.mjs 的 Browser
 * @param opts.manifest        extension/manifest.json 的内容（getManifest 用）
 * @param opts.stateDir        storage 落盘目录，**必须是按 profile 分的**（理由见下面
 *                             chromeShim.storage 那段；bridge.mjs 的 shimStateDir 负责给）
 * @param opts.instanceStamp   这一个浏览器实例的印，session 区靠它认「是不是上一个
 *                             浏览器留下的」。见下面 instanceStamp 那段
 * @param opts.stripHeadlessUA attach 时把 UA 里的 Headless 抹掉
 * @returns {{chrome, port, sendToSw, onFromSw}}
 */
export function createChromeShim(browser, opts = {}) {
  const { manifest = {}, stateDir, stripHeadlessUA = true } = opts;
  // browser / client 都是 **let**：CLI 模式下浏览器中途退出时，这个 shim 要原地
  // 换绑到新起的那个浏览器上（见文件末尾的 rebind）。sw.js 是 ESM、一个进程只
  // import 得了一次，它模块顶层拿到的 connectNative 管子属于**这一个** shim，
  // 所以恢复的正路是换掉 shim 脚下的浏览器，而不是再建一个 shim。
  let client = browser.client;

  // ------------------------------------------------------ 浏览器实例的印
  //
  // session 区的语义是「浏览器关掉就清空」，而文件躺在 profile 目录里不会自己消失，
  // 所以要一枚**一个浏览器实例一个、活着期间不变**的印来认出「这份是上一个浏览器
  // 留下的」。
  //
  // 原来取的是 wsUrl 里那个 browser GUID。它在端口模式下没问题，但**默认传输是管道**
  // （USE_PIPE = !KEEP_BROWSER，见 browser-launch.mjs），管道模式下 wsUrl 恒为 null，
  // `String(null).split("/").pop()` 一律是字符串 "null" —— 每个浏览器盖出来的印都一样，
  // 于是 session 区永不清空：上一个浏览器的会话归属和 tabId 会被这一个 ensureRestored
  // 读回来，认领到别的标签页上（tabId 是 targetId 的 SHA1，只在一个浏览器里有意义）。
  //
  // 现在优先用调用方给的 instanceStamp（bridge.mjs 传 `pid:startedAt`，两种传输都有，
  // 而且同一个浏览器被多个 MCP 进程认领时算出来的是同一枚——正是 session 要的语义）。
  // 没给就退回 GUID；两样都没有（假 browser / 管道且调用方没传）就本进程随机一枚：
  // 管道模式下浏览器本来就跟着本进程走，「一个进程一个实例」正好是对的。
  // let：换绑到新浏览器时要跟着换一枚新印，否则 session 区会把上一个浏览器
  // 留下的会话归属和 tabId 读回来（tabId 是 targetId 的 SHA1，只在一个浏览器里有意义）。
  let instanceStamp =
    opts.instanceStamp ||
    (client.wsUrl ? String(client.wsUrl).split("/").pop() : null) ||
    `p${process.pid}-${Math.random().toString(36).slice(2, 10)}`;

  // ---------------------------------------------------------------- 帧编号
  //
  // 每个标签页一套：主框架 0，其余按出现顺序 1,2,3…（和扩展的语义一致）
  /** tabId -> {toNum: Map<cdpFrameId, number>, toId: Map<number, cdpFrameId>, next} */
  const frameMaps = new Map();
  function fmap(tabId) {
    let m = frameMaps.get(tabId);
    if (!m) {
      m = { toNum: new Map(), toId: new Map(), next: 1 };
      frameMaps.set(tabId, m);
    }
    return m;
  }
  function frameNum(tabId, cdpFrameId, { isMain = false } = {}) {
    const m = fmap(tabId);
    if (m.toNum.has(cdpFrameId)) return m.toNum.get(cdpFrameId);
    const n = isMain ? 0 : m.next++;
    m.toNum.set(cdpFrameId, n);
    m.toId.set(n, cdpFrameId);
    return n;
  }
  function frameIdOf(tabId, num) {
    return fmap(tabId).toId.get(Number(num)) || null;
  }
  /*
   * 帧退休：把已经不存在的帧从编号表里摘掉。
   * **`next` 不回退、号码永不复用**——回退了的话，模型手上那个「第 7 帧」在导航之后
   * 会指到一个不同的帧上，工具照样报成功。不复用则旧号码只会查不到，如实报错。
   * 两个退休时机都要：`Page.frameDetached`（单个 iframe 被移除）和主框架导航
   *（旧文档连同它所有子帧一起作废，逐帧事件不会补齐），各自只覆盖一半。
   */
  /**
   * **`next` 不回退、号码永不复用**——这是这个函数最要紧的一条。回退了的话，
   * 模型手上那个「第 7 帧」在导航之后会指到一个**不同的**帧上，工具照样报成功，
   * 正是这个项目最忌讳的「静默做错对象」。不复用则旧号码只会查不到，如实报错。
   *
   * 为什么必须有它：编号表原来只在标签页销毁时整张删。实测（真 Chrome 151 +
   * /frames-hard，8 次结构完全相同的导航）帧号从 19 涨到 155——一张长期停着的
   * 标签页转一天就是几万条。
   *
   * 两个退休时机都要（各自漏一半）：
   *   · `Page.frameDetached`：单个 iframe 被移除。实测这条不覆盖「整页换掉」——
   *     同一轮里 frameAttached 114 次而 frameDetached 只有 60 次。
   *   · 主框架导航：旧文档连同它所有子帧一起作废，逐帧事件不会补齐。
   */
  function retireFrame(tabId, cdpFrameId) {
    const m = frameMaps.get(tabId);
    if (!m) return;
    const num = m.toNum.get(cdpFrameId);
    if (num === undefined) return;
    m.toNum.delete(cdpFrameId);
    m.toId.delete(num);
    worldByFrame.delete(cdpFrameId);
  }
  /** 主框架导航：除主框架自己外，这个标签页上其余帧号全部退休 */
  function retireSubframes(tabId, mainFrameId) {
    const m = frameMaps.get(tabId);
    if (!m) return;
    for (const fid of [...m.toNum.keys()]) if (fid !== mainFrameId) retireFrame(tabId, fid);
  }

  // -------------------------------------------------------- 会话与子会话
  //
  // sessionId -> tabId（含 OOPIF 的子会话，它们也要能回答「你属于哪个标签页」，
  // 因为 chrome.debugger 的事件 source 是 {tabId, sessionId}）
  const sessionTab = new Map();
  /** tabId -> Set<sessionId>：这个标签页下所有 OOPIF 子会话 */
  const childSessions = new Map();
  /** 子会话 -> 它挂在哪个会话下（补发 attachedToTarget 时要按层次补） */
  const sessionParent = new Map();
  /** 子会话 -> attach 时的 targetInfo（补发时要原样带上） */
  const sessionInfo = new Map();
  /** 已被 sw.js「attach」的标签页（我们自己的 CDP 会话一直在，这只是账面状态） */
  const attachedTabs = new Set();
  /** tabId -> "loading" | "complete" */
  const loadState = new Map();
  /*
   * 工具层花掉的两种「往返」的**确定性记账**（只增不减，从 stats() 里读）：
   * cdpCommands = 工具层下发的 `chrome.debugger.sendCommand` 次数；
   * injections  = 工具层调 `chrome.scripting.executeScript` 的次数。
   * 记的是**次数**这种与负载无关的整数，好让「哪条路更省往返」可以被确定地断言。
   */
  /**
   * 为什么要它：e2e 里「ref_b（CDP 寻址）比 ref_N（注入寻址）便宜」这条断言原来是拿
   * **墙钟**比的——同机器上跑着浏览器、测试站和别的测试，两组样本大幅重叠，中位数
   * 谁在前全看负载尖峰落在谁头上，于是它时抖时好（记忆 no-wallclock-ratio-asserts-in-ci
   * 记的就是这个教训：线性实现也能抖出 20~25 倍）。而这条断言真正要钉住的东西
   * 根本不是「快多少毫秒」，是**两条路各自要花几次过桥往返**——那是个确定的整数，
   * 与负载无关，还能做变异验证（人为多加一次往返，断言当场变红）。
   *
   * cdpCommands = 工具层下发的 `chrome.debugger.sendCommand` 次数；
   * injections  = 工具层调 `chrome.scripting.executeScript` 的次数（注入路的成本大头，
   * 它自己内部还要并发下发每一帧）。
   */
  const counters = { cdpCommands: 0, injections: 0 };
  /** cdpFrameId -> {contextId, sessionId} 我们那个隔离世界。**键只有 frameId 一种**，
   * 别按 sessionId 去删它（原来就删错过，见 forgetSession） */
  const worldByFrame = new Map();

  function tabOfSession(sessionId) {
    if (!sessionId) return null;
    return sessionTab.get(sessionId) ?? null;
  }

  /*
   * 一个 CDP 会话没了：**四张按 sessionId 存的表要一起清**（sessionTab / childSessions /
   * sessionParent / sessionInfo），连着孙会话一起收——Chrome 不为孙会话补送
   * detachedFromTarget，靠等事件是等不到的。
   * worldByFrame 那一笔要留神：**它是按 frameId 存的，不是按 sessionId**，
   * 这里按值里的 sessionId 反查着删。
   */
  /**
   * 收口成一个函数是因为原来它们是散在两处各删一半的，结果 sessionParent / sessionInfo
   * 从头到尾一次都没删过——每个跨进程 iframe（广告位、嵌入播放器、埋点）每次 attach
   * 都留两笔，长跑的 CLI 会话就一路涨。实测 2 万次 attach/detach 之后 GC 完仍多占 15MB。
   *
   * worldByFrame 那一笔尤其要留神：**它是按 frameId 存的，不是按 sessionId**
   * （见 worldFor）。原来写的是 `worldByFrame.delete(sessionId)`，永远删不中任何东西，
   * 看着像清理、实际是空转。这里按值里的 sessionId 反查着删。
   */
  function forgetSession(sid) {
    if (!sid) return;
    // 连着孙辈一起收。**Chrome 不会为孙会话补送 detachedFromTarget**：
    // OOPIF 里再嵌一个 OOPIF（/frames-hard 那一格）时，父 OOPIF 的会话断掉之后，
    // 孙会话的 detach 事件一次都不来。实测（真 Chrome 151，6 轮结构相同的导航）
    // 每轮正好漏一条、只增不减，父会话早已不在——靠等事件是等不到的，
    // 而「子会话活得比父会话久」本来就不成立，所以由我们自己按层次收。
    const stack = [sid];
    while (stack.length) {
      const s = stack.pop();
      for (const [child, parent] of sessionParent) if (parent === s) stack.push(child);
      const t = sessionTab.get(s);
      if (t != null) childSessions.get(t)?.delete(s);
      sessionTab.delete(s);
      sessionParent.delete(s);
      sessionInfo.delete(s);
      for (const [k, v] of worldByFrame) if (v.sessionId === s) worldByFrame.delete(k);
    }
  }

  /**
   * 按 tabId 拿页面记录。走 Browser 的 #byTab 索引（tryByTabId），不再线性扫 targets。
   *
   * 老 Browser 桩（测试里的假 browser）可能没有这个方法，退回原来的线性扫描——
   * 这一层的正确性不该被桩的完备度绑住。
   */
  function pageOfTab(tabId) {
    if (tabId == null) return null;
    if (typeof browser.tryByTabId === "function") return browser.tryByTabId(tabId);
    return [...browser.targets.values()].find((t) => t.tabId === tabId && t.type === "page") || null;
  }

  /**
   * 这条页面级事件说的是不是**这个标签页的主框架**。
   *
   * 不核对的话，广告 iframe / OOPIF 子会话的 frameStartedLoading / frameStoppedLoading
   * 会被当成整页的加载状态：sw.js 的 waitForLoad 看见 "complete" 就放行，navigate
   * 返回的是半张页。主框架的 CDP frameId 恒等于页面 target 的 id（见 bindPage）。
   *
   * Page.loadEventFired 不带 frameId（它本来就是整页的），对它只核对「是不是从这个
   * 标签页自己那条会话上来的」——OOPIF 子会话也会发它。
   */
  function isMainFrameEvent(tabId, frameId, sessionId) {
    const rec = pageOfTab(tabId);
    if (!rec) return false;
    if (frameId != null) return frameId === rec.targetId;
    return !sessionId || sessionId === rec.sessionId;
  }

  function bindPage(rec) {
    if (rec.sessionId) sessionTab.set(rec.sessionId, rec.tabId);
    frameNum(rec.tabId, rec.targetId, { isMain: true }); // 主框架的 CDP frameId == targetId
  }
  function onTargetCreated(rec) {
    if (rec.type !== "page") return;
    bindPage(rec);
    // 页面自己弹出来的页（target=_blank / window.open）要像扩展模式一样发 onCreated
    // 并带上 openerTabId。openerId 是 targetId，翻译成 opener 的 tabId。
    //
    // 这里**只忠实合成，不加判断**：认领归属的判据两种模式是同一套（sw.js 的
    // spawnIntents，按开窗那张页发的 Page.windowOpen 认因果），openerTabId 只是
    // 报给模型看的关系字段。真 Chrome 那边它甚至指不准（实测指向活动标签页，
    // 见 sw.js spawnIntents 上的取证），所以两边都不拿它当归属判据。
    const opener = rec.openerId ? browser.targets.get(rec.openerId) : null;
    // 真 Chrome 会把链接开出的页自动放进 opener 所在的标签组，桩照做——
    // close_all 按组扫（task/session 档）时才和扩展模式对得上
    if (opener?.tabId) {
      const g = [...groups.values()].find((x) => x.tabIds.has(opener.tabId));
      if (g) g.tabIds.add(rec.tabId);
    }
    tabsOnCreated.emit({
      id: rec.tabId,
      windowId: rec.windowId,
      url: rec.url,
      title: rec.title,
      ...(opener?.tabId ? { openerTabId: opener.tabId } : {}),
    });
  }

  // ------------------------------------------------------------ 事件分流
  const tabsOnCreated = evt();
  const tabsOnUpdated = evt();
  const tabsOnRemoved = evt();
  const tabsOnActivated = evt();
  // CLI/headless 只有一个虚拟窗口，焦点在哪个窗口这件事没有对应物——**成员必须在**
  // （sw.js 顶层就 addListener，缺了是同步 TypeError，整个 SW 起不来），但它永远不发：
  // 没发生的事就不该合成出来。
  const windowsOnFocusChanged = evt();
  /** 换活动页：忠实复刻浏览器语义（换了才发事件），不加任何判断 */
  const setActiveTarget = (targetId, tabId) => {
    if (browser.activeTargetId === targetId) return;
    browser.activeTargetId = targetId;
    if (tabId != null) tabsOnActivated.emit({ tabId, windowId: 1 });
  };
  const dbgOnEvent = evt();
  const dbgOnDetach = evt();

  function onCdpEvent(method, params, sessionId) {
    const tabId = tabOfSession(sessionId);

    // ① 先维护我们自己要用的状态
    if (method === "Target.attachedToTarget") {
      // 在某个标签页会话下 attach 到 OOPIF：记下归属，好让事件能报出 tabId
      const parentTab = tabId ?? null;
      if (parentTab != null) {
        sessionTab.set(params.sessionId, parentTab);
        if (!childSessions.has(parentTab)) childSessions.set(parentTab, new Set());
        childSessions.get(parentTab).add(params.sessionId);
        sessionParent.set(params.sessionId, sessionId || null);
        sessionInfo.set(params.sessionId, params.targetInfo);
        // 在这个子会话上再开一次 autoAttach：**OOPIF 里还能再嵌 OOPIF**，
        // 只在标签页会话上开的话，孙子那一层永远不会送来 sessionId，
        // 表现是「read_page 看不见 OOPIF 里再嵌的 OOPIF」。
        client
          .send(
            "Target.setAutoAttach",
            { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
            params.sessionId
          )
          .catch(() => {});
        // 焦点模拟也要给子会话下一份。
        //
        // sw.js 的 attach 只对**标签页会话**开了它（那条是为了「后台标签页收得到输入」）。
        // 但不渲染的跨进程 iframe（display:none 的 OOPIF）同样会被节流，它的任务
        // 排不上队——症状是跨帧几何认亲用的那个 postMessage token 时有时无，
        // 于是那个帧的 note 在「本身不可见」和「算不出来」之间偶发跳变。
        client
          .send("Emulation.setFocusEmulationEnabled", { enabled: true }, params.sessionId)
          .catch(() => {});
      }
    } else if (method === "Target.detachedFromTarget") {
      forgetSession(params.sessionId);
    } else if (method === "Page.frameStartedLoading" || method === "Page.frameStartedNavigating") {
      if (tabId != null && isMainFrameEvent(tabId, params.frameId, sessionId)) {
        loadState.set(tabId, "loading");
        tabsOnUpdated.emit(tabId, { status: "loading" }, tabInfoSync(tabId));
      }
    } else if (method === "Page.loadEventFired" || method === "Page.frameStoppedLoading") {
      if (tabId != null && isMainFrameEvent(tabId, params.frameId, sessionId)) {
        loadState.set(tabId, "complete");
        tabsOnUpdated.emit(tabId, { status: "complete" }, tabInfoSync(tabId));
      }
    } else if (method === "Page.frameDetached") {
      // 帧没了，它的号和它的隔离世界一起退休（见 retireFrame）
      if (tabId != null && params.frameId) retireFrame(tabId, params.frameId);
    } else if (method === "Page.frameNavigated") {
      // 导航后旧的隔离世界作废（②：不作废会拿着死 contextId 继续注入）
      const fid = params.frame?.id;
      if (fid) worldByFrame.delete(fid);
      if (tabId != null && params.frame && !params.frame.parentId) {
        const rec = pageOfTab(tabId);
        if (rec) rec.url = params.frame.url;
        // 只认**这个标签页自己的主框架**：OOPIF 子会话里，那个 iframe 的根帧同样
        // 没有 parentId，认错了就会把整张页的帧号全部误退休。用 targetId 比对是
        // 精确判据——主框架的 CDP frameId 恒等于页面 target 的 id（见 bindPage）。
        if (rec && rec.targetId === fid) retireSubframes(tabId, fid);
        tabsOnUpdated.emit(tabId, { url: params.frame.url }, tabInfoSync(tabId));
      }
    } else if (method === "Runtime.executionContextsCleared") {
      if (sessionId) for (const [k, v] of worldByFrame) if (v.sessionId === sessionId) worldByFrame.delete(k);
    } else if (method === "Runtime.executionContextDestroyed") {
      for (const [k, v] of worldByFrame) if (v.contextId === params.executionContextId) worldByFrame.delete(k);
    }

    // ② 再把事件按 chrome.debugger 的形状转给 sw.js。
    // 只转标签页/子会话上的事件，浏览器级的（Target.* 那些）不属于任何 tabId。
    if (tabId != null && !method.startsWith("Target.")) {
      const source = { tabId };
      // 事件来自 OOPIF 子会话时要带上 sessionId——sw.js 靠它把命令打回那个进程
      const rootRec = pageOfTab(tabId);
      if (rootRec && sessionId && sessionId !== rootRec.sessionId) source.sessionId = sessionId;
      dbgOnEvent.emit(source, method, params);
    } else if (tabId != null && (method === "Target.attachedToTarget" || method === "Target.detachedFromTarget")) {
      // 这两条 sw.js 要：attach 那条建 oopifSessions 表，detach 那条销它。
      // 只转 attach 不转 detach 的后果是那张表只增不减——死 sessionId 会被
      // holdOopifSessions 一直算进「跨进程帧」，往上面发命令只会拿到
      // "Session with given id not found"，而工具层以为那个帧还在。
      dbgOnEvent.emit({ tabId }, method, params);
    }
  }

  function onTargetDestroyed(rec) {
    if (rec.type !== "page") return;
    frameMaps.delete(rec.tabId);
    loadState.delete(rec.tabId);
    attachedTabs.delete(rec.tabId);
    for (const sid of childSessions.get(rec.tabId) || []) forgetSession(sid);
    childSessions.delete(rec.tabId);
    if (rec.sessionId) forgetSession(rec.sessionId);
    // 标签页没了，它在标签组里那笔也要销；组里最后一张页走掉，组就不存在了
    dropFromGroups(rec.tabId);
    tabsOnRemoved.emit(rec.tabId, { windowId: rec.windowId, isWindowClosing: false });
  }

  /*
   * 把三个监听器挂到**当前**的 browser/client 上，并把它已有的页登记进帧号表。
   * 换绑时先 unwire 再 wire，旧浏览器的事件一条都不许再流进来——它报的 tabId
   * 在新浏览器里指的是别的页（或查无此页），流进来就是静默做错对象。
   */
  let unwire = () => {};
  function wire() {
    for (const rec of browser.pages()) bindPage(rec);
    const offEvent = client.onEvent(onCdpEvent);
    const offCreated = browser.on("created", onTargetCreated);
    const offDestroyed = browser.on("destroyed", onTargetDestroyed);
    unwire = () => {
      // 桩 browser 的 on() 未必返回取消函数（e2e 那个假 browser 就是 `on: () => {}`）
      for (const off of [offEvent, offCreated, offDestroyed]) {
        try {
          off?.();
        } catch {}
      }
      unwire = () => {};
    };
  }
  wire();

  // ------------------------------------------------------------- 标签组（假的）
  //
  // CDP 没有标签组这个能力——它是 Chrome 的 UI 概念，只对扩展开放。
  // CLI/headless 模式下没人看标签条，所以这里只做账面记录，让 sw.js 的
  // 「会话专属标签组」那套逻辑照常走完。
  const groups = new Map(); // groupId -> {id, title, color, collapsed, tabIds:Set}
  let nextGroupId = 1;
  const groupInfo = (g) => ({
    id: g.id,
    title: g.title,
    color: g.color,
    windowId: 1,
    collapsed: !!g.collapsed,
  });
  const tabGroupsOnRemoved = evt();

  /**
   * 把一张标签页从它所在的组里摘掉；组空了就**真的删掉并报 onRemoved**。
   *
   * 这两件事在真 Chrome 里是一体的（最后一张页离开，组就不存在了），漏掉哪一半都会
   * 让 sw.js 的标签组逻辑走进死胡同：
   *   · 不删空组 → `tabGroups.query()` 一直返回早就没有的组，`dissolveOrphanGroups`
   *     每次冷启动都去解散一批幽灵组，而 groups 表只增不减。
   *   · 不报 onRemoved → 组账本（groupLedger）里那笔永远销不掉。
   * sw.js 对「组没了」是有准备的（groupInto 先 tabGroups.get，抛了就重建），
   * 所以这里照真 Chrome 来即可。
   */
  function dropFromGroups(tabId, except = null) {
    for (const g of [...groups.values()]) {
      if (g === except) continue;
      if (!g.tabIds.delete(Number(tabId))) continue;
      if (g.tabIds.size) continue;
      groups.delete(g.id);
      tabGroupsOnRemoved.emit(groupInfo(g));
    }
  }

  /**
   * 为什么不能只靠 Target.targetInfoChanged 事件：实测漏过——trace 里记下的页面标题
   * 是 "127.0.0.1:59087"（Chrome 在文档标题还不知道时用的那个回落值），而页面的
   * <title> 早就是「测试台」了。标题会进 trace、进 tabs_list、进模型上下文，
   * 记成回落值等于给模型喂错信息，所以在读的时候刷一次（一次往返，~1ms）。
   */
  async function refreshTarget(tabId) {
    const rec = pageOfTab(tabId);
    if (!rec) return;
    try {
      const { targetInfo } = await client.send("Target.getTargetInfo", { targetId: rec.targetId });
      if (targetInfo) {
        rec.url = targetInfo.url ?? rec.url;
        rec.title = targetInfo.title ?? rec.title;
      }
    } catch {
      // 标签页可能刚关掉；保持原样，交给调用方按「找不到」处理
    }
  }

  /**
   * 一次 `Target.getTargets` 把**所有**页的 url/title 刷新到最新。
   *
   * tabs.query 原来是每页一次 Target.getTargetInfo：sw.js 里有 16 处 tabs.query，
   * housekeeping / close_all / tabs_list 一次工具调用能连着调好几次，N 张页就是 N 次
   * 往返。getTargets 一次拿回全表，语义完全一样（同样是问浏览器要当下的 targetInfo），
   * 往返从 N 降到 1。
   */
  async function refreshAllTargets() {
    let infos;
    try {
      ({ targetInfos: infos } = await client.send("Target.getTargets"));
    } catch {
      return; // 连接刚断之类：保持原样，交给调用方按「找不到」处理
    }
    if (!Array.isArray(infos)) return;
    for (const info of infos) {
      const rec = browser.targets.get(info.targetId);
      if (!rec) continue;
      rec.url = info.url ?? rec.url;
      rec.title = info.title ?? rec.title;
    }
  }

  function tabInfoSync(tabId) {
    const rec = pageOfTab(tabId);
    if (!rec) return null;
    let groupId = -1;
    for (const g of groups.values()) if (g.tabIds.has(tabId)) groupId = g.id;
    return {
      id: rec.tabId,
      url: rec.url || "",
      title: rec.title || "",
      active: browser.activeTargetId === rec.targetId,
      windowId: rec.windowId,
      groupId,
      status: loadState.get(tabId) || "complete",
      index: browser.pages().findIndex((p) => p.tabId === tabId),
      incognito: false,
      pinned: false,
    };
  }

  // ------------------------------------------------------------ 隔离世界
  //
  // 世界里要先装一小段 bootstrap：给页面侧补一个 chrome.dom.openOrClosedShadowRoot。
  // 那是扩展内容脚本专有的 API（能穿透 closed shadow root），CDP 模式下没有，
  // 而 sw.js 的注入代码认它。**不能只退回 el.shadowRoot** —— 那样 closed 里的东西
  // 就整片看不见，属于「工具说读到了、其实少读了一半」的静默退化。
  //
  // 补的办法：页面侧查不到就把宿主元素记进 __aic_cr_miss，回到 shim 这边用
  // 一趟 DOM.getDocument(pierce) 把这个文档里**全部** closed root 找齐、作为句柄
  // 投进这个世界、塞进 __aic_cr（fillClosedRoots）。注入不重跑，见 seedClosedRoots。
  //
  // miss 表设上限：sw.js 的 shadowOf 对**每个**块级元素都问一次，miss 表实际上
  // 就是「页面上所有没有 shadow root 的元素」。表的内容没人逐个读（fillClosedRoots
  // 只看「空不空」，补的时候走的是整树差集，不是逐个确认），所以截断不丢任何能力，
  // 只是把 includes() 的线性扫和表本身的内存都封在常数里。
  const WORLD_BOOTSTRAP = `(() => {
    const g = globalThis;
    g.__aic_cr = g.__aic_cr || new WeakMap();
    g.__aic_cr_seen = g.__aic_cr_seen || new WeakSet();
    g.__aic_cr_miss = g.__aic_cr_miss || [];
    g.chrome = g.chrome || {};
    g.chrome.dom = g.chrome.dom || {
      openOrClosedShadowRoot(el) {
        if (!el || el.nodeType !== 1) return null;
        if (el.shadowRoot) return el.shadowRoot;            // open：原生就给
        const hit = g.__aic_cr.get(el);
        if (hit) return hit;                                 // closed：上一轮补进来的
        if (!g.__aic_cr_seen.has(el)) {
          g.__aic_cr_seen.add(el);
          if (g.__aic_cr_miss.length < 64) g.__aic_cr_miss.push(el);
        }
        return null;
      },
    };
    // bootstrap 的返回值 = 「这个文档里有没有可能挂着 closed shadow root 的候选」。
    // 真站点上挂 closed 的几乎只有自定义元素（带连字符的标签名），所以按它探。
    // 探不到就跳过整量 DOM.getDocument(pierce) 的 seed——探测在这句 bootstrap 里
    // 顺带完成，零额外往返。探漏（原生标签挂 closed、或自定义元素藏在 open shadow
    // 里没被这趟光 DOM 扫描看到）的后果**不是漏看**：第一次注入会把落空记进 miss 表，
    // fillClosedRoots 随即整树补种，那一片下一次调用可见——和 miss 表本来的语义一致。
    for (const el of document.getElementsByTagName("*")) if (el.tagName.includes("-")) return 1;
    return 0;
  })()`;

  /**
   * 建世界的在途去重表：cdpFrameId -> Promise<contextId>。
   *
   * 没有它的话，并发两次 executeScript（同一帧）会各建一个隔离世界——`Page.createIsolatedWorld`
   * 每调一次就真的新建一个，同名不复用。后写的那个把 worldByFrame 覆盖掉，先建的那个
   * 世界里的 ref 表（idx -> 元素）从此够不着，症状就是文件头 ② 里那句「read_page
   * 拿到的 ref 一个都点不动」。并发是常态：executeScript 的 allFrames 自己就并发下发，
   * 多个 subagent 也会同时打同一张页。
   */
  const worldInFlight = new Map();

  async function worldFor(sessionId, cdpFrameId) {
    const hit = worldByFrame.get(cdpFrameId);
    if (hit) return hit.contextId;
    const flying = worldInFlight.get(cdpFrameId);
    if (flying) return flying;
    const p = createWorld(sessionId, cdpFrameId).finally(() => {
      if (worldInFlight.get(cdpFrameId) === p) worldInFlight.delete(cdpFrameId);
    });
    worldInFlight.set(cdpFrameId, p);
    return p;
  }

  async function createWorld(sessionId, cdpFrameId) {
    // grantUniveralAccess（协议里就是这个拼写）：让这个世界的权限更接近
    // 扩展内容脚本，跨源读取时少踩墙
    const { executionContextId } = await client.send(
      "Page.createIsolatedWorld",
      { frameId: cdpFrameId, worldName: WORLD_NAME, grantUniveralAccess: true },
      sessionId
    );
    const boot = await client.send(
      "Runtime.evaluate",
      { expression: WORLD_BOOTSTRAP, contextId: executionContextId, returnByValue: true },
      sessionId
    );
    worldByFrame.set(cdpFrameId, { contextId: executionContextId, sessionId });
    // seed 必须仍在首次注入之前完成（重跑注入的害处见 seedClosedRoots），
    // 但只在 bootstrap 探到候选时才付整量 getDocument 的钱
    if (boot?.result?.value) await seedClosedRoots(sessionId, cdpFrameId, executionContextId).catch(() => 0);
    return executionContextId;
  }

  /**
   * 整树 pierce 文档的短时缓存（按会话）。
   *
   * 一次 `DOM.getDocument{depth:-1,pierce:true}` 覆盖这条会话里**所有**同进程帧，
   * 而要它的人在一次工具调用的窗口里扎堆出现：三个帧的 seedClosedRoots 在建世界时
   * 并发要、两趟注入之后的 fillClosedRoots 又各要一次。不共享就是同一份 67KB–420KB
   * 的回包在几十毫秒里拉 6 遍。TTL 压得很短（150ms），只够把同一次调用里的扎堆
   * 合并成一趟；跨调用绝不复用——closed root 的「下一次调用才看得见」语义靠的
   * 正是每次调用都重新看一眼。
   */
  const pierceDocCache = new Map(); // sessionId -> {t, p, inflight}
  const checkedDocsByFrame = new WeakMap();
  function pierceDoc(sessionId) {
    const now = Date.now();
    for (const [k, v] of pierceDocCache) if (!v.inflight && now - v.t > 1000) pierceDocCache.delete(k);
    const hit = pierceDocCache.get(sessionId);
    if (hit && (hit.inflight || now - hit.t < 150)) return hit.p;
    const entry = { t: now, p: null, inflight: true };
    entry.p = client
      .send("DOM.getDocument", { depth: -1, pierce: true }, sessionId)
      .then((doc) => {
        entry.t = Date.now();
        entry.inflight = false;
        return doc;
      })
      .catch(() => {
        entry.t = Date.now();
        entry.inflight = false;
        return null;
      });
    pierceDocCache.set(sessionId, entry);
    return entry.p;
  }

  function markDocCheckedForFrame(doc, cdpFrameId, contextId) {
    let seen = checkedDocsByFrame.get(doc);
    if (!seen) {
      seen = new Set();
      checkedDocsByFrame.set(doc, seen);
    }
    const key = contextId !== undefined ? `${cdpFrameId}\0${contextId}` : String(cdpFrameId);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }

  /** pierce 文档树里属于 cdpFrameId 这一帧的全部 closed shadow root（host/root 成对） */
  function collectClosedPairs(root, cdpFrameId) {
    const pairs = [];
    const walk = (node, frameId) => {
      const fid = node.frameId || frameId;
      for (const r of node.shadowRoots || []) {
        // 只管本帧的：别的帧有它自己的世界，句柄不能跨世界投
        if (r.shadowRootType === "closed" && fid === cdpFrameId)
          pairs.push({ host: node.backendNodeId, root: r.backendNodeId });
        walk(r, fid);
      }
      if (node.contentDocument) walk(node.contentDocument, node.contentDocument.frameId || fid);
      for (const c of node.children || []) walk(c, fid);
    };
    walk(root, root.frameId);
    return pairs;
  }

  /** 把 host→ShadowRoot 成对投进世界的 __aic_cr。重复投是幂等的（WeakMap.set 覆盖） */
  async function seedPairs(pairs, sessionId, contextId) {
    // 每一对之间没有任何依赖，串行是在白付 3N 次往返的排队时间（一个挂着十几个
    // web component 的页面就是几十次）。同一对里的两次 resolveNode 也可以同时发。
    const results = await Promise.all(
      pairs.map(async (p) => {
        try {
          const [h, r] = await Promise.all([
            client.send("DOM.resolveNode", { backendNodeId: p.host, executionContextId: contextId }, sessionId),
            client.send("DOM.resolveNode", { backendNodeId: p.root, executionContextId: contextId }, sessionId),
          ]);
          if (!h?.object?.objectId || !r?.object?.objectId) return 0;
          await client.send(
            "Runtime.callFunctionOn",
            {
              objectId: h.object.objectId,
              // __aic_cr 自举：seed 在 bootstrap 之前跑到也不许炸（建世界的时序不该被它约束）
              functionDeclaration:
                "function (root) { const g = globalThis; (g.__aic_cr = g.__aic_cr || new WeakMap()).set(this, root); }",
              arguments: [{ objectId: r.object.objectId }],
            },
            sessionId
          );
          return 1;
        } catch {
          // 单个补不上：那一片在结果里表现为看不见，而不是整次调用失败
          return 0;
        }
      })
    );
    return results.reduce((a, b) => a + b, 0);
  }

  /*
   * 世界一建好就把这个帧里所有 closed shadow root 投进去，返回投了几个。
   * 一趟 `DOM.getDocument{pierce:true}` 就能拿到全部 closed root（CDP 不对调试器隐藏它们）。
   * 必须在**首次注入前**做完：注入的那些函数是有副作用的（resolve 会 scrollIntoView、
   * click 会真的点），发现落空再补然后重跑，等于把副作用做两遍。
   * 只在建世界时做一次，也就是每个文档一次；导航后世界作废，自然会重来。
   */
  /**
   * 为什么一定要在**注入之前**做完，而不是「注入完发现 miss 再补、然后重跑」：
   * 注入的那些函数是有副作用的（resolve 会 scrollIntoView、click 会真的点），
   * 重跑等于把副作用做两遍。实测代价很具体——重跑让「元素在还能滚的内部容器里
   * 应当被拦下」那条断言变成了「点成功了」：第一遍滚了容器，第二遍就看得见了，
   * 于是本该报错的操作静默生效。这正是这个项目最不能出的那类问题。
   *
   * 一趟 DOM.getDocument(pierce) 就能拿到全部 closed root（CDP 不对调试器隐藏它们），
   * 每个 root 再花两次 resolveNode + 一次 callFunctionOn 投进世界。
   * 只在建世界时做一次，也就是每个文档一次；导航后世界作废，自然会重来。
   */
  async function seedClosedRoots(sessionId, cdpFrameId, contextId) {
    const doc = await pierceDoc(sessionId);
    if (!doc?.root) return 0;
    if (!markDocCheckedForFrame(doc, cdpFrameId, contextId)) return 0;
    const pairs = collectClosedPairs(doc.root, cdpFrameId);
    if (!pairs.length) return 0;
    return await seedPairs(pairs, sessionId, contextId);
  }

  /*
   * 兜底：页面在加载完之后又动态挂了 closed shadow root 时，注入会把落空的宿主记进
   * miss 表。这里把整帧的 closed root 重新找齐补上，**但不重跑注入**（重跑的害处见
   * seedClosedRoots），所以那一片要到下一次调用才看得见。
   * 取的是整树差集而不是逐个确认，重复投喂已 seed 过的 root 是幂等的。
   */
  /**
   * 为什么是「整树差集」而不是逐个确认：miss 表 ≈ 页面上所有没有 shadow root 的
   * 块级元素（shadowOf 对每个元素都问），逐个确认是每元素 3 次跨进程往返——实测占
   * read_page 全部往返的 57%，而其中绝大多数确认的结论都是「确实没有」。一趟
   * pierce getDocument 拿到的整帧 closed root 集合就是同一个答案，往返从 3N 降到 1。
   * 重复投喂已 seed 过的 root 是幂等的，不需要真的求差集。
   *
   * 不清 miss 表：没有 closed root 的元素下一次注入照样落空、重新进表，清了拦不住
   * 重触发；表的上限（见 WORLD_BOOTSTRAP）已经把内存和 includes() 封在常数里。
   */
  async function fillClosedRoots(sessionId, cdpFrameId, contextId) {
    const doc = await pierceDoc(sessionId);
    if (!doc?.root) return 0;
    if (!markDocCheckedForFrame(doc, cdpFrameId, contextId)) return 0;
    const pairs = collectClosedPairs(doc.root, cdpFrameId);
    if (!pairs.length) return 0;
    return await seedPairs(pairs, sessionId, contextId);
  }

  /* 列出一个标签页里所有可注入的帧：本会话帧树 + 每个 OOPIF 子会话的帧树 */
  async function allFramesOf(tabId) {
    const rec = browser.byTabId(tabId);
    const rootSession = await browser.session(rec);
    const out = [];
    const walk = (node, sessionId) => {
      out.push({ sessionId, cdpFrameId: node.frame.id, isMain: !node.frame.parentId && sessionId === rootSession });
      for (const c of node.childFrames || []) walk(c, sessionId);
    };
    // 每条会话的帧树各问各的，互不依赖——串行等于把 OOPIF 的往返一条条排队，
    // 而 executeScript 每次都要先走这一趟。
    const kids = [...(childSessions.get(tabId) || [])];
    const [tree, ...kidTrees] = await Promise.all([
      client.send("Page.getFrameTree", {}, rootSession).catch(() => null),
      ...kids.map((sid) => client.send("Page.getFrameTree", {}, sid).catch(() => null)),
    ]);
    if (tree) walk(tree.frameTree, rootSession);
    kidTrees.forEach((t, i) => {
      if (t) walk(t.frameTree, kids[i]);
    });
    return out;
  }

  async function runInFrame(tabId, { sessionId, cdpFrameId, isMain }, func, args) {
    const contextId = await worldFor(sessionId, cdpFrameId);
    // 结果里捎带 miss 表长度：「有没有落空的 shadow root 查询」这个判断原来要单发一次
    // Runtime.evaluate，每帧每趟白付一次往返。同步异常/拒绝的 Promise 都走不到 then，
    // 照旧落进 exceptionDetails，报错语义不变。
    const expr =
      `Promise.resolve((${func.toString()}).apply(null, ${JSON.stringify(args ?? [])}))` +
      `.then((v) => ({ __aic_v: v, __aic_m: (globalThis.__aic_cr_miss || []).splice(0).length }))`;
    const run = async () => {
      const r = await client.send(
        "Runtime.evaluate",
        { expression: expr, contextId, awaitPromise: true, returnByValue: true, userGesture: true },
        sessionId
      );
      if (r.exceptionDetails) {
        const d = r.exceptionDetails;
        throw new Error(d.exception?.description || d.text || "注入的脚本抛了异常");
      }
      return r;
    };

    const r = await run();
    // 注入过程中落空的 closed shadow root 查询（页面加载完之后动态挂的）补进世界，
    // 供**下一次**调用用。刻意不重跑本次注入，理由见 seedClosedRoots 的注释。
    // await 而不是 fire-and-forget：不 await 的话这些往返会溢出到下一次工具调用的
    // 窗口里（trace 实证：close_tab 报完成之后还有 DOM.describeNode 在飞）。
    // 代价被 pierceDoc 的会话内共享压平了，等它不贵。
    const wrapped = r.result?.value;
    if (wrapped && Number(wrapped.__aic_m) > 0) {
      await fillClosedRoots(sessionId, cdpFrameId, contextId).catch(() => {});
    }

    return {
      frameId: frameNum(tabId, cdpFrameId, { isMain }),
      result: wrapped ? wrapped.__aic_v : undefined,
      documentId: cdpFrameId,
    };
  }

  // ------------------------------------------------------------------ UA
  //
  // headless 的 UA 里写着 HeadlessChrome/150.0.0.0（实测），任何站点都读得到。
  // 除此之外 stable headless 和有头在我们量过的项里没有差别（webdriver、
  // userAgentData.brands、版本清单、languages 都一致），所以只抹这一处。
  //
  // **这里不是主路径**：抹 UA 是在进程级做的——browser-launch.mjs 起浏览器时就带上
  // `--user-agent=<有头的那串>`（见那边的 headedUserAgent）。走到这里时
  // Browser.getVersion 报回来的已经不含 HeadlessChrome，uaFix 恒为空串、
  // setUserAgentOverride 一次都不发。这段只兜一种情况：拿不到有头 UA
  //（`--version` 那次 execFile 失败）时进程级那道没加上，attach 时补一层。
  let uaFix = null;
  async function ensureUaFix() {
    if (uaFix !== null) return uaFix;
    const v = await client.send("Browser.getVersion").catch(() => null);
    const ua = v?.userAgent || "";
    uaFix = ua.includes("HeadlessChrome") ? ua.replace("HeadlessChrome", "Chrome") : "";
    return uaFix;
  }

  // ------------------------------------------------------------------ alarms
  //
  // 为什么要照真 chrome.alarms 的语义实现，而不是「一个 create 一个 setInterval」：
  //
  //   ① **同名 create 是覆盖，不是叠加。** sw.js 靠这一条给自己重排下一次唤醒
  //      （scheduleDial 每次退避都重排一遍，sweepDormant 每次跑完都排下一次）。
  //      叠加的话每排一次就多一个定时器，而且旧的那个还在跑——sweepDormant 会
  //      **每分钟把自己复制一份**，15 分钟宽限期里能涨到几千个，每个都在跑一遍
  //      带 storage 落盘的清理。这不是理论：2026-08-09 实测同名 create 3 次就有 3 个在跑。
  //   ② **clear 必须真的能停。** 原来是 `async () => true`——报告成功、什么也没做。
  //      sw.js 的「有 call 进来就取消延迟 detach」整条逻辑因此在 CLI 模式下失效。
  //   ③ **`when` 是绝对时刻，`delayInMinutes` 是一次性延迟。** 原来两个都不认，
  //      一律退化成「每 60 秒响一次」，于是一次性 alarm 变成了永久轮询。
  //
  // 定时器一律 unref：这些是后台家务，不该让 MCP server 因为它们退不了。
  const alarmsOnAlarm = evt();
  /** name -> {timer, alarm:{name, scheduledTime, periodInMinutes}} */
  const alarmTimers = new Map();

  function clearAlarmTimer(name) {
    const rec = alarmTimers.get(name);
    if (!rec) return false;
    clearTimeout(rec.timer);
    clearInterval(rec.timer);
    alarmTimers.delete(name);
    return true;
  }

  function createAlarm(name, info = {}) {
    clearAlarmTimer(name); // 同名覆盖
    const period = Number(info.periodInMinutes) > 0 ? Number(info.periodInMinutes) : null;
    const periodMs = period != null ? period * 60_000 : null;
    let firstMs;
    if (info.when != null) firstMs = Number(info.when) - Date.now();
    else if (info.delayInMinutes != null) firstMs = Number(info.delayInMinutes) * 60_000;
    else if (periodMs != null) firstMs = periodMs;
    else firstMs = 0; // 三个都没给：真 Chrome 会警告并立刻触发一次
    firstMs = Math.max(0, Number.isFinite(firstMs) ? firstMs : 0);

    const alarm = { name, scheduledTime: Date.now() + firstMs, periodInMinutes: period ?? undefined };
    const fire = () => {
      const cur = alarmTimers.get(name);
      if (!cur || cur.alarm !== alarm) return; // 已经被 clear 或被同名 create 顶掉
      if (periodMs == null) {
        // 一次性 alarm 响过就不存在了（真 Chrome 如此）。先删再 emit：
        // 监听器里多半会立刻重排同名的下一次，删在后面会把新排的那个删掉
        alarmTimers.delete(name);
      } else {
        alarm.scheduledTime = Date.now() + periodMs;
      }
      alarmsOnAlarm.emit({ ...alarm });
    };

    let timer;
    if (periodMs != null && firstMs === periodMs) {
      timer = setInterval(fire, periodMs);
    } else {
      timer = setTimeout(() => {
        if (periodMs != null) {
          const next = setInterval(fire, periodMs);
          next.unref?.();
          const cur = alarmTimers.get(name);
          if (cur && cur.alarm === alarm) cur.timer = next;
          else clearInterval(next);
        }
        fire();
      }, firstMs);
    }
    timer.unref?.();
    alarmTimers.set(name, { timer, alarm });
  }

  const alarmsShim = {
    create: (name, info) => {
      // 真 Chrome 允许省略 name（等价于 ""）：create(info) 这种形状也要接住
      if (typeof name === "object" && name !== null) return createAlarm("", name);
      return createAlarm(String(name ?? ""), info || {});
    },
    clear: dual(async (name) => clearAlarmTimer(String(name ?? ""))),
    clearAll: dual(async () => {
      const had = alarmTimers.size > 0;
      for (const n of [...alarmTimers.keys()]) clearAlarmTimer(n);
      return had;
    }),
    onAlarm: alarmsOnAlarm,
  };

  // ---------------------------------------------------------------- storage
  // 形状说明见下面 chromeShim.storage 引用处上方那一大段注释。
  const storageOnChanged = evt();
  const storageLocal = storageArea(path.join(stateDir, "stagefinch-cli-local-state.json"), {
    notify: (changes) => storageOnChanged.emit(changes, "local"),
  });
  const storageShim = {
    session: storageArea(path.join(stateDir, "stagefinch-cli-session-state.json"), {
      stamp: () => instanceStamp,
      notify: (changes) => storageOnChanged.emit(changes, "session"),
    }),
    local: storageLocal,
    // sync 就是 local 同一份文件：CLI 模式没有 Chrome 账号可同步，而「缺这个成员」
    // 的代价是取属性 undefined、调用同步 TypeError（`.catch()` 接不住）。
    // 指向 local 至少语义上说得通——同一台机器上确实是同一份数据。
    sync: storageLocal,
    onChanged: storageOnChanged,
  };

  // ---------------------------------------------------------------- chrome
  // 装到 globalThis.chrome 上的那套 API，**sw.js 用到多少就补多少，不多不少**：
  // runtime、storage（local + session）、alarms、action（空实现）、windows、tabs、
  // tabGroups（纯账面）、scripting，以及调试器那一套。没有对应物的一律**如实说没有**、
  // 不假装成功（windows.create 返回 null，工具层见 null 会降级回普通标签页）；
  // 成员则一个都不能少——sw.js 在模块顶层就 addListener，缺一个是同步 TypeError。
  const chromeShim = {
    runtime: {
      get lastError() {
        return lastError.value;
      },
      getManifest: () => manifest,
      getURL: (p) => `chrome-extension://aic-cli/${String(p).replace(/^\//, "")}`,
      id: "aic-cli",
      reload: () => {
        // CLI 模式没有「重载扩展」这回事：工具层是本进程 import 进来的模块，
        // 要换代码只能重启 MCP server。
        //
        // 这里**不能抛**：调用它的地方是 `setTimeout(() => chrome.runtime.reload(), 300)`
        // （sw.js 的 reload_extension 先回包再重载），在定时器里抛就是一个没人接的
        // 异常，会把整个 server 进程带走——实测表现为下一次 tools/call 干等到超时。
        // 真正该报错的地方在 mcp/server.mjs 的工具入口（那里知道自己在哪个模式）。
        log("[shim] 收到 chrome.runtime.reload()：CLI 模式没有扩展可重载，忽略（要换代码请重启 MCP server）");
      },
      onStartup: evt(),
      onInstalled: evt(),
      onMessage: evt(),
      connectNative: () => nativePort,
    },

    // storage 落在**这个浏览器自己的 profile 目录**里（stateDir 由 bridge.mjs 按浏览器
    // 实际在用的 profile 给）。session 区靠浏览器实例的印认「这份是不是上一个浏览器
    // 留下的」，印不对就当空的。
    //
    // 这两份文件是**跨进程共用**的：多个 MCP 进程连同一个浏览器时，靠它们看见同一份
    // 会话归属。既然共用，那「共用的边界」就必须和「浏览器的边界」严丝合缝对齐——
    // 0.25.1 之前它们放在不按 profile 分的 RUNTIME_DIR 下，于是两个各给了自己
    // AGENT_IN_CHROME_PROFILE 的实例共用一份文件，后果两条：
    //
    //   ① session 区里躺着 aic-sessions-v1（哪个会话占着哪些 tabId）。tabId 是
    //      targetId 的 SHA1，**只在一个浏览器里有意义**（见简报里 tabId 那条）。
    //      跨浏览器读回来就是认领别人的标签页——又是「不报错、悄悄操作错对象」。
    //   ② 写是整份 JSON 覆盖。两个实例轮流写同一份文件，各自都因为 stamp 对不上把
    //      对方的内容读成空、再连带覆盖掉——两边的会话归属**交替蒸发**。
    //
    // 别指望 stamp 兜住这些：它只让「读」空手而归（那是它的本职，见 storageArea），
    // 写照样落在同一份文件上，所以 ② 反而是它促成的。local 区连 stamp 都没有。
    //
    // 「按 profile 分」和「stamp」各管一个轴，别混成一件事：
    //
    //   · **按 profile 分文件**管的是「同时」。两个同时活着的浏览器必然用着两份不同的
    //     profile——一份 profile 同时只能被一个实例用（Chrome 的 ProcessSingleton，
    //     见简报那条），所以「按 profile 分」在并发这个轴上就等于「按活着的浏览器分」。
    //   · **stamp** 管的是「先后」：同一份 profile 停掉再起，是个新实例，但文件还是那一份
    //     （它就躺在 profile 里），所以得靠印子认出「这是上一个浏览器留下的」，当空的。
    //
    // 两道都不挡「同一个浏览器上的多个 MCP 进程」——它们本来就该共享（socket 主从共用
    // 同一个实例），这两份文件存在的理由就是让它们看见同一份会话归属。
    //
    // 文件名带 aic- 前缀：它们躺在 Chrome 自己的 user-data-dir 里，
    // 得让下一个人一眼看出这不是 Chrome 的文件（旁边的 aic-cli-browser.json 同理）。
    storage: storageShim,

    alarms: alarmsShim,

    // 工具栏图标在 headless 里没有对应物，全是空实现。**但必须一个不缺**：
    // sw.js 的 syncActionIcon 挂在 persist() 上（状态一变就跑），少一个方法就是
    // 每次状态变化都往 stderr 吐一条 "chrome.action.setIcon is not a function"。
    // 它被 try 包着所以不致命，但噪声会把真问题淹掉——CLI 模式下实测每次开页刷三条。
    action: {
      setTitle: dual(async () => {}),
      setBadgeText: dual(async () => {}),
      setBadgeBackgroundColor: dual(async () => {}),
      setIcon: dual(async () => {}),
    },

    windows: {
      // 「把窗口提到前台」在 headless 里没有意义；有头时尽力而为。
      // 真正让后台标签页能收输入的是 Emulation.setFocusEmulationEnabled（sw.js 的
      // attach 里就有），不是这个。
      update: dual(async (windowId, info) => {
        if (info?.focused) {
          const rec = browser.pages().find((p) => p.targetId === browser.activeTargetId) || browser.pages()[0];
          if (rec) await client.send("Target.activateTarget", { targetId: rec.targetId }).catch(() => {});
        }
        return { id: windowId, focused: !!info?.focused };
      }),
      get: dual(async (windowId) => ({ id: windowId, focused: true, type: "normal" })),
      // headless 只有一个虚拟窗口（client.mjs 给每条 target 记的 windowId 恒为 1）。
      // 这三个成员**必须存在**：缺了取属性是 undefined、调用是同步 TypeError，
      // 而 sw.js 那边写的是 `chrome.windows.getAll({}).catch(...)` —— `.catch()`
      // 接不住同步抛，整条 new_tab（sepWin 开着时）当场失败。
      getAll: dual(async (getInfo = {}) => {
        const w = { id: 1, focused: true, type: "normal", state: "normal", incognito: false, alwaysOnTop: false };
        if (getInfo?.populate) w.tabs = browser.pages().map((p) => tabInfoSync(p.tabId)).filter(Boolean);
        return [w];
      }),
      onFocusChanged: windowsOnFocusChanged,
      WINDOW_ID_NONE: -1,
      getLastFocused: dual(async (getInfo = {}) => {
        const w = { id: 1, focused: true, type: "normal", state: "normal", incognito: false, alwaysOnTop: false };
        if (getInfo?.populate) w.tabs = browser.pages().map((p) => tabInfoSync(p.tabId)).filter(Boolean);
        return w;
      }),
      // 「再开一个窗口」在 headless 里没有对应物，如实报「建不出来」（返回 null）。
      // 不能假装成功给个 id：sw.js 会把它当专属 agent 窗口，往里补锚点页、把新页
      // 都算在它名下——账面全对、实际全在同一个虚拟窗口里，又是「不报错、悄悄
      // 操作错对象」。createAgentTab 见 null 就降级回普通标签页，那条路是对的。
      create: dual(async () => {
        log("[shim] chrome.windows.create()：CLI/headless 没有窗口这个概念，降级为普通标签页");
        return null;
      }),
    },

    tabs: {
      get: dual(async (tabId) => {
        await refreshTarget(Number(tabId));
        const info = tabInfoSync(Number(tabId));
        if (!info) throw new Error(`No tab with id: ${tabId}.`);
        return info;
      }),
      query: dual(async (q = {}) => {
        await refreshAllTargets();
        let list = browser.pages().map((p) => tabInfoSync(p.tabId)).filter(Boolean);
        if (q.active != null) list = list.filter((t) => t.active === q.active);
        if (q.windowId != null) list = list.filter((t) => t.windowId === q.windowId);
        if (q.url) {
          const pats = [].concat(q.url).map((u) => new RegExp("^" + u.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$"));
          list = list.filter((t) => pats.some((re) => re.test(t.url)));
        }
        return list;
      }),
      create: dual(async ({ url = "about:blank", active = false } = {}) => {
        // 先挂上监听再发命令：20ms 轮询的话，target 表在第一次醒来之前就填好了也要
        // 白等一格（实测新标签页进表只要几毫秒），一次 new_tab 平均多付 10ms。
        // 事件路是「进表那一刻就醒」，不会因为踩空格子多等一整格。
        let wanted = null;
        let settle = null;
        const appeared = new Promise((r) => (settle = r));
        // 桩里的 browser.on 未必返回取消函数（e2e 那个假 browser 就是 `on: () => {}`），
        // 直接调返回值会 TypeError——这一层的正确性不该被桩的完备度绑住
        const offCreated =
          browser.on("created", (rec) => {
            if (wanted && rec.targetId === wanted) settle();
          }) || (() => {});
        let timer = null;
        try {
          ({ targetId: wanted } = await client.send("Target.createTarget", { url, background: !active }));
          // 命令回执之前事件就可能到了（那时 wanted 还是 null，上面那个回调认不出来），
          // 所以这里先查一次表；没有再等事件，兜一个 2s 的上限。
          if (!browser.targets.get(wanted))
            await Promise.race([
              appeared,
              new Promise((r) => {
                timer = setTimeout(r, 2000);
                timer.unref?.();
              }),
            ]);
        } finally {
          try {
            offCreated();
          } catch {}
          if (timer) clearTimeout(timer);
        }
        const rec = browser.targets.get(wanted);
        if (!rec) throw new Error("新标签页没能在 2s 内出现在 target 表里");
        if (active) setActiveTarget(wanted, rec.tabId);
        loadState.set(rec.tabId, "loading");
        return tabInfoSync(rec.tabId);
      }),
      update: dual(async (tabId, props = {}) => {
        const rec = browser.byTabId(tabId);
        if (props.active) {
          await client.send("Target.activateTarget", { targetId: rec.targetId }).catch(() => {});
          setActiveTarget(rec.targetId, rec.tabId);
        }
        if (props.url) {
          loadState.set(rec.tabId, "loading");
          await browser.send(rec, "Page.navigate", { url: props.url });
        }
        return tabInfoSync(rec.tabId);
      }),
      remove: dual(async (tabIds) => {
        // Target.closeTarget 的回执只表示「关的命令收到了」，target 是随后才销毁的。
        // 命令一回来就返回的话，紧接着的 tabs.query 还会看见刚关掉的页——close_all
        // 之后立刻 tabs_list 就是这个形状，模型看到的是已经不存在的标签页。
        // 所以等 targetDestroyed 把记录摘掉再返回；等不到也**照常返回**（不抛），
        // 上限 2s：关页这件事本身已经发出去了，为它把整次工具调用拖挂更糟。
        const closed = [];
        for (const id of [].concat(tabIds)) {
          const rec = browser.byTabId(id);
          closed.push(rec.targetId);
          await client.send("Target.closeTarget", { targetId: rec.targetId }).catch(() => {});
        }
        for (let i = 0; i < 100 && closed.some((t) => browser.targets.has(t)); i++)
          await new Promise((r) => setTimeout(r, 20));
      }),
      reload: dual(async (tabId, props = {}) => {
        const rec = browser.byTabId(tabId);
        loadState.set(rec.tabId, "loading");
        await browser.send(rec, "Page.reload", { ignoreCache: !!props.bypassCache });
      }),
      goBack: dual(async (tabId) => history(tabId, -1)),
      goForward: dual(async (tabId) => history(tabId, +1)),
      captureVisibleTab: dual(async (_windowId, options = {}) => {
        // 扩展里这是「不经过调试器」的退路。CDP 模式下没有这种独立通道——
        // 我们本身就是调试器，所以这里也走 Page.captureScreenshot。
        // 语义保持一致：拍的是当前前台那张。
        const rec = browser.pages().find((p) => p.targetId === browser.activeTargetId) || browser.pages()[0];
        if (!rec) throw new Error("没有可截的标签页");
        const fmt = options.format === "jpeg" ? "jpeg" : "png";
        const r = await browser.send(rec, "Page.captureScreenshot", {
          format: fmt,
          ...(fmt === "jpeg" && options.quality ? { quality: options.quality } : {}),
        });
        return `data:image/${fmt};base64,${r.data}`;
      }),
      group: dual(async ({ tabIds, groupId } = {}) => {
        let g = null;
        if (groupId != null) {
          g = groups.get(Number(groupId));
          // 指名道姓要一个已经不存在的组，真 Chrome 是抛错，不是悄悄给你另建一个。
          // 静默另建的后果是 sw.js 拿着旧 groupId 却收到新组的 id——「不报错、
          // 悄悄操作错对象」那一类。sw.js 本来就接得住这个异常（groupInto 里
          // tabGroups.get 抛了就重建），照真 Chrome 来。
          if (!g) throw new Error(`No group with id: ${groupId}.`);
        } else {
          g = { id: nextGroupId++, title: "", color: "grey", collapsed: false, tabIds: new Set() };
          groups.set(g.id, g);
        }
        for (const id of [].concat(tabIds)) {
          // 一张页只能属于一个组：先从原来的组里摘干净，摘空了那个组就没了。
          // except=g：本来就在这个组里的不要先摘再加——摘那一下会让组变空、
          // 被当场删掉并报 onRemoved，然后我们往一个已经死掉的组对象里加页
          dropFromGroups(Number(id), g);
          g.tabIds.add(Number(id));
        }
        return g.id;
      }),
      ungroup: dual(async (tabIds) => {
        for (const id of [].concat(tabIds)) dropFromGroups(Number(id));
      }),
      onCreated: tabsOnCreated,
      onUpdated: tabsOnUpdated,
      onRemoved: tabsOnRemoved,
      onActivated: tabsOnActivated,
    },

    tabGroups: {
      // collapsed 照实回放（工具层写什么就读到什么），不再硬编码 false：
      // 工具层现在建组即折叠，硬编码会让 CLI 模式读回一个和自己刚写的相反的值。
      // headless 没有标签条，这个字段在这里只是账面自洽，但账面不自洽的东西
      // 迟早会有人当真——e2e 就是照着它断言的。
      get: dual(async (groupId) => {
        const g = groups.get(Number(groupId));
        if (!g) throw new Error(`No group with id: ${groupId}.`);
        return groupInfo(g);
      }),
      query: dual(async () => [...groups.values()].map(groupInfo)),
      update: dual(async (groupId, props = {}) => {
        const g = groups.get(Number(groupId));
        if (!g) throw new Error(`No group with id: ${groupId}.`);
        Object.assign(g, props);
        return groupInfo(g);
      }),
      // 真浏览器里这是「把整组挪到标签条最右」。headless 没有标签条，也没有
      // 「标签页顺序」这个概念要维护，所以只校验组存在——静默成功会把
      // 「组号早就失效了」这类错误吞掉。
      move: dual(async (groupId, _props = {}) => {
        const g = groups.get(Number(groupId));
        if (!g) throw new Error(`No group with id: ${groupId}.`);
        return groupInfo(g);
      }),
      // sw.js 在模块顶层就 addListener 它（组账本靠它销账）。**少了这一个，
      // CLI 模式在 import sw.js 那一刻就整个起不来**——2026-08-09 真的这么坏过一次：
      // 扩展侧加了这个监听器，shim 这边没跟上，headless 模式当场死在启动路径上，
      // 而 mock 测试全绿（没有一处把 sw.js 装到 shim 上跑）。
      // 现在 test-sw.mjs 有一项「sw.js 能装到 shim 上」专门守这条边界。
      onRemoved: tabGroupsOnRemoved,
    },

    scripting: {
      executeScript: dual(async ({ target, func, args } = {}) => {
        counters.injections++;
        const tabId = Number(target.tabId);
        const frames = await allFramesOf(tabId);
        let picked;
        if (target.allFrames) picked = frames;
        else if (target.frameIds?.length) {
          const want = new Set(target.frameIds.map((n) => frameIdOf(tabId, n)).filter(Boolean));
          picked = frames.filter((f) => want.has(f.cdpFrameId));
          if (!picked.length)
            throw new Error(
              `frameId ${target.frameIds.join(",")} 在这个标签页里已经不存在了（帧可能导航或被移除）。` +
                "重新 browser_read_page 拿新的 ref。"
            );
        } else picked = frames.filter((f) => f.isMain);

        // 必须**并发**，而且世界要先备好。串行会踩一个很隐蔽的坑：
        // 跨帧几何靠「父帧往每个 iframe postMessage 一个身份 token，子帧报回收到了哪个」
        // 来认亲。串行时主框架（列表里的第一个）先跑完、token 已经发出去了，子帧才刚
        // 建世界装监听器——token 全丢，于是那个帧的坐标变成「算不出来」。
        // 扩展的 executeScript 本来就是所有帧一起注入的，这里照它来。
        await Promise.all(picked.map((f) => worldFor(f.sessionId, f.cdpFrameId).catch(() => null)));

        // 派发顺序**子帧在前、主框架在后**（结果顺序不变，见下面按原下标回填）。
        // 同上一段：父帧是在自己这次注入里把 token 发出去的，子帧必须已经装好监听器。
        // 并发下发也不能保证顺序，先写进 socket 的先被处理，所以这里显式排一下。
        // 尤其是 display:none 的跨进程 iframe——它不渲染、任务被节流，最容易落在
        // token 之后，症状是那个帧的 note 从「本身不可见」退化成「位置算不出来」。
        const order = picked.map((_, i) => i).sort((a, b) => (picked[a].isMain ? 1 : 0) - (picked[b].isMain ? 1 : 0));
        const settled = new Array(picked.length);
        await Promise.all(
          order.map((i) =>
            runInFrame(tabId, picked[i], func, args).then(
              (v) => (settled[i] = { ok: true, v }),
              (e) => (settled[i] = { ok: false, e })
            )
          )
        );
        const out = [];
        for (const s of settled) {
          if (s.ok) out.push(s.v);
          // allFrames 时个别帧注入失败是常态（about:blank、已卸载、跨源限制），
          // 扩展的 executeScript 也是把失败的帧直接略掉。单帧调用则要报出来。
          else if (!target.allFrames) throw s.e;
        }
        return out;
      }),
    },

    debugger: {
      attach: dual(async ({ tabId }) => {
        const rec = browser.byTabId(tabId);
        await browser.session(rec);
        if (rec.sessionId) sessionTab.set(rec.sessionId, rec.tabId);
        attachedTabs.add(Number(tabId));
        // Runtime 域要开着：隔离世界的 contextId 靠 Runtime 的事件维护（见 ②）。
        // sw.js 的 attach 也会开一遍，重复开是幂等的。
        await browser.send(rec, "Page.enable").catch(() => {});
        await browser.send(rec, "Runtime.enable").catch(() => {});
        // DOM 域：穿透 closed shadow root 要用 DOM.describeNode / DOM.resolveNode
        await browser.send(rec, "DOM.enable").catch(() => {});
        // OOPIF 自动 attach，好让 executeScript 的 allFrames 能覆盖跨进程 iframe
        await browser
          .send(rec, "Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true })
          .catch(() => {});
        const fix = await ensureUaFix();
        if (stripHeadlessUA && fix) {
          // 只改 UA 串，**不动 userAgentMetadata**：实测 headless 下 UA-CH
          // （brands / 版本清单）本来就和有头一致，自己编一份反而容易编出破绽。
          await browser.send(rec, "Emulation.setUserAgentOverride", { userAgent: fix }).catch(() => {});
        }
      }),
      detach: dual(async ({ tabId }) => {
        attachedTabs.delete(Number(tabId));
        const rec = browser.byTabId(tabId);
        // 不真的 detach：我们那条会话还要用来维护标签页清单和加载状态。
        // 但要把吵的域关掉——语义上「不再盯着这个标签页」，也别继续往缓冲里堆东西。
        for (const m of ["Network.disable", "Log.disable"]) await browser.send(rec, m).catch(() => {});
        // **不发 onDetach**。真 Chrome 只在「外力把调试器拿走」时才发它
        //（用户点了那条黄条、标签页关掉、别的客户端抢走），自己调 detach() 是不发的。
        // sw.js 把它当外力断开处理：多跑一次 executeScript 去清光标（冻结页会挂在
        // 那里），并且 forgetCdp 把 network/console 环形缓冲清掉——而 detach() 本身
        // 是刻意只记 ringBreaks、不清缓冲的（见 sw.js 里 detach 的注释）。
        // 于是「工具层自己断开」在 CLI 模式下会把模型接下来要读的记录抹掉。
      }),
      sendCommand: dual(async ({ tabId, sessionId }, method, params = {}) => {
        counters.cdpCommands++;
        const rec = browser.byTabId(tabId);
        const sid = sessionId || (await browser.session(rec));

        // Target.setAutoAttach 要拦下来，不能原样下发。
        //
        // 我们在 attach() 里已经把每个标签页（及其子会话）的 autoAttach 永久开着——
        // executeScript 的 allFrames 要靠这些会话才能注入进跨进程 iframe。而工具层
        // 自己也会开一次，然后**等 Target.attachedToTarget 事件**来建它的 OOPIF 会话表
        // （attachFrameSessions）。问题是 Chrome 对**已经 attach 上的** target 不再补发
        // 事件，工具层就会看到「0 个跨进程帧会话」——症状是上传文件、往 OOPIF 里求值
        // 这些路径直接报错说够不到那个帧。
        //
        // 所以：开的时候替 Chrome 补发一遍已知子会话；关的时候直接吞掉
        // （真关会把我们赖以注入的会话一起断掉，而工具层那边只是清理，不影响它的正确性）。
        if (method === "Target.setAutoAttach") {
          if (params?.autoAttach) {
            const kids = [...(childSessions.get(Number(tabId)) || [])].filter(
              (k) => (sessionParent.get(k) || null) === sid
            );
            // 异步补发：模拟事件本来的时序（命令先回执，事件随后到），
            // 工具层那边是「发完命令再轮询等事件」，顺序对得上。
            setTimeout(() => {
              for (const k of kids)
                dbgOnEvent.emit({ tabId: Number(tabId) }, "Target.attachedToTarget", {
                  sessionId: k,
                  targetInfo: sessionInfo.get(k) || { targetId: k, type: "iframe", url: "" },
                  waitingForDebugger: false,
                });
            }, 0);
          }
          return {};
        }

        return await client.send(method, params, sid);
      }),
      getTargets: dual(async () =>
        browser.pages().map((p) => ({ id: String(p.targetId), type: "page", tabId: p.tabId, url: p.url, attached: attachedTabs.has(p.tabId) }))
      ),
      onEvent: dbgOnEvent,
      onDetach: dbgOnDetach,
    },

    // 注意：chrome.dom 不在这里，它装在**页面侧**的隔离世界里（见 WORLD_BOOTSTRAP）。
    // 因为 sw.js 是在注入的函数里调它的，装在 SW 侧没用。
  };

  async function history(tabId, delta) {
    const rec = browser.byTabId(tabId);
    const h = await browser.send(rec, "Page.getNavigationHistory");
    const idx = h.currentIndex + delta;
    if (idx < 0 || idx >= h.entries.length) return;
    loadState.set(Number(tabId), "loading");
    await browser.send(rec, "Page.navigateToHistoryEntry", { entryId: h.entries[idx].id });
  }

  // -------------------------------------------------- 假的 native 端口
  //
  // sw.js 用 chrome.runtime.connectNative 拿一条通往「上层」的管子，
  // 桌面模式里那头是 native host + unix socket。CLI 模式没有那两级：MCP server 就在
  // 同一个进程里，所以给它一根内存里的管子——派发路径（帧格式、id、错误包装）一行不用改。
  const swListeners = evt();
  const disconnectListeners = evt();
  let onFromSw = null;
  const nativePort = {
    name: "dev.stagefinch.host",
    onMessage: swListeners,
    onDisconnect: disconnectListeners,
    postMessage: (msg) => onFromSw?.(msg),
    disconnect: () => disconnectListeners.emit(nativePort),
  };

  // -------------------------------------------------- 换绑到另一个浏览器
  //
  // CLI/CDP 模式下浏览器会中途没了：用户关掉、崩了、别人 `cli-browser.mjs --stop`
  // 收了它。恢复的正路是**把这个 shim 脚下的浏览器换掉**，而不是再建一个 shim——
  // 工具层 sw.js 是 ESM，一个进程只 import 得了一次，它在模块顶层拿到的
  // connectNative 管子属于这一个 shim。假 nativePort 因此一动不动：它属于 shim，
  // 不属于 client，sw.js 那边一行代码都不知道底下换过浏览器（2026-09-03）。
  //
  // rebind(nextBrowser, {instanceStamp})：浏览器中途没了之后原地换一个新的。
  // 换绑先照 Chrome 的真实语义把旧浏览器的账替 sw.js 销掉（每张被调试的页发 onDetach、
  // 每张页发 tabs.onRemoved、每个标签组发 tabGroups.onRemoved），再清空绑在旧实例上的表。
  // 换之前必须**照 Chrome 的真实语义**把旧浏览器的账替 sw.js 销掉：真 Chrome 里
  // 浏览器退出 = 每张被调试的页发 chrome.debugger.onDetach（reason "target_closed"）、
  // 每张页发 chrome.tabs.onRemoved（isWindowClosing:true）、每个标签组发
  // chrome.tabGroups.onRemoved。不发的话 sw.js 的 tabOwner / ourTabs / 标签页账本 /
  // oopif 表里会留着指向死浏览器 tabId 的条目，而 tabId 是 targetId 的 SHA1——
  // 它们在新浏览器里查无此页，close_all、角标、会话归属会一路错下去。
  //
  // @param nextBrowser  新的 cdp/client.mjs Browser（已连上）
  // @param opts.instanceStamp 新浏览器的印，session 区靠它认「上一个浏览器留下的」
  async function rebind(nextBrowser, { instanceStamp: nextStamp } = {}) {
    if (!nextBrowser || nextBrowser === browser) return;

    // ① 先销账。**这时 browser 还指着旧的**，所以 sw.js 在事件回调里顺手做的补救
    //    （补擦覆盖层那条）落在旧浏览器上，发不出去就发不出去，绝不会误伤新浏览器的页。
    const deadTabs = browser.pages().map((rec) => ({ tabId: rec.tabId, windowId: rec.windowId }));
    for (const tabId of [...attachedTabs]) dbgOnDetach.emit({ tabId }, "target_closed");
    for (const { tabId, windowId } of deadTabs)
      tabsOnRemoved.emit(tabId, { windowId: windowId ?? 1, isWindowClosing: true });
    for (const g of [...groups.values()]) tabGroupsOnRemoved.emit(groupInfo(g));
    // sw.js 的 onDetach / onRemoved 开头都是 `await ensureRestored()`，回调体的后半段
    // 落在下一拍。不等的话它们会在新浏览器已经换上来之后才清账，等于拿新表做旧删除。
    await new Promise((r) => setTimeout(r, 0));

    // ② 摘掉旧监听器，清空所有绑在旧实例上的表。
    //    frameMaps 里的 next 不必保留：整张表都换了浏览器，号码本来就重新发。
    unwire();
    frameMaps.clear();
    sessionTab.clear();
    childSessions.clear();
    sessionParent.clear();
    sessionInfo.clear();
    attachedTabs.clear();
    loadState.clear();
    worldByFrame.clear();
    worldInFlight.clear();
    pierceDocCache.clear();
    groups.clear(); // nextGroupId 不回退：组号和帧号一样，永不复用

    // ③ 换绑并重挂
    browser = nextBrowser;
    client = nextBrowser.client;
    if (nextStamp) instanceStamp = nextStamp;
    wire();
  }

  return {
    chrome: chromeShim,
    /* 往 sw.js 里塞一帧（{type:"call", id, tool, args, session}） */
    sendToSw: (msg) => swListeners.emit(msg),
    /* sw.js 发出来的帧（结果/事件）都会给这个回调 */
    setOnFromSw: (fn) => (onFromSw = fn),
    frameNum,
    /* 浏览器死了之后原地换一个新的（见上面 rebind 的注释） */
    rebind,
    /*
     * 各张内部表的条目数，外加 counters 里那两个只增不减的往返计数。
     * 这些表都是「只在某个事件到达时才删」的形状，漏一处就是无声的内存泄漏，
     * 所以把条目数摆出来，好断言「跑完一轮回到起点」。只给诊断和测试用。
     */
    /**
     * 存在的理由只有一个：**这些表都是「只在某个事件到达时才删」的形状，漏一处就是
     * 无声的内存泄漏**——进程不崩、功能全对，只是跑一天之后占着几百 MB。这种问题
     * 从外部看不出来，只能把条目数摆出来断言「跑完一轮该回到起点」。
     * 2026-08-09 修的那次就是这么抓出来的：sessionInfo/sessionParent 建了从不删，
     * 2 万次 OOPIF attach/detach 之后 GC 完还多占 15MB。
     * 单测（test-sw.mjs「shim 内部表不泄漏」）盯着它，别删。
     */
    stats: () => ({
      // 只增不减的**计数**，不是表的条目数——「表不泄漏」那条断言按名字挑字段，
      // 所以这两个单独放在 counters 里，不混进上面那批 size。
      counters: { ...counters },
      targets: browser.targets.size,
      sessionTab: sessionTab.size,
      childSessions: childSessions.size,
      sessionParent: sessionParent.size,
      sessionInfo: sessionInfo.size,
      worldByFrame: worldByFrame.size,
      loadState: loadState.size,
      attachedTabs: attachedTabs.size,
      frameMaps: frameMaps.size,
      frameIds: [...frameMaps.values()].reduce((n, m) => n + m.toNum.size, 0),
      groups: groups.size,
      alarms: alarmTimers.size,
    }),
  };
}
