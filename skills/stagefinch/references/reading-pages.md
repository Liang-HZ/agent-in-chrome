# 读页面

## 声明式结构化提取：`read_page({ extract })`

抓列表/表格/卡片数据时，优先用零 JS 的声明式 `extract`（`observe` 档可用、穿透 shadow DOM、自动对隐藏/敏感输入框及敏感 `[contenteditable]` 后代打 `[REDACTED]`），不用开 `eval` 手写 `querySelectorAll().map()`：

```
browser_read_page {
  extract: {
    root: ".row",          // 可选；省略则提取单个对象
    limit: 50,             // 可选；1..200，默认 50
    fields: {              // 1..30 个字段
      title: "h3@text",
      link: "a@href",
      val: "input@value",
      id: "@attr:data-id"
    }
  }
}
```

- 语法：`selector[@text|@href|@value|@attr:name]`（省略后缀默认取文本）。
- 页内强制 UTF-8 `<= 8,000 B` 预算上限，避免大结果撑爆上下文；超过时缩小 `limit` 或只选必要字段。

## 紧凑快照预算与别名

- `browser_read_page` / `browser_refresh_refs` 也接受 `snapshot: "compact" | "refs" | "full"` 别名（与 `compact: true` / `maxText: 0` 等价）。
- 动作后内联 `snapshot: "compact"`（`new_tab` / `navigate` / `tab_use` / `click` / `type` / `set` / `press_key` / `hover` / `scroll` / `wait_for` 均支持）强制 UTF-8 `<= 8,500 B` 预算，杜绝 `>10KB` 宿主溢出；**`unchanged: true` 折叠在裁剪之前计算**，确保页面未变时不误判；`formatCompactElement` 自动剥离同源 `href` 前缀并保留 `@x,y` 坐标。
- `browser_eval` 也接受 `fn` / `function` 作为 `expression` 的容错别名（仅用于复杂页内投影；单/多接口走 `browser_fetch`，列表提取走 `extract`）。

## 页面还没渲染完：`waitUntil` 与 `settleMs`

- **开页/导航**：广告或 tracker 较重的页面传 `waitUntil: "domcontentloaded"`（或 `"commit"`）+ 可选 `settleMs` 与 `snapshot: "compact"`。`waitUntil !== "load"` 时跳过慢 `waitForLoad`，拿到已水合的紧凑快照就返回。
- **客户端渲染未完**：点完要 2~3 秒 DOM 才更新，立刻读拿到的是上一屏，**不报错、返回值上看不出是旧的**。`read_page` / `refresh_refs` / `find` / `new_tab` / `navigate` / `click` 都支持 `settleMs`：等 DOM 连续这么多毫秒不变再快照。总预算是它的 6 倍并夹在 1~10 秒；到点还在变照常快照，返回 `settleTimedOut: true` + `settleNoisyFrames`（还在动的是哪一帧）。每一帧各自计时，广告位、轮播、倒计时会让它超时——只剩广告帧在动时结果照常能用。

## 模态浮层

```
browser_read_page { container: "<activeDialog.container 原样抄>", maxText: 0 }   # 只读浮层子树拿 ref
```

`container` 直接抄它给的值,那是当场验过的。验不过就不给,那时看 `hint`:多半浮层在 shadow DOM 里,改用 `browser_find` 按文字找里面的控件,或直接点 `activeDialog.ref`。

跨进程 iframe(OOPIF)里的浮层报"iframe 被父页面挡住"时,是父页面盖了东西在整个帧上,先关父页面的遮挡物,别 `force`。

## 元素被截断与 `cursor: pointer` 捕获

- 扫描器会通过 `TreeWalker` 跳过 `display: none` 子树，并对 CSS `cursor: pointer` 做**继承边界捕获**（单次扫描上限 600 个节点）：React/AntD/高德等自定义裸 `<div>` 可点击项无需 ARIA role 也会直接拿到 `ref_N`。
- 超出 `maxElements` 的元素**没有 ref、点不了**,不是页面上没有(`elementsTotal` 是真实总数)。浮层是重灾区:弹出后底下整页元素还在 DOM 里占名额,浮层里的"确定"排在几百位开外——截断时若正开着浮层,`truncatedHint` 会写明该用的 `container`。

`container` 认 iframe 里的子树,子树内部的 shadow DOM 照样穿。但选择器本身进不了 shadow DOM——**容器自己在 shadow 里就选不中**,改用 `browser_click` 的 `selector`。

`browser_find` 也收 `container`:全页搜索命中太杂时,先把范围收到那棵子树里。它走顶层文档的 `querySelector`,进不了 closed shadow DOM 和跨进程 iframe,匹配不到直接报错、**不回落整页**(同 `read_page`)。注意 `maxCandidates` 是在收窄**之前**截断的,子树里东西少却还嫌漏,就把它调大。

## iframe 与 shadow DOM

- iframe 内元素 ref 形如 `ref_3@f7`,shadow 内的带 `inShadow: true`;坐标一律换算成顶层视口坐标,截图、`x/y` 点击、ref 点击同一套坐标系。
- `frames` 里某个跨源 iframe 标了 `coords: "未知"`:它被 CSS 旋转/斜切/缩放过,里面的元素点不了——`browser_new_tab` 直接打开那个地址。
