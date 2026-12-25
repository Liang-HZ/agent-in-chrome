// e2e 残留标签页的**兜底**认领：只靠 sid 本身判生死，不需要登记表。
//
// ---------------------------------------------------------------------------
// 为什么光有登记表不够
//
// e2e-browser.mjs 的回收（sweepDeadRuns）凭据是 `~/.agent-in-chrome/e2e-runs.json`：
// 遍历表里主人已死的行，冒充那些会话 id 去 close_all。所以它的覆盖面等于「进过表的」。
//
// 没进表的就永远没人认领。这不是假设——2026-08-05 在真机上查到七个：
// `e2e-A` / `e2e-frames` / `e2e-shot` / `e2e-verify` / `e2e-cursor` / `e2e-ergo` /
// `e2e-adopt`，全是**裸名**（没有跑次后缀），占着 8 个标签页。它们来自 c4c9d8a
// (2026-08-03 14:40「会话 id 带跑次后缀 + 按 owner pid 回收残留」)**之前**的版本——
// 那时 sid 就是写死的名字，而登记表是随那个提交一起才有的。于是：
//
//   · 旧版跑的时候没有表可进 → sweepDeadRuns 遍历不到
//   · 新版的 sid 是 `e2e-A-<RUN_ID>`，和裸名 `e2e-A` 是两个会话 → 跑一万次也碰不到
//   · close_all scope:"session" 按 sid 收 → 收不到别的 sid 的
//   · scope:"all" 是刻意不用的（会连用户正用着的页一起关）
//
// 四道门全关死，只剩「关掉 Chrome」这一个出口（会话账本在 chrome.storage.session）。
// 那台机器的 Chrome 两天没关，它们就挂了两天。
//
// 修复只保证了「从此不再产生孤儿」，没有迁移既有的孤儿——典型的只往前修。而且口子
// 是结构性的，不止这一批：手动设 AGENT_IN_CHROME_SESSION_ID 跑一次、登记表被删或被
// 两个并发跑次的读-改-写互相覆盖掉，都会再造出没人认领的会话。
//
// ---------------------------------------------------------------------------
// 所以这一层的凭据换成 sid 自己
//
// 新版 sid 的形状是 `${名字}-${RUN_ID}`，而 RUN_ID = `${进程 pid}-${base36 时刻}`。
// 主人的 pid 就**写在 sid 里**，不用查任何表就能判生死。于是：
//
//   · 尾部能解出 pid 且那个 pid 还活着 → 是活着的跑次的，一根汗毛都不碰
//     （本轮自己的也走这条：RUN_ID 开头就是本进程 pid）
//   · 尾部解不出 pid（裸名）→ 只可能来自带后缀之前的版本，主人早没了 → 收
//   · 尾部能解出 pid 但已经死了 → 崩掉的跑次，登记表漏了它 → 收
//
// 判据不依赖登记表，正好补上登记表漏掉的那一块。登记表那层仍然保留：它能收掉
// **同一轮里名字对不上**的情况，而且报错更具体。两层是补集，不是替代。
//
// 为什么还要再叠一层登记表校验（protectedSids）：并发跑次的 sid 里那个 pid 已经足够
// 保护它了，但表里的行是更强的意图声明——万一以后 RUN_ID 的形状变了，这一层还在。


import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { defaultMcpLauncher, spawnMcpLauncher } from "./launcher-spawn.mjs";

/** 只认这个前缀。别的会话（用户真在用的、别的 agent 的）一概不看 */
export const E2E_PREFIX = "e2e-";

/**
 * 从 sid 尾部解出主人 pid：`e2e-cdp-shadow-61578-msfi8af4` → 61578。
 *
 * 解不出返回 null（裸名、或形状对不上）。**只认尾部**：名字里本来就有数字段的
 * （假如以后出现 `e2e-h2`）不能被误当成 pid，所以锚定到 $ 而不是随便找一段。
 */
export function ownerPidOf(sid) {
  const m = /-(\d+)-[0-9a-z]+$/.exec(String(sid || ""));
  if (!m) return null;
  const pid = Number(m[1]);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

/**
 * 从登记表里收集「主人还活着的跑次」占着的所有会话 id。
 *
 * 死掉的行不进这个集合：那正是 sweepDeadRuns 要收的，它收不干净时也该由本层接手。
 */
export function liveRegisteredSessions(registry, isAlive) {
  const out = new Set();
  for (const row of Array.isArray(registry) ? registry : []) {
    if (!Number.isInteger(row?.pid) || !isAlive(row.pid)) continue;
    for (const sid of Array.isArray(row.sessions) ? row.sessions : []) out.add(sid);
  }
  return out;
}

/**
 * 挑出该收的会话 id。
 *
 * @param otherSessions browser_status 的 otherSessions（[{session, tabIds, ...}]）
 * @param registry      e2e-runs.json 的内容
 * @param isAlive       判进程生死
 * @returns [{ session, tabIds, why }]，why 是给日志用的人话
 */
export function pickStraySessions({ otherSessions, registry = [], isAlive }) {
  const protectedSids = liveRegisteredSessions(registry, isAlive);
  const out = [];
  for (const o of Array.isArray(otherSessions) ? otherSessions : []) {
    const sid = o?.session;
    if (typeof sid !== "string" || !sid.startsWith(E2E_PREFIX)) continue;
    // 手上一个标签页都没有的不值得为它起一个进程
    const tabIds = Array.isArray(o.tabIds) ? o.tabIds : [];
    if (!tabIds.length) continue;
    if (protectedSids.has(sid)) continue;
    const pid = ownerPidOf(sid);
    if (pid !== null && isAlive(pid)) continue; // 活着的跑次（含本轮自己）
    out.push({
      session: sid,
      tabIds,
      why: pid === null ? "旧版裸名会话，主人无从追溯" : `主人进程 ${pid} 已退出`,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// CLI 入口：`node scripts/e2e-sweep.mjs`（或 `npm run e2e:sweep`）
//
// 为什么需要一个能直接跑的入口：上面那套判据以前只在 e2e-browser.mjs 里被调用，
// 也就是**只有下一轮 e2e 开跑时才会执行**。而 e2e 崩掉之后的典型现场恰恰是
// 「用户不打算马上再跑一轮，但用户的 Chrome 里已经留了一堆 e2e 的页」——
// 那时唯一的出口是关掉整个 Chrome（会话账本在 chrome.storage.session）。
// CONTRIBUTING 里又明令禁止手动 close_all 清场（会连并发跑着的别人的会话一起关）。
// 于是「有判据、没手」：判得出该收哪些，却没有一条命令去收。这个入口就是那只手。
//
// 它和 e2e-browser 里那次调用共用同一套判据，因此同样的三条保证在这里也成立：
// 非 e2e- 前缀一概不看、主人还活着的跑次一概不碰、收的手法是**冒充那个会话**再
// close_all scope:"session"（绝不用 scope:"all"，那会关掉用户正用着的页）。
/** 登记表的位置：和 e2e-browser.mjs 里的算法必须一致，否则护不住并发跑着的那一轮 */
function registryPath() {
  const base = process.env.AGENT_IN_CHROME_SOCK
    ? path.dirname(path.resolve(process.env.AGENT_IN_CHROME_SOCK))
    : path.join(os.homedir(), ".agent-in-chrome");
  return path.join(base, "e2e-runs.json");
}

function readRegistryFile() {
  try {
    const v = JSON.parse(fs.readFileSync(registryPath(), "utf8"));
    return Array.isArray(v) ? v : [];
  } catch {
    return []; // 不存在 / 坏了都当空表——登记表只是加固，判据本身不依赖它
  }
}

/** 判进程生死。和 mcp/cdp/browser-launch.mjs 的 pidAlive 同一套：signal 0 只探测不发信号 */
function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e && e.code === "EPERM"; // 存在但不归我管，也算活着
  }
}

/**
 * 起一个 MCP client 冒充某个会话。
 *
 * 冒充是靠 AGENT_IN_CHROME_SESSION_ID：那批标签页在扩展的账本里记在这个 sid 名下，
 * 顶着同一个 sid 连上去，close_all scope:"session" 就精准只收它们。
 */
function sweepClient(sessionId) {
  const launcher =
    process.env.AGENT_IN_CHROME_E2E_LAUNCHER || defaultMcpLauncher();
  const p = spawnMcpLauncher(launcher, {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, AGENT_IN_CHROME_SESSION_ID: sessionId, AGENT_IN_CHROME_TRACE: "off" },
  });
  let buf = "";
  const waiters = new Map();
  let n = 0;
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
        const f = waiters.get(m.id);
        if (f) { waiters.delete(m.id); f(m); }
      } catch {}
    }
  });
  // stderr 必须有人读：管道满了会把 server 卡死在 write 上（见 e2e-browser.mjs 那段注释）
  let errTail = "";
  p.stderr.setEncoding("utf8");
  p.stderr.on("data", (c) => { errTail = (errTail + c).slice(-4000); });
  const rpc = (method, params) =>
    new Promise((res, rej) => {
      const id = ++n;
      const t = setTimeout(() => rej(new Error(`${method} 超时`)), 30000);
      waiters.set(id, (m) => { clearTimeout(t); res(m); });
      p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  return {
    get errTail() { return errTail; },
    async init() {
      await rpc("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "e2e-sweep", version: "0" },
      });
      p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    },
    async call(tool, args = {}) {
      const r = await rpc("tools/call", { name: tool, arguments: args });
      const text = r.result?.content?.[0]?.text ?? "";
      if (r.result?.isError) throw new Error(text);
      try { return JSON.parse(text); } catch { return text; }
    },
    kill() { try { p.kill(); } catch {} },
  };
}

/**
 * 跑一次清扫。
 *
 * @param dryRun     只报告该收哪些，一个都不收
 * @param makeClient 起 MCP client 的工厂。留这个口子是为了能真的测这段——**决定关掉
 *                   哪些标签页**的代码不该只在「上一轮崩了」时才第一次被执行
 *                   （同 pickStraySessions 单测存在的理由）
 * @returns { stray, closed, released } 供测试断言（released = 只解组没关的那些，见下面那段）
 */
export async function runSweep({ dryRun = false, log = console.log, makeClient = sweepClient, registry = null, isAlive = pidAlive } = {}) {
  // 探路的这个会话只用来问 browser_status。名字带 sweep- 前缀而**不带 e2e- 前缀**，
  // 免得它自己被下一次清扫当成残留（它一个标签页都不开，本来也过不了 tabIds 那道门，
  // 但判据不该依赖「碰巧不满足」这种巧合）。
  const probe = makeClient(`sweep-${process.pid}-${Date.now().toString(36)}`);
  let stray = [];
  try {
    await probe.init();
    const st = await probe.call("browser_status");
    stray = pickStraySessions({
      otherSessions: st?.otherSessions,
      registry: registry ?? readRegistryFile(),
      isAlive,
    });
  } finally {
    probe.kill();
  }

  if (!stray.length) {
    log("没有游离的 e2e 会话——干净。");
    return { stray: [], closed: 0 };
  }

  log(`发现 ${stray.length} 个游离的 e2e 会话：`);
  for (const s of stray) log(`  · ${s.session}（${s.why}）占着 ${s.tabIds.length} 个标签页`);
  if (dryRun) {
    log("\n--dry-run：一个都没收。去掉这个参数才真的关。");
    return { stray, closed: 0 };
  }

  let closed = 0;
  let released = 0;
  for (const s of stray) {
    // 逐个独立 try：真机上遇到过 debugger attach 卡死的页（close_all 走的 detach 回不来），
    // 一个卡住不能连累后面的——2026-08-05 那七个里另外六个就是这么收掉的
    const c = makeClient(s.session);
    try {
      await c.init();
      const r = await c.call("browser_close_all", { scope: "session" });
      const n = r?.closedCount || 0;
      // **releasedCount 必须一起报出来。** close_all 对「记了归属、却不在 ourTabs 上」的页
      // 只解组还人、不关（那条不变量是「只关 agent 自己开的页」）。e2e 被 SIGKILL 打死时
      // 正好可能有一张页刚建出来、ourTabs 还没落到 storage.session——它于是被当成用户的页
      // 放掉，留在屏幕上却不再属于任何会话，下次清扫也看不见它了。
      // 2026-09-06 真机上就掉了一张（`/emulate?nometa=1`）。只报 closed 的话，这行汇总
      // 会说「收干净了」，而屏幕上还留着一张——又是一次空口的「做好了」。
      const rel = r?.releasedCount || 0;
      closed += n;
      released += rel;
      log(`  \x1b[32m✓\x1b[0m ${s.session}：收掉 ${n} 个标签页${rel ? `，另有 ${rel} 张只解了组没关（见下）` : ""}`);
    } catch (e) {
      log(`  \x1b[33m·\x1b[0m ${s.session}：这次没收成（${String(e.message).slice(0, 120)}）——下次再跑还会看见它`);
    } finally {
      c.kill();
    }
  }
  log(`\n共收掉 ${closed} 个标签页。用户自己的页一张没动。`);
  if (released) {
    log(
      `另有 ${released} 张页只解了组、没有关：close_all 只关「确实是 agent 自己开的」那些，` +
        `而这几张在扩展账本上只有归属、没有「我开的」这一笔（e2e 被强杀时刚建出来、还没落盘就会这样）。` +
        `它们此后不再属于任何会话，本命令也就再看不见它们——请自己确认一下要不要关掉。`
    );
  }
  return { stray, closed, released };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dryRun = process.argv.includes("--dry-run") || process.argv.includes("-n");
  try {
    await runSweep({ dryRun });
    process.exit(0);
  } catch (e) {
    console.error(`清扫没跑成：${e.message}`);
    console.error("桥接没连上多半是 Chrome 没开、或扩展被停用。先 `node scripts/install.mjs --check`。");
    process.exit(1);
  }
}
