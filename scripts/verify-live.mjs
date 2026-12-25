#!/usr/bin/env node
// 真实链路验证：装完扩展、扩展连上之后跑这个（不用重启 Chrome）。
//
// 它走的是和 agent 完全一样的路径——spawn 真的 mcp/server.mjs，用 MCP 协议跟它说话，
// 等你的 Chrome 扩展从 native messaging 那头连进来，然后真的去列你打开的标签页。
//
//   node scripts/verify-live.mjs
//
// 通过 = agent 现在能控制你的浏览器了。

import { spawn } from "node:child_process";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bridgeEndpoint } from "../mcp/token.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WAIT_MS = Number(process.argv[2] || 60_000);
const SOCK =
  process.env.AGENT_IN_CHROME_SOCK || path.join(os.homedir(), ".agent-in-chrome", "agent-in-chrome.sock");
// Windows 上真正的端点是 SOCK 派生的命名管道（见 mcp/token.mjs），探活要连它
const ENDPOINT = bridgeEndpoint(SOCK);

const ok = (s) => console.log(`  \x1b[32m✓\x1b[0m ${s}`);
const bad = (s) => console.log(`  \x1b[31m✗\x1b[0m ${s}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

console.log("\n\x1b[1mStagefinch — 真实链路验证\x1b[0m\n");

// 桥接 socket 是单主的。agent 一旦起来就占着它，这时候再 spawn 一个 MCP server
// 必然撞车，报错看起来像「装失败了」，其实只是撞了。先探一下，把话说清楚。
const busy = await new Promise((resolve) => {
  // 命名管道不落盘，existsSync 短路只对文件路径成立；管道直接试连
  if (ENDPOINT === SOCK && !fs.existsSync(SOCK)) return resolve(false);
  const probe = net.connect(ENDPOINT);
  const done = (v) => {
    probe.destroy();
    resolve(v);
  };
  probe.on("connect", () => done(true));
  probe.on("error", () => done(false));
  setTimeout(() => done(false), 1500);
});

if (busy) {
  console.log("  \x1b[33m!\x1b[0m 桥接已被占用 —— agent 正开着，它已经持有这条通道。\n");
  console.log(`这其实是\x1b[32m好消息\x1b[0m：说明 MCP server 正常起来了。
但同一时间只能有一个持有者，所以这个脚本没法再插一脚。

两个选择：
  \x1b[1mA. 直接在 agent 里验（推荐）\x1b[0m
     说「列一下我打开的标签页」，或者跑 /agent-in-chrome。
     能列出你真实的标签页 = 整条链路通了。

  \x1b[1mB. 想用这个脚本验\x1b[0m
     先完全退出 agent，再跑一次本脚本。
`);
  process.exit(2);
}

const srv = spawn(process.execPath, [path.join(ROOT, "mcp", "server.mjs")], {
  stdio: ["pipe", "pipe", "pipe"],
});
let srvErr = "";
srv.stderr.on("data", (d) => (srvErr += d));

const waiters = new Map();
let buf = "";
srv.stdout.setEncoding("utf8");
srv.stdout.on("data", (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const m = JSON.parse(line);
    const w = waiters.get(m.id);
    if (w) {
      waiters.delete(m.id);
      w(m);
    }
  }
});

let id = 0;
function rpc(method, params) {
  const rid = ++id;
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${method} 超时`)), 30000);
    waiters.set(rid, (m) => {
      clearTimeout(t);
      resolve(m);
    });
    srv.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: rid, method, params }) + "\n");
  });
}

const call = async (name, args = {}) => {
  const r = await rpc("tools/call", { name, arguments: args });
  const text = r.result?.content?.[0]?.text ?? "";
  if (r.result?.isError) throw new Error(text);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "verify", version: "0" } });
srv.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
ok("MCP server 已启动");

process.stdout.write(`  \x1b[90m…\x1b[0m 等待 Chrome 扩展接入（最多 ${Math.round(WAIT_MS / 1000)}s，可以现在去加载扩展）`);

const deadline = Date.now() + WAIT_MS;
let status = null;
while (Date.now() < deadline) {
  try {
    status = await call("browser_status");
    break;
  } catch {
    process.stdout.write(".");
    await sleep(2000);
  }
}
console.log("");

if (!status) {
  bad("扩展一直没连上");
  console.log(`
排查顺序：
  1. chrome://extensions 里「Stagefinch」是否已加载且已启用
  2. 加载完之后是否\x1b[33m完全退出并重开了 Chrome\x1b[0m（Chrome 只在启动时读 native host 配置）
  3. 点扩展图标看弹窗状态，点一下「重新连接」
  4. 看日志 ~/.agent-in-chrome/agent-in-chrome-host.log
  5. node scripts/install.mjs --check
`);
  if (srvErr.trim()) console.log("MCP server stderr:\n" + srvErr);
  srv.kill();
  process.exit(1);
}

ok(`扩展已接入（扩展版本 ${status.version}）`);
ok(`浏览器当前打开了 ${status.openTabCount} 个标签页`);

const { tabs } = await call("browser_tabs_list");
ok("成功读到你真实打开的标签页：");
for (const t of tabs.slice(0, 12)) {
  const mark = t.active ? "\x1b[36m●\x1b[0m" : " ";
  console.log(`    ${mark} [${t.tabId}] ${(t.title || "(无标题)").slice(0, 46)}  \x1b[90m${t.url.slice(0, 52)}\x1b[0m`);
}
if (tabs.length > 12) console.log(`    \x1b[90m… 还有 ${tabs.length - 12} 个\x1b[0m`);

console.log(`
\x1b[32m通过 —— agent 现在可以控制你已经打开的浏览器了。\x1b[0m

在 agent 里试试：
  「列一下我打开的标签页」
  「接管标题里有 xxx 的那个标签页，把页面正文读给我」
  /agent-in-chrome
`);

srv.kill();
process.exit(0);
