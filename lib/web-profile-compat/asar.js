// dsh-tray-bridge / lib/web-profile-compat/asar.js —— 只读 asar 条目访问（packed 安装布局解析 manifest）
//
// 普通 Node 的 fs 看不到 app.asar 内部；这里按 Chromium pickle 头解析 asar 目录，
// 读取任意条目文本（unpacked 条目从 app.asar.unpacked 取真实字节）。
// 结构与 lib/installer.js 的 asar 头解析保持一致（offset 兼容数字与十进制字符串）。

import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";

const MAX_ASAR_HEADER_BYTES = 64 * 1024 * 1024;
const indexCache = new Map();

function toPosix(value) {
  return String(value).replace(/\\/g, "/");
}

/**
 * 把虚拟路径拆成 asar 文件与内部路径（正斜杠）。
 * 例：D:\x\resources\app.asar\dsh\a\package.json → { asarPath: "D:\\x\\resources\\app.asar", innerPath: "dsh/a/package.json" }
 * 不含 .asar 段返回 null。
 */
export function splitAsarPath(value) {
  if (typeof value !== "string" || value === "") return null;
  const text = value;
  const lower = text.toLowerCase();
  let index = 0;
  while ((index = lower.indexOf(".asar", index)) !== -1) {
    const next = text[index + 5];
    if (next === "\\" || next === "/") {
      return {
        asarPath: text.slice(0, index + 5),
        innerPath: text.slice(index + 6).replace(/\\/g, "/"),
      };
    }
    index += 5;
  }
  return null;
}

function readAsarIndex(asarPath) {
  const stat = statSync(asarPath);
  const cached = indexCache.get(asarPath);
  if (cached !== undefined && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) return cached;
  const fd = openSync(asarPath, "r");
  try {
    if (stat.size < 8) throw new Error(`invalid asar header: file is too small (${stat.size} bytes)`);
    const sizeBuf = Buffer.alloc(8);
    if (readSync(fd, sizeBuf, 0, 8, 0) !== 8) throw new Error("invalid asar header: short read on outer header");
    const headerSize = sizeBuf.readUInt32LE(4);
    if (headerSize < 8 || headerSize > stat.size - 8 || headerSize > MAX_ASAR_HEADER_BYTES) {
      throw new Error(`invalid asar header: headerSize ${headerSize} out of range (file is ${stat.size} bytes)`);
    }
    const headerBuf = Buffer.alloc(headerSize);
    if (readSync(fd, headerBuf, 0, headerSize, 8) !== headerSize) {
      throw new Error("invalid asar header: short read on header payload");
    }
    const jsonLength = headerBuf.readUInt32LE(4);
    if (jsonLength < 0 || 8 + jsonLength > headerSize) {
      throw new Error(`invalid asar header: jsonLength ${jsonLength} out of range (headerSize ${headerSize})`);
    }
    const header = JSON.parse(headerBuf.toString("utf8", 8, 8 + jsonLength));
    if (header === null || typeof header !== "object") throw new Error("invalid asar header: JSON root is not an object");
    const index = { header, contentBase: 8 + headerSize, fileSize: stat.size, size: stat.size, mtimeMs: stat.mtimeMs };
    indexCache.set(asarPath, index);
    return index;
  } finally {
    closeSync(fd);
  }
}

function lookupEntry(header, innerPath) {
  if (typeof innerPath !== "string") return null;
  const text = innerPath.replace(/\\/g, "/");
  const parts = text.split("/").filter((part) => part !== "");
  let node = header;
  for (const part of parts) {
    if (part === "." || part === ".." || part.includes(":")) return null;
    if (node === null || typeof node !== "object" || node.files === undefined || node.files === null) return null;
    if (!Object.prototype.hasOwnProperty.call(node.files, part)) return null;
    node = node.files[part];
  }
  return node;
}

/** asar 内条目是否存在（文件或目录）。文件系统错误会抛出。 */
export function asarEntryExists(asarPath, innerPath) {
  try {
    const index = readAsarIndex(asarPath);
    return lookupEntry(index.header, innerPath) !== null;
  } catch (error) {
    if (error !== null && typeof error === "object" && error.code === "ENOENT") return false;
    throw error;
  }
}

/**
 * 读取 asar 内文件内容；条目不存在返回 null。
 */
export function readFileFromAsar(asarPath, innerPath) {
  const index = readAsarIndex(asarPath);
  const entry = lookupEntry(index.header, innerPath);
  if (entry === null || typeof entry !== "object") return null;
  if (entry.files !== undefined) return null;
  if (entry.unpacked === true) {
    const unpackedPath = join(`${asarPath}.unpacked`, ...toPosix(innerPath).split("/").filter((part) => part !== ""));
    return readFileSync(unpackedPath);
  }
  const offset = typeof entry.offset === "number" ? entry.offset : Number(entry.offset);
  if (typeof entry.size !== "number" || entry.size < 0 || !Number.isFinite(offset) || offset < 0) {
    throw new Error(`unsupported asar entry shape: ${innerPath}`);
  }
  const start = index.contentBase + offset;
  if (start + entry.size > index.fileSize) {
    throw new Error(`truncated asar entry: ${innerPath} (need ${entry.size} bytes at ${start}, file is ${index.fileSize})`);
  }
  const fd = openSync(asarPath, "r");
  try {
    const buffer = Buffer.alloc(entry.size);
    const bytesRead = entry.size === 0 ? 0 : readSync(fd, buffer, 0, entry.size, start);
    if (bytesRead !== entry.size) {
      throw new Error(`short read for ${innerPath}: got ${bytesRead}, want ${entry.size}`);
    }
    return buffer;
  } finally {
    closeSync(fd);
  }
}

/** 虚拟路径（可含 app.asar 段）是否存在。 */
export function virtualFileExists(path) {
  const parts = splitAsarPath(path);
  if (parts !== null) {
    if (parts.innerPath === "") return existsSync(parts.asarPath);
    try {
      return asarEntryExists(parts.asarPath, parts.innerPath);
    } catch {
      return false;
    }
  }
  return existsSync(path);
}

/** 读取虚拟路径文本（支持 app.asar 段）；不存在/不可读抛错。 */
export function readVirtualText(path) {
  const parts = splitAsarPath(path);
  if (parts !== null) {
    const buffer = readFileFromAsar(parts.asarPath, parts.innerPath);
    if (buffer === null) {
      const error = new Error(`ENOENT: ${path}`);
      error.code = "ENOENT";
      throw error;
    }
    return buffer.toString("utf8");
  }
  return readFileSync(path, "utf8");
}
