#!/usr/bin/env node
// read_page 的耗时基线 + 「优化前后结果完全一致」的对比工具。
//
// 为什么要有它：性能优化最容易的翻车方式是「快了，但少读了东西」。
// 靠肉眼看返回值看不出少了哪个元素，所以这里把每次 read_page 的结果**规范化后存盘**，
// 优化前后各存一份，逐字段比对，差一个元素都会报出来。
//
//   node scripts/read-page-bench.mjs --save before          # 存基线
//   node scripts/read-page-bench.mjs --save after           # 存优化后
//   node scripts/read-page-bench.mjs --diff before after    # 比对
//   node scripts/read-page-bench.mjs --save after --sites   # 顺带跑几个真实站点
//
// 依赖：Chrome 在跑、扩展已启用、桥接正常。默认打本地测试站（结果确定）；
// 加 --sites 才会联网，那部分结果本来就不稳定，只用来看耗时量级。
//
// 环境变量：
//   AGENT_IN_CHROME_E2E_LAUNCHER  MCP 启动器路径（默认 ~/.agent-in-chrome/agent-in-chrome/mcp-launcher.sh，Windows 是 .bat）
//   AGENT_IN_CHROME_SOCK   桥接 socket（默认 ~/.agent-in-chrome/agent-in-chrome.sock）

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { defaultMcpLauncher, spawnMcpLauncher } from "./launcher-spawn.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LAUNCHER = process.env.AGENT_IN_CHROME_E2E_LAUNCHER || defaultMcpLauncher();
const OUT_DIR = process.env.AGENT_IN_CHROME_BENCH_DIR || path.join(os.tmpdir(), "aic-read-page-bench");

const args = process.argv.slice(2);
const saveAs = args.includes("--save") ? args[args.indexOf("--save") + 1] : null;
const diffPair = args.includes("--diff") ? [args[args.indexOf("--diff") + 1], args[args.indexOf("--diff") + 2]] : null;
const withSites = args.includes("--sites");
const ROUNDS = Number(process.env.AGENT_IN_CHROME_BENCH_ROUNDS || 5);

// ------------------------------------------------------------------ 对比模式

/**
 * 只留「内容与质量」相关的字段：坐标会随滚动位置浮动，不参与一致性判定。
 *
 * 两次采集之间必然变化、但与「读到了什么」无关的东西也要抹平，否则满屏假差异
 * 反而掩盖真差异：本地测试站每次起在随机端口上；Chrome 的 frameId 每次开页都不同。
 */
function normalize(page) {
  const frameSeq = new Map();
  const fid = (s) =>
    String(s).replace(/f(\d+)/g, (_, n) => {
      if (!frameSeq.has(n)) frameSeq.set(n, "F" + frameSeq.size);
      return frameSeq.get(n);
    });
  const port = (s) => (s == null ? s : String(s).replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:PORT"));
  return {
    url: port(page.url),
    title: page.title,
    elementsTruncated: !!page.elementsTruncated,
    textTruncated: !!page.textTruncated,
    // 正文里也有帧号（"--- iframe f7 <url> ---" 这种分隔行），一并规范化，
    // 否则每次跑都会因为 Chrome 换了 frameId 而报出假差异
    text: port(String(page.text || "").replace(/--- iframe f(\d+) /g, (_, n) => `--- iframe ${fid("f" + n)} `)),
    frames: (page.frames || []).map((f) => ({
      frame: fid(f.frame),
      url: port(f.url),
      elements: f.elements,
      coords: f.coords,
      skipped: f.skipped,
    })),
    elements: (page.elements || []).map((e) => ({
      ref: fid(e.ref),
      role: e.role,
      name: e.name,
      href: port(e.href),
      value: e.value,
      disabled: e.disabled,
      checked: e.checked,
      inShadow: e.inShadow,
      frame: e.frame ? fid(e.frame) : undefined,
      coordsUnknown: e.coordsUnknown,
      // 尺寸参与比对（位置不参与）：元素换了一个就会露馅
      size: e.box ? [e.box[2], e.box[3]] : null,
    })),
  };
}

function diffDumps(a, b) {
  const problems = [];
  const A = JSON.parse(fs.readFileSync(path.join(OUT_DIR, a + ".json"), "utf8"));
  const B = JSON.parse(fs.readFileSync(path.join(OUT_DIR, b + ".json"), "utf8"));
  const keys = new Set([...Object.keys(A.pages), ...Object.keys(B.pages)]);
  for (const k of keys) {
    const x = A.pages[k];
    const y = B.pages[k];
    if (!x || !y) {
      problems.push(`${k}: 只有一边有数据`);
      continue;
    }
    if (x.text !== y.text) {
      problems.push(`${k}: 正文不一致（${x.text.length} vs ${y.text.length} 字符）`);
      const n = Math.min(x.text.length, y.text.length);
      let i = 0;
      while (i < n && x.text[i] === y.text[i]) i++;
      problems.push(`    首个差异在第 ${i} 字符：${JSON.stringify(x.text.slice(i, i + 60))} vs ${JSON.stringify(y.text.slice(i, i + 60))}`);
    }
    const ex = x.elements;
    const ey = y.elements;
    if (ex.length !== ey.length) problems.push(`${k}: 元素条数不一致 ${ex.length} vs ${ey.length}`);
    const n = Math.min(ex.length, ey.length);
    for (let i = 0; i < n; i++) {
      const sx = JSON.stringify(ex[i]);
      const sy = JSON.stringify(ey[i]);
      if (sx !== sy) problems.push(`${k}: 第 ${i} 个元素不一致\n    ${sx}\n    ${sy}`);
    }
    for (let i = n; i < Math.max(ex.length, ey.length); i++) {
      problems.push(`${k}: 多出来的元素 ${JSON.stringify((ex[i] || ey[i]))}`);
    }
    if (JSON.stringify(x.frames) !== JSON.stringify(y.frames)) {
      problems.push(`${k}: frames 不一致\n    ${JSON.stringify(x.frames)}\n    ${JSON.stringify(y.frames)}`);
    }
    for (const f of ["title", "elementsTruncated", "textTruncated"]) {
      if (JSON.stringify(x[f]) !== JSON.stringify(y[f])) problems.push(`${k}: ${f} 不一致 ${x[f]} vs ${y[f]}`);
    }
  }
  console.log(`\n\x1b[1m对比 ${a} → ${b}\x1b[0m（${keys.size} 个页面）`);
  // 机器上同时跑着别的东西时中位数会被调度噪音带跑，min 才是「这段代码本身要多久」
  // 的稳定估计，所以两个都报
  console.log("\n耗时 ms（min / 中位数）：");
  for (const k of keys) {
    const x = A.timing[k];
    const y = B.timing[k];
    if (!x || !y) continue;
    const dm = (((y.min - x.min) / x.min) * 100).toFixed(0);
    const dd = (((y.median - x.median) / x.median) * 100).toFixed(0);
    console.log(
      `  ${k.padEnd(24)} min ${String(x.min).padStart(5)} → ${String(y.min).padStart(5)} (${dm > 0 ? "+" : ""}${dm}%)   ` +
        `中位 ${String(x.median).padStart(5)} → ${String(y.median).padStart(5)} (${dd > 0 ? "+" : ""}${dd}%)   元素 ${A.pages[k]?.elements.length}`
    );
  }
  if (problems.length) {
    console.log(`\n\x1b[31m内容不一致，共 ${problems.length} 处：\x1b[0m`);
    for (const p of problems.slice(0, 40)) console.log("  " + p);
    process.exit(1);
  }
  console.log("\n\x1b[32m✓ 两次的元素集合、正文、frames 完全一致（无损）\x1b[0m\n");
  process.exit(0);
}

if (diffPair) diffDumps(diffPair[0], diffPair[1]);

// ------------------------------------------------------------------ 采集模式

const fixture = spawn(process.execPath, [path.join(ROOT, "scripts", "fixture-server.mjs")], { stdio: ["ignore", "pipe", "pipe"] });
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
// 测试站中途死掉的话，之后的每次导航都是 ERR_CONNECTION_REFUSED，
// 而基线数据会静悄悄地作废——所以它的遗言要有人读、它的死要当场喊
let fixtureStopping = false;
fixture.stderr.setEncoding("utf8");
let fixtureErrTail = "";
fixture.stderr.on("data", (c) => { fixtureErrTail = (fixtureErrTail + c).slice(-8000); });
fixture.on("exit", (code, sig) => {
  if (fixtureStopping) return;
  console.error(`\n\x1b[31m测试站中途退出了：code=${code} signal=${sig}，本轮数据不可信\x1b[0m${fixtureErrTail.trim() ? `\n${fixtureErrTail.trim()}` : ""}`);
});
process.on("exit", () => { fixtureStopping = true; try { fixture.kill(); } catch {} });

function client(sessionId) {
  const p = spawnMcpLauncher(LAUNCHER, { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, AGENT_IN_CHROME_SESSION_ID: sessionId } });
  let buf = "";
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
        if (f) { w.delete(m.id); f(m); }
      } catch {}
    }
  });
  const rpc = (method, params) =>
    new Promise((res, rej) => {
      const id = ++n;
      const t = setTimeout(() => rej(new Error(method + " 超时")), 120000);
      w.set(id, (m) => { clearTimeout(t); res(m); });
      p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  return {
    async init() {
      await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "bench", version: "0" } });
      p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    },
    async call(tool, a = {}) {
      const r = await rpc("tools/call", { name: tool, arguments: a });
      const text = r.result?.content?.[0]?.text ?? "";
      if (r.result?.isError) throw new Error(text);
      try { return JSON.parse(text); } catch { return text; }
    },
    kill() { try { p.kill(); } catch {} },
  };
}

const PAGES = [
  ["fixture-main", BASE + "/"],
  ["fixture-frames-hard", BASE + "/frames-hard"],
  ["heavy-1500", BASE + "/heavy?n=1500"],
  ["heavy-6000", BASE + "/heavy?n=6000"],
  ["heavy-15000", BASE + "/heavy?n=15000"],
];
const SITES = [
  ["real-mdn", "https://developer.mozilla.org/en-US/docs/Web/API/Window"],
  ["real-wikipedia", "https://en.wikipedia.org/wiki/Web_browser"],
  ["real-github-diff", "https://github.com/nodejs/node/commit/9b7a9914a5"],
];

const C = client("bench-" + Date.now().toString(36));
await C.init();
const st = await C.call("browser_status");
if (!st.connected) {
  console.error("桥接未连接");
  process.exit(2);
}

const pages = {};
const timing = {};
for (const [name, url] of [...PAGES, ...(withSites ? SITES : [])]) {
  const t = await C.call("browser_new_tab", { url, label: "bench " + name });
  await new Promise((r) => setTimeout(r, 1200));
  const ms = [];
  let last = null;
  for (let i = 0; i < ROUNDS; i++) {
    const t0 = Date.now();
    last = await C.call("browser_read_page", { maxElements: 400, maxText: 40000 });
    ms.push(Date.now() - t0);
  }
  ms.sort((a, b) => a - b);
  timing[name] = { median: ms[Math.floor(ms.length / 2)], min: ms[0], max: ms[ms.length - 1], all: ms };
  pages[name] = normalize(last);
  const nodes = await C.call("browser_eval", { expression: "document.querySelectorAll('*').length" }).catch(() => ({ value: "?" }));
  console.log(
    `${name.padEnd(24)} 节点 ${String(nodes.value).padStart(6)}  元素 ${String(pages[name].elements.length).padStart(4)}  ` +
      `正文 ${String(pages[name].text.length).padStart(6)}  耗时中位 ${String(timing[name].median).padStart(5)}ms  (${ms.join("/")})`
  );
  await C.call("browser_close_tab", { tabId: t.tabId }).catch(() => {});
}

if (saveAs) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, saveAs + ".json"), JSON.stringify({ at: Date.now(), pages, timing }, null, 1));
  console.log(`\n已存到 ${path.join(OUT_DIR, saveAs + ".json")}`);
}
C.kill();
process.exit(0);
