// dsh-tray-bridge / lib/web-profile-compat/runtime.js —— 与真实 DSH/网页版服务交互的运行时封装
//
//   · 官方 `dsh plugin --profile web install`（兼容 packed/unpacked；有桌面 exe 时用 Electron-as-Node）
//   · 临时随机端口启动真实 web 宿主探测（只采集启动日志，解析明确点名的失败 bundle）
//   · 网页版服务运行检测与 --stop-service 停服（只动 web 服务 pid，不碰桌面端）
//   · 探测前后快照/恢复 <DSH_HOME>/tray-bridge/web-service.json

import { spawn as nodeSpawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";

import {
  isPidAlive,
  parseWebServiceState,
  probeHttpUrl,
  webServiceStatePathFor,
  webServiceStopPathFor,
  webServiceSupervisorPathFor,
} from "../../bridge/web-service-state.js";
import { resolveDshCli } from "../../service/supervisor-lib.mjs";
import { findDesktopExe } from "../installer.js";
import { DEFAULT_INSTALL_TIMEOUT_MS, DEFAULT_PROBE_TIMEOUT_MS } from "./constants.js";
import { readJsonSafe, readTextFile } from "./fsutil.js";
import { parseBootLogFailures, redactProbeTail } from "./probe.js";

const OUTPUT_LIMIT = 64 * 1024;
const PROBE_LOG_LIMIT = 256 * 1024;

function isPackedLayout(installRoot) {
  return existsSync(join(installRoot, "resources", "app.asar"));
}

/** 取一个当前空闲的 loopback 端口。 */
export function pickFreePort(host = "127.0.0.1") {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, host, () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close((error) => {
        if (error) reject(error);
        else if (!Number.isInteger(port) || port <= 0) reject(new Error("无法分配空闲端口"));
        else resolve(port);
      });
    });
  });
}

/**
 * 构造官方 DSH CLI 调用（`plugin --profile <name> install` 或任意子命令）。
 * 有桌面 exe 时用 `<exe> --expose-internals <cli> ...` + ELECTRON_RUN_AS_NODE=1
 * （packed app.asar 布局下只有 Electron 的 Node 能读 asar 内 CLI）；
 * 没有 exe 时仅 unpacked 布局可回退到 process.execPath。
 */
export function buildDshCliCommand(options) {
  const cli = options.cliPath ?? resolveDshCli(options.installRoot);
  if (cli === null) throw new Error(`在 DSH 安装目录里找不到 DSH CLI：${options.installRoot}`);
  const desktopExe = options.desktopExe !== undefined ? options.desktopExe : findDesktopExe(options.installRoot);
  const env = { ...(options.baseEnv ?? process.env), DSH_HOME: options.dshHome };
  const cliArgs = options.cliArgs;
  if (desktopExe !== undefined && desktopExe !== null) {
    return {
      command: desktopExe,
      args: ["--expose-internals", cli, ...cliArgs],
      env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
      cli,
      mode: "desktop-exe",
    };
  }
  if (isPackedLayout(options.installRoot)) {
    throw new Error("DSH 安装是 packed（app.asar）布局，但安装目录里找不到桌面端 exe，无法运行官方 CLI");
  }
  return {
    command: options.execPath ?? process.execPath,
    args: [cli, ...cliArgs],
    env,
    cli,
    mode: "node",
  };
}

function killTree(child, platform = process.platform) {
  if (child === null || child === undefined) return;
  const pid = child.pid;
  if (platform === "win32" && Number.isInteger(pid) && pid > 0) {
    try {
      spawnSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      return;
    } catch {
      /* 回退 child.kill */
    }
  }
  try {
    if (typeof child.kill === "function") child.kill("SIGKILL");
  } catch {
    /* best-effort */
  }
  try {
    if (typeof child.kill === "function") child.kill();
  } catch {
    /* best-effort */
  }
}

function spawnCollect(spawnFn, command, args, options, timeoutMs, platform) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnFn(command, args, {
        cwd: options.cwd,
        env: options.env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      reject(error);
      return;
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const append = (chunk, isStdout) => {
      const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      if (isStdout) stdout = (stdout + text).slice(-OUTPUT_LIMIT);
      else stderr = (stderr + text).slice(-OUTPUT_LIMIT);
    };
    if (child.stdout !== null && child.stdout !== undefined) child.stdout.on("data", (chunk) => append(chunk, true));
    if (child.stderr !== null && child.stderr !== undefined) child.stderr.on("data", (chunk) => append(chunk, false));
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            killTree(child, platform);
          }, timeoutMs)
        : null;
    if (timer !== null && typeof timer.unref === "function") timer.unref();
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code, signal) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      resolve({
        code: typeof code === "number" ? code : null,
        signal: typeof signal === "string" ? signal : null,
        stdout,
        stderr,
        timedOut,
      });
    });
  });
}

/**
 * 运行官方 `dsh plugin --profile <webProfile> install`（捕获输出，带超时）。
 * 返回 { code, signal, stdout, stderr, timedOut, command, args, cli, mode }；spawn 失败抛错。
 */
export async function runOfficialInstall(options) {
  const webProfile = options.webProfile ?? "web";
  const timeoutMs = Number.isInteger(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_INSTALL_TIMEOUT_MS;
  const spawnFn = typeof options.spawn === "function" ? options.spawn : nodeSpawn;
  const built = buildDshCliCommand({
    installRoot: options.installRoot,
    dshHome: options.dshHome,
    cliArgs: ["plugin", "--profile", webProfile, "install"],
    desktopExe: options.desktopExe,
    execPath: options.execPath,
    cliPath: options.cliPath,
    baseEnv: options.baseEnv,
  });
  const cwd = options.webProfileDir ?? join(options.dshHome, "profiles", webProfile);
  try {
    const result = await spawnCollect(spawnFn, built.command, built.args, { cwd, env: built.env }, timeoutMs, options.platform ?? process.platform);
    return { ...result, command: built.command, args: built.args, cli: built.cli, mode: built.mode };
  } catch (error) {
    const wrapped = new Error(`无法启动官方 dsh plugin install：${error instanceof Error ? error.message : String(error)}`);
    wrapped.code = "install-spawn-failed";
    wrapped.cause = error;
    throw wrapped;
  }
}

/** 检测网页版服务是否运行中（web-service.json 或 supervisor 文件里 pid 仍存活）。 */
export function detectRunningWebService(options = {}) {
  const dshHome = options.dshHome;
  const alive = typeof options.isPidAlive === "function" ? options.isPidAlive : isPidAlive;
  const stateText = readTextFile(webServiceStatePathFor(dshHome));
  const state = stateText !== null ? parseWebServiceState(stateText) : null;
  if (state !== null && alive(state.pid)) {
    return { running: true, source: "web-service-state", pid: state.pid, origin: state.origin };
  }
  const supervisor = readJsonSafe(webServiceSupervisorPathFor(dshHome));
  if (supervisor !== null && Number.isInteger(supervisor.pid) && alive(supervisor.pid)) {
    return {
      running: true,
      source: "supervisor",
      pid: supervisor.pid,
      origin: typeof supervisor.origin === "string" ? supervisor.origin : null,
    };
  }
  return { running: false, source: null, pid: null, origin: null };
}

function defaultKillPid(pid, platform = process.platform) {
  if (platform === "win32") {
    spawnSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    return;
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    /* ignore */
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    /* ignore */
  }
}

/**
 * 停止网页版服务（仅 web 服务 supervisor/宿主 pid；不碰桌面端），并清理其状态文件。
 * @returns {Promise<{ stopped: boolean, pids: number[] }>}
 */
export async function stopWebService(options = {}) {
  const dshHome = options.dshHome;
  const alive = typeof options.isPidAlive === "function" ? options.isPidAlive : isPidAlive;
  const killPid = typeof options.killPid === "function" ? options.killPid : defaultKillPid;
  const platform = options.platform ?? process.platform;
  const wait = typeof options.wait === "function" ? options.wait : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const timeoutMs = Number.isInteger(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 5000;

  const pids = [];
  const supervisor = readJsonSafe(webServiceSupervisorPathFor(dshHome));
  if (supervisor !== null && Number.isInteger(supervisor.pid) && alive(supervisor.pid)) pids.push(supervisor.pid);
  const stateText = readTextFile(webServiceStatePathFor(dshHome));
  const state = stateText !== null ? parseWebServiceState(stateText) : null;
  if (state !== null && alive(state.pid) && !pids.includes(state.pid)) pids.push(state.pid);

  for (const pid of pids) {
    try {
      killPid(pid, platform);
    } catch {
      /* 继续等待判活结果 */
    }
  }
  const deadline = Date.now() + timeoutMs;
  while (pids.some((pid) => alive(pid)) && Date.now() < deadline) {
    await wait(100);
  }
  const stillAlive = pids.filter((pid) => alive(pid));
  if (stillAlive.length > 0) {
    const error = new Error(`停止网页版服务失败：pid ${stillAlive.join(", ")} 仍然存活`);
    error.code = "stop-service-failed";
    throw error;
  }
  for (const path of [
    webServiceSupervisorPathFor(dshHome),
    webServiceStatePathFor(dshHome),
    webServiceStopPathFor(dshHome),
  ]) {
    rmSync(path, { force: true });
  }
  return { stopped: pids.length > 0, pids };
}

/** 探测前后快照/恢复 tray-bridge/web-service.json，避免覆盖正在运行服务的状态。 */
export function captureWebServiceStateFile(dshHome) {
  const path = webServiceStatePathFor(dshHome);
  try {
    return { path, existed: true, content: readFileSync(path) };
  } catch {
    return { path, existed: false, content: null };
  }
}

export function restoreWebServiceStateFile(snapshot) {
  if (snapshot === null || snapshot === undefined || typeof snapshot.path !== "string") return;
  if (snapshot.existed) {
    try {
      mkdirSync(dirname(snapshot.path), { recursive: true });
      writeFileSync(snapshot.path, snapshot.content);
    } catch {
      /* best-effort */
    }
  } else {
    try {
      rmSync(snapshot.path, { force: true });
    } catch {
      /* best-effort */
    }
  }
}

/**
 * 在临时随机端口启动真实 web 宿主做启动探测。
 * 成功判定：loopback HTTP 就绪且启动日志没有点名任何失败 bundle；基础设施问题不隔离插件。
 * @returns {Promise<{ ok: boolean, ready: boolean, failures: string[], exitCode: number|null, timedOut: boolean, error: string|null, logTail: string, port: number|null }>}
 */
export async function runProbe(options) {
  const installRoot = options.installRoot;
  const dshHome = options.dshHome;
  const webProfile = options.webProfile ?? "web";
  const timeoutMs = Number.isInteger(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_PROBE_TIMEOUT_MS;
  const spawnFn = typeof options.spawn === "function" ? options.spawn : nodeSpawn;
  const probeHttp = typeof options.probeHttp === "function" ? options.probeHttp : probeHttpUrl;
  const wait = typeof options.wait === "function" ? options.wait : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const pickPort = typeof options.pickPort === "function" ? options.pickPort : pickFreePort;
  const kill = typeof options.killTree === "function" ? options.killTree : killTree;
  const platform = options.platform ?? process.platform;

  let port = null;
  try {
    port = await pickPort();
  } catch (error) {
    return {
      ok: false,
      ready: false,
      failures: [],
      exitCode: null,
      timedOut: false,
      error: `无法分配探测端口：${error instanceof Error ? error.message : String(error)}`,
      logTail: "",
      port: null,
    };
  }

  let built;
  try {
    built = buildDshCliCommand({
      installRoot,
      dshHome,
      cliArgs: ["--profile", webProfile, "--no-open", "--host", "127.0.0.1", "--port", String(port)],
      desktopExe: options.desktopExe,
      execPath: options.execPath,
      cliPath: options.cliPath,
      baseEnv: options.baseEnv,
    });
  } catch (error) {
    return {
      ok: false,
      ready: false,
      failures: [],
      exitCode: null,
      timedOut: false,
      error: error instanceof Error ? error.message : String(error),
      logTail: "",
      port,
    };
  }
  const env = {
    ...built.env,
    DSH_TELEMETRY_DISABLED: built.env.DSH_TELEMETRY_DISABLED ?? "1",
  };

  let child;
  try {
    child = spawnFn(built.command, built.args, {
      cwd: options.cwd ?? join(dshHome, "profiles", webProfile),
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (error) {
    return {
      ok: false,
      ready: false,
      failures: [],
      exitCode: null,
      timedOut: false,
      error: `无法启动探测宿主：${error instanceof Error ? error.message : String(error)}`,
      logTail: "",
      port,
    };
  }

  let output = "";
  const append = (chunk) => {
    const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
    output = (output + text).slice(-PROBE_LOG_LIMIT);
  };
  if (child.stdout !== null && child.stdout !== undefined) child.stdout.on("data", append);
  if (child.stderr !== null && child.stderr !== undefined) child.stderr.on("data", append);

  let exited = false;
  let exitCode = null;
  let spawnError = null;
  if (typeof child.once === "function" || typeof child.on === "function") {
    child.on("error", (error) => {
      spawnError = error;
      exited = true;
    });
    child.on("exit", (code) => {
      exited = true;
      exitCode = typeof code === "number" ? code : null;
    });
  }

  const origin = `http://127.0.0.1:${port}/`;
  const deadline = Date.now() + timeoutMs;
  let ready = false;
  let timedOut = false;
  while (true) {
    if (exited) break;
    if (Date.now() >= deadline) {
      timedOut = true;
      break;
    }
    let ok = false;
    try {
      ok = await probeHttp(origin, Math.min(800, Math.max(100, deadline - Date.now())));
    } catch {
      ok = false;
    }
    if (ok) {
      ready = true;
      break;
    }
    if (exited) break;
    await wait(200);
  }

  if (ready) await wait(options.readyGraceMs ?? 150);
  else if (exited) await wait(options.exitGraceMs ?? 100);

  if (!exited) {
    try {
      await kill(child, platform);
    } catch {
      /* best-effort */
    }
    await wait(50);
  }

  const failures = parseBootLogFailures(output);
  const ok = ready && failures.length === 0 && !timedOut && spawnError === null;
  let error = null;
  if (!ok) {
    if (timedOut) error = `探测宿主启动超时（${timeoutMs}ms）`;
    else if (spawnError !== null) error = `探测宿主进程错误：${spawnError instanceof Error ? spawnError.message : String(spawnError)}`;
    else if (exited && !ready) error = `探测宿主提前退出（code ${String(exitCode)}）`;
    else if (!ready) error = "探测宿主未就绪";
    else if (failures.length > 0) error = `启动日志点名失败 bundle：${failures.join(", ")}`;
  }
  return {
    ok,
    ready,
    failures,
    exitCode,
    timedOut,
    error,
    logTail: redactProbeTail(output),
    port,
  };
}
