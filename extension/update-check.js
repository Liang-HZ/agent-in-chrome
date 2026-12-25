// 扩展侧的更新检查（popup 和 about 页共用）。
//
// 只查 npm 上的最新版本号，不带任何本机信息。结果缓存 6 小时
// （chrome.storage.local），不然每开一次弹窗就出站一次，既慢又没必要。
//
// 商店版（installType === "normal"）另有口径：商店审核要几天，npm 必然长期领先，
// 按 npm 的 latest 提示等于一直显示「有新版」而用户什么也做不了（商店自动更新，
// 他不能手动装 npm 版）。所以商店渠道只在落后 **2 个 minor 以上**时才提示——
// 那说明商店更新机制多半卡住了，值得让用户知道。getSelf 不需要 management 权限。
//
// 经典 script（popup.html / about.html 都不是 module），挂在 window 上。

(() => {
  // npm **包名**（带 scope）。扩展跑在浏览器里，读不到 package.json，所以这里是一份
  // 写死的副本；scripts/test-sw.mjs 里有一条「PKG 与 package.json 的 name 一致」的断言
  // 钉住它，漂了就红。注意这只是包名——扩展名、数据目录 ~/.agent-in-chrome、
  // MCP 配置里那个键仍然是不带 scope 的 agent-in-chrome，别跟着改。
  const PKG = "stagefinch";
  // 端点故意**不带** `application/vnd.npm.install-v1+json` 头：2026-09-09 实测，
  // 该头在 `/<scoped 包>/latest` 上一律 406（20/20），带着它这个更新检查会静默失效
  // （catch 里直接返回 latest:null，弹窗上什么都不会显示）。详见 mcp/update-notice.mjs。
  const REGISTRY = `https://registry.npmjs.org/${PKG}/latest`;
  const CACHE_KEY = "aic-update-check";
  const TTL_MS = 6 * 60 * 60 * 1000;
  const STORE_MINOR_LAG = 2;

  function parse(v) {
    const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(v || "").trim());
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
  }

  function isNewer(a, b) {
    const x = parse(a);
    const y = parse(b);
    if (!x || !y) return false;
    for (let i = 0; i < 3; i++) {
      if (x[i] > y[i]) return true;
      if (x[i] < y[i]) return false;
    }
    return false;
  }

  /** 商店渠道的提示门槛：npm 领先 < 2 个 minor 属正常审核时差，不提示 */
  function storeShouldNotify(latest, current) {
    const l = parse(latest);
    const c = parse(current);
    if (!l || !c) return false;
    if (l[0] > c[0]) return true; // major 落后无论如何要提示
    return l[0] === c[0] && l[1] - c[1] >= STORE_MINOR_LAG;
  }

  /*
   * @param {string} current 本地版本（popup-status 里拿到的 VERSION）
   * @returns {Promise<{latest:string|null, hasUpdate:boolean, channel:"store"|"dev"}>} 查不到时 latest 为 null，绝不 reject
   */
  async function check(current) {
    let channel = "dev";
    try {
      const self = await chrome.management.getSelf();
      if (self?.installType === "normal") channel = "store";
    } catch {}
    try {
      const cached = (await chrome.storage.local.get(CACHE_KEY))?.[CACHE_KEY];
      let latest = cached && Date.now() - cached.at < TTL_MS ? cached.latest : null;
      if (!latest) {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 3000);
        const res = await fetch(REGISTRY, { signal: ctl.signal });
        clearTimeout(timer);
        if (!res.ok) throw new Error(String(res.status));
        latest = (await res.json())?.version || null;
        if (latest) await chrome.storage.local.set({ [CACHE_KEY]: { latest, at: Date.now() } });
      }
      const hasUpdate = channel === "store" ? storeShouldNotify(latest, current) : isNewer(latest, current);
      return { latest, hasUpdate, channel };
    } catch {
      return { latest: null, hasUpdate: false, channel };
    }
  }

  window.aicUpdateCheck = { check, isNewer, storeShouldNotify, PKG };
})();
