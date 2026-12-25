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
/** 仅剥离本服务自身在不同 MCP 客户端下被加上的命名空间前缀，绝不吞掉第三方 server 的同名工具。 */
const OWN_MCP_TOOL_PREFIX_RE = /^(?:(?:mcp__)?(?:stagefinch|agent[-_]in[-_]chrome)(?:__|[_.:/-]))(browser_[a-z0-9_]+)$/i;
const BATCH_DENY = {
  browser_batch: "batch 不能套 batch：嵌套之后「第几步断的」不再是一个数，出事就定位不了。把步骤摊平成一串。",
  browser_close_all:
    "close_all 的 scope:'session'/'all' 会关掉别的任务、别的 agent 会话开的页，必须是你单独想清楚才发的那一次调用，不能夹在批量里被顺手带过去。",
  browser_screenshot:
    "截图返回的是图片，批量结果是 JSON——塞进去你看不到图，只会得到几百 KB 的 base64。单独调它。",
  browser_reload_extension: "reload_extension 会放开所有会话接管中的标签页，本批次后面几步的 tabId 当场作废。",
};

/**
 * 等待类工具要给桥接留出比它自己更长的超时。
 *
 * 余量 5s 用来覆盖过桥、注入、以及超时那一刻组织报错的时间——少了这段，
 * 工具明明快要自己报「等待超时」了，桥接却先抢一步报「浏览器没响应」。
 *
 * 上限 10 分钟：再长就该换个做法（让用户自己看，或者分几次等），
 * 而不是让一次工具调用挂在那里。超了直接报错说清楚，不静默截短。
 */
function waitTimeout(args) {
  const want = Number(args?.timeoutMs);
  if (!Number.isFinite(want) || want <= 0) return undefined; // 没给就用桥接默认值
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
/**
 * batch 步骤间传值：占位符 {{steps[i].路径}}。
 *
 * 「读到 ref 才知道点谁」以前必须拆成两轮模型往返——find/read_page 回到模型，
 * 模型抄下 ref 再发 click。占位符把「抄写」这一步留在本进程里做掉：
 * 后面步骤的 args 里写 {{steps[0].matches[0].ref}}，执行到那一步时从第 0 步
 * （0 起数）的返回值里取出来代进去。
 *
 * 边界刻意收窄：**只做纯数据取值（.键 / [下标]），不求值、不调函数、没有表达式**。
 * 通用表达式或沙箱脚本能吃掉更多轮次，但会绕开点前校验/点后验命中那条管线，
 * 还把注入面打开——不做。所以它解决「取值」，解决不了「判断」：
 * 要依据上一步内容做决定的链条仍然要拆轮次，这是有意为之。
 *
 * 占位符必须**独占整个字符串值**。含 "{{steps" 却不合语法的字符串按写错对待、
 * 开跑前就报错——静默当成字面量打进页面，和静默传 undefined 一样是「悄悄做错事」。
 */
const PLACEHOLDER_RE = /^\{\{\s*steps\[(\d+)\]((?:\.[A-Za-z_$][\w$]*|\[\d+\])*)\s*\}\}$/;

/**
 * 「{ {steps[0].ref} }」这种双花括号被空格隔开的写法也认。
 *
 * 它的来源是 DeepSeek Harness 的兼容垫片（见 tools/list 那边的 defuseForDsh）：
 * dsh 把工具描述逐字嵌进 system prompt 再按严格 {{var}} 模板扫描，描述里的字面
 * `{{` 会让它整轮崩溃（rc.7 仍未修），所以发给它的描述里把 `{{`/`}}` 改写成了
 * `{ {`/`} }`。模型有可能照着描述里的样子写占位符——那不是它写错，是我们教的。
 * 只在「整个字符串就是一个隔开写法的占位符」时归一化，别的字符串一字不动。
 */
function normPlaceholderSpacing(s) {
  if (typeof s !== "string" || !s.startsWith("{ {") || !s.endsWith("} }")) return s;
  return `{{${s.slice(3, -3)}}}`;
}

/*
 * 绝不能由占位符供值的参数：它们是**安全开关**，整批开跑前就已经按它们判过闸了。
 */
/**
 * 绝不能由占位符供值的参数：它们是**安全开关**，闸门在整批开跑之前就按它们判过了。
 *
 * 两件事凑在一起才成的洞：
 *   · **时间差** —— 档位闸（revealDenied）在 plan 阶段跑，占位符要到执行那一步才代入。
 *     `revealSecrets: "{{steps[0].matched}}"` 在校验时是个**字符串**，`!== true` 成立、
 *     一路放行；执行时代入成布尔 true，扩展侧就不打码了——观察档凭空拿到网络层原始
 *     Cookie / Authorization，正是档位表里点名要防的那件事。confirmSensitive 同理
 *     （upload_file 不在 BATCH_DENY 里，敏感路径那道「先问用户」就这么被跳过）。
 *   · **来源** —— 占位符取的是前面步骤的返回值，而那里面最好用的字段恰恰是**页面写的**
 *     （read_page 的正文、eval 的 value、wait_for 的 jsValue，都带 _fromPage）。
 *     让页面数据流进安全开关，等于把「要不要放行」交给被检查的那一方决定。
 *
 * 所以这类参数只认调用方自己写死的字面量。这不是砍表达力：需要「看上一步结果再决定
 * 要不要解密码」的链条，本来就该拆成两轮让模型自己看一眼——占位符的边界一向如此
 * （见上方那条「解决取值，解决不了判断」）。
 */
const NO_PLACEHOLDER_ARGS = new Map([
  ["revealSecrets", "凭据打码开关"],
  ["confirmSensitive", "敏感文件上传的放行开关"],
  ["takeover", "征用用户标签页的确认开关"],
  ["profile", "目标 Chrome 配置文件路由选择"],
]);

const TOOL_NO_PLACEHOLDER_ARGS = new Map([
  ["browser_fetch", new Set(["url", "urls", "headers", "query", "body", "json", "outFile"])],
  ["browser_wait_for", new Set(["js", "expression"])],
  ["browser_eval", new Set(["expression", "code", "script", "fn", "function"])],
]);

/** 深走一遍 args 找安全开关与按工具禁插值参数上的占位符。 */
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
    // 不合语法的 "{{steps" 也一并拒：那是写错了的占位符，落到这里同样会被当字面量
    // 打进开关（非空字符串是 truthy），比合法占位符还危险。隔开写法先归一，
    // 别让 "{ {steps…} }" 从安全开关的门缝里溜过去
    const xn = typeof x === "string" ? normPlaceholderSpacing(x) : x;
    if (why && typeof xn === "string" && (PLACEHOLDER_RE.test(xn) || xn.includes("{{steps"))) {
      const literalHint =
        k === "profile" ? `确实要指定就直接写死 profile: "<profileId>"` : `确实要开就直接写死 ${k}: true`;
      throw new Error(
        `${at}的 ${k} 不能用占位符（${JSON.stringify(x)}），什么都没做。\n` +
          `${k} 是${why}，闸门在整批开跑之前就按它的值判过一次，而占位符要到执行那一步` +
          `才代入——「校验时看到的」和「实际生效的」不是同一个值。何况占位符取的是前面步骤` +
          `的返回，那里面很多字段是页面写的（带 _fromPage），安全开关不能由被检查的一方供值。\n` +
          `${literalHint}；要依据前一步的结果再决定，就把这一步单独发一次调用。`
      );
    }
    const nextBlocked = underBlockedKey || (toolBlocked?.has(k) ? k : null);
    assertNoSwitchPlaceholder(x, at, toolName, false, nextBlocked);
  }
}

/** 把 ".matches[0].ref" 拆成 ["matches", 0, "ref"]。 */
function placeholderPath(raw) {
  const segs = [];
  for (const m of String(raw).matchAll(/\.([A-Za-z_$][\w$]*)|\[(\d+)\]/g)) {
    segs.push(m[1] !== undefined ? m[1] : Number(m[2]));
  }
  return segs;
}

/** 一句话说清一个值长什么样，供解析失败时的报错用——给结构，不倒数据。 */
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

/**
 * 深走一遍 args，对每个字符串值调 fn（占位符的校验和代入共用这一条路，
 * 免得「校验时认、执行时不认」两边走形）。返回结构副本，原对象不动。
 */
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
    // 路径相对那一步工具的返回值（results[refIdx].result），不含 step/ok 这层信封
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
  /**
   * 一次调用跑完一串动作。
   *
   * 存在的理由是**模型往返**，不是桥接往返：click→type→press_key 这种下一步不依赖
   * 上一步返回值的序列，拆成三次工具调用就是三轮完整的模型推理，而三步之间其实没有
   * 任何需要「看一眼再决定」的东西。步骤间要**取值**（拿上一步的 ref 去点）用占位符
   * （见上方 PLACEHOLDER_RE 一节），要**判断**的仍然拆开。
   *
   * 三条硬规矩：
   *   · **遇错即停**，不提供「跳过错误接着跑」。浏览器操作有副作用且不可重放——
   *     第 2 步没点上，第 3 步的输入就打进了别的地方，第 4 步的提交就提交了半张表。
   *     停下来把「跑到第几步、断在哪」交出去，比跑完一串错的强。
   *   · 每一步都走 runTool，和单独调用**完全同一条**管线：同样的点前校验、点后验命中、
   *     同样的 trace。批量里少做一道检查，就等于给「批量跑出来的结果不一样」开了口子。
   *   · 每一步在 trace 里都是独立的一步。browser_trace 的价值全在「断在第几步」，
   *     把 8 步合并成 1 条记录会把它废掉。**但每一步要认得出自己是从哪一批展开的**：
   *     不标的话，trace 里 batch 展开的 8 步和模型自己发的 8 次单独调用长得一模一样，
   *     审计用量时会把 batch 数成「一次都没用过」（2026-09-04 真的差点这么判）。
   *     所以每一步带上 batchOf（这一批的编号）+ stepIndex（在这一批里的第几步）。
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

    if (args?.profile !== undefined) {
      assertNoSwitchPlaceholder({ profile: args.profile }, "batch 顶层", "browser_batch");
    }

    // 全部校验完再开跑：第 5 步的工具名写错了却已经点掉了前 4 步，是最难收拾的失败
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
      // 关掉的工具在批量里也得拦住，而且要在**开跑之前**拦：整批校验完再执行是这里
      // 一直以来的规矩，不能因为「它只是被关了」就破例让前几步先跑掉
      if (!isVisible(name)) throw new Error(`${at}：${disabledHint(name)}\n这一批什么都没做。`);
      /**
       * 步骤的参数通道（2026-09-02 修）。两件事：
       *
       * ① **兼容 `params`**。已发布过的某些工具描述里写的是 `Items: {tool, params}`，
       *    调用方照着写就 100% 踩坑——原来只认 `args`/`arguments`，别的字段名既不报错
       *    也不提示，直接落成 `{}` 往下跑。
       * ② **未知键要在开跑之前响亮拒绝**。危险的不是 `hover {}` 那种「缺参数」报错
       *    （那还看得见），是 `browser_eval {}` / `browser_wait_for {}` 这类无必填参数
       *    的步骤：整批跑完、结果看着正常，实际什么都没做——正是这个项目最不能出的
       *    「报成功、做错事」。拦在 plan 阶段，和「工具名写错了整批不跑」同一条规矩。
       */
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
      // 顶层给了 tabId 就当默认值，每一步不必重复写；步骤自己写了的优先。
      // **只注入 inputSchema 里真有 tabId 的工具**（2026-09-02）：原来无差别塞，
      // 于是 status / tabs_list / new_tab / set_label / close_all 这些压根没有 tabId 的
      // 工具全被塞了一个，跟着进 trace，也违背了「批量里那一步和单独调用收到同样的 args」。
      const takesTabId = "tabId" in (spec.inputSchema?.properties || {});
      const takesProfile = "profile" in (spec.inputSchema?.properties || {});
      let merged =
        takesTabId && args.tabId !== undefined && stepArgs.tabId === undefined
          ? { ...stepArgs, tabId: args.tabId }
          : stepArgs;
      const effTabId = merged.tabId;
      const hasCompositeTab = typeof effTabId === "string" && /^[a-z][a-z0-9_-]{1,31}:\d+$/.test(effTabId.trim());
      if (takesProfile && args.profile !== undefined && merged.profile === undefined && !hasCompositeTab) {
        merged = { ...merged, profile: args.profile };
      }
      // 占位符的语法和引用方向在这里就查掉（写错的占位符不该等到点掉几步之后才发现）；
      // 取值只能放执行阶段——被引用的步骤此刻还没跑，值不存在
      checkPlaceholders(merged, i, name);
      const normMerged = normalizeToolArgs(name, merged);
      // revealSecrets 的档位闸在批量里同样要提前拦（观察档下藏在第 N 步也不行）。
      // **排在 checkPlaceholders 之后**：`revealSecrets:"{{steps[0].x}}"` 在这道闸眼里
      // 只是「一个非布尔真值」，先跑它就会把 NO_PLACEHOLDER_ARGS 那句更准的解释
      // （「校验时看到的和实际生效的不是同一个值」）盖掉——两条都拒，但指错原因更贵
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
    // 编号在**校验全过、真要开跑**的时候才发：校验没过的那些批一步都没跑，
    // 给它们占掉一个号只会让 trace 里的批次编号出现看不懂的空洞
    const batchId = `batch#${++batchSeq}`;
    const results = [];
    for (let i = 0; i < plan.length; i++) {
      const { spec, args: a, name } = plan[i];
      try {
        const resolvedStepArgs = resolvePlaceholders(a, i, results);
        const stepHasComposite =
          typeof resolvedStepArgs?.tabId === "string" &&
          /^[a-z][a-z0-9_-]{1,31}:\d+$/.test(resolvedStepArgs.tabId.trim());
        const data = await runTool(spec, resolvedStepArgs, {
          ...ctx,
          ...(args.profile !== undefined && resolvedStepArgs?.profile === undefined && !stepHasComposite
            ? { batchProfile: args.profile }
            : {}),
          batch: { of: batchId, index: i + 1, stepIndex: i, isLast: i === plan.length - 1 },
        });
        results.push({ step: i + 1, tool: name, ok: true, result: data });
      } catch (e) {
        const msg = String(e?.message || e);
        results.push({ step: i + 1, tool: name, ok: false, error: msg });
        // 这里不抛：抛出去只剩一句错误文案，前面几步做成了什么就全丢了，
        // 而「已经做到哪一步」正是收拾残局唯一需要的东西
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
