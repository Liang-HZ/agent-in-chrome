// Cookie 按域凭据借出授权闸与导入前清理

import { agentLabel, sessions } from "./state.js";
import { cdp } from "./cdp-core.js";

// ------------------------------------------------ 凭据借出闸（cookie 按域授权）
// 闸的形状：**默认拒绝，按域授权，授权只能来自扩展弹窗上的一次真实点击。**
// 挂在 `reveal` 上而不是工具名上——`revealSecrets`（真值进模型上下文）和 `_internalReveal`
// （真值落磁盘）两条路都必须先算出它，闸站在那一点上就没有第三条路可走。
// 非阻塞：当场拒绝（说清哪些域没授权、去哪点、点完原样重试）并记一笔待授权，用户在弹窗
// 「偏好 → 凭据借出」里点「允许」之后，agent 原样重跑即通过。
// 名单存 storage.local（在扩展手边，扛得住 SW 回收与扩展重载）；**读不到时一律按拒绝处理**。

/* 长期授权：用户在弹窗里点过「允许」的域。值 `{t: 授权时刻}` */
const COOKIE_GRANT_PREFIX = "aic-cookie-grant-";
/* 一次性授权：敏感域每次都要点，用掉即销。值 `{t: 授权时刻}` */
const COOKIE_ONCE_PREFIX = "aic-cookie-once-";
/*
 * 待授权：闸拒绝时记一笔，弹窗据此显示「有人在申请借这个域」。
 * 值 `{t, n: 涉及几条 cookie, a: 谁在申请, l: 任务名}`——后两样是给用户做决定用的：
 * 「github.com 要被借出去」和「**哪个 agent、在做哪个任务**时要借 github.com」
 * 是两个问题，只答前一个的话，用户拿不定主意。
 */
const COOKIE_ASK_PREFIX = "aic-cookie-ask-";

/*
 * 长期授权 30 天到期。**到期就是要用户重新点一次**，这是安全的那个方向。
 *
 * 刻意**不做「用得越多留得越久」**：`t` 记的是授权那一刻，此后一律不刷新。
 * 续期式的过期看着体贴，实际是「一次点击换永久权限」——只要 agent 每 29 天用一次，
 * 用户就再也不会被问第二次，闸等于没有。
 */
const GRANT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/*
 * 长期名单最多 50 个域，超了按授权时刻淘汰最旧的。
 * 淘汰一条授权 = 下次要重新点 = 安全的那一侧，所以这里可以静默淘汰；
 * 反过来（保留旧的、拒绝新的）会让用户点了没反应，那才是不能接受的。
 */
const GRANT_MAX = 50;
/* 一次性授权 5 分钟内有效：够 agent 重试一次，短到不会变成一份放着的常驻许可 */
const ONCE_TTL_MS = 5 * 60 * 1000;
const ONCE_MAX = 10;
/* 待授权 30 分钟过期：那时发起它的那次调用早结束了，留着只是脏了待办列表 */
const ASK_TTL_MS = 30 * 60 * 1000;
const ASK_MAX = 20;
/*
 * 一次调用最多能一起申请几个域。超了直接拒绝、**一条待授权都不记**：
 * 记一半会让用户点满 12 下之后照样失败（剩下的没进列表），那是最难受的形状；
 * 而「一次点击授权掉整个浏览器的登录态」正是这道闸首先要防的事。
 */
const ASK_PER_CALL_MAX = 12;

/* cookie 的 domain 归一成名单的键：去掉前导点、转小写。`.github.com` 和 `github.com` 是同一件事 */
function cookieDomainKey(d) {
  return String(d || "")
    .replace(/^\./, "")
    .toLowerCase();
}

/*
 * 一条授权（域 g）覆不覆盖某个 cookie 域 d：本域 + 它的子域。
 * 和 cookies_export 里 domains 过滤用的是同一条规则，两边口径必须一致——
 * 否则会出现「过滤器认为要导 api.github.com，闸却在查另一个键」这种对不上。
 */
const cookieGrantCovers = (g, d) => d === g || d.endsWith("." + g);

const PUBLIC_MULTI_SUFFIXES = new Set([
  "github.io",
  "gitlab.io",
  "pages.dev",
  "workers.dev",
  "netlify.app",
  "vercel.app",
  "herokuapp.com",
  "appspot.com",
  "cloudfront.net",
  "onrender.com",
]);

function isPublicSuffixLike(domainKey) {
  const d = cookieDomainKey(domainKey);
  if (!d) return true;
  const labels = d.split(".").filter(Boolean);
  if (labels.length < 2) return true;
  if (
    labels.length === 2 &&
    labels[1].length === 2 &&
    /^(com|net|org|gov|edu|ac|co|mil|ne|or|go|gr|ad)$/.test(labels[0])
  ) {
    return true;
  }
  return PUBLIC_MULTI_SUFFIXES.has(d);
}

function cookieSentToHost(cookie, targetHost) {
  const h = cookieDomainKey(targetHost);
  if (!h) return false;
  const rawDomain = String(cookie?.domain || "");
  const d = cookieDomainKey(rawDomain);
  if (!d) return false;
  if (cookie?.hostOnly === true) return d === h;
  if (d === h || d.endsWith("." + h)) return true;
  if (rawDomain.startsWith(".") && !isPublicSuffixLike(d) && h.endsWith("." + d)) return true;
  return false;
}

/*
 * 敏感域：只给一次性授权，永不进长期名单。
 *
 * 判据**刻意保守**——宁可漏认几个（漏认的代价只是退回普通域的「记住」，那仍然需要
 * 用户点过一次），也绝不要把普通站点误判成敏感站点：误判会让用户为一堆无关站点反复
 * 点确认，点烦了就养成「无脑点允许」的习惯，那比没有这道闸更糟。
 *
 * 三条，全部是**整段标签精确匹配**，不做子串匹配：
 *   · 受限 gTLD `.bank` / `.insurance`：注册局强制资质审核，普通站点拿不到
 *   · 金融语义的整段标签：bank / banking / ebank / netbank / onlinebanking /
 *     securities / brokerage / wallet —— 都是「这里面放着钱」的词
 *   · 一小撮无歧义的品牌整段标签
 *
 * **子串匹配是刻意避开的**：`bank` 当子串会命中 `databank.example`、`wordbank.io`、
 * `bankofexampleblog.com` 这类毫不相干的站点。同理没收 `visa`——`visa.vfsglobal.com`
 * 这种签证站点会被整段标签命中，而它跟支付没关系；`pay` 也没收，它太容易撞上
 * 普通的 `pay.<某产品>.com` 之外的东西，收益不值这个误报面。
 */
const SENSITIVE_TLDS = new Set(["bank", "insurance"]);
const SENSITIVE_LABELS = new Set([
  "bank", "banking", "ebank", "netbank", "netbanking", "onlinebanking",
  "securities", "brokerage", "wallet",
  "paypal", "alipay", "unionpay", "stripe", "coinbase", "binance", "kraken",
  "robinhood", "schwab", "fidelity", "vanguard", "etrade", "interactivebrokers",
  "chase", "citibank", "wellsfargo", "hsbc", "barclays", "santander",
  "americanexpress", "amex", "mastercard", "icbc", "cmbchina", "futunn", "tigerbrokers",
]);
function isSensitiveCookieDomain(d) {
  const labels = cookieDomainKey(d).split(".");
  if (SENSITIVE_TLDS.has(labels[labels.length - 1])) return true;
  return labels.some((l) => SENSITIVE_LABELS.has(l));
}

/*
 * 读三张表，顺便按 TTL 把过期的当不存在。
 *
 * **读不到一律当空的**：storage 出错、被清空、还没恢复，全都归到「没有授权」这一侧。
 * 这里绝不能把异常 catch 成放行——那正是「失败开放」，凭据闸上不允许。
 * 老条目/坏条目的 `t` 取不到数就是 0，`now - 0` 必然超过任何 TTL，同样落到「过期」，
 * 也就是拒绝那一侧。
 */
async function cookieGateStore() {
  const all = await chrome.storage.local.get(null).catch(() => ({}));
  const now = Date.now();
  const grants = new Map();
  const once = new Map();
  const asks = new Map();
  for (const [k, v] of Object.entries(all || {})) {
    const t = Number(v && v.t) || 0;
    if (k.startsWith(COOKIE_GRANT_PREFIX)) {
      if (now - t < GRANT_TTL_MS) grants.set(k.slice(COOKIE_GRANT_PREFIX.length), t);
    } else if (k.startsWith(COOKIE_ONCE_PREFIX)) {
      if (now - t < ONCE_TTL_MS) once.set(k.slice(COOKIE_ONCE_PREFIX.length), t);
    } else if (k.startsWith(COOKIE_ASK_PREFIX)) {
      if (now - t < ASK_TTL_MS)
        asks.set(k.slice(COOKIE_ASK_PREFIX.length), { t, n: Number(v && v.n) || 0, a: v?.a || null, l: v?.l || null });
    }
  }
  return { grants, once, asks };
}

/*
 * 三张表的清理：过期的删掉，超上限的按时刻淘汰最旧的。返回删掉的 key，好让测试断言。
 * 跟 pruneLedgers 一样挂在 SW 冷启动的家务上——MV3 的 SW 隔一会儿就重启一次，
 * 这个触发点比任何定时器都勤。
 */
async function pruneCookieGate(snap) {
  const all = snap || (await chrome.storage.local.get(null).catch(() => ({})));
  const now = Date.now();
  const dead = [];
  for (const [prefix, ttl, max] of [
    [COOKIE_GRANT_PREFIX, GRANT_TTL_MS, GRANT_MAX],
    [COOKIE_ONCE_PREFIX, ONCE_TTL_MS, ONCE_MAX],
    [COOKIE_ASK_PREFIX, ASK_TTL_MS, ASK_MAX],
  ]) {
    const live = [];
    for (const [k, v] of Object.entries(all || {})) {
      if (!k.startsWith(prefix)) continue;
      const t = Number(v && v.t) || 0;
      if (now - t >= ttl) dead.push(k);
      else live.push([k, t]);
    }
    if (live.length > max) {
      live.sort((a, b) => b[1] - a[1]);
      for (const [k] of live.slice(max)) dead.push(k);
    }
  }
  if (dead.length) await chrome.storage.local.remove(dead).catch(() => {});
  return dead;
}

// CLI/headless 模式（工具层跑在 mcp/cdp/chrome-shim.mjs 顶替的 chrome.* 上）在这道闸上放行。
// 判据：`chrome.runtime.id === "aic-cli"`，shim 里写死的哨兵值。
// **判据的失败方向是「认不出就当真扩展 = 拒绝」**——绝不用「不像扩展 id 就当 CLI」那种否定式
// 判据：runtime.id 一取不到就会静默放行，凭据闸上不能有这种失败方向。
const CLI_SHIM_RUNTIME_ID = "aic-cli";
function isCliShimRuntime() {
  try {
    return chrome.runtime.id === CLI_SHIM_RUNTIME_ID;
  } catch {
    return false;
  }
}

/*
 * 闸本体。放行就正常返回，拒绝就抛（错误文案是模型唯一的线索，必须写清下一步）。
 *
 * 键取的是**实际 cookie 的 domain**，不是调用方传的 `domains` 参数——后者能写成
 * `domains:["com"]`（过滤规则是「本域或其子域」，`com` 会匹配到所有 .com 域名），
 * 那样弹窗上就会显示成一个人畜无害的「com」，而实际借出去的是几十个站点的登录态。
 * 按实际 domain 记账，用户看到的就是真正要被借走的那几个站。
 */
async function cookieLoanGate(cookies, sid) {
  if (isCliShimRuntime()) return { mode: "cli", allowed: null };
  const needed = [...new Set(cookies.map((c) => cookieDomainKey(c.domain)).filter(Boolean))];
  if (!needed.length) return { mode: "empty", allowed: [] };

  const { grants, once } = await cookieGateStore();
  const grantKeys = [...grants.keys()];
  const onceKeys = [...once.keys()];
  const byGrant = (d) => grantKeys.some((g) => cookieGrantCovers(g, d));
  const byOnce = (d) => onceKeys.some((g) => cookieGrantCovers(g, d));
  const missing = needed.filter((d) => !byGrant(d) && !byOnce(d));

  if (!missing.length) {
    const spent = onceKeys.filter((g) => needed.some((d) => !byGrant(d) && cookieGrantCovers(g, d)));
    if (spent.length) await chrome.storage.local.remove(spent.map((g) => COOKIE_ONCE_PREFIX + g)).catch(() => {});
    return { mode: "granted", allowed: needed, spent };
  }

  const tooMany = missing.length > ASK_PER_CALL_MAX;
  if (!tooMany) {
    const now = Date.now();
    const who = sessions.get(sid);
    const a = agentLabel(who?.agent);
    const put = {};
    for (const d of missing) {
      const v = { t: now, n: cookies.filter((c) => cookieDomainKey(c.domain) === d).length };
      if (a) v.a = String(a).slice(0, 40);
      if (who?.label) v.l = String(who.label).slice(0, 40);
      put[COOKIE_ASK_PREFIX + d] = v;
    }
    await chrome.storage.local.set(put).catch(() => {});
    await pruneCookieGate();
  }
  const shown = missing.slice(0, 20);
  const more = missing.length > shown.length ? ` 等 ${missing.length} 个域` : "";
  throw new Error(
    tooMany
      ? `凭据借出被拒：这次要导出 ${missing.length} 个域的登录态明文，一次申请不了这么多（上限 ${ASK_PER_CALL_MAX} 个）。` +
        `一次点击授权掉整个浏览器的登录态，正是这道闸首先要防的事，所以没有「全部允许」这个选项。` +
        `涉及的域列在下面，挑出你这次任务真正需要的那几个（或直接传入实际访问的具体子域名，如 app.example.com——祖先域 SSO cookie 会自动随同匹配），用 domains 参数点名再重来：` +
        `${shown.join("、")}${more}。`
      : `凭据借出被拒：${shown.join("、")}${more} 不在用户的授权名单里，一条 cookie 都没有导出。` +
        `cookie 明文等价于可直接冒用的完整登录态，所以默认拒绝，授权只能由用户本人点。` +
        `已经把这${missing.length > 1 ? ` ${missing.length} 个域` : "个域"}记成「待授权」：` +
        `请用户点浏览器工具栏上的扩展图标 →「偏好」→「凭据借出」。` +
        `**闸是按域逐个记账的：上面列出的每一个域都点过「允许」，原样重跑才会通过**——` +
        `只点其中一个再原样重跑，仍然会被剩下的挡住（这里一条 cookie 都不会漏出去）。` +
        `所以更省事的走法是：用 domains 参数点名你这次任务真正需要的那几个域再重来，` +
        `要用户点的就只剩那几个。用户不点就是不给——别改用 browser_eval / browser_cdp 去绕` +
        `（那两条路带 outFile 落盘时也有闸），也别把 domains 换个写法重试。`
  );
}

// `cookies_import({clearFirst:true})` 的清场：**只清 payload 点名的那几个域**，返回真正清掉过
// 东西的域。域的匹配只认**完全相等**（归一化后），不认子域；要清整个浏览器另有明路：
// `browser_cdp {method:"Storage.clearCookies"}`。
async function clearCookiesForImport(tabId, payload) {
  const want = new Set(payload.map((c) => cookieDomainKey(c.domain)).filter(Boolean));
  if (!want.size) return [];
  const jar = (await cdp(tabId, "Storage.getCookies", {}))?.cookies || [];
  const doomed = jar.filter((c) => want.has(cookieDomainKey(c.domain)));
  const cleared = new Set();
  for (const c of doomed) {
    try {
      await cdp(tabId, "Network.deleteCookies", {
        name: c.name,
        domain: c.domain,
        path: c.path,
        ...(c.partitionKey ? { partitionKey: c.partitionKey } : {}),
      });
      cleared.add(cookieDomainKey(c.domain));
    } catch (e) {
      console.warn("clearFirst 删除 cookie 失败:", c.domain, c.name, e);
    }
  }
  return [...cleared].sort();
}

export {
  COOKIE_ASK_PREFIX,
  COOKIE_GRANT_PREFIX,
  COOKIE_ONCE_PREFIX,
  clearCookiesForImport,
  cookieDomainKey,
  cookieGateStore,
  cookieGrantCovers,
  cookieLoanGate,
  cookieSentToHost,
  isSensitiveCookieDomain,
  pruneCookieGate,
};
