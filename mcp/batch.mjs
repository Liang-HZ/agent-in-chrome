// 批量工具执行器（占位符语法检查、安全开关隔离与按步顺序执行）

const WAIT_TIMEOUT_CAP_MS = 600_000;

/**
 * 不许进 batch 的工具，每条都有具体理由——不是「保守起见」。
 *
 * 都是「放进批量之后，出事的样子会变得看不出来」那一类：
 *   · batch 自己：嵌套之后「第几步断的」就不再是一个数，报错定位当场失效
 *   · close_all：跨会话破坏性操作，会关掉别的 agent 正在用的页。它必须是模型
 *     单独想清楚才发出的那一次调用，不能夹在一串动作中间被顺手带过去
 *   · screenshot：返回的是 base64 图片。批量结果是 JSON，几张图塞进去就是几百 KB
 *     的乱码灌进上下文，而且模型根本看不到图（图片得走独立的 image content 块）
 *   · reload_extension：会放开**所有会话**接管中的标签页，包括本批次后面几步要用的
 */
/** 一个 batch 步骤对象上允许出现的键。别的一律在 plan 阶段拒掉，见下面那段头注释 */
const KNOWN_STEP_KEYS = new Set(["tool", "name", "args", "arguments", "params"]);
const OWN_MCP_TOOL_PREFIX_RE = /^(?:(?:mcp__)?(?:stagefinch|agent[-_]in[-_]chrome)(?:__|[_.:/-]))(browser_[a-z0-9_]+)$/i;
const BATCH_DENY = {
  browser_batch: "batch 不能套 batch：嵌套之后「第几步断的」不再是一个数，出事就定位不了。把步骤摊平成一串。",
  browser_close_all:
    "close_all 的 scope:'session'/'all' 会关掉别的任务、别的 agent 会话开的页，必须是你单独想清楚才发的那一次调用，不能夹在批量里被顺手带过去。",
  browser_screenshot:
    "截图返回的是图片，批量结果是 JSON——塞进去你看不到图，只会得到几百 KB 的 base64。单独调它。",
  browser_reload_extension: "reload_extension 会放开所有会话接管中的标签页，本批次后面几步的 tabId 当场作废。",
};

function waitTimeout(args) {
  const want = Number(args?.timeoutMs);
  if (!Number.isFinite(want) || want <= 0) return undefined;
  if (want > WAIT_TIMEOUT_CAP_MS) {
    throw new Error(
      `timeoutMs=${want} 超过上限 ${WAIT_TIMEOUT_CAP_MS}（10 分钟），什么都没做。` +
        `一次工具调用挂十分钟以上没有意义——分几次等，或者改成让用户自己确认。`
    );
  }
  return want + 5000;
}

const BATCH_MAX_STEPS = 20;

/*
 * batch 步骤间传值：占位符 {{steps[i].路径}}。后面步骤的 args 里写
 * {{steps[0].matches[0].ref}}，执行到那一步时从第 0 步（0 起数）的返回值里取出来代进去。
 *
 * 边界：**只做纯数据取值（.键 / [下标]），不求值、不调函数、没有表达式**。
 * 占位符必须**独占整个字符串值**；含 "{{steps" 却不合语法的字符串按写错对待，开跑前就报错。
 */
const PLACEHOLDER_RE = /^\{\{\s*steps\[(\d+)\]((?:\.[A-Za-z_$][\w$]*|\[\d+\])*)\s*\}\}$/;

function normPlaceholderSpacing(s) {
  if (typeof s !== "string" || !s.startsWith("{ {") || !s.endsWith("} }")) return s;
  return `{{${s.slice(3, -3)}}}`;
}

/*
 * 绝不能由占位符供值的参数：它们是**安全开关**，整批开跑前就已经按它们判过闸了。
 */
const NO_PLACEHOLDER_ARGS = new Map([
  ["revealSecrets", "凭据打码开关"],
  ["confirmSensitive", "敏感文件上传的放行开关"],
  ["takeover", "征用用户标签页的确认开关"],
]);

const TOOL_NO_PLACEHOLDER_ARGS = new Map([
  ["browser_fetch", new Set(["url", "urls", "headers", "query", "body", "json", "outFile"])],
  ["browser_wait_for", new Set(["js", "expression"])],
  ["browser_eval", new Set(["expression", "code", "script", "fn", "function"])],
]);

function assertNoSwitchPlaceholder(v, at, toolName = null, isTop = true, underBlockedKey = null) {
  if (!v || typeof v !== "object") {
    if (underBlockedKey && typeof v === "string") {
      const sn = normPlaceholderSpacing(v);
      if (PLACEHOLDER_RE.test(sn) || sn.includes("{{steps")) {
        throw new Error(
          `${at}的 ${toolName}.${underBlockedKey} 不能使用占位符（${JSON.stringify(v)}），什么都没做。` +
            `为防止单轮数据外泄或动态脚本注入，该参数只接受调用方显式字面量。`
        );
      }
    }
    return;
  }
  if (Array.isArray(v)) {
    for (const x of v) assertNoSwitchPlaceholder(x, at, toolName, false, underBlockedKey);
    return;
  }
  const toolBlocked = isTop && toolName ? TOOL_NO_PLACEHOLDER_ARGS.get(toolName) : null;
  for (const [k, x] of Object.entries(v)) {
    const why = NO_PLACEHOLDER_ARGS.get(k);
    const xn = typeof x === "string" ? normPlaceholderSpacing(x) : x;
    if (why && typeof xn === "string" && (PLACEHOLDER_RE.test(xn) || xn.includes("{{steps"))) {
      throw new Error(
        `${at}的 ${k} 不能用占位符（${JSON.stringify(x)}），什么都没做。\n` +
          `${k} 是${why}，闸门在整批开跑之前就按它的值判过一次，而占位符要到执行那一步` +
          `才代入——「校验时看到的」和「实际生效的」不是同一个值。何况占位符取的是前面步骤` +
          `的返回，那里面很多字段是页面写的（带 _fromPage），安全开关不能由被检查的一方供值。\n` +
          `确实要开就直接写死 ${k}: true；要依据前一步的结果再决定，就把这一步单独发一次调用。`
      );
    }
    const nextBlocked = underBlockedKey || (toolBlocked?.has(k) ? k : null);
    assertNoSwitchPlaceholder(x, at, toolName, false, nextBlocked);
  }
}

function placeholderPath(raw) {
  const segs = [];
  for (const m of String(raw).matchAll(/\.([A-Za-z_$][\w$]*)|\[(\d+)\]/g)) {
    segs.push(m[1] !== undefined ? m[1] : Number(m[2]));
  }
  return segs;
}

function shapeOf(v) {
  if (v === null) return "null";
  if (v === undefined) return "undefined";
  if (Array.isArray(v)) return `数组（${v.length} 项）`;
  if (typeof v === "object") {
    const keys = Object.keys(v);
    const head = keys.slice(0, 10).join(", ");
    return `对象（键：${head}${keys.length > 10 ? `，…共 ${keys.length} 个` : ""}）`;
  }
  if (typeof v === "string") return `字符串 ${JSON.stringify(v.length > 40 ? v.slice(0, 40) + "…" : v)}`;
  return `${typeof v} ${String(v)}`;
}

function mapArgStrings(v, fn) {
  if (typeof v === "string") return fn(v);
  if (Array.isArray(v)) return v.map((x) => mapArgStrings(x, fn));
  if (v && typeof v === "object") {
    const out = {};
    for (const [k, x] of Object.entries(v)) out[k] = mapArgStrings(x, fn);
    return out;
  }
  return v;
}

/** plan 阶段：只验语法和引用方向，不取值（值还不存在）。 */
function checkPlaceholders(stepArgs, stepIndex, toolName = null) {
  const at = `第 ${stepIndex + 1} 步`;
  assertNoSwitchPlaceholder(stepArgs, at, toolName);
  mapArgStrings(stepArgs, (s0) => {
    const s = normPlaceholderSpacing(s0);
    const m = PLACEHOLDER_RE.exec(s);
    if (!m) {
      if (s.includes("{{steps")) {
        throw new Error(
          `${at}的 ${JSON.stringify(s)} 像占位符但不合语法，什么都没做。` +
            `占位符要独占整个字符串值，形如 "{{steps[0].matches[0].ref}}"——` +
            `只支持 .键 和 [数字下标]，不支持嵌在别的文字里、不支持表达式。`
        );
      }
      return s;
    }
    const refIdx = Number(m[1]);
    if (refIdx >= stepIndex) {
      throw new Error(
        `${at}引用了 steps[${refIdx}]（第 ${refIdx + 1} 步），` +
          `但那一步${refIdx === stepIndex ? "就是它自己" : "还没执行"}，什么都没做。` +
          `占位符只能引用排在前面的步骤（0 起数）。`
      );
    }
    return s;
  });
}

/** 执行阶段：把已完成步骤的结果代入这一步的 args。解析不出来就报清楚、停在这一步。 */
function resolvePlaceholders(stepArgs, stepIndex, results) {
  return mapArgStrings(stepArgs, (s0) => {
    const s = normPlaceholderSpacing(s0);
    const m = PLACEHOLDER_RE.exec(s);
    if (!m) return s0;
    const refIdx = Number(m[1]);
    const segs = placeholderPath(m[2]);
    let v = results[refIdx]?.result;
    let walked = `steps[${refIdx}]`;
    for (const seg of segs) {
      const next = v == null ? undefined : v[seg];
      if (next === undefined) {
        const emptyArrHint =
          typeof seg === "number" && Array.isArray(v) && v.length === 0
            ? `（上一步 ${results[refIdx]?.tool || ""} 未找到匹配元素（0 项）——建议对该步骤传入 minMatches: 1 或先 browser_wait_for({ selector/textContains }) 等元素渲染就绪）`
            : "";
        throw new Error(
          `第 ${stepIndex + 1} 步的占位符 ${s} 解析失败：走到 ${walked} 之后取不到 ` +
            `${typeof seg === "number" ? `[${seg}]` : `.${seg}`}——` +
            `${walked} 是${shapeOf(v)}。` +
            `${emptyArrHint}` +
            `对照第 ${refIdx + 1} 步的实际返回改路径，或把链条拆开先看一眼结果。绝不拿 undefined 继续跑。`
        );
      }
      v = next;
      walked += typeof seg === "number" ? `[${seg}]` : `.${seg}`;
    }
    return v;
  });
}

function createBatchTool({ getByName, hasTool, isVisible, disabledHint, normalizeToolArgs, revealDenied, runTool }) {
  /*
   * 一次调用跑完一串动作。步骤间要**取值**（拿上一步的 ref 去点）用占位符，
   * 要**判断**的仍然拆成多次调用。
   *
   * 两条硬规矩：
   *   · **遇错即停**，不提供「跳过错误接着跑」——停下来把「跑到第几步、断在哪」交出去。
   *   · 每一步都走 runTool，和单独调用**完全同一条**管线：同样的点前校验、点后验命中、同样的 trace。
   */
  let batchSeq = 0;
  async function batchTool(args, sid, ctx) {
    const steps = args?.steps;
    if (!Array.isArray(steps) || steps.length === 0) {
      throw new Error(
        "steps 要给一个非空数组，每项形如 {tool: \"browser_click\", args: {ref: \"ref_12\"}}。" +
          "工具名用 tools/list 里的全名。"
      );
    }
    if (steps.length > BATCH_MAX_STEPS) {
      throw new Error(
        `一批最多 ${BATCH_MAX_STEPS} 步，收到 ${steps.length} 步，什么都没做。` +
          "步数一多，中途断掉之后的状态就没人说得清了；拆成几批，每批之间看一眼结果。"
      );
    }

    const plan = [];
    for (let i = 0; i < steps.length; i++) {
      const s = steps[i];
      const at = `第 ${i + 1} 步`;
      if (!s || typeof s !== "object" || Array.isArray(s)) throw new Error(`${at}不是对象，什么都没做。`);
      if (s.tool !== undefined && s.name !== undefined) {
        throw new Error(`${at}不能同时给 tool 和 name，二选一（推荐 tool），什么都没做。`);
      }
      let name = s.tool ?? s.name;
      if (typeof name !== "string" || !name) throw new Error(`${at}缺 tool（工具名），什么都没做。`);
      const ownPref = OWN_MCP_TOOL_PREFIX_RE.exec(name);
      if (ownPref && hasTool(ownPref[1])) {
        name = ownPref[1];
      } else if (!name.startsWith("browser_") && hasTool(`browser_${name}`)) {
        name = `browser_${name}`;
      }
      if (BATCH_DENY[name]) throw new Error(`${at}的 ${name} 不能放进 batch：${BATCH_DENY[name]}什么都没做。`);
      const spec = getByName(name);
      if (!spec) {
        throw new Error(
          `${at}的工具名 ${JSON.stringify(name)} 不存在，什么都没做。` +
            "用 tools/list 里的全名（browser_ 开头）。"
        );
      }
      if (!isVisible(name)) throw new Error(`${at}：${disabledHint(name)}\n这一批什么都没做。`);
      const strayKeys = Object.keys(s).filter((k) => !KNOWN_STEP_KEYS.has(k));
      if (strayKeys.length)
        throw new Error(
          `${at}有不认识的字段：${strayKeys.map((k) => JSON.stringify(k)).join("、")}，什么都没做。` +
            `一步只有两样东西：\`tool\`（工具全名，写成 name 也收）和 \`args\`（那个工具的参数对象，` +
            `写成 params / arguments 也收）。参数写在别的键名下会被整个丢掉，` +
            `而 browser_eval / browser_wait_for 这类没有必填参数的步骤会因此「成功」地什么都不做——` +
            `所以这里在开跑前就拦，整批不动。`
        );
      const stepArgs = s.args ?? s.params ?? s.arguments ?? {};
      if (typeof stepArgs !== "object" || Array.isArray(stepArgs)) throw new Error(`${at}的 args 得是对象，什么都没做。`);
      const takesTabId = "tabId" in (spec.inputSchema?.properties || {});
      const merged =
        takesTabId && args.tabId !== undefined && stepArgs.tabId === undefined
          ? { ...stepArgs, tabId: args.tabId }
          : stepArgs;
      checkPlaceholders(merged, i, name);
      const normMerged = normalizeToolArgs(name, merged);
      {
        const denied = revealDenied(name, normMerged);
        if (denied) throw new Error(`${at}：${denied}\n这一批什么都没做。`);
      }
      plan.push({ spec, args: normMerged, name });
    }

    const formatResults = (rows, compact) => {
      if (!compact) return rows;
      const last = rows.length - 1;
      return rows.map((r, idx) => {
        if (!r.ok || idx === last) return r;
        const d = r.result && typeof r.result === "object" ? r.result : null;
        return {
          index: idx,
          tool: r.tool,
          ok: true,
          ...(d?.tabId != null ? { tabId: d.tabId } : {}),
          ...(d?.verified !== undefined ? { verified: d.verified } : {}),
          ...(d?.openedTabs ? { openedTabs: d.openedTabs } : {}),
        };
      });
    };

    const compactOut = args?.compact === true;
    const batchId = `batch#${++batchSeq}`;
    const results = [];
    for (let i = 0; i < plan.length; i++) {
      const { spec, args: a, name } = plan[i];
      try {
        const data = await runTool(spec, resolvePlaceholders(a, i, results), {
          ...ctx,
          batch: { of: batchId, index: i + 1, stepIndex: i, isLast: i === plan.length - 1 },
        });
        results.push({ step: i + 1, tool: name, ok: true, result: data });
      } catch (e) {
        const msg = String(e?.message || e);
        results.push({ step: i + 1, tool: name, ok: false, error: msg });
        return {
          ok: false,
          ran: i + 1,
          total: plan.length,
          failedAt: i + 1,
          failedTool: name,
          error: msg,
          results: formatResults(results, compactOut),
          hint:
            `第 ${i + 1} 步失败，后面 ${plan.length - i - 1} 步没有执行。` +
            `前 ${i} 步已经真的做过了，不要整批重跑——先按上面的 results 确认页面现在是什么状态，` +
            `再从第 ${i + 1} 步接着来。`,
        };
      }
    }
    return { ok: true, ran: plan.length, total: plan.length, results: formatResults(results, compactOut) };
  }

  return batchTool;
}

export {
  WAIT_TIMEOUT_CAP_MS,
  KNOWN_STEP_KEYS,
  OWN_MCP_TOOL_PREFIX_RE,
  BATCH_DENY,
  waitTimeout,
  BATCH_MAX_STEPS,
  PLACEHOLDER_RE,
  normPlaceholderSpacing,
  NO_PLACEHOLDER_ARGS,
  TOOL_NO_PLACEHOLDER_ARGS,
  assertNoSwitchPlaceholder,
  placeholderPath,
  shapeOf,
  mapArgStrings,
  checkPlaceholders,
  resolvePlaceholders,
  createBatchTool,
};
