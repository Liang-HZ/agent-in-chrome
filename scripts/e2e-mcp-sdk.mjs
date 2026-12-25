#!/usr/bin/env node
// 官方 MCP SDK 互操作验证：用 @modelcontextprotocol/sdk 的 Client 真的连一次我们。
//
//   npm run e2e:mcp-sdk
//
// 为什么单独一个入口、不进 `npm test`：它要联网装一份 SDK。`npm test` 的承诺是
// 「不需要浏览器、不需要网络、随时能跑」，把一条会因为断网而红的用例塞进去，
// 等于把那条承诺换成「多数时候能跑」。而这条验证真正的价值是**发版前**跑一次：
// 它替我们回答「今天线上那些基于官方 SDK 的客户端（Claude Desktop / Cursor /
// Gemini CLI / Trae / opencode …）连上来会不会坏」，这个问题一天问一次就够了。
//
// SDK 装在临时目录里，**不进仓库依赖、不改 package.json**——这是本仓库的红线：
// 装出来的东西不该跟着发布物走。
//
// 参数：
//   --sdk=<版本>   默认 latest
//   --keep         跑完不删临时目录（要看装了什么版本时用）

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const SDK_SPEC = (argv.find((a) => a.startsWith("--sdk=")) || "--sdk=latest").slice(6);
const KEEP = argv.includes("--keep");

let passed = 0;
let failed = 0;
const check = (name, cond, extra = "") => {
  if (cond) {
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
    passed++;
  } else {
    console.log(`  \x1b[31m✗\x1b[0m ${name}${extra ? ` — ${extra}` : ""}`);
    failed++;
  }
};

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "agent-in-chrome-sdk-"));
const cleanup = () => {
  if (KEEP) return;
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch {}
};

console.log(`\n\x1b[1m官方 MCP SDK 互操作（@modelcontextprotocol/sdk@${SDK_SPEC}）\x1b[0m`);
console.log(`  \x1b[90m·\x1b[0m 临时目录 ${TMP}`);

// ---- 1. 在临时目录里装 SDK ----
fs.writeFileSync(path.join(TMP, "package.json"), JSON.stringify({ name: "aic-sdk-probe", private: true, type: "module" }, null, 2));
// Windows 的 npm 是 npm.cmd：批处理不能不带 shell 直接 spawn（Node 20.12+ 抛 EINVAL），
// 走 shell:true + 整条命令一个字符串（惯用法同 launcher-spawn.mjs）；参数全是字面量。
const inst = process.platform === "win32"
  ? spawnSync("npm install --no-audit --no-fund --loglevel=error @modelcontextprotocol/sdk@" + SDK_SPEC, {
      cwd: TMP,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      shell: true,
      windowsHide: true,
    })
  : spawnSync("npm", ["install", "--no-audit", "--no-fund", "--loglevel=error", `@modelcontextprotocol/sdk@${SDK_SPEC}`], {
      cwd: TMP,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
if (inst.status !== 0) {
  console.log(`  \x1b[31m✗\x1b[0m 装不上 SDK（多半是没网）：${(inst.stderr || "").trim().split("\n").slice(-3).join(" / ")}`);
  console.log("\n\x1b[31m这一条不允许「跳过」：装不上就是没验过。联网后重跑。\x1b[0m");
  cleanup();
  process.exit(1);
}
const sdkPkg = JSON.parse(fs.readFileSync(path.join(TMP, "node_modules", "@modelcontextprotocol", "sdk", "package.json"), "utf8"));
console.log(`  \x1b[90m·\x1b[0m 装到的是 ${sdkPkg.name}@${sdkPkg.version}`);

const req = (p) => pathToFileURL(path.join(TMP, "node_modules", "@modelcontextprotocol", "sdk", p)).href;
const { Client } = await import(req("dist/esm/client/index.js"));
const { StdioClientTransport } = await import(req("dist/esm/client/stdio.js"));
const types = await import(req("dist/esm/types.js"));
console.log(
  `  \x1b[90m·\x1b[0m SDK 的协议常量：LATEST=${types.LATEST_PROTOCOL_VERSION}，SUPPORTED=${(types.SUPPORTED_PROTOCOL_VERSIONS || []).join(",")}`
);

// ---- 2. 在 CLI/headless 隔离模式下连上去 ----
//
// 为什么必须是 CLI/headless：桌面模式要用**用户自己那个 Chrome**，跑测试不许碰它。
// CLI 模式自启一个独立 profile 的浏览器，跑完就收，和用户的浏览器零交集。
const RUN = path.join(TMP, "run");
fs.mkdirSync(RUN, { recursive: true });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.join(ROOT, "mcp", "server.mjs")],
  env: {
    ...process.env,
    AGENT_IN_CHROME_LAUNCH: "1",
    AGENT_IN_CHROME_HEADLESS: "1",
    AGENT_IN_CHROME_EXT_DIR: path.join(ROOT, "extension"),
    AGENT_IN_CHROME_PROFILE: path.join(RUN, "profile"),
    AGENT_IN_CHROME_SOCK: path.join(RUN, "t.sock"),
    AGENT_IN_CHROME_SESSION_ID: "e2e-mcp-sdk",
    AGENT_IN_CHROME_TRACE_DIR: path.join(RUN, "traces"),
    AGENT_IN_CHROME_SHOT_DIR: path.join(RUN, "shots"),
    AGENT_IN_CHROME_COOKIE_DIR: path.join(RUN, "cookies"),
  },
  stderr: "pipe",
});
const client = new Client({ name: "agent-in-chrome-sdk-e2e", version: "1.0.0" }, { capabilities: {} });

let ok = true;
try {
  await client.connect(transport);
} catch (e) {
  check("SDK 的 Client 能连上（initialize 握手）", false, String(e?.message || e));
  ok = false;
}

if (ok) {
  const si = client.getServerVersion();
  check("SDK 的 Client 连上了（initialize 握手走通）", true);
  check("serverInfo.name = agent-in-chrome", si?.name === "agent-in-chrome", JSON.stringify(si));
  check("serverInfo 带 version", !!si?.version, JSON.stringify(si));
  check("SDK 收下了 description / websiteUrl 这两个可选字段（没有因为多字段而拒绝）", !!si?.description && !!si?.websiteUrl, JSON.stringify(si));
  const caps = client.getServerCapabilities();
  check("capabilities.tools.listChanged", caps?.tools?.listChanged === true, JSON.stringify(caps));
  const ins = client.getInstructions() || "";
  check("instructions 到位", ins.length > 200 && /Never commandeer/.test(ins), `${ins.length} 字符`);

  const list = await client.listTools();
  check("tools/list 拿到工具", list.tools.length > 0, `${list.tools.length} 个`);
  check(
    "SDK 收下了 annotations（它的 Tool schema 认这个字段）",
    list.tools.every((t) => t.annotations && typeof t.annotations.readOnlyHint === "boolean"),
    JSON.stringify(list.tools.find((t) => !t.annotations)?.name)
  );
  const st = list.tools.find((t) => t.name === "browser_status");
  check("browser_status 标成只读", st?.annotations?.readOnlyHint === true, JSON.stringify(st?.annotations));
  const ca = list.tools.find((t) => t.name === "browser_close_all");
  check("browser_close_all 标成破坏性", ca?.annotations?.destructiveHint === true, JSON.stringify(ca?.annotations));

  const r = await client.callTool({ name: "browser_status", arguments: {} });
  check("browser_status 调用成功（isError:false）", r.isError === false, JSON.stringify(r).slice(0, 300));
  let parsed = null;
  try {
    parsed = JSON.parse(r.content[0].text);
  } catch {}
  check("返回的是真的连上了浏览器（connected:true）", parsed?.connected === true, String(r.content?.[0]?.text || "").slice(0, 240));
  check("扩展侧版本号回来了", !!parsed?.versions?.extension, JSON.stringify(parsed?.versions));

  // SDK 走的是 legacy：它这一版根本没有 server/discover。钉住「我们没有因为加了
  // modern 那条路，就把 legacy 客户端弄坏」——这是本次改动唯一真正的风险
  check(
    "这一版 SDK 确实是 legacy 时代（包里没有 2026-07-28、也没有 server/discover）",
    !(types.SUPPORTED_PROTOCOL_VERSIONS || []).includes("2026-07-28"),
    (types.SUPPORTED_PROTOCOL_VERSIONS || []).join(",")
  );

  try {
    await client.close();
  } catch {}
}

console.log(failed ? `\n\x1b[31m${passed} 通过, ${failed} 失败\x1b[0m` : `\n\x1b[32m${passed} 通过, ${failed} 失败\x1b[0m`);
cleanup();
process.exit(failed ? 1 : 0);
