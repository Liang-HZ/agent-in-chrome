// 视口、配色、弱网、地理定位与浏览器权限仿真及还原

import { SW_HOOKS, capped, emulated } from "./state.js";
import { cdp, ensureInteractive, isBrowserLevelRefusal } from "./cdp-core.js";

// ------------------------------------------------------------------ 仿真的实现
//
// 放在 TOOLS 后面：这一段只服务 emulate 一个工具，摆在一起比散进上面那几千行好找。

/** 这张页上 browser_emulate 的账本，没有就建一个 */
function emuRec(tabId) {
  let r = emulated.get(tabId);
  if (!r) {
    r = { permissions: [] };
    emulated.set(tabId, r);
  }
  if (!r.permissions) r.permissions = [];
  return r;
}

/**
 * DevTools 的限速档位，换算成 CDP 要的**字节/秒**（Kbps × 1000 ÷ 8）。
 * 数值抄 DevTools / Puppeteer 那一套（含它们的折算系数），这样「Slow 4G」在这里
 * 和在 DevTools 面板里是同一档，跨工具比对结论才有意义。
 * `-1` 是 CDP 约定的「不限速」。
 */
const NET_PRESETS = {
  offline: { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 },
  "slow-3g": { offline: false, latency: 2000, downloadThroughput: 50000, uploadThroughput: 50000 },
  "slow-4g": { offline: false, latency: 563, downloadThroughput: 180000, uploadThroughput: 84375 },
  "fast-4g": { offline: false, latency: 102, downloadThroughput: 1012500, uploadThroughput: 168750 },
  online: { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 },
};
/** DevTools 改过名（旧的 Fast 3G 就是现在的 Slow 4G），两套名字都收，别让人试第二次 */
const NET_ALIAS = { "fast-3g": "slow-4g", "3g": "slow-3g", "4g": "slow-4g", none: "online", "no-throttle": "online" };

function netConditions(spec) {
  const byName = (raw) => {
    const key = String(raw).trim().toLowerCase().replace(/[\s_]+/g, "-");
    const name = NET_ALIAS[key] || key;
    const preset = NET_PRESETS[name];
    if (!preset)
      throw new Error(
        `不认识的网络档位 ${JSON.stringify(raw)}。可用：${Object.keys(NET_PRESETS).join(" / ")}` +
          "（要别的速度就给 {latencyMs, downloadKbps, uploadKbps}）"
      );
    return { name, cdp: { ...preset } };
  };
  if (typeof spec === "string") return byName(spec);
  if (spec && typeof spec === "object") {
    if (spec.preset) return byName(spec.preset);
    const num = (v) => (v === undefined || v === null ? null : Number(v));
    const lat = num(spec.latencyMs);
    const dl = num(spec.downloadKbps);
    const ul = num(spec.uploadKbps);
    if (lat === null && dl === null && ul === null && spec.offline === undefined)
      throw new Error(
        "network 要么给档位名（offline / slow-3g / slow-4g / fast-4g / online），" +
          "要么给 {latencyMs, downloadKbps, uploadKbps}，收到的对象两样都没有。"
      );
    for (const [k, v] of [["latencyMs", lat], ["downloadKbps", dl], ["uploadKbps", ul]])
      if (v !== null && (!Number.isFinite(v) || v < 0)) throw new Error(`network.${k} 得是非负数字，收到 ${JSON.stringify(spec[k])}`);
    const bps = (kbps) => (kbps === null || kbps === 0 ? -1 : (kbps * 1000) / 8);
    return {
      name: "custom",
      cdp: { offline: spec.offline === true, latency: lat === null ? 0 : lat, downloadThroughput: bps(dl), uploadThroughput: bps(ul) },
    };
  }
  throw new Error(`network 得是档位名或对象，收到 ${JSON.stringify(spec)}`);
}

/**
 * 下发视口并**回读校验**。
 *
 * 回读这一步是这个函数存在的理由：CDP 对 setDeviceMetricsOverride 从不报错，
 * 而 mobile:true 撞上「页面没有 viewport meta」时 Chrome 会退回 980 宽——
 * 报成功、实际不是你要的那个视口，正是这个项目最不能出的那类错。
 */
async function applyViewport(tabId, vp, warnings) {
  if (typeof vp !== "object") throw new Error(`viewport 得是 {width, height}，收到 ${JSON.stringify(vp)}`);
  const width = Math.round(Number(vp.width));
  const height = Math.round(Number(vp.height));
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0)
    throw new Error(`viewport 要 {width, height} 两个正整数（CSS 像素），收到 ${JSON.stringify(vp)}`);
  const dsf = vp.deviceScaleFactor === undefined || vp.deviceScaleFactor === null ? 1 : Number(vp.deviceScaleFactor);
  if (!Number.isFinite(dsf) || dsf <= 0) throw new Error(`viewport.deviceScaleFactor 得是正数，收到 ${JSON.stringify(vp.deviceScaleFactor)}`);
  const mobile = vp.mobile === true;
  await cdp(tabId, "Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: dsf, mobile });
  emuRec(tabId).viewport = { width, height, deviceScaleFactor: dsf, mobile };

  const got = await readViewport(tabId);
  const out = { width, height, deviceScaleFactor: dsf, mobile };
  if (!got) {
    warnings.push("视口下发成功，但回读没拿到结果（页面可能正在导航）——这一次没验到它真的生效了，接着用之前先 browser_read_page 看一眼。");
    return out;
  }
  out.effective = { innerWidth: got.innerWidth, innerHeight: got.innerHeight, devicePixelRatio: got.dpr };
  if (got.innerWidth !== width || got.innerHeight !== height) {
    warnings.push(
      `视口没落在你给的尺寸上：要的是 ${width}×${height}，页面实际是 ${got.innerWidth}×${got.innerHeight}。` +
        (mobile && !got.viewportMeta
          ? `这一页没有 <meta name="viewport">，mobile:true 下 Chrome 一律按 980 CSS 像素布局再整体缩放。` +
            `测响应式断点就把 mobile 关掉（断点看的是 CSS 像素宽度，不需要它）；` +
            `要测真机排版，那这一页本来就不是移动端页面。`
          : `按 ${got.innerWidth} 这个宽度去算坐标和断点，别按你给的那个。`)
    );
  }
  // dsf 过一道 float32（仿真管线里以 32 位浮点走了一圈再回来，3 会变成
  // 3.0000000298…），按容差比，不然真设对了反而人人收到一条假警告。
  if (Math.abs(Number(got.dpr) - Number(dsf)) > 0.001) warnings.push(`devicePixelRatio 实际是 ${got.dpr}，不是你给的 ${dsf}。`);
  return out;
}

/** 回读视口。表达式里那个 __AIC_EMULATE__ 标记是给测试桩认的，页面看不见它 */
async function readViewport(tabId) {
  const res = await cdp(tabId, "Runtime.evaluate", {
    expression:
      '(()=>{const m=document.querySelector(\'meta[name="viewport" i]\');' +
      "return {__AIC_EMULATE__:1,innerWidth:window.innerWidth,innerHeight:window.innerHeight," +
      "dpr:window.devicePixelRatio,viewportMeta:m?String(m.getAttribute('content')||''):null}})()",
    returnByValue: true,
  }).catch(() => null);
  const v = res?.result?.value;
  return v && typeof v === "object" && v.__AIC_EMULATE__ ? v : null;
}

/**
 * 地理位置：下发坐标 + 授予该 origin 的定位权限 + **回读页面侧的权限状态**。
 *
 * 只下发坐标是不够的：权限没给的话 `getCurrentPosition` 走的是失败回调，
 * 页面表现成「用户拒绝了定位」，而工具这边一切正常。回读的是页面自己说的
 * `navigator.permissions.query({name:"geolocation"}).state`——这是唯一一个
 * 「页面真的会拿到什么」的判据，比「授权命令回了 ok」可信。
 */
async function applyGeolocation(tabId, geo, applied, warnings) {
  if (typeof geo !== "object") throw new Error(`geolocation 得是 {latitude, longitude}，收到 ${JSON.stringify(geo)}`);
  const latitude = Number(geo.latitude);
  const longitude = Number(geo.longitude);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180)
    throw new Error(`geolocation 要 {latitude:-90~90, longitude:-180~180}，收到 ${JSON.stringify(geo)}`);
  const accuracy = geo.accuracy === undefined || geo.accuracy === null ? 100 : Number(geo.accuracy);
  if (!Number.isFinite(accuracy) || accuracy < 0) throw new Error(`geolocation.accuracy 得是非负数字，收到 ${JSON.stringify(geo.accuracy)}`);
  await cdp(tabId, "Emulation.setGeolocationOverride", { latitude, longitude, accuracy });
  emuRec(tabId).geolocation = { latitude, longitude, accuracy };
  const out = { latitude, longitude, accuracy };
  applied.geolocation = out; // 先记上：下面报错时要能说清「坐标已经下发了」

  const origin = await tabOrigin(tabId);
  const grantErr = origin ? await grantPermissionsFor(tabId, origin, ["geolocation"]).catch((e) => e) : null;
  const state = await permissionState(tabId, "geolocation");
  out.permission = state || "unknown";
  if (state === "granted") {
    // 后台标签页 / headless --headless=new 下 visibilityState 为 hidden 时，
    // Chrome 157 会挂起 navigator.geolocation.getCurrentPosition 回调直到页面活跃；
    // 开启焦点模拟（不抢前台）即可让仿真坐标立即送达。
    await ensureInteractive(tabId).catch(() => {});
    return out;
  }
  // 页面侧问不出状态（about:blank、权限 API 被页面改过）时不许假装成功，也不该
  // 一口咬定失败：授权命令自己成功了就只提醒一句。
  if (!state || state === "error") {
    if (!grantErr) {
      warnings.push("定位权限已授予，但页面侧问不出 permissions 状态（这一页可能不是普通 http(s) 页面）——用之前先在页面里试一次 getCurrentPosition。");
      return out;
    }
  }
  throw new Error(geoPermissionFailure(grantErr, origin, state, applied));
}

/** 页面侧的权限状态。__AIC_PERM__ 前缀是给测试桩认的 */
async function permissionState(tabId, name) {
  const res = await cdp(tabId, "Runtime.evaluate", {
    expression:
      `navigator.permissions.query({name:${JSON.stringify(name)}})` +
      '.then(p=>"__AIC_PERM__"+p.state).catch(()=>"__AIC_PERM__error")',
    awaitPromise: true,
    returnByValue: true,
  }).catch(() => null);
  const v = res?.result?.value;
  return typeof v === "string" && v.startsWith("__AIC_PERM__") ? v.slice("__AIC_PERM__".length) : null;
}

/** 这一页的 origin（只认 http/https：别的协议上授权本来就无从谈起） */
async function tabOrigin(tabId) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  // 手写而不是 new URL()：这份代码要在两套宿主上跑（真 SW 与 CLI shim），
  // 全文件到这里为止一次 URL 都没用过，不为一个取 origin 的小活儿引入这份依赖。
  const m = /^(https?):\/\/([^/?#]+)/i.exec(String(tab?.url || ""));
  return m ? `${m[1].toLowerCase()}://${m[2]}` : null;
}

/** permissions:{grant,revoke,origin} 与顶层 grant/revoke 两种写法归一 */
function normalizePermRequest(permissions, grant, revoke) {
  const list = (v) => (v === undefined || v === null ? [] : Array.isArray(v) ? v.map(String) : [String(v)]);
  let g = list(grant);
  let r = list(revoke);
  let origin = null;
  if (Array.isArray(permissions)) g = g.concat(list(permissions));
  else if (permissions && typeof permissions === "object") {
    g = g.concat(list(permissions.grant));
    r = r.concat(list(permissions.revoke));
    if (permissions.origin) origin = String(permissions.origin);
  } else if (typeof permissions === "string") g = g.concat([permissions]);
  if (!g.length && !r.length) return null;
  return { grant: g, revoke: r, origin };
}

async function grantPermissionsFor(tabId, origin, names) {
  if (!origin) throw new Error("NO_ORIGIN");
  await cdp(tabId, "Browser.grantPermissions", { origin, permissions: names });
  const rec = emuRec(tabId);
  for (const n of names) if (!rec.permissions.some((p) => p.origin === origin && p.name === n)) rec.permissions.push({ origin, name: n });
}

async function setPermissionFor(tabId, origin, name, setting) {
  if (!origin) throw new Error("NO_ORIGIN");
  await cdp(tabId, "Browser.setPermission", { origin, permission: { name }, setting });
  if (setting !== "prompt") {
    const rec = emuRec(tabId);
    // 改过就要记着还原：denied 留在 profile 里和 granted 一样是痕迹
    if (!rec.permissions.some((p) => p.origin === origin && p.name === name)) rec.permissions.push({ origin, name });
  }
}

/**
 * 「这个模式根本给不了权限」和「这次授权失败了」是两件事，报错必须分得清——
 * 前者换写法、重试一百次都一样，只有页面级绕法或让用户手动允许这两条路。
 */
function permissionModeBlocked(e) {
  return isBrowserLevelRefusal(e);
}
const PAGE_LEVEL_WORKAROUND =
  "两条能走的路：① 页面级打补丁——browser_eval 里把 navigator.geolocation.getCurrentPosition / watchPosition" +
  "（或对应的权限入口）换成直接回调你要的值，只对当前文档有效，页面一刷新就要重打；" +
  "② 让用户在 Chrome 的站点设置里给这个站点手动允许一次。";
function appliedNote(applied) {
  const keys = Object.keys(applied || {});
  return keys.length ? `（本次调用里已经生效并且仍然有效的：${keys.join("、")}——不用重设）` : "";
}
function permissionFailure(e, origin, names, applied) {
  if (String(e?.message) === "NO_ORIGIN")
    return `这一页不是 http/https 页面，没有可以授权的 origin。先 browser_navigate 到目标站点再来授权。${appliedNote(applied)}`;
  if (permissionModeBlocked(e))
    return (
      `授予 ${origin} 的 ${names.join(" / ")} 权限失败：**当前模式不支持权限授予**。` +
      "扩展模式下 chrome.debugger 挂的是标签页 target，Browser.grantPermissions 这类浏览器级命令下发不了" +
      "（CLI / headless 模式可以，那条路直连 CDP 的浏览器会话）。换写法、重试都一样。" +
      PAGE_LEVEL_WORKAROUND +
      appliedNote(applied)
    );
  return `授予 ${origin} 的 ${names.join(" / ")} 权限失败：${String(e?.message || e)}。权限名用 CDP 的写法（geolocation / notifications / camera 对应 videoCapture / clipboardReadWrite…）。${appliedNote(applied)}`;
}
function geoPermissionFailure(grantErr, origin, state, applied) {
  const head = `坐标覆盖已经下发（${origin || "这一页"} 上 getCurrentPosition 拿到的会是你给的坐标），但定位权限没到位：`;
  if (!origin)
    return head + `这一页不是 http/https 页面，没有可以授权的 origin，页面里的定位调用多半直接失败。先导航到目标站点再设。${appliedNote(applied)}`;
  if (grantErr && permissionModeBlocked(grantErr))
    return (
      head +
      "**当前模式不支持权限授予**——扩展模式的 chrome.debugger 挂在标签页 target 上，" +
      "Browser.grantPermissions 这类浏览器级命令下发不了（CLI / headless 模式可以）。" +
      `页面侧现在读到的权限状态是 ${state || "读不到"}，多半会走失败回调。` +
      PAGE_LEVEL_WORKAROUND +
      appliedNote(applied)
    );
  return (
    head +
    `授权下发完之后页面侧读到的状态仍是 ${state || "读不到"}` +
    (grantErr ? `（授权命令本身也失败了：${String(grantErr?.message || grantErr)}）` : "") +
    "。" +
    PAGE_LEVEL_WORKAROUND +
    appliedNote(applied)
  );
}

/**
 * 把这张页上由 browser_emulate 设过的覆盖全部还原。
 *
 * 只清**自己设过的**：账本里没有的项一条命令都不发。否则一次 reset 就会把别人
 * （比如截图路径自己成对开关的那些）设的状态一起抹掉。
 * 每一项各自吞错并如实报进 failed：调试器正在断开时这里注定有失败，
 * 而「还原失败」必须说出来，不能让调用方以为页面已经干净了。
 */
async function resetEmulation(tabId) {
  const rec = emulated.get(tabId);
  emulated.delete(tabId);
  const cleared = [];
  const failed = [];
  if (!rec) return { cleared, failed };
  const step = async (label, fn) => {
    try {
      await fn();
      cleared.push(label);
    } catch (e) {
      failed.push(`${label}: ${String(e?.message || e).slice(0, 120)}`);
    }
  };
  if (rec.viewport)
    await step("viewport", async () => {
      await cdp(tabId, "Emulation.clearDeviceMetricsOverride", {});
      // **光 clear 是不够的：得逼这张页产出一帧，撤掉的覆盖才落到页面上。**
      //
      // 2026-09-06 真机取证（用户的 Chrome、后台标签页、`/emulate`）：
      //   设 390×844 → 页面当场就是 390×844（缩小的覆盖立刻生效）
      //   `clearDeviceMetricsOverride` → 页面**仍然报 390×844**；等 3 秒、再 clear 一遍、
      //   `Page.setWebLifecycleState:active` 全都没用（dpr 倒是回了 2）
      //   `Page.captureScreenshot` 一下 → 当场变回 1920×868
      //   对照：整段流程都开着焦点模拟时，clear 立刻生效
      // 根因与后台标签页冻结一致：后台标签页不产合成帧，撤掉覆盖之后的
      // 那次 relayout 就一直排着队。不逼这一帧的话，`browser_emulate({reset:true})`
      // 报「viewport 已清」而页面还是 390 宽——又一次「报成功、其实没做成」。
      //
      // 逼帧用截图而不是开焦点模拟：焦点模拟会把密码管理器招进页面（见 docs/ARCHITECTURE.md），
      // 只读的还原路不该付这笔账。8×8、quality 1 的 jpeg 是**最便宜的一帧**，
      // 而且截图这条路本来就不碰焦点模拟。失败无所谓（页面临关、chrome:// 等）：
      // 那时页面顶多晚一点回到真实尺寸，一变可见 Chrome 自己会再同步一次。
      await capped(
        cdp(tabId, "Page.captureScreenshot", {
          format: "jpeg",
          quality: 1,
          clip: { x: 0, y: 0, width: 8, height: 8, scale: 1 },
        }),
        2000
      );
    });
  if (rec.colorScheme) await step("colorScheme", () => cdp(tabId, "Emulation.setEmulatedMedia", { media: "", features: [] }));
  if (rec.network)
    await step("network", () =>
      cdp(tabId, "Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 })
    );
  if (rec.geolocation) await step("geolocation", () => cdp(tabId, "Emulation.clearGeolocationOverride", {}));
  // 权限逐条还原成 prompt，**不用 Browser.resetPermissions**：那一条是整个浏览器
  // 上下文的大扫除，会把别的会话、别的标签页授的权一起抹掉。
  for (const p of rec.permissions || [])
    await step(`permission:${p.name}`, () => cdp(tabId, "Browser.setPermission", { origin: p.origin, permission: { name: p.name }, setting: "prompt" }));
  return { cleared, failed };
}

SW_HOOKS.resetEmulation = resetEmulation;

export {
  applyGeolocation,
  applyViewport,
  emuRec,
  grantPermissionsFor,
  netConditions,
  normalizePermRequest,
  permissionFailure,
  resetEmulation,
  setPermissionFor,
  tabOrigin,
};
