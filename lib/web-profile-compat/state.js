// dsh-tray-bridge / lib/web-profile-compat/state.js —— policy.json / state.json 读取与规范化
//
// policy.json 由用户手写（校验失败抛错）；state.json 是机器状态（宽松规范化，坏字段降级为空）。

import { existsSync, readFileSync } from "node:fs";

import { compatPaths } from "./constants.js";
import { atomicWriteJson, readJsonSafe } from "./fsutil.js";
import { validatePolicy } from "./policy.js";

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringList(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const list = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const text = item.trim();
    if (text === "" || seen.has(text)) continue;
    seen.add(text);
    list.push(text);
  }
  return list;
}

/** 规范化 state.json 内容（坏字段降级为空，不抛错）。 */
export function normalizeState(raw) {
  const value = isPlainObject(raw) ? raw : {};
  const managedRaw = isPlainObject(value.managed) ? value.managed : {};
  const quarantine = {};
  if (isPlainObject(value.quarantine)) {
    for (const [rawName, entry] of Object.entries(value.quarantine)) {
      const name = typeof rawName === "string" ? rawName.trim() : "";
      if (name === "") continue;
      if (entry === true) {
        quarantine[name] = { version: null, at: null, reason: "probe-failed" };
      } else if (isPlainObject(entry)) {
        quarantine[name] = {
          version: typeof entry.version === "string" && entry.version !== "" ? entry.version : null,
          at: typeof entry.at === "string" && entry.at !== "" ? entry.at : null,
          reason: typeof entry.reason === "string" && entry.reason !== "" ? entry.reason : "probe-failed",
        };
      }
    }
  }
  let lastApply = null;
  if (isPlainObject(value.lastApply)) {
    lastApply = {
      ...value.lastApply,
      at: typeof value.lastApply.at === "string" ? value.lastApply.at : null,
      fingerprint: typeof value.lastApply.fingerprint === "string" ? value.lastApply.fingerprint : null,
      bundles: stringList(value.lastApply.bundles),
      quarantined: stringList(value.lastApply.quarantined),
    };
  }
  return {
    version: 1,
    managed: {
      bundles: stringList(managedRaw.bundles),
      dependencies: stringList(managedRaw.dependencies),
    },
    quarantine,
    overlayEntries: stringList(value.overlayEntries),
    lastApply,
  };
}

/** 默认空状态。 */
export function emptyState() {
  return normalizeState({});
}

/**
 * 读取并校验用户策略；文件不存在返回空策略，非法 JSON/结构抛错。
 * @param {string} dshHome
 */
export function loadPolicy(dshHome) {
  const { policyPath } = compatPaths(dshHome);
  if (!existsSync(policyPath)) return validatePolicy(undefined);
  let raw;
  try {
    raw = readFileSync(policyPath, "utf8");
  } catch (error) {
    throw new Error(`读取 ${policyPath} 失败：${error instanceof Error ? error.message : String(error)}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`policy.json 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`);
  }
  return validatePolicy(parsed);
}

export function readState(dshHome) {
  return normalizeState(readJsonSafe(compatPaths(dshHome).statePath));
}

export function writeState(dshHome, state) {
  atomicWriteJson(compatPaths(dshHome).statePath, normalizeState(state));
}

/** 合并新的隔离条目到现有隔离名单（返回新名单，不写盘）。 */
export function withQuarantine(quarantine, failures, at) {
  const next = { ...(isPlainObject(quarantine) ? quarantine : {}) };
  for (const failure of failures) {
    if (!isPlainObject(failure) || typeof failure.name !== "string" || failure.name.trim() === "") continue;
    next[failure.name] = {
      version: typeof failure.version === "string" && failure.version !== "" ? failure.version : null,
      at: typeof at === "string" ? at : new Date().toISOString(),
      reason: typeof failure.reason === "string" && failure.reason !== "" ? failure.reason : "probe-failed",
    };
  }
  return next;
}
