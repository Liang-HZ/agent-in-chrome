// 操作留痕（action trace）——**记录，不重放**。把每次工具调用的输入 / 成败 / 耗时 /
// 结果摘要 / 当时的页面按序号记下来，让人和模型能回看断在哪、断掉的那一步前面干了什么。落点是
// MCP server 进程内存（权威）+ ~/.stagefinch/traces/<session>.jsonl（副本），
// 每会话一个文件（一个文件只有一个进程写）。**它明确不做自动恢复**：浏览器状态基本
// 不可重放——ref 一定失效、页面可能已经导航走、点过的「提交」再点一次就是重复下单，
// 所以判断权留给模型，不交给自动化。
// 操作留痕（action trace）——记录，不重放。
//
// 起因是真实用户的一句话：「抓了这么多步骤，中间断了没有任何日志告诉我进度在哪，
// 只能从头再来」。实测确认了缺口的形状（见 README「操作留痕」一节）：
// 失败那一步的报错其实写得不错，**缺的是前面成功的那些步骤的痕迹**——
// 除了对话历史，系统里没有任何地方回答得了「我跑到第几步了」。对话一压缩、
// 会话一重开，进度就真的没了。
//
// 所以这个模块只做一件事：把每次工具调用的「输入 / 成败 / 耗时 / 结果摘要 /
// 当时的页面」按序号记下来，让人和模型能回看断在哪、断之前干了什么。
//
// **它明确不做自动恢复。** 浏览器状态基本不可重放：ref 一定失效、页面可能已经
// 导航走、登录态可能过期、点过的「提交」再点一次就是重复下单。盲目「从第 N 步继续」
// 比不继续更危险，尤其这东西带着用户的真实登录态。trace 的作用是让模型有依据地
// 判断「从哪儿接着做、接着做之前要先确认什么」，判断权不交给自动化。
//
// 落在哪、为什么：
//   · **MCP server 进程内存（权威）+ ~/.stagefinch/traces/<session>.jsonl（副本）**
//   · 不用 chrome.storage.session：浏览器一关就没，而且 SW 随时被回收，写入会丢；
//     要读还得过一趟桥接。
//   · 不只用进程内存：agent 重启 / MCP server 崩溃就全没了，那正是用户说的
//     「只能从头再来」。
//   · 每会话一个文件，不是共用一个：agent 每个会话起一个独立的 MCP server 进程，
//     一个文件只有一个进程写，多会话并发写同一文件的问题从根上不存在。
//   · 会话隔离是结构性的，不靠约定：从会话的调用走它自己那个进程的 handle()，
//     主会话只在 socket 层转发（onIncoming），根本不经过 trace。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { looksLikeSecret, describe } from "./secret-shape.mjs";
import { readEnv } from "./env.mjs";

// ---------------------------------------------------------------- 体积上限
//
// 每一条都必须有上限，否则一个长任务能把摘要写成几十 MB。
// 凡是被上限砍掉的，都要在数据里留下痕迹（见 clip / summarize），
// 绝不能让人以为看到的就是全部。

const MAX_STEPS = 200; // 内存环形缓冲保留的步数
const MAX_STR = 200; // 摘要里单个字符串的字符上限
const MAX_SUMMARY_JSON = 900; // 单步结果摘要序列化后的字符上限
const MAX_ERR = 1200; // 错误原文的字符上限（原文要尽量全，这个给得宽）
const MAX_ARG_STR = 300; // 入参里单个字符串的字符上限
const MAX_FILE_BYTES = 1_000_000; // 单个 trace 文件的字节上限，超了按内存环形缓冲压实
const KEEP_FILES = 40; // 保留最近多少个会话的 trace 文件
const KEEP_DAYS = 7;

/*
 * 凭据字段名。**与 extension/sw.js 的 SECRET_HEADER 保持一致**，
 * 那边给请求头打码，这边给入参打码，用户看到的规则得是同一套。
 * 改这条时两边一起改。
 */
const SECRET_KEY = /^(cookie|set-cookie|authorization|proxy-authorization)$|token|secret|api[-_]?key|password/i;

/**
 * 名字里带 token、但**按协议定义就不是凭据**的字段。
 *
 * `progressToken` 是 MCP 规定的进度关联 id（住在 `params._meta` 里，客户端拿它把
 * 进度通知配回请求），拿到它什么也打不开。而 `redactMeta` 记 `_meta` 的**全部理由**
 * 就是排查「这个客户端到底透传了什么」——把里面唯一必然出现的那个字段打成
 * `<已打码 2 字符>`，等于记了个寂寞，还挡住了「拿 trace 和客户端日志对号」这件
 * 唯一要它的事（2026-08-31 实测报出来的就是这条）。
 *
 * 只放行**精确名**，不放行 `xxxProgressToken` 之类：这张表是白名单，宽一格就是漏一格。
 */
const NOT_SECRET_KEY = new Set(["progresstoken"]);

/** 截断一律留痕：调用方看到 `…<已截断，原 N 字符>` 就知道自己看的不是全文 */
function clip(s, max) {
  s = String(s);
  if (s.length <= max) return s;
  return s.slice(0, max) + `…<已截断，原 ${s.length} 字符>`;
}

function mask(v) {
  const s = typeof v === "string" ? v : JSON.stringify(v ?? "");
  // 和 sw.js 不同，这里连开头几个字符都不给：sw.js 打码的是请求头（Cookie 之类），
  // 这边打码的可能是用户敲进登录框的密码，而且会落盘。前缀在这儿不值那点便利。
  return `<已打码 ${s.length} 字符>`;
}

// ------------------------------------------------------------------ 入参打码

function redactValue(v, depth) {
  if (v === null || v === undefined) return null;
  const t = typeof v;
  if (t === "string") return clip(v, MAX_ARG_STR);
  if (t === "number" || t === "boolean") return v;
  if (Array.isArray(v)) {
    if (depth >= 2) return `<${v.length} 项，已省略>`;
    return v.slice(0, 20).map((x) => redactValue(x, depth + 1)).concat(
      v.length > 20 ? [`<其余 ${v.length - 20} 项已省略>`] : []
    );
  }
  if (t === "object") {
    if (depth >= 3) return "<对象已省略>";
    const out = {};
    for (const [k, val] of Object.entries(v)) {
      out[k] = secretish(k, val) ? mask(val) : redactValue(val, depth + 1);
    }
    return out;
  }
  return String(v);
}

/**
 * 字段名像凭据、**且值确实可能是凭据**才打码。
 *
 * 布尔值要放行：`revealSecrets: true` 的字段名里带 secret，但它是个开关不是密码，
 * 打了码反而看不出这次调用要过凭据原文。第一版就栽在这儿——把这个开关也打了码，
 * 于是「带 revealSecrets 的调用不记结果」那条判断永远不成立，Cookie 原文照样落了盘。
 */
function secretish(key, val) {
  if (NOT_SECRET_KEY.has(String(key).toLowerCase())) return false;
  if (!SECRET_KEY.test(key)) return false;
  return typeof val !== "boolean";
}

/*
 * 入参打码。除了按字段名认凭据，还有两条硬规则：
 *
 * **browser_type 的 text 一律只记长度。** 用户往页面里敲的东西——密码、验证码、
 * 银行卡号——全从这个字段进去，而 trace 是要落盘的。留个「在哪个输入框敲了几个字」
 * 足够回答「跑到哪一步了」，不值得为了看清关键词把密码写进磁盘。
 *
 * **browser_cookies_import 的 cookies[].value 一律只记长度。** 每一项都是可直接
 * 冒用的完整会话凭据（httpOnly 的明文也在），但字段名偏偏就叫 value，按字段名的
 * 那套认不出来——不点名处理就是整份 cookie jar 明文落盘。name/domain 留着：
 * 回看「导入了哪些站的哪几个 cookie」正需要它们，值则谁都不需要。
 */
export function redactArgs(toolName, args) {
  const out = redactValue(args && typeof args === "object" ? args : {}, 0) || {};
  if (toolName === "browser_type" && args && typeof args.text === "string") {
    out.text = mask(args.text);
  }
  if (toolName === "browser_set" && args && typeof args === "object") {
    if (typeof args.value === "string") out.value = mask(args.value);
    if (Array.isArray(args.fields) && Array.isArray(out.fields)) {
      out.fields = out.fields.map((f, i) =>
        f && typeof f === "object" && typeof args.fields[i]?.value === "string"
          ? { ...f, value: mask(args.fields[i].value) }
          : f
      );
    }
  }
  if (toolName === "browser_cookies_import" && Array.isArray(args?.cookies) && Array.isArray(out.cookies)) {
    out.cookies = out.cookies.map((c, i) =>
      c && typeof c === "object" && typeof args.cookies[i]?.value === "string" ? { ...c, value: mask(args.cookies[i].value) } : c
    );
  }
  return out;
}

/*
 * JSON-RPC 请求里 `params._meta` 的打码版本。没有内容就返回 null（调用方据此不写字段）。
 * 走的是和入参完全相同的那套打码：字段名像凭据的（token / secret / api_key …）只留长度，
 * 长字符串截断留痕，深层结构省略——`_meta` 是调用方自由填的，里面出现 token 完全可能，
 * 而 trace 是要落盘的。
 */
/**
 * JSON-RPC 请求里 `params._meta` 的打码版本。没有内容就返回 null（调用方据此不写字段）。
 *
 * 为什么要记它：MCP 把 `_meta` 定为元数据槽位（progressToken 就住在这儿），
 * 调用方可以往里塞自己的上下文。我们需要知道 agent 有没有借它透传**发起调用的
 * subagent 身份**——它内部有稳定唯一的 agentId，如果顺着 _meta 传下来了，
 * 多 agent 并发时的标签页隔离就能零 API 变更地做掉。这件事只能从真实调用里看出来，
 * 所以按长期诊断能力记，而不是临时打日志。
 *
 * 走的是和入参完全相同的那套打码：字段名像凭据的（token / secret / api_key …）
 * 只留长度，长字符串截断留痕，深层结构省略。`_meta` 是调用方自由填的，
 * 里面出现 token 完全可能，而 trace 是要落盘的。
 */
export function redactMeta(meta) {
  // 数组/标量不是 MCP 规定的形状，宁可不记，也不要在 trace 里留个看不懂的字段
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return null;
  if (!Object.keys(meta).length) return null; // 空对象等于没有，别写空字段污染 trace
  return redactValue(meta, 0);
}

/*
 * 把入参里打了码的那些**原值**收集起来，好在结果摘要里也把它们抹掉。
 * 规则是「凡是决定要藏的值，从哪条路回来都得藏」——入参打了码不等于这个值不会绕道回来，
 * 个别工具的返回值会把刚输入的内容原样回显。
 */
/**
 * 把入参里打了码的那些**原值**收集起来，好在结果摘要里也把它们抹掉。
 *
 * 为什么非有这一步不可：入参打了码不等于这个值不会绕道回来。实测 browser_type
 * 的返回值里带 `typed: "<刚输入的前 80 个字符>"` —— 入参那头打了码，结果这头
 * 原样落盘。真浏览器用例抓到的就是这个。所以规则改成「凡是决定要藏的值，
 * 从哪条路回来都得藏」。
 */
export function collectSecrets(toolName, args) {
  const found = new Set();
  const walk = (v, depth) => {
    if (!v || typeof v !== "object" || depth > 3) return;
    for (const [k, val] of Object.entries(v)) {
      if (typeof val === "string" && secretish(k, val)) found.add(val);
      else if (val && typeof val === "object") walk(val, depth + 1);
    }
  };
  walk(args, 0);
  // 按字段名认出来的凭据，太短的不清洗：「测试」这种两个字的值会把结果里所有
  // 同名字样一起抹掉，反而看不清发生了什么
  const out = [...found].filter((s) => s.length >= 8);
  // browser_type 的 text 不看长度：清洗范围只限这一步自己的结果和报错
  //（secrets 是逐步记的，不是全局的），而这一步的返回值本来就只有「输了什么」，
  // 抹掉它没有副作用，漏掉它就是密码落盘
  if (toolName === "browser_type" && typeof args?.text === "string" && args.text) out.push(args.text);
  if (toolName === "browser_set") {
    if (typeof args?.value === "string" && args.value.length >= 8) out.push(args.value);
    if (Array.isArray(args?.fields)) {
      for (const f of args.fields) {
        if (typeof f?.value === "string" && f.value.length >= 8) out.push(f.value);
      }
    }
  }
  // cookies_import 的 cookie 值：入参那头点名打了码（见 redactArgs），这里保证
  // 它从结果 / 报错文案绕回来时也被抹掉。>=8 的长度门槛同上——太短的值会把
  // 结果里无关的同名字样一起抹掉
  if (toolName === "browser_cookies_import" && Array.isArray(args?.cookies)) {
    for (const c of args.cookies) if (typeof c?.value === "string" && c.value.length >= 8) out.push(c.value);
  }
  return out;
}

/*
 * 已知会把用户输入原样回显的返回字段。这条是精确规则，不看长度，
 * 所以短密码、6 位验证码也盖得住。以后哪个工具也开始回显输入，加到这里。
 */
const SECRET_RESULT_FIELDS = { browser_type: ["typed"], browser_set: ["value", "readBack"] };

function maskSecretResultData(toolName, data) {
  const fields = SECRET_RESULT_FIELDS[toolName];
  if (!fields || !data || typeof data !== "object" || Array.isArray(data)) return data;
  const copy = { ...data };
  for (const f of fields) {
    if (typeof copy[f] === "string") copy[f] = mask(copy[f]);
  }
  if (toolName === "browser_set" && Array.isArray(copy.results)) {
    copy.results = copy.results.map((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return item;
      const row = { ...item };
      for (const f of fields) {
        if (typeof row[f] === "string") row[f] = mask(row[f]);
      }
      return row;
    });
  }
  return copy;
}

function scrubSecrets(node, secrets, depth = 0) {
  if (!secrets.length || node == null || depth > 6) return node;
  if (typeof node === "string") {
    let s = node;
    for (const sec of secrets) if (s.includes(sec)) s = s.split(sec).join(mask(sec));
    return s;
  }
  if (Array.isArray(node)) return node.map((x) => scrubSecrets(x, secrets, depth + 1));
  if (typeof node === "object") {
    const out = {};
    for (const [k, v] of Object.entries(node)) out[k] = scrubSecrets(v, secrets, depth + 1);
    return out;
  }
  return node;
}

// ------------------------------------------------------------------ 结果摘要
//
// 记的是「形状」不是全文：read_page 的正文动辄几万字，原样存进 trace 既没用
// 又会把磁盘吃光。数组只留条数和首项，长字符串截断并标注。

function shapeValue(v, depth, strMax) {
  if (v === null || v === undefined) return null;
  const t = typeof v;
  // 按**内容形状**认凭据，补上按字段名认不出的那一类：browser_eval 把
  // document.cookie 读成一个普通字段（名字叫 value），下面 secretish 那道
  // 认不出来，于是前 200 字符原样落盘。这道是全工具生效的兜底，
  // 不点名任何工具——以后新增的工具漏了也照样盖得住。
  if (t === "string") return looksLikeSecret(v) ? describe(v) : clip(v, strMax);
  if (t === "number" || t === "boolean") return v;
  if (Array.isArray(v)) {
    if (!v.length) return [];
    // 深一层的数组才整体省掉。顶层对象下面那层（read_page 的 elements、
    // network 的 requests）留「条数 + 首项」，回看时才知道那一步到底捞到东西没有
    if (depth >= 2) return `<${v.length} 项，已省略>`;
    const o = { count: v.length, first: shapeValue(v[0], depth + 1, strMax) };
    if (v.length > 1) o.omitted = `其余 ${v.length - 1} 项未记入摘要`;
    return o;
  }
  if (t === "object") {
    if (depth >= 3) return "<对象已省略>";
    const keys = Object.keys(v);
    const out = {};
    for (const k of keys.slice(0, 14)) {
      // 返回值里也按字段名打码。sw.js 那边已经给请求头打过一遍了，这是第二道：
      // 万一哪个工具漏了，凭据也不会因为「进了 trace」而多一份明文落盘。
      // 字段名认不出的那一类（browser_eval 把 document.cookie 读成一个叫 value
      // 的普通字段）由上面 shapeValue 字符串分支的**内容形状**判据兜住。
      out[k] = secretish(k, v[k]) ? mask(v[k]) : shapeValue(v[k], depth + 1, strMax);
    }
    if (keys.length > 14) out._omitted = `其余 ${keys.length - 14} 个字段未记入摘要`;
    return out;
  }
  return String(v);
}

function jsonLen(v) {
  try {
    return JSON.stringify(v)?.length ?? 0;
  } catch {
    return Infinity;
  }
}

export function summarize(data) {
  // 截图返回的是 base64 图片，绝不能进 trace——一张图能顶几百 KB
  if (data && typeof data === "object" && data.image && data.mimeType) {
    return { image: `<${data.mimeType}，base64 ${String(data.image).length} 字符，内容未记录>` };
  }
  let s = shapeValue(data, 0, MAX_STR);
  if (jsonLen(s) > MAX_SUMMARY_JSON) s = shapeValue(data, 0, 60); // 收紧一档再试
  if (jsonLen(s) > MAX_SUMMARY_JSON) {
    let raw = "";
    try {
      raw = JSON.stringify(s);
    } catch {
      raw = String(s);
    }
    s = { clipped: clip(raw, MAX_SUMMARY_JSON), note: "结果摘要仍然超长，已按字符硬截断——这不是完整结果" };
  }
  return s;
}

// ---------------------------------------------------------------- 文件名

export function fileNameFor(sessionId) {
  const raw = String(sessionId || "default");
  const safe = raw.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 60);
  // 清洗改动过字符就补一段哈希，避免两个不同会话被清洗成同一个文件名
  const suffix = safe === raw ? "" : "-" + crypto.createHash("sha1").update(raw).digest("hex").slice(0, 6);
  return `${safe || "session"}${suffix}.jsonl`;
}

export function defaultTraceDir() {
  return readEnv("TRACE_DIR") || path.join(os.homedir(), ".stagefinch", "traces");
}

/*
 * 把调用方给的 session 参数解析成「确实落在 trace 目录里」的那个文件路径，
 * 命不中就返回 null——**绝不返回目录外的路径**。
 *
 * browser_trace 是显式暴露给模型的工具，它的 session 参数可能来自被注入的页面正文，
 * 而 path.join 会把 `../../x` 归一化到目录外。所以三条候选一律 resolve 之后再做目录
 * 前缀校验：末尾补分隔符，免得 `/x/traces-evil` 被 `/x/traces` 前缀蒙混过去。
 */
/**
 * 把调用方给的 session 参数解析成「确实落在 trace 目录里」的那个文件路径，
 * 命不中就返回 null——**绝不返回目录外的路径**。
 *
 * 为什么要专门做这层前缀校验：browser_trace 是显式暴露给模型的工具，它的
 * session 参数可能来自被注入的页面正文（项目自己承认页面正文是不可信输入）。
 * 从前这里排三个候选，后两个把原始字符串直接 path.join 进来，而 path.join 会把
 * `../../x` 归一化到目录外——于是 `session:"../../.claude/projects/<uuid>.jsonl"`
 * 能把别的 agent 的整份对话记录读出来（readTraceFile 整读文件逐行 JSON.parse）。
 *
 * fileNameFor() 那条候选本身是安全的（非 [A-Za-z0-9._-] 全替成 _，穿越不了），
 * 但只留它会挡掉「用户直接传文件名 xxx.jsonl」这个正常用法。所以保留三条候选，
 * 最后统一 resolve + 目录前缀校验：末尾补分隔符，免得 `/x/traces-evil` 被
 * `/x/traces` 前缀蒙混过去（同 server.mjs 的 isOurCookieFile 思路）。
 */
export function resolveTraceFile(dir, want) {
  const base = path.resolve(dir);
  const prefix = base.endsWith(path.sep) ? base : base + path.sep;
  const candidates = [path.join(base, fileNameFor(want)), path.join(base, want), path.join(base, want + ".jsonl")];
  for (const p of candidates) {
    const abs = path.resolve(p);
    if (!abs.startsWith(prefix)) continue; // 归一化后落到目录外的候选，直接弃掉
    try {
      if (fs.statSync(abs).isFile()) return abs;
    } catch {}
  }
  return null;
}

// ---------------------------------------------------------------- Trace 本体

export function createTrace({ sessionId, dir = defaultTraceDir(), enabled = true, version = "" } = {}) {
  const resolveSid = () => (typeof sessionId === "function" ? sessionId() : sessionId) || "default";
  const steps = []; // 环形缓冲，只留最近 MAX_STEPS 步
  // 失败过的步号单独留一份，不跟着环形缓冲被挤掉。
  // 「哪一步断的」是这个功能要回答的头号问题，不能因为后面又跑了两百步就答不上来
  const failedNums = [];
  let total = 0; // 本会话累计发生过多少步（含已被挤掉的）
  let dropped = 0; // 被环形缓冲挤掉的步数
  let bytes = 0; // 已写入文件的字节数，用于判断何时压实
  let file = null;
  let diskError = null; // 落盘出过什么问题，如实告诉调用方，不假装写成功了

  // 文件等到真有第一步了才建。agent 每开一个会话就起一个 MCP server 进程，
  // 其中大多数根本不碰浏览器——开机就建文件的话，目录里全是只有一行 meta 的空壳。
  let fileTried = false;
  function ensureFile() {
    if (fileTried || !enabled) return;
    fileTried = true;
    try {
      const sid = resolveSid();
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      file = path.join(dir, fileNameFor(sid));
      // 同一个会话 id 复跑（比如测试）时从头来，避免把两次跑的步骤串成一条
      fs.writeFileSync(
        file,
        JSON.stringify({ _meta: { session: sid, pid: process.pid, startedAt: new Date().toISOString(), version } }) + "\n",
        { mode: 0o600 }
      );
      bytes = fs.statSync(file).size;
    } catch (e) {
      file = null;
      diskError = String(e?.message || e);
    }
  }

  function writeLine(obj) {
    ensureFile();
    if (!file) return;
    try {
      const line = JSON.stringify(obj) + "\n";
      // 超上限就用内存里的环形缓冲整体重写一遍：只有本进程写这个文件，
      // 不存在别的写者被截断的问题
      if (bytes + line.length > MAX_FILE_BYTES) {
        const sid = resolveSid();
        const head =
          JSON.stringify({
            _meta: { session: sid, pid: process.pid, compactedAt: new Date().toISOString(), version, dropped },
          }) + "\n";
        const body = steps.map((s) => JSON.stringify(s) + "\n").join("");
        fs.writeFileSync(file, head + body, { mode: 0o600 });
        bytes = Buffer.byteLength(head + body);
        return;
      }
      fs.appendFileSync(file, line);
      bytes += Buffer.byteLength(line);
    } catch (e) {
      diskError = String(e?.message || e);
      file = null; // 一次写不进就别每步都试，免得刷屏
    }
  }

  /**
   * 开一步。返回的对象在 end() 之前不进列表，避免半截记录被读到。
   * @param rpcMeta JSON-RPC 请求里的 params._meta，没有就不传
   * @param batch   这一步是 browser_batch 展开出来的时给 {of, index}，单发调用不传
   */
  function begin(toolName, args, rpcMeta, batch) {
    total += 1;
    const step = {
      n: total,
      at: new Date().toISOString(),
      tool: toolName,
      args: redactArgs(toolName, args),
      // 这个判断必须看**原始**入参。看打码后的那份会栽跟头：
      // revealSecrets 这个字段名本身就命中凭据正则。
      reveal: args?.revealSecrets === true,
      // _meta 里混进凭据一样要在结果/报错里抹掉，和入参同一条规则。
      // 这里不传工具名：browser_type 那条「text 一律当密码」的特例只对入参成立
      secrets: collectSecrets(toolName, args).concat(rpcMeta ? collectSecrets("", rpcMeta) : []),
      t0: Date.now(),
    };
    // batch 展开的步骤要认得出爹是谁。不标的话，一批 8 步和模型自己发的 8 次单独调用
    // 在 trace 里长得一模一样——审计「batch 到底有没有人用」时会数成零使用，
    // 而「这几步是一次调用里连着跑的」也正是回看时最想知道的事。
    // 单发调用不写这两个字段（收到什么记什么，不给每条记录添空位）。
    if (batch && batch.of) {
      step.batchOf = batch.of;
      step.stepIndex = batch.index;
    }
    // 字段名是 rpcMeta 而不是 _meta：落盘文件的**头一行**用 `_meta` 装会话元信息
    //（session / pid / startedAt），readTraceFile 正是靠「有没有 _meta 字段」把那一行
    // 和步骤记录分开的。步骤里再叫 _meta，整步都会被当成文件头读没了。
    const m = redactMeta(rpcMeta);
    if (m) step.rpcMeta = m; // 没有就不写字段，保持 trace 干净
    return step;
  }

  /**
   * 结一步。
   * @param page 该步执行时本会话接管的标签页（工具开工时刷新过），拿不到就 null
   */
  function end(step, { ok, data, error, page, profileId } = {}) {
    if (!step) return null;
    const rec = {
      n: step.n,
      at: step.at,
      tool: step.tool,
      args: step.args,
      // 收到什么记什么：没有 _meta 的调用就不该多出一个空字段
      ...(step.rpcMeta ? { rpcMeta: step.rpcMeta } : {}),
      ...(step.batchOf ? { batchOf: step.batchOf, stepIndex: step.stepIndex } : {}),
      ...(profileId ? { profileId: String(profileId) } : {}),
      ok: !!ok,
      ms: Date.now() - step.t0,
      page: page || null,
    };
    if (!page) rec.pageNote = "这一步没取到页面状态（可能还没接管标签页，或桥接已断）";
    if (ok) {
      // 带 revealSecrets 的调用，返回值里是凭据原文（Cookie / Authorization）。
      // 那是用户显式要的、只该出现在当轮对话里的东西，不能落进磁盘上的 trace。
      if (step.reveal) {
        rec.result = null;
        rec.resultNote = "该调用带了 revealSecrets:true，返回值含凭据原文，未记入 trace";
      } else {
        const sum = summarize(maskSecretResultData(step.tool, data));
        rec.result = scrubSecrets(sum, step.secrets || []);
        rec.resultNote = "这是结果摘要，不是完整返回值";
      }
    } else {
      // 报错文案里也可能带上入参原文（「往 X 里输入失败」），一并清洗
      rec.error = scrubSecrets(clip(String(error?.message || error || "未知错误"), MAX_ERR), step.secrets || []);
    }

    steps.push(rec);
    if (!rec.ok) {
      failedNums.push(rec.n);
      while (failedNums.length > 100) failedNums.shift();
    }
    while (steps.length > MAX_STEPS) {
      steps.shift();
      dropped += 1;
    }
    writeLine(rec);
    return rec;
  }

  function meta() {
    const m = {
      session: resolveSid(),
      totalSteps: total,
      kept: steps.length,
      failedSteps: [...failedNums],
      lastFailedStep: failedNums.length ? failedNums[failedNums.length - 1] : null,
      file: file || null,
    };
    // 失败步已经滚出内存时，明说该怎么把它捞回来，别让人以为失败记录丢了
    const gone = failedNums.filter((n) => !steps.some((s) => s.n === n));
    if (gone.length)
      m.failedOutOfMemory = `第 ${gone.join("、")} 步的失败详情已滚出内存缓冲，用 browser_trace {step:N} 从磁盘文件读回`;
    if (dropped) m.dropped = `最早的 ${dropped} 步已被环形缓冲挤掉，看到的不是全部`;
    if (diskError) m.diskNote = `trace 落盘失败（${diskError}），本会话的记录只在内存里，进程退出即丢`;
    return m;
  }

  return {
    get enabled() {
      return enabled;
    },
    get file() {
      return file;
    },
    begin,
    end,
    meta,
    /** 列表视图：一行一步，失败的那步直接带上错误原文 */
    list({ limit = 20, onlyFailed = false } = {}) {
      // 按步号排序，不能直接用 steps 的顺序。
      // steps 是按**完成**顺序 push 的，而调用是可以并发的（模型一次发几个、
      // network_wait 和 click 天然重叠），后开始的先结束就会让序号看着有跳跃。
      // 「跑到第几步」要的是发起顺序，所以这里排一次。
      const ordered = [...steps].sort((a, b) => a.n - b.n);
      let rows = onlyFailed ? ordered.filter((s) => !s.ok) : ordered;
      const n = Math.max(1, Math.min(Number(limit) || 20, MAX_STEPS));
      const shown = rows.slice(-n);
      return {
        ...meta(),
        shown: shown.length,
        omittedOlder: rows.length > shown.length ? `另有 ${rows.length - shown.length} 步更早的未显示，调大 limit 或指定 step 查看` : undefined,
        steps: shown.map((s) => ({
          n: s.n,
          at: s.at,
          tool: s.tool,
          // 入参要进列表：只有工具名的话，「点了什么、输到哪个框」全看不出来，
          // 回看时等于没记。入参本身已经打过码、截过断，长度可控
          args: s.args,
          // 调用方带了 _meta 才出现。要在列表里看得见——「哪几步是同一个 agent 发的」
          // 是逐步 detail() 翻不出来的，得横着比才看得出来
          ...(s.rpcMeta ? { rpcMeta: s.rpcMeta } : {}),
          // 同理：「哪几步是一次 batch 展开的」只有横着比才看得出来
          ...(s.batchOf ? { batchOf: s.batchOf, stepIndex: s.stepIndex } : {}),
          ...(s.profileId ? { profileId: s.profileId } : {}),
          ok: s.ok,
          ms: s.ms,
          url: s.page?.url ?? null,
          title: s.page?.title ?? null,
          // 失败的那步是重点：错误原文直接摆在列表里，不用再点进详情
          ...(s.ok ? { result: s.result, resultNote: s.resultNote } : { FAILED: true, error: s.error }),
        })),
      };
    },
    /** 详情视图：某一步的完整入参、完整错误、结果摘要 */
    detail(n) {
      const want = Number(n);
      let s = steps.find((x) => x.n === want);
      let from = "内存";
      // 内存里被环形缓冲挤掉的，磁盘上通常还在（除非文件也压实过）。
      // 「回看更早的那一步」正是这个功能存在的理由，不能因为内存满了就说没有
      if (!s && file) {
        try {
          for (const line of fs.readFileSync(file, "utf8").split("\n")) {
            if (!line) continue;
            const o = JSON.parse(line);
            if (o && o.n === want) {
              s = o;
              from = "磁盘文件";
              break;
            }
          }
        } catch {}
      }
      if (!s) {
        return {
          ...meta(),
          error: `第 ${want} 步既不在内存也不在磁盘文件里。` +
            (steps.length
              ? `内存当前保留 ${Math.min(...steps.map((x) => x.n))}–${Math.max(...steps.map((x) => x.n))} 步；更早的可能已被压实清掉。`
              : "本会话还没有任何记录。"),
        };
      }
      if (from === "磁盘文件") return { ...meta(), readFrom: from, step: s, prev: null, next: null };
      // 同样要按步号排，steps 里是完成顺序（并发调用会乱序）
      const ordered = [...steps].sort((a, b) => a.n - b.n);
      const idx = ordered.indexOf(s);
      const brief = (x) => (x ? { n: x.n, tool: x.tool, ok: x.ok, url: x.page?.url ?? null } : null);
      return { ...meta(), step: s, prev: brief(ordered[idx - 1]), next: brief(ordered[idx + 1]) };
    },
  };
}

// ------------------------------------------------- 跨重启：找回旧会话的 trace
//
// agent 重开一个会话就是新的 SESSION_ID、新的进程，内存里那份找不回来。
// 用户说的「只能从头再来」有一半是这个场景，所以磁盘上的旧文件要能列、能读。

export function listTraceFiles(dir = defaultTraceDir()) {
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    const full = path.join(dir, name);
    try {
      const st = fs.statSync(full);
      out.push({ name, file: full, sizeBytes: st.size, modified: new Date(st.mtimeMs).toISOString() });
    } catch {}
  }
  return out.sort((a, b) => (a.modified < b.modified ? 1 : -1));
}

/*
 * 读一个磁盘上的 trace 文件。坏行跳过并计数——不能因为一行坏了就说整份没有。
 * 给了 step 就只取那一步的完整记录（同 detail(n)，只是数据来自这个文件）。
 */
export function readTraceFile(full, { limit = 20, onlyFailed = false, step = null } = {}) {
  const text = fs.readFileSync(full, "utf8");
  const lines = text.split("\n").filter(Boolean);
  let meta = null;
  const rows = [];
  let bad = 0;
  for (const l of lines) {
    try {
      const o = JSON.parse(l);
      if (o._meta) meta = o._meta;
      else rows.push(o);
    } catch {
      bad += 1;
    }
  }
  if (step != null) {
    const want = Number(step);
    const one = rows.find((r) => r && r.n === want);
    return {
      file: full,
      meta,
      totalSteps: rows.length,
      failedSteps: rows.filter((r) => !r.ok).map((r) => r.n),
      badLines: bad || undefined,
      readFrom: "磁盘文件",
      ...(one
        ? { step: one }
        : {
            error:
              `这份 trace 里没有第 ${want} 步` +
              (rows.length ? `（有 ${rows[0].n}–${rows[rows.length - 1].n} 步）。` : "（这份文件一步都没有）。"),
          }),
    };
  }
  const list = onlyFailed ? rows.filter((r) => !r.ok) : rows;
  const n = Math.max(1, Math.min(Number(limit) || 20, MAX_STEPS));
  return {
    file: full,
    meta,
    totalSteps: rows.length,
    failedSteps: rows.filter((r) => !r.ok).map((r) => r.n),
    badLines: bad || undefined,
    shown: Math.min(list.length, n),
    steps: list.slice(-n),
  };
}

/*
 * 清掉太老 / 太多的 trace 文件。
 * 不能无限长：每个会话一个文件，用久了目录里会有上千个。
 */
export function pruneTraceDir(dir = defaultTraceDir(), { keep = KEEP_FILES, days = KEEP_DAYS, keepFile = null } = {}) {
  const files = listTraceFiles(dir);
  const cutoff = Date.now() - days * 86400_000;
  let removed = 0;
  files.forEach((f, i) => {
    if (keepFile && f.file === keepFile) return; // 别把本会话正在写的删了
    const old = new Date(f.modified).getTime() < cutoff;
    if (i >= keep || old) {
      try {
        fs.unlinkSync(f.file);
        removed += 1;
      } catch {}
    }
  });
  return removed;
}
