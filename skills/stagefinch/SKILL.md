---
name: stagefinch
description: 用 browser_* 工具驱动用户自己的 Chrome（复用登录态）：开页读页、填表点按钮、抓数据、看 console 与网络请求、截图验证前端改动、过点选验证码。Drive the user's real signed-in Chrome via browser_* MCP tools: inspect open tabs, read pages, click/fill forms, debug console & network requests, export cURL, take screenshots, and verify local web apps with existing login sessions. Use when the task involves "my open tab", logged-in sites (intranet, OA, email, admin dashboards), or real-browser verification; do not use for unattended scraping (use CLI/isolated browser mode instead).
---
<!-- stagefinch-managed -->

# Stagefinch

操作的是**用户本人正在用的浏览器**（支持单个或多个 Chrome 配置文件同时在线）:单配置文件默认零参数直连；多配置文件按 `profile` / 复合 `tabId` 严格隔离，绝不静默串号。你的页都在后台标签页里,没有任何工具能把页面切到前台——要他看某页,只能标 `attention` 并在对话里说清。

安全与会话的硬规则由 MCP server 在连上时注入,每个工具的参数语义与约束在它自己的描述里。本文只讲**跨工具的选型、流程和坑**。三处打架以更严格者为准。

## 选型

| 要做的事 | 用 | 而不是 |
|---|---|---|
| 多个 Chrome 配置文件在线 / 确认目标账号 | 先 `browser_status` 看 `profiles[]` 客观线索（`label`/`note`/`isDefault`/`openHosts`/`activeSessions`），明确再传 `profile` 定向，歧义或高风险先列候选问用户 | 盲猜直接开页或静默切到别的配置文件 |
| 并发形态选型（同号多页 / 多号并行 / 无人值守隔离） | 同身份用同配置多页或 subagent；不同真实登录态用跨 Chrome 配置文件并行；无人值守/CI/干净环境用 CLI 模式（`STAGEFINCH_LAUNCH=1` + `STAGEFINCH_PROFILE`） | 把不同账号混进同一配置，或把桌面 `STAGEFINCH_CHROME_PROFILE` 和 CLI `STAGEFINCH_PROFILE` 混用 |
| 已知按钮/控件的精确角色与文案 | `click` / `type` / `set` / `hover` 直接传 `{ role: "button", name: "保存" }`（精确唯一匹配，不唯一则报错） | 先单调一轮 `read_page` 拿 `ref` 再操作 |
| 知道目标局部特征（模糊文字/选择器） | `find` | `read_page`（贵一个量级） |
| 摸不清页面结构、要正文 | `read_page`（省 Token 传 `compact: true`） | 逐个 `find` 试 |
| 结构化提取列表/卡片字段（零 JS） | `read_page({ extract: { root: ".row", fields: { title: "h3@text", link: "a@href" } } })`（观察档可用，自动脱敏） | 开 `eval` 手写 `querySelectorAll().map()` |
| 只想给新元素拿号 | `refresh_refs`（或上一步动作直接带 `snapshot: "compact"` / `"refs"`） | 再单调一轮整页 `read_page` |
| 开页/导航/点击/输入/悬停/滚动/切页/等待后看页面 | 动作直接带 `snapshot: "compact"`（广告重站开页加 `waitUntil: "domcontentloaded"`） | 拆成「动作一轮 + `read_page` 一轮」 |
| 多字段填表 + 提交 | `set({ fields: [{ selector, value }, { role, name, value }], submit: { role: "button", name: "提交" }, snapshot: "compact" })` | 逐个字段调 N 轮 `set` / `type` + `click` |
| 同源带登录态请求 1~10 个接口 | `fetch`（单接口传 `url`，并发多接口传 `urls: [...]`，自带 `HttpOnly` Cookie） | `eval` 里手写 `fetch()` 或分多轮串行调 |
| 批量查看多条抓包详情 | `request_detail({ requestIds: [...] })` | 逐个 `requestId` 调多轮 |
| 复杂页内投影、读尾部正文 | 一条 `eval` 在页内算完 / `read_page` 负 `textOffset` | 逐元素读页面 |
| 知道在等什么（含等完立刻读页面） | `wait_for`（支持 `snapshot: "compact"`、`js` 返 `jsValue`、`selector` 返 `matchedText`） | `eval` 里手写 `while`/`setTimeout` 轮询 |
| 不知道在等什么 | `settleMs`（`new_tab` / `navigate` / `read_page` / `click` 均支持） | 固定 sleep（永远不用） |
| 版式、对齐、遮挡 | `screenshot` | 读文字猜 |
| 拖滑块/拖放/画布手势 | `batch` 串一列 `cdp` 的 `Input.dispatchMouseEvent` | `eval` 合成事件（`isTrusted` 假，真验证码拒） |
| 视口/暗色/限速/定位仿真 | `emulate`（回读校验实际视口，有显式 `reset`） | `cdp` 直发 `Emulation.*`（不验证、也没人还原） |
| 别的工具都不覆盖 | `cdp` | 手写 `eval` 模拟 |
| 性能 / a11y / SEO 跑分 | Bash 里 `npx lighthouse <url> --view` | 用这套工具凑一个分数 |

## 标准流程

1. **单配置直连，多配置先辨认**：只有 1 个 Chrome 配置文件在线时零额外参数直接走 `new_tab`；当任务涉及特定账号/环境或 `browser_status` 返回 `profiles.length >= 2`（或默认配置离线）时，先依据 `profiles[]` 的客观线索（`label`、`note`、`isDefault`、`openHosts`、`activeSessions`）判断——唯一明确时直接带 `profile` 定向，存在歧义或涉及不可逆/账号敏感操作（发消息、下单支付、改设置、导出 Cookie）时先列编号候选等用户确认。配置中途断开时绝不静默切换。
2. `new_tab { url, label: "任务名", waitUntil: "domcontentloaded", snapshot: "compact" }` 起手（多配置在线时带 `profile`；需等全部子资源再省去 `waitUntil`），一轮完成开页与首屏结构读取。用户说"打开我的 X 页面"= 用 `tabs_list` 拿 URL 后开自己的一张。
3. 返回里 `activeDialog` 非空就**先处理那个浮层**，底下整页多半点不动；平时不需要硬塞 `settleMs: 300~800`（带 `snapshot` 时自动按 DOM/网络反应快速沉降）。若动作后页面与上一份快照一致，`snapshot` 自动折叠为 `unchanged: true`（原有 `ref` 仍有效）。
4. 事先写得出的一串动作合成一个 `batch({ compact: true, steps: [...] })`（`compact: true` 自动折叠中间成功步骤的冗余输出，同时保留完整内存结果供后续 `{{steps[i]...}}` 占位符取值与最后一步完整快照），并在**最后一步**挂 `snapshot: "compact"`。注意：`batch` 内跨步取 `ref` 用 `find` 的 `{{steps[0].matches[0].ref}}` 或 `snapshot: "refs"` 的 `{{steps[0].snapshot.elements[0].ref}}`，或直接用 `{ role, name }` 免去先查 `ref`。遇错即停，**前面的步真做过了**，从断处接着来。
5. 多字段表单优先一轮 `set({ fields, submit, snapshot: "compact" })` 完成；点击外链/新窗口后若 `click` 返回 `openedTabs`，直接 `tab_use({ tabId: openedTabs[0].tabId, snapshot: "compact" })` 一步接管并读新页，无需再调 `tabs_list`。
6. 抓接口：先做操作，再 `network_wait` / `network`，再用 `request_detail({ requestIds })` 一次读完相关请求。
7. 收尾:结果页留给用户看,组名说清是什么;查资料/中转页 `close_all`。多步任务断了先 `trace`,不是从头再来。

## 跨工具的坑

- **别用 `eval` 绕过工具**:写 `el.value`、派发 `mouseover`、`querySelector().click()` 都不派可信事件、不触发 `:hover`、跳过校验和验命中,而且"跑成功"看不出没生效。要点用 `click`,要悬停用 `hover`,要填值用 `set`,要拖拽走 `cdp` 的配方。
- **点击/输入报错就是没做**,别当成做过了往下走。反过来,`eval` / `cdp` 报成功不代表页面收到了。
- **大结果不进上下文**:`eval` / `cdp` / `screenshot` 都能落盘,只回摘要或路径。
- **凭据默认打码**,`revealSecrets` 只在用户明确要且需要原值时用;拿到的原文会进对话记录。
- **跑分不归这套工具**:性能 / 可访问性 / SEO 的分数走 `npx lighthouse <url>`(Chrome 官方口径,一条 Bash 就跑完)。这套工具负责它进不去的那半——**要登录态的页面**、点开面板之后才出现的那一屏、以及某一个请求的头和响应体。要给登录后的页面跑分,先确认那条路真的需要 Lighthouse:多数时候要的其实是"这个接口慢在哪",`network` + `request_detail` 的 timing 直接就有。
- **subagent 有自己的会话**,用不了主会话的页(报错即隔离生效),自己 `new_tab`。

## 场景索引

按需读一份,不要一次全读:

| 场景 | 读 |
|---|---|
| **多 Chrome 配置文件选型与并发**、多标签页、subagent 并发、接管用户的页、**点跳转链接开出来的新页**、收尾、另起实例搬登录态 | [tabs-and-sessions.md](references/tabs-and-sessions.md) |
| ref 失效、元素被截断、模态浮层、iframe/shadow DOM、页面还没渲染完 | [reading-pages.md](references/reading-pages.md) |
| 点不动的报错分型、填表、悬停菜单、上传、拖拽/滑块、批量占位符与限制、**页内轮询模板** | [actions-and-waits.md](references/actions-and-waits.md) |
| 抓接口、看请求体/头/cookie、复现给后端、WebSocket、console | [network-debugging.md](references/network-debugging.md) |
| 顺序点选文字验证码(GeeTest) | [geetest-click-captcha.md](references/geetest-click-captcha.md) |
| 高德网页版路线规划：下拉建议读不到/点不中、拿 POI 权威坐标、读路线距离时长 | [amap-dir-dropdown.md](references/amap-dir-dropdown.md) |
| 任务中断、连不上、超时、各种报错 | [recovery.md](references/recovery.md) |
