// 弹窗的外壳交互：分段 Tab、以及把 popup.js 已经渲染好的计数镜像到头部。
// （曾有个「⋯」菜单收着维护类动作；常用动作藏两层太深，已改成主操作旁的常驻图标按钮）
//
// 刻意不碰 popup.js：它负责「有什么」（连接状态、会话卡、标签页、诊断），这里只负责
// 「怎么摆」。两边的唯一约定是 DOM——本文件只读 popup.js 写出来的东西，不改它的数据流。

// 整个文件包在 IIFE 里：popup.js 顶层也有个 `const $`，而两者都是**经典脚本**——
// 顶层 const 落在共享的全局词法环境里，重名会让后加载的这个文件**整体解析失败**
// （SyntaxError: Identifier '$' has already been declared），Tab、「⋯」菜单、计数镜像
// 一个都不会跑，而页面看上去是好的（静态外壳照常渲染），只有控制台里有一行报错。
// 用 IIFE 而不是改 popup.js 的 `$`：那份文件不归这一层管，契约是「只读它写出的 DOM」。
(() => {
const $ = (id) => document.getElementById(id);

/* ---- 分段 Tab：接管中 / 偏好 ---- */
const TABS = [
  { btn: $("tab-tasks"), pane: $("pane-tasks") },
  { btn: $("tab-prefs"), pane: $("pane-prefs") },
];
let manual = false; // 用户自己点过 Tab 之后，就不再自动切走

function showTab(i) {
  TABS.forEach((t, n) => {
    t.btn.setAttribute("aria-selected", String(n === i));
    t.pane.hidden = n !== i;
  });
}
TABS.forEach((t, i) =>
  t.btn.addEventListener("click", () => {
    manual = true;
    showTab(i);
  })
);

/* ---- 头部计数 + 断开时自动回到「接管中」 ----
   popup.js 每 1.5s 重画 #target，并在 .sec-title .count 上写结构化 data-task-count 属性，
   不再依赖正则匹配中文「N 个任务」，中英双语下零脆弱耦合。 */
const target = $("target");
function syncCounts() {
  const count = target.querySelector(".sec-title .count");
  $("summary").textContent = count ? count.textContent : "";
  // Tab 上的角标只报任务数（页数在卡片上，那里更准确）
  const rawTc = count ? count.dataset?.taskCount ?? count.getAttribute?.("data-task-count") ?? "" : "";
  const tc = rawTc && rawTc !== "0" ? String(rawTc) : "";
  $("tabcount").textContent = tc;

  // 断开时，诊断和下一步都在「接管中」那一栏——别让人在偏好页对着一个坏了的链路发呆
  if (!manual && $("status").classList.contains("off")) showTab(0);
}
new MutationObserver(syncCounts).observe(target, { childList: true, subtree: true, characterData: true });
syncCounts();
})();
