# Stagefinch

- **架构与核心不变量**：先读 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。核心不变量：一个工具层（`extension/sw.js` + `extension/sw/`）+ 两个传输层（Native Messaging / 直连管道 CDP），全项目仅在 `mcp/server.mjs` 一处按 `CDP_MODE` 分流（唯一有意例外是 `extension/sw.js` 凭据借出闸按 `runtime.id === "aic-cli"` 识别 CLI 模式并放行，失败方向为认不出即拒绝）。
- **工程约定与测试分层**：见 [CONTRIBUTING.md](CONTRIBUTING.md)。所有改动须带测试；零第三方依赖，不提交 `package-lock.json`。
- **常用命令**：
  - `npm test`：12 个无浏览器套件（CI 必过；勿在 `/tmp` 下跑仓库测试）。
  - `npm run check:privacy`：发布前隐私、版本一致性与链接完整性闸（`scripts/guard-publish.mjs`，同时挂载在 `prepublishOnly`）。
  - 本地真浏览器回归（需本机 Chrome）：`npm run e2e:browser`、`npm run e2e:concurrency`、`npm run e2e:mcp-sdk`、`npm run verify`、`npm run verify:network`、`npm run verify:real-sites`、`npm run bench:read-page`。
  - 打包：`npm run pack-store`（产出无 `key` 字段的商店上传包 `dist/stagefinch-store.zip`）；`node scripts/pack-crx.mjs`（本地签名 CRX，按 `STAGEFINCH_EXT_KEY` → `~/.config/stagefinch/ext-key.pem` → 仓库根目录 `ext-key.pem` 查找私钥）。
  - 同步本机运行时：改完源码后执行 `node scripts/install.mjs` 与 `node scripts/install.mjs --check`。
- **核心标识与兼容不变量**：
  - 品牌 `Stagefinch`、官网 `https://stagefinch.dev`、仓库 `Liang-HZ/stagefinch`、npm 包 `stagefinch`、MCP Registry `io.github.Liang-HZ/stagefinch`。
  - 纯 Stagefinch 落盘标识：数据目录 `~/.stagefinch`（运行时 `~/.stagefinch/runtime/`、CLI profile `~/.stagefinch/cli-profile/`）、Chrome Native Messaging Host `dev.stagefinch.host`、环境变量主前缀 `STAGEFINCH_*`（静默兼容旧前缀 `AGENT_IN_CHROME_*`）、客户端 MCP 注册键 `stagefinch`（通过 `scripts/agents.mjs` 的 `OUR_NAMES` 自动迁移清理旧键）。
  - 不可变与内部兼容常量：Chrome 应用商店扩展 ID `menddiogpdbejmgoeikokenecambioml`（及开发版 ID `eknmigackgheebnojadpjepdoebpfnil`）严禁更改；内部非落盘兼容常量（`handshakeProof` v1 线协议串、`chrome.storage.local` `aic-*` 键与 DOM 标记）保持不变以保障存量用户平滑升级。
- **六处版本号强一致（铁律）**：
  - `extension/manifest.json`、`extension/sw.js`、`mcp/server.mjs`、`package.json`、`.claude-plugin/plugin.json`、`server.json`（含 `packages[0].version`）必须始终保持同一版本号，`scripts/test-sw.mjs` 与 `scripts/guard-publish.mjs` 均做硬校验。
  - 发版时须确保 GitHub tag/Release、npm `stagefinch@latest`、Official MCP Registry 与 Chrome 应用商店扩展版本一致。
- **安全与隐私红线**：
  - 绝不提交 `ext-key.pem`、`.mcp.json`、`.ai-memory.toml`、个人用户名路径或真实密钥/凭据；发版前必跑 `npm run check:privacy` 与 `npm pack --dry-run`。
