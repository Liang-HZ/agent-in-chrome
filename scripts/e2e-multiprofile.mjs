#!/usr/bin/env node
// 本地真浏览器双配置文件全栈端到端测试（Chrome for Testing + 真扩展 + 真 Native Messaging）。
//
// 为什么用 Chrome for Testing（CfT）而不是系统品牌版 Google Chrome.app：
//   1. Chrome 137+ 品牌版静默忽略 --load-extension，根本装不进本地解压扩展；
//   2. CfT 的 NativeMessagingHosts 目录与用户品牌版 Chrome 完全隔离，绝不触碰、
//      不改写、不重启用户正在使用的 Chrome 或 ~/.stagefinch/bridge.sock。
//
// 环境变量：
//   STAGEFINCH_CFT_BIN   显式指定 Chrome for Testing 可执行文件路径（可选，默认自动探测本机缓存）
//
//   npm run e2e:multiprofile
//   node scripts/e2e-multiprofile.mjs

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXT_DIR = path.join(ROOT, "extension");
const SERVER = path.join(ROOT, "mcp", "server.mjs");
const HOST = path.join(ROOT, "native-host", "host.mjs");
const FIXTURE = path.join(ROOT, "scripts", "fixture-server.mjs");
const HOST_NAME = "dev.stagefinch.host";

let passed = 0;
let failed = 0;
const failures = [];
const check = (name, cond, extra = "") => {
  if (cond) {
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
    passed++;
  } else {
    console.log(`  \x1b[31m✗\x1b[0m ${name}${extra ? ` — ${String(extra).slice(0, 260)}` : ""}`);
    failures.push(name);
    failed++;
  }
};
const section = (s) => console.log(`\n\x1b[1m${s}\x1b[0m`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 15000, step = 150) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(step);
  }
  return await fn();
}

/** 探测本机缓存的 Chrome for Testing 可执行文件（不碰品牌版 Google Chrome.app） */
function findCfT() {
  if (process.env.STAGEFINCH_CFT_BIN && fs.existsSync(process.env.STAGEFINCH_CFT_BIN)) {
    return process.env.STAGEFINCH_CFT_BIN;
  }
  const home = os.homedir();
  const candidates = [];
  const scanVersions = (base, rels) => {
    if (!fs.existsSync(base)) return;
    let ents = [];
    try {
      ents = fs.readdirSync(base).sort().reverse();
    } catch {
      return;
    }
    for (const v of ents) {
      for (const rel of rels) {
        const full = path.join(base, v, rel);
        if (fs.existsSync(full)) candidates.push(full);
      }
    }
  };
  if (process.platform === "darwin") {
    scanVersions(path.join(home, ".cache", "cft", "chrome"), [
      "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
      "chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    ]);
    scanVersions(path.join(home, "Library", "Caches", "ms-playwright"), [
      "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
      "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
    ]);
    scanVersions(path.join(home, ".cache", "puppeteer", "chrome"), [
      "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
      "chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    ]);
  } else if (process.platform === "linux") {
    scanVersions(path.join(home, ".cache", "cft", "chrome"), ["chrome-linux64/chrome"]);
    scanVersions(path.join(home, ".cache", "ms-playwright"), ["chrome-linux/chrome"]);
    scanVersions(path.join(home, ".cache", "puppeteer", "chrome"), ["chrome-linux64/chrome"]);
  }
  return candidates[0] || null;
}

const CFT_BIN = findCfT();
if (!CFT_BIN) {
  console.error(
    "未找到 Chrome for Testing（CfT）缓存二进制。品牌版 Chrome 137+ 会静默忽略 --load-extension，\n" +
      "请设置 STAGEFINCH_CFT_BIN 指向 Google Chrome for Testing 可执行文件后重跑。"
  );
  process.exit(1);
}

// 读取仓库登记的扩展 ID（开发版 + 商店版）
const EXT_IDS = fs
  .readFileSync(path.join(ROOT, ".ext-id.txt"), "utf8")
  .split("\n")
  .map((l) => l.trim())
  .filter((l) => /^[a-p]{32}$/.test(l));
if (!EXT_IDS.length) {
  console.error(".ext-id.txt 为空，无法构造 Native Messaging allowed_origins");
  process.exit(1);
}

// 全隔离临时目录与短 socket（macOS unix socket 上限 104 字节）
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "sf-cft-mp-"));
const SOCK = path.join(process.platform === "win32" ? os.tmpdir() : "/tmp", `sf-mp-${process.pid}.sock`);
const FAKE_HOME = path.join(TMP, "home");
const PROF_A = path.join(TMP, "profA");
const PROF_B = path.join(TMP, "profB");
const TRACE_DIR = path.join(TMP, "traces");
const SHOT_DIR = path.join(TMP, "shots");
for (const d of [path.join(FAKE_HOME, ".stagefinch"), PROF_A, PROF_B, TRACE_DIR, SHOT_DIR]) {
  fs.mkdirSync(d, { recursive: true });
}

// 仅写入 CfT 专属与临时 profile 的 NativeMessagingHosts（绝不碰用户品牌版 Google/Chrome/）
const MANIFEST_BACKUPS = [];
function writeTemporaryManifest(dir, contentObj) {
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, `${HOST_NAME}.json`);
  let prev = null;
  if (fs.existsSync(target)) prev = fs.readFileSync(target, "utf8");
  fs.writeFileSync(target, JSON.stringify(contentObj, null, 2) + "\n", { mode: 0o644 });
  MANIFEST_BACKUPS.push({ target, prev });
}

function restoreManifests() {
  for (const item of MANIFEST_BACKUPS.splice(0).reverse()) {
    try {
      if (item.prev !== null) fs.writeFileSync(item.target, item.prev);
      else fs.rmSync(item.target, { force: true });
    } catch {}
  }
}

const LAUNCHER = path.join(TMP, "cft-host-launcher.sh");
fs.writeFileSync(
  LAUNCHER,
  [
    "#!/bin/sh",
    `export HOME=${JSON.stringify(FAKE_HOME)}`,
    `export STAGEFINCH_SOCK=${JSON.stringify(SOCK)}`,
    `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(HOST)}`,
    "",
  ].join("\n"),
  { mode: 0o755 }
);
fs.chmodSync(LAUNCHER, 0o755);

const hostManifest = {
  name: HOST_NAME,
  description: "Stagefinch multi-profile CfT test host",
  path: LAUNCHER,
  type: "stdio",
  allowed_origins: EXT_IDS.map((id) => `chrome-extension://${id}/`),
};

// 严格只在 CfT per-product 目录与临时 profile 内落盘（绝不触碰 Google/Chrome/NativeMessagingHosts，也不凭空建 Chromium 目录）
const cftNmhDirs = [
  path.join(PROF_A, "NativeMessagingHosts"),
  path.join(PROF_B, "NativeMessagingHosts"),
];
const isChromiumBin = /Chromium\.app|\/chromium$/i.test(CFT_BIN);
if (process.platform === "darwin") {
  cftNmhDirs.push(
    isChromiumBin
      ? path.join(os.homedir(), "Library", "Application Support", "Chromium", "NativeMessagingHosts")
      : path.join(os.homedir(), "Library", "Application Support", "Google", "Chrome for Testing", "NativeMessagingHosts")
  );
} else if (process.platform === "linux") {
  cftNmhDirs.push(
    isChromiumBin
      ? path.join(os.homedir(), ".config", "chromium", "NativeMessagingHosts")
      : path.join(os.homedir(), ".config", "google-chrome-for-testing", "NativeMessagingHosts")
  );
}
for (const d of cftNmhDirs) writeTemporaryManifest(d, hostManifest);

const LIVE_CHILDREN = [];
const LIVE_CFT_PIDS = [];

function killTreeSync(pid) {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {}
  }
  const end = Date.now() + 1500;
  while (Date.now() < end) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    try {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    } catch {}
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
}

function removeDirRetry(dir) {
  for (let i = 0; i < 20; i++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      return;
    } catch {
      try {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 80);
      } catch {}
    }
  }
}

let cleaned = false;
function cleanup() {
  if (cleaned) return;
  cleaned = true;
  for (const pid of LIVE_CFT_PIDS.splice(0)) killTreeSync(pid);
  for (const p of LIVE_CHILDREN.splice(0)) {
    try {
      p.kill();
    } catch {}
  }
  restoreManifests();
  try {
    fs.rmSync(SOCK, { force: true });
  } catch {}
  removeDirRetry(TMP);
}
process.on("exit", cleanup);
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    cleanup();
    process.exit(1);
  });
}

function spawnMcp(name) {
  const p = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      HOME: FAKE_HOME,
      USERPROFILE: FAKE_HOME,
      STAGEFINCH_SOCK: SOCK,
      STAGEFINCH_SESSION_ID: `cft-mp-${name}-${process.pid}`,
      STAGEFINCH_TRACE_DIR: TRACE_DIR,
      STAGEFINCH_SHOT_DIR: SHOT_DIR,
      STAGEFINCH_NO_UPDATE_NOTIFIER: "1",
      STAGEFINCH_NO_FG_GUARD: "1",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  LIVE_CHILDREN.push(p);
  let buf = "";
  let errTail = "";
  const pending = new Map();
  let seq = 0;
  p.stderr.setEncoding("utf8");
  p.stderr.on("data", (d) => (errTail = (errTail + d).slice(-6000)));
  p.stdout.setEncoding("utf8");
  p.stdout.on("data", (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      try {
        const m = JSON.parse(line);
        const fn = pending.get(m.id);
        if (fn) {
          pending.delete(m.id);
          fn(m);
        }
      } catch {}
    }
  });
  const rpc = (method, params, timeoutMs = 25000) =>
    new Promise((res, rej) => {
      const id = ++seq;
      const t = setTimeout(() => {
        pending.delete(id);
        rej(new Error(`${name}:${method} 超时 (${timeoutMs}ms)`));
      }, timeoutMs);
      pending.set(id, (m) => {
        clearTimeout(t);
        res(m);
      });
      p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  return {
    p,
    errTail: () => errTail,
    async init() {
      await rpc("initialize", {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: `cft-e2e-${name}`, version: "1.0.0" },
      });
      p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    },
    async call(tool, args = {}, timeoutMs = 25000) {
      const r = await rpc("tools/call", { name: tool, arguments: args }, timeoutMs);
      const text = (r?.result?.content || []).map((c) => c.text || "").join("\n");
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {}
      return {
        ok: !r?.error && r?.result?.isError === false,
        isError: !!r?.error || r?.result?.isError === true,
        text: r?.error ? String(r.error.message || JSON.stringify(r.error)) : text,
        json,
      };
    },
  };
}

function launchCfT(profileDir) {
  const p = spawn(
    CFT_BIN,
    [
      `--user-data-dir=${profileDir}`,
      "--headless=new",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      `--disable-extensions-except=${EXT_DIR}`,
      `--load-extension=${EXT_DIR}`,
      "about:blank",
    ],
    {
      detached: true,
      stdio: ["ignore", "ignore", "pipe"],
    }
  );
  LIVE_CFT_PIDS.push(p.pid);
  p.stderr.resume();
  return p;
}

try {
  console.log(`\nChrome for Testing: ${CFT_BIN}`);
  console.log(`隔离 socket: ${SOCK}`);

  // 1. 起本地测试站
  const fixture = spawn(process.execPath, [FIXTURE], { stdio: ["ignore", "pipe", "pipe"] });
  LIVE_CHILDREN.push(fixture);
  fixture.stderr.resume();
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

  // 2. 起 Owner + Peer 两个 MCP server
  const S1 = spawnMcp("owner");
  await S1.init();
  await sleep(300);
  const S2 = spawnMcp("peer");
  await S2.init();

  // 3. 顺序拉起两个独立 CfT 实例（先等 CfT-A 就绪锁定 idA，再拉 CfT-B 锁定 idB，消除启动先后竞态）
  section("1. 双 CfT 真扩展同时接入同一桥接（零踢出、不同 profileId）");
  const cftA = launchCfT(PROF_A);

  let lastStatus = null;
  const stFirst = await until(async () => {
    try {
      const r = await S1.call("browser_status", {}, 3000);
      lastStatus = r;
      const profs = Array.isArray(r.json?.profiles) ? r.json.profiles : [];
      return profs.length === 1 ? r : null;
    } catch (e) {
      lastStatus = { ok: false, isError: true, text: `POLL_ERR: ${e.message}` };
      return null;
    }
  }, 16000, 300);
  const idA = stFirst?.json?.profiles?.[0]?.profileId || null;

  const cftB = launchCfT(PROF_B);
  const stReady = await until(async () => {
    try {
      const r = await S1.call("browser_status", {}, 3000);
      lastStatus = r;
      const profs = Array.isArray(r.json?.profiles) ? r.json.profiles : [];
      return profs.length === 2 ? r : null;
    } catch (e) {
      lastStatus = { ok: false, isError: true, text: `POLL_ERR: ${e.message}` };
      return null;
    }
  }, 16000, 300);

  const profs = Array.isArray(stReady?.json?.profiles) ? stReady.json.profiles : [];
  check(
    "2 个真实 CfT 扩展同时连上桥接",
    profs.length === 2,
    String(JSON.stringify(lastStatus?.json || lastStatus?.text || null)).slice(0, 260)
  );
  const idB = profs.find((p) => p?.profileId && p.profileId !== idA)?.profileId || null;
  check(
    "两个真实扩展各自生成不同的稳定 profileId (p_*)",
    /^p_[a-f0-9]{8,}$/.test(String(idA || "")) && /^p_[a-f0-9]{8,}$/.test(String(idB || "")) && idA !== idB,
    JSON.stringify([idA, idB])
  );

  // 稳态 1.5s 不掉线不踢出
  await sleep(1500);
  let stStable;
  try {
    stStable = await S1.call("browser_status", {}, 4000);
  } catch (e) {
    stStable = { ok: false, isError: true, text: `STABLE_ERR: ${e.message}`, json: null };
  }
  const stableIds = (Array.isArray(stStable.json?.profiles) ? stStable.json.profiles : []).map((p) => p?.profileId);
  check("持续 1.5s 后 2 个真实扩展仍同时在线（零踢出）", stableIds.length === 2 && stableIds.includes(idA) && stableIds.includes(idB), JSON.stringify(stableIds));

  if (idA && idB) {
    section("2. 真浏览器双配置并发开页、读页、openHosts 与 Cookie 隔离");
    const [tabA, tabB] = await Promise.all([
      S1.call("browser_new_tab", { profile: idA, url: `${BASE}/?cft=A`, label: "CfT-A" }),
      S2.call("browser_new_tab", { profile: idB, url: `${BASE}/?cft=B`, label: "CfT-B" }),
    ]);
    check(
      "两个 MCP 会话并发向不同 CfT 配置开页并拿到复合 tabId",
      tabA.ok && tabB.ok && String(tabA.json?.tabId || "").startsWith(`${idA}:`) && String(tabB.json?.tabId || "").startsWith(`${idB}:`),
      JSON.stringify([tabA.json || tabA.text, tabB.json || tabB.text])
    );

    const [rpA, rpB] = await Promise.all([
      S1.call("browser_read_page", { tabId: tabA.json?.tabId, maxElements: 10 }),
      S2.call("browser_read_page", { tabId: tabB.json?.tabId, maxElements: 10 }),
    ]);
    check(
      "并发 read_page 各自读到对应 CfT 配置的真实页面（零串台）",
      rpA.ok && rpB.ok && String(rpA.json?.url || "").includes("cft=A") && String(rpB.json?.url || "").includes("cft=B"),
      JSON.stringify([rpA.json?.url || rpA.text, rpB.json?.url || rpB.text])
    );

    // 真实 Cookie 隔离：在 CfT-A 登录，验证 CfT-A 为 200、CfT-B 仍为 401
    const loginA = await S1.call("browser_eval", { tabId: tabA.json?.tabId, expression: `fetch("/auth/login").then(r=>r.json())` });
    const [meA, meB] = await Promise.all([
      S1.call("browser_eval", { tabId: tabA.json?.tabId, expression: `fetch("/auth/me").then(r=>r.status)` }),
      S2.call("browser_eval", { tabId: tabB.json?.tabId, expression: `fetch("/auth/me").then(r=>r.status)` }),
    ]);
    check(
      "真浏览器 Cookie 严格按配置隔离（CfT-A 登录 200，CfT-B 仍未登录 401）",
      loginA.ok && JSON.stringify(meA.json).includes("200") && JSON.stringify(meB.json).includes("401"),
      JSON.stringify({ loginA: loginA.ok, meA: meA.json || meA.text, meB: meB.json || meB.text })
    );

    // 客观 openHosts 线索检查
    const stHosts = await until(async () => {
      const r = await S1.call("browser_status", {});
      const arr = Array.isArray(r.json?.profiles) ? r.json.profiles : [];
      const okBoth = arr.length === 2 && arr.every((p) => Array.isArray(p.openHosts) && p.openHosts.some((h) => String(h.host).startsWith("127.0.0.1")));
      return okBoth ? r : null;
    }, 5000, 200);
    check("双配置在线时 browser_status 准确上报两配置的真实 openHosts（仅 host 无路径）", !!stHosts);

    section("3. 强杀 CfT-A → 目标配置 fail-closed（零静默回退），CfT-B 毫发无损");
    killTreeSync(cftA.pid);
    const downOne = await until(async () => {
      const r = await S1.call("browser_status", {});
      const arr = Array.isArray(r.json?.profiles) ? r.json.profiles : [];
      return arr.length === 1 && arr[0]?.profileId === idB ? r : null;
    }, 10000, 200);
    check("杀掉 CfT-A 后集群立即收敛为仅剩 CfT-B 在线", !!downOne);

    const callDeadA = await S1.call("browser_read_page", { tabId: tabA.json?.tabId, maxElements: 10 });
    check("再操作已关闭的 CfT-A 时必须 fail-closed（绝不静默回退到 CfT-B）", callDeadA.isError && !String(callDeadA.text || "").includes("cft=B"), String(callDeadA.text || "").slice(0, 220));

    const callAliveB = await S2.call("browser_read_page", { tabId: tabB.json?.tabId, maxElements: 10 });
    check("CfT-B 全程毫发无损，继续正常读页", callAliveB.ok && String(callAliveB.json?.url || "").includes("cft=B"), JSON.stringify(callAliveB.json?.url || callAliveB.text));
  }
} finally {
  cleanup();
}

console.log(`\n${failed === 0 ? "\x1b[32m" : "\x1b[31m"}${passed} 通过, ${failed} 失败\x1b[0m`);
if (failures.length) console.log("失败项：\n  - " + failures.join("\n  - "));
console.log("");
process.exit(failed === 0 ? 0 : 1);
