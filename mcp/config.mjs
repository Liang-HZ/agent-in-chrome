// Stagefinch — 配置真源：~/.stagefinch/config.json。三个读者（扩展 sw.js、
// MCP server 本进程、安装器 / CLI）互相读不到对方的内存，权威因此放在一个三方都能直接读、
// 且不依赖谁在线的文件里；内存里的都是缓存，文件说了算。两条铁律：
//   1. **坏配置一律失败关闭**——保住上一份好的，绝不回落成默认值：默认值比用户的设置
//      宽松，静默回落等于替他把关掉的工具打开。2. **写必须原子**——临时文件 + rename。
// Stagefinch — 配置真源
//
// 同一份配置有三个读者，而且它们互相读不到对方的内存：
//   · 扩展 sw.js        —— 画不画光标、抢不抢焦点
//   · MCP server（本进程）—— tools/list 该返回哪几个工具
//   · 安装器 / CLI       —— 装完写默认值
// 所以权威放在一个三方都能直接读、且不依赖谁在线的地方：~/.stagefinch/config.json。
// 内存里的都是缓存，文件说了算。
//
// 为什么必须是文件而不是问扩展要：tools/list 常常在**扩展还没连上时**就被调用了
// （客户端启动早于用户打开 Chrome）。那时候去问扩展「用户关了 batch 没有」，没人应答，
// 只能瞎猜——而猜错的方向是把用户关掉的工具放回去。
//
// 两条铁律：
//   1. **坏配置一律失败关闭**：JSON 解析不了、字段不认识，保住上一份好的，绝不回落成
//      默认值。默认值比用户的设置**宽松**，静默回落等于替他把关掉的工具打开——
//      这种「修好了自己」的行为是安全事故，不是容错。
//   2. **写必须原子**：临时文件 + rename。半截的 JSON 会让所有读者一起失败关闭，
//      而它们各自失败的时刻还不一样。

import fs from "node:fs";
import path from "node:path";
import { defaultDataDir } from "./token.mjs";

// 数据目录跟着 socket 走，和令牌用同一个口径（见 token.mjs 的 defaultDataDir）。
// 不另发明一个环境变量：两套口径迟早会岔开，然后表现成「popup 改了、server 没看见」。
export const CONFIG_DIR = defaultDataDir();
export const CONFIG_FILE = path.join(CONFIG_DIR, "config.json");

/* 工具档位。名字是对外契约（配置文件里写的就是这个词），别改。 */
export const PROFILES = ["observe", "full"];
/* Chrome 配置文件 ID 合法形状（如 p_3f8a1c02、legacy） */
export const CHROME_PROFILE_ID_RE = /^[a-z][a-z0-9_-]{1,31}$/;
/*
 * 旧档位名到现档位的迁移表。迁移方向必须是**放宽**：standard → full（更宽松的一侧），
 * 绝不映射到 observe——静默削减用户已有的能力比多给一点危险更糟。
 * readonly → observe 是同能力换名（外加 revealSecrets 提档）。
 */
/**
 * 0.40 之前的三档名。迁移方向必须是**放宽**：standard → full（更宽松的一侧），
 * 绝不映射到 observe——静默削减用户已有的能力比多给一点危险更糟
 * （见 docs/ARCHITECTURE.md：「有了配置系统」不该顺手换掉任何人的既有行为）。
 * readonly → observe 是同能力换名（外加 revealSecrets 提档，那是修 bug 不是削能力）。
 */
export const LEGACY_PROFILES = { readonly: "observe", standard: "full" };

/*
 * 缺省 = 现在的行为。这一条很重要：老用户升上来时没有配置文件，
 * 读到的必须和他升级前用的一模一样，不能因为「有了配置系统」就换了默认行为。
 */
export const DEFAULTS = Object.freeze({
  version: 1,
  tools: Object.freeze({
    profile: "full",
    // 在档位之上再单独关掉的工具全名（browser_ 开头）。档位管大类，这里管例外。
    disable: Object.freeze([]),
    // 单独放行：档位没包含、但用户明确要的。disable 优先级更高（要关就是关）。
    enable: Object.freeze([]),
  }),
  chromeProfiles: Object.freeze({
    defaultId: null,
    shareHostHints: true,
    profiles: Object.freeze({}),
  }),
});

const clone = (o) => JSON.parse(JSON.stringify(o));

/*
 * 校验 + 补默认值。返回 { value, problems }。
 *
 * problems 非空不代表 value 不能用——不认识的字段会被指出来但跳过，
 * 这样老版本 server 碰上新版本写的配置不会整个罢工。真正致命的（比如
 * 顶层不是对象）会让 value 为 null，交给调用方决定失败关闭。
 */
export function normalize(raw) {
  const problems = [];
  // notes 与 problems 分开是刻意的：host 的 config-set 见到 problems 就整个拒收
  // （保守正确），而「旧档位名已自动迁移」不是错误，混进 problems 会让老 popup
  // 存不了档。notes 只用来在 server 的 stderr 里说明一声。
  const notes = [];
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { value: null, problems: ["顶层不是一个 JSON 对象"], notes };
  }
  const out = clone(DEFAULTS);

  if (raw.version !== undefined) {
    if (!Number.isInteger(raw.version) || raw.version < 1) problems.push(`version 得是 >=1 的整数，收到 ${JSON.stringify(raw.version)}`);
    else out.version = raw.version;
  }

  const t = raw.tools;
  if (t !== undefined) {
    if (t === null || typeof t !== "object" || Array.isArray(t)) {
      return { value: null, problems: ["tools 得是对象"], notes };
    } else {
      if (t.profile !== undefined) {
        if (PROFILES.includes(t.profile)) {
          out.tools.profile = t.profile;
        } else if (t.profile in LEGACY_PROFILES) {
          out.tools.profile = LEGACY_PROFILES[t.profile];
          notes.push(
            `tools.profile 的 ${JSON.stringify(t.profile)} 是旧档位名，已按 ${JSON.stringify(LEGACY_PROFILES[t.profile])} 生效（0.40 起档位只剩 observe/full）`
          );
        } else {
          // **致命，和「顶层不是对象」同级**（2026-09-06 修）。以前这里只 push 一条
          // problem 就往下走，于是 out.tools.profile 停在 DEFAULTS 的 "full" 上——
          // `"nonsense"`、`"Observe"`（大写 O）这类手抄错误一律**静默放宽成完全档**。
          // 铁律 1 说的就是这件事：默认值比用户的设置宽松，静默回落等于替他把关掉的
          // 工具打开。判死之后调用方按各自的规矩失败关闭（server 热更新保住上一份好的、
          // 启动时按最严档起、host 的 config-set 整个拒收），三条路都是保守方向。
          // LEGACY_PROFILES 的迁移路径在上一支，不受影响（那是 note 不是 problem）。
          return { value: null, problems: [`tools.profile 只能是 ${PROFILES.join(" / ")}，收到 ${JSON.stringify(t.profile)}`], notes };
        }
      }
      for (const key of ["disable", "enable"]) {
        if (t[key] === undefined) continue;
        if (!Array.isArray(t[key])) {
          return { value: null, problems: [`tools.${key} 得是字符串数组`], notes };
        }
        const bad = t[key].filter((x) => typeof x !== "string" || !x);
        if (bad.length) problems.push(`tools.${key} 里有非字符串项：${JSON.stringify(bad)}`);
        // 去重并保持顺序；不在这里校验工具名是否存在——那是 server 的事，
        // 而且配置文件比某个版本的工具表活得久，写了个还没实现的名字不该让整份配置作废
        out.tools[key] = [...new Set(t[key].filter((x) => typeof x === "string" && x))];
      }
    }
  }

  const cp = raw.chromeProfiles;
  if (cp !== undefined) {
    if (cp === null || typeof cp !== "object" || Array.isArray(cp)) {
      return { value: null, problems: ["chromeProfiles 得是对象"], notes };
    }
    if (cp.defaultId !== undefined && cp.defaultId !== null) {
      if (typeof cp.defaultId !== "string" || !CHROME_PROFILE_ID_RE.test(cp.defaultId)) {
        return {
          value: null,
          problems: [`chromeProfiles.defaultId 必须为 null 或合法配置文件 ID（匹配 ${CHROME_PROFILE_ID_RE}），收到 ${JSON.stringify(cp.defaultId)}`],
          notes,
        };
      }
      out.chromeProfiles.defaultId = cp.defaultId;
    } else if (cp.defaultId === null) {
      out.chromeProfiles.defaultId = null;
    }
    if (cp.shareHostHints !== undefined) {
      if (typeof cp.shareHostHints !== "boolean") {
        return {
          value: null,
          problems: [`chromeProfiles.shareHostHints 得是布尔值，收到 ${JSON.stringify(cp.shareHostHints)}`],
          notes,
        };
      }
      out.chromeProfiles.shareHostHints = cp.shareHostHints;
    }
    if (cp.profiles !== undefined) {
      if (cp.profiles === null || typeof cp.profiles !== "object" || Array.isArray(cp.profiles)) {
        return { value: null, problems: ["chromeProfiles.profiles 得是对象"], notes };
      }
      const normProfiles = {};
      for (const [pid, entry] of Object.entries(cp.profiles)) {
        if (!CHROME_PROFILE_ID_RE.test(pid)) {
          return {
            value: null,
            problems: [`chromeProfiles.profiles 里的配置文件 ID 不合法：${JSON.stringify(pid)}`],
            notes,
          };
        }
        if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
          return {
            value: null,
            problems: [`chromeProfiles.profiles.${pid} 得是对象`],
            notes,
          };
        }
        const cleanEntry = {};
        if (entry.label !== undefined && entry.label !== null) {
          if (typeof entry.label !== "string") {
            return { value: null, problems: [`chromeProfiles.profiles.${pid}.label 得是字符串`], notes };
          }
          const lbl = entry.label.trim();
          if (lbl.length > 40) {
            return { value: null, problems: [`chromeProfiles.profiles.${pid}.label 不能超过 40 字符`], notes };
          }
          cleanEntry.label = lbl;
        }
        if (entry.note !== undefined && entry.note !== null) {
          if (typeof entry.note !== "string") {
            return { value: null, problems: [`chromeProfiles.profiles.${pid}.note 得是字符串`], notes };
          }
          const note = entry.note.trim();
          if (note.length > 120) {
            return { value: null, problems: [`chromeProfiles.profiles.${pid}.note 不能超过 120 字符`], notes };
          }
          cleanEntry.note = note;
        }
        for (const ek of Object.keys(entry)) {
          if (!["label", "note"].includes(ek)) problems.push(`不认识的字段 chromeProfiles.profiles.${pid}.${ek}（已忽略）`);
        }
        normProfiles[pid] = cleanEntry;
      }
      out.chromeProfiles.profiles = normProfiles;
    }
    for (const ck of Object.keys(cp)) {
      if (!["defaultId", "shareHostHints", "profiles"].includes(ck)) {
        problems.push(`不认识的字段 chromeProfiles.${ck}（已忽略）`);
      }
    }
  }

  for (const k of Object.keys(raw)) if (!["version", "tools", "chromeProfiles"].includes(k)) problems.push(`不认识的字段 ${k}（已忽略）`);

  return { value: out, problems, notes };
}

/** 默认配置的一份可写副本 */
export function defaults() {
  return clone(DEFAULTS);
}

/*
 * 同步读一次。
 *
 * 返回 { value, problems, source }：
 *   source = "default"（文件不存在）/ "file"（读到了）/ "error"（存在但读不了）
 * source === "error" 时 value 为 null —— 调用方必须失败关闭（保住上一份好的），
 * 不能把它当成 "default"。
 */
export function loadSync(file = CONFIG_FILE) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return { value: defaults(), problems: [], notes: [], source: "default" };
    return { value: null, problems: [`读不了 ${file}：${e.message}`], notes: [], source: "error" };
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return { value: null, problems: [`${file} 不是合法 JSON：${e.message}`], notes: [], source: "error" };
  }
  const { value, problems, notes } = normalize(raw);
  if (value === null) return { value: null, problems, notes, source: "error" };
  return { value, problems, notes, source: "file" };
}

/*
 * 原子写：同目录临时文件 + rename。
 *
 * 必须同目录——跨文件系统 rename 会退化成拷贝，就不原子了。
 * 只有本进程/扩展改设置时才调它；读者从不写。
 */
export function saveSync(value, file = CONFIG_FILE) {
  const { value: clean, problems } = normalize(value);
  if (clean === null) throw new Error(`拒绝写入无效配置：${problems.join("；")}`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`;
  // mode 0600：rename 会把这个权限带给最终文件。别按 umask 落成 0644——
  // 所在目录已 0700，这是纵深防御，零成本。
  fs.writeFileSync(tmp, JSON.stringify(clean, null, 2) + "\n", { mode: 0o600 });
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {}
    throw e;
  }
  return clean;
}

/*
 * 盯着配置文件，变了就回调。返回 stop()。
 *
 * 盯的是**目录**不是文件：
 *   · 原子写是 rename，被 watch 的那个 inode 根本没被改过，watch 文件收不到事件；
 *   · 文件一开始不存在时 watch 文件直接抛 ENOENT，而「第一次创建配置」正是要监听的时刻；
 *   · 编辑器保存多半也是 rename-replace，同理。
 *
 * 防抖：一次保存常常连着来好几个事件（rename 前后、元数据），不合并的话
 * 一次改动会发好几条 listChanged，客户端跟着重拉好几次工具表。
 *
 * 另外还带一段**有界引导轮询**：`fs.watch` 在 macOS 上要过一小会儿才真的开始监听，
 * 这段窗口里的写入原生事件一条都不会有，靠比对文件指纹补上。收到第一个原生事件
 * （证明流活了）或超过上限就自动停，之后一律走原生事件。
 */
// 为什么要引导轮询（macOS 专有的一个永久丢失窗口，2026-09-11 实测）：
// libuv 在**另一个线程里异步**创建 FSEvents 流，sinceWhen = SinceNow。也就是说
// `fs.watch()` 已经返回、而流还没建好的这段时间里发生的写入，事件是**永久丢掉**的，
// 不是延迟到达。Node 24.11.1 上量：空闲时 60 次 0 丢、p99 48ms；8 个 CPU 忙循环压着时
// 60 次丢 1 次（等满 2000ms 仍无回调），而所有到达的回调延迟无一超过 250ms。
// GitHub Actions 的 macOS Node 24 job 就红在 test-config.mjs 的
// 「文件从无到有能被监听到」上。
// Linux 是 inotify，注册是同步的，没有这个窗口——但轮询两边都跑，不按平台分叉：
// 按平台分叉的代码只有一半会被 CI 覆盖到。
// 200ms 一轮取自上面的延迟分布（远小于「等不到就当丢了」的判据），10s 上限只是兜底：
// 流建不起来的话再轮询下去也是白费，而正常情况下第一个原生事件几十毫秒内就到了。
const BOOTSTRAP_POLL_MS = 200;
const BOOTSTRAP_MAX_MS = 10_000;

export function watch(onChange, { file = CONFIG_FILE, debounceMs = 80, _watchImpl = fs.watch } = {}) {
  const dir = path.dirname(file);
  const base = path.basename(file);
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {}

  // 指纹用 ino+size+mtimeMs：原子写换的是 inode（ino 变），就地改内容换的是 size/mtime。
  // 文件不存在记成 "absent"，这样「从无到有」和「从有到无」都是一次变化。
  const fingerprint = () => {
    try {
      const s = fs.statSync(file);
      return `${s.ino}:${s.size}:${s.mtimeMs}`;
    } catch {
      return "absent";
    }
  };

  let timer = null;
  let stopped = false;
  let poll = null;
  let fp = fingerprint();
  let w;

  // 原生事件和轮询共用这一个 debounce timer：同一次变更被两边都看见时只回调一次。
  const schedule = () => {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (!stopped) onChange(loadSync(file));
    }, debounceMs);
  };
  const stopPoll = () => {
    if (poll) clearInterval(poll);
    poll = null;
  };

  try {
    w = _watchImpl(dir, { persistent: false }, (_type, name) => {
      // 收到任何一个事件就说明流已经建好了（哪怕是别的文件的），引导轮询到此为止。
      // 判据放在文件名过滤**之前**：证明的是「流活了」，跟事件属于谁无关。
      stopPoll();
      // name 在个别平台可能是 null；那种时候宁可多读一次也不要漏
      if (name && name !== base) return;
      fp = fingerprint();
      schedule();
    });
  } catch (e) {
    // 监听不了不是致命的：启动时读到的那份照样能用，只是改了要重连才生效。
    // 这条路要让调用方知道，别假装热更新还在工作。
    return { ok: false, error: e, stop() {} };
  }
  // persistent:false 已经让它不阻止退出；再 unref 一次以防某些 Node 版本不认
  w.unref?.();

  const bootedAt = Date.now();
  poll = setInterval(() => {
    if (stopped) return stopPoll();
    const now = fingerprint();
    if (now !== fp) {
      fp = now;
      schedule();
    }
    if (Date.now() - bootedAt >= BOOTSTRAP_MAX_MS) stopPoll();
  }, BOOTSTRAP_POLL_MS);
  // 和 w 一样不许阻止进程退出
  poll.unref?.();

  return {
    ok: true,
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      stopPoll();
      try {
        w.close();
      } catch {}
    },
  };
}
