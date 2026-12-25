// 环境变量读取统一入口：主前缀 STAGEFINCH_*，静默回落旧前缀 AGENT_IN_CHROME_*。
//
// 优先级以 `!== undefined` 为准（不用 `||`）：
//   调用方显式传 STAGEFINCH_X="" 必须压过进程继承来的旧变量 AGENT_IN_CHROME_X="1"，
//   否则无法通过新前缀关闭/清空继承的旧开关。

/**
 * 读取环境变量 `STAGEFINCH_<suffix>`；仅当未定义（`=== undefined`）时静默回落
 * `AGENT_IN_CHROME_<suffix>` 及可选 `aliases`。
 *
 * @param {string} suffix 不含前缀的变量名，如 `"SOCK"`、`"KEEP"`
 * @param {Record<string, string | undefined>} [env]
 * @param {{ aliases?: string[] }} [opts]
 * @returns {string | undefined}
 */
export function readEnv(suffix, env = process.env, { aliases = [] } = {}) {
  if (!env || typeof env !== "object") return undefined;
  const modern = env[`STAGEFINCH_${suffix}`];
  if (modern !== undefined) return modern;
  const legacy = env[`AGENT_IN_CHROME_${suffix}`];
  if (legacy !== undefined) return legacy;
  for (const name of aliases) {
    const val = env[name];
    if (val !== undefined) return val;
  }
  return undefined;
}

/**
 * 是否在新/旧任一前缀下显式声明了该环境变量（即使值为空串）。
 * 适用于 `??=` 设默认值的场景（如 cli-browser.mjs 的 KEEP 默认值），
 * 避免覆盖用户通过旧前缀显式传入的 `AGENT_IN_CHROME_KEEP=0`。
 */
export function hasEnv(suffix, env = process.env, opts) {
  return readEnv(suffix, env, opts) !== undefined;
}
