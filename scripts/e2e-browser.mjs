#!/usr/bin/env node
// 真浏览器端到端测试。
//
// 和 test-sw.mjs（mock）的区别：这里跑的是真的 Chrome、真的扩展、真的 CDP、真的网络。
// mock 测试通过而真实环境失败的那些坑——TCC、node 路径、SW 回收、启动竞态、
// CDP 缓冲淘汰——只有这一层能抓到。
//
// 自带本地测试站，不依赖外网，结果确定。
//
//   npm run e2e:browser
//
// 前置：Chrome 在跑、扩展已启用、桥接正常（node scripts/install.mjs --check）

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { diffNote } from "./png-diff.mjs";
// 收尾兜底要在 exit 处理器里同步调用，所以必须是静态 import（动态 import 在那儿跑不完）
import { sweepOrphans, pidAlive } from "../mcp/cdp/browser-launch.mjs";
// 档位那一节要真的改配置真源（server 只认文件，见 mcp/config.mjs），路径口径跟着 socket 走
import { CONFIG_FILE as AIC_CONFIG_FILE } from "../mcp/config.mjs";
import { pickStraySessions } from "./e2e-sweep.mjs";
import { provenanceReport } from "./launcher-provenance.mjs";
import { defaultMcpLauncher, spawnMcpLauncher } from "./launcher-spawn.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CUSTOM_LAUNCHER = !!(process.env.STAGEFINCH_E2E_LAUNCHER || process.env.AGENT_IN_CHROME_E2E_LAUNCHER);
const LAUNCHER = process.env.STAGEFINCH_E2E_LAUNCHER || process.env.AGENT_IN_CHROME_E2E_LAUNCHER || defaultMcpLauncher();

// 第一件事：说清这一轮跑的是哪一份 server，并挡住「改了 mcp/ 却没装、于是白跑」。
// 放在最前面（起浏览器、起测试站之前）：不一致时什么都还没脏，退出干净。
{
  const prov = provenanceReport({
    launcher: LAUNCHER,
    custom: CUSTOM_LAUNCHER,
    workspaceMcpDir: path.join(ROOT, "mcp"),
    runtimeDir: path.join(os.homedir(), ".stagefinch", "runtime"),
  });
  console.log(prov.line);
  if (prov.fatal) {
    console.error(`\n\x1b[31m${prov.fatal}\x1b[0m\n`);
    process.exit(2);
  }
}

let pass = 0, fail = 0;
const failures = [];
const check = (name, cond, extra = "") => {
  if (cond) {
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
    pass++;
  } else {
    console.log(`  \x1b[31m✗\x1b[0m ${name}${extra ? ` — ${String(extra).slice(0, 220)}` : ""}`);
    failures.push(name);
    fail++;
  }
};
/**
 * 只跑到某一节为止：`STAGEFINCH_E2E_UNTIL=10i npm run e2e:browser`。
 *
 * 调查一节的偶发红时要反复跑它，而整轮要好几分钟。前缀匹配节标题（"10i"、"13k"），
 * 跑完那一节就收工——照常打汇总、退出码照常按红绿。
 * **不是跳过**：没跑到的节一项都不计入通过数，汇总行会写清是提前收工的。
 *
 * 收尾只收**还活着的**那几个客户端的标签页。已经 `kill()` 掉的那些（它们的页本来就是
 * 留给第 14 节一起清的）会留在浏览器里，交给 `npm run e2e:sweep`（按 owner pid 认领，
 * 主人已退出才收）。一个调试开关不值得把 `close_all scope:"all"` 搬过来——那一下会连
 * **别的 agent 会话**正在用的页一起关掉。
 */
const UNTIL = process.env.STAGEFINCH_E2E_UNTIL || process.env.AGENT_IN_CHROME_E2E_UNTIL || "";
let untilHit = false;
class StopEarly extends Error {
  constructor() {
    super("STAGEFINCH_E2E_UNTIL：目标节已跑完，提前收工");
  }
}
const section = (s) => {
  if (UNTIL) {
    if (untilHit) throw new StopEarly();
    if (s.startsWith(UNTIL)) untilHit = true;
  }
  console.log(`\n\x1b[1m${s}\x1b[0m`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 同步等待。收尾兜底跑在 process.on("exit") 里，那儿 await 是跑不完的 */
const sleepSync = (ms) => {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {}
  }
};

/**
 * 删临时目录：重试几次，最后仍失败只记一条警告，绝不让整轮红。
 *
 * 病灶：刚被 SIGKILL 打死的 Chrome 走不到任何 exit 处理器，它的 GPU / 渲染 /
 * crashpad 子进程还活着，仍在往 profile 目录里写文件。rmSync 递归删到一半，
 * 刚清空的子目录又被写回一个文件，于是抛 ENOTEMPTY——整轮 exit=1，后面的节
 * 被一起吞掉（3 轮偶发 1 次）。删之前先等进程树退净（waitProfileQuiet），
 * 删本身再退避重试封顶 2 秒；**临时目录残留在 /tmp 里不是测试失败**，
 * 所以到头还删不掉就只打印一行提示，不计 fail、不改退出码。
 */
function removeDirRetry(dir, { tries = 25, waitMs = 80 } = {}) {
  for (let i = 0; i < tries; i++) {
    try {
      // maxRetries 是 node 自己对 ENOTEMPTY/EBUSY/EPERM 的退避，和外层这圈叠着用
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      return true;
    } catch (e) {
      if (i === tries - 1) {
        console.log(`  \x1b[33m注\x1b[0m 临时目录没删干净（${e.code || e.message}），残留在 ${dir}——不算测试失败`);
        return false;
      }
      sleepSync(waitMs);
    }
  }
  return false;
}

/**
 * 等某份 profile 上的 Chrome 进程树退净。
 *
 * 只等主进程 pid 消失是不够的：Chrome 的 GPU / 渲染 / crashpad_handler 子进程
 * 是被 init 收养后各自退出的，主进程没了它们还能再写几百毫秒。crashpad 的命令行
 * 里没有 --user-data-dir，只有 --database=<profile>/Crashpad，所以这里按
 * profile 路径整串匹配，把子进程一并数进来。
 */
async function waitProfileQuiet(profile, timeoutMs = 8000) {
  const t0 = Date.now();
  for (;;) {
    let busy = 0;
    try {
      const r = spawnSync("/bin/sh", ["-c", `ps -ax -o pid=,command= | grep -F -- ${JSON.stringify(profile)} | grep -v grep | wc -l`], {
        encoding: "utf8",
      });
      busy = Number(String(r.stdout).trim()) || 0;
    } catch {
      return true; // 数不出来就别在这儿卡着，后面的重试删兜得住
    }
    if (!busy) return true;
    if (Date.now() - t0 > timeoutMs) return false;
    await sleep(100);
  }
}

// ------------------------------------------------------------- 本地测试站

const fixture = spawn(process.execPath, [path.join(ROOT, "scripts", "fixture-server.mjs")], {
  stdio: ["ignore", "pipe", "pipe"],
});
const BASE = await new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error("测试站 5s 未就绪")), 5000);
  fixture.stdout.setEncoding("utf8");
  fixture.stdout.on("data", (c) => {
    const m = /FIXTURE_READY (\S+)/.exec(c);
    if (m) { clearTimeout(t); resolve(m[1]); }
  });
});
// 测试站的 stderr 必须有人读（理由见 client() 里那段），而且要留住尾巴：
// 测试站**中途死掉**是真发生过的事故形态，而它的遗言只在 stderr 里。
// 尾巴按 8000 字截断：读它是为了在跑挂时有据可查，不是为了在内存里攒一份全量日志。
//
// 曾经的误判记在这儿，免得再走一遍：当时以为是「没人读 stderr → 管道满 64KB →
// 测试站卡死在 write 上 → accept 队列满 → ERR_CONNECTION_REFUSED」。两头都不成立：
// 测试站整轮往 stderr/stdout 一共只写百来字节（实测 335 + 72），管道永远填不满；
// 而 macOS 上把一个 listen 中的进程冻住（SIGSTOP，等价于卡在 write 上），实测
// 前 128 条连接照常进 accept 队列、之后的**超时**（SYN 被丢），一条 refused 都没有。
// `ERR_CONNECTION_REFUSED` 只有一个意思：那个端口上**没人在听了**——进程死了。
let fixtureErrTail = "";
fixture.stderr.setEncoding("utf8");
fixture.stderr.on("data", (c) => { fixtureErrTail = (fixtureErrTail + c).slice(-8000); });
// 测试站死了要当场喊出来。不喊的话，症状是「此后每一项都 ERR_CONNECTION_REFUSED」，
// 而第一条红出现在死后的第一次导航——可能隔着几十项、几分钟，指向完全无关的代码。
let fixtureDied = null;
let fixtureStopping = false; // 收尾时我们自己关它，那一次 exit 不是事故
fixture.on("exit", (code, sig) => {
  if (fixtureStopping) return; // 收尾时我们自己关的
  fixtureDied = { code, sig, at: new Date().toISOString() };
  console.error(
    `\n\x1b[31m测试站（fixture-server）中途退出了：code=${code} signal=${sig}\x1b[0m\n` +
      `\x1b[31m此后所有导航都会是 ERR_CONNECTION_REFUSED——红的不是被测代码，是这个。\x1b[0m` +
      (fixtureErrTail.trim() ? `\n\x1b[90m${fixtureErrTail.trim()}\x1b[0m` : "")
  );
});
const cleanupFixture = () => { fixtureStopping = true; try { fixture.kill(); } catch {} };
process.on("exit", cleanupFixture);

/**
 * 收尾必须**无条件**收掉本次跑起来的浏览器，任何退出路径都要走到。
 *
 * 2026-07-31 的事故：一次跑完留下一个 `--headless` 的浏览器（用的是用户那个
 * Chrome.app），30 小时后表现成「用户的 Chrome 打不开」——macOS 只认 app bundle，
 * 点 Dock 图标只会激活这个没有窗口的进程。CLI 模式下 MCP server 是我们 spawn 的，
 * kill 它走的是 SIGTERM，但它要是没来得及收、或者这个脚本自己中途 process.exit 了，
 * 浏览器就没人管了。所以这里直接调 sweepOrphans 兜底：它只收「主人已死」的，
 * 用户自己的 Chrome 一根汗毛都不碰。
 */
process.on("exit", () => {
  try {
    sweepOrphans();
  } catch {}
});

// ------------------------------------------------------------- MCP 客户端

// trace 落盘指到临时目录：既不冲掉用户 ~/.agent-in-chrome/traces 里的真实记录，
// 又让测试能直接读文件验证「凭据没明文落盘」
const TRACE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "aic-e2e-trace-"));
// 截图也落到临时目录，别往用户的 ~/.agent-in-chrome/screenshots 里塞几十张测试图
const SHOT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "aic-e2e-shot-"));
process.on("exit", () => { try { removeDirRetry(SHOT_DIR); } catch {} });
process.on("exit", () => {
  try {
    removeDirRetry(TRACE_DIR);
  } catch {}
});

/**
 * 「别的扩展在这一页里，Chrome 整页拒绝挂调试器」那堵墙的判据。
 *
 * 桌面模式跑在用户真实 profile 上，而这台机器上装了十几个会往页面里塞节点的扩展
 * （密码管理器、翻译、剪藏……）。夹具里带**凭据类字段**的那两页（`/forms` 的密码框、
 * `/adopt` 的卡号 / CVV / 密码）一被聚焦，密码管理器就弹自动填充浮层，那一瞬
 * `chrome.debugger.attach` 被 Chrome 拒掉，落在窗口里的那一次调用当场失败。
 * 2026-09-07 实测撞到四种形态：直接报「挂不上调试器」、
 * `Runtime.callFunctionOn: Could not find object with given id`、
 * `find` 回 `searchHits:1, matched:0`、以及「不可操作（offscreen）」。
 *
 * 这不是被测能力的问题（同一套断言在 CLI 隔离模式下 684 项全绿、一次都不撞），
 * 工具那侧也已经把话说全了（报错点名浮层、给出重试与重新加载两条出路）。
 * 这里就照那条出路做：**只对这一条唯一的墙报错重试**，等浮层自己收回去再来一次。
 * 重试次数和每一条原文都会在收尾打出来——**绝不静默**，真的每次都撞墙就红在原处。
 * 重试里**不重新加载页面**：那会冲掉这一节已经建起来的页面状态，属于调用方自己的决定
 * （第 10i 节有一层整节重跑就是干这个的）。
 */
const FOREIGN_EXT_WALL = /挂不上调试器|chrome-extension:\/\/ URL of different extension/;
let wallHitsTotal = 0;
const wallLogTotal = [];
const wallSummary = () => {
  if (!wallHitsTotal) return;
  console.log(
    `\n\x1b[33m注\x1b[0m 整轮里有 ${wallHitsTotal} 次撞上「别的扩展让 Chrome 整页拒绝挂调试器」那堵墙（判据见 FOREIGN_EXT_WALL）：\n  ` +
      wallLogTotal.join("\n  ")
  );
};

/**
 * 起过的客户端都登记在这儿，异常退出时 bail() 照着它收场。
 * 不让 bail() 直接引用 const A / const B：崩在「A 还没建出来」那一刻时，
 * 碰它们就是暂时性死区错误——收拾现场的代码自己先炸了，是最糟的失败方式。
 */
const LIVE_CLIENTS = [];

/**
 * name 是这个客户端的用途名（"e2e-cursor"），真正的会话 id 由它加本次跑的唯一后缀拼成。
 * 后缀在这里拼、不在 20 多个调用点各拼一遍：调用点只管起名字，漏一处就等于漏一处的毒
 * （见上面 RUN_ID 那段的病灶说明）。
 *
 * adoptId 只给 sweepDeadRuns 用：它要冒充的是**上一轮**的会话，那个 id 已经记在登记表里，
 * 必须原样使用。走正常路径拼后缀的话拼出来的是本轮的 id，冒充就成了开一个空会话——
 * 一个都收不到，却还以为收干净了，于是把登记也销了：残留从此没人认领。
 */
function client(name, adoptId = null) {
  const sessionId = adoptId || `${name}-${RUN_ID}`;
  if (!adoptId) noteSession(sessionId); // 冒充来的不算本轮的会话，别记进自己的登记
  const p = spawnMcpLauncher(LAUNCHER, {
    stdio: ["pipe", "pipe", "pipe"],
    // STAGEFINCH_DEV=1：第 13 节要调 browser_reload_extension，而它是开发者工具，
    // 默认不进 tools/list（见 mcp/server.mjs 的 DEV_TOOLS）。这里我们就是在开发扩展本身
    env: { ...process.env, STAGEFINCH_SESSION_ID: sessionId, STAGEFINCH_TRACE_DIR: TRACE_DIR, STAGEFINCH_SHOT_DIR: SHOT_DIR, STAGEFINCH_DEV: "1" },
  });
  let buf = ""; const w = new Map(); let n = 0;
  // **stderr 必须有人读**，两个理由，都是踩出来的：
  //  ① 没人读的管道满了（64KB）就把写它的进程**卡死在 write 上**——server 还活着、
  //     却再也不回一个字，调用侧只看得到一句语焉不详的超时。CLI 模式的 server 往
  //     stderr 写的是 browser-launch 的 log()，一轮下来是稳定的一串。
  //  ② 「进程活着但已经废了」这类故障只在 stderr 里露面（最外层兜底接住的未捕获
  //     异常就写在那儿）。崩了要查，得有这一段。
  // 只留最后 8KB：出事时要看的永远是最后那几行。
  let errTail = "";
  p.stderr.setEncoding("utf8");
  p.stderr.on("data", (c) => { errTail = (errTail + c).slice(-8000); });
  p.stdout.setEncoding("utf8");
  p.stdout.on("data", (c) => {
    buf += c; let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!l) continue;
      try { const m = JSON.parse(l); const f = w.get(m.id); if (f) { w.delete(m.id); f(m); } } catch {}
    }
  });
  let alive = true;
  const rpc = (method, params) => new Promise((res, rej) => {
    const id = ++n; const t = setTimeout(() => rej(new Error(method + " 超时")), 90000);
    w.set(id, (m) => { clearTimeout(t); res(m); });
    p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  const self = {
    proc: p,
    sessionId,
    /** 这个 server 最近往 stderr 写的东西（崩了之后 bail 会把它印出来） */
    get errTail() { return errTail; },
    async init() {
      await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e-browser", version: "0" } });
      p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    },
    /** 成功时返回解析后的数据；失败时抛，错误信息就是工具报的原文 */
    async call(tool, args = {}) {
      for (let i = 0; ; i++) {
        try {
          return await this.callOnce(tool, args);
        } catch (e) {
          const msg = String(e?.message || e);
          if (i >= 2 || !FOREIGN_EXT_WALL.test(msg)) throw e;
          wallHitsTotal++;
          wallLogTotal.push(`${sessionId} ${tool}: ${msg.slice(0, 90)}`);
          await sleep(2000 + i * 1500); // 等浮层自己收回去（实测 blur 之后约 1.6s）
        }
      }
    },
    /** 真正发一次调用。重试那一层在 call 里 */
    async callOnce(tool, args = {}) {
      const r = await rpc("tools/call", { name: tool, arguments: args });
      // **JSON-RPC 层的 error 也是失败**（2026-09-06）：被用户关掉的工具、未知工具走的是
      // 这条路（replyError），它没有 result，于是老代码 text 取成 ""、isError 是 undefined，
      // `call` 一声不响地返回空串，`expectFail` 跟着返回 null——「被关掉的工具必须报错」
      // 这类断言在这个文件里全是恒假的。协议层报错就抛，和工具层报错一视同仁。
      if (r.error) throw new Error(r.error.message || JSON.stringify(r.error));
      const text = r.result?.content?.[0]?.text ?? "";
      if (r.result?.isError) throw new Error(text);
      if (r.result?.content?.[0]?.type === "image") return { image: r.result.content[0].data };
      try { return JSON.parse(text); } catch { return text; }
    },
    /** 期望失败的场景用这个 */
    async expectFail(tool, args = {}) {
      try { await this.call(tool, args); return null; } catch (e) { return String(e.message); }
    },
    kill() {
      alive = false;
      try { p.kill(); } catch {}
    },
    get alive() { return alive; },
  };
  LIVE_CLIENTS.push(self);
  return self;
}

// ------------------------------------------------- 崩了也不留脏：跑次登记与回收
//
// 病灶：会话 id 原本写死成 "e2e-A" / "e2e-B"，而标签页是按会话归属的。一轮跑到中途
// 崩掉（断言炸、超时、Ctrl-C）就留下一堆归 e2e-A 管的标签页；下一轮又叫 e2e-A，
// 一开局就撞上「本会话现在有 2 个标签页，没说要操作哪一个」——直接崩。于是崩一次就
// 再也跑不起来，而且每崩一次垃圾还多一层，滚雪球。
//
// 这不是"清一下标签页"能了结的，得让它结构上不可能发生。三层，各管一段：
//
//   1. 隔离 —— 会话 id 带本次跑的唯一后缀。上一轮的残留归一个**已经死掉的**会话 id，
//      这一轮压根看不见它。这一层单独就根治了"上一轮毒到这一轮"。
//   2. 自清 —— 正常跑完由第 14 节收尾；异常退出（抛错、未处理拒绝、Ctrl-C、SIGTERM）
//      走 bail() 关掉自己开的页再退。
//   3. 回收 —— 开跑前扫登记表，把**主人进程已死**的历次跑残留一并收掉。SIGKILL /
//      断电这种连 2 都来不及的情况，由它兜底。
//
// 为什么按 owner pid 判生死、而不是 close_all scope:"all"：后者会连并发跑着的**别的
// agent 会话**的标签页一起关掉——用户正用着的页面就这么没了。按 pid 只收主人已死的，
// 和本文件开头 sweepOrphans 回收孤儿浏览器是同一套范式（见 mcp/cdp/browser-launch.mjs）。
// 也正因为按 pid，两个 e2e 并发跑互不干扰：对方活着就不动它的东西。

const RUN_ID = `${process.pid}-${Date.now().toString(36)}`;
// 登记表放数据目录，和令牌/trace 同一个口径（跟着 socket 走，改了 SOCK 的测试
// 不会去污染用户真实的那份）
const RUN_REGISTRY = path.join(
  (process.env.STAGEFINCH_SOCK || process.env.AGENT_IN_CHROME_SOCK)
    ? path.dirname(path.resolve(process.env.STAGEFINCH_SOCK || process.env.AGENT_IN_CHROME_SOCK))
    : path.join(os.homedir(), ".stagefinch"),
  "e2e-runs.json"
);

function readRegistry() {
  try {
    const v = JSON.parse(fs.readFileSync(RUN_REGISTRY, "utf8"));
    return Array.isArray(v) ? v : [];
  } catch {
    return []; // 不存在 / 坏了都当空表：登记表是便利设施，不该让它挡住测试
  }
}
/** 原子写：两个 e2e 并发改这张表时，读到半截 JSON 会让双方都以为表是空的 */
function writeRegistry(rows) {
  try {
    fs.mkdirSync(path.dirname(RUN_REGISTRY), { recursive: true });
    const tmp = `${RUN_REGISTRY}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(rows, null, 2) + "\n");
    fs.renameSync(tmp, RUN_REGISTRY);
  } catch {}
}

/**
 * 每起一个客户端就把它的会话 id 记进本次跑的登记里。
 *
 * 为什么是**动态累加**而不是在这儿摆一张写死的会话名清单：这个套件有二十几个子客户端，
 * 以后还会加。手维护的清单迟早会漏一个，而漏掉的那个恰恰不会报错——它只是在某次崩溃后
 * 留下一批没人认领的标签页，下次再毒掉那一节。同 install.mjs 里把依赖表改成从源码扫的理由。
 */
function noteSession(sessionId) {
  const rows = readRegistry();
  const mine = rows.find((r) => r.pid === process.pid && r.runId === RUN_ID);
  if (mine) {
    if (mine.sessions.includes(sessionId)) return;
    mine.sessions.push(sessionId);
  } else {
    rows.push({ pid: process.pid, runId: RUN_ID, startedAt: new Date().toISOString(), sessions: [sessionId] });
  }
  writeRegistry(rows);
}
function deregisterRun() {
  writeRegistry(readRegistry().filter((r) => !(r.pid === process.pid && r.runId === RUN_ID)));
}

/**
 * 收掉历次跑的残留：只认**主人进程已经死了**的那些登记。
 *
 * 手法是「冒充」——用那一轮的会话 id 起一个 MCP client，那些标签页对它来说就是自己的，
 * close_all scope:"session" 于是能精准收走，一根汗毛也碰不到别人的页。
 *
 * 为什么按 owner pid 判生死、而不是图省事来一发 close_all scope:"all"：后者会把并发跑着的
 * **别的 agent 会话**的标签页一起关掉——用户正用着的页面就这么没了。按 pid 只收主人已死的，
 * 和本文件开头 sweepOrphans 回收孤儿浏览器是同一套范式（mcp/cdp/browser-launch.mjs）。
 * 也正因为按 pid，两个 e2e 并发跑互不干扰：对方活着就一概不动它的东西。
 *
 * 收不干净（桥接没连上）时把登记留在表里，下一轮再来——宁可多留一轮，
 * 也不能把登记删掉让那批标签页从此没人认领。
 */
async function sweepDeadRuns() {
  const dead = readRegistry().filter((r) => Number.isInteger(r.pid) && !pidAlive(r.pid));
  if (!dead.length) return;
  const swept = [];
  for (const row of dead) {
    let ok = true;
    let closed = 0;
    for (const sid of row.sessions || []) {
      const c = client(null, sid); // 原样冒充那一轮的会话 id
      try {
        await c.init();
        closed += (await c.call("browser_close_all", { scope: "session" }))?.closedCount || 0;
      } catch {
        ok = false; // 多半是桥接没起来，留着下次收
      } finally {
        c.kill();
      }
    }
    if (ok) swept.push(row.runId);
    if (closed) console.log(`  \x1b[90m·\x1b[0m 收掉上一轮（pid ${row.pid}）残留的 ${closed} 个标签页`);
  }
  if (swept.length) writeRegistry(readRegistry().filter((r) => !swept.includes(r.runId)));
}

/**
 * 兜底认领：登记表之外的 e2e 残留，靠 sid 自己判生死收掉。
 *
 * 判据全在 scripts/e2e-sweep.mjs（连同它存在的理由——真机上查到的那七个裸名会话）。
 * 这里只管两件事：把 browser_status 看到的东西喂进去，把挑出来的冒充掉。
 *
 * 和 sweepDeadRuns 一样用「冒充」而不是 close_all scope:"all"：后者会把用户正用着的
 * 页一起关掉。也一样收不干净就不吭声地留着——下一轮还会再来，而残留多留一轮的代价
 * 远小于误关一个用户的页面。
 *
 * 「收不干净」是实际会发生的，不是防御性写法：2026-08-05 那批七个里，`e2e-adopt`
 * 的那一页在 debugger attach 那一层卡死了（read_page 同样 60s 超时），close_all 走的
 * releaseTab → detach 于是永远回不来。这种页只有关掉 Chrome 才会消失。所以这里
 * **逐个会话独立 try**，一个卡住不能连累后面的——那七个里另外六个就是这么收掉的。
 */
async function sweepStraySessions(statusClient) {
  let stray = [];
  try {
    const st = await statusClient.call("browser_status");
    stray = pickStraySessions({
      otherSessions: st?.otherSessions,
      registry: readRegistry(),
      isAlive: pidAlive,
    });
  } catch {
    return; // 拿不到状态就算了，这一层是兜底，不该反过来挡住测试
  }
  for (const s of stray) {
    const c = client(null, s.session); // 原样冒充，close_all scope:"session" 才收得到
    let closed = 0;
    try {
      await c.init();
      closed = (await c.call("browser_close_all", { scope: "session" }))?.closedCount || 0;
    } catch {
      // 多半是桥接抖了。没有登记表可留，下一轮 browser_status 还会再看见它
    } finally {
      c.kill();
    }
    if (closed) console.log(`  \x1b[90m·\x1b[0m 收掉游离会话 ${s.session} 的 ${closed} 个标签页（${s.why}）`);
  }
}

/**
 * 异常退出时尽力收拾自己开的页。
 *
 * 'exit' 事件里做不了这件事（关标签页要过 MCP，是异步的，而 'exit' 只跑同步代码），
 * 所以挂在几个**还能异步收场**的出口上：抛出的异常、未处理的拒绝、Ctrl-C、SIGTERM。
 *
 * 只收此刻还活着的客户端——已经 kill 掉的那些没法再说话了。**故意不注销登记**：
 * 收不全的那部分留在表里，等下一轮的 sweepDeadRuns 按 pid 认领。于是不管崩在哪、
 * 崩得多难看（含 SIGKILL / 断电这种连信号都收不到的），残留最迟在下一轮开跑时被收干净，
 * 而"上一轮的东西毒到这一轮"因为会话 id 带唯一后缀，本来就不可能发生。
 */
let bailing = false;
async function bail(why, err) {
  if (bailing) return; // 收拾的过程中又炸一次，别递归
  bailing = true;
  console.error(`\n\x1b[31m${why}\x1b[0m${err ? `：${err?.stack || err}` : ""}`);
  wallSummary(); // 崩着退出时更要说：那堵墙是这一轮最常见的噪音源
  // 崩了先把各 server 的 stderr 尾巴摆出来：这一层的故障（浏览器被别的进程收了、
  // 桥接自愈了一轮、未捕获异常）只在那儿留痕，而调用侧拿到的永远是一句转述过的报错
  if (fixtureDied) console.error(`\n\x1b[31m注意：测试站早在 ${fixtureDied.at} 就退出了（code=${fixtureDied.code} signal=${fixtureDied.sig}）——上面这条红多半只是它的下游。\x1b[0m`);
  if (fixtureErrTail.trim()) console.error(`\n\x1b[90m—— 测试站的 stderr 末尾 ——\n${fixtureErrTail.trim()}\x1b[0m`);
  for (const c of LIVE_CLIENTS) {
    const tail = (c.errTail || "").trim();
    if (tail) console.error(`\n\x1b[90m—— ${c.sessionId} 的 stderr 末尾 ——\n${tail}\x1b[0m`);
  }
  for (const c of LIVE_CLIENTS) {
    if (!c.alive) continue;
    try {
      await c.call("browser_close_all", { scope: "session" });
    } catch {}
    try {
      c.kill();
    } catch {}
  }
  process.exit(1);
}
/** UNTIL 触发的提前收工：收自己开的页、打汇总、退出码照常按红绿 */
async function finishEarly() {
  if (bailing) return;
  bailing = true;
  console.log(`\n\x1b[33m提前收工\x1b[0m（STAGEFINCH_E2E_UNTIL=${UNTIL}）：只跑到「${UNTIL}」那一节，后面的节没跑。`);
  for (const c of LIVE_CLIENTS) {
    if (!c.alive) continue;
    try { await c.call("browser_close_all", { scope: "session" }); } catch {}
    try { c.kill(); } catch {}
  }
  cleanupFixture();
  deregisterRun();
  wallSummary();
  console.log(`\n${fail === 0 ? "\x1b[32m" : "\x1b[31m"}${pass} 通过, ${fail} 失败\x1b[0m（提前收工，未跑完全部节）`);
  if (fail) console.log("失败项：\n  - " + failures.join("\n  - "));
  console.log("");
  process.exit(fail === 0 ? 0 : 1);
}
const isStopEarly = (e) => e instanceof StopEarly;
process.on("uncaughtException", (e) => (isStopEarly(e) ? finishEarly() : bail("跑挂了，正在收拾自己开的标签页", e)));
process.on("unhandledRejection", (e) => (isStopEarly(e) ? finishEarly() : bail("跑挂了（未处理的 Promise 拒绝），正在收拾自己开的标签页", e)));
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => bail(`收到 ${sig}，正在收拾自己开的标签页`));

const A = client("e2e-A");
await A.init();
await sweepDeadRuns();

// 桥接得先活着，否则后面全是噪音
try {
  const st = await A.call("browser_status");
  if (!st.connected) throw new Error("桥接未连接");
  console.log(`\n扩展 ${st.version} | 测试站 ${BASE}`);
} catch (e) {
  console.error(`\n\x1b[31m前置条件不满足：${e.message}\x1b[0m`);
  console.error("确认 Chrome 在跑、扩展已启用，然后 node scripts/install.mjs --check\n");
  cleanupFixture(); process.exit(2);
}

// 桥接确认活着之后再扫游离残留：它要调 browser_status，桥接没起来时扫也是白扫
await sweepStraySessions(A);

// =============================================================== 场景开始

section("1. 开页 / 标签组 / 读页面");
const tab = await A.call("browser_new_tab", { url: BASE, label: "E2E 测试" });
check("新开标签页并进入标签组", !!tab.tabId && tab.grouped === true && tab.groupId >= 0, JSON.stringify(tab));
check("标签组按任务命名", tab.label === "E2E 测试", tab.label);

// 任务状态：折叠的标签组上，**组的颜色**是 agent 唯一不打扰的表达通道（0.41.0 起
// 不再往组名里塞状态 emoji，组名是纯任务名）。collapsed / 组色 / 组位置没有任何工具
// 读得到（chrome.tabGroups 不在 CDP 里），那几条钉在 test-sw 的桩上；这里验的是
// 状态改得动、而且组名上确实一个标记都没有。组名不断言全称——它按当前 agent 组数
// 分档缩短，而浏览器里开着几个组不由本脚本决定。
const st1 = await A.call("browser_set_task_state", { state: "attention" });
check("set_task_state 改得动状态", st1.state === "attention", JSON.stringify(st1));
check("组名是纯任务名，不带状态标记", !/[🟢🙋⚠️💤⏳]/.test(st1.groupTitle || ""), JSON.stringify(st1.groupTitle));
const stStatus = await A.call("browser_status");
check("status 带上任务状态", stStatus.state === "attention", JSON.stringify(stStatus.state));
const st2 = await A.call("browser_set_task_state", { state: "running" });
check("能改回 running", st2.state === "running" && !/[🟢🙋⚠️💤⏳]/.test(st2.groupTitle || ""), JSON.stringify(st2));
const stBad = await A.call("browser_set_task_state", { state: "瞎写的" }).catch((e) => ({ err: String(e.message || e) }));
check("不认识的状态直接报错", /running \| attention \| failed/.test(stBad.err || ""), JSON.stringify(stBad));

const page = await A.call("browser_read_page");
check("读到页面标题", /测试台/.test(page.title), page.title);
check("读到正文", (page.text || "").includes("所有行为都是确定的"), (page.text || "").slice(0, 60));
const byName = (n) => (page.elements || []).find((e) => (e.name || "").includes(n));
check("识别出按钮元素", !!byName("GET 用户") && !!byName("提交搜索"), JSON.stringify((page.elements || []).slice(0, 3)));
check("识别出输入框", (page.elements || []).some((e) => e.role === "textbox"), JSON.stringify((page.elements || []).filter(e => e.role === "textbox")));

section("2. 抓接口：GET（并验证不抢前台）");
{
  // 这一节是「后台操作」的核心证据：标签页开在后台，点击必须生效，
  // 且整个过程不能把它激活、不能把 Chrome 窗口提到前台。
  const before = await A.call("browser_tabs_list");
  const meBefore = before.tabs.find((t) => t.tabId === tab.tabId);
  check("目标标签页处于后台", meBefore && meBefore.active === false, JSON.stringify(meBefore));

  const waiting = A.call("browser_network_wait", { urlContains: "/api/user", timeoutMs: 15000 });
  await sleep(200);
  const clickRes = await A.call("browser_click", { ref: byName("GET 用户").ref });
  const w = await waiting;
  check("network_wait 抓到 GET", w.requestId && w.status === 200, JSON.stringify(w).slice(0, 150));

  // broughtToFront 这个字段连同「抢前台」那条退路一起删掉了，不再有任何路径能把
  // 标签页提到前台——所以这里只能从外部结果验：标签页必须还在后台
  const after = await A.call("browser_tabs_list");
  const meAfter = after.tabs.find((t) => t.tabId === tab.tabId);
  check("点击之后标签页仍在后台", meAfter && meAfter.active === false, JSON.stringify(meAfter));

  const d = await A.call("browser_request_detail", { requestId: w.requestId });
  check("响应体是真实内容", (d.responseBody || "").includes("user-payload-marker"), (d.responseBody || "").slice(0, 80));
  check("响应体含中文且未乱码", (d.responseBody || "").includes("测试用户"), (d.responseBody || "").slice(0, 80));
  check("拿到 MIME 与体积", /json/.test(d.mimeType || "") && d.sizeBytes > 0, `${d.mimeType} ${d.sizeBytes}`);
}

section("3. 抓接口：POST 请求体 + 凭据打码");
{
  const waiting = A.call("browser_network_wait", { urlContains: "/api/order", method: "POST", timeoutMs: 15000 });
  await sleep(200);
  await A.call("browser_click", { ref: byName("POST 订单").ref });
  const w = await waiting;
  check("抓到 POST", w.requestId && w.status === 200, JSON.stringify(w).slice(0, 150));

  const d = await A.call("browser_request_detail", { requestId: w.requestId });
  check("拿到请求体", (d.requestBody || "").includes('"sku"'), d.requestBody);
  check("拿到响应体", (d.responseBody || "").includes("ord_9527"), (d.responseBody || "").slice(0, 80));
  check("自定义 token 头被打码", /已打码/.test(d.requestHeaders?.["x-test-token"] || ""), d.requestHeaders?.["x-test-token"]);

  const d2 = await A.call("browser_request_detail", { requestId: w.requestId, revealSecrets: true });
  check("revealSecrets 拿到原值", d2.requestHeaders?.["x-test-token"] === "tok_secret_value_12345", d2.requestHeaders?.["x-test-token"]);

  const c = await A.call("browser_as_curl", { requestId: w.requestId });
  check("curl 含 POST 与请求体", /-X POST/.test(c.curl) && /--data-raw/.test(c.curl), c.curl.slice(0, 100));
  check("curl 默认打码", /<REDACTED>/.test(c.curl) && c.redactedHeaders > 0, String(c.redactedHeaders));
}

section("4. 慢接口与失败接口");
{
  const waiting = A.call("browser_network_wait", { urlContains: "/api/slow", timeoutMs: 20000 });
  await sleep(200);
  await A.call("browser_click", { ref: byName("慢接口").ref });
  const w = await waiting;
  check("慢接口耗时被如实记录(>1s)", w.durMs >= 1000, `durMs=${w.durMs}`);
}
{
  const waiting = A.call("browser_network_wait", { urlContains: "/api/boom", timeoutMs: 15000 });
  await sleep(200);
  await A.call("browser_click", { ref: byName("失败接口").ref });
  const w = await waiting;
  check("500 被记为失败状态", String(w.status) === "500", JSON.stringify(w).slice(0, 120));

  const failed = await A.call("browser_network", { onlyFailed: true, limit: 500 });
  check("onlyFailed 能筛出它", failed.requests.some((r) => /boom/.test(r.url)), JSON.stringify(failed.requests.map(r => r.url)));

  const d = await A.call("browser_request_detail", { requestId: w.requestId });
  check("失败响应的 body 也能拿到", (d.responseBody || "").includes("boom-marker"), (d.responseBody || "").slice(0, 80));
}

section("5. type:api 过滤");
{
  // limit 开大：用户装的其他扩展会往每个帧注入 content script，一次页面加载
  // 能刷出几十条 chrome-extension:// 请求。默认 50 条的窗口会把主文档挤出去，
  // 那时测试红了指向的是「没抓到」，而不是真的没抓到——所以这里按数据量取，不是缩小断言。
  const all = await A.call("browser_network", { limit: 500 });
  const api = await A.call("browser_network", { type: "api", limit: 500 });
  check("api 过滤后条数更少", api.matched < all.matched, `api=${api.matched} all=${all.matched}`);
  check("过滤结果全是接口类", api.requests.every((r) => ["XHR", "Fetch"].includes(r.type)), JSON.stringify(api.requests.map(r => r.type)));
  // new_tab 是「先 attach 再导航」，所以首个 Document 请求必须被抓到。
  // 直接 tabs.create({url}) 的话页面早加载完了，加载期的一切都漏掉——
  // 而排查加载问题恰恰最需要那一段。
  check(
    "页面加载本身被抓到（Document 请求）",
    all.requests.some((r) => r.type === "Document"),
    JSON.stringify(all.requests.map((r) => r.type))
  );
  // 页面里现在有三个 iframe，它们各自也是 Document 请求。这里要的是**主文档**
  const doc = all.requests.find((r) => r.type === "Document" && r.url === BASE + "/");
  if (doc) {
    const dd = await A.call("browser_request_detail", { requestId: doc.requestId });
    check("能读到页面 HTML 本身", (dd.responseBody || "").includes("<title>"), (dd.responseBody || "").slice(0, 60));
  } else {
    check("能读到页面 HTML 本身", false, "没有 Document 请求可查");
  }
}

section("5b. 加载期的接口也被记录");
{
  // 用独立会话，免得替换掉 A 当前的目标标签页——一个会话同时只有一个目标，
  // 这里 new_tab 再 close_tab 会把 A 的上下文清掉，后面的场景就全废了
  const P = client("e2e-probe");
  await P.init();
  // 关键回归：先 attach 再导航，所以导航过程中触发的请求不会漏
  const t = await P.call("browser_new_tab", { url: BASE, label: "E2E 加载期" });
  const net = await P.call("browser_network", { limit: 500 });
  check("新标签页从加载起就在记录", net.totalCaptured > 0, `totalCaptured=${net.totalCaptured}`);
  check("首个请求就是文档本身", net.requests.some((r) => r.type === "Document" && r.url.startsWith(BASE)), JSON.stringify(net.requests.slice(0, 3)));
  await P.call("browser_close_tab", { tabId: t.tabId });
  P.kill();

  // 顺带确认：探针会话的折腾没影响 A
  const stA = await A.call("browser_status");
  check("独立会话的操作不影响 A 的目标", stA.target?.tabId === tab.tabId, JSON.stringify(stA.target));
}

section("6. WebSocket 收发消息");
{
  await A.call("browser_click", { ref: byName("连接").ref });
  await sleep(800);
  const list = await A.call("browser_websocket");
  check("捕获到 WS 连接", list.count >= 1 && /\/ws$/.test(list.connections[0]?.url || ""), JSON.stringify(list).slice(0, 160));
  const wsId = list.connections[0]?.id;

  const recv = await A.call("browser_websocket", { id: wsId });
  check("收到服务端主动推送", recv.frames.some((f) => f.dir === "received" && f.data.includes("ws-push-marker")), JSON.stringify(recv.frames).slice(0, 200));

  await A.call("browser_click", { ref: byName("发一条消息").ref });
  await sleep(600);
  const both = await A.call("browser_websocket", { id: wsId });
  check("记录到发出的帧", both.frames.some((f) => f.dir === "sent" && f.data.includes("来自测试页")), JSON.stringify(both.frames.filter(f => f.dir === "sent")).slice(0, 200));
  check("记录到回声帧", both.frames.some((f) => f.dir === "received" && f.data.includes("ws-echo-marker")), JSON.stringify(both.frames.filter(f => f.dir === "received")).slice(0, 200));

  const sentOnly = await A.call("browser_websocket", { id: wsId, dir: "sent" });
  check("dir 过滤生效", sentOnly.frames.every((f) => f.dir === "sent") && sentOnly.frames.length > 0, JSON.stringify(sentOnly.frames.map(f => f.dir)));

  await A.call("browser_click", { ref: byName("断开").ref });
  await sleep(600);
  const closed = await A.call("browser_websocket");
  check("连接关闭后状态更新", closed.connections[0]?.state === "closed", closed.connections[0]?.state);
}

section("7. 输入与交互");
{
  const p2 = await A.call("browser_read_page");
  const kw = (p2.elements || []).find((e) => e.role === "textbox");
  await A.call("browser_type", { ref: kw.ref, text: "中文关键词测试" });
  const submit = (p2.elements || []).find((e) => (e.name || "").includes("提交搜索"));
  await A.call("browser_click", { ref: submit.ref });
  const val = await A.call("browser_eval", { expression: "document.getElementById('result').textContent" });
  check("输入的中文正确落到页面", val.value === "搜索结果：中文关键词测试", JSON.stringify(val));

  await A.call("browser_type", { ref: kw.ref, text: "第二次", clear: true });
  await A.call("browser_click", { ref: submit.ref });
  const val2 = await A.call("browser_eval", { expression: "document.getElementById('result').textContent" });
  check("clear:true 会先清空原内容", val2.value === "搜索结果：第二次", JSON.stringify(val2));
}

section("8. console 与页面异常");
{
  await A.call("browser_console", { clear: true });
  const p3 = await A.call("browser_read_page");
  const nameRef = (n) => (p3.elements || []).find((e) => (e.name || "").includes(n)).ref;
  await A.call("browser_click", { ref: nameRef("打一条 log") });
  await A.call("browser_click", { ref: nameRef("抛一个异常") });
  await sleep(500);
  const logs = await A.call("browser_console", { limit: 50 });
  check("抓到 console.log", logs.entries.some((e) => (e.text || "").includes("marker-abc")), JSON.stringify(logs.entries).slice(0, 200));
  check("抓到未捕获异常", logs.entries.some((e) => (e.text || "").includes("marker-boom")), JSON.stringify(logs.entries).slice(0, 200));
}

section("9. alert 不会把后续调用卡死");
{
  const p4 = await A.call("browser_read_page");
  const alertRef = (p4.elements || []).find((e) => (e.name || "").includes("弹 alert")).ref;
  await A.call("browser_click", { ref: alertRef });
  const t0 = Date.now();
  const still = await A.call("browser_eval", { expression: "1+1" });
  check("弹窗后页面仍可操作", still.value === 2 && Date.now() - t0 < 10000, `${JSON.stringify(still)} ${Date.now() - t0}ms`);
}

section("9b. confirm/prompt 的自动处理必须吭声（审计 6.1）");
{
  // 不预设策略：confirm 默认被取消（保守侧），但返回值必须报 dialogAutoDismissed，
  // 且页面状态证明「确实没删」——以前这里返回 verified:"hit" 而只字不提弹窗
  const p = await A.call("browser_read_page");
  const byName = (n) => (p.elements || []).find((e) => (e.name || "").includes(n)).ref;
  const r1 = await A.call("browser_click", { ref: byName("confirm 后删除") });
  const d1 = r1.dialogAutoDismissed;
  check("点带 confirm 的按钮报出 dialogAutoDismissed", !!d1, JSON.stringify(r1).slice(0, 300));
  check("报的是 confirm 且默认取消", d1 && d1.type === "confirm" && d1.accept === false, JSON.stringify(d1));
  check("javascriptDialogClosed 的最终结果也带上了", d1 && d1.result === false, JSON.stringify(d1));
  const s1 = await A.call("browser_eval", { expression: "document.getElementById('confirm-result').textContent" });
  check("页面状态证实确实没删", s1.value === "没删", JSON.stringify(s1));

  // 预设策略后：confirm 被接受，删除真的发生
  await A.call("browser_handle_dialog", { accept: true });
  const r2 = await A.call("browser_click", { ref: byName("confirm 后删除") });
  const d2 = r2.dialogAutoDismissed;
  check("策略生效：confirm 被接受且 byPolicy", d2 && d2.accept === true && d2.byPolicy === true, JSON.stringify(d2));
  const s2 = await A.call("browser_eval", { expression: "document.getElementById('confirm-result').textContent" });
  check("页面状态证实真的删了", s2.value === "已删除", JSON.stringify(s2));

  // 策略是一次性的：再点一次又回到默认取消
  const r3 = await A.call("browser_click", { ref: byName("confirm 后删除") });
  check("策略只生效一次", r3.dialogAutoDismissed && r3.dialogAutoDismissed.accept === false, JSON.stringify(r3.dialogAutoDismissed));

  // prompt + promptText
  await A.call("browser_handle_dialog", { accept: true, promptText: "小明" });
  await A.call("browser_click", { ref: byName("prompt 取名") });
  const s3 = await A.call("browser_eval", { expression: "document.getElementById('confirm-result').textContent" });
  check("prompt 按策略填入文本", s3.value === "名字:小明", JSON.stringify(s3));
}

section("10. 错误路径给出可操作信息");
{
  const e1 = await A.expectFail("browser_request_detail", { requestId: "nonexistent-id" });
  check("未知 requestId", /没有 requestId/.test(e1 || ""), e1);
  const e2 = await A.expectFail("browser_click", { ref: "ref_9999" });
  check("失效的 ref 提示重新读页", /重新 read_page|不存在|失效/.test(e2 || ""), e2);
  const e3 = await A.expectFail("browser_network_wait", { urlContains: "/never", timeoutMs: 800 });
  check("等不到时报超时并给建议", /等待超时/.test(e3 || "") && /确认操作真的触发/.test(e3 || ""), e3);
  const e4 = await A.expectFail("browser_websocket", { id: "no-such-ws" });
  check("未知 WS id", /没有 id=/.test(e4 || ""), e4);
}

// ---------------------------------------------------------------------------
// 10b/10c 是这一版的重点：以前 browser_click 只要能算出坐标就报成功，于是
// 「点在遮罩上」「点了个 disabled 按钮」都返回 {"clicked": "..."}。
// 所以这里**不看工具返回值，看页面真的发生了什么**——断言 #hard-log。
// 用独立会话开自己的标签页，免得把 A 的上下文搅乱。
// ---------------------------------------------------------------------------

const H = client("e2e-hard");
await H.init();
await H.call("browser_new_tab", { url: BASE, label: "E2E 难啃结构" });

const hReset = () => H.call("browser_eval", { expression: "window.aicReset()" });
const hardLog = async () =>
  (await H.call("browser_eval", { expression: "document.getElementById('hard-log').textContent" })).value;
const frameReport = async () =>
  (await H.call("browser_eval", { expression: "document.getElementById('frame-report').textContent" })).value;
let hp = await H.call("browser_read_page", { maxElements: 400 });
/** 名字必须完全相等：iframe 里几个按钮的名字互为前缀，用 includes 会挑错 */
const exact = (n) => (hp.elements || []).find((e) => (e.name || "") === n);
const refOf = (n) => (exact(n) || {}).ref;
// 三层 iframe（含跨源那个）不一定跟主文档同时就绪，轮询到齐再开始断言，
// 否则失败原因会指向「没读到」而不是真正的问题
for (let i = 0; i < 20; i++) {
  if (refOf("iframe 内的按钮 frame1-inner") && refOf("iframe 内的按钮 xframe")) break;
  await sleep(300);
  hp = await H.call("browser_read_page", { maxElements: 400 });
}

section("10b. 可操作性：不合格必须报错，且页面确实没被误操作");
{
  check("测试页上的难啃结构都被读到了", !!refOf("被遮住的按钮") && !!refOf("禁用的按钮"), JSON.stringify((hp.elements || []).map((e) => e.name)).slice(0, 400));

  // ---- 被遮挡 ----
  await hReset();
  const e1 = await H.expectFail("browser_click", { ref: refOf("被遮住的按钮") });
  check("点被遮挡的按钮：抛错", /不可操作（occluded）/.test(e1 || ""), e1);
  check("报错点名了遮挡物", /overlay/.test(e1 || ""), e1);
  check("报错说了下一步怎么办", /先把它关掉|滚动让它离开/.test(e1 || ""), e1);
  check("页面确实没被误点（这才是关键）", (await hardLog()) === "未触发", await hardLog());

  // 反证：强行点下去打的正是遮罩——说明上面拦得对，不是瞎报
  const forced = await H.call("browser_click", { ref: refOf("被遮住的按钮"), force: true });
  await sleep(300);
  check("force:true 能强行下发", forced.forced === true, JSON.stringify(forced));
  check("强行点确实打在遮罩上（反证遮挡判断没冤枉它）", (await hardLog()) === "overlay-clicked", await hardLog());

  // ---- 禁用 ----
  await hReset();
  const e2 = await H.expectFail("browser_click", { ref: refOf("禁用的按钮") });
  check("点 disabled 按钮：抛错", /不可操作（disabled）/.test(e2 || ""), e2);
  check("disabled 报错说明了点了也不会触发", /不会触发任何处理函数/.test(e2 || ""), e2);
  check("disabled 按钮没被误触", (await hardLog()) === "未触发", await hardLog());

  const e3 = await H.expectFail("browser_click", { ref: refOf("aria 禁用的按钮") });
  check('aria-disabled="true" 也拦得下', /不可操作（disabled）/.test(e3 || ""), e3);
  check("aria 禁用按钮没被误触", (await hardLog()) === "未触发", await hardLog());

  // ---- pointer-events:none ----
  const e4 = await H.expectFail("browser_click", { ref: refOf("穿透的按钮") });
  check("pointer-events:none 被拦下", /pointer-events/.test(e4 || ""), e4);

  // ---- 读页面之后才出现的遮罩（最阴险的一种） ----
  await hReset();
  await H.call("browser_eval", { expression: "window.aicAddOverlay()" });
  const e5 = await H.expectFail("browser_click", { ref: refOf("会被动态遮罩盖住的按钮") });
  check("read_page 之后才出现的遮罩也拦得下", /不可操作（occluded）/.test(e5 || ""), e5);
  check("动态遮罩场景下页面没被误点", (await hardLog()) === "未触发", await hardLog());
  await hReset();

  // ---- 读页面之后元素被藏起来 ----
  await H.call("browser_eval", { expression: "window.aicHideBtn()" });
  const e6 = await H.expectFail("browser_click", { ref: refOf("会被藏起来的按钮") });
  check("元素变隐藏后点击被拦下", /不可操作（hidden）/.test(e6 || ""), e6);
  await hReset();

  // ---- 输入也走同一套 ----
  const e7 = await H.expectFail("browser_type", { ref: refOf("禁用的按钮"), text: "x" });
  check("browser_type 同样做可操作性检查", /不可操作（disabled）/.test(e7 || ""), e7);

  // ---- browser_type 的 force:true：click 的 force 一直有真浏览器断言，type 的没有 ----
  {
    // aria-disabled 只是给辅助技术看的提示，元素其实收得到输入——正是 force 的用武之地
    await H.call("browser_eval", { expression: "window.aicResetForceInput()" });
    const opRef = (hp.elements || []).find((e) => (e.name || "") === "伪禁用输入框")?.ref;
    check("read_page 看得见那个 aria 伪禁用的输入框", !!opRef, JSON.stringify((hp.elements || []).map((e) => e.name)).slice(0, 500));
    const e8 = await H.expectFail("browser_type", { ref: opRef, text: "被拦下的输入" });
    check("aria-disabled 的输入框默认被拦下", /不可操作（disabled）/.test(e8 || ""), e8);
    const mid = await H.call("browser_eval", { expression: "document.getElementById('force-log').textContent" });
    check("被拦下时输入确实没落到页面上", mid.value === "未输入", mid.value);

    const forced = await H.call("browser_type", { ref: opRef, text: "强行输入OK", force: true });
    await sleep(300);
    const after = await H.call("browser_eval", { expression: "document.getElementById('force-log').textContent" });
    check("browser_type 的 force:true 真的下发了", forced.typed === "强行输入OK", JSON.stringify(forced));
    check("force 之后文字确实落进了那个输入框（这才是关键）", after.value === "force-input:强行输入OK", after.value);
    await H.call("browser_eval", { expression: "window.aicResetForceInput()" });
  }

  // ---- 视口外：自动滚动后点得到 ----
  await hReset();
  const far = await H.call("browser_click", { ref: refOf("滚动后才可见的按钮") });
  check("视口外的按钮会自动滚进来再点", far.scrolled === true, JSON.stringify(far));
  check("并且真的点到了", (await hardLog()) === "far-clicked", await hardLog());

  // ---- 正常按钮不能被误伤 ----
  await H.call("browser_eval", { expression: "scrollTo(0,0)" });
  hp = await H.call("browser_read_page", { maxElements: 400 });
  await hReset();
  const okClick = await H.call("browser_click", { ref: refOf("提交搜索") });
  check("正常按钮不受影响（不误报）", !!okClick.clicked && /btn-submit/.test(okClick.hit || ""), JSON.stringify(okClick));
}

section("10c. 穿透 Shadow DOM 与 iframe");
{
  hp = await H.call("browser_read_page", { maxElements: 400 });
  check("看得见 Shadow DOM 里的按钮", !!refOf("影子按钮"), JSON.stringify((hp.elements || []).map((e) => e.name)).slice(0, 400));
  check("看得见嵌套 shadow root 里的按钮", !!refOf("深层影子按钮"));
  // closed 的 shadow root 只有 chrome.dom.openOrClosedShadowRoot 看得见；
  // 先确认它真的是 closed（页面自己都拿不到），再确认我们看得见里面的按钮
  const reallyClosed = await H.call("browser_eval", { expression: "window.aicClosedShadowIsClosed()" });
  check("测试页里那个 shadow root 确实是 closed 的", reallyClosed.value === true, JSON.stringify(reallyClosed));
  check("看得见 closed shadow root 里的按钮", !!refOf("封闭影子按钮"), JSON.stringify((hp.elements || []).map((e) => e.name)).slice(0, 500));
  check("shadow 内元素被标了 inShadow", !!exact("影子按钮")?.inShadow, JSON.stringify(exact("影子按钮")));

  check("看得见同源 iframe 里的按钮", !!refOf("iframe 内的按钮 frame1"));
  check("看得见嵌套 iframe 里的按钮", !!refOf("iframe 内的按钮 frame1-inner"));
  check("看得见跨源 iframe 里的按钮", !!refOf("iframe 内的按钮 xframe"));
  check("iframe 内的 ref 带帧号", /@f\d+$/.test(refOf("iframe 内的按钮 frame1") || ""), refOf("iframe 内的按钮 frame1"));
  check("正文里含 iframe 内的文字", (hp.text || "").includes("我在 iframe 里（frame1）"), (hp.text || "").slice(-300));
  check("frames 里如实列出各子帧的坐标可信度", (hp.frames || []).length >= 3 && (hp.frames || []).every((f) => !!f.coords), JSON.stringify(hp.frames));

  await hReset();
  await H.call("browser_click", { ref: refOf("影子按钮") });
  check("点得到 Shadow DOM 里的按钮", (await hardLog()) === "shadow-clicked", await hardLog());

  await hReset();
  await H.call("browser_click", { ref: refOf("深层影子按钮") });
  check("点得到嵌套 shadow root 里的按钮", (await hardLog()) === "deep-shadow-clicked", await hardLog());

  await hReset();
  await H.call("browser_click", { ref: refOf("iframe 内的按钮 frame1") });
  await sleep(400);
  check("点得到同源 iframe 里的按钮", (await frameReport()) === "frame1", await frameReport());

  await hReset();
  await H.call("browser_click", { ref: refOf("iframe 内的按钮 frame1-inner") });
  await sleep(400);
  check("点得到嵌套 iframe（帧中帧）里的按钮", (await frameReport()) === "frame1-inner", await frameReport());

  await hReset();
  await H.call("browser_click", { ref: refOf("封闭影子按钮") });
  check("点得到 closed shadow root 里的按钮", (await hardLog()) === "closed-shadow-clicked", await hardLog());

  await hReset();
  const xr = await H.call("browser_click", { ref: refOf("iframe 内的按钮 xframe") });
  await sleep(400);
  check("点得到跨源 iframe 里的按钮", (await frameReport()) === "xframe", `${await frameReport()} / ${JSON.stringify(xr)}`);
  check("跨源帧如实标注坐标是由父帧推算的", xr.coordsViaParent === true, JSON.stringify(xr));

  // 这一整段（含跨帧点击、自动滚动）都不该把标签页抢到前台
  await H.call("browser_eval", { expression: "scrollTo(0,0)" });
  const st = await H.call("browser_status");
  const lst = await H.call("browser_tabs_list");
  const me = (lst.tabs || []).find((t) => t.tabId === st.target?.tabId);
  check("穿帧点击全程没把标签页抢到前台", me && me.active === false, JSON.stringify(me));
}

section("10d. 跨帧寻址：身份靠握手确认，不靠 URL 猜");
{
  // 老做法（父帧报 iframe 的 src + 位置，子帧报 location.href，按 URL 配对）
  // 在这些结构上要么配不上、要么**配错**——配错就是静默算出一个错坐标点下去。
  // 所以这里每一条都断言「页面上真正被点到的是谁」，而不是工具的返回值。
  const F = client("e2e-frames");
  await F.init();
  await F.call("browser_new_tab", { url: BASE + "/frames-hard", label: "E2E 跨帧寻址" });
  const fReset = () => F.call("browser_eval", { expression: "window.aicReset()" });
  const report = async () => (await F.call("browser_eval", { expression: "document.getElementById('report').textContent" })).value;

  let fp = await F.call("browser_read_page", { maxElements: 400 });
  for (let i = 0; i < 25; i++) {
    const names = (fp.elements || []).map((e) => e.name);
    if (names.filter((n) => n === "iframe 内的按钮 dup").length === 2 && names.includes("iframe 内的按钮 deep-inner") && names.includes("iframe 内的按钮 oopif")) break;
    await sleep(300);
    fp = await F.call("browser_read_page", { maxElements: 400 });
  }
  const named = (n) => (fp.elements || []).filter((e) => (e.name || "") === n);
  const frameOf = (u) => (fp.frames || []).find((f) => (f.url || "").includes(u));

  // 点一下，看页面报上来的是谁
  //
  // 按名字取元素、而不是调用方先取好 ref 再进来：Windows 上跨进程帧的首轮坐标
  // 偶发迟到——量完到下发之间页面「动了」，守护把这一发拦下（那是它该干的）。
  // 这时按它自己给的出路重读一遍页面、拿最新 ref 再点一次。判据始终是页面侧的
  // report（真点到的是谁），重试不放松任何断言。
  const clickAndSee = async (name, index = 0) => {
    let el = named(name)[index];
    await fReset();
    let r = el ? await F.expectFail("browser_click", { ref: el.ref }) : `没读到「${name}」`;
    if (r && /页面动了/.test(String(r))) {
      fp = await F.call("browser_read_page", { maxElements: 400 });
      el = named(name)[index];
      await fReset();
      r = el ? await F.expectFail("browser_click", { ref: el.ref }) : `重读后没读到「${name}」`;
    }
    await sleep(500);
    return { err: r, who: await report() };
  };

  const dups = named("iframe 内的按钮 dup");
  check("两个 src 完全相同的跨源 iframe 都被看见", dups.length === 2, JSON.stringify((fp.elements || []).map((e) => e.name)).slice(0, 500));
  if (dups.length === 2) {
    const a = await clickAndSee("iframe 内的按钮 dup", 0);
    check("点第一个 dup 帧：落在 dupA（不是另一个同 src 的帧）", a.who === "dupA", `${a.who} / ${a.err}`);
    const b = await clickAndSee("iframe 内的按钮 dup", 1);
    check("点第二个 dup 帧：落在 dupB", b.who === "dupB", `${b.who} / ${b.err}`);
  } else {
    check("点第一个 dup 帧：落在 dupA（不是另一个同 src 的帧）", false, "没读到两个 dup 帧");
    check("点第二个 dup 帧：落在 dupB", false, "没读到两个 dup 帧");
  }

  // ---- OOPIF 里的 ref_N 也要能直接喂给 browser_set ----
  //
  // 跨进程帧有自己的节点空间，标签页会话的 performSearch 穿不进去，所以 ref_N → 句柄
  // 那条桥要逐条子会话搜，并把 targetId 写进句柄。写漏了不会报错——同号的
  // backendNodeId 在标签页会话里照样解析得出，只是指到主页面另一个元素上，
  // 于是「报成功、填到别处」。断的是**帧内那个控件自己的值**。
  const oopifIn = (fp.elements || []).filter((e) => (e.name || "") === "帧内文本框 oopif");
  check("前提：OOPIF 里的文本框在 read_page 元素表里（ref_N@fNN）", oopifIn.length === 1 && /@f\d+$/.test(oopifIn[0].ref || ""), JSON.stringify(oopifIn.map((e) => e.ref)));
  if (oopifIn.length === 1) {
    const setOo = await F.call("browser_set", { ref: oopifIn[0].ref, value: "跨进程填进来的" });
    check("OOPIF 里的 ref_N 喂 browser_set 填得进去", setOo.kind === "text" && setOo.readBack === "跨进程填进来的", JSON.stringify(setOo));
    // 主文档同名控件一个字都不能动（沙箱帧读不到，只能查主文档这一侧）
    const spill = await F.call("browser_eval", { expression: "[...document.querySelectorAll('input')].map(i=>i.value).join('|')" });
    check("没有溢出到主文档的控件上", !String(spill.value || "").includes("跨进程填进来的"), JSON.stringify(spill.value));
    const marksF = await F.call("browser_eval", { expression: "document.documentElement.outerHTML.split('data-aic-ref-').length - 1" });
    check("跨帧那条路也没在页面上留下临时属性", Number(marksF.value) === 0, JSON.stringify(marksF.value));
  }

  const nav = named("iframe 内的按钮 nav-after")[0];
  check("加载后自己跳转过的帧也被看见（src 与当前地址对不上）", !!nav, JSON.stringify((fp.frames || []).map((f) => f.url)).slice(0, 300));
  if (nav) {
    const r = await clickAndSee("iframe 内的按钮 nav-after");
    check("自己跳转过的跨源帧点得到", r.who === "nav-after", `${r.who} / ${r.err}`);
  }

  for (const [label, name, expect] of [
    ["srcdoc", "srcdoc 按钮", "srcdoc"],
    ["sandbox srcdoc（OOPIF）", "sandbox 按钮", "sandbox"],
    ["about:blank", "about:blank 按钮", "blank"],
    ["跨源套跨源", "iframe 内的按钮 deep-inner", "deep-inner"],
    ["真 OOPIF（sandbox + 跨源 src）", "iframe 内的按钮 oopif", "oopif"],
  ]) {
    const el = named(name)[0];
    if (!el) { check(`${label} 里的按钮点得到`, false, `没读到「${name}」`); continue; }
    const r = await clickAndSee(name);
    check(`${label} 里的按钮点得到`, r.who === expect, `${r.who} / ${r.err}`);
  }

  // 被外层遮罩盖住的跨源 iframe：README 里原来写着「检测不到」，现在必须检测得到
  for (const [label, name, coverId] of [
    ["跨源 iframe", "iframe 内的按钮 covered", "cover"],
    ["OOPIF", "iframe 内的按钮 coveredx", "coverx"],
  ]) {
    const el = named(name)[0];
    if (!el) { check(`外层遮罩盖住${label}时拦得下`, false, `没读到「${name}」`); continue; }
    const r = await clickAndSee(name);
    check(`外层遮罩盖住${label}时拦得下`, /不可操作（occluded）/.test(r.err || ""), r.err);
    check(`并点名了外层那个遮挡物（${coverId}）`, new RegExp(coverId).test(r.err || ""), r.err);
    check(`${label}：页面确实没被误点`, r.who === "无", r.who);
  }

  // CSS 变换过的 iframe：平移换算根本不成立，必须报错而不是算一个坐标下去
  for (const [label, name, why] of [
    ["旋转", "iframe 内的按钮 rot", /旋转|斜切/],
    ["缩放", "iframe 内的按钮 scaled", /缩放/],
  ]) {
    const el = named(name)[0];
    if (!el) { check(`被${label}的 iframe 里的元素点击直接报错`, false, `没读到「${name}」`); continue; }
    check(`被${label}的 iframe 在 read_page 里标成坐标未知`, el.coordsUnknown === true, JSON.stringify(el));
    const r = await clickAndSee(name);
    check(`被${label}的 iframe 里的元素点击直接报错`, why.test(r.err || ""), r.err);
    check(`被${label}的场景下页面没被误点`, r.who === "无", r.who);
  }

  const hf = frameOf("id=hiddenf");
  check("display:none 的跨源 iframe 被标成不可见并跳过", !!hf && /不可见/.test(hf.skipped || ""), JSON.stringify(hf));
  check("隐藏帧里的元素没混进元素表", !named("iframe 内的按钮 hiddenf").length, JSON.stringify((fp.elements || []).map((e) => e.name)).slice(0, 400));

  // 全程不抢前台
  const fst = await F.call("browser_status");
  const flst = await F.call("browser_tabs_list");
  const fme = (flst.tabs || []).find((t) => t.tabId === fst.target?.tabId);
  check("跨帧寻址全程没把标签页抢到前台", fme && fme.active === false, JSON.stringify(fme));

  // 故意不在这里关标签页：关掉一个标签页会让 Chrome 把焦点转给相邻的那个，
  // 有几率正好落在 A 的标签页上，后面「上传没抢前台」那条断言就会偶发变红。
  // 留给第 14 节的 close_all 一起清。
  F.kill();
}

// 隔离测试浏览器（Chrome for Testing + 自己的 profile）里，窗口从来没被真正
// 渲染过，Page.captureScreenshot 对**后台标签页**会一直挂着不返回（实测 60s 超时，
// 主干分支同样如此，跟本次改动无关）。给它一个显式开关，好让别的场景照常跑完；
// 默认仍然跑，谁也别想靠它偷偷跳过截图断言。
const SKIP_SHOT = (process.env.STAGEFINCH_E2E_SKIP_SCREENSHOT ?? process.env.AGENT_IN_CHROME_E2E_SKIP_SCREENSHOT) === "1";
section("10e. 截图与 read_page 的坐标是同一套" + (SKIP_SHOT ? "（本轮按 STAGEFINCH_E2E_SKIP_SCREENSHOT=1 跳过）" : ""));
if (SKIP_SHOT) {
  console.log("  \x1b[33m!\x1b[0m 跳过 3 项截图断言：当前浏览器截不了后台标签页");
} else {
  // read_page 给的 box 是顶层视口坐标，browser_screenshot 截的是可视区域。
  // 两者对不上的话，模型按 box 在图上找元素就会找错地方——这条以前没验证过。
  const S = client("e2e-shot");
  await S.init();
  await S.call("browser_new_tab", { url: BASE, label: "E2E 截图坐标" });
  await S.call("browser_eval", { expression: "scrollTo(0,0); 1" });
  const sp = await S.call("browser_read_page", { maxElements: 400 });
  // 这一段要的是图片真实像素尺寸，直接用返回的元信息（它就是从 PNG 头里读出来的）
  const shot = await S.call("browser_screenshot", { format: "png" });
  const imgW = shot.width;
  const imgH = shot.height;
  const vp = await S.call("browser_eval", { expression: "JSON.stringify({w:innerWidth,h:innerHeight,dpr:devicePixelRatio})" });
  const v = JSON.parse(vp.value);
  check("截图尺寸 = 视口尺寸 × devicePixelRatio", Math.abs(imgW - v.w * v.dpr) <= 2 && Math.abs(imgH - v.h * v.dpr) <= 2, `图 ${imgW}×${imgH} 视口 ${v.w}×${v.h}@${v.dpr}`);

  // 用一个已知元素反查：按 read_page 的 box 中心去问页面「这里是什么」，
  // 必须命中同一个元素。这就把「box 坐标系 == 截图坐标系 == 点击坐标系」串起来了
  const btn = (sp.elements || []).find((e) => (e.name || "").includes("GET 用户"));
  const cx = Math.round(btn.box[0] + btn.box[2] / 2);
  const cy = Math.round(btn.box[1] + btn.box[3] / 2);
  const at = await S.call("browser_eval", { expression: `(document.elementFromPoint(${cx}, ${cy})||{}).id || "(空)"` });
  check("按 read_page 的 box 中心命中的就是那个元素", at.value === "btn-get", `${at.value} @ ${cx},${cy}`);
  // 同一坐标下发点击，页面必须真的响应——三套坐标系是同一套才可能成立
  const wait = S.call("browser_network_wait", { urlContains: "/api/user", timeoutMs: 15000 });
  await sleep(200);
  await S.call("browser_click", { x: cx, y: cy });
  const w = await wait;
  check("同一坐标裸点击也打中了它（截图/box/点击三者同坐标系）", w.status === 200, JSON.stringify(w).slice(0, 120));

  S.kill(); // 同上：不在这里关，留给第 14 节的 close_all
}

const hTab = (await H.call("browser_status")).target?.tabId;
if (hTab != null) await H.call("browser_close_tab", { tabId: hTab });
H.kill();

// ---------------------------------------------------------------------------
// 10k. 操作光标：画得出来、进不了截图、也进不了 read_page。
//
// 「不进截图」是硬要求，所以断言的是**图的字节**：同一块纯色靶区截两张，一张在
// 光标正压着它的时候截、一张在光标被彻底删掉之后截，两张必须逐字节相同。
// 再加一个阳性对照——把一个真在页面里的方块放到同一位置，同一块区域必须截出
// 不一样的图。没有这条对照，「两张一样」也可能只是因为区域根本没覆盖到光标，
// 那样这条断言就是假绿。
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// 10l. 点击校验：分得清「点中了、然后页面跳走了」和「点歪了」。
//
// 事后再量一次几何是分不清这两件事的——目标都不在原地了。而链接、提交按钮、
// 打开浮层的按钮全都属于「点中之后页面就变了」，也就是说**最常见的成功路径
// 恰好长得像失败**。报成 moved 的代价不是吓人一下：真的点歪时，模型会因为
// 「上次 moved 也点中了」而忽略它。
// ---------------------------------------------------------------------------
section("10l. 点击校验：点中并跳转 ≠ 点歪");
{
  const V = client("e2e-verify");
  await V.init();
  await V.call("browser_new_tab", { url: BASE, label: "E2E 点击校验" });
  const f = await V.call("browser_find", { query: "去表单页" });
  check("找得到那个会跳转的链接", !!f.matches?.length, JSON.stringify(f.matches?.slice(0, 2)));
  const r = await V.call("browser_click", { ref: f.matches[0].ref });
  await sleep(1200);
  const url = await V.call("browser_eval", { expression: "location.pathname" });
  check("链接确实被点开了（页面跳到了 /forms）", url.value === "/forms", `${url.value} / ${JSON.stringify(r)}`);
  check(
    "点中并跳转时校验结论不是 moved",
    r.verified !== "moved",
    `verified=${r.verified} —— 点中了却报 moved，说明校验分不清「成功导致页面变了」和「点歪了」`
  );
  check("而是明确说明这一下生效了", r.verified === "hit" || r.verified === "navigated", JSON.stringify(r));
  // ---- 涟漪必须在页面被点走之前真的亮起来 ----
  //
  // 这条是真机上被用户看出来的：点链接这类**真的干了事**的操作，一次涟漪都看不到。
  // 根因是涟漪以前延迟 120ms 再放（等箭头滑到位），而导航会在约 130ms 时销毁文档——
  // 采到 13 个采样点，透明度全程 0。也就是说最该被看见的那些点击反而什么都不显。
  // 断言方式：把采样轨迹写进 sessionStorage（同源、跨导航存活），退回来再读。
  //
  // **采样必须事件驱动，不能用定时器。** 这条断言曾经时抖时好，失败时的样子是
  // 「采到 12 个点，峰值 0」——不是涟漪没亮，而是 setInterval(10ms) 在后台标签页里
  // 被 Chrome 的定时器预算节流：前十来跳落在点击发生**之前**（那时上一次动画已经
  // 走完，fill:both 停在 opacity:0），预算耗尽后下一跳还没轮到文档就被导航销毁了，
  // 于是攒下一串 0。机器越忙越容易踩中。
  // 现在只在两个**确定会发生**的时刻采样：.w 的 class 变成 click 的那一刻
  // （MutationObserver 微任务，动画刚被套上，取到的就是第一帧的透明度——
  // 「第一帧就亮」正是要钉住的东西），和 pagehide（文档被销毁前的最后一刻）。
  // 两个时刻都不依赖定时器和产帧，负载再高也不会漏采；每采一笔立刻落
  // sessionStorage，不把「能不能存下来」也押在 pagehide 上。
  await V.call("browser_navigate", { url: BASE });
  await sleep(600);
  await V.call("browser_click", { x: 200, y: 200 }); // 先把覆盖层建出来
  await sleep(600);
  const armed = await V.call("browser_eval", {
    expression:
      "(() => { const h = document.getElementById('__aic_cursor__'); if (!h) return 'no-cursor';" +
      " const w = h.shadowRoot.querySelector('.w'); const ring = h.shadowRoot.querySelector('.r');" +
      " if (!w || !ring) return 'no-ring'; const rows = [];" +
      " const flush = () => { try { sessionStorage.setItem('__zr', JSON.stringify(rows)); } catch (e) {} };" +
      " const sample = () => { rows.push(Number(Number(getComputedStyle(ring).opacity).toFixed(2))); flush(); };" +
      " new MutationObserver(() => { if (w.classList.contains('click')) sample(); })" +
      "   .observe(w, { attributes: true, attributeFilter: ['class'] });" +
      " addEventListener('pagehide', sample, { once: true }); return 'armed'; })()",
  });
  check("采样器装上了", armed.value === "armed", armed.value);
  const link2 = await V.call("browser_find", { query: "去表单页" });
  await V.call("browser_click", { ref: link2.matches[0].ref });
  await sleep(1500);
  await V.call("browser_navigate", { action: "back" });
  await sleep(1200);
  const trace = JSON.parse((await V.call("browser_eval", { expression: "sessionStorage.getItem('__zr') || '[]'" })).value || "[]");
  const peak = trace.reduce((m, v) => Math.max(m, v), 0);
  // 阈值定在 0.9：会导航的页面只给几十毫秒（实测 70~130ms 就被销毁），
  // 涟漪必须**第一帧就亮**才来得及被看见。0.5 那档放得过松——
  // 带爬升的版本实测峰值 0.39，人眼只看到一闪的淡影，等于没有
  check("会导航的点击上，涟漪在页面被换掉之前就满亮", peak >= 0.9, `采到 ${trace.length} 个点，峰值 ${peak}`);

  V.kill(); // 标签页留给第 14 节的 close_all
}

section("10k. 操作光标（画得出来 / 不进截图 / 不进 read_page）");
{
  const C = client("e2e-cursor");
  await C.init();
  await C.call("browser_new_tab", { url: BASE, label: "E2E 光标" });
  await C.call("browser_eval", {
    expression: "document.getElementById('cursor-pad').scrollIntoView({block:'center'}); 1",
  });
  await sleep(400);

  // 热身读一遍再取基线。CLI 模式穿 closed shadow root 走的是 shim 的 miss 表补种
  // （chrome-shim.mjs 的 WORLD_BOOTSTRAP）：宿主不是自定义元素时首读探不到、
  // 「下一次调用才可见」是**文档化语义**。fixture 的 #host-closed 恰是个裸 <div>，
  // 于是不热身的话 before=42、after=43——多出来的是「封闭影子按钮」，不是光标，
  // 下面那条断言就把能力差异误报成光标漏进了元素表。热身让两次读站在同一能力面上；
  // 桌面模式（chrome.dom.openOrClosedShadowRoot 首读就穿）热身无副作用。
  await C.call("browser_read_page", { maxElements: 400 });
  const before = await C.call("browser_read_page", { maxElements: 400 });
  const pad = await C.call("browser_eval", {
    expression:
      "(() => { const r = document.getElementById('cursor-pad').getBoundingClientRect();" +
      " return JSON.stringify({x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2)}); })()",
  });
  const P = JSON.parse(pad.value);

  // 靶子上没有任何点击处理函数，所以这一下不会改变页面——这正是后面几条
  // 「前后必须一模一样」的断言成立的前提
  await C.call("browser_click", { x: P.x, y: P.y });
  await sleep(700); // 滑到位（120ms）+ 圈动画跑完（420ms）

  const probe =
    "(() => { const h = document.getElementById('__aic_cursor__');" +
    " if (!h) return JSON.stringify({on: false});" +
    " const w = h.shadowRoot && h.shadowRoot.querySelector('.w'); if (!w) return JSON.stringify({on: false, noShadow: true});" +
    " return JSON.stringify({on: true, inBody: document.body.contains(h)," +
    " display: getComputedStyle(h).display, pe: getComputedStyle(h).pointerEvents," +
    " x: w.style.getPropertyValue('--x'), y: w.style.getPropertyValue('--y')}); })()";
  const V = JSON.parse((await C.call("browser_eval", { expression: probe })).value);
  check("点过之后页面上出现了操作光标", V.on === true, JSON.stringify(V));
  check("光标停在点击坐标上", V.x === `${P.x}px` && V.y === `${P.y}px`, `${V.x},${V.y} 应为 ${P.x}px,${P.y}px`);
  check("光标不吃鼠标事件（pointer-events:none）", V.pe === "none", V.pe);
  check("光标挂在 body 外面（正文提取天然看不见它）", V.inBody === false, String(V.inBody));

  // ---- 接管光晕：和光标同宿主，这一页被持有期间四边就该亮着 ----
  // 颜色只验形状（#RRGGBB）不验具体值：会话底色按 GROUP_COLORS 轮转，
  // 这一节排第几个会话取决于前面各节开了几个，钉死具体色值就是钉死节的顺序
  const glowProbe =
    "(() => { const h = document.getElementById('__aic_cursor__');" +
    " const g = h && h.shadowRoot && h.shadowRoot.querySelector('.g');" +
    " if (!g) return JSON.stringify({on: false});" +
    " return JSON.stringify({on: g.classList.contains('on') && getComputedStyle(g).display === 'block'," +
    " pe: getComputedStyle(g).pointerEvents, color: g.style.getPropertyValue('--gc')}); })()";
  const G = JSON.parse((await C.call("browser_eval", { expression: glowProbe })).value);
  check("接管光晕亮着（装机脚本创建文档时就点亮）", G.on === true, JSON.stringify(G));
  check("光晕颜色是一个具体的会话色（#RRGGBB）", /^#[0-9A-Fa-f]{6}$/.test(G.color || ""), String(G.color));
  check("光晕不吃鼠标事件（pointer-events:none）", G.pe === "none", String(G.pe));

  // ---- 箭头尖端必须正好压在点击坐标上 ----
  //
  // 这是这只箭头唯一的正确性要求：它存在的意义就是告诉人「点的是这里」，
  // 指偏了比不画更糟。断言量的是**浏览器渲染之后的真实位置**——
  // getScreenCTM() 把 SVG 用户坐标换算成视口坐标，路径第一个点 (0,0) 就是尖端，
  // 这条链上任何一处偏移（host 的 fixed、.w 的 transform、svg 的 left/top、
  // viewBox 原点、缩放）算错了它都会露出来。不是量我算的数，是量画出来的东西。
  const tipProbe =
    "(() => { const h = document.getElementById('__aic_cursor__');" +
    " if (!h) return JSON.stringify({err:'没有光标'});" +
    " const sr = h.shadowRoot, svg = sr.querySelector('svg.a'), r = sr.querySelector('.r');" +
    " const m = svg.getScreenCTM(); if (!m) return JSON.stringify({err:'量不到 CTM'});" +
    " const p = svg.createSVGPoint(); p.x = 0; p.y = 0;" +
    " const t = p.matrixTransform(m); const rb = r.getBoundingClientRect();" +
    " return JSON.stringify({tip:[t.x,t.y], ring:[rb.left+rb.width/2, rb.top+rb.height/2]}); })()";
  const tipAt = async (x, y) => {
    await C.call("browser_click", { x, y });
    await sleep(500); // 让它滑到位再量（transform 有 120ms 过渡）
    const v = JSON.parse((await C.call("browser_eval", { expression: tipProbe })).value);
    if (v.err) return v;
    return { dx: v.tip[0] - x, dy: v.tip[1] - y, rdx: v.ring[0] - x, rdy: v.ring[1] - y };
  };
  const near = (v) => Math.abs(v) <= 0.5;
  // 落点一律挑在靶子内部：靶子上没有任何处理函数，点它不会改变页面，
  // 下面那两条「元素表/正文和点击前完全一致」才站得住
  for (const [x, y] of [[P.x, P.y], [P.x - 80, P.y + 40], [P.x + 80, P.y - 40]]) {
    const t = await tipAt(x, y);
    check(`箭头尖端落在点击坐标 (${x}, ${y}) 上`, !t.err && near(t.dx) && near(t.dy), JSON.stringify(t));
    check(`涟漪圆心也落在 (${x}, ${y}) 上`, !t.err && near(t.rdx) && near(t.rdy), JSON.stringify(t));
  }
  // 页面滚动之后仍然对：host 是 position:fixed，滚动不该让它漂移。
  // 只滚 40px，靶子还在原处附近（半高 70），落点仍在靶子里
  await C.call("browser_scroll", { direction: "down", amount: 40 });
  await sleep(500);
  const P2 = JSON.parse(
    (
      await C.call("browser_eval", {
        expression:
          "(() => { const r = document.getElementById('cursor-pad').getBoundingClientRect();" +
          " return JSON.stringify({x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2)}); })()",
      })
    ).value
  );
  const scrolled = await tipAt(P2.x, P2.y);
  check("页面滚动之后尖端照样准", !scrolled.err && near(scrolled.dx) && near(scrolled.dy), JSON.stringify(scrolled));
  // 滚回原位，后面的截图断言按 P 取景
  await C.call("browser_eval", { expression: "document.getElementById('cursor-pad').scrollIntoView({block:'center'}); 1" });
  await sleep(500);

  const after = await C.call("browser_read_page", { maxElements: 400 });
  check("光标不进 read_page 的元素表", after.elementsTotal === before.elementsTotal, `${before.elementsTotal} → ${after.elementsTotal}`);
  check("光标的动作文字不进正文", after.text === before.text, "正文和点击前不一致");

  if (SKIP_SHOT) {
    console.log("  \x1b[33m!\x1b[0m 跳过截图断言：当前浏览器截不了后台标签页");
  } else {
    const region = { x: P.x - 32, y: P.y - 32, width: 104, height: 96 };
    const shotOf = async () => fs.readFileSync((await C.call("browser_screenshot", { region, format: "png" })).file);

    // 这一条先跑，它是整节的地基，也是一个真实 bug 的哨兵：
    // **CDP 的 clip 是页面坐标，而这套工具对外一律用视口坐标**。差了那次换算，
    // 页面一滚动，region 截的就是页面上另一块内容——看着像模像样，一句错都不报，
    // 于是下面所有「两张图逐字节相同」的断言全部变成假绿（任意两块空白当然相同）。
    // 靶子在页面 4000px 处、必须滚进视口才看得到，所以这里滚动量一定不为零。
    const plain = await shotOf();
    await C.call("browser_eval", { expression: "document.getElementById('cursor-pad').style.background='#ff0000'; 1" });
    await sleep(600);
    const red = await shotOf();
    await C.call("browser_eval", { expression: "document.getElementById('cursor-pad').style.background='#dcdcdc'; 1" });
    await sleep(600);
    check(
      "页面滚动之后，按视口坐标截的 region 截的就是那一块（clip 坐标系）",
      !red.equals(plain),
      "把整块靶子涂红，同一块区域截出来的图一个字节都没变——截到的不是靶子"
    );

    // ref 元素截图同理：box 来自 getContentQuads，也是视口坐标
    const padRef = await C.call("browser_find", { query: "光标靶" });
    if (padRef.matches?.length) {
      const refShot = async () => fs.readFileSync((await C.call("browser_screenshot", { ref: padRef.matches[0].ref, format: "png" })).file);
      // find 按文字命中的是那个 <h2>（靶子本身没有文字），所以改的也得是它
      const e1 = await refShot();
      await C.call("browser_eval", { expression: "document.getElementById('cursor-pad-title').style.background='#00ff00'; 1" });
      await sleep(600);
      check("页面滚动之后，ref 元素截图截的也是那个元素", !(await refShot()).equals(e1), "元素涂色后 ref 截图没变——截的不是它");
      await C.call("browser_eval", { expression: "document.getElementById('cursor-pad-title').style.background=''; 1" });
      await sleep(600);
    }

    await C.call("browser_click", { x: P.x, y: P.y });
    await sleep(700);
    const withCursor = await shotOf();
    await C.call("browser_eval", { expression: "document.getElementById('__aic_cursor__').remove(); 1" });
    await sleep(300);
    const without = await shotOf();
    check("光标压在靶区上截出来的图，和光标根本不存在时逐字节相同", withCursor.equals(without), `${withCursor.length}B vs ${without.length}B`);

    // 阳性对照：同尺寸的方块真放进页面里，同一块区域必须截出不一样的图。
    // 上面那条一旦因为「区域没覆盖到光标」而假绿，这条会红出来
    await C.call("browser_eval", {
      expression:
        "(() => { const d = document.createElement('div'); d.id = 'zc-ctrl';" +
        ` d.style.cssText = 'position:fixed;left:${P.x - 2}px;top:${P.y - 2}px;width:22px;height:26px;background:#111;z-index:99999';` +
        " document.body.appendChild(d); return 1; })()",
    });
    await sleep(300);
    check("阳性对照：真在页面里的同尺寸方块截得出来（证明这套比对有分辨力）", !(await shotOf()).equals(without), "对照图和空白图相同——上面那条是假绿");
    await C.call("browser_eval", { expression: "document.getElementById('zc-ctrl').remove(); 1" });

    // 这一条不依赖图片内容，任何浏览器上都成立：截图会把光标藏起来，截完必须放回来。
    // 漏了还原，用户就再也看不到光标了，而工具一句话都不会报
    await C.call("browser_click", { x: P.x, y: P.y });
    await sleep(300);
    await C.call("browser_screenshot", { region, format: "png" });
    await sleep(200);
    const V2 = JSON.parse((await C.call("browser_eval", { expression: probe })).value);
    check("截完把光标放了回来（没留在 display:none）", V2.on === true && V2.display !== "none", JSON.stringify(V2));
  }

  // 导航之后光标还能不能画出来。
  //
  // 实现是用 Page.addScriptToEvaluateOnNewDocument 注册的——**浏览器在每个新文档
  // 创建时自己跑一遍**，这正是它比「每次动作重发整份源码」强的地方。但也意味着
  // 「导航之后还灵不灵」不再是自动成立的事，得真的走一趟。
  await C.call("browser_navigate", { url: BASE + "/ergo" });
  await sleep(400);
  const installed = await C.call("browser_eval", { expression: 'typeof window.__aicCursor' });
  check("导航到新文档后，实现由浏览器自己装好了（不用我们再发一遍）", installed.value === "function", installed.value);
  const btn = (await C.call("browser_find", { query: "触发" })).matches?.[0];
  if (btn) {
    await C.call("browser_click", { ref: btn.ref });
    await sleep(500);
    const after = await C.call("browser_eval", {
      expression:
        "(() => { const h = document.getElementById('__aic_cursor__');" +
        " if (!h) return JSON.stringify({on:false});" +
        " const w = h.shadowRoot.querySelector('.w');" +
        " return JSON.stringify({on:true, x:w.style.getPropertyValue('--x'), y:w.style.getPropertyValue('--y')}); })()",
    });
    const A2 = JSON.parse(after.value);
    check("导航之后点一下，光标照样画得出来", A2.on === true && /px$/.test(A2.x || ""), after.value);
  }

  // ---- Trusted Types 页上遮蔽照样装得上 ----
  //
  // 用户报的是「YouTube 视频页托管后没有遮蔽」，根因不在 YouTube：覆盖层的 shadow
  // 内容以前用 innerHTML 拼字符串装，而 YouTube / Gmail 这类站点下发
  // `require-trusted-types-for 'script'`，innerHTML 是 TrustedHTML 注入汇聚点，
  // 赋值当场抛异常 —— 宿主没进 DOM、光晕没有、输入护盾（installShield 在 appendChild
  // 之后才跑）也没有，而工具调用一路报成功。现在改成 DOM API 建（createElement +
  // textContent + createElementNS），不依赖任何 trusted-types 策略。
  for (const [q, name, policyOk] of [
    ["", "Trusted Types 页", true],
    // 这一页用 `trusted-types page-policy` 限定了允许的策略名：连 'default' 都建不出来。
    // 它堵的是「那就 createPolicy 绕过去」——装机必须完全不碰策略才能在这一页成立
    ["?names=1", "策略名被限定的 Trusted Types 页", false],
  ]) {
    await C.call("browser_navigate", { url: BASE + "/trusted-types" + q });
    await sleep(400);
    // 先确认这一页真的在强制执行，否则下面几条是空跑的绿线
    const pre = await C.call("browser_eval", {
      expression: "JSON.stringify({e: window.__ttEnforced, p: window.__ttPolicyOk})",
    });
    const PRE = JSON.parse(pre.value);
    check(`${name}：这一页确实在强制 Trusted Types（否则本组断言无效）`, PRE.e === true, pre.value);
    check(`${name}：策略路的通断符合预期（policyOk=${policyOk}）`, PRE.p === policyOk, pre.value);

    const ttProbe =
      "(() => { const h = document.getElementById('__aic_cursor__');" +
      " if (!h) return JSON.stringify({host:false, shield: !!window.__aicShieldOn});" +
      " const sr = h.shadowRoot; if (!sr) return JSON.stringify({host:true, sr:false});" +
      " const g = sr.querySelector('.g'), w = sr.querySelector('.w'), sh = sr.querySelector('.sh');" +
      " const svg = sr.querySelector('svg.a'), p = svg && svg.querySelector('path');" +
      " return JSON.stringify({host:true, sr:true, shield: !!window.__aicShieldOn," +
      " glowOn: !!(g && g.classList.contains('on') && getComputedStyle(g).display === 'block')," +
      " shieldEl: !!sh, w: !!w, svgNS: svg && svg.namespaceURI, pathNS: p && p.namespaceURI," +
      " svgW: svg ? svg.getBoundingClientRect().width : 0}); })()";
    const T = JSON.parse((await C.call("browser_eval", { expression: ttProbe })).value);
    check(`${name}：遮蔽宿主装上了`, T.host === true && T.sr === true, JSON.stringify(T));
    check(`${name}：光晕亮着`, T.glowOn === true, JSON.stringify(T));
    check(`${name}：输入护盾装上了`, T.shield === true, JSON.stringify(T));
    check(`${name}：护盾提示与光标节点都在`, T.shieldEl === true && T.w === true, JSON.stringify(T));
    // 箭头必须真的是 SVG 命名空间的元素：createElement("svg") 建出来的是 HTML 同名
    // 元素，查得到、也有 class，但根本不渲染——宽度是 0，看着「装上了」其实没有箭头
    check(
      `${name}：箭头是真 SVG（命名空间对、量得出宽度）`,
      T.svgNS === "http://www.w3.org/2000/svg" && T.pathNS === "http://www.w3.org/2000/svg" && T.svgW > 0,
      JSON.stringify(T)
    );

    // 尖端精度在这一页也要成立：换了建法之后 svg/path 的属性要是漏了一个
    // （viewBox、width、height），上面的存在性断言照样绿，而箭头指偏了没人知道
    const tt = await tipAt(120, 160);
    check(`${name}：箭头尖端照样落在点击坐标上`, !tt.err && near(tt.dx) && near(tt.dy), JSON.stringify(tt));
  }

  C.kill(); // 标签页留给第 14 节的 close_all
}

// ---------------------------------------------------------------------------
// 10f. 交互人体工学：ref 保鲜、滚不进去的分型、等一个 JS 条件、大结果不截断。
// 这四条都来自真实用户用完之后的反馈，每一条都先在真浏览器上复现过再修的。
// 断言一律看**页面实际状态**（#log），不看工具返回值。
// ---------------------------------------------------------------------------
section("10f. 交互人体工学（ref 保鲜 / offscreen 分型 / 等条件 / 大结果）");
{
  const E = client("e2e-ergo");
  await E.init();
  await E.call("browser_new_tab", { url: BASE + "/ergo", label: "E2E 人体工学" });
  const eLog = async () => (await E.call("browser_eval", { expression: "document.getElementById('log').textContent" })).value;
  const eReset = async () => {
    await E.call("browser_eval", { expression: "window.aicReset()" });
    // 等页面**真的**停下来，别把前置条件押在传输延迟上。
    //
    // 这一页整页是 scroll-behavior:smooth，而已经在跑的平滑滚动打不断（见交接简报
    // 第五节第 1 条）：aicReset 里的 scrollTo(0,0) 只是又下了一道指令，前一个动画
    // 还在跑。原来这里只 sleep 120ms，够不够全看后面每次调用有多慢——桌面模式
    // （socket + native messaging + SW）慢，正好等到了；CDP 模式（工具层在同进程）
    // 快，于是页面还在动就开始点，「本该报 clipped 的元素」被 resolve 的
    // scrollIntoView 连内层容器一起滚了出来，断言就红了。
    // 判据要求 scrollY 连着两次都是 0，一次为 0 可能只是动画路过。
    await E.call("browser_wait_for", {
      js: "(() => { const y = scrollY; const was = window.__aicSettled; window.__aicSettled = y; return y === 0 && was === 0; })()",
      timeoutMs: 4000,
      pollMs: 60,
    }).catch(() => {});
    await sleep(120);
  };
  const nameRef = (pg, n) => ((pg.elements || []).find((e) => (e.name || "") === n) || {}).ref;

  // ---- ref 保鲜：滚动/点击不该让 ref 失效，重读也不该让它改指别人 ----
  const p0 = await E.call("browser_read_page", { maxElements: 400 });
  const rMore = nameRef(p0, "See more");
  const rAddFirst = nameRef(p0, "往最前面插一个按钮");
  const rDeep = nameRef(p0, "平滑滚动页面深处的按钮");
  check("人体工学测试页读到了各区块", !!rMore && !!rAddFirst && !!rDeep, JSON.stringify((p0.elements || []).map((e) => e.name)));

  const lite = await E.call("browser_read_page", { maxElements: 400, maxText: 0 });
  check("maxText:0 真的不返回正文", (lite.text || "") === "" && (p0.text || "").length > 0, `默认 ${(p0.text || "").length} 字符 / maxText:0 ${(lite.text || "").length} 字符`);
  const rr = await E.call("browser_refresh_refs", {});
  check("refresh_refs 只给元素表，不给正文", rr.text === undefined && (rr.elements || []).length > 0, JSON.stringify(Object.keys(rr)));
  check(
    "refresh_refs 给出的 ref 与 read_page 完全一致",
    JSON.stringify((rr.elements || []).map((e) => e.ref)) === JSON.stringify((p0.elements || []).map((e) => e.ref)),
    JSON.stringify((rr.elements || []).map((e) => e.ref)).slice(0, 120)
  );

  // 滚动之后旧 ref 还能用（用户以为「滚动会让 ref 过期」，实际不会）。
  // 这里用 eval 制造滚动而不是 browser_scroll：browser_scroll 下发的是 CDP mouseWheel，
  // 而 CDP 的鼠标事件要等渲染帧才回执，标签页不产帧的环境里会一直挂到超时。
  // 这一条要断言的是「页面滚过之后 ref 还有效」，用什么方式把页面滚起来无关紧要。
  // 这一段是真机（Chrome 150）上抓到的那个 bug 的回归，必须重复几次才有意义：
  // 页面 scroll-behavior:smooth，来回滚一下让平滑滚动**正在跑**的时候点。
  // 旧代码在这里 15 次里 14 次「工具报成功、页面根本没反应」——
  // click 事件确实合成了，但 mousedown 打在垫片 <div> 上，因为坐标在下发前就过期了。
  {
    let landed = 0;
    let silent = 0;
    let errs = 0;
    let verified = 0;
    for (let i = 0; i < 5; i++) {
      await eReset();
      await E.call("browser_eval", { expression: "scrollTo(0, 1200); 1" });
      await sleep(150);
      await E.call("browser_eval", { expression: "scrollTo(0, 0); 1" });
      await sleep(150);
      const r = await E.expectFail("browser_click", { ref: rDeep });
      const lg = await eLog();
      if (r) errs++;
      else if (lg === "btn-deep-clicked") landed++;
      else silent++;
    }
    check("平滑滚动进行中点击：5 次全部真的点到了", landed === 5, `真点到 ${landed} / 报错 ${errs} / 静默做错 ${silent}`);
    check("平滑滚动进行中点击：一次静默做错都没有", silent === 0, `静默做错 ${silent} 次`);
    // 顺带确认「下发那一刻的命中校验」真的在跑，而不是一路 unknown 白挂着
    await eReset();
    const one = await E.call("browser_click", { ref: rDeep });
    verified = one.verified === "hit" ? 1 : 0;
    check("按 ref 点击会做下发时校验并确认打中了目标", verified === 1, JSON.stringify(one));
    check("滚动来回之后旧 ref 照样点得到", (await eLog()) === "btn-deep-clicked", await eLog());
  }

  // 页面顶部插进来一个新元素：老做法会让所有编号整体位移一格，旧 ref 就指到别人身上了
  await eReset();
  await E.call("browser_click", { ref: rAddFirst });
  await sleep(200);
  const p1 = await E.call("browser_refresh_refs", { maxElements: 400 });
  check("插入新元素后旧 ref 编号没变", nameRef(p1, "See more") === rMore, `${nameRef(p1, "See more")} vs ${rMore}`);
  check("新元素拿到的是新号", !!nameRef(p1, "插队的按钮") && nameRef(p1, "插队的按钮") !== rMore, nameRef(p1, "插队的按钮"));
  await eReset();
  await E.call("browser_click", { ref: rMore });
  await sleep(200);
  const moreText = await E.call("browser_eval", { expression: "document.getElementById('more').textContent" });
  check("旧 ref 点到的还是原来那个元素（不是插队进来的那个）", moreText.value === "See less", `${moreText.value} / ${await eLog()}`);
  await E.call("browser_click", { ref: rMore }); // 收回去

  // 迟到出现的元素：旧 ref 不受影响，新元素靠 refresh_refs 拿号
  await eReset();
  await E.call("browser_click", { ref: nameRef(p1, "3 秒后追加一个按钮") });
  await E.call("browser_wait_for", { js: "!!document.getElementById('late-btn')", timeoutMs: 8000, pollMs: 100 });
  const p2 = await E.call("browser_refresh_refs", { maxElements: 400 });
  const rLate = nameRef(p2, "迟到的按钮");
  check("refresh_refs 能给迟到出现的元素拿到 ref", !!rLate, JSON.stringify((p2.elements || []).map((e) => e.name)).slice(0, 300));
  await eReset();
  await E.call("browser_click", { ref: rLate });
  check("迟到元素的 ref 真的点得到", (await eLog()) === "late-clicked", await eLog());

  // ---- 痛点2：scroll-behavior:smooth 的页面，折叠线以下的元素必须点得到 ----
  // 默认的 scrollIntoView 在这种页面上是**动画**的，调用后立刻量到的还是旧坐标，
  // 于是整页下半部分全部误报 offscreen。这一条守住 behavior:"instant"。
  await eReset();
  const rDeeper = nameRef(p0, "更深处的按钮");
  await E.call("browser_click", { ref: rDeeper });
  check("平滑滚动页面上，视口外的元素能自动滚进来点到", (await eLog()) === "btn-deeper-clicked", await eLog());

  // ---- 滚不进去的几种情况，报错必须分型 ----
  await eReset();
  const eClip = await E.expectFail("browser_click", { ref: nameRef(p0, "被裁掉的按钮") });
  check("被 overflow:clip 容器裁掉时报 clipped", /不可操作（clipped）/.test(eClip || ""), eClip);
  check("clipped 报错点名了那个容器", /clipcage/.test(eClip || ""), eClip);
  check("clipped 报错说清那个容器滚不动、要换入口", /滚不动|换个入口/.test(eClip || ""), eClip);
  check("clipped 时页面确实没被误点", (await eLog()) === "未触发", await eLog());

  await eReset();
  // 内层滚动容器里的元素：**自动滚出来并点到**（0.25.0 起统一成这个行为）。
  //
  // 以前这里断言的是「拦下来，让模型自己去滚那个容器」。但那条只在元素矩形恰好落在
  // 视口内时才成立：矩形一旦掉到折线以下，resolve 为了把它弄进视口会调 scrollIntoView，
  // 而 scrollIntoView 本来就把**所有可滚祖先**一起滚（实测把 #scrollcage 从 0 滚到 365），
  // 于是同一个操作在两种几何下结论相反——按钮在第几像素，取决于视口高度和前面几步
  // 往页面里插了多少东西。既然「自动滚开」已经是多数真实场景下的既有行为，就统一到它，
  // 报错只留给「滚过了还是露不出来」。安全网是 clickVerified（下发那一刻确认事件
  // 真落在目标身上），虚拟滚动把节点换掉照样会被抓出来。
  const okScroll = await E.expectFail("browser_click", { ref: nameRef(p0, "容器里的按钮") });
  check("内层滚动容器里的元素会被自动滚出来并点到", okScroll === null && (await eLog()) === "btn-scroll-clicked", `${okScroll} / ${await eLog()}`);
  const cageTop = await E.call("browser_eval", { expression: "document.getElementById('scrollcage').scrollTop" });
  check("而且是真的滚了那个容器（不是把页面滚了了事）", Number(cageTop.value) > 0, `scrollTop=${cageTop.value}`);
  // overflow:clip 那个容器仍然要拦下来——「滚不动的」和「能滚的」必须分开报
  await eReset();
  const eStillClip = await E.expectFail("browser_click", { ref: nameRef(p0, "被裁掉的按钮") });
  check("滚不动的裁剪容器仍然拦得下", /不可操作（clipped）/.test(eStillClip || ""), eStillClip);
  // 反证：把容器滚到位之后照样点得到（这条以前是「建议不是空话」，现在是回归护栏）
  {
    await E.call("browser_eval", { expression: "document.getElementById('scrollcage').scrollTop = 420; 1" });
    await sleep(200);
    const ok = await E.expectFail("browser_click", { ref: nameRef(p0, "容器里的按钮") });
    check("把那个容器滚一下就真的点得到了（反证建议是对的）", ok === null && (await eLog()) === "btn-scroll-clicked", `${ok} / ${await eLog()}`);
  }

  await eReset();
  const eFixed = await E.expectFail("browser_click", { ref: nameRef(p0, "抽屉里的按钮") });
  check("视口外的 position:fixed 元素报 offscreen", /不可操作（offscreen）/.test(eFixed || ""), eFixed);
  check("并说清它不跟随滚动、滚多少都没用", /position:fixed/.test(eFixed || "") && /滚多少都没用/.test(eFixed || ""), eFixed);
  check("fixed 场景下页面确实没被误点", (await eLog()) === "未触发", await eLog());

  // ---- 竞态：页面正在长距离平滑滚动时点击，绝不允许「报成功、做错事」 ----
  // 这一条断的是页面实际状态：只要工具报成功，页面就必须真的是那个按钮被点了。
  {
    let silent = 0;
    let okCount = 0;
    let refused = 0;
    for (let i = 0; i < 5; i++) {
      await eReset();
      await E.call("browser_click", { ref: nameRef(p0, "开始长距离平滑滚动") });
      const r = await E.expectFail("browser_click", { ref: rDeeper });
      await sleep(300);
      const lg = await eLog();
      if (r) refused++;
      else if (lg === "btn-deeper-clicked") okCount++;
      else silent++;
    }
    check(
      "滚动中点击：报成功就一定真的点对了（绝不静默做错事）",
      silent === 0,
      `正确 ${okCount} / 明确报错 ${refused} / 静默做错 ${silent}`
    );
    check("滚动中点击：绝大多数情况仍然能点到，不是一律拒绝", okCount >= 4, `正确 ${okCount}/5`);
  }

  // ---- 痛点3：等一个 JS 表达式为真 ----
  // aicReset 会把折叠区块复位成「See more + 短正文」，所以下面这一下点击
  // 一定是展开方向，不受前面任何一步的影响
  await eReset();
  await E.call("browser_click", { ref: rMore });
  const w1 = await E.call("browser_wait_for", { js: "document.getElementById('grow').textContent.length > 500", timeoutMs: 8000, pollMs: 50 });
  check("js 条件：等文字长度够了", w1.matched === true && w1.jsValue === true, JSON.stringify(w1));
  await E.call("browser_click", { ref: rMore });
  const w2 = await E.call("browser_wait_for", { js: "document.getElementById('more').textContent.trim() === 'See more'", timeoutMs: 8000, pollMs: 50 });
  check("js 条件：等按钮文案变回来", w2.matched === true, JSON.stringify(w2));

  // 元素还不存在时表达式必然抛异常，那必须算「还没满足」继续等，否则这个参数根本没法用
  await E.call("browser_eval", { expression: "(()=>{const z=document.getElementById('late-btn'); if(z) z.remove(); return 1})()" });
  const p3 = await E.call("browser_refresh_refs", { maxElements: 400 });
  await E.call("browser_click", { ref: nameRef(p3, "3 秒后追加一个按钮") });
  const w3 = await E.call("browser_wait_for", { js: "document.getElementById('late-btn').textContent.length > 0", timeoutMs: 8000, pollMs: 100 });
  check("js 条件：求值抛异常算「还没满足」，继续轮询到元素出现", w3.matched === true && w3.evals > 1, JSON.stringify(w3));

  const eAlways = await E.expectFail("browser_wait_for", { js: "document.getElementById('根本没有这个').textContent", timeoutMs: 900, pollMs: 100 });
  check("js 一路抛异常到超时：报错带上异常原文", /每一次都抛异常/.test(eAlways || "") && /TypeError|null/.test(eAlways || ""), eAlways);
  const eFalsy = await E.expectFail("browser_wait_for", { js: "1 === 2", timeoutMs: 900, pollMs: 100 });
  check("js 一直是假值：报错带上最后一次的实际返回值", /最后一次返回：false/.test(eFalsy || ""), eFalsy);
  const eNoCond = await E.expectFail("browser_wait_for", {});
  check("一个条件都不给时报错，而不是立刻假装成功", /至少要给一个条件/.test(eNoCond || ""), eNoCond);

  // ---- 痛点4：eval 的大结果，这条链路一个字符都不该截 ----
  for (const n of [10_000, 1_000_000, 8_000_000]) {
    const t0 = Date.now();
    const r = await E.call("browser_eval", { expression: `window.aicBigString(${n})` });
    const ms = Date.now() - t0;
    check(
      `eval 返回 ${n} 字符原样到达（${ms}ms）`,
      typeof r.value === "string" && r.value.length === n && r.valueLength === n,
      `拿到 ${typeof r.value === "string" ? r.value.length : typeof r.value} / valueLength=${r.valueLength}`
    );
  }
  {
    const part = await E.call("browser_eval", { expression: "window.aicBigString(100000)", offset: 99990, length: 50 });
    check("offset/length 能分块取超长结果", part.value.length === 10 && part.valueLength === 100000 && part.hasMore === false, JSON.stringify({ n: part.value.length, total: part.valueLength, more: part.hasMore }));
    const head = await E.call("browser_eval", { expression: "window.aicBigString(100000)", length: 20 });
    check("分块时如实报告还有更多", head.value.length === 20 && head.hasMore === true, JSON.stringify({ n: head.value.length, more: head.hasMore }));
    const node = await E.call("browser_eval", { expression: "document.body" });
    check("返回 DOM 节点变成空对象时点破原因", /空对象/.test(node.hint || ""), JSON.stringify(node).slice(0, 160));
    const circ = await E.expectFail("browser_eval", { expression: "window" });
    check("返回值序列化不了时给出可照做的替代写法", /没法序列化/.test(circ || "") && /map/.test(circ || ""), circ);
  }

  // 全程不抢前台
  const est = await E.call("browser_status");
  const elst = await E.call("browser_tabs_list");
  const eme = (elst.tabs || []).find((t) => t.tabId === est.target?.tabId);
  check("人体工学这一整段全程没把标签页抢到前台", eme && eme.active === false, JSON.stringify(eme));

  E.kill(); // 标签页留给第 14 节的 close_all 一起清
}

// ---------------------------------------------------------------------------
// 正文分页：断的是「照着 textHint 一趟趟读下来，拼出来的东西等于页面上真有的东西」。
// 旧实现在这里静默丢内容：各帧文本先拼起来、最后 slice(0, maxTx) 一刀切，而 textHint
// 里的「这次给了 N 个」是切**之前**的长度（实测顶层 1646 字符 + 同样长的 iframe、
// maxText:1000 时报 2056），照那个数续读就一步跨过 1056 个从没给过的字符。
// 判据取自页面自己（eval 拿 innerText），不是工具的自述——工具的自述正是当初骗人的那个。
// ---------------------------------------------------------------------------
section("10n. 正文分页：续读拼得回原文，多帧不静默丢字");
{
  const X = client("e2e-text-pager");
  await X.init();
  await X.call("browser_new_tab", { url: BASE + "/text-pager", label: "E2E 正文分页" });
  const topText = (
    await X.call("browser_eval", {
      expression: "document.body.innerText.replace(/\\n{3,}/g,'\\n\\n').trim()",
    })
  ).value;
  const frameText = (
    await X.call("browser_eval", {
      expression:
        "document.getElementById('vis').contentDocument.body.innerText.replace(/\\n{3,}/g,'\\n\\n').trim()",
    })
  ).value;
  check("测试页顶层正文够长（够切好几趟）", topText.length > 2500, String(topText.length));

  // ---- 照着 textHint 一趟趟读，拼回顶层正文 ----
  const CAP = 800;
  let off = 0;
  let joined = "";
  let rounds = 0;
  let last = null;
  while (rounds++ < 20) {
    const r = await X.call("browser_read_page", { maxElements: 0, maxText: CAP, textOffset: off });
    last = r;
    check(`第 ${rounds} 趟返回的正文不超过 maxText`, (r.text || "").length <= CAP, String((r.text || "").length));
    const seg = (r.text || "").split("\n\n--- iframe ")[0];
    joined += seg;
    if (!r.textTruncated) break;
    const m = /textOffset 设成 (\d+)/.exec(r.textHint || "");
    if (!m) break; // 顶层已给全、只剩 iframe 没给的那一趟：hint 里没有续读起点
    const next = Number(m[1]);
    if (next <= off) break;
    off = next;
  }
  check("按 textHint 续读能把顶层正文一字不漏拼回来", joined === topText, `拼出 ${joined.length} / 实际 ${topText.length}`);
  check("续读趟数合理（没在原地打转）", rounds <= 12, String(rounds));

  // ---- 多帧：装不下的 iframe 段要点名，不能默默切掉 ----
  const cut = await X.call("browser_read_page", { maxElements: 0, maxText: 900 });
  check("额度不够时 iframe 正文一个字都不混进来", !(cut.text || "").includes("VISIBLEFRAMEMARK"), (cut.text || "").slice(-80));
  check("并且在 textHint 里点名是哪一帧没给", /iframe f\d+/.test(cut.textHint || ""), cut.textHint);
  check("textTotal 是顶层帧的总长（textOffset 索引的就是它）", cut.textTotal === topText.length, `${cut.textTotal} vs ${topText.length}`);

  const roomy = await X.call("browser_read_page", { maxElements: 0, maxText: 60000 });
  check("额度够时 iframe 正文照常附在后面", (roomy.text || "").includes(frameText), String((roomy.text || "").length));
  check("给全了就不再标截断", roomy.textTruncated === false, JSON.stringify({ t: roomy.textTruncated, h: roomy.textHint }));
  check("隐藏 iframe 里的文字一个字都不出现", !(roomy.text || "").includes("HIDDENFRAMEMARK"), String((roomy.text || "").length));

  // ---- maxElements:0 = 只要正文，与 maxText:0 对称 ----
  check("maxElements:0 不返回元素表", (roomy.elements || []).length === 0, JSON.stringify((roomy.elements || []).length));
  check("maxElements:0 仍报出整页元素总数", roomy.elementsTotal >= 2, String(roomy.elementsTotal));
  check("自己说不要就不算被截断", roomy.elementsTruncated === false, String(roomy.elementsTruncated));
  const withEl = await X.call("browser_read_page", { maxText: 0 });
  check("正常读一趟元素表照旧在", (withEl.elements || []).length >= 2, String((withEl.elements || []).length));

  // ---- 可访问名一律截到 120（Google 搜索页实测拿到过上百字符的 aria-label）----
  const names = (withEl.elements || []).map((e) => e.name || "");
  check("超长 aria-label 被截到 120", names.some((n) => n.length === 120), JSON.stringify(names.map((n) => n.length)));
  check("没有任何一个可访问名超过 120", names.every((n) => n.length <= 120), JSON.stringify(names.map((n) => n.length)));

  X.kill(); // 标签页留给第 14 节的 close_all 一起清
}

section("10g. 0.15.0 新增：find / hover / batch / 网络层三条坑");
{
  const G = client("e2e-adopt");
  await G.init();
  await G.call("browser_new_tab", { url: BASE + "/adopt", label: "E2E 能力采纳" });

  // ---- find：够得到 read_page 上限之外的元素 ----
  const page = await G.call("browser_read_page", { maxText: 0 });
  const inTable = (pg, n) => (pg.elements || []).some((e) => (e.name || "") === n);
  check("前提：目标确实超出了 read_page 默认上限", page.elementsTruncated === true && !inTable(page, "深处的应用筛选"), `${(page.elements || []).length}/${page.elementsTotal}`);
  const found = await G.call("browser_find", { query: "深处的应用筛选" });
  check("find 找得到上限之外的元素", found.matches?.[0]?.name === "深处的应用筛选", JSON.stringify(found.matches?.slice(0, 2)));
  check("find 只回少量候选，不倾倒整页", (found.matches || []).length <= 8, `${(found.matches || []).length} 个`);
  check("find 给的是 CDP 句柄", /^ref_b\d+$/.test(found.matches[0].ref || ""), found.matches[0].ref);
  const deepClick = await G.call("browser_click", { ref: found.matches[0].ref });
  check("find 给的 ref 在真浏览器里真的点得动", /深处的应用筛选/.test(deepClick.clicked || "") && deepClick.verified === "hit", JSON.stringify(deepClick).slice(0, 160));
  const missFind = await G.call("browser_find", { query: "页面右下角那个绿色的圆形按钮" });
  check("匹配不上时说清它是文字匹配", missFind.matched === 0 && /文字匹配|真实出现的字样/.test(missFind.note || ""), missFind.note);

  // ---- hover：纯 CSS 驱动的下拉，合成事件打不开它 ----
  const before = await G.call("browser_eval", { expression: "getComputedStyle(document.getElementById('menu-panel')).display" });
  check("前提：悬停菜单一开始是收起的", before.value === "none", JSON.stringify(before.value));
  const synth = await G.call("browser_eval", {
    expression: "document.getElementById('menu-trigger').dispatchEvent(new MouseEvent('mouseover',{bubbles:true})); getComputedStyle(document.getElementById('menu-panel')).display",
  });
  check("前提：eval 派发的合成 mouseover 打不开纯 CSS 菜单", synth.value === "none", JSON.stringify(synth.value));
  const hov = await G.call("browser_hover", { selector: "#menu-trigger" });
  const opened = await G.call("browser_eval", { expression: "getComputedStyle(document.getElementById('menu-panel')).display" });
  check("hover 真的把 :hover 菜单打开了", opened.value === "block", `${JSON.stringify(opened.value)} / ${JSON.stringify(hov).slice(0, 120)}`);
  const hovRefs = await G.call("browser_refresh_refs", { container: "#menu-panel" });
  check("悬停出来的元素拿得到 ref", (hovRefs.elements || []).some((e) => (e.name || "").includes("悬停才出现")), JSON.stringify((hovRefs.elements || []).map((e) => e.name)));

  // ---- 快照层挡凭据 ----
  const snap = await G.call("browser_read_page", { maxText: 0, maxElements: 400 });
  const dump = JSON.stringify(snap);
  check("卡号/CVV/密码都没进快照", !dump.includes("4111111111111111") && !dump.includes("hunter2") && !/"value":"321"/.test(dump), dump.slice(0, 200));
  check("普通地址照常给出（没挡过头）", dump.includes("北京市朝阳区"));
  check("挡掉的字段仍看得出填过了", (snap.elements || []).some((e) => /已填写/.test(e.valueRedacted || "")), JSON.stringify((snap.elements || []).filter((e) => e.valueRedacted)));

  // ---- batch：一串动作一次跑完，每步都走完整校验 ----
  const findRef = async (q) => (await G.call("browser_find", { query: q })).matches[0].ref;
  const who = await findRef("姓名");
  const tel = await findRef("手机号");
  const bat = await G.call("browser_batch", {
    steps: [
      { tool: "browser_type", args: { ref: who, text: "张三" } },
      { tool: "browser_type", args: { ref: tel, text: "13800000000" } },
      { tool: "browser_click", args: { selector: "#submitBtn" } },
      { tool: "browser_wait_for", args: { textContains: "提交成功" } },
    ],
  });
  check("batch 四步一次跑完", bat.ok === true && bat.ran === 4, JSON.stringify(bat).slice(0, 200));
  const done = await G.call("browser_eval", { expression: "document.getElementById('done').textContent" });
  check("batch 的每一步在真页面上都生效了", done.value === "提交成功 张三/13800000000", JSON.stringify(done.value));
  check("batch 里的点击照样做了点后验命中", bat.results?.[2]?.result?.verified === "hit", JSON.stringify(bat.results?.[2]?.result).slice(0, 160));

  const batFail = await G.call("browser_batch", {
    steps: [
      { tool: "browser_eval", args: { expression: "document.getElementById('done').textContent='被第一步改过'; 1" } },
      { tool: "browser_click", args: { selector: "#根本没有这个东西" } },
      { tool: "browser_eval", args: { expression: "document.getElementById('done').textContent='第三步不该跑到'; 1" } },
    ],
  });
  check("batch 中途失败时报出断在第几步", batFail.ok === false && batFail.failedAt === 2, JSON.stringify(batFail).slice(0, 200));
  const after = await G.call("browser_eval", { expression: "document.getElementById('done').textContent" });
  check("失败之后的步骤真的没有执行", after.value === "被第一步改过", JSON.stringify(after.value));

  // ---- 网络层：clear 之后 requestId 还查得到 ----
  await G.call("browser_network", { clear: true });
  await G.call("browser_click", { selector: "#hitApi" });
  const waited = await G.call("browser_network_wait", { urlContains: "/api/user" });
  // 两条路都算对：请求在调用前就跑完 → 回看命中；还在飞 → 等待命中。
  // 关键是**调用方不必抢在触发之前挂上**，这一条才是这个工具能不能用的分水岭
  check("点完再调 network_wait 也拿得到", waited.matched === true, JSON.stringify(waited).slice(0, 200));
  check("拿到的是这一次的请求（要么回看命中、要么等到它跑完）", waited.matchedBeforeCall === true || waited.waitedMs >= 0, JSON.stringify(waited).slice(0, 200));
  const listed = await G.call("browser_network", { type: "api", clear: true });
  const rid = (listed.requests || []).find((r) => r.url.includes("/api/user"))?.requestId;
  check("列表里有刚才那个请求", !!rid, JSON.stringify((listed.requests || []).map((r) => r.url)));
  const detail = await G.call("browser_request_detail", { requestId: rid });
  check("clear 之后拿 requestId 查详情不再扑空", (detail.responseBody || "").includes("user-payload-marker"), JSON.stringify(detail).slice(0, 200));
  const curl = await G.call("browser_as_curl", { requestId: rid });
  check("clear 之后 curl 导出也还查得到", /\/api\/user/.test(curl.curl || ""), (curl.curl || "").slice(0, 120));

  // ---- 零标签页时 navigate 自己开一页 ----
  const H = client("e2e-autotab");
  await H.init();
  const auto = await H.call("browser_navigate", { url: BASE + "/adopt" });
  check("零标签页时 navigate 自动开页", auto.autoOpened === true && !!auto.tabId, JSON.stringify(auto).slice(0, 160));
  const autoRead = await H.call("browser_read_page", { maxText: 200, maxElements: 5 });
  check("自动开的页真的能接着用", /能力采纳/.test(autoRead.title || ""), autoRead.title);
  // 这里**不能**关标签页：关掉一个会让 Chrome 把焦点转给相邻的那个，后面几节
  // 「全程没把标签页抢到前台」的断言就会偶发变红（第一次跑就是这么红的三条）。
  // 和 10d / 10f / 12c 一样，留给第 14 节的 close_all 一起清。
  H.kill();

  // ---- 截图 region ----
  if (!SKIP_SHOT) {
    const t = (await G.call("browser_find", { query: "调接口" })).matches[0];
    const full = await G.call("browser_screenshot", {});
    const zoom = await G.call("browser_screenshot", { region: { x: t.box[0], y: t.box[1], width: t.box[2], height: t.box[3] }, scale: 4 });
    check("region 截图能出图且比整屏小得多", zoom.bytes > 0 && zoom.bytes < full.bytes, `region ${zoom.bytes} / full ${full.bytes}`);
  }

  G.kill(); // 标签页留给第 14 节的 close_all 一起清
}

section("10h. CDP 寻址：穿帧、遮挡、以及它比注入式快多少");
{
  const C = client("e2e-cdp");
  await C.init();
  await C.call("browser_new_tab", { url: BASE + "/frames-hard", label: "E2E CDP 寻址" });

  // ---- 穿帧：performSearch 一次搜遍所有同进程帧 ----
  const inFrames = await C.call("browser_find", { query: "iframe 内的按钮" });
  const frameHits = (inFrames.matches || []).length;
  check("find 一次搜到多个 iframe 里的元素", frameHits >= 3, `${frameHits} 个：${JSON.stringify((inFrames.matches||[]).map(m=>m.name).slice(0,5))}`);

  // 真正的考验：跨源 iframe 里的元素，点下去要落在顶层页面的正确位置上。
  // 注入式那条路为此要做一整套 postMessage 身份握手才算得出坐标；
  // DOM.getContentQuads 直接就是顶层视口坐标
  const cross = (inFrames.matches || []).find((m) => (m.name || "").includes("dup"));
  if (cross) {
    const r = await C.call("browser_click", { ref: cross.ref });
    check("跨源 iframe 里的元素，CDP 路点得动且验得了命中", r.verified === "hit" && r.via === "cdp", JSON.stringify(r).slice(0, 180));
  } else {
    check("跨源 iframe 里的元素被 find 找到了", false, JSON.stringify((inFrames.matches||[]).map(m=>m.name)));
  }

  // ---- shadow DOM：performSearch 也穿 ----
  const S2 = client("e2e-cdp-shadow");
  await S2.init();
  await S2.call("browser_new_tab", { url: BASE + "/adopt", label: "E2E CDP shadow" });
  const sh = await S2.call("browser_find", { query: "影子里的确认" });
  check("find 穿进 shadow DOM", (sh.matches || []).some((m) => (m.name || "").includes("影子里的确认")), JSON.stringify((sh.matches||[]).map(m=>m.name)));
  const shClick = await S2.call("browser_click", { ref: sh.matches[0].ref });
  check("shadow DOM 里的元素也点得动", shClick.verified === "hit", JSON.stringify(shClick).slice(0, 160));

  // ---- 遮挡：getNodeForLocation 是穿帧的，外层遮罩压住跨源 iframe 也测得出来 ----
  const covered = await C.call("browser_find", { query: "#covered .in-frame, #covered" });
  const cov = await C.call("browser_find", { query: "iframe 内的按钮 covered" });
  if ((cov.matches || []).length) {
    const err = await C.expectFail("browser_click", { ref: cov.matches[0].ref });
    check("跨源 iframe 被外层遮罩压住时报 occluded", /不可操作（occluded）/.test(err || ""), err);
    check("并说出压住它的是谁", /<div/i.test(err || "") && /cover/.test(err || ""), err);
  } else {
    check("被遮住那一帧里的按钮也被 find 找到了", false, JSON.stringify(covered.matches));
  }

  // ---- OOPIF 是这条路的硬边界，必须说清楚而不是装作找不到 ----
  const oopif = await C.call("browser_find", { query: "iframe 内的按钮 oopif" });
  check("OOPIF 里的元素 CDP 路确实看不见", (oopif.matches || []).length === 0, JSON.stringify(oopif.matches));
  check("找不到时点名 OOPIF 这条边界并给出替代", /OOPIF/.test(oopif.note || "") && /read_page/.test(oopif.note || ""), oopif.note);
  const viaRead = await C.call("browser_read_page", { maxElements: 600, maxText: 0 });
  const oopifRef = (viaRead.elements || []).find((e) => (e.name || "").includes("oopif"));
  check("同一个元素 read_page 的注入式路仍够得着", !!oopifRef, JSON.stringify((viaRead.elements||[]).filter(e=>/oopif/.test(e.name||"")).map(e=>e.ref)));
  if (oopifRef) {
    const r = await C.call("browser_click", { ref: oopifRef.ref });
    check("OOPIF 里的元素靠注入式那条路照样点得动", /oopif/.test(r.clicked || ""), JSON.stringify(r).slice(0, 160));
  }

  // ---- 便宜多少：**数往返，不掐表** ----
  //
  // 这里原来是拿墙钟比的：两条路交替各跑 7 次、比中位数（后来改成比配对胜负）。
  // 它在同机跑着别的 e2e / npm test 时**稳定翻车**——两组样本大幅重叠，谁在前全看
  // 负载尖峰落在谁头上（实测一轮 CDP 只赢 2/7，另一轮 3/7，而两条路的实现都没动）。
  // 记忆 no-wallclock-ratio-asserts-in-ci 记的正是这条教训：墙钟比例断言连「线性
  // 实现」都能抖出 20~25 倍，它证明不了任何事，只会周期性地把绿变成红。
  //
  // 而这条断言真正要钉住的从来不是「快多少毫秒」，是**两条路各花几次过桥往返**：
  //   · ref_b（CDP 寻址）：坐标是 CDP 自己算的，**一次注入都不做**；
  //   · ref_N（注入寻址）：每次都要 chrome.scripting.executeScript 进页面查 ref 表。
  // 那是个与负载无关的整数，桥接侧有确定性记账（见 chrome-shim.mjs 的 counters，
  // 经 browser_status 的 bridge.counters 暴露，只在 DEV + CLI 模式 + socket 主那一侧有）。
  // 变异验证过：在 CDP 点击路上人为多加一次 executeScript，「不做任何注入」当场变红。
  //
  // 拿不到计数器时（桌面模式、或 A 不是 socket 的主）这几条如实跳过——宁可少测一条，
  // 也不要一条按机器心情决定颜色的断言。
  const P = client("e2e-cdp-perf");
  await P.init();
  await P.call("browser_new_tab", { url: BASE + "/adopt", label: "E2E 寻址耗时" });
  const pg = await P.call("browser_read_page", { maxElements: 400, maxText: 0 });
  const injRef = (pg.elements || []).find((e) => (e.name || "") === "调接口")?.ref;
  const cdpRef = (await P.call("browser_find", { query: "调接口" })).matches[0].ref;

  // 计数器要用 **A** 去读：它是本轮第一个起来的客户端，也就是 socket 的主，
  // 工具层和计数器都在那一侧（从会话的 browser_status 是在自己进程里补字段的，问不到）。
  const readCounters = async () => {
    try {
      return (await A.call("browser_status"))?.bridge?.counters || null;
    } catch {
      return null;
    }
  };
  /** 跑一次 fn，返回它花掉的往返数。读计数器这两下自己不发 CDP 命令，不污染差值 */
  const costOf = async (fn) => {
    const a = await readCounters();
    if (!a) return null;
    await fn();
    const b = await readCounters();
    if (!b) return null;
    return { cdp: b.cdpCommands - a.cdpCommands, inj: b.injections - a.injections };
  };

  const cFind = await costOf(() => P.call("browser_find", { query: "调接口" }));
  if (!cFind) {
    console.log("      \x1b[33m注\x1b[0m 桥接计数器不可用（桌面模式，或 A 不是 socket 的主）——寻址成本这几条跳过");
  } else {
    const cRead = await costOf(() => P.call("browser_read_page", { maxElements: 3000, maxText: 0 }));
    const cCdpClick = await costOf(() => P.call("browser_click", { ref: cdpRef }));
    const cInjClick = injRef ? await costOf(() => P.call("browser_click", { ref: injRef })) : null;
    console.log(`      定位：find(CDP) 往返 ${cFind.cdp} 次/注入 ${cFind.inj} 次  vs  read_page(注入扫 3000) 往返 ${cRead.cdp} 次/注入 ${cRead.inj} 次`);
    console.log(`      点击：ref_b(CDP) 往返 ${cCdpClick.cdp} 次/注入 ${cCdpClick.inj} 次  vs  ref_N(注入) 往返 ${cInjClick?.cdp} 次/注入 ${cInjClick?.inj} 次`);

    // 这条是两条路的**分界线本身**：CDP 寻址之所以便宜，就是因为它一次都不进页面。
    // 一旦哪天有人在这条路上顺手加了个 executeScript（查个属性、补个几何），
    // 这条断言当场红——而墙钟那版会把它淹在噪声里。
    check("CDP 定位（find）一次注入都不做", cFind.inj === 0, `注入了 ${cFind.inj} 次`);
    check("注入式定位（read_page）确实要进页面（对照组，证明这个计数器有分辨力）", cRead.inj > 0, `注入了 ${cRead.inj} 次`);
    // find 的开销与页面元素数无关（它按 CDP 的全页搜，不逐元素往返）：给个固定上限。
    // 30 是按实测留了几倍余量——能抓的退化（逐元素往返、退化成随页面涨）一律是
    // 几十上百倍起跳，不会卡在这个数附近。
    check("CDP 定位的往返数有固定上限，不随页面大小涨", cFind.cdp <= 30, `往返 ${cFind.cdp} 次`);
    if (cInjClick) {
      check("ref_b 点击一次注入都不做", cCdpClick.inj === 0, `注入了 ${cCdpClick.inj} 次`);
      check("ref_N 点击必须进页面查 ref 表（对照组）", cInjClick.inj > 0, `注入了 ${cInjClick.inj} 次`);
      // **不把两种往返加起来比大小。** 实测 ref_b 是 31 次 CDP + 0 次注入，
      // ref_N 是 15 次 CDP + 4 次注入——加起来 ref_b 反而"多"。那不是说 ref_b 更贵，
      // 是这两个数根本不同量纲：一次 executeScript 内部要给每个帧备好隔离世界再并发下发，
      // 一次 CDP 命令只是一趟管道往返。硬凑成一个和去比大小，就是在给一条本来
      // 说不出口的结论找数字背书——那和原来那条墙钟断言是同一种毛病。
      // 所以这里只钉两件确定的事：**分界线**（上面那两条：谁进页面、谁不进），
      // 和 **ref_b 这条路的固定上限**（下面这条）。
      // 50 是按实测 31 留了六成余量：这条能抓的退化（逐元素往返、每次点击重扫全页）
      // 一律是好几倍起跳，不会卡在这个数附近。
      check("ref_b 点击的往返数有固定上限（不逐元素往返）", cCdpClick.cdp <= 50, `往返 ${cCdpClick.cdp} 次`);
    }
  }

  C.kill(); S2.kill(); P.kill(); // 标签页留给第 14 节的 close_all 一起清
}

section("10m. 模态浮层：activeDialog / dialogAppeared（真浏览器，真 shadow、真 iframe）");
{
  // 这一节要挡住的漏判：工具把页面交成一张**平的元素表**，而模态是一种交互状态。
  // 平铺列表表达不出「现在该跟谁交互」，调用方于是每次都得自己想起来去查，一旦
  // 没想起就接着去点底下那些点不动的元素。原型见 docs/问题-agent漏判模态弹窗.md。
  //
  // 这一节尤其要在**真浏览器**上跑：判定用的是 Chrome 自己的 AX 树（计算后的 role
  // + modal 属性）和 DOM.getTopLayerElements，那两样在 mock 里只能按实测真值表建模，
  // 「Chrome 真是这么答的吗」只有这里能回答。
  //
  // 断言一律落在**页面自己记下来的状态**（#modal-log、document.title）和
  // **拿返回值真去操作一遍的结果**上，不是「工具说它成功了」。
  const M = client("e2e-modals");
  await M.init();
  await M.call("browser_new_tab", { url: BASE + "/modals", label: "E2E 模态浮层" });
  const mlog = async () =>
    (await M.call("browser_eval", { expression: "document.getElementById('modal-log').textContent" })).value;
  const named = (p, n) => (p.elements || []).find((e) => e.role === "button" && (e.name || "").trim() === n);

  // ---- 加载态：iframe 里那个浮层要被认出来，cookie 横幅只能落到 others ----
  const p0 = await M.call("browser_read_page", { settleMs: 600, maxText: 0 });
  const d0 = p0.activeDialog;
  check("iframe 里的浮层认得出来（AX 树按帧问，主帧那棵看不见它）",
    !!d0 && /\/modal-frame$/.test(d0.frameUrl || "") && /^ref_b\d+$/.test(d0.ref || ""), JSON.stringify(d0));
  check("iframe 里的浮层标题取自它的 <h2>", d0?.title === "帧内的浮层", JSON.stringify(d0?.title));
  check("浏览器判定它是模态（aria-modal=true → AX modal=true）",
    (d0?.signals || []).some((x) => /AX modal=true/.test(x)), JSON.stringify(d0?.signals));
  check("同页那个 cookie 横幅只能落到 others",
    (d0?.others || []).some((o) => o.title === "Cookie 偏好"), JSON.stringify(d0?.others));
  check("cookie 横幅的置信度是低（浏览器说它 modal=false，而且只占一条）",
    (d0?.others || []).find((o) => o.title === "Cookie 偏好")?.confidence === "低", JSON.stringify(d0?.others));

  // ---- 把两个一开始就在的浮层关掉，回到「一个浮层都没有」 ----
  await M.call("browser_click", { ref: named(p0, "关闭横幅").ref });
  const inFrame = await M.call("browser_read_page", { container: "#fd", maxText: 0 });
  const frameClose = (inFrame.elements || []).find((e) => (e.name || "").trim() === "帧内关掉");
  const closedFrame = await M.call("browser_click", { ref: frameClose.ref });
  check("关掉最后一个浮层的那一下报 dialogDismissed", /关掉/.test(closedFrame.dialogDismissed || ""), JSON.stringify(closedFrame));
  check("帧内的关闭真的生效了（帧自己改了 title）",
    (await M.call("browser_eval", { expression: "document.getElementById('dlgframe').contentDocument.title" })).value ===
      "frame-dialog-closed",
    "帧的 title 没变成 frame-dialog-closed");
  const clean = await M.call("browser_read_page", { settleMs: 300, maxText: 0 });
  check("一个浮层都没有时不出现 activeDialog 字段（不许每页都报）", !("activeDialog" in clean), JSON.stringify(Object.keys(clean)));
  const plain = await M.call("browser_click", { ref: named(clean, "什么都不开的普通按钮").ref });
  check("不开浮层的点击也不出现任何浮层字段",
    !("activeDialog" in plain) && !("dialogAppeared" in plain) && !("dialogDismissed" in plain), JSON.stringify(Object.keys(plain)));
  check("这一下真的点到了（页面自己记下来了）", (await mlog()) === "plain-clicked", await mlog());

  // ---- 满屏浮层：点开的那一刻就要报，而且 container 是能直接用的 ----
  const opened = await M.call("browser_click", { ref: named(clean, "打开满屏浮层").ref });
  check("点开浮层的那一刻 click 就报 dialogAppeared", opened.dialogAppeared === true, JSON.stringify(opened));
  check("浮层确实开了（页面自己记下来了）", (await mlog()) === "sheet-opened", await mlog());
  const d1 = opened.activeDialog;
  check("click 返回里就带着 ref / 标题 / container", !!d1?.ref && !!d1?.container && d1?.title === "请选择你的偏好", JSON.stringify(d1));
  check("没有稳定 id 时 container 由 ARIA 属性推出来（用 DOM.querySelector 核对过唯一）",
    d1?.container === '[role="dialog"][aria-modal="true"]', JSON.stringify(d1?.container));
  // 这个浮层的角色挂在里面那个白盒子上（只占几个百分点），盖住整屏的是外面那层黑纱。
  // 早先要为此专门往上找固定定位祖先——现在不必了：浏览器直接说了它是模态
  check("角色挂在小盒子上也照样是高置信度（靠浏览器的判定，不靠面积反推）",
    d1?.confidence === "高" && (d1?.signals || []).some((s) => /AX modal=true/.test(s)), JSON.stringify(d1?.signals));
  check("整页滚动被锁住也报成一条依据", (d1?.signals || []).some((s) => /整页滚动被锁住/.test(s)), JSON.stringify(d1?.signals));
  // 滚动锁是页面级事实（这里是这个浮层锁的），不许顺手把落选的 cookie 横幅也抬一档
  const bannerNow = (d1?.others || []).find((o) => /Cookie/.test(o.title || ""));
  check("整页滚动锁不抬落选横幅的置信度", !bannerNow || bannerNow.confidence === "低", JSON.stringify(d1?.others));

  // 这是整个特性的落点：照着 container 重读 → 拿到浮层里的 ref → 真点得动。
  // 断言看的是**页面记下来的状态**，不是工具返回值
  const insideSheet = await M.call("browser_read_page", { container: d1.container, maxText: 0 });
  const sheetBtns = (insideSheet.elements || []).filter((e) => e.role === "button").map((e) => (e.name || "").trim());
  check("照 activeDialog.container 重读，浮层里的 6 个按钮全拿到",
    ["本地学生", "国际学生", "2026 年入学", "2027 年入学", "确认偏好", "取消"].every((n) => sheetBtns.includes(n)),
    JSON.stringify(sheetBtns));
  await M.call("browser_click", { ref: named(insideSheet, "本地学生").ref });
  check("用这条路拿到的 ref 真点得动（页面记下了 sheet-a-clicked）", (await mlog()) === "sheet-a-clicked", await mlog());

  // ---- 浮层开着时，底下的元素确实点不动：这正是漏判之后遇到的那句报错 ----
  const blocked = await M.expectFail("browser_click", { ref: named(clean, "浮层底下的按钮").ref });
  check("浮层开着时底下的按钮被拦下（漏判之后就是撞在这里）", /不可操作/.test(blocked || ""), blocked);
  check("底下那个按钮确实没被点到", (await mlog()) === "sheet-a-clicked", await mlog());

  // ---- 关掉浮层：dialogDismissed，且整页滚动解锁 ----
  const confirmed = await M.call("browser_click", { ref: named(insideSheet, "确认偏好").ref });
  check("关掉浮层的那一下报 dialogDismissed", /关掉/.test(confirmed.dialogDismissed || ""), JSON.stringify(confirmed));
  check("浮层真的关了（页面记下了 sheet-confirmed）", (await mlog()) === "sheet-confirmed", await mlog());
  check("整页滚动解锁了",
    (await M.call("browser_eval", { expression: "getComputedStyle(document.body).overflow" })).value !== "hidden",
    "body 还是 overflow:hidden");

  // ---- 原生 <dialog> + showModal()：唯一能被 :modal 认出来的形态 ----
  const p2 = await M.call("browser_read_page", { settleMs: 300, maxText: 0 });
  const nativeOpen = await M.call("browser_click", { ref: named(p2, "打开原生 dialog").ref });
  check("原生 dialog 也报 dialogAppeared", nativeOpen.dialogAppeared === true, JSON.stringify(nativeOpen));
  check("showModal() 开的在顶层图层里（DOM.getTopLayerElements 说的）",
    (nativeOpen.activeDialog?.signals || []).some((s) => /顶层图层/.test(s)), JSON.stringify(nativeOpen.activeDialog?.signals));
  check("浏览器也判定它是模态", (nativeOpen.activeDialog?.signals || []).some((s) => /AX modal=true/.test(s)), JSON.stringify(nativeOpen.activeDialog?.signals));
  // <dialog> 上没有 role 属性，角色是标签隐含的——自己读 role 属性会漏掉，AX 给的是计算后的
  check("计算后的 role 认得出 <dialog> 的隐式角色", nativeOpen.activeDialog?.role === "dialog", JSON.stringify(nativeOpen.activeDialog?.role));
  check("有 id 就用 id 当 container", nativeOpen.activeDialog?.container === "#native", nativeOpen.activeDialog?.container);
  const insideNative = await M.call("browser_read_page", { container: "#native", maxText: 0 });
  await M.call("browser_click", { ref: (insideNative.elements || []).find((e) => (e.name || "").trim() === "原生确认").ref });
  check("原生 dialog 里的按钮点得动", (await mlog()) === "native-ok-clicked", await mlog());
  await M.call("browser_click", { ref: (insideNative.elements || []).find((e) => (e.name || "").trim() === "关掉").ref });
  check("原生 dialog 关掉了", (await mlog()) === "native-closed", await mlog());

  // ---- shadow DOM 里的浮层：认得出，但 container 够不着，必须如实说 ----
  const p3 = await M.call("browser_read_page", { settleMs: 300, maxText: 0 });
  const shadowOpen = await M.call("browser_click", { ref: named(p3, "打开影子里的浮层").ref });
  check("shadow DOM 里的浮层也报得出来（AX 树穿影子）", !!shadowOpen.activeDialog, JSON.stringify(shadowOpen));
  check("影子里的也拿得到浏览器的模态判定",
    (shadowOpen.activeDialog?.signals || []).some((s) => /AX modal=true/.test(s)), JSON.stringify(shadowOpen.activeDialog?.signals));
  check("影子里的浮层不给 container（给了就会指错）", shadowOpen.activeDialog?.container === undefined, JSON.stringify(shadowOpen.activeDialog?.container));
  check("提示改说 find / 元素表里的 ref",
    /shadow DOM/.test(shadowOpen.activeDialog?.hint || "") && /browser_find/.test(shadowOpen.activeDialog?.hint || ""),
    shadowOpen.activeDialog?.hint);
  // 说了用 find 就得真能用 find 够到里面的控件
  const shf = await M.call("browser_find", { query: "影子里的确认" });
  check("按提示改用 find 真能够到影子浮层里的控件", (shf.matches || []).length > 0, JSON.stringify((shf.matches || []).map((m) => m.name)));
  await M.call("browser_click", { ref: shf.matches[0].ref });
  check("点得动（页面记下了 shadow-modal-ok-clicked）", (await mlog()) === "shadow-modal-ok-clicked", await mlog());

  // ---- 一直藏着的浮层壳子从头到尾都不许被报出来 ----
  const everySignal = JSON.stringify([d0, d1, nativeOpen.activeDialog, shadowOpen.activeDialog]);
  check("display:none 的浮层壳子一次都没被报出来", !/不该被看见的浮层/.test(everySignal), everySignal.slice(0, 200));

  // ---- 跨进程 iframe（OOPIF）里的浮层：0.27.0 起也扫得到 ----
  //
  // 这一段以前是一条**边界断言**（「够不着就别装作看得见」）。它挡住的是漏报，但漏的
  // 恰恰是最要紧的那一类：跨站 cookie 同意平台、支付/3DS 确认框全是 OOPIF。现在能力补上了，
  // 断言跟着翻成正面的——而且必须一路验到「拿这个 ref 真能操作」，不是只看字段冒出来了。
  const O = client("e2e-modals-oopif");
  await O.init();
  await O.call("browser_new_tab", { url: BASE + "/modals-oopif", label: "E2E 浮层 OOPIF" });
  const olog = async () =>
    (await O.call("browser_eval", { expression: "document.getElementById('modal-log').textContent" })).value;

  const oo = await O.call("browser_read_page", { maxElements: 600, maxText: 0, settleMs: 600 });
  const od = oo.activeDialog;
  check("跨进程 iframe 里的浮层扫得到了（以前这一整类都是漏报）", !!od, JSON.stringify(Object.keys(oo)));
  // 句柄里必须带会话标识。不带的话那个 backendNodeId 会被拿到标签页会话上解析，
  // 而实测那会**静默指到另一个元素**（探到过一次：OOPIF 的 10 号在顶层是 <h1>）
  check("它的 ref 带着帧标识（ref_b…@t…），不是裸的 backendNodeId",
    /^ref_b\d+@t[0-9A-F]{6,64}$/.test(od?.ref || ""), JSON.stringify(od?.ref));
  check("标题取自帧内那个 <h2>", od?.title === "跨进程的同意浮层", JSON.stringify(od?.title));
  check("浏览器判定它是模态（跨进程帧的 AX 树照样给 modal）",
    (od?.signals || []).some((s) => /AX modal=true/.test(s)), JSON.stringify(od?.signals));
  check("signals 里点明它在跨进程 iframe 里",
    (od?.signals || []).some((s) => /跨进程 iframe（OOPIF）里/.test(s)), JSON.stringify(od?.signals));
  check("置信度是高", od?.confidence === "高", JSON.stringify(od?.confidence));
  // 铺满视口的同意浮层必须赢过角落里那个小客服浮窗：两个都是 modal=true，
  // 分不出高下就只能看「挡住了这一页多少」，而那个口径量的是宿主 iframe 的矩形
  check("铺满视口的那个被选为 active，小浮窗只能落到 others",
    (od?.others || []).some((o) => o.title === "跨进程的客服浮窗"), JSON.stringify((od?.others || []).map((o) => o.title)));
  // container 从顶层文档 querySelector 起步，进不了跨进程帧。给一个就是指错子树
  check("跨进程帧里的浮层不给 container（给了就会指错）", od?.container === undefined, JSON.stringify(od?.container));
  // hint 指错路比不给 hint 更坏：browser_find 和 container 一样够不着 OOPIF。
  // 要求它既指出能走的那条（元素表），又把 browser_find 明确标成够不着
  check("hint 指向元素表那条路，并明说 browser_find 够不着",
    /元素表/.test(od?.hint || "") && /browser_find 都够不着/.test(od?.hint || ""), od?.hint);

  // ---- 关键落点一：拿这个 ref 真能点，而且点的是那个元素 ----
  const clickedDlg = await O.call("browser_click", { ref: od.ref });
  check("带 @t 的 ref 点得动（坐标和下发都走那条子会话）",
    /<div>/.test(clickedDlg.clicked || "") && clickedDlg.verified === "hit", JSON.stringify(clickedDlg).slice(0, 220));
  check("返回里说明坐标是帧内坐标，不会被当成顶层坐标",
    /OOPIF/.test(clickedDlg.coordSpace || ""), JSON.stringify(clickedDlg.coordSpace));

  // ---- 关键落点二：照 hint 说的走，元素表里的 ref 能操作浮层里的控件 ----
  // 断言看的是**帧自己 postMessage 上来、由顶层页面记下**的那条字符串：
  // 帧是不透明源，顶层读不到它的 contentDocument，这是唯一能作证的通道
  const okBtn = (oo.elements || []).find((e) => (e.name || "").trim() === "consent-确认");
  check("元素表列得出跨进程浮层里的控件（注入式那条路进得去）", !!okBtn && /@f\d+$/.test(okBtn.ref || ""), JSON.stringify(okBtn));
  await O.call("browser_click", { ref: okBtn.ref });
  check("浮层里的按钮真点到了（帧自己报上来的）", /consent-ok-clicked/.test(await olog()), await olog());

  // ---- 截图：帧内坐标当不了顶层 clip，得改截宿主 iframe，并且说出来 ----
  // 不处理的话会截到画面上完全不相干的一块，而且**看不出错**——那正是最坏的一种：
  // 模型拿着一张别处的图当作"我看到浮层了"继续往下走
  // 截图默认落盘、只回元信息（见第 10e 节），所以断言看 bytes/尺寸，不看 image
  // SKIP_SCREENSHOT 同样管这里：这也是一张后台标签页的截图，截不了的浏览器上
  // （最小化 / 被别的窗口盖住）它会挂满超时，跳过与 10e 同一口径，明说不算通过
  if (SKIP_SHOT) {
    console.log("  [33m![0m 跳过 2 项 OOPIF 截图断言：当前浏览器截不了后台标签页");
  } else {
  const shotDlg = await O.call("browser_screenshot", { ref: od.ref, format: "png" });
  check("跨进程帧里的浮层截得出图（改截承载它的 iframe）",
    shotDlg.bytes > 1000 && shotDlg.width > 0, JSON.stringify([shotDlg.bytes, shotDlg.width, shotDlg.height]));
  check("截图返回里说明截的是宿主 iframe 那块，不假装截的就是那个元素",
    /跨进程 iframe（OOPIF）/.test(shotDlg.note || ""), JSON.stringify(shotDlg.note));
  }

  // ---- 关键落点三：父页面盖着遮罩时不许下发 ----
  // 实测过：发在子会话上的点击**会穿透父页面的遮罩**打进去，遮罩自己一个事件都收不到。
  // 也就是说真人点不到的东西我们点得到——必须自己发现并拒绝，这是这一版最容易悄悄做错的地方
  const veiled = (od?.others || []).find((o) => o.title === "跨进程的遮住的浮层");
  check("被父页面遮罩盖住的那个也在 others 里（先得看得见它）", !!veiled, JSON.stringify((od?.others || []).map((o) => o.title)));
  if (veiled) {
    const blockedOopif = await O.expectFail("browser_click", { ref: veiled.ref });
    check("父页面的遮罩挡住整个帧时拒绝下发（帧内看不见那层遮罩）",
      /不可操作（occluded）/.test(blockedOopif || "") && /iframe 被父页面挡住/.test(blockedOopif || ""), blockedOopif);
    check("那一下确实没点到（帧没报上来）", !/veiled-ok-clicked/.test(await olog()), await olog());
  }

  // ---- 没有浮层的 OOPIF 页上不许无端报一个：能力补上了也不能变成误报机 ----
  // 这一下之后本会话有两个标签页，工具会拒绝替你挑一个（挑错就是在别的页面上操作），
  // 所以后面每一步都得带 tabId——这正是那条规矩该有的样子
  const ctlTab = (await O.call("browser_new_tab", { url: BASE + "/frames-hard", label: "E2E 浮层 OOPIF 对照" })).tabId;
  const oo2 = await O.call("browser_read_page", { tabId: ctlTab, maxElements: 600, maxText: 0, settleMs: 500 });
  const oopifRefs = (oo2.elements || []).filter((e) => /oopif/.test(e.name || ""));
  check("前提：这一页确实有 OOPIF，而且元素表看得见里面的元素", oopifRefs.length > 0, JSON.stringify(oopifRefs.map((e) => e.ref)));
  check("有 OOPIF 但里面没浮层的页面上不报 activeDialog", !("activeDialog" in oo2), JSON.stringify(oo2.activeDialog));
  O.kill();

  M.kill(); // 标签页留给第 14 节的 close_all 一起清
}

section("10i. 表单大全：各种控件填得进去，而且服务端收到的值是对的");
{
  const F2 = client("e2e-forms");
  await F2.init();
  await F2.call("browser_new_tab", { url: BASE + "/forms", label: "E2E 表单" });

  // ---- 这一节要绕开一堵**浏览器级的墙**（不是被测能力的问题）----
  //
  // 桌面模式跑在**用户真实 profile** 上，而这一页有邮箱框和密码框：密码管理器
  // （本机装的是 Bitwarden）会往页面里塞它的自动填充浮层。浮层在的那一瞬，
  // Chrome 整页拒绝挂调试器（见 docs/ARCHITECTURE.md：别的扩展浮层占页时 Chrome 整页拒绝挂
  // 调试器），落在那个窗口里的那一次调用就会失败。2026-09-07 桌面模式实测，同一节
  // 三种形态各撞到过：① `browser_type` 直接报「挂不上调试器」；
  // ② `Runtime.callFunctionOn: Could not find object with given id`；
  // ③ `browser_find #tel` 回 `searchHits:1, matched:0`——**搜到了却说没找到**。
  // 工具已经把话说清了（报错里点名浮层、给出重试的出路），这里就照那条出路做：
  // **只对墙形状的失败重试**，次数打出来，不许静默。真的每次都撞墙就红在具体那一条上。
  //
  // CLI 隔离模式（干净 profile、没有别的扩展）从来不走这条路：wallRetries 恒为 0。
  let wallRetries = 0;
  const wallLog = [];
  const wallish = (e) => {
    const m = String(e?.message || e);
    return /挂不上调试器|别的扩展|Could not find object|No node found|Session with given id not found|detached/i.test(m);
  };
  /**
   * 「工具说这个元素不可操作」也可能是墙的下游（浮层把命中测试吃掉了：算出来的落点上
   * `DOM.getNodeForLocation` 什么都返回不了 → 报 offscreen）。**不能一律当成墙**，
   * 否则真的回归也会被重试掩掉。所以问页面自己：这个元素的矩形在不在、
   * `elementFromPoint(中心)` 是不是它（或它的祖孙）。页面说好好的，才算墙。
   */
  const pageSaysFine = async (sel) => {
    if (!sel) return false;
    try {
      const r = await F2.call("browser_eval", {
        expression: `(()=>{const el=document.querySelector(${JSON.stringify(sel)});if(!el)return "no-el";
          const b=el.getBoundingClientRect(); if(b.width<1||b.height<1) return "no-rect";
          const hit=document.elementFromPoint(Math.round(b.left+b.width/2), Math.round(b.top+b.height/2));
          if(!hit) return "no-hit";
          return (hit===el||el.contains(hit)||hit.contains(el)) ? "fine" : "covered:"+hit.tagName;})()`,
      });
      return r.value === "fine";
    } catch {
      return false;
    }
  };
  /** 墙形状的失败重试 2 次，每次先等浮层自己收回去（实测 blur 之后约 1.6s） */
  const F2call = async (tool, args, sel) => {
    for (let i = 0; ; i++) {
      try {
        return await F2.call(tool, args);
      } catch (e) {
        const msg = String(e?.message || e);
        const operability = /不可操作/.test(msg);
        const wall = wallish(e) || (operability && (await pageSaysFine(sel)));
        if (i >= 2 || !wall) throw e;
        wallRetries++;
        wallLog.push(`${tool}${sel ? ` ${sel}` : ""}: ${msg.slice(0, 90)}${operability ? "（页面自己说这个元素好好的，判为墙）" : ""}`);
        await sleep(1500);
      }
    }
  };
  const refOf = async (q, role) => {
    for (let i = 0; ; i++) {
      const r = await F2call("browser_find", role ? { query: q, role } : { query: q });
      if ((r.matches || []).length) return r.matches[0].ref;
      // 一个都没匹配上：先问页面**这个元素到底在不在**。在，就说明 find 把搜到的候选
      // 悄悄丢了（上面第 ③ 种形态），那是墙的下游，重试；不在才是真的找不到。
      let exists = false;
      if (/^#[\w-]+$/.test(q)) {
        try {
          exists = (await F2call("browser_eval", { expression: `!!document.querySelector(${JSON.stringify(q)})` })).value === true;
        } catch {}
      }
      if (!exists || i >= 2) throw new Error(`找不到 ${q}（页面上${exists ? "确实有这个元素——find 把搜到的候选丢了" : "也没有"}）：${JSON.stringify(r).slice(0, 200)}`);
      wallRetries++;
      wallLog.push(`find ${q}: searchHits=${r.searchHits} matched=0，而页面上这个元素是在的`);
      await sleep(1500);
    }
  };

  /** expectFail 的墙感知版：墙形状的失败要往外抛（交给整节重跑），不能当成「如期报错」 */
  const F2expectFail = async (tool, args) => {
    try {
      await F2.call(tool, args);
      return null;
    } catch (e) {
      if (wallish(e)) throw e;
      return String(e.message);
    }
  };

  // ---- 这一节整体可重跑：撞上「整页碰不了」那堵墙时，照工具给的出路重来 ----
  //
  // 前面那层 F2call 的重试只救得了「等一下浮层就收回去」的那种。真机上还有更硬的一格：
  // 恢复的两级（撤焦点 / 摘宿主）都没救回来，工具直说「整个标签页都碰不了，连只读也不行，
  // 重新加载能救回来，但这一页上有你填进去的内容，所以我没自动做」。那条出路只能由调用方走
  // ——**重新加载，再把填过的重填一遍**，正是下面这个循环。
  // 断言先攒着，整轮跑通了才落账：重跑那一轮的半截结果一条都不许算数。
  for (let attempt = 0; ; attempt++) {
    const buf = [];
    const c = (name, cond, extra = "") => buf.push([name, cond, extra]);
    try {
  // ---- 文本类：走可信输入 ----
  const textSteps = [
    ["#name", "张三"], ["#email", "zhang@example.com"], ["#tel", "13800000000"],
    ["#site", "https://example.com"], ["#q", "关键词"], ["#memo", "多行\n备注"],
    ["#fruit", "苹果"], ["#floating", "浮动值"],
  ];
  for (const [sel, val] of textSteps) {
    await F2call("browser_type", { ref: await refOf(sel), text: val }, sel);
  }
  await F2call("browser_type", { ref: await refOf("#password"), text: "s3cr3t!" }, "#password");
  await F2call("browser_set", { ref: await refOf("#qty"), value: "7" }, "#qty");

  // ---- 特殊输入：browser_type 对它们无效，必须走 browser_set ----
  const special = [
    ["#date", "2026-03-15"], ["#time", "09:30"], ["#dt", "2026-03-15T09:30"],
    ["#month", "2026-03"], ["#week", "2026-W11"], ["#color", "#ff8800"], ["#level", "7"],
  ];
  for (const [sel, val] of special) {
    const r = await F2call("browser_set", { ref: await refOf(sel), value: val }, sel);
    c(`browser_set 填得进 ${sel}`, r.ok === true && String(r.value) === val, JSON.stringify(r));
  }
  // 对照组：同一个控件用 browser_type 是无效的，这一条钉住「为什么要有 browser_set」
  const dateRef = await refOf("#date");
  await F2call("browser_type", { ref: dateRef, text: "2030-01-01" });
  const dateNow = await F2call("browser_eval", { expression: "document.getElementById('date').value" });
  c("对照：browser_type 改不动 date 控件（所以才需要 browser_set）", dateNow.value === "2026-03-15", dateNow.value);

  // ---- 下拉：value / 显示文本 / 序号三种写法都要认 ----
  const cityRef = await refOf("#city");
  const byValue = await F2call("browser_set", { ref: cityRef, value: "sh" });
  c("下拉按 value 选", byValue.ok === true && byValue.value === "sh", JSON.stringify(byValue));
  const byLabel = await F2call("browser_set", { ref: cityRef, value: "北京" });
  c("下拉按显示文本选", byLabel.ok === true && byLabel.value === "bj", JSON.stringify(byLabel));
  const badOpt = await F2expectFail("browser_set", { ref: cityRef, value: "火星" });
  c("下拉给不存在的选项时报错并列出可选值", /没有/.test(badOpt || "") && /北京/.test(badOpt || ""), badOpt);
  const disabledOpt = await F2expectFail("browser_set", { ref: cityRef, value: "gz" });
  c("下拉不让选 disabled 的选项", /disabled/.test(disabledOpt || ""), disabledOpt);
  const grouped = await F2call("browser_set", { ref: await refOf("#grouped"), value: "杭州市" });
  c("optgroup 里的选项也选得中", grouped.ok === true && grouped.value === "hz2", JSON.stringify(grouped));

  // ---- 勾选类：走真点击，而且状态要真的变了 ----
  const agree = await F2call("browser_set", { ref: await refOf("#agree"), value: "true" });
  c("勾选框走真点击并验了状态", agree.changed === true && agree.value === true, JSON.stringify(agree));
  const already = await F2call("browser_set", { ref: await refOf("#news"), value: "true" });
  c("本来就勾着的不会再点一次（不然会取消掉）", already.changed === false, JSON.stringify(already));
  const uncheck = await F2call("browser_set", { ref: await refOf("#news"), value: "false" });
  c("取消勾选也生效", uncheck.changed === true && uncheck.value === false, JSON.stringify(uncheck));
  const plan = await F2call("browser_set", { ref: await refOf("#plan-pro"), value: "true" });
  c("单选框选得中", plan.changed === true, JSON.stringify(plan));
  const radioOff = await F2expectFail("browser_set", { ref: await refOf("#plan-pro"), value: "false" });
  c("单选框不能「取消选中」，报错说清怎么做", /不能.*取消选中/.test(radioOff || ""), radioOff);

  // ---- 只读 / 禁用：必须报错，不能报成功 ----
  const ro = await F2expectFail("browser_set", { ref: await refOf("#ro"), value: "试试" });
  c("readonly 控件报错而不是假装填了", /readonly/.test(ro || ""), ro);
  const off = await F2expectFail("browser_set", { ref: await refOf("#off"), value: "试试" });
  c("disabled 控件报错而不是假装填了", /disabled/i.test(off || ""), off);

  // ---- 不合法的值：原生控件会静悄悄保持原值，必须报出来 ----
  const badDate = await F2expectFail("browser_set", { ref: await refOf("#date"), value: "2026年3月15日" });
  c("日期格式不对时报错（原生控件会静悄悄不接受）", /不接受这个值|YYYY-MM-DD/.test(badDate || ""), badDate);
  const badColor = await F2expectFail("browser_set", { ref: await refOf("#color"), value: "橙色" });
  c("颜色格式不对时报错", /不接受这个值|#rrggbb/.test(badColor || ""), badColor);
  // 一次失败的尝试不能把之前填好的值毁掉——原生控件被拒时会把自己清空
  const keptDate = await F2call("browser_eval", { expression: "document.getElementById('date').value" });
  const keptColor = await F2call("browser_eval", { expression: "document.getElementById('color').value" });
  c("设值被拒时还原原值，不把已填的冲掉", keptDate.value === "2026-03-15" && keptColor.value === "#ff8800", `${keptDate.value} / ${keptColor.value}`);
  c("并在报错里说明已还原", /已还原/.test(badColor || ""), badColor);

  // ---- contenteditable 与 shadow DOM 里的输入框 ----
  const rich = await F2call("browser_set", { ref: await refOf("#rich"), value: "富文本内容" });
  c("contenteditable 填得进去", rich.ok === true, JSON.stringify(rich));

  // ---- read_page 给的 ref_N 直接喂 browser_set（不用先跑一次 find 重新定位）----
  //
  // 以前 browser_set 只认 find 的 ref_b，于是「读一次页面、照着元素表把表单填完」
  // 这条最自然的路走不通：每个控件都要多一次 find。现在入口把 ref_N 桥成 CDP 句柄，
  // 这里按控件类型各走一遍，断的是**页面实际状态**（回读控件的值），不是工具返回值。
  // 顺带钉住 contenteditable 进元素表：裸 `contenteditable`（#bare）以前一个都读不到。
  const snapN = await F2call("browser_read_page", { maxText: 0, maxElements: 400 });
  const nRef = (pred, what) => {
    const hit = (snapN.elements || []).filter(pred);
    if (hit.length !== 1) throw new Error(`read_page 里找「${what}」命中 ${hit.length} 个：${JSON.stringify(hit).slice(0, 300)}`);
    return hit[0];
  };
  const bareEl = nRef((e) => /裸 contenteditable/.test(e.name || ""), "裸 contenteditable");
  c("裸 contenteditable 进了 read_page 元素表且 role 是 textbox", bareEl.role === "textbox", JSON.stringify(bareEl));
  c("裸 contenteditable 的名字退回 data-placeholder", /^备注（裸/.test(bareEl.name || ""), JSON.stringify(bareEl.name));
  c('contenteditable="false" 的块不进元素表',
    !(snapN.elements || []).some((e) => /这块不可编辑/.test(e.name || "")), JSON.stringify((snapN.elements || []).map((e) => e.name).filter((n) => /不可编辑/.test(n || ""))));
  c("已填内容的 contenteditable 在元素表里带 value",
    (snapN.elements || []).some((e) => e.value === "富文本内容"), JSON.stringify((snapN.elements || []).filter((e) => e.role === "textbox" && e.value).map((e) => [e.name, e.value])));
  c("read_page 给的确实是 ref_N 形状", /^ref_\d+$/.test(bareEl.ref || ""), bareEl.ref);

  const setByN = async (what, pred, value) => F2call("browser_set", { ref: nRef(pred, what).ref, value });
  const rN1 = await setByN("姓名输入框", (e) => e.name === "姓名", "张三");
  c("ref_N：文本框填得进去", rN1.ok === true && rN1.readBack === "张三", JSON.stringify(rN1));
  // <select> 的可访问名是它自己的选项文字（页面没给 aria-label，<label> 的文字不是 AX 名）
  const rN2 = await setByN("城市下拉", (e) => e.role === "combobox" && /^请选择 北京/.test(e.name || ""), "北京");
  c("ref_N：下拉选得中", rN2.ok === true && rN2.value === "bj", JSON.stringify(rN2));
  const rN3 = await setByN("日期控件", (e) => e.name === "日期", "2026-03-15");
  c("ref_N：日期控件设得进去", rN3.ok === true && rN3.value === "2026-03-15", JSON.stringify(rN3));
  const rN4 = await setByN("滑块", (e) => e.name === "滑块", "7");
  c("ref_N：滑块设得进去", rN4.ok === true && rN4.value === "7", JSON.stringify(rN4));
  const rN5 = await setByN("同意条款勾选框", (e) => e.name === "同意条款", "true");
  c("ref_N：勾选框走真点击", rN5.value === true, JSON.stringify(rN5));
  // 单选走一个来回，最后停在「专业版」——下面提交那段断的就是 plan=pro
  await setByN("免费版单选", (e) => e.name === "免费版", "true");
  const rN6 = await setByN("专业版单选", (e) => e.name === "专业版", "true");
  c("ref_N：单选框选得中", rN6.changed === true, JSON.stringify(rN6));
  const rN7 = await F2call("browser_set", { ref: bareEl.ref, value: "裸区内容" });
  c("ref_N：裸 contenteditable 填得进去", rN7.kind === "contenteditable" && rN7.ok === true, JSON.stringify(rN7));
  const bareBack = await F2call("browser_eval", { expression: "document.getElementById('bare').textContent" });
  c("ref_N：可编辑区回读页面上真的有值", bareBack.value === "裸区内容", JSON.stringify(bareBack.value));
  // 记号不能留在页面上：留着的话页面自己的属性选择器行为会跟着变
  const marks = await F2call("browser_eval", { expression: "document.documentElement.outerHTML.split('data-aic-ref-').length - 1" });
  c("ref_N：页面上没留下临时属性", Number(marks.value) === 0, JSON.stringify(marks.value));
  const shadowIn = await F2call("browser_find", { query: "#shadow-input" });
  c("find 找得到 shadow DOM 里的输入框", (shadowIn.matches || []).length > 0, JSON.stringify(shadowIn.matches));
  await F2call("browser_type", { ref: shadowIn.matches[0].ref, text: "影子输入" });

  // ---- role=switch 这类「不是原生控件」的东西走点击 ----
  await F2call("browser_click", { ref: await refOf("开关", "switch") });

  // ---- 提交，并且断言**服务端真正收到了什么** ----
  await F2call("browser_network", { clear: true });
  // 服务端取证账先清空，这样下面读回来的就只有这一次提交（整节重跑时尤其要紧）
  await fetch(BASE + "/form-submits?clear=1").then((r) => r.json());
  await F2call("browser_click", { ref: await refOf("提交表单") });
  const posted = await F2call("browser_network_wait", { urlContains: "/form-submit", method: "POST" });
  const detail = await F2call("browser_request_detail", { requestId: posted.requestId });
  // **真源是页面自己收到的那份回包**（`#result` 里贴的就是 `await res.text()` 的原文），
  // 不是 CDP 的 responseBody。
  //
  // 为什么改（2026-09-07 桌面模式实测，8 轮里 2 轮红）：CDP 的响应体是在
  // `loadingFinished` 那一刻**主动抓下来存着**的，那一刻调试器不在就永远补不回来。
  // 而桌面模式跑在用户真实 profile 上，上一步刚往 `#password` 里填过密码——密码管理器
  // 扩展的自动填充浮层随之出现，Chrome 因此拒绝给这一页挂调试器，工具走恢复路
  // （撤焦点 / 摘宿主 → 重挂），一次恢复就是一次 `bufferBreaks`。恢复窗口正好罩住这条
  // POST 时，`detail.responseBody` 是 undefined，老写法 `JSON.parse(detail.responseBody || "{}")`
  // 把它悄悄变成 `{}`，于是**每个字段都报「对不上：期望 X，实到 null」**——现场读起来
  // 像是「填进去的值没提交出去」，方向完全错。实测证据（同一条 200 / 784 字节的 POST）：
  //   RED 轮：browser_click 返回值带 focusLostToRecovery（why 里点名密码管理器浮层），
  //           browser_network 的 bufferBreaks 有 2~4 个时刻，responseBody 一个字节都没有；
  //   GREEN 轮：没有 focusLostToRecovery、没有 bufferBreaks，responseBody 完整。
  //   同一段代码在 CLI 隔离模式（干净 profile、没有别的扩展）682 项全绿，一次都不复现。
  // 页面这一侧不受影响：回包是页面自己 fetch 回来的，调试器断没断都在那儿。
  const pageEcho = await F2call("browser_eval", { expression: "document.getElementById('result').textContent" });
  let echo = {};
  try { echo = JSON.parse(pageEcho.value || "{}"); } catch {}
  c("页面拿到了服务端的回包（提交真的发出去了）", echo.marker === "form-submit-marker", String(pageEcho.value).slice(0, 200));

  // ---- 服务端侧的独立取证：这一次提交的原始字节 ----
  //
  // 这一条把「值没提交上去」和「取证路径丢了」**结构性地分开**。上面两个源
  // （CDP responseBody、页面 #result）都在浏览器里，调试器一断就可能一起没了；
  // 这一条在 fixture-server 进程里，浏览器侧发生什么都影响不到它。
  // 于是断言红的时候，光看这三条的组合就知道是哪一类：
  //   服务端有值 + 页面回包空  → 取证路径丢了（不是回归）
  //   服务端收到 0 条 / 字段全空 → 真的没提交出去（回归）
  //   服务端收到多条 / 时间在填值之前 → 竞态或有别人在提交（看 UA/Referer/remote 认人）
  const ledger = await fetch(BASE + "/form-submits").then((r) => r.json());
  const subs = ledger.submits || [];
  c(
    "服务端恰好收到一次提交（多于一次就说明有别人也在往这个夹具站提交）",
    subs.length === 1,
    `收到 ${subs.length} 次：${JSON.stringify(subs.map((s) => ({ at: s.at, remote: s.remote, ref: s.referer, bytes: s.rawBytes, n: s.fieldCount })))}`
  );
  const srv = subs.length === 1 ? subs[0] : null;
  c(
    "那一次提交的原始 body 里真的带着填进去的值（服务端字节，与调试器无关）",
    !!srv && srv.rawBytes > 200 && srv.fieldCount >= 20 && /name=/.test(srv.rawBody),
    srv ? `${srv.rawBytes} 字节 / ${srv.fieldCount} 个字段 / ct=${srv.contentType} / referer=${srv.referer} / body=${String(srv.rawBody).slice(0, 160)}` : "没有这一次提交"
  );
  const got = (srv && srv.received) || echo.received || {};
  // 两个源都在时必须一致。不一致 = 页面拿到的回包不是这一次提交的
  if (srv && echo.received)
    c(
      "服务端账本与页面回包完全一致（两条独立取证互证）",
      JSON.stringify(srv.received) === JSON.stringify(echo.received),
      `服务端 ${JSON.stringify(srv.received).slice(0, 200)} vs 页面 ${JSON.stringify(echo.received).slice(0, 200)}`
    );
  const want = {
    name: "张三", email: "zhang@example.com", tel: "13800000000", site: "https://example.com",
    q: "关键词", fruit: "苹果", floating: "浮动值", qty: "7",
    date: "2026-03-15", time: "09:30", dt: "2026-03-15T09:30", month: "2026-03", week: "2026-W11",
    color: "#ff8800", level: "7", city: "bj", grouped: "hz2", agree: "yes", plan: "pro",
    rich: "富文本内容", bare: "裸区内容", shadow: "影子输入", switchVal: "true", ro: "改不动",
  };
  const wrong = Object.entries(want).filter(([k, v]) => got[k] !== v);
  c("服务端收到的每个字段都和填的一致", wrong.length === 0, `对不上的：${JSON.stringify(wrong.map(([k, v]) => [k, v, got[k]]))}`);
  c("多行文本原样提交", (got.memo || "").includes("多行") && (got.memo || "").includes("备注"), JSON.stringify(got.memo));
  c("取消勾选的字段不出现在提交里", !("news" in got), JSON.stringify(got.news));
  c("disabled 的字段不参与提交", !("off" in got), JSON.stringify(got.off));
  c("密码原样提交（但不回显）", got.password === "s3cr3t!", "服务端没收到密码");
  // CDP 那一路单独钉一条：要么响应体在，要么**必须点名调试器断过**。
  // 不许出现第三种（体没了、也不说为什么）——那正是当初把人带偏的形态。
  const cdpBody = typeof detail.responseBody === "string" && detail.responseBody.includes("form-submit-marker");
  const bodyExcused = /调试器在这条请求前后断开过/.test(detail.responseBodyNote || "");
  c(
    "request_detail 要么给出这条响应体，要么点名是调试器断过（不许闷声给不出）",
    cdpBody || bodyExcused,
    JSON.stringify({ responseBody: detail.responseBody, err: detail.responseBodyError, note: detail.responseBodyNote }).slice(0, 300)
  );
  if (!cdpBody)
    console.log(
      "  \x1b[33m注\x1b[0m 这一轮 CDP 侧的响应体丢了（别的扩展把调试器挤断过，桌面模式常见），" +
        "上面的字段断言走的是页面自己收到的那份回包，值照样是真的。"
    );

  // 密码不能出现在工具返回值和快照里
  const pwSet = await F2call("browser_set", { ref: await refOf("#password"), value: "另一个密码" });
  c("设密码时返回值不回显原文", !JSON.stringify(pwSet).includes("另一个密码"), JSON.stringify(pwSet));
  const snap = await F2call("browser_read_page", { maxText: 0, maxElements: 300 });
  c("密码不进 read_page 快照", !JSON.stringify(snap).includes("另一个密码"));

      for (const one of buf) check(one[0], one[1], one[2]);
      break;
    } catch (e) {
      if (attempt >= 2 || !wallish(e)) {
        for (const one of buf) check(one[0], one[1], one[2]);
        throw e;
      }
      wallRetries++;
      wallLog.push(`整节重跑第 ${attempt + 1} 次（整页碰不了，按工具给的出路重新加载）：${String(e?.message || e).slice(0, 90)}`);
      await F2.call("browser_navigate", { url: BASE + "/forms" });
      await sleep(1200);
    }
  }
  if (wallRetries)
    console.log(
      `  \x1b[33m注\x1b[0m 这一节因为别的扩展（密码管理器）的浮层重试了 ${wallRetries} 次：\n      ` +
        wallLog.join("\n      ")
    );
  F2.kill(); // 标签页留给第 14 节的 close_all 一起清
}

section("10p. browser_cdp 直发 Input.*：后台标签页上也得当场生效");
{
  // 不开焦点模拟时，Input.* 打在后台标签页上不是「丢了」而是「慢到不能用」：
  // 2026-09-03 在这条 CLI 模式上实测修前 16 个鼠标事件跑了 70 秒（每个约 4.7s），
  // 开了焦点模拟之后同一串 250ms。桌面模式下窗口被遮住时则整个丢掉。
  // **贵的只有 mouseMoved，而且是按个算的**：它要等下一帧合成才回执，后台页不出帧
  // 就一路等到约 5s 的超时；press / release 不等帧，几毫秒就回。所以序列必须含
  // mouseMoved，否则这条断言毫无分辨力——只发 press/release 时红绿两侧都是二三十毫秒。
  //
  // 2026-09-03 同机对照（把 sw.js 里那道闸注释掉，靶子页 active=false）：
  //   闸关：总 20047ms —— press 5ms / moved 5018 / 5007 / 5006 / 5007 / release 4ms
  //   闸开：总 93ms    —— press 9ms / moved 12 / 32 / 27 / 9 / release 4ms
  // 214 倍差距，3000ms 这条上界两边都不贴边。
  // 前提断言（靶子页在后台）不能省：前台页本来就不节流，拿它当基准量出来永远是绿的。
  const R = client("e2e-rawinput");
  await R.init();
  await R.call("browser_new_tab", { url: BASE + "/forms", label: "E2E 直发输入" });
  // 坐标走 read_page 拿：它不开焦点模拟（只有输入类工具才开），所以直到下发那一刻，
  // 这张页都还是「没做过任何固定面交互」的状态——正是要测的那个状态
  const rsnap = await R.call("browser_read_page", { maxText: 0, maxElements: 400 });
  const target = (rsnap.elements || []).find((e) => (e.name || "").includes("直发点击靶子"));
  check("前提：找得到直发靶子", !!target, JSON.stringify((rsnap.elements || []).slice(0, 6).map((e) => e.name)));
  if (target) {
    // 前提必须先立住：这一节测的是**后台标签页**上的直发。前台标签页本来就不节流
    // （单标签页的浏览器上量出来永远是几十毫秒），拿它当基准等于这条断言没有分辨力
    const rst0 = await R.call("browser_status");
    const rlst0 = await R.call("browser_tabs_list");
    const rme0 = (rlst0.tabs || []).find((t) => t.tabId === rst0.target?.tabId);
    check("前提：靶子这张页确实在后台", rme0 && rme0.active === false, JSON.stringify(rme0));

    const [bx, by, bw, bh] = target.box;
    const cx = Math.round(bx + bw / 2);
    const cy = Math.round(by + bh / 2);
    // 序列刻意是「按下 → 拖 4 小步 → 松开」，也就是一次拖拽：**mouseMoved 才是会
    // 卡住的那种**（见上面注释），press/release 不等帧。4 步都落在靶子里面，
    // 所以松开时照样合成一次 click，计数器 +1
    const t0 = Date.now();
    const steps = [
      { type: "mousePressed", x: cx, y: cy },
      { type: "mouseMoved", x: cx + 2, y: cy },
      { type: "mouseMoved", x: cx + 4, y: cy },
      { type: "mouseMoved", x: cx + 6, y: cy },
      { type: "mouseMoved", x: cx + 8, y: cy },
      { type: "mouseReleased", x: cx + 8, y: cy },
    ];
    for (const st of steps) {
      await R.call("browser_cdp", {
        method: "Input.dispatchMouseEvent",
        params: { ...st, button: "left", clickCount: st.type === "mouseMoved" ? 0 : 1 },
      });
    }
    const spent = Date.now() - t0;
    const n = await R.call("browser_eval", { expression: "document.getElementById('rawcount').textContent" });
    check("直发的按下 / 拖动 / 松开页面真的收到了（合成了一次 click）", n.value === "1", JSON.stringify(n.value));
    check(`直发一次拖拽（含 4 个 mouseMoved）没有被节流（实测 ${spent}ms，上界 3000ms）`, spent < 3000, `${spent}ms`);
    const rst = await R.call("browser_status");
    const rlst = await R.call("browser_tabs_list");
    const rme = (rlst.tabs || []).find((t) => t.tabId === rst.target?.tabId);
    check("直发输入全程没把标签页抢到前台", rme && rme.active === false, JSON.stringify(rme));
  }
  R.kill(); // 标签页留给第 14 节的 close_all 一起清
}

section("10q. browser_emulate：视口 / 暗色 / 限速 / 定位，以及还原干不干净");
{
  // 断的全是**页面自己说的**（/emulate 那页的 __emuProbe），不是工具的返回值——
  // 工具返回值正是这里最不能信的东西：Emulation.* 从不报错，mobile 撞上没有
  // viewport meta 的页面时页面其实是 980 宽，而 CDP 回的是一个漂亮的 {}。
  const E = client("e2e-emulate");
  await E.init();
  const a = await E.call("browser_new_tab", { url: BASE + "/emulate", label: "E2E 仿真" });

  const r1 = await E.call("browser_emulate", { tabId: a.tabId, viewport: { width: 390, height: 844, deviceScaleFactor: 3, mobile: true } });
  const p1 = (await E.call("browser_eval", { tabId: a.tabId, expression: "__emuProbe()" })).value;
  check("视口真的落在 390×844（页面自己说的）", p1.innerWidth === 390 && p1.innerHeight === 844, JSON.stringify(p1));
  check("工具回读到的和页面说的一致", r1.applied?.viewport?.effective?.innerWidth === p1.innerWidth, JSON.stringify(r1.applied?.viewport));
  // dsf 过一道 float32 会带回 3.0000000298… 这种噪声（GPU/仿真管线的精度），
  // 按容差断言；产品侧的警告比较（sw.js 的 emulate 回读）同样是容差
  check("deviceScaleFactor 生效", Math.abs(p1.dpr - 3) < 0.001, String(p1.dpr));
  check("CSS 断点跟着走（max-width:600px 命中）", p1.narrow === true, JSON.stringify(p1));
  check("这一次没有警告（确实对上了）", !r1.warnings, JSON.stringify(r1.warnings));

  // 同一份页面去掉 viewport meta：mobile 静默退回 980，工具必须点破而不是报成功
  const b = await E.call("browser_new_tab", { url: BASE + "/emulate?nometa=1", label: "E2E 仿真" });
  const r2 = await E.call("browser_emulate", { tabId: b.tabId, viewport: { width: 390, height: 844, mobile: true } });
  const p2 = (await E.call("browser_eval", { tabId: b.tabId, expression: "__emuProbe()" })).value;
  check("缺 viewport meta 时真浏览器退回 980 宽", p2.innerWidth === 980, JSON.stringify(p2));
  check("工具如实回报 980，没有假装成功", r2.applied?.viewport?.effective?.innerWidth === 980, JSON.stringify(r2.applied?.viewport));
  check("并且警告里说清了原因和下一步", (r2.warnings || []).some((w) => /980/.test(w) && /mobile/.test(w)), JSON.stringify(r2.warnings));

  // 暗色要走到渲染：只问 matchMedia 的话，样式没重算这种半生效状态验不出来
  await E.call("browser_emulate", { tabId: a.tabId, colorScheme: "dark" });
  const p3 = (await E.call("browser_eval", { tabId: a.tabId, expression: "__emuProbe()" })).value;
  check("暗色仿真走到了计算样式", p3.dark === true && p3.bg === "rgb(16, 16, 16)", JSON.stringify(p3));

  // 限速：同一份 200KB 的本地响应，限速前后用绝对下界断言
  //（不用「慢了几倍」这种墙钟比例——不限速那一侧只有十几毫秒，比例会抖）
  const fast0 = (await E.call("browser_eval", { tabId: a.tabId, expression: "__emuFetch(200000)" })).value;
  await E.call("browser_emulate", { tabId: a.tabId, network: "slow-3g" });
  const slow = (await E.call("browser_eval", { tabId: a.tabId, expression: "__emuFetch(200000)" })).value;
  check(`slow-3g 真的作用在网络上（200KB 用了 ${slow.ms}ms，下界 1500ms）`, slow.ms > 1500, `不限速 ${fast0.ms}ms → ${slow.ms}ms`);
  await E.call("browser_emulate", { tabId: a.tabId, network: "online" });
  const fast1 = (await E.call("browser_eval", { tabId: a.tabId, expression: "__emuFetch(200000)" })).value;
  check(`online 把限速摘掉（回到 ${fast1.ms}ms）`, fast1.ms < 1000, `${slow.ms}ms → ${fast1.ms}ms`);

  // 定位：坐标 + 权限。**权限授予两种模式的结论不同**，两条都要断到：
  //   CLI/headless（直连 CDP 的浏览器会话）：Browser.grantPermissions 可用，页面拿得到坐标
  //   桌面扩展（chrome.debugger 挂标签页 target）：浏览器级命令下发不了，必须明确报错
  let geoErr = null;
  let r5 = null;
  try {
    r5 = await E.call("browser_emulate", { tabId: a.tabId, geolocation: { latitude: 43.7906, longitude: 84.3532, accuracy: 25 } });
  } catch (e) {
    geoErr = String(e.message);
  }
  const permState = (await E.call("browser_eval", { tabId: a.tabId, expression: "__emuPermission()" })).value;
  if (geoErr) {
    check("扩展模式：权限给不了时报错说清模式限制", /不支持权限授予/.test(geoErr), geoErr);
    check("扩展模式：报错里给了页面级绕法", /browser_eval/.test(geoErr) && /站点设置/.test(geoErr), geoErr);
    check("扩展模式：坐标覆盖本身仍然下发了（报错里说清了）", /坐标覆盖已经下发/.test(geoErr), geoErr);
  } else {
    check("CLI 模式：定位权限真的授予成功", permState === "granted", permState);
    check("CLI 模式：工具自己回读的结论一致", r5.applied?.geolocation?.permission === "granted", JSON.stringify(r5.applied?.geolocation));
    const geo = (await E.call("browser_eval", { tabId: a.tabId, expression: "__emuGeo()" })).value;
    check(
      "页面 getCurrentPosition 拿到的就是仿真坐标",
      geo.ok === true && Math.abs(geo.lat - 43.7906) < 1e-6 && Math.abs(geo.lon - 84.3532) < 1e-6,
      JSON.stringify(geo)
    );
  }

  // reset：一次清干净，而且清的是页面上的真实状态
  const r6 = await E.call("browser_emulate", { tabId: a.tabId, reset: true });
  const p6 = (await E.call("browser_eval", { tabId: a.tabId, expression: "__emuProbe()" })).value;
  check("reset 之后视口不再是 390", p6.innerWidth !== 390, JSON.stringify(p6));
  check("reset 之后暗色也还原了", p6.dark === false && p6.bg === "rgb(255, 255, 255)", JSON.stringify(p6));
  check("reset 如实报告清了哪几项", (r6.reset || []).length >= 2, JSON.stringify(r6.reset));
  if (!geoErr) {
    const perm6 = (await E.call("browser_eval", { tabId: a.tabId, expression: "__emuPermission()" })).value;
    check("授出去的定位权限被还原成 prompt", perm6 === "prompt", perm6);
  }

  // 放开借来的页时自动还原：用户拿回去的不该是一张 320px 宽的坏页
  await E.call("browser_emulate", { tabId: b.tabId, viewport: { width: 320, height: 640 }, colorScheme: "dark" });
  await E.call("browser_tab_release", { tabId: b.tabId });
  await E.call("browser_tab_use", { tabId: b.tabId, takeover: true });
  const p7 = (await E.call("browser_eval", { tabId: b.tabId, expression: "__emuProbe()" })).value;
  check("放开之后页面上一点仿真痕迹都不留", p7.innerWidth !== 320 && p7.dark === false, JSON.stringify(p7));
  // **这一张必须自己关掉，第 14 节的 close_all 收不走它。**
  // 上面这段走过一次 tab_release + tab_use(takeover)，于是它在扩展账本上从「agent 自己开的」
  // 变成了「借来的用户的页」——close_all 对借来的页只放手、绝不关（那条不变量是对的，
  // 这里是用例把自己的页变成了借来的）。不关的话每跑一轮就往用户的 Chrome 里永久留一张
  // `/emulate?nometa=1`；更坏的是它赖在 agent 专属窗口里、又不在页账本上，
  // 于是 windowLooksOurs 的「这个窗口里一张外人的页都没有」当场不成立 → 下一轮认不回窗口 →
  // 每轮新建一个专属窗口。2026-09-06 真机上就这么攒出了 13 张页和 8 个空窗。
  await E.call("browser_close_tab", { tabId: b.tabId });

  E.kill(); // a 那张留给第 14 节的 close_all 一起清
}

section("10r. browser_press_key 的 ref：键落到指定的元素，不是碰巧有焦点的那个");
{
  // 断的是**页面自己记的那本账**（/keys 的 window.__keys），不是工具返回值——
  // 真机上骗过人的正是返回值：焦点被恢复路径撤到 <body> 之后，press_key 照报
  // {pressed:"Escape"}，而键一个字都没进那个输入框。
  const K = client("e2e-keys");
  await K.init();
  await K.call("browser_new_tab", { url: BASE + "/keys", label: "E2E 按键目标" });
  const keyLog = async () => (await K.call("browser_eval", { expression: "window.__keys.join(' | ')" })).value;
  const valOf = async (id) => (await K.call("browser_eval", { expression: `document.getElementById('${id}').value` })).value;
  const kReset = () => K.call("browser_eval", { expression: "__keysReset()" });

  // ---- ① 不带 ref：还是打给「此刻有焦点的那个」，也就是 body ----
  await kReset();
  const bare = await K.call("browser_press_key", { key: "Escape" });
  const bareLog = await keyLog();
  check("不带 ref 时键落在 body 上（页面自己记的）", bareLog === "BODY:Escape", bareLog);
  check("不带 ref 时返回值里没有 focused（没聚焦就不许说聚焦了）", !("focused" in bare), JSON.stringify(bare));

  // ---- ② 带 read_page 的 ref_N：先聚焦再按键 ----
  await kReset();
  const ksnap = await K.call("browser_read_page", { maxElements: 200 });
  const t1 = (ksnap.elements || []).find((e) => (e.name || "").includes("第一个按键靶子"));
  check("前提：read_page 读到了第一个靶子", !!t1, JSON.stringify((ksnap.elements || []).map((e) => e.name)).slice(0, 300));
  const r1 = await K.call("browser_press_key", { key: "a", ref: t1.ref });
  const log1 = await keyLog();
  check("带 ref_N 时键进了那个输入框（不是 body）", log1 === "INPUT#k1:a", log1);
  check("字符真的落进去了", (await valOf("k1")) === "a", await valOf("k1"));
  check("返回值说清聚焦到了谁", /^ref_\d+ <input>/.test(r1.focused || ""), JSON.stringify(r1));
  check("focused 里的名字是页面写的，进 _fromPage 清单", (r1._fromPage || []).includes("focused"), JSON.stringify(r1._fromPage));

  // ---- ③ 带 find 的 ref_b…（CDP 句柄那条路）----
  await kReset();
  const f2 = await K.call("browser_find", { query: "#k2" });
  const rb = (f2.matches || [])[0]?.ref;
  check("前提：find 给出的是 ref_b… 句柄", /^ref_b/.test(rb || ""), JSON.stringify(f2.matches?.slice(0, 2)));
  const r2 = await K.call("browser_press_key", { key: "b", ref: rb });
  const log2 = await keyLog();
  check("带 ref_b… 时键进了第二个输入框", log2 === "INPUT#k2:b", log2);
  check("键没有旁落到第一个输入框", (await valOf("k1")) === "" && (await valOf("k2")) === "b", `k1=${await valOf("k1")} k2=${await valOf("k2")}`);
  check("返回值里的 focused 认得出是句柄那条路", /^ref_b\S* <input>/.test(r2.focused || ""), JSON.stringify(r2));

  // ---- ④ 无效 ref：报错必须和 browser_type 同一句（同一条解析路，两处口径不一致等于两条路）----
  const ek = await K.expectFail("browser_press_key", { key: "Enter", ref: "ref_zzz" });
  const et = await K.expectFail("browser_type", { ref: "ref_zzz", text: "x" });
  check("无效 ref 的报错与 browser_type 逐字相同", !!ek && ek === et, `${ek}\n${et}`);
  check("而且那句话说得清下一步", /ref 格式不对/.test(ek || ""), ek);

  // 全程不许把标签页抢到前台（产品承诺；聚焦那一下走的是 click 那条管线）
  const kst = await K.call("browser_status");
  const klst = await K.call("browser_tabs_list");
  const kme = (klst.tabs || []).find((t) => t.tabId === kst.target?.tabId);
  check("带 ref 的按键全程没把标签页抢到前台", kme && kme.active === false, JSON.stringify(kme));

  K.kill(); // 标签页留给第 14 节的 close_all 一起清
}

section("10j. 网络监听：请求体 / 响应体搜索 / 原始头 / 发起栈 / 整页与元素截图");
{
  const N = client("e2e-net2");
  await N.init();
  await N.call("browser_new_tab", { url: BASE + "/forms", label: "E2E 网络加强" });

  // ---- 请求体：POST 的 body 要拿得回来 ----
  const nRef = async (q) => (await N.call("browser_find", { query: q })).matches[0].ref;
  await N.call("browser_type", { ref: await nRef("#name"), text: "请求体测试" });
  await N.call("browser_network", { clear: true });
  await N.call("browser_click", { ref: await nRef("提交表单") });
  const posted = await N.call("browser_network_wait", { urlContains: "/form-submit", method: "POST" });
  const d = await N.call("browser_request_detail", { requestId: posted.requestId });
  check("POST 的请求体拿得到", /请求体测试/.test(decodeURIComponent(d.requestBody || "")), (d.requestBody || "").slice(0, 120));
  check("响应体拿得到", /form-submit-marker/.test(d.responseBody || ""), (d.responseBody || "").slice(0, 120));

  // ---- 原始响应头：responseReceived 给的是过滤过的，ExtraInfo 才是网络层收到的 ----
  // 这两条事件谁先到 CDP 不保证，而 network_wait 是在前者就返回的。0.25.2 之前这里
  // 是个约 1/3 的偶发红（也是「问原始头、拿到过滤头、还不声明」的真 bug）；
  // 现在 request_detail 会为此等一小会儿，等不到就在 headersSource 里说清楚。
  const hdrWhich = JSON.stringify({ headersSource: d.headersSource, note: d.headersSourceNote });
  // 锚在开头，别用 /原始头/ 裸搜：否定句里也可能带这三个字，那样这条断言就永远绿了
  check("给的是网络层原始头", /^网络层原始头/.test(d.headersSource || ""), hdrWhich);
  // 断的不是那句自述，而是只有原始头里才有的东西：Set-Cookie 被 Chrome 从
  // responseReceived 里摘掉了，它出现就说明这份头真是从 ExtraInfo 来的
  check("原始头里有只有它才有的 set-cookie", "set-cookie" in (d.responseHeaders || {}), JSON.stringify(Object.keys(d.responseHeaders || {})));
  check("拿到的是哪一份头，返回里一律说明", !!d.headersSource, hdrWhich);
  check("原始头里有 content-type", JSON.stringify(d.responseHeaders || {}).includes("application/json"), JSON.stringify(d.responseHeaders).slice(0, 200));

  // ---- 导 curl：命令里必须有浏览器真正发出去的 Cookie ----
  // 上面那次提交让服务端种下了 e2e_raw_hdr，所以**再发一次**就会带上 Cookie。
  // Chrome 不把 Cookie 放进 requestWillBeSent，只放在 requestWillBeSentExtraInfo 里，
  // 于是 0.25.3 之前 as_curl 拿过滤头拼出来的命令整个没有 Cookie——看着完好，重放必 401。
  // 这里断的不是返回里那句自述，而是命令文本里到底有没有那个 Cookie。
  await N.call("browser_network", { clear: true });
  await N.call("browser_click", { ref: await nRef("提交表单") });
  const posted2 = await N.call("browser_network_wait", { urlContains: "/form-submit", method: "POST" });
  const d2 = await N.call("browser_request_detail", { requestId: posted2.requestId });
  check("前提：这条请求确实带着 Cookie 发出去了", /e2e_raw_hdr/.test(JSON.stringify(d2.requestHeaders || {})) || /已打码/.test(d2.requestHeaders?.Cookie || d2.requestHeaders?.cookie || ""), JSON.stringify(Object.keys(d2.requestHeaders || {})));

  const cu = await N.call("browser_as_curl", { requestId: posted2.requestId });
  check("导出的 curl 里有 Cookie 头", /-H '(cookie|Cookie): /.test(cu.curl || ""), (cu.curl || "").slice(0, 400));
  check("curl 报出用的是网络层原始头", /^网络层原始头/.test(cu.headersSource || ""), JSON.stringify({ s: cu.headersSource, n: cu.headersSourceNote }));
  check("curl 默认把 Cookie 打码", /<REDACTED>/.test(cu.curl || "") && cu.redactedHeaders > 0, String(cu.redactedHeaders));
  // 原始头里 Host / Connection / Accept-Encoding 都在（过滤头里本来就没有），必须剔掉。
  // accept-encoding 是最实的那个：实测手写它之后 curl 不再自动解压，
  // 响应体拿到的是 gzip 原始字节（1f8b 开头）而不是内容——重放等于白跑
  check("curl 剔掉 host/connection/accept-encoding", !/-H '(host|connection|accept-encoding):/i.test(cu.curl || ""), (cu.curl || "").slice(0, 400));
  // 伪头不是会报错，是 curl 会默默忽略（见 sw.js 里那段注释）——留着就是能改却不起作用的行
  check("curl 剔掉 h2 伪头", !/-H '(:authority|:method|:path|:scheme):/.test(cu.curl || ""), (cu.curl || "").slice(0, 400));
  check("POST 的 body 进了 --data-raw", /--data-raw/.test(cu.curl || ""), (cu.curl || "").slice(0, 400));
  const cuReveal = await N.call("browser_as_curl", { requestId: posted2.requestId, revealSecrets: true });
  check("revealSecrets 给出真实 Cookie 值", /e2e_raw_hdr=1/.test(cuReveal.curl || ""), (cuReveal.curl || "").slice(0, 400));
  check("可执行版本里不再有打码占位", !/<REDACTED>/.test(cuReveal.curl || ""), (cuReveal.curl || "").slice(0, 200));

  // ---- 最硬的那一条：把导出的命令**真的跑一遍**，看服务端认不认 ----
  // 用户报的现场是「导出的 curl 一跑就 401」。断工具返回里那句"我带了 Cookie"
  // 等于拿当初骗人的那个东西当断言（简报第一节）。所以这里真的 exec 它。
  // /needs-cookie 少了 Cookie 就 401，于是这条命令跑通只可能是因为 Cookie 真的在里面。
  await N.call("browser_eval", { expression: `fetch('/needs-cookie').then(r=>r.status)` });
  const gated = await N.call("browser_network_wait", { urlContains: "/needs-cookie" });
  const gatedCurl = (await N.call("browser_as_curl", { requestId: gated.requestId, revealSecrets: true })).curl || "";
  const runCurl = (cmd) => {
    if (process.platform === "win32") {
      // cmd 不认单引号也不认 `\` 续行，别把导出的命令原样喂给 shell：并成一行、
      // 按引号切成参数数组，直接 spawn curl.exe（System32 自带），没有任何一层
      // 转义再插进来。导出命令本身的形状不动——那是给人/POSIX shell 看的。
      const oneLine = cmd.split(" \\\n").join(" ");
      const toks = (oneLine.match(/'[^']*'|"[^"]*"|\S+/g) || [])
        .map((t) => t.replace(/^['"]|['"]$/g, ""))
        .filter((t) => t && t !== "curl");
      const out = spawnSync("curl", [...toks, "-s", "-o", "NUL", "-w", "%{http_code}"], { encoding: "utf8", timeout: 20000 });
      return String(out.stdout || "").trim();
    }
    const out = spawnSync("/bin/sh", ["-c", `${cmd} -s -o /dev/null -w '%{http_code}'`], { encoding: "utf8", timeout: 20000 });
    return String(out.stdout || "").trim();
  };
  // 只跑一次，断言和失败信息用同一个结果——跑两次的话报出来的是另一次的结果
  const replayCode = runCurl(gatedCurl);
  check("导出的 curl 真的能重放（服务端认了 Cookie）", replayCode === "200", `HTTP ${replayCode}；命令：${gatedCurl.slice(0, 200)}`);
  // 反证：把 Cookie 那一行去掉就该 401。没有这一条，上面那条可能只是接口压根不设门禁
  const noCookieCurl = gatedCurl.split(" \\\n").filter((l) => !/^\s*-H '(cookie|Cookie):/.test(l)).join(" \\\n");
  const noCookieCode = runCurl(noCookieCurl);
  check("去掉 Cookie 那一行就 401（证明门禁是真的）", noCookieCode === "401", `HTTP ${noCookieCode}`);

  // ---- 发起栈：这个请求是哪段代码发的 ----
  check("带得回发起这个请求的调用栈", Array.isArray(d.initiatorStack) && d.initiatorStack.length > 0, JSON.stringify(d.initiatorStack));
  check("栈里指得出是哪个文件哪一行", /:\d+:\d+\)/.test((d.initiatorStack || []).join("")), JSON.stringify(d.initiatorStack));

  // ---- 响应体搜索：「页面上这个值是哪个接口给的」 ----
  const hit = await N.call("browser_network", { bodyContains: "form-submit-marker", type: "all" });
  check("bodyContains 搜得到含这串的那条请求", (hit.requests || []).some((r) => r.url.includes("/form-submit")), JSON.stringify((hit.requests||[]).map(r=>r.url)));
  check("并把命中的那几行带回来", (hit.requests || [])[0]?.matchedLines?.length > 0, JSON.stringify((hit.requests||[])[0]?.matchedLines));
  check("报出翻了多少条响应体", hit.searchedResponses > 0, String(hit.searchedResponses));
  const miss = await N.call("browser_network", { bodyContains: "这串肯定不存在-zzz", type: "all" });
  check("搜不到时说清是怎么搜的、为什么可能搜不到", (miss.requests || []).length === 0 && /逐字节匹配|缓冲区/.test(miss.searchNote || ""), miss.searchNote);

  // ---- 截图：先钉死「后台标签页也截得到」这件事本身 ----
  if (!SKIP_SHOT) {
    const lst = await N.call("browser_tabs_list");
    const st0 = await N.call("browser_status");
    const me = (lst.tabs || []).find((t) => t.tabId === st0.tabs?.[0]?.tabId);
    check("前提：这张标签页确实在后台", me && me.active === false, JSON.stringify(me));
    const bg = await N.call("browser_screenshot", {});
    check("后台标签页照样截得到（不需要抢前台）", bg.bytes > 1000, String(bg.bytes));

    // 稳定化：同一个页面连截两张应该一模一样。页面上有 CSS 动画时，
    // 不按住动画这条断言必红——这正是它要防的
    const a1 = await N.call("browser_screenshot", { inline: true });
    const a2 = await N.call("browser_screenshot", { inline: true });
    // 失败时直接把像素级现场打出来（简报的方法论：别停在字节数上）。
    // 判据仍然是**字节相等**——0.25.1 之后它是可达的：截图时会关掉焦点模拟，
    // 页面里根本不存在文本光标，也就没有它闪烁引起的局部重绘噪声。
    check(
      "连截两张完全一致（动画已按住、光标已藏、字体已就位）",
      a1.image === a2.image,
      a1.image === a2.image ? "" : diffNote(Buffer.from(a1.image, "base64"), Buffer.from(a2.image, "base64"))
    );

    // 上面那条曾经长期偶发红，根因不在页面而在**我们自己**：稳定化样式表里那条
    // `*{caret-color:transparent}` 会把页面的栅格化结果永久挪一点点（撤掉也回不去），
    // 于是这张标签页的第一张图和后面每一张都差着几十字节。bg 恰好把这一下吸收了，
    // 所以只比 a1/a2 是漏得掉的——必须把**第一张**也拉进来比。
    // 收窄成 `:focus` 之后不该再有这个台阶。
    {
      const b1 = fs.readFileSync(bg.file);
      const b2 = Buffer.from(a1.image, "base64");
      check(
        "这张标签页的第一张图就已经是稳定的（稳定化本身没把页面挪一下）",
        b1.equals(b2),
        b1.equals(b2) ? "" : `第一张 ${b1.length} 字节 / 第二张 ${b2.length} 字节；${diffNote(b1, b2)}`
      );
    }

    // macOS 这类 overlay 滚动条滚完会自己淡出，一秒多才淡完。而 click/type 下发前
    // 都会把目标滚进视野，等于每次操作都点着这段动画——它是 compositor 上的滚动条动画，
    // CSS 的 animation-play-state 按不住，只能藏。不藏这两张必不一样（实测差 9482 个像素）
    await N.call("browser_eval", { expression: "scrollTo(0, 0); scrollTo(0, 300); 1" });
    const s1 = await N.call("browser_screenshot", { inline: true });
    const s2 = await N.call("browser_screenshot", { inline: true });
    check(
      "刚滚动完立刻连截也一致（overlay 滚动条的淡出也按住了）",
      s1.image === s2.image,
      s1.image === s2.image ? "" : diffNote(Buffer.from(s1.image, "base64"), Buffer.from(s2.image, "base64"))
    );
    await N.call("browser_eval", { expression: "scrollTo(0, 0); 1" });
  }

  // ---- 整页截图与元素截图 ----
  if (!SKIP_SHOT) {
    const view = await N.call("browser_screenshot", {});
    check("截图默认落盘、只回元信息", !view.image && typeof view.file === "string" && view.bytes > 0, JSON.stringify(view).slice(0, 160));
    check("元信息带真实宽高", view.width > 0 && view.height > 0, JSON.stringify([view.width, view.height]));
    const full = await N.call("browser_screenshot", { fullPage: true });
    check("整页截图出得来", full.bytes > 0, JSON.stringify(full).slice(0, 160));
    check("整页比可视区域高（表单页比一屏长）", full.height > view.height, `full ${full.height} / view ${view.height}`);
    const one = await N.call("browser_screenshot", { ref: await nRef("提交表单") });
    check("按 ref 截单个元素", one.bytes > 0 && one.width < view.width, JSON.stringify([one.width, one.height]));
    check("元素截图比整屏小得多", one.bytes < view.bytes, `元素 ${one.bytes} / 整屏 ${view.bytes}`);
    const inlineOne = await N.call("browser_screenshot", { ref: await nRef("提交表单"), inline: true });
    check("inline:true 时才把图带回上下文", !!inlineOne.image, JSON.stringify(Object.keys(inlineOne)));
    const conflict = await N.expectFail("browser_screenshot", { fullPage: true, ref: await nRef("提交表单") });
    check("取景参数互斥时报错", /只能给一个/.test(conflict || ""), conflict);

    // 体积兜底：整页图是要进模型上下文的，不设上限很容易把上下文挤爆
    const capped = await N.call("browser_screenshot", { fullPage: true, maxBytes: 60000 });
    check("超出体积上限时自动缩小", capped.bytes < full.bytes, `${capped.bytes} < ${full.bytes}`);
  }

  N.kill(); // 标签页留给第 14 节的 close_all 一起清
}

section("11. 多会话真实并发");
const B = client("e2e-B");
await B.init();
{
  const noTarget = await B.expectFail("browser_read_page");
  check("新会话默认没有目标标签页", /本会话还没有目标标签页/.test(noTarget || ""), noTarget);

  const tabB = await B.call("browser_new_tab", { url: BASE + "/?b=1", label: "E2E 会话B" });
  check("B 开出自己的标签页", tabB.tabId !== tab.tabId, `A=${tab.tabId} B=${tabB.tabId}`);
  check("B 有自己的标签组", tabB.groupId !== tab.groupId, `A组=${tab.groupId} B组=${tabB.groupId}`);

  const stA = await A.call("browser_status");
  const stB = await B.call("browser_status");
  check("A 的目标没被 B 顶掉", stA.target?.tabId === tab.tabId, JSON.stringify(stA.target));
  check("两个会话各自独立", stA.target?.tabId !== stB.target?.tabId);
  check("彼此能看到对方在忙", (stA.otherSessions || []).some((o) => o.tabId === tabB.tabId), JSON.stringify(stA.otherSessions));

  // 并发打同一批接口，结果不能串
  const [ra, rb] = await Promise.all([
    A.call("browser_eval", { expression: "location.search" }),
    B.call("browser_eval", { expression: "location.search" }),
  ]);
  check("并发 eval 各自返回自己页面的值", ra.value === "" && rb.value === "?b=1", `A=${JSON.stringify(ra.value)} B=${JSON.stringify(rb.value)}`);

  const grab = await B.expectFail("browser_tab_use", { tabId: tab.tabId });
  check("B 不能抢 A 的标签页", /另一个 agent 会话|不要静默征用/.test(grab || ""), grab);
}

section("12. 文件上传");
{
  // 样本文件放在 os.tmpdir()：不在 macOS TCC 的保护目录里，
  // 免得把「Chrome 读不到这个目录」的环境问题混进上传功能的断言里
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aic-e2e-upload-"));
  const mk = (name, buf) => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, buf);
    return { path: p, name, size: fs.statSync(p).size, sha: crypto.createHash("sha256").update(buf).digest("hex") };
  };
  // 中文文件名 + 二进制内容 + 跨过 multipart 分块边界的体积，一次覆盖三种翻车方式
  const f1 = mk("一号文件.txt", Buffer.from("上传测试内容 marker-upload-1\n", "utf8"));
  const f2 = mk("second.txt", Buffer.from("second file marker-upload-2\n", "utf8"));
  const fbin = mk("random.bin", crypto.randomBytes(7000));
  const fsecret = mk("id_rsa", Buffer.from("PRETEND PRIVATE KEY\n", "utf8"));
  const cleanupFiles = () => { try { removeDirRetry(dir); } catch {} };
  process.on("exit", cleanupFiles);

  const read = async (sel) =>
    (await A.call("browser_eval", { expression: `document.querySelector('${sel}').textContent` })).value;

  // --- 用 selector 上传：真实站点的输入框大多没有可访问名，read_page 也点不到，selector 是主路径
  const u1 = await A.call("browser_upload_file", { selector: "#file", files: [f1.path] });
  {
    // 上传不该破坏「全程后台」的承诺：它不需要模拟输入，也就不用把标签页提到前台
    const l = await A.call("browser_tabs_list");
    check("上传全程没把标签页抢到前台", l.tabs.find((t) => t.tabId === tab.tabId)?.active === false, JSON.stringify(l.tabs.find((t) => t.tabId === tab.tabId)));
  }
  check("上传返回文件名与本机一致", u1.count === 1 && u1.uploaded[0].name === f1.name, JSON.stringify(u1).slice(0, 200));
  check("上传返回字节数与本机一致", u1.uploaded[0].sizeBytes === f1.size, `${u1.uploaded[0]?.sizeBytes} vs ${f1.size}`);
  check("返回值如实列出上传的本机路径", u1.uploaded[0].path === f1.path, u1.uploaded[0]?.path);

  const inputState = await A.call("browser_eval", {
    expression: `JSON.stringify({n:document.getElementById('file').files.length,name:document.getElementById('file').files[0]?.name,size:document.getElementById('file').files[0]?.size})`,
  });
  check("input.files 真的有这个文件", JSON.parse(inputState.value).n === 1 && JSON.parse(inputState.value).name === f1.name, inputState.value);
  check("浏览器读到的字节数不为 0（文件真被读盘了）", JSON.parse(inputState.value).size === f1.size, inputState.value);

  // 页面的 onchange 真的跑了才算数——只设置不触发，页面等于什么都不知道
  check("页面 onchange 真的执行了", (await read("#hard-log")) === `file:${f1.name}`, await read("#hard-log"));
  check("工具如实报告 change 已触发", u1.changeFired === true, JSON.stringify(u1.changeFired));
  check("Chrome 自带触发，无需补发", u1.changeDispatchedManually === undefined, JSON.stringify(u1.changeDispatchedManually));

  // --- 用 ref 上传：ref 由 read_page 给出。file input 没有可访问名，
  // 但上传过之后 value 会变成 C:\fakepath\xxx，据此认出是哪一个
  {
    const pg = await A.call("browser_read_page");
    const fileEl = (pg.elements || []).find((e) => String(e.value || "").includes("fakepath"));
    check("read_page 能反映出已选中的文件", !!fileEl, JSON.stringify((pg.elements || []).filter((e) => e.value)).slice(0, 200));
    if (fileEl) {
      const u2 = await A.call("browser_upload_file", { ref: fileEl.ref, files: [f2.path] });
      check("ref 路径也能上传", u2.count === 1 && u2.uploaded[0].name === f2.name, JSON.stringify(u2).slice(0, 160));
      check("ref 路径同样触发了页面 onchange", (await read("#hard-log")) === `file:${f2.name}`, await read("#hard-log"));
    } else {
      check("ref 路径也能上传", false, "没找到 file input 的 ref");
      check("ref 路径同样触发了页面 onchange", false, "没找到 file input 的 ref");
    }
  }

  // --- multiple
  const um = await A.call("browser_upload_file", { selector: "#file-multi", files: [f1.path, fbin.path] });
  check("multiple 输入框收下两个文件", um.count === 2 && um.uploaded.map((x) => x.name).join(",") === `${f1.name},${fbin.name}`, JSON.stringify(um.uploaded));
  check("multiple 的 onchange 拿到两个文件且顺序正确", (await read("#multi-log")) === `multi:2:${f1.name},${fbin.name}`, await read("#multi-log"));

  // --- display:none 的输入框（真实站点最常见的形态）
  const uh = await A.call("browser_upload_file", { selector: "#file-hidden", files: [f2.path] });
  check("隐藏的 input 也能上传", uh.count === 1 && uh.uploaded[0].name === f2.name, JSON.stringify(uh).slice(0, 160));
  check("隐藏 input 的 onchange 也跑了", (await read("#hidden-log")) === `hidden:${f2.name}`, await read("#hidden-log"));

  // --- 页面把第一次 change 吞掉：工具必须发现并补发，否则页面根本不知道文件来了
  {
    const usw = await A.call("browser_upload_file", { selector: "#file-swallow", files: [f2.path] });
    check("被吞掉 change 的输入框：文件仍然设进去了", usw.count === 1 && usw.uploaded[0].name === f2.name, JSON.stringify(usw).slice(0, 160));
    check("工具如实报告页面没收到原生 change", usw.changeFired === false, JSON.stringify({ changeFired: usw.changeFired }));
    check("工具补发了 change 并如实说明", usw.changeDispatchedManually === true, JSON.stringify({ m: usw.changeDispatchedManually }));
    check("补发之后页面的处理函数真的跑了（这才是关键）", (await read("#swallow-log")) === `swallow:${f2.name}`, await read("#swallow-log"));
  }

  // --- 被 Chrome 冻结（frozen）的页（真机取证 2026-08-19，3/3 复现：会话组的第一张页
  // 开出来 2~3 秒后必冻，注入路整批永不回执且不自愈——upload/read_page/按 ref 的 click
  // 全废，而 eval 正常，表象是「只有上传坏了」）。这里用 CDP 把页确定性冻上复现；
  // 修法是每次调用开头唤醒（withTarget）＋注入降级前再唤一次（injectStaged），
  // 所以冻完的下一次上传必须照常成功。注意：修好之后**任何**工具调用都会把页唤醒，
  // 所以没法在冻结后用自家工具观测「确实冻着」——能断言的就是上传不再失败。
  {
    // 用 #file-swallow 当靶子：它不参与后面「真 POST 到服务端」的字节比对，
    // 冻结用例不会污染那边期望的输入框状态（#file 必须一直留着 f2）
    await A.call("browser_cdp", { method: "Page.setWebLifecycleState", params: { state: "frozen" } });
    const uf = await A.call("browser_upload_file", { selector: "#file-swallow", files: [f1.path] });
    check("冻住的页上传照样成功（调用会先唤醒页面）", uf.count === 1 && uf.uploaded[0].name === f1.name, JSON.stringify(uf).slice(0, 160));
    check("冻住的页 onchange 也真的跑了（页已被唤醒）", (await read("#swallow-log")) === `swallow:${f1.name}`, await read("#swallow-log"));
  }

  // --- 浏览器读不到文件内容（目录没权限）：字节数对不上必须报错，不能当成功
  {
    const noperm = path.join(dir, "noperm");
    fs.mkdirSync(noperm, { recursive: true });
    const secret = path.join(noperm, "unreadable.txt");
    fs.writeFileSync(secret, Buffer.from("chrome 读不到我\n", "utf8"));
    // Windows 没有 POSIX 权限位，chmod 000 在那边是安静的无操作——得用 ACL 真拒。
    // 读文件的是浏览器进程（本机用户），拒的是它；e2e 这边（server 经沙箱跑）
    // 的 stat/access 走沙箱令牌不受影响，正好复刻「Node 看得到、浏览器读不到」。
    // 裸 (R) 只落在目录本身不继承到文件，必须带 (OI)(CI)。
    if (process.platform === "win32") {
      const d = spawnSync("icacls", [noperm, "/deny", `${process.env.USERNAME}:(OI)(CI)(R)`], { stdio: "pipe", encoding: "utf8" });
      if (d.status !== 0) throw new Error(`icacls deny 失败：${String(d.stderr || d.stdout || "").trim()}`);
    } else {
      fs.chmodSync(noperm, 0o000);
    }
    const e = await A.expectFail("browser_upload_file", { selector: "#file", files: [secret] });
    if (process.platform === "win32") {
      spawnSync("icacls", [noperm, "/reset"], { stdio: "pipe" }); // 先恢复权限，否则临时目录删不掉
    } else {
      fs.chmodSync(noperm, 0o755);
    }
    check("Chrome 读不到的文件被拦下而不是报成功", !!e, e);
    check("报错点明了字节数对不上/读不进去", /字节|读不|权限|不存在/.test(e || ""), e);
  }

  // --- shadow DOM 里的输入框（web component 做的上传控件就是这个形态）
  const ush = await A.call("browser_upload_file", { selector: "#shadow-file", files: [f1.path] });
  check("shadow DOM 里的 input 也能上传", ush.count === 1 && ush.uploaded[0].name === f1.name, JSON.stringify(ush).slice(0, 160));
  check("命中 shadow 时如实说明", /shadow/.test(ush.target?.matchedBy || ""), ush.target?.matchedBy);
  check("shadow 里的 onchange 也跑了", (await read("#shadow-file-log")) === `shadow-file:${f1.name}`, await read("#shadow-file-log"));

  // --- selector 在多个 iframe 里都匹配：必须拦下而不是挑一个传
  {
    const ei = await A.expectFail("browser_upload_file", { selector: "#frame-file", files: [f1.path] });
    check("selector 同时命中多个 iframe 时拦下", /都匹配到了/.test(ei || ""), ei);
    check("并列出候选帧号供点名", /f\d+（http/.test(ei || "") && /frame:/.test(ei || ""), ei);
    // 拦下不等于没动手——得确认没有任何一帧被写进文件
    const dirty = await A.call("browser_eval", {
      expression:
        "JSON.stringify([...document.querySelectorAll('iframe')].map(f=>{try{return (f.contentDocument.getElementById('frame-file')||{}).value||''}catch(e){return 'x-origin'}}))",
    });
    check("拦下时同源帧里一个文件都没被设进去", !/fakepath/.test(dirty.value || ""), dirty.value);
  }

  // --- 端到端：把文件真的 POST 出去，比对服务端收到的字节
  {
    const pg = await A.call("browser_read_page");
    const btn = (pg.elements || []).find((e) => (e.name || "").includes("上传到服务端"));
    await A.call("browser_click", { ref: btn.ref });
    await A.call("browser_wait_for", { textContains: "uploaded:", timeoutMs: 10000 });
    const log = await read("#upload-log");
    check("页面报告上传完成", /^uploaded:4:/.test(log), log);

    const last = await fetch(`${BASE}/upload/last`).then((r) => r.json());
    check("服务端收到 4 个文件", last.count === 4, JSON.stringify(last.files?.map((f) => f.filename)));
    const got = (field) => (last.files || []).find((f) => f.field === field);
    check("single 字段的字节与本机文件完全一致", got("single")?.sha256 === f2.sha, `${got("single")?.sha256} vs ${f2.sha}`);
    check("中文文件名原样到达服务端", (last.files || []).some((f) => f.filename === f1.name), JSON.stringify((last.files || []).map((f) => f.filename)));
    const many = (last.files || []).filter((f) => f.field === "many");
    check("多选的两个文件都到了且字节一致", many.length === 2 && many[0].sha256 === f1.sha && many[1].sha256 === fbin.sha, JSON.stringify(many.map((f) => [f.filename, f.size])));
    check("7000 字节的二进制文件一个字节没差", many[1]?.size === fbin.size, `${many[1]?.size} vs ${fbin.size}`);
    check("隐藏 input 的文件也发出去了", got("hidden")?.sha256 === f2.sha, JSON.stringify(got("hidden")));
  }

  // --- 错误路径
  {
    const before = await A.call("browser_eval", { expression: `document.getElementById('file').files[0].name` });
    const e1 = await A.expectFail("browser_upload_file", { selector: "#file", files: [path.join(dir, "根本没有这个文件.txt")] });
    check("文件不存在时明确报错并给出路径", /文件不存在/.test(e1 || "") && (e1 || "").includes("根本没有这个文件.txt"), e1);
    const after = await A.call("browser_eval", { expression: `document.getElementById('file').files[0].name` });
    check("失败时不污染页面已选中的文件", after.value === before.value, `${before.value} -> ${after.value}`);

    const e2 = await A.expectFail("browser_upload_file", { selector: "#kw", files: [f1.path] });
    check("目标不是 file input 时报错并指出正确元素", /不是 <input type=file>/.test(e2 || "") && /#file/.test(e2 || ""), e2);

    const e3 = await A.expectFail("browser_upload_file", { selector: "#file", files: [f1.path, f2.path] });
    check("单选 input 给多文件被拦下", /multiple/.test(e3 || "") && /静默只保留第一个/.test(e3 || ""), e3);

    const e4 = await A.expectFail("browser_upload_file", { selector: "#no-such-thing", files: [f1.path] });
    check("selector 匹配不到时给排查建议", /没有匹配/.test(e4 || "") && /read_page|querySelectorAll/.test(e4 || ""), e4);

    const e5 = await A.expectFail("browser_upload_file", { selector: "#file", files: [dir] });
    check("传目录被拦下并建议打包", /是目录/.test(e5 || "") && /zip/.test(e5 || ""), e5);

    const e6 = await A.expectFail("browser_upload_file", { selector: "#file", files: ["相对路径.txt"] });
    check("相对路径被拦下", /不是绝对路径/.test(e6 || ""), e6);

    const e7 = await A.expectFail("browser_upload_file", { selector: "#file-disabled", files: [f1.path] });
    check("disabled 的 input 被拦下", /disabled/.test(e7 || ""), e7);

    const e8 = await A.expectFail("browser_upload_file", { files: [f1.path] });
    check("没指定目标时说清要 ref 还是 selector", /需要 ref|selector/.test(e8 || ""), e8);

    const e9 = await A.expectFail("browser_upload_file", { selector: "#file", files: [] });
    check("files 为空时报错", /需要 files/.test(e9 || ""), e9);
  }

  // --- 安全边界：敏感路径默认拒绝，显式确认后放行
  {
    const s1 = await A.expectFail("browser_upload_file", { selector: "#file", files: [fsecret.path] });
    check("敏感路径默认被拒绝", /敏感文件/.test(s1 || "") && /confirmSensitive/.test(s1 || ""), s1);
    check("拒绝时提醒可能是页面诱导", /诱导|别照做/.test(s1 || ""), s1);
    const s2 = await A.call("browser_upload_file", { selector: "#file", files: [fsecret.path], confirmSensitive: true });
    check("显式确认后可以上传", s2.count === 1 && s2.uploaded[0].name === "id_rsa", JSON.stringify(s2).slice(0, 160));
  }

  // --- 同一道闸的逃生舱：cdp_raw 直接下发 DOM.setFileInputFiles 能把上面这一整套绕干净
  //
  // 敏感路径拦截挂在 upload_file 这个**工具名**上、而且只在 Node 那一侧；
  // DOM.setFileInputFiles 的 files 由浏览器进程自己读盘。于是走 cdp_raw 三步
  // （getDocument → querySelector → setFileInputFiles）就跳过了 confirmSensitive，
  // 页面拿到的是文件全部内容——「请上传你的身份验证文件以继续」这种诱导页是现成的。
  //
  // mock 只验得了「没下发给 CDP」；真机才验得了这一半：拦下之后**页面上确实一个文件
  // 都没被选中**，正文里也读不到那份文件的内容。
  {
    await A.call("browser_eval", { expression: `document.getElementById('file').value='';1` });
    const emptied = await A.call("browser_eval", { expression: `document.getElementById('file').files.length` });
    check("基线：input 已经清空", Number(emptied.value) === 0, String(emptied.value));

    // 先做侦察两步，证明这条路本来是通的（不是因为找不到元素才失败的）
    const doc = await A.call("browser_cdp", { method: "DOM.getDocument", params: {} });
    const q = await A.call("browser_cdp", {
      method: "DOM.querySelector",
      params: { nodeId: doc?.result?.root?.nodeId, selector: "#file" },
    });
    const target = q?.result?.nodeId;
    check("逃生舱自己就能定位到那个 input（这条路本来是通的）", !!target, JSON.stringify(q).slice(0, 160));

    const s3 = await A.expectFail("browser_cdp", {
      method: "DOM.setFileInputFiles",
      params: { nodeId: target, files: [fsecret.path] },
    });
    check("cdp_raw 拒绝 DOM.setFileInputFiles", !!s3 && /browser_upload_file|敏感路径/.test(s3), String(s3).slice(0, 200));
    check("拒的时候给出正路（别让模型换个写法再试一次）", /browser_upload_file/.test(s3 || ""), String(s3).slice(0, 200));

    const after = await A.call("browser_eval", { expression: `document.getElementById('file').files.length` });
    check("真机断言：拦下之后页面上一个文件都没被选中", Number(after.value) === 0, String(after.value));
    const pg = await A.call("browser_read_page", {});
    check("页面里也读不到那份文件的内容", !/PRETEND PRIVATE KEY/.test(JSON.stringify(pg)), JSON.stringify(pg).slice(0, 120));

    // 闸只挡该挡的：正路照常能传
    const okAgain = await A.call("browser_upload_file", { selector: "#file", files: [f1.path] });
    check("正路 upload_file 不受影响", okAgain.count === 1 && okAgain.uploaded[0].name === f1.name, JSON.stringify(okAgain).slice(0, 160));
  }

  // 结束前把页面选中的文件清掉，免得影响后面的场景
  await A.call("browser_eval", { expression: `document.getElementById('file').value='';1` });

  // =========================================================================
  // 12b/12c：iframe 里的上传。
  //
  // 老版本这里写着「本工具只作用于主文档」——那是**没做**，不是做不到：
  // DOM.setFileInputFiles 认的是 objectId，元素在哪个帧、哪个进程都无所谓。
  // 所以断言必须落在页面的实际状态上：帧内 change 处理函数有没有跑（帧内把文件名
  // postMessage 到顶层，断顶层那个 div）、帧内把文件 POST 出去之后服务端收到的
  // 字节对不对（断 sha256）。跨源帧和 OOPIF 的 contentDocument 顶层根本读不到，
  // 这两条通道是仅有的、也是最硬的证据。
  // =========================================================================

  // 帧内的消息要经 postMessage 一路冒泡到顶层，慢机器上不是一瞬间的事。
  // 固定 sleep 会把「慢」测成「没发生」，所以轮询到出现为止（有上限）。
  const readDiv = async (cl, id) =>
    (await cl.call("browser_eval", { expression: `document.getElementById('${id}').textContent` })).value;
  const waitDiv = async (cl, id, want, timeoutMs = 10000) => {
    const t0 = Date.now();
    let v = "";
    while (Date.now() - t0 < timeoutMs) {
      v = await readDiv(cl, id);
      if (String(v).includes(want)) return v;
      await sleep(250);
    }
    return v;
  };
  const upReport = async (cl = A) => readDiv(cl, "frame-upload-report");

  section("12b. iframe 里的上传（同源 / 嵌套 / 跨源）");
  {
    let pg = await A.call("browser_read_page", { maxElements: 500 });
    for (let i = 0; i < 20 && (pg.frames || []).length < 3; i++) {
      await sleep(300);
      pg = await A.call("browser_read_page", { maxElements: 500 });
    }
    const fr = (u) => (pg.frames || []).find((f) => (f.url || "").includes(u));
    const same = fr("id=frame1&");
    const inner = fr("id=frame1-inner");
    const cross = fr("id=xframe");
    check("read_page 报出了三个子帧（同源/嵌套/跨源）", !!same && !!inner && !!cross, JSON.stringify((pg.frames || []).map((f) => [f.frame, f.url])));

    for (const [label, f, id] of [
      ["同源 iframe", same, "frame1"],
      ["嵌套 iframe（帧中帧）", inner, "frame1-inner"],
      ["跨源 iframe", cross, "xframe"],
    ]) {
      if (!f) { check(`${label} 里的输入框能上传`, false, "没读到这个帧"); continue; }
      await A.call("browser_eval", { expression: "window.aicReset()" });
      const u = await A.call("browser_upload_file", { selector: "#frame-file", frame: f.frame, files: [f1.path] });
      check(`${label} 里的输入框能上传`, u.count === 1 && u.uploaded[0].name === f1.name, JSON.stringify(u).slice(0, 200));
      check(`${label} 如实报告落在哪个帧`, u.target?.frame === f.frame && (u.target?.frameUrl || "").includes(id), JSON.stringify(u.target));
      // 关键断言：帧内页面自己的 change 处理函数真的跑了，且拿到的文件名/字节数对
      const seen = await waitDiv(A, "frame-upload-report", `${id}:change:${f1.name}@${f1.size}`);
      check(`${label} 帧内的 onchange 真的执行了（这才是关键）`, seen.includes(`${id}:change:${f1.name}@${f1.size}`), seen);
    }

    // ref_N@fM 也能用：上传过之后 input 的 value 变成 fakepath，read_page 就认得出它
    {
      const pg2 = await A.call("browser_read_page", { maxElements: 500 });
      const el = (pg2.elements || []).find((e) => String(e.value || "").includes("fakepath") && /@f\d+$/.test(e.ref || ""));
      check("read_page 能给出 iframe 内文件输入框的 ref_N@fM", !!el, JSON.stringify((pg2.elements || []).filter((e) => e.value).map((e) => [e.ref, e.value])).slice(0, 300));
      if (el) {
        await A.call("browser_eval", { expression: "window.aicReset()" });
        const u = await A.call("browser_upload_file", { ref: el.ref, files: [f2.path] });
        check("用 ref_N@fM 上传到 iframe 里", u.count === 1 && u.uploaded[0].name === f2.name, JSON.stringify(u).slice(0, 200));
        const seen = await waitDiv(A, "frame-upload-report", `change:${f2.name}@${f2.size}`);
        check("ref 路径同样触发了帧内的 onchange", seen.includes(`change:${f2.name}@${f2.size}`), seen);
      } else {
        check("用 ref_N@fM 上传到 iframe 里", false, "没拿到 ref");
        check("ref 路径同样触发了帧内的 onchange", false, "没拿到 ref");
      }
    }

    // 端到端：让**跨源 iframe 自己**把文件 POST 出去，比对服务端收到的字节。
    // 这个帧带 autopost=1：收到文件就自己发。断言因此只依赖「文件真进了这个帧」，
    // 不依赖「合成点击能不能打进这个帧」——后者是交互层的事。
    if (cross) {
      await A.call("browser_eval", { expression: "window.aicReset()" });
      await A.call("browser_upload_file", { selector: "#frame-file", frame: cross.frame, files: [fbin.path] });
      const rep = await waitDiv(A, "frame-upload-report", `xframe:posted:${fbin.name}@${fbin.size}`, 15000);
      check("跨源帧自己把文件 POST 出去了", rep.includes(`xframe:posted:${fbin.name}@${fbin.size}`), rep);
      const last = await fetch(`${BASE}/upload/last`).then((r) => r.json());
      const got = (last.files || [])[0];
      // 字段名和 sha 一起断：只断 sha 的话，服务端里上一条旧记录会让它假通过
      check("服务端收到的字节与本机文件完全一致（跨源帧）", got?.field === "frame-xframe" && got?.sha256 === fbin.sha && got?.size === fbin.size, JSON.stringify([got?.field, got?.filename, got?.size, got?.sha256 === fbin.sha]));
    }

    // 帧号写错要说人话，且不能误伤别的帧
    const eBad = await A.expectFail("browser_upload_file", { selector: "#frame-file", frame: "f99999", files: [f1.path] });
    check("帧号不存在时报错并指向 read_page", /注入失败/.test(eBad || "") && /read_page/.test(eBad || ""), eBad);
    const eFmt = await A.expectFail("browser_upload_file", { selector: "#frame-file", frame: "第七帧", files: [f1.path] });
    check("frame 格式不对时说清格式", /frame 形如 f7/.test(eFmt || ""), eFmt);

    const l = await A.call("browser_tabs_list");
    check("iframe 上传全程没把标签页抢到前台", l.tabs.find((t) => t.tabId === tab.tabId)?.active === false, JSON.stringify(l.tabs.find((t) => t.tabId === tab.tabId)));
  }

  section("12c. OOPIF（跨进程 iframe）里的上传");
  {
    // OOPIF = sandbox 不带 allow-same-origin 的帧，Chrome 把它放进独立进程。
    // Page.getFrameTree 看不见它，Page.createIsolatedWorld 对它报 "No frame for
    // given id found"。够得着它的唯一一条路是 Target.setAutoAttach 拿到的 sessionId。
    const U = client("e2e-upload-oopif");
    await U.init();
    await U.call("browser_new_tab", { url: BASE + "/frames-hard", label: "E2E OOPIF 上传" });
    const uReport = async () =>
      (await U.call("browser_eval", { expression: "document.getElementById('upload-report').textContent" })).value;
    let fp = await U.call("browser_read_page", { maxElements: 600 });
    for (let i = 0; i < 25; i++) {
      const urls = (fp.frames || []).map((f) => f.url || "").join("|");
      if (/id=oopif&|id=oopif$/.test(urls) && urls.includes("id=oopif-inner")) break;
      await sleep(300);
      fp = await U.call("browser_read_page", { maxElements: 600 });
    }
    const frameFor = (re) => (fp.frames || []).find((f) => re.test(f.url || ""));
    const oopif = frameFor(/id=oopif$/);
    const nested = frameFor(/id=oopif-inner/);
    check("read_page 看得见 OOPIF 和它里面再嵌的 OOPIF", !!oopif && !!nested, JSON.stringify((fp.frames || []).map((f) => [f.frame, f.url])).slice(0, 500));

    for (const [label, f, id] of [
      ["OOPIF", oopif, "oopif"],
      ["OOPIF 里再嵌的 OOPIF", nested, "oopif-inner"],
    ]) {
      if (!f) { check(`${label} 里的输入框能上传`, false, "没读到这个帧"); continue; }
      await U.call("browser_eval", { expression: "window.aicReset()" });
      const u = await U.call("browser_upload_file", { selector: "#frame-file", frame: f.frame, files: [f1.path] });
      check(`${label} 里的输入框能上传`, u.count === 1 && u.uploaded[0].name === f1.name && u.uploaded[0].sizeBytes === f1.size, JSON.stringify(u).slice(0, 200));
      check(`${label} 如实标注这是跨进程帧`, u.target?.crossProcessFrame === true && u.target?.frame === f.frame, JSON.stringify(u.target));
      // OOPIF 的 contentDocument 从顶层读不到，只有它自己 postMessage 上来的这条能作证
      const seen = await waitDiv(U, "upload-report", `${id}:change:${f1.name}@${f1.size}`);
      check(`${label} 帧内的 onchange 真的执行了（这才是关键）`, seen.includes(`${id}:change:${f1.name}@${f1.size}`), seen);
    }

    // 端到端：OOPIF 自己把文件发出去（它的源是不透明的，请求算跨源，测试站放了 CORS）。
    // 用的是 autopost=1 的那个 OOPIF：收到文件就自己 POST，不经过合成点击。
    // 文件也换一个（second.txt），这样服务端里上一条跨源帧的记录不可能让它假通过。
    {
      const poster = frameFor(/id=oopif-post/);
      check("read_page 看得见 autopost 的那个 OOPIF", !!poster, JSON.stringify((fp.frames || []).map((f) => f.url)).slice(0, 400));
      if (poster) {
        await U.call("browser_eval", { expression: "window.aicReset()" });
        const u = await U.call("browser_upload_file", { selector: "#frame-file", frame: poster.frame, files: [f2.path] });
        check("往 autopost 的 OOPIF 里放文件", u.count === 1 && u.target?.crossProcessFrame === true, JSON.stringify(u.target));
        const rep = await waitDiv(U, "upload-report", `oopif-post:posted:${f2.name}@${f2.size}`, 20000);
        check("OOPIF 自己把文件 POST 出去了", rep.includes(`oopif-post:posted:${f2.name}@${f2.size}`), rep);
        const last = await fetch(`${BASE}/upload/last`).then((r) => r.json());
        const got = (last.files || [])[0];
        check("服务端收到的字节与本机文件完全一致（OOPIF）", got?.field === "frame-oopif-post" && got?.sha256 === f2.sha && got?.size === f2.size, JSON.stringify([got?.field, got?.filename, got?.size, got?.sha256 === f2.sha]));
      }
    }

    // 够不着的时候必须说清楚，并且页面状态不能被改坏
    if (oopif) {
      await U.call("browser_eval", { expression: "window.aicReset()" });
      const eTag = await U.expectFail("browser_upload_file", { selector: "#frame-btn", frame: oopif.frame, files: [f1.path] });
      check("OOPIF 里选错元素时报错说清是什么元素", /不是 <input type=file>/.test(eTag || "") && /#frame-file/.test(eTag || ""), eTag);
      const eMiss = await U.expectFail("browser_upload_file", { selector: "#no-such-input", frame: oopif.frame, files: [f1.path] });
      check("OOPIF 里没有该元素时报错点明帧号和下一步", /没有匹配/.test(eMiss || "") && /f\d+/.test(eMiss || "") && /read_page/.test(eMiss || ""), eMiss);
      check("这些失败没有让页面产生任何上传动静", (await uReport()) === "无", await uReport());
    }

    // 临时开的跨进程会话必须收得干净：还能照常读页面、点东西
    const after = await U.call("browser_read_page", { maxElements: 600 });
    check("跨进程会话用完后 read_page 照常工作", (after.frames || []).length >= 10, String((after.frames || []).length));
    const st = await U.call("browser_status");
    const lst = await U.call("browser_tabs_list");
    const me = (lst.tabs || []).find((t) => t.tabId === st.target?.tabId);
    check("OOPIF 上传全程没把标签页抢到前台", me && me.active === false, JSON.stringify(me));
    U.kill(); // 标签页留给第 14 节的 close_all 一起清
  }

  cleanupFiles();
}

section("13. 扩展重载后自愈");
// CLI/headless 模式（AGENT_IN_CHROME_LAUNCH=1）里没有扩展这一层：工具层是 MCP server
// 进程里 import 的模块，「重载扩展」这件事不存在，所以这一节跳过。
// 明说成跳过，不许伪装成通过——这是模式差异，不是通过的断言。
if ((process.env.STAGEFINCH_E2E_NO_EXTENSION ?? process.env.AGENT_IN_CHROME_E2E_NO_EXTENSION) === "1") {
  console.log("  \x1b[33m略\x1b[0m 这一节只对桌面模式成立（CLI 模式没有扩展可重载）");
} else {
  await A.call("browser_reload_extension");
  // 固定等 7s 在 Windows 上不够：重载要拉起 native host（注册表 → .bat → node），
  // 冷启动比 macOS 的常驻 host 慢。按轮询等重连，断言本身不变。
  let st = null;
  for (let i = 0; i < 30; i++) {
    await sleep(1000);
    st = await A.call("browser_status").catch(() => null);
    if (st?.connected === true) break;
  }
  check("重载后桥接自动恢复", st?.connected === true, JSON.stringify(st).slice(0, 120));
  const t2 = await A.call("browser_new_tab", { url: BASE, label: "E2E 重载后" });
  check("重载后仍能开页并操作", !!t2.tabId, JSON.stringify(t2).slice(0, 120));
  // **必须点名 tabId。** 2026-09-06 实测：`chrome.runtime.reload()` 之后**会话的持有
  // 清单还在**（自己开一张页、重载、再问 browser_status，那张页原样在手上）——那正是
  // 这一节要验的自愈。于是 A 这时握着第 1 节那张页和刚开的这张两个，不点名的话工具会
  // 如实拒绝「有 2 个标签页，没说要操作哪一个」。那是它对的行为，不是回归。
  const pg = await A.call("browser_read_page", { tabId: t2.tabId });
  check("重载后仍能读页面", /测试台/.test(pg.title), pg.title);
  // 用完就收掉：留着的话 A 从此握着两张页，而下面 trace 那一节断言的 `currentPage`
  // 在「本会话持有多个标签页」时按设计就是 null（见 mcp/server.mjs 的 currentPageNote）。
  // 这一节自己开的探针页自己收，别把状态漏给后面的小节。
  await A.call("browser_close_tab", { tabId: t2.tabId });
}

// ---------------------------------------------------------------------------
// 「重载扩展后往专属窗口塞一张不在账本上的页，下一次 new_tab 不落进那个窗口」
//（windowLooksOurs 的分支②，2026-09-06 那份审计里唯一没测成的一条）**不在这个文件里**，
// 原因是这套工具面表达不出它，逐层写清楚免得下一个人再找一遍：
//
//   · **观测口没有**：断言要读「这张新页落在哪个窗口」，而 `browser_tabs_list` /
//     `browser_status` / `browser_cdp` 一个都不回 windowId（窗口是 chrome.windows 的
//     概念，CDP 的 Target 层没有它）。工具面上没有任何一条路问得出这件事。
//   · **触发口没有**：这条分支只在 sepWin 开着时存在，而那个偏好的唯一读写入口是弹窗
//     （sw.js 的 prefSet，popup-sepwin 消息），没有对应的工具；e2e 打不开弹窗。
//   · **CLI 模式根本没有这回事**：shim 的 `chrome.windows.create()` 如实返回 null
//     （cdp/chrome-shim.mjs：headless 没有窗口这个概念），专属窗口在那个模式下不存在。
//   · **桌面模式要动用户的 Chrome**：开弹窗 = 抢他的前台，红线不许。
//
// 所以它钉在 `scripts/test-sw.mjs`（搜「证不出独占」）：新起一个 sw 实例 + 保留
// storage.local，正是「扩展重载」在这套状态机里的定义（内存态没了、落盘的账本还在），
// 再往那个窗口里塞一张不在账本上的页，断言下一次 new_tab 另建窗口、且不碰那张页。
// 那份断言在把 `tabs.some(ours) && tabs.every(ours)` 改成只 `some(ours)` 时会红。
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 操作留痕。用户的原话是：「中间某步断了，没有任何 resumable 的日志告诉我进度在哪，
// 只能从头再来。」实测确认过缺口的形状：断的那一步报错其实写得很清楚，
// **缺的是前面成功的那些步骤的痕迹**——除了对话历史，系统里没有任何地方
// 回答得了「我跑到第几步了」。这一节盯的就是这个缺口被补上了。
//
// 断言看的是 trace 里的内容对不对得上**实际发生过的事**，不是「工具返回了 ok」。
// ---------------------------------------------------------------------------

section("13b. 操作留痕：多步跑完之后回看");
{
  // A 从第 1 节到现在一路跑下来，中间还重载过一次扩展（SW 被回收重启）。
  // 这些步骤必须还在——「干着干着突然失忆」正是这个项目的老毛病。
  const t = await A.call("browser_trace", { limit: 200 });
  check("A 的 trace 记满了这一路", t.totalSteps > 40, `${t.totalSteps} 步`);
  // 这一条的判据里有「trace 里应当有那次 reload_extension」，而 CLI 模式没有扩展、
  // 第 13 节整节跳过，所以它在那个模式下无从成立。明说成跳过，不许当通过。
  if ((process.env.STAGEFINCH_E2E_NO_EXTENSION ?? process.env.AGENT_IN_CHROME_E2E_NO_EXTENSION) === "1")
    console.log(`  \x1b[33m略\x1b[0m 「重载之后 trace 没被清空」只对桌面模式成立（这一轮没有重载这一步，共 ${t.totalSteps} 步）`);
  else
    check("扩展重载之后 trace 没被清空", t.totalSteps > (t.steps || []).length || (t.steps || []).some((s) => s.tool === "browser_reload_extension"), `${t.totalSteps}`);
  check("步号严格递增无缺口", (t.steps || []).every((s, i, a) => i === 0 || s.n === a[i - 1].n + 1), JSON.stringify((t.steps || []).map((s) => s.n).slice(0, 12)));
  check("每一步都记了工具名和成败", (t.steps || []).every((s) => typeof s.tool === "string" && typeof s.ok === "boolean"));
  check("每一步都记了耗时", (t.steps || []).every((s) => typeof s.ms === "number" && s.ms >= 0));
  check("记下了本地测试站的真实 URL", (t.steps || []).some((s) => String(s.url || "").startsWith(BASE)), JSON.stringify((t.steps || []).slice(-3).map((s) => s.url)));
  check("前面故意失败的那些步都被点名了", (t.failedSteps || []).length > 0, JSON.stringify(t.failedSteps));
  check("给出了现在页面的实测状态", !!t.currentPage && typeof t.currentPage.url === "string", JSON.stringify(t.currentPage));
  check("明确区分「当时的页面」和「现在的页面」", /currentPage 是\*\*现在\*\*的实测页面/.test(t.currentPageNote || ""), t.currentPageNote);
  check("明确警告不能拿它当重放脚本", /不是重放脚本/.test(t.caution || "") && /ref 一定已经失效/.test(t.caution || ""), t.caution);

  // 前面第 3 节调过一次 revealSecrets:true（拿到过 tok_secret_value_12345 原文）。
  // 那个原文绝不能出现在 trace 里，更不能落到磁盘上。
  const f = t.file;
  check("trace 落盘到了指定目录", typeof f === "string" && f.startsWith(TRACE_DIR), String(f));
  const onDisk = fs.readFileSync(f, "utf8");
  // 先确认这几步真的被记下来了，否则「没有凭据原文」可能只是因为压根没记——
  // 那是个恒真断言，等于没测
  const detailSteps = (t.steps || []).filter((s) => s.tool === "browser_request_detail");
  check("凭据类调用确实进了 trace（否则下面的断言是恒真的）", detailSteps.length >= 2 && detailSteps.every((s) => !!s.args?.requestId), JSON.stringify(detailSteps.map((s) => s.args)));
  check("凭据原文没进内存里的 trace", !JSON.stringify(t).includes("tok_secret_value_12345"));
  check("凭据原文没落到磁盘上", !onDisk.includes("tok_secret_value_12345"));
  check("连 sw.js 打码时留的前缀也没落盘", !onDisk.includes("tok_se"), onDisk.slice(0, 120));
  const revealStep = (t.steps || []).find((s) => s.args && s.args.revealSecrets === true);
  check("带 revealSecrets 的那步被标成「结果没记」", !!revealStep && /revealSecrets/.test(revealStep.resultNote || ""), JSON.stringify(revealStep || null).slice(0, 160));
  check("截图的 base64 没落盘", !/"image":"[A-Za-z0-9+/]{200}/.test(onDisk));
  check("落盘文件每行都不超过 4KB", Math.max(...onDisk.split("\n").map((l) => l.length)) < 4096, String(Math.max(...onDisk.split("\n").map((l) => l.length))));
}

section("13c. 操作留痕：中途断了能指出断在哪一步");
{
  // 复现用户描述的那种链路：开页 → 读页面 → 点 → 输入 → 提交 → 页面变了 → 再点就断。
  // 用独立会话跑，步号才是确定的。
  const C = client("e2e-trace-C");
  await C.init();
  const PW = "P@ssw0rd-不该落盘-9527";

  await C.call("browser_new_tab", { url: BASE, label: "E2E trace 断点" }); // 1
  const pg = await C.call("browser_read_page"); // 2
  const ref = (n) => (pg.elements || []).find((e) => (e.name || "").includes(n))?.ref;
  await C.call("browser_click", { ref: ref("GET 用户") }); // 3
  await C.call("browser_type", { text: PW, ref: (pg.elements || []).find((e) => e.role === "textbox")?.ref }); // 4
  await C.call("browser_click", { ref: ref("提交搜索") }); // 5
  // 页面在我们手里变了（等价于闪断后重渲染、元素消失）
  await C.call("browser_eval", { expression: "window.aicHideBtn()" }); // 6
  const boom = await C.expectFail("browser_click", { ref: ref("会被藏起来的按钮") }); // 7 必失败
  check("第 7 步确实失败了", !!boom && /不可操作/.test(boom), String(boom).slice(0, 120));

  const t = await C.call("browser_trace");
  check("trace 数出来正好 7 步", t.totalSteps === 7, `${t.totalSteps} 步: ${JSON.stringify((t.steps || []).map((s) => s.tool))}`);
  check("一眼指出断在第 7 步", t.lastFailedStep === 7 && (t.failedSteps || []).join() === "7", JSON.stringify(t.failedSteps));
  const bad = (t.steps || []).find((s) => s.n === 7);
  check("断的那一步带 FAILED 标记", bad?.FAILED === true, JSON.stringify(bad).slice(0, 120));
  check("断的那一步带错误原文", /不可操作（hidden）/.test(bad?.error || ""), bad?.error);
  check("断的那一步记了当时在哪个页面", String(bad?.url || "").startsWith(BASE) && /测试台/.test(bad?.title || ""), `${bad?.url} / ${bad?.title}`);
  check("断的那一步记了点的是哪个 ref", bad?.args?.ref === ref("会被藏起来的按钮"), JSON.stringify(bad?.args));
  check("断之前 6 步都记着成功", (t.steps || []).filter((s) => s.n < 7).every((s) => s.ok === true));
  check("断之前每一步的工具名对得上", (t.steps || []).map((s) => s.tool).join(",") ===
    "browser_new_tab,browser_read_page,browser_click,browser_type,browser_click,browser_eval,browser_click",
    JSON.stringify((t.steps || []).map((s) => s.tool)));

  const d = await C.call("browser_trace", { step: 7 });
  check("step:7 拿得到完整详情", d.step?.n === 7 && d.step?.tool === "browser_click");
  check("详情里错误原文是完整的下一步指引", /重新 browser_read_page 取新的 ref/.test(d.step?.error || ""), (d.step?.error || "").slice(0, 160));
  check("详情带前一步是什么", d.prev?.n === 6 && d.prev?.tool === "browser_eval", JSON.stringify(d.prev));

  const only = await C.call("browser_trace", { onlyFailed: true });
  check("onlyFailed 只剩那一步", (only.steps || []).length === 1 && only.steps[0].n === 7, JSON.stringify((only.steps || []).map((s) => s.n)));

  // 输进页面的文本一律只记长度：密码、验证码、卡号都从这个字段进去，而 trace 要落盘
  const typed = (t.steps || []).find((s) => s.tool === "browser_type");
  check("输入的文本被打码", /已打码/.test(JSON.stringify(typed?.args || {})), JSON.stringify(typed?.args));
  const disk = fs.readFileSync(t.file, "utf8");
  check("输入的文本没明文落盘", !disk.includes("P@ssw0rd") && !disk.includes("不该落盘"), disk.slice(0, 120));
  check("但记得住是在哪个输入框输的", !!typed?.args?.ref, JSON.stringify(typed?.args));

  // 页面 URL 要跟着页面走，不能停在第一次开页时的地址
  await C.call("browser_navigate", { url: BASE + "/heavy" }); // 8
  const boom2 = await C.expectFail("browser_click", { ref: "ref_999" }); // 9
  check("导航后再失败一次", !!boom2, String(boom2).slice(0, 80));
  const t2 = await C.call("browser_trace", { step: 9 });
  check("新失败步记的是新页面的 URL", String(t2.step?.page?.url || "").endsWith("/heavy"), t2.step?.page?.url);
  check("失败步号累积得上", (t2.failedSteps || []).join() === "7,9", JSON.stringify(t2.failedSteps));
  C.kill();
}

section("13d. 操作留痕：多会话并发不串账");
{
  const D1 = client("e2e-trace-D1");
  const D2 = client("e2e-trace-D2");
  await Promise.all([D1.init(), D2.init()]);

  await Promise.all([
    D1.call("browser_new_tab", { url: BASE + "/?who=D1", label: "E2E trace D1" }),
    D2.call("browser_new_tab", { url: BASE + "/?who=D2", label: "E2E trace D2" }),
  ]);
  // 交错着跑，其中 D2 多一步失败
  await Promise.all([
    D1.call("browser_eval", { expression: "location.search" }),
    D2.call("browser_eval", { expression: "location.search" }),
  ]);
  await Promise.all([
    D1.call("browser_read_page"),
    D2.expectFail("browser_click", { ref: "ref_888" }),
  ]);

  const t1 = await D1.call("browser_trace");
  const t2 = await D2.call("browser_trace");
  check("D1 只记到自己的 3 步", t1.totalSteps === 3, `${t1.totalSteps}`);
  check("D2 只记到自己的 3 步", t2.totalSteps === 3, `${t2.totalSteps}`);
  // 比的是「两个会话各记各的、互不串台」，不是「名字必须叫某个字面值」——
  // 会话 id 带本次跑的唯一后缀（见 RUN_ID），拿 client 自报的 id 比才不会被后缀绊倒
  check(
    "会话名各归各的",
    t1.session === D1.sessionId && t2.session === D2.sessionId && t1.session !== t2.session,
    `${t1.session} / ${t2.session}`
  );
  check("D2 的失败没算到 D1 头上", (t1.failedSteps || []).length === 0 && (t2.failedSteps || []).join() === "3", `D1=${JSON.stringify(t1.failedSteps)} D2=${JSON.stringify(t2.failedSteps)}`);
  check("D1 的步骤只带自己那个页面", (t1.steps || []).every((s) => !String(s.url || "").includes("who=D2")), JSON.stringify((t1.steps || []).map((s) => s.url)));
  check("D2 的步骤只带自己那个页面", (t2.steps || []).every((s) => !String(s.url || "").includes("who=D1")), JSON.stringify((t2.steps || []).map((s) => s.url)));
  check("两个会话写的是两个文件", t1.file !== t2.file, `${t1.file} / ${t2.file}`);
  check("D1 的文件里没有 D2 的痕迹", !fs.readFileSync(t1.file, "utf8").includes("who=D2"));
  check("D2 的文件里没有 D1 的痕迹", !fs.readFileSync(t2.file, "utf8").includes("who=D1"));

  // 会话重开后靠磁盘找回上次的进度——SESSION_ID 换了，内存里那份没了
  const listed = await D1.call("browser_trace", { list: true });
  check("能列出本机最近的会话 trace", (listed.files || []).length >= 3, `${(listed.files || []).length} 个`);
  const back = await D1.call("browser_trace", { session: D2.sessionId });
  check("能读回另一个会话磁盘上的 trace", back.totalSteps === 3, `${back.totalSteps}`);
  check("读回来的也带着失败步", (back.failedSteps || []).join() === "3", JSON.stringify(back.failedSteps));
  check("读磁盘那份也警告不要重放", /不是重放脚本/.test(back.caution || ""));

  D1.kill();
  D2.kill();
}

// browser_cdp 是原始直通，它一度整个绕过 assertNavigable 那道 URL 白名单：
// `Page.navigate({url:"file:///…"})` 一步就落到 file: 页面，调试器跨导航存活，
// 再一次 read_page 就是任意本机文件读取（完整攻击链见 sw.js 里 assertNavigable 的头注释）。
//
// 这一节和 test-sw.mjs 里那批 mock 测试是**两回事**：mock 只能验「我们抛错了、没下发」，
// 验不了「浏览器真的没被导走」。而后者才是这道闸要保证的事——万一哪天拦截时机改到
// 下发之后，mock 全绿而页面已经在 file: 上了。所以这里必须真机断言页面还停在原处。
section("13f. cdp_raw 不许绕过 URL 白名单（真机断言页面没被导走）");
{
  const G = client("cdpgate");
  await G.init();
  try {
    await G.call("browser_new_tab", { url: `${BASE}/`, label: "cdpgate" });
    const before = (await G.call("browser_status")).target?.url || "";

    const e1 = await G.expectFail("browser_cdp", { method: "Page.navigate", params: { url: "file:///etc/passwd" } });
    check("cdp_raw 的 Page.navigate 挡住 file://", !!e1 && /file|本机文件/.test(e1), String(e1).slice(0, 160));
    // 控制字符变体：检查口径必须和 Chrome 的解析口径一致（剥掉 \t\n\r 再取协议）
    const e2 = await G.expectFail("browser_cdp", { method: "Page.navigate", params: { url: "fi\tle:///etc/passwd" } });
    check("控制字符变体也挡得住", !!e2 && /file|本机文件/.test(e2), String(e2).slice(0, 160));
    const e3 = await G.expectFail("browser_cdp", { method: "Page.setDownloadBehavior", params: { behavior: "allow", downloadPath: "/tmp" } });
    check("cdp_raw 拒绝 setDownloadBehavior（任意路径落盘）", !!e3, String(e3).slice(0, 160));

    // 真机才验得了的那一条：页面必须还停在原处，一步都没被导走
    const after = (await G.call("browser_status")).target?.url || "";
    check("页面确实没被导走（仍停在测试站）", after === before && /^http/.test(after), `${before} → ${after}`);
    const pg = await G.call("browser_read_page", {});
    check("读回来的也不是本机文件内容", !/root:.*:0:0:/.test(JSON.stringify(pg)), JSON.stringify(pg).slice(0, 120));

    // 闸只挡该挡的：正常 CDP 命令照常能用
    const ok = await G.call("browser_cdp", { method: "DOM.getDocument", params: {} });
    check("正常 CDP 命令不受影响", !!(ok?.result?.root || ok?.result), JSON.stringify(ok).slice(0, 120));

    await G.call("browser_close_all", {});
  } finally {
    G.kill();
  }
}

// cookie 导出的**明文去向**跨了三层：MCP 协议层（prepare/post）→ 工具层（sw.js）→
// saveCookies 落盘。这条链一直没有任何一层测到——npm test 没有真浏览器，而本文件此前
// 只测了 as_curl 的 Cookie 头，没测导出/导入往返。
//
// 接缝正好压在两条相反的要求上：扩展侧默认把 value 打成「«已打码 N 字符»」（纵深防御，
// 挡绕过 MCP 的裸 socket 客户端），而 saveCookies 要拿**真值**才写得出可用的导出文件。
// 于是 MCP 这条可信链路必须显式带 `_internalReveal:true` 索要真值。
//
// 少了那一行的故障形态是**静默的**（2026-08-14 对照组实测）：导出文件里全是打码值，
// 导入照样报 imported>0、missing 为空，但登录态根本没过去——正是 cookies_export 工具
// 描述里点名的头号症状「导入成功但仍未登录」。而那个状态下 npm test 全绿。
// 0.49 起这一段在**桌面模式**下测的是另一件事：按域授权闸（sw.js 的 cookieLoanGate）。
// 那道闸就挂在真值离开扩展的那一刻，所以「未授权也能导出明文」这个前提在桌面模式下
// 已经不成立了——原来那组断言现在等于在断言闸坏了。
//
// **上面那条静默故障的覆盖没有丢，只是换了地方**：`_internalReveal` 那道接缝与模式无关
// （MCP 侧的 prepare 恒带它，两种模式同一条路），而 CLI 模式的闸按设计放行，
// 所以整条明文往返由 `scripts/e2e-concurrency.mjs` 的迁移一节钉着——那里断言的是
// 「导出文件里有 httpOnly 的明文值」+「另一个实例导入后服务端真的认这个身份」，
// 正是打码值骗不过去的那两条。
section("13j. 观察档：wait_for 的 js 点不动页面（断页面状态，不断返回值）");
// 缺陷取证（2026-09-06）：wait_for 的工具名在 observe 档，但它的 js 参数在扩展侧是
// **内联**进 Runtime.evaluate 跑的——观察档下实测填了表、点了提交按钮、读出了
// 密码/卡号/CVV 和 document.cookie 明文。弹窗上写的「不点、不填、不碰凭据」三句全不成立。
//
// 这一节按 CONTRIBUTING 的规矩断**页面自己的状态**（`#done` 还是不是「未提交」），
// 不断工具返回值：返回值是被测代码自己说的话，而这个 bug 的形态恰恰是「返回值看着正常」。
{
  // 配置真源是文件，改它就等于改所有正在跑的 server（fs.watch + 80ms 防抖）。
  // 跑完必须原样还回去——桌面模式下这份文件是**用户自己的**设置。
  const had = fs.existsSync(AIC_CONFIG_FILE);
  const backup = had ? fs.readFileSync(AIC_CONFIG_FILE) : null;
  let restored = false;
  const restoreProfile = () => {
    if (restored) return;
    restored = true;
    try {
      if (had) fs.writeFileSync(AIC_CONFIG_FILE, backup);
      else fs.rmSync(AIC_CONFIG_FILE, { force: true });
    } catch {}
  };
  // 中途崩了也要还回去：把用户的档位留在 observe 上，他下次用会以为工具坏了
  process.on("exit", restoreProfile);

  const O = client("e2e-observe");
  try {
    await O.init();
    fs.mkdirSync(path.dirname(AIC_CONFIG_FILE), { recursive: true });
    fs.writeFileSync(AIC_CONFIG_FILE, JSON.stringify({ version: 1, tools: { profile: "observe", disable: [], enable: [] } }, null, 2) + "\n");
    await sleep(800); // fs.watch + 80ms 防抖，给它一点时间重算工具表

    // 前提：档位真的切过去了。用一个只在完全档的工具确认，别只信配置文件写成功
    const off = await O.expectFail("browser_eval", { expression: "1+1" });
    check("前提：档位已切到观察（完全档的工具报「被用户关掉」）", /关掉了/.test(String(off)), String(off).slice(0, 160));

    const t = await O.call("browser_new_tab", { url: BASE + "/adopt", label: "E2E 观察档" });
    const before = await O.call("browser_read_page", { tabId: t.tabId, maxElements: 20 });
    check("前提：/adopt 一开始是「未提交」", /未提交/.test(before.text || ""), String(before.text || "").slice(0, 120));

    // ① 点按钮
    const e1 = await O.expectFail("browser_wait_for", { tabId: t.tabId, js: "(document.getElementById('submitBtn').click(),true)" });
    check("观察档下 wait_for 带 js 被拒", /任意 JS/.test(String(e1)), String(e1).slice(0, 200));
    check("拒绝时指路 selector / urlContains / textContains", /selector/.test(String(e1)) && /textContains/.test(String(e1)), String(e1).slice(0, 240));
    // ② 填表
    await O.expectFail("browser_wait_for", { tabId: t.tabId, js: "(document.getElementById('who').value='FAKE-张三',true)" });
    // ③ 读凭据
    const e3 = await O.expectFail("browser_wait_for", { tabId: t.tabId, js: "document.getElementById('pw').value" });
    check("读密码那条同样被拒，且返回里没有页面上的值", /任意 JS/.test(String(e3)) && !String(e3).includes("hunter2"), String(e3).slice(0, 200));
    // ④ batch 里藏着也不行
    const e4 = await O.expectFail("browser_batch", {
      tabId: t.tabId,
      steps: [{ tool: "browser_wait_for", args: { js: "(document.getElementById('submitBtn').click(),true)" } }],
    });
    check("batch 里藏 wait_for+js 也被拦，且整批不跑", /任意 JS/.test(String(e4)) && /什么都没做/.test(String(e4)), String(e4).slice(0, 240));

    // **判据在页面自己身上**：三次调用之后 #done 必须还是「未提交」，who 也必须是空的
    const after = await O.call("browser_read_page", { tabId: t.tabId, maxElements: 60 });
    check("页面没被点过：#done 仍是「未提交」", /未提交/.test(after.text || "") && !/提交成功/.test(after.text || ""), String(after.text || "").slice(0, 160));
    const who = (after.elements || []).find((e) => String(e.name || "").includes("姓名"));
    check("页面没被填过：姓名框里没有 FAKE-张三", !JSON.stringify(after).includes("FAKE-张三"), JSON.stringify(who || null).slice(0, 160));

    // 不带 js 的等待在这一档必须照常可用（这一档的主业就是等条件成立）
    const w = await O.call("browser_wait_for", { tabId: t.tabId, selector: "#done", timeoutMs: 3000 });
    check("观察档下不带 js 的 wait_for 照常可用", w.matched === true, JSON.stringify(w).slice(0, 160));

    await O.call("browser_close_all", {});
  } finally {
    restoreProfile();
    await sleep(400); // 让别的 server 把档位读回去，别把后面的小节按在观察档上
    O.kill();
  }
  // 还原核对：这份文件在桌面模式下是用户自己的设置，必须一个字节不差
  const now = fs.existsSync(AIC_CONFIG_FILE) ? fs.readFileSync(AIC_CONFIG_FILE) : null;
  check("跑完把档位配置原样还回去了", had ? Buffer.compare(now || Buffer.alloc(0), backup) === 0 : now === null, `had=${had}`);
}

section("13e. cookie 导出的按域授权闸（桌面模式）");
// 闸在 CLI 模式**按设计放行**（sw.js 的 cookieLoanGate 开头：那个模式没有弹窗可点、
// profile 是 agent 自己的隔离实例），所以「未授权必须被拒」这组断言在 CLI 模式下
// 断言的是设计上不存在的行为。明说成跳过，不许伪装成通过；CLI 模式的明文往返
// 由 e2e-concurrency.mjs 的迁移一节钉着（见本节上方的长注释）。
if ((process.env.STAGEFINCH_E2E_NO_EXTENSION ?? process.env.AGENT_IN_CHROME_E2E_NO_EXTENSION) === "1") {
  console.log("  \x1b[33m略\x1b[0m 这一节只对桌面模式成立（CLI 模式的闸按设计放行，覆盖在 e2e-concurrency 的迁移一节）");
} else {
  const C = client("cookiegate");
  await C.init();
  const cookieDir = path.join(os.homedir(), ".stagefinch", "cookies");
  const listing = () => { try { return fs.readdirSync(cookieDir); } catch { return []; } };
  const before = listing();
  try {
    await C.call("browser_new_tab", { url: `${BASE}/auth/login`, label: "cookiegate" });
    const me = await C.call("browser_eval", { expression: `fetch('/auth/me').then(r=>r.json())` });
    const sid = me?.value?.sid ?? me?.sid;
    check("前提：拿到一个 HttpOnly 会话 cookie", typeof sid === "string" && sid.length > 5, JSON.stringify(me).slice(0, 200));

    // 没有人在弹窗上点过「允许」，所以这一次必须被拒
    const err = await C.expectFail("browser_cookies_export", { domains: ["127.0.0.1"] });
    check("未授权的导出被拒绝", typeof err === "string" && err.length > 0, String(err).slice(0, 200));
    check("拒绝文案点名了是哪个域", /127\.0\.0\.1/.test(String(err)), String(err).slice(0, 200));
    check("拒绝文案指出了下一步（去扩展弹窗授权）", /弹窗|授权/.test(String(err)), String(err).slice(0, 200));
    check("拒绝时返回里没有 cookie 明文", sid ? !String(err).includes(sid) : false, String(err).slice(0, 200));

    // 闸在扩展侧就抛了，MCP 侧的 saveCookies 根本没轮到 —— 一个文件都不该多出来
    const added = listing().filter((f) => !before.includes(f));
    check("被拒时一个导出文件都没落盘", added.length === 0, JSON.stringify(added));

    // 不带 revealSecrets 也一样被拒，而且这是对的：MCP 侧的 prepare **恒带**
    // `_internalReveal:true`（明文去哪由 saveCookies 定夺，不由扩展定夺），所以经 MCP
    // 的每一次导出都要过闸。sw.js 里「打码那条路不拦」针对的是**绕过 MCP 的裸 socket
    // 客户端**——它不带那个标志，从这里够不着，别拿这条来断言。
    const err2 = await C.expectFail("browser_cookies_export", { domains: ["127.0.0.1"] });
    check("不带 revealSecrets 的导出同样被拒（prepare 恒索要真值）", typeof err2 === "string" && err2.length > 0, String(err2).slice(0, 160));

    await C.call("browser_close_all", {});
  } finally {
    // 被拒的路径不该产生文件；万一产生了，别把它留在用户目录里
    for (const f of listing().filter((x) => !before.includes(x))) {
      try { fs.unlinkSync(path.join(cookieDir, f)); } catch {}
    }
    C.kill();
  }
}

// `cookies_import({clearFirst:true})` 的爆炸半径是**不可逆的**：清错一个域，用户那个站点
// 的登录态当场没了，而这条链上没有任何一处要人点一下。所以「只清 payload 点名的域」这条
// 不变量必须在真浏览器里钉住——假 chrome 里那份单测证明不了 Chrome 的口径：
// jar 里的 domain 带不带前导点、httpOnly 的行删不删得动、`Network.deleteCookies` 认不认
// 这套 name+domain+path，全是只有真 Chrome 才答得出的问题。
//
// 域名全部用 `*.localhost` 下的自造名字（Chrome 把 *.localhost 直接解析到回环，
// 不用改 /etc/hosts）：一来同一个 fixture 端口就能造出好几个**不同的 cookie 域**，
// 二来这一节会真的删 cookie，用 127.0.0.1 / localhost 就等于在桌面模式下删用户本地
// 开发站点的登录态。这几个名字不可能和真站点撞上，删了也不心疼。
section("13g. cookies_import 的 clearFirst 只清 payload 点名的域（真浏览器）");
{
  const K = client("clearfirst");
  await K.init();
  const PORT = new URL(BASE).port;
  const DA = "aic-e2e-a.localhost";        // 被清的域
  const DB = "aic-e2e-b.localhost";        // 旁观域：必须原样活着
  const DBSUB = "sub.aic-e2e-b.localhost"; // DB 的子域：清 DB 时不许连坐
  const DKEEP = "aic-e2e-keep.localhost";  // 全程旁观，一条都不许少
  const DDOT = "aic-e2e-dot.localhost";    // 前导点归一化
  const DNONE = "aic-e2e-none.localhost";  // 本来就没有旧行
  const isOurs = (d) => /(^|\.)aic-e2e-[a-z]+\.localhost$/.test(String(d).replace(/^\./, ""));
  /**
   * 这一节关心的那几个域的 {name, domain} 快照。走 cdp_raw，绕开导出侧的按域授权闸。
   *
   * **必须按 url 收窄，不能 `Storage.getCookies` 拉整个 jar**（2026-09-07 踩的）：
   * 桌面模式跑在用户真实 profile 上，那本 jar 会一直长。实测某一轮它是 **400754 字符**，
   * 而这里原来写的是 `maxChars: 400000`——超一点点就整包变成
   * `{truncated:true, json:"<凭据已隐去…>"}`，`r.result.cookies` 根本不存在，
   * `jar()` 于是安静地回 `[]`，四条断言一起红成「前提：DA 上有 httpOnly 的会话 cookie — []」。
   * 症状看着像 cookie 没种上，实际是**我们自己把结果截断了**，而且阈值跟着用户攒了多少
   * cookie 走——同一份代码今天绿明天红。`Network.getCookies` 带 urls 只回这几个域，
   * 几百字节，跟用户攒了多少 cookie 无关。
   */
  const PROBE_URLS = [DA, DB, DBSUB, DKEEP, DDOT, DNONE].map((d) => `http://${d}:${PORT}/`);
  const jar = async () => {
    const r = await K.call("browser_cdp", { method: "Network.getCookies", params: { urls: PROBE_URLS } });
    return (r?.result?.cookies || r?.cookies || []).map((c) => ({ name: c.name, domain: c.domain, httpOnly: !!c.httpOnly }));
  };
  const on = (rows, d) => rows.filter((c) => c.domain.replace(/^\./, "") === d);
  try {
    // 开局先把这几个域上的残留清掉。上一轮**崩在这一节之前**时收尾那段跑不到，
    // 留下来的行会让「域上本来就没有旧行时 clearedDomains 是空的」这类断言假红。
    // 只删这几个测试域，用户自己的 cookie 一条都不碰（不许用 Storage.clearCookies）。
    // cdp_raw 只对**接管中的**标签页有效，所以先开一张（测试站根目录，不种 cookie）
    await K.call("browser_new_tab", { url: BASE, label: "clearfirst" });
    for (const c of await jar())
      await K.call("browser_cdp", { method: "Network.deleteCookies", params: { name: c.name, domain: c.domain } });
    check("开局这几个测试域上没有上一轮的残留", (await jar()).length === 0, JSON.stringify(await jar()));
    // 种基线：/auth/login 的 Set-Cookie 给的是**真 httpOnly** 的会话 cookie
    // （注入路造不出这种行，而它恰恰是「清场清没清干净」最要紧的那一条）
    await K.call("browser_navigate", { url: `http://${DA}:${PORT}/auth/login` });
    await K.call("browser_eval", { expression: `document.cookie='aic_a=1; path=/'; 'ok'` });
    for (const d of [DB, DBSUB, DKEEP, DDOT]) {
      await K.call("browser_navigate", { url: `http://${d}:${PORT}/auth/login` });
      await K.call("browser_eval", { expression: `document.cookie='aic_mark=1; path=/'; 'ok'` });
    }
    const base = await jar();
    check("前提：DA 上有 httpOnly 的会话 cookie", on(base, DA).some((c) => c.name === "zc_sid" && c.httpOnly), JSON.stringify(on(base, DA)));
    check("前提：五个测试域各自都有 cookie", [DA, DB, DBSUB, DKEEP, DDOT].every((d) => on(base, d).length >= 2), JSON.stringify(base.filter((c) => isOurs(c.domain))).slice(0, 300));

    // —— 主场景：只清 DA ——
    const r1 = await K.call("browser_cookies_import", {
      clearFirst: true,
      cookies: [{ name: "aic_imported", value: "v1", domain: DA, path: "/" }],
    });
    const j1 = await jar();
    check("clearedDomains 只报了 payload 点名的那一个域", JSON.stringify(r1.clearedDomains) === JSON.stringify([DA]), JSON.stringify(r1.clearedDomains));
    check("DA 的旧 cookie（含 httpOnly 的）全没了", on(j1, DA).every((c) => c.name === "aic_imported"), JSON.stringify(on(j1, DA)));
    check("导入的那条真的种上了", on(j1, DA).some((c) => c.name === "aic_imported") && r1.imported === 1, JSON.stringify(r1).slice(0, 160));
    check("旁观域 DB 一条不少", on(j1, DB).length === on(base, DB).length, `${on(base, DB).length} → ${on(j1, DB).length}`);
    check("旁观域 DKEEP 一条不少", on(j1, DKEEP).length === on(base, DKEEP).length, `${on(base, DKEEP).length} → ${on(j1, DKEEP).length}`);
    check("clearedNote 说得出清的是哪个域", typeof r1.clearedNote === "string" && r1.clearedNote.includes(DA), String(r1.clearedNote).slice(0, 160));

    // —— 子域不连坐：清 DB 不许带走 sub.DB ——
    const r2 = await K.call("browser_cookies_import", {
      clearFirst: true,
      cookies: [{ name: "aic_imported_b", value: "v1", domain: DB, path: "/" }],
    });
    const j2 = await jar();
    check("清 DB 时 clearedDomains 里没有它的子域", JSON.stringify(r2.clearedDomains) === JSON.stringify([DB]), JSON.stringify(r2.clearedDomains));
    check("DB 的旧 cookie 没了", on(j2, DB).every((c) => c.name === "aic_imported_b"), JSON.stringify(on(j2, DB)));
    check("子域 sub.DB 的 cookie 原样活着（域匹配只认完全相等）", on(j2, DBSUB).length === on(base, DBSUB).length, `${on(base, DBSUB).length} → ${on(j2, DBSUB).length}`);

    // —— 前导点归一化：payload 写 `.域`，要清得掉 jar 里 hostOnly 的那条 ——
    const r3 = await K.call("browser_cookies_import", {
      clearFirst: true,
      cookies: [{ name: "aic_imported_dot", value: "v1", domain: "." + DDOT, path: "/" }],
    });
    const j3 = await jar();
    check("payload 带前导点也认得出是同一个域", r3.clearedDomains.includes(DDOT), JSON.stringify(r3.clearedDomains));
    check("DDOT 上 hostOnly 的旧 cookie 被清掉了", !on(j3, DDOT).some((c) => c.name === "zc_sid"), JSON.stringify(on(j3, DDOT)));

    // —— 没有旧行的域：什么都不清，也不能顺手清别人 ——
    const r4 = await K.call("browser_cookies_import", {
      clearFirst: true,
      cookies: [{ name: "aic_imported_none", value: "v1", domain: DNONE, path: "/" }],
    });
    const j4 = await jar();
    check("域上本来就没有旧行时 clearedDomains 是空的", Array.isArray(r4.clearedDomains) && r4.clearedDomains.length === 0, JSON.stringify(r4.clearedDomains));
    check("空清场之后 DKEEP 仍然一条不少", on(j4, DKEEP).length === on(base, DKEEP).length, `${on(base, DKEEP).length} → ${on(j4, DKEEP).length}`);
    check("空清场之后 sub.DB 仍然一条不少", on(j4, DBSUB).length === on(base, DBSUB).length, `${on(base, DBSUB).length} → ${on(j4, DBSUB).length}`);

    // payload 为空则整个调用就被拒（`clearFirst:true` + 空数组不构成一条「清空浏览器」的路）
    const e5 = await K.expectFail("browser_cookies_import", { clearFirst: true, cookies: [] });
    check("clearFirst 配空 payload 直接被拒", typeof e5 === "string" && /需要 cookies/.test(e5), String(e5).slice(0, 160));
    const j5 = await jar();
    check("被拒之后 jar 一条都没少", j5.filter((c) => isOurs(c.domain)).length === j4.filter((c) => isOurs(c.domain)).length, `${j4.filter((c) => isOurs(c.domain)).length} → ${j5.filter((c) => isOurs(c.domain)).length}`);

  } finally {
    // 这一节种下的 cookie 全部收掉：桌面模式下这些行留在的是**用户自己的 profile**。
    // 顺序要紧：cdp_raw 要有目标标签页才走得动，所以收 cookie 必须排在 close_all 前面
    try {
      const left = await K.call("browser_cdp", { method: "Storage.getCookies", params: {}, maxChars: 400000 });
      const ours = (left?.result?.cookies || left?.cookies || []).filter((x) => isOurs(x.domain));
      for (const c of ours)
        await K.call("browser_cdp", { method: "Network.deleteCookies", params: { name: c.name, domain: c.domain, path: c.path } }).catch(() => {});
      const rest = await K.call("browser_cdp", { method: "Storage.getCookies", params: {}, maxChars: 400000 });
      check("收尾：这一节种下的 cookie 一条不剩", (rest?.result?.cookies || rest?.cookies || []).every((x) => !isOurs(x.domain)), JSON.stringify((rest?.result?.cookies || rest?.cookies || []).filter((x) => isOurs(x.domain)).map((x) => x.domain)));
    } catch (e) {
      check("收尾：这一节种下的 cookie 一条不剩", false, String(e.message).slice(0, 160));
    }
    await K.call("browser_close_all", {}).catch(() => {});
    K.kill();
  }
}

section("13h. CLI 模式：浏览器中途死掉，server 自己把它拉回来");
//
// 桌面模式里 host 断了会自动重拨；CLI 模式的浏览器是 server 自己起的，它死了
// （用户关掉、崩了、被 --stop 收了）以前只能重启整个 MCP server。现在两条传输层
// 对「浏览器侧断了」的处理一致：server 重新起一个，把工具层换绑过去。
//
// 这一节用 `kill -9` 打死浏览器——走不到任何 exit 处理器，和真崩一模一样——
// 然后看下一次工具调用能不能照常跑通。两种传输各来一遍：管道模式浏览器绑着
// server 的 fd，端口模式（KEEP=1）浏览器是 detached 的，恢复路径不同。
if ((process.env.STAGEFINCH_E2E_NO_EXTENSION ?? process.env.AGENT_IN_CHROME_E2E_NO_EXTENSION) !== "1") {
  console.log("  \x1b[33m略\x1b[0m 这一节只对 CLI 模式成立（桌面模式的浏览器是用户开的，不归 server 管）");
} else {
  const { readProfileRecord } = await import("../mcp/cdp/browser-launch.mjs");
  const RECOVER_TMP = fs.mkdtempSync(path.join(os.tmpdir(), "aic-e2e-recover-"));
  // unix socket 路径上限 104 字节，/var/folders/... 那种临时目录拼不下
  const sockDir = path.join(os.homedir(), ".stagefinch");
  fs.mkdirSync(sockDir, { recursive: true });

  /** 起一个 CLI 模式的 MCP server 子进程，说 JSON-RPC */
  const startCliServer = (env) => {
    const p = spawn(process.execPath, [path.join(ROOT, "mcp", "server.mjs")], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...env },
    });
    let buf = "";
    let err = "";
    const w = new Map();
    let n = 0;
    p.stdout.setEncoding("utf8");
    p.stdout.on("data", (c) => {
      buf += c;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const l = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!l) continue;
        try {
          const m = JSON.parse(l);
          const f = w.get(m.id);
          if (f) {
            w.delete(m.id);
            f(m);
          }
        } catch {}
      }
    });
    p.stderr.setEncoding("utf8");
    p.stderr.on("data", (c) => (err += c));
    const rpc = (method, params) =>
      new Promise((res, rej) => {
        const id = ++n;
        const t = setTimeout(() => rej(new Error(method + " 超时")), 90000);
        w.set(id, (m) => {
          clearTimeout(t);
          res(m);
        });
        p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    return {
      proc: p,
      stderr: () => err,
      async init() {
        await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e-recover", version: "0" } });
        p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
      },
      async call(tool, args = {}) {
        const r = await rpc("tools/call", { name: tool, arguments: args });
        const text = r.result?.content?.[0]?.text ?? "";
        if (r.result?.isError) throw new Error(text);
        try {
          return JSON.parse(text);
        } catch {
          return text;
        }
      },
      kill() {
        try {
          p.kill();
        } catch {}
      },
    };
  };

  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  for (const [what, extra] of [
    ["管道传输（默认）", { STAGEFINCH_CDP_TRANSPORT: "pipe" }],
    ["端口传输 + STAGEFINCH_KEEP=1", { STAGEFINCH_CDP_TRANSPORT: "port", STAGEFINCH_KEEP: "1" }],
  ]) {
    const tag = Math.random().toString(36).slice(2, 8);
    const profile = path.join(RECOVER_TMP, `p-${tag}`);
    const sock = path.join(sockDir, `e2e-rec-${tag}.sock`);
    const S = startCliServer({
      STAGEFINCH_LAUNCH: "1",
      STAGEFINCH_HEADLESS: "1",
      STAGEFINCH_EXT_DIR: path.join(ROOT, "extension"),
      STAGEFINCH_PROFILE: profile,
      STAGEFINCH_SOCK: sock,
      STAGEFINCH_SESSION_ID: `e2e-recover-${tag}`,
      ...extra,
    });
    let lastPid = 0;
    try {
      await S.init();
      const st0 = await S.call("browser_status");
      check(`${what}：server 起来后浏览器连上了`, st0.connected === true, JSON.stringify(st0).slice(0, 160));
      const rec0 = readProfileRecord(profile);
      const pid0 = rec0?.pid;
      check(`${what}：拿得到浏览器 pid`, !!pid0 && alive(pid0), JSON.stringify(rec0).slice(0, 160));
      if (!pid0) throw new Error("拿不到浏览器 pid，后面的断言没有意义");

      // 真崩：SIGKILL 走不到任何 exit 处理器
      process.kill(pid0, "SIGKILL");
      const gone = await (async () => {
        for (let i = 0; i < 100; i++) {
          if (!alive(pid0)) return true;
          await sleep(50);
        }
        return false;
      })();
      check(`${what}：浏览器真的被打死了（这就是场景本体）`, gone);

      // 下一次工具调用就该照常跑通——恢复发生在这次调用的宽限期里
      const t0 = Date.now();
      const st1 = await S.call("browser_status");
      const ms = Date.now() - t0;
      check(`${what}：紧接着的第 1 次调用就恢复了（${ms}ms）`, st1.connected === true, JSON.stringify(st1).slice(0, 200));

      const rec1 = readProfileRecord(profile);
      lastPid = rec1?.pid || 0;
      check(`${what}：换的是一个新浏览器（pid 变了）`, lastPid > 0 && lastPid !== pid0 && alive(lastPid), `${pid0} -> ${lastPid}`);

      // 换绑之后工具层要真的能用：开页、读页面都走新那条 CDP 连接
      const t = await S.call("browser_new_tab", { url: BASE, label: "E2E 恢复后" });
      check(`${what}：恢复后开得出新标签页`, !!t.tabId, JSON.stringify(t).slice(0, 160));
      const pg = await S.call("browser_read_page", { tabId: t.tabId });
      check(`${what}：恢复后读得了页面`, /测试台/.test(pg.title || ""), String(pg.title));

      // 旧浏览器那张页的 tabId 不许还挂在账上（tabId 是 targetId 的 SHA1，
      // 留着就会在新浏览器里指到别的页或查无此页）
      const st2 = await S.call("browser_status");
      const ids = (st2.tabs || []).map((x) => x.tabId);
      check(`${what}：账上只剩恢复之后开的那张页`, ids.length === 1 && ids[0] === t.tabId, JSON.stringify(ids));
    } catch (e) {
      check(`${what}：整条恢复链路跑通`, false, `${e?.message || e} | stderr: ${S.stderr().slice(-300)}`);
    } finally {
      S.kill();
      await sleep(300);
      // KEEP=1 那一轮的浏览器是特意留下来的，本轮跑完要自己收掉
      for (const pid of [lastPid]) {
        if (pid && alive(pid)) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
        }
      }
      // SIGKILL 是异步的：信号发完进程未必已经死透，子进程更是还活着继续写 profile。
      // 先等主进程 pid 消失，再等这份 profile 上一个进程都不剩，否则下面删目录会
      // 撞上「删到一半又被写回文件」的 ENOTEMPTY。
      if (lastPid) {
        for (let i = 0; i < 60 && alive(lastPid); i++) await sleep(50);
      }
      await waitProfileQuiet(profile);
      try {
        fs.unlinkSync(sock);
      } catch {}
    }
  }
  removeDirRetry(RECOVER_TMP);
}

// ---------------------------------------------------------------------------
// 页面自开的新页（target=_blank / window.open）要当场归到本会话名下，并且当场
// 带上接管遮蔽。用户报的形态是「点了跳转链接，新开的标签页没被 Agent 接管」。
//
// 判据是因果不是形状：认领只认「刚才哪张 agent 页发过 Page.windowOpen」。
// 真机取证（2026-09-05，用户自己的 Chrome）：onCreated 那一刻新页的 url 和
// pendingUrl 都是空的，openerTabId 指的还是活动标签页——按形状判一张都认不出来。
// ---------------------------------------------------------------------------
section("13i. 页面自开的新页当场接管（因果归属 + 接管遮蔽）");
{
  const t = await A.call("browser_new_tab", { url: BASE + "/spawn", label: "E2E 自开页" });
  const st0 = await A.call("browser_status");
  const n0 = st0.tabCount;
  // 「谁是活动页」在自开页出生前后必须一样。修之前的扩展模式下这一条是红的：Chrome 把
  // target=_blank 开出来的新页直接放到前台（agent 的点击算用户手势），用户正看的那张
  // 当场被换掉——2026-09-06 用户报的「agent 打开标签页时抢前台」就是它。
  // CLI/headless 只有一个虚拟窗口、活动页只跟着 shim 自己的 Target.activateTarget 走，
  // 抢前台这件事在这里本来就不发生；这条断的是「我们没有主动换活动页，也没在还前台
  // 的时候还错人」。抢前台本身的机制与边界见 docs/ARCHITECTURE.md。
  const activeBefore = ((await A.call("browser_tabs_list")).tabs || []).filter((x) => x.active).map((x) => x.tabId);

  await A.call("browser_click", { tabId: t.tabId, selector: "#a-blank" });
  await sleep(1500);
  const activeAfter = ((await A.call("browser_tabs_list")).tabs || []).filter((x) => x.active).map((x) => x.tabId);
  check(
    "自开页出生前后，活动页没被换掉",
    JSON.stringify(activeBefore) === JSON.stringify(activeAfter),
    JSON.stringify({ activeBefore, activeAfter })
  );
  const st1 = await A.call("browser_status");
  check("target=_blank 开出的新页进了本会话清单", st1.tabCount === n0 + 1, JSON.stringify({ n0, now: st1.tabCount, tabs: st1.tabs.map((x) => x.url) }));
  const kid = (st1.tabs || []).find((x) => /spawn-child/.test(x.url || ""));
  check("清单里就是那张子页", !!kid, JSON.stringify(st1.tabs));

  if (kid) {
    // 「当场挂上调试器」的证据要在**任何针对这张页的工具调用之前**取到：
    // status 是会话级的（不按 tabId 走 withTarget），拿它问 attachedTabs 不会自证
    check("认领当场就挂上了调试器（不是等第一次工具调用才补）", (st1.attachedTabs || []).includes(kid.tabId), JSON.stringify(st1.attachedTabs));

    // 接管遮蔽在不在，由**页面自己**记的那一笔说了算（见夹具 /spawn-child 里的
    // __aicHostSeenAt）：事后 eval 去问的话，那次调用本身就会把遮蔽装上
    const seen = await A.call("browser_eval", { tabId: kid.tabId, expression: "window.__aicHostSeenAt" });
    check("接管遮蔽在页面出生的第一时间就在", typeof seen.value === "number" && seen.value < 2000, JSON.stringify(seen));
    const shield = await A.call("browser_eval", {
      tabId: kid.tabId,
      expression: "JSON.stringify({host: !!document.getElementById('__aic_cursor__'), shield: !!window.__aicShieldOn})",
    });
    const sv = JSON.parse(shield.value);
    check("光晕宿主与输入护盾都在", sv.host === true && sv.shield === true, shield.value);

    // 认领的页要能像 new_tab 开的页一样直接操作
    const pg = await A.call("browser_read_page", { tabId: kid.tabId });
    check("认领的页能直接读", /子页/.test(pg.title || ""), pg.title);
    await A.call("browser_type", { tabId: kid.tabId, selector: "#child-input", text: "接管了" });
    const typed = await A.call("browser_eval", { tabId: kid.tabId, expression: "document.getElementById('child-input').value" });
    check("认领的页能直接操作（输入真的落进去了）", typed.value === "接管了", JSON.stringify(typed));
  }

  // window.open 带尺寸参数的那种（OAuth 弹窗之流）同样要认领并带遮蔽
  await A.call("browser_click", { tabId: t.tabId, selector: "#b-popup" });
  await sleep(1500);
  const st2 = await A.call("browser_status");
  const pop = (st2.tabs || []).find((x) => /via=popup/.test(x.url || ""));
  check("window.open 的独立小窗也被认领", !!pop, JSON.stringify(st2.tabs.map((x) => x.url)));
  if (pop) {
    check("小窗也当场挂上了调试器", (st2.attachedTabs || []).includes(pop.tabId), JSON.stringify(st2.attachedTabs));
    const seen2 = await A.call("browser_eval", { tabId: pop.tabId, expression: "window.__aicHostSeenAt" });
    check("小窗的接管遮蔽也在出生第一时间就在", typeof seen2.value === "number" && seen2.value < 2000, JSON.stringify(seen2));
  }

  // 延迟 300ms 之后才 window.open 的：因果窗要罩得住
  await A.call("browser_click", { tabId: t.tabId, selector: "#b-delayed" });
  await sleep(1800);
  const st3 = await A.call("browser_status");
  check("延迟开出来的页也认领得到", (st3.tabs || []).some((x) => /via=delayed/.test(x.url || "")), JSON.stringify(st3.tabs.map((x) => x.url)));

  // 表单的 target=_blank：又一条 JS 路径，同样要认领
  await A.call("browser_click", { tabId: t.tabId, selector: "#b-form" });
  await sleep(1500);
  const stF = await A.call("browser_status");
  check("表单 target=_blank 开出的页也认领得到", (stF.tabs || []).some((x) => /via=form/.test(x.url || "")), JSON.stringify(stF.tabs.map((x) => x.url)));

  // 中键 / Cmd+左键：这条路上浏览器**不发 Page.windowOpen、也不设 opener**（独立 CDP
  // 探针坐实，见 docs/ARCHITECTURE.md）。修之前这两张页谁都不认领，close_all 只解组不关闭，
  // 用户手上留下没人记账的页。断的是账实一致，不是工具返回值。
  await A.call("browser_click", { tabId: t.tabId, selector: "#a-mid", button: "middle" });
  await sleep(1500);
  const stM = await A.call("browser_status");
  const mid = (stM.tabs || []).find((x) => /via=mid/.test(x.url || ""));
  check("中键点出来的新页被认领（浏览器一个因果信号都不给的那条路）", !!mid, JSON.stringify(stM.tabs.map((x) => x.url)));
  if (mid) check("中键那张页也当场挂上了调试器", (stM.attachedTabs || []).includes(mid.tabId), JSON.stringify(stM.attachedTabs));

  await A.call("browser_click", { tabId: t.tabId, selector: "#a-cmd", modifiers: [process.platform === "darwin" ? "cmd" : "ctrl"] });
  await sleep(1500);
  const stC = await A.call("browser_status");
  const cmdTab = (stC.tabs || []).find((x) => /via=cmd/.test(x.url || ""));
  check("Cmd/Ctrl+左键点出来的新页也被认领", !!cmdTab, JSON.stringify(stC.tabs.map((x) => x.url)));

  // 认领的页算「自己开的页」：close_all 按任务清时是关掉，不是解组还给用户
  const closed = await A.call("browser_close_all", { label: "E2E 自开页" });
  check(
    "close_all 把认领的页当自己开的页关掉（不是解组还人）",
    (closed.releasedCount || 0) === 0 && (closed.closedCount || 0) >= 4,
    JSON.stringify(closed).slice(0, 240)
  );
  check(
    "中键 / Cmd 开出的那两张也被关掉（修之前它们只会被解组还人）",
    (closed.closedCount || 0) >= 7 && (closed.releasedCount || 0) === 0,
    JSON.stringify(closed).slice(0, 300)
  );
}

section("13k. 不抢用户前台：用户在别的 app 时，自开的新页抢完当场还回去（桌面模式 / macOS）");
// 断的是**系统状态**（`lsappinfo` 报的前台 app），不是工具返回值——工具返回值正是当初
// 骗人的那个东西。抢前台那一行在 Chromium 浏览器进程里写死（见 docs/ARCHITECTURE.md
// 「前台保护」），扩展拦不住；这一节验的是本机侧那条因果归还路真的把它还回来了。
//
// 只在桌面模式跑：CLI/headless 模式下浏览器是我们自己起的、也没有扩展这一层，
// 「用户在别的 app」这个前提不存在。**不按「有没有 GUI 会话」跳过**——桌面模式本身
// 就意味着有一台真的桌面；拿不到前台（比如锁屏）算失败，不算跳过。
if ((process.env.STAGEFINCH_E2E_NO_EXTENSION ?? process.env.AGENT_IN_CHROME_E2E_NO_EXTENSION) === "1") {
  console.log("  \x1b[33m略\x1b[0m 这一节只对桌面模式成立（CLI 模式没有「用户在别的 app」这个前提）");
} else if (process.platform !== "darwin") {
  console.log("  \x1b[33m略\x1b[0m 本机侧前台归还目前只实现了 macOS（见 mcp/foreground-guard.mjs）");
} else {
  /** 当前前台 app 的 bundle id。lsappinfo 不需要任何 TCC 授权 */
  const frontApp = () => {
    const r = spawnSync("/usr/bin/lsappinfo", ["list"], { encoding: "utf8" });
    const out = String(r.stdout || "");
    const i = out.indexOf("(in front)");
    if (i < 0) return null;
    const m = /bundleID="([^"]+)"/.exec(out.slice(i, i + 400));
    return m ? m[1] : null;
  };
  const activate = (bid) => spawnSync("/usr/bin/open", ["-b", bid], { encoding: "utf8" });
  const USER_APP = "com.apple.TextEdit"; // 拿它当「用户正在用的 app」，实验完退出
  /** 等前台变成 want；等到了返回 true。切换是异步的，用轮询而不是拍一个固定 sleep */
  const waitFront = async (want, ms = 3000) => {
    const t0 = Date.now();
    for (;;) {
      if (frontApp() === want) return true;
      if (Date.now() - t0 > ms) return false;
      await sleep(120);
    }
  };

  // ---- 「用户自己切到浏览器」这一下必须按 **pid** 激活，不能按 bundle id ----
  //
  // 2026-09-07 本机实测：`lsappinfo list` 里注册着 **7 个** `com.google.Chrome`
  // ——用户自己那个（type="Foreground"）、playwright 的、antigravity 的、
  // chrome-devtools MCP 的三个、以及本项目 CLI/headless 模式那个（都是
  // type="BackgroundOnly"）。`/usr/bin/open -b com.google.Chrome` **退出码 0**，
  // 但连续 3 次都没把用户那个 Chrome 提到前台（前台始终是 TextEdit，
  // `NSWorkspace.didActivateApplicationNotification` 一条都没发）：LaunchServices 挑中的是
  // 某个无窗口的 BackgroundOnly 实例，激活它对前台没有任何影响。
  // 而 `open -b com.apple.TextEdit` 每次都生效——差别只在「这个 bundle id 只注册了一个实例」。
  //
  // 老写法拿 `open -b <chrome>` 模拟「用户自己切过去」，那一下压根没发生，紧接着的断言
  // 读到的还是 TextEdit，于是报成「守护把用户拽回去了」——**方向完全错**。
  // 现在按 pid 激活，pid 是**因果**拿到的：桌面模式下 native host（`host.mjs`）是
  // **扩展所在的那个浏览器**亲自 spawn 出来的，它的父进程就是我们要的那一个进程。
  const psOut = (pid, fmt) => String(spawnSync("/bin/ps", ["-o", fmt, "-p", String(pid)], { encoding: "utf8" }).stdout || "").trim();
  function findBrowserPidByHost(browserBin) {
    const pids = String(spawnSync("/usr/bin/pgrep", ["-f", "stagefinch/runtime/host.mjs"], { encoding: "utf8" }).stdout || "")
      .trim().split(/\s+/).filter(Boolean).map(Number).filter((n) => n > 0);
    const parents = [...new Set(pids.map((p) => Number(psOut(p, "ppid=")) || 0).filter((n) => n > 1))];
    const browsers = parents.filter((p) => browserBin && psOut(p, "command=").includes(browserBin));
    return { pid: browsers.length === 1 ? browsers[0] : 0, hostPids: pids, parents, browsers };
  }
  /**
   * 按 pid 激活一个 app。macOS 上没有现成的命令行能做这件事（`open` 只认 bundle/路径，
   * `osascript` 走 Apple Events 要 Automation 授权），所以现编一个 6 行的 Swift 小程序。
   * 用的正是守护自己还前台时用的那个 API（`NSRunningApplication.activate`），不需要任何 TCC。
   * 没有 swiftc 就退回 `open -b`——那时上面那条「切换真的生效了」的前提断言会当场红，
   * 把「测试模拟没成功」和「守护把人拽回去了」分得清清楚楚。
   */
  function buildPidActivator() {
    const which = spawnSync("/usr/bin/which", ["swiftc"], { encoding: "utf8" });
    if (which.status !== 0 || !String(which.stdout || "").trim()) return { bin: null, why: "本机没有 swiftc" };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aic-e2e-act-"));
    process.on("exit", () => { try { removeDirRetry(dir); } catch {} });
    const src = path.join(dir, "act.swift");
    fs.writeFileSync(src, [
      "import AppKit",
      "let pid = Int32(CommandLine.arguments.count > 1 ? (Int32(CommandLine.arguments[1]) ?? -1) : -1)",
      'guard let app = NSRunningApplication(processIdentifier: pid) else { print("no-app"); exit(2) }',
      "exit(app.activate(options: []) ? 0 : 3)",
    ].join("\n"));
    const out = path.join(dir, "act");
    const r = spawnSync("swiftc", ["-O", "-o", out, src], { encoding: "utf8" });
    if (r.status !== 0) return { bin: null, why: `swiftc 失败：${String(r.stderr || "").trim().slice(0, 200)}` };
    return { bin: out, why: "" };
  }

  const before = frontApp();
  const t = await A.call("browser_new_tab", { url: BASE + "/spawn", label: "E2E 前台归还" });
  // 先把页面点热：第一次点击会触发焦点模拟等一堆首次开销，别把它算进暴露时间
  await A.call("browser_click", { tabId: t.tabId, selector: "#spawn-title" });

  activate(USER_APP);
  await sleep(1200);
  const armed = frontApp();
  // 这三个在收尾（还前台）那一步也要用，所以声明在外层
  let chromeApp = "";
  let bp = { pid: 0 };
  let act = { bin: null, why: "没走到这一步" };
  check(
    `把「用户的 app」置到前台（拿不到 = 这台机器此刻没有可用的桌面，算失败不算跳过）`,
    armed === USER_APP,
    `此刻前台是 ${armed}`
  );

  if (armed === USER_APP) {
    // 对照组必须先跑：点一个**不开新页**的元素，前台不该动。少了它就分不清
    // 「没被抢」是因为我们还回去了，还是因为 CDP 输入本来就不抢前台
    await A.call("browser_click", { tabId: t.tabId, selector: "#spawn-title" });
    await sleep(900);
    check("对照：点不开新页的元素，前台纹丝不动", frontApp() === USER_APP, `此刻前台是 ${frontApp()}`);

    const opens = [
      ["target=_blank 左键", { selector: "#a-blank" }],
      ["window.open(url)", { selector: "#b-open" }],
      ["window.open 独立小窗", { selector: "#b-popup" }],
      ["setTimeout 300ms 后 window.open", { selector: "#b-delayed" }],
      ["表单 target=_blank", { selector: "#b-form" }],
      ["中键点 target=_blank", { selector: "#a-mid", button: "middle" }],
      ["Cmd+左键点 target=_blank", { selector: "#a-cmd", modifiers: ["cmd"] }],
    ];
    for (const [name, opt] of opens) {
      if (frontApp() !== USER_APP) activate(USER_APP), await sleep(700);
      await A.call("browser_click", { tabId: t.tabId, ...opt });
      // 归还是事件驱动的（实测暴露 11~100ms，兜底路径 ~150ms）。等 1.2s 是给
      // 「延迟 300ms 才 open」那一格留的余量，不是给归还留的
      await sleep(1500);
      check(`${name}：前台还是用户那个 app`, frontApp() === USER_APP, `此刻前台是 ${frontApp()}`);
    }
    // 这一整段红了，第一嫌疑不是代码：**前台归还活在 socket 的「主」那个进程里**
    // （结果因那一帧只到主）。装了新版但主还是升级前的老 server 时，老主不认识
    // `foreground-restore` 这个帧、直接丢掉，于是一次都不还。把线索写在这儿，
    // 免得下一个人从「是不是 activate 没权限」开始查。
    if (failures.some((f) => f.includes("前台还是用户那个 app")))
      console.log(
        "  \x1b[33m注\x1b[0m 上面这几条红的第一嫌疑：socket 的主是升级前的旧 server（`ps aux | grep server.mjs` 看启动时刻）。" +
          "旧主会静默丢掉 foreground-restore 帧。让持有主的那个客户端重连一次 MCP 再跑。"
      );

    // 反例①：用户自己切到浏览器，**不许**被拽回去（只武装、没有结果因）。
    // 浏览器的 bundle id 不写死：从实际会被拉起的那个二进制的 Info.plist 上取
    const { findBrowser } = await import("../mcp/cdp/browser-launch.mjs");
    const fb = findBrowser();
    const appDir = String(fb?.bin || "").replace(/\/Contents\/MacOS\/.*$/, "");
    chromeApp = appDir
      ? String(spawnSync("/usr/bin/defaults", ["read", path.join(appDir, "Contents", "Info"), "CFBundleIdentifier"], { encoding: "utf8" }).stdout || "").trim()
      : "";
    check("取得了浏览器的 bundle id（反例两条要靠它）", !!chromeApp, `bin=${fb?.bin}`);
    bp = findBrowserPidByHost(fb?.bin);
    check(
      "因果拿到扩展所在浏览器的 pid（native host 的父进程）",
      bp.pid > 0,
      `host.mjs=${JSON.stringify(bp.hostPids)} 父进程=${JSON.stringify(bp.parents)} 其中是浏览器的=${JSON.stringify(bp.browsers)}`
    );
    act = buildPidActivator();
    if (!act.bin) console.log(`  \x1b[33m注\x1b[0m 编不出按 pid 激活的小工具（${act.why}），退回 open -b——多实例时它多半切不过去`);
    if (chromeApp && bp.pid > 0) {
      if (act.bin) spawnSync(act.bin, [String(bp.pid)], { encoding: "utf8" });
      else activate(chromeApp);
      // **先断言模拟切换真的发生了**。不立这一条的话，下面那条红了分不清是
      // 「守护把用户拽回去了」（真 bug）还是「这一下压根没切过去」（测试自己的问题）
      const switched = await waitFront(chromeApp, 3000);
      const lsCount = (String(spawnSync("/usr/bin/lsappinfo", ["list"], { encoding: "utf8" }).stdout || "").match(new RegExp(`bundleID="${chromeApp}"`, "g")) || []).length;
      check(
        "模拟「用户自己切到浏览器」这一下真的把它提到了前台",
        switched,
        `此刻前台是 ${frontApp()}；按 pid ${bp.pid} 激活${act.bin ? "" : "（退回了 open -b）"}；` +
          `lsappinfo 里 ${chromeApp} 注册了 ${lsCount} 个实例`
      );
      if (switched) {
        await sleep(1500);
        check("反例：用户自己切到浏览器，不会被拽回去（只武装、没有结果因）", frontApp() === chromeApp, `此刻前台是 ${frontApp()}`);

        // 反例②：动作发生时前台本来就是浏览器 → 本机侧什么都不做（armBase 就是它自己）
        await A.call("browser_click", { tabId: t.tabId, selector: "#a-blank" });
        await sleep(1500);
        check("反例：前台本来就是浏览器时不去动它", frontApp() === chromeApp, `此刻前台是 ${frontApp()}`);
      }
    }
  }

  await A.call("browser_close_all", { label: "E2E 前台归还" });
  // 收场：TextEdit 退掉，前台还给实验开始时那个 app
  spawnSync("/usr/bin/pkill", ["-x", "TextEdit"]);
  if (before && before !== USER_APP) {
    activate(before);
    // `open -b` 在「同一个 bundle id 注册了多个实例」时是不生效的（见上面那段实测），
    // 所以还前台这一下也要**核一遍**，还不回去就如实说，别留一句假的收场话
    if (!(await waitFront(before, 2000)) && act.bin) {
      // 浏览器这一格还有 pid 这条准的路：实验前就是它的话，按 pid 还回去
      if (before === chromeApp && bp.pid > 0) spawnSync(act.bin, [String(bp.pid)], { encoding: "utf8" });
      await waitFront(before, 2000);
    }
  }
  const backTo = frontApp();
  console.log(
    `  \x1b[90m·\x1b[0m 前台已还给 ${backTo}（实验前是 ${before}）` + (before && backTo !== before ? " —— 没还回去" : "")
  );
}

section("13l. 审计优化真机闭环（P0-2/P0-3/P1-3/P2-1）");
{
  const e2eTmp = fs.mkdtempSync(path.join(os.tmpdir(), "aic-e2e-p0-"));
  try {
    // 1) P0-2: /oauth-login?oauth_callback=... 拒绝 query 假阳性并附带 502 接口摘要
    await A.call("browser_navigate", { url: `${BASE}/oauth-login?oauth_callback=${encodeURIComponent(BASE + "/dashboard")}` });
    await A.call("browser_eval", { expression: "setTimeout(() => fireSlow502(), 100); 1" });
    const wErr = await A.expectFail("browser_wait_for", { urlContains: "dashboard", timeoutMs: 1600 });
    check("P0-2: 真 Chrome 下 urlContains:'dashboard' 不被 oauth_callback 查询串假阳性命中", !!wErr && /查询参数/.test(wErr), wErr);
    check("P0-2: 超时报错附带 wait 期间 502 接口异常摘要", /502/.test(wErr || ""), wErr);

    // 2) P0-3: HttpOnly Cookie 登录态下 browser_fetch 写入 320KB JSON + cross-origin redir 拒绝 + request_detail outFile
    await A.call("browser_navigate", { url: `${BASE}/forms` });
    const loginRes = await A.call("browser_fetch", { url: "/auth/login" });
    check("P0-3: browser_fetch 登录 /auth/login 成功种植 HttpOnly zc_sid", loginRes.status === 200 && loginRes.data?.ok === true, JSON.stringify(loginRes));

    const fetchOut = path.join(e2eTmp, "big-fetch.json");
    const bigRes = await A.call("browser_fetch", { url: "/api/big-data", query: { page: "2" }, outFile: fetchOut });
    check("P0-3: browser_fetch 带 HttpOnly Cookie 写盘 320KB JSON（上下文只回元信息）", bigRes.path === fetchOut && bigRes.bytesWritten > 250_000, JSON.stringify(bigRes));
    const parsedBig = JSON.parse(fs.readFileSync(fetchOut, "utf8"));
    check("P0-3: browser_fetch 落盘 JSON 可完整 JSON.parse 且参数正确", parsedBig.ok === true && parsedBig.page === "2" && parsedBig.marker === "big-data-320k", JSON.stringify({ ok: parsedBig.ok, len: parsedBig.items?.length }));

    const redirErr = await A.expectFail("browser_fetch", { url: "/redir-external" });
    check("P0-3: browser_fetch 拒绝同源 302 跨源重定向", /跨源重定向/.test(redirErr || ""), redirErr);

    // Trigger page fetch of /api/big-data and verify browser_request_detail outFile fetches full >200KB without manual maxBody
    await A.call("browser_eval", { expression: "fetch('/api/big-data?page=3').then(r=>r.status)" });
    await sleep(200);
    const net = await A.call("browser_network", { urlContains: "/api/big-data", limit: 5 });
    const reqId = net.requests?.at(-1)?.requestId;
    check("P0-3: 页面请求 /api/big-data 进入 networkRing（用例前提）", !!reqId, JSON.stringify(net));
    if (reqId) {
      const detOut = path.join(e2eTmp, "big-detail.json");
      const detRes = await A.call("browser_request_detail", { requestId: reqId, outFile: detOut });
      check("P0-3: browser_request_detail({ outFile }) 无需手动传 maxBody 写入完整 >200KB 报文", detRes.path === detOut && detRes.bytesWritten > 250_000, JSON.stringify(detRes));
    }

    // 3) P1-3: 真 Chrome 下 async () => 42 结合 outFile 被冷路径拦截且 0 字节不落盘
    const fnOut = path.join(e2eTmp, "uninvoked.json");
    const fnErr = await A.expectFail("browser_eval", { expression: "async () => 42", outFile: fnOut });
    check("P1-3: 真 Chrome 下 async () => 42 被冷路径拦截且不写入 2B {}", /未被调用|未调用/.test(fnErr || "") && !fs.existsSync(fnOut), fnErr);

    // 4) P2-1: Radix pointerdown aria-expanded 无 click 合成仍判 hit；220ms el-loading-mask 退避重试点击成功
    await A.call("browser_navigate", { url: `${BASE}/radix-and-loader` });
    const pg = await A.call("browser_read_page", {});
    const radixRef = (pg.elements || []).find((e) => String(e.name || e.text || "").includes("展开菜单"))?.ref;
    const maskedRef = (pg.elements || []).find((e) => String(e.name || e.text || "").includes("保存设置"))?.ref;
    check("P2-1: 读到 radix 与 masked 按钮 ref", !!radixRef && !!maskedRef, JSON.stringify(pg.elements));
    if (radixRef) {
      const rClick = await A.call("browser_click", { ref: radixRef });
      const expanded = (await A.call("browser_eval", { expression: "document.getElementById('radix-btn').getAttribute('aria-expanded')" })).value;
      check("P2-1: Radix pointerdown 移位无 click 合成，stateChanged 仍判 hit 且菜单展开", rClick.verified === "hit" && expanded === "true", JSON.stringify({ rClick, expanded }));
    }
    if (maskedRef) {
      await A.call("browser_eval", { expression: "showMask(220)" });
      const mClick = await A.call("browser_click", { ref: maskedRef });
      const cnt = (await A.call("browser_eval", { expression: "document.getElementById('masked-count').textContent" })).value;
      check("P2-1: 220ms 瞬态 .el-loading-mask 退避重试后点击真生效", mClick.verified === "hit" && cnt === "1", JSON.stringify({ mClick, cnt }));
    }
  } finally {
    fs.rmSync(e2eTmp, { recursive: true, force: true });
  }
}

section("14. 收尾清理");
{
  const r = await A.call("browser_close_all", { scope: "all" });
  check("close_all 关掉了测试开的标签页", r.closedCount >= 2, JSON.stringify(r).slice(0, 160));
  const st = await A.call("browser_status");
  check("清理后本会话无目标", st.target === null, JSON.stringify(st.target));
}

// 这一条是「整轮的地基还在不在」的哨兵：测试站中途死掉时，死点之后的每一项都会以
// ERR_CONNECTION_REFUSED 的形式红在别处，唯独没人说破地基塌了。有它就说破。
check(
  "测试站全程活着（没有中途退出）",
  fixtureDied === null,
  fixtureDied ? `code=${fixtureDied.code} signal=${fixtureDied.sig} 于 ${fixtureDied.at}` : ""
);

wallSummary();

A.kill(); B.kill(); cleanupFixture();
// 走到这儿说明该收的都收了（第 14 节的 close_all），登记可以销了。
// 崩着退出的路径**故意不销**——那份留给下一轮 sweepDeadRuns 认领，见 bail()。
deregisterRun();

console.log(`\n${fail === 0 ? "\x1b[32m" : "\x1b[31m"}${pass} 通过, ${fail} 失败\x1b[0m`);
if (fail) console.log("失败项：\n  - " + failures.join("\n  - "));
console.log("");
process.exit(fail === 0 ? 0 : 1);
