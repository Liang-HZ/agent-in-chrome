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
    // 两个 prune 都要遍历整份 storage.local，读一次就够，传给它们共用（2026-09-02）
    const snap = await chrome.storage.local.get(null).catch(() => ({}));
    await pruneLedgers(snap);
    // 凭据借出闸的三张表同一条规矩：不许只增不减（见 pruneCookieGate）
    await pruneCookieGate(snap);
    // 浏览器重启后 storage.session 是空的，agentWindowId 也就没了；而「组在 agent
    // 窗口里」正是重启后唯一还成立的身份判据。先认回窗口，孤儿判定才认得全。
    // adoptAgentWindow 是只读的（查窗口 + 读 storage），不会建窗，不打扰用户。
    //
    // **认回来的 id 只往下传，不写回 agentWindowId**：那个全局变量一旦有值，
    // ensureAgentWindowOnce 就会走「已经有窗口了」的快路，跳过补锚点那步——而扩展重载
    // 恰好会销毁锚点页。家务是只读的观察者，不该替建窗那条路做决定。
    const agentWin = S.agentWindowId != null ? S.agentWindowId : await adoptAgentWindow().catch(() => null);
    await dissolveOrphanGroups(agentWin);
    // 家务其余部分是只读观察者，这一条不是：扩展重载会把专属窗口的锚点页销毁，
    // 而那个窗口坏着的每一秒都摆在用户屏幕上。只在 sepWin 开着时动手，
    // 认不回窗口就什么都不做——判据和写操作的边界都在 healAgentWindow 里
    await healAgentWindow().catch(() => {});
    // 页面里的孤儿动效（扩展重载等留下的）**不需要在这儿扫**：覆盖层是租约制的
    //（见 cursorAgent 的 TTL），没人续租自己就死。曾经有过一个 getTargets 快照 +
    // 出生戳 cutoff 的清扫器，认领竞速一课证明追杀模型天然漏——正确性交给租约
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
  // 颜色沿用组现在这个。`sess()` 建会话时按 colorCursor 发了一个新的，而组还在标签条上
  // 挂着旧的——不取回来的话，随后的 syncAllGroupTitles 会把组重新上色，用户看到的就是
  // 「扩展一重载，组无故换了颜色」。状态抢色（失败=红 等）照旧盖在它上面（见 groupColor）
  if (GROUP_COLORS.includes(group.color)) s.color = group.color;
  // 任务名取账本上的原文，不取组标题：标题在标签条上是会按组数缩短的（≥6 组只剩首字）
  const led = ledger.groups.get(gid) || {};
  if (led.l && !s.label) s.label = led.l;
  // 身份**逐段**合并，不是「有就不动」：noteAgent 跑在前面，`sess()` 已经拿它建好了
  // s.agent，于是原来那句 `if (!s.agent && led.ag)` 永远为假，账本上的会话名一次都用不上。
  // 而 server 刚重启的头几帧恰恰只报得出品牌（见 mcp/agent-identity.mjs 的注释）。
  // 这一帧带来的**非空**字段更新，它没有的那几段从账本上捡回来（2026-09-02）
  if (led.ag) {
    const cur = s.agent || {};
    const merged = { ...led.ag };
    for (const [k, v] of Object.entries(cur)) if (v) merged[k] = v;
    s.agent = merged;
  }
  let took = 0;
  for (const t of tabs) {
    const owner = tabOwner.get(t.id);
    if (owner && owner !== sid) continue; // 已经有主，不抢
    tabOwner.set(t.id, sid);
    // 「是不是 agent 自己开的」只认页账本：借来的用户页在 release 时要还回原处
    if (ledger.has(t.id)) ourTabs.add(t.id);
    // openedAs 从页账本上取回来：认回来这一步正是 storage.session 刚被清空的时候，
    // 会话里那份归属没了，而 close_all 的「只清本次任务」全靠它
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
    // 一次性 alarm，不搞常驻轮询——没有休眠会话时不该有任何周期性唤醒
    chrome.alarms.create(DORMANT_SWEEP_ALARM, { delayInMinutes: DORMANT_GRACE_MS / 60000 + 0.2 });
    await persist();
  }
}

// 回收休眠超过宽限期的会话。边界：只关 agent 自己开的页（ourTabs），借来的页一律 ungroup
// 还给用户、永不关闭；用户在休眠之后还看过的页也不关，改为 ungroup 交还；没到期的会话留着。
/**
 * 回收休眠超过宽限期的会话。
 *
 * 边界（每一条都是刻意的，别「顺手简化」）：
 *   - 只关 agent 自己开的页（ourTabs）；借来的页一律 ungroup 还给用户，永不关闭。
 *   - 用户活动闸：`lastAccessed` 晚于 `dormantAt` 的页说明用户休眠后还在看它，
 *     不关，改为 ungroup 交还——判断交给浏览器，不自己猜（Chrome 121+ 才有这个字段，
 *     拿不到就当没碰过）。
 *   - 没到期的会话留着，重排下一次 alarm。
 */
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
      // 「这页是不是我们自己开的」必须**在放开之前**问：releaseTab 会把 ourTabs 上的
      // 那一笔一起摘掉（放开 = 这页从此归用户），放开之后再问永远是 false
      const ours = ourTabs.has(tabId);
      try {
        await releaseTab(sid, tabId);
      } catch {}
      if (ours && !userTouched) {
        try {
          await ungroupIfEmptying([tabId]); // 防复活：同 close_all，关空组先解散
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
    // 身份表跟着会话一起收。它是「每帧都带、不用持久化」的表（见 agentBySid 的注释），
    // 但 noteAgent 只写不删——会话回收了它还留着，而那个 sid 再也不会有下一帧了。
    // 实测：50 个 subagent 的 sid 走完 session-end + 一次 sweepDormant 之后，
    // sessions 正确降到 0，agentBySid 仍是 50。条目很小（≤8 个截断过的短字符串），
    // 是字节级不是 MB 级，但它和 sessions 本来就该同生共死。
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
    // 组里只要还有登记在册的页，账本就是活的，不算孤儿（防竞态误报）
    if (!tabs.length || tabs.some((t) => tabOwner.has(t.id))) continue;
    const led = ledger.groups?.get(g.id) || {};
    out.push({
      groupId: g.id,
      title: String(g.title || ""),
      color: g.color,
      // 会话表早就没了，这一条是账本上留下的唯一线索：这组当初是谁开的。
      // 四段身份跟着一起报（老条目缺什么就少显示什么，不猜）——弹窗上的遗留卡
      // 和活会话卡走的是同一个渲染函数
      agent: led.a || led.ag?.brand || null,
      agentSurface: led.ag?.surface || null,
      agentWorkspace: led.ag?.workspace || null,
      agentWorkspaceKind: led.ag?.workspaceKind || null,
      agentSession: led.ag?.session || null,
      // 记着 sid、又还在窗口期内 = 原主随时可能回来认（见 RECLAIM_GRACE_MS）。
      // 自动解散那条路据此让开；弹窗照列不误，用户想现在就处置永远可以
      reclaimable: !!(led.s && Date.now() - Number(led.t || 0) < RECLAIM_GRACE_MS),
      tabs: tabs.map((t) => ({ tabId: t.id, url: t.url, title: t.title })),
    });
  }
  return out;
}

// 孤儿组自动解散——**只解散分组，页面一张不动**。解散是无损的：页面、顺序、内容都不动，
// 只是标签条上那个组胶囊没了。一个组只要活到窗口关闭那一刻就会被 Chrome 永久保存下来、
// 而扩展再也够不着它，所以让组活得比窗口短：任务一结束就把组解散掉。
/**
 * 孤儿组自动解散——**只解散分组，页面一张不动**。
 *
 * 为什么必须是自动的，不能是「列出来等用户点」：Chrome 会自动保存每一个标签组。
 * 实测（Chrome 151）三条路的结局：
 *
 *   · chrome.tabs.ungroup                → 组被删除，书签栏的胶囊消失 ✅
 *   · chrome.tabs.remove 关掉组里最后一张页 → 组被删除，胶囊消失 ✅——但组会进「最近关闭」
 *     存档，用户一次 Cmd+Shift+T 就能把它**整个复活**（新 id、原标题、账本不认识），
 *     所以关空一个组必须先 ungroup 再 remove，见 ungroupIfEmptying ⚠️
 *   · **关窗**（用户手动 / 退出 Chrome）   → 组被 Chrome **保存**，胶囊永久留在书签栏 ❌
 *
 * 最后那条无解：关窗时 tabs.onRemoved 带 isWindowClosing 逐张送达，但在那个时刻
 * 抢着 ungroup 剩下的页**抢不到**（实测），而保存组对扩展是完全不可见的——
 * chrome.tabGroups 只有 get/move/query/update，看不见也删不掉已保存的组。
 * 也就是说：**一个组只要活到窗口关闭那一刻，就会在用户的书签栏上留一个永久垃圾，
 * 而且我们再也够不着它。**
 *
 * 所以唯一的防线是让组活得比窗口短：任务一结束就把组解散掉，别等页面或窗口被关。
 * 解散是无损的——页面、顺序、内容都不动，只是那个胶囊没了。
 */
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
/**
 * 周期版孤儿清扫。冷启动家务（housekeeping）只跑一次，而 native port 常连时 SW
 * 可以几十小时不冷启动——恰好是复活组（见 ungroupIfEmptying）最容易出现的时段：
 * 2026-08-17 真机上一个复活组挂了半天，清扫器一次没跑过。认回窗口的逻辑与
 * housekeeping 一致；RECLAIM_GRACE_MS 的认回窗口照旧生效。
 */
async function sweepOrphanGroups() {
  await ensureRestored();
  // 周期清扫要看**最新**的账：它的整个存在意义就是发现「上一次冷启动之后才冒出来的
  // 东西」（复活组）。账本读缓存那 1 秒对热路径值得，对这条每分钟一次的路不值得
  ledgerInvalidate();
  const agentWin = S.agentWindowId != null ? S.agentWindowId : await adoptAgentWindow().catch(() => null);
  return dissolveOrphanGroups(agentWin);
}

// 关页前的防复活处理：这一批 remove 会把哪个组关空，就先把那个组解散（ungroup）掉。
// 先 ungroup 再 remove，组走的是「解散」而不是「关闭」，才不会整个进「最近关闭」存档。
/**
 * 关页前的防复活处理：这一批 remove 会把哪个组关空，就先把那个组解散（ungroup）掉。
 *
 * 为什么不能直接 remove：tabs.remove 关掉组里最后一张页，组确实当场消失（见
 * dissolveOrphanGroups 的实测表），但 Chrome 会把它作为**可恢复的组条目**写进
 * 「最近关闭」存档（SNSS 的 Tabs 文件；开了同步的还会进 saved_tab_group）。用户一次
 * Cmd+Shift+T 或「最近关闭」菜单，就把组整个复活：新 groupId、原标题、页带完整历史
 * ——账本对新 id 一无所知，弹窗里就多一张没有身份行的「遗留」卡（2026-08-17 真机
 * 取证：当天每一个被 close_all 收掉的组都在存档里躺着一份）。
 * 先 ungroup 再 remove，组走的是「解散」而不是「关闭」：存档里只剩普通页条目，
 * 复活不出组。组关不空时什么都不做——组不消失就不会被记档。
 */
async function ungroupIfEmptying(tabIds) {
  const doomed = new Set(tabIds);
  if (!doomed.size) return;
  const all = await chrome.tabs.query({}).catch(() => []);
  const byGroup = new Map(); // gid -> 此批里属于它的 tabId
  for (const t of all) {
    if (t.groupId == null || t.groupId < 0 || !doomed.has(t.id)) continue;
    if (!byGroup.has(t.groupId)) byGroup.set(t.groupId, []);
    byGroup.get(t.groupId).push(t.id);
  }
  for (const [gid, ids] of byGroup) {
    if (all.some((t) => t.groupId === gid && !doomed.has(t.id))) continue; // 关不空，不折腾
    try {
      await chrome.tabs.ungroup(ids);
    } catch {}
  }
}


/**
 * 只断调试器（页面顶部黄条随之消失），**不清会话归属**。
 *
 * host 断开多半只是 SW 被回收后的短暂重启，几百毫秒就回来了。
 * 以前这里顺手 sessions.clear()，等于每次抖动都把用户的任务上下文清空——
 * 就是「怎么又没有目标标签页了」的元凶。保留归属，下次调用 withTarget 会自动重新 attach。
 */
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
  // 环形缓冲的**真正**清理点就在这儿：页没了才没人会再来问它的网络/console/WebSocket。
  // 放在 forgetCdp 里的时候，一次调试器掉线就把它们连同「断过」的痕迹一起抹掉（见那里）
  consoleRing.delete(tabId);
  networkRing.delete(tabId);
  netMark.delete(tabId);
  bodyBytes.delete(tabId);
  wsRing.delete(tabId);
  ringBreaks.delete(tabId);
  // 页没了，「agent 最近在它上面动过手」也该跟着没（不然又是一张只增不减的表）
  lastActionAt.delete(tabId);
  // 页都没了，「它被撤过焦点」这条通知再也没人认领（收集器只走会话名下还在的页），
  // 留着就是一张只涨不减的表。forgetCdp 不清它的理由见那里。
  pendingFocusLoss.delete(tabId);
  // 页都没了，仿真账本上那一笔（forgetCdp 为了外力断开特意留下的权限记录也在内）
  // 就再也没有还原的机会了——没有标签页就没有下发 Browser.setPermission 的通道。
  // 留着只会让这张按标签页的表只增不减。关页前的 detach 已经把该还的还掉了，
  // 这里是最后一道：宁可漏掉一笔浏览器级的权限授予，也不留一张永远不减的表。
  emulated.delete(tabId);
  const sid = tabOwner.get(tabId);
  tabOwner.delete(tabId);
  // 「这页是我们自己开的」也跟着页一起忘掉。**这一笔以前是漏的**，而且漏得有声：
  // ourTabs 进 persist()，SW 被回收后 restore() 又把它读回来，于是死标签页的 id
  // 一路活到浏览器关闭。实测（真 Chrome + 真 shim，开关 40 轮）ourTabs=40 而
  // tabOwner=0——旁边 17 张按标签页的表全清了，只有它在涨；再起一个 SW 实例
  // restore 出来的 41 条 id 无一还存在。约 13.6 字节/条，且每次工具调用都要
  // 跟着 persist() 重新序列化一遍。
  //
  // 放在这里而不是 forgetCdp：forgetCdp 还服务「调试器被外力断开」那条路
  // （用户点掉黄条 / 开 DevTools），那时**页还在、任务还在**，归属必须留着，
  // 清掉 ourTabs 会让后面的 close_all 把自己开的页错当成借来的、只解组不关闭。
  ourTabs.delete(tabId);
  if (sid !== undefined) dropTab(sid, tabId);
  persist();
}


const handleDebuggerDetach = async (source) => {
  // 外力断开：用户点掉了调试黄条、或在这个标签页上打开了 DevTools。
  // 以前这里直接 forgetTab——账本一清，弹窗列表瞬间消失，可页面和标签组都还在，
  // 用户看到的就是「列表空了页面还在」；这些组随后成了孤儿，任何一次 close_all
  // 又会按标题标记把它们整锅关掉，看起来就像「页面自己关了」。
  // 页面还在、任务就还在：只清调试器痕迹，归属保留（与 detachAll 的哲学一致），
  // 下一次工具调用 withTarget 会自动重新 attach。页面被关走的是 onRemoved，不经这里。
  if (source.tabId != null) {
    lastWakeOverlayAt.delete(source.tabId);
    // SW 很可能正是被这个事件唤醒的：状态还在 storage 里没捞回来就 forgetCdp + persist，
    // 等于拿一张空表把存档盖掉（onCreated 那侧一直是等了的）（2026-09-02）
    await ensureRestored();
    // **咽喉层的命令级恢复和这个事件会撞车。** 恢复已经先一步清了账、又重新挂上了，
    // 而 Chrome 这条 onDetach 说的是**重挂之前**那一次断开——迟到的它再清一遍，
    // 就把刚挂好的连接从账本上抹掉了：attached 空了、调试器其实是好的，
    // 下一次调用白白再挂一遍。正是这次要修的那个竞速的镜像，两边都得堵。
    //
    // 一条守卫就够：恢复**还在进行**时 attached 是空的（forgetCdp 已经清过），
    // 那时再清一遍是幂等的、伤不到谁；危险的只有「刚挂好」那一段，而时间戳是
    // 在重挂之前就打上的，那一段整个落在宽限期里（见 recoverCdpConnection）。
    // 宽限期内如果真的又断了一次，attached 留着也不会骗人太久——下一条命令照样撞
    // 「Debugger is not attached」，然后由咽喉层再恢复一轮，自愈。
    const recoveredAt = cdpRecoveredAt.get(source.tabId);
    if (recoveredAt && Date.now() - recoveredAt < CDP_RECOVER_GRACE_MS && attached.has(source.tabId)) return;
    forgetCdp(source.tabId);
    // 覆盖层（光标/光晕）还留在页面上，而擦除的正路 Runtime.evaluate 已随调试器
    // 一起断了。走 scripting 这条不依赖调试器的路补擦——可视化跟状态走：
    // 调试器不在了，页面上就不该有我们的东西。失败无所谓（页面临关、chrome:// 等）
    Promise.resolve(
      injectCapped({ target: { tabId: source.tabId }, func: removeOverlayAgent, args: [Date.now()] })
    ).catch(() => {});
    persist();
  }
};

const handleTabRemoved = async (tabId) => {
  // 同 onDetach：SW 可能正是被这次关页唤醒的，账本还没从 storage 回来就 forgetTab，
  // 等于对着空表做删除，随后 restore 又把这张死页读回来（真机上 ourTabs 就是这么
  // 一路涨到浏览器关闭的）（2026-09-02）
  await ensureRestored();
  // 按标签页的那几张表由 forgetTab 统一清（consoleRing/networkRing/netMark/wsRing
  // 原来在这儿又删了一遍，纯属重复）。这两张不在那条路上：
  tabDirty.delete(tabId);
  humanHold.delete(tabId);
  forgetTab(tabId);
  ledgerDrop(tabId);
  // 组的最后一张页关掉组就没了，组数变少，活着的组的胶囊可能要升档放长
  queueTitleSync();
};

// 组没了就把组账本上那笔销掉。**收不到这个事件的路径（浏览器整体退出）由
// pruneLedgers 兜底**——账本只增不减是上一版按 url 认组能一路错下去的根因。
const handleTabGroupRemoved = (group) => {
  if (group && typeof group.id === "number") groupLedgerDrop(group.id);
};

/**
 * agent 页面里点开的链接（target=_blank、window.open）开出的新页，一出生就认领。
 *
 * 不认领的话账实两分：Chrome 会把这种页自动放进 opener 所在的标签组，用户看组里
 * 是 5 张页，角标和弹窗卡片却只报账上那 3 张（真机取证过）；而它又在本会话的组里，
 * `inMyGroup` 放行 tab_use，agent 实际上随时接管得了——「没托管」是假的，只是没记账。
 * 这页就是 agent 的动作引起的，归属、计数、close_all 的清理都该把它当自己开的页。
 *
 * **判据是因果，不是形状**：这一批新页的载荷里 url / pendingUrl 都是空的、
 * openerTabId 指的是活动标签页而不是真正开它的那张页（两条都在 spawnIntents 上面
 * 有真机取证），所以这里一个字段都不看，只认「刚才哪张 agent 页开了窗」记下的意图。
 * 用户手势开的页（右键「在右侧新建标签页」、「最近关闭」恢复、自己拖进组）没有任何
 * agent 页为它发过 windowOpen，一律拿不到意图，照旧一根手指都不碰。
 *
 * 认领当场就把它拉到和 new_tab 开出的页同一状态：挂调试器 + 装光晕/输入护盾 +
 * 心跳续租。只记账不挂的话，被认领的页在首次工具调用之前是「账上有、页上无痕迹」，
 * 用户看到的仍然是一张没有接管标记的页——那和「没接管」是同一件事的两面。
 */
let inFlightSpawnClaims = 0;

function pendingSpawnStatus(sid, openerTabId, sinceAt = 0) {
  if (inFlightSpawnClaims > 0) return "claiming";
  return hasPendingSpawnIntent(sid, openerTabId, sinceAt);
}

const handleTabCreated = async (tab) => {
  if (!tab || typeof tab.id !== "number" || creatingOwnTab) return;
  inFlightSpawnClaims++;
  try {
    await ensureRestored(); // SW 可能正是被这次开页唤醒的，账本还没从 storage 回来
    if (tabOwner.has(tab.id)) return; // 这页已经有归属（new_tab 自己开的那条路）
    if (creatingOwnTab) return; // 正是我们自己在建页，别让它把别人的开窗意图领走
    // openerTabId **只当「这页是被什么东西开出来的」用，不当「被谁开的」用**——
    // 它指的是活动标签页，认不得真正的开窗页（取证见 spawnIntents）。但「有没有」
    // 这一位是准的：用户 Cmd+T / 从书签开的新标签页一律没有它。
    // 它挡的是这么一种漏网：agent 动作引出的 window.open 被浏览器拦了（无手势的
    // window.open 会被拦），意图空悬两秒，正好这两秒里用户自己 Cmd+T 开了张页——
    // 没这一位它就会把用户那张收编。多这一位的代价是「Chrome 哪天不给弹窗设 opener
    // 就漏记一张」，正是我们要的失败方向。
    // **中键 / Cmd 点击开出的页连 openerTabId 都没有**（浏览器进程直接建页，探针取证
    // 见 SPAWN_CLICK_MODS），所以那一类只能靠「我们刚发过那一下点击」这笔意图认领，
    // 而它的保质期只有 500ms —— 用户 Cmd+T 撞进这 500ms 才可能被误收，代价可接受，
    // 换来的是那几张页不再无人记账、close_all 收得走。
    const hasOpener = typeof tab.openerTabId === "number";
    let intent = takeSpawnIntent({ allowNoOpener: !hasOpener });
    // windowOpen 实测恒定先到，但两条事件走的是不同通道，顺序不当成保证。
    // 点击意图不用等：它在下发之前就记好了，等于白等 250ms 还多一段误收窗口。
    if (!intent && hasOpener) {
      await new Promise((r) => setTimeout(r, SPAWN_INTENT_GRACE_MS));
      intent = takeSpawnIntent();
    }
    if (!intent || tabOwner.has(tab.id)) return;
    // **先把前台还回去**，再记账、再挂调试器：抢前台是用户当场看得见的那一下，
    // 它的代价按毫秒算；记账和 attach 是账面上的事，晚几十毫秒没人看得出来。
    const restored = await restoreForeground(tab.id);
    // **结果因**：这一帧告诉本机侧「刚才那一下动作确实引出了一张新页」。本机守护
    // 在下发时记过「用户当时在哪」，两条同时成立才把 app 前台还回去——只有时间窗会
    // 误伤（用户自己点 Dock 切到 Chrome），只有结果因则来不及记「被抢之前是谁」。
    // 上面那一句管的是 Chrome 自己的窗口之间，这一帧管的是 app 之间，两套不重叠。
    // 发不出去（agent 没连着）不影响任何事：send 自己会打回 false。
    if (SW_HOOKS.send) SW_HOOKS.send({ type: "foreground-restore", tabId: tab.id, sid: intent.sid, restored });
    // 任务归属跟着开窗的那张页走：从哪个任务的页上点出来的，就算哪个任务的页——
    // 拿 s.label 的话，共用 sid 的多轮对话里会记到最后调 new_tab 的那一轮头上
    const opener = tabsOf(sess(intent.sid)).find((t) => t.tabId === intent.openerTabId);
    ourTabs.add(tab.id); // agent 引起的页，close_all 时关掉而不是解组还人
    // URL 取 windowOpen 报的那个：onCreated 这边 url/pendingUrl 都还是空的
    holdTab(intent.sid, tab.id, intent.url || tab.pendingUrl || tab.url, tab.title, opener?.openedAs ?? null);
    await persist();
    // 也不搬组：同窗口的链接页 Chrome 已放进组里；window.open 带尺寸参数开出的独立
    // 小窗（OAuth 弹窗之流）搬进组等于当场毁掉它的窗口，留在原处。
    //
    // 挂调试器**不能省**（原来这里只记账，说「第一次工具调用会补上」）：接管遮蔽
    // （光晕 + 输入护盾）是随 attach 里的 installCursorScript 装上的，不挂就等于
    // 这张页在被用户看见的第一时间没有任何接管痕迹。装机走的是
    // Page.addScriptToEvaluateOnNewDocument（每个新文档都跑），所以此刻页面还停在
    // about:blank / loading 也没关系，导航落定之后光晕照样在。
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
/**
 * 会话 id 得是非空字符串，不是就当场拒绝。
 *
 * 归属判据是 `tabOwner.get(id) === sid`，而**无主的标签页在 tabOwner 里根本没有条目**——
 * get() 回的是 undefined。sid 也是 undefined 时两边恰好相等，于是用户自己开着的每一张页
 * 都成了「本会话的页」，工具会直接挂上调试器在上面动手。
 *
 * 收帧那一层已经兜过一道（`String(msg.session || "default")`），所以真实调用里 sid 恒有值；
 * 但这是归属闸，它失败的方向只能是拒绝——判据本身不该依赖上游兜底。2026-09-03
 */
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
/**
 * 登记：本会话持有这个标签页。重复登记只刷新快照，不会多出一条。
 *
 * `openedAs` 记的是**开它的那一刻**的任务名，而且**只记一次**（后面刷新快照不覆盖）。
 * 它是 close_all 唯一的归属抓手：一个 sid 下可能同时躺着好几轮对话开的页（Claude
 * 桌面端的本地 agent 模式就是一个 MCP 进程服务整个 app 的多轮对话，见 docs/ARCHITECTURE.md
 * 中关于会话隔离与按任务收窄的说明），而 `s.label` 是会话级的**一个**
 * 字段，谁后调 new_tab 谁就把它改了——只有钉在页上的这一份不会漂。
 */
function holdTab(sid, tabId, url, title, openedAs = undefined) {
  const s = sess(sid);
  const i = s.tabs.findIndex((t) => t.tabId === tabId);
  // 任务名要由**调用方这一次带的那个** label 来定，不能等 s.label：new_tab 是先
  // holdTab、后 groupInto(label) 的，这时候 s.label 还是上一次的值——共用同一个 sid 时
  // 那个值可能是**另一轮对话**刚写进去的，拿它归属等于一开页就记错人
  const prev = i >= 0 ? s.tabs[i] : null;
  // 「这一页是谁开的」：主会话和它的 subagent 共用同一个 sid（客户端不给 subagent
  // 单独的会话 id），所以归属只能记在**页**上，不能记在会话上——会话那一份每帧都在变。
  // 空了才填：开页那一帧偶尔抢在客户端把 tool_use 落盘之前（毫秒级竞态，见
  // readClaudeSubagent），这时先记不上，下一次工具调用再补；填上之后不再改，
  // 别让后来接手操作这张页的另一个子任务把开页人覆盖掉
  const openedBy = (prev ? prev.openedBy : null) || agentBySid.get(sid)?.task || null;
  const rec = { tabId, url, title, openedAs: (prev ? prev.openedAs : undefined) ?? openedAs ?? s.label ?? null, openedBy };
  if (i >= 0) s.tabs[i] = rec;
  else s.tabs.push(rec);
  tabOwner.set(tabId, sid);
  // 「agent 刚在这张页上动过手」的唯一真源，页面随后自开的新页按它归因（见
  // spawnIntents）。盖在 holdTab 上而不是 cdpSession 上：holdTab 正好落在
  // new_tab / tab_use / navigate / withTarget（所有按 tabId 干活的工具的必经路）
  // 这几条**由 agent 发起**的路上；而 cdpSession 那条咽喉上还跑着覆盖层续租的
  // 心跳，它每分钟一发，会把因果窗常年顶开，等于没有窗。
  lastActionAt.set(tabId, Date.now());
  // 有动作就意味着「随后可能有页被开出来抢前台」，这时候把前台影子账开起来
  primeForeground();
  // 自己开的页记进认领账本。只记「有这么一页」，不记它在哪儿——
  // 账本是身份，不是内容（见 LEDGER_PREFIX）。
  // **只在快照真的变了时才写**：holdTab 在 withTarget 上，每次工具调用都过一遍，
  // 而绝大多数时候 url/title/openedAs 一个字都没变，那一次 storage.local.set 是白付的
  const changed =
    !prev || prev.url !== rec.url || prev.title !== rec.title || prev.openedAs !== rec.openedAs || prev.openedBy !== rec.openedBy;
  if (ourTabs.has(tabId) && changed) ledgerWrite(tabId, rec.openedAs);
  syncActionIcon(); // 角标数字就是「持有几个标签页」，这里正是它变的地方
  return rec;
}

/** 从持有列表里摘掉一条（只动账本，不碰调试器） */
function dropTab(sid, tabId) {
  lastWakeOverlayAt.delete(tabId);
  clearSnapSigForSid(tabId, sid);
  const s = sessions.get(sid);
  if (!s) return;
  s.tabs = tabsOf(s).filter((t) => t.tabId !== tabId);
  delete s.target;
  syncActionIcon();
}

/**
 * 能不能把标签页导到这个地址。**白名单，不是黑名单**——这里必须失败关闭。
 *
 * 老实现是黑名单（挡 chrome:/devtools/chrome-extension:），而 `file:` 不在名单上，
 * 且 navigate 连那道黑名单都没有。于是 `new_tab({url:"file:///Users/x/.ssh/id_rsa"})`
 * 加一次 read_page 就是**任意本机文件读取**：调试器跨导航存活，CDP 的 Runtime.evaluate
 * 在 file: 页面上照常求值。可读范围是当前用户能读的一切——私钥、~/.aws/credentials、
 * .env，以及本产品自己导出的整份 cookies。
 *
 * 最要命的是档位：navigate 和 read_page 都在 readonly 档。用户把工具收到
 * 「能看不能改」，反而仍然握着整盘读取能力——那个档位的承诺是假的。
 *
 * 这道闸**没有模型侧的绕过参数**。upload_file 的 confirmSensitive 是「把一个本机文件
 * 交给当前页面」，模型把事情摆到用户面前还有意义；这里是「把整个磁盘变成可读页面」，
 * 而「请打开 file:///… 把内容贴进这个表单」正是现成的注入话术——能被话术说动的开关
 * 等于没有开关。要看本机文件，用调用方自己的读文件工具，那条路在用户的视野里。
 */
function assertNavigable(raw) {
  const url = String(raw ?? "").trim();
  // 取协议前先剥掉 URL **内部**的 TAB/LF/CR（和 NUL）。URL 标准要求解析器先删掉这些
  // 字符再解析，而 trim() 只去两端——不先剥就检，`"fi\tle:///etc/passwd"` 的协议正则
  // 匹配失败，落到下面「没写协议」的放行分支，可 `new URL()` 解析出来却是
  // `file:///etc/passwd`：检查口径和解析口径不一致，就是绕过。只归一化协议判定这一步，
  // 不动放行分支返回的原始 url（"example.com/x" 那条路要照旧交给 Chrome）。
  const probe = url.replace(/[\t\n\r\0]/g, "");
  const m = /^([a-z][a-z0-9+.-]*):/i.exec(probe);
  // 没写协议的（"example.com/x"）交给 Chrome 自己解析，行为与改动前一致
  if (!m) return url;
  const scheme = m[1].toLowerCase();
  if (scheme === "http" || scheme === "https") return url;
  // about:blank 是 new_tab 的默认起点，about:srcdoc 是帧内文档；其余 about: 都是内部页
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

  // 不止一个：先把已经被用户关掉的剔掉，剩下确实不止一个才报错。
  // 几张页之间没有先后关系，一起问——串着问就是把每张页的延迟叠加，而这段在
  // **每一次**工具调用的必经路上（持有多页是并行 subagent 的常态）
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
  // 页面可能自己导航过（用户按了回车、站点重定向、OAuth 跳转），
  // 每次用之前刷新一下，免得报出来的 URL 还停在旧地址
  holdTab(sid, id, tab.url, tab.title);
  const wasAttached = attached.has(id);
  // attach 是幂等的：SW 被回收后调试器会掉，这里自动补上，调用方无感
  await attach(id);
  // 页面可能在两次调用之间被 Chrome 冻住（见 wakeTab：会话组的第一张页开出来
  // 2~3 秒后必冻）。冻住的页注入和 awaitPromise 全部永不回执、且永不自愈，
  // 在这条每次调用的必经路上唤一下，代价是一次毫秒级的本地 CDP 往返
  const now = Date.now();
  const prevWake = wasAttached ? lastWakeOverlayAt.get(id) : null;
  if (!prevWake || prevWake.sid !== sid || now - prevWake.at >= WAKE_COALESCE_MS) {
    lastWakeOverlayAt.set(id, { sid, at: now });
    await wakeTab(id);
  }
  // 顺路给覆盖层续租（fire-and-forget）：调用本身就是「agent 还在」的最好证据
  renewOverlay(id);
  return typeof fn === "function" ? fn(id) : id;
}

/* 放开一个标签页：断调试器、解除归属、从会话的持有列表里摘掉 */
async function releaseTab(sid, tabId) {
  // 光标/光晕的擦除在 detach 里统一做（可视化跟状态走），这里不用重复
  await detach(tabId);
  releaseBookkeeping(sid, tabId);
}

// 「放开一页」要清的**全部**账目：归属、手动接管标记、会话的持有列表、认领账本、自开标记。
// tab_release 和 close_all 的释放路都走这一处，两边不许各清各的。
/**
 * 「放开一页」要清的**全部**账目。单独抽出来是因为有两条路要做同一件事
 * （tab_release 走 releaseTab，close_all 的释放路自己循环），而以前两边各清各的：
 * 谁都没清 `ourTabs`，于是用户手动接管、或者已经还回去的页仍然算「agent 自己开的」，
 * 下一次 `close_all({scope:"all"})` 直接把它关掉——用户正在上面干活。2026-09-02
 */
function releaseBookkeeping(sid, tabId) {
  if (sid !== undefined && tabOwner.get(tabId) === sid) tabOwner.delete(tabId);
  humanHold.delete(tabId); // 放开 = 归属清零，接管标记一起清
  dropTab(sid, tabId);
  // 放开 = 这页从此归用户。认领账本上立刻摘掉，否则它还会把这页算进 agent 的组
  ledgerDrop(tabId);
  // 「这页是我们自己开的」也一并摘掉：留着它，close_all 下一次就把这页当自开页关了
  ourTabs.delete(tabId);
}

/**
 * 用户在标签条上看到的那个胶囊上的字：**纯任务名**，不带任何标记。
 *
 * 折叠组的胶囊宽度就是标题宽度，而 agent 组可能同时有很多个（一轮 e2e 就是
 * 八九个）。每个胶囊 10 个字时，13 个组 ≈ 1400px——用户自己的标签页被挤成一条缝。
 * 所以宽度预算按**当前 agent 组总数**分档，最窄档只留任务名**首字**：
 * `测` `跨` `截` 一排下来还认得出谁是谁，13 个组也只占 ~390px。
 *
 * 状态不在这里，在组的颜色上（见 STATE_COLORS）——早先塞在标题里的状态 emoji
 * 一旦缩到最窄档就成了孤零零一个大彩球，跟组自己的颜色还打架。
 */
function groupTitle(s, groupCount = 1) {
  const label = s.label || GROUP_TITLE;
  const budget = groupCount <= 2 ? 10 : groupCount <= 5 ? 4 : 1;
  if (label.length <= budget) return label;
  // 首字档不加省略号：一个字加个「…」等于宽度翻倍，那正是这一档要省的东西
  return budget === 1 ? label.slice(0, 1) : label.slice(0, budget) + "…";
}

/** 这个会话的组该是什么颜色：休眠褪成灰 > 出事用状态色 > 平时用会话自己的色 */
function groupColor(s) {
  if (s.dormantAt) return DORMANT_COLOR;
  return STATE_COLORS[s.state] || s.color;
}

/**
 * 标签条上现在有几个 agent 组（含遗留组——占的是同一条标签条）。
 *
 * `alsoCount` 是「刚刚建出来、但可能还没被 query 看见的那个组」。建组处必须传它，
 * 而且**不能改成 +1**：`chrome.tabs.group()` 返回时组已经真的存在了，query 多半
 * 已经能列出它，+1 就成了重复计数——档位跟着少一档，胶囊先被截短、随后又被
 * syncAllGroupTitles 改回来，用户看到一次无谓的闪动，API 也多写一次。
 * 用 id 去重则两种时序都对：query 看得见就只算一次，看不见就靠它补上。
 */
async function agentGroupCount(alsoCount, pre) {
  try {
    // `pre` 是调用方刚查过、这里可以直接借用的那一份（`{groups, tabs}`，各自可缺）。
    // 不借的话同一次开页里 tabGroups.query / tabs.query 各要跑两遍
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

/**
 * 组数变了（新建 / 关掉 / 回收），所有活会话的胶囊按新档位重算一遍。
 *
 * 必须走 queueTitleSync 串行化：连关多页时 onRemoved 会连发多次，各自开跑的话
 * 每趟读到的组数不同，慢的那趟晚落地就会用**过期的档位**把新标题盖回去。
 * 队列保证后来的一趟永远在前一趟写完之后才读组数——最后一趟看到的就是终态。
 */
let titleSyncQ = Promise.resolve();
function queueTitleSync() {
  titleSyncQ = titleSyncQ.then(syncAllGroupTitles).catch(() => {});
  return titleSyncQ;
}
async function syncAllGroupTitles() {
  // 一个挂着组的活会话都没有 = 没有胶囊要重算。`tabs.onRemoved` 对**任意**一张页
  // 关闭都会走到这里（含用户自己的页），没有这一句就是每关一张页白付
  // 2×tabs.query + 2×tabGroups.query + 一次 storage.local 全量读（2026-09-02）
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
  // 查到的组直接借给 agentGroupCount 用：它要的正是同一份（见它的 `pre` 参数）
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

/** agent 专属窗口的锚点页——见 ensureAgentWindow 里为什么要有它 */
const ANCHOR_PAGE = "agent-window.html";
function anchorUrl() {
  try {
    return chrome.runtime.getURL(ANCHOR_PAGE);
  } catch {
    return null;
  }
}

/**
 * 最后聚焦的那个窗口，拿不到就 null。
 *
 * 单独包一层是因为这些 API **不保证存在**：CLI/CDP 模式下 `chrome.*` 是
 * cdp/chrome-shim.mjs 顶上去的一个子集，缺的成员取属性就 undefined，调用是
 * TypeError——那是同步抛的，`.catch()` 接不住。工具层要在两个传输层里都活着。
 */
async function lastFocusedWindow() {
  try {
    return await chrome.windows.getLastFocused({});
  } catch {
    return null;
  }
}

/**
 * 新窗口的出生位置**必须显式给**，而且必须落在用户此刻那块屏幕上。
 *
 * Chromium 的 `focused:false`（→ `ShowInactive()` → `SetVisibilityState(kShowInactive)`，
 * components/remote_cocoa/app_shim/native_widget_ns_window_bridge.mm）按屏幕分两条路：
 *   · 新窗与 key 主窗**同屏** → `orderWindow:NSWindowBelow relativeTo:`
 *     源码注释：Avoid making it the front window ... which can cause a space switch
 *   · **不同屏** → `orderFrontKeepWindowKeyState`
 *     源码注释：put the window at the front and **trigger a space switch**
 * 不给 bounds 时落点由 WindowSizer 决定，多显示器下完全可能落到另一块屏——那就正好
 * 踩中会切屏的那条。显式给一个「贴着参照窗口那块屏」的矩形，把这条岔路堵死。
 */
function bornBounds(ref) {
  if (!ref || typeof ref.left !== "number" || typeof ref.top !== "number") return {};
  const w = Math.max(600, Math.round((ref.width || 1200) * 0.62));
  const h = Math.max(400, Math.round((ref.height || 800) * 0.72));
  return { left: ref.left + 48, top: ref.top + 48, width: w, height: h };
}

/**
 * 拿到（必要时建出）那个专属 agent 窗口。建不出来就返回 null，调用方降级回用户窗口。
 *
 * **为什么要有锚点页**：Chrome 在最后一张标签页关掉时会连窗口一起回收。agent 的页
 * 是来去的，窗口于是活不过一个会话，每开一次新会话就要重建一次窗口——而「建窗」
 * 是这个功能里唯一有打扰风险的动作。钉一张锚点页在最左边，窗口就只建一次，此后往里
 * 加页（`tabs.create({windowId})`）既不 order 任何窗口也不 activate 任何东西，用户屏幕上
 * 什么都不会发生。
 *
 * **用户正待在 macOS 全屏空间里也照建，建完立刻收进 Dock。** 前提是这条铁律：
 *
 *   ┌─ 自动路径上只允许 `windows.update({state:"minimized"})`，
 *   └─ **绝不允许 restore / activate / focused:true。**
 *
 * 2026-08-06 把用户从全屏拽走的就是一次自动 restore：当时「离开全屏就自动展开」用
 * `getLastFocused()` 判断用户还在不在全屏，而 **Chromium 的 BrowserList 会把新建的
 * browser 直接置为 last-active，哪怕 `focused:false`**——它返回的正是那个刚出生、从没被
 * 聚焦过的 agent 窗口，当然不是全屏，于是当场判定「用户已离开全屏」，对它做了
 * `state:"normal"`（mac 上 = `deminiaturize:`），窗口提到前面、空间跟着切过去。
 *
 * 所以窗口进了 Dock 就**待在 Dock 里**，什么时候出来完全由用户决定（Dock 图标、
 * Mission Control、或者弹窗里那个「打开 agent 窗口」按钮）。用户全屏工作期间 agent
 * 在里面照常干活，他想看进度或者接管，自己切过去。
 *
 * 最小化必须是 create 完再 update，**不能**用 `create({state:"minimized"})`：后者在
 * Chromium 里走 `SetVisibilityState(kMiniaturizeWindow)`，那个分支 `[window miniaturize:]`
 * 之后直接 return，整段 show 路径没跑——窗口没拿到过合成帧（新版还有
 * kAlphaInsteadOfCATransaction 把 alpha 摁在 0），从 Dock 恢复出来是「不渲染、看着像
 * 桌面、不响应点击」的僵尸窗。这两句之间也不许插任何别的 await，那段是窗口可见的窗口期。
 */
let agentWindowInFlight = null;
function ensureAgentWindow() {
  // 串行化。两个并行会话同时开第一张页时，「查窗口」和「建窗口」之间有好几个 await，
  // 各自都会看到 agentWindowId == null，于是**建出两个专属窗口**——第二个还会把
  // agentWindowId 顶掉，第一个从此没人管。并行是这个产品的常态（一个 MCP 进程下多个
  // agent），所以这里必须去重，同 attach 的 inFlight。
  if (agentWindowInFlight) return agentWindowInFlight;
  agentWindowInFlight = ensureAgentWindowOnce().finally(() => {
    agentWindowInFlight = null;
  });
  return agentWindowInFlight;
}

/** 窗口 id 落在 storage.local（不是 session）：扩展重载、SW 回收都还在 */
const AGENT_WIN_KEY = "aic-agent-window";
/**
 * 锚点页**那一张标签页的 id**。窗口 id 之外单记一笔，为的是扩展重载之后还认得回来。
 *
 * 真机取证（2026-09-06，用户自己的 Chrome）：`chrome.runtime.reload()` 销毁扩展自己的
 * 页面之后，那张锚点页**没有被关掉，而是被 Chrome 换成了 `chrome://newtab/`——tabId 原样保留**。
 * 证据是那个窗口留下的新标签页 id 是 782326357，正好是窗口 id 782326356 的下一个：
 * 这一对是 `windows.create` 当时一起分配的，重载后新建的页拿不到这么小的号。
 *
 * 这一位为什么必须有：重载后专属窗口里只剩这张 `chrome://newtab/` 时，
 * `windowLooksOurs` 的两条老判据全部落空——锚点没了（①），而这张 newtab 不在页账本上，
 * 于是 `tabs.some(ours)` 就是 false（②）。窗口证不出是我们的 → 认不回来 → 下次开页
 * 另建一个，旧的那个空窗永远留在用户屏幕上（真机上就留着一个）。
 * 记下 tabId 之后，那张 newtab 就是**我们那张锚点页的尸体**，身份是记账记出来的，
 * 不靠猜 URL、不靠猜时间。
 */
const AGENT_ANCHOR_KEY = "aic-agent-anchor";

/**
 * 认回那个 agent 窗口。两条路，缺一不可——2026-08-06 实测踩出来的：
 *
 *   ① **storage.local 里的窗口 id**。`agentWindowId` 原来只存 `storage.session`，扩展一
 *      重载就没了。放 local 就能扛住扩展重载和 SW 回收。
 *   ② **锚点页的 URL**。浏览器重启后窗口 id 全变，local 里那个 id 认不到任何窗口；但
 *      Chrome 的会话恢复会把窗口连同锚点页一起恢复出来，这时只能靠 URL 认。
 *
 * 为什么不能只靠锚点：**`chrome.runtime.reload()` 会把扩展自己的页面全部销毁**，锚点页
 * 当场没了（实测：重载后认不回来，于是另建了一个窗口，旧的成了孤儿）。当时我把「锚点
 * 扛得住扩展重载」当成了事实，没验过。
 *
 * 为什么不能只靠 id：浏览器一重启 id 就全变了。
 *
 * 认回来 = 「建窗」这件唯一有打扰风险的动作尽量只发生一次。
 */
async function adoptAgentWindow() {
  // ① 先认 id
  try {
    const got = await chrome.storage.local.get(AGENT_WIN_KEY);
    const id = got && got[AGENT_WIN_KEY];
    if (typeof id === "number" && (await windowLooksOurs(id))) return id;
  } catch {}
  // ② id 认不到、或那个窗口已经不是我们的了（浏览器重启过），退回锚点 URL
  return adoptAgentWindowByAnchor();
}

/**
 * 存在性不等于身份：这个 id 的窗口还在，不代表它还是**我们那个**窗口。
 *
 * 窗口 id 是浏览器会话级的，重启后重新分配，storage.local 里那个旧 id 完全可能落在
 * 用户自己的窗口上。②那条路特意写了「自己核对 URL，认错了后果很重」，①这条原来
 * 只验存在性，等于给同一个后果留了一扇没锁的门：agent 的页会全开进用户正用的窗口。
 *
 * 两个证据，有一个就算数——**不能只认锚点**：`chrome.runtime.reload()` 会把扩展自己的
 * 页面全部销毁，锚点当场没了，只认锚点就把①存在的理由（扛住扩展重载）废了。
 *   · 窗口里有锚点页 —— 扩展页，用户造不出来
 *   · 窗口里有一张页在页账本上 —— 账本在 storage.local，扛得住扩展重载；而浏览器
 *     重启后 tabId 全变，用户窗口里的页绝不可能命中，正好把「id 撞上」挡在外面
 */
async function windowLooksOurs(windowId) {
  const tabs = await chrome.tabs.query({ windowId }).catch(() => null);
  if (!tabs || !tabs.length) return false; // 窗口都不在了
  const url = anchorUrl();
  const origin = url ? url.slice(0, url.lastIndexOf("/") + 1) : null;
  // ① 锚点页在里面 —— 那是扩展自己的页，用户造不出来，一条就够
  if (origin && tabs.some((t) => String(t.url || "").startsWith(origin))) return true;
  // ② 没有锚点（`chrome.runtime.reload()` 会把扩展自己的页全销毁）就退回页账本。
  //    但账本这条是**弱证据，必须配上「这个窗口里没有别人的页」**：
  //
  //    2026-09-06 真机取证：`aic-agent-window` 存着的是**用户自己那个主窗口**的 id
  //    （782325284，里面十几张用户的页），于是 sepWin 开着却一张页都没进独立窗口——
  //    agent 的页全开在用户眼前那个窗口里，页面自开的新页抢的正是用户的前台。
  //    根子在这条判据的方向：agent 的页本来就开在那个窗口里（降级路径的产物），
  //    账本当然命中，于是这个 id 一旦写进去就自己给自己作证，永远出不来。
  //    要证的是「这个窗口归我们独占」，不是「这个窗口里有我们的东西」。
  //
  //    浏览器重启后 Chrome 把 agent 窗口里的页恢复出来、tabId 全变，那些页在账本上
  //    认不出来——那种窗口靠①的锚点认（锚点也是被恢复出来的），走不到这儿。
  const ledger = await ledgerRead();
  // ③ 记在案的**锚点页那一张 tabId**。重载把锚点页换成了 chrome://newtab（tabId 原样，
  //    取证见 AGENT_ANCHOR_KEY），它既不在页账本上、也不是锚点 URL，两条老判据都认不出它。
  //    没有这一位，「窗口里只剩这张 newtab」= 证不出独占 = 那个空窗永远回不来。
  const anchorTab = await readAnchorTab();
  const ours = (t) => ledger.has(t.id) || tabOwner.has(t.id) || (anchorTab != null && t.id === anchorTab);
  return tabs.some(ours) && tabs.every(ours);
}

async function adoptAgentWindowByAnchor() {
  const url = anchorUrl();
  if (!url) return null;
  // **自己核对 URL，不信过滤器**。认错了后果很重：把用户自己的窗口当成 agent 窗口
  // 认领，agent 的页就全开进他正用的那个窗口了。query({url}) 对扩展页在部分版本上还会
  // 空手而归，所以兜一层全量扫描——两条路的结果都要过同一道核对。
  const byQuery = await chrome.tabs.query({ url }).catch(() => null);
  const hit =
    (byQuery || []).find((t) => t.url === url) ||
    (await chrome.tabs.query({}).catch(() => [])).find((t) => t.url === url);
  return hit && typeof hit.windowId === "number" ? hit.windowId : null;
}

/**
 * 保证这个窗口里有一张钉住的锚点页。
 *
 * 认回来的窗口不一定还有锚点：**`chrome.runtime.reload()` 会把扩展自己的页面全部销毁**，
 * 扩展一重载锚点页就没了（实测）。没有锚点，agent 的页一关光 Chrome 就会连窗口一起回收，
 * 下次又得重建——而建窗是唯一有打扰风险的动作。所以认回来之后要补上。
 */
async function ensureAnchorIn(windowId) {
  const url = anchorUrl();
  if (!url) return;
  // 按**锚点页自己的路径**认，query/hash 忽略掉。
  //
  // 不能按整条 URL 精确匹配：扩展重载时自己的页面会被拆掉又恢复，那个过渡窗口里
  // 锚点页的 URL 一时对不上，精确匹配就会以为「没有锚点」而再补一张——实测反复
  // 重载攒出过 3 张。多了就清到只剩一张，让这个函数自愈。
  //
  // **更不能按扩展源前缀认**：`chrome-extension://<id>/` 底下还有 popup.html、
  // welcome.html、about.html。按前缀认的话，这些页只要出现在 agent 窗口里就会被
  // 当成「重复的锚点」当场关掉——实测：popup 在这个窗口里打开就活不过下一次开页。
  const anchorPath = url.split(/[?#]/)[0];
  try {
    const tabs = await chrome.tabs.query({ windowId });
    const anchors = tabs.filter((t) => String(t.url || "").split(/[?#]/)[0] === anchorPath);
    if (anchors.length === 1) {
      await rememberAnchorTab(anchors[0].id);
      return;
    }
    if (anchors.length > 1) {
      await rememberAnchorTab(anchors[0].id); // 留下的是第一张，记的就得是它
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

/** 记下锚点页那一张标签页的 id（理由见 AGENT_ANCHOR_KEY） */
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

/**
 * 空白新标签页——Chrome 在锚点页被销毁之后顶上来的就是它。
 *
 * 只认这几个地址，**不认 `about:blank`**：createAgentTab 开的每一张页都先是 about:blank
 * 再导航过去，把它算进来就会在开页的窗口期里把 agent 自己刚开的页关掉。
 */
const BLANK_NEWTAB = /^chrome:\/\/(newtab|new-tab-page|new-tab-page-third-party)\/?$/;

/**
 * 扩展重载之后，把专属窗口修回原样。
 *
 * 病灶（2026-09-06 真机）：`chrome.runtime.reload()` 会销毁扩展自己的页面，钉在专属窗口
 * 最左边的锚点页当场没了，Chrome 把那张页换成 `chrome://newtab/`（tabId 原样，取证见
 * AGENT_ANCHOR_KEY）。于是窗口里既没有锚点（保活失效，页一关光窗口就被回收），又多了
 * 一张不属于任何人的空白页。老代码要等**下一次 new_tab** 才走到 ensureAgentWindowOnce
 * 去补锚点——在那之前那个窗口一直是坏的，而用户屏幕上就摆着它。
 *
 * 所以补锚点这件事要提到 SW 一起来就做（跟着家务走）。三条硬约束：
 *   · 只在 sepWin 开着时动手。关着的话专属窗口这个概念根本不存在，一个 chrome API 都不该调。
 *   · 认不回窗口就什么都不做。adoptAgentWindow 里的 windowLooksOurs 是唯一的身份判据，
 *     证不出独占就当不是我们的（失败方向：宁可留一个空窗，不能去动用户的窗口）。
 *   · **一次 `windows.update` 都没有，一个 `active:true` 都没有**（见 docs/ARCHITECTURE.md）。
 *     tabs.create({active:false}) / tabs.remove 都不动 z 序，也不动任何窗口的焦点。
 */
async function healAgentWindow() {
  let sepWin = false;
  try {
    sepWin = !!(await prefGet("sepWin"));
  } catch {}
  if (!sepWin) return null;
  const win = await adoptAgentWindow().catch(() => null);
  if (win == null) return null;
  // **先把尸体的 id 取出来**：ensureAnchorIn 补上新锚点之后会把这个键改写成新锚点的 id，
  // 那时候再读就认不出那张 newtab 了（第一版就是这么漏的）
  const corpse = await readAnchorTab();
  await ensureAnchorIn(win);
  const anchorPath = (anchorUrl() || "").split(/[?#]/)[0];
  if (!anchorPath) return win;
  const tabs = await chrome.tabs.query({ windowId: win }).catch(() => []);
  // 锚点真的在了才收那张空白页。顺序反过来就可能把窗口的最后一张页关掉，窗口跟着一起没
  // ——正好是锚点存在的理由的反面
  const anchorNow = tabs.find((t) => String(t.url || "").split(/[?#]/)[0] === anchorPath);
  if (!anchorNow) return win;
  // 该收的是**证得出是我们的**那张空白页，判据和 windowLooksOurs 里的 `ours` 一字不差：
  // 页账本 / 会话归属 / 记在案的锚点 tabId。用户自己拖进来的新标签页三条都不沾，碰不到它。
  const ledger = await ledgerRead();
  const ours = (t) => ledger.has(t.id) || tabOwner.has(t.id) || (corpse != null && t.id === corpse);
  const doomed = tabs.filter((t) => t.id !== anchorNow.id && BLANK_NEWTAB.test(String(t.url || "")) && ours(t));
  if (doomed.length) await chrome.tabs.remove(doomed.map((t) => t.id)).catch(() => {});
  return win;
}


/**
 * **锚点页被换掉的那一刻，就是该修的那一刻。**
 *
 * 冷启动那一趟（家务里的 healAgentWindow）赶不上：SW 刚起来时 Chrome 对扩展页面的
 * 拆除还在进行中，那一瞬间锚点页往往还在，`windowLooksOurs` 于是走「有锚点」那条、
 * `ensureAnchorIn` 看见一张锚点就返回——修完了，而几百毫秒后 Chrome 才把那张页换成
 * `chrome://newtab/`。2026-09-06 真机上就是这样：重载后立刻查，专属窗口里仍旧摆着
 * 一张多出来的新标签页。
 *
 * 所以不靠时机，靠因果：**那张页从锚点变成别的地址**这件事本身，就是浏览器发给我们的
 * 「锚点没了」通知。判据是「它的 tabId 正是我们记在案的那张锚点页」——记账记出来的身份，
 * 不是猜 URL、不是等一个拍脑袋的毫秒数。
 */
const handleTabUpdated = async (tabId, info) => {
  try {
    if (!info || typeof info.url !== "string") return;
    const url = anchorUrl();
    if (!url) return;
    // 还是锚点页（query/hash 变了而已）就没事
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
      // 锚点也要在这条快路上补。`chrome.runtime.reload()` 会销毁扩展自己的页面，
      // 而 agentWindowId 是从 storage.session 恢复的——「id 还在、锚点没了」是真实状态，
      // 只在「认回来」那条路补锚点会漏掉它：窗口活着但没有保活页，agent 的页一关光
      // 窗口就被回收，下次又得建窗（唯一有打扰风险的动作）。
      await ensureAnchorIn(S.agentWindowId);
      return S.agentWindowId;
    }
    S.agentWindowId = null; // 窗口没了（用户关了），下面看看是不是还认得回来
  }
  const adopted = await adoptAgentWindow();
  if (adopted != null) {
    S.agentWindowId = adopted;
    await rememberAgentWindow(adopted);
    await ensureAnchorIn(adopted);
    await persist();
    return S.agentWindowId;
  }
  // 出生位置的参照窗口：**不能问 getLastFocused()**。Chromium 的 BrowserList 会把新建的
  // browser 直接置为 last-active，哪怕 `focused:false`——它会被任何刚出生的窗口顶掉，
  // 2026-08-06 实测有一整轮因此拿错了参照。从 getAll 里挑一个真正代表「用户在用哪块屏」
  // 的：他正聚焦的那个 > 全屏的那个 > 任何一个普通窗口。
  // 这些 chrome.windows.* 在 CLI/CDP 模式下由 shim 顶（见 lastFocusedWindow 上面那段）：
  // 成员缺了取属性是 undefined、调用是**同步** TypeError，`.catch()` 接不住——
  // 整条 createAgentTab（sepWin 开着时）会当场失败，new_tab 一张页都开不出来。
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
  // 最大化：铺满屏幕，但**留在当前 Space 里**——这跟「原生全屏」是两条完全不同的路。
  // `state:"maximized"` → Chromium 的 `SetZoomed(true)` → `[window performZoom:]`，不产生
  // 新 Space；而 `state:"fullscreen"` → `toggleFullScreen:` → 新建一个 Space，系统必然动画
  // 进去（实测：用户人在别的 app 的全屏空间里也照样被拽走）。
  try {
    await chrome.windows.update(w.id, { state: "maximized" });
  } catch (e) {
    console.warn("agent 窗口最大化失败，按默认大小用:", e);
  }
  // **不要在这儿把它变成原生全屏。**
  //
  // 2026-08-06 实测：`windows.update({state:"fullscreen"})` = 新建一个 macOS Space，
  // 系统必然动画进去——**跟用户此刻在哪个 app 无关**。用户人在 Claude 的全屏空间里，
  // 照样被拽到新建的 agent 空间去。而同一天另一轮实测过：只 create、不全屏化，用户在别的
  // app 里时整条流程完全静默。所以「独占一个全屏空间」这个形态不能在建窗时兑现。
  //
  // 兑现的时机见 openAgentWindow：用户自己要去看它的时候再全屏化——那一下他本来就要
  // 过去，切屏正是他要的结果。
  // 锚点页钉住。钉不上不该让建窗失败——那样只是回到「窗口会被回收」的旧状态，
  // 不是功能坏了。w.tabs 不可靠（focused:false 建窗时回调里偶发为空，实测踩过），以 query 为准。
  try {
    const first = (await chrome.tabs.query({ windowId: w.id }))[0];
    if (first) {
      await chrome.tabs.update(first.id, { pinned: true });
      // 建窗时这一张就是锚点页，它的 id 要立刻记下来——扩展重载之后全靠它认回这个窗口
      await rememberAnchorTab(first.id);
    }
  } catch (e) {
    console.warn("锚点页钉住失败:", e);
  }
  await persist();
  return S.agentWindowId;
}

/**
 * 用户要去看 agent 窗口了：给它焦点，仅此而已。
 *
 * **不要在这里（或任何地方）做 `state:"fullscreen"`。** 那是 macOS 原生全屏 =
 * `toggleFullScreen:` = 新建一个 Space，系统必然动画进去，跟用户此刻在哪个 app 无关。
 * agent 窗口要的是「铺满屏幕」，那是**最大化**（`state:"maximized"` → `SetZoomed(true)` →
 * `[window performZoom:]`），它留在当前 Space 里，实测完全静默——建窗时就做掉了。
 *
 * 除了这里的 focus，**自动路径上不许有任何 windows.update**。
 */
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

/**
 * 按「独立窗口」偏好决定新页开在哪：
 *   · sepWin 关（默认）：当前窗口，行为与从前一字不差
 *   · sepWin 开：专属 agent 窗口（见 ensureAgentWindow）；建不出来就降级回当前窗口
 *     ——折叠胶囊的保护还在，那是零打扰的。
 */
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

/**
 * 把标签页收进「本会话专属」的标签组；组被用户关掉了就重建。
 *
 * 建组时**折叠**并**钉到标签条最右**：agent 开多少张页，用户那边都只是最右边
 * 多一个胶囊——数量对用户的成本是恒定的，而且他自己标签页的位置和 Cmd+1..8
 * 的肌肉记忆完全不动。展开与否此后归用户，我们不再碰 collapsed（他点开了要
 * 看，我们又给折回去，那是跟人抢鼠标）。
 *
 * 代价是折叠状态下**激活组里任何一张页，Chrome 会把整个组展开**（实测），
 * 所以 agent 不许激活自己的标签页——见 ensureInteractive。
 */
async function groupInto(sid, tabId, label) {
  const s = sess(sid);
  if (label) s.label = String(label).slice(0, 40);
  // 这张页在哪个窗口，整段只问一次。原来问了三次，而这段里没有任何一步会把它挪到
  // 别的窗口去（tabs.group 是把页拽进**组所在的**窗口，那正是下面要判的东西）（2026-09-02）
  const tabWindowId = (await chrome.tabs.get(tabId)).windowId;

  if (s.groupId != null) {
    try {
      const g = await chrome.tabGroups.get(s.groupId);
      // 加入一个组 = 加入那个组**所在的窗口**：组在别的窗口时，tabs.group 会把
      // 标签页跨窗口拽过去（实测踩过：独立窗口模式下新页刚从 agent 窗口建出来，
      // 这一步就把它拽进用户窗口，被抽空的 agent 窗口随即自动关闭，独立窗口
      // 形同虚设）。组与标签页不同窗时绝不复用，改在标签页所在窗口新建组。
      if (g.windowId === tabWindowId) {
        // 账本条目重写一次：这一轮可能改了任务名，也可能是刚认回来的组（当时的
        // sid 是上一轮的自己，重写等于把「这组现在归谁」续上）
        groupLedgerWrite(s.groupId, s.agent, sid, s.label);
        return await chrome.tabs.group({ tabIds: tabId, groupId: s.groupId });
      }
      s.groupId = null;
    } catch {
      s.groupId = null; // 组没了（用户关了），下面重建
    }
  }
  // createProperties.windowId 必须显式给：缺省时 Chrome 把新组解析到「最后聚焦的
  // 窗口」——后台/最小化的 agent 窗口里建组，标签页会被拽进用户正用的窗口（实测，
  // macOS 全屏场景必现）。显式指定后组就落在标签页所在窗口。
  const gid = await chrome.tabs.group({ tabIds: tabId, createProperties: { windowId: tabWindowId } });
  await chrome.tabGroups.update(gid, {
    title: groupTitle(s, await agentGroupCount(gid)),
    color: groupColor(s),
    collapsed: true,
  });
  // 钉最右。失败不该让开页失败——位置是体验，不是功能。
  // 只在组位于用户窗口时钉：钉的目的是保护用户正看着的标签条；组在专属 agent
  // 窗口里时那个标签条没人看，钉了纯属多余——而且实测 macOS 下对非前台窗口里
  // 的组执行 tabGroups.move({index:-1})，会把整组（连同标签页）跨窗拽进用户正
  // 用的窗口，agent 窗口被抽空后自动关闭（独立窗口失效的最后一环）。
  if (S.agentWindowId == null || tabWindowId !== S.agentWindowId) {
    try {
      await chrome.tabGroups.move(gid, { index: -1 });
    } catch (e) {
      console.warn("标签组挪到最右失败:", e);
    }
  }
  s.groupId = gid;
  groupLedgerWrite(gid, s.agent, sid, s.label); // 组的身份记在账上，别等以后靠 url 去猜
  // 组多了一个，别的组的胶囊可能要降档缩短
  await queueTitleSync();
  return gid;
}

/** 改会话状态并落到组上（状态→颜色）。state 非法时按默认值处理，不抛——状态是通知，不该成为失败源 */
async function setState(sid, state) {
  const s = sess(sid);
  s.state = STATES.includes(state) ? state : DEFAULT_STATE;
  await syncGroupTitle(s);
  await syncActionIcon();
  return s.state;
}

/**
 * 工具栏图标 = 第二块不打扰的显示屏。
 *
 * 角标数字是「agent 现在托管着几个标签页」，图标颜色是所有会话里**最需要你注意的
 * 那个状态**（失败 > 需要你介入 > 干活中 > 闲置）。它和折叠标签组上那个胶囊是同一件事
 * 的两处显示：胶囊在标签条上，图标在工具栏上，用户看哪边都行。
 *
 * 这是 agent 唯一被允许的「主动表达」——它不弹窗、不切前台、不抢焦点。
 * 想让用户过来，只能改这里，然后在对话里说清楚。
 */
const STATE_RANK = { failed: 3, attention: 2, running: 1 };
const BADGE_COLOR = { failed: "#DC2626", attention: "#D97706", running: "#2563EB" };
/**
 * 上一次真的写下去的那副样子（`档位:标签页数`）。
 *
 * 图标挂在 persist 上（那是「状态一变」的唯一收口），代价是**每次工具调用都要重刷
 * 一遍完全一样的图标**：4 个 chrome.action.* 调用，其中 setIcon({path}) 还要让 Chrome
 * 去重读 6 张 PNG。一次普通 click 走两遍（withTarget→holdTab、onHostMessage→persist）。
 * 一样就不写（2026-09-02）。失败时清掉，下一次照常重试。
 */
let actionIconSig = null;
async function syncActionIcon() {
  try {
    let tabs = 0;
    let worst = null;
    for (const [k, s] of sessions) {
      // 数的口径必须和 heldTabs 一样以 tabOwner 为准：会话的持有列表里可能还留着
      // 已经归了别人（或已被放开）的条目，拿它数出来的角标会比真正托管的多
      const n = heldTabs(k).length;
      if (!n) continue; // 没占着标签页的会话不算数，否则一堆 subagent 会把角标顶起来
      tabs += n;
      const st = STATES.includes(s.state) ? s.state : DEFAULT_STATE;
      if (!worst || (STATE_RANK[st] || 0) > (STATE_RANK[worst] || 0)) worst = st;
    }
    const key = tabs ? worst || DEFAULT_STATE : "idle";
    const sig = `${key}:${tabs}`;
    if (sig === actionIconSig) return;
    actionIconSig = sig;
    // 尺寸给全：Retina（2×）下 Chrome 给 16px 槽位取的是 32px 位图、给 24px 槽位取 48px。
    // 字典里缺整倍数尺寸，它就拿别的尺寸拉伸——那是图标看着糊的头号原因。
    // 这份字典要和 manifest.json 里的 action.default_icon 保持一致（见 assets/icons/README-icons.md）。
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
    actionIconSig = null; // 没写成就别记着，下一次要重试
    // 图标是锦上添花，任何失败都不该影响正在跑的任务
    console.warn("同步工具栏图标失败:", e);
  }
}

/** 把当前状态写到标签组名上；组还没建就等下次建组时带上 */
async function syncGroupTitle(s) {
  if (s.groupId == null) return;
  try {
    await chrome.tabGroups.update(s.groupId, {
      title: groupTitle(s, await agentGroupCount()),
      color: groupColor(s),
    });
  } catch {
    // 写失败不等于组没了：组正在跨窗迁移、用户正拖着标签页时 tabGroups.update 照样抛。
    // 一抛就把 groupId 置空的话，会话从此永久失组，原来那个组变成孤儿（10 分钟后
    // 被 orphanGroups 解散）。先问一句组还在不在，真不在了才放手——和
    // syncAllGroupTitles 对齐（它对同一件事只吞错，从不置空）。2026-09-02
    let gone = false;
    try {
      await chrome.tabGroups.get(s.groupId);
    } catch {
      gone = true;
    }
    if (gone) s.groupId = null;
  }
}

/** 这个标签页是不是用户自己拖进本会话标签组的（= 明确授权） */
async function inMyGroup(sid, tabId) {
  const s = sessions.get(sid);
  if (!s || s.groupId == null) return false;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  return !!tab && tab.groupId === s.groupId;
}

/**
 * 用 Page.navigate 导航并甄别失败。
 *
 * chrome.tabs.update 分不清成功与失败：DNS 解析失败、连接被拒、证书错误时 Chrome
 * 提交一个**错误页**，tabs.onUpdated 的 status 照样变 "complete"，返回值和成功一模一样
 * ——模型拿着 load:"complete" 往下走，在错误页上 read_page，得到一堆读不懂的东西。
 * Page.navigate（1.3 stable）的返回体带 errorText，协议原文：present **if and only if**
 * navigation has failed。注意它在 commit 时就 resolve、不等 load，所以 waitForLoad
 * 仍要跟在后面。back/forward/reload 继续走 chrome.tabs.*（扩展 API 更省事，不动）。
 */
async function cdpNavigate(tabId, url) {
  const r = await cdp(tabId, "Page.navigate", { url });
  if (r && r.errorText) {
    // ERR_ABORTED 最常见的来源不是网络故障：这个地址触发了下载、或导航被页面取消
    const hint = /ERR_ABORTED/i.test(r.errorText)
      ? "（ERR_ABORTED 常见于：这个地址触发了下载而不是页面导航，或导航被页面自己取消）"
      : "";
    throw new Error(`导航失败：${r.errorText}${hint}。地址：${url}`);
  }
  return r;
}

/**
 * 导航完成后，主文档的 HTTP 状态码从 networkRing 里捞——那条 Document 请求
 * 本来就被 Network.responseReceived 记下了，一次往返都不用加。404/500 的页面
 * tabs 层面看也是「加载完成」，状态码是把这类失败分出来的唯一便宜手段。
 */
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
