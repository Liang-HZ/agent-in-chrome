#!/usr/bin/env node
/**
 * `prepublishOnly` 与 `npm run check:privacy` 统一安全/完整性闸（零外部依赖）。
 *
 * 检查四类硬不变量（任意命中即拒绝发布，退出码 1，详情输出到 stderr）：
 *   1. 六处版本号严格一致：
 *      extension/manifest.json、extension/sw.js、mcp/server.mjs、package.json、
 *      .claude-plugin/plugin.json、server.json（含 packages[0].version）。
 *   2. 禁止本地私钥或遗留内部文件存在于仓库树中（ext-key.pem、.mcp.json、
 *      内部文档目录与旧双仓遗留文件）。
 *   3. 通用隐私扫描（真实用户名路径、非白名单邮箱、QQ/大陆手机号、公网 IPv4、
 *      PEM 私钥/令牌前缀、已废弃内部文档死链），并可选加载本机外部去敏清单
 *      （STAGEFINCH_PRIVACY_DENYLIST 或 ~/.config/stagefinch/privacy-denylist.txt，
 *      仓库内绝不自带任何去敏词表）。
 *   4. 结构完整性：Markdown/HTML 相对链接与仓库内反引号路径可解析；
 *      package.json 的 scripts 与 files 正向条目均存在于仓库树中（正确跳过 ! 否定项与通配符）。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const SKIP_DIRS = new Set([".git", "node_modules", "dist"]);
const BINARY_EXT = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico",
  ".zip", ".crx", ".woff", ".woff2", ".ttf", ".pdf",
]);

/* ────────────────────────── 白名单与通用隐私规则 ────────────────────────── */

export const ALLOW_LITERAL = [
  /^liang@liangai\.org$/i,
  /^([a-z0-9-]+\.)*liangai\.org$/i,
  /^([a-z0-9-]+\.)*stagefinch\.dev$/i,
  /^Liang-HZ$/,
];

export const PLACEHOLDER_USERS = new Set([
  "u", "<u>", "x", "y", "z", "me", "you", "user", "users", "someone", "test",
  "runner", "alice", "bob", "USER", "HOME", "<user>", "…",
]);

const IP_ALLOW = [
  /^127\./, /^0\.0\.0\.0$/, /^255\.255/, /^10\./, /^192\.168\./,
  /^172\.(1[6-9]|2[0-9]|3[01])\./, /^169\.254\./, /^224\./, /^239\./,
  /^0\.0\.0\.\d+$/, /^1\.2\.3\.4$/, /^203\.0\.113\./, /^198\.51\.100\./, /^192\.0\.2\./,
];

const VERSIONISH = /(version|版本|newer|older|semver|Chrome\/|HeadlessChrome\/|Chromium\/|Safari\/|Edg\/)/i;

// 避免自身源码字面量命中规则，按片段组装正则
const PRIVATE_DOC_RE = new RegExp(
  "docs" + "\\/internal|(?<![\\w-])(DE" + "SIGN|RUN" + "BOOK)\\.md",
  "g",
);
const SECRET_RE = new RegExp(
  "-{5}BEGIN [A-Z ]*(PRIVATE KEY|CERTIFICATE)-{5}" +
    "|\\bsk-[A-Za-z0-9]{16,}" +
    "|\\bghp_[A-Za-z0-9]{20,}" +
    "|\\bnpm_[A-Za-z0-9]{20,}" +
    "|\\bxox[baprs]-[A-Za-z0-9-]{10,}",
  "g",
);

export const RULES = [
  {
    id: "email",
    re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
    why: "邮箱地址",
    ok: (hit) =>
      ALLOW_LITERAL.some((r) => r.test(hit)) ||
      /@(example\.(com|org|net)|test|localhost|b\.co|y\.com|z\.co)$/i.test(hit) ||
      /^(zhang|a|x|z|foo|me|abc)@/i.test(hit) ||
      /^@/.test(hit),
  },
  {
    id: "qq-email",
    re: new RegExp("\\b[1-9][0-9]{4,11}@q" + "q\\.com\\b", "gi"),
    why: "QQ 邮箱",
  },
  {
    id: "phone-cn",
    re: /(?<![0-9])1[3-9][0-9]{9}(?![0-9])/g,
    why: "中国大陆手机号",
    ok: (hit) => /^1[3-9][0-9]0{8}$/.test(hit),
  },
  {
    id: "user-path",
    re: /\/Users\/([A-Za-z0-9_.<>-]+)/g,
    why: "macOS 用户主目录绝对路径（含非占位用户名）",
    ok: (hit) => PLACEHOLDER_USERS.has(hit.slice("/Users/".length)),
  },
  {
    id: "home-path-win",
    re: /[A-Z]:\\Users\\([A-Za-z0-9_.<>-]+)/g,
    why: "Windows 用户目录绝对路径（含非占位用户名）",
    ok: (hit) => PLACEHOLDER_USERS.has(hit.split("\\").pop()),
  },
  {
    id: "ipv4",
    re: /(?<![0-9.A-Za-z_-])((?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.){3}(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)(?![0-9.A-Za-z_-])/g,
    why: "公网 IPv4 地址",
    ok: (hit, line) => IP_ALLOW.some((r) => r.test(hit)) || VERSIONISH.test(line),
  },
  {
    id: "secret",
    re: SECRET_RE,
    why: "密钥 / 令牌形态",
    ok: (hit, line) => /BEGIN/.test(hit) && /(writeFileSync|fixture|假|测试|mock)/i.test(line),
  },
  {
    id: "private-doc",
    re: PRIVATE_DOC_RE,
    why: "已废弃内部文档死链",
  },
];

/* ────────────────────────── 文件遍历与外部去敏表 ────────────────────────── */

export function listAllFiles(dir, acc = [], root = dir) {
  let ents;
  try {
    ents = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const e of ents) {
    if (SKIP_DIRS.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) listAllFiles(p, acc, root);
    else if (e.isFile()) acc.push(path.relative(root, p).split(path.sep).join("/"));
  }
  return acc;
}

function readText(abs, rel) {
  if (BINARY_EXT.has(path.extname(rel).toLowerCase())) return null;
  try {
    return fs.readFileSync(abs, "utf8");
  } catch {
    return null;
  }
}

export function resolveDenylistPath({ env = process.env, home = os.homedir() } = {}) {
  if (env.STAGEFINCH_PRIVACY_DENYLIST && env.STAGEFINCH_PRIVACY_DENYLIST.trim()) {
    return path.resolve(env.STAGEFINCH_PRIVACY_DENYLIST.trim());
  }
  return path.join(home, ".config", "stagefinch", "privacy-denylist.txt");
}

export function loadLocalDenylist(opts = {}) {
  const file = typeof opts === "string" ? opts : resolveDenylistPath(opts);
  if (!file || !fs.existsSync(file)) return [];
  try {
    return fs
      .readFileSync(file, "utf8")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"));
  } catch {
    return [];
  }
}

/* ────────────────────────── 1. 六处版本号一致 ────────────────────────── */

export function checkVersions(root) {
  const problems = [];
  const read = (rel) => {
    const p = path.join(root, rel);
    if (!fs.existsSync(p)) {
      problems.push(`版本检查缺少文件：${rel}`);
      return null;
    }
    return fs.readFileSync(p, "utf8");
  };
  const parseJson = (rel) => {
    const text = read(rel);
    if (text === null) return null;
    try {
      return JSON.parse(text);
    } catch (e) {
      problems.push(`${rel} JSON 解析失败：${e.message}`);
      return null;
    }
  };
  const grabConst = (rel) => {
    const text = read(rel);
    if (text === null) return null;
    return (text.match(/^const VERSION = "([^"]+)";/m) || [])[1] || null;
  };

  const manifest = parseJson("extension/manifest.json");
  const pkg = parseJson("package.json");
  const plugin = parseJson(".claude-plugin/plugin.json");
  const marketplace = parseJson(".claude-plugin/marketplace.json");
  const serverJson = parseJson("server.json");
  const swVer = grabConst("extension/sw.js");
  const srvVer = grabConst("mcp/server.mjs");

  const entries = [
    ["extension/manifest.json", manifest?.version ?? null],
    ["extension/sw.js", swVer],
    ["mcp/server.mjs", srvVer],
    ["package.json", pkg?.version ?? null],
    [".claude-plugin/plugin.json", plugin?.version ?? null],
    [".claude-plugin/marketplace.json (version)", marketplace?.version ?? null],
    [".claude-plugin/marketplace.json (plugins[0].version)", marketplace?.plugins?.[0]?.version ?? null],
    ["server.json (version)", serverJson?.version ?? null],
    ["server.json (packages[0].version)", serverJson?.packages?.[0]?.version ?? null],
  ];

  const expected = manifest?.version || pkg?.version;
  if (!expected) {
    problems.push("无法从 extension/manifest.json 或 package.json 读取版本号");
    return problems;
  }
  for (const [label, ver] of entries) {
    if (ver !== expected) {
      problems.push(`版本号不一致：${label} 为 ${JSON.stringify(ver)}，期望 ${JSON.stringify(expected)}`);
    }
  }
  return problems;
}

/* ────────────────────── 1b. 分发清单结构守卫（MCP Registry / Claude Plugin） ────────────────────── */

export function checkDistributionManifests(root) {
  const problems = [];
  const readJson = (rel) => {
    const p = path.join(root, rel);
    if (!fs.existsSync(p)) {
      problems.push(`分发清单缺少文件：${rel}`);
      return null;
    }
    try {
      return JSON.parse(fs.readFileSync(p, "utf8"));
    } catch (e) {
      problems.push(`${rel} JSON 解析失败：${e.message}`);
      return null;
    }
  };

  const serverJson = readJson("server.json");
  if (serverJson) {
    const pkgArgs = serverJson.packages?.[0]?.packageArguments;
    const hasServe =
      Array.isArray(pkgArgs) &&
      pkgArgs.some((a) => a === "serve" || (a && typeof a === "object" && a.value === "serve"));
    if (!hasServe) {
      problems.push('server.json packages[0].packageArguments 必须包含 "serve"（否则 MCP Registry 客户端裸跑 stagefinch 会打帮助文本而非 JSON-RPC）');
    }
  }

  const pluginJson = readJson(".claude-plugin/plugin.json");
  if (pluginJson) {
    if (typeof pluginJson.commands !== "string" || !pluginJson.commands.startsWith("./")) {
      problems.push(`.claude-plugin/plugin.json commands 必须以 "./" 开头（实际：${JSON.stringify(pluginJson.commands)}）`);
    }
    if (typeof pluginJson.skills !== "string" || !pluginJson.skills.startsWith("./")) {
      problems.push(`.claude-plugin/plugin.json skills 必须以 "./" 开头（实际：${JSON.stringify(pluginJson.skills)}）`);
    }
    const title = pluginJson.userConfig?.timeout_ms?.title;
    if (typeof title !== "string" || !title.trim()) {
      problems.push(".claude-plugin/plugin.json userConfig.timeout_ms.title 必须为非空字符串");
    }
  }

  const marketplace = readJson(".claude-plugin/marketplace.json");
  if (marketplace && (!Array.isArray(marketplace.plugins) || marketplace.plugins.length === 0)) {
    problems.push(".claude-plugin/marketplace.json 必须包含至少一个 plugins 条目");
  }

  return problems;
}

/* ────────────────────────── 2. 禁止本地/内部文件 ────────────────────────── */

const FORBIDDEN_PATHS = [
  "ext-key.pem",
  ".mcp.json",
  "." + "private-source",
  path.posix.join("docs", "internal"),
  path.posix.join("scripts", "release"),
];

export function checkForbiddenPaths(root) {
  const problems = [];
  for (const rel of FORBIDDEN_PATHS) {
    if (fs.existsSync(path.join(root, rel))) {
      problems.push(`发现禁止存在于仓库或发布树中的文件/目录：${rel}`);
    }
  }
  return problems;
}

/* ────────────────────────── 3. 通用隐私扫描 ────────────────────────── */

export function scanLine(line, rel, rules = RULES, denylist = []) {
  const out = [];
  for (const rule of rules) {
    rule.re.lastIndex = 0;
    let m;
    while ((m = rule.re.exec(line)) !== null) {
      const hit = m[0];
      if (rule.ok && rule.ok(hit, line, rel)) continue;
      out.push({ rule: rule.id, why: rule.why, hit });
      if (!rule.re.global) break;
    }
  }
  for (const s of denylist) {
    if (line.includes(s)) out.push({ rule: "denylist", why: "本机去敏清单命中", hit: s });
  }
  return out;
}

export function checkPrivacy(root, files, { rules = RULES, denylist = loadLocalDenylist() } = {}) {
  const problems = [];
  for (const rel of files) {
    for (const h of scanLine(rel, rel, rules, denylist)) {
      problems.push(`隐私命中（文件名） ${rel}: [${h.rule}] ${h.hit}`);
    }
    const text = readText(path.join(root, rel), rel);
    if (text === null) continue;
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      for (const h of scanLine(lines[i], rel, rules, denylist)) {
        problems.push(`隐私命中 ${rel}:${i + 1}: [${h.rule}] ${h.hit} | ${lines[i].trim().slice(0, 120)}`);
      }
    }
  }
  return problems;
}

/* ────────────────────────── 4. 链接与 package.json 完整性 ────────────────────────── */

const LINK_RE = /\]\(\s*([^)\s]+)\s*\)|(?:href|src)\s*=\s*["']([^"']+)["']/g;

const GENERATED_PATHS = new Set([
  "native-host/launcher.sh",
  "native-host/mac-foreground/stagefinch-fg",
  "package-lock.json",
]);

export function checkLinks(root, files) {
  const set = new Set(files);
  const problems = [];
  const docs = files.filter((f) => /\.(md|html?)$/i.test(f));
  for (const rel of docs) {
    const text = readText(path.join(root, rel), rel);
    if (text === null) continue;
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const targets = [];
      LINK_RE.lastIndex = 0;
      let m;
      while ((m = LINK_RE.exec(line)) !== null) targets.push({ t: m[1] || m[2], base: "doc" });
      for (const bt of line.match(/`([^`]+)`/g) || []) {
        const v = bt.slice(1, -1);
        if (/^(docs|scripts|mcp|extension|native-host|bin|skills|commands)\/[\w./-]+\.\w+$/.test(v)) {
          targets.push({ t: v, base: "root" });
        }
      }
      for (const { t, base } of targets) {
        if (!t || t.startsWith("#") || /^[a-z][a-z0-9+.-]*:/i.test(t) || t.startsWith("//")) continue;
        if (t.includes("<") || t.includes("{") || t.includes("*")) continue;
        const clean = t.split("#")[0].split("?")[0];
        if (!clean || GENERATED_PATHS.has(clean)) continue;
        const resolved =
          clean.startsWith("/")
            ? clean.slice(1)
            : base === "root"
              ? path.posix.normalize(clean)
              : path.posix.normalize(path.posix.join(path.posix.dirname(rel), clean));
        if (GENERATED_PATHS.has(resolved)) continue;
        if (resolved.startsWith("..")) {
          problems.push(`相对链接越出仓库 ${rel}:${i + 1}: ${t}`);
          continue;
        }
        if (!set.has(resolved) && !files.some((f) => f.startsWith(resolved + "/"))) {
          problems.push(`相对链接解析不到 ${rel}:${i + 1}: ${t}`);
        }
      }
    }
  }
  return problems;
}

function globToRegExp(pattern) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, ".*").replace(/\*/g, "[^/]*");
  return new RegExp(`^${escaped}$`);
}

export function checkPackageIntegrity(root, files) {
  const pj = path.join(root, "package.json");
  if (!fs.existsSync(pj)) return ["缺少 package.json"];
  const set = new Set(files);
  let json;
  try {
    json = JSON.parse(fs.readFileSync(pj, "utf8"));
  } catch (e) {
    return [`package.json 解析失败：${e.message}`];
  }
  const problems = [];
  for (const [name, cmd] of Object.entries(json.scripts || {})) {
    for (const m of String(cmd).matchAll(/(?:^|\s)node\s+([\w./-]+\.(?:mjs|cjs|js))/g)) {
      const f = m[1].replace(/^\.\//, "");
      if (!set.has(f)) {
        problems.push(`package.json scripts.${name} 引用的文件不存在：${f}`);
      }
    }
  }
  for (const raw of json.files || []) {
    const entry = String(raw).trim();
    if (!entry) continue;
    // 否定排除规则（例如 !scripts/e2e-browser.mjs 或 !scripts/verify-*.mjs）合法，按去掉 ! 校验格式即可
    if (entry.startsWith("!")) {
      const inner = entry.slice(1).replace(/\/$/, "");
      if (!inner) problems.push(`package.json files 含空的否定条目：${entry}`);
      continue;
    }
    const clean = entry.replace(/\/$/, "");
    if (clean.includes("*")) {
      const re = globToRegExp(clean);
      if (!files.some((f) => re.test(f))) {
        problems.push(`package.json files 通配条目未匹配任何文件：${entry}`);
      }
      continue;
    }
    if (!set.has(clean) && !files.some((f) => f.startsWith(clean + "/"))) {
      problems.push(`package.json files 登记的路径不存在：${entry}`);
    }
  }
  return problems;
}

/* ────────────────────────── 主入口 ────────────────────────── */

export function guard(root = ROOT, { denylist = loadLocalDenylist() } = {}) {
  const files = listAllFiles(root);
  if (files.length === 0) return ["仓库树为空，拒绝发布"];
  return [
    ...checkVersions(root),
    ...checkDistributionManifests(root),
    ...checkForbiddenPaths(root),
    ...checkPrivacy(root, files, { denylist }),
    ...checkLinks(root, files),
    ...checkPackageIntegrity(root, files),
  ];
}

function main(argv) {
  const target = argv[0] ? path.resolve(argv[0]) : ROOT;
  const problems = guard(target);
  if (problems.length === 0) {
    process.stderr.write("prepublishOnly / 隐私与完整性闸通过（版本一致、无禁止文件、零隐私命中、链接与 package.json 完整）。\n");
    return 0;
  }
  process.stderr.write(`发布闸未通过（共 ${problems.length} 项）：\n` + problems.map((p) => `  - ${p}`).join("\n") + "\n");
  return 1;
}

function isMainModule(metaUrl) {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}

if (isMainModule(import.meta.url)) process.exit(main(process.argv.slice(2)));
