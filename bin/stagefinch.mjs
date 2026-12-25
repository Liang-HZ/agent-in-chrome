#!/usr/bin/env node
// npx stagefinch <subcommand> — unified CLI entry for the npm package.
// Subcommands: install / check / update / uninstall / guide / skill / serve / mcp /
//              borrow-login / cli-browser / help / --version.
// Running with no arguments prints help (never hangs waiting on stdin);
// use `serve` (or `mcp`) to start the stdio MCP server.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveLang, t } from "../mcp/i18n.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const rawArgv = process.argv.slice(2);

// Extract global --lang=en|zh before subcommand dispatch (preserving unknown values to error cleanly)
let explicitLang = null;
let invalidLang = null;
const argv = [];
for (const a of rawArgv) {
  if (a.startsWith("--lang=")) {
    const val = a.slice("--lang=".length).trim().toLowerCase();
    if (val === "en" || val === "zh") {
      explicitLang = val;
    } else {
      invalidLang = a;
    }
  } else {
    argv.push(a);
  }
}
if (explicitLang) {
  process.env.STAGEFINCH_LANG = explicitLang;
}
const LANG = resolveLang(explicitLang);
const L = (zh, en) => t(zh, en, LANG);

const cmd = argv[0];

const PKG_JSON = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const PKG = PKG_JSON.name;
const IS_GIT_CHECKOUT = fs.existsSync(path.join(ROOT, ".git"));

const USAGE_ZH = `Stagefinch — 让 AI agent 操作你已经登录的那个 Chrome

用法：npx -y ${PKG} <子命令> [旗标]

子命令：
  install     安装：同步运行时到 ~/.stagefinch/runtime、写各浏览器的 native host 清单、
              注册到本机检测到的 19 家内置客户端（Claude Code / Claude Desktop / Cursor /
              Windsurf / Codex CLI / Antigravity / Gemini CLI / opencode / Kimi CLI /
              WorkBuddy / WorkBuddy AI / ZCode / Qoder CLI / Qoder CN CLI / Qoder IDE /
              Qoder CN IDE / Trae / Trae CN / DeepSeek Harness），并同步 skill 到各客户端目录。
              旗标：--yes 跳过逐个确认；--agents=claude-code,cursor,codex 只注册这些
                    （id 清单以 check 的输出为准）；
                    --no-agents 跳过客户端注册（未收录客户端推荐先跑此项）；
                    --with-crx 自动装载扩展（仅对克隆了仓库的开发者可用，需要签名私钥）；
                    --lang=zh|en 指定输出语言
  check       自检：逐项检查装好没有，不改任何东西。末尾多打一行
              「本机 vX · npm 最新 vY · 有/无新版」（查不到就说未能联网检查，不影响退出码）
              旗标：--json 输出完整机器可读诊断与配置事实 JSON（stdout 纯 JSON，退出码 0/1）；
                    --offline 跳过联网查 npm 最新版；
                    --print-config[=json|toml|claude-cli] 只输出机器可读的 MCP 配置，
                    供还没被自动收录的客户端手工（或让 agent 代劳）配进去；
                    --lang=zh|en 指定输出语言
  update      升级本机组件：对比实际已装运行时版本与 npm 最新版，已是最新就什么都不做；
              有新版就用精确版本号拉取并运行新版的安装器。透传 --yes / --agents=… / --no-agents。
              日常使用中同主版本更新会自动在后台预装（设 STAGEFINCH_NO_AUTO_UPDATE=1 可关）。
              扩展不归它管：商店版自动更新，手动加载的去 chrome://extensions 点刷新
  uninstall   卸载：移除安装写入的一切（agent 配置只摘我们自己的键，改前有备份）
  guide       离线输出完整的 AI Agent 安装指引（AGENT_INSTALL.md，零 GitHub 依赖）；
              加 --path 只打印文件绝对路径
  skill       离线输出 Stagefinch 使用技能手册（SKILL.md）；加 --path 只打印文件绝对路径
  borrow-login  把指定域的登录态从你自己那个 Chrome 借给 CLI 模式的隔离实例，
                用完还回去。borrow-login --help 看全部旗标
  cli-browser   CLI 模式那个浏览器的起 / 收 / 查：裸跑是「起并自检」，
                另有 --headed / --status / --stop
  serve       以 stdio 方式启动 MCP server（别名：mcp；agent 配置里可用
              "npx -y ${PKG} serve" 当命令，不依赖固定安装路径）
  mcp         serve 的别名
  help        显示本帮助
  --version   显示版本

全局旗标：--lang=zh|en（也可通过 STAGEFINCH_LANG 环境变量设置）

Chrome 扩展直接从应用商店一键安装（自动更新，不用开开发者模式、不用重启 Chrome）：
  https://chromewebstore.google.com/detail/stagefinch/menddiogpdbejmgoeikokenecambioml
让你的 AI agent 自动完成安装（贴给任意客户端，支持离线与未收录客户端）：
  帮我安装 Stagefinch：执行 \`npx -y ${PKG}@latest guide\`（若无终端则读取 https://stagefinch.dev/agent-install.md 或 https://raw.githubusercontent.com/Liang-HZ/stagefinch/main/AGENT_INSTALL.md ），按指引完成安装。
`;

const USAGE_EN = `Stagefinch — Let your AI agent drive the real, signed-in Chrome you already use

Usage: npx -y ${PKG} <subcommand> [flags]

Subcommands:
  install     Install local runtime to ~/.stagefinch/runtime, register Chrome Native Messaging
              Host manifests across Chromium browsers, register MCP across 19 built-in clients
              (Claude Code, Claude Desktop, Cursor, Windsurf, Codex CLI, Antigravity, Gemini CLI,
              opencode, Kimi CLI, WorkBuddy, WorkBuddy AI, ZCode, Qoder CLI/CN, Qoder IDE/CN,
              Trae/CN, DeepSeek Harness), and sync skills.
              Flags: --yes skip prompts; --agents=claude-code,cursor,codex register specific IDs;
                     --no-agents skip client registration (recommended for unlisted clients);
                     --with-crx auto-load signed CRX (repo developers with ext-key.pem only);
                     --lang=en|zh force output language
  check       Self-check without modifying anything. Appends installed vs npm latest version
              (offline never fails exit code).
              Flags: --json full machine-readable diagnostics + config facts JSON (pure stdout);
                     --offline skip npm registry check;
                     --print-config[=json|toml|claude-cli] print pure MCP config facts only;
                     --lang=en|zh force output language
  update      Upgrade local bridge to latest npm release (exact pinned version). Passes through
              --yes / --agents=... / --no-agents. Same-major updates also auto-stage in the
              background (disable via STAGEFINCH_NO_AUTO_UPDATE=1).
  uninstall   Remove everything installed by Stagefinch (backs up and removes only our MCP key).
  guide       Print bundled AGENT_INSTALL.md offline (zero GitHub dependency); --path prints path.
  skill       Print bundled/installed Stagefinch SKILL.md; --path prints path.
  borrow-login  Borrow login cookies per domain from your Chrome to CLI mode (borrow-login --help).
  cli-browser   Start / inspect / stop the CLI-mode Chrome (--headed / --status / --stop).
  serve       Start the stdio MCP server (alias: mcp; usable as "npx -y ${PKG} serve").
  mcp         Alias for serve.
  help        Show this help.
  --version   Show version.

Global flags: --lang=en|zh (or set STAGEFINCH_LANG=en|zh)

Chrome Web Store extension (1-click install, auto-updates, no Chrome restart needed):
  https://chromewebstore.google.com/detail/stagefinch/menddiogpdbejmgoeikokenecambioml
Let any AI agent install Stagefinch automatically:
  Install Stagefinch for me: run \`npx -y ${PKG}@latest guide\` (or if you have no terminal, read https://stagefinch.dev/agent-install.md or https://raw.githubusercontent.com/Liang-HZ/stagefinch/main/AGENT_INSTALL.md) and follow it.
`;

const USAGE = L(USAGE_ZH, USAGE_EN);

if (invalidLang) {
  console.error(
    L(
      `无效的语言参数：${invalidLang}（只支持 --lang=zh 或 --lang=en）\n`,
      `Invalid language flag: ${invalidLang} (supported: --lang=en or --lang=zh)\n`
    )
  );
  console.error(USAGE);
  process.exit(2);
}

if (cmd === "--version" || cmd === "-v" || cmd === "version") {
  console.log(PKG_JSON.version);
} else if (cmd === "guide") {
  const rest = argv.slice(1);
  if (rest.includes("--help") || rest.includes("-h")) {
    console.log(
      L(
        `用法：npx -y ${PKG} guide [--path]\n输出随包内置的 AGENT_INSTALL.md（--path 只输出绝对路径）。`,
        `Usage: npx -y ${PKG} guide [--path]\nPrints the bundled AGENT_INSTALL.md offline (--path prints its absolute path).`
      )
    );
  } else {
    const unknown = rest.filter((a) => a !== "--path");
    if (unknown.length) {
      console.error(L(`不认识的旗标：${unknown.join(" ")}\n`, `Unknown flag(s): ${unknown.join(" ")}\n`));
      process.exit(2);
    }
    const guidePath = path.join(ROOT, "AGENT_INSTALL.md");
    if (rest.includes("--path")) {
      console.log(guidePath);
    } else {
      process.stdout.write(fs.readFileSync(guidePath, "utf8"));
    }
  }
} else if (cmd === "skill") {
  const rest = argv.slice(1);
  if (rest.includes("--help") || rest.includes("-h")) {
    console.log(
      L(
        `用法：npx -y ${PKG} skill [--path]\n输出 Stagefinch 使用技能手册 SKILL.md（--path 只输出绝对路径）。`,
        `Usage: npx -y ${PKG} skill [--path]\nPrints the Stagefinch usage SKILL.md (--path prints its absolute path).`
      )
    );
  } else {
    const unknown = rest.filter((a) => a !== "--path");
    if (unknown.length) {
      console.error(L(`不认识的旗标：${unknown.join(" ")}\n`, `Unknown flag(s): ${unknown.join(" ")}\n`));
      process.exit(2);
    }
    const installedSkill = path.join(os.homedir(), ".stagefinch", "skills", "stagefinch", "SKILL.md");
    const bundledSkill = path.join(ROOT, "skills", "stagefinch", "SKILL.md");
    const resolvedSkill = fs.existsSync(installedSkill) ? installedSkill : bundledSkill;
    if (rest.includes("--path")) {
      console.log(resolvedSkill);
    } else {
      process.stdout.write(fs.readFileSync(resolvedSkill, "utf8"));
    }
  }
} else if (cmd === "update") {
  const rest = argv.slice(1);
  if (rest.includes("--help") || rest.includes("-h")) {
    console.log(
      L(
        `用法：npx -y ${PKG}@latest update [--yes] [--agents=a,b] [--no-agents] [--lang=zh|en]\n` +
          `对比本机已装运行时版本与 npm 最新版，有新版时用精确版本号拉取并安装。`,
        `Usage: npx -y ${PKG}@latest update [--yes] [--agents=a,b] [--no-agents] [--lang=en|zh]\n` +
          `Compares the installed runtime version against npm latest and installs the pinned release if newer.`
      )
    );
  } else {
    const unknown = rest.filter(
      (a) => a !== "--yes" && a !== "-y" && a !== "--no-agents" && !a.startsWith("--agents=")
    );
    if (unknown.length) {
      console.error(L(`不认识的旗标：${unknown.join(" ")}\n`, `Unknown flag(s): ${unknown.join(" ")}\n`));
      console.error(USAGE);
      process.exit(2);
    }
    const { runUpdate, resolveCurrentVersion } = await import("../mcp/update-cli.mjs");
    const current = resolveCurrentVersion({ pkgVersion: PKG_JSON.version, isGitCheckout: IS_GIT_CHECKOUT });
    process.exitCode = await runUpdate({ current, argv: rest, lang: LANG });
  }
} else if (cmd === "install" || cmd === "check" || cmd === "uninstall") {
  const rest = argv.slice(1);
  // Reject conflicting mode flags (e.g. `stagefinch install --check` or `stagefinch uninstall --check`)
  const conflicting = rest.filter(
    (a) => (a === "--check" && cmd !== "check") || (a === "--uninstall" && cmd !== "uninstall")
  );
  if (conflicting.length) {
    console.error(
      L(
        `子命令 "${cmd}" 不能与 ${conflicting.join(" ")} 同时使用\n`,
        `Subcommand "${cmd}" cannot be combined with ${conflicting.join(" ")}\n`
      )
    );
    console.error(USAGE);
    process.exit(2);
  }
  const { run, parseFlags } = await import("../scripts/install.mjs");
  const flags = parseFlags(rest);
  if (flags.help) {
    console.log(USAGE);
  } else if (flags.invalidLang) {
    console.error(
      L(
        `无效的语言参数：${flags.invalidLang}（只支持 --lang=zh 或 --lang=en）\n`,
        `Invalid language flag: ${flags.invalidLang} (supported: --lang=en or --lang=zh)\n`
      )
    );
    console.error(USAGE);
    process.exit(2);
  } else if (flags.unknown.length) {
    console.error(L(`不认识的旗标：${flags.unknown.join(" ")}\n`, `Unknown flag(s): ${flags.unknown.join(" ")}\n`));
    console.error(USAGE);
    process.exit(2);
  } else if (cmd !== "check" && (flags.json || flags.offline)) {
    const badF = [flags.json && "--json", flags.offline && "--offline"].filter(Boolean).join(" ");
    console.error(
      L(
        `旗标 ${badF} 仅用于 check 子命令\n`,
        `Flag(s) ${badF} are only supported with the "check" subcommand\n`
      )
    );
    console.error(USAGE);
    process.exit(2);
  } else {
    process.exitCode = await run(cmd, { ...flags, lang: flags.lang || LANG });
    if (cmd === "check" && !flags.printConfig && !flags.json && !flags.offline) {
      const { printVersionLine, resolveCurrentVersion } = await import("../mcp/update-cli.mjs");
      const current = resolveCurrentVersion({ pkgVersion: PKG_JSON.version, isGitCheckout: IS_GIT_CHECKOUT });
      await printVersionLine({ current, lang: flags.lang || LANG });
    }
  }
} else if (cmd === "borrow-login") {
  const { runBorrowLogin } = await import("../scripts/borrow-login.mjs");
  process.exitCode = await runBorrowLogin(argv.slice(1));
} else if (cmd === "cli-browser") {
  process.argv = [process.argv[0], path.join(ROOT, "scripts", "cli-browser.mjs"), ...argv.slice(1)];
  await import("../scripts/cli-browser.mjs");
} else if (cmd === "serve" || cmd === "mcp") {
  await import("../mcp/server.mjs");
} else if (cmd === undefined || cmd === "help" || cmd === "-h" || cmd === "--help") {
  console.log(USAGE);
} else {
  console.error(L(`不认识的子命令：${cmd}\n`, `Unknown subcommand: ${cmd}\n`));
  console.error(USAGE);
  process.exit(2);
}
