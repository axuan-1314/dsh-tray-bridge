// dsh-tray-bridge / lib/web-profile-compat/transaction.js —— 单槽事务快照/恢复/清理
//
// 数据目录 <DSH_HOME>/web-profile-compat/transaction/ 只允许一个快照：
//   · 先建目录、写快照文件，最后原子写 tx.json（ready 标记）；
//   · 没有 tx.json 的残留目录 = 快照未完成（尚未改 web profile），可安全丢弃；
//   · 恢复：把快照文件写回原位（existed=false 的删除），事务目录保留到官方 install 对齐成功后再清理；
//   · 成功后直接删除事务目录（不保留历史备份）。

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { join } from "node:path";

import { compatPaths } from "./constants.js";
import { atomicWriteFile, atomicWriteJson, readJsonSafe } from "./fsutil.js";
import { OVERLAY_PATCH_FILENAME, OVERLAY_PACKAGE_FILENAME } from "./overlay.js";

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function transactionPaths(dshHome) {
  const paths = compatPaths(dshHome);
  return {
    ...paths,
    txDir: paths.transactionDir,
    metaPath: join(paths.transactionDir, "tx.json"),
    snapshotDir: join(paths.transactionDir, "snapshot"),
  };
}

/**
 * 创建单槽事务快照并写 ready 标记 tx.json。
 * 若事务目录已存在抛 code="transaction-exists"。
 */
export function createTransaction(dshHome, options = {}) {
  const paths = compatPaths(dshHome);
  const { txDir, metaPath, snapshotDir } = transactionPaths(dshHome);
  if (existsSync(txDir)) {
    const error = new Error("存在未完成的事务快照，请先运行 recover（node scripts/web-profile-compat.mjs recover）");
    error.code = "transaction-exists";
    throw error;
  }
  const token = typeof options.token === "string" && options.token !== "" ? options.token : null;
  const webProfileDir = options.webProfileDir;
  if (typeof webProfileDir !== "string" || webProfileDir === "") {
    throw new TypeError("createTransaction: webProfileDir is required");
  }
  const now = typeof options.now === "function" ? options.now() : options.now ?? Date.now();
  const createdAt = new Date(now instanceof Date ? now.getTime() : now).toISOString();

  mkdirSync(snapshotDir, { recursive: true });
  const definitions = [
    { key: "web-package.json", source: join(webProfileDir, "package.json") },
    { key: "web-pnpm-lock.yaml", source: join(webProfileDir, "pnpm-lock.yaml") },
    { key: "state.json", source: paths.statePath },
    { key: "overlay-package.json", source: join(paths.overlayDir, OVERLAY_PACKAGE_FILENAME) },
    { key: "overlay-cordis.patch.yml", source: join(paths.overlayDir, OVERLAY_PATCH_FILENAME) },
  ];
  const entries = [];
  for (const definition of definitions) {
    const existed = isFile(definition.source);
    const snapshot = `snapshot/${definition.key}`;
    if (existed) copyFileSync(definition.source, join(txDir, snapshot));
    entries.push({ key: definition.key, source: definition.source, existed, snapshot });
  }
  const meta = {
    version: 1,
    token,
    createdAt,
    dshHome,
    webProfileDir,
    overlayDir: paths.overlayDir,
    statePath: paths.statePath,
    entries,
  };
  // 最后原子写 ready 标记：在此之前崩溃只留下可丢弃的不完整目录。
  atomicWriteJson(metaPath, meta);
  return meta;
}

/**
 * 读取事务目录状态：{ exists:false } | { exists:true, state:"incomplete" } | { exists:true, state:"ready", meta }。
 */
export function readTransaction(dshHome) {
  const { txDir, metaPath } = transactionPaths(dshHome);
  if (!existsSync(txDir)) return { exists: false, state: "absent" };
  const meta = readJsonSafe(metaPath);
  if (
    meta === null ||
    meta.version !== 1 ||
    typeof meta.webProfileDir !== "string" ||
    meta.webProfileDir === "" ||
    !Array.isArray(meta.entries) ||
    !meta.entries.every(
      (entry) =>
        isPlainObject(entry) &&
        typeof entry.key === "string" &&
        typeof entry.source === "string" &&
        typeof entry.existed === "boolean" &&
        typeof entry.snapshot === "string" &&
        !entry.snapshot.includes("..") &&
        !entry.snapshot.startsWith("/") &&
        !entry.snapshot.startsWith("\\"),
    )
  ) {
    return { exists: true, state: "incomplete" };
  }
  return { exists: true, state: "ready", meta };
}

/**
 * 把事务快照写回原位；事务目录保留（由调用方在 install 对齐成功后 clearTransaction）。
 * 不完整事务目录（无 tx.json）直接丢弃。返回 { restored, meta?, discardedIncomplete? }。
 */
export function restoreTransactionFiles(dshHome) {
  const { txDir } = transactionPaths(dshHome);
  const info = readTransaction(dshHome);
  if (!info.exists) return { restored: false };
  if (info.state === "incomplete") {
    rmSync(txDir, { recursive: true, force: true });
    return { restored: false, discardedIncomplete: true };
  }
  const { meta } = info;
  for (const entry of meta.entries) {
    if (entry.existed) {
      const snapshotPath = join(txDir, entry.snapshot);
      let bytes;
      try {
        bytes = readFileSync(snapshotPath);
      } catch (error) {
        throw new Error(`事务快照缺少文件 ${entry.snapshot}（${error instanceof Error ? error.message : String(error)}）`);
      }
      atomicWriteFile(entry.source, bytes);
    } else {
      rmSync(entry.source, { force: true });
    }
  }
  // overlayed 文件都不存在时顺手清掉空目录（目录非空则保留）。
  const overlayDir = typeof meta.overlayDir === "string" ? meta.overlayDir : null;
  if (overlayDir !== null) {
    try {
      rmdirSync(overlayDir);
    } catch {
      /* 非空或不存在 */
    }
  }
  return { restored: true, meta };
}

/** 删除事务目录（提交成功或恢复+install 成功后调用）。 */
export function clearTransaction(dshHome) {
  const { txDir } = transactionPaths(dshHome);
  rmSync(txDir, { recursive: true, force: true });
}

/** 事务目录路径（测试/诊断用）。 */
export function transactionDirFor(dshHome) {
  return transactionPaths(dshHome).txDir;
}
