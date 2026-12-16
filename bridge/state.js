// ═══════════════════════════════════════════════════════════════════════════════
// dsh-tray-bridge / bridge/state.js —— 壳内 bridge 读 host 状态文件（无 electron 依赖）
//
// host 半边（lib/tray-bridge.js）在 webServer 就绪后写：
//   <DSH_HOME>/tray-bridge/shell-bridge.json
//   { version, token, origin, guiUrl, hostPid, updatedAt }
//
// 这里只做「读到的文本是否可信」的纯校验：壳内 bridge 在点击菜单时读一次，
// 任何字段不合格都按「插件未就绪」处理（弹一次明确告警，不执行半截动作）。
// 文件名与 host 侧常量必须一致（测试校验）。
// ═══════════════════════════════════════════════════════════════════════════════

import { join } from "node:path";

import { resolveHomeDir } from "./web-service-state.js";

/** 与 lib/tray-bridge.js 的 SHELL_STATE_FILE 保持同值（两个文件会被分别装到
 *  插件包与 DSH 安装目录，不能互相 import）。 */
export const SHELL_STATE_FILE = "shell-bridge.json";

/** 默认路径：<DSH_HOME>/tray-bridge/shell-bridge.json（与 webServiceStatePath 同口径）。 */
export function shellStatePath(home) {
  return join(resolveHomeDir(home), "tray-bridge", SHELL_STATE_FILE);
}

function isHttpUrl(value) {
  if (typeof value !== "string" || value.length === 0) return false;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function isLoopbackOrigin(value) {
  if (!isHttpUrl(value)) return false;
  try {
    const url = new URL(value);
    return ["127.0.0.1", "localhost", "[::1]", "::1"].includes(url.hostname);
  } catch {
    return false;
  }
}

/**
 * 解析并校验状态文件文本。返回 null 表示不可用（坏 JSON/缺字段/origin 不是回环/
 * hostPid 非法）。不抛异常——菜单点击路径永远不该因为一个坏文件导致崩溃。
 */
export function parseShellState(text) {
  if (typeof text !== "string" || text.length === 0) return null;
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const { token, origin, guiUrl, hostPid } = value;
  if (typeof token !== "string" || token.length === 0) return null;
  if (!isLoopbackOrigin(origin)) return null;
  if (!isHttpUrl(guiUrl)) return null;
  if (!Number.isInteger(hostPid) || hostPid <= 0) return null;
  return { token, origin, guiUrl, hostPid };
}
