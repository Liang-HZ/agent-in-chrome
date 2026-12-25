# Stagefinch 架构与核心不变量

本文面向贡献者与维护者，总结 Stagefinch 的分层架构、多会话隔离与前台保护机制、凭据边界、CLI 管道 CDP 模式及不可破坏的工程不变量。安装与日常用法见 [README.md](../README.md)，CLI / headless 模式详见 [CLI.md](CLI.md)，贡献流程与测试分层见 [CONTRIBUTING.md](../CONTRIBUTING.md)。

---

## 1. 总体拓扑：一个工具层 + 两个传输层

Stagefinch 在桌面模式与 CLI / headless 模式下运行**同一份工具层**，仅通过传输层适配两种宿主环境：

```
桌面模式（复用用户已登录的真实 Chrome）：
  AI 客户端 ──(MCP over stdio)──► mcp/server.mjs
    ──(Unix socket / Windows named pipe，一主多从)──► native-host/host.mjs
    ──(Chrome Native Messaging，4 字节长度前缀 + JSON)──► extension/sw.js (MV3 SW)
    ──(chrome.debugger / CDP 1.3)──► 用户真实 Chrome 标签页

CLI / Headless 模式（直连独立或受管浏览器）：
  AI 客户端 ──(MCP over stdio)──► mcp/server.mjs (CDP_MODE)
    ──(同进程静态/动态 import)──► mcp/cdp/bridge.mjs + mcp/cdp/chrome-shim.mjs
    ──(直连 CDP 管道 --remote-debugging-pipe)──► Chrome / Chromium
```

### 架构硬不变量

1. **单一分流点**：全项目仅在 `mcp/server.mjs` 一处按 `CDP_MODE` 分流传输层；全部浏览器工具逻辑收敛在 `extension/sw.js` 及其子模块 `extension/sw/` 中。
2. **唯一有意例外**：`extension/sw.js` 中的凭据借出闸（`cookieLoanGate`）按 `runtime.id === "aic-cli"` 识别 CLI / headless 模式并放行（该模式不存在扩展弹窗可供人工点选确认）；判据的失败方向是「无法识别即当真扩展 = 拒绝」。
3. **双套 `chrome.*` 同步契约**：`extension/sw.js` 在模块顶层注册事件监听。只要工具层新用了一个 `chrome.*` API，就必须在 `mcp/cdp/chrome-shim.mjs` 中同步补齐（哪怕空实现），否则 CLI 模式会在 `import` 阶段直接崩溃。
4. **shim 内存表零泄漏不变量**：`mcp/cdp/chrome-shim.mjs` 中所有按 `tabId` / `sessionId` / `frameId` 维护的内部表都必须有对应清理路径并暴露在 `shim.stats()` 中，`npm test` 断言跑完一轮后所有表回到零。
5. **stdout 协议纯洁性**：CLI 模式把完整工具层 `import` 进 MCP JSON-RPC 进程，所有日志与诊断输出必须走 `stderr`，严禁向 `stdout` 写入非 JSON-RPC 内容。

---

## 2. 多会话传输、会话隔离与标签组模型

多会话由**传输层复用**与**状态层隔离**两件正交机制共同保证：

### 2.1 一主多从本地桥接（`mcp/bridge-owner-peer.mjs`）

Chrome 每次 `connectNative()` 都会拉起短命的 `native-host/host.mjs` 进程，MV3 Service Worker 空闲回收时 host 收到 EOF 立即退出，无法承载会话状态。因此由常驻的 `mcp/server.mjs` 持有桥接与会话路由：

- 多个 MCP server 进程通过本地 Unix socket（`~/.stagefinch/bridge.sock`）或 Windows named pipe（`\\.\pipe\stagefinch-<sha1-16>`）竞争成为主节点（owner），其余进程作为从节点（peer）经主节点透传请求并原样透传 `session` 与 `agent` 身份元数据。
- 连接握手采用基于本地令牌（`mcp/token.mjs`）的质询-应答协议（fail-closed），并支持版本感知的平滑让位：升级后新版本 server 启动时可安全接替老主节点，避免老主吞帧。

### 2.2 标签页归属、宽度预算与认领账本（`extension/sw/tabs-and-groups.js`、`extension/sw/state.js`）

- **会话隔离**：每个会话拥有独立持有的标签页集合与专属标签组（自动分配颜色、默认折叠并靠右停放，不打乱用户主标签条的 `Cmd+1..8` 肌肉记忆）。`tabOwner` 阻止其他会话接管正在使用的标签页。
- **状态色 + 动态标题预算**：标签组颜色承载状态（失败红、`attention` 琥珀、休眠灰、正常为会话色），标题只放纯任务名，按当前 agent 组数分档收缩（≤2 组全称、3–5 组 4 字、≥6 组单首字），扩展弹窗内始终显示完整任务名与会话身份。
- **确定性认领账本（绝不按 URL 猜测）**：判断标签组是否属于 Stagefinch 仅依赖三条确定性账本，宁可漏认也不误关用户自己的标签页：

| 账本来源 | 存储位置 | 存活范围 | 说明 |
|---|---|---|---|
| 组账本 `aic-our-group-<groupId>` | `chrome.storage.local` | 跨扩展重载与 SW 回收 | 建组写入，`tabGroups.onRemoved` 删除 |
| 页账本 `aic-our-<tabId>` | `chrome.storage.local` | 跨扩展重载与 SW 回收 | 开页写入，`tabs.onRemoved` 删除 |
| agent 专属窗口锚点页 | `extension/agent-window.html` | 跨浏览器重启（会话恢复） | 凭扩展源前缀核对，扩展重载后自愈并去重 |

SW 冷启动后异步执行 `pruneLedgers()` 与孤儿清理，确保家务绝不阻塞首次工具调用。

### 2.3 孤儿组解散、休眠回收与任务级 `close_all`

Chrome 会在关闭窗口时自动永久保存尚未解散的标签组到书签栏，且不提供扩展 API 列举或删除保存组。因此组生命周期必须短于窗口：

1. **会话结束与休眠**：MCP server 退出时发送 `{ type: "session-end", session }` 帧，扩展将对应组置为休眠灰并记录 `dormantAt`，**不立即关页**（兼容客户端闲置回收后重启 server 重新认领）。休眠满 15 分钟由一次性 `chrome.alarms` 回收自开页；借来的页与休眠后用户访问过的页一律 `ungroup` 交还，永不关闭。
2. **孤儿组自动解散**：无活会话对应的遗留组在 SW 冷启动、打开弹窗及周期 alarm 时自动 `tabs.ungroup` 解散分组（保留页面不关），防止窗口关闭时产生永久保存组。
3. **默认 `close_all` 按任务收窄（`extension/sw/tools-tabs.js`）**：共用同一 MCP 进程的桌面客户端会让多轮对话落入同一 `sid`。每张页在 `holdTab()` 时钉死开页瞬间的 `openedAs` 任务名；`browser_close_all` 默认 `scope: "task"`，清单混杂多个任务名时不猜测、不误关，直接返回按任务名分组的清单供调用方显式指定。

### 2.4 客户端锚定 `SESSION_ID` 与四段身份取证

- **锚定真实客户端（`mcp/session-id.mjs`）**：遍历父进程链时跳过仅负责拉起我们的启动器包装进程（同时保留带 `--mcp-config` 的引擎进程），支持同客户端多对话多槽位，以及客户端重启后基于无 PID 指纹（工作区 + 品牌 + 形态，24 小时内且原占用者已退出）继承旧 `SESSION_ID`。
- **四段身份（`mcp/agent-identity.mjs`、`mcp/proc-win.mjs`）**：按「品牌 · 形态 · 工作区 · 会话名」四段展示。严格遵循「**协议级 `params._meta` 优先，本机确定性取证兜底，绝不写硬编码猜测映射表**」——宁可留空也不显示错误身份。
- **桌面端连接器去重（`scripts/agents.mjs`）**：Claude Desktop 的本地连接器与 Claude Code 的 user scope 注册（`~/.claude.json`）同名；当 user scope 已注册时安装器自动摘除桌面端重复条目，避免抢占工具命名空间导致多会话串台。

### 2.5 多 Chrome 配置文件复用与边界限定（Multi-Profile Multiplexing）

同一台机器上同时打开多个桌面 Chrome 配置文件时，每个配置文件各自拉起一个 `native-host/host.mjs` 连接到同一个本地桥接主节点。架构通过**多宿主映射 + 双令牌防碰撞 + 边界限定 `tabId` + 确定性失败关闭路由**实现零互踢、零串号并发：

- **多宿主并发注册（`mcp/bridge-owner-peer.mjs`、`native-host/host.mjs`）**：主节点用 `hosts: Map<profileId, HostEntry>` 取代单槽 `hostConn`（连接上限 128）。无 `profileId` 的初始连接先暂存于 `anon:<connId>`，收到扩展 `hello` 后按身份晋升；老版本扩展（不带 `profileId`）单独落入 `"legacy"` 槽位，仅互替 `"legacy"`，绝不踢掉现代 `p_*` 配置。单配置断线时 `gone()` 只立即失败该配置名下的在途 `pending`/`forwarded` 调用，不再拖入 60s 超时或波及其他在线配置；`session-end` / `agent-update` 仅发往曾服务该 `sid` 的配置，`cancel` 精准投递到该次调用所属 `hostConn`。
- **双令牌身份与克隆目录自愈（`extension/sw.js`、`extension/sw/state.js`）**：每个 Chrome 配置在严格按目录隔离的 `chrome.storage.local` 持久化稳定 `aic-profile-id`（`p_<8hex>`，绝不写 `chrome.storage.sync`，避免同 Google 账号多机/多配置撞号），同时在 `chrome.storage.session` 持有本次运行期 `aic-runtime-id`（跨 30s SW 回收保留、重载/重启刷新）。同 `profileId` 再连时：同 `runtimeId` 直接平滑替换；不同 `runtimeId` 且旧连接仍开启时主节点发 300ms `host-ping` 探活——旧连接已死则替换，若旧连接仍存活（磁盘克隆的 profile 目录同时打开），主节点向新连入者下发 `profile-id-conflict` 与建议新 ID，新连入者原地轮换 `aic-profile-id` 并重连，彻底消除互踢震荡。
- **混合边界限定 `tabId`（Hybrid Boundary Qualification）**：扩展内部始终使用原生整数 `tabId`；单配置在线或 `CDP_MODE` 下对外保持原生整数 `tabId`（并登记 `ownedNumericTabs` 保障 `1 → 2` 热接入不断链）；2 个及以上配置在线时，桥接主节点在出站边界统一将结果中的 `tabId` 字段限定为 `"<profileId>:<numTabId>"`（如 `"p_a1b2c3d4:42"`），入站时剥离前缀还原整数路由到对应宿主。12 个入口/会话级工具接受可选 `profile` 参数，其余标签页动作工具直接由复合 `tabId` 自路由，不膨胀工具 schema。
- **确定性失败关闭路由与 `chromeProfiles` 真源（`mcp/config.mjs`、`mcp/server.mjs`）**：共享配置真源位于 `~/.stagefinch/config.json` 顶层 `chromeProfiles: { defaultId, shareHostHints, profiles: { [id]: { label, note } } }`（原子写 `0600`，`fs.watch` 热感知，与 `tools.profile` 档位字段完全分离）。路由严格按 8 级确定性优先级判定（复合 `tabId` → 显式 `args.profile` → 客户端环境变量 `STAGEFINCH_CHROME_PROFILE` → 已有 `ownedNumericTabs` → 会话粘性绑定 `sessionBindings` → `chromeProfiles.defaultId` → 单配置快速路径 → 多配置未决），**代码层零关键词/域名语义猜测**：配置了 `defaultId` 但该配置离线时严格失败关闭（`DEFAULT_PROFILE_OFFLINE`，即使仅剩 1 个其他配置在线）；目标配置断线报 `PROFILE_OFFLINE`；多配置未决除 `browser_status` 聚合返回全部在线候选外一律报 `PROFILE_AMBIGUOUS`。`browser_batch` 将 `profile` 加入 `NO_PLACEHOLDER_ARGS`（禁止被页面输出占位符注入跨号切换），同时将顶层 `profile` 向下透传到子步骤。
- **集群状态反向推送与只读诊断通道**：主节点监听 `config.json` 与各宿主 `profile-state` 变更，经 100ms 防抖向所有在线宿主与从节点广播 `cluster-state`（包含 `ownerPid`、`ownerVersion`、`defaultProfileId`、`defaultOnline`、`offlineDefault`、`shareHostHints` 与各在线配置元数据），支撑任意配置弹窗实时展示全局在线配置与一键切换默认配置；同时开放经令牌 HMAC 鉴权的只读 `role: "diag"` 握手，供 `npx stagefinch check` 在 agent 运行期间直接拉取集群快照并退出。

---

## 3. 前台保护（全程后台，不抢用户前台）

- **按需开启焦点模拟**：`Emulation.setFocusEmulationEnabled({ enabled: true })` 仅在真正下发输入动作（`click` / `hover` / `type` / `press_key` / `scroll`）时按需开启，绝不在 `attach` 或只读路径（`read_page` / `find` / `eval` / `network` / `screenshot`）开启，防止把密码管理器等第三方扩展的自动填充浮层招进页面。
- **专属窗口只最大化、绝不原生全屏**：可选的 agent 专属窗口（`sepWin` 偏好）在自动路径上仅静默执行 `windows.update({ state: "maximized" })`，严禁调用 `state: "fullscreen"`（macOS 原生全屏会创建新 Space 并强制切走用户画面）。
- **自开页因果认领与同窗归还（`extension/sw/cdp-core.js`）**：对 `target=_blank`、`window.open`、表单提交及中键 / Cmd+左键引出的新页，扩展在动作因果窗内认领并立即附加调试器，`restoreForeground()` 将 Chrome 内部活动页与同 Space 窗口焦点当场还回。
- **macOS 本机侧因果前台归还（`mcp/foreground-guard.mjs` + `native-host/mac-foreground/stagefinch-fg.swift`）**：Chromium 浏览器进程对页面自开新页会无条件将整个 Chrome app 提到前台，扩展层与 CDP 均无法拦截。macOS 上采用双信号因果链：
  1. `callBrowser()` 下发前向 `stagefinch-fg` 发送 `arm` 记录当前前台 app（若当前已在有效期内且存在未确认的抢前台事件，仅延长窗口而不覆盖原 `armBase`/`stealer`，防止多配置并发调用竞态吞掉归还目标）；
  2. 仅当扩展凭因果认领新页并回传 `foreground-restore`（触发 `confirm`）且当前前台仍为抢走焦点的 app 时，才将焦点还给原 app。
  - 全链路不硬编码浏览器名单，失败方向为「宁可不还、绝不硬拽」；已知边界是用户停在 macOS 原生全屏 Space 时，系统激活回原 app 不会回滚 Space 切换。

---

## 4. 凭据边界、脱敏与工具档位

| 防线 | 所在层 | 职责与失败方向 |
|---|---|---|
| 两道凭据导出闸 | `extension/sw/cookie-gate.js` + `mcp/secret-gates.mjs` + `mcp/file-guards.mjs` | 导出 Cookie 须先经扩展侧人工确认（CLI 隔离模式除外），落盘前校验目录隔离与 `0700` 权限，任一失败即拒绝 |
| 敏感字段默认打码 | `extension/sw/network-and-redact.js` + `mcp/secret-shape.mjs` + `mcp/trace.mjs` | 密码/敏感输入框仅报字符数；网络体、WebSocket 帧与留痕默认脱敏，仅显式 `revealSecrets: true` 且档位放行时回传原文 |
| 两档工具面（`observe ⊂ full`） | `mcp/config.mjs` + `mcp/tool-tiers.mjs` | 配置文件 `~/.stagefinch/config.json` 为真源；老名 `readonly` / `standard` 分别迁至 `observe` / `full`（不静默削权），无效值 fail-closed 落到最严档；含参数级提档（`observe` 禁止 `revealSecrets` 与 `wait_for.js`） |
| 协议元数据与体积预算 | `mcp/server.mjs` + `mcp/tools-schema.mjs` | 每个工具显式声明四布尔 `TOOL_ANNOTATIONS`；`scripts/test-config.mjs` 守卫 38 个工具上限、`tools/list` 文案（23 KiB）、annotations（4 KiB）与总字节（27,000 B）常驻预算 |

> 工具档位是面向模型与用户的**产品面裁剪**，不能替代令牌握手与扩展侧 `cookieLoanGate` 的授权边界。

---

## 5. CLI / Headless 管道 CDP 与登录态借用

- **无端口管道传输（`mcp/cdp/client.mjs`、`mcp/cdp/browser-launch.mjs`）**：CLI 模式默认通过 `--remote-debugging-pipe`（FD 3/4）通信，不在本机监听任何调试 TCP 端口；自启浏览器均带 `--stagefinch-owner=<pid>` 标记（孤儿清扫同时兼容旧标记 `--aic-owner`），供异常退出后的孤儿清扫精准识别。
- **无重启换核（`mcp/cdp/bridge.mjs`）**：CLI 浏览器意外退出时原地重启浏览器并复位 shim 状态，上层 MCP 会话不断线。
- **按域借用登录态（`scripts/borrow-login.mjs`）**：按域名把登录态拷贝至 CLI 隔离 profile 并记账，归还时按账本逐条撤销，绝不清空整库。

---

## 6. 可操作性验证、页面交互与恢复机制

- **绝不静默做错事（`extension/sw/tools-act.js`、`extension/sw/geometry-and-hit.js`）**：`click` / `type` / `set` 在下发前检查可见性与遮挡，下发后核验页面真实事件命中与焦点落点；验证不通过即明确报错，绝不返回假成功。
- **第三方扩展冲突与后台冻结恢复**：密码管理器浮层会导致 Chrome 整页拒绝附加调试器，工具层提供明确分型与自愈路径；长求值期间通过周期 `Page.setWebLifecycleState:active` 唤醒后台冻结页而非滥开焦点模拟；`browser_emulate({ reset: true })` 清除视口覆盖后以极小 `Page.captureScreenshot` 逼出合成帧完成 relayout（`extension/sw/emulation.js`）。
- **网络响应体与原始头（`extension/sw/network-and-redact.js`）**：XHR/Fetch 响应体在 `Network.loadingFinished` 主动抓取以防 CDP LRU 淘汰；`responseReceived` 与 `responseReceivedExtraInfo` 乱序到达，双向缓冲并按 `headersSource` 如实上报。
- **低成本浮层发现与 MV3 持久化**：`activeDialog`（`extension/sw/dialogs-and-settle.js`）先以 `DOM.performSearch` + `Accessibility.getPartialAXTree` 低成本定位，候选超限或回包异常时透明回退整树；跨调用状态存入 `chrome.storage.session`，每次调用前 `ensureRestored()`、写后 `persist()`。

---

## 7. 核心标识、升级兼容与版本号铁律

- **对外与落盘标识（纯 Stagefinch，全新安装零旧名残留）**：
  - 品牌 `Stagefinch`、官网 `https://stagefinch.dev`、仓库 `Liang-HZ/stagefinch`、npm 包 `stagefinch`、Official MCP Registry `io.github.Liang-HZ/stagefinch`；
  - 本地数据目录：`~/.stagefinch`（运行时同步至 `~/.stagefinch/runtime/`，CLI 隔离 profile 位于 `~/.stagefinch/cli-profile/`，绕开 macOS TCC 对 `~/Documents` 等受保护目录的拦截，并在 launcher 中固化 `node` 绝对路径）；
  - Chrome Native Messaging Host：`dev.stagefinch.host`（全新安装仅写入 `dev.stagefinch.host.json`；存量升级自动迁移 `~/.agent-in-chrome/` 数据与客户端配置，并在扩展尚未更新到新版期间平滑兼容旧清单 `org.liangai.agent_in_chrome`）；
  - 客户端 MCP 注册键统一为 `stagefinch`，通过 `scripts/agents.mjs` 的 `OUR_NAMES` 自动迁移清理历史旧键；环境变量主前缀统一为 `STAGEFINCH_*`（静默兼容旧前缀 `AGENT_IN_CHROME_*`；其中 `STAGEFINCH_CHROME_PROFILE` 用于桌面多配置客户端绑定，`STAGEFINCH_PROFILE` 专用于 CLI / headless 模式的独立 `--user-data-dir`）。
- **不可变外部 ID 与内部兼容常量**：
  - Chrome 应用商店扩展 ID：`menddiogpdbejmgoeikokenecambioml`（`.ext-id.txt` 枚举开发版 `eknmigackgheebnojadpjepdoebpfnil` 与商店版 ID），严禁更改；
  - `chrome.storage.local` 键（`aic-cookie-grant-*`、`aic-our-*`、`aic-our-group-*`、`aic-agent-window`、`aic-profile-id`、`aic-profile-meta`）、`chrome.storage.session` 的 `aic-runtime-id`、页面注入标记及桥接 `handshakeProof` v1 线协议串作为内部非落盘兼容常量保留，避免破坏已装扩展的授权与混合版本握手。
- **六处版本号强一致**：`extension/manifest.json`、`extension/sw.js`、`mcp/server.mjs`、`package.json`、`.claude-plugin/plugin.json`、`server.json`（含 `packages[0].version`），由 `scripts/test-sw.mjs` 与 `scripts/guard-publish.mjs` 共同强制校验。

---

## 8. 目录地图

| 路径 | 职责 |
|---|---|
| `extension/` | MV3 工具层（`extension/sw.js` + `extension/sw/*`）与扩展 UI（弹窗、欢迎页、属性页、锚点页） |
| `native-host/` | 传输层 A：Native Messaging 转发器（`native-host/host.mjs`）与 macOS 前台归还 helper（`native-host/mac-foreground/`） |
| `mcp/` | 零依赖 MCP 协议层（`mcp/server.mjs`）、配置/档位/脱敏/留痕/身份取证，以及传输层 B（`mcp/cdp/`） |
| `bin/` | CLI 入口（`bin/stagefinch.mjs`，映射 `stagefinch` 命令） |
| `scripts/` | 安装/自检/卸载、Agent 配置管理、CRX/商店打包、发布闸、无浏览器测试与本地真浏览器回归套件 |
| `skills/`、`commands/` | 面向 AI 客户端的 Stagefinch 使用与安装技能及斜杠命令 |
| `docs/` | 架构文档、CLI 模式说明、客户端兼容矩阵与竞品对比 |
