#!/usr/bin/env node
// ═══════════════════════════════════════════════════════════════════════════════
// dsh-tray-bridge / scripts/web-service.mjs —— 按需网页版服务管理（Windows）
//
//   node scripts/web-service.mjs install [--cwd <dir>] [--port 3080]
//   node scripts/web-service.mjs status | start | stop | restart | open | uninstall
//
// 0.3.0 起是「按需网页版服务」——不再常驻、不再注册登录自启：
//   · 托盘的「在浏览器打开 GUI」在没有活入口时按需拉起一次 web 宿主
//   · install 做的事：写配置 web-service-config.json、生成隐藏启动器
//     web-service-launch.vbs、移除旧版登录自启项（Startup\DSH Web Service.vbs）、
//     立即启动一次并等入口就绪（web-service.json 由 web profile 宿主插件写）
//   · service/supervisor.mjs 只是一次性 launcher：宿主退出后它就退出，不自动重启
//   · 显式退出走 web 宿主插件（设置页「退出网页版服务」/ 更新握手停服），
//     这里的 stop 保留为兜底（taskkill 监督器 + 宿主）
//
// 与桌面版不互斥：这个服务是独立的 `dsh --profile web` 宿主，桌面版照常运行。
// ═══════════════════════════════════════════════════════════════════════════════

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import {
  buildWebServiceWmiScript,
  processCommandMatches,
  runPowerShellEncoded,
} from "../bridge/web-service-control.js";
import {
  isPidAlive,
  parseWebServiceState,
  probeHttpUrl,
  resolveDshHomeFromEnv,
  trayBridgeDirFor,
  webServiceConfigPathFor,
  webServiceLauncherPathFor,
  webServiceLogPathFor,
  webServiceStatePathFor,
  webServiceStopPathFor,
  webServiceSupervisorPathFor,
} from "../bridge/web-service-state.js";
import { resolveInstallRoot as detectInstallRoot } from "../lib/installer.js";
import { resolveDshCli } from "../service/supervisor-lib.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = dirname(HERE);
const SUPERVISOR_SCRIPT = join(REPO, "service", "supervisor.mjs");
const SUPERVISOR_MARKER = "supervisor.mjs";
const HOST_MARKER = "--profile web";
const HOST = "127.0.0.1";

const dshHome = () => resolveDshHomeFromEnv();
const storageDir = () => trayBridgeDirFor(dshHome());
const configPath = () => webServiceConfigPathFor(dshHome());
const launcherPath = () => webServiceLauncherPathFor(dshHome());
const supervisorFilePath = () => webServiceSupervisorPathFor(dshHome());
const logPath = () => webServiceLogPathFor(dshHome());
const stopRequestPath = () => webServiceStopPathFor(dshHome());

function startupEntryPath() {
  const appData = process.env.APPDATA ?? join(homedir(), "AppData", "Roaming");
  return join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Startup", "DSH Web Service.vbs");
}

function readJson(path) {
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function readConfig() {
  const config = readJson(configPath());
  if (config === null) throw new Error("网页版服务还没安装（找不到 " + configPath() + "）");
  return config;
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function run(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8", windowsHide: true });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function runChecked(command, args, label) {
  const result = run(command, args);
  if (result.status !== 0) {
    throw new Error(`${label}失败（${result.status}）：${(result.stderr || result.stdout).trim()}`);
  }
  return result;
}

async function probe(origin) {
  return probeHttpUrl(origin, 1500);
}

async function readLiveState() {
  let raw;
  try {
    raw = readFileSync(webServiceStatePathFor(dshHome()), "utf8");
  } catch {
    return null;
  }
  const state = parseWebServiceState(raw);
  if (state === null || !isPidAlive(state.pid)) return null;
  if (!(await probe(state.origin))) return null;
  return state;
}

function startupEntryRegistered() {
  return existsSync(startupEntryPath());
}

function tailLog(bytes = 1200) {
  try {
    const text = readFileSync(logPath(), "utf8");
    return text.slice(-bytes).trim();
  } catch {
    return "";
  }
}

async function waitForReady(timeoutMs = 70_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await readLiveState();
    if (state !== null) return state;
    await sleep(500);
  }
  const tail = tailLog();
  throw new Error("等待网页版服务就绪超时。" + (tail ? "\n--- web-service.log 尾部 ---\n" + tail : ""));
}

/**
 * 已有 launcher 是否真的在运行（决定 startSupervisor 是否跳过启动）：
 *   记录缺失/pid 非法/已不存活 → false；
 *   身份校验 true → true（已运行，保留旧行为）；
 *   身份校验 false（PID 已被无关进程复用）→ false（视为陈旧，继续启动新 launcher）；
 *   身份校验 null/undefined/抛出（查询不可用）→ true（保守按已运行处理，维持旧行为）。
 */
export function supervisorAlreadyRunning({
  supervisor = null,
  isAlive = isPidAlive,
  verifyProcess = processCommandMatches,
} = {}) {
  if (
    supervisor === null ||
    supervisor === undefined ||
    !Number.isInteger(supervisor.pid) ||
    supervisor.pid <= 0 ||
    !isAlive(supervisor.pid)
  ) {
    return false;
  }
  let verdict;
  try {
    verdict = verifyProcess(supervisor.pid, SUPERVISOR_MARKER);
  } catch {
    verdict = null;
  }
  return verdict !== false;
}

/**
 * 拉起网页版 launcher 的唯一正确姿势：经 WMI Win32_Process.Create 让 WMI 提供程序
 * 代为创建 wscript 启动器。
 *
 * 为什么不能用普通 spawn：DSH 的工具命令跑在 Windows Job（KILL_ON_JOB_CLOSE）里，
 * 后代进程会继承这个 Job，DSH 正常退出/重启时会被连带终止。
 * WMI 创建的子进程不属于调用方 Job（用当前用户令牌），可跨 DSH 重启存活。
 *
 * 已有存活且身份匹配的 supervisor 时返回 false（已运行，cmdInstall 据此报错）；
 * PID 被无关进程复用（身份校验 false）时视为陈旧，继续经 WMI 启动新 launcher。
 * options 可注入 dshHome / isAlive / verifyProcess / runPowerShell 以便单测。
 */
export function startSupervisor(options = {}) {
  const home = typeof options.dshHome === "string" && options.dshHome.length > 0 ? options.dshHome : dshHome();
  const launcher = webServiceLauncherPathFor(home);
  if (!existsSync(launcher)) throw new Error("缺少启动器 " + launcher + "，请先 install");
  const supervisor = readJson(webServiceSupervisorPathFor(home));
  if (
    supervisorAlreadyRunning({
      supervisor,
      isAlive: options.isAlive,
      verifyProcess: options.verifyProcess,
    })
  ) {
    return false;
  }
  // 清掉上一次更新握手遗留的停服请求，避免新宿主一启动就退出。
  try {
    rmSync(webServiceStopPathFor(home), { force: true });
  } catch {
    /* best-effort */
  }
  const execute = typeof options.runPowerShell === "function" ? options.runPowerShell : runPowerShellEncoded;
  const result = execute(buildWebServiceWmiScript(launcher));
  if (result == null || result.status !== 0) {
    const detail = String(result?.stderr || result?.stdout || `powershell exit ${String(result?.status)}`).trim();
    throw new Error("WMI 启动 launcher 失败：" + detail);
  }
  return true;
}

/**
 * 规划 stopSupervisor 的停止动作（纯函数，可注入判活/身份校验）：
 *   候选顺序 supervisor.json（marker "supervisor.mjs"）→ web-service.json（marker "--profile web"）。
 *   不按 pid 预去重：每个存活候选都用各自 marker 校验，再按 pid 首次出现顺序聚合（返回的 pid 不重复）：
 *   - verified：该 pid 任一候选 verdict===true（身份匹配）→ 应 taskkill；
 *   - unverifiable：否则任一候选为 null/undefined/抛出等不可判定值 → 不杀、不清理并报错；
 *   - stale：否则全部候选均明确 false（PID 已被无关进程复用）→ 不杀，仅清理陈旧状态文件。
 * 不存活/缺省/非法 pid 不参与校验，也不进入任何列表（其状态文件按陈旧文件清理）。
 */
export function planSupervisorStop({
  supervisor = null,
  state = null,
  isAlive = isPidAlive,
  verifyProcess = processCommandMatches,
} = {}) {
  const candidates = [
    { pid: supervisor !== null && supervisor !== undefined ? supervisor.pid : null, marker: SUPERVISOR_MARKER },
    { pid: state !== null && state !== undefined ? state.pid : null, marker: HOST_MARKER },
  ];
  const order = [];
  const outcomeByPid = new Map();
  for (const { pid, marker } of candidates) {
    if (!Number.isInteger(pid) || pid <= 0 || !isAlive(pid)) continue;
    let verdict;
    try {
      verdict = verifyProcess(pid, marker);
    } catch {
      verdict = null;
    }
    if (!outcomeByPid.has(pid)) order.push(pid);
    const previous = outcomeByPid.get(pid);
    let outcome;
    if (previous === "verified" || verdict === true) outcome = "verified";
    else if (previous === "unverifiable") outcome = "unverifiable"; // 已有不可判定候选；后续仅 true 可提升
    else if (verdict === false) outcome = "stale";
    else outcome = "unverifiable"; // null/undefined 及其它不可判定值 → 保守视为不可校验
    outcomeByPid.set(pid, outcome);
  }
  const verified = [];
  const stale = [];
  const unverifiable = [];
  for (const pid of order) {
    const outcome = outcomeByPid.get(pid);
    if (outcome === "verified") verified.push(pid);
    else if (outcome === "unverifiable") unverifiable.push(pid);
    else stale.push(pid);
  }
  return { verified, stale, unverifiable };
}

/**
 * 停止网页版服务：只 taskkill 身份校验通过的 pid；PID 复用（false）不杀但清理陈旧状态文件；
 * 身份查询不可用（null/undefined）时不杀、不清理状态文件并抛错（与 web-profile-compat stopWebService 一致）。
 * options 可注入 dshHome / isAlive / verifyProcess / killPid 以便单测。
 */
export function stopSupervisor(options = {}) {
  const home = typeof options.dshHome === "string" && options.dshHome.length > 0 ? options.dshHome : dshHome();
  const supervisorFile = webServiceSupervisorPathFor(home);
  const stateFile = webServiceStatePathFor(home);
  const stopFile = webServiceStopPathFor(home);
  const plan = planSupervisorStop({
    supervisor: readJson(supervisorFile),
    state: readJson(stateFile),
    isAlive: options.isAlive,
    verifyProcess: options.verifyProcess,
  });
  if (plan.unverifiable.length > 0) {
    throw new Error(`无法校验网页版服务进程身份（pid ${plan.unverifiable.join(", ")}），未执行停止，也不清理状态文件`);
  }
  const killPid = typeof options.killPid === "function"
    ? options.killPid
    : (pid) => run("taskkill.exe", ["/PID", String(pid), "/T", "/F"]);
  for (const pid of plan.verified) {
    try {
      killPid(pid);
    } catch {
      /* 终止失败仍继续清理状态文件（与旧行为一致） */
    }
  }
  for (const path of [supervisorFile, stateFile, stopFile]) {
    try {
      rmSync(path, { force: true });
    } catch {
      /* best-effort */
    }
  }
}

function vbsString(text) {
  return '"' + String(text).replaceAll('"', '""') + '"';
}

/**
 * 生成 VBS 启动器文件内容：UTF-16 LE + BOM（FF FE）。
 * Windows Script Host 不识别无 BOM 的 UTF-8，非 ASCII 路径（中文用户名/目录）会乱码静默失败。
 */
export function encodeVbsLauncher(text) {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(String(text), "utf16le")]);
}

function launchCommandLine(configPathValue) {
  const parts = [process.execPath, SUPERVISOR_SCRIPT, "--config", configPathValue].map(
    (part) => '"' + part.replaceAll('"', '""') + '"',
  );
  return parts.join(" ");
}

function resolveInstallRoot() {
  const root = detectInstallRoot(process.env);
  if (root === null) {
    throw new Error("找不到 DSH 安装目录：需要 DSH_NODE_EXECUTABLE 或 DSH_INSTALL_DIR（请在 DSH 的 shell 里运行）");
  }
  return root;
}

async function portInUse(port) {
  return probeHttpUrl(`http://${HOST}:${port}/`, 1500);
}

function printStatus(state, config) {
  const supervisor = readJson(supervisorFilePath());
  const supervisorAlive = supervisor !== null && isPidAlive(supervisor.pid);
  const startup = startupEntryRegistered();
  console.log(`网页版服务（按需）：${state !== null ? "运行中" : "未运行"}`);
  const address = state !== null
    ? `${state.origin}/`
    : config !== null ? `http://${config.host}:${config.port}/` : "(未安装)";
  console.log(`  地址：${address}`);
  if (state !== null) {
    console.log(`  网页宿主 pid：${state.pid}`);
  }
  console.log(`  launcher pid：${supervisor !== null && supervisorAlive ? supervisor.pid : "(未运行)"}`);
  console.log(`  登录自启：${startup ? "已注册（旧版残留：" + startupEntryPath() + "）" : "未注册（按需启动）"}`);
  console.log(`  配置文件：${configPath()}`);
  console.log(`  日志：${logPath()}`);
  console.log(`  桌面版互斥：否（桌面版可与本服务同时运行）`);
}

export async function cmdInstall(options, deps = {}) {
  const d = {
    resolveInstallRoot,
    resolveDshCli,
    readLiveState,
    portInUse,
    stopSupervisor,
    waitForPortFree,
    startSupervisor,
    waitForReady,
    printStatus,
    storageDir,
    configPath,
    launcherPath,
    startupEntryPath,
    mkdirSync,
    writeFileSync,
    rmSync,
    existsSync,
    log: console.log,
    ...deps,
  };
  const installRoot = d.resolveInstallRoot();
  if (d.resolveDshCli(installRoot) === null) {
    throw new Error("在安装目录里找不到 DSH CLI（resources/app 或 app.asar 都可能）");
  }
  const cwd = isAbsolute(options.cwd) ? options.cwd : resolve(options.cwd);
  if (!d.existsSync(cwd)) throw new Error("--cwd 目录不存在：" + cwd);
  const port = Number(options.port);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error("--port 不合法");

  // 已有存活实例：先停旧实例并等旧端口释放，再覆盖配置；否则旧宿主仍占着端口/旧配置，
  // 新配置写下去也不会生效，最终却误报安装成功。
  const live = await d.readLiveState();
  if (live !== null) {
    d.stopSupervisor();
    let livePort = 0;
    try {
      livePort = Number(new URL(live.origin).port) || 0;
    } catch {
      livePort = 0;
    }
    if (livePort > 0 && !(await d.waitForPortFree(livePort))) {
      throw new Error(`旧网页版服务端口 ${livePort} 仍被占用，无法重装`);
    }
  }
  if (await d.portInUse(port)) {
    throw new Error(`端口 ${port} 已被其它进程占用；请先停掉它或换 --port`);
  }
  d.mkdirSync(d.storageDir(), { recursive: true });
  const config = {
    version: 1,
    dshHome: dshHome(),
    installRoot,
    cwd,
    host: HOST,
    port,
    createdAt: new Date().toISOString(),
  };
  d.writeFileSync(d.configPath(), JSON.stringify(config, null, 2) + "\n", { encoding: "utf8" });

  const commandLine = launchCommandLine(d.configPath());
  const vbs = [
    "' dsh-tray-bridge on-demand web launcher (generated by scripts/web-service.mjs)",
    'Set sh = CreateObject("WScript.Shell")',
    `sh.Run ${vbsString(commandLine)}, 0, False`,
    "",
  ].join("\r\n");
  d.writeFileSync(d.launcherPath(), encodeVbsLauncher(vbs));

  // 按需服务：不再写登录自启；清掉旧版遗留的 Startup 项。
  if (d.existsSync(d.startupEntryPath())) {
    d.rmSync(d.startupEntryPath(), { force: true });
    d.log("已移除旧的登录自启：" + d.startupEntryPath());
  } else {
    d.log("未注册登录自启（按需由托盘启动）");
  }
  d.log("配置：" + d.configPath());
  if (d.startSupervisor() === false) {
    throw new Error("启动器已在运行，无法启动新实例");
  }
  const state = await d.waitForReady();
  d.printStatus(state, config);
}

async function cmdStatus() {
  const config = readJson(configPath());
  if (config === null) {
    console.log("网页版服务：未安装");
    return;
  }
  const state = await readLiveState();
  printStatus(state, config);
  if (state === null) {
    const tail = tailLog(600);
    if (tail) console.log("--- web-service.log 尾部 ---\n" + tail);
  }
}

async function cmdStart() {
  const config = readConfig();
  const existing = await readLiveState();
  if (existing !== null) {
    printStatus(existing, config);
    return;
  }
  if (await portInUse(config.port)) throw new Error(`端口 ${config.port} 被占用，不能启动`);
  startSupervisor();
  const state = await waitForReady();
  printStatus(state, config);
}

function cmdStop() {
  stopSupervisor();
  console.log("网页版服务已停止");
}

async function waitForPortFree(port, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await portInUse(port))) return true;
    await sleep(200);
  }
  return false;
}

async function cmdRestart() {
  const config = readConfig();
  stopSupervisor();
  if (!(await waitForPortFree(config.port))) throw new Error(`端口 ${config.port} 仍被占用，无法重启`);
  await cmdStart();
}

export function browserOpenSpec(url) {
  return { file: "rundll32.exe", args: ["url.dll,FileProtocolHandler", url] };
}

export async function cmdOpen(deps = {}) {
  const readLive = typeof deps.readLiveState === "function" ? deps.readLiveState : readLiveState;
  const spawnFn = typeof deps.spawn === "function" ? deps.spawn : spawn;
  const state = await readLive();
  if (state === null) throw new Error("网页版服务未运行；先运行 start");
  const spec = browserOpenSpec(state.entryUrl);
  spawnFn(spec.file, spec.args, { detached: true, stdio: "ignore", windowsHide: true }).unref();
  (deps.log ?? console.log)("已在默认浏览器打开网页版：" + state.origin + "/");
}

function cmdUninstall() {
  stopSupervisor();
  for (const path of [configPath(), launcherPath(), startupEntryPath(), stopRequestPath()]) {
    try {
      rmSync(path, { force: true });
    } catch {
      /* best-effort */
    }
  }
  console.log("网页版服务已卸载（已停止并删除登录自启/配置/启动器；日志保留在 " + logPath() + "）");
}

async function main() {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      cwd: { type: "string" },
      port: { type: "string", default: "3080" },
    },
  });
  const command = positionals[0] ?? "status";
  switch (command) {
    case "install":
      await cmdInstall({ cwd: values.cwd ?? process.cwd(), port: values.port });
      break;
    case "status":
      await cmdStatus();
      break;
    case "start":
      await cmdStart();
      break;
    case "stop":
      cmdStop();
      break;
    case "restart":
      await cmdRestart();
      break;
    case "open":
      await cmdOpen();
      break;
    case "uninstall":
      cmdUninstall();
      break;
    default:
      throw new Error(`未知子命令 ${command}（可用：install/status/start/stop/restart/open/uninstall）`);
  }
}

const isDirectRun =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();
if (isDirectRun) {
  main().catch((error) => {
    console.error("dsh-web-service: " + (error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  });
}
