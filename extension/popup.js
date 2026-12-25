/*
 * 扩展弹窗（popup.html）的脚本：显示与 agent 的连接状态、按会话列出 agent 正开着的
 * 标签页，并给出接管/交还、关页、解除全部托管、操作光标与独立窗口开关、工具档位、
 * 凭据借出授权这几个入口。
 * 数据一律经 chrome.runtime.sendMessage 向 service worker 要（popup-* 系列消息），
 * 弹窗自己不持有状态：状态 1.5s 轮询一轮，待授权列表 2s 一轮。
 */
const $ = (id) => document.getElementById(id);

// 状态在标签条上是靠**组的颜色**表达的（0.41.0 起不再用 emoji 前缀），这里跟着走：
// 卡片上那个小圆点就是那个颜色。文字只在异常态出现——「进行中」是默认，不值得占一行。
const CHIP_TEXT = { attention: "需要你", failed: "失败" };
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

const SURFACE_TEXT = { cli: "CLI", app: "桌面端" };

/*
 * 「谁在开这一组」——四段身份，最多占两行：
 *
 *   Claude Code · 桌面端 · agent-in-chrome     ← 谁、什么形态、开在哪
 *   修 sid 漂移与组认领                         ← 这段对话叫什么
 *
 * 每一段都是别人给的任意字符串，只用 textContent，不拼 HTML。
 */
/**
 * 为什么这么分行：前一行是「定位到哪个窗口」用的，三段都短，合起来还没有任务名长；
 * 会话标题是句自然语言，长度不可控，跟它们挤在一行会把品牌顶出可视区——而品牌
 * **绝不能截断**（「Claude De…」分不出 Claude Code 还是 Claude 桌面端，那就白显示了）。
 * 所以第一行里只有工作区名可以省略号，第二行整行可以省略号，品牌和形态永远完整。
 *
 * 做成静音文字而不是彩色 chip：它是身份，不是状态。状态那几个 chip（失败 / 需要你 /
 * 休眠）要能在一列卡片里跳出来，多一个同样醒目的东西就没人跳得出来了。
 */
function agentTag(t) {
  const frag = document.createDocumentFragment();
  const surface = SURFACE_TEXT[t.agentSurface] || null;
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
      // 分隔点跟工作区同一个文本节点，前面那格空白由 flex 的 gap 给：
      // 写成 " · xxx" 的话，行首那个空格会被折叠掉，显示成「CLI· xxx」
      ws.textContent = (who ? "· " : "") + t.agentWorkspace;
      line.append(ws);
    }
    // 悬浮层只放卡片上**没有**的信息：版本号，和工作区的完整名字（卡片上可能被
    // 省略号截断）连同它是仓库还是普通目录。品牌/形态/自报原文都不进来——前两样
    // 卡片上就写着，自报原文是排查素材不是给用户的信息（要查去 popup-status 里看）
    const tip = [];
    if (t.agentVersion) tip.push(`版本 ${t.agentVersion}`);
    if (t.agentWorkspace) {
      tip.push(`${t.agentWorkspaceKind === "git" ? "Git 仓库" : "工作目录"}：${t.agentWorkspace}`);
    }
    if (tip.length) line.title = tip.join("\n");
    frag.append(line);
  }
  // 会话名这一行还带上「这会儿是谁在动」：主会话派出去的 subagent 和主会话共用同一个
  // 会话（客户端不给 subagent 单独的会话 id），卡片上只写主会话名的话，用户看到的是
  // 一张永远显示着主会话名的卡，分不出正在开页的是主会话还是哪一路子任务。
  // 两段一起写成「主会话名 › 子任务名」：前面那段回答「我哪个窗口的对话」，
  // 后面那段回答「那段对话里的哪一路」。哪一段没有就只写另一段。
  if (t.agentSession || t.agentTask) {
    const line = document.createElement("div");
    line.className = "agent asess";
    line.textContent = [t.agentSession, t.agentTask].filter(Boolean).join(" › ");
    const tip = [];
    if (t.agentSession) tip.push(`这段对话的标题：${t.agentSession}`);
    if (t.agentTask) tip.push(`正在动手的子任务：${t.agentTask}${t.agentTaskType ? `（${t.agentTaskType}）` : ""}`);
    line.title = tip.join("\n");
    frag.append(line);
  }
  return frag;
}

// 勾选放开模式：sessionKey -> Map(tabId -> 是否勾选)。放在 render 外面，
// 1.5s 轮询重画整个列表时勾选状态不能跟着丢
const selecting = new Map();
// 多配置文件面板交互状态（放在 render 外面，1.5s 轮询重画时不冲掉展开与内联编辑态）
const PROFILE_DOT_KEYS = ["blue", "green", "purple", "orange", "cyan", "pink"];
let profDrawerOpen = false;
let profDrawerEditing = false;
let profDrawerDraft = { label: "", note: "" };
let profPrefsDirty = false;
let profPrefsSaving = false;
let profConfigCache = null;

function profileDotColor(profileId) {
  const s = String(profileId || "");
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619) >>> 0;
  return GROUP_CSS[PROFILE_DOT_KEYS[h % PROFILE_DOT_KEYS.length]];
}

function profileDisplayName(p) {
  const label = typeof p?.label === "string" ? p.label.trim() : "";
  if (label) return label;
  return p?.profileId ? `未命名 · ${p.profileId}` : "未命名";
}

function profileActivityText(p) {
  const active = Number(p?.activeSessions) || 0;
  const held = Number(p?.heldTabCount);
  const open = Number(p?.openTabCount) || 0;
  if (active > 0) {
    const pages = Number.isFinite(held) && held > 0 ? held : open;
    return pages > 0 ? `${active} 任务 · ${pages} 页` : `${active} 任务`;
  }
  return "空闲";
}

function isInputFocused(el) {
  return !!(el && typeof document !== "undefined" && document.activeElement === el);
}

function setDefaultProfile(profileId) {
  chrome.runtime.sendMessage({ type: "popup-profile-set-default", profileId }, (r) => {
    if (chrome.runtime.lastError || !r || !r.ok) {
      toast(`设置默认失败：${r?.error || chrome.runtime.lastError?.message || "未知错误"}`);
      setTimeout(() => toast(""), 4000);
      return;
    }
    toast(profileId ? "已更新默认配置文件" : "已取消默认配置文件");
    setTimeout(() => toast(""), 3000);
    refresh();
  });
}

function saveSelfProfile(label, note, onDone) {
  profPrefsSaving = true;
  chrome.runtime.sendMessage({ type: "popup-profile-save", label, note }, (r) => {
    profPrefsSaving = false;
    const hint = $("prof-prefs-hint");
    if (chrome.runtime.lastError || !r) {
      const msg = chrome.runtime.lastError?.message || "未知错误";
      if (hint) hint.textContent = `保存失败：${msg}`;
      toast(`保存失败：${msg}`);
      setTimeout(() => toast(""), 4000);
      if (onDone) onDone(false);
      return;
    }
    profPrefsDirty = false;
    if (r.ok) {
      if (r.value?.chromeProfiles) profConfigCache = r.value.chromeProfiles;
      if (hint) hint.textContent = "已保存";
      toast("配置文件信息已保存");
      setTimeout(() => {
        if (hint && hint.textContent === "已保存") hint.textContent = "";
        toast("");
      }, 3000);
      if (onDone) onDone(true);
      refresh();
    } else if (r.savedLocalOnly) {
      if (hint) hint.textContent = "已暂存本机，连上后同步";
      toast("已暂存本机（未连上本机组件，连上后自动同步）");
      setTimeout(() => toast(""), 4000);
      if (onDone) onDone(true);
      refresh();
    } else {
      if (hint) hint.textContent = r.error || "保存失败";
      toast(`保存失败：${r.error || "未知错误"}`);
      setTimeout(() => toast(""), 4000);
      if (onDone) onDone(false);
    }
  });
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

  // 偏好页的「当前配置文件」区块（单配置下也可用，方便提前命名）
  const prefsName = $("prof-prefs-name");
  if (prefsName) prefsName.textContent = selfLabel || "未命名";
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
  const shareEl = $("prof-share-hosts");
  if (shareEl && !profPrefsSaving) shareEl.checked = !!shareHosts;

  if (!strip || !drawer) return;
  // 单配置在线：零视觉变化，保持 [hidden]
  if (online.length < 2) {
    profDrawerOpen = false;
    profDrawerEditing = false;
    strip.hidden = true;
    strip.innerHTML = "";
    drawer.hidden = true;
    drawer.innerHTML = "";
    return;
  }

  const defaultId = cluster?.defaultProfileId || null;
  const selfObj = selfInCluster || selfProfile || online[0];
  const selfIsDefault = !!(selfId && defaultId === selfId) || !!selfObj?.isDefault;

  strip.hidden = false;
  strip.innerHTML = "";
  const dot = document.createElement("span");
  dot.className = "pdot";
  dot.style.setProperty("--pc", profileDotColor(selfObj?.profileId));
  const pname = document.createElement("span");
  pname.className = "pname";
  pname.textContent = profileDisplayName(selfObj);
  pname.title = [selfObj?.label || selfObj?.profileId || "", selfObj?.note || ""].filter(Boolean).join(" — ");
  strip.append(dot, pname);
  if (selfIsDefault) {
    const defChip = document.createElement("span");
    defChip.className = "pchip";
    defChip.textContent = "默认";
    strip.append(defChip);
  }
  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "prof-toggle";
  toggle.setAttribute("aria-expanded", String(profDrawerOpen));
  toggle.setAttribute("aria-controls", "prof-drawer");
  toggle.textContent = `共 ${online.length} 个在线 ${profDrawerOpen ? "▴" : "▾"}`;
  toggle.addEventListener("click", () => {
    profDrawerOpen = !profDrawerOpen;
    if (!profDrawerOpen) profDrawerEditing = false;
    rerender();
  });
  strip.append(toggle);

  drawer.hidden = !profDrawerOpen;
  if (!profDrawerOpen) {
    drawer.innerHTML = "";
    return;
  }
  // 正在内联编辑时跳过重绘抽屉 DOM，避免 1.5s 轮询打断输入与焦点
  if (profDrawerEditing && drawer.querySelector && drawer.querySelector(".prof-edit")) {
    return;
  }
  drawer.innerHTML = "";

  const ordered = [
    ...(selfInCluster ? [selfInCluster] : []),
    ...online.filter((p) => !selfInCluster || p.profileId !== selfInCluster.profileId),
  ];
  const selfVersion = s?.version || "";

  for (const p of ordered) {
    const isSelf = !!(selfId && p.profileId === selfId);
    const isDef = !!(defaultId && p.profileId === defaultId) || !!p.isDefault;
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
    rname.textContent = profileDisplayName(p);
    rname.title = p.profileId || "";
    top.append(rdot, rname);

    if (isSelf) {
      const curChip = document.createElement("span");
      curChip.className = "pchip cur";
      curChip.textContent = "当前";
      top.append(curChip);
    } else if (p.version && selfVersion && p.version !== selfVersion) {
      const warnChip = document.createElement("span");
      warnChip.className = "pchip warn";
      warnChip.textContent = `v${p.version}`;
      warnChip.title = `该配置文件扩展版本为 v${p.version}，与当前 v${selfVersion} 不一致`;
      top.append(warnChip);
    }

    const acts = document.createElement("div");
    acts.className = "prof-acts";
    if (isDef) {
      const defChip = document.createElement("span");
      defChip.className = "pchip";
      defChip.textContent = "默认";
      acts.append(defChip);
    } else if (p.profileId) {
      const defBtn = document.createElement("button");
      defBtn.type = "button";
      defBtn.className = "prof-btn";
      defBtn.textContent = "设为默认";
      defBtn.addEventListener("click", () => setDefaultProfile(p.profileId));
      acts.append(defBtn);
    }
    if (isSelf) {
      const editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.className = "prof-btn";
      editBtn.textContent = profDrawerEditing ? "取消" : "编辑";
      editBtn.addEventListener("click", () => {
        profDrawerEditing = !profDrawerEditing;
        if (profDrawerEditing) {
          profDrawerDraft = { label: p.label || "", note: p.note || "" };
        }
        drawer.innerHTML = "";
        rerender();
      });
      acts.append(editBtn);
    }
    top.append(acts);
    row.append(top);

    if (isSelf && profDrawerEditing) {
      const form = document.createElement("div");
      form.className = "prof-edit";
      const inLabel = document.createElement("input");
      inLabel.type = "text";
      inLabel.className = "prof-input";
      inLabel.maxLength = 40;
      inLabel.placeholder = "配置文件名称（建议 ≤24 字）";
      inLabel.value = profDrawerDraft.label;
      inLabel.addEventListener("input", () => {
        profDrawerDraft.label = inLabel.value;
      });
      const inNote = document.createElement("input");
      inNote.type = "text";
      inNote.className = "prof-input";
      inNote.maxLength = 120;
      inNote.placeholder = "用途备注（建议 ≤80 字）";
      inNote.value = profDrawerDraft.note;
      inNote.addEventListener("input", () => {
        profDrawerDraft.note = inNote.value;
      });
      const submitEdit = () => {
        saveSelfProfile(inLabel.value, inNote.value, (ok) => {
          if (ok) {
            profDrawerEditing = false;
            drawer.innerHTML = "";
          }
        });
      };
      const onKey = (ev) => {
        if (ev.key === "Enter") submitEdit();
        else if (ev.key === "Escape") {
          profDrawerEditing = false;
          drawer.innerHTML = "";
          rerender();
        }
      };
      inLabel.addEventListener("keydown", onKey);
      inNote.addEventListener("keydown", onKey);

      const editActs = document.createElement("div");
      editActs.className = "prof-edit-acts";
      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "prof-btn";
      cancelBtn.textContent = "取消";
      cancelBtn.addEventListener("click", () => {
        profDrawerEditing = false;
        drawer.innerHTML = "";
        rerender();
      });
      const saveBtn = document.createElement("button");
      saveBtn.type = "button";
      saveBtn.className = "prof-btn pri";
      saveBtn.textContent = "保存";
      saveBtn.addEventListener("click", submitEdit);
      editActs.append(cancelBtn, saveBtn);
      form.append(inLabel, inNote, editActs);
      row.append(form);
    } else {
      if (p.note) {
        const noteEl = document.createElement("div");
        noteEl.className = "prof-note";
        noteEl.textContent = p.note;
        noteEl.title = p.note;
        row.append(noteEl);
      }
      const meta = document.createElement("div");
      meta.className = "prof-meta";
      const parts = [profileActivityText(p)];
      if (p.browser) parts.push(p.browser);
      if (Number(p.cookieAsks) > 0) parts.push(`${p.cookieAsks} 待授权`);
      if (p.profileId) parts.push(p.profileId);
      meta.textContent = parts.join(" · ");
      row.append(meta);
    }
    drawer.append(row);
  }

  if (cluster?.offlineDefault) {
    const od = cluster.offlineDefault;
    const row = document.createElement("div");
    row.className = "prof-row offline";
    const top = document.createElement("div");
    top.className = "prof-top";
    const rdot = document.createElement("span");
    rdot.className = "pdot";
    rdot.style.setProperty("--pc", profileDotColor(od.profileId));
    const rname = document.createElement("span");
    rname.className = "pname";
    rname.textContent = `${profileDisplayName(od)} · 当前离线`;
    const defChip = document.createElement("span");
    defChip.className = "pchip";
    defChip.textContent = "默认";
    const acts = document.createElement("div");
    acts.className = "prof-acts";
    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "prof-btn";
    clearBtn.textContent = "取消默认";
    clearBtn.addEventListener("click", () => setDefaultProfile(null));
    acts.append(defChip, clearBtn);
    top.append(rdot, rname, acts);
    row.append(top);
    drawer.append(row);
  }
}

// 最近一次的状态，勾选交互要立刻重画，不等下一轮轮询
let lastStatus = null;
function rerender() {
  if (lastStatus !== undefined) render(lastStatus);
}

function render(s) {
  lastStatus = s;
  const ok = s && s.connected;
  $("status").className = "status " + (ok ? "on" : "off");
  // 文案与 about.js 保持一字不差：同一个 popup-status.connected，两处说法不同
  // 只会让人以为是两回事。「链路未通」把 host 起来了但连不上 agent 那种情况也罩住了
  $("state").textContent = ok ? "已连接 agent" : "未连接（agent 未运行或链路未通）";
  // 修理动作只在坏的时候出现：连接正常时「立即重连」是空操作，不该占人的注意力
  $("reconnect").hidden = !!ok;
  // 版本号照实显示：重载完看它变没变，是确认「这次改动生效了没有」最直接的办法
  $("version").textContent = s && s.version ? `v${s.version}` : "";
  renderProfiles(s);
  const target = $("target");
  target.innerHTML = "";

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
  // 不显示它们，用户看到的就是「列表空了页面还在」——那正是要消灭的状态不一致
  const orphans = (s && s.orphans) || [];
  // 有专属窗口才给「打开 agent 窗口」这个入口——没有的时候按钮点了也没意义
  const openWin = $("openwin");
  if (openWin) openWin.hidden = !(s && s.agentWindow && s.agentWindow.id != null);

  if (groups.size || orphans.length) {
    const head = document.createElement("div");
    head.className = "sec-title";
    head.append("接管中");
    const count = document.createElement("span");
    count.className = "count";
    // 页数和任务数是两个不同的量，只报一个数用户会拿它当另一个
    const nTabs = list.length + orphans.reduce((n, g) => n + g.tabs.length, 0);
    count.textContent = `${nTabs} 个页面 · ${groups.size + orphans.length} 个任务`;
    head.append(count);
    target.append(head);

    for (const [key, tabs] of groups.entries()) {
      const first = tabs[0];
      const card = document.createElement("div");
      // 异常态整卡染色：一个小 chip 在一列卡片里根本跳不出来。休眠不染色——
      // 它不是问题，只是「这里暂时没人」，褪色的圆点已经说清楚了
      card.className =
        "sess" + (first.state === "failed" ? " bad" : first.state === "attention" ? " warn" : "") + (first.dormant ? " dormant" : "");
      if (GROUP_CSS[first.color]) card.style.setProperty("--sc", GROUP_CSS[first.color]);

      const sel = selecting.get(key);
      if (sel) {
        card.classList.add("selecting");
        // 勾选期间冒出来的新标签页默认勾上（和进入勾选模式时的默认全选一致）
        for (const t of tabs) if (!sel.has(t.tabId)) sel.set(t.tabId, true);
      }

      const headRow = document.createElement("div");
      headRow.className = "sess-head";
      if (sel) {
        // 会话旁边的复选框 = 全选开关：勾它全选，任何一个页面取消它就跟着取消
        const allCb = document.createElement("input");
        allCb.type = "checkbox";
        allCb.checked = tabs.every((t) => sel.get(t.tabId) !== false);
        allCb.title = "全选/全不选这个任务的页面";
        allCb.addEventListener("change", () => {
          for (const t of tabs) sel.set(t.tabId, allCb.checked);
          rerender();
        });
        headRow.append(allCb);
      }
      // 状态色点：和标签条上那个胶囊同色，两处一眼对得上
      const dot = document.createElement("span");
      dot.className = "sdot";
      const label = document.createElement("span");
      label.className = "label";
      label.textContent = first.label || first.title || "(无标题)";
      label.title = first.label || "";
      // 任务名底下挂一行「谁在开」：标签条上只有颜色和任务名，同时开着 Claude Code
      // 和 Cursor 时那两样都答不了这个问题
      const titleCol = document.createElement("div");
      titleCol.className = "sess-title";
      titleCol.append(label);
      titleCol.append(agentTag(first));
      headRow.append(dot, titleCol);
      // 休眠的说清楚，否则用户只看到一个褪色的点，不知道是坏了还是没人管
      if (first.dormant) {
        const chip = document.createElement("span");
        chip.className = "chip dormant";
        chip.textContent = "休眠";
        chip.title = "这个任务的 agent 进程已经退出。页面先留着（对话可能还没结束），闲置一段时间后自动回收；你还在看的页不会被关。";
        headRow.append(chip);
      } else if (CHIP_TEXT[first.state]) {
        const chip = document.createElement("span");
        chip.className = "chip " + first.state;
        chip.textContent = CHIP_TEXT[first.state];
        headRow.append(chip);
      }
      if (!sel) {
        // 页数放在这里而不是数下面几行：卡片折起来看不见行数，这个数是唯一的线索
        const n = document.createElement("span");
        n.className = "tabn";
        n.textContent = `${tabs.length} 页`;
        headRow.append(n);
        // 你接管中的页给一个「交还」的出口；其余的给「手动接管」的入口。
        // 这对按钮取代了旧的「放开」：接管是暂停不是放弃——页面留在会话里，
        // AI 再碰它会被明确叫停，你点「交给AI接管」（或直接叫它继续）就恢复
        const heldIds = tabs.filter((t) => t.held).map((t) => t.tabId);
        if (heldIds.length) {
          const back = document.createElement("button");
          back.className = "rel-btn";
          back.textContent = "交给AI接管";
          back.title = "把你接管中的页面立即交还给 agent：调试提示条和光晕马上回来，它可以继续操作。";
          back.addEventListener("click", () => {
            chrome.runtime.sendMessage({ type: "popup-unhold-tabs", tabIds: heldIds }, (r) => {
              if (chrome.runtime.lastError || !r || r.error) {
                toast(`失败：${r?.error || chrome.runtime.lastError?.message || "未知错误"}`);
                return;
              }
              toast(`已交还 ${r.count} 个标签页`);
              setTimeout(() => toast(""), 4000);
              refresh();
            });
          });
          headRow.append(back);
        }
        const takeable = tabs.filter((t) => !t.held);
        if (takeable.length === 1) {
          // 只有一页可接：直接接管，不摆一个只有一项可勾的选择题
          const rel = document.createElement("button");
          rel.className = "rel-btn";
          rel.textContent = "手动接管";
          rel.title =
            "暂时从 agent 手里接过这个页面：调试提示条立刻消失，你可以随意操作；agent 再碰它会被明确告知「用户接管中，等他说继续」。页面留在会话里，随时可以交还。";
          rel.addEventListener("click", () => {
            chrome.runtime.sendMessage({ type: "popup-hold-tabs", tabIds: [takeable[0].tabId] }, (r) => {
              if (chrome.runtime.lastError || !r || r.error) {
                toast(`失败：${r?.error || chrome.runtime.lastError?.message || "未知错误"}`);
                return;
              }
              toast("已接管，agent 会被告知等你交还");
              setTimeout(() => toast(""), 4000);
              refresh();
            });
          });
          headRow.append(rel);
        } else if (takeable.length > 1) {
          const rel = document.createElement("button");
          rel.className = "rel-btn";
          // 省略号 = 这一步只是打开勾选，还没接管任何页面
          rel.textContent = "手动接管…";
          rel.title =
            "暂时从 agent 手里接过页面：点击后勾选要接管的页，再点「手动接管已选页面」生效。接管后调试提示条消失、你可以随意操作，agent 会被明确告知「用户接管中，等他说继续」。页面留在会话里，随时可以交还。";
          rel.addEventListener("click", () => {
            // 默认一页都不勾：接管是明确的意图，让用户自己点名，而不是替他全选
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
          cb.disabled = !!t.held; // 已经在你手上的页没有再接管一说
          cb.addEventListener("change", () => {
            sel.set(t.tabId, cb.checked);
            rerender();
          });
          row.append(cb);
        }
        // 标题和域名并成一行：两行一页时三五个页就把弹窗撑到要滚动，
        // 而域名只是佐证，不值得单占一行的高度
        const meta = document.createElement("div");
        meta.className = "tmeta";
        const title = document.createElement("span");
        title.className = "ttitle";
        title.textContent = t.title || "(无标题)";
        const h = document.createElement("span");
        h.className = "thost";
        h.textContent = host(t.url);
        meta.title = `${t.title || ""}\n${t.url || ""}`;
        meta.append(title, h);
        // 这一页当初是哪个子任务开的。并行子任务共用一张卡时，这是唯一分得清
        // 「哪几页是谁的」的地方——卡头那行只说得出此刻在动手的那个
        if (t.openedBy) {
          const by = document.createElement("span");
          by.className = "tby";
          by.textContent = `· ${t.openedBy}`;
          by.title = `这个页面由子任务「${t.openedBy}」打开`;
          meta.append(by);
        }
        row.append(favicon(t), meta);
        if (t.held) {
          const chip = document.createElement("span");
          chip.className = "chip held";
          chip.textContent = "你接管中";
          chip.title = "你正在手动操作这个页面，agent 对它的操作会被叫停。点上方「交给AI接管」交还。";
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
        go.textContent = picked.length ? `手动接管已选页面（${picked.length}）` : "先勾选要接管的页面";
        go.title = "从 agent 手里接过勾选的页面：页面保持打开、留在会话里，agent 的操作会被叫停，直到你交还";
        go.disabled = picked.length === 0;
        go.addEventListener("click", () => {
          chrome.runtime.sendMessage({ type: "popup-hold-tabs", tabIds: picked }, (r) => {
            if (chrome.runtime.lastError || !r || r.error) {
              toast(`失败：${r?.error || chrome.runtime.lastError?.message || "未知错误"}`);
              return;
            }
            selecting.delete(key);
            toast(`已接管 ${r.count} 个标签页，agent 会被告知等你交还`);
            setTimeout(() => toast(""), 4000);
            refresh();
          });
        });
        const cancel = document.createElement("button");
        cancel.textContent = "取消";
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
      label.textContent = g.title || "(无标题)";
      const dot = document.createElement("span");
      dot.className = "sdot";
      const chip = document.createElement("span");
      chip.className = "chip orphan";
      // 「遗留」和「待认领」是两种处境，混成一个词会让人以为扩展重载后组就废了：
      // 账本上还记着是谁开的、又在认回窗口期内的，原主下一次调用就会把它连同
      // 里面的页认回去（见 sw.js 的 reclaimForSid）。这时候自动解散那条路也让着它，
      // 所以它会在列表里多待一会儿——不说清楚，用户看到的就是「遗留组变多了」
      chip.textContent = g.reclaimable ? "待认领" : "遗留";
      chip.title = g.reclaimable
        ? "扩展重载过，会话表清空了；这组的 agent 只要再有一次调用就会把它认回去。等不及就用下面两个按钮自己处置。"
        : "扩展重载或浏览器重启前留下的 agent 标签组，现在没有会话在管它";
      // 会话表已经空了，名字是建组时记在组账本上的——「这组是谁留下的」往往
      // 正是用户决定解散还是关掉时想知道的那一条
      const titleCol = document.createElement("div");
      titleCol.className = "sess-title";
      titleCol.append(label);
      // 身份四段全从组账本上取（会话表早空了）。老账本条目只记过品牌那一行，
      // 缺的几段就整段不出现——跟活会话卡是同一个渲染函数、同一条「没证据就不显示」的规矩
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
        title.textContent = t.title || "(无标题)";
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
      ungroup.textContent = "解散分组";
      ungroup.title = "把这组拆掉：页面全部保留，只是移出分组、变回普通标签页";
      ungroup.addEventListener("click", () => {
        chrome.runtime.sendMessage({ type: "popup-ungroup-group", groupId: g.groupId }, (r) => {
          if (chrome.runtime.lastError || !r || r.error) {
            toast(`失败：${r?.error || chrome.runtime.lastError?.message || "未知错误"}`);
            return;
          }
          toast(`已解散，${r.count} 个页面保留`);
          setTimeout(() => toast(""), 4000);
          refresh();
        });
      });
      const close = document.createElement("button");
      close.className = "go";
      close.title = "关闭这组里的所有页面（不可撤销，要点两次确认）";
      close.textContent = "关闭这组";
      // 关页面不可撤销，和全局红按钮一样要点两次
      let closeArmed = false;
      close.addEventListener("click", () => {
        if (!closeArmed) {
          closeArmed = true;
          close.textContent = "再点一次确认";
          setTimeout(() => {
            closeArmed = false;
            close.textContent = "关闭这组";
          }, 4000);
          return;
        }
        chrome.runtime.sendMessage({ type: "popup-close-group", groupId: g.groupId }, (r) => {
          if (chrome.runtime.lastError || !r || r.error) {
            toast(`失败：${r?.error || chrome.runtime.lastError?.message || "未知错误"}`);
            return;
          }
          toast(`已关闭 ${r.count} 个页面`);
          setTimeout(() => toast(""), 4000);
          refresh();
        });
      });
      actions.append(ungroup, close);
      card.append(actions);
      target.append(card);
    }

    // 「拖 = 授权」一直只写在给模型看的说明里，用户在 UI 上得能看到
    const hint = document.createElement("div");
    hint.className = "drag-hint";
    hint.textContent = "提示：把标签页拖进某个会话的标签组，等于允许该会话使用它。";
    target.append(hint);
  } else if (ok) {
    const head = document.createElement("div");
    head.className = "sec-title";
    head.textContent = "接管中的页面";
    const d = document.createElement("div");
    d.className = "empty";
    d.textContent = "当前没有会话在操作标签页";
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
        note.textContent = `当前配置文件空闲（其他在线配置文件正有 ${otherActive} 个活跃任务）`;
        d.append(note);
      }
    }
    target.append(head, d);
  }

  if (!ok && s && s.lastDisconnect) {
    // 没连上时，把断开原因和下一步直接摆出来，别让人对着"未连接"发呆
    const box = document.createElement("div");
    box.className = "diag";
    const why = document.createElement("b");
    why.textContent = s.lastDisconnect.why;
    const fix = document.createElement("div");
    fix.textContent = s.lastDisconnect.fix;
    box.append(why, fix);
    if (s.lastDisconnect.code === "not-found" || s.lastDisconnect.code === "forbidden") {
      const acts = document.createElement("div");
      acts.className = "diag-acts";
      const copyBtn = (label, text) => {
        const b = document.createElement("button");
        b.type = "button";
        b.textContent = label;
        b.addEventListener("click", async () => {
          try {
            await navigator.clipboard.writeText(text);
            b.textContent = "已复制";
            setTimeout(() => (b.textContent = label), 1500);
          } catch {
            b.textContent = "复制失败";
          }
        });
        return b;
      };
      acts.append(
        copyBtn("复制安装命令", "npx stagefinch@latest install"),
        copyBtn(
          "复制给 Agent 的指令",
          "帮我安装 Stagefinch，按 https://raw.githubusercontent.com/Liang-HZ/stagefinch/main/AGENT_INSTALL.md 执行"
        )
      );
      const guide = document.createElement("a");
      guide.href = "welcome.html";
      guide.target = "_blank";
      guide.textContent = "打开引导页 ↗";
      acts.append(guide);
      box.append(acts);
    }
    if (s.lastDisconnect.raw) {
      const raw = document.createElement("code");
      raw.textContent = s.lastDisconnect.raw;
      box.append(raw);
    }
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
    // 1.5s 轮询 + 异步补数据：只让最新一轮上屏，旧轮次迟到的结果直接扔掉
    if (seq === renderSeq) render(s);
  });
}

// 有新版才显示（结果缓存 6 小时，见 update-check.js）。商店版会自动更，
// 「加载已解压」装的用户没有任何更新信号——这一行就是给他们的。
(async () => {
  const current = chrome.runtime.getManifest().version;
  const { latest, hasUpdate, channel } = await window.aicUpdateCheck.check(current);
  if (!hasUpdate) return;
  const a = document.createElement("a");
  a.href = "https://github.com/Liang-HZ/stagefinch/releases";
  a.target = "_blank";
  a.textContent = `新版 ${latest} →`;
  // 商店渠道只在落后 2 个 minor 以上才走到这里：那多半是商店更新卡住了，
  // 提示的动作也不同——用户该去商店页看，而不是被指去装 npm 版
  a.title =
    channel === "store"
      ? `当前 ${current}，落后较多——商店更新可能卡住了，去 chrome://extensions 开自动更新或重装商店版`
      : `当前 ${current}，点击查看更新说明`;
  $("update").append(a);
})();

// 关标签页不可撤销，要求点两次
let armed = false;
let armTimer = null;
function disarm() {
  armed = false;
  clearTimeout(armTimer);
  $("closeall").classList.remove("confirm");
  $("closeall").textContent = "关闭 agent 开的所有标签页";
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
    $("closeall").textContent = "确定要关闭？再点一次";
    armTimer = setTimeout(disarm, 4000);
    return;
  }
  disarm();
  toast("清理中…");
  chrome.runtime.sendMessage({ type: "popup-close-all" }, (r) => {
    if (chrome.runtime.lastError || !r || r.error) {
      toast(`失败：${r?.error || chrome.runtime.lastError?.message || "未知错误"}`);
      return;
    }
    const parts = [`已关闭 ${r.closedCount || 0} 个标签页`];
    if (r.releasedCount) parts.push(`${r.releasedCount} 个你拖进来的已还给你`);
    toast(parts.join("，"));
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
const RELEASE_TITLE = $("release").title;
function disarmRelease() {
  releaseArmed = false;
  clearTimeout(releaseTimer);
  $("release").classList.remove("confirm");
  $("release").title = RELEASE_TITLE;
}
$("release").addEventListener("click", () => {
  if (!releaseArmed) {
    releaseArmed = true;
    $("release").classList.add("confirm");
    $("release").title = "再点一次确认：解除全部托管";
    toast("再点一次「解除全部托管」确认：页面全保留，agent 需重新接管");
    releaseTimer = setTimeout(() => {
      disarmRelease();
      toast("");
    }, 4000);
    return;
  }
  disarmRelease();
  chrome.runtime.sendMessage({ type: "popup-release" }, () => {
    toast("已解除全部托管");
    setTimeout(() => toast(""), 3000);
    setTimeout(refresh, 200);
  });
});
$("reload").addEventListener("click", () => {
  toast("重载中…约 1-2 秒");
  chrome.runtime.sendMessage({ type: "popup-reload" }, () => {
    // 重载会把整个扩展卸掉重装，这个弹窗自己也是扩展页面，多半跟着一起关掉；
    // 万一没关，这次刷新会把新版本号显示出来——版本号变了才算真的生效。
    setTimeout(() => {
      toast("");
      refresh();
    }, 2000);
  });
});

// 操作光标开关。只在这里改，不做成 MCP 工具——它是给人调的偏好，不是模型该决定的事
$("cursor").addEventListener("change", (e) => {
  chrome.runtime.sendMessage({ type: "popup-cursor", on: e.target.checked }, (r) => {
    // 以 SW 回报的状态为准：写 storage 失败时复选框不该停在一个假的状态上
    if (!chrome.runtime.lastError && r) $("cursor").checked = !!r.on;
  });
});
chrome.runtime.sendMessage({ type: "popup-cursor" }, (r) => {
  if (!chrome.runtime.lastError && r) $("cursor").checked = !!r.on;
});

// 「打开 agent 窗口」：只有用户点了才 focus + 全屏化。这是全代码里唯一一处主动把窗口
// 拿到用户眼前的地方——自动路径上做这件事就是把人从他正看的画面上拽走（实测栽过）。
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

// 工具档位。真源是 ~/.agent-in-chrome/config.json（经 SW → host 落盘），这里不留副本。
// 档位决定哪些工具出现在 agent 的工具列表里；改完 server 靠 fs.watch 立即热更新，
// 客户端那侧没跟上的话提示重启客户端（README「配置」一节的口径）。
function cfgShow(r, changed) {
  const hint = $("cfghint");
  const tiers = document.getElementById("profile");
  if (!r || !r.ok) {
    tiers.classList.add("off");
    hint.textContent = (r && r.error) || "读不到配置";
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
    ? "已保存，立即生效。agent 那边没跟上的话，重启那个客户端。"
    : extras
      ? `另有 ${extras} 个工具在 config.json 里被单独关掉`
      : "";
}
document.getElementById("profile").addEventListener("change", (e) => {
  chrome.runtime.sendMessage({ type: "popup-config", patch: { tools: { profile: e.target.value } } }, (r) => {
    // 以落盘后的回读为准：写失败时单选钮不该停在一个假的状态上（同光标开关的讲究）
    if (!chrome.runtime.lastError) cfgShow(r, true);
  });
});
chrome.runtime.sendMessage({ type: "popup-config" }, (r) => {
  if (!chrome.runtime.lastError) cfgShow(r, false);
});

if ($("prof-prefs-label")) {
  $("prof-prefs-label").addEventListener("input", () => {
    profPrefsDirty = true;
  });
}
if ($("prof-prefs-note")) {
  $("prof-prefs-note").addEventListener("input", () => {
    profPrefsDirty = true;
  });
}
if ($("prof-prefs-save")) {
  $("prof-prefs-save").addEventListener("click", () => {
    saveSelfProfile($("prof-prefs-label")?.value || "", $("prof-prefs-note")?.value || "");
  });
}
if ($("prof-share-hosts")) {
  $("prof-share-hosts").addEventListener("change", (e) => {
    const want = !!e.target.checked;
    chrome.runtime.sendMessage({ type: "popup-profile-share-hosts", enabled: want }, (r) => {
      if (chrome.runtime.lastError || !r || !r.ok) {
        e.target.checked = !want;
        toast(`保存失败：${r?.error || chrome.runtime.lastError?.message || "未知错误"}`);
        setTimeout(() => toast(""), 4000);
        return;
      }
      if (r.value?.chromeProfiles) profConfigCache = r.value.chromeProfiles;
      refresh();
    });
  });
}

// 凭据借出：cookie 导出的按域授权面板。真源是扩展自己的 storage.local（见 sw.js 的
// cookieLoanGate），不经 host、不进 config.json——闸在扩展里执行，判据就得在扩展手边，
// 否则 host 一断就成了失败开放。
//
// 这个面板是**授权的唯一入口**：agent 那边只有「被拒 + 一条待授权记录」，点是用户点的。
// 每一段文字都用 textContent 落地：域名来自 cookie 存储，那是页面能影响的内容，
// 拼进 innerHTML 就是把页面的字当标记执行。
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

function cgShow(r) {
  const askBox = $("cgask");
  const grantBox = $("cggrants");
  const hint = $("cghint");
  askBox.innerHTML = "";
  grantBox.innerHTML = "";
  if (!r || r.error) {
    askBox.hidden = grantBox.hidden = true;
    hint.textContent = r?.error ? `读不到授权名单：${r.error}（读不到一律按拒绝处理）` : "";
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
    n.textContent = `${a.n} 条 cookie`;
    top.append(d, n);
    if (a.sensitive) {
      const tag = document.createElement("span");
      tag.className = "cg-tag";
      tag.textContent = "敏感";
      // 敏感域不给「记住」这件事必须说出口，否则用户会以为自己点过就不用再点了
      tag.title = "银行 / 支付 / 券商这类域只给一次性授权，不进长期名单——下次还要再点一次。";
      top.append(tag);
    }
    row.append(top);
    // 「谁在申请」：光知道 github.com 要被借出去，还不足以做决定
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
        cgBtn("允许", "ok", `以后这个 agent 导出 ${a.domain} 的 cookie 不再问你（30 天后失效，随时可以在下面撤销）`, () =>
          cgSend("allow", a.domain)
        )
      );
    }
    acts.append(
      cgBtn("只这一次", a.sensitive ? "ok" : "", "只放行接下来这一次导出，用掉即失效（5 分钟内没用也失效）", () =>
        cgSend("once", a.domain)
      ),
      cgBtn("拒绝", "", "把这条待授权划掉。agent 那边已经被拒过了，这只是清掉这条记录", () => cgSend("deny", a.domain))
    );
    row.append(acts);
    askBox.append(row);
  }

  // 已授权 + 还没用掉的一次性票，一起列，都可以撤销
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
      tag.textContent = "一次性";
      tag.title = "只够用一次，用掉或 5 分钟后自动失效";
      row.append(tag);
    }
    row.append(cgBtn("撤销", "rel-btn", `以后再导出 ${g.domain} 的 cookie 要重新问你`, () => cgSend("revoke", g.domain)));
    grantBox.append(row);
  }

  hint.textContent = asks.length
    ? "有 agent 在申请借用你的登录态。允许之后让它原样重跑那一次调用即可。"
    : grants.length
      ? "已授权的域，agent 导出它们的 cookie 时不再问你。授权 30 天后自动失效。"
      : "agent 导出 cookie 明文（等于可直接冒用的登录态）默认被拒；它申请哪个域，这里就出现哪个域。";
}

function cgSend(action, domain) {
  chrome.runtime.sendMessage({ type: "popup-cookie-gate", action, domain }, (r) => {
    if (chrome.runtime.lastError) return cgShow({ error: chrome.runtime.lastError.message });
    cgShow(r);
  });
}
cgSend(null);
// 弹窗开着的时候 agent 可能正好被拒一次，待授权列表要自己冒出来。
// 2s 一轮：它只是读一次 storage.local，比上面那条 1.5s 的状态轮询还轻
setInterval(() => cgSend(null), 2000);

refresh();
setInterval(refresh, 1500);
