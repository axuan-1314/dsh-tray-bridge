// ═══════════════════════════════════════════════════════════════════════════════
// dsh-tray-bridge / bridge/web-service-control.js —— 壳内 bridge 的网页版服务控制（无 electron 依赖）
//
//   1) launchWebService / launchWebServiceSync：托盘「在浏览器打开 GUI」没有活入口时按需拉起一次
//      （复用 <DSH_HOME>/tray-bridge/web-service-launch.vbs，经 WMI 启动以脱离 DSH Job；
//      壳内用异步 PowerShell，不阻塞 Electron 主进程事件循环）
//   2) requestGracefulStopSync：DSH 桌面更新握手（bridge/plugin.js 包一层
//      autoUpdater.quitAndInstall）：写 web-service-stop.json → 等 web 宿主插件用
//      官方 appExit.exit(0) 优雅退出；超过宽限仍活着才 taskkill /T /F 兜底。
//
// 这里不启动任何常驻监督器：宿主退出后一次性 launcher 自行退出。
// ═══════════════════════════════════════════════════════════════════════════════

import { execFile, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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

/** 异步 PowerShell：不阻塞 Electron 主进程事件循环。 */
export function runPowerShellEncodedAsync(script, timeoutMs = 20_000) {
  return new Promise((resolve) => {
    execFile(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-WindowStyle",
        "Hidden",
        "-EncodedCommand",
        Buffer.from(script, "utf16le").toString("base64"),
      ],
      { encoding: "utf8", windowsHide: true, timeout: timeoutMs },
      (error, stdout, stderr) => {
        if (error) {
          const code = typeof error.code === "number" ? error.code : 1;
          resolve({ status: code, stdout: String(stdout ?? ""), stderr: String(stderr || error.message || "") });
          return;
        }
        resolve({ status: 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      },
    );
  });
}

/** 同步/异步拉起共用：检查 launcher/config、清理旧停服请求、构造 WMI 脚本。 */
function prepareWebServiceLaunch(options = {}) {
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
  return { ok: true, script };
}

/**
 * 按需拉起网页版服务（一次性 launcher）。不等待就绪；调用方轮询 web-service.json。
 * @returns {{ ok: boolean, error?: string }}
 */
export function launchWebServiceSync(options = {}) {
  const prepared = prepareWebServiceLaunch(options);
  if (!prepared.ok) return prepared;
  const result = (options.runPowerShell ?? runPowerShellEncoded)(prepared.script);
  if (result == null || result.status !== 0) {
    const detail = String(result?.stderr || result?.stdout || `powershell exit ${String(result?.status)}`).trim();
    return { ok: false, error: detail };
  }
  return { ok: true };
}

/**
 * 异步拉起网页版服务（壳内 bridge 用）：不阻塞 Electron 主进程事件循环。
 * @returns {Promise<{ ok: boolean, error?: string }>}
 */
export async function launchWebService(options = {}) {
  const prepared = prepareWebServiceLaunch(options);
  if (!prepared.ok) return prepared;
  const run = typeof options.runPowerShellAsync === "function" ? options.runPowerShellAsync : runPowerShellEncodedAsync;
  const result = await run(prepared.script);
  if (result == null || result.status !== 0) {
    const detail = String(result?.stderr || result?.stdout || `powershell exit ${String(result?.status)}`).trim();
    return { ok: false, error: detail };
  }
  return { ok: true };
}

/**
 * 通过 Win32_Process 读取命令行并匹配标记：true=匹配，false=不匹配/进程不存在，
 * null=查询不可用（超时/无权限/PowerShell 失败/CommandLine 不可读）。
 * 脚本契约：无匹配进程 → 空串 + exit 0（→ false）；查询异常 → exit 1、
 * 进程存在但 CommandLine 为空/不可读 → exit 2（非 0 → null，不能误判成 PID 复用）。
 * deps.spawnSync 可注入以便单测（签名同 child_process.spawnSync）。
 */
export function processCommandMatches(pid, marker, deps = {}) {
  if (!Number.isInteger(pid) || pid <= 0 || typeof marker !== "string" || marker.length === 0) return false;
  const script =
    "$ErrorActionPreference = 'Stop'; try { " +
    "$p = Get-CimInstance Win32_Process -Filter 'ProcessId=" + String(pid) + "' -ErrorAction Stop; " +
    "if ($null -eq $p) { [Console]::Out.Write('') } " +
    "elseif ($p.CommandLine) { [Console]::Out.Write($p.CommandLine) } " +
    "else { exit 2 } " +
    "} catch { exit 1 }";
  const run = deps !== null && typeof deps === "object" && typeof deps.spawnSync === "function"
    ? deps.spawnSync
    : spawnSync;
  const result = run(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-WindowStyle",
      "Hidden",
      "-EncodedCommand",
      Buffer.from(script, "utf16le").toString("base64"),
    ],
    { encoding: "utf8", windowsHide: true, timeout: 5000 },
  );
  if (result.error !== undefined || result.status !== 0) return null;
  const line = String(result.stdout ?? "");
  return line.length > 0 && line.toLowerCase().includes(marker.toLowerCase());
}

/**
 * 同步停掉网页版服务：先写停服请求等优雅退出，超时才 taskkill 兜底，并清理状态文件。
 * 只在 DSH 桌面更新握手（quitAndInstall 之前）调用——这是唯一自动停服时机。
 * 停服/杀进程前先校验 PID 身份（防止 PID 复用误杀）：verifyProcess(pid, marker) 返回
 * true=匹配、false=明确不匹配（PID 已复用）、null/undefined=查询不可用（保留状态文件、
 * 不发停服也不杀，交给下次握手/人工处理）。
 * @returns {{ requested: boolean, graceful: boolean, targetPids: number[], killedPids: number[], remainingPids: number[] }}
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
  const verifyProcess = typeof options.verifyProcess === "function" ? options.verifyProcess : processCommandMatches;
  const graceMs = Number.isFinite(options.graceMs) && options.graceMs >= 0 ? options.graceMs : DEFAULT_GRACE_MS;
  const pollMs = Number.isFinite(options.pollMs) && options.pollMs > 0 ? options.pollMs : DEFAULT_POLL_MS;
  const settleSteps = Number.isFinite(options.settleSteps) && options.settleSteps >= 0
    ? options.settleSteps
    : DEFAULT_KILL_SETTLE_STEPS;
  const settleMs = Number.isFinite(options.settleMs) && options.settleMs >= 0 ? options.settleMs : DEFAULT_KILL_SETTLE_MS;

  const supervisorPid = readPid(supervisorPath);
  const hostPid = readPid(statePath);
  const candidates = [
    { pid: supervisorPid, marker: "supervisor.mjs" },
    { pid: hostPid, marker: "--profile web" },
  ];
  const targetPids = [];
  let hadUnverifiable = false;
  for (const { pid, marker } of candidates) {
    if (pid === null || targetPids.includes(pid) || !isAlive(pid)) continue;
    let verdict;
    try {
      verdict = verifyProcess(pid, marker);
    } catch {
      verdict = null;
    }
    if (verdict === true) targetPids.push(pid);
    else if (verdict === null || verdict === undefined) hadUnverifiable = true;
    // verdict === false：明确不是我们的进程（PID 被复用），不加入目标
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
    if (hadUnverifiable) {
      // 进程活着但身份查询不可用：保留状态文件，不发停服也不误杀，交给下次握手/人工处理。
      return { requested: false, graceful: false, targetPids: [], killedPids: [], remainingPids: [] };
    }
    cleanupFiles();
    return { requested: false, graceful: true, targetPids: [], killedPids: [], remainingPids: [] };
  }

  // 1) 写停服请求文件：web 宿主插件轮询到后走官方 appExit.exit(0) 优雅退出。
  //    先写同目录临时文件再 rename 原子替换，避免宿主轮询读到半截 JSON。
  try {
    mkdirSync(dirname(stopPath), { recursive: true });
    const tempPath = `${stopPath}.${process.pid}.${Date.now()}.tmp`;
    try {
      writeFileSync(
        tempPath,
        JSON.stringify({ version: 1, force: options.force !== false, requestedAt: new Date(now()).toISOString() }),
        { encoding: "utf8", mode: 0o600 },
      );
      renameSync(tempPath, stopPath);
    } catch (error) {
      try {
        rmSync(tempPath, { force: true });
      } catch {
        /* best-effort */
      }
      throw error;
    }
  } catch {
    /* 写不了请求文件就直接走兜底 */
  }

  const steps = graceMs <= 0 ? 0 : Math.max(1, Math.ceil(graceMs / pollMs));
  let alive = targetPids.filter((pid) => isAlive(pid));
  for (let step = 1; alive.length > 0 && step <= steps; step += 1) {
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
