// 页面侧可视化光标与接管光晕注入函数（零导入纯叶模块，供函数源码序列化注入）

/**
 * 画在页面里的那只光标。走 CDP 的 Runtime.evaluate 下去（函数体自己 toString 拼进
 * 表达式），所以它必须自包含——引用不到这个文件里的任何东西。
 *
 * 为什么不用 chrome.scripting.executeScript：ref_b 那条全 CDP 的寻址链路有一条
 * 「全程零注入」的断言盯着，画光标不该把它破掉；何况调试器本来就连着，
 * Runtime.evaluate 比再走一趟 scripting API 更近。
 *
 * op:
 *   show   —— 建好（如果还没有）并移到 (x, y)，按 kind 放一段动作动画
 *   hide   —— 截图前藏起来 / 截完放回来（A.hide）
 *   remove —— 把整个覆盖层摘掉，把页面还原成没被我们碰过的样子
 *   lease  —— 只续租，不改画面（心跳走这条）；宿主已经不在时返回 ok:false，
 *             调用方据此重新点灯
 *
 * **租约**：覆盖层默认会死——每次被触碰（建、glow、show、lease）都续一段 TTL，
 * 到期自己淡出并把宿主摘掉。这是可视化生命周期的**正确性地基**：SW 猝死、调试器
 * 被谁断掉、或任何我们没想到的死亡路径，都不需要有人来擦——没人续租它就自己死。
 * SW 侧的立即擦除（detach/onDetach）只是让它死得快一点的体验优化，不承担正确性。
 * 后台标签页的定时器被 Chrome 节流（约 1/分钟档），孤儿最多多喘几十秒；冻结页
 * 定时器停摆，但解冻/被看到时立刻补上——危害窗口只存在于没人看它的时候。
 */
function cursorAgent(op, A) {
  const ID = "__aic_cursor__";
  const TTL = 150000; // 默认租期。SW 侧 OVERLAY_TTL_MS 与它是同一个数，改要一起改
  const doc = document;
  const root = doc.documentElement;
  if (!root) return { ok: false };
  let host = doc.getElementById(ID);
  // 页面上碰巧有同名 id 的元素时不能拿来用，也不能删人家的——换个身份标记确认
  if (host && host.dataset && host.dataset.aicCursor !== "1") host = null;

  // 输入屏蔽器：接管期间拦下页面上的一切**真人**输入。agent 的输入（CDP 合成，
  // isTrusted 同为 true）靠 SW 在每条 Input.* 前开的放行窗（__aicPass）分辨——
  // 事件层面分不出谁是谁，只有时序分得出（见 SW 侧 openInputGate）。
  // 页面脚本自己合成的事件（isTrusted:false）不归我们管，照常放行。
  // 生命周期挂在覆盖层宿主上：宿主没了（租约到期/被擦除）下一个事件就自我卸载并
  // 放行——绝不会出现「页面被孤儿屏蔽器锁死」。命中测试、read_page、截图都不受
  // 影响：它是事件监听，不是盖在页面上的罩子。已知边界：只住顶层文档，事件不跨
  // 文档边界，iframe 里的输入拦不住（光标脚本本来也只装顶层）。
  const installShield = () => {
    if (window.__aicShieldOn) return;
    window.__aicShieldOn = true;
    const evts = ["pointerdown", "mousedown", "pointerup", "mouseup", "click", "dblclick", "contextmenu", "wheel", "touchstart", "touchmove", "keydown", "keyup", "paste", "drop"];
    let lastHint = 0;
    const off = () => {
      window.__aicShieldOn = false;
      for (const n of evts) window.removeEventListener(n, handler, true);
    };
    const handler = (e) => {
      const h = doc.getElementById(ID);
      if (!h || !h.dataset || h.dataset.aicCursor !== "1") {
        off(); // 覆盖层没了 = 接管已结束：卸掉自己，这个事件照常放行
        return;
      }
      if (!e.isTrusted) return;
      // agent 的括号窗口。**判定发生在渲染进程真正派发这个事件的那一刻**，而窗是按
      // 「SW 下发那一刻 + GATE_MS」记的——两者之间隔着浏览器进程的输入队列。页面被
      // 外来扩展帧的 churn 拖住时（撤焦点 → 摘宿主 → 重新加载 → 重挂调试器），实测
      // 事件晚到 2.27s（2026-09-04 真机 Chrome 152，靶页账本记到 `pass:-1370`）：
      // 窗早关了，于是 agent 自己的输入被自家护盾 preventDefault + stopImmediatePropagation
      // 吃掉，而 Input.* 的回执是成功的、调试器是好的、后续 Runtime.evaluate 也正常。
      // 所以**过期的窗还要再宽限一段**（LATE）：一扇 SW 开了却还没主动关掉的窗，说明
      // 那一突发的输入可能仍在路上。突发结束时 closeInputGate 把 __aicPass 写成 0，
      // 0 + LATE 仍是远古时刻——真人输入照旧当场拦下，敞口一点没变宽。真正变宽的只有
      // 「SW 开了窗就再没回来关」（SW 被回收、页面导航）这一种，从 0.9s 变成 0.9+5s。
      const pass = window.__aicPass || 0;
      if (Date.now() < pass + 5000) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      // 吃掉了什么要留痕：这是「点了却什么都没发生」唯一的物证，SW 侧的
      // shieldAte 探针（见 clickVerified / assertFocusLanded）靠它把静默失败变成准确报错
      try {
        const ate = window.__aicShieldAte || (window.__aicShieldAte = { n: 0 });
        ate.n++;
        ate.type = e.type;
        ate.lateMs = pass ? Date.now() - pass : -1;
        ate.wall = Date.now();
      } catch (x2) {}
      const now = Date.now();
      if (now - lastHint < 2000) return;
      lastHint = now;
      try {
        const sr2 = h.shadowRoot;
        const sh = sr2 && sr2.querySelector(".sh");
        if (sh) {
          const isZh = typeof navigator !== "undefined" && /^zh\b/i.test(navigator.language || "");
          sh.textContent = isZh
            ? "AI 正在操作此页 · 想自己操作：点工具栏扩展图标，选「手动接管」"
            : "AI is controlling this tab · Click the Stagefinch toolbar icon → Take over";
          sh.className = "sh";
          void sh.offsetWidth;
          sh.className = "sh on";
        }
        const g2 = sr2 && sr2.querySelector(".g");
        if (g2 && g2.className.indexOf("on") >= 0) {
          g2.className = "g on";
          void g2.offsetWidth;
          g2.className = "g on pulse";
        }
      } catch (x) {}
    };
    for (const n of evts) window.addEventListener(n, handler, { capture: true, passive: false });
    window.__aicShieldOff = off;
  };

  const renewLease = (h, ttl) => {
    if (h.__aicLease) clearTimeout(h.__aicLease);
    // 续租要把可能已经开始的淡出撤回来：心跳恰好踩在过期边缘时不能又续又淡
    h.style.opacity = "";
    h.style.transition = "";
    h.__aicLease = setTimeout(() => {
      h.style.transition = "opacity 600ms ease";
      h.style.opacity = "0";
      setTimeout(() => h.remove(), 650);
    }, Math.max(15000, Number(ttl) || TTL));
  };

  if (op === "lease") {
    if (!host) return { ok: false };
    renewLease(host, A && A.ttl);
    return { ok: true };
  }

  // 按键这类没有坐标的动作只在光标已经在页面上时才闪一下——
  // 为一次 Enter 凭空在页面上建个覆盖层，纯属添乱
  if (!host && A && A.onlyIfExists) return { ok: false };

  // park：装机时把箭头停靠在页面上（可视化跟状态走：接管了就该看得见光标，
  // 不是等第一次点击才凭空冒出来）。判据是「箭头有没有位置」而不是「宿主在不在」
  // ——glow 先跑会把宿主建出来，而 --x 只在带坐标的 show 里被设置。已有位置就
  // 什么都不动：自愈路重跑装机脚本时不能把箭头拽回停靠点。停靠位取视口中央偏上
  if (op === "park") {
    const w0 = host && host.shadowRoot && host.shadowRoot.querySelector(".w");
    if (w0 && w0.style.getPropertyValue("--x")) return { ok: true };
    op = "show";
    A = {
      x: Math.round((window.innerWidth || 0) / 2),
      y: Math.round((window.innerHeight || 0) * 0.4),
      // 0：箭头第一次出现就该直接在停靠位上，没有「从视口外滑进来」这回事
      travelMs: 0,
      kind: "move",
      idle: true, // 停靠态带怠速浮动，见 .w.idle 的样式注释
    };
  }

  if (!host) {
    host = doc.createElement("div");
    host.id = ID;
    host.dataset.aicCursor = "1";
    // 出生时间戳：onDetach 快路的补擦用它区分「断开前留下的旧覆盖层」和
    // 「断开决定之后才点亮的新覆盖层」——后者绝不能摘（认领竞速那一课）
    host.dataset.aicBoot = String(Date.now());
    host.setAttribute("aria-hidden", "true");
    // 自己是 fixed 且零尺寸：里面的绝对定位元素就以视口左上角为原点，
    // 不受页面任何布局（transform、containing block、overflow）影响
    host.style.cssText =
      "position:fixed;left:0;top:0;width:0;height:0;margin:0;padding:0;border:0;" +
      "z-index:2147483647;pointer-events:none;";
    let sr;
    try {
      sr = host.attachShadow({ mode: "open" });
    } catch (e) {
      return { ok: false, why: String((e && e.message) || e) };
    }
    // shadow 里样式与页面互不影响，页面再怎么写 !important 也改不到这几个形状。
    //
    // **这几个节点不能用 innerHTML 装。** 页面下发 `require-trusted-types-for 'script'`
    // 的 CSP 时（YouTube、Gmail 一整类站点，不是个别页面），innerHTML 是 TrustedHTML
    // 的注入汇聚点，赋值当场抛 TypeError，整段装机就断在这一行：宿主还没 appendChild
    // 进 DOM、光晕没有、下面的 installShield 也永远跑不到。外面看到的是「接管了但页面上
    // 什么遮蔽都没有」，而每一次工具调用都报成功——正是 CONTRIBUTING 里说的那种静默失败。
    // 走策略也不行：站点可以用 trusted-types 指令限定允许的策略名，而覆盖 default 策略
    // 等于改页面自己的行为。DOM API 建法不依赖任何策略，对所有页面一致成立——
    // textContent / createElement / createElementNS / setAttribute 都不是注入汇聚点。
    // 改这段时别图省事退回字符串拼。
    const mkEl = (tag, cls) => {
      const n = doc.createElement(tag);
      if (cls) n.className = cls;
      return n;
    };
    const sty = doc.createElement("style");
    sty.textContent =
      ':host{all:initial}' +
      // 接管光晕：页面四边会话同色的内发光，回答「这一页正被 agent 驱动」。
      // 形态学 ego-lite（对着它的录屏逐帧校过）：三个要点——
      //   ① 动态范围大：低谷几乎退干净、峰值才铺开。下限抬高就成了常亮的
      //      静态底色，把页面中间也压住；
      //   ② 空间不对称：四条边各一片辉光，同周期错 1/4 相位，亮斑绕着视口
      //      转一圈——「波浪感」来自方向的流动，不是全屏同步的明暗；
      //   ③ 基底细环保底：呼吸到最低时页面上仍认得出「被接管」。
      // 呼吸不烧后台的电：后台标签页不产帧，CSS 动画自动停摆（和涟漪那条
      // 「帧驱动会一起停、一起续」是同一个机制）；前台**只动 opacity**——
      // 渐变和 box-shadow 全部静止，opacity 是合成器动画，不触发整视口重绘。
      // position:fixed 在 shadow 里照样以视口为参照（宿主没有 transform，
      // 不会成为 containing block），所以 inset:0 就是整个视口的边。
      '.g{position:fixed;inset:0;pointer-events:none;display:none}' +
      '.g.on{display:block}' +
      '.g span{position:absolute;inset:0;pointer-events:none;will-change:opacity;opacity:0}' +
      '.g .g0{box-shadow:inset 0 0 0 3px var(--gc),inset 0 0 50px 8px var(--gs);' +
      'animation:zga 2.2s ease-in-out infinite alternate}' +
      '@keyframes zga{0%{opacity:.25}100%{opacity:.8}}' +
      // 四条边的辉光深 170px，只在自己的相位窗口里亮起来，中心常态是干净的
      '.g .e1{background:linear-gradient(to bottom,var(--gs),var(--gs2) 60px,transparent 170px);' +
      'animation:zge 3.2s ease-in-out infinite}' +
      '.g .e2{background:linear-gradient(to left,var(--gs),var(--gs2) 60px,transparent 170px);' +
      'animation:zge 3.2s ease-in-out -0.8s infinite}' +
      '.g .e3{background:linear-gradient(to top,var(--gs),var(--gs2) 60px,transparent 170px);' +
      'animation:zge 3.2s ease-in-out -1.6s infinite}' +
      '.g .e4{background:linear-gradient(to right,var(--gs),var(--gs2) 60px,transparent 170px);' +
      'animation:zge 3.2s ease-in-out -2.4s infinite}' +
      '@keyframes zge{0%{opacity:0}50%{opacity:.9}100%{opacity:0}}' +
      // 动作时的加亮层：平时全透明，show 路径套 .pulse 让它炸一下再灭
      '.g .gp{box-shadow:inset 0 0 0 4px var(--gc),inset 0 0 130px 40px var(--gs)}' +
      '.g.pulse .gp{animation:zgp 650ms ease-out both}' +
      '@keyframes zgp{0%{opacity:1}100%{opacity:0}}' +
      // 屏蔽提示：真人输入被拦下时底部弹出的小胶囊，说清「怎么接管」后自己淡掉
      '.sh{position:fixed;left:50%;bottom:28px;transform:translateX(-50%);max-width:80vw;' +
      'white-space:nowrap;overflow:hidden;text-overflow:ellipsis;' +
      'font:600 12px/1.7 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;' +
      'color:#fff;background:rgba(17,17,17,.88);border-radius:99px;padding:6px 14px;' +
      'opacity:0;pointer-events:none;box-shadow:0 2px 10px rgba(0,0,0,.35)}' +
      '.sh.on{animation:zsh 2.6s ease both}' +
      '@keyframes zsh{0%{opacity:0;transform:translate(-50%,6px)}8%{opacity:1;transform:translate(-50%,0)}' +
      '80%{opacity:1;transform:translate(-50%,0)}100%{opacity:0;transform:translate(-50%,0)}}' +
      '.w{position:absolute;left:0;top:0;pointer-events:none;' +
      'transform:translate3d(var(--x,-100px),var(--y,-100px),0);' +
      'transition:transform var(--t,120ms) cubic-bezier(.22,.61,.36,1);will-change:transform}' +
      // **尖端必须正好压在锚点上，这是这个箭头唯一的正确性要求。**
      // 保证它的办法是把整条链上的偏移全部消成零：路径第一个点就是 (0,0)、
      // viewBox 从 0 0 起、svg 自己不带 left/top 偏移。于是「尖端在哪」只由
      // .w 的 transform 决定，没有任何一处可以偷偷算错。
      // overflow:visible 是必须的：白描边有一半在路径外侧，不放开会被 svg 视口切掉。
      // 改样式时**不要**给 .a 加 left/top，也不要动 viewBox 的原点。
      '.a{position:absolute;left:0;top:0;display:block;overflow:visible}' +
      // 停靠态的怠速浮动：接管后还没动作时，箭头原地轻微漂浮，表达「活着、待命」。
      // 动画挂在 .a 上而不是 .w 上（.w 的 transform 承载位置，不能碰），且**只在
      // .idle 时有**：任何真实动作重建 className 时 idle 自然脱落，尖端立刻回到
      // 精确钉锚——e2e 有按 getScreenCTM 量尖端落点的断言，动作后的箭头必须钉死
      '.w.idle .a{animation:zf 3.4s ease-in-out infinite}' +
      '@keyframes zf{0%,100%{transform:translate3d(0,0,0)}30%{transform:translate3d(2px,-4px,0)}' +
      '65%{transform:translate3d(-2px,2px,0)}}' +
      '.r{position:absolute;left:-19px;top:-19px;width:38px;height:38px;border-radius:50%;' +
      'border:2.5px solid rgba(255,255,255,.95);box-sizing:border-box;opacity:0;transform:scale(.25);' +
      'box-shadow:0 0 0 1.5px rgba(0,0,0,.45),inset 0 0 0 1.5px rgba(0,0,0,.3)}' +
      // **涟漪不等箭头，和点击同时开始（delay 0）。**
      //
      // 它以前是延迟 var(--t)=120ms 再放，好让「箭头先到、再按下」。看着更顺，
      // 但实测发现它把最该看见的那些点击全漏掉了：点链接这类会导航的操作，
      // 文档在约 130ms 时就被销毁，涟漪那 120ms 的延迟还没走完——
      // 采到 13 个点，透明度全程 0。也就是说**真的干了事的点击，一次涟漪都没有**。
      // 现在改成立刻起：箭头还在飞的时候圈就在落点上炸开了，而落点正是点击发生的
      // 地方，所以这反而更诚实。
      // 峰值也提前到 15%（约 63ms）——留给会导航的页面的窗口只有一百多毫秒，
      // 峰值再晚就又是「起了但没人看见」。
      // 用 CSS 的 animation 而不是 setTimeout：两者同为帧驱动，后台标签页不产帧时
      // 会一起停、一起续，不会错位（rAF 在后台标签页里根本不触发）
      '.w.click .r{animation:zr 420ms ease-out both}' +
      '.w.press .r{animation:zr 320ms ease-out both}' +
      // **第一帧就亮**，不从 0 爬。留给会导航的页面的窗口实测只有 70~130ms
      // （文档随即被销毁），爬升哪怕只占 15% 也会把它削成一闪而过的淡影：
      // 实测峰值只到 0.39。现在起手就是不透明的圈，之后一路放大淡出。
      '@keyframes zr{0%{opacity:1;transform:scale(.3)}100%{opacity:0;transform:scale(1.35)}}' +
      '.t{position:absolute;left:21px;top:24px;max-width:220px;white-space:nowrap;overflow:hidden;' +
      'text-overflow:ellipsis;font:600 11px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;' +
      'color:#fff;background:rgba(17,17,17,.86);border-radius:5px;padding:1px 6px;opacity:0;' +
      'box-shadow:0 1px 4px rgba(0,0,0,.35)}' +
      // 说明文字同理：延迟到箭头落地才显，会导航的点击上就永远显不出来
      '.w.labeled .t{animation:zt 1.6s ease-out both}' +
      '@keyframes zt{0%{opacity:0}6%{opacity:1}70%{opacity:1}100%{opacity:0}}';
    sr.appendChild(sty);
    // .g 放在 .w 前面：后来的兄弟在上层，箭头必须压在光晕之上
    const gEl = mkEl("div", "g");
    for (const cls of ["g0", "e1", "e2", "e3", "e4", "gp"]) gEl.appendChild(mkEl("span", cls));
    sr.appendChild(gEl);
    sr.appendChild(mkEl("div", "sh"));
    const wEl = mkEl("div", "w");
    wEl.appendChild(mkEl("span", "r"));
    // 经典箭头，**尖端就是路径的第一个点 (0,0)**，也就是锚点本身。
    // 比 0.22.0 那只大约 1.36 倍，纯色亮青 + 白描边：亮青在白底网页上和页面
    // 自身的配色最不容易撞，白描边保证深色页面上也切得出轮廓。
    // e2e 第 10k 节有断言按 getScreenCTM 量尖端的真实落点，改这段要跑它。
    // SVG 元素必须 createElementNS + setAttribute("class")：createElement 建出来的是
    // HTML 命名空间的同名元素（不渲染），而 SVG 的 .className 是只读的 SVGAnimatedString
    const SVGNS = "http://www.w3.org/2000/svg";
    const svgEl = doc.createElementNS(SVGNS, "svg");
    svgEl.setAttribute("class", "a");
    svgEl.setAttribute("width", "21");
    svgEl.setAttribute("height", "28");
    svgEl.setAttribute("viewBox", "0 0 21 28");
    svgEl.setAttribute("fill", "none");
    const pathEl = doc.createElementNS(SVGNS, "path");
    pathEl.setAttribute("d", "M0 0 L0 23.9 L6.7 17.7 L10.7 27.7 L15.4 25.8 L11.4 16.2 L20.4 16 Z");
    pathEl.setAttribute("fill", "#06B6D4");
    pathEl.setAttribute("stroke", "#fff");
    pathEl.setAttribute("stroke-width", "2.4");
    pathEl.setAttribute("stroke-linejoin", "round");
    svgEl.appendChild(pathEl);
    wEl.appendChild(svgEl);
    wEl.appendChild(mkEl("span", "t"));
    sr.appendChild(wEl);
    root.appendChild(host);
    installShield(); // 覆盖层在 = 接管中 = 真人输入拦下；宿主一没它就自我卸载
  }
  const sr = host.shadowRoot;
  if (!sr) return { ok: false };
  const g = sr.querySelector(".g");

  // 接管光晕的开/关/换色。装机脚本在每个新文档创建时都会调一次（见
  // cursorInstallSource），所以导航之后光晕自动回来，这里不用记任何状态。
  if (op === "glow") {
    if (!g) return { ok: false };
    if (A && A.off) {
      g.className = "g";
      return { ok: true };
    }
    const c = String((A && A.color) || "#06B6D4");
    g.style.setProperty("--gc", c);
    // 泛光两档用同色带透明度；颜色是 #RRGGBB，直接拼 8 位十六进制的 alpha
    g.style.setProperty("--gs", c + "66");
    g.style.setProperty("--gs2", c + "33");
    g.className = "g on";
    renewLease(host, A && A.ttl);
    return { ok: true };
  }

  const w = sr.querySelector(".w");
  if (!w) return { ok: false };
  host.style.display = "";

  const kind = String((A && A.kind) || "move");
  const label = A && A.label ? String(A.label).slice(0, 40) : "";
  // travelMs 显式给了就按它；**默认是 0（不滑）**。滑动是给正在看屏幕的人的，
  // 而它走 .w 的 transform 过渡，要合成帧才走得动——三类环境都没有帧：headless
  // （CLI 模式）、后台标签页（Windows 一帧不产；e2e 按 getScreenCTM 量尖端落点
  // 的断言就是这么红的，2026-09-28 本机：vars 已到、tip 恒在第一次的落点）、
  // 以及**开着焦点模拟的后台页**（ensureInteractive 把 visibilityState 伪装成
  // visible，但真帧还是不来——「看 visibilityState 决定滑不滑」那一版就是这么
  // 被打穿的）。没帧的环境里滑动没有意义，位置却必须准：尖端压不住锚点比不画
  // 更糟。想恢复滑动，给 show 传一个显式的 travelMs 就行，机制（--t）留着。
  const travel =
    A && A.travelMs != null ? Math.max(0, Math.min(600, Number(A.travelMs) || 0)) : 0;

  // 先清空 class 再强制一次重排：同一个 class 连着加两次不会重放动画，
  // 必须让上一次的动画真的结束掉。offsetWidth 就是那次同步重排。
  w.className = "w";
  void w.offsetWidth;
  w.style.setProperty("--t", travel + "ms");
  if (A && Number.isFinite(Number(A.x)) && Number.isFinite(Number(A.y))) {
    w.style.setProperty("--x", Math.round(Number(A.x)) + "px");
    w.style.setProperty("--y", Math.round(Number(A.y)) + "px");
  }
  const t = sr.querySelector(".t");
  if (t) t.textContent = label;
  w.className = "w" + (kind ? " " + kind : "") + (label ? " labeled" : "") + (A && A.idle ? " idle" : "");
  // 每次动作让光晕在呼吸底色之上再炸亮一下（.g3 那层）。
  // 清 class + 强制重排才能重放动画，和上面 .w 的讲究是同一条
  if (g && g.className.indexOf("on") >= 0) {
    g.className = "g on";
    void g.offsetWidth;
    g.className = "g on pulse";
  }
  renewLease(host); // 任何触碰都是续租
  return { ok: true };
}

export {
  cursorAgent,
};
