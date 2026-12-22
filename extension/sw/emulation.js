// 视口、配色、弱网、地理定位与浏览器权限仿真及还原

import { SW_HOOKS, capped, emulated } from "./state.js";
import { cdp, ensureInteractive, isBrowserLevelRefusal } from "./cdp-core.js";

// ------------------------------------------------------------------ 仿真的实现

function emuRec(tabId) {
  let r = emulated.get(tabId);
  if (!r) {
    r = { permissions: [] };
    emulated.set(tabId, r);
  }
  if (!r.permissions) r.permissions = [];
  return r;
}

const NET_PRESETS = {
  offline: { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 },
  "slow-3g": { offline: false, latency: 2000, downloadThroughput: 50000, uploadThroughput: 50000 },
  "slow-4g": { offline: false, latency: 563, downloadThroughput: 180000, uploadThroughput: 84375 },
  "fast-4g": { offline: false, latency: 102, downloadThroughput: 1012500, uploadThroughput: 168750 },
  online: { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 },
};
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
  if (Math.abs(Number(got.dpr) - Number(dsf)) > 0.001) warnings.push(`devicePixelRatio 实际是 ${got.dpr}，不是你给的 ${dsf}。`);
  return out;
}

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
  applied.geolocation = out;

  const origin = await tabOrigin(tabId);
  const grantErr = origin ? await grantPermissionsFor(tabId, origin, ["geolocation"]).catch((e) => e) : null;
  const state = await permissionState(tabId, "geolocation");
  out.permission = state || "unknown";
  if (state === "granted") {
    await ensureInteractive(tabId).catch(() => {});
    return out;
  }
  if (!state || state === "error") {
    if (!grantErr) {
      warnings.push("定位权限已授予，但页面侧问不出 permissions 状态（这一页可能不是普通 http(s) 页面）——用之前先在页面里试一次 getCurrentPosition。");
      return out;
    }
  }
  throw new Error(geoPermissionFailure(grantErr, origin, state, applied));
}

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

async function tabOrigin(tabId) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const m = /^(https?):\/\/([^/?#]+)/i.exec(String(tab?.url || ""));
  return m ? `${m[1].toLowerCase()}://${m[2]}` : null;
}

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
    if (!rec.permissions.some((p) => p.origin === origin && p.name === name)) rec.permissions.push({ origin, name });
  }
}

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
