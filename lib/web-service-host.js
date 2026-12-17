// ═══════════════════════════════════════════════════════════════════════════════
// dsh-tray-bridge / lib/web-service-host.js —— web profile 宿主半边（按需网页版服务）
//
// 只挂在 `dsh --profile web` 宿主里（lib/index.js 按 profileContext.name 分流）：
//   · 监听官方 webserver/entry-url，写 <DSH_HOME>/tray-bridge/web-service.json
//     （壳内 bridge 的「在浏览器打开 GUI」读它；不再由外部 supervisor 解析 stdout）
//   · GET  /api/dsh-tray-bridge/state        网页版服务状态（给网页版设置页「托盘桥」卡片）
//   · POST /api/dsh-tray-bridge/web/shutdown 显式退出：有活跃任务先 409（force 可越过），
//                                              无活跃任务走官方 appExit.exit(0) 优雅退出
//   · 轮询 <DSH_HOME>/tray-bridge/web-service-stop.json（壳内 bridge 更新握手写的
//     停服请求）；可选 autoExitWhenPageClosed（默认关）：用官方 typertGateway.hasLiveClient()
//     + countActiveWork() 判定页面断开且无活跃任务，宽容刷新重连后才优雅退出
//   · 不使用 netstat / taskkill；进程生命周期本身由 DSH 的 createProcessShutdown 管理
// ═══════════════════════════════════════════════════════════════════════════════

import { readFileSync, rmSync } from "node:fs";

import {
  parseWebServiceStopRequest,
  webServiceStatePathFor,
  webServiceStopPathFor,
} from "../bridge/web-service-state.js";
import { scheduleStaleProfileCleanup } from "./profile-cleanup.js";
import {
  allowRequest,
  API_PREFIX,
  collectEntryUrl,
  countActiveWork,
  pickEntryUrl,
  readJsonBody,
  readOrigin,
  writeJson,
} from "./host-util.js";
import { readJsonFile, writeJsonAtomic } from "./journal.js";

const DEFAULT_POLL_MS = 500;
const DEFAULT_IDLE_GRACE_MS = 60_000;

function positiveInt(value, fallback) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : fallback;
}

/** 停服请求是否放行：force 请求无条件放行；否则只在没有活跃任务时放行。 */
export function shouldHonorStopRequest(request, activeWork) {
  if (request === null || request === undefined) return false;
  if (request.force === true) return true;
  return !(Number.isInteger(activeWork) && activeWork > 0);
}

/**
 * 可选「页面全关后自动收尾」的单步纯判定（默认不启用）。
 * liveClient: true=有 owner 客户端事件流；false=没有；null=未知（不判定）。
 * 只有在曾经连上过页面（sawLiveClient）之后才计时；有活跃任务时不退出、继续等待。
 * @returns {{ sawLiveClient: boolean, disconnectedSince: number | null, exit: boolean }}
 */
export function stepIdleExit(state, input) {
  const sawLiveClient = state?.sawLiveClient === true;
  const disconnectedSince = Number.isFinite(state?.disconnectedSince) ? state.disconnectedSince : null;
  if (input?.autoExit !== true) return { sawLiveClient, disconnectedSince, exit: false };
  if (input.liveClient === true) return { sawLiveClient: true, disconnectedSince: null, exit: false };
  if (input.liveClient !== false) return { sawLiveClient, disconnectedSince, exit: false };
  if (!sawLiveClient) return { sawLiveClient: false, disconnectedSince: null, exit: false };
  if (disconnectedSince === null) return { sawLiveClient: true, disconnectedSince: input.now, exit: false };
  if (input.now - disconnectedSince < positiveInt(input.graceMs, DEFAULT_IDLE_GRACE_MS)) {
    return { sawLiveClient: true, disconnectedSince, exit: false };
  }
  if (positiveInt(input.activeWork, 0) > 0) return { sawLiveClient: true, disconnectedSince, exit: false };
  return { sawLiveClient: true, disconnectedSince, exit: true };
}

/**
 * 读官方「是否有打开的 Harness 页面」信号：typertGateway.hasLiveClient()。
 * 服务缺失/抛错返回 null（未知 → 不做自动退出判定，fail-safe）。
 */
export function readLiveClient(ctx) {
  try {
    const gateway = typeof ctx?.get === "function" ? ctx.get("typertGateway") : undefined;
    if (gateway === undefined || gateway === null || typeof gateway.hasLiveClient !== "function") return null;
    return gateway.hasLiveClient() === true;
  } catch {
    return null;
  }
}

function defaultRequestExit(ctx, log) {
  return (code, reason) => {
    try {
      const appExit = typeof ctx?.get === "function" ? ctx.get("appExit") : undefined;
      // DSH 官方的 appExit 服务是可直接调用的函数（AppExit = (code:number)=>void）；
      // 也兼容带 .exit(code) 的对象，方便测试/旧调用方。
      if (typeof appExit === "function") {
        log.info(`requesting graceful host exit (code ${code}, reason ${reason})`);
        appExit(code);
        return true;
      }
      if (appExit !== undefined && appExit !== null && typeof appExit.exit === "function") {
        log.info(`requesting graceful host exit (code ${code}, reason ${reason})`);
        void appExit.exit(code);
        return true;
      }
      log.warn("appExit service is unavailable; cannot exit the web host gracefully");
      return false;
    } catch (error) {
      log.warn("requesting host exit failed", error);
      return false;
    }
  };
}

/**
 * 挂载 web profile 的宿主半边。参数由 lib/index.js 传入（共享 logger/loopback/计数实现）。
 * @param {object} ctx - DSH host plugin context
 * @param {object} options
 */
export function applyWebServiceHost(ctx, options) {
  const config = options?.config ?? {};
  const log = options.log;
  const dshHome = options.dshHome;
  const hostPid = Number.isInteger(options.hostPid) && options.hostPid > 0 ? options.hostPid : process.pid;
  const version = options.version ?? "0.0.0";
  const now = typeof options.now === "function" ? options.now : Date.now;
  const startedAt = typeof options.startedAt === "string" ? options.startedAt : new Date(now()).toISOString();
  const supervisorPidEnv = Number(process.env.DSH_WEB_SERVICE_SUPERVISOR_PID);
  const supervisorPid = Number.isInteger(options.supervisorPid)
    ? options.supervisorPid
    : Number.isInteger(supervisorPidEnv) && supervisorPidEnv > 0
      ? supervisorPidEnv
      : undefined;
  const autoExit =
    options.autoExitWhenPageClosed !== undefined
      ? options.autoExitWhenPageClosed === true
      : config.autoExitWhenPageClosed === true || process.env.DSH_TRAY_BRIDGE_WEB_AUTO_EXIT === "1";
  const graceMs = positiveInt(options.graceMs ?? config.autoExitGraceMs, DEFAULT_IDLE_GRACE_MS);
  const pollMs = positiveInt(options.pollMs ?? config.pollMs, DEFAULT_POLL_MS);

  const statePath = webServiceStatePathFor(dshHome);
  const stopPath = webServiceStopPathFor(dshHome);
  const exitFn = typeof options.requestExit === "function" ? options.requestExit : defaultRequestExit(ctx, log);
  let exitRequested = false;
  const exitOnce = (reason) => {
    if (exitRequested) return true;
    try {
      // 只有退出请求真正被接受才锁存；失败允许下一次停服请求 / 轮询重试。
      const ok = exitFn(0, reason) !== false;
      if (ok) exitRequested = true;
      return ok;
    } catch (error) {
      log.warn("exit request threw", error);
      return false;
    }
  };

  ctx.inject(["webServer"], (sctx) => {
    sctx.effect(() => {
      let disposed = false;
      let publishedEntry = null;
      let publishedOrigin = null;
      let retryTimer = null;
      let sawLiveClient = false;
      let disconnectedSince = null;

      const publishUrl = (entryUrl) => {
        if (disposed || typeof entryUrl !== "string" || entryUrl.length === 0) return;
        if (entryUrl === publishedEntry) return;
        try {
          const url = new URL(entryUrl);
          writeJsonAtomic(statePath, {
            version: 1,
            origin: url.origin,
            entryUrl: url.href,
            host: url.hostname,
            port: Number(url.port || (url.protocol === "https:" ? 443 : 80)),
            pid: hostPid,
            ...(supervisorPid === undefined ? {} : { supervisorPid }),
            startedAt,
            updatedAt: new Date(now()).toISOString(),
          });
          publishedEntry = entryUrl;
          publishedOrigin = url.origin;
          log.info(`web service entry published (pid ${hostPid}, origin ${url.origin})`);
        } catch (error) {
          log.warn("写 web-service.json 失败", error);
        }
      };

      const publish = () => {
        if (disposed) return;
        const entryUrl = collectEntryUrl(ctx, sctx, log);
        if (entryUrl !== null) publishUrl(entryUrl);
        if (publishedEntry === null && retryTimer === null) {
          // 有些组合在 loader 沉降前还没有 entry listener；再给一次延迟重试（不叠加计时器）。
          retryTimer = setTimeout(() => {
            retryTimer = null;
            if (!disposed && publishedEntry === null) publish();
          }, 1000);
          if (typeof retryTimer.unref === "function") retryTimer.unref();
        }
      };

      // web-app 在 loader 沉降后 emit webserver/entry-url；我们的监听在微任务里
      // 读同一份 entries（此时所有 provider 已 push），不再递归 emit。
      let offEntryUrl;
      if (typeof ctx.on === "function") {
        offEntryUrl = ctx.on("webserver/entry-url", (_baseUrl, entries) => {
          queueMicrotask(() => {
            if (disposed) return;
            const origin = readOrigin(sctx, log);
            const entryUrl = origin === "" ? null : pickEntryUrl(origin, entries);
            if (entryUrl !== null) publishUrl(entryUrl);
          });
        });
      }

      const settled = typeof ctx.get === "function" ? ctx.get("loader")?.await?.() : undefined;
      if (settled !== undefined && typeof settled.then === "function") {
        void settled.then(() => publish()).catch((error) => log.warn("等待 loader 沉降失败", error));
      } else {
        publish();
      }

      const stateNow = () => {
        const liveClient = readLiveClient(ctx);
        return {
          ok: true,
          mode: "web",
          status: "web",
          version,
          hostPid,
          pid: hostPid,
          origin: publishedOrigin ?? readOrigin(sctx, log),
          activeWork: countActiveWork(ctx),
          liveClient: liveClient === true,
          autoExitWhenPageClosed: autoExit,
          idleGraceMs: graceMs,
          installRoot: null,
        };
      };

      const handleState = async (req, res) => {
        try {
          if (!allowRequest(req, res, ["GET", "HEAD"])) return;
          writeJson(res, 200, stateNow());
        } catch (error) {
          log.error("/state 处理异常", error);
          writeJson(res, 500, { error: "internal error" });
        }
      };

      const handleShutdown = async (req, res) => {
        try {
          if (!allowRequest(req, res, ["POST"])) return;
          const body = await readJsonBody(req);
          if (body === undefined) return writeJson(res, 400, { error: "invalid json body" });
          const force = body?.force === true;
          const activeWork = countActiveWork(ctx);
          if (activeWork > 0 && !force) {
            writeJson(res, 409, {
              ok: false,
              reason: "active-work",
              activeWork,
              message: `有 ${activeWork} 个活跃任务，退出会中断它们。确认继续请再点一次。`,
            });
            return;
          }
          if (!exitOnce("shutdown-route")) {
            writeJson(res, 500, { ok: false, error: "exit-unavailable", message: "无法请求网页版宿主退出，请稍后重试。" });
            return;
          }
          writeJson(res, 200, { ok: true, stopping: true });
        } catch (error) {
          log.error("/web/shutdown 处理异常", error);
          if (!res.headersSent) writeJson(res, 500, { error: "internal error" });
          else try { res.end(); } catch { /* ignore */ }
        }
      };

      const routes = [
        { kind: "exact", path: `${API_PREFIX}/state`, handler: (req, res) => void handleState(req, res) },
        { kind: "exact", path: `${API_PREFIX}/web/shutdown`, handler: (req, res) => void handleShutdown(req, res) },
      ];
      const routeDisposers = routes.map((route) => sctx.webServer.register(route));

      const consumeStopRequest = () => {
        let raw;
        try {
          raw = readFileSync(stopPath, "utf8");
        } catch (error) {
          if (error?.code !== "ENOENT") log.warn("读取 web-service-stop.json 失败", error);
          return false;
        }
        try {
          rmSync(stopPath, { force: true });
        } catch {
          /* best-effort */
        }
        const request = parseWebServiceStopRequest(raw);
        if (request === null) return false;
        const activeWork = countActiveWork(ctx);
        if (!shouldHonorStopRequest(request, activeWork)) {
          log.warn(`web service stop request ignored: ${activeWork} active task(s) (force=false)`);
          return false;
        }
        log.info(`web service stop request accepted (force=${String(request.force)}, activeWork=${activeWork})`);
        return exitOnce("stop-request");
      };

      const timer = setInterval(() => {
        if (disposed) return;
        if (consumeStopRequest()) return;
        if (autoExit) {
          const next = stepIdleExit(
            { sawLiveClient, disconnectedSince },
            {
              autoExit: true,
              liveClient: readLiveClient(ctx),
              activeWork: countActiveWork(ctx),
              now: now(),
              graceMs,
            },
          );
          sawLiveClient = next.sawLiveClient;
          disconnectedSince = next.disconnectedSince;
          if (next.exit) {
            log.info("web service idle: no browser page and no active work; exiting gracefully");
            exitOnce("idle");
            return;
          }
        }
        if (publishedEntry === null) publish();
      }, pollMs);
      if (typeof timer.unref === "function") timer.unref();

      return () => {
        disposed = true;
        clearInterval(timer);
        if (retryTimer !== null) clearTimeout(retryTimer);
        for (const dispose of routeDisposers) {
          try {
            dispose();
          } catch {
            /* ignore */
          }
        }
        if (typeof offEntryUrl === "function") {
          try {
            offEntryUrl();
          } catch {
            /* ignore */
          }
        }
        try {
          const state = readJsonFile(statePath);
          if (state !== null && state.pid === hostPid) rmSync(statePath, { force: true });
        } catch {
          /* best-effort */
        }
        scheduleStaleProfileCleanup(options.profileDir, { log });
      };
    }, "dsh-tray-bridge: web service host");
  });

  log.info(`web service host loaded：v${version} pid=${hostPid} dshHome=${dshHome} autoExit=${String(autoExit)}`);
}
