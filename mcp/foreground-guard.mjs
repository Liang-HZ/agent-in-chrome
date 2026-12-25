// 本机侧「因果归还前台」：agent 引出的新页会让 Chrome 把**整个 app** 抢到前台（那一下写死
// 在浏览器进程里，扩展层拦不住），这一层只做一件事——**我们抢走的，当场还回去**。
// 两条缺一不可：`callBrowser()` 下发时 `arm()` 记下此刻的前台 app；扩展凭因果认领新页时
// 回一帧 `foreground-restore` → `confirm()`；两条同时成立才 activate 回去。判据全是因果，
// 这里一个字都不认「Chrome」。失败方向是宁可不还、也不硬拽：非 macOS / helper 起不来 /
// 采样工具都没有 → 整个特性静默不生效，不报错、不影响任何工具调用。
// 本机侧「因果归还前台」。
//
// ## 要解决什么
//
// agent 在接管页里点了一个 `target=_blank` 的链接、或者页面自己调了 `window.open`，
// Chrome 会把**整个 app** 提到前台——用户正在别的 app 里打字，屏幕当场被抢走。
// 抢前台那一行在 Chromium 的浏览器进程里写死（`BrowserWebContentsDelegate::AddNewContents`
// 无条件 `window_action = kShowWindow`，随后 `ScopedBrowserShower` 析构时 `window->Show()`
// → macOS 上就是 `makeKeyAndOrderFront:`），**disposition 不是开关**：中键点出来的
// 后台标签页照样把 app 提前。CDP 和扩展 API 里都没有任何入口。详见 docs/ARCHITECTURE.md。
//
// 扩展里那套 `restoreForeground()` 只管得了 Chrome 自己的窗口之间（活动页换回去、
// 焦点还给上一个窗口）；「Chrome 整个 app 被提到别的 app 前面」那一格它做不到——
// 实测 `windows.update({focused:false})` 之后 Chrome 仍是前台 app。
//
// 所以这一层在**本机侧**做，而且只做一件事：**我们抢走的，当场还回去。**
//
// ## 因果链（三个信号全是现成的，一条都不新造）
//
//   ① 动作因：`callBrowser()` 是工具下发的唯一咽喉（CLI 模式在同进程调 cdp.send，
//      桌面模式写 socket；从会话的调用由主代发，主那一处也武装）。在这里 `arm()`，
//      helper 当场记下**此刻的前台 app**。实测从下发到 Chrome 被提前有 80~106ms 余量。
//   ② 结果因：扩展在 `chrome.tabs.onCreated` 里凭因果认领新页那一刻（`restoreForeground`
//      旁边）推一帧 `{type:"foreground-restore"}`，经现成的 native port / shim 回到这里
//      → `confirm()`。
//   ③ 执行：helper 只有在「武装中 **且** 收到 confirm」两条同时成立时才 activate 回去。
//
// **两条缺一不可**：只靠时间窗会误伤（动作在飞的那几秒里用户自己点 Dock 切到 Chrome，
// 会被硬拽走）；只靠结果因则来不及——「被抢之前是哪个 app」必须在抢之前就记下来，
// 事后去查一定追不上（和扩展里那本 activeByWindow 影子账是同一个道理）。
//
// ## 这里一个字都不认「Chrome」
//
// helper 侧判据全是因果：armBase = 武装那一刻的前台 app；武装期内前台变成**别的**
// app 就记一笔「被抢」；confirm 到了才还。于是 Chrome / Chromium / Chrome for Testing /
// 将来任何浏览器走同一条；「用户本来就在 Chrome 里」也不用特判——那时 armBase 就是
// Chrome，没有别的 app 被激活，什么都不会发生（也就绝不会去动用户在 Chrome 里的位置，
// 那一半归扩展的 restoreForeground 管，两套不重叠）。
//
// ## 两条实现路径，都要能跑
//
//   · 有 `swiftc`（装机时编出 native-host/mac-foreground/aic-fg）：常驻 helper 订阅
//     `NSWorkspace.didActivateApplicationNotification`，自维护前台影子账，
//     `NSRunningApplication.activate()` 还回去。实测暴露 11~100ms。
//   · 没有 swiftc：纯 Node 兜底。武装时**异步**采一次 `lsappinfo list`（约 10ms，
//     不阻塞这次调用，落地时离「被抢」还有 ~70ms），confirm 时再采一次确认前台确实
//     换人了，然后 `open -b <bundleId>` 还回去（实测往返 88~98ms）。暴露从 ~15ms
//     涨到 ~150ms 量级，但兜住了「没装 Xcode 的机器」。
//   两条路都不需要任何 TCC 授权（macOS 14.5 实测：非前台的普通 CLI 进程直接生效，
//   不弹授权框）。`osascript ... activate` 走 Apple Events，要 Automation 授权，不用。
//
// ## 失败方向：宁可不还，也不硬拽
//
// 非 macOS / helper 起不来 / swiftc 和 lsappinfo 都没有 → 整个特性静默不生效，
// 行为回到今天，**不报错、不影响任何工具调用**。

import { spawn as nodeSpawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readEnv } from "./env.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

/*
 * 武装的有效期。
 *
 * 要罩住扩展那侧的 `SPAWN_ACTION_WINDOW_MS`（5s：「点了按钮 → 发一次请求拿到跳转
 * 地址 → 再 window.open」这种慢接口形态）。放长不危险——真正把闸打开的是 confirm，
 * 而 confirm 本身就是因果信号；武装只负责「记下用户当时在哪」。
 */
export const ARM_TTL_MS = 5500;

/** 兜底路径上，一次前台采样最多用多久（超过就当没有，宁可不还） */
const SAMPLE_FRESH_MS = 2000;
/** 兜底路径的采样节流：动作是成串来的，没必要每一条都 fork 一次 lsappinfo */
const SAMPLE_THROTTLE_MS = 250;

/* helper 二进制的候选位置。装完在运行时目录，仓库里在源码目录旁 */
export function helperCandidates(base = HERE) {
  return [
    readEnv("FG_HELPER"),
    path.join(base, "mac-foreground", "stagefinch-fg"), // 装完：RUNTIME_DIR/mac-foreground/stagefinch-fg
    path.join(base, "..", "native-host", "mac-foreground", "stagefinch-fg"), // 仓库检出
  ].filter(Boolean);
}

function findHelper(base, exists) {
  for (const c of helperCandidates(base)) {
    try {
      if (exists(c)) return c;
    } catch {}
  }
  return null;
}

const defaultExists = (p) => {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/*
 * 建一个守护。**惰性**：不 `arm()` 就一个子进程都不起（Chrome 开着但没 agent 干活
 * 是一天里的大多数时间，那段时间这里应当零成本）。
 *
 * 依赖全部可注入，测试用假 helper 子进程 / 假 spawn 跑完整条路，不碰真的窗口系统。
 */
export function createForegroundGuard({
  platform = process.platform,
  spawn = nodeSpawn,
  base = HERE,
  exists = defaultExists,
  now = Date.now,
  armTtlMs = ARM_TTL_MS,
  log = () => {},
  enabled = readEnv("NO_FG_GUARD") !== "1",
} = {}) {
  const stats = {
    mode: "off", // "off" | "helper" | "fallback"
    spawns: 0,
    arms: 0,
    confirms: 0,
    restores: 0,
    skips: 0,
    lastEvent: null,
    lastSkip: null,
  };
  // 非 macOS / 显式关掉：整个模块空转，一个子进程都不起
  const inert = platform !== "darwin" || !enabled;

  let child = null;
  let started = false;
  let helperPath = null;
  let stdoutBuf = "";
  const events = [];

  // ---------------------------------------------------------------- 兜底路径
  let sample = null; // {bundleId, at}
  let sampling = false;
  let lastSampleAt = 0;
  let armedUntil = 0;
  let armBase = null; // 兜底路径上武装时那次采样

  function sampleFront(cb) {
    if (sampling) return;
    const t = now();
    if (t - lastSampleAt < SAMPLE_THROTTLE_MS && sample) return cb?.(sample);
    sampling = true;
    lastSampleAt = t;
    let out = "";
    let p;
    try {
      p = spawn("/usr/bin/lsappinfo", ["list"], { stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      sampling = false;
      return;
    }
    p.stdout?.on("data", (d) => {
      out += d;
    });
    p.on("error", () => {
      sampling = false;
    });
    p.on("close", () => {
      sampling = false;
      // `(in front)` 那一条紧跟着的 bundleID= 就是当前前台 app
      const i = out.indexOf("(in front)");
      if (i < 0) return;
      const m = /bundleID="([^"]+)"/.exec(out.slice(i, i + 400));
      if (!m) return;
      sample = { bundleId: m[1], at: now() };
      cb?.(sample);
    });
  }

  function fallbackConfirm() {
    const t = now();
    const b = armBase;
    if (t > armedUntil) return note("skip", { why: "not-armed" });
    if (!b || t - b.at > SAMPLE_FRESH_MS) return note("skip", { why: "no-base" });
    // 现在的前台是不是真的换人了？换人了才还——没换说明没被抢，别乱动
    sampling = false; // 允许一次不受节流约束的确认采样
    lastSampleAt = 0;
    sampleFront((s) => {
      if (!s || s.bundleId === b.bundleId) return note("skip", { why: "no-steal" });
      if (now() > armedUntil) return note("skip", { why: "not-armed" });
      try {
        const p = spawn("/usr/bin/open", ["-b", b.bundleId], { stdio: "ignore" });
        p.on("error", () => {});
      } catch {
        return note("skip", { why: "open-failed" });
      }
      note("restore", { to: b.bundleId, via: "open -b", exposureMs: null });
    });
  }

  function note(t, extra) {
    const ev = { t, ms: now(), ...extra };
    stats.lastEvent = ev;
    if (t === "restore") stats.restores++;
    if (t === "skip") {
      stats.skips++;
      stats.lastSkip = ev.why || null;
    }
    events.push(ev);
    if (events.length > 64) events.shift();
    log(ev);
    return ev;
  }

  // ---------------------------------------------------------------- helper 路径
  function ensureChild() {
    if (started) return;
    started = true;
    helperPath = findHelper(base, exists);
    if (!helperPath) {
      stats.mode = "fallback";
      log({ t: "mode", mode: "fallback", why: "没找到 stagefinch-fg helper" });
      return;
    }
    try {
      child = spawn(helperPath, [], { stdio: ["pipe", "pipe", "ignore"] });
    } catch (e) {
      child = null;
      stats.mode = "fallback";
      log({ t: "mode", mode: "fallback", why: `helper 起不来：${e?.message || e}` });
      return;
    }
    stats.spawns++;
    stats.mode = "helper";
    child.unref?.();
    child.stdin?.on("error", () => {}); // helper 先死掉时别把 EPIPE 抛进调用栈
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (d) => {
      stdoutBuf += d;
      let i;
      while ((i = stdoutBuf.indexOf("\n")) >= 0) {
        const line = stdoutBuf.slice(0, i).trim();
        stdoutBuf = stdoutBuf.slice(i + 1);
        if (!line) continue;
        let ev;
        try {
          ev = JSON.parse(line);
        } catch {
          continue;
        }
        note(ev.t, ev);
      }
    });
    child.on("error", () => {});
    child.on("exit", () => {
      // helper 没了就退到兜底路径，不重试起第二个：起不来的原因多半是持久的
      child = null;
      stats.mode = "fallback";
    });
  }

  function toHelper(line) {
    if (!child || !child.stdin || child.stdin.destroyed) return false;
    try {
      return child.stdin.write(line + "\n");
    } catch {
      return false;
    }
  }

  return {
    stats: () => ({ ...stats }),
    events: () => events.slice(),
    /** 测试用：helper 路径解析结果（未起过就是 null） */
    helperPath: () => helperPath,

    /*
     * 一次工具下发。记下「此刻用户在哪」。绝不阻塞调用方。
     * @returns {boolean} 有没有真的武装（非 macOS / 关掉了 → false）
     */
    arm() {
      if (inert) return false;
      ensureChild();
      stats.arms++;
      log({ t: "arm", mode: stats.mode, ttlMs: armTtlMs });
      if (child) return toHelper(`arm ${armTtlMs}`);
      armedUntil = now() + armTtlMs;
      armBase = null;
      sampleFront((s) => {
        // 采样落地时才认。落得太晚（前台已经被抢走了）也没关系：那时采到的是浏览器
        // 自己，confirm 那步会判成 no-steal，宁可不还
        if (now() <= armedUntil) armBase = s;
      });
      return true;
    },

    /* 结果因到了：扩展凭因果认领了这一动作引出的新页 */
    confirm(info = {}) {
      if (inert) return false;
      if (!started) return false; // 没武装过就来的 confirm 不作数
      stats.confirms++;
      log({ t: "confirm", mode: stats.mode, tabId: info?.tabId, sid: info?.sid });
      if (child) return toHelper("confirm");
      fallbackConfirm();
      return true;
    },

    /* 主动解除（进程退出、桥接断开） */
    disarm() {
      if (inert) return false;
      log({ t: "disarm", mode: stats.mode });
      armedUntil = 0;
      armBase = null;
      if (child) return toHelper("disarm");
      return true;
    },

    /* 收摊。幂等 */
    stop() {
      armedUntil = 0;
      armBase = null;
      const c = child;
      child = null;
      if (!c) return;
      try {
        c.stdin?.write("quit\n");
      } catch {}
      try {
        c.kill();
      } catch {}
    },
  };
}

/* 可开关的取证日志：`AGENT_IN_CHROME_FG_TRACE=<文件>` 一开，每一次 arm / confirm / disarm
 * 和 helper 回上来的每一条事件（armed / steal / restore / skip）都按 JSONL 追加，带 pid 和
 * 毫秒时刻。默认关闭，写不出文件就当没有，绝不影响调用。 */
/**
 * 可开关的取证日志：`AGENT_IN_CHROME_FG_TRACE=<文件>` 一开，每一次 arm / confirm /
 * disarm 和 helper 回上来的每一条事件（armed / steal / restore / skip）都按 JSONL 追加，
 * 带进程 pid 和毫秒时刻。
 *
 * 为什么要有它：这条路的两端分居两个进程（server 与 helper），中间还夹着「谁是 socket
 * 的主」——真机上一条红（「前台被拽回去了」还是「模拟切换压根没成功」）光看断言分不出来，
 * 而 helper 的 stdin/stdout 平时是没人抄的。默认关闭，写不出文件就当没有，绝不影响调用。
 */
function traceLogger() {
  const f = readEnv("FG_TRACE");
  if (!f) return () => {};
  return (ev) => {
    try {
      fs.appendFileSync(f, JSON.stringify({ pid: process.pid, at: Date.now(), ...ev }) + "\n");
    } catch {}
  };
}

/* 进程级单例。server.mjs 只用这一个 */
let singleton = null;
export function foregroundGuard() {
  if (!singleton) singleton = createForegroundGuard({ log: traceLogger() });
  return singleton;
}
/** 测试用：把单例掐掉，下一次 foregroundGuard() 重新建 */
export function resetForegroundGuard() {
  try {
    singleton?.stop();
  } catch {}
  singleton = null;
}
