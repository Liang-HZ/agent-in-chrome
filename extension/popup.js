/*
 * 扩展弹窗（popup.html）的脚本：显示与 agent 的连接状态、按会话列出 agent 正开着的
 * 标签页，并给出接管/交还、关页、解除全部托管、操作光标与独立窗口开关、工具档位、
 * 凭据借出授权这几个入口。支持中英双语（经 extension/i18n.js 持久化与同步）。
 * 数据一律经 chrome.runtime.sendMessage 向 service worker 要（popup-* 系列消息），
 * 弹窗自己不持有状态：状态 1.5s 轮询一轮，待授权列表 2s 一轮。
 */
const $ = (id) => document.getElementById(id);
const SF_I18N = window.stagefinchI18n;
const isZh = () => (SF_I18N ? SF_I18N.isZh() : /^zh\b/i.test((typeof navigator !== "undefined" && navigator.language) || ""));
const L = (zh, en) => (isZh() ? zh : en);

const INSTALL_CMD = SF_I18N?.INSTALL_CMD || "npx -y stagefinch@latest install";
const agentPromptText = () =>
  SF_I18N
    ? SF_I18N.agentPrompt()
    : L(
        "帮我安装 Stagefinch：执行 `npx -y stagefinch@latest guide`（若无终端则读取 https://stagefinch.dev/agent-install.md 或 https://raw.githubusercontent.com/Liang-HZ/stagefinch/main/AGENT_INSTALL.md ），按指引完成安装。",
        "Install Stagefinch for me: run `npx -y stagefinch@latest guide` (or if you have no terminal, read https://stagefinch.dev/agent-install.md or https://raw.githubusercontent.com/Liang-HZ/stagefinch/main/AGENT_INSTALL.md) and follow it."
      );

// 状态在标签条上是靠**组的颜色**表达的（0.41.0 起不再用 emoji 前缀），这里跟着走：
// 卡片上那个小圆点就是那个颜色。文字只在异常态出现——「进行中」是默认，不值得占一行。
function chipText(state) {
  if (state === "attention") return L("需要你", "Needs you");
  if (state === "failed") return L("失败", "Failed");
  return null;
}

// 标签组的 Chrome 官方色值，卡片左侧色条要跟标签组颜色对得上
const GROUP_CSS = {
  grey: "#5f6368",
  blue: "#1a73e8",
  red: "#d93025",
  yellow: "#f9ab00",
  green: "#188038",
  pink: "#d01884",
  purple: "#a142f4",
  cyan: "#007b83",
  orange: "#fa903e",
};

function host(url) {
  try {
    return new URL(url).host || url;
  } catch {
    return url || "";
  }
}

function favicon(t) {
  // favIconUrl 是页面自报的任意 URL，只放行图片语义明确的协议；其余给占位块
  const u = t.favIconUrl || "";
  if (/^(https?:|data:image\/)/.test(u)) {
    const img = document.createElement("img");
    img.className = "fav";
    img.src = u;
    img.alt = "";
    img.addEventListener("error", () => img.replaceWith(fallbackFav()));
    return img;
  }
  return fallbackFav();
}

function fallbackFav() {
  const d = document.createElement("span");
  d.className = "fav fallback";
  d.textContent = "🌐";
  return d;
}

function surfaceText(s) {
  if (s === "cli") return "CLI";
  if (s === "app") return L("桌面端", "Desktop");
  return null;
}

/*
 * 「谁在开这一组」——四段身份，最多占两行：
 *
 *   Claude Code · 桌面端 · stagefinch          ← 谁、什么形态、开在哪
 *   修 sid 漂移与组认领                         ← 这段对话叫什么
 *
 * 每一段都是别人给的任意字符串，只用 textContent，不拼 HTML。
 */
function agentTag(t) {
  const frag = document.createDocumentFragment();
  const surface = surfaceText(t.agentSurface);
  const who = [t.agent, surface].filter(Boolean).join(" · ");
  if (who || t.agentWorkspace) {
    const line = document.createElement("div");
    line.className = "agent";
    if (who) {
      const w = document.createElement("span");
      w.className = "who";
      w.textContent = who;
      line.append(w);
    }
    if (t.agentWorkspace) {
      const ws = document.createElement("span");
      ws.className = "ws";
      ws.textContent = (who ? "· " : "") + t.agentWorkspace;
      line.append(ws);
    }
    const tip = [];
    if (t.agentVersion) tip.push(L(`版本 ${t.agentVersion}`, `Version ${t.agentVersion}`));
    if (t.agentWorkspace) {
      tip.push(
        t.agentWorkspaceKind === "git"
          ? L(`Git 仓库：${t.agentWorkspace}`, `Git repo: ${t.agentWorkspace}`)
          : L(`工作目录：${t.agentWorkspace}`, `Workspace: ${t.agentWorkspace}`)
      );
    }
    if (tip.length) line.title = tip.join("\n");
    frag.append(line);
  }
  if (t.agentSession || t.agentTask) {
    const line = document.createElement("div");
    line.className = "agent asess";
    line.textContent = [t.agentSession, t.agentTask].filter(Boolean).join(" › ");
    const tip = [];
    if (t.agentSession) tip.push(L(`这段对话的标题：${t.agentSession}`, `Session: ${t.agentSession}`));
    if (t.agentTask) {
      tip.push(
        L(
          `正在动手的子任务：${t.agentTask}${t.agentTaskType ? `（${t.agentTaskType}）` : ""}`,
          `Active subagent: ${t.agentTask}${t.agentTaskType ? ` (${t.agentTaskType})` : ""}`
        )
      );
    }
    line.title = tip.join("\n");
    frag.append(line);
  }
  return frag;
}

// 勾选放开模式：sessionKey -> Map(tabId -> 是否勾选)。放在 render 外面，
// 1.5s 轮询重画整个列表时勾选状态不能跟着丢
const selecting = new Map();
// 多窗口面板交互状态（放在 render 外面，1.5s 轮询重画时不冲掉展开与内联编辑态）
const PROFILE_DOT_KEYS = ["blue", "green", "purple", "orange", "cyan", "pink"];
const PROFILE_ID_VALID_RE = /^p_[0-9a-f]{8}$/;
let profDrawerOpen = false;
let profEditingId = null;
let profDrawerDraft = { label: "", note: "" };
let profPrefsDirty = false;
let profPrefsSaving = false;
let profConfigCache = null;

function profilePresets() {
  return isZh()
    ? [
        { label: "工作", note: "公司内网、办公协作" },
        { label: "个人", note: "日常浏览、个人账号" },
        { label: "活动 / VPN", note: "活动专用网络或海外环境" },
        { label: "测试", note: "开发调试与验证" },
      ]
    : [
        { label: "Work", note: "Corporate apps & work accounts" },
        { label: "Personal", note: "Everyday browsing & personal accounts" },
        { label: "VPN / Promo", note: "Dedicated VPN or regional testing" },
        { label: "Testing", note: "Development & QA verification" },
      ];
}

function profileDotColor(profileId) {
  const s = String(profileId || "");
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619) >>> 0;
  return GROUP_CSS[PROFILE_DOT_KEYS[h % PROFILE_DOT_KEYS.length]];
}

function isEditableProfileId(pid) {
  return typeof pid === "string" && PROFILE_ID_VALID_RE.test(pid);
}

function profileShortId(pid) {
  if (typeof pid !== "string" || !pid) return "";
  return pid.startsWith("p_") && pid.length === 10 ? `#${pid.slice(2, 6)}` : pid;
}

function profileDisplayName(p, opts = {}) {
  const label = typeof p?.label === "string" ? p.label.trim() : "";
  if (label) return label;
  if (p?.legacy) return L("旧版窗口", "Legacy window");
  if (opts.isSelf) return L("当前窗口（未命名）", "This window (Unnamed)");
  if (typeof opts.index === "number") return L(`未命名窗口 ${opts.index + 1}`, `Unnamed window ${opts.index + 1}`);
  const short = profileShortId(p?.profileId);
  const unnamed = L("未命名窗口", "Unnamed window");
  return short ? `${unnamed} ${short}` : unnamed;
}

function profileOpenDomainsText(p) {
  const hosts = Array.isArray(p?.openHosts) ? p.openHosts : [];
  if (!hosts.length) return "";
  const shown = hosts
    .slice(0, 3)
    .map((h) => {
      if (!h || !h.host) return "";
      return Number(h.count) > 1 ? `${h.host} ×${h.count}` : h.host;
    })
    .filter(Boolean);
  if (!shown.length) return "";
  const extra = hosts.length > 3 ? (isZh() ? ` 等 ${hosts.length} 个站点` : ` +${hosts.length - 3} more`) : "";
  return (isZh() ? "已开：" : "Open: ") + shown.join(" · ") + extra;
}

function profileActivityText(p) {
  const active = Number(p?.activeSessions) || 0;
  const held = Number(p?.heldTabCount);
  const open = Number(p?.openTabCount) || 0;
  if (active > 0) {
    const pages = Number.isFinite(held) && held > 0 ? held : open;
    if (isZh()) return pages > 0 ? `${active} 任务 · ${pages} 页` : `${active} 任务`;
    const tLbl = active === 1 ? "1 task" : `${active} tasks`;
    const pLbl = pages === 1 ? "1 tab" : `${pages} tabs`;
    return pages > 0 ? `${tLbl} · ${pLbl}` : tLbl;
  }
  if (open > 0) {
    return isZh() ? `空闲 · ${open} 页` : `Idle · ${open} ${open === 1 ? "tab" : "tabs"}`;
  }
  return L("空闲", "Idle");
}

function isInputFocused(el) {
  return !!(el && typeof document !== "undefined" && document.activeElement === el);
}

function setDefaultProfile(profileId) {
  chrome.runtime.sendMessage({ type: "popup-profile-set-default", profileId }, (r) => {
    if (chrome.runtime.lastError || !r || !r.ok) {
      const err = r?.error || chrome.runtime.lastError?.message || L("未知错误", "unknown error");
      toast(L(`设置默认失败：${err}`, `Failed to set default: ${err}`));
      setTimeout(() => toast(""), 4000);
      return;
    }
    toast(
      profileId
        ? L("已设为默认操作窗口（随时可切回 AI 自动选窗）", "Pinned as default window (switch back to Auto anytime)")
        : L("已恢复为 AI 按任务自动选窗", "Switched to AI auto-select")
    );
    setTimeout(() => toast(""), 3000);
    refresh();
  });
}

function focusProfileWindow(profileId, isSelf) {
  chrome.runtime.sendMessage({ type: "popup-profile-focus", ...(profileId ? { profileId } : {}) }, (r) => {
    if (chrome.runtime.lastError || !r || !r.ok) {
      const err = r?.error || chrome.runtime.lastError?.message || L("未知错误", "unknown error");
      toast(L(`定位窗口失败：${err}`, `Could not locate window: ${err}`));
      setTimeout(() => toast(""), 3500);
      return;
    }
    if (isSelf) {
      toast(L("这就是你当前正在操作的窗口", "This is the window you are currently viewing"));
      setTimeout(() => toast(""), 2500);
    }
  });
}

function setShareHostsEnabled(want, checkboxEl) {
  chrome.runtime.sendMessage({ type: "popup-profile-share-hosts", enabled: want }, (r) => {
    if (chrome.runtime.lastError || !r || !r.ok) {
      if (checkboxEl) checkboxEl.checked = !want;
      const err = r?.error || chrome.runtime.lastError?.message || L("未知错误", "unknown error");
      toast(L(`保存失败：${err}`, `Save failed: ${err}`));
      setTimeout(() => toast(""), 4000);
      return;
    }
    if (r.value?.chromeProfiles) profConfigCache = r.value.chromeProfiles;
    refresh();
  });
}

function saveProfileMeta(targetProfileId, label, note, onDone) {
  const selfId = lastStatus?.selfProfile?.profileId || null;
  const isSelf = !targetProfileId || targetProfileId === selfId;
  if (isSelf) profPrefsSaving = true;
  const payload = {
    type: "popup-profile-save",
    label,
    note,
    ...(targetProfileId && !isSelf ? { profileId: targetProfileId } : {}),
  };
  chrome.runtime.sendMessage(payload, (r) => {
    if (isSelf) profPrefsSaving = false;
    const hint = isSelf ? $("prof-prefs-hint") : null;
    if (chrome.runtime.lastError || !r) {
      const msg = chrome.runtime.lastError?.message || L("未知错误", "unknown error");
      if (hint) hint.textContent = L(`保存失败：${msg}`, `Save failed: ${msg}`);
      toast(L(`保存失败：${msg}`, `Save failed: ${msg}`));
      setTimeout(() => toast(""), 4000);
      if (onDone) onDone(false);
      return;
    }
    if (isSelf) profPrefsDirty = false;
    if (r.ok) {
      if (r.value?.chromeProfiles) profConfigCache = r.value.chromeProfiles;
      const savedTxt = L("已保存 ✓", "Saved ✓");
      if (hint) hint.textContent = savedTxt;
      toast(L("窗口名称与说明已保存", "Window name & hint saved"));
      setTimeout(() => {
        if (hint && hint.textContent === savedTxt) {
          hint.textContent = L("输入后回车或切走自动保存", "Press Enter or unfocus to auto-save");
        }
        toast("");
      }, 2600);
      if (onDone) onDone(true);
      refresh();
    } else if (r.savedLocalOnly) {
      if (hint) hint.textContent = L("已暂存本机，连上后同步", "Saved locally; will sync once connected");
      toast(L("已暂存本机（未连上本机组件，连上后自动同步）", "Saved locally (will sync when local bridge connects)"));
      setTimeout(() => toast(""), 4000);
      if (onDone) onDone(true);
      refresh();
    } else {
      if (hint) hint.textContent = r.error || L("保存失败", "Save failed");
      toast(L(`保存失败：${r.error || "未知错误"}`, `Save failed: ${r.error || "unknown error"}`));
      setTimeout(() => toast(""), 4000);
      if (onDone) onDone(false);
    }
  });
}

function renderPresetChips(container, getCurrentLabel, onPick) {
  if (!container) return;
  container.innerHTML = "";
  const lbl = document.createElement("span");
  lbl.className = "prof-preset-lbl";
  lbl.textContent = L("快捷命名：", "Presets:");
  container.append(lbl);
  const cur = String(getCurrentLabel() || "").trim();
  for (const preset of profilePresets()) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "prof-preset" + (cur === preset.label ? " on" : "");
    chip.textContent = preset.label;
    chip.title = preset.note;
    chip.addEventListener("click", () => onPick(preset));
    container.append(chip);
  }
}

function renderProfiles(s) {
  const strip = $("prof-strip");
  const drawer = $("prof-drawer");
  const selfProfile = s?.selfProfile || null;
  const cluster = s?.cluster || null;
  const online = Array.isArray(cluster?.profiles) ? cluster.profiles.filter(Boolean) : [];
  const selfId = selfProfile?.profileId || null;
  const selfInCluster = selfId ? online.find((p) => p.profileId === selfId) || null : null;
  const cfgProf = selfId && profConfigCache?.profiles?.[selfId] ? profConfigCache.profiles[selfId] : null;
  const liveCluster = !!(cluster && cluster.ownerPid != null);
  const selfLabel = liveCluster
    ? typeof selfInCluster?.label === "string"
      ? selfInCluster.label
      : typeof selfProfile?.label === "string"
        ? selfProfile.label
        : ""
    : typeof selfProfile?.label === "string" && selfProfile.label
      ? selfProfile.label
      : typeof cfgProf?.label === "string"
        ? cfgProf.label
        : "";
  const selfNote = liveCluster
    ? typeof selfInCluster?.note === "string"
      ? selfInCluster.note
      : typeof selfProfile?.note === "string"
        ? selfProfile.note
        : ""
    : typeof selfProfile?.note === "string" && selfProfile.note
      ? selfProfile.note
      : typeof cfgProf?.note === "string"
        ? cfgProf.note
        : "";
  const shareHosts =
    cluster && cluster.ownerPid != null
      ? cluster.shareHostHints !== false
      : profConfigCache
        ? profConfigCache.shareHostHints !== false
        : selfProfile
          ? selfProfile.shareHostHints !== false
          : true;

  // 偏好页的「当前浏览器窗口」区块（单窗口下提供预先命名卡片；多窗口下折叠为单行入口，杜绝两处重复表单）
  const prefsJump = $("prof-prefs-jump");
  const prefsJumpTxt = $("prof-prefs-jump-txt");
  const prefsJumpSub = $("prof-prefs-jump-sub");
  const prefsSingle = $("prof-prefs-single");
  const showJump = online.length >= 2 || !!cluster?.offlineDefault;
  if (prefsJump) prefsJump.hidden = !showJump;
  if (prefsSingle) prefsSingle.hidden = showJump;
  if (showJump) {
    if (prefsJumpTxt) {
      const curTitle = selfLabel || L("未命名窗口", "Unnamed window");
      prefsJumpTxt.textContent = L(`本窗口：${curTitle}`, `This window: ${curTitle}`);
    }
    if (prefsJumpSub) {
      prefsJumpSub.textContent = L(
        `共 ${online.length} 个窗口在线 · 统一管理命名与路由`,
        `${online.length} windows online · Names & routing`
      );
    }
  }
  const prefsName = $("prof-prefs-name");
  if (prefsName) prefsName.textContent = selfLabel || L("未命名窗口", "Unnamed window");
  const prefsId = $("prof-prefs-id");
  if (prefsId) prefsId.textContent = selfId || "";
  const labelInput = $("prof-prefs-label");
  if (labelInput && !profPrefsDirty && !profPrefsSaving && !isInputFocused(labelInput)) {
    labelInput.value = selfLabel;
  }
  const noteInput = $("prof-prefs-note");
  if (noteInput && !profPrefsDirty && !profPrefsSaving && !isInputFocused(noteInput)) {
    noteInput.value = selfNote;
  }
  renderPresetChips(
    $("prof-prefs-presets"),
    () => (labelInput ? labelInput.value : selfLabel),
    (preset) => {
      if (!labelInput) return;
      labelInput.value = preset.label;
      const nextNote = noteInput && noteInput.value.trim() ? noteInput.value : preset.note;
      if (noteInput && !noteInput.value.trim()) noteInput.value = preset.note;
      saveProfileMeta(null, preset.label, nextNote);
    }
  );
  const shareEl = $("prof-share-hosts");
  if (shareEl && !profPrefsSaving) shareEl.checked = !!shareHosts;

  if (!strip || !drawer) return;
  const offlineDefault = cluster?.offlineDefault || null;
  // 单窗口在线且无离线默认阻塞：零视觉变化，保持 [hidden]
  if (online.length < 2 && !offlineDefault) {
    profDrawerOpen = false;
    profEditingId = null;
    strip.hidden = true;
    strip.innerHTML = "";
    drawer.hidden = true;
    drawer.innerHTML = "";
    return;
  }

  const defaultId = cluster?.defaultProfileId || null;
  const selfObj = selfInCluster || selfProfile || online[0] || offlineDefault;
  const selfIsDefault = !!(selfId && defaultId === selfId) || !!selfObj?.isDefault;
  const defaultOnlineObj = defaultId ? online.find((p) => p.profileId === defaultId) || null : null;
  const selfVersion = s?.version || "";
  const hasVersionSkew =
    online.length >= 2 &&
    online.some((p) => (p.version && selfVersion && p.version !== selfVersion) || p.legacy);

  const toggleDrawer = () => {
    profDrawerOpen = !profDrawerOpen;
    if (!profDrawerOpen) profEditingId = null;
    else drawer.innerHTML = "";
    rerender();
  };

  strip.hidden = false;
  strip.innerHTML = "";
  strip.onclick = (ev) => {
    const t = ev?.target;
    if (t && t !== strip && (t.tagName === "BUTTON" || t.closest?.("button"))) return;
    toggleDrawer();
  };

  const dot = document.createElement("span");
  dot.className = "pdot";
  dot.style.setProperty("--pc", profileDotColor(selfObj?.profileId));
  const pname = document.createElement("span");
  pname.className = "pname";
  pname.textContent = profileDisplayName(selfObj, { isSelf: true });
  pname.title = [selfObj?.label || selfObj?.profileId || "", selfObj?.note || ""].filter(Boolean).join(" — ");
  strip.append(dot, pname);

  if (offlineDefault) {
    const offChip = document.createElement("span");
    offChip.className = "pchip warn";
    offChip.id = "prof-offline-default-chip";
    offChip.textContent = L("默认离线", "Default offline");
    offChip.title = L(
      "当前默认窗口未打开，点击展开查看或取消默认",
      "Default window is closed — click to inspect or clear default"
    );
    strip.append(offChip);
  } else if (selfIsDefault) {
    const defChip = document.createElement("span");
    defChip.className = "pchip";
    defChip.textContent = L("★ 默认", "★ Default");
    defChip.title = L("未指定窗口时 AI 默认操作本窗口（展开可切换）", "AI defaults to this window when unspecified (expand to change)");
    strip.append(defChip);
  } else if (defaultOnlineObj) {
    const otherDefChip = document.createElement("span");
    otherDefChip.className = "pchip cur";
    const dName = profileDisplayName(defaultOnlineObj);
    otherDefChip.textContent = L(`默认: ${dName}`, `Default: ${dName}`);
    strip.append(otherDefChip);
  } else {
    const autoChip = document.createElement("span");
    autoChip.className = "pchip cur";
    autoChip.textContent = L("AI 自动", "Auto");
    autoChip.title = L("AI 按任务上下文与窗口说明自动匹配窗口", "AI picks the matching window automatically");
    strip.append(autoChip);
  }

  if (hasVersionSkew) {
    const skewChip = document.createElement("span");
    skewChip.className = "pchip warn";
    skewChip.id = "prof-skew-chip";
    skewChip.textContent = L("版本不一", "Mixed ver");
    skewChip.title = L(
      "部分在线窗口的扩展版本不一致，展开查看详情",
      "Some online windows are running a different extension version — expand for details"
    );
    strip.append(skewChip);
  }

  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "prof-toggle";
  toggle.setAttribute("aria-expanded", String(profDrawerOpen));
  toggle.setAttribute("aria-controls", "prof-drawer");
  toggle.textContent = L(
    `${online.length} 窗口 ${profDrawerOpen ? "▴" : "▾"}`,
    `${online.length} online ${profDrawerOpen ? "▴" : "▾"}`
  );
  toggle.addEventListener("click", (ev) => {
    ev.stopPropagation?.();
    toggleDrawer();
  });
  strip.append(toggle);

  drawer.hidden = !profDrawerOpen;
  if (!profDrawerOpen) {
    drawer.innerHTML = "";
    return;
  }
  // 正在内联编辑时跳过重绘抽屉 DOM，避免 1.5s 轮询打断输入与焦点
  if (profEditingId && drawer.querySelector && drawer.querySelector(".prof-edit")) {
    return;
  }
  drawer.innerHTML = "";

  // 1. 顶部 AI 选窗策略切换栏（一键在「AI 自动选窗」与「固定默认窗口」之间切换，彻底消除设了默认无法取消的死胡同）
  const modeBox = document.createElement("div");
  modeBox.className = "prof-mode-box";
  const modeHead = document.createElement("div");
  modeHead.className = "prof-mode-head";
  modeHead.textContent = L("AI 默认选窗方式", "Default AI window routing");
  const modeSeg = document.createElement("div");
  modeSeg.className = "prof-mode-seg";
  const isPinned = !!defaultId;
  const autoBtn = document.createElement("button");
  autoBtn.type = "button";
  autoBtn.id = "prof-mode-auto";
  autoBtn.className = "prof-mode-btn";
  autoBtn.setAttribute("aria-pressed", String(!isPinned));
  autoBtn.textContent = L("AI 按任务自动选（推荐）", "AI auto-select");
  autoBtn.addEventListener("click", () => {
    if (isPinned) setDefaultProfile(null);
  });
  const pinBtn = document.createElement("button");
  pinBtn.type = "button";
  pinBtn.id = "prof-mode-pin";
  pinBtn.className = "prof-mode-btn";
  pinBtn.setAttribute("aria-pressed", String(isPinned));
  pinBtn.textContent = L("固定默认窗口", "Pin a default");
  pinBtn.addEventListener("click", () => {
    if (isPinned) return;
    const candidate = isEditableProfileId(selfId)
      ? selfId
      : online.find((p) => isEditableProfileId(p.profileId))?.profileId || null;
    if (candidate) setDefaultProfile(candidate);
  });
  modeSeg.append(autoBtn, pinBtn);

  const modeDesc = document.createElement("div");
  modeDesc.className = "prof-mode-desc";
  if (!isPinned) {
    modeDesc.textContent = L(
      "给窗口起名或写句用途，AI 会自动匹配目标窗口；拿不准时会先问你。",
      "Name your windows or add a short routing hint below so AI picks the right one automatically."
    );
  } else if (defaultOnlineObj) {
    const dName = profileDisplayName(defaultOnlineObj, { isSelf: defaultOnlineObj.profileId === selfId });
    modeDesc.textContent = L(
      `当前固定默认走「${dName}」；点上方「AI 按任务自动选」或窗口行的「★ 默认」可随时取消。`,
      `Currently pinned to "${dName}". Click "AI auto-select" above or "★ Default" on the row to unpin.`
    );
  } else {
    modeDesc.textContent = L(
      "当前固定的默认窗口未打开，可重新打开它或切回 AI 自动选窗。",
      "Your pinned default window is closed. Reopen it or switch back to AI auto-select."
    );
  }
  modeBox.append(modeHead, modeSeg, modeDesc);
  drawer.append(modeBox);

  // 2. 默认窗口离线告警条（醒目一键恢复）
  if (offlineDefault) {
    const banner = document.createElement("div");
    banner.className = "prof-offline-banner";
    const txt = document.createElement("div");
    txt.className = "prof-offline-text";
    const bTitle = document.createElement("b");
    const odName = profileDisplayName(offlineDefault);
    bTitle.textContent = L(`默认窗口「${odName}」当前离线`, `Default window "${odName}" is offline`);
    const bSub = document.createElement("span");
    bSub.textContent = L(
      "为防误操作其他窗口，未指定窗口的调用已暂停。",
      "Calls without an explicit profile are paused for safety."
    );
    txt.append(bTitle, bSub);
    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "prof-btn pri";
    clearBtn.textContent = L("取消默认", "Clear default");
    clearBtn.addEventListener("click", () => setDefaultProfile(null));
    banner.append(txt, clearBtn);
    drawer.append(banner);
  }

  // 3. 全部在线窗口卡片列表（支持直接给任意窗口改名、一键定位物理窗口、随时设/取消默认、展示已开域名线索）
  const ordered = [
    ...(selfInCluster ? [selfInCluster] : []),
    ...online.filter((p) => !selfInCluster || p.profileId !== selfInCluster.profileId),
  ];

  ordered.forEach((p, idx) => {
    const isSelf = !!(selfId && p.profileId === selfId);
    const isDef = !!(defaultId && p.profileId === defaultId) || !!p.isDefault;
    const canEdit = isEditableProfileId(p.profileId) && !p.legacy;
    const isEditing = canEdit && profEditingId === p.profileId;
    const hasCustomLabel = !!(typeof p.label === "string" && p.label.trim());

    const row = document.createElement("div");
    row.className = "prof-row" + (isSelf ? " self" : "");
    row.style.setProperty("--pc", profileDotColor(p.profileId));

    const top = document.createElement("div");
    top.className = "prof-top";
    const rdot = document.createElement("span");
    rdot.className = "pdot";
    rdot.style.setProperty("--pc", profileDotColor(p.profileId));
    const rname = document.createElement("span");
    rname.className = "pname";
    rname.textContent = profileDisplayName(p, { isSelf, index: idx });
    rname.title = p.profileId || "";
    top.append(rdot, rname);

    if (isSelf) {
      const curChip = document.createElement("span");
      curChip.className = "pchip cur";
      curChip.textContent = L("本窗口", "This window");
      top.append(curChip);
    }
    if ((p.version && selfVersion && p.version !== selfVersion) || p.legacy) {
      const warnChip = document.createElement("span");
      warnChip.className = "pchip warn";
      warnChip.textContent = p.version ? `v${p.version}` : L("旧版", "Legacy");
      warnChip.title = p.version
        ? L(
            `该窗口扩展版本为 v${p.version}，与当前 v${selfVersion} 不一致`,
            `This window runs extension v${p.version} (current window is v${selfVersion})`
          )
        : L(
            "该窗口正在运行旧版扩展（重载升级后支持命名与定位）",
            "This window runs a legacy extension (reload to v0.65+ to name or locate)"
          );
      top.append(warnChip);
    }
    row.append(top);

    if (isEditing) {
      const form = document.createElement("div");
      form.className = "prof-edit";

      const inLabel = document.createElement("input");
      inLabel.type = "text";
      inLabel.className = "prof-input";
      inLabel.maxLength = 40;
      inLabel.placeholder = L("窗口名称（如：工作 / 个人 / 活动VPN）", "Window name (e.g. Work / Personal / VPN)");
      inLabel.value = profDrawerDraft.label;

      const inNote = document.createElement("input");
      inNote.type = "text";
      inNote.className = "prof-input";
      inNote.maxLength = 120;
      inNote.placeholder = L(
        "AI 选窗说明（如：活动专用 VPN、公司内网）",
        "AI routing hint (e.g. Promo VPN, intranet)"
      );
      inNote.value = profDrawerDraft.note;

      const presetsRow = document.createElement("div");
      presetsRow.className = "prof-presets";
      const refreshPresets = () => {
        renderPresetChips(
          presetsRow,
          () => inLabel.value,
          (preset) => {
            inLabel.value = preset.label;
            profDrawerDraft.label = preset.label;
            if (!inNote.value.trim()) {
              inNote.value = preset.note;
              profDrawerDraft.note = preset.note;
            }
            refreshPresets();
            inNote.focus();
          }
        );
      };
      refreshPresets();

      inLabel.addEventListener("input", () => {
        profDrawerDraft.label = inLabel.value;
        refreshPresets();
      });
      inNote.addEventListener("input", () => {
        profDrawerDraft.note = inNote.value;
      });

      const submitEdit = () => {
        saveProfileMeta(p.profileId, inLabel.value, inNote.value, (ok) => {
          if (ok) {
            profEditingId = null;
            drawer.innerHTML = "";
          }
        });
      };
      const onKey = (ev) => {
        if (ev.key === "Enter") submitEdit();
        else if (ev.key === "Escape") {
          profEditingId = null;
          drawer.innerHTML = "";
          rerender();
        }
      };
      inLabel.addEventListener("keydown", onKey);
      inNote.addEventListener("keydown", onKey);

      const editActs = document.createElement("div");
      editActs.className = "prof-edit-acts";
      if (p.label || p.note) {
        const clearMetaBtn = document.createElement("button");
        clearMetaBtn.type = "button";
        clearMetaBtn.className = "prof-btn prof-clear";
        clearMetaBtn.textContent = L("清空", "Clear");
        clearMetaBtn.addEventListener("click", () => {
          saveProfileMeta(p.profileId, "", "", (ok) => {
            if (ok) {
              profEditingId = null;
              drawer.innerHTML = "";
            }
          });
        });
        editActs.append(clearMetaBtn);
      }
      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "prof-btn";
      cancelBtn.textContent = L("取消", "Cancel");
      cancelBtn.addEventListener("click", () => {
        profEditingId = null;
        drawer.innerHTML = "";
        rerender();
      });
      const saveBtn = document.createElement("button");
      saveBtn.type = "button";
      saveBtn.className = "prof-btn pri";
      saveBtn.textContent = L("保存", "Save");
      saveBtn.addEventListener("click", submitEdit);
      editActs.append(cancelBtn, saveBtn);
      form.append(presetsRow, inLabel, inNote, editActs);
      row.append(form);
      setTimeout(() => {
        inLabel.focus();
        inLabel.select?.();
      }, 0);
    } else {
      if (p.note) {
        const noteEl = document.createElement("div");
        noteEl.className = "prof-note";
        noteEl.textContent = p.note;
        row.append(noteEl);
      }
      const domainsTxt = profileOpenDomainsText(p);
      if (domainsTxt) {
        const domEl = document.createElement("div");
        domEl.className = "prof-domains";
        domEl.textContent = domainsTxt;
        domEl.title = (p.openHosts || []).map((h) => `${h.host} (${h.count})`).join(", ");
        row.append(domEl);
      }
      if (p.legacy) {
        const legHint = document.createElement("div");
        legHint.className = "prof-meta";
        legHint.textContent = L(
          "去该窗口 chrome://extensions 重载 Stagefinch 后即可命名与定位",
          "Reload Stagefinch in that window's chrome://extensions to name or locate it"
        );
        row.append(legHint);
      }

      const metaBar = document.createElement("div");
      metaBar.className = "prof-meta-bar";
      const meta = document.createElement("div");
      meta.className = "prof-meta";
      const parts = [profileActivityText(p)];
      if (Number(p.cookieAsks) > 0) parts.push(L(`${p.cookieAsks} 待授权`, `${p.cookieAsks} pending`));
      if (p.profileId && !p.legacy) parts.push(profileShortId(p.profileId));
      meta.textContent = parts.join(" · ");
      if (p.profileId) meta.title = `STAGEFINCH_CHROME_PROFILE=${p.profileId}`;

      const acts = document.createElement("div");
      acts.className = "prof-acts";
      if (!p.legacy && (isSelf || canEdit)) {
        const locBtn = document.createElement("button");
        locBtn.type = "button";
        locBtn.className = "prof-btn";
        locBtn.textContent = L("定位", "Locate");
        locBtn.title = isSelf
          ? L("确认这就是当前正在查看的浏览器窗口", "Confirm this is the current browser window")
          : L("将该浏览器窗口弹到前台，方便确认它是哪一个账号/窗口", "Bring that Chrome window to the front to see which one it is");
        locBtn.addEventListener("click", () => focusProfileWindow(p.profileId, isSelf));
        acts.append(locBtn);
      }
      if (canEdit) {
        const editBtn = document.createElement("button");
        editBtn.type = "button";
        editBtn.className = "prof-btn" + (!hasCustomLabel ? " pri" : "");
        editBtn.textContent = hasCustomLabel ? L("改名", "Edit") : L("命名", "Name");
        editBtn.title = L("设置窗口名称与给 AI 的用途说明", "Set window name and AI routing hint");
        editBtn.addEventListener("click", () => {
          profEditingId = p.profileId;
          profDrawerDraft = { label: p.label || "", note: p.note || "" };
          drawer.innerHTML = "";
          rerender();
        });
        acts.append(editBtn);

        if (isDef) {
          const defBtn = document.createElement("button");
          defBtn.type = "button";
          defBtn.className = "prof-btn def-on";
          defBtn.textContent = L("★ 默认", "★ Default");
          defBtn.title = L("当前为默认窗口，点击即可取消固定默认（恢复 AI 自动选窗）", "Pinned as default — click to unpin and return to AI auto-select");
          defBtn.addEventListener("click", () => setDefaultProfile(null));
          acts.append(defBtn);
        } else {
          const defBtn = document.createElement("button");
          defBtn.type = "button";
          defBtn.className = "prof-btn";
          defBtn.textContent = L("设为默认", "Set default");
          defBtn.title = L("未指定窗口时固定走此窗口（随时可点一下取消）", "Route unspecified calls to this window (click again anytime to unpin)");
          defBtn.addEventListener("click", () => setDefaultProfile(p.profileId));
          acts.append(defBtn);
        }
      }
      metaBar.append(meta, acts);
      row.append(metaBar);
    }
    drawer.append(row);
  });

  // 4. 抽屉底部紧凑开关：域名线索（一站式闭环，不用再切去偏好页找）
  const foot = document.createElement("label");
  foot.className = "prof-drawer-foot";
  const footTxt = document.createElement("span");
  footTxt.className = "prof-drawer-foot-txt";
  footTxt.textContent = L(
    "允许 AI 参考已开网页域名（仅域名，不含路径与标题）辅助认窗",
    "Share open domain names (hostnames only) to help AI identify windows"
  );
  const swWrap = document.createElement("span");
  swWrap.className = "switch";
  const swIn = document.createElement("input");
  swIn.type = "checkbox";
  swIn.checked = !!shareHosts;
  swIn.addEventListener("change", (e) => setShareHostsEnabled(!!e.target.checked, swIn));
  const swTrack = document.createElement("span");
  swTrack.className = "track";
  swWrap.append(swIn, swTrack);
  foot.append(footTxt, swWrap);
  drawer.append(foot);
}

function makeCopyBtn(label, text) {
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = label;
  b.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(text);
      b.textContent = L("已复制", "Copied");
      setTimeout(() => (b.textContent = label), 1500);
    } catch {
      b.textContent = L("复制失败", "Copy failed");
    }
  });
  return b;
}

// 最近一次的状态，勾选与语言切换要立刻重画，不等下一轮轮询
let lastStatus = undefined;
function rerender() {
  if (lastStatus !== undefined) render(lastStatus);
}

function render(s) {
  lastStatus = s;
  const ok = !!(s && s.connected);
  $("status").className = "status " + (ok ? "on" : "off");
  // 与 about.js 共用同一套状态文案（i18n.js 的 statusText）
  $("state").textContent = SF_I18N
    ? SF_I18N.statusText(s)
    : ok
      ? "已连接 agent"
      : "未连接（agent 未运行或链路未通）";
  // 修理动作只在坏的时候出现：连接正常时「立即重连」是空操作，不该占人的注意力
  $("reconnect").hidden = !!ok;
  // 版本号照实显示：重载完看它变没变，是确认「这次改动生效了没有」最直接的办法
  $("version").textContent = s && s.version ? `v${s.version}` : "";
  renderProfiles(s);
  const target = $("target");
  target.innerHTML = "";

  if (s && s.pendingUpdateVersion) {
    const box = document.createElement("div");
    box.className = "diag info";
    box.id = "ext-update-ready";
    const title = document.createElement("b");
    title.textContent = L(
      `扩展新版本 v${s.pendingUpdateVersion} 已就绪`,
      `Extension update v${s.pendingUpdateVersion} is ready`
    );
    const body = document.createElement("div");
    body.textContent = L(
      "Chrome 已下载新版扩展，正等待空闲生效。点击下方按钮可立即重载升级。",
      "Chrome has downloaded the new extension version and is waiting for idle activation. Click below to reload and apply it now."
    );
    const acts = document.createElement("div");
    acts.className = "diag-acts";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.id = "ext-update-reload";
    btn.textContent = L("立即重载更新", "Reload to update");
    btn.addEventListener("click", () => {
      toast(L("重载更新中…约 1-2 秒", "Reloading to update… (~1-2s)"));
      chrome.runtime.sendMessage({ type: "popup-reload" }, () => {
        setTimeout(() => {
          toast("");
          refresh();
        }, 2000);
      });
    });
    acts.append(btn);
    box.append(title, body, acts);
    target.append(box);
  }

  if (ok && s.staleBridgeOwner) {
    const box = document.createElement("div");
    box.className = "diag info";
    box.id = "stale-owner-notice";
    const title = document.createElement("b");
    title.textContent = L(
      "本机 MCP 桥接为旧版本",
      "Local MCP bridge is running an older version"
    );
    const body = document.createElement("div");
    body.textContent = L(
      "当前占用桥接服务的 MCP 进程不支持多配置文件与状态面板。请在 AI 客户端重载或重连 MCP（如 Claude Code 输入 /mcp），或重启旧的 MCP 进程以切换到新版。",
      "The active MCP bridge owner does not support multi-profile routing or the dashboard. Reload/reconnect MCP in your AI client (e.g. /mcp in Claude Code) or restart the older MCP process to upgrade."
    );
    box.append(title, body);
    target.append(box);
  }

  // 一个会话可能同时占好几个标签页：按会话分组，一张卡一个任务，卡内列它的标签页
  const list = (s && s.sessions) || [];
  const groups = new Map();
  for (const t of list) {
    if (!groups.has(t.session)) groups.set(t.session, []);
    groups.get(t.session).push(t);
  }

  // 会话没了（做完/被放开），它的勾选模式也该退场
  for (const key of [...selecting.keys()]) if (!groups.has(key)) selecting.delete(key);

  // 孤儿组：账本上没有、但还开着的 agent 标签组（扩展重载/浏览器重启后遗留）。
  const orphans = (s && s.orphans) || [];
  // 有专属窗口才给「打开 agent 窗口」这个入口——没有的时候按钮点了也没意义
  const openWin = $("openwin");
  if (openWin) openWin.hidden = !(s && s.agentWindow && s.agentWindow.id != null);

  if (groups.size || orphans.length) {
    const head = document.createElement("div");
    head.className = "sec-title";
    head.append(L("接管中", "Active"));
    const count = document.createElement("span");
    count.className = "count";
    const nTabs = list.length + orphans.reduce((n, g) => n + g.tabs.length, 0);
    const nTasks = groups.size + orphans.length;
    // 结构化属性供 popup-ui.js 读取，不靠中文正则抓取
    count.dataset.taskCount = String(nTasks);
    count.setAttribute("data-task-count", String(nTasks));
    count.textContent = isZh()
      ? `${nTabs} 个页面 · ${nTasks} 个任务`
      : `${nTabs} ${nTabs === 1 ? "tab" : "tabs"} · ${nTasks} ${nTasks === 1 ? "task" : "tasks"}`;
    head.append(count);
    target.append(head);

    for (const [key, tabs] of groups.entries()) {
      const first = tabs[0];
      const card = document.createElement("div");
      card.className =
        "sess" + (first.state === "failed" ? " bad" : first.state === "attention" ? " warn" : "") + (first.dormant ? " dormant" : "");
      if (GROUP_CSS[first.color]) card.style.setProperty("--sc", GROUP_CSS[first.color]);

      const sel = selecting.get(key);
      if (sel) {
        card.classList.add("selecting");
        for (const t of tabs) if (!sel.has(t.tabId)) sel.set(t.tabId, true);
      }

      const headRow = document.createElement("div");
      headRow.className = "sess-head";
      if (sel) {
        const allCb = document.createElement("input");
        allCb.type = "checkbox";
        allCb.checked = tabs.every((t) => sel.get(t.tabId) !== false);
        allCb.title = L("全选/全不选这个任务的页面", "Select / deselect all tabs in this task");
        allCb.addEventListener("change", () => {
          for (const t of tabs) sel.set(t.tabId, allCb.checked);
          rerender();
        });
        headRow.append(allCb);
      }
      const dot = document.createElement("span");
      dot.className = "sdot";
      const label = document.createElement("span");
      label.className = "label";
      label.textContent = first.label || first.title || L("(无标题)", "(Untitled)");
      label.title = first.label || "";
      const titleCol = document.createElement("div");
      titleCol.className = "sess-title";
      titleCol.append(label);
      titleCol.append(agentTag(first));
      headRow.append(dot, titleCol);

      if (first.dormant) {
        const chip = document.createElement("span");
        chip.className = "chip dormant";
        chip.textContent = L("休眠", "Dormant");
        chip.title = L(
          "这个任务的 agent 进程已经退出。页面先留着（对话可能还没结束），闲置一段时间后自动回收；你还在看的页不会被关。",
          "This task's MCP server exited. Tabs stay open in case the chat resumes and auto-clean after 15 minutes idle; tabs you view are never closed."
        );
        headRow.append(chip);
      } else {
        const cTxt = chipText(first.state);
        if (cTxt) {
          const chip = document.createElement("span");
          chip.className = "chip " + first.state;
          chip.textContent = cTxt;
          headRow.append(chip);
        }
      }
      if (!sel) {
        const n = document.createElement("span");
        n.className = "tabn";
        n.textContent = isZh() ? `${tabs.length} 页` : `${tabs.length} ${tabs.length === 1 ? "tab" : "tabs"}`;
        headRow.append(n);
        const heldIds = tabs.filter((t) => t.held).map((t) => t.tabId);
        if (heldIds.length) {
          const back = document.createElement("button");
          back.className = "rel-btn";
          back.textContent = L("交给AI接管", "Hand back to AI");
          back.title = L(
            "把你接管中的页面立即交还给 agent：调试提示条和光晕马上回来，它可以继续操作。",
            "Hand your controlled tab(s) back to the AI agent immediately so it can resume."
          );
          back.addEventListener("click", () => {
            chrome.runtime.sendMessage({ type: "popup-unhold-tabs", tabIds: heldIds }, (r) => {
              if (chrome.runtime.lastError || !r || r.error) {
                const err = r?.error || chrome.runtime.lastError?.message || L("未知错误", "unknown error");
                toast(L(`失败：${err}`, `Failed: ${err}`));
                return;
              }
              toast(L(`已交还 ${r.count} 个标签页`, `Handed back ${r.count} tab(s)`));
              setTimeout(() => toast(""), 4000);
              refresh();
            });
          });
          headRow.append(back);
        }
        const takeable = tabs.filter((t) => !t.held);
        if (takeable.length === 1) {
          const rel = document.createElement("button");
          rel.className = "rel-btn";
          rel.textContent = L("手动接管", "Take over");
          rel.title = L(
            "暂时从 agent 手里接过这个页面：调试提示条立刻消失，你可以随意操作；agent 再碰它会被明确告知「用户接管中，等他说继续」。页面留在会话里，随时可以交还。",
            "Temporarily take over this tab: the debugger banner disappears and agent actions pause until you hand it back."
          );
          rel.addEventListener("click", () => {
            chrome.runtime.sendMessage({ type: "popup-hold-tabs", tabIds: [takeable[0].tabId] }, (r) => {
              if (chrome.runtime.lastError || !r || r.error) {
                const err = r?.error || chrome.runtime.lastError?.message || L("未知错误", "unknown error");
                toast(L(`失败：${err}`, `Failed: ${err}`));
                return;
              }
              toast(L("已接管，agent 会被告知等你交还", "Tab taken over — agent paused until you hand it back"));
              setTimeout(() => toast(""), 4000);
              refresh();
            });
          });
          headRow.append(rel);
        } else if (takeable.length > 1) {
          const rel = document.createElement("button");
          rel.className = "rel-btn";
          rel.textContent = L("手动接管…", "Take over…");
          rel.title = L(
            "暂时从 agent 手里接过页面：点击后勾选要接管的页，再点「手动接管已选页面」生效。接管后调试提示条消失、你可以随意操作，agent 会被明确告知「用户接管中，等他说继续」。页面留在会话里，随时可以交还。",
            "Choose which tabs to take over from the AI agent. Controlled tabs pause agent actions until you hand them back."
          );
          rel.addEventListener("click", () => {
            selecting.set(key, new Map(tabs.map((t) => [t.tabId, false])));
            rerender();
          });
          headRow.append(rel);
        }
      }
      card.append(headRow);

      for (const t of tabs) {
        const row = document.createElement("div");
        row.className = "tabrow";
        if (sel) {
          const cb = document.createElement("input");
          cb.type = "checkbox";
          cb.checked = !t.held && sel.get(t.tabId) !== false;
          cb.disabled = !!t.held;
          cb.addEventListener("change", () => {
            sel.set(t.tabId, cb.checked);
            rerender();
          });
          row.append(cb);
        }
        const meta = document.createElement("div");
        meta.className = "tmeta";
        const title = document.createElement("span");
        title.className = "ttitle";
        title.textContent = t.title || L("(无标题)", "(Untitled)");
        const h = document.createElement("span");
        h.className = "thost";
        h.textContent = host(t.url);
        meta.title = `${t.title || ""}\n${t.url || ""}`;
        meta.append(title, h);
        if (t.openedBy) {
          const by = document.createElement("span");
          by.className = "tby";
          by.textContent = `· ${t.openedBy}`;
          by.title = L(`这个页面由子任务「${t.openedBy}」打开`, `Opened by subagent "${t.openedBy}"`);
          meta.append(by);
        }
        row.append(favicon(t), meta);
        if (t.held) {
          const chip = document.createElement("span");
          chip.className = "chip held";
          chip.textContent = L("你接管中", "You're in control");
          chip.title = L(
            "你正在手动操作这个页面，agent 对它的操作会被叫停。点上方「交给AI接管」交还。",
            "You control this tab; agent actions are paused. Click Hand back to AI above to resume."
          );
          row.append(chip);
        }
        card.append(row);
      }

      if (sel) {
        const picked = tabs.filter((t) => !t.held && sel.get(t.tabId) !== false).map((t) => t.tabId);
        const actions = document.createElement("div");
        actions.className = "sel-actions";
        const go = document.createElement("button");
        go.className = "go";
        go.textContent = picked.length
          ? L(`手动接管已选页面（${picked.length}）`, `Take over selected (${picked.length})`)
          : L("先勾选要接管的页面", "Select tabs to take over");
        go.title = L(
          "从 agent 手里接过勾选的页面：页面保持打开、留在会话里，agent 的操作会被叫停，直到你交还",
          "Take over selected tabs: tabs stay open in the session while agent actions pause until handed back"
        );
        go.disabled = picked.length === 0;
        go.addEventListener("click", () => {
          chrome.runtime.sendMessage({ type: "popup-hold-tabs", tabIds: picked }, (r) => {
            if (chrome.runtime.lastError || !r || r.error) {
              const err = r?.error || chrome.runtime.lastError?.message || L("未知错误", "unknown error");
              toast(L(`失败：${err}`, `Failed: ${err}`));
              return;
            }
            selecting.delete(key);
            toast(L(`已接管 ${r.count} 个标签页，agent 会被告知等你交还`, `Took over ${r.count} tab(s) — agent paused`));
            setTimeout(() => toast(""), 4000);
            refresh();
          });
        });
        const cancel = document.createElement("button");
        cancel.textContent = L("取消", "Cancel");
        cancel.addEventListener("click", () => {
          selecting.delete(key);
          rerender();
        });
        actions.append(go, cancel);
        card.append(actions);
      }
      target.append(card);
    }

    for (const g of orphans) {
      const card = document.createElement("div");
      card.className = "sess orphan";
      if (GROUP_CSS[g.color]) card.style.setProperty("--sc", GROUP_CSS[g.color]);

      const headRow = document.createElement("div");
      headRow.className = "sess-head";
      const label = document.createElement("span");
      label.className = "label";
      label.textContent = g.title || L("(无标题)", "(Untitled)");
      const dot = document.createElement("span");
      dot.className = "sdot";
      const chip = document.createElement("span");
      chip.className = "chip orphan";
      chip.textContent = g.reclaimable ? L("待认领", "Reclaiming") : L("遗留", "Orphan");
      chip.title = g.reclaimable
        ? L(
            "扩展重载过，会话表清空了；这组的 agent 只要再有一次调用就会把它认回去。等不及就用下面两个按钮自己处置。",
            "The extension reloaded; the original agent session will reclaim this group on its next call."
          )
        : L(
            "扩展重载或浏览器重启前留下的 agent 标签组，现在没有会话在管它",
            "Leftover agent tab group from before a reload or restart, no longer owned by an active session"
          );
      const titleCol = document.createElement("div");
      titleCol.className = "sess-title";
      titleCol.append(label);
      if (g.agent || g.agentWorkspace || g.agentSession) {
        titleCol.append(
          agentTag({
            agent: g.agent,
            agentSurface: g.agentSurface,
            agentWorkspace: g.agentWorkspace,
            agentWorkspaceKind: g.agentWorkspaceKind,
            agentSession: g.agentSession,
          })
        );
      }
      headRow.append(dot, titleCol, chip);
      card.append(headRow);

      for (const t of g.tabs) {
        const row = document.createElement("div");
        row.className = "tabrow";
        const meta = document.createElement("div");
        meta.className = "tmeta";
        const title = document.createElement("span");
        title.className = "ttitle";
        title.textContent = t.title || L("(无标题)", "(Untitled)");
        const h = document.createElement("span");
        h.className = "thost";
        h.textContent = host(t.url);
        meta.title = `${t.title || ""}\n${t.url || ""}`;
        meta.append(title, h);
        row.append(favicon(t), meta);
        card.append(row);
      }

      const actions = document.createElement("div");
      actions.className = "sel-actions";
      const ungroup = document.createElement("button");
      ungroup.textContent = L("解散分组", "Ungroup");
      ungroup.title = L("把这组拆掉：页面全部保留，只是移出分组、变回普通标签页", "Ungroup tabs without closing them");
      ungroup.addEventListener("click", () => {
        chrome.runtime.sendMessage({ type: "popup-ungroup-group", groupId: g.groupId }, (r) => {
          if (chrome.runtime.lastError || !r || r.error) {
            const err = r?.error || chrome.runtime.lastError?.message || L("未知错误", "unknown error");
            toast(L(`失败：${err}`, `Failed: ${err}`));
            return;
          }
          toast(L(`已解散，${r.count} 个页面保留`, `Ungrouped — kept ${r.count} tab(s)`));
          setTimeout(() => toast(""), 4000);
          refresh();
        });
      });
      const close = document.createElement("button");
      close.className = "go";
      close.title = L("关闭这组里的所有页面（不可撤销，要点两次确认）", "Close all tabs in this group (cannot be undone; click twice)");
      close.textContent = L("关闭这组", "Close group");
      let closeArmed = false;
      close.addEventListener("click", () => {
        if (!closeArmed) {
          closeArmed = true;
          close.textContent = L("再点一次确认", "Click again to confirm");
          setTimeout(() => {
            closeArmed = false;
            close.textContent = L("关闭这组", "Close group");
          }, 4000);
          return;
        }
        chrome.runtime.sendMessage({ type: "popup-close-group", groupId: g.groupId }, (r) => {
          if (chrome.runtime.lastError || !r || r.error) {
            const err = r?.error || chrome.runtime.lastError?.message || L("未知错误", "unknown error");
            toast(L(`失败：${err}`, `Failed: ${err}`));
            return;
          }
          toast(L(`已关闭 ${r.count} 个页面`, `Closed ${r.count} tab(s)`));
          setTimeout(() => toast(""), 4000);
          refresh();
        });
      });
      actions.append(ungroup, close);
      card.append(actions);
      target.append(card);
    }

    const hint = document.createElement("div");
    hint.className = "drag-hint";
    hint.textContent = L(
      "提示：把标签页拖进某个会话的标签组，等于允许该会话使用它。",
      "Tip: drag any tab into a session's tab group to grant that session access."
    );
    target.append(hint);
  } else if (ok) {
    const head = document.createElement("div");
    head.className = "sec-title";
    head.textContent = L("接管中的页面", "Active tabs");
    const d = document.createElement("div");
    d.className = "empty";
    d.textContent = L("当前没有会话在操作标签页", "No active AI sessions controlling tabs");
    const online = Array.isArray(s?.cluster?.profiles) ? s.cluster.profiles.filter(Boolean) : [];
    const selfId = s?.selfProfile?.profileId || null;
    if (online.length >= 2) {
      const otherActive = online
        .filter((p) => !selfId || p.profileId !== selfId)
        .reduce((sum, p) => sum + (Number(p.activeSessions) || 0), 0);
      if (otherActive > 0) {
        const note = document.createElement("div");
        note.id = "prof-other-note";
        note.className = "prof-other-note";
        note.textContent = L(
          `当前窗口空闲（其他已连接窗口正有 ${otherActive} 个活跃任务）`,
          `This window is idle (${otherActive} active ${otherActive === 1 ? "task" : "tasks"} in other open windows)`
        );
        d.append(note);
      }
    }
    target.append(head, d);
  }

  // 本机桥接已就绪、但还没有 AI 客户端连入（S.port !== null && !agentUp）：
  // 此前这一支什么都不渲染（#target 空白），现在给出明确的双语下一步提示。
  if (!ok && s && s.nativeInstalled && !s.lastDisconnect) {
    const box = document.createElement("div");
    box.className = "diag info";
    box.id = "native-ready-card";
    const title = document.createElement("b");
    title.textContent = L(
      "本机桥接已就绪，等待 AI 客户端连接",
      "Local bridge installed — waiting for your AI client"
    );
    const body = document.createElement("div");
    body.textContent = L(
      "本机组件已正常启动。请在 AI 客户端中重连 MCP（如 Claude Code 输入 /mcp）或开启新对话，连上后此处会自动变为「已连接」。",
      "Your local native host is running. Reload MCP in your AI client (e.g. /mcp in Claude Code) or start a new chat — this page updates automatically once connected."
    );
    const acts = document.createElement("div");
    acts.className = "diag-acts";
    acts.append(makeCopyBtn(L("复制给 Agent 的指令", "Copy prompt for Agent"), agentPromptText()));
    const guide = document.createElement("a");
    guide.href = "welcome.html";
    guide.target = "_blank";
    guide.textContent = L("打开引导页 ↗", "Open setup guide ↗");
    acts.append(guide);
    box.append(title, body, acts);
    target.append(box);
  } else if (!ok && s && s.lastDisconnect) {
    // 没连上时，把断开原因和下一步直接摆出来，别让人对着"未连接"发呆
    const exp = SF_I18N ? SF_I18N.explainDisconnect(s.lastDisconnect) : s.lastDisconnect;
    const box = document.createElement("div");
    box.className = "diag";
    const why = document.createElement("b");
    why.textContent = exp.why;
    const fix = document.createElement("div");
    fix.textContent = exp.fix;
    box.append(why, fix);
    if (
      s.lastDisconnect.code === "not-found" ||
      s.lastDisconnect.code === "forbidden" ||
      s.lastDisconnect.code === "exited"
    ) {
      const acts = document.createElement("div");
      acts.className = "diag-acts";
      acts.append(
        makeCopyBtn(L("复制安装命令", "Copy install command"), INSTALL_CMD),
        makeCopyBtn(L("复制给 Agent 的指令", "Copy prompt for Agent"), agentPromptText())
      );
      const guide = document.createElement("a");
      guide.href = "welcome.html";
      guide.target = "_blank";
      guide.textContent = L("打开引导页 ↗", "Open setup guide ↗");
      acts.append(guide);
      box.append(acts);
    }
    if (s.lastDisconnect.raw) {
      const raw = document.createElement("code");
      raw.textContent = s.lastDisconnect.raw;
      box.append(raw);
    }
    target.append(box);
  } else if (!ok && s) {
    // 兜底：尚未收到 lastDisconnect 且 nativeInstalled 为 false 时，仍给出引导入口，避免空白弹窗
    const box = document.createElement("div");
    box.className = "diag";
    const why = document.createElement("b");
    why.textContent = L("未连接到本机桥接组件", "Local bridge not connected");
    const fix = document.createElement("div");
    fix.textContent = L(
      "请确认已安装本机组件，或点击下方按钮复制安装命令 / 打开引导页。",
      "Make sure the local bridge is installed, or copy the setup command / open the setup guide below."
    );
    const acts = document.createElement("div");
    acts.className = "diag-acts";
    acts.append(
      makeCopyBtn(L("复制安装命令", "Copy install command"), INSTALL_CMD),
      makeCopyBtn(L("复制给 Agent 的指令", "Copy prompt for Agent"), agentPromptText())
    );
    const guide = document.createElement("a");
    guide.href = "welcome.html";
    guide.target = "_blank";
    guide.textContent = L("打开引导页 ↗", "Open setup guide ↗");
    acts.append(guide);
    box.append(why, fix, acts);
    target.append(box);
  }
}

// SW 里存的 title/url 是接管那一刻的快照；标签页此后可能导航过。
// 弹窗有 tabs 权限，直接问浏览器要当下的标题和图标，问不到（标签页已关）就用快照。
async function enrich(s) {
  const list = (s && s.sessions) || [];
  await Promise.all(
    list.map(async (t) => {
      if (!t.tabId) return;
      try {
        const live = await chrome.tabs.get(t.tabId);
        if (live.title) t.title = live.title;
        if (live.url) t.url = live.url;
        if (live.favIconUrl) t.favIconUrl = live.favIconUrl;
      } catch {}
    })
  );
  return s;
}

let renderSeq = 0;
function refresh() {
  const seq = ++renderSeq;
  chrome.runtime.sendMessage({ type: "popup-status" }, async (s) => {
    if (chrome.runtime.lastError) return render(null);
    await enrich(s);
    if (seq === renderSeq) render(s);
  });
}

let lastUpdateCheck = null;
function renderUpdateBadge() {
  const hostEl = $("update");
  if (!hostEl) return;
  hostEl.innerHTML = "";
  if (!lastUpdateCheck || !lastUpdateCheck.hasUpdate) return;
  const { current, latest, channel } = lastUpdateCheck;
  const a = document.createElement("a");
  a.href = "https://github.com/Liang-HZ/stagefinch/releases";
  a.target = "_blank";
  a.textContent = L(`新版 ${latest} →`, `v${latest} available →`);
  a.title =
    channel === "store"
      ? L(
          `当前 ${current}，落后较多——商店更新可能卡住了，去 chrome://extensions 开自动更新或重装商店版`,
          `Installed v${current} (behind multiple releases) — Chrome Web Store update may be stalled; check chrome://extensions or reinstall from store`
        )
      : L(`当前 ${current}，点击查看更新说明`, `Installed v${current} — click to view release notes`);
  hostEl.append(a);
}

(async () => {
  const current = chrome.runtime.getManifest().version;
  const res = await window.aicUpdateCheck.check(current);
  lastUpdateCheck = { ...res, current };
  renderUpdateBadge();
})();

// 关标签页不可撤销，要求点两次
let armed = false;
let armTimer = null;
function disarm() {
  armed = false;
  clearTimeout(armTimer);
  $("closeall").classList.remove("confirm");
  $("closeall").textContent = L("关闭 agent 开的所有标签页", "Close all agent-opened tabs");
}
function toast(text) {
  const t = $("toast");
  t.textContent = text;
  t.hidden = !text;
}

$("closeall").addEventListener("click", () => {
  if (!armed) {
    armed = true;
    $("closeall").classList.add("confirm");
    $("closeall").textContent = L("确定要关闭？再点一次", "Confirm close? Click again");
    armTimer = setTimeout(disarm, 4000);
    return;
  }
  disarm();
  toast(L("清理中…", "Closing tabs…"));
  chrome.runtime.sendMessage({ type: "popup-close-all" }, (r) => {
    if (chrome.runtime.lastError || !r || r.error) {
      const err = r?.error || chrome.runtime.lastError?.message || L("未知错误", "unknown error");
      toast(L(`失败：${err}`, `Failed: ${err}`));
      return;
    }
    const parts = [L(`已关闭 ${r.closedCount || 0} 个标签页`, `Closed ${r.closedCount || 0} tab(s)`)];
    if (r.releasedCount) {
      parts.push(L(`${r.releasedCount} 个你拖进来的已还给你`, `${r.releasedCount} borrowed tab(s) ungrouped`));
    }
    toast(parts.join(L("，", ", ")));
    setTimeout(() => toast(""), 4000);
    refresh();
  });
});

$("reconnect").addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "popup-reconnect" }, () => setTimeout(refresh, 300));
});

// 「解除全部托管」影响所有会话（agent 的下一步会失败、要重新接管），做成图标后
// 误触面变大了，跟 closeall 一样要点两次——但状态各自独立，别互相解除武装
let releaseArmed = false;
let releaseTimer = null;
function releaseDefaultTitle() {
  return L(
    "解除全部托管：所有页面从所有会话解除接管，页面全保留；agent 需要重新接管才能继续",
    "Release all controlled tabs across sessions (tabs stay open; agents must reclaim them)"
  );
}
function disarmRelease() {
  releaseArmed = false;
  clearTimeout(releaseTimer);
  $("release").classList.remove("confirm");
  $("release").title = releaseDefaultTitle();
}
$("release").addEventListener("click", () => {
  if (!releaseArmed) {
    releaseArmed = true;
    $("release").classList.add("confirm");
    $("release").title = L("再点一次确认：解除全部托管", "Click again to confirm: release all controlled tabs");
    toast(
      L(
        "再点一次「解除全部托管」确认：页面全保留，agent 需重新接管",
        "Click Release all again to confirm: tabs stay open, agents must reclaim"
      )
    );
    releaseTimer = setTimeout(() => {
      disarmRelease();
      toast("");
    }, 4000);
    return;
  }
  disarmRelease();
  chrome.runtime.sendMessage({ type: "popup-release" }, () => {
    toast(L("已解除全部托管", "Released all controlled tabs"));
    setTimeout(() => toast(""), 3000);
    setTimeout(refresh, 200);
  });
});
$("reload").addEventListener("click", () => {
  toast(L("重载中…约 1-2 秒", "Reloading… (~1-2s)"));
  chrome.runtime.sendMessage({ type: "popup-reload" }, () => {
    setTimeout(() => {
      toast("");
      refresh();
    }, 2000);
  });
});

// 操作光标开关。只在这里改，不做成 MCP 工具——它是给人调的偏好，不是模型该决定的事
$("cursor").addEventListener("change", (e) => {
  chrome.runtime.sendMessage({ type: "popup-cursor", on: e.target.checked }, (r) => {
    if (!chrome.runtime.lastError && r) $("cursor").checked = !!r.on;
  });
});
chrome.runtime.sendMessage({ type: "popup-cursor" }, (r) => {
  if (!chrome.runtime.lastError && r) $("cursor").checked = !!r.on;
});

// 「打开 agent 窗口」：只有用户点了才 focus + 全屏化。
$("openwin").addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "popup-open-agent-window" }, () => window.close());
});

// 独立窗口开关。同光标开关的讲究：以 SW 回报的状态为准，不停在假状态上
$("sepwin").addEventListener("change", (e) => {
  chrome.runtime.sendMessage({ type: "popup-sepwin", on: e.target.checked }, (r) => {
    if (!chrome.runtime.lastError && r) $("sepwin").checked = !!r.on;
  });
});
chrome.runtime.sendMessage({ type: "popup-sepwin" }, (r) => {
  if (!chrome.runtime.lastError && r) $("sepwin").checked = !!r.on;
});

// 工具档位。真源是 ~/.stagefinch/config.json（经 SW → host 落盘），这里不留副本。
let lastCfgState = null;
function cfgShow(r, changed) {
  lastCfgState = { r, changed };
  const hint = $("cfghint");
  const tiers = document.getElementById("profile");
  if (!r || !r.ok) {
    tiers.classList.add("off");
    hint.textContent = (r && r.error) || L("读不到配置", "Unable to read config");
    return;
  }
  tiers.classList.remove("off");
  if (r.value?.chromeProfiles) {
    profConfigCache = r.value.chromeProfiles;
    if (lastStatus) renderProfiles(lastStatus);
  }
  const cur = r.value?.tools?.profile || "full";
  for (const el of tiers.querySelectorAll("input")) el.checked = el.value === cur;
  const extras = (r.value?.tools?.disable || []).length;
  hint.textContent = changed
    ? L(
        "已保存，立即生效。agent 那边没跟上的话，重启那个客户端。",
        "Saved and active immediately. If your AI client still lists old tools, reload MCP or restart it."
      )
    : extras
      ? L(`另有 ${extras} 个工具在 config.json 里被单独关掉`, `${extras} additional tool(s) disabled in config.json`)
      : "";
}
document.getElementById("profile").addEventListener("change", (e) => {
  chrome.runtime.sendMessage({ type: "popup-config", patch: { tools: { profile: e.target.value } } }, (r) => {
    if (!chrome.runtime.lastError) cfgShow(r, true);
  });
});
chrome.runtime.sendMessage({ type: "popup-config" }, (r) => {
  if (!chrome.runtime.lastError) cfgShow(r, false);
});

const submitSelfPrefs = () => {
  if (profPrefsSaving) return;
  saveProfileMeta(null, $("prof-prefs-label")?.value || "", $("prof-prefs-note")?.value || "");
};
if ($("prof-prefs-label")) {
  $("prof-prefs-label").addEventListener("input", () => {
    profPrefsDirty = true;
  });
  $("prof-prefs-label").addEventListener("keydown", (e) => {
    if (e.key === "Enter") submitSelfPrefs();
  });
  $("prof-prefs-label").addEventListener("blur", () => {
    if (profPrefsDirty) submitSelfPrefs();
  });
}
if ($("prof-prefs-note")) {
  $("prof-prefs-note").addEventListener("input", () => {
    profPrefsDirty = true;
  });
  $("prof-prefs-note").addEventListener("keydown", (e) => {
    if (e.key === "Enter") submitSelfPrefs();
  });
  $("prof-prefs-note").addEventListener("blur", () => {
    if (profPrefsDirty) submitSelfPrefs();
  });
}
if ($("prof-prefs-save")) {
  $("prof-prefs-save").addEventListener("click", submitSelfPrefs);
}
if ($("prof-prefs-jump-btn")) {
  $("prof-prefs-jump-btn").addEventListener("click", () => {
    profDrawerOpen = true;
    rerender();
    $("tab-tasks")?.click();
    window.scrollTo?.(0, 0);
  });
}
if ($("prof-share-hosts")) {
  $("prof-share-hosts").addEventListener("change", (e) => {
    setShareHostsEnabled(!!e.target.checked, e.target);
  });
}

// 凭据借出：cookie 导出的按域授权面板。
function cgRow(cls) {
  const d = document.createElement("div");
  d.className = "cg-row" + (cls ? " " + cls : "");
  return d;
}
function cgBtn(text, cls, title, onClick) {
  const b = document.createElement("button");
  b.textContent = text;
  if (cls) b.className = cls;
  if (title) b.title = title;
  b.addEventListener("click", onClick);
  return b;
}

let lastCgState = null;
function cgShow(r) {
  lastCgState = r;
  const askBox = $("cgask");
  const grantBox = $("cggrants");
  const hint = $("cghint");
  askBox.innerHTML = "";
  grantBox.innerHTML = "";
  if (!r || r.error) {
    askBox.hidden = grantBox.hidden = true;
    hint.textContent = r?.error
      ? L(`读不到授权名单：${r.error}（读不到一律按拒绝处理）`, `Could not read approvals: ${r.error} (fail-closed)`)
      : "";
    return;
  }

  const asks = r.asks || [];
  askBox.hidden = !asks.length;
  for (const a of asks) {
    const row = cgRow();
    const top = document.createElement("div");
    top.className = "cg-dom";
    const d = document.createElement("span");
    d.className = "d";
    d.textContent = a.domain;
    d.title = a.domain;
    const n = document.createElement("span");
    n.className = "n";
    n.textContent = L(`${a.n} 条 cookie`, `${a.n} ${a.n === 1 ? "cookie" : "cookies"}`);
    top.append(d, n);
    if (a.sensitive) {
      const tag = document.createElement("span");
      tag.className = "cg-tag";
      tag.textContent = L("敏感", "Sensitive");
      tag.title = L(
        "银行 / 支付 / 券商这类域只给一次性授权，不进长期名单——下次还要再点一次。",
        "Financial / payment domains allow one-time approval only and are never saved long-term."
      );
      top.append(tag);
    }
    row.append(top);
    const who = [a.agent, a.label].filter(Boolean).join(" · ");
    if (who) {
      const w = document.createElement("div");
      w.className = "cg-who";
      w.textContent = who;
      w.title = who;
      row.append(w);
    }
    const acts = document.createElement("div");
    acts.className = "cg-acts";
    if (!a.sensitive) {
      acts.append(
        cgBtn(
          L("允许", "Allow"),
          "ok",
          L(
            `以后这个 agent 导出 ${a.domain} 的 cookie 不再问你（30 天后失效，随时可以在下面撤销）`,
            `Allow exporting cookies for ${a.domain} without asking again (expires in 30 days; revoke anytime below)`
          ),
          () => cgSend("allow", a.domain)
        )
      );
    }
    acts.append(
      cgBtn(
        L("只这一次", "Once"),
        a.sensitive ? "ok" : "",
        L("只放行接下来这一次导出，用掉即失效（5 分钟内没用也失效）", "Allow only the next export (expires after use or 5 minutes)"),
        () => cgSend("once", a.domain)
      ),
      cgBtn(
        L("拒绝", "Deny"),
        "",
        L("把这条待授权划掉。agent 那边已经被拒过了，这只是清掉这条记录", "Dismiss this pending request"),
        () => cgSend("deny", a.domain)
      )
    );
    row.append(acts);
    askBox.append(row);
  }

  const grants = [...(r.grants || []), ...(r.onceGrants || [])];
  grantBox.hidden = !grants.length;
  for (const g of grants) {
    const row = cgRow("granted");
    const d = document.createElement("span");
    d.className = "d";
    d.textContent = g.domain;
    d.title = g.domain;
    row.append(d);
    if (g.once) {
      const tag = document.createElement("span");
      tag.className = "cg-tag";
      tag.textContent = L("一次性", "One-time");
      tag.title = L("只够用一次，用掉或 5 分钟后自动失效", "Valid for one export or 5 minutes");
      row.append(tag);
    }
    row.append(
      cgBtn(
        L("撤销", "Revoke"),
        "rel-btn",
        L(`以后再导出 ${g.domain} 的 cookie 要重新问你`, `Require approval again before exporting cookies for ${g.domain}`),
        () => cgSend("revoke", g.domain)
      )
    );
    grantBox.append(row);
  }

  hint.textContent = asks.length
    ? L(
        "有 agent 在申请借用你的登录态。允许之后让它原样重跑那一次调用即可。",
        "An AI agent requested cookie access. After approving, ask it to retry that tool call."
      )
    : grants.length
      ? L(
          "已授权的域，agent 导出它们的 cookie 时不再问你。授权 30 天后自动失效。",
          "Approved domains can export cookies without prompting again. Approvals expire after 30 days."
        )
      : L(
          "agent 导出 cookie 明文（等于可直接冒用的登录态）默认被拒；它申请哪个域，这里就出现哪个域。",
          "Cookie exports are denied by default. Any domain requested by an agent appears here for your approval."
        );
}

function cgSend(action, domain) {
  chrome.runtime.sendMessage({ type: "popup-cookie-gate", action, domain }, (r) => {
    if (chrome.runtime.lastError) return cgShow({ error: chrome.runtime.lastError.message });
    cgShow(r);
  });
}

function applyLang() {
  if (SF_I18N) SF_I18N.applyDom(document);
  if (!armed) $("closeall").textContent = L("关闭 agent 开的所有标签页", "Close all agent-opened tabs");
  if (!releaseArmed) $("release").title = releaseDefaultTitle();
  if (lastStatus !== undefined) render(lastStatus);
  if (lastCfgState) cfgShow(lastCfgState.r, lastCfgState.changed);
  if (lastCgState) cgShow(lastCgState);
  renderUpdateBadge();
}

const langToggle = $("langToggle");
if (langToggle && SF_I18N) {
  langToggle.addEventListener("click", () => SF_I18N.toggleLang());
}
if (SF_I18N) {
  SF_I18N.init(applyLang);
}
applyLang();

cgSend(null);
setInterval(() => cgSend(null), 2000);

refresh();
setInterval(refresh, 1500);
