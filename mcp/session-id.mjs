// 本 MCP 进程的会话身份（sid 的前缀 / 回落值）怎么来。
// 身份 = (客户端进程, 它的启动时刻) + 一次**认领**。客户端 = 父进程链上第一个不只是
// 「为拉起我们而存在」的进程；认领文件被一个**活着的**实例占着时，后来者顺延到下一个
// 槽位。于是两种情形都对：**先后**重启拿回同一个身份（前任已死，认领成功），**并发**
// 运行各自独立。客户端本身换了一茬时，靠认领文件里那份与 pid 无关的身份指纹继承旧 key。
// 本 MCP 进程的会话身份（sid 的前缀 / 回落值）怎么来。
//
// 为什么单独一个文件：这段推导是纯函数 + 一个认领动作，值得被单测钉住——
// 它错一次的表现是「标签页突然不归我了」，那个症状在真机上极难归因。
//
// ---------------------------------------------------------------------------
// 事故本体
//
// 老实现是 `s${process.pid}-${Date.now()}`，假设「一个 MCP 进程 = 一次会话」。
// 这个假设在真实客户端下不成立：**Claude Code 按需拉起、闲置回收 MCP server**。
// 用户在同一轮对话里连续操作，中间稍有停顿 server 就被回收；下一次调用拉起新进程、
// 新 pid，于是 sid 变了——扩展照旧按 sid 判归属，上一秒还归你的标签页立刻变成
// 「另一个 agent 会话的」，报「别去抢」。
//
// 2026-08-04 实测：一次多步表单操作里 sid 连换三次（s80337 → s82677 → s83022），
// 每次都把已接管的标签页孤儿化，多步浏览器任务根本做不完。
//
// ---------------------------------------------------------------------------
// 现在的做法：绑父进程 + 认领
//
// MCP server 是被客户端（Claude Code / Cursor / …）当子进程拉起的，所以
// **父进程 = 客户端**，它在整轮对话里稳定，正是「一次会话」该有的粒度。
//
// 只用 ppid 不够，两个坑：
//
//   1. pid 会被系统回收复用。隔一阵子另一个进程拿到同一个 ppid，就会继承上一个
//      会话的标签页归属。所以再拼上**父进程的启动时刻**——(ppid, 启动时刻)
//      这一对在一台机器上不会重复。
//
//   2. 同一个父进程可以**同时**拉起多个 server（测试夹具就是这么干的，用户也可能
//      同时开两个用同一客户端的会话）。它们必须互相隔离，否则两个会话抢同一批
//      标签页——那正是这套 sid 机制存在的理由。所以拿身份要先「认领」：
//      认领文件被一个**活着的**实例占着，后来者就退回到进程级唯一的身份。
//
// 于是两种情形都对：**先后**重启拿回同一个身份（前任已死，认领成功）；
// **并发**运行各自独立（占用者还活着，后来者去下一个槽位）。
//
// ---------------------------------------------------------------------------
// 第二次事故：父进程不一定是客户端（2026-08-13）
//
// 上面那套「父进程 = 客户端」的假设，在**桌面客户端**下不成立：它不直接 spawn
// server，中间隔着一个**一次性的**启动器。真机 ps（Claude 桌面端）：
//
//   node …/server.mjs            ← 我们
//     ← /Applications/Claude.app/Contents/Helpers/disclaimer …/mcp-launcher.sh
//     ← /Applications/Claude.app/Contents/MacOS/Claude          ← 真正的客户端
//
// 中间那层每拉起一次 server 就新建一个，所以 (ppid, 启动时刻) **每次重启都不同**——
// 等于退回了老实现。实测 15 分钟里 sid 换了 7 次，每换一次就在浏览器里留下一个
// 认不回来的标签组（用户看到的是「遗留 / 休眠」越攒越多）。
//
// 判据不能靠时间差之类的猜测（客户端 CLI 也常常是「起来就拉 server」）。这里认的是
// **一个确定的事实**：那一层的命令行里写着**我们自己的**启动脚本或 server 路径——
// 一个除了拉起我们别无用途的进程，天然不配当会话身份。于是往上再走一级。
// 其它客户端（CLI 直接 spawn）的父进程命令行里没有我们的路径，一步都不会多走。
//
// ---------------------------------------------------------------------------
// 第三次事故：客户端本身重启，身份就断了（2026-08-13）
//
// 上面两条都只保「server 重启」。**客户端自己重启**（用户退出 Claude Code 再进来，
// 或者换一轮对话）时 anchorPid 和 lstart 一起变，于是 key 全新——扩展那头组账本上
// 记的 sid 永远对不上号，用户上一轮开的那组标签页再也认不回来，只能等它过期解散。
//
// 所以认领文件里额外记一份**身份指纹**（工作区 · 品牌兜底 · 形态，全是本机取证、
// 与 pid 无关的东西）。新进程起来时先扫一遍：占用者已经死了、指纹跟我一模一样、
// 文件又不算太老的，**继承它的 key 当自己的 sid**。等于「同一个客户端、同一个目录、
// 一天之内」被当成同一段工作。
//
// 三条边界，缺一条这机制就会去抢别人的组：
//   · 占用者还活着的一律不碰——那是并发的另一段会话，不是我的前世。
//   · 指纹要**完全**一致，null 也算一个值：证据不足时宁可另起一个 sid，不去猜。
//   · 老格式的认领文件（没有 id 字段）不继承：没有指纹就没有判据，同上。
//
// 已知代价：两个同身份的 server 同时重启时可能互换 key（各自认回对方的组）——
// 与槽位那处是同一个 tradeoff，两边的组都还有人认，不会变成谁也够不着的遗留组。
//
// ---------------------------------------------------------------------------
// 第四次事故：启动器判据被 `--mcp-config` 骗了（2026-08-13）
//
// 第二次事故那条判据是「命令行里点名了我们的路径 = 只为拉起我们而存在」。它有一个
// 没写出来的前提：**只有启动器才会把我们的路径写在命令行里**。Claude 桌面端的
// 「本地 agent 模式」打破了这个前提——它每轮对话拉起一个 Claude Code 引擎进程，
// 而引擎的 argv 里嵌着一整份 MCP 配置：
//
//   …/Application Support/Claude/claude-code/2.1.227/claude.app/…/claude
//     --mcp-config {"mcpServers":{"agent-in-chrome":{"command":"node",
//                                 "args":["/…/mcp/server.mjs"]}}}
//
// 我们的 server.mjs 路径就在里面，于是引擎被判成启动器、被跳过，锚点一路爬到
// Claude.app 主进程。那个进程是 **app 级**的（多轮对话共用），后果有两条：每轮对话
// 只能靠槽位后缀区分（`-2`、`-3`，先后顺序一变就串），以及 `~/.claude/sessions/<pid>.json`
// 永远读不到——那个文件按**引擎 pid** 命名，四段身份里的会话名整段丢失。
//
// 判据补一条，同样只认确定的事实：**命令行里含 `--mcp-config` 的进程是在给我们递配置，
// 那是客户端在做的事，不是启动器在做的事。** 顺序上它排在「点名了 self」之前、排在
// `mcp-launcher.sh` 之后——旧连接器那层 disclaimer 的 argv 里只有脚本路径、没有
// `--mcp-config`，不受影响；万一哪天两者同时出现，认脚本那条更硬。
//
// 修完之后桌面端本地 agent 模式的形状是：server 的父进程直接就是引擎（含 --mcp-config），
// 一跳都不走，锚点 = 引擎 pid，每轮对话一个，会话文件也对得上号。

import fsMod from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { defaultDataDir } from "./token.mjs";
import { winProc } from "./proc-win.mjs";
import { readEnv } from "./env.mjs";

/** 认领记录多久算过期：父进程早没了的残留文件，超过这个期限顺手清掉 */
const STALE_MS = 7 * 24 * 60 * 60 * 1000;

let wseq = 0;
export function writeJsonAtomic(file, obj, fs = fsMod) {
  const tmp = `${file}.${process.pid}.${++wseq}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(obj), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {}
    throw e;
  }
}

export const pidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM"; // 存在但不属于我们，也算活着
  }
};

/*
 * 读父进程的启动时刻，返回可用于拼 id 的短字符串；读不到返回 null。
 *
 * 用 ps 的 lstart（绝对时间）而不是 etime（相对时长）：etime 每秒都在变，
 * 拿它拼 id 等于每次重启都换一个新 id，白改。
 */
export function parentStartToken(ppid, exec = execFileSync, { platform = process.platform } = {}) {
  if (!Number.isInteger(ppid) || ppid <= 1) return null;
  // Windows：快照里带的是 CreationDate 的 FileTime（100ns 整数），和 lstart 一样是
  // **绝对时刻**，直接换进制拼进 id。拿不到就返回 null，SESSION_ID 自己退回进程级唯一
  if (platform === "win32") {
    // BigInt 而不是 Number：FileTime 是 1.3e17 量级，超出 Number 的安全整数范围，
    // 转一道就丢掉末几位精度——那正好是「同一秒里起来的两个进程」要靠的那几位
    const t = winProc(exec).get(ppid)?.start;
    try {
      return t ? BigInt(t).toString(36) : null;
    } catch {
      return null;
    }
  }
  try {
    const out = exec("/bin/ps", ["-o", "lstart=", "-p", String(ppid)], {
      encoding: "utf8",
      timeout: 2000,
    });
    const s = String(out || "").trim();
    if (!s) return null;
    const t = Date.parse(s);
    if (Number.isFinite(t)) return t.toString(36);
    // Date.parse 认不出来（locale 异常）也别放弃：原样哈希成一个短串。
    // 它只需要「同一个父进程恒定、不同父进程不同」，不需要能还原成时间
    let h = 0;
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36);
  } catch {
    return null;
  }
}

/** 一个客户端最多分出几个并发槽位；超了退回进程级唯一身份 */
const MAX_SLOTS = 8;

/**
 * 继承一个旧 key 最多回溯多久。超过这个期限的组早就被扩展解散了（那边的窗口是
 * 15 分钟），继承回来只是拿到一个空壳 sid，白让两段无关的工作共用一个身份。
 */
const INHERIT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/*
 * 身份指纹：认领文件里用来判断「这是不是同一个客户端、同一段工作」的那几个字段。
 *
 * 只取**与 pid 无关**的本机取证结果——它们在同一个客户端、同一个目录下重启前后
 * 必须逐字相同，否则继承就成了瞎认。会话标题不进指纹：它是对话开始后才生成的，
 * 启动这一刻取不到，进了指纹反而每次都对不上。
 */
export function fingerprintOf(local) {
  if (!local || typeof local !== "object") return null;
  return { w: local.workspace ?? null, b: local.brandFallback ?? null, s: local.surface ?? null };
}

/** 指纹相等。null 也是一个值：一边有工作区一边没有，就是两段不同的工作 */
function sameFingerprint(a, b) {
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  return (a.w ?? null) === (b.w ?? null) && (a.b ?? null) === (b.b ?? null) && (a.s ?? null) === (b.s ?? null);
}

/*
 * 造一个「继承旧 key」的函数。**继承成功返回那个 key**（没得继承返回 false）。
 *
 * 只在自己的 key 还没有认领文件时才找——那正是「客户端换了一茬」的形状。key 已经
 * 在了说明同一个客户端还在原地（只是 server 被回收重启），走原来的认领路就对了，
 * 这时候去翻别的槽位只会把两个都是自己的槽位调换过来。
 */
export function makeInheritor({
  dir = defaultDataDir(),
  fs = fsMod,
  isAlive = pidAlive,
  now = Date.now,
  maxAgeMs = INHERIT_MAX_AGE_MS,
} = {}) {
  return function inherit(key, fingerprint, pid) {
    if (!key || !fingerprint) return false;
    if (fs.existsSync(path.join(dir, `session-${key}.json`))) return false;
    let names = [];
    try {
      names = fs.readdirSync(dir).filter((n) => n.startsWith("session-") && n.endsWith(".json"));
    } catch {
      return false;
    }
    let best = null;
    for (const n of names) {
      let d = null;
      try {
        d = JSON.parse(fs.readFileSync(path.join(dir, n), "utf8"));
      } catch {
        continue; // 坏文件：不猜
      }
      if (!d || typeof d !== "object") continue;
      if (!d.id) continue; // 老格式没有指纹 = 证据不足
      if (isAlive(d.pid)) continue; // 还有人占着：那是并发的另一段会话
      const at = Number(d.at || 0);
      if (!(now() - at < maxAgeMs)) continue;
      if (!sameFingerprint(d.id, fingerprint)) continue;
      if (!best || at > best.at) best = { at, name: n };
    }
    if (!best) return false;
    const got = best.name.slice("session-".length, -".json".length);
    try {
      writeJsonAtomic(path.join(dir, best.name), { pid, at: now(), id: fingerprint }, fs);
    } catch {
      return false; // 写不进去就没接管成功，别声称继承到了
    }
    return got;
  };
}

/*
 * 造一个「认领某个会话身份」的函数。**认领成功返回真正拿到的 key**（失败返回 false）。
 *
 * 用独占创建（flag "wx"）抢，抢不到再看占用者死没死——顺序反过来的话，
 * 两个同时启动的实例会双双读到「没人占」，然后一起写，一起以为自己拿到了。
 *
 * **槽位**：同一个客户端可以同时开好几轮对话，每轮一个 server。第一个拿 `key`，
 * 后来的依次拿 `key-2`、`key-3`……返回的就是实际拿到的那个；槽位用完则失败，
 * 由调用方退回进程级唯一的身份。
 */
/**
 * 造一个「认领某个会话身份」的函数。**认领成功返回真正拿到的 key**（失败返回 false）。
 *
 * 用独占创建（flag "wx"）抢，抢不到再看占用者死没死——顺序反过来的话，
 * 两个同时启动的实例会双双读到「没人占」，然后一起写，一起以为自己拿到了。
 *
 * **槽位**：同一个客户端可以同时开好几轮对话，每轮一个 server。第一个拿 `key`，
 * 后来的依次拿 `key-2`、`key-3`……返回的就是实际拿到的那个。以前这里只有一个槽，
 * 抢不到的一律退回「自己的 pid」——而那个身份**每次重启都会变**，于是第二轮往后的
 * 对话每被回收一次就丢一次标签组。槽位让它们各自也稳定下来。
 *
 * 代价是**两个 server 同时重启**时可能互换槽位（各自认回对方的组）。这是拿一个
 * 罕见的错配换掉一个必然发生的丢失：两边的组都还有人认，不会变成谁也够不着的遗留组。
 */
export function makeClaimer({ dir = defaultDataDir(), fs = fsMod, isAlive = pidAlive, maxSlots = MAX_SLOTS } = {}) {
  return function claim(key, pid, fingerprint = null) {
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch {}
    for (let slot = 1; slot <= maxSlots; slot++) {
      const slotKey = slot === 1 ? key : `${key}-${slot}`;
      const file = path.join(dir, `session-${slotKey}.json`);
      // id 是身份指纹，供下一茬客户端继承这个 key 用（见文件头第三次事故）；
      // 取不到身份时就不写，读的那头据此判定「证据不足，不继承」
      const payloadObj = fingerprint ? { pid, at: Date.now(), id: fingerprint } : { pid, at: Date.now() };
      const payload = JSON.stringify(payloadObj);
      try {
        fs.writeFileSync(file, payload, { flag: "wx", mode: 0o600 });
        return slotKey;
      } catch (e) {
        if (e?.code !== "EEXIST") return false; // 目录不可写等：别硬拿，退回唯一身份
      }
      let cur = null;
      try {
        cur = JSON.parse(fs.readFileSync(file, "utf8"));
      } catch {}
      // 占用者还活着（且不是自己）→ 这个槽轮不到我们，看下一个
      if (cur && cur.pid !== pid && isAlive(cur.pid)) continue;
      try {
        writeJsonAtomic(file, payloadObj, fs);
        return slotKey;
      } catch {
        return false;
      }
    }
    return false;
  };
}

/** 顺手清掉父进程早已不在、且久未更新的认领文件，别让这个目录只涨不减 */
export function pruneClaims({ dir = defaultDataDir(), fs = fsMod, isAlive = pidAlive, now = Date.now } = {}) {
  let removed = 0;
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.startsWith("session-") && n.endsWith(".json"));
  } catch {
    return 0;
  }
  for (const n of names) {
    const f = path.join(dir, n);
    try {
      const d = JSON.parse(fs.readFileSync(f, "utf8"));
      if (isAlive(d?.pid)) continue;
      if (now() - Number(d?.at || 0) < STALE_MS) continue;
      fs.unlinkSync(f);
      removed++;
    } catch {
      // 损坏的认领文件超过一定时间后清理，避免历史脏字节长期滞留
      try {
        const st = fs.statSync(f);
        if (now() - Number(st?.mtimeMs || 0) >= Math.min(STALE_MS, 5 * 60_000)) {
          fs.unlinkSync(f);
          removed++;
        }
      } catch {}
    }
  }
  return removed;
}

/* 读某个进程的命令行（含参数）；读不到返回空串 */
export function processInfo(pid, exec = execFileSync, { platform = process.platform } = {}) {
  if (!Number.isInteger(pid) || pid <= 1) return { ppid: null, command: "" };
  // Windows 没有 /bin/ps：走共享的那份进程链快照（同一次 PowerShell 的结果，
  // 与 agent-identity 认的是同一张表，见 proc-win.mjs）
  if (platform === "win32") {
    const p = winProc(exec).get(pid);
    return p ? { ppid: p.ppid, command: p.command } : { ppid: null, command: "" };
  }
  try {
    const out = exec("/bin/ps", ["-o", "ppid=,command=", "-p", String(pid)], { encoding: "utf8", timeout: 2000 });
    const s = String(out || "").trim();
    const m = /^(\d+)\s+([\s\S]*)$/.exec(s);
    if (!m) return { ppid: null, command: "" };
    return { ppid: Number(m[1]), command: m[2] };
  } catch {
    return { ppid: null, command: "" };
  }
}

/*
 * 这个进程是不是「只为拉起我们而存在」的一次性启动器？
 *
 * 判据是它的命令行里点名了**我们自己的**文件——启动脚本，或这次跑的这份 server。
 * 不用时间差、不用进程名白名单：那些都是猜，而猜错的代价是把身份绑到一个错的进程上。
 *
 * 一条例外：命令行里含 `--mcp-config` 的，是**把配置递给我们的客户端**（我们的路径出现
 * 在它 argv 里的那份 JSON 里），不是启动器。
 */
/**
 * 这个进程是不是「只为拉起我们而存在」的一次性启动器？
 *
 * 判据是它的命令行里点名了**我们自己的**文件——启动脚本，或这次跑的这份 server。
 * 不用时间差、不用进程名白名单：那些都是猜，而猜错的代价是把身份绑到一个错的进程上。
 *
 * 例外：命令行里含 `--mcp-config` 的，是**把配置递给我们的客户端**（我们的路径出现在
 * 它 argv 里的那份 JSON 里），不是启动器。见文件头第四次事故。
 */
export function isLauncherFor(command, self) {
  if (!command) return false;
  // Windows 上装出来的是 mcp-launcher.bat（scripts/install.mjs 按平台选后缀），
  // 客户端拉起它的形状是 `cmd /d /s /c "…\mcp-launcher.bat"`——不认这个后缀，
  // 客户端 pid 就锚在那个用完就走的 cmd.exe 上：工作区、入口、会话继承一起没了
  if (/mcp-launcher\.(sh|bat|cmd)\b/i.test(command)) return true;
  if (command.includes("--mcp-config")) return false;
  return !!(self && command.includes(self));
}

/*
 * 沿父进程链往上找**真正的客户端**：跳过一次性启动器那几层（见 isLauncherFor）。
 * 返回 { pid, hops }；一步都不用走时 hops 为 0。
 *
 * 全项目只此一份走链实现：agent-identity.mjs 的 resolveClientPid 换个 info 取数口调它。
 * 两处认到的必须是同一个进程，所以循环不许再抄一遍。
 */
/**
 * 沿父进程链往上找**真正的客户端**：跳过一次性启动器那几层（见文件头第二次事故）。
 * 返回 { pid, hops }；一步都不用走时 hops 为 0。
 *
 * 全项目只此一份走链实现：agent-identity.mjs 的 resolveClientPid 换个 info 取数口
 * 调它（那边手里有 ps 快照）。两处认到的必须是同一个进程，所以循环不许再抄一遍。
 */
export function clientPid({ ppid = process.ppid, self = process.argv[1], info = processInfo, maxHops = 3 } = {}) {
  let cur = ppid;
  for (let hops = 0; hops < maxHops; hops++) {
    const { ppid: up, command } = info(cur);
    if (!isLauncherFor(command, self)) return { pid: cur, hops };
    if (!Number.isInteger(up) || up <= 1) return { pid: cur, hops }; // 再往上就是 launchd，到此为止
    cur = up;
  }
  return { pid: cur, hops: maxHops };
}

/*
 * 推导本进程的 SESSION_ID。
 *
 * 优先级：显式环境变量 > 继承同身份的旧 key > 认领到的客户端身份 > 回落到进程级
 * 唯一（老行为）。最后那一档在两种情况下走：拿不到客户端进程信息（ps 不可用），
 * 或所有槽位都被活着的实例占着。两种都不比改动前更差。
 *
 * `identity` 是 agent-identity.mjs 的 probeLocal() 结果，只用来算指纹。不传就退回
 * 改动前的行为：不继承，也不往认领文件里写指纹。
 */
export function deriveSessionId({
  env = process.env,
  ppid = process.ppid,
  pid = process.pid,
  now = Date.now,
  startToken = parentStartToken,
  claim = null,
  anchor = null,
  identity = null,
  inherit = null,
} = {}) {
  const explicit = readEnv("SESSION_ID", env);
  if (explicit) return explicit;
  // 父进程可能只是个一次性启动器，那样的身份每次重启都不同（见文件头）
  const anchorPid = (anchor || clientPid)({ ppid }).pid;
  const tok = startToken(anchorPid);
  if (tok) {
    const key = `${anchorPid}-${tok}`;
    const fp = fingerprintOf(identity);
    // 客户端自己重启过 → key 全新，先看有没有同身份的旧 key 可以接着用
    if (fp) {
      const old = (inherit || makeInheritor())(key, fp, pid);
      if (old) return `s${old}`;
    }
    const doClaim = claim || makeClaimer();
    const got = doClaim(key, pid, fp);
    if (got) return `s${got}`;
  }
  return `s${pid}-${now().toString(36)}`;
}
