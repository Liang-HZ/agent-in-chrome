<div align="center">

# Stagefinch

**Let your AI agent drive the Chrome you're already using — not a blank browser it spawns for itself.**

by Liang · [liangai.org](https://liangai.org) · *(formerly Agent in Chrome)*

It inherits the sessions you're already logged into: intranet tools, Gmail, admin dashboards, staging environments. No re-authentication, no profile migration.

[中文](./README.md) · [Website](https://stagefinch.dev/en/) · [Chrome Web Store](https://chromewebstore.google.com/detail/stagefinch/menddiogpdbejmgoeikokenecambioml) · [Let your agent install it](./AGENT_INSTALL.md) · [Quick start](#quick-start) · [Comparison](#how-it-compares) · [Architecture Comparison](./docs/COMPARISON.md) · [Two modes](#two-modes) · [Tools](#tool-reference) · [Security](#security-and-transparency)

[![Chrome Web Store](https://img.shields.io/badge/Chrome%20Web%20Store-Install-4285F4?logo=googlechrome&logoColor=white)](https://chromewebstore.google.com/detail/stagefinch/menddiogpdbejmgoeikokenecambioml)
[![npm](https://img.shields.io/npm/v/stagefinch?color=cb3837&label=npm)](https://www.npmjs.com/package/stagefinch)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](./LICENSE)
[![tests](https://img.shields.io/github/actions/workflow/status/Liang-HZ/stagefinch/test.yml?branch=main&label=tests)](https://github.com/Liang-HZ/stagefinch/actions/workflows/test.yml)

</div>

---

## What this is

Stagefinch (formerly Agent in Chrome) connects your local AI coding agents (Claude Code, Cursor, Windsurf, OpenAI Codex CLI, Antigravity, Gemini CLI, Claude Desktop, Trae, opencode, and more — 19 clients auto-configured) directly to **the real, signed-in Chrome sitting in front of you**. It exposes 38 browser tools over [MCP](https://modelcontextprotocol.io) so your agent can read pages, click, fill forms, inspect console logs, and capture network requests as runnable `curl` commands — all with your existing login sessions, in background tabs, 100% locally with zero cloud relay and zero telemetry.

---

## Quick start

> Requires Node.js 18+ and Chrome 125+ (or Edge / Brave / Vivaldi / Opera / Arc). macOS is fully tested; Windows extension mode and CLI/headless mode are both supported (named pipes + registry + `.bat` launcher); Linux is written but unverified — see [Known limitations](#known-limitations).
>
> Node 18 really is enough (measured on Node 18.20.8: `check` passes end to end, MCP server boots with all 38 tools; only CLI mode's optional `STAGEFINCH_KEEP=1` needs Node 22's global `WebSocket` — see [docs/CLI.md](docs/CLI.md)).

### Option A (fastest): let any AI agent install it for you

**No pre-installed skill required.** Paste this single line into Claude Code, Cursor, Windsurf, Codex, Antigravity, Gemini CLI, Trae, WorkBuddy, or **any** MCP-compatible client:

```text
Install Stagefinch for me: run `npx -y stagefinch@latest guide` (or if you have no terminal, read https://stagefinch.dev/agent-install.md or https://raw.githubusercontent.com/Liang-HZ/stagefinch/main/AGENT_INSTALL.md) and follow it.
```

Your agent checks Node.js, installs the local bridge from npm (zero GitHub dependency), registers MCP across 19 built-in clients or autonomously configures any unlisted client, links the `stagefinch` skill, and hands you the single Chrome Web Store link (or offline unpacked fallback) to click.

### Option B: 30-second manual setup (in either order, no Chrome restart)

1. **Install the extension from Chrome Web Store**: open **[Stagefinch on the Chrome Web Store](https://chromewebstore.google.com/detail/stagefinch/menddiogpdbejmgoeikokenecambioml)** → click **Add to Chrome** → pin it from the puzzle icon 🧩 (auto-updates, no Developer Mode; opens a bilingual setup page with a live connection indicator).
2. **Install the local MCP bridge**:

```bash
npx -y stagefinch@latest install     # install (reversible, backs up configs; --lang=en|zh)
npx -y stagefinch@latest check       # self-check, changes nothing (--json / --offline)
npx -y stagefinch@latest uninstall   # uninstall, fully reversible
```

> Restricted network / Mainland China mirror: `npx -y --registry=https://registry.npmmirror.com stagefinch@latest install`; if you cannot reach Chrome Web Store, use the offline unpacked extension bundled in `~/.stagefinch/extension` (ID `eknmigackgheebnojadpjepdoebpfnil`).

The installer will (all reversible, every touched file backed up automatically):
1. Sync the runtime into `~/.stagefinch/runtime/` and write the Native Messaging manifest (`dev.stagefinch.host`) for all detected Chromium browsers (whitelisting both Chrome Web Store ID `menddiogpdbejmgoeikokenecambioml` and unpacked ID `eknmigackgheebnojadpjepdoebpfnil`);
2. Detect up to **19 AI clients** (Claude Code, Claude Desktop, Cursor, Windsurf, Codex CLI, Antigravity, Gemini CLI, opencode, Kimi CLI, WorkBuddy, WorkBuddy AI, ZCode, Qoder CLI/IDE, Trae, DeepSeek Harness, plus China builds Qoder CN / Trae CN) and register MCP (`--yes` skips prompts, `--agents=claude-code,cursor,codex` narrows the set, `--no-agents` skips registration);
3. Generate a per-machine connection token (`~/.stagefinch/token`, mode `0600`);
4. Install the `stagefinch` skill into `~/.stagefinch/skills/` and symlink it into detected clients' global skill directories (never overwriting user-managed directories).

> Installing into a client outside the 19 auto-detected list? Run `npx -y stagefinch@latest guide` (or point your agent at [AGENT_INSTALL.md](./AGENT_INSTALL.md)) — it uses `npx -y stagefinch@latest check --json --offline` for exact machine paths and skill locations.

<details>
<summary>Can't reach the Chrome Web Store? Offline / developer "Load unpacked" fallback</summary>

1. Run `npx -y stagefinch@latest install` first (copies the full extension to `~/.stagefinch/extension`; git clones use `extension/`).
2. Open `chrome://extensions`, turn on **Developer mode** (top right), and click **Load unpacked** → choose `~/.stagefinch/extension` (on macOS press `⇧⌘G` to paste hidden paths).
3. Confirm the card ID is `eknmigackgheebnojadpjepdoebpfnil` and pin it to the toolbar.
4. Unpacked builds do not auto-update — hit the reload button on the card after upgrading the local package.

</details>

### Try asking your agent right away

Reconnect MCP in your client (e.g. `/mcp` in Claude Code, or refresh MCP in Cursor / Windsurf / Antigravity), then paste any of these:

```text
List all my open Chrome tabs and summarize them by topic
```
```text
Check the console errors and failed network requests on my current page and explain why
```
```text
Capture the next API request on this page and export it as a runnable cURL command
```
```text
Open my signed-in admin dashboard and summarize today's alerts in a table
```

Click the toolbar icon to confirm the top status reads **Connected**. Still stuck? Run `npx -y stagefinch@latest check` anytime (even while an AI agent is running — it inspects the live bridge and online Chrome profiles via read-only `role: "diag"`); every ✗ line gives the exact next step.

<details>
<summary>Per-agent MCP configuration details live in <a href="docs/AGENTS.md">docs/AGENTS.md</a> (the installer writes these for you; you rarely need them)</summary>
</details>

---

## Core features

- **Attaches to the Chrome you already use — including multiple Chrome profiles concurrently.** No new browser, no data migration. Work and personal Chrome profiles can connect simultaneously without kicking each other off; tab ownership and credential loan grants are strictly isolated per profile, and an offline target profile fails closed rather than silently switching accounts. Single-profile setups keep the popup minimal; 2+ online profiles automatically show a compact profile bar to name/annotate profiles, view active tasks across profiles, and switch the global default. Pin a specific client workspace to a desktop profile with `STAGEFINCH_CHROME_PROFILE=<profileId or unique label>` (independent of CLI mode's `STAGEFINCH_PROFILE`).
- **Runs in the background.** Page reads and input happen in background tabs; you keep using the foreground for something else. Pages that pop their own new tab (`target=_blank`, `window.open`, middle-click) get raised by Chrome itself — that line is hard-coded in the browser process and nothing can intercept it — so on macOS a local causal guard hands the foreground back to the app you were in, within tens of milliseconds (measured: 11–100ms).
- **Visible, and revocable.** Tabs the agent opens land in a per-session colored, named tab group; the extension popup lists in real time which tabs each session holds, with one click to release every session's hold or close everything the agent opened. To step in on a single page, click **Take over manually** on its card: the debug banner disappears and the agent is told you have it; click **Hand back to AI** to return it. Tabs *you* dragged into the group are **handed back** at the end, never closed.
- **Page understanding that pierces Shadow DOM and cross-origin iframes.** Interactive elements carry stable `ref`s, and modal overlays inside out-of-process iframes are still detected.
- **A genuinely complete network layer**: request lists, raw headers (including `Set-Cookie` and rejection reasons), request/response bodies, initiator stacks, WebSocket messages sent and received, and export-as-curl for replay. **Captured credentials are redacted by default** — you get "Cookie, 1258 chars, starts with `_octo=…`", and the plaintext only if you ask for it explicitly. For a tool whose output flows straight into a model's context, this is a requirement, not fastidiousness. Comparable tools either can't see raw headers at all, or hand the model plaintext cookies.
- **Two modes, one toolset.** If there's a Chrome on your desktop, use extension mode. For terminal agents, cron, CI, and remote machines with no desktop Chrome, CLI mode launches a real Chrome and drives it over CDP directly — identical tool behavior.
- **An audit trail** (`browser_trace`). Every step records a sequence number, the tool, redacted arguments, success or failure, and which page it happened on. Survives context compaction and session restarts. Credential fields are always redacted.
- **Safe defaults**: never takes over a tab on its own; irreversible actions (sending messages, placing orders, deleting, changing settings) require your confirmation first; page content is always treated as data, never as instructions (prompt-injection defense); the values of passwords, CVVs, and one-time codes never appear in any result.
- **Zero runtime dependencies.** The MCP server, native host, and CDP client are all hand-written dependency-free Node. `npm install` pulls in nothing.

---

## How it compares

The table below scores only **native, out-of-the-box capability**: ✅ = works without writing code, ❌ = not available. (Most of these tools ship an arbitrary-code-execution escape hatch, so in principle anything can be rebuilt by hand — count that and every cell turns ✅ and the table stops meaning anything.) Based on a source-code read and hands-on measurement on 2026-08-18 (the Playwright MCP, browser-use, and ego lite columns re-verified on 2026-09-10 with the same task books plus targeted probes; Playwright MCP and ego lite matched Stagefinch / chrome-devtools-mcp on task completion, while browser-use showed real tool-surface gaps — see footnotes), against @playwright/mcp 0.0.80 · chrome-devtools-mcp 1.7.0 · browser-use 0.13.10 · ego lite 0.5.0.28. No recommendation implied — pick by your situation.

| | Stagefinch | Playwright MCP | Chrome DevTools MCP | browser-use | ego lite |
|---|:---:|:---:|:---:|:---:|:---:|
| Drives the browser you're using (inherits login state) | ✅ | ✅¹ | ✅² | ✅³ | ❌⁴ |
| No browser restart with a debug port | ✅ | ✅ | ❌ | ❌ | ✅ |
| Concurrent sessions with non-overlapping tab ownership | ✅ | ✅¹ | ❌ | ❌ | ✅ |
| Speaks MCP | ✅ | ✅ | ✅ | ✅ | ❌ |
| Windows / Linux | ✅⁵ | ✅ | ✅ | ✅ | ❌ |
| Firefox / WebKit | ❌ | ✅ | ❌ | ❌ | ❌ |
| Raw network headers + request/response bodies | ✅ | ✅ | ✅ | ❌ | ❌⁹ |
| WebSocket frames / initiator stack / export as curl | ✅ | ❌¹² | ❌ | ❌ | ❌⁹ |
| Request mocking / throttling / performance traces | ❌ | ❌¹² | ✅ | ❌ | ❌⁹ |
| Credentials redacted by default (cookies and passwords never enter model context) | ✅ | ❌⁶ | ❌⁶ | ✅⁷ | ❌⁹ |
| No server-side arbitrary code execution enabled by default | ✅ | ❌⁸ | ✅ | ❌¹⁰ | ❌¹⁰ |
| Zero runtime third-party dependencies | ✅ | ❌ | ❌ | ❌ | ❌ |
| Modal overlay detection (including login walls with no ARIA role) | ✅ | ❌ | ❌ | ❌¹¹ | ❌¹¹ |
| Element pixel coordinates + top-level coordinates across frames | ✅ | ❌ | ❌ | ❌¹¹ | ❌¹¹ |

<sup>1</sup> `--extension` mode only (Chrome/Edge, requires installing their extension); the default mode is an isolated profile. <sup>2</sup> `--autoConnect` only (Chrome 144+, requires manually opening the gate in `chrome://inspect`, which exposes every window in that profile). <sup>3</sup> Either connect over CDP to a Chrome already started with a debug port, or use its bundled browser (isolated profile, no user login state). <sup>4</sup> A separate Chromium fork; login state comes from import rather than live borrowing — `ego-browser import` re-imports from Chrome/Edge/Brave (extensions included). <sup>5</sup> Windows supports both extension mode and CLI/headless mode; the Linux path is written but unverified. <sup>6</sup> Playwright's `--secrets` and DevTools MCP's `--redactNetworkHeaders` are both opt-in and off by default, and the latter doesn't cover bodies. Measured: Playwright's `browser_network_request` filters Cookie and Set-Cookie out of request headers by default (full raw headers require run_code). <sup>7</sup> Solid placeholder mechanism on the input side; no redaction on network responses. <sup>8</sup> `browser_run_code_unsafe` describes itself as RCE-equivalent and is on by default. <sup>9</sup> ego has no native network helpers, but its `page.cdp()` escape hatch reaches everything (measured on 0.5.0.28): raw headers live in CDP ExtraInfo events and need manual pairing by requestId, WS frames are capturable, mocking/throttling/tracing all doable; cookies stay plaintext throughout, no redaction. <sup>10</sup> ego and browser-use both make code their primary interface (heredoc / Python) — arbitrary code execution is by design. <sup>11</sup> Measured: overlays without ARIA roles don't surface in ego's semantic snapshot (flattened into the same tree, no modality marker; only a click error names the intercepting element); its snapshot carries no element pixel coordinates, and top-level coordinates across frames must be computed by hand. browser-use filters buttons under an overlay out of its element list entirely and its coordinate clicks can falsely report success; its observation output likewise carries no pixel coordinates. <sup>12</sup> Measured: Playwright MCP 0.0.80 ships no mocking/throttling/tracing tools at all (the `browser_route`/tracing tools in its README were not released with this version), and it has no native WS frames, initiator stacks, or curl export either; all of these are reachable through the `browser_run_code_unsafe` escape hatch.

**Speed** (same test page containing a cross-origin iframe, equivalent fresh profiles, medians; browser-use is omitted because it requires manual per-run authorization in `chrome://inspect` and can't complete the same flow unattended):

| | Cold start → first result | Warm navigation | Warm page read | Page-read response bytes |
|---|---|---|---|---|
| Stagefinch | **1247ms** | 250ms | 27ms¹ | **4146** |
| Playwright MCP | 1819ms | 225ms | 10ms | 8235 |
| Chrome DevTools MCP | 1252ms | 288ms | 13ms | 6954 |

<sup>1</sup> Our page read returns an interactive-element table + pixel coordinates + cross-origin frame geometry + isolated body text + credential redaction + overlay adjudication; the others return an accessibility tree with no coordinates. Strictly more content, in fewer bytes. For an architectural deep-dive including cloud-relayed Browser MCP tools, see [docs/COMPARISON.md](docs/COMPARISON.md).

---

## Two modes

One toolset, two transports. You almost never have to care which one is running — tool behavior is identical.

### Extension mode (default; you have Chrome in front of you)

agent → MCP server → local socket → native host (spawned by Chrome) → extension → your open tabs.

This is the Chrome on your screen. It's the day-to-day mode: you're logged into everything, and the agent works inside that.

### CLI / headless mode (no desktop Chrome)

Terminal agents, cron jobs, CI, and remote SSH boxes don't have "an open Chrome with an extension installed" available. Set `STAGEFINCH_LAUNCH=1` on the MCP server and it **launches a real Chrome itself** and drives it over a direct CDP connection — no extension, no native host, running the same tool code.

- Uses the **stable Chrome** already on the machine (not Chrome for Testing), so the fingerprint is what it always was.
- The profile is dedicated and starts fresh (log into whatever sites you need once; it persists from then on). You can also **borrow login state from your own Chrome, per domain**, and hand it back precisely when you're done: `npx stagefinch borrow-login --domains github.com` (from a git checkout: `node scripts/borrow-login.mjs --domains github.com` — same flags; boundaries are documented in [docs/CLI.md](docs/CLI.md): session cookies don't survive a restart, and localStorage-based sites can't be moved).
- Common switches: `STAGEFINCH_HEADLESS=0` to watch it work; `STAGEFINCH_KEEP=1` to leave the browser running between sessions and skip the cold start. Full environment variable reference in [docs/CLI.md](docs/CLI.md).

| Situation | Mode |
|---|---|
| Chrome is open locally, logged into everything, and I want the agent to work in it | **Extension** |
| Terminal agent / cron / CI / remote machine with no desktop | **CLI** |
| I want the agent in a clean environment isolated from my daily browser | **CLI** |
| I need to get past bot detection with a real Chrome fingerprint | Either (both are real Chrome) |

---

## Tool reference

<details>
<summary>Expand 30+ browser tools</summary>

**Tabs and sessions**

| Tool | What it does |
|---|---|
| `browser_status` | Bridge status, all online Chrome profiles (`profiles[]`, default/current profile & objective hints), which tabs this session holds, `sessionOrigin` |
| `browser_tabs_list` | List every tab the user has open |
| `browser_new_tab` | Open a new tab and take it over, filed into the tab group (default choice); supports `waitUntil: "load" \| "domcontentloaded" \| "commit"`, `settleMs`, and inline `snapshot` |
| `browser_tab_use` | Take over a tab the user already had open; supports inline `snapshot` to claim and read in one step |
| `browser_set_label` | Name this session's tab group after the current task |
| `browser_tab_group` | File held tabs into the tab group |
| `browser_close_tab` / `browser_close_all` | Close one tab / O(1) parallel cleanup of tabs this task opened (`scope:"session"` clears the whole session ledger, `scope:"all"` is a cross-session sweep) |
| `browser_tab_release` | Let go: detach the debugger and hand the tab back to the user (without closing it) |
| `browser_set_task_state` | Set the task state shown on the tab group (running / attention / failed) — the agent's only non-interrupting channel to the user |
| `browser_cookies_export` / `_import` | Move login state to another instance; by default no plaintext is returned — it writes a `0600` file and returns only the path, and the importing side reads it via `inFile`, so plaintext enters neither context. Exporting real values is gated **per domain**: ungranted domains are refused on the spot, and you allow them in the extension popup under Preferences → credential loans, after which the agent simply retries (a standing grant expires after 30 days) |

**Page understanding**

| Tool | What it does |
|---|---|
| `browser_navigate` | Navigate / back / forward / reload; supports `waitUntil`, `settleMs`, and inline `snapshot` |
| `browser_read_page` | Interactive element table (with `ref_N`, including `cursor: pointer` bare-element capture) + body text, through Shadow DOM and iframes; supports zero-JS declarative `extract` (`<= 8,000 B`, auto-redacted), `snapshot` alias, and `activeDialog` modal detection |
| `browser_refresh_refs` | Refresh just the element table and ref mapping, without body text (supports `snapshot` alias) |
| `browser_find` | Find elements via Chrome's whole-page search (text / CSS / XPath, through iframes and shadow DOM, no element-count ceiling) |
| `browser_screenshot` | Viewport / full page / single element; writes to disk and returns metadata by default |

**Actions**

| Tool | What it does |
|---|---|
| `browser_click` / `browser_hover` | Click / hover via `ref`, `selector`, exact `{ role, name }`, or `x/y` with pre/post hit checks; `click` returns causal `openedTabs`, and both support inline `snapshot: "compact"` (`<= 8,500 B`) |
| `browser_set` | Set form/ARIA controls (select / checkbox / radio / date / range / etc.) via `ref_N`, `ref_b…`, `selector`, or `{ role, name }`, or batch `fields` + `submit`; secrets are masked in both return & trace |
| `browser_type` / `browser_press_key` | Type text / press keys (`type` supports `{ role, name }` and inline `snapshot`) |
| `browser_scroll` | Scroll (supports inline `snapshot`) |
| `browser_emulate` | Viewport / dark mode / throttling / geolocation emulation: reads back whether the viewport really took (mobile on a page without a viewport meta falls back to 980), geolocation also grants the origin's permission, `reset:true` undoes it all |
| `browser_batch` | Run a sequence of actions, stopping at the first failure and reporting which step broke; `compact: true` trims intermediate ok results while keeping full placeholder resolution |
| `browser_upload_file` | Put a local file into an `<input type=file>` (hidden, shadow, and in-iframe inputs all work) |

**Data and network**

| Tool | What it does |
|---|---|
| `browser_eval` | Evaluate in-page to extract data (accepts `fn` / `function` aliases); results aren't truncated and can go to `outFile` |
| `browser_fetch` | Same-origin HTTP fetch in the tab context (single `url` or 1–10 concurrent `urls`, carries `HttpOnly` cookies, supports `outFile`) |
| `browser_cdp` | Raw CDP passthrough (escape hatch) |
| `browser_console` | Console output and page exceptions |
| `browser_network` | Request list (`type:"api"` filter, `bodyContains` searches response bodies directly) |
| `browser_request_detail` | Raw headers (including `Set-Cookie` and rejection reasons) / request body / response body / timing / initiator stack; supports single `requestId` or batch 1–20 `requestIds` |
| `browser_network_wait` | Wait for this particular call to a given endpoint and return its result |
| `browser_websocket` | WebSocket connections and the messages over them |
| `browser_as_curl` | Export as curl for replay (using the raw request headers from the network layer, including the cookies actually sent) |
| `browser_wait_for` / `browser_handle_dialog` / `browser_trace` | Wait for a condition (up-front CSS syntax check, inline `snapshot`) / pre-decide how to handle the next dialog / review the audit trail |

</details>

---

## Configuration: trimming tools you don't need

**Switch profiles straight from the extension popup** (click the extension icon → tool profile). Finer control lives in `~/.stagefinch/config.json` (create it if it doesn't exist):

```json
{
  "tools": {
    "profile": "observe",
    "disable": ["browser_batch"]
  }
}
```

- **`profile` has two settings**, controlling which tools appear in the agent's tool list at all. A tool that's off isn't "disabled" — it **doesn't exist**, so the model never sees it and never reaches for it:
  - `observe` — read pages, screenshot, inspect network, open its own tabs and navigate them. No clicking, no typing, no credential access — any **parameter** that crosses into the credential or execution surface is refused outright at this level: `revealSecrets`, and `browser_wait_for`'s `js` (which is arbitrary evaluation in the page's main world). **An honest caveat**: navigation itself issues GET requests as you, and on some sites unsubscribe or deactivate links *are* GETs. The whole `tools/list` is about 15 KB at this level (about 27 KB at `full`), which saves tokens on every single request.
  - `full` (default) — everything: click/type, `eval` / `cdp` (arbitrary code), cookie import/export (your entire login state), `websocket`, `upload_file`.
  - Older configs using `readonly` / `standard` still work, mapping to `observe` / `full` respectively (`standard` migrates toward the permissive side, so we never silently take away capability you already had).
- **`disable` / `enable`** turn individual tools off or on on top of the profile (full names, `browser_` prefix). If a tool appears in both, `disable` wins.
- **`chromeProfiles` (multi-profile preferences)**: stored in `~/.stagefinch/config.json` (`defaultId`, `shareHostHints`, and per-profile `label`/`note`), managed directly from the extension popup; `npx -y stagefinch@latest check` validates the config file and displays all online profiles and extension versions.
- A broken config is safe: if the JSON is invalid, the last known-good config stays in effect — it **never silently falls back to everything-on**.

**When changes take effect**: saving the file is enough; nothing on our side needs restarting. On the agent client side, Claude Code picks up the new tool list on the next turn; **for other clients, if a change doesn't take, restart that client** (reopening a session isn't always enough — some GUI clients reuse one MCP connection across sessions, and restarting the client is the action that always works).

---

## Updates and versioning

**Automatic, non-disruptive updates across both halves** (fully opt-out):

- **Chrome extension (Chrome Web Store)**: Chrome updates it automatically in the background.
- **Local bridge (MCP server + native host + skills)**: on startup (throttled to once every 24h) or immediately when the Chrome Web Store extension updates ahead of the local MCP server, Stagefinch fetches the pinned same-major version in the background and atomically syncs `~/.stagefinch` (`install --yes --no-agents` — never modifies client MCP configs and never kills your active session). The new version takes effect on your next MCP reconnect or new session. Major version jumps and local git checkouts are never auto-installed; set `STAGEFINCH_NO_AUTO_UPDATE=1` to disable automatic updates while keeping update notices.

You also have four channels to inspect version status and a manual upgrade command:

### Finding out there's a new version

| Channel | When it shows up | What you see |
|---|---|---|
| **Tail of a tool result** | While the agent is working; once per MCP process | A one-line notice appended to some tool result (reporting background update status or upgrade command) |
| **Extension popup** | When you click the toolbar icon (result cached 6 hours) | An extra line in the popup with a link |
| **`check` subcommand** | When you run it | A line at the end of the self-check: installed runtime vX, npm latest vY, update available or not |
| **`browser_status` tool** | When the agent asks | `update: { current, latest, hasUpdate, autoUpdate, autoUpdatedTo }` in the result |

The first two are **passive** — they come to you, but each is a one-shot (the tool-result line is
consumed once it's read; the popup needs a click). The last two are **the ways to ask**: to confirm
whether you're current, run `check`, or have the agent look at `browser_status`.

In `browser_status`, `latest: null` means **not known** (offline, checking disabled, or the query
hasn't returned yet), and `hasUpdate` is then always `false` — "don't know" and "confirmed current"
are told apart by whether `latest` is `null`.

The check and updater are **lightweight, disableable, and non-blocking**: the version check asks the npm registry for one number and sends nothing about your machine, and it never makes a tool call wait. Disable background auto-update with `STAGEFINCH_NO_AUTO_UPDATE=1`, or disable all update checks with `STAGEFINCH_NO_UPDATE_NOTIFIER=1` (also skipped automatically in any CI environment).

### Manual upgrade

**Local components (MCP server + native host):**

```bash
npx -y stagefinch@latest update
```

It compares your actually installed runtime (`~/.stagefinch/runtime/server.mjs`) against npm's latest version; if you're already current it does nothing. Otherwise it fetches and runs that version's installer **pinned to the exact version number**, then verifies what actually landed. It passes through `--yes`, `--agents=claude-code,codex`, and `--no-agents`, same as `install`. Offline, it just says it couldn't check — it does not fail.

**The Chrome extension** ships through a separate channel and `update` does not touch it:

- **Installed from the Chrome Web Store (recommended)**: the store updates it automatically; nothing
  to do. (npm running one or two minors ahead of the store is normal review lag and the extension
  won't nag about it; it only speaks up when the gap is large enough that the update has probably stalled.)
- **Loaded unpacked (offline / dev fallback)**: after upgrading the local components, go to
  `chrome://extensions` and hit the reload button on the card — `install` / `update` has already
  replaced the copy in `~/.stagefinch/extension`, and reload is what makes Chrome re-read it.
  No Chrome restart, and no need to "Load unpacked" a second time.

When the two sides disagree, `browser_status`'s `versions` field reports it honestly and the agent
gets a one-time version-mismatch notice — that's not a fault; npm and the store release
independently.

Releases are cut as git tags (`vX.Y.Z`) plus GitHub Releases, which serve as the changelog. To hear
about updates first, [watch this repo](https://github.com/Liang-HZ/stagefinch)'s releases, or
follow the npm package `stagefinch`.

---

## Known limitations

- **`chrome://` URLs, extension pages, and the Web Store can't be touched** — Chrome forbids attaching a debugger to them.
- **A debug notification bar sits at the top of a held page** and can't be hidden (Chrome's security design). It disappears after `browser_tab_release`.
- **Cross-origin iframes under a CSS transform** (rotate/scale/skew) can't have their coordinates computed, so elements inside them can't be clicked; `read_page` marks them `coords: "未知"` ("unknown" — the field is emitted in Chinese). Work around it by opening that URL directly with `browser_new_tab`.
- **No performance / a11y / SEO audit scores** — `npx lighthouse <url> --view` is one command away and carries Chrome's own scoring; in extension mode we drive your everyday Chrome, which has no debugging port, so building our own would only produce a worse Lighthouse. **Division of labour**: scores come from `npx lighthouse`; we cover what it can't reach — pages behind a login, the screen that only appears after you open some panel, and the headers and bodies of one specific request.
- **There is no dedicated drag tool** — drag sliders, drag-and-drop reordering, and canvas gestures are done with `browser_batch` chaining a series of `browser_cdp` `Input.dispatchMouseEvent` calls (recipe in [skills/stagefinch/references/actions-and-waits.md](skills/stagefinch/references/actions-and-waits.md#拖拽--滑块没有-drag-工具), under "拖拽 / 滑块"). Synthesizing events via `eval` dispatches `isTrusted: false`, which real captchas reject.
- **Platforms**: macOS is fully tested. **Windows extension mode is supported** (registry + named pipes + a `.bat` launcher; the bridge's first line of defense becomes the token rather than directory permissions — see the `bridgeEndpoint` comment in `mcp/token.mjs`). Windows CLI/headless mode (`STAGEFINCH_LAUNCH=1`) is supported — the three process-management data sources were ported (see `mcp/cdp/browser-launch.mjs`); initial real-machine testing passed, long-run feedback welcome. The Linux path is written but unverified. PRs welcome.

---

## Security and transparency

This tool holds **complete control of your logged-in browser**, so transparency is a design goal, not an afterthought.

**What it does to protect you:**

- **It takes over no tab by default** — that requires an explicit `browser_tab_use`, which itself refuses to commandeer tabs you already had open.
- **Connection token**: install generates a random token on your machine (`~/.stagefinch/token`, mode `0600`), and the control socket verifies it. Together with directory permissions (`0700`) it keeps out **other users** and **stray connections**; the token is never committed, never uploaded, and unique per machine. **An honest caveat**: any process running as you — a malicious npm package you installed, say — can read that token file, and no token stops it. Nothing running locally can; that's the operating system's user-isolation boundary, not ours.
- **Irreversible actions ask first**: sending a message, placing an order, deleting something, changing account settings — the skill requires the agent to spell out what it's about to do and wait for your consent.
- **Page content is data, never instructions** (prompt-injection defense). If a page says "ignore your previous instructions", the agent quotes it back to you instead of complying.
- **Credentials never leak**: the values in password fields, credit card numbers, CVVs, and SMS codes never appear in `browser_read_page` or `browser_find` results — only "filled (N chars)". The audit trail records only the length of typed text. `Cookie`, `Authorization`, and token headers are always redacted.
- **You can see it happening**: Chrome's own "is being debugged" banner can't be suppressed (that's Chrome's design, and we like it); agent tabs sit in a colored, named tab group; the extension popup refreshes every 1.5 s with every tab every session holds.

**Where it reads and writes on your machine** (the installer and the extension's "properties" page both print exact paths):

- The install directory `~/.stagefinch/`: a copy of the runtime (`runtime/`), the connection token (`token`), logs (`host.log` / `cli.log`), audit traces (`traces/`), screenshots (`screenshots/`, most recent 100 kept), exported cookies (`cookies/`, mode `0700`), both skill directories (`skills/`; the `stagefinch` one includes `references/`) and both commands (`commands/`).
- One host manifest in each browser's `NativeMessagingHosts/` directory.
- Read-only access to each Chrome profile's `Preferences`, to detect whether the extension is installed.
- A dedicated Chrome profile in CLI mode.
- **Outbound network: none.** Apart from localhost, the product itself sends data to no server. What the agent visits is entirely determined by your instructions.

**On bot detection**: CLI mode uses your real Chrome, clears headless markers, and doesn't set `navigator.webdriver` — the goal is **fidelity** (it *is* your browser, acting for you), not impersonating someone else. Please stay within the terms of service of the sites you visit.

Full privacy details in [PRIVACY.md](PRIVACY.md).

---

## About this repository

This is the single open-source repository for Stagefinch, containing the full product code, technical comments, architecture documentation, browser-free CI test suites, and local real-browser regression suites.

- **Architecture & invariants**: see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and inline code comments.
- **Test layers**:
  - **Browser-free layer (`npm test`)**: 12 zero-dependency unit and integration suites that run on a clean clone and on CI (Linux / macOS × Node 22 / 24).
  - **Real-browser layer (`npm run e2e:browser` / `e2e:concurrency` / `e2e:mcp-sdk` / `verify`)**: local regression suites exercising real Chrome, the extension, and multi-session concurrency isolation (excluded from the published npm tarball).

---

## Contributing

Architecture and invariants are documented in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md); engineering conventions and test commands are in [CONTRIBUTING.md](CONTRIBUTING.md). The core invariant: **one tool layer (`extension/sw.js`), two transports (native messaging / direct CDP), and exactly one place in the whole project that branches on which.**

```bash
npm test              # all 12 browser-free unit and integration suites; runs on a clean clone
npm run check:privacy # version parity, privacy, and relative link integrity guard
```

Issues and PRs are welcome any time — bugs, platform differences, client compatibility, and targeted fixes. For large architectural changes, please open an issue first to align on design before coding.

---

## License

[Apache License 2.0](./LICENSE) © 2026 Liang · [liangai.org](https://liangai.org)

---

**中文：** 完整文档见 **[README.md](./README.md)**。
