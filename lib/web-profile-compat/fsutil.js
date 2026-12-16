// dsh-tray-bridge / lib/web-profile-compat/fsutil.js —— 原子写、JSON 读取、带 token 的锁
//
// 锁文件 <DSH_HOME>/web-profile-compat/lock.json 用 wx 原子创建；内容含属主 token 与 pid。
// 陈旧锁（JSON 损坏 / 缺 token / 属主 pid 不存活）通过 rename 到唯一 tomb 后核对内容再回收，
// 释放时只删除 token 匹配的锁，避免误删别人的新锁。

import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { isPidAlive as processPidAlive } from "../journal.js";
import { compatPaths } from "./constants.js";

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseLock(raw) {
  if (typeof raw !== "string") return null;
  try {
    const value = JSON.parse(raw);
    return isPlainObject(value) ? value : null;
  } catch {
    return null;
  }
}

function lockIsStale(lock, isPidAlive) {
  if (lock === null) return true;
  if (typeof lock.token !== "string" || lock.token === "") return true;
  if (!Number.isInteger(lock.pid) || lock.pid <= 0) return true;
  return !isPidAlive(lock.pid);
}

function lockBusyError(lock) {
  const owner = lock === null ? "锁文件损坏" : `pid ${lock.pid}, token ${lock.token}`;
  const error = new Error(`另一个 web-profile-compat 操作正在进行（${owner}）`);
  error.code = "lock-busy";
  error.owner = lock;
  return error;
}

/** 读取文件文本；不存在或不可读返回 null。 */
export function readTextFile(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** 宽松读取 JSON 对象；缺失/非法/非对象返回 null。 */
export function readJsonSafe(path) {
  const text = readTextFile(path);
  if (text === null) return null;
  try {
    const value = JSON.parse(text);
    return isPlainObject(value) ? value : null;
  } catch {
    return null;
  }
}

/** 同目录临时文件 + rename 原子写（string 或 Buffer）。 */
export function atomicWriteFile(path, data, options = {}) {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(String(data), "utf8");
  writeFileSync(temp, buffer, { mode: options.mode ?? 0o600 });
  try {
    renameSync(temp, path);
  } catch (error) {
    try {
      rmSync(temp, { force: true });
    } catch {
      /* best-effort */
    }
    throw error;
  }
}

export function atomicWriteJson(path, value) {
  atomicWriteFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * 获取操作锁；陈旧锁可自动回收，活跃锁抛 code="lock-busy"。
 * @param {string} dshHome
 * @param {{ token?: string, pid?: number, isPidAlive?: (pid:number)=>boolean, now?: ()=>number|Date }} options
 */
export function acquireLock(dshHome, options = {}) {
  const { lockPath } = compatPaths(dshHome);
  const token = typeof options.token === "string" && options.token !== "" ? options.token : randomUUID();
  const pid = Number.isInteger(options.pid) ? options.pid : process.pid;
  const isPidAlive = typeof options.isPidAlive === "function" ? options.isPidAlive : processPidAlive;
  const now = typeof options.now === "function" ? options.now : () => Date.now();
  mkdirSync(dirname(lockPath), { recursive: true });
  const timestamp = now();
  const payload = {
    version: 1,
    token,
    pid,
    startedAt: new Date(timestamp instanceof Date ? timestamp.getTime() : timestamp).toISOString(),
  };
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      writeFileSync(lockPath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
      return { token, pid, lockPath };
    } catch (error) {
      if (error === null || typeof error !== "object" || error.code !== "EEXIST") throw error;
    }
    let raw;
    try {
      raw = readFileSync(lockPath, "utf8");
    } catch (error) {
      if (error !== null && typeof error === "object" && error.code === "ENOENT") continue;
      throw error;
    }
    const existing = parseLock(raw);
    if (!lockIsStale(existing, isPidAlive)) throw lockBusyError(existing);

    // 陈旧锁：原子 rename 到唯一 tomb，再核对搬走的确实是刚才判定的陈旧锁。
    const tomb = `${lockPath}.stale-${token}-${attempt}`;
    try {
      renameSync(lockPath, tomb);
    } catch (error) {
      if (error !== null && typeof error === "object" && error.code === "ENOENT") continue;
      throw error;
    }
    let movedRaw = null;
    let moved = null;
    try {
      movedRaw = readFileSync(tomb, "utf8");
      moved = parseLock(movedRaw);
    } catch {
      movedRaw = null;
      moved = null;
    }
    if (!lockIsStale(moved, isPidAlive)) {
      // 期间别的进程已拿到新锁：尽力按 wx 放回（不覆盖更新者），按占用报错。
      try {
        writeFileSync(lockPath, movedRaw ?? "", { encoding: "utf8", flag: "wx", mode: 0o600 });
      } catch {
        /* 已有新锁占位则保持现状 */
      }
      try {
        rmSync(tomb, { force: true });
      } catch {
        /* best-effort */
      }
      throw lockBusyError(moved);
    }
    try {
      rmSync(tomb, { force: true });
    } catch {
      /* best-effort */
    }
  }
  throw lockBusyError(null);
}

/** 仅当锁仍属于该 token 时删除；返回是否删除。 */
export function releaseLock(dshHome, token) {
  const { lockPath } = compatPaths(dshHome);
  const lock = parseLock(readTextFile(lockPath));
  if (lock === null || lock.token !== token) return false;
  try {
    rmSync(lockPath, { force: true });
    return true;
  } catch {
    return false;
  }
}

/** 当前锁属主（无效/不存在返回 null）。 */
export function readLockOwner(dshHome) {
  return parseLock(readTextFile(compatPaths(dshHome).lockPath));
}
