// dsh-tray-bridge / lib/journal.js —— 运行数据目录与 helper 状态记录
//
// <DSH_HOME>/tray-bridge/ 下的文件：
//   shell-bridge.json  host 写给壳内桥的握手状态（见 lib/tray-bridge.js）
//   bridge.log         壳内桥落盘日志（bridge/bridge-log.js）
//   request.json       本次启用请求（host 写，helper 读）
//   journal.json       helper 的状态记录（host/helper 都写）
//
// 一律同步小文件 + 临时文件 rename；失败只向上抛，由调用方决定是否降级。

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const STORAGE_DIR_NAME = "tray-bridge";
export const SHELL_STATE_FILE = "shell-bridge.json";
export const BRIDGE_LOG_FILE = "bridge.log";
export const REQUEST_FILE = "request.json";
export const JOURNAL_FILE = "journal.json";

/** 与 host 插件同一口径：$DSH_HOME 优先，缺省 ~/.dsh。 */
export function resolveDshHome(env = process.env) {
  const value = env?.DSH_HOME;
  if (typeof value === "string" && value.trim() !== "") return value.trim();
  return join(homedir(), ".dsh");
}

export function storageDir(dshHome = resolveDshHome()) {
  return join(dshHome, STORAGE_DIR_NAME);
}

export function requestFilePath(dshHome) {
  return join(storageDir(dshHome), REQUEST_FILE);
}
export function journalFilePath(dshHome) {
  return join(storageDir(dshHome), JOURNAL_FILE);
}
export function bridgeLogFilePath(dshHome) {
  return join(storageDir(dshHome), BRIDGE_LOG_FILE);
}
export function shellStateFilePath(dshHome) {
  return join(storageDir(dshHome), SHELL_STATE_FILE);
}

/** 同目录临时文件 + rename，避免读者看到半段 JSON。 */
export function writeJsonAtomic(target, value) {
  mkdirSync(dirname(target), { recursive: true });
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temp, JSON.stringify(value, null, 2), { encoding: "utf8", mode: 0o600 });
  try {
    renameSync(temp, target);
  } catch (error) {
    try {
      rmSync(temp, { force: true });
    } catch {
      /* best-effort */
    }
    throw error;
  }
}

export function readJsonFile(path) {
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

export function readJournal(dshHome) {
  return readJsonFile(journalFilePath(dshHome));
}

export function writeJournal(dshHome, journal) {
  writeJsonAtomic(journalFilePath(dshHome), { ...journal, updatedAt: new Date().toISOString() });
}

export function updateJournal(dshHome, patch) {
  const previous = readJournal(dshHome) ?? {};
  const next = { ...previous, ...patch, updatedAt: new Date().toISOString() };
  writeJsonAtomic(journalFilePath(dshHome), next);
  return next;
}

export function writeRequest(dshHome, request) {
  writeJsonAtomic(requestFilePath(dshHome), request);
}

/** process.kill(pid,0) 判活：ESRCH→死；EPERM→活（同用户几乎不出现）。 */
export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error !== null && typeof error === "object" && error.code === "EPERM";
  }
}
