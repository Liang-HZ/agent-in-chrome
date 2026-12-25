#!/usr/bin/env node
// 编译 stagefinch-fg（前台归还 helper）。只在 macOS 上有意义。
//
// **为什么是「装机时现编」而不是「随包发预编译二进制」**（决定与依据）：
//   · 随包发要么单 arch（Intel Mac 上直接不能跑），要么 universal（两份产物进 tarball）；
//     两种都要 ad-hoc 签名 + 校验和，还要在 CI 上维护交叉编译。
//   · 更重要的是形态：npm 包里躺一个可执行二进制，用户装完直接跑，审计不了。
//     源码只有 150 行，跟着包发、装机时在本机编译，用户 `cat` 一眼就能看完。
//   · 没有 swiftc（没装 Xcode CLT）的机器上不报错：整套自动退到纯 Node 兜底路径
//     （lsappinfo 采样 + `open -b`，实测 88~98ms 往返），见 mcp/foreground-guard.mjs。
// 于是「有 swiftc」和「没 swiftc」两条路都能跑，测试两条都覆盖。
//
// 用法：node native-host/mac-foreground/build.mjs [输出目录]
// 退出码永远是 0：编不出来是降级，不是失败。

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const HELPER_NAME = "stagefinch-fg";
export const SOURCE = path.join(HERE, "stagefinch-fg.swift");

/*
 * 编译 stagefinch-fg 到 outDir（默认与源码同目录），原子替换同名旧文件。
 * 非 macOS、或本机没有 swiftc 时不编译也不报错，返回 ok:false 与 why。
 * @returns {{ok:boolean, out?:string, why?:string}}
 */
export function buildForegroundHelper(outDir = HERE, { run = spawnSync } = {}) {
  if (process.platform !== "darwin") return { ok: false, why: "非 macOS，这个 helper 只在 macOS 上有意义" };
  const which = run("/usr/bin/which", ["swiftc"], { encoding: "utf8" });
  if (which.status !== 0 || !String(which.stdout || "").trim())
    return { ok: false, why: "没有 swiftc（装 Xcode Command Line Tools 可得）——走 open -b 兜底路径" };
  fs.mkdirSync(outDir, { recursive: true });
  const out = path.join(outDir, HELPER_NAME);
  const tmp = `${out}.incoming-${process.pid}`;
  // -O：这段代码的成本全在「抢前台之后多快 activate 回去」，不差这点编译时间
  const r = run("swiftc", ["-O", "-o", tmp, SOURCE], { encoding: "utf8" });
  if (r.status !== 0) {
    try {
      fs.unlinkSync(tmp);
    } catch {}
    return { ok: false, why: `swiftc 失败：${String(r.stderr || r.stdout || "").trim().slice(0, 400)}` };
  }
  fs.chmodSync(tmp, 0o755);
  fs.renameSync(tmp, out); // 原子替换：可能正有一个 server 在跑着旧的那个 inode
  return { ok: true, out };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const r = buildForegroundHelper(process.argv[2] || HERE);
  console.log(r.ok ? `已编译：${r.out}` : `未编译：${r.why}`);
}
