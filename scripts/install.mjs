#!/usr/bin/env node
// 安装 / 卸载 / 自检
//
//   node scripts/install.mjs            装（npx stagefinch install 等价）
//   node scripts/install.mjs --check    只检查，不改任何东西
//   node scripts/install.mjs --uninstall 卸
//
// 会动的东西只有三处，全部可逆：
//   1. 各 Chromium 浏览器的 NativeMessagingHosts/dev.stagefinch.host.json  （新增文件）
//   2. 本机各 agent（Claude Code / Claude Desktop / WorkBuddy / ZCode / opencode / Kimi /
//      Gemini / Antigravity / Trae / Qoder / Codex）的 MCP 配置里
//      mcpServers["stagefinch"] 这一个键（改前自动备份，自动清理旧名 agent-in-chrome，详见 scripts/agents.mjs）
//   3. ~/.stagefinch/skills/{stagefinch,install-stagefinch}/ 与
//      ~/.stagefinch/commands/{stagefinch,install-stagefinch}.md（新增文件）
//
// 本文件同时被 bin/stagefinch.mjs（npx 入口）import：主流程包在 run(mode, opts)
// 里导出，直接 node 跑本文件时走文件末尾的主守卫，两个入口行为一致。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import net from "node:net";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  getToken,
  tokenPath,
  ensureDataDir,
  permStatus,
  bridgeEndpoint,
  dataDirFor,
  handshakeNonce,
  handshakeProof,
  timingSafeEqualStr,
} from "../mcp/token.mjs";
import { loadSync as loadConfigSync } from "../mcp/config.mjs";
import { readEnv } from "../mcp/env.mjs";
import { runAgents, buildAgents, agentProblemCount, repointLegacyAgents } from "./agents.mjs";
import { resolveExtKey } from "./pack-crx.mjs";
import { orphansFrom, pidAlive, readProfileRecord, stopBrowser } from "../mcp/cdp/browser-launch.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOME = os.homedir();
const HOST_NAME = "dev.stagefinch.host";
const LEGACY_HOST_NAME = "org.liangai.agent_in_chrome";
// 各客户端 MCP 配置里那个**键**。它不是 npm 包名，也**不许**跟着包名加 scope：
// 卸载靠 findOurEntries 按这个键名精确匹配，改一次名等于把所有已装用户的条目变成
// 「别人的东西」——升级后旧键留在配置里没人摘、新键另起一份，同一个 server 挂两遍。
const MCP_NAME = "stagefinch";
// npm **包名**。只用在 `npx <包名> …` 这类地方。
// install.mjs 始终从包根目录跑（git 检出或 npx 解包出来的那份），读得到 package.json。
const PKG_NAME = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).name;

// run(mode, opts) 进来时赋值；直接跑本文件时由末尾的主守卫解析 argv。
let MODE = "install";

// 默认走「加载已解压」——改完代码点一下刷新就生效，不用重新打包。
// --with-crx 才会把签名 CRX 写进 Chrome 的 External Extensions 目录自动装载；
// 「往浏览器里自动装扩展」是恶意软件的典型手法，所以做成显式选项而不是默认。
let WITH_CRX = false;

// .ext-id.txt 是「一行一个 ID」的清单：第一行是开发版 ID（ext-key.pem 决定），
// 后续行是各商店分配的 ID。native messaging 的 allowed_origins 不支持通配符，
// 商店版扩展的 ID 必然与开发版不同，host 清单里必须逐个枚举，缺谁谁连不上。
const EXT_IDS = fs
  .readFileSync(path.join(ROOT, ".ext-id.txt"), "utf8")
  .split("\n")
  .map((l) => l.trim())
  .filter((l) => l && !l.startsWith("#"));
const EXT_ID = EXT_IDS[0]; // 开发版 ID：CRX 签名和「加载已解压」都是它
// 商店版 ID（.ext-id.txt 第二行）；有商店 ID 时安装引导默认指向 Chrome 应用商店
const STORE_ID = EXT_IDS[1] || null;
const STORE_URL = STORE_ID ? `https://chromewebstore.google.com/detail/stagefinch/${STORE_ID}` : null;
const DATA_DIR = path.join(HOME, ".stagefinch");
const LEGACY_DATA_DIR = path.join(HOME, ".agent-in-chrome");

// 运行时文件不能留在 ~/Documents 里。
//
// macOS TCC 把 ~/Documents、~/Desktop、~/Downloads 列为受保护目录：GUI 应用
// （Chrome、agent 桌面端）默认读不到里面的东西。Chrome 要 exec native host 的
// launcher，agent 要 exec MCP server 的 launcher，两个都会被系统悄悄挡掉——
// 表现就是「扩展一切正常但 host 从没被拉起」和「MCP Connection closed」。
// ~/.stagefinch 是家目录下的点目录，不受 TCC 管，放这儿两边都能执行。
//
// 源码仍以项目目录为准，安装时同步过去。
const RUNTIME_DIR = path.join(DATA_DIR, "runtime");
const LEGACY_RUNTIME_DIR = path.join(LEGACY_DATA_DIR, "agent-in-chrome");
const CLI_PROFILE_DIR = path.join(DATA_DIR, "cli-profile");
const LEGACY_CLI_PROFILE_DIR = path.join(LEGACY_RUNTIME_DIR, "cli-profile");
const HOST_SRC = path.join(ROOT, "native-host", "host.mjs");
const FG_SWIFT_SRC = path.join(ROOT, "native-host", "mac-foreground", "stagefinch-fg.swift");
const SERVER_SRC = path.join(ROOT, "mcp", "server.mjs");
// bin 入口（stagefinch / borrow-login / cli-browser 这些子命令）也是运行时
// 的一员：它 import 的 mcp/ 模块同样要装过去——0.55.x 就漏了 update-cli.mjs，
// launcher-provenance 按 mcp/ 全目录比对时当场红出来。
const BIN_SRC = path.join(ROOT, "bin", "stagefinch.mjs");
const HOST_PATH = path.join(RUNTIME_DIR, "host.mjs");
const SERVER_PATH = path.join(RUNTIME_DIR, "server.mjs");
/**
 * server.mjs / host.mjs 会 import 的本仓模块，**从源码里扫出来，不手写清单**。
 *
 * 这里原来是一张手维护的表，附言写着「以后 mcp/ 下再加文件记得加进这个表」。
 * 0.29.0 加 update-notice.mjs 时没人记得，于是装出来的 server 在 import 阶段就崩，
 * agent 那边只看到一句 Connection closed；而 `--check` 查的是同一张表，报绿。
 * 一张要靠人记得去改的表，迟早会漏——所以改成从入口文件递归扫真实的 import。
 *
 * 扫描规则：
 *   - 静态 `from "./x"` 和动态 `import("./x")` 都算（server.mjs 对 cdp/bridge.mjs
 *     就是动态 import 的，漏了它 CLI 模式会在起浏览器那一刻才炸）。
 *   - 解析不到的相对路径直接跳过：host.mjs 里那句
 *     `existsSync(HERE/token.mjs) ? "./token.mjs" : "../mcp/token.mjs"`
 *     写的是**运行时摊平后**的布局，在源码树里不存在，跳过它正好只留下有效的那支。
 *   - 只收 mcp/ 底下的，返回相对 mcp/ 的路径（= 它们在运行时目录里的位置）。
 */
const MCP_DIR = path.join(ROOT, "mcp");
function scanDeps(entryAbs, out = new Set(), baseDir = MCP_DIR) {
  let src;
  try {
    src = fs.readFileSync(entryAbs, "utf8");
  } catch {
    return out;
  }
  const specs = [
    ...src.matchAll(/(?:from|import)\s*\(?\s*["'](\.[^"']+)["']/g),
  ].map((m) => m[1]);
  for (const spec of specs) {
    const abs = path.resolve(path.dirname(entryAbs), spec);
    if (!fs.existsSync(abs)) continue; // 运行时布局的那一支，源码树里没有
    const rel = path.relative(baseDir, abs);
    if (rel.startsWith("..") || path.isAbsolute(rel)) continue; // 目标目录之外的不搬
    if (out.has(rel)) continue;
    out.add(rel);
    scanDeps(abs, out, baseDir);
  }
  return out;
}
const SERVER_DEPS = [...scanDeps(SERVER_SRC, scanDeps(HOST_SRC, scanDeps(BIN_SRC)))].sort();
/**
 * CLI/headless 模式（AGENT_IN_CHROME_LAUNCH=1）会把 extension/sw.js **当模块 import**
 * 进 MCP server 进程当工具层，所以运行时目录里也要有它。
 *
 * 注意这份拷贝**不是 Chrome 加载的那份**：Chrome 加载的是用户当初「加载已解压」
 * 时指的那个源码目录。改了 extension/ 之后，桌面模式要重载扩展，CLI 模式要
 * 重跑一次 install.mjs（否则 CLI 模式跑的是旧工具层）。
 */
const EXT_DIR = path.join(ROOT, "extension");
const EXT_FILES = [
  "sw.js",
  "manifest.json",
  ...[...scanDeps(path.join(EXT_DIR, "sw.js"), new Set(), EXT_DIR)].sort(),
];
/**
 * npx 用户「加载已解压」的稳定目录。npx 下 ROOT 是 ~/.npm/_npx/<hash>/…，两条硬理由：
 *   · 路径是不可读的 hash，让用户去 chrome://extensions 里指它等于让他抄一串乱码；
 *   · `npm cache` 清理会把那个目录删掉，Chrome 里的扩展当场变「损坏」。
 * （曾经这里还写着第三条「npx 解析的是 caret 范围——patch 级新版 @latest 不会真的拉新」。
 *  那条是**错的**：dist-tag `latest` 每次都回源解析，npm 8/9/10/11 上均已实测复现，
 *  数据见 mcp/update-cli.mjs 文件头的实验 A/C/D。上面两条与它无关，仍然成立。）
 * 所以安装时把**完整的** extension/ 复制过来（EXT_FILES 那份只有 sw.js+manifest，
 * 是给 CLI 模式当工具层用的，不是能加载的扩展，别复用那个列表），指路一律指这里。
 * git 检出的用户仍指仓库目录：改代码点刷新的开发流不该多一层拷贝。
 */
const EXT_STABLE_DIR = path.join(DATA_DIR, "extension");
const IS_GIT_CHECKOUT = fs.existsSync(path.join(ROOT, ".git"));
/*
 * 「重装一遍」这句话该怎么敲，取决于用户是怎么装的——**每一条修复提示都必须用这个常量**。
 *
 * 以前所有提示写死 `node scripts/install.mjs`。那是维护者的敲法：npx / npm -g 装的用户
 * 没有仓库，`scripts/` 这个目录在他机器上根本不存在，照着敲只会得到一句
 * `Cannot find module`——而这些提示恰恰全长在「已经出问题了」的路径上（server 起不来、
 * 运行时缺模块、令牌没了），也就是他最需要一条能直接照做的命令的时刻。
 * 2026-09-10 用一个空 HOME + tarball 全新装一遍时实测撞到：check 的三条 ✗ 里两条这样指路。
 */
const REINSTALL_CMD = IS_GIT_CHECKOUT ? "node scripts/install.mjs" : `npx ${PKG_NAME}@latest install`;
const WIN = process.platform === "win32";
// Windows 上 Chrome 拉起 native host 走 CreateProcess，认的是 .exe/.bat——
// Chrome 官方 native messaging 示例在 Windows 用的就是 .bat 包装。
const LAUNCHER = path.join(RUNTIME_DIR, WIN ? "native-host-launcher.bat" : "native-host-launcher.sh");
const MCP_LAUNCHER = path.join(RUNTIME_DIR, WIN ? "mcp-launcher.bat" : "mcp-launcher.sh");
const LOCAL_BIN_DIR = path.join(HOME, ".local", "bin");
const MANAGED_CLI_PATH = path.join(LOCAL_BIN_DIR, "stagefinch");
const LEGACY_MANAGED_CLI_PATH = path.join(LOCAL_BIN_DIR, "agent-in-chrome");
const MANAGED_CLI_MARKER = "# stagefinch-managed-cli";
const LEGACY_MANAGED_CLI_MARKER = "# agent-in-chrome-managed-cli";
// Windows 的 native messaging 注册不走目录，走注册表：
// HKCU\Software\<厂商>\NativeMessagingHosts\<host名> 的默认值 = manifest JSON 的绝对路径。
// manifest 文件本身放运行时目录（一份就够，各浏览器的注册表键都指它）。
const WIN_HOST_MANIFEST = path.join(RUNTIME_DIR, `${HOST_NAME}.json`);
const LEGACY_WIN_HOST_MANIFEST = path.join(RUNTIME_DIR, `${LEGACY_HOST_NAME}.json`);

/**
 * 运行时目录里**不归安装器管**的东西，镜像清扫要绕开它们。
 * cli-profile 是 CLI 模式那个浏览器的 user-data-dir（见 mcp/cdp/browser-launch.mjs
 * 的 PROFILE_DIR）：里面是用户的登录态和缓存，清扫碰它就是删用户数据。
 */
const RUNTIME_KEEP_DIRS = new Set(["cli-profile"]);

/**
 * 真的把装好的 MCP server 启动一次，握个手、要一次工具表。
 *
 * 为什么不能只查文件在不在：那正是 0.29.0 漏 update-notice.mjs 时的失效方式——
 * 清单里的文件都在，`--check` 报绿，而 server 在 import 阶段就崩。
 * 这一次启动同时替我们验了：node 绝对路径可用、依赖齐、语法没坏、
 * 装的版本和仓库里的一致（版本对不上就是「改完忘了重装」）。
 *
 * stdin 关掉之后 server 自己会退出，所以可以同步跑完，不用异步编排。
 */
function smokeTestRuntime() {
  const srcVersion = /const VERSION = "([^"]+)"/.exec(fs.readFileSync(SERVER_SRC, "utf8"))?.[1];
  const req =
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {} } }) +
    "\n" +
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) +
    "\n";
  // 用一个**短的临时 socket 路径**跑这一次：我们只想知道「起不起得来、列不列得出工具」，
  // 不需要真的建桥。不换的话，HOME 很深的机器会撞上 unix socket 104 字节上限，
  // 于是这条检查报的是环境的事，不是安装的事（e2e 的临时 HOME 就是这种）。
  const smokeSock = path.join(os.tmpdir(), `sf-check-${process.pid}.sock`);
  let out;
  const opts = {
    input: req,
    encoding: "utf8",
    timeout: 20000,
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, STAGEFINCH_SOCK: smokeSock },
  };
  try {
    // Windows 上这里**必须走真的那个 .bat**。
    //
    // 以前这里绕开 .bat 直接 `node server.mjs`，理由是「execFileSync 一个 .bat 会被
    // Node 以 EINVAL 拒掉，.bat 本身只有两行，验的是同一件事」——不是同一件事：
    // 中文用户名下 .bat 被 cmd 按 GBK 读坏，node 根本找不到 server.mjs（见
    // winLauncherBody 的注释），而这条检查当时报的是绿的。用户拿到的是「自检全绿 +
    // 扩展一句 Native host has exited」，无从下手。绕开 .bat 就等于不查启动器。
    out = WIN ? runBat(MCP_LAUNCHER, [], opts) : execFileSync(MCP_LAUNCHER, [], opts);
  } catch (e) {
    const why = String(e.stderr || e.message || "").trim().split("\n").slice(0, 3).join(" ").slice(0, 240);
    return bad(
      `装好的 MCP server 起不来：${why}\n    → 跑 ${REINSTALL_CMD} 重装；agent 那边看到的会是一句 Connection closed` +
        (WIN ? `\n    （这条是连着启动器一起验的：${path.basename(MCP_LAUNCHER)} 本身被 cmd 读坏时也会报在这里）` : "")
    );
  }
  const msgs = out
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  try {
    fs.unlinkSync(smokeSock);
  } catch {}
  const init = msgs.find((m) => m.id === 1)?.result;
  const tools = msgs.find((m) => m.id === 2)?.result?.tools;
  if (!init) return bad("装好的 MCP server 没能完成 initialize 握手，重装试试");
  if (!tools?.length) return bad("装好的 MCP server 一个工具都没列出来，重装试试");
  if (srcVersion && init.serverInfo?.version !== srcVersion) {
    return warn(
      `装的是 v${init.serverInfo?.version}，${IS_GIT_CHECKOUT ? "仓库里" : "这个包"}是 v${srcVersion} —— 没重装，agent 用的还是旧代码。跑 ${REINSTALL_CMD}`
    );
  }
  ok(`装好的 MCP server 真的起得来（v${init.serverInfo?.version}，${tools.length} 个工具）`);
}

/**
 * 本机进程快照（pid + 完整命令行），**分得清「没有」和「查不了」**。
 *
 * browser-launch.mjs 的 psSnapshot() 把失败咽成了空数组，于是调用方拿到的是
 * 「干净」而不是「查不了」——Windows 上根本没有 /bin/ps，这条自检因此**结构性失明**：
 * 实测种一个真孤儿（chrome.exe 带 --aic-owner=<已死的pid>）再跑 --check，
 * 输出仍是「✓ 没有残留的自启浏览器」。判定逻辑本身没问题（同一个 orphansFrom
 * 喂 Windows 的进程表立刻命中），缺的只是数据源。
 *
 * Windows 用 Get-CimInstance Win32_Process：tasklist 拿不到命令行，wmic 在新版
 * Windows 上已经不装了，CIM 是 Win8 起就有的那条。用 -EncodedCommand 传脚本，
 * 免掉引号转义和 .ps1 执行策略两个雷；结果写临时文件而不是 stdout，理由见函数里。
 * 实测 380~420ms，中文路径的命令行原样带得回来。
 *
 * @returns {{procs: {pid:number,cmd:string}[]|null, err: string|null}}
 */
export function procSnapshot() {
  if (WIN) {
    // 结果**写临时文件**，不走 stdout。
    //
    // 走 stdout 的话就得让 PowerShell 按 UTF-8 输出，而 PS 5.1 唯一的办法是
    // `[Console]::OutputEncoding = UTF8` —— 那一句改的是**共享控制台**的输出代码页，
    // 子进程退出也不会变回来：实测跑完一次 --check，用户终端就永久停在 65001，
    // 后面 reg.exe 的输出连 MUI 语言都从中文掉成了英文。
    // Out-File -Encoding utf8 只影响这一个文件，谁的控制台都不碰（BOM 自己剥掉）。
    const tmp = path.join(os.tmpdir(), `sf-ps-${process.pid}-${Math.random().toString(36).slice(2)}.txt`);
    const script = `
$ProgressPreference = 'SilentlyContinue'
Get-CimInstance Win32_Process -Property ProcessId,CommandLine | ForEach-Object {
  if ($_.CommandLine) { $_.ProcessId.ToString() + "\`t" + ($_.CommandLine -replace "[\`r\`n]", " ") }
} | Out-File -FilePath ${JSON.stringify(tmp)} -Encoding utf8`;
    try {
      execFileSync(
        path.join(SYSTEM32, "WindowsPowerShell", "v1.0", "powershell.exe"),
        ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
        { stdio: ["ignore", "pipe", "pipe"], timeout: 30000 }
      );
      const procs = fs
        .readFileSync(tmp, "utf8")
        .replace(/^﻿/, "")
        .split("\n")
        .map((l) => /^(\d+)\t(.*)$/.exec(l.trim()))
        .filter(Boolean)
        .map((m) => ({ pid: Number(m[1]), cmd: m[2] }));
      return { procs, err: null };
    } catch (e) {
      return { procs: null, err: String(e?.message || e).split("\n")[0].slice(0, 120) };
    } finally {
      try {
        fs.unlinkSync(tmp);
      } catch {}
    }
  }
  try {
    const out = execFileSync("/bin/ps", ["-eo", "pid=,command="], { encoding: "utf8", maxBuffer: 8 << 20 });
    return {
      procs: out
        .split("\n")
        .map((l) => /^\s*(\d+)\s+(.*)$/.exec(l))
        .filter(Boolean)
        .map((m) => ({ pid: Number(m[1]), cmd: m[2] })),
      err: null,
    };
  } catch (e) {
    return { procs: null, err: String(e?.message || e).split("\n")[0].slice(0, 120) };
  }
}

/**
 * 把快照判成一句话。纯函数，好让测试把「查不了 / 干净 / 有孤儿」三种都喂进来——
 * 尤其是「查不了」，那正是这条自检以前假装成「干净」的那一种。
 */
export function strayStatus({ procs, err }, isAlive = pidAlive) {
  if (!procs) return { kind: "unavailable", err, pids: [] };
  // 带上账本读取器：KEEP / 接管 / 烘热特意留下的浏览器不是残留，报出来只会
  // 引着用户去 kill 一个正常服役中的东西。
  // Windows 的命令行里 --user-data-dir=... 常常整段被引号包着，profileDirFrom
  // 会把收尾的引号一起带出来（实测），先剥掉再去读账，不然那些保护在 Windows 上全失效。
  const readRecord = (dir) => readProfileRecord(String(dir).replace(/^"|"$/g, ""));
  const pids = orphansFrom(procs, isAlive, { readRecord });
  return { kind: pids.length ? "stray" : "clean", err: null, pids };
}

/**
 * 连上桥接端点，看对面**出不出题**。返回 "free" | "modern" | "legacy"。
 *
 * 为什么要有这条：0.48.0 把握手换成质询-应答之后，「装完却用不了」多了一种全新的
 * 失效方式——**升级前就在跑的旧版 server 还占着端点当主**。它不会出题，新 host 于是
 * 死等到超时、断开、重连，无限循环；新起的 server 抢不到主、降级成从，同样握不上。
 * 用户看到的只是「更新完反而不能用了」，而要修得去进程表里找一个他压根不知道存在的
 * 进程。对一个**安全升级**来说，这种体验等于劝人回滚。
 * （2026-08-19 实测：旧版 0.47.0 当主时新 host 每 10s 一次握手超时、桥接全程不通；
 *   换成本版当主则 0 次超时、一切正常。）
 *
 * 判据故意选「对面出不出题」而不是「进程的版本号是多少」：版本号只能靠猜（进程启动
 * 时间早于文件 mtime 只是相关、不是因果，跨平台也拿不到统一的启动时间），而出不出题
 * 是**直接测被破坏的那条不变量本身**。抢占端点名的人同样不出题，一并报出来也正确——
 * 那两种情况用户要做的事差不多：找出占着端点的那个进程。
 *
 * 只连、只读、不发任何东西：我们没有令牌要向对面证明，也不该占着对面的握手名额，
 * 拿到第一帧就断开。
 */
export function probeBridgeOwner(endpoint, ms = 1500) {
  return new Promise((resolve) => {
    let done = false;
    const c = net.connect(endpoint);
    const finish = (v) => {
      if (done) return;
      done = true;
      try {
        c.destroy();
      } catch {}
      resolve(v);
    };
    const t = setTimeout(() => finish("legacy"), ms);
    t.unref?.();
    c.setEncoding("utf8");
    c.on("data", (d) => {
      clearTimeout(t);
      finish(/"type"\s*:\s*"challenge"/.test(d) ? "modern" : "legacy");
    });
    c.on("error", () => {
      clearTimeout(t);
      finish("free"); // 连不上：没人在听
    });
    c.on("close", () => {
      clearTimeout(t);
      finish("free");
    });
  });
}

/**
 * 进程表里正在跑我们这份 server.mjs 的都有谁。纯函数，测试直接喂快照。
 *
 * 匹配**装好的那个绝对路径**，不是文件名：别人家插件里叫 server.mjs 的进程满地都是
 * （实测本机就有一个 WorkBuddy 的 weixinpay mcp-server.mjs），而这份名单是要拿去
 * 建议用户结束进程的——按文件名匹配就等于建议他 kill 掉一个支付插件。
 * 两边都归一化分隔符：命令行里正反斜杠都可能出现。
 */
export function serverProcs({ procs, err }, serverPath = SERVER_PATH) {
  if (!procs) return { kind: "unavailable", err, procs: [] };
  const norm = (x) => String(x || "").toLowerCase().split("/").join("\\");
  // 三种都算「我们的 server」：
  //   · 装好的那个绝对路径（最强的证据）
  //   · <仓库>/mcp/server.mjs      —— 开发时直接 node 跑源码的那份
  //   · <任意>/agent-in-chrome/server.mjs —— 装到了别处的运行时
  // 注意**带上分隔符**：光看文件名会把别人家的 server.mjs 一起捞进来
  // （实测本机就有一个 WorkBuddy 的 weixinpay mcp-server.mjs —— 注意它是
  //   "mcp-server.mjs" 而不是 "mcp\\server.mjs"，带分隔符的判据正好把它排除）。
  // 这份名单是要拿去建议用户结束进程的，宁可漏报也不能误伤。
  const needles = [
    norm(serverPath),
    "\\mcp\\server.mjs",
    "\\.stagefinch\\runtime\\server.mjs",
    "\\agent-in-chrome\\server.mjs",
  ];
  const hit = procs.filter((p) => {
    const c = norm(p.cmd);
    return needles.some((n) => c.includes(n));
  });
  return { kind: hit.length ? "found" : "none", err: null, procs: hit };
}

/** 仍在跑旧路径（~/.agent-in-chrome/agent-in-chrome/server.mjs）的活进程 */
function legacyServerProcs({ procs, err }) {
  if (!procs) return [];
  const norm = (x) => String(x || "").toLowerCase().split("/").join("\\");
  return procs.filter((p) => norm(p.cmd).includes("\\.agent-in-chrome\\agent-in-chrome\\server.mjs"));
}

/**
 * 只读诊断握手（`role: "diag"`）：复用本机令牌的质询-应答协议，向运行中的桥接主节点
 * 拉取一帧 `cluster-state` 后立刻关闭。不写盘、不注册会话、不打断任何进行中的工具调用；
 * 面对尚不认识 `role: "diag"` 的旧版主节点（如 v0.64.0）或令牌缺失时平滑回落，绝不抛错。
 */
export function probeClusterState(endpoint, token, ms = 1500) {
  if (!token) return Promise.resolve({ ok: false, reason: "no-token", state: null });
  return new Promise((resolve) => {
    let done = false;
    let buf = "";
    let snonce = null;
    let sawChallenge = false;
    const cnonce = handshakeNonce();
    const c = net.connect(endpoint);
    const finish = (v) => {
      if (done) return;
      done = true;
      clearTimeout(t);
      try {
        c.destroy();
      } catch {}
      resolve(v);
    };
    const t = setTimeout(() => finish({ ok: false, reason: sawChallenge ? "unsupported" : "timeout", state: null }), ms);
    t.unref?.();
    c.setEncoding("utf8");

    const handleLine = (rawLine) => {
      const line = rawLine.trim();
      if (!line) return;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "challenge" && typeof msg.nonce === "string" && msg.nonce && !sawChallenge) {
        sawChallenge = true;
        snonce = msg.nonce;
        const proof = handshakeProof(token, "client", snonce, cnonce);
        try {
          c.write(JSON.stringify({ type: "hello", role: "diag", pid: process.pid, nonce: cnonce, proof }) + "\n");
        } catch {
          finish({ ok: false, reason: "write-failed", state: null });
        }
        return;
      }
      if (msg.type === "welcome") {
        if (typeof msg.proof === "string" && snonce) {
          const expected = handshakeProof(token, "server", snonce, cnonce);
          if (!timingSafeEqualStr(msg.proof, expected)) {
            finish({ ok: false, reason: "impostor", state: null });
          }
        }
        return;
      }
      if (msg.type === "cluster-state") {
        if (typeof msg.proof === "string" && snonce) {
          const expected = handshakeProof(token, "server", snonce, cnonce);
          if (!timingSafeEqualStr(msg.proof, expected)) {
            finish({ ok: false, reason: "impostor", state: null });
            return;
          }
        }
        finish({ ok: true, reason: null, state: msg });
        return;
      }
      if (msg.type === "error") {
        finish({ ok: false, reason: msg.code || "unsupported", message: msg.message || "", state: null });
      }
    };

    c.on("data", (d) => {
      buf += d;
      let idx;
      while (!done && (idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        handleLine(line);
      }
    });
    c.on("end", () => {
      if (!done && buf.trim()) handleLine(buf);
      finish({ ok: false, reason: sawChallenge ? "unsupported" : "closed", state: null });
    });
    c.on("error", () => finish({ ok: false, reason: "connect-error", state: null }));
    c.on("close", () => finish({ ok: false, reason: sawChallenge ? "unsupported" : "closed", state: null }));
  });
}

function readTokenReadOnly(sockPath) {
  const dirs = [dataDirFor(sockPath)];
  if (dirs[0] !== DATA_DIR) dirs.push(DATA_DIR);
  for (const dir of dirs) {
    try {
      const tok = fs.readFileSync(tokenPath(dir), "utf8").trim();
      if (tok) return tok;
    } catch {}
  }
  return "";
}

/** 校验 ~/.stagefinch/config.json（纯只读，支持 STAGEFINCH_SOCK 对应的数据目录）。 */
function checkConfig() {
  const sock = readEnv("SOCK");
  const primaryDir = sock ? dataDirFor(sock) : DATA_DIR;
  const primaryFile = path.join(primaryDir, "config.json");
  const fallbackFile = path.join(DATA_DIR, "config.json");
  const cfgPath = fs.existsSync(primaryFile)
    ? primaryFile
    : primaryFile !== fallbackFile && fs.existsSync(fallbackFile)
      ? fallbackFile
      : primaryFile;
  const r = loadConfigSync(cfgPath);
  if (r.source === "error" || r.value === null) {
    bad(`配置文件无效（${cfgPath}，启动时将失败关闭）：${(r.problems || []).join("；")}`);
    return { loaded: r, cfgPath };
  }
  if (r.source === "default") {
    skip(`配置文件尚未创建（${cfgPath}，使用默认：工具档位 full · 默认配置未指定 · 已开域名线索开启）`);
    return { loaded: r, cfgPath };
  }
  const tier = r.value.tools?.profile || "full";
  const cp = r.value.chromeProfiles;
  const defaultId = cp?.defaultId || null;
  const defaultLabel = defaultId && cp?.profiles?.[defaultId]?.label ? cp.profiles[defaultId].label : null;
  const shareHostHints = cp ? cp.shareHostHints !== false : true;
  const namedCount =
    cp?.profiles && typeof cp.profiles === "object"
      ? Object.values(cp.profiles).filter((v) => v && (v.label || v.note)).length
      : 0;
  const parts = [
    `工具档位 ${tier}`,
    `默认配置 ${defaultId ? (defaultLabel ? `${defaultLabel} (${defaultId})` : defaultId) : "未指定"}`,
    `已开域名线索 ${shareHostHints ? "开启" : "已关闭"}`,
  ];
  if (namedCount > 0) parts.push(`已命名 ${namedCount} 个配置`);
  if (r.problems?.length) {
    warn(`配置文件已加载（${cfgPath}：${parts.join(" · ")}），但存在非致命问题：${r.problems.join("；")}`);
  } else {
    ok(`配置文件正常（${cfgPath}：${parts.join(" · ")}）`);
  }
  return { loaded: r, cfgPath };
}

/** 桥接端点现在什么状态。install 与 --check 共用一套判定，免得两边说法不一致。 */
async function bridgeState({ inspectCluster = false } = {}) {
  const sock = readEnv("SOCK") || path.join(DATA_DIR, "bridge.sock");
  const endpoint = bridgeEndpoint(sock);
  const owner = await probeBridgeOwner(endpoint);
  let cluster = null;
  if (owner === "modern" && inspectCluster) {
    cluster = await probeClusterState(endpoint, readTokenReadOnly(sock));
  }
  // 只有出问题时才去翻进程表：那一趟在 Windows 上要起 PowerShell，不便宜
  return { sock, endpoint, owner, cluster, stale: owner === "legacy" ? serverProcs(procSnapshot()) : null };
}

/** 把 bridgeState 的结果说成人话。 */
function reportBridge({ owner, cluster, stale }, cfgInfo = null) {
  if (owner === "free") return skip("未建立 —— agent 没在跑，或 MCP server 没起来");
  if (owner === "modern") {
    if (cluster?.ok && cluster.state) {
      const st = cluster.state;
      const pidText = st.ownerPid != null ? `owner pid ${st.ownerPid}` : "owner 在线";
      const verText = st.ownerVersion ? ` · v${st.ownerVersion}` : "";
      ok(`已建立，本版握手（${pidText}${verText}）`);

      const list = Array.isArray(st.profiles) ? st.profiles : [];
      const cfgProfiles = cfgInfo?.loaded?.value?.chromeProfiles?.profiles || {};
      const defaultId = st.defaultProfileId ?? null;
      if (defaultId) {
        const hitOnline = list.find((p) => (p.profileId || p.id) === defaultId);
        const defLabel =
          hitOnline?.label || st.offlineDefault?.label || cfgProfiles[defaultId]?.label || null;
        const defName = defLabel ? `${defLabel} (${defaultId})` : defaultId;
        if (st.defaultOnline) {
          ok(`默认配置文件：${defName} [在线]`);
        } else {
          warn(
            `默认配置文件：${defName} [当前离线] —— 严格失败关闭：恢复在线或更改默认前，未显式指定配置的工具调用将被拒绝`
          );
        }
      } else {
        skip("默认配置文件：未指定（单配置在线自动直连；2 个及以上需显式指定或在弹窗设为默认）");
      }

      if (list.length === 0) {
        skip("在线 Chrome 配置文件：0 个（打开已安装 Stagefinch 扩展的 Chrome 窗口后自动接入）");
      } else {
        ok(`在线 Chrome 配置文件：${list.length} 个`);
        const distinctVers = new Set(list.map((p) => p.version || p.extensionVersion).filter(Boolean));
        for (const p of list) {
          const pid = p.profileId || p.id || "(未知)";
          const name = p.label ? `${p.label} (${pid})` : `未命名 (${pid})`;
          const isDef = !!(p.isDefault || (defaultId && pid === defaultId));
          const ver = p.version || p.extensionVersion || null;
          const sessCount = Number(p.activeSessions ?? p.sessions ?? 0) || 0;
          const tabCount = p.openTabCount ?? p.tabs ?? null;
          const parts = [];
          if (isDef) parts.push("[默认]");
          if (p.browser) parts.push(p.browser);
          parts.push(ver ? `ext v${ver}` : "ext 版本未知");
          parts.push(sessCount > 0 ? `${sessCount} 个活跃会话` : "空闲");
          if (tabCount != null) parts.push(`${tabCount} 页`);
          if (p.note) parts.push(`备注：${p.note}`);

          const ownerMismatch = !!(ver && st.ownerVersion && ver !== st.ownerVersion);
          const siblingMismatch = !!(ver && distinctVers.size > 1);
          if (ownerMismatch || siblingMismatch) {
            const why = ownerMismatch
              ? `版本与 MCP server v${st.ownerVersion} 不一致`
              : "与其他在线配置文件扩展版本不一致";
            warn(`  ${name} · ${parts.join(" · ")}（${why}）`);
          } else {
            console.log(`    · ${name} · ${parts.join(" · ")}`);
          }
        }
      }
      return;
    }
    if (cluster?.reason === "impostor") {
      return bad("桥接端点反向证明未通过：占着端点的进程拿不出本机令牌");
    }
    ok("已建立，且对面走的是本版握手（agent 侧的 MCP server 在跑）");
    if (cluster && cluster.reason === "no-token") {
      skip("未找到本地桥接令牌，跳过在线配置文件集群探测");
    } else if (cluster && !cluster.ok) {
      skip("主节点未返回多配置集群快照（可能仍是旧版 MCP server，重连 MCP 后可查看全部在线配置文件）");
    }
    return;
  }

  const hasPids = !!stale && stale.kind === "found" && stale.procs.length > 0;
  const who =
    !stale || stale.kind === "unavailable"
      ? "\n    （进程表查不了，请自己在任务管理器里找 node.exe）"
      : hasPids
        ? "\n    本机在跑的我们的 server：" +
          stale.procs.map((p) => "pid " + p.pid).join("、") +
          "（占着端点的是其中之一——零依赖下拿不到管道属主的 pid，只能把在跑的都列出来）"
        : "\n    进程表里没认出我们自己的 server —— 可能它是从别处跑起来的，也可能是别的程序占着这个端点名";
  const why = WIN
    ? "这条桥现在是**不通**的：本版拨号方在管道上等不到出题就一个字节都不发（fail-closed，令牌不会泄露，但也连不上）。"
    : "unix socket 上本版会退回老握手，所以还能用；但两边版本不一致，建议一并升上来。";
  (WIN ? bad : warn)(
    "端点有人占着，但对面不出题 —— 多半是升级前就在跑的旧版 MCP server。\n    " +
      why +
      who +
      "\n    修：先把还开着的 agent 客户端里的 MCP 重连一次（Claude Code / WorkBuddy 跑 /mcp）；" +
      (hasPids
        ? "\n    重连仍不通，再从上面那些进程里挑着结束 —— 客户端下次用到时会自己重起新版。"
        : "\n    仍不通的话，在任务管理器里找占着这个端点的 node.exe 结束掉。")
  );
}

/**
 * 报告「我们自己留下的、主人已经死了的浏览器」。
 *
 * 为什么这条要放在自检里：孤儿最实际的危害是**用户的 Chrome 打不开**——它用的是
 * 同一个浏览器（macOS 只认 app bundle，Windows 上表现为「Chrome 已在运行」），
 * 于是点图标只会激活这个没有窗口的进程。用户遇到时的第一反应是「Chrome 坏了」，绝不会想到跟这个工具有关。
 * 所以必须由我们主动说出来，并给一条能照做的命令。
 */
function checkStrayBrowsers() {
  const st = strayStatus(procSnapshot());
  if (st.kind === "unavailable")
    // 「查不了」必须说出来。以前这里是 return，用户看到的是一句「✓ 没有残留」——
    // 一条永远为真的绿，比没有这条检查更糟。
    return warn(`查不了本机进程表（${st.err}），这条没法判：残留的自启浏览器要靠你自己看`);
  if (st.kind === "clean") return ok("没有残留的自启浏览器");
  warn(
    `发现 ${st.pids.length} 个残留的浏览器进程（pid ${st.pids.join(", ")}）：它们是本工具起的，` +
      `主人已经退出但没收干净。\n    它们用的是你自己那个浏览器——` +
      (WIN
        ? `你可能会看到「Chrome 已在运行」、点图标没反应。\n    收掉：taskkill /PID ${st.pids.join(" /PID ")} /F`
        : `macOS 只认 app bundle，会因此认为「Chrome 已在运行」，你点 Dock 图标可能什么都不会发生。\n    收掉：kill ${st.pids.join(" ")}`)
  );
}

/*
 * 原子替换：拷到**同目录**的临时名，再 rename 盖上去。三件事都靠它——
 *   不存在「文件缺失」的窗口：正在并发拉起 host/server 的 Chrome 或 agent 客户端
 *   不会撞见 ENOENT（升级恰好发生在拉起的那一刻，是最常见也最难复现的失败）；
 *   正在跑的旧进程继续用旧 inode，内核层面互不干扰——它们的 import 缓存和文件
 *   映射都指向被替换掉的那个 inode，不会读到半截新文件；
 *   也从不「原地截断重写」一个可能正被读取或执行的文件。
 * 同目录是硬要求：跨设备的 rename 会 EXDEV，而 os.tmpdir() 在很多机器上是另一个卷。
 *
 * Windows 上 rename 盖不到一个正被别的进程打开着的目标（NTFS 没有「替换已打开
 * 文件」的 POSIX 语义，rename 报 EPERM）。这时走「让位舞步」：旧文件先改名让位——
 * 它自己的打开句柄跟着旧名字走，内容一个字节不动；新文件立刻顶上原名；旧名字
 * 尽力而为地删（被握着时是 delete-pending，握着它的进程一退出系统才真删）。
 * 代价是两次 rename 之间有几微秒的 ENOENT 窗口，只在「目标正被握着」这一种
 * 情形付出；常规升级（没人握着）仍然走上面的单次 rename，一个窗口都没有。
 */
function replaceAtomically(from, to, mode = 0o644) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  const tmp = `${to}.incoming-${process.pid}`;
  fs.copyFileSync(from, tmp);
  // Windows 没有 Unix 权限位（chmod 在那儿只有只读位有意义，能不能跑看扩展名），别调
  if (!WIN) fs.chmodSync(tmp, mode);
  try {
    fs.renameSync(tmp, to);
    return;
  } catch (e) {
    if (!WIN || !["EPERM", "EACCES", "EBUSY"].includes(e.code)) {
      try {
        fs.unlinkSync(tmp);
      } catch {}
      throw e;
    }
  }
  const stale = `${to}.stale-${process.pid}`;
  try {
    fs.renameSync(to, stale);
  } catch (e2) {
    try {
      fs.unlinkSync(tmp);
    } catch {}
    throw e2;
  }
  try {
    fs.renameSync(tmp, to);
  } catch (e3) {
    // 顶不上去就把旧文件请回原位：升级失败也不能把运行时留在半拆的状态
    try {
      fs.renameSync(stale, to);
    } catch {}
    try {
      fs.unlinkSync(tmp);
    } catch {}
    throw e3;
  }
  try {
    fs.unlinkSync(stale);
  } catch {}
}

/*
 * 这一次要装进运行时的全部文件：[相对 RUNTIME_DIR 的路径, 源文件, 权限位]。
 * 它同时是**镜像语义**的依据——不在这张表里的旧文件会被清掉（见 sweepRuntime）。
 */
function runtimeManifest() {
  return [
    ["host.mjs", HOST_SRC, 0o755],
    ["server.mjs", SERVER_SRC, 0o755],
    ...SERVER_DEPS.map((d) => [d, path.join(ROOT, "mcp", d), 0o644]),
    ...EXT_FILES.map((f) => [path.join("extension", f), path.join(ROOT, "extension", f), 0o644]),
    // 前台归还 helper 的**源码**跟着装过去（二进制由 doForegroundHelper 现编，
    // 见 native-host/mac-foreground/build.mjs 的文件头：为什么不随包发预编译产物）。
    // 只在 macOS 上有意义，别的平台连源码都不用摊
    ...(process.platform === "darwin" ? [[path.join("mac-foreground", "stagefinch-fg.swift"), FG_SWIFT_SRC, 0o644]] : []),
  ];
}

/**
 * 镜像语义：仓库里改名/删掉的模块不许在运行时里残留。
 *
 * 以前这里是一张手写的 STALE 表（只有一条 browser-launch.mjs）。要靠人记得去改的表
 * 迟早会漏，而漏掉的后果不是「多个没用的文件」：运行时里同时躺着新旧两份同名模块时，
 * 下一个人分不清哪个是活的；真出事的形态是 server.mjs 换了个模块名之后，旧模块还在，
 * 谁也看不出这台机器跑的到底是哪一份代码。改成从清单反推。
 *
 * **只清安装器自己那类文件**，不做「整目录镜像」：运行时目录里还住着 cli-profile
 * （用户的浏览器数据）、日志、socket，以及用户自己手搓的脚本（本机就有一个
 * mcp-launcher-headless.sh 是人手工建的）。一刀切的镜像会把这些一并删掉——
 * 那是删用户的东西，比残留严重得多。所以清扫范围限定在：
 *   · 任意层级的 *.mjs（= 仓库模块在运行时里的形态，改名/删除的正是这一类）
 *   · extension/ 目录下的一切（那整个目录就是我们摊出来的）
 *   · *.incoming-*（上一次替换崩在半路留下的临时文件）
 *   · *.stale-*（Windows 让位舞步留下的旧文件：被握着时删不掉，进程退出后才真删；
 *     万一哪次没删成，下一轮安装在这里兜底收走）
 * 启动器（*.sh / *.bat）不清：它们每次安装都会重写，而按名字清会误伤手工建的那些。
 */
function sweepRuntime(keep) {
  const removed = [];
  const owned = (rel, name) =>
    name.endsWith(".mjs") ||
    /\.incoming-\d+$/.test(name) ||
    /\.stale-\d+$/.test(name) ||
    rel.split(path.sep)[0] === "extension";
  const walk = (dir, rel) => {
    let ents;
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const childRel = rel ? path.join(rel, e.name) : e.name;
      const child = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (RUNTIME_KEEP_DIRS.has(childRel)) continue;
        walk(child, childRel);
        continue;
      }
      if (!e.isFile() || !owned(childRel, e.name)) continue;
      if (keep.has(childRel)) continue;
      try {
        fs.unlinkSync(child);
        removed.push(childRel);
      } catch {}
    }
  };
  walk(RUNTIME_DIR, "");
  return removed;
}

function syncRuntime() {
  // 数据目录从建出来那一刻就得是 0700：以前这里无 mode 递归创建（umask 下 0755），
  // 到 doToken 才收紧，首次安装有数秒窗口别的用户能进来。ensureDataDir 会对已存在
  // 的目录再收一遍，这里管住「第一次就建对」。
  ensureDataDir(DATA_DIR);
  fs.mkdirSync(RUNTIME_DIR, { recursive: true });
  // 运行时目录下的 extension/sw.js 及其子模块是原生静态 ESM：放一份 {"type":"module"}，
  // 避免 CLI 模式在无仓库根目录的运行时路径下触发 Node 的 MODULE_TYPELESS_PACKAGE_JSON 二次解析告警。
  const rtPkg = path.join(RUNTIME_DIR, "package.json");
  const rtPkgContent = '{"type":"module"}\n';
  if (!fs.existsSync(rtPkg) || fs.readFileSync(rtPkg, "utf8") !== rtPkgContent) {
    fs.writeFileSync(rtPkg, rtPkgContent, { mode: 0o644 });
  }
  const manifest = runtimeManifest();
  for (const [rel, src, mode] of manifest) replaceAtomically(src, path.join(RUNTIME_DIR, rel), mode);
  // npx 用户的「加载已解压」目录：完整拷贝（含 popup/about/icons），路径稳定。
  // 它在 DATA_DIR 下、不在 RUNTIME_DIR 里，所以不参与上面的镜像清扫。
  if (!IS_GIT_CHECKOUT) {
    fs.rmSync(EXT_STABLE_DIR, { recursive: true, force: true });
    fs.cpSync(path.join(ROOT, "extension"), EXT_STABLE_DIR, { recursive: true });
  }
  // 清扫放在同步**之后**：拷贝中途抛出来时，运行时至少还是上一版完整的样子
  return sweepRuntime(new Set(manifest.map(([rel]) => rel)));
}

/**
 * 运行时清单文件与仓库源码的**内容**漂移。返回 [{ rel, why }]，why 是
 * "missing"（运行时缺）或 "differ"（内容不一致）；源文件自己读不到的条目跳过
 * （npx 安装里不随包发的那几个，比如 darwin 限定的 swift 源码）。
 *
 * 为什么光有 smokeTestRuntime 不够：它只能证明「起得来、版本号对」，而版本号写在
 * server.mjs 一处——host.mjs、token.mjs 这些依赖各自漂移时（半截拷贝、手工改动、
 * npx 缓存升了而运行时没跟），server 照样起来、版本照样报新，跑的却是两套拼出来的
 * 代码。这正是「同一台机器上主和从行为不一致」那类怪病的一个来源。
 *
 * 判据**只用内容，一个字都不看 mtime**：Windows 的 CopyFileW 在拷贝时会保留源文件的
 * 修改时间，运行时里所有 .mjs 的 mtime 永远等于源文件的 mtime，跟「上次同步是什么
 * 时候」毫无关系——2026-09-28 排查「双实例」时，它把一次全量同步伪装成了「只更新了
 * 两个文件的半截部署」（runtime 的 CreationTime 才是拷贝发生的时刻，但跨平台没有
 * 统一的创建时间可读）。读进来逐字节比，是最笨也最不会说谎的办法。
 */
export function runtimeDrift(manifest = runtimeManifest(), runtimeDir = RUNTIME_DIR) {
  const out = [];
  for (const [rel, src] of manifest) {
    let srcBuf;
    try {
      srcBuf = fs.readFileSync(src);
    } catch {
      continue;
    }
    let dstBuf;
    try {
      dstBuf = fs.readFileSync(path.join(runtimeDir, rel));
    } catch {
      out.push({ rel, why: "missing" });
      continue;
    }
    if (!srcBuf.equals(dstBuf)) out.push({ rel, why: "differ" });
  }
  return out;
}

// Chrome 和 agent 桌面端都是 GUI 应用，PATH 里没有 nvm / homebrew 的 node——
// `#!/usr/bin/env node` 在它们手里必然 ENOENT。所以到处都必须写绝对路径。
// 用跑安装脚本的这个 node（process.execPath 是绝对路径），不依赖调用方的 PATH。
function resolveRuntime() {
  return { command: process.execPath, env: {}, label: `系统 node (${process.execPath})` };
}
const RUNTIME = resolveRuntime();

const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

const ok = (s) => console.log(`  \x1b[32m✓\x1b[0m ${s}`);
const skip = (s) => console.log(`  \x1b[90m·\x1b[0m ${s}`);
const warn = (s) => console.log(`  \x1b[33m!\x1b[0m ${s}`);
/**
 * ✗ 一律经过这里，并且**计数**——退出码就是从这个计数来的。
 *
 * 以前 --check 无论多少条红都退 0：CI、`npm run check`、以及任何 `&&` 串起来的
 * 命令都看不出失败，人只能靠眼睛读输出。红字必须同时是退出码。
 */
let problems = 0;
const bad = (s) => {
  problems++;
  console.log(`  \x1b[31m✗\x1b[0m ${s}`);
};

// ------------------------------------------------------------ 卸载的容错

/**
 * 卸载没收干净的东西，最后统一交代（见 printOutro）。
 * 「没报错」和「真的清干净了」是两回事，用户有权知道剩了什么、为什么。
 */
const LEFTOVERS = [];

/**
 * 一步失败不许阻断其余步骤。
 *
 * 卸载以前是**一条直线**：RUNTIME_DIR 里有 cli-profile（浏览器的 user-data-dir），
 * Chrome 还开着的时候 rmSync 在 Windows 上抛 EPERM（Chrome 把 profile 里的文件
 * 映射/锁住了，这一条是 Windows 专属：POSIX 上 unlink 一个开着的文件照样成功）。
 * 而那一抛的位置**在注册表清理之前**——注册表键、agent 配置、skill/command、
 * 令牌全都轮不到执行，卸载以一段堆栈收场，用户以为卸干净了，其实几乎什么都没卸。
 * run() 和 bin/agent-in-chrome.mjs 都没有 try/catch，所以兜底只能在这里。
 */
function step(what, fn) {
  try {
    return fn();
  } catch (e) {
    stepFailed(what, e);
    return undefined;
  }
}

/** step 的 async 版：同步的 try/catch 兜不住一个 rejected promise（runAgents 是 async 的） */
async function stepAsync(what, fn) {
  try {
    return await fn();
  } catch (e) {
    stepFailed(what, e);
    return undefined;
  }
}

function stepFailed(what, e) {
  const why = String(e?.code || e?.message || e).slice(0, 160);
  bad(`${what} 失败：${why}（其余步骤照常继续）`);
  LEFTOVERS.push({ what, why });
}

/**
 * 逐个删，一个删不掉不影响别的。
 *
 * fs.rmSync(recursive) 是遇到第一个删不掉的就整棵放弃：Chrome 锁着
 * cli-profile 里的一个文件，host.mjs / server.mjs / 启动器这些**该删也删得掉的**
 * 就跟着一起留下了。这里改成自己走一遍，把能删的都删掉，剩下的如实报出来。
 * maxRetries 交给 Node：Windows 上杀进程之后句柄释放有延迟，重试几次就好了。
 */
function removeTree(target) {
  const failed = [];
  const walk = (p) => {
    let st;
    try {
      st = fs.lstatSync(p);
    } catch {
      return; // 本来就没有
    }
    if (st.isDirectory() && !st.isSymbolicLink()) {
      let entries = [];
      try {
        entries = fs.readdirSync(p);
      } catch (e) {
        failed.push([p, e.code || e.message]);
        return;
      }
      for (const e of entries) walk(path.join(p, e));
    }
    try {
      fs.rmSync(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch (e) {
      failed.push([p, e.code || e.message]);
    }
  };
  walk(target);
  return failed;
}

/** 删一棵树并如实汇报：删干净了报 ✓，没删干净报 ✗ 并记进 LEFTOVERS */
function removeAndReport(label, target, hint = "") {
  if (!fs.existsSync(target)) return skip(`${label}: 本来就没有`);
  const failed = removeTree(target);
  if (!failed.length) return ok(`${label}已移除 ${target}`);
  const [first, code] = failed[0];
  bad(
    `${label}没能全部移除（${failed.length} 项没删掉，第一个：${first} — ${code}）` +
      (hint ? `\n    ${hint}` : "")
  );
  LEFTOVERS.push({ what: label, why: `${failed.length} 项残留于 ${target}`, hint });
}

// ------------------------------------------------------- 浏览器 host 目录

/*
 * 候选浏览器（名字 + profile 根目录），**不过滤存在性**。
 * 从 browserDirs 里拆出来，是因为「一个都没找到」那条 ✗ 要把找过哪几家说出来——
 * 只说「没找到」的话，用户既不知道自己那个浏览器在不在支持之列，也不知道下一步干什么。
 */
function browserCandidates() {
  const mac = path.join(HOME, "Library", "Application Support");
  const lin = path.join(HOME, ".config");
  const candidates =
    process.platform === "darwin"
      ? [
          ["Chrome", path.join(mac, "Google/Chrome")],
          ["Chrome Beta", path.join(mac, "Google/Chrome Beta")],
          ["Chrome Canary", path.join(mac, "Google/Chrome Canary")],
          ["Chromium", path.join(mac, "Chromium")],
          ["Edge", path.join(mac, "Microsoft Edge")],
          ["Brave", path.join(mac, "BraveSoftware/Brave-Browser")],
          ["Vivaldi", path.join(mac, "Vivaldi")],
          ["Opera", path.join(mac, "com.operasoftware.Opera")],
          ["Arc", path.join(mac, "Arc/User Data")],
        ]
      : [
          ["Chrome", path.join(lin, "google-chrome")],
          ["Chromium", path.join(lin, "chromium")],
          ["Edge", path.join(lin, "microsoft-edge")],
          ["Brave", path.join(lin, "BraveSoftware/Brave-Browser")],
          ["Vivaldi", path.join(lin, "vivaldi")],
        ];
  return candidates;
}

function browserDirs() {
  // 只装到真实存在的浏览器配置目录，不给没装的浏览器凭空造目录
  return browserCandidates()
    .filter(([, base]) => fs.existsSync(base))
    .map(([name, base]) => [name, path.join(base, "NativeMessagingHosts"), base]);
}

function hostManifest(name = HOST_NAME) {
  return {
    name,
    description: "Stagefinch native host",
    path: LAUNCHER,
    type: "stdio",
    allowed_origins: EXT_IDS.map((id) => `chrome-extension://${id}/`),
  };
}

/**
 * 判断该浏览器里已装载的 Stagefinch 扩展是否全部支持新 native host 名（dev.stagefinch.host）。
 * 直接检查扩展源码 sw.js 是否含 `"dev.stagefinch.host"`，不依赖版本号猜测：
 *   - 找到至少一个已装载扩展且全部支持 → true（可安全清理旧 org.liangai.agent_in_chrome 清单）
 *   - 未找到扩展，或任一已装载扩展仍不支持（例如 CWS 尚未推新版）→ false（升级期保留旧清单兜底）
 */
function browserExtensionSupportsNewHost(browserBase) {
  if (!browserBase || !fs.existsSync(browserBase)) return false;
  const swFiles = [];
  let profiles = [];
  try {
    profiles = fs.readdirSync(browserBase);
  } catch {
    return false;
  }
  const latestSwInExtDir = (extDir) => {
    try {
      const vers = fs
        .readdirSync(extDir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith("."))
        .map((e) => e.name)
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
      for (let i = vers.length - 1; i >= 0; i--) {
        const sw = path.join(extDir, vers[i], "sw.js");
        if (fs.existsSync(sw)) return sw;
      }
    } catch {}
    return null;
  };
  for (const p of profiles) {
    const dir = path.join(browserBase, p);
    if (
      !fs.existsSync(path.join(dir, "Preferences")) &&
      !fs.existsSync(path.join(dir, "Secure Preferences")) &&
      !fs.existsSync(path.join(dir, "Extensions"))
    )
      continue;
    for (const id of EXT_IDS) {
      const sw = latestSwInExtDir(path.join(dir, "Extensions", id));
      if (sw) swFiles.push(sw);
    }
    for (const f of ["Secure Preferences", "Preferences"]) {
      const file = path.join(dir, f);
      if (!fs.existsSync(file)) continue;
      try {
        const settings = JSON.parse(fs.readFileSync(file, "utf8"))?.extensions?.settings;
        for (const id of EXT_IDS) {
          const s = settings?.[id];
          if (!s || !s.path) continue;
          const sw = path.join(s.path, "sw.js");
          if (fs.existsSync(sw)) swFiles.push(sw);
        }
      } catch {}
    }
  }
  const uniq = [...new Set(swFiles)];
  if (!uniq.length) return false;
  return uniq.every((sw) => {
    try {
      const src = fs.readFileSync(sw, "utf8");
      return src.includes(`"${HOST_NAME}"`) || src.includes(`'${HOST_NAME}'`);
    } catch {
      return false;
    }
  });
}

/** 检测 Chrome 是否有 profile 仍以「加载已解压」方式指向指定扩展目录 */
function chromeLoadsUnpackedFrom(extDir) {
  if (!fs.existsSync(CHROME_BASE)) return false;
  const want = path.resolve(extDir);
  let profiles = [];
  try {
    profiles = fs.readdirSync(CHROME_BASE);
  } catch {
    return false;
  }
  for (const p of profiles) {
    const dir = path.join(CHROME_BASE, p);
    for (const f of ["Secure Preferences", "Preferences"]) {
      const file = path.join(dir, f);
      if (!fs.existsSync(file)) continue;
      try {
        const settings = JSON.parse(fs.readFileSync(file, "utf8"))?.extensions?.settings;
        for (const id of EXT_IDS) {
          const s = settings?.[id];
          if (s?.path && path.resolve(s.path) === want) return true;
        }
      } catch {}
    }
  }
  return false;
}

// ------------------------------------------- Windows：注册表版的 host 注册
//
// Windows 上 Chromium 系不扫 NativeMessagingHosts 目录，只查注册表；
// 每家浏览器一个键，值指向同一份 manifest 文件。reg.exe 在 System32 里，
// 机器上必然有，用它就不用引原生模块（零依赖是硬约束）。
const LOCALAPPDATA = process.env.LOCALAPPDATA || path.join(HOME, "AppData", "Local");
/**
 * 注册表根前缀。默认就是真实的 `HKCU\Software`。
 *
 * 之所以做成可换的：Windows 的安装器路径以前**一行自动化测试都没有**——e2e 的 K 段
 * 靠「HOME 指到临时目录」把安装器关进沙盒，而注册表键是全局的，跟 HOME 无关，
 * 于是整段在 Windows 上跳过。中文路径那两个必现缺陷就是从这个洞里漏出去的。
 * 有了这个前缀，测试可以把写入引到自造的 HKCU\Software\aic-e2e-<pid> 上，
 * 真实的浏览器键一根汗毛都不碰。
 *
 * 守卫：只接受 HKCU\Software 下的单层测试键名，别的一律**直接报错退出**，
 * 不许悄悄回落到真实根。
 *
 * 「不合法就当没设」是我第一版的写法，当场就付出了代价：写验收脚本时环境变量的
 * 反斜杠被 shell 吃掉，值变成了 `HKCUSoftwareaic-fix-scratch`，守卫判定不合法、
 * 回落到真实根，于是那一轮**把用户当前生效的 Chrome 注册键指到了一个临时目录**
 * （事后逐字改回来了）。调用方说了「写到别处去」，我们却写回了真实的键——
 * 这种时候必须炸，不能温柔。
 */
const REG_ROOT = (() => {
  const v = readEnv("REG_ROOT");
  if (!v) return "HKCU\\Software";
  if (!/^HKCU\\Software\\[A-Za-z0-9_-]{1,64}$/.test(v))
    throw new Error(
      `STAGEFINCH_REG_ROOT=${JSON.stringify(v)} 不合法（只接受 HKCU\\Software\\<单层名>）。` +
        `拒绝继续：回落到真实注册表根会改掉你当前生效的安装。`
    );
  return v;
})();
function winBrowserKeys(hostName = HOST_NAME) {
  const candidates = [
    ["Chrome", `${REG_ROOT}\\Google\\Chrome\\NativeMessagingHosts\\${hostName}`, path.join(LOCALAPPDATA, "Google", "Chrome", "User Data")],
    ["Edge", `${REG_ROOT}\\Microsoft\\Edge\\NativeMessagingHosts\\${hostName}`, path.join(LOCALAPPDATA, "Microsoft", "Edge", "User Data")],
    ["Brave", `${REG_ROOT}\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\${hostName}`, path.join(LOCALAPPDATA, "BraveSoftware", "Brave-Browser", "User Data")],
    ["Vivaldi", `${REG_ROOT}\\Vivaldi\\NativeMessagingHosts\\${hostName}`, path.join(LOCALAPPDATA, "Vivaldi", "User Data")],
    ["Chromium", `${REG_ROOT}\\Chromium\\NativeMessagingHosts\\${hostName}`, path.join(LOCALAPPDATA, "Chromium", "User Data")],
  ];
  // 和 browserDirs 同一条纪律：只注册到真实存在的浏览器，不凭空写别家的键
  return candidates.filter(([, , userData]) => fs.existsSync(userData)).map(([name, key, userData]) => [name, key, userData]);
}

// 绝对路径：调用方（agent、测试）给的 PATH 可能极简到没有 System32
const REG_EXE = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "reg.exe");

/**
 * 从 `reg export` 出来的 .reg 文本里取默认值（@=）。
 *
 * 纯函数，好让测试直接喂各种真实形状进来（见 e2e 的 K 段）。认两种写法：
 *   @="C:\\Users\\张三\\host.json"      普通 REG_SZ，反斜杠和引号都转义过，从不折行（实测 200+ 字符仍是一行）
 *   @=hex(2):25,00,4c,00,…\ 换行 …     REG_EXPAND_SZ，UTF-16LE 的字节流，续行以 \ 结尾
 * 我们自己写的永远是前者；后者只会出现在「别人（或早年的自己）写过这个键」的机器上，
 * 认下来是为了报「已登记但指向 X」而不是误报「未登记」——后者会把人指向一条修不好的路。
 */
export function parseRegExport(text) {
  const sz = /^@="((?:[^"\\]|\\.)*)"/m.exec(text || "");
  if (sz) return sz[1].replace(/\\(.)/g, "$1");
  const hex = /^@=hex\((?:1|2)\):((?:[0-9a-fA-F,\s\\])+)/m.exec(text || "");
  if (hex) {
    const bytes = hex[1]
      .replace(/[\s\\]/g, "")
      .split(",")
      .filter((b) => b)
      .map((b) => parseInt(b, 16));
    return Buffer.from(bytes).toString("utf16le").replace(/\0+$/, "");
  }
  return null;
}

/**
 * 读一个键的默认值。
 *
 * **不能拿 `reg query` 的 stdout 当 utf8 读**：reg.exe 按 OEM/ANSI 代码页输出
 * （本机 zh-CN 是 GBK），utf8 解出来的中文全是替换字符。实测写进
 * `C:\Users\张三\...` 再读回来得到 `C:\Users\????\...`，于是自检里
 * `cur !== WIN_HOST_MANIFEST` 恒成立 → 永久输出「已登记但指向 <乱码>，重装可修」，
 * 而重装每次都把同一个正确的值写回去，**重装永远修不好**。写入侧不受影响
 * （Node 走 CreateProcessW，参数是 UTF-16 过去的），所以这是纯误报——但它把人
 * 送进死循环，比真的坏了更难受。
 *
 * 换成 `reg export`：导出的 .reg 是 UTF-16LE 的，跟任何代码页都无关，
 * 中文/日文/带空格/带 & ^ % 的值全部逐字往返（实测）。代价是落一个临时文件，
 * 跑完就删。export 本身跑不通时（键不存在，或环境不让导出）再回落到老路子——
 * 那条路在纯 ASCII 值上一直是对的，而 ASCII 是绝大多数机器的情形。
 */
function regQueryDefault(key) {
  const tmp = path.join(os.tmpdir(), `sf-reg-${process.pid}-${Math.random().toString(36).slice(2)}.reg`);
  try {
    execFileSync(REG_EXE, ["export", key, tmp, "/y"], { stdio: "pipe" });
    return parseRegExport(fs.readFileSync(tmp, "utf16le"));
  } catch {
    // 落到这里有两种：键根本不存在（最常见），或 export 这条路走不通。
    // 用 query 再问一次就能分清，顺便保住老行为。
    try {
      const out = execFileSync(REG_EXE, ["query", key, "/ve"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      // 输出形如：    (默认)    REG_SZ    C:\path\to.json   ——本地化环境里「(默认)」
      // 的字样不定，锚 REG_SZ 这个不变量
      const m = /REG_SZ\s+(.+)$/m.exec(out);
      return m ? m[1].trim() : null;
    } catch {
      return null; // 键不存在
    }
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {}
  }
}

function regSetDefault(key, value) {
  execFileSync(REG_EXE, ["add", key, "/ve", "/t", "REG_SZ", "/d", value, "/f"], { stdio: "pipe" });
}

function regDeleteKey(key) {
  try {
    execFileSync(REG_EXE, ["delete", key, "/f"], { stdio: "pipe" });
    return true;
  } catch {
    return false; // 本来就没有
  }
}

/** doHosts 的 Windows 半边：manifest 落一份文件，各浏览器的注册表键指向它 */
function doHostsWin() {
  const body = JSON.stringify(hostManifest(HOST_NAME), null, 2) + "\n";
  if (MODE === "install") fs.writeFileSync(WIN_HOST_MANIFEST, body);
  else if (MODE === "check") {
    if (!fs.existsSync(WIN_HOST_MANIFEST)) bad(`host manifest 不存在（${WIN_HOST_MANIFEST}），请重新安装`);
    else {
      const cur = JSON.parse(fs.readFileSync(WIN_HOST_MANIFEST, "utf8"));
      if (cur.path !== LAUNCHER) warn(`host manifest 指向 ${cur.path}，应为 ${LAUNCHER}，重装可修`);
      else if (!EXT_IDS.every((id) => cur.allowed_origins?.includes(`chrome-extension://${id}/`)))
        warn("host manifest 的扩展 ID 清单不全，重新安装可修");
      else ok(`host manifest: ${WIN_HOST_MANIFEST}`);
    }
  }
  // uninstall 不用删 manifest 文件：它在 RUNTIME_DIR 里，doHosts 已整目录移除

  const keys = winBrowserKeys(HOST_NAME);
  const legacyKeys = new Map(winBrowserKeys(LEGACY_HOST_NAME).map(([n, k]) => [n, k]));
  if (keys.length === 0) {
    bad("没找到任何 Chromium 系浏览器的用户数据目录");
    return;
  }
  let keepLegacyWinManifest = false;
  for (const [name, key, userData] of keys) {
    const legacyKey = legacyKeys.get(name);
    if (MODE === "check") {
      const cur = regQueryDefault(key);
      if (cur === null) bad(`${name}: 注册表未登记`);
      else if (cur !== WIN_HOST_MANIFEST) warn(`${name}: 已登记但指向 ${cur}，重装可修`);
      else ok(`${name}: 注册表已登记`);
      continue;
    }
    if (MODE === "uninstall") {
      const delNew = regDeleteKey(key);
      const delOld = legacyKey ? regDeleteKey(legacyKey) : false;
      if (delNew || delOld) ok(`${name}: 注册表键已删除${delOld ? "（含旧版兼容键）" : ""}`);
      else skip(`${name}: 本来就没有`);
      continue;
    }
    regSetDefault(key, WIN_HOST_MANIFEST);
    ok(`${name}: ${key} → ${WIN_HOST_MANIFEST}`);
    // D1 存量升级兼容：全新机器绝不写旧键；已有旧键时按扩展是否已支持 dev.stagefinch.host 决定保留更新还是清理
    if (legacyKey && regQueryDefault(legacyKey) !== null) {
      if (browserExtensionSupportsNewHost(userData)) {
        regDeleteKey(legacyKey);
        ok(`${name}: 已清理旧版兼容注册表键 ${LEGACY_HOST_NAME}`);
      } else {
        keepLegacyWinManifest = true;
        fs.writeFileSync(LEGACY_WIN_HOST_MANIFEST, JSON.stringify(hostManifest(LEGACY_HOST_NAME), null, 2) + "\n");
        regSetDefault(legacyKey, LEGACY_WIN_HOST_MANIFEST);
        ok(`${name}: 保留并更新旧版兼容键 ${LEGACY_HOST_NAME}（待浏览器扩展升级到新版后自动清理）`);
      }
    }
  }
  if (MODE === "install" && !keepLegacyWinManifest && fs.existsSync(LEGACY_WIN_HOST_MANIFEST)) {
    try {
      fs.unlinkSync(LEGACY_WIN_HOST_MANIFEST);
    } catch {}
  }
}

/**
 * Windows 启动器（.bat）的正文。
 *
 * .bat 的引号规则和 sh 完全两回事：整段用双引号包路径就够了（路径里不会有双引号——
 * NTFS 不允许文件名带 "）。@echo off 必须有：批处理默认回显每一行，
 * 回显会混进 stdout，而 stdout 是 native messaging 的协议通道。
 *
 * `chcp 65001` 是这个文件里最不能删的一行。cmd 按系统 OEM 代码页（中文机是 GBK）
 * 逐字节解析批处理，而我们按 UTF-8 落盘；路径来自 os.homedir()，中文用户名在中文
 * Windows 上极常见。只要路径里有一个中文字，GBK 就会把 UTF-8 的尾字节和后面的
 * `\`(0x5C) 拼成一个双字节字——**连路径分隔符都被吃掉**：实测
 * `…\张三的目录\host.mjs` 被 node 收成 `…\寮犱笁鐨勭洰褰昞host.mjs`，报
 * Cannot find module，而 Chrome 那边只显示一句 "Native host has exited"。
 * 所以它必须排在**任何含路径的行之前**（cmd 是逐行现读的，chcp 只对它后面的行生效）。
 *
 * 实测（本机 zh-CN / GBK / Node 24）：不加 = 中文路径 status=1；加了 = ASCII、
 * 带空格、中文、中文带空格四种路径全部 status=0 且参数原样透传。
 * 「把文件存成 GBK」实测同样失败；BOM 在本机能用，但 cmd 对 BOM 的处理没有任何
 * 文档保证（旧版 Windows 上会把 BOM 当命令的一部分），不押它。
 * 正文仍然保持纯 ASCII：这样第一行 chcp 之前的字节怎么解都一样。
 */
export function winLauncherBody(script) {
  const envLines = Object.entries(RUNTIME.env)
    .map(([k, v]) => `set "${k}=${v}"`)
    .join("\r\n");
  return (
    `@echo off\r\n` +
    `chcp 65001 >nul\r\n` +
    `rem Generated by scripts/install.mjs. Do not edit (reinstall overwrites).\r\n` +
    `rem chcp 65001 is required: cmd reads this file in the OEM code page,\r\n` +
    `rem and a non-ASCII path (e.g. a Chinese user name) would be mangled.\r\n` +
    (envLines ? envLines + "\r\n" : "") +
    `"${RUNTIME.command}" "${script}" %*\r\n`
  );
}

const SYSTEM32 = path.join(process.env.SystemRoot || "C:\\Windows", "System32");
const CMD_EXE = process.env.ComSpec || path.join(SYSTEM32, "cmd.exe");

/** 当前控制台的输出代码页；没有控制台（GUI 里被拉起）就返回 null */
function consoleCp() {
  try {
    const out = execFileSync(path.join(SYSTEM32, "chcp.com"), [], { encoding: "latin1", stdio: ["ignore", "pipe", "pipe"] });
    const n = Number(/(\d{3,5})/.exec(out)?.[1]); // 「活动代码页: 936」的字样按语言变，数字不变
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

/**
 * 通过 cmd.exe 跑一个 .bat，跑法和 Chrome 拉 native host 的那条路一模一样
 * （native_process_launcher_win.cc：`cmd.exe /d /s /c "<整条命令行>"`）。
 *
 * 两个坑都踩过：
 *   - `/s` 要求整条命令行**外面再包一层引号**，所以只能自己拼 + windowsVerbatimArguments。
 *     交给 Node 去转义会拼错——实测路径带空格时 cmd 把它截成半截，报「不是内部或外部命令」，
 *     而那是测试脚本的错，不是启动器的错，很容易误判成「安装坏了」。
 *   - Node 从 CVE-2024-27980 起拒绝 execFile 一个 .bat（EINVAL），显式走 cmd.exe 是唯一的路。
 *
 * 跑完要把控制台代码页还回去。启动器里的 `chcp 65001` 改的是**共享的那个控制台对象**，
 * 子 cmd 退出也不会自己变回来：实测跑完一次自检之后，同一个窗口里 reg.exe 的输出
 * 就变成了 UTF-8（连 MUI 语言都从中文掉成了英文）。Chrome 拉 native host 时是它自己的
 * 隐藏控制台，泄不到用户身上；泄的是我们自己在用户终端里跑的这一次自检。
 * 顺带：不还回去的话，这条自检自己也会作弊——控制台已经在 65001 了，
 * 少了 chcp 的旧启动器照样跑得通，于是「查得出中文路径失效」这件事就验不出来了。
 */
function runBat(bat, args = [], opts = {}) {
  const line = `/d /s /c ""${bat}"${args.map((a) => ` "${a}"`).join("")}"`;
  const cp = consoleCp();
  try {
    return execFileSync(CMD_EXE, [line], { windowsVerbatimArguments: true, ...opts });
  } finally {
    if (cp && cp !== consoleCp()) {
      try {
        execFileSync(path.join(SYSTEM32, "chcp.com"), [String(cp)], { stdio: "ignore" });
      } catch {}
    }
  }
}

/**
 * 生成启动器：把 node 绝对路径和必需的环境变量都固化进一个 sh 脚本。
 *
 * 两个调用方都需要它，原因不同但结论一样——别指望调用方替你把环境准备好：
 *   - Chrome 以 GUI 应用身份拉起 native host，PATH 里没有 nvm/homebrew
 *   - agent 桌面端读 config.json 时不一定把 env 传给 MCP server 进程，
 *     也不会替你解析 PATH；环境缺了，MCP server 起不来，
 *     只报一句「MCP error -32000: Connection closed」
 */
function writeLauncher(dest, script, note) {
  if (WIN) {
    fs.writeFileSync(dest, winLauncherBody(script));
    return;
  }
  const envLines = Object.entries(RUNTIME.env)
    .map(([k, v]) => `export ${k}=${shq(v)}`)
    .join("\n");
  const body = `#!/bin/sh
# 由 scripts/install.mjs 生成，请勿手改（重装会覆盖）。
# ${note}
${envLines}
exec ${shq(RUNTIME.command)} ${shq(script)} "$@"
`;
  fs.writeFileSync(dest, body);
  fs.chmodSync(dest, 0o755);
}

/**
 * 前台归还 helper（macOS）。装机时**现编**，编不出来不算失败——整套会自动退到
 * 纯 Node 兜底路径（lsappinfo + `open -b`）。为什么不随包发预编译二进制，
 * 见 native-host/mac-foreground/build.mjs 的文件头。
 */
async function doForegroundHelper() {
  const outDir = path.join(RUNTIME_DIR, "mac-foreground");
  const bin = path.join(outDir, "stagefinch-fg");
  if (process.platform !== "darwin") return skip("前台归还 helper：只在 macOS 上有意义");
  if (MODE === "uninstall") {
    if (fs.existsSync(outDir)) removeAndReport("前台归还 helper", outDir);
    else skip("前台归还 helper：本来就没有");
    return;
  }
  if (MODE === "check") {
    if (fs.existsSync(bin)) ok(`前台归还 helper: ${bin}`);
    else warn("前台归还 helper 没编出来（没装 Xcode CLT？）——自开新页抢前台时走 open -b 兜底，慢一点但能用");
    return;
  }
  const { buildForegroundHelper } = await import(
    pathToFileURL(path.join(ROOT, "native-host", "mac-foreground", "build.mjs")).href
  );
  const r = buildForegroundHelper(outDir);
  if (r.ok) ok(`前台归还 helper 已编译: ${r.out}`);
  else warn(`前台归还 helper 未编译（${r.why}）——自开新页抢前台时走 open -b 兜底`);
}

function doHosts() {
  if (MODE === "install") {
    const swept = syncRuntime();
    ok(`运行时已同步到 ${RUNTIME_DIR}（避开 ~/Documents 的 TCC 限制）`);
    // 镜像语义的结果要说出来：删了用户机器上的文件，哪怕删的是我们自己上一版留下的，
    // 也不该悄悄发生——重装时看见这一行，才知道旧模块是被清掉了而不是还躺在那儿。
    if (swept.length) ok(`清掉运行时里已不在清单中的旧文件：${swept.join("、")}`);
    writeLauncher(
      LAUNCHER,
      HOST_PATH,
      "Chrome 以 GUI 应用身份拉起 native host，PATH 里没有 nvm/homebrew，必须写绝对路径。"
    );
    ok(`启动器: ${LAUNCHER} → ${RUNTIME.label}`);
  } else if (MODE === "check") {
    if (!fs.existsSync(LAUNCHER)) bad(`启动器 ${path.basename(LAUNCHER)} 不存在，请重新安装`);
    // Windows 没有可执行位（libuv 按扩展名演一个），存在即可执行
    else if (!WIN && !(fs.statSync(LAUNCHER).mode & 0o111)) bad("启动器没有可执行位");
    else {
      ok(`启动器: ${LAUNCHER}`);
      // 内容和现在会生成的不一致 = 旧版本装的。0.47 之前的 .bat 没有 chcp 那一行，
      // 中文路径下它会被 cmd 读坏（见 winLauncherBody），而这种失效在扩展那边
      // 只表现为一句 "Native host has exited"——所以这里要主动点名。
      if (WIN && fs.readFileSync(LAUNCHER, "utf8") !== winLauncherBody(HOST_PATH))
        warn(`启动器是旧版本生成的（内容和现在会生成的不一致），跑一次 ${REINSTALL_CMD} 覆盖掉它`);
    }
  } else if (MODE === "uninstall") {
    // 先收自己起的那个浏览器，再删它的 user-data-dir。
    // cli-profile 就在 RUNTIME_DIR 里面（见 browser-launch.mjs 的 PROFILE_DIR），
    // 浏览器还开着的时候 Windows 不让删——而且是先崩后清，后面的步骤全轮不到。
    // stopBrowser 只认 profile 里那本账（aliveBrowser 会核对 profileDir），
    // 不会碰用户自己的 Chrome。
    step("收掉自启的浏览器", () => {
      // force：卸载是用户明说要收场，「还有别的进程管着它」不是拦阻的理由——
      // 留着它就等于 profile 删不掉，卸载走不完（见 stopBrowser 的头注释）
      if (stopBrowser({ force: true })) ok("已收掉本工具自启的浏览器（好让它的 profile 能删）");
    });
    removeAndReport(
      "运行时目录",
      RUNTIME_DIR,
      "多半是浏览器还开着锁住了文件：关掉它再跑一次卸载，或手动删这个目录。"
    );
    if (fs.existsSync(CLI_PROFILE_DIR)) {
      removeAndReport(
        "CLI 模式浏览器 profile",
        CLI_PROFILE_DIR,
        "多半是浏览器还开着锁住了 cli-profile：关掉它再跑一次卸载，或手动删这个目录。"
      );
    }
  }

  if (WIN) return doHostsWin();

  const dirs = browserDirs();
  if (dirs.length === 0) {
    // 这条以前是个死胡同：只说找不到，不说下一步。而它有一个**很常见且完全无害**的
    // 成因——Chrome 装了但从没启动过，profile 目录要到第一次启动才建出来。
    // 用户拿到一句没有出路的 ✗，只会以为装坏了。
    bad(
      `没找到任何 Chromium 系浏览器的配置目录（找过：${browserCandidates().map(([n]) => n).join("、")}）\n` +
        `    → 装了 Chrome 但从没打开过？先启动一次让它建出 profile，再重跑一遍安装器。\n` +
        `    → 机器上确实没有桌面浏览器：插件模式用不上，改走 CLI 模式（STAGEFINCH_LAUNCH=1，见 docs/CLI.md）。`
    );
    return;
  }
  const body = JSON.stringify(hostManifest(HOST_NAME), null, 2) + "\n";
  const legacyBody = JSON.stringify(hostManifest(LEGACY_HOST_NAME), null, 2) + "\n";
  for (const [name, dir, base] of dirs) {
    const file = path.join(dir, `${HOST_NAME}.json`);
    const legacyFile = path.join(dir, `${LEGACY_HOST_NAME}.json`);
    if (MODE === "check") {
      if (!fs.existsSync(file)) {
        bad(`${name}: 未安装`);
      } else {
        const cur = JSON.parse(fs.readFileSync(file, "utf8"));
        if (cur.path !== LAUNCHER) warn(`${name}: 已安装但指向 ${cur.path}`);
        else if (!EXT_IDS.every((id) => cur.allowed_origins?.includes(`chrome-extension://${id}/`)))
          // every 而不是 some：清单少一个 ID 就有一批用户（比如商店版）连不上，
          // 「有一个能用」不等于「装好了」——旧版 npm 写的清单正是这种残缺状态
          warn(`${name}: 已安装但扩展 ID 清单不全，重新安装可修`);
        else ok(`${name}: 已安装`);
      }
      continue;
    }
    if (MODE === "uninstall") {
      let removedAny = false;
      if (fs.existsSync(file)) {
        fs.unlinkSync(file);
        removedAny = true;
      }
      let removedLegacy = false;
      if (fs.existsSync(legacyFile)) {
        fs.unlinkSync(legacyFile);
        removedLegacy = true;
      }
      if (removedAny || removedLegacy) ok(`${name}: 已移除${removedLegacy ? "（含旧版兼容清单）" : ""}`);
      else skip(`${name}: 本来就没有`);
      continue;
    }
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, body);
    ok(`${name}: ${file}`);
    // D1 存量升级兼容：全新机器不写旧清单（0 字节残留）；若旧清单本就存在，
    // 仅当该浏览器已装扩展全部支持 dev.stagefinch.host 时删除，否则原地重指到新 launcher 保证不中断。
    if (fs.existsSync(legacyFile)) {
      if (browserExtensionSupportsNewHost(base)) {
        fs.unlinkSync(legacyFile);
        ok(`${name}: 已清理旧版兼容清单 ${LEGACY_HOST_NAME}.json`);
      } else {
        fs.writeFileSync(legacyFile, legacyBody);
        ok(`${name}: 保留并更新旧版兼容清单 ${LEGACY_HOST_NAME}.json（待浏览器扩展更新后自动清理）`);
      }
    }
  }
}

// ------------------------------------------------- 通过 External Extensions 装扩展

// macOS 上 Chrome 支持从 External Extensions 目录读取本地 CRX 直接安装
// （实测有效）。
// 走这条路就不用让人去开发者模式里点「加载已解压」——重启 Chrome 即可生效，
// 而 Chrome 本来就必须重启一次去读 native host 配置。
//
// 只装 Chrome：把扩展塞进用户所有 Chromium 浏览器太吵，其他浏览器手动装。
const CHROME_BASE =
  process.platform === "darwin"
    ? path.join(HOME, "Library", "Application Support", "Google", "Chrome")
    : WIN
      ? path.join(LOCALAPPDATA, "Google", "Chrome", "User Data")
      : path.join(HOME, ".config", "google-chrome");
const EXT_EXT_DIR = path.join(CHROME_BASE, "External Extensions");
const CRX_SRC = path.join(ROOT, "dist", "stagefinch.crx");
const CRX_DST = path.join(EXT_EXT_DIR, "stagefinch.crx");
const LEGACY_CRX_DST = path.join(EXT_EXT_DIR, "agent-in-chrome.crx");
const CRX_JSON = path.join(EXT_EXT_DIR, `${EXT_ID}.json`);

function extVersion() {
  return JSON.parse(fs.readFileSync(path.join(ROOT, "extension", "manifest.json"), "utf8")).version;
}

/**
 * 扩展是否已被 Chrome 配置目录装载（枚举全部已装载的 profile 目录，不再在第一个命中处短路）。
 * 两种安装方式落在完全不同的地方，只查一处会误报：
 *   - 打包安装（CRX/商店）→ <Profile>/Extensions/<ID>/ 目录
 *   - 加载已解压        → <Profile>/Secure Preferences 里的 extensions.settings 条目
 * 返回值保持原有顶层字段（profile / how / store / id / unpackedAlso / unpackedProfile）兼容，
 * 并附带全部命中目录列表 `profiles` 与同时存在本地开发版的目录列表 `unpackedProfiles`。
 */
export function extensionLoadedIn(chromeBase = CHROME_BASE) {
  if (!fs.existsSync(chromeBase)) return null;
  let storeHit = null;
  let devHit = null;
  const profiles = [];
  const unpackedProfiles = [];
  const hasRealVersionDir = (extDir) => {
    try {
      return fs.existsSync(extDir) && fs.readdirSync(extDir).some((n) => !n.startsWith("."));
    } catch {
      return false;
    }
  };
  const entries = fs.readdirSync(chromeBase).sort((a, b) => {
    if (a === "Default") return -1;
    if (b === "Default") return 1;
    return a.localeCompare(b);
  });
  for (const p of entries) {
    const dir = path.join(chromeBase, p);
    if (!fs.existsSync(path.join(dir, "Preferences")) && !fs.existsSync(path.join(dir, "Secure Preferences")))
      continue;
    let pStore = null;
    let pDev = null;
    // 遍历全部已知 ID：商店版的 ID 和开发版不同，只查开发版 ID 会对着
    // 明晃晃挂在工具栏上的商店版扩展报「尚未装载」
    for (const id of EXT_IDS) {
      if (hasRealVersionDir(path.join(dir, "Extensions", id))) {
        if (id === STORE_ID) pStore ||= { profile: p, how: "Chrome 应用商店", store: true, id };
        else pDev ||= { profile: p, how: "打包安装", store: false, id };
      }
    }
    for (const f of ["Secure Preferences", "Preferences"]) {
      const file = path.join(dir, f);
      if (!fs.existsSync(file)) continue;
      try {
        const settings = JSON.parse(fs.readFileSync(file, "utf8"))?.extensions?.settings;
        for (const id of EXT_IDS) {
          const s = settings?.[id];
          // Chrome 卸载扩展后有时会在 Secure Preferences 里留一个空对象 {} 残壳，不算已装载
          if (!s || (s.location == null && !s.path && !s.manifest)) continue;
          if (id === STORE_ID) pStore ||= { profile: p, how: "Chrome 应用商店", store: true, id };
          else pDev ||= { profile: p, how: s.location === 4 ? "加载已解压" : `location=${s.location}`, store: false, id };
        }
      } catch {}
    }
    if (pStore) {
      storeHit ||= pStore;
      profiles.push({ ...pStore, unpackedAlso: !!pDev });
    } else if (pDev) {
      profiles.push({ ...pDev, unpackedAlso: false });
    }
    if (pDev) {
      devHit ||= pDev;
      unpackedProfiles.push(p);
    }
  }
  if (storeHit) {
    return {
      ...storeHit,
      unpackedAlso: unpackedProfiles.length > 0,
      unpackedProfile: devHit?.profile || null,
      unpackedProfiles,
      profiles,
    };
  }
  if (devHit) {
    return {
      ...devHit,
      unpackedAlso: false,
      unpackedProfile: null,
      unpackedProfiles: [],
      profiles,
    };
  }
  return null;
}

function formatLoadedProfiles(list) {
  return list.map((x) => `${x.profile} [${x.how}]`).join("、");
}

function doCrx() {
  if (!fs.existsSync(CHROME_BASE)) {
    skip("没找到 Chrome，跳过扩展自动安装");
    return;
  }

  if (MODE === "check") {
    if (!fs.existsSync(CRX_JSON)) return bad("External Extensions 清单未安装");
    if (!fs.existsSync(CRX_DST)) return bad("CRX 文件不在位");
    const cur = JSON.parse(fs.readFileSync(CRX_JSON, "utf8"));
    if (cur.external_version !== extVersion())
      return warn(`已安装 v${cur.external_version}，但源码是 v${extVersion()}，重装以更新`);
    const hit = extensionLoadedIn();
    if (hit) ok(`扩展已被 Chrome 装载（${hit.profile}，${hit.how}）`);
    else warn("清单就位但 Chrome 尚未装载 —— 自动装载走的是 External Extensions 目录，Chrome 只在启动时扫它，得重开一次 Chrome");
    return;
  }

  if (MODE === "uninstall") {
    for (const f of [CRX_JSON, CRX_DST, LEGACY_CRX_DST]) {
      if (fs.existsSync(f)) {
        fs.unlinkSync(f);
        ok(`已移除 ${path.basename(f)}`);
      }
    }
    return;
  }

  if (!fs.existsSync(CRX_SRC)) {
    bad(`还没打包 CRX，先跑 node scripts/pack-crx.mjs`);
    return;
  }
  fs.mkdirSync(EXT_EXT_DIR, { recursive: true });
  // Chrome 启动时扫这个目录，且是**先读清单 JSON 再读 CRX**：原地覆盖会给它一个
  // 「文件在、内容是半截」的窗口，表现为「已损坏的扩展程序」。原子替换没有这个窗口。
  replaceAtomically(CRX_SRC, CRX_DST, 0o644);
  if (fs.existsSync(LEGACY_CRX_DST)) {
    try {
      fs.unlinkSync(LEGACY_CRX_DST);
    } catch {}
  }
  fs.writeFileSync(
    CRX_JSON,
    JSON.stringify({ external_crx: CRX_DST, external_version: extVersion() }, null, 2) + "\n"
  );
  ok(`CRX: ${CRX_DST}`);
  ok(`清单: ${CRX_JSON} (v${extVersion()})`);
}

// --------------------------------------------------------- agent MCP 注册
//
// MCP launcher 在这里生成（GUI 版 agent 桌面端没有终端 PATH，node 绝对路径必须
// 固化进 wrapper）；往各个 agent 的配置里登记这件事在 scripts/agents.mjs——
// 探测、逐个确认、备份、只动我们自己的键，都在那边。

function isManagedCliFile(cliPath) {
  try {
    const st = fs.lstatSync(cliPath);
    if (!st.isFile()) return false;
    const text = fs.readFileSync(cliPath, "utf8");
    return text.includes(MANAGED_CLI_MARKER) || text.includes(LEGACY_MANAGED_CLI_MARKER);
  } catch {
    return false;
  }
}

function doManagedCli() {
  if (WIN) return;
  if (MODE === "uninstall") {
    for (const cliPath of [MANAGED_CLI_PATH, LEGACY_MANAGED_CLI_PATH]) {
      if (isManagedCliFile(cliPath)) {
        fs.unlinkSync(cliPath);
        ok(`已移除 CLI 入口 ${cliPath}`);
      }
    }
    return;
  }
  if (MODE === "check") {
    if (isManagedCliFile(MANAGED_CLI_PATH)) {
      const st = fs.lstatSync(MANAGED_CLI_PATH);
      if (!(st.mode & 0o111)) bad(`CLI 入口没有可执行位: ${MANAGED_CLI_PATH}`);
      else ok(`CLI 入口: ${MANAGED_CLI_PATH}`);
    }
    return;
  }
  // 升级清理：移除旧安装器写入的受管 ~/.local/bin/agent-in-chrome（非本安装器托管的绝不碰）
  if (isManagedCliFile(LEGACY_MANAGED_CLI_PATH)) {
    fs.unlinkSync(LEGACY_MANAGED_CLI_PATH);
    ok(`已清理旧版 CLI 入口 ${LEGACY_MANAGED_CLI_PATH}`);
  }
  if (!fs.existsSync(LOCAL_BIN_DIR)) return;
  let execLine;
  if (IS_GIT_CHECKOUT) {
    const binEntry = path.join(ROOT, "bin", "stagefinch.mjs");
    execLine = `exec ${shq(RUNTIME.command)} ${shq(binEntry)} "$@"`;
  } else {
    const npxBin = path.join(path.dirname(RUNTIME.command), "npx");
    if (!fs.existsSync(npxBin)) return;
    execLine = `exec ${shq(npxBin)} -y ${shq(PKG_NAME)} "$@"`;
  }
  const body = `#!/bin/sh
${MANAGED_CLI_MARKER}
${execLine}
`;
  let existing = null;
  try {
    existing = fs.lstatSync(MANAGED_CLI_PATH);
  } catch {}
  if (existing && !isManagedCliFile(MANAGED_CLI_PATH)) {
    skip(`CLI 入口 ${MANAGED_CLI_PATH} 已存在（非本安装器托管，跳过）`);
    return;
  }
  fs.writeFileSync(MANAGED_CLI_PATH, body);
  fs.chmodSync(MANAGED_CLI_PATH, 0o755);
  ok(`CLI 入口: ${MANAGED_CLI_PATH}`);
}

function doMcp() {
  if (MODE === "install") {
    writeLauncher(
      MCP_LAUNCHER,
      SERVER_PATH,
      "agent 桌面端不一定把 env 传给 MCP 进程；node 路径和环境都固化在这个 wrapper 里，跟调用方无关。"
    );
    ok(`启动器: ${MCP_LAUNCHER}`);
    doManagedCli();
  } else if (MODE === "check") {
    if (!fs.existsSync(MCP_LAUNCHER)) bad("MCP 启动器不存在，请重新安装");
    else if (!WIN && !(fs.statSync(MCP_LAUNCHER).mode & 0o111)) bad("MCP 启动器没有可执行位");
    else ok(`启动器: ${MCP_LAUNCHER}`);
    doManagedCli();
    // 少一个被 import 的模块，server.mjs 会在 import 阶段就死，
    // agent 那边只报一句 Connection closed，查起来很费劲——这里替它说清楚
    const missing = SERVER_DEPS.filter((d) => !fs.existsSync(path.join(RUNTIME_DIR, d)));
    if (missing.length) {
      bad(`运行时缺少 server.mjs 依赖的模块：${missing.join(", ")}，跑 ${REINSTALL_CMD} 重装`);
    } else {
      ok(`server 依赖模块齐全（${SERVER_DEPS.join(", ")}）`);
      // 齐全还可能是**旧的**：半截拷贝、手工改动、或包升了运行时没跟——server 照样
      // 起得来、版本照样报新，跑的却是两套拼出来的代码。判据只用内容（mtime 在
      // Windows 上是源文件的拷贝遗留物，什么都证明不了，见 runtimeDrift 的注释）。
      // extension/ 的两件不掺和：CLI 工具层的新旧由上面那条版本比对专门管，口径是 warn。
      const drift = runtimeDrift(runtimeManifest().filter(([rel]) => !String(rel).startsWith("extension")));
      if (drift.length)
        bad(
          `运行时与源码不一致：${drift
            .map((d) => `${d.rel}（${d.why === "missing" ? "缺" : "内容不同"}）`)
            .join("、")}，跑 ${REINSTALL_CMD} 同步`
        );
    }
    // 文件齐全**不等于**起得来。0.29.0 的教训：清单漏了一个模块，于是「清单里的都在」
    // 这条检查报绿，而真跑起来在 import 阶段就崩。所以这里真的把它启动一次。
    smokeTestRuntime();
    checkStrayBrowsers();
    // CLI/headless 模式要 import 这份 sw.js 当工具层；缺了只有开 STAGEFINCH_LAUNCH 的人会撞上
    const extMissing = EXT_FILES.filter((f) => !fs.existsSync(path.join(RUNTIME_DIR, "extension", f)));
    if (extMissing.length)
      warn(`运行时没有 extension/${extMissing.join("、")}：CLI/headless 模式（STAGEFINCH_LAUNCH=1）起不来，重装即可（桌面模式不受影响）`);
    else {
      const a = JSON.parse(fs.readFileSync(path.join(ROOT, "extension", "manifest.json"), "utf8")).version;
      const b = JSON.parse(fs.readFileSync(path.join(RUNTIME_DIR, "extension", "manifest.json"), "utf8")).version;
      if (a !== b) warn(`运行时里的工具层是 v${b}，源码是 v${a} —— CLI 模式跑的是旧代码，重装以更新`);
      else ok(`CLI 模式的工具层就位（extension v${b}）`);
    }
  }
}

// ------------------------------------------------------------ skill/command

export const ASSETS = [
  {
    // 整个技能目录一起拷：SKILL.md 底部的场景索引指向 references/ 里的手册，
    // 只拷 SKILL.md 的话装完那些链接全是死链，而且只有装过的用户会踩到
    label: "skill",
    from: path.join(ROOT, "skills", "stagefinch"),
    to: path.join(DATA_DIR, "skills", "stagefinch"),
    removeWith: path.join(DATA_DIR, "skills", "stagefinch"),
  },
  {
    label: "command",
    from: path.join(ROOT, "commands", "stagefinch.md"),
    to: path.join(DATA_DIR, "commands", "stagefinch.md"),
  },
  // 安装 skill 也装过去：它最常被用到的两个场合恰恰在**装完之后**——
  // 接一个安装器没收录的新客户端、以及「装完不通」的排障。npm 包和插件市场那两条
  // 分发路径覆盖不到「用户换了个客户端才想起来要配」的时刻，本机留一份才随时能用。
  {
    label: "install skill",
    from: path.join(ROOT, "skills", "install-stagefinch"),
    to: path.join(DATA_DIR, "skills", "install-stagefinch"),
    removeWith: path.join(DATA_DIR, "skills", "install-stagefinch"),
  },
  {
    label: "install command",
    from: path.join(ROOT, "commands", "install-stagefinch.md"),
    to: path.join(DATA_DIR, "commands", "install-stagefinch.md"),
  },
];

// 历史品牌名遗留资产路径：升级安装或卸载时自动清理，避免新旧两套 skill/command 重复并存
const LEGACY_ASSETS = [
  path.join(DATA_DIR, "skills", "agent-in-chrome"),
  path.join(DATA_DIR, "skills", "install-agent-in-chrome"),
  path.join(DATA_DIR, "commands", "agent-in-chrome.md"),
  path.join(DATA_DIR, "commands", "install-agent-in-chrome.md"),
];

/*
 * 拷一份资产过去：文件就是文件，目录连子目录一起。
 *
 * 覆盖式（force）而不是先删后拷：升级时目录里可能有用户或别的工具放的东西，
 * 整个删掉是越界；同名文件覆盖到最新即可。
 */
export function copyAsset(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  if (fs.statSync(from).isDirectory()) fs.cpSync(from, to, { recursive: true, force: true });
  else fs.copyFileSync(from, to);
}

const SKILL_COPY_MARKER = ".stagefinch-managed-skill";
const LEGACY_SKILL_COPY_MARKER = ".aic-managed-skill";

/*
 * 各客户端的全局 skill 落点清单。只对检测到的客户端目录写入指向 ~/.stagefinch/skills 的
 * 软链（Windows 无权限建软链时回退为带标记文件的拷贝），绝不覆盖或删除非本安装器托管的同名目录。
 */
export function agentSkillTargets(home = HOME) {
  return [
    { name: "全局 Agent Skills", detectDir: path.join(home, ".agents"), dst: path.join(home, ".agents", "skills", "stagefinch"), legacyDst: path.join(home, ".agents", "skills", "agent-in-chrome") },
    { name: "Claude Code", detectDir: path.join(home, ".claude"), dst: path.join(home, ".claude", "skills", "stagefinch"), legacyDst: path.join(home, ".claude", "skills", "agent-in-chrome") },
    { name: "Codex CLI", detectDir: path.join(home, ".codex"), dst: path.join(home, ".codex", "skills", "stagefinch"), legacyDst: path.join(home, ".codex", "skills", "agent-in-chrome") },
    { name: "Cursor", detectDir: path.join(home, ".cursor"), dst: path.join(home, ".cursor", "skills", "stagefinch"), legacyDst: path.join(home, ".cursor", "skills", "agent-in-chrome") },
    { name: "Antigravity", detectDir: path.join(home, ".gemini", "config"), dst: path.join(home, ".gemini", "config", "skills", "stagefinch"), legacyDst: path.join(home, ".gemini", "config", "skills", "agent-in-chrome") },
    { name: "Gemini CLI", detectDir: path.join(home, ".gemini"), dst: path.join(home, ".gemini", "skills", "stagefinch"), legacyDst: path.join(home, ".gemini", "skills", "agent-in-chrome") },
    { name: "opencode", detectDir: path.join(home, ".config", "opencode"), dst: path.join(home, ".config", "opencode", "skills", "stagefinch"), legacyDst: path.join(home, ".config", "opencode", "skills", "agent-in-chrome") },
    { name: "WorkBuddy", detectDir: path.join(home, ".workbuddy"), dst: path.join(home, ".workbuddy", "skills", "stagefinch"), legacyDst: path.join(home, ".workbuddy", "skills", "agent-in-chrome") },
    { name: "WorkBuddy AI", detectDir: path.join(home, ".workbuddy-ai"), dst: path.join(home, ".workbuddy-ai", "skills", "stagefinch"), legacyDst: path.join(home, ".workbuddy-ai", "skills", "agent-in-chrome") },
  ];
}

function isManagedSkillLink(dst, dataDirs = [DATA_DIR, LEGACY_DATA_DIR]) {
  const dirs = Array.isArray(dataDirs) ? dataDirs : [dataDirs];
  let st;
  try {
    st = fs.lstatSync(dst);
  } catch {
    return null;
  }
  if (st.isSymbolicLink()) {
    try {
      const target = path.resolve(path.dirname(dst), fs.readlinkSync(dst));
      for (const dir of dirs) {
        const rel = path.relative(dir, target);
        if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) return "symlink";
      }
    } catch {}
    return "foreign";
  }
  if (
    st.isDirectory() &&
    (fs.existsSync(path.join(dst, SKILL_COPY_MARKER)) || fs.existsSync(path.join(dst, LEGACY_SKILL_COPY_MARKER)))
  ) {
    return "copy";
  }
  return "foreign";
}

function cleanupManagedSkillPath(targetPath, label) {
  if (!targetPath) return;
  const kind = isManagedSkillLink(targetPath, [DATA_DIR, LEGACY_DATA_DIR]);
  if (kind === "symlink") {
    fs.unlinkSync(targetPath);
    ok(`已移除${label}: ${targetPath}`);
  } else if (kind === "copy") {
    removeAndReport(label, targetPath);
  }
}

function doAgentSkills() {
  const skillSrc = path.join(DATA_DIR, "skills", "stagefinch");
  for (const t of agentSkillTargets(HOME)) {
    const kind = isManagedSkillLink(t.dst, [DATA_DIR, LEGACY_DATA_DIR]);
    if (MODE === "uninstall") {
      cleanupManagedSkillPath(t.dst, ` ${t.name} skill 链接`);
      cleanupManagedSkillPath(t.legacyDst, `旧版 ${t.name} skill 链接`);
      continue;
    }
    if (!fs.existsSync(t.detectDir)) continue;
    if (MODE === "check") {
      if (kind === "symlink" || kind === "copy") ok(`${t.name} skill: ${t.dst}`);
      else if (kind === "foreign") skip(`${t.name} skill: ${t.dst}（已有非本安装器托管的版本，保留）`);
      else warn(`${t.name} skill 未链接到 ${t.dst}，重跑 ${REINSTALL_CMD} 可自动同步`);
      continue;
    }
    // 升级迁移：清理本安装器曾写入的旧名 agent-in-chrome 软链/副本（非本安装器托管的绝不碰）
    cleanupManagedSkillPath(t.legacyDst, `旧版 ${t.name} skill 链接`);
    if (kind === "foreign") {
      skip(`${t.name} skill: ${t.dst} 已存在（非本安装器托管，跳过）`);
      continue;
    }
    fs.mkdirSync(path.dirname(t.dst), { recursive: true });
    if (kind === "symlink") {
      try {
        const cur = path.resolve(path.dirname(t.dst), fs.readlinkSync(t.dst));
        if (cur === skillSrc) {
          ok(`${t.name} skill: ${t.dst}`);
          continue;
        }
      } catch {}
      fs.unlinkSync(t.dst);
    } else if (kind === "copy") {
      fs.rmSync(t.dst, { recursive: true, force: true });
    }
    try {
      fs.symlinkSync(skillSrc, t.dst, WIN ? "junction" : "dir");
      ok(`${t.name} skill: ${t.dst} → ${skillSrc}`);
    } catch {
      fs.cpSync(skillSrc, t.dst, { recursive: true, force: true });
      fs.writeFileSync(path.join(t.dst, SKILL_COPY_MARKER), "managed by stagefinch installer\n");
      ok(`${t.name} skill: ${t.dst}（副本）`);
    }
  }
}

function doAssets() {
  for (const a of ASSETS) {
    if (MODE === "check") {
      fs.existsSync(a.to) ? ok(`${a.label}: ${a.to}`) : bad(`${a.label}: 未安装`);
      continue;
    }
    if (MODE === "uninstall") {
      if (fs.existsSync(a.to)) removeAndReport(a.label, a.removeWith || a.to);
      else skip(`${a.label}: 本来就没有`);
      continue;
    }
    copyAsset(a.from, a.to);
    ok(`${a.label}: ${a.to}`);
  }
  if (MODE !== "check") {
    for (const oldPath of LEGACY_ASSETS) {
      if (fs.existsSync(oldPath)) removeAndReport("旧版资产", oldPath);
    }
  }
  doAgentSkills();
}

// --------------------------------------------------------- 桥接令牌与权限
//
// 那条 unix socket 能驱动用户登录着的浏览器，而 socket 认不出对端是谁。
// 所以有两道：目录 0700 + socket 0600（挡同机器上的别的用户），令牌（挡同一个用户下的
// 别的进程）。这里只做三件事：把令牌建出来、把目录收紧、把现状如实报出来。
//
// 令牌的**内容**任何时候都不打印：安装日志会被贴进 issue、粘进聊天窗口。
// 打路径就够了——要排查的人自己去看，不用它经过第三只眼睛。
/**
 * 数据目录里所有桥接 socket。
 *
 * 不能写死那两条：CLI 模式的 sock 名是**按 profile 派生**的
 *（`defaultSockName()`，见 mcp/server.mjs——默认 profile 用不带 hash 的老名字，
 * 其余是 `agent-in-chrome-cli-<profileDir 的 sha1 前 8 位>.sock`）。
 * 写死的话，任何用了 AGENT_IN_CHROME_PROFILE 的人 `--check` 都看不到自己那条，
 * 而这一项检查的正是「它是不是 600」——漏检等于把这道权限体检悄悄跳过。
 * 按前缀枚举目录，新加的命名规则也自动罩得住。
 */
export function listSocks(dir) {
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((n) => /^(?:bridge|cli(?:-[0-9a-f]{8})?)\.sock$/.test(n))
    .sort()
    .map((n) => [n === "bridge.sock" ? "桌面" : `CLI（${n}）`, path.join(dir, n)]);
}

function doToken() {
  const file = tokenPath(DATA_DIR);

  if (MODE === "uninstall") {
    if (fs.existsSync(file)) step("删除桥接令牌", () => (fs.unlinkSync(file), ok(`桥接令牌已删除 ${file}`)));
    else skip("桥接令牌: 本来就没有");
    return;
  }

  if (MODE === "install") {
    getToken(DATA_DIR); // 有就用，没有就现建（0600，open 时就带上，不是先写再 chmod）
    const st = permStatus(DATA_DIR);
    ok(`桥接令牌: ${file}（权限 ${(st.tokenMode ?? 0).toString(8).padStart(4, "0")}，内容不打印也不上传）`);
    ok(`数据目录已收到 0700: ${DATA_DIR}`);
    return;
  }

  // check：如实报，不偷偷改——唯一的例外是目录权限，那是这次要修的洞本身
  const before = permStatus(DATA_DIR);
  if (!before.tokenExists) bad(`没有桥接令牌 ${file}，跑 ${REINSTALL_CMD} 生成`);
  else if (WIN) ok(`桥接令牌就位（隔离交给 NTFS ACL，%USERPROFILE% 默认仅本人可读）`);
  else if (before.tokenMode !== 0o600)
    warn(`桥接令牌权限是 ${before.tokenMode.toString(8)}，应为 600：chmod 600 ${file}`);
  else ok(`桥接令牌就位（600）`);

  if (WIN) return; // POSIX mode 在 NTFS 上是演的（恒 666/777），按它报警只会误导

  if (before.dirMode === null) {
    skip(`数据目录还不存在 ${DATA_DIR}（装一次就有了）`);
  } else if (before.dirMode !== 0o700) {
    ensureDataDir(DATA_DIR);
    warn(`数据目录原本是 ${before.dirMode.toString(8)}（别的用户能进来），已收紧为 700`);
  } else if (before.dirMode === 0o700) ok("数据目录 700");

  for (const [label, sock] of listSocks(DATA_DIR)) {
    if (!fs.existsSync(sock)) continue;
    const m = fs.statSync(sock).mode & 0o777;
    // socket 是活的连接端点，不去动它：改权限对已建立的连接没用，
    // 而重启一次 MCP server 就会按新逻辑建成 0600
    if (m !== 0o600) warn(`${label} socket 权限是 ${m.toString(8)}（应为 600），重启 MCP server 即可修正`);
    else ok(`${label} socket 600`);
  }
}

// ------------------------------------------------- 卸载时剩下的那些产物
//
// 这些以前**一个都没清**：EXT_STABLE_DIR 只在定义/install/打印三处出现，卸载分支里
// 一次都没有（npx 用户被留下 894KB / 48 个文件）；两个日志和 traces / screenshots /
// cookies 在整个安装器里 0 处引用，永远不会被删。
//
// 分三类处理，标准是「这东西是谁的」：
//   - 我们自己的运行时产物（稳定扩展副本、两个日志）→ 直接删，留着只会让人困惑。
//   - cookies → **必须删**。那是完整会话凭据的明文。用户卸载之后以为清干净了，
//     盘上却留着一份能直接冒充他登录的东西——这是卸载器唯一不能含糊的一项。
//   - traces / screenshots → 是用户让我们产出的东西，他可能还要看；不替他做主删，
//     但必须**点名说它们还在**并给出路径。默默留着才是最坏的那一种。
const COOKIE_DIR = path.resolve(readEnv("COOKIE_DIR") || path.join(DATA_DIR, "cookies"));
const TRACE_DIR = path.resolve(readEnv("TRACE_DIR") || path.join(DATA_DIR, "traces"));
const SHOT_DIR = path.resolve(readEnv("SHOT_DIR") || path.join(DATA_DIR, "screenshots"));
const LOG_FILES = [
  path.join(DATA_DIR, "cli.log"), // browser-launch.mjs
  path.join(DATA_DIR, "cli.log.1"),
  path.join(DATA_DIR, "host.log"), // native-host/host.mjs
  path.join(DATA_DIR, "host.log.1"),
  path.join(DATA_DIR, "auto-update.log"), // auto-update.mjs
  path.join(DATA_DIR, "auto-update.log.1"),
  path.join(DATA_DIR, "auto-update.json"),
  path.join(DATA_DIR, "auto-update.lock"),
];

/** 目录里有几个文件（递归）；不存在按 0 算 */
function countFiles(dir) {
  let n = 0;
  const walk = (p) => {
    let entries;
    try {
      entries = fs.readdirSync(p, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) (e.isDirectory() ? walk : () => n++)(path.join(p, e.name));
  };
  if (fs.existsSync(dir)) walk(dir);
  return n;
}

/** 这个路径在不在我们自己的数据目录里——env 改过位置的，不替用户删他自己指定的目录 */
const insideDataDir = (p) => {
  const rel = path.relative(DATA_DIR, p);
  return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel);
};

function doLeftovers() {
  if (MODE !== "uninstall") return;

  // npx 用户「加载已解压」指的就是这个副本，卸载当然要连它一起走
  if (fs.existsSync(EXT_STABLE_DIR))
    removeAndReport(`扩展副本（${countFiles(EXT_STABLE_DIR)} 个文件）`, EXT_STABLE_DIR);
  else skip("扩展副本: 本来就没有（git 检出的用户直接从仓库加载）");

  for (const f of LOG_FILES) {
    if (!fs.existsSync(f)) continue;
    step(`删除日志 ${path.basename(f)}`, () => (fs.unlinkSync(f), ok(`日志已删除 ${f}`)));
  }

  doManagedCli();

  const cookies = countFiles(COOKIE_DIR);
  if (cookies && insideDataDir(COOKIE_DIR))
    removeAndReport(`导出的 cookie（${cookies} 个文件，完整会话凭据的明文，不能留在盘上）`, COOKIE_DIR);
  else if (cookies)
    warn(`导出的 cookie 还在 ${COOKIE_DIR}（${cookies} 个文件，**完整会话凭据的明文**）：\n    这个位置是你自己用 STAGEFINCH_COOKIE_DIR 指定的，不替你删，请自己处理。`);

  // 用户产出的东西：不替他删，但要让他知道还在
  for (const [label, dir] of [
    ["操作留痕 trace", TRACE_DIR],
    ["截图", SHOT_DIR],
  ]) {
    const n = countFiles(dir);
    if (n) warn(`${label}还留在 ${dir}（${n} 个文件）：那是你让工具产出的东西，卸载不替你删。不要了自己删掉即可。`);
  }

  // 上面都清完之后数据目录常常就空了（只剩它自己）。空了就顺手收掉，
  // 免得家目录里留一个空的点目录；没空说明还有东西，那更不该删。
  step("移除空的数据目录", () => {
    if (fs.existsSync(DATA_DIR) && fs.readdirSync(DATA_DIR).length === 0) {
      fs.rmdirSync(DATA_DIR);
      ok(`数据目录已移除 ${DATA_DIR}`);
    }
  });
}

// --------------------------------------------------- --print-config 纯输出
//
// 谁在用这条：
//   · 安装 skill（skills/install-stagefinch/）——碰上安装器没收录的客户端时，
//     agent 拿 `--print-config=json` 的字段去照着那家客户端自己的 schema 改写，
//     而不是靠猜路径。猜出来的配置指向一个不存在的文件，客户端只报一句
//     Connection closed，用户完全无从下手。
//   · 管道：`npx @liang-hz/agent-in-chrome check --print-config | jq -r .mcp.launcher.command`。
//
// 所以铁律是 **stdout 只有配置本身，别的一个字都不许有**（提示走 stderr），
// 而且这条路径**一个字节都不写盘**：它是「给我看配置」，不是「给我装一遍」。
//
// 另一条纪律：这里的每个字段都从安装器自己的常量/探测里取，不许现编一份。
// 现编的那份迟早和真实安装行为漂移，而漂移的表现正是上面那句 Connection closed。

/*
 * agent 清单里的 target 是**给人看的一句话**，不一定是单个路径：
 * DeepSeek Harness 是多个 profile 用「、」连起来的，Claude Code 有 CLI 时还带一句
 * 「（经 claude mcp add，scope: user）」。要拿去读文件就得先还原成路径。
 */
export function configPathsOf(target) {
  return String(target || "")
    .split("、")
    .map((s) => s.replace(/（.*$/, "").trim())
    .filter(Boolean);
}

/** 深度找一个**完全相等**的键名（同 agents.mjs 的 findOurEntries：含而不等的是别人的东西） */
function hasKeyDeep(node, name) {
  if (!node || typeof node !== "object" || Array.isArray(node)) return false;
  for (const [k, v] of Object.entries(node)) {
    if (k === name) return true;
    if (hasKeyDeep(v, name)) return true;
  }
  return false;
}

/**
 * 这份配置文件里有没有我们这条登记。
 *
 * 只答「在不在」，**不校验形状**——形状对不对是 `check` 的活，它会一条条说清楚
 * 「已注册但指向 X」。这里要是也去判形状，两处判据迟早说法不一致。
 *
 * JSON 走键名精确匹配；Codex 的 TOML 和 dsh 的 YAML 没有零依赖解析器可用，
 * 退回全文找我们的名字（`[mcp_servers.agent-in-chrome]`、`serverName: agent-in-chrome`、
 * 以及指向运行时目录的那条 command 路径都会命中）。
 */
export function configHasOurEntry(file, name = MCP_NAME) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return false;
  }
  try {
    return hasKeyDeep(JSON.parse(text), name);
  } catch {}
  return text.includes(name);
}

/** GUI 客户端拉起启动器的那对 command/args —— 形状与 agents.mjs 的 guiEntry 一致（测试钉死） */
function launcherEntry() {
  return WIN ? { command: "cmd", args: ["/c", MCP_LAUNCHER], env: {} } : { command: MCP_LAUNCHER, args: [], env: {} };
}
/** 不依赖安装路径的那条（机器上没装过、或不想固定路径时用） */
function npxEntry() {
  // 注意用的是 PKG_NAME 而不是 MCP_NAME：npx 认包名。包只有一个 bin 时 npx 会跑它，
  // 哪怕 bin 名（agent-in-chrome）和包名（@liang-hz/agent-in-chrome）不同名——
  // 2026-09-09 用 @vscode/vsce（bin 叫 vsce）实测过，npm 11.6.2 正常跑通。
  return { command: "npx", args: ["-y", PKG_NAME, "serve"], env: {} };
}

/** 浏览器名当 JSON 键：`Chrome Beta` → `chrome-beta` */
const browserKey = (n) => n.toLowerCase().replace(/\s+/g, "-");

/* 机器可读的安装事实。纯读，不改任何东西。 */
export function configFacts() {
  const version = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;
  const nativeHost = { name: HOST_NAME, manifestPaths: {} };
  if (WIN) {
    // Windows 上清单只有一份文件，各浏览器的注册表键都指向它（见 doHostsWin）
    nativeHost.registryKeys = {};
    for (const [name, key] of winBrowserKeys()) {
      nativeHost.manifestPaths[browserKey(name)] = WIN_HOST_MANIFEST;
      nativeHost.registryKeys[browserKey(name)] = key;
    }
  } else {
    for (const [name, dir] of browserDirs()) nativeHost.manifestPaths[browserKey(name)] = path.join(dir, `${HOST_NAME}.json`);
  }
  return {
    version,
    runtimeDir: RUNTIME_DIR,
    serverPath: SERVER_PATH,
    // 装没装过的判据用启动器：它是 install 才会生成的东西，且正是配置里要写进去的那个路径
    installed: fs.existsSync(MCP_LAUNCHER),
    mcp: { name: MCP_NAME, launcher: launcherEntry(), npx: npxEntry() },
    extension: {
      // git 检出的用户直接从仓库加载，npx 用户加载安装器复制出来的稳定副本（见 EXT_STABLE_DIR）
      dir: IS_GIT_CHECKOUT ? path.join(ROOT, "extension") : EXT_STABLE_DIR,
      id: EXT_ID,
      ids: EXT_IDS,
      storeUrl: STORE_URL,
    },
    nativeHost,
    agents: buildAgents({ serverPath: SERVER_PATH, mcpLauncher: MCP_LAUNCHER }).map((a) => ({
      id: a.id,
      name: a.name,
      detected: !!a.detected,
      configPath: a.target,
      registered: configPathsOf(a.target).some((f) => configHasOurEntry(f)),
    })),
  };
}

const tomlStr = (s) => JSON.stringify(String(s)); // TOML 的基本字符串转义规则和 JSON 的一致

export const PRINT_FORMATS = ["json", "toml", "claude-cli"];

/* 把事实渲染成一种格式。返回的字符串就是 stdout 的全部内容。 */
export function renderConfig(fmt, facts = configFacts()) {
  if (fmt === "json") return JSON.stringify(facts, null, 2) + "\n";
  const { launcher, npx } = facts.mcp;
  if (fmt === "toml") {
    // Codex 风格（~/.codex/config.toml）。两段是二选一，所以 npx 那段注释掉——
    // 同名的表在 TOML 里重复定义是**语法错误**，两段都放开会让整份配置解析失败。
    return (
      `# Stagefinch v${facts.version} — Codex 风格的 MCP 配置\n` +
      `# 本机 launcher 版：路径在安装后稳定，且固化了 node 绝对路径（GUI 客户端没有终端 PATH）\n` +
      `[mcp_servers.${MCP_NAME}]\n` +
      `command = ${tomlStr(launcher.command)}\n` +
      `args = [${launcher.args.map(tomlStr).join(", ")}]\n` +
      `\n# 不依赖安装路径的版本（和上面二选一，同名表不能同时存在）：\n` +
      `# [mcp_servers.${MCP_NAME}]\n` +
      `# command = ${tomlStr(npx.command)}\n` +
      `# args = [${npx.args.map(tomlStr).join(", ")}]\n`
    );
  }
  if (fmt === "claude-cli") {
    // Claude Code 自己的注册就是这一条（见 agents.mjs 的 claude-code 分支）：
    // CLI 拿得到终端 PATH，所以直接 node + server.mjs，不用绕启动器。
    return (
      `claude mcp add --scope user ${MCP_NAME} -- node ${facts.serverPath}\n` +
      `\n# 不依赖安装路径的版本（和上面二选一）：\n` +
      `# claude mcp add --scope user ${MCP_NAME} -- ${npx.command} ${npx.args.join(" ")}\n`
    );
  }
  throw new Error(`未知格式 ${fmt}`);
}

/**
 * `--print-config` 的整条路径。返回退出码。
 *
 * 无论调用方给的是哪个 mode 都**只读不写**：把它误加在 `install` 后面的人，
 * 拿到的应该是配置，不是一次真实安装。
 */
function doPrintConfig(fmt, mode) {
  if (!PRINT_FORMATS.includes(fmt)) {
    console.error(`--print-config 的格式只认 ${PRINT_FORMATS.join(" / ")}，收到的是 ${JSON.stringify(fmt)}`);
    return 2;
  }
  let text;
  try {
    text = renderConfig(fmt);
  } catch (e) {
    console.error(`生成配置失败：${String(e?.message || e)}`);
    return 1;
  }
  // 提示一律 stderr：stdout 要能直接进 jq / 重定向成配置文件
  console.error(`# stagefinch --print-config=${fmt}（只读：没有检查、也没有改动任何文件）`);
  if (mode !== "check") console.error(`# 注意：--print-config 忽略了 ${mode} 这个动作，什么都没装/没卸。`);
  process.stdout.write(text);
  return 0;
}

// ------------------------------------------------- 旧目录（~/.agent-in-chrome）安全迁移

const CLI_PROFILE_SKIP_NAMES = new Set([
  "SingletonLock",
  "SingletonSocket",
  "SingletonCookie",
  "aic-cli-spawn.lock",
  "stagefinch-cli-spawn.lock",
]);

function copyFileIfMissing(src, dst, mode = null) {
  if (!fs.existsSync(src) || fs.existsSync(dst)) return false;
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  const tmp = `${dst}.incoming-${process.pid}`;
  fs.copyFileSync(src, tmp);
  if (!WIN && mode !== null) fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, dst);
  return true;
}

function mergeDirMissing(srcDir, dstDir, { dirMode = null, fileMode = null, skipNames = null } = {}) {
  let copied = 0;
  let errors = 0;
  if (!fs.existsSync(srcDir)) return { copied, errors, ok: true };
  fs.mkdirSync(dstDir, { recursive: true, ...(dirMode !== null ? { mode: dirMode } : {}) });
  if (!WIN && dirMode !== null) {
    try {
      fs.chmodSync(dstDir, dirMode);
    } catch {}
  }
  const walk = (from, to) => {
    let entries;
    try {
      entries = fs.readdirSync(from, { withFileTypes: true });
    } catch {
      errors++;
      return;
    }
    for (const e of entries) {
      if (skipNames?.has(e.name)) continue;
      const src = path.join(from, e.name);
      const dst = path.join(to, e.name);
      if (e.isSymbolicLink()) continue; // 跳过锁文件软链与非普通文件
      if (e.isDirectory()) {
        try {
          fs.mkdirSync(dst, { recursive: true });
          walk(src, dst);
        } catch {
          errors++;
        }
      } else if (e.isFile()) {
        try {
          if (copyFileIfMissing(src, dst, fileMode)) copied++;
        } catch {
          errors++;
        }
      }
    }
  };
  walk(srcDir, dstDir);
  return { copied, errors, ok: errors === 0 };
}

function migrateCliProfile() {
  if (!fs.existsSync(LEGACY_CLI_PROFILE_DIR)) return { existed: false, copied: 0, ok: true };
  const res = mergeDirMissing(LEGACY_CLI_PROFILE_DIR, CLI_PROFILE_DIR, { skipNames: CLI_PROFILE_SKIP_NAMES });
  // 将旧版 cli-* 内部文件名对齐到新前缀（已有新文件时不覆盖）
  for (const [oldName, newName] of [
    ["aic-cli-browser.json", "stagefinch-cli-browser.json"],
    ["aic-cli-local-state.json", "stagefinch-cli-local-state.json"],
    ["aic-cli-session-state.json", "stagefinch-cli-session-state.json"],
    ["aic-borrowed-cookies.json", "stagefinch-borrowed-cookies.json"],
  ]) {
    const oldF = path.join(CLI_PROFILE_DIR, oldName);
    const newF = path.join(CLI_PROFILE_DIR, newName);
    if (fs.existsSync(oldF) && !fs.existsSync(newF)) {
      try {
        fs.renameSync(oldF, newF);
      } catch {}
    }
  }
  // 修正浏览器记录里的 profileDir 路径，避免 aliveBrowser 把它判成异目录记录
  const pidFile = path.join(CLI_PROFILE_DIR, "stagefinch-cli-browser.json");
  if (fs.existsSync(pidFile)) {
    try {
      const rec = JSON.parse(fs.readFileSync(pidFile, "utf8"));
      if (rec && rec.profileDir === LEGACY_CLI_PROFILE_DIR) {
        rec.profileDir = CLI_PROFILE_DIR;
        const tmp = `${pidFile}.incoming-${process.pid}`;
        fs.writeFileSync(tmp, JSON.stringify(rec, null, 2) + "\n");
        fs.renameSync(tmp, pidFile);
      }
    } catch {}
  }
  return { existed: true, copied: res.copied, ok: res.ok };
}

/**
 * 存量用户迁移前半段（只拷不删，幂等）：在安装器写新目录前把旧 ~/.agent-in-chrome 的
 * 用户状态（token / config.json / cookies / screenshots / traces / cli-profile）安全迁入 ~/.stagefinch。
 * 全新用户机器没有 ~/.agent-in-chrome，直接返回 hadLegacy:false，零字节残留。
 */
function migrateLegacyDataDir() {
  if (!fs.existsSync(LEGACY_DATA_DIR)) return { hadLegacy: false };
  ensureDataDir(DATA_DIR);
  const migrated = [];

  // 令牌优先保留原值（且仅在非空时迁移），避免与既有进程/配置失配
  const legacyTok = tokenPath(LEGACY_DATA_DIR);
  const newTok = tokenPath(DATA_DIR);
  if (fs.existsSync(legacyTok) && !fs.existsSync(newTok)) {
    try {
      const text = fs.readFileSync(legacyTok, "utf8").trim();
      if (text) {
        const tmp = `${newTok}.incoming-${process.pid}`;
        fs.writeFileSync(tmp, text, { mode: 0o600 });
        if (!WIN) fs.chmodSync(tmp, 0o600);
        fs.renameSync(tmp, newTok);
        migrated.push("token");
      }
    } catch (e) {
      warn(`迁移旧桥接令牌失败：${e.message}`);
    }
  }

  const legacyCfg = path.join(LEGACY_DATA_DIR, "config.json");
  const newCfg = path.join(DATA_DIR, "config.json");
  if (copyFileIfMissing(legacyCfg, newCfg, 0o600)) migrated.push("config.json");

  const cookiesRes = mergeDirMissing(path.join(LEGACY_DATA_DIR, "cookies"), path.join(DATA_DIR, "cookies"), {
    dirMode: 0o700,
    fileMode: 0o600,
  });
  if (cookiesRes.copied) migrated.push(`cookies(${cookiesRes.copied})`);

  const shotsRes = mergeDirMissing(path.join(LEGACY_DATA_DIR, "screenshots"), path.join(DATA_DIR, "screenshots"));
  if (shotsRes.copied) migrated.push(`screenshots(${shotsRes.copied})`);

  const tracesRes = mergeDirMissing(path.join(LEGACY_DATA_DIR, "traces"), path.join(DATA_DIR, "traces"), {
    dirMode: 0o700,
    fileMode: 0o600,
  });
  if (tracesRes.copied) migrated.push(`traces(${tracesRes.copied})`);

  const cliProfRes = migrateCliProfile();
  if (cliProfRes.copied) migrated.push(`cli-profile(${cliProfRes.copied})`);

  if (migrated.length) {
    ok(`已从 ${LEGACY_DATA_DIR} 迁移状态到 ${DATA_DIR}：${migrated.join("、")}`);
  } else {
    skip(`检测到旧目录 ${LEGACY_DATA_DIR}（新目录状态已齐，跳过覆盖）`);
  }

  return {
    hadLegacy: true,
    dirStatus: {
      cookiesOk: cookiesRes.ok,
      screenshotsOk: shotsRes.ok,
      tracesOk: tracesRes.ok,
      cliProfileOk: cliProfRes.ok,
    },
  };
}

/**
 * 存量用户迁移后半段（在新运行时、MCP 配置、skill 软链全部落位后才执行）：
 * 只清理我们明确托管的旧文件/目录，绝不对 ~/.agent-in-chrome 做整目录 rm -rf，
 * 用户自己放在里面的文件（如 backups/、手写文档等）完整保留并提示。
 */
function cleanupLegacyDataDir(mig) {
  if (!mig?.hadLegacy || !fs.existsSync(LEGACY_DATA_DIR)) return;

  const unlinkQuiet = (p) => {
    try {
      if (fs.existsSync(p)) fs.unlinkSync(p);
    } catch {}
  };
  const rmQuiet = (p) => {
    try {
      if (fs.existsSync(p)) removeTree(p);
    } catch {}
  };

  if (fs.existsSync(tokenPath(DATA_DIR))) unlinkQuiet(tokenPath(LEGACY_DATA_DIR));
  if (fs.existsSync(path.join(DATA_DIR, "config.json"))) unlinkQuiet(path.join(LEGACY_DATA_DIR, "config.json"));

  // 清理旧目录中的已知临时文件、日志、socket 与会话认领文件
  let topEntries = [];
  try {
    topEntries = fs.readdirSync(LEGACY_DATA_DIR, { withFileTypes: true });
  } catch {}
  const EPHEMERAL_FILE_RE =
    /^(?:agent-in-chrome(?:-cli(?:-[0-9a-f]{8})?)?\.sock|agent-in-chrome-(?:host|cli|cli-browser)\.log(?:\.1)?|auto-update\.(?:json|lock|log(?:\.1)?)|e2e-runs\.json|session-.+\.json)$/;
  for (const e of topEntries) {
    if (!e.isDirectory() && EPHEMERAL_FILE_RE.test(e.name)) {
      unlinkQuiet(path.join(LEGACY_DATA_DIR, e.name));
    }
  }

  // 重建在新目录的资产与已完整迁移的数据目录
  rmQuiet(path.join(LEGACY_DATA_DIR, "skills"));
  rmQuiet(path.join(LEGACY_DATA_DIR, "commands"));
  if (mig.dirStatus?.cookiesOk) rmQuiet(path.join(LEGACY_DATA_DIR, "cookies"));
  if (mig.dirStatus?.screenshotsOk) rmQuiet(path.join(LEGACY_DATA_DIR, "screenshots"));
  if (mig.dirStatus?.tracesOk) rmQuiet(path.join(LEGACY_DATA_DIR, "traces"));

  // npx 用户的旧版稳定扩展副本：若 Chrome 仍以「加载已解压」指着它，保留并提示以免扩展立即损坏
  const legacyExtDir = path.join(LEGACY_DATA_DIR, "extension");
  if (fs.existsSync(legacyExtDir)) {
    if (chromeLoadsUnpackedFrom(legacyExtDir)) {
      warn(
        `Chrome 当前仍从 ${legacyExtDir} 加载已解压扩展，已暂留该目录避免扩展损坏；` +
          `建议改用 Chrome 应用商店版或重新加载 ${EXT_STABLE_DIR} 后删除旧目录`
      );
    } else {
      rmQuiet(legacyExtDir);
    }
  }

  // 旧运行时目录 ~/.agent-in-chrome/agent-in-chrome：只清已知托管项，保留用户自建脚本
  if (fs.existsSync(LEGACY_RUNTIME_DIR)) {
    let rtEntries = [];
    try {
      rtEntries = fs.readdirSync(LEGACY_RUNTIME_DIR, { withFileTypes: true });
    } catch {}
    const KNOWN_RT_FILES = new Set([
      "package.json",
      "mcp-launcher.sh",
      "mcp-launcher.bat",
      "native-host-launcher.sh",
      "native-host-launcher.bat",
      `${LEGACY_HOST_NAME}.json`,
      "cli-browser.json",
    ]);
    const KNOWN_RT_DIRS = new Set(["cdp", "extension", "mac-foreground"]);
    for (const e of rtEntries) {
      const p = path.join(LEGACY_RUNTIME_DIR, e.name);
      if (e.isDirectory()) {
        if (KNOWN_RT_DIRS.has(e.name) || (e.name === "cli-profile" && mig.dirStatus?.cliProfileOk)) rmQuiet(p);
      } else if (
        KNOWN_RT_FILES.has(e.name) ||
        e.name.endsWith(".mjs") ||
        /\.incoming-\d+$/.test(e.name) ||
        /\.stale-\d+$/.test(e.name)
      ) {
        unlinkQuiet(p);
      }
    }
    try {
      if (fs.readdirSync(LEGACY_RUNTIME_DIR).length === 0) fs.rmdirSync(LEGACY_RUNTIME_DIR);
    } catch {}
  }

  // 目录空了就顺手收掉；留有非托管文件时绝不强删并如实告知
  try {
    const left = fs.readdirSync(LEGACY_DATA_DIR);
    if (left.length === 0) {
      fs.rmdirSync(LEGACY_DATA_DIR);
      ok(`旧数据目录已迁空并移除 ${LEGACY_DATA_DIR}`);
    } else {
      warn(
        `旧数据目录 ${LEGACY_DATA_DIR} 中保留了非 Stagefinch 托管或正在使用的条目（${left.join("、")}），未自动删除；确认无用后可手动清理。`
      );
    }
  } catch {}
}

// ------------------------------------------------------------------- 主流程

function chmod() {
  if (MODE !== "install") return;
  ok(`运行时: ${RUNTIME.label}`);
}

/*
 * 主流程。mode: "install" | "check" | "uninstall"。
 * opts: { withCrx, yes, agents（agent id 数组或 null）, noAgents }
 *
 * bin/agent-in-chrome.mjs 和文件末尾的主守卫都走这里，git 克隆用户和 npx 用户
 * 拿到的是同一套行为。
 *
 * **返回退出码**（0 = 一条 ✗ 都没有，1 = 有）。两个入口都 process.exit 它：
 * `npm run check` 和 CI 里的 `&&` 才有可能看出失败。同一个进程里连着跑两次的
 * （测试就是这么用的）也对：计数每次进来清零。
 */
export async function run(mode, opts = {}) {
  MODE = mode;
  problems = 0;
  // --print-config 抢在所有步骤之前：它是纯输出，一个字节都不写盘，也不打任何
  // 检查输出到 stdout（stdout 归配置本身）。放在这里而不是 check 分支里，是为了
  // 让 `install --print-config` 这种误用也只是打印，不会真的装一遍。
  if (opts.printConfig) return doPrintConfig(opts.printConfig, mode);
  WITH_CRX = !!opts.withCrx;
  // --with-crx 要现打 CRX，签名私钥 ext-key.pem 不随 npm 包分发，按
  // STAGEFINCH_EXT_KEY → ~/.config/stagefinch/ext-key.pem → 仓库根目录 ext-key.pem 顺序查找。
  if (WITH_CRX && !IS_GIT_CHECKOUT) {
    console.log("\n  \x1b[33m!\x1b[0m --with-crx 只对克隆了仓库的开发者可用（需要本地签名私钥 ext-key.pem，npm 包里不含）。");
    console.log("    私钥查找顺序：STAGEFINCH_EXT_KEY → ~/.config/stagefinch/ext-key.pem → 仓库根目录 ext-key.pem。");
    console.log("    已改走默认的手动加载模式（效果一样，只是要你自己在 chrome://extensions 加载一次）。");
    WITH_CRX = false;
  }
  if (WITH_CRX && MODE === "install" && !WIN && !resolveExtKey({ env: process.env, home: HOME, root: ROOT })) {
    console.log("\n  \x1b[33m!\x1b[0m 未找到签名私钥 ext-key.pem（已依次检查 STAGEFINCH_EXT_KEY、~/.config/stagefinch/ext-key.pem、仓库根目录 ext-key.pem）。");
    console.log("    已改走默认的手动加载模式（效果一样，只是要你自己在 chrome://extensions 加载一次）。");
    WITH_CRX = false;
  }
  if (WITH_CRX && WIN) {
    // Windows 的 Chrome 从 33 起只装商店托管的扩展，External Extensions 目录里的
    // 本地 CRX 会被静默拒绝——这条自动装载的路在 Windows 上根本不存在。
    console.log("\n  \x1b[33m!\x1b[0m Windows 上 Chrome 不接受商店外的本地 CRX 自动装载，--with-crx 无效。");
    console.log("    已改走手动加载模式（chrome://extensions 加载已解压）。");
    WITH_CRX = false;
  }

  const TITLE = { install: "安装", uninstall: "卸载", check: "自检" }[MODE];
  console.log(`\n\x1b[1mStagefinch — ${TITLE}\x1b[0m`);
  console.log(`  插件目录  ${ROOT}`);
  console.log(`  扩展 ID   ${EXT_IDS.join("、")}\n`);

  // 存量用户迁移：先拷后装，确保新目录、MCP 配置与 skill 软链全部落位后再清理旧目录托管项
  let legacyMigration = { hadLegacy: false };
  if (MODE === "install" && fs.existsSync(LEGACY_DATA_DIR)) {
    console.log("\x1b[1m0. 迁移旧数据目录（~/.agent-in-chrome → ~/.stagefinch）\x1b[0m");
    legacyMigration = step("迁移旧数据目录", migrateLegacyDataDir) || { hadLegacy: true };
    console.log("");
  }

  // 每一段都用 step 兜住。卸载尤其要紧：一段抛出来就把后面的全带走了
  // （实测 Windows 上 rmSync 撞 EPERM，注册表键和 agent 配置全都轮不到清理），
  // 而 run() 的两个调用方（bin/stagefinch.mjs 和文件末尾的主守卫）都没有 try/catch。
  console.log("\x1b[1m1. 浏览器 native host\x1b[0m");
  step("浏览器 native host", doHosts);
  await stepAsync("前台归还 helper", doForegroundHelper);
  console.log("\n\x1b[1m2. Chrome 扩展\x1b[0m");
  if (!WITH_CRX && MODE === "install") {
    const hit = extensionLoadedIn();
    if (hit?.store) {
      const where =
        hit.profiles.length > 1
          ? `${hit.profiles.length} 个配置目录：${formatLoadedProfiles(hit.profiles)}`
          : hit.profile;
      ok(`Chrome 已装载商店版扩展（${where}）`);
      if (hit.unpackedAlso)
        warn(
          `检测到本地开发版扩展同时存在（${hit.unpackedProfiles.join("、")}），建议去 chrome://extensions 移除本地开发版避免重复`
        );
    } else if (hit) {
      const where =
        hit.profiles.length > 1
          ? `${hit.profiles.length} 个配置目录：${formatLoadedProfiles(hit.profiles)}`
          : `${hit.profile}，${hit.how}`;
      STORE_URL
        ? warn(`Chrome 当前装载的是本地版（${where}），建议改用 Chrome 应用商店版（自动更新）：${STORE_URL}`)
        : ok(`Chrome 已装载（${where}）`);
    } else if (STORE_URL) {
      skip(`Chrome 尚未装载扩展 — 打开 Chrome 应用商店一键添加：${STORE_URL}`);
    } else {
      skip("手动加载模式（加 --with-crx 可改为自动装载）");
    }
  } else if (!WITH_CRX && MODE === "check") {
    const hit = extensionLoadedIn();
    if (hit) {
      const where =
        hit.profiles.length > 1
          ? `${hit.profiles.length} 个配置目录：${formatLoadedProfiles(hit.profiles)}`
          : `${hit.profile}，${hit.how}`;
      ok(`Chrome 已装载（${where}）`);
      if (hit.unpackedAlso)
        warn(
          `检测到本地开发版扩展同时存在（${hit.unpackedProfiles.join("、")}），建议去 chrome://extensions 移除本地开发版避免重复`
        );
    } else {
      bad(
        STORE_URL
          ? `Chrome 尚未装载扩展 — 打开 Chrome 应用商店一键添加：${STORE_URL}`
          : "Chrome 尚未装载扩展（去 chrome://extensions 加载已解压）"
      );
    }
  } else {
    if (MODE === "install") {
      try {
        execFileSync(process.execPath, [path.join(ROOT, "scripts", "pack-crx.mjs")], { stdio: "pipe" });
        ok(`CRX 已打包 (v${extVersion()})`);
      } catch (e) {
        bad(`打包 CRX 失败: ${String(e.stderr || e.message).slice(0, 200)}`);
      }
    }
    step("Chrome 扩展", doCrx);
  }
  console.log("\n\x1b[1m3. agent MCP 注册\x1b[0m");
  step("MCP 启动器", doMcp);
  const agentResult =
    (await stepAsync("agent 注册", () =>
      runAgents(MODE, {
        serverPath: SERVER_PATH,
        mcpLauncher: MCP_LAUNCHER,
        yes: !!opts.yes,
        agents: opts.agents || null,
        noAgents: !!opts.noAgents,
      })
    )) || null;
  // D2：后台自动更新或手工 --no-agents 叠加旧目录迁移时，绝不新增未注册客户端，
  // 但把已经指向 ~/.agent-in-chrome/agent-in-chrome 的既有条目原地重指到 ~/.stagefinch/runtime
  if (MODE === "install" && opts.noAgents && legacyMigration.hadLegacy) {
    step("迁移重指既有客户端 MCP 配置", () => {
      const r = repointLegacyAgents({
        serverPath: SERVER_PATH,
        mcpLauncher: MCP_LAUNCHER,
        legacyRuntimeDir: LEGACY_RUNTIME_DIR,
      });
      if (r.repointed.length) {
        ok(`已将 ${r.repointed.length} 个指向旧运行时的既有客户端配置原地重指到 ${RUNTIME_DIR}（${r.repointed.join("、")}）`);
      }
    });
  }
  // agents.mjs 有自己的 ✗ 计数（它不共享这里的 bad），在这里并进来——
  // 不并的话「N 项没过」和屏幕上的 ✗ 条数对不上，退出码也漏掉「客户端没注册」这一整类。
  problems += agentProblemCount();
  console.log("\n\x1b[1m4. skill / command\x1b[0m");
  step("skill / command", doAssets);
  console.log("\n\x1b[1m5. 桥接令牌与权限\x1b[0m");
  step("桥接令牌", doToken);
  if (MODE === "install" && legacyMigration.hadLegacy) {
    console.log("\n\x1b[1m6. 清理旧目录托管残留\x1b[0m");
    step("清理旧目录托管残留", () => cleanupLegacyDataDir(legacyMigration));
    const oldProcs = legacyServerProcs(procSnapshot());
    if (oldProcs.length) {
      warn(
        `检测到 ${oldProcs.length} 个仍在运行旧路径（~/.agent-in-chrome/agent-in-chrome/server.mjs）的 MCP 进程（pid ${oldProcs
          .map((p) => p.pid)
          .join("、")}）。\n` +
          `    请在已打开的 AI 客户端里重连一次 MCP（如 Claude Code / WorkBuddy 跑 /mcp），让其切换到 ~/.stagefinch/runtime/server.mjs 与 ~/.stagefinch/bridge.sock。`
      );
    }
  }
  if (MODE === "uninstall") {
    console.log("\n\x1b[1m6. 其余产物\x1b[0m");
    doLeftovers();
  }
  if (MODE === "check") {
    console.log("\n\x1b[1m6. 桥接通道与多配置状态\x1b[0m");
    const cfgInfo = step("配置文件", checkConfig);
    reportBridge(await bridgeState({ inspectCluster: true }), cfgInfo);
  }
  if (MODE === "install") {
    // 装完探一眼端点。「装的时候恰好有旧版 server 占着主」是这次升级最容易踩的坑，
    // 它的表现是「装完一路报绿、用起来死活不通」——必须在这里就说出来。
    // 没问题就一个字都不多说。
    const st = await bridgeState();
    if (st.owner === "legacy") {
      console.log("\n\x1b[1m桥接通道\x1b[0m");
      reportBridge(st);
    }
  }
  if (MODE === "install") {
    console.log("");
    chmod();
  }

  printOutro(agentResult);
  if (problems) console.log(`\x1b[31m${problems} 项没过\x1b[0m（往上翻看 ✗ 那几行），退出码 1\n`);
  return problems ? 1 : 0;
}

/**
 * 装完要交代「注册了哪几家、怎么单独摘掉」。
 *
 * agent 代跑时是**默认全装**的（非 TTY 不弹清单），用户没有在那一刻做过任何选择——
 * 所以这句话是他事后知情和反悔的唯一入口。它不是锦上添花的日志，是那个默认的正当性来源。
 */
function printRegistered(res) {
  if (MODE !== "install" || !res) return;
  const { installed = [], skipped = [] } = res;
  if (!installed.length) return;
  console.log(`
\x1b[1m已注册进这 ${installed.length} 个客户端：\x1b[0m ${installed.join("、")}${
    skipped.length ? `\n（跳过：${skipped.join("、")}）` : ""
  }
  不想要其中某一家：\x1b[36mnpx ${PKG_NAME} uninstall --agents=${installed[0]}\x1b[0m
  全部摘掉：        \x1b[36mnpx ${PKG_NAME} uninstall\x1b[0m
  只会删掉配置里 "${MCP_NAME}" 这一个键，改前自动备份，文件其余内容不动。`);
}

function printOutro(agentResult) {
  printRegistered(agentResult);
  if (MODE === "install") {
    const loaded = !WITH_CRX ? extensionLoadedIn() : null;
    const extDir = IS_GIT_CHECKOUT ? path.join(ROOT, "extension") : EXT_STABLE_DIR;
    let steps;
    if (WITH_CRX) {
      steps = `  \x1b[33m完全退出 Chrome 再重开\x1b[0m（⌘Q，不是关窗口）——只有\x1b[1m自动装扩展\x1b[0m
  这条路要重启（Chrome 只在启动时扫 External Extensions 目录）。
  Chrome 可能弹一个「已添加新扩展程序」的气泡，点启用即可。`;
    } else if (STORE_URL && loaded?.store) {
      const where =
        loaded.profiles.length > 1
          ? `${loaded.profiles.length} 个配置目录：${formatLoadedProfiles(loaded.profiles)}`
          : loaded.profile;
      steps = `  \x1b[32m✓ Chrome 应用商店版扩展已就位\x1b[0m（${where}），不用重启 Chrome。${
        loaded.unpackedAlso
          ? `\n  \x1b[33m!\x1b[0m 检测到本地加载版仍在（${loaded.unpackedProfiles.join("、")}），建议到 chrome://extensions 移除旧的本地版。`
          : ""
      }`;
    } else if (STORE_URL) {
      steps = `  \x1b[1m1. 从 Chrome 应用商店一键安装扩展\x1b[0m（不用开开发者模式、自动更新）：
     \x1b[36m${STORE_URL}\x1b[0m
  \x1b[1m2. 把扩展钉到工具栏\x1b[0m：地址栏右边的拼图图标 🧩 → Stagefinch → 点图钉。
  \x1b[1m不用重启 Chrome。\x1b[0m扩展装好后 30 秒内自动连上；等不及就点扩展图标 →「立即重连」。
  （无法访问 Chrome 应用商店？离线兜底：chrome://extensions 开开发者模式 →「加载已解压」选 ${extDir}）`;
    } else {
      steps = `  chrome://extensions → 右上角开「开发者模式」→「加载已解压的扩展程序」→ 选：
       ${extDir}${
         IS_GIT_CHECKOUT
           ? ""
           : `
       （这是安装器复制出来的稳定副本。npx 的缓存目录会被清理，不能从那里加载；
        以后升级重跑一次 npx ${PKG_NAME}@latest install，这份副本会跟着更新。）`
       }
       macOS 的文件选择器默认不显示 . 开头的目录：按 ⌘⇧G 粘上面这条路径，或 ⌘⇧. 显示隐藏文件。
       装上后核对卡片上的扩展 ID = ${EXT_ID}，对不上就是选错目录了。

  \x1b[1m把扩展钉到工具栏\x1b[0m：地址栏右边的拼图图标 🧩 → Stagefinch → 点图钉。
  下面每一句「点扩展图标」都是指它，不钉住就得每次翻拼图菜单。

  \x1b[1m不用重启 Chrome。\x1b[0m扩展每 30 秒会自己重连一次，装完等一下就通了；
  等不及就点一下扩展图标 →「重连」，立即生效。
  （Chrome 是在每次 connectNative 时现读 native host 配置的，不是只在启动时读——
   这一条 0.31.0 实测推翻了旧说法。）`;
    }

    console.log(`
\x1b[1m还差这些：\x1b[0m

${steps}

  然后在 agent 里让 MCP 生效——\x1b[1m同样不用重启\x1b[0m：
  Claude Code / WorkBuddy 跑 \x1b[36m/mcp\x1b[0m 重连即可；别的客户端在 Settings → MCP 里
  重连一下 "${MCP_NAME}"。只有完全没有重连入口的客户端才需要重开。

\x1b[1m然后直接在 agent 里验：\x1b[0m说「列一下我打开的标签页」，或跑 /stagefinch。
能列出你真实的标签页，就说明整条链路通了。

要是不通，随时跑这条逐项自检看卡在哪（agent 运行中也可直接查桥接主节点与在线配置文件）：
  npx ${PKG_NAME}@latest check

（装不上、连不通的完整排查步骤在 /install-stagefinch 里。）
`);
  } else if (MODE === "check") {
    console.log("\n上面有 ✗ 的项就是没装好的地方。全绿仍连不上：点扩展图标看弹窗里的断开原因，或点「重连」（不用重启 Chrome）。\n");
  } else {
    // 有没清干净的就如实说，别用一句「卸载完成」盖过去——用户得知道盘上还剩什么、
    // 为什么剩、以及怎么收尾。以前这里连崩都是一段堆栈，更谈不上交代。
    if (LEFTOVERS.length) {
      console.log(`\n\x1b[33m卸载没能全部完成\x1b[0m，这 ${LEFTOVERS.length} 项没收干净：`);
      for (const l of LEFTOVERS) console.log(`  · ${l.what}：${l.why}${l.hint ? `\n    ${l.hint}` : ""}`);
      console.log(`  其余步骤都已经跑完了。把上面挡路的东西（多半是还开着的浏览器）处理掉，再跑一次卸载即可。`);
    }
    console.log(`
卸载${LEFTOVERS.length ? "（部分）" : ""}完成。还剩两件事需要你手动做：
  1. 到 chrome://extensions 里移除「Stagefinch」扩展
  2. 在 agent 里刷新 MCP 列表（Claude Code / WorkBuddy 跑 /mcp），不用重启
`);
  }
}

// --------------------------------------------------------------- 命令行入口

/* bin/agent-in-chrome.mjs 也用它解析旗标，两个入口认同一套写法 */
export function parseFlags(argv) {
  const agentsArg = argv.find((a) => a.startsWith("--agents="));
  // `--print-config` 不带值时按 json 算（管道里最常要的就是它）。
  // 值不合法**不在这里报错**：交给 run()（doPrintConfig）统一说一句「只认这几种」，
  // 免得它掉进「不认识的旗标」那条通用错误里——那句话会让人以为整个旗标不存在。
  const printArg = argv.find((a) => a === "--print-config" || a.startsWith("--print-config="));
  const KNOWN = new Set(["--uninstall", "--check", "--with-crx", "--yes", "-y", "--no-agents", "--help", "-h", "--print-config"]);
  return {
    printConfig: printArg ? printArg.slice("--print-config=".length) || "json" : null,
    mode: argv.includes("--uninstall") ? "uninstall" : argv.includes("--check") ? "check" : "install",
    help: argv.includes("--help") || argv.includes("-h"),
    withCrx: argv.includes("--with-crx"),
    yes: argv.includes("--yes") || argv.includes("-y"),
    noAgents: argv.includes("--no-agents"),
    agents: agentsArg
      ? agentsArg
          .slice("--agents=".length)
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : null,
    // 认不出的旗标必须报出来而不是当没看见：默认模式是 install（会写盘、改配置），
    // `--help` 或拼错的 `--agent=kimi` 静默落进「完整安装 / 注册全部」是最糟的意外。
    //
    // **裸位置参数同样算认不出**。以前只过滤 `-` 开头的，于是
    // `node scripts/install.mjs check`（把子命令写法用到脚本上）会被当成一次
    // 无旗标调用 —— 也就是**完整安装**：想自检的人得到的是一次写盘。
    // 同理 `--agents kimi`（该用等号却写了空格）里的 `kimi` 也会被吞掉，
    // 结果是「注册全部客户端」。宁可报错让人重打一次。
    unknown: argv.filter((a) => !KNOWN.has(a) && !a.startsWith("--agents=") && !a.startsWith("--print-config=")),
  };
}

export const FLAGS_USAGE = `用法：node scripts/install.mjs [--check | --uninstall] [旗标]

不带模式旗标就是安装。旗标：
  --check          自检：逐项检查装好没有，不改任何东西
  --uninstall      卸载：移除安装写入的一切（agent 配置只摘我们自己的键，改前有备份）
  --yes / -y       跳过逐个确认
  --agents=a,b     只注册这些 agent。可用 id 见 --check 的输出，当前是：
                   claude-code、claude-desktop、workbuddy、workbuddy-ai、zcode、
                   opencode、kimi、gemini、antigravity、cursor、windsurf、
                   qoder-cli、qoder-cli-cn、qoder-ide-cn、trae-cn、qoder-ide、
                   trae、deepseek-harness、codex
  --no-agents      跳过 agent 注册
  --print-config[=json|toml|claude-cli]
                   只把安装事实（路径、启动方式、扩展目录、各 agent 状态）打到 stdout，
                   一个字节都不写盘。其余提示走 stderr，便于管道接 jq。
                   给安装器没收录的客户端手动登记时用这个，不要凭记忆猜路径。
  --with-crx       自动装载扩展（需本地 ext-key.pem：STAGEFINCH_EXT_KEY → ~/.config/stagefinch/ext-key.pem → 仓库根）
  --help / -h      显示本帮助`;

// 直接 `node scripts/install.mjs` 跑本文件时才执行；被 bin 入口 import 时不执行
const isMain = (() => {
  try {
    return !!process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (isMain) {
  const flags = parseFlags(process.argv.slice(2));
  if (flags.help) {
    console.log(FLAGS_USAGE);
  } else if (flags.unknown.length) {
    console.error(`不认识的旗标：${flags.unknown.join(" ")}\n\n${FLAGS_USAGE}`);
    process.exit(2);
  } else {
    // 退出码就是「有没有 ✗」：`npm run check`、CI、以及任何 `&&` 串起来的命令
    // 才看得出失败（以前一律 0，红字只有人眼看得见）
    // exitCode 而不是 process.exit()：立刻退会截断还在管道里的 stdout
    process.exitCode = await run(flags.mode, flags);
  }
}
