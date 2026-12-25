---
name: install-stagefinch
description: 把 Stagefinch 装到用户机器上、接到某个 agent 客户端、或者装完不通时排障。触发词：安装 stagefinch / 帮我装一下 / 装到 Cursor（或任意客户端）/ 配置 stagefinch / 接到某某客户端 / 加到我的 MCP / 装不上 / 连不上 / 自检 / 卸载 / 换台机器重装。English triggers：install stagefinch, set it up, add it to my MCP client, configure the MCP server, hook it into <client>, it won't connect, browser tools missing, run the self check, uninstall. 安装器没收录的客户端也走这份 skill：先拿 `check --print-config` 要到精确配置，再去探索那家客户端把 MCP 配置放在哪。
---

# 安装 Stagefinch

这份 skill 是**给你（agent）照着执行的流程**，不是给人读的教程。每一步都有判据；判据不满足就停下来问用户，不要往下猜。

安装器（`npx stagefinch`）负责所有确定性的活：native host 清单该写进哪个目录 / 哪个注册表键、扩展 ID 白名单（含 Chrome 应用商店 ID）、固化 node 绝对路径的启动器、19 家已收录客户端（含 Cursor / Windsurf）各自的配置文件位置与条目形状，以及将 skill 自动链接到各客户端目录。**你的活是编排、判断和补空缺**，不是重新推导这些路径——推导出来的路径写进去，客户端只会报一句 `Connection closed`，用户完全无从下手。

## 第 0 步：先探语言、能力与环境

- **始终使用用户的语言回复**；如果你当前没有终端/shell 执行工具（纯桌面聊天窗口），不要假装跑命令，直接按 `AGENT_INSTALL.md`（或 `https://stagefinch.dev/agent-install.md`）里的 **No-Terminal Guided Setup** 分步指导用户手工粘贴命令与 GUI MCP 字段。

```bash
node --version                              # 需要 18+
npx -y stagefinch@latest check --json --offline   # 只读探查全部安装与桥接事实（不改任何东西）
```

> `check` 与 `check --json --offline` 在**其他 AI 客户端正占着桥接时也能直接运行**（通过令牌鉴权的只读 `role: "diag"` 通道查询在线 Chrome 配置文件集群，**不需要**先退出 agent）。

再确认这三件事，缺哪件就先说清楚：

| 要确认的 | 怎么看 | 不满足时 |
|---|---|---|
| 系统 | `platform` 字段（`darwin` / `win32` / `linux`） | Linux 路径已写但未实测，Windows 插件模式与 CLI/headless 模式均已支持；见本文最后一节 |
| 有没有桌面 Chrome（或 Edge / Brave / Vivaldi 等 Chromium 系） | `nativeHost.browsers` 或本机安装目录 | 没有桌面浏览器就别装插件模式，改走 CLI 模式（`STAGEFINCH_LAUNCH=1`，见 [docs/CLI.md](../../docs/CLI.md)） |
| 你自己运行在哪家客户端里 | 先自认宿主客户端，再对照 `--json` 的 `agents[]` 清单 | 在 19 家内置列表里走第 1 步；未收录客户端先跑 `--no-agents` 再走分支 A |

`check --json` 已经绿了、用户只是想接一个新客户端 → 跳到分支 A；尚未安装 → 第 1 步。

## 第 1 步：装（已收录客户端或未收录客户端打底）

```bash
npx -y stagefinch@latest install --yes                       # 全装已探测到的内置客户端
npx -y stagefinch@latest install --yes --agents=claude-code  # 只接指定的几家，逗号分隔
npx -y stagefinch@latest install --yes --no-agents           # 只装运行时、native host 与 skill，不动客户端配置（未收录客户端首选）
```

> 中国大陆或 npm 慢/受限网络：在 `npx -y` 后加 `--registry=https://registry.npmmirror.com`（例如 `npx -y --registry=https://registry.npmmirror.com stagefinch@latest install --yes`）。

- **可用的 agent id 以 `check --json --offline` 的 `agents[].id` 为准**，不要凭记忆写。
- 安装器改的每个文件都会先备份，且只动 `stagefinch` 这一个键（自动清理旧名 `agent-in-chrome` 条目）。
- 你替用户跑（非 TTY）时 `install --yes` **默认全装已探测客户端**，不会弹选择清单。装完必须把「注册进了哪几家」原样转告用户，并告诉他 `npx -y stagefinch@latest uninstall --agents=<id>` 能单独摘掉一家。若用户只装一个未收录客户端，**优先传 `--no-agents`**，避免擅自修改机器上其他 IDE 配置。

## 第 2 步：装 Chrome 扩展（唯一必须用户手动点一下的步骤）

浏览器不允许命令行静默装扩展。**绝不要靠正则去刮本地化文本输出**——直接读机器可读 JSON：

```bash
npx -y stagefinch@latest check --json --offline
```

看 `extension` 这段：

- **`extension.loaded === true`**：扩展已就位，直接跳到第 3 步！
- **否则，优先给用户 Chrome 应用商店一键链接，并主动提供离线/国内兜底**：
  1. **Chrome 应用商店（推荐，自动更新）**：打开 `extension.storeUrl`（`https://chromewebstore.google.com/detail/stagefinch/menddiogpdbejmgoeikokenecambioml`）→ 点「添加至 Chrome / Add to Chrome」→ 地址栏右侧拼图图标 🧩 把 Stagefinch **钉到工具栏**。
  2. **离线 / 无法访问 Chrome 应用商店兜底**：
     - 打开 `chrome://extensions` → 右上角开启「开发者模式」；
     - 点「加载已解压的扩展程序」，选择 `extension.dir` 的绝对路径（macOS/Linux 通常为 `~/.stagefinch/extension`，macOS 文件选择器按 `⌘⇧G` 粘贴；Windows 为 `%USERPROFILE%\.stagefinch\extension`）；
     - 核对扩展 ID 等于 `extension.id`（`eknmigackgheebnojadpjepdoebpfnil`），再钉到工具栏（升级本机组件后需回 `chrome://extensions` 点刷新）。

告诉用户：**不用重启 Chrome**（Chrome 在每次 `connectNative` 时动态读取 native host 清单；装好后自动重连，等不及可点扩展图标 →「立即重连 / Reconnect」）。

## 第 3 步：让客户端读到新配置

**不要擅自重启用户的客户端**——他可能正在里面干活。你要做的是说清楚该怎么做，然后等他。

- Claude Code / WorkBuddy：让他敲 `/mcp` 重连，不用重启。
- WorkBuddy AI / Cursor / Windsurf / Antigravity / Trae / 其他 GUI 客户端：Settings → MCP 里重连 `stagefinch`（若客户端弹出安全授权/信任闸，例如 WorkBuddy AI 的连接器信任确认，提醒用户点「信任 / Authorize」）；没有重连入口的才需要重启客户端（**由用户自己动手**）。
- 你自己就跑在刚被注册的那个客户端里时：当前会话通常拿不到新工具，得等用户重连/重开之后的下一个会话。如实说明，别假装工具已经在手。

## 第 4 步：诚实的两阶段验证

1. **阶段 4a（当前会话立即可跑）**：跑 `npx -y stagefinch@latest check --json --offline`，核对 `installed === true`、`smokeTest.ok === true`、`nativeHost.installed === true`、`extension.loaded === true`。
2. **阶段 4b（重载 MCP 后端到端验证）**：调用 `browser_status`（确认 `connected: true`）和 `browser_tabs_list`（能列出用户真实标签页）。
3. **没有真的调过 `browser_status` 并看到 `connected: true` 就不许说"端到端已连通"**；若重载尚未完成，如实说明本机组件与配置已验过，只差用户在客户端重载 MCP。

## 第 5 步：收口报告

给用户这几件事，一条都不要省：

- 注册进了哪几个客户端（以及未收录客户端的配置文件与备份路径）、怎么单独摘掉一家（`npx -y stagefinch@latest uninstall --agents=<id>`）。
- 扩展状态（商店版或本地解压加载版）。
- 验证结果：阶段 4a 的 `check --json` 结果与阶段 4b 的 `browser_status` 结果（或尚待执行的重连动作）。
- 卸载与离线维护入口：`npx -y stagefinch@latest uninstall`、`npx -y stagefinch@latest update`、`npx -y stagefinch@latest guide`、`npx -y stagefinch@latest skill`。

---

## 分支 A：安装器没收录这个客户端

判据：你当前所在的宿主客户端不在 `check --json --offline` 的 `agents[]` 列表里。

**先跑 `npx -y stagefinch@latest install --yes --no-agents` 把本机桥接与 skill 装到位**（不误改其他客户端），再按下面 4 步走：

### A1. 先拿到精确配置，不要凭记忆写

```bash
npx -y stagefinch@latest check --json --offline         # 完整机器可读诊断 + 配置 + skill 路径
npx -y stagefinch@latest check --print-config=toml      # Codex 风格的 [mcp_servers.*] 段
npx -y stagefinch@latest check --print-config=claude-cli # 一条 claude mcp add 命令
```

JSON 里你要用到的字段：

| 字段 | 是什么 |
|---|---|
| `mcp.launcher` | `{command, args, env}`：本机启动器版。**GUI / IDE 客户端一律用这个**——它固化了 node 绝对路径，而 GUI 应用拿不到终端 PATH。Windows 上这一项是 `cmd` + `["/c", "<bat>"]`，**必须原样照抄**，切勿直接把 `.bat` 塞进 `command`。 |
| `mcp.node` | `{command: <node绝对路径>, args: [<serverPath>], env: {}}`：适合 CLI 客户端。 |
| `mcp.npx` | `npx -y stagefinch serve`：不依赖安装路径的版本。 |
| `mcp.name` | server 在配置里的键名，固定是 `stagefinch`。 |
| `skills.dir` / `skills.skillFile` | 本机 `stagefinch` 使用手册路径（`~/.stagefinch/skills/stagefinch/SKILL.md`），也可通过 `npx -y stagefinch@latest skill` 离线读取。 |
| `extension.loaded` / `extension.dir` / `storeUrl` | 第 2 步要用。 |

### A2. 探索这家客户端把 MCP 配置放在哪

按这个顺序找，**找到硬证据再动手**：

1. **问它自己**：`<client> --help`、`<client> mcp --help`、`<client> mcp add --help`。很多 CLI 自带 `mcp add` 子命令——**有就优先用它**。
2. **搜它的文档**：在官网/仓库里搜 `mcp`、`mcpServers`、`servers`、`context_servers`、`config.toml`。区分**用户级**和**项目级**配置。
3. **常见落点**（按平台）：
   - macOS：`~/Library/Application Support/<Client>/`、`~/.<client>/`、`~/.config/<client>/`
   - Linux：`~/.config/<client>/`
   - Windows：`%APPDATA%\<Client>\`、`%LOCALAPPDATA%\<Client>\`
   - 项目级：仓库根的 `.mcp.json` / `mcp.json` / `.cursor/mcp.json` / `config.toml`
   - 常见文件名：`mcp.json`、`settings.json`、`config.json`、`config.toml`、`mcp_config.json`、`config.yaml`
4. **拿现有条目当模板**：文件里已有别的 MCP server 就照它的形状写（`mcpServers` / `servers` / `context_servers`、是否要 `type`/`enabled`/`disabled`、`command` 是字符串还是数组、保留 JSONC 注释）。
5. **实在找不到或纯 GUI/SQLite 存储**：不要瞎猜、不要写坏文件。给用户贴出 `mcp.launcher` / `mcp.node` 的精确 `command` 与 `args`，请他在客户端 Settings → MCP 界面粘贴，或让他把现有配置路径发给你。

### A3. 写入与挂接使用指引（Skill / Rules）

- **写之前先备份**：`cp <配置文件> <配置文件>.bak-$(date +%s)`（Windows：`copy "<配置文件>" "<配置文件>.bak"`），并把备份路径告诉用户。
- **只加/改 `stagefinch` 这一个键**，路径必须展开为绝对路径（不要留未展开的 `~`），不破坏 JSONC 注释或其他 server。
- 改完**必须验语法**（JSON/TOML/YAML）。
- **挂接 Skill / 使用规则**：如果该客户端有明确的全局 skills 或 rules 目录，可无损软链/引用 `skills.dir` / `skills.skillFile`（绝不覆盖用户已有文件）；即使客户端没有 skill 机制，核心安全与高效工作流规则也会在 MCP 握手时通过 `InitializeResult.instructions` 自动注入。

### A4. 验证 + 回报作者

走第 4 步两阶段验证（`check --json --offline` + 客户端重载后 `browser_status`）。

**通了之后，欢迎请用户提一个 issue**，好把这家收进安装器：

> https://github.com/Liang-HZ/stagefinch/issues
> 附上：客户端名称与版本、配置文件的完整路径、实际写入的配置段、以及它是 CLI 还是 GUI 应用。

---

## 分支 B：排障

每条都是「症状 → 命令 → 判据」。**先跑命令拿到数据再下结论**，不要按症状猜。

### B1. 客户端里根本没有 `browser_*` 工具

```bash
npx -y stagefinch@latest check --json --offline
```

- 那家客户端 `registered: false` → 重跑 `npx -y stagefinch@latest install --yes --agents=<id>`。
- 报 `registered: true` → 客户端没重连或尚未点击信任/启用开关。让用户 `/mcp`、在 Settings → MCP 点信任/重连，或重启客户端。
- 那家客户端压根不在 `agents[]` 里 → 走分支 A。

### B2. 工具在，但报桥接没连上 / `browser_status` 说 `connected: false`

`browser_status` 现在会直接返回结构化分层诊断（`reason`: `native_host_missing` / `extension_missing` / `chrome_not_running` / `extension_not_connected` / `socket_path_too_long`），先看它返回的 `reason` 与 `nextSteps`：

1. `native_host_missing` → 跑 `npx -y stagefinch@latest install --yes --no-agents`。
2. `extension_missing` → 走第 2 步装商店版或离线解压版扩展。
3. `chrome_not_running` → 启动 Chrome。
4. `extension_not_connected` → 确认 `chrome://extensions` 里 Stagefinch 已启用 → 点扩展图标 →「立即重连 / Reconnect」→ 查看 `~/.stagefinch/host.log`（Windows：`%USERPROFILE%\.stagefinch\host.log`）。

### B3. 扩展装上了，但 host 连不上（`Native host has exited` / `forbidden`）

- **扩展 ID 不匹配**：跑 `npx -y stagefinch@latest check --json --offline` 核对 `extension.ids` 与 `chrome://extensions` 上卡片的 ID；对不上就 `npx -y stagefinch@latest install --yes --no-agents` 升级。
- **清单文件不在位**：检查 `nativeHost.browsers` 里 `installed` / `launcherMatch` / `allowedOriginsOk`。
- **macOS 上仓库放在 `~/Documents` / `~/Desktop` / `~/Downloads`**：TCC 会挡住 GUI 应用执行那里的文件；`npx` 安装已自动落到 `~/.stagefinch/runtime`，git 检出用户把仓库挪出这三个目录。

### B4. Windows：注册表没登记

```powershell
reg query "HKCU\Software\Google\Chrome\NativeMessagingHosts\dev.stagefinch.host" /ve
```

- 键不存在或路径不匹配 → 重跑 `npx -y stagefinch@latest install --yes`。
- `check` 说启动器是旧版本生成的 → 必须重跑 install（新版 `.bat` 含 `chcp 65001` 防中文用户名乱码）。

### B5. 「代码改了/升级了，跑的还是上一版」

- **扩展**：商店版自动更新；离线解压加载版在 `chrome://extensions` 点刷新。
- **MCP server**：`install` / `update` 原子替换磁盘文件，不杀正在运行的会话；让客户端重连一次 MCP。手动升级用 `npx -y stagefinch@latest update`。

### B6. 装完 `check` 有红项

`check` 的每一条 ✗ 都自带下一步修复动作，退出码严格反映是否有红项（`0` / `1`）。

---

## 安全边界（硬规则）

- **只碰 `stagefinch` 这一个键**。用户配置文件里其它任何内容都不动——那里面常常有别人的 API key 和别的 server。
- **改任何配置文件之前先备份**，并把备份路径告诉用户。
- **不读、不复制、不打印用户的凭据**：token 文件（`~/.stagefinch/token`，0600 权限）、配置里别的 server 的 API key、cookie 导出目录。排障要看配置时，只看 `stagefinch` 那一段，别把整份文件贴进对话。
- **不擅自重启用户的客户端、不擅自退出他的 Chrome**。说清楚该怎么做，等他自己动手。要收掉某个进程时先说明理由并等他同意。
- **不擅自卸载**。用户说"重装"时，先跑 `install`（它是幂等的，会覆盖更新）；只有他明确要卸才跑 `uninstall`。
- **装不上就如实说**，写清楚卡在哪一层、试过什么、看到的原文是什么。别用「应该可以了」收场。

## Windows / Linux 差异

| | macOS | Windows | Linux |
|---|---|---|---|
| 实测程度 | 完整实测 | 插件模式与 CLI/headless 模式（`STAGEFINCH_LAUNCH=1`）均已支持 | 路径已写，**未实测**，遇到问题如实告诉用户 |
| native host 注册 | 各浏览器的 `NativeMessagingHosts/` 目录里一份清单 | **注册表** `HKCU\Software\<厂商>\...\NativeMessagingHosts\`，值指向一份共用的清单文件 | 同 macOS，目录在 `~/.config/<浏览器>/` |
| 启动器 | `mcp-launcher.sh`（有可执行位） | `mcp-launcher.bat`；客户端配置里写成 `cmd /c <bat>`——批处理不是可执行文件，直接 spawn 会 EINVAL | 同 macOS |
| 桥接端点 | unix socket（`0600` + 目录 `0700`） | 命名管道，第一道防线是令牌 | 同 macOS |
| 配置目录 | `~/Library/Application Support/<Client>/` | `%APPDATA%\<Client>\` | `~/.config/<client>/` |

Windows 上写客户端配置时，**`command` 一律用 `print-config` 给的那一组**（`cmd` + `["/c", "<bat>"]`），不要直接把 `.bat` 当 command 塞进去。

## 相关文档

- [README 快速开始](../../README.md#快速开始) · [两种模式](../../README.md#两种模式) · [安全与透明度](../../README.md#安全与透明度)
- [docs/CLI.md](../../docs/CLI.md)：没有桌面 Chrome 时的 CLI / headless 模式、环境变量、把登录态借过来
- [docs/AGENTS.md](../../docs/AGENTS.md)：19 家已收录客户端各自的配置路径与条目形状（安装器写的就是这些，用来核对）
