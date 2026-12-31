// ═══════════════════════════════════════════════════════════════════════════════
// dsh-tray-bridge / lib/index.js —— 独立托盘桥插件 · host 半边（desktop / web 双模式）
//
// 按 profileContext.name 分流：
//   · desktop（默认）：
//       /api/dsh-tray-bridge/state   给插件详情页徽章/区块（及网页版设置页）的状态
//       /api/dsh-tray-bridge/enable  写 request 与 pending 状态记录，spawn 脱离进程树的 helper
//       /api/dsh-tray-bridge/poll    client 轮询 new-session 指令（带游标）
//       /api/dsh-tray-bridge/tray/action  壳内 bridge 回调（anonymous + loopback + token）
//       <DSH_HOME>/tray-bridge/shell-bridge.json 握手状态（token/origin/guiUrl/hostPid）
//   · web（web profile 的按需网页版服务宿主，见 lib/web-service-host.js）：
//       写 web-service.json、state 路由、显式退出路由、停服请求与可选闲时优雅退出
//
// 重要边界：插件在 host 子进程里，拿不到 electron.Tray。真正的菜单/重启在
// bridge/plugin.js（装进壳的 main.js 静态 import）；启用时的解包/补丁由
// lib/helper.js 在旧 DSH 退出后执行（详见 docs/DESIGN.md）。
// ═══════════════════════════════════════════════════════════════════════════════

import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  allowRequest,
  API_PREFIX,
  collectEntryUrl,
  countActiveWork,
  isLoopbackRequest,
  makeLogger,
  readJsonBody,
  readOrigin,
  writeJson,
} from "./host-util.js";
import {
  createInstallInspectionCache,
  defaultBridgeSourceDir,
  findDesktopExe,
  inspectBridge,
  resolveInstallRoot,
} from "./installer.js";
import {
  isPidAlive,
  readJournal,
  resolveDshHome,
  storageDir,
  updateJournal,
  writeJournal,
  writeRequest,
} from "./journal.js";
import { createTrayBridge } from "./tray-bridge.js";
import { scheduleStaleProfileCleanup } from "./profile-cleanup.js";
import { applyWebServiceHost } from "./web-service-host.js";

export { countActiveWork, isLoopbackRequest, makeLogger };

const HERE = dirname(fileURLToPath(import.meta.url));
const HELPER_PATH = join(HERE, "helper.js");

function readVersion() {
  try {
    const manifest = JSON.parse(readFileSync(join(dirname(HERE), "package.json"), "utf8"));
    return typeof manifest.version === "string" ? manifest.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export const VERSION = readVersion();
export const name = "dsh-tray-bridge";
export const inject = ["webServer"];

function parseAfter(req, key = "afterAction") {
  try {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const raw = Number(url.searchParams.get(key));
    return Number.isInteger(raw) && raw >= 0 ? raw : 0;
  } catch {
    return 0;
  }
}

const PENDING_PHASES = new Set(["pending", "killing", "installing", "launched"]);
const PENDING_MAX_AGE_MS = 30 * 60_000;
const READ_METHODS = ["GET", "HEAD"];

/**
 * 生成 /state 响应（纯读；不触发任何安装/自动修复）。
 * 状态：active / pending / failed / outdated / inactive / unrecognized。
 * `input.install` 可传入已算好的体检结果（供 /state 复用缓存）；未传时实时调用 inspectBridge。
 */
export function buildStatus(input) {
  const nowFn = typeof input.now === "function" ? input.now : Date.now;
  const install =
    input.install !== undefined
      ? input.install
      : input.installRoot
        ? inspectBridge(input.installRoot, input.sourceDir ?? defaultBridgeSourceDir())
        : { state: "unrecognized", layout: "missing", installed: false, legacy: false, detail: "找不到 DSH 安装目录" };
  const journal = readJournal(input.dshHome);
  const phase = typeof journal?.phase === "string" ? journal.phase : "idle";
  const updatedMs = Date.parse(typeof journal?.updatedAt === "string" ? journal.updatedAt : "");
  const helperAlive = typeof journal?.helperPid === "number" && isPidAlive(journal.helperPid);
  const installed = install.state === "installed";
  const ageMs = Number.isFinite(updatedMs) ? nowFn() - updatedMs : Number.POSITIVE_INFINITY;
  const pendingNotStale = ageMs < PENDING_MAX_AGE_MS;
  const pendingFresh = ageMs < 15_000;
  const pending = !installed && PENDING_PHASES.has(phase) && pendingNotStale && (helperAlive || pendingFresh);

  let status;
  let message = typeof journal?.message === "string" ? journal.message : null;
  if (installed) status = "active";
  else if (install.state === "unrecognized") status = "unrecognized";
  else if (pending) status = "pending";
  else if (phase === "failed" || phase === "unverified") status = "failed";
  else if (PENDING_PHASES.has(phase)) {
    status = "failed";
    message ??= "上一次启用没有继续完成（引导器已退出），请重试";
  } else if (install.state === "outdated") status = "outdated";
  else status = "inactive";

  const activeWork = Number.isInteger(input.activeWork) ? input.activeWork : 0;
  return {
    ok: true,
    status,
    enabled: installed,
    installState: install.state,
    installDetail: install.detail ?? "",
    installedVersion: install.installedVersion ?? null,
    legacy: install.legacy === true,
    snippetUnrecognized: install.driftedSnippet === true,
    layout: install.layout,
    pending,
    phase,
    message,
    activeWork,
    canEnable: !installed && status !== "pending" && status !== "unrecognized" && install.driftedSnippet !== true,
    version: input.version ?? VERSION,
    installRoot: input.installRoot ?? null,
    hostPid: input.hostPid ?? null,
    mainPid: input.mainPid ?? null,
    journalUpdatedAt: typeof journal?.updatedAt === "string" ? journal.updatedAt : null,
  };
}

/**
 * helper 进程的环境：Electron 的 Node 模式仍带 ASAR 文件系统补丁；本 helper 要
 * 按原始字节读 resources/app.asar 来解包，必须显式 ELECTRON_NO_ASAR=1 关掉补丁
 * （实测 0.3.0-rc.2：不关时 readFileSync(app.asar) 会报 ENOENT not found in …）。
 * 重新拉起 DSH 主进程时由 helper.cleanLaunchEnv 再把这两个变量去掉。
 */
export function helperEnv(baseEnv = process.env) {
  return { ...baseEnv, ELECTRON_RUN_AS_NODE: "1", ELECTRON_NO_ASAR: "1" };
}

/** spawn 脱离进程树的 helper 进程。返回 {pid}。 */
export function spawnHelperProcess(requestPath) {
  const child = spawn(process.execPath, [HELPER_PATH, requestPath], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: helperEnv(process.env),
  });
  // 异步 spawn 失败会发 error 事件；不挂监听会以未捕获异常拖垮宿主。
  // journal 停在 pending，稍后 /state 会判为 failed（"启用没有继续完成"）。
  child.on("error", () => {});
  child.unref();
  return { pid: child.pid ?? null, child };
}

export function apply(ctx, config = {}, deps = {}) {
  const log = deps.log ?? makeLogger(ctx);
  const dshHome = typeof deps.dshHome === "string" && deps.dshHome.length > 0 ? deps.dshHome : resolveDshHome();
  const hostPid = typeof deps.hostPid === "number" ? deps.hostPid : process.pid;
  const profileContext = typeof ctx?.get === "function" ? ctx.get("profileContext") : undefined;
  const profileName =
    typeof deps.profileName === "string" ? deps.profileName : profileContext?.name;
  const profileDir =
    typeof deps.profileDir === "string" && deps.profileDir.length > 0
      ? deps.profileDir
      : typeof profileContext?.dir === "string"
        ? profileContext.dir
        : undefined;

  // web profile：按需网页版服务的宿主半边（不写 shell-bridge、不提供 enable/poll/tray action）。
  if (profileName === "web") {
    applyWebServiceHost(ctx, {
      config,
      log,
      dshHome,
      profileDir,
      hostPid,
      version: VERSION,
      now: typeof deps.now === "function" ? deps.now : Date.now,
      startedAt: typeof deps.startedAt === "string" ? deps.startedAt : undefined,
      supervisorPid: Number.isInteger(deps.supervisorPid) ? deps.supervisorPid : undefined,
      autoExitWhenPageClosed: deps.autoExitWhenPageClosed,
      graceMs: deps.graceMs,
      pollMs: deps.pollMs,
      requestExit: deps.requestExit,
    });
    return;
  }

  const storage = storageDir(dshHome);
  const sourceDir = typeof deps.sourceDir === "string" ? deps.sourceDir : defaultBridgeSourceDir();
  const installRoot = deps.installRoot !== undefined ? deps.installRoot : resolveInstallRoot(process.env);
  const spawnHelper = typeof deps.spawnHelper === "function" ? deps.spawnHelper : spawnHelperProcess;
  const now = typeof deps.now === "function" ? deps.now : Date.now;
  const mainPid = typeof deps.mainPid === "number" ? deps.mainPid : process.ppid;
  const retryIntervalMs =
    typeof deps.retryIntervalMs === "number" && Number.isFinite(deps.retryIntervalMs) && deps.retryIntervalMs > 0
      ? deps.retryIntervalMs
      : 500;
  const retryTimeoutMs =
    typeof deps.retryTimeoutMs === "number" && Number.isFinite(deps.retryTimeoutMs) && deps.retryTimeoutMs > 0
      ? deps.retryTimeoutMs
      : 30_000;

  ctx.inject(["webServer"], (sctx) => {
    sctx.effect(() => {
      let published = null;
      // 桥内部写盘失败告警在重试窗口内可能每拍触发：同一告警只放行首次，
      // 后续抑制；截止时由 warnDeadline 汇总输出一次，避免重复写入 bridge.log。
      const dedupedBridgeWarns = new Set();
      const repeatableBridgeWarn = (message) =>
        typeof message === "string" &&
        (message.includes("壳内 bridge 状态文件写入失败") || message.includes("已鉴权 guiUrl 写盘失败"));
      const bridgeLog = {
        debug: (message, error) => log.debug(message, error),
        info: (message, error) => log.info(message, error),
        error: (message, error) => log.error(message, error),
        warn: (message, error) => {
          if (repeatableBridgeWarn(message)) {
            if (dedupedBridgeWarns.has(message)) return;
            dedupedBridgeWarns.add(message);
          }
          log.warn(message, error);
        },
      };
      const bridge = createTrayBridge({
        log: bridgeLog,
        storageDir: storage,
        getOrigin: () => readOrigin(sctx, log),
        getGuiUrl: () => {
          const url = collectEntryUrl(ctx, sctx, log);
          published = url;
          return url ?? "";
        },
        isLoopback: isLoopbackRequest,
        pid: hostPid,
      });

      const installInspection = createInstallInspectionCache();

      const statusInput = () => ({
        installRoot,
        sourceDir,
        dshHome,
        activeWork: countActiveWork(ctx),
        now,
        version: VERSION,
        hostPid,
        mainPid,
      });

      // 实时体检（enable 判定用；不走缓存）。
      const statusNow = () => buildStatus(statusInput());

      // /state 轮询用：安装体检结果按 stat 签名缓存，journal 等其余状态仍每次现读。
      const statusCached = () =>
        buildStatus({
          ...statusInput(),
          install: installRoot ? installInspection.inspect(installRoot, sourceDir) : undefined,
        });

      const refreshGuiUrl = () => {
        if (bridge.isRunning() !== true) return;
        const authenticated = collectEntryUrl(ctx, sctx, log);
        if (authenticated === null) return;
        if (authenticated === published) return;
        if (bridge.updateGuiUrl(authenticated) === true) published = authenticated;
      };

      // 启动期有界重试：origin 可能晚于插件生效，connection/entry-url 也可能晚到。
      // 用单个 setInterval 轮询直到「bridge 已运行且已发布已鉴权 entry URL」，或到
      // retryTimeoutMs 截止；定时器 unref，dispose 时先清理再停桥。
      let retryTimer = null;
      let disposed = false;
      let failedOnce = false;
      let deadlineWarned = false;
      const deadlineAt = Date.now() + retryTimeoutMs;

      const clearRetry = () => {
        if (retryTimer === null) return;
        clearInterval(retryTimer);
        retryTimer = null;
      };

      const isHealthy = () =>
        bridge.isRunning() === true && published !== null && collectEntryUrl(ctx, sctx, log) === published;

      const warnNotStarted = () => {
        if (failedOnce) return;
        failedOnce = true;
        log.warn("壳内桥状态文件未发布（webServer 未就绪或写盘失败）——托盘三项暂不可用");
      };

      const attempt = () => {
        if (disposed) return false;
        if (bridge.isRunning() !== true) {
          // origin 为空时不调用 bridge.start()：其每次调用都会输出 log.warn，导致 bridge.log 重复记录。
          if (readOrigin(sctx, log) === "") {
            warnNotStarted();
          } else {
            const started = bridge.start();
            if (started === true) log.info("壳内桥状态文件已发布——托盘三项可用");
            // 失败时 bridge.start() 内部已 warn（写盘失败等）；bridgeLog 已对写盘失败告警
            // 做首次去重，重试期间不再重复 warn，截止时由 warnDeadline 汇总一次。
          }
        }
        if (bridge.isRunning() === true) refreshGuiUrl();
        if (isHealthy()) {
          clearRetry();
          return true;
        }
        return false;
      };

      const warnDeadline = () => {
        if (deadlineWarned || disposed) return;
        deadlineWarned = true;
        log.warn(
          `壳内桥重试超时（${retryTimeoutMs}ms）：${
            bridge.isRunning() === true ? "尚未取得已鉴权 guiUrl" : "状态文件仍未发布"
          }——托盘功能受限`,
        );
      };

      const startRetry = () => {
        if (disposed || retryTimer !== null) return;
        if (Date.now() >= deadlineAt) {
          warnDeadline();
          return;
        }
        retryTimer = setInterval(() => {
          if (disposed) {
            clearRetry();
            return;
          }
          if (Date.now() >= deadlineAt) {
            clearRetry();
            warnDeadline();
            return;
          }
          attempt();
        }, retryIntervalMs);
        retryTimer.unref?.();
      };

      const runAttempt = () => {
        if (disposed) return;
        if (attempt() === true) return;
        startRetry();
      };

      // 启动时立即尝试一次；loader 沉降完成后再立即尝试一次（settled 为 undefined 时同步尝试）。
      runAttempt();
      const settled = ctx.get("loader")?.await();
      if (settled === undefined) runAttempt();
      else void settled.then(runAttempt).catch((error) => log.warn("等待 loader 沉降失败", error));

      const handleState = async (req, res) => {
        try {
          if (!allowRequest(req, res, READ_METHODS)) return;
          writeJson(res, 200, statusCached());
        } catch (error) {
          log.error("/state 处理异常", error);
          writeJson(res, 500, { error: "internal error" });
        }
      };

      const handleHealth = async (req, res) => {
        try {
          if (!allowRequest(req, res, READ_METHODS)) return;
          writeJson(res, 200, { ok: true, version: VERSION, hostPid, mainPid });
        } catch (error) {
          log.error("/health 处理异常", error);
          writeJson(res, 500, { error: "internal error" });
        }
      };

      const handleEnable = async (req, res) => {
        try {
          if (!allowRequest(req, res, ["POST"])) return;
          const body = await readJsonBody(req);
          if (body === undefined) return writeJson(res, 400, { error: "invalid json body" });
          const force = body?.force === true;

          const before = statusNow();
          if (before.enabled) {
            writeJson(res, 200, { ok: true, already: true, ...before });
            return;
          }
          if (before.status === "unrecognized") {
            writeJson(res, 500, { ...before, ok: false, reason: "unrecognized" });
            return;
          }
          if (before.status === "pending") {
            writeJson(res, 409, { ...before, ok: false, reason: "pending", message: "上一次启用还在进行中，请稍候。" });
            return;
          }
          if (before.activeWork > 0 && !force) {
            writeJson(res, 409, {
              ...before,
              ok: false,
              reason: "active-work",
              message: `有 ${before.activeWork} 个活跃任务，重启会中断它们。确认继续请再点一次。`,
            });
            return;
          }
          if (!Number.isInteger(mainPid) || mainPid <= 1) {
            throw new Error("无法确定 Electron 主进程 PID（process.ppid 不可用）");
          }
          if (!Number.isInteger(hostPid) || hostPid <= 1) throw new Error("host PID 不可用");
          const exePath = findDesktopExe(installRoot);
          if (exePath === undefined) throw new Error("安装目录里找不到 DSH 桌面端 exe");

          const attemptId = randomUUID();
          const createdAt = new Date(now()).toISOString();
          const request = {
            version: 1,
            attemptId,
            action: "enable",
            createdAt,
            dshHome,
            installRoot,
            exePath,
            hostPid,
            mainPid,
            pluginVersion: VERSION,
          };
          writeRequest(dshHome, request);
          writeJournal(dshHome, {
            version: 1,
            attemptId,
            action: "enable",
            phase: "pending",
            requestedAt: createdAt,
            startedAt: null,
            helperPid: null,
            installRoot,
            exePath,
            message: null,
          });

          let child = null;
          try {
            child = spawnHelper(join(storage, "request.json"));
          } catch (error) {
            updateJournal(dshHome, {
              phase: "failed",
              failedAt: new Date(now()).toISOString(),
              message: `无法启动引导器：${error instanceof Error ? error.message : String(error)}`,
            });
            log.error("spawn helper failed", error);
            writeJson(res, 500, { ok: false, reason: "spawn-failed", message: "无法启动引导器，详见插件日志。" });
            return;
          }
          const helperPid = child !== null && typeof child === "object" ? (child.pid ?? null) : null;
          try {
            updateJournal(dshHome, { helperPid });
          } catch {
            /* journal 补写失败不阻断：helper 会自行写入状态 */
          }
          installInspection.clear();
          log.info(`enable requested (attempt ${attemptId}); helper pid=${String(helperPid)}; DSH 将退出并自动重启`);
          writeJson(res, 202, {
            ok: true,
            pending: true,
            attemptId,
            message: "正在准备重启 DeepSeek Harness…",
          });
        } catch (error) {
          log.error("/enable 处理异常", error);
          if (!res.headersSent) writeJson(res, 500, { ok: false, error: "internal error", message: String(error?.message ?? error) });
          else try { res.end(); } catch { /* ignore */ }
        }
      };

      // 服务端已交付游标：多个客户端（桌面窗口 + 浏览器页）共用同一 /poll 游标基准，避免一条指令被重复执行。
      let lastDeliveredSeq = 0;
      const handlePoll = async (req, res) => {
        try {
          if (!allowRequest(req, res, READ_METHODS)) return;
          const url = new URL(req.url ?? "/", "http://127.0.0.1");
          // 新页面/新标签首次 tick 只对齐游标（会忽略返回的 actions），不能让它消费掉待交付指令。
          if (url.searchParams.get("bootstrap") === "1") {
            const snap = bridge.readActions(lastDeliveredSeq);
            // deliveredSeq 让新客户端对齐「已交付」游标而非 actionLastSeq，避免跳过已入队未交付的指令。
            writeJson(res, 200, { actions: [], actionLastSeq: snap.actionLastSeq, deliveredSeq: lastDeliveredSeq, actionReset: false });
            return;
          }
          const result = bridge.readActions(Math.max(parseAfter(req), lastDeliveredSeq));
          if (Array.isArray(result.actions) && result.actions.length > 0) {
            const lastSeq = Number(result.actions[result.actions.length - 1]?.seq);
            if (Number.isInteger(lastSeq) && lastSeq > lastDeliveredSeq) lastDeliveredSeq = lastSeq;
          }
          writeJson(res, 200, result);
        } catch (error) {
          log.error("/poll 处理异常", error);
          writeJson(res, 500, { error: "internal error" });
        }
      };

      const handleAction = (req, res) => {
        void bridge.handleActionRequest(req, res);
      };

      // 通用网页版插件兼容方案（可选模块懒加载）：只读计划 / 应用 / 恢复。
      // deps.webCompat 可注入 { plan, apply, recover } 供测试；生产走动态 import 保持核心轻量。
      const webCompatApi =
        deps.webCompat !== null && typeof deps.webCompat === "object" ? deps.webCompat : null;
      const runWebCompat = async (action, payload) => {
        if (webCompatApi !== null && typeof webCompatApi[action] === "function") {
          return webCompatApi[action](payload);
        }
        const engine = await import("./web-profile-compat/engine.js");
        return engine[action](payload);
      };
      const webCompatOptions = () => {
        if (typeof installRoot !== "string" || installRoot.trim() === "") {
          throw Object.assign(new Error("找不到 DSH 安装目录，无法运行网页版插件兼容方案"), {
            code: "install-root-missing",
          });
        }
        return { dshHome, installRoot };
      };
      const sendWebCompatError = (res, error) => {
        const code = error !== null && typeof error === "object" && typeof error.code === "string" ? error.code : null;
        const message = error instanceof Error ? error.message : String(error);
        const status =
          code === "web-service-running" ||
          code === "needs-recover" ||
          code === "lock-busy" ||
          code === "transaction-exists" ||
          code === "stop-service-failed"
            ? 409
            : 500;
        writeJson(res, status, { ok: false, ...(code !== null ? { code } : {}), message });
      };
      const handleWebCompatPlan = async (req, res) => {
        try {
          if (!allowRequest(req, res, READ_METHODS)) return;
          const result = await runWebCompat("plan", webCompatOptions());
          writeJson(res, 200, result);
        } catch (error) {
          log.error("/web-compat/plan 处理异常", error);
          if (!res.headersSent) sendWebCompatError(res, error);
          else try { res.end(); } catch { /* ignore */ }
        }
      };
      const handleWebCompatApply = async (req, res) => {
        try {
          if (!allowRequest(req, res, ["POST"])) return;
          const body = await readJsonBody(req);
          if (body === undefined) return writeJson(res, 400, { error: "invalid json body" });
          const result = await runWebCompat("apply", { ...webCompatOptions(), stopService: body?.stopService === true });
          writeJson(res, 200, result);
        } catch (error) {
          log.error("/web-compat/apply 处理异常", error);
          if (!res.headersSent) sendWebCompatError(res, error);
          else try { res.end(); } catch { /* ignore */ }
        }
      };
      const handleWebCompatRecover = async (req, res) => {
        try {
          if (!allowRequest(req, res, ["POST"])) return;
          const body = await readJsonBody(req);
          if (body === undefined) return writeJson(res, 400, { error: "invalid json body" });
          const result = await runWebCompat("recover", { ...webCompatOptions(), stopService: body?.stopService === true });
          writeJson(res, 200, result);
        } catch (error) {
          log.error("/web-compat/recover 处理异常", error);
          if (!res.headersSent) sendWebCompatError(res, error);
          else try { res.end(); } catch { /* ignore */ }
        }
      };

      const routes = [
        { kind: "exact", path: `${API_PREFIX}/state`, handler: (req, res) => void handleState(req, res) },
        { kind: "exact", path: `${API_PREFIX}/health`, handler: (req, res) => void handleHealth(req, res) },
        { kind: "exact", path: `${API_PREFIX}/enable`, handler: (req, res) => void handleEnable(req, res) },
        { kind: "exact", path: `${API_PREFIX}/poll`, handler: (req, res) => void handlePoll(req, res) },
        { kind: "exact", path: `${API_PREFIX}/web-compat/plan`, handler: (req, res) => void handleWebCompatPlan(req, res) },
        { kind: "exact", path: `${API_PREFIX}/web-compat/apply`, handler: (req, res) => void handleWebCompatApply(req, res) },
        { kind: "exact", path: `${API_PREFIX}/web-compat/recover`, handler: (req, res) => void handleWebCompatRecover(req, res) },
        {
          kind: "exact",
          path: `${API_PREFIX}/tray/action`,
          // 壳内 bridge 直连 fetch 拿不到主进程私下投递的 dsh-desktop-session cookie，
          // 必须显式匿名；安全由 loopback 守卫 + 每次启动随机的 token 守住。
          auth: "anonymous",
          handler: handleAction,
        },
      ];
      const disposers = routes.map((route) => sctx.webServer.register(route));
      return () => {
        disposed = true;
        clearRetry();
        for (const dispose of disposers) {
          try {
            dispose();
          } catch {
            /* ignore */
          }
        }
        bridge.stop();
        scheduleStaleProfileCleanup(profileDir, { log });
      };
    }, "dsh-tray-bridge: state + routes");
  });

  log.info(`host 已加载：v${VERSION} dshHome=${dshHome} installRoot=${String(installRoot)}`);
}

export { API_PREFIX, HELPER_PATH };
