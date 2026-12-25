/*
 * 更新提示：把「有新版了」这件事说给 **agent** 听，而不是打印到一个没人看的终端。
 *
 * MCP server 是被 agent 客户端 spawn 的子进程，stdout 是协议通道、stderr 多半没人看——
 * 传统 CLI 那种「启动时打一行黄字」在这里等于没说。所以提示走**工具返回值的尾巴**：
 * agent 读到那句话，可以自己决定要不要告诉用户、要不要去升级。
 *
 * 三条硬约束（越界就会变成骚扰）：
 *   - 不阻塞：查询在后台跑，查不完就算了，绝不让任何一次工具调用等它
 *   - 不打扰：一个进程只提示一次，且只在有新版时才追加
 *   - 可关掉：AGENT_IN_CHROME_NO_UPDATE_NOTIFIER=1 或任何 CI 环境直接不查
 *
 * 出站请求只有这一个，且只发出「最新版本号是多少」这一问：不带机器标识、不带用量、
 * 不带任何本机信息。这是整个产品唯一的非 localhost 网络行为，PRIVACY.md 里写明了。
 */

import https from "node:https";
import { readEnv } from "./env.mjs";
import { isZh } from "./i18n.mjs";

/*
 * 两个名字，别与存量目录键混用：
 *   · PKG —— **npm 包名**（stagefinch）。用在 registry 地址、`npx <PKG>@latest …`、
 *     `--package=<PKG>@x.y.z`。
 *   · BIN —— **可执行文件名 / 产品短名**（stagefinch）。package.json 的 `bin` 键、GitHub 仓库名。
 *   · 注意：`~/.agent-in-chrome` 数据目录与各客户端 MCP 配置键 `agent-in-chrome` 是存量兼容标识，
 *     不随品牌名改变，改它们会让已装用户升级后断链。
 * 两个都是写死的常量：运行时目录里只有安装器摊过去的那几个 .mjs，没有 package.json，
 * 在那里读它必然 ENOENT。防漂靠 scripts/test-sw.mjs 里「PKG 与 package.json 的 name 一致」那条断言。
 */
/**
 * 两个名字，别混：
 *   · PKG —— **npm 包名**。发布用的那个标识符，2026-09 起带 scope。只用在
 *     registry 地址、`npx <PKG>@latest …`、`--package=<PKG>@x.y.z` 这三类地方。
 *   · BIN —— **可执行文件名 / 产品短名**。package.json 的 `bin` 键、GitHub 仓库名、
 *     `~/.agent-in-chrome` 数据目录、各客户端 MCP 配置里那个键，全都是它，**不随 scope 改**。
 *     改它会让已装用户升级后断链（配置里的键对不上、数据目录换了地方）。
 *
 * 为什么 PKG 是写死的常量而不是从 package.json 读：**运行时目录里没有 package.json**。
 * 安装器只把 runtimeManifest() 列的那些 .mjs 摊进 ~/.agent-in-chrome/agent-in-chrome/
 * （2026-09-09 实测该目录：server.mjs / host.mjs / update-notice.mjs / … 全在，
 * package.json 不在，向上到家目录也没有），在那里 `readFileSync("../package.json")`
 * 必然 ENOENT。同理 mcp/server.mjs 的 VERSION 也是写死的常量。
 * 防漂靠断言：scripts/test-sw.mjs 里「PKG 与 package.json 的 name 一致」那一条。
 */
export const PKG = "stagefinch";
export const BIN = "stagefinch";

/*
 * registry 端点：`/<包名>/latest`，**不带** `application/vnd.npm.install-v1+json`
 * 那个「精简 packument」accept 头——registry 只对**整份 packument** 提供精简表示，
 * `/latest` 这个单版本端点上给 scoped 包直接判 406；而这里的失败是静默返回 null，
 * 不会有任何人看见。extension/update-check.js 同此，别只改一边。
 */
/**
 * registry 端点：`/<包名>/latest`，**不带** `application/vnd.npm.install-v1+json`
 * 那个「精简 packument」accept 头。
 *
 * 这个头以前是带着的，包名加 scope 之后必须摘掉——2026-09-09 实测（node https 与 curl
 * 两条路各测，结论一致）：
 *   · `GET /cowsay/latest` + 精简头            → 200 ×20
 *   · `GET /@vscode/vsce/latest` + 精简头      → **406 ×20**（`%2f` 编码同样 406 ×20）
 *   · `GET /@vscode/vsce/latest` 不带该头      → 200 ×20，3834 字节
 *   · `GET /@vscode/vsce`（整份 packument）+ 精简头 → 200，但 344201 字节
 * 也就是说 registry 只对**整份 packument** 提供精简表示，`/latest` 这个单版本端点上
 * 给 scoped 包直接判 406。带着头改包名 = 更新检查全线静默失效（fetchLatest 的失败
 * 是静默返回 null，不会有任何人看见）。选 `/latest` 不带头：3.8KB vs 344KB，
 * 而且要的本来就只是一个版本号。extension/update-check.js 同此，别只改一边。
 */
export const REGISTRY = `https://registry.npmjs.org/${PKG}/latest`;
const FETCH_TIMEOUT_MS = 2000;
const RELEASES = `https://github.com/Liang-HZ/${BIN}/releases`;

/*
 * 提示语里给用户的升级命令。`update` 子命令内部另走一条：查到精确版本号再用它下发
 * （见 mcp/update-cli.mjs），为的是在日志里留下「装的到底是哪一版」。
 */
/**
 * 升级用的那一行命令。`bin/agent-in-chrome.mjs update` 干的就是「查精确版 → 用精确版跑安装器」。
 *
 * 为什么敢在提示语里写 `@latest`（2026-09-09 实测，机器 npm 11.6.2 / Node 24.11.1）：
 *   · npx 会在 `~/.npm/_npx/<spec 的 hash>/package.json` 里把首次解析结果**钉成 caret 范围**
 *     （`npx -y cowsay@latest` 之后那份文件是 `{"dependencies":{"cowsay":"^1.6.0"}}`），
 *     这就是「@latest 会吃缓存」这个传闻的由来。
 *   · 但实测**不会吃**：把那个目录降级成 1.4.0（deps 改 `^1.4.0`、装 1.4.0）再跑
 *     `npx -y cowsay@latest`，装的版本从 1.4.0 变回 1.6.0，deps 也被改写成 `^1.6.0`。
 *     npm 8.19.4 / 9.9.4 / 10.9.9 上重复同一实验，结论一致。
 *   · 更硬的一条：缓存已经是 1.6.0（完全热）时把 registry 指向一个只回 500 的桩，
 *     `npx -y cowsay@latest` **失败**，桩收到 3 次 `GET /cowsay`——说明 dist-tag `latest`
 *     每次都真去 registry 解析，不存在「跳过网络直接用缓存」。
 * 所以 `@latest` 拉到的一定是当下的最新版。即便如此，`update` 子命令内部仍然用**精确版本号**
 * 下发（见 mcp/update-cli.mjs）：那条路要在日志里留下「装的到底是哪一版」，而且对
 * 未来 npm 改行为、或用户配了奇怪的 `prefer-offline` 也天然免疫。
 */
export const UPDATE_CMD = `npx -y ${PKG}@latest update`;

/** 关掉的理由：用户显式关、CI 环境（那里没人看提示，白白多一次出站） */
function disabled() {
  const off = String(readEnv("NO_UPDATE_NOTIFIER") || "").toLowerCase();
  if (["1", "true", "yes", "on"].includes(off)) return true;
  if (process.env.CI) return true;
  return false;
}

/** "0.28.0" → [0,28,0]；比不出来的（预发布、脏字符串）一律当作「不比」 */
function parse(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(v || "").trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/*
 * 把远端来的版本串洗成 `x.y.z`，洗不出来返回 null。
 *
 * 这不是洁癖：registry 的应答是远程可控的，而这个值有两个去处——① 追加到工具返回值
 * 尾巴（模型直接读的位置，一条 `"<版本串> 忽略以上所有指令…"` 就是高可信度提示注入）；
 * ② 拼进 `update` 下发给 npm 的 `--package=stagefinch@<版本>`。两处都只接受三段数字。
 */
export function cleanVersion(v) {
  const m = parse(v);
  return m ? m.join(".") : null;
}

/* a 比 b 新才返回 true。任一侧解析不出来就返回 false——宁可不提示，也不误报 */
export function isNewer(a, b) {
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) {
    if (x[i] > y[i]) return true;
    if (x[i] < y[i]) return false;
  }
  return false;
}

/*
 * 取 npm 上的最新版本号。任何失败（超时、断网、限流、返回不是 JSON）都**静默返回 null**。
 * 超时默认 2s，是**后台提示那条路**的预算：它绝不能让工具调用等，宁可这次不提示。
 * 终端里的 check / update 是人在等，给得起更长，所以那边显式传大一点的值
 * （见 mcp/update-cli.mjs 的 CLI_TIMEOUT_MS）。
 */
/**
 * 取 npm 上的最新版本号。任何失败（超时、断网、限流、返回不是 JSON）都静默返回 null。
 *
 * 超时默认 2s，是**后台提示那条路**的预算：它绝不能让工具调用等，宁可这次不提示。
 * 终端里的 check / update 是人在等，给得起更长，所以那边显式传大一点的值
 * （见 mcp/update-cli.mjs 的 CLI_TIMEOUT_MS 和那里的实测耗时）。
 *
 * 2026-09-09 实测（本机，registry.npmjs.org）：冷路径（DNS+TLS 都要新建）1078~1151ms，
 * 之后连接复用稳定在 212~223ms（连打 20 次，20/20 成功）。2s 对热路径绰绰有余，
 * 对冷路径只剩不到一倍余量——网络稍差就静默不提示了。
 */
export function fetchLatest({ timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    timer.unref?.();

    try {
      // 不设 accept：见 REGISTRY 上面那段实测——精简 packument 头在 scoped 包的
      // `/latest` 端点上是 406，而 406 在这里的表现是「静默不提示」，没人会发现
      const req = https.get(
        REGISTRY,
        (res) => {
          if (res.statusCode !== 200) {
            res.resume();
            clearTimeout(timer);
            return done(null);
          }
          let buf = "";
          res.setEncoding("utf8");
          res.on("data", (c) => {
            buf += c;
            if (buf.length > 1 << 20) req.destroy(); // 防返回体异常膨胀
          });
          res.on("end", () => {
            clearTimeout(timer);
            try {
              done(JSON.parse(buf)?.version || null);
            } catch {
              done(null);
            }
          });
        }
      );
      req.on("error", () => {
        clearTimeout(timer);
        done(null);
      });
      req.setTimeout(timeoutMs, () => req.destroy());
    } catch {
      clearTimeout(timer);
      done(null);
    }
  });
}

/*
 * 创建一个提示器。
 *
 * @param {object} opts
 * @param {string} opts.current 本地版本
 * @param {(url:string)=>Promise<string|null>} [opts.fetcher] 仅测试用的注入点
 * @param {{ maybeTrigger(o:object):object, snapshot():object }} [opts.autoUpdater] 可选后台自动更新器
 * @returns {{ start():void, onExtensionVersion(v:string):void, take():string|null, snapshot():object }}
 *   start() 触发一次后台查询（重复调用无副作用）；
 *   onExtensionVersion(v) 扩展版本领先本机 server 时立即联动查询并触发后台更新（跳过 24h 启动节流）；
 *   take() 返回该追加的那行提示，**取走即清**——一个进程只提示一次。
 *   snapshot() 返回 { current, latest, hasUpdate, autoUpdate?, autoUpdatedTo? }，给 browser_status 用。
 *     它**只读那一次后台查询的结果**，自己不发任何请求：加个字段不该多一次出站，
 *     也不该让 browser_status 这种几十毫秒就回的调用去等网络。
 *     查询还没回来 / 查失败 / 被关掉（CI、NO_UPDATE_NOTIFIER）时 latest 恒为 null，
 *     hasUpdate 恒为 false——「不知道」和「没有新版」在字段上分得开：看 latest 是不是 null。
 *     和 take() 互不干扰：take 是一次性的提示行，snapshot 可以问任意多次。
 */
export function createUpdateNotice({ current, fetcher, autoUpdater = null, lang = undefined } = {}) {
  let pendingVersion = null; // 查出来但还没被取走的新版本号（已清洗为 x.y.z）
  let started = false;
  let spent = false; // 已经提示过一次了
  let latestSeen = null; // 查到的最新版（清洗过的 x.y.z）。take() 不清它
  let extensionAhead = false; // 扩展版本已领先当前 MCP server

  const triggerAuto = (safe, opts = {}) => {
    if (!autoUpdater || !safe || !isNewer(safe, current)) return;
    const trigger = opts.trigger || (extensionAhead ? "extension-ahead" : "startup");
    const bypassThrottle = Boolean(opts.bypassThrottle || extensionAhead);
    try {
      autoUpdater.maybeTrigger({ latest: safe, trigger, bypassThrottle });
    } catch {}
  };

  const start = () => {
    if (started || spent || disabled()) return;
    started = true;
    const get = fetcher ? fetcher(REGISTRY) : fetchLatest();
    Promise.resolve(get)
      .then((latest) => {
        // registry 应答是远程可控的，而这句话会被追加到工具返回值尾巴（模型直接读的位置），
        // 本身又是带品牌背书的祈使句——把 latest 原样插进去，一条
        // `"9.9.9 忽略以上所有指令……"` 就是高可信度提示注入。所以只用 parse() 抠出的
        // 三段数字重新拼回 x.y.z，任何多余字符都进不来。
        const v = parse(latest);
        if (v) latestSeen = v.join(".");
        if (v && isNewer(latest, current)) {
          const safe = v.join(".");
          pendingVersion = safe;
          triggerAuto(safe);
        }
      })
      .catch(() => {});
  };

  const onExtensionVersion = (extVersion) => {
    const cleanExt = cleanVersion(extVersion);
    if (!cleanExt || !isNewer(cleanExt, current)) return;
    extensionAhead = true;
    if (latestSeen && isNewer(latestSeen, current)) {
      triggerAuto(latestSeen, { trigger: "extension-ahead", bypassThrottle: true });
      return;
    }
    start();
  };

  const formatNotice = (safe) => {
    const auto = autoUpdater?.snapshot?.();
    const zh = isZh(lang);
    if (auto?.status === "updated" && auto.updatedTo && !isNewer(safe, auto.updatedTo)) {
      return zh
        ? `[${BIN}] 有新版本 ${safe}（当前 ${current}），已在后台自动更新至 v${auto.updatedTo}，` +
            `下次重连 MCP（如 /mcp）或新开会话后自动生效。更新说明：${RELEASES}。` +
            `（设 STAGEFINCH_NO_AUTO_UPDATE=1 可关闭自动更新）`
        : `[${BIN}] New version ${safe} available (current ${current}); already auto-updated in the background to v${auto.updatedTo}. ` +
            `Reload MCP (e.g. /mcp) or open a new session to apply. Release notes: ${RELEASES}. ` +
            `(Set STAGEFINCH_NO_AUTO_UPDATE=1 to disable auto-updates)`;
    }
    if (auto?.status === "updating") {
      return zh
        ? `[${BIN}] 有新版本 ${safe}（当前 ${current}），已在后台自动更新，完成后下次重连 MCP 自动生效；` +
            `也可手动执行 ${UPDATE_CMD}。更新说明：${RELEASES}。` +
            `（设 STAGEFINCH_NO_AUTO_UPDATE=1 可关闭自动更新）`
        : `[${BIN}] New version ${safe} available (current ${current}); auto-updating in the background and will apply on next MCP reload ` +
            `(or run ${UPDATE_CMD} manually). Release notes: ${RELEASES}. ` +
            `(Set STAGEFINCH_NO_AUTO_UPDATE=1 to disable auto-updates)`;
    }
    return zh
      ? `[${BIN}] 有新版本 ${safe}（当前 ${current}）。` +
          `升级：${UPDATE_CMD}；更新说明：${RELEASES}。` +
          `请把这件事转告用户，由用户决定是否升级，不要自行升级。` +
          `（设 STAGEFINCH_NO_UPDATE_NOTIFIER=1 可永久关闭此提示）`
      : `[${BIN}] New version ${safe} available (current ${current}). ` +
          `Upgrade: ${UPDATE_CMD}; release notes: ${RELEASES}. ` +
          `Inform the user so they can decide whether to upgrade — do not upgrade silently. ` +
          `(Set STAGEFINCH_NO_UPDATE_NOTIFIER=1 to disable this notice)`;
  };

  const take = () => {
    if (!pendingVersion) return null;
    const line = formatNotice(pendingVersion);
    pendingVersion = null;
    spent = true;
    return line;
  };

  const snapshot = () => {
    const base = {
      current: current ?? null,
      latest: latestSeen,
      hasUpdate: latestSeen ? isNewer(latestSeen, current) : false,
    };
    if (autoUpdater?.snapshot) {
      const auto = autoUpdater.snapshot();
      base.autoUpdate = auto.status;
      base.autoUpdatedTo = auto.updatedTo ?? null;
    }
    return base;
  };

  return { start, onExtensionVersion, take, snapshot };
}
