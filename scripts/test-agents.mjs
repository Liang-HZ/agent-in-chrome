#!/usr/bin/env node
// 安装器的两块地基，都是「错了用户才发现」的那种，所以拿测试焊住：
//
//   1. 卸载干净 —— 卸载 = 摘掉我们那一个键，不是把文件还原到装之前。
//      这两件事只在没人中途改过配置时才重合，所以测试要能把它们分开（见「用户中途改了配置」那组）。
//      这是**默认全装**的前提：agent 代跑时用户没做过任何选择，我们直接改了他机器上
//      十几个客户端的配置。这件事之所以还算得体，全靠「随时能干净地全身而退」。
//      这条一旦破了（比如某天有人把 delIn 改成按固定路径删），全装默认就不再站得住。
//
//   2. 终端多选清单 —— 默认全选、空格能取消、回车确认、Ctrl-C 是取消而不是全不选。
//      最后那条尤其要紧：把「取消」当成「一个都不装」会让用户以为装好了。
//
//   node scripts/test-agents.mjs

import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { runAgents, buildAgents } from "./agents.mjs";
import * as install from "./install.mjs";
import { pickMulti } from "./pick.mjs";
import { detectExtensions, STORE_EXT_ID, UNPACKED_EXT_ID } from "../mcp/bridge-diag.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// 既有断言面向中文输出；本文件末尾另设双语专项用例显式验证 STAGEFINCH_LANG=en / --lang=en（零中文泄漏）
process.env.STAGEFINCH_LANG = "zh";

// Windows 的注册表是**全局**的，HOME 沙盒罩不住它：runInstaller 的每一遍安装若不把
// HKCU 写入指到自造的键，就会把真实用户生效中的 Chrome 注册键改写到本文件的临时
// HOME 里，临时 HOME 一删，真实机器上的连接就静默断掉（2026-09-28 本机事故）。
// 退出时把自造键整棵删掉，测试不留下注册表残渣。
const TEST_REG_ROOT = `HKCU\\Software\\sf-reg-test-${process.pid}`;
if (process.platform === "win32") {
  if (process.env.STAGEFINCH_REG_ROOT || process.env.AGENT_IN_CHROME_REG_ROOT) throw new Error("STAGEFINCH_REG_ROOT 已被外部设置，测试的隔离前提不成立");
  process.env.STAGEFINCH_REG_ROOT = TEST_REG_ROOT;
  process.on("exit", () => {
    try {
      execFileSync("reg", ["delete", TEST_REG_ROOT, "/f"], { stdio: "pipe" });
    } catch {}
  });
}
const SERVER_PATH = path.join(ROOT, "mcp", "server.mjs");

// 整个文件跑在一条**不含 claude 的 PATH** 上。安装器对 Claude Code 的注册是探测
// PATH 上的 `claude` 二进制然后真的执行 `claude mcp add --scope user`——那写的是
// 跑测试的人**本人的** ~/.claude.json，假 home 拦不住它（2026-08-13 实测被写脏两次
// 才发现）。不能一刀切成空 PATH：安装器和别的用例还要 sh / ps 这些系统工具，
// qoder 假二进制的 shebang 也要能解析。所以自建一条：系统目录照留，node 用软链
// 搬进临时目录——唯独不搬 claude（它和 node 同住一个 nvm bin 目录）。
// 此后所有 Claude Code 相关用例都走「无 CLI → 直接写假 home 里的配置文件」那条路，
// 这本来就是它们想测的东西。个别用例要塞假二进制的（qoder-cli）自己临时加。
{
  const linkDir = fs.mkdtempSync(path.join(os.tmpdir(), "aic-noclaude-"));
  try {
    fs.symlinkSync(process.execPath, path.join(linkDir, "node"));
  } catch {}
  process.env.PATH = [linkDir, "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(path.delimiter);
}

// ------------------------------------------------------------ 真实配置安全网
//
// 上面那条摘掉 claude 的 PATH 是**预防**，这里是**取证**：万一哪天又有一条路
// 绕过沙盒去动跑测试的人自己的配置（`claude mcp add` 认它自己的 $HOME 那次就是），
// 得当场看得见，而不是等某个人发现自己的 ~/.claude.json 里多了一条指向 /tmp 的
// 悬空条目。跑之前给每一份真实配置按内容 + 我们那个键各拍一张快照，跑完比对。
//
// 比内容不比 mtime：~/.claude.json 正被跑着的 Claude Code 会话不停重写，按 mtime
// 判会天天喊狼来了。所以它单独一条更窄也更准的规矩：我们那个键必须逐字不变，
// 且整份文件里不许出现本轮任何一个临时 home 的路径（写穿必然把临时路径写进去）。
const REAL_HOME = os.homedir();
const GUARDED = [
  path.join(REAL_HOME, ".claude.json"),
  path.join(REAL_HOME, ".codex", "config.toml"),
  path.join(REAL_HOME, "Library", "Application Support", "Claude", "claude_desktop_config.json"),
  path.join(REAL_HOME, ".config", "Claude", "claude_desktop_config.json"),
  path.join(REAL_HOME, ".kimi", "mcp.json"),
  path.join(REAL_HOME, ".config", "opencode", "opencode.json"),
  path.join(REAL_HOME, ".gemini", "settings.json"),
  path.join(REAL_HOME, ".gemini", "config", "mcp_config.json"),
  path.join(REAL_HOME, ".cursor", "mcp.json"),
  path.join(REAL_HOME, ".codeium", "windsurf", "mcp_config.json"),
  path.join(REAL_HOME, ".workbuddy", "mcp.json"),
  path.join(REAL_HOME, ".workbuddy-ai", "mcp.json"),
  path.join(REAL_HOME, ".qoder", "settings.json"),
  path.join(REAL_HOME, ".qoder-cn", "settings.json"),
];
const readOr = (f) => {
  try {
    return fs.readFileSync(f, "utf8");
  } catch {
    return null;
  }
};
const entrySnapshot = (text) => {
  if (text == null) return null;
  try {
    const e = JSON.parse(text)?.mcpServers?.["stagefinch"];
    return e === undefined ? null : JSON.stringify(e);
  } catch {
    return text.includes("[mcp_servers.stagefinch]") ? "toml" : null;
  }
};
const LIVE_WRITTEN = path.join(REAL_HOME, ".claude.json"); // 跑测期间别人也在写它
const REAL_SNAPSHOT = Object.fromEntries(GUARDED.map((f) => [f, readOr(f)]));
const REAL_ENTRY_BEFORE = Object.fromEntries(GUARDED.map((f) => [f, entrySnapshot(readOr(f))]));
/** 本轮建过的每一个临时 home：安全网靠它认「写穿」的指纹 */
const SANDBOX_HOMES = [];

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

/** 安装器话很多，测试里不需要看；出错时把它吐出来帮忙定位 */
async function quiet(fn) {
  const real = console.log;
  const lines = [];
  console.log = (...a) => lines.push(a.join(" "));
  try {
    return { value: await fn(), lines };
  } finally {
    console.log = real;
  }
}

// --------------------------------------------------------------- 假 home

/**
 * 造一个只有我们关心的那几家客户端的假 home。
 * 每个 fixture 是 [相对路径, 原始文本]，原始文本会被逐字节比对。
 */
function makeHome(fixtures) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aic-agents-"));
  SANDBOX_HOMES.push(home);
  for (const [rel, text] of fixtures) {
    const f = path.join(home, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
  }
  return home;
}

/** 配置文件的当前内容（不含我们生成的 .bak-*） */
function readAll(home, rels) {
  return Object.fromEntries(rels.map((r) => [r, fs.readFileSync(path.join(home, r), "utf8")]));
}
function backupsOf(home, rel) {
  const dir = path.join(home, path.dirname(rel));
  const base = path.basename(rel);
  return fs.readdirSync(dir).filter((f) => f.startsWith(`${base}.bak-`));
}

const opts = (home) => ({
  home,
  platform: "linux", // 固定平台：Claude Desktop 的路径在 darwin/linux 不同，测试不该跟着跑测机器变
  serverPath: SERVER_PATH,
  mcpLauncher: path.join(ROOT, "bin", "stagefinch.mjs"),
  yes: true, // 非交互：走「默认全装」那条路，正是 agent 代跑时的路径
});

// canonical = 和我们自己写回时一模一样的格式（2 空格缩进、结尾一个换行）
const canonicalJson = (o) => JSON.stringify(o, null, 2) + "\n";

// ------------------------------------------------------- 1. 卸载幂等（JSON）

console.log("\n\x1b[1m卸载：只摘我们的键\x1b[0m");
{
  const rels = [".kimi/mcp.json", ".gemini/settings.json"];
  const before = {
    [rels[0]]: canonicalJson({
      mcpServers: {
        "some-other-server": { command: "node", args: ["/opt/other.js"] },
      },
      someUnrelatedSetting: { deep: { nested: true } },
    }),
    [rels[1]]: canonicalJson({
      theme: "dark",
      mcpServers: { filesystem: { command: "npx", args: ["-y", "@x/fs"] } },
    }),
  };
  const home = makeHome(Object.entries(before));

  const ins = await quiet(() => runAgents("install", opts(home)));
  const afterInstall = readAll(home, rels);
  check(
    "install 把条目写进了每一家",
    rels.every((r) => afterInstall[r].includes('"stagefinch"')),
    JSON.stringify(ins.value)
  );

  await quiet(() => runAgents("uninstall", opts(home)));
  const afterUninstall = readAll(home, rels);
  for (const r of rels) {
    // 「装之前本来没有我们的键」这个特例下，只摘我们的键 = 文件逐字节和原来一样。
    // 但这只是副产品，不是契约本身 —— 契约是下面那条。
    check(`${r}：我们的键摘干净了，其余内容一个字没动`, afterUninstall[r] === before[r], diffHint(before[r], afterUninstall[r]));
    check(`${r}：改动前留了备份`, backupsOf(home, r).length >= 1);
  }
  fs.rmSync(home, { recursive: true, force: true });
}

// 契约是「摘掉我们的键」，不是「把文件还原到装之前」——这两件事只在没人中途改过配置时才重合。
// 分得开才算测到位：一个「卸载时把 .bak 拷回去」的实现能通过上面那条逐字节断言，
// 却会把用户装完之后做的所有修改一起抹掉。下面这条专门把它钉死。
{
  const rel = ".kimi/mcp.json";
  const home = makeHome([[rel, canonicalJson({ mcpServers: { other: { command: "old" } } })]]);
  await quiet(() => runAgents("install", opts(home)));

  // 用户在装完之后自己动了配置：改了别人的条目，又加了一段设置
  const f = path.join(home, rel);
  const mid = JSON.parse(fs.readFileSync(f, "utf8"));
  mid.mcpServers.other.command = "用户后来改的";
  mid.mcpServers.addedLater = { command: "用户后来加的" };
  mid.theme = "dark";
  fs.writeFileSync(f, canonicalJson(mid));

  await quiet(() => runAgents("uninstall", opts(home)));
  const after = JSON.parse(fs.readFileSync(f, "utf8"));
  check("卸载后我们的键没了", !("stagefinch" in after.mcpServers));
  check("用户中途改的条目保持改后的值（不是还原成装之前）", after.mcpServers.other?.command === "用户后来改的");
  check("用户中途新加的条目还在", after.mcpServers.addedLater?.command === "用户后来加的");
  check("用户中途新加的顶层设置还在", after.theme === "dark");
  fs.rmSync(home, { recursive: true, force: true });
}

// 文件里本来就有我们的键（用户手写的，或上一版留下的）—— 卸载要摘掉它。
// 这种情形下「还原到装之前」恰恰是错的期望：装之前它就在那儿。
{
  const rel = ".kimi/mcp.json";
  const home = makeHome([
    [rel, canonicalJson({ mcpServers: { "stagefinch": { command: "node", args: ["/手写的/path.mjs"] }, keep: { command: "keep" } } })],
  ]);
  await quiet(() => runAgents("uninstall", opts(home)));
  const after = JSON.parse(fs.readFileSync(path.join(home, rel), "utf8"));
  check("没经我们装、本来就在的条目照样摘掉", !("stagefinch" in after.mcpServers));
  check("同一份文件里别人的条目不受影响", after.mcpServers.keep?.command === "keep");
  fs.rmSync(home, { recursive: true, force: true });
}

// 重复卸载不该再动文件（也不该再堆备份）
{
  const rel = ".kimi/mcp.json";
  const before = canonicalJson({ mcpServers: { other: { command: "x" } } });
  const home = makeHome([[rel, before]]);
  await quiet(() => runAgents("install", opts(home)));
  await quiet(() => runAgents("uninstall", opts(home)));
  const n1 = backupsOf(home, rel).length;
  const text1 = fs.readFileSync(path.join(home, rel), "utf8");
  await quiet(() => runAgents("uninstall", opts(home)));
  check("再卸一次：文件没被碰", fs.readFileSync(path.join(home, rel), "utf8") === text1);
  check("再卸一次：不再产生新备份", backupsOf(home, rel).length === n1);
  fs.rmSync(home, { recursive: true, force: true });
}

// 改名前的旧条目也要被摘掉（不然客户端每次启动都去 exec 一个已删的运行时）
{
  const rel = ".kimi/mcp.json";
  const home = makeHome([
    [
      rel,
      canonicalJson({
        mcpServers: {
          "zcode-in-chrome": { command: "node", args: ["/gone/old-runtime.mjs"] },
          keep: { command: "keep-me" },
        },
      }),
    ],
  ]);
  await quiet(() => runAgents("uninstall", opts(home)));
  const cfg = JSON.parse(fs.readFileSync(path.join(home, rel), "utf8"));
  check("卸载连改名前的 zcode-in-chrome 一起摘", !("zcode-in-chrome" in cfg.mcpServers));
  check("别人的条目一根汗毛没动", cfg.mcpServers.keep?.command === "keep-me");
  fs.rmSync(home, { recursive: true, force: true });
}

// 名字含而不等的是别人的东西
{
  const rel = ".kimi/mcp.json";
  const before = canonicalJson({
    mcpServers: {
      "agent-in-chrome-2": { command: "someone-elses" },
      "my-agent-in-chrome": { command: "also-not-ours" },
    },
  });
  const home = makeHome([[rel, before]]);
  await quiet(() => runAgents("uninstall", opts(home)));
  check("agent-in-chrome-2 / my-agent-in-chrome 不是我们的，没动", fs.readFileSync(path.join(home, rel), "utf8") === before);
  fs.rmSync(home, { recursive: true, force: true });
}

// ------------------------------------------------------- 2. 卸载幂等（Codex TOML）

console.log("\n\x1b[1m卸载：Codex TOML 文本手术\x1b[0m");
{
  const rel = ".codex/config.toml";
  const before = `model = "o3"

[mcp_servers.filesystem]
command = "npx"
args = ["-y", "@x/fs"]

[tui]
theme = "dark"
`;
  const home = makeHome([[rel, before]]);
  await quiet(() => runAgents("install", opts(home)));
  const mid = fs.readFileSync(path.join(home, rel), "utf8");
  check("Codex：写进去了", mid.includes("[mcp_servers.stagefinch]"));
  check("Codex：别人的表还在", mid.includes("[mcp_servers.filesystem]") && mid.includes("[tui]"));

  await quiet(() => runAgents("uninstall", opts(home)));
  const after = fs.readFileSync(path.join(home, rel), "utf8");
  check("Codex：我们的表摘干净了，其余内容一个字没动", after === before, diffHint(before, after));
  fs.rmSync(home, { recursive: true, force: true });
}

// ------------------------------------------------------- 3. 格式规范化（已知行为）

console.log("\n\x1b[1m非规范格式的 JSON（记录已知行为）\x1b[0m");
{
  const rel = ".kimi/mcp.json";
  // 4 空格缩进 —— 用户自己手写的配置多半长这样
  const before = JSON.stringify({ mcpServers: { other: { command: "x" } }, tail: [1, 2] }, null, 4) + "\n";
  const home = makeHome([[rel, before]]);
  await quiet(() => runAgents("install", opts(home)));
  await quiet(() => runAgents("uninstall", opts(home)));
  const after = fs.readFileSync(path.join(home, rel), "utf8");
  // 逐字节回不去（我们统一按 2 空格写回），但语义必须分毫不差。
  // 这是 JSON 走「解析 → 改键 → 序列化」的必然代价；备份文件是原格式的退路。
  check("非规范格式：其余内容语义完全相同", JSON.stringify(JSON.parse(after)) === JSON.stringify(JSON.parse(before)));
  check("非规范格式：缩进被规范化成 2 空格（已知，非回归）", after.includes('\n  "mcpServers"'));
  fs.rmSync(home, { recursive: true, force: true });
}

// ------------------------------------------------------- 4. 默认全装（agent 代跑）

console.log("\n\x1b[1m非交互默认\x1b[0m");
{
  const home = makeHome([
    [".kimi/mcp.json", canonicalJson({ mcpServers: {} })],
    [".gemini/settings.json", canonicalJson({ mcpServers: {} })],
  ]);
  // 不给 yes，也不给 TTY —— 这就是 agent 替用户跑安装时的真实条件
  const noTty = new PassThrough();
  const r = await quiet(() => runAgents("install", { ...opts(home), yes: false, input: noTty }));
  check("非 TTY 时不弹清单、直接全装", r.value.installed.length >= 2, JSON.stringify(r.value));
  check("非 TTY 时不报「取消」", r.value.cancelled === false);
  fs.rmSync(home, { recursive: true, force: true });
}

// ------------------------------------------------------- 5. 一家失败不拖垮整场

console.log("\n\x1b[1m单家失败的隔离\x1b[0m");
{
  // qoder-cli 的探测看 PATH 上的二进制、写入却落在 ~/.qoder/ 下——客户端装了但一次没跑过时
  // 目录还不存在。曾经的表现是 writeFileSync 抛 ENOENT 把整个安装器崩在中途。
  // 0.35.3 定的方案：对**已探测到**的客户端先建父目录再写（不会给没装的人凭空建，
  // 探测不过的根本走不到写入）。这里按那个已上线的决定断言。
  const rel = ".kimi/mcp.json";
  const home = makeHome([[rel, canonicalJson({ mcpServers: {} })]]);
  const binDir = path.join(home, "fakebin");
  fs.mkdirSync(binDir, { recursive: true });
  // 名字必须是安装器真正探测的 `qodercli`——曾经写成 `qoder`，用例靠跑测试的机器上
  // 恰好装着真的 qodercli 才一直是绿的，PATH 一隔离就露馅
  const qoderBin = path.join(binDir, "qodercli");
  fs.writeFileSync(qoderBin, "#!/bin/sh\nexit 0\n");
  fs.chmodSync(qoderBin, 0o755);

  const realPath = process.env.PATH;
  process.env.PATH = `${binDir}${path.delimiter}${realPath}`;
  let r;
  try {
    r = await quiet(() => runAgents("install", opts(home)));
  } finally {
    process.env.PATH = realPath;
  }

  const said = r.lines.join("\n");
  check("配置目录不存在时不崩（qoder-cli：探测看 PATH、写入看 ~/.qoder/）", !!r, said.slice(-300));
  check("已探测到的客户端：建父目录并注册成功", fs.existsSync(path.join(home, ".qoder", "settings.json")));
  check("这不算失败（不进 failed）", !r.value.failed.includes("qoder-cli"), JSON.stringify(r.value));
  check("同一轮里别家照样装上", r.value.installed.includes("kimi"), JSON.stringify(r.value));
  check("kimi 的配置真的写进去了", fs.readFileSync(path.join(home, rel), "utf8").includes('"stagefinch"'));
  fs.rmSync(home, { recursive: true, force: true });
}

// ------------------------------------- 5.5 技能资产

// SKILL.md 底部的场景索引指向 references/ 里的六份手册。安装器只拷 SKILL.md 的话，
// 装完那六条链接全是死链——而模型看不出链接是死的，只会以为「按需去读」这条路走不通。
// 仓库里跑测试的人永远发现不了：git 检出里那些文件本来就在。
console.log("\n\x1b[1m技能资产：references/ 要跟着装\x1b[0m");
{
  const skill = (install.ASSETS || []).find((a) => a.label === "skill");
  check("安装器登记了 skill 资产", !!skill);
  check(
    "skill 资产指的是整个技能目录，不是单个 SKILL.md",
    !!skill && fs.existsSync(skill.from) && fs.statSync(skill.from).isDirectory(),
    String(skill?.from)
  );

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aic-skill-"));
  const to = path.join(dir, "agent-in-chrome");
  let copied = true;
  try {
    install.copyAsset(skill.from, to);
  } catch (e) {
    copied = false;
    check("拷贝资产不报错", false, String(e && e.message).slice(0, 120));
  }
  if (copied) {
    check("装完 SKILL.md 在", fs.existsSync(path.join(to, "SKILL.md")));
    const skillText = fs.existsSync(path.join(to, "SKILL.md")) ? fs.readFileSync(path.join(to, "SKILL.md"), "utf8") : "";
    const linked = [...skillText.matchAll(/\(references\/([\w.-]+\.md)\)/g)].map((m) => m[1]);
    check("SKILL.md 里确实有 references/ 索引（没有的话这组测试就白守了）", linked.length >= 3, String(linked.length));
    const missing = linked.filter((f) => !fs.existsSync(path.join(to, "references", f)));
    check("索引里的每一份 reference 都装到位了（链接不是死的）", missing.length === 0, missing.join("、"));
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

// ------------------------------------- 6. 桌面端连接器与 Claude Code user scope 同名

// 真机事故：claude_desktop_config.json 里的 agent-in-chrome 和 user scope 注册**同名**，
// 桌面端里跑的 Claude Code 会话的工具命名空间被连接器抢走——会话明明拉起了自己的 server
// 却用不上。桌面端的本地 agent 模式跑的就是 Claude Code 引擎（--setting-sources 含 user），
// user scope 那条它自己读得到，桌面端连接器纯属冗余且有害。
console.log("\n\x1b[1mClaude Desktop：user scope 在，就不写第二条同名的\x1b[0m");

/** 把 claude 二进制从 PATH 上摘掉：不然测试会去动**用户真实的** ~/.claude.json */
async function withoutClaudeCli(fn) {
  const real = process.env.PATH;
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "aic-nopath-"));
  process.env.PATH = empty;
  try {
    return await fn();
  } finally {
    process.env.PATH = real;
    fs.rmSync(empty, { recursive: true, force: true });
  }
}

const DESK_REL = ".config/Claude/claude_desktop_config.json"; // opts 固定 platform=linux
const deskCfg = (home) => JSON.parse(fs.readFileSync(path.join(home, DESK_REL), "utf8"));

{
  // user scope 可用（这里走「没有 claude 二进制 → 直接编辑 ~/.claude.json」那条回落）
  const home = makeHome([
    [DESK_REL, canonicalJson({ globalShortcut: "Alt+C", mcpServers: { keepme: { command: "keep" } } })],
    [".claude.json", canonicalJson({ numStartups: 7, mcpServers: {} })],
  ]);
  const r = await withoutClaudeCli(() => quiet(() => runAgents("install", opts(home))));
  const cc = JSON.parse(fs.readFileSync(path.join(home, ".claude.json"), "utf8"));
  check("user scope 注册上了", !!cc.mcpServers?.["stagefinch"], JSON.stringify(cc.mcpServers));
  check("同一轮里桌面端连接器不写", !deskCfg(home).mcpServers["stagefinch"], JSON.stringify(deskCfg(home)));
  check("桌面端配置里别人的键一个没动", deskCfg(home).mcpServers.keepme?.command === "keep" && deskCfg(home).globalShortcut === "Alt+C");
  check("不写也就不留备份（没改过文件）", backupsOf(home, DESK_REL).length === 0);
  check("说清楚了为什么不写", r.lines.join("\n").includes("工具命名空间"), r.lines.join("\n").slice(-300));
  fs.rmSync(home, { recursive: true, force: true });
}

{
  // 已经装过桌面端连接器的机器：这一轮要主动摘掉它
  const home = makeHome([
    [
      DESK_REL,
      canonicalJson({
        globalShortcut: "Alt+C",
        mcpServers: { keepme: { command: "keep" }, "stagefinch": { command: "/老的/mcp-launcher.sh", args: [] } },
      }),
    ],
    [".claude.json", canonicalJson({ mcpServers: {} })],
  ]);
  await withoutClaudeCli(() => quiet(() => runAgents("install", opts(home))));
  check("已有的桌面端连接器被主动摘掉", !deskCfg(home).mcpServers["stagefinch"], JSON.stringify(deskCfg(home)));
  check("摘的时候只摘我们的键", deskCfg(home).mcpServers.keepme?.command === "keep" && deskCfg(home).globalShortcut === "Alt+C");
  check("摘之前留了备份", backupsOf(home, DESK_REL).length >= 1);
  // check 模式要把这种「同名冲突还在」的机器报出来，而不是报「已注册」
  const c = await withoutClaudeCli(() => quiet(() => runAgents("check", opts(home))));
  check("check：有意不注册时不报成「未注册」的错", !/Claude Desktop: 未注册/.test(c.lines.join("\n")), c.lines.join("\n").slice(-300));
  fs.rmSync(home, { recursive: true, force: true });
}

{
  // user scope 不可用：没有 claude 二进制，~/.claude.json 也写不成（这里让它是坏 JSON，
  // installJsonEntry 会拒绝改它）。这时桌面端连接器是唯一的路，照写。
  const home = makeHome([
    [DESK_REL, canonicalJson({ mcpServers: {} })],
    [".claude.json", "{ 这不是 JSON"],
  ]);
  const r = await withoutClaudeCli(() => quiet(() => runAgents("install", opts(home))));
  check("user scope 写不成时，桌面端连接器照写", deskCfg(home).mcpServers["stagefinch"]?.command === opts(home).mcpLauncher, JSON.stringify(deskCfg(home)));
  check("坏掉的 ~/.claude.json 没被我们改坏", fs.readFileSync(path.join(home, ".claude.json"), "utf8") === "{ 这不是 JSON", r.lines.join("\n").slice(-200));
  fs.rmSync(home, { recursive: true, force: true });
}

{
  // 卸载行为不变：两处都清
  const home = makeHome([
    [DESK_REL, canonicalJson({ mcpServers: { "stagefinch": { command: "/x/mcp-launcher.sh" }, keepme: { command: "keep" } } })],
    [".claude.json", canonicalJson({ mcpServers: { "stagefinch": { command: "node" }, existing: { command: "x" } } })],
  ]);
  await withoutClaudeCli(() => quiet(() => runAgents("uninstall", opts(home))));
  check("uninstall：桌面端那条照旧摘掉", !deskCfg(home).mcpServers["stagefinch"] && deskCfg(home).mcpServers.keepme?.command === "keep");
  const cc = JSON.parse(fs.readFileSync(path.join(home, ".claude.json"), "utf8"));
  check("uninstall：user scope 那条也摘掉", !cc.mcpServers["stagefinch"] && cc.mcpServers.existing?.command === "x");
  fs.rmSync(home, { recursive: true, force: true });
}

// ------------------------------------------------------- 7. 多选清单

console.log("\n\x1b[1mDeepSeek Harness：cordis.patch.yml 的整块手术\x1b[0m");
{
  // 和 scripts/agents.mjs 里那个 MARKER 逐字一致；包名带 scope，配置键不带。
  // （匹配它不靠逐字相等——认的是「#开头 且 含 agent-in-chrome」——但生成必须一致）
  const MARKER = "# 由 stagefinch 安装器管理（卸载：npx stagefinch uninstall）";
  const REL = ".dsh/profiles/web/cordis.patch.yml";
  const PROFILE_PKG = [".dsh/profiles/web/package.json", JSON.stringify({ name: "dsh-profile-web", private: true, dsh: { profile: { bundles: ["@deepseek-ai/dsh-base"] } } })];
  const LAUNCHER = path.join(ROOT, "bin", "stagefinch.mjs");
  const ourBlock = [
    MARKER,
    "- insert:",
    "    - id: mcp-stagefinch",
    "      name: '@deepseek-ai/dsh-mcp-client'",
    "      config:",
    "        serverName: stagefinch",
    "        transport: stdio",
    `        command: '${LAUNCHER}'`,
    "        args: []",
  ].join("\n");
  const othersItem = ["- insert:", "    - id: some-other-plugin", "      name: '@deepseek-ai/dsh-mcp-client'", "      config:", "        serverName: github", "        transport: stdio", "        command: npx", "        args: ['-y', 'gh-mcp']"].join("\n");
  const dshOnly = { ...opts(""), agents: ["deepseek-harness"] };
  const run = (home, mode) => quiet(() => runAgents(mode, { ...dshOnly, home }));

  {
    // 别人的条目 + 装 → 追加我们的块；卸 → 逐字回到原样
    const before = othersItem + "\n";
    const home = makeHome([PROFILE_PKG, [REL, before]]);
    await run(home, "install");
    const after = fs.readFileSync(path.join(home, REL), "utf8");
    check("装：别人的条目一字不动，我们的块带管理注释追加在后", after === `${othersItem}\n\n${ourBlock}\n`, diffHint(`${othersItem}\n\n${ourBlock}\n`, after));
    const { lines } = await run(home, "install");
    check("重装幂等：内容没变就不写", fs.readFileSync(path.join(home, REL), "utf8") === after && lines.some((l) => l.includes("已是最新")));
    check("幂等的那次不再备份", backupsOf(home, REL).length === 1);
    await run(home, "uninstall");
    check("卸载后逐字回到装之前", fs.readFileSync(path.join(home, REL), "utf8") === before, diffHint(before, fs.readFileSync(path.join(home, REL), "utf8")));
    fs.rmSync(home, { recursive: true, force: true });
  }

  {
    // 用户手写过一条（真机形状，带 reconnect）：装的时候换成受管的那条，不留双份
    const hand = ["- insert:", "    - id: mcp-stagefinch", "      name: '@deepseek-ai/dsh-mcp-client'", "      config:", "        serverName: stagefinch", "        transport: stdio", "        command: /Users/u/old/mcp-launcher.sh", "        args: []", "        reconnect:", "          enabled: true"].join("\n");
    const home = makeHome([PROFILE_PKG, [REL, `${othersItem}\n\n${hand}\n`]]);
    await run(home, "install");
    const after = fs.readFileSync(path.join(home, REL), "utf8");
    check("手写的旧条目被受管条目替换，不留双份", after === `${othersItem}\n\n${ourBlock}\n`, diffHint(`${othersItem}\n\n${ourBlock}\n`, after));
    fs.rmSync(home, { recursive: true, force: true });
  }

  {
    // 我们的 server 和别人的条目挤在同一个 insert 里：整项删会伤及无辜——拒绝动手
    const mixed = ["- insert:", "    - id: mcp-stagefinch", "      name: '@deepseek-ai/dsh-mcp-client'", "      config:", "        serverName: stagefinch", "    - id: other", "      name: '@deepseek-ai/dsh-mcp-client'", "      config:", "        serverName: other"].join("\n");
    const home = makeHome([PROFILE_PKG, [REL, mixed + "\n"]]);
    await run(home, "install");
    check("混写的项不动（装）", fs.readFileSync(path.join(home, REL), "utf8") === mixed + "\n");
    await run(home, "uninstall");
    check("混写的项不动（卸）", fs.readFileSync(path.join(home, REL), "utf8") === mixed + "\n");
    fs.rmSync(home, { recursive: true, force: true });
  }

  {
    // 空数组字面量（新 profile 的常见初始态）→ 整个换成我们的块
    const home = makeHome([PROFILE_PKG, [REL, "[]\n"]]);
    await run(home, "install");
    check("`[]` 换成我们的块", fs.readFileSync(path.join(home, REL), "utf8") === ourBlock + "\n");
    fs.rmSync(home, { recursive: true, force: true });
  }

  {
    // 认不出的文件形状（顶层是映射）：一个字都不动
    const home = makeHome([PROFILE_PKG, [REL, "foo: bar\n"]]);
    const { lines } = await run(home, "install");
    check("认不出的形状不动手，只给手动片段", fs.readFileSync(path.join(home, REL), "utf8") === "foo: bar\n" && lines.some((l) => l.includes("没动它")));
    fs.rmSync(home, { recursive: true, force: true });
  }

  {
    // patch 文件还不存在（profile 在、没写过 patch）→ 新建
    const home = makeHome([PROFILE_PKG]);
    await run(home, "install");
    check("没有 patch 文件时新建", fs.readFileSync(path.join(home, REL), "utf8") === ourBlock + "\n");
    fs.rmSync(home, { recursive: true, force: true });
  }

  {
    // ~/.dsh 在但一个 profile 都没有：不算装着，也不许凭空建 profile
    const home = makeHome([[".dsh/settings.yaml", "locale:\n  preference: zh\n"]]);
    const { lines } = await run(home, "install");
    check("没有 profile 就是未检测到", lines.some((l) => l.includes("未检测到")) && !fs.existsSync(path.join(home, ".dsh", "profiles")));
    fs.rmSync(home, { recursive: true, force: true });
  }
}

console.log("\n\x1b[1mAntigravity：空配置文件 + 和 Gemini CLI 共用 ~/.gemini\x1b[0m");
{
  const REL = ".gemini/config/mcp_config.json";
  // 真机实测（2026-09-05）：Antigravity 首启在 ~/.gemini/config/ 建出一个 **0 字节** 的
  // mcp_config.json（旁边还有从 .codeium 迁移过来留下的 .migrated 标记）。
  // 空文件不是坏 JSON——按 JSON.parse 的规矩挡下去，等于全新装的机器一次都注册不上
  const home = makeHome([
    [REL, ""],
    [".gemini/config/.migrated", ""],
    [".gemini/settings.json", canonicalJson({ theme: "dark", mcpServers: {} })],
  ]);

  const ins = await quiet(() => runAgents("install", { ...opts(home), agents: ["antigravity"] }));
  const written = JSON.parse(fs.readFileSync(path.join(home, REL), "utf8"));
  check("0 字节的配置文件按 {} 算，照样注册得上", !!written.mcpServers?.["stagefinch"], JSON.stringify(written));
  check(
    "GUI 应用走 launcher（拿不到终端 PATH），同 Claude Desktop / Trae",
    written.mcpServers["stagefinch"].command === path.join(ROOT, "bin", "stagefinch.mjs"),
    JSON.stringify(written.mcpServers["stagefinch"])
  );
  check("装的是 antigravity 这一家", ins.value.installed.includes("antigravity"), JSON.stringify(ins.value));
  check("改动前留了备份", backupsOf(home, REL).length >= 1);
  check("Gemini CLI 的 settings.json 没被顺手改（--agents 只圈了 antigravity）", fs.readFileSync(path.join(home, ".gemini/settings.json"), "utf8").includes('"theme": "dark"') && !fs.readFileSync(path.join(home, ".gemini/settings.json"), "utf8").includes("agent-in-chrome"));

  const chk = await quiet(() => runAgents("check", { ...opts(home), agents: ["antigravity"] }));
  check("check 认得出已注册", chk.lines.some((l) => /Antigravity: 已注册/.test(l)), chk.lines.join("\n"));

  await quiet(() => runAgents("uninstall", { ...opts(home), agents: ["antigravity"] }));
  const after = JSON.parse(fs.readFileSync(path.join(home, REL), "utf8"));
  check("卸载把我们那一个键摘干净（它自己 read-merge-write 这份文件，别的键不能动）", !after.mcpServers?.["stagefinch"], JSON.stringify(after));
  const chk2 = await quiet(() => runAgents("check", { ...opts(home), agents: ["antigravity"] }));
  check("卸载后 check 报未注册", chk2.lines.some((l) => /Antigravity: 未注册/.test(l)), chk2.lines.join("\n"));
  fs.rmSync(home, { recursive: true, force: true });
}
{
  // 探测判据认的是 ~/.gemini/**config 目录**，不是 ~/.gemini 本身——后者是和 Gemini CLI
  // 共用的根。gemini-cli 的全局路径（settings.json / oauth_creds.json / installation_id /
  // tmp / commands / …）全是 ~/.gemini 的直接子项，没有一条穿过 config 这一段
  // （2026-09-05 核对 gemini-cli main 的 packages/core/src/config/storage.ts）
  const onlyGemini = makeHome([[".gemini/settings.json", canonicalJson({ mcpServers: {} })], [".gemini/oauth_creds.json", "{}"]]);
  const ids = (home) => buildAgents({ ...opts(home) }).filter((a) => a.detected).map((a) => a.id);
  check("只装了 Gemini CLI 的机器不会被误判成装了 Antigravity", !ids(onlyGemini).includes("antigravity") && ids(onlyGemini).includes("gemini"), ids(onlyGemini).join(","));
  fs.rmSync(onlyGemini, { recursive: true, force: true });

  const withAg = makeHome([[".gemini/config/mcp_config.json", ""]]);
  check("有 ~/.gemini/config 目录就认", buildAgents({ ...opts(withAg) }).find((a) => a.id === "antigravity")?.detected === true);
  fs.rmSync(withAg, { recursive: true, force: true });
}
{
  // 空白 ≠ 坏。真的坏 JSON 仍然要拒写并原样留着——那是用户手改坏的文件，不是我们的
  const home = makeHome([[".gemini/config/mcp_config.json", "  \n\t "], [".kimi/mcp.json", "{ 这不是 JSON"]]);
  const r = await quiet(() => runAgents("install", { ...opts(home), agents: ["antigravity", "kimi"] }));
  check("纯空白的配置文件也按 {} 算", !!JSON.parse(fs.readFileSync(path.join(home, ".gemini/config/mcp_config.json"), "utf8")).mcpServers?.["stagefinch"]);
  check("坏 JSON 照旧拒写、原样留着", fs.readFileSync(path.join(home, ".kimi/mcp.json"), "utf8") === "{ 这不是 JSON");
  check("坏 JSON 那家算失败，不拖累别家", r.value.failed.includes("kimi") && r.value.installed.includes("antigravity"), JSON.stringify(r.value));
  fs.rmSync(home, { recursive: true, force: true });
}
{
  // --agents 的帮助文本是一张手写的 id 表：加一家忘了改它，用户就没法单独装那一家
  const listed = (install.FLAGS_USAGE.match(/--agents=a,b[\s\S]*?--no-agents/) || [""])[0]
    .split(/[\s、，,]+/)
    .filter((w) => /^[a-z][a-z-]+$/.test(w));
  const all = buildAgents({ home: "/nonexistent-home", platform: "linux", serverPath: SERVER_PATH, mcpLauncher: SERVER_PATH }).map((a) => a.id);
  const missing = all.filter((id) => !listed.includes(id));
  check("--agents 的帮助文本列全了每一家（漏了就没法单独装它）", missing.length === 0, `漏：${missing.join(",")}`);
}

console.log("\n\x1b[1m--check 的 socket 权限体检：按 defaultSockName 的规则枚举\x1b[0m");
//
// CLI 模式的 sock 名是**按 profile 派生**的（mcp/bridge-owner-peer.mjs 的 defaultSockName：
// 默认 profile 用 cli.sock，其余是 cli-<sha1 前 8 位>.sock）。
// --check 原来只认写死的那两条，于是任何设过 STAGEFINCH_PROFILE 的人，
// 自己那条 sock 的权限根本没被体检——而这一项检查的正是「它是不是 600」。
{
  const { listSocks } = await import("./install.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-socks-"));
  for (const n of [
    "bridge.sock",
    "cli.sock",
    "cli-1a2b3c4d.sock", // 换过 profile 的那条
    "token", // 同目录里的别的东西不许被当成 sock
    "host.log",
  ])
    fs.writeFileSync(path.join(dir, n), "");
  const found = listSocks(dir).map(([, p]) => path.basename(p));
  check(
    "派生名的 sock 也在体检范围里",
    found.includes("cli-1a2b3c4d.sock"),
    JSON.stringify(found)
  );
  check("三条 sock 都枚举到了", found.length === 3, JSON.stringify(found));
  check("同目录的非 sock 文件不进来", !found.some((n) => n === "token" || n.endsWith(".log")), JSON.stringify(found));
  // 按文件名认，不按「/ 前缀」认：Windows 的路径分隔符是 \，endsWith("/…") 永远不中
  check("桌面那条的标签仍然是「桌面」", listSocks(dir).find(([, p]) => path.basename(p) === "bridge.sock")?.[0] === "桌面");
  check("目录不存在时返回空数组，不抛", JSON.stringify(listSocks(path.join(dir, "没有这个目录"))) === "[]");
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log("\n\x1b[1mQoder IDE：SharedClientCache 的位置按平台分\x1b[0m");
//
// 那条路径（B 位置）原来写死 ~/Library/Application Support/…，只有 macOS 有。
// 别的系统上它永远不存在 → 永远退回 A（~/.qoder/mcp.json），而 Qoder 首启把 A 迁到 B
// 之后就再也不看 A 了：注册看着成功，实际那台机器上永不生效。
{
  const home = makeHome([["AppData/Roaming/Qoder/SharedClientCache/mcp.json", "{}\n"], [".qoder/mcp.json", "{}\n"]]);
  const { lines } = await quiet(() =>
    runAgents("install", { ...opts(home), platform: "win32", agents: ["qoder-ide"] })
  );
  const b = path.join(home, "AppData", "Roaming", "Qoder", "SharedClientCache", "mcp.json");
  check(
    "win32 上 B 存在就写 B（不是退回 A）",
    !!JSON.parse(fs.readFileSync(b, "utf8"))?.mcpServers?.["stagefinch"],
    fs.readFileSync(b, "utf8")
  );
  check(
    "A 那份不动（它只是首启迁移源）",
    !JSON.parse(fs.readFileSync(path.join(home, ".qoder", "mcp.json"), "utf8"))?.mcpServers,
    lines.join("\n").slice(0, 200)
  );
  fs.rmSync(home, { recursive: true, force: true });
}

console.log("\n\x1b[1m终端多选清单\x1b[0m");

/** 假 TTY：能收 keypress、能被 setRawMode，不真占终端 */
function fakeTty() {
  const s = new PassThrough();
  s.isTTY = true;
  s.setRawMode = () => {};
  return s;
}
const sink = () => ({ write: () => {} });
const items = [{ label: "A" }, { label: "B" }, { label: "C" }];

async function drive(keys) {
  const input = fakeTty();
  const p = pickMulti(items, { input, output: sink(), platform: "linux" });
  // 等 pickMulti 挂上监听再喂键
  await new Promise((r) => setImmediate(r));
  for (const k of keys) {
    input.emit("keypress", k.str ?? "", k);
    await new Promise((r) => setImmediate(r));
  }
  return p;
}

check("默认全选，回车直接确认", JSON.stringify(await drive([{ name: "return" }])) === "[0,1,2]");
check(
  "空格取消当前项",
  JSON.stringify(await drive([{ name: "space", str: " " }, { name: "return" }])) === "[1,2]"
);
check(
  "下移再取消，去掉的是第二项",
  JSON.stringify(await drive([{ name: "down" }, { name: "space", str: " " }, { name: "return" }])) === "[0,2]"
);
check("a 键全不选（默认是全选，按一次翻面）", JSON.stringify(await drive([{ name: "a" }, { name: "return" }])) === "[]");
check("a 键按两次回到全选", JSON.stringify(await drive([{ name: "a" }, { name: "a" }, { name: "return" }])) === "[0,1,2]");
check("上移在头部回绕到末项", JSON.stringify(await drive([{ name: "up" }, { name: "space", str: " " }, { name: "return" }])) === "[0,1]");
check("Ctrl-C 返回 null（取消，不是全不选）", (await drive([{ name: "c", ctrl: true }])) === null);
check("Esc 返回 null", (await drive([{ name: "escape" }])) === null);
check("无关按键不影响结果", JSON.stringify(await drive([{ name: "x" }, { name: "f5" }, { name: "return" }])) === "[0,1,2]");

// 非 TTY 直接返回默认值，绝不挂在 stdin 上等按键
{
  const notTty = new PassThrough();
  const r = await pickMulti(items, { input: notTty, output: sink() });
  check("非 TTY：不进交互，直接返回默认全选", JSON.stringify(r) === "[0,1,2]");
}
{
  const notTty = new PassThrough();
  const r = await pickMulti(items, { input: notTty, output: sink(), selected: [true, false, true] });
  check("非 TTY：尊重传入的默认勾选", JSON.stringify(r) === "[0,2]");
}
check("空清单直接返回空", JSON.stringify(await pickMulti([], { input: fakeTty(), output: sink() })) === "[]");

// ------------------------------------------- 8. 运行时同步：原子替换与镜像语义
//
// 这一节跑的是**真的安装器子进程**（受控 HOME），不是模拟：要验的两件事
// （替换期间正在跑的进程不受影响、仓库里删掉的模块不在运行时残留）都只有
// 在真的文件系统上、真有另一个进程握着那个文件时才成立。

console.log("\n\x1b[1m运行时同步：原子替换 + 镜像语义\x1b[0m");

/** 跑一次真的安装器。返回退出码和输出，绝不抛（退出码本身就是被测对象） */
function runInstaller(args, home, extraEnv = {}) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, ...extraEnv };
  try {
    const out = execFileSync(process.execPath, [path.join(ROOT, "scripts", "install.mjs"), ...args], {
      env,
      encoding: "utf8",
      timeout: 180000,
    });
    return { status: 0, out };
  } catch (e) {
    return { status: e.status ?? 1, out: String(e.stdout || "") + String(e.stderr || "") };
  }
}

/**
 * 假的浏览器配置目录。安装器只往**真实存在的**浏览器目录里写 native host 清单，
 * 一个都找不到时会报 ✗（对真实用户这确实是问题）——受控 HOME 里得先造一个，
 * 否则「装完退出码 0」测的就不是安装器而是这台机器上有没有装浏览器。
 */
function fakeBrowserDir(home) {
  const d =
    process.platform === "darwin"
      ? path.join(home, "Library", "Application Support", "Google", "Chrome")
      : path.join(home, ".config", "google-chrome");
  fs.mkdirSync(d, { recursive: true });
  return d;
}

/** 子进程吐一行 JSON 就 resolve（握手用，比睡固定秒数可靠） */
function nextJsonLine(stream) {
  return new Promise((resolve, reject) => {
    let buf = "";
    const onData = (d) => {
      buf += d;
      const i = buf.indexOf("\n");
      if (i < 0) return;
      stream.off("data", onData);
      try {
        resolve(JSON.parse(buf.slice(0, i)));
      } catch (e) {
        reject(new Error(`不是 JSON：${buf.slice(0, 200)}`));
      }
    };
    stream.setEncoding("utf8");
    stream.on("data", onData);
    stream.on("close", () => reject(new Error(`子进程没吐出结果就退了：${buf.slice(0, 200)}`)));
  });
}

{
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aic-runtime-"));
  SANDBOX_HOMES.push(home);
  fakeBrowserDir(home);
  const RT = path.join(home, ".stagefinch", "runtime");
  const serverRt = path.join(RT, "server.mjs");

  const first = runInstaller(["--yes", "--no-agents"], home);
  check("受控 HOME 里装得起来（退出码 0）", first.status === 0, first.out.slice(-400));
  check("运行时里有 server.mjs", fs.existsSync(serverRt));

  // 把运行时那份改成哨兵内容：安装器接着会用仓库源码把它换掉，于是「旧 inode 的
  // 内容」和「新文件的内容」可区分——两份字节一样的话，这条断言什么也证明不了。
  const SENTINEL = "// 上一版（哨兵）\n";
  fs.writeFileSync(serverRt, SENTINEL);
  const oldIno = String(fs.statSync(serverRt).ino);

  // 「正在执行目标文件的子进程」：它 import 运行时里的一个模块（跑的就是那份代码），
  // 同时握着 server.mjs 的一个 fd，并以 1ms 的节奏 stat 它。
  const holderSrc = path.join(home, "holder.mjs");
  fs.writeFileSync(
    holderSrc,
    `import fs from "node:fs";
import { pathToFileURL } from "node:url";
const target = process.argv[2];
const liveModule = process.argv[3];
await import(pathToFileURL(liveModule).href); // 真的在跑运行时里的代码
const fd = fs.openSync(target, "r");
const st0 = fs.fstatSync(fd);
let enoent = 0, samples = 0;
const inos = new Set();
const timer = setInterval(() => {
  samples++;
  try { inos.add(String(fs.statSync(target).ino)); }
  catch (e) { if (e.code === "ENOENT") enoent++; }
}, 1);
process.stdout.write(JSON.stringify({ ready: true, ino: String(st0.ino) }) + "\\n");
process.stdin.on("data", () => {
  clearInterval(timer);
  const st = fs.fstatSync(fd);
  const buf = Buffer.alloc(st.size);
  fs.readSync(fd, buf, 0, st.size, 0);
  process.stdout.write(JSON.stringify({ heldIno: String(st.ino), held: buf.toString("utf8"), enoent, samples, inos: [...inos] }) + "\\n");
  process.exit(0);
});
`
  );
  const holder = spawn(process.execPath, [holderSrc, serverRt, path.join(RT, "session-id.mjs")], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, HOME: home, USERPROFILE: home },
  });
  const ready = await nextJsonLine(holder.stdout);
  check("替换前：子进程握住的就是那个 inode", ready.ino === oldIno, `${ready.ino} vs ${oldIno}`);

  const second = runInstaller(["--yes", "--no-agents"], home);
  check("有进程正握着运行时文件时，重装照样成功", second.status === 0, second.out.slice(-400));

  holder.stdin.write("go\n");
  const held = await nextJsonLine(holder.stdout);
  const srcText = fs.readFileSync(path.join(ROOT, "mcp", "server.mjs"), "utf8");
  const newIno = String(fs.statSync(serverRt).ino);

  check("替换后：旧进程读到的仍是旧 inode", held.heldIno === oldIno, `${held.heldIno} vs ${oldIno}`);
  check("旧 inode 的内容一个字没被动过（不是原地截断重写）", held.held === SENTINEL, JSON.stringify(held.held.slice(0, 80)));
  check("新文件是另一个 inode", newIno !== oldIno, `${newIno} vs ${oldIno}`);
  check("新文件的内容就是仓库里的源码", fs.readFileSync(serverRt, "utf8") === srcText);
  // 缺失窗口：整个替换期间以 1ms 的节奏 stat，一次 ENOENT 都不许有。
  // 「一次都没红」本身可能是因为采样根本没覆盖到替换那一刻——所以下一条要求
  // 同一批采样里**旧新两个 inode 都出现过**：那就是替换确实发生在采样窗口内。
  // Windows 例外：目标正被握着时 rename 盖不上去（NTFS 没有 POSIX 替换语义），
  // 安装器走「让位舞步」——旧文件先改名让位、新文件立刻顶上，两次 rename 之间
  // 有几微秒的 ENOENT 窗口。这一窗口只在「被握着」这一种情形存在，容忍个位数。
  const enoentOk = held.enoent === 0 || (process.platform === "win32" && held.enoent <= 4);
  // Windows 的 setInterval 有 ~15.6ms 的定时器粒度，一轮快装只采得到十几次——
  // 「采样够密」的下限按平台放；覆盖住替换这件事由下一条（旧新 inode 都采到）守着。
  check(
    `替换过程没有缺失窗口（${held.samples} 次 stat 全部命中）`,
    enoentOk && held.samples > (process.platform === "win32" ? 5 : 20),
    `ENOENT ${held.enoent} 次 / 共 ${held.samples} 次`
  );
  check(
    "采样窗口确实跨过了那次替换（旧新 inode 都采到了）",
    held.inos.includes(oldIno) && held.inos.includes(newIno),
    `采到 ${JSON.stringify(held.inos)}，旧 ${oldIno} 新 ${newIno}`
  );
  check(
    "替换用的临时文件没留下",
    fs.readdirSync(RT).filter((f) => f.includes(".incoming-") || f.includes(".stale-")).length === 0,
    fs.readdirSync(RT).join(",")
  );

  // ---- 镜像语义
  const stale = [
    ["zombie.mjs", path.join(RT, "zombie.mjs")], // 顶层：改名/删掉的模块
    ["cdp/zombie.mjs", path.join(RT, "cdp", "zombie.mjs")], // 子目录里的
    ["extension/stale.js", path.join(RT, "extension", "stale.js")], // 摊出来的扩展目录
  ];
  for (const [, f] of stale) fs.writeFileSync(f, "// 上一版留下的\n");
  // 不归安装器管的东西：用户的浏览器数据、手工建的启动器（本机真有一个）
  const keepProfile = path.join(RT, "cli-profile", "Default", "Cookies");
  fs.mkdirSync(path.dirname(keepProfile), { recursive: true });
  fs.writeFileSync(keepProfile, "用户的登录态");
  const keepProfileMjs = path.join(RT, "cli-profile", "手工.mjs");
  fs.writeFileSync(keepProfileMjs, "// profile 里的，照样不许碰");
  const keepLauncher = path.join(RT, "mcp-launcher-headless.sh");
  fs.writeFileSync(keepLauncher, "#!/bin/sh\n# 人手工建的\n");

  const third = runInstaller(["--yes", "--no-agents"], home);
  check("再装一次仍是 0", third.status === 0, third.out.slice(-400));
  for (const [label, f] of stale) check(`陈旧文件被清掉：${label}`, !fs.existsSync(f));
  check("清掉的文件在输出里点了名", /清掉运行时里已不在清单中的旧文件/.test(third.out), third.out.slice(-300));
  check("cli-profile 里的用户数据没被碰", fs.existsSync(keepProfile) && fs.existsSync(keepProfileMjs));
  check("手工建的启动器没被碰", fs.existsSync(keepLauncher));
  // 清单内的文件一个不少：server.mjs 扫出来的依赖 + host.mjs + 摊出来的扩展
  const manifestOk = ["host.mjs", "server.mjs", "token.mjs", "session-id.mjs", path.join("cdp", "bridge.mjs"), path.join("extension", "sw.js"), path.join("extension", "manifest.json")].filter(
    (r) => !fs.existsSync(path.join(RT, r))
  );
  check("清单内的文件都还在", manifestOk.length === 0, manifestOk.join("、"));

  fs.rmSync(home, { recursive: true, force: true });
}

// --------------------------------------------- 9. 退出码：红是红，绿是绿

console.log("\n\x1b[1m退出码：--check 报了红就得非零退出\x1b[0m");
{
  const fresh = fs.mkdtempSync(path.join(os.tmpdir(), "aic-exit-"));
  SANDBOX_HOMES.push(fresh);
  // 什么都没装的 HOME 上自检：运行时不存在、启动器不存在……必红
  const red = runInstaller(["--check"], fresh);
  check("必红的自检退出码是 1", red.status === 1, `status=${red.status}\n${red.out.slice(-300)}`);
  check("红的条数也说了出来", /项没过/.test(red.out), red.out.slice(-300));
  fakeBrowserDir(fresh);
  const green = runInstaller(["--yes", "--no-agents"], fresh);
  check("全绿的安装退出码是 0", green.status === 0, `status=${green.status}\n${green.out.slice(-400)}`);
  check("全绿时不打「项没过」", !/项没过/.test(green.out), green.out.slice(-200));

  // 裸位置参数：`node scripts/install.mjs check`（把子命令写法用到脚本上）
  // 以前会被当成一次无旗标调用 —— 也就是完整安装。
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), "aic-bare-"));
  SANDBOX_HOMES.push(bare);
  const pos = runInstaller(["check"], bare);
  check("裸位置参数被拒", pos.status === 2 && /不认识的旗标/.test(pos.out), `status=${pos.status}\n${pos.out.slice(0, 200)}`);
  check("被拒的那次没有落盘副作用", !fs.existsSync(path.join(bare, ".stagefinch")) && !fs.existsSync(path.join(bare, ".agent-in-chrome")), fs.readdirSync(bare).join(","));
  const spaced = runInstaller(["--agents", "kimi"], bare);
  check("`--agents kimi`（该用等号）也被拒，不会静默变成注册全部", spaced.status === 2 && /kimi/.test(spaced.out), `status=${spaced.status}\n${spaced.out.slice(0, 200)}`);

  check("parseFlags：裸参数进 unknown", JSON.stringify(install.parseFlags(["check"]).unknown) === '["check"]');
  check("parseFlags：认得的旗标不进 unknown", install.parseFlags(["--check", "--yes", "--agents=kimi"]).unknown.length === 0);
  check("parseFlags：--agents= 仍解析得出", JSON.stringify(install.parseFlags(["--agents=a,b"]).agents) === '["a","b"]');

  fs.rmSync(fresh, { recursive: true, force: true });
  fs.rmSync(bare, { recursive: true, force: true });
}

// --------------------------------- 10. Windows GUI 条目：cmd /c 包一层

console.log("\n\x1b[1mWindows 的 GUI 条目形状：cmd /c\x1b[0m");
{
  const WIN_LAUNCHER = "C:\\Users\\me\\.stagefinch\\runtime\\mcp-launcher.bat";
  const winAgents = buildAgents({ home: "/nonexistent-home", platform: "win32", serverPath: "C:\\rt\\server.mjs", mcpLauncher: WIN_LAUNCHER });
  const darwinAgents = buildAgents({ home: "/nonexistent-home", platform: "darwin", serverPath: "/rt/server.mjs", mcpLauncher: "/rt/mcp-launcher.sh" });
  const entryOf = (list, id) => {
    const p = list.find((a) => a.id === id)?.preview;
    return JSON.stringify((typeof p === "function" ? p() : p) || []);
  };
  // GUI 那几家（走 launcher 的）在 win32 上必须是 cmd /c
  for (const id of ["claude-desktop", "workbuddy", "workbuddy-ai", "zcode", "antigravity", "cursor", "windsurf", "qoder-ide", "trae", "qoder-ide-cn", "trae-cn"]) {
    const p = entryOf(winAgents, id);
    check(`${id}：win32 上是 cmd /c 包一层`, p.includes('\\"command\\": \\"cmd\\"') && p.includes("/c") && p.includes("mcp-launcher.bat"), p.slice(0, 200));
  }
  check(
    "dsh 也跟着包（它同样是拿不到终端 PATH 的常驻进程）",
    entryOf(winAgents, "deepseek-harness").includes("command: 'cmd'") &&
      entryOf(winAgents, "deepseek-harness").includes("args: ['/c'"),
    entryOf(winAgents, "deepseek-harness")
  );
  // CLI 那几家不变：它们的 command 是 node，本来就不经过批处理
  check("CLI 客户端不受影响（还是 node + server.mjs）", entryOf(winAgents, "kimi").includes('\\"command\\": \\"node\\"'), entryOf(winAgents, "kimi"));
  // darwin 一个字不变：条目是按 JSON.stringify 比「有没有变」的，动了形状会让每台
  // 老机器都被判成「要改」，白备份一遍
  for (const id of ["claude-desktop", "workbuddy", "workbuddy-ai", "zcode", "cursor", "windsurf", "trae"]) {
    const p = entryOf(darwinAgents, id);
    check(`${id}：darwin 形状不变（command 就是启动器本身）`, p.includes("/rt/mcp-launcher.sh") && !p.includes("cmd"), p.slice(0, 200));
  }
}

{
  // check 不再去 stat 一个叫 "/c" 的文件
  const home = makeHome([]);
  const launcher = path.join(home, "mcp-launcher.bat");
  fs.writeFileSync(launcher, "@echo off\r\n");
  fs.chmodSync(launcher, 0o755);
  const cfgRel = path.join("AppData", "Roaming", "Claude", "claude_desktop_config.json");
  const cfg = path.join(home, cfgRel);
  fs.mkdirSync(path.dirname(cfg), { recursive: true });
  fs.writeFileSync(cfg, canonicalJson({ mcpServers: { "stagefinch": { command: "cmd", args: ["/c", launcher] } } }));
  const winOpts = { home, platform: "win32", serverPath: SERVER_PATH, mcpLauncher: launcher, yes: true, agents: ["claude-desktop"] };
  const r = await quiet(() => runAgents("check", winOpts));
  const said = r.lines.join("\n");
  check("win32 的 check 认得出「已注册」", /Claude Desktop: 已注册/.test(said), said.slice(-300));
  check("check 不再去找一个叫 /c 的文件", !/\/c 不存在/.test(said), said.slice(-300));

  // 旧形状（0.53 之前 Windows 上写的 {command: 启动器}）重跑时要被更新，且留备份
  fs.writeFileSync(cfg, canonicalJson({ mcpServers: { keepme: { command: "keep" }, "stagefinch": { command: launcher, args: [] } } }));
  await quiet(() => runAgents("install", winOpts));
  const after = JSON.parse(fs.readFileSync(cfg, "utf8"));
  check("旧形状被更新成 cmd /c", after.mcpServers["stagefinch"].command === "cmd" && after.mcpServers["stagefinch"].args[0] === "/c" && after.mcpServers["stagefinch"].args[1] === launcher, JSON.stringify(after));
  check("更新时别人的键没动", after.mcpServers.keepme?.command === "keep", JSON.stringify(after));
  check("更新前留了备份", backupsOf(home, cfgRel).length >= 1, backupsOf(home, cfgRel).join(","));
  // 幂等：已经是新形状了就不写、不备份
  const n = backupsOf(home, cfgRel).length;
  const again = await quiet(() => runAgents("install", winOpts));
  check("已是新形状时不写也不备份", backupsOf(home, cfgRel).length === n && again.lines.join("\n").includes("已是最新"), again.lines.join("\n").slice(-200));
}

// ---------------------------- 11. claude mcp add：子进程必须认我们给的 HOME

console.log("\n\x1b[1mclaude mcp add：子进程继承调用方的 HOME\x1b[0m");
{
  // 假的 claude 二进制：把它看到的 $HOME 和每一个参数逐行记下来。
  // 真的 claude 会按**它自己的** $HOME 写配置——2026-08-13 就是这样把跑测试的人
  // 自己的 ~/.claude.json 写脏了两次。所以这条断言问的是：子进程看到的是谁的 HOME。
  //
  // 夹具是个 #!/bin/sh 脚本，Windows 的 CreateProcess 执行不了它——那条「不带
  // shim 的裸二进制」路在真 Windows 上没有对应物（npm 的 claude 在那边落盘成
  // .cmd，原生分发成 .exe），HOME 继承这件事在下一块（.cmd shim）里验。
  if (process.platform === "win32") {
    console.log("  · 裸二进制那条路 Windows 上走不到（shabang 脚本没法被 CreateProcess 执行），等价路径在下一块");
  } else {
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "aic-fakeclaude-"));
    const fake = path.join(binDir, "claude");
    fs.writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$HOME" "$@" >> "$HOME/claude-cli.log"\n`);
    fs.chmodSync(fake, 0o755);
    const home = makeHome([]);
    const realPath = process.env.PATH;
    process.env.PATH = `${binDir}${path.delimiter}${realPath}`;
    try {
      await quiet(() => runAgents("install", { ...opts(home), agents: ["claude-code"] }));
    } finally {
      process.env.PATH = realPath;
    }
    const log = readOr(path.join(home, "claude-cli.log")) || "";
    check("claude 子进程看到的 HOME 是我们给的那个假 home", log.split("\n")[0] === home, JSON.stringify(log.slice(0, 200)));
    check("真的把 mcp add 发出去了", log.includes("mcp") && log.includes("add") && log.includes(SERVER_PATH), JSON.stringify(log.slice(0, 300)));
    check("真实 HOME 下没有被写出日志（没走穿）", !fs.existsSync(path.join(REAL_HOME, "claude-cli.log")));
    fs.rmSync(binDir, { recursive: true, force: true });
  }
}

{
  // Windows 上 claude 多半是 npm 的 .cmd shim：不带 shell 直接 spawn 会 EINVAL，
  // 所以那条路是 shell:true + 自己加引号 + 整条命令拼成一个字符串。
  // platform 参数决定行为（findOnPath 也认这个参数），在 macOS 上照常测；
  // 真 Windows 上跑的是同一个 platform 参数，但**夹具**得是真批处理——cmd.exe
  // 读不懂 #!/bin/sh。两条夹具记的是同一种账：HOME 一行、全部参数一行。
  const onRealWin = process.platform === "win32";
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "aic-fakecmd-"));
  const spaced = path.join(binDir, "bin dir (x86)");
  fs.mkdirSync(spaced, { recursive: true });
  const fake = path.join(spaced, "claude.cmd");
  if (onRealWin) {
    // 重定向写在前头：echo xxx>>file 会把 xxx 后面的空格也写进去，这是 cmd 的老坑
    fs.writeFileSync(
      fake,
      `@echo off\r\n>>"%HOME%\\claude-cli.log" echo %HOME%\r\n>>"%HOME%\\claude-cli.log" echo %*\r\n`
    );
  } else {
    fs.writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$HOME" "$@" >> "$HOME/claude-cli.log"\n`);
  }
  fs.chmodSync(fake, 0o755);
  const home = makeHome([]);
  const srvDir = path.join(binDir, "srv dir");
  fs.mkdirSync(srvDir, { recursive: true });
  const serverPath = path.join(srvDir, "server.mjs");
  fs.writeFileSync(serverPath, "");
  const realPath = process.env.PATH;
  process.env.PATH = `${spaced}${path.delimiter}${realPath}`;
  let said = "";
  try {
    const r = await quiet(() =>
      runAgents("install", { home, platform: "win32", serverPath, mcpLauncher: path.join(home, "mcp-launcher.bat"), yes: true, agents: ["claude-code"] })
    );
    said = r.lines.join("\n");
  } finally {
    process.env.PATH = realPath;
  }
  // 真 Windows 的批处理 echo 出来是 CRLF，按 LF 切之前先归一
  const lines = (readOr(path.join(home, "claude-cli.log")) || "").replace(/\r\n/g, "\n").split("\n").filter((l) => l !== "");
  // %* 那一行把参数原样记下，引号是我们加的——比对时把引号摘掉
  const withoutQuotes = lines.map((l) => l.replace(/"/g, ""));
  check("win32 的 .cmd shim 这条路真的跑起来了（不是退回直接编辑）", /claude mcp add 完成/.test(said), said.slice(-300));
  check(".cmd 子进程看到的也是我们给的 HOME", lines[0] === home, JSON.stringify(lines.slice(0, 3)));
  check(
    "带空格和括号的路径原样到达（引号是自己加的）",
    lines.includes(serverPath) || withoutQuotes.some((l) => l.includes(serverPath)),
    JSON.stringify(lines)
  );
  check("stderr 上没有 DEP0190 弃用警告（整条命令拼成字符串走的）", !/DEP0190/.test(said), said.slice(-200));
  fs.rmSync(binDir, { recursive: true, force: true });
}

// ------------------------------------------ 12. 探测必须有证据

console.log("\n\x1b[1m探测：没有证据就不算装着\x1b[0m");
{
  // 「探测到」的判据是「配置目录在」或「PATH 上有它的二进制」。跑测试这台机器上
  // 真装着的客户端在沙盒 home 下仍会被 PATH 认出来 —— 那是对的。不许发生的是
  // 两样证据都没有却报「装着」：那意味着安装器在给用户根本没有的软件建配置目录。
  const empty = path.join(os.tmpdir(), `aic-empty-${process.pid}-${Date.now()}`);
  const detected = buildAgents({ home: empty, platform: "linux", serverPath: SERVER_PATH, mcpLauncher: SERVER_PATH }).filter((a) => a.detected);
  const noEvidence = detected.filter((a) => !a.binOnPath);
  check("没有任何证据时不会认出客户端", noEvidence.length === 0, noEvidence.map((a) => a.id).join(",") || "none");
  check("探测本身不给不存在的客户端建目录", !fs.existsSync(empty), fs.existsSync(empty) ? fs.readdirSync(empty).join(",") : "什么都没建");
  // binOnPath 这个字段必须真的跟着 PATH 走，否则上面那条断言是空的
  const fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), "aic-onpath-"));
  fs.writeFileSync(path.join(fakeBin, "kimi"), "#!/bin/sh\n");
  fs.chmodSync(path.join(fakeBin, "kimi"), 0o755);
  const realPath = process.env.PATH;
  process.env.PATH = `${fakeBin}${path.delimiter}${realPath}`;
  const withBin = buildAgents({ home: empty, platform: "linux", serverPath: SERVER_PATH, mcpLauncher: SERVER_PATH }).find((a) => a.id === "kimi");
  process.env.PATH = realPath;
  const withoutBin = buildAgents({ home: empty, platform: "linux", serverPath: SERVER_PATH, mcpLauncher: SERVER_PATH }).find((a) => a.id === "kimi");
  check("PATH 上有二进制时 binOnPath 为真", withBin.binOnPath === true && withBin.detected === true);
  check("撤掉之后就为假（这个字段不是恒真的摆设）", withoutBin.binOnPath === false, `本机 PATH 上是不是真装着 kimi：${withoutBin.binOnPath}`);
  fs.rmSync(fakeBin, { recursive: true, force: true });
}

// ----------------------- 13. WorkBuddy AI（国际版）与国内版是两个独立目录

console.log("\n\x1b[1mWorkBuddy AI：与国内版互不串写\x1b[0m");
{
  // 两家是**同一份代码、只换数据目录**（国内版 .workbuddy、国际版 .workbuddy-ai）。
  // 这种「路径只差一个后缀」的客户端最容易出的错是串写：探测或落点写偏一半，
  // 用户在 A 里看不到条目、或者两边各躺一条死条目。所以落点、不串写、探测互不误判，
  // 三条都要焊住——国际版从 0.55.2 起才收录，正是没人替它守过的那一段。
  const cnRel = ".workbuddy/mcp.json";
  const aiRel = ".workbuddy-ai/mcp.json";
  const launcher = path.join(ROOT, "bin", "stagefinch.mjs");
  const home = makeHome([
    [cnRel, canonicalJson({ mcpServers: { keepme: { command: "keep" } } })],
    // 只要这个目录在，国际版就算装着（判据同 Trae / Qoder：认用户数据目录，不认 app bundle）
    [".workbuddy-ai/settings.json", "{}"],
  ]);

  const r = await quiet(() => runAgents("install", { ...opts(home), agents: ["workbuddy", "workbuddy-ai"] }));
  const ai = JSON.parse(fs.readFileSync(path.join(home, aiRel), "utf8"));
  const cn = JSON.parse(fs.readFileSync(path.join(home, cnRel), "utf8"));
  check("国际版写进 ~/.workbuddy-ai/mcp.json", ai.mcpServers?.["stagefinch"]?.command === launcher, JSON.stringify(ai));
  check(
    "国际版条目形状与国内版逐字相同（type/disabled 都带）",
    JSON.stringify(ai.mcpServers?.["stagefinch"]) ===
      JSON.stringify({ type: "stdio", command: launcher, args: [], disabled: false }),
    JSON.stringify(ai.mcpServers?.["stagefinch"])
  );
  check(
    "两家各写各的文件，国内版原有的键没被碰",
    cn.mcpServers?.["stagefinch"]?.command === launcher && cn.mcpServers?.keepme?.command === "keep",
    JSON.stringify(cn)
  );
  check(
    "两家都报装上了",
    r.value.installed.includes("workbuddy") && r.value.installed.includes("workbuddy-ai"),
    JSON.stringify(r.value)
  );

  // 探测：只装了其中一家的机器，不该被认成装了另一家
  const ids = (h) =>
    buildAgents({ home: h, platform: "linux", serverPath: SERVER_PATH, mcpLauncher: launcher })
      .filter((a) => a.detected)
      .map((a) => a.id);
  const cnOnly = ids(makeHome([[cnRel, "{}"]]));
  const aiOnly = ids(makeHome([[aiRel, "{}"]]));
  check("只有 ~/.workbuddy 时不认国际版", cnOnly.includes("workbuddy") && !cnOnly.includes("workbuddy-ai"), cnOnly.join(","));
  check("只有 ~/.workbuddy-ai 时不认国内版", aiOnly.includes("workbuddy-ai") && !aiOnly.includes("workbuddy"), aiOnly.join(","));

  // 卸载国际版只摘它自己那一份，国内版那条得原样留着
  await quiet(() => runAgents("uninstall", { ...opts(home), agents: ["workbuddy-ai"] }));
  const aiAfter = JSON.parse(fs.readFileSync(path.join(home, aiRel), "utf8"));
  const cnAfter = JSON.parse(fs.readFileSync(path.join(home, cnRel), "utf8"));
  check("卸载摘掉国际版那条", aiAfter.mcpServers?.["stagefinch"] === undefined, JSON.stringify(aiAfter));
  check("卸载没碰国内版那条", cnAfter.mcpServers?.["stagefinch"]?.command === launcher, JSON.stringify(cnAfter));
}

// --------------------------------------------------------------- P1-5: ~/.local/bin/stagefinch 受管 CLI 包装器
if (process.platform !== "win32") {
  console.log("\n\x1b[1mP1-5: ~/.local/bin/stagefinch 包装器安装、旧名清理与卸载\x1b[0m");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "sf-cli-wrap-"));
  SANDBOX_HOMES.push(home);
  fakeBrowserDir(home);
  const localBin = path.join(home, ".local", "bin");
  fs.mkdirSync(localBin, { recursive: true });
  const legacyWrapPath = path.join(localBin, "agent-in-chrome");
  const sfWrapPath = path.join(localBin, "stagefinch");

  const r1 = runInstaller(["--yes", "--no-agents"], home);
  check("P1-5: 全新安装只写入 ~/.local/bin/stagefinch（不写 agent-in-chrome）", r1.status === 0 && fs.existsSync(sfWrapPath) && !fs.existsSync(legacyWrapPath), r1.out.slice(-240));
  const content = fs.existsSync(sfWrapPath) ? fs.readFileSync(sfWrapPath, "utf8") : "";
  check("P1-5: 包装器含 # stagefinch-managed-cli 受管标记与可执行权限", content.includes("# stagefinch-managed-cli") && !content.includes("agent-in-chrome") && ((fs.statSync(sfWrapPath).mode & 0o111) !== 0), content);

  const chk = runInstaller(["--check"], home);
  check("P1-5: --check 检出受管 CLI 入口就绪", chk.out.includes(`CLI 入口: ${sfWrapPath}`), chk.out.slice(0, 400));

  fs.chmodSync(sfWrapPath, 0o644);
  const chkNoExec = runInstaller(["--check"], home);
  check("P1-5: --check 检出缺少可执行位", chkNoExec.out.includes("CLI 入口没有可执行位"), chkNoExec.out.slice(0, 400));
  fs.chmodSync(sfWrapPath, 0o755);

  // 升级清理：旧安装器写的受管 agent-in-chrome 包装器自动移除
  fs.writeFileSync(legacyWrapPath, "#!/bin/sh\n# agent-in-chrome-managed-cli\nexec node /old/bin.mjs \"$@\"\n");
  fs.chmodSync(legacyWrapPath, 0o755);
  const r2 = runInstaller(["--yes", "--no-agents"], home);
  check("P1-5: 升级安装自动清理旧版受管 ~/.local/bin/agent-in-chrome", r2.status === 0 && !fs.existsSync(legacyWrapPath) && fs.existsSync(sfWrapPath), r2.out.slice(-240));

  const un = runInstaller(["--uninstall"], home);
  check("P1-5: --uninstall 移除受管 stagefinch 包装器", un.status === 0 && !fs.existsSync(sfWrapPath), un.out.slice(-240));

  // 非受管文件（无标记）绝不覆盖也不删除
  fs.writeFileSync(sfWrapPath, "#!/bin/sh\necho custom-sf\n");
  fs.writeFileSync(legacyWrapPath, "#!/bin/sh\necho custom-legacy\n");
  runInstaller(["--yes", "--no-agents"], home);
  check("P1-5: 已存在用户自定义文件时不覆盖也不删旧名自定义脚本", fs.readFileSync(sfWrapPath, "utf8").includes("echo custom-sf") && fs.readFileSync(legacyWrapPath, "utf8").includes("echo custom-legacy"));
  runInstaller(["--uninstall"], home);
  check("P1-5: --uninstall 不删非受管文件", fs.existsSync(sfWrapPath) && fs.existsSync(legacyWrapPath));

  fs.rmSync(home, { recursive: true, force: true });
}

// --------------------------------------------------------------- Cursor & Windsurf + Skill 自动同步 + 商店优先引导
{
  console.log("\n\x1b[1mCursor & Windsurf：探测、注册、自检、卸载\x1b[0m");
  const home = makeHome([
    [".cursor/mcp.json", canonicalJson({ mcpServers: { other: { command: "echo", args: ["ok"] } } })],
    [".codeium/windsurf/mcp_config.json", canonicalJson({ mcpServers: { keep: { command: "echo", args: ["ok"] } } })],
  ]);
  const launcher = path.join(home, ".stagefinch", "runtime", "mcp-launcher.sh");
  fs.mkdirSync(path.dirname(launcher), { recursive: true });
  fs.writeFileSync(launcher, "#!/bin/sh\n");
  fs.chmodSync(launcher, 0o755);
  const o = { home, platform: "darwin", serverPath: SERVER_PATH, mcpLauncher: launcher, yes: true };
  const detected = buildAgents(o).filter((a) => a.detected).map((a) => a.id);
  check("认出 Cursor 与 Windsurf", detected.includes("cursor") && detected.includes("windsurf"), detected.join(","));

  const ins = await quiet(() => runAgents("install", { ...o, agents: ["cursor", "windsurf"] }));
  check("Cursor 与 Windsurf 均注册成功", ins.value.installed.includes("cursor") && ins.value.installed.includes("windsurf"), JSON.stringify(ins.value));
  const curCfg = JSON.parse(fs.readFileSync(path.join(home, ".cursor/mcp.json"), "utf8"));
  const wsCfg = JSON.parse(fs.readFileSync(path.join(home, ".codeium/windsurf/mcp_config.json"), "utf8"));
  check("Cursor 写入 launcher 且保留其他 server", curCfg.mcpServers?.["stagefinch"]?.command === launcher && !!curCfg.mcpServers?.other);
  check("Windsurf 写入 launcher 且保留其他 server", wsCfg.mcpServers?.["stagefinch"]?.command === launcher && !!wsCfg.mcpServers?.keep);

  await quiet(() => runAgents("uninstall", { ...o, agents: ["cursor", "windsurf"] }));
  const curAfter = JSON.parse(fs.readFileSync(path.join(home, ".cursor/mcp.json"), "utf8"));
  const wsAfter = JSON.parse(fs.readFileSync(path.join(home, ".codeium/windsurf/mcp_config.json"), "utf8"));
  check("卸载只摘 agent-in-chrome，不动其他 server", !curAfter.mcpServers?.["stagefinch"] && !!curAfter.mcpServers?.other && !wsAfter.mcpServers?.["stagefinch"] && !!wsAfter.mcpServers?.keep);
  fs.rmSync(home, { recursive: true, force: true });
}

if (process.platform !== "win32") {
  console.log("\n\x1b[1mSkill 自动链接到各客户端目录 + 商店优先引导\x1b[0m");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aic-skill-link-"));
  SANDBOX_HOMES.push(home);
  fakeBrowserDir(home);
  fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
  fs.mkdirSync(path.join(home, ".cursor"), { recursive: true });
  // 模拟一个非本安装器托管的用户自定义 skill 目录：安装必须跳过、卸载必须保留
  const customSkill = path.join(home, ".codex", "skills", "stagefinch");
  fs.mkdirSync(customSkill, { recursive: true });
  fs.writeFileSync(path.join(customSkill, "SKILL.md"), "custom-user-skill");
  // 模拟旧版安装器遗留的受管 agent-in-chrome 软链：升级安装时必须自动迁移清理
  const legacyTarget = path.join(home, ".agent-in-chrome", "skills", "agent-in-chrome");
  fs.mkdirSync(legacyTarget, { recursive: true });
  const legacyClaudeLink = path.join(home, ".claude", "skills", "agent-in-chrome");
  fs.mkdirSync(path.dirname(legacyClaudeLink), { recursive: true });
  fs.symlinkSync(legacyTarget, legacyClaudeLink, "dir");

  const r1 = runInstaller(["--yes"], home);
  const claudeLink = path.join(home, ".claude", "skills", "stagefinch");
  const cursorLink = path.join(home, ".cursor", "skills", "stagefinch");
  check("检测到 ~/.claude 与 ~/.cursor 时自动链接 stagefinch skill", r1.status === 0 && fs.lstatSync(claudeLink).isSymbolicLink() && fs.lstatSync(cursorLink).isSymbolicLink(), r1.out.slice(-400));
  check("升级安装自动清理旧版受管 agent-in-chrome 软链与旧资产目录", !fs.existsSync(legacyClaudeLink) && !fs.existsSync(legacyTarget), r1.out.slice(-400));
  check("未装 Chrome 扩展时安装引导指向 Chrome 应用商店", r1.out.includes("https://chromewebstore.google.com/detail/stagefinch/menddiogpdbejmgoeikokenecambioml"), r1.out.slice(-500));
  check("非本安装器托管的自定义 skill 绝不覆盖", fs.readFileSync(path.join(customSkill, "SKILL.md"), "utf8") === "custom-user-skill");

  // 模拟商店版扩展已装入 Default profile
  const chromeBase =
    process.platform === "darwin"
      ? path.join(home, "Library", "Application Support", "Google", "Chrome")
      : path.join(home, ".config", "google-chrome");
  fs.mkdirSync(path.join(chromeBase, "Default", "Extensions", "menddiogpdbejmgoeikokenecambioml", "0.57.0_0"), { recursive: true });
  // 模拟卸载本地开发版后 Chrome 在 Secure Preferences 里留下的空对象残壳 {}，不应误报重复
  fs.writeFileSync(
    path.join(chromeBase, "Default", "Secure Preferences"),
    JSON.stringify({ extensions: { settings: { eknmigackgheebnojadpjepdoebpfnil: {} } } })
  );
  fs.writeFileSync(path.join(chromeBase, "Default", "Preferences"), "{}");
  const r2 = runInstaller(["--yes", "--no-agents"], home);
  check("检测到商店版扩展时安装器直接报已就位且不误报空残壳", r2.out.includes("Chrome 已装载商店版扩展") && !r2.out.includes("检测到本地开发版扩展同时存在"), r2.out.slice(0, 600));

  const un = runInstaller(["--uninstall"], home);
  check("卸载移除托管 skill 链接且保留用户自定义 skill", un.status === 0 && !fs.existsSync(claudeLink) && !fs.existsSync(cursorLink) && fs.readFileSync(path.join(customSkill, "SKILL.md"), "utf8") === "custom-user-skill", un.out.slice(-400));
  fs.rmSync(home, { recursive: true, force: true });
}

if (process.platform !== "win32") {
  console.log("\n\x1b[1mP1 回归：--no-agents 与 --agents=<id> 严格隔离 skill 链接，同时仍刷新既有受管副本\x1b[0m");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "sf-noagents-skill-"));
  SANDBOX_HOMES.push(home);
  fakeBrowserDir(home);
  fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
  fs.mkdirSync(path.join(home, ".cursor"), { recursive: true });
  fs.mkdirSync(path.join(home, ".agents"), { recursive: true });
  const origClaudeJson = canonicalJson({ mcpServers: { keep: { command: "echo", args: ["ok"] } } });
  fs.writeFileSync(path.join(home, ".claude.json"), origClaudeJson);

  // 1. --yes --no-agents：不动 ~/.claude.json，也不在 ~/.claude / ~/.cursor / ~/.agents 下新建任何 skill 链接
  const rNoAgents = runInstaller(["--yes", "--no-agents"], home);
  check("--no-agents 安装退出码 0 且本地 ~/.stagefinch/skills/stagefinch 已安装", rNoAgents.status === 0 && fs.existsSync(path.join(home, ".stagefinch", "skills", "stagefinch", "SKILL.md")), rNoAgents.out.slice(-400));
  check("--no-agents 不改动 ~/.claude.json", fs.readFileSync(path.join(home, ".claude.json"), "utf8") === origClaudeJson);
  check(
    "--no-agents 不在 ~/.claude、~/.cursor、~/.agents 下新建 skill 软链",
    !fs.existsSync(path.join(home, ".claude", "skills", "stagefinch")) &&
      !fs.existsSync(path.join(home, ".cursor", "skills", "stagefinch")) &&
      !fs.existsSync(path.join(home, ".agents", "skills", "stagefinch")),
    rNoAgents.out.slice(-400)
  );

  // 2. --yes --agents=cursor：只链接 Cursor，不动 Claude Code / ~/.agents / ~/.claude.json
  const rCursorOnly = runInstaller(["--yes", "--agents=cursor"], home);
  check("--agents=cursor 仅创建 ~/.cursor/skills/stagefinch 软链", rCursorOnly.status === 0 && fs.lstatSync(path.join(home, ".cursor", "skills", "stagefinch")).isSymbolicLink(), rCursorOnly.out.slice(-400));
  check(
    "--agents=cursor 不在 ~/.claude 或 ~/.agents 下新建 skill 链接且不动 ~/.claude.json",
    !fs.existsSync(path.join(home, ".claude", "skills", "stagefinch")) &&
      !fs.existsSync(path.join(home, ".agents", "skills", "stagefinch")) &&
      fs.readFileSync(path.join(home, ".claude.json"), "utf8") === origClaudeJson
  );

  // 3. 既有受管 skill 副本（如 Windows auto-update）在 --no-agents 下仍会被刷新，但未链接的 ~/.agents 仍不被新建
  const managedCopy = path.join(home, ".claude", "skills", "stagefinch");
  fs.mkdirSync(managedCopy, { recursive: true });
  fs.writeFileSync(path.join(managedCopy, ".stagefinch-managed-skill"), "managed by stagefinch installer\n");
  fs.writeFileSync(path.join(managedCopy, "SKILL.md"), "stale-skill-content");
  const rRefresh = runInstaller(["--yes", "--no-agents"], home);
  const refreshedSkill = fs.readFileSync(path.join(managedCopy, "SKILL.md"), "utf8");
  check(
    "--no-agents 仍刷新已存在的受管 skill 副本/软链（保障 auto-update），且不新建 ~/.agents 链接与不动 ~/.claude.json",
    rRefresh.status === 0 &&
      refreshedSkill !== "stale-skill-content" &&
      refreshedSkill.includes("stagefinch") &&
      !fs.existsSync(path.join(home, ".agents", "skills", "stagefinch")) &&
      fs.readFileSync(path.join(home, ".claude.json"), "utf8") === origClaudeJson,
    rRefresh.out.slice(-400)
  );
  fs.rmSync(home, { recursive: true, force: true });
}

{
  console.log("\n\x1b[1m升级迁移：旧键 agent-in-chrome 自动迁为 stagefinch 且不留双份\x1b[0m");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aic-migrate-key-"));
  SANDBOX_HOMES.push(home);
  const o = opts(home);
  fs.mkdirSync(path.join(home, ".cursor"), { recursive: true });
  fs.writeFileSync(
    path.join(home, ".cursor", "mcp.json"),
    canonicalJson({ mcpServers: { "agent-in-chrome": { command: "/old/launcher.sh", args: [] }, keep: { command: "keep" } } })
  );
  fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
  fs.writeFileSync(
    path.join(home, ".codex", "config.toml"),
    `# 由 agent-in-chrome 安装器管理（卸载：npx stagefinch uninstall）\n[mcp_servers.agent-in-chrome]\ncommand = "node"\nargs = ["/old/server.mjs"]\n\n[mcp_servers.other]\ncommand = "other"\n`
  );

  await quiet(() => runAgents("install", { ...o, agents: ["cursor", "codex"] }));
  const curAfter = JSON.parse(fs.readFileSync(path.join(home, ".cursor", "mcp.json"), "utf8"));
  const codexAfter = fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8");
  check("Cursor 升级后旧键 agent-in-chrome 自动清理且写入 stagefinch（不留双份）", !curAfter.mcpServers["agent-in-chrome"] && !!curAfter.mcpServers.stagefinch && !!curAfter.mcpServers.keep, JSON.stringify(curAfter));
  check("Codex 升级后旧表 [mcp_servers.agent-in-chrome] 与旧注释自动替换为 [mcp_servers.stagefinch]", !codexAfter.includes("[mcp_servers.agent-in-chrome]") && !codexAfter.includes("# 由 agent-in-chrome") && codexAfter.includes("[mcp_servers.stagefinch]") && codexAfter.includes("[mcp_servers.other]"), codexAfter);
  fs.rmSync(home, { recursive: true, force: true });
}

// --------------------------------------------- S3 架构守卫：干净 HOME 双模式安装同步冒烟
console.log("\n\x1b[1mS3: 干净 HOME 安装器递归同步 extension/sw/* 与 mcp/* 并通过双模式冒烟\x1b[0m");
{
  const { spawnSync } = await import("node:child_process");
  const { pathToFileURL } = await import("node:url");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aic-s3-home-"));
  SANDBOX_HOMES.push(home);
  const chromeBase =
    process.platform === "darwin"
      ? path.join(home, "Library", "Application Support", "Google", "Chrome")
      : path.join(home, ".config", "google-chrome");
  fs.mkdirSync(chromeBase, { recursive: true });
  const rt = path.join(home, ".stagefinch", "runtime");
  const inst = runInstaller(["--yes", "--no-agents"], home);
  check("S3: 干净 HOME 安装退出码 0", inst.status === 0, inst.out.slice(-400));

  // 1. 所有拆分后的 extension/sw/*.js 与 mcp/*.mjs 均已同步到运行时目录
  const swMods = fs.readdirSync(path.join(ROOT, "extension", "sw")).filter((f) => f.endsWith(".js")).sort();
  const missingSw = swMods.filter((f) => !fs.existsSync(path.join(rt, "extension", "sw", f)));
  check("S3: 运行时完整同步全部 extension/sw/*.js 子模块", swMods.length >= 10 && missingSw.length === 0, missingSw.join(", "));
  const mcpMods = ["server.mjs", "bridge-owner-peer.mjs", "file-guards.mjs", "secret-gates.mjs", "batch.mjs", "tools-schema.mjs", "token.mjs", "config.mjs", "env.mjs", "i18n.mjs"];
  const missingMcp = mcpMods.filter((f) => !fs.existsSync(path.join(rt, f)));
  check("S3: 运行时完整同步全部拆分后的 mcp/*.mjs 子模块", missingMcp.length === 0, missingMcp.join(", "));

  // 2. 在安装后的运行时目录下，原生 ESM import(extension/sw.js) 冒烟（CLI/headless 工具层加载路径）
  const swProbe = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
      const noop = () => ({ addListener() {}, removeListener() {} });
      globalThis.chrome = {
        runtime: { id: "s3-rt", onStartup: noop(), onInstalled: noop(), onMessage: noop(), connectNative: () => ({ onMessage: noop(), onDisconnect: noop(), postMessage() {}, disconnect() {} }), getURL: (p) => "chrome-extension://s3-rt/" + p },
        alarms: { onAlarm: noop(), create() {}, clear() {} },
        debugger: { onDetach: noop(), onEvent: noop() },
        tabs: { onActivated: noop(), onRemoved: noop(), onCreated: noop(), onUpdated: noop(), query: async () => [] },
        tabGroups: { onRemoved: noop(), query: async () => [] },
        windows: { onFocusChanged: noop(), getAll: async () => [] },
        storage: { session: { get: async () => ({}), set: async () => {} }, local: { get: async () => ({}), set: async () => {}, remove: async () => {} }, sync: { get: async () => ({}), set: async () => {} }, onChanged: noop() },
        action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
      };
      await import(${JSON.stringify(pathToFileURL(path.join(rt, "extension", "sw.js")).href)});
      console.log("RT_SW_OK");
      `,
    ],
    { encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home } }
  );
  check(
    "S3: 已安装运行时的 extension/sw.js 静态 ESM 模块图可独立导入且无 MODULE_TYPELESS_PACKAGE_JSON 告警",
    swProbe.status === 0 && swProbe.stdout.includes("RT_SW_OK") && !swProbe.stderr.includes("MODULE_TYPELESS_PACKAGE_JSON"),
    swProbe.stderr.slice(0, 300)
  );

  // 3. 双模式 MCP stdio 冒烟：桌面模式与 STAGEFINCH_LAUNCH=1 CLI 模式均能完成 initialize + tools/list
  const smokeMcp = (extraEnv) => {
    const req =
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "s3-smoke", version: "1" } } }) +
      "\n" +
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) +
      "\n";
    const r = spawnSync(process.execPath, [path.join(rt, "server.mjs")], {
      input: req,
      encoding: "utf8",
      timeout: 8000,
      env: { ...process.env, HOME: home, USERPROFILE: home, STAGEFINCH_NO_UPDATE_NOTIFIER: "1", STAGEFINCH_TRACE: "off", ...extraEnv },
    });
    const frames = String(r.stdout || "").trim().split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    const init = frames.find((f) => f.id === 1);
    const list = frames.find((f) => f.id === 2);
    return { initOk: init?.result?.serverInfo?.name === "stagefinch", toolCount: (list?.result?.tools || []).length, stderr: String(r.stderr || "").slice(0, 200) };
  };
  const desk = smokeMcp({ STAGEFINCH_SOCK: path.join(home, "desk.sock") });
  const cli = smokeMcp({ STAGEFINCH_LAUNCH: "1", STAGEFINCH_SOCK: path.join(home, "cli.sock") });
  check("S3: 干净 HOME 运行时桌面模式 MCP initialize + tools/list 冒烟通过", desk.initOk && desk.toolCount >= 35, JSON.stringify(desk));
  check("S3: 干净 HOME 运行时 CLI(LAUNCH=1) 模式 MCP initialize + tools/list 冒烟通过", cli.initOk && cli.toolCount === desk.toolCount, JSON.stringify(cli));

  fs.rmSync(home, { recursive: true, force: true });
}

// --------------------------------------------- S4: 全新干净 HOME 零旧品牌残留审计 + 完整迁移矩阵（D1/D2/D3）
if (process.platform !== "win32") {
  const LEGACY_RE = /agent-in-chrome|agent_in_chrome|org\.liangai|aic-fg|aic-cli|aic-borrowed/i;
  const walkAll = (rootDir) => {
    const out = [];
    const walk = (d) => {
      let ents;
      try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        const p = path.join(d, e.name);
        const rel = path.relative(rootDir, p).split(path.sep).join("/");
        out.push({ abs: p, rel, isLink: e.isSymbolicLink(), isDir: e.isDirectory(), isFile: e.isFile() });
        if (e.isDirectory() && !e.isSymbolicLink()) walk(p);
      }
    };
    walk(rootDir);
    return out;
  };
  const nmhDirOf = (home) =>
    process.platform === "darwin"
      ? path.join(home, "Library", "Application Support", "Google", "Chrome", "NativeMessagingHosts")
      : path.join(home, ".config", "google-chrome", "NativeMessagingHosts");
  const chromeBaseOf = (home) =>
    process.platform === "darwin"
      ? path.join(home, "Library", "Application Support", "Google", "Chrome")
      : path.join(home, ".config", "google-chrome");

  console.log("\n\x1b[1mS4a: 全新干净 HOME 安装零字节旧品牌残留审计\x1b[0m");
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "sf-fresh-audit-"));
    SANDBOX_HOMES.push(home);
    fakeBrowserDir(home);
    // 模拟已安装 Chrome 应用商店版扩展，让 --check 能走完 100% 全绿路径（退出码 0）
    const freshExtDir = path.join(chromeBaseOf(home), "Default", "Extensions", "menddiogpdbejmgoeikokenecambioml", "0.63.0_0");
    fs.mkdirSync(freshExtDir, { recursive: true });
    fs.writeFileSync(path.join(chromeBaseOf(home), "Default", "Preferences"), "{}");
    fs.mkdirSync(path.join(home, ".local", "bin"), { recursive: true });
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.mkdirSync(path.join(home, ".cursor"), { recursive: true });
    fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
    fs.writeFileSync(path.join(home, ".cursor", "mcp.json"), "{}\n");
    fs.writeFileSync(path.join(home, ".codex", "config.toml"), "");

    const inst = runInstaller(["--yes"], home);
    check("S4a: 全新 HOME 安装退出码 0", inst.status === 0, inst.out.slice(-400));
    const chk = runInstaller(["--check"], home);
    check("S4a: 全新 HOME --check 退出码 0", chk.status === 0, chk.out);
    for (const fmt of ["json", "toml", "claude-cli"]) {
      const pc = runInstaller(["--check", `--print-config=${fmt}`], home);
      check(`S4a: --print-config=${fmt} 零旧品牌串`, pc.status === 0 && !LEGACY_RE.test(pc.out), pc.out.slice(0, 200));
    }

    const nmhDir = nmhDirOf(home);
    check("S4a: NativeMessagingHosts 只写 dev.stagefinch.host.json，绝不写 org.liangai.agent_in_chrome.json", fs.existsSync(path.join(nmhDir, "dev.stagefinch.host.json")) && !fs.existsSync(path.join(nmhDir, "org.liangai.agent_in_chrome.json")), fs.readdirSync(nmhDir).join(", "));
    check("S4a: ~/.agent-in-chrome 不存在", !fs.existsSync(path.join(home, ".agent-in-chrome")));
    check("S4a: ~/.local/bin 只写 stagefinch，不写 agent-in-chrome", fs.existsSync(path.join(home, ".local", "bin", "stagefinch")) && !fs.existsSync(path.join(home, ".local", "bin", "agent-in-chrome")));

    const entries = walkAll(home);
    const badNames = entries.filter((e) => LEGACY_RE.test(e.rel)).map((e) => e.rel);
    check("S4a: 整个 HOME 树下 0 个文件名/目录名含旧品牌词", badNames.length === 0, badNames.join(", "));

    // 扫描所有生成态配置/清单/启动器/包装器/数据文件的内容（排除运行时源码 .mjs/.js 与 skill 文档）
    const isGeneratedArtifact = (rel) => {
      if (rel.startsWith(".stagefinch/runtime/")) {
        return rel.endsWith(".sh") || rel.endsWith(".bat") || rel.endsWith(".json");
      }
      if (rel.startsWith(".stagefinch/extension/") || rel.startsWith(".stagefinch/skills/") || rel.startsWith(".stagefinch/commands/")) return false;
      return true;
    };
    const badContents = [];
    for (const e of entries) {
      if (!e.isFile || e.isLink || !isGeneratedArtifact(e.rel)) continue;
      const text = fs.readFileSync(e.abs, "utf8");
      if (LEGACY_RE.test(text)) badContents.push(`${e.rel}: ${text.match(LEGACY_RE)?.[0]}`);
    }
    check("S4a: 所有生成态配置/NMH 清单/启动器/包装器/客户端配置内容 0 字节旧品牌残留", badContents.length === 0, badContents.join(" | "));
    fs.rmSync(home, { recursive: true, force: true });
  }

  console.log("\n\x1b[1mS4b: 存量用户完整升级迁移矩阵（D1/D2/D3/幂等/卸载）\x1b[0m");
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "sf-legacy-mig-"));
    SANDBOX_HOMES.push(home);
    fakeBrowserDir(home);
    const legacyDir = path.join(home, ".agent-in-chrome");
    const legacyRt = path.join(legacyDir, "agent-in-chrome");
    const legacyProfile = path.join(legacyRt, "cli-profile");
    fs.mkdirSync(path.join(legacyDir, "cookies"), { recursive: true });
    fs.mkdirSync(path.join(legacyDir, "screenshots"), { recursive: true });
    fs.mkdirSync(path.join(legacyDir, "traces"), { recursive: true });
    fs.mkdirSync(path.join(legacyDir, "skills", "stagefinch"), { recursive: true });
    fs.mkdirSync(path.join(legacyDir, "skills", "agent-in-chrome"), { recursive: true });
    fs.mkdirSync(path.join(legacyDir, "backups"), { recursive: true });
    fs.mkdirSync(path.join(legacyProfile, "Default"), { recursive: true });

    const TOKEN_VAL = "a".repeat(64);
    const CFG_VAL = JSON.stringify({ disabledTools: ["browser_eval"] }, null, 2) + "\n";
    fs.writeFileSync(path.join(legacyDir, "token"), TOKEN_VAL, { mode: 0o600 });
    fs.writeFileSync(path.join(legacyDir, "config.json"), CFG_VAL, { mode: 0o600 });
    fs.writeFileSync(path.join(legacyDir, "cookies", "site.json"), '{"ok":1}');
    fs.writeFileSync(path.join(legacyDir, "screenshots", "shot.png"), "PNGDATA");
    fs.writeFileSync(path.join(legacyDir, "traces", "s1.jsonl"), '{"t":1}\n');
    fs.writeFileSync(path.join(legacyDir, "backups", "user-note.txt"), "用户自建文件绝不能删");
    fs.writeFileSync(path.join(legacyRt, "server.mjs"), 'const VERSION = "0.62.0";\n');
    fs.writeFileSync(path.join(legacyRt, "mcp-launcher.sh"), "#!/bin/sh\n");
    fs.writeFileSync(path.join(legacyProfile, "Default", "Cookies"), "SQLITE_COOKIES");
    fs.writeFileSync(path.join(legacyProfile, "aic-cli-browser.json"), JSON.stringify({ pid: 999999, profileDir: legacyProfile }));
    fs.writeFileSync(path.join(legacyProfile, "aic-cli-session-state.json"), '{"s":1}');
    fs.writeFileSync(path.join(legacyProfile, "aic-borrowed-cookies.json"), '[{"name":"sid"}]');

    // 旧 NMH 清单 + 模拟旧版扩展（sw.js 尚未含 dev.stagefinch.host）
    const nmhDir = nmhDirOf(home);
    fs.mkdirSync(nmhDir, { recursive: true });
    const oldNmh = path.join(nmhDir, "org.liangai.agent_in_chrome.json");
    const newNmh = path.join(nmhDir, "dev.stagefinch.host.json");
    fs.writeFileSync(oldNmh, JSON.stringify({ name: "org.liangai.agent_in_chrome", path: path.join(legacyRt, "native-host-launcher.sh"), type: "stdio", allowed_origins: [] }));
    const extVerDir = path.join(chromeBaseOf(home), "Default", "Extensions", "menddiogpdbejmgoeikokenecambioml", "0.62.0_0");
    fs.mkdirSync(extVerDir, { recursive: true });
    fs.writeFileSync(path.join(chromeBaseOf(home), "Default", "Preferences"), "{}");
    fs.writeFileSync(path.join(extVerDir, "sw.js"), 'const HOST_NAME = "org.liangai.agent_in_chrome";\n');

    // 旧受管 CLI 包装器
    fs.mkdirSync(path.join(home, ".local", "bin"), { recursive: true });
    fs.writeFileSync(path.join(home, ".local", "bin", "agent-in-chrome"), "#!/bin/sh\n# agent-in-chrome-managed-cli\nexec node /old\n");
    fs.writeFileSync(path.join(home, ".local", "bin", "stagefinch"), "#!/bin/sh\n# agent-in-chrome-managed-cli\nexec node /old\n");

    // 旧 skill 软链（指向 ~/.agent-in-chrome/skills/*）
    fs.mkdirSync(path.join(home, ".claude", "skills"), { recursive: true });
    fs.symlinkSync(path.join(legacyDir, "skills", "stagefinch"), path.join(home, ".claude", "skills", "stagefinch"), "dir");
    fs.symlinkSync(path.join(legacyDir, "skills", "agent-in-chrome"), path.join(home, ".claude", "skills", "agent-in-chrome"), "dir");

    // 旧客户端 MCP 配置（指向 ~/.agent-in-chrome/agent-in-chrome/...）
    fs.mkdirSync(path.join(home, ".cursor"), { recursive: true });
    fs.writeFileSync(path.join(home, ".cursor", "mcp.json"), canonicalJson({ mcpServers: { stagefinch: { command: path.join(legacyRt, "mcp-launcher.sh"), args: [] } } }));
    fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
    fs.writeFileSync(path.join(home, ".codex", "config.toml"), `# 由 stagefinch 安装器管理\n[mcp_servers.stagefinch]\ncommand = "node"\nargs = ["${path.join(legacyRt, "server.mjs")}"]\n`);

    const r1 = runInstaller(["--yes"], home);
    const newDir = path.join(home, ".stagefinch");
    const newRt = path.join(newDir, "runtime");
    const newProfile = path.join(newDir, "cli-profile");

    check("S4b: 存量迁移安装退出码 0", r1.status === 0, r1.out.slice(-500));
    check("S4b: token 原样迁移且 0600 权限保留", fs.readFileSync(path.join(newDir, "token"), "utf8") === TOKEN_VAL && (fs.statSync(path.join(newDir, "token")).mode & 0o777) === 0o600);
    check("S4b: config.json / cookies / screenshots / traces 全部迁入 ~/.stagefinch", fs.readFileSync(path.join(newDir, "config.json"), "utf8") === CFG_VAL && fs.existsSync(path.join(newDir, "cookies", "site.json")) && fs.existsSync(path.join(newDir, "screenshots", "shot.png")) && fs.existsSync(path.join(newDir, "traces", "s1.jsonl")));
    const migratedRec = JSON.parse(fs.readFileSync(path.join(newProfile, "stagefinch-cli-browser.json"), "utf8"));
    check("S4b: cli-profile 迁至 ~/.stagefinch/cli-profile，状态文件改名且 profileDir 已重写", fs.existsSync(path.join(newProfile, "Default", "Cookies")) && migratedRec.profileDir === newProfile && fs.existsSync(path.join(newProfile, "stagefinch-cli-session-state.json")) && fs.existsSync(path.join(newProfile, "stagefinch-borrowed-cookies.json")), JSON.stringify(migratedRec));
    check("S4b: D3 非受管用户文件 ~/.agent-in-chrome/backups/user-note.txt 完整保留且输出提醒", fs.readFileSync(path.join(legacyDir, "backups", "user-note.txt"), "utf8") === "用户自建文件绝不能删" && r1.out.includes("非 Stagefinch 托管"), r1.out.slice(-400));
    check("S4b: D3 已知托管旧文件（token/agent-in-chrome/skills）已从 ~/.agent-in-chrome 清理", !fs.existsSync(path.join(legacyDir, "token")) && !fs.existsSync(legacyRt) && !fs.existsSync(path.join(legacyDir, "skills")));
    check("S4b: ~/.claude/skills/stagefinch 从旧 ~/.agent-in-chrome 软链自动重指至 ~/.stagefinch/skills/stagefinch", fs.readlinkSync(path.join(home, ".claude", "skills", "stagefinch")) === path.join(newDir, "skills", "stagefinch") && !fs.existsSync(path.join(home, ".claude", "skills", "agent-in-chrome")));
    check("S4b: ~/.local/bin/agent-in-chrome 已清理，stagefinch 已升级为新标记", !fs.existsSync(path.join(home, ".local", "bin", "agent-in-chrome")) && fs.readFileSync(path.join(home, ".local", "bin", "stagefinch"), "utf8").includes("# stagefinch-managed-cli"));

    // D1 校验：旧扩展尚未更新 → 保留并更新 org.liangai.agent_in_chrome.json 指向 ~/.stagefinch/runtime
    const oldNmhObj = JSON.parse(fs.readFileSync(oldNmh, "utf8"));
    const newNmhObj = JSON.parse(fs.readFileSync(newNmh, "utf8"));
    check("S4b: D1 旧版扩展未升级时保留并更新 org.liangai.agent_in_chrome.json 指向新 runtime，与 dev.stagefinch.host.json 并存", newNmhObj.name === "dev.stagefinch.host" && newNmhObj.path === path.join(newRt, "native-host-launcher.sh") && oldNmhObj.name === "org.liangai.agent_in_chrome" && oldNmhObj.path === path.join(newRt, "native-host-launcher.sh"), JSON.stringify({ oldNmhObj, newNmhObj }));

    // D1 校验：扩展更新到含 dev.stagefinch.host 后再跑安装 → 自动清除 org.liangai.agent_in_chrome.json
    fs.writeFileSync(path.join(extVerDir, "sw.js"), 'const HOST_NAME = "dev.stagefinch.host";\n');
    const r2 = runInstaller(["--yes", "--no-agents"], home);
    check("S4b: D1 扩展已升级支持 dev.stagefinch.host 后，重装自动清理旧 org.liangai.agent_in_chrome.json", r2.status === 0 && fs.existsSync(newNmh) && !fs.existsSync(oldNmh), fs.readdirSync(nmhDir).join(", "));

    // --uninstall 同时移除新旧两份 NMH 清单
    fs.writeFileSync(oldNmh, JSON.stringify(oldNmhObj));
    const un = runInstaller(["--uninstall"], home);
    check("S4b: --uninstall 同时移除 dev.stagefinch.host.json 与旧 org.liangai.agent_in_chrome.json", un.status === 0 && !fs.existsSync(newNmh) && !fs.existsSync(oldNmh), fs.readdirSync(nmhDir).join(", "));

    fs.rmSync(home, { recursive: true, force: true });
  }

  console.log("\n\x1b[1mS4c: D2 --no-agents 仅重指旧路径客户端 + 幂等/部分迁移不覆盖\x1b[0m");
  {
    // D2：--no-agents 下，已注册旧路径的 Cursor/Codex 必须被重指，但未注册的 Kimi 绝不新增
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "sf-d2-noagents-"));
    SANDBOX_HOMES.push(home);
    fakeBrowserDir(home);
    const legacyDir = path.join(home, ".agent-in-chrome");
    const legacyRt = path.join(legacyDir, "agent-in-chrome");
    fs.mkdirSync(legacyRt, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, "token"), "b".repeat(64), { mode: 0o600 });
    fs.writeFileSync(path.join(legacyRt, "server.mjs"), 'const VERSION = "0.62.0";\n');

    fs.mkdirSync(path.join(home, ".cursor"), { recursive: true });
    fs.writeFileSync(path.join(home, ".cursor", "mcp.json"), canonicalJson({ mcpServers: { stagefinch: { command: path.join(legacyRt, "mcp-launcher.sh"), args: [] }, other: { command: "echo" } } }));
    fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
    fs.writeFileSync(path.join(home, ".codex", "config.toml"), `[mcp_servers.stagefinch]\ncommand = "node"\nargs = ["${path.join(legacyRt, "server.mjs")}"]\n`);
    fs.mkdirSync(path.join(home, ".kimi"), { recursive: true });
    fs.writeFileSync(path.join(home, ".kimi", "mcp.json"), canonicalJson({ mcpServers: { unrelated: { command: "echo" } } }));

    const r = runInstaller(["--yes", "--no-agents"], home);
    const newRt = path.join(home, ".stagefinch", "runtime");
    const cur = JSON.parse(fs.readFileSync(path.join(home, ".cursor", "mcp.json"), "utf8"));
    const codex = fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8");
    const kimi = JSON.parse(fs.readFileSync(path.join(home, ".kimi", "mcp.json"), "utf8"));
    check("S4c: D2 --no-agents 迁移退出码 0", r.status === 0, r.out.slice(-400));
    check("S4c: D2 已指向旧路径的 Cursor 被原地重指到 ~/.stagefinch/runtime", cur.mcpServers?.stagefinch?.command === path.join(newRt, "mcp-launcher.sh") && !!cur.mcpServers?.other, JSON.stringify(cur));
    check("S4c: D2 已指向旧路径的 Codex 被原地重指到 ~/.stagefinch/runtime", codex.includes(path.join(newRt, "server.mjs")) && !codex.includes(".agent-in-chrome"), codex);
    check("S4c: D2 未注册的 Kimi 在 --no-agents 下绝不被新增注册", !kimi.mcpServers?.stagefinch && !!kimi.mcpServers?.unrelated, JSON.stringify(kimi));
    check("S4c: 纯受管旧目录迁空后 ~/.agent-in-chrome 自动 rmdir 干净", !fs.existsSync(legacyDir));

    // 部分迁移幂等：新旧并存时，已有 ~/.stagefinch/token 绝不被旧 token 覆盖
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, "token"), "old-token-must-not-overwrite", { mode: 0o600 });
    fs.writeFileSync(path.join(home, ".stagefinch", "token"), "new-token-keep-me", { mode: 0o600 });
    const r2 = runInstaller(["--yes", "--no-agents"], home);
    check("S4c: 新旧并存重跑幂等：保留已有 ~/.stagefinch/token 不覆盖，且空旧目录清净", r2.status === 0 && fs.readFileSync(path.join(home, ".stagefinch", "token"), "utf8") === "new-token-keep-me" && !fs.existsSync(legacyDir), r2.out.slice(-300));

    // P1 回归守卫：serverProcs 回退匹配带前导点的 .stagefinch/runtime/server.mjs（符号链接 HOME 场景）
    const sp = install.serverProcs(
      {
        procs: [
          { pid: 101, cmd: "node /private/var/folders/x/.stagefinch/runtime/server.mjs" },
          { pid: 102, cmd: "node /Users/u/.agent-in-chrome/agent-in-chrome/server.mjs" },
          { pid: 103, cmd: "node /opt/weixinpay/dist/mcp-server.mjs" },
        ],
        err: null,
      },
      "/var/folders/x/.stagefinch/runtime/server.mjs"
    );
    check(
      "S4c: serverProcs 命中带前导点的 /.stagefinch/runtime/server.mjs（即使 serverPath 与实路径不同）且不误伤第三方",
      sp.kind === "found" && JSON.stringify(sp.procs.map((p) => p.pid)) === "[101,102]",
      JSON.stringify(sp)
    );

    // P1 回归守卫：package.json files 显式排除编译产物 stagefinch-fg 与 launcher.sh，绝不打进 npm tarball
    const pkgFiles = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).files || [];
    check(
      "S4c: package.json files 排除 native-host/mac-foreground/stagefinch-fg 与 native-host/launcher.sh",
      pkgFiles.includes("!native-host/mac-foreground/stagefinch-fg") && pkgFiles.includes("!native-host/launcher.sh"),
      JSON.stringify(pkgFiles.filter((f) => f.includes("native-host")))
    );

    fs.rmSync(home, { recursive: true, force: true });
  }
}

// --------------------------------------------------------------- Phase-2: 双语 EN/ZH、未收录客户端提示与本地解压扩展状态
if (process.platform !== "win32") {
  console.log("\n\x1b[1mPhase-2: EN/ZH 双语 CLI（EN 零中文泄漏）+ 本地解压扩展 ok + 0 内置客户端告警\x1b[0m");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "sf-i18n-cli-"));
  SANDBOX_HOMES.push(home);
  const chromeBase = fakeBrowserDir(home);
  // 模拟离线/国内用户通过「加载已解压」安装本地扩展
  const defDir = path.join(chromeBase, "Default");
  fs.mkdirSync(defDir, { recursive: true });
  fs.writeFileSync(path.join(defDir, "Preferences"), "{}");
  fs.writeFileSync(
    path.join(defDir, "Secure Preferences"),
    JSON.stringify({
      extensions: {
        settings: {
          eknmigackgheebnojadpjepdoebpfnil: { location: 4, path: path.join(home, ".stagefinch", "extension") },
        },
      },
    })
  );

  const CJK_RE = /[\u4e00-\u9fff]/;

  // 1. STAGEFINCH_LANG=en 全程零中文泄漏（install --no-agents / check / check --json / uninstall）
  const enInstall = runInstaller(["--yes", "--no-agents", "--lang=en"], home, { STAGEFINCH_LANG: "en", LANG: "en_US.UTF-8" });
  check("EN install --yes --no-agents 退出码 0", enInstall.status === 0, enInstall.out.slice(-400));
  check("EN install 输出零中文字符", !CJK_RE.test(enInstall.out), enInstall.out.match(/.*[\u4e00-\u9fff].*/)?.[0] || "");
  check("EN install 本地解压扩展报 ok（✓），不再用吓人告警", /✓.*unpacked extension loaded/i.test(enInstall.out), enInstall.out.slice(0, 600));
  check(
    "EN install 通用未收录片段同时给出 GUI launcher 与 CLI/npx 写法",
    enInstall.out.includes("mcp-launcher.sh") && enInstall.out.includes("npx -y stagefinch serve"),
    enInstall.out.slice(-500)
  );

  // 2. check 在 0 个内置客户端注册时给出明确提示/告警（人类输出 + --json）
  const enCheck = runInstaller(["--check", "--lang=en"], home, { STAGEFINCH_LANG: "en", LANG: "en_US.UTF-8" });
  check("EN check 输出零中文字符", !CJK_RE.test(enCheck.out), enCheck.out.match(/.*[\u4e00-\u9fff].*/)?.[0] || "");
  check("EN check 在 0 内置客户端注册时输出清晰提醒", /No built-in AI client is currently registered/i.test(enCheck.out), enCheck.out.slice(-600));

  const jsonCheck = runInstaller(["--check", "--json", "--offline", "--lang=en"], home, { STAGEFINCH_LANG: "en", LANG: "en_US.UTF-8" });
  let parsedJson = null;
  try {
    parsedJson = JSON.parse(jsonCheck.out);
  } catch {}
  check("check --json --offline 输出纯合法 JSON 且无 ANSI", !!parsedJson && !jsonCheck.out.includes("\x1b["), jsonCheck.out.slice(0, 200));
  check("check --json 正确识别 unpacked 扩展并标记 registeredAgentCount=0 与告警", parsedJson?.extension?.loaded === true && parsedJson?.extension?.unpackedInstalled === true && parsedJson?.registeredAgentCount === 0 && parsedJson?.warnings?.includes("no_builtin_agent_registered"), JSON.stringify(parsedJson?.warnings));

  // 3. EN 模式注册/卸载内置客户端零中文，且跨语言（EN 装 → ZH 卸）完整摘除管理注释与配置
  fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
  fs.writeFileSync(path.join(home, ".codex", "config.toml"), 'model = "o3"\n');
  const enCodex = runInstaller(["--yes", "--agents=codex", "--lang=en"], home, { STAGEFINCH_LANG: "en", LANG: "en_US.UTF-8" });
  const tomlAfter = fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8");
  check("EN 模式写入英文管理注释且输出零中文", enCodex.status === 0 && !CJK_RE.test(enCodex.out) && tomlAfter.includes("# Managed by stagefinch installer"), tomlAfter);

  const zhUninstall = runInstaller(["--uninstall", "--lang=zh"], home, { STAGEFINCH_LANG: "zh" });
  const tomlUninstalled = fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8");
  check("跨语言卸载（EN 装 → ZH 卸）干净摘除表与英文注释，保留其余内容", zhUninstall.status === 0 && !tomlUninstalled.includes("stagefinch") && tomlUninstalled.includes('model = "o3"'), tomlUninstalled);

  const enUninstall = runInstaller(["--uninstall", "--lang=en"], home, { STAGEFINCH_LANG: "en", LANG: "en_US.UTF-8" });
  check("EN uninstall 输出零中文字符", enUninstall.status === 0 && !CJK_RE.test(enUninstall.out), enUninstall.out.match(/.*[\u4e00-\u9fff].*/)?.[0] || "");

  // 4. listSocks 中英标签
  const sockDir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-socks-en-"));
  fs.writeFileSync(path.join(sockDir, "bridge.sock"), "");
  check("listSocks(dir, 'en') 返回 Desktop 标签", install.listSocks(sockDir, "en")[0]?.[0] === "Desktop");
  check("listSocks(dir, 'zh') 返回 桌面 标签", install.listSocks(sockDir, "zh")[0]?.[0] === "桌面");
  fs.rmSync(sockDir, { recursive: true, force: true });

  fs.rmSync(home, { recursive: true, force: true });
}

// --------------------------------------------------------------- M3: 扩展闲置更新诊断与旧版(pre-0.65)桥接主节点告警
if (process.platform !== "win32") {
  console.log("\n\x1b[1mM3: bridge-diag 全配置扫描 + idle_install_info 诊断 + pre-0.65 滞留桥接主节点检测\x1b[0m");

  // 1. detectExtensions() 不再提前短路，全量扫描所有配置并返回可选 profileDetails
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "sf-m3-diag-"));
    SANDBOX_HOMES.push(home);
    const chromeBase = fakeBrowserDir(home);

    const profA = path.join(chromeBase, "Profile 1");
    fs.mkdirSync(path.join(profA, "Extensions", STORE_EXT_ID, "0.65.0_0"), { recursive: true });
    fs.writeFileSync(path.join(profA, "Extensions", STORE_EXT_ID, "0.65.0_0", "manifest.json"), "{}");
    fs.mkdirSync(path.join(profA, "Extensions", UNPACKED_EXT_ID, "0.65.0_0"), { recursive: true });
    fs.writeFileSync(path.join(profA, "Extensions", UNPACKED_EXT_ID, "0.65.0_0", "manifest.json"), "{}");
    fs.writeFileSync(
      path.join(profA, "Secure Preferences"),
      JSON.stringify({
        extensions: {
          settings: {
            [STORE_EXT_ID]: { location: 1, path: `${STORE_EXT_ID}/0.65.0_0`, manifest: { version: "0.65.0" } },
            [UNPACKED_EXT_ID]: { location: 4, path: path.join(profA, "Extensions", UNPACKED_EXT_ID, "0.65.0_0"), manifest: { version: "0.65.0" } },
          },
        },
      })
    );

    const profB = path.join(chromeBase, "Profile 4");
    fs.mkdirSync(path.join(profB, "Extensions", STORE_EXT_ID, "0.63.0_0"), { recursive: true });
    fs.writeFileSync(path.join(profB, "Extensions", STORE_EXT_ID, "0.63.0_0", "manifest.json"), "{}");
    fs.writeFileSync(
      path.join(profB, "Secure Preferences"),
      JSON.stringify({
        extensions: {
          settings: {
            [STORE_EXT_ID]: {
              location: 1,
              path: `${STORE_EXT_ID}/0.63.0_0`,
              manifest: { version: "0.63.0" },
              idle_install_info: { delay_install_reason: 2, manifest: { version: "0.65.0" } },
            },
          },
        },
      })
    );

    // 极简夹具（无 manifest）：各字段应为 null
    const profC = path.join(chromeBase, "Profile Minimal");
    fs.mkdirSync(profC, { recursive: true });
    fs.writeFileSync(
      path.join(profC, "Secure Preferences"),
      JSON.stringify({
        extensions: {
          settings: {
            [UNPACKED_EXT_ID]: { location: 4, path: path.join(profA, "Extensions", UNPACKED_EXT_ID, "0.65.0_0") },
          },
        },
      })
    );

    const diagExt = detectExtensions({ home });
    const prof4Detail = diagExt.profileDetails?.find((d) => d.profile === "Profile 4" && d.extId === STORE_EXT_ID);
    const minDetail = diagExt.profileDetails?.find((d) => d.profile === "Profile Minimal" && d.extId === UNPACKED_EXT_ID);
    check(
      "M3: detectExtensions 扫描全部配置（即使 Profile 1 已命中 store+unpacked 也不短路跳过 Profile 4）",
      diagExt.extensionDetected === true &&
        diagExt.storeExtensionDetected === true &&
        diagExt.unpackedExtensionDetected === true &&
        Array.isArray(diagExt.profileDetails) &&
        diagExt.profileDetails.length === 4,
      JSON.stringify(diagExt.profileDetails)
    );
    check(
      "M3: detectExtensions 准确提取 active version、idle_install_info.manifest.version 与 delay_install_reason=2",
      prof4Detail?.version === "0.63.0" && prof4Detail?.pendingVersion === "0.65.0" && prof4Detail?.delayInstallReason === 2,
      JSON.stringify(prof4Detail)
    );
    check(
      "M3: detectExtensions 对无 manifest 的极简夹具保持字段为 null",
      minDetail && minDetail.version === null && minDetail.pendingVersion === null && minDetail.delayInstallReason === null,
      JSON.stringify(minDetail)
    );
    fs.rmSync(home, { recursive: true, force: true });
  }

  // 2. install.mjs --check / --check --json：idle_install_info(delay_install_reason=2) 与极简夹具零误报
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "sf-m3-ext-"));
    SANDBOX_HOMES.push(home);
    const chromeBase = fakeBrowserDir(home);
    const p2 = path.join(chromeBase, "Profile 2");
    const p4 = path.join(chromeBase, "Profile 4");
    fs.mkdirSync(path.join(p2, "Extensions", STORE_EXT_ID, "0.65.0_0"), { recursive: true });
    fs.mkdirSync(path.join(p4, "Extensions", STORE_EXT_ID, "0.63.0_0"), { recursive: true });
    fs.writeFileSync(
      path.join(p2, "Secure Preferences"),
      JSON.stringify({
        extensions: {
          settings: {
            [STORE_EXT_ID]: { location: 1, path: `${STORE_EXT_ID}/0.65.0_0`, manifest: { version: "0.65.0" } },
          },
        },
      })
    );
    fs.writeFileSync(
      path.join(p4, "Secure Preferences"),
      JSON.stringify({
        extensions: {
          settings: {
            [STORE_EXT_ID]: {
              location: 1,
              path: `${STORE_EXT_ID}/0.63.0_0`,
              manifest: { version: "0.63.0" },
              idle_install_info: { delay_install_reason: 2, manifest: { version: "0.65.0" } },
            },
          },
        },
      })
    );
    fs.mkdirSync(path.join(home, ".cursor"), { recursive: true });
    fs.writeFileSync(path.join(home, ".cursor", "mcp.json"), "{}\n");
    runInstaller(["--yes", "--agents=cursor"], home);

    const jsonRes = runInstaller(["--check", "--json", "--offline", "--lang=en"], home, { STAGEFINCH_LANG: "en" });
    const parsed = JSON.parse(jsonRes.out);
    const p4Out = parsed?.extension?.profiles?.find((p) => p.profile === "Profile 4");
    check(
      "M3: check --json 在 extension.profiles 透出 pendingVersion 与 delayInstallReason=2 并产出相应 warnings",
      p4Out?.version === "0.63.0" &&
        p4Out?.pendingVersion === "0.65.0" &&
        p4Out?.delayInstallReason === 2 &&
        parsed.warnings?.includes("chrome_extension_update_waiting_for_idle") &&
        parsed.warnings?.includes("chrome_extension_version_mismatch"),
      JSON.stringify({ p4Out, warnings: parsed?.warnings })
    );

    const chkEn = runInstaller(["--check", "--lang=en"], home, { STAGEFINCH_LANG: "en" });
    const chkZh = runInstaller(["--check", "--lang=zh"], home, { STAGEFINCH_LANG: "zh" });
    check(
      "M3: --check(EN/ZH) 清晰提示 WAIT_FOR_IDLE 卡住的待生效更新与版本不一致（EN 零中文）",
      chkEn.out.includes("WAIT_FOR_IDLE") &&
        chkEn.out.includes("0.65.0") &&
        !/[\u4e00-\u9fff]/.test(chkEn.out) &&
        chkZh.out.includes("WAIT_FOR_IDLE") &&
        chkZh.out.includes("0.65.0"),
      chkEn.out.slice(0, 500)
    );

    // 极简夹具（无 manifest 字段）：零扩展更新/版本误报
    fs.rmSync(p2, { recursive: true, force: true });
    fs.rmSync(p4, { recursive: true, force: true });
    const pMin = path.join(chromeBase, "Default");
    fs.mkdirSync(path.join(pMin, "Extensions", STORE_EXT_ID, "0.63.0_0"), { recursive: true });
    fs.writeFileSync(path.join(pMin, "Preferences"), "{}");
    const minJson = JSON.parse(runInstaller(["--check", "--json", "--offline", "--lang=en"], home, { STAGEFINCH_LANG: "en" }).out);
    const minProf = minJson?.extension?.profiles?.[0];
    check(
      "M3: 无 manifest 的极简扩展夹具不产生版本/闲置更新误报",
      minProf?.version === null &&
        minProf?.pendingVersion === null &&
        minProf?.delayInstallReason === null &&
        !minJson.warnings?.some((w) => w.startsWith("chrome_extension_")),
      JSON.stringify({ minProf, warnings: minJson?.warnings })
    );
    fs.rmSync(home, { recursive: true, force: true });
  }

  // 3. diag unauthorized / unsupported（pre-0.65 滞留桥接主节点）检测与 staleOwnerPids 输出
  for (const mode of ["unauthorized", "unsupported"]) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "sf-m3-"));
    SANDBOX_HOMES.push(home);
    const chromeBase = fakeBrowserDir(home);
    fs.mkdirSync(path.join(chromeBase, "Default", "Extensions", STORE_EXT_ID, "0.65.0_0"), { recursive: true });
    fs.writeFileSync(path.join(chromeBase, "Default", "Preferences"), "{}");
    fs.mkdirSync(path.join(home, ".cursor"), { recursive: true });
    fs.writeFileSync(path.join(home, ".cursor", "mcp.json"), "{}\n");
    runInstaller(["--yes", "--agents=cursor"], home);

    const sockPath = path.join(home, ".stagefinch", "bridge.sock");
    const fakeServerPathArg = path.join(home, ".stagefinch", "runtime", "server.mjs");
    const fakeServerScript = `
      const net = require("node:net");
      const sock = process.argv[1];
      const mode = process.argv[2];
      const srv = net.createServer((c) => {
        c.setEncoding("utf8");
        c.write(JSON.stringify({ type: "challenge", nonce: "n1" }) + "\\n");
        let buf = "";
        c.on("data", (d) => {
          buf += d;
          if (!buf.includes("\\n")) return;
          if (mode === "unauthorized") {
            c.write(JSON.stringify({ type: "error", code: "unauthorized", message: "unknown role" }) + "\\n");
          }
          c.end();
        });
      });
      srv.listen(sock, () => process.stdout.write("READY\\n"));
      process.on("SIGTERM", () => { try { srv.close(); } catch {} process.exit(0); });
    `;
    const fakeProc = spawn(process.execPath, ["-e", fakeServerScript, sockPath, mode, fakeServerPathArg], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    try {
      await new Promise((resolve, reject) => {
        let out = "";
        const timer = setTimeout(() => reject(new Error(`fake pre-0.65 server timeout (${mode})`)), 4000);
        fakeProc.stdout.setEncoding("utf8");
        fakeProc.stdout.on("data", (d) => {
          out += d;
          if (out.includes("READY")) {
            clearTimeout(timer);
            resolve();
          }
        });
        fakeProc.on("exit", (code) => {
          clearTimeout(timer);
          reject(new Error(`fake server exited early: ${code}`));
        });
      });

      const jsonRes = runInstaller(["--check", "--json", "--offline", "--lang=en"], home, { STAGEFINCH_LANG: "en" });
      const parsed = JSON.parse(jsonRes.out);
      check(
        `M3[${mode}]: check --json 识别旧版桥接主节点，返回非空 warnings 与 staleOwnerPids`,
        parsed?.bridge?.owner === "modern" &&
          parsed?.bridge?.error === mode &&
          Array.isArray(parsed?.bridge?.staleOwnerPids) &&
          parsed.bridge.staleOwnerPids.includes(fakeProc.pid) &&
          Array.isArray(parsed?.warnings) &&
          parsed.warnings.some((w) => w.includes("bridge_owner_stale_pre_065") && w.includes(String(fakeProc.pid))),
        JSON.stringify({ bridge: parsed?.bridge, warnings: parsed?.warnings })
      );

      const chkEn = runInstaller(["--check", "--lang=en"], home, { STAGEFINCH_LANG: "en" });
      check(
        `M3[${mode}]: --check(EN) 发出告警并列出候选 PID 且说明多配置面板被禁用`,
        chkEn.out.includes(String(fakeProc.pid)) &&
          /multi-profile routing and the dashboard are disabled/i.test(chkEn.out) &&
          !/[\u4e00-\u9fff]/.test(chkEn.out),
        chkEn.out.slice(-500)
      );

      const instZh = runInstaller(["--yes", "--no-agents", "--lang=zh"], home, { STAGEFINCH_LANG: "zh" });
      check(
        `M3[${mode}]: install 完成后也探测并告警滞留的 pre-0.65 主节点 PID`,
        instZh.status === 0 && instZh.out.includes(String(fakeProc.pid)) && instZh.out.includes("多配置路由与多配置面板将被禁用"),
        instZh.out.slice(-600)
      );
    } finally {
      fakeProc.kill("SIGTERM");
      await new Promise((r) => fakeProc.once("exit", r));
      fs.rmSync(home, { recursive: true, force: true });
    }
  }
}

// --------------------------------------------------------------- 收尾

function diffHint(a, b) {
  if (a === b) return "";
  for (let i = 0; i < Math.max(a.length, b.length); i++)
    if (a[i] !== b[i]) return `第 ${i} 个字符起不同：期望 ${JSON.stringify(a.slice(i, i + 40))}，实际 ${JSON.stringify(b.slice(i, i + 40))}`;
  return "";
}

// ---- 安全网本身也是一条断言，放在最后
{
  const leaked = GUARDED.filter((f) => {
    const now = readOr(f);
    if (f === LIVE_WRITTEN)
      // 这份文件跑测期间别人也在写：只要求我们那个键逐字不变，且整份文件里
      // 不许出现本轮任何一个临时 home（写穿必然把临时路径写进条目里）
      return entrySnapshot(now) !== REAL_ENTRY_BEFORE[f] || SANDBOX_HOMES.some((h) => (now || "").includes(h));
    return now !== REAL_SNAPSHOT[f];
  });
  check(
    "SAFETY: 跑完这一轮，真实客户端配置一个字没动",
    leaked.length === 0,
    leaked.length ? `${leaked.join("、")} —— 发版前先查清楚` : "clean"
  );
}

console.log(`\n${failed ? "\x1b[31m" : "\x1b[32m"}${passed} 通过，${failed} 失败\x1b[0m\n`);
process.exit(failed ? 1 : 0);
