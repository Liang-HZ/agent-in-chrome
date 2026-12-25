// 这一组标签页背后是「谁、在哪、在做哪一段对话」——四段身份（品牌 / 形态 / 工作区 /
// 会话名）的本机取证。MCP 握手里的 clientInfo 不够用：name 常常是**发协议帧的那层
// 中间件**在自报，而且它答不出形态、工作区和这一段对话叫什么。证据全在本机——父进程链、
// 自己的 cwd、客户端写在磁盘上的会话记录。**一条映射表都不写**：没有「进程名 → 品牌」
// 的白名单，那些是猜；这一整块东西唯一的用处就是认出是谁，**显示错了比不显示更坏**，
// 所以每一段都有「没证据就是 null」这条出口——宁可少显示一段，不许编。
// 这一组标签页背后是「谁、在哪、在做哪一段对话」。
//
// ---------------------------------------------------------------------------
// 为什么光靠 clientInfo 不够
//
// MCP 握手的 `initialize` 里 clientInfo 是必填字段，客户端自报家门。Claude Code
// 报得很规矩（`{name:"claude-code", title:"Claude Code", version:"2.1.227"}`），
// 于是弹窗上原来直接显示 `title || name`。
//
// 但**同一家客户端的另一个入口报的是机器串**。实测 Claude 桌面端的「本地 agent 模式」：
//
//   {"name":"local-agent-mode-agent-in-chrome","title":null,"version":"1.0.0"}
//
// 那个 `agent-in-chrome` 是**我们自己**在它配置里的名字（用户改过名就跟着改），
// 跟哪家客户端毫无关系。用户看到的就是一句 `local-agent-mode-agent-in-chrome`——
// 比不显示还糟：它看起来像身份，实际一个字都没回答「谁在开这一组」。
//
// 「报机器串」不是孤例，是**没报 title 的客户端的常态**——name 报的往往是发协议帧
// 的那层中间件，version 跟着那层走（2026-08-13 真机实样）：
//
//   Qoder CN 1.23.0    {"name":"mcphost","title":null,"version":"0.1.0"}   ← 内嵌的 Go MCP host
//   Trae CN  3.3.83    {"name":"Trae","title":null,"version":"1.107.1"}    ← 版本是底下 VS Code 的
//   WorkBuddy          {"name":"connector:custom-mcp:agent-in-chrome","title":null,"version":"1.0.0"}
//                                                                          ← 连接器代理 + 我们自己的配置名
//
// 而且就算 clientInfo 报得好，它也只答得出品牌，答不出另外三件事：跑在 CLI 还是
// 桌面端、开在哪个仓库、这一段对话叫什么。同时开着四五个 Claude Code 会话时，
// 只写「Claude Code」和不写没有区别。
//
// ---------------------------------------------------------------------------
// 现在的做法：在本机取证，不做映射表
//
// MCP server 是客户端拉起的**子进程**，所以关于「谁拉起了我」的证据全在本机：
// 父进程链、自己的 cwd、客户端自己写在磁盘上的会话记录。四段身份各有各的证据：
//
//   品牌   clientInfo.title > 父进程链（.app 包名 / 裸进程名）> clientInfo.name
//          （name 常是中间件在自报，见上面的实样；title 才是郑重报的家门）
//   版本   跟品牌同源：clientInfo 的品牌配 clientInfo.version，.app 包的品牌配
//          Info.plist 的 CFBundleShortVersionString，裸进程名没有版本
//   形态   客户端自报的 entrypoint（只认 "cli"）> 父进程链上有没有终端
//   工作区 cwd 往上找 .git → 仓库名；找不到就用目录名。临时目录、隐藏目录下的
//          cwd 不算（那是客户端的管道工程，不是用户的项目）
//   会话名 调用方在 `params._meta` 里自报的会话 id（协议级：ZCode / Trae /
//          Antigravity / Codex / WorkBuddy，见 readSessionTitle），或客户端写在磁盘上的
//          会话记录（Claude Code 系、WorkBuddy 的会话库，见 readWorkbuddySessionTitle）
//
// **一条映射表都不写。** 没有 `claude-code → Claude Code` 这种对照，也没有
// 「进程名 → 品牌」的白名单：那些是猜，猜错了会安静地显示成另一家的名字，而这
// 一整块东西唯一的用处就是认出是谁——**显示错了比不显示更坏**。所以每一段都有
// 「没证据就是 null」这条出口，宁可少显示一段，不许编。
//
// 仅有的两处按模式识别（informativeName）都不是猜品牌，是判定「这个字符串不含
// 身份信息」：`local-agent-mode-*` 前缀，和带冒号的命名空间串（`connector:…`）。
// 判错的代价只是退回去用父进程链的证据。
//
// ---------------------------------------------------------------------------
// 实测样本（2026-08-13，macOS 14.5，`ps -Ao pid=,ppid=,tty=,command=`）
//
//   Claude 桌面端的本地 agent 模式（就是上面报机器串的那个）
//     node …/server.mjs                                        tty ??
//       ← /Applications/Claude.app/Contents/Helpers/disclaimer …/mcp-launcher.sh
//       ← /Applications/Claude.app/Contents/MacOS/Claude       tty ??   ← 认到 .app 包名「Claude」
//
//   Claude Code（跑在桌面端里）
//     node …/mcp/server.mjs                                    tty ??
//       ← …/Application Support/Claude/claude-code/2.1.227/claude.app/Contents/MacOS/claude
//         --mcp-config {"mcpServers":{"agent-in-chrome":{"command":"node","args":["/…/mcp/server.mjs"]}}}
//     env 里还有 CLAUDE_CODE_ENTRYPOINT=claude-desktop、CLAUDE_CODE_HOST_SESSION_ID=local_…
//     引擎 argv 里嵌着我们的路径 —— `isLauncherFor` 必须**不**把它当启动器，否则锚点会
//     爬到 app 主进程上去（见 session-id.mjs 文件头第四次事故）
//
//   ZCode（另一家桌面端，argv0 没有路径）
//     node …/server.mjs ← zcode-cli ← zcode-host-local-1 ← ZCode（ppid=1，全程没终端）
//
//   Qoder（VS Code 系）
//     node …/server.mjs ← …/bin/aarch64_darwin/QoderCN start ← /Applications/Qoder CN.app/Contents/MacOS/Electron
//     ← 包名「Qoder CN」比可执行文件名「Electron」有用得多，所以认的是 .app 而不是 argv0
//     clientInfo 报的是内嵌的 mcphost 0.1.0；spawn 时 cwd=/（没有工作区，对的）
//
//   Trae CN（VS Code 系）
//     node …/server.mjs ← Trae CN Helper (Plugin).app（extensionHost）← /Applications/Trae CN.app/Contents/MacOS/Electron
//     spawn 时 cwd 是家目录 → 工作区照旧不显示；它的 env 里也没有工作区路径可取
//
//   WorkBuddy（连接器代理，config 里是 http proxy + 直连两条）
//     node …/server.mjs ← /Applications/WorkBuddy.app/Contents/MacOS/Electron …/daemon-app-server-entry.js --stdio
//     cwd 是 ~/.workbuddy/logs/mcp-runtime/custom-mcp_agent-in-chrome-0b59ed7c —— 隐藏目录，
//     不算工作区（readWorkspace 的噪音过滤就是为它加的）
//
// 终端里跑的客户端则会在链上撞见一个有 tty 的进程（`ttys001`），那就是 CLI。
// 这条判据比「进程名像不像 CLI」硬：有控制终端 = 从命令行起来的。

import fsMod from "node:fs";
import osMod from "node:os";
import path from "node:path";
import zlibMod from "node:zlib";
import { execFileSync } from "node:child_process";

// 走父进程链只有一份实现（连同它的启动器判据 isLauncherFor），见 resolveClientPid
import { clientPid } from "./session-id.mjs";
import { isWinRoot, isWinTerminal, winProc } from "./proc-win.mjs";

/* 字段一律截断后再往外发：这些值都来自别人（客户端字符串、目录名、会话标题） */
export function clip(v, max) {
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (!s) return null;
  return s.length > max ? s.slice(0, max) : s;
}

/**
 * 逐个进程查，查过的记下来。
 *
 * 一次 `ps -Ao` 拿全表也行，但实测这台机器上（约 700 个进程）要 **60ms**，而按 pid
 * 单查是 **1.6ms**——一条链最多走十来跳，逐级查反而快一个量级。这段代码在握手路径上，
 * 差的这几十毫秒是所有客户端每次拉起 server 都要付的。
 *
 * 返回的对象只需要 `.get(pid)`，所以测试里直接塞一个普通 Map 就能替换掉整个进程层。
 */
export function procSource(exec = execFileSync, { platform = process.platform } = {}) {
  // Windows 上没有 /bin/ps，也没有「逐个查更快」这回事：整条链一次取回、全程只付
  // 一次子进程启动费（为什么必须有这一层，见 proc-win.mjs 的文件头）
  if (platform === "win32") return winProc(exec);
  const memo = new Map();
  return {
    get(pid) {
      if (!Number.isInteger(pid) || pid <= 1) return null;
      if (memo.has(pid)) return memo.get(pid);
      let v = null;
      try {
        const out = exec("/bin/ps", ["-o", "ppid=,tty=,command=", "-p", String(pid)], {
          encoding: "utf8",
          timeout: 2000,
        });
        const m = /^\s*(\d+)\s+(\S+)\s+([\s\S]*)$/.exec(String(out || "").trim());
        if (m) v = { ppid: Number(m[1]), tty: m[2], command: m[3].trim() };
      } catch {
        // ps 不可用（容器、权限）：所有靠进程链的判断都退回 null，不猜
      }
      memo.set(pid, v);
      return v;
    },
  };
}

/** 有控制终端 = 这个进程是从命令行起来的。ps 对没有终端的进程打 `??` */
export function hasTty(tty) {
  return !!tty && tty !== "??" && tty !== "?" && tty !== "-";
}

/*
 * 从命令行里认出 macOS 的 .app 包名：`/Applications/Qoder CN.app/Contents/MacOS/Electron`
 * → `Qoder CN`。认包名而不是可执行文件名，因为后者常常是 `Electron` / `claude` 这种
 * 答不出品牌的东西。
 */
/**
 * 从命令行里认出 macOS 的 .app 包名：`/Applications/Qoder CN.app/Contents/MacOS/Electron`
 * → `Qoder CN`。认包名而不是可执行文件名，因为后者常常是 `Electron` / `claude` 这种
 * 答不出品牌的东西。
 *
 * 包名可以带空格，所以没法先按空格切出 argv0；改为要求 `.app/Contents/MacOS/` 之前
 * 那一段像一条绝对路径（以 / 开头、中间不出现 ` -` 这种参数的样子）——参数里出现的
 * 包路径不会被当成本进程自己的。
 */
export function bundleName(command) {
  return bundleMatch(command)?.name || null;
}

/**
 * 同上，但连 .app 目录的路径一起给出——版本号要从它的 Info.plist 里读。
 *
 * 名字和版本取**最外层**的 .app：Electron 系的子进程常跑在
 * `Trae CN.app/Contents/Frameworks/Trae CN Helper (Plugin).app/…` 这种嵌套包里，
 * 「Trae CN Helper (Plugin)」不是品牌，版本号也只有外层主包的 Info.plist 是对的。
 */
export function bundleMatch(command) {
  const s = String(command || "");
  const marker = ".app/Contents/MacOS/";
  const i = s.indexOf(marker);
  if (i < 0) return null;
  const head = s.slice(0, i);
  if (!head.startsWith("/") || / -/.test(head)) return null;
  const outerHead = s.slice(0, s.indexOf(".app/")); // 首个 .app，⊆ head，校验被上面盖住
  const name = clip(outerHead.slice(outerHead.lastIndexOf("/") + 1), 40);
  return name ? { name, appDir: `${outerHead}.app` } : null;
}

/**
 * 这个进程自己是不是活在那个 .app 包里。
 *
 * 判据是「命令行**以包路径开头**」，不是「命令行里出现过这个包路径」——后者会把
 * `open -a /Applications/X.app/...` 这种参数里提到包的情况也算进去。
 *
 * 不能用 `split(/\s/)[0]` 取 argv0：**包路径里可以有空格**
 * （`/Users/u/Library/Application Support/Claude/…`），切出来会断在 "Application" 上。
 * 也不能靠 `bundleMatch`：Qoder CN 的客户端可执行文件在
 * `Qoder CN.app/Contents/Resources/app/resources/bin/aarch64_darwin/QoderCN`，
 * 那条路径里没有 `.app/Contents/MacOS/`，`bundleMatch` 直接返回 null——
 * 而它确实就是 Qoder CN 自己的进程。
 */
function livesInBundle(command, appDir) {
  if (!appDir) return false;
  // ps 一般不给我们加引号，但加了也不能因此判成「不在包里」
  const s = String(command || "").trim().replace(/^"/, "");
  return s.startsWith(`${appDir}/`);
}

/**
 * .app 包自己的版本号（Info.plist 的 CFBundleShortVersionString）。
 *
 * 为什么要它：clientInfo.version 报的是**发协议帧的那层**的版本——Qoder 报内嵌
 * mcphost 的 0.1.0，Trae 报底下 VS Code 的 1.107.1，都不是用户装的那个 App 的版本。
 * 品牌认的是 .app 包名时，版本也必须来自同一个包，否则就是「Qoder CN 0.1.0」这种
 * 两头拼错的话。
 *
 * 结果按 appDir 记忆化：App 版本在进程活着期间不会变，而这个函数在每帧的
 * 身份刷新路径上。
 */
const bundleVersionMemo = new Map();
export function readBundleVersion(appDir, { exec = execFileSync } = {}) {
  if (!appDir || typeof appDir !== "string") return null;
  if (bundleVersionMemo.has(appDir)) return bundleVersionMemo.get(appDir);
  let v = null;
  try {
    // Windows 上「品牌所在的那个东西」是一个 .exe 而不是 .app 包（见 walkSurface 的
    // guiSurface），版本号在它自己的版本资源里。理由与 macOS 那边逐字相同：品牌认的是
    // 谁，版本就必须来自谁，不许拿协议帧那层的版本顶上
    const out = /\.exe$/i.test(appDir)
      ? exec(
          "powershell.exe",
          ["-NoProfile", "-NonInteractive", "-Command", "(Get-Item -LiteralPath $env:STAGEFINCH_EXE).VersionInfo.ProductVersion"],
          // 路径经环境变量递进去，不拼进脚本：包名里可以有空格、引号、`$`
          // stderr 丢掉的理由同 proc-win.mjs 的 runChain
          {
            encoding: "utf8",
            timeout: 4000,
            windowsHide: true,
            stdio: ["ignore", "pipe", "ignore"],
            env: { ...process.env, STAGEFINCH_EXE: appDir },
          }
        )
      : exec(
          "/usr/bin/plutil",
          ["-extract", "CFBundleShortVersionString", "raw", "-o", "-", path.join(appDir, "Contents", "Info.plist")],
          { encoding: "utf8", timeout: 2000 }
        );
    v = clip(String(out || "").trim(), 20);
  } catch {
    // 读不到（包被删了、plutil 不在）就不显示版本，不许拿别层的版本顶上
  }
  bundleVersionMemo.set(appDir, v);
  return v;
}

/** 这些名字是运行时/壳，不是品牌——认到它们就当没认出来 */
const NOT_A_BRAND = new Set([
  "node", "node.js", "deno", "bun", "python", "python3", "java", "ruby", "perl",
  "electron", "sh", "bash", "zsh", "fish", "dash", "login", "tmux", "screen",
  "ssh", "sshd", "code", "cli", "main", "app", "helper", "launchd",
]);

/**
 * npm/pnpm 的 bin shim：`node …/node_modules/.bin/<name> …` 里的 <name>。
 *
 * argv0 是 node 时 plainName 认不出品牌，但 shim 路径里的名字是**包自己在 npm 里
 * 注册的命令名**——用户在终端敲的就是它（实测 DeepSeek Harness：
 * `node ~/.npm/_npx/…/node_modules/.bin/dsh web`，认出「dsh」）。证据等级和
 * .app 包名同类：都是安装物自己声明的名字，不是我们的映射表。
 *
 * 只认 `/node_modules/.bin/` 这一段：`~/.nvm/…/bin/claude` 这类裸 bin 目录不算——
 * 那里的名字 plainName 本来就拿得到（argv0 不是 node 时），而 argv0 是 node、
 * 脚本又不在 .bin 下的（WorkBuddy 的 daemon-app-server-entry.js）是内部管道，
 * 报出来就是机器串。
 */
export function binShimName(command) {
  const m = /[\\/]node_modules[\\/]\.bin[\\/]([\w.\-+]{2,40})(?:[\s]|$)/.exec(String(command || ""));
  if (!m) return null;
  const base = m[1].replace(/\.(cmd|exe|bat|ps1)$/i, "");
  if (!base || NOT_A_BRAND.has(base.toLowerCase())) return null;
  return clip(base, 40);
}

/**
 * argv0 的裸名字（`ZCode` 这种改过 argv0 的 GUI 进程），认不出品牌就返回 null。
 *
 * Windows 的三处不同都要认，否则这个函数在那边**永远返回 null**（真机踩过）：
 * 路径分隔符是 `\`（只按 `/` 切，`C:\…\Claude.exe` 整条路径会被当成 base，
 * 过不了下面那条形状正则）；argv0 常常被引号包着（`"C:\Program Files\nodejs\node.exe"`，
 * 路径里的空格靠引号断句，不能按空格切）；名字带 `.exe` 后缀（不去掉的话
 * `node.exe` 认不出是运行时、会被当成品牌报出去）。
 */
export function plainName(command) {
  const s = String(command || "").trim();
  if (!s || s.startsWith("-")) return null;
  // 引号包着的 argv0 先按引号取（路径里可以有空格），否则才按空白切
  const m = /^"([^"]+)"/.exec(s);
  const argv0 = m ? m[1] : s.split(/\s/)[0];
  const cut = Math.max(argv0.lastIndexOf("/"), argv0.lastIndexOf("\\"));
  const base = argv0.slice(cut + 1).replace(/\.(exe|cmd|bat|com)$/i, "");
  if (!base || NOT_A_BRAND.has(base.toLowerCase())) return null;
  if (!/^[\w.\-+]{2,40}$/.test(base)) return null;
  return clip(base, 40);
}

/**
 * Windows 上「品牌所在的那个可执行文件」——和 macOS 的 .app 包目录同一个角色：
 * 认出品牌的那一跳，版本号就得从同一个东西上读（见 readBundleVersion）。
 */
export function exePathOf(command) {
  const s = String(command || "").trim();
  const m = /^"([^"]+)"/.exec(s);
  const argv0 = m ? m[1] : s.split(/\s/)[0];
  return /\.exe$/i.test(argv0) && /[\\/]/.test(argv0) ? argv0 : null;
}

/*
 * 沿父进程链找形态与品牌的证据，先撞见哪个算哪个：
 *
 *   撞见有终端的进程            → CLI（从命令行起来的）
 *   撞见**客户端自己的** .app   → 桌面端，顺带拿到包名当品牌候选
 *   一路走到 launchd 都没终端   → 桌面端（GUI 进程的典型形状，如 ZCode）
 *
 * 第二条的「自己的」是必要条件：链上撞见的 `.app` 未必装着客户端——从桌面端里起的
 * CLI 就会撞见**启动它的那个 app**。这种包不认，就地返回「无证据」，让上层回落到
 * 客户端自报的名字（继续往上走也一样错，上面只有那个 app 的其它进程）。
 *
 * Windows 上三条证据各有对应物，判据不同、结论一模一样：
 *
 *   撞见终端宿主进程                    → CLI（那边没有 tty 这一列，认进程名，
 *                                        见 proc-win.mjs 的 TERMINALS）
 *   撞见 explorer.exe 这类桌面根        → 桌面端，**上一跳**就是那个 GUI 进程
 *                                        （对应 macOS 的「launchd 直属」）
 *   链在半路断了（父进程已退出，很常见） → 同上，按最后见到的那一跳算桌面端
 *
 * 最后两条要拿 `prev` 兜：Windows 的桌面根（explorer.exe）自己也是个普通进程，
 * 不像 launchd 那样能靠 `ppid <= 1` 认出来，撞见时当前这一跳已经不是客户端了。
 *
 * 走不到任何一条（ps / PowerShell 不可用、链断在第一跳）就返回 null——不显示形态，也不猜。
 */
export function walkSurface(startPid, snap, { maxHops = 6, platform = process.platform } = {}) {
  const win = platform === "win32";
  const none = { surface: null, brand: null, appDir: null, why: "无证据" };
  let pid = Number(startPid);
  let prev = null;
  // 客户端自己（链的起点）的命令行。只在判断「撞见的 .app 是不是客户端自己的包」时用，
  // 所以只取一次；见下面 bundleMatch 那一段。
  const startCommand = snap.get(pid)?.command;
  for (let hop = 0; hop < maxHops; hop++) {
    if (!Number.isInteger(pid) || pid <= 1) break;
    const p = snap.get(pid);
    // 链断在半路：父进程已经退出。macOS 上这是异常（照旧不猜），Windows 上很常见
    // ——那边 pid 一死就从进程表里消失，而中间那层启动器本来就是用完就走的
    if (!p) return win && prev ? guiSurface(prev, `父进程已退出@${pid}`) : none;
    // 撞见终端时顺带认一下 bin shim：`node …/.bin/dsh web` 这种 CLI，argv0（node）
    // 答不出品牌，但 shim 名答得出——没有 shim 时照旧 brand: null，不猜
    if (hasTty(p.tty)) return { surface: "cli", brand: binShimName(p.command), appDir: null, why: `${p.tty}@${pid}` };
    if (win && isWinTerminal(p.name)) return { surface: "cli", brand: binShimName(p.command), appDir: null, why: `${p.name}@${pid}` };
    // 桌面根不是客户端，客户端是它下面那一跳
    if (win && isWinRoot(p.name)) return prev ? guiSurface(prev, `${p.name} 直属@${pid}`) : none;
    const b = bundleMatch(p.command);
    if (b) {
      // 只有「客户端自己就活在这个包里」时，这个 .app 才配当它的品牌。原先只要链上
      // 撞见 .app 就认，于是**从 GUI 里起的 CLI 会被冠上那个 GUI 的品牌**。
      // 2026-09-17 真机实测（在 WorkBuddy AI 的终端里跑 opencode）：
      //
      //   node server.mjs ← opencode(tty=??) ← zsh -c(tty=??) ← WorkBuddy AI.app/…/Electron
      //
      // 走到第 3 跳撞见 WorkBuddy AI 的包，就报成 brand="WorkBuddy AI" surface="app"，
      // 版本号还去读了它的 Info.plist（5.5.2）——卡片上把 opencode 的会话显示成
      // 「WorkBuddy AI · 桌面端」。**显示错了比不显示更坏**：就地停手返回无证据，让上层
      // 回落到客户端自报的名字，而不是继续往上走（再往上只有那个 app 的其它进程，
      // 认谁都一样错）。已知的七条真机链全部满足这条——Qoder/Trae 的可执行文件就在包里
      // （Trae 是嵌套 helper 包、包名取最外层），Claude 桌面端/WorkBuddy 就是包的主进程。
      if (!livesInBundle(startCommand, b.appDir)) return none;
      return { surface: "app", brand: b.name, appDir: b.appDir, why: `${b.name}.app@${pid}` };
    }
    if (!Number.isInteger(p.ppid) || p.ppid <= 1) {
      return { surface: "app", brand: plainName(p.command) || binShimName(p.command), appDir: null, why: `launchd 直属、无终端@${pid}` };
    }
    prev = { ...p, pid };
    pid = p.ppid;
  }
  return none;
}

/** 认定为桌面端的那一跳：品牌取 argv0 的裸名字，版本要读的那个文件就是它自己 */
function guiSurface(p, why) {
  return {
    surface: "app",
    brand: plainName(p.command) || binShimName(p.command),
    appDir: exePathOf(p.command),
    why: `${why}，取 ${p.pid}`,
  };
}

/**
 * 进程链上谁写着 `--user-data-dir=<路径>`，就用它。
 *
 * 这是**运行中的那个实例亲口说的数据目录**——比任何按包名/品牌名推路径的办法都硬：
 * 它天然覆盖了自定义 data dir、portable 安装、同一个 app 开多份 profile 这些情形，
 * 而推路径的办法在这些情形下要么算错要么算不出。VS Code 系（Trae / Qoder / Cursor …）
 * 都是 Electron，这个开关就写在渲染/插件宿主进程的命令行里（实测 Trae CN 在**直接
 * 父进程**那一跳上）。
 *
 * 解析要点：**路径里可以有空格**（`…/Application Support/Trae CN`），而 ps 给的是
 * 拍平的一行，没法靠切空格断句。所以按 Chromium 的 argv 惯例切到下一个 ` --`，
 * 再拿存在性去兜底校验：切短了就退回整段。校验不过一律返回 null，不许半路猜。
 */
export function userDataDirFrom(startPid, snap, { fs = fsMod, maxHops = 6 } = {}) {
  let pid = Number(startPid);
  for (let hop = 0; hop < maxHops; hop++) {
    if (!Number.isInteger(pid) || pid <= 1) break;
    const p = snap.get(pid);
    if (!p) break;
    const i = String(p.command || "").indexOf("--user-data-dir=");
    if (i >= 0) {
      const rest = p.command.slice(i + "--user-data-dir=".length);
      const cut = rest.search(/ --[A-Za-z]/);
      for (const cand of [cut >= 0 ? rest.slice(0, cut) : rest, rest]) {
        const v = cand.trim();
        if (!path.isAbsolute(v)) continue; // Windows 的绝对路径是 C:\…，不能只认 "/"
        try {
          if (fs.statSync(v).isDirectory()) return v;
        } catch {}
      }
      return null; // 写着这个开关但值对不上任何真实目录：不猜
    }
    pid = p.ppid;
  }
  return null;
}

/*
 * 真正的客户端进程：跳过那些「只为拉起我们而存在」的一次性启动器。
 *
 * 走链这件事**只有一份实现**（session-id.mjs 的 clientPid）——sid 那边和身份这边必须
 * 认到同一个进程，否则会话归属和卡片上的身份会对不上。这里只负责换个取数口：ps 快照
 * 已经在手上了（同一张，一跳都不额外花进程），快照里没有的进程按「读不到」处理。
 */
/**
 * 真正的客户端进程：跳过那些「只为拉起我们而存在」的一次性启动器。
 *
 * 走链这件事**只有一份实现**（session-id.mjs 的 clientPid）——sid 那边和身份这边必须
 * 认到同一个进程，否则会话归属和卡片上的身份会对不上；以前是两份逐字相同的循环，
 * 改一处漏一处的形状。这里只负责换个取数口：ps 快照已经在手上了（同一张，一跳都不额外
 * 花进程），快照里没有的进程按「读不到」处理，和 processInfo 的回落一致。
 */
export function resolveClientPid(ppid, snap, self, { maxHops = 3 } = {}) {
  return clientPid({
    ppid: Number(ppid),
    self,
    maxHops,
    info: (pid) => snap.get(pid) || { ppid: null, command: "" },
  }).pid;
}

/*
 * 这一段对话开在哪。cwd 往上找 `.git`（worktree 里它是个文件，一样算），找到就报
 * 仓库/工作树的目录名；没有 git 就报 cwd 的目录名。
 *
 * 四种情况报 null：cwd 是 `/`（桌面端 chat 模式就是这样拉起 server 的，它本来就没有
 * 工作区）；cwd 就是家目录（那不是「哪个项目」，报出来是噪音）；cwd 在临时目录里；
 * cwd 路径上有隐藏目录段、且一路上没找到 git。后两条是同一类：客户端把我们 spawn 在
 * 它自己的内部目录里，那是它的管道工程，不是用户开着的项目。
 *
 * 隐藏目录那条只否得掉目录名兜底，否不掉已经找到的 git 检出——`.claude/worktrees/<名>`
 * 底下的 worktree、`~/.config/nvim` 这类点目录里的真项目都要认出来。
 */
/**
 * 这一段对话开在哪。cwd 往上找 `.git`（worktree 里它是个文件，一样算），找到就报
 * 仓库/工作树的目录名；没有 git 就报 cwd 的目录名。
 *
 * 四种情况报 null：cwd 是 `/`（桌面端 chat 模式就是这样拉起 server 的，它本来就
 * 没有工作区）；cwd 就是家目录（那不是「哪个项目」，报出来是噪音）；cwd 在临时
 * 目录里；cwd 路径上有隐藏目录段、且一路上没找到 git。后两条是同一类：客户端把
 * 我们 spawn 在它自己的内部目录里（实测 WorkBuddy 给的是
 * `~/.workbuddy/logs/mcp-runtime/custom-mcp_…`），那是它的管道工程，不是用户开着
 * 的项目——显示出来是一句没人看得懂的机器串。
 *
 * 隐藏目录那条只否得掉目录名兜底，否不掉已经找到的 git 检出。管道工程不是 git
 * 检出，而 `.claude/worktrees/<名>` 底下的 worktree、`~/.config/nvim` 这类点目录里
 * 的真项目都是。这条以前挂在最前面，把它们连同管道工程一并判成 null——用户在
 * worktree 里跑，弹窗上的工作区就整个空掉，而那恰恰是最需要认出仓库的时候。
 */
export function readWorkspace(cwd, { fs = fsMod, home = osMod.homedir(), tmp } = {}) {
  const start = typeof cwd === "string" && cwd ? path.resolve(cwd) : null;
  // Windows 上「/」resolve 成盘根 C:\，一样不算工作区
  if (!start || start === "/" || start === path.parse(start).root) return null;
  // tmp 显式传入时是对整张排除表的覆盖——测试的 fixture 就建在系统临时目录里
  // （Linux 的 os.tmpdir() 正是 /tmp），注入点若盖不掉写死的那两条，测试在
  // Linux 上必挂而 macOS 全绿（那里的 tmpdir 在 /var/folders 下），等于假的注入点
  // Windows 的路径不分大小写：`c:\users\…` 和 `C:\Users\…` 是同一个地方，按字面判等
  // 会让下面的临时目录排除和家目录刹车双双失效（%TEMP% 就在 %USERPROFILE% 底下，
  // 刹车一失效临时目录里的一切都会被冠上家目录仓库的名字）
  const fold = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
  const sameAs = (a, b) => fold(a) === fold(b);
  const under = (p, base) => fold(p).startsWith(fold(base) + path.sep);
  const tmps = tmp !== undefined ? [tmp] : [osMod.tmpdir(), "/tmp", "/private/tmp"];
  for (const t of tmps) {
    const r = t && path.resolve(t);
    if (r && (sameAs(start, r) || under(start, r))) return null;
  }
  const hiddenSeg = start.split(path.sep).some((seg) => seg.length > 1 && seg.startsWith("."));
  const homeAbs = home ? path.resolve(home) : null;
  let dir = start;
  for (let i = 0; i < 64; i++) {
    // 走到家目录就停：家目录本身（或更上层）的 .git 是 dotfiles 仓库 / 手滑 git init
    // 的产物，不是「用户开着的项目」。Windows 上这条不是洁癖是刚需——%TEMP% 就在
    // %USERPROFILE% 底下，家目录一旦是个仓库，临时目录里的一切都会被冠上它的名字。
    if (homeAbs && sameAs(dir, homeAbs)) break;
    try {
      // existsSync 对目录和文件都成立：worktree 和子模块检出里的 .git 是个写着
      // `gitdir: …` 的**文件**，普通仓库里是目录，两种走的是同一条路，不用特判
      if (fs.existsSync(path.join(dir, ".git"))) return { name: clip(path.basename(dir), 40), kind: "git" };
    } catch {}
    const up = path.dirname(dir);
    if (!up || up === dir) break;
    dir = up;
  }
  if (hiddenSeg) return null;
  if (homeAbs && sameAs(start, homeAbs)) return null;
  return { name: clip(path.basename(start), 40), kind: "dir" };
}

/**
 * Claude Code 把每个活着的会话写成 `~/.claude/sessions/<pid>.json`，pid 就是客户端
 * 进程本身——也就是我们沿父进程链认出来的那个。实样（2026-08-13）：
 *
 *   {"pid":86247,"sessionId":"7e754b60-…","cwd":"/Users/…/agent-in-chrome",
 *    "version":"2.1.227","kind":"interactive","entrypoint":"claude-desktop",
 *    "name":"agent-in-chrome-07","nameSource":"derived"}
 *
 * 拿两样：`entrypoint`（CLI 还是别的入口，比进程链的推断硬）和 `name`（会话名——
 * 但 `nameSource:"derived"` 那种是拿目录名加随机后缀凑的，跟工作区那一段重复，
 * 不显示）。
 *
 * 文件按 pid 命名，而 pid 会被系统回收复用，所以读出来先核对 pid 对不对得上。
 */
export function readClientSessionFile(pid, { fs = fsMod, home = osMod.homedir() } = {}) {
  if (!Number.isInteger(pid) || pid <= 1 || !home) return null;
  try {
    const d = JSON.parse(fs.readFileSync(path.join(home, ".claude", "sessions", `${pid}.json`), "utf8"));
    if (!d || typeof d !== "object" || Number(d.pid) !== pid) return null;
    return d;
  } catch {
    return null;
  }
}

/**
 * 桌面端里跑的 Claude Code：会话标题（用户在侧栏看到的那个自动生成的名字）由宿主
 * 管着，落在 `~/Library/Application Support/Claude/claude-code-sessions/<a>/<b>/<会话id>.json`，
 * 而**会话 id 就在我们自己的环境变量里**（`CLAUDE_CODE_HOST_SESSION_ID=local_…`，
 * 实测桌面端会把它传给 MCP 子进程）。中间那两级是账号/组织维度的目录，逐级列一下就找到了。
 *
 * 标题是对话开始后才生成的，而 server 往往在那之前就起来了，所以这个函数要能被反复调用
 * （调用方带 TTL 缓存），不能只在启动时读一次。
 */
export function readHostSessionTitle(hostSessionId, { fs = fsMod, home = osMod.homedir(), env = process.env } = {}) {
  const id = clip(hostSessionId, 100);
  if (!id || !/^[\w.-]+$/.test(id) || !home) return null;
  // 同一份数据，两个平台各在各自的 app 数据目录下：macOS 是 ~/Library/Application Support，
  // Windows 是 %APPDATA%（实测 2026-09-02：
  // C:\Users\<user>\AppData\Roaming\Claude\claude-code-sessions\<a>\<b>\local_….json，
  // 文件里同样有 title）。两条都试：判平台不如判「哪条底下真有这个文件」，
  // 而这个函数本来就是逐级找、找不到返回 null 的形状，多一条候选不多花什么
  // %APPDATA% 只在它确实落在 home 底下时才用：这个函数认的是「**这个** home 的
  // app 数据目录」，而 APPDATA 是一条与 home 无关的绝对路径。调用方把 home 换掉时
  // （测试夹具就是这么隔离的），跟着 APPDATA 走会读到真机上另一个用户的会话标题
  const roaming = path.join(home, "AppData", "Roaming");
  const appdata = env?.APPDATA && (env.APPDATA === roaming || env.APPDATA.startsWith(home + path.sep)) ? env.APPDATA : roaming;
  const roots = [
    path.join(home, "Library", "Application Support", "Claude", "claude-code-sessions"),
    path.join(appdata, "Claude", "claude-code-sessions"),
  ];
  const dirs = (p) => {
    try {
      return fs.readdirSync(p, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
    } catch {
      return [];
    }
  };
  for (const root of roots) {
    for (const a of dirs(root)) {
      for (const b of dirs(path.join(root, a))) {
        try {
          const d = JSON.parse(fs.readFileSync(path.join(root, a, b, `${id}.json`), "utf8"));
          const t = clip(d?.title, 60);
          if (t) return t;
        } catch {}
      }
    }
  }
  return null;
}

/*
 * 这一次调用是主会话发的，还是它派出去的某个 subagent 发的——以及那个子任务叫什么。
 *
 * 归属证据在客户端自己写的记录里，一条都不用猜：`~/.claude/sessions/<客户端 pid>.json`
 * 给出会话 id，`~/.claude/projects/<cwd 转写>/<会话 id>/subagents/agent-<id>.meta.json`
 * 给出这个子任务的 `description`（派它出去时写的那句任务名），`agent-<id>.jsonl` 里
 * 是它自己发起的每一次工具调用。
 *
 * 「这一帧是谁发的」靠 toolUseId **精确匹配**，不靠时间窗口猜；抢在落盘前（毫秒级竞态）
 * 就返回 null，下一帧补上。**绝不退而猜「最近活跃的那个子任务」**：并行子任务下猜错，
 * 就是把 A 开的页记到 B 名下，那比不显示坏得多。
 */
/**
 * 这一次调用是主会话发的，还是它派出去的某个 subagent 发的——以及那个子任务叫什么。
 *
 * 为什么需要它：Claude Code（实测 2.1.258，桌面端与 CLI 同）在 tools/call 的
 * `params._meta` 里**只带** `{"claudecode/toolUseId":"toolu_…","progressToken":n}`，
 * 既没有 session_id 也没有 runtime_scope。于是 sidFor 回落成「一个 MCP 进程一个 sid」，
 * 主会话和它派出去的每个 subagent 在扩展那头合成同一张卡片——用户看得见「有页被
 * 开着」，看不出「是主会话开的还是哪个子任务开的」。而并行 subagent 各开各的页正是
 * 最需要分辨的时候。
 *
 * 归属证据在客户端自己写的记录里，一条都不用猜（实样 2026-09-04）：
 *
 *   ~/.claude/sessions/<客户端 pid>.json
 *       {"sessionId":"987a526a-…","cwd":"/Users/…/agent-in-chrome", …}
 *   ~/.claude/projects/<cwd 转写>/<会话 id>/subagents/
 *       agent-<agentId>.meta.json
 *       　　{"agentType":"general-purpose","description":"插件卡片会话名取证",
 *       　　 "toolUseId":"toolu_…","spawnDepth":1}
 *       agent-<agentId>.jsonl   ← 这个子任务自己的对话记录，它发起的每一次工具调用都在里面
 *
 * `description` 就是派它出去时写的那句三五个词的任务名，正是要显示的东西。
 * 目录名（`<cwd 转写>`）是把 cwd 里的非字母数字全换成 `-`，但不写死这条规则：先按它
 * 拼一次，拼不中就在 projects 下找哪个目录底下真有这个会话 id——规则哪天变了也不会瞎。
 *
 * 「这一帧是谁发的」靠 toolUseId 精确匹配，不靠时间窗口猜：子任务的 tool_use 行在
 * **工具真正执行之前**就落盘了（实测同一次调用：写盘 01:22:06.217，我们收到
 * 01:22:06.220，早 3ms）。偶尔抢在落盘前（毫秒级竞态）就返回 null——少显示一次，
 * 下一帧补上（扩展侧 openedBy 是「空了才填」，见 sw.js 的 holdTab）。**绝不退而猜
 * 「最近活跃的那个子任务」**：并行子任务下猜错，就是把 A 开的页记到 B 名下，
 * 那比不显示坏得多。
 */
const SUBAGENT_MEMO_MAX = 200;
const SUBAGENT_FRESH_MS = 15 * 60_000;
const SUBAGENT_DIR_MISS_MS = 30_000;
const SUBAGENT_MISS_MS = 500;
const subagentMemo = new Map(); // toolUseId -> {label,type}（只记命中：查不到是竞态，不是结论）
const subagentMissMemo = new Map();
const subagentDirMemo = new Map(); // 会话 id -> {dir, at}
let lastSubagentFile = null; // 上一次命中的那个子任务记录，下一次先查它

/** 只给测试用：清掉 subagent 归属的记忆化 */
export function resetSubagentMemo() {
  subagentMemo.clear();
  subagentMissMemo.clear();
  subagentDirMemo.clear();
  lastSubagentFile = null;
}

/** 这个客户端进程当前那段对话的 subagents 目录（没有子任务时它压根不存在） */
function subagentDir(local, { fs = fsMod, home = osMod.homedir() } = {}) {
  const file = readClientSessionFile(local?.clientPid, { fs, home });
  const id = clip(file?.sessionId, 100);
  // 会话 id 会被拼进路径：只放行 uuid 那类字符，`..` 之流一个都进不来
  if (!id || !/^[A-Za-z0-9_-]+$/.test(id) || !home) return null;
  const memo = subagentDirMemo.get(id);
  // 命中记住不再查；没命中只记 30 秒——目录是**第一个子任务被派出去时**才建的，
  // 永久记住「没有」等于此后再也认不出子任务
  if (memo && (memo.dir || Date.now() - memo.at < SUBAGENT_DIR_MISS_MS)) return memo.dir;
  const root = path.join(home, ".claude", "projects");
  const cands = [];
  if (typeof file.cwd === "string" && file.cwd) cands.push(file.cwd.replace(/[^A-Za-z0-9]/g, "-"));
  try {
    for (const e of fs.readdirSync(root, { withFileTypes: true })) {
      if (e.isDirectory() && !cands.includes(e.name)) cands.push(e.name);
    }
  } catch {}
  let dir = null;
  for (const c of cands) {
    const d = path.join(root, c, id, "subagents");
    try {
      if (fs.existsSync(d)) {
        dir = d;
        break;
      }
    } catch {}
  }
  if (subagentDirMemo.size >= SUBAGENT_MEMO_MAX) subagentDirMemo.clear();
  subagentDirMemo.set(id, { dir, at: Date.now() });
  return dir;
}

/** 文件末尾这一段里有没有这个 id。子任务记录会越写越长，只读尾部那 512KB */
function tailIncludes(file, needle, fs) {
  const MAX = 512 * 1024;
  try {
    let size = 0;
    try {
      size = fs.statSync(file).size;
    } catch {}
    if (size > MAX && fs.openSync && fs.readSync) {
      const fd = fs.openSync(file, "r");
      try {
        const buf = Buffer.alloc(MAX);
        const n = fs.readSync(fd, buf, 0, MAX, size - MAX);
        return buf.toString("utf8", 0, n).includes(needle);
      } finally {
        try {
          fs.closeSync(fd);
        } catch {}
      }
    }
    return fs.readFileSync(file, "utf8").includes(needle);
  } catch {
    return false;
  }
}

export function readClaudeSubagent(meta, local, { fs = fsMod, home = osMod.homedir(), now = Date.now() } = {}) {
  const id = meta && typeof meta === "object" ? String(meta["claudecode/toolUseId"] || "") : "";
  if (!/^toolu_[A-Za-z0-9_-]{1,64}$/.test(id) || !local) return null;
  const hit = subagentMemo.get(id);
  if (hit) return hit;
  const missAt = subagentMissMemo.get(id);
  if (missAt !== undefined && now - missAt < SUBAGENT_MISS_MS) return null;
  const noteMiss = () => {
    if (subagentMissMemo.size >= SUBAGENT_MEMO_MAX) subagentMissMemo.clear();
    subagentMissMemo.set(id, now);
    return null;
  };
  const dir = subagentDir(local, { fs, home });
  if (!dir) return noteMiss();
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((f) => /^agent-.+\.jsonl$/.test(f));
  } catch {
    return noteMiss();
  }
  const fresh = [];
  for (const f of names) {
    const p = path.join(dir, f);
    let mt = 0;
    try {
      mt = fs.statSync(p).mtimeMs;
    } catch {
      continue;
    }
    // 早就跑完的子任务不可能是这一帧的发起者，别为它读一遍盘
    if (now - mt > SUBAGENT_FRESH_MS) continue;
    fresh.push({ p, mt });
  }
  fresh.sort((a, b) => b.mt - a.mt);
  const i = lastSubagentFile ? fresh.findIndex((x) => x.p === lastSubagentFile) : -1;
  if (i > 0) fresh.unshift(...fresh.splice(i, 1));
  for (const { p } of fresh.slice(0, 8)) {
    if (!tailIncludes(p, id, fs)) continue;
    lastSubagentFile = p;
    let info = null;
    try {
      const d = JSON.parse(fs.readFileSync(p.replace(/\.jsonl$/, ".meta.json"), "utf8"));
      const label = clip(d?.description, 60);
      const type = clip(d?.agentType, 40);
      if (label || type) info = { label: label || null, type: type || null };
    } catch {}
    if (!info) return noteMiss();
    subagentMissMemo.delete(id);
    if (subagentMemo.size >= SUBAGENT_MEMO_MAX) subagentMemo.clear();
    subagentMemo.set(id, info);
    return info;
  }
  return noteMiss();
}

/**
 * WorkBuddy（CodeBuddy 系）的会话标题。归属证据三条，**按硬度排**（2026-09-15 真机重核）：
 *
 *   1. **协议级**：每帧 `params._meta` 里的 `workbuddy.ai/conversationId`（兜底 `baggage`
 *      里的 `codebuddy.session_id=<uuid>`，同一份值的第二处写法）。2026-08 记下的
 *      「只发 progressToken」已经不是现状——它现在把会话身份一起发过来了，于是这一家
 *      和 ZCode / Trae / Antigravity / Codex 站在同一档：同时开着几个对话也分得清是谁。
 *   2. **进程级**：`enginePid` 指向的进程就是**这段对话的引擎进程**（WorkBuddy 一段对话
 *      一个引擎进程），它自己写的 `<dir>/sessions/<pid>.json` 里就写着 sessionId。
 *      形状和 Claude Code 那条 `~/.claude/sessions/<pid>.json` 一样，不依赖协议里报了什么。
 *   3. **计数兜底**：前两条都拿不到时（老版本客户端、ps 不可用），退回「活着的对话恰好
 *      一个」。这一条**同时开着两个对话就整段放弃**——真机上四个对话全部活着，卡片上的
 *      会话名就是这么整段消失的。它现在只是兜底，不再是判据。
 *
 * 标题本身在 `<dir>/workbuddy.db`（SQLite）的 sessions 表里，custom_title 是用户手改的
 * 名字，优先于自动生成的 title。读库用系统自带的 /usr/bin/sqlite3（-readonly，别的进程
 * 正写着也读得动）。
 */
/**
 * WorkBuddy 的配置目录，按它家自己的规则解析：
 *
 *   `$WORKBUDDY_CONFIG_DIR` → 没传就 `~/.workbuddy`
 *
 * 为什么要有回落：macOS 上客户端 spawn 我们时把这个环境变量带在身上，Windows 上
 * 不带（2026-09-26 实机实测：MCP server 进程的 env 里没有它），于是 0.55.x 在
 * Windows 上第一行就 return null——会话名整片消失。回落到 `~/.workbuddy` 不是猜：
 * 它家在两个平台上都把配置放用户 profile（macOS 真机的 cwd 也是
 * `~/.workbuddy/logs/mcp-runtime/…`），**跟客户端装在哪无关**——装了几个副本、
 * 改没改安装路径都不影响，这正是「按数据归属解析，不按安装位置写死」的形状。
 */
export function workbuddyConfigDir({ env = process.env, home = osMod.homedir() } = {}) {
  const d = typeof env.WORKBUDDY_CONFIG_DIR === "string" ? env.WORKBUDDY_CONFIG_DIR.trim() : "";
  return d || path.join(home, ".workbuddy");
}

export function readWorkbuddySessionTitle({
  env = process.env,
  home = osMod.homedir(),
  fs = fsMod,
  exec = execFileSync,
  alive = pidAlive,
  meta = null,
  enginePid = null,
} = {}) {
  const dir = workbuddyConfigDir({ env, home });
  if (!path.isAbsolute(dir)) return null; // Windows 的绝对路径是 C:\…，不能只认 "/"
  const id =
    workbuddyConversationId(meta) ||
    workbuddyEngineSession(dir, enginePid, { fs }) ||
    workbuddyOnlyLiveSession(dir, { fs, alive });
  if (!id) return null;
  /* id 会以绑定参数进查询（CLI 退路里才落成字面量，本层有转义兜底）。形状锚
   * CONV_UUID_RE 照旧不许放宽：它是这条链的第一道闸，不是最后一道。 */
  try {
    const rows = sqliteColumn(
      path.join(dir, "workbuddy.db"),
      "select coalesce(custom_title, title) from sessions where id=? and deleted_at is null",
      [id],
      exec
    );
    return clip(String(rows[0] ?? "").trim(), 60);
  } catch {
    return null;
  }
}

/**
 * _meta 里的 WorkBuddy 会话 id（协议级归属）。
 *
 * 它自己的命名空间键优先；`baggage` 里 `codebuddy.session_id=` 是同一份值的第二种写法
 * （真机两份同时在场、逐字一致），留着它是因为命名空间键是后加的，早几版客户端未必有。
 *
 * 形状锚不许放宽——这个值会被拼进 SQL。
 */
export function workbuddyConversationId(meta) {
  if (!meta || typeof meta !== "object") return null;
  const direct = String(meta["workbuddy.ai/conversationId"] ?? "").trim();
  const m = /(?:^|[,\s])codebuddy\.session_id=([^\s,;]+)/.exec(String(meta.baggage ?? ""));
  const id = direct || (m ? m[1].trim() : "");
  return CONV_UUID_RE.test(id) ? id : null;
}

/**
 * 这段对话的引擎进程自己写的那份记录里的 sessionId。
 *
 * 文件按 pid 命名，而 pid 会被系统回收复用，所以读出来先核对 pid 对不对得上（同
 * readClientSessionFile 那条理由）。`kind` 不是 interactive 的不认：预热池写的是同一个
 * 形状的文件，那不是谁在开的对话。
 */
function workbuddyEngineSession(dir, enginePid, { fs = fsMod } = {}) {
  if (!Number.isInteger(enginePid) || enginePid <= 1) return null;
  try {
    const d = JSON.parse(fs.readFileSync(path.join(dir, "sessions", `${enginePid}.json`), "utf8"));
    if (!d || typeof d !== "object" || Number(d.pid) !== enginePid) return null;
    if (d.kind !== "interactive") return null;
    const sid = String(d.sessionId || "");
    return CONV_UUID_RE.test(sid) ? sid : null;
  } catch {
    return null;
  }
}

/**
 * 兜底那一档：活着的对话恰好一个时，它就是驱动我们的那个。
 *
 * 只认 `kind:"interactive"` 且 sessionId 是 uuid 的（prewarm 池的假会话 sessionId 不是
 * uuid，天然被滤掉），而且进程要还活着——那份文件是进程自己写的，进程没了这行就过期了，
 * 而 pid 会被复用，光看文件在不在会把早关掉的对话当成活着的。
 */
function workbuddyOnlyLiveSession(dir, { fs = fsMod, alive = pidAlive } = {}) {
  const live = [];
  try {
    for (const f of fs.readdirSync(path.join(dir, "sessions")).slice(0, 100)) {
      if (!f.endsWith(".json")) continue;
      try {
        const d = JSON.parse(fs.readFileSync(path.join(dir, "sessions", f), "utf8"));
        if (d?.kind !== "interactive") continue;
        const sid = String(d.sessionId || "");
        if (!CONV_UUID_RE.test(sid)) continue;
        if (!Number.isInteger(d.pid) || d.pid <= 1 || !alive(d.pid)) continue;
        live.push(sid);
      } catch {}
    }
  } catch {
    return null;
  }
  return live.length === 1 ? live[0] : null;
}

/** pid 还活着吗（同一用户下 kill 0 探活）。单拎出来是为了测试可注入 */
export function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * clientInfo 里这个名字含不含身份信息（见文件头：桌面端本地 agent 模式报的是机器串）。
 * 带冒号的名字是命名空间化的机器标识（实测 WorkBuddy 的连接器代理报
 * `connector:custom-mcp:agent-in-chrome`——后半截还是我们自己在它配置里的名字），
 * 没有一家把品牌写成这样。
 */
export function informativeName(name) {
  const s = clip(name, 40);
  if (!s) return null;
  if (/^local-agent-mode-/i.test(s)) return null;
  if (s.includes(":")) return null;
  return s;
}

/*
 * 本机取证的那几段（品牌兜底、形态、工作区、会话记录位置）。跟 clientInfo 无关的
 * 部分在一个进程里是不变的，所以调用方算一次就够；会话标题另算（见上）。
 */
export function probeLocal({
  env = process.env,
  cwd = process.cwd(),
  ppid = process.ppid,
  self = process.argv[1],
  snap = null,
  fs = fsMod,
  home = osMod.homedir(),
  tmp,
  exec = execFileSync,
  platform = process.platform,
} = {}) {
  const s = snap || procSource(exec, { platform });
  const clientPid = resolveClientPid(ppid, s, self);
  const walked = walkSurface(clientPid, s, { platform });
  const clientCommand = s.get(clientPid)?.command || null;
  const file = readClientSessionFile(clientPid, { fs, home });

  // 客户端自报的入口比进程链的推断硬，但只认 "cli" 这一个值：其余的值是各家自己的
  // 枚举（claude-desktop / vscode / …），照着分类就又成了映射表，交给进程链去认
  const entrypoint = clip(file?.entrypoint || env.CLAUDE_CODE_ENTRYPOINT, 30);
  const surface = entrypoint === "cli" ? "cli" : walked.surface;

  // 工作区优先用客户端自己记的 cwd：它记的是「这段对话开在哪个项目」，而我们的 cwd
  // 只是它 spawn 我们时顺手给的（桌面端给的是 `/`）
  // tmp 不传就别造一个传下去：readWorkspace 把显式 tmp 当作对排除表的完全覆盖，
  // 这里替它填上 os.tmpdir() 会把默认表里另两条（/tmp、/private/tmp）弄丢
  const ws = readWorkspace(file?.cwd || cwd, tmp !== undefined ? { fs, home, tmp } : { fs, home });

  return {
    brandFallback: walked.brand,
    // 品牌认的是 .app 包时才有：版本号要从这个包的 Info.plist 里读（读的时机在
    // composeAgent，那条路不在握手上，见 readBundleVersion 的记忆化）
    brandAppDir: walked.appDir || null,
    surface,
    workspace: ws?.name || null,
    workspaceKind: ws?.kind || null,
    // 客户端自己在命令行里写的数据目录（Electron 系都有）。从**我们的直接父进程**
    // 起往上扫，不是从 clientPid 起：那个开关常常就挂在被 resolveClientPid 跳过的
    // 插件宿主那一跳上（实测 Trae CN 就是）
    userDataDir: userDataDirFrom(ppid, s, { fs }),
    // 会话标题的两条来源，都可能过一会儿才出现，所以只在这里定位、不在这里定值
    hostSessionId: clip(env.CLAUDE_CODE_HOST_SESSION_ID, 100),
    clientPid,
    // 客户端进程自己的命令行原文：dsh 这类靠 argv 认身份的读取器要用（见 isDshClient）
    clientCommand,
    sessionName: file && file.nameSource !== "derived" ? clip(file.name, 60) : null,
    why: walked.why,
  };
}

/**
 * 会话标题的**记忆化**：查到过就不再查第二次。
 *
 * 两家客户端的标题都是「首轮生成一次、之后不再变」（Trae 那行只在首轮打进日志，
 * ZCode 的 title_source=generated 也只写一次），而 refreshAgentInfo 是每帧都可能
 * 走到的路径——ZCode 那头要起一次 sqlite3 子进程，Trae 那头要 grep 几十 MB 的日志。
 * 没查到时也要记，靠 nextTryAt 退避，否则「这个会话还没生成标题」会变成每帧一次
 * 全量扫盘。key 用 `<家>:<会话id>`，不同客户端的 id 空间不会串。
 *
 * **连续查不到要指数退避**：Trae 那条路扫不中时要读完整个 logs 目录（本机 341 MB，
 * 实测 5.4 秒）。固定 20 秒重试 = 长期占着四分之一个核，而「查不到」恰恰是会长期
 * 成立的状态（离线时 Trae 根本不生成标题）。所以每失败一次翻倍，封顶 5 分钟；
 * 一旦查到就不再查（标题只生成一次）。
 */
const titleMemo = new Map();
const TITLE_MISS_BACKOFF_MS = 20_000;
const TITLE_MISS_BACKOFF_MAX_MS = 300_000;
const TITLE_MEMO_MAX = 200;
/** 第 n 次没查到之后，下一次最早什么时候再查 */
function missBackoff(misses, base = TITLE_MISS_BACKOFF_MS) {
  return Math.min(base * 2 ** Math.max(0, misses - 1), TITLE_MISS_BACKOFF_MAX_MS);
}
/*
 * 记忆化。查到的值原样存着（默认是标题字符串，opencode 那条存的是
 * `{title, directory}` 一个小对象——这里只管「命中就不再查」，不管值是什么形状）。
 *
 * `missRetryMs` 只有 opencode 那条路在改：它的「没查到」有两种成因，一种会自己好
 * （对账窗口里那行 part 还没落盘，一两秒后就有了），一种不会（这个客户端根本不是
 * opencode）。默认那套 20s→5min 的指数退避是为后者设计的，用在它身上会把第一种
 * 挡死——而 refreshAgentInfo 的 TTL 只有 5s，退避比 TTL 长等于永远等不到重试。
 */
function memoTitle(key, lookup, now = Date.now(), missRetryMs = null) {
  const hit = titleMemo.get(key);
  if (hit && (hit.title || now < hit.nextTryAt)) return hit.title;
  let title = null;
  try {
    title = lookup();
  } catch {
    title = null;
  }
  // 上限只是防失控：一个进程里出现 200 个不同会话 id 已经不正常了
  if (titleMemo.size >= TITLE_MEMO_MAX) titleMemo.clear();
  const misses = title ? 0 : (hit?.misses || 0) + 1;
  titleMemo.set(key, { title, misses, nextTryAt: now + missBackoff(misses, missRetryMs ?? TITLE_MISS_BACKOFF_MS) });
  return title;
}

/** 只给测试用：清掉记忆化，让同一进程里能连着验多种情形 */
export function resetTitleMemo() {
  titleMemo.clear();
  dshCwdMemo.clear();
  agWsMemo.clear();
  dshTalkMemo.clear();
  dshHeaderMemo.clear();
}

// ---------------------------------------------------------------- SQLite 读库层
//
// 会话标题有三家（ZCode / WorkBuddy / Antigravity，opencode 算第四家）落在 SQLite 库里。
// 读库原来只有一条路：sqlite3 CLI（POSIX 系统自带 /usr/bin/sqlite3）。**Windows 机器上
// 没有这个命令**（2026-09-26 真机实测：PATH 上没有、系统也不自带）——于是这三家的
// 会话名在 Windows 上整片失效，ZCode 那边更是连平台分支都没有（写死 /usr/bin/sqlite3，
// ENOENT 直接吞掉）。这一层把「怎么读」收口到一处：
//
//   1. node:sqlite（Node 22.5+ 内置，随用户的 Node 走，零新依赖）——首选。
//      prepared statement 绑参数，CLI 时代「值拼进 SQL 字符串」那个注入口在这条路上
//      **结构上不存在**（各家的形状锚保留，两条路都过，见各调用点的 ⚠ 注释）。
//   2. sqlite3 CLI——node:sqlite 不可用（Node < 22.5）时的退路。参数由本层做
//      SQLite 字面量转义（单引号翻倍）后拼进 SQL，和 prepare 同一条参数化形状。
//
// 数据目录本身**全部跟着用户 profile 走**（~/.zcode、~/.workbuddy、$CODEX_HOME），
// 没有一样东西写死在安装位置——客户端装在哪、装了几个副本都不影响，这正是
// zcodeDataDir / codexHome / workbuddyConfigDir 各自按它家自己的规则解析的原因。
//
// 顶层 await：只等一个内置模块的 import（微任务级），之后所有读库函数保持同步——
// 调用方（每帧的身份刷新）是同步上下文，等不起 promise。
//
// import 本身会把 ExperimentalWarning 打上 stderr（首次加载 node:sqlite 时发一次）。
// server 走 stdio，stderr 是日志的家，一点噪声都会进客户端的日志面板，一条实验
// 警告都嫌多。警告是经 process.emitWarning 发出来的，只在这一次 import 的窗口里
// 换上一张只滤这一条的滤网，走完立刻还原；其余警告原样放行。加
// process.on("warning") 监听压不掉它——默认打印器照跑。
const NODE_SQLITE = await (async () => {
  const origEmitWarning = process.emitWarning;
  process.emitWarning = function (warning, ...args) {
    const msg = typeof warning === "string" ? warning : warning?.message;
    if (typeof msg === "string" && /^SQLite is an experimental feature/.test(msg)) return;
    return origEmitWarning.call(process, warning, ...args);
  };
  try {
    return (await import("node:sqlite").catch(() => null))?.DatabaseSync ?? null;
  } finally {
    process.emitWarning = origEmitWarning;
  }
})();

/* 只给测试用：换掉读库实现（传 null 恢复默认），让四家读取器不必真库也能验 */
let sqliteColumnImpl = null;
export function setSqliteColumn(fn) {
  sqliteColumnImpl = fn;
}

/**
 * 跑一条查询，返回**第一列的值数组**（标题类查询一参数一值；Antigravity 那条
 * 多行 blob 也用同一形状）。库读不了 / 表不在 / 查询抛了 → 抛出去，由调用方的
 * memoTitle 统一吞成 null 计退避——「库里还没有」和「库坏了」在这里不作区分，
 * 那是调用方的语义。
 *
 * @param db 库文件路径（调用方保证存在；node:sqlite 的 readOnly 打开对不存在的文件
 *           是抛错而不是建库，不会在别人家目录里留下垃圾）
 * @param sql 用 `?` 占位的查询（node:sqlite 原生绑定；CLI 路径由本层转义拼接）
 * @param params 绑定值（调用方已过形状锚；本层 CLI 路径再做一次字面量转义兜底）
 * @param exec CLI 退路用的 execFileSync（测试注入用）
 */
export function sqliteColumn(db, sql, params = [], exec = execFileSync) {
  if (sqliteColumnImpl) return sqliteColumnImpl(db, sql, params);
  if (NODE_SQLITE) {
    // 存在性先自查：node:sqlite 对不存在的库默认**建一个空库**，readOnly 选项是
    // 后来才加的——不能把「读不到」变成「在客户端自己的目录里种一个空库」
    if (!fsMod.existsSync(db)) throw new Error(`no such db: ${db}`);
    const d = new NODE_SQLITE(db, { readOnly: true });
    try {
      return d.prepare(sql).all(...params).map((row) => Object.values(row)[0]);
    } finally {
      try {
        d.close();
      } catch {}
    }
  }
  const bin = process.platform === "win32" ? "sqlite3" : "/usr/bin/sqlite3";
  // CLI 绑不了参数：按位置把 `?` 换成转义后的字面量。值全部来自过了形状锚的
  // 会话 id / 本模块常量，这一步是防御纵深不是唯一防线
  let i = 0;
  const literal = sql.replace(/\?/g, () => `'${String(params[i++] ?? "").replace(/'/g, "''")}'`);
  const out = exec(bin, ["-readonly", db, literal], { encoding: "utf8", timeout: 2000, maxBuffer: 16 << 20 });
  return String(out || "")
    .split("\n")
    .map((l) => l.replace(/\r$/, ""))
    .filter((l, idx, arr) => !(idx === arr.length - 1 && l === ""));
}

/**
 * ZCode 的会话标题。**归属是协议级的，不靠猜**：它在每一次 tools/call 的
 * `params._meta` 里都带 `session_id`（实测样本见 server.mjs 的 sidFor 注释）：
 *
 *   {"session_id":"sess_3f1bc58e-…","turn_id":"turn_…","runtime_scope":"main"}
 *
 * 标题在它自己数据目录下的 `cli/db/db.sqlite` 的 session 表——桌面端和 CLI 共用这一个
 * 库，`v2/tasks-index.sqlite` 只是桌面端的索引，不用碰。
 *
 * **数据目录按 ZCode 自己的规则算，不写死 `~/.zcode`**（规则抄自它 app.asar 里的
 * `getDataBaseDir`/`resolveZcodeHome`）：
 *
 *   getDataBaseDir() = process.env.ZCODE_DATA_BASE_DIR?.trim() || process.env.HOME
 *   zcodeDir()       = join(getDataBaseDir(), ".zcode")
 *
 * 写死路径等于假设用户没改过，而这个假设一旦不成立，读到的就是**另一个安装**的库。
 *
 * 两处刻意的收窄：
 *   - **只认 runtime_scope != "subagent"**。subagent 的 id 形如
 *     `sess_subagent_agent_<uuid>`，它和主会话共用这一个 MCP 进程，而卡片上
 *     只有一行会话名——拿 subagent 的名字盖掉主会话的名字是显示错，不是少显示。
 *   - **只认 title_source 为 generated / custom**。ZCode 自己把来源写进了 schema
 *     （`check(title_source in ('default','first_input','generated','custom'))`），
 *     `first_input` 是首条输入原文、`default` 是占位，两者都没有信息量，
 *     显示出来只是把用户刚打的那句话又抄一遍。
 */
export function zcodeDataDir({ env = process.env, home = osMod.homedir() } = {}) {
  const base = typeof env.ZCODE_DATA_BASE_DIR === "string" ? env.ZCODE_DATA_BASE_DIR.trim() : "";
  return path.join(base || home, ".zcode");
}

export function readZcodeSessionTitle(meta, { env = process.env, home = osMod.homedir(), fs = fsMod, exec = execFileSync } = {}) {
  const id = meta && typeof meta === "object" ? String(meta.session_id || "") : "";
  // ⚠ 安全边界，勿放宽：id 来自 MCP 调用方给的 _meta.session_id（外部输入），下面直接
  // 拼进 SQL 字符串（sqlite3 CLI 不好参数化）。这两条锚定正则只放行 sess_ + UUID 形状的
  // 十六进制+连字符（subagent 的多一段固定前缀 `subagent_agent_`），引号进不来，注入不了。
  // 放宽它们（加通配、去锚点、允许别的字符）就等于开了 SQL 注入口——test-identity.mjs
  // 有断言盯着「正则拒绝带引号的 id」。
  const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
  const isMain = new RegExp(`^sess_${UUID}$`, "i").test(id);
  const isSub = new RegExp(`^sess_subagent_agent_${UUID}$`, "i").test(id);
  if (!isMain && !isSub) return null;
  const db = path.join(zcodeDataDir({ env, home }), "cli", "db", "db.sqlite");
  if (!fs.existsSync(db)) return null;
  // subagent 顺着 parent_id 报**主会话**的标题。它自己那行的 title_source 是
  // `first_input`（整段任务提示词的开头），显示出来只是把提示词又抄一遍；而用户认得的
  // 是主会话那个名字——「这些页属于我那段对话」。子任务叫什么另走一条路（见
  // readClaudeSubagent），不占会话名这一行。
  // id 用 ? 绑定（形状锚照旧在前面卡着，双保险）：0.55.x 直接拼 SQL 且写死
  // /usr/bin/sqlite3，Windows 上 ENOENT 整段吞掉——会话名整片消失（2026-09-26 实机）。
  return memoTitle(`zcode:${db}:${id}`, () => {
    const sql = isSub
      ? "select title from session where id=(select parent_id from session where id=?) and title_source in ('generated','custom')"
      : "select title from session where id=? and title_source in ('generated','custom')";
    const rows = sqliteColumn(db, sql, [id], exec);
    return clip(String(rows[0] ?? "").trim(), 60);
  });
}

/**
 * Trae / Trae CN 的会话标题。归属同样是协议级的——它每次 tools/call 都带：
 *
 *   {"callId":"…","chatSessionId":"6a7d7ebd8dd5dc6e3bd60c6c","messageId":"…",
 *    "isCurrentSession":true,"sessionType":"side_chat"}
 *
 * **标题不从库里读。** Trae 的会话库 `ModularData/ai-agent/database.db` 是
 * SQLCipher 整库加密的（`sqlite3` 直接报 file is not a database），密钥只在
 * libai_agent.dylib 内部派生。但它的 Rust 侧把生成结果**明文打进了自己的运行日志**：
 *
 *   INFO generate_session_title_and_icon: … generate_session_title_and_icon_cloud:
 *        session_id: "6a7d7ebd8dd5dc6e3bd60c6c", title: "查询杭州天气及预警", icon: "personal"
 *
 * 所以这条路完全绕开了加密库——不解密、不碰 Keychain，只读它自己写的日志。
 *
 * ---------------------------------------------------------------------------
 * 不扫全量：会话 id 自己就说了该去哪儿找
 *
 * 日志有 522 MB（本机两个 app 合计），从头翻一遍要 3.6 秒。但根本不用翻：
 *
 *   1. **chatSessionId 是 ObjectId 形状，前 4 字节就是会话创建的 Unix 时间戳。**
 *      实测对得上：`6a7d7ebd` → 16:22:21，日志里那行标题是 16:22:58（37 秒后）；
 *      `6a7d6ea1` → 15:13:37，标题在 15:16:48。`messageId` 同理。
 *   2. **一次 app 启动一个日志文件，文件名里带启动时刻的 epoch 毫秒**
 *      （`ai-agent_0_1786605039144_stdout.log`）。所以「哪个文件」是算出来的，
 *      不是扫出来的：取 epoch ≤ 创建时刻的最后一个。
 *   3. **文件内按时间递增**，于是可以按行首的 ISO 时间戳二分到创建时刻那个字节位置，
 *      再往后扫一个有界窗口（标题是首轮生成的，实测 37 秒 ~ 3 分钟到）。
 *
 * 实测：6ms / 33ms / 1ms（命中、命中、查无此会话），对比全量扫的 3.5 ~ 5.4 秒。
 * 快到可以同步做，于是后台扫、指数退避那套复杂度全都不需要了。
 *
 * ---------------------------------------------------------------------------
 * 数据目录是**问出来的，不是猜出来的**
 *
 * 早先这里写死了 `["Trae CN","Trae"]` 两个候选，按 `Library/Application Support/<品牌名>`
 * 拼路径，认不出品牌就两家都扫。那是错的，而且错法不止一种：
 *
 *   - 两家的日志混在一起按启动时刻排序，会选中**另一家**最后那份（国际版比这段 CN
 *     会话早），然后什么都找不到——是漏，不是慢；
 *   - 用户改过 `.app` 名字、或者装在非标准位置，拼出来的路径根本不存在；
 *   - 反过来也危险：Qoder CN 的包里同样有 `product.json`，光看「有没有这个文件」
 *     就会把它的包当成 Trae 的。
 *
 * 而拉起我们的那个进程早就把答案摆在那儿了，一条都不用猜。按可信度从高到低：
 *
 *   1. **`--user-data-dir=` 就写在父进程的命令行里**（见 userDataDirFrom）。这是运行
 *      中的那个实例**亲口说的**数据目录，不经过 `/Applications`、不推路径、不查表，
 *      还天然覆盖自定义 data dir / portable 安装 / 多 profile。实测 Trae CN 的这个
 *      开关就挂在我们的**直接父进程**（插件宿主）上。
 *   2. ps 不可用（容器、权限）时才退到包里的
 *      `Contents/Resources/app/product.json`：`nameLong`（`Trae` / `Trae CN`）**就是**
 *      `Library/Application Support/` 下那个目录名（两家都已实测对上）；包路径取自
 *      父进程链，或我们**自己 env 里**的 `RG_PATH`（Trae spawn 我们时带的，指向它
 *      包内的 ripgrep）。`applicationName` 不是 trae 开头就立刻放弃——那是别家的
 *      VS Code 分支（实测 Qoder CN 的包里同样有 product.json），不是「再找找看」。
 *
 * 两条都不成立就是 null：**绝不去别人的目录里翻**，也不去维护一张品牌→路径的映射表。
 *
 * 顺带记一笔，省得下次又去翻：`~/.trae` / `~/.trae-cn`（product.json 的
 * `dataFolderName`）确实存在，但里面只有 extensions / builtin / argv.json / toolhost，
 * **没有 logs 也没有会话**。VS Code 系就是这么分的：隐藏目录放扩展，
 * `Library/Application Support/<nameLong>` 放 user data（含 logs）。
 *
 * ---------------------------------------------------------------------------
 * 其余几处刻意如此的地方：
 *   - **多带一个文件当兜底**：会话在一次运行的末尾创建、标题落到重启后那份日志里，
 *     理论上可能（虽然没实测到）。代价只是多读几 MB，不值得为它赌。
 *   - **只认 isCurrentSession**：Trae 的侧边栏会话（sessionType:"side_chat"）和
 *     主会话共用一个 MCP 进程，理由同 ZCode 的 subagent。
 *   - 用户手动改过的标题只在加密库里，日志里没有——那种情况读到的是最初生成的
 *     那个名字。宁可显示一个旧的真名字，也不显示 null 之外的猜测。
 */
const TRAE_WINDOW_MS = 15 * 60_000; // 创建之后多久内的日志里找标题（实测 37s ~ 3min）
const TRAE_MAX_SCAN = 64 << 20; // 窗口再宽也不许读超过这么多字节
const LINE_TS = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+[+-]\d{2}:\d{2})/;

/**
 * 拉起我们的那个 Trae 的数据目录。拿不到就是 null——不猜，也不去别家目录里翻。
 * `appDir` 来自父进程链；ps 不可用时退回我们自己 env 里的 RG_PATH（Trae spawn 我们
 * 时带的，指向它自己包内的 ripgrep）。
 */
export function traeDataDir({ userDataDir = null, appDir = null, env = process.env, fs = fsMod, home = osMod.homedir() } = {}) {
  // 最硬的一条：客户端自己在命令行里写的数据目录。有它就不用再推了
  if (typeof userDataDir === "string" && path.isAbsolute(userDataDir) && fs.existsSync(path.join(userDataDir, "logs"))) {
    return userDataDir;
  }
  // 退而求其次：从包里的 product.json 推。两条包证据**依次试**，不是二选一——进程链
  // 认到的 .app 未必是 Trae 的（中间可能隔着别家的启动器/宿主进程），那时不该就此放弃。
  // 绝对路径两种形状都认（POSIX 的 /… 和 Windows 的 C:\…），分隔符也两种都认
  const rg = /^((?:\/|[A-Za-z]:[\\/]).+?\.app)[\\/]/.exec(String(env.RG_PATH || ""));
  const bundles = [typeof appDir === "string" && appDir.endsWith(".app") ? appDir : null, rg ? rg[1] : null];
  for (const bundle of bundles) {
    if (!bundle) continue;
    let product;
    try {
      product = JSON.parse(fs.readFileSync(path.join(bundle, "Contents", "Resources", "app", "product.json"), "utf8"));
    } catch {
      continue; // 不是 VS Code 系的包，或者读不动
    }
    // 别家的分支也有 product.json（实测 Qoder CN 就有），认死是不是 Trae 家的
    if (!/^trae(-|$)/.test(String(product?.applicationName || ""))) continue;
    const name = clip(product?.nameLong, 40);
    if (!name || name.includes("/")) continue;
    const dir = path.join(home, "Library", "Application Support", name);
    if (fs.existsSync(path.join(dir, "logs"))) return dir;
  }
  return null;
}

/** 候选日志文件，按启动 epoch 升序。文件名形如 ai-agent_0_<epochms>_stdout.log */
function traeLogFiles(dataDir, fs) {
  const out = [];
  const root = path.join(dataDir, "logs");
  let dirs;
  try {
    dirs = fs.readdirSync(root).filter((d) => /^\d{8}T\d{6}$/.test(d));
  } catch {
    return out;
  }
  for (const d of dirs) {
    const dir = path.join(root, d, "Modular");
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const f of names) {
      const m = /^ai-agent_\d+_(\d{10,16})_stdout\.log$/.exec(f);
      if (m) out.push({ file: path.join(dir, f), at: Number(m[1]) });
    }
  }
  return out.sort((a, b) => a.at - b.at);
}

/** 行首 ISO 时间戳所在的那个字节位置往后第一条完整行的时刻 */
function lineTimeAt(fs, fd, off, size) {
  const len = Math.min(4096, size - off);
  if (len <= 0) return null;
  const b = Buffer.allocUnsafe(len);
  fs.readSync(fd, b, 0, len, off);
  const s = b.toString("utf8");
  const nl = off === 0 ? -1 : s.indexOf("\n"); // 从头读时第一行本来就是完整的
  const m = LINE_TS.exec(s.slice(nl + 1));
  return m ? { t: Date.parse(m[1]), at: off + nl + 1 } : null;
}

/** 二分到「时刻 >= target」的那条行的字节位置。日志按时间递增，这一条是前提 */
function seekToTime(fs, fd, size, target) {
  let lo = 0;
  let hi = size;
  let best = 0;
  for (let i = 0; i < 40 && lo < hi; i++) {
    const mid = (lo + hi) >> 1;
    const p = lineTimeAt(fs, fd, mid, size);
    if (!p) {
      hi = mid; // 尾部没有完整行了
      continue;
    }
    if (p.t < target) {
      best = p.at;
      lo = p.at + 1;
    } else hi = mid;
  }
  return best;
}

/** 在一个文件的时间窗口里找这段会话的标题；同一会话被生成多次（重试）时取最后一条 */
function traeScanFile(fs, file, id, fromMs, budget) {
  const needle = `session_id: "${id}", title: "`;
  let fd;
  try {
    fd = fs.openSync(file, "r");
  } catch {
    return { title: null, read: 0 };
  }
  try {
    const size = fs.fstatSync(fd).size;
    let off = fromMs === null ? 0 : seekToTime(fs, fd, size, fromMs);
    const buf = Buffer.allocUnsafe(1 << 22);
    let carry = "";
    let read = 0;
    let title = null;
    while (off < size && read < budget) {
      const n = fs.readSync(fd, buf, 0, buf.length, off);
      if (n <= 0) break;
      off += n;
      read += n;
      const chunk = carry + buf.toString("utf8", 0, n);
      const nl = chunk.lastIndexOf("\n");
      carry = nl < 0 ? chunk : chunk.slice(nl + 1); // 半行留到下一轮，别把它切坏
      const body = nl < 0 ? "" : chunk.slice(0, nl);
      let i = -1;
      while ((i = body.indexOf(needle, i + 1)) >= 0) {
        const e = body.indexOf('"', i + needle.length);
        if (e > 0) title = body.slice(i + needle.length, e);
      }
      if (title) break;
      // 窗口尽头：标题是首轮生成的，再往后翻就是在做无用功
      if (fromMs !== null) {
        const last = body.slice(body.lastIndexOf("\n") + 1);
        const m = LINE_TS.exec(last);
        if (m && Date.parse(m[1]) > fromMs + TRAE_WINDOW_MS) break;
      }
    }
    return { title: clip(title, 60), read };
  } catch {
    return { title: null, read: 0 };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {}
  }
}

export function readTraeSessionTitle(meta, { dataDir = null, fs = fsMod } = {}) {
  const id = meta && typeof meta === "object" ? String(meta.chatSessionId || "") : "";
  if (!/^[0-9a-f]{24}$/i.test(id)) return null; // Trae 的 session_id 是 24 位 hex（ObjectId 形状）
  if (meta.isCurrentSession === false) return null;
  if (!dataDir) return null; // 不知道是哪个 Trae 的目录，就什么都不读
  const createdMs = parseInt(id.slice(0, 8), 16) * 1000;
  if (!Number.isFinite(createdMs) || createdMs <= 0) return null;

  return memoTitle(`trae:${dataDir}:${id}`, () => {
    const files = traeLogFiles(dataDir, fs);
    // 会话创建时正在写的那一份，外加下一份兜底（跨重启的极端情形）
    let i = -1;
    for (let k = 0; k < files.length; k++) if (files[k].at <= createdMs) i = k;
    if (i < 0) return null; // 这段会话比现存的所有日志都早，找不回来了
    let budget = TRAE_MAX_SCAN;
    for (const c of [files[i], files[i + 1]]) {
      if (!c || budget <= 0) break;
      const r = traeScanFile(fs, c.file, id, c === files[i] ? createdMs : null, budget);
      if (r.title) return r.title;
      budget -= r.read;
    }
    return null;
  });
}

/**
 * DeepSeek Harness（dsh）的会话标题与工作目录。取证链（2026-08-19 真机核实，
 * @deepseek-ai/dsh 0.1.0-rc.6/rc.7 两版代码一致）：
 *
 *   - clientInfo 是硬编码的 {name:"dsh-mcp-client",version:"0.0.1"}（lib/index.js
 *     里 new Client 那行），又一个中间件机器串；tools/call **不带 _meta**
 *     （callToolUncached 的 params 只有 name/arguments）——协议级归属这条路是死的。
 *   - 「是不是 dsh」看拉起我们的进程自己的 argv：`node …/node_modules/.bin/dsh web`
 *     或路径里带 `@deepseek-ai/dsh/`。这是它自己的启动方式，不是猜。
 *     **桌面端是第三种启动方式**（2026-10-12 补）：`/Applications/DeepSeek Harness.app/
 *     Contents/MacOS/DeepSeek Harness …/Resources/app.asar`——argv 里既没有包路径也没有
 *     bin shim，只认 .app 包名。见 isDshClient。
 *   - 会话日志在 `~/.dsh/sessions/--<规范化cwd>--/<会话id>/<日志文件>`
 *     （dsh-session-persistence-jsonl 的固定布局；DSH_HOME 环境变量可挪家）。
 *     文件是**多个独立 zstd frame 拼接**（header 一帧 + 每批 append 一帧）——
 *     Node 的 zstdDecompressSync 只解第一帧，所以按 frame magic 切开逐帧解
 *     （实测 31 帧全解开；magic 在压缩流里撞出假阳性的概率是 2^-32 量级，
 *     解不动就跳过，不影响真帧）。
 *   - 首行 header 带 `cwd`（这段会话开在哪个项目——比我们自己的 cwd 硬：dsh 是
 *     常驻 web 进程，spawn 我们时给的 cwd 是它自己启动时的目录，跟会话无关）。
 *   - 标题是日志里的 `session/title` 事件，`data.source.kind` 有 fallback（截取
 *     用户首句凑的）/ provider（LLM 生成）/ user（手改，钉住）。**只认后两种**，
 *     理由同 ZCode 的 first_input：把用户刚打的那句话又抄一遍没有信息量。
 *     取**最后一条**——rename 会追加新事件，后到的才是现名。
 *
 * 归属规则与 WorkBuddy 同一条底线：**活跃的会话恰好一个时，它就是驱动我们的那个**。
 * dsh 的整个 web 进程共用这一条 MCP 连接（每个 server 一个插件实例、一个子进程），
 * 帧里又没有会话身份，多个会话同时活跃就分不出——返回 null，不猜。
 * 「活跃」= 日志文件最近 DSH_LIVE_WINDOW_MS 内被追加过：dsh 在 turn 开始就把
 * user/message 落盘，所以轮到我们被调用时，驱动会话的 mtime 一定是新的。
 *
 * 桌面端（0.2.x）在同一台机器上还多一类噪音：**空壳会话**——只有 header 和启动事件、
 * 一条对话事件都没有的日志，mtime 同样是新的。判归属前先按「有没有 user/message 或
 * session/title」把它们剔掉（见 dshHasConversation），否则老口径会被它们顶掉。
 */
const DSH_LIVE_WINDOW_MS = 10 * 60_000;
const DSH_MAX_LOG_BYTES = 32 << 20; // 再大的会话日志也不整读——那不是「一段对话」该有的体积
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

export function dshHome({ env = process.env, home = osMod.homedir() } = {}) {
  const d = typeof env.DSH_HOME === "string" ? env.DSH_HOME.trim() : "";
  return path.isAbsolute(d) ? d : path.join(home, ".dsh");
}

/**
 * 拉起我们的是不是 dsh——看客户端进程自己的命令行。两种启动方式都认：
 *
 *   CLI     `node …/node_modules/.bin/dsh web`（bin shim）或路径里带 `@deepseek-ai/dsh/`。
 *   桌面端  `/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness …`
 *           ——argv 里既没有包路径也没有 bin shim，只认 .app 包名（2026-10-12 真机实样）。
 *           Windows 的形状（`DeepSeek Harness.exe`）本机拿不到样本，**没写**：按本文件
 *           的老规矩，没证据就不编，宁可少认一种形态。
 */
const DSH_DESKTOP_APP = /DeepSeek Harness\.app[\\/]Contents[\\/]MacOS[\\/]/;

export function isDshClient(clientCommand) {
  const s = String(clientCommand || "");
  return (
    /@deepseek-ai[\\/]dsh[\\/]/.test(s) ||
    /[\\/]\.bin[\\/]dsh(\.cmd|\.exe|\.bat)?(\s|$)/.test(s) ||
    DSH_DESKTOP_APP.test(s)
  );
}

const zstdMultiFrameCache = new WeakMap();
function zstdHandlesConcat(zlib) {
  if (!zlib || (typeof zlib !== "object" && typeof zlib !== "function")) return false;
  if (zstdMultiFrameCache.has(zlib)) return zstdMultiFrameCache.get(zlib);
  let ok = false;
  try {
    if (typeof zlib.zstdCompressSync === "function") {
      const two = Buffer.concat([zlib.zstdCompressSync(Buffer.from("a")), zlib.zstdCompressSync(Buffer.from("b"))]);
      ok = zlib.zstdDecompressSync(two).toString("utf8") === "ab";
    }
  } catch {}
  zstdMultiFrameCache.set(zlib, ok);
  return ok;
}

/** 逐帧解开拼接的 zstd（兼容仅解首帧的旧 Node 与原生支持多帧拼接的新 Node） */
export function decodeZstdFrames(buf, { zlib = zlibMod } = {}) {
  if (typeof zlib.zstdDecompressSync !== "function") return null;
  if (!Buffer.isBuffer(buf) || buf.length > DSH_MAX_LOG_BYTES) return null;
  let i = buf.indexOf(ZSTD_MAGIC);
  if (i < 0) return null;
  if (zstdHandlesConcat(zlib)) {
    try {
      return zlib.zstdDecompressSync(buf.subarray(i)).toString("utf8");
    } catch {}
  }
  const parts = [];
  while (i >= 0) {
    try {
      parts.push(zlib.zstdDecompressSync(buf.subarray(i))); // 只解从这里起的第一帧
    } catch {
      // 假阳性 magic（压缩数据里撞出来的）：跳过它接着找下一个
    }
    i = buf.indexOf(ZSTD_MAGIC, i + 4);
  }
  return parts.length ? Buffer.concat(parts).toString("utf8") : null;
}

/** header 的 cwd 按会话记忆化：它在会话建立时写死，永不再变，而解压不便宜 */
const dshCwdMemo = new Map();

/**
 * 一个会话目录里的日志文件绝对路径；目录里没有会话日志（不是会话目录）返回 null。
 *
 * 文件名带**格式版本**：`session.v4.jsonl.zstd`（2026-10-12，0.2.x 桌面端实测）。本文件
 * 原来只认不带版本号的 `session.jsonl.zstd`（0.1.0-rc.x 的形状），于是桌面端**一条会话都
 * 读不到**——症状是标题和工作区一起为 null，看起来像「dsh 没支持」，实际是文件名对不上。
 * 两种都认；同一目录里并存时取版本号最高的那个（那是这个安装当前的格式，旧版是迁移残留）。
 */
const DSH_LOG_NAME = /^session(?:\.v(\d+))?\.jsonl\.zstd$/;

function dshLogFile(dir, fs = fsMod) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  let best = null;
  let bestV = -1;
  for (const n of names) {
    const m = DSH_LOG_NAME.exec(n);
    if (!m) continue;
    const v = m[1] === undefined ? 0 : Number(m[1]);
    if (v <= bestV) continue;
    bestV = v;
    best = path.join(dir, n);
  }
  return best;
}

/**
 * 「这段日志是一段对话」——空壳会话与真对话的判据（见 readDshSession 里为什么需要它）。
 *
 * 判据是硬的、不看大小也不看时间：**至少有一轮用户输入**（`user/message`），或已经生成了
 * 会话标题（`session/title`——标题本来就是从首条用户输入来的，两版日志里的事件名不变）。
 * 只有 header 和 permission/preset、sandbox/mode、approval/policy 这些启动事件的日志，
 * 两者都没有，那不是一个「谁在开的对话」。
 *
 * 按 (路径, mtime, 大小) 记忆化：命中不了是常态（日志一直在追加），命中时省的正是那次读盘。
 *
 * **找到就停，不整读。** 这两个标记按构造就在日志开头（首条用户输入，以及紧随其后的标题），
 * 而整读一份 3MB 日志要 40ms、摊出 8MB 文本——2026-10-14 实测：两份以上活跃会话时，每次
 * 归属都要把每份重来一遍，单次白烧几十毫秒与几十 MB 分配。逐帧解、命中即返回，代价落到首帧量级。
 */
const dshTalkMemo = new Map();
/** 找判定标记时最多解几帧——标记在开头，解不到就说明这份日志里没有 */
const DSH_TALK_MAX_FRAMES = 8;

function dshHasConversation(c, fs = fsMod) {
  let key;
  try {
    const st = fs.statSync(c.file);
    key = `${c.file}:${st.mtimeMs}:${st.size}`;
  } catch {
    return false;
  }
  const hit = dshTalkMemo.get(key);
  if (hit !== undefined) return hit;
  let ok = false;
  try {
    const buf = fs.readFileSync(c.file);
    let i = buf.indexOf(ZSTD_MAGIC);
    for (let frames = 0; i >= 0 && frames < DSH_TALK_MAX_FRAMES; frames++) {
      try {
        const text = zlibMod.zstdDecompressSync(buf.subarray(i)).toString("utf8");
        if (text.includes('"type":"user/message"') || text.includes('"type":"session/title"')) {
          ok = true;
          break;
        }
      } catch {
        // 假阳性 magic（压缩数据里撞出来的），或正好是写到一半的尾帧：跳过
      }
      i = buf.indexOf(ZSTD_MAGIC, i + 4);
    }
  } catch {
    ok = false;
  }
  if (dshTalkMemo.size >= TITLE_MEMO_MAX) dshTalkMemo.clear();
  dshTalkMemo.set(key, ok);
  return ok;
}

/**
 * 会话 id 的形状锚。**它要拼进文件路径，而 id 是外来的**（`_meta.session_id` 由调用方给），
 * 所以只放行这个字符集：没有分隔符、不以点开头，`..` 这类走位进不来。dsh 自己发的是
 * `session-<uuid>`（也见过不带前缀的裸 uuid），都在这个集合里。
 */
const DSH_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** 按 id 在 sessions 树里找到那一份日志；形状不对或没这个会话都返回 null */
function dshLogById(root, id, fs) {
  if (!DSH_SESSION_ID.test(id)) return null;
  let dirs;
  try {
    dirs = fs.readdirSync(root);
  } catch {
    return null;
  }
  for (const d of dirs.slice(0, 500)) {
    const file = dshLogFile(path.join(root, d, id), fs);
    if (file) return { id, file };
  }
  return null;
}

/**
 * 会话日志的 header——它在第一个 zstd frame 里，cwd / origin / parentSession 都在这儿。
 *
 * 按路径记忆化：header 在会话建立时写死、**永不再变**（变的只有后面追加的事件），
 * 而解一次要把整份日志读进来（zstd 只解得动第一帧，但读盘是整份的）。归属每次调用都要问
 * 一次它（dshRootOf 上溯要先看 origin/parentSession），不缓存就等于每次调用都整读一遍。
 */
const dshHeaderMemo = new Map();

function dshHeader(file, fs) {
  const hit = dshHeaderMemo.get(file);
  if (hit !== undefined) return hit;
  let h = null;
  try {
    const first = zlibMod.zstdDecompressSync ? zlibMod.zstdDecompressSync(fs.readFileSync(file)) : null;
    const parsed = first ? JSON.parse(first.toString("utf8").split("\n")[0]) : null;
    if (parsed && parsed.type === "session") h = parsed;
  } catch {}
  if (dshHeaderMemo.size >= TITLE_MEMO_MAX) dshHeaderMemo.clear();
  dshHeaderMemo.set(file, h);
  return h;
}

/*
 * 子任务会话上溯到它所属的主会话。
 *
 * 子会话的头里有 `origin:"subagent"` 和 `parentSession`（dsH 侧写入点见
 * subagent/child-agent.ts 的 childSessionMeta）。**卡片上「会话名」只有一行**，它要回答的
 * 是「这些页属于我哪一段对话」——而子任务的标题就是那段委派提示词的开头，盖上去等于把
 * 用户刚说的话又抄一遍。这条口径与 ZCode 顺着 parent_id 报主会话标题完全一致（那边注释
 * 原话：「拿 subagent 的名字盖掉主会话的名字是显示错，不是少显示」）。
 *
 * 工作区**也一起取主会话的**：子会话虽然继承了父会话的 cwd，但同一条归属链上取回来更硬——
 * 不去依赖「继承」这个实现细节。
 *
 * 父会话解不出来（已被清理、读不动）就停在能解到的那一层：宁可显示子会话，也不显示空。
 */
function dshRootOf(root, start, fs, { maxHops = 8 } = {}) {
  let cur = start;
  for (let i = 0; i < maxHops; i++) {
    const h = dshHeader(cur.file, fs);
    if (!h || (h.origin !== "subagent" && typeof h.parentSession !== "string")) return cur;
    const up = typeof h.parentSession === "string" ? dshLogById(root, h.parentSession, fs) : null;
    if (!up) return cur;
    cur = up;
  }
  return cur;
}

/**
 * 老口径的归属：活跃的恰好好一个时用它，多个先剔掉空壳再判（见 readDshSession）。
 * 只在拿不到协议级身份时才走这条路。
 */
function dshPickLive(root, fs, now) {
  const live = [];
  let dirs;
  try {
    dirs = fs.readdirSync(root);
  } catch {
    return null;
  }
  for (const d of dirs.slice(0, 500)) {
    let subs;
    try {
      subs = fs.readdirSync(path.join(root, d));
    } catch {
      continue; // 不是目录（散落的文件），或读不动
    }
    for (const s of subs) {
      // 目录名就是会话 id。**不能再拿 `session-` 前缀当判据**：桌面端建的目录里两种
      // 都有（实测同一个 cwd 下并存），按前缀滤会把不带前缀的那些整个漏掉。
      // 判据换成「这个目录里有没有会话日志」，文件名见 dshLogFile。
      const file = dshLogFile(path.join(root, d, s), fs);
      if (!file) continue;
      try {
        const st = fs.statSync(file);
        if (now - st.mtimeMs <= DSH_LIVE_WINDOW_MS) live.push({ id: s, file });
      } catch {}
    }
  }
  // 活跃的恰好一个：直接就是它（老口径，没有引入任何新判据）。
  // 多个：先剔掉「空壳」再按老口径判，见 readDshSession 上面那段。
  const talking = live.length === 1 ? live : live.filter((c) => dshHasConversation(c, fs));
  return talking.length === 1 ? talking[0] : null;
}

/*
 * 恰好一个活跃会话时返回 { id, title, cwd }；分不出（0 个或多个活跃）就 null。
 * title 可能暂缺（LLM 标题是首轮之后才生成的）——cwd 先到先用，两者不互相拖累。
 */
export function readDshSession(local, { env = process.env, home = osMod.homedir(), fs = fsMod, now = Date.now(), meta = null } = {}) {
  if (!local || !isDshClient(local.clientCommand)) return null;
  const root = path.join(dshHome({ env, home }), "sessions");
  // 协议级归属优先：调用方在 `params._meta.session_id` 里报了身份就直接定位那一份日志，
  // 不再猜。0.2.x 桌面端原本**不带**这个字段（这条路当时是死的），现在由
  // dsh-mcp-client-session-meta 补上——没有它的 dsh 版本/形态继续走老口径，行为不变。
  const asked = meta && typeof meta === "object" && typeof meta.session_id === "string" ? meta.session_id.trim() : "";
  const picked = (asked ? dshLogById(root, asked, fs) : null) || dshPickLive(root, fs, now);
  if (!picked) return null;
  // 子任务上溯到主会话：下面报出去的 id / 标题 / 工作区都取主会话那一份（见 dshRootOf）
  const { id, file } = dshRootOf(root, picked, fs);

  let cwd = dshCwdMemo.get(id);
  const title = memoTitle(`dsh:${file}`, () => {
    let text;
    try {
      text = decodeZstdFrames(fs.readFileSync(file));
    } catch {
      return null;
    }
    if (!text) return null;
    let found = null;
    for (const line of text.split("\n")) {
      // header 顺路取一次 cwd（第一行），标题事件按「最后一条 provider/user」定值
      if (cwd === undefined && line.includes('"type":"session"')) {
        try {
          const h = JSON.parse(line);
          if (h?.type === "session" && typeof h.cwd === "string") {
            cwd = h.cwd;
            if (dshCwdMemo.size >= TITLE_MEMO_MAX) dshCwdMemo.clear();
            dshCwdMemo.set(id, cwd);
          }
        } catch {}
      }
      if (!line.includes('"session/title"')) continue;
      try {
        const ev = JSON.parse(line);
        const kind = ev?.data?.source?.kind;
        if (ev?.type === "session/title" && (kind === "provider" || kind === "user")) {
          const t = clip(ev.data.title, 60);
          if (t) found = t;
        }
      } catch {}
    }
    return found;
  });
  // 标题还没查到、cwd 也还没缓存过：单独解一次首帧拿 header（memoTitle 在退避期
  // 不会执行上面的闭包，而 cwd 不该跟着标题一起等）
  if (cwd === undefined) {
    try {
      const first = zlibMod.zstdDecompressSync ? zlibMod.zstdDecompressSync(fs.readFileSync(file)) : null;
      const h = first ? JSON.parse(first.toString("utf8").split("\n")[0]) : null;
      cwd = h?.type === "session" && typeof h.cwd === "string" ? h.cwd : null;
    } catch {
      cwd = null;
    }
    if (dshCwdMemo.size >= TITLE_MEMO_MAX) dshCwdMemo.clear();
    dshCwdMemo.set(id, cwd);
  }
  return { id, title: title || null, cwd: cwd || null };
}

/**
 * 子会话**自己的**标题——它走帧上的 `task` 那一行，不占会话名。
 *
 * 与 readDshSession 里那条取标题的规则**故意不同**：那边只认 provider/user，把 fallback
 * 挡掉（fallback 是截取用户首句，显示在「这段对话的标题」那行等于把用户刚说的话又抄一遍）。
 * 这一行要回答的却是「这个子任务在做什么」，而 dsh 给子会话写的标题**正是**那段委派提示词的
 * 开头（2026-10-12 实测 kind 就是 fallback）——同一个值放在两个位置上，一个是噪音，一个是
 * 唯一能说明它在干什么的东西。所以这里全都认，取最后一条（重命名会追加新事件）。
 */
function dshOwnTitle(file, fs) {
  return memoTitle(`dsh-own:${file}`, () => {
    let text;
    try {
      text = decodeZstdFrames(fs.readFileSync(file));
    } catch {
      return null;
    }
    if (!text) return null;
    let found = null;
    for (const line of text.split("\n")) {
      if (!line.includes('"session/title"')) continue;
      try {
        const ev = JSON.parse(line);
        if (ev?.type === "session/title") {
          const t = clip(ev.data?.title, 60);
          if (t) found = t;
        }
      } catch {}
    }
    return found;
  });
}

/**
 * dsh 子任务的身份——喂给帧上的 `task` / `taskType`，于是卡片上是
 * 「主会话名 › 子任务名」（扩展侧 popup.js 用 ` › ` 拼这两行）。
 *
 * 前置条件是**协议级**的：`params._meta.session_id` 直接就是**发起这次调用的那个 agent**
 * 的会话 id（子任务调工具时它就是子会话 id），所以这里不需要 Claude Code 那条
 * 「拿 toolUseId 回查子任务文件」的迂回——先看这个 id 指向的会话头里有没有
 * `origin:"subagent"` / `parentSession`，有才出这一行。
 *
 * 主会话不发这一行（`task` 带 null）：**缺键是「这一帧不知道」，带 null 才是「现在是主会话
 * 在发」**——扩展按「有没有这个键」决定更不更新，两者混同的话子任务跑完了卡片还顶着它的名字。
 */
export function readDshSubagent(meta, local, { env = process.env, home = osMod.homedir(), fs = fsMod } = {}) {
  if (!local || !isDshClient(local.clientCommand)) return null;
  const id = meta && typeof meta === "object" && typeof meta.session_id === "string" ? meta.session_id.trim() : "";
  if (!id) return null;
  const own = dshLogById(path.join(dshHome({ env, home }), "sessions"), id, fs);
  if (!own) return null;
  const h = dshHeader(own.file, fs);
  if (!h || (h.origin !== "subagent" && typeof h.parentSession !== "string")) return null;
  const label = dshOwnTitle(own.file, fs);
  // taskType 用子会话头里的 preset：它是这一轮子任务的运行组合，诚实但常常没有值
  // （childSessionMeta 只在拿得到 composedPreset 时才写）。没有就不带，不留空壳。
  const type = typeof h.agentPreset === "string" && h.agentPreset ? clip(h.agentPreset, 40) : null;
  if (!label && !type) return null;
  return { label: label || null, type };
}

/**
 * Antigravity 的会话归属与工作目录。取证链（2026-09-05 真机核实，
 * Antigravity IDE 的 language_server_macos_arm 拉起我们）：
 *
 *   - **协议级归属是有的**：tools/call 的 params._meta 每帧都带（trace 实样）：
 *       {"antigravity.google/conversation_id":"cd33cae1-…",
 *        "antigravity.google/artifacts_dir":"…/.gemini/antigravity-ide/brain/cd33cae1-…",
 *        "progressToken":"…"}
 *     conversation_id 一段对话一个（UUID），跟 ZCode 的 session_id、Trae 的
 *     chatSessionId 同类；sid 的派生在 server.mjs 的 sidFor/noteRpcMeta。
 *
 *   - **工作区**不在 _meta 里，spawn cwd 也是 /（language server 的管道 cwd，跟
 *     ZCode 桌面端给 / 一个道理）。它写在**会话自己的库**里：
 *     `<~/.gemini/<数据目录名>/conversations/<conversation_id>.db` 的
 *     trajectory_metadata_blob（protobuf）里，紧跟在 conversation_id 那个字段后面
 *     的就是工作区 URI 字段——精确的字节形状和取法见下面 agUriByLength 那段。
 *     两段真机会话形状一致；没有工作区的会话（不开文件夹打开）没有这个字段。
 *     锚定 conversation_id 顺带躲开了库文件里提示词文本中的 file:// 干扰
 *     （实测那个干扰真的存在）。库是 WAL 的，sqlite3 -readonly 连不上（readonly
 *     连接建不出 -shm），所以这里**不做 sqlite**：对主库和 -wal 各做一次原始
 *     字节扫描——那个字段在会话创建时就落盘、此后永不变化，结果按会话 id 记住。
 *
 *   - **会话标题也在本机，就在同一个会话库里**（2026-09-10 十个真库逐库核对）。
 *     2026-09-05 那次只翻了 transcript.jsonl 和 state.vscdb 就写下「本地零证据、
 *     标题只活在 UI/云端」——那是**查漏**，不是结论：漏掉的恰恰是会话库的 steps 表。
 *     教训留在这儿，免得下一个人照着那句旧结论再放弃一次：没扫过的地方不算扫过。
 *
 *     形状：`steps` 表里 `step_type = 23` 的行是会话元数据行，它的 `step_payload`
 *     （protobuf blob）顶层 f30 是会话元数据子消息，里面
 *       f4  = 标题（UTF-8，服务端从首条消息生成后写回本地，实测 8–43 字节）
 *       f19 = 首条用户消息原文
 *     按 idx 升序取第一个有 f30.f4 的即标题；一行都没有 f4 时拿 f19 当兜底
 *     （实测 10 个会话 8 个有 f4、2 个走兜底，兜底里 1 个与侧边栏不一致——
 *     这 1/10 的失准接受，绝不为了补上它去推断服务端的标题生成语义）。
 *
 *     落盘时机是会话创建后约 5 秒（实测 9c13f8f0：01:50:18 建会话 → 01:50:23 落盘），
 *     所以首个工具调用可能跑在标题前头：查不到只能记成「还没有」走退避重试，不能
 *     记成永久没有；刚写入的那一行多半还在 -wal 里没 checkpoint，两边都得读。
 *     取法见 readAntigravitySessionTitle（拷出来再读，不直连活动库）。
 */

/* 会话 id 进路径、SQL 与提取流程前的锚（安全边界，勿放宽）：只放行 UUID 形状，`..`、`/`、
 * 引号一概进不来——id 来自 MCP 调用方给的 _meta，是外部输入。
 *
 * Antigravity 的 conversation_id、Codex 的 thread_id、WorkBuddy 的 conversationId 是同一个
 * 形状，**共用这一个 RegExp 对象**：三家的 id 分别会被拼进文件路径、sqlite 的 SQL 字符串、
 * 以及 server.mjs 的 sidFor 拼进扩展侧那张全局 sessions Map 的键。各写一份正则就是
 * 「将来只改一边，一边收一边不收」。 */
const CONV_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Antigravity 的数据目录。language server 的 argv 里自报 `--app_data_dir antigravity-ide`
 * （实测）——跟 --user-data-dir 同一证据等级：运行中的那个实例亲口说的，天然覆盖
 * 数据目录改名/挪家。没报（ps 不可用等）就退到真机见过的那个名字，反正读不到就
 * 返回 null，不会瞎认。
 */
export function antigravityDataDir(clientCommand, { home = osMod.homedir() } = {}) {
  const m = /--app_data_dir[ =]([\w.-]+)/.exec(String(clientCommand || ""));
  // `[\w.-]+` 里 `.` 和 `-` 都在，所以 `--app_data_dir ..`（乃至 `--app_data_dir .`）
  // 会被原样 join 进去，跳出 ~/.gemini 到家目录本身——ps 里那行字面上归客户端进程，
  // 不是我们能担保的输入。名字里带 `..` 一律不认，退回真机见过的那个名字：
  // 失败方向是「读不到就返回 null」，比「按一个被拐走的目录去认工作区」轻得多
  const name = m && m[1] !== "." && !m[1].includes("..") ? m[1] : "antigravity-ide";
  return path.join(home, ".gemini", name);
}

/**
 * 会话库扫描结果按会话 id 记住：组合键在会话创建时就落盘，之后永不变化。
 * 没扫到也留 30 秒重试窗——首个工具调用可能跑在库落盘前面（同 subagentDirMemo
 * 的道理：把「还没有」记成永久，此后就真的再也认不出了）。
 */
const agWsMemo = new Map();
const AG_WS_MISS_MS = 30_000;
/** 会话库整份读进内存，超过这个大小就当读不到（长对话的库只会越写越大） */
const AG_DB_MAX = 256 << 20;

/**
 * _meta 里的 Antigravity 会话 id；不是它家的帧、或形状对不上返回 null。
 *
 * server.mjs 的 sidFor 也要这一条（会话 id 会被拼进扩展侧全局 sessions Map 的键），
 * 所以形状判据只此一处：两边各写一份正则，将来只改一边就是「一边收、一边不收」。
 */
export function antigravityConversationId(meta) {
  // 去空白再判：sid 那一路和这一路必须对同一个值给同一个答案，否则会出现
  // 「sid 按会话派生了、工作区却认不出」这种只差一个空格的分裂
  const id = meta && typeof meta === "object" ? String(meta["antigravity.google/conversation_id"] || "").trim() : "";
  return CONV_UUID_RE.test(id) ? id : null;
}

/**
 * 会话库里那段字节到底是什么形状（2026-09-05 在本机三个真库上逐字节核对）：
 *
 *   … 32 24 <36 字节 conversation_id> 3a 3a "file:///Users/…/demo-workspace" 7a a8 03 …
 *     ↑     ↑len=36                   ↑     ↑len=58                         ↑     ↑len=424
 *     tag6,LEN                        tag7,LEN                              tag15,LEN
 *
 * 也就是说**根本没有 `<id>::file://<uri>` 这把「组合键」**——那两个冒号是 protobuf 的
 * 框架字节撞出来的 ASCII：0x3a 既是「字段 7、长度前缀型」的 tag，又正好是长度 58，
 * 而 58 恰好是完整 URI（如 `file:///Users/alice/PycharmProjects/project/demo-workspace`）的字节数。换一个长度的工作区，第二个「冒号」就变成
 * 别的字节——所以「把 `<id>::file://<uri>` 当一把组合键去搜」那种读法在本机之外一次
 * 都匹配不上，别再照那个模型改回来。同理，URI 后面那个多出来的 'z' 也不是垃圾：
 * 0x7a = 下一个字段（15，长度前缀型）的 tag，后面跟着 varint 424。
 *
 * 所以正路是**按长度前缀精确取**：id 之后紧跟 tag + varint 长度，取那么多字节就是完整
 * 的 URI，不猜字符集、不做存在性裁剪，尾巴上跟多少字节都不影响。
 *
 * id 在库里出现几十次（实测 40+），绝大多数后面跟的是别的字段（field 26 / field 21），
 * 认哪一处靠「取出来的字符串以 file:// 开头」这一条——不是靠位置，也不是靠先后。
 */

/** 读一个 protobuf varint（tag 和长度都用它）。超过 5 字节或读到头就算坏，返回 null */
function readVarint(buf, i) {
  let value = 0;
  for (let n = 0; n < 5; n++, i++) {
    if (i >= buf.length) return null;
    const b = buf[i];
    // 用乘法不用 <<：移到 28 位以上时位运算会翻成负数，而坏数据本来就能给出大值
    value += (b & 0x7f) * 2 ** (7 * n);
    if (b < 0x80) return { value, next: i + 1 };
  }
  return null;
}

/** URI 上限：挡住把半份库当成一条路径读回来 */
const AG_URI_MAX = 4096;

/**
 * id 的每一处出现都试一次，取紧跟其后的那个长度前缀字符串字段。
 * 取到的是**精确字节**，所以没有任何裁剪和字符集猜测。拿不到返回 null。
 */
function agUriByLength(buf, idBuf) {
  const idLen = idBuf.length;
  for (let at = buf.indexOf(idBuf); at >= 0; at = buf.indexOf(idBuf, at + 1)) {
    // id 自己也得是个长度前缀字符串（长度正好是 id 的字节数），否则多半啃在提示词
    // 文本里。判错的方向是「跳过这一处，接着找下一处」，不会认错
    if (at < 1 || buf[at - 1] !== idLen) continue;
    const tag = readVarint(buf, at + idLen);
    if (!tag || (tag.value & 7) !== 2) continue; // 紧跟的不是长度前缀型字段
    const len = readVarint(buf, tag.next);
    if (!len) continue;
    // 够放下 file:// 加至少一个字符、不越界、不超上限
    if (len.value < 8 || len.value > AG_URI_MAX || len.next + len.value > buf.length) continue;
    const val = buf.toString("utf8", len.next, len.next + len.value);
    if (!val.startsWith("file://")) continue;
    return val.slice("file://".length);
  }
  return null;
}

/**
 * URI 里的路径归一：百分号解码 + Windows 盘符。
 * 解码抛了就用原文——坏转义不该把整条路吞掉。
 */
function agUriToPath(raw) {
  let p;
  try {
    p = decodeURIComponent(raw);
  } catch {
    p = raw;
  }
  // Windows 的 file URI 是 `file:///C:/…`（VS 系还会把冒号写成 %3A），解码后都多出
  // 一个前导 `/`。两种写法在这里归一：`/C:/x` → `C:/x`
  return p.replace(/^\/([A-Za-z]:)/, "$1");
}

/**
 * 这段 Antigravity 会话开在哪个目录。拿不到（不是它家的帧 / 库读不了 / 没开文件夹 /
 * 形状不是上面那样）返回 null——**认不出就不显示，绝不猜**。
 */
export function readAntigravityWorkspace(meta, local, { fs = fsMod, home = osMod.homedir() } = {}) {
  const id = antigravityConversationId(meta);
  if (!id) return null;
  const hit = agWsMemo.get(id);
  if (hit && (hit.dir || Date.now() - hit.at < AG_WS_MISS_MS)) return hit.dir;
  let dir = null;
  const db = path.join(antigravityDataDir(local?.clientCommand, { home }), "conversations", `${id}.db`);
  const idBuf = Buffer.from(id);
  for (const file of [db, `${db}-wal`]) {
    let buf;
    try {
      // 先问大小再决定读不读：会话库是**长对话越写越大**的那种（本机实测已有 11MB
      // 的），整份读进内存只为找一个字段，上限必须挡在 readFileSync 前面——挡在后面
      // 等于该被跳过的那份已经完整占过一次内存了
      if (fs.statSync(file).size > AG_DB_MAX) continue;
      buf = fs.readFileSync(file);
    } catch {
      continue;
    }
    if (!buf.length || buf.length > AG_DB_MAX) continue;
    const uri = agUriByLength(buf, idBuf);
    if (uri === null) continue;
    const p = agUriToPath(uri);
    // **必须绝对路径**。非绝对的只可能是形状不对（或跨平台的盘符路径落在 posix 上），
    // 放它过去 readWorkspace 就会按**我们自己的 cwd** 解析——把别人家的仓库冠到这个
    // 会话头上，正是文件头说的那种「显示错了比不显示更坏」
    if (!path.isAbsolute(p)) continue;
    dir = p;
    break;
  }
  if (agWsMemo.size >= TITLE_MEMO_MAX) agWsMemo.clear();
  agWsMemo.set(id, { dir, at: Date.now() });
  return dir;
}

/** steps 表里会话元数据行的 step_type，以及 step_payload 里那三个字段号（形状见上面那段） */
const AG_META_STEP = 23;
const AG_META_FIELD = 30;
const AG_TITLE_FIELD = 4;
const AG_GOAL_FIELD = 19;
/** 拷贝件落脚目录的前缀。测试靠它断言「跑完 tmp 下没有残留」 */
const AG_TMP_PREFIX = "ag-title-";
/**
 * **只取小行，并且把取回来的字节数封死**——这一条不是优化，是这条路能不能跑通的前提。
 *
 * 23 行有两种：会话创建时那一条（元数据 + 标题，实测 10 个真库里 499–2555 字节），
 * 和 compaction / 续会话时追加的那些（把整段上下文塞进 f19，实测 245KB–1.7MB 一条）。
 * 后者按形状就带不了标题（只有 f19，没有 f4），却能把 stdout 撑爆：`execFileSync` 的
 * maxBuffer 默认 1MB，而 hex() 是 2 倍字节数——0a7ca92f 那个库的 4 条 23 行合计
 * 3.03MB，hex 出来 6.06MB，直接 ENOBUFS，10 个真库里有 4 个栽在这上面（返回 null，
 * 表现是「有标题的会话显示不出名字」）。
 *
 * 所以在 SQL 里就把大行滤掉、行数封顶，stdout 的上界因此是**算得出来的**
 * （16 行 × 64KB × 2 ≈ 2MB），maxBuffer 再给一档余量。放宽任何一条之前先想清楚：
 * 这三个数一起决定了最坏情况下要往内存里搬多少字节。
 */
const AG_STEP_MAX = 64 << 10;
const AG_STEP_ROWS = 16;
const AG_OUT_MAX = 8 << 20;

/**
 * protobuf：顶层第一个字段号为 `field` 的长度前缀值（Buffer）；没有或形状坏了返回 null。
 *
 * 必须**走完整的 walk**，不许按位置取：f30 子消息里的字段集合本身不固定（f9/f12/f16/f17/
 * f24/f25 这些标志位来去不定），按偏移量数到第几个字段迟早会数到别的字段上。
 *
 * 字段号用除法和取模算，不用 `>> 3` / `& 7`：varint 能给出 2^31 以上的值（坏数据尤其能），
 * 位运算会把它翻成负数，于是「坏形状」变成「认出了一个不存在的字段」。
 */
function agLenField(buf, field) {
  let i = 0;
  while (i < buf.length) {
    const tag = readVarint(buf, i);
    if (!tag) return null;
    const num = Math.floor(tag.value / 8);
    const wire = tag.value % 8;
    if (num === 0) return null; // 字段号 0 不合法：多半啃在别的数据中间了
    i = tag.next;
    if (wire === 2) {
      const len = readVarint(buf, i);
      if (!len || len.next + len.value > buf.length) return null;
      if (num === field) return buf.subarray(len.next, len.next + len.value);
      i = len.next + len.value;
    } else if (wire === 0) {
      const v = readVarint(buf, i);
      if (!v) return null;
      i = v.next;
    } else if (wire === 5) {
      i += 4;
    } else if (wire === 1) {
      i += 8;
    } else {
      return null; // 3/4 是已废弃的 group，这个消息里不该出现
    }
  }
  return null;
}

/**
 * 一组 23 行的 payload（已按 idx 升序）里挑出标题。
 * 先看有没有 f30.f4（服务端生成的标题），一行都没有才回落到最先见到的 f30.f19
 * （首条用户消息）。两个值都是同一行里的第一手内容，不是推断出来的。
 */
function agTitleFromRows(rows) {
  let fallback = null;
  for (const row of rows) {
    const metaMsg = agLenField(row, AG_META_FIELD);
    if (!metaMsg) continue;
    const t = agLenField(metaMsg, AG_TITLE_FIELD);
    // 标题来自别人磁盘上的内容：外发前必经 clip（composeAgent 还会再 clip 一次）
    if (t) {
      const s = clip(t.toString("utf8"), 60);
      if (s) return s;
    }
    if (fallback === null) {
      const g = agLenField(metaMsg, AG_GOAL_FIELD);
      if (g) fallback = clip(g.toString("utf8"), 60);
    }
  }
  return fallback;
}

/**
 * 这段 Antigravity 会话叫什么。拿不到（不是它家的帧 / 库还没落盘 / 标题还没生成 /
 * 形状不是上面那样）返回 null——认不出就不显示。
 *
 * 三条读法上的硬约束，都不是风格问题：
 *
 *   - **拷出来再读，不直连活动库**。库是 WAL 模式的：`sqlite3 -readonly` 连不上
 *     （readonly 连接建不出 -shm，2026-09-10 复测仍是 SQLITE_CANTOPEN，连旁边没有
 *     -wal 文件时也一样，库头仍写着 WAL），而 `immutable=1` 会把 WAL 里的内容整个
 *     丢掉——标题恰恰常常就在 WAL 里。直连的另一种写法是以读写方式打开，那等于
 *     去动客户端正在用的活文件。所以：主库和 -wal 一起拷进 mkdtemp 出来的 0700
 *     私有目录，查完 finally 里 rm -rf；**库内容一个字节都不许进日志**。
 *   - **大小上限挡在 copy 前面**。长对话的库只会越写越大，别把 256MB 拷完才发现超限。
 *   - **只信 steps 表的 SQL 结果**。transcript.jsonl / gen_metadata / state.vscdb 里
 *     确实有标题文本，但那是系统提示里注入的「最近几个会话摘要」块——**别的会话的
 *     标题**。拿它当本会话的名字显示，比不显示坏得多。
 *
 * blob 用 `hex()` 取：sqlite3 CLI 默认把 blob 按原始字节打到 stdout，二进制过管道会碎。
 *
 * 记忆化与 ZCode / Trae 同款（memoTitle：命中即冻结、没命中指数退避 20s→5min）。
 * 冻结的代价是用户在 IDE 里手改会话名不会跟新，与那两家一致，接受。
 */
export function readAntigravitySessionTitle(meta, local, { fs = fsMod, home = osMod.homedir(), exec = execFileSync, tmpdir = osMod.tmpdir } = {}) {
  // id 先过形状锚：畸形 id 在这里就停住，一次文件读取都不发生
  const id = antigravityConversationId(meta);
  if (!id) return null;
  const db = path.join(antigravityDataDir(local?.clientCommand, { home }), "conversations", `${id}.db`);
  // lookup 里任何一步抛出（库不存在、拷贝撞上 checkpoint 撕裂、sqlite3 缺席）都由
  // memoTitle 吞成 null 并计一次退避：「标题还没生成」是长期态，「拷贝撕裂」是瞬时态，
  // 同一条退避都能覆盖
  return memoTitle(`ag:${id}`, () => {
    if (fs.statSync(db).size > AG_DB_MAX) return null;
    const dir = fs.mkdtempSync(path.join(tmpdir(), AG_TMP_PREFIX));
    try {
      const copy = path.join(dir, "conversation.db");
      fs.copyFileSync(db, copy);
      try {
        // -wal 拷不到不算失败：没有它就是已经 checkpoint 过，主库里就有
        if (fs.statSync(`${db}-wal`).size <= AG_DB_MAX) fs.copyFileSync(`${db}-wal`, `${copy}-wal`);
      } catch {}
      // hex() 是 SQL 函数，node:sqlite 和 sqlite3 CLI 两条路同一条查询、同一形状输出
      //（此前直接选 sqlite3 CLI——Windows 机器上没有这个命令，整段失效）
      const lines = sqliteColumn(
        copy,
        `select hex(step_payload) from steps where step_type = ${AG_META_STEP} and length(step_payload) <= ${AG_STEP_MAX} order by idx limit ${AG_STEP_ROWS}`,
        [],
        exec
      );
      const rows = [];
      for (const line of lines) {
        const hex = String(line ?? "").trim();
        // 只收成对的十六进制：NULL 的 blob 打出来是空行，别喂给 Buffer.from 去猜
        if (hex && /^(?:[0-9a-f]{2})+$/i.test(hex)) rows.push(Buffer.from(hex, "hex"));
      }
      return agTitleFromRows(rows);
    } finally {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  });
}

/**
 * Codex 的会话（线程）标题。取证链（2026-09-12 真机核实，ChatGPT.app 内嵌的 Codex
 * 桌面端 `/Applications/ChatGPT.app/Contents/Resources/codex … app-server`，
 * cli_version 0.153.4；Codex CLI 是同一套 codex-core）：
 *
 *   - **协议级归属是有的**：tools/call 的 params._meta 每帧都带（trace 实样，
 *     `~/.agent-in-chrome/traces/s3105-mtwa4cwo.jsonl`）：
 *       {"x-codex-turn-metadata":{"session_id":"01a0935a-5d74-7680-8d59-be86c5e590c3",
 *         "thread_id":"01a0935a-5d74-7680-8d59-be86c5e590c3","workspace_kind":"project",
 *         "turn_id":"01a09376-…","turn_started_at_unix_ms":1789180431926,
 *         "thread_source":"user","turn_trigger":"composer","model":"gpt-6-astra",…},
 *        "threadId":"01a0935a-5d74-7680-8d59-be86c5e590c3","itemId":"ctc_0ac0…",
 *        "progressToken":1}
 *     `thread_id` 一段对话一个（UUID 形状，与 Antigravity 的 conversation_id 同形），
 *     顶层的 `threadId` 是同一个值的兜底。**只拿它认会话名，sid 不按它派生**——
 *     理由见下面 codexThreadId 那段的 ps 证据。
 *
 *   - **线程名在 `$CODEX_HOME/session_index.jsonl`**（CODEX_HOME 没设就是 `~/.codex`；
 *     两个名字都能在 Codex 二进制的 strings 里见到，连同写它的 `rollout/src/session_index.rs`）。
 *     每行一条：`{"id":"<uuid>","thread_name":"…","updated_at":"…Z"}`。
 *
 *     **这是追加写的文件，同一个 id 会出现多行**（改名、去重后缀都各追加一行），
 *     所以**从末尾往前找，第一条命中的就是现行的名字**——从头找会读到被改掉的旧名。
 *     真机实测：本机 305 行 / 303 个 id，与它自己的 `state_5.sqlite` threads 表的
 *     name 列 303/303 一致。**不去读那个 sqlite**：它是活的 WAL 库，代价见
 *     readAntigravitySessionTitle 上面那段（要拷主库 + -wal 进私有目录再读），
 *     而这份 jsonl 已经给出同样的答案。
 *
 *   - **索引行晚于线程创建约 8 秒**（实测：线程建于 10:02:48，索引行写入 10:02:56），
 *     所以首个工具调用可能跑在名字落盘前头：查不到只能记成「还没有」走 memoTitle 的
 *     退避重试，不能记成永久没有。命中即冻结，代价（用户事后在 UI 里改名不跟新）与
 *     ZCode / Trae / Antigravity 三家一致，接受。
 *
 *   - **一个线程一个 server 进程**（真机 ps 核实，证据见 codexThreadId 那段）。所以
 *     sid 走进程级那条回落路就已经是线程级隔离，`sidFor` 里**不**为 Codex 加一条派生：
 *     加了没有隔离收益，却要让升级前开着的标签组孤儿化一次。归属仍是**按帧**从 _meta
 *     取的，将来它真改成一个进程服务多线程，这个函数一个字都不用改。
 */
const CODEX_INDEX_MAX = 16 << 20; // 再大的索引也不整份读进内存
const CODEX_INDEX_TAIL = 4 << 20; // 超限时只读尾部这么多（最近的行都在末尾）

/** `$CODEX_HOME`，没设就是 `~/.codex`（Codex 自己的默认值，不是我们推的） */
export function codexHome({ env = process.env, home = osMod.homedir() } = {}) {
  const d = typeof env?.CODEX_HOME === "string" ? env.CODEX_HOME.trim() : "";
  return d || path.join(home, ".codex");
}

/**
 * _meta 里的 Codex 线程 id；不是它家的帧、或形状对不上返回 null。
 *
 * **只用来认会话名，sid 不按它派生**（对照 antigravityConversationId：那个是要进
 * sidFor 的）。因为 **Codex 是一个线程一个 server 进程**，进程级 sid 天然就是线程级，
 * 再按 thread_id 派生一次没有任何隔离收益，只会让升级前开着的标签组孤儿化一次。
 * 真机 ps（`ps -axo pid,ppid,lstart,command`，Codex app-server pid 3105 底下）：
 * 四个 `~/.agent-in-chrome/agent-in-chrome/server.mjs` 子进程分别起于 09-11 18:08:13、
 * 09-11 19:22:58、09-12 10:02:48、09-12 10:29:04，与 threads 表里四个线程的创建时刻
 * 逐个对应（每个线程旁边还各起一套 agent-on-mac / codex-security 等别的 MCP）。
 *
 * 形状锚照旧不许放宽：这个值会被拼进文件路径。畸形 id 在这里就停住，下面那条路
 * 一次文件读取都不发生。
 */
export function codexThreadId(meta) {
  if (!meta || typeof meta !== "object") return null;
  const turn = meta["x-codex-turn-metadata"];
  const nested = turn && typeof turn === "object" ? String(turn.thread_id ?? "").trim() : "";
  // 去空白再判：两条取法必须对同一个值给同一个答案
  const id = nested || String(meta.threadId ?? "").trim();
  return CONV_UUID_RE.test(id) ? id : null;
}

/** 见上面那段取证链：id 过形状锚 → 读 session_index.jsonl → 从末尾往前找那个 id */
export function readCodexSessionTitle(meta, { env = process.env, home = osMod.homedir(), fs = fsMod, exec = execFileSync } = {}) {
  const id = codexThreadId(meta);
  if (!id) return null;
  const dir = codexHome({ env, home });
  const file = path.join(dir, "session_index.jsonl");
  // lookup 里任何一步抛出（文件还没建、读权限、坏行）都由 memoTitle 吞成 null 并计一次退避
  return memoTitle(`codex:${file}:${id}`, () => {
    let size = 0;
    try {
      size = fs.statSync(file).size;
    } catch {
      size = 0;
    }
    if (size > 0) {
      let text;
      if (size > CODEX_INDEX_MAX && fs.openSync && fs.readSync) {
        // 整份进内存是不行的：这个文件只追加、不重写。只取尾部那 4MB——现行的名字
        // 必然在末尾（追加写），被切掉半截的那一行 JSON.parse 不过，自然跳过
        const fd = fs.openSync(file, "r");
        try {
          const buf = Buffer.alloc(CODEX_INDEX_TAIL);
          const n = fs.readSync(fd, buf, 0, CODEX_INDEX_TAIL, size - CODEX_INDEX_TAIL);
          text = buf.toString("utf8", 0, n);
        } finally {
          try {
            fs.closeSync(fd);
          } catch {}
        }
      } else {
        text = fs.readFileSync(file, "utf8");
      }
      const needle = `"id":"${id}"`;
      const lines = String(text).split("\n");
      for (let i = lines.length - 1; i >= 0; i--) {
        // 先按字面筛一道再解析：整份索引逐行 JSON.parse 是白花的开销，而这个函数在
        // 每帧的身份刷新路径上（没命中时还要靠退避挡住重复扫盘）
        if (!lines[i].includes(needle)) continue;
        let d = null;
        try {
          d = JSON.parse(lines[i]);
        } catch {
          continue; // 坏行 / 被尾部切口切掉半截的那一行：跳过，不算结论
        }
        if (!d || d.id !== id) continue; // 名字里恰好含这串字面的行
        // 这是这个 id 的**最后一行**，它说了算：没有 thread_name 就是「还没起名」，
        // 不许再往前翻去捡一个已经被改掉的旧名字
        const name = clip(d.thread_name, 60);
        if (name) return name;
        break; // 最后一行明说了「还没起名」：索引这条路到头了，不再往前翻
      }
    }
    // Windows 上 Codex 不写 session_index.jsonl（2026-09-26 实机：~/.codex 里没有这个
    // 文件），线程名只落它自己的 state 库（threads.title，id 就是帧里那个 thread_id）。
    // 库的编号会随版本走（state_5.sqlite），按目录里实际存在的 newest-in 序列找——
    // 依旧全是「问它家自己的数据目录」，没有一条写死的安装路径。
    try {
      const dbs = fs
        .readdirSync(dir)
        .filter((f) => /^state_\d+\.sqlite$/.test(f))
        .sort((a, b) => Number(b.match(/\d+/)[0]) - Number(a.match(/\d+/)[0]));
      for (const f of dbs) {
        const rows = sqliteColumn(path.join(dir, f), "select title from threads where id=?", [id], exec);
        const title = String(rows[0] ?? "").trim();
        if (title) return clip(title, 60);
      }
    } catch {}
    return null;
  });
}

// ------------------------------------------------------------------- opencode
//
// opencode 是**目前唯一一家帧里一个字都不报的客户端**。2026-09-17 真机实测
// （`opencode run` 触发一次 browser_status，落盘 trace 的原文）：
//
//   "rpcMeta": {"progressToken": 2}
//
// 没有 session_id、没有 conversation id、没有 thread_id，连顶层重复一份的兜底都没有。
// 所以协议级那一组里没有它，只能回落到本机取证——但取证的对象**不是「最近活跃的会话」**，
// 那正是本文件开头「显示错了比不显示更坏」要挡的猜法。
//
// 归属证据在它自己的会话库 `~/.local/share/opencode/opencode.db` 的 `part` 表里：
// **它把每一次工具调用都写成一行 `type:"tool"` 的 part**，行里带
//
//   tool         —— 注册名，形如 `<server 名>_<工具名>`（实测 agent-in-chrome_browser_status）
//   state.input  —— 这次调用的入参
//   state.time   —— {start, end}
//
// 以及表上的 `session_id` / `time_created`。真机实测同一次调用（三条都取自本机）：
//
//   part.time_created      1789609837569   ← 09:50:37.569
//   part.state.time.start  1789609837611   ← 09:50:37.611
//   trace 文件头 startedAt  01:50:37.639Z  ← 09:50:37.639（我们收到这一刻）
//
// **落库在我们收到之前**（早 70ms / 28ms 两例），和 Claude Code 那条「子任务的
// tool_use 行在工具执行之前就落盘了（早 3ms）」是同一形状。所以这一条走的也是
// 「拿这一次调用的特征去对账」，不是「猜最近活跃的是谁」。
//
// 三处刻意的收窄，缺一条就会显示错：
//
//   · **工具名按后缀认**。opencode 的注册名带 server 名前缀，而 server 名是用户在
//     `~/.config/opencode/opencode.json` 里自己起的键（我们默认写 agent-in-chrome，
//     用户改过名就跟着改）。写死前缀等于假设用户没改过，所以按 `_<工具名>` 后缀认。
//   · **时间窗只有 ±3 秒，且窗内必须只有一个候选**。两个会话并发调同一个工具时
//     直接返回 null——宁可这一帧少一段，不许把 A 的对话名挂到 B 头上。
//   · **工作区要对得上**：候选会话的 `directory` 必须等于我们被 spawn 时的目录。
//     opencode 把 MCP server 的 cwd 设成 instance 目录（它 mcp/index.ts 的
//     `InstanceState.directory`），而 `session.directory` 记的是同一个值——实测两边
//     都是 `/private/tmp/aic-oc-probe`（`process.cwd()` 本来就是解析过的路径，
//     不用再 realpath 一次）。对不上就说明这一行不是我们这个 instance 的。
//
// subagent 不特殊处理（和 ZCode 那条相反，理由不同）：opencode 的 subagent 是它会话
// 列表里**独立的一条**、标题是模型生成的真名（实测「收口 shell 视觉轮至可验收
// (@general subagent)」），不是 ZCode 那种 `first_input` 噪音。何况我们按**这一次
// 调用的工具名**对账，对出来的就是真正发这一帧的那段对话——不是拿子任务的名字去盖
// 主会话的名字。改写反而会丢掉「此刻是谁在动手」这条信息。

/**
 * opencode 的数据目录。规则抄自它自己的 `packages/core/src/global.ts`：
 * `path.join(xdgData, "opencode")`，而 xdg-basedir 的 `xdgData` 是
 * `XDG_DATA_HOME || ~/.local/share`——macOS 也走这一套，**不是**
 * `Library/Application Support`（那是它桌面端 Electron 外壳自己的目录）。
 */
export function opencodeDataDir({ env = process.env, home = osMod.homedir() } = {}) {
  const xdg = typeof env.XDG_DATA_HOME === "string" ? env.XDG_DATA_HOME.trim() : "";
  return path.join(xdg || path.join(home, ".local", "share"), "opencode");
}

/** 拉起我们的是不是 opencode——看客户端进程自己的命令行，同 isDshClient 那条路数 */
export function isOpencodeClient(clientCommand) {
  const s = String(clientCommand || "");
  // 桌面端：Electron 主进程在 .app 包里，可执行文件名就叫 OpenCode
  if (/[\\/]OpenCode\.app[\\/]Contents[\\/]MacOS[\\/]/i.test(s)) return true;
  // CLI：可执行文件名就是 opencode（brew 装的 /opt/homebrew/bin/opencode 是符号链接，
  // ps 里看到的常常是 Cellar 里那个真身，两者文件名都是 opencode）。
  // 前后必须是路径分隔符或空白，免得撞上 opencode-helper 这类同前缀的别的程序
  return /(^|[\\/\s])opencode(\.exe)?(\s|$)/i.test(s);
}

/** 对账窗口：part 行落库比我们收到调用早几十毫秒，这个窗只用来兜住写盘延迟 */
const OPENCODE_CALL_WINDOW_MS = 3000;
/** 没对上的重试间隔。默认那条 20s 退避比 refreshAgentInfo 的 5s TTL 还长，会把重试挡死 */
const OPENCODE_MISS_RETRY_MS = 2000;
/** `part.data` 只取头部：type/tool/callID 都在最前面，后面的 output 可能几百 KB */
const OPENCODE_PART_HEAD = 240;

/** `New session - <ISO>` 是 opencode 的占位标题（没给 `--title` 时先写这个），不是名字 */
function opencodeRealTitle(v) {
  const s = clip(v, 60);
  if (!s) return null;
  return s.startsWith("New session - ") ? null : s;
}

/**
 * 两个目录是不是同一个。
 *
 * 不直接 `===`：一边是 `session.directory`（opencode 自己写进去的），另一边是
 * `process.cwd()`。实测两者都是解析过的路径（macOS 上 `/tmp/x` 会变成
 * `/private/tmp/x`），但末尾斜杠、大小写、符号链接这些差异不值得赌，两边都归一化
 * 一次再比。
 */
function sameDir(a, b) {
  const norm = (p) => {
    const s = path.resolve(String(p || ""));
    return process.platform === "win32" ? s.toLowerCase() : s;
  };
  return norm(a) === norm(b);
}

/**
 * 这一次调用归属的 opencode 会话：`{ title, directory }`，对不出来就是 null。
 *
 * `title` 可能是 null 而 `directory` 有值（会话还没起名），调用方按各自的需要取。
 *
 * @param tool 这一次 tools/call 的工具名（**我们自己的名字**，不带 server 前缀）
 * @param at   我们收到这一次调用的时刻（ms）
 */
export function opencodeSessionOf(tool, at, { env = process.env, home = osMod.homedir(), fs = fsMod, exec = execFileSync, cwd = process.cwd() } = {}) {
  const name = typeof tool === "string" ? tool.trim() : "";
  const t = Number(at);
  if (!name || !Number.isFinite(t)) return null;
  // ⚠ 安全边界，勿放宽：工具名来自我们自己的工具表（不是外部输入），但它会拼进 SQL
  // 的字面量里（sqlite3 CLI 不好参数化，同 readZcodeSessionTitle 那条）。只放行
  // 小写字母开头的 [a-z0-9_]——引号、分号、注释符一个都进不来。
  if (!/^[a-z][a-z0-9_]{0,60}$/.test(name)) return null;
  const db = path.join(opencodeDataDir({ env, home }), "opencode.db");
  if (!fs.existsSync(db)) return null;
  // 键里带 at：同一次调用被反复问（每帧的身份刷新、20s 心跳）只查一次盘；
  // 换一次调用换一个键，自然重查。
  return memoTitle(
    `opencode:${db}:${name}:${t}`,
    () => {
      const sql =
        `select p.session_id as sid, substr(p.data,1,${OPENCODE_PART_HEAD}) as head, ` +
        "s.title as title, s.directory as dir from part p " +
        "left join session s on s.id = p.session_id " +
        `where p.time_created between ${t - OPENCODE_CALL_WINDOW_MS} and ${t + OPENCODE_CALL_WINDOW_MS}`;
      const sqliteBin =
        process.platform === "win32" ? "sqlite3" : fs.existsSync("/usr/bin/sqlite3") ? "/usr/bin/sqlite3" : "sqlite3";
      const out = exec(sqliteBin, ["-readonly", "-cmd", ".mode json", db, sql], {
        encoding: "utf8",
        timeout: 2000,
      });
      let rows = null;
      try {
        rows = JSON.parse(String(out || "").trim() || "[]");
      } catch {
        return null; // 半截输出 / 库正被重写：当没查到，退避后重试
      }
      if (!Array.isArray(rows)) return null;
      // 后缀认名：`"tool":"<server 名>_<我们的工具名>"`（注意前缀是随用户配置变的，
      // 只有 `_<工具名>` 这一段是我们的）。拿 data 头部做字面匹配而不是 json_extract，
      // 是因为 part.data 里 output 可能有几百 KB，整份解成 JSON 是白花的开销。
      // 正则里拼 name 是安全的：它上面已经过 `^[a-z][a-z0-9_]{0,60}$` 那道锚。
      const toolRe = new RegExp('"tool":"[^"]*_' + name + '"');
      const hits = rows.filter((r) => r && typeof r.head === "string" && toolRe.test(r.head));
      const sids = [...new Set(hits.map((r) => String(r.sid || "")))].filter(Boolean);
      // 0 个：还没落盘、或这一帧不是它发的；2 个以上：并发调同一个工具，不猜
      if (sids.length !== 1) return null;
      // 会话 id 的形状锚：它只用来拼 SQL 字面量（下一段查询），畸形 id 在这里就停住
      if (!/^ses_[A-Za-z0-9]+$/.test(sids[0])) return null;
      const row = hits.find((r) => String(r.sid) === sids[0]);
      if (!row) return null;
      // 工作区对不上就不是我们这个 instance 的行（见上面第三条收窄）
      const dir = typeof row.dir === "string" && row.dir ? row.dir : null;
      if (dir && !sameDir(dir, cwd)) return null;
      const title = opencodeRealTitle(row.title);
      if (!title && !dir) return null;
      return { title, directory: dir };
    },
    Date.now(),
    OPENCODE_MISS_RETRY_MS
  );
}

/*
 * 现在这一刻的会话标题。
 *
 * 顺序是**先协议级、后本机取证**，这一条不能反：`params._meta` 里带过来的会话 id 是
 * 调用方自己说的「这一次调用属于哪段对话」，是唯一不含推断成分的证据；本机取证那几条
 * （宿主文件、会话记录、活会话计数）多少都带假设。没有 meta 的客户端走本机取证那几条。
 *
 * 分不出是哪段对话时（整个 app 共用一个 MCP 进程、帧里又没有会话身份）一律返回 null，
 * 不拿时间窗口去猜。
 */
/**
 * 现在这一刻的会话标题。
 *
 * 顺序是**先协议级、后本机取证**，这一条不能反：`params._meta` 里带过来的会话 id
 * 是调用方自己说的「这一次调用属于哪段对话」，是唯一不含推断成分的证据；本机取证
 * 那几条（宿主文件、会话记录、活会话计数）多少都带假设。
 *
 * 协议级这一组现在是五家：ZCode（`session_id`）、Trae（`chatSessionId`）、
 * Antigravity（`antigravity.google/conversation_id`）、Codex
 * （`x-codex-turn-metadata.thread_id`，兜底顶层 `threadId`）、WorkBuddy
 * （`workbuddy.ai/conversationId`，兜底 `baggage` 里的 `codebuddy.session_id`）。
 *
 * 没有 meta 的客户端（Claude Code / Qoder …）行为一字不变，走原来那几条。
 * opencode 也在这一档里，而且是**最彻底的一个**——它每一帧只带 progressToken。
 * 它不走「活着的会话恰好一个」那类兜底，而是拿这一次调用的工具名回它的会话库对账，
 * 见上面 opencode 那一节。
 *
 * **Qoder 不在这里。** 它的 tools/call 一个 `_meta` 字段都不发（实测：那份 trace 的
 * 父进程就是它的守护进程，时间和它自己日志里的工具调用只差 2 秒），而且整个 app
 * 共用一个 MCP server 进程，进程级也分不开。只能靠它日志里的 prompt 时间窗口去猜，
 * 两个会话同时在跑就分不出——按文件头那条底线，宁可返回 null。
 */
export function readSessionTitle(local, { fs = fsMod, home = osMod.homedir(), env = process.env, exec = execFileSync, alive = pidAlive, meta = null, dsh, tool = null, at = null } = {}) {
  if (!local) return null;
  const zc = readZcodeSessionTitle(meta, { env, home, fs, exec });
  if (zc) return zc;
  const tr = readTraeSessionTitle(meta, { fs, dataDir: traeDataDir({ userDataDir: local.userDataDir, appDir: local.brandAppDir, env, fs, home }) });
  if (tr) return tr;
  // Antigravity 也是协议级归属（conversation_id 每帧随 _meta 来），排在协议级这一组里
  const ag = readAntigravitySessionTitle(meta, local, { fs, home, exec });
  if (ag) return ag;
  // Codex（桌面端与 CLI 同一套 codex-core）也是协议级归属：每帧 _meta 里带
  // x-codex-turn-metadata.thread_id（兜底 threadId），名字在 session_index.jsonl
  const cx = readCodexSessionTitle(meta, { env, home, fs, exec });
  if (cx) return cx;
  // opencode **不是**协议级——它每一帧只带 progressToken（2026-09-17 真机实测），
  // 所以走本机取证：拿这一次调用的工具名 + 收到时刻回它的 part 表对账，见上面那段。
  // 门是 isOpencodeClient：不是它家就一次 stat 都不做，别的客户端不为这条路付代价。
  if (isOpencodeClient(local.clientCommand)) {
    const oc = opencodeSessionOf(tool, at, { env, home, fs, exec });
    if (oc?.title) return oc.title;
  }
  // dsh 的协议级身份是**后来才有的**：0.2.x 桌面端原本 tools/call 不带 _meta，只能靠
  // 「活跃会话恰好一个」推；现在 dsh-mcp-client-session-meta 把 params._meta.session_id
  // 补上了，有它就直接定位。调用方（readSessionIdentity）已经取过一次时直接复用，
  // 别为同一帧解两遍 zstd
  const ds = dsh !== undefined ? dsh : readDshSession(local, { env, home, fs, meta });
  if (ds?.title) return ds.title;
  const t = readHostSessionTitle(local.hostSessionId, { fs, home, env });
  if (t) return t;
  const file = readClientSessionFile(local.clientPid, { fs, home });
  if (file && file.nameSource !== "derived") return clip(file.name, 60);
  const wb = readWorkbuddySessionTitle({ env, home, fs, exec, alive, meta, enginePid: local.clientPid });
  if (wb) return wb;
  return local.sessionName || null;
}

/*
 * 标题 + 会话级工作区，一次归属两样都拿。
 *
 * 工作区也要有会话级的一条：常驻进程型的客户端 spawn 我们时给的 cwd 是它自己启动时所在
 * 的目录，跟「这段对话开在哪个项目」无关，真正的项目写在会话自己的记录里。probeLocal
 * 那份工作区是进程级的、算一次就定死，所以这里另给一条会话级的出口；没有会话级证据的
 * 客户端返回 null，调用方照用进程级的那份。
 */
/**
 * 标题 + 会话级工作区，一次归属两样都拿。
 *
 * 为什么工作区也要会话级：dsh 是**常驻进程**（web UI），spawn 我们时的 cwd 是它
 * 自己启动时所在的目录，跟「这段对话开在哪个项目」无关——真正的项目在会话日志的
 * header 里。probeLocal 那份工作区是进程级的、算一次就定死，所以这里另给一条
 * 会话级的出口；没有会话级证据的客户端返回 null，调用方照用进程级的那份。
 *
 * 现在有三条会话级工作区：dsh 的会话 cwd、Antigravity 的会话库、opencode 的
 * `session.directory`。三者都**不是**从 spawn 时的 cwd 推的，所以排在进程级那份前面。
 */
export function readSessionIdentity(local, { fs = fsMod, home = osMod.homedir(), env = process.env, exec = execFileSync, alive = pidAlive, meta = null, tmp, tool = null, at = null } = {}) {
  if (!local) return { title: null, workspace: null, workspaceKind: null };
  const ds = readDshSession(local, { env, home, fs, meta });
  const title = readSessionTitle(local, { fs, home, env, exec, alive, meta, dsh: ds, tool, at });
  // tmp 不传就别造一个传下去——理由同 probeLocal 里那句：显式 tmp 是对排除表的完全覆盖
  // Antigravity 的会话级工作区在它自己的会话库里（会话 id 每帧随 _meta 来），同 dsh
  // 的会话 cwd 一类：都是「这段对话开在哪个项目」，比 spawn 时的 cwd 硬
  const agDir = readAntigravityWorkspace(meta, local, { fs, home });
  // opencode 的会话级工作区在它的 session 行上，和标题是同一次对账顺手取回来的
  // （opencodeSessionOf 记忆化，这里再问一次不会再查盘）。它和上面两条不是一个性质：
  // opencode 把 MCP server 的 cwd 设成 instance 目录，所以这份多半和进程级那份同值；
  // 留着是因为它**不是靠 spawn 时的 cwd 推的**，而是会话自己记的——`--dir` 之类的
  // 场景下比进程级那份硬。
  const oc = isOpencodeClient(local.clientCommand) ? opencodeSessionOf(tool, at, { env, home, fs, exec }) : null;
  const wsDir = ds?.cwd || agDir || oc?.directory;
  const ws = wsDir ? readWorkspace(wsDir, tmp !== undefined ? { fs, home, tmp } : { fs, home }) : null;
  return { title, workspace: ws?.name || null, workspaceKind: ws?.kind || null };
}

/*
 * 拼出发给扩展的那个 agent 对象。`name/title` 是客户端自报的原文（照旧原样带上），
 * `brand/version/surface/workspace/session` 是给人看的那几段。一段证据都没有就返回
 * null——帧里连 agent 键都不加。
 *
 * 品牌的优先级是 **title > 父进程链 > name**：title 是协议里专门留给「人看的名字」的
 * 字段，客户端报了它就是郑重报过家门；没报 title 的，父进程链认到的 .app 包名 / 裸进程名
 * 比 name 可信——name 常常是发协议帧的那层中间件在自报，显示出来就是冒名顶替；链上一点
 * 证据都没有（ps 不可用、真的是裸 CLI）才轮到 name。
 *
 * 版本号必须跟品牌**同源**：品牌来自 clientInfo 就用 clientInfo.version，来自 .app 包就读
 * 包的 Info.plist，来自裸进程名就没有版本。两头各取一段拼出来的版本比不显示还糟。
 */
/**
 * 拼出发给扩展的那个 agent 对象。`name/title` 是客户端自报的原文（照旧原样带上，
 * 排查时要看得见客户端到底报了什么），`brand/version/surface/workspace/session`
 * 是给人看的那几段。一段证据都没有就返回 null——帧里连 agent 键都不加，老行为原样。
 *
 * 品牌的优先级是 **title > 父进程链 > name**：
 *   - title 是协议里专门留给「人看的名字」的字段，客户端报了它就是郑重报过家门
 *     （Claude Code 报「Claude Code」）；
 *   - 没报 title 的，父进程链认到的 .app 包名 / 裸进程名比 name 可信——name 常常
 *     是**发协议帧的那层中间件**在自报（实测：Qoder 里报的是内嵌的 mcphost，
 *     WorkBuddy 的连接器代理报 connector:custom-mcp:*），显示出来就是冒名顶替；
 *   - 链上一点证据都没有（ps 不可用、真的是裸 CLI）才轮到 name——真拿 mcphost
 *     CLI 当客户端的人，看到「mcphost」是对的。
 *
 * 版本号必须跟品牌**同源**：品牌来自 clientInfo 就用 clientInfo.version，来自
 * .app 包就读包的 Info.plist（Trae 的 clientInfo.version 是底下 VS Code 的
 * 1.107.1，它自己的版本 3.3.83 只有包里有），来自裸进程名就没有版本。两头各取
 * 一段拼出「Qoder CN 0.1.0」这种话，比不显示还糟。
 */
export function composeAgent(clientInfo, local, sessionTitle, { exec = execFileSync } = {}) {
  const name = clip(clientInfo?.name, 40);
  const title = clip(clientInfo?.title, 40);
  const chainBrand = local?.brandFallback || null;
  const brand = title || chainBrand || informativeName(name) || null;
  let version = null;
  if (brand) {
    if (brand === title || !chainBrand) version = clip(clientInfo?.version, 20);
    else version = local?.brandAppDir ? readBundleVersion(local.brandAppDir, { exec }) : null;
  }
  const a = {
    name,
    title,
    version,
    brand,
    surface: local?.surface || null,
    workspace: local?.workspace || null,
    workspaceKind: local?.workspaceKind || null,
    session: clip(sessionTitle, 60),
  };
  if (!a.brand && !a.name && !a.title && !a.workspace && !a.session) return null;
  return a;
}
