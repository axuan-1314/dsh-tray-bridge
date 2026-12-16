// dsh-tray-bridge / lib/install-lib.js —— 安装器的纯文本变换（无 I/O）
//
// 这里只回答「往 main.js 里放什么 / 怎么拿掉 / dsh CLI 两处 app.asar 硬编码怎么改」，
// 方便 node --test 直接覆盖。真正的解包、备份、文件搬运在 installer.js。
//
// 幂等与回滚靠 main.js 里的 BRIDGE_MARKER 与逐字相同的 BRIDGE_SNIPPET：
//   - 已含完整片段 → insertBridgeSnippet 原样返回（changed:false）；
//   - 仅含 marker 但片段非逐字匹配 → insertBridgeSnippet 返回 error，交由安装器拒绝动手；
//   - 回滚时 indexOf(BRIDGE_SNIPPET) 逐字切掉，得到安装前的字节。
// 旧 dsh-cds 桥的片段（OLD_CDS_MARKER + import "./plugin-cds-tray-bridge.js"）由
// stripLegacyCdsSnippet 整段剥离；其他插件（dsh-builtin-browser）的片段不动。

export const BRIDGE_DIR_NAME = "dsh-tray-bridge";

/** 会被复制到 resources/app/lib/dsh-tray-bridge/ 的模块文件（顺序无意义）。 */
export const BRIDGE_MODULE_FILES = Object.freeze([
  "plugin.js",
  "menu.js",
  "tray-gate.js",
  "state.js",
  "restart-intent.js",
  "runtime.js",
  "bridge-log.js",
  "cookie-hygiene.js",
  "web-service-state.js",
  "web-service-control.js",
]);

/** 安装副本里的元数据清单（记录安装时的插件版本与时间，不参与漂移判定）。 */
export const BRIDGE_MANIFEST_FILE = "installed.json";

/** 唯一标记：幂等/回滚/旧桥剥离都认它。 */
export const BRIDGE_MARKER = "// dsh-tray-bridge: shell-tray bridge";

/** 旧 dsh-cds 壳内桥的标记（迁移时剥离）。 */
export const LEGACY_CDS_MARKER = "// dsh-cds: shell-tray bridge";

/** 追加到 main.js 的整段（逐字匹配，改动请同步 installer 测试）。 */
export const BRIDGE_SNIPPET = `
${BRIDGE_MARKER} — installed by the dsh-tray-bridge plugin.
// Static import is deliberate: ESM evaluates it before this module body, so the Tray
// hook is in place before the shell creates its tray. The bridge catches its own
// failures and never takes the shell down.
import "./${BRIDGE_DIR_NAME}/plugin.js";
`;

const MAIN_EXPORT_TAIL = "export {};";

export function hasBridgeSnippet(text) {
  return typeof text === "string" && text.includes(BRIDGE_MARKER);
}

/**
 * 在 main.js 的末尾 `export {};` 之前插入 snippet（静态 import 会被提升，位置
 * 只影响可读性）。缺 export 尾标 → 视为未知版本，返回 error 让安装器拒绝动手。
 */
export function insertBridgeSnippet(text) {
  if (typeof text !== "string" || text.length === 0) {
    return { text: typeof text === "string" ? text : "", changed: false, error: "main.js is empty" };
  }
  if (hasBridgeSnippet(text)) {
    if (removeBridgeSnippet(text) === undefined) {
      return { text, changed: false, error: "bridge marker present but snippet shape unrecognized" };
    }
    return { text, changed: false, error: null };
  }
  const at = text.lastIndexOf(MAIN_EXPORT_TAIL);
  if (at === -1) {
    return { text, changed: false, error: "unexpected main.js shape: no trailing `export {};`" };
  }
  return { text: text.slice(0, at) + BRIDGE_SNIPPET + text.slice(at), changed: true, error: null };
}

/** 逐字切掉 snippet；不存在返回 undefined（调用方据此区分「没装过」）。 */
export function removeBridgeSnippet(text) {
  if (typeof text !== "string") return undefined;
  const at = text.indexOf(BRIDGE_SNIPPET);
  if (at === -1) return undefined;
  return text.slice(0, at) + text.slice(at + BRIDGE_SNIPPET.length);
}

/**
 * 剥离旧 dsh-cds 壳内桥的离线片段（标记注释块……import "./plugin-cds-tray-bridge.js";）。
 * 只删从标记行到 import 行这一段，不碰其他代码。找不到完整片段时原样返回，
 * 由安装器决定要不要继续（我们不会把未知形状的 main.js 当已迁移）。
 */
export function stripLegacyCdsSnippet(text) {
  if (typeof text !== "string" || !text.includes(LEGACY_CDS_MARKER)) {
    return { text, removed: false };
  }
  const from = text.indexOf(LEGACY_CDS_MARKER);
  const importFrom = text.indexOf('import "./plugin-cds-tray-bridge.js";', from);
  if (importFrom === -1) return { text, removed: false };
  const lineStart = text.lastIndexOf("\n", from) + 1;
  const importLineEnd = text.indexOf("\n", importFrom);
  const end = importLineEnd === -1 ? text.length : importLineEnd + 1;
  return { text: text.slice(0, lineStart) + text.slice(end), removed: true };
}

// ── dsh CLI 兼容补丁 ────────────────────────────────────────────────────────────
//
// 把 app.asar 改名后，两处「明写 app.asar」的启动路径会断：
//   resources/runtime/cli/bin/dsh.cmd
//   app/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js
// 两处补丁都是「按 app 目录优先、app.asar 兜底」改写；若已有的旧 dsh-cds /
// dsh-builtin-browser 补丁语义相同，就沿用（already），不叠改。

export const CLI_SHIM_MARKER = "dsh-tray-bridge: resolve the app directory";
export const HOST_CLI_MARKER = "dsh-tray-bridge: recognize an unpacked `app` directory";

const FOREIGN_CLI_MARKERS = [
  "dsh-cds: resolve the app directory",
  "dsh-builtin-browser: resolve the app directory",
];
const FOREIGN_HOST_CLI_MARKERS = [
  "dsh-cds: recognize an unpacked `app` directory",
  "dsh-builtin-browser: recognize an unpacked `app` directory",
];

/**
 * @returns {{text:string,status:"patched"|"already"|"unexpected"}}
 */
export function patchCliShim(text) {
  if (typeof text !== "string") return { text, status: "unexpected" };
  if (
    text.includes(CLI_SHIM_MARKER) ||
    FOREIGN_CLI_MARKERS.some((marker) => text.includes(marker)) ||
    text.includes("%DSH_APP%")
  ) {
    return { text, status: "already" };
  }
  if (!/%~dp0(?:\.\.\\)+app\.asar\\dsh\\/.test(text)) return { text, status: "unexpected" };
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const setLocal = /^.*setlocal.*$/m.exec(text);
  const injection = [
    `rem ${CLI_SHIM_MARKER} (resources\\app when a bridge is installed,`,
    "rem resources\\app.asar on a stock installation).",
    'set "DSH_APP=%~dp0..\\..\\..\\app"',
    'if not exist "%DSH_APP%\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js" set "DSH_APP=%~dp0..\\..\\..\\app.asar"',
  ].join(eol);
  const withVariables = setLocal === null
    ? `${injection}${eol}${text}`
    : text.replace(setLocal[0], `${setLocal[0]}${eol}${injection}`);
  return {
    text: withVariables.replace(/%~dp0(?:\.\.\\)+app\.asar\\dsh\\/, "%DSH_APP%\\dsh\\"),
    status: "patched",
  };
}

/**
 * @returns {{text:string,status:"patched"|"already"|"unexpected"}}
 */
export function patchHostCli(text) {
  if (typeof text !== "string") return { text, status: "unexpected" };
  if (
    text.includes(HOST_CLI_MARKER) ||
    FOREIGN_HOST_CLI_MARKERS.some((marker) => text.includes(marker)) ||
    text.includes("cliSupportRoot")
  ) {
    return { text, status: "already" };
  }
  // 0.2.2-rc.2 起内核去掉了 runDesktopCli 的首参 runtimeDir，两种形状都要认。
  const twoArg = '\tawait runDesktopCli(runtimeDir, join(dirname(runtimeArchivePath(runtimeDir) ?? runtimeDir), "runtime"));';
  const oneArg = '\tawait runDesktopCli(join(dirname(runtimeArchivePath(runtimeDir) ?? runtimeDir), "runtime"));';
  const matched = text.includes(twoArg) ? twoArg : text.includes(oneArg) ? oneArg : null;
  if (!matched) return { text, status: "unexpected" };
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const after = [
    `\t// ${HOST_CLI_MARKER} as the app root,`,
    "\t// so an installation whose app.asar was moved aside still finds its runtime.",
    "\tconst cliOwnerDir = dirname(runtimeDir);",
    '\tconst cliSupportRoot = basename(cliOwnerDir) === "app" || basename(cliOwnerDir) === "app.asar" ? dirname(cliOwnerDir) : cliOwnerDir;',
    matched === twoArg
      ? '\tawait runDesktopCli(runtimeDir, join(cliSupportRoot, "runtime"));'
      : '\tawait runDesktopCli(join(cliSupportRoot, "runtime"));',
  ].join(eol);
  return { text: text.replace(matched, after), status: "patched" };
}
