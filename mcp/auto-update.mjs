/*
 * 本机运行时（~/.stagefinch/runtime）的后台静默自动更新。
 *
 * 设计约束：
 *   - 不阻塞：全部异步/后台子进程，绝不拖慢 MCP 握手或任何工具调用；
 *   - 不中断：原子替换磁盘文件，不杀正在干活的当前 MCP 进程，下次重连或新开会话生效；
 *   - 不改客户端配置：只传 `--yes --no-agents`，同步运行时、native host 与 skill，不擅自改动各客户端 MCP 配置；
 *   - 不跨主版本：major 升级（如 0.x → 1.0）只提示不自动装，防破坏性变更；
 *   - 防并发与防风暴：原子排他锁文件 + 24h 启动节流 + 15min 失败退避；
 *   - 可关闭：STAGEFINCH_NO_AUTO_UPDATE=1 / STAGEFINCH_NO_UPDATE_NOTIFIER=1 / CI，或本地 git 检出自动跳过。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { cleanVersion, isNewer } from "./update-notice.mjs";
import { defaultDataDir, execArgs, readInstalledRuntimeVersion } from "./update-cli.mjs";
import { readEnv } from "./env.mjs";

const NPM = process.platform === "win32" ? "npm.cmd" : "npm";
const DEFAULT_THROTTLE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_FAIL_BACKOFF_MS = 15 * 60 * 1000;
const DEFAULT_LOCK_STALE_MS = 15 * 60 * 1000;
const MAX_LOG_BYTES = 2 * 1024 * 1024;

function envTruthy(v) {
  return ["1", "true", "yes", "on"].includes(String(v || "").toLowerCase());
}

/* 任一关闭开关生效即跳过自动更新 */
export function autoUpdateDisabled(env = process.env) {
  if (envTruthy(readEnv("NO_AUTO_UPDATE", env))) return true;
  if (envTruthy(readEnv("NO_UPDATE_NOTIFIER", env))) return true;
  if (env.CI) return true;
  return false;
}

/* 比较主版本号：major 跃迁不自动安装，交回用户决策 */
export function isMajorJump(latest, current) {
  const a = cleanVersion(latest);
  const b = cleanVersion(current);
  if (!a || !b) return false;
  return Number(a.split(".")[0]) > Number(b.split(".")[0]);
}

/* 判断当前代码是否直接运行在开发者的 git 检出目录里（而非 ~/.stagefinch/runtime 运行时副本） */
export function isRunningFromGitCheckout(moduleUrl = import.meta.url) {
  try {
    const dir = path.dirname(fileURLToPath(moduleUrl));
    if (path.basename(dir) !== "mcp") return false;
    return fs.existsSync(path.join(dir, "..", ".git"));
  } catch {
    return false;
  }
}

function defaultIsPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
}

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function writeJsonSafe(file, obj) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify(obj, null, 2) + "\n", { mode: 0o600 });
  } catch {}
}

function openLogFd(logPath) {
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true, mode: 0o700 });
    try {
      const st = fs.statSync(logPath);
      if (st.size > MAX_LOG_BYTES) {
        try {
          fs.renameSync(logPath, `${logPath}.1`);
        } catch {}
      }
    } catch {}
    return fs.openSync(logPath, "a", 0o600);
  } catch {
    return null;
  }
}

function defaultSpawnUpdater({ cmd, args, logPath, onExit }) {
  const fd = openLogFd(logPath);
  const stdio = fd !== null ? ["ignore", fd, fd] : "ignore";
  let child;
  try {
    child = spawn(cmd, args, {
      cwd: os.tmpdir(),
      stdio,
      detached: true,
      windowsHide: true,
      env: { ...process.env, STAGEFINCH_NO_AUTO_UPDATE: "1", AGENT_IN_CHROME_NO_AUTO_UPDATE: "1" },
    });
  } catch (e) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
    onExit?.(127, e);
    return null;
  }
  if (fd !== null) {
    try {
      fs.closeSync(fd);
    } catch {}
  }
  let finished = false;
  const finish = (code, err) => {
    if (finished) return;
    finished = true;
    onExit?.(code ?? 1, err);
  };
  child.on("error", (e) => finish(127, e));
  child.on("close", (code) => finish(code ?? 1));
  child.unref?.();
  return { pid: child.pid || null };
}

/*
 * 创建后台自动更新器。
 *
 * @param {object} opts
 * @param {string} opts.current 当前进程运行的版本号
 * @param {string} [opts.dataDir] 数据目录（默认 ~/.stagefinch）
 * @param {boolean} [opts.isGitCheckout] 是否处于本地 git 源码目录
 * @param {object} [opts.env] 环境变量对象（测试注入点）
 * @param {()=>number} [opts.now] 时钟（测试注入点）
 * @param {(pid:number)=>boolean} [opts.isPidAlive] 进程存活检测（测试注入点）
 * @param {()=>string|null} [opts.readRuntimeVersion] 读取磁盘已装运行时版本（测试注入点）
 * @param {(o:object)=>{pid?:number|null}|null} [opts.spawnUpdater] 起后台更新进程（测试注入点）
 * @param {number} [opts.throttleMs] 同版本启动检查节流间隔（默认 24h）
 * @param {number} [opts.failBackoffMs] 同版本失败退避间隔（默认 15m）
 * @param {number} [opts.lockStaleMs] 锁文件过期时间（默认 15m）
 * @param {(snap:object)=>void} [opts.onStateChange] 状态变化回调
 */
export function createAutoUpdater({
  current,
  dataDir = defaultDataDir(),
  isGitCheckout = isRunningFromGitCheckout(),
  env = process.env,
  now = () => Date.now(),
  isPidAlive = defaultIsPidAlive,
  readRuntimeVersion = () => readInstalledRuntimeVersion({ dataDir }),
  spawnUpdater = defaultSpawnUpdater,
  throttleMs = DEFAULT_THROTTLE_MS,
  failBackoffMs = DEFAULT_FAIL_BACKOFF_MS,
  lockStaleMs = DEFAULT_LOCK_STALE_MS,
  onStateChange = null,
} = {}) {
  const lockPath = path.join(dataDir, "auto-update.lock");
  const statePath = path.join(dataDir, "auto-update.json");
  const logPath = path.join(dataDir, "auto-update.log");

  const state = {
    status: autoUpdateDisabled(env) ? "disabled" : "idle",
    targetVersion: null,
    updatedTo: null,
    reason: autoUpdateDisabled(env) ? "env-disabled" : null,
  };

  const snapshot = () => ({ ...state });
  const setState = (patch) => {
    Object.assign(state, patch);
    try {
      onStateChange?.(snapshot());
    } catch {}
  };

  function acquireLock(target) {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const payload = JSON.stringify({ pid: process.pid, target, at: now() }) + "\n";
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = fs.openSync(lockPath, "wx", 0o600);
        try {
          fs.writeSync(fd, payload);
        } finally {
          fs.closeSync(fd);
        }
        return true;
      } catch (e) {
        if (e?.code !== "EEXIST") return false;
        const existing = readJsonSafe(lockPath);
        const age = existing && typeof existing.at === "number" ? now() - existing.at : Infinity;
        const alive = existing && typeof existing.pid === "number" ? isPidAlive(existing.pid) : false;
        if (attempt === 0 && (!alive || age > lockStaleMs)) {
          try {
            fs.unlinkSync(lockPath);
          } catch {}
          continue;
        }
        return false;
      }
    }
    return false;
  }

  function releaseLock(expectedPid) {
    try {
      const cur = readJsonSafe(lockPath);
      if (!cur || !expectedPid || cur.pid === expectedPid || cur.pid === process.pid) {
        fs.unlinkSync(lockPath);
      }
    } catch {}
  }

  function maybeTrigger({ latest, trigger = "startup", bypassThrottle = false } = {}) {
    const safe = cleanVersion(latest);
    if (!safe || !isNewer(safe, current)) {
      return { started: false, ...snapshot() };
    }
    if (autoUpdateDisabled(env)) {
      setState({ status: "disabled", targetVersion: safe, reason: "env-disabled" });
      return { started: false, ...snapshot() };
    }
    if (isGitCheckout) {
      setState({ status: "skipped", targetVersion: safe, reason: "git-checkout" });
      return { started: false, ...snapshot() };
    }
    if (isMajorJump(safe, current)) {
      setState({ status: "skipped", targetVersion: safe, reason: "major-jump" });
      return { started: false, ...snapshot() };
    }

    // 另一进程可能已经把新版落盘到 ~/.stagefinch：读一眼磁盘版本，免重复拉包
    const onDisk = cleanVersion(readRuntimeVersion());
    if (onDisk && !isNewer(safe, onDisk)) {
      setState({ status: "updated", targetVersion: safe, updatedTo: onDisk, reason: "already-staged" });
      return { started: false, ...snapshot() };
    }

    // 已经在本进程里启动或完成过同一目标版本
    if (state.status === "updating" && state.targetVersion === safe) {
      return { started: false, ...snapshot() };
    }
    if (state.status === "updated" && state.updatedTo && !isNewer(safe, state.updatedTo)) {
      return { started: false, ...snapshot() };
    }

    // 节流与失败退避：失败记录 15min 后允许重试；非失败记录同版本 24h 内只尝试一次（扩展领先可跳过 24h 节流）
    const prev = readJsonSafe(statePath);
    if (prev && prev.lastVersion === safe && typeof prev.lastAt === "number") {
      const elapsed = now() - prev.lastAt;
      if (prev.lastStatus === "failed") {
        if (elapsed >= 0 && elapsed < failBackoffMs) {
          setState({ status: "failed", targetVersion: safe, reason: "backoff" });
          return { started: false, ...snapshot() };
        }
      } else if (!bypassThrottle && elapsed >= 0 && elapsed < throttleMs) {
        setState({ status: "skipped", targetVersion: safe, reason: "throttled" });
        return { started: false, ...snapshot() };
      }
    }

    if (!acquireLock(safe)) {
      setState({ status: "updating", targetVersion: safe, reason: "locked" });
      return { started: false, ...snapshot() };
    }

    writeJsonSafe(statePath, { lastVersion: safe, lastStatus: "updating", lastAt: now(), trigger });
    setState({ status: "updating", targetVersion: safe, reason: trigger });

    // `--yes --no-agents`：只同步本机运行时、native host 和 skill，不改动任何客户端的 MCP 配置
    const args = execArgs(safe, ["--yes", "--no-agents"]);
    let childPid = null;
    const spawned = spawnUpdater({
      cmd: NPM,
      args,
      logPath,
      version: safe,
      onExit: (code) => {
        releaseLock(childPid);
        const landed = cleanVersion(readRuntimeVersion());
        const ok = code === 0 && landed && !isNewer(safe, landed);
        if (ok) {
          writeJsonSafe(statePath, { lastVersion: safe, lastStatus: "updated", lastAt: now(), trigger });
          setState({ status: "updated", targetVersion: safe, updatedTo: landed, reason: "installed" });
        } else {
          writeJsonSafe(statePath, { lastVersion: safe, lastStatus: "failed", lastAt: now(), lastCode: code ?? 1, trigger });
          setState({ status: "failed", targetVersion: safe, reason: `exit-${code ?? 1}` });
        }
      },
    });

    if (spawned && typeof spawned.pid === "number") {
      childPid = spawned.pid;
      writeJsonSafe(lockPath, { pid: childPid, target: safe, at: now() });
    } else if (!spawned) {
      releaseLock(process.pid);
      writeJsonSafe(statePath, { lastVersion: safe, lastStatus: "failed", lastAt: now(), lastCode: 127, trigger });
      setState({ status: "failed", targetVersion: safe, reason: "spawn-failed" });
      return { started: false, ...snapshot() };
    }

    return { started: true, ...snapshot() };
  }

  return { maybeTrigger, snapshot };
}
