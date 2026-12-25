# 标签页与会话

## 组名是用户唯一看得见的字

同会话开的页自动进同一个标签组;组是折叠的、钉在标签条最右,用户只看到一个胶囊,上面是状态标记 + 任务名。任务名要说人话("Cloudflare 域名检查",不是 "task-3")。

## 用户已经开着那个页面

"打开我的 X 页面看看 Y" = 让你去看 X,不是征用他那张:`browser_tabs_list` 拿 URL,`browser_new_tab` 开自己的一张——登录态是浏览器级的,新页照样已登录。

真接管时(用户明说,或页上确有填了一半、重开就没了的东西),接管的页会被收进本会话的组,`browser_tab_release` 时移出还回原处。

## 页面自己开出来的新页

在你的页上点了 `target=_blank` 链接、或者页面自己 `window.open`(OAuth 弹窗之类),开出来的新页**一出生就归你**:进本会话的持有清单、进角标计数、带上接管遮蔽,收尾时 `browser_close_all` 把它当你自己开的页关掉。

`browser_click` 与 `browser_set({ submit })` 会直接返回因果新开的标签页数组 `openedTabs: [{ tabId, url, title }]`。拿到后直接一步接管并读取新页,无需再调 `tabs_list` 或 `browser_status`:

```
browser_tab_use { tabId: openedTabs[0].tabId, snapshot: "compact" }
```

只有在非点击触发的异步弹窗、或忘记了已有 `tabId` 时,才用 `browser_status` 兜底查看持有清单。

新页出生的那一瞬间 Chrome 会把它放到前台(你的点击算用户手势),扩展当场就把用户原来那张活动页换回去,几十毫秒的事——**你不用为此做任何事,也别自己去 activate 任何页**。用户在别的 app 时 Chrome 仍会被提到前面,那一格扩展兜不住。

## 开页速度与收尾

- 广告/tracker 较重的站点用 `browser_new_tab` / `browser_navigate` 时传 `waitUntil: "domcontentloaded"`（或 `"commit"`）+ 可选 `settleMs` 与 `snapshot: "compact"`:跳过等待全部慢图片与统计脚本（`load`），立即拿回已水合的紧凑快照。
- `browser_close_all` 对待关/待还页走 O(1) 并行收尾（`detach({ closing: true })` + 批量 `ungroup`/`remove`），多页任务收工无须逐个关。

## 多 Chrome 配置文件（多账号并行与选型）

桌面模式下多个 Chrome 配置文件（如工作账号 + 个人账号）可以同时在线连接同一个本地桥接主节点，互不踢线、互不串号。

### 统一 `profiles[]` 模型与边界限定

`browser_status` 始终返回 `profiles[]`、`defaultProfileId`、`defaultOnline`、`offlineDefault` 与 `activeProfile`，不会因为未选定配置文件而报错：

- **单配置在线（且未遇到离线默认冲突）**：零额外参数，沿用原生整数 `tabId`（如 `42`），响应不带 `openHosts`，体验与单配置时代完全一致。
- **2 个及以上配置在线**：桥接边界自动把所有返回里的 `tabId` 限定为复合句柄 `"<profileId>:<numTabId>"`（如 `"p_a1b2c3d4:42"`），彻底杜绝跨配置同号 `tabId` 碰撞。
  - 12 个入口/会话级工具接受可选 `profile` 参数（传 `profileId` 或大小写不敏感的唯一 `label`）：`browser_status`、`browser_tabs_list`、`browser_new_tab`、`browser_tab_use`、`browser_navigate`、`browser_close_all`、`browser_tab_release`、`browser_set_label`、`browser_set_task_state`、`browser_batch`、`browser_cookies_export`、`browser_cookies_import`。
  - 其余 26 个标签页动作/读页/抓包工具直接凭复合 `tabId` 自动路由到对应配置文件，无需重复传 `profile`。

### 客观身份线索（代码不猜语义，智能按事实决策）

桥接只提供客观事实，不做任何关键词/域名分类猜测：

- `profileId`：稳定路由 ID（如 `p_a1b2c3d4`）。
- `label` / `note`：用户在扩展弹窗中填写的配置名称与用途备注（真源在 `~/.stagefinch/config.json` 的 `chromeProfiles`）。
- `isDefault`：是否为全局默认配置。
- `activeSessions`、`openTabCount`、`browser`、`version`：当前活跃会话数、已开页数、浏览器与扩展版本。
- `openHosts`：仅在 **2 个及以上配置同时在线**且未关闭 `chromeProfiles.shareHostHints` 时附带，仅含前 6 个 `http(s)` 主机名与页数（零路径、零查询参数、零页面标题、零内部页，并记入 `_fromPage` 溯源），用于未命名配置也能让 AI 与用户一眼辨认窗口。用户可随时在扩展弹窗「偏好」或 `config.json` 中关闭。

### 何时直接定向 vs 何时先问用户

- **直接定向（不打扰用户）**：
  - 仅 1 个配置在线且无离线默认冲突；
  - 用户指令与某一在线配置的 `label` / `note` / `openHosts` 唯一明确对应；
  - 任务无冲突线索且已设默认配置当前在线。
- **必须先列候选问用户（宁问不猜）**：
  - 2 个及以上配置均未命名或无法凭客观线索唯一确定；
  - 涉及**不可逆或账号敏感操作**（发消息、下单支付、改账号设置、导出 Cookie、跨账号提交），且多个在线配置均可能承接该站点（如工作号与个人号都登着 GitHub / Google）。
  - 提问时给出带编号的客观候选清单（含 `label`/`profileId`、`note`、`isDefault`、`openHosts` 摘要、`activeSessions`），说明你的判断并等待用户确认；可顺带提示用户在扩展弹窗中给配置命名或设为默认。

### 失败关闭与断线恢复

- 会话一旦绑定到某 `profileId`，目标配置关闭或断开时直接报 `PROFILE_OFFLINE`；如果已配置默认配置但该配置当前离线，即使只剩 1 个其他配置在线也严格报 `DEFAULT_PROFILE_OFFLINE`。
- **绝不静默切换配置文件**：遇断线或离线默认时，向用户明确报出离线的是哪个配置，请用户重新打开该 Chrome 配置、在弹窗更改默认，或在用户明确同意后显式传 `profile` 切换到另一在线配置。

### 三选一并发决策矩阵

| 场景需求 | 选用方式 | 隔离与适用边界 |
|---|---|---|
| 同一套真实登录态下并行开多页 / 调研比对 | **同配置多标签页 / subagent** | 共享同一 Chrome 配置的 Cookie 与登录态；按 `sid` / `tabId` 与标签组隔离 |
| 同时需要多个真实已登录账号并行（工作号 + 个人号、管理员 + 普通成员对照） | **跨 Chrome 配置文件并行** | 多个桌面 Chrome 配置同时在线；按 `profile` / 复合 `tabId` 路由，标签组与凭据借出闸严格按配置隔离 |
| 无人值守批量抓取、CI、干净匿名环境、多 worker 并发池 | **CLI / Headless 模式**（`STAGEFINCH_LAUNCH=1`） | 独立 `--user-data-dir` 与哈希 socket，不碰桌面浏览器；需要登录态时按域 `stagefinch borrow-login` |

### 区分两个环境变量（切勿混用）

- **`STAGEFINCH_CHROME_PROFILE`**：桌面插件模式专用，把某个 MCP 客户端进程固定绑定到指定 Chrome 配置文件（传 `profileId` 或唯一 `label`；离线即失败关闭）。
- **`STAGEFINCH_PROFILE`**：CLI / Headless 模式（`STAGEFINCH_LAUNCH=1`）专用，指定独立浏览器的 `--user-data-dir` 目录路径并派生独立 CLI socket。

## subagent 并发

server 按每次调用的 `_meta.session_id` 派生会话身份,主会话与各 subagent 互不相同,每个 agent 自动拥有独立会话。

- subagent 自己 `new_tab`、自己操作、不用传 `tabId`,天然不串页。
- 主会话开的页 subagent 用不了(报错即隔离生效)。
- 走的哪条路看 `browser_status` 的 `sessionOrigin`。客户端不在 `_meta` 里带 `session_id` 时回落成"一个 MCP 进程一个会话",并行 agent 只剩 `tabId` 一道隔离。

## 另起浏览器实例时搬登录态(CLI / headless)

同一个浏览器上的多个会话共享登录态,不需要搬。只有**真的另起一个实例**才需要:Chrome 不许两实例共用 profile,新实例没有任何登录态。

- 新实例给一个 `STAGEFINCH_PROFILE`（仅 CLI 模式用，切勿与桌面多配置固定环境变量 `STAGEFINCH_CHROME_PROFILE` 混淆；0.39.0 起 socket 自动错开，更早版本还要手配不同的 `STAGEFINCH_SOCK`）。批量部署见仓库 `docs/CLI.md`。
- `browser_cookies_export` 的产物等价于完整会话凭据:只让 0600 文件的路径过手,别读进上下文、别贴聊天、别提交仓库。`cookies` 数组参数只留给"数组本来就在上下文里"的少数场合。
