// dsh-tray-bridge / lib/helper.js —— 脱离 DSH 进程树的一次性启用引导器
//
// 用法（host 插件 spawn，非人工命令）：
//   node helper.js <request.json 的绝对路径>
//
// 流程（每一步写 <DSH_HOME>/tray-bridge/journal.json）：
//   pending → killing → installing → launched → verified | failed/unverified
// 1. 等 ~1.5s，让 UI 的 HTTP 响应先送达；2. 结束旧的 DSH 主进程（按 PID，无 /T）；
// 3. 等主进程 + host 退出、文件锁释放；4. installer.installBridge()；
// 5. 用干净环境重新拉起 DeepSeek Harness.exe（去掉 ELECTRON_RUN_AS_NODE / 子进程 DSH_* 环境）；
// 6. 等新壳的 bridge.log 心跳（bridge module imported），写 verified。
//
// 约束：安装失败也必须记录 journal 并尽量重新拉起官方 DSH，避免应用停留在关闭状态。

import { spawn, execFileSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as defaultSleep } from "node:timers/promises";

import { installBridge } from "./installer.js";
import {
  bridgeLogFilePath,
  isPidAlive,
  readJsonFile,
  resolveDshHome,
  updateJournal,
} from "./journal.js";

const HERE = fileURLToPath(import.meta.url);
const BRIDGE_SOURCE_DIR = join(dirname(HERE), "..", "bridge");
const DEFAULT_GRACE_MS = 1500;
const DEFAULT_EXIT_TIMEOUT_MS = 30_000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 60_000;
const MAIN_EXIT_TIMEOUT_MS = 15_000;
const HOST_EXIT_TIMEOUT_MS = 5_000;
const HOST_KILL_EXIT_TIMEOUT_MS = 10_000;
const PROCESS_SETTLE_MS = 600;
const INSTALL_RETRIES = 12;
const INSTALL_RETRY_DELAY_MS = 500;

function iso(now = Date.now) {
  return new Date(now()).toISOString();
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 重新拉起 DSH 主进程时用的环境：只保留 DSH_HOME（并把本次请求的 home 写回），
 * 去掉 ELECTRON_RUN_AS_NODE（不能以 Node 模式再启动）和 host 子进程专用的 DSH_*。
 * 其它用户环境（PATH、代理等）原样保留。
 */
export function cleanLaunchEnv(baseEnv, dshHome) {
  const env = {};
  for (const [key, value] of Object.entries(baseEnv ?? {})) {
    if (value === undefined) continue;
    if (key === "ELECTRON_RUN_AS_NODE" || key === "ELECTRON_NO_ASAR") continue;
    if (key.startsWith("DSH_") && key !== "DSH_HOME") continue;
    env[key] = value;
  }
  env.DSH_HOME = dshHome;
  return env;
}

/** 是否在 sinceMs 之后看到本桥的 import 心跳（bridge.log 的 ISO 时间戳）。 */
export function hasBridgeHeartbeatSince(text, sinceMs) {
  if (typeof text !== "string" || typeof sinceMs !== "number" || !Number.isFinite(sinceMs)) return false;
  for (const line of text.split(/\r?\n/)) {
    if (!line.includes("[dsh-tray-bridge] bridge module imported")) continue;
    const match = /^\[([^\]]+)\]/.exec(line);
    if (match === null) continue;
    const at = Date.parse(match[1]);
    if (Number.isFinite(at) && at >= sinceMs - 1500) return true;
  }
  return false;
}

export async function waitForBridgeHeartbeat(logPath, sinceMs, options = {}) {
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_HEARTBEAT_TIMEOUT_MS;
  const pollMs = Number(options.pollMs) > 0 ? Number(options.pollMs) : 500;
  const read = typeof options.read === "function" ? options.read : (file) => readFileSync(file, "utf8");
  const sleep = typeof options.sleep === "function" ? options.sleep : defaultSleep;
  const now = typeof options.now === "function" ? options.now : Date.now;
  const isAlive = typeof options.isAlive === "function" ? options.isAlive : null;
  const deadline = now() + timeoutMs;
  for (;;) {
    try {
      if (hasBridgeHeartbeatSince(read(logPath), sinceMs)) return true;
    } catch {
      /* 文件还没出现 / 正在写：下一拍再读 */
    }
    if (isAlive !== null && !isAlive()) return false;
    if (now() >= deadline) return false;
    await sleep(pollMs);
  }
}

/** 默认结束一个进程：Node 的 TerminateProcess，再用 taskkill /PID（不带 /T）兜底。 */
export function defaultKill(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(pid);
  } catch {
    /* 已经退出 */
  }
  try {
    // 只杀指定 PID。绝不 /T：helper 自己在旧 host 的进程树/子进程关系里，/T 会自杀。
    execFileSync("taskkill.exe", ["/PID", String(pid), "/F"], { stdio: "ignore", windowsHide: true });
  } catch {
    /* 已经退出或 taskkill 不可用：process.kill 已经试过 */
  }
}

async function waitForExit(pids, options, deps = {}) {
  const isAlive = deps.isAlive ?? isPidAlive;
  const sleep = deps.sleep ?? defaultSleep;
  const now = deps.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? DEFAULT_EXIT_TIMEOUT_MS;
  const deadline = now() + timeoutMs;
  for (;;) {
    if (!pids.some((pid) => isAlive(pid))) return true;
    if (now() >= deadline) return false;
    await sleep(options.pollMs ?? 200);
  }
}

/** 等旧主进程 / host 退出；main 先死，host 残留才补杀（避免壳对 host 之死弹恢复框）。 */
async function stopOldProcesses(input) {
  const { mainPid, hostPid, isAlive, kill, sleep, now, patch, graceMs } = input;
  await sleep(graceMs);

  if (mainPid > 0 && isAlive(mainPid)) {
    patch({ phase: "killing", killingAt: iso(now) });
    kill(mainPid);
  }
  const mainGone = mainPid > 0
    ? await waitForExit([mainPid], { timeoutMs: MAIN_EXIT_TIMEOUT_MS }, { isAlive, sleep, now })
    : true;
  if (!mainGone) throw new Error("DSH 主进程没有在限定时间内退出");

  let hostGone = hostPid > 0
    ? await waitForExit([hostPid], { timeoutMs: HOST_EXIT_TIMEOUT_MS }, { isAlive, sleep, now })
    : true;
  if (!hostGone) {
    kill(hostPid);
    hostGone = await waitForExit([hostPid], { timeoutMs: HOST_KILL_EXIT_TIMEOUT_MS }, { isAlive, sleep, now });
  }
  if (!hostGone) throw new Error("host 进程没有在限定时间内退出");
  await sleep(PROCESS_SETTLE_MS);
}

/** 文件仍被旧进程占用（EBUSY/EPERM 等）时短退避重试。 */
async function installWithRetry(input) {
  const { install, installRoot, sleep, log, onRetry } = input;
  for (let attempt = 1; attempt <= INSTALL_RETRIES; attempt += 1) {
    try {
      return install(installRoot);
    } catch (error) {
      if (!isBusyError(error) || attempt === INSTALL_RETRIES) throw error;
      log(`install attempt ${attempt} failed (file still busy?), retrying: ${messageOf(error)}`);
      if (typeof onRetry === "function") onRetry(attempt);
      await sleep(INSTALL_RETRY_DELAY_MS);
    }
  }
  throw new Error("installBridge did not return a result");
}

/** 默认拉起 DSH 主进程（不是 host，也不是 Node 模式）。返回子进程 pid。 */
export function spawnDsh(exePath, dshHome, baseEnv = process.env, onError = () => {}) {
  const child = spawn(exePath, [], {
    cwd: dirname(exePath),
    env: cleanLaunchEnv(baseEnv, dshHome),
    detached: true,
    stdio: "ignore",
    windowsHide: false,
  });
  // 异步 spawn 失败（exe 消失/被锁）会发 error 事件；不挂监听会以未捕获异常终止 helper。
  child.on("error", onError);
  child.unref();
  return child.pid;
}

function isBusyError(error) {
  const code = error !== null && typeof error === "object" ? error.code : undefined;
  if (code === "EBUSY" || code === "EPERM" || code === "EACCES") return true;
  const message = messageOf(error);
  return /EBUSY|EPERM|EACCES|being used by another process|resource busy|正在使用/i.test(message);
}

/**
 * 执行一次启用请求。测试可注入：sleep / now / isAlive / kill / install / launch /
 * waitHeartbeat / log。返回值记录 ok 与 journal 最后的 phase。
 */
export async function runHelper(requestPath, deps = {}) {
  const sleep = deps.sleep ?? defaultSleep;
  const now = deps.now ?? Date.now;
  const isAlive = deps.isAlive ?? isPidAlive;
  const kill = deps.kill ?? defaultKill;
  const log = deps.log ?? (() => {});
  const install = deps.install ?? ((root) => installBridge(root, { sourceDir: BRIDGE_SOURCE_DIR, log }));
  const launch = deps.launch ?? ((exe, home) => spawnDsh(exe, home, process.env, (error) => log(`launch error: ${messageOf(error)}`)));
  const waitHeartbeat = deps.waitHeartbeat ?? waitForBridgeHeartbeat;

  const request = deps.request ?? readJsonFile(requestPath);
  if (request === null || typeof request !== "object") {
    return { ok: false, phase: "failed", error: "request.json missing or invalid" };
  }
  const dshHome = typeof request.dshHome === "string" && request.dshHome.length > 0 ? request.dshHome : resolveDshHome();
  const attemptId = typeof request.attemptId === "string" ? request.attemptId : null;
  /** journal 写入结果不影响主流程结论（写盘失败仅记录日志）。 */
  const patch = (entry) => {
    try {
      return updateJournal(dshHome, entry);
    } catch (error) {
      log(`journal write failed: ${messageOf(error)}`);
      return null;
    }
  };

  patch({
    version: 1,
    attemptId,
    action: "enable",
    phase: "pending",
    requestedAt: request.createdAt ?? null,
    startedAt: iso(now),
    helperPid: process.pid,
    installRoot: request.installRoot,
    exePath: request.exePath,
    message: null,
  });

  const installRoot = typeof request.installRoot === "string" ? request.installRoot : "";
  const exePath = typeof request.exePath === "string" ? request.exePath : "";
  if (installRoot === "" || exePath === "" || !existsSync(exePath)) {
    const error = "invalid request: installRoot / exePath missing";
    patch({ phase: "failed", failedAt: iso(now), message: error, helperPid: null });
    return { ok: false, phase: "failed", error };
  }

  const mainPid = Number.isInteger(request.mainPid) ? request.mainPid : 0;
  const hostPid = Number.isInteger(request.hostPid) ? request.hostPid : 0;

  try {
    const graceMs = Number.isFinite(Number(deps.graceMs)) ? Number(deps.graceMs) : DEFAULT_GRACE_MS;
    await stopOldProcesses({ mainPid, hostPid, isAlive, kill, sleep, now, patch, graceMs });

    patch({ phase: "installing", installingAt: iso(now) });
    await installWithRetry({
      install,
      installRoot,
      sleep,
      log,
      onRetry: () => patch({ phase: "installing", installingAt: iso(now) }),
    });

    const launchedAt = now();
    patch({ phase: "launched", installedAt: iso(now), launchedAt: new Date(launchedAt).toISOString() });
    let launchedPid;
    try {
      launchedPid = launch(exePath, dshHome);
    } catch (error) {
      throw new Error(`重启 DSH 失败：${messageOf(error)}`);
    }
    if (!Number.isInteger(launchedPid) || launchedPid <= 0) {
      throw new Error("重启 DSH 失败：未返回有效进程 PID");
    }
    patch({ launchedPid });

    // 心跳标记：新主进程静态 import 桥模块时先写入一行 bridge module imported。
    const seen = await waitHeartbeat(bridgeLogFilePath(dshHome), launchedAt, {
      timeoutMs: Number.isFinite(Number(deps.heartbeatTimeoutMs)) ? Number(deps.heartbeatTimeoutMs) : DEFAULT_HEARTBEAT_TIMEOUT_MS,
      isAlive: () => isAlive(launchedPid),
    });
    if (!seen) {
      const aliveNow = isAlive(launchedPid);
      patch({
        phase: "unverified",
        helperPid: null,
        message:
          aliveNow === false
            ? "已安装并拉起 DSH，但新进程已退出，未看到桥心跳（见 bridge.log）"
            : "已安装并拉起 DSH，但没有在限定时间内看到新壳的桥心跳（见 bridge.log）",
      });
      return { ok: false, phase: "unverified", launchedPid };
    }
    patch({ phase: "verified", verifiedAt: iso(now), message: null, helperPid: null });
    return { ok: true, phase: "verified", launchedPid };
  } catch (error) {
    const message = messageOf(error);
    // 安装/退出失败后尽量把官方版拉起来（若旧主进程还在，拉新实例会被单实例锁路由回它）。
    try {
      if (!isAlive(mainPid)) {
        const pid = launch(exePath, dshHome);
        patch({ launchedPid: pid ?? null });
      }
    } catch {
      /* 已尽力 */
    }
    patch({ phase: "failed", failedAt: iso(now), message, helperPid: null });
    return { ok: false, phase: "failed", error: message };
  }
}

// ── CLI 入口（被 spawn 时）。import 模块做测试不会触发。 ────────────────────────
const invoked = process.argv[1] ? resolve(process.argv[1]).toLowerCase() : "";
if (invoked !== "" && invoked === resolve(HERE).toLowerCase()) {
  const requestPath = process.argv[2];
  runHelper(requestPath).then(
    (result) => {
      process.exitCode = result.ok ? 0 : 1;
    },
    (error) => {
      try {
        process.stderr.write(`[dsh-tray-bridge helper] ${messageOf(error)}\n`);
      } catch {
        /* ignore */
      }
      process.exitCode = 1;
    },
  );
}

export const __test = Object.freeze({ waitForExit, isBusyError, iso });
