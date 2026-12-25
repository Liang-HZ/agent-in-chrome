// e2e 跑的到底是哪一份 server？
//
// 病灶（2026-09-07 真的踩到）：`npm run e2e:browser` 默认用的启动器是
// `~/.agent-in-chrome/agent-in-chrome/mcp-launcher.sh`，它拉起的是**已安装副本**的
// server.mjs。改了 `mcp/` 却没先 `node scripts/install.mjs`，跑出来的全绿测的是旧代码
// ——而输出里只有一行「扩展 0.54.0」，看不出 server 来自哪份。全绿、白跑、还不知道。
//
// 修法不是「自动帮你装」（装机是有副作用的动作，e2e 不该替人做决定），是**当场停住
// 并说清**：已安装副本和工作区的 `mcp/**` 一比对不上就退出，顺带把该敲的命令写出来。
//
// 这个模块只做纯计算，方便单测。

import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";

/** 递归列出目录下所有 .mjs（相对路径，正斜杠），排序稳定 */
export function listMjs(dir, { readdir = fs.readdirSync } = {}) {
  const out = [];
  const walk = (d, rel) => {
    let ents;
    try {
      ents = readdir(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(d, e.name), childRel);
      else if (e.isFile() && e.name.endsWith(".mjs")) out.push(childRel);
    }
  };
  walk(dir, "");
  return out.sort();
}

export function hashFile(p, { read = fs.readFileSync } = {}) {
  try {
    return crypto.createHash("sha256").update(read(p)).digest("hex");
  } catch {
    return null;
  }
}

/**
 * 比对工作区的 `mcp/**.mjs` 与已安装副本（安装器把 mcp/ 下的依赖**平铺**进运行时目录，
 * 子目录保持原样：mcp/cdp/x.mjs → RUNTIME/cdp/x.mjs）。
 *
 * @returns {{ok:boolean, differ:string[], missing:string[], checked:number}}
 *   missing = 工作区有、已安装副本里没有。**同样算不一致**：新加的模块没装过去时，
 *   已装的 server 要么还在跑旧逻辑，要么根本 import 不到——两种都不是在测工作区。
 */
export function compareInstalledMcp(workspaceMcpDir, runtimeDir, io = {}) {
  const files = listMjs(workspaceMcpDir, io);
  const differ = [];
  const missing = [];
  for (const rel of files) {
    const a = hashFile(path.join(workspaceMcpDir, rel), io);
    const b = hashFile(path.join(runtimeDir, rel), io);
    if (b === null) missing.push(rel);
    else if (a !== b) differ.push(rel);
  }
  return { ok: differ.length === 0 && missing.length === 0, differ, missing, checked: files.length };
}

/** 从一份 server.mjs 源码里抠版本号（安装器不改内容，所以这就是那份代码自报的版本） */
export function versionOf(serverFile, { read = fs.readFileSync } = {}) {
  try {
    const m = /VERSION\s*=\s*["']([^"']+)["']/.exec(String(read(serverFile, "utf8")).slice(0, 20000));
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

/**
 * 组装给人看的那段话。启动器是自定义的（AGENT_IN_CHROME_E2E_LAUNCHER）就不比对——
 * 那时人已经明确指了要跑哪一份。
 *
 * @returns {{line:string, fatal:string|null}}
 */
export function provenanceReport({ launcher, custom, workspaceMcpDir, runtimeDir, io = {} }) {
  const serverFile = custom ? null : path.join(runtimeDir, "server.mjs");
  const ver = versionOf(serverFile || path.join(workspaceMcpDir, "server.mjs"), io);
  if (custom) {
    return {
      line: `server 来源 ${launcher}（自定义启动器，不比对；版本以它实际拉起的那份为准）`,
      fatal: null,
    };
  }
  const cmp = compareInstalledMcp(workspaceMcpDir, runtimeDir, io);
  const line = `server 来源 ${serverFile}（已安装副本 ${ver || "版本未知"}，mcp/ 比对 ${cmp.checked} 个模块）`;
  if (cmp.ok) return { line, fatal: null };
  const bad = [...cmp.differ.map((f) => `${f}（内容不同）`), ...cmp.missing.map((f) => `${f}（没装过去）`)];
  return {
    line,
    fatal:
      `已安装的 server 与工作区不一致，这一轮测的不是你改的代码：\n` +
      bad.map((b) => `    - ${b}`).join("\n") +
      `\n  先 \`node scripts/install.mjs\` 把改动装上，或者用 AGENT_IN_CHROME_E2E_LAUNCHER 指一个跑工作区代码的启动器。`,
  };
}
