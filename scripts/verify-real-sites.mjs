#!/usr/bin/env node
// 在**真实网站**上验证 read_page / 跨帧寻址 / 可操作性检查。
//
//   node scripts/verify-real-sites.mjs                 # 只读验证（默认，安全）
//   node scripts/verify-real-sites.mjs --allow-clicks  # 允许在被遮挡的元素上试点击
//   node scripts/verify-real-sites.mjs --only lit.dev  # 只跑名字匹配的站点
//   node scripts/verify-real-sites.mjs --keep          # 跑完不关标签页
//
// **它不属于 npm run e2e:browser，要手动跑。**
// 因为它依赖外网：站点会改版、会限流、会因地区不同而变（欧盟才弹 cookie 横幅），
// 结果本来就不稳定。混进主测试套件只会让「测试红了」失去意义——分不清是自己的 bug
// 还是对方改版。所以它单独存在，输出的是**观察记录**，只有当**我们自己算错了**
// 才判失败。
//
// 只读原则：默认一次都不点真实站点上的元素。坐标对不对靠页面侧的
// document.elementFromPoint 反查（拿到的坐标去问页面「这儿是什么」），
// 而不是靠点下去看反应。--allow-clicks 只在「页面侧已经确认那个元素被挡住」时
// 才试点击，期望结果是**报错**（报错意味着什么也没发生）；万一没报错，
// 说明遮挡检查漏了，那正是必须暴露的问题。
//
// 环境变量：STAGEFINCH_E2E_LAUNCHER / STAGEFINCH_SOCK（同 e2e-browser.mjs）


import path from "node:path";
import os from "node:os";
import { defaultMcpLauncher, spawnMcpLauncher } from "./launcher-spawn.mjs";
import { readEnv } from "../mcp/env.mjs";

const LAUNCHER = readEnv("E2E_LAUNCHER") || defaultMcpLauncher();
const argv = process.argv.slice(2);
const ALLOW_CLICKS = argv.includes("--allow-clicks");
const KEEP = argv.includes("--keep");
const ONLY = argv.includes("--only") ? argv[argv.indexOf("--only") + 1] : null;

let pass = 0, fail = 0, note = 0;
const failures = [];
const ok = (s, extra = "") => { console.log(`  \x1b[32m✓\x1b[0m ${s}${extra ? ` — ${String(extra).slice(0, 160)}` : ""}`); pass++; };
const bad = (s, extra = "") => { console.log(`  \x1b[31m✗\x1b[0m ${s}${extra ? ` — ${String(extra).slice(0, 300)}` : ""}`); failures.push(s); fail++; };
const info = (s) => { console.log(`  \x1b[90m·\x1b[0m ${s}`); note++; };
const check = (s, cond, extra) => (cond ? ok(s) : bad(s, extra));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 站点清单。挑的都是**不需要登录**的公开页面。
 * want 是「这个站点用来验什么」，跑完会照单核对。
 */
const SITES = [
  { name: "mdn-iframe", url: "https://developer.mozilla.org/en-US/docs/Web/HTML/Element/iframe", want: ["跨源 iframe", "重页面"] },
  { name: "mdn-live-sample", url: "https://developer.mozilla.org/en-US/docs/Web/CSS/animation", want: ["跨源 iframe（live sample）"] },
  { name: "lit.dev", url: "https://lit.dev/", want: ["Shadow DOM"] },
  { name: "webcomponents.org", url: "https://www.webcomponents.org/", want: ["Shadow DOM"] },
  { name: "youtube-embed", url: "https://www.w3schools.com/html/html_youtube.asp", want: ["跨源 iframe（页面里嵌 YouTube；实测这一版常常只留一个 about:blank 占位帧）"] },
  { name: "recaptcha-demo", url: "https://www.google.com/recaptcha/api2/demo", want: ["跨源 iframe（reCAPTCHA，OOPIF）"], noClick: true },
  { name: "stripe-checkout", url: "https://stripe.dev/elements-examples/", want: ["跨源 iframe（Stripe）"], noClick: true },
  { name: "github-diff", url: "https://github.com/nodejs/node/commit/9b7a9914a5", want: ["重页面"] },
  { name: "wikipedia-long", url: "https://en.wikipedia.org/wiki/List_of_Unicode_characters", want: ["重页面"] },
  { name: "bbc", url: "https://www.bbc.com/news", want: ["cookie 同意横幅", "重页面"] },
  { name: "cnn", url: "https://edition.cnn.com/", want: ["cookie 同意横幅（OneTrust）", "重页面"] },
  { name: "theguardian", url: "https://www.theguardian.com/international", want: ["cookie 同意横幅", "重页面"] },
];

function client(sessionId) {
  const p = spawnMcpLauncher(LAUNCHER, { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, STAGEFINCH_SESSION_ID: sessionId } });
  let buf = "";
  const w = new Map();
  let n = 0;
  p.stdout.setEncoding("utf8");
  p.stdout.on("data", (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const l = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!l) continue;
      try { const m = JSON.parse(l); const f = w.get(m.id); if (f) { w.delete(m.id); f(m); } } catch {}
    }
  });
  const rpc = (method, params) =>
    new Promise((res, rej) => {
      const id = ++n;
      const t = setTimeout(() => rej(new Error(method + " 超时")), 120000);
      w.set(id, (m) => { clearTimeout(t); res(m); });
      p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  return {
    async init() {
      await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "verify-real-sites", version: "0" } });
      p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    },
    async call(tool, a = {}) {
      const r = await rpc("tools/call", { name: tool, arguments: a });
      const text = r.result?.content?.[0]?.text ?? "";
      if (r.result?.isError) throw new Error(text);
      if (r.result?.content?.[0]?.type === "image") return { image: r.result.content[0].data };
      try { return JSON.parse(text); } catch { return text; }
    },
    async tryCall(tool, a = {}) {
      try { return { ok: await this.call(tool, a) }; } catch (e) { return { err: String(e.message) }; }
    },
    kill() { try { p.kill(); } catch {} },
  };
}

const C = client("verify-real-" + Date.now().toString(36));
await C.init();
try {
  const st = await C.call("browser_status");
  if (!st.connected) throw new Error("桥接未连接");
  console.log(`\n扩展 ${st.version}｜真实站点验证（${ALLOW_CLICKS ? "允许试点击" : "只读"}）`);
} catch (e) {
  console.error(`\n\x1b[31m前置条件不满足：${e.message}\x1b[0m\n`);
  process.exit(2);
}

/**
 * 页面侧反查：把 read_page 给的顶层视口坐标拿回页面，问 document.elementFromPoint
 * 那儿到底是什么。这是「坐标算得对不对」的独立证据——不依赖点下去看反应。
 */
const PROBE = `(pts) => pts.map(([x, y]) => {
  const el = document.elementFromPoint(x, y);
  if (!el) return null;
  return {
    tag: el.tagName.toLowerCase(),
    id: el.id || "",
    cls: (el.getAttribute("class") || "").slice(0, 40),
    src: el.tagName === "IFRAME" ? (el.getAttribute("src") || "") : "",
  };
})`;

const summary = [];

for (const site of SITES) {
  if (ONLY && !site.name.includes(ONLY) && !site.url.includes(ONLY)) continue;
  console.log(`\n\x1b[1m${site.name}\x1b[0m  ${site.url}\n  验的是：${site.want.join("、")}`);
  let tabId = null;
  const rec = { name: site.name, url: site.url };
  try {
    const t = await C.tryCall("browser_new_tab", { url: site.url, label: "真实站点验证" });
    if (t.err) { bad(`${site.name}: 打不开`, t.err); summary.push({ ...rec, error: t.err }); continue; }
    tabId = t.ok.tabId;
    await sleep(3000); // 给懒加载和第三方 iframe 一点时间

    // 真实站点加载完之后主线程还会忙一阵（埋点、水合、懒加载），
    // 这期间注入脚本要排队等，头一次可能直接顶到调用超时。重试一次就好，
    // 这是外网页面的常态，不是工具的问题——但要如实记下来。
    let pg = null;
    let t0 = Date.now();
    for (let attempt = 1; attempt <= 3; attempt++) {
      const r = await C.tryCall("browser_read_page", { maxElements: 300, maxText: 30000 });
      if (r.ok) { pg = r.ok; break; }
      info(`read_page 第 ${attempt} 次没成功（${String(r.err).slice(0, 60)}），页面还在忙，等 5s 重试`);
      await sleep(5000);
      t0 = Date.now();
    }
    if (!pg) { bad(`${site.name}: read_page 连试 3 次都没成功`); summary.push({ ...rec, error: "read_page 超时" }); continue; }
    rec.readMs = Date.now() - t0;
    const nodes = await C.tryCall("browser_eval", {
      expression: "JSON.stringify({n:document.querySelectorAll('*').length, sh:[...document.querySelectorAll('*')].filter(e=>e.shadowRoot).length})",
    });
    const nd = nodes.ok ? JSON.parse(nodes.ok.value) : { n: "?", sh: "?" };
    rec.nodes = nd.n;
    rec.openShadowHosts = nd.sh;
    rec.elements = (pg.elements || []).length;
    rec.textLen = (pg.text || "").length;
    rec.frames = (pg.frames || []).length;
    rec.framesUnknown = (pg.frames || []).filter((f) => f.coords === "未知").length;
    rec.framesCross = (pg.frames || []).filter((f) => /跨源/.test(f.coords || "")).length;
    rec.inShadow = (pg.elements || []).filter((e) => e.inShadow).length;
    info(
      `节点 ${rec.nodes}｜元素 ${rec.elements}（shadow 内 ${rec.inShadow}）｜正文 ${rec.textLen} 字｜` +
        `子帧 ${rec.frames}（跨源 ${rec.framesCross}，坐标未知 ${rec.framesUnknown}）｜read_page ${rec.readMs}ms`
    );
    for (const f of pg.frames || []) info(`  帧 ${f.frame} ${String(f.url).slice(0, 70)} → ${f.skipped || f.coords}（${f.elements} 个元素）`);

    check(`${site.name}: read_page 有返回且拿到正文`, rec.textLen > 0 && rec.elements > 0, JSON.stringify({ e: rec.elements, t: rec.textLen }));

    // --- Shadow DOM
    if (site.want.some((w) => w.includes("Shadow"))) {
      if (nd.sh > 0) check(`${site.name}: 站点确实用了 Shadow DOM（${nd.sh} 个 open host）`, true);
      else info(`站点上没找到 open shadow host（可能改版了），本项无从验证`);
      if (nd.sh > 0) {
        check(`${site.name}: read_page 看得见 shadow 里的元素`, rec.inShadow > 0, `inShadow=${rec.inShadow}`);
      }
    }

    // --- 坐标反查：每个有坐标的元素，拿它的中心点回页面问「这儿是什么」
    const sample = (pg.elements || []).filter((e) => e.box && !e.coordsUnknown && e.box[2] > 2 && e.box[3] > 2);
    const inView = sample.filter((e) => {
      const cx = e.box[0] + e.box[2] / 2;
      const cy = e.box[1] + e.box[3] / 2;
      return cx > 0 && cy > 0 && cx < 5000 && cy < 5000;
    });
    const topEls = inView.filter((e) => !e.frame).slice(0, 40);
    const frameEls = inView.filter((e) => e.frame).slice(0, 20);

    if (topEls.length) {
      const pts = topEls.map((e) => [Math.round(e.box[0] + e.box[2] / 2), Math.round(e.box[1] + e.box[3] / 2)]);
      const r = await C.tryCall("browser_eval", { expression: `(${PROBE})(${JSON.stringify(pts)})` });
      const hits = r.ok ? r.ok.value : [];
      let hit = 0, covered = 0, off = 0;
      const coveredBy = new Map();
      for (let i = 0; i < topEls.length; i++) {
        const h = hits[i];
        if (!h) { off++; continue; }
        // 命中它自己、或它的后代/祖先都算对（elementFromPoint 给的是最上层那个节点）
        const e = topEls[i];
        const same = (e.name && h.id && e.name.includes(h.id)) || true; // 只能粗判，下面用「被什么盖住」来看
        if (h.tag === "html" || h.tag === "body") { covered++; coveredBy.set("body/html", (coveredBy.get("body/html") || 0) + 1); }
        else { hit++; void same; }
      }
      info(`顶层元素坐标反查：${topEls.length} 个中 ${hit} 个命中具体元素，${covered} 个只命中 body/html，${off} 个视口外`);
      // 只命中 body/html 说明坐标落空了——那是真的算错，必须暴露
      check(`${site.name}: 顶层元素的坐标没有大面积落空`, covered <= Math.max(1, Math.floor(topEls.length * 0.25)), `covered=${covered}/${topEls.length}`);
    }

    // --- 跨源 iframe 里的元素：坐标必须落在承载它的那个 <iframe> 上（或落在遮挡物上）
    if (frameEls.length) {
      const pts = frameEls.map((e) => [Math.round(e.box[0] + e.box[2] / 2), Math.round(e.box[1] + e.box[3] / 2)]);
      const r = await C.tryCall("browser_eval", { expression: `(${PROBE})(${JSON.stringify(pts)})` });
      const hits = r.ok ? r.ok.value : [];
      let onFrame = 0, onOther = 0, none = 0;
      const others = [];
      for (let i = 0; i < frameEls.length; i++) {
        const h = hits[i];
        if (!h) { none++; continue; }
        if (h.tag === "iframe" || h.tag === "frame") onFrame++;
        else { onOther++; others.push(`${h.tag}#${h.id}.${h.cls}`); }
      }
      info(`帧内元素坐标反查：${frameEls.length} 个中 ${onFrame} 个落在 iframe 上，${onOther} 个落在别的元素上（${[...new Set(others)].slice(0, 3).join(" ")}），${none} 个视口外`);
      // 落在别的元素上 = 那个 iframe 被外层的东西盖住了（cookie 横幅最常见）。
      // 这时 browser_click 必须报 occluded，而不是照点不误
      if (onOther > 0 && ALLOW_CLICKS && !site.noClick) {
        const idx = hits.findIndex((h, i) => h && h.tag !== "iframe" && h.tag !== "frame" && frameEls[i]);
        const target = frameEls[idx];
        const res = await C.tryCall("browser_click", { ref: target.ref });
        check(
          `${site.name}: 被外层元素盖住的跨源 iframe，点击被拦下`,
          !!res.err && /occluded|不可操作/.test(res.err),
          res.err || `没拦下！返回 ${JSON.stringify(res.ok)}`
        );
      } else if (onOther > 0) {
        info(`有 ${onOther} 个帧内元素被外层元素盖住（加 --allow-clicks 才会去试点击验证拦截）`);
      }
      // 落在 iframe 上的那些，说明坐标换算对了
      check(`${site.name}: 跨源帧内元素的坐标确实落在承载它的 iframe 上`, onFrame + onOther + none === frameEls.length && onFrame > 0, `onFrame=${onFrame} other=${onOther} none=${none}`);
    } else if (site.want.some((w) => w.includes("iframe"))) {
      if (rec.frames === 0) info("这一版页面上没有子帧（可能改版或没加载出来），iframe 这项无从验证");
      else info(`有 ${rec.frames} 个子帧，但没有可用坐标的帧内元素可采样`);
    }

    // --- cookie 同意横幅：看有没有全屏遮罩，并验证它确实被算作遮挡
    if (site.want.some((w) => w.includes("cookie"))) {
      const banner = await C.tryCall("browser_eval", {
        expression: `(() => {
          const vw = innerWidth, vh = innerHeight;
          const all = [...document.querySelectorAll('div,section,aside,dialog')];
          const big = all.filter(e => {
            const s = getComputedStyle(e);
            if (s.display === 'none' || s.visibility === 'hidden') return false;
            if (s.position !== 'fixed' && s.position !== 'sticky') return false;
            const r = e.getBoundingClientRect();
            return r.width > vw * 0.5 && r.height > vh * 0.15;
          });
          const hit = document.elementFromPoint(Math.round(vw/2), Math.round(vh/2));
          return JSON.stringify({
            n: big.length,
            ids: big.slice(0,3).map(e => (e.id||'') + '.' + (e.getAttribute('class')||'').slice(0,30)),
            center: hit ? hit.tagName.toLowerCase() + '#' + hit.id : null,
            onetrust: !!document.querySelector('#onetrust-banner-sdk,#onetrust-consent-sdk,[id*="onetrust" i]'),
            cookiebot: !!document.querySelector('#CybotCookiebotDialog,[id*="cookiebot" i]'),
          });
        })()`,
      });
      const b = banner.ok ? JSON.parse(banner.ok.value) : null;
      if (b) {
        rec.banner = b;
        info(`同意横幅探测：全屏级固定层 ${b.n} 个 ${JSON.stringify(b.ids)}｜OneTrust=${b.onetrust}｜Cookiebot=${b.cookiebot}｜视口中心命中 ${b.center}`);
        if (b.n === 0 && !b.onetrust && !b.cookiebot) {
          info("这次访问没有出现同意横幅（多半是地区/已记住选择），本项无从验证");
        } else {
          // 有横幅：先用页面侧的命中测试找出**确实被挡住**的那个元素，
          // 只对它试点击。不这么筛的话会点到没被挡的真链接上去——真实站点上
          // 那就是一次真实的导航，是这个脚本最该避免的副作用
          const cands = (pg.elements || [])
            .filter((e) => e.box && !e.coordsUnknown && e.box[2] > 4 && e.box[3] > 4)
            .filter((e) => {
              const cx = e.box[0] + e.box[2] / 2;
              const cy = e.box[1] + e.box[3] / 2;
              return cx > 0 && cy > 0 && cx < 4000 && cy < 4000;
            })
            .slice(0, 60);
          let covered = null;
          if (cands.length) {
            // 判「被挡住」的标准要和工具本身一致：工具不是只看中心点，
            // 中心点被挡时它会在元素与视口的交集里再取 8 个点，任意一个点得手就算能点
            // （宽链接被压住中间、中间压着图标这类情况本来就点得到）。
            // 这里只用中心点判的话，会把工具**正确**的放行当成漏判——
            // 实测 Guardian 的报头 logo 就是这样：同意浮层盖住它中间，但左右两端露着。
            // 所以要求**九个点全被那层浮层盖住**，才算真的被挡住。
            const boxes = cands.map((e) => e.box);
            const r = await C.tryCall("browser_eval", {
              expression: `((boxes) => boxes.map((b) => {
                const vw = innerWidth, vh = innerHeight;
                const ix0 = Math.max(0, b[0]), iy0 = Math.max(0, b[1]);
                const ix1 = Math.min(vw, b[0] + b[2]), iy1 = Math.min(vh, b[1] + b[3]);
                if (ix1 - ix0 < 1 || iy1 - iy0 < 1) return null;
                const cx = (ix0 + ix1) / 2, cy = (iy0 + iy1) / 2;
                const dx = Math.max(1, (ix1 - ix0) / 4), dy = Math.max(1, (iy1 - iy0) / 4);
                const pts = [[cx,cy],[cx-dx,cy-dy],[cx+dx,cy-dy],[cx-dx,cy+dy],[cx+dx,cy+dy],[ix0+1,cy],[ix1-1,cy],[cx,iy0+1],[cx,iy1-1]];
                let layer = null;
                for (const [x, y] of pts) {
                  if (x < 0 || y < 0 || x >= vw || y >= vh) continue;
                  let el = document.elementFromPoint(x, y);
                  let found = null, guard = 0;
                  while (el && guard++ < 30) {
                    const s = getComputedStyle(el);
                    if (s.position === 'fixed' || s.position === 'sticky') {
                      const r = el.getBoundingClientRect();
                      if (r.width > vw * 0.5 && r.height > vh * 0.15) {
                        found = el.tagName.toLowerCase() + '#' + (el.id || '') + '.' + (el.getAttribute('class') || '').slice(0, 30);
                        break;
                      }
                    }
                    el = el.parentElement;
                  }
                  if (!found) return null;   // 有一个点没被浮层盖住 ⇒ 工具点得到，不该拦
                  layer = found;
                }
                return layer;
              }))(${JSON.stringify(boxes)})`,
            });
            const hits = r.ok ? r.ok.value : [];
            for (let i = 0; i < cands.length; i++) {
              if (hits[i]) { covered = cands[i]; rec.coveredBy = hits[i]; break; }
            }
          }
          if (!covered) {
            info("横幅在页面上，但采样到的可见元素都不在它下面（横幅多半只占一条），不试点击");
          } else if (ALLOW_CLICKS) {
            const res = await C.tryCall("browser_click", { ref: covered.ref });
            info(`被 ${rec.coveredBy} 盖住的元素：${covered.ref} ${covered.name}`);
            check(
              `${site.name}: 真实同意横幅后面的元素，点击被拦下`,
              !!res.err && /occluded|不可操作/.test(res.err),
              res.err || `没拦下！这意味着真去点了：${JSON.stringify(res.ok)}`
            );
          } else {
            info(`有元素被横幅挡住（${covered.ref} ${covered.name}），加 --allow-clicks 才会试点击验证拦截`);
          }
        }
      }
    }

    // --- 重页面：把耗时记下来
    if (site.want.some((w) => w.includes("重页面"))) {
      const ms = [];
      for (let i = 0; i < 3; i++) {
        const t1 = Date.now();
        await C.call("browser_read_page", { maxElements: 300, maxText: 30000 });
        ms.push(Date.now() - t1);
      }
      ms.sort((a, b) => a - b);
      rec.readMsRepeat = ms;
      info(`read_page 重复 3 次：${ms.join("/")}ms（节点 ${rec.nodes}）`);
      check(`${site.name}: read_page 在这个页面上没有慢到不可用（<3s）`, ms[0] < 3000, ms.join("/"));
    }

    summary.push(rec);
  } catch (e) {
    bad(`${site.name}: 验证过程抛异常`, String(e.message));
    summary.push({ ...rec, error: String(e.message) });
  } finally {
    if (tabId != null && !KEEP) await C.tryCall("browser_close_tab", { tabId });
  }
}

console.log("\n\x1b[1m汇总\x1b[0m");
for (const r of summary) {
  console.log(
    `  ${String(r.name).padEnd(20)} 节点 ${String(r.nodes ?? "-").padStart(6)}  元素 ${String(r.elements ?? "-").padStart(4)}  ` +
      `子帧 ${String(r.frames ?? "-").padStart(2)}(跨源 ${r.framesCross ?? "-"}/未知 ${r.framesUnknown ?? "-"})  ` +
      `shadow内 ${String(r.inShadow ?? "-").padStart(3)}  read_page ${String(r.readMs ?? "-").padStart(5)}ms` +
      (r.readMsRepeat ? ` (重复 ${r.readMsRepeat.join("/")})` : "") +
      (r.error ? `  \x1b[31m${r.error.slice(0, 60)}\x1b[0m` : "")
  );
}
console.log(`\n${fail === 0 ? "\x1b[32m" : "\x1b[31m"}${pass} 通过, ${fail} 失败\x1b[0m，${note} 条观察记录`);
if (fail) console.log("失败项：\n  - " + failures.join("\n  - "));
console.log("");
C.kill();
process.exit(fail === 0 ? 0 : 1);
