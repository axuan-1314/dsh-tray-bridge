// ═══════════════════════════════════════════════════════════════════════════════
// dsh-tray-bridge / bridge/bridge-log.js —— 壳内 bridge 的落盘日志（无 electron 依赖）
//
// 官方壳主进程未将 console 输出写入日志文件，Windows GUI 进程也没有 stdout，
// 桥运行期的事件因此无法直接查看。本模块把关键事件写入
// <DSH_HOME>/tray-bridge/bridge.log（与 state.js 的 shell-bridge.json 同目录），
// 同时镜像到 console（开发态可见）。单文件上限 64KB，超限时保留后半部分。
//
// 约束：所有日志 I/O 异常均静默忽略，日志写入失败不得影响宿主运行（与 runtime.js 一致）。
// ═══════════════════════════════════════════════════════════════════════════════

import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { resolveHomeDir } from "./web-service-state.js";

export const BRIDGE_LOG_FILE = "bridge.log";

/** 单文件上限（字节）：超限时截断前半部分并保留尾部。 */
export const BRIDGE_LOG_MAX_BYTES = 64 * 1024;

/** 与 state.js 的 shellStatePath 同目录（<DSH_HOME>/tray-bridge/）。 */
export function bridgeLogPath(home) {
  return join(resolveHomeDir(home), "tray-bridge", BRIDGE_LOG_FILE);
}

function formatLine(stamp, level, message, error) {
  // runtime.js 的 safeLog 在无错误时传 ""——空串与缺失同样视为无错误，避免行尾挂 " :: "。
  const detail = error === void 0 || error === null || error === ""
    ? ""
    : ` :: ${error instanceof Error && typeof error.stack === "string" ? error.stack : String(error)}`;
  return `[${stamp}] [${level}] ${typeof message === "string" ? message : String(message)}${detail}\n`;
}

/** 截断前半部分并保留尾部：起点对齐到下一行行首，避免破坏多字节字符或留下半行。 */
function rotateIfNeeded(file, maxBytes) {
  const stat = statSync(file);
  if (stat.size <= maxBytes) return;
  const buf = readFileSync(file);
  let start = Math.max(0, buf.length - Math.floor(maxBytes / 2));
  while (start < buf.length && buf[start] !== 0x0a) start += 1;
  start = Math.min(start + 1, buf.length);
  writeFileSync(file, Buffer.concat([Buffer.from("-- log truncated --\n"), buf.subarray(start)]));
}

/**
 * 造落盘日志。options 全可注入（node --test 用临时目录 + 小上限直测）：
 *   file           日志绝对路径（缺省 <DSH_HOME>/tray-bridge/bridge.log）
 *   maxBytes       上限（缺省 BRIDGE_LOG_MAX_BYTES；非法值回退缺省）
 *   mirrorConsole  镜像 console（默认 true；测试中可关闭）
 * @returns {{log: Function, warn: Function, error: Function}} log/warn/error(message, error?)
 */
export function createBridgeLog(options = {}) {
  const file = typeof options.file === "string" && options.file.length > 0 ? options.file : bridgeLogPath();
  const maxBytes = Number.isInteger(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : BRIDGE_LOG_MAX_BYTES;
  const mirror = options.mirrorConsole !== false;

  function write(level, message, error) {
    let line;
    try {
      // formatLine 也在保护范围内：坏 error 对象（抛错的 stack getter 等）不能穿透。
      line = formatLine(new Date().toISOString(), level, message, error);
    } catch {
      return;
    }
    if (mirror) {
      try {
        const sink = level === "error" ? console.error : level === "warn" ? console.warn : console.log;
        sink.call(console, line.trimEnd());
      } catch {
        /* 镜像失败不影响落盘 */
      }
    }
    try {
      mkdirSync(dirname(file), { recursive: true });
      appendFileSync(file, line);
      rotateIfNeeded(file, maxBytes);
    } catch {
      /* 日志写入不得影响宿主：目录不可写、磁盘已满或权限不足时静默忽略 */
    }
  }

  return {
    log: (message, error) => write("log", message, error),
    warn: (message, error) => write("warn", message, error),
    error: (message, error) => write("error", message, error),
  };
}
