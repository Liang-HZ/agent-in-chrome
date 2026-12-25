// 按**内容形状**认凭据——补上「按字段名认」认不出的那一类。
//
// 起因（审计 2.7 末尾那条已知缺口）：`browser_cookies_export` 有一整套凭据保护
// （默认不回显、落 0600 文件只回路径、整个工具在完全档），但**同档位的两个工具
// 可以整个绕过它**：
//
//   browser_eval {expression:"document.cookie"}      → 返回值字段名叫 value，
//                                                       按字段名的那套认不出，前 200 字符原样落 trace
//   browser_cdp  {method:"Storage.getCookies"}       → 完整 cookie 数组直接进上下文
//
// 所以这里认的是**值长什么样**和**要的是什么**，与字段名无关：
//
//   · JWT —— `eyJ` 开头的三段式。`eyJ` 是 base64 的 `{"`，加上两个点几乎不可能误命中
//   · cookie 串 —— `a=1; b=2` 这种整串都是键值对的形状，要求 ≥2 对且整串匹配
//   · 意图 —— eval 的表达式提到 document.cookie / localStorage 之类，
//     或 cdp 调的是取 cookie 的命令。这一路是零误报的，而且能盖住
//     「只有一个 cookie，凑不满两对」这种内容判据够不着的情形
//
// **刻意不认「长长的随机十六进制/base64」**：那是误报的重灾区（哈希、id、
// 图片 data URI、minified 代码全长那样），把正常数据打成码比不打码更难用。
//
// 打码不是抹掉：`describe()` 会把**形状**如实说清楚（是什么、多长、cookie 有哪些名字），
// 因为「这个站有没有 sessionid」是正当问题，而回答它不需要值。

/** JWT：eyJ<header>.<payload>.<sig>。三段都要够长，避免 `eyJx.a.b` 这种巧合 */
const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/;

/**
 * cookie 串：整串都是 `名=值` 且至少两对。
 *
 * 整串匹配（^…$）是压误报的关键：正文里偶然出现一句 `a=1; b=2` 不该中招，
 * 只有「这个字符串**就是**一份 cookie jar」才算。两对起步同理——单个 `foo=bar`
 * 太常见了，认它等于把一切配置字符串都打成码。单 cookie 的情形由意图判据兜住。
 */
const COOKIE_JAR = /^[A-Za-z0-9_\-.~%]+=[^;=]*(?:;\s*[A-Za-z0-9_\-.~%]+=[^;=]*)+$/;

/**
 * 光看「整串都是键值对」还不够——`display=block; color=red` 也长这样。
 * 真正值得打码的 cookie 串里**至少有一个够长的不透明值**（会话 id、CSRF token），
 * 而 CSS 那种全是短词典词。所以再要求一条：某个值 ≥16 字符且是「token 字符集」
 * （没有空格、没有中文，就是那堆 base64/hex/URL 安全字符）。
 *
 * 顺带把 `lang=zh; theme=dark` 这类也放行了——它确实不是凭据，
 * 打了码只是让人看不见偏好设置，没有任何安全收益。
 */
const TOKENISH = /^[A-Za-z0-9_\-.%~+/=]{16,}$/;

function hasOpaqueValue(s) {
  return s.split(/;\s*/).some((p) => TOKENISH.test(p.slice(p.indexOf("=") + 1)));
}

/**
 * eval 的表达式**可能**在要凭据。这一路只用来给「内容判据够不着」的情形兜底
 * （`document.cookie` 只返回一个 cookie，凑不满两对），所以它必须窄。
 *
 * 真浏览器 e2e 抓到过一次误报，很说明问题：一段表达式**往** sessionStorage 里
 * 写采样数据、返回状态字符串 `"armed"`，被这条判据当成了要凭据，5 个字符的
 * `"armed"` 被打成 `<凭据已隐去>`。所以：
 *   · 只留 document.cookie 与 web storage 两样——它们是真装凭据的地方
 *   · 去掉 `\bcredentials\b`：`fetch(url, {credentials:"include"})` 满地都是，
 *     和「返回值是凭据」毫无关系，留着就是给每个带 cookie 的 fetch 判死刑
 *   · 去掉 indexedDB / __NEXT_DATA__：前者返回的是句柄不是值，后者太投机
 * 光靠它还不够窄，所以调用侧再加一道长度闸（见 INTENT_MIN）。
 */
const CRED_EXPR = /document\s*\.\s*cookie|(?:local|session)Storage/i;

/*
 * 意图判据触发打码的最短长度：短到装不下一个会话凭据的返回值一律放行——
 * 宁可漏掉 `sid=x` 这种玩具值，也不能把正常的状态字符串打成码。
 * 内容判据（JWT / cookie 串）不受这条限制，它认的是形状，本来就自带长度要求。
 */
/**
 * 意图判据触发打码的最短长度。
 *
 * 「提到了 storage」不等于「返回的是凭据」——上面那个 `"armed"` 就是活例子。
 * 短到装不下一个会话凭据的返回值一律放行：宁可漏掉 `sid=x` 这种玩具值，
 * 也不能把正常的状态字符串打成码。内容判据（JWT / cookie 串）不受这条限制，
 * 它认的是形状，本来就自带长度要求。
 */
export const INTENT_MIN = 16;

/** 取 cookie 的 CDP 命令。Network.getAllCookies 已废弃但照样能调，一并算上 */
const CRED_CDP = /^(?:Storage\.getCookies|Network\.get(?:All)?Cookies|Storage\.setCookies)$/;

/*
 * 这个字符串本身像不像凭据。
 * 只认前面说的两种形状——宁可漏，不可把正常数据打成码。
 */
export function looksLikeSecret(s) {
  if (typeof s !== "string") return false;
  // 太短的不看：够不上 JWT，也凑不出两对 cookie，只会带来误报
  if (s.length < 24) return false;
  if (JWT.test(s)) return true;
  // cookie jar 判据对整串生效，先掐掉首尾空白免得被一个换行废掉
  const t = s.trim();
  return COOKIE_JAR.test(t) && hasOpaqueValue(t);
}

/*
 * eval 的表达式是不是在要凭据。
 * 这一路**看意图不看结果**，所以 `document.cookie` 只返回一个 cookie（凑不满两对）
 * 时照样拦得住。
 * 只剥离枚举 storage 键名/长度的只读元信息模式（不含 Object.values/entries/JSON.stringify）；
 * 返回值自身仍受 hasSecrets/redactSecrets 内容形状扫描保护。
 */
const SAFE_STORAGE_META =
  /\bObject\s*\.\s*(?:keys|getOwnPropertyNames)\s*\(\s*(?:(?:window|globalThis)\s*\.\s*)?(?:local|session)Storage\s*\)|\b(?:(?:window|globalThis)\s*\.\s*)?(?:local|session)Storage\s*\.\s*length\b/g;

export function exprWantsSecrets(expression) {
  if (typeof expression !== "string") return false;
  const stripped = expression.replace(SAFE_STORAGE_META, "");
  return CRED_EXPR.test(stripped);
}

/* cdp 的 method 是不是在取 cookie */
export function methodWantsSecrets(method) {
  return typeof method === "string" && CRED_CDP.test(method);
}

/*
 * 把一个凭据值描述成「说得清形状、给不出值」的字符串。
 *
 * cookie 串会把**名字**列出来：「这个站登录了吗」「有没有 csrftoken」是正当问题，
 * 回答它不需要值。名字最多列 12 个，免得一个塞了几十个 cookie 的站把摘要撑爆。
 */
export function describe(v) {
  if (typeof v !== "string") return `<凭据已隐去（${typeof v}）>`;
  const s = v.trim();
  if (COOKIE_JAR.test(s) && hasOpaqueValue(s)) {
    const names = s.split(/;\s*/).map((p) => p.split("=")[0]).filter(Boolean);
    const shown = names.slice(0, 12).join("、");
    const more = names.length > 12 ? `…等 ${names.length} 项` : "";
    return `<cookie 串，${names.length} 项：${shown}${more}；值已隐去，共 ${v.length} 字符>`;
  }
  if (JWT.test(v)) return `<含 JWT，值已隐去，共 ${v.length} 字符>`;
  return `<凭据已隐去，共 ${v.length} 字符>`;
}

/**
 * 递归地把结构里像凭据的字符串换成描述。返回 `{value, hit}`，
 * hit 表示动过手脚——调用方据此决定要不要在返回值里加一句说明。
 *
 * 深度上限和 trace 那边一致（6 层）：再深的结构本来就超出摘要能表达的范围。
 */
export function redactSecrets(node, depth = 0) {
  let hit = false;
  const walk = (n, d) => {
    if (d > 6 || n == null) return n;
    if (typeof n === "string") {
      if (looksLikeSecret(n)) {
        hit = true;
        return describe(n);
      }
      return n;
    }
    if (Array.isArray(n)) return n.map((x) => walk(x, d + 1));
    if (typeof n === "object") {
      const out = {};
      for (const [k, v] of Object.entries(n)) out[k] = walk(v, d + 1);
      return out;
    }
    return n;
  };
  const value = walk(node, depth);
  return { value, hit };
}

/*
 * 把 cookie **对象**里的值隐去，名字/域名/属性照留。
 *
 * `Storage.getCookies` 回的是 `[{name,value,domain,httpOnly,…}]`——值是结构化的，
 * 上面那套按字符串形状认的判据够不着它（单个 cookie value 就是一串随机字符，
 * 和普通 id 长得一样，认它必然误报一片）。所以这条按**结构**认：
 * 一个对象同时有 name 和 value，且 value 是字符串，那它就是一条 cookie。
 *
 * 保留 name/domain 是刻意的，和 browser_cookies_export 的默认返回值一个口径：
 * 「这个站登录了吗、有几条、哪些是 httpOnly」都答得上来，唯独值给不出去。
 */
export function redactCookieObjects(node, depth = 0) {
  let hit = false;
  const walk = (n, d) => {
    if (d > 6 || n == null) return n;
    if (Array.isArray(n)) return n.map((x) => walk(x, d + 1));
    if (typeof n !== "object") return n;
    const isCookie = typeof n.name === "string" && typeof n.value === "string";
    const out = {};
    for (const [k, v] of Object.entries(n)) {
      if (isCookie && k === "value") {
        hit = true;
        out[k] = `<值已隐去，${v.length} 字符>`;
      } else out[k] = walk(v, d + 1);
    }
    return out;
  };
  const value = walk(node, depth);
  return { value, hit };
}

/*
 * 「有没有」和「换掉」分开：`hasSecrets` / `hasCookieObjects` 只判有没有，不重建结构；
 * 两个 redact 函数才做替换。判据完全复用同一套规则，两处只有「命中之后做什么」不同——
 * 判据本身绝不能在这里另写一套，否则总有一天它们会认得不一样。
 */
/**
 * 「有没有」和「换掉」分开：这两个只判有没有，不重建结构。
 *
 * redactSecrets / redactCookieObjects 每次都把整棵树深拷贝一遍——而绝大多数返回值里
 * 一条凭据都没有，那两份拷贝当场就扔了。browser_eval 拉几 MB DOM 时就是两份 MB 级垃圾
 * （实测见 P3 的微基准）。判据完全复用上面那两个函数的规则，两处只有「命中之后做什么」
 * 不同——判据本身绝不能在这里另写一套，否则总有一天它们会认得不一样。
 */
export function hasSecrets(node, depth = 0) {
  const walk = (n, d) => {
    if (d > 6 || n == null) return false;
    if (typeof n === "string") return looksLikeSecret(n);
    if (Array.isArray(n)) return n.some((x) => walk(x, d + 1));
    if (typeof n === "object") return Object.values(n).some((v) => walk(v, d + 1));
    return false;
  };
  return walk(node, depth);
}

/* 结构里有没有 cookie 对象（同 redactCookieObjects 的判据：同时有字符串 name 和 value） */
export function hasCookieObjects(node, depth = 0) {
  const walk = (n, d) => {
    if (d > 6 || n == null) return false;
    if (Array.isArray(n)) return n.some((x) => walk(x, d + 1));
    if (typeof n !== "object") return false;
    if (typeof n.name === "string" && typeof n.value === "string") return true;
    return Object.values(n).some((v) => walk(v, d + 1));
  };
  return walk(node, depth);
}
