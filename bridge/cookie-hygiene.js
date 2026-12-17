// ═══════════════════════════════════════════════════════════════════════════════
// dsh-tray-bridge / bridge/cookie-hygiene.js —— 启动期陈年内核认证 cookie 清理
//
// 内核 web 认证 cookie 名由 COOKIE_PREFIX + sha256(authority) 组成，authority 含
// 端口，而内核每次启动使用随机端口，因此每次启动都会新增一条 dsh-auth-* cookie
// （30 天 Max-Age，HttpOnly）。Chromium 按域名聚合，壳在 connectDesktopWelcome
// 握手时会携带全部历史 cookie；累计约 71 条（约 16KB）会超过内核 Node 服务端
// 16KB 请求头上限，导致认证失败，且每次失败启动仍会继续新增 cookie。
//
// 清理规则：仅处理 dsh-auth-* 前缀；以剩余有效期最长的一条为基准，删除比基准早
// 超过保留窗口（默认 24h）的条目。本轮新写入的 cookie 剩余有效期最长，不会被删除。
//
// 本模块不 import electron：session 由调用方注入，测试直接覆盖。
// 上层动态 import 加载；本文件缺失或执行失败只记录日志，不得影响宿主。
// ═══════════════════════════════════════════════════════════════════════════════

/** 内核认证 cookie 名前缀（与 dsh-client-connection 的 COOKIE_PREFIX 一致）。 */
export const DSH_AUTH_COOKIE_PREFIX = "dsh-auth-";

/** 保留窗口：剩余有效期与最新一条相差在此窗口内的都保留（默认 24h）。 */
export const KEEP_WINDOW_MS = 24 * 60 * 60 * 1000;

function expiresMs(cookie) {
  const value = cookie?.expirationDate;
  return typeof value === "number" && Number.isFinite(value) ? value * 1000 : 0;
}

/**
 * 计算要删除的陈年 dsh-auth cookie。纯函数，不执行任何 I/O 操作。
 *
 * 缺 expirationDate 的条目按 0 处理（内核认证 cookie 恒带 Max-Age，此分支只为
 * 防御未知形态；被删也无害——会话级 cookie 本来就不跨重启）。
 *
 * @param {unknown} cookies - Chromium cookie 快照数组（expirationDate 单位秒）。
 * @param {number} [keepWindowMs] - 保留窗口，默认 KEEP_WINDOW_MS。
 * @returns {Array<object>} 待删除条目（保持传入顺序）。
 */
export function planStaleAuthCookiePurge(cookies, keepWindowMs = KEEP_WINDOW_MS) {
  const rows = (Array.isArray(cookies) ? cookies : []).filter(
    (cookie) =>
      cookie !== null &&
      typeof cookie === "object" &&
      typeof cookie.name === "string" &&
      cookie.name.startsWith(DSH_AUTH_COOKIE_PREFIX),
  );
  if (rows.length <= 1) return [];
  let newest = -Infinity;
  for (const row of rows) {
    const value = expiresMs(row);
    if (value > newest) newest = value;
  }
  const threshold = newest - keepWindowMs;
  return rows.filter((row) => expiresMs(row) < threshold);
}

/** cookie 快照 → session.cookies.remove(url, name) 所需的 url。 */
export function cookieRemovalUrl(cookie) {
  const secure = cookie?.secure === true;
  const raw = cookie?.domain;
  const domain = typeof raw === "string" && raw.length > 0 ? raw.replace(/^\./, "") : "127.0.0.1";
  const path = typeof cookie?.path === "string" && cookie.path.startsWith("/") ? cookie.path : "/";
  return `${secure ? "https" : "http"}://${domain}${path}`;
}

function safeLog(logger, level, ...args) {
  try {
    const sink = typeof logger?.[level] === "function" ? logger[level] : null;
    if (sink !== null) sink.apply(logger, args);
  } catch {
    /* 日志失败不影响宿主 */
  }
}

/**
 * 启动期清理入口。session 是 Electron 的 session 模块对象（或等价替身）。
 * 任何失败仅记录日志，不得影响宿主运行。
 *
 * @param {{cookies?: {get?: Function, remove?: Function}}|null} session
 * @param {{log?: Function, error?: Function}} [logger]
 * @returns {Promise<number>} 删除条数；清理没跑成返回 -1。
 */
export async function purgeStaleAuthCookies(session, logger = console) {
  const jar = session !== null && typeof session === "object" ? session.cookies : void 0;
  if (jar === null || typeof jar !== "object" || typeof jar.get !== "function" || typeof jar.remove !== "function") {
    return -1;
  }
  try {
    const all = await jar.get.call(jar, {});
    const doomed = planStaleAuthCookiePurge(Array.isArray(all) ? all : []);
    let removed = 0;
    for (const cookie of doomed) {
      try {
        await jar.remove.call(jar, cookieRemovalUrl(cookie), cookie.name);
        removed += 1;
      } catch (error) {
        safeLog(logger, "error", `[dsh-tray-bridge] cookie remove failed (${cookie.name})`, error);
      }
    }
    if (doomed.length > 0) {
      safeLog(logger, "log", `[dsh-tray-bridge] purged ${String(removed)}/${String(doomed.length)} stale dsh-auth cookie(s)`);
    }
    return removed;
  } catch (error) {
    safeLog(logger, "error", "[dsh-tray-bridge] cookie purge failed", error);
    return -1;
  }
}
