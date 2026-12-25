#!/usr/bin/env node
// 配置真源 + 热更新。
//
// 这里守的是三件「错了不会报错、只会悄悄放宽」的事：
//   1. 坏配置必须**失败关闭**——保住上一份好的，绝不回落成默认值。默认比用户的设置宽松，
//      静默回落等于替他把关掉的工具打开，而且没人会发现。
//   2. 关掉的工具被调用时报「关掉了」，不是「不存在」。后者会让模型以为自己记错名字，
//      换着法子重试；前者它才会改道。
//   3. 每个工具都得在档位表里登记。漏登记的工具会从所有 observe 用户的工具表里消失，
//      而 tools/list 少一个工具是不会有人报 bug 的。
//
//   node scripts/test-config.mjs

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import * as cfg from "../mcp/config.mjs";
import { TOOL_TIER, TIER_RANK, PARAM_REQUIRES_FULL, REVEAL_REQUIRES_FULL, FREE_JS_PARAM_NAMES } from "../mcp/tool-tiers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = path.join(ROOT, "mcp", "server.mjs");

let passed = 0;
let failed = 0;
const check = (name, cond, extra = "") => {
  if (cond) {
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
    passed++;
  } else {
    console.log(`  \x1b[31m✗\x1b[0m ${name}${extra ? ` — ${extra}` : ""}`);
    failed++;
  }
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** 轮询等条件成立，最多 timeout 毫秒。等到就立刻返回——固定 sleep 既慢又赌运气 */
const waitUntil = async (cond, timeout = 3000, step = 20) => {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    if (cond()) return true;
    await sleep(step);
  }
  return cond();
};

// ------------------------------------------------------------ 校验与默认值

console.log("\n\x1b[1m配置校验\x1b[0m");
{
  const d = cfg.normalize({});
  check("空对象补出完整默认值", d.value.tools.profile === "full" && Array.isArray(d.value.tools.disable));
  check("默认档是 full（升级上来的老用户行为不变）", cfg.DEFAULTS.tools.profile === "full");

  check("顶层不是对象 → value 为 null（交给调用方失败关闭）", cfg.normalize([1, 2]).value === null);
  check("顶层是 null 也一样", cfg.normalize(null).value === null);

  // 认不出的档位名 = **致命**，和「顶层不是对象」同级（2026-09-06 修）。
  // 以前这里只记一条 problem 就让 value 停在默认的 full 上，于是 "nonsense" /
  // "Observe"（大写 O）这类手抄错误一律**静默放宽成完全档**——铁律 1 说的就是这件事。
  const bad = cfg.normalize({ tools: { profile: "superuser" } });
  check("不认识的档位 = 致命，value 为 null（绝不静默回落成更宽松的 full）", bad.value === null, JSON.stringify(bad.value));
  check("并且说清楚了哪里不对", bad.problems.some((p) => p.includes("profile")));
  const caseTypo = cfg.normalize({ tools: { profile: "Observe" } });
  check("大小写写错也是致命（不是「差不多就按 full 来」）", caseTypo.value === null, JSON.stringify(caseTypo.value));

  const dup = cfg.normalize({ tools: { disable: ["browser_eval", "browser_eval", "browser_cdp"] } });
  check("disable 去重", JSON.stringify(dup.value.tools.disable) === '["browser_eval","browser_cdp"]');

  const mixed = cfg.normalize({ tools: { disable: ["browser_eval", 42, null] } });
  check("disable 里的非字符串被剔掉", JSON.stringify(mixed.value.tools.disable) === '["browser_eval"]');
  check("并且报出来", mixed.problems.some((p) => p.includes("非字符串")));

  const future = cfg.normalize({ tools: { profile: "observe" }, somethingNew: true });
  check("不认识的字段被忽略而不是整份作废（老 server 读新配置）", future.value.tools.profile === "observe");
  check("但会指出来", future.problems.some((p) => p.includes("somethingNew")));

  // 旧三档配置的迁移：readonly → observe（同能力换名），standard → full（放宽——
  // 静默削减用户已有的能力比多给一点危险更糟）。迁移是 note 不是 problem：
  // host 的 config-set 见到 problems 会整个拒收，老 popup 发旧值必须仍然存得进去
  const ro = cfg.normalize({ tools: { profile: "readonly" } });
  check("旧档位 readonly 迁移到 observe", ro.value.tools.profile === "observe", JSON.stringify(ro.value.tools));
  const std = cfg.normalize({ tools: { profile: "standard" } });
  check("旧档位 standard 迁移到 full（放宽方向，不是 observe）", std.value.tools.profile === "full", JSON.stringify(std.value.tools));
  check("迁移不算 problem（老 popup 发旧值仍能存盘）", ro.problems.length === 0 && std.problems.length === 0, JSON.stringify(ro.problems));
  check("但有 note 说明改名（server 会打进 stderr）", ro.notes.some((n) => /旧档位/.test(n)) && std.notes.some((n) => /旧档位/.test(n)), JSON.stringify(ro.notes));

  // 配置文件比任何一版工具表活得久：写了个还没实现/已删除的工具名不该让整份配置作废
  const ghost = cfg.normalize({ tools: { disable: ["browser_not_a_real_tool"] } });
  check("不存在的工具名不让配置作废", ghost.value !== null && ghost.value.tools.disable.length === 1);
}

// ---------------------------------------------------------------- 读写与原子性

console.log("\n\x1b[1m读写\x1b[0m");
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aic-cfg-"));
  const file = path.join(dir, "config.json");

  const miss = cfg.loadSync(file);
  check("文件不存在 → source=default，给默认值", miss.source === "default" && miss.value.tools.profile === "full");

  cfg.saveSync({ tools: { profile: "observe", disable: ["browser_batch"] } }, file);
  const got = cfg.loadSync(file);
  check("写完读回来一致", got.source === "file" && got.value.tools.profile === "observe");
  check("disable 也存住了", JSON.stringify(got.value.tools.disable) === '["browser_batch"]');
  check("落盘的是规范化之后的完整结构", JSON.parse(fs.readFileSync(file, "utf8")).version === 1);

  fs.writeFileSync(file, '{"tools": {"prof');
  const broken = cfg.loadSync(file);
  check("半截 JSON → source=error 且 value 为 null", broken.source === "error" && broken.value === null);
  check("坏 JSON 绝不悄悄变成默认值", broken.value !== null ? false : true);

  fs.writeFileSync(file, "[1,2,3]");
  check("顶层是数组 → 同样 error", cfg.loadSync(file).source === "error");

  let threw = false;
  try {
    cfg.saveSync([1, 2], file);
  } catch {
    threw = true;
  }
  check("拒绝写入无效配置", threw);
  check("拒绝之后不留临时文件", fs.readdirSync(dir).filter((f) => f.includes(".tmp-")).length === 0);

  fs.rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 目录级 watch

console.log("\n\x1b[1m热更新（watch）\x1b[0m");
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aic-cfg-"));
  const file = path.join(dir, "config.json");
  const seen = [];
  const w = cfg.watch((loaded) => seen.push(loaded), { file, debounceMs: 30 });
  check("watch 起得来", w.ok);

  // 文件一开始不存在——「第一次创建配置」正是最该被监听到的时刻，
  // 而 watch 文件在这里会直接 ENOENT，所以盯的是目录
  cfg.saveSync({ tools: { profile: "observe" } }, file);
  // 固定等待改成轮询等条件：macOS 上 fs.watch 的 FSEvents 流是异步建的，
  // 事件什么时候到（甚至到不到）是环境说了算，写死 250ms 就是在赌 CI 机器的负载
  await waitUntil(() => seen.at(-1)?.value?.tools.profile === "observe");
  check("文件从无到有能被监听到", seen.length >= 1 && seen.at(-1)?.value?.tools.profile === "observe");

  // saveSync 是临时文件 + rename：被 watch 的 inode 压根没被改过。
  // 这一条就是「必须 watch 目录」的理由，盯文件的写法在这里会一声不响地失灵
  cfg.saveSync({ tools: { profile: "observe", disable: ["browser_find"] } }, file);
  await waitUntil(() => seen.at(-1)?.value?.tools.disable?.includes("browser_find"));
  check("原子写（rename 换 inode）也能被监听到", seen.at(-1)?.value?.tools.disable?.includes("browser_find"));

  const n = seen.length;
  fs.writeFileSync(file, "{ 坏掉的");
  await waitUntil(() => seen.length > n);
  check("坏配置也会回调（调用方据此失败关闭）", seen.length > n);
  check("坏配置的 value 是 null，不是默认值", seen.at(-1)?.value === null);

  w.stop();
  const after = seen.length;
  cfg.saveSync({ tools: { profile: "full" } }, file);
  // 负向断言：等的是「什么都别发生」，只能固定等
  await sleep(250);
  check("stop() 之后不再回调", seen.length === after);

  fs.rmSync(dir, { recursive: true, force: true });
}

// -------------------------------------------------- 引导轮询（macOS 的 fs.watch 竞争）
//
// libuv 在另一个线程里异步建 FSEvents 流（sinceWhen = SinceNow）：fs.watch() 已经返回、
// 流还没建好的这段时间里发生的写入，事件**永久丢失**，不是延迟。实测（Node 24.11.1）
// 空闲 60 次 0 丢，8 个 CPU 忙循环压着时 60 次丢 1 次（等满 2000ms 仍无回调）。
// CI 的 macOS Node 24 job 就红在上面「文件从无到有能被监听到」那条上。
// 所以 watch() 起步时带一段有界引导轮询。下面用 _watchImpl 注入假 watcher，
// 把「原生事件一条都不来」这个最坏情况**确定性**地造出来——真机上它是概率事件，
// 撞不撞得上要看当天负载，那种断言等于没有。
console.log("\n\x1b[1m引导轮询（fs.watch 建流窗口）\x1b[0m");
{
  // 永不回调的假 watcher = 「原生事件一条都不来」
  const deadWatch = () => ({ close() {}, unref() {} });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aic-boot-"));
  const file = path.join(dir, "config.json");
  const seen = [];
  const w = cfg.watch((loaded) => seen.push(loaded), { file, debounceMs: 30, _watchImpl: deadWatch });
  check("注入假 watcher 时 watch 仍报 ok", w.ok);

  cfg.saveSync({ tools: { profile: "observe" } }, file);
  await waitUntil(() => seen.at(-1)?.value?.tools.profile === "observe");
  check("原生事件一条都不来时，文件从无到有仍被引导轮询捞到", seen.at(-1)?.value?.tools.profile === "observe");

  cfg.saveSync({ tools: { profile: "observe", disable: ["browser_batch"] } }, file);
  await waitUntil(() => seen.at(-1)?.value?.tools.disable?.includes("browser_batch"));
  check(
    "原生事件一条都不来时，原子写换 inode 也被引导轮询捞到",
    seen.at(-1)?.value?.tools.disable?.includes("browser_batch")
  );

  w.stop();
  const after = seen.length;
  cfg.saveSync({ tools: { profile: "full" } }, file);
  await sleep(600);
  check("stop() 之后引导轮询也停", seen.length === after);

  fs.rmSync(dir, { recursive: true, force: true });
}

{
  // 可手动触发的假 watcher：验证「收到第一个原生事件就把轮询停掉」——
  // 引导轮询必须是**有界**的，永久轮询等于把 stat 成本永远背在身上
  let fire = null;
  const manualWatch = (_dir, _opts, cb) => {
    fire = cb;
    return {
      close() {
        fire = null;
      },
      unref() {},
    };
  };

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aic-boot2-"));
  const file = path.join(dir, "config.json");
  const seen = [];
  const w = cfg.watch((loaded) => seen.push(loaded), { file, debounceMs: 30, _watchImpl: manualWatch });

  cfg.saveSync({ tools: { profile: "observe" } }, file);
  fire("rename", "config.json");
  await waitUntil(() => seen.length >= 1);
  check("手动触发的原生事件能回调", seen.length >= 1 && seen.at(-1)?.value?.tools.profile === "observe");

  // 原生事件已经证明流活了 → 轮询该停了。再改文件但不触发原生事件，应当收不到回调
  const after = seen.length;
  cfg.saveSync({ tools: { profile: "full" } }, file);
  await sleep(600);
  check("收到第一个原生事件后轮询即停（600ms 内不再有回调）", seen.length === after);

  w.stop();
  fs.rmSync(dir, { recursive: true, force: true });
}

{
  // 真机复现：watch() 之后**立刻**写，这正是建流窗口。修之前在负载下会丢，修之后必须 0 丢。
  // 这一条不依赖注入，跑的是本机真正的 fs.watch + 引导轮询两条路合起来的效果。
  let lost = 0;
  const N = 40;
  for (let i = 0; i < N; i++) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aic-race-"));
    const file = path.join(dir, "config.json");
    let got = false;
    const w = cfg.watch(() => {
      got = true;
    }, { file, debounceMs: 30 });
    cfg.saveSync({ tools: { profile: "observe" } }, file);
    await waitUntil(() => got, 1000);
    if (!got) lost++;
    w.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  check(`watch() 后立刻写 ${N} 次，一次都不丢`, lost === 0, `丢了 ${lost} 次`);
}

// ------------------------------------------------------------------ 跑 server

/** 起一个 server，配置目录指到临时目录，说 JSON-RPC */
function startServer(dir, extraEnv = {}) {
  const p = spawn(process.execPath, [SERVER], {
    stdio: ["pipe", "pipe", "ignore"],
    // 配置目录跟着 socket 走（同令牌的口径），所以重定向 socket 就重定向了一切，
    // 测试不会去碰用户真实的 ~/.stagefinch
    env: { ...process.env, STAGEFINCH_SOCK: path.join(dir, "bridge.sock"), STAGEFINCH_TRACE: "0", ...extraEnv },
  });
  let buf = "";
  let nextId = 1;
  const pending = new Map();
  const notifications = [];
  const waiters = [];
  p.stdout.on("data", (d) => {
    buf += d;
    const lines = buf.split("\n");
    buf = lines.pop();
    for (const line of lines) {
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        continue;
      }
      if (m.id !== undefined && pending.has(m.id)) {
        pending.get(m.id)(m);
        pending.delete(m.id);
      } else if (m.method) {
        notifications.push(m.method);
        for (const w of waiters.splice(0)) w(m.method);
      }
    }
  });
  return {
    raw(method, params) {
      const id = nextId++;
      return new Promise((res) => {
        pending.set(id, res);
        p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    },
    async rpc(method, params) {
      return (await this.raw(method, params)).result;
    },
    waitNotification(method, ms) {
      if (notifications.includes(method)) {
        notifications.length = 0;
        return Promise.resolve(true);
      }
      return new Promise((res) => {
        const t = setTimeout(() => res(false), ms);
        waiters.push((got) => {
          if (got === method) {
            clearTimeout(t);
            notifications.length = 0;
            res(true);
          }
        });
      });
    },
    kill: () => p.kill(),
  };
}

/** 用给定配置起一个 server，拿到它的 tools/list，然后收摊 */
async function withConfig(config, fn, extraEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aic-cfg-"));
  if (Object.keys(config).length) cfg.saveSync(config, path.join(dir, "config.json"));
  const srv = startServer(dir, extraEnv);
  try {
    await srv.rpc("initialize", { protocolVersion: "2024-11-05" });
    return await fn(srv);
  } finally {
    srv.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const listTools = (config, extraEnv = {}) => withConfig(config, async (s) => (await s.rpc("tools/list")).tools, extraEnv);
const callTool = (config, name, args, extraEnv = {}) =>
  withConfig(config, (s) => s.raw("tools/call", { name, arguments: args }), extraEnv);

// ---------------------------------------------------------------- 档位表完整

console.log("\n\x1b[1m档位表\x1b[0m");
const allTools = await listTools({});
{
  const missing = allTools.map((t) => t.name).filter((n) => !TOOL_TIER[n]);
  check(
    "每个工具都在档位表里登记了（漏登记会让它从 observe 用户眼前消失）",
    missing.length === 0,
    `漏了：${missing.join("、")}`
  );
  const ghosts = Object.keys(TOOL_TIER).filter((n) => !allTools.some((t) => t.name === n) && n !== "browser_reload_extension");
  check("档位表里没有已经不存在的工具", ghosts.length === 0, `多余：${ghosts.join("、")}`);
  check("档位只有两档（三档已砍，见 tool-tiers.mjs 头注释）", new Set(Object.values(TOOL_TIER)).size <= 2);
  check("每个档位名都认识", Object.values(TOOL_TIER).every((t) => t in TIER_RANK));

  // 档位说明不许再出绝对承诺：上一版 readonly 写着「绝不会替用户发消息、下单、点提交」，
  // 而 navigate 的 GET 就能退订/注销——一道会漏的边界比没有边界更糟。
  // 这里断言所有用户可见的档位文案（popup）里不出现兑现不了的绝对措辞。
  {
    const popup = fs.readFileSync(path.join(ROOT, "extension", "popup.html"), "utf8");
    const hints = [...popup.matchAll(/class="thint"([^>]*)>([^<]*)</g)].map((m) => ({
      attrs: m[1] || "",
      text: m[2] || "",
      en: /data-en="([^"]*)"/.exec(m[1] || "")?.[1] || "",
    }));
    check("popup 档位文案匹配到了 observe/full 两项", hints.length >= 2, JSON.stringify(hints));
    check(
      "popup 档位文案里没有「绝不/绝对/永远不」式承诺（ZH & EN）",
      hints.every((h) => !/绝不|绝对不|永远不/.test(h.text) && !/never ever|100% safe/i.test(h.en)),
      JSON.stringify(hints)
    );
    check(
      "观察档文案如实写了导航会发 GET（ZH & EN）",
      hints.some((h) => /GET/.test(h.text)) && hints.some((h) => /GET/.test(h.en)),
      JSON.stringify(hints)
    );
  }
}

// ---------------------------------------------------------------- server 集成

console.log("\n\x1b[1mserver 按配置裁剪工具表\x1b[0m");
{
  const full = allTools.length;
  const ob = await listTools({ tools: { profile: "observe" } });

  check("observe ⊂ full", ob.length < full, `${ob.length}/${full}`);
  const names = (l) => new Set(l.map((t) => t.name));

  check("observe 里没有 click/type（不点、不填）", !names(ob).has("browser_click") && !names(ob).has("browser_type"));
  check("observe 里有 read_page/screenshot/navigate", ["browser_read_page", "browser_screenshot", "browser_navigate"].every((n) => names(ob).has(n)));
  check("observe 里没有 eval/cdp/cookies_export（凭据面）", ["browser_eval", "browser_cdp", "browser_cookies_export"].every((n) => !names(ob).has(n)));
  check("observe 里没有 tab_use/close_tab（碰用户的标签页）", !names(ob).has("browser_tab_use") && !names(ob).has("browser_close_tab"));
  check("full 里有 eval/cdp", names(allTools).has("browser_eval") && names(allTools).has("browser_cdp"));

  // 旧档位值走同一个 server 也能用（配置层迁移）
  const legacyRo = await listTools({ tools: { profile: "readonly" } });
  const legacyStd = await listTools({ tools: { profile: "standard" } });
  check("老配置 readonly 等价于 observe", legacyRo.length === ob.length, `${legacyRo.length} vs ${ob.length}`);
  check("老配置 standard 迁移到 full（放宽方向）", legacyStd.length === full, `${legacyStd.length} vs ${full}`);

  // 用户举的那个例子：关掉 batch，batch 就真的不在工具表里
  const noBatch = await listTools({ tools: { disable: ["browser_batch"] } });
  check("单独 disable 一个工具，它就真的不出现在 tools/list", !names(noBatch).has("browser_batch"));
  check("disable 只影响点名的那个", noBatch.length === full - 1);

  // disable 压过 enable：两个都写时，更保守的那个赢
  const conflict = await listTools({ tools: { profile: "observe", enable: ["browser_eval"], disable: ["browser_eval"] } });
  check("同时 enable 和 disable 时，disable 赢", !names(conflict).has("browser_eval"));

  const lifted = await listTools({ tools: { profile: "observe", enable: ["browser_click"] } });
  check("enable 能把档位之外的工具单独放进来", names(lifted).has("browser_click"));

  const bytes = (l) => Buffer.byteLength(JSON.stringify(l));
  console.log(`  \x1b[90m·\x1b[0m tools/list 载荷：full ${bytes(allTools)}B → observe ${bytes(ob)}B`);
}

// ------------------------------------------------------------ tools/list 字节预算
//
// 整份 tools/list 躺在**每个** agent 会话的系统提示里，每次请求都重发一遍。所以它是
// 常驻开销，不是一次性开销——多一句话就乘以「所有人 × 所有请求」。
//
// 为什么要钉一个数：这项开销没有任何人会主动发现。加一个工具、给一个参数补一句说明，
// 单看每次都很划算，累计起来才是钱。2026-09-04 的一次无模型确定性基准量到
// **37,471 B / 36 个工具**，同一把尺子下 playwright/mcp 是 18,502 B / 24 个工具——
// 每个会话开场就多背 19 KB。那一轮把文案按统一口径收了一遍（只留
// 「干什么 / 什么时候用 / 会导致静默做错事的那一条坑」，删掉重复的教学段落和
// inputSchema 里与 description 重复的话），收到 30 KB 以内。
//
// 预算定在 30 KiB 而不是更低：再往下就只能开始删「会导致报成功但结果是错的」那类句子，
// 那是这份文案存在的理由本身。**工具没删**（websocket / as_curl / tab_release /
// press_key / refresh_refs / tab_group 都是承诺过的能力），省的全是话。
//
// 同日新增了第 37 个工具 browser_emulate（视口/暗色/限速/定位/权限仿真，一个工具收下
// cdp 直通里 8/11 的 Emulation 需求），连同 set 的 values、scroll 的 ref/selector、eval 的
// timeoutMs 三处新参数，文案压到最紧仍要 ~1.4 KB，预算随之放到 32 KiB。
//
// 加新工具或给参数补说明时这一条会红。红了不是叫你删掉新工具，是叫你在同一份预算里
// 腾出位置——按口径逐条问：删掉这句话，模型会不会做出「看起来成功
// 但其实错了」的操作？不会就挪进 skills/stagefinch/。
console.log("\n\x1b[1mtools/list 字节预算\x1b[0m");
{
  const B = (o) => Buffer.byteLength(JSON.stringify(o));
  // 0.54.0 起预算拆成两笔，**文案那一笔一个字节没放松**。
  //
  // 为什么要拆：这一版给 37 个工具都补了 annotations（readOnlyHint / destructiveHint /
  // idempotentHint / openWorldHint），实测多出 3,844 B（约 104 B/工具）。它不是文案，
  // 是协议规定的结构化元数据——客户端拿它区分「browser_status 可以自动批准」和
  // 「browser_close_all 要问人」，协议里没有第二个地方能表达这件事。
  // 把它和文案混在一个数里，只会出现两种坏结果：要么为了塞下它去删「删了模型就会
  // 做出看起来成功其实错了的操作」的句子（那是文案存在的理由本身），要么把总预算
  // 一提了之、连带把文案的纪律也放掉。所以：
  //   · PROSE_BUDGET：name + description + inputSchema，仍是 32 KiB，判据一字不变；
  //   · ANNO_BUDGET：annotations 单独 4 KiB，它是有上限的（每个工具四个布尔量），
  //     超了只可能是有人往 annotations 里塞了 title 之类的字符串。
  const PROSE_BUDGET = 23 * 1024;
  const ANNO_BUDGET = 4 * 1024;
  const TOTAL_BUDGET = 27_000;
  const prose = B(allTools.map(({ annotations: _drop, ...rest }) => rest));
  const anno = B(allTools) - prose;
  check(
    `full 档 tools/list 文案 ≤ ${PROSE_BUDGET}B（常驻开销，每个 agent 每次请求都带着）`,
    prose <= PROSE_BUDGET,
    `当前 ${prose}B，超了 ${prose - PROSE_BUDGET}B`
  );
  check(
    `annotations 单独 ≤ ${ANNO_BUDGET}B（四个布尔量而已，超了说明塞了别的东西）`,
    anno <= ANNO_BUDGET,
    `当前 ${anno}B`
  );
  const total = B(allTools);
  check(
    `full 档 tools/list 总字节 ≤ ${TOTAL_BUDGET}B`,
    total <= TOTAL_BUDGET,
    `当前 ${total}B，超了 ${total - TOTAL_BUDGET}B`
  );
  check(
    "所有工具 description 长度 ≥ 30 字符（防过度截断）",
    allTools.every((t) => String(t.description || "").length >= 30),
    allTools.filter((t) => String(t.description || "").length < 30).map((t) => t.name).join(",")
  );

  // 排行榜不是断言，是给下一个人看的：超预算时第一眼就知道该去哪一条文案上腾地方。
  const rank = allTools
    .map((t) => ({
      name: t.name,
      total: B(t),
      desc: Buffer.byteLength(t.description || ""),
      schema: B(t.inputSchema || {}),
    }))
    .sort((a, b) => b.total - a.total);
  const width = Math.max(...rank.map((r) => r.name.length));
  console.log(`  \x1b[90m·\x1b[0m 合计 ${total}B / ${allTools.length} 个工具（文案 ${prose}B / 预算 ${PROSE_BUDGET}B，annotations ${anno}B），最肥的 10 个：`);
  for (const r of rank.slice(0, 10)) {
    console.log(
      `    \x1b[90m${String(r.total).padStart(5)}B  ${r.name.padEnd(width)}  ` +
        `说明 ${String(r.desc).padStart(4)}B  参数 ${String(r.schema).padStart(4)}B\x1b[0m`
    );
  }
}

// ---------------------------------------------------------------- schema ↔ sw.js 签名

// 工具层支持、schema 里却没写的参数 = 能力被藏起来了：模型看不见就永远不会传，
// 而它一个字都不会报错。这里按 sw.js 的解构签名逐个对，抓的是「藏起来」这一类。
console.log("\n\x1b[1mschema 要暴露 sw.js 真收的参数\x1b[0m");
{
  const sw = [
    path.join(ROOT, "extension", "sw.js"),
    ...fs.readdirSync(path.join(ROOT, "extension", "sw")).filter((f) => f.endsWith(".js")).sort().map((f) => path.join(ROOT, "extension", "sw", f)),
  ].map((f) => fs.readFileSync(f, "utf8")).join("\n");
  const byName = new Map(allTools.map((t) => [t.name, t]));
  /** 从 sw.js 里抠出 `async 工具名({ a, b = 1, ... })` 的参数名 */
  const swParams = (tool) => {
    const re = new RegExp(`async ${tool}\\(\\s*\\{([^}]*)\\}`, "m");
    const m = re.exec(sw);
    if (!m) return null;
    return m[1]
      .split(",")
      .map((s) => s.trim().split(/[:=]/)[0].trim())
      .filter(Boolean)
      .map((s) => (s === "tabId" ? "tabId" : s));
  };
  // 三条实测缺口（I2）：sw.js 早就收，schema 里没有；外加 browser_set selector 对称性
  for (const [name, tool, param] of [
    ["browser_find", "find", "container"],
    ["browser_eval", "eval_js", "awaitPromise"],
    ["browser_network_wait", "network_wait", "pollMs"],
    ["browser_set", "set_value", "selector"],
  ]) {
    const ps = swParams(tool);
    check(`sw.js 的 ${tool} 确实收 ${param}（判据没跑偏）`, !!ps && ps.includes(param), JSON.stringify(ps));
    const props = byName.get(name)?.inputSchema?.properties || {};
    check(`${name} 的 schema 暴露了 ${param}`, param in props, Object.keys(props).join("、"));
  }
  const setSchema = byName.get("browser_set")?.inputSchema || {};
  check("browser_set 不再强绑 required:['ref']（可单独用 selector）", !Array.isArray(setSchema.required) || !setSchema.required.includes("ref"), JSON.stringify(setSchema.required));
  check("browser_set 的 value 不锁死单 type（跨端兼容 string/bool/number）", setSchema.properties?.value?.type === undefined, JSON.stringify(setSchema.properties?.value));
  // 默认值也要说对：说错了比不说更糟（模型会按错的默认值决定传不传）
  const desc = (n, p) => String(byName.get(n)?.inputSchema?.properties?.[p]?.description || "");
  check("awaitPromise 的默认值和 sw.js 一致（true）", /default true/i.test(desc("browser_eval", "awaitPromise")), desc("browser_eval", "awaitPromise"));
  check("pollMs 的默认值和 sw.js 一致（150）", /150/.test(desc("browser_network_wait", "pollMs")), desc("browser_network_wait", "pollMs"));
  check(
    "find 的 container 说明和 read_page/refresh_refs 是同一句（CONTAINER_DESC）",
    desc("browser_find", "container") === desc("browser_read_page", "container"),
    desc("browser_find", "container")
  );
}

// 参数说明写错的那几处：模型只读得到这几行字，写错等于给它一份假地图
console.log("\n\x1b[1m工具说明要和实现对得上\x1b[0m");
{
  const byName = new Map(allTools.map((t) => [t.name, t]));
  const sw = [
    path.join(ROOT, "extension", "sw.js"),
    ...fs.readdirSync(path.join(ROOT, "extension", "sw")).filter((f) => f.endsWith(".js")).sort().map((f) => path.join(ROOT, "extension", "sw", f)),
  ].map((f) => fs.readFileSync(f, "utf8")).join("\n");
  const click = byName.get("browser_click")?.description || "";
  // sw.js 里 verified 的取值是 hit / navigated / moved / unknown，
  // 「导航了」是 navigated，unknown 是「验不出来」——说反了模型会以为点击生效了
  check("sw.js 的 verified 确实有 navigated 这个取值（判据没跑偏）", sw.includes('verified: "navigated"'));
  check("click 说明不再把 unknown 说成「页面导航了」", !/unknown'?\s*=\s*the page navigated/i.test(click), click.slice(0, 200));
  check("click 说明点出了 navigated 这个取值", /navigated/.test(click), click.slice(0, 200));
  check("click 说明说清了 unknown 是「验不出来」而不是「点空了」", /could not be verified|not proof it missed/i.test(click), click.slice(0, 200));

  const typeRef = String(byName.get("browser_type")?.inputSchema?.properties?.ref?.description || "");
  check("type 的 ref 说明收 find 给的 ref_b（parseNodeRef 一直都收）", /ref_b/.test(typeRef), typeRef);

  const traceStep = String(byName.get("browser_trace")?.inputSchema?.properties?.step?.description || "");
  check("trace 的 step 说明交代了和 session 同给时的行为", /session/.test(traceStep), traceStep);

  // 步骤对象的键名是 batch 最贵的一个坑：写成别的键名，无必填参数的步骤会「成功」地什么都不做。
  // sw/server 侧已经在 plan 阶段拦下未知键（KNOWN_STEP_KEYS），描述得把这条规矩说出来，
  // 否则模型只能靠踩一次才知道。
  const steps = String(byName.get("browser_batch")?.inputSchema?.properties?.steps?.description || "");
  check("batch 的 steps 说明点明了步骤形状 {tool, args}", /\btool\b/.test(steps) && /\bargs\b/.test(steps), steps);
  check("batch 的 steps 说明交代了 params/arguments 也收（和 KNOWN_STEP_KEYS 一致）", /params/.test(steps) && /arguments/.test(steps), steps);
  check("batch 的 steps 说明交代了别的键名会被整批拒掉", /reject|refus/i.test(steps), steps);

  // activeDialog 的完整用法（container 怎么用、OOPIF 怎么办）是 read_page 的说明书内容。
  // 三个工具各贴一整段的时候，同一段话在每次会话里进三遍上下文。
  const rp = byName.get("browser_read_page")?.description || "";
  const rr = byName.get("browser_refresh_refs")?.description || "";
  const clk = byName.get("browser_click")?.description || "";
  check("read_page 保着 activeDialog 的完整说明（container + OOPIF）", /activeDialog/.test(rp) && /container/.test(rp) && /OOPIF/.test(rp), rp.slice(-160));
  check("refresh_refs / click 仍然告诉模型 activeDialog 要先处理", /activeDialog/.test(rr) && /activeDialog/.test(clk));
  check("那一整段不再重复贴进 refresh_refs / click", !/OOPIF overlays get refs/.test(rr) && !/OOPIF overlays get refs/.test(clk), (rr.match(/OOPIF[^.]*/) || [""])[0]);
  check("refresh_refs / click 给出了去哪看细节", /see browser_read_page/.test(rr) && /see browser_read_page/.test(clk));

  // 「别用 eval 绕过工具」原来在 find / hover / set 三处各写一遍。留在 set 上：
  // 写 el.value 是三种误用里最像「等价替代」的那个。另两处交给 SKILL.md 的跨工具章节。
  const evalWarnings = ["browser_find", "browser_hover", "browser_set"].filter((n) => /\beval\b/.test(byName.get(n)?.description || ""));
  check("「别用 eval 绕过工具」只留一处，且留在 set 上", evalWarnings.length === 1 && evalWarnings[0] === "browser_set", evalWarnings.join("、"));
}

console.log("\n\x1b[1m关掉的工具被调用时\x1b[0m");
{
  const zhEnv = { STAGEFINCH_LANG: "zh" };
  const err = await callTool({ tools: { profile: "observe" } }, "browser_click", { ref: "ref_1" }, zhEnv);
  // 0.54.0 起走 Tool Execution Error（isError:true 的**内容**）而不是协议错误。
  // 理由是 SEP-1303 / 2026-07-28 server/tools「Error Handling」：协议错误多数客户端
  // 渲染成「MCP 报错」不喂回模型，而这段文案的全部意图就是让模型读到「现在能用哪些」
  // 并改道。用协议错误发它，等于写了一段模型看不见的话。
  check("报的是错误而不是假装成功", err.result?.isError === true, JSON.stringify(err).slice(0, 200));
  check("走的是 isError 的内容，不是协议错误（模型才读得到）", !err.error && !!err.result?.content?.[0]?.text);
  const msg = err.result.content[0].text;
  check("说的是「关掉了」，不是「未知工具」", /关掉了/.test(msg) && !/未知工具/.test(msg));
  check("告诉它重试没用", /重试不会回来/.test(msg));
  // 全景一次给够：能用的名单本身就是「别的都别试」。只说这一个不能用，
  // 模型会挨个去试别的，试一个撞一次，最后还是跑不通
  check("一次给出当前可用的全集", msg.includes("当前可用的工具") && ["browser_read_page","browser_find","browser_navigate"].every((n)=>msg.includes(n)));
  check("被关掉的不在可用名单里", !msg.split("当前可用的工具")[1].includes("browser_type"));
  check("不掺内部机制解释（档位/disable 是我们的概念，模型不需要懂）", !/档|disable|config\.json/.test(msg));

  const unknown = await callTool({}, "browser_no_such_thing", {}, zhEnv);
  check("真不存在的工具仍然报「未知工具」（两者要分得开）", /未知工具/.test(unknown.error.message));

  // 同一份配置每次报错文本要相同，否则模型会以为工具表在抖
  const again = await callTool({ tools: { profile: "observe" } }, "browser_click", { ref: "ref_1" }, zhEnv);
  check("同样的配置给同样的文本（工具顺序稳定）", again.result?.content?.[0]?.text === msg);

  // 批量里也得拦住，而且要在开跑之前
  const batch = await callTool({ tools: { disable: ["browser_click"] } }, "browser_batch", {
    steps: [{ tool: "browser_navigate", args: { url: "https://example.com" } }, { tool: "browser_click", args: { ref: "ref_1" } }],
  }, zhEnv);
  const text = JSON.stringify(batch);
  check("batch 里用到被关掉的工具会被拦下", /设置里关掉了/.test(text));
  check("而且是整批不执行（前面几步也没跑）", /这一批什么都没做/.test(text));

  // 英文（STAGEFINCH_LANG=en）：disabledHint 与未知工具均输出自然英文（无中文）
  const enEnv = { STAGEFINCH_LANG: "en" };
  const errEn = await callTool({ tools: { profile: "observe" } }, "browser_click", { ref: "ref_1" }, enEnv);
  const msgEn = errEn.result?.content?.[0]?.text || "";
  check(
    "STAGEFINCH_LANG=en: disabledHint 输出自然英文且列出可用全集",
    errEn.result?.isError === true &&
      /disabled in the user's Stagefinch settings/i.test(msgEn) &&
      msgEn.includes("Currently enabled tools:") &&
      msgEn.includes("browser_read_page") &&
      !msgEn.split("Currently enabled tools:")[1].includes("browser_type") &&
      !/[\u4e00-\u9fff]/.test(msgEn),
    msgEn
  );
  const unknownEn = await callTool({}, "browser_no_such_thing", {}, enEnv);
  check(
    "STAGEFINCH_LANG=en: 未知工具报 Unknown tool（无中文）",
    /Unknown tool:\s*browser_no_such_thing/.test(unknownEn.error?.message || "") && !/[\u4e00-\u9fff]/.test(unknownEn.error?.message || ""),
    JSON.stringify(unknownEn.error)
  );
}

console.log("\n\x1b[1mrevealSecrets 档位闸\x1b[0m");
{
  // request_detail / as_curl 登记在观察档，但 revealSecrets:true 会吐出网络层原始
  // Cookie / Authorization——不拦这条，「观察」和从前的 readonly 一样是假的（审计 2.5）
  const denied = await callTool({ tools: { profile: "observe" } }, "browser_as_curl", { requestId: "r1", revealSecrets: true });
  const dt = JSON.stringify(denied);
  check("观察档下 as_curl + revealSecrets 被拒", /revealSecrets/.test(dt) && /完全/.test(dt), dt.slice(0, 220));
  check("拒绝时指了两条出路（去掉参数 / 切完全档）", /去掉 revealSecrets/.test(dt) && /扩展设置/.test(dt), dt.slice(0, 220));

  const denied2 = await callTool({ tools: { profile: "observe" } }, "browser_request_detail", { requestId: "r1", revealSecrets: true });
  check("request_detail 同样被拒", /revealSecrets/.test(JSON.stringify(denied2)));

  // batch 里藏着也要拦，且整批不跑（与 disable 的拦法同一条规矩）
  const b = await callTool({ tools: { profile: "observe" } }, "browser_batch", {
    steps: [
      { tool: "browser_navigate", args: { url: "https://example.com" } },
      { tool: "browser_as_curl", args: { requestId: "r1", revealSecrets: true } },
    ],
  });
  const bt = JSON.stringify(b);
  check("batch 里藏 revealSecrets 也被拦", /revealSecrets/.test(bt), bt.slice(0, 220));
  check("而且整批没跑", /这一批什么都没做/.test(bt));

  // --- 非布尔真值不许从闸底下走过去（A3/B34）
  //
  // 闸判的是 `!== true`，扩展侧 redactHeaders / as_curl 判的却是真值。于是
  // `revealSecrets:"yes"` 在观察档下过闸、到了扩展那头照样回显原始 Cookie /
  // Authorization——整道档位闸等于绕开了。两边现在都收严到严格 true，闸这侧
  // 遇到「像真的」一律当场拒绝（当 false 静默放过去也行，但那样模型永远不知道
  // 自己写错了类型，会拿着同一个字符串反复重试）。
  for (const v of ["yes", "true", 1, {}]) {
    for (const profile of ["observe", "full"]) {
      const r = await callTool({ tools: { profile } }, "browser_as_curl", { requestId: "r1", revealSecrets: v });
      const rt = JSON.stringify(r);
      check(
        `${profile} 档下 revealSecrets:${JSON.stringify(v)} 被当场拒绝（不是静默放行）`,
        r.result?.isError === true && /只认布尔 true/.test(rt) && /什么都没做/.test(rt),
        rt.slice(0, 240)
      );
    }
  }
  // 反向：布尔那两个值一个字都不许动
  const okFalse = await callTool({ tools: { profile: "observe" } }, "browser_as_curl", { requestId: "r1", revealSecrets: false });
  check("revealSecrets:false 照旧不被闸拦（打码版在观察档要能用）", !/完全/.test(JSON.stringify(okFalse)), JSON.stringify(okFalse).slice(0, 200));
  const okAbsent = await callTool({ tools: { profile: "observe" } }, "browser_as_curl", { requestId: "r1" });
  check("不带 revealSecrets 照旧不被闸拦", !/完全/.test(JSON.stringify(okAbsent)), JSON.stringify(okAbsent).slice(0, 200));
}

console.log("\n\x1b[1m自由 JS 参数：观察档不得留执行口（结构性）\x1b[0m");
{
  // 这一条挡的是**下一个** browser_wait_for，不是这一个。
  //
  // 缘起（2026-09-06 实测）：wait_for 的工具名在 observe（「等一个条件成立」当然是观察），
  // 但它的 js 参数在扩展侧是**内联**进 Runtime.evaluate 跑的，比 browser_eval 限制还少
  // （不受页面 CSP 管）。观察档下实测能填表、能点提交、能读出密码/卡号/CVV 和
  // document.cookie 明文——「不点、不填、不碰凭据」三句全不成立。
  //
  // 档位闸只按工具名判，所以只要有人给某个 observe 工具加一个 js/expression/script/code
  // 这样的参数，同一个洞就会原样再开一次。这里按 inputSchema 逐个扫，登记在
  // PARAM_REQUIRES_FULL 里才算数（登记 = server 的 revealDenied 会在观察档拦它）。
  const observeTools = allTools.filter((t) => TOOL_TIER[t.name] === "observe");
  check("观察档里确实有工具（判据没跑空）", observeTools.length > 10, String(observeTools.length));
  const holes = [];
  for (const t of observeTools) {
    const props = Object.keys(t.inputSchema?.properties || {});
    const registered = PARAM_REQUIRES_FULL[t.name] || [];
    // 逐个**参数**核对，不是「这个工具登记过就算」——同一个工具再加第二个执行口也要拦
    const free = props.filter((k) => FREE_JS_PARAM_NAMES.includes(k) && !registered.includes(k));
    if (free.length) holes.push(`${t.name}.${free.join("/")}`);
  }
  check(
    "观察档工具的自由 JS 字段都登记在 PARAM_REQUIRES_FULL 里（漏登记 = 观察档整个失效）",
    holes.length === 0,
    `没登记的执行口：${holes.join("、")}`
  );
  // 反向：登记表里不许有已经不存在或压根没有那个参数的工具/参数，否则这张表会慢慢变成摆设
  const stale = [];
  for (const [n, params] of Object.entries(PARAM_REQUIRES_FULL)) {
    const t = allTools.find((x) => x.name === n);
    if (!t) {
      stale.push(n);
      continue;
    }
    const props = Object.keys(t.inputSchema?.properties || {});
    for (const pn of params) if (!props.includes(pn)) stale.push(`${n}.${pn}`);
  }
  check("PARAM_REQUIRES_FULL 里没有过期条目", stale.length === 0, `过期：${stale.join("、")}`);
  check("wait_for 的 js 确实被登记了（判据没跑偏）", (PARAM_REQUIRES_FULL.browser_wait_for || []).includes("js"));
  // 两张参数级提档表守的是不同的面，别互相顶替
  check(
    "REVEAL_REQUIRES_FULL 与 PARAM_REQUIRES_FULL 是两张表",
    [...REVEAL_REQUIRES_FULL].every((n) => !PARAM_REQUIRES_FULL[n])
  );
}

console.log("\n\x1b[1mjs 参数的档位闸（revealDenied 的参数提档分支）\x1b[0m");
{
  const GATE = /任意 JS 执行口/;
  const d = await callTool({ tools: { profile: "observe" } }, "browser_wait_for", { js: "document.cookie" });
  const dt = JSON.stringify(d);
  check("观察档下 wait_for 带 js 被拒", d.result?.isError === true && GATE.test(dt), dt.slice(0, 260));
  check("拒绝时指路 selector / urlContains / textContains", /selector/.test(dt) && /urlContains/.test(dt) && /textContains/.test(dt), dt.slice(0, 300));
  check("拒绝时指出「切完全档」这条出路", /完全/.test(dt) && /扩展设置/.test(dt), dt.slice(0, 300));

  // 不带 js 的 wait_for 在观察档必须照常可用（这一档的主业就是等条件成立）
  const ok = await callTool({ tools: { profile: "observe" } }, "browser_wait_for", { selector: "#done" });
  check("观察档下不带 js 的 wait_for 不被这道闸拦", !GATE.test(JSON.stringify(ok)), JSON.stringify(ok).slice(0, 200));
  // 空串 / false 这类假值不进扩展侧的内联分支，闸这侧口径要一致
  const empty = await callTool({ tools: { profile: "observe" } }, "browser_wait_for", { selector: "#done", js: "" });
  check("js 是空串（扩展侧压根不内联）时不误拦", !GATE.test(JSON.stringify(empty)), JSON.stringify(empty).slice(0, 200));

  // 完全档不拦：那一档本来就有 browser_eval
  const full = await callTool({ tools: { profile: "full" } }, "browser_wait_for", { js: "document.cookie" });
  check("完全档下 wait_for 带 js 不被拦", !GATE.test(JSON.stringify(full)), JSON.stringify(full).slice(0, 200));

  // batch 的 plan 阶段：藏在第 N 步也要在开跑前拦下，整批不动
  const b = await callTool({ tools: { profile: "observe" } }, "browser_batch", {
    steps: [
      { tool: "browser_navigate", args: { url: "https://example.com" } },
      { tool: "browser_wait_for", args: { js: "document.getElementById('submitBtn').click()" } },
    ],
  });
  const bt = JSON.stringify(b);
  check("batch 里藏 wait_for+js 也被拦", GATE.test(bt), bt.slice(0, 260));
  check("而且整批没跑（第 1 步的导航也没发出去）", /这一批什么都没做/.test(bt), bt.slice(0, 260));
}

console.log("\n\x1b[1m启动时配置坏掉：按最严档起，不回落 full\x1b[0m");
{
  // 热更新那条路一直守着「保住上一份好的」，**启动**这条路以前是漏的：
  // initConfig 在 value 为 null 时用 defaults() 起，而 DEFAULTS.tools.profile 是 full。
  // 于是一个把档位设成观察的用户，只要配置文件被截断（磁盘满、写到一半、手改打错一个
  // 字母），下一次启动就悄悄回到了完全档，唯一的提示是一行绝大多数客户端不显示的 stderr。
  // 失败方向必须是**最严**：模型第一次调 click/eval 就撞到「已被用户关掉」，是响的。
  const observeCount = (await listTools({ tools: { profile: "observe" } })).length;
  const startWithRaw = async (text) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aic-cfg-"));
    fs.writeFileSync(path.join(dir, "config.json"), text);
    const srv = startServer(dir);
    try {
      await srv.rpc("initialize", { protocolVersion: "2024-11-05" });
      return (await srv.rpc("tools/list")).tools;
    } finally {
      srv.kill();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
  for (const [why, text] of [
    ["半截 JSON（写到一半 / 磁盘满）", '{"version":1,"tools":{"prof'],
    ["顶层是数组", "[]"],
    ["档位名打错一个字母", '{"version":1,"tools":{"profile":"observ"}}'],
  ]) {
    const tools = await startWithRaw(text);
    check(`启动时${why} → 按最严档（观察）起，不是 full`, tools.length === observeCount, `${tools.length} 个（观察档 ${observeCount}，完全档 ${allTools.length}）`);
    check(`启动时${why} → 工具表里没有 eval/cdp/cookies_export`, ["browser_eval", "browser_cdp", "browser_cookies_export"].every((n) => !tools.some((t) => t.name === n)));
  }
  // 反向：配置**好**的时候一个字都不许动（这道闸只在读不了时才生效）
  const good = await listTools({});
  check("配置正常时照旧按用户的设置起（默认 full）", good.length === allTools.length, `${good.length}/${allTools.length}`);
}

console.log("\n\x1b[1m热更新（server 端到端）\x1b[0m");
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aic-cfg-"));
  const file = path.join(dir, "config.json");
  const srv = startServer(dir);

  const caps = await srv.rpc("initialize", { protocolVersion: "2024-11-05" });
  check("capabilities 声明了 listChanged（不声明客户端根本不会听）", caps.capabilities?.tools?.listChanged === true);

  const before = (await srv.rpc("tools/list")).tools.length;
  cfg.saveSync({ tools: { profile: "observe" } }, file);
  const notified = await srv.waitNotification("notifications/tools/list_changed", 4000);
  check("改配置后发了 tools/list_changed", notified);
  const after = (await srv.rpc("tools/list")).tools.length;
  check("重拉工具表拿到的是新的（不用重启进程）", after < before, `${before} → ${after}`);

  // 失败关闭：坏配置不能把刚才关掉的工具放回来
  fs.writeFileSync(file, '{"tools": {"prof');
  await new Promise((r) => setTimeout(r, 400));
  const afterBroken = (await srv.rpc("tools/list")).tools.length;
  check("配置写坏之后，保住上一份好的（不回落成全开）", afterBroken === after, `${after} → ${afterBroken}`);

  // 改了配置但可见工具没变时，不该白发通知让客户端空跑
  cfg.saveSync({ tools: { profile: "observe" }, version: 1 }, file);
  const spurious = await srv.waitNotification("notifications/tools/list_changed", 600);
  check("工具集合没变就不发通知", !spurious);

  srv.kill();
  fs.rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------- host 的配置通道
//
// 弹窗改配置走的是 扩展 → host → 磁盘 这条路（弹窗没有文件系统，MCP server 只在
// agent 跑着时在，host 只要扩展连着就在）。这里起**真的 host 进程**，按 native
// messaging 的长度前缀协议喂帧，验证它读写的就是配置真源、且不过桥。

console.log("\n\x1b[1mhost 的配置读写通道\x1b[0m");
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aic-host-"));
  const file = path.join(dir, "config.json");
  const HOST = path.join(ROOT, "native-host", "host.mjs");

  const frame = (o) => {
    const body = Buffer.from(JSON.stringify(o), "utf8");
    const head = Buffer.allocUnsafe(4);
    head.writeUInt32LE(body.length, 0);
    return Buffer.concat([head, body]);
  };
  const child = spawn(process.execPath, [HOST], {
    stdio: ["pipe", "pipe", "ignore"],
    // 配置目录跟着 socket 走（同 token 的口径）；socket 不存在没关系，配置通道不过桥
    env: { ...process.env, STAGEFINCH_SOCK: path.join(dir, "s.sock") },
  });
  const replies = [];
  let hbuf = Buffer.alloc(0);
  child.stdout.on("data", (d) => {
    hbuf = Buffer.concat([hbuf, d]);
    for (;;) {
      if (hbuf.length < 4) return;
      const len = hbuf.readUInt32LE(0);
      if (hbuf.length < 4 + len) return;
      replies.push(JSON.parse(hbuf.subarray(4, 4 + len).toString("utf8")));
      hbuf = hbuf.subarray(4 + len);
    }
  });
  const waitReply = (id, ms = 4000) =>
    new Promise((resolve) => {
      const t0 = Date.now();
      const poll = () => {
        const hit = replies.find((r) => r.type === "config-result" && r.id === id);
        if (hit) return resolve(hit);
        if (Date.now() - t0 > ms) return resolve(null);
        setTimeout(poll, 30);
      };
      poll();
    });

  child.stdin.write(frame({ type: "config-get", id: "g1" }));
  const g1 = await waitReply("g1");
  check("config-get：文件不存在时给默认值", g1?.ok === true && g1.value.tools.profile === "full" && g1.source === "default");

  // 老 popup 还会发旧档位名：必须存得进去（迁移是 note 不是 problem），落盘成新名
  child.stdin.write(frame({ type: "config-set", id: "s1", patch: { tools: { profile: "readonly" } } }));
  const s1 = await waitReply("s1");
  check("config-set：旧档位名写入成功并按新名回读", s1?.ok === true && s1.value.tools.profile === "observe", JSON.stringify(s1));
  check("落盘的就是配置真源（已迁移成 observe）", JSON.parse(fs.readFileSync(file, "utf8")).tools.profile === "observe");

  // 只动递来的键：文件里已有的 disable 列表不能被档位切换抹掉
  cfg.saveSync({ tools: { profile: "observe", disable: ["browser_batch"] } }, file);
  child.stdin.write(frame({ type: "config-set", id: "s2", patch: { tools: { profile: "standard" } } }));
  const s2 = await waitReply("s2");
  check("改档位不抹掉已有的 disable 列表", s2?.ok === true && JSON.stringify(s2.value.tools.disable) === '["browser_batch"]');

  // 原文件损坏时：弹窗改配置是显式动作，以默认值为底重建，且在回执里承认
  fs.writeFileSync(file, "{ 坏的");
  child.stdin.write(frame({ type: "config-get", id: "g2" }));
  const g2 = await waitReply("g2");
  check("config-get：坏文件如实报 ok:false（弹窗置灰而不是显示假状态）", g2?.ok === false);
  child.stdin.write(frame({ type: "config-set", id: "s3", patch: { tools: { profile: "full" } } }));
  const s3 = await waitReply("s3");
  check("config-set：坏文件以默认值重建并标明 rebuilt", s3?.ok === true && s3.rebuilt === true && s3.value.tools.profile === "full");

  // 无效档位不落盘
  child.stdin.write(frame({ type: "config-set", id: "s4", patch: { tools: { profile: "上帝模式" } } }));
  const s4 = await waitReply("s4");
  check("config-set：无效档位被拒", s4?.ok === false);
  check("拒绝之后文件没被碰", JSON.parse(fs.readFileSync(file, "utf8")).tools.profile === "full");

  child.kill();
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log("\n\x1b[1mP0-3: browser_fetch 档位与 observe 拒绝\x1b[0m");
{
  check("TOOL_TIER.browser_fetch === 'full'", TOOL_TIER.browser_fetch === "full");
  const obsList = await listTools({ tools: { profile: "observe" } });
  check("observe 档 tools/list 不含 browser_fetch", !obsList.some((t) => t.name === "browser_fetch"));
  const errFetch = await callTool({ tools: { profile: "observe" } }, "browser_fetch", { url: "/api" });
  check("observe 档调用 browser_fetch 被拒绝", errFetch.result?.isError === true, JSON.stringify(errFetch).slice(0, 200));
}

console.log("\n\x1b[1mM-12 (B-03): tools 非对象与 disable/enable 非数组严格失败关闭 + 10x Schema 契约\x1b[0m");
{
  for (const badTools of ["bad", 123, null, ["browser_eval"], true]) {
    const r = cfg.normalize({ tools: badTools });
    check(
      `M-12: tools 为非对象 (${JSON.stringify(badTools)}) → value===null 失败关闭`,
      r.value === null && r.problems.some((p) => p.includes("tools 得是对象")),
      JSON.stringify(r)
    );
  }
  for (const key of ["disable", "enable"]) {
    for (const badArr of ["browser_eval", { browser_eval: true }, 42, null, false]) {
      const r = cfg.normalize({ tools: { [key]: badArr } });
      check(
        `M-12: tools.${key} 为非数组 (${JSON.stringify(badArr)}) → value===null 失败关闭`,
        r.value === null && r.problems.some((p) => p.includes(`tools.${key} 得是字符串数组`)),
        JSON.stringify(r)
      );
    }
  }
  const mixedBoth = cfg.normalize({
    tools: {
      disable: ["browser_eval", 42, null, ""],
      enable: ["browser_click", false, null],
    },
  });
  check(
    "M-12: 数组内混入非字符串项仍保留有效字符串过滤（向后兼容不作废）",
    mixedBoth.value !== null &&
      JSON.stringify(mixedBoth.value.tools.disable) === '["browser_eval"]' &&
      JSON.stringify(mixedBoth.value.tools.enable) === '["browser_click"]' &&
      mixedBoth.problems.some((p) => p.includes("非字符串")),
    JSON.stringify(mixedBoth)
  );

  const observeCount = (await listTools({ tools: { profile: "observe" } })).length;
  for (const [label, rawJson] of [
    ["tools 是字符串", '{"version":1,"tools":"full"}'],
    ["tools.disable 是字符串而非数组", '{"version":1,"tools":{"disable":"browser_eval"}}'],
    ["tools.enable 是对象而非数组", '{"version":1,"tools":{"enable":{"browser_click":true}}}'],
  ]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aic-cfg-m12-"));
    fs.writeFileSync(path.join(dir, "config.json"), rawJson);
    const srv = startServer(dir);
    try {
      await srv.rpc("initialize", { protocolVersion: "2024-11-05" });
      const tools = (await srv.rpc("tools/list")).tools;
      check(
        `M-12 server 端到端：${label} → 按最严档 observe 启动（绝不回落 full）`,
        tools.length === observeCount && !tools.some((t) => t.name === "browser_eval"),
        `${tools.length} vs observe=${observeCount}`
      );
    } finally {
      srv.kill();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  check("V-14: 工具总数保持 38 个（零新增第 39 个工具）", allTools.length === 38, `count=${allTools.length}`);
  check("TOOL_TIER.browser_read_page === 'observe'（声明式 extract 在观察档可用）", TOOL_TIER.browser_read_page === "observe");
  const byName = new Map(allTools.map((t) => [t.name, t.inputSchema?.properties || {}]));
  const expectedProps = [
    ["browser_set", ["fields", "submit", "role", "name", "snapshot"]],
    ["browser_click", ["role", "name", "snapshot"]],
    ["browser_type", ["role", "name", "snapshot"]],
    ["browser_hover", ["role", "name", "snapshot"]],
    ["browser_scroll", ["snapshot"]],
    ["browser_wait_for", ["snapshot"]],
    ["browser_tab_use", ["snapshot"]],
    ["browser_read_page", ["extract", "compact"]],
    ["browser_new_tab", ["waitUntil", "settleMs", "snapshot"]],
    ["browser_navigate", ["waitUntil", "settleMs", "snapshot"]],
    ["browser_fetch", ["urls", "url"]],
    ["browser_request_detail", ["requestIds", "requestId"]],
    ["browser_batch", ["compact", "steps"]],
  ];
  for (const [toolName, props] of expectedProps) {
    const schemaProps = byName.get(toolName) || {};
    check(
      `10x Schema 暴露检查：${toolName} 含 ${props.join("/")}`,
      props.every((p) => p in schemaProps),
      Object.keys(schemaProps).join(",")
    );
  }
}

console.log("\n\x1b[1m多 Chrome 配置文件：chromeProfiles 配置真源、向后兼容与 12 入口工具 Schema 契约\x1b[0m");
{
  // 1) DEFAULTS & normalize() 合法 chromeProfiles
  check(
    "DEFAULTS 含 chromeProfiles 默认结构（defaultId:null, shareHostHints:true, profiles:{}）",
    cfg.DEFAULTS?.chromeProfiles?.defaultId === null &&
      cfg.DEFAULTS?.chromeProfiles?.shareHostHints === true &&
      cfg.DEFAULTS?.chromeProfiles?.profiles !== null &&
      typeof cfg.DEFAULTS?.chromeProfiles?.profiles === "object" &&
      !Array.isArray(cfg.DEFAULTS?.chromeProfiles?.profiles),
    JSON.stringify(cfg.DEFAULTS?.chromeProfiles)
  );

  const okProf = cfg.normalize({
    version: 1,
    tools: { profile: "observe" },
    chromeProfiles: {
      defaultId: "p_a1b2c3d4",
      shareHostHints: false,
      profiles: {
        p_a1b2c3d4: { label: "工作主号", note: "公司 SSO" },
        p_b2c3d4e5: { label: "个人号", note: "" },
      },
    },
  });
  check(
    "合法 chromeProfiles 通过 normalize 且零 problems（不把 chromeProfiles 当未知顶层字段）",
    okProf.value !== null &&
      okProf.problems.length === 0 &&
      okProf.value.chromeProfiles?.defaultId === "p_a1b2c3d4" &&
      okProf.value.chromeProfiles?.shareHostHints === false &&
      okProf.value.chromeProfiles?.profiles?.p_a1b2c3d4?.label === "工作主号",
    JSON.stringify(okProf)
  );

  // 2) 非法 chromeProfiles 严格失败关闭（value === null，绝不静默回落）
  const badCases = [
    ["chromeProfiles 为非对象字符串", { chromeProfiles: "bad" }],
    ["chromeProfiles 为数组", { chromeProfiles: [] }],
    ["chromeProfiles 为 null", { chromeProfiles: null }],
    ["defaultId 为非字符串数字", { chromeProfiles: { defaultId: 123 } }],
    ["defaultId 格式非法（大写/路径穿越）", { chromeProfiles: { defaultId: "../Evil" } }],
    ["defaultId 为空串", { chromeProfiles: { defaultId: "" } }],
    ["shareHostHints 为非布尔字符串", { chromeProfiles: { shareHostHints: "false" } }],
    ["profiles 为数组", { chromeProfiles: { profiles: [] } }],
    ["profiles 含非法 ID 键", { chromeProfiles: { profiles: { "BAD ID": { label: "x" } } } }],
    ["profiles 条目为非对象", { chromeProfiles: { profiles: { p_a1b2c3d4: "bad" } } }],
    ["profiles 条目 label 为非字符串", { chromeProfiles: { profiles: { p_a1b2c3d4: { label: 42 } } } }],
    ["profiles 条目 note 为非字符串", { chromeProfiles: { profiles: { p_a1b2c3d4: { note: ["x"] } } } }],
  ];
  for (const [desc, raw] of badCases) {
    const r = cfg.normalize(raw);
    check(`非法配置严格失败关闭：${desc}`, r.value === null && r.problems.length > 0, JSON.stringify(r));
  }

  // 3) 真实 host.mjs config-set：chromeProfiles 与 tools 局部合并互不抹除 + 非法补丁拒写
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-cfg-mp-"));
    const file = path.join(dir, "config.json");
    const HOST = path.join(ROOT, "native-host", "host.mjs");
    const frame = (o) => {
      const body = Buffer.from(JSON.stringify(o), "utf8");
      const head = Buffer.allocUnsafe(4);
      head.writeUInt32LE(body.length, 0);
      return Buffer.concat([head, body]);
    };
    const child = spawn(process.execPath, [HOST], {
      stdio: ["pipe", "pipe", "ignore"],
      env: { ...process.env, HOME: dir, USERPROFILE: dir, STAGEFINCH_SOCK: path.join(dir, "s.sock") },
    });
    const replies = [];
    let hbuf = Buffer.alloc(0);
    child.stdout.on("data", (d) => {
      hbuf = Buffer.concat([hbuf, d]);
      for (;;) {
        if (hbuf.length < 4) return;
        const len = hbuf.readUInt32LE(0);
        if (hbuf.length < 4 + len) return;
        replies.push(JSON.parse(hbuf.subarray(4, 4 + len).toString("utf8")));
        hbuf = hbuf.subarray(4 + len);
      }
    });
    const waitReply = (id, ms = 4000) =>
      new Promise((resolve) => {
        const t0 = Date.now();
        const poll = () => {
          const hit = replies.find((r) => r.type === "config-result" && r.id === id);
          if (hit) return resolve(hit);
          if (Date.now() - t0 > ms) return resolve(null);
          setTimeout(poll, 30);
        };
        poll();
      });

    // 先写已有 tools 设置，再通过 host config-set 写 chromeProfiles：不得抹掉 tools.profile / disable
    cfg.saveSync({ tools: { profile: "observe", disable: ["browser_batch"] } }, file);
    child.stdin.write(
      frame({
        type: "config-set",
        id: "mp1",
        patch: { chromeProfiles: { defaultId: "p_work1111", profiles: { p_work1111: { label: "工作", note: "SSO" } } } },
      })
    );
    const mp1 = await waitReply("mp1");
    check(
      "host config-set 写 chromeProfiles 成功且不抹掉已有 tools 设置",
      mp1?.ok === true &&
        mp1.value?.tools?.profile === "observe" &&
        JSON.stringify(mp1.value?.tools?.disable) === '["browser_batch"]' &&
        mp1.value?.chromeProfiles?.defaultId === "p_work1111" &&
        mp1.value?.chromeProfiles?.profiles?.p_work1111?.label === "工作",
      JSON.stringify(mp1)
    );

    // 增量添加第二个 profile 与切 shareHostHints：不抹掉第一个 profile 与 defaultId
    child.stdin.write(
      frame({
        type: "config-set",
        id: "mp2",
        patch: { chromeProfiles: { shareHostHints: false, profiles: { p_pers2222: { label: "个人", note: "日常" } } } },
      })
    );
    const mp2 = await waitReply("mp2");
    check(
      "host config-set 局部合并第二个 chromeProfile 时保留同级条目与 defaultId",
      mp2?.ok === true &&
        mp2.value?.chromeProfiles?.defaultId === "p_work1111" &&
        mp2.value?.chromeProfiles?.shareHostHints === false &&
        mp2.value?.chromeProfiles?.profiles?.p_work1111?.label === "工作" &&
        mp2.value?.chromeProfiles?.profiles?.p_pers2222?.label === "个人",
      JSON.stringify(mp2)
    );

    // 向后兼容：只带 tools 的旧版 config-set 补丁必须保留已有的 chromeProfiles
    child.stdin.write(frame({ type: "config-set", id: "mp3", patch: { tools: { profile: "full" } } }));
    const mp3 = await waitReply("mp3");
    check(
      "旧版 tools-only config-set 补丁保持向后兼容且完整保留 chromeProfiles",
      mp3?.ok === true &&
        mp3.value?.tools?.profile === "full" &&
        mp3.value?.chromeProfiles?.defaultId === "p_work1111" &&
        mp3.value?.chromeProfiles?.profiles?.p_pers2222?.label === "个人",
      JSON.stringify(mp3)
    );

    // 非法 chromeProfiles 补丁拒收且不改盘
    const beforeBad = fs.readFileSync(file, "utf8");
    child.stdin.write(frame({ type: "config-set", id: "mp4", patch: { chromeProfiles: { defaultId: "INVALID!!" } } }));
    const mp4 = await waitReply("mp4");
    check(
      "非法 chromeProfiles 补丁被 host 拒收且磁盘文件一字节未动",
      mp4?.ok === false && fs.readFileSync(file, "utf8") === beforeBad,
      JSON.stringify(mp4)
    );

    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 4) 多配置 MCP Schema 契约：12 个入口工具暴露 profile，tabId 兼容整数与复合串，38 工具与字节预算照旧生效
  const PROFILE_ENTRY_TOOLS = [
    "browser_status",
    "browser_tabs_list",
    "browser_new_tab",
    "browser_tab_use",
    "browser_navigate",
    "browser_close_all",
    "browser_tab_release",
    "browser_set_label",
    "browser_set_task_state",
    "browser_batch",
    "browser_cookies_export",
    "browser_cookies_import",
  ];
  const byName2 = new Map(allTools.map((t) => [t.name, t.inputSchema?.properties || {}]));
  const missingProf = PROFILE_ENTRY_TOOLS.filter((n) => byName2.get(n)?.profile?.type !== "string");
  check(
    "12 个多配置入口工具均暴露 profile:{type:'string'}",
    missingProf.length === 0,
    `缺少 profile：${missingProf.join("、")}`
  );
  check(
    "TAB_ID 与 batch.tabId 放开单 type 锁死（兼容整数与 p_id:num 复合串）",
    byName2.get("browser_read_page")?.tabId?.type === undefined &&
      byName2.get("browser_click")?.tabId?.type === undefined &&
      byName2.get("browser_batch")?.tabId?.type === undefined,
    JSON.stringify({
      read_page: byName2.get("browser_read_page")?.tabId,
      click: byName2.get("browser_click")?.tabId,
      batch: byName2.get("browser_batch")?.tabId,
    })
  );
}

console.log("\n\x1b[1mOfficial MCP Registry (server.json) 与 Claude Plugin Marketplace 契约\x1b[0m");
{
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const srvJson = JSON.parse(fs.readFileSync(path.join(ROOT, "server.json"), "utf8"));
  const pluginJson = JSON.parse(fs.readFileSync(path.join(ROOT, ".claude-plugin", "plugin.json"), "utf8"));
  const marketJson = JSON.parse(fs.readFileSync(path.join(ROOT, ".claude-plugin", "marketplace.json"), "utf8"));
  const hasCjk = (s) => /[\u4e00-\u9fff]/.test(String(s || ""));

  check(
    "server.json 版本与 package.json 一致且 packages[0] 一致",
    srvJson.version === pkg.version && srvJson.packages?.[0]?.version === pkg.version,
    JSON.stringify({ pkg: pkg.version, srv: srvJson.version, p0: srvJson.packages?.[0]?.version })
  );
  check(
    "server.json packages[0].packageArguments 包含 positional 'serve'（避免 npx stagefinch 无参数退出）",
    Array.isArray(srvJson.packages?.[0]?.packageArguments) &&
      srvJson.packages[0].packageArguments.some((a) => a?.type === "positional" && a?.value === "serve"),
    JSON.stringify(srvJson.packages?.[0]?.packageArguments)
  );
  check(
    ".claude-plugin/plugin.json 版本同步且路径符合 ./ 规范",
    pluginJson.version === pkg.version && pluginJson.commands === "./commands" && pluginJson.skills === "./skills",
    JSON.stringify({ version: pluginJson.version, commands: pluginJson.commands, skills: pluginJson.skills })
  );
  check(
    ".claude-plugin/plugin.json userConfig.timeout_ms 含必填 title 且描述为英文",
    typeof pluginJson.userConfig?.timeout_ms?.title === "string" &&
      pluginJson.userConfig.timeout_ms.title.length > 0 &&
      !hasCjk(pluginJson.description) &&
      !hasCjk(pluginJson.userConfig.timeout_ms.description),
    JSON.stringify(pluginJson.userConfig?.timeout_ms)
  );
  check(
    ".claude-plugin/marketplace.json 有效且版本与 plugin.json / package.json 一致",
    marketJson.name === "stagefinch" &&
      Array.isArray(marketJson.plugins) &&
      marketJson.plugins.length >= 1 &&
      marketJson.plugins[0].name === "stagefinch" &&
      marketJson.plugins[0].version === pkg.version &&
      marketJson.plugins[0].source === "./",
    JSON.stringify(marketJson.plugins?.[0])
  );
}

console.log(`\n${failed ? "\x1b[31m" : "\x1b[32m"}${passed} 通过，${failed} 失败\x1b[0m\n`);
process.exit(failed ? 1 : 0);
