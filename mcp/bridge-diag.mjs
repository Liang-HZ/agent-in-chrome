// Stagefinch — zero-dependency, read-only offline bridge diagnostics.
//
// Invoked ONLY when !bridgeReady() in desktop mode (zero cost when connected,
// zero bytes added to tools/list). Deterministically separates:
//   0. socket_path_too_long   — Unix socket path exceeds OS sun_path limit (104B macOS / 108B Linux)
//   1. native_host_missing    — Native Messaging Host manifest/registry entry not installed
//   2. extension_missing      — Native host exists, but neither Store nor unpacked extension found
//   3. chrome_not_running     — Both installed, but no desktop Chromium browser process is running
//   4. extension_not_connected — Both installed & browser running, host has not connected yet
//
// Standalone under mcp/: NEVER imports ../scripts/* (installed runtime ~/.stagefinch/runtime/
// only contains mcp/ modules).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { readEnv } from "./env.mjs";
import { isZh } from "./i18n.mjs";

export const STORE_EXT_ID = "menddiogpdbejmgoeikokenecambioml";
export const UNPACKED_EXT_ID = "eknmigackgheebnojadpjepdoebpfnil";
export const STORE_URL = `https://chromewebstore.google.com/detail/stagefinch/${STORE_EXT_ID}`;
export const HOST_NAME = "dev.stagefinch.host";
export const LEGACY_HOST_NAME = "org.liangai.agent_in_chrome";
export const INSTALL_COMMAND = "npx -y stagefinch@latest install --yes --no-agents";
export const GUIDE_COMMAND = "npx -y stagefinch@latest guide";

const EXEC_TIMEOUT_MS = 1500;
const HOST_LOG_TAIL_BYTES = 4096;
const HOST_LOG_MAX_LINES = 8;
const HOST_LOG_MAX_CHARS = 600;

function resolveHome(home, env) {
  if (home) return home;
  const e = env || process.env;
  return e.HOME || e.USERPROFILE || os.homedir();
}

export function browserCandidates({ home, platform = process.platform, env = process.env } = {}) {
  const h = resolveHome(home, env);
  if (platform === "darwin") {
    const mac = path.join(h, "Library", "Application Support");
    return [
      ["Chrome", path.join(mac, "Google", "Chrome")],
      ["Chrome Beta", path.join(mac, "Google", "Chrome Beta")],
      ["Chrome Canary", path.join(mac, "Google", "Chrome Canary")],
      ["Chromium", path.join(mac, "Chromium")],
      ["Edge", path.join(mac, "Microsoft Edge")],
      ["Brave", path.join(mac, "BraveSoftware", "Brave-Browser")],
      ["Vivaldi", path.join(mac, "Vivaldi")],
      ["Opera", path.join(mac, "com.operasoftware.Opera")],
      ["Arc", path.join(mac, "Arc", "User Data")],
    ];
  }
  if (platform === "win32") {
    const local = env.LOCALAPPDATA || path.join(h, "AppData", "Local");
    return [
      ["Chrome", path.join(local, "Google", "Chrome", "User Data")],
      ["Edge", path.join(local, "Microsoft", "Edge", "User Data")],
      ["Brave", path.join(local, "BraveSoftware", "Brave-Browser", "User Data")],
      ["Vivaldi", path.join(local, "Vivaldi", "User Data")],
      ["Chromium", path.join(local, "Chromium", "User Data")],
    ];
  }
  const lin = path.join(h, ".config");
  return [
    ["Chrome", path.join(lin, "google-chrome")],
    ["Chromium", path.join(lin, "chromium")],
    ["Edge", path.join(lin, "microsoft-edge")],
    ["Brave", path.join(lin, "BraveSoftware", "Brave-Browser")],
    ["Vivaldi", path.join(lin, "vivaldi")],
    ["Opera", path.join(lin, "opera")],
  ];
}

function winRegKeys({ env = process.env } = {}) {
  const custom = readEnv("REG_ROOT", env);
  const root = custom && /^HKCU\\Software\\[A-Za-z0-9_-]{1,64}$/.test(custom) ? custom : "HKCU\\Software";
  const vendors = [
    `${root}\\Google\\Chrome\\NativeMessagingHosts`,
    `${root}\\Microsoft\\Edge\\NativeMessagingHosts`,
    `${root}\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts`,
    `${root}\\Vivaldi\\NativeMessagingHosts`,
    `${root}\\Chromium\\NativeMessagingHosts`,
  ];
  const out = [];
  for (const base of vendors) {
    out.push(`${base}\\${HOST_NAME}`);
    out.push(`${base}\\${LEGACY_HOST_NAME}`);
  }
  return out;
}

export function detectNativeHost({ home, platform = process.platform, env = process.env, fsMod = fs, exec = execFileSync } = {}) {
  if (platform === "win32") {
    const regExe = path.join(env.SystemRoot || "C:\\Windows", "System32", "reg.exe");
    for (const key of winRegKeys({ env })) {
      try {
        const out = exec(regExe, ["query", key, "/ve"], {
          encoding: "utf8",
          timeout: EXEC_TIMEOUT_MS,
          windowsHide: true,
          stdio: ["ignore", "pipe", "ignore"],
        });
        const m = /REG_(?:EXPAND_)?SZ\s+(.+)$/m.exec(String(out || ""));
        if (m) {
          const manifestPath = m[1].trim();
          // Confirm manifest path exists when ASCII; if localized OEM codepage mangled non-ASCII
          // path, registry key presence itself still proves registration.
          if (!manifestPath || fsMod.existsSync(manifestPath) || /\?/.test(manifestPath)) return true;
        }
      } catch {
        // Key absent or reg unavailable; continue checking other browsers.
      }
    }
    return false;
  }

  for (const [, base] of browserCandidates({ home, platform, env })) {
    for (const name of [HOST_NAME, LEGACY_HOST_NAME]) {
      const p = path.join(base, "NativeMessagingHosts", `${name}.json`);
      try {
        if (fsMod.existsSync(p)) return true;
      } catch {}
    }
  }
  return false;
}

function hasInstalledExtDir(extDir, fsMod) {
  try {
    const ents = fsMod.readdirSync(extDir, { withFileTypes: true });
    for (const e of ents) {
      if (!e.isDirectory() || e.name.startsWith(".")) continue;
      const verDir = path.join(extDir, e.name);
      if (fsMod.existsSync(path.join(verDir, "manifest.json")) || fsMod.existsSync(path.join(verDir, "sw.js"))) {
        return true;
      }
    }
  } catch {}
  return false;
}

export function detectExtensions({ home, platform = process.platform, env = process.env, fsMod = fs } = {}) {
  let storeExtensionDetected = false;
  let unpackedExtensionDetected = false;
  const profileDetails = [];

  for (const [browserName, base] of browserCandidates({ home, platform, env })) {
    try {
      if (!fsMod.existsSync(base)) continue;
    } catch {
      continue;
    }
    let entries;
    try {
      entries = fsMod.readdirSync(base);
    } catch {
      continue;
    }
    for (const name of entries) {
      const dir = path.join(base, name);
      try {
        if (
          !fsMod.existsSync(path.join(dir, "Preferences")) &&
          !fsMod.existsSync(path.join(dir, "Secure Preferences")) &&
          !fsMod.existsSync(path.join(dir, "Extensions"))
        ) {
          continue;
        }
      } catch {
        continue;
      }

      const foundByExtId = new Map();
      const ensureDetail = (extId) => {
        let detail = foundByExtId.get(extId);
        if (!detail) {
          detail = {
            browser: browserName,
            profile: name,
            extId,
            version: null,
            pendingVersion: null,
            delayInstallReason: null,
          };
          foundByExtId.set(extId, detail);
        }
        return detail;
      };

      if (hasInstalledExtDir(path.join(dir, "Extensions", STORE_EXT_ID), fsMod)) {
        storeExtensionDetected = true;
        ensureDetail(STORE_EXT_ID);
      }
      if (hasInstalledExtDir(path.join(dir, "Extensions", UNPACKED_EXT_ID), fsMod)) {
        unpackedExtensionDetected = true;
        ensureDetail(UNPACKED_EXT_ID);
      }

      for (const prefName of ["Secure Preferences", "Preferences"]) {
        const prefFile = path.join(dir, prefName);
        try {
          if (!fsMod.existsSync(prefFile)) continue;
          const st = fsMod.statSync(prefFile);
          // Skip abnormally huge preference files (>32 MB) to avoid blocking.
          if (st.size > 32 * 1024 * 1024) continue;
          const settings = JSON.parse(fsMod.readFileSync(prefFile, "utf8"))?.extensions?.settings;
          if (!settings || typeof settings !== "object") continue;
          for (const extId of [STORE_EXT_ID, UNPACKED_EXT_ID]) {
            const entry = settings[extId];
            if (!entry || typeof entry !== "object") continue;
            const hasMeta =
              entry.location != null ||
              !!entry.path ||
              !!entry.manifest ||
              !!entry.idle_install_info;
            if (!hasMeta) continue;
            const pathOk =
              !entry.path ||
              fsMod.existsSync(entry.path) ||
              fsMod.existsSync(path.join(dir, "Extensions", entry.path)) ||
              (!path.isAbsolute(entry.path) && !!(entry.manifest || entry.idle_install_info));
            if (!pathOk) continue;

            if (extId === STORE_EXT_ID) storeExtensionDetected = true;
            else unpackedExtensionDetected = true;

            const detail = ensureDetail(extId);
            if (detail.version == null && typeof entry.manifest?.version === "string") {
              detail.version = entry.manifest.version;
            }
            if (detail.pendingVersion == null && typeof entry.idle_install_info?.manifest?.version === "string") {
              detail.pendingVersion = entry.idle_install_info.manifest.version;
            }
            if (detail.delayInstallReason == null && typeof entry.idle_install_info?.delay_install_reason === "number") {
              detail.delayInstallReason = entry.idle_install_info.delay_install_reason;
            }
          }
        } catch {}
      }

      for (const detail of foundByExtId.values()) {
        profileDetails.push(detail);
      }
    }
  }

  return {
    extensionDetected: storeExtensionDetected || unpackedExtensionDetected,
    storeExtensionDetected,
    unpackedExtensionDetected,
    profileDetails,
  };
}

export function detectChromeRunning({ platform = process.platform, exec = execFileSync } = {}) {
  try {
    if (platform === "darwin") {
      const out = String(
        exec("/bin/ps", ["-Ao", "comm="], {
          encoding: "utf8",
          timeout: EXEC_TIMEOUT_MS,
          stdio: ["ignore", "pipe", "ignore"],
        }) || ""
      );
      const re = /(?:^|\/)(?:Google Chrome(?: Beta| Canary| Dev)?|Chromium|Microsoft Edge|Brave Browser|Vivaldi|Opera|Arc)$/i;
      return out.split(/\r?\n/).some((line) => re.test(line.trim()));
    }
    if (platform === "win32") {
      const out = String(
        exec("tasklist", ["/FO", "CSV", "/NH"], {
          encoding: "utf8",
          timeout: EXEC_TIMEOUT_MS,
          windowsHide: true,
          stdio: ["ignore", "pipe", "ignore"],
        }) || ""
      );
      return /"(?:chrome|msedge|brave|vivaldi|opera|chromium|arc)\.exe"/i.test(out);
    }
    const out = String(
      exec("ps", ["-eo", "comm="], {
        encoding: "utf8",
        timeout: EXEC_TIMEOUT_MS,
        stdio: ["ignore", "pipe", "ignore"],
      }) || ""
    );
    const re = /^(?:chrome|google-chrome|chromium|chromium-browser|msedge|microsoft-edge|brave|brave-browser|vivaldi|vivaldi-bin|opera)$/i;
    return out.split(/\r?\n/).some((line) => re.test(line.trim()));
  } catch {
    return null;
  }
}

function sanitizeLogText(text) {
  return String(text || "")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 <redacted>")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, "<jwt-redacted>")
    .replace(/\b(token|authorization|cookie|secret|api[-_]?key|password)\s*[:=]\s*(?:(?:Bearer|Basic)\s+)?[^\s,;]+/gi, "$1=<redacted>");
}

export function readSanitizedHostLogTail({ dataDir, fsMod = fs } = {}) {
  if (!dataDir) return null;
  const logFile = path.join(dataDir, "host.log");
  try {
    const st = fsMod.statSync(logFile);
    if (!st.isFile() || st.size === 0) return null;
    const readSize = Math.min(st.size, HOST_LOG_TAIL_BYTES);
    const buf = Buffer.alloc(readSize);
    const fd = fsMod.openSync(logFile, "r");
    try {
      fsMod.readSync(fd, buf, 0, readSize, st.size - readSize);
    } finally {
      fsMod.closeSync(fd);
    }
    const lines = buf
      .toString("utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(-HOST_LOG_MAX_LINES);
    if (!lines.length) return null;
    const joined = sanitizeLogText(lines.join("\n"));
    return joined.length > HOST_LOG_MAX_CHARS ? joined.slice(-HOST_LOG_MAX_CHARS) : joined;
  } catch {
    return null;
  }
}

export function diagnoseBridgeOffline({
  sockPath = null,
  dataDir = null,
  home = null,
  platform = process.platform,
  env = process.env,
  lang = undefined,
  socketPathTooLong = null,
  checkNativeHost = null,
  checkExtensions = null,
  checkChromeRunning = null,
  readHostLogTail = null,
} = {}) {
  const h = resolveHome(home, env);
  const resolvedDataDir = dataDir || path.join(h, ".stagefinch");
  const unpackedDir = path.join(h, ".stagefinch", "extension");
  const unpackedDisplay = platform === "win32" ? "%USERPROFILE%\\.stagefinch\\extension" : "~/.stagefinch/extension";
  const zh = isZh(lang, env);

  if (socketPathTooLong) {
    const targetPath = socketPathTooLong.sockPath || sockPath || "";
    const bytes = socketPathTooLong.bytes ?? Buffer.byteLength(targetPath);
    const maxBytes = socketPathTooLong.maxBytes ?? (platform === "darwin" ? 104 : 108);
    const nextSteps = zh
      ? [
          `为 MCP server 设置更短的 STAGEFINCH_SOCK 路径（当前 ${bytes} 字节，上限 ${maxBytes} 字节），例如 STAGEFINCH_SOCK=$HOME/.sf/s（不要使用 /tmp，令牌目录会跟随 socket 路径，禁止放在世界可写目录）。`,
          `如无终端权限，请告知用户在 MCP 客户端环境变量中设置 STAGEFINCH_SOCK=$HOME/.sf/s 后重连 MCP。`,
          `也可运行 \`${GUIDE_COMMAND}\` 查看完整配置指引。`,
        ]
      : [
          `Set STAGEFINCH_SOCK to a shorter path under $HOME (current: ${bytes} bytes, OS limit: ${maxBytes} bytes), e.g. STAGEFINCH_SOCK=$HOME/.sf/s (never use /tmp — the auth token directory follows the socket path and must not live in a world-writable directory).`,
          `If you have no terminal tool, ask the user to set STAGEFINCH_SOCK=$HOME/.sf/s in their MCP client env config and reload MCP.`,
          `Run \`${GUIDE_COMMAND}\` for the full setup guide.`,
        ];
    const message = zh
      ? `浏览器没连上（socket 路径过长：${bytes} 字节 > 上限 ${maxBytes} 字节，路径：${targetPath}）。` +
        `请设 STAGEFINCH_SOCK=$HOME/.sf/s（别用 /tmp——令牌目录跟着 socket 走，不能放进世界可写目录），然后重连 MCP。`
      : `Browser not connected (Unix socket path too long: ${bytes} bytes > ${maxBytes}-byte OS limit: ${targetPath}). ` +
        `Set STAGEFINCH_SOCK=$HOME/.sf/s (never /tmp — the auth token directory follows the socket) and reload MCP.`;
    return {
      connected: false,
      reason: "socket_path_too_long",
      nativeHostInstalled: false,
      extensionDetected: false,
      storeExtensionDetected: false,
      unpackedExtensionDetected: false,
      chromeRunning: null,
      storeUrl: STORE_URL,
      unpackedDir,
      installCommand: INSTALL_COMMAND,
      guideCommand: GUIDE_COMMAND,
      hostLogTail: null,
      nextSteps,
      message,
    };
  }

  const nativeHostInstalled = !!(checkNativeHost
    ? checkNativeHost({ home: h, platform, env })
    : detectNativeHost({ home: h, platform, env }));
  const extInfo = checkExtensions
    ? checkExtensions({ home: h, platform, env })
    : detectExtensions({ home: h, platform, env });
  const storeExtensionDetected = !!extInfo?.storeExtensionDetected;
  const unpackedExtensionDetected = !!extInfo?.unpackedExtensionDetected;
  const extensionDetected = !!(extInfo?.extensionDetected || storeExtensionDetected || unpackedExtensionDetected);
  const chromeRunning =
    nativeHostInstalled && extensionDetected
      ? checkChromeRunning
        ? checkChromeRunning({ platform, env })
        : detectChromeRunning({ platform })
      : null;

  let reason;
  if (!nativeHostInstalled) reason = "native_host_missing";
  else if (!extensionDetected) reason = "extension_missing";
  else if (chromeRunning === false) reason = "chrome_not_running";
  else reason = "extension_not_connected";

  const hostLogTail =
    reason === "extension_not_connected"
      ? readHostLogTail
        ? readHostLogTail({ dataDir: resolvedDataDir })
        : readSanitizedHostLogTail({ dataDir: resolvedDataDir })
      : null;

  let nextSteps;
  let message;

  if (reason === "native_host_missing") {
    const extStepZh = extensionDetected
      ? `Chrome 扩展已检测到；装完本机组件后无需重启 Chrome，扩展会在 30 秒内自动重连（或点工具栏 Stagefinch 图标 →「立即重连」）。`
      : `请用户在 Chrome 中一键安装扩展：${STORE_URL} （无法访问应用商店时，打开 chrome://extensions 开启开发者模式 →「加载已解压的扩展程序」→ 选择 ${unpackedDisplay}，确认 ID 为 ${UNPACKED_EXT_ID}）。无需重启 Chrome。`;
    const extStepEn = extensionDetected
      ? `The Stagefinch Chrome extension is already detected. After installing the native host, no Chrome restart is needed — it auto-reconnects within 30s (or click the Stagefinch toolbar icon -> "Reconnect").`
      : `Ask the user to install the Chrome extension (1 click): ${STORE_URL} (offline / restricted-network fallback: chrome://extensions -> enable Developer mode -> Load unpacked -> select ${unpackedDisplay}, verify ID ${UNPACKED_EXT_ID}). No Chrome restart needed.`;
    nextSteps = zh
      ? [
          `在终端运行 \`${INSTALL_COMMAND}\` 安装本机 Native Messaging 桥接组件（如果你没有终端工具，请让用户自己在终端运行该命令；若同时想自动注册本机所有 AI 客户端，可去掉 \`--no-agents\`）。`,
          extStepZh,
          `完整指引：运行 \`${GUIDE_COMMAND}\`；若无桌面 Chrome（如服务器/CI），改用环境变量 STAGEFINCH_LAUNCH=1 启动直连 CDP 模式。`,
        ]
      : [
          `Run \`${INSTALL_COMMAND}\` in a terminal to install the local Native Messaging bridge (if you have no terminal tool, ask the user to run that command in their terminal; drop \`--no-agents\` if they also want to auto-register other local AI clients).`,
          extStepEn,
          `Full setup guide: run \`${GUIDE_COMMAND}\`. If this machine has no desktop Chrome (headless/CI), start the server with STAGEFINCH_LAUNCH=1 for direct CDP mode.`,
        ];
    message = zh
      ? `浏览器没连上（本机 Native Messaging 桥接组件尚未安装）。` +
        `第 1 步：运行 \`${INSTALL_COMMAND}\`（若无终端工具，请用户自行在终端执行；完整指引可跑 \`${GUIDE_COMMAND}\`）。` +
        `第 2 步：${extStepZh}` +
        `装完后调用 browser_status 验证（无需重启 Chrome）。若无桌面 Chrome，可用 STAGEFINCH_LAUNCH=1 启动直连 CDP 模式。`
      : `Browser not connected (Native Messaging bridge is not installed yet). ` +
        `Step 1: run \`${INSTALL_COMMAND}\` (if you don't have a terminal tool, ask the user to run it; full guide: \`${GUIDE_COMMAND}\`). ` +
        `Step 2: ${extStepEn} ` +
        `Then retry browser_status (no Chrome restart needed). On machines without desktop Chrome, set STAGEFINCH_LAUNCH=1 for direct CDP mode.`;
  } else if (reason === "extension_missing") {
    nextSteps = zh
      ? [
          `本机桥接组件已安装，但未在 Chrome 配置文件中检测到 Stagefinch 扩展。`,
          `请用户在 Chrome 打开应用商店一键安装：${STORE_URL} 并固定到工具栏（无法访问商店时：chrome://extensions 开启开发者模式 → 加载已解压的扩展程序 → 选择 ${unpackedDisplay}，核对 ID ${UNPACKED_EXT_ID}）。`,
          `装完无需重启 Chrome——扩展会在 30 秒内自动连上（或点扩展图标 →「立即重连」），随后重调 browser_status 验证。`,
        ]
      : [
          `The local Native Messaging bridge is installed, but the Stagefinch Chrome extension was not detected in any Chromium browser profile.`,
          `Ask the user to install the extension (1 click): ${STORE_URL} and pin it to the toolbar (offline / restricted-network fallback: open chrome://extensions -> enable Developer mode -> Load unpacked -> select ${unpackedDisplay} and verify ID ${UNPACKED_EXT_ID}).`,
          `No Chrome restart needed — the extension connects automatically within 30s (or click the extension icon -> "Reconnect"), then retry browser_status.`,
        ];
    message = zh
      ? `浏览器没连上（本机桥接已就绪，但未检测到 Stagefinch Chrome 扩展）。` +
        `请用户在 Chrome 一键安装扩展：${STORE_URL}（无法访问应用商店时，在 chrome://extensions 开启开发者模式加载已解压目录 ${unpackedDisplay}，ID：${UNPACKED_EXT_ID}）。` +
        `无需重启 Chrome，安装后 30 秒内自动重连（或点工具栏图标 →「立即重连」）。`
      : `Browser not connected (local bridge is installed, but the Stagefinch Chrome extension is not installed). ` +
        `Ask the user to install it from Chrome Web Store: ${STORE_URL} (offline fallback: enable Developer mode in chrome://extensions and load unpacked ${unpackedDisplay}, ID: ${UNPACKED_EXT_ID}). ` +
        `No Chrome restart needed — it connects automatically within 30s (or click the toolbar icon -> "Reconnect").`;
  } else if (reason === "chrome_not_running") {
    nextSteps = zh
      ? [
          `本机桥接与 Stagefinch 扩展均已安装，但未检测到正在运行的桌面 Chrome（或 Edge/Brave/Arc/Vivaldi/Opera）。`,
          `请用户打开 Chrome；打开后扩展会自动连接（无需重启 AI 客户端），随后重调 browser_status 验证。`,
          `如果在无桌面浏览器的环境（终端/CI/服务器），改用 STAGEFINCH_LAUNCH=1 启动 server（直连 CDP，不需要扩展）。`,
        ]
      : [
          `Both the local bridge and Stagefinch extension are installed, but no running desktop Chrome (or Edge/Brave/Arc/Vivaldi/Opera) process was detected.`,
          `Ask the user to open Chrome — the extension connects automatically once Chrome starts (no AI client restart needed), then retry browser_status.`,
          `On headless/CI machines with no desktop Chrome, set STAGEFINCH_LAUNCH=1 to launch a managed direct-CDP browser.`,
        ];
    message = zh
      ? `浏览器没连上（本机桥接与扩展已安装，但 Chrome 当前未运行）。` +
        `请用户打开 Chrome，扩展会自动连上（无需重启 AI 客户端）；若无桌面 Chrome，可用 STAGEFINCH_LAUNCH=1 启动直连 CDP 模式。`
      : `Browser not connected (local bridge and extension are installed, but Chrome is not running). ` +
        `Ask the user to launch Chrome — it connects automatically (no AI client restart needed). For headless/CI environments, set STAGEFINCH_LAUNCH=1 for direct CDP mode.`;
  } else {
    const logHintZh = hostLogTail ? ` 最近 host.log：\n${hostLogTail}` : "";
    const logHintEn = hostLogTail ? ` Recent host.log:\n${hostLogTail}` : "";
    nextSteps = zh
      ? [
          `确认 chrome://extensions 里 Stagefinch 已启用（而非被禁用）。`,
          `点击浏览器工具栏上的 Stagefinch 图标 →「立即重连」，并查看弹窗里显示的断开原因（无需重启 Chrome 或 AI 客户端；正常也会在 30 秒内自动重连）。`,
          `若仍连不上，在终端运行 \`${INSTALL_COMMAND}\` 或 \`${GUIDE_COMMAND}\` 修复（无终端工具时请用户执行）。`,
        ]
      : [
          `Confirm Stagefinch is enabled in chrome://extensions.`,
          `Click the Stagefinch toolbar icon -> "Reconnect" and check the disconnect reason shown in the popup (no Chrome or AI client restart needed; auto-reconnect also runs within 30s).`,
          `If it still fails, run \`${INSTALL_COMMAND}\` or \`${GUIDE_COMMAND}\` to repair (or ask the user to run it if you have no terminal tool).`,
        ];
    message = zh
      ? `浏览器没连上（本机桥接与扩展已检测到且浏览器在运行，但扩展尚未连入）。` +
        `请检查：① chrome://extensions 里 Stagefinch 是否已启用 ② 点工具栏 Stagefinch 图标 →「立即重连」并查看弹窗里的断开原因（无需重启 Chrome 或 AI 客户端）。` +
        `如需修复或重装，运行 \`${INSTALL_COMMAND}\`（或 \`${GUIDE_COMMAND}\`）。若无桌面 Chrome，可用 STAGEFINCH_LAUNCH=1 启动直连 CDP 模式。${logHintZh}`
      : `Browser not connected (local bridge and extension are detected and browser is running, but the extension has not connected yet). ` +
        `Check: (1) Stagefinch is enabled in chrome://extensions; (2) click the Stagefinch toolbar icon -> "Reconnect" and inspect the popup status (no Chrome or AI client restart needed). ` +
        `To repair, run \`${INSTALL_COMMAND}\` (or \`${GUIDE_COMMAND}\`). For headless/CI machines, set STAGEFINCH_LAUNCH=1 for direct CDP mode.${logHintEn}`;
  }

  return {
    connected: false,
    reason,
    nativeHostInstalled,
    extensionDetected,
    storeExtensionDetected,
    unpackedExtensionDetected,
    chromeRunning,
    storeUrl: STORE_URL,
    unpackedDir,
    installCommand: INSTALL_COMMAND,
    guideCommand: GUIDE_COMMAND,
    hostLogTail,
    nextSteps,
    message,
  };
}
