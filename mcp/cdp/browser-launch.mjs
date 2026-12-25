// Stagefinch — CLI / headless 模式：自己起一个浏览器，用直连 CDP 驱动。
//
// 桌面模式（用户自己开的 Chrome + 装好的扩展）完全不经过这个文件。
// CLI / headless 模式面向的是没有桌面前提的场合：终端里的 agent、cron、CI、远程机器。
//
// 本模块管的是浏览器的一生：找二进制（findBrowser）、拼命令行（browserArgs）、
// 冷启动或认领已在跑的实例（ensureBrowser）、收孤儿（sweepOrphans）、
// 收场（stopBrowser / stopBrowserGracefully）。用的是**用户机器上那个正式版 Chrome**，
// 不是 Chrome for Testing——指纹差别站点看得见。
//
// ---------------------------------------------------------------------------
// 为什么这里用**用户机器上那个正式版 Chrome**，而不是 Chrome for Testing
//
// 因为指纹。这个产品的立身之本是「像真人在用真浏览器」，换成 Chrome for Testing
// 就全送掉了。2026-07-30 实测三种组合读页面里能被任何站点读到的那些项：
//
//   stable 有头      UA=Chrome/150.0.0.0            languages=[en-US,en]
//   stable headless  UA=HeadlessChrome/150.0.0.0    languages=[en-US,en]
//   CfT    headless  UA=HeadlessChrome/146.0.0.0    languages=[en-US]
//
// CfT 除了 headless 那道，还额外带「版本落后 4 个大版本」和 languages 少一项，
// 而 userAgentData.brands 里更是直接写着 Google Chrome for Testing。
// 而 stable 有头 vs stable headless 在我探的那十来项里**只差 UA 一项**——
// 所以 headless 是可用的，只要把 UA（连 UA-CH）抹平，见 cdp/chrome-shim.mjs。
//
// ---------------------------------------------------------------------------
// 为什么 CLI 模式不复用扩展（别再往这个方向花时间了）
//
// 想过「一套传输层、两个浏览器来源」：扩展 + native host + socket 全部复用，
// 只把浏览器换成自启的。走不通，正式版 Chrome 两条装扩展的路都封死了
// （2026-07-30 实测 150.0.7871.187）：
//
//   ① `--load-extension`：137+ 起不再接受命令行加载解压扩展。
//   ② External Extensions 目录装签名 CRX（`install.mjs --with-crx` 那条）：
//      装得上（location=EXTERNAL_PREF、解包到 Extensions/<id>/<ver>_0），但立刻被
//      disable。问 chrome://extensions-internals，Chrome 自己给的原因是
//      `DISABLE_NOT_VERIFIED`——外部安装的扩展要有商店签名背书。
//      `--extensions-install-verification=none` 不解。
//
// Chrome 是故意封死静默侧载的，不该跟它斗。所以 CLI 模式改走直连 CDP：
// 不需要扩展、不需要 native host、不需要 unix socket 主从竞争，
// 而工具层（sw.js 那 7000 行）靠 cdp/chrome-shim.mjs 原样复用。
// ---------------------------------------------------------------------------

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { scriptCmd } from "../cli-invocation.mjs";
import { readEnv } from "../env.mjs";

// 提示里那条「去收掉占用者」的命令，按用户的装法拼（git 检出敲脚本，npm 装的敲子命令）。
const CLI_BROWSER = scriptCmd("cli-browser");

const HOME = os.homedir();

export const DATA_DIR = path.join(HOME, ".stagefinch");
export const RUNTIME_DIR = path.join(DATA_DIR, "runtime");
export const DEFAULT_PROFILE_DIR = path.join(DATA_DIR, "cli-profile");
/*
 * CLI 模式专用 profile，可用 STAGEFINCH_PROFILE 指到别处，恒为绝对路径。
 * **不能是用户日常那个 profile**：新版 Chrome 会直接拒绝对默认 profile 开
 * `--remote-debugging-port`。代价是这个 profile 第一次跑没有任何登录态，需要的站点得
 * 在里面登一次（登完就持久留着）。
 */
/**
 * 为什么不能用用户日常那个 profile：Chrome 136+ 起，`--remote-debugging-port`
 * 配默认 profile 会被直接拒绝（防的正是「偷偷开个调试端口读走你的登录态」）。
 * 所以必须是另一个 user-data-dir——它同时也意味着**第一次跑是全新的、没有任何
 * 登录态**，需要登录的站点得在这个 profile 里登一次（登完就持久留着）。
 *
 * 这里 resolve 一下：这条路径要参与「两个进程说的是不是同一个 profile」的字符串
 * 比对（见 aliveBrowser），`/tmp/a`、`/tmp/a/`、相对路径得先归一成同一条；
 * 它同时也是 `--user-data-dir=` 的值，绝对路径不受调用方 cwd 影响。
 */
export const PROFILE_DIR = path.resolve(readEnv("PROFILE") || DEFAULT_PROFILE_DIR);
/**
 * 浏览器记录**跟着 profile 放**，不放 RUNTIME_DIR。
 *
 * 0.26.2 之前它是 `<RUNTIME_DIR>/cli-browser.json`——不按 profile 分。于是两个各给了
 * 不同 `STAGEFINCH_PROFILE` 的实例会轮流往同一份文件里写，A 读出来的是 B 的 pid。
 * 2026-07-30 两个 agent 并排跑 CLI 模式时实测到的后果分两种：
 *
 *   ① 响的：A 拿着 B 的 pid（活着），却按**自己的** profile 去找 DevToolsActivePort
 *      （那个文件本来就是按 profile 放的），于是报「pid=NNN 还活着，但读不到它的
 *      调试端点」。响是运气好。
 *   ② 哑的，也是危险的那种：A 自己的端口文件也在，于是 A 正常驱动自己的浏览器，
 *      但记录里躺着 B 的 pid——「最后一个走的人关灯」和 `--stop` 于是去杀 B 的浏览器。
 *
 * 为什么是放进 profile 目录，而不是给文件名掺个 profile 的 hash：那样「两个 profile
 * 共用一份记录」这件事**从结构上就不成立**了，不必再指望 hash 不撞。旁边的
 * DevToolsActivePort、SingletonLock 本来也都是按 profile 放的，记录跟它们待在一起，
 * 「一个 profile 一套状态」才是一句完整的话。
 */
const PID_BASENAME = "stagefinch-cli-browser.json";
const LEGACY_PID_BASENAME = "aic-cli-browser.json";
const PID_FILE = path.join(PROFILE_DIR, PID_BASENAME);
const LEGACY_PROFILE_PID_FILE = path.join(PROFILE_DIR, LEGACY_PID_BASENAME);
/**
 * 0.26.2 之前那份共用记录。只为一件事留着：升级时手上正热着一个浏览器，别让它
 * 变成谁也管不着的孤儿（`--stop` 说「没有在跑的浏览器」，而它还占着 profile）。
 * 认它的前提是它记的 profileDir 正是本 profile——见 locatePid。
 * 等大家手上的浏览器都轮换过一遍，这个常量和 locatePid 里那条兜底可以一起删。
 */
const LEGACY_PID_FILE = path.join(RUNTIME_DIR, "cli-browser.json");
const LOG_FILE = path.join(DATA_DIR, "cli.log");
/**
 * 浏览器自己的 stdout/stderr **跟着 profile 放**，理由同 PID_FILE：并发多实例时
 * 每个 profile 一个浏览器，十几个浏览器往同一个文件里写，排障时根本分不出哪行是谁的。
 */
const BROWSER_LOG = path.join(PROFILE_DIR, "stagefinch-cli-browser.log");

export const LAUNCH_MODE = ["1", "true", "yes", "on"].includes(
  String(readEnv("LAUNCH") || "").toLowerCase()
);
export const HEADLESS = !["0", "false", "no", "off"].includes(
  String(readEnv("HEADLESS") ?? "1").toLowerCase()
);
/* 退出时不收浏览器，留给下一次调用热启动（STAGEFINCH_KEEP=1） */
export const KEEP_BROWSER = ["1", "true", "yes", "on"].includes(
  String(readEnv("KEEP") || "").toLowerCase()
);

/*
 * CDP 走管道还是走 TCP 端口。**默认管道。**
 *
 * · 管道（`--remote-debugging-pipe`，走子进程的 fd 3/4）：不开任何 TCP 端口、
 *   也不写 DevToolsActivePort，只有父进程用得上；代价是浏览器绑在本进程上，
 *   活不过它，也没法被别的进程收养。
 * · 端口（`--remote-debugging-port`）：可被收养（KEEP 热复用、主退出后从会话接管
 *   都靠它），代价是那个端口**没有任何访问控制**——本机任何进程连上就能全权驱动。
 *
 * 所以开关挂在 KEEP 上（它的含义本就是「这个浏览器要活过本进程」）：默认走管道，
 * `AGENT_IN_CHROME_KEEP=1` 走端口。显式压过：`AGENT_IN_CHROME_CDP_TRANSPORT=pipe|port`。
 */
/**
 * `--remote-debugging-port` 那条链路**没有任何访问控制**：Chrome 不认令牌，
 * 任何以当前用户身份跑在本机的进程连上 `ws://127.0.0.1:<端口>` 就能全权驱动这个
 * 浏览器（读 cookie、以用户身份发认证请求），端口号还写在 DevToolsActivePort 里。
 * 桌面模式那套 socket 令牌在这条路上帮不上忙。
 *
 * `--remote-debugging-pipe` 走子进程的 fd 3/4，**天然只有父进程用得上**。
 * 实测（2026-08-05，Chrome 151）：这样起来的浏览器监听的 TCP 端口是 **0 个**，
 * 也**不写** DevToolsActivePort——暴露面不是变小，是没有了。
 *
 * 代价只有一条，也是实测出来的：**浏览器绑在本进程上**。关掉 fd3/fd4 之后
 * Chrome 三秒内自己退出，所以它活不过本进程，也**没法被别的进程收养**。
 * 而收养正是 KEEP 热复用、以及「主退出后从会话接管」的实现方式。
 *
 * 所以开关就挂在 KEEP 上——它本来的含义就是「这个浏览器要活过本进程」：
 *   · 默认（KEEP 关）：管道。浏览器私有、随本进程生灭，零 TCP 暴露面。
 *   · `AGENT_IN_CHROME_KEEP=1`：端口。换来可被收养/热复用，代价是那个没有
 *     访问控制的端口——docs/CLI.md 里写明了这笔交易。
 *
 * 想显式压过这个判断（比如调试）：`AGENT_IN_CHROME_CDP_TRANSPORT=pipe|port`。
 */
const TRANSPORT_ENV = String(readEnv("CDP_TRANSPORT") || "").toLowerCase();
export const USE_PIPE = TRANSPORT_ENV === "pipe" ? true : TRANSPORT_ENV === "port" ? false : !KEEP_BROWSER;

// ------------------------------------------------- 启动预算，以及等它的宽限
//
// 这几个数**必须一起看**，分开拍就会错位：调用方等桥接就绪的宽限，得罩得住
// 「保证有一个浏览器可用」这件事最长可能花的时间。罩不住的后果不是超时报错那么直白——
// 系统明明在正常启动、几秒后就好了，调用方却先一步收到「自启的浏览器还没就绪」，
// 看起来像 bug，实际是我们自己不肯再等。
//
// 2026-08-05 实测就栽在这上面：宽限 25s 是硬写的，而管道模式的启动预算是
// 扫孤儿 2.5s + 拿端点 20s = 22.5s——**只剩 2.5s 余量**。机器一忙（e2e:concurrency
// 跑到 F 节时同机还开着好几个 Chrome）就越过去，于是 6 个并发冷启动里偶尔有一个
// 被打回，而其余断言（浏览器起来了、标签页各归各、锁已释放）全是绿的。
// 端口模式更离谱：预算 32.5s，宽限 25s，**本来就是负余量**。
//
// 所以现在宽限由预算算出来，而不是另外拍一个数——两边再也不会各改各的。
/* sweepOrphans 先 SIGTERM 等这么久，还赖着再 SIGKILL 等那么久；两段之和就是它的预算 */
const SWEEP_TERM_MS = 2_000;
const SWEEP_KILL_MS = 500;
const SWEEP_BUDGET_MS = SWEEP_TERM_MS + SWEEP_KILL_MS;
/* 管道传输拿端点的上限（在 fd3 上问一句 Browser.getVersion） */
const PIPE_ENDPOINT_MS = 20_000;
/* 端口传输拿端点的上限（等 DevToolsActivePort 出现并验明正身） */
const PORT_ENDPOINT_MS = 30_000;

/* 「保证有一个浏览器可用」最长可能花多久 —— 各段预算之和，不是拍出来的数 */
export const STARTUP_BUDGET_MS = SWEEP_BUDGET_MS + (USE_PIPE ? PIPE_ENDPOINT_MS : PORT_ENDPOINT_MS);

/*
 * 调用方等桥接就绪的宽限。留一半余量：预算是各段**理论上限**之和，真实路径还要
 * 加上进程 spawn、ps 快照、磁盘这些没法计入预算的开销。
 * 上限由 MCP 的 60s 调用超时兜着——超过它再等也没意义，桥接那边会先一步被杀掉。
 */
export const BRIDGE_GRACE_MS = Math.min(Math.round(STARTUP_BUDGET_MS * 1.5), 50_000);

/**
 * 日志上限。超了就把当前这份挪成 `.1`（只留一代），从头再写。
 *
 * 为什么需要：这几份日志原来是纯 append，没有上限也没有轮转——装了大半年的机器上
 * 实测浏览器日志已经 1.9MB，而它永远不会自己变小。用户看不见它、也不会想到去删，
 * 只有磁盘慢慢被吃掉。留一代旧的是为了排障：刚出问题就轮转了的话，现场就没了。
 */
const LOG_MAX_BYTES = 2_000_000;

/* 每次落盘先看一眼要不要轮转：超过 maxBytes 就把当前这份挪成 `.1`（只留一代）。所有日志共用这一条 */
export function rotateIfBig(file, maxBytes = LOG_MAX_BYTES) {
  try {
    if (fs.statSync(file).size < maxBytes) return false;
    fs.renameSync(file, `${file}.1`); // rename 是原子的，正在写的那一头不会读到半个文件
    return true;
  } catch {
    // 文件不存在（ENOENT）是最常见的一种，不是错误
    return false;
  }
}

/**
 * 轮转检查的频率：写够这么多字节才去 stat 一次。
 *
 * 原来是**每一行**都 statSync + mkdirSync + appendFileSync，三次系统调用里有两次
 * 是白付的——日志上限 2MB，一行几十字节，答案在几万行里都不会变。64KB 一查意味着
 * 最坏情况下文件比上限多长 64KB（3%），换掉的是 99% 的 stat。
 */
const LOG_CHECK_EVERY_BYTES = 64 * 1024;
let logSinceCheck = Infinity; // Infinity：第一行一定查（进程刚起来，不知道现状）

/*
 * 写一行日志：stderr 一份，`~/.agent-in-chrome/agent-in-chrome-cli.log` 一份（会轮转）。
 * **绝不能写 stdout**——那是 MCP 的 JSON-RPC 协议通道，往上写一个字节就把协议流毁了。
 */
export function log(...parts) {
  const line = `[${new Date().toISOString()}] ${parts.join(" ")}`;
  // 绝不能写 stdout：那是 MCP 的协议通道。
  try {
    process.stderr.write(line + "\n");
  } catch {}
  try {
    logSinceCheck += line.length + 1;
    if (logSinceCheck >= LOG_CHECK_EVERY_BYTES) {
      logSinceCheck = 0;
      fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
      rotateIfBig(LOG_FILE);
    }
    fs.appendFileSync(LOG_FILE, line + "\n");
  } catch {
    // 目录被删掉之类：补建一次再写，下一行会重新走到检查分支
    try {
      fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
      fs.appendFileSync(LOG_FILE, line + "\n");
    } catch {}
  }
}

// --------------------------------------------------------------- 找浏览器

function firstExisting(cands) {
  for (const c of cands) if (c && fs.existsSync(c)) return c;
  return null;
}

/*
 * 找浏览器。优先级就是「越像用户日常那台越好」：
 * 正式版 Chrome → Beta/Canary → Chromium / Edge（指纹会差，最后才用）。
 *
 * Windows 的候选按安装范围排：系统级（Program Files）→ 32 位系统级（Program Files
 * (x86)，官方默认位置）→ 每用户（%LocalAppData%）。Beta/Canary/Dev 各有
 * 自己的目录名（Chrome Beta / Chrome SxS / Chrome Dev），Canary 只发每用户安装。
 */
export function findBrowser() {
  const explicit = readEnv("BIN");
  if (explicit) {
    if (!fs.existsSync(explicit)) throw new Error(`STAGEFINCH_BIN 指的文件不存在：${explicit}`);
    return { bin: explicit, kind: "指定", stable: true };
  }

  const mac = process.platform === "darwin";
  const win = process.platform === "win32";
  // 环境变量可能被改掉（便携版、改装到别的盘），指不到时退回默认盘符——
  // 跟 reg.exe / explorer 的解析行为一致
  const PF = process.env.ProgramFiles || "C:\\Program Files";
  const PF86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  const LAD = process.env.LocalAppData || path.join(HOME, "AppData", "Local");
  const stableCands = mac
    ? [
        ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "正式版 Chrome"],
        [path.join(HOME, "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"), "正式版 Chrome"],
        ["/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta", "Chrome Beta"],
        ["/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary", "Chrome Canary"],
      ]
    : win
      ? [
          [path.join(PF, "Google", "Chrome", "Application", "chrome.exe"), "正式版 Chrome"],
          [path.join(PF86, "Google", "Chrome", "Application", "chrome.exe"), "正式版 Chrome"],
          [path.join(LAD, "Google", "Chrome", "Application", "chrome.exe"), "正式版 Chrome"],
          [path.join(PF, "Google", "Chrome Beta", "Application", "chrome.exe"), "Chrome Beta"],
          [path.join(PF86, "Google", "Chrome Beta", "Application", "chrome.exe"), "Chrome Beta"],
          [path.join(LAD, "Google", "Chrome Beta", "Application", "chrome.exe"), "Chrome Beta"],
          [path.join(LAD, "Google", "Chrome SxS", "Application", "chrome.exe"), "Chrome Canary"],
        ]
      : [
          ["/usr/bin/google-chrome", "正式版 Chrome"],
          ["/usr/bin/google-chrome-stable", "正式版 Chrome"],
          ["/opt/google/chrome/chrome", "正式版 Chrome"],
        ];
  for (const [bin, kind] of stableCands) if (fs.existsSync(bin)) return { bin, kind, stable: true };

  // 退路：只有在机器上真没装 Chrome 时才走到这里（比如干净的 CI 镜像）。
  // 指纹会明显差一截，所以调用方要把这件事说出来，不要静悄悄地用。
  // Windows 上最后一个退路是 Edge：每台 Windows 都有它，指纹的差别（brands 自报
  // Microsoft Edge）由 stable:false 那条警告说清楚，比「找不到浏览器」有用。
  const fallback = mac
    ? [
        ["/Applications/Chromium.app/Contents/MacOS/Chromium", "Chromium"],
        [
          "/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
          "Chrome for Testing",
        ],
      ]
    : win
      ? [
          [path.join(LAD, "Chromium", "Application", "chrome.exe"), "Chromium"],
          [path.join(PF, "Chromium", "Application", "chrome.exe"), "Chromium"],
          [path.join(PF86, "Microsoft", "Edge", "Application", "msedge.exe"), "Microsoft Edge"],
          [path.join(PF, "Microsoft", "Edge", "Application", "msedge.exe"), "Microsoft Edge"],
          [path.join(LAD, "Microsoft", "Edge", "Application", "msedge.exe"), "Microsoft Edge"],
        ]
      : [
          ["/usr/bin/chromium", "Chromium"],
          ["/usr/bin/chromium-browser", "Chromium"],
        ];
  for (const [bin, kind] of fallback) if (fs.existsSync(bin)) return { bin, kind, stable: false };

  throw new Error(
    "找不到浏览器。CLI/headless 模式要用本机的 Chrome（指纹就该是它本来的样子）：\n" +
      (mac
        ? "  macOS：装 Google Chrome 到 /Applications 即可\n"
        : win
          ? "  Windows：装 Google Chrome（默认装到 Program Files 即可），或用 STAGEFINCH_BIN 指路径\n"
          : "  Linux：apt install google-chrome-stable，或用 STAGEFINCH_BIN 指路径\n") +
      "也可以用 STAGEFINCH_BIN 指定任意 Chromium 系二进制。"
  );
}

// ---------------------------------------------------------------- 起浏览器

/**
 * headless 该对外报的那个 UA（也就是有头时的真实 UA）。
 *
 * 为什么要在**启动参数**里给，而不是只靠 CDP 的 Emulation.setUserAgentOverride：
 * 那条命令是**按 target 生效**的，Worker / ServiceWorker 是独立 target，吃不到。
 * 实测（CreepJS，2026-07-30）：主线程报 Chrome/150.0.0.0、worker 里仍报
 * HeadlessChrome/150.0.0.0 —— 两处对不上，比老老实实报 headless 还像机器人。
 * `--user-agent` 是进程级的，所有上下文和出站请求头一致。
 *
 * UA 串本身已被 Chrome 的 UA reduction 冻结成固定模板（次版本号一律 0.0.0），
 * 所以按平台套模板 + 从二进制问出主版本号就能拼出和有头一模一样的那条。
 */
/**
 * `<bin> --version` 的结果缓存，键是 `bin + mtime`。
 *
 * 那是一次 execFileSync —— 冷启动路径上同步 spawn 一个完整的 Chrome 进程只为读一行
 * 版本号（实测 30~80ms，慢的机器上更久），而答案在浏览器升级之前不会变。mtime 进键：
 * Chrome 升级会换掉二进制，缓存自动作废，不会拿旧版本号拼出错的 UA。
 * 只在进程内活着，所以最多省到本进程内的重复调用（一次 MCP server 生命周期里
 * 冷启动 + 重试可能调好几次）。
 */
const versionCache = new Map();
/**
 * Windows 上从安装目录旁的版本目录读主版本号。
 *
 * 为什么不用 `--version`：chrome.exe 是 GUI 程序，`--version` 在 Windows 上**不往
 * stdout 打版本号**（实测 2026-09-22，Chrome 153.0.8010.48：打出来的是一段 GBK 编码的
 * 「要在现有的浏览器会话中打开」提示，还顺带短暂起了一个进程）。版本号改从安装布局认：
 * Chrome/Edge 的自带安装器都把二进制和版本目录并排放——
 *
 *     <dir>/chrome.exe   <dir>/153.0.8010.48/
 *
 * 取编号最大的那个（升级后新旧版本目录会短暂共存），返回主版本号。
 * AGENT_IN_CHROME_BIN 指到没有版本目录的便携布局时认不出 → 返回 ""，headedUserAgent
 * 返回 null、不加 --user-agent——headless 的 UA 会带 HeadlessChrome 字样，cli-browser
 * 的自检会把它报出来，不会静默。
 */
function winMajorFromSiblingDir(bin) {
  try {
    const dirs = fs
      .readdirSync(path.dirname(bin), { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^\d+\.\d+\.\d+\.\d+$/.test(d.name))
      .map((d) => d.name)
      .sort((a, b) => {
        const pa = a.split(".").map(Number);
        const pb = b.split(".").map(Number);
        for (let i = 0; i < 4; i++) if (pa[i] !== pb[i]) return pb[i] - pa[i];
        return 0;
      });
    return (dirs[0] || "").split(".")[0] || "";
  } catch {
    return "";
  }
}
function browserMajorVersion(bin) {
  let key = bin;
  try {
    key = `${bin}@${fs.statSync(bin).mtimeMs}`;
  } catch {}
  if (versionCache.has(key)) return versionCache.get(key);
  let major = "";
  if (process.platform === "win32") {
    // 别去 spawn `--version`：除了拿不到版本号，还会短暂起一个 Chrome 进程、可能把
    // 参数交接给用户正开着的那个实例。冷启动热路径上这一下是白付的。
    major = winMajorFromSiblingDir(bin);
  } else {
    try {
      const out = execFileSync(bin, ["--version"], { encoding: "utf8" });
      major = (out.match(/(\d+)\.\d+\.\d+\.\d+/) || [])[1] || "";
    } catch {}
  }
  versionCache.set(key, major);
  return major;
}

function headedUserAgent(bin) {
  const major = browserMajorVersion(bin);
  if (!major) return null;
  const plat =
    process.platform === "darwin"
      ? "Macintosh; Intel Mac OS X 10_15_7"
      : process.platform === "win32"
        ? "Windows NT 10.0; Win64; x64"
        : "X11; Linux x86_64";
  return `Mozilla/5.0 (${plat}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

/*
 * 自启浏览器的认领标记，写在浏览器进程自己的命令行上（不依赖任何文件）。
 * 值是**起它的那个进程的 pid**，扫孤儿靠它认「这个浏览器是不是我们起的、还有没有人要」。
 */
/**
 * 事故（2026-07-31）：一次 e2e 跑完留下一个 `--headless` 的浏览器，用的是用户那个
 * Chrome.app。macOS 的 LaunchServices 只认 app bundle —— 用户点 Dock 上的 Chrome，
 * 系统看见「已经在运行」就去激活这个没有窗口的进程，表现是「Chrome 打不开了」，
 * 而且隔了 30 小时才发作，完全看不出跟测试有关。
 *
 * 原来的清理只挂在 `process.on("exit")` 上：SIGKILL、硬崩、被测试框架强杀的 server
 * 一律走不到那里；临时 profile 用完即删，pidfile 也跟着没了，于是那个浏览器
 * **永远不会有人再来回收**。所以标记必须写在浏览器进程自己身上——不依赖任何文件。
 */
export const OWNER_FLAG = "--stagefinch-owner";
const LEGACY_OWNER_FLAG = "--aic-owner";

/**
 * 从进程的命令行里读出它的 `--user-data-dir`，读不到给 null。
 *
 * 值一直取到下一个 ` --` 开头的旗标为止：路径里带空格（macOS 的
 * `Application Support` 之流）不能把它截成半截。我们自己 spawn 的命令行里
 * user-data-dir 后面永远还有别的旗标（--remote-debugging-port 紧跟其后），
 * 所以这个边界总是存在。
 *
 * Windows 的进程表里命令行按** spawn 时的原样**记，路径带空格时整个旗标（含值）
 * 被一对引号包住（`"--user-data-dir=C:\a b" --headless`），也有只包值的写法
 * （`--user-data-dir="C:\a b"`）——非贪婪截断后值的一侧会带出半边引号，两侧的
 * 引号都不属于路径，剥掉（POSIX 的路径里没有引号，剥是空操作）。
 *
 * 输入先 trim：POSIX 的 `ps -p <pid> -o command=` 在行尾带一个换行，而 JS 的 `$`
 * 不认尾随换行之前的位置、`.` 又吃不掉换行——user-data-dir 恰好是最后一个旗标时
 * （手工起的浏览器常是这样）正则整个失配。pidRunsThisProfile 走的就是这条路，
 * 2026-09-29 实测：认领一律失败，e2e G 段两条红。Windows 的 CIM 查询输出经过
 * trim 没踩到，/bin/ps 的两处（快照按行切不受影响，单点查原文直喂）必踩。
 */
export function profileDirFrom(cmd) {
  const m = /--user-data-dir=(.+?)(?=\s--|$)/.exec(String(cmd || "").trim());
  return m ? m[1].replace(/^"|"$/g, "") : null;
}

/* 目录等：Windows 的路径不分大小写（agent-identity 同款判据），POSIX 按字面 */
const dirEq = (a, b) =>
  process.platform === "win32" ? String(a).toLowerCase() === String(b).toLowerCase() : a === b;

/*
 * 从进程列表里挑出「我们起的、而且**没人要了**」的浏览器，返回它们的 pid。
 *
 * 纯函数。判据严格到偏执，失败方向是**宁可漏杀，也绝不误杀用户自己的 Chrome**：
 * 必须带我们的标记（OWNER_FLAG，且前面是空白）、标记值是纯数字 pid、命令行里确实是
 * 浏览器、主人已经不在了；主人不在之后还要再问 profile 里的账——账上 adoptable=true
 * 或 managerPid 还活着，都表示「有人还要它」，不碰。
 *
 * @param procs [{pid, cmd}]
 * @param isAlive (pid) => boolean —— 判断主人 / 现任管理者是否还在
 * @param opts.readRecord (profileDir) => 该 profile 的浏览器记录，不给就回到只看主人的老判据
 * @param opts.excludeProfile 这个 profile 的浏览器一律不碰
 */
/**
 * 判据严格到偏执，因为
 * **误杀用户自己的 Chrome 比漏杀一个孤儿严重得多**：
 *   - 必须带我们的标记，且标记前面得是空白（`x--aic-owner=1` 这种粘连的不算）
 *   - 标记的值必须是纯数字 pid
 *   - 必须真的是个浏览器进程（命令行里有 chrome/chromium）
 *   - 主人还活着就不动：那是正在服役的浏览器
 *
 * **主人死了 ≠ 没人要了。** 这个项目里有三条路故意把「起它的进程退了、浏览器
 * 留下等人认领」当正常形态：AGENT_IN_CHROME_KEEP=1 的热复用、socket 主退出后
 * 从会话接管（bridge.close 的 peersLeft>0）、cli-browser.mjs 的烘热。0.32.0 引入
 * 本函数时只认了「主人死没死」，把这三条全当孤儿杀了——实测症状是并发 e2e 的
 * 接管一节直接崩、cli-browser.mjs 跑第二遍会把第一遍的浏览器杀掉再冷启动。
 * 所以主人死了之后还要再问 profile 里的账（readRecord 读 aic-cli-browser.json）：
 *   - 账上 adoptable=true            → 有人特意留下等认领，不碰
 *   - 账上 managerPid 还活着          → 已被新主认领（接管后命令行上的主人还是旧的），不碰
 *   - 没账 / 账记的不是这个 pid       → 真没人要了（--stop 清过账、profile 已删、陈旧账），收
 * readRecord 不给（老调用方、install.mjs 的报表）就回到只看主人的老判据。
 *
 * @param procs [{pid, cmd}]
 * @param isAlive (pid) => boolean —— 判断主人 / 现任管理者是否还在
 * @param opts.readRecord (profileDir) => 该 profile 的浏览器记录（aic-cli-browser.json）或 null
 * @param opts.excludeProfile 这个 profile 的浏览器一律不碰——调用方正要认领它，
 *        杀不杀由认领逻辑（adoptRunning / stopBrowser）说了算，不该在扫孤儿时顺手带走
 */
export function orphansFrom(procs, isAlive, { readRecord = null, excludeProfile = null } = {}) {
  const flags = [OWNER_FLAG, LEGACY_OWNER_FLAG].map((f) => f.replace(/[-]/g, "\\-")).join("|");
  const re = new RegExp(`(?:^|\\s)(?:${flags})=(\\d+)(?:\\s|$)`);
  const out = [];
  for (const p of procs || []) {
    const cmd = String(p?.cmd || "");
    if (!/chrome|chromium/i.test(cmd)) continue;
    const m = re.exec(cmd);
    if (!m) continue;
    const owner = Number(m[1]);
    if (!Number.isInteger(owner) || owner <= 0) continue;
    if (isAlive(owner)) continue;
    const profile = profileDirFrom(cmd);
    if (excludeProfile && profile && dirEq(profile, excludeProfile)) continue;
    if (readRecord && profile) {
      const rec = readRecord(profile);
      // 账必须点名**这一个**进程才算数：profile 被复制过、或账早已换代时，
      // 账上的保护不该罩到别的浏览器头上
      if (rec && Number(rec.pid) === Number(p.pid)) {
        if (rec.adoptable === true) continue;
        if (rec.managerPid && isAlive(Number(rec.managerPid))) continue;
      }
    }
    out.push(Number(p.pid));
  }
  return out;
}

/* 本机进程快照，只取 pid + 完整命令行 */
export function psSnapshot() {
  if (process.platform === "win32") {
    // Windows 没有 /bin/ps：进程表一次 PowerShell（Get-CimInstance Win32_Process）拉全。
    // tasklist 拿不到命令行，wmic 新版 Windows 已经不装（proc-win.mjs 实测 ENOENT），
    // CIM 是 Win8 起就有的那条。脚本的坑 install.mjs 的 procSnapshot 全踩过一遍，
    // 那边的写法原样搬：
    //   · -EncodedCommand 传脚本，免掉引号转义和 .ps1 执行策略两个雷；
    //   · 结果写临时文件不走 stdout——走 stdout 就得改 [Console]::OutputEncoding，
    //     那一句改的是共享控制台的代码页，子进程退出也不复原（用户终端会永久停在 65001）；
    //   · Out-File -Encoding utf8 + 剥 BOM，中文路径的命令行原样带得回来。
    // 实测一次 ~400ms（大头是 powershell.exe 自己起来），调用方（ensureBrowser 的
    // 扫孤儿 + 认领）一次冷启动只拉一拍，付得起。
    const tmp = path.join(os.tmpdir(), `sf-ps-${process.pid}-${Math.random().toString(36).slice(2)}.txt`);
    const ps = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const script =
      `$ProgressPreference = 'SilentlyContinue'\n` +
      `Get-CimInstance Win32_Process -Property ProcessId,CommandLine | ForEach-Object {\n` +
      `  if ($_.CommandLine) { $_.ProcessId.ToString() + "\`t" + ($_.CommandLine -replace "[\`r\`n]", " ") }\n` +
      `} | Out-File -FilePath ${JSON.stringify(tmp)} -Encoding utf8`;
    try {
      execFileSync(ps, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
        stdio: ["ignore", "ignore", "ignore"],
        timeout: 30_000,
        windowsHide: true,
      });
      return fs
        .readFileSync(tmp, "utf8")
        .replace(/^﻿/, "")
        .split("\n")
        .map((l) => /^(\d+)\t(.*)$/.exec(l.trim()))
        .filter(Boolean)
        .map((m) => ({ pid: Number(m[1]), cmd: m[2] }));
    } catch (e) {
      // 老毛病（install.mjs procSnapshot 的头注释）：失败咽成空数组，调用方拿到的是
      // 「没有孤儿」而不是「查不了」。这里没有 --check 那种用户可读的出口，至少
      // log 一声，浏览器日志里能查到。
      log(`Windows 进程表取不到（${String(e?.message || e).split("\n")[0].slice(0, 120)}）：` + "孤儿清扫和认领这一拍看不到别的进程");
      return [];
    } finally {
      try {
        fs.unlinkSync(tmp);
      } catch {}
    }
  }
  try {
    const out = execFileSync("/bin/ps", ["-eo", "pid=,command="], { encoding: "utf8", maxBuffer: 8 << 20 });
    return out
      .split("\n")
      .map((l) => {
        const m = /^\s*(\d+)\s+(.*)$/.exec(l);
        return m ? { pid: Number(m[1]), cmd: m[2] } : null;
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

export const pidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM"; // 存在但不属于我们，也算活着
  }
};

/**
 * 这个 pid 是不是一具**僵尸**（已经死了、只是父进程还没 wait 走它）。
 *
 * 僵尸等于没了：它不再持有任何句柄，也不占着 profile 的 ProcessSingleton。
 * 但 `kill(pid, 0)` 对它照样成功，所以「等它消失」那条循环会一直等到超时。
 *
 * 实测撞见过（2026-09-04，scripts/e2e.mjs G 节）：`--stop` 是被调用方
 * `execFileSync` **同步**调起的，调用方的事件循环停着、收不了 SIGCHLD，
 * 于是那具尸体在整个 --stop 期间都还在 ps 里挂着，--stop 只好报「没收掉」。
 *
 * Windows 上没有 /bin/ps，也没有僵尸这个概念——取不到就当不是。
 */
function pidIsZombie(pid) {
  if (process.platform === "win32") return false;
  try {
    const st = execFileSync("/bin/ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8", timeout: 2000 });
    return /^\s*Z/.test(String(st));
  } catch {
    return false; // ps 里没有这个 pid：那更是没了，交给外面的 pidAlive 断
  }
}

/* 给 orphansFrom 的账本读取器：<profile>/stagefinch-cli-browser.json（兼容旧名 aic-cli-browser.json） */
export function readProfileRecord(profileDir) {
  return readJson(path.join(profileDir, PID_BASENAME)) || readJson(path.join(profileDir, LEGACY_PID_BASENAME));
}

/**
 * 同步睡一会儿。
 *
 * 为什么不能用 await：sweepOrphans 的兜底调用点在 `process.on("exit")` 里
 * （scripts/e2e-browser.mjs），那里只跑得动同步代码——任何 await 之后的东西都不会执行。
 * Atomics.wait 是真的把线程停住，不是 while 空转烧 CPU。
 */
function sleepSync(ms) {
  if (!(ms > 0)) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/*
 * 盯着这批 pid 直到它们消失或超时，返回**还活着**的那些。
 *
 * 单独抽出来是为了能被注入着测：真进程的死亡时机不由我们说了算，
 * 拿真进程去测「等待逻辑对不对」只会测出一个偶发的测试。
 */
export function waitGone(pids, { isAlive = pidAlive, totalMs = 2000, stepMs = 50, sleep = sleepSync, now = Date.now } = {}) {
  let left = pids.filter(isAlive);
  const deadline = now() + totalMs;
  while (left.length) {
    const remain = deadline - now();
    if (remain <= 0) break;
    sleep(Math.min(stepMs, remain));
    left = left.filter(isAlive);
  }
  return left;
}

/**
 * 收掉所有没人要了的自启浏览器（判据见 orphansFrom）。
 *
 * 返回 `{ gone, stubborn }`：**gone 是确认已经不在了的**，stubborn 是信号发过去了、
 * 宽限也等过了、却还活着的。
 *
 * ---------------------------------------------------------------------------
 * 为什么返回值分成两半，而不是一个 `killed` 列表
 *
 * 老实现是「SIGTERM 发出去 → 立刻 push 进 killed → 立刻 return」。那个 killed 的真实
 * 含义是**已发信号**，不是已经没了，而函数名和注释都写着「收掉」「被收掉的 pid 列表」。
 * 调用方于是拿着一个可能是假的承诺往下走：
 *
 *   · ensureBrowser 起新浏览器之前调它，指望「用户那个 Chrome.app 已经不被占着了」
 *   · e2e-browser.mjs 的 exit 兜底调它，指望本次跑起来的浏览器无条件收干净——
 *     那道闸防的是 2026-07-31 的事故：一个残留的 headless 浏览器让用户的 Chrome
 *     整整 30 小时打不开（macOS 只认 app bundle，点 Dock 图标只会激活这个没窗口的进程）
 *
 * 症状在 scripts/e2e.mjs 的「sweepOrphans 把它收掉了」上露过头：约 1/5 的跑次里，
 * 发完信号 800ms 后进程还在。当时差点把它当成「测试等得不够久」调大宽限——那等于
 * 把报警器拆掉。真正的毛病是这个函数**从不核实自己有没有做成**，正是 CONTRIBUTING
 * 里点名的「工具报告成功，实际什么也没发生」。
 *
 * 所以现在：先礼后兵，而且**验完再报**。
 *
 *   1. SIGTERM 整组（渲染进程一起走），给 Chrome 机会自己把 profile 落盘后退出
 *   2. 同步等，逐个轮询，等到没了为止
 *   3. 还赖着的补 SIGKILL，再确认一次
 *   4. 确认没了的进 gone；还活着的（比如 EPERM——根本不归我们管）进 stubborn
 *
 * 没有孤儿时一次都不等，正常路径上不花任何时间。
 *
 * ---------------------------------------------------------------------------
 * 调用时机：起浏览器之前（ensureBrowser，最常撞上的时刻），以及 e2e 套件的退出兜底。
 * `install.mjs --check` 只用 orphansFrom **报告**、让用户自己动手，不在这里代劳。
 *
 * @param excludeProfile 见 orphansFrom：ensureBrowser 传自己的 profile 进来，
 *        自己正要认领的浏览器绝不能在这一步顺手杀掉
 */
/*
 * 收掉本机上「我们起的、没人要了」的浏览器（同步版）。
 * 先 SIGTERM 整组、等，还赖着再 SIGKILL、再等，**验完再报**：
 * 返回 {gone, stubborn}——确认没了的进 gone，杀不掉的进 stubborn，绝不谎报成功。
 * 没有孤儿时一次都不等。
 *
 * @param excludeProfile 这个 profile 的浏览器不碰（调用方自己正要认领它）
 */
export function sweepOrphans({
  excludeProfile = null,
  isAlive = pidAlive,
  kill = (pid, sig) => process.kill(pid, sig),
  sleep = sleepSync,
  procs = null,
  // 用上面那两个常量，别在这里另写字面量：BRIDGE_GRACE_MS 是按它们算出来的，
  // 各写各的就会悄悄错位（这正是 2026-08-05 那个假故障的成因）
  termGraceMs = SWEEP_TERM_MS,
  killGraceMs = SWEEP_KILL_MS,
} = {}) {
  const plan = sweepPlan({ excludeProfile, kill, procs });
  if (!plan) return { gone: [], stubborn: [] };
  const { targets, signal, signalled } = plan;
  // 一个信号都没发出去（全都 EPERM/不存在）：不等，直接照实说
  let left = signalled.length ? waitGone(signalled, { isAlive, totalMs: termGraceMs, sleep }) : [];
  if (left.length) {
    for (const pid of left) signal(pid, "SIGKILL");
    left = waitGone(left, { isAlive, totalMs: killGraceMs, sleep });
  }
  return sweepFinish(targets, signalled, left, isAlive);
}

/*
 * sweepOrphans 的异步版，参数与返回值完全相同。
 * **走得到 await 的调用方必须用这个**：同步那版用 Atomics.wait 把整条线程停住，
 * 最长 2.5s，那段时间事件循环完全冻结，MCP 的请求一律无人应答。
 * 同步版也不能删——`process.on("exit")` 里的兜底只跑得动同步代码。
 */
/**
 * 为什么：同步版用 `Atomics.wait` 把整条线程停住，最长 SWEEP_TERM_MS + SWEEP_KILL_MS
 *（2.5s）。ensureBrowser 是在 MCP server 已经 listen 之后跑的——那 2.5s 里事件循环
 * 完全冻结，`initialize` / `tools/list` / 从会话的连接一律无人应答，而客户端那边看到
 * 的只是「server 没反应」。真有孤儿要收时才会付这笔钱，但正是冷启动那一刻。
 */
export async function sweepOrphansAsync({
  excludeProfile = null,
  isAlive = pidAlive,
  kill = (pid, sig) => process.kill(pid, sig),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  procs = null,
  termGraceMs = SWEEP_TERM_MS,
  killGraceMs = SWEEP_KILL_MS,
} = {}) {
  const plan = sweepPlan({ excludeProfile, kill, procs });
  if (!plan) return { gone: [], stubborn: [] };
  const { targets, signal, signalled } = plan;
  let left = signalled.length ? await waitGoneAsync(signalled, { isAlive, totalMs: termGraceMs, sleep }) : [];
  if (left.length) {
    for (const pid of left) signal(pid, "SIGKILL");
    left = await waitGoneAsync(left, { isAlive, totalMs: killGraceMs, sleep });
  }
  return sweepFinish(targets, signalled, left, isAlive);
}

/**
 * 这个孤儿能不能整组打（`kill(-pid)`）。
 *
 * **端口模式才行。** 那条路的浏览器是 detached 起的，pid 就是组长，`-pid` 正好是
 * 「它和它的渲染进程」。管道模式故意不 detached（见 coldStart），浏览器落在起它的那个
 * 进程的组里，`-pid` 要么 ESRCH，要么——更坏——正好命中一个 **pgid 恰好等于这个 pid 的
 * 无关进程组**，把别人整组打了。stopBrowser 早就按 transport 分开走了，扫孤儿这条路
 * 一直没有（2026-09-05 补）：它打的是别人机器上正跑着的东西，误伤的样子是「某个进程
 * 莫名其妙没了」，从现场根本看不出是谁干的。
 *
 * 判据和 stopBrowser 一字不差（`transport !== "pipe"`），不另立一套：端口模式和
 * 0.52.0 之前那种没记 transport 的旧记录照旧整组打，行为不变；变的只有**账上明说是
 * 管道**的那一种——而那正是唯一会误伤别人的一种。孤儿本来也几乎只可能是端口模式的
 * （管道模式的浏览器绑在父进程上，父进程一死它跟着走，产生不了孤儿）。
 */
function canGroupKill(pid, procs) {
  // Windows 没有进程组，`kill(-pid)` 必然失败；process.kill(-pid) 在那边是
  // EINVAL，靠调用方的 try/catch 兜底也能活，但那样每次都在赌异常路径，
  // 显式认输更诚实。Windows 上孤儿一律只打主进程——Chrome 的渲染进程守着
  // mojo 通道，主进程一断它们自己跟着退。
  if (process.platform === "win32") return false;
  const cmd = (procs || []).find((p) => Number(p?.pid) === Number(pid))?.cmd;
  const profile = cmd ? profileDirFrom(String(cmd)) : null;
  if (!profile) return true; // 读不出 profile：回到老行为
  const rec = readProfileRecord(profile);
  return !rec || rec.transport !== "pipe";
}

/** 两个版本共用的前半段：算出该收谁、把 SIGTERM 发出去。没有孤儿就返回 null */
function sweepPlan({ excludeProfile, kill, procs }) {
  const snap = procs || psSnapshot();
  const targets = orphansFrom(snap, pidAlive, { readRecord: readProfileRecord, excludeProfile });
  if (!targets.length) return null;
  // 能整组打的才整组打（见 canGroupKill）；不能、或者组不存在，就只打主进程
  const signal = (pid, sig) => {
    if (canGroupKill(pid, snap)) {
      try {
        kill(-pid, sig);
        return true;
      } catch {}
    }
    try {
      kill(pid, sig);
      return true;
    } catch {
      return false;
    }
  };
  const signalled = targets.filter((pid) => signal(pid, "SIGTERM"));
  return { targets, signal, signalled };
}

/** 两个版本共用的后半段：验完再报（见上面那大段注释） */
function sweepFinish(targets, signalled, left, isAlive) {
  const stubborn = new Set(left);
  // 发信号就失败的那些也不算收掉——它们大概率还活着，只是不归我们管
  for (const pid of targets) if (!signalled.includes(pid) && isAlive(pid)) stubborn.add(pid);
  const gone = targets.filter((pid) => !stubborn.has(pid));

  if (gone.length) log(`收掉 ${gone.length} 个孤儿浏览器: ${gone.join(", ")}`);
  // 这一条必须响：它意味着用户的 Chrome 可能还是打不开，而我们已经尽力了
  if (stubborn.size) log(`有 ${stubborn.size} 个孤儿浏览器杀不掉（SIGKILL 之后仍在）: ${[...stubborn].join(", ")}`);
  return { gone, stubborn: [...stubborn] };
}

/* waitGone 的异步版：等法一样，只是把线程还给事件循环 */
export async function waitGoneAsync(pids, { isAlive = pidAlive, totalMs = 2000, stepMs = 50, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now } = {}) {
  let left = pids.filter(isAlive);
  const deadline = now() + totalMs;
  while (left.length) {
    const remain = deadline - now();
    if (remain <= 0) break;
    await sleep(Math.min(stepMs, remain));
    left = left.filter(isAlive);
  }
  return left;
}

/*
 * 拼浏览器命令行。固定带上本 profile 的 `--user-data-dir`、认领标记（OWNER_FLAG）、
 * 以及一串把「自动化痕迹」抹平的开关（navigator.webdriver、UA / UA-CH 等）。
 * pipe=true 走 `--remote-debugging-pipe`，否则 `--remote-debugging-port=<port>`（0 = 内核分配）。
 */
export function browserArgs({ headless = HEADLESS, port = 0, bin = null, pipe = USE_PIPE } = {}) {
  const args = [
    `--user-data-dir=${PROFILE_DIR}`,
    // 管道：走 fd 3/4，不开任何 TCP 端口（见 USE_PIPE）。
    // 端口：给 0 让内核分配，再从 <profile>/DevToolsActivePort 读回实际端口——
    // 写死端口会和用户机器上别的东西撞，也会让两个 CLI 浏览器互相抢。
    pipe ? "--remote-debugging-pipe" : `--remote-debugging-port=${port}`,
    // 首启噪音：欢迎页、默认浏览器询问、搜索引擎选择页
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-search-engine-choice-screen",
    // 上一次是被 kill 掉的时候别弹「恢复页面吗」
    "--hide-crash-restore-bubble",
    // headless 里没人点钥匙串授权框，会卡住。
    // 注意：这个 flag 决定 cookie 用哪把钥匙加密，**以后不能改**——
    // 改了这个 profile 里已存的登录态就解不开了，等于把人全登出。
    "--use-mock-keychain",
    "--password-store=basic",
    `--window-size=${readEnv("WINDOW") || "1280,800"}`,
    // navigator.webdriver 必须是 false。
    //
    // 实测（2026-07-30，Chrome 150）：只开 --remote-debugging-port 时，命令行开的
    // 那张标签页上 webdriver=false；但**我们用 Target.createTarget 开的标签页
    // webdriver=true**——CDP 建的 target 会被打上「自动化控制」的标记。
    // 而 CLI 模式每张页都是这么开的，等于每张页都自己举手。
    // 关掉这个 blink 特性就没有了（页面读不到 flag 本身）。别删。
    "--disable-blink-features=AutomationControlled",
    // ------------------------------------------------------------------
    // 别让这个 profile 无限长胖 —— 关掉「对一个 headless agent 浏览器毫无用处」的下载
    //
    // 2026-08-19 实测（Chrome 151，全新 profile，起来后什么都不干，等 60 秒）：
    // 2.4MB → 21MB，其中 optimization_guide_model_store 4.7MB、GraphiteDawnCache 5.6MB。
    // 本机那个跑了几周的 cli-profile 已经 277MB（component_crx_cache 36MB、
    // WasmTtsEngine 22MB —— 一个语音合成引擎、OnDeviceHeadSuggestModel 7.6MB…）。
    // 而这个产品会鼓励「一个任务一个隔离 profile」，每个都这么涨、又**没有任何东西
    // 会去清它**，那就是一处只增不减。
    //
    // 挑的判据只有一条：**页面看得见的东西一个字节都不许变**。指纹是这个产品的立身
    // 之本（见文件开头那段），所以改完逐项对过 cli-browser.mjs 的指纹自检——
    // UA / webdriver / brands（必须仍含 "Google Chrome"）/ fullVersionList / languages
    // 五项与改前**完全一致**。
    //
    // 刻意**不关** Safe Browsing：关掉会改变导航行为（拦截页、下载检查），
    // 那是「说不清的行为差异」，宁可少省那 20MB。
    //
    // 已知代价，写出来免得后人当 bug 查：组件不再更新，意味着 Widevine CDM、
    // CRLSet 这些也不再拉新的（Chrome 二进制里自带基线版本）。对一个短命的、
    // 只用来跑任务的隔离实例，这笔交易是划算的；要还原就把下面这一行删掉。
    "--disable-component-update",
    // OptimizationHints 是 optimization_guide_model_store 那几十 MB 的来源
    // （服务端下发的页面加载优化提示 + 端上模型）。页面读不到它的存在。
    // 注意：AGENT_IN_CHROME_ARGS 里再给一个 --disable-features 会**整个盖掉**这一条
    //（Chrome 取最后一次出现的值），要加就把这里的值一起带上。
    "--disable-features=OptimizationHints",
    // GPU 着色器磁盘缓存（GraphiteDawnCache + Default/ 里那几个 Dawn 缓存），实测
    // 60 秒就 5.6MB，而它只是省下次启动的着色器编译时间。
    // **动 GPU 相关的开关必须自己证明指纹没变**——canvas / WebGL 是最常用的指纹面。
    // 2026-08-19 对拍：开与关两个 profile 上量 WebGL vendor/renderer/unmaskedRenderer
    //（真 GPU：ANGLE Metal / Apple M1 Pro，不是 SwiftShader）、VERSION、
    // SHADING_LANGUAGE_VERSION、MAX_TEXTURE_SIZE、MAX_VIEWPORT_DIMS、
    // ALIASED_LINE_WIDTH_RANGE、全部 getSupportedExtensions()、以及一张画了文字和
    // emoji 的 canvas 的 toDataURL —— **两份 JSON 逐字相同**。
    "--disable-gpu-shader-disk-cache",
    // HTTP / 代码缓存本身是有用的（它让浏览快），但默认上限由磁盘余量算出来，
    // 能涨到几百 MB —— 老 profile 里 Default/Cache + Code Cache 就是 114MB。
    // 封一个够用的顶：缓存仍然生效，只是不再无边界。
    `--disk-cache-size=${Number(readEnv("DISK_CACHE") || 134_217_728)}`,
    // ------------------------------------------------------------------
    // 认领标记：这个浏览器是**我们**起的，起它的是哪个进程。
    // Chrome 会忽略不认识的开关，页面也读不到命令行——它只在本机的 ps 里可见。
    // sweepOrphans 靠它把「我们的」和「用户自己的 Chrome」分开，见那个函数的注释。
    `${OWNER_FLAG}=${process.pid}`,
  ];
  if (process.platform === "linux") args.push("--disable-dev-shm-usage");
  if (headless) {
    args.unshift("--headless=new");
    // headless 会把 UA 写成 HeadlessChrome/…，任何站点都读得到。见 headedUserAgent 的注释。
    const ua = bin ? headedUserAgent(bin) : null;
    if (ua) args.push(`--user-agent=${ua}`);
  }
  const extraArgs = readEnv("ARGS");
  if (extraArgs) args.push(...extraArgs.split(" ").filter(Boolean));
  // 刻意**不加** --enable-automation：它会让 navigator.webdriver 变成 true，
  // 等于自己举手说「我是自动化」。实测只开 --remote-debugging-port 时 webdriver=false。
  //
  // 代价要知道：CDP 的 `Browser.getBrowserCommandLine` 也跟着不能用了——它正是拿这个
  // flag 当开关的，不带就直接回
  // `Command line not returned because --enable-automation not set.`（实测
  // 2026-07-30，Chrome 150.0.7871.187）。所以「问浏览器你的 --user-data-dir 是哪个」
  // 这条原生路是封着的，别再试：换来的 webdriver=true 比它值钱得多。
  // 认浏览器身份改用 DevToolsActivePort 里那个 GUID，见 verifyEndpoint。
  // 也刻意不加 --disable-extensions 之类：这个 profile 里本来就没有扩展。
  //
  // 压舱标签页：Chrome 关掉最后一个窗口就整个退出，留一张空白页兜着，
  // 免得工具把会话自己开的页关完时把浏览器一起带走。
  args.push("about:blank");
  return args;
}

const ACTIVE_PORT_FILE = () => path.join(PROFILE_DIR, "DevToolsActivePort");

/*
 * 读 DevToolsActivePort：第一行是端口，第二行是 browser 端点的路径。
 *
 * 第二行长这样：`/devtools/browser/0b6916d7-bd5a-4f78-94b1-e14fb8e377a6`。
 * 那个 GUID 是**每次启动新生成的、一个浏览器实例一个**，它是本文件里最值钱的一样
 * 东西——见 verifyEndpoint。
 */
function readEndpoint() {
  try {
    const [port, wsPath] = fs.readFileSync(ACTIVE_PORT_FILE(), "utf8").split("\n");
    if (!port || !wsPath) return null;
    return {
      port: Number(port.trim()),
      wsPath: wsPath.trim(),
      wsUrl: `ws://127.0.0.1:${port.trim()}${wsPath.trim()}`,
    };
  } catch {
    return null;
  }
}

/*
 * 让端口本人确认：你就是**这个 profile** 的端口文件记的那个浏览器。
 * 核对用 Chrome 自己给的东西——`/json/version` 回的 `webSocketDebuggerUrl` 里带着
 * 那个一实例一个的 GUID，和端口文件第二行逐字相同才认。对不上就抛。
 * 只探活是不够的：端口号会被复用，旧端口文件 + 别人的浏览器一样 200 照回。
 */
/**
 * 为什么不能只看「端口是否在听」（0.26.2 之前就是只看这个）：端口号会被复用。
 * 这个 profile 的端口文件是上次崩溃留下的旧货，而那个端口号此刻已经被另一个 Chrome
 * 占着（最可能就是另一个 profile 的那个实例）——只探活的话它 200 照回，于是我们把
 * 别人的浏览器当自己的驱动起来。**不报错、悄悄操作错对象**，这个项目最不能出的那类。
 *
 * 核对用 Chrome 自己给的东西，不另造一套记账：`/json/version` 回的
 * `webSocketDebuggerUrl` 里带着那个 GUID，只有同一个浏览器实例才和端口文件第二行
 * 对得上（实测 2026-07-30，Chrome 150.0.7871.187：两者逐字相同）。
 */
async function verifyEndpoint(ep) {
  const r = await fetch(`http://127.0.0.1:${ep.port}/json/version`, { signal: AbortSignal.timeout(2000) });
  if (!r.ok) throw new Error(`调试端口 ${ep.port} 回了 HTTP ${r.status}`);
  const info = await r.json();
  const got = (() => {
    try {
      return new URL(info.webSocketDebuggerUrl).pathname;
    } catch {
      return null;
    }
  })();
  if (got !== ep.wsPath)
    throw new Error(
      `调试端口 ${ep.port} 上是**另一个**浏览器：它自报 ${got}，而本 profile 的端口文件记的是 ` +
        `${ep.wsPath}。端口号被复用了、端口文件是旧的——不是我们要找的那个浏览器。`
    );
  return { ...ep, version: info.Browser };
}

async function waitForEndpoint(timeoutMs = PORT_ENDPOINT_MS) {
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < timeoutMs) {
    const ep = readEndpoint();
    if (ep) {
      try {
        return await verifyEndpoint(ep);
      } catch (e) {
        last = e;
      }
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(
    `${timeoutMs}ms 内没等到浏览器的调试端点（${ACTIVE_PORT_FILE()}）。` +
      `看浏览器日志 ${BROWSER_LOG}${last ? `；最后一次探测报的是 ${last.message}` : ""}`
  );
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/**
 * 找**本 profile** 的浏览器记录，返回 [记录所在的文件, 记录]。
 *
 * 新位置优先。老位置（0.26.2 之前所有 profile 共用的那份）只在它记的 profileDir
 * 正是本 profile 时才认——不核对的话就是原来那个 bug 本身。
 */
function locatePid() {
  const rec = readJson(PID_FILE);
  if (rec?.pid) return [PID_FILE, rec];
  const legacyProf = readJson(LEGACY_PROFILE_PID_FILE);
  if (legacyProf?.pid) return [LEGACY_PROFILE_PID_FILE, legacyProf];
  const legacy = readJson(LEGACY_PID_FILE);
  if (legacy?.pid && legacy.profileDir === PROFILE_DIR) return [LEGACY_PID_FILE, legacy];
  return [PID_FILE, null];
}

function readPid() {
  return locatePid()[1];
}

function writePid(rec) {
  fs.mkdirSync(path.dirname(PID_FILE), { recursive: true });
  // 临时文件 + rename：这份账现在有并发写者（接管的新主、并排跑的 cli-browser.mjs），
  // 半截 JSON 会让所有读者一起把「有账」读成「没账」——而没账正是 sweepOrphans 杀人的判据
  const tmp = `${PID_FILE}.tmp-${process.pid}-${Date.now().toString(36)}`;
  fs.writeFileSync(tmp, JSON.stringify(rec, null, 2) + "\n");
  try {
    fs.renameSync(tmp, PID_FILE);
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {}
    throw e;
  }
  dropLegacyIfOurs();
}

/*
 * 在账上记一笔「这个浏览器是特意留下等认领的」。
 *
 * 谁来调：所有**故意不收浏览器就走人**的路——bridge.close 的 KEEP / peersLeft>0
 * 两种，以及 cli-browser.mjs 烘热完退出时。少了这一笔，留下的浏览器在 sweepOrphans
 * 眼里就是「主人死了又没人要」的孤儿，下一个进程启动时就把它收了——KEEP 省下的
 * 冷启动、接管要保住的标签页，全在那一下没的。
 *
 * 必须同步：主调用方在 process.on("exit") 里，事件循环已经不转了。
 */
export function markAdoptable() {
  const rec = aliveBrowser();
  if (!rec) return false;
  writePid({ ...rec, adoptable: true });
  return true;
}

/** 老位置是所有 profile 共用的：只有里面记的就是本 profile 时才准删，不然会抹掉别人的记录 */
function dropLegacyIfOurs() {
  if (readJson(LEGACY_PID_FILE)?.profileDir !== PROFILE_DIR) return;
  try {
    fs.unlinkSync(LEGACY_PID_FILE);
  } catch {}
}

/** 清掉本 profile 的记录 */
function clearPid() {
  try {
    fs.unlinkSync(PID_FILE);
  } catch {}
  try {
    fs.unlinkSync(LEGACY_PROFILE_PID_FILE);
  } catch {}
  dropLegacyIfOurs();
}

/**
 * 这个 pid 此刻是不是一个正跑着**本 profile** 的浏览器。
 *
 * 两道都必要：pid 会被系统复用（`kill(pid,0)` 只说明「有个进程」，不说明是哪个），
 * 而认 `--user-data-dir=<本 profile>` 才说明是「跑我们这个 profile 的」。
 * 这是所有「要不要把信号发给它」的最后一道闸——别的 profile 的浏览器命令行里写的是
 * 别的目录，过不了这一道，所以一份写错/别人的记录也带不动我们去杀它。
 *
 * Windows 上没有 /bin/ps：调用方手里有快照就用快照（同拍拉的，够新），没有就按 pid
 * 单点查一次 CIM（~300ms）。两个来源都拿不到命令行时**宁可不认**（返回 false）——
 * 这道闸管的是「能不能发信号」，答不了就发，等于把「pid 复用后杀错人」这道闸拆了；
 * 冷启动那条路不受影响（那边有自己的核对，见 coldStart）。
 */
function pidRunsThisProfile(pid, procs = null) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  const mine = (cmd) => {
    const dir = profileDirFrom(cmd);
    return !!dir && dirEq(dir, PROFILE_DIR);
  };
  // 调用方手里有现成的 ps 快照就用它：ensureBrowser 开头本来就为扫孤儿拉过一次全表，
  // 而这个函数在认领那一圈里要被问两三次，每次都 spawn 一个 `ps -p` 是白付的。
  // 快照是同一拍拉的，够新；**不能**给 coldStart 用（那时孩子是快照之后才 spawn 的，
  // 表里根本没有它），所以只在调用方明确传进来时才走这条。
  if (procs) {
    const hit = procs.find((x) => x.pid === Number(pid));
    return !!hit && mine(hit.cmd);
  }
  if (process.platform === "win32") {
    const cmd = winProcCmd(pid);
    return cmd != null && mine(cmd);
  }
  try {
    const cmd = execFileSync("/bin/ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" });
    return mine(cmd);
  } catch {
    return false;
  }
}

/**
 * Windows 上按 pid 单点查命令行。
 *
 * 只包一层 ConvertTo-Json 再解析：PS 5.1 的 ConvertTo-Json 会把非 ASCII 转成 \uXXXX，
 * stdout 走 OEM 代码页也不丢字（proc-win.mjs 同款做法）；直接打原串的话中文路径
 * 在 GBK 管道里会碎。查不到（进程已退）回 null，查询本身失败（PowerShell 被策略
 * 挡下之类）抛出去——调用方拿不到答案和「答案是查无此人」必须分开。
 */
function winProcCmd(pid) {
  const ps = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script =
    `$ErrorActionPreference='SilentlyContinue';` +
    `$c=(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}").CommandLine;` +
    `ConvertTo-Json -Compress -InputObject @($c)`;
  const out = execFileSync(ps, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
    encoding: "utf8",
    timeout: 8000,
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"],
  });
  const rows = JSON.parse(String(out || "[]").trim() || "[]");
  const cmd = Array.isArray(rows) ? rows[0] : rows;
  return typeof cmd === "string" && cmd ? cmd : null;
}

/*
 * **我们给这个 profile 起的**那个浏览器还活着吗；活着就返回它的记录（pid 已核对过）。
 *
 * 用在收浏览器和报状态上，认领不走这条（认领只问 profile 目录，见 adoptRunning）。
 * 「是我们起的」这半个问题只有我们自己的记录答得出来——Chrome 不记谁把它拉起来的，
 * 所以这里仍要读记录；但**记录说的 pid 不算数**，得过下面那两道核对。
 */
export function aliveBrowser() {
  const rec = readPid();
  if (!rec?.pid) return null;
  // 记录里的 profile 必须就是本进程这个，对不上一律不认。
  //
  // 少了这道，一份别的 profile 写下的记录会被**半途认下**：pid 认了对方的，端口文件
  // 却按自己的 profile 读——见 PID_FILE 那段注释里的两种后果。记录按 profile 分开放
  // 之后这里正常已经取不到别人的记录了，这道是兜住剩下那几种：老位置那份共用记录、
  // profile 目录被搬走/复制过、以及哪天又有人往 RUNTIME_DIR 里塞共用状态。
  //
  //（profileDir 从这个功能落地的第一版起就写在记录里，所以「对不上」只可能是别人的
  // 记录，不会是老版本没记。）
  if (rec.profileDir !== PROFILE_DIR) return null;

  // 要发信号给谁，**优先听 Chrome 自己那把锁**（按 profile 放，问不到别人头上），
  // 我们那份记录只负责回答「这个浏览器是不是我们起的」这半个问题。
  // 实测（2026-07-30，Chrome 150.0.7871.187）锁里记的 pid 就是我们 spawn 出来的那个，
  // 两边正常是同一个数；万一哪天对不上，谁都得先过 pidRunsThisProfile 才算，
  // 不凭任何单独一边就往外发信号。
  const owner = profileOwnerPid();
  const pid = owner && pidRunsThisProfile(owner) ? owner : pidRunsThisProfile(rec.pid) ? rec.pid : null;
  if (!pid) return null;
  return { ...rec, pid };
}

/*
 * 谁正占着这个 profile（返回它的 pid，没人占返回 null）。
 * **macOS/Linux 上 Chrome 自己按 profile 记的，不是我们记的**：读
 * `<profile>/SingletonLock` 这个指向「主机名-pid」的符号链接。Chrome 一个
 * `--user-data-dir` 只准一个实例，第二个起来会输掉 ProcessSingleton 当场自杀。
 * 这里只探活，**不核对是不是我们起的**——它要回答的是「被谁占着」，答案得包括
 * 用户自己开的那种。拿它当发信号的目标时，核对由调用方补。
 *
 * Windows 上没有这个符号链接：Chrome 的 ProcessSingleton 在那边是一个命名 mutex +
 * 隐藏窗口，pid 从外面查不出来（process_singleton_win.cc）。改从进程表认：谁的
 * 命令行里带着 `--user-data-dir=<本 profile>`，谁就是占用者；优先挑没有 `--type=`
 * 的——Chrome 的子进程（renderer/gpu/crashpad）命令行里同样带着这个旗标，只有
 * 主进程没有。快照由调用方传（ensureBrowser 本来就拉了一拍）或现拉一拍。
 */
/**
 * Chrome 一个 `--user-data-dir` 只准一个实例：第二个起来会报
 * `Failed to create SingletonLock: File exists` 然后自杀
 * （`process_singleton_posix.cc`，macOS 和 Linux 共用这条实现；换
 * `--profile-directory` 也绕不过去，锁是按 user-data-dir 加的）。
 * 不先查的话表现是「等 30s 拿不到调试端点」，然后人要自己去翻浏览器日志。
 *
 * 顺带它就是「在跑的浏览器的 pid」这个问题的原生答案：实测（2026-07-30，Chrome
 * 150.0.7871.187）锁里记的 pid 正是我们 spawn 出来的那个 pid。所以认领一个已经在跑的
 * 浏览器时不需要去翻我们自己那份记录——问 profile 目录就够了，而 profile 目录里的东西
 * 天然只讲本 profile 的事，认领不到别人头上去。
 */
function profileOwnerPid(procs = null) {
  if (process.platform === "win32") {
    const snap = procs || psSnapshot();
    const hits = snap
      .filter((p) => {
        const dir = profileDirFrom(p.cmd);
        return dir && dirEq(dir, PROFILE_DIR) && pidAlive(p.pid);
      })
      // 主进程优先：子进程（--type=renderer 之类）也带这个旗标，但收场/记账都要的是主
      .sort((a, b) => Number(/(^|\s)--type=/.test(a.cmd)) - Number(/(^|\s)--type=/.test(b.cmd)));
    return hits[0]?.pid ?? null;
  }
  let target = null;
  try {
    // 它是个符号链接，指向 "主机名-pid"；existsSync 对悬空链接返回 false，所以要用 readlink
    target = fs.readlinkSync(path.join(PROFILE_DIR, "SingletonLock"));
  } catch {
    return null;
  }
  const m = /-(\d+)$/.exec(String(target));
  if (!m) return null;
  const pid = Number(m[1]);
  try {
    process.kill(pid, 0);
  } catch {
    return null; // 进程没了，是崩溃留下的陈旧锁，Chrome 自己会清
  }
  // 刻意只探活，**不在这里**加 pidRunsThisProfile 那道 `--user-data-dir` 核对：
  // 这个函数要回答的是「profile 被谁占着」，答案得包括不是我们起的那些占用者
  // （比如用户自己开的 Chrome 指到了同一个目录，命令行不一定长成我们那样）。
  // 卡严了只会把「已被占用」这条最有用的诊断咽掉，退回到干等 30s 超时。
  //
  // 拿它当发信号的目标时，核对由调用方补（aliveBrowser 里那道）——发信号前必须过
  // pidRunsThisProfile，这里返回的 pid 本身不构成「可以杀」的许可。
  return pid;
}

/*
 * 认领一个已经在**这个 profile** 上跑着的浏览器。没有就返回 null（该冷启动了）。
 *
 * 输入全部来自 `<PROFILE_DIR>`：端点读 `DevToolsActivePort`、占用者 pid 读
 * `SingletonLock`（两样都是 Chrome 自己按 profile 写的），再由 verifyEndpoint 让端口
 * 本人用 GUID 确认身份。**于是「认领到别的 profile 的浏览器」从结构上不成立**。
 */
/**
 * 输入全部来自 `<PROFILE_DIR>`：调试端点从 `DevToolsActivePort` 读、占用者 pid 从
 * `SingletonLock` 读——两样都是 Chrome 自己按 profile 写的——再由 verifyEndpoint 让
 * 端口本人用 GUID 确认身份。**于是「认领到别的 profile 的浏览器」从结构上不成立**，
 * 不靠任何一处「记得对不对」。
 *
 * 0.26.2 之前是反着来的：pid 取自一份所有 profile 共用的记录，端点却按自己的 profile
 * 读，两边说的根本不是同一个浏览器。2026-07-30 实测到的样子是
 *
 *     自启浏览器失败：pid=96781 还活着，但读不到它的调试端点
 *
 * ——报错怪到「调试端点没起来」头上，还让人去 `--stop`，方向全是反的：真正的原因是
 * 它认领了另一个 profile 的浏览器，然后拿自己 profile 的路径去找那个端口文件。
 * 见 PID_FILE 那段注释。
 */
async function adoptRunning({ headless, procs = null }) {
  const owner = profileOwnerPid(procs);
  const ep0 = readEndpoint();
  if (!owner && !ep0) return null; // 干净的 profile，正常冷启动

  let why = null;
  const ep = ep0 ? await verifyEndpoint(ep0).catch((e) => ((why = e), null)) : null;

  if (!ep) {
    // 没人占着这个 profile：端口文件是上次崩溃留下的旧货。当冷启动处理就对了
    // （spawn 之前会把它删掉），不要为一个没人认领的旧文件报错。
    if (!owner) return null;
    // 有人占着、还没有端点，而**冷启动锁正握在一个活着的进程手里**：这就是并发冷启动
    // 那个几百毫秒的窗口——赢家的 Chrome 已经落了 SingletonLock，DevToolsActivePort
    // 还没写出来。此刻下面那句诊断是假警报（它会让并发的另一个进程直接失败，实测
    // 5 个进程同时冷启动必中一个）。返回 null 让调用方回头再认领一次。
    if (spawnInProgress()) return null;
    throw new Error(
      `这个 profile 已经被另一个浏览器实例占着（pid=${owner}），但拿不到它的调试端点：${PROFILE_DIR}\n` +
        (why
          ? `端点这边报的是：${why.message}\n`
          : `没有 ${ACTIVE_PORT_FILE()}——它大概是没开 --remote-debugging-port 起来的。\n`) +
        "Chrome 一个 profile 只准一个实例同时跑（换 --profile-directory 也绕不过去），\n" +
        "所以现在既认领不了它、也不能另起一个。两条路：\n" +
        "  ① 给这个实例换一份自己的 profile：STAGEFINCH_PROFILE=<另一个目录>\n" +
        `  ② 先收掉占用者：${CLI_BROWSER} --stop（带上同一个 STAGEFINCH_PROFILE）。\n` +
        `     它要是说「没有在跑的浏览器」，说明 pid=${owner} 不是我们起的（比如你自己开的\n` +
        "     Chrome 指到了同一个目录），得你自己去收。\n" +
        "（多个 MCP 会话共用一个浏览器不需要这么做——它们靠 socket 主从共用同一个实例。）"
    );
  }

  // 端点认下了。pid 以 Chrome 自己那把锁为准；我们那份记录只补锁和端点里没有的账面
  // 信息（bin/kind/启动时间），而且只在它记的就是这个 pid 时才认——对不上的是陈旧记录。
  const rec = readPid();
  // pid 优先取 Chrome 自己那把锁；锁万一读不到，才退回我们记录里那个——退回时也得先核对
  // 它真是在跑本 profile 的浏览器，不能凭记录自己一句话就认（那正是原来那个 bug）。
  const pid = owner || (rec?.pid && pidRunsThisProfile(rec.pid, procs) ? rec.pid : null);
  const meta = rec && rec.pid === pid ? rec : null;
  const { adopted: _drop, ...persist } = {
    ...(meta || {}),
    kind: meta?.kind || "在跑的浏览器",
    // 没有我们的记录就真的不知道它是不是 headless：headless 时 UA 被我们用
    // --user-agent 抹成有头的了（见 headedUserAgent），所以也没法从 UA 反推。
    headless: meta?.headless ?? headless,
    pid,
    profileDir: PROFILE_DIR,
    // 认领即接任：命令行上的 --aic-owner 永远是最初 spawn 它的那个进程（改不了），
    // 接管后真正对它负责的是本进程。sweepOrphans 在主人已死时就是靠这两个字段
    // 分辨「已被新主认领 / 特意留下等认领」和「真没人要了」。
    managerPid: process.pid,
    adoptable: KEEP_BROWSER,
    ...ep,
  };
  // 每次认领都写：managerPid 换人了。顺带覆盖老位置那份（升级时手上正热着的浏览器）。
  writePid(persist);
  log(`复用已在跑的浏览器 pid=${pid} ${ep.version}`);
  return { ...persist, adopted: true };
}

// ------------------------------------------------------------- 冷启动竞态锁
//
// 两个进程同时对同一个干净 profile 走到冷启动：都没认领到 → 都删旧端口文件 → 都
// spawn。Chrome 的 ProcessSingleton 只让一个活下来，但对我们这边的代价是双份的：
// 后删端口文件的那个会把**赢家刚写好的** DevToolsActivePort 删掉（赢家这边就是
// 「等 30s 拿不到端点」）；输家自己的 waitForEndpoint 读到的又是赢家的端口文件、
// GUID 也对得上（那本来就是本 profile 的端口），于是把**自己那个已死孩子的 pid**
// 写进记录——下一次 --stop / 关灯就对着一个被复用的 pid 下手。
//
// 所以冷启动按 profile 串行：锁是 `<profile>/aic-cli-spawn.lock` 目录（mkdir 原子），
// 和 SingletonLock、DevToolsActivePort 同一口径。没抢到的不干等锁，而是回头轮询
// 认领——赢家把浏览器起起来后，等的人走 adoptRunning 那条路收工，正好就是
// 「多进程共用一个实例」本来的形状。
//
// 锁只护 spawn 这一小段（正常 1~2s，上限 waitForEndpoint 的 30s），不护运行期。

const SPAWN_LOCK_DIR = () => path.join(PROFILE_DIR, "stagefinch-cli-spawn.lock");
/** 锁超过这个年纪当过期抢掉：冷启动全程上限 30s（waitForEndpoint），60s 只可能是尸体 */
const SPAWN_LOCK_STALE_MS = 60_000;
/** 等别人把浏览器起起来的总预算。可被测试调小（正常路径谁也等不到这么久）。 */
const SPAWN_WAIT_MS = Number(readEnv("SPAWN_WAIT_MS") || 45_000);

function acquireSpawnLock() {
  const dir = SPAWN_LOCK_DIR();
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, "pid"), String(process.pid));
      return true;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      // 有人持着锁。持有者死了、或锁老得不像话（mkdir 成功到写 pid 之间死掉的那种
      // 连 pid 都没留下）才抢；「还没来得及写 pid 的新锁」靠年龄这道放过去。
      let holder = null;
      try {
        holder = Number(fs.readFileSync(path.join(dir, "pid"), "utf8").trim()) || null;
      } catch {}
      const holderAlive = (() => {
        if (!holder) return false;
        try {
          process.kill(holder, 0);
          return true;
        } catch {
          return false;
        }
      })();
      let ageMs = 0;
      try {
        ageMs = Date.now() - fs.statSync(dir).mtimeMs;
      } catch {
        continue; // 锁刚被持有者自己收走了，回头再 mkdir
      }
      const stale = (holder && !holderAlive) || ageMs > SPAWN_LOCK_STALE_MS;
      if (!stale) return false;
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
      // 抢完回到 mkdir：两个都来抢时只有一个 mkdir 得手，另一个下一轮读到新锁就退下
    }
  }
  return false;
}

function releaseSpawnLock() {
  try {
    fs.rmSync(SPAWN_LOCK_DIR(), { recursive: true, force: true });
  } catch {}
}

/**
 * 是否有个**活着的**进程正持着本 profile 的冷启动锁。
 *
 * 它决定「adoptRunning 报的“被占着但拿不到端点”算不算错」：锁在手的那位正处在
 * 「SingletonLock 已落、DevToolsActivePort 还没写完」的窗口里，此刻这句诊断是
 * 假警报，该等而不是抛；反过来没有锁，占用者就不是走这份代码的进程（多半是用户
 * 自己拿同一个目录起的 Chrome），那句诊断才是真的，该立刻说。
 */
function spawnInProgress() {
  const dir = SPAWN_LOCK_DIR();
  let holder = null;
  try {
    holder = Number(fs.readFileSync(path.join(dir, "pid"), "utf8").trim()) || null;
  } catch {}
  if (holder) {
    try {
      process.kill(holder, 0);
    } catch {
      return false; // 持有者死了：这锁是尸体，不构成「正在起」
    }
  } else if (!fs.existsSync(dir)) {
    return false;
  }
  try {
    return Date.now() - fs.statSync(dir).mtimeMs <= SPAWN_LOCK_STALE_MS;
  } catch {
    return false;
  }
}

/*
 * 保证有一个浏览器在跑，返回它的记录（pid / profileDir / transport / 端点或管道流）。
 * 已经在跑就复用（热启动，同时保住登录态和已打开的页面），不重开；冷启动约 1~2s。
 * 顺序是：收孤儿 → 认领已在跑的 → 抢冷启动锁 → 起新的。
 * 管道传输下没有可认领的东西（浏览器只有父进程用得上），直接冷启动。
 */
/**
 * 复用为什么值得做：冷启动一次约 1~2s，而 CLI 模式下每次调用都是一个新进程。
 * 复用同时保住登录态和已打开的页面。
 */
export async function ensureBrowser({ headless = HEADLESS } = {}) {
  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  // 起新的之前先把没人要的收掉。孤儿最实际的危害不是占内存，是它用的是**用户那个
  // Chrome.app**：macOS 认 app bundle，用户点 Dock 上的 Chrome 只会激活这个没有窗口的
  // 进程，看起来就是「Chrome 打不开了」。见 OWNER_FLAG 的注释。
  // 自己的 profile 要避开：那上面正跑着的浏览器（KEEP 留下的、接管前主起的）
  // 正是接下来 adoptRunning 要认领的对象，杀不杀轮不到扫孤儿的说了算。
  // 异步版：同步那个会用 Atomics.wait 把事件循环冻住最长 2.5s，而这里是在 MCP server
  // 已经 listen 之后跑的（见 sweepOrphansAsync 的注释）。ps 快照顺手传下去，
  // 下面 adoptRunning/pidRunsThisProfile 复用同一份，一次冷启动少 spawn 几次 ps。
  const procs0 = psSnapshot();
  await sweepOrphansAsync({ excludeProfile: PROFILE_DIR, procs: procs0 });
  // 管道模式下**没有可认领的东西**：那条路的浏览器只有它的父进程说得上话，
  // 端口和 DevToolsActivePort 都不存在。所以直接冷启动，别去走认领那一圈——
  // 走了也只会读到一个别人留下的、我们连不上的端口文件。
  if (USE_PIPE) {
    if (!acquireSpawnLock()) {
      // 同一个 profile 上另一个进程正在起浏览器。管道模式下我们也用不了它的成果，
      // 而两个实例抢同一个 user-data-dir 会撞 ProcessSingleton——如实说清楚
      throw new Error(
        `这个 profile 上另一个进程正在起浏览器，而管道模式下它的浏览器只有它自己用得了。\n` +
          `同一个 profile 不能同时跑两个实例（Chrome 的 ProcessSingleton 不允许）。两条路：\n` +
          `  ① 给这个实例换一个 profile：STAGEFINCH_PROFILE=…\n` +
          `  ② 确实要多个进程共用一个浏览器：STAGEFINCH_KEEP=1（改走可被收养的端口模式，\n` +
          `     代价是那个端口没有访问控制，见 docs/CLI.md）`
      );
    }
    try {
      // 起之前先问一句「这个 profile 是不是已经被别的浏览器占着」。
      //
      // 不问的话表现是：spawn 出来的孩子输掉 Chrome 的 ProcessSingleton、当场退出，
      // 我们只看得到「浏览器在握手前就退出了，看 <日志>」——把人引去查浏览器日志，
      // 而真正的原因是**上一个实例还活着**（--stop 没收干净、或者同 profile 上还有
      // 一个 MCP server 攥着它的管道）。管道模式又天然认领不了别人的浏览器
      //（它的 CDP 只有父进程用得上），所以这里只能如实说清楚、给出路。
      const holder = profileOwnerPid(procs0);
      if (holder && pidRunsThisProfile(holder, procs0))
        throw new Error(
          `这个 profile 已经被另一个浏览器实例占着（pid=${holder}）：${PROFILE_DIR}\n` +
            `而当前是管道传输，它的 CDP 只有起它的那个进程用得上——认领不了，也不能另起一个\n` +
            `（Chrome 一个 user-data-dir 只准一个实例，换 --profile-directory 也绕不过去）。三条路：\n` +
            `  ① 先收掉占用者：${CLI_BROWSER} --stop（带上同一个 STAGEFINCH_PROFILE）\n` +
            `  ② 给这个实例换一份自己的 profile：STAGEFINCH_PROFILE=<另一个目录>\n` +
            `  ③ 确实要多个进程共用一个浏览器：STAGEFINCH_KEEP=1（改走可被收养的端口模式，\n` +
            `     代价是那个端口没有访问控制，见 docs/CLI.md）`
        );
      return await coldStart({ headless });
    } finally {
      releaseSpawnLock();
    }
  }
  const t0 = Date.now();
  for (;;) {
    // 第一轮用开头那份 ps 快照（同一拍拉的，够新）；之后每轮都是新一次尝试，
    // 快照已经过时，回到各自现拉
    const existing = await adoptRunning({ headless, procs: Date.now() - t0 < 500 ? procs0 : null });
    if (existing) return existing;

    if (acquireSpawnLock()) {
      try {
        // 拿锁前后之间赢家可能已经把浏览器起完了：锁内再认领一次，认到就不再 spawn
        const again = await adoptRunning({ headless });
        if (again) return again;
        return await coldStart({ headless });
      } finally {
        releaseSpawnLock();
      }
    }

    // 没抢到锁：另一个进程正在给这个 profile 起浏览器，回头轮询认领它的成果
    if (Date.now() - t0 > SPAWN_WAIT_MS)
      throw new Error(
        `等了 ${Math.round((Date.now() - t0) / 1000)}s，另一个进程还在给这个 profile 起浏览器没起完` +
          `（锁：${SPAWN_LOCK_DIR()}）。它多半卡住了。两条路：\n` +
          `  ① 看它的日志：${BROWSER_LOG}\n` +
          `  ② 确认那个进程已经不在了的话，删掉锁目录再来一次。`
      );
    await new Promise((r) => setTimeout(r, 200));
  }
}

/*
 * 冷启动前把 profile 里的 variations（field trial）种子清掉，返回删掉的文件名。
 * 只动 profile 根目录下 Variations / VariationsSeedV2 / VariationsSafeSeedV2 三个文件，
 * Default/（cookie、登录态、存储）一概不碰。种子只在启动时应用一次，所以每次冷启动
 * 前删掉即可；删掉后浏览器就是「全新安装还没拉到种子」的形态，站点可见的指纹不变。
 */
/**
 * 为什么：CLI 专用 profile 用了两周后，同一动作序列（new_tab + read_page ×4）从
 * 干净 profile 的 ~70ms/次涨到 ~300–1300ms/次，CDP 往返数不变——是浏览器自身每条
 * 命令变慢。2026-08-18 对拍消融（每个变体都从同一份脏 profile 副本出发、跑 2–3 遍）：
 *
 *   删 Sessions/SNSS、把 exit_type 改回 Normal、清磁盘缓存、删 ChromeFeatureState、
 *   清组件与模型缓存（optimization_guide/component_crx/Safe Browsing）→ 全都还是慢；
 *   只删这三个种子文件 → 3/3 稳定回到 ~70–90ms，与全新 profile 无差别。
 *
 * 也就是说拖慢的不是 SIGKILL 留下的脏东西，而是 Chrome 正常拉回来的 variations
 * 种子里有 study 让 headless 下每条 CDP 命令都变慢（Local State 里
 * variations_crash_streak=0，不是崩溃安全模式）。全新 profile 快只是因为它还没来得及
 * 拉到种子——所以这不是「被测试污染」的个例，任何用了半小时以上的 CLI profile 都会中。
 *
 * 为什么删文件而不是加启动开关：Chrome 没有「别应用已存种子」的公开开关
 * （--disable-field-trial-config 只管测试配置，不管服务端种子）。种子只在启动时
 * 应用一次，所以每次冷启动前删掉即可；会话运行中重新拉回来的那份要到下次启动才
 * 生效，而下次启动又会先走这里。删掉种子后浏览器就是「全新安装还没拉到种子」的
 * 形态，站点可见的指纹不变。
 *
 * 只动 profile 根目录下这三个文件，Default/（cookie、登录态、存储）一概不碰。
 */
export function scrubVariationsSeed(profileDir) {
  const removed = [];
  for (const f of ["Variations", "VariationsSeedV2", "VariationsSafeSeedV2"]) {
    try {
      fs.unlinkSync(path.join(profileDir, f));
      removed.push(f);
    } catch {}
  }
  if (removed.length) log(`清掉 variations 种子（field trial 会拖慢 CDP，见 scrubVariationsSeed 注释）: ${removed.join(", ")}`);
  return removed;
}

/*
 * 管道模式的「起来了没」。
 *
 * 端口模式靠 `<profile>/DevToolsActivePort` 出现来判断；管道模式没有那个文件，
 * 所以判据换成**它答不答得上话**——在 fd3 上问一句 `Browser.getVersion`。
 * 这比等文件更实在：文件只说明端口开了，回答说明 CDP 真的能用了。
 *
 * 返回的形状和 `waitForEndpoint()` 对齐（`version` 那几样），另外把两条流交出去，
 * 好让上层直接拿去建 CdpClient——管道**不能重连**，握手用的就得是同一对 fd。
 */
async function pipeEndpoint(child, { timeoutMs = PIPE_ENDPOINT_MS } = {}) {
  const wr = child.stdio[3];
  const rd = child.stdio[4];
  if (!wr?.writable || !rd?.readable)
    throw new Error("--remote-debugging-pipe 起来了但拿不到 fd3/fd4——spawn 的 stdio 配置不对（代码问题，不是环境问题）");

  const version = await new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      let i;
      while ((i = buf.indexOf(0)) >= 0) {
        const raw = buf.subarray(0, i).toString("utf8");
        buf = buf.subarray(i + 1);
        if (!raw) continue;
        try {
          const m = JSON.parse(raw);
          if (m.id === 1) {
            cleanup();
            return m.error ? reject(new Error(`Browser.getVersion 报错：${m.error.message}`)) : resolve(m.result || {});
          }
        } catch {}
      }
    };
    const onExit = () => {
      cleanup();
      reject(new Error(`浏览器在握手前就退出了，看 ${BROWSER_LOG}`));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`等了 ${timeoutMs}ms，管道上的 Browser.getVersion 没有回音。看 ${BROWSER_LOG}`));
    }, timeoutMs);
    function cleanup() {
      clearTimeout(timer);
      rd.off("data", onData);
      child.off("exit", onExit);
    }
    rd.on("data", onData);
    child.on("exit", onExit);
    wr.write(JSON.stringify({ id: 1, method: "Browser.getVersion", params: {} }) + "\0");
  });

  return {
    // 端口模式那几样在这儿没有对应物，如实给 null——别编一个假的 wsUrl 出来，
    // 那会让「这个浏览器能不能被收养」在别处被判断错
    port: null,
    wsUrl: null,
    browserGuid: null,
    version: version.product || "",
    transport: "pipe",
    pipe: { read: rd, write: wr },
  };
}

async function coldStart({ headless }) {
  const { bin, kind, stable } = findBrowser();
  // 上一次崩溃留下的旧端口文件会让 waitForEndpoint 读到假信息
  try {
    fs.unlinkSync(ACTIVE_PORT_FILE());
  } catch {}
  scrubVariationsSeed(PROFILE_DIR);

  // ~/.agent-in-chrome 可能还不存在（全新机器、或者 HOME 被指到了别处：测试就是这么跑的）。
  // 少了这行，冷启动第一件事就是 openSync 抛 ENOENT——浏览器压根没起来，
  // 报错却是一句「打不开日志文件」，跟真正要做的事完全不搭。
  fs.mkdirSync(path.dirname(BROWSER_LOG), { recursive: true });
  rotateIfBig(BROWSER_LOG);
  const out = fs.openSync(BROWSER_LOG, "a");
  // detached：自成进程组。① MCP 客户端把 server 整组杀掉时浏览器不跟着死（热启动靠这个）
  // ② 我们要收它时可以 kill 整组，把渲染进程一起带走。
  //
  // 管道模式**故意不 detached**：那条路的浏览器本来就绑在本进程上（关掉 fd 就退出），
  // 假装它能独立存活只会让「谁该收它」变得含糊。fd 3 我们写、fd 4 我们读。
  //
  // windowsHide：Windows 上控制台程序的子进程会带出一个黑窗；chrome.exe 虽是 GUI
  // 程序本用不上，但 headless=new 的工具进程（crashpad_handler 之类）会用到，
  // 加上无害（POSIX 忽略这个参数）。
  const child = USE_PIPE
    ? spawn(bin, browserArgs({ headless, bin }), { stdio: ["ignore", out, out, "pipe", "pipe"], windowsHide: true })
    : spawn(bin, browserArgs({ headless, bin }), { stdio: ["ignore", out, out], detached: true, windowsHide: true });
  if (!USE_PIPE) child.unref();
  // spawn 之后这个 fd 在**本进程**里就没用了：孩子已经拿到自己那一份拷贝，
  // 日志照写不误。不关的话每次冷启动漏一个 fd——单个 MCP 进程漏不了几个，
  // 但反复起浏览器的测试/长跑进程会一路攒到 EMFILE。
  try {
    fs.closeSync(out);
  } catch {}

  // 管道模式没有 DevToolsActivePort 可读，「就绪」的判据换成**它答不答得上话**：
  // 直接在管道上问一句 Browser.getVersion，答上来就是起来了。
  const ep = USE_PIPE ? await pipeEndpoint(child) : await waitForEndpoint();
  // 端点到手 ≠ 是我们孩子的：锁只管得住走这份代码的进程，管不住旧版实例或用户自己
  // 拿同一个目录起的 Chrome。孩子输掉 ProcessSingleton 时端口文件是赢家写的、GUID
  // 自然也对得上——这时把 child.pid（已死）写进记录，就是「--stop 对着被复用的 pid
  // 下手」那个事故。孩子不在了就转认领：赢家正跑着本 profile，认领它才是真相。
  //
  // 「孩子还在不在」Windows 上不问进程表，问句柄自己：孩子是本进程刚 spawn 的，
  // exitCode/signalCode 是权威证据，pid 复用的疑虑根本不存在；进程表那边一来要付一次
  // PowerShell（~300ms），二来 PowerShell 被策略挡下时 pidRunsThisProfile 只能答 false，
  // 会把「孩子活得好好的」误判成「输掉了 ProcessSingleton」，转认领、再抛一个方向全错的错。
  const childRuns =
    process.platform === "win32" ? child.exitCode === null && child.signalCode === null : pidRunsThisProfile(child.pid);
  if (!childRuns) {
    log(`冷启动的孩子 pid=${child.pid} 已不在（输掉了 ProcessSingleton），转认领真正的占用者`);
    const winner = await adoptRunning({ headless });
    if (winner) return winner;
    throw new Error(
      `起的浏览器 pid=${child.pid} 没活下来，而这个 profile 的调试端点却在——` +
        `多半是另一个进程抢先占了 ${PROFILE_DIR} 又立刻退了。重试一次，还不行看 ${BROWSER_LOG}。`
    );
  }
  const rec = {
    pid: child.pid,
    bin,
    kind,
    stable,
    profileDir: PROFILE_DIR,
    headless,
    startedAt: new Date().toISOString(),
    // 见 adoptRunning 里同名字段的注释。KEEP=1 时从起浏览器那一刻就把「要留」记在账上：
    // 用户明说了要留的浏览器，本进程哪怕被 SIGKILL 没走到收尾，也不该被别人当孤儿收走
    managerPid: process.pid,
    adoptable: KEEP_BROWSER,
    ...ep,
  };
  writePid(rec);
  log(`起浏览器 ${kind} pid=${child.pid} headless=${headless} ${ep.version} port=${ep.port}`);
  if (!stable)
    log(
      `注意：用的是 ${kind}，不是正式版 Chrome —— 指纹和真实用户有可见差距` +
        "（版本、userAgentData.brands）。要紧的话装个 Chrome 或用 STAGEFINCH_BIN 指过去。"
    );
  return { ...rec, adopted: false };
}

// 谁负责收浏览器：只有 socket 的**主**会起 CDP 桥接，所以「还有没有人在用」
// 等于「还有没有从会话连着」，由 server.mjs 传 peersLeft 进来判断，
// 这里不再另做一套引用计数——两套机制管同一件事只会互相打脸。

/**
 * 收掉我们给**这个 profile** 起的浏览器。返回是否真的收了一个。
 *
 * 只认本 profile 的记录（aliveBrowser 里 profileDir 那道核对，外加
 * pidRunsThisProfile 认 `--user-data-dir`）：别的会话给别的 profile 起的浏览器，
 * 这里绝不能碰——那正是 PID_FILE 注释里「哑的」那种事故。
 *
 * 为什么不用 CDP 原生的 `Browser.close`（它确实更好，但这里用不了）：
 * 它是异步的（要走 WebSocket），而这个函数的主调用方是 server.mjs 里
 * `process.on("exit", cleanup)` 那条路——exit 处理器里事件循环已经不转了，
 * 异步收尾一律跑不完，只会变成「以为收了、其实没收」。所以这里必须是同步的 kill。
 * （`Browser.close` 本身实测是好的：2026-07-30 Chrome 150 上 1ms 返回、约 100ms
 * 进程退干净，还会把 SingletonLock 正常释放掉——哪天收浏览器的时机挪到了退出之前，
 * 再换过来。）
 *
 * ---------------------------------------------------------------------------
 * **别人正管着的浏览器，一律不收**（`force` 才越过这道，2026-09-05）
 *
 * 病灶是真机查出来的：同一个 profile 上，`npm test` 和 `npm run e2e:browser` 一起跑时，
 * e2e 那轮偶发红——症状五花八门（「本会话还没有目标标签页」「之前的标签页 X 已经关掉了」
 * 「浏览器的 CDP 连接断开了」），根子是同一件事：**另一个进程把 e2e 正用着的那个
 * Chrome 杀了**。取证在 `~/.agent-in-chrome/agent-in-chrome-cli.log` 里三次红各一条，
 * 每次都是「桩浏览器的桥接日志（pid=1/2/4）」后面紧跟着 4~10ms 的
 * `收掉浏览器 pid=<e2e 那个真 pid>`。
 *
 * 记录里本来就有 `managerPid`（起它的时候写、被认领时改写），`orphansFrom` 也早就
 * 拿它当「别人还管着」的护身符。收浏览器这条路上却没问过它——于是任何一个跑在同一
 * profile 上的进程，只要走到收尾，就能把别人正服役的浏览器带走。
 *
 * 失败方向定在「宁可留下一个浏览器，也不动别人正用着的」：管理者已经死了、或者账上
 * 压根没记管理者（老记录）时照收不误，所以孤儿不会因此堆积。
 *
 * @param force 用户明确要求收场时用（`cli-browser --stop`、`install --uninstall`）：
 *              那时「别人还在用」不是拦阻的理由，而是要如实收掉的东西。
 */
/*
 * 「这个浏览器归别人管着，我不该收」——是的话返回那个管理者的 pid，否则 null。
 *
 * 单独抽成纯函数是为了能被注入着测：真进程的生死不由测试说了算，拿真浏览器去测
 * 「该不该收」只会测出一个偶发的测试（同 waitGone 抽出来的理由）。
 */
export function stopBlockedByManager(rec, { force = false, self = process.pid, isAlive = pidAlive } = {}) {
  if (force) return null;
  const mgr = Number(rec?.managerPid);
  if (!Number.isInteger(mgr) || mgr <= 0) return null; // 老记录没记管理者：照收
  if (mgr === self) return null; // 自己管的，当然收得
  return isAlive(mgr) ? mgr : null; // 管理者已经死了：真没人要了，照收
}

/*
 * 收掉我们给**这个 profile** 起的浏览器（同步、发信号），返回是否真的收了一个。
 * 只认本 profile 的记录，别的会话给别的 profile 起的浏览器绝不碰；
 * **别人正管着的也不收**（记录里的 managerPid 还活着），`force` 才越过这道。
 * 端口传输整组打（渲染进程一起走），管道传输只打主进程——那条路的浏览器不是组长。
 */
export function stopBrowser({ force = false } = {}) {
  const rec = aliveBrowser();
  if (!rec) {
    clearPid();
    return false;
  }
  const mgr = stopBlockedByManager(rec, { force });
  if (mgr !== null) {
    log(`不收浏览器 pid=${rec.pid}：它归 pid=${mgr} 管，那个进程还活着`);
    return false;
  }
  // 端口模式的浏览器是 detached 起的，pid 就是组长，`-pid` 正好是「它和它的渲染进程」。
  // **管道模式不能这么打**：那条路故意不 detached（见 coldStart），浏览器落在起它的那个
  // 进程的组里，`-pid` 要么 ESRCH，要么——更坏——正好命中一个**pgid 恰好等于这个 pid 的
  // 无关进程组**，把别人整组打了。按记录里的 transport 分开走，别赌信号发丢。
  // Windows 没有进程组（见 canGroupKill），一律只打主进程；另外那边没有「先礼后兵」
  // 的信号阶梯——Node 在 Windows 上对任何信号名的 kill 都是 TerminateProcess 一刀，
  // 所以信号收 = 硬收，优雅退出只有 CDP Browser.close 那一条路（stopBrowserGracefully）。
  const groupKill = process.platform !== "win32" && rec.transport !== "pipe";
  try {
    if (groupKill) process.kill(-rec.pid, "SIGTERM"); // 整组，渲染进程一起走
    else process.kill(rec.pid, "SIGTERM");
  } catch {
    try {
      process.kill(rec.pid, "SIGTERM");
    } catch {}
  }
  clearPid();
  log(`收掉浏览器 pid=${rec.pid}`);
  return true;
}

/*
 * 优雅地收掉本 profile 的浏览器：先请它自己退（CDP `Browser.close`），
 * 不成再退回上面那个同步的信号版。走这条路刚落地的持久 cookie 才刷得下去。
 *
 * 判据是**进程真的没了**，不是命令发出去了：`Browser.close` 的回执不保证回得来
 *（浏览器开始退出时连接先断），所以 stopped 一律由「pid 真的消失了」断。
 * 连接前必须 verifyEndpoint，否则可能悄悄关掉别人的浏览器。
 *
 * @returns {{stopped:boolean, how:"graceful"|"signal"|"none", pid:number|null,
 *            fallbackReason:string|null, expected?:boolean}}
 *          expected=true 表示「这次本来就走不成优雅退出」（管道传输没有端点），不是出了错。
 */
/**
 * ---------------------------------------------------------------------------
 * 为什么非要多这一条路：`stopBrowser()` 会把刚落地的持久 cookie 弄丢
 *
 * 2026-08-19 在同一个隔离 profile 上对拍（种两条 example.com 的 cookie：一条不带
 * expires 的会话 cookie、一条 30 天后到期的持久 cookie），重开同一 profile 后：
 *
 *   `stopBrowser()`（整组 SIGTERM，发完就返回）  → 一条都不剩
 *   CDP `Browser.close`（优雅退出）              → 持久那条还在
 *
 * 根因是那个函数的形状：`process.kill(-pid, SIGTERM)` 把**整个进程组**一起打断，
 * 负责 cookie 库的 storage/network 服务和主进程同时挨刀，Chrome 走不完
 * 「把 cookie 刷进 `<profile>/Default/Cookies`」那段退出路径；而且它发完信号
 * 立刻返回，调用方常常紧接着就 `process.exit`，连刷盘的时间都不给。
 * （不是没建库：种完之后那个 SQLite 文件确实存在，只是内容没落下去。）
 *
 * 对「借登录态」这个功能这是要害——用户借完一次 `--stop` 就把借来的东西还回去了。
 *
 * ---------------------------------------------------------------------------
 * 为什么不把 `stopBrowser()` 本身改成 async
 *
 * 它的兜底调用方在 `process.on("exit")` 里（server.mjs 的 cleanup、e2e 的退出兜底），
 * 那里事件循环已经不转了，**任何 await 之后的东西都不会执行**——改成 async 等于把
 * 那条兜底路径变成「以为收了、其实没收」。所以同步那个原样留着，这里是**另加**一条，
 * 给「收的时机在退出之前」的调用方用（cli-browser.mjs --stop、borrow-login.mjs）。
 *
 * ---------------------------------------------------------------------------
 * 判据：进程真的没了，不是命令发出去了
 *
 * `Browser.close` 的回执**不保证回得来**——浏览器开始退出时连接先断。所以拿不到
 * 回执不算失败，也不算成功：`stopped` 一律由「pid 真的消失了」这一条断，
 * 和 sweepOrphans 里那条「验完再报」是同一条规矩。
 *
 * 连之前必须 `verifyEndpoint`：端口号会被复用，本 profile 的端口文件可能是上次崩溃
 * 留下的旧货，而那个端口此刻可能被**另一个**浏览器占着。不核对就发 `Browser.close`，
 * 等于悄悄关掉别人的浏览器。
 *
 * @returns {{stopped:boolean, how:"graceful"|"signal"|"none", pid:number|null, fallbackReason:string|null,
 *            expected?:boolean}} expected=true 表示「这次本来就走不成优雅退出」（管道传输没有端点），
 *            不是出了错——调用方据此决定要不要把它说成失败
 */
export async function stopBrowserGracefully({ timeoutMs = 10_000, force = true } = {}) {
  const rec = aliveBrowser();
  if (!rec) {
    clearPid();
    return { stopped: false, how: "none", pid: null, fallbackReason: null, expected: false };
  }
  const pid = rec.pid;
  let fallbackReason = null;

  // 这次「没走成优雅退出」是不是**本来就不可能走成**：管道模式的浏览器没有任何别的
  // 进程连得上的端点（不开 TCP 端口、不写 DevToolsActivePort），CDP Browser.close 这条
  // 路对它根本不存在。分出来是因为两者的下一步完全不同：真失败要人去查，而这个只是
  // 「这条路在这种传输上没有」——报成失败会让人以为出了事，还去疑心 cookie 刷盘。
  let expected = false;
  const ep0 = readEndpoint();
  if (rec.transport === "pipe" || !ep0?.wsUrl) {
    // 记录明说是管道，或者是 0.52.0 之前那种没记 transport 的旧记录而端口文件又不在
    //（那时候「没有端点」基本等于管道）：这两种都是「这条路本来就没有」。
    // 反过来，记录说是端口传输却读不到端点文件，那是**真的不对劲**（文件被删了、
    // profile 被搬过），照实报成失败，别用一句「本来就这样」把它盖过去。
    expected = rec.transport === "pipe" || rec.transport === undefined;
    fallbackReason = expected
      ? `这个浏览器是管道传输起的（绑在起它的进程上，不开调试端口），没有别的进程连得上的端点，` +
        `只能用信号收——不是出了错。要让 --stop 走 CDP Browser.close（刚落地的持久 cookie 才刷得下去），` +
        `用 STAGEFINCH_KEEP=1 起（改走端口模式，见 docs/CLI.md）。`
      : `记录说它是 ${rec.transport} 传输，却读不到 ${ACTIVE_PORT_FILE()}——端口文件多半被删了或 profile 被搬过。` +
        `只能退回信号收，刚落地的持久 cookie 可能没刷下去。`;
  } else {
    try {
      const ep = await verifyEndpoint(ep0);
      // 动态 import：browser-launch 被 exit 处理器同步引用着，client.mjs 只有这一条
      // 异步路径用得上，不必让它进所有调用方的静态依赖图。
      const { CdpClient } = await import("./client.mjs");
      const client = await new CdpClient(ep.wsUrl, { timeoutMs: Math.min(timeoutMs, 5_000) }).connect();
      try {
        await client.send("Browser.close").catch(() => {}); // 回执可能永远不来，见头注释
      } finally {
        try {
          client.close();
        } catch {}
      }
      if (!(await waitPidGoneAsync(pid, timeoutMs))) {
        clearPid();
        log(`优雅收掉浏览器 pid=${pid}（Browser.close）`);
        return { stopped: true, how: "graceful", pid, fallbackReason: null, expected: false };
      }
      fallbackReason = `发了 Browser.close，但 ${timeoutMs}ms 后 pid=${pid} 还活着`;
    } catch (e) {
      fallbackReason = String(e?.message || e);
    }
  }

  // 退回同步硬收。它自己会 clearPid()，但**不核实**进程真的没了，所以这里补一次读回。
  // force 默认为真：这条路的调用方都是「用户明说要收场」（cli-browser --stop、
  // borrow-login 收尾），那时「别人还管着」不是拦阻的理由（见 stopBrowser 的头注释）。
  stopBrowser({ force });
  let stillAlive = await waitPidGoneAsync(pid, SWEEP_TERM_MS + SWEEP_KILL_MS);
  if (stillAlive) {
    // SIGTERM 没打动它就升级到 SIGKILL。这一步不是洁癖：**--stop 必须真的把 profile
    // 腾出来**。Chrome 一个 user-data-dir 只准一个实例，留下的那个会一直占着
    // ProcessSingleton，而管道模式的 ensureBrowser 压根不走认领那条路（用不了别人的
    // 管道），于是此后每一次冷启动都输掉 ProcessSingleton、当场死掉——报出来是
    // 「浏览器在握手前就退出了」，人以为是浏览器坏了，其实是上一次没收干净。
    log(`pid=${pid} 没理 SIGTERM，升级到 SIGKILL`);
    try {
      if (process.platform !== "win32" && rec.transport !== "pipe") process.kill(-pid, "SIGKILL");
      else process.kill(pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    stillAlive = await waitPidGoneAsync(pid, SWEEP_KILL_MS + 1_000);
  }
  return { stopped: !stillAlive, how: "signal", pid, fallbackReason, expected };
}

/** waitGone 的异步版：那个用 Atomics.wait 把线程停住，会把 CDP 连接一起冻上 */
async function waitPidGoneAsync(pid, totalMs, stepMs = 50) {
  const deadline = Date.now() + totalMs;
  let ticks = 0;
  while (pidAlive(pid)) {
    // 僵尸也算没了（见 pidIsZombie）。每 10 拍问一次 ps 就够——它比 kill(pid,0) 贵，
    // 而正常退出这条路根本走不到这里（进程直接从 ps 里消失）。
    if (++ticks % 10 === 0 && pidIsZombie(pid)) return false;
    if (Date.now() >= deadline) return pidIsZombie(pid) ? false : true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return false;
}

/*
 * 本 profile 的浏览器现状，给 --status 和诊断用：running / pid / 端点 / 记录文件位置，
 * 外加 stale（有记录但人已经不在）和 foreignRecord（记录记的是别的 profile）两个提示位。
 */
export function browserStatus() {
  const [pidFile, rec] = locatePid();
  const alive = aliveBrowser();
  return {
    running: !!alive,
    ...(rec || {}),
    endpoint: readEndpoint(),
    pidFile,
    profileDir: PROFILE_DIR,
    stale: !!rec && !alive,
    // 记录里的 profile 和本进程对不上：这份记录不是给我们的。点名说出来，
    // 否则表现只是个 stale，排查的人不知道为什么 stale。
    ...(rec && rec.profileDir !== PROFILE_DIR ? { foreignRecord: rec.profileDir } : {}),
  };
}
