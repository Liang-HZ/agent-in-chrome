#!/usr/bin/env node
// 安装 skill + `--print-config` 的守门测试。不需要浏览器，零跳过。
//
// 守的是三件「错了没人会当场发现」的事：
//
//   1. **`--print-config` 的 stdout 必须只有配置本身。** 它是给管道和 agent 用的：
//      多打一行人话，`| jq` 就当场炸；而这条路径是「安装器没收录的客户端」唯一的
//      事实来源，它一坏，agent 就只能靠猜路径，猜出来的配置写进去只会得到一句
//      Connection closed。
//   2. **`--print-config` 一个字节都不写盘。** 它答的是「配置长什么样」，不是
//      「给我装一遍」。所以连 `install --print-config` 这种误用也必须只打印。
//      判据是运行时目录的前后快照，不是读代码。
//   3. **skill 里写的每条命令都真的存在。** skill 是**文档**，而文档漂移不会报错：
//      旗标改了名，skill 里那条命令就变成了「agent 照着敲、然后失败」。所以
//      逐条去 bin/stagefinch.mjs 和 scripts/install.mjs 里核对。
//
//   node scripts/test-install-skill.mjs

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import * as install from "./install.mjs";
import { buildAgents } from "./agents.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const INSTALLER = path.join(ROOT, "scripts", "install.mjs");
const BIN = path.join(ROOT, "bin", "stagefinch.mjs");
const SKILL_DIR = path.join(ROOT, "skills", "install-stagefinch");
const SKILL = path.join(SKILL_DIR, "SKILL.md");
const COMMAND = path.join(ROOT, "commands", "install-stagefinch.md");
/**
 * 安装器一律跑在**受控 HOME** 上，不许碰跑测机器的真实用户目录。
 *
 * 病灶（2026-09-09，发布流水线「空 HOME」那一遍抓到的）：
 * `--print-config` 报出来的 `nativeHost.manifestPaths` 是按 **HOME 底下实际存在的
 * Chromium 配置目录**算出来的。作者机器上有 Chrome，那条「至少一个浏览器」的断言
 * 天天绿；干净克隆（CI runner、公开仓库的第一个使用者）那里一个浏览器配置目录都没有，
 * 于是它必红——而它想验的是**形状**（键是浏览器名、值是绝对路径），
 * 不是「这台机器上装了 Chrome」。
 *
 * 所以造一个只有一个 Chrome 配置目录的假 HOME：断言从此在任何机器上结果相同，
 * 而且顺带保证这支测试不会去动用户真实的 `~/.stagefinch`。
 */
const FAKE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "sf-skill-home-"));
fs.mkdirSync(
  process.platform === "darwin"
    ? path.join(FAKE_HOME, "Library", "Application Support", "Google", "Chrome")
    : process.platform === "win32"
      ? path.join(FAKE_HOME, "AppData", "Local", "Google", "Chrome", "User Data")
      : path.join(FAKE_HOME, ".config", "google-chrome"),
  { recursive: true },
);
process.on("exit", () => fs.rmSync(FAKE_HOME, { recursive: true, force: true }));

const RUNTIME_DIR = path.join(FAKE_HOME, ".stagefinch", "runtime");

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

/** 跑一次安装器，拿到 stdout / stderr / 退出码分开的三份 */
const runInstaller = (args, extraEnv = {}) =>
  spawnSync(process.execPath, [INSTALLER, ...args], {
    encoding: "utf8",
    timeout: 60000,
    env: { ...process.env, HOME: FAKE_HOME, USERPROFILE: FAKE_HOME, STAGEFINCH_LANG: "zh", ...extraEnv },
  });

const runBin = (args, extraEnv = {}) =>
  spawnSync(process.execPath, [BIN, ...args], {
    encoding: "utf8",
    timeout: 60000,
    env: { ...process.env, HOME: FAKE_HOME, USERPROFILE: FAKE_HOME, STAGEFINCH_LANG: "zh", ...extraEnv },
  });

const skillText = fs.readFileSync(SKILL, "utf8");
const commandText = fs.readFileSync(COMMAND, "utf8");

// ------------------------------------------------------- 1. 三种格式各自可解析

console.log("\n\x1b[1m--print-config：三种格式都得是能直接用的东西\x1b[0m");

const jsonRun = runInstaller(["--check", "--print-config"]);
check("json：退出码 0", jsonRun.status === 0, `status=${jsonRun.status} stderr=${(jsonRun.stderr || "").slice(0, 200)}`);

let facts = null;
try {
  facts = JSON.parse(jsonRun.stdout);
} catch (e) {
  check("json：stdout 整份都能 JSON.parse（不许掺一个字的杂音）", false, String(e.message).slice(0, 160));
}
if (facts) {
  check("json：stdout 整份都能 JSON.parse（不许掺一个字的杂音）", true);
  check("默认格式就是 json（不带 =xxx 时）", typeof facts === "object" && !!facts.mcp);
  check("有版本号，且和 package.json 一致", facts.version === JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version, facts.version);
  check("runtimeDir / serverPath 都是绝对路径", path.isAbsolute(facts.runtimeDir || "") && path.isAbsolute(facts.serverPath || ""), `${facts.runtimeDir} / ${facts.serverPath}`);
  check("server 名字就是 stagefinch（配置里那个键）", facts.mcp.name === "stagefinch", facts.mcp.name);

  // 两种启动方式都得给：launcher 版（装完路径稳定）和 npx 版（不依赖安装路径）
  for (const [k, e] of Object.entries({ launcher: facts.mcp.launcher, npx: facts.mcp.npx })) {
    check(
      `mcp.${k} 是 {command,args,env} 三件套且 command 非空`,
      !!e && typeof e.command === "string" && e.command.length > 0 && Array.isArray(e.args) && !!e.env && typeof e.env === "object",
      JSON.stringify(e)
    );
  }
    // npx 认的是**包名**（带 scope）；配置里那个键（facts.mcp.name）仍是不带 scope 的 agent-in-chrome，
  // 上面一条断言盯的就是它。两者不同名是有意的，别把这条改成同一个字符串。
  check(
    "mcp.npx 用的是 package.json 的包名（带 scope），不是配置里那个键",
    `${facts.mcp.npx.command} ${facts.mcp.npx.args.join(" ")}` === `npx -y ${JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).name} serve`,
    JSON.stringify(facts.mcp.npx)
  );

  check("extension.dir 是绝对路径", path.isAbsolute(facts.extension?.dir || ""), facts.extension?.dir);
  check("extension.id 是 32 位扩展 ID", /^[a-p]{32}$/.test(facts.extension?.id || ""), facts.extension?.id);
  check("extension.ids 至少含开发版那个（host 清单按它逐个枚举）", Array.isArray(facts.extension?.ids) && facts.extension.ids[0] === facts.extension.id);
  check("storeUrl 要么是 null 要么是商店链接（不许是空串这种半吊子）", facts.extension?.storeUrl === null || /^https:\/\/chromewebstore\.google\.com\/detail\//.test(facts.extension?.storeUrl || ""), String(facts.extension?.storeUrl));
  check("AGENT_INSTALL.md 存在且包含商店链接、npx -y 安装命令、check --json --offline、无终端分支与离线兜底", (() => {
    const doc = fs.readFileSync(path.join(ROOT, "AGENT_INSTALL.md"), "utf8");
    return (
      doc.includes("https://chromewebstore.google.com/detail/stagefinch/menddiogpdbejmgoeikokenecambioml") &&
      doc.includes("npx -y stagefinch@latest install --yes") &&
      doc.includes("npx -y stagefinch@latest check --json --offline") &&
      doc.includes("No-Terminal Guided Setup") &&
      doc.includes("registry.npmmirror.com") &&
      doc.includes("eknmigackgheebnojadpjepdoebpfnil")
    );
  })());

  // Phase-2 additive machine-readable facts in --print-config=json
  check("print-config=json 含 platform / arch / nodePath / mcp.node", typeof facts.platform === "string" && typeof facts.arch === "string" && path.isAbsolute(facts.nodePath || "") && facts.mcp?.node?.command === facts.nodePath && facts.mcp?.node?.args?.[0] === facts.serverPath, JSON.stringify({ platform: facts.platform, node: facts.mcp?.node }));
  check("print-config=json 含 skills 路径与 linkedTargets", path.isAbsolute(facts.skills?.dir || "") && path.isAbsolute(facts.skills?.skillFile || "") && Array.isArray(facts.skills?.linkedTargets), JSON.stringify(facts.skills));
  check("print-config=json 含 extension.loaded / storeInstalled / unpackedInstalled 布尔值", typeof facts.extension?.loaded === "boolean" && typeof facts.extension?.storeInstalled === "boolean" && typeof facts.extension?.unpackedInstalled === "boolean", JSON.stringify(facts.extension));
  check("print-config=json 含 nativeHost.installedCount 数字", typeof facts.nativeHost?.installedCount === "number", JSON.stringify(facts.nativeHost));

  check("nativeHost.name 是 host 清单里那个名字", facts.nativeHost?.name === "dev.stagefinch.host", facts.nativeHost?.name);
  const manifestPaths = Object.values(facts.nativeHost?.manifestPaths || {});
  check("nativeHost.manifestPaths 至少一个浏览器，且都是绝对路径", manifestPaths.length > 0 && manifestPaths.every((p) => path.isAbsolute(p)), JSON.stringify(facts.nativeHost?.manifestPaths));

  check("agents 是数组且不为空", Array.isArray(facts.agents) && facts.agents.length > 0, String(facts.agents?.length));
  const badAgent = (facts.agents || []).find(
    (a) =>
      typeof a.id !== "string" ||
      typeof a.name !== "string" ||
      (a.kind !== "cli" && a.kind !== "gui") ||
      typeof a.detected !== "boolean" ||
      typeof a.configPath !== "string" ||
      !Array.isArray(a.configPaths) ||
      typeof a.registered !== "boolean"
  );
  check("agents 每一项都是 {id,name,kind,detected,configPath,configPaths,registered}", !badAgent, JSON.stringify(badAgent));
  check(
    "agents[].configPaths 不含中文注释括号（干净纯路径数组）",
    facts.agents.every((a) => a.configPaths.every((p) => !/[（(]/.test(p))),
    JSON.stringify(facts.agents.map((a) => a.configPaths))
  );
  // id 清单必须和安装器真正认得的那份是同一份 —— 这里编一份出来，
  // `--agents=` 就会收到一个它不认识的 id，而 skill 正是让 agent 照着这份写
  const realIds = buildAgents({ serverPath: facts.serverPath, mcpLauncher: facts.mcp.launcher.command }).map((a) => a.id);
  check(
    "agents 的 id 清单和 buildAgents 完全一致（不是另编的一份）",
    JSON.stringify(facts.agents.map((a) => a.id)) === JSON.stringify(realIds),
    JSON.stringify(facts.agents.map((a) => a.id))
  );
}

const tomlRun = runInstaller(["--check", "--print-config=toml"]);
check("toml：退出码 0", tomlRun.status === 0, `status=${tomlRun.status}`);
{
  const lines = tomlRun.stdout.split("\n");
  const live = lines.filter((l) => l.trim() && !l.trim().startsWith("#"));
  check("toml：有 [mcp_servers.stagefinch] 这张表", live.some((l) => l.trim() === "[mcp_servers.stagefinch]"), JSON.stringify(live.slice(0, 3)));
  check("toml：有一行 command =", live.some((l) => /^command\s*=\s*".+"$/.test(l.trim())), JSON.stringify(live));
  check("toml：有一行 args =", live.some((l) => /^args\s*=\s*\[/.test(l.trim())));
  // 同名表在 TOML 里重复定义是语法错误：npx 那段必须是注释掉的
  check("toml：只有一张活着的同名表（另一种启动方式是注释）", live.filter((l) => l.trim().startsWith("[mcp_servers.")).length === 1);
  check("toml：注释里给了 npx 那条启动方式", tomlRun.stdout.includes("# command = \"npx\""), tomlRun.stdout.slice(-200));
  check("toml：没有非注释的杂音行（每一行不是注释就得是配置）", live.every((l) => /^\[|^\w+\s*=/.test(l.trim())), JSON.stringify(live));
}

const cliRun = runInstaller(["--check", "--print-config=claude-cli"]);
check("claude-cli：退出码 0", cliRun.status === 0, `status=${cliRun.status}`);
check("claude-cli：stdout 第一行就是 claude mcp add", cliRun.stdout.startsWith("claude mcp add"), JSON.stringify(cliRun.stdout.split("\n")[0]));
check("claude-cli：命令里带 server 名", cliRun.stdout.split("\n")[0].includes("stagefinch"));
check("claude-cli：命令里带 --scope user（不写就落进项目级，换个目录就没了）", cliRun.stdout.split("\n")[0].includes("--scope user"));
check(
  "claude-cli：除了那条命令，其余行要么空要么是 # 注释",
  cliRun.stdout.split("\n").slice(1).every((l) => !l.trim() || l.trim().startsWith("#")),
  JSON.stringify(cliRun.stdout.split("\n").slice(1))
);

// ---------------------------------------------- 2. stdout 干净，提示全在 stderr

console.log("\n\x1b[1mstdout 归配置，别的都走 stderr\x1b[0m");
for (const [fmt, r] of [["json", jsonRun], ["toml", tomlRun], ["claude-cli", cliRun]]) {
  check(`${fmt}：提示确实打在 stderr 上（不是没打）`, (r.stderr || "").includes("--print-config"), JSON.stringify((r.stderr || "").slice(0, 120)));
  check(`${fmt}：stdout 里没有安装器那套 ✓/✗/· 输出`, !/[✓✗·!]\s/.test(r.stdout), JSON.stringify(r.stdout.slice(0, 160)));
  check(`${fmt}：stdout 里没有 ANSI 颜色码（管道里那是垃圾字符）`, !r.stdout.includes("\x1b["));
}

// ------------------------------------------------------------ 3. 一个字节不写盘

console.log("\n\x1b[1m--print-config 不写任何文件\x1b[0m");
{
  // 只扫安装器自己管的那些文件。cli-profile 是 CLI 模式浏览器的 user-data-dir
  // （见 install.mjs 的 RUNTIME_KEEP_DIRS）：那边可能有别的进程正在跑，把它算进
  // 快照会让这条测试变成一条随机红。
  const snapshot = (dir) => {
    const out = [];
    const walk = (p, rel) => {
      let ents;
      try {
        ents = fs.readdirSync(p, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of ents.sort((a, b) => a.name.localeCompare(b.name))) {
        const childRel = rel ? `${rel}/${e.name}` : e.name;
        if (childRel === "cli-profile") continue;
        const child = path.join(p, e.name);
        if (e.isDirectory()) {
          walk(child, childRel);
          continue;
        }
        let st;
        try {
          st = fs.statSync(child);
        } catch {
          continue;
        }
        out.push(`${childRel}\t${st.size}\t${st.mtimeMs}`);
      }
    };
    walk(dir, "");
    return out.join("\n");
  };

  const exists = fs.existsSync(RUNTIME_DIR);
  const before = exists ? snapshot(RUNTIME_DIR) : "";
  // 三种格式都跑一遍，外加**误用成 install** 的那一次——那是最该被守住的一种：
  // 想看配置的人不该收获一次真实安装
  runInstaller(["--check", "--print-config"]);
  runInstaller(["--check", "--print-config=toml"]);
  const misuse = runInstaller(["--print-config"]); // 注意：没有 --check，默认模式是 install
  const after = exists ? snapshot(RUNTIME_DIR) : "";
  check("运行时目录里的文件、大小、mtime 全都没变", before === after, `目录=${RUNTIME_DIR}`);
  check(
    "运行时目录本来就不存在时也没被凭空建出来",
    exists || !fs.existsSync(RUNTIME_DIR),
    "这台机器上没装过，而 --print-config 把目录建出来了"
  );
  check("误用成 install 时也只是打印（退出码 0）", misuse.status === 0, `status=${misuse.status}`);
  let misuseJson = null;
  try {
    misuseJson = JSON.parse(misuse.stdout);
  } catch {}
  check("误用成 install 时 stdout 仍是干净的 JSON", !!misuseJson && misuseJson.mcp?.name === "stagefinch");
  check("并且在 stderr 上说清楚了「什么都没装」", (misuse.stderr || "").includes("什么都没装"), JSON.stringify((misuse.stderr || "").slice(0, 200)));
}

// --------------------------------------------------------- 4. 旗标解析与错误值

console.log("\n\x1b[1m旗标解析\x1b[0m");
{
  check("--print-config 不带值 = json", install.parseFlags(["--check", "--print-config"]).printConfig === "json");
  check("--print-config=toml 认得", install.parseFlags(["--print-config=toml"]).printConfig === "toml");
  check("不带这个旗标时是 null（不能恒真）", install.parseFlags(["--check"]).printConfig === null);
  check("--print-config 不会被当成「不认识的旗标」", install.parseFlags(["--check", "--print-config=json"]).unknown.length === 0, JSON.stringify(install.parseFlags(["--check", "--print-config=json"]).unknown));
  check("走的是 check 那条路（mode 仍按旗标算）", install.parseFlags(["--check", "--print-config"]).mode === "check");

  const badFmt = runInstaller(["--check", "--print-config=yaml"]);
  check("认不出的格式：退出码 2（和「不认识的旗标」同级）", badFmt.status === 2, `status=${badFmt.status}`);
  check("认不出的格式：stdout 一个字都不出（别让管道拿到半份配置）", badFmt.stdout === "", JSON.stringify(badFmt.stdout));
  check("认不出的格式：stderr 说清楚认哪几种", /json/.test(badFmt.stderr) && /toml/.test(badFmt.stderr) && /claude-cli/.test(badFmt.stderr), JSON.stringify(badFmt.stderr.slice(0, 160)));
  check("PRINT_FORMATS 就是这三种", JSON.stringify(install.PRINT_FORMATS) === JSON.stringify(["json", "toml", "claude-cli"]));
}

// ------------------------------------------------- 5. 启动方式的形状不许两处漂移

console.log("\n\x1b[1mlauncher 条目的形状：print-config 与 agents.mjs 是同一份\x1b[0m");
{
  // agents.mjs 里 GUI 客户端用的 guiEntry 没有导出，但它写进每一家的 preview 里。
  // 拿 Trae（纯 GUI 客户端、标准 mcpServers 形状）那份预览反解出来，和
  // print-config 给的 mcp.launcher 逐字比。两处哪天有人只改了一处，这条会红——
  // 而真实的失效形态是：agent 照着 print-config 写进一个安装器没收录的 GUI 客户端，
  // 那家客户端拿不到终端 PATH，报一句 Connection closed。
  //
  // buildAgents 的 mcpLauncher 参数是「启动器路径」本身。Windows 上 print-config
  // 报的条目形状是 {command:"cmd", args:["/c", <bat>]——启动器路径在 args 里，
  // command 只是外层的 cmd.exe。喂给 buildAgents 的必须是后者，darwin 才是 command。
  const launcherPath =
    process.platform === "win32" ? facts.mcp.launcher.args[facts.mcp.launcher.args.length - 1] : facts.mcp.launcher.command;
  const trae = buildAgents({ serverPath: facts.serverPath, mcpLauncher: launcherPath }).find((a) => a.id === "trae");
  const entry = JSON.parse(trae.preview.join("\n")).mcpServers["stagefinch"];
  check(
    "print-config 的 mcp.launcher 和 agents.mjs 写给 GUI 客户端的条目一致",
    entry.command === facts.mcp.launcher.command && JSON.stringify(entry.args || []) === JSON.stringify(facts.mcp.launcher.args),
    `agents.mjs=${JSON.stringify(entry)} print-config=${JSON.stringify(facts.mcp.launcher)}`
  );
  check(
    "launcher 指的就是运行时目录里那个启动器",
    facts.mcp.launcher.command === path.join(facts.runtimeDir, process.platform === "win32" ? "mcp-launcher.bat" : "mcp-launcher.sh") ||
      (process.platform === "win32" && facts.mcp.launcher.args.includes(path.join(facts.runtimeDir, "mcp-launcher.bat"))),
    JSON.stringify(facts.mcp.launcher)
  );
}

// --------------------------------------------------- 6. skill 里的命令真的存在

console.log("\n\x1b[1m文档漂移：skill 里的每条命令都得存在\x1b[0m");
{
  const binSrc = fs.readFileSync(BIN, "utf8");
  const installerSrc = fs.readFileSync(INSTALLER, "utf8");

  /**
   * 从一段 markdown 里抠出所有 `npx <包名> …` 调用，拆成 {sub, flags}。
   * 包名从 package.json 现读：加 scope 之后如果这里还写死旧名，正则一条都匹配不到，
   * 而下面那句「至少 4 条」的兜底断言正是防这种「测试静静地什么都没测」。
   */
  const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).name;
  const PKG_RE = PKG.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  const commandsIn = (text) => {
    const out = [];
    for (const m of text.matchAll(new RegExp(`npx(?:\\s+-y)?(?:\\s+--registry=\\S+)?\\s+${PKG_RE}(?:@latest)?([^\\n\`|]*)`, "g"))) {
      const tail = m[1].replace(/[）)。，,;:"']+$/g, "");
      const toks = tail.split(/\s+/).filter(Boolean);
      const sub = toks.find((t) => !t.startsWith("-")) || null;
      const flags = toks.filter((t) => t.startsWith("--")).map((t) => (t.includes("=") ? t.slice(0, t.indexOf("=") + 1) : t));
      out.push({ sub, flags, raw: `npx ${PKG}${tail}`.trim() });
    }
    return out;
  };

  const calls = [...commandsIn(skillText), ...commandsIn(commandText)];
  check("skill 里确实写了 npx 命令（没有的话这组测试就白守了）", calls.length >= 4, String(calls.length));

  const badSub = calls.filter((c) => c.sub && !binSrc.includes(`"${c.sub}"`));
  check("每条命令的子命令 bin/stagefinch.mjs 里都认得", badSub.length === 0, badSub.map((c) => c.raw).join(" / "));

  const allFlags = [...new Set(calls.flatMap((c) => c.flags))];
  const combinedSrc = installerSrc + "\n" + binSrc;
  const badFlags = allFlags.filter((f) => !combinedSrc.includes(f));
  check(`每个旗标 scripts/install.mjs 或 bin/stagefinch.mjs 里都认得（${allFlags.join(" ")}）`, badFlags.length === 0, badFlags.join(" "));

  // 反向自查：这条断言本身不能是恒真的
  check("上面那条判据不是恒真（编一个不存在的旗标必须落空）", !combinedSrc.includes("--totally-not-a-flag="));

  // skill 里写的 agent id 必须是安装器认得的（`--agents=` 里写错的那一家会静默漏装）
  const idsInSkill = [...skillText.matchAll(/--agents=([a-z0-9,-]+)/g)].flatMap((m) => m[1].split(","));
  const knownIds = new Set(buildAgents({ serverPath: facts.serverPath, mcpLauncher: facts.mcp.launcher.command }).map((a) => a.id));
  const badIds = idsInSkill.filter((id) => !knownIds.has(id));
  check("skill 里举例用的 agent id 都是真的", badIds.length === 0, badIds.join("、"));
}

// -------------------------------- 6b. 面向用户的文档里那些 npx 命令也得存在
//
// README / docs 和 skill 一样是**文档**，漂移同样不报错，而它们是 npm / npx 装的用户
// 唯一的入口说明：装出来的运行时是扁平布局，没有 `scripts/` 这个目录，
// `node scripts/xxx.mjs` 那种写法在他手上无路可走，只有 bin 的子命令敲得动。
// 所以这里逐条核对：文档里每一个 `npx <包名> <子命令>` 都得是 bin 认得的。
console.log("\n\x1b[1m文档漂移：README / docs 里的 npx 子命令都得存在\x1b[0m");
{
  const binSrc = fs.readFileSync(BIN, "utf8");
  const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).name;
  const PKG_RE = PKG.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  const DOCS = ["README.md", "README.en.md", "AGENT_INSTALL.md", "docs/CLI.md", "docs/AGENTS.md", "docs/COMPARISON.md"];
  const subs = new Set();
  for (const rel of DOCS) {
    const text = fs.readFileSync(path.join(ROOT, rel), "utf8");
    for (const m of text.matchAll(new RegExp(`npx(?:\\s+-y)?(?:\\s+--registry=\\S+)?\\s+${PKG_RE}(?:@latest)?([^\\n\`|]*)`, "g"))) {
      const tail = m[1].replace(/[）)。，,;:"']+$/g, "");
      const sub = tail.split(/\s+/).filter(Boolean).find((t) => !t.startsWith("-"));
      if (sub) subs.add(sub);
    }
  }
  check(`文档里确实写了 npx 子命令（收到 ${[...subs].join(" ")}）`, subs.size >= 3, [...subs].join(" "));
  const bad = [...subs].filter((sub) => !binSrc.includes(`"${sub}"`));
  check("每个子命令 bin/stagefinch.mjs 里都认得", bad.length === 0, bad.join(" / "));
  check("上面那条判据不是恒真（编一个不存在的子命令必须落空）", !binSrc.includes(`"frobnicate"`));

  // CLI 文档里这两条是 CLI/headless 模式的用户命令，必须两种装法都给得出敲法：
  // 只写 `node scripts/…` 就等于把 npm 用户挡在门外（那正是这一轮修掉的洞）。
  const cli = fs.readFileSync(path.join(ROOT, "docs", "CLI.md"), "utf8");
  for (const sub of ["borrow-login", "cli-browser"]) {
    check(`docs/CLI.md 给了 ${sub} 的 npx 敲法`, cli.includes(`npx ${PKG} ${sub}`));
    check(`docs/CLI.md 也留着 ${sub} 的 git 检出敲法`, cli.includes(`node scripts/${sub}.mjs`));
    check(`bin 认得 ${sub} 子命令`, binSrc.includes(`cmd === "${sub}"`));
  }
}

// -------------------------------------------------------- 7. skill / command 本身

console.log("\n\x1b[1mskill 与 command 的形状\x1b[0m");
{
  /** 极简 frontmatter 解析：首行必须是 ---，到下一条 --- 为止，每行 key: value */
  const frontmatter = (text) => {
    // Windows 的 checkout 是 CRLF：结束那一条 --- 带着 \r 就永远匹配不上，
    // 整个 frontmatter 被判成不存在。真实客户端的解析器两种行尾都容忍。
    const lines = text.replace(/\r\n/g, "\n").split("\n");
    if (lines[0].trim() !== "---") return null;
    const end = lines.indexOf("---", 1);
    if (end === -1) return null;
    const fm = {};
    for (const l of lines.slice(1, end)) {
      const m = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(l);
      if (m) fm[m[1]] = m[2].trim();
    }
    return fm;
  };

  const sfm = frontmatter(skillText);
  check("SKILL.md 有合法的 frontmatter", !!sfm);
  check("skill 的 name 和目录名一致（不一致时客户端按目录名找，name 就成了摆设）", sfm?.name === path.basename(SKILL_DIR), sfm?.name);
  check("skill 有 description", (sfm?.description || "").length > 40, String(sfm?.description?.length));
  for (const kw of ["安装", "装不上", "配置", "自检", "install", "connect"])
    check(`description 里有触发词「${kw}」`, (sfm?.description || "").includes(kw));
  check("description 中英文都写了（英文触发词那半在）", /[a-z]{4,}/.test(sfm?.description || "") && /[一-龥]/.test(sfm?.description || ""));

  const cfm = frontmatter(commandText);
  check("command 有合法的 frontmatter", !!cfm);
  check("command 有 description", (cfm?.description || "").length > 5, String(cfm?.description));
  check("command 指向这个 skill", commandText.includes("install-stagefinch"));

  // 不公开的内部文档路径不许出现在 skill 里（链过去就是死链）。
  //
  // 名字故意拆成拼接，避免把本测试文件自己当成引用内部文档的误报命中。
  const PRIVATE_DOCS = ["docs/" + "DESIGN" + ".md", "docs/" + "RUNBOOK" + ".md", "docs/" + "internal/"];
  for (const doc of PRIVATE_DOCS) check(`skill 里没有引用不公开的 ${doc}`, !skillText.includes(doc));
  // 反向自查：拼错了这三个串，上面的断言就成了恒真的摆设。拿发布闸同样的正则模式
  // 来验（同样拆开拼，免得这行又成为一条命中）——它认得，才说明拼对了。
  const SCAN_RE = new RegExp("docs\\/internal|(?<![\\w-])(DE" + "SIGN|RUN" + "BOOK)\\.md");
  check("拼出来的就是隐私扫描认的那三个名字", PRIVATE_DOCS.length === 3 && PRIVATE_DOCS.every((d) => SCAN_RE.test(d)), PRIVATE_DOCS.join(" "));
  check("上面那条判据不是恒真（换个无关名字必须落空）", !SCAN_RE.test("docs/CLI.md"));

  // 相对链接必须真的指得到东西（装到 ~/.agent-in-chrome 之后指不到是另一回事，
  // 这里守的是仓库内不许出现死链）
  const links = [...skillText.matchAll(/\]\((\.\.\/[^)#]+)(?:#[^)]*)?\)/g)].map((m) => m[1]);
  const deadLinks = links.filter((l) => !fs.existsSync(path.resolve(SKILL_DIR, l)));
  check(`skill 里的相对链接都指得到（${links.length} 条）`, deadLinks.length === 0, deadLinks.join("、"));
}

// ------------------------------------------------ 8. 安装器把这两份也装过去

console.log("\n\x1b[1m安装器登记了这份 skill\x1b[0m");
{
  const assets = install.ASSETS || [];
  const skillAsset = assets.find((a) => a.from === SKILL_DIR);
  const cmdAsset = assets.find((a) => a.from === COMMAND);
  check("ASSETS 里有安装 skill", !!skillAsset, JSON.stringify(assets.map((a) => a.label)));
  check("ASSETS 里有 /install-stagefinch 命令", !!cmdAsset);
  check("skill 资产指的是整个目录", !!skillAsset && fs.statSync(skillAsset.from).isDirectory());
  check("卸载时它有对应的移除路径（不然会留在用户盘上）", !!skillAsset?.removeWith);

  // 真拷一遍，确认落地的形状是对的（同 test-agents 的做法：仓库里文件本来就在，光看源目录测不出安装行为）
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aic-install-skill-"));
  try {
    install.copyAsset(skillAsset.from, path.join(tmp, "install-stagefinch"));
    install.copyAsset(cmdAsset.from, path.join(tmp, "commands", "install-stagefinch.md"));
    check("装完 SKILL.md 在", fs.existsSync(path.join(tmp, "install-stagefinch", "SKILL.md")));
    check("装完命令文件在", fs.existsSync(path.join(tmp, "commands", "install-stagefinch.md")));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ---------------------------------------- 9. registered 这个字段不是恒假/恒真

console.log("\n\x1b[1mregistered 字段真的在读文件\x1b[0m");
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aic-reg-"));
  const jsonFile = path.join(tmp, "mcp.json");
  fs.writeFileSync(jsonFile, JSON.stringify({ mcpServers: { stagefinch: { command: "node" } } }));
  check("JSON 配置里有我们的键 → true", install.configHasOurEntry(jsonFile) === true);

  fs.writeFileSync(jsonFile, JSON.stringify({ mcpServers: { "some-other": { command: "node" } } }));
  check("换成别人的键 → false（不是恒真）", install.configHasOurEntry(jsonFile) === false);

  // 含而不等的名字是别人的东西，一根汗毛都不能碰（同 agents.mjs 的 findOurEntries）
  fs.writeFileSync(jsonFile, JSON.stringify({ mcpServers: { "my-stagefinch-2": { command: "node" } } }));
  check("JSON 里含而不等的键名不算我们的", install.configHasOurEntry(jsonFile) === false);

  const tomlFile = path.join(tmp, "config.toml");
  fs.writeFileSync(tomlFile, `[mcp_servers.stagefinch]\ncommand = "node"\n`);
  check("TOML 有效表头 → true", install.configHasOurEntry(tomlFile) === true);
  fs.writeFileSync(tomlFile, `[mcp_servers.other]\ncommand = "node"\n`);
  check("TOML 里没有我们 → false", install.configHasOurEntry(tomlFile) === false);
  fs.writeFileSync(tomlFile, `# [mcp_servers.stagefinch]\n# command = "node"\n[mcp_servers.other]\ncommand = "node"\n`);
  check("TOML 注释掉的 # [mcp_servers.stagefinch] 不误报 → false", install.configHasOurEntry(tomlFile) === false);

  const yamlFile = path.join(tmp, "cordis.patch.yml");
  fs.writeFileSync(yamlFile, `- insert:\n    - id: mcp-stagefinch\n      config:\n        serverName: stagefinch\n`);
  check("YAML 有效条目 → true", install.configHasOurEntry(yamlFile) === true);
  fs.writeFileSync(yamlFile, `# serverName: stagefinch\n# - id: mcp-stagefinch\n[]\n`);
  check("YAML 注释掉的条目不误报 → false", install.configHasOurEntry(yamlFile) === false);

  check("文件不存在 → false（不抛）", install.configHasOurEntry(path.join(tmp, "nope.json")) === false);

  // target 是给人看的一句话，不是路径：多 profile 用「、」或「,」连、Claude Code 还带一句括号说明
  check(
    "configPathsOf 拆得开多 profile（中文顿号与英文逗号）",
    JSON.stringify(install.configPathsOf("/a/x.yml、/b/y.yml")) === JSON.stringify(["/a/x.yml", "/b/y.yml"]) &&
      JSON.stringify(install.configPathsOf("/a/x.yml, /b/y.yml")) === JSON.stringify(["/a/x.yml", "/b/y.yml"])
  );
  check(
    "configPathsOf 剥得掉中英文括号说明",
    JSON.stringify(install.configPathsOf("/u/.claude.json（经 claude mcp add，scope: user）")) === JSON.stringify(["/u/.claude.json"]) &&
      JSON.stringify(install.configPathsOf("/u/.claude.json (via claude mcp add, scope: user)")) === JSON.stringify(["/u/.claude.json"])
  );
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ---------------------------------------- 11. Phase-2: guide / skill / mcp / check --json / 双语 EN CLI

console.log("\n\x1b[1mPhase-2: guide / skill / mcp / check --json --offline / EN 双语 CLI\x1b[0m");
{
  const CJK_RE = /[\u4e00-\u9fff]/;

  // guide & guide --path
  const guideOut = runBin(["guide"]);
  check("guide 退出码 0 且逐字输出 AGENT_INSTALL.md", guideOut.status === 0 && guideOut.stdout === fs.readFileSync(path.join(ROOT, "AGENT_INSTALL.md"), "utf8"));
  const guidePath = runBin(["guide", "--path"]);
  check("guide --path 退出码 0 且输出存在的 AGENT_INSTALL.md 绝对路径", guidePath.status === 0 && path.isAbsolute(guidePath.stdout.trim()) && guidePath.stdout.trim().endsWith("AGENT_INSTALL.md") && fs.existsSync(guidePath.stdout.trim()));
  check("guide --bogus 退出码 2", runBin(["guide", "--bogus"]).status === 2);

  // skill & skill --path
  const skillOut = runBin(["skill"]);
  check("skill 退出码 0 且输出 SKILL.md 内容", skillOut.status === 0 && skillOut.stdout.includes("name: stagefinch"));
  const skillPath = runBin(["skill", "--path"]);
  check("skill --path 退出码 0 且输出存在的绝对路径", skillPath.status === 0 && path.isAbsolute(skillPath.stdout.trim()) && skillPath.stdout.trim().endsWith("SKILL.md") && fs.existsSync(skillPath.stdout.trim()));
  check("skill --bogus 退出码 2", runBin(["skill", "--bogus"]).status === 2);

  // skills/stagefinch/SKILL.md frontmatter bilingual check
  const mainSkillText = fs.readFileSync(path.join(ROOT, "skills", "stagefinch", "SKILL.md"), "utf8");
  const mainDesc = (/^description:\s*(.+)$/m.exec(mainSkillText) || [])[1] || "";
  check("skills/stagefinch/SKILL.md description 同时含中文与英文触发词", /[\u4e00-\u9fff]/.test(mainDesc) && /Drive the user's real signed-in Chrome/i.test(mainDesc), mainDesc.slice(0, 140));

  // update --help & conflicting mode flags
  const updHelpEn = runBin(["update", "--help", "--lang=en"], { STAGEFINCH_LANG: "en" });
  check("update --help --lang=en 退出码 0 且零中文", updHelpEn.status === 0 && /Usage:/.test(updHelpEn.stdout) && !CJK_RE.test(updHelpEn.stdout), updHelpEn.stdout);
  check("update --bogus 退出码 2", runBin(["update", "--bogus"]).status === 2);
  check("install --check 冲突旗标退出码 2", runBin(["install", "--check"]).status === 2);
  check("uninstall --check 冲突旗标退出码 2", runBin(["uninstall", "--check"]).status === 2);
  check("install --json 仅限 check，退出码 2", runBin(["install", "--json"]).status === 2);
  check("--lang=fr 无效语言退出码 2", runBin(["--help", "--lang=fr"]).status === 2);

  // check --json --offline (uninstalled fake HOME → exit 1, pure valid JSON stdout)
  const chkJson = runBin(["check", "--json", "--offline", "--lang=en"], { STAGEFINCH_LANG: "en" });
  let cj = null;
  try {
    cj = JSON.parse(chkJson.stdout);
  } catch {}
  check("check --json --offline 未装机器退出码 1 且 stdout 为纯合法 JSON", chkJson.status === 1 && !!cj && !chkJson.stdout.includes("\x1b["), chkJson.stdout.slice(0, 200));
  check(
    "check --json 包含完整诊断字段（smokeTest / nativeHost / extension / token / config / bridge / mcp.node / skills / agents / problems / warnings）",
    !!cj &&
      cj.ok === false &&
      typeof cj.platform === "string" &&
      typeof cj.smokeTest?.ok === "boolean" &&
      Array.isArray(cj.runtimeDrift) &&
      typeof cj.nativeHost?.installed === "boolean" &&
      Array.isArray(cj.nativeHost?.browsers) &&
      typeof cj.extension?.loaded === "boolean" &&
      typeof cj.token?.exists === "boolean" &&
      typeof cj.config?.valid === "boolean" &&
      typeof cj.bridge?.owner === "string" &&
      typeof cj.mcp?.node?.command === "string" &&
      typeof cj.skills?.skillFile === "string" &&
      Array.isArray(cj.agents) &&
      Array.isArray(cj.problems) &&
      Array.isArray(cj.warnings),
    JSON.stringify(cj && Object.keys(cj))
  );

  // Bilingual EN CLI zero-Chinese checks
  const enHelp = runBin(["--help", "--lang=en"], { STAGEFINCH_LANG: "en", LANG: "en_US.UTF-8" });
  check("bin --help --lang=en 退出码 0、含 Usage 且零中文字符", enHelp.status === 0 && /Usage:/.test(enHelp.stdout) && !CJK_RE.test(enHelp.stdout), enHelp.stdout.match(/.*[\u4e00-\u9fff].*/)?.[0] || "");
  const enToml = runBin(["check", "--print-config=toml", "--lang=en"], { STAGEFINCH_LANG: "en", LANG: "en_US.UTF-8" });
  check("EN --print-config=toml stdout 与 stderr 均零中文", enToml.status === 0 && !CJK_RE.test(enToml.stdout) && !CJK_RE.test(enToml.stderr), (enToml.stdout + enToml.stderr).slice(0, 240));
  const enClaudeCli = runBin(["check", "--print-config=claude-cli", "--lang=en"], { STAGEFINCH_LANG: "en", LANG: "en_US.UTF-8" });
  check("EN --print-config=claude-cli stdout 与 stderr 均零中文", enClaudeCli.status === 0 && !CJK_RE.test(enClaudeCli.stdout) && !CJK_RE.test(enClaudeCli.stderr), (enClaudeCli.stdout + enClaudeCli.stderr).slice(0, 240));
}

// ---------------------------------------- 10. 运行时内容漂移只认字节

console.log("\n\x1b[1m运行时内容漂移：runtimeDrift 只认字节，不认 mtime\x1b[0m");
{
  // 造一个假运行时，把三个代码文件拷进去。拷贝动作本身给什么 mtime 都无所谓——
  // runtimeDrift 比的是内容。这一节钉的是 2026-09-28 那次排查的现场：Windows 的
  // CopyFileW 拷贝时保留源文件的修改时间，运行时里所有 .mjs 的 mtime 永远等于
  // 源文件的 mtime，一次全量同步在 mtime 眼里就是「只更新了两个文件的半截部署」。
  fs.mkdirSync(RUNTIME_DIR, { recursive: true });
  const codeManifest = [
    ["host.mjs", path.join(ROOT, "native-host", "host.mjs")],
    ["server.mjs", path.join(ROOT, "mcp", "server.mjs")],
    ["token.mjs", path.join(ROOT, "mcp", "token.mjs")],
  ];
  for (const [rel, src] of codeManifest) fs.copyFileSync(src, path.join(RUNTIME_DIR, rel));
  check("逐字节一致 → 无漂移", install.runtimeDrift(codeManifest, RUNTIME_DIR).length === 0, JSON.stringify(install.runtimeDrift(codeManifest, RUNTIME_DIR)));

  // 内容不同：追加一个字节。mtime 动没动都不看——判据只有内容
  fs.appendFileSync(path.join(RUNTIME_DIR, "server.mjs"), "\n");
  const drifted = install.runtimeDrift(codeManifest, RUNTIME_DIR);
  check(
    "改了内容 → differ，且只点名单上的那一个",
    drifted.length === 1 && drifted[0].rel === "server.mjs" && drifted[0].why === "differ",
    JSON.stringify(drifted)
  );

  // 运行时缺文件 → missing（半截部署的另一种形态）
  fs.rmSync(path.join(RUNTIME_DIR, "token.mjs"));
  const missing = install.runtimeDrift(codeManifest, RUNTIME_DIR);
  check("缺文件 → missing", missing.some((d) => d.rel === "token.mjs" && d.why === "missing"), JSON.stringify(missing));

  // 源文件自己读不到的条目（npx 安装里不随包发的那几个）跳过：不报、不崩
  const withPhantom = [...codeManifest, ["ghost.mjs", path.join(RUNTIME_DIR, "definitely-not-here.mjs")]];
  check(
    "源文件读不到的条目直接跳过",
    install.runtimeDrift(withPhantom, RUNTIME_DIR).every((d) => d.rel !== "ghost.mjs"),
    JSON.stringify(install.runtimeDrift(withPhantom, RUNTIME_DIR))
  );

  fs.rmSync(RUNTIME_DIR, { recursive: true, force: true });
}

console.log(`\n${failed ? "\x1b[31m" : "\x1b[32m"}${passed} 通过，${failed} 失败\x1b[0m\n`);
process.exit(failed ? 1 : 0);
