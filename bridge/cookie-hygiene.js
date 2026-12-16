// ═══════════════════════════════════════════════════════════════════════════════
// dsh-tray-bridge / bridge/cookie-hygiene.js —— 启动期陈年内核认证 cookie 清理
//
// 背景（2026-10-31 启动事故）：内核 web 认证 cookie 名 = COOKIE_PREFIX +
// sha256(authority)，authority 是 Host 头（含端口），而内核每次启动随机换端口 →
// 每次启动种一条新名的 dsh-auth-* cookie（30 天 Max-Age，HttpOnly）。Chromium
// 按域名聚合，壳在 connectDesktopWelcome 握手时把历史 cookie 全量带上；
// 攒到 ~71 条（≈16KB）就超过内核 Node 服务端 16KB 请求头上限 → 内核拒答 →
// 官方壳抛 "desktop welcome: Web authentication failed"。且每次失败启动还会再
// 种一条，越攒越快；官方 rc.5 无任何自愈机制。
//
// 清理规则（与内核 max-age 取值无关、永不误删本轮新种的 cookie）：
//   只看 dsh-auth-* 前缀；以其中「剩余有效期最长」的一条为基准，删除比基准早
//   超过保留窗口（默认 24h）的其它条目。刚 mint 的 cookie 剩余有效期必然并列
//   最长（同一 max-age），天然免杀——即使 whenReady 晚于内核 mint（正常运行不
//   可能，防御性兜底），最坏也只是少删一轮。基准自校准，内核将来改 max-age
//   也不受影响。
//
// 本模块不 import electron：session 由调用方注入（与 runtime.js 同套路），
// node --test 用替身直接覆盖。上层用动态 import 加载：本文件缺失/失败只记日志，
// 不影响宿主。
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
 * 计算要删除的陈年 dsh-auth cookie。纯函数，不碰任何 I/O。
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
    /* 日志写入失败不影响宿主 */
  }
}

/**
 * 启动期清理入口。session 是 Electron 的 session 模块对象（或等价替身）。
 * 任何失败只记日志，不影响宿主。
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
