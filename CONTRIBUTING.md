# 贡献指南

本仓库是 **Stagefinch（`Liang-HZ/stagefinch`）** 的唯一开源源码仓库：产品代码、架构文档、无浏览器测试与真浏览器回归套件全部在此维护。修改核心模块前建议先读 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 测试分层：无浏览器 CI 层 + 本地真浏览器层

### 1. 无浏览器测试（CI 门禁）

干净克隆之后直接运行，零依赖、不联网、不需要 Chrome、不依赖本机已安装状态：

```bash
npm test
npm run check:privacy
```

`npm test` 串行运行 12 个无浏览器套件（单元测试、协议契约、安全闸、身份取证、配置热更新、安装与进程级 e2e 等），由 `.github/workflows/test.yml` 在 Linux 与 macOS（Node 22 / 24）上对每次 PR 和推送到 `main` 自动执行。

`npm run check:privacy`（`scripts/guard-publish.mjs`，同时挂载在 `prepublishOnly`）校验六处版本号一致、无禁止提交的本地私钥或内部文件、通用隐私零命中，以及文档相对链接与 `package.json` 引用完整性。

> 注意：请勿把仓库放在系统临时目录（`/tmp` / `os.tmpdir()`）中运行 `npm test`——`mcp/agent-identity.mjs` 的工作区识别会刻意忽略临时目录下的 git 仓库。

### 2. 本地真浏览器回归套件

涉及真实 Chrome、真实扩展、CDP 与并发隔离的套件同样在本仓库中（npm 发包时通过 `package.json` 的 `files` 排除，不打进 npm tarball）：

```bash
npm run e2e:browser      # 真浏览器端到端回归（自带零依赖本地测试站 scripts/fixture-server.mjs）
npm run e2e:concurrency  # 模式 / 实例 / 会话 / 标签页四层并发隔离
npm run e2e:mcp-sdk      # 官方 MCP SDK 真实互操作测试
npm run verify           # 实机活链路冒烟验证
npm run verify:network   # 抓包与响应体/原始头专项验证
npm run verify:real-sites # 真实站点回归抽检
npm run bench:read-page  # read_page 延迟与体积基准
```

它们依赖本机真实 Chrome 与图形桌面，不放进 GitHub Actions（避免共享 runner 偶发红灯稀释 CI 信号）。凡改动工具层、传输层或扩展，合入前须在本地跑通相关真浏览器套件（核心交互改动建议 `e2e:browser` 连跑 3 轮全绿）。

### 3. 扩展打包脚本

```bash
npm run pack-store            # 产出 Chrome 商店上传包 dist/agent-in-chrome-store.zip（自动去除 manifest.json 的 key 字段）
node scripts/pack-crx.mjs     # 打本地签名 CRX（私钥查找顺序：STAGEFINCH_EXT_KEY → ~/.config/stagefinch/ext-key.pem → 仓库根目录 ext-key.pem）
```

### PR 的门槛

**`npm test` 与 `npm run check:privacy` 必须全绿。** 若改动涉及工具层 / 传输层 / 扩展，请在 PR 说明中附上本地真浏览器回归结果（或如实写明未测范围）。

### 你能做的三件事

1. **提 issue，带复现步骤。** 一个稳定可复现的场景，价值远高于凭空猜测的补丁。
2. **小改动 PR**：文案、报错信息、文档、明确的单点 bug 修复。修 bug 请先补一条在旧代码上会红的测试。
3. **大改动先开 issue 讨论。** 项目里有很多写法是绕过真实浏览器或平台边界的（见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) 与下文），看似可简化的代码往往对应一条实测坑。

### 提 issue 要带什么

- **版本号**：扩展弹窗顶部显示，或让 agent 调一次 `browser_status`
- **模式**：桌面模式（扩展 + native messaging）还是 CLI / headless 模式
- **客户端**：Claude Code / Cursor / Codex / 桌面客户端 / 其他
- **复现步骤**，以及预期行为与实际行为
- 如果是「工具报成功但页面没反应」这一类，**请附上页面的实际状态**

## 尤其警惕「静默做错事」

这个项目出现过「工具报告成功，实际什么也没发生 / 做错了对象」的严重故障：

- 后台标签页点击返回成功，页面毫无反应
- 遮挡元素点击返回成功，实际打在遮罩上

因为 Stagefinch 带着用户的真实登录态操作真实站点，**凡是你实现的操作，都要能验证它真的生效了；验证不了就报错，绝不假装成功。**

## 环境地雷（都已修复，改动时别踩回去）

### macOS TCC：运行时不能放在 `~/Documents`

TCC 会阻止 GUI 应用（Chrome、agent 桌面客户端）读取 `~/Documents` 下的文件。
所以 `scripts/install.mjs` 会把运行时**同步到 `~/.agent-in-chrome/agent-in-chrome/`**，
native host 清单和 MCP 注册都指向那里，不指向源码目录。

**改完源码必须跑 `node scripts/install.mjs` 同步过去**，否则本机测的仍是旧代码。

### GUI 应用的 PATH 里没有你的 node

Chrome 和 agent 桌面客户端的 PATH 不经过 `.zshrc`，nvm/homebrew 的 node 找不到。
安装时会生成 launcher 脚本固化 `node` 的**绝对路径**，切勿改成依赖 `PATH` 的 `#!/usr/bin/env node`。

### sw.js 用了新的 `chrome.*`，CLI 模式会当场死在启动路径上

工具层跑在两套 `chrome.*` 上：桌面模式由 Chrome 提供，CLI/headless 模式由 `mcp/cdp/chrome-shim.mjs` 提供。`extension/sw.js` 在模块顶层注册事件监听，缺任何一个 API 都会让 CLI 模式在 `import` 阶段崩溃。**在 sw.js 里新用 `chrome.*` API 时必须同步补齐 shim。**

### shim 的内部表：建了就要有对应的删

`mcp/cdp/chrome-shim.mjs` 里按 `sessionId` / `frameId` / `tabId` 维护的表必须在关闭/销毁时清理并纳入 `shim.stats()`，`npm test` 断言跑完一轮后所有表回到零。

### MV3 service worker 随时会被回收

回收后内存状态全丢，跨调用状态必须落在 `chrome.storage.session`（调用前 `ensureRestored()`，修改后 `persist()`）。

### 后台标签页与焦点模拟

`Emulation.setFocusEmulationEnabled({ enabled: true })` 仅在真正下发输入时按需开启，绝不挪回 `attach` 或只读路径，以免提前触发密码管理器浮层（详见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)）。产品承诺全程后台不抢用户前台。

### CDP 响应体与网络原始头

- XHR/Fetch 响应体在 `Network.loadingFinished` 时主动抓取保存，避免 CDP 缓冲区 LRU 淘汰；
- `Network.responseReceived` 经过浏览器过滤，原始头只在 `Network.responseReceivedExtraInfo` 事件里且与前者到达顺序无保证，双向缓冲并按 `headersSource` 如实上报。

## 项目约定

### 改动之后

```bash
node --check <改过的文件>             # 语法检查
node scripts/install.mjs              # 同步运行时到 ~/.agent-in-chrome
npm test                              # 无浏览器全部 12 套件
npm run check:privacy                 # 隐私、版本与链接完整性闸
```

改了 `extension/` 下代码后需重载扩展：点击扩展弹窗里的「重载扩展」按钮，或设置 `AGENT_IN_CHROME_DEV=1` 后调用 `browser_reload_extension`。验证 CLI 模式链路可运行 `node scripts/cli-browser.mjs`。

### 新增工具

新增工具须同步登记四处：

- `extension/sw.js` 的 `TOOLS`（处理器）
- `mcp/server.mjs` / `mcp/tools-schema.mjs` 的工具定义（`inputSchema` 与面向模型的 `description`）
- `TOOL_ANNOTATIONS`（四个布尔 hint 及理由，`scripts/test-protocol.mjs` 硬校验）
- `mcp/tool-tiers.mjs` 的档位登记

仅面向开发者的工具放进 `DEV_TOOLS`（`AGENT_IN_CHROME_DEV=1` 才注册），不占用普通会话的系统提示预算。

### 版本号：六处必须一致

发版或修改 `extension/` 升版本时，必须同步更新以下六处：

```
extension/manifest.json
extension/sw.js
mcp/server.mjs
package.json
.claude-plugin/plugin.json
server.json（含 packages[0].version）
```

漏改任意一处，`npm test` 与 `npm run check:privacy` 均会报错。

### 注释与文案风格

- 注释写**为什么**（踩过的坑、边界与取舍），不复述代码字面逻辑。
- 面向模型的 `description` 与报错文案应指明**下一步怎么做**，而非只报失败。
- 注释与内部文档默认使用中文。

## 文件地图

目录按「**一个工具层 + 两个传输层**」组织：

```
extension/        工具层（extension/sw.js + extension/sw/*）+ 桌面模式扩展外壳
native-host/      传输层 A：桌面模式 Native Messaging + macOS 前台归还 helper
mcp/cdp/          传输层 B：CLI / headless 模式直连管道 CDP
mcp/server.mjs    MCP 协议层（全项目仅此处按 CDP_MODE 分流）
```

| 路径 | 说明 |
|---|---|
| `docs/ARCHITECTURE.md` | 架构拓扑、会话隔离、前台保护、凭据闸与不变量总览 |
| `extension/` | 工具层与 Chrome 扩展外壳（「加载已解压」指向此目录） |
| `native-host/host.mjs` | 传输层 A：Native Messaging 转发器 |
| `native-host/launcher.sh` | 安装时生成，固化 node 绝对路径，勿手改 |
| `mcp/server.mjs` | 零依赖 MCP server，两种模式共用 |
| `mcp/tool-tiers.mjs` | 工具的 `observe` / `full` 档位登记 |
| `mcp/trace.mjs` | 操作留痕：打码、摘要、环形缓冲、落盘 |
| `mcp/cdp/browser-launch.mjs` | 传输层 B：浏览器探测、启动、回收与参数管理 |
| `mcp/cdp/client.mjs` | 传输层 B：零依赖管道 CDP 客户端 |
| `mcp/cdp/chrome-shim.mjs` | 传输层 B：用 CDP 实现 `sw.js` 所需的 `chrome.*` API |
| `mcp/cdp/bridge.mjs` | 传输层 B：同进程拉起 `sw.js` 并接入模拟 native port |
| `scripts/cli-browser.mjs` | CLI 模式浏览器的启停、状态查询与自检 |
| `scripts/install.mjs` | 安装 / 自检 / 卸载 |
| `scripts/borrow-login.mjs` | 按域把登录态借给 CLI 隔离 profile |
| `scripts/pack-store.mjs` | 生成无 `key` 字段的 Chrome 商店上传包 |
| `scripts/pack-crx.mjs` | 使用本地 `ext-key.pem` 打包签名 CRX3 |
| `scripts/zip.mjs` | 跨平台目录打 zip 工具（`pack-store` 与 `pack-crx` 共用） |
| `scripts/guard-publish.mjs` | `prepublishOnly` / `check:privacy` 版本、隐私与链接完整性闸 |
| `.ext-id.txt` | 允许连接 native host 的扩展 ID 清单（开发版 + 商店版） |

## PR 约定

- 一个 PR 解决一件事，说清**为什么**以及复现场景。
- **未验证的部分如实列出**，不要把未实跑的路径写成已验证。
