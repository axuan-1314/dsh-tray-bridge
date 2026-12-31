#!/usr/bin/env node
// ═══════════════════════════════════════════════════════════════════════════════
// dsh-tray-bridge / service/supervisor.mjs —— 按需网页版服务的一次性 launcher
//
// 用法（由 scripts/web-service.mjs 生成配置并经 WMI/wscript 拉起）：
//   node service/supervisor.mjs --config <DSH_HOME>/tray-bridge/web-service-config.json
//
// 行为（0.3.0 起不再是常驻监督器）：
//   · spawn `DeepSeek Harness.exe <dsh cli> --profile web --no-open --host 127.0.0.1 --port 3080`
//   · 只把 stdout/stderr 打到 <DSH_HOME>/tray-bridge/web-service.log（token 打码，256KB 封顶）
//   · 入口状态 web-service.json 由 web profile 的 dsh-tray-bridge 宿主插件监听官方
//     webserver/entry-url 事件写入；这里不解析 stdout、不猜入口
//   · 子进程退出（用户显式退出 / 可选闲时退出 / 崩溃）后本 launcher 直接退出：
//     不自动重启、不复活；下次由托盘「在浏览器打开 GUI」按需拉起
//   · 单实例：<DSH_HOME>/tray-bridge/web-service-supervisor.json 记自己的 pid
//
// 与桌面版的关系：无互斥。桌面版可以同时运行，二者共用同一个 DSH_HOME
// （会话、settings.yaml、凭据）。只用 Node 内置模块，不 import electron。
// ═══════════════════════════════════════════════════════════════════════════════

import { spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { processCommandMatches } from "../bridge/web-service-control.js";
import {
  isLoopbackHostname,
  isPidAlive,
  resolveDshHomeFromEnv,
  webServiceLogPathFor,
  webServiceStatePathFor,
} from "../bridge/web-service-state.js";
import { findDesktopExe } from "../lib/installer.js";
import { redactWebEntryLine, resolveDshCli } from "./supervisor-lib.mjs";

const LOG_MAX_BYTES = 256 * 1024;
const SUPERVISOR_MARKER = "supervisor.mjs";

function readJson(path) {
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function atomicWriteJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temp, JSON.stringify(value, null, 2), { encoding: "utf8", mode: 0o600 });
  try {
    renameSync(temp, path);
  } catch (error) {
    try {
      rmSync(temp, { force: true });
    } catch {
      /* best-effort */
    }
    throw error;
  }
}

export function createLog(logPath) {
  function append(level, message) {
    try {
      if (existsSync(logPath) && statSync(logPath).size > LOG_MAX_BYTES) {
        const previous = readFileSync(logPath);
        const tail = previous.subarray(previous.length - Math.floor(LOG_MAX_BYTES / 2));
        writeFileSync(logPath, Buffer.concat([Buffer.from("-- log truncated --\n"), tail]));
      }
      appendFileSync(
        logPath,
        `[${new Date().toISOString()}] [${level}] ${redactWebEntryLine(String(message))}\n`,
      );
    } catch {
      /* 日志永不拖垮 launcher */
    }
  }
  return {
    info: (message) => append("info", message),
    warn: (message) => append("warn", message),
    error: (message) => append("error", message),
  };
}

export function loadConfig(argv) {
  const { values } = parseArgs({ args: argv, options: { config: { type: "string" } } });
  if (typeof values.config !== "string" || values.config.length === 0) {
    throw new Error("usage: node service/supervisor.mjs --config <web-service-config.json>");
  }
  const config = JSON.parse(readFileSync(values.config, "utf8"));
  for (const key of ["dshHome", "installRoot", "cwd", "host"]) {
    if (typeof config[key] !== "string" || config[key].length === 0) throw new Error(`config.${key} missing`);
  }
  for (const key of ["dshHome", "installRoot", "cwd"]) {
    if (!isAbsolute(config[key])) throw new Error(`config.${key} must be absolute`);
  }
  if (!Number.isInteger(config.port) || config.port <= 0 || config.port > 65535) throw new Error("config.port invalid");
  if (!isLoopbackHostname(config.host)) throw new Error("config.host must be a loopback literal");
  return config;
}

/**
 * 判断 web-service-supervisor.json 记录的 previous launcher 是否仍在运行（纯函数，可注入判活/身份校验）：
 *   "none"    = 没有记录 / pid 非法 / 就是自己；
 *   "dead"    = pid 已不存活；
 *   "stale"   = pid 存活但命令行不匹配 supervisor.mjs（PID 被无关进程复用）→ 记陈旧日志并继续启动；
 *   "running" = pid 存活且身份匹配；查询不可用（null/undefined/抛出）也保守按已运行处理，避免双实例。
 */
export function previousLauncherState({
  previous = null,
  selfPid = process.pid,
  isAlive = isPidAlive,
  verifyProcess = processCommandMatches,
} = {}) {
  if (
    previous === null ||
    previous === undefined ||
    !Number.isInteger(previous.pid) ||
    previous.pid <= 0
  ) {
    return "none";
  }
  if (previous.pid === selfPid) return "none";
  if (!isAlive(previous.pid)) return "dead";
  let verdict;
  try {
    verdict = verifyProcess(previous.pid, SUPERVISOR_MARKER);
  } catch {
    verdict = null;
  }
  if (verdict === false) return "stale";
  return "running";
}

function main() {
  const config = loadConfig(process.argv.slice(2));
  const statePath = webServiceStatePathFor(config.dshHome);
  const storageDir = dirname(statePath);
  mkdirSync(storageDir, { recursive: true });
  const log = createLog(webServiceLogPathFor(config.dshHome));
  const supervisorFile = join(storageDir, "web-service-supervisor.json");
  const origin = `http://${config.host}:${config.port}`;

  const previous = readJson(supervisorFile);
  const previousState = previousLauncherState({
    previous,
    selfPid: process.pid,
    isAlive: isPidAlive,
    verifyProcess: processCommandMatches,
  });
  if (previousState === "running") {
    log.info(`another web launcher is already running (pid ${previous.pid}); exiting`);
    process.exit(0);
  }
  if (previousState === "stale") {
    log.warn(`stale web launcher pid ${previous.pid} does not match ${SUPERVISOR_MARKER}; continuing startup`);
  }
  atomicWriteJson(supervisorFile, {
    version: 1,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    dshHome: config.dshHome,
    origin,
  });

  let child = null;
  let shuttingDown = false;

  function removeOwnState(pid) {
    try {
      const state = readJson(statePath);
      if (state !== null && state.pid === pid) rmSync(statePath, { force: true });
    } catch {
      /* best-effort */
    }
  }

  function cleanupFiles() {
    try {
      const own = readJson(supervisorFile);
      if (own !== null && own.pid === process.pid) rmSync(supervisorFile, { force: true });
    } catch {
      /* best-effort */
    }
    if (child !== null && Number.isInteger(child.pid)) removeOwnState(child.pid);
  }

  function bufferLines(stream, isStdout) {
    stream.setEncoding("utf8");
    let buffer = "";
    stream.on("data", (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, "");
        buffer = buffer.slice(index + 1);
        const text = line.length > 1000 ? line.slice(0, 1000) + " …" : line;
        if (text.trim().length > 0) log.info(`${isStdout ? "stdout" : "stderr"}: ${text}`);
      }
      if (buffer.length > 64 * 1024) buffer = buffer.slice(-16 * 1024);
    });
    stream.on("end", () => {
      if (buffer.length > 0) {
        const text = buffer.length > 1000 ? buffer.slice(0, 1000) + " …" : buffer;
        if (text.trim().length > 0) log.info(`${isStdout ? "stdout" : "stderr"}: ${text}`);
      }
      buffer = "";
    });
  }

  let cli = null;
  try {
    cli = resolveDshCli(config.installRoot);
  } catch {
    cli = null;
  }
  const exe = findDesktopExe(config.installRoot);
  if (cli === null || exe === undefined) {
    log.error(`cannot locate DSH install under ${config.installRoot} (cli=${String(cli)}, exe=${String(exe)})`);
    cleanupFiles();
    process.exitCode = 1;
    return;
  }

  const startedIso = new Date().toISOString();
  let proc;
  try {
    proc = spawn(
      exe,
      ["--expose-internals", cli, "--profile", "web", "--no-open", "--host", config.host, "--port", String(config.port)],
      {
        cwd: config.cwd,
        env: {
          ...process.env,
          DSH_HOME: config.dshHome,
          ELECTRON_RUN_AS_NODE: "1",
          DSH_WEB_SERVICE_SUPERVISOR_PID: String(process.pid),
        },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );
  } catch (error) {
    log.error(`spawn failed: ${error instanceof Error ? error.message : String(error)}`);
    cleanupFiles();
    process.exitCode = 1;
    return;
  }
  child = proc;
  log.info(`launched dsh web (pid ${proc.pid ?? "?"}) cli=${cli}`);

  if (proc.stdout !== null) bufferLines(proc.stdout, true);
  if (proc.stderr !== null) bufferLines(proc.stderr, false);
  proc.on("error", (error) => {
    log.error(`dsh web process error: ${error instanceof Error ? error.message : String(error)}`);
  });
  proc.once("close", (code, signal) => {
    const lived = Date.now() - Date.parse(startedIso);
    log.warn(`dsh web closed (pid ${proc.pid ?? "?"}, code ${String(code)}, signal ${String(signal)}, lived ${lived}ms)`);
    removeOwnState(proc.pid);
    cleanupFiles();
    process.exit(typeof code === "number" ? code : 1);
  });

  function stop(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info(`web launcher stopping (${signal})`);
    if (child !== null && child.exitCode === null) {
      try {
        child.kill();
      } catch {
        /* best-effort */
      }
    }
    cleanupFiles();
    setTimeout(() => process.exit(0), 300).unref();
    if (child === null) process.exit(0);
  }
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("exit", cleanupFiles);
  process.on("uncaughtException", (error) => {
    log.error(`uncaughtException: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  });
  process.on("unhandledRejection", (reason) => {
    log.error(`unhandledRejection: ${reason instanceof Error ? reason.stack ?? reason.message : String(reason)}`);
  });

  log.info(`web launcher started (pid ${process.pid}) origin=${origin} dshHome=${config.dshHome}`);
}

/** 启动期故障（配置缺失/非法）也要落盘：WMI/wscript 隐藏拉起时 stderr 无人可见。 */
function fallbackLogPath() {
  try {
    const { values } = parseArgs({ args: process.argv.slice(2), options: { config: { type: "string" } } });
    if (typeof values.config === "string") {
      const raw = JSON.parse(readFileSync(values.config, "utf8"));
      if (typeof raw?.dshHome === "string" && raw.dshHome.length > 0) return webServiceLogPathFor(raw.dshHome);
    }
  } catch {
    /* 配置不可读：退回环境变量口径 */
  }
  return webServiceLogPathFor(resolveDshHomeFromEnv());
}

// ── CLI 入口（被 spawn 时）。import 模块做测试不会触发 main / 写日志。 ──────────
const HERE = fileURLToPath(import.meta.url);
const invoked = process.argv[1] ? resolve(process.argv[1]).toLowerCase() : "";
if (invoked !== "" && invoked === resolve(HERE).toLowerCase()) {
  try {
    main();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`dsh-web-launcher: ${message}`);
    try {
      const logPath = fallbackLogPath();
      mkdirSync(dirname(logPath), { recursive: true });
      createLog(logPath).error(`startup failed: ${message}`);
    } catch {
      /* 日志不可写不掩盖原始错误 */
    }
    process.exitCode = 1;
  }
}
