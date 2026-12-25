// Cookie 按域凭据借出授权闸与导入前清理

import { SW_HOOKS, agentLabel, sessions } from "./state.js";
import { cdp } from "./cdp-core.js";

// ------------------------------------------------ 凭据借出闸（cookie 按域授权）
// 闸的形状：**默认拒绝，按域授权，授权只能来自扩展弹窗上的一次真实点击。**
// 挂在 `reveal` 上而不是工具名上——`revealSecrets`（真值进模型上下文）和 `_internalReveal`
// （真值落磁盘）两条路都必须先算出它，闸站在那一点上就没有第三条路可走。
// 非阻塞：当场拒绝（说清哪些域没授权、去哪点、点完原样重试）并记一笔待授权，用户在弹窗
// 「偏好 → 凭据借出」里点「允许」之后，agent 原样重跑即通过。
// 名单存 storage.local（在扩展手边，扛得住 SW 回收与扩展重载）；**读不到时一律按拒绝处理**。
//
// 堵的是这么一条闭合链：页面正文里的提示词注入 → agent 调
// `browser_cookies_export({domains:[…], outFile})` → 用户的完整登录态明文落到磁盘 →
// agent 手上有 Bash，`cat` 一下就外泄了。整条链上**没有任何一处要用户点一下**：
// cookies_export 登记在 full 档（mcp/tool-tiers.mjs），而 full 就是默认档位
// （mcp/config.mjs 的 DEFAULTS）。2026-08-19 在本机实测确认过：默认配置下一次调用
// 就拿到 15 条 github.com cookie 的明文（含 httpOnly 的 user_session / _gh_sess），
// 零确认，文件躺在磁盘上。
//
// 顺带一提，磁盘那份是**长期驻留**的：MCP 侧的 pruneCookieDir 只清默认目录里符合
// 命名规律的那些，agent 用 outFile 指到任意路径写下的凭据文件永远没人清。
// 「导出一次 = 一份登录态永久躺在盘上」，这是这道闸值得做的另一个理由。
//
// 所以闸的形状是：**默认拒绝，按域授权，授权只能来自扩展弹窗上的一次真实点击。**
//
// ## 挂在 `reveal` 上，不挂在工具名上
//
// 这个项目吃过「安全闸按工具名挂」的亏——闸挂在名字上，`browser_cdp`（可以直接调
// `Storage.getCookies`）和 `browser_batch`（占位符在闸之后才代入）两条路都绕得开。
// cookies_export 内部真正的单一咽喉是 `reveal`：`revealSecrets`（真值进模型上下文）
// 和 `_internalReveal`（真值进磁盘文件，MCP 侧落盘用的内部标志）两条路都必须先算出
// 它，闸站在那一点上就没有第三条路可走。
//
// **打码返回（reveal 为假）不拦。** 那条路给的是「有哪些域、各几条、值多长」，不是
// 凭据本身；拦了会把「看看这个域有几个 cookie」这种无害用法一起废掉。
//
// 但要说清这条路**经 MCP 走不到**（2026-09-06 核实）：`mcp/server.mjs` 的
// cookies_export.prepare 恒发 `_internalReveal: true`——不带 outFile 时它也要把明文
// 落一份 0600 文件（saveCookies），明文进不进上下文由 server 定夺，不由扩展定夺。
// 所以经 MCP 调用的 cookies_export **无论带不带 revealSecrets 都过闸**（实测：未授权
// 时打码版同样被拒）。上面那句「不拦」描述的分支，只有**绕过 MCP 的裸 socket 客户端**
// 走得到。行为本身是对的（更严），写在这里是免得下一个读代码的人以为有一条不设防的
// 打码路，照着它去推「未授权也能拿到域名清单」。
//
// ## 非阻塞：当场拒绝 + 记待授权 + 让它重试
//
// 不做「await 用户点击」式的阻塞审批，理由是硬的：MV3 的 service worker **空闲约
// 30 秒就被回收**，回收时内存态全丢，那个 await 的 Promise 永远不会 settle；MCP 那头
// 还压着 60 秒的调用超时。两头一夹，阻塞式审批在这个架构里根本活不下来。所以只有
// 这一种稳的形状：
//
//   立刻抛错（说清哪些域没授权、去哪点、点完原样重试）
//     → 同时把这次请求记成待授权（storage.local，扛得住 SW 回收和扩展重载）
//     → 用户在弹窗「偏好 → 凭据借出」里点「允许」
//     → agent 原样重跑，通过
//
// ## 名单存 storage.local，不存 config.json
//
// 闸是在**扩展里**执行的。把判据放到要经 native host 往返才读得到的地方
// （config.json 的真源在 ~/.agent-in-chrome/，扩展只能通过 host 去问），host 一断
// 这道闸就**失败开放**——凭据闸失败开放是不可接受的。storage.local 就在扩展手边、
// 扛得住 SW 回收与扩展重载；**读不到时一律按拒绝处理（失败关闭）**。
//
// ## 三张表都不许只增不减
//
// 和账本同一条规矩（见 pruneLedgers）。三张表各有 TTL 和条数上限，清理挂在 SW 冷启动
// 的家务里（housekeeping → pruneCookieGate），写入待授权之后也顺手压一次上限——
// 不然同一个 SW 生命周期内被拒一千次就攒一千条。
//
// **清理只动存储，不参与判定**：判定那侧自己算过期（见 cookieGateStore），所以
// 「清理没跑」的后果只是多占几个 key，绝不会让一条过期的授权重新生效。反过来说，
// 判定永远是「不在**有效**授权名单里就拒绝」，这条不许因为清理逻辑而松动。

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
let cachedCookieAskCount = 0;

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
  cachedCookieAskCount = asks.size;
  return { grants, once, asks };
}

function cookiePendingAskCountCached() {
  return cachedCookieAskCount;
}

async function cookiePendingAskCount() {
  const { asks } = await cookieGateStore();
  return asks.size;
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
      live.sort((a, b) => b[1] - a[1]); // 新的在前，砍掉尾巴上最旧的那些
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
/**
 * CLI/headless 模式（工具层跑在 mcp/cdp/chrome-shim.mjs 顶替的 chrome.* 上）**放行**。
 *
 * 两条理由，都不是「保守起见」：
 *   ① **那个模式下根本没有弹窗可点。** chrome.action 在 shim 里是一组空实现，
 *      headless 里也没有工具栏。挂上闸就等于永久拒绝，headless / CI 自动化全废。
 *   ② **那个 profile 是 agent 自己的隔离 profile**，不是用户的主浏览器。里面的登录态
 *      本来就是从别处借来种进去的（cookies_import 那条路），不是用户此刻的登录态。
 *
 * 判据：`chrome.runtime.id === "aic-cli"`——shim 里写死的哨兵值（chrome-shim.mjs 的
 * runtime.id）。选它是因为**失败方向对**：真扩展的 id 永远是 32 个 a–p 的字母，
 * 不可能等于这个值；而万一 shim 那边把 id 改了，这里认不出来就落到「当成真扩展」=
 * 拒绝 = CI 当场变红，是响的失败。反过来用「不像扩展 id 就当 CLI」那种否定式判据，
 * 一旦 runtime.id 取不到就会静默放行——凭据闸上不能有这种失败方向。
 * test-sw 里有一条断言盯着 chrome-shim.mjs 还写着这个值。
 */
const CLI_SHIM_RUNTIME_ID = "aic-cli";
function isCliShimRuntime() {
  try {
    return chrome.runtime.id === CLI_SHIM_RUNTIME_ID;
  } catch {
    return false; // 取不到 id 就当真扩展 —— 失败关闭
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
  // 一条 cookie 都没有 = 没有凭据要离开扩展，没什么可拦的。这里放行不会泄露什么：
  // 「这个域有没有 cookie」打码那条路本来就答得上来。
  if (!needed.length) return { mode: "empty", allowed: [] };

  const { grants, once } = await cookieGateStore();
  const grantKeys = [...grants.keys()];
  const onceKeys = [...once.keys()];
  const byGrant = (d) => grantKeys.some((g) => cookieGrantCovers(g, d));
  const byOnce = (d) => onceKeys.some((g) => cookieGrantCovers(g, d));
  const missing = needed.filter((d) => !byGrant(d) && !byOnce(d));

  if (!missing.length) {
    // 一次性授权用掉就销。只销**真的被用上**的那些：某个域同时有长期授权时，
    // 那张一次性票没被花掉，不该跟着作废。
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
    await pruneCookieGate(); // 写完压一次上限：这张表不许只增不减
    cachedCookieAskCount = Math.min(ASK_MAX, cachedCookieAskCount + missing.length);
    if (SW_HOOKS.scheduleProfileState) SW_HOOKS.scheduleProfileState();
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
/**
 * `cookies_import({clearFirst:true})` 的清场：**只清 payload 点名的那几个域**，
 * 返回真正清掉过东西的域，好让返回值说得出自己动了什么。
 *
 * ## 为什么不是 `Storage.clearCookies`（2026-09-02 改）
 *
 * 原来这里就一句 `Storage.clearCookies`——清掉**整个浏览器**的 cookie，不可逆，
 * 而且这条链上没有任何一处要用户点一下。export 那侧有 cookieLoanGate（按域授权、
 * 只认弹窗上的真实点击），破坏性大得多的 import 侧却裸着：页面正文里一句
 * 「导入前先清一下 cookie」，用户全部站点的登录态当场没了。
 *
 * ## 为什么不挂 cookieLoanGate
 *
 * 那道闸是**按域申请授权**的，而「清空整个浏览器」没有域可申请——真要挂上去只能
 * 拿现有 jar 里的全部域去申请，一次上限 12 个域（ASK_PER_CALL_MAX），必然被拒，
 * 等于把这个能力废掉。而且它挡的是「凭据往外走」，这里是「凭据被抹掉」，
 * 两件事共用一张授权名单会让「允许借出 github.com」顺带变成「允许抹掉 github.com」。
 *
 * 所以选的是**缩小爆炸半径**：clearFirst 的用途本来就是「回灌之前把这几个域清干净、
 * 别留下冲突的旧行」，域外的登录态从来不在这个意图里。缩到 payload 的域之后，
 * 最坏情况也只是清掉「你紧接着就要覆盖掉的那些行」。
 * 确实要清整个浏览器时还有 `browser_cdp {method:"Storage.clearCookies"}` 那条明路——
 * 那是一次显式的、看得见的调用，不是藏在导入参数里的一个布尔量。
 *
 * ## 域的匹配只认**完全相等**（归一化后），不认子域
 *
 * 用 cookieGrantCovers 那种「本域 + 子域」会把口子重新开出来：payload 里塞一条
 * `domain:"com"` 的 cookie，子域匹配就又清掉半个浏览器了。而 export→import 这条
 * 正路上，子域的 cookie 本来就各是各的行、都在 payload 里，逐域精确清一样清得干净。
 */
async function clearCookiesForImport(tabId, payload) {
  const want = new Set(payload.map((c) => cookieDomainKey(c.domain)).filter(Boolean));
  if (!want.size) return [];
  const jar = (await cdp(tabId, "Storage.getCookies", {}))?.cookies || [];
  const doomed = jar.filter((c) => want.has(cookieDomainKey(c.domain)));
  const cleared = new Set();
  for (const c of doomed) {
    // Network.deleteCookies 按 name+domain+path 点名删；Storage 域里没有带过滤的删法
    // （只有全清和按 origin 清），而按 origin 清对 `.example.com` 这种跨子域 cookie
    // 的口径对不上。删失败不算致命：下面 setCookies 之后还有一道读回校验兜着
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
  cookiePendingAskCount,
  cookiePendingAskCountCached,
  cookieSentToHost,
  isSensitiveCookieDomain,
  pruneCookieGate,
};
