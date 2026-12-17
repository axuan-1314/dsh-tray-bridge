// dsh-tray-bridge / lib/profile-cleanup.js —— 卸载后清理 profile 残留的包链接
//
// Windows 下从 link: 安装后卸载时，pnpm 可能遗留 <profile>/node_modules/dsh-tray-bridge
// 的 junction；下次安装会因无法覆盖该目录而失败（EPERM）。插件在 dispose 后等待
// package.json 不再声明本插件，再移除残留的目录项（只删链接本身，不触碰链接目标）。

import { lstatSync, readFileSync, rmdirSync, rmSync, unlinkSync } from "node:fs";
import { join } from "node:path";

export const PROFILE_PLUGIN_NAME = "dsh-tray-bridge";
const DEFAULT_INTERVAL_MS = 250;
const DEFAULT_TIMEOUT_MS = 30_000;

function safeLog(log, message) {
  try {
    if (log !== null && typeof log === "object" && typeof log.info === "function") {
      log.info(message);
    }
  } catch {
    /* ignore */
  }
}

function readProfileManifest(profileDir) {
  try {
    const data = JSON.parse(readFileSync(join(profileDir, "package.json"), "utf8"));
    return data !== null && typeof data === "object" && !Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

/** 判断 profile 是否仍声明本插件（依赖或 bundle 列表）。未知清单按“仍在用”保守处理。 */
export function isPluginReferenced(manifest, name = PROFILE_PLUGIN_NAME) {
  if (manifest === null || typeof manifest !== "object") return true;
  for (const field of ["dependencies", "devDependencies", "optionalDependencies"]) {
    const deps = manifest[field];
    if (deps !== null && typeof deps === "object" && Object.prototype.hasOwnProperty.call(deps, name)) {
      return true;
    }
  }
  const bundles = manifest?.dsh?.profile?.bundles;
  return Array.isArray(bundles) && bundles.includes(name);
}

/**
 * 移除 profile/node_modules/<name> 的残留目录项。
 * 对符号链接 / junction 只删除链接本身，不遍历链接目标；真实目录仅在包名匹配时删除。
 */
export function removeStaleProfilePackage(profileDir, name = PROFILE_PLUGIN_NAME) {
  const target = join(profileDir, "node_modules", name);
  let stat;
  try {
    stat = lstatSync(target);
  } catch (error) {
    return { removed: false, reason: error?.code === "ENOENT" ? "absent" : "lstat-failed" };
  }
  if (stat.isSymbolicLink()) {
    try {
      rmdirSync(target);
      return { removed: true, kind: "link" };
    } catch {
      try {
        unlinkSync(target);
        return { removed: true, kind: "link" };
      } catch {
        return { removed: false, reason: "remove-failed" };
      }
    }
  }
  if (stat.isDirectory()) {
    try {
      const manifest = JSON.parse(readFileSync(join(target, "package.json"), "utf8"));
      if (manifest?.name !== name) return { removed: false, reason: "not-package" };
    } catch {
      return { removed: false, reason: "unreadable" };
    }
    try {
      rmSync(target, { recursive: true, force: true });
      return { removed: true, kind: "directory" };
    } catch {
      return { removed: false, reason: "remove-failed" };
    }
  }
  return { removed: false, reason: "not-directory" };
}

/**
 * 在插件卸载（dispose）后轮询 profile 清单：一旦依赖与 bundle 都不再声明本插件，
 * 清理可能残留的 node_modules 目录项。返回停止函数；定时器不阻止进程退出。
 */
export function scheduleStaleProfileCleanup(profileDir, options = {}) {
  if (typeof profileDir !== "string" || profileDir.length === 0) return () => {};
  const name = typeof options.name === "string" && options.name.length > 0 ? options.name : PROFILE_PLUGIN_NAME;
  const intervalMs =
    Number.isFinite(options.intervalMs) && options.intervalMs > 0 ? options.intervalMs : DEFAULT_INTERVAL_MS;
  const timeoutMs =
    Number.isFinite(options.timeoutMs) && options.timeoutMs >= 0 ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
  const log = options.log ?? null;
  let stopped = false;
  let timer = null;
  const deadline = Date.now() + timeoutMs;
  const stop = () => {
    stopped = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
  const tick = () => {
    timer = null;
    if (stopped) return;
    const manifest = readProfileManifest(profileDir);
    if (manifest !== null && !isPluginReferenced(manifest, name)) {
      const result = removeStaleProfilePackage(profileDir, name);
      if (result.removed) safeLog(log, `uninstall cleanup: removed stale profile package entry (${result.kind})`);
      stop();
      return;
    }
    if (Date.now() >= deadline) {
      stop();
      return;
    }
    timer = setTimeout(tick, intervalMs);
    if (typeof timer.unref === "function") timer.unref();
  };
  timer = setTimeout(tick, intervalMs);
  if (typeof timer.unref === "function") timer.unref();
  return stop;
}
