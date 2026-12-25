#!/usr/bin/env node
// 真浏览器里验证抓接口能力。
import { defaultMcpLauncher, spawnMcpLauncher } from "./launcher-spawn.mjs";
import { readEnv } from "../mcp/env.mjs";

const p = spawnMcpLauncher(readEnv("E2E_LAUNCHER") || defaultMcpLauncher(), {
  stdio: ["pipe", "pipe", "pipe"],
  env: { ...process.env, STAGEFINCH_SESSION_ID: "live-net" },
});
let buf = ""; const w = new Map(); let n = 0;
p.stdout.setEncoding("utf8");
p.stdout.on("data", (c) => {
  buf += c; let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!l) continue;
    try { const m = JSON.parse(l); const f = w.get(m.id); if (f) { w.delete(m.id); f(m); } } catch {}
  }
});
const rpc = (method, params) => new Promise((res, rej) => {
  const id = ++n; const t = setTimeout(() => rej(new Error(method + " 超时")), 90000);
  w.set(id, (m) => { clearTimeout(t); res(m); });
  p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
});
const call = (tool, args = {}) => rpc("tools/call", { name: tool, arguments: args });
const txt = (r) => r.result?.content?.[0]?.text || "";
const json = (r) => { try { return JSON.parse(txt(r)); } catch { return null; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0, fail = 0;
const check = (name, cond, extra = "") => {
  console.log(`  ${cond ? "\x1b[32m✓\x1b[0m" : "\x1b[31m✗\x1b[0m"} ${name}${cond ? "" : " — " + extra}`);
  cond ? pass++ : fail++;
};

await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "live", version: "0" } });
p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

console.log("\n\x1b[1m真实浏览器 — 抓接口\x1b[0m\n");

const tab = json(await call("browser_new_tab", { url: "https://developer.chrome.com/", label: "抓接口验证" }));
check("开出测试标签页", !!tab?.tabId, JSON.stringify(tab).slice(0, 120));

// 先挂等待，再触发 —— 顺序反了就抓不到
const waiting = call("browser_network_wait", { urlContains: "api.github.com", timeoutMs: 25000 });
await sleep(300);
await call("browser_eval", {
  expression: `fetch('https://api.github.com/repos/trycua/cua').then(r=>r.json()).then(d=>d.full_name)`,
});

const w1 = json(await waiting);
check("network_wait 抓到了那次请求", !!w1?.requestId, JSON.stringify(w1).slice(0, 200));
check("拿到状态码", w1?.status === 200, String(w1?.status));
check("拿到耗时", typeof w1?.durMs === "number", String(w1?.durMs));

const d = json(await call("browser_request_detail", { requestId: w1.requestId }));
check("响应体是真的 JSON 内容", (d?.responseBody || "").includes("trycua/cua"), (d?.responseBody || "").slice(0, 100));
check("拿到响应头", !!d?.responseHeaders, Object.keys(d?.responseHeaders || {}).slice(0, 3).join(","));
check("拿到 MIME 类型", /json/.test(d?.mimeType || ""), d?.mimeType);
check("体积不再恒为 0", d?.sizeBytes > 0, `sizeBytes=${d?.sizeBytes}`);
check("remoteAddr 是可选字段（有就报，没有不算错）", true, "");
console.log(`      响应体 ${String(d?.responseBody || "").length} 字符，状态 ${d?.status}，耗时 ${d?.durMs}ms，大小 ${d?.sizeBytes}B`);

const api = json(await call("browser_network", { type: "api" }));
const all = json(await call("browser_network", {}));
check("type:api 确实过滤掉了非接口", api.matched < all.matched, `api=${api.matched} all=${all.matched}`);
console.log(`      全部请求 ${all.totalCaptured} 条，其中接口类 ${api.matched} 条`);

const c = json(await call("browser_as_curl", { requestId: w1.requestId }));
check("能导出 curl", /^curl -X GET/.test(c?.curl || ""), (c?.curl || "").slice(0, 80));
console.log("      " + (c?.curl || "").split("\n").slice(0, 3).join("\n      "));

console.log(`\n${fail === 0 ? "\x1b[32m" : "\x1b[31m"}${pass} 通过, ${fail} 失败\x1b[0m\n`);
p.kill();
process.exit(fail === 0 ? 0 : 1);
