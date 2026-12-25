// Stagefinch — 把 MCP server 注册进本机装着的各个 agent
//
// 老版本写的是 ~/.agent-in-chrome/cli/config.json——那是从原作者私有 agent 客户端
// 机械改名来的路径，公开发布后没有任何 agent 会去读它。现在改成：探测本机真实
// 存在的 agent（Claude Code / Claude Desktop / Trae / Codex），逐个展示将要改
// 哪个文件、写什么内容，确认后才动手。
//
// 规矩，一条都不省：
//   - 探测 = 配置目录/文件真实存在（Claude Code 另认 PATH 上的 claude 二进制）。
//     没装的 agent 不注册、更不凭空建它的配置目录。
//   - 交互模式（TTY）下一屏列全、默认全选、回车确认（见 pick.mjs）；勾中的那些在
//     真正落盘前逐个把「哪个文件、写什么」原样打出来。
//     非交互（无 TTY，即 agent 代跑 / CI）或 --yes 时全部注册——那些场景没人在键盘前，
//     挂着等按键就是永远不返回。--agents=a,b 限定范围，--no-agents 全跳过。
//   - 改前备份成 <文件>.bak-<时间戳>；已是期望内容就不写也不备份（重跑不膨胀）。
//   - **同一家客户端不注册两遍**：Claude Desktop 的连接器和 Claude Code 的 user scope
//     注册同名，两条都在时桌面端里的 Claude Code 会话会被连接器抢走工具命名空间。
//     所以桌面端那条只在 user scope 注册不到位时才写，已经写过的会被主动摘掉。
//     证据与取舍见 docs/ARCHITECTURE.md。
//   - 只动 mcpServers["stagefinch"]（Codex 是 [mcp_servers.stagefinch] 表）
//     这一个键，文件里其他内容一个字不碰。卸载同理，只摘我们自己的键。
//   - 令牌内容任何时候不打印（这个模块根本不 import token.mjs，想打也打不了）。
//
// 零依赖：Codex 的 TOML 不引解析器，按「表头到下一个表头」做保守的整块替换/删除，
// 不重排、不重新格式化文件的其余部分。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { pickMulti } from "./pick.mjs";
import { isZh, t } from "../mcp/i18n.mjs";

// 配置里那个键：统一为 stagefinch，同时通过 OUR_NAMES 自动清理旧名 agent-in-chrome / zcode-in-chrome
const MCP_NAME = "stagefinch";
// npm 包名，只用来拼给人看的 `npx …` 命令。从 package.json 现读，不写第二份。
const PKG_NAME = JSON.parse(
  fs.readFileSync(path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."), "package.json"), "utf8")
).name;
// 写进用户配置文件的管理注释。**匹配它不靠逐字相等**（codexFindBlock / dshItemRanges 认的是
// 「#开头 且 含 OUR_NAMES 任一名」），所以中英文注释与旧安装的注释均可平滑识别、绝不留孤儿。
let activeLang = null;
const L = (zh, en, lang = activeLang) => t(zh, en, lang);
const markerLine = (lang = activeLang) =>
  L(
    `# 由 stagefinch 安装器管理（卸载：npx ${PKG_NAME} uninstall）`,
    `# Managed by stagefinch installer (uninstall: npx ${PKG_NAME} uninstall)`,
    lang
  );

const ok = (s) => console.log(`  \x1b[32m✓\x1b[0m ${s}`);
const skip = (s) => console.log(`  \x1b[90m·\x1b[0m ${s}`);
const warn = (s) => console.log(`  \x1b[33m!\x1b[0m ${s}`);
/*
 * ✗ 的条数要**能被 install.mjs 加进它的 problems**，否则 `check` 会自相矛盾：
 * 屏幕上 7 条 ✗、末尾却写「2 项没过」，而末尾那句正是「往上翻看 ✗ 那几行」——
 * 用户按它去数，数出来的和它说的对不上。更糟的是退出码：客户端全都没注册时
 * `check` 仍然退 0，`check && <下一步>` 会一路往下走。
 * 2026-09-10 用空 HOME 全新装一遍时实测到这个偏差（5 家未注册全没进计数）。
 */
let agentProblems = 0;
/* agents.mjs 这一节数出来的 ✗ 条数（install.mjs 汇总用） */
export const agentProblemCount = () => agentProblems;
const bad = (s) => {
  agentProblems++;
  console.log(`  \x1b[31m✗\x1b[0m ${s}`);
};

// ------------------------------------------------------------------ 小工具

/**
 * 备份保留几份。
 *
 * 3 的来历：能救回来的场景无非「刚才那次改坏了」和「上一版改坏了」，再往前的备份
 * 对应的是早就不存在的配置形状，救不了人，只会在用户的 ~/.kimi 里堆垃圾。
 * 卸载留 1 份就够——那一份正是「卸载前的样子」，是唯一的还原点。
 */
const BACKUP_KEEP = 3;
const BACKUP_KEEP_UNINSTALL = 1;

/**
 * 改用户的活配置之前先留一份（和 install.mjs 一直以来的备份口径一致），
 * 并且**只留最近几份**。
 *
 * 以前是无上限的。受控 HOME（5 家客户端）实测：重复 install 不涨（内容没变就不写不备份，
 * 这条一直是对的），但 uninstall/install 循环每轮 +5，线性无界——9→14、19→24、29→34，
 * 而卸载从不清自己的备份，最后卸完还剩 39 个（光 mcp.json 就 15 份）。
 * 用户的配置目录变成垃圾场，而且真出事时他要在一堆时间戳里挑哪个是对的。
 * 加上限之后同一组循环稳定在 5→10、5→10、5→10，卸完剩 5（每个文件 1 份）。
 */
function backupFile(file, keep = BACKUP_KEEP) {
  const b = `${file}.bak-${new Date().toISOString().replace(/[:.]/g, "")}`;
  fs.copyFileSync(file, b);
  pruneBackups(file, keep);
  return b;
}

/* 把 <file>.bak-* 收敛到最近 keep 份。文件名里的时间戳是 ISO 的，字典序就是时间序 */
export function pruneBackups(file, keep = BACKUP_KEEP) {
  const dir = path.dirname(file);
  const prefix = `${path.basename(file)}.bak-`;
  let olds;
  try {
    olds = fs.readdirSync(dir).filter((f) => f.startsWith(prefix)).sort();
  } catch {
    return [];
  }
  const doomed = olds.slice(0, Math.max(0, olds.length - keep));
  for (const f of doomed) {
    try {
      fs.unlinkSync(path.join(dir, f));
    } catch {}
  }
  return doomed;
}

/**
 * platform 是参数而不是 process.platform：整个模块的平台行为都由 buildAgents 收到的
 * 那个 platform 决定（测试靠它把形状钉死）。这里以前写死 process.platform，于是
 * 「在 macOS 上模拟 win32」时探测规则仍是 Unix 的——Windows 专有的那条路
 * （找到 claude.cmd → 走 shell 拼命令行）在别的系统上根本走不到，也就测不了。
 */
function findOnPath(bin, platform = process.platform) {
  // Windows 上 CLI 的落盘形态是 shim：npm 全局装出来的是 claude.cmd，
  // 原生分发的是 .exe——裸名在 PATH 里不存在，得按 PATHEXT 的路子逐个试
  const names = platform === "win32" ? [bin, `${bin}.cmd`, `${bin}.exe`, `${bin}.bat`] : [bin];
  for (const dir of String(process.env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const p = path.join(dir, name);
      try {
        fs.accessSync(p, fs.constants.X_OK);
        if (fs.statSync(p).isFile()) return p;
      } catch {}
    }
  }
  return null;
}

/*
 * 各家把 MCP server 放在配置里的**哪一段**，形状还都不一样，所以段落写成一条键路径：
 *
 *   Claude / Kimi / Gemini / WorkBuddy                     → ["mcpServers"]
 *   ZCode                                                  → ["mcp","servers"]
 *   opencode                                               → ["mcp"]（且条目形状也不同）
 */
/**
 * 原来这里写死了 `mcpServers`，加一家形状不同的就得复制一遍逻辑——所以抽成路径。
 */
const DEFAULT_SECTION = ["mcpServers"];

function getIn(obj, keyPath) {
  let cur = obj;
  for (const k of keyPath) {
    if (!cur || typeof cur !== "object") return undefined;
    cur = cur[k];
  }
  return cur;
}
function setIn(obj, keyPath, value) {
  let cur = obj;
  for (const k of keyPath.slice(0, -1)) {
    if (!cur[k] || typeof cur[k] !== "object") cur[k] = {};
    cur = cur[k];
  }
  cur[keyPath[keyPath.length - 1]] = value;
}
function delIn(obj, keyPath) {
  const parent = getIn(obj, keyPath.slice(0, -1));
  if (parent && typeof parent === "object") delete parent[keyPath[keyPath.length - 1]];
}

/**
 * 我们用过的名字。卸载和重装时都要按这些名字清一遍。
 *
 * `zcode-in-chrome` 是改名前的名字：升级过来的人配置里还留着它，指向的是已经删掉的
 * 旧运行时。不清的话，客户端每次启动都去 exec 一个不存在的文件，报一句
 * Connection closed —— 而用户刚刚明明「卸载成功」了。
 */
const OUR_NAMES = [MCP_NAME, "agent-in-chrome", "zcode-in-chrome"];

/*
 * 按**名字**在整份配置里找出我们的条目，返回它们的路径（不按位置找：位置会变）。
 *
 * 只认**完全相等**的键名：`agent-in-chrome-2`、`my-agent-in-chrome` 这种含而不等的
 * 是别人的东西，一根汗毛都不能动。
 */
/**
 * 为什么不能按位置：位置会变 —— 客户端改配置形状、我们换 section、用户自己把条目
 * 挪了地方、或者上一版就写在别的段落。按固定路径删，留下的是一个指向已删运行时的
 * 悬空条目，比没卸更糟。
 *
 * 只认**完全相等**的键名：`agent-in-chrome-2`、`my-agent-in-chrome` 这种含而不等的
 * 是别人的东西，一根汗毛都不能动。
 */
function findOurEntries(cfg, names = OUR_NAMES) {
  const found = [];
  const walk = (node, keyPath) => {
    if (!node || typeof node !== "object" || Array.isArray(node)) return;
    for (const [k, v] of Object.entries(node)) {
      if (names.includes(k)) found.push({ path: [...keyPath, k], name: k });
      else walk(v, [...keyPath, k]);
    }
  };
  walk(cfg, []);
  return found;
}

const previewJson = (entry, section = DEFAULT_SECTION) => {
  const shell = {};
  setIn(shell, [...section, MCP_NAME], entry);
  return JSON.stringify(shell, null, 2).split("\n");
};

// ------------------------------------------------- JSON 配置（Desktop / Kimi / ~/.claude.json）

/**
 * JSON.parse，但 0 字节/纯空白的文件按 {} 算。
 *
 * Antigravity 首启就会在 ~/.gemini/config/ 建出一个**空的** mcp_config.json
 * （2026-09-05 本机实测：0 字节 + .migrated 标记）。照 JSON.parse 的规矩，
 * 全新装的 Antigravity 会被「不是合法 JSON」挡在写入之外——而空文件对任何
 * 客户端都不承载配置，按 {} 处理才是对的。
 */
function parseJsonOrEmpty(text) {
  const t = String(text ?? "").trim();
  return t ? JSON.parse(t) : {};
}

/* 写入/更新 mcpServers["stagefinch"]，其余键原样保留。 */
function installJsonEntry(name, file, entry, { section = DEFAULT_SECTION, lang = activeLang } = {}) {
  const existed = fs.existsSync(file);
  let cfg = {};
  if (existed) {
    try {
      cfg = parseJsonOrEmpty(fs.readFileSync(file, "utf8"));
    } catch (e) {
      bad(
        L(
          `${name}: ${file} 不是合法 JSON（${e.message}），先修好再来，这次没动它`,
          `${name}: ${file} is not valid JSON (${e.message}); left untouched — fix it first and retry`,
          lang
        )
      );
      // false = 明确没写成。不这么报的话 runAgents 会把它算进 installed，
      // 收尾横幅照样写「已注册进这 N 个客户端」，把这一家也数进去——用户刚看完 ✗
      // 又被告知装好了，正是这个项目最忌讳的「报告成功、实际什么也没发生」
      return false;
    }
  }
  const cur = getIn(cfg, [...section, MCP_NAME]);
  // 先按名字查一遍旧的：老名字（改名前的 agent-in-chrome / zcode-in-chrome）、以及被挪到别处 / 上一版写在别的段落的那些。
  // 不清就会「新的写好了，旧的还在」，客户端同时看到两个 server。
  const stale = findOurEntries(cfg).filter((h) => h.path.join(".") !== [...section, MCP_NAME].join("."));
  if (cur && JSON.stringify(cur) === JSON.stringify(entry) && stale.length === 0) {
    ok(L(`${name}: 已是最新，未改动 ${file}`, `${name}: already up to date, left ${file} unchanged`, lang));
    return;
  }
  const backup = existed ? backupFile(file) : null;
  for (const h of stale) delIn(cfg, h.path);
  setIn(cfg, [...section, MCP_NAME], entry);
  const out = JSON.stringify(cfg, null, 2) + "\n";
  JSON.parse(out); // 写回前自检一遍，别把用户的配置写坏
  // 配置目录可能还不存在：CLI 通常第一次用到才建目录，而我们认的是 PATH 上的二进制，
  // 所以「装了但还没跑过」是常态。不建就 ENOENT，整条注册直接没了。
  // 这里只对**已探测到**的 agent 建目录（调用方已经过滤过），不会给没装的人凭空建。
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, out);
  const staleList = stale.map((h) => h.path.join(".")).join(isZh(lang) ? "、" : ", ");
  ok(
    L(
      `${name}: 已写入 ${file} 的 ${section.join(".")}["${MCP_NAME}"]` +
        (stale.length ? `，顺带清掉 ${stale.length} 条旧的（${staleList}）` : "") +
        (backup ? `（备份 ${path.basename(backup)}）` : "（新建文件）"),
      `${name}: wrote ${section.join(".")}["${MCP_NAME}"] to ${file}` +
        (stale.length ? ` (cleaned ${stale.length} legacy entry: ${staleList})` : "") +
        (backup ? ` (backup: ${path.basename(backup)})` : " (created file)"),
      lang
    )
  );
}

/**
 * target：要去 fs.existsSync 的那个文件。默认是 args[0]（macOS 上 GUI 条目就是
 * {command: 启动器}、CLI 条目是 {command:"node", args:[server]}，取第一个参数正好）。
 * Windows 的 GUI 条目形状是 {"command":"cmd","args":["/c", 启动器]}——args[0] 是 "/c"，
 * 按默认规则会去检查一个叫 "/c" 的文件，于是那条路上 check 永远报「不存在」，
 * 而注册其实是好的。所以 GUI 那几家显式把启动器传进来（见 buildAgents 里的 guiCheck）。
 */
function checkJsonEntry(
  name,
  file,
  expected,
  { execCheck = false, section = DEFAULT_SECTION, target: targetOverride = null, lang = activeLang } = {}
) {
  if (!fs.existsSync(file))
    return bad(L(`${name}: 未注册（${file} 不存在）`, `${name}: not registered (${file} does not exist)`, lang));
  let cfg;
  try {
    cfg = parseJsonOrEmpty(fs.readFileSync(file, "utf8"));
  } catch (e) {
    return bad(L(`${name}: ${file} 不是合法 JSON（${e.message}）`, `${name}: ${file} is not valid JSON (${e.message})`, lang));
  }
  const cur = getIn(cfg, [...section, MCP_NAME]);
  if (!cur)
    return bad(
      L(
        `${name}: 未注册（${file} 里没有 ${section.join(".")}["${MCP_NAME}"]）`,
        `${name}: not registered (${section.join(".")}["${MCP_NAME}"] missing in ${file})`,
        lang
      )
    );
  // opencode 那种 command 是数组的，逐项比第一个元素（可执行文件）就够
  const curCmd = Array.isArray(cur.command) ? cur.command[0] : cur.command;
  const expCmd = Array.isArray(expected.command) ? expected.command[0] : expected.command;
  const curArg1 = Array.isArray(cur.command) ? cur.command[1] : cur.args?.[0];
  const expArg1 = Array.isArray(expected.command) ? expected.command[1] : expected.args?.[0];
  const wrongCmd = curCmd !== expCmd;
  const wrongArgs = (expArg1 || null) !== (curArg1 ?? null);
  if (wrongCmd || wrongArgs)
    return warn(
      L(
        `${name}: 已注册但指向 ${curCmd} ${curArg1 || ""}（期望 ${expCmd} ${expArg1 || ""}），重装可修`,
        `${name}: registered but points to ${curCmd} ${curArg1 || ""} (expected ${expCmd} ${expArg1 || ""}); reinstall to fix`,
        lang
      )
    );
  const target = targetOverride || expArg1 || expCmd;
  if (!fs.existsSync(target))
    return warn(
      L(
        `${name}: 已注册但 ${target} 不存在，跑一次 install 即可`,
        `${name}: registered but ${target} is missing; run install to fix`,
        lang
      )
    );
  // Windows 没有可执行位（libuv 按扩展名演一个，.bat 有时演不上），存在即可执行
  if (execCheck && process.platform !== "win32" && !(fs.statSync(target).mode & 0o111))
    return warn(L(`${name}: ${target} 没有可执行位`, `${name}: ${target} is not executable`, lang));
  ok(
    L(
      `${name}: 已注册，command 指向的文件存在${execCheck ? "且可执行" : ""}`,
      `${name}: registered, target exists${execCheck ? " and is executable" : ""}`,
      lang
    )
  );
}

function uninstallJsonEntry(name, file, { section = DEFAULT_SECTION, lang = activeLang } = {}) {
  if (!fs.existsSync(file))
    return skip(L(`${name}: 配置文件不存在，本来就没注册`, `${name}: config file does not exist (not registered)`, lang));
  let cfg;
  try {
    cfg = parseJsonOrEmpty(fs.readFileSync(file, "utf8"));
  } catch (e) {
    return warn(
      L(
        `${name}: ${file} 不是合法 JSON（${e.message}），没动它`,
        `${name}: ${file} is not valid JSON (${e.message}); left untouched`,
        lang
      )
    );
  }
  // 按名字全文找，不按 section 找 —— 见 findOurEntries 的注释
  const hits = findOurEntries(cfg);
  if (!hits.length) return skip(L(`${name}: 本来就没注册`, `${name}: was not registered`, lang));
  // 卸载后只留这一份：它就是「卸载前的样子」，是唯一有用的还原点。
  // 顺带把历次安装攒下的旧备份一并收走——卸载器不清自己的垃圾说不过去。
  const backup = backupFile(file, BACKUP_KEEP_UNINSTALL);
  for (const h of hits) delIn(cfg, h.path);
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n");
  const where = hits.map((h) => h.path.join(".")).join(isZh(lang) ? "、" : ", ");
  ok(
    L(
      `${name}: 已从 ${file} 移除 ${where}（备份 ${path.basename(backup)}，其余内容未动）`,
      `${name}: removed ${where} from ${file} (backup: ${path.basename(backup)}, other settings untouched)`,
      lang
    )
  );
}

// ------------------------------------------------------------- Codex 的 TOML

// 我们用过的每个名字都要认（改名前那个也在内）——同 findOurEntries 的理由：
// 卸载按名字，不按位置，也不能只认当前这一个名字。
const CODEX_HEADER_RE = new RegExp(
  `^\\s*\\[mcp_servers\\.(?:"(?:${OUR_NAMES.join("|")})"|(?:${OUR_NAMES.join("|")}))\\]\\s*$`
);

function codexBlock(serverPath, lang = activeLang) {
  return [markerLine(lang), `[mcp_servers.${MCP_NAME}]`, `command = "node"`, `args = [${JSON.stringify(serverPath)}]`];
}

/** 找到我们那张表：返回 { start, end }（含前面的管理注释；end 是下一个表头或文件尾） */
function codexFindBlock(lines) {
  const at = lines.findIndex((l) => CODEX_HEADER_RE.test(l));
  if (at === -1) return null;
  let start = at;
  while (start > 0 && lines[start - 1].trim().startsWith("#") && OUR_NAMES.some((n) => lines[start - 1].includes(n))) start--;
  let end = lines.length;
  for (let i = at + 1; i < lines.length; i++) {
    if (/^\s*\[/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return { start, end, headerAt: at };
}

/* 没有就追加，有就整块替换（表头到下一个表头），若同时存在新旧多张表一并去重，文件其余部分原样。 */
function codexUpsert(text, serverPath, lang = activeLang) {
  const block = codexBlock(serverPath, lang);
  const lines = text.split("\n");
  const found = codexFindBlock(lines);
  if (!found) {
    const base = text.replace(/\n*$/, "");
    return (base ? base + "\n\n" : "") + block.join("\n") + "\n";
  }
  // 保留表尾原有的空行（它属于「与下一个表的间隔」，不属于我们的表）
  let end = found.end;
  const tail = [];
  while (end > found.headerAt + 1 && lines[end - 1].trim() === "") {
    tail.unshift(lines[end - 1]);
    end--;
  }
  const before = lines.slice(0, found.start);
  let after = lines.slice(found.end);
  // 若后续还残留改名前的旧表（如同时存在 agent-in-chrome 与 stagefinch），一并摘除不留双份
  const cleanedAfter = codexRemove(after.join("\n"));
  if (cleanedAfter !== null) after = cleanedAfter.split("\n");
  return [...before, ...block, ...tail, ...after].join("\n");
}

/* 只摘我们的表（含管理注释），返回 null 表示本来就没有。 */
function codexRemove(text) {
  let out = text.split("\n");
  let found = codexFindBlock(out);
  if (!found) return null;
  // 可能同时躺着新旧两张表（改名升级过来的人就是这样），一张张摘到没有为止
  const seams = [];
  while (found) {
    out = [...out.slice(0, found.start), ...out.slice(found.end)];
    seams.push(found.start);
    found = codexFindBlock(out);
  }
  // 接缝处别留双空行（从后往前删，免得下标错位）
  for (const at of seams.sort((a, b) => b - a)) {
    while (at > 0 && out[at - 1] === "" && out[at] === "") out.splice(at, 1);
  }
  // 表原本在文件末尾时，别在结尾留一串空行（保留一个换行收尾）
  while (out.length > 1 && out[out.length - 1] === "" && out[out.length - 2] === "") out.pop();
  return out.join("\n");
}

function codexInstall(name, file, serverPath, lang = activeLang) {
  const existed = fs.existsSync(file);
  if (!existed) fs.mkdirSync(path.dirname(file), { recursive: true }); // 同 installJsonEntry：目录可能还没有
  const text = existed ? fs.readFileSync(file, "utf8") : "";
  const next = codexUpsert(text, serverPath, lang);
  if (next === text) {
    ok(L(`${name}: 已是最新，未改动 ${file}`, `${name}: already up to date, left ${file} unchanged`, lang));
    return;
  }
  const backup = existed ? backupFile(file) : null;
  fs.writeFileSync(file, next);
  ok(
    L(
      `${name}: 已写入 ${file} 的 [mcp_servers.${MCP_NAME}] 表` +
        (backup ? `（备份 ${path.basename(backup)}，其余表未动）` : "（新建文件）"),
      `${name}: wrote [mcp_servers.${MCP_NAME}] to ${file}` +
        (backup ? ` (backup: ${path.basename(backup)}, other tables untouched)` : " (created file)"),
      lang
    )
  );
}

function codexCheck(name, file, serverPath, lang = activeLang) {
  if (!fs.existsSync(file))
    return bad(L(`${name}: 未注册（${file} 不存在）`, `${name}: not registered (${file} does not exist)`, lang));
  const lines = fs.readFileSync(file, "utf8").split("\n");
  const found = codexFindBlock(lines);
  if (!found)
    return bad(
      L(
        `${name}: 未注册（${file} 里没有 [mcp_servers.${MCP_NAME}] 表）`,
        `${name}: not registered ([mcp_servers.${MCP_NAME}] missing in ${file})`,
        lang
      )
    );
  const block = lines.slice(found.start, found.end).join("\n");
  if (!/command\s*=\s*"node"/.test(block) || !block.includes(JSON.stringify(serverPath)))
    return warn(
      L(
        `${name}: 已注册但 command/args 不是期望值，重装可修`,
        `${name}: registered but command/args differ from expected; reinstall to fix`,
        lang
      )
    );
  if (!fs.existsSync(serverPath))
    return warn(
      L(
        `${name}: 已注册但 ${serverPath} 不存在，跑一次 install 即可`,
        `${name}: registered but ${serverPath} is missing; run install to fix`,
        lang
      )
    );
  ok(L(`${name}: 已注册，command 指向的文件存在`, `${name}: registered, target file exists`, lang));
}

function codexUninstall(name, file, lang = activeLang) {
  if (!fs.existsSync(file))
    return skip(L(`${name}: 配置文件不存在，本来就没注册`, `${name}: config file does not exist (not registered)`, lang));
  const text = fs.readFileSync(file, "utf8");
  const next = codexRemove(text);
  if (next === null) return skip(L(`${name}: 本来就没注册`, `${name}: was not registered`, lang));
  const backup = backupFile(file, BACKUP_KEEP_UNINSTALL); // 同 uninstallJsonEntry：只留还原点那一份
  fs.writeFileSync(file, next);
  ok(
    L(
      `${name}: 已从 ${file} 移除 [mcp_servers.${MCP_NAME}] 表（备份 ${path.basename(backup)}，其余表未动）`,
      `${name}: removed [mcp_servers.${MCP_NAME}] from ${file} (backup: ${path.basename(backup)}, other tables untouched)`,
      lang
    )
  );
}

// ---------------------------------------------- DeepSeek Harness 的 cordis.patch.yml
//
// dsh（DeepSeek Harness）没有 mcp.json 这种独立配置：每个 MCP server 是它 profile
// 里的一条 cordis 插件条目，写在 `~/.dsh/profiles/<名>/cordis.patch.yml`（YAML 数组，
// 2026-08-19 真机取证，rc.6/rc.7 一致）。同目录的 cordis.yml 是启动时**机器重写**的，
// 绝不能碰。改 patch 文件会被它的 HMR 热加载——写完不用重启 dsh。
//
// 和 Codex 的 TOML 一样零依赖：不引 YAML 解析器（它的方言还带 !!js 标签，通用解析器
// 本来也啃不动），按「顶层列表项」做保守的整块替换/删除。只认三种文件形状：
// 不存在 / 空或 `[]` / 顶层全是 `- ` 列表项与注释——其余形状一律不动手，把手动片段
// 打出来让用户自己贴。宁可少装一家，不许把用户的 profile 写坏。

const DSH_ENTRY_ID = "mcp-stagefinch";

/** YAML 单引号字符串：路径里的空格、引号都兜住 */
const yamlStr = (s) => `'${String(s).replace(/'/g, "''")}'`;

/**
 * entry：拉起启动器的 command/args。默认就是「直接把启动器当命令」（macOS 的形状）；
 * Windows 上调用方传的是 {command:"cmd", args:["/c", 启动器]}，理由同 buildAgents 里的
 * guiEntry —— 批处理不是可执行文件，谁 spawn 谁得套一层 cmd.exe。dsh 的 Windows 形态
 * 没实测（它是常驻 web 进程，本机没在 Windows 上跑起来过），但 cmd /c 这层是各家
 * 客户端在 Windows 上的通行写法，比直接扔个 .bat 过去更可能成。
 */
function dshBlock(mcpLauncher, entry = { command: mcpLauncher, args: [] }, lang = activeLang) {
  return [
    markerLine(lang),
    "- insert:",
    `    - id: ${DSH_ENTRY_ID}`,
    "      name: '@deepseek-ai/dsh-mcp-client'",
    "      config:",
    `        serverName: ${MCP_NAME}`,
    "        transport: stdio",
    `        command: ${yamlStr(entry.command)}`,
    `        args: [${(entry.args || []).map(yamlStr).join(", ")}]`,
  ];
}

/** 顶层列表项的范围（start 含紧贴在上面的、提到我们名字的注释行；end 是下一项或文件尾） */
function dshItemRanges(lines) {
  const heads = [];
  for (let i = 0; i < lines.length; i++) if (/^- /.test(lines[i]) || /^-$/.test(lines[i])) heads.push(i);
  return heads.map((h, k) => {
    let start = h;
    while (start > 0 && lines[start - 1].trim().startsWith("#") && OUR_NAMES.some((n) => lines[start - 1].includes(n))) start--;
    let end = k + 1 < heads.length ? heads[k + 1] : lines.length;
    // 上一项末尾的空行属于「项与项的间隔」，不属于本项
    while (end > h + 1 && lines[end - 1].trim() === "") end--;
    return { start, end, head: h };
  });
}

/** 这一项里写的是不是我们的 server（认 serverName / 条目 id，新旧名字都认） */
function dshItemIsOurs(text) {
  const names = OUR_NAMES.join("|");
  return (
    new RegExp(`serverName:\\s*['"]?(${names})['"]?\\s*$`, "m").test(text) ||
    new RegExp(`-\\s+id:\\s*['"]?mcp-(${names})['"]?\\s*$`, "m").test(text)
  );
}

/*
 * 从 patch 文件里摘掉我们的条目。返回 { lines, removed, mixed }：
 * mixed 是「含我们的 server 但同一项里还有别的条目」的项——那种整项删会连别人的
 * 一起删掉，只警告不动手。
 */
function dshStrip(lines) {
  const ranges = dshItemRanges(lines);
  const doomed = [];
  const mixed = [];
  for (const r of ranges) {
    const text = lines.slice(r.start, r.end).join("\n");
    if (!dshItemIsOurs(text)) continue;
    // 项里的条目数：insert 列表下的 `- id:` 行。恰好一条（我们那条）才敢整项删
    const entries = text.match(/^\s+- id:/gm) || [];
    if (entries.length <= 1) doomed.push(r);
    else mixed.push(r);
  }
  let out = lines;
  for (const r of [...doomed].sort((a, b) => b.start - a.start)) {
    out = [...out.slice(0, r.start), ...out.slice(r.end)];
  }
  // 接缝处的连续空行收敛成一个
  const clean = [];
  for (const l of out) {
    if (l.trim() === "" && clean.length && clean[clean.length - 1].trim() === "") continue;
    clean.push(l);
  }
  return { lines: clean, removed: doomed.length, mixed: mixed.length };
}

/* 文件形状认不认识：顶层只允许列表项、注释、空行（缩进行跟着上面的项走） */
function dshShapeKnown(lines) {
  return lines.every((l) => l.trim() === "" || /^[\s#-]/.test(l));
}

function dshUpsert(text, mcpLauncher, entry, lang = activeLang) {
  const trimmed = String(text || "").trim();
  const block = dshBlock(mcpLauncher, entry, lang);
  if (!trimmed || trimmed === "[]") return { next: block.join("\n") + "\n" };
  const lines = text.split("\n");
  if (!dshShapeKnown(lines)) return { error: L("不是顶层列表形状的 YAML", "is not a top-level YAML list", lang) };
  const { lines: stripped, mixed } = dshStrip(lines);
  if (mixed)
    return {
      error: L(
        `有 ${mixed} 项把我们的 server 和别的条目写在一起`,
        `has ${mixed} item(s) combining our server with other entries`,
        lang
      ),
    };
  const base = stripped.join("\n").replace(/\n*$/, "");
  return { next: (base ? base + "\n\n" : "") + block.join("\n") + "\n" };
}

function dshInstallProfile(name, file, mcpLauncher, entry, lang = activeLang) {
  const existed = fs.existsSync(file);
  const text = existed ? fs.readFileSync(file, "utf8") : "";
  const r = dshUpsert(text, mcpLauncher, entry, lang);
  if (r.error) {
    warn(
      L(
        `${name}: ${file} ${r.error}，没动它。手动加这一段（HMR 会热加载）：`,
        `${name}: ${file} ${r.error}; left untouched. Add this block manually (HMR hot-reloads):`,
        lang
      )
    );
    for (const l of dshBlock(mcpLauncher, entry, lang)) console.log(`      ${l}`);
    return;
  }
  if (r.next === text) {
    ok(L(`${name}: 已是最新，未改动 ${file}`, `${name}: already up to date, left ${file} unchanged`, lang));
    return;
  }
  const backup = existed ? backupFile(file) : null;
  if (!existed) fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, r.next);
  ok(
    L(
      `${name}: 已写入 ${file}（dsh 会热加载，无需重启）` +
        (backup ? `（备份 ${path.basename(backup)}）` : "（新建文件）"),
      `${name}: wrote ${file} (dsh hot-reloads, no restart needed)` +
        (backup ? ` (backup: ${path.basename(backup)})` : " (created file)"),
      lang
    )
  );
}

function dshCheckProfile(name, file, mcpLauncher, lang = activeLang) {
  if (!fs.existsSync(file))
    return bad(L(`${name}: 未注册（${file} 不存在）`, `${name}: not registered (${file} does not exist)`, lang));
  const lines = fs.readFileSync(file, "utf8").split("\n");
  const ours = dshItemRanges(lines)
    .map((r) => lines.slice(r.start, r.end).join("\n"))
    .filter((t) => dshItemIsOurs(t));
  if (!ours.length)
    return bad(
      L(
        `${name}: 未注册（${file} 里没有 serverName: ${MCP_NAME} 的条目）`,
        `${name}: not registered (no serverName: ${MCP_NAME} entry in ${file})`,
        lang
      )
    );
  if (!ours.some((t) => t.includes(yamlStr(mcpLauncher)) || t.includes(`command: ${mcpLauncher}`)))
    return warn(
      L(
        `${name}: 已注册但 command 不是期望的 ${mcpLauncher}，重装可修`,
        `${name}: registered but command does not match ${mcpLauncher}; reinstall to fix`,
        lang
      )
    );
  if (!fs.existsSync(mcpLauncher))
    return warn(
      L(
        `${name}: 已注册但 ${mcpLauncher} 不存在，跑一次 install 即可`,
        `${name}: registered but ${mcpLauncher} is missing; run install to fix`,
        lang
      )
    );
  if (process.platform !== "win32" && !(fs.statSync(mcpLauncher).mode & 0o111))
    return warn(L(`${name}: ${mcpLauncher} 没有可执行位`, `${name}: ${mcpLauncher} is not executable`, lang));
  ok(L(`${name}: 已注册，command 指向的文件存在且可执行`, `${name}: registered, target exists and is executable`, lang));
}

function dshUninstallProfile(name, file, lang = activeLang) {
  if (!fs.existsSync(file))
    return skip(L(`${name}: 配置文件不存在，本来就没注册`, `${name}: config file does not exist (not registered)`, lang));
  const lines = fs.readFileSync(file, "utf8").split("\n");
  const { lines: stripped, removed, mixed } = dshStrip(lines);
  if (mixed)
    warn(
      L(
        `${name}: ${file} 里有 ${mixed} 项把我们的 server 和别的条目写在一起，请手动摘（其余照常处理）`,
        `${name}: ${file} has ${mixed} item(s) combining our server with other entries; remove manually (others processed)`,
        lang
      )
    );
  if (!removed) return mixed ? undefined : skip(L(`${name}: 本来就没注册`, `${name}: was not registered`, lang));
  const backup = backupFile(file, BACKUP_KEEP_UNINSTALL);
  fs.writeFileSync(file, stripped.join("\n"));
  ok(
    L(
      `${name}: 已从 ${file} 移除我们的条目（备份 ${path.basename(backup)}，其余内容未动）`,
      `${name}: removed our entry from ${file} (backup: ${path.basename(backup)}, other settings untouched)`,
      lang
    )
  );
}

/* 本机的 dsh profile 们：有 package.json 且声明了 dsh.profile 的才算 */
function dshProfiles(home) {
  const root = path.join(home, ".dsh", "profiles");
  const out = [];
  let names;
  try {
    names = fs.readdirSync(root);
  } catch {
    return out;
  }
  for (const n of names) {
    if (n === "node_modules") continue;
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(root, n, "package.json"), "utf8"));
      if (pkg?.dsh?.profile) out.push({ name: n, patchFile: path.join(root, n, "cordis.patch.yml") });
    } catch {}
  }
  return out;
}

// ------------------------------------------------------------ agent 清单

/*
 * 本机认得的 agent：返回一张清单，每项带 id / name / detected / target /
 * preview / install / check / uninstall。
 *
 * detected 的判据分两类，别混：
 *   · **命令行工具**（Claude Code / opencode / Kimi / Gemini / Qoder CLI）认
 *     **PATH 上的二进制**，配置目录只是补充——刚装完还没跑过的 CLI 没有配置目录。
 *   · **GUI 应用**（各家 IDE/桌面端）认配置目录：它们没有能在 PATH 上找到的入口。
 *
 * 两类都**不给没装的 agent 建目录**——凭空建目录会让别的工具误以为用户装了它。
 */
/**
 * 本机认得的 agent。
 *
 * detected 的判据分两类，别混：
 *   · **命令行工具**（Claude Code / opencode / Kimi / Gemini / Qoder CLI）认
 *     **PATH 上的二进制**，配置目录只是补充。刚装完还没跑过的 CLI 根本没有配置目录，
 *     只看目录会漏判——2026-08-02 就撞上了：kimi 装着，但 ~/.kimi 还没建，
 *     安装器报「未检测到」。
 *   · **GUI 应用**（各家 IDE/桌面端）认配置目录：它们没有能在 PATH 上找到的入口。
 *
 * 两类都**不给没装的 agent 建目录**——凭空建目录会让别的工具误以为用户装了它。
 */
export function buildAgents({ home = os.homedir(), platform = process.platform, serverPath, mcpLauncher, lang = activeLang }) {
  /**
   * 通过 CLI 二进制注册的客户端（Claude Code 的 `claude mcp add`）必须继承**这次调用的**
   * home，否则它按自己的 $HOME 去写——受控 home 下调用会直接写穿到用户真实的
   * ~/.claude.json，留下一条指向临时目录的悬空条目（本仓库的测试因此整份跑在一条
   * 摘掉了 claude 的 PATH 上，见 scripts/test-agents.mjs 顶部；那条自保留着不动，
   * 这里补的是另一层：真有人拿到 claude 二进制时，子进程也得认我们给的 home）。
   * home 就是真家目录时原样传 process.env，不平白改环境。
   */
  const childEnv =
    home === os.homedir() ? process.env : { ...process.env, HOME: home, USERPROFILE: home };
  const claudeBin = findOnPath("claude", platform);
  const claudeJson = path.join(home, ".claude.json");
  /**
   * 跑 `claude mcp add/remove`。
   *
   * Windows 上 claude 的落盘形态多半是 npm 的 shim（claude.cmd）——批处理不是可执行文件，
   * 而 Node 20.12+/22+ 修 CVE-2024-27980 之后不带 shell 直接 spawn .cmd 会抛 EINVAL，
   * 于是「注册 Claude Code」在 Windows 上必然失败，然后退回直接编辑 ~/.claude.json。
   * 那条兜底其实也能用，但它把一个纯环境问题打成了一句吓人的红字。
   *
   * shell:true 的代价：Node 不再替你转义参数——命令行就是 file 和 args 用空格拼起来。
   * 所以这条路上每一项都得自己按 cmd 的规则加引号（服务器路径来自家目录，带空格是常态）。
   *
   * 而且是**整条命令拼成一个字符串**传给 execFileSync，不走 args 数组：Node 24 对
   * 「shell:true 且传了 args」会打一条 DEP0190 弃用警告到 stderr，安装器的输出里
   * 平白多一段吓人的红字。拼成一个字符串走的是同一条 cmd /d /s /c "…"，没有警告。
   *
   * 非 .cmd/.bat（macOS 的可执行文件、Windows 上原生分发的 claude.exe）走原来那条路，
   * 一个字符都不动：那条路上参数是按数组传的，本来就没有引号问题。
   *
   * 判据用的是 platform 参数而不是 process.platform：整个模块的平台行为都由它决定，
   * 测试正是靠传 platform 把行为钉死在一套形状上。真实用户两者永远相等。
   */
  const claudeNeedsShell = platform === "win32" && /\.(cmd|bat)$/i.test(claudeBin || "");
  const cmdq = (s) => (/[\s&|<>^"()]/.test(String(s)) ? `"${String(s).replace(/"/g, `""`)}"` : String(s));
  const runClaude = (args) =>
    claudeNeedsShell
      ? execFileSync([claudeBin, ...args].map(cmdq).join(" "), {
          stdio: "pipe",
          env: childEnv,
          shell: true,
          windowsHide: true,
        })
      : execFileSync(claudeBin, args, { stdio: "pipe", env: childEnv });
  // Windows 的 GUI 应用配置住 %APPDATA%（Roaming），不是 ~/.config。
  // 必须从 home 参数推导，不能直接抓 process.env.APPDATA——测试靠换 home 把探测
  // 关进沙盒，抓了环境变量就会在「干净 HOME」里认出用户真装的客户端。
  // 只有 home 就是真家目录时才信环境变量（APPDATA 可能被用户重定位过）。
  const appData =
    process.env.APPDATA && home === os.homedir() ? process.env.APPDATA : path.join(home, "AppData", "Roaming");
  const desktopConfig =
    platform === "darwin"
      ? path.join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json")
      : platform === "win32"
        ? path.join(appData, "Claude", "claude_desktop_config.json")
        : path.join(home, ".config", "Claude", "claude_desktop_config.json");
  // WorkBuddy 是 Electron 桌面端（CodeBuddy 引擎）。自定义 MCP server 读的是
  // ~/.workbuddy/mcp.json（**非隐藏**）：二进制里 readCustomMcpConfig 走的正是
  // get customMcpConfigPath() { path.join(configDir, "mcp.json") }，UI 的
  // 「载入示例 MCP Apps」也 append 到这里，条目形状带 type/disabled——真机上
  // 能用的条目就在这个文件里，形状即证。
  //
  // 同目录那个隐藏的 .mcp.json 是 WorkBuddy 自己的**输出**文件：每次启动
  // writeProxyMcpConfig 把 connector-proxy 聚合条目写进去（只删它自己的
  // connector:* 键、其余原样保留）。往里写注册条目它根本不当输入读——
  // 本项目从第一版就写错在那里：真机上 agent-in-chrome 能用，靠的是用户在
  // UI 里另存到 mcp.json 的那一份，安装器写的条目一直躺着没人读
  // （2026-09-01 拆二进制取证 + 真机对照确认）。安装时顺带把写错地方的
  // 旧条目摘掉。
  const workbuddyConfig = path.join(home, ".workbuddy", "mcp.json");
  const workbuddyLegacyConfig = path.join(home, ".workbuddy", ".mcp.json");
  // WorkBuddy **AI**（国际版）与国内版是同一份代码，只换数据目录：cli/product.json 的
  // dataFolderName 国内版是 `.workbuddy`、国际版是 `.workbuddy-ai`（本机两个 build 的
  // product.json 逐字对照过）。所以自定义 MCP 的落点是 ~/.workbuddy-ai/mcp.json，
  // 条目形状与国内版**逐字相同**——同 readCustomMcpConfig / 同 mcp-approvals 信任闸
  // （2026-09-15 拆 app.asar 取证 + 真机日志对照）。没有 legacy 要清：历史上写错的
  // 那个隐藏 .mcp.json 只落在国内版目录下，国际版我们从来没写过。
  const workbuddyAiConfig = path.join(home, ".workbuddy-ai", "mcp.json");
  // ZCode 桌面端：注册在自家 cli 配置里，段落是 mcp.servers（不是顶层 mcpServers）
  const zcodeConfig = path.join(home, ".zcode", "cli", "config.json");
  // 下面三家的路径与形状都按各自官方文档，2026-08 核对：
  //   opencode   ~/.config/opencode/opencode.json   段落 mcp，条目 {type:"local", command:[...]}
  //   Kimi CLI   ~/.kimi/mcp.json                   标准 mcpServers
  //   Gemini CLI ~/.gemini/settings.json            标准 mcpServers（和别的配置同住一个文件）
  const opencodeConfig = path.join(home, ".config", "opencode", "opencode.json");
  const kimiConfig = path.join(home, ".kimi", "mcp.json");
  const geminiConfig = path.join(home, ".gemini", "settings.json");
  // Antigravity（Google 的 agentic IDE；同门的桌面客户端和 agy CLI 共用这一份全局
  // MCP 配置）。路径与形状按官方文档（antigravity.google/docs/mcp/），并经本机
  // app bundle 里硬编码的 joinPath(home, ".gemini", "config", "mcp_config.json")
  // 旁证（2026-09-05）。条目是标准 mcpServers（command/args/env），没有 type/enabled
  // 字段——previewJson(desktopEntry) 写出的形状正好合法。它自己也会 read-merge-write
  // 这份文件（MCP Store 装卸、工具开关都是），好在 installJsonEntry 只动我们自己的键。
  // 旧版 v1.x 用过 ~/.codeium/antigravity/mcp_config.json，本项目从未写过那里，不清理。
  const antigravityConfig = path.join(home, ".gemini", "config", "mcp_config.json");
  // Cursor（~/.cursor/mcp.json）和 Windsurf（~/.codeium/windsurf/mcp_config.json）：
  // 两者均为 GUI IDE，拿不到终端 PATH，走固化 node 绝对路径的 launcher，条目为标准 mcpServers。
  const cursorConfig = path.join(home, ".cursor", "mcp.json");
  const windsurfConfig = path.join(home, ".codeium", "windsurf", "mcp_config.json");
  // Qoder CLI：官方文档明写用户级 MCP 配置在 ~/.qoder-cn/settings.json（和 Gemini 一样，
  // settings.json 里还住着别的设置，所以只碰 mcpServers 这一个键）。
  // Qoder **IDE** 的配置路径官方没公开、且和 CLI 分家（他们论坛上就有人撞上），
  // 所以这里只接 CLI 那条；IDE 走 install 收尾打印的那段复制粘贴。
  // Qoder CLI（`qodercli`）：2026-08-01 装上真机实测——`qodercli mcp add -s user` 写的是
  // **~/.qoder/settings.json**，`qodercli mcp get` 也把 Location 打成这个路径，Status: ✓ Connected。
  // 之前按国内版文档（docs.qoder.cn）填的 ~/.qoder-cn/settings.json 是错的，国际版不用那个目录。
  //
  // 注意 ~/.qoder 是 IDE 和 CLI **共用**的目录（IDE 读 mcp.json，CLI 读 settings.json），
  // 所以不能拿目录存在当 CLI 的判据——只装了 IDE 的人会被误判。认它自己的二进制。
  const qoderCliConfig = path.join(home, ".qoder", "settings.json");
  const qoderCliBin = findOnPath("qodercli", platform) || (fs.existsSync(path.join(home, ".qoder", "bin", "qodercli")) ? path.join(home, ".qoder", "bin", "qodercli") : null);
  // 国内版三件套（2026-08-01 全部装上真机取证）：
  //   Qoder CN CLI  ~/.qoder-cn/settings.json —— `qoderclicn mcp get` 打出 Location + ✓ Connected
  //   Qoder CN IDE  ~/.qoder-cn/mcp.json      —— 与国际版同一段代码，只是 dataFolderName 从 .qoder 变成 .qoder-cn
  //   Trae CN       Application Support/Trae CN/User/mcp.json —— 同上，nameShort 从 Trae 变成 Trae CN
  //
  // 后两条**只有路径是实测的（product.json + main.js 里同一段 mcpResource），连通性没验**：
  // 两个 CN 应用都停在登录页，不登录就不起扩展宿主，而登录要用户本人的账号。
  /**
   * Qoder IDE 的 MCP 用户配置有**两个候选位置**，得挑对了写（2026-08-01 两版真机实测）：
   *
   *   A. 数据目录     ~/.qoder/mcp.json、~/.qoder-cn/mcp.json
   *   B. QODER_HOME   ~/Library/Application Support/{Qoder,QoderCN}/SharedClientCache/mcp.json
   *
   * 二进制里那三句话解释了它们的关系：
   *   "copy data: source mcp.json does not exist, skip"
   *   "copy data: target mcp.json already exists, skip"
   *   "QODER_HOME (cosy home holding cache/db/local.db); e.g. …/Qoder/SharedClientCache"
   * —— A 只是**首启时的迁移源**，一旦 B 存在就再也不看 A 了。
   *
   * 实测：国际版没有 B，写 A 就通（拉起 server、缓存 toolCount:36）；CN 版有 B，
   * 写 A 完全没反应（它缓存的 userConfigMD5 一直等于空壳 B 的哈希），改写 B 立刻拉起。
   * 所以规则是：**B 存在就写 B，否则写 A**（写 A 之后首启会自己迁过去）。
   */
  // B 的位置**按平台分**，和上面 Claude Desktop / Trae 一样：这一段的路径是在 macOS 上
  // 取证的，但 Qoder 有 Windows / Linux 版。写死 ~/Library/… 的后果不是报错——
  // 那条路径在别的系统上永远不存在，于是永远退回 A，而 Qoder 首启迁移到 B 之后就
  // 再也不看 A 了（见上面二进制里那三句）：注册看着成功，实际那台机器上永不生效。
  const qoderLive = (dataFolder, appDataName) => {
    const b =
      platform === "darwin"
        ? path.join(home, "Library", "Application Support", appDataName, "SharedClientCache", "mcp.json")
        : platform === "win32"
          ? path.join(appData, appDataName, "SharedClientCache", "mcp.json")
          : path.join(home, ".config", appDataName, "SharedClientCache", "mcp.json");
    const a = path.join(home, dataFolder, "mcp.json");
    return { live: fs.existsSync(b) ? b : a, all: [a, b] };
  };
  const qoderIde = qoderLive(".qoder", "Qoder");
  const qoderIdeConfig = qoderIde.live;
  const qoderCnCliConfig = path.join(home, ".qoder-cn", "settings.json");
  const qoderCnCliBin = findOnPath("qoderclicn", platform) || (fs.existsSync(path.join(home, ".qoder-cn", "bin", "qoderclicn")) ? path.join(home, ".qoder-cn", "bin", "qoderclicn") : null);
  const qoderCnIde = qoderLive(".qoder-cn", "QoderCN");
  const qoderCnIdeConfig = qoderCnIde.live;
  const traeCnConfig =
    platform === "darwin"
      ? path.join(home, "Library", "Application Support", "Trae CN", "User", "mcp.json")
      : platform === "win32"
        ? path.join(appData, "Trae CN", "User", "mcp.json")
        : path.join(home, ".config", "Trae CN", "User", "mcp.json");
  // 下面两家是 2026-08-01 在本机装上真机实测的（装应用 → 写配置 → 重启 → 看它的日志）：
  //
  //   Trae      ~/Library/Application Support/Trae/User/mcp.json
  //             VS Code fork，main.js 里 `mcpResource: lt(i,"mcp.json")`，i 是用户 profile 目录。
  //             实测日志：MCPServerManager#start Connecting… → Connected. → 列出全部 36 个工具。
  //             （曾以为它把配置存在 ModularData/ai-agent/MCPT/*/data.bin 里——那是旧版残留，结论已作废。）
  //
  //   Qoder IDE ~/.qoder/mcp.json
  //             应用首启就自己建出 {"mcpServers":{}}；它的扩展日志写着
  //             「external managed by global mcpconfig」，外部 server 按会话惰性拉起。
  const traeConfig =
    platform === "darwin"
      ? path.join(home, "Library", "Application Support", "Trae", "User", "mcp.json")
      : platform === "win32"
        ? path.join(appData, "Trae", "User", "mcp.json")
        : path.join(home, ".config", "Trae", "User", "mcp.json");
  const codexConfig = path.join(home, ".codex", "config.toml");

  /**
   * Claude Code 的 user scope 注册到位了没有——直接看 ~/.claude.json 里我们那条键。
   * `claude mcp add --scope user` 和「没有 CLI 时直接编辑」这两条路落点都是这里，
   * 所以看文件比看「哪条路走通了」更硬：它答的是结果，不是过程。
   */
  const userScopeRegistered = () => {
    try {
      return !!JSON.parse(fs.readFileSync(claudeJson, "utf8"))?.mcpServers?.[MCP_NAME];
    } catch {
      return false; // 文件不存在 / 不是合法 JSON：注册不算到位
    }
  };
  /** 桌面端配置里现在有没有我们那条（判断该「不写」还是该「摘掉」） */
  const desktopHasOurs = () => {
    try {
      const m = JSON.parse(fs.readFileSync(desktopConfig, "utf8"))?.mcpServers;
      return !!m && OUR_NAMES.some((n) => !!m[n]);
    } catch {
      return false;
    }
  };
  const DESKTOP_WHY = L(
    `同名连接器会抢走桌面端里 Claude Code 会话的工具命名空间（那个会话自己拉起了 server 却用不上，` +
      `四段身份全断、多轮对话共用一个 sid）；而桌面端的本地 agent 模式跑的就是 Claude Code 引擎、` +
      `带 --setting-sources=user,project,local，user scope 那条它自己就读得到`,
    `a same-name Desktop connector shadows Claude Code user-scope tools inside Claude Desktop's local agent sessions; ` +
      `Desktop's local agent mode already reads Claude Code's user-scope registration directly`,
    lang
  );

  const nodeEntry = { command: "node", args: [serverPath] };
  const ZCODE_SECTION = ["mcp", "servers"];
  const OPENCODE_SECTION = ["mcp"];
  /**
   * GUI 客户端拉起启动器的那对 command/args。
   *
   * macOS/Linux：启动器是带 shebang、有可执行位的 .sh，直接当 command 就行。
   * Windows：启动器是 .bat。批处理**不是**可执行文件——execve 那一层认不了它，
   *   谁去 spawn 谁负责套一层 cmd.exe。而且 Node 20.12+/22+ 修 CVE-2024-27980 之后，
   *   不带 shell 直接 spawn .bat 会抛 EINVAL（不是跑失败，是起不来），
   *   各家客户端的 stdio transport 大多就是那样 spawn 的。
   *   所以写成 {"command":"cmd","args":["/c", 启动器]}：这是各家都咽得下的最大公约数，
   *   命令行由 cmd 自己解析，路径里的空格靠它的引号规则兜住（我们写的是一个独立的
   *   argv 项，客户端把它转成命令行时会自己加引号）。
   *
   * 未逐家实测：本机没装这些 GUI 客户端的 Windows 版（Claude Desktop / Trae /
   * Qoder / ZCode / WorkBuddy），形状是按「cmd /c 是 Windows 上 stdio MCP 的通行写法」
   * 推的。哪家真机验过了，就把结论补在这条注释里。
   *
   * 展开成 { command, args } 两个键（顺序也照旧）：条目是按 JSON.stringify 逐字比对
   * 「有没有变」的，凭空调换键序会让每台老机器都被判成「要改」，白备份一遍。
   */
  const guiEntry = () =>
    platform === "win32"
      ? { command: "cmd", args: ["/c", mcpLauncher] }
      : { command: mcpLauncher, args: [] };
  // ZCode 是 GUI 应用（拿不到终端 PATH），所以走 launcher；timeoutMs 跟它自己的默认对齐
  const zcodeDesktopEntry = { type: "stdio", ...guiEntry(), timeoutMs: 60000 };
  // opencode：command 是一个数组（可执行文件 + 参数），且必须显式 enabled
  const opencodeEntry = { type: "local", command: ["node", serverPath], enabled: true };
  // Claude Code 用户级配置的条目形状（和 claude mcp add 写出来的一致）
  const claudeEntry = { type: "stdio", command: "node", args: [serverPath], env: {} };
  // GUI 应用没有终端的 PATH，`node` 常找不到——必须走固化了 node 绝对路径的 launcher
  const desktopEntry = guiEntry();
  // WorkBuddy 自家 UI 写出来的形状（真机取证）：type/disabled 都带，disabled:false 即启用
  const workbuddyEntry = { type: "stdio", ...guiEntry(), disabled: false };
  // 上面这些条目里，真正要「存在且能跑」的是启动器本身，不是 args[0]（win32 上那是 "/c"）
  const guiCheck = { execCheck: true, target: mcpLauncher, lang };
  const dshList = dshProfiles(home);

  return [
    {
      id: "claude-code",
      name: "Claude Code",
      kind: "cli",
      binOnPath: !!claudeBin,
      detected: !!claudeBin || fs.existsSync(claudeJson),
      configPaths: [claudeJson],
      target: claudeBin
        ? L(`${claudeJson}（经 claude mcp add，scope: user）`, `${claudeJson} (via claude mcp add, scope: user)`, lang)
        : claudeJson,
      preview: claudeBin
        ? [
            L(
              `$ claude mcp remove --scope user ${MCP_NAME}   # 已注册时先清掉，失败忽略`,
              `$ claude mcp remove --scope user ${MCP_NAME}   # remove existing if present`,
              lang
            ),
            `$ claude mcp add --scope user ${MCP_NAME} -- node ${serverPath}`,
          ]
        : previewJson(claudeEntry),
      install() {
        if (claudeBin) {
          for (const n of OUR_NAMES) {
            try {
              runClaude(["mcp", "remove", "--scope", "user", n]);
            } catch {} // 没注册过就会失败，正常
          }
          try {
            runClaude(["mcp", "add", "--scope", "user", MCP_NAME, "--", "node", serverPath]);
            ok(
              L(
                `Claude Code: claude mcp add 完成（scope: user，落在 ${claudeJson}）`,
                `Claude Code: claude mcp add succeeded (scope: user, saved in ${claudeJson})`,
                lang
              )
            );
            return;
          } catch (e) {
            warn(
              L(
                `Claude Code: claude mcp add 失败（${String(e.stderr || e.message).trim().slice(0, 160)}），退回直接编辑 ${claudeJson}`,
                `Claude Code: claude mcp add failed (${String(e.stderr || e.message).trim().slice(0, 160)}), falling back to editing ${claudeJson}`,
                lang
              )
            );
          }
        }
        installJsonEntry("Claude Code", claudeJson, claudeEntry, { lang });
      },
      check() {
        // 用户级注册落在 ~/.claude.json 顶层 mcpServers，直接看文件（比起 claude mcp get 不用等 CLI 启动）
        checkJsonEntry("Claude Code", claudeJson, claudeEntry, { lang });
      },
      uninstall() {
        if (claudeBin) {
          let removedAny = false;
          for (const n of OUR_NAMES) {
            try {
              runClaude(["mcp", "remove", "--scope", "user", n]);
              removedAny = true;
            } catch {}
          }
          if (removedAny)
            ok(L(`Claude Code: claude mcp remove 完成（scope: user）`, `Claude Code: claude mcp remove succeeded (scope: user)`, lang));
        }
        // 二进制路径没走通（或没装 claude）时兜底：直接从文件里摘
        let still = false;
        try {
          const m = JSON.parse(fs.readFileSync(claudeJson, "utf8"))?.mcpServers;
          still = !!m && OUR_NAMES.some((n) => !!m[n]);
        } catch {}
        if (still) uninstallJsonEntry("Claude Code", claudeJson, { lang });
        else if (!claudeBin) skip(L("Claude Code: 本来就没注册", "Claude Code: was not registered", lang));
      },
    },
    {
      id: "claude-desktop",
      name: "Claude Desktop",
      kind: "gui",
      detected: fs.existsSync(path.dirname(desktopConfig)),
      configPaths: [desktopConfig],
      target: desktopConfig,
      get preview() {
        if (!userScopeRegistered()) return previewJson(desktopEntry);
        return desktopHasOurs()
          ? [L(`# 摘掉 mcpServers["${MCP_NAME}"]：${DESKTOP_WHY}`, `# Remove mcpServers["${MCP_NAME}"]: ${DESKTOP_WHY}`, lang)]
          : [
              L(
                `# 不写：Claude Code 已在 user scope 注册（${claudeJson}），${DESKTOP_WHY}`,
                `# Skip: Claude Code is already registered at user scope (${claudeJson}); ${DESKTOP_WHY}`,
                lang
              ),
            ];
      },
      install() {
        if (!userScopeRegistered()) return installJsonEntry("Claude Desktop", desktopConfig, desktopEntry, { lang });
        // 已经装过桌面端连接器的机器：主动摘掉它（走的是同一套备份 + 只摘我们的键）
        if (desktopHasOurs()) {
          uninstallJsonEntry("Claude Desktop", desktopConfig, { lang });
          return warn(
            L(
              `Claude Desktop: 上面这条是**主动摘掉**的 —— ${DESKTOP_WHY}`,
              `Claude Desktop: removed duplicate connector intentionally — ${DESKTOP_WHY}`,
              lang
            )
          );
        }
        skip(
          L(
            `Claude Desktop: 不注册（Claude Code 已在 user scope 注册）—— ${DESKTOP_WHY}`,
            `Claude Desktop: skipped (Claude Code user scope already registered) — ${DESKTOP_WHY}`,
            lang
          )
        );
      },
      check() {
        if (!userScopeRegistered()) return checkJsonEntry("Claude Desktop", desktopConfig, desktopEntry, guiCheck);
        if (desktopHasOurs())
          return warn(
            L(
              `Claude Desktop: 有一条和 Claude Code user scope 同名的连接器，重跑 install 会摘掉它 —— ${DESKTOP_WHY}`,
              `Claude Desktop: has a duplicate connector conflicting with Claude Code user scope; rerun install to remove it — ${DESKTOP_WHY}`,
              lang
            )
          );
        skip(
          L(
            `Claude Desktop: 有意不注册（走 Claude Code 的 user scope）`,
            `Claude Desktop: intentionally skipped (using Claude Code user scope)`,
            lang
          )
        );
      },
      uninstall: () => uninstallJsonEntry("Claude Desktop", desktopConfig, { lang }),
    },
    {
      id: "workbuddy",
      name: "WorkBuddy",
      kind: "gui",
      detected: fs.existsSync(path.join(home, ".workbuddy")),
      configPaths: [workbuddyConfig],
      target: workbuddyConfig,
      preview: previewJson(workbuddyEntry),
      install() {
        uninstallJsonEntry("WorkBuddy", workbuddyLegacyConfig, { lang });
        installJsonEntry("WorkBuddy", workbuddyConfig, workbuddyEntry, { lang });
      },
      check() {
        try {
          if (JSON.parse(fs.readFileSync(workbuddyLegacyConfig, "utf8"))?.mcpServers?.[MCP_NAME])
            warn(
              L(
                `WorkBuddy: ${workbuddyLegacyConfig} 里有一条没人读的注册（那是 WorkBuddy 自己的输出文件），重跑 install 会摘掉它`,
                `WorkBuddy: stale entry found in ${workbuddyLegacyConfig} (WorkBuddy's output file); rerun install to clean it`,
                lang
              )
            );
        } catch {}
        checkJsonEntry("WorkBuddy", workbuddyConfig, workbuddyEntry, guiCheck);
      },
      uninstall() {
        uninstallJsonEntry("WorkBuddy", workbuddyConfig, { lang });
        uninstallJsonEntry("WorkBuddy", workbuddyLegacyConfig, { lang });
      },
    },
    {
      id: "workbuddy-ai",
      name: "WorkBuddy AI",
      kind: "gui",
      detected: fs.existsSync(path.join(home, ".workbuddy-ai")),
      configPaths: [workbuddyAiConfig],
      target: workbuddyAiConfig,
      preview: previewJson(workbuddyEntry),
      install: () => installJsonEntry("WorkBuddy AI", workbuddyAiConfig, workbuddyEntry, { lang }),
      check: () => checkJsonEntry("WorkBuddy AI", workbuddyAiConfig, workbuddyEntry, guiCheck),
      uninstall: () => uninstallJsonEntry("WorkBuddy AI", workbuddyAiConfig, { lang }),
    },
    {
      id: "zcode",
      name: "ZCode",
      kind: "gui",
      detected: fs.existsSync(path.join(home, ".zcode")),
      configPaths: [zcodeConfig],
      target: zcodeConfig,
      preview: previewJson(zcodeDesktopEntry, ZCODE_SECTION),
      install: () => installJsonEntry("ZCode", zcodeConfig, zcodeDesktopEntry, { section: ZCODE_SECTION, lang }),
      check: () => checkJsonEntry("ZCode", zcodeConfig, zcodeDesktopEntry, { ...guiCheck, section: ZCODE_SECTION }),
      uninstall: () => uninstallJsonEntry("ZCode", zcodeConfig, { section: ZCODE_SECTION, lang }),
    },
    {
      id: "opencode",
      name: "opencode",
      kind: "cli",
      binOnPath: !!findOnPath("opencode", platform),
      detected: !!findOnPath("opencode", platform) || fs.existsSync(path.join(home, ".config", "opencode")),
      configPaths: [opencodeConfig],
      target: opencodeConfig,
      preview: previewJson(opencodeEntry, OPENCODE_SECTION),
      install: () => installJsonEntry("opencode", opencodeConfig, opencodeEntry, { section: OPENCODE_SECTION, lang }),
      check: () => checkJsonEntry("opencode", opencodeConfig, opencodeEntry, { section: OPENCODE_SECTION, lang }),
      uninstall: () => uninstallJsonEntry("opencode", opencodeConfig, { section: OPENCODE_SECTION, lang }),
    },
    {
      id: "kimi",
      name: "Kimi CLI",
      kind: "cli",
      binOnPath: !!findOnPath("kimi", platform),
      detected: !!findOnPath("kimi", platform) || fs.existsSync(path.join(home, ".kimi")),
      configPaths: [kimiConfig],
      target: kimiConfig,
      preview: previewJson(nodeEntry),
      install: () => installJsonEntry("Kimi CLI", kimiConfig, nodeEntry, { lang }),
      check: () => checkJsonEntry("Kimi CLI", kimiConfig, nodeEntry, { lang }),
      uninstall: () => uninstallJsonEntry("Kimi CLI", kimiConfig, { lang }),
    },
    {
      id: "gemini",
      name: "Gemini CLI",
      kind: "cli",
      binOnPath: !!findOnPath("gemini", platform),
      detected: !!findOnPath("gemini", platform) || fs.existsSync(path.join(home, ".gemini")),
      configPaths: [geminiConfig],
      target: geminiConfig,
      preview: previewJson(nodeEntry),
      install: () => installJsonEntry("Gemini CLI", geminiConfig, nodeEntry, { lang }),
      check: () => checkJsonEntry("Gemini CLI", geminiConfig, nodeEntry, { lang }),
      uninstall: () => uninstallJsonEntry("Gemini CLI", geminiConfig, { lang }),
    },
    {
      id: "antigravity",
      name: "Antigravity",
      kind: "gui",
      detected: fs.existsSync(path.join(home, ".gemini", "config")),
      configPaths: [antigravityConfig],
      target: antigravityConfig,
      preview: previewJson(desktopEntry),
      install: () => installJsonEntry("Antigravity", antigravityConfig, desktopEntry, { lang }),
      check: () => checkJsonEntry("Antigravity", antigravityConfig, desktopEntry, guiCheck),
      uninstall: () => uninstallJsonEntry("Antigravity", antigravityConfig, { lang }),
    },
    {
      id: "cursor",
      name: "Cursor",
      kind: "gui",
      detected: fs.existsSync(path.join(home, ".cursor")),
      configPaths: [cursorConfig],
      target: cursorConfig,
      preview: previewJson(desktopEntry),
      install: () => installJsonEntry("Cursor", cursorConfig, desktopEntry, { lang }),
      check: () => checkJsonEntry("Cursor", cursorConfig, desktopEntry, guiCheck),
      uninstall: () => uninstallJsonEntry("Cursor", cursorConfig, { lang }),
    },
    {
      id: "windsurf",
      name: "Windsurf",
      kind: "gui",
      detected: fs.existsSync(path.join(home, ".codeium", "windsurf")),
      configPaths: [windsurfConfig],
      target: windsurfConfig,
      preview: previewJson(desktopEntry),
      install: () => installJsonEntry("Windsurf", windsurfConfig, desktopEntry, { lang }),
      check: () => checkJsonEntry("Windsurf", windsurfConfig, desktopEntry, guiCheck),
      uninstall: () => uninstallJsonEntry("Windsurf", windsurfConfig, { lang }),
    },
    {
      id: "qoder-cli",
      name: "Qoder CLI",
      kind: "cli",
      binOnPath: !!qoderCliBin,
      detected: !!qoderCliBin,
      configPaths: [qoderCliConfig],
      target: qoderCliConfig,
      preview: previewJson(nodeEntry),
      install: () => installJsonEntry("Qoder CLI", qoderCliConfig, nodeEntry, { lang }),
      check: () => checkJsonEntry("Qoder CLI", qoderCliConfig, nodeEntry, { lang }),
      uninstall: () => uninstallJsonEntry("Qoder CLI", qoderCliConfig, { lang }),
    },
    {
      id: "qoder-cli-cn",
      name: "Qoder CN CLI",
      kind: "cli",
      binOnPath: !!qoderCnCliBin,
      detected: !!qoderCnCliBin,
      configPaths: [qoderCnCliConfig],
      target: qoderCnCliConfig,
      preview: previewJson(nodeEntry),
      install: () => installJsonEntry("Qoder CN CLI", qoderCnCliConfig, nodeEntry, { lang }),
      check: () => checkJsonEntry("Qoder CN CLI", qoderCnCliConfig, nodeEntry, { lang }),
      uninstall: () => uninstallJsonEntry("Qoder CN CLI", qoderCnCliConfig, { lang }),
    },
    {
      id: "qoder-ide-cn",
      name: "Qoder CN IDE",
      kind: "gui",
      detected: fs.existsSync(path.join(home, ".qoder-cn")),
      configPaths: [qoderCnIdeConfig],
      target: qoderCnIdeConfig,
      preview: previewJson(desktopEntry),
      install: () => installJsonEntry("Qoder CN IDE", qoderCnIdeConfig, desktopEntry, { lang }),
      check: () => checkJsonEntry("Qoder CN IDE", qoderCnIdeConfig, desktopEntry, guiCheck),
      uninstall: () => qoderCnIde.all.filter((f) => fs.existsSync(f)).forEach((f) => uninstallJsonEntry("Qoder CN IDE", f, { lang })),
    },
    {
      id: "trae-cn",
      name: "Trae CN",
      kind: "gui",
      detected: fs.existsSync(path.dirname(traeCnConfig)),
      configPaths: [traeCnConfig],
      target: traeCnConfig,
      preview: previewJson(desktopEntry),
      install: () => installJsonEntry("Trae CN", traeCnConfig, desktopEntry, { lang }),
      check: () => checkJsonEntry("Trae CN", traeCnConfig, desktopEntry, guiCheck),
      uninstall: () => uninstallJsonEntry("Trae CN", traeCnConfig, { lang }),
    },
    {
      id: "qoder-ide",
      name: "Qoder IDE",
      kind: "gui",
      detected: fs.existsSync(path.join(home, ".qoder")),
      configPaths: [qoderIdeConfig],
      target: qoderIdeConfig,
      preview: previewJson(desktopEntry),
      install: () => installJsonEntry("Qoder IDE", qoderIdeConfig, desktopEntry, { lang }),
      check: () => checkJsonEntry("Qoder IDE", qoderIdeConfig, desktopEntry, guiCheck),
      uninstall: () => qoderIde.all.filter((f) => fs.existsSync(f)).forEach((f) => uninstallJsonEntry("Qoder IDE", f, { lang })),
    },
    {
      id: "trae",
      name: "Trae",
      kind: "gui",
      detected: fs.existsSync(path.dirname(traeConfig)),
      configPaths: [traeConfig],
      target: traeConfig,
      preview: previewJson(desktopEntry),
      install: () => installJsonEntry("Trae", traeConfig, desktopEntry, { lang }),
      check: () => checkJsonEntry("Trae", traeConfig, desktopEntry, guiCheck),
      uninstall: () => uninstallJsonEntry("Trae", traeConfig, { lang }),
    },
    {
      id: "deepseek-harness",
      name: "DeepSeek Harness",
      kind: "gui",
      detected: dshList.length > 0,
      configPaths: dshList.map((p) => p.patchFile),
      target: dshList.map((p) => p.patchFile).join(isZh(lang) ? "、" : ", ") || path.join(home, ".dsh", "profiles"),
      preview: dshBlock(mcpLauncher, guiEntry(), lang),
      install() {
        for (const p of dshProfiles(home))
          dshInstallProfile(`DeepSeek Harness (${p.name})`, p.patchFile, mcpLauncher, guiEntry(), lang);
      },
      check() {
        for (const p of dshProfiles(home)) dshCheckProfile(`DeepSeek Harness (${p.name})`, p.patchFile, mcpLauncher, lang);
      },
      uninstall() {
        for (const p of dshProfiles(home)) dshUninstallProfile(`DeepSeek Harness (${p.name})`, p.patchFile, lang);
      },
    },
    {
      id: "codex",
      name: "Codex CLI",
      kind: "cli",
      detected: fs.existsSync(path.join(home, ".codex")),
      configPaths: [codexConfig],
      target: codexConfig,
      preview: codexBlock(serverPath, lang),
      install: () => codexInstall("Codex CLI", codexConfig, serverPath, lang),
      check: () => codexCheck("Codex CLI", codexConfig, serverPath, lang),
      uninstall: () => codexUninstall("Codex CLI", codexConfig, lang),
    },
  ];
}

// ------------------------------------------------------------------ 主入口

/*
 * mode: "install" | "check" | "uninstall"
 * opts: { serverPath, mcpLauncher, yes, agents（id 数组或 null）, noAgents, home, platform, lang }
 *
 * 返回 { installed, skipped, cancelled }（id 数组 / 布尔）——装完那一屏要能说出
 * 「注册了哪几家、怎么单独摘掉」。默认全装的正当性全靠这句话，不能只在日志里一闪而过。
 */
export async function runAgents(mode, opts = {}) {
  activeLang = opts.lang ?? null;
  agentProblems = 0;
  const lang = activeLang;
  const platform = opts.platform || process.platform;
  const empty = { installed: [], skipped: [], failed: [], cancelled: false };
  if (opts.noAgents) {
    skip(L("按 --no-agents 跳过 agent 注册", "Skipped agent registration (--no-agents)", lang));
    if (mode === "install") printGenericSnippet(opts.serverPath, opts.mcpLauncher, platform, lang);
    return empty;
  }
  const agents = buildAgents({ ...opts, lang });
  const known = new Set(agents.map((a) => a.id));
  const only = opts.agents ? new Set(opts.agents) : null;
  if (only) {
    for (const id of only)
      if (!known.has(id))
        warn(
          L(
            `--agents 里的 "${id}" 不认识（可选：${[...known].join(", ")}）`,
            `Unknown client id "${id}" in --agents (valid: ${[...known].join(", ")})`,
            lang
          )
        );
  }

  const targets = [];
  for (const a of agents) {
    if (only && !only.has(a.id)) {
      skip(L(`${a.name}: 按 --agents 跳过`, `${a.name}: skipped (--agents filter)`, lang));
      continue;
    }
    if (!a.detected) {
      skip(L(`${a.name}: 未检测到`, `${a.name}: not detected`, lang));
      continue;
    }
    if (mode === "check") {
      a.check();
      continue;
    }
    if (mode === "uninstall") {
      a.uninstall();
      continue;
    }
    targets.push(a);
  }

  if (mode !== "install") return empty;
  if (!targets.length) {
    skip(L("没有探测到任何已安装的 agent 客户端", "No built-in AI client detected", lang));
    printGenericSnippet(opts.serverPath, opts.mcpLauncher, platform, lang);
    return empty;
  }

  // 一屏列全、默认全选、回车确认。--yes / 非 TTY（agent 代跑、CI）不进交互，直接全装：
  // 那些场景下没人在键盘前面，挂着等按键就是永远不返回。
  const input = opts.input || process.stdin;
  const output = opts.output || process.stdout;
  const interactive = !opts.yes && !!input.isTTY;
  let chosen = targets.map((_, i) => i);
  if (interactive) {
    const picked = await pickMulti(
      targets.map((a) => ({ label: a.name, note: a.target })),
      {
        title: L(
          `\n  探测到 ${targets.length} 个客户端，默认\x1b[1m全部注册\x1b[0m。不想装哪个就取消勾选：`,
          `\n  Detected ${targets.length} client(s), \x1b[1mall selected\x1b[0m by default. Uncheck any to skip:`,
          lang
        ),
        input,
        output,
        platform,
        lang,
      }
    );
    if (picked === null) {
      warn(L("已取消，没有改动任何配置文件", "Cancelled; no client config files were modified", lang));
      return { installed: [], skipped: targets.map((a) => a.id), failed: [], cancelled: true };
    }
    chosen = picked;
  }

  const pickedSet = new Set(chosen);
  const installed = [];
  const skipped = [];
  const failedIds = [];
  for (let i = 0; i < targets.length; i++) {
    const a = targets[i];
    if (!pickedSet.has(i)) {
      skip(L(`${a.name}: 按你的选择跳过`, `${a.name}: skipped by selection`, lang));
      skipped.push(a.id);
      continue;
    }
    console.log(
      L(
        `  \x1b[1m${a.name}\x1b[0m — 将修改 ${a.target}`,
        `  \x1b[1m${a.name}\x1b[0m — will update ${a.target}`,
        lang
      )
    );
    for (const line of a.preview) console.log(`      ${line}`);
    try {
      if (a.install() === false) failedIds.push(a.id);
      else installed.push(a.id);
    } catch (e) {
      bad(
        L(
          `${a.name}: 写入失败（${e.message}），跳过它继续装别的`,
          `${a.name}: write failed (${e.message}), skipping to continue`,
          lang
        )
      );
      failedIds.push(a.id);
    }
  }

  printGenericSnippet(opts.serverPath, opts.mcpLauncher, platform, lang);
  return { installed, skipped, failed: failedIds, cancelled: false };
}

function printGenericSnippet(serverPath, mcpLauncher, platform = process.platform, lang = activeLang) {
  const guiSnippet =
    platform === "win32"
      ? { command: "cmd", args: ["/c", mcpLauncher || serverPath] }
      : { command: mcpLauncher || serverPath, args: [] };
  const cliSnippet = { command: "node", args: [serverPath] };
  console.log(
    L(
      `\n  其他未收录 MCP 客户端手动登记（stdio）：\n` +
        `    · GUI / IDE 客户端（推荐，固化 node 绝对路径，防找不到 PATH）：\n` +
        `      { "mcpServers": { "${MCP_NAME}": ${JSON.stringify(guiSnippet)} } }\n` +
        `    · CLI 客户端（或用 npx -y ${PKG_NAME} serve）：\n` +
        `      { "mcpServers": { "${MCP_NAME}": ${JSON.stringify(cliSnippet)} } }\n` +
        `    运行 npx -y ${PKG_NAME}@latest check --json --offline 可获取完整机器可读配置与 skill 路径。`,
      `\n  Manual stdio MCP setup for unlisted clients:\n` +
        `    · GUI / IDE clients (recommended; pins absolute node path for GUI apps without shell PATH):\n` +
        `      { "mcpServers": { "${MCP_NAME}": ${JSON.stringify(guiSnippet)} } }\n` +
        `    · CLI clients (or use "npx -y ${PKG_NAME} serve"):\n` +
        `      { "mcpServers": { "${MCP_NAME}": ${JSON.stringify(cliSnippet)} } }\n` +
        `    Run \`npx -y ${PKG_NAME}@latest check --json --offline\` for complete machine-readable config & skill paths.`,
      lang
    )
  );
}

function normSlashLower(s) {
  return String(s || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function entryMentionsDir(node, dirNorm) {
  if (typeof node === "string") {
    const v = normSlashLower(node);
    return v === dirNorm || v.includes(`${dirNorm}/`);
  }
  if (Array.isArray(node)) return node.some((x) => entryMentionsDir(x, dirNorm));
  if (node && typeof node === "object") return Object.values(node).some((v) => entryMentionsDir(v, dirNorm));
  return false;
}

function filePointsToLegacyRuntime(file, dirNorm) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return false;
  }
  // JSON 配置：解析后只看 OUR_NAMES 条目里的字符串，避免误伤其他 server 的路径
  try {
    const cfg = parseJsonOrEmpty(text);
    const hits = findOurEntries(cfg);
    return hits.some((h) => entryMentionsDir(getIn(cfg, h.path), dirNorm));
  } catch {}
  // Codex TOML：只看我们那张表
  const lines = text.split("\n");
  const toml = codexFindBlock(lines);
  if (toml) {
    const block = lines.slice(toml.start, toml.end).join("\n").replace(/\\\\/g, "\\");
    if (entryMentionsDir(block, dirNorm)) return true;
  }
  // DeepSeek Harness YAML：只看我们的列表项
  for (const r of dshItemRanges(lines)) {
    const item = lines.slice(r.start, r.end).join("\n");
    if (dshItemIsOurs(item) && entryMentionsDir(item, dirNorm)) return true;
  }
  return false;
}

function agentConfigFiles(agent) {
  if (Array.isArray(agent.configPaths) && agent.configPaths.length) return agent.configPaths;
  return String(agent.target || "")
    .replace(/\s*(?:（[^）]*）|\(via [^)]*\))\s*$/i, "")
    .split(/[、,]/)
    .map((s) => s.replace(/[（(].*$/, "").trim())
    .filter(Boolean);
}

/**
 * 仅重指已注册到旧运行时目录（~/.agent-in-chrome/agent-in-chrome）的客户端配置。
 *
 * 用于 `--no-agents`（例如后台自动更新 `auto-update.mjs`）叠加旧目录迁移的场景：
 * 绝不替用户新增任何原本没注册的客户端，但把已经指向即将被迁移清理的旧运行时的
 * 现有配置原地重指到新运行时目录，避免重连 MCP 时 ENOENT 断链。
 */
export function repointLegacyAgents({
  home = os.homedir(),
  platform = process.platform,
  serverPath,
  mcpLauncher,
  legacyRuntimeDir,
  lang = activeLang,
} = {}) {
  activeLang = lang;
  const dirNorm = normSlashLower(legacyRuntimeDir);
  if (!dirNorm) return { repointed: [], failed: [] };
  const agents = buildAgents({ home, platform, serverPath, mcpLauncher, lang });
  const repointed = [];
  const failed = [];
  for (const a of agents) {
    if (!a.detected) continue;
    const files = agentConfigFiles(a);
    if (!files.some((f) => filePointsToLegacyRuntime(f, dirNorm))) continue;
    try {
      if (a.install() === false) failed.push(a.id);
      else repointed.push(a.id);
    } catch (e) {
      bad(L(`${a.name}: 迁移重指失败（${e.message}）`, `${a.name}: migration repoint failed (${e.message})`, lang));
      failed.push(a.id);
    }
  }
  return { repointed, failed };
}
