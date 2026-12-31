// dsh-tray-bridge / lib/cli-entry.js —— CLI 入口守卫：按真实路径判断模块是否被直接执行
//
// 通过 link: 安装（profile 的 node_modules/<pkg> 是指向仓库的 junction）运行时，
// process.argv[1] 是链接路径，而 import.meta.url 是 Node ESM 解析后的 realpath；
// 直接比较两者会误判为非直接运行，导致脚本静默退出。直接比较不相等时，再对两侧
// 各自取 realpathSync.native（失败则回退到 resolve 结果）后小写比较。
// 仅依赖 node:fs / node:path / node:url，无副作用，可在 ELECTRON_NO_ASAR=1 下加载。

import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

function realpathOrResolved(resolvedPath) {
  try {
    return realpathSync.native(resolvedPath);
  } catch {
    return resolvedPath;
  }
}

/**
 * 模块是否被直接运行（`node <entry>` / `node <junction>/<entry>`）。
 * @param {string | URL} moduleUrl 调用方的 import.meta.url
 * @param {string | undefined} [argv1] 默认 process.argv[1]
 * @returns {boolean} argv1 为空返回 false；永不抛异常
 */
export function isDirectRun(moduleUrl, argv1 = process.argv[1]) {
  try {
    if (typeof argv1 !== "string" || argv1 === "") return false;
    const entry = resolve(fileURLToPath(moduleUrl));
    const invoked = resolve(argv1);
    if (invoked.toLowerCase() === entry.toLowerCase()) return true;
    return realpathOrResolved(invoked).toLowerCase() === realpathOrResolved(entry).toLowerCase();
  } catch {
    return false;
  }
}
