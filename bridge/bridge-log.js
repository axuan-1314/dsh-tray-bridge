// ═══════════════════════════════════════════════════════════════════════════════
// dsh-tray-bridge / bridge/bridge-log.js —— 壳内 bridge 的落盘日志（无 electron 依赖）
//
// 为什么存在（2026-11-15 复查 A3 坐实）：官方壳主进程没有任何 console 落盘机制
// （rc.3 main.js 全文核实：无 console 重定向、无 electron-log；app.setAppLogsPath
// 只设目录；RendererConsoleTail 只抓渲染进程 error 进 crash 报告；logs/ 目录只有
// crash-*.log 与 update-cleanup.jsonl）。Windows GUI 进程无 stdout——桥的
// console.* 在生产等于不可见，出问题只能靠「托盘菜单少三项」感知。
//
// 本模块把桥的关键事件写进 <DSH_HOME>/tray-bridge/bridge.log（与 state.js 的 shell-bridge.json
// 同目录），同时镜像 console（开发态直跑可见；打包后镜像无副作用）。64KB 单文件
// 上限，超出上限时保留尾部（日志是诊断面不是台账，丢旧保新）。
//
// 约束：日志写入失败不影响宿主——任何 I/O 失败静默吞（与 runtime.js 同纪律）。
// ═══════════════════════════════════════════════════════════════════════════════

import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { resolveHomeDir } from "./web-service-state.js";

export const BRIDGE_LOG_FILE = "bridge.log";

/** 单文件上限（字节）：超出上限时保留尾部。 */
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

/** 超出上限时保留尾部：起点对齐到下一行首，避免劈开多字节字符或留半行残片。 */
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
 *   mirrorConsole  镜像 console（缺省 true；测试关掉避免重复输出）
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
      /* 日志写入失败不影响宿主：目录不可写/磁盘满/权限一律静默 */
    }
  }

  return {
    log: (message, error) => write("log", message, error),
    warn: (message, error) => write("warn", message, error),
    error: (message, error) => write("error", message, error),
  };
}
