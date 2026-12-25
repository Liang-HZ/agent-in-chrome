/*
 * `stagefinch check` 的版本行 与 `stagefinch update` 子命令。
 *
 * 取版本（fetcher）和起子进程（exec）两件事都做成可注入的参数，整条路因此能零浏览器、
 * 零网络地跑测试；bin/agent-in-chrome.mjs 只负责解析 argv 和把真实实现塞进来。
 *
 * `update` 内部一律用**精确版本号**下发，不是 `@latest`：日志和报错里能直接看到「装的
 * 到底是哪一版」，且「查到的版本」和「装下去的版本」保证是同一个值，中间不会错位。
 */
/**
 * `agent-in-chrome check` 的版本行 与 `agent-in-chrome update` 子命令。
 *
 * 为什么单独一个模块而不是写在 bin 里：这两段要**能被测试**（scripts/test-update.mjs
 * 零浏览器、零网络地跑），所以取版本和起子进程两件事都做成可注入的参数。
 * bin/agent-in-chrome.mjs 只负责解析 argv 和把真实实现塞进来。
 *
 * ────────────────────────────────────────────────────────────────────────
 * 关于「npx 缓存会不会让 @latest 拉不到新版」——2026-09-09 实测，别再凭传闻改这里。
 * 机器：macOS 14 / Node v24.11.1 / 系统 npm 11.6.2；对照 npm 8.19.4、9.9.4、10.9.9。
 * 样本包：cowsay（latest = 1.6.0，另有 1.4.0 / 1.5.0）。全程用隔离的 npm_config_cache。
 *
 *  实验 A（缓存长什么样）
 *    `npx -y cowsay@latest` 之后，`<cache>/_npx/3eeb5f00c91638ab/package.json` 是
 *    `{"dependencies":{"cowsay":"^1.6.0"},"_npx":{"packages":["cowsay@latest"]}}`。
 *    → 首次解析的结果确实被**钉成 caret 范围**。传闻就是从这里来的。
 *    （目录名是 spec 字符串的 hash，npm 8/9/10/11 算出来是同一个；`_npx` 那个键只有
 *      npm 11 会写，8/9/10 只写 dependencies——要复现实验别去 grep 这个键。）
 *
 *  实验 C（钉住之后还认不认新版）
 *    把那个目录降级：deps 改成 `^1.4.0`、装上 cowsay 1.4.0，再跑 `npx -y cowsay@latest`。
 *    结果：installed 1.4.0 → **1.6.0**，deps 被改写回 `^1.6.0`。npm 8/9/10 同样结论。
 *    → caret 范围不阻止升级，它只是记录，每次都会重新解析 dist-tag。
 *
 *  实验 D（会不会干脆不出站）
 *    缓存已经是 1.6.0（完全热）时把 registry 指到一个只回 500 的本地桩：
 *    `npx -y cowsay@latest` **失败**（`npm error 500 … GET /cowsay`），桩收到 3 次
 *    `GET /cowsay`。→ 解析 `latest` 每次都真的走网络，不存在「跳过网络用缓存」。
 *
 *  实验 E（精确版本）
 *    `npx -y cowsay@1.5.0` 每次都拿到 1.5.0，且和 `@latest` 各占一个缓存目录，互不影响。
 *
 * 结论：`npx stagefinch@latest …` 在 npm 8~11 上都拉得到当下最新版，提示语里那么写
 * 是安全的。但 `update` 内部**仍然用精确版本号下发**，三个理由：
 *   ① 日志和报错里能直接看到「装的到底是哪一版」，出问题时不用再去猜当时 latest 是多少；
 *   ② 「查到的版本」和「装下去的版本」是同一个值，中间不会因为查完到装之间又发了一版而错位；
 *   ③ 对未来 npm 改行为、或用户全局配了 `prefer-offline` / 私有镜像这类情况天然免疫。
 * 代价只有一个额外的缓存目录，可以接受。
 * ────────────────────────────────────────────────────────────────────────
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BIN, PKG, cleanVersion, fetchLatest, isNewer } from "./update-notice.mjs";
import { readEnv } from "./env.mjs";
import { isZh } from "./i18n.mjs";

/* 本机数据目录（~/.stagefinch）与运行时子目录（runtime），支持通过 STAGEFINCH_DATA_DIR 覆盖 */
export const DATA_DIR_NAME = ".stagefinch";
export const RUNTIME_SUBDIR = "runtime";

export function defaultDataDir(env = process.env) {
  const override = readEnv("DATA_DIR", env);
  if (override) return override;
  const home = env.HOME || env.USERPROFILE || os.homedir();
  return path.join(home, DATA_DIR_NAME);
}

function readServerVersionFrom(file) {
  try {
    const src = fs.readFileSync(file, "utf8");
    const m = /^const VERSION = "([^"]+)";/m.exec(src);
    return m ? cleanVersion(m[1]) : null;
  } catch {
    return null;
  }
}

/* 读取本机运行时目录（~/.stagefinch/runtime/server.mjs）实际安装的版本号；
 * 未显式指定 dataDir 且尚未迁移时，顺带回看旧路径 ~/.agent-in-chrome/agent-in-chrome/server.mjs，
 * 避免老用户跑 `npx stagefinch@latest update` 时把未迁移的旧运行时误判为「已是最新」。 */
export function readInstalledRuntimeVersion({ dataDir, env = process.env } = {}) {
  const explicit = dataDir !== undefined;
  const dir = explicit ? dataDir : defaultDataDir(env);
  const current = readServerVersionFrom(path.join(dir, RUNTIME_SUBDIR, "server.mjs"));
  if (current) return current;
  if (!explicit && !readEnv("DATA_DIR", env)) {
    const home = env.HOME || env.USERPROFILE || os.homedir();
    return readServerVersionFrom(path.join(home, ".agent-in-chrome", "agent-in-chrome", "server.mjs"));
  }
  return null;
}

/* 计算当前应参与版本判断的本机版本：本地 git 检出用 pkgVersion，其余优先读已装运行时版本 */
export function resolveCurrentVersion({ pkgVersion, dataDir, env = process.env, isGitCheckout = false } = {}) {
  if (isGitCheckout) return cleanVersion(pkgVersion) || pkgVersion;
  return readInstalledRuntimeVersion({ dataDir, env }) || cleanVersion(pkgVersion) || pkgVersion;
}

// Windows 上 npm 是 npm.cmd，spawn 不走 shell 时认的是这个名字
const NPM = process.platform === "win32" ? "npm.cmd" : "npm";

/*
 * check / update 查 registry 的超时。比后台提示那条路宽得多：这两条路上**是人在终端里
 * 等结果**，等 2s 拿一句「未能联网」比等 8s 拿到答案糟得多；而后台那条路的硬约束是
 * 「绝不让工具调用等」，两者预算本来就不该一样。10s 是给公司代理 / 弱网留的余量。
 */
/**
 * check / update 查 registry 的超时。比后台提示那条路的 2s 宽得多，因为这两条路上
 * **是人在终端里等结果**，等 2s 拿一句「未能联网」比等 8s 拿到答案糟得多；
 * 而后台那条路的硬约束是「绝不让工具调用等」，两者预算本来就不该一样。
 *
 * 2026-09-09 实测（本机 → registry.npmjs.org）：冷路径 1078~1151ms、热路径 212~223ms
 * （连打 20 次 20/20 成功）。10s 是给公司代理 / 弱网留的余量，不是给正常情况用的。
 */
const CLI_TIMEOUT_MS = 10_000;

/*
 * 查一次最新版，失败重试一次；查不出来返回 null。
 * 重试守的是弱网 / 公司代理 / registry 限流这类瞬时故障——对人在等的这条路，一次重试
 * 就能把抖动吃掉；后台提示那条路不重试（多等一轮不值得，反正下次进程还会再查）。
 */
/**
 * 查一次最新版，失败重试一次。
 *
 * 为什么要重试：2026-09-09 实测中撞到过 registry 边缘节点回 406 Not Acceptable。
 * 当时判成「瞬时抖动」，同日改包名时查清了**根因**：那不是抖动，是
 * `application/vnd.npm.install-v1+json`（精简 packument）这个 accept 头在
 * `/<包名>/latest` 端点上不被接受——unscoped 包侥幸能过，scoped 包一律 406
 * （`@vscode/vsce` 20/20 406，node 与 curl 两条路同结论）。头已经在
 * update-notice.mjs 的 REGISTRY 那里摘掉了，406 这条路本身没了。
 * 重试仍然保留：它守的是弱网 / 公司代理 / registry 限流这类**真的**瞬时故障。
 * 对人在等的这条路，一次重试就能把抖动吃掉；后台提示那条路不重试
 * （多等一轮不值得，反正下次进程还会再查）。
 */
async function fetchWithRetry(fetcher) {
  for (let i = 0; i < 2; i++) {
    try {
      const v = cleanVersion(await fetcher());
      if (v) return v;
    } catch {
      // 落到下一轮 / 返回 null
    }
  }
  return null;
}

/*
 * 起子进程的默认实现。**不走 shell**：版本号虽然已经被 cleanVersion 洗成三段数字，
 * 但 --agents= 的值是用户给的，走 shell 就多一个注入面，没必要。
 *
 * cwd 一律用系统临时目录：`npm exec` 会先看当前目录的 node_modules，在
 * agent-in-chrome 的 git 检出里跑 update 会解析到**本地那一份**，于是「升级」变成
 * 「又跑了一遍手头这版的安装器」，还不报错。放到临时目录就只剩 --package 那一条路。
 */
async function defaultExec({ cmd, args, capture = false }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, {
        cwd: os.tmpdir(),
        stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
      });
    } catch (e) {
      resolve({ code: 127, stdout: "", stderr: String(e?.message || e) });
      return;
    }
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8").on("data", (c) => (stdout += c));
    child.stderr?.setEncoding("utf8").on("data", (c) => (stderr += c));
    child.on("error", (e) => resolve({ code: 127, stdout, stderr: String(e?.message || e) }));
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

/*
 * 拼 `npm exec` 的参数。抽出来是为了让测试能逐字断言「下发的到底是不是精确版本号」。
 * @param {string} version 已经 cleanVersion 过的 x.y.z
 * @param {string[]} passthrough 透传给安装器的旗标
 */
export function execArgs(version, passthrough = []) {
  // `--package=` 后面是**包名**（带 scope），`--` 后面是**bin 名**（不带 scope），两者不同名。
  // 2026-09-09 实测 npm 11.6.2 / Node 24.11.1：`npx -y @vscode/vsce --version` 正常跑出
  // 3.9.2，而该包的 bin 是 `{ vsce: "vsce" }`——包只有一个 bin 时，npx 不管它叫什么都跑它。
  // 我们的 package.json 也正好只有一个 bin（scripts/test-update.mjs 有一条断言钉住
  // 「bin 只能有一个」），所以 `npx -y stagefinch install` 成立；
  // 哪天加了第二个 bin，npx 就会去找与包名同名的那个，这行和文档里的 npx 写法一起失效。
  return ["exec", "--yes", `--package=${PKG}@${version}`, "--", BIN, "install", ...passthrough];
}

/* 只把认识的旗标透传给新版安装器；其余（含 --version 这类）不带过去 */
export function passthroughFlags(argv = []) {
  const out = [];
  for (const a of argv) {
    if (a === "--yes" || a === "-y" || a === "--no-agents") out.push(a);
    else if (a.startsWith("--agents=")) out.push(a);
  }
  return out;
}

export function parseUpdateFlags(argv = []) {
  const passthrough = [];
  const unknown = [];
  let help = false;
  let lang;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") {
      help = true;
    } else if (a === "--yes" || a === "-y" || a === "--no-agents") {
      passthrough.push(a);
    } else if (a.startsWith("--agents=")) {
      passthrough.push(a);
    } else if (a.startsWith("--lang=")) {
      const v = a.slice("--lang=".length).trim().toLowerCase();
      if (v === "en" || v === "zh") lang = v;
      else unknown.push(a);
    } else if (a === "--lang") {
      const next = argv[i + 1];
      const v = typeof next === "string" ? next.trim().toLowerCase() : "";
      if (v === "en" || v === "zh") {
        lang = v;
        i++;
      } else {
        unknown.push(a);
      }
    } else {
      unknown.push(a);
    }
  }
  return { help, lang, passthrough, unknown };
}

function updateUsage(zh) {
  return zh
    ? `用法：npx -y ${PKG}@latest update [旗标]\n\n` +
        `检查 npm 最新版本并升级本机运行时与 native host（已是最新时不作任何修改）。\n\n` +
        `旗标：\n` +
        `  --yes, -y            跳过交互确认\n` +
        `  --agents=a,b         只更新指定客户端的 MCP 注册\n` +
        `  --no-agents          不修改任何客户端 MCP 配置\n` +
        `  --lang=en|zh         指定输出语言\n` +
        `  --help, -h           显示本帮助`
    : `Usage: npx -y ${PKG}@latest update [flags]\n\n` +
        `Check the latest npm release and upgrade the local runtime and native host (no-op if already up to date).\n\n` +
        `Flags:\n` +
        `  --yes, -y            Skip interactive prompts\n` +
        `  --agents=a,b         Only update MCP configs for the listed client IDs\n` +
        `  --no-agents          Skip client MCP config updates\n` +
        `  --lang=en|zh         Override output language\n` +
        `  --help, -h           Show this help`;
}

/*
 * `check` 末尾那一行：本机 vX · npm 最新 vY · 有/无新版。
 *
 * 离线**不算失败**：check 的退出码是「本机装好没有」，跟「能不能连上 npm」无关。
 * 断网的机器上自检照样该给 0，所以这里最坏也只是打一句「未能联网检查」。
 */
export async function printVersionLine({
  current,
  fetcher = () => fetchLatest({ timeoutMs: CLI_TIMEOUT_MS }),
  log = console.log,
  lang = undefined,
} = {}) {
  const zh = isZh(lang);
  const latest = await fetchWithRetry(fetcher);
  if (!latest) {
    log(zh ? `版本：本机 v${current} · npm 最新 未能联网检查` : `Version: local v${current} · npm latest unavailable (offline)`);
    return { current, latest: null, hasUpdate: false };
  }
  const hasUpdate = isNewer(latest, current);
  log(
    zh
      ? `版本：本机 v${current} · npm 最新 v${latest} · ` + (hasUpdate ? `有新版，升级跑 npx -y ${PKG}@latest update` : "已是最新")
      : `Version: local v${current} · npm latest v${latest} · ` + (hasUpdate ? `update available: run npx -y ${PKG}@latest update` : "up to date")
  );
  return { current, latest, hasUpdate };
}

/*
 * `update` 子命令。返回退出码。
 *
 * @param {object} opts
 * @param {string} opts.current 本机版本
 * @param {string[]} [opts.argv] update 后面跟的旗标（--yes / --agents= / --no-agents / --lang= / --help）
 * @param {()=>Promise<string|null>} [opts.fetcher] 取最新版（测试注入点）
 * @param {(o:object)=>Promise<{code:number,stdout:string,stderr:string}>} [opts.exec] 起子进程（测试注入点）
 * @param {(s:string)=>void} [opts.log] stdout
 * @param {(s:string)=>void} [opts.errLog] stderr
 * @param {string} [opts.lang] 显式语言覆盖（en / zh）
 */
export async function runUpdate({
  current,
  argv = [],
  fetcher = () => fetchLatest({ timeoutMs: CLI_TIMEOUT_MS }),
  exec = defaultExec,
  log = console.log,
  errLog = console.error,
  lang = undefined,
} = {}) {
  const parsed = parseUpdateFlags(argv);
  const effectiveLang = parsed.lang || lang;
  const zh = isZh(effectiveLang);

  if (parsed.help) {
    log(updateUsage(zh));
    return 0;
  }
  if (parsed.unknown.length) {
    errLog(zh ? `不认识的旗标：${parsed.unknown.join(" ")}\n` : `Unknown flag(s): ${parsed.unknown.join(" ")}\n`);
    errLog(updateUsage(zh));
    return 2;
  }

  const latest = await fetchWithRetry(fetcher);

  // 查不到 ≠ 出错。断网、registry 限流、公司代理挡掉——这些都不是「升级失败」，
  // 是「这次没法判断」。退 0 并说清楚下一步，别让 `update || echo 失败` 这种写法误报。
  if (!latest) {
    if (zh) {
      log(`未能联网查询 npm 最新版本（本机 v${current}）。`);
      log(`网络恢复后再跑一次；也可以直接指定版本：npx -y ${PKG}@<版本号> install`);
    } else {
      log(`Could not reach npm to check the latest version (local v${current}).`);
      log(`Retry when online, or install a specific version directly: npx -y ${PKG}@<version> install`);
    }
    return 0;
  }

  if (!isNewer(latest, current)) {
    // 本机比 npm 新（开发者的 git 检出）也走这一支：没有「降级」这回事
    log(zh ? `已是最新：本机 v${current}，npm 最新 v${latest}。` : `Already up to date: local v${current}, npm latest v${latest}.`);
    return 0;
  }

  const passthrough = parsed.passthrough;
  log(zh ? `发现新版 v${latest}（本机 v${current}），开始升级……` : `Found new version v${latest} (local v${current}), upgrading...`);
  // 逐字打出来：升级是会动 ~/.stagefinch 和各 agent 配置的操作，用户有权知道跑的是什么
  log(`  ${NPM} ${execArgs(latest, passthrough).join(" ")}`);

  const r = await exec({ cmd: NPM, args: execArgs(latest, passthrough) });
  if (r.code !== 0) {
    errLog(zh ? `升级失败：安装器退出码 ${r.code}。` : `Upgrade failed: installer exited with code ${r.code}.`);
    if (r.stderr) errLog(String(r.stderr).trimEnd());
    errLog(
      zh
        ? `可以手动重试：${NPM} ${execArgs(latest, passthrough).join(" ")}`
        : `You can retry manually: ${NPM} ${execArgs(latest, passthrough).join(" ")}`
    );
    return r.code || 1;
  }

  // 核对：安装器说成功了，但真正落地的是哪一版？这一步是为了不把「npm 装了个旧的」
  // （镜像没同步、缓存被 prefer-offline 锁住）当成升级成功报给用户。
  const v = await exec({ cmd: NPM, args: ["exec", "--yes", `--package=${PKG}@${latest}`, "--", BIN, "--version"], capture: true });
  const got = cleanVersion(String(v.stdout || "").trim().split("\n").pop());
  if (v.code !== 0 || got !== latest) {
    errLog(
      zh
        ? `升级已执行，但核对版本没对上：期望 v${latest}，实际拿到 ${got ? "v" + got : "（读不出来）"}。`
        : `Upgrade ran, but version check mismatched: expected v${latest}, got ${got ? "v" + got : "(unreadable)"}.`
    );
    errLog(zh ? `跑 npx -y ${PKG}@latest check 看一眼实际状态。` : `Run npx -y ${PKG}@latest check to inspect the current installation.`);
    return 1;
  }

  log(zh ? `已升级到 v${latest}。` : `Upgraded to v${latest}.`);
  // 扩展是另一条发布渠道，安装器管不到，也不知道用户装的是哪一种。
  // 安装器已经打印了扩展目录的精确路径，这里只补「哪种渠道该做什么」，不重复路径。
  log(
    zh
      ? "扩展侧：商店安装的会自动更新；手动「加载已解压」的，去 chrome://extensions 点一下刷新（路径见上面安装器的输出）。"
      : "Extension: Chrome Web Store builds auto-update; if loaded unpacked, click Reload on chrome://extensions (see installer output above for the directory)."
  );
  return 0;
}
