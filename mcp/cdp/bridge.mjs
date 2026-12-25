// CLI/headless 模式的桥接：把「扩展 → native host → unix socket → MCP server」
// 这三级压成一级——工具层就在本进程里跑，直接用 CDP 说话。
//
//   桌面模式  MCP server ──socket── native host ──stdio── 扩展(SW) ──调试器 API── 浏览器
//   CLI 模式  MCP server ── 内存里的假 port ── sw.js(同进程) ── 直连 CDP ── 浏览器
//
// 两边跑的是**同一个 sw.js**，所以工具行为一致；差别只在它脚下那层 chrome.*
// 是 Chrome 给的还是 cdp/chrome-shim.mjs 给的。
//
// 顺带说明 CLI 模式为什么不需要 unix socket 主从竞争：那套是被 native messaging
// 「一个扩展只准一条连接」逼出来的。CDP 端点允许多客户端，每个 MCP 进程各连自己的。

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ensureBrowser, stopBrowser, markAdoptable, HEADLESS, KEEP_BROWSER, log } from "./browser-launch.mjs";
import { Browser } from "./client.mjs";
import { createChromeShim } from "./chrome-shim.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

/*
 * 找 extension/ 目录。
 * 安装后运行时目录是 ~/.agent-in-chrome/agent-in-chrome/（本文件在它的 cdp/ 子目录里），
 * 源码目录下则是仓库根的 extension/。
 */
export function extensionDir() {
  const cands = [
    process.env.AGENT_IN_CHROME_EXT_DIR,
    path.join(HERE, "..", "extension"), // 安装后：<runtime>/extension
    path.join(HERE, "..", "..", "extension"), // 源码：<repo>/extension
  ];
  for (const c of cands) if (c && fs.existsSync(path.join(c, "sw.js"))) return path.resolve(c);
  throw new Error(
    "找不到 extension/sw.js —— CLI 模式要把工具层 import 进来才能跑。\n" +
      `找过：${cands.filter(Boolean).join("、")}\n` +
      "从源码目录跑就没这个问题；装过的话补跑一次安装器把 extension/ 同步过去：\n" +
      "  npx stagefinch@latest install（从 git 克隆跑的是 node scripts/install.mjs）"
  );
}

/*
 * shim 的 chrome.storage 落在哪：**我们刚连上的这个浏览器自己的 profile 目录**。
 * 传入 ensureBrowser() 报回来的浏览器记录，返回解析成绝对路径的 profile 目录；
 * 记录里没有 profileDir 就直接抛错，不回落到共用目录。
 */
/**
 * 取 `ensureBrowser()` 报回来的 profileDir，而不是自己再读一遍 `AGENT_IN_CHROME_PROFILE`：
 * 那个记录说的是「这个浏览器的 `--user-data-dir` 到底是什么」——包括收养已在跑的浏览器
 * 那条路径。自己重算等于把同一件事推导两遍，两处哪天不一致，storage 就跟错了浏览器。
 *
 * 为什么必须按 profile 分（会话归属跨浏览器认领、两个实例交替把对方写没），
 * 见 chrome-shim.mjs 里 chromeShim.storage 那段。
 *
 * 缺 profileDir 时**直接报错，不回落到共用目录**：静默回落正是原来那个 bug 本身，
 * 而且它坏得没有声音。ensureBrowser 的每条返回路径都带着 profileDir，所以真走到这里
 * 就是代码写错了，不是用户环境的问题。
 */
export function shimStateDir(info) {
  if (!info?.profileDir)
    throw new Error(
      "浏览器记录里没有 profileDir，无法决定 chrome.storage 放哪。\n" +
        "（storage 必须按 profile 分：见 cdp/chrome-shim.mjs 里 storage 那段。" +
        "这是 ensureBrowser 的返回值缺了字段，属于代码问题，不是环境问题。）"
    );
  // resolve 一下：这条路径要参与「是不是同一个 profile」的判断，也要被拼成文件名，
  // 相对路径会跟着调用方的 cwd 飘。
  return path.resolve(info.profileDir);
}

/**
 * 这一层要用到的外部实现，集中在一处好让测试换掉（2026-09-03）。
 *
 * 为什么非要可注入：起桥接的失败清理（连不上 / shim 建不起来 / import 抛了都要把
 * 刚起的浏览器收掉）只有在**失败**时才跑，而真跑一遍要起一个真浏览器。不注入就
 * 只能靠人肉复现，于是这段清理逻辑长期没有任何测试盯着。
 */
const DEFAULT_DEPS = {
  ensureBrowser,
  stopBrowser,
  // 和 stopBrowser 一样要能被换掉：close() 那条路也会写账（见 close 里的注释）
  markAdoptable,
  connect: (target) => Browser.connect(target),
  createChromeShim,
  importSw: (extDir) => import(pathToFileURL(path.join(extDir, "sw.js")).href),
  // 函数而不是取值：KEEP 是环境变量算出来的模块常量，测试要能按用例换
  keepBrowser: () => KEEP_BROWSER,
};

/** 一个浏览器实例的印。session 区靠它认「这份是不是上一个浏览器留下的」 */
function stampOf(info) {
  return `${info.pid}:${info.startedAt || info.browserGuid || ""}`;
}

/*
 * 起桥接。
 *
 * @param onFrame 收 sw.js 发出来的帧（{type:"result"|"hello"|"pong", …}），
 *                形状和桌面模式里从 socket 收到的完全一样。
 * @param deps    见 DEFAULT_DEPS，只有测试会传。
 */
export async function startCdpBridge({ onFrame, headless = HEADLESS, deps } = {}) {
  const d = { ...DEFAULT_DEPS, ...(deps || {}) };
  const extDir = extensionDir();
  const manifest = JSON.parse(fs.readFileSync(path.join(extDir, "manifest.json"), "utf8"));

  const info = await d.ensureBrowser({ headless });
  // 浏览器已经起来了，从这里往后任何一步失败都必须**把它收掉**再把异常抛出去。
  // 不收的话：连不上 / shim 建不起来 / import sw.js 抛了，进程里 cdp 恒为 null，
  // 而那个浏览器还开着——端口模式下它会一直挂到有人 sweepOrphans 收它，
  // 管道模式下它绑着本进程的 fd，本进程不退它就不退。反复重试就是反复起浏览器。
  let browser = null;
  try {
    // 管道模式交回来的是两条流（fd3/fd4），端口模式是 ws:// 地址。
    // CdpClient 两种都收，上面的工具层一行都不用知道走的是哪条
    browser = await d.connect(info.pipe ? { pipe: info.pipe } : info.wsUrl);

    const shim = d.createChromeShim(browser, {
      manifest,
      stateDir: shimStateDir(info),
      // session 区的印。**不能让 shim 自己从 wsUrl 里取**：默认传输是管道，
      // 那时 wsUrl 恒为 null，每个浏览器的印都成了字符串 "null"，session 区永不清空
      //（见 chrome-shim.mjs 里 instanceStamp 那段）。pid + 启动时刻两种传输都有，
      // 而且同一个浏览器被别的 MCP 进程认领时算出来的是同一枚——正是 session 要的语义。
      instanceStamp: stampOf(info),
    });
    shim.setOnFromSw((msg) => {
      try {
        onFrame?.(msg);
      } catch (e) {
        log(`onFrame 抛了：${e?.message || e}`);
      }
    });

    // 必须先装好 chrome.*，再 import sw.js —— 它在模块顶层就会 connect()。
    globalThis.chrome = shim.chrome;
    await d.importSw(extDir);

    log(
      `CDP 桥接就绪：${info.kind} ${info.version} pid=${info.pid} ` +
        `headless=${info.headless} ${info.adopted ? "（复用）" : "（新起）"}`
    );
    return makeHandle({ info, browser, manifest, shim, headless, deps: d });
  } catch (e) {
    try {
      browser?.client?.close("桥接没起来");
    } catch {}
    // KEEP=1 时用户明说了「浏览器留着」，那就留着——他多半正拿它调试，而且下一次
    // 重试还能复用。除此之外一律收掉，别把一个没人用的浏览器丢在那儿。
    if (!d.keepBrowser()) {
      try {
        d.stopBrowser();
      } catch {}
    }
    throw e;
  }
}

/** 桥接句柄。startCdpBridge 成功那条路唯一的返回值，拆出来只是为了让上面能包 try/catch */
function makeHandle({ info, browser, manifest, shim, headless, deps }) {
  // info / browser 换绑时会整个换掉（见 reconnect），所以对外用 getter 给现值
  let cur = { info, browser };
  let stopped = false; // close() 之后不再自动恢复：那是我们自己收的
  let reconnecting = null; // 单飞：并发的调用共用同一个 promise
  const lostHandlers = new Set();

  /** 盯住当前这条 CDP 连接：断了就叫一声（我们自己收的那次不算） */
  function watchLost(b) {
    b.client.onClose?.(() => {
      if (stopped || b !== cur.browser) return;
      for (const fn of [...lostHandlers]) {
        try {
          fn();
        } catch (e) {
          log(`onLost 抛了：${e?.message || e}`);
        }
      }
    });
  }
  watchLost(browser);

  /** 脚下这条 CDP 连接还活着吗。send 和对外的 ready() 用的是同一份判断 */
  const ready = () => !cur.browser.client.closed;

  return {
    get info() {
      return cur.info;
    },
    get browser() {
      return cur.browser;
    },
    version: manifest.version,
    /*
     * 浏览器那头没了的时候叫一声（返回一个取消订阅的函数）。恢复本身不在这里做。
     */
    /**
     * CLI 模式的 MCP server 只拿它记日志——恢复本身放在
     * 下一次工具调用里做（见 mcp/server.mjs 的 recoverCdp 与 startCdpMode 里的说明：
     * 断连分不出真崩和用户主动 --stop，不能一断就顶回去）。
     */
    onLost: (fn) => (lostHandlers.add(fn), () => lostHandlers.delete(fn)),
    /*
     * 浏览器退出后在**本进程内**恢复：重新起（或收养）一个浏览器，把 shim 换绑过去。
     * 复用同一个 shim（sw.js 一个进程只 import 得了一次），并发调用共用同一个 promise，
     * 成功返回新的浏览器记录；失败时把刚起的浏览器收掉再抛。
     */
    /**
     * 为什么不是「重跑一遍 startCdpBridge」：sw.js 是 ESM，一个进程只 import 得了
     * 一次，它模块顶层拿到的 connectNative 管子属于第一个 shim。再建一个 shim 只会
     * 得到一个连不到工具层的空壳。所以复用同一个 shim，只换它脚下的浏览器
     *（换绑要销哪些账、为什么，见 chrome-shim.mjs 的 rebind）。
     *
     * 失败时照 startCdpBridge 同样的规矩：把刚起的浏览器收掉再抛（KEEP=1 时留着）。
     */
    reconnect: () => {
      // close() 之后不再拉起：那是我们自己收的灯。不拦的话，退出路径上一条
      // 还没落定的代发调用能把 recoverCdp 叫起来，起出一个**没人管的浏览器**
      // ——本进程紧接着就 exit 了，端口模式下它会一直挂到别人扫孤儿。
      if (stopped) return Promise.reject(new Error("CDP 桥接已经收掉了（server 正在退出）"));
      if (reconnecting) return reconnecting;
      reconnecting = (async () => {
        const prev = cur.browser;
        const nextInfo = await deps.ensureBrowser({ headless });
        let next = null;
        try {
          next = await deps.connect(nextInfo.pipe ? { pipe: nextInfo.pipe } : nextInfo.wsUrl);
          await shim.rebind(next, { instanceStamp: stampOf(nextInfo) });
        } catch (e) {
          try {
            next?.client?.close("重连没起来");
          } catch {}
          if (!deps.keepBrowser()) {
            try {
              deps.stopBrowser();
            } catch {}
          }
          throw e;
        }
        cur = { info: nextInfo, browser: next };
        watchLost(next);
        // 旧连接多半已经断了，但管道模式下 fd 还挂着、在途命令还吊着，照收
        try {
          prev.client.close("浏览器已退出，换绑到新实例");
        } catch {}
        log(
          `CDP 桥接已重连：${nextInfo.kind} ${nextInfo.version} pid=${nextInfo.pid} ` +
            `${nextInfo.adopted ? "（复用）" : "（新起）"}`
        );
        return cur.info;
      })().finally(() => {
        reconnecting = null;
      });
      return reconnecting;
    },
    /*
     * 送一帧给工具层，等价于桌面模式里的 sendLine(hostConn, frame)。
     * **连接没了就打回 false**，语义和 sendLine 写不进去时一致。
     */
    /**
     * 为什么这一道非有不可（2026-09-04，F1）：工具层是活的（sw.js 在本进程里，
     * 帧递进去照样有回音），但它脚下的浏览器已经没了。这时候把帧递进去，
     * 每一条 chrome.* 都会撞在 CdpClient 上得到一句「CDP 连接已关闭」，
     * 而调用方拿到的是 isError 的**工具结果**——不是「没就绪」，于是
     * server.mjs 那套「没就绪 → recoverCdp 重新拉起」整条路一次都走不到，
     * 状态永远不自愈。实测症状：一个从会话的调用连报 196 次同一句、60 秒
     * 文案一字不变，而 browser_status 还报 connected:true / state:running
     * （它不碰 CDP，所以答得上来）。更糟的是 browser_tabs_list 会**静默**
     * 回一份空表——账实不符里最不能出的那种。
     *
     * 打回 false 之后，主自己的调用和代发给从会话的调用都会落进
     * waitForBridge()（它会叫 recoverCdp），照 docs/CLI.md 承诺的那样
     * 重新拉起一个浏览器再把这次调用送出去。
     */
    send: (frame) => {
      if (stopped || !ready()) return false;
      shim.sendToSw(frame);
      return true;
    },
    ready,
    /* shim 各张内部表的条目数，见 chrome-shim.mjs 里 stats 的注释。只给诊断和测试用 */
    stats: shim.stats,
    /*
     * 收工，「最后一个走的人关灯」。
     *
     * @param peersLeft 还有几个从会话连着。>0 就把浏览器留着：它们会重新竞争出
     *                  新主，新主收养这个浏览器，标签页和登录态都不丢。
     *                  AGENT_IN_CHROME_KEEP=1 则永远留着（下次冷启动省 1~2s）。
     */
    close: ({ keepBrowser, peersLeft = 0 } = {}) => {
      // **这里的每一条都要走 deps，不能直接调模块里的实现**（2026-09-05 修）。
      // 原来 close() 直接调 stopBrowser / markAdoptable / KEEP_BROWSER，注入进来的桩
      // 管不着它——于是拿桩浏览器起桥接的单元测试，close() 一下收掉的是**账本里那个
      // 真浏览器**（记录按 profile 存，桩不改它）。后果不是测试脏：npm test 会把同机
      // 正跑着的 e2e:browser 的 Chrome 杀掉，表现成 e2e 偶发红、每次症状还都不一样
      //（「本会话还没有目标标签页」/「之前的标签页 X 已经关掉了」/「CDP 连接断开」）。
      // 取证在 ~/.agent-in-chrome/agent-in-chrome-cli.log：桩桥接（pid=1/2/4）那几行
      // 后面 4~10ms 就是「收掉浏览器 pid=<e2e 那个真 pid>」，四次红各一条，无一例外。
      stopped = true;
      const keep = keepBrowser ?? deps.keepBrowser();
      const { info, browser } = cur;
      // 管道模式下浏览器**留不住**：它的 CDP 只有本进程用得上，关掉 fd 它三秒内自己退出
      //（实测）。这时候还去 markAdoptable 就是在账上写一句做不到的话——下一个进程
      // 按那笔账去认领，只会认到一个已经死了的浏览器。所以如实说、并且照实收掉。
      if (info.transport === "pipe") {
        try {
          browser.client.close("MCP server 退出");
        } catch {}
        if (peersLeft > 0)
          log(
            `还有 ${peersLeft} 个从会话在用，但当前是管道传输——浏览器跟本进程一起走。` +
              "要让浏览器活过主会话，用 AGENT_IN_CHROME_KEEP=1 改走端口模式（见 docs/CLI.md）。"
          );
        deps.stopBrowser();
        return;
      }
      try {
        browser.client.close("MCP server 退出");
      } catch {}
      if (!keep && peersLeft === 0) deps.stopBrowser();
      else {
        // 故意留下的浏览器要在账上记一笔（adoptable），否则它在 sweepOrphans 眼里
        // 就是「主人已死的孤儿」，下一个进程启动时会把它收掉——KEEP 省下的冷启动、
        // 从会话接管要保住的标签页，全没了。见 markAdoptable 的注释。
        deps.markAdoptable();
        log(`不收浏览器：${keep ? "AGENT_IN_CHROME_KEEP=1" : `还有 ${peersLeft} 个从会话在用`}`);
      }
    },
  };
}
