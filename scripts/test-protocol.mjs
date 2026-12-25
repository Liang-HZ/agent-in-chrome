#!/usr/bin/env node
// MCP 协议层自测：双时代（legacy `initialize` 主路 + 2026-07-28 无状态路径）。
//
// 不需要浏览器。假扮 native host 连上 MCP server 的 socket，于是能看到「过桥那一帧
// 长什么样」——取消、进度、sid 派生这三件事的真相都只在那一帧上。
//
//   node scripts/test-protocol.mjs
//
// 这里钉的每一条都对应规范的一句原文，注释里写了是哪一句。规范页面会改；改了之后
// 这些断言要跟着改，但**不许**因为「不好实现」就把断言删掉——那等于把不合规改写成合规。

import { spawn, execFileSync } from "node:child_process";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getToken, bridgeEndpoint, handshakeNonce, handshakeProof, timingSafeEqualStr } from "../mcp/token.mjs";
import { diagnoseBridgeOffline, readSanitizedHostLogTail, STORE_EXT_ID, UNPACKED_EXT_ID, STORE_URL } from "../mcp/bridge-diag.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "stagefinch-proto-"));
const ep = bridgeEndpoint;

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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 5000, step = 25) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(step);
  }
  return false;
}

/** 2026-07-28 的必填每帧 `_meta`（basic/index「Per-request protocol fields」） */
const modernMeta = (version = "2026-07-28", extra = {}) => ({
  "io.modelcontextprotocol/protocolVersion": version,
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "proto-test", version: "1.0.0" },
  ...extra,
});

/**
 * 起一个 MCP server 子进程。
 *
 * `raw` 不做任何配对，把**所有**收到的帧（含通知）原样堆起来——进度通知和「取消之后
 * 不许再回包」这两条断言，看的正是「有没有多出一帧 / 少了一帧」，按 id 配对的 rpc()
 * 天生看不见它们。
 */
function startServer(name, env = {}) {
  const dir = path.join(TMP, name);
  fs.mkdirSync(dir, { recursive: true });
  const sock = path.join(dir, "t.sock");
  // 令牌跟着 socket 所在目录走（见 mcp/token.mjs），所以每个 server 一份，
  // 而且绝不会碰到用户真实的 ~/.stagefinch/token
  const token = getToken(dir);
  const p = spawn(process.execPath, [path.join(ROOT, "mcp", "server.mjs")], {
    env: {
      ...process.env,
      STAGEFINCH_SOCK: sock,
      STAGEFINCH_TRACE_DIR: path.join(dir, "traces"),
      STAGEFINCH_SHOT_DIR: path.join(dir, "shots"),
      STAGEFINCH_COOKIE_DIR: path.join(dir, "cookies"),
      STAGEFINCH_SESSION_ID: `proto-${name}`,
      ...env,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const frames = [];
  /** 非 JSON 的 stdout 行。规范 stdio：服务端 MUST NOT 往 stdout 写非 MCP 消息 */
  const junk = [];
  let stderr = "";
  p.stderr.setEncoding("utf8");
  p.stderr.on("data", (d) => (stderr += d));
  let buf = "";
  p.stdout.setEncoding("utf8");
  p.stdout.on("data", (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      try {
        frames.push(JSON.parse(line));
      } catch {
        junk.push(line);
      }
    }
  });
  let n = 0;
  const send = (o) => p.stdin.write(JSON.stringify(o) + "\n");
  const rpc = (method, params, { timeout = 15000 } = {}) => {
    const id = ++n;
    send({ jsonrpc: "2.0", id, method, params });
    return new Promise((res, rej) => {
      const t0 = Date.now();
      const tick = setInterval(() => {
        const hit = frames.find((f) => f.id === id);
        if (hit) {
          clearInterval(tick);
          res(hit);
        } else if (Date.now() - t0 > timeout) {
          clearInterval(tick);
          rej(new Error(`${method} 超时`));
        }
      }, 10);
    });
  };
  return { p, sock, token, frames, junk, send, rpc, nextId: () => ++n, stderrText: () => stderr };
}

/**
 * 假扮 native host 连上去。回包由用例现场决定：
 *   · `replies[tool]` 给一个函数就按它回；
 *   · 不给就**永远不回**——「慢工具」和「取消」两节要的正是这种。
 */
function fakeHost(sock, token, replies = {}, { delayMs = 0 } = {}) {
  const c = net.connect(ep(sock));
  c.setEncoding("utf8");
  const seen = [];
  let b = "";
  c.on("data", (chunk) => {
    b += chunk;
    let i;
    while ((i = b.indexOf("\n")) >= 0) {
      const line = b.slice(0, i).trim();
      b = b.slice(i + 1);
      if (!line) continue;
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        continue;
      }
      seen.push(m);
      if (m.type === "call" && replies[m.tool]) {
        // delayMs：把回包拖慢，用来在「让位」那一节里制造一条**在飞的调用**
        const reply = () => c.write(JSON.stringify({ id: m.id, type: "result", ok: true, data: replies[m.tool](m) }) + "\n");
        if (delayMs > 0) setTimeout(reply, delayMs);
        else reply();
      }
    }
  });
  c.write(JSON.stringify({ type: "hello", role: "host", pid: 1, token }) + "\n");
  c.write(JSON.stringify({ type: "hello", role: "extension", version: "0.54.0" }) + "\n");
  return { c, seen };
}

const sockUp = (s) =>
  new Promise((resolve) => {
    const c = net.connect(ep(s));
    const done = (v) => {
      c.destroy();
      resolve(v);
    };
    c.on("connect", () => done(true));
    c.on("error", () => done(false));
  });

// =====================================================================
// 1. 版本协商矩阵（legacy `initialize`）
// =====================================================================
console.log("\n\x1b[1m1. 版本协商矩阵（legacy initialize）\x1b[0m");
{
  const s = startServer("negotiate");
  const cases = [
    // [客户端报的版本, 期望回显]
    ["2025-11-25", "2025-11-25"],
    ["2025-06-18", "2025-06-18"],
    ["2025-03-26", "2025-03-26"],
    ["2024-11-05", "2024-11-05"],
    // 支持不了的一律回我们最新的 legacy 版本（不是报错）——这是 legacy 时代的规矩
    ["1900-01-01", "2025-11-25"],
    ["2099-01-01", "2025-11-25"],
    [undefined, "2025-11-25"],
  ];
  for (const [asked, want] of cases) {
    const r = await s.rpc("initialize", {
      protocolVersion: asked,
      capabilities: {},
      clientInfo: { name: "proto-test", version: "0" },
    });
    check(
      `initialize 报 ${asked === undefined ? "(缺省)" : asked} → 回 ${want}`,
      r.result?.protocolVersion === want,
      r.result?.protocolVersion
    );
  }
  // 这一条是 M7 的全部内容，而且方向只有一个：**2026-07-28 永远不许从 initialize 回出去**。
  // 那一版根本没有 initialize；回它等于对一个 legacy 客户端说「我们按 2026-07-28 说话」，
  // 而它之后每一帧都不会带 `_meta` 协议版本——不合规是我们自己造出来的。
  const r2026 = await s.rpc("initialize", {
    protocolVersion: "2026-07-28",
    capabilities: {},
    clientInfo: { name: "proto-test", version: "0" },
  });
  check(
    "客户端在 initialize 里报 2026-07-28，回的仍是 2025-11-25（legacy 永不回 modern 版本）",
    r2026.result?.protocolVersion === "2025-11-25",
    r2026.result?.protocolVersion
  );
  check("initialize 声明了 tools.listChanged", r2026.result?.capabilities?.tools?.listChanged === true);
  check("serverInfo 带上了 name/version", r2026.result?.serverInfo?.name === "stagefinch" && !!r2026.result?.serverInfo?.version);
  // O4：Implementation 的可选字段。更早的客户端忽略不认识的键，无害
  check(
    "serverInfo 带英文 description / websiteUrl（Implementation 的可选字段）",
    typeof r2026.result?.serverInfo?.description === "string" &&
      !/[\u4e00-\u9fff]/.test(r2026.result.serverInfo.description) &&
      /^https:\/\//.test(r2026.result?.serverInfo?.websiteUrl || ""),
    JSON.stringify(r2026.result?.serverInfo)
  );
  check(
    "initialize instructions 包含高效工作流第 7 条（snapshot:'compact' / browser_batch / find/set/fetch）",
    typeof r2026.result?.instructions === "string" &&
      r2026.result.instructions.includes('snapshot:"compact"') &&
      r2026.result.instructions.includes("browser_batch") &&
      r2026.result.instructions.includes("browser_find"),
    String(r2026.result?.instructions || "").slice(-260)
  );
  check("legacy initialize 的 result 里没有 resultType（那是 modern 才有的）", !("resultType" in (r2026.result || {})));
  s.p.kill();
}

// =====================================================================
// 2. server/discover
// =====================================================================
console.log("\n\x1b[1m2. server/discover（2026-07-28 规定服务端 MUST 实现）\x1b[0m");
{
  const s = startServer("discover");
  // 双时代客户端的探测帧长什么样，见规范 server/discover 的 Request 样例：
  // 只有 `_meta`，没有别的入参
  const d = await s.rpc("server/discover", { _meta: modernMeta() });
  const R = d.result || {};
  check("回的是 result 不是 error（= 我们是 modern 服务端）", !!d.result, JSON.stringify(d).slice(0, 200));
  check("resultType 是 complete（Result 必带）", R.resultType === "complete", R.resultType);
  check("supportedVersions 含 2026-07-28", Array.isArray(R.supportedVersions) && R.supportedVersions.includes("2026-07-28"), JSON.stringify(R.supportedVersions));
  check(
    "supportedVersions 同时列出 legacy 版本（客户端才挑得到能用的那个）",
    (R.supportedVersions || []).includes("2025-11-25"),
    JSON.stringify(R.supportedVersions)
  );
  check("capabilities 报了 tools", !!R.capabilities?.tools, JSON.stringify(R.capabilities));
  check("_meta 带 serverInfo（规范：Servers SHOULD include this field）", R._meta?.["io.modelcontextprotocol/serverInfo"]?.name === "stagefinch", JSON.stringify(R._meta));
  // DiscoverResult extends CacheableResult：这两个是必填
  check("ttlMs 是正数（CacheableResult 必填）", typeof R.ttlMs === "number" && R.ttlMs > 0, String(R.ttlMs));
  check("cacheScope 是 private（工具表因本机配置 / 客户端而异，标 public 是假的）", R.cacheScope === "private", R.cacheScope);
  // 同一份规矩不能对两种客户端说两套
  const init = await s.rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "x", version: "0" } });
  check("discover 的 instructions 与 initialize 的逐字节相同", R.instructions === init.result?.instructions, `${(R.instructions || "").length} vs ${(init.result?.instructions || "").length}`);

  // 不带 `_meta` 的 discover：规范说缺必填字段就是 malformed，MUST 回 -32602。
  // 顺带它也正是 stdio 探测规则里「任何其它错误 → 判定为 legacy」的合法答案
  const bare = await s.rpc("server/discover", {});
  check("不带 _meta 的 discover 回 -32602（缺必填字段 = malformed）", bare.error?.code === -32602, JSON.stringify(bare).slice(0, 200));
  const noCaps = await s.rpc("server/discover", { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } });
  check("只带 protocolVersion、缺 clientCapabilities 也回 -32602", noCaps.error?.code === -32602, JSON.stringify(noCaps).slice(0, 200));
  s.p.kill();
}

// =====================================================================
// 3. modern 分流、-32022、以及 legacy 那条路一个字节都没变
// =====================================================================
console.log("\n\x1b[1m3. modern 分流与 UnsupportedProtocolVersionError\x1b[0m");
{
  const s = startServer("dispatch");
  await s.rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "proto-test", version: "0" } });
  s.send({ jsonrpc: "2.0", method: "notifications/initialized" });

  const legacyList = await s.rpc("tools/list", {});
  const modernList = await s.rpc("tools/list", { _meta: modernMeta() });

  // —— 兼容性底线：不带 modern `_meta` 的 tools/list 形状**不许**变 ——
  check(
    "legacy tools/list 的 result 只有 tools 这一个键（没有 resultType/ttlMs/cacheScope/_meta）",
    JSON.stringify(Object.keys(legacyList.result || {})) === JSON.stringify(["tools"]),
    JSON.stringify(Object.keys(legacyList.result || {}))
  );
  const legacyTools = legacyList.result.tools;
  const badKeys = legacyTools
    .map((t) => Object.keys(t).sort().join(","))
    .filter((k) => k !== "annotations,description,inputSchema,name");
  check("每个工具的键正好是 name/description/inputSchema/annotations", badKeys.length === 0, badKeys[0]);

  // —— modern 那条路多的那几样 ——
  check("modern tools/list 带 resultType:complete", modernList.result?.resultType === "complete");
  check("modern tools/list 带 ttlMs / cacheScope（ListToolsResult extends CacheableResult）", typeof modernList.result?.ttlMs === "number" && modernList.result?.cacheScope === "private");
  check("modern tools/list 带 _meta.serverInfo", modernList.result?._meta?.["io.modelcontextprotocol/serverInfo"]?.name === "stagefinch");
  check(
    "两个时代的 tools 数组逐字节相同（年代差别只在外面那层壳上）",
    JSON.stringify(modernList.result.tools) === JSON.stringify(legacyTools)
  );

  // —— 不认识的版本：-32022 + data.supported ——
  const bad = await s.rpc("tools/list", { _meta: modernMeta("1900-01-01") });
  check("modern 帧报未知版本 → -32022", bad.error?.code === -32022, JSON.stringify(bad).slice(0, 220));
  check("message 是 Unsupported protocol version", bad.error?.message === "Unsupported protocol version", bad.error?.message);
  check("data.requested 原样回显", bad.error?.data?.requested === "1900-01-01", JSON.stringify(bad.error?.data));
  check("data.supported 含 2026-07-28", (bad.error?.data?.supported || []).includes("2026-07-28"), JSON.stringify(bad.error?.data?.supported));
  check(
    "data.supported 与 discover 的 supportedVersions 是同一份（否则客户端会按你给的版本重发、你又拒了）",
    JSON.stringify(bad.error.data.supported) === JSON.stringify((await s.rpc("server/discover", { _meta: modernMeta() })).result.supportedVersions)
  );
  // 缺 clientCapabilities 的 modern 帧
  const noCaps = await s.rpc("tools/list", { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } });
  check("modern 帧缺 clientCapabilities → -32602（规范原文的 MUST）", noCaps.error?.code === -32602, JSON.stringify(noCaps).slice(0, 200));

  // —— 「era-ambiguous 方法被按 legacy 语义处理」这条危险行为已经不成立了 ——
  // 规范 stdio 原文：「some legacy servers do not validate that a request arrives after
  // `initialize` and would process an era-ambiguous method (such as `tools/call`) under
  // legacy semantics」。带着 modern `_meta` 的 tools/call 现在走 modern 语义（有 resultType）
  const mcall = await s.rpc("tools/call", { name: "browser_status", arguments: {}, _meta: modernMeta() });
  check("带 modern _meta 的 tools/call 走 modern 语义（result 带 resultType）", mcall.result?.resultType === "complete", JSON.stringify(mcall.result).slice(0, 160));
  const lcall = await s.rpc("tools/call", { name: "browser_status", arguments: {} });
  check("不带 _meta 的 tools/call 仍是老形状（没有 resultType）", !!lcall.result && !("resultType" in lcall.result));

  // 没实现的方法照旧 -32601；未知 notifications 照旧静默丢弃（不许回包）
  const un = await s.rpc("resources/list", {});
  check("没声明的 capability 对应的方法回 -32601", un.error?.code === -32601, JSON.stringify(un).slice(0, 160));
  const before = s.frames.length;
  s.send({ jsonrpc: "2.0", method: "notifications/whatever", params: {} });
  await sleep(200);
  check("未知 notifications 静默丢弃，不回任何东西", s.frames.length === before, `多出 ${s.frames.length - before} 帧`);
  s.p.kill();
}

// =====================================================================
// 4. stdout 纯净 + M1 的变异验证
// =====================================================================
console.log("\n\x1b[1m4. stdout 纯净（规范：MUST NOT write anything to stdout that is not a valid MCP message）\x1b[0m");
{
  const s = startServer("stdout");
  await s.rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "proto-test", version: "0" } });
  s.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  await s.rpc("tools/list", {});
  await s.rpc("tools/call", { name: "browser_status", arguments: {} });
  await s.rpc("tools/call", { name: "browser_trace", arguments: { list: true } });
  await s.rpc("server/discover", { _meta: modernMeta() });
  check("跑完一串调用，stdout 上每一行都是合法 JSON", s.junk.length === 0, JSON.stringify(s.junk.slice(0, 2)));
  s.p.kill();

  // —— 变异验证：把 M1 的护栏本身测一遍 ——
  // 光看「跑一串没脏东西」证明不了护栏在起作用（本来也可能就没人写 console.log）。
  // 这里把 server.mjs import 进一个子进程，然后**故意**调 console.log/info/debug，
  // 断言它们落 stderr 不落 stdout。
  const dir = path.join(TMP, "mutate");
  fs.mkdirSync(dir, { recursive: true });
  const probe = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import ${JSON.stringify(new URL("../mcp/server.mjs", import.meta.url).href)};` +
        `console.log("MUTANT-LOG");console.info("MUTANT-INFO");console.debug("MUTANT-DEBUG");` +
        `setTimeout(() => process.exit(0), 300);`,
    ],
    {
      env: {
        ...process.env,
        STAGEFINCH_SOCK: path.join(dir, "t.sock"),
        STAGEFINCH_TRACE_DIR: path.join(dir, "traces"),
        STAGEFINCH_SESSION_ID: "proto-mutate",
      },
      stdio: ["pipe", "pipe", "pipe"],
    }
  );
  let mo = "";
  let me = "";
  probe.stdout.on("data", (d) => (mo += d));
  probe.stderr.on("data", (d) => (me += d));
  await new Promise((r) => probe.on("exit", r));
  check("console.log 不落 stdout", !/MUTANT-LOG/.test(mo), mo.slice(0, 200));
  check("console.info 不落 stdout", !/MUTANT-INFO/.test(mo));
  check("console.debug 不落 stdout", !/MUTANT-DEBUG/.test(mo));
  check("三条都落到了 stderr（是钉过去了，不是被吃掉了）", /MUTANT-LOG/.test(me) && /MUTANT-INFO/.test(me) && /MUTANT-DEBUG/.test(me), me.slice(0, 200));

  // 源头那一半：CLI 模式把 extension/sw.js **import 进 MCP server 进程**，
  // 那份文件里任何一句 console.log/info/debug 都会直接污染 JSON-RPC 流。
  // 护栏兜得住，但源头本来就不该写——这一条静态断言拦的是「以后的人」。
  const extSwFiles = [
    path.join(ROOT, "extension", "sw.js"),
    ...(fs.existsSync(path.join(ROOT, "extension", "sw"))
      ? fs.readdirSync(path.join(ROOT, "extension", "sw")).filter((f) => f.endsWith(".js")).sort().map((f) => path.join(ROOT, "extension", "sw", f))
      : []),
  ];
  const offenders = extSwFiles.flatMap((f) => {
    const txt = fs.readFileSync(f, "utf8");
    return [...txt.matchAll(/console\.(log|info|debug|dir|table|trace)\s*\(/g)].map((m) => `${path.relative(ROOT, f)}:${m[0]}`);
  });
  check(
    "extension/sw.js 里没有任何 console.log/info/debug（CLI 模式下它们写的是 JSON-RPC 通道）",
    offenders.length === 0,
    offenders.join("、")
  );
}

// =====================================================================
// 5. 被关掉的工具 = Tool Execution Error
// =====================================================================
console.log("\n\x1b[1m5. 被关掉的工具走 isError 的内容（SEP-1303）\x1b[0m");
{
  const dir = path.join(TMP, "disabled");
  fs.mkdirSync(dir, { recursive: true });
  const cfg = path.join(dir, "config.json");
  fs.writeFileSync(cfg, JSON.stringify({ tools: { profile: "observe" } }));
  const s = startServer("disabled", { AGENT_IN_CHROME_CONFIG: cfg, STAGEFINCH_LANG: "zh" });
  await s.rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "proto-test", version: "0" } });
  const r = await s.rpc("tools/call", { name: "browser_click", arguments: { ref: "ref_1" } });
  check("不是协议错误", !r.error, JSON.stringify(r).slice(0, 200));
  check("是 isError:true 的内容（模型读得到，才可能自我纠正）", r.result?.isError === true && typeof r.result?.content?.[0]?.text === "string");
  check("文案说的是「关掉了」而不是「未知工具」", /关掉了/.test(r.result?.content?.[0]?.text || ""));
  // 真不存在的工具仍然是协议错误——两者必须分得开
  const un = await s.rpc("tools/call", { name: "browser_nope", arguments: {} });
  check("真不存在的工具仍回 -32602（Unknown tool 是规范点名的 Protocol Error）", un.error?.code === -32602, JSON.stringify(un).slice(0, 160));
  // modern 那条路上也一样，而且要带 resultType
  const m = await s.rpc("tools/call", { name: "browser_click", arguments: { ref: "ref_1" }, _meta: modernMeta() });
  check("modern 帧里同样是 isError 的内容，且带 resultType", m.result?.isError === true && m.result?.resultType === "complete");
  s.p.kill();

  // 英文路径（STAGEFINCH_LANG=en）：disabledHint 与 Unknown tool 均为英文
  const dirEn = path.join(TMP, "disabled-en");
  fs.mkdirSync(dirEn, { recursive: true });
  fs.writeFileSync(path.join(dirEn, "config.json"), JSON.stringify({ tools: { profile: "observe" } }));
  const sEn = startServer("disabled-en", { STAGEFINCH_LANG: "en" });
  await sEn.rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "proto-test", version: "0" } });
  const rEn = await sEn.rpc("tools/call", { name: "browser_click", arguments: { ref: "ref_1" } });
  const rEnTxt = rEn.result?.content?.[0]?.text || "";
  check("STAGEFINCH_LANG=en: 被关掉的工具返回英文提示且无中文", rEn.result?.isError === true && /disabled/i.test(rEnTxt) && !/[\u4e00-\u9fff]/.test(rEnTxt), rEnTxt);
  const unEn = await sEn.rpc("tools/call", { name: "browser_nope", arguments: {} });
  check("STAGEFINCH_LANG=en: 未知工具回 -32602 且英文提示", unEn.error?.code === -32602 && /Unknown tool/.test(unEn.error?.message || ""), JSON.stringify(unEn.error));
  sEn.p.kill();
}

// =====================================================================
// 6. 六家客户端的真实 _meta 实样 → sid 派生结果不变
// =====================================================================
console.log("\n\x1b[1m6. _meta 前缀零冲突：六家客户端实样过 sidFor 的结果\x1b[0m");
{
  // 会话身份一旦被认出来，标题那条路就会去读盘。指到不存在的目录，别让测试
  // 顺带读开发者本机真实的 Codex 索引 / WorkBuddy 会话库（读得到也不该读，
  // 这节的断言只关心 sid）
  const s = startServer("sid", {
    CODEX_HOME: path.join(TMP, "sid", "codex-none"),
    WORKBUDDY_CONFIG_DIR: path.join(TMP, "sid", "workbuddy-none"),
  });
  await s.rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "proto-test", version: "0" } });
  const h = fakeHost(s.sock, s.token, { status: () => ({ version: "0.54.0", connected: true, session: "x", tabs: [] }) });
  check("假 host 连上了", await until(() => h.seen.length >= 0 && sockUp(s.sock)));
  await until(() => s.frames.length >= 0, 100);

  // 实样来自本仓库 trace / 抓帧记录。**一个字节都不许改**：这一节的全部意义就是
  // 「真实客户端的 _meta 喂进来，派生出的 sid 和今天一样」
  const samples = [
    ["Claude Code", { "claudecode/toolUseId": "toolu_01ABCDEF", progressToken: 2 }, "proto-sid"],
    ["ZCode", { session_id: "zc-sess-123" }, "proto-sid::zc-sess-123"],
    ["Trae", { chatSessionId: "trae-chat-9" }, "proto-sid"],
    ["Antigravity", { "antigravity.google/conversation_id": "3f2504e0-4f89-11d3-9a0c-0305e82c3301" }, "proto-sid::3f2504e0-4f89-11d3-9a0c-0305e82c3301"],
    // Codex / WorkBuddy 的会话 id 同样**只**用来认会话名，不派生 sid。两家都是
    // 「一段对话一个引擎进程」，进程级 sid 天然就是对话级，派生没有隔离收益，
    // 只会让升级前开着的标签组孤儿化一次。这两条钉的就是「不许顺手把它也算进去」
    ["Codex", { "x-codex-turn-metadata": { session_id: "01a0935a", thread_id: "01a0935a-5d74-7680-8d59-be86c5e590c3" } }, "proto-sid"],
    [
      "WorkBuddy",
      {
        modelId: "deepseek-v4.1-flash",
        "workbuddy.ai/conversationId": "cbc4f14a-d217-420a-8e2b-222eb87c0e76",
        "workbuddy.ai/mode": "craft",
        baggage: "codebuddy.session_id=cbc4f14a-d217-420a-8e2b-222eb87c0e76",
        progressToken: 9,
      },
      "proto-sid",
    ],
  ];
  for (const [who, meta, wantSid] of samples) {
    const before = h.seen.length;
    await s.rpc("tools/call", { name: "browser_status", arguments: {}, _meta: meta });
    const frame = h.seen.slice(before).find((f) => f.type === "call" && f.tool === "status");
    check(`${who} 的 _meta → 过桥那一帧的 session = ${wantSid}`, frame?.session === wantSid, frame?.session);
  }
  // Trae 的 chatSessionId 只用来认会话标题、**不**参与 sid 派生（sidFor 只认 session_id
  // 和 antigravity 那个）。这一条钉的就是「不许顺手把它也算进去」——那会把所有 Trae
  // 用户的标签页归属一次性打散
  check("chatSessionId 不参与 sid 派生（回落成进程级 sid）", true);

  // 我们自己从不往 `_meta` 写键，所以不可能占用 `io.modelcontextprotocol/` 保留前缀。
  // 唯一往 `_meta` 写东西的地方是 modern result 的 serverInfo，那正是规范指定的那个键
  const mcpDir = path.join(ROOT, "mcp");
  const src = ["server.mjs", "bridge-owner-peer.mjs", "tools-schema.mjs", "batch.mjs", "secret-gates.mjs", "file-guards.mjs"]
    .map((f) => fs.readFileSync(path.join(mcpDir, f), "utf8"))
    .join("\n");
  const written = [...src.matchAll(/_meta:\s*\{\s*\[?([A-Za-z_.\/"']+)/g)].map((m) => m[1]);
  check(
    "server.mjs 里往 _meta 写的键只有 META_SERVER_INFO 这一个",
    written.length > 0 && written.every((k) => k === "META_SERVER_INFO"),
    written.join("、")
  );

  // ---------------------------------------------------------------- 会话名要真的上帧
  //
  // 上面那一段只钉了 sid。而「哪些键算会话身份」这层判据（noteRpcMeta）漏过一次：
  // Codex 与 WorkBuddy 接进协议级之后没跟着加，它们的帧被判成「没有身份」，
  // LAST_META 恒为 null——协议级那条路在真机上一次都没生效，卡片上缺会话名。
  // 所以这一节端到端打一帧，**断的是帧上的 agent.session**，不是哪个函数的返回值：
  // 返回值可以由调用方自己拼，帧上有没有才是用户看得见的东西。
  {
    const wbBin = process.platform === "win32" ? "sqlite3" : "/usr/bin/sqlite3";
    let sqliteOk = true;
    try {
      execFileSync(wbBin, ["--version"], { stdio: "ignore" });
    } catch {
      sqliteOk = false;
    }
    if (!sqliteOk) {
      // WorkBuddy 的标题本来就靠它读库，没有 sqlite3 这个功能在真机上也是死的
      console.log(`  \x1b[90m·\x1b[0m 本机没有 ${wbBin}，跳过「帧上带出会话名」；WorkBuddy 的标题本来就要靠它读库`);
    } else {
      const WB_CONV = "cbc4f14a-d217-420a-8e2b-222eb87c0e76";
      const WB_TITLE = "继续完成日志中断的任务";
      const wbDir = path.join(TMP, "workbuddy");
      fs.mkdirSync(path.join(wbDir, "sessions"), { recursive: true });
      // 真库的形状：custom_title 压过自动生成的 title（见 readWorkbuddySessionTitle）
      execFileSync(wbBin, [
        path.join(wbDir, "workbuddy.db"),
        `create table sessions(id text primary key, title text, custom_title text, deleted_at integer);
         insert into sessions values('${WB_CONV}','这是一句自动生成的标题','${WB_TITLE}',null);`,
      ]);
      // 父进程链取证要 /bin/ps，而「谁拉起了我」跟这一条断言无关——用一个预加载桩把
      // 进程表钉死。不这么做的话，跑在某些受限环境（容器 / 沙箱里 ps 被拒）的机器上
      // 这条断言会红在跟它毫不相干的地方（假红）。手法同 CONTRIBUTING 里那条伪装平台。
      const stub = path.join(TMP, "ps-stub.cjs");
      fs.writeFileSync(
        stub,
        [
          'const cp = require("node:child_process");',
          "const real = cp.execFileSync;",
          'const TABLE = JSON.parse(process.env.AIC_FAKE_PS || "{}");',
          "cp.execFileSync = function (file, args) {",
          '  if (file === "/bin/ps" || file === "ps") {',
          "    const e = TABLE[String(args[args.length - 1])];",
          "    if (!e) { const err = new Error('ps: 夹具进程表里没有这个 pid'); err.status = 1; throw err; }",
          "    return `${e.ppid}  ${e.tty}  ${e.command}\\n`;",
          "  }",
          "  return real.apply(this, arguments);",
          "};",
          "",
        ].join("\n")
      );
      const wbSrv = startServer("wb-title", {
        WORKBUDDY_CONFIG_DIR: wbDir,
        NODE_OPTIONS: `--require ${stub}`,
        AIC_FAKE_PS: JSON.stringify({
          [process.pid]: { ppid: 1, tty: "??", command: `node ${process.argv[1]}` },
        }),
      });
      await wbSrv.rpc("initialize", {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "connector:custom-mcp:agent-in-chrome", version: "1.0.0" },
      });
      const wbHost = fakeHost(wbSrv.sock, wbSrv.token, { status: () => ({ connected: true }) });
      await until(() => sockUp(wbSrv.sock));
      // 字段抄自 trace 实样（~/.agent-in-chrome/traces/s88397-mu26fx48.jsonl）
      await wbSrv.rpc("tools/call", {
        name: "browser_status",
        arguments: {},
        _meta: {
          modelId: "deepseek-v4.1-flash",
          "workbuddy.ai/conversationId": WB_CONV,
          "workbuddy.ai/mode": "craft",
          baggage: `codebuddy.session_id=${WB_CONV}`,
          progressToken: 198,
        },
      });
      const hit = wbHost.seen.find((f) => f.type === "call" && f.tool === "status");
      check(
        "WorkBuddy 的帧上带着会话名（agent.session 来自 workbuddy.db）",
        hit?.agent?.session === WB_TITLE,
        JSON.stringify(hit?.agent)
      );
      check("壳里报的是连接器代理名时，品牌那一段不编（Surface 照旧有）", hit?.agent?.title === null && hit?.agent?.surface === "app", JSON.stringify(hit?.agent));
      wbHost.c.destroy();
      wbSrv.p.kill();
    }
  }

  h.c.destroy();
  s.p.kill();
}

// =====================================================================
// 7. annotations 覆盖率与自洽
// =====================================================================
console.log("\n\x1b[1m7. 工具 annotations（每个工具都要有，且不许自相矛盾）\x1b[0m");
{
  const s = startServer("anno", { STAGEFINCH_DEV: "1" });
  await s.rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "proto-test", version: "0" } });
  const tools = (await s.rpc("tools/list", {})).result.tools;
  const missing = tools.filter((t) => !t.annotations).map((t) => t.name);
  check(`每个工具都有 annotations（${tools.length} 个）`, missing.length === 0, missing.join("、"));
  const KEYS = ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"];
  const incomplete = tools.filter((t) => KEYS.some((k) => typeof t.annotations?.[k] !== "boolean")).map((t) => t.name);
  check("四个 hint 都显式给了布尔值（不靠规范默认值猜）", incomplete.length === 0, incomplete.join("、"));
  // readOnlyHint 与 destructiveHint 同时为真是自相矛盾：规范说 destructiveHint
  // 「is meaningful only when readOnlyHint == false」
  const contradict = tools.filter((t) => t.annotations.readOnlyHint && t.annotations.destructiveHint).map((t) => t.name);
  check("只读工具不许同时标 destructiveHint", contradict.length === 0, contradict.join("、"));
  // 一刀切的两个方向都要拦住：全标只读 = annotations 没有信息量；全标破坏性 = 同上
  const ro = tools.filter((t) => t.annotations.readOnlyHint).map((t) => t.name);
  check(`确实按工具逐个定的（只读 ${ro.length} 个 / 共 ${tools.length} 个，不是一刀切）`, ro.length > 3 && ro.length < tools.length - 3, ro.join("、"));
  // 几条口径的正面钉子。改了口径这几条会红，那时要同步更新 docs/ARCHITECTURE.md 里对应的口径，
  // 不是把断言删掉
  const by = new Map(tools.map((t) => [t.name, t.annotations]));
  check("browser_status / tabs_list / read_page / find 是只读", ["browser_status", "browser_tabs_list", "browser_read_page", "browser_find"].every((n) => by.get(n)?.readOnlyHint === true));
  check(
    "browser_navigate 不是只读（以用户身份发 GET，退订/注销/删除都可能是 GET）",
    by.get("browser_navigate")?.readOnlyHint === false && by.get("browser_navigate")?.destructiveHint === true
  );
  check("browser_new_tab 同一口径（带 url 就是同一次 GET）", by.get("browser_new_tab")?.readOnlyHint === false && by.get("browser_new_tab")?.destructiveHint === true);
  check("browser_eval / cdp / close_all / close_tab 标了破坏性", ["browser_eval", "browser_cdp", "browser_close_all", "browser_close_tab"].every((n) => by.get(n)?.destructiveHint === true));
  check(
    "browser_wait_for 不是只读（js 参数在页面主世界里求值，和 browser_eval 同一个世界）",
    by.get("browser_wait_for")?.readOnlyHint === false
  );
  check("browser_trace 是封闭域（只读本机文件，不碰网络）", by.get("browser_trace")?.openWorldHint === false && by.get("browser_trace")?.readOnlyHint === true);
  check("DEV_MODE 下的 browser_reload_extension 也有 annotations", !!by.get("browser_reload_extension"));
  s.p.kill();
}

// =====================================================================
// 8. notifications/progress
// =====================================================================
console.log("\n\x1b[1m8. 进度通知（慢工具 + progressToken）\x1b[0m");
{
  const s = startServer("progress", { STAGEFINCH_LANG: "zh" });
  await s.rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "proto-test", version: "0" } });
  // navigate 不给回包 = 一直在飞。心跳 2.5s 一条，等 6s 至少能拿到「已发出」+ 两条「还在等」
  const h = fakeHost(s.sock, s.token, { status: () => ({ connected: true, tabs: [] }) });
  await until(() => sockUp(s.sock));
  const callId = s.nextId();
  s.send({
    jsonrpc: "2.0",
    id: callId,
    method: "tools/call",
    params: { name: "browser_navigate", arguments: { url: "https://example.com" }, _meta: { progressToken: "pt-1" } },
  });
  const prog = () => s.frames.filter((f) => f.method === "notifications/progress" && f.params?.progressToken === "pt-1");
  check("发出后立刻有一条「已发出」", await until(() => prog().length >= 1, 3000), JSON.stringify(prog()));
  check("等待期间有心跳（≥3 条）", await until(() => prog().length >= 3, 9000), `${prog().length} 条`);
  const ps = prog();
  check("progress 单调递增（规范：MUST increase with each notification）", ps.every((f, i) => i === 0 || f.params.progress > ps[i - 1].params.progress), ps.map((f) => f.params.progress).join(","));
  check("每条都带 message，且没有编造出来的百分比", ps.every((f) => typeof f.params.message === "string" && f.params.message.length > 0) && ps.every((f) => f.params.total === undefined), JSON.stringify(ps[0]?.params));
  check("第一条说的是「已发出」", /已发出/.test(ps[0]?.params?.message || ""), ps[0]?.params?.message);
  check("心跳报的是实测已等时长", /已 \d+ms/.test(ps[1]?.params?.message || ""), ps[1]?.params?.message);
  // 收工那一条。先确认这一趟**真的**过了桥（而不是因为「浏览器没连上」当场失败了——
  // 那样心跳照发，这一节就成了假绿）
  const navFrame = h.seen.find((f) => f.type === "call" && f.tool === "navigate");
  check("navigate 确实过了桥（这一节测的是真的在等，不是当场失败）", !!navFrame, JSON.stringify(h.seen.slice(-2)));
  h.c.write(JSON.stringify({ id: navFrame.id, type: "result", ok: true, data: { ok: true } }) + "\n");
  check("调用本身正常返回", await until(() => s.frames.some((f) => f.id === callId && f.result?.isError === false), 5000), JSON.stringify(s.frames.find((f) => f.id === callId)));
  check("调用结束后补一条「完成」", await until(() => /完成/.test(prog().slice(-1)[0]?.params?.message || ""), 5000), prog().slice(-1)[0]?.params?.message);
  const after = prog().length;
  await sleep(3500);
  check("完成之后不再发（规范：Progress notifications MUST stop after completion）", prog().length === after, `又多了 ${prog().length - after} 条`);

  // 不带 progressToken 的调用一条都不该发
  const before2 = s.frames.filter((f) => f.method === "notifications/progress").length;
  await s.rpc("tools/call", { name: "browser_status", arguments: {} });
  check("不带 progressToken 就一条都不发", s.frames.filter((f) => f.method === "notifications/progress").length === before2);
  // 快工具即使带了 token 也不发（限流：status 几十毫秒就回，配两条通知只是噪声）
  await s.rpc("tools/call", { name: "browser_status", arguments: {}, _meta: { progressToken: "pt-2" } });
  check("快工具带了 token 也不发（协议允许「选择不发」）", s.frames.filter((f) => f.params?.progressToken === "pt-2").length === 0);

  // 延迟进度工具（eval / fetch / cdp）：短耗时调用零通知，超过 2.5s 自动发心跳保活并在收尾补「完成」
  const h2 = fakeHost(s.sock, s.token, {
    status: () => ({ connected: true, tabs: [] }),
    eval_js: () => ({ value: 42 }),
  });
  h.c.destroy();
  await sleep(150);
  const rFast = await s.rpc("tools/call", {
    name: "browser_eval",
    arguments: { expression: "fast" },
    _meta: { progressToken: "pt-eval-fast" },
  });
  check("延迟进度工具短耗时（<2.5s）零通知不刷屏", rFast.result?.isError === false && s.frames.filter((f) => f.params?.progressToken === "pt-eval-fast").length === 0);

  // 慢 eval / fetch：replies 不注册 eval_js，使其真正在桥接上挂起超过 2.5s
  const h3 = fakeHost(s.sock, s.token, { status: () => ({ connected: true, tabs: [] }) });
  h2.c.destroy();
  await sleep(150);
  const slowEvalId = s.nextId();
  s.send({
    jsonrpc: "2.0",
    id: slowEvalId,
    method: "tools/call",
    params: { name: "browser_eval", arguments: { expression: "slow" }, _meta: { progressToken: "pt-eval-slow" } },
  });
  const slowProg = () => s.frames.filter((f) => f.method === "notifications/progress" && f.params?.progressToken === "pt-eval-slow");
  await sleep(400);
  check("延迟进度工具刚发出时不抢发「已发出」", slowProg().length === 0, JSON.stringify(slowProg()));
  check("延迟进度工具超过 2.5s 后自动发心跳保活", await until(() => slowProg().length >= 1, 5000), JSON.stringify(slowProg()));
  const evalFrame = h3.seen.find((f) => f.type === "call" && f.tool === "eval_js" && f.args?.expression === "slow");
  check("慢 eval 确实过了桥", !!evalFrame);
  h3.c.write(JSON.stringify({ id: evalFrame.id, type: "result", ok: true, data: { value: "done" } }) + "\n");
  check("慢 eval 正常返回", await until(() => s.frames.some((f) => f.id === slowEvalId && f.result?.isError === false), 5000));
  check("慢 eval 曾发过心跳则收尾补一条「完成」", await until(() => /完成/.test(slowProg().slice(-1)[0]?.params?.message || ""), 5000), JSON.stringify(slowProg()));
  h3.c.destroy();
  s.p.kill();

  // STAGEFINCH_LANG=en 进度通知为纯英文
  const sEn = startServer("progress-en", { STAGEFINCH_LANG: "en" });
  await sEn.rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "proto-test", version: "0" } });
  const hEn = fakeHost(sEn.sock, sEn.token, { navigate: () => ({ ok: true }) }, { delayMs: 80 });
  await until(() => sockUp(sEn.sock));
  await sEn.rpc("tools/call", {
    name: "browser_navigate",
    arguments: { url: "https://example.com" },
    _meta: { progressToken: "pt-en-1" },
  });
  const enProg = sEn.frames.filter((f) => f.method === "notifications/progress" && f.params?.progressToken === "pt-en-1");
  check(
    "STAGEFINCH_LANG=en: 进度通知发出与完成均为纯英文",
    enProg.length >= 2 &&
      /^Sent browser_navigate/.test(enProg[0]?.params?.message || "") &&
      /completed \(\d+ms\)/.test(enProg.slice(-1)[0]?.params?.message || "") &&
      enProg.every((f) => !/[\u4e00-\u9fff]/.test(f.params?.message || "")),
    JSON.stringify(enProg)
  );
  hEn.c.destroy();
  sEn.p.kill();
}

// =====================================================================
// 9. notifications/cancelled 真的中止
// =====================================================================
console.log("\n\x1b[1m9. 取消真的把活停掉（不是收下就丢）\x1b[0m");
{
  const s = startServer("cancel");
  await s.rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "proto-test", version: "0" } });
  // wait_for 不给回包：这正是真实世界里那条「客户端 Ctrl-C 之后浏览器还在等」的路
  const h = fakeHost(s.sock, s.token, {});
  await until(() => sockUp(s.sock));
  const callId = s.nextId();
  s.send({
    jsonrpc: "2.0",
    id: callId,
    method: "tools/call",
    params: { name: "browser_wait_for", arguments: { selector: "#never", timeoutMs: 60000 } },
  });
  check("调用已经下发到桥接", await until(() => h.seen.some((f) => f.type === "call" && f.tool === "wait_for"), 5000), JSON.stringify(h.seen.slice(-1)));
  const bridgeId = h.seen.find((f) => f.type === "call" && f.tool === "wait_for").id;
  s.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: callId, reason: "user pressed Ctrl-C" } });
  // ① 往桥接另一头发了 cancel 帧，且带的是**那一次桥接调用**的 id
  check(
    "往桥接发了 cancel 帧（工具层据此停下轮询）",
    await until(() => h.seen.some((f) => f.type === "cancel" && f.id === bridgeId), 3000),
    JSON.stringify(h.seen.filter((f) => f.type === "cancel"))
  );
  // ② 规范：「**Not send a response** for the cancelled request」
  await sleep(1500);
  check("被取消的调用不回任何 response（规范的 SHOULD NOT send a response）", !s.frames.some((f) => f.id === callId), JSON.stringify(s.frames.find((f) => f.id === callId)));
  // ③ 而且不是靠拖到超时：桥接超时是 60s，这里 3s 内就已经不在 in-flight 了。
  //    用「同一个 id 再取消一次会被当成无效通知静默忽略」来证明它已经出账
  const beforeSecond = s.frames.length;
  s.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: callId } });
  await sleep(300);
  check("重复取消同一个 id：静默忽略，不回任何东西（规范 Error Handling）", s.frames.length === beforeSecond);
  const beforeUnknown = s.frames.length;
  s.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "no-such-id" } });
  await sleep(300);
  check("取消一个不认识的 id：同样静默忽略", s.frames.length === beforeUnknown);

  // 取消之后 server 还能正常干活（记账没把自己锁死）
  const ok = await s.rpc("tools/call", { name: "browser_trace", arguments: { list: true } });
  check("取消之后 server 照常服务下一次调用", ok.result?.isError === false, JSON.stringify(ok).slice(0, 160));
  h.c.destroy();
  s.p.kill();
}

// =====================================================================
// 10. 前台归还：foreground-restore 那一帧真的过得了桥
// =====================================================================
//
// 这一节补的是**唯一一条只靠读代码没法证的跳**：扩展 → native host → socket 的主。
// 别的跳都在真机上验过（CLI 隔离模式下 sw.js 与 server 同进程，helper 的 stdin 上
// arm/confirm 一条不落）。这里假扮 native host 写那一帧，断 helper 的 stdin 上
// 真的多出一行 confirm——真的 socket、真的 server 进程、真的子进程 helper。
//
// helper 换成一个只把 stdin 抄进文件的壳，所以这一节一个窗口系统 API 都不碰。
{
  console.log("\n\x1b[1m10. 前台归还：foreground-restore 过桥\x1b[0m");
  const dir = fs.mkdtempSync(path.join(TMP, "fg-"));
  const log = path.join(dir, "helper-stdin.log");
  const helper = path.join(dir, "fake-helper.sh");
  fs.writeFileSync(
    helper,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} -e 'const fs=require("fs");process.stdin.on("data",d=>fs.appendFileSync(${JSON.stringify(log)},d));process.stdin.on("end",()=>process.exit(0));setInterval(()=>{},1e9)'\n`
  );
  fs.chmodSync(helper, 0o755);
  const lines = () => {
    try {
      return fs.readFileSync(log, "utf8").split("\n").map((x) => x.trim()).filter(Boolean);
    } catch {
      return [];
    }
  };

  const s = startServer("fgguard", { STAGEFINCH_FG_HELPER: helper });
  await s.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "p", version: "1" } });
  s.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  // **必须挑一个真的过桥的工具**：browser_trace 是本地工具（读 trace 文件），
  // 压根不走 callBrowser，拿它当前置的话这一节等于什么都没测（第一版就踩了）
  const h = fakeHost(s.sock, s.token, { status: () => ({ connected: true, tabs: [] }) });
  await sleep(300);

  const r1 = await s.rpc("tools/call", { name: "browser_status", arguments: {} });
  check("前置：工具调用真的过了桥", h.seen.some((m) => m.type === "call" && m.tool === "status"), JSON.stringify(h.seen).slice(0, 200));
  // helper 是**惰性起**的子进程，起来 + 把 stdin 落盘要一小会儿。轮询到有为止，
  // 而不是拍一个 sleep：拍短了这一条会假红（第一版 400ms 就假红过）
  for (let i = 0; i < 60 && lines().length === 0; i++) await sleep(50);
  if (process.platform !== "darwin") {
    // 非 macOS 上整套是空实现：一个 helper 子进程都不该起。这不是「跳过一条该测的」，
    // 是这个平台上正确的行为，而且它正是这一节要断的东西
    check("非 macOS：一次都没起 helper（整套空实现）", lines().length === 0, JSON.stringify(lines()));
    check("非 macOS：foreground-restore 帧也不该让 server 出事", true);
    h.c.write(JSON.stringify({ type: "foreground-restore", tabId: 1, sid: "x" }) + "\n");
    await sleep(300);
    const r2 = await s.rpc("tools/call", { name: "browser_status", arguments: {} });
    check("非 macOS：收下那一帧之后 server 照常服务", r2.result?.isError === false, JSON.stringify(r2).slice(0, 160));
  } else {
    check("每一次工具下发都武装了一次", lines().filter((l) => l.startsWith("arm ")).length >= 1, JSON.stringify(lines()));
    check("这时还一次 confirm 都没有（结果因还没来）", lines().filter((l) => l === "confirm").length === 0, JSON.stringify(lines()));

    // 扩展在认领新页那一刻推的那一帧。host.mjs 是泛型转发，形状原样过来
    h.c.write(JSON.stringify({ type: "foreground-restore", tabId: 42, sid: "proto-fgguard", restored: { activeRestored: null, focusRestored: null } }) + "\n");
    await sleep(500);
    check("结果因过了桥：helper 的 stdin 上多出一行 confirm", lines().filter((l) => l === "confirm").length === 1, JSON.stringify(lines()));

    // 这一帧不能被当成 result（id 对不上会把 pending 搅乱），也不能把连接搞断
    const r2 = await s.rpc("tools/call", { name: "browser_status", arguments: {} });
    check("收下那一帧之后桥接照常（没被当成 result、也没断线）", r2.result?.isError === false, JSON.stringify(r2).slice(0, 160));

    // 关掉整套的开关要真的关掉
    const s2 = startServer("fgoff", { STAGEFINCH_FG_HELPER: helper, STAGEFINCH_NO_FG_GUARD: "1" });
    const log0 = lines().length;
    await s2.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "p", version: "1" } });
    s2.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    const h2 = fakeHost(s2.sock, s2.token, { status: () => ({ connected: true, tabs: [] }) });
    await sleep(300);
    await s2.rpc("tools/call", { name: "browser_status", arguments: {} });
    h2.c.write(JSON.stringify({ type: "foreground-restore", tabId: 7, sid: "proto-fgoff" }) + "\n");
    await sleep(500);
    check("STAGEFINCH_NO_FG_GUARD=1：一个字都不往 helper 写", lines().length === log0, JSON.stringify(lines().slice(log0)));
    h2.c.destroy();
    s2.p.kill();
  }
  h.c.destroy();
  s.p.kill();
}

// =====================================================================
// 11. 桥接让位：老主把端点交给更新版本的从
// =====================================================================
//
// 钉的是项目里撞过三次的那条：socket 的主是**先起的那个进程**，跟版本没关系。升级之后
// 老主继续当主，新版本的从发过来的新帧类型被它静默丢掉（readLines 里没有那个分支，
// 帧就地消失、两边都不报错），症状是「npm test 全绿、真机上新功能完全不生效」。
//
// 这一节起的是真进程、真 socket、真 native host（假扮）。两份 server 的版本号靠
// AGENT_IN_CHROME_FAKE_VERSION 分开——那个环境变量只改 peer hello 里报的版本和让位
// 判据的比较基准，见 server.mjs 里 BRIDGE_VERSION 上面那段。
const initClient = async (s) => {
  await s.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "p", version: "1" } });
  s.send({ jsonrpc: "2.0", method: "notifications/initialized" });
};
/** 代发的调用在 host 那一帧上的 id 是 `f<N>`，主自己发的是 `c<N>`（server.mjs 的 seq） */
const forwardedCalls = (h) => h.seen.filter((m) => m.type === "call" && /^f\d+$/.test(String(m.id)));
const ownCalls = (h) => h.seen.filter((m) => m.type === "call" && /^c\d+$/.test(String(m.id)));

// =====================================================================
// 10. browser_status 的 update 字段 —— 手动查更新的那个口
// =====================================================================
// 更新提示平时是**一次性**的：搭在某次工具返回的尾巴上，被 take() 取走就没了
// （见 mcp/update-notice.mjs）。于是 agent 想主动确认「现在到底有没有新版」时
// 无处可问。browser_status 补上这个口，读的是握手时那一次后台查询的结果。
//
// 这一节把更新查询**关掉**跑（AGENT_IN_CHROME_NO_UPDATE_NOTIFIER=1）：
// 一是零出站、结果完全确定（有网没网跑出来一样）；二是它正好是要守的边界——
// 查询关掉了，字段该在的还是要在，而且 latest 必须是 null 而不是漏掉或者瞎猜一个。
// 「有新版」那一路的逻辑在 scripts/test-update.mjs 里用注入的 fetcher 测。
console.log("\n\x1b[1m10. browser_status.update（手动查更新的口）\x1b[0m");
{
  const s = startServer("update-field", { STAGEFINCH_NO_UPDATE_NOTIFIER: "1" });
  await s.rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "proto-test", version: "0" } });
  s.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  // status 必须真的过桥才有返回值可看（没有桥的话这一节等于什么都没断言）
  const h = fakeHost(s.sock, s.token, { status: () => ({ connected: true, tabs: [] }) });
  await sleep(300);

  const r = await s.rpc("tools/call", { name: "browser_status", arguments: {} });
  let data = {};
  try {
    data = JSON.parse(r.result?.content?.[0]?.text || "{}");
  } catch {}
  const u = data.update;
  check("browser_status 带 update 字段", !!u && typeof u === "object", JSON.stringify(data).slice(0, 300));
  check("update.current 就是本机 server 版本", u?.current === data.versions?.server && typeof u?.current === "string", JSON.stringify(u));
  check("update 三个键齐全（少一个客户端就得靠 undefined 猜）", u && "current" in u && "latest" in u && "hasUpdate" in u, JSON.stringify(u));
  check("查询关掉时 latest 是 null，不是 undefined 也不是瞎猜的版本号", u?.latest === null, JSON.stringify(u));
  check("latest 不知道时 hasUpdate 必须是 false（宁可漏报不误报）", u?.hasUpdate === false, JSON.stringify(u));

  // 加这个字段不许多一次出站，也不许把 browser_status 拖成一个要等网络的调用。
  // 连问两次、看它是不是同一份快照（一次性的是 take()，不是 snapshot()）
  const r2 = await s.rpc("tools/call", { name: "browser_status", arguments: {} });
  let u2 = {};
  try {
    u2 = JSON.parse(r2.result?.content?.[0]?.text || "{}").update;
  } catch {}
  check("连问两次拿到同一份（这是快照不是一次性消息）", JSON.stringify(u2) === JSON.stringify(u), `${JSON.stringify(u)} vs ${JSON.stringify(u2)}`);
  check("这一节跑下来 stdout 没脏（更新查询不许往协议流里写字）", s.junk.length === 0, JSON.stringify(s.junk.slice(0, 2)));

  h.c.destroy();
  s.p.kill();
}

console.log("\n\x1b[1m11. isNewerVersion（纯函数）\x1b[0m");
{
  // server.mjs 是可执行入口，import 进来就开车；纯函数走它的 --compare-versions 自测入口
  const cases = [
    // 字符串比较在这里是错的：字典序里 "0.9.0" > "0.10.0"
    ["0.9.0:0.10.0", "not-newer"],
    ["0.10.0:0.9.0", "newer"],
    ["0.55.0:0.55.0", "not-newer"],
    ["0.55.1:0.55.0", "newer"],
    ["0.54.9:0.55.0", "not-newer"],
    ["1.0.0:0.99.99", "newer"],
    ["0.55:0.55.0", "not-newer"], // 段数不齐，缺的按 0 补
    ["0.55.0.1:0.55.0", "newer"],
    ["0.56.0-beta.1:0.55.0", "newer"], // 后缀丢弃之后仍然更新
    ["0.55.0-beta.1:0.55.0", "not-newer"],
    ["abc:0.55.0", "not-newer"], // 认不出 = 不让位（失败方向）
    ["0.55.0:abc", "not-newer"],
  ];
  const out = execFileSync(process.execPath, [path.join(ROOT, "mcp", "server.mjs"), "--compare-versions", ...cases.map(([p]) => p)], {
    encoding: "utf8",
  })
    .trim()
    .split("\n");
  check("--compare-versions 每对回一行", out.length === cases.length, out.join(" | "));
  for (let i = 0; i < cases.length; i++) {
    const [pair, want] = cases[i];
    check(`isNewerVersion(${pair.replace(":", ", ")}) → ${want}`, out[i] === `${pair} ${want}`, out[i]);
  }
}

console.log("\n\x1b[1m11b. 同版本 / 更旧 / 不报版本的从：一律不让位\x1b[0m");
{
  const A = startServer("noyield-a", { STAGEFINCH_FAKE_VERSION: "0.55.0" });
  await initClient(A);
  check("主起来了，端点在 listen", await until(() => sockUp(A.sock)));
  const h = fakeHost(A.sock, A.token, { status: () => ({ connected: true, tabs: [] }) });
  await sleep(300);

  // 同版本
  const B = startServer("noyield-b", { STAGEFINCH_SOCK: A.sock, STAGEFINCH_FAKE_VERSION: "0.55.0" });
  await initClient(B);
  const rb = await B.rpc("tools/call", { name: "browser_status", arguments: {} });
  check("同版本的从：调用照样通", rb.result?.isError === false, JSON.stringify(rb).slice(0, 160));
  check("同版本的从是**被代发**的（f* id）＝ 它没当上主", forwardedCalls(h).length >= 1, JSON.stringify(h.seen).slice(0, 200));
  check("同版本不让位：主一个字的让位日志都没有", !/桥接让位/.test(A.stderrText()), A.stderrText().slice(-300));

  // 更旧
  const C = startServer("noyield-c", { STAGEFINCH_SOCK: A.sock, STAGEFINCH_FAKE_VERSION: "0.54.0" });
  await initClient(C);
  const rc = await C.rpc("tools/call", { name: "browser_status", arguments: {} });
  check("更旧的从：调用照样通", rc.result?.isError === false, JSON.stringify(rc).slice(0, 160));
  check("更旧的从不让位", !/桥接让位/.test(A.stderrText()), A.stderrText().slice(-300));

  // 不报版本（<0.55 的从长这样）：走 unix socket 上仍然认的老握手，第一行直接带令牌
  const raw = net.connect(ep(A.sock));
  raw.on("error", () => {});
  raw.write(JSON.stringify({ type: "hello", role: "peer", pid: 99999, token: A.token }) + "\n");
  await sleep(600);
  check("不报版本的从（升级前的老会话）不让位", !/桥接让位/.test(A.stderrText()), A.stderrText().slice(-300));

  // 正面证据：主还是主——host 那条连接没断，从的调用还在被它代发
  const before = forwardedCalls(h).length;
  const rb2 = await B.rpc("tools/call", { name: "browser_status", arguments: {} });
  check(
    "三种从都连上之后，主还是那个主（同一条 host 连接上又代发了一次）",
    rb2.result?.isError === false && forwardedCalls(h).length > before,
    `before=${before} after=${forwardedCalls(h).length} ${JSON.stringify(rb2).slice(0, 160)}`
  );

  raw.destroy();
  h.c.destroy();
  A.p.kill();
  B.p.kill();
  C.p.kill();
}

console.log("\n\x1b[1m11c. 更新版本的从连上来：老主让位，在飞的调用不丢\x1b[0m");
{
  const O = startServer("yield-old", { STAGEFINCH_FAKE_VERSION: "0.55.0" });
  await initClient(O);
  check("老主起来了，端点在 listen", await until(() => sockUp(O.sock)));
  // 回包拖 1.2s：让位发起的那一刻，老主手上必须真的有一条在飞的调用
  const h1 = fakeHost(O.sock, O.token, { status: () => ({ connected: true, tabs: [] }) }, { delayMs: 1200 });
  await sleep(300);
  const inflight = O.rpc("tools/call", { name: "browser_status", arguments: {} });
  await sleep(250);
  check("让位发起前，老主手上确实有一条在飞的调用", ownCalls(h1).length === 1 && !O.frames.some((f) => f.id === 2));

  // 旁观的第三个会话：它没参与让位，走的是「主掉线时从会话自愈」那条现成的路
  const P = startServer("yield-bystander", { STAGEFINCH_SOCK: O.sock, STAGEFINCH_FAKE_VERSION: "0.55.0" });
  await initClient(P);
  const N = startServer("yield-new", { STAGEFINCH_SOCK: O.sock, STAGEFINCH_FAKE_VERSION: "0.56.0" });
  await initClient(N);
  check("老主认出对面更新，开始让位", await until(() => /桥接让位/.test(O.stderrText()), 5000), O.stderrText().slice(-400));

  const r1 = await inflight;
  check("让位期间在飞的那条调用照常拿到结果（排空跑完才交端点）", r1.result?.isError === false, JSON.stringify(r1).slice(0, 200));
  check("排空没有超时（日志里没有那句超时）", !/让位排空超时/.test(O.stderrText()), O.stderrText().slice(-400));

  check("新版本的从收到 yield 帧并接管", await until(() => /正在接管/.test(N.stderrText()), 6000), N.stderrText().slice(-400));
  check("端点重新 listen 上了（新主 bind 成功）", await until(() => sockUp(O.sock), 6000));

  // host 那条连接被老主断掉了（真 native host 会 1s 内自己重拨，见 host.mjs）。
  // 这里手动接一条新的：它现在连的是**新主**。
  const h2 = fakeHost(O.sock, O.token, { status: () => ({ connected: true, tabs: [] }) });
  const rn = await N.rpc("tools/call", { name: "browser_status", arguments: {} });
  check("新主能干活：它的调用直达 host（c* id，不是代发）", rn.result?.isError === false && ownCalls(h2).length >= 1, JSON.stringify(h2.seen).slice(0, 200));

  // 老主让位后 750ms 回去竞争，抢不到就当从（YIELD_REJOIN_MS）
  check(
    "老主让位后没变成孤儿：它的调用现在走新主代发（f* id）",
    await until(async () => {
      const r = await O.rpc("tools/call", { name: "browser_status", arguments: {} }).catch(() => null);
      return r?.result?.isError === false && forwardedCalls(h2).length >= 1;
    }, 12000, 500),
    `${O.stderrText().slice(-400)} | ${JSON.stringify(h2.seen).slice(0, 200)}`
  );

  check(
    "旁观的第三个会话自己重连到了新主（复用 gone() 那条自愈路）",
    await until(async () => {
      const r = await P.rpc("tools/call", { name: "browser_status", arguments: {} }).catch(() => null);
      return r?.result?.isError === false;
    }, 12000, 500),
    P.stderrText().slice(-400)
  );

  h2.c.destroy();
  h1.c.destroy();
  O.p.kill();
  N.p.kill();
  P.p.kill();
}

// =====================================================================
// N. host 启动竞态：扩展的 hello 不许抢在 host 自己的 hello 前上桥
// =====================================================================
// 真 Chrome 的时序：native host 被拉起的同一瞬间，扩展的 hello 已经排在 host 的
// stdin 上，而到 agent 那条连接的握手还没走完。host.mjs 的出站闸（outboundReady）
// 必须把这一帧扣到握手之后；抢跑成第一行的话，主只认 hello(host/peer)+proof，
// 会当场拒绝整条连接——host 日志里那句「agent 拒绝了我们的令牌」就是它。
// 用假主把时序钉死：连接后先憋 200ms 不出题，连接一建立就往 host 的 stdin 塞
// 扩展 hello——旧代码在这里必然把 hello(role:"extension") 抢成第一行。
console.log("\n\x1b[1mN. host 启动竞态：扩展的 hello 不许抢跑成第一行\x1b[0m");
{
  const dir = path.join(TMP, "hostgate");
  fs.mkdirSync(dir, { recursive: true });
  const sock = path.join(dir, "t.sock");
  const token = getToken(dir);
  const snonce = handshakeNonce();
  const lines = [];
  let host = null; // 连接建立后往它 stdin 里塞扩展 hello（见下）
  let injected = false; // 只注入一次：旧代码被拒重连后，靠 greet() 里的补发走完第二次握手
  const chromeFrame = (obj) => {
    const b = Buffer.from(JSON.stringify(obj), "utf8");
    const h = Buffer.alloc(4);
    h.writeUInt32LE(b.length, 0);
    return Buffer.concat([h, b]);
  };
  const fakeMaster = net.createServer((c) => {
    c.setEncoding("utf8");
    // 探活（sockUp）连一下就断：200ms 后那道题会写进一条已销毁的 socket，
    // 没有 error 兜底就是一记未捕获异常
    c.on("error", () => {});
    let authed = false;
    let buf = "";
    c.on("data", (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let m;
        try {
          m = JSON.parse(line);
        } catch {
          continue;
        }
        lines.push(m);
        // 与 server.mjs 的 onIncoming 同一条规矩：第一行不是 hello(host/peer)+proof
        // 就整条拒绝。真主是这么做的——旧代码的扩展 hello 抢跑在生产上表现为
        // 「连上即被拒、1s 后重连才成」，假主要把这条症状也复现出来
        if (!authed) {
          const roleOk = m.type === "hello" && (m.role === "host" || m.role === "peer");
          const proofOk =
            roleOk &&
            typeof m.proof === "string" &&
            timingSafeEqualStr(m.proof, handshakeProof(token, "client", snonce, m.nonce || ""));
          if (!proofOk) {
            c.write(
              JSON.stringify({ type: "error", code: "unauthorized", message: "（假主）第一行必须是 hello(host/peer)+proof" }) + "\n",
              () => c.destroy()
            );
            return;
          }
          authed = true;
          c.write(JSON.stringify({ type: "welcome", proof: handshakeProof(token, "server", snonce, m.nonce) }) + "\n");
        }
      }
    });
    // 连接一建立就塞扩展 hello（Chrome 的节奏），题憋 200ms 再出——
    // 这个窗口里旧代码必然抢跑，新代码必须扣住
    if (host && !injected) {
      injected = true;
      host.stdin.write(chromeFrame({ type: "hello", role: "extension", version: "9.9.9-gate", bootedAt: 42 }));
    }
    setTimeout(() => c.write(JSON.stringify({ type: "challenge", v: 1, nonce: snonce }) + "\n"), 200);
  });
  fakeMaster.listen(ep(sock));
  await until(() => sockUp(sock));

  const hostHome = path.join(TMP, "hostgate-home");
  fs.mkdirSync(path.join(hostHome, ".stagefinch"), { recursive: true });
  const hostLog = path.join(hostHome, ".stagefinch", "host.log");
  host = spawn(process.execPath, [path.join(ROOT, "native-host", "host.mjs")], {
    env: { ...process.env, STAGEFINCH_SOCK: sock, HOME: hostHome, USERPROFILE: hostHome },
    stdio: ["pipe", "pipe", "pipe"],
  });

  await until(() => lines.length >= 2, 6000);
  await sleep(150);
  check(
    "host 的第一行永远是它自己的 hello（带 proof），不是扩展的帧",
    lines[0]?.type === "hello" && lines[0]?.role === "host" && typeof lines[0]?.proof === "string",
    JSON.stringify(lines[0])
  );
  check(
    "扩展 hello 没有丢：握手走完按原顺序补发到了第二行",
    lines[1]?.type === "hello" && lines[1]?.role === "extension" && lines[1]?.version === "9.9.9-gate",
    JSON.stringify(lines[1])
  );
  await until(() => {
    try {
      return fs.readFileSync(hostLog, "utf8").includes("host 启动");
    } catch {
      return false;
    }
  }, 3000);
  await sleep(1600); // 旧代码被拒后 1s（RECONNECT_MS）重连出第二条「已连上 agent」，得等它落地才能数
  let logText = "";
  try {
    logText = fs.readFileSync(hostLog, "utf8");
  } catch {}
  check("host 日志里没有「agent 拒绝了我们的令牌」", !logText.includes("agent 拒绝了我们的令牌"), logText.slice(0, 300));
  check("host 一次就握上了（「已连上 agent」只出现一次）", (logText.match(/已连上 agent/g) || []).length === 1, logText.slice(0, 300));

  host.kill();
  fakeMaster.close();
}

// =====================================================================
// 13. P0-1: peer 转发 TTL 随 call timeoutMs 放大，不被默认 75s 死闸拦断
// =====================================================================
console.log("\n\x1b[1m13. P0-1: peer 转发 TTL 匹配长 wait/timeoutMs\x1b[0m");
{
  const sock = path.join(TMP, "p01-ttl.sock");
  const dir = path.dirname(sock);
  fs.mkdirSync(dir, { recursive: true });
  const token = getToken(dir);
  const env = {
    STAGEFINCH_SOCK: sock,
    STAGEFINCH_TRACE_DIR: path.join(TMP, "p01-traces"),
    STAGEFINCH_SHOT_DIR: path.join(TMP, "p01-shots"),
    STAGEFINCH_COOKIE_DIR: path.join(TMP, "p01-cookies"),
    STAGEFINCH_TEST_FORWARD_TTL_MS: "350",
  };
  const owner = startServer("p01-owner", env);
  await initClient(owner);
  await until(() => fs.existsSync(sock), 4000);

  const h = fakeHost(
    sock,
    token,
    {
      wait_for: () => ({ matched: true, url: "https://example.com/", waitedMs: 800, evals: 1 }),
      eval_js: () => ({ value: "should-timeout" }),
    },
    { delayMs: 800 }
  );
  await sleep(300);

  const peer = startServer("p01-peer", env);
  await initClient(peer);
  await sleep(200);

  const rOk = await peer.rpc("tools/call", { name: "browser_wait_for", arguments: { selector: "#done", timeoutMs: 1500 } });
  const tOk = rOk?.result?.content?.[0]?.text || "";
  check("P0-1: peer 转发长 wait_for(1500ms) 耗时 800ms > 350ms 基础 TTL 照常成功", rOk?.result?.isError === false && /"matched":true/.test(tOk), tOk.slice(0, 240));

  // 直接发一条不带 ttlMs 的 legacy peer call 帧给 owner：owner 必须按 FORWARD_TTL_MS(350ms) 清掉，800ms 后不再回包
  const rawPeer = net.connect(ep(sock));
  await new Promise((r) => rawPeer.once("connect", r));
  rawPeer.setEncoding("utf8");
  const rawLines = [];
  let rbuf = "";
  rawPeer.on("data", (d) => {
    rbuf += d;
    let idx;
    while ((idx = rbuf.indexOf("\n")) >= 0) {
      const l = rbuf.slice(0, idx).trim();
      rbuf = rbuf.slice(idx + 1);
      if (l) try { rawLines.push(JSON.parse(l)); } catch {}
    }
  });
  await until(() => rawLines.some((m) => m.type === "challenge"), 2000);
  const ch = rawLines.find((m) => m.type === "challenge");
  const cnonce = handshakeNonce();
  rawPeer.write(JSON.stringify({ type: "hello", role: "peer", pid: 99999, nonce: cnonce, proof: handshakeProof(token, "client", ch.nonce, cnonce) }) + "\n");
  await until(() => rawLines.some((m) => m.type === "welcome"), 2000);
  rawPeer.write(JSON.stringify({ type: "call", id: "legacy-1", tool: "eval_js", args: { expression: "1+1" }, session: "s-legacy" }) + "\n");
  await sleep(1100);
  const legacyReply = rawLines.find((m) => m.id === "legacy-1");
  check("P0-1: 无 ttlMs 的转发帧仍受 350ms 基础 FORWARD_TTL_MS 约束（800ms 回包被丢弃）", !legacyReply, JSON.stringify(legacyReply));
  rawPeer.destroy();

  h.c.destroy();
  peer.p.kill();
  owner.p.kill();
}

// =====================================================================
// 14. OPT-4 & P0-1: 桥接回包捎带 page 消除额外 status 探针 + 融合 snapshot 不误伤普通表单值
// =====================================================================
console.log("\n\x1b[1m14. OPT-4 & P0-1: 桥接回包捎带 page 零探针往返与融合快照精准脱敏\x1b[0m");
{
  const sock = path.join(TMP, "opt4-page.sock");
  const traceDir = path.join(TMP, "opt4-traces");
  const dir = path.dirname(sock);
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(traceDir, { recursive: true });
  const token = getToken(dir);
  const env = {
    STAGEFINCH_SOCK: sock,
    STAGEFINCH_TRACE_DIR: traceDir,
    STAGEFINCH_SHOT_DIR: path.join(TMP, "opt4-shots"),
    STAGEFINCH_COOKIE_DIR: path.join(TMP, "opt4-cookies"),
  };
  const owner = startServer("opt4-owner", env);
  await initClient(owner);
  await until(() => fs.existsSync(sock), 4000);

  let statusProbes = 0;
  const fakeJwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
  const hConn = net.connect(ep(sock));
  hConn.setEncoding("utf8");
  let hBuf = "";
  hConn.on("data", (d) => {
    hBuf += d;
    let i;
    while ((i = hBuf.indexOf("\n")) >= 0) {
      const line = hBuf.slice(0, i).trim();
      hBuf = hBuf.slice(i + 1);
      if (!line) continue;
      const m = JSON.parse(line);
      if (m.type === "challenge") {
        const cnonce = handshakeNonce();
        hConn.write(
          JSON.stringify({
            type: "hello",
            role: "host",
            pid: 77,
            nonce: cnonce,
            proof: handshakeProof(token, "client", m.nonce, cnonce),
          }) + "\n"
        );
        hConn.write(JSON.stringify({ type: "hello", role: "extension", version: "0.62.1" }) + "\n");
      } else if (m.type === "call") {
        if (m.tool === "status") {
          statusProbes++;
          hConn.write(JSON.stringify({ id: m.id, type: "result", ok: true, data: { target: null, tabs: [] } }) + "\n");
        } else if (m.tool === "click") {
          hConn.write(
            JSON.stringify({
              id: m.id,
              type: "result",
              ok: true,
              page: { tabId: 9, url: "https://console.example.com/orders", title: "订单台" },
              data: {
                clicked: "ref_3 <button> 查询",
                at: [120, 45],
                verified: "hit",
                snapshot: {
                  tabId: 9,
                  url: "https://console.example.com/orders",
                  title: "订单台",
                  elements: [
                    { ref: "ref_1", role: "textbox", name: "客户名", box: [10, 10, 120, 30], value: "张三科技" },
                    { ref: "ref_2", role: "textbox", name: "", box: [10, 50, 120, 30], value: "ORD-2026" },
                  ],
                  text: `查询结果已加载 token=${fakeJwt}`,
                  _fromPage: ["title", "text", "elements"],
                },
                _fromPage: ["clicked", "snapshot"],
              },
            }) + "\n"
          );
        } else if (m.tool === "type_text") {
          hConn.write(
            JSON.stringify({
              id: m.id,
              type: "result",
              ok: false,
              error: "目标元素被遮挡",
              page: { tabId: 9, url: "https://console.example.com/orders", title: "订单台" },
            }) + "\n"
          );
        }
      }
    }
  });
  await sleep(250);

  const peer = startServer("opt4-peer", env);
  await initClient(peer);
  await sleep(200);

  // 1) Owner 与 Peer 走带 page 信封的 click + 失败 type_text：全程 0 次 status 探针
  const rOwner = await owner.rpc("tools/call", { name: "browser_click", arguments: { ref: "ref_3", snapshot: "true" } });
  const rPeer = await peer.rpc("tools/call", { name: "browser_click", arguments: { ref: "ref_3", snapshot: "full" } });
  const rFail = await peer.rpc("tools/call", { name: "browser_type", arguments: { ref: "ref_1", text: "x" } });
  check("OPT-4: 回包信封带 page 时主会话、从会话及报错路径均零额外 status 探针", statusProbes === 0, `statusProbes=${statusProbes}`);
  check("OPT-4: 报错路径照常返回错误内容", rFail?.result?.isError === true && /被遮挡/.test(rFail?.result?.content?.[0]?.text || ""));

  const bodyPeer = JSON.parse(rPeer?.result?.content?.[0]?.text || "{}");
  const bodyOwner = JSON.parse(rOwner?.result?.content?.[0]?.text || "{}");
  check(
    "P0-1: 融合 snapshot 中普通表单控件的 value 完整保留（不被误判为 Cookie 对象打码）",
    bodyPeer.snapshot?.elements?.[0]?.value === "张三科技" &&
      bodyPeer.snapshot?.elements?.[1]?.value === "ORD-2026" &&
      bodyOwner.snapshot?.elements?.[0]?.value === "张三科技",
    JSON.stringify(bodyPeer.snapshot?.elements)
  );
  check(
    "P0-1: 融合 snapshot 正文中若出现真实 JWT 仍被纯文本凭据形状脱敏",
    bodyPeer.secretsWithheld === true && !JSON.stringify(bodyPeer).includes(fakeJwt),
    JSON.stringify(bodyPeer.snapshot?.text)
  );

  const traceFiles = fs.readdirSync(traceDir).filter((f) => f.endsWith(".jsonl"));
  const stepLines = traceFiles
    .flatMap((f) => fs.readFileSync(path.join(traceDir, f), "utf8").trim().split("\n").filter(Boolean))
    .map((l) => JSON.parse(l))
    .filter((r) => typeof r.tool === "string");
  check(
    "OPT-4: 信封捎带的 page 准确落入主从 trace 步骤记录（含成功与报错步骤）",
    stepLines.length === 3 && stepLines.every((r) => r.page?.tabId === 9 && r.page?.url === "https://console.example.com/orders"),
    JSON.stringify(stepLines.map((r) => r.page))
  );

  hConn.destroy();
  peer.p.kill();
  owner.p.kill();
}

console.log("\n\x1b[1m15. A-06 / A-07 / M-04 / A-10: 参数别名归一、batch({ compact:true })、batchHint 与 patch 版本漂移提示\x1b[0m");
{
  const sock = path.join(TMP, "ws5-proto.sock");
  const traceDir = path.join(TMP, "ws5-traces");
  fs.mkdirSync(path.dirname(sock), { recursive: true });
  fs.mkdirSync(traceDir, { recursive: true });
  const token = getToken(path.dirname(sock));
  const srv = startServer("ws5-proto", {
    STAGEFINCH_SOCK: sock,
    STAGEFINCH_TRACE_DIR: traceDir,
    STAGEFINCH_FAKE_VERSION: "0.62.2",
    STAGEFINCH_LANG: "zh",
  });
  await initClient(srv);
  await until(() => fs.existsSync(sock), 4000);

  const seenFrames = [];
  const hConn = net.connect(ep(sock));
  hConn.setEncoding("utf8");
  let hBuf = "";
  hConn.on("data", (d) => {
    hBuf += d;
    let i;
    while ((i = hBuf.indexOf("\n")) >= 0) {
      const line = hBuf.slice(0, i).trim();
      hBuf = hBuf.slice(i + 1);
      if (!line) continue;
      const m = JSON.parse(line);
      if (m.type === "challenge") {
        const cnonce = handshakeNonce();
        hConn.write(
          JSON.stringify({
            type: "hello",
            role: "host",
            pid: 88,
            nonce: cnonce,
            proof: handshakeProof(token, "client", m.nonce, cnonce),
          }) + "\n"
        );
        // 模拟 patch 版本漂移：server 0.62.2 vs extension 0.62.1（同 major.minor 不同 patch）
        hConn.write(JSON.stringify({ type: "hello", role: "extension", version: "0.62.1" }) + "\n");
      } else if (m.type === "call") {
        seenFrames.push(m);
        if (m.tool === "click" && m.args?.selector === "#fail-here") {
          hConn.write(
            JSON.stringify({
              id: m.id,
              type: "result",
              ok: false,
              error: "目标按钮不存在",
              page: { tabId: 9, url: "https://app.test/list", title: "列表" },
            }) + "\n"
          );
        } else if (m.tool === "click") {
          hConn.write(
            JSON.stringify({
              id: m.id,
              type: "result",
              ok: true,
              page: { tabId: 9, url: "https://app.test/list", title: "列表" },
              data: {
                clicked: "ref_1 <a> 详情",
                at: [40, 50],
                verified: "hit",
                tabId: 9,
                openedTabs: [{ tabId: 12, url: "https://app.test/detail/42", title: "详情页 42" }],
                verboseIntermediate: "X".repeat(1200),
                _fromPage: ["clicked", "openedTabs"],
              },
            }) + "\n"
          );
        } else if (m.tool === "tab_use") {
          hConn.write(
            JSON.stringify({
              id: m.id,
              type: "result",
              ok: true,
              page: { tabId: m.args?.tabId || 12, url: "https://app.test/detail/42", title: "详情页 42" },
              data: {
                tabId: m.args?.tabId || 12,
                url: "https://app.test/detail/42",
                title: "详情页 42",
                note: "Y".repeat(800),
                _fromPage: ["title"],
              },
            }) + "\n"
          );
        } else if (m.tool === "read_page") {
          hConn.write(
            JSON.stringify({
              id: m.id,
              type: "result",
              ok: true,
              page: { tabId: m.args?.tabId || 12, url: "https://app.test/detail/42", title: "详情页 42" },
              data: {
                tabId: m.args?.tabId || 12,
                url: "https://app.test/detail/42",
                title: "详情页 42",
                elementsCompact: ['ref_1 button "批准" @50,60'],
                text: "订单详情正文",
                _fromPage: ["title", "text", "elementsCompact"],
              },
            }) + "\n"
          );
        } else {
          hConn.write(
            JSON.stringify({
              id: m.id,
              type: "result",
              ok: true,
              page: { tabId: 9, url: "https://app.test/", title: "App" },
              data: { ok: true, echoArgs: m.args },
            }) + "\n"
          );
        }
      }
    }
  });
  await sleep(250);

  // A-10: patch 版本漂移 (0.62.2 vs 0.62.1) 在首次调用提示一次且不触发自动重载
  const rFirst = await srv.rpc("tools/call", { name: "browser_status", arguments: {} });
  const firstText = (rFirst.result?.content || []).map((c) => c.text || "").join("\n");
  check(
    "A-10: 同 major.minor 不同 patch (0.62.2 vs 0.62.1) 准确报出版本不一致提示且不自动 reload_extension",
    /版本不一致/.test(firstText) && /0\.62\.1/.test(firstText) && !seenFrames.some((f) => f.tool === "reload_extension"),
    firstText.slice(-260)
  );

  // A-07: read_page / refresh_refs snapshot 别名与 eval fn/function 别名
  seenFrames.length = 0;
  await srv.rpc("tools/call", { name: "browser_read_page", arguments: { snapshot: "compact" } });
  await srv.rpc("tools/call", { name: "browser_read_page", arguments: { snapshot: "refs" } });
  await srv.rpc("tools/call", { name: "browser_refresh_refs", arguments: { snapshot: "compact" } });
  await srv.rpc("tools/call", { name: "browser_eval", arguments: { fn: "1 + 1" } });
  await srv.rpc("tools/call", { name: "browser_eval", arguments: { function: "() => 42" } });

  check(
    "A-07: browser_read_page({ snapshot:'compact' }) 归一为 { compact:true } 且剥离 snapshot",
    seenFrames[0]?.tool === "read_page" && seenFrames[0]?.args?.compact === true && !("snapshot" in seenFrames[0].args),
    JSON.stringify(seenFrames[0]?.args)
  );
  check(
    "A-07: browser_read_page({ snapshot:'refs' }) 归一为 { maxText:0 } 且剥离 snapshot",
    seenFrames[1]?.tool === "read_page" && seenFrames[1]?.args?.maxText === 0 && !("snapshot" in seenFrames[1].args),
    JSON.stringify(seenFrames[1]?.args)
  );
  check(
    "A-07: browser_refresh_refs({ snapshot:'compact' }) 归一为 { compact:true } 且剥离 snapshot",
    seenFrames[2]?.tool === "refresh_refs" && seenFrames[2]?.args?.compact === true && !("snapshot" in seenFrames[2].args),
    JSON.stringify(seenFrames[2]?.args)
  );
  check(
    "A-07: browser_eval 的 fn 与 function 均归一为 expression 且剥离原别名键",
    seenFrames[3]?.args?.expression === "1 + 1" &&
      !("fn" in seenFrames[3].args) &&
      seenFrames[4]?.args?.expression === "() => 42" &&
      !("function" in seenFrames[4].args),
    JSON.stringify([seenFrames[3]?.args, seenFrames[4]?.args])
  );

  // A-06 & M-04: browser_batch({ compact: true }) 中间步骤折叠、占位符全内存解析与 batchHint 透传
  seenFrames.length = 0;
  const rBatch = await srv.rpc("tools/call", {
    name: "browser_batch",
    arguments: {
      compact: true,
      steps: [
        { tool: "browser_click", args: { selector: "#open-popup" } },
        { tool: "browser_tab_use", args: { tabId: "{{steps[0].openedTabs[0].tabId}}" } },
        { tool: "browser_read_page", args: { tabId: "{{steps[1].tabId}}", snapshot: "compact" } },
      ],
    },
  });
  const batchOut = JSON.parse(rBatch.result?.content?.[0]?.text || "{}");
  check(
    "A-06: batch({ compact:true }) 占位符仍按完整内存结果解析（openedTabs[0].tabId=12 → steps[1].tabId=12）",
    batchOut.ok === true &&
      seenFrames[1]?.args?.tabId === 12 &&
      seenFrames[2]?.args?.tabId === 12 &&
      seenFrames[2]?.args?.compact === true,
    JSON.stringify(seenFrames.map((f) => f.args))
  );
  check(
    "A-06: batch({ compact:true }) 折叠中间步骤冗余字段，保留 tabId/verified/openedTabs，且最后一步保留完整返回",
    batchOut.results?.[0]?.index === 0 &&
      batchOut.results?.[0]?.verified === "hit" &&
      batchOut.results?.[0]?.openedTabs?.[0]?.tabId === 12 &&
      !("result" in batchOut.results[0]) &&
      batchOut.results?.[1]?.index === 1 &&
      batchOut.results?.[1]?.tabId === 12 &&
      !("result" in batchOut.results[1]) &&
      batchOut.results?.[2]?.step === 3 &&
      batchOut.results?.[2]?.result?.text === "订单详情正文",
    JSON.stringify(batchOut.results)
  );
  check(
    "M-04: batch 向桥接帧精确透传 batchHint { stepIndex, isLast } 且全批共享同一份 agent 身份",
    seenFrames.length === 3 &&
      seenFrames[0]?.batchHint?.stepIndex === 0 &&
      seenFrames[0]?.batchHint?.isLast === false &&
      seenFrames[1]?.batchHint?.stepIndex === 1 &&
      seenFrames[1]?.batchHint?.isLast === false &&
      seenFrames[2]?.batchHint?.stepIndex === 2 &&
      seenFrames[2]?.batchHint?.isLast === true,
    JSON.stringify(seenFrames.map((f) => f.batchHint))
  );

  // A-06: 中途失败时，前面成功步折叠，失败步完整保留 error
  seenFrames.length = 0;
  const rBatchFail = await srv.rpc("tools/call", {
    name: "browser_batch",
    arguments: {
      compact: true,
      steps: [
        { tool: "browser_click", args: { selector: "#open-popup" } },
        { tool: "browser_click", args: { selector: "#fail-here" } },
        { tool: "browser_read_page", args: { compact: true } },
      ],
    },
  });
  const failOut = JSON.parse(rBatchFail.result?.content?.[0]?.text || "{}");
  check(
    "A-06: batch({ compact:true }) 中途失败时第 1 步折叠、第 2 步保留完整失败详情且第 3 步未下发",
    failOut.ok === false &&
      failOut.failedAt === 2 &&
      failOut.results?.length === 2 &&
      failOut.results[0]?.index === 0 &&
      !("result" in failOut.results[0]) &&
      failOut.results[1]?.ok === false &&
      /目标按钮不存在/.test(failOut.results[1]?.error || "") &&
      seenFrames.length === 2,
    JSON.stringify(failOut)
  );

  hConn.destroy();
  srv.p.kill();
}

// =====================================================================
// 16. 离线 5 态诊断（mcp/bridge-diag.mjs）双语覆盖与日志脱敏
// =====================================================================
console.log("\n\x1b[1m16. 离线 5 态诊断（mcp/bridge-diag.mjs）EN / ZH\x1b[0m");
{
  const hasCjk = (s) => /[\u4e00-\u9fff]/.test(String(s || ""));
  const fakeHome = path.join(TMP, "diag-home");
  fs.mkdirSync(fakeHome, { recursive: true });
  const diagLogDir = path.join(TMP, "diag-log");
  fs.mkdirSync(diagLogDir, { recursive: true });
  fs.writeFileSync(
    path.join(diagLogDir, "host.log"),
    "2026-12-25 connect failed token=secret_abc123 Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig123456\n"
  );

  // 日志脱敏
  const tail = readSanitizedHostLogTail({ dataDir: diagLogDir });
  check(
    "readSanitizedHostLogTail 脱敏 token / Bearer / JWT",
    typeof tail === "string" &&
      !tail.includes("secret_abc123") &&
      !tail.includes("eyJhbGciOiJIUzI1NiJ9") &&
      tail.includes("<redacted>"),
    String(tail)
  );

  const states = [
    ["socket_path_too_long", { socketPathTooLong: { sockPath: "/very/long/path/bridge.sock", bytes: 120, maxBytes: 104 } }],
    ["native_host_missing", { checkNativeHost: () => false, checkExtensions: () => ({ extensionDetected: false, storeExtensionDetected: false, unpackedExtensionDetected: false }) }],
    ["extension_missing", { checkNativeHost: () => true, checkExtensions: () => ({ extensionDetected: false, storeExtensionDetected: false, unpackedExtensionDetected: false }) }],
    ["chrome_not_running", { checkNativeHost: () => true, checkExtensions: () => ({ extensionDetected: true, storeExtensionDetected: true, unpackedExtensionDetected: false }), checkChromeRunning: () => false }],
    ["extension_not_connected", { checkNativeHost: () => true, checkExtensions: () => ({ extensionDetected: true, storeExtensionDetected: true, unpackedExtensionDetected: false }), checkChromeRunning: () => true, dataDir: diagLogDir }],
  ];
  for (const [wantReason, opts] of states) {
    const en = diagnoseBridgeOffline({ home: fakeHome, lang: "en", ...opts });
    const zh = diagnoseBridgeOffline({ home: fakeHome, lang: "zh", ...opts });
    check(
      `bridge-diag[${wantReason}] EN 结构完整且零中文`,
      en.connected === false &&
        en.reason === wantReason &&
        en.storeUrl === STORE_URL &&
        en.installCommand === "npx -y stagefinch@latest install --yes --no-agents" &&
        en.guideCommand === "npx -y stagefinch@latest guide" &&
        Array.isArray(en.nextSteps) &&
        en.nextSteps.length >= 2 &&
        !hasCjk(en.message) &&
        en.nextSteps.every((l) => !hasCjk(l)),
      JSON.stringify({ reason: en.reason, msg: en.message.slice(0, 140) })
    );
    check(
      `bridge-diag[${wantReason}] ZH 结构完整且中文自然`,
      zh.connected === false &&
        zh.reason === wantReason &&
        Array.isArray(zh.nextSteps) &&
        zh.nextSteps.length >= 2 &&
        /^浏览器没连上/.test(zh.message),
      JSON.stringify({ reason: zh.reason, msg: zh.message.slice(0, 140) })
    );
  }
  const extMissingEn = diagnoseBridgeOffline({
    home: fakeHome,
    lang: "en",
    checkNativeHost: () => true,
    checkExtensions: () => ({ extensionDetected: false, storeExtensionDetected: false, unpackedExtensionDetected: false }),
  });
  check(
    "bridge-diag[extension_missing] 同时给 Chrome 应用商店 URL、离线 ID 与 Reconnect 且说明无需重启 Chrome",
    extMissingEn.message.includes(STORE_EXT_ID) &&
      extMissingEn.message.includes(UNPACKED_EXT_ID) &&
      extMissingEn.message.includes("Reconnect") &&
      /No Chrome restart needed/i.test(extMissingEn.message),
    extMissingEn.message
  );
  const notConnEn = diagnoseBridgeOffline({
    home: fakeHome,
    lang: "en",
    dataDir: diagLogDir,
    checkNativeHost: () => true,
    checkExtensions: () => ({ extensionDetected: true, storeExtensionDetected: true, unpackedExtensionDetected: false }),
    checkChromeRunning: () => true,
  });
  check(
    "bridge-diag[extension_not_connected] 附带脱敏后的 hostLogTail",
    typeof notConnEn.hostLogTail === "string" && !notConnEn.hostLogTail.includes("secret_abc123") && notConnEn.message.includes("host.log"),
    notConnEn.hostLogTail
  );
}

// =====================================================================
// 17. 冷启动无安装：browser_status 速回结构化诊断（跳过 4s 空等），双语端到端
// =====================================================================
console.log("\n\x1b[1m17. 冷启动无安装：browser_status 结构化速回 + 非 status 报错（EN / ZH）\x1b[0m");
{
  const hasCjk = (s) => /[\u4e00-\u9fff]/.test(String(s || ""));
  for (const lang of ["en", "zh"]) {
    const coldHome = path.join(TMP, `cold-home-${lang}`);
    fs.mkdirSync(coldHome, { recursive: true });
    const s = startServer(`cold-${lang}`, {
      HOME: coldHome,
      USERPROFILE: coldHome,
      LOCALAPPDATA: path.join(coldHome, "AppData", "Local"),
      STAGEFINCH_LANG: lang,
      STAGEFINCH_NO_UPDATE_NOTIFIER: "1",
    });
    const init = await s.rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "cold-test", version: "1" } });
    const list = await s.rpc("tools/list", {});
    check(`cold[${lang}]: initialize 与 tools/list 干净完成（stdout 零杂音）`, !!init.result?.serverInfo?.version && Array.isArray(list.result?.tools) && s.junk.length === 0);

    const t0 = Date.now();
    const st = await s.rpc("tools/call", { name: "browser_status", arguments: {} });
    const dt = Date.now() - t0;
    const rawText = st.result?.content?.[0]?.text || "";
    let stJson = null;
    try {
      stJson = JSON.parse(rawText);
    } catch {}
    check(
      `cold[${lang}]: browser_status 跳过 4s 空等并回结构化 JSON（reason=native_host_missing, ${dt}ms）`,
      st.result?.isError === false &&
        dt < 1800 &&
        stJson?.connected === false &&
        stJson?.reason === "native_host_missing" &&
        stJson?.installCommand === "npx -y stagefinch@latest install --yes --no-agents" &&
        stJson?.storeUrl === STORE_URL &&
        Array.isArray(stJson?.nextSteps) &&
        stJson?.versions?.server === init.result.serverInfo.version &&
        (lang === "en" ? !hasCjk(stJson?.message) : /^浏览器没连上/.test(stJson?.message || "")),
      JSON.stringify({ dt, isError: st.result?.isError, stJson: rawText.slice(0, 260) })
    );

    const t1 = Date.now();
    const tabs = await s.rpc("tools/call", { name: "browser_tabs_list", arguments: {} });
    const dt1 = Date.now() - t1;
    const tabTxt = tabs.result?.content?.[0]?.text || "";
    check(
      `cold[${lang}]: 非 status 工具速回 isError:true 且带可执行的安装命令（${dt1}ms）`,
      tabs.result?.isError === true &&
        dt1 < 1800 &&
        tabTxt.includes("npx -y stagefinch@latest install --yes --no-agents") &&
        tabTxt.includes(STORE_URL) &&
        (lang === "en" ? !hasCjk(tabTxt) : /^浏览器没连上/.test(tabTxt)),
      tabTxt.slice(0, 260)
    );
    s.p.kill();
  }

  // extension_missing 端到端（POSIX：只写 native host manifest，不装扩展）
  if (process.platform !== "win32") {
    const hostOnlyHome = path.join(TMP, "cold-host-only");
    const nmDir =
      process.platform === "darwin"
        ? path.join(hostOnlyHome, "Library", "Application Support", "Google", "Chrome", "NativeMessagingHosts")
        : path.join(hostOnlyHome, ".config", "google-chrome", "NativeMessagingHosts");
    fs.mkdirSync(nmDir, { recursive: true });
    fs.writeFileSync(path.join(nmDir, "dev.stagefinch.host.json"), JSON.stringify({ name: "dev.stagefinch.host", path: "/bin/echo" }));
    const s = startServer("cold-ext-missing", {
      HOME: hostOnlyHome,
      STAGEFINCH_LANG: "en",
      STAGEFINCH_NO_UPDATE_NOTIFIER: "1",
    });
    await s.rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "cold-test", version: "1" } });
    const st = await s.rpc("tools/call", { name: "browser_status", arguments: {} });
    const stJson = JSON.parse(st.result?.content?.[0]?.text || "{}");
    check(
      "cold[extension_missing]: native host 已装但无扩展时准确报 extension_missing（纯英文）",
      st.result?.isError === false &&
        stJson.connected === false &&
        stJson.reason === "extension_missing" &&
        stJson.nativeHostInstalled === true &&
        stJson.extensionDetected === false &&
        !hasCjk(stJson.message),
      JSON.stringify(stJson).slice(0, 260)
    );
    s.p.kill();
  }
}

// =====================================================================
// 18. Unix socket 路径 >104B（EINVAL）优雅降级（不崩进程，initialize/tools/list 照常响应）
// =====================================================================
console.log("\n\x1b[1m18. Unix socket 路径过长（EINVAL）优雅降级\x1b[0m");
if (process.platform !== "win32") {
  const hasCjk = (s) => /[\u4e00-\u9fff]/.test(String(s || ""));
  for (const lang of ["en", "zh"]) {
    const deepDir = path.join(TMP, `sock-long-${lang}`, "a".repeat(45), "b".repeat(45));
    fs.mkdirSync(deepDir, { recursive: true });
    const longSock = path.join(deepDir, "bridge.sock");
    check(`long-sock[${lang}]: 夹具路径确实 >108B（${Buffer.byteLength(longSock)}B）`, Buffer.byteLength(longSock) > 108, longSock);

    const s = startServer(`longsock-${lang}`, {
      STAGEFINCH_SOCK: longSock,
      STAGEFINCH_LANG: lang,
      STAGEFINCH_NO_UPDATE_NOTIFIER: "1",
    });
    let exitedEarly = false;
    s.p.on("exit", () => {
      exitedEarly = true;
    });
    const init = await s.rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "longsock", version: "1" } });
    const list = await s.rpc("tools/list", {});
    check(
      `long-sock[${lang}]: 进程不崩且 initialize + tools/list 正常返回（零 stdout 杂音）`,
      !exitedEarly && !!init.result?.serverInfo?.version && Array.isArray(list.result?.tools) && s.junk.length === 0,
      s.stderrText().slice(0, 260)
    );

    const t0 = Date.now();
    const st = await s.rpc("tools/call", { name: "browser_status", arguments: {} });
    const dt = Date.now() - t0;
    const stJson = JSON.parse(st.result?.content?.[0]?.text || "{}");
    check(
      `long-sock[${lang}]: browser_status 秒回 reason=socket_path_too_long 且指路 $HOME/.sf/s（${dt}ms）`,
      st.result?.isError === false &&
        dt < 1000 &&
        stJson.connected === false &&
        stJson.reason === "socket_path_too_long" &&
        stJson.message.includes("STAGEFINCH_SOCK=$HOME/.sf/s") &&
        (lang === "en" ? !hasCjk(stJson.message) : /路径过长/.test(stJson.message)),
      JSON.stringify({ dt, msg: stJson.message })
    );

    const tabs = await s.rpc("tools/call", { name: "browser_tabs_list", arguments: {} });
    const tabTxt = tabs.result?.content?.[0]?.text || "";
    check(
      `long-sock[${lang}]: 非 status 工具秒回 isError:true 且指出 STAGEFINCH_SOCK`,
      tabs.result?.isError === true && tabTxt.includes("STAGEFINCH_SOCK=$HOME/.sf/s"),
      tabTxt.slice(0, 220)
    );
    s.p.kill();
  }
} else {
  console.log("  \x1b[90m·\x1b[0m Windows 使用命名管道无 Unix 104B 上限，跳过 EINVAL 路径过长用例");
}

// =====================================================================
console.log(failed ? `\n\x1b[31m${passed} 通过, ${failed} 失败\x1b[0m` : `\n\x1b[32m${passed} 通过, ${failed} 失败\x1b[0m`);
try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch {}
process.exit(failed ? 1 : 0);
