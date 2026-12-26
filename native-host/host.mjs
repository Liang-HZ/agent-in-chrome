#!/usr/bin/env node
// Stagefinch — native messaging host
//
// 这个进程由 Chrome 拉起，生命周期跟着扩展的 service worker 走（SW 一死就收到 EOF）。
// 所以它不持有任何业务状态，只做两件事：
//   1. stdio 长度前缀协议  <->  unix socket 上的换行分隔 JSON
//   2. 每 20s 往扩展发一个 ping，把 MV3 的 30s 空闲计时器顶回去
//
// 铁律：stdout 是协议通道，除了帧什么都不能写。日志一律进文件。

import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const RAW_SOCK = process.env.STAGEFINCH_SOCK !== undefined ? process.env.STAGEFINCH_SOCK : process.env.AGENT_IN_CHROME_SOCK;
const SOCK = RAW_SOCK || path.join(os.homedir(), ".stagefinch", "bridge.sock");
const LOG = path.join(os.homedir(), ".stagefinch", "host.log");
const PING_MS = 20_000;
const RECONNECT_MS = 1_000;
const STABILITY_MS = 1_500;
/**
 * 重连退避的上限。
 *
 * 刻意压在 server 的 BRIDGE_GRACE_MS（4s，见 mcp/server.mjs）以下：再长的话，用户刚起
 * 一个 agent 会话时第一次工具调用会撞在「浏览器没连上」上，省下的那点系统调用不值这个。
 * 真正把日志刷爆的从来不是重连频率，而是每次失败**记两行**（'error' 和 'close' 各调一次
 * drop）× 每行一次 statSync + 一次 appendFileSync，见下面的 noteDrop / dropped。
 */
const RECONNECT_MAX_MS = 3_000;

/**
 * native messaging 单帧上限（Chrome → host 方向）。
 *
 * Chrome 自己对这个方向的上限就是 64MB（反方向它只收 1MB），所以按 64MB 卡不会拒掉
 * 任何一帧它真会发的东西。
 *
 * 以前这里对 readUInt32LE 读出来的长度**一个字都不校验**，最大能读出 4GB。流一旦错位
 * （半帧、或者被写进一段不是帧的字节），长度就成了天文数字，从此每个字节都往缓冲里攒、
 * 再也不吐任何帧，**而且没有任何恢复路径**。实测喂 252MB 进去：进程内存 530MB、
 * 全程零输出、日志里也一个字都没有——表现只是「扩展突然不灵了」。
 */
const MAX_FRAME_BYTES = 64 * 1024 * 1024;

/**
 * 从 agent 侧收到的单行上限。
 *
 * server 那侧对未认证连接有 UNAUTHED_LINE_MAX（64KB），host 这侧**一个对应物都没有**：
 * sockBuf 按 \n 切，没等到换行就一直攒。实测喂 210MB 无换行数据进来，host 私有内存 1.63GB。
 *
 * 8MB 的来历：这个方向上跑的只有命令帧（call / hello / session-end / 握手），最大的
 * 也就几 KB；而且 host 转发给 Chrome 的那一跳被 Chrome 卡在 1MB，比这更大的帧本来就
 * 投递不出去。8 倍余量足够，超了就断开重连——把对不上的流丢掉重来，比揣着它强。
 */
const SOCK_LINE_MAX = 8 * 1024 * 1024;

/** 日志上限，超了轮转一代。理由见 browser-launch.mjs 的 rotateIfBig——
 * host 是被 Chrome 反复拉起的，这份日志的增速在三份里最快 */
const LOG_MAX_BYTES = 2_000_000;

/** 轮转检查的频率。理由与取舍见 browser-launch.mjs 的 LOG_CHECK_EVERY_BYTES */
const LOG_CHECK_EVERY_BYTES = 64 * 1024;
let logSinceCheck = Infinity; // 第一行一定查

function log(...parts) {
  try {
    // 这里不能 import browser-launch（host 是被 Chrome 直接拉起的独立进程，
    // 不该把 MCP 那一侧的模块拖进来），所以就地重复这几行
    logSinceCheck += parts.join(" ").length + 32;
    if (logSinceCheck >= LOG_CHECK_EVERY_BYTES) {
      logSinceCheck = 0;
      try {
        if (fs.statSync(LOG).size >= LOG_MAX_BYTES) fs.renameSync(LOG, `${LOG}.1`);
      } catch {}
    }
    // mode 0600：日志可能含会话/URL 片段，别按 umask 落成 0644 让同机别的用户读到。
    // 所在目录已是 0700（token.mjs 保证），这是纵深防御，零成本。
    fs.appendFileSync(LOG, `[${new Date().toISOString()}] ${parts.join(" ")}\n`, { mode: 0o600 });
  } catch {}
}

// ------------------------------------------------- Chrome 侧：长度前缀 + JSON

function toChrome(obj) {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  const head = Buffer.allocUnsafe(4);
  head.writeUInt32LE(body.length, 0);
  process.stdout.write(Buffer.concat([head, body]));
}

/**
 * stdin 的分帧缓冲：块数组 + 总字节数，而不是一路 Buffer.concat。
 *
 * concat 每来一块就重新分配并整份拷贝一次，攒到 n 字节要拷 O(n²)。实测喂 252MB 进来时
 * 事件循环被饿死到重连日志从 2 行/秒掉到十几秒 2 行——那已经不是「慢一点」，是整个
 * 进程失去响应。改成只在真要读的时候拼，拷贝量降回 O(n)。
 */
let stdinChunks = [];
let stdinBuffered = 0;

/* 把队首合并到至少 n 字节（只动队首，后面的块一概不碰）。调用方保证 stdinBuffered >= n */
function coalesceHead(n) {
  while (stdinChunks[0].length < n) stdinChunks.splice(0, 2, Buffer.concat([stdinChunks[0], stdinChunks[1]]));
}

/** 从队首取走 n 字节。调用方保证 stdinBuffered >= n */
function takeHead(n) {
  const out = Buffer.allocUnsafe(n);
  let off = 0;
  while (off < n) {
    const c = stdinChunks[0];
    const want = n - off;
    if (c.length <= want) {
      c.copy(out, off);
      off += c.length;
      stdinChunks.shift();
    } else {
      c.copy(out, off, 0, want);
      stdinChunks[0] = c.subarray(want);
      off += want;
    }
  }
  stdinBuffered -= n;
  return out;
}

process.stdin.on("data", (chunk) => {
  stdinChunks.push(chunk);
  stdinBuffered += chunk.length;
  for (;;) {
    if (stdinBuffered < 4) return;
    coalesceHead(4);
    const len = stdinChunks[0].readUInt32LE(0);
    if (len > MAX_FRAME_BYTES) {
      // 长度前缀离谱 = 流已经错位，后面的字节没有一个是可信的，在这条流里无从恢复
      // （没有帧边界可以重新对齐）。退出才是干净的恢复路径：Chrome 看到 native host
      // 退出会把 port 断开，扩展那侧的重连逻辑（sw.js 的 scheduleDial）会重新拉起一个，
      // 新进程从一个对齐的流开始。比「静默卡死、再也不吐帧」强得多。
      log(`扩展发来的帧长度不合理（${len} 字节 > 上限 ${MAX_FRAME_BYTES}），流已错位，退出让 Chrome 重新拉起`);
      process.exit(1);
    }
    if (stdinBuffered < 4 + len) return;
    takeHead(4);
    const body = takeHead(len);
    let msg;
    try {
      msg = JSON.parse(body.toString("utf8"));
    } catch (e) {
      log("扩展发来的帧解析失败:", e.message);
      continue;
    }
    onFromExtension(msg);
  }
});
let stdinEnded = false;
process.stdin.on("end", () => {
  stdinEnded = true;
  log("扩展断开（SW 可能被回收），退出");
  process.exit(0);
});
process.stdin.on("error", (e) => {
  stdinEnded = true;
  log("stdin 错误:", e.message);
  process.exit(0);
});

// --------------------------------------------------- agent 侧：unix socket

/**
 * 令牌模块在哪，取决于这份 host.mjs 是从哪儿跑起来的：
 *   仓库里   native-host/host.mjs  ← 令牌在 ../mcp/token.mjs
 *   装好后   ~/.stagefinch/runtime/host.mjs  ← 和 mcp/*.mjs 摊平在同一层，
 *            所以是 ./token.mjs（见 scripts/install.mjs 的 syncRuntime）
 * 两种布局的相对路径不可能同时成立，所以按「哪一份真的在旁边」来挑。
 * server.mjs 不需要这套：它和 mcp/*.mjs 在两种布局里都是同级的。
 */
const HERE = path.dirname(fileURLToPath(import.meta.url));
const { getToken, bridgeEndpoint, dataDirFor, handshakeNonce, handshakeProof, timingSafeEqualStr } = await import(
  fs.existsSync(path.join(HERE, "token.mjs")) ? "./token.mjs" : "../mcp/token.mjs"
);
/** 真正 connect 的端点：Windows 上是 SOCK 派生的命名管道，其余平台就是 SOCK（见 token.mjs） */
const ENDPOINT = bridgeEndpoint(SOCK);
/** 端点是命名管道 = 这个名字可以被别的本机进程抢先建出来，握手必须走严格那条 */
const ENDPOINT_IS_PIPE = ENDPOINT !== SOCK || process.platform === "win32";
/**
 * 等不到主出题时，允不允许退回「明文带令牌」的老握手。
 * unix socket 上允许（0700 目录，别人建不出那个路径，明文过线不多送任何东西，
 * 而且要兼容还没升级的旧版主）；命名管道上**绝不**——见 mcp/token.mjs 的 bridgeEndpoint。
 */
const LEGACY_TOKEN_HELLO_OK = !ENDPOINT_IS_PIPE;
/** 等主出题等多久就退回老握手（只有 unix socket 上会走到） */
const LEGACY_HELLO_WAIT_MS = 800;
/* 握手整体的死线：超了就断开重连，令牌一个字节都不发 */
const HANDSHAKE_TIMEOUT_MS = 10_000;
// 配置模块同一套双布局挑法。host 是扩展弹窗改配置的唯一落盘通道：
// 弹窗自己没有文件系统，而 MCP server 只在 agent 跑着的时候在——host 只要扩展连着就在。
const cfgMod = await import(fs.existsSync(path.join(HERE, "config.mjs")) ? "./config.mjs" : "../mcp/config.mjs");

/**
 * 打招呼要带的令牌。
 *
 * 只算一次并缓存：它每次重连都要用，而重连可能很频繁（SW 被回收、agent 重启）。
 * 读不到就带空串上去——那时会被 agent 侧当场断开，日志里能看见原因，
 * 比「悄悄连上了但什么都不灵」强。
 */
let tokenCache = null;
function authToken() {
  if (tokenCache === null) {
    try {
      tokenCache = getToken(dataDirFor(SOCK));
    } catch (e) {
      log("读不到桥接令牌:", e.message);
      tokenCache = "";
    }
  }
  return tokenCache;
}

let sock = null;
let sockBuf = "";
let reconnectTimer = null;
/**
 * 出站闸：当前这条到 agent 的连接，握手走完没有。
 *
 * 病灶（2026-09-28 实测，host 日志里每次启动一条）：Chrome 拉起 host 的同一瞬间，
 * 扩展的 hello 已经排在 stdin 上；而到 agent 那条连接刚 connect、主出的题还没回来。
 * 老代码拿到就照转——它成了这条连接的**第一行**，而主的第一行只认
 * hello(host/peer)+proof（见 mcp/server.mjs 的 onIncoming），整条连接被当场拒绝，
 * host 白白断开重连一次。日志里那句「agent 拒绝了我们的令牌：…第一行必须是…」
 * 就是这么来的：只发生在 host 启动的第一连（重连后扩展不会重发 hello，就再撞不上），
 * 看起来「偶发」，其实每次启动必现。规矩收成一句：**这条连接上第一个出站的字节
 * 必须是我们自己的 hello**。握手完成前扩展的帧按原顺序扣在下面这个队列里，
 * 走完立刻补发。扩展自己的 hello 照样进队列：greet() 里的补发是给「hello 比
 * 连接还早」的情形兜底的，两条路径都通，主那侧 hello(role:"extension") 幂等。
 */
let outboundReady = false;
let outboundQueue = [];
/** 队列上限：握手一直走不完（比如端点被抢占者占着）时，别把无界的账挂在内存里 */
const OUTBOUND_QUEUE_MAX = 64;
/**
 * 扩展的 hello（版本 + 这个 SW 实例的启动时刻）。
 *
 * 扩展只在**它自己**连上 host 的那一刻报一次，而 agent 进程是被客户端反复拉起的：
 * 晚一步启动的 server 永远等不到那一帧，`browser_status` 里的扩展版本就一直是
 * 「未知」——偏偏那正是排查「我改的扩展代码到底生效了没有」唯一的入口。
 * host 的命跨着两头（扩展活着它就在），所以这一帧存在这里，每有 agent 连上就补发一次。
 */
let lastExtHello = null;
/**
 * 扩展最近一次推送的 profile-state 帧（标签/备注/标签页与会话计数/域名线索）。
 * 与 lastExtHello 同样跨 agent 重启存活：新主连上时紧随 lastExtHello 补发一次。
 */
let lastProfileState = null;
/**
 * 令牌被拒只往日志里记一次，见下面 data 处理。
 *
 * 这两个（authWarned / 下面 connectSocket 里的 unauthorized 分支）只服务**老握手**：
 * 新握手（管道端点必走，unix socket 上对面是新版主时也走）根本不会把令牌发出去，
 * 对面无从「拒绝令牌」，走到那条分支的只可能是旧版本的主。别当成常规路径读。
 */
let authWarned = false;

/**
 * 「到 agent 那条 socket 通不通」。
 *
 * 弹窗上「已连接 agent」原来只看扩展手里那根 native port 在不在——而 host 进程是
 * Chrome 拉起的，agent 一个都没开它照样活着、照样每 20s ping 一次。于是用户看到
 * 「已连接 agent」，工具却一条都发不出去，最费解的那种状态。
 *
 * 所以 host 在自己这条 socket 通/断的时候各推一帧给扩展，扩展据此和 port 一起判。
 * 混版本：老 host 从不发这帧，扩展侧 agentUp 默认 true，退化成老行为（见 sw.js）。
 */
let agentLinkUp = null;
function notifyAgentLink(up) {
  if (agentLinkUp === up) return; // 重连退避每 1-3s 撞一次，别把这条刷成噪声
  agentLinkUp = up;
  toChrome({ type: "agent-link", up });
}

function toAgent(obj) {
  if (!sock || sock.destroyed) return false;
  try {
    sock.write(JSON.stringify(obj) + "\n");
    return true;
  } catch (e) {
    log("写 socket 失败:", e.message);
    return false;
  }
}

/**
 * 把握手期间扣下的帧按原顺序补发。
 *
 * 中途连接断了就停下，剩下的留在队列里等下一条连接（drop 关闸，下次 welcome 再开）；
 * 一帧都发不出去就 break，别对一条已经死了的连接反复 write。
 */
function flushOutbound() {
  while (outboundReady && outboundQueue.length && sock && !sock.destroyed) {
    if (!toAgent(outboundQueue.shift())) break;
  }
}

/**
 * 断开原因的折叠器。
 *
 * 「Chrome 开着、但一个 agent 会话都没有」是一天里的大多数时间。这段时间 Windows 上
 * 每一轮重连都必然失败，而失败路径上 drop() 会被 'error' 和 'close' **各调一次**，
 * 每次一行 statSync + 一行 appendFileSync —— 实测 2 行/秒、约 14MB/天（用户机器上
 * 那份日志 314 行里 270 行是这种噪声）。
 *
 * 原因字符串在空转期间是恒定的（同一个 ENOENT），所以只在**原因变了**的时候记一行，
 * 重复的攒着，等原因变了或者连上了再补一句「又重复了 N 次」——排查需要的是
 * 「断在什么原因上、断了多少次」，不是把同一句话抄 N 遍。
 */
let lastDropWhy = null;
let dropRepeats = 0;
function flushDropRepeats() {
  if (dropRepeats > 0) log(`（上一条「${lastDropWhy}」又重复了 ${dropRepeats} 次）`);
  dropRepeats = 0;
}
function noteDrop(why) {
  if (why === lastDropWhy) {
    dropRepeats++;
    return;
  }
  flushDropRepeats();
  lastDropWhy = why;
  log("与 agent 断开:", why);
}

function connectSocket() {
  if (sock && !sock.destroyed) return;
  // 文件不存在 = 主没起来，省一次注定失败的 connect；同时立即通知扩展 agentLinkUp=false，
  // 否则扩展乐观默认 agentUp=true，会在无任何 AI 客户端运行时误报「已连接 agent」。
  // 命名管道跳过 existsSync：对 \\.\pipe\ 做 stat 本身就是一次 CreateFile，会消耗管道实例。
  if (ENDPOINT === SOCK && !fs.existsSync(SOCK)) {
    notifyAgentLink(false);
    scheduleReconnect();
    return;
  }
  let initialPipeTimer = null;
  if (ENDPOINT_IS_PIPE && agentLinkUp === null) {
    // Windows 上管道不存在时 net.connect 会在 ~1-5ms 内触发 error → drop() → notifyAgentLink(false)；
    // 加 60ms 兜底防慢建连竞态，同时避免在 MCP server 已监听时多发一次误导性的 linkDrops。
    initialPipeTimer = setTimeout(() => {
      initialPipeTimer = null;
      if (agentLinkUp === null) notifyAgentLink(false);
    }, 60);
    initialPipeTimer.unref?.();
  }
  const s = net.connect(ENDPOINT);
  s.setEncoding("utf8");

  const cnonce = handshakeNonce();
  let greeted = false; // hello 已经发出去了
  let provedWith = null; // 作答时用的主随机数；走老握手时为 null
  let verified = false; // 对面证明了它握着同一份令牌
  let dropped = false;
  let impostor = false; // 反向证明失败：占着端点的进程拿不出令牌
  let stabilityTimer = null;
  let legacyTimer = null;
  let handshakeNotified = false;

  const markHandshakeReady = () => {
    if (sock !== s || s.destroyed || dropped) return;
    outboundReady = true;
    if (!handshakeNotified) {
      handshakeNotified = true;
      notifyAgentLink(true);
    }
    if (!stabilityTimer) {
      stabilityTimer = setTimeout(() => {
        stabilityTimer = null;
        if (sock !== s || s.destroyed || dropped) return;
        const hadDrop = lastDropWhy !== null;
        if (dropRepeats > 0) flushDropRepeats();
        lastDropWhy = null;
        reconnectDelay = RECONNECT_MS;
        if (hadDrop) log("已连上 agent:", SOCK);
      }, STABILITY_MS);
      stabilityTimer.unref?.();
    }
    flushOutbound();
  };

  /**
   * 打招呼。
   *
   * 以前是「一 connect 就把令牌明文推过去」——那正是这次修的东西：Windows 的管道名
   * 由固定路径派生、完全可预测，任何本机进程都能抢先把它建出来，然后白拿令牌，
   * 再借我们的 toChrome() 把任意帧投给扩展，直接驾驶用户登录着的浏览器。
   * 现在等主出题，用令牌算 HMAC 作答，令牌不上线（见 mcp/token.mjs 的 handshakeProof）。
   */
  const greet = (snonce) => {
    if (greeted || s.destroyed) return;
    greeted = true;
    provedWith = snonce || null;
    const frame = { type: "hello", role: "host", pid: process.pid };
    if (typeof lastExtHello?.profileId === "string" && lastExtHello.profileId) {
      frame.profileId = lastExtHello.profileId;
    }
    if (typeof lastExtHello?.runtimeId === "string" && lastExtHello.runtimeId) {
      frame.runtimeId = lastExtHello.runtimeId;
    }
    if (snonce) {
      frame.nonce = cnonce;
      frame.proof = handshakeProof(authToken(), "client", snonce, cnonce);
    } else {
      frame.token = authToken();
    }
    // 写给**这一条** socket，不走 toAgent：重连很频繁，toAgent 认的是模块级的 sock，
    // 万一它已经指向下一条连接，这一帧就会打到别人身上
    if (sock !== s) return;
    if (!toAgent(frame)) return;
    // 认证之后才补发：认证前只允许一行 hello（见 server.mjs 的 onIncoming）。
    // 若握手期间队列里已经扣下了同源的扩展 hello / profile-state，顺手去重以免双发。
    if (lastExtHello) {
      outboundQueue = outboundQueue.filter((m) => !(m && m.type === "hello" && m.role === "extension"));
      toAgent(lastExtHello);
    }
    if (lastProfileState) {
      outboundQueue = outboundQueue.filter((m) => !(m && m.type === "profile-state"));
      toAgent(lastProfileState);
    }
    // unix 的老握手到这就定稿了：第一行是我们自己的 hello，后面随便发。
    // 管道/新握手不走这里——出站闸要等 welcome（对面先证明它握着同一份令牌）再开：
    // 在那之前把扩展的帧放出去，等于往一个还没验明正身的对端送料。
    if (LEGACY_TOKEN_HELLO_OK) {
      if (!snonce) {
        markHandshakeReady();
      } else {
        outboundReady = true;
        flushOutbound();
      }
    }
  };
  // 「丢弃未验明正身的帧」只记一次：抢占者可以一直灌，每帧记一行就是把日志交给它写
  let dropWarned = false;

  /** 管道上必须拿到反向证明才算握完；unix socket 上「hello 发出去了」就算（对面可能是旧版主） */
  const shook = () => greeted && (verified || LEGACY_TOKEN_HELLO_OK);
  const hsTimer = setTimeout(() => {
    if (shook()) return;
    drop(
      ENDPOINT_IS_PIPE
        ? "握手超时：对面没出题、也没证明它握着同一份令牌（令牌没有发出去）"
        : "握手超时"
    );
  }, HANDSHAKE_TIMEOUT_MS);
  hsTimer.unref?.();

  s.on("connect", () => {
    if (initialPipeTimer) {
      clearTimeout(initialPipeTimer);
      initialPipeTimer = null;
    }
    sock = s;
    sockBuf = "";
    outboundReady = false; // 新连接，第一行还得是我们自己的 hello
    if (lastDropWhy === null) log("已连上 agent:", SOCK);
    // 不再一连上就发令牌，也不再连上即报 agent-link:true；等主出题并握手完成后才通知。
    // 只有 unix socket 上才允许等不到就退回老握手
    if (LEGACY_TOKEN_HELLO_OK) {
      legacyTimer = setTimeout(() => {
        legacyTimer = null;
        greet(null);
      }, LEGACY_HELLO_WAIT_MS);
      legacyTimer.unref?.();
    }
    // 让 agent 知道浏览器这头已经就绪
    toChrome({ type: "ping" });
  });

  s.on("data", (chunk) => {
    sockBuf += chunk;
    let idx;
    while ((idx = sockBuf.indexOf("\n")) >= 0) {
      const line = sockBuf.slice(0, idx).trim();
      sockBuf = sockBuf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch (e) {
        log("agent 发来的行解析失败:", e.message);
        continue;
      }
      if (!msg || typeof msg !== "object") continue;
      // ---- 握手：这两帧只属于 host 与主之间，绝不往扩展转发
      if (msg.type === "challenge") {
        if (legacyTimer) {
          clearTimeout(legacyTimer);
          legacyTimer = null;
        }
        if (typeof msg.nonce === "string" && msg.nonce) greet(msg.nonce);
        continue;
      }
      if (msg.type === "welcome") {
        // 老握手没有反向证明这回事，别把旧版本的主误判成抢占者
        if (!provedWith) continue;
        verified =
          typeof msg.proof === "string" &&
          timingSafeEqualStr(msg.proof, handshakeProof(authToken(), "server", provedWith, cnonce));
        if (!verified) {
          impostor = true;
          drop("对面拿不出反向证明：占着这个端点的不是主（令牌没有发出去）");
          continue;
        }
        // 双向都验完了，出站闸才开并开启 1.5s 稳定窗口（满 1.5s 才复位退避与折叠计数）
        markHandshakeReady();
        continue;
      }
      // 主用于探测同 profileId 碰撞时的存活性探针：只要扩展 stdin 管道仍活着即立刻应答。
      if (msg.type === "host-ping") {
        if (!stdinEnded && sock === s && (!ENDPOINT_IS_PIPE || verified)) {
          toAgent({ type: "host-pong", id: msg.id });
        }
        continue;
      }
      // 冲突通知：扩展侧即将轮换 profileId 并重发新 hello，清掉旧 profile-state 避免重放陈账
      if (msg.type === "profile-id-conflict") {
        lastProfileState = null;
      }
      // agent 侧不认我们的令牌。**只有老握手才可能走到这里**（新握手不发令牌，
      // 见上面 authWarned 的注释）——对面是旧版本的主。
      // 往扩展转发没有意义（它不认识这个帧），
      // 但日志里必须留下原因——否则表现只是「连上又断、无限重连」，查不出所以然。
      // 只记一次：重连是 1s 一轮，每轮记一行会把日志刷爆。
      if (msg.type === "error" && msg.code === "unauthorized") {
        if (!authWarned) {
          authWarned = true;
          log("agent 拒绝了我们的令牌:", msg.message || "unauthorized");
        }
        continue;
      }
      // 管道上：没验明正身之前，对面发什么都不转给扩展。
      // 这一道和「不发令牌」同等重要——抢占者就算拿不到令牌，只要 host 肯照转，
      // 它照样能借 toChrome() 把任意帧投给扩展，等于直接开车。
      if (ENDPOINT_IS_PIPE && !verified) {
        if (!dropWarned) {
          dropWarned = true;
          log("丢弃未验明正身的对端发来的帧（之后同类不再记）:", msg.type || "无 type");
        }
        continue;
      }
      toChrome(msg);
    }
    // 剩下的是半行。半行没有上限就是无界内存增长（实测 210MB 无换行 → 1.63GB）
    if (sockBuf.length > SOCK_LINE_MAX) {
      sockBuf = "";
      drop(`agent 侧单行超过 ${SOCK_LINE_MAX} 字节还没有换行，丢弃并重连`);
    }
  });

  const drop = (why) => {
    // 'error' 和 'close' 会各来一次同一件事。以前没有这个闸，所以每次失败记两行——
    // 空转期日志 2 行/秒就是这么来的
    if (dropped) return;
    dropped = true;
    clearTimeout(hsTimer);
    if (stabilityTimer) {
      clearTimeout(stabilityTimer);
      stabilityTimer = null;
    }
    if (legacyTimer) {
      clearTimeout(legacyTimer);
      legacyTimer = null;
    }
    if (initialPipeTimer) {
      clearTimeout(initialPipeTimer);
      initialPipeTimer = null;
    }
    if (sock === s) sock = null;
    outboundReady = false; // 这条连接没走完握手，扣下的帧等下一条连接再发
    s.destroy();
    noteDrop(why);
    notifyAgentLink(false);
    // 对面证明不了自己是主：重连一万次也还是撞上同一个抢占者，每 1-3s 撞一次等于
    // 无限空转。和 server.mjs 的 becomePeer 同一个决定：就地停住、把话说明白。
    // 恢复路径是扩展重连（Chrome 会重新拉起 host）或用户重启会话。
    if (impostor) {
      // 就地**退出**，不是停在这里空转。
      //
      // 原来是 `return`：不重连、也不退出，于是 host 进程还活着、扩展那边
      // `connect()` 见 port 非空就不再重拨，整条桥接死在这里而没有任何人会去救它
      // ——唯一的出路是用户自己去弹窗点「重连」，而弹窗上偏偏显示着「已连接」。
      // 退出让 Chrome 看到 native host 没了，扩展的 scheduleDial 会重新拉起一个新
      // 进程从头握手（同 132 行那条「流错位就退出」的处理）。抢占者还在的话新进程
      // 会再撞一次、再退一次，而退避是扩展那侧管的，不会烧 CPU。
      log(
        `桥接端点被一个拿不出令牌的进程占着，退出让 Chrome 重新拉起（令牌没有发出去）。` +
          `请检查是否有别的进程抢先建了这个管道名，或对面是旧版本；确认干净后重启浏览器扩展或所有会话。`
      );
      process.exit(1);
    }
    scheduleReconnect();
  };
  s.on("error", (e) => drop(e.message));
  s.on("close", () => drop("closed"));
}

/**
 * 重连退避：1s 起步、翻倍、上限 RECONNECT_MAX_MS，连上就归零。
 * 上限为什么压得这么低，见 RECONNECT_MAX_MS 的注释。
 */
let reconnectDelay = RECONNECT_MS;
function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectSocket();
  }, reconnectDelay);
  reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_MS);
}

// ------------------------------------------------------------------- 转发

function onFromExtension(msg) {
  if (msg.type === "pong") return; // 保活回执，不用往上传
  // 存一份，之后每个新连上来的 agent 都补发（见 lastExtHello / lastProfileState）
  if (msg.type === "hello" && msg.role === "extension") {
    if (msg.provisional === true && !msg.profileId) {
      if (!lastExtHello) lastExtHello = msg;
    } else {
      if (lastExtHello?.profileId && msg.profileId && lastExtHello.profileId !== msg.profileId) {
        lastProfileState = null;
      }
      lastExtHello = msg;
      // 若握手队列里正扣着一帧冷启动 provisional hello，就地替换成完整 hello
      const pIdx = outboundQueue.findIndex((m) => m && m.type === "hello" && m.role === "extension" && m.provisional === true && !m.profileId);
      if (pIdx >= 0) {
        outboundQueue[pIdx] = msg;
        return;
      }
    }
  }
  if (msg.type === "profile-state") {
    lastProfileState = msg;
    if (sock && !sock.destroyed && !outboundReady) {
      const psIdx = outboundQueue.findIndex((m) => m && m.type === "profile-state");
      if (psIdx >= 0) {
        outboundQueue[psIdx] = msg;
        return;
      }
    }
  }
  // 配置读写在 host 本地办，不过桥：这是「弹窗 ↔ 磁盘」的事，跟 agent 在不在无关。
  // server 那边靠 fs.watch 感知落盘（见 mcp/config.mjs），不需要谁去通知它。
  if (msg.type === "config-get") {
    const r = cfgMod.loadSync();
    toChrome({ type: "config-result", id: msg.id, ok: r.value !== null, value: r.value, source: r.source, problems: r.problems });
    return;
  }
  if (msg.type === "config-set") {
    try {
      // 读-改-写，只动弹窗递来的那几个键，文件里其他设置一个不碰。
      // 原文件损坏（value 为 null）时以默认值为底重建——弹窗改配置是用户的显式动作，
      // 「保住坏文件」在这里没有意义，但要在回执里说明白
      const patch = msg.patch && typeof msg.patch === "object" && !Array.isArray(msg.patch) ? msg.patch : null;
      if (!patch) {
        toChrome({ type: "config-result", id: msg.id, ok: false, error: "无效设置：patch 得是对象" });
        return;
      }
      const cur = cfgMod.loadSync();
      const base = cur.value ?? cfgMod.defaults();
      const next = JSON.parse(JSON.stringify(base));
      for (const k of Object.keys(patch)) {
        if (k === "tools") {
          if (patch.tools === null || typeof patch.tools !== "object" || Array.isArray(patch.tools)) {
            next.tools = patch.tools;
          } else {
            next.tools = { ...next.tools, ...patch.tools };
          }
        } else if (k === "chromeProfiles") {
          const cp = patch.chromeProfiles;
          if (cp === null || typeof cp !== "object" || Array.isArray(cp)) {
            next.chromeProfiles = cp;
          } else {
            const curCp = next.chromeProfiles && typeof next.chromeProfiles === "object" ? next.chromeProfiles : cfgMod.defaults().chromeProfiles;
            const mergedCp = {
              ...curCp,
              profiles: { ...(curCp.profiles && typeof curCp.profiles === "object" ? curCp.profiles : {}) },
            };
            for (const ck of Object.keys(cp)) {
              if (ck === "profiles") {
                const pMap = cp.profiles;
                if (pMap === null || typeof pMap !== "object" || Array.isArray(pMap)) {
                  mergedCp.profiles = pMap;
                } else {
                  for (const [pid, pval] of Object.entries(pMap)) {
                    if (pval === null) {
                      delete mergedCp.profiles[pid];
                    } else if (pval && typeof pval === "object" && !Array.isArray(pval)) {
                      mergedCp.profiles[pid] = { ...(mergedCp.profiles[pid] || {}), ...pval };
                    } else {
                      mergedCp.profiles[pid] = pval;
                    }
                  }
                }
              } else {
                mergedCp[ck] = cp[ck];
              }
            }
            next.chromeProfiles = mergedCp;
          }
        } else {
          next[k] = patch[k];
        }
      }
      // 合并后统一过 normalize 校验。不能靠 saveSync 兜底：对非法值与未知键必须明确拒收
      const probe = cfgMod.normalize(next);
      if (probe.value === null || probe.problems.length) {
        toChrome({ type: "config-result", id: msg.id, ok: false, error: `无效设置：${probe.problems.join("；")}` });
        return;
      }
      const clean = cfgMod.saveSync(probe.value);
      toChrome({ type: "config-result", id: msg.id, ok: true, value: clean, rebuilt: cur.source === "error" });
    } catch (e) {
      toChrome({ type: "config-result", id: msg.id, ok: false, error: String(e?.message || e) });
    }
    return;
  }
  // 握手没走完：扣下按原顺序补发（见 outboundReady 的注释）。连接压根不在时
  // 维持原行为：当场丢弃——离线攒一笔陈年旧账，重连后一股脑放出去反而害人
  if (sock && !sock.destroyed && !outboundReady) {
    if (outboundQueue.length >= OUTBOUND_QUEUE_MAX) {
      const stale = outboundQueue.shift();
      log(
        `握手未完成，出站积压超过 ${OUTBOUND_QUEUE_MAX} 条，丢弃最早的一帧:`,
        stale.type || "无 type"
      );
    }
    outboundQueue.push(msg);
    return;
  }
  if (!toAgent(msg)) {
    // agent 不在线：命令结果没人要，丢掉即可
    log("丢弃（agent 未连接）:", msg.type, msg.id || "");
  }
}

// 入站消息会重置 SW 的 30s 空闲计时器 —— 这是让连接活下去的关键
setInterval(() => toChrome({ type: "ping" }), PING_MS).unref?.();

log(`host 启动 pid=${process.pid} sock=${SOCK}`);
connectSocket();
