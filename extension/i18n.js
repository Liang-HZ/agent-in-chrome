// Shared zero-dependency ZH/EN i18n helper for Stagefinch extension pages
// (welcome.html, popup.html, about.html, agent-window.html).
// Classic MV3 script — no inline scripts, pure textContent/DOM attributes.

(() => {
  const STORAGE_KEY = "stagefinch_lang";
  const INSTALL_CMD = "npx -y stagefinch@latest install";
  const AGENT_PROMPT = {
    zh: "帮我安装 Stagefinch：执行 `npx -y stagefinch@latest guide`（若无终端则读取 https://stagefinch.dev/agent-install.md 或 https://raw.githubusercontent.com/Liang-HZ/stagefinch/main/AGENT_INSTALL.md ），按指引完成安装。",
    en: "Install Stagefinch for me: run `npx -y stagefinch@latest guide` (or if you have no terminal, read https://stagefinch.dev/agent-install.md or https://raw.githubusercontent.com/Liang-HZ/stagefinch/main/AGENT_INSTALL.md) and follow it.",
  };

  function detectLang() {
    const raw = (typeof navigator !== "undefined" && navigator.language) || "";
    return /^zh\b/i.test(raw) ? "zh" : "en";
  }

  function normLang(v) {
    if (v === "zh" || v === "en") return v;
    if (typeof v === "string" && /^zh\b/i.test(v)) return "zh";
    if (typeof v === "string" && /^en\b/i.test(v)) return "en";
    return null;
  }

  let current = detectLang();
  const listeners = new Set();

  function notify() {
    for (const fn of [...listeners]) {
      try {
        fn(current);
      } catch {}
    }
  }

  function setLang(next, { persist = true } = {}) {
    const clean = normLang(next);
    if (!clean) return current;
    const changed = clean !== current;
    current = clean;
    if (persist) {
      try {
        chrome?.storage?.local?.set?.({ [STORAGE_KEY]: clean });
      } catch {}
    }
    if (changed) notify();
    return current;
  }

  function toggleLang() {
    return setLang(current === "zh" ? "en" : "zh");
  }

  function getLang() {
    return current;
  }

  function isZh() {
    return current === "zh";
  }

  function t(zh, en) {
    return current === "zh" ? zh : en;
  }

  function agentPrompt(lang = current) {
    return lang === "zh" ? AGENT_PROMPT.zh : AGENT_PROMPT.en;
  }

  function statusText(s, lang = current) {
    const zh = lang === "zh";
    if (s && s.connected) return zh ? "已连接 agent" : "Connected to agent";
    if (s && s.nativeInstalled) return zh ? "本机桥接就绪（等待 AI 客户端）" : "Bridge ready (waiting for AI client)";
    return zh ? "未连接（agent 未运行或链路未通）" : "Disconnected (agent not running or bridge offline)";
  }

  function explainDisconnect(d, lang = current) {
    const zh = lang === "zh";
    if (!d || typeof d !== "object") {
      return {
        why: zh ? "未连接到本机桥接组件" : "Local bridge not connected",
        fix: zh
          ? `在终端运行 ${INSTALL_CMD} 安装本机组件，或复制下方指令交给你的 AI Agent 自动安装。无需重启 Chrome。`
          : `Run ${INSTALL_CMD} in your terminal, or copy the prompt below for your AI agent. No Chrome restart needed.`,
      };
    }
    const id = d.myId || (typeof chrome !== "undefined" && chrome?.runtime?.id) || (zh ? "(未知)" : "(unknown)");
    switch (d.code) {
      case "not-found":
        return {
          why: zh ? "找不到 native host 配置" : "Local native host not installed",
          fix: zh
            ? `在终端运行 ${INSTALL_CMD} 安装本机组件，或把下方指令发给你的 AI Agent 自动安装（git 克隆用户跑 node scripts/install.mjs）。无需重启 Chrome——装完 30 秒内自动重连，点「立即重连」即时生效。`
            : `Run ${INSTALL_CMD} in your terminal, or send the prompt below to your AI agent (git checkout users: node scripts/install.mjs). No Chrome restart needed — reconnects automatically within 30s, or click Reconnect.`,
        };
      case "forbidden":
        return {
          why: zh
            ? `host 配置里的扩展 ID 与本扩展不匹配（本扩展的实际 ID：${id}）`
            : `Native host allowed_origins does not match this extension ID (${id})`,
          fix: zh
            ? `运行 ${INSTALL_CMD} 重装（会自动写入商店版与本地版扩展 ID）；装完无需重启 Chrome，扩展 30 秒内自动重连。若仍不匹配，请将上方实际 ID 反馈至 https://github.com/Liang-HZ/stagefinch/issues`
            : `Run ${INSTALL_CMD} to re-register the native host with all official extension IDs. No Chrome restart needed — reconnects automatically within 30s. If it still fails, report the ID above at https://github.com/Liang-HZ/stagefinch/issues`,
        };
      case "exited":
        return {
          why: zh ? "native host 启动后立刻退出了" : "Native host exited immediately on startup",
          fix: zh
            ? `请查看 ~/.stagefinch/host.log；常见原因是启动脚本里的 node 路径失效，运行 ${INSTALL_CMD} 重装即可修复。`
            : `Check ~/.stagefinch/host.log. Usually caused by a stale Node.js path in the launcher — run ${INSTALL_CMD} to repair it.`,
        };
      case "closed":
        return {
          why: zh ? "连接已断开" : "Bridge disconnected",
          fix: zh
            ? "agent 没在跑就属正常；否则点上方的「立即重连」。"
            : "Normal if no AI client is running; otherwise click Reconnect above.",
        };
      default:
        return {
          why: zh ? (d.why || "连接失败") : "Bridge connection failed",
          fix: zh
            ? (d.fix || `请查看 ~/.stagefinch/host.log，或运行 ${INSTALL_CMD} 重装。`)
            : `Check ~/.stagefinch/host.log, or run ${INSTALL_CMD} to repair.`,
        };
    }
  }

  function applyDom(root = typeof document !== "undefined" ? document : null) {
    if (!root || typeof root.querySelectorAll !== "function") return;
    const isZ = current === "zh";
    if (root.documentElement) root.documentElement.lang = isZ ? "zh-CN" : "en";
    const titleEl = root.querySelector && root.querySelector("title[data-zh][data-en]");
    if (titleEl && typeof root.title === "string") {
      root.title = isZ ? titleEl.getAttribute("data-zh") : titleEl.getAttribute("data-en");
    }
    for (const el of root.querySelectorAll("[data-zh][data-en]")) {
      if (el.tagName === "TITLE") continue;
      el.textContent = isZ ? el.getAttribute("data-zh") : el.getAttribute("data-en");
    }
    for (const el of root.querySelectorAll("[data-title-zh][data-title-en]")) {
      el.title = isZ ? el.getAttribute("data-title-zh") : el.getAttribute("data-title-en");
    }
    for (const el of root.querySelectorAll("[data-aria-zh][data-aria-en]")) {
      el.setAttribute("aria-label", isZ ? el.getAttribute("data-aria-zh") : el.getAttribute("data-aria-en"));
    }
    for (const el of root.querySelectorAll("[data-ph-zh][data-ph-en]")) {
      el.placeholder = isZ ? el.getAttribute("data-ph-zh") : el.getAttribute("data-ph-en");
    }
    for (const el of root.querySelectorAll("[data-href-zh][data-href-en]")) {
      el.href = isZ ? el.getAttribute("data-href-zh") : el.getAttribute("data-href-en");
    }
  }

  let storageWired = false;
  function wireStorage() {
    if (storageWired) return;
    storageWired = true;
    try {
      chrome?.storage?.onChanged?.addListener?.((changes, area) => {
        if (area !== "local" || !changes || !(STORAGE_KEY in changes)) return;
        const clean = normLang(changes[STORAGE_KEY]?.newValue);
        if (clean && clean !== current) {
          current = clean;
          notify();
        }
      });
    } catch {}
  }

  function init(onChange) {
    wireStorage();
    if (typeof onChange === "function") listeners.add(onChange);
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      if (typeof onChange === "function") {
        try {
          onChange(current);
        } catch {}
      }
    };
    try {
      const p = chrome?.storage?.local?.get?.(STORAGE_KEY);
      if (p && typeof p.then === "function") {
        p.then((res) => {
          const saved = normLang(res?.[STORAGE_KEY]);
          if (saved && saved !== current) {
            current = saved;
            notify();
          } else {
            finish();
          }
        }).catch(finish);
        return current;
      }
    } catch {}
    finish();
    return current;
  }

  const api = {
    STORAGE_KEY,
    INSTALL_CMD,
    AGENT_PROMPT,
    detectLang,
    getLang,
    isZh,
    setLang,
    toggleLang,
    t,
    agentPrompt,
    statusText,
    explainDisconnect,
    applyDom,
    init,
  };

  if (typeof window !== "undefined") {
    window.stagefinchI18n = api;
  }
  if (typeof globalThis !== "undefined") {
    globalThis.stagefinchI18n = api;
  }

  // Declarative pages (e.g. agent-window.html) opt in via <body data-i18n-auto="1">
  const autoBoot = () => {
    if (typeof document === "undefined") return;
    if (document.body?.getAttribute?.("data-i18n-auto") !== "1") return;
    const render = () => applyDom(document);
    const btn = document.getElementById("langToggle");
    if (btn) btn.addEventListener("click", () => toggleLang());
    init(render);
    render();
  };
  if (typeof document !== "undefined") {
    if (document.readyState === "loading") {
      document.addEventListener?.("DOMContentLoaded", autoBoot);
    } else {
      autoBoot();
    }
  }
})();
