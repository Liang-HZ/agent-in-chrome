#!/usr/bin/env node
// 多 Chrome 配置文件并发复用与隔离回归套件（纯 Node，无浏览器，零外部依赖）。
//
// 覆盖 6 项验收口径（A1–A4 / B1–B2 / C1–C3 / D1 / E1–E2）：
//   A1  2/3 个配置同时接入零踢出、零抖动，browser_status 列出全部在线配置
//   A2  单配置断开 / SW 回收 / 重载隔离：在飞调用秒失败不挂满 60s，绝不误路由到其它配置
//   A3  克隆 profile 的 profileId 冲突自愈：老连接保活不踢，新连接收 profile-id-conflict 轮换后共存
//   A4  版本让位（yield）下多配置真实 native-host 自动重连到新主并零踢出
//   B1  主从 + subagent 跨配置真并发：零串台、快配置不被慢配置队头阻塞
//   B2  多配置相同数字 tabId（如都为 1）零碰撞、session-end 精准定向、1→2 热插拔数字 tabId 连续性
//   C1  统一 profiles[] 线索：单配置隐藏 openHosts、多配置默认附带 openHosts + _fromPage、shareHostHints:false 抑制
//   C2  多配置歧义 fail-closed（0 帧下发）、显式 ID/唯一标签、重复标签 fail-closed、STAGEFINCH_CHROME_PROFILE 与 defaultId
//   C3  目标离线 fail-closed（0 帧回退）、1A 离线默认配置即使只剩 1 个其它配置也 fail-closed、未知配置与 CDP_MODE 显式 profile 拦截
//   D1  stagefinch check（install.mjs --check）多配置诊断输出（role:"diag" + 多 Chrome profile 装载枚举）
//   E1  单配置零退化（省略 profile、原生数字 tabId、顶层字段兼容）
//   E2  旧版 v0.64.0 扩展（hello 不带 profileId）单独运行及与现代多配置共存零踢出
//
//   node scripts/test-multi-profile.mjs

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getToken, bridgeEndpoint, handshakeNonce, handshakeProof, timingSafeEqualStr } from "../mcp/token.mjs";
import * as cfgMod from "../mcp/config.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = path.join(ROOT, "mcp", "server.mjs");
const HOST = path.join(ROOT, "native-host", "host.mjs");
const INSTALL = path.join(ROOT, "scripts", "install.mjs");

// macOS unix socket 路径硬上限 104 字节；POSIX 下统一放 /tmp 短前缀，Windows 走 os.tmpdir() + 命名管道
const TMP_BASE = process.platform === "win32" ? os.tmpdir() : "/tmp";
const TMP = fs.mkdtempSync(path.join(TMP_BASE, "sf-mp-"));
const ep = bridgeEndpoint;

const LIVE_PROCS = new Set();
const LIVE_SOCKS = new Set();
const TEST_REG_ROOT = `HKCU\\Software\\sf-mp-reg-${process.pid}`;

function cleanup() {
  for (const s of LIVE_SOCKS) {
    try {
      s.destroy();
    } catch {}
  }
  LIVE_SOCKS.clear();
  for (const p of LIVE_PROCS) {
    try {
      p.kill();
    } catch {}
  }
  LIVE_PROCS.clear();
  if (process.platform === "win32") {
    try {
      spawnSync("reg", ["delete", TEST_REG_ROOT, "/f"], { stdio: "ignore" });
    } catch {}
  }
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch {}
}
process.on("exit", cleanup);
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { cleanup(); process.exit(1); });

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
const section = (title) => console.log(`\n\x1b[1m${title}\x1b[0m`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 6000, step = 25) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(step);
  }
  return Boolean(await fn());
}

const sockUp = (sock) =>
  new Promise((resolve) => {
    const c = net.connect(ep(sock));
    const done = (v) => {
      c.destroy();
      resolve(v);
    };
    c.on("connect", () => done(true));
    c.on("error", () => done(false));
  });

/** 构造隔离的测试沙盒目录（socket / token / config / traces 全在临时目录，绝不碰用户真实 ~/.stagefinch） */
function makeBox(tag) {
  const dir = path.join(TMP, tag);
  const home = path.join(dir, "h");
  fs.mkdirSync(path.join(home, ".stagefinch"), { recursive: true });
  const sock = path.join(dir, "b.sock");
  const token = getToken(dir);
  return { dir, home, sock, token };
}

/** 启动一个真实的 MCP server 子进程 */
function startServer(box, name, extraEnv = {}) {
  const traceDir = path.join(box.dir, `tr-${name}`);
  const shotDir = path.join(box.dir, `sh-${name}`);
  const cookieDir = path.join(box.dir, `ck-${name}`);
  fs.mkdirSync(traceDir, { recursive: true });
  const env = {
    ...process.env,
    HOME: box.home,
    USERPROFILE: box.home,
    STAGEFINCH_SOCK: box.sock,
    STAGEFINCH_TRACE_DIR: traceDir,
    STAGEFINCH_SHOT_DIR: shotDir,
    STAGEFINCH_COOKIE_DIR: cookieDir,
    STAGEFINCH_SESSION_ID: `mp-${name}`,
    STAGEFINCH_NO_UPDATE_NOTIFIER: "1",
    STAGEFINCH_NO_FG_GUARD: "1",
    ...extraEnv,
  };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete env[k];
  }
  const p = spawn(process.execPath, [SERVER], { env, stdio: ["pipe", "pipe", "pipe"] });
  LIVE_PROCS.add(p);
  const frames = [];
  let stderr = "";
  let buf = "";
  p.stderr.setEncoding("utf8");
  p.stderr.on("data", (d) => (stderr += d));
  p.stdout.setEncoding("utf8");
  p.stdout.on("data", (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      try {
        frames.push(JSON.parse(line));
      } catch {}
    }
  });
  let seq = 0;
  const send = (o) => p.stdin.write(JSON.stringify(o) + "\n");
  const rpc = (method, params, { timeout = 12000 } = {}) => {
    const id = ++seq;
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
          rej(new Error(`${name}:${method} 超时 (${timeout}ms)`));
        }
      }, 15);
    });
  };
  return {
    p,
    name,
    traceDir,
    frames,
    send,
    rpc,
    stderrText: () => stderr,
    async init() {
      await rpc("initialize", {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: `mp-test-${name}`, version: "1.0.0" },
      });
      send({ jsonrpc: "2.0", method: "notifications/initialized" });
    },
    async call(tool, args = {}, meta = null, opts = {}) {
      const params = { name: tool, arguments: args };
      if (meta) params._meta = meta;
      const r = await rpc("tools/call", params, opts);
      const blocks = Array.isArray(r?.result?.content) ? r.result.content : [];
      const firstText = blocks[0]?.text || "";
      const text = blocks.map((c) => c.text || "").join("\n");
      let json = null;
      try {
        json = JSON.parse(firstText);
      } catch {
        try {
          json = JSON.parse(text);
        } catch {}
      }
      return {
        raw: r,
        ok: !r?.error && r?.result?.isError === false,
        isError: !!r?.error || r?.result?.isError === true,
        text: r?.error ? String(r.error.message || JSON.stringify(r.error)) : text,
        json,
      };
    },
    kill() {
      LIVE_PROCS.delete(p);
      try {
        p.kill();
      } catch {}
    },
  };
}

/** 4 字节小端长度前缀（Chrome Native Messaging 协议帧） */
function nmFrame(obj) {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  const head = Buffer.allocUnsafe(4);
  head.writeUInt32LE(body.length, 0);
  return Buffer.concat([head, body]);
}

/** 启动一个真实的 native-host/host.mjs 子进程，假扮单个 Chrome Profile 扩展与之对话 */
function spawnRealHost(box, opts = {}) {
  let profileId = opts.profileId ?? null;
  const runtimeId = opts.runtimeId ?? (profileId ? `rt-${profileId}` : undefined);
  const version = opts.version || "0.64.0";
  const bootedAt = opts.bootedAt || Date.now();
  const meta = opts.meta || {};
  const replies = opts.replies || {};
  const delayMs = opts.delayMs || 0;

  const p = spawn(process.execPath, [HOST], {
    env: { ...process.env, HOME: box.home, USERPROFILE: box.home, STAGEFINCH_SOCK: box.sock },
    stdio: ["pipe", "pipe", "pipe"],
  });
  LIVE_PROCS.add(p);

  const seen = [];
  const calls = [];
  const clusters = [];
  const conflicts = [];
  let buf = Buffer.alloc(0);
  let exited = false;
  let linkDrops = 0;
  let linkUps = 0;

  const writeExt = (o) => {
    try {
      p.stdin.write(nmFrame(o));
    } catch {}
  };

  p.on("exit", () => {
    exited = true;
    LIVE_PROCS.delete(p);
  });
  p.stdout.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 4) return;
      const len = buf.readUInt32LE(0);
      if (buf.length < 4 + len) return;
      let m;
      try {
        m = JSON.parse(buf.subarray(4, 4 + len).toString("utf8"));
      } catch {
        buf = buf.subarray(4 + len);
        continue;
      }
      buf = buf.subarray(4 + len);
      seen.push(m);
      if (m.type === "ping") {
        writeExt({ type: "pong", ts: Date.now() });
      } else if (m.type === "agent-link") {
        if (m.up) linkUps++;
        else linkDrops++;
      } else if (m.type === "cluster-state") {
        clusters.push(m);
      } else if (m.type === "profile-id-conflict") {
        conflicts.push(m);
      } else if (m.type === "host-ping") {
        writeExt({ type: "host-pong", id: m.id });
      } else if (m.type === "call") {
        calls.push(m);
        const fn = replies[m.tool];
        if (fn) {
          const sendRes = () => {
            const out = fn(m);
            if (out && out.__error) {
              writeExt({ id: m.id, type: "result", ok: false, error: out.__error });
            } else {
              writeExt({ id: m.id, type: "result", ok: true, data: out });
            }
          };
          if (delayMs > 0) setTimeout(sendRes, delayMs);
          else sendRes();
        }
      }
    }
  });

  // 扩展冷启动立即发送 hello(role:"extension")
  const hello = { type: "hello", role: "extension", version, bootedAt };
  if (profileId) {
    hello.profileId = profileId;
    hello.runtimeId = runtimeId;
    hello.meta = meta;
  }
  writeExt(hello);

  return {
    p,
    seen,
    calls,
    clusters,
    conflicts,
    writeExt,
    get profileId() { return profileId; },
    get exited() { return exited; },
    get linkUps() { return linkUps; },
    get linkDrops() { return linkDrops; },
    kill() {
      LIVE_PROCS.delete(p);
      try {
        p.kill();
      } catch {}
    },
  };
}

/** 轻量级直连 socket 假 host：精确控制握手、host-ping 响应、冲突轮换、延迟与断开时机 */
function fakeProfileHost(sock, token, opts = {}) {
  let profileId = opts.profileId ?? null;
  const runtimeId = opts.runtimeId ?? (profileId ? `rt-${profileId}` : undefined);
  const version = opts.version || "0.64.0";
  const bootedAt = opts.bootedAt || Date.now();
  let meta = opts.meta ? { ...opts.meta } : {};
  const replies = opts.replies || {};
  const delayMs = opts.delayMs || 0;
  const legacy = !!opts.legacy;
  const skipAutoHello = !!opts.skipAutoHello;
  const answerHostPing = opts.answerHostPing !== false;
  const autoRotateConflict = !!opts.autoRotateConflict;

  const c = net.connect(ep(sock));
  LIVE_SOCKS.add(c);
  c.setEncoding("utf8");

  const seen = [];
  const calls = [];
  const clusters = [];
  const conflicts = [];
  const pings = [];
  const sessionEnds = [];
  const cancels = [];
  let closed = false;
  let closeCount = 0;
  let welcomed = false;
  let greeted = false;
  let buf = "";

  const send = (o) => {
    if (c.destroyed) return false;
    try {
      c.write(JSON.stringify(o) + "\n");
      return true;
    } catch {
      return false;
    }
  };

  const sendExtHello = () => {
    if (legacy) {
      send({ type: "hello", role: "extension", version, bootedAt });
    } else {
      send({ type: "hello", role: "extension", version, bootedAt, profileId, runtimeId, meta });
    }
  };

  c.on("close", () => {
    closed = true;
    closeCount++;
    LIVE_SOCKS.delete(c);
  });
  c.on("error", () => {});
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
      seen.push(m);
      if (m.type === "challenge" && !greeted) {
        greeted = true;
        const cnonce = handshakeNonce();
        const h = {
          type: "hello",
          role: "host",
          pid: opts.pid || 1001,
          nonce: cnonce,
          proof: handshakeProof(token, "client", m.nonce, cnonce),
        };
        if (!legacy && profileId) {
          h.profileId = profileId;
          h.runtimeId = runtimeId;
        }
        send(h);
        continue;
      }
      if (m.type === "welcome") {
        welcomed = true;
        if (!skipAutoHello) sendExtHello();
        continue;
      }
      if (m.type === "host-ping") {
        pings.push(m);
        if (answerHostPing) send({ type: "host-pong", id: m.id });
        continue;
      }
      if (m.type === "profile-id-conflict") {
        conflicts.push(m);
        if (autoRotateConflict && typeof m.suggestedId === "string" && m.suggestedId) {
          profileId = m.suggestedId;
          sendExtHello();
        }
        continue;
      }
      if (m.type === "cluster-state") {
        clusters.push(m);
        continue;
      }
      if (m.type === "session-end") {
        sessionEnds.push(m);
        continue;
      }
      if (m.type === "cancel") {
        cancels.push(m);
        continue;
      }
      if (m.type === "call") {
        calls.push(m);
        const fn = replies[m.tool];
        if (fn) {
          const replyNow = () => {
            const out = fn(m);
            if (out === undefined) return;
            if (out && out.__error) {
              send({ id: m.id, type: "result", ok: false, error: out.__error });
            } else {
              send({ id: m.id, type: "result", ok: true, data: out });
            }
          };
          if (delayMs > 0) setTimeout(replyNow, delayMs);
          else replyNow();
        }
      }
    }
  });

  return {
    c,
    seen,
    calls,
    clusters,
    conflicts,
    pings,
    sessionEnds,
    cancels,
    send,
    sendProfileState(nextMeta) {
      meta = { ...meta, ...nextMeta };
      send({ type: "profile-state", profileId, runtimeId, meta });
    },
    get profileId() { return profileId; },
    get welcomed() { return welcomed; },
    get closed() { return closed; },
    get closeCount() { return closeCount; },
    destroy() {
      LIVE_SOCKS.delete(c);
      try {
        c.destroy();
      } catch {}
    },
  };
}

// =====================================================================
// A1. 2 & 3 个不同 profileId 的 host 同时稳定接入（含真实 host.mjs），零踢出、零抖动
// =====================================================================
section("A1. 2/3 个配置同时稳定连接，零踢出、零抖动");
{
  const box = makeBox("a1");
  const S = startServer(box, "owner");
  await S.init();
  await until(() => sockUp(box.sock));

  const statusReply = (pid, label) => ({
    status: () => ({ connected: true, version: "0.64.0", profileId: pid, label, tabs: [], target: null }),
  });

  // 同时拉起 2 个真实 native-host/host.mjs 进程 + 第 3 个直连配置
  const h1 = spawnRealHost(box, {
    profileId: "p_alpha01",
    meta: { browser: "Chrome 152", label: "工作", note: "公司 SSO", openTabCount: 3, activeSessions: 0, cookieAsks: 0, openHosts: [{ host: "corp.example.com", count: 2 }] },
    replies: statusReply("p_alpha01", "工作"),
  });
  const h2 = spawnRealHost(box, {
    profileId: "p_beta002",
    meta: { browser: "Chrome 152", label: "个人", note: "日常", openTabCount: 2, activeSessions: 0, cookieAsks: 0, openHosts: [{ host: "mail.example.org", count: 1 }] },
    replies: statusReply("p_beta002", "个人"),
  });
  await until(() => h1.linkUps >= 1 && h2.linkUps >= 1, 5000);

  const h3 = fakeProfileHost(box.sock, box.token, {
    profileId: "p_gamma03",
    meta: { browser: "Chrome 152", label: "测试号", note: "", openTabCount: 1, activeSessions: 0, cookieAsks: 0, openHosts: [] },
    replies: statusReply("p_gamma03", "测试号"),
  });
  await until(() => h3.welcomed, 4000);

  // 超过 host.mjs 的 RECONNECT_MS(1000ms)：旧代码单槽互踢会在 1.3s 内来回断连踢出
  await sleep(1300);

  check("A1: 2 个真实 host.mjs 同时在线超过 1.3s 且未发生互踢掉线", !h1.exited && !h2.exited && h1.linkDrops === 0 && h2.linkDrops === 0, JSON.stringify({ h1Drops: h1.linkDrops, h2Drops: h2.linkDrops, h1Ups: h1.linkUps, h2Ups: h2.linkUps }));
  check("A1: 第 3 个配置也稳定保持连接（closeCount===0）", !h3.closed && h3.closeCount === 0, JSON.stringify({ closed: h3.closed, closeCount: h3.closeCount }));

  const st = await S.call("browser_status", {});
  const profs = Array.isArray(st.json?.profiles) ? st.json.profiles : [];
  const ids = profs.map((p) => p?.profileId).sort();
  check("A1: browser_status 返回全部 3 个在线配置", st.ok && ids.join(",") === "p_alpha01,p_beta002,p_gamma03", JSON.stringify({ ok: st.ok, ids, text: st.text.slice(0, 200) }));
  check(
    "A1: 每个配置均带出客观元信息（label / browser）",
    profs.some((p) => p?.profileId === "p_alpha01" && p?.label === "工作") &&
      profs.some((p) => p?.profileId === "p_beta002" && p?.label === "个人"),
    JSON.stringify(profs)
  );

  h1.kill();
  h2.kill();
  h3.destroy();
  S.kill();
}

// =====================================================================
// A2. 单配置断开 / SW 回收 / 重载隔离
// =====================================================================
section("A2. 单配置断开 / SW 回收隔离（在飞调用秒失败不挂 60s，不波及另一配置）");
{
  const box = makeBox("a2");
  const S = startServer(box, "owner");
  await S.init();
  await until(() => sockUp(box.sock));

  // p_a 的 eval_js 永不回包（模拟在飞时 SW 崩溃/重载）
  const hA = fakeProfileHost(box.sock, box.token, {
    profileId: "p_a00001",
    runtimeId: "rt-a-stable",
    meta: { label: "配置A" },
    replies: {
      status: () => ({ connected: true, tabs: [] }),
      new_tab: () => ({ tabId: 10, url: "https://a.test/" }),
    },
  });
  const hB = fakeProfileHost(box.sock, box.token, {
    profileId: "p_b00002",
    runtimeId: "rt-b-stable",
    meta: { label: "配置B" },
    replies: {
      status: () => ({ connected: true, tabs: [] }),
      new_tab: () => ({ tabId: 20, url: "https://b.test/" }),
      eval_js: () => ({ value: "from-B-ok" }),
    },
  });
  await until(() => hA.welcomed && hB.welcomed, 4000);
  await sleep(150);

  // 先让 p_a 拿到一个 tabId 再发起在飞调用，同时在断开瞬间并发调 p_b
  const openA = await S.call("browser_new_tab", { profile: "p_a00001", url: "https://a.test/" });
  const tabA = openA.json?.tabId;
  const inflightStart = Date.now();
  const inflightA = S.call("browser_eval", { tabId: tabA || "p_a00001:10", expression: "hang()" }, null, { timeout: 6000 });
  const arrivedA = await until(() => hA.calls.some((c) => c.tool === "eval_js"), 2500);
  check("A2: 在飞调用确实送到了 p_a", arrivedA, JSON.stringify(hA.calls.map((c) => c.tool)));

  // 立即切断 p_a，同时发一条并发调用给 p_b
  hA.destroy();
  const resB = await S.call("browser_new_tab", { profile: "p_b00002", url: "https://b.test/" });
  let resA = null;
  let errA = null;
  try {
    resA = await inflightA;
  } catch (e) {
    errA = e;
  }
  const failMs = Date.now() - inflightStart;

  check(
    "A2: p_a 断开后在飞调用迅速失败（<3s，绝不挂满 60s）",
    !errA && resA?.isError === true && failMs < 3000,
    JSON.stringify({ failMs, errA: errA?.message, isError: resA?.isError, text: resA?.text?.slice(0, 180) })
  );
  check(
    "A2: p_a 断开时绝不把它的调用误转给 p_b",
    !hB.calls.some((c) => c.tool === "eval_js"),
    JSON.stringify(hB.calls.map((c) => c.tool))
  );
  check("A2: 并发期间 p_b 100% 正常且零断连", resB.ok && !hB.closed && hB.closeCount === 0, JSON.stringify({ ok: resB.ok, closed: hB.closed, text: resB.text?.slice(0, 160) }));

  // SW 回收重连：同 (profileId, runtimeId) 回来，不打扰 p_b 且 p_a 立即恢复
  const hA2 = fakeProfileHost(box.sock, box.token, {
    profileId: "p_a00001",
    runtimeId: "rt-a-stable",
    meta: { label: "配置A" },
    replies: {
      status: () => ({ connected: true, tabs: [] }),
      new_tab: () => ({ tabId: 11, url: "https://a.test/reconnected" }),
    },
  });
  await until(() => hA2.welcomed, 4000);
  await sleep(150);
  const afterA = await S.call("browser_new_tab", { profile: "p_a00001", url: "https://a.test/reconnected" });
  check("A2: p_a 同 ID 重连后立刻恢复且仍零影响 p_b", afterA.ok && !hB.closed && hA2.calls.some((c) => c.tool === "new_tab"), JSON.stringify({ afterA: afterA.json || afterA.text, bClosed: hB.closed }));

  hA2.destroy();
  hB.destroy();
  S.kill();
}

// =====================================================================
// A3. 克隆 profile 目录导致相同 profileId 并发冲突 → 活体探针 + profile-id-conflict 自愈
// =====================================================================
section("A3. 克隆 profile 冲突自愈（profile-id-conflict，老连接不踢、新连接轮换共存）");
{
  const box = makeBox("a3");
  const S = startServer(box, "owner");
  await S.init();
  await until(() => sockUp(box.sock));

  const orig = fakeProfileHost(box.sock, box.token, {
    profileId: "p_clone01",
    runtimeId: "rt-orig-alive",
    answerHostPing: true,
    meta: { label: "原配置" },
    replies: { status: () => ({ connected: true, tabs: [] }) },
  });
  await until(() => orig.welcomed, 4000);
  await sleep(150);

  // 克隆体携带相同 profileId 但不同 runtimeId 连入
  const clone = fakeProfileHost(box.sock, box.token, {
    profileId: "p_clone01",
    runtimeId: "rt-clone-new",
    autoRotateConflict: true,
    meta: { label: "克隆配置" },
    replies: { status: () => ({ connected: true, tabs: [] }) },
  });
  await until(() => clone.conflicts.length >= 1, 4000);
  await sleep(300);

  const conflict = clone.conflicts[0];
  check("A3: owner 向老连接发了 host-ping 探活且未踢掉老连接", orig.pings.length >= 1 && !orig.closed && orig.closeCount === 0, JSON.stringify({ pings: orig.pings.length, closed: orig.closed }));
  check(
    "A3: owner 向后来的克隆连接下发 profile-id-conflict + 合法 suggestedId",
    conflict?.profileId === "p_clone01" && /^[a-z][a-z0-9_-]{1,31}$/.test(String(conflict?.suggestedId || "")) && conflict.suggestedId !== "p_clone01",
    JSON.stringify(conflict)
  );
  const st = await S.call("browser_status", {});
  const ids = (Array.isArray(st.json?.profiles) ? st.json.profiles : []).map((p) => p?.profileId);
  check(
    "A3: 克隆连接轮换 ID 后与原配置同时共存（2 个不同 profileId）",
    ids.length === 2 && ids.includes("p_clone01") && ids.includes(conflict?.suggestedId) && !orig.closed && !clone.closed,
    JSON.stringify({ ids, suggestedId: conflict?.suggestedId })
  );

  // 反证：如果老连接已假死不回 host-ping，新连接（不同 runtimeId）应在探活超时后直接接替，不发 conflict
  const dead = fakeProfileHost(box.sock, box.token, {
    profileId: "p_dead01",
    runtimeId: "rt-dead-1",
    answerHostPing: false,
    meta: { label: "假死配置" },
    replies: { status: () => ({ connected: true, tabs: [] }) },
  });
  await until(() => dead.welcomed, 4000);
  await sleep(150);
  const replacer = fakeProfileHost(box.sock, box.token, {
    profileId: "p_dead01",
    runtimeId: "rt-fresh-2",
    answerHostPing: true,
    meta: { label: "重启后配置" },
    replies: {
      status: () => ({ connected: true, tabs: [] }),
      new_tab: () => ({ tabId: 33, url: "https://fresh.test/" }),
    },
  });
  await sleep(700);
  const rRep = await S.call("browser_new_tab", { profile: "p_dead01", url: "https://fresh.test/" });
  check(
    "A3: 老连接不回 host-ping（假死）时经探活超时后直接干净替换，不误发 profile-id-conflict",
    dead.pings.length >= 1 && replacer.conflicts.length === 0 && rRep.ok && replacer.calls.some((c) => c.tool === "new_tab"),
    JSON.stringify({ deadPings: dead.pings.length, conflicts: replacer.conflicts, ok: rRep.ok, replacerCalls: replacer.calls.length })
  );

  orig.destroy();
  clone.destroy();
  dead.destroy();
  replacer.destroy();
  S.kill();
}

// =====================================================================
// A4. 版本让位（yield）下 2 个真实 host.mjs 自动重连到新主并零踢出
// =====================================================================
section("A4. 版本让位（yield）下 2 个配置自动重连到新主");
{
  const box = makeBox("a4");
  const O = startServer(box, "old-owner", { STAGEFINCH_FAKE_VERSION: "0.64.0" });
  await O.init();
  await until(() => sockUp(box.sock));

  const h1 = spawnRealHost(box, {
    profileId: "p_yield01",
    meta: { label: "让位甲" },
    replies: {
      status: () => ({ connected: true, tabs: [] }),
      new_tab: () => ({ tabId: 1, url: "https://y1.test/" }),
    },
  });
  const h2 = spawnRealHost(box, {
    profileId: "p_yield02",
    meta: { label: "让位乙" },
    replies: {
      status: () => ({ connected: true, tabs: [] }),
      new_tab: () => ({ tabId: 1, url: "https://y2.test/" }),
    },
  });
  await until(async () => {
    const r = await O.call("browser_status", {});
    return Array.isArray(r.json?.profiles) && r.json.profiles.length === 2;
  }, 5000);

  // 新版本 peer 连入，触发老主让位
  const N = startServer(box, "new-owner", { STAGEFINCH_FAKE_VERSION: "0.65.0" });
  await N.init();
  const handedOff = await until(() => /桥接让位/.test(O.stderrText()) && /正在接管/.test(N.stderrText()), 6000);
  check("A4: 老主识别新版本并完成让位交接", handedOff, JSON.stringify({ old: O.stderrText().slice(-160), next: N.stderrText().slice(-160) }));

  const bothBack = await until(async () => {
    const r = await N.call("browser_status", {});
    const ids = (Array.isArray(r.json?.profiles) ? r.json.profiles : []).map((p) => p?.profileId);
    return ids.includes("p_yield01") && ids.includes("p_yield02");
  }, 8000, 200);
  check("A4: 让位后 2 个真实 host.mjs 自动重连到新主并完整恢复 2 个配置", bothBack);

  const [r1, r2] = await Promise.all([
    N.call("browser_new_tab", { profile: "p_yield01", url: "https://y1.test/" }),
    N.call("browser_new_tab", { profile: "p_yield02", url: "https://y2.test/" }),
  ]);
  check("A4: 新主接管后两配置各自正常路由", r1.ok && r2.ok && r1.json?.tabId === "p_yield01:1" && r2.json?.tabId === "p_yield02:1", JSON.stringify([r1.json || r1.text, r2.json || r2.text]));

  h1.kill();
  h2.kill();
  O.kill();
  N.kill();
}

// =====================================================================
// A4b. 滑动窗口让位冷却（防永久锁死） + host 闪断退避/日志折叠/握手后 agent-link
// =====================================================================
section("A4b. 滑动窗口让位冷却 + host 闪断退避与握手后 agent-link");
{
  const box = makeBox("a4b-yield");
  const O = startServer(box, "old-win", {
    STAGEFINCH_FAKE_VERSION: "0.64.0",
    STAGEFINCH_TEST_YIELD_COOLDOWN_MS: "3200",
  });
  await O.init();
  await until(() => sockUp(box.sock));

  const yieldCount = () => (O.stderrText().match(/桥接让位/g) || []).length;
  for (let i = 1; i <= 3; i++) {
    const P = startServer(box, `new-${i}`, { STAGEFINCH_FAKE_VERSION: "0.65.0" });
    await P.init();
    await until(() => yieldCount() >= i && /正在接管/.test(P.stderrText()), 6000);
    await until(() => sockUp(box.sock), 4000);
    P.kill();
    await sleep(120);
    await until(() => sockUp(box.sock), 5000);
  }
  check("A4b: 30s 窗口内前 3 次版本让位均正常完成", yieldCount() === 3, `yieldCount=${yieldCount()}`);

  // 窗口未冷却前第 4 次连入必须被限流，防止乒乓
  const Pburst = startServer(box, "new-burst", { STAGEFINCH_FAKE_VERSION: "0.65.0" });
  await Pburst.init();
  await sleep(450);
  check(
    "A4b: 冷却窗口内第 4 次新版本接入不触发让位（保留防乒乓上限）",
    yieldCount() === 3 && !/正在接管/.test(Pburst.stderrText()),
    JSON.stringify({ yieldCount: yieldCount(), pStderr: Pburst.stderrText().slice(-160) })
  );
  Pburst.kill();

  // 等过静默冷却窗口后再次连入新版本：计数清零，可再次让位（不再永久锁死）
  await sleep(3400);
  const Pafter = startServer(box, "new-after", { STAGEFINCH_FAKE_VERSION: "0.65.0" });
  await Pafter.init();
  const yieldedAfterCooldown = await until(() => yieldCount() === 4 && /正在接管/.test(Pafter.stderrText()), 6000);
  check(
    "A4b: 冷却窗口过后第 4+ 次版本让位恢复生效（无永久锁死）",
    yieldedAfterCooldown,
    JSON.stringify({ yieldCount: yieldCount(), pStderr: Pafter.stderrText().slice(-160) })
  );
  Pafter.kill();
  O.kill();
}

{
  // 子测试 1：握手未完成（未发 welcome）即被断开时，host 绝不误发 agent-link:true
  const boxPre = makeBox("a4b-prehs");
  const preSrv = net.createServer((c) => {
    const snonce = handshakeNonce();
    let buf = "";
    c.setEncoding("utf8");
    c.on("data", (d) => {
      buf += d;
      if (buf.includes("\n")) {
        // 故意不发 welcome 直接关闭
        c.destroy();
      }
    });
    c.on("error", () => {});
    c.write(JSON.stringify({ type: "challenge", v: 1, nonce: snonce }) + "\n");
  });
  await new Promise((res) => preSrv.listen(ep(boxPre.sock), res));
  const hPre = spawnRealHost(boxPre, { profileId: "p_prehs1" });
  await sleep(350);
  check("A4b: 握手未发 welcome 即断开时，host 不误发 agent-link:true", hPre.linkUps === 0, JSON.stringify({ linkUps: hPre.linkUps, linkDrops: hPre.linkDrops }));
  hPre.kill();
  preSrv.close();

  // 子测试 2：welcome 后 10ms 立即踢出（模拟老版本互踢），验证退避 1s->2s->3s 生效且 host.log 零刷屏、稳定 1.5s 后才复位
  const boxEv = makeBox("a4b-backoff");
  const evictTimes = [];
  let stopEvicting = false;
  const activeEvConns = new Set();
  const evSrv = net.createServer((c) => {
    activeEvConns.add(c);
    c.on("close", () => activeEvConns.delete(c));
    c.on("error", () => {});
    const snonce = handshakeNonce();
    let buf = "";
    let authed = false;
    c.setEncoding("utf8");
    c.on("data", (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (!authed && msg.type === "hello" && msg.role === "host") {
          authed = true;
          c.write(JSON.stringify({ type: "welcome", proof: handshakeProof(boxEv.token, "server", snonce, msg.nonce || "") }) + "\n");
          evictTimes.push(Date.now());
          if (!stopEvicting) {
            setTimeout(() => { try { c.destroy(); } catch {} }, 12);
          }
        }
      }
    });
    c.write(JSON.stringify({ type: "challenge", v: 1, nonce: snonce }) + "\n");
  });
  await new Promise((res) => evSrv.listen(ep(boxEv.sock), res));
  const hEv = spawnRealHost(boxEv, { profileId: "p_evict1" });

  await until(() => evictTimes.length >= 3, 7000);
  const gap1 = evictTimes[1] - evictTimes[0];
  const gap2 = evictTimes[2] - evictTimes[1];
  const hostLogPath = path.join(boxEv.home, ".stagefinch", "host.log");
  const logMid = fs.existsSync(hostLogPath) ? fs.readFileSync(hostLogPath, "utf8") : "";
  const dropLinesMid = (logMid.match(/与 agent 断开/g) || []).length;
  const connLinesMid = (logMid.match(/已连上 agent/g) || []).length;

  check(
    "A4b: welcome 后立即被踢时，重连退避不被 welcome 提前清零（gap1~1s, gap2~2s）",
    gap1 >= 800 && gap2 >= 1650 && gap2 > gap1 + 400,
    JSON.stringify({ gap1, gap2, evictTimes })
  );
  check(
    "A4b: 连续闪断 3 次期间 host.log 折叠去重且不刷「已连上 agent」",
    dropLinesMid === 1 && connLinesMid === 1 && !logMid.includes("又重复了"),
    JSON.stringify({ dropLinesMid, connLinesMid, logMid })
  );

  // 第 4 次保持稳定 >= 1500ms：应冲刷重复计数并复位退避
  stopEvicting = true;
  await until(() => evictTimes.length >= 4, 5000);
  await sleep(1700);
  const logAfter = fs.existsSync(hostLogPath) ? fs.readFileSync(hostLogPath, "utf8") : "";
  check(
    "A4b: 稳定保持超过 1.5s 后才冲刷重复断开计数并恢复连接日志",
    /（上一条「closed」又重复了 2 次）/.test(logAfter) && (logAfter.match(/已连上 agent/g) || []).length === 2,
    logAfter
  );

  hEv.kill();
  for (const c of activeEvConns) { try { c.destroy(); } catch {} }
  evSrv.close();
}

// =====================================================================
// B1. Owner + Peer + subagent 跨配置真并发：零串台、零队头阻塞
// =====================================================================
section("B1. 主从 + subagent 跨配置并发：零串台、快配置不被慢配置阻塞");
{
  const box = makeBox("b1");
  const O = startServer(box, "owner");
  await O.init();
  await until(() => sockUp(box.sock));
  const P = startServer(box, "peer");
  await P.init();
  await sleep(500);

  const hSlow = fakeProfileHost(box.sock, box.token, {
    profileId: "p_slow01",
    delayMs: 260,
    meta: { label: "慢配置" },
    replies: {
      status: () => ({ connected: true, tabs: [] }),
      new_tab: (m) => ({ tabId: 5, url: m.args?.url, who: "slow", session: m.session }),
    },
  });
  const hFast = fakeProfileHost(box.sock, box.token, {
    profileId: "p_fast02",
    delayMs: 15,
    meta: { label: "快配置" },
    replies: {
      status: () => ({ connected: true, tabs: [] }),
      new_tab: (m) => ({ tabId: 5, url: m.args?.url, who: "fast", session: m.session }),
    },
  });
  await until(() => hSlow.welcomed && hFast.welcomed, 4000);
  await sleep(150);

  const finishOrder = [];
  const track = (tag, promise) => promise.then((v) => { finishOrder.push(tag); return v; });
  const [oSlow, oFast, pSlow, pFast] = await Promise.all([
    track("oSlow", O.call("browser_new_tab", { profile: "p_slow01", url: "https://slow.test/owner" })),
    track("oFast", O.call("browser_new_tab", { profile: "p_fast02", url: "https://fast.test/sub1" }, { session_id: "sub-fast-1" })),
    track("pSlow", P.call("browser_new_tab", { profile: "p_slow01", url: "https://slow.test/peer" })),
    track("pFast", P.call("browser_new_tab", { profile: "p_fast02", url: "https://fast.test/sub2" }, { session_id: "sub-fast-2" })),
  ]);

  check(
    "B1: 4 路并发（主+从+双 subagent）全部成功且返回值与目标配置 100% 匹配",
    oSlow.ok && oFast.ok && pSlow.ok && pFast.ok &&
      oSlow.json?.who === "slow" && pSlow.json?.who === "slow" &&
      oFast.json?.who === "fast" && pFast.json?.who === "fast" &&
      oSlow.json?.url === "https://slow.test/owner" &&
      pFast.json?.url === "https://fast.test/sub2",
    JSON.stringify([oSlow.json || oSlow.text, oFast.json || oFast.text, pSlow.json || pSlow.text, pFast.json || pFast.text])
  );
  const slowNewTabs = hSlow.calls.filter((c) => c.tool === "new_tab");
  const fastNewTabs = hFast.calls.filter((c) => c.tool === "new_tab");
  check(
    "B1: 两个 host 只收到各自对应的 2 帧（零串台）",
    slowNewTabs.length === 2 &&
      fastNewTabs.length === 2 &&
      slowNewTabs.every((c) => String(c.args?.url || "").includes("slow.test")) &&
      fastNewTabs.every((c) => String(c.args?.url || "").includes("fast.test")),
    JSON.stringify({ slow: hSlow.calls.map((c) => c.args), fast: hFast.calls.map((c) => c.args) })
  );
  // 确定性顺序断言（非墙钟比例）：两个 fast 调用必须都在 slow 之前落袋，证明无跨配置队头阻塞
  check(
    "B1: 快配置两条调用均早于慢配置返回（零跨配置队头阻塞）",
    finishOrder.slice(0, 2).every((t) => t.endsWith("Fast")),
    JSON.stringify(finishOrder)
  );

  hSlow.destroy();
  hFast.destroy();
  P.kill();
  O.kill();
}

// =====================================================================
// B2. 相同数字 tabId:1 零碰撞 + session-end 定向 + 1→2 热插拔连续性 + trace profileId
// =====================================================================
section("B2. 同数字 tabId:1 零碰撞、冲突拦截、session-end 定向与 1→2 热插拔连续性");
{
  const box = makeBox("b2");
  const O = startServer(box, "owner");
  await O.init();
  await until(() => sockUp(box.sock));
  const P = startServer(box, "peer");
  await P.init();
  await sleep(500);

  const hW = fakeProfileHost(box.sock, box.token, {
    profileId: "p_work01",
    meta: { label: "Work" },
    replies: {
      status: () => ({ connected: true, target: { tabId: 1, url: "https://work.test/1", title: "Work" }, tabs: [{ tabId: 1, url: "https://work.test/1", title: "Work" }] }),
      new_tab: () => ({ tabId: 1, url: "https://work.test/1", title: "Work" }),
      read_page: (m) => ({ tabId: m.args?.tabId, url: "https://work.test/1", title: "Work", text: "WORK_BODY" }),
    },
  });
  const hP = fakeProfileHost(box.sock, box.token, {
    profileId: "p_pers02",
    meta: { label: "Personal" },
    replies: {
      status: () => ({ connected: true, target: { tabId: 1, url: "https://personal.test/1", title: "Personal" }, tabs: [{ tabId: 1, url: "https://personal.test/1", title: "Personal" }] }),
      new_tab: () => ({ tabId: 1, url: "https://personal.test/1", title: "Personal" }),
      read_page: (m) => ({ tabId: m.args?.tabId, url: "https://personal.test/1", title: "Personal", text: "PERSONAL_BODY" }),
    },
  });
  await until(() => hW.welcomed && hP.welcomed, 4000);
  await sleep(150);

  const [tabW, tabP] = await Promise.all([
    O.call("browser_new_tab", { profile: "p_work01", url: "https://work.test/1" }),
    P.call("browser_new_tab", { profile: "p_pers02", url: "https://personal.test/1" }),
  ]);
  check("B2: 两配置均返回数字 1 时，MCP 出口按边界限定为 p_work01:1 与 p_pers02:1", tabW.json?.tabId === "p_work01:1" && tabP.json?.tabId === "p_pers02:1", JSON.stringify([tabW.json, tabP.json]));

  // 用复合 tabId 操作（不传 profile）：必须精准路由并剥离前缀为整数 tabId:1 传给扩展
  const [rpW, rpP] = await Promise.all([
    O.call("browser_read_page", { tabId: "p_work01:1" }),
    P.call("browser_read_page", { tabId: "p_pers02:1" }),
  ]);
  const callW = hW.calls.find((c) => c.tool === "read_page");
  const callP = hP.calls.find((c) => c.tool === "read_page");
  check(
    "B2: 复合 tabId 精准路由到各自配置且内容互不串台",
    rpW.ok && rpP.ok && rpW.json?.text === "WORK_BODY" && rpP.json?.text === "PERSONAL_BODY",
    JSON.stringify([rpW.json || rpW.text, rpP.json || rpP.text])
  );
  check(
    "B2: 入站剥离复合前缀还原整数 tabId:1 并剥离 profile 参数后再进扩展",
    callW?.args?.tabId === 1 && callW?.args?.profile === undefined && callP?.args?.tabId === 1 && callP?.args?.profile === undefined,
    JSON.stringify({ callW: callW?.args, callP: callP?.args })
  );

  // 显式 profile 与复合 tabId 冲突 → 必须 fail-closed 且 0 帧下发
  const wBefore = hW.calls.length;
  const pBefore = hP.calls.length;
  const conflictCall = await O.call("browser_navigate", { profile: "p_pers02", tabId: "p_work01:1", url: "https://x.test/" });
  check(
    "B2: args.profile 与复合 tabId 指向不同配置时 fail-closed 且 0 帧下发",
    conflictCall.isError && !/需要数字/.test(conflictCall.text) && hW.calls.length === wBefore && hP.calls.length === pBefore,
    JSON.stringify({ isError: conflictCall.isError, text: conflictCall.text.slice(0, 180) })
  );

  // trace 留痕带 profileId
  const trFiles = fs.readdirSync(O.traceDir).filter((f) => f.endsWith(".jsonl"));
  const trSteps = trFiles
    .flatMap((f) => fs.readFileSync(path.join(O.traceDir, f), "utf8").trim().split("\n").filter(Boolean))
    .map((l) => JSON.parse(l))
    .filter((r) => typeof r.tool === "string");
  check("B2: trace 留痕记录目标 profileId", trSteps.some((r) => r.profileId === "p_work01"), JSON.stringify(trSteps.slice(-2)));

  // Peer（只操作过 p_pers02）退出时，session-end 只能发给 p_pers02，不能误发给 p_work01
  P.kill();
  await until(() => hP.sessionEnds.length >= 1, 3000);
  await sleep(200);
  check(
    "B2: session-end 仅定向发给该会话碰过的配置（两配置均存活，p_pers02 收到，p_work01 为 0）",
    !hW.closed &&
      !hP.closed &&
      hP.sessionEnds.some((m) => String(m.session || "").includes("mp-peer")) &&
      !hW.sessionEnds.some((m) => String(m.session || "").includes("mp-peer")),
    JSON.stringify({ wClosed: hW.closed, pClosed: hP.closed, wEnds: hW.sessionEnds, pEnds: hP.sessionEnds })
  );

  hW.destroy();
  hP.destroy();
  O.kill();
}

// B2b: 活体 1 → 2 热插拔连续性（单配置期持有的纯数字 tabId 在第二个配置连入后仍可操作）
{
  const box = makeBox("b2-hotplug");
  const O = startServer(box, "owner");
  await O.init();
  await until(() => sockUp(box.sock));

  const h1 = fakeProfileHost(box.sock, box.token, {
    profileId: "p_hot001",
    meta: { label: "先开配置" },
    replies: {
      status: () => ({ connected: true, tabs: [{ tabId: 7, url: "https://hot1.test/" }] }),
      new_tab: () => ({ tabId: 7, url: "https://hot1.test/" }),
      read_page: (m) => ({ tabId: m.args?.tabId, url: "https://hot1.test/", text: "HOT1_OK" }),
    },
  });
  await until(() => h1.welcomed, 4000);
  await sleep(150);

  const opened = await O.call("browser_new_tab", { url: "https://hot1.test/" });
  check("B2b: 单配置期 new_tab 返回原生数字 tabId:7", opened.ok && opened.json?.tabId === 7, JSON.stringify(opened.json || opened.text));

  // 热插拔第二个配置上线
  const h2 = fakeProfileHost(box.sock, box.token, {
    profileId: "p_hot002",
    meta: { label: "后插配置" },
    replies: {
      status: () => ({ connected: true, tabs: [] }),
      read_page: () => ({ tabId: 7, url: "https://hot2.test/", text: "WRONG_PROFILE" }),
    },
  });
  await until(() => h2.welcomed, 4000);
  await sleep(150);

  const readOld = await O.call("browser_read_page", { tabId: 7 });
  check(
    "B2b: 第二个配置热插拔上线后，原会话用既有数字 tabId:7 仍精准路由到 p_hot001（0 帧落 p_hot002）",
    readOld.ok && readOld.json?.text === "HOT1_OK" && h2.calls.filter((c) => c.tool === "read_page").length === 0,
    JSON.stringify({ ok: readOld.ok, json: readOld.json || readOld.text, h2Calls: h2.calls })
  );

  h1.destroy();
  h2.destroy();
  O.kill();
}

function writeConfigRaw(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(obj, null, 2));
}

// =====================================================================
// C1. 统一 profiles[] 线索：1 配置隐藏 openHosts，2+ 配置默认附带并标 _fromPage，shareHostHints:false 抑制
// =====================================================================
section("C1. 统一 profiles[] 客观线索、openHosts 开关与 _fromPage 溯源");
{
  const box = makeBox("c1");
  // config.json 里存的 label/note 是真源，应覆盖 SW 本地缓存
  writeConfigRaw(path.join(box.dir, "config.json"), {
    version: 1,
    tools: { profile: "full", disable: [], enable: [] },
    chromeProfiles: {
      defaultId: null,
      shareHostHints: true,
      profiles: { p_c1a: { label: "真源工作名", note: "来自 config.json" } },
    },
  });
  const S = startServer(box, "owner");
  await S.init();
  await until(() => sockUp(box.sock));

  const hA = fakeProfileHost(box.sock, box.token, {
    profileId: "p_c1a",
    meta: {
      browser: "Chrome 152",
      label: "本地旧名",
      note: "本地旧备注",
      openTabCount: 2,
      activeSessions: 0,
      cookieAsks: 0,
      openHosts: [{ host: "sso.corp.example", count: 2 }],
    },
    replies: { status: () => ({ connected: true, tabs: [], target: null }) },
  });
  await until(() => hA.welcomed, 4000);
  await sleep(150);

  const st1 = await S.call("browser_status", {});
  const p1 = Array.isArray(st1.json?.profiles) ? st1.json.profiles : [];
  check(
    "C1: 单配置时 browser_status 返回 1 项 profiles[] 且省略 openHosts（不额外暴露主机线索）",
    st1.ok && p1.length === 1 && p1[0]?.profileId === "p_c1a" && p1[0]?.openHosts === undefined,
    JSON.stringify(p1)
  );
  check(
    "C1: config.json 中 chromeProfiles.profiles[id] 的 label/note 覆盖 SW 本地缓存",
    p1[0]?.label === "真源工作名" && p1[0]?.note === "来自 config.json",
    JSON.stringify(p1[0])
  );

  // 连上第二个配置
  const hB = fakeProfileHost(box.sock, box.token, {
    profileId: "p_c1b",
    meta: {
      browser: "Chrome 152",
      label: "个人号",
      note: "生活",
      openTabCount: 3,
      activeSessions: 1,
      cookieAsks: 0,
      openHosts: [{ host: "shop.example.org", count: 3 }],
    },
    replies: { status: () => ({ connected: true, tabs: [], target: null }) },
  });
  await until(() => hB.welcomed, 4000);
  await sleep(150);

  const st2 = await S.call("browser_status", {});
  const p2 = Array.isArray(st2.json?.profiles) ? st2.json.profiles : [];
  const p2A = p2.find((x) => x?.profileId === "p_c1a");
  const p2B = p2.find((x) => x?.profileId === "p_c1b");
  const fromPage = Array.isArray(st2.json?._fromPage) ? st2.json._fromPage : [];
  check(
    "C1: >=2 配置在线且 shareHostHints 默认 true 时附带 openHosts 并在 _fromPage 标注来源",
    p2.length === 2 &&
      Array.isArray(p2A?.openHosts) && p2A.openHosts.some((x) => x.host === "sso.corp.example") &&
      Array.isArray(p2B?.openHosts) && p2B.openHosts.some((x) => x.host === "shop.example.org") &&
      (fromPage.includes("profiles") || fromPage.includes("openHosts")),
    JSON.stringify({ p2, _fromPage: st2.json?._fromPage })
  );

  // 热更新 shareHostHints: false → openHosts 必须被抑制
  writeConfigRaw(path.join(box.dir, "config.json"), {
    version: 1,
    tools: { profile: "full", disable: [], enable: [] },
    chromeProfiles: {
      defaultId: null,
      shareHostHints: false,
      profiles: { p_c1a: { label: "真源工作名", note: "来自 config.json" } },
    },
  });
  const suppressed = await until(async () => {
    const r = await S.call("browser_status", {});
    const arr = Array.isArray(r.json?.profiles) ? r.json.profiles : [];
    return arr.length === 2 && arr.every((x) => x.openHosts === undefined);
  }, 4000, 150);
  check("C1: shareHostHints:false 热更新生效后，多配置 browser_status 不再暴露 openHosts", suppressed);

  hA.destroy();
  hB.destroy();
  S.kill();
}

// =====================================================================
// C2. 歧义拦截 + 显式 ID/唯一标签 + 重复标签拦截 + STAGEFINCH_CHROME_PROFILE + defaultId
// =====================================================================
section("C2. 歧义 fail-closed、显式路由、重复标签拦截、环境变量与默认配置");
{
  const box = makeBox("c2");
  const O = startServer(box, "owner");
  await O.init();
  await until(() => sockUp(box.sock));

  const hW = fakeProfileHost(box.sock, box.token, {
    profileId: "p_work01",
    meta: { label: "Work", note: "公司" },
    replies: {
      status: () => ({ connected: true, tabs: [] }),
      tabs_list: () => ({ count: 1, tabs: [{ tabId: 1, url: "https://work.test/" }] }),
      new_tab: () => ({ tabId: 1, url: "https://work.test/new" }),
    },
  });
  const hP = fakeProfileHost(box.sock, box.token, {
    profileId: "p_pers02",
    meta: { label: "Personal", note: "个人" },
    replies: {
      status: () => ({ connected: true, tabs: [] }),
      tabs_list: () => ({ count: 1, tabs: [{ tabId: 1, url: "https://pers.test/" }] }),
      new_tab: () => ({ tabId: 1, url: "https://pers.test/new" }),
    },
  });
  await until(() => hW.welcomed && hP.welcomed, 4000);
  await sleep(150);

  // 未绑、无默认、无显式 profile：browser_status 照常成功，其余工具（含 tabs_list）fail-closed 且 0 帧下发
  const stAmb = await O.call("browser_status", {});
  check("C2: 歧义态 browser_status 永不报错，返回全部候选", stAmb.ok && Array.isArray(stAmb.json?.profiles) && stAmb.json.profiles.length === 2, stAmb.text.slice(0, 200));

  const w0 = hW.calls.length;
  const p0 = hP.calls.length;
  const ambTabs = await O.call("browser_tabs_list", {});
  const ambOpen = await O.call("browser_new_tab", { url: "https://example.com/" });
  check(
    "C2: 歧义态下 browser_tabs_list 与 browser_new_tab 均 fail-closed、列出候选且 0 帧下发",
    ambTabs.isError &&
      ambOpen.isError &&
      ambOpen.text.includes("p_work01") &&
      ambOpen.text.includes("p_pers02") &&
      hW.calls.length === w0 &&
      hP.calls.length === p0,
    JSON.stringify({ ambTabs: ambTabs.text.slice(0, 150), ambOpen: ambOpen.text.slice(0, 150), wCalls: hW.calls.length - w0, pCalls: hP.calls.length - p0 })
  );

  // 显式按唯一标签（大小写不敏感）双向精确路由到 p_work01 与 p_pers02
  const wL0 = hW.calls.filter((c) => c.tool === "tabs_list").length;
  const pL0 = hP.calls.filter((c) => c.tool === "tabs_list").length;
  const byLabelW = await O.call("browser_tabs_list", { profile: "work" });
  const wL1 = hW.calls.filter((c) => c.tool === "tabs_list").length;
  const pL1 = hP.calls.filter((c) => c.tool === "tabs_list").length;
  const byLabelP = await O.call("browser_tabs_list", { profile: "personal" });
  const wL2 = hW.calls.filter((c) => c.tool === "tabs_list").length;
  const pL2 = hP.calls.filter((c) => c.tool === "tabs_list").length;
  check(
    "C2: 显式 profile 按大小写不敏感唯一 label 双向精确路由到 p_work01 与 p_pers02",
    byLabelW.ok && byLabelP.ok && wL1 === wL0 + 1 && pL1 === pL0 && wL2 === wL1 && pL2 === pL1 + 1,
    JSON.stringify({ wDelta: [wL1 - wL0, wL2 - wL1], pDelta: [pL1 - pL0, pL2 - pL1] })
  );

  // STAGEFINCH_CHROME_PROFILE 环境变量钉死（从会话）
  const Penv = startServer(box, "peer-env", { STAGEFINCH_CHROME_PROFILE: "p_work01" });
  await Penv.init();
  await sleep(400);
  const wEnv0 = hW.calls.filter((c) => c.tool === "tabs_list").length;
  const byEnv = await Penv.call("browser_tabs_list", {});
  check("C2: STAGEFINCH_CHROME_PROFILE 钉死目标配置（无需传 profile）", byEnv.ok && hW.calls.filter((c) => c.tool === "tabs_list").length === wEnv0 + 1, JSON.stringify(byEnv.json || byEnv.text));
  Penv.kill();

  // config.json chromeProfiles.defaultId 路由（新从会话无绑定、无 env）
  writeConfigRaw(path.join(box.dir, "config.json"), {
    version: 1,
    tools: { profile: "full", disable: [], enable: [] },
    chromeProfiles: { defaultId: "p_pers02", shareHostHints: true, profiles: {} },
  });
  await sleep(300);
  const Pdef = startServer(box, "peer-def");
  await Pdef.init();
  await sleep(400);
  const pBeforeDef = hP.calls.length;
  const byDef = await Pdef.call("browser_new_tab", { url: "https://def.test/" });
  check("C2: config.json chromeProfiles.defaultId 确定性路由到 p_pers02", byDef.ok && hP.calls.length > pBeforeDef && byDef.json?.tabId === "p_pers02:1", JSON.stringify(byDef.json || byDef.text));
  Pdef.kill();

  // 重复 label：两个配置同名 "Work" 时按 "Work" 指定必须 fail-closed 且 0 帧下发
  const hDup = fakeProfileHost(box.sock, box.token, {
    profileId: "p_work03",
    meta: { label: "Work" },
    replies: { status: () => ({ connected: true, tabs: [] }), tabs_list: () => ({ count: 0, tabs: [] }) },
  });
  await until(() => hDup.welcomed, 4000);
  await sleep(150);
  const wDup0 = hW.calls.length;
  const dup0 = hDup.calls.length;
  const dupRes = await O.call("browser_tabs_list", { profile: "Work" });
  check(
    "C2: 两个配置重名 label:'Work' 时按 label 指定 fail-closed 且 0 帧下发",
    dupRes.isError && hW.calls.length === wDup0 && hDup.calls.length === dup0,
    JSON.stringify({ isError: dupRes.isError, text: dupRes.text.slice(0, 180) })
  );

  hDup.destroy();
  hW.destroy();
  hP.destroy();
  O.kill();
}

// =====================================================================
// C3. 目标断开 fail-closed + 1A 离线默认配置 fail-closed + 未知配置 + CDP_MODE 显式 profile 拦截
// =====================================================================
section("C3. 目标断开零回退、1A 离线默认配置 fail-closed、未知配置与 CDP_MODE 拦截");
{
  const box = makeBox("c3");
  const O = startServer(box, "owner");
  await O.init();
  await until(() => sockUp(box.sock));

  const hA = fakeProfileHost(box.sock, box.token, {
    profileId: "p_ca0001",
    meta: { label: "甲号" },
    replies: {
      status: () => ({ connected: true, tabs: [] }),
      new_tab: () => ({ tabId: 1, url: "https://a.test/" }),
      tabs_list: () => ({ count: 1, tabs: [{ tabId: 1, url: "https://a.test/" }] }),
    },
  });
  const hB = fakeProfileHost(box.sock, box.token, {
    profileId: "p_cb0002",
    meta: { label: "乙号" },
    replies: {
      status: () => ({ connected: true, tabs: [] }),
      new_tab: () => ({ tabId: 1, url: "https://b.test/" }),
      tabs_list: () => ({ count: 1, tabs: [{ tabId: 1, url: "https://b.test/" }] }),
    },
  });
  await until(() => hA.welcomed && hB.welcomed, 4000);
  await sleep(150);

  // 1) 未知 profile：立刻 fail-closed（不等 4s 宽限），0 帧下发
  const tUnk = Date.now();
  const a0 = hA.calls.length;
  const b0 = hB.calls.length;
  const unk = await O.call("browser_new_tab", { profile: "p_unknown99", url: "https://x.test/" });
  const unkMs = Date.now() - tUnk;
  check(
    "C3: 未知 profile 立即 fail-closed（<1.5s），0 帧下发到任何在线配置",
    unk.isError && unkMs < 1500 && hA.calls.length === a0 && hB.calls.length === b0,
    JSON.stringify({ isError: unk.isError, unkMs, text: unk.text.slice(0, 180) })
  );

  // 2) 会话绑定 p_ca0001 后，p_ca0001 断开而 p_cb0002 仍在线 → 后续调用必须 fail-closed 且 0 帧回退到 p_cb0002
  const bindRes = await O.call("browser_new_tab", { profile: "p_ca0001", url: "https://a.test/" });
  check("C3 前置: 会话成功绑定到 p_ca0001", bindRes.ok, bindRes.text.slice(0, 160));
  hA.destroy();
  await sleep(200);
  const bBeforeOff = hB.calls.length;
  const afterOff = await O.call("browser_tabs_list", {});
  check(
    "C3: 已绑定的目标配置离线后，后续调用 fail-closed 且绝不静默回退到在线的 p_cb0002（0 帧）",
    afterOff.isError && hB.calls.length === bBeforeOff,
    JSON.stringify({ isError: afterOff.isError, bDelta: hB.calls.length - bBeforeOff, text: afterOff.text.slice(0, 180) })
  );

  hB.destroy();
  O.kill();
}

// C3b: 1A 严格规则 — 配置了 defaultId:"p_offline1" 且它离线，即使此时只有 1 个其它配置在线也必须 fail-closed！
{
  const box = makeBox("c3-1a");
  writeConfigRaw(path.join(box.dir, "config.json"), {
    version: 1,
    tools: { profile: "full", disable: [], enable: [] },
    chromeProfiles: {
      defaultId: "p_offline1",
      shareHostHints: true,
      profiles: { p_offline1: { label: "离线默认号", note: "主账号" } },
    },
  });
  const S = startServer(box, "owner");
  await S.init();
  await until(() => sockUp(box.sock));

  const hOther = fakeProfileHost(box.sock, box.token, {
    profileId: "p_other02",
    meta: { label: "备用号" },
    replies: {
      status: () => ({ connected: true, tabs: [] }),
      new_tab: () => ({ tabId: 1, url: "https://other.test/" }),
    },
  });
  await until(() => hOther.welcomed, 4000);
  await sleep(150);

  const st = await S.call("browser_status", {});
  check(
    "C3b (1A): defaultId 离线时 browser_status 仍成功并如实报告 defaultProfileId/defaultOnline:false/offlineDefault",
    st.ok &&
      st.json?.defaultProfileId === "p_offline1" &&
      st.json?.defaultOnline === false &&
      !!st.json?.offlineDefault,
    JSON.stringify({ ok: st.ok, defaultProfileId: st.json?.defaultProfileId, defaultOnline: st.json?.defaultOnline, offlineDefault: st.json?.offlineDefault })
  );

  const otherBefore = hOther.calls.length;
  const implicitCall = await S.call("browser_new_tab", { url: "https://should-not-open.test/" });
  check(
    "C3b (1A): defaultId 离线且仅剩 1 个其它配置在线时，省略 profile 必须 fail-closed 且 0 帧落到备用号",
    implicitCall.isError && hOther.calls.length === otherBefore,
    JSON.stringify({ isError: implicitCall.isError, otherCalls: hOther.calls.length - otherBefore, text: implicitCall.text.slice(0, 200) })
  );

  const explicitOther = await S.call("browser_new_tab", { profile: "p_other02", url: "https://other.test/" });
  check("C3b (1A): 显式指定在线的 p_other02 仍可正常执行", explicitOther.ok && hOther.calls.some((c) => c.tool === "new_tab"), JSON.stringify(explicitOther.json || explicitOther.text));

  hOther.destroy();
  S.kill();
}

// C3c: CDP_MODE 下显式传 args.profile 必须 fail-closed 并指路 STAGEFINCH_PROFILE
{
  const box = makeBox("c3-cdp");
  const S = startServer(box, "cdp", {
    STAGEFINCH_LAUNCH: "1",
    STAGEFINCH_HEADLESS: "1",
    STAGEFINCH_TIMEOUT_MS: "1500",
    STAGEFINCH_BIN: "/nonexistent/chrome-never-spawned",
  });
  await S.init();
  let r;
  try {
    r = await S.call("browser_new_tab", { profile: "p_work01", url: "https://example.com/" }, null, { timeout: 3500 });
  } catch (e) {
    r = { ok: false, isError: false, text: `TIMEOUT: ${e.message}` };
  }
  check(
    "C3c: CDP_MODE 下显式传 profile 直接 fail-closed 并提示使用 STAGEFINCH_PROFILE",
    r.isError && /STAGEFINCH_PROFILE|CLI|headless/i.test(r.text),
    r.text.slice(0, 240)
  );
  S.kill();
}

// =====================================================================
// D1. stagefinch check（scripts/install.mjs --check）多配置诊断输出
// =====================================================================
section("D1. stagefinch check 多配置诊断（role:\"diag\" + 多 Chrome profile 枚举）");
{
  const box = makeBox("d1");
  // 注意：install.mjs --check 默认探测 <HOME>/.stagefinch/bridge.sock，所以把 server 跑在那个路径上
  const checkSock = path.join(box.home, ".stagefinch", "bridge.sock");
  const checkToken = getToken(path.dirname(checkSock));

  // 在假 HOME 下建两个已装载扩展的 Chrome profile 目录（跨 macOS / Linux / Windows 路径）
  const chromeBase =
    process.platform === "darwin"
      ? path.join(box.home, "Library", "Application Support", "Google", "Chrome")
      : process.platform === "win32"
        ? path.join(box.home, "AppData", "Local", "Google", "Chrome", "User Data")
        : path.join(box.home, ".config", "google-chrome");
  for (const profDir of ["Default", "Profile 2"]) {
    const pDir = path.join(chromeBase, profDir);
    fs.mkdirSync(pDir, { recursive: true });
    fs.writeFileSync(
      path.join(pDir, "Secure Preferences"),
      JSON.stringify({
        extensions: {
          settings: {
            eknmigackgheebnojadpjepdoebpfnil: { location: 4, path: path.join(ROOT, "extension") },
          },
        },
      })
    );
  }

  writeConfigRaw(path.join(box.home, ".stagefinch", "config.json"), {
    version: 1,
    tools: { profile: "full", disable: [], enable: [] },
    chromeProfiles: {
      defaultId: "p_diag01",
      shareHostHints: true,
      profiles: { p_diag01: { label: "工作主号", note: "公司" } },
    },
  });

  // 先装一份到假 HOME（隔离 PATH 防止触发真实 claude CLI），再起 live owner + 2 假配置
  const linkDir = path.join(box.dir, "bin");
  fs.mkdirSync(linkDir, { recursive: true });
  try {
    fs.symlinkSync(process.execPath, path.join(linkDir, "node"));
  } catch {}
  const checkEnv = {
    ...process.env,
    HOME: box.home,
    USERPROFILE: box.home,
    LOCALAPPDATA: path.join(box.home, "AppData", "Local"),
    STAGEFINCH_SOCK: checkSock,
    STAGEFINCH_NO_UPDATE_NOTIFIER: "1",
    ...(process.platform === "win32" ? { STAGEFINCH_REG_ROOT: TEST_REG_ROOT } : { PATH: [linkDir, "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(path.delimiter) }),
  };
  spawnSync(process.execPath, [INSTALL, "--yes", "--no-agents"], { env: checkEnv, encoding: "utf8", timeout: 30000 });

  const S = startServer({ ...box, sock: checkSock }, "diag-owner", { STAGEFINCH_SOCK: checkSock });
  await S.init();
  await until(() => sockUp(checkSock));

  const pkgVer = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;
  const h1 = fakeProfileHost(checkSock, checkToken, {
    profileId: "p_diag01",
    version: pkgVer,
    meta: { browser: "Chrome 152", label: "工作主号", openTabCount: 4, activeSessions: 1 },
    replies: { status: () => ({ connected: true, tabs: [] }) },
  });
  const h2 = fakeProfileHost(checkSock, checkToken, {
    profileId: "p_diag02",
    version: "0.60.0", // 故意制造版本落后
    meta: { browser: "Chrome 152", label: "旧版副号", openTabCount: 2, activeSessions: 0 },
    replies: { status: () => ({ connected: true, tabs: [] }) },
  });
  await until(() => h1.welcomed && h2.welcomed, 4000);
  await sleep(250);

  const chk = spawnSync(process.execPath, [INSTALL, "--check"], { env: checkEnv, encoding: "utf8", timeout: 25000 });
  const out = `${chk.stdout || ""}\n${chk.stderr || ""}`;
  check("D1: install.mjs --check 列出两个已装载扩展的 Chrome profile 目录（Default 与 Profile 2）", out.includes("Default") && out.includes("Profile 2"), out.slice(0, 600));
  check("D1: install.mjs --check 通过 role:'diag' 报出两个在线配置（p_diag01 与 p_diag02）", out.includes("p_diag01") && out.includes("p_diag02"), out.slice(-700));
  check("D1: install.mjs --check 标出默认配置状态并告警跨配置扩展版本不一致（0.60.0）", /默认|default/i.test(out) && out.includes("0.60.0"), out.slice(-700));

  h1.destroy();
  h2.destroy();
  S.kill();
}

// =====================================================================
// E1. 单配置零退化（零额外参数、原有顶层字段、原生整数 tabId）
// =====================================================================
section("E1. 单配置零退化（省略 profile、原生整数 tabId、兼容既有顶层字段）");
{
  const box = makeBox("e1");
  const S = startServer(box, "solo");
  await S.init();
  await until(() => sockUp(box.sock));

  const hSolo = fakeProfileHost(box.sock, box.token, {
    profileId: "p_solo01",
    meta: { browser: "Chrome 152", label: "唯一号", openTabCount: 1, activeSessions: 0, openHosts: [{ host: "secret.internal", count: 1 }] },
    replies: {
      status: () => ({ connected: true, version: "0.64.0", tabs: [{ tabId: 42, url: "https://solo.test/" }], target: { tabId: 42, url: "https://solo.test/" } }),
      new_tab: () => ({ tabId: 42, url: "https://solo.test/" }),
      read_page: (m) => ({ tabId: m.args?.tabId, url: "https://solo.test/", title: "Solo", text: "SOLO_OK" }),
    },
  });
  await until(() => hSolo.welcomed, 4000);
  await sleep(150);

  const st = await S.call("browser_status", {});
  check(
    "E1: 单配置 browser_status 保留全部原有顶层字段并附带 1 项 profiles[]",
    st.ok &&
      st.json?.connected === true &&
      Array.isArray(st.json?.tabs) &&
      typeof st.json?.versions?.server === "string" &&
      !!st.json?.update &&
      Array.isArray(st.json?.profiles) &&
      st.json.profiles.length === 1 &&
      st.json.profiles[0]?.openHosts === undefined,
    JSON.stringify(st.json || st.text).slice(0, 260)
  );
  const nt = await S.call("browser_new_tab", { url: "https://solo.test/" });
  check("E1: 单配置省略 profile 直接成功且返回原生数字 tabId:42（非字符串前缀）", nt.ok && nt.json?.tabId === 42, JSON.stringify(nt.json || nt.text));
  const rp = await S.call("browser_read_page", { tabId: 42 });
  check("E1: 单配置后续调用无缝成功", rp.ok && rp.json?.text === "SOLO_OK", JSON.stringify(rp.json || rp.text));

  hSolo.destroy();
  S.kill();
}

// =====================================================================
// E2. 旧版 v0.64.0 扩展向后兼容（无 profileId 单独运行 + 与现代配置共存零踢出）
// =====================================================================
section("E2. 旧版扩展（hello 不带 profileId）向后兼容与混合共存");
{
  const box = makeBox("e2");
  const S = startServer(box, "compat");
  await S.init();
  await until(() => sockUp(box.sock));

  const hOld = fakeProfileHost(box.sock, box.token, {
    legacy: true,
    version: "0.64.0",
    replies: {
      status: () => ({ connected: true, version: "0.64.0", tabs: [] }),
      new_tab: () => ({ tabId: 3, url: "https://legacy.test/" }),
    },
  });
  await until(() => hOld.welcomed, 4000);
  await sleep(260);

  const soloOld = await S.call("browser_new_tab", { url: "https://legacy.test/" });
  check("E2: 旧版扩展单独连入（无 profileId）照常工作", soloOld.ok && soloOld.json?.tabId === 3, JSON.stringify(soloOld.json || soloOld.text));

  // 再连入一个现代配置：两者共存互不踢出
  const hNew = fakeProfileHost(box.sock, box.token, {
    profileId: "p_mod001",
    version: "0.65.0",
    meta: { label: "新版配置" },
    replies: {
      status: () => ({ connected: true, version: "0.65.0", tabs: [] }),
      new_tab: () => ({ tabId: 3, url: "https://modern.test/" }),
    },
  });
  await until(() => hNew.welcomed, 4000);
  await sleep(1300);

  check("E2: 旧版扩展与现代多配置共存超过 1.3s 互不踢出", !hOld.closed && !hNew.closed && hOld.closeCount === 0 && hNew.closeCount === 0, JSON.stringify({ oldClosed: hOld.closed, newClosed: hNew.closed }));
  const stBoth = await S.call("browser_status", {});
  const ids = (Array.isArray(stBoth.json?.profiles) ? stBoth.json.profiles : []).map((p) => p?.profileId);
  check("E2: browser_status 同时列出旧版（legacy）与现代配置（p_mod001）", ids.includes("legacy") && ids.includes("p_mod001"), JSON.stringify(ids));
  const [rOld, rNew] = await Promise.all([
    S.call("browser_new_tab", { profile: "legacy", url: "https://legacy.test/" }),
    S.call("browser_new_tab", { profile: "p_mod001", url: "https://modern.test/" }),
  ]);
  check("E2: 混合模式下可分别路由到 legacy 与 p_mod001", rOld.ok && rNew.ok && rOld.json?.tabId === "legacy:3" && rNew.json?.tabId === "p_mod001:3", JSON.stringify([rOld.json || rOld.text, rNew.json || rNew.text]));

  // 额外守卫 #13/#15：冷启动先发 provisional:true hello 再升级为正式 profileId 时，绝不残留幽灵 legacy 槽位
  const hProv = fakeProfileHost(box.sock, box.token, {
    skipAutoHello: true,
    version: "0.65.0",
    replies: { status: () => ({ connected: true, tabs: [] }) },
  });
  await until(() => hProv.welcomed, 4000);
  hProv.send({ type: "hello", role: "extension", version: "0.65.0", bootedAt: Date.now(), runtimeId: "rt-prov-1", provisional: true });
  await sleep(40);
  hProv.send({ type: "hello", role: "extension", version: "0.65.0", bootedAt: Date.now(), profileId: "p_prov03", runtimeId: "rt-prov-1", meta: { label: "冷启动配置" } });
  await sleep(220);
  const stProv = await S.call("browser_status", {});
  const provIds = (Array.isArray(stProv.json?.profiles) ? stProv.json.profiles : []).map((p) => p?.profileId);
  check(
    "E2: provisional:true 冷启动握手升级为正式 profileId 后仅保留 p_prov03（不造假 legacy 幽灵槽）",
    provIds.includes("p_prov03") && provIds.filter((x) => x === "legacy").length === 1 && !provIds.some((x) => String(x).startsWith("anon:")),
    JSON.stringify(provIds)
  );

  hProv.destroy();
  hOld.destroy();
  hNew.destroy();
  S.kill();
}

// E2b: 两个不带 profileId 的旧版扩展同时接入 v0.65.0 主：互不驱逐、各自独立槽位与路由
{
  const box = makeBox("e2-dual-legacy");
  const S = startServer(box, "dual-legacy");
  await S.init();
  await until(() => sockUp(box.sock));

  const hLeg1 = fakeProfileHost(box.sock, box.token, {
    legacy: true,
    version: "0.63.0",
    replies: {
      status: () => ({ connected: true, version: "0.63.0", tabs: [] }),
      new_tab: () => ({ tabId: 3, url: "https://leg1.test/" }),
    },
  });
  await until(() => hLeg1.welcomed, 4000);
  await sleep(100);

  const hLeg2 = fakeProfileHost(box.sock, box.token, {
    legacy: true,
    version: "0.63.0",
    replies: {
      status: () => ({ connected: true, version: "0.63.0", tabs: [] }),
      new_tab: () => ({ tabId: 3, url: "https://leg2.test/" }),
    },
  });
  await until(() => hLeg2.welcomed, 4000);
  await sleep(1300);

  // 二次发送不带 profileId 的 hello 不应把 legacy_2 顶成 legacy_3
  hLeg2.send({ type: "hello", role: "extension", version: "0.63.0", bootedAt: Date.now() });
  await sleep(150);

  check(
    "E2b: 两个旧版扩展（无 profileId）同时在线超过 1.3s 互不驱逐",
    !hLeg1.closed && !hLeg2.closed && hLeg1.closeCount === 0 && hLeg2.closeCount === 0,
    JSON.stringify({ c1: hLeg1.closeCount, c2: hLeg2.closeCount, closed1: hLeg1.closed, closed2: hLeg2.closed })
  );

  const stLeg = await S.call("browser_status", {});
  const legIds = (Array.isArray(stLeg.json?.profiles) ? stLeg.json.profiles : []).map((p) => p?.profileId);
  check(
    "E2b: browser_status 同时列出 legacy 与 legacy_2（且重复 hello 不涨出 legacy_3）",
    legIds.includes("legacy") && legIds.includes("legacy_2") && !legIds.includes("legacy_3") && legIds.length === 2,
    JSON.stringify(legIds)
  );

  const [rLeg1, rLeg2] = await Promise.all([
    S.call("browser_new_tab", { profile: "legacy", url: "https://leg1.test/" }),
    S.call("browser_new_tab", { profile: "legacy_2", url: "https://leg2.test/" }),
  ]);
  check(
    "E2b: 双旧版扩展独立路由（legacy:3 与 legacy_2:3，零串台）",
    rLeg1.ok &&
      rLeg2.ok &&
      rLeg1.json?.tabId === "legacy:3" &&
      rLeg2.json?.tabId === "legacy_2:3" &&
      hLeg1.calls.filter((c) => c.tool === "new_tab").length === 1 &&
      hLeg2.calls.filter((c) => c.tool === "new_tab").length === 1,
    JSON.stringify([rLeg1.json || rLeg1.text, rLeg2.json || rLeg2.text])
  );

  hLeg1.destroy();
  hLeg2.destroy();
  S.kill();
}

// E3: 跨窗口定位中继（host-focus-profile -> focus-window -> focus-window-ack -> focus-profile-result）
{
  const box = makeBox("e3-focus");
  const S = startServer(box, "focus-relay");
  await S.init();
  await until(() => sockUp(box.sock));

  let focusedTarget = 0;
  const hA = fakeProfileHost(box.sock, box.token, {
    profileId: "p_aaaa1111",
    version: "0.65.0",
    replies: { status: () => ({ connected: true, tabs: [] }) },
  });
  const hB = fakeProfileHost(box.sock, box.token, {
    profileId: "p_bbbb2222",
    version: "0.65.0",
    replies: { status: () => ({ connected: true, tabs: [] }) },
  });
  const hLeg = fakeProfileHost(box.sock, box.token, {
    legacy: true,
    version: "0.63.0",
    replies: { status: () => ({ connected: true, tabs: [] }) },
  });
  await until(() => hA.welcomed && hB.welcomed && hLeg.welcomed, 4000);
  await sleep(120);

  // hB 收到 focus-window 时立即回 focus-window-ack
  const watchB = setInterval(() => {
    const fw = hB.seen.find((m) => m.type === "focus-window" && !m._acked);
    if (fw) {
      fw._acked = true;
      focusedTarget++;
      hB.send({ type: "focus-window-ack", id: fw.id, ok: true });
    }
  }, 15);

  hA.send({ type: "host-focus-profile", id: "req-ok", profileId: "p_bbbb2222" });
  hA.send({ type: "host-focus-profile", id: "req-off", profileId: "p_dead0000" });
  hA.send({ type: "host-focus-profile", id: "req-leg", profileId: "legacy" });
  await until(() => hA.seen.filter((m) => m.type === "focus-profile-result").length >= 3, 3000);
  clearInterval(watchB);

  const rOk = hA.seen.find((m) => m.type === "focus-profile-result" && m.id === "req-ok");
  const rOff = hA.seen.find((m) => m.type === "focus-profile-result" && m.id === "req-off");
  const rLeg = hA.seen.find((m) => m.type === "focus-profile-result" && m.id === "req-leg");
  check(
    "E3: 跨窗口定位中继精准送达目标窗口并回传成功，离线与旧版窗口立即返回清晰错误",
    focusedTarget === 1 && rOk?.ok === true && rOff?.ok === false && rLeg?.ok === false,
    JSON.stringify({ focusedTarget, rOk, rOff, rLeg })
  );

  hA.destroy();
  hB.destroy();
  hLeg.destroy();
  S.kill();
}

console.log(`\n${failed === 0 ? "\x1b[32m" : "\x1b[31m"}${passed} 通过, ${failed} 失败\x1b[0m`);
if (failures.length) console.log("失败项：\n  - " + failures.join("\n  - "));
console.log("");
process.exit(failed === 0 ? 0 : 1);
