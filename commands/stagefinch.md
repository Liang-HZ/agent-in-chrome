---
description: 查看 Stagefinch 的连接状态并列出可接管标签页 / Check Stagefinch bridge status and list open Chrome tabs
---

检查浏览器桥接是否正常，并把当前可接管的标签页列给用户看（按用户的语言回复）。

步骤：

1. 调用 `browser_status`。报告：桥接是否连上、当前接管了哪个标签页、共有多少个打开的标签页（若多 Chrome 配置文件在线，列出在线配置文件）。
2. 若未连上，先看 `browser_status` 返回的 `reason` 与 `nextSteps`，按顺序给出排查项，不要一次全倒出来：
   - 本机桥接是否未安装（`npx -y stagefinch@latest install --yes --no-agents`）
   - Chrome 是否在运行、`chrome://extensions` 里 "Stagefinch" 是否已启用
   - 扩展弹窗里点一下「立即重连 / Reconnect」（无需重启 Chrome）
3. 若已连上，调用 `browser_tabs_list`，用表格列出 tabId / 标题 / URL，并标出当前活动页和已接管页。
4. 结尾提示用户可以说「接管 xxx 那个标签页」或直接指定任务开始。

只做状态检查，不要自作主张接管任何标签页。
