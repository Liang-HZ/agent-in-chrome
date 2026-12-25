// 零依赖 CDP 客户端。CLI/headless 模式的传输层底座。
//
// 桌面模式里这一层是 Chrome 自己：扩展调它的调试器 API，浏览器内部
// 就把命令递给了目标标签页。CLI 模式没有扩展，我们自己连浏览器的 WebSocket 端点，
// 把同样的命令发出去——所以上层（sw.js 那 7000 行）可以完全不动。
//
// 只用 flatten 模式（attachToTarget({flatten:true})）：所有 target 的消息都走
// **同一条** WebSocket，靠 sessionId 分流。老式的嵌套 Target.sendMessageToTarget
// 已经废弃，而且每个 target 一条连接在 OOPIF 多的页面上会开出十几条。
//
// 生命周期：一个 Chrome 一个 client，多个 MCP 会话各连自己的（CDP 允许多客户端，
// 这也是 CLI 模式不需要 unix socket 主从竞争的原因——那套是 native messaging
// 只准一条连接才逼出来的）。

import crypto from "node:crypto";

const DEFAULT_TIMEOUT_MS = 30_000;

/*
 * 从 CDP 的 targetId 推出一个稳定的整数 tabId（31 位正整数，恒 >= 1）。
 * targetId 在标签页的整个生命周期里不变，所以由它推导出来的 tabId 天然跨进程一致
 * ——不能按进程自增：会话归属是跨进程持久化的，编号重排就会指到别的标签页上。
 */
/**
 * 为什么不能按进程自增：会话归属（哪个会话占着哪个 tabId）是**跨进程持久化**的
 * ——主会话退出后，从会话会重新竞争成主、在新进程里重建工具层，然后从存档里
 * 读回「我占着 tabId 3」。自增编号在新进程里是按 target 发现顺序重排的，于是
 * 那个 3 指到了别的标签页上。实测症状：接管后 `document.title` 返回空串
 * （落到了压舱的 about:blank 上）——**不报错、悄悄操作错对象**，正是这个项目
 * 最不能出的那类问题。
 *
 * targetId 在标签页的整个生命周期里不变，所以由它推导天然跨进程一致。
 * 取 31 位正整数：Chrome 自己的 tabId 也是这个量级（实测真实浏览器给过 782309990）。
 */
export function tabIdForTarget(targetId) {
  const h = crypto.createHash("sha1").update(String(targetId)).digest();
  return (h.readUInt32BE(0) & 0x7fffffff) || 1;
}

export class CdpError extends Error {
  constructor(msg, { method, params, sessionId } = {}) {
    super(msg);
    this.name = "CdpError";
    this.method = method;
    this.params = params;
    this.sessionId = sessionId;
  }
}

/*
 * 传输层。CDP 有两条物理通道，帧格式（JSON-RPC）完全一样，只有「怎么送出去」不同：
 *
 *   · WebSocket —— `--remote-debugging-port` 开出来的 `ws://127.0.0.1:<port>`。
 *     **任何本机进程都连得上**，Chrome 不认令牌，端口号还写在 DevToolsActivePort 里。
 *     换来的是浏览器能被**别的进程收养**（KEEP 热复用、换主接管全靠它）。
 *   · 管道 —— `--remote-debugging-pipe`，走子进程的 fd 3（我们写）/ fd 4（我们读），
 *     帧之间用 `\0` 分隔。**天然只有父进程用得上**，Chrome 不监听任何 TCP 端口、
 *     也不写 DevToolsActivePort。代价是浏览器绑在本进程上：关掉 fd3/fd4 它自己退出。
 *
 * 选哪条在 browser-launch.mjs 里定（见那边的 USE_PIPE）。这里只管把两种通道
 * 抹平成同一个接口，上面 CdpClient 的逻辑一行都不用分叉。
 * 两个实现都提供 open({onMessage,onClose}) / write(frame) / close() 三个方法。
 */
class WsTransport {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
  }
  open({ onMessage, onClose }) {
    // Node 的**全局** WebSocket 是 22 才无条件有的（18.20.8 / 20.19.0 实测
    // `typeof WebSocket === "undefined"`，2026-09-10）。零依赖是硬约束，不可能引 ws 包，
    // 所以这条通道对老 Node 就是不可用——但**默认路径不受影响**：不设 KEEP 时走的是
    // 管道（browser-launch.mjs 的 USE_PIPE），管道不碰 WebSocket。
    // 挡在这里而不是让它抛裸 ReferenceError：实测 Node 18 + KEEP=1 用户看到的原文是
    // 「自启浏览器失败：WebSocket is not defined」——既不知道是 Node 版本的事，
    // 也不知道拿掉 KEEP 就能跑。
    if (typeof WebSocket === "undefined") {
      return Promise.reject(
        new CdpError(
          `这条 CDP 通道要 Node 的全局 WebSocket，${process.version} 没有（Node 22+ 才有；` +
            `本机装的 Node 太老）。两条出路：升级到 Node 22+，或去掉 AGENT_IN_CHROME_KEEP=1 / ` +
            `AGENT_IN_CHROME_CDP_TRANSPORT=port —— 默认的管道通道在老 Node 上照常能跑，` +
            `代价只是每次会话都要冷启一次浏览器。`
        )
      );
    }
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      // CDP 的帧可以很大（截图的 base64、read_page 的整棵树），Node 的 WebSocket
      // 默认没有大小限制，这里不设 maxPayload。
      ws.onopen = () => {
        this.ws = ws;
        resolve();
      };
      ws.onerror = () => reject(new CdpError(`连不上浏览器的 CDP 端点：${this.wsUrl}`));
      ws.onclose = () => onClose();
      ws.onmessage = (ev) => onMessage(ev.data);
    });
  }
  write(frame) {
    this.ws.send(JSON.stringify(frame));
  }
  close() {
    try {
      this.ws?.close();
    } catch {}
  }
}

class PipeTransport {
  /* @param read fd4 的可读流（Chrome → 我们） @param write fd3 的可写流（我们 → Chrome） */
  constructor(read, write) {
    this.read = read;
    this.write_ = write;
  }
  open({ onMessage, onClose }) {
    // 帧以 \0 分隔。**必须按字节缓冲再切**：一帧可能被拆进多个 chunk，
    // 而截图的 base64 动辄几 MB，按 chunk 解析必然把帧劈开。
    //
    // 攒法是**攒块，不是攒 Buffer**。原来每来一块就 `buf = Buffer.concat([buf, chunk])`，
    // 再从头 `buf.indexOf(0)` 扫一遍整个累加器——两处都是 O(帧长) × O(块数)，
    // 合起来对帧长超线性。实测（喂真 PipeTransport，64KB 块，同机同一套投喂）：
    //   旧：1MB 3ms / 4MB 33ms / 8MB 125ms / 16MB 531ms —— 帧长 16 倍，耗时 177 倍
    //   新：1MB 0ms / 4MB  2ms / 8MB   4ms / 16MB   7ms
    // 而整页截图、大响应体正好是这种帧，管道又是默认传输（见 browser-launch 的 USE_PIPE）。
    //
    // 现在：分隔符**只在新到的这一块里找**（前面的块早就找过了，没有才留下来的），
    // 攒着的块到凑齐一帧时才 concat 一次。每个字节只被拷贝一次，对帧长线性。
    let parts = []; // 还没凑齐一帧的那些块
    let partsLen = 0;
    this.read.on("data", (chunk) => {
      let start = 0;
      let i;
      while ((i = chunk.indexOf(0, start)) >= 0) {
        const piece = chunk.subarray(start, i);
        let raw;
        if (parts.length) {
          parts.push(piece);
          raw = Buffer.concat(parts, partsLen + piece.length).toString("utf8");
          parts = [];
          partsLen = 0;
        } else {
          // 一块里就装下了整帧（绝大多数命令回执都是），一次拷贝都不用
          raw = piece.toString("utf8");
        }
        start = i + 1;
        if (raw) onMessage(raw);
      }
      if (start < chunk.length) {
        // 尾巴是下一帧的开头。**必须整块留着按字节拼**：多字节 UTF-8 会被切开，
        // 这里就 toString 的话切在字符中间的那几帧会解出替换符
        const tail = chunk.subarray(start);
        parts.push(tail);
        partsLen += tail.length;
      }
    });
    const done = () => onClose();
    this.read.on("close", done);
    this.read.on("end", done);
    // 写端断了同样是「浏览器没了」：不接这个事件的话，Chrome 崩溃时
    // 我们会一直等到每条命令各自超时，而不是当场说清楚
    this.write_.on("close", done);
    this.write_.on("error", done);
    return Promise.resolve();
  }
  write(frame) {
    this.write_.write(JSON.stringify(frame) + "\0");
  }
  close() {
    // 关掉管道 = 浏览器退出（实测三秒内），这正是 pipe 模式要的语义
    try {
      this.read?.destroy();
    } catch {}
    try {
      this.write_?.destroy();
    } catch {}
  }
}

export class CdpClient {
  #tx = null;
  #nextId = 1;
  #pending = new Map(); // id -> {resolve, reject, timer, method}
  #listeners = new Set(); // (method, params, sessionId) => void
  #closed = false;
  #closeReason = null;
  #closeHandlers = new Set();
  #closeNotified = false;

  /*
   * @param target `ws://…` 字符串，或 `{pipe:{read,write}}`（子进程的 fd4/fd3）
   */
  constructor(target, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    if (typeof target === "string") {
      this.wsUrl = target;
      this.#tx = new WsTransport(target);
      this.kind = "ws";
    } else if (target?.pipe?.read && target?.pipe?.write) {
      this.wsUrl = null;
      this.#tx = new PipeTransport(target.pipe.read, target.pipe.write);
      this.kind = "pipe";
    } else {
      throw new CdpError("CdpClient 要一个 ws:// 地址或 {pipe:{read,write}}");
    }
    this.timeoutMs = timeoutMs;
  }

  async connect() {
    await this.#tx.open({
      onMessage: (data) => this.#onMessage(data),
      onClose: () => this.#settleAllPending(),
    });
    return this;
  }

  /**
   * 连接没了：把在途命令一次性拒掉。幂等——两条流各来一次 close，close() 自己
   * 也会调一遍。
   *
   * 这段以前直接写在 onClose 里，于是 close() 这条路走不到它：close() 先关传输、
   * 再置 `#closed = true`，而传输的 onClose 是**下一拍**才来的（`destroy()` 和
   * `ws.close()` 都是异步），来的时候被开头那句 `if (this.#closed) return` 挡掉，
   * 整个拒绝循环被跳过。表现是在途命令一条都不 settle，各自吊到 30s 超时。
   * 实测：`close()` 之后 5 秒在途命令仍未落定，Node 进程整整 30003ms 才退出——
   * MCP server 在命令进行中退出就会卡满一整个 CDP 超时。
   */
  #settleAllPending() {
    if (this.#closed && !this.#pending.size) return;
    this.#closed = true;
    const why = this.#closeReason || "浏览器的 CDP 连接断开了（浏览器可能退出了）";
    for (const [, p] of this.#pending) {
      clearTimeout(p.timer);
      p.reject(new CdpError(why, { method: p.method }));
    }
    this.#pending.clear();
    // 「连接没了」要能传出去：CLI 模式的 MCP server 靠它**立刻**知道浏览器退出了，
    // 不必等下一次工具调用才发现（见 mcp/server.mjs 的 recoverCdp）。
    // #closed 那个早退条件会让这个函数被跑两遍（close() 一次、传输的 onClose 一次），
    // 所以单独记一笔，回调只发一次。
    if (!this.#closeNotified) {
      this.#closeNotified = true;
      for (const fn of [...this.#closeHandlers]) {
        try {
          fn(why);
        } catch {}
      }
    }
  }

  /* 连接断掉时叫一声（只叫一次）。返回退订函数。 */
  onClose(fn) {
    this.#closeHandlers.add(fn);
    if (this.#closeNotified) {
      try {
        fn(this.#closeReason);
      } catch {}
    }
    return () => this.#closeHandlers.delete(fn);
  }

  get closed() {
    return this.#closed;
  }

  #onMessage(data) {
    let msg;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    if (msg.id !== undefined && this.#pending.has(msg.id)) {
      const p = this.#pending.get(msg.id);
      this.#pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) {
        // 把 CDP 的原文带上：像 "Node with given id does not belong to the document"
        // 这种报错本身就是排查线索，包一层「命令失败」等于把线索扔掉。
        p.reject(
          new CdpError(`${p.method}: ${msg.error.message}${msg.error.data ? ` (${msg.error.data})` : ""}`, {
            method: p.method,
            sessionId: p.sessionId,
          })
        );
      } else {
        p.resolve(msg.result);
      }
      return;
    }
    if (msg.method) {
      for (const fn of this.#listeners) {
        try {
          fn(msg.method, msg.params, msg.sessionId);
        } catch {
          // 监听器自己的异常不能影响分流
        }
      }
    }
  }

  /* 收 CDP 事件。返回退订函数。 */
  onEvent(fn) {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  /*
   * 发一条 CDP 命令，resolve 出 result；带 sessionId 就发给那个 target 的会话。
   * 连接已关闭直接 reject；超时（默认 30s）也 reject，两种都是 CdpError。
   */
  send(method, params = {}, sessionId = undefined, { timeoutMs = this.timeoutMs } = {}) {
    // 文案要带下一步：这句话会**原样**变成模型看到的工具报错。以前只有干巴巴的
    // 「CDP 连接已关闭」五个字，看到的人分不出「浏览器退出了、重试一次就好」和
    // 「这个连接彻底废了、得重启」，而正确动作恰恰是前者（见 docs/CLI.md
    // 「浏览器没就绪」那张表）。正常路径上这句已经很难被看到了——帧在进工具层
    // 之前就会被 cdp/bridge.mjs 的 send 打回去，落进重新拉起那条路。
    if (this.#closed || !this.#tx)
      return Promise.reject(
        new CdpError(
          "CDP 连接已关闭：浏览器退出了（用户关掉、崩了，或者别人 cli-browser.mjs --stop 收了它）。" +
            "server 会在下一次工具调用时自己重新拉起一个（约 1~2s），直接重试即可；" +
            "旧浏览器里的标签页跟着没了，用 browser_new_tab 重新开。",
          { method }
        )
      );
    const id = this.#nextId++;
    const frame = { id, method, params };
    if (sessionId) frame.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(
          new CdpError(
            `${method} ${timeoutMs}ms 没有回执。` +
              // 这条超时最常见的原因就是「后台标签页不产帧」，别让人再查一遍
              "如果是鼠标类命令或截图，先确认这个标签页开了 Emulation.setFocusEmulationEnabled——" +
              "后台标签页不产合成帧时，Chrome 内部会等到 5s 硬超时。",
            { method, params, sessionId }
          )
        );
      }, timeoutMs);
      // 这个定时器不该替进程续命：命令自己等不等得到回执，和「Node 还有没有事要做」
      // 是两回事。不 unref 的话，浏览器一关、连接一断，最后一条命令的 30s 超时
      // 仍然吊着事件循环，进程要到它响了才肯退。
      timer.unref?.();
      this.#pending.set(id, { resolve, reject, timer, method, sessionId });
      try {
        this.#tx.write(frame);
      } catch (e) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(new CdpError(`${method} 发不出去：${e.message}`, { method }));
      }
    });
  }

  close(reason) {
    this.#closeReason = reason;
    try {
      this.#tx?.close();
    } catch {}
    // 自己走一遍收尾，别指望传输的 onClose——理由见 #settleAllPending 的注释。
    // 它是幂等的，onClose 随后再来一次是空操作。
    this.#settleAllPending();
  }
}

/*
 * 连上浏览器，并把 target 表维护起来：CDP 认 32 位十六进制 targetId，
 * chrome.tabs.* 那套 API 认整数 tabId，这一层在两者之间翻译，
 * 并把 target 的增删改抛成 created / destroyed / changed 三种事件（见 on()）。
 */
/**
 * 为什么要自己维护一张表：chrome.tabs.* 那套 API 认的是**整数 tabId**，CDP 认的是
 * 32 位十六进制 targetId。shim 层要在两者之间翻译，而且 tabId 必须在一个标签页的
 * 整个生命周期里稳定——模型会把它记在上下文里反复用。
 */
export class Browser {
  /** targetId -> {targetId, type, url, title, sessionId, tabId, windowId} */
  targets = new Map();
  /** tabId -> targetId */
  #byTab = new Map();
  /** 我们自己记的「哪个标签页在前台」：CDP 不报这个，但 chrome.tabs.active 要用 */
  activeTargetId = null;
  #handlers = { created: new Set(), destroyed: new Set(), changed: new Set() };

  constructor(client) {
    this.client = client;
  }

  /* @param target `ws://…` 或 `{pipe:{read,write}}`，见 CdpClient 的构造函数 */
  static async connect(target, opts) {
    const client = await new CdpClient(target, opts).connect();
    const br = new Browser(client);
    await br.#init();
    return br;
  }

  async #init() {
    this.client.onEvent((method, params, sessionId) => this.#onEvent(method, params, sessionId));
    // autoAttach + flatten：新开的标签页、以及页面里的 OOPIF，都会自动 attach 进来，
    // 不用我们轮询。waitForDebuggerOnStart=false：不要暂停在起跑线上，
    // 我们没有「等调试器接管」这个需求，暂停了反而会让导航看起来卡住。
    // filter 只要 page：**不能在这一级把 iframe 也收下**。
    // 收下的话跨进程 iframe(OOPIF) 会 attach 在浏览器级会话上，
    // 它的 Target.attachedToTarget 事件就没有 sessionId 可循，
    // 于是既进不了「这个 OOPIF 属于哪个标签页」的账，也传不到工具层
    // （工具层要靠这个事件建 oopifSessions 表才能操作跨进程 iframe）。
    // OOPIF 由 chrome-shim 在**每个标签页自己的会话**上开 autoAttach 收，
    // 那样事件带着标签页的 sessionId，归属清楚。
    await this.client.send("Target.setAutoAttach", {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
      filter: [{ type: "page", exclude: false }],
    });
    await this.client.send("Target.setDiscoverTargets", { discover: true });
    const { targetInfos } = await this.client.send("Target.getTargets");
    this.#seed(targetInfos);
    // 第一张页面当作前台（headless 里没人切标签页，除非我们自己切）
    const firstPage = [...this.targets.values()].find((t) => t.type === "page");
    this.activeTargetId = firstPage?.targetId || null;
  }

  #seed(targetInfos) {
    for (const info of targetInfos || []) {
      const rec = this.#upsert(info);
      if (rec) rec.__emittedCreated = true;
    }
  }

  /**
   * @param onlyUpdate 只更新已有记录，不新建。发现类事件（targetCreated /
   *   targetInfoChanged）对 iframe 用它——理由见 #onEvent 里 detachedFromTarget 那段。
   */
  #upsert(info, sessionId, { onlyUpdate = false } = {}) {
    if (info.type !== "page" && info.type !== "iframe") return null;
    let rec = this.targets.get(info.targetId);
    if (!rec && onlyUpdate) return null;
    // 这一发是不是**新建**：attachedToTarget 靠它决定要不要报 created。
    // 同一张页会被反复 attach（页面会话断了再 attach、工具层开关 autoAttach、
    // 我们自己 session() 补 attach），每次都报 created 的话，shim 会照发一条
    // chrome.tabs.onCreated —— sw.js 靠那条事件**当场认领弹窗**，于是一张早就
    // 归了别人的页会被重新记成「刚弹出来的新页」，归属和角标账一起错。
    const fresh = !rec;
    if (!rec) {
      rec = {
        targetId: info.targetId,
        type: info.type,
        url: info.url,
        title: info.title,
        sessionId: sessionId || null,
        // iframe（OOPIF）不是标签页，不该占 tabId：模型看到的标签页清单里不能出现它们
        tabId: info.type === "page" ? tabIdForTarget(info.targetId) : null,
        openerId: info.openerId || null,
        windowId: 1,
        __emittedCreated: false,
      };
      this.targets.set(info.targetId, rec);
      if (rec.tabId) this.#byTab.set(rec.tabId, info.targetId);
    } else {
      rec.url = info.url ?? rec.url;
      rec.title = info.title ?? rec.title;
      if (info.openerId && !rec.openerId) rec.openerId = info.openerId;
      if (sessionId) rec.sessionId = sessionId;
    }
    rec.__fresh = fresh;
    return rec;
  }

  #onEvent(method, params, sessionId) {
    if (method === "Target.attachedToTarget") {
      // 每个 auto-attach 上来的 target 都无条件补一发 runIfWaitingForDebugger。
      //
      // 不发的话：页面脚本同步开弹窗（window.open / 点 target=_blank 链接触发的
      // JS 弹窗）时，Chromium 会扣住 opener 渲染进程里那次同步调用，等 auto-attach
      // 的调试客户端对新 target 表完态才放行——**哪怕 waitingForDebugger 是 false、
      // setAutoAttach 里 waitForDebuggerOnStart 也是 false**。表态就是这一句。
      // 症状（原始 CDP 逐项对照定位）：正在跑的 Runtime.evaluate 永无回执，30s 超时；
      // 关掉浏览器级 setAutoAttach 或补发这句，同一求值 20ms 内返回。
      // Puppeteer 对每个 attachedToTarget 同样无条件发它，语义就是「不暂停，继续跑」，
      // 对没在等的 target 是空操作。
      this.client.send("Runtime.runIfWaitingForDebugger", {}, params.sessionId).catch(() => {});
      const rec = this.#upsert(params.targetInfo, params.sessionId);
      // 只有**这一发真的新建了记录**才报 created（理由见 #upsert 里的 fresh）
      if (rec && !rec.__emittedCreated) {
        rec.__emittedCreated = true;
        for (const fn of this.#handlers.created) fn(rec);
      }
      return;
    }
    if (method === "Target.detachedFromTarget") {
      // 标签页（page）：只把会话置空，记录留着。它还在，下一次 session() 会重新
      // attach——而 tabId 必须在标签页的整个生命周期里稳定（见 tabIdForTarget）。
      //
      // OOPIF（iframe）：**整条记录删掉**。「这张表只增不减」的根因是 iframe 的
      // `Target.targetDestroyed` 根本不保证来——实测（真 Chrome，含 30 个跨站
      // iframe 的页面连导 10 次）：iframe attach 300 次、detachedFromTarget 270 次，
      // 而 targetDestroyed 只有 90 次，targets 从 1 涨到 211（page 1 / iframe 210），
      // 每轮导航稳定残留 30 条、只增不减。一张挂着广告位或嵌入播放器的页面停一天，
      // 这里就是几万条死记录。
      //
      // 删得掉的依据：**iframe 记录没有任何消费者**。tabId 只发给 page（iframe 是
      // null，不进 #byTab），chrome-shim 那边每一处查表都带 `type === "page"` 或按
      // tabId 找，created/destroyed 两个回调也都对非 page 直接 return。而这条会话
      // 已经断了，它本来就再也发不出命令去。帧要是又 attach 回来（我们自己
      // setAutoAttach 开关一轮就会），attachedToTarget 会把记录原样建回来。
      for (const [id, rec] of this.targets) {
        if (rec.sessionId !== params.sessionId) continue;
        if (rec.type === "iframe") this.targets.delete(id);
        else rec.sessionId = null;
      }
      return;
    }
    // 发现类事件。`Target.setDiscoverTargets` 开着，所以**每一个** target 的
    // created/infoChanged 都会送过来，iframe 也不例外——光在 detach 那头删是没用的，
    // 下一条 targetInfoChanged 立刻又把它建回来（实测：只改 detach 那一处，
    // 10 轮导航后 targets 仍然是 211，一条都没少）。
    //
    // 所以对 iframe 只更新、不新建：**没 attach 上的跨进程帧我们既用不着也够不着**，
    // 建了就是纯占内存。真要用它的时候（工具层开 autoAttach 扫浮层/上传）走的是
    // attachedToTarget 那条路，记录在那里建。page 照旧无条件建——新标签页正是靠
    // 这两条事件被发现的。
    const discovery = (info) => this.#upsert(info, undefined, { onlyUpdate: info?.type === "iframe" });
    if (method === "Target.targetCreated") {
      discovery(params.targetInfo);
      return;
    }
    if (method === "Target.targetInfoChanged") {
      const rec = discovery(params.targetInfo);
      if (rec) for (const fn of this.#handlers.changed) fn(rec);
      return;
    }
    if (method === "Target.targetDestroyed") {
      const rec = this.targets.get(params.targetId);
      if (rec) {
        this.targets.delete(params.targetId);
        if (rec.tabId) this.#byTab.delete(rec.tabId);
        if (this.activeTargetId === rec.targetId) this.activeTargetId = null;
        for (const fn of this.#handlers.destroyed) fn(rec);
      }
      return;
    }
  }

  on(kind, fn) {
    this.#handlers[kind].add(fn);
    return () => this.#handlers[kind].delete(fn);
  }

  /*
   * tabId -> 记录，找不到给 null（不抛）。热路径专用，走 #byTab 索引，O(1)。
   */
  /**
   * 热路径专用。CDP 事件分流里原来是 `[...this.targets.values()].find(t => t.tabId === …)`
   * ——每条事件一次 O(targets) 线性扫描，而 network 缓冲开着的页面每秒几百条事件、
   * targets 表在多 OOPIF 的站点上有几十上百条。#byTab 这张索引本来就一直维护着，
   * 只是没导出。
   */
  tryByTabId(tabId) {
    const targetId = this.#byTab.get(Number(tabId));
    return (targetId ? this.targets.get(targetId) : null) || null;
  }

  /* tabId -> 记录。找不到就抛，错误文案照产品口径写清楚下一步。 */
  byTabId(tabId) {
    const targetId = this.#byTab.get(Number(tabId));
    const rec = targetId ? this.targets.get(targetId) : null;
    if (!rec)
      throw new CdpError(
        `标签页 ${tabId} 不在了（可能已被关闭）。用 browser_tabs_list 看现在有哪些，或 browser_new_tab 重新开一张。`
      );
    return rec;
  }

  /* 现存的标签页记录（只有 type === "page"，不含 OOPIF） */
  pages() {
    return [...this.targets.values()].filter((t) => t.type === "page");
  }

  /* 保证这个 target 已经 attach，返回 sessionId */
  async session(rec) {
    if (rec.sessionId) return rec.sessionId;
    const { sessionId } = await this.client.send("Target.attachToTarget", {
      targetId: rec.targetId,
      flatten: true,
    });
    rec.sessionId = sessionId;
    return sessionId;
  }

  /* 往某个标签页发 CDP 命令 */
  async send(rec, method, params, opts) {
    const sessionId = await this.session(rec);
    return this.client.send(method, params, sessionId, opts);
  }
}
