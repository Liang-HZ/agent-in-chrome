// MCP 启动器的平台形态与 spawn 方式，一处收口。
//
// 装在运行时里的 MCP 启动器，macOS/Linux 是 mcp-launcher.sh，Windows 是
// mcp-launcher.bat（scripts/install.mjs 的 MCP_LAUNCHER）。过去这一批脚本
// （e2e-browser / e2e-sweep / read-page-bench / verify-* / borrow-login）各自
// 硬编码 .sh 那个名字，Windows 上要么指到一个不存在的文件，要么 spawn 直接炸。
//
// .bat/.cmd 为什么不能直接 spawn：批处理不是可执行文件，而 Node 20.12+/22+
// 修 CVE-2024-27980 之后，不带 shell 直接 spawn .cmd/.bat 会抛 EINVAL。走
// shell:true 的代价是 Node 不再替你转义参数，所以整条命令拼成**一个字符串**
// 传给 spawn（不走 args 数组——「shell:true 且传了 args」在 Node 24 上还有
// 一条 DEP0190 弃用警告），路径自己按 cmd 的规则加引号。这套惯用法与
// scripts/agents.mjs 的 runClaude 一致。
//
// 反过来，POSIX 那边（包括 CI 的 macOS/ubuntu）一律走普通 spawn：launchers
// 是带 exec 位的 sh 脚本，shell:true 反而引入一层不想要的 quoting 语义。

import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";

export const defaultMcpLauncher = () =>
  path.join(
    os.homedir(),
    ".agent-in-chrome",
    "agent-in-chrome",
    process.platform === "win32" ? "mcp-launcher.bat" : "mcp-launcher.sh",
  );

/** Windows 上批处理形态的启动器必须经 cmd.exe；判据是扩展名，不是 platform 参数 */
export const launcherNeedsShell = (file) => process.platform === "win32" && /\.(cmd|bat)$/i.test(String(file));

export const cmdq = (s) => (/[\s&|<>^"()]/.test(String(s)) ? `"${String(s).replace(/"/g, `""`)}"` : String(s));

/**
 * 起一个 MCP server（经启动器）。参数形状对齐调用方原来写的
 * spawn(LAUNCHER, [], opts)：env/stdio 原样透传。
 */
export function spawnMcpLauncher(file, opts = {}) {
  if (launcherNeedsShell(file)) {
    return spawn(cmdq(file), { ...opts, shell: true, windowsHide: true });
  }
  return spawn(file, [], opts);
}
