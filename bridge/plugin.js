// ═══════════════════════════════════════════════════════════════════════════════
// dsh-tray-bridge / bridge/plugin.js —— 壳内 bridge（Electron 主进程）
//
// 由安装器复制到 <DSH>/resources/app/lib/dsh-tray-bridge/，并在 main.js 末尾加一行
// 静态 import（先于 main.js 主体求值 → 早于官方 new Tray()，钩子先就位）。
//
// 只做官方托盘没有的三项，排在「打开」之后、「退出」之前：
//   打开 · 新建会话 · 在浏览器打开 GUI · 重启 DeepSeek Harness · ─── · 退出
//
// 动作实现面：
//   new-session   读 <DSH_HOME>/tray-bridge/shell-bridge.json（token/origin/guiUrl）
//                 → 先拉起主窗口 → POST {origin}/api/dsh-tray-bridge/tray/action
//                 （token）→ host 入队 → client 轮询取走 → uiWorkspace.startSession。
//   open-browser  优先 <DSH_HOME>/tray-bridge/web-service.json 的按需网页版入口
//                 （pid 活 + HTTP 探活；没有就按需拉起一次）；启动失败或宽限后
//                 仍无响应才回退到 shell-bridge.json 的 state.guiUrl（官方
//                 webserver/entry-url），回退时发静默通知说明原因。
//   restart       武装重启意图 → app.quit()；will-quit 真正退出时才 app.relaunch()，
//                 所以取消确认不会把下一次「退出」变成「重启」（见 restart-intent.js）。
//
// 失败隔离：任何异常只写 bridge.log / 弹一次警示框，绝不让壳崩。
// 启动期保留旧 dsh-cds 桥的副作用：AUMID、关闭后台节流、陈旧认证 cookie 清理。
// ═══════════════════════════════════════════════════════════════════════════════

import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";

import { app, BrowserWindow, Menu, MenuItem, Notification, Tray, dialog, session, shell } from "electron";

import { createBridgeLog } from "./bridge-log.js";
import {
  TRAY_MENU_ID_PREFIX,
  isShellTrayMenu,
  looksLikeShellTrayMenu,
  planTrayDecoration,
  wrapOfficialQuitClick,
} from "./menu.js";
import { APP_USER_MODEL_ID, installRuntimeHooks } from "./runtime.js";
import { createRestartIntent } from "./restart-intent.js";
import { parseShellState, shellStatePath } from "./state.js";
import { createTrayGate, TRAY_GATE_POLL_MS } from "./tray-gate.js";
import {
  chooseWebEntry,
  inspectWebServiceState,
  isPidAlive,
  probeHttpUrl,
  waitForExistingWebServiceEntry,
  waitForWebServiceReady,
  webServiceStatePath,
  webServiceSupervisorPath,
} from "./web-service-state.js";
import { launchWebService, requestGracefulStopSync } from "./web-service-control.js";

const require = createRequire(import.meta.url);
const LOG_PREFIX = "[dsh-tray-bridge]";
const ACTION_TIMEOUT_MS = 5000;
const WINDOW_URL_PREFIX = "dsh-app://";
const WEB_SERVICE_PROBE_TIMEOUT_MS = 1500;
const WEB_START_TIMEOUT_MS = 70_000;
const WEB_LAUNCHER_TIMEOUT_MS = 15_000;
const WEB_START_POLL_MS = 500;

const bridgeLog = createBridgeLog();
bridgeLog.log(LOG_PREFIX + " bridge module imported");

const restartIntent = createRestartIntent({
  onExpire: () =>
    bridgeLog.log(
      LOG_PREFIX +
        " restart intent expired (confirm dialog was cancelled or took too long); a later quit will exit without relaunch",
    ),
});

function isChinese() {
  try {
    return String(app.getLocale()).toLowerCase().startsWith("zh");
  } catch {
    return false;
  }
}

function text(zh, en) {
  return isChinese() ? zh : en;
}

function describeError(error) {
  if (error === null || error === void 0) return "unknown error";
  if (typeof error === "string") return error;
  if (typeof error.message === "string" && error.message.length > 0) return error.message;
  return String(error);
}

/** 托盘动作失败：落盘（bridge.log 是唯一诊断面）+ 弹一次明确警示框。 */
function notifyUnavailable(detail) {
  bridgeLog.error(LOG_PREFIX + " tray action unavailable: " + detail);
  const message = text("托盘桥动作不可用：" + detail, "dsh tray bridge action unavailable: " + detail);
  void dialog
    .showMessageBox({
      type: "warning",
      title: "托盘桥",
      message,
      buttons: ["OK"],
      noLink: true,
    })
    .catch((error) => bridgeLog.error(LOG_PREFIX + " dialog failed", error));
}

/** 主窗口：优先 dsh-app:// 的应用窗口（可能还有 welcome/更新弹窗）。 */
function primaryWindow() {
  const windows = BrowserWindow.getAllWindows().filter((window) => window !== null && !window.isDestroyed());
  return (
    windows.find((window) => {
      try {
        return String(window.webContents.getURL()).startsWith(WINDOW_URL_PREFIX);
      } catch {
        return false;
      }
    }) ?? windows[0]
  );
}

/** 「新建会话」先拉起窗口：隐藏窗口的渲染进程定时器会被 Chromium 降频。 */
function focusPrimaryWindow() {
  const window = primaryWindow();
  if (window === void 0) return false;
  try {
    if (window.isMinimized()) window.restore();
    if (!window.isVisible()) window.show();
    window.focus();
    return true;
  } catch (error) {
    bridgeLog.error(LOG_PREFIX + " focus failed", error);
    return false;
  }
}

/** 解析 shell-bridge.json 并要求 hostPid 仍然活着；不合格返回 null。 */
function parseLiveShellState(raw) {
  const state = parseShellState(raw);
  if (state === null || !isPidAlive(state.hostPid)) return null;
  return state;
}

async function readShellState() {
  try {
    return parseLiveShellState(await readFile(shellStatePath(), "utf8"));
  } catch {
    return null;
  }
}

/**
 * 按需网页版服务（独立 `dsh --profile web`，见 bridge/web-service-control.js）的入口状态：
 *   absent/dead       → 读不到有效入口或 pid 已死，调用方按需拉起；
 *   live              → pid 活且 HTTP 有应答，直接打开；
 *   unreachable       → pid 活但探活失败/超时，给宽限期重试，不直接重复拉起。
 * 读状态文件失败按 absent 处理；不抛异常。
 */
async function readWebServiceEntry() {
  let raw;
  try {
    raw = await readFile(webServiceStatePath(), "utf8");
  } catch {
    return { status: "absent", state: null };
  }
  try {
    return await inspectWebServiceState(raw, {
      isAlive: isPidAlive,
      probe: probeHttpUrl,
      timeoutMs: WEB_SERVICE_PROBE_TIMEOUT_MS,
    });
  } catch (error) {
    bridgeLog.error(LOG_PREFIX + " web service inspect failed", error);
    return { status: "absent", state: null };
  }
}

/** 兼容旧调用：仅在入口 live 时返回 state，其余 null。 */
async function readLiveWebServiceState() {
  const entry = await readWebServiceEntry();
  return entry.status === "live" ? entry.state : null;
}

/** 读一次性 launcher 的 supervisor pid 文件：仅接受正整数 pid，失败返回 null。 */
async function readSupervisorPid() {
  let raw;
  try {
    raw = await readFile(webServiceSupervisorPath(), "utf8");
  } catch {
    return null;
  }
  try {
    const value = JSON.parse(raw);
    if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
    return Number.isInteger(value.pid) && value.pid > 0 ? value.pid : null;
  } catch {
    return null;
  }
}

async function postAction(state, action) {
  const response = await fetch(state.origin + "/api/dsh-tray-bridge/tray/action", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: state.token, action }),
    signal: AbortSignal.timeout(ACTION_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error("HTTP " + response.status);
}

async function handleNewSession() {
  const state = await readShellState();
  if (state === null) {
    notifyUnavailable(
      text(
        "找不到有效的 shell-bridge.json（托盘桥插件未启用或宿主尚未就绪）。",
        "no valid shell-bridge.json (the tray bridge plugin is not enabled or the host is not ready).",
      ),
    );
    return;
  }
  if (!focusPrimaryWindow()) {
    notifyUnavailable(
      text(
        "主窗口不可用，新建会话请求未入队。",
        "primary window unavailable; new-session request was not queued.",
      ),
    );
    return;
  }
  try {
    await postAction(state, "new-session");
  } catch (error) {
    notifyUnavailable(
      text(
        "新建会话请求失败（" + describeError(error) + "）。",
        "new-session request failed (" + describeError(error) + ").",
      ),
    );
  }
}

let webStartInFlight = null;

/**
 * 按需拉起网页版服务（0.3.0 起不常驻）：只由托盘的「在浏览器打开 GUI」触发，
 * 经 WMI/wscript 启动一次性 launcher，等 web 宿主插件写出的入口状态就绪。
 * 等就绪由 waitForWebServiceReady 负责：launcher 早退 / 15s 未见 supervisor 提前失败，
 * 整体 70s 兜底。
 */
function startWebServiceForOpen() {
  if (webStartInFlight !== null) return webStartInFlight;
  webStartInFlight = (async () => {
    let launched;
    try {
      launched = await launchWebService();
    } catch (error) {
      bridgeLog.error(LOG_PREFIX + " web service launch failed", error);
      return { state: null, error: describeError(error) };
    }
    if (!launched.ok) {
      bridgeLog.error(LOG_PREFIX + " web service launch failed: " + launched.error);
      return { state: null, error: launched.error };
    }
    bridgeLog.log(LOG_PREFIX + " web service launch requested; waiting for entry");
    try {
      new Notification({
        title: "DeepSeek Harness",
        body: text("正在启动网页版服务…", "Starting the web GUI…"),
        silent: true,
      }).show();
    } catch (error) {
      bridgeLog.warn(LOG_PREFIX + " web start notification failed", error);
    }
    let ready;
    try {
      ready = await waitForWebServiceReady({
        readLiveState: readLiveWebServiceState,
        readSupervisorPid,
        isAlive: isPidAlive,
        timeoutMs: WEB_START_TIMEOUT_MS,
        launcherTimeoutMs: WEB_LAUNCHER_TIMEOUT_MS,
        pollMs: WEB_START_POLL_MS,
      });
    } catch (error) {
      bridgeLog.error(LOG_PREFIX + " web service ready wait failed", error);
      return { state: null, error: describeError(error) };
    }
    if (ready.state === null) {
      bridgeLog.error(
        LOG_PREFIX + " web service start failed: " + ready.error + (ready.timedOut === true ? " (timed out)" : ""),
      );
      return { state: null, error: ready.error };
    }
    return { state: ready.state, error: null };
  })().finally(() => {
    webStartInFlight = null;
  });
  return webStartInFlight;
}

let openBrowserInFlight = null;

/**
 * 托盘「在浏览器打开 GUI」：整个动作单飞（快速双击复用同一 Promise，只走一次流程、
 * 只 shell.openExternal 一次）。
 */
function handleOpenBrowser() {
  if (openBrowserInFlight !== null) return openBrowserInFlight;
  openBrowserInFlight = openBrowserOnce().finally(() => {
    openBrowserInFlight = null;
  });
  return openBrowserInFlight;
}

/** 回退桌面入口：在入口成功打开后发静默通知（body 由调用方按情形给出），通知失败只警告。 */
function notifyDesktopFallback(body) {
  try {
    new Notification({
      title: "DeepSeek Harness",
      body,
      silent: true,
    }).show();
  } catch (error) {
    bridgeLog.warn(LOG_PREFIX + " desktop fallback notification failed", error);
  }
}

async function openBrowserOnce() {
  let entry = await readWebServiceEntry();
  if (entry.status === "unreachable") {
    // pid 活但探活超时：先给 3s 宽限重试，避免把瞬时繁忙当无服务重复拉起。
    entry = await waitForExistingWebServiceEntry({ readEntry: readWebServiceEntry });
  }
  let webService = null;
  let startError = null;
  if (entry.status === "live") {
    webService = entry.state;
  } else if (entry.status === "unreachable") {
    // 宽限后仍无响应：不重复拉起，回退桌面入口；桌面也没有时把原因报给用户。
    bridgeLog.log(LOG_PREFIX + " web service still unreachable after grace; not relaunching");
    startError = text(
      "网页版服务已运行但暂时无响应（未重复启动）",
      "the web service is running but temporarily not responding (not restarted)",
    );
  } else {
    // absent / dead：没有可复用入口，按需拉起一次。
    const started = await startWebServiceForOpen();
    webService = started.state;
    startError = started.error;
  }
  const desktop = webService === null ? await readShellState() : null;
  const target = chooseWebEntry(webService, desktop);
  if (target === null) {
    if (entry.status === "unreachable") {
      notifyUnavailable(
        text(
          "网页版服务已运行但暂时无响应（未重复启动），桌面宿主也未就绪。",
          "the web service is running but temporarily not responding (not restarted), and the desktop host is not ready.",
        ),
      );
    } else if (startError !== null) {
      notifyUnavailable(
        text(
          "启动网页版服务失败（" + startError + "），桌面宿主也未就绪。",
          "could not start the web service (" + startError + "), and the desktop host is not ready.",
        ),
      );
    } else {
      notifyUnavailable(
        text(
          "找不到可用的网页版入口（网页版服务未运行，桌面宿主也未就绪）。",
          "no web entry available (the web service is not running and the desktop host is not ready).",
        ),
      );
    }
    return;
  }
  let fallbackBody = null;
  if (target.kind === "desktop" && startError !== null) {
    bridgeLog.warn(LOG_PREFIX + " open-browser fell back to desktop entry: " + startError);
    fallbackBody =
      entry.status === "unreachable"
        ? text(
            "网页版服务暂时无响应（未重复启动），已打开桌面入口。",
            "the web service is temporarily not responding (not restarted); opened the desktop entry instead.",
          )
        : text(
            "启动网页版服务失败（" + startError + "），已打开桌面入口。",
            "could not start the web service (" + startError + "); opened the desktop entry instead.",
          );
  }
  try {
    bridgeLog.log(LOG_PREFIX + " open-browser -> " + target.kind + " " + target.origin);
    await shell.openExternal(target.url);
  } catch (error) {
    notifyUnavailable(
      text("在浏览器打开失败（" + describeError(error) + "）。", "opening the browser failed (" + describeError(error) + ")."),
    );
    return;
  }
  if (fallbackBody !== null) notifyDesktopFallback(fallbackBody);
}

function describeStopResult(result) {
  const parts = [
    "requested=" + String(result?.requested === true),
    "graceful=" + String(result?.graceful === true),
    "pids=" + String((result?.targetPids ?? []).join(",") || "none"),
    "killed=" + String((result?.killedPids ?? []).join(",") || "none"),
    "remaining=" + String((result?.remainingPids ?? []).join(",") || "none"),
  ];
  return parts.join(" ");
}

/**
 * DSH 桌面更新握手：electron-updater 的 quitAndInstall 会在返回后立即 spawn NSIS
 * 安装器并退出桌面端。网页版服务若还活着会占用安装目录的 DeepSeek Harness.exe，
 * 导致安装器无法覆盖（0.3.0-rc.3 更新失败的根因）。这里包一层：调用原方法前同步
 * 停掉网页版服务（先请求 web 宿主插件优雅退出，超时才 taskkill 兜底）。
 * 只挂在更新握手，不碰普通退出（桌面版关掉时网页版要能继续用）。
 */
function installUpdateHandoffHook() {
  try {
    const electronUpdater = require("electron-updater");
    const updater = electronUpdater?.autoUpdater;
    if (updater === null || updater === undefined || typeof updater.quitAndInstall !== "function") {
      bridgeLog.warn(LOG_PREFIX + " update handoff: electron-updater autoUpdater unavailable");
      return;
    }
    if (updater.quitAndInstall.__dshTrayBridgeHandoff === true) return;
    const original = updater.quitAndInstall;
    const wrapped = function (...args) {
      try {
        const result = requestGracefulStopSync();
        bridgeLog.log(LOG_PREFIX + " update handoff: " + describeStopResult(result));
      } catch (error) {
        bridgeLog.error(LOG_PREFIX + " update handoff stop failed", error);
      }
      return original.apply(this, args);
    };
    wrapped.__dshTrayBridgeHandoff = true;
    updater.quitAndInstall = wrapped;
    bridgeLog.log(LOG_PREFIX + " update handoff hook installed");
  } catch (error) {
    bridgeLog.error(LOG_PREFIX + " update handoff hook installation failed", error);
  }
}

function handleRestart() {
  try {
    // 不在点击时 app.relaunch()：必须先经过官方 before-quit 确认，真正退出到
    // will-quit 时才登记。否则用户取消确认后残留的 flag 会把下一次退出变成重启。
    restartIntent.arm();
    app.quit();
  } catch (error) {
    notifyUnavailable(text("重启失败（" + describeError(error) + "）。", "restart failed (" + describeError(error) + ")."));
  }
}

const ACTION_HANDLERS = Object.freeze({
  "new-session": () => handleNewSession(),
  "open-browser": () => handleOpenBrowser(),
  restart: () => handleRestart(),
});

/** 点击统一入口：同步与异步异常都落 bridge.log 并弹一次警示框，不留 unhandledRejection。 */
function runAction(action) {
  const report = (error) => {
    bridgeLog.error(LOG_PREFIX + " action failed " + action, error);
    notifyUnavailable(describeError(error));
  };
  try {
    Promise.resolve(ACTION_HANDLERS[action]()).catch(report);
  } catch (error) {
    report(error);
  }
}

/** 给官方托盘菜单插入三项。menu 是 Electron Menu 实例。 */
function decorateTrayMenu(menu) {
  if (menu === null || menu === void 0 || !Array.isArray(menu.items)) return;
  const snapshot = menu.items.map((item) => ({
    id: item === null || item === void 0 ? void 0 : item.id,
    label: item === null || item === void 0 ? void 0 : item.label,
    type: item === null || item === void 0 ? void 0 : item.type,
  }));
  const plan = planTrayDecoration(snapshot);
  if (plan === null) {
    // 幂等命中（已插过）静默；疑似官方但锚点未命中记录，锚点再失配时有日志可查。
    const already = snapshot.some(
      (item) =>
        item !== null &&
        typeof item === "object" &&
        typeof item.id === "string" &&
        item.id.startsWith(TRAY_MENU_ID_PREFIX),
    );
    if (!already && looksLikeShellTrayMenu(snapshot)) {
      bridgeLog.error(LOG_PREFIX + " tray menu looks official (brand present) but anchors missed; 3 items NOT extended");
    }
    return;
  }
  plan.items.forEach((definition, offset) => {
    menu.insert(
      plan.insertAt + offset,
      new MenuItem({
        id: definition.id,
        label: definition.label,
        click: () => runAction(definition.action),
      }),
    );
  });
  // 插入后末项仍为官方「退出」项。在官方退出 click 前同步 disarm 残留的重启意图，
  // 否则取消重启后 15s 窗口内点「退出」会经 will-quit 变成重启。包装失败不影响已插三项。
  try {
    const wrapped = wrapOfficialQuitClick(menu.items, () => {
      restartIntent.disarm();
    });
    if (!wrapped) {
      bridgeLog.error(LOG_PREFIX + " official quit item not wrapped; a cancelled restart may still re-fire on the next quit");
    }
  } catch (error) {
    bridgeLog.error(LOG_PREFIX + " official quit click wrap failed", error);
  }
  bridgeLog.log(LOG_PREFIX + " official tray menu extended with 3 items");
}

/**
 * host 插件是否活跃：以 <DSH_HOME>/tray-bridge/shell-bridge.json 存在且 hostPid
 * 活着为准。host effect 清理会删掉状态文件（停用插件即触发）；所以它同时就是
 * 「托盘桥开关」的真值。同步读用于轮询，不抛。
 */
function hostStateActive() {
  try {
    return parseLiveShellState(readFileSync(shellStatePath(), "utf8")) !== null;
  } catch {
    return false;
  }
}

/** 打补丁必须在官方 new Tray() 之前执行（静态 import 保证了这一点）。 */
function installTrayHook() {
  const original = Tray.prototype.setContextMenu;
  if (typeof original !== "function") {
    bridgeLog.error(LOG_PREFIX + " Tray.prototype.setContextMenu is missing; menu not extended");
    return;
  }
  if (original.__dshTrayBridge === true) return;
  const gate = createTrayGate({
    readActive: hostStateActive,
    isOfficialMenu: (items) => isShellTrayMenu(items),
    buildMenu: (items) => Menu.buildFromTemplate(items),
    decorate: (menu) => decorateTrayMenu(menu),
    apply: (tray, menu) => {
      original.call(tray, menu);
    },
    log: (message, error) => {
      if (error === undefined) bridgeLog.log(message);
      else bridgeLog.error(message, error);
    },
  });

  const patched = function setContextMenu(menu) {
    let handled = false;
    try {
      handled = gate.handle(this, menu);
    } catch (error) {
      bridgeLog.error(LOG_PREFIX + " tray gate handle failed", error);
    }
    if (handled) return;
    return original.call(this, menu);
  };
  patched.__dshTrayBridge = true;
  try {
    Tray.prototype.setContextMenu = patched;
  } catch (error) {
    bridgeLog.error(LOG_PREFIX + " could not patch Tray.prototype.setContextMenu", error);
    return;
  }
  // 官方在 host 启动前就创建了 Tray（初始 inactive）；host 写了状态文件后由轮询
  // 把三项挂上；停用插件（状态文件被删）后由轮询恢复原样。不用等官方 relabel。
  const timer = setInterval(() => {
    try {
      gate.refresh();
    } catch (error) {
      bridgeLog.error(LOG_PREFIX + " tray gate refresh threw", error);
    }
  }, TRAY_GATE_POLL_MS);
  if (typeof timer.unref === "function") timer.unref();
}

try {
  installTrayHook();
} catch (error) {
  bridgeLog.error(LOG_PREFIX + " menu hook installation failed", error);
}

// 系统通知/后台轮询的前置条件（旧 dsh-cds 桥的副作用；dsh-cds 的通知功能依赖它们）。
try {
  installRuntimeHooks({ app, BrowserWindow }, bridgeLog);
} catch (error) {
  bridgeLog.error(LOG_PREFIX + " runtime hooks installation failed", error);
}

// will-quit 只有「退出真正发生」才会触发；此刻才登记 relaunch。
try {
  app.on("will-quit", () => {
    if (!restartIntent.consume()) return;
    try {
      app.relaunch();
      bridgeLog.log(LOG_PREFIX + " relaunch registered at will-quit (tray restart)");
    } catch (error) {
      bridgeLog.error(LOG_PREFIX + " relaunch registration failed at will-quit", error);
    }
  });
} catch (error) {
  bridgeLog.error(LOG_PREFIX + " will-quit hook registration failed", error);
}

app
  .whenReady()
  .then(async () => {
    // 陈旧认证 cookie 清理：只删比最新一条早超过保留窗口的 dsh-auth-*。
    try {
      const hygiene = await import("./cookie-hygiene.js");
      await hygiene.purgeStaleAuthCookies(session.defaultSession, bridgeLog);
    } catch (error) {
      bridgeLog.error(LOG_PREFIX + " cookie hygiene failed", error);
    }
    // 更新握手：必须在 main.js 已加载 electron-updater 之后（whenReady 时一定已加载）。
    installUpdateHandoffHook();
    bridgeLog.log(
      LOG_PREFIX +
        " ready (menu hook installed, AUMID " +
        APP_USER_MODEL_ID +
        ", background throttling off, id prefix " +
        TRAY_MENU_ID_PREFIX +
        ")",
    );
  })
  .catch((error) => {
    bridgeLog.error(LOG_PREFIX + " whenReady failed", error);
  });
