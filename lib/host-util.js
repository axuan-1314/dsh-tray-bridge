// dsh-tray-bridge / lib/host-util.js —— host 半边共用的小工具（无副作用依赖）
//
// 桌面宿主（lib/index.js）与 web 宿主（lib/web-service-host.js）共用：
//   · logger 适配、loopback 守卫、JSON 响应/请求体读取
//   · 活跃任务计数（agents/jobs 同款口径）
//   · webserver origin / 已鉴权 entry-url 收集
// ═══════════════════════════════════════════════════════════════════════════════

/** 所有 host 路由共用的 API 前缀（desktop / web 两个宿主半边）。 */
export const API_PREFIX = "/api/dsh-tray-bridge";

/** 日志：DSH ctx.logger 优先；没有就只在 warn/error 时写 console（不喷 stdout）。 */
export function makeLogger(ctx) {
  const logger = ctx === null || ctx === undefined ? undefined : ctx.logger;
  const emit = (level, message, error) => {
    try {
      if (logger !== undefined && logger !== null && typeof logger[level] === "function") {
        logger[level](`[dsh-tray-bridge] ${message}`, error === undefined ? "" : error);
      } else if (level === "error" || level === "warn") {
        console[level](`[dsh-tray-bridge] ${message}`, error === undefined ? "" : error);
      }
    } catch {
      /* 日志不中断主流程 */
    }
  };
  return {
    debug: (message, error) => emit("debug", message, error),
    info: (message, error) => emit("info", message, error),
    warn: (message, error) => emit("warn", message, error),
    error: (message, error) => emit("error", message, error),
  };
}

/** loopback 守卫（与 dsh-cds 的 isLoopbackRequest 同款；反 CSRF，不是授权边界）。 */
export function isLoopbackRequest(req) {
  const address = req?.socket?.remoteAddress;
  if (address !== "127.0.0.1" && address !== "::1" && address !== "::ffff:127.0.0.1") return false;
  const host = req?.headers?.host;
  if (typeof host !== "string") return false;
  let hostUrl;
  try {
    hostUrl = new URL("http://" + host);
  } catch {
    return false;
  }
  if (hostUrl.hostname !== "127.0.0.1" && hostUrl.hostname !== "localhost" && hostUrl.hostname !== "[::1]") return false;
  if (req.headers["sec-fetch-site"] === "cross-site") return false;
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  try {
    return new URL(origin).host === hostUrl.host;
  } catch {
    return false;
  }
}

export function writeJson(res, status, body, extraHeaders = {}) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", ...extraHeaders });
  res.end(JSON.stringify(body));
}

/** 通用路由守卫：非回环 403、方法不允许 405。通过返回 true（已写好拒绝响应时返回 false）。 */
export function allowRequest(req, res, methods) {
  if (!isLoopbackRequest(req)) {
    writeJson(res, 403, { error: "loopback requests only" });
    return false;
  }
  if (!methods.includes(req.method)) {
    writeJson(res, 405, { error: "method not allowed" });
    return false;
  }
  return true;
}

export async function readJsonBody(req, maxBytes = 8 * 1024) {
  if (req === null || typeof req !== "object" || typeof req[Symbol.asyncIterator] !== "function") return undefined;
  const chunks = [];
  let size = 0;
  let oversized = false;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) {
      oversized = true;
      break;
    }
    chunks.push(chunk);
  }
  if (oversized) return undefined;
  if (chunks.length === 0) return {};
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return value === null || typeof value === "object" ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 活跃任务计数：与桌面宿主 hasDesktopActiveTasks 同款口径（agents 的 running /
 * inbox 待处理 + jobs 的 running/stopping）。ctx 服务缺失时返回 0（不拦）。
 */
export function countActiveWork(ctx) {
  let count = 0;
  try {
    const get = typeof ctx?.get === "function" ? (key) => ctx.get(key) : () => undefined;
    const agentService = get("agents");
    const jobs = get("jobs");
    const list = typeof agentService?.list === "function" ? agentService.list() : [];
    const agents = Array.isArray(list) ? list : [];
    const seenJobs = new Set();
    for (const owner of [undefined, ...agents]) {
      let rows = [];
      try {
        if (typeof jobs?.list === "function") rows = jobs.list(owner?.id);
      } catch {
        rows = [];
      }
      if (Array.isArray(rows)) {
        for (const job of rows) {
          if (job?.status !== "running" && job?.status !== "stopping") continue;
          // jobs.list(undefined) 是全局名册，jobs.list(agentId) 是成员视图，两者
          // 可能把同一个 job 返回多次——按 id（无 id 按对象本身）去重再计数。
          const key = typeof job?.id === "string" || typeof job?.id === "number" ? job.id : job;
          if (seenJobs.has(key)) continue;
          seenJobs.add(key);
          count += 1;
        }
      }
    }
    for (const agent of agents) {
      if (
        agent?.status === "running" ||
        (agent?.inbox?.nextTurn?.length ?? 0) > 0 ||
        (agent?.inbox?.nextStep?.length ?? 0) > 0
      ) {
        count += 1;
      }
    }
  } catch {
    return 0;
  }
  return count;
}

export function readOrigin(sctx, log) {
  try {
    const origin = sctx?.webServer?.getOrigin?.();
    return typeof origin === "string" && origin.length > 0 ? origin : "";
  } catch (error) {
    log.warn("读取 webServer origin 失败", error);
    return "";
  }
}

/** 已鉴权 GUI 入口：官方 webserver/entry-url 事件（同 dsh-cds/tray/index.js 正路）。 */
export function collectEntryUrl(ctx, sctx, log) {
  const origin = readOrigin(sctx, log);
  if (origin === "") return null;
  const entries = [];
  try {
    ctx.emit(ctx.webServer, "webserver/entry-url", origin, entries);
  } catch (error) {
    log.warn("拉取 webserver/entry-url 失败（保留裸 origin）", error);
    return null;
  }
  return pickEntryUrl(origin, entries);
}

/** 从 webserver/entry-url 的 entries 里挑出同源、恰好一个非空 token 的入口。 */
export function pickEntryUrl(origin, entries) {
  if (!Array.isArray(entries)) return null;
  const matched = entries.find((entry) => {
    if (entry === null || typeof entry !== "object" || typeof entry.url !== "string") return false;
    try {
      const url = new URL(entry.url);
      const root = new URL(origin);
      return (
        url.origin === root.origin &&
        url.pathname === root.pathname &&
        url.searchParams.getAll("token").length === 1 &&
        url.searchParams.get("token") !== ""
      );
    } catch {
      return false;
    }
  });
  return matched === undefined ? null : matched.url;
}
