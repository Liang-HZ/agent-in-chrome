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
  function guardSecretResult(name, data, rawArgs) {
    if (!data || typeof data !== "object" || Array.isArray(data)) return data;
    const declaresReveal = !!getByName(name)?.inputSchema?.properties?.revealSecrets;
    if (rawArgs?.revealSecrets === true && declaresReveal) return data;

    const intent =
      name === "browser_eval"
        ? exprWantsSecrets(rawArgs?.expression)
        : name === "browser_cdp"
          ? methodWantsSecrets(rawArgs?.method)
          :
            name === "browser_wait_for"
            ? exprWantsSecrets(rawArgs?.js)
            : false;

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

    if (intent && !hit) {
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
  function revealDenied(name, args) {
    if (!args) return null;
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
