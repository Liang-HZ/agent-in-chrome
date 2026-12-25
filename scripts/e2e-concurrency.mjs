#!/usr/bin/env node
// 高并发下的隔离验证。跑的是真浏览器（CLI/直连 CDP 模式，不碰用户的 Chrome）。
//
//   node scripts/e2e-concurrency.mjs
//
// 为什么单独一个套件：e2e-browser.mjs 验的是「一个会话能不能把事情做对」，
// 它按顺序跑，两个会话之间从不真的同时动手。而这个项目的隔离是**四层**的，
// 每一层只在并发时才可能塌：
//
//   模式  CLI（直连 CDP）与桌面（扩展）各起各的浏览器、各存各的账
//   实例  同一模式下两份 profile = 两个浏览器，pidfile / storage / tabId 空间都不共用
//   会话  同一个浏览器上多个 MCP 会话（同进程的多个 subagent + 多进程的 socket 主从）
//   标签页 每个会话只看得见、只动得了自己那些标签页
//
// 这里的每一节都**真的同时发**（Promise.all，不是排队），并且断言断的是
// 「谁看见了什么、谁动了什么」，不是工具的返回码——返回码正是当初骗过人的那个东西。
//
// 环境变量：
//   STAGEFINCH_CONC_ROUNDS   每个压测节的并发轮数（默认 3）
//   STAGEFINCH_CONC_FANOUT   每轮的并发度（默认 8）

import { spawn, spawnSync, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROUNDS = Number(process.env.STAGEFINCH_CONC_ROUNDS || process.env.AGENT_IN_CHROME_CONC_ROUNDS || 3);
const FANOUT = Number(process.env.STAGEFINCH_CONC_FANOUT || process.env.AGENT_IN_CHROME_CONC_FANOUT || 8);

let pass = 0;
let fail = 0;
const failures = [];
const check = (name, cond, extra = "") => {
  if (cond) {
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
    pass++;
  } else {
    console.log(`  \x1b[31m✗\x1b[0m ${name}${extra ? ` — ${String(extra).slice(0, 300)}` : ""}`);
    failures.push(name);
    fail++;
  }
};
let curSection = "";
const section = (s) => {
  curSection = s;
  console.log(`\n\x1b[1m${s}\x1b[0m`);
};

/**
 * 一节中途抛异常时的收尾：记一条失败，**接着跑下一节**。
 *
 * 每节都包在 try 里，是因为节与节之间只靠先后顺序隔开，而节里的 `c.call()` 在工具
 * 返回 isError 时是**抛**的——一抛就是整个进程结束（未捕获异常），后面几节一条都
 * 跑不到。这不是假想：管道传输成为默认（6ccd65a）当天，B 节的接管断言开始失败，
 * 紧跟着那句 read_page 抛「本会话还没有目标标签页」，于是 C~G 五节（两实例隔离、
 * cookie 搬运、调用风暴、抢标签页、并发冷启动、默认 sock 派生）当场全部停跑——
 * 连带把 C 节里另一条同源的失败也一起藏了起来，直到这次才露头。
 * 一节塌了不该把另外五节的覆盖也一起带走。
 */
const sectionBlewUp = (e) =>
  check(`${(curSection.split(".")[0] || "?").trim()} 节跑到底`, false, `中途抛异常，本节剩下的断言没跑：${e?.message || e}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 等某个 profile 上的浏览器主进程数稳定到期望值。
 *
 * 直接 `countBrowsers(p) === 1` 在**接管/冷启动那一两秒里**是不成立的：老的还在退、
 * 新的还没起，数出来可能是 0 也可能是 2。而且断言里再调一次 countBrowsers 打日志的话，
 * 两次调用之间状态又变了——出现过「条件判失败、日志却写着数到 1 个」这种自相矛盾的报错。
 * 所以统一走这里：轮询到期望值就返回，超时就返回最后一次的实际值，**只数一次**给断言用。
 */
async function waitBrowsers(profile, want, ms = 10_000) {
  const t0 = Date.now();
  let n = countBrowsers(profile);
  while (n !== want && Date.now() - t0 < ms) {
    await sleep(250);
    n = countBrowsers(profile);
  }
  return n;
}

/** 判据同 browser-launch.mjs 的 pidAlive：EPERM 是「在，但不归我们管」，也算活着 */
const alivePid = (pid) => {
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};

/**
 * 冷启动窗口（约 1~2s）里第一次调用会被打回「自启的浏览器还没就绪」。
 * 那是 F 节专门要验的东西；别的节撞上它只是噪声，等一下重试即可。
 * 只对这一类可恢复的回答重试，别的错误照抛——不然真 bug 会被重试掩盖成超时。
 */
async function callWhenReady(c, tool, args, agent, budgetMs = 30_000) {
  // 按时间给预算，不按次数：F 节是 6 个进程同时冷启同一份 profile，输的那几个要等
  // 赢家把浏览器拉起来**并且**自己认领上，机器忙的时候远不止一两秒。
  // 按次数给（12 × 500ms = 6s）实测还是会红——那不是系统违约，是预算拍小了。
  const deadline = Date.now() + budgetMs;
  for (;;) {
    try {
      return await c.call(tool, args, agent);
    } catch (e) {
      if (Date.now() >= deadline || !/还没就绪|正在重连或接管/.test(String(e?.message || e))) throw e;
      await sleep(500);
    }
  }
}

const PF = process.env.ProgramFiles || "C:\Program Files";
const PF86 = process.env["ProgramFiles(x86)"] || "C:\Program Files (x86)";
const LAD = process.env.LocalAppData || path.join(os.homedir(), "AppData", "Local");
const CHROME = [
  process.env.STAGEFINCH_BIN || process.env.AGENT_IN_CHROME_BIN,
  // Windows 的正式版按安装范围排（同 mcp/cdp/browser-launch.mjs 的顺序）
  ...(process.platform === "win32"
    ? [
        path.join(PF, "Google", "Chrome", "Application", "chrome.exe"),
        path.join(PF86, "Google", "Chrome", "Application", "chrome.exe"),
        path.join(LAD, "Google", "Chrome", "Application", "chrome.exe"),
      ]
    : []),
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
].find((p) => p && fs.existsSync(p));
if (!CHROME) {
  console.log("没找到正式版 Chrome，这个套件验的是真浏览器上的并发行为，假不出来。");
  process.exit(1);
}

/** 同步等待：收尾兜底跑在 process.on("exit") 里，那儿 await 跑不完 */
const sleepSync = (ms) => {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {}
  }
};

/**
 * 删临时目录：重试几次，最后仍失败只记警告，不让整轮红。
 *
 * TMP 底下放的是各实例的 profile。浏览器刚被收掉时它的 GPU / 渲染 / crashpad
 * 子进程还在往里写，rmSync 递归删到一半目录又非空，抛 ENOTEMPTY。
 * 临时目录残留在 /tmp 里不是测试失败。（同一病灶在 e2e-browser.mjs 13h 节咬过。）
 */
function removeDirRetry(dir, { tries = 25, waitMs = 80 } = {}) {
  for (let i = 0; i < tries; i++) {
    try {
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

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "aic-conc-"));
const TRACE_DIR = path.join(TMP, "traces");
const SHOT_DIR = path.join(TMP, "shots");

// ------------------------------------------------------------- 本地测试站

const fixture = spawn(process.execPath, [path.join(ROOT, "scripts", "fixture-server.mjs")], {
  stdio: ["ignore", "pipe", "pipe"],
});
// 测试站的 stderr 要有人读、死了要当场喊：它中途退出的话，之后每一次导航都是
// ERR_CONNECTION_REFUSED，红会落在毫不相干的断言上（e2e-browser.mjs 里那段注释记着取证）。
let fixtureErrTail = "";
let fixtureStopping = false;
fixture.stderr.setEncoding("utf8");
fixture.stderr.on("data", (c) => { fixtureErrTail = (fixtureErrTail + c).slice(-8000); });
fixture.on("exit", (code, sig) => {
  if (fixtureStopping) return;
  console.error(
    `\n\x1b[31m测试站（fixture-server）中途退出了：code=${code} signal=${sig}——此后所有导航都会是 ERR_CONNECTION_REFUSED\x1b[0m` +
      (fixtureErrTail.trim() ? `\n\x1b[90m${fixtureErrTail.trim()}\x1b[0m` : "")
  );
});

const BASE = await new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error("测试站 5s 未就绪")), 5000);
  fixture.stdout.setEncoding("utf8");
  fixture.stdout.on("data", (c) => {
    const m = /FIXTURE_READY (\S+)/.exec(c);
    if (m) {
      clearTimeout(t);
      resolve(m[1]);
    }
  });
});

// ------------------------------------------------------------- 实例与客户端

/**
 * 一个「实例」= 一份 profile（= 一个浏览器）+ 一个 socket。
 *
 * 两样都要各给各的：socket 决定谁和谁抢主从，profile 决定共用哪个浏览器。
 * 只分 socket 不分 profile 会撞 ProcessSingleton；只分 profile 不分 socket
 * 会让两个实例的会话挤进同一条主从链——那正是「模式/实例隔离」要防的事。
 */
function instance(name) {
  const profile = path.join(TMP, `prof-${name}`);
  // Windows 没有 /tmp（写出来会落到盘根 C:	mp，token/sock 全撒在盘根）；
  // 那边的桥接端点是命名管道，SOCK 只是身份标识，路径形态无所谓，就用系统临时目录。
  const sock = path.join(process.platform === "win32" ? os.tmpdir() : "/tmp", `zc-conc-${name}-${process.pid}.sock`);
  fs.mkdirSync(profile, { recursive: true });
  return { name, profile, sock };
}

/**
 * 起一个 MCP 客户端进程。
 *
 * meta 是这次调用的 _meta：agent 在每次 tools/call 里都带 session_id，
 * server 用它把同一个进程里并行的 subagent 分成不同会话（见 server.mjs 的 sidFor）。
 * 并发压测必须覆盖这一层——真实并行度主要来自这里，不是来自多进程。
 */
function client(inst, procName, extraEnv = {}) {
  const p = spawn(process.execPath, [path.join(ROOT, "mcp", "server.mjs")], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      STAGEFINCH_LAUNCH: "1",
      STAGEFINCH_HEADLESS: "1",
      STAGEFINCH_BIN: CHROME,
      STAGEFINCH_EXT_DIR: path.join(ROOT, "extension"),
      STAGEFINCH_PROFILE: inst.profile,
      STAGEFINCH_SOCK: inst.sock,
      STAGEFINCH_SESSION_ID: `${inst.name}-${procName}`,
      STAGEFINCH_TRACE_DIR: TRACE_DIR,
      STAGEFINCH_SHOT_DIR: SHOT_DIR,
      // 值为 undefined 的键会被 spawn 丢掉——G 节靠这个把 SOCK 拿掉、验默认派生
      ...extraEnv,
    },
  });
  let buf = "";
  const waiting = new Map();
  let n = 0;
  // stderr 要读，而且要留着。
  //
  // 读：管道不读会一直在父进程这边攒着，白占内存（实测一个长命 server 一轮能写 100KB+）。
  // 留：server 里**被最外层兜底接住的异常**只在 stderr 露面——进程照常活着、调用照常
  // 应答，只是答的是「没就绪」。不看 stderr 的话，这类故障在测试里永远只表现为一句
  // 语焉不详的超时。F 节那条 socket 竞争的 bug 就是这么找出来的（见那里的断言）。
  let errText = "";
  p.stderr.on("data", (c) => {
    errText += c;
    if (errText.length > 20000) errText = errText.slice(-20000);
  });
  p.stdout.setEncoding("utf8");
  p.stdout.on("data", (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      try {
        const m = JSON.parse(line);
        const f = waiting.get(m.id);
        if (f) {
          waiting.delete(m.id);
          f(m);
        }
      } catch {}
    }
  });
  const rpc = (method, params) =>
    new Promise((res, rej) => {
      const id = ++n;
      const t = setTimeout(() => rej(new Error(`${method} 超时`)), 120000);
      waiting.set(id, (m) => {
        clearTimeout(t);
        res(m);
      });
      p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  return {
    proc: p,
    inst,
    async init() {
      await rpc("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "e2e-concurrency", version: "0" },
      });
      p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    },
    /** agent 是这个进程里的「哪个 subagent」；不给就走整进程一个会话的回落路径 */
    async call(tool, args = {}, agent = null) {
      const params = { name: tool, arguments: args };
      if (agent) params._meta = { session_id: agent, runtime_scope: "subagent" };
      const r = await rpc("tools/call", params);
      const text = r.result?.content?.[0]?.text ?? "";
      if (r.result?.isError) throw new Error(text);
      if (r.result?.content?.[0]?.type === "image") return { image: r.result.content[0].data };
      try {
        return JSON.parse(text);
      } catch {
        return text;
      }
    },
    async expectFail(tool, args = {}, agent = null) {
      try {
        await this.call(tool, args, agent);
        return null;
      } catch (e) {
        return String(e.message);
      }
    },
    get stderr() {
      return errText;
    },
    get name() {
      return `${inst.name}-${procName}`;
    },
    kill() {
      try {
        p.kill();
      } catch {}
    },
  };
}

const openClients = [];
const openInstances = [];
function cleanup() {
  for (const c of openClients) c.kill();
  for (const inst of openInstances) {
    try {
      execFileSync(process.execPath, [path.join(ROOT, "scripts", "cli-browser.mjs"), "--stop"], {
        env: { ...process.env, STAGEFINCH_PROFILE: inst.profile },
        stdio: "ignore",
      });
    } catch {}
    try {
      fs.rmSync(inst.sock, { force: true });
    } catch {}
  }
  try {
    fixtureStopping = true; // 我们自己收的，别当事故喊
    fixture.kill();
  } catch {}
  try {
    removeDirRetry(TMP);
  } catch {}
}
process.on("exit", cleanup);
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => process.exit(1));

/** 数一数某个 profile 上有几个浏览器**主**进程（子进程命令行里同样带 user-data-dir） */
const countBrowsers = (profile) => {
  if (process.platform === "win32") {
    // 不走 PowerShell：-EncodedCommand 的进程计数查询在本机沙箱下**静默返回空**
    // （同一形状的查询上一轮有数、下一轮为空，两个 -and 子句好好的、三个就空，
    // 复现不了规律，progress 流里也只有模块加载噪声）。wmic 是普通 exe，行为老实；
    // /format:csv 让长命令行整个待在一个字段里，不按屏幕宽度折行。
    // Win11 起 wmic 被移除，真没了再回来走 PowerShell（到时拿这套教训重写）。
    const r = spawnSync(
      "wmic",
      ["process", "where", "name='chrome.exe'", "get", "commandline", "/format:csv"],
      { encoding: "utf8", timeout: 20000 }
    );
    return String(r.stdout || "")
      .split("\n")
      .filter((l) => l.includes(`--user-data-dir=${profile}`) && !l.includes("--type=")).length;
  }
  return Number(
    execFileSync(
      "/bin/sh",
      ["-c", `ps -ax -o command= | grep -- "--user-data-dir=${profile}" | grep -v -- "--type=" | grep -vc "grep" || true`],
      { encoding: "utf8" }
    ).trim()
  );
};

// =====================================================================
section("A. 同一个实例上，多个会话并发开标签页：归属不许串");
// =====================================================================
//
// 这一节是整套的地基：FANOUT 个会话**同时**各开一张标签页，然后各自问
// 「我持有哪些」。判据不是「调用有没有成功」，而是**归属矩阵**——
// 任何一个会话看见了别人的标签页，就是串了。

const instA = instance("a");
openInstances.push(instA);
const cA = client(instA, "p1");
openClients.push(cA);
await cA.init();

try {
  const agents = Array.from({ length: FANOUT }, (_, i) => `agent-${i}`);
  const opened = await Promise.all(
    agents.map((a, i) => cA.call("browser_new_tab", { url: `${BASE}/?who=${i}`, label: `并发 ${i}` }, a))
  );
  check(
    `${FANOUT} 个会话同时开标签页，全部成功`,
    opened.every((r) => r && r.tabId),
    JSON.stringify(opened).slice(0, 300)
  );
  const ids = opened.map((r) => r.tabId);
  check("拿到的 tabId 两两不同（没有两个会话认领到同一张）", new Set(ids).size === ids.length, JSON.stringify(ids));

  const held = await Promise.all(agents.map((a) => cA.call("browser_status", {}, a)));
  const heldIds = held.map((h) => (h.tabs || []).map((t) => t.tabId).sort().join(","));
  check(
    "每个会话只看得见自己那一张",
    heldIds.every((s, i) => s === String(ids[i])),
    JSON.stringify(heldIds)
  );
  // 标签组：一个会话一个，不许共用（组是给用户看「这几张是这个任务开的」）
  const groups = held.map((h) => h.groupId).filter((g) => g != null && g !== -1);
  check(
    "每个会话有自己的标签组，两两不同",
    groups.length === FANOUT && new Set(groups).size === FANOUT,
    JSON.stringify(held.map((h) => h.groupId))
  );

  // 最要紧的一条：拿别人的 tabId 去操作，必须被挡下，而且不能是「操作了但没效果」
  const stealErr = await cA.expectFail("browser_read_page", { tabId: ids[1] }, agents[0]);
  check(
    "拿别人的 tabId 操作会被明确拦下",
    /归另一个 agent 会话|不在本会话持有的标签页里/.test(stealErr || ""),
    stealErr
  );
  check("拦下时点名了它归谁管（不是含糊的找不到）", /agent-1/.test(stealErr || ""), stealErr);

  // 并发读页：8 个会话同时读各自的页，各自读到的必须是自己那一张（url 带 who=i）
  for (let round = 0; round < ROUNDS; round++) {
    const pages = await Promise.all(agents.map((a) => cA.call("browser_read_page", { maxElements: 30 }, a)));
    const mismatched = pages
      .map((p, i) => ({ i, url: p.url || "" }))
      .filter(({ i, url }) => !url.includes(`who=${i}`));
    check(
      `第 ${round + 1} 轮并发 read_page：每个会话读到的都是自己那一张`,
      mismatched.length === 0,
      JSON.stringify(mismatched)
    );
  }

  // 并发关标签页：各关各的，不许波及别人
  await Promise.all(agents.map((a) => cA.call("browser_close_all", {}, a)));
  const after = await Promise.all(agents.map((a) => cA.call("browser_status", {}, a)));
  check(
    "各自 close_all 之后，谁也没剩下标签页",
    after.every((h) => (h.tabs || []).length === 0),
    JSON.stringify(after.map((h) => (h.tabs || []).length))
  );
} catch (e) { sectionBlewUp(e); }

// =====================================================================
section("B. 同一个实例上，多个 MCP 进程（socket 主从）并发");
// =====================================================================
//
// 上一节所有会话都在**一个**进程里。这一节再加一层：第二个进程连到同一个 socket，
// 降级成从，调用经主转发。要验的是「转发过去之后 sid 还是发起方的」——
// server.mjs 里那条「中间任何一跳都不许改写 sid」的规矩，一旦破了就是两个进程
// 的会话挤进同一份标签页清单。

const cA2 = client(instA, "p2");
openClients.push(cA2);
await cA2.init();

try {
  const st1 = await cA.call("browser_status", {}, "role-probe-1");
  const st2 = await cA2.call("browser_status", {}, "role-probe-2");
  // 以前这里比的是 `st.browser?.wsPath`——status 根本不报 browser 这一项，管道传输
  // 更是连 ws 端点都没有，于是它等价于 `undefined === undefined`，**恒真**：这条断言
  // 一直绿着，什么也没验。判据换成账本里的浏览器 pid：两个进程读的是同一个 profile，
  // 记的必须是同一个浏览器；顺带要求这个 pid 真的存在，免得再退化成两个 undefined 相等。
  const recShared = JSON.parse(fs.readFileSync(path.join(instA.profile, "stagefinch-cli-browser.json"), "utf8"));
  check(
    "两个进程连的是同一个浏览器实例",
    st1.connected === true && st2.connected === true && !!recShared.pid && alivePid(recShared.pid),
    JSON.stringify([st1.connected, st2.connected, recShared.pid])
  );
  const nShared = await waitBrowsers(instA.profile, 1);
  check("这个 profile 上仍然只有一个浏览器主进程", nShared === 1, `数到 ${nShared} 个`);

  // 两个进程各带 4 个会话，同时开页
  const mk = (c, tag) =>
    Array.from({ length: 4 }, (_, i) => c.call("browser_new_tab", { url: `${BASE}/?p=${tag}${i}`, label: `${tag}${i}` }, `${tag}-${i}`));
  const all = await Promise.all([...mk(cA, "m"), ...mk(cA2, "s")]);
  check(
    "跨进程并发开页全部成功",
    all.every((r) => r && r.tabId),
    JSON.stringify(all).slice(0, 300)
  );
  const ids = all.map((r) => r.tabId);
  check("跨进程也没有两个会话认领到同一张标签页", new Set(ids).size === ids.length, JSON.stringify(ids));

  // 从会话（第二个进程）的会话不许看见主进程那些
  const sSt = await cA2.call("browser_status", {}, "s-0");
  const sIds = (sSt.tabs || []).map((t) => t.tabId);
  check("从进程的会话只看得见自己开的那一张", sIds.length === 1 && sIds[0] === all[4].tabId, JSON.stringify(sIds));

  // 主进程退出 → 从进程接管。**这里的验收口径取决于传输方式**，见下面 B2。
  //
  // 管道传输（6ccd65a 起是 CLI 的默认）下，浏览器的 CDP 就是主进程的 fd3/fd4，
  // 主进程一死 fd 一关，Chrome 自己三秒内退出——bridge.close() 里写得很明白：
  // 「管道模式下浏览器留不住」，还专门为「有从会话在用」这一种情形打了日志。
  // 所以这里**不能**再断言「标签页归属还在」：那是端口传输才给得起的保证。
  // 原来那条断言是 0.28.0（7-31）写的，比管道默认早了五天，一直没跟着改。
  const beforeIds = (await cA2.call("browser_status", {}, "s-1")).tabs.map((t) => t.tabId);
  check("主进程退出前，从会话确实持有标签页", beforeIds.length === 1, JSON.stringify(beforeIds));
  cA.kill();
  await sleep(1500);
  const afterSt = await cA2.call("browser_status", {}, "s-1");
  // 管道传输下标签页跟着浏览器一起走了。要验的就变成**别把从会话也带死**：
  // 账要如实（不许还挂着已经不存在的 tabId），而且它得能继续干活。
  check(
    "管道传输下主进程退出，从会话的账如实清空（不留幽灵 tabId）",
    (afterSt.tabs || []).length === 0,
    JSON.stringify((afterSt.tabs || []).map((t) => t.tabId))
  );
  check("从会话没被一起带死，还连得上", afterSt.connected === true, JSON.stringify(afterSt.connected));
  // 这个 profile 上仍然只有一个浏览器主进程——管道传输下它已经是从会话冷启的**新**那个，
  // 但「只有一个」这条不变量任何传输下都得成立（起两个就是 0.26.2 那个事故）。
  // 要等：这一刻老的正在退、新的正在起，直接数会数到 0 或 2
  const nAfterA = await waitBrowsers(instA.profile, 1);
  check("接管后这个 profile 上仍然只有一个浏览器", nAfterA === 1, `数到 ${nAfterA} 个`);
  // 接管后还能干活（光有账不算数）。浏览器没了就重开一张——这是从会话恢复的正路
  const reopened = await cA2.call("browser_new_tab", { url: `${BASE}/?p=s1again`, label: "s1again" }, "s-1");
  check("从会话接管后照样开得出新标签页", !!reopened.tabId, JSON.stringify(reopened).slice(0, 200));
  const rp = await cA2.call("browser_read_page", { maxElements: 20 }, "s-1");
  check("接管后照样操作得动自己的标签页", typeof rp.url === "string" && rp.url.includes("p=s1again"), String(rp.url));

  await cA2.call("browser_close_all", {}, "s-0").catch(() => {});
  await cA2.call("browser_close_all", {}, "s-1").catch(() => {});
} catch (e) { sectionBlewUp(e); }

// =====================================================================
section("B2. 端口传输：主进程退出，从会话在用 → 浏览器和标签页都不许被带走");
// =====================================================================
//
// B 节验的是管道传输（默认）下的**如实退场**；能不能真的「活过主会话」是端口传输
// 才给得起的保证，所以单开一节，在它成立的那个配置下验它。
//
// 这正是 bridge.close() 里那条分支：端口传输 + 还有从会话在用（peersLeft > 0）→
// 不 stopBrowser，改 markAdoptable，把浏览器留给还在用它的人，并在账上记一笔，
// 免得它在下一次 sweepOrphans 眼里变成「主人已死的孤儿」被收掉。
// 这条路一塌，用户的表现就是「主会话一退，另一个 agent 正干着的活连页面一起没了」。
const instP = instance("port");
openInstances.push(instP);
const PORT_ENV = { STAGEFINCH_CDP_TRANSPORT: "port" };
const cP1 = client(instP, "p1", PORT_ENV);
openClients.push(cP1);
await cP1.init();
const cP2 = client(instP, "p2", PORT_ENV);
openClients.push(cP2);
await cP2.init();
try {
  // 这是一份全新的 profile，第一次调用会撞上冷启动窗口（约 1~2s）。那是 F 节要验的
  // 东西，不是这一节的——这里等它就绪再开始，别把冷启动竞态混进接管的结论里。
  const t1 = await callWhenReady(cP1, "browser_new_tab", { url: `${BASE}/?p=port-m`, label: "portm" }, "pm-0");
  const t2 = await callWhenReady(cP2, "browser_new_tab", { url: `${BASE}/?p=port-s`, label: "ports" }, "ps-0");
  check("端口传输下两个进程各自开页成功", !!t1.tabId && !!t2.tabId, JSON.stringify([t1.tabId, t2.tabId]));
  const nP0 = await waitBrowsers(instP.profile, 1);
  check("端口传输下也只有一个浏览器主进程", nP0 === 1, `数到 ${nP0} 个`);

  const recBefore = JSON.parse(fs.readFileSync(path.join(instP.profile, "stagefinch-cli-browser.json"), "utf8"));
  check("端口传输下账里确实记着 ws 端点", !!recBefore.wsPath && recBefore.transport !== "pipe", JSON.stringify([recBefore.transport, !!recBefore.wsPath]));

  cP1.kill(); // 主进程走人，从会话还在用
  await sleep(2000);

  const recAfter = JSON.parse(fs.readFileSync(path.join(instP.profile, "stagefinch-cli-browser.json"), "utf8"));
  const nP1 = await waitBrowsers(instP.profile, 1);
  check("主进程退出后浏览器还活着（没被 stopBrowser 带走）", nP1 === 1, `数到 ${nP1} 个`);
  check("还是同一个浏览器，不是从会话冷启的新的", recAfter.pid === recBefore.pid, JSON.stringify([recBefore.pid, recAfter.pid]));
  // 扫孤儿的判据是「adoptable 为真 **或** managerPid 还活着」（见 orphansFrom）。
  // 主进程退出时 bridge.close() 记的是 adoptable；新主认领时 adoptRunning 又会把
  // managerPid 改成自己、并按 KEEP 重写 adoptable（于是 adoptable 回到 false）。
  // 两条路保的是同一件事，所以这里断言**那个判据本身**，而不是其中某个字段的取值——
  // 盯死某一个字段的话，实现换用另一条保护就会误报成 bug。
  check(
    "账上的保护足以让它躲过扫孤儿（adoptable 为真，或 managerPid 还活着）",
    recAfter.adoptable === true || (!!recAfter.managerPid && alivePid(recAfter.managerPid)),
    JSON.stringify({ adoptable: recAfter.adoptable, managerPid: recAfter.managerPid })
  );

  const stP = await cP2.call("browser_status", {}, "ps-0");
  check("从会话的标签页归属还在", (stP.tabs || []).map((t) => t.tabId).join() === String(t2.tabId), JSON.stringify((stP.tabs || []).map((t) => t.tabId)));
  const rpP = await cP2.call("browser_read_page", { maxElements: 20 }, "ps-0");
  check("从会话照样操作得动那张原来的标签页", String(rpP.url || "").includes("p=port-s"), String(rpP.url));

  await cP2.call("browser_close_all", { scope: "all" }, "ps-0").catch(() => {});
} catch (e) { sectionBlewUp(e); }

// B2 用完立刻收干净：它比别的节多占一个浏览器 + 两个 MCP 进程，留到最后才收会给
// 后面每一节平添负载。实测留着的时候 D 节的调用风暴会偶发挂在 attach 上、
// E 节跟着崩——那是本套件自己造出来的噪声，不是被测系统的毛病。
cP2.kill();
try {
  execFileSync(process.execPath, [path.join(ROOT, "scripts", "cli-browser.mjs"), "--stop"], {
    env: { ...process.env, STAGEFINCH_PROFILE: instP.profile },
    stdio: "ignore",
  });
} catch {}
await waitBrowsers(instP.profile, 0);

// =====================================================================
section("C. 两个实例（两份 profile）并发：账、tabId、登录态都不许互相看见");
// =====================================================================

const instB = instance("b");
openInstances.push(instB);
const cB = client(instB, "p1");
openClients.push(cB);
await cB.init();

try {
  const [ra, rb] = await Promise.all([
    cA2.call("browser_new_tab", { url: `${BASE}/?inst=a`, label: "实例 A" }, "iso-a"),
    cB.call("browser_new_tab", { url: `${BASE}/?inst=b`, label: "实例 B" }, "iso-b"),
  ]);
  check("两个实例同时开页都成功", !!ra.tabId && !!rb.tabId, JSON.stringify([ra, rb]).slice(0, 200));
  const [nIsoA, nIsoB] = [await waitBrowsers(instA.profile, 1), await waitBrowsers(instB.profile, 1)];
  check("两个 profile 各有一个浏览器主进程", nIsoA === 1 && nIsoB === 1, `A=${nIsoA} B=${nIsoB}`);

  // 账按 profile 放（这几个文件名是 0.26.2 那次修复定下的口径）
  for (const f of ["stagefinch-cli-browser.json", "stagefinch-cli-session-state.json"]) {
    check(`${f} 在两个 profile 下各有一份`, fs.existsSync(path.join(instA.profile, f)) && fs.existsSync(path.join(instB.profile, f)), f);
  }
  const recA = JSON.parse(fs.readFileSync(path.join(instA.profile, "stagefinch-cli-browser.json"), "utf8"));
  const recB = JSON.parse(fs.readFileSync(path.join(instB.profile, "stagefinch-cli-browser.json"), "utf8"));
  // 端点这一半必须按传输方式分开看：管道传输没有 ws 端点（wsPath 压根不存在），
  // 老写法直接比 wsPath，于是变成 `undefined !== undefined` ——**恒假**，这条断言从
  // 管道成为默认（6ccd65a，比这条断言晚五天）那天起就一直红着，只是 C 节在它之前
  // 就被 B 节的异常打断了，从来没人看见。
  check("两份记录记的是不同的浏览器（pid 与 profile 都不同）", recA.pid !== recB.pid && recA.profileDir !== recB.profileDir, JSON.stringify([recA.pid, recB.pid]));
  check(
    recA.transport === "pipe" ? "管道传输下两份记录都没有 ws 端点（本来就没有）" : "端口传输下两份记录的 ws 端点不同",
    recA.transport === "pipe" ? !recA.wsPath && !recB.wsPath : !!recA.wsPath && recA.wsPath !== recB.wsPath,
    JSON.stringify([recA.transport, recA.wsPath ?? null, recB.wsPath ?? null])
  );

  // B 的会话拿 A 的 tabId 去操作：必须拦下。tabId 是 targetId 的 SHA1，
  // 跨浏览器撞不上——但「撞不上」不等于「拦得住」，得真发一次看它报什么。
  const crossErr = await cB.expectFail("browser_read_page", { tabId: ra.tabId }, "iso-b");
  check("跨实例拿别人的 tabId 操作被拦下", /不在本会话持有的标签页里|找不到/.test(crossErr || ""), crossErr);

  // 收掉实例 B 的浏览器，A 必须毫发无损——这是 0.26.2 那个「哑的」事故的正面验收
  execFileSync(process.execPath, [path.join(ROOT, "scripts", "cli-browser.mjs"), "--stop"], {
    env: { ...process.env, STAGEFINCH_PROFILE: instB.profile },
    stdio: "ignore",
  });
  await sleep(800);
  // --stop 是发信号，进程退出要一会儿：直接数会数到「还没退完」的那一瞬
  const nGoneB = await waitBrowsers(instB.profile, 0);
  const nStillA = await waitBrowsers(instA.profile, 1);
  check("收掉 B 之后，B 的浏览器没了", nGoneB === 0, `数到 ${nGoneB} 个`);
  check("收掉 B 之后，A 的浏览器还在", nStillA === 1, `数到 ${nStillA} 个`);
  const stillA = await cA2.call("browser_read_page", { maxElements: 10 }, "iso-a");
  check("A 照样能干活", String(stillA.url || "").includes("inst=a"), String(stillA.url));
} catch (e) { sectionBlewUp(e); }

// =====================================================================
section("C2. cookie 从一个实例搬到另一个实例：判据是服务端认不认");
// =====================================================================
//
// 这是「多 profile 并发」那条路缺的最后一块：Chrome 不许两个实例共用一份 profile，
// 于是第二个实例是全新的、没有任何登录态。
//
// 断言**必须**落在服务端上（/auth/me 的 401 → 200）。比对 document.cookie 的字符串
// 是没用的：那只证明「值抄过去了」，证明不了「另一个实例真的免登陆了」——而后者才是
// 这条能力承诺的东西。测试站那个 sid 是 HttpOnly + 无 expires 的 session cookie，
// 正好也把「导出拿不拿得到 httpOnly 的值」「导入后会不会退化成持久 cookie」一起钉住。

try {
  const instD = instance("d");
  openInstances.push(instD);
  const cD = client(instD, "p1");
  openClients.push(cD);
  await cD.init();

  // 实例 A 上登录
  await cA2.call("browser_new_tab", { url: `${BASE}/`, label: "登录方" }, "auth-a");
  const login = await cA2.call("browser_eval", { expression: `fetch("/auth/login").then(r=>r.json())`}, "auth-a");
  check("实例 A 登录成功", JSON.stringify(login).includes("auth-login"), JSON.stringify(login).slice(0, 200));
  const meA = await cA2.call("browser_eval", { expression: `fetch("/auth/me").then(r=>r.status)`}, "auth-a");
  check("实例 A 现在是登录态（服务端说的）", JSON.stringify(meA).includes("200"), JSON.stringify(meA).slice(0, 160));

  // 实例 D 上先确认是未登录的
  await cD.call("browser_new_tab", { url: `${BASE}/`, label: "接收方" }, "auth-d");
  const before = await cD.call("browser_eval", { expression: `fetch("/auth/me").then(r=>r.status)`}, "auth-d");
  check("实例 D 一开始是未登录（401）", JSON.stringify(before).includes("401"), JSON.stringify(before).slice(0, 160));

  // 导出 → 导入
  const exp = await cA2.call("browser_cookies_export", {}, "auth-a");
  check("导出默认不把明文放进返回值", !exp.cookies, JSON.stringify(Object.keys(exp)));
  check("导出落成了仅本人可读的文件", !!exp.file && fs.existsSync(exp.file), JSON.stringify(exp.file));
  if (process.platform === "win32") {
    console.log("  [33m略[0m 「0600」是 POSIX 权限位语义，Windows 上隔离交给 NTFS ACL（%USERPROFILE% 默认仅本人可读），mode 位恒是 0666");
  } else {
    check("文件权限是 0600", (fs.statSync(exp.file).mode & 0o777) === 0o600, (fs.statSync(exp.file).mode & 0o777).toString(8));
  }
  const jar = JSON.parse(fs.readFileSync(exp.file, "utf8")).cookies;
  const sid = jar.find((c) => c.name === "zc_sid");
  check("httpOnly 的登录 cookie 导得出来（含明文值）", !!sid && !!sid.value && sid.httpOnly === true, JSON.stringify(sid));
  check("它仍然是 session cookie（没被写成持久的）", sid && (sid.session === true || sid.expires === -1), JSON.stringify({ session: sid?.session, expires: sid?.expires }));

  // 导入走 inFile——并发多实例搬登录态的主通道：export 落盘的路径直接交给 import，
  // cookie 明文两头都不经过模型上下文（jar 在这里只是测试自己要拿 sid 做断言）
  const imp = await cD.call("browser_cookies_import", { inFile: exp.file }, "auth-d");
  check("导入报告的 imported 是读回来数过的", imp.imported > 0 && imp.requested >= imp.imported, JSON.stringify(imp).slice(0, 200));

  const after = await cD.call("browser_eval", { expression: `fetch("/auth/me").then(r=>r.json())`}, "auth-d");
  const txt = JSON.stringify(after);
  check("实例 D 现在免登陆了（服务端认这个身份，不是字符串相等）", txt.includes("auth-200") && txt.includes("alice"), txt.slice(0, 220));
  // 同一个 sid = 真的是同一个会话，而不是「碰巧也登录了」
  const sameSid = txt.includes(sid.value);
  check("而且是同一个服务端 session（sid 一致）", sameSid, `${sid.value} vs ${txt.slice(0, 160)}`);
  // httpOnly 语义也跟着过去了：页面 JS 读不到它
  const jsRead = await cD.call("browser_eval", { expression: `document.cookie.includes("zc_sid")` }, "auth-d");
  check("导入后它仍然是 httpOnly（页面 JS 读不到）", JSON.stringify(jsRead).includes("false"), JSON.stringify(jsRead).slice(0, 160));

  // 反证：迁移之前那个 401 不是因为整条路都坏了——换一个没导入的实例仍该是 401
  const cD2 = client(instD, "p2");
  openClients.push(cD2);
  await cD2.init();
  await cD2.call("browser_new_tab", { url: `${BASE}/`, label: "反证" }, "auth-d2");
  // 同一个浏览器实例，cookie 是共享的，所以这里换的是**清掉再验**
  const cleared = await cD.call("browser_cookies_import", { cookies: [{ name: "zc_sid", value: "bogus", domain: "127.0.0.1", path: "/" }], clearFirst: true }, "auth-d");
  check("清场重种也走的同一条读回校验", cleared.cleared === true && cleared.imported === 1, JSON.stringify(cleared));
  const nowBad = await cD.call("browser_eval", { expression: `fetch("/auth/me").then(r=>r.status)`}, "auth-d");
  check("换成假 sid 之后服务端立刻不认了（证明前面那个 200 不是白给的）", JSON.stringify(nowBad).includes("401"), JSON.stringify(nowBad).slice(0, 160));

  fs.rmSync(exp.file, { force: true });
} catch (e) { sectionBlewUp(e); }

// =====================================================================
section("D. 同一个会话内的调用风暴：不许崩、不许串 ref");
// =====================================================================
//
// 前面几节的并发都跨会话。这一节压的是**同一个会话**同时发很多调用——
// CDP 模式下工具层就在本进程里，一个没人接的异常会把整个 server 带走
// （桌面模式下它在 SW 里，顶多废掉一次调用）。所以这里也顺带验进程还活着。

try {
  const agent = "storm";
  await cA2.call("browser_new_tab", { url: `${BASE}/`, label: "风暴" }, agent);
  for (let round = 0; round < ROUNDS; round++) {
    const calls = [];
    for (let i = 0; i < FANOUT; i++) {
      calls.push(cA2.call("browser_read_page", { maxElements: 40 }, agent));
      calls.push(cA2.call("browser_status", {}, agent));
      calls.push(cA2.call("browser_eval", { expression: "1+1" }, agent));
    }
    const rs = await Promise.allSettled(calls);
    const bad = rs.filter((r) => r.status === "rejected").map((r) => String(r.reason?.message || r.reason));
    check(`第 ${round + 1} 轮 ${calls.length} 个并发调用全部有回音`, bad.length === 0, JSON.stringify(bad.slice(0, 3)));
    const pages = rs.filter((r) => r.status === "fulfilled" && r.value && r.value.elements);
    // 判据是 **ref 空间的完整性**，不是「两张表逐字节相同」。
    //
    // 逐字节比会把「页面还在变」误报成串号。取证（2026-08-05，DIAG 抓到的那一轮）：
    // 同一轮里两张表都是 40 条，ref_1..ref_33 完全一致、顺序也一致，差别只在于
    // 一张多了个新元素 ref_34、另一张多了个 ref_1@f3——页面 load 之后仍然会长出元素、
    // iframe 也还在陆续变得可读，而 maxElements 是硬顶，前面多一个就把尾巴挤掉一个。
    // 那恰恰是 slotFor 按设计工作（老元素号不变，新元素拿下一个号），不是踩了 ref 空间。
    //
    // 真正不能容忍的是**同一个 ref 在两张表里指向不同的元素**（串号 / 老元素被重编号）。
    // 这条既抓得住真 bug，又不受「页面还在长」影响。
    const idOf = (e) => `${e.role || ""}|${e.name || ""}|${e.href || ""}`;
    const seenRef = new Map();
    let clash = null;
    for (const pg of pages) {
      for (const e of pg.value.elements || []) {
        const now = idOf(e);
        const prev = seenRef.get(e.ref);
        if (prev === undefined) seenRef.set(e.ref, now);
        else if (prev !== now && !clash) clash = `${e.ref} 先是 ${JSON.stringify(prev)}，后又成了 ${JSON.stringify(now)}`;
      }
    }
    check(`第 ${round + 1} 轮并发 read_page 没有串 ref（同一个 ref 始终指向同一个元素）`, !clash, String(clash));
  }
  const alive = await cA2.call("browser_status", {}, agent);
  check("风暴之后 server 进程还活着、桥接还在", alive.connected !== false, JSON.stringify(alive).slice(0, 160));
} catch (e) { sectionBlewUp(e); }

// =====================================================================
section("E. 并发争抢同一张标签页：只能有一个赢");
// =====================================================================

try {
  const st = await cA2.call("browser_status", {}, "storm");
  const target = st.tabs[0].tabId;
  // 先放开，让它变成「没主的标签页」，再让 FANOUT 个会话同时抢
  await cA2.call("browser_tab_release", { tabId: target }, "storm");
  const grabs = await Promise.allSettled(
    Array.from({ length: FANOUT }, (_, i) => cA2.call("browser_tab_use", { tabId: target, takeover: true }, `grab-${i}`))
  );
  const won = grabs.filter((g) => g.status === "fulfilled");
  check("并发抢同一张标签页，至少有一个成功", won.length >= 1, `${won.length}/${FANOUT} 成功`);
  // 归属是唯一的：抢完之后只能有一个会话持有它
  const owners = [];
  for (let i = 0; i < FANOUT; i++) {
    const s = await cA2.call("browser_status", {}, `grab-${i}`);
    if ((s.tabs || []).some((t) => t.tabId === target)) owners.push(i);
  }
  check("抢完之后这张标签页只属于一个会话", owners.length === 1, JSON.stringify(owners));
} catch (e) { sectionBlewUp(e); }

// =====================================================================
section("F. 两个实例并发冷启动同一份 profile（这一条以前是已知未修）");
// =====================================================================
//
// e2e.mjs 的 I 段用 ensureBrowser 直接压过一遍。这里换成**真的从 MCP 客户端**压：
// FANOUT 个 server 进程同时对一份干净 profile 起来，看它们是不是都驱动同一个浏览器。

try {
  const instC = instance("c");
  openInstances.push(instC);
  const clients = Array.from({ length: Math.min(FANOUT, 6) }, (_, i) => client(instC, `race${i}`));
  for (const c of clients) openClients.push(c);
  // 冷启动窗口里被打回「还没就绪，稍等重试」**是这套系统答应过的行为**，不是失败——
  // 6 个进程同时来，总有几个撞在赢家把浏览器拉起来之前。所以这里走 callWhenReady：
  // 只对这一句重试，别的错误照抛。要验的从来不是「一次就成」，而是重试收敛之后
  // 大家是不是都落在**同一个**浏览器上、各自的标签页还各归各。
  // （直接断言零重试全成的话，这一节会随机器忙闲偶发红，而系统并没有违约。）
  const results = await Promise.allSettled(
    clients.map(async (c, i) => {
      await c.init();
      return await callWhenReady(c, "browser_new_tab", { url: `${BASE}/?race=${i}`, label: `race ${i}` }, `race-${i}`);
    })
  );
  const bad = results.filter((r) => r.status === "rejected").map((r) => String(r.reason?.message || r.reason));

  // 直接盯住根因，而不是只看「调用成没成」。
  //
  // 2026-08-05 抓到的那个 bug 就长在这里：socket 竞争里 listen 抛了 EEXIST，被最外层
  // 兜底接住，进程活着却**既不是主也不是从**——没有桥接，而且不会自愈。它在上面那条
  // 断言里只表现为一句「自启的浏览器还没就绪」，看不出是永久性的（等 30s 也没用）。
  // 所以单独验一条：谁的 stderr 里出现了未捕获的 listen 异常，谁就是被甩出竞争了。
  const strandedBy = clients.filter((c) => /未捕获异常[^\n]*listen (EEXIST|EADDRINUSE)/.test(c.stderr));
  check(
    "没有进程被 listen 异常甩出竞争（既不是主也不是从）",
    strandedBy.length === 0,
    strandedBy.map((c) => `${c.name}: ${(/listen \w+[^\n]*/.exec(c.stderr) || [""])[0]}`).join(" | ")
  );
  // 多主也要单独盯：主是唯一负责起浏览器的，选出两个的话除了抢到冷启动锁的那个，
  // 其余在管道模式下全会报「另一个进程正在起浏览器」——那句话本身是对的，
  // 错的是「怎么会有第二个主」。
  const multiOwner = bad.filter((m) => /另一个进程正在起浏览器/.test(m));
  check("没有选出第二个主（管道模式下多主必然互相抢冷启动锁）", multiOwner.length === 0, JSON.stringify(multiOwner.slice(0, 1)));
  check(`${clients.length} 个 MCP 进程同时冷启动同一份 profile，全部起得来`, bad.length === 0, JSON.stringify(bad.slice(0, 2)));
  const nC = await waitBrowsers(instC.profile, 1);
  check("这份 profile 上只起了一个浏览器", nC === 1, `数到 ${nC} 个`);
  const ids = results.filter((r) => r.status === "fulfilled").map((r) => r.value.tabId);
  check("并发冷启动之后各自的标签页仍然各归各", new Set(ids).size === ids.length, JSON.stringify(ids));
  check("冷启动锁已经释放", !fs.existsSync(path.join(instC.profile, "stagefinch-cli-spawn.lock")));
} catch (e) { sectionBlewUp(e); }

// =====================================================================
section("G. 只设 STAGEFINCH_PROFILE、不设 SOCK：默认 sock 按 profile 错开");
// =====================================================================
//
// 0.39.0 之前默认所有 CLI 实例共用一条 sock：只设了 PROFILE 的第二个实例会静默
// 降级成从会话——它的 PROFILE 根本没人读，所有命令都落到**第一个实例的浏览器**上，
// 返回值看不出任何异样。并发起十几个实例（一实例一 profile）时必踩。
// 判据必须落在「两份 profile 各起了一个浏览器、各自读到自己的页」上。

try {
  // 默认 sock 落在 $HOME/.stagefinch，要隔离就得换 HOME。必须是短路径：
  // unix socket 路径上限 104 字节，macOS 的 TMPDIR（/var/folders/…）一进来就超
  // Windows 不能换 HOME/USERPROFILE：Chrome 153 的远程调试闸（pipe 也在内）以
  // HOME 推算「默认数据目录」，换过之后显式的 --user-data-dir 反而被判成需要
  // 拒绝（实测首行就是 DevTools remote debugging requires a non-default data
  // directory，20000ms 超时全烧在这）。这边也不需要换——端点是命名管道，默认
  // 名字本来就按 profile 哈希错开，正是这一节要验的事。
  const FAKE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "aic-g-home-"));
  const fakeHomeEnv = process.platform === "win32" ? {} : { HOME: FAKE_HOME };
  process.on("exit", () => {
    try {
      removeDirRetry(FAKE_HOME);
    } catch {}
  });
  const g1 = instance("g1");
  const g2 = instance("g2");
  openInstances.push(g1, g2);
  const noSock = { STAGEFINCH_SOCK: undefined, AGENT_IN_CHROME_SOCK: undefined, ...fakeHomeEnv };
  const cg1 = client(g1, "p1", noSock);
  const cg2 = client(g2, "p1", noSock);
  openClients.push(cg1, cg2);
  await cg1.init();
  await cg2.init();

  const [ra, rb] = await Promise.all([
    cg1.call("browser_new_tab", { url: `${BASE}/?g=1`, label: "G1" }, "g-1"),
    cg2.call("browser_new_tab", { url: `${BASE}/?g=2`, label: "G2" }, "g-2"),
  ]);
  check("两个实例同时开页都成功", !!ra.tabId && !!rb.tabId, JSON.stringify([ra, rb]).slice(0, 200));
  const [nG1, nG2] = [await waitBrowsers(g1.profile, 1), await waitBrowsers(g2.profile, 1)];
  check(
    "两份 profile 各起了一个浏览器（第二个没有静默变从）",
    nG1 === 1 && nG2 === 1,
    `g1=${nG1} g2=${nG2}`
  );
  const [pa, pb] = await Promise.all([
    cg1.call("browser_read_page", { maxElements: 10 }, "g-1"),
    cg2.call("browser_read_page", { maxElements: 10 }, "g-2"),
  ]);
  check("各自读到的是自己那个浏览器里的页", String(pa.url).includes("g=1") && String(pb.url).includes("g=2"), JSON.stringify([pa.url, pb.url]));
  if (process.platform === "win32") {
    // 那边默认端点是**命名管道**，不落盘，「数 sock 文件」没有等价物。在测试侧
    // 复刻 defaultSockName + bridgeEndpoint 推管道名试过一轮：哈希输入的口径差着
    // 一层推不出来（推出来的名字和实况对不上），而把它算对就等于把 server 内部
    // 再抄一份进测试——正是本仓库「不写映射表」哲学要防的漂移。「没有静默变从」
    // 这个性质上面两条已经验死：两份 profile 各一个浏览器、各自读到自己的页。
    console.log("  \x1b[33m略\x1b[0m 默认端点在 Windows 上是命名管道（不落盘），无 sock 目录可数；性质由上面两条覆盖");
  } else {
    const socks = fs.readdirSync(path.join(FAKE_HOME, ".stagefinch")).filter((f) => f.endsWith(".sock"));
    check("默认 sock 按 profile 掺 hash，两条互不相同", socks.length === 2 && new Set(socks).size === 2, JSON.stringify(socks));
  }
} catch (e) { sectionBlewUp(e); }

console.log(`\n${fail === 0 ? "\x1b[32m" : "\x1b[31m"}${pass} 通过, ${fail} 失败\x1b[0m`);
if (failures.length) console.log(`失败项：\n  - ${failures.join("\n  - ")}`);
console.log();
process.exit(fail === 0 ? 0 : 1);
