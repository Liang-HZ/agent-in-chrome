// Windows 上的进程链取证：把 `/bin/ps` 那一层换成一次 PowerShell 查询。
// 对外只有 winProc() / makeWinProcSource()，形状与 POSIX 版 procSource 相同：`.get(pid)`
// 回 {ppid, tty, command, name, start}。两个模块共用它——agent-identity 认「谁在开这一组」，
// session-id 认「是不是同一个客户端」；单开一个文件是因为 agent-identity 已经 import
// session-id，放进任何一边都会绕成循环依赖。取法与 POSIX 那边正好相反：一次把整条祖先链
// 取回来记住，全程只付一次 PowerShell 启动费。
//
// 为什么单开一个文件：进程链是**两个模块共用的地基**——agent-identity.mjs 靠它认
// 「谁在开这一组」（品牌 / 形态 / 工作区 / 会话标题），session-id.mjs 靠它认「这是
// 不是同一个客户端」（锚点 pid + 父进程启动时刻）。而 agent-identity 已经 import
// session-id（isLauncherFor），把 Windows 实现放进任何一边都会绕成循环依赖。
//
// 这一层不存在的后果不是「少显示一行」，而是 Windows 上下面这些**整片失效**（
// 2026-09-02 真机核对，Windows 10 + Chrome + Claude Code 桌面端）：
//
//   · procSource 每次 get() 都走进 catch → brandFallback / surface / userDataDir
//     全是 null，弹窗上那张卡只剩客户端自报的名字；
//   · resolveClientPid 跳不过启动器 → 装过 `npx @liang-hz/agent-in-chrome install` 的机器上，
//     客户端 pid 认成中间那层 `cmd /c mcp-launcher.bat`，于是 ~/.claude/sessions/<pid>.json
//     读不到 → **工作区（git 仓库名）和入口都没了**；
//   · parentStartToken 拿不到父进程启动时刻 → SESSION_ID 退回「一个进程一个 id」，
//     客户端重启 server 后继承不回上一茬身份，已接管的标签页当场变成别人的。
//
// 代价：一次 PowerShell 冷启动，实测本机 478ms（其中绝大部分是 powershell.exe 自己
// 起来的时间，查询本身在进程内只要 ~145ms）。所以这里的形状和 POSIX 那边**正好相反**
// ——那边逐个 pid 查最快（单查 1.6ms，全表 60ms），这边必须一次把整条祖先链取回来
// 记下，全程只付一次启动费。wmic 更便宜，但新版 Windows 已经把它移除了（本机实测
// ENOENT），不能依赖。

import { execFileSync } from "node:child_process";

/** 一条链最多往上认几跳。真机上最长的一条（node ← cmd ← claude.exe ← Claude.exe ← explorer）也就 5 跳 */
const MAX_HOPS = 12;

/**
 * 终端宿主：撞见它们等价于 POSIX 那边「这个进程有控制终端」——都是「用户在命令行里
 * 敲出来的」这一件事的证据。Windows 没有 tty 这一列，只能认宿主进程名。
 *
 * cmd.exe 也在列：它既可能是终端，也可能是 `cmd /c mcp-launcher.bat` 这种一次性启动器。
 * 后者由 isLauncherFor 在**更早的一步**（resolveClientPid）就跳过了，走不到形态判定
 * 这里来——所以这里不用、也不该再分辨一次。
 */
const TERMINALS = new Set([
  "cmd.exe", "powershell.exe", "pwsh.exe", "windowsterminal.exe", "openconsole.exe",
  "conhost.exe", "bash.exe", "sh.exe", "zsh.exe", "mintty.exe", "wsl.exe", "wslhost.exe",
  "git-bash.exe", "alacritty.exe", "wezterm-gui.exe", "hyper.exe", "cygwin.exe",
]);

/**
 * 桌面根：Windows 上「再往上就没有意义了」的那几个，对应 POSIX 的 launchd/init。
 * 撞见它们说明下面那一跳是个 GUI 进程——也就是桌面端形态。
 */
const ROOTS = new Set(["explorer.exe", "services.exe", "wininit.exe", "winlogon.exe", "userinit.exe", "svchost.exe", "system", "idle"]);

export function isWinTerminal(name) {
  return !!name && TERMINALS.has(String(name).toLowerCase());
}

export function isWinRoot(name) {
  return !!name && ROOTS.has(String(name).toLowerCase());
}

/**
 * 取整条祖先链的 PowerShell 脚本。要点：
 *
 *   · 一次 Get-CimInstance 拉全表进哈希表再往上走——按 pid 逐个 Get-CimInstance 也行，
 *     但每一跳都要过一次 WMI，白白多花几十毫秒；
 *   · CreationDate 转 FileTime（100ns 精度的整数）：SESSION_ID 要的是「同一个父进程
 *     恒定、不同父进程不同」，整数最好拼；
 *   · 用 -EncodedCommand 送进去（见 runChain）：脚本里有引号、`$`、大括号，
 *     经 execFile 的 Windows 引号规则再经 PowerShell 自己的解析，明文传必被咬。
 */
function chainScript(pid, maxHops) {
  return [
    "$ErrorActionPreference='SilentlyContinue'",
    "$m=@{}",
    "foreach($p in Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,CommandLine,Name){$m[[uint32]$p.ProcessId]=$p}",
    `$id=[uint32]${pid}`,
    "$o=@()",
    `for($i=0;$i -lt ${maxHops};$i++){`,
    "$p=$m[$id]; if(-not $p){break}",
    "$s=''; if($p.CreationDate){$s=[string]$p.CreationDate.ToFileTimeUtc()}",
    "$o+=[pscustomobject]@{pid=[int]$p.ProcessId;ppid=[int]$p.ParentProcessId;name=[string]$p.Name;cmd=[string]$p.CommandLine;start=$s}",
    "$id=[uint32]$p.ParentProcessId; if($id -le 0){break}}",
    "ConvertTo-Json -Compress -Depth 3 -InputObject @($o)",
  ].join(";");
}

function runChain(pid, exec, maxHops) {
  const b64 = Buffer.from(chainScript(pid, maxHops), "utf16le").toString("base64");
  const out = exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", b64], {
    encoding: "utf8",
    timeout: 8000,
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
    // stderr 必须丢掉：PowerShell 首次加载模块时会往 stderr 打一段 CLIXML 进度记录
    // （`#< CLIXML …正在准备首次使用模块`）。execFileSync 默认把它继承到我们的 stderr，
    // 而我们的 stderr 是客户端在读的日志——一次身份取证换来一屏乱码，还会被当成报错
    stdio: ["ignore", "pipe", "ignore"],
  });
  const rows = JSON.parse(String(out || "[]").trim() || "[]");
  return Array.isArray(rows) ? rows : [rows];
}

/*
 * 和 POSIX 版 procSource 同形状的快照源：只需要 `.get(pid)`。
 *
 * 记忆化的是**整条链**：第一次 get() 把从那个 pid 往上的每一跳都填进 memo，
 * 之后同一条链上的查询一次子进程都不再起。要查的 pid 不在 memo 里（链断了、
 * 或调用方从别处拿了个 pid）才会再起一次，且总次数封顶——一个 server 进程里
 * 起三次 PowerShell 已经说明链有问题，再起下去只是拖慢握手。
 */
export function makeWinProcSource(exec = execFileSync, { maxHops = MAX_HOPS, maxQueries = 3 } = {}) {
  const memo = new Map();
  let queries = 0;
  const load = (pid) => {
    if (queries >= maxQueries) return;
    queries++;
    let rows = [];
    try {
      rows = runChain(pid, exec, maxHops);
    } catch {
      // PowerShell 不可用 / 被策略挡下 / 超时：和 POSIX 那边 ps 不可用是同一种处境，
      // 所有靠进程链的判断退回 null，不猜
    }
    // 查过就记，查不到也记 null：否则「这条链上没有这个 pid」会变成每次调用一次 PowerShell
    if (!memo.has(pid)) memo.set(pid, null);
    for (const r of rows) {
      const id = Number(r?.pid);
      if (!Number.isInteger(id) || id <= 0) continue;
      memo.set(id, {
        ppid: Number.isInteger(Number(r.ppid)) ? Number(r.ppid) : null,
        // Windows 没有控制终端这一列。留 null 而不是编一个值：hasTty 认得 null，
        // 形态判定改走进程名（isWinTerminal），两条证据不能互相冒充
        tty: null,
        command: String(r.cmd || r.name || "").trim(),
        name: String(r.name || "").trim(),
        start: String(r.start || "") || null,
      });
    }
  };
  return {
    get(pid) {
      if (!Number.isInteger(pid) || pid <= 1) return null;
      if (!memo.has(pid)) load(pid);
      return memo.get(pid) || null;
    },
  };
}

/*
 * 进程内共享的那一份：agent-identity 的 procSource 和 session-id 的
 * processInfo / parentStartToken 认的必须是**同一张快照**——不只是省下两次
 * PowerShell 启动，更是因为两边各查一次会看到两个时刻的进程表，锚点和身份指纹
 * 对不上时的排查成本远高于这点开销。
 */
let shared = null;
export function winProc(exec = execFileSync) {
  if (!shared) shared = makeWinProcSource(exec || execFileSync);
  return shared;
}

/* 只给测试用：换掉共享快照（传 null 恢复成真机的那一份） */
export function setWinProc(src) {
  shared = src;
}
