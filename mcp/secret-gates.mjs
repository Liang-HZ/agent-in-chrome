// 凭据返回值打码、落盘前凭据拒写与观察档参数级提档闸

import { REVEAL_REQUIRES_FULL, PARAM_REQUIRES_FULL } from "./tool-tiers.mjs";
import {
  exprWantsSecrets,
  methodWantsSecrets,
  redactSecrets,
  redactCookieObjects,
  hasSecrets,
  hasCookieObjects,
  describe,
  INTENT_MIN,
} from "./secret-shape.mjs";

const COOKIE_ATTR_KEYS = /"(?:httpOnly|sameSite|partitionKey|sourceScheme|expires|domain|secure)"\s*:/;

function createSecretGates({ getByName, getConfig }) {
  /**
   * revealSecrets 是凭据面：request_detail / as_curl 登记在观察档（看请求元数据是观察），
   * 但带上这个参数会把网络层原始 Cookie / Authorization 放进返回值。观察档下一律拒绝
   * ——不拦这一条，「观察」和从前的 readonly 一样是假的（审计 2.5/第 5 节）。
   * 返回错误文案；null 表示放行。
   */
  /**
   * browser_eval / browser_cdp 的返回值凭据闸。
   *
   * 这两个是**逃生舱**，能力上就该什么都读得到；问题在于它们从前把凭据读回来时
   * 和读回一段正文没有任何区别——`browser_cookies_export` 那一整套保护
   * （默认不回显、落 0600 文件、整个工具在完全档）被同档位的兄弟工具整个绕过。
   *
   * 所以这里补的不是「不许读」，是**读到了要说出来，要原文得显式开口**，
   * 和 cookies_export 完全同一条规矩。三路判据：
   *
   *   · 意图 —— 表达式提到 document.cookie / localStorage，或 method 是取 cookie 的命令。
   *     零误报，而且盖得住「只有一个 cookie、凑不满内容判据」的情形
   *   · 内容 —— 返回值里出现 JWT 或 cookie 串（藏在任意层的 JSON 里也认得出）
   *   · 结构 —— cookie 对象数组（Storage.getCookies 的形状），按 name+value 认
   *
   * **落盘那条路不受影响**：走 outFile 时明文由本进程直接写成 0600 文件，
   * 压根不进上下文，而这道闸排在落盘之后，那时 data 已经是文件摘要了。
   */
  function guardSecretResult(name, data, rawArgs) {
    if (!data || typeof data !== "object" || Array.isArray(data)) return data;
    // 显式要原文。档位闸（revealDenied）已经在前面把观察档挡掉了。
    //
    // **只有 inputSchema 里真的声明了 revealSecrets 的工具认这个参数**（2026-09-06 把
    // 原来写死的 `name !== "browser_console"` 换成这条因果判据）。缘起是 console：
    // 它的 schema 里根本没有这个参数——而 schema 是给模型看的说明、不是校验器，
    // MCP 的 arguments 原样送到这里；它又不在 REVEAL_REQUIRES_FULL 里，于是连档位闸
    // 都不管它，一句 `browser_console {revealSecrets:true}` 就能把页面 console.log 出来
    // 的整份 cookie jar 明文捞进上下文。当时是给 console 加了一条特例，而 0.54.0 给
    // `browser_wait_for` 挂 secretGuard 时（它的 schema 里同样没有这个参数），同一个坑
    // 立刻又摆在面前——说明特例是错的解法。按「因果绑定优先于特化代码」：认的是
    // **这个工具自己声明过这个开关**，多一个挂 secretGuard 的工具，这条不用改也不会漏。
    const declaresReveal = !!getByName(name)?.inputSchema?.properties?.revealSecrets;
    if (rawArgs?.revealSecrets === true && declaresReveal) return data;

    // 意图判据只对「入参里说得出自己要什么」的那两个工具成立。browser_console 没有
    // 这样的入参（它回的是页面自己打进去的东西），所以只走内容 / 结构两道——
    // 拿意图那条去套它只会把一整批正常日志一起盖掉。写成显式三分支而不是二选一，
    // 是为了下一个给工具挂 secretGuard 的人一眼看见「你的工具落在哪一档」。
    const intent =
      name === "browser_eval"
        ? exprWantsSecrets(rawArgs?.expression)
        : name === "browser_cdp"
          ? methodWantsSecrets(rawArgs?.method)
          : // wait_for 的 js 是同一类「入参里说得出自己要什么」的东西：它在扩展侧内联进
            // Runtime.evaluate 跑，`js:"document.cookie"` 的返回值原样落在 jsValue 上。
            // 判据和 eval 共用一支（exprWantsSecrets），别另写一份——两份判据迟早岔开。
            name === "browser_wait_for"
            ? exprWantsSecrets(rawArgs?.js)
            : false;

    // 先只判「有没有」，命中了才重建结构。两道 redact 各会把整棵树深拷贝一遍，
    // 而绝大多数返回值一条凭据都没有——那两份拷贝建出来就是为了当场扔掉。
    let out = data;
    let hit = false;
    if (hasSecrets(out)) ({ value: out, hit } = redactSecrets(out));
    const hasSnap = Object.prototype.hasOwnProperty.call(out, "snapshot");
    const cookieTarget = hasSnap
      ? (() => {
          const { snapshot: _s, ...rest } = out;
          return rest;
        })()
      : out;
    if (hasCookieObjects(cookieTarget)) {
      const byObj = redactCookieObjects(cookieTarget);
      out = hasSnap ? { ...byObj.value, snapshot: out.snapshot } : byObj.value;
      hit = hit || byObj.hit;
    }

    // 意图命中但内容/结构都没认出来（比如站点只有一个 cookie，凑不满两对），
    // 那就把载荷按形状交代。**只动够长的字符串**：
    //   · 短字符串装不下会话凭据 —— 真浏览器 e2e 抓到过，一段往 sessionStorage 写
    //     采样数据、返回 "armed" 的表达式被打成了 <凭据已隐去>，纯粹的误伤
    //   · 结构化返回值交给内容/结构那两道 —— 意图这一路太粗，凭它整个盖掉一个对象
    //     会把「读了下 localStorage 的某个配置项」也一起废掉
    if (intent && !hit) {
      // jsValue 是 browser_wait_for 的返回字段（`{matched, jsValue, …}`）。漏掉它，
      // 上面那支意图判据就白判了——这正是 2026-09-06 实测到的那条明文路。
      for (const f of ["value", "result", "json", "jsValue"]) {
        if (typeof out[f] === "string" && out[f].length >= INTENT_MIN) {
          out = { ...out, [f]: describe(out[f]) };
          hit = true;
        }
      }
    }
    if (!hit) return data;
    return {
      ...out,
      secretsWithheld: true,
      secretsNote:
        "返回值里认出了凭据（cookie / JWT），值已隐去、形状照给——它等价于可直接冒用的登录态。" +
        "要搬运登录态请用 browser_cookies_export（带 outFile 落成仅本人可读的文件，明文不经过你）；" +
        // 指错出路比不指更贵——模型会拿着一个不存在的参数反复重试。所以判据和上面
        // 那道闸用的是同一个：**这个工具自己的 schema 里到底有没有 revealSecrets**。
        // console 没有（它回的是页面自己打进控制台的东西），wait_for 也没有
        //（它的 jsValue 是主世界求值结果）——给它们开回显开关等于绕开档位闸
        //（那个闸登记在 tool-tiers.mjs 里）。
        (declaresReveal
          ? "确实要在上下文里看明文，重跑一次并带 revealSecrets:true。"
          : name === "browser_console"
            ? "这一条是页面自己打进控制台的，没有回显开关；确实要明文就用 browser_eval 显式去取（那条路有档位闸看着）。"
            : "这个工具没有回显开关（它的 inputSchema 里就没有 revealSecrets，传了也不算数）；" +
              "确实要明文就用 browser_eval 显式去取（那条路有档位闸看着）。"),
    };
  }

  /*
   * 落盘前的凭据闸：这坨**即将写进文件**的东西里有没有凭据。命中就返回错误文案，
   * null 表示放行。
   */
  /**
   *
   * ## 为什么非有不可（根因是顺序，不是判据）
   *
   * runTool 里落盘（saveToFile）排在凭据闸（guardSecretResult）**前面**。上面那段注释
   * 一直把这个顺序当成一个特性——「明文由本进程直接写成 0600 文件、不进上下文，那条路
   * 本来就是安全的」。它只说对了一半：**磁盘上那份完全没人管**。
   *
   * 2026-08-19 本机实测（CDP 模式，headless，往 example.com 种了一个 httpOnly 的
   * SESSION 和一个普通的 VISIBLE，值里埋标记串）：
   *
   *   · `browser_eval {expression:"document.cookie", outFile}`   → 明文**落盘**
   *   · `browser_cookies_export {domains, outFile}`              → 明文落盘（含 httpOnly）
   *   · `browser_cdp {method:"Storage.getCookies", outFile}`     → 没落盘（cdp_raw 的
   *     fileField 是 `json`，而那个字段没被填充，文件里只有 4 字节的 `null`）
   *
   * **2026-08-31：第三条那句「没落盘」当年读错了性质。** 它不是这道闸拦住的，是
   * `browser_cdp` 的 outFile **整个是坏的**——任何内容都只写得出 4 字节的 `null`
   * （见 pickFileField）。也就是说这条路当时之所以安全，纯属功能失效的副产品：
   * 那次实测里这道闸**一次都没被触发过**，它守没守得住从来没验过。
   *
   * 修好 outFile 的同一次改动因此必须把这条路一起验：`Storage.getCookies` 的返回体是
   * `{cookies:[{name,value,domain,…}]}`，走的是上面 `redactCookieObjects` 那一路
   * （不是 JWT / 整串 cookie 那一路），意图判据 `methodWantsSecrets` 是第二道。
   * 两条都由 e2e 的「cdp+outFile 取 cookie 被拒、且一个字节没落盘」钉住——
   * 这条断言红了就意味着刚刚开出了一个真的凭据外泄口子，不是「测试太严」。
   *
   * 而 agent 在 Claude Code 这类客户端里有 Bash，落盘之后 `cat` 一下就进上下文了。
   * 于是「页面提示词注入 → eval 读 cookie 写盘 → 读文件」是一条闭合链，中间没有任何
   * 一处要用户点一下。另一条链（cookies_export）已经由扩展侧的按域授权闸挡住
   * （extension/sw.js 的 cookieLoanGate），这里补的是 eval 这一条。
   *
   * 落盘的文件还**没有任何自动清理**：pruneCookieDir 只清默认目录里符合命名规律的那些，
   * agent 用 outFile 指到任意路径写下的东西永远留在盘上。写进去一次就是永久驻留。
   *
   * ## 为什么是「拒绝」而不是「打码后落盘」
   *
   * 打码后落盘 = 用户以为自己拿到了一份数据，实际拿到的是一份 `<已隐去>`——正是这个
   * 项目最不能出的那类「不报错、悄悄做错事」。所以命中就整个拒绝，一个字节都不写。
   *
   * ## 为什么 `revealSecrets:true` 不能绕过这一道
   *
   * 返回值那一道（guardSecretResult）认这个参数，是因为**上下文是看得见的**：明文回到
   * 对话里，用户翻一眼就知道 agent 拿了什么。磁盘不是——那份文件没人看、没人清、
   * 出了这次对话还在。所以这一道只认「用户点过」这一种授权，而那个授权在扩展弹窗上，
   * 走 browser_cookies_export 那条路。加一个模型自己就能填的参数来解锁它，等于没有闸。
   *
   * ## 判据比 guardSecretResult **窄**，因为拒绝和打码不是一回事
   *
   * 打码打错了只是难用，拒绝拒错了是把正常能力废掉——而 `browser_eval` + outFile 的主业
   * 是批量 DOM 读取和导出大段正文，那些必须照常能跑。所以：
   *
   *   · 内容判据（redactSecrets：JWT / 整串 cookie jar）原样复用，它本来就是按「宁可漏
   *     不可误报」设计的
   *   · 意图判据（exprWantsSecrets / methodWantsSecrets）原样复用，再叠一道 INTENT_MIN
   *     长度闸——和 guardSecretResult 里那条同源，挡的是 `"armed"` 那种误伤
   *   · 结构判据（redactCookieObjects：对象同时有 name 和 value）**不能直接拿来拒绝**：
   *     `[...inputs].map(i=>({name:i.name,value:i.value}))` 这种表单快照满地都是，凭它
   *     拒绝会把一个正当用法整个废掉。所以再要一条确认——载荷里出现 cookie 独有的属性名
   *     （httpOnly / sameSite / partitionKey / domain+secure 这些），才算认出 cookie 数组
   */

  function fileSecretDenied(name, raw, payload, rawArgs, outFile) {
    let why = null;
    if (redactSecrets(raw).hit) why = "认出了 JWT 或整串 cookie";
    if (!why && redactCookieObjects(raw).hit && COOKIE_ATTR_KEYS.test(payload)) why = "认出了 cookie 对象数组";
    if (!why) {
      const intent =
        name === "browser_eval"
          ? exprWantsSecrets(rawArgs?.expression)
          : name === "browser_cdp"
            ? methodWantsSecrets(rawArgs?.method)
            : false;
      // 意图那一路太粗，得配长度闸：短到装不下会话凭据的返回值一律放行
      if (intent && typeof payload === "string" && payload.length >= INTENT_MIN) why = "这次调用本身就是去取 cookie / web storage 的";
    }
    if (!why) return null;
    return (
      `拒绝写入 ${outFile}：要落盘的内容里${why}，一个字节都没写。` +
      `outFile 会把明文直接落到磁盘上，而磁盘那份不进对话、没人看、也没有任何自动清理——` +
      `写进去一次就永久躺在那儿，任何能跑 shell 的人都读得到。` +
      `要搬运登录态请用 browser_cookies_export：那条路有按域授权流程（用户在扩展弹窗上点过才给），` +
      `再把它返回的路径交给 browser_cookies_import 的 inFile。` +
      `如果这真的只是普通数据被误判了：去掉 outFile 让结果走返回值（那条路只打码、不拒绝，` +
      `形状照给），需要明文再带 revealSecrets:true。**revealSecrets 解不开这一道**——` +
      `落盘的授权只能由用户给。`
    );
  }

  /*
   * 参数级提档 + revealSecrets 两道闸合成的**一支**判定：返回错误文案，null 表示放行。
   *
   * 两道闸判的是同一件事——「工具名在 observe，但这个**参数**把它整个跨到执行面 /
   * 凭据面去」——所以只有一个函数、一处判定，登记表在 mcp/tool-tiers.mjs
   *（PARAM_REQUIRES_FULL 与 REVEAL_REQUIRES_FULL）。
   */
  /**
   *
   * **挂点必须是全部三处**：runTool / batch 的 plan 阶段 / tools/call。少挂一处就是又开
   * 一条绕路（这个项目在 cdp_raw 和 batch 占位符上各吃过一次）。
   */
  function revealDenied(name, args) {
    if (!args) return null;
    // 参数级的档位闸。**必须排在下面 revealSecrets 那道前面**：它管的是另一件事
    //（把一段任意 JS 送进页面主世界求值），和带不带 revealSecrets 无关。
    // 取证与理由见 mcp/tool-tiers.mjs 的 PARAM_REQUIRES_FULL。
    //
    // 判「真值」而不是「有没有这个键」：扩展侧 pageLoop 也是按真值决定要不要内联那段
    // 表达式（`js` 为 ""/0/false 时那段根本不进循环），两边口径一致才不会出现
    // 「闸这侧拦了、执行那侧本来就不跑」或者反过来的岔子。
    if (getConfig()?.tools?.profile === "observe") {
      for (const pname of PARAM_REQUIRES_FULL[name] || []) {
        if (!args[pname]) continue;
        return (
          `${name} 的 ${pname} 参数是任意 JS 执行口：它把一段 JS 送进页面的**主世界**求值（和 browser_eval 落在同一个世界），` +
          `能点按钮、能填表单、能读出 document.cookie，属于执行面与凭据面，当前档位（观察）不允许。\n` +
          `等条件成立请改用 selector / urlContains / textContains 这三个参数（组合起来是「全部成立」）——` +
          `它们是纯观察，观察档下照常可用。\n` +
          `确实需要按 JS 条件等、或要取页面里的值，请让用户在扩展设置里切到「完全」档` +
          `（那一档有 browser_eval，返回值还有凭据闸看着）。什么都没做。`
        );
      }
    }
    if (args.revealSecrets === undefined || args.revealSecrets === null || args.revealSecrets === false) return null;
    // 非布尔真值当场拒绝（2026-09-02）。
    //
    // 分叉在这里：这道闸判的是 `!== true`，而扩展侧的 redactHeaders / redactBody /
    // as_curl 判的是**真值**。于是观察档下 `revealSecrets:"yes"` 从闸底下走过去，
    // 到了扩展那头照样回显原始 Cookie / Authorization——整道档位闸绕空。
    // 两边现在都收严到严格 true；这一侧选「当场拒绝」而不是「悄悄当 false」，
    // 是因为静默降级会让模型永远不知道自己写错了类型，拿着同一个字符串反复重试。
    if (args.revealSecrets !== true)
      return (
        `revealSecrets 只认布尔 true，收到 ${JSON.stringify(args.revealSecrets)}，什么都没做。` +
        `它是凭据面的开关（真值会返回原始 Cookie / Authorization），所以「像真的」不算数——` +
        `要原文就传 revealSecrets: true（布尔，不带引号），不要就整个去掉这个参数。`
      );
    if (!REVEAL_REQUIRES_FULL.has(name)) return null;
    if (getConfig()?.tools?.profile !== "observe") return null;
    return (
      `${name} 的 revealSecrets:true 会返回真实 Cookie / Authorization，属于凭据面，` +
      `当前档位（观察）不允许。去掉 revealSecrets 重试（打码版照常可用），` +
      `确实需要明文请让用户在扩展设置里切到「完全」档。`
    );
  }

  return { guardSecretResult, fileSecretDenied, revealDenied };
}

export { COOKIE_ATTR_KEYS, createSecretGates };
