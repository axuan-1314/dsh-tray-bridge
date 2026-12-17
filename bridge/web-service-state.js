// ═══════════════════════════════════════════════════════════════════════════════
// dsh-tray-bridge / bridge/web-service-state.js —— 按需网页服务的入口/控制文件（无 electron 依赖）
//
// 按需网页版服务（`dsh --profile web`，由脚本一次性拉起，与桌面版无关）就绪后，
// 由 web profile 里的宿主插件监听官方 webserver/entry-url 事件写：
//   <DSH_HOME>/tray-bridge/web-service.json
//   { version, origin, entryUrl, host, port, pid, supervisorPid?, startedAt, updatedAt }
//
// 壳内 bridge 的「在浏览器打开 GUI」：入口有效（pid 活 + HTTP 探活）→ 直接打开；
// 没有就按需拉起服务再打开；启动失败 → 回退桌面宿主 shell-bridge.json 的 guiUrl。
// 更新握手用 web-service-stop.json 请求宿主优雅退出（见 web-service-control.js）。
// 文件名与 service/、scripts/、lib/web-service-host.js 的读写方必须一致（测试固定校验）。
// ═══════════════════════════════════════════════════════════════════════════════

import { get as httpGet } from "node:http";
import { get as httpsGet } from "node:https";
import { homedir } from "node:os";
import { join } from "node:path";

/** 网页服务的入口状态文件名（落在 <DSH_HOME>/tray-bridge/ 下）。 */
export const WEB_SERVICE_STATE_FILE = "web-service.json";
/** 更新握手用的优雅停服请求文件名（壳内 bridge 写，web 宿主插件读并删除）。 */
export const WEB_SERVICE_STOP_FILE = "web-service-stop.json";
/** 一次性 launcher 的 pid 文件（scripts/web-service.mjs / service/supervisor.mjs 读写）。 */
export const WEB_SERVICE_SUPERVISOR_FILE = "web-service-supervisor.json";
/** 一次性 launcher 的隐藏启动器（WMI wscript 拉起用）。 */
export const WEB_SERVICE_LAUNCHER_FILE = "web-service-launch.vbs";
/** 管理脚本的配置（dshHome/installRoot/cwd/host/port）。 */
export const WEB_SERVICE_CONFIG_FILE = "web-service-config.json";
/** 网页版 launcher / 宿主的日志文件名。 */
export const WEB_SERVICE_LOG_FILE = "web-service.log";

/** DSH 家目录：优先 `$DSH_HOME`（宿主同款优先级），缺省 `~/.dsh`。 */
export function resolveDshHomeFromEnv(env = process.env) {
  const value = env?.DSH_HOME;
  if (typeof value === "string" && value.trim() !== "") return value.trim();
  return join(homedir(), ".dsh");
}

/** 兼容旧路径函数签名：传 user home 时落到 `<home>/.dsh`，省略/空串用环境变量。 */
export function resolveHomeDir(home) {
  return typeof home === "string" && home.length > 0 ? join(home, ".dsh") : resolveDshHomeFromEnv();
}

export function trayBridgeDirFor(dshHome) {
  return join(dshHome, "tray-bridge");
}

/** 给定 DSH 家目录的绝对路径（supervisor / 管理脚本用）。 */
export function webServiceStatePathFor(dshHome) {
  return join(trayBridgeDirFor(dshHome), WEB_SERVICE_STATE_FILE);
}

/** 默认路径：<DSH_HOME>/tray-bridge/web-service.json（与 shellStatePath 同口径）。 */
export function webServiceStatePath(home) {
  return join(resolveHomeDir(home), "tray-bridge", WEB_SERVICE_STATE_FILE);
}

/** 更新握手停服请求文件的绝对路径（给定 DSH_HOME）。 */
export function webServiceStopPathFor(dshHome) {
  return join(trayBridgeDirFor(dshHome), WEB_SERVICE_STOP_FILE);
}

export function webServiceLogPathFor(dshHome) {
  return join(trayBridgeDirFor(dshHome), WEB_SERVICE_LOG_FILE);
}

export function webServiceSupervisorPathFor(dshHome) {
  return join(trayBridgeDirFor(dshHome), WEB_SERVICE_SUPERVISOR_FILE);
}

/** 默认路径：<DSH_HOME>/tray-bridge/web-service-supervisor.json（与 webServiceStatePath 同口径）。 */
export function webServiceSupervisorPath(home) {
  return join(resolveHomeDir(home), "tray-bridge", WEB_SERVICE_SUPERVISOR_FILE);
}

export function webServiceLauncherPathFor(dshHome) {
  return join(trayBridgeDirFor(dshHome), WEB_SERVICE_LAUNCHER_FILE);
}

export function webServiceConfigPathFor(dshHome) {
  return join(trayBridgeDirFor(dshHome), WEB_SERVICE_CONFIG_FILE);
}

/** 解析停服请求文件文本：只认对象，force 仅严格 true 才为 true；坏输入返回 null。 */
export function parseWebServiceStopRequest(text) {
  if (typeof text !== "string" || text.length === 0) return null;
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  return { force: value.force === true };
}

export function isLoopbackHostname(hostname) {
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]" || hostname === "::1";
}

/** HTTP 探活（不走 WHATWG fetch，避免 6000/10080 等禁用端口直接拒绝）。收到 HTTP 响应头即 true；永不 reject。 */
export function probeHttpUrl(value, timeoutMs = 1500) {
  return new Promise((resolve) => {
    let url;
    try {
      url = new URL(value);
      if (url.protocol !== "http:" && url.protocol !== "https:") return resolve(false);
    } catch {
      return resolve(false);
    }
    const getter = url.protocol === "https:" ? httpsGet : httpGet;
    let settled = false;
    let timer = null;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      resolve(ok);
    };
    let req;
    try {
      req = getter(url, { timeout: timeoutMs }, (res) => {
        res.resume();
        finish(true);
      });
    } catch {
      finish(false);
      return;
    }
    timer = setTimeout(() => {
      try {
        req.destroy();
      } catch {
        /* ignore */
      }
      finish(false);
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
    req.on("timeout", () => {
      try {
        req.destroy();
      } catch {
        /* ignore */
      }
      finish(false);
    });
    req.on("error", () => finish(false));
  });
}

/** process.kill(pid, 0) 判活：ESRCH → 死；EPERM → 活（同用户几乎不出现，按活算）。 */
export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error !== null && typeof error === "object" && error.code === "EPERM";
  }
}

function parseHttpUrl(value) {
  if (typeof value !== "string" || value.length === 0) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (!isLoopbackHostname(url.hostname)) return null;
    return url;
  } catch {
    return null;
  }
}

/**
 * 解析并校验网页版服务的入口状态。返回 null 表示不可用（坏 JSON / 非回环 /
 * origin 与 entryUrl 不同源 / pid 非法）。不抛异常。
 */
export function parseWebServiceState(text) {
  if (typeof text !== "string" || text.length === 0) return null;
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const originUrl = parseHttpUrl(value.origin);
  const entryUrl = parseHttpUrl(value.entryUrl);
  if (originUrl === null || entryUrl === null) return null;
  if (originUrl.origin !== entryUrl.origin) return null;
  if (!Number.isInteger(value.pid) || value.pid <= 0) return null;
  return { origin: originUrl.origin, entryUrl: entryUrl.href, pid: value.pid };
}

/**
 * 选浏览器要打开的入口：网页版服务入口优先，其次桌面宿主。
 * 两者都没有返回 null（由调用方给出不可用提示）。
 */
export function chooseWebEntry(webService, desktop) {
  if (webService !== null && typeof webService?.entryUrl === "string" && webService.entryUrl.length > 0) {
    return { kind: "web-service", url: webService.entryUrl, origin: webService.origin };
  }
  if (desktop !== null && typeof desktop?.guiUrl === "string" && desktop.guiUrl.length > 0) {
    return { kind: "desktop", url: desktop.guiUrl, origin: desktop.origin };
  }
  return null;
}

const WEB_SERVICE_PROBE_DEFAULT_TIMEOUT_MS = 1500;
const WEB_EXISTING_ENTRY_DEFAULT_GRACE_MS = 3000;
const WEB_EXISTING_ENTRY_DEFAULT_POLL_MS = 500;
const WEB_READY_DEFAULT_TIMEOUT_MS = 70_000;
const WEB_READY_DEFAULT_LAUNCHER_TIMEOUT_MS = 15_000;
const WEB_READY_DEFAULT_POLL_MS = 500;

const WEB_READY_LAUNCHER_EXITED_ERROR = "网页版服务启动器已退出，未等到入口就绪";
const WEB_READY_LAUNCHER_MISSING_ERROR = "网页版启动器未运行（可能启动失败）";
const WEB_READY_TIMEOUT_ERROR = "等待网页版服务就绪超时";

function asOptions(options) {
  return options !== null && typeof options === "object" ? options : {};
}

function sleepFor(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 入口状态三态（含 absent）判定：
 *   absent      —— 没有有效状态文件
 *   dead        —— pid 不再存活（不探活）
 *   live        —— HTTP 探活有应答
 *   unreachable —— pid 活着但探活失败/超时（瞬时繁忙，不应直接判定为无服务）
 * 不抛异常。
 * @returns {Promise<{ status: "absent"|"dead"|"live"|"unreachable", state: object|null }>}
 */
export async function inspectWebServiceState(raw, options = {}) {
  const opts = asOptions(options);
  const state = parseWebServiceState(raw);
  if (state === null) return { status: "absent", state: null };
  const isAlive = typeof opts.isAlive === "function" ? opts.isAlive : isPidAlive;
  let alive = false;
  try {
    alive = isAlive(state.pid) === true;
  } catch {
    alive = false;
  }
  if (!alive) return { status: "dead", state: null };
  const probe = typeof opts.probe === "function" ? opts.probe : probeHttpUrl;
  const timeoutMs =
    Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : WEB_SERVICE_PROBE_DEFAULT_TIMEOUT_MS;
  let ok = false;
  try {
    ok = (await probe(state.origin, timeoutMs)) === true;
  } catch {
    ok = false;
  }
  return ok ? { status: "live", state } : { status: "unreachable", state };
}

/**
 * 已有入口处于 unreachable 时给一段宽限期重试，避免把瞬时 BUSY/超时误判为无服务
 * 而重复拉起一个 launcher。非 unreachable 立即返回；宽限到期返回最后一次结果。
 * 不抛异常。
 * @returns {Promise<{ status: "absent"|"dead"|"live"|"unreachable", state: object|null }>}
 */
export async function waitForExistingWebServiceEntry(options = {}) {
  const opts = asOptions(options);
  const readEntry = typeof opts.readEntry === "function" ? opts.readEntry : null;
  const graceMs =
    Number.isFinite(opts.graceMs) && opts.graceMs >= 0 ? opts.graceMs : WEB_EXISTING_ENTRY_DEFAULT_GRACE_MS;
  const pollMs =
    Number.isFinite(opts.pollMs) && opts.pollMs > 0 ? opts.pollMs : WEB_EXISTING_ENTRY_DEFAULT_POLL_MS;
  const now = typeof opts.now === "function" ? opts.now : Date.now;
  const sleep = typeof opts.sleep === "function" ? opts.sleep : sleepFor;
  const startedAt = now();
  let last = { status: "absent", state: null };
  if (readEntry === null) return last;
  for (;;) {
    try {
      const entry = await readEntry();
      last = entry !== null && typeof entry === "object" ? entry : { status: "absent", state: null };
    } catch {
      last = { status: "absent", state: null };
    }
    if (last.status !== "unreachable") return last;
    if (now() - startedAt >= graceMs) return last;
    try {
      await sleep(pollMs);
    } catch {
      return last;
    }
  }
}

/**
 * 等按需网页版服务就绪（launcher 已拉起之后）：
 *   1. 入口就绪（readLiveState 非 null）→ 成功；
 *   2. 见到过存活的 supervisor 后它退出/消失 → 再读一次入口，仍无则提前失败；
 *   3. 从未见到存活 supervisor 且超过 launcherTimeoutMs → 启动器未运行，提前失败；
 *   4. 整体超过 timeoutMs → timedOut=true。
 * 模拟时钟（now/sleep）可注入；不抛异常。
 * @returns {Promise<{ state: object|null, error: string|null, timedOut: boolean }>}
 */
export async function waitForWebServiceReady(options = {}) {
  const opts = asOptions(options);
  const readLiveState = typeof opts.readLiveState === "function" ? opts.readLiveState : null;
  const readSupervisorPid = typeof opts.readSupervisorPid === "function" ? opts.readSupervisorPid : null;
  const isAlive = typeof opts.isAlive === "function" ? opts.isAlive : isPidAlive;
  const sleep = typeof opts.sleep === "function" ? opts.sleep : sleepFor;
  const now = typeof opts.now === "function" ? opts.now : Date.now;
  const timeoutMs =
    Number.isFinite(opts.timeoutMs) && opts.timeoutMs >= 0 ? opts.timeoutMs : WEB_READY_DEFAULT_TIMEOUT_MS;
  const launcherTimeoutMs =
    Number.isFinite(opts.launcherTimeoutMs) && opts.launcherTimeoutMs >= 0
      ? opts.launcherTimeoutMs
      : WEB_READY_DEFAULT_LAUNCHER_TIMEOUT_MS;
  const pollMs = Number.isFinite(opts.pollMs) && opts.pollMs > 0 ? opts.pollMs : WEB_READY_DEFAULT_POLL_MS;
  const startedAt = now();
  let sawSupervisor = false;

  const readState = async () => {
    if (readLiveState === null) return null;
    try {
      const state = await readLiveState();
      return state !== null && state !== undefined ? state : null;
    } catch {
      return null;
    }
  };

  const supervisorAlive = async () => {
    if (readSupervisorPid === null) return false;
    let pid;
    try {
      pid = await readSupervisorPid();
    } catch {
      return false;
    }
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      return isAlive(pid) === true;
    } catch {
      return false;
    }
  };

  for (;;) {
    const state = await readState();
    if (state !== null) return { state, error: null, timedOut: false };

    const alive = await supervisorAlive();
    if (alive) sawSupervisor = true;

    if (sawSupervisor && !alive) {
      const late = await readState();
      if (late !== null) return { state: late, error: null, timedOut: false };
      return { state: null, error: WEB_READY_LAUNCHER_EXITED_ERROR, timedOut: false };
    }

    if (!sawSupervisor && now() - startedAt >= launcherTimeoutMs) {
      return { state: null, error: WEB_READY_LAUNCHER_MISSING_ERROR, timedOut: false };
    }

    if (now() >= startedAt + timeoutMs) {
      return { state: null, error: WEB_READY_TIMEOUT_ERROR, timedOut: true };
    }

    try {
      await sleep(pollMs);
    } catch {
      return { state: null, error: WEB_READY_TIMEOUT_ERROR, timedOut: true };
    }
  }
}
