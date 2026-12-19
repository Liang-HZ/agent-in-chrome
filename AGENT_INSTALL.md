# Install Agent in Chrome (Instructions for AI Agents)

You are an AI coding agent installing **Agent in Chrome** for the user.

Agent in Chrome connects local MCP-compatible AI agents directly to the user's **real, signed-in Google Chrome** (or Edge / Brave / Vivaldi / Opera / Arc) over Chrome Native Messaging + local stdio MCP. **Zero cloud relay, zero telemetry, zero runtime dependencies.**

Follow the steps below in order. Only **Step 3** (one click on the Chrome Web Store) requires the user's hands.

---

## Step 1: Check Prerequisites

```bash
node --version
```

- Requires **Node.js 18+** and **Chrome 125+** (or any Chromium-based desktop browser).
- If Node.js is missing or older than 18, do **not** silently install system packages. Ask the user for confirmation and offer the fastest option for their OS:
  - **macOS (Homebrew)**: `brew install node` (or if `nvm` is installed: `nvm install 22 && nvm use 22`)
  - **Windows (winget)**: `winget install OpenJS.NodeJS.LTS`
  - **Direct installer**: https://nodejs.org (LTS)
  Once Node.js 18+ is available, continue to Step 2.

---

## Step 2: Install the Local Bridge, MCP Configs, and Skills (One Command)

Run the published npm installer non-interactively:

```bash
npx @liang-hz/agent-in-chrome@latest install --yes
```

What this single command does (all reversible, all edited files backed up automatically):

1. Installs the local runtime (`host.mjs`, `server.mjs`, `auto-update.mjs`, launchers) into `~/.agent-in-chrome/agent-in-chrome/` and installs `~/.local/bin/agent-in-chrome` on macOS/Linux.
2. Writes the Native Messaging Host manifest (`org.liangai.agent_in_chrome`) for all detected Chromium browsers, whitelisting the official **Chrome Web Store** extension ID (`menddiogpdbejmgoeikokenecambioml`) and dev ID (`eknmigackgheebnojadpjepdoebpfnil`).
3. Detects and registers the `agent-in-chrome` MCP server (touching **only** that key) across **19 supported clients**:
   - `claude-code`, `claude-desktop`, `cursor`, `windsurf`, `codex`, `antigravity`, `gemini`, `opencode`, `kimi`, `trae`, `trae-cn`, `qoder-cli`, `qoder-cli-cn`, `qoder-ide`, `qoder-ide-cn`, `workbuddy`, `workbuddy-ai`, `zcode`, `deepseek-harness`.
4. Copies the `agent-in-chrome` skill (and all 7 workflow reference guides) into `~/.agent-in-chrome/skills/` and symlinks it into detected client skill directories (`~/.agents/skills`, `~/.claude/skills`, `~/.codex/skills`, `~/.cursor/skills`, `~/.gemini/config/skills`, `~/.gemini/skills`, `~/.config/opencode/skills`, `~/.workbuddy/skills`, `~/.workbuddy-ai/skills`), skipping any non-managed existing directory.
5. Generates a per-machine connection token (`~/.agent-in-chrome/token`, mode `0600`).

> Optional flags:
> - Only register specific clients: `npx @liang-hz/agent-in-chrome@latest install --yes --agents=claude-code,cursor,codex`
> - Skip client registration: `npx @liang-hz/agent-in-chrome@latest install --yes --no-agents`

### If the user's MCP client is NOT in the 19 auto-detected list

Do **not** guess paths. Fetch exact machine facts (read-only, stdout is pure JSON/TOML/CLI):

```bash
npx @liang-hz/agent-in-chrome check --print-config=json
# or: --print-config=toml | --print-config=claude-cli
```

- For **GUI / IDE clients**, use `mcp.launcher` (`command` + `args`, because GUI apps lack shell PATH for `node`).
- For **CLI clients**, use `node <serverPath>` or `mcp.npx` (`npx -y @liang-hz/agent-in-chrome serve`).
- Always back up the config file before editing, modify **only** the `agent-in-chrome` key, and validate JSON/TOML syntax afterwards.

---

## Step 3: Ask the User to Install the Chrome Web Store Extension (1 Click)

Check the `2. Chrome 扩展` section in Step 2's output:

- If it already says `✓ Chrome 已装载商店版扩展` → skip to Step 4!
- Otherwise, Chrome forbids installing extensions from CLI. Give the user this exact 1-click instruction:

> 1. Open the Chrome Web Store page in Chrome and click **Add to Chrome / 添加至 Chrome**:
>    https://chromewebstore.google.com/detail/agent-in-chrome/menddiogpdbejmgoeikokenecambioml
> 2. Click the puzzle-piece icon 🧩 next to the address bar and **pin Agent in Chrome** to the toolbar.
> 3. **No Chrome restart needed** — the extension connects automatically within 30 seconds (the welcome page banner turns green once connected, or click the extension icon → **Reconnect / 立即重连**).

<details>
<summary>Offline / China fallback (only if the user cannot access the Chrome Web Store)</summary>

Run `npx @liang-hz/agent-in-chrome check --print-config=json` and read `extension.dir` (typically `~/.agent-in-chrome/extension`). Then ask the user to:
1. Open `chrome://extensions` and turn on **Developer mode** (top right).
2. Click **Load unpacked** and choose the exact `extension.dir` path (on macOS press `⌘⇧G` to paste hidden paths).
3. Verify the extension ID matches `extension.id` (`eknmigackgheebnojadpjepdoebpfnil`) and pin it to the toolbar.

</details>

---

## Step 4: Reconnect MCP & Verify End-to-End

1. Do **not** forcibly kill or restart the user's client or Chrome. Ask the user to reload MCP in their client:
   - Claude Code / WorkBuddy: run `/mcp`
   - Cursor / Windsurf / Antigravity / Trae / Claude Desktop: reconnect `agent-in-chrome` in MCP settings (or open a fresh session / restart the IDE if it has no reload button)
2. Once `browser_*` tools are loaded (in the same or next session), verify by actually calling:
   - `browser_status` → confirm `connected: true`
   - `browser_tabs_list` → confirm it returns the user's real open tabs
3. **Never claim installation succeeded until `browser_status` returns `connected: true`** (or clearly explain that MCP reconnect in the user's client is the final pending step).

---

## Step 5: Report Back & Give Ready-to-Use First Prompts

Tell the user:

1. Which clients were registered (copy the exact list printed by the installer) and how to remove a single client (`npx @liang-hz/agent-in-chrome uninstall --agents=<id>`).
2. Confirmation of extension status (Chrome Web Store auto-updating build).
3. Result of `browser_status` / `browser_tabs_list` verification (or the remaining reconnect action).
4. **3 ready-to-try commands** they can immediately ask you once connected:
   - *"List all my open Chrome tabs and summarize them by topic"*
   - *"Check console errors and failed network requests on my current page"*
   - *"Capture the next API request on this page and export it as a runnable cURL command"*
5. How updates & maintenance work:
   - **Automatic updates**: Chrome updates the store extension automatically; the local MCP bridge auto-updates same-major versions silently in the background (opt-out with `AGENT_IN_CHROME_NO_AUTO_UPDATE=1`).
   - Manual update: `npx @liang-hz/agent-in-chrome@latest update`
   - Self-check (run when no agent holds the bridge socket): `npx @liang-hz/agent-in-chrome check`
   - Uninstall (fully reversible): `npx @liang-hz/agent-in-chrome uninstall`

---

## Security Rules for Installing Agents

- Never read, copy, or print `~/.agent-in-chrome/token`, exported cookies, or unrelated API keys in client config files.
- Never overwrite or delete unrelated MCP servers or user-managed skills.
- Never silently restart the user's Chrome or IDE.
