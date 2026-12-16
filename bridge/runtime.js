// ═══════════════════════════════════════════════════════════════════════════════
// dsh-tray-bridge / bridge/runtime.js —— 壳内 bridge 的启动期运行时设置
//
// 本模块不 import electron：electron 对象由调用方注入，node --test 可直接用替身覆盖。
//
// 两件事都属于「通知/声音能不能在后台工作」的前置条件：
//
// ① AppUserModelID（Windows）：系统通知按 AUMID 归组。开始菜单快捷方式的 AppID 实测
//    是 com.deepseek.dsh（Get-StartApps），而 Electron 未调用 app.setAppUserModelId
//    时默认使用随机 AUMID——通知可能不归到 DSH 名下，甚至被 Windows 丢弃。这里在
//    main 进程最早时机固定成与快捷方式一致的值。
//
// ② backgroundThrottling：Electron 默认 true；窗口最小化/被遮挡时 Chromium 会降频
//    定时器（长时间后可能 1 次/分钟），client 的提示音轮询与系统通知会因此迟到。
//    对每个 BrowserWindow 的 webContents 关掉节流，轮询在后台保持正常节奏。
//
// 关节流会增加一点后台 CPU（主要是已有的 1s poll），换来的是「切走也能提醒」——
// 这是提示音功能的核心语义，取舍见 PLAN-notification-and-tray §11。
// ═══════════════════════════════════════════════════════════════════════════════

/** 与开始菜单快捷方式 AppID / app/package.json 的 dshDesktopAppId 保持一致。 */
export const APP_USER_MODEL_ID = "com.deepseek.dsh";

function safeLog(logger, message, error) {
  try {
    const sink = logger !== null && typeof logger === "object" ? logger.error : null;
    if (typeof sink === "function") sink.call(logger, message, error === void 0 ? "" : error);
  } catch {
    /* 日志写入失败不影响宿主 */
  }
}

function safeCall(logger, label, fn) {
  try {
    return fn();
  } catch (error) {
    safeLog(logger, `[dsh-tray-bridge] ${label} failed`, error);
    return undefined;
  }
}

/**
 * 安装运行时钩子。幂等性由调用方保证（bridge 模块只求值一次）。
 *
 * @param {{app: object, BrowserWindow?: object}} electron
 * @param {{error?: Function}|Console} logger
 * @returns {{keepRendererActive: (window: object) => void}}
 */
export function installRuntimeHooks(electron, logger = console) {
  const app = electron === null || electron === void 0 ? void 0 : electron.app;
  const BrowserWindow = electron === null || electron === void 0 ? void 0 : electron.BrowserWindow;
  if (app === null || typeof app !== "object") {
    throw new Error("runtime: electron.app is required");
  }

  safeCall(logger, "setAppUserModelId", () => {
    if (typeof app.setAppUserModelId === "function") app.setAppUserModelId(APP_USER_MODEL_ID);
  });

  /** 关闭该窗口 webContents 的后台节流；窗口/内容可能尚未就绪，失败只记日志。 */
  function keepRendererActive(window) {
    if (window === null || typeof window !== "object") return;
    const webContents = window.webContents;
    if (webContents === null || typeof webContents !== "object") return;
    safeCall(logger, "setBackgroundThrottling", () => {
      if (typeof webContents.setBackgroundThrottling === "function") {
        webContents.setBackgroundThrottling(false);
      }
    });
  }

  if (typeof app.on === "function") {
    safeCall(logger, "browser-window-created listener", () => {
      app.on("browser-window-created", (_event, window) => {
        keepRendererActive(window);
      });
    });
  }

  // 已存在的窗口（bridge 静态 import 早于窗口创建时通常为空；保险起见兜底一次）。
  const ready = typeof app.whenReady === "function" ? app.whenReady() : null;
  if (ready !== null && typeof ready.then === "function") {
    Promise.resolve(ready)
      .then(() => {
        const windows = safeCall(logger, "BrowserWindow.getAllWindows", () =>
          BrowserWindow !== null && typeof BrowserWindow === "object" && typeof BrowserWindow.getAllWindows === "function"
            ? BrowserWindow.getAllWindows()
            : [],
        );
        if (!Array.isArray(windows)) return;
        for (const window of windows) keepRendererActive(window);
      })
      .catch((error) => safeLog(logger, "[dsh-tray-bridge] whenReady failed", error));
  }

  return { keepRendererActive };
}
