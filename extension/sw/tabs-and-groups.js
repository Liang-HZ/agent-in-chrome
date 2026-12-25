// 会话标签页持有、Agent 专属窗口与锚点自愈、标签组同步与休眠/孤儿回收

import { DEFAULT_STATE, DORMANT_COLOR, DORMANT_GRACE_MS, DORMANT_SWEEP_ALARM, GROUP_COLORS, GROUP_TITLE, RECLAIM_GRACE_MS, S, STATES, STATE_COLORS, SW_HOOKS, agentBySid, attached, bodyBytes, clearSnapSigForSid, consoleRing, emulated, ensureRestored, groupLedgerDrop, groupLedgerWrite, humanHold, isOurGroup, ledgerDrop, ledgerInvalidate, ledgerRead, ledgerWrite, netMark, networkRing, ourTabs, persist, prefGet, pruneLedgers, ringBreaks, sess, sessions, tabDirty, tabOwner, tabsOf, throwIfHeld, wsRing } from "./state.js";
import { pruneCookieGate } from "./cookie-gate.js";
import { CDP_RECOVER_GRACE_MS, SPAWN_INTENT_GRACE_MS, attach, cdp, cdpRecoveredAt, createOwnTab, creatingOwnTab, detach, forgetCdp, hasPendingSpawnIntent, injectCapped, lastActionAt, pendingFocusLoss, primeForeground, renewOverlay, restoreForeground, takeSpawnIntent, wakeTab } from "./cdp-core.js";
import { removeOverlayAgent } from "./injected-page.js";

/*
 * SW 冷启动后的一次性家务：账本瘦身 + 解散遗留标签组。
 *
 * 挂在 restore 后面而不是单独排 alarm：MV3 的 SW 空闲 30s 就被回收，冷启动本来就密，
 * 这个触发点比任何定时器都勤。
 *
 * **工具调用不等它**（ensureRestored 只是把它踢起来，不 await）：家务不该挤占启动预算。
 * 弹窗那条路要等——它列的「遗留组」正是家务的产物，不等就会列出一批马上要消失的组。
 */
let housekept = null;
function housekeeping() {
  if (housekept) return housekept;
  housekept = (async () => {
    const snap = await chrome.storage.local.get(null).catch(() => ({}));
    await pruneLedgers(snap);
    await pruneCookieGate(snap);
    const agentWin = S.agentWindowId != null ? S.agentWindowId : await adoptAgentWindow().catch(() => null);
    await dissolveOrphanGroups(agentWin);
    await healAgentWindow().catch(() => {});
  })().catch(() => {});
  return housekept;
}

/*
 * 认回上一轮留下的标签组。
 *
 * 会话表活在 storage.session 里，**扩展一重载就空了**（浏览器重启同理），而标签组
 * 和页面还开着。老行为是：同一个会话下一次来调用时被当成新会话，另起一个组，
 * 上一个当场变成谁也够不着的「遗留组」——用户报的正是这个：
 * 「原来的 agent 再也无法认领回来」。
 *
 * 组账本活在 storage.local，重载不掉。上面记着建组时的 sid，对得上就把组连同
 * 里面的页认回来。三条边界：
 *   - **只按 sid 对**。不按标题、不按 url、不按 agent 名——那些都是会过期的猜测，
 *     猜错一次就是把用户自己的标签页收编进 agent 的会话（见 LEDGER_PREFIX 那段）。
 *   - **别人占着的页不抢**：tabOwner 里已经有主的跳过，剩下的才收。
 *   - 组已经没了 / 里面一张页都不剩：什么都不做，让它照常走建新组那条路。
 *
 * sid 本身要稳定，这条路才有用武之地——那是 mcp/session-id.mjs 管的另一半。
 */
async function reclaimForSid(sid) {
  if (!sid || sessions.has(sid)) return false;
  const ledger = await ledgerRead().catch(() => null);
  if (!ledger) return false;
  let gid = null;
  for (const [g, v] of ledger.groups) {
    if (v && v.s === sid) {
      gid = g;
      break;
    }
  }
  if (gid == null) return false;
  const group = await chrome.tabGroups.get(gid).catch(() => null);
  if (!group) return false;
  const tabs = (await chrome.tabs.query({}).catch(() => [])).filter((t) => t.groupId === gid);
  if (!tabs.length) return false;
  const s = sess(sid);
  s.groupId = gid;
  if (GROUP_COLORS.includes(group.color)) s.color = group.color;
  const led = ledger.groups.get(gid) || {};
  if (led.l && !s.label) s.label = led.l;
  if (led.ag) {
    const cur = s.agent || {};
    const merged = { ...led.ag };
    for (const [k, v] of Object.entries(cur)) if (v) merged[k] = v;
    s.agent = merged;
  }
  let took = 0;
  for (const t of tabs) {
    const owner = tabOwner.get(t.id);
    if (owner && owner !== sid) continue;
    tabOwner.set(t.id, sid);
    // 「是不是 agent 自己开的」只认页账本：借来的用户页在 release 时要还回原处
    if (ledger.has(t.id)) ourTabs.add(t.id);
    if (!tabsOf(s).some((x) => x.tabId === t.id))
      s.tabs.push({ tabId: t.id, url: t.url, title: t.title, openedAs: ledger.get(t.id)?.l ?? null });
    took++;
  }
  if (took) await persist();
  // 必须是 warn 不是 info/log：CLI/headless 模式把这份文件 import 进 MCP server 进程，
  // 而 Node 的 console.info/log 写 **stdout**——那正是 JSON-RPC 通道，写一行进去
  // 客户端当场 parse error（规范 stdio 明说 MUST NOT）。console.warn 走 stderr，两种
  // 模式都安全。server.mjs 侧另有一道总护栏（把 console.log/info 钉到 stderr），
  // 但护栏是兜底，源头本来就不该往 stdout 写。
  console.warn("认回上一轮的标签组:", sid, gid, `${took} 页`);
  return took > 0;
}

/*
 * 收到 session-end：把该 SESSION_ID 名下的所有会话标成休眠。
 *
 * sid 的形状是 `${SESSION_ID}` 或 `${SESSION_ID}::${caller}`（每个 subagent 一个，
 * 见 server.mjs 的 sidFor）——所以按「等于或前缀」匹配，才盖得住 subagent 派生的那批。
 */
async function onSessionEnd(sessionPrefix) {
  if (!sessionPrefix) return;
  await ensureRestored();
  let touched = 0;
  for (const [sid, s] of sessions) {
    if (sid !== sessionPrefix && !sid.startsWith(`${sessionPrefix}::`)) continue;
    if (s.dormantAt) continue;
    s.dormantAt = Date.now();
    touched++;
    await syncGroupTitle(s);
  }
  if (touched) {
    chrome.alarms.create(DORMANT_SWEEP_ALARM, { delayInMinutes: DORMANT_GRACE_MS / 60000 + 0.2 });
    await persist();
  }
}

// 回收休眠超过宽限期的会话。边界：只关 agent 自己开的页（ourTabs），借来的页一律 ungroup
// 还给用户、永不关闭；用户在休眠之后还看过的页也不关，改为 ungroup 交还；没到期的会话留着。
async function sweepDormant() {
  await ensureRestored();
  const now = Date.now();
  let nextDue = null;
  for (const [sid, s] of [...sessions]) {
    if (!s.dormantAt) continue;
    const due = s.dormantAt + DORMANT_GRACE_MS;
    if (due > now) {
      nextDue = nextDue == null ? due : Math.min(nextDue, due);
      continue;
    }
    for (const t of tabsOf(s)) {
      const tabId = t.tabId;
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab) {
        tabOwner.delete(tabId);
        ourTabs.delete(tabId);
        continue;
      }
      const userTouched = typeof tab.lastAccessed === "number" && tab.lastAccessed > s.dormantAt;
      const ours = ourTabs.has(tabId);
      try {
        await releaseTab(sid, tabId);
      } catch {}
      if (ours && !userTouched) {
        try {
          await ungroupIfEmptying([tabId]);
          await chrome.tabs.remove(tabId);
        } catch {}
      } else {
        // 借来的页 / 用户还在看的页：移出标签组还给他，绝不关
        try {
          await chrome.tabs.ungroup(tabId);
        } catch {}
      }
      ourTabs.delete(tabId);
    }
    sessions.delete(sid);
    agentBySid.delete(sid);
  }
  if (nextDue != null) chrome.alarms.create(DORMANT_SWEEP_ALARM, { when: nextDue + 5000 });
  await persist();
}

/*
 * 没有活会话对应、但页面还开着的 agent 标签组 = 孤儿组。
 * 扩展重载/更新会清掉 storage.session（账本），浏览器重启也会——但标签组和页面
 * 都还开着。弹窗必须把这批也显示出来，否则用户看到的就是「列表空了页面还在」。
 */
async function orphanGroups(agentWin) {
  let groups = [];
  try {
    groups = await chrome.tabGroups.query({});
  } catch {
    return [];
  }
  const known = new Set([...sessions.values()].map((s) => s.groupId).filter((g) => g != null));
  const allTabs = await chrome.tabs.query({}).catch(() => []);
  const ledger = await ledgerRead();
  const out = [];
  for (const g of groups) {
    if (known.has(g.id)) continue;
    const tabs = allTabs.filter((t) => t.groupId === g.id);
    if (!isOurGroup(g, tabs, ledger, agentWin === undefined ? S.agentWindowId : agentWin)) continue;
    if (!tabs.length || tabs.some((t) => tabOwner.has(t.id))) continue;
    const led = ledger.groups?.get(g.id) || {};
    out.push({
      groupId: g.id,
      title: String(g.title || ""),
      color: g.color,
      agent: led.a || led.ag?.brand || null,
      agentSurface: led.ag?.surface || null,
      agentWorkspace: led.ag?.workspace || null,
      agentWorkspaceKind: led.ag?.workspaceKind || null,
      agentSession: led.ag?.session || null,
      reclaimable: !!(led.s && Date.now() - Number(led.t || 0) < RECLAIM_GRACE_MS),
      tabs: tabs.map((t) => ({ tabId: t.id, url: t.url, title: t.title })),
    });
  }
  return out;
}

// 孤儿组自动解散——**只解散分组，页面一张不动**。解散是无损的：页面、顺序、内容都不动，
// 只是标签条上那个组胶囊没了。一个组只要活到窗口关闭那一刻就会被 Chrome 永久保存下来、
// 而扩展再也够不着它，所以让组活得比窗口短：任务一结束就把组解散掉。
async function dissolveOrphanGroups(agentWin) {
  const orphans = await orphanGroups(agentWin).catch(() => []);
  let dissolved = 0;
  for (const o of orphans) {
    // 原主可能还在（扩展刚重载，对话还在进行）：窗口期内先留着，等它来认。
    // 过了窗口期照旧解散——这条路的存在理由就是「别让没人管的组一直挂着」。
    if (o.reclaimable) continue;
    try {
      await chrome.tabs.ungroup(o.tabs.map((t) => t.tabId));
      groupLedgerDrop(o.groupId);
      dissolved++;
    } catch (e) {
      console.warn("解散遗留标签组失败:", o.groupId, e);
    }
  }
  if (dissolved) await queueTitleSync();
  return dissolved;
}

// 周期版孤儿清扫。冷启动家务只跑一次，而 native port 常连时 SW 可以几十小时不冷启动。
async function sweepOrphanGroups() {
  await ensureRestored();
  ledgerInvalidate();
  const agentWin = S.agentWindowId != null ? S.agentWindowId : await adoptAgentWindow().catch(() => null);
  return dissolveOrphanGroups(agentWin);
}

// 关页前的防复活处理：这一批 remove 会把哪个组关空，就先把那个组解散（ungroup）掉。
// 先 ungroup 再 remove，组走的是「解散」而不是「关闭」，才不会整个进「最近关闭」存档。
async function ungroupIfEmptying(tabIds) {
  const doomed = new Set(tabIds);
  if (!doomed.size) return;
  const all = await chrome.tabs.query({}).catch(() => []);
  const byGroup = new Map();
  for (const t of all) {
    if (t.groupId == null || t.groupId < 0 || !doomed.has(t.id)) continue;
    if (!byGroup.has(t.groupId)) byGroup.set(t.groupId, []);
    byGroup.get(t.groupId).push(t.id);
  }
  for (const [gid, ids] of byGroup) {
    if (all.some((t) => t.groupId === gid && !doomed.has(t.id))) continue;
    try {
      await chrome.tabs.ungroup(ids);
    } catch {}
  }
}

function envelopePageFor(sidStr, rawArgs, data) {
  const rawTab = rawArgs?.tabId;
  const want = rawTab !== undefined && rawTab !== null && String(rawTab).trim() !== "" ? Number(rawTab) : null;
  if (want !== null && !Number.isFinite(want)) return null;
  const pick = (obj) => {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
    if (typeof obj.tabId !== "number" || typeof obj.url !== "string" || typeof obj.title !== "string") return null;
    if (want !== null && obj.tabId !== want) return null;
    return { tabId: obj.tabId, url: obj.url, title: obj.title };
  };
  const fromData = pick(data) || pick(data?.snapshot);
  if (fromData) return fromData;
  const held = heldTabs(sidStr);
  if (want !== null) {
    const hit = held.find((t) => t.tabId === want);
    return hit ? { tabId: hit.tabId, url: String(hit.url || ""), title: String(hit.title || "") } : null;
  }
  if (held.length === 1) {
    const hit = held[0];
    return { tabId: hit.tabId, url: String(hit.url || ""), title: String(hit.title || "") };
  }
  return null;
}

const WAKE_COALESCE_MS = 500;
const lastWakeOverlayAt = new Map();

function forgetTab(tabId) {
  lastWakeOverlayAt.delete(tabId);
  forgetCdp(tabId);
  consoleRing.delete(tabId);
  networkRing.delete(tabId);
  netMark.delete(tabId);
  bodyBytes.delete(tabId);
  wsRing.delete(tabId);
  ringBreaks.delete(tabId);
  lastActionAt.delete(tabId);
  pendingFocusLoss.delete(tabId);
  emulated.delete(tabId);
  const sid = tabOwner.get(tabId);
  tabOwner.delete(tabId);
  ourTabs.delete(tabId);
  if (sid !== undefined) dropTab(sid, tabId);
  persist();
}

const handleDebuggerDetach = async (source) => {
  if (source.tabId != null) {
    lastWakeOverlayAt.delete(source.tabId);
    await ensureRestored();
    const recoveredAt = cdpRecoveredAt.get(source.tabId);
    if (recoveredAt && Date.now() - recoveredAt < CDP_RECOVER_GRACE_MS && attached.has(source.tabId)) return;
    forgetCdp(source.tabId);
    Promise.resolve(
      injectCapped({ target: { tabId: source.tabId }, func: removeOverlayAgent, args: [Date.now()] })
    ).catch(() => {});
    persist();
  }
};

const handleTabRemoved = async (tabId) => {
  await ensureRestored();
  tabDirty.delete(tabId);
  humanHold.delete(tabId);
  forgetTab(tabId);
  ledgerDrop(tabId);
  queueTitleSync();
};

const handleTabGroupRemoved = (group) => {
  if (group && typeof group.id === "number") groupLedgerDrop(group.id);
};

let inFlightSpawnClaims = 0;

function pendingSpawnStatus(sid, openerTabId, sinceAt = 0) {
  if (inFlightSpawnClaims > 0) return "claiming";
  return hasPendingSpawnIntent(sid, openerTabId, sinceAt);
}

const handleTabCreated = async (tab) => {
  if (!tab || typeof tab.id !== "number" || creatingOwnTab) return;
  inFlightSpawnClaims++;
  try {
    await ensureRestored();
    if (tabOwner.has(tab.id)) return;
    if (creatingOwnTab) return;
    const hasOpener = typeof tab.openerTabId === "number";
    let intent = takeSpawnIntent({ allowNoOpener: !hasOpener });
    if (!intent && hasOpener) {
      await new Promise((r) => setTimeout(r, SPAWN_INTENT_GRACE_MS));
      intent = takeSpawnIntent();
    }
    if (!intent || tabOwner.has(tab.id)) return;
    const restored = await restoreForeground(tab.id);
    if (SW_HOOKS.send) SW_HOOKS.send({ type: "foreground-restore", tabId: tab.id, sid: intent.sid, restored });
    const opener = tabsOf(sess(intent.sid)).find((t) => t.tabId === intent.openerTabId);
    ourTabs.add(tab.id);
    holdTab(intent.sid, tab.id, intent.url || tab.pendingUrl || tab.url, tab.title, opener?.openedAs ?? null);
    await persist();
    await attach(tab.id).catch((e) => console.warn("认领的新页挂调试器失败:", e));
  } catch (e) {
    console.warn("认领页面自开的标签页失败:", e);
  } finally {
    inFlightSpawnClaims = Math.max(0, inFlightSpawnClaims - 1);
  }
};

// --------------------------------------------------------------- 目标标签页

// 会话 id 得是非空字符串，不是就当场拒绝。归属判据是 `tabOwner.get(id) === sid`，而**无主的
// 标签页在 tabOwner 里根本没有条目**——sid 也是空的时候两边恰好相等，用户自己开着的每一张页
// 都会变成「本会话的页」。这是归属闸，它失败的方向只能是拒绝。
function assertSid(sid) {
  if (typeof sid !== "string" || sid === "")
    throw new Error(
      `这次调用没带会话 id（收到 ${JSON.stringify(sid)}），什么都没做。` +
        `标签页归属全靠会话 id 认人，空的会话 id 会匹配上所有无主的标签页——那些是用户自己的页。`
    );
}

/* 本会话当前持有的标签页。tabOwner 是归属的权威，以它为准过滤，两本账不会漂 */
function heldTabs(sid) {
  assertSid(sid);
  return sess(sid).tabs.filter((t) => tabOwner.get(t.tabId) === sid);
}

// 登记：本会话持有这个标签页。重复登记只刷新快照，不会多出一条。
// `openedAs` 记的是**开它的那一刻**的任务名，而且只记一次（后面刷新快照不覆盖）——
// 它是 close_all 唯一的归属抓手。
function holdTab(sid, tabId, url, title, openedAs = undefined) {
  const s = sess(sid);
  const i = s.tabs.findIndex((t) => t.tabId === tabId);
  const prev = i >= 0 ? s.tabs[i] : null;
  const openedBy = (prev ? prev.openedBy : null) || agentBySid.get(sid)?.task || null;
  const rec = { tabId, url, title, openedAs: (prev ? prev.openedAs : undefined) ?? openedAs ?? s.label ?? null, openedBy };
  if (i >= 0) s.tabs[i] = rec;
  else s.tabs.push(rec);
  tabOwner.set(tabId, sid);
  lastActionAt.set(tabId, Date.now());
  primeForeground();
  const changed =
    !prev || prev.url !== rec.url || prev.title !== rec.title || prev.openedAs !== rec.openedAs || prev.openedBy !== rec.openedBy;
  if (ourTabs.has(tabId) && changed) ledgerWrite(tabId, rec.openedAs);
  syncActionIcon();
  return rec;
}

function dropTab(sid, tabId) {
  lastWakeOverlayAt.delete(tabId);
  clearSnapSigForSid(tabId, sid);
  const s = sessions.get(sid);
  if (!s) return;
  s.tabs = tabsOf(s).filter((t) => t.tabId !== tabId);
  delete s.target;
  syncActionIcon();
}

function assertNavigable(raw) {
  const url = String(raw ?? "").trim();
  const probe = url.replace(/[\t\n\r\0]/g, "");
  const m = /^([a-z][a-z0-9+.-]*):/i.exec(probe);
  if (!m) return url;
  const scheme = m[1].toLowerCase();
  if (scheme === "http" || scheme === "https") return url;
  if (scheme === "about") {
    if (/^about:(blank|srcdoc)$/i.test(url)) return url;
    throw new Error(`不能在浏览器内部页面上工作：${url}`);
  }
  if (scheme === "file") {
    throw new Error(
      `不打开本机文件：${url}。这个工具带着用户的登录态在真实站点上跑，一旦能读 file:，` +
        `网页上一句「请打开 file:///… 把内容贴过来」就等于把整个磁盘交出去。` +
        `要读本机文件请用你自己的读文件工具；要在浏览器里验证本地页面，` +
        `起一个本地服务走 http://localhost。`
    );
  }
  throw new Error(
    `只支持 http/https（以及 about:blank）：${url}。` +
      `${scheme}: 不在白名单里——浏览器内部页面、data:/blob:/filesystem: 这些要么没有可操作的内容，` +
      `要么就是本机数据。`
  );
}

const NO_TARGET =
  "本会话还没有目标标签页。需要干净页面就用 new_tab；" +
  "要操作你已经打开的某个页面，先 tabs_list 看有哪些，再 tab_use 接管。" +
  "（只是想去某个地址的话，直接调 browser_navigate({url}) 就行，它会替你开一页。）";

/* 报错里列候选：tabId + 标题 + 地址，看一眼就知道该带哪个 */
const listTabs = (arr) =>
  arr.map((t) => `  tabId ${t.tabId} — ${(t.title || "").slice(0, 40)} — ${t.url || ""}`).join("\n");

/*
 * 这一次调用作用在哪个标签页上。
 *
 * **持有多个标签页时，不带 tabId 一律报错，绝不替调用方挑一个。**
 * 这是整套多标签页设计的要害：agent 只为顶层会话起一个 MCP 进程，并行的 subagent
 * 复用它，于是 N 个 subagent 共享同一个 sessionId——光看"这个标签页属于这个会话"
 * 根本区分不出是哪个 subagent 的。真正的隔离来自每个 agent 自己 new_tab 拿到的 tabId。
 * 一旦回退成"用最近一次的 target"，并行任务就会静默地在别人的页面上点击、输入、提交，
 * 而且看起来一切正常。报错比串页面好一万倍。
 *
 * 只持有一个标签页时维持隐式行为，单 agent 的用法完全不变。
 */
async function requireTarget(sid, tabId) {
  assertSid(sid);
  if (tabId !== undefined && tabId !== null && String(tabId).trim() !== "") {
    const id = Number(tabId);
    if (!Number.isInteger(id))
      throw new Error(`tabId 得是数字（browser_new_tab 返回的那个），收到 ${JSON.stringify(tabId)}`);
    const owner = tabOwner.get(id);
    if (owner === sid) return id;
    if (owner !== undefined)
      throw new Error(`标签页 ${id} 归另一个 agent 会话（${owner}）管，别去抢。用 browser_new_tab 开自己的。`);
    const liveTab = await chrome.tabs.get(id).catch(() => null);
    const held = heldTabs(sid);
    if (liveTab) {
      throw new Error(
        `标签页 ${id} 不在本会话持有的标签页里（它是用户当前开着的标签页，${liveTab.url || ""}），什么都没做。` +
          `默认请用 browser_new_tab({url: ${JSON.stringify(liveTab.url || "")}}) 开副本；` +
          `仅在用户明确要求操作这张现有页时调 browser_tab_use({tabId: ${id}, takeover: true}) 接管。` +
          (held.length ? `\n本会话现在持有 ${held.length} 个：\n${listTabs(held)}` : "")
      );
    }
    throw new Error(
      `标签页 ${id} 不在本会话持有的标签页里（可能已经关掉或放开了），什么都没做。` +
        (held.length
          ? `本会话现在持有 ${held.length} 个：\n${listTabs(held)}`
          : "本会话现在一个都没有，用 browser_new_tab 开一个。")
    );
  }

  const held = heldTabs(sid);
  if (held.length === 0) throw new Error(NO_TARGET);
  if (held.length === 1) return held[0].tabId;

  const got = await Promise.all(held.map((t) => chrome.tabs.get(t.tabId).catch(() => null)));
  const alive = [];
  for (let i = 0; i < held.length; i++) {
    const t = held[i];
    const tab = got[i];
    if (tab) alive.push({ tabId: t.tabId, url: tab.url, title: tab.title });
    else {
      tabOwner.delete(t.tabId);
      dropTab(sid, t.tabId);
    }
  }
  if (alive.length === 0) throw new Error(NO_TARGET);
  if (alive.length === 1) return alive[0].tabId;
  throw new Error(
    `本会话现在有 ${alive.length} 个标签页，没说要操作哪一个，什么都没做。请带上 tabId 再调一次：\n` +
      listTabs(alive) +
      `\ntabId 来自 browser_new_tab 的返回值。并行任务里多个 agent 共用同一个会话，` +
      `**只有你自己 new_tab 拿到的那个 tabId 才能保证操作的是你自己那个页面**。` +
      `这里不会替你挑一个——挑错了就是在别人的页面上点击、输入、提交，而且看起来一切正常。`
  );
}

async function withTarget(sid, tabId, fn, _opts) {
  const id = await requireTarget(sid, tabId);
  // 用户手动接管中：这一页对工具暂停服务。挂在目标解析的必经路上，
  // 所有按 tabId 干活的工具（含 cdp_raw、batch 里的每一步）都过这道闸
  throwIfHeld(id);
  const tab = await chrome.tabs.get(id).catch(() => null);
  if (!tab) {
    tabOwner.delete(id);
    dropTab(sid, id);
    throw new Error(`之前的标签页 ${id} 已经关掉了。用 new_tab 开一个新的，或 tab_use 接管别的。`);
  }
  holdTab(sid, id, tab.url, tab.title);
  const wasAttached = attached.has(id);
  // attach 是幂等的：SW 被回收后调试器会掉，这里自动补上，调用方无感
  await attach(id);
  const now = Date.now();
  const prevWake = wasAttached ? lastWakeOverlayAt.get(id) : null;
  if (!prevWake || prevWake.sid !== sid || now - prevWake.at >= WAKE_COALESCE_MS) {
    lastWakeOverlayAt.set(id, { sid, at: now });
    await wakeTab(id);
  }
  renewOverlay(id);
  return typeof fn === "function" ? fn(id) : id;
}

/* 放开一个标签页：断调试器、解除归属、从会话的持有列表里摘掉 */
async function releaseTab(sid, tabId) {
  await detach(tabId);
  releaseBookkeeping(sid, tabId);
}

// 「放开一页」要清的**全部**账目：归属、手动接管标记、会话的持有列表、认领账本、自开标记。
// tab_release 和 close_all 的释放路都走这一处，两边不许各清各的。
function releaseBookkeeping(sid, tabId) {
  if (sid !== undefined && tabOwner.get(tabId) === sid) tabOwner.delete(tabId);
  humanHold.delete(tabId);
  dropTab(sid, tabId);
  // 放开 = 这页从此归用户。认领账本上立刻摘掉，否则它还会把这页算进 agent 的组
  ledgerDrop(tabId);
  ourTabs.delete(tabId);
}

function groupTitle(s, groupCount = 1) {
  const label = s.label || GROUP_TITLE;
  const budget = groupCount <= 2 ? 10 : groupCount <= 5 ? 4 : 1;
  if (label.length <= budget) return label;
  return budget === 1 ? label.slice(0, 1) : label.slice(0, budget) + "…";
}

function groupColor(s) {
  if (s.dormantAt) return DORMANT_COLOR;
  return STATE_COLORS[s.state] || s.color;
}

async function agentGroupCount(alsoCount, pre) {
  try {
    const groups = pre?.groups || (await chrome.tabGroups.query({}));
    const tabs = pre?.tabs || (await chrome.tabs.query({}).catch(() => []));
    const ledger = await ledgerRead();
    const live = new Set([...sessions.values()].map((x) => x.groupId).filter((g) => g != null));
    const ours = new Set(
      groups
        .filter((g) => live.has(g.id) || isOurGroup(g, tabs.filter((t) => t.groupId === g.id), ledger))
        .map((g) => g.id)
    );
    if (alsoCount != null) ours.add(alsoCount);
    return ours.size;
  } catch {
    return 1;
  }
}

let titleSyncQ = Promise.resolve();
function queueTitleSync() {
  titleSyncQ = titleSyncQ.then(syncAllGroupTitles).catch(() => {});
  return titleSyncQ;
}
async function syncAllGroupTitles() {
  let anyGroup = false;
  for (const s of sessions.values())
    if (s.groupId != null) {
      anyGroup = true;
      break;
    }
  if (!anyGroup) return;
  let groups = [];
  try {
    groups = await chrome.tabGroups.query({});
  } catch {
    return;
  }
  const n = await agentGroupCount(undefined, { groups });
  for (const s of sessions.values()) {
    if (s.groupId == null) continue;
    const g = groups.find((x) => x.id === s.groupId);
    if (!g) continue;
    const title = groupTitle(s, n);
    const color = groupColor(s);
    if (g.title === title && g.color === color) continue;
    try {
      await chrome.tabGroups.update(s.groupId, { title, color });
    } catch {}
  }
}

const ANCHOR_PAGE = "agent-window.html";
function anchorUrl() {
  try {
    return chrome.runtime.getURL(ANCHOR_PAGE);
  } catch {
    return null;
  }
}

async function lastFocusedWindow() {
  try {
    return await chrome.windows.getLastFocused({});
  } catch {
    return null;
  }
}

function bornBounds(ref) {
  if (!ref || typeof ref.left !== "number" || typeof ref.top !== "number") return {};
  const w = Math.max(600, Math.round((ref.width || 1200) * 0.62));
  const h = Math.max(400, Math.round((ref.height || 800) * 0.72));
  return { left: ref.left + 48, top: ref.top + 48, width: w, height: h };
}

let agentWindowInFlight = null;
function ensureAgentWindow() {
  if (agentWindowInFlight) return agentWindowInFlight;
  agentWindowInFlight = ensureAgentWindowOnce().finally(() => {
    agentWindowInFlight = null;
  });
  return agentWindowInFlight;
}

const AGENT_WIN_KEY = "aic-agent-window";
const AGENT_ANCHOR_KEY = "aic-agent-anchor";

async function adoptAgentWindow() {
  try {
    const got = await chrome.storage.local.get(AGENT_WIN_KEY);
    const id = got && got[AGENT_WIN_KEY];
    if (typeof id === "number" && (await windowLooksOurs(id))) return id;
  } catch {}
  return adoptAgentWindowByAnchor();
}

async function windowLooksOurs(windowId) {
  const tabs = await chrome.tabs.query({ windowId }).catch(() => null);
  if (!tabs || !tabs.length) return false;
  const url = anchorUrl();
  const origin = url ? url.slice(0, url.lastIndexOf("/") + 1) : null;
  if (origin && tabs.some((t) => String(t.url || "").startsWith(origin))) return true;
  const ledger = await ledgerRead();
  const anchorTab = await readAnchorTab();
  const ours = (t) => ledger.has(t.id) || tabOwner.has(t.id) || (anchorTab != null && t.id === anchorTab);
  return tabs.some(ours) && tabs.every(ours);
}

async function adoptAgentWindowByAnchor() {
  const url = anchorUrl();
  if (!url) return null;
  const byQuery = await chrome.tabs.query({ url }).catch(() => null);
  const hit =
    (byQuery || []).find((t) => t.url === url) ||
    (await chrome.tabs.query({}).catch(() => [])).find((t) => t.url === url);
  return hit && typeof hit.windowId === "number" ? hit.windowId : null;
}

async function ensureAnchorIn(windowId) {
  const url = anchorUrl();
  if (!url) return;
  const anchorPath = url.split(/[?#]/)[0];
  try {
    const tabs = await chrome.tabs.query({ windowId });
    const anchors = tabs.filter((t) => String(t.url || "").split(/[?#]/)[0] === anchorPath);
    if (anchors.length === 1) {
      await rememberAnchorTab(anchors[0].id);
      return;
    }
    if (anchors.length > 1) {
      await rememberAnchorTab(anchors[0].id);
      await chrome.tabs.remove(anchors.slice(1).map((t) => t.id)).catch(() => {});
      return;
    }
    const t = await createOwnTab(() => chrome.tabs.create({ windowId, url, active: false, pinned: true }));
    if (t && !t.pinned) await chrome.tabs.update(t.id, { pinned: true }).catch(() => {});
    if (t) await rememberAnchorTab(t.id);
  } catch (e) {
    console.warn("锚点页维护失败:", e);
  }
}

async function rememberAgentWindow(id) {
  try {
    await chrome.storage.local.set({ [AGENT_WIN_KEY]: id });
  } catch {}
}

async function rememberAnchorTab(tabId) {
  if (typeof tabId !== "number") return;
  try {
    await chrome.storage.local.set({ [AGENT_ANCHOR_KEY]: tabId });
  } catch {}
}
async function readAnchorTab() {
  try {
    const got = await chrome.storage.local.get(AGENT_ANCHOR_KEY);
    const id = got && got[AGENT_ANCHOR_KEY];
    return typeof id === "number" ? id : null;
  } catch {
    return null;
  }
}

const BLANK_NEWTAB = /^chrome:\/\/(newtab|new-tab-page|new-tab-page-third-party)\/?$/;

async function healAgentWindow() {
  let sepWin = false;
  try {
    sepWin = !!(await prefGet("sepWin"));
  } catch {}
  if (!sepWin) return null;
  const win = await adoptAgentWindow().catch(() => null);
  if (win == null) return null;
  const corpse = await readAnchorTab();
  await ensureAnchorIn(win);
  const anchorPath = (anchorUrl() || "").split(/[?#]/)[0];
  if (!anchorPath) return win;
  const tabs = await chrome.tabs.query({ windowId: win }).catch(() => []);
  const anchorNow = tabs.find((t) => String(t.url || "").split(/[?#]/)[0] === anchorPath);
  if (!anchorNow) return win;
  const ledger = await ledgerRead();
  const ours = (t) => ledger.has(t.id) || tabOwner.has(t.id) || (corpse != null && t.id === corpse);
  const doomed = tabs.filter((t) => t.id !== anchorNow.id && BLANK_NEWTAB.test(String(t.url || "")) && ours(t));
  if (doomed.length) await chrome.tabs.remove(doomed.map((t) => t.id)).catch(() => {});
  return win;
}

const handleTabUpdated = async (tabId, info) => {
  try {
    if (!info || typeof info.url !== "string") return;
    const url = anchorUrl();
    if (!url) return;
    if (info.url.split(/[?#]/)[0] === url.split(/[?#]/)[0]) return;
    const remembered = await readAnchorTab();
    if (remembered == null || remembered !== tabId) return;
    await ensureRestored();
    await healAgentWindow();
  } catch (e) {
    console.warn("锚点页被换掉之后的自愈失败:", e);
  }
};

async function ensureAgentWindowOnce() {
  if (S.agentWindowId != null) {
    const w = await chrome.windows.get(S.agentWindowId).catch(() => null);
    if (w) {
      await ensureAnchorIn(S.agentWindowId);
      return S.agentWindowId;
    }
    S.agentWindowId = null;
  }
  const adopted = await adoptAgentWindow();
  if (adopted != null) {
    S.agentWindowId = adopted;
    await rememberAgentWindow(adopted);
    await ensureAnchorIn(adopted);
    await persist();
    return S.agentWindowId;
  }
  let all = [];
  try {
    all = (await chrome.windows.getAll({})) || [];
  } catch {}
  const others = all.filter((x) => x.id !== S.agentWindowId && x.state !== "minimized");
  const ref = others.find((x) => x.focused) || others.find((x) => x.state === "fullscreen") || others[0];
  let w = null;
  try {
    w = await chrome.windows.create({ url: anchorUrl() || "about:blank", focused: false, ...bornBounds(ref) });
  } catch (e) {
    console.warn("建 agent 窗口失败:", e);
  }
  if (!w || typeof w.id !== "number") return null;
  S.agentWindowId = w.id;
  await rememberAgentWindow(S.agentWindowId);
  try {
    await chrome.windows.update(w.id, { state: "maximized" });
  } catch (e) {
    console.warn("agent 窗口最大化失败，按默认大小用:", e);
  }
  try {
    const first = (await chrome.tabs.query({ windowId: w.id }))[0];
    if (first) {
      await chrome.tabs.update(first.id, { pinned: true });
      await rememberAnchorTab(first.id);
    }
  } catch (e) {
    console.warn("锚点页钉住失败:", e);
  }
  await persist();
  return S.agentWindowId;
}

async function openAgentWindow() {
  if (S.agentWindowId == null) return { ok: false, reason: "还没有 agent 窗口" };
  const w = await chrome.windows.get(S.agentWindowId).catch(() => null);
  if (!w) {
    S.agentWindowId = null;
    await persist();
    return { ok: false, reason: "agent 窗口已经不在了" };
  }
  try {
    await chrome.windows.update(S.agentWindowId, { focused: true });
  } catch (e) {
    return { ok: false, reason: String(e?.message || e) };
  }
  await persist();
  return { ok: true, windowId: S.agentWindowId };
}

async function createAgentTab() {
  return createOwnTab(async () => {
    let sepWin = false;
    try {
      sepWin = !!(await prefGet("sepWin"));
    } catch {}
    if (!sepWin) return chrome.tabs.create({ url: "about:blank", active: false });
    const wid = await ensureAgentWindow();
    if (wid == null) return chrome.tabs.create({ url: "about:blank", active: false });
    return chrome.tabs.create({ windowId: wid, url: "about:blank", active: false });
  });
}

async function groupInto(sid, tabId, label) {
  const s = sess(sid);
  if (label) s.label = String(label).slice(0, 40);
  const tabWindowId = (await chrome.tabs.get(tabId)).windowId;

  if (s.groupId != null) {
    try {
      const g = await chrome.tabGroups.get(s.groupId);
      if (g.windowId === tabWindowId) {
        groupLedgerWrite(s.groupId, s.agent, sid, s.label);
        return await chrome.tabs.group({ tabIds: tabId, groupId: s.groupId });
      }
      s.groupId = null;
    } catch {
      s.groupId = null;
    }
  }
  const gid = await chrome.tabs.group({ tabIds: tabId, createProperties: { windowId: tabWindowId } });
  await chrome.tabGroups.update(gid, {
    title: groupTitle(s, await agentGroupCount(gid)),
    color: groupColor(s),
    collapsed: true,
  });
  if (S.agentWindowId == null || tabWindowId !== S.agentWindowId) {
    try {
      await chrome.tabGroups.move(gid, { index: -1 });
    } catch (e) {
      console.warn("标签组挪到最右失败:", e);
    }
  }
  s.groupId = gid;
  groupLedgerWrite(gid, s.agent, sid, s.label);
  await queueTitleSync();
  return gid;
}

async function setState(sid, state) {
  const s = sess(sid);
  s.state = STATES.includes(state) ? state : DEFAULT_STATE;
  await syncGroupTitle(s);
  await syncActionIcon();
  return s.state;
}

const STATE_RANK = { failed: 3, attention: 2, running: 1 };
const BADGE_COLOR = { failed: "#DC2626", attention: "#D97706", running: "#2563EB" };
let actionIconSig = null;
async function syncActionIcon() {
  try {
    let tabs = 0;
    let worst = null;
    for (const [k, s] of sessions) {
      const n = heldTabs(k).length;
      if (!n) continue;
      tabs += n;
      const st = STATES.includes(s.state) ? s.state : DEFAULT_STATE;
      if (!worst || (STATE_RANK[st] || 0) > (STATE_RANK[worst] || 0)) worst = st;
    }
    const key = tabs ? worst || DEFAULT_STATE : "idle";
    const sig = `${key}:${tabs}`;
    if (sig === actionIconSig) return;
    actionIconSig = sig;
    await chrome.action.setIcon({
      path: {
        16: `icons/icon-${key}-16.png`,
        24: `icons/icon-${key}-24.png`,
        32: `icons/icon-${key}-32.png`,
        48: `icons/icon-${key}-48.png`,
        64: `icons/icon-${key}-64.png`,
        128: `icons/icon-${key}-128.png`,
      },
    });
    await chrome.action.setBadgeText({ text: tabs ? String(tabs) : "" });
    if (tabs) {
      await chrome.action.setBadgeBackgroundColor({ color: BADGE_COLOR[key] || BADGE_COLOR.running });
      await chrome.action.setTitle({
        title: `Agent in Chrome —— 托管着 ${tabs} 个标签页${key === "attention" ? "，需要你介入" : key === "failed" ? "，有任务失败了" : ""}`,
      });
    } else {
      await chrome.action.setTitle({ title: "Agent in Chrome" });
    }
  } catch (e) {
    actionIconSig = null;
    console.warn("同步工具栏图标失败:", e);
  }
}

async function syncGroupTitle(s) {
  if (s.groupId == null) return;
  try {
    await chrome.tabGroups.update(s.groupId, {
      title: groupTitle(s, await agentGroupCount()),
      color: groupColor(s),
    });
  } catch {
    let gone = false;
    try {
      await chrome.tabGroups.get(s.groupId);
    } catch {
      gone = true;
    }
    if (gone) s.groupId = null;
  }
}

async function inMyGroup(sid, tabId) {
  const s = sessions.get(sid);
  if (!s || s.groupId == null) return false;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  return !!tab && tab.groupId === s.groupId;
}

async function cdpNavigate(tabId, url) {
  const r = await cdp(tabId, "Page.navigate", { url });
  if (r && r.errorText) {
    const hint = /ERR_ABORTED/i.test(r.errorText)
      ? "（ERR_ABORTED 常见于：这个地址触发了下载而不是页面导航，或导航被页面自己取消）"
      : "";
    throw new Error(`导航失败：${r.errorText}${hint}。地址：${url}`);
  }
  return r;
}

function lastDocStatus(tabId) {
  const arr = networkRing.get(tabId) || [];
  for (let i = arr.length - 1; i >= 0; i--) {
    if (arr[i].type === "Document") {
      if (arr[i].failed) return { docFailed: arr[i].failed };
      if (arr[i].status !== undefined) return { docStatus: arr[i].status };
      return null;
    }
  }
  return null;
}

SW_HOOKS.setState = setState;
SW_HOOKS.syncActionIcon = syncActionIcon;
SW_HOOKS.housekeeping = housekeeping;

export {
  agentGroupCount,
  anchorUrl,
  assertNavigable,
  cdpNavigate,
  createAgentTab,
  dropTab,
  ensureAgentWindow,
  envelopePageFor,
  groupColor,
  groupInto,
  groupTitle,
  handleDebuggerDetach,
  handleTabCreated,
  handleTabGroupRemoved,
  handleTabRemoved,
  handleTabUpdated,
  heldTabs,
  holdTab,
  housekeeping,
  inMyGroup,
  lastDocStatus,
  listTabs,
  onSessionEnd,
  openAgentWindow,
  orphanGroups,
  pendingSpawnStatus,
  reclaimForSid,
  releaseBookkeeping,
  releaseTab,
  requireTarget,
  setState,
  sweepDormant,
  sweepOrphanGroups,
  syncGroupTitle,
  ungroupIfEmptying,
  withTarget,
};
