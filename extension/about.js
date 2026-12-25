// 属性页：把「它现在是什么状态、有没有新版」填进静态说明里（中英双语）。
// 路径类信息不在这里现算——扩展进程看不到文件系统，真实绝对路径让用户跑
// `npx -y stagefinch@latest check` 去拿，页面上只写约定位置（~/.stagefinch/…）。

const $ = (id) => document.getElementById(id);
const SF_I18N = window.stagefinchI18n;

$("extid").textContent = chrome.runtime.id;
// manifest 的版本是「装进浏览器的这份代码」的版本，比 popup-status 更不依赖 SW 活着
$("version").textContent = chrome.runtime.getManifest().version;
// native host 名字写死在 sw.js 里；这里保持同一常量，避免两处漂移时页面说谎
$("hostname").textContent = "dev.stagefinch.host.json";

let statusRes = undefined; // undefined=loading, null=sw error, object=popup-status
let updateRes = null;

function renderStatus() {
  const el = $("state");
  if (!el) return;
  const zh = !SF_I18N || SF_I18N.isZh();
  if (statusRes === undefined) {
    el.setAttribute("data-connected", "0");
    el.textContent = zh ? "检查中…" : "Checking…";
    return;
  }
  if (statusRes === null) {
    el.setAttribute("data-connected", "0");
    el.textContent = zh
      ? "service worker 未响应（点扩展图标可唤醒）"
      : "Service worker inactive (click the toolbar icon to wake it)";
    return;
  }
  el.setAttribute("data-connected", statusRes.connected ? "1" : "0");
  el.textContent = SF_I18N
    ? SF_I18N.statusText(statusRes)
    : statusRes.connected
      ? "已连接 agent"
      : "未连接（agent 未运行或链路未通）";
}

function renderUpdate() {
  const el = $("updateLine");
  if (!el) return;
  const zh = !SF_I18N || SF_I18N.isZh();
  const current = chrome.runtime.getManifest().version;
  if (!updateRes) {
    el.textContent = zh ? "检查中…" : "Checking…";
    return;
  }
  const { latest, hasUpdate, channel } = updateRes;
  if (hasUpdate) {
    el.innerHTML = "";
    const b = document.createElement("b");
    b.textContent =
      channel === "store"
        ? zh
          ? `有新版本 ${latest}（当前 ${current}，落后较多）。商店更新可能卡住了：去 chrome://extensions 确认开启了自动更新，或从商店页重装。`
          : `Update available: v${latest} (installed v${current}, behind by multiple releases). Chrome Web Store updates may be stalled — check chrome://extensions or reinstall from the store.`
        : zh
          ? `有新版本 ${latest}（当前 ${current}）。`
          : `Update available: v${latest} (installed v${current}).`;
    const a = document.createElement("a");
    a.href = "https://github.com/Liang-HZ/stagefinch/releases";
    a.target = "_blank";
    a.textContent = zh ? "查看更新说明 →" : "Release notes →";
    el.append(b, " ", a);
    el.classList.remove("muted");
  } else if (latest && channel === "store") {
    // 商店版落后 npm 一两个 minor 属正常审核时差——别显示「有新版你却什么也做不了」
    el.textContent = zh
      ? `当前 ${current}（商店版，自动更新）。`
      : `v${current} (Chrome Web Store build, auto-updated).`;
    el.classList.add("muted");
  } else if (latest) {
    el.textContent = zh ? `当前 ${current}，已是最新。` : `v${current} — up to date.`;
    el.classList.add("muted");
  } else {
    // 查不到 = 3 秒内没从 registry.npmjs.org 拿到版本号（离线/代理拦截/超时），说清楚，别让人猜
    el.textContent = zh
      ? `当前 ${current}。（没查到最新版本号：联不上 npm，可能是离线或代理拦截；重开这页会再试）`
      : `v${current} (could not reach npm registry — offline or blocked by proxy; reopen this page to retry).`;
    el.classList.add("muted");
  }
}

function renderAll() {
  if (SF_I18N) SF_I18N.applyDom(document);
  renderStatus();
  renderUpdate();
}

const langBtn = $("langToggle");
if (langBtn && SF_I18N) {
  langBtn.addEventListener("click", () => SF_I18N.toggleLang());
}
if (SF_I18N) {
  SF_I18N.init(renderAll);
}
renderAll();

chrome.runtime.sendMessage({ type: "popup-status" }, (s) => {
  statusRes = chrome.runtime.lastError || !s ? null : s;
  renderStatus();
});

(async () => {
  const current = chrome.runtime.getManifest().version;
  updateRes = await window.aicUpdateCheck.check(current);
  renderUpdate();
})();
