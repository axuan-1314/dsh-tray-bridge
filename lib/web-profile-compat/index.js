// dsh-tray-bridge / lib/web-profile-compat/index.js —— 通用网页版插件兼容方案公共入口（可选模块）

export { apply, plan, recover, status } from "./engine.js";
export {
  DATA_DIR_NAME,
  OVERLAY_PACKAGE_NAME,
  WEB_PROFILE_METADATA_FIELD,
  WEB_REQUIRED_BUNDLES,
  WEB_TEMPLATE_BUNDLES,
  compatPaths,
} from "./constants.js";
export { classifyBundle, evaluateCompatibility, loadBuiltinTable, validatePolicy } from "./policy.js";
export { planWebProfile } from "./planner.js";
export { renderOverlayFiles, renderOverlayPatch } from "./overlay.js";
export { parseBootLogFailures, parseDisabledPluginRows } from "./probe.js";
