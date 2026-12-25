# Install Stagefinch (Instructions for AI Agents)

You are an AI assistant helping the user install **Stagefinch** (formerly *Agent in Chrome*).

Stagefinch connects local MCP-compatible AI agents directly to the user's **real, signed-in Google Chrome** (or Edge / Brave / Vivaldi / Opera / Arc) over Chrome Native Messaging + local stdio MCP. **Zero cloud relay, zero telemetry, zero runtime dependencies.**

---

## Gate 0: Language & Capability Check (Do This First)

1. **Always reply in the user's language** (Chinese if the user wrote Chinese, English if English, etc.).
2. **Check whether you have a terminal / shell execution tool**:
   - **If you HAVE a terminal / shell tool** → continue to **Step 1**.
   - **If you do NOT have a terminal / shell tool** (desktop/web chat client without bash/exec) → **never pretend to run commands.** Follow **No-Terminal Guided Setup** below, then stop and guide the user step by step.

### No-Terminal Guided Setup (Only When You Have No Shell Tool)

Ask the user for their **OS** (macOS / Windows / Linux) and **AI client name** if not already known, then hand them these exact copy-paste steps:

1. **Run one command in Terminal (macOS/Linux) or PowerShell (Windows)** — requires Node.js 18+ (`https://nodejs.org` LTS if missing):
   ```bash
   npx -y stagefinch@latest install --yes
   ```
   *(Mainland China / slow npm registry fallback: `npx -y --registry=https://registry.npmmirror.com stagefinch@latest install --yes`)*
   - Running `install` once in a terminal is **required even if your app has a GUI "Add MCP Server" form**: it registers Chrome's Native Messaging Host (`dev.stagefinch.host`) and generates a launcher with Node's absolute path (GUI apps often cannot find `node`/`npx` on `PATH`). If your client is not in the 19 built-in clients and you do not want unrelated clients touched, run `npx -y stagefinch@latest install --yes --no-agents` instead.
2. **Install the Chrome extension (1 click, no Chrome restart needed)**:
   - **Chrome Web Store (recommended, auto-updates)**: https://chromewebstore.google.com/detail/stagefinch/menddiogpdbejmgoeikokenecambioml → click **Add to Chrome / 添加至 Chrome** → pin Stagefinch from the puzzle icon 🧩.
   - **Offline / restricted-network fallback (no Web Store needed)**: open `chrome://extensions` → enable **Developer mode / 开发者模式** → **Load unpacked / 加载已解压的扩展程序** → choose `~/.stagefinch/extension` (macOS/Linux; press `⌘⇧G` on macOS) or `%USERPROFILE%\.stagefinch\extension` (Windows) → confirm ID `eknmigackgheebnojadpjepdoebpfnil` → pin to toolbar.
3. **If the user's desktop client is NOT auto-configured by the installer**, have them add an MCP stdio server in their app's **Settings → MCP** UI using:
   - **Server name**: `stagefinch`
   - **macOS / Linux**: Command = `/Users/<user>/.stagefinch/runtime/mcp-launcher.sh` (replace with their actual home path, or run `npx -y stagefinch@latest check --print-config=json` and copy `mcp.launcher`), Args = *(empty)*.
   - **Windows**: Command = `cmd`, Args = `["/c", "C:\\Users\\<user>\\.stagefinch\\runtime\\mcp-launcher.bat"]` (never put `.bat` directly in `command`; run `npx -y stagefinch@latest check --print-config=json` and copy `mcp.launcher` verbatim).
4. **Reload / restart the client** (and approve any client-side MCP trust prompt if shown), then ask you to list their open Chrome tabs to verify `browser_status` returns `connected: true`.

---

## Step 1: Check Prerequisites & Self-Identify Your Host Client

```bash
node --version
```

- Requires **Node.js 18+** and **Chrome 125+** (or Edge / Brave / Vivaldi / Opera / Arc; or CLI/headless mode with `STAGEFINCH_LAUNCH=1`).
- If Node.js is missing or older than 18, do **not** silently install system packages. Ask the user for confirmation and offer the fastest option for their OS:
  - **macOS (Homebrew / nvm)**: `brew install node` or `nvm install 22 && nvm use 22`
  - **Windows (winget)**: `winget install OpenJS.NodeJS.LTS`
  - **Direct installer**: https://nodejs.org (LTS)

Next, **identify which AI client you are running inside** and check whether it is in Stagefinch's **19 built-in auto-adapted clients**:
- `claude-code`, `claude-desktop`, `cursor`, `windsurf`, `codex`, `antigravity`, `gemini`, `opencode`, `kimi`, `trae`, `trae-cn`, `qoder-cli`, `qoder-cli-cn`, `qoder-ide`, `qoder-ide-cn`, `workbuddy`, `workbuddy-ai`, `zcode`, `deepseek-harness`.

Choose the matching install command:

- **Your host client IS in the 19 built-in list** (or the user asked to configure all detected clients):
  ```bash
  # Configure ONLY your host client (recommended when user asks for one client):
  npx -y stagefinch@latest install --yes --agents=<id>

  # Or configure ALL detected built-in clients on this machine:
  npx -y stagefinch@latest install --yes
  ```
- **Your host client is NOT in the 19 built-in list** (unlisted / unknown / future client):
  ```bash
  # Install local runtime, Native Messaging Host, token, and skills WITHOUT modifying unrelated clients:
  npx -y stagefinch@latest install --yes --no-agents
  ```
- **Mainland China / restricted npm registry fallback**: add `--registry=https://registry.npmmirror.com` right after `npx -y` (e.g. `npx -y --registry=https://registry.npmmirror.com stagefinch@latest install --yes --no-agents`).

What `install` sets up (all reversible, all edited configs backed up automatically):
1. Local runtime (`host.mjs`, `server.mjs`, launchers) in `~/.stagefinch/runtime/`, unpacked extension copy in `~/.stagefinch/extension/`, and `~/.local/bin/stagefinch` (macOS/Linux when `~/.local/bin` exists).
2. Chrome Native Messaging Host (`dev.stagefinch.host`) across detected Chromium browsers, whitelisting both Chrome Web Store ID (`menddiogpdbejmgoeikokenecambioml`) and unpacked ID (`eknmigackgheebnojadpjepdoebpfnil`).
3. Per-machine connection token (`~/.stagefinch/token`, mode `0600`).
4. Local `stagefinch` skill & 7 reference guides in `~/.stagefinch/skills/stagefinch/` (plus automatic symlinks for registered built-in skill directories unless `--no-agents` is set, never overwriting user-managed directories).

---

## Step 2: Unlisted / Unknown / Future Client — 4-Step Autonomous Loop

*(Skip to Step 3 if Step 1 already registered your host client.)*

1. **Fetch exact machine facts as pure JSON** (read-only; **never scrape localized CLI prose**):
   ```bash
   npx -y stagefinch@latest check --json --offline
   ```
   *(Need a TOML or Claude CLI snippet instead? Run `npx -y stagefinch@latest check --print-config=toml` or `--print-config=claude-cli`.)*

   Read these exact fields from the JSON output:
   - `mcp.name`: always `"stagefinch"`.
   - `mcp.launcher`: `{ command, args, env }` — **always use this for GUI / IDE / desktop apps** (it pins Node's absolute path because GUI apps lack terminal `PATH`; on Windows, copy `command: "cmd"` and `args: ["/c", "<path>\\mcp-launcher.bat"]` **verbatim** — never spawn `.bat` directly).
   - `mcp.node`: `{ command: "<absolute node>", args: ["<serverPath>"], env: {} }` — or `mcp.npx` (`npx -y stagefinch serve`) for CLI clients.
   - `skills.dir` & `skills.skillFile`: local path to `SKILL.md` (`~/.stagefinch/skills/stagefinch/SKILL.md`).

2. **Discover your host client's MCP configuration by evidence order** (do not guess paths):
   1. **Official CLI subcommand**: check `<client> mcp --help` / `<client> mcp add --help` — prefer the client's own CLI command when available.
   2. **Client docs & standard OS config locations**: inspect your client's documentation or standard directories (`~/.<client>/`, `~/.config/<client>/`, `~/Library/Application Support/<Client>/`, `%APPDATA%\<Client>\`, or workspace `.mcp.json`).
   3. **Mirror a sibling MCP entry**: if the config file already lists another MCP server, copy its exact schema shape (`mcpServers` vs `servers` vs `context_servers`, `type: "stdio"`, `enabled`/`disabled`, JSON/JSONC/TOML/YAML).

3. **Safe write discipline**:
   - **Back up the config file first** (`<file>.bak-<timestamp>`) and tell the user the backup path.
   - Make a **surgical edit touching ONLY the `stagefinch` key**: preserve existing JSONC comments and unrelated servers, always use absolute paths (never unexpanded `~`), and keep Windows `cmd /c` verbatim.
   - **Validate syntax** (JSON/TOML/YAML) immediately after writing. For JSONC files, strip `//` / `/* */` comments and trailing commas *in memory only* when parsing — never rewrite comments out of the file.
   - If the client stores MCP config only in a GUI / SQLite database / opaque store, or you cannot verify the exact config file with certainty, **do not guess or corrupt files** — ask the user **one concise question** with the exact ready-to-paste `command` and `args` from `mcp.launcher` / `mcp.node`.

4. **Hook up usage guidance (Skill / Rules)**:
   - If your client has a clean, documented skills or global rules directory, symlink/copy `skills.dir` or reference `skills.skillFile` non-destructively (never overwrite an existing user-managed skill or rules file; you can also read it offline via `npx -y stagefinch@latest skill`).
   - Core safety and workflow rules are already auto-injected on every MCP connection via `InitializeResult.instructions`, so Stagefinch still operates safely even if your client has no skill directory.

---

## Step 3: Chrome Extension (1 Click Store or Offline Unpacked Fallback)

Check `extension.loaded` in the JSON output from `npx -y stagefinch@latest check --json --offline`:

- **If `extension.loaded === true`** → skip directly to **Step 4**!
- **Otherwise**, Chrome forbids installing extensions from CLI. Give the user the primary 1-click option **and** proactively mention the offline fallback if they cannot reach the Chrome Web Store:

> **Option 1 (Recommended — Chrome Web Store, auto-updates):**
> 1. Open https://chromewebstore.google.com/detail/stagefinch/menddiogpdbejmgoeikokenecambioml in Chrome and click **Add to Chrome / 添加至 Chrome**.
> 2. Click the puzzle-piece icon 🧩 next to the address bar and **pin Stagefinch** to the toolbar.
>
> **Option 2 (Offline / Mainland China fallback — no Chrome Web Store needed):**
> 1. Open `chrome://extensions` and turn on **Developer mode / 开发者模式** (top right).
> 2. Click **Load unpacked / 加载已解压的扩展程序** and select the exact `extension.dir` path from `--json` (`~/.stagefinch/extension` on macOS/Linux, press `⌘⇧G` on macOS; `%USERPROFILE%\.stagefinch\extension` on Windows).
> 3. Confirm the extension card ID is `eknmigackgheebnojadpjepdoebpfnil` and pin it to the toolbar.
>
> **No Chrome restart needed** — Chrome loads the Native Messaging manifest dynamically and the extension connects automatically (or click the extension icon → **Reconnect / 立即重连**).

---

## Step 4: Honest Two-Stage Verification

1. **Stage 4a — Immediate same-session health check (always runnable now)**:
   ```bash
   npx -y stagefinch@latest check --json --offline
   ```
   *(Safe to run even while another AI client holds the bridge — uses read-only `role: "diag"`.)*
   Inspect the specific JSON fields directly: `installed === true`, `smokeTest.ok === true`, `nativeHost.installed === true`, and `extension.loaded === true` (if the user already installed the extension). Note that `check --json --offline` exits `1` (`ok: false`) while `extension.loaded === false` or when `--no-agents` intentionally skipped unrelated detected built-in clients — check `problems` and those specific booleans rather than treating exit code `1` alone as a setup failure.

2. **Stage 4b — Post-reload live MCP verification**:
   - Do **not** forcibly kill or restart the user's client or Chrome. Ask the user to reload MCP in their client:
     - Claude Code / WorkBuddy: run `/mcp`
     - WorkBuddy AI / Cursor / Windsurf / Antigravity / Trae / Claude Desktop / unlisted GUI apps: reconnect `stagefinch` in **Settings → MCP** (and click **Trust / Authorize** if the client shows a security approval gate), or open a fresh session / restart the client if it has no reload button.
   - Note that **your current session usually cannot see newly added `browser_*` tools until MCP is reloaded**.
   - Once `browser_*` tools are loaded, verify live by calling:
     - `browser_status` → confirm `connected: true`
     - `browser_tabs_list` → confirm it returns the user's real open tabs
   - **Never claim end-to-end connection succeeded until `browser_status` returns `connected: true`.** If reload is still pending, clearly report that on-disk installation & bridge checks passed and MCP reload is the final pending step.

---

## Step 5: Report Back & Give Ready-to-Use First Prompts

Tell the user (in their language):

1. **What was configured**: exact registered client(s) (and backup path if you edited an unlisted client config), plus how to remove a single client (`npx -y stagefinch@latest uninstall --agents=<id>` for a built-in client, or delete the `stagefinch` entry / restore the backup file for a manually configured unlisted client).
2. **Chrome extension status**: Store build (auto-updates) or unpacked build (`extension.dir`).
3. **Verification result**: Stage 4a (`check --json`) result and Stage 4b (`browser_status` / `browser_tabs_list` result, or the exact remaining reload/click action).
4. **3 ready-to-try prompts** once connected:
   - *"List all my open Chrome tabs and summarize them by topic"*
   - *"Check console errors and failed network requests on my current page"*
   - *"Capture the next API request on this page and export it as a runnable cURL command"*
5. **Maintenance & offline commands**:
   - Auto-updates: Store extension updates via Chrome; local bridge auto-updates same-major versions in the background (opt out: `STAGEFINCH_NO_AUTO_UPDATE=1`).
   - Manual update: `npx -y stagefinch@latest update`
   - Self-check (works anytime, including while agents are running): `npx -y stagefinch@latest check`
   - Offline guide / skill export: `npx -y stagefinch@latest guide` · `npx -y stagefinch@latest skill`
   - Uninstall (fully reversible): `npx -y stagefinch@latest uninstall`

---

## Security Rules for Installing Agents

- Never read, copy, or print `~/.stagefinch/token`, exported cookies, or unrelated API keys in client config files.
- Never overwrite or delete unrelated MCP servers or user-managed skills.
- Never silently restart the user's Chrome or IDE.
