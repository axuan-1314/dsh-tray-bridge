// ═══════════════════════════════════════════════════════════════════════════════
// dsh-tray-bridge / bridge/web-service-control.js —— 壳内 bridge 的网页版服务控制（无 electron 依赖）
//
//   1) launchWebServiceSync：托盘「在浏览器打开 GUI」没有活入口时按需拉起一次
//      （复用 <DSH_HOME>/tray-bridge/web-service-launch.vbs，经 WMI 启动以脱离 DSH Job）
//   2) requestGracefulStopSync：DSH 桌面更新握手（bridge/plugin.js 包一层
//      autoUpdater.quitAndInstall）：写 web-service-stop.json → 等 web 宿主插件用
//      官方 appExit.exit(0) 优雅退出；超过宽限仍活着才 taskkill /T /F 兜底。
//
// 这里不启动任何常驻监督器：宿主退出后一次性 launcher 自行退出。
// ═══════════════════════════════════════════════════════════════════════════════

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import {
  isPidAlive,
  resolveDshHomeFromEnv,
  webServiceConfigPathFor,
  webServiceLauncherPathFor,
  webServiceStatePathFor,
  webServiceStopPathFor,
  webServiceSupervisorPathFor,
} from "./web-service-state.js";

const DEFAULT_GRACE_MS = 5500;
const DEFAULT_POLL_MS = 100;
const DEFAULT_KILL_SETTLE_STEPS = 10;
const DEFAULT_KILL_SETTLE_MS = 100;

function readJson(path) {
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function readPid(path) {
  const value = readJson(path);
  return value !== null && Number.isInteger(value.pid) && value.pid > 0 ? value.pid : null;
}

function sleepSync(ms) {
  const duration = Number.isFinite(ms) && ms > 0 ? ms : 0;
  if (duration <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, duration);
}

function killPidTree(pid) {
  try {
    const result = spawnSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { encoding: "utf8", windowsHide: true });
    return result.error === undefined && result.status === 0;
  } catch {
    return false;
  }
}

/** 构造经 WMI 拉起 wscript 启动器的 PowerShell 脚本（与 scripts/web-service.mjs 同款）。 */
export function buildWebServiceWmiScript(launcherPath) {
  const wmiCommandLine = `wscript.exe "${launcherPath}"`;
  return [
    "$ErrorActionPreference = 'Stop'",
    "$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '" +
      wmiCommandLine.replaceAll("'", "''") +
      "' }",
    "if ($r.ReturnValue -ne 0) { Write-Error ('Win32_Process.Create returned ' + $r.ReturnValue); exit 1 }",
    "Write-Output $r.ProcessId",
  ].join("; ");
}

/** 以 -EncodedCommand 运行 PowerShell（隐藏窗口、20s 超时）；scripts/web-service.mjs 复用。 */
export function runPowerShellEncoded(script) {
  return spawnSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-WindowStyle",
      "Hidden",
      "-EncodedCommand",
      Buffer.from(script, "utf16le").toString("base64"),
    ],
    { encoding: "utf8", windowsHide: true, timeout: 20_000 },
  );
}

/**
 * 按需拉起网页版服务（一次性 launcher）。不等待就绪；调用方轮询 web-service.json。
 * @returns {{ ok: boolean, error?: string }}
 */
export function launchWebServiceSync(options = {}) {
  const dshHome = typeof options.dshHome === "string" && options.dshHome.length > 0
    ? options.dshHome
    : resolveDshHomeFromEnv();
  const launcher = webServiceLauncherPathFor(dshHome);
  if (!existsSync(launcher) || !existsSync(webServiceConfigPathFor(dshHome))) {
    return { ok: false, error: `缺少启动器或配置（${launcher}），请先运行 web-service.mjs install` };
  }
  // 清掉上次更新握手遗留的停服请求：新宿主不应一启动就退出。
  try {
    rmSync(webServiceStopPathFor(dshHome), { force: true });
  } catch {
    /* best-effort */
  }
  const script = options.wmiScript ?? buildWebServiceWmiScript(launcher);
  const result = (options.runPowerShell ?? runPowerShellEncoded)(script);
  if (result == null || result.status !== 0) {
    const detail = String(result?.stderr || result?.stdout || `powershell exit ${String(result?.status)}`).trim();
    return { ok: false, error: detail };
  }
  return { ok: true };
}

/**
 * 同步停掉网页版服务：先写停服请求等优雅退出，超时才 taskkill 兜底，并清理状态文件。
 * 只在 DSH 桌面更新握手（quitAndInstall 之前）调用——这是唯一自动停服时机。
 * @returns {{ requested: boolean, graceful: boolean, targetPids: number[], killedPids: number[] }}
 */
export function requestGracefulStopSync(options = {}) {
  const dshHome = typeof options.dshHome === "string" && options.dshHome.length > 0
    ? options.dshHome
    : resolveDshHomeFromEnv();
  const statePath = webServiceStatePathFor(dshHome);
  const supervisorPath = webServiceSupervisorPathFor(dshHome);
  const stopPath = webServiceStopPathFor(dshHome);
  const isAlive = typeof options.isAlive === "function" ? options.isAlive : isPidAlive;
  const sleep = typeof options.sleep === "function" ? options.sleep : sleepSync;
  const kill = typeof options.kill === "function" ? options.kill : killPidTree;
  const now = typeof options.now === "function" ? options.now : Date.now;
  const graceMs = Number.isFinite(options.graceMs) && options.graceMs >= 0 ? options.graceMs : DEFAULT_GRACE_MS;
  const pollMs = Number.isFinite(options.pollMs) && options.pollMs > 0 ? options.pollMs : DEFAULT_POLL_MS;
  const settleSteps = Number.isFinite(options.settleSteps) && options.settleSteps >= 0
    ? options.settleSteps
    : DEFAULT_KILL_SETTLE_STEPS;
  const settleMs = Number.isFinite(options.settleMs) && options.settleMs >= 0 ? options.settleMs : DEFAULT_KILL_SETTLE_MS;

  const supervisorPid = readPid(supervisorPath);
  const hostPid = readPid(statePath);
  const targetPids = [];
  for (const pid of [supervisorPid, hostPid]) {
    if (pid !== null && !targetPids.includes(pid) && isAlive(pid)) targetPids.push(pid);
  }

  const cleanupFiles = () => {
    for (const path of [stopPath, statePath, supervisorPath]) {
      try {
        rmSync(path, { force: true });
      } catch {
        /* best-effort */
      }
    }
  };

  if (targetPids.length === 0) {
    cleanupFiles();
    return { requested: false, graceful: true, targetPids: [], killedPids: [], remainingPids: [] };
  }

  // 1) 写停服请求文件：web 宿主插件轮询到后走官方 appExit.exit(0) 优雅退出。
  try {
    mkdirSync(dirname(stopPath), { recursive: true });
    writeFileSync(
      stopPath,
      JSON.stringify({ version: 1, force: options.force !== false, requestedAt: new Date(now()).toISOString() }),
      { encoding: "utf8", mode: 0o600 },
    );
  } catch {
    /* 写不了请求文件就直接走兜底 */
  }

  const steps = Math.max(1, Math.ceil(graceMs / pollMs));
  let alive = targetPids.filter((pid) => isAlive(pid));
  for (let step = 1; alive.length > 0 && step < steps; step += 1) {
    sleep(pollMs);
    alive = alive.filter((pid) => isAlive(pid));
  }

  if (alive.length === 0) {
    cleanupFiles();
    return { requested: true, graceful: true, targetPids, killedPids: [], remainingPids: [] };
  }

  // 2) 兜底：优雅退出超时 → taskkill /T /F 清掉仍活着的 pid。
  //    只有确认已经消失的 pid 才计入 killedPids；仍有残留时保留状态文件便于排查/重试。
  const attempted = [...alive];
  for (const pid of attempted) {
    try {
      kill(pid);
    } catch {
      /* best-effort */
    }
  }
  let remaining = attempted.filter((pid) => isAlive(pid));
  for (let step = 0; remaining.length > 0 && step < settleSteps; step += 1) {
    sleep(settleMs);
    remaining = remaining.filter((pid) => isAlive(pid));
  }
  const remainingSet = new Set(remaining);
  const killedPids = attempted.filter((pid) => !remainingSet.has(pid));
  if (remaining.length === 0) cleanupFiles();
  return { requested: true, graceful: false, targetPids, killedPids, remainingPids: remaining };
}
