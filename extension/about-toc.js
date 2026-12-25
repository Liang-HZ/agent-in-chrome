// 属性页的外壳交互：左侧目录跟着滚动高亮，以及顶栏状态胶囊的颜色跟着 about.js 写的文案走。
// 不碰 about.js：它负责填内容（版本、扩展 ID、连接状态、更新行），这里只负责导航和配色。

/* ---- 目录滚动高亮 ---- */
const links = [...document.querySelectorAll("nav.toc a[href^='#']")];
const sections = links.map((a) => document.getElementById(a.hash.slice(1))).filter(Boolean);

const spy = new IntersectionObserver(
  (entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      for (const a of links) a.classList.toggle("on", a.hash === "#" + e.target.id);
    }
  },
  // 顶栏 88px 高一带作为「当前」判定线：标题滚到它下面就算进入这一节
  { rootMargin: "-88px 0px -70% 0px", threshold: 0 }
);
for (const s of sections) spy.observe(s);

/* ---- 状态胶囊：没连上就别用绿色说「好」 ---- */
const state = document.getElementById("state");
const pill = state.closest(".pill");
const paint = () => {
  const dc = state.getAttribute("data-connected");
  pill.classList.toggle("state", dc === "1");
};
new MutationObserver(paint).observe(state, {
  attributes: true,
  attributeFilter: ["data-connected"],
  childList: true,
  characterData: true,
  subtree: true,
});
paint();
