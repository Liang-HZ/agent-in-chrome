#!/usr/bin/env node
// CLI/headless 模式的浏览器：起 / 收 / 查 / 自检。
//
// 两种装法各有各的敲法：git 检出跑 `node scripts/cli-browser.mjs …`；npm / npx 装出来的
// 运行时是扁平布局、没有 `scripts/` 目录，走 bin 的子命令
// `npx stagefinch cli-browser …`（旗标一模一样）。
//
//   （无旗标）  起（已在跑就复用）并自检一遍
//   --headed   有头，想亲眼看它在干什么时用
//   --status   查
//   --stop     收
//
// 平时不用手动跑：MCP server 带 STAGEFINCH_LAUNCH=1 起来时会自己保证浏览器在。
// 这个脚本的用处是 ① 先把浏览器烘热，省掉每个会话的冷启动 ② 排查连不上
// ③ 跑 e2e——浏览器要在几轮测试之间一直活着。
//
// 起 / 收 / 查都只作用于 `STAGEFINCH_PROFILE` 指的那一个 profile（默认
// ~/.stagefinch/cli-profile）：记录是按 profile 分开放的，所以 --stop
// 收不到、也绝不会误收别的会话给别的 profile 起的浏览器。

import http from "node:http";

// 这个脚本**必须走端口传输**，所以在 import browser-launch 之前先把默认值摆好。
//
// 为什么：默认传输是管道（USE_PIPE = !KEEP_BROWSER，见 browser-launch.mjs）。管道模式
// 下浏览器绑在起它的那个进程上——本脚本一退，Chrome 三秒内自己也退。那样这个脚本的
// 两个主要用途都不成立：**烘热**（起完就退，浏览器该留给后面的会话）等于白烘，
// **e2e**（浏览器要在几轮测试之间一直活着）根本跑不起来。而且管道模式下 `info.wsUrl`
// 是 null，下面的 `Browser.connect(info.wsUrl)` 当场抛错退出，浏览器随 fd 关闭一起没了
// ——docs/CLI.md 让人裸跑这个脚本，撞上的就是这一条。
//
// 仅当新旧前缀都未显式指定时才设默认 KEEP=1（用户通过 STAGEFINCH_KEEP 或旧变量
// AGENT_IN_CHROME_KEEP 显式指定的值一律优先）。
// 因为 ESM 的 import 会被提到所有语句之前执行，只能改成动态 import 才排得到这一句前面。
if (process.env.STAGEFINCH_KEEP === undefined && process.env.AGENT_IN_CHROME_KEEP === undefined) {
  process.env.STAGEFINCH_KEEP ??= "1";
}

const {
  ensureBrowser,
  stopBrowserGracefully,
  markAdoptable,
  browserStatus,
  findBrowser,
  HEADLESS,
  PROFILE_DIR,
  USE_PIPE,
} = await import("../mcp/cdp/browser-launch.mjs");
const { Browser } = await import("../mcp/cdp/client.mjs");

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);

if (has("--status")) {
  const st = browserStatus();
  console.log(JSON.stringify(st, null, 2));
  process.exit(st.running ? 0 : 1);
}

if (has("--stop")) {
  // 走优雅退出（CDP Browser.close），不是直接发信号：整组 SIGTERM 会把 Chrome
  // 「刷 cookie 进 Default/Cookies」那段退出路径打断，实测持久 cookie 会一起没掉
  // （见 browser-launch.mjs 里 stopBrowserGracefully 的头注释）。收的时机在退出之前，
  // 所以这里等得起异步。
  const r = await stopBrowserGracefully();
  // 把 how 报出来：退回信号版意味着这一次没走成刷盘路径，profile 里的持久 cookie
  // 可能没落下去——这件事必须让人看见，不能藏在一句「已收掉」后面。
  // 但 expected 那种要分开说：管道传输的浏览器**没有**可连的调试端点，Browser.close
  // 这条路对它根本不存在，把它报成「没走通」会让人以为出了事、还去疑心 cookie 刷盘。
  const how =
    r.how === "graceful"
      ? "优雅退出"
      : r.how === "signal"
        ? r.expected
          ? "信号收掉（管道传输本来就只能这样收）"
          : "信号收掉（没走成优雅退出）"
        : "";
  console.log(`${r.stopped ? `已收掉（${how}）` : r.how === "none" ? "没有在跑的浏览器" : `没收掉（${how}）`}：${PROFILE_DIR}`);
  if (r.fallbackReason) console.log(`  ${r.expected ? "为什么不走优雅退出" : "优雅退出这条路没走通"}：${r.fallbackReason}`);
  // 没收掉必须是**非零退出码**：--stop 的全部意义是把 profile 腾出来，收不掉的话
  // 下一次冷启动会输掉 ProcessSingleton 当场死掉（报「浏览器在握手前就退出了」）。
  // 以前不管收没收掉一律 exit(0)，脚本里串着用的人看不出这一步失败了。
  if (!r.stopped && r.how !== "none") {
    console.log(`  pid=${r.pid} 还活着，SIGTERM/SIGKILL 都没收掉它。它占着 ${PROFILE_DIR}，`);
    console.log("  在它退出之前这个 profile 起不了新浏览器——手动确认那个进程是什么再收。");
    process.exit(1);
  }
  process.exit(0);
}

const headless = has("--headed") ? false : HEADLESS;

// 先看二进制在不在，缺了就直接把话说清楚，别等起不来再猜
const { bin, kind, stable } = findBrowser();
console.log(`浏览器  ${kind}${stable ? "" : "（不是正式版，指纹会差一截）"}\n        ${bin}`);

const info = await ensureBrowser({ headless });
console.log(`进程    pid=${info.pid}（${info.adopted ? "复用" : "新起"}）headless=${info.headless}`);
console.log(`版本    ${info.version}`);
console.log(`端点    ${info.wsUrl || `管道（fd3/fd4，pid=${info.pid} 一退它就退）`}`);
console.log(`profile ${info.profileDir}`);
if (USE_PIPE)
  console.log(
    "注意    这次是管道传输（STAGEFINCH_CDP_TRANSPORT=pipe 压过了默认值）：\n" +
      "        浏览器绑在本进程上，脚本一退它就退——烘热不会留下任何东西，e2e 也接不上。"
  );

// -------------------------------------------------------------------- 自检
//
// 判据要落在「页面真的动了」上，不是「命令没报错」——这个项目栽在后者上过两次。

// 两种传输都接得住（管道模式只在用户显式指定时才会走到）
const br = await Browser.connect(info.pipe ? { pipe: info.pipe } : info.wsUrl);
const t0 = Date.now();
const { targetId } = await br.client.send("Target.createTarget", { url: "about:blank" });
// 等 autoAttach 把它送进 target 表
for (let i = 0; i < 40 && !br.targets.get(targetId)?.sessionId; i++)
  await new Promise((r) => setTimeout(r, 50));
const rec = br.targets.get(targetId);
if (!rec) {
  console.log("\n❌ 新开的标签页没出现在 target 表里（autoAttach 没生效？）");
  process.exit(1);
}

// 起一个一次性的本地站，而不是用 data: URL 或外网。
// 为什么非要个 http 源：navigator.userAgentData（UA-CH，反爬最爱读的那组高熵值）
// 只在**安全上下文**里暴露，data: 和 about:blank 都读不到。127.0.0.1 算安全源。
const srv = http.createServer((_q, s) => {
  s.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  s.end("<title>aic-selfcheck</title><h1 id=h>hello</h1>");
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const html = `http://127.0.0.1:${srv.address().port}/`;
await br.send(rec, "Page.enable");
await br.send(rec, "Page.navigate", { url: html });
let title = "";
for (let i = 0; i < 60; i++) {
  const r = await br.send(rec, "Runtime.evaluate", {
    expression: "document.title + '|' + (document.getElementById('h')?.textContent || '')",
    returnByValue: true,
  });
  title = r.result?.value || "";
  if (title.startsWith("aic-selfcheck|hello")) break;
  await new Promise((r) => setTimeout(r, 50));
}
// 站点真能读到的那几项，原样报出来——指纹是这个产品的立身之本，不该靠推测
const fp = (
  await br.send(rec, "Runtime.evaluate", {
    expression: `(async () => JSON.stringify({
      ua: navigator.userAgent,
      webdriver: navigator.webdriver,
      brands: navigator.userAgentData?.brands,
      fullVersionList: (await navigator.userAgentData?.getHighEntropyValues(["fullVersionList"]))?.fullVersionList,
      languages: navigator.languages,
    }))()`,
    awaitPromise: true,
    returnByValue: true,
  })
).result?.value;
await br.client.send("Target.closeTarget", { targetId });
br.client.close();
srv.close();

const o = JSON.parse(fp);
console.log("\n站点看到的指纹：");
console.log(`  UA         ${o.ua}`);
console.log(`  webdriver  ${o.webdriver}${o.webdriver ? "  ← 必须是 false，见 browser-launch.mjs 里那条 flag" : ""}`);
console.log(`  brands     ${JSON.stringify(o.brands)}`);
console.log(`  版本清单   ${JSON.stringify(o.fullVersionList)}`);
console.log(`  languages  ${JSON.stringify(o.languages)}`);
if (String(o.ua).includes("Headless"))
  console.log(
    "  ↑ UA 里带 Headless —— 真实站点看得见。正常路径上它在**起进程时**就被抹掉了" +
      "（browser-launch.mjs 的 --user-agent），这里还带着说明那道没生效：多半是取有头 UA 的" +
      " `--version` 那次调用失败了。走 MCP 时 shim 会在 attach 时补一层兜底。"
  );

if (title.startsWith("aic-selfcheck|hello")) {
  // 这个脚本不带旗标跑就是「烘热」：起完浏览器自己退出，浏览器留给后面的会话认领。
  // 账上必须记一笔 adoptable，否则本进程一退，它在 sweepOrphans 眼里就是孤儿，
  // 下一个 MCP server 启动时先把它杀了再冷启动——烘热等于白烘。
  markAdoptable();
  console.log(`\n✅ 自检通过（${((Date.now() - t0) / 1000).toFixed(1)}s）：开标签页 → 导航 → 读到了页面里的真实内容`);
  process.exit(0);
}
console.log(`\n❌ 自检失败：页面里读回来的是 ${JSON.stringify(title)}`);
process.exit(1);
