// dsh-tray-bridge / service/supervisor-lib.mjs —— 网页版服务 launcher 的纯函数（无副作用）

import { existsSync } from "node:fs";
import { join } from "node:path";

/** 日志里给 token 打码（入口 URL 的 ?token=… 不进日志）。 */
export function redactWebEntryLine(line) {
  return String(line).replace(/([?&](?:token|access_token)=)[^&\s]+/gi, "$1***");
}

/**
 * 选当前生效的官方 DSH CLI 入口：
 *   - app.asar 存在（官方归档生效，更新后通常如此）→ asar 内路径；
 *   - 没有 app.asar、只有解包目录（装了托盘桥后）→ resources/app 下路径。
 * 普通 Node 的 existsSync 无法穿透 app.asar，不能靠“asar 内 bin.js 是否存在”判断，
 * 否则会回退到可能残留的陈旧 resources/app 解包目录。
 * exists 可注入，便于单测。
 */
export function resolveDshCli(installRoot, exists = existsSync) {
  const unpacked = join(
    installRoot, "resources", "app", "dsh", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js",
  );
  const packed = join(
    installRoot, "resources", "app.asar", "dsh", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js",
  );
  const asar = join(installRoot, "resources", "app.asar");
  // 普通 Node 的 existsSync 无法穿透 app.asar；asar 存在即官方归档生效，直接返回 asar 内路径，
  // 绝不能回退到可能残留的陈旧 resources/app 解包目录。
  if (exists(asar)) return packed;
  if (exists(unpacked)) return unpacked;
  return null;
}
