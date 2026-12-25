// Stagefinch — 工具档位表
// 两档：observe ⊂ full。TOOL_TIER 按工具名把每个工具归档；另有两张参数级提档登记表
// （REVEAL_REQUIRES_FULL / PARAM_REQUIRES_FULL）。server 据此过滤 tools/list 与每次调用。
//
// 单独一个文件是为了能被测试 import：server.mjs 一被 import 就会去抢 socket、起桥接，
// 拿它当模块读不了。
//
// 0.40 起只有两档：observe ⊂ full。原来的三档（readonly/standard/full）砍掉了：
//   · readonly 名不副实——navigate 以用户登录身份发 GET（退订/注销/删除都可能是 GET），
//     request_detail/as_curl 还接受 revealSecrets 吐出原始 Cookie。「能看不能改」这句
//     承诺兑现不了，而一道会漏的安全边界比没有边界更糟：用户按它的承诺做决定。
//   · standard 没有可理解的定义——它是「full 减 6 个逃生舱」的残差，不是一条线，
//     且只比 full 省 18% 的 tools/list 体积，为它付出的解释成本不值。
//   · observe 省约 44%（整份 tools/list 28KB 躺在每个会话的系统提示里、每次请求重发），
//     这一档是真金白银，值得留。
//
// 归档判据只有一句话：**这个工具能不能替用户做出他没同意的事，或者交出他的凭据？**
// 能就进 full。observe 的诚实边界（写进 popup 与文档，不许出现「绝不」式承诺）：
// 读页面、截图、看网络、开自己的标签页并导航过去；不点、不填、不碰凭据——
// 但**导航本身会以用户身份发 GET 请求**，个别站点的退订/注销/删除就是 GET。
//
// **有两道参数级的闸**，缺任何一道 observe 都会和从前的 readonly 一样是假的：
//   · revealSecrets：登记在 observe 的工具（request_detail/as_curl）带上它时，
//     server 会在 observe 档拒绝（见 server.mjs 的 revealDenied）。
//   · browser_wait_for 的 js：它是页面主世界的任意求值，能点、能填、能读 cookie。
//     见下面的 PARAM_REQUIRES_FULL。
//
// **档位是按工具名圈的，但边界不是**：同一个工具的某个**参数**可以整个跨到凭据面 /
// 执行面去。所以这个文件除了 TOOL_TIER 还有两张「参数级提档」登记表——
// REVEAL_REQUIRES_FULL（凭据回显）和 PARAM_REQUIRES_FULL（按参数名的通用表，
// 目前登记着自由 JS 执行口）。两张表由 server 的**同一个** revealDenied 判定，
// 挂点是同样的三处：runTool / batch 的 plan 阶段 / tools/call；只按工具名判的闸会被参数
// 绕开，加新闸时工具名与参数名两侧都要挂。
// 挂点也是同三处。只按工具名判的闸会被参数绕开，这是本项目吃过三次的同一个亏
//（cdp_raw / batch 占位符 / wait_for 的 js），加新闸时两侧都要想到。
export const TOOL_TIER = {
  // —— observe：看、开自己的页、导航；不点、不填、不碰凭据 ——
  browser_trace: "observe",
  browser_status: "observe",
  browser_tabs_list: "observe",
  browser_new_tab: "observe",
  browser_tab_release: "observe",
  browser_tab_group: "observe",
  browser_set_label: "observe",
  browser_set_task_state: "observe",
  browser_navigate: "observe",
  browser_read_page: "observe",
  browser_refresh_refs: "observe",
  browser_find: "observe",
  browser_screenshot: "observe",
  browser_scroll: "observe",
  browser_wait_for: "observe",
  browser_console: "observe",
  browser_network: "observe",
  browser_network_wait: "observe",
  browser_request_detail: "observe", // 带 revealSecrets 时被 server 按 full 拦（见上）
  browser_as_curl: "observe", // 同上
  // 只收 agent 自己开的页（借来的只 ungroup），不碰用户的东西，收尾动作归观察
  browser_close_all: "observe",
  // batch 本身不做事，每一步在开跑前按档位单独校验过（server.mjs BATCH 校验）
  browser_batch: "observe",
  // —— full：能替用户做出他没同意的事，或交出他的凭据 ——
  browser_click: "full",
  browser_type: "full",
  browser_hover: "full",
  browser_press_key: "full",
  browser_set: "full",
  browser_handle_dialog: "full", // 预设「接受下一个弹窗」= 替用户确认删除/离开
  browser_tab_use: "full", // 征用用户自己的标签页
  browser_close_tab: "full", // 能关掉没有归属的标签页 = 用户自己的页
  browser_eval: "full",
  browser_fetch: "full",
  browser_cdp: "full",
  browser_cookies_export: "full",
  browser_cookies_import: "full",
  browser_websocket: "full",
  browser_upload_file: "full",
  // 视口 / 暗色 / 限速本身是观察面，但同一个工具还能**替用户授予站点权限**
  // （定位、摄像头、通知……），那是标准的「替他做出他没同意的事」。
  // 归档判据只看最重的那一面，所以整个工具进 full。
  browser_emulate: "full",
  // 开发者工具：只有 DEV_MODE 才注册进 TOOLS，档位跟着 full 走
  browser_reload_extension: "full",
};

export const TIER_RANK = { observe: 0, full: 1 };

/*
 * 这些工具的 revealSecrets 参数会把网络层原始请求头里的真实 Cookie / Authorization
 * 放进返回值。工具本身在 observe 档（看请求元数据是观察），但带上这个参数就跨进了
 * 凭据面——server 在 observe 档下对它们一律拒绝。
 * cookies_export / eval / cdp 也有 revealSecrets，但这三个整个工具就在 full 档，不用再列
 *（eval 与 cdp 的那个参数解的是**返回值里认出凭据形状**时的隐去，见 mcp/secret-shape.mjs）。
 */
export const REVEAL_REQUIRES_FULL = new Set(["browser_request_detail", "browser_as_curl"]);

/*
 * 参数级的档位闸（按参数名的通用登记表）：工具整体在 observe，但某个参数把它整个
 * 跨到执行面 / 凭据面去。判定与 revealSecrets 那道闸合成一支（server.mjs 的
 * `revealDenied`），挂点是同样的三处：runTool / batch 的 plan 阶段 / tools/call。
 *
 * 目前登记着一条：`browser_wait_for` 的 `js` —— 页面主世界的任意求值，能点、能填、
 * 能读 cookie，所以它在观察档被按 full 拦掉；`selector` / `urlContains` /
 * `textContains` 三条是纯观察，不受影响。完全档不拦，但返回值要过 `guardSecretResult`。
 *
 * 加新工具时：只要一个 observe 档工具的 inputSchema 里出现 js / expression / script /
 * code 这类自由执行字段，就必须登记到这里，否则 `test-config` 的结构性断言会红。
 */
/**
 * **参数级的档位闸（按参数名的通用登记表）**：工具整体在 observe，
 * 但某个参数把它整个跨到执行面 / 凭据面去。判定与 revealSecrets 那道闸合成一支
 *（server.mjs 的 `revealDenied`），挂点是同样的三处：runTool / batch 的 plan 阶段 /
 * tools/call。少挂一处就是又开一条绕路（这个项目在 cdp_raw 和 batch 占位符上各吃过一次）。
 *
 * 目前登记着一条：`browser_wait_for` 的 `js`——一个**自由 JS 执行口**。
 * 取证（2026-09-06，观察档实测）：
 *   · 观察档的 tools/list 里 `browser_eval` 已经被正确摘掉，
 *     但 `browser_wait_for` **在**，而且它的 inputSchema 里带着 `js`；
 *   · `browser_wait_for({js:"document.cookie", timeoutMs:200})` 的 `js` 原样过桥，
 *     扩展侧把它**内联进 `Runtime.evaluate`**（见 sw.js 的 pageLoop：`let v = (${js})`——
 *     刻意走 CDP 而不是页面的 eval，为的就是不受站点 CSP 管），也就是页面**主世界**
 *     的任意求值；它连 `eval(js)` 那层皮都没有，比 `browser_eval` 限制更少，
 *     而 `browser_eval` 在 full；
 *   · 求值结果又原样回到 `jsValue` 里。实测返回值里拿到了完整 cookie jar
 *     （含 JWT 形状的 session token），一个字都没打码；观察档下还实测能填表、
 *     能点提交按钮、能读出密码 / 卡号 / CVV。
 *
 * 也就是说：observe 那三条承诺（不点、不填、不碰凭据）被这一个参数全部绕开。
 * 按这个文件自己立的规矩——**一道会漏的安全边界比没有边界更糟**——修的方式只能是
 * 把这条口子按 full 拦掉，不是改文案。整个工具进 full 是不对的：selector /
 * urlContains / textContains 三条是纯观察，观察档下等页面就绪是刚需。所以按**参数**关，
 * 和 revealSecrets 那道闸是同一个做法、同一个理由。
 *
 * 完全档不拦，但返回值要过 `guardSecretResult`（`browser_wait_for` 的 spec 因此挂了
 * `secretGuard`，扫的字段里加了 `jsValue`）。
 *
 * **加新工具时**：只要一个 observe 档工具的 inputSchema 里出现 js / expression /
 * script / code 这类自由执行字段，就必须登记到这里，否则 `test-config` 的结构性断言
 * 会红。那条断言挡的是**下一个**这样的工具，不是这一个。
 */
export const PARAM_REQUIRES_FULL = {
  browser_wait_for: ["js"],
};

/* 结构性断言用：算作「自由 JS 执行口」的参数名。见 PARAM_REQUIRES_FULL 的头注释。 */
export const FREE_JS_PARAM_NAMES = ["js", "expression", "script", "code", "eval", "evaluate", "fn", "func", "function", "snippet", "source"];
