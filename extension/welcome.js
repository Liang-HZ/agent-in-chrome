// 欢迎页脚本：中英双语切换、两个一键复制按钮，以及每 2 秒轮询扩展连接状态。
// MV3 扩展页禁内联脚本，全文只用 textContent，不碰 innerHTML。

const AGENT_INSTALL_URL = "https://raw.githubusercontent.com/Liang-HZ/agent-in-chrome/main/AGENT_INSTALL.md";
const INSTALL_CMD = "npx @liang-hz/agent-in-chrome@latest install";

const COPY_TEXT = {
  zh: {
    pageTitle: "Agent in Chrome — 还差一步",
    toggle: "English",
    title: "扩展装好了，还差本机那一半",
    lead: "Agent in Chrome 分两半：你刚装好的 Chrome 扩展 + 本机桥接组件（把 AI Agent 和当前 Chrome 直接连通，数据全程不出本机）。选下面任意一种方式，30 秒内即可连上，不用重启 Chrome。",
    statusOk: "已连上本机组件！现在可以在你的 AI Agent 里说「列一下我打开的标签页」开始使用。",
    statusWait: "等待本机组件连接… 跑完下面命令后 30 秒内自动连上",
    reconnect: "立即重连",
    agentTitle: "方式一：交给你的 AI Agent 自动完成",
    agentTag: "推荐",
    agentPrompt: `帮我安装 Agent in Chrome，按 ${AGENT_INSTALL_URL} 执行`,
    agentHint: "直接粘贴给 Claude Code、Cursor、Windsurf、Codex、Antigravity、Gemini CLI、Trae、WorkBuddy 等任意客户端，它会替你跑完安装并自动配置 MCP 与 Skill。",
    cliTitle: "方式二：自己在终端跑一行（需要 Node.js 18+）",
    cliHint: "写入本机 native host 清单并自动注册本机已安装的 AI 客户端（改前自动备份、全部可逆）。装完顺手点地址栏右侧拼图图标 🧩 把 Agent in Chrome 钉到工具栏。",
    verifyHint: "验证：在你的 Agent 里重连 MCP（如 /mcp），说「列一下我打开的标签页」，能列出真实标签页就说明整条链路通了。",
    copy: "复制",
    copied: "已复制",
    manualCopy: "请手动复制",
    linkHome: "官网文档",
    linkAbout: "属性与本机位置",
  },
  en: {
    pageTitle: "Agent in Chrome — One Step Left",
    toggle: "中文",
    title: "Extension installed — one local step left",
    lead: "Agent in Chrome has two local halves: this Chrome extension + a local bridge (connects your AI agents directly to your signed-in Chrome, zero cloud relay). Pick either option below — no Chrome restart needed.",
    statusOk: 'Connected to local bridge! Ask your AI agent: "List my open tabs" to verify.',
    statusWait: "Waiting for local bridge… Connects automatically within 30s after running install",
    reconnect: "Reconnect",
    agentTitle: "Option 1: Let your AI agent install it",
    agentTag: "Recommended",
    agentPrompt: `Install Agent in Chrome for me by following ${AGENT_INSTALL_URL}`,
    agentHint: "Paste this into Claude Code, Cursor, Windsurf, Codex, Antigravity, Gemini CLI, Trae, or any MCP agent. It installs the local bridge, registers MCP, and links the skill automatically.",
    cliTitle: "Option 2: Run one command in your terminal (Node.js 18+)",
    cliHint: "Installs the native host manifest and registers detected AI clients (auto-backed up, fully reversible). Pin Agent in Chrome from the toolbar puzzle icon 🧩 for quick access.",
    verifyHint: 'Verify: reconnect MCP in your agent (e.g. /mcp), then ask "List my open tabs".',
    copy: "Copy",
    copied: "Copied",
    manualCopy: "Copy manually",
    linkHome: "Docs",
    linkAbout: "About & paths",
  },
};

let lang = /^zh\b/i.test(navigator.language || "") ? "zh" : "en";
let connected = false;

const $ = (id) => document.getElementById(id);

function renderLang() {
  const t = COPY_TEXT[lang];
  document.title = t.pageTitle;
  $("langToggle").textContent = t.toggle;
  $("title").textContent = t.title;
  $("lead").textContent = t.lead;
  $("agentTitle").textContent = t.agentTitle;
  $("agentTag").textContent = t.agentTag;
  $("agentline").textContent = t.agentPrompt;
  $("agentHint").textContent = t.agentHint;
  $("cliTitle").textContent = t.cliTitle;
  $("cmd").textContent = INSTALL_CMD;
  $("cliHint").textContent = t.cliHint;
  $("verifyHint").textContent = t.verifyHint;
  $("copy").textContent = t.copy;
  $("copy2").textContent = t.copy;
  $("reconnectBtn").textContent = t.reconnect;
  $("linkHome").textContent = t.linkHome;
  $("linkAbout").textContent = t.linkAbout;
  renderStatus();
}

function renderStatus() {
  const t = COPY_TEXT[lang];
  const banner = $("banner");
  banner.className = "banner " + (connected ? "ok" : "wait");
  $("statusText").textContent = connected ? t.statusOk : t.statusWait;
  $("reconnectBtn").hidden = connected;
}

$("langToggle").addEventListener("click", () => {
  lang = lang === "zh" ? "en" : "zh";
  renderLang();
});

for (const [btnId, srcId] of [
  ["copy", "cmd"],
  ["copy2", "agentline"],
]) {
  const btn = $(btnId);
  btn.addEventListener("click", async () => {
    const t = COPY_TEXT[lang];
    try {
      await navigator.clipboard.writeText($(srcId).textContent);
      btn.textContent = t.copied;
      setTimeout(() => (btn.textContent = COPY_TEXT[lang].copy), 1500);
    } catch {
      btn.textContent = t.manualCopy;
    }
  });
}

function pollStatus() {
  if (!chrome?.runtime?.sendMessage) return;
  chrome.runtime.sendMessage({ type: "popup-status" }, (s) => {
    if (chrome.runtime.lastError) return;
    connected = !!(s && s.connected);
    renderStatus();
  });
}

$("reconnectBtn").addEventListener("click", () => {
  if (!chrome?.runtime?.sendMessage) return;
  chrome.runtime.sendMessage({ type: "popup-reconnect" }, () => setTimeout(pollStatus, 300));
});

renderLang();
pollStatus();
setInterval(pollStatus, 2000);
