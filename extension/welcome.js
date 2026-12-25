// 欢迎页交互向导：3 步渐进引导 + 真实状态自动推进（固定工具栏 → 连通本机桥接 → 执行首个指令）。
// MV3 严格合规：无内联脚本，全部文案经 textContent 写入，不触碰 innerHTML。

const SF_I18N = window.stagefinchI18n;
const INSTALL_CMD = SF_I18N?.INSTALL_CMD || "npx -y stagefinch@latest install";
const AGENT_PROMPT_ZH =
  SF_I18N?.AGENT_PROMPT?.zh ||
  "帮我安装 Stagefinch：执行 `npx -y stagefinch@latest guide`（若无终端则读取 https://stagefinch.dev/agent-install.md 或 https://raw.githubusercontent.com/Liang-HZ/stagefinch/main/AGENT_INSTALL.md ），按指引完成安装。";
const AGENT_PROMPT_EN =
  SF_I18N?.AGENT_PROMPT?.en ||
  "Install Stagefinch for me: run `npx -y stagefinch@latest guide` (or if you have no terminal, read https://stagefinch.dev/agent-install.md or https://raw.githubusercontent.com/Liang-HZ/stagefinch/main/AGENT_INSTALL.md) and follow it.";

const I18N = {
  zh: {
    pageTitle: "Stagefinch — 快速引导",
    toggle: "English",
    beacon: "点这里 🧩 固定到工具栏",
    nav1: "固定图标",
    nav2: "连接本机",
    nav3: "开始使用",
    s1Eyebrow: "STEP 1 OF 3 · 10 秒完成",
    s1Title: "把 Stagefinch 固定到工具栏",
    s1Desc:
      "固定后随时能一眼看清哪个 AI 在操作浏览器，或一键收回控制权。点击 Chrome 右上角的拼图图标，再点图钉即可自动进入下一步。",
    pinLabel: "固定",
    pinWaiting: "等待你点击右上角拼图图标并固定… 固定后自动进入下一步",
    pinDone: "已固定到工具栏！正在进入下一步…",
    s1FootNote: "纯本地开源 · 零云端中转 · 零遥测",
    skipPin: "先跳过，去下一步 →",

    s2Eyebrow: "STEP 2 OF 3 · 30 秒完成",
    s2Title: "连通你本机的 AI 客户端",
    s2Desc:
      "浏览器扩展无法直接读写本机文件系统，只需再装极轻量的本机桥接组件（全程不出本机，不用重启 Chrome）。连上后将自动跳到最后一步。",
    tabAgent: "交给 AI Agent 自动装",
    tabRec: "推荐",
    tabCli: "终端一行命令",
    agentCmd: AGENT_PROMPT_ZH,
    agentHint:
      "直接发给 Claude Code、Cursor、Windsurf、Codex、Antigravity、Gemini CLI、Trae、WorkBuddy 等任意客户端，它会自动跑完安装、注册 MCP 并配置 Skill。",
    cliHint:
      "需要 Node.js 18+。自动写入 native host、注册本机已装的 19 家客户端并同步 Skill（改前自动备份、全部可逆）。",
    bridgeWaiting: "正在监听本机桥接… 安装完成并重连 MCP 后自动进入下一步",
    bridgeNativeReady: "本机组件已安装！请在 AI 客户端里重连 MCP（如 /mcp），连上后自动进入下一步",
    bridgeConnected: "已连上本机 AI 客户端！正在进入下一步…",
    reconnect: "立即重连",
    backTo1: "← 上一步",
    skipConnect: "先看使用示例 →",

    s3Eyebrow: "STEP 3 OF 3 · 开箱即用",
    s3Title: "已就绪，试试发出第一条指令",
    s3TitleDone: "首个指令已跑通，开始自由使用吧",
    s3Desc:
      "你的真实 Chrome 已和本机 AI 客户端双向打通。复制下面任意一句发给你的 AI Agent，马上体验驱动已登录浏览器的威力。",
    readyConnected: "已连上本机桥接 · 等待你的第一条指令",
    readyWait: "本机桥接暂未连入 · 装完并重连 MCP 后即可直接发下面指令",
    readyFirstCall: "已感应到你的 AI Agent 成功执行了首次浏览器调用！你已经完全掌握 Stagefinch。",
    p1k: "标签页整理",
    p1: "列出我当前 Chrome 打开的所有标签页，按主题帮我分组总结",
    p2k: "报错与请求排查",
    p2: "检查我当前页面有没有控制台报错或失败的网络请求，并分析原因",
    p3k: "抓包导出 cURL",
    p3: "监听接下来这个页面的接口请求，把核心 API 导出成可重放的 curl 命令",
    s3Hint: "若客户端里还没出现 browser_* 工具，在客户端里重连一次 MCP（如 Claude Code 输入 /mcp）即可，无需重启 Chrome。",
    backTo2: "← 查看安装命令",
    openAbout: "查看本机位置与隐私透明页 ↗",

    copy: "复制",
    copied: "已复制",
    manualCopy: "手动复制",
    linkHome: "官网文档",
    linkHomeHref: "https://stagefinch.dev",
    linkAbout: "隐私与本机位置",
  },
  en: {
    pageTitle: "Stagefinch — Quick Setup",
    toggle: "中文",
    beacon: "Click 🧩 here to pin",
    nav1: "Pin",
    nav2: "Connect",
    nav3: "Try it",
    s1Eyebrow: "STEP 1 OF 3 · 10 SECONDS",
    s1Title: "Pin Stagefinch to your toolbar",
    s1Desc:
      "Pinning lets you see active AI sessions at a glance and reclaim any tab in one click. Open Chrome's Extensions icon in the top-right corner and click Pin — we'll advance automatically.",
    pinLabel: "Pin",
    pinWaiting: "Waiting for you to pin Stagefinch… advances automatically once pinned",
    pinDone: "Pinned to toolbar! Moving to the next step…",
    s1FootNote: "100% local · Open source · Zero telemetry",
    skipPin: "Skip for now →",

    s2Eyebrow: "STEP 2 OF 3 · 30 SECONDS",
    s2Title: "Connect your local AI client",
    s2Desc:
      "Browser extensions cannot touch local files, so install the tiny local MCP bridge once (no cloud relay, no Chrome restart). This page advances automatically the moment it connects.",
    tabAgent: "Let your AI agent install it",
    tabRec: "Recommended",
    tabCli: "1-line terminal command",
    agentCmd: AGENT_PROMPT_EN,
    agentHint:
      "Paste into Claude Code, Cursor, Windsurf, Codex, Antigravity, Gemini CLI, Trae, or any MCP agent. It installs the bridge, registers MCP, and links the skill automatically.",
    cliHint:
      "Requires Node.js 18+. Writes the native host manifest, auto-configures up to 19 AI clients, and links skills (auto-backed up, fully reversible).",
    bridgeWaiting: "Listening for local bridge… advances automatically once connected",
    bridgeNativeReady: "Local bridge installed! Reload MCP in your AI client (e.g. /mcp) to connect",
    bridgeConnected: "Connected to your AI client! Moving to the final step…",
    reconnect: "Reconnect",
    backTo1: "← Back",
    skipConnect: "Preview starter prompts →",

    s3Eyebrow: "STEP 3 OF 3 · READY TO USE",
    s3Title: "All set — run your first prompt",
    s3TitleDone: "First task complete — you're all set!",
    s3Desc:
      "Your signed-in Chrome is now bridged locally to your AI agent. Copy any prompt below to see it in action right away.",
    readyConnected: "Bridge connected · waiting for your first AI command",
    readyWait: "Bridge not connected yet · finish Step 2 & reload MCP, then try any prompt below",
    readyFirstCall: "Your AI agent just ran its first browser tool call! Everything is working smoothly.",
    p1k: "Organize Tabs",
    p1: "List all my open Chrome tabs and summarize them by topic",
    p2k: "Debug Current Page",
    p2: "Check the console errors and failed network requests on my current page and explain why",
    p3k: "Capture API as cURL",
    p3: "Capture the next API request on this page and export it as a runnable cURL command",
    s3Hint: "If browser_* tools haven't appeared yet, reload MCP in your client (e.g. /mcp in Claude Code) — no Chrome restart needed.",
    backTo2: "← View install command",
    openAbout: "Inspect local files & privacy ↗",

    copy: "Copy",
    copied: "Copied",
    manualCopy: "Copy manually",
    linkHome: "Docs",
    linkHomeHref: "https://stagefinch.dev/en/",
    linkAbout: "Privacy & local paths",
  },
};

const state = {
  lang: SF_I18N ? SF_I18N.getLang() : /^zh\b/i.test(navigator.language || "") ? "zh" : "en",
  step: 1,
  mode: "agent", // "agent" | "cli"
  pinned: false,
  nativeInstalled: false,
  connected: false,
  sawCall: false,
  initializedStep: false,
  userNavigated: false,
};

let advanceTimer = null;
const $ = (id) => document.getElementById(id);

function scheduleAdvance(targetStep, delayMs = 650) {
  if (advanceTimer) return;
  advanceTimer = setTimeout(() => {
    advanceTimer = null;
    if (state.step < targetStep) {
      state.step = targetStep;
      render();
    }
  }, delayMs);
}

function goStep(n, manual = true) {
  if (advanceTimer) {
    clearTimeout(advanceTimer);
    advanceTimer = null;
  }
  if (manual) state.userNavigated = true;
  state.step = n;
  render();
}

function renderNav() {
  const t = I18N[state.lang];
  const done1 = state.pinned || state.connected;
  const done2 = state.connected;
  const done3 = state.sawCall;

  const setPill = (num, label, isDone) => {
    const el = $(`nav${num}`);
    const dot = $(`dot${num}`);
    const active = state.step === num;
    el.className = "step-pill" + (active ? " active" : "") + (isDone ? " done" : "");
    dot.textContent = isDone ? "✓" : String(num);
    $(`nav${num}Label`).textContent = label;
  };
  setPill(1, t.nav1, done1);
  setPill(2, t.nav2, done2);
  setPill(3, t.nav3, done3);
}

function render() {
  const t = I18N[state.lang];
  document.title = t.pageTitle;
  $("langToggle").textContent = t.toggle;
  $("beaconText").textContent = t.beacon;
  $("pinBeacon").hidden = !(state.step === 1 && !state.pinned);

  $("step1").hidden = state.step !== 1;
  $("step2").hidden = state.step !== 2;
  $("step3").hidden = state.step !== 3;
  renderNav();

  // Step 1
  $("s1Eyebrow").textContent = t.s1Eyebrow;
  $("s1Title").textContent = t.s1Title;
  $("s1Desc").textContent = t.s1Desc;
  $("pinLabel").textContent = t.pinLabel;
  $("pinStatus").className = "live-bar " + (state.pinned ? "ok" : "info");
  $("pinDot").className = "dot" + (state.pinned ? "" : " pulse");
  $("pinStatusText").textContent = state.pinned ? t.pinDone : t.pinWaiting;
  $("s1FootNote").textContent = t.s1FootNote;
  $("skipPin").textContent = t.skipPin;

  // Step 2
  $("s2Eyebrow").textContent = t.s2Eyebrow;
  $("s2Title").textContent = t.s2Title;
  $("s2Desc").textContent = t.s2Desc;
  $("tabAgentLabel").textContent = t.tabAgent;
  $("tabAgentRec").textContent = t.tabRec;
  $("tabCliLabel").textContent = t.tabCli;
  $("tabAgent").className = "seg-btn" + (state.mode === "agent" ? " active" : "");
  $("tabAgent").setAttribute("aria-selected", String(state.mode === "agent"));
  $("tabCli").className = "seg-btn" + (state.mode === "cli" ? " active" : "");
  $("tabCli").setAttribute("aria-selected", String(state.mode === "cli"));
  $("paneAgent").hidden = state.mode !== "agent";
  $("paneCli").hidden = state.mode !== "cli";
  $("agentCmd").textContent = t.agentCmd;
  $("agentHint").textContent = t.agentHint;
  $("cliCmd").textContent = INSTALL_CMD;
  $("cliHint").textContent = t.cliHint;
  $("reconnectBtn").textContent = t.reconnect;
  $("reconnectBtn").hidden = state.connected;
  $("backTo1").textContent = t.backTo1;
  $("skipConnect").textContent = t.skipConnect;

  if (state.connected) {
    $("bridgeStatus").className = "live-bar ok";
    $("bridgeDot").className = "dot";
    $("bridgeStatusText").textContent = t.bridgeConnected;
  } else if (state.nativeInstalled) {
    $("bridgeStatus").className = "live-bar info";
    $("bridgeDot").className = "dot pulse";
    $("bridgeStatusText").textContent = t.bridgeNativeReady;
  } else {
    $("bridgeStatus").className = "live-bar wait";
    $("bridgeDot").className = "dot pulse";
    $("bridgeStatusText").textContent = t.bridgeWaiting;
  }

  // Step 3
  $("s3Eyebrow").textContent = t.s3Eyebrow;
  $("s3Title").textContent = state.sawCall ? t.s3TitleDone : t.s3Title;
  $("s3Desc").textContent = t.s3Desc;
  $("p1k").textContent = t.p1k;
  $("p1").textContent = t.p1;
  $("p2k").textContent = t.p2k;
  $("p2").textContent = t.p2;
  $("p3k").textContent = t.p3k;
  $("p3").textContent = t.p3;
  $("s3Hint").textContent = t.s3Hint;
  $("backTo2").textContent = t.backTo2;
  $("openAbout").textContent = t.openAbout;

  if (state.sawCall) {
    $("readyStatus").className = "live-bar ok";
    $("readyDot").className = "dot";
    $("readyStatusText").textContent = t.readyFirstCall;
  } else if (state.connected) {
    $("readyStatus").className = "live-bar ok";
    $("readyDot").className = "dot pulse";
    $("readyStatusText").textContent = t.readyConnected;
  } else {
    $("readyStatus").className = "live-bar wait";
    $("readyDot").className = "dot pulse";
    $("readyStatusText").textContent = t.readyWait;
  }

  for (const id of ["copyAgent", "copyCli", "copyP1", "copyP2", "copyP3"]) {
    const el = $(id);
    if (!el.dataset.copied) el.textContent = t.copy;
  }
  $("linkHome").textContent = t.linkHome;
  $("linkHome").href = t.linkHomeHref;
  $("linkAbout").textContent = t.linkAbout;
}

function bindCopy(btnId, srcId) {
  const btn = $(btnId);
  btn.addEventListener("click", async () => {
    const t = I18N[state.lang];
    try {
      await navigator.clipboard.writeText($(srcId).textContent);
      btn.dataset.copied = "1";
      btn.classList.add("copied");
      btn.textContent = t.copied;
      setTimeout(() => {
        delete btn.dataset.copied;
        btn.classList.remove("copied");
        btn.textContent = I18N[state.lang].copy;
      }, 1500);
    } catch {
      btn.textContent = t.manualCopy;
    }
  });
}

bindCopy("copyAgent", "agentCmd");
bindCopy("copyCli", "cliCmd");
bindCopy("copyP1", "p1");
bindCopy("copyP2", "p2");
bindCopy("copyP3", "p3");

$("langToggle").addEventListener("click", () => {
  if (SF_I18N) {
    state.lang = SF_I18N.toggleLang();
  } else {
    state.lang = state.lang === "zh" ? "en" : "zh";
  }
  render();
});
$("nav1").addEventListener("click", () => goStep(1));
$("nav2").addEventListener("click", () => goStep(2));
$("nav3").addEventListener("click", () => goStep(3));
$("skipPin").addEventListener("click", () => goStep(2));
$("backTo1").addEventListener("click", () => goStep(1));
$("skipConnect").addEventListener("click", () => goStep(3));
$("backTo2").addEventListener("click", () => goStep(2));
$("tabAgent").addEventListener("click", () => {
  state.mode = "agent";
  render();
});
$("tabCli").addEventListener("click", () => {
  state.mode = "cli";
  render();
});
$("reconnectBtn").addEventListener("click", () => {
  if (!chrome?.runtime?.sendMessage) return;
  chrome.runtime.sendMessage({ type: "popup-reconnect" }, () => setTimeout(pollBridge, 300));
});

async function checkPinned() {
  if (!chrome?.action?.getUserSettings) return;
  try {
    const settings = await chrome.action.getUserSettings();
    const nowPinned = !!settings?.isOnToolbar;
    const becamePinned = !state.pinned && nowPinned;
    state.pinned = nowPinned;
    if (becamePinned && state.step === 1) {
      render();
      scheduleAdvance(state.connected ? 3 : 2, 600);
      return;
    }
    render();
  } catch {}
}

function pollBridge() {
  if (!chrome?.runtime?.sendMessage) return;
  const shouldDial = state.step === 2 && !state.connected && !state.nativeInstalled;
  chrome.runtime.sendMessage(shouldDial ? { type: "popup-status", dial: true } : { type: "popup-status" }, (s) => {
    if (chrome.runtime.lastError || !s) return;
    const prevConnected = state.connected;
    state.connected = !!s.connected;
    state.nativeInstalled = !!s.nativeInstalled || state.connected;
    state.sawCall = state.sawCall || !!s.sawCall;

    // 取消任何仍在排队的误跳定时器（例如瞬时连接波动）
    if (!state.connected && advanceTimer && state.step === 2) {
      clearTimeout(advanceTimer);
      advanceTimer = null;
    }

    // 首次打开引导页：如果用户已连接或已固定，自动落到最合适的当前步骤
    if (!state.initializedStep && !state.userNavigated) {
      state.initializedStep = true;
      if (state.connected) state.step = 3;
      else if (state.pinned) state.step = 2;
      render();
      return;
    }

    if (!prevConnected && state.connected && state.step === 2) {
      render();
      scheduleAdvance(3, 650);
      return;
    }
    render();
  });
}

// Chrome 130+ 原生实时事件：用户刚点下「固定」，毫秒级触发，不等轮询
if (chrome?.action?.onUserSettingsChanged?.addListener) {
  chrome.action.onUserSettingsChanged.addListener((settings) => {
    const nowPinned = !!settings?.isOnToolbar;
    const becamePinned = !state.pinned && nowPinned;
    state.pinned = nowPinned;
    if (becamePinned && state.step === 1) {
      render();
      scheduleAdvance(state.connected ? 3 : 2, 600);
    } else {
      render();
    }
  });
}

if (SF_I18N) {
  SF_I18N.init((lang) => {
    state.lang = lang;
    render();
  });
}
render();
checkPinned().then(pollBridge);
setInterval(checkPinned, 1000);
setInterval(pollBridge, 1500);
