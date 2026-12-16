// dsh-tray-bridge / lib/web-profile-compat/constants.js —— 通用网页版插件兼容方案的常量与路径
//
// 独立可选模块的数据目录：<DSH_HOME>/web-profile-compat/（不写 tray-bridge/）。

import { join } from "node:path";

export const DATA_DIR_NAME = "web-profile-compat";
export const POLICY_FILE = "policy.json";
export const STATE_FILE = "state.json";
export const LOCK_FILE = "lock.json";
export const TRANSACTION_DIR = "transaction";
export const OVERLAY_DIR = "overlay";

/** 本地 overlay bundle 包名（只在 web profile 内使用，不发布）。 */
export const OVERLAY_PACKAGE_NAME = "dsh-web-profile-compat-overlay";
export const OVERLAY_PACKAGE_VERSION = "0.0.0";

/** 网页版模板固定包含的官方 bundle（顺序即层级顺序）。 */
export const WEB_TEMPLATE_BUNDLES = Object.freeze(["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"]);

/** 网页版服务自身必需、不可被策略排除/清理的 bundle。 */
export const WEB_REQUIRED_BUNDLES = Object.freeze(["dsh-tray-bridge"]);

/** 命中即视为桌面/Electron 绑定的依赖包名。 */
export const DESKTOP_ONLY_DEPENDENCIES = Object.freeze(["electron", "@deepseek-ai/dsh-desktop-host"]);

/** 插件 manifest 里可选的网页版兼容声明字段。 */
export const WEB_PROFILE_METADATA_FIELD = "webProfile";

export const DEFAULT_PROBE_TIMEOUT_MS = 30_000;
export const DEFAULT_INSTALL_TIMEOUT_MS = 180_000;
export const DEFAULT_APPLY_ROUNDS = 4;

/** <DSH_HOME>/web-profile-compat 及其下路径。 */
export function compatPaths(dshHome) {
  const dataDir = join(dshHome, DATA_DIR_NAME);
  return {
    dataDir,
    policyPath: join(dataDir, POLICY_FILE),
    statePath: join(dataDir, STATE_FILE),
    lockPath: join(dataDir, LOCK_FILE),
    transactionDir: join(dataDir, TRANSACTION_DIR),
    overlayDir: join(dataDir, OVERLAY_DIR),
  };
}

export function compatDirFor(dshHome) {
  return join(dshHome, DATA_DIR_NAME);
}
