// dsh-tray-bridge / lib/installer.js —— DSH Desktop 安装目录的壳内桥安装/检查/回滚
//
// 形态（与 dsh-cds 旧桥相同的 Windows 做法，目录/标记/备份名独立）：
//   packed   官方：resources/app.asar。先完整解包到 resources/app，再把归档改名
//            app.asar.before-dsh-tray-bridge → Electron 回落到目录加载。
//            归档字节本身绝不改写。
//   unpacked resources/app 已是实体目录（旧 cds 桥或本桥已装过）：直接改 main.js。
//
// 幂等：main.js 里只留本桥标记一次；模块复制到独立目录 app/lib/dsh-tray-bridge/；
// CLI 两处 app.asar 硬编码只在没有同类补丁时改。迁移时先剥离旧 dsh-cds 的片段。
// 所有会改文件的步骤在异常时回滚到本次开始前（见 installBridge 的 catch）。

import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  BRIDGE_DIR_NAME,
  BRIDGE_MANIFEST_FILE,
  BRIDGE_MODULE_FILES,
  hasBridgeSnippet,
  insertBridgeSnippet,
  patchCliShim,
  patchHostCli,
  removeBridgeSnippet,
  stripLegacyCdsSnippet,
} from "./install-lib.js";

export const BACKUP_SUFFIX = ".before-dsh-tray-bridge";

const LIB_DIR = dirname(fileURLToPath(import.meta.url));
const MAX_ASAR_HEADER_BYTES = 64 * 1024 * 1024;

/** 当前插件版本（package.json）；读不到时回退 "0.0.0"。 */
export function pluginVersion() {
  try {
    const manifest = JSON.parse(readFileSync(join(dirname(LIB_DIR), "package.json"), "utf8"));
    return typeof manifest.version === "string" && manifest.version.length > 0 ? manifest.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/** 读取安装副本写入的 `installed.json` 里的插件版本；旧安装或文件损坏返回 null。 */
function readInstalledVersion(targetDir) {
  try {
    const manifest = JSON.parse(readFileSync(join(targetDir, BRIDGE_MANIFEST_FILE), "utf8"));
    return typeof manifest?.pluginVersion === "string" && manifest.pluginVersion.length > 0
      ? manifest.pluginVersion
      : null;
  } catch {
    return null;
  }
}

/** 与插件同仓的 bridge/ 模块源目录（packed 安装时 pnpm 已把它放进 node_modules）。 */
export function defaultBridgeSourceDir() {
  return join(dirname(LIB_DIR), "bridge");
}

export const DESKTOP_EXE_NAMES = Object.freeze(["DeepSeek Harness.exe", "DSH Desktop.exe"]);

/** 在安装目录里找 DSH 桌面端 exe；找不到返回 undefined。 */
export function findDesktopExe(installRoot) {
  return DESKTOP_EXE_NAMES.map((name) => join(installRoot, name)).find((candidate) => existsSync(candidate));
}

export function isDshInstallRoot(dir) {
  if (typeof dir !== "string" || dir.length === 0) return false;
  return findDesktopExe(dir) !== undefined;
}

/**
 * 从运行时环境推算 DSH 安装根目录（不猜固定盘符）。候选依次为：
 *   DSH_NODE_EXECUTABLE 的目录 → process.execPath 的目录 → 由 DSH_INSTALL_DIR 上溯 6 级。
 * 只接受目录里真有 DSH 桌面端 exe 的候选。
 */
export function resolveInstallRoot(env = process.env, execPath = process.execPath) {
  const candidates = [];
  if (typeof env?.DSH_NODE_EXECUTABLE === "string" && env.DSH_NODE_EXECUTABLE.length > 0) {
    candidates.push(dirname(env.DSH_NODE_EXECUTABLE));
  }
  if (typeof execPath === "string" && execPath.length > 0) candidates.push(dirname(execPath));
  if (typeof env?.DSH_INSTALL_DIR === "string" && env.DSH_INSTALL_DIR.length > 0) {
    candidates.push(resolve(env.DSH_INSTALL_DIR, "../../../../../.."));
  }
  const seen = new Set();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (isDshInstallRoot(candidate)) return candidate;
  }
  return null;
}

/** 读 asar 头（Chromium pickle：[payloadSize][jsonLength][json…]，前有 8 字节）。 */
function readAsarHeader(file) {
  const fd = openSync(file, "r");
  try {
    const fileSize = statSync(file).size;
    if (fileSize < 8) throw new Error(`invalid asar header: file is too small (${fileSize} bytes)`);
    const sizeBuf = Buffer.alloc(8);
    if (readSync(fd, sizeBuf, 0, 8, 0) !== 8) throw new Error("invalid asar header: short read on outer header");
    const headerSize = sizeBuf.readUInt32LE(4);
    if (headerSize < 8 || headerSize > fileSize - 8 || headerSize > MAX_ASAR_HEADER_BYTES) {
      throw new Error(`invalid asar header: headerSize ${headerSize} out of range (file is ${fileSize} bytes)`);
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
    if (header === null || typeof header !== "object") {
      throw new Error("invalid asar header: JSON root is not an object");
    }
    return { fd, header, contentBase: 8 + headerSize };
  } catch (error) {
    closeSync(fd);
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("asar header")) throw error;
    throw new Error(`invalid asar header: ${message}`);
  }
}

/** 把 asar 条目相对路径解析到 root 之下；拒绝逃出 root、空段、`.`/`..`、反斜杠与冒号/盘符段。 */
function resolveSafeEntryPath(root, relativePath) {
  const unsafe = () => new Error(`unsafe asar entry path: ${relativePath}`);
  if (typeof relativePath !== "string" || relativePath.length === 0) throw unsafe();
  if (relativePath.includes("\\")) throw unsafe();
  const segments = relativePath.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") throw unsafe();
    if (segment.includes(":")) throw unsafe();
  }
  const target = join(root, ...segments);
  const resolvedRel = relative(root, target);
  if (resolvedRel === "" || resolvedRel.startsWith("..") || isAbsolute(resolvedRel)) throw unsafe();
  return target;
}

/** 把 asar 解包到目录；unpacked 条目的真实字节取自 resources/app.asar.unpacked。 */
export function extractAsar(asar, outDir) {
  const { fd, header, contentBase } = readAsarHeader(asar);
  const unpackedRoot = `${asar}.unpacked`;
  const fileSize = statSync(asar).size;
  let files = 0;
  let bytes = 0;
  let unpackedFiles = 0;
  const unpackedSizes = [];
  try {
    const walk = (node, prefix) => {
      for (const [name, entry] of Object.entries(node.files ?? {})) {
        const relativePath = prefix === "" ? name : `${prefix}/${name}`;
        const target = resolveSafeEntryPath(outDir, relativePath);
        if (entry.files) {
          mkdirSync(target, { recursive: true });
          walk(entry, relativePath);
          continue;
        }
        mkdirSync(dirname(target), { recursive: true });
        if (entry.unpacked) {
          const source = resolveSafeEntryPath(unpackedRoot, relativePath);
          if (!existsSync(source)) throw new Error(`unpacked entry is missing: ${source}`);
          copyFileSync(source, target);
          unpackedFiles += 1;
        } else {
          // 0.3.0-rc.2 的官方 asar header 里 offset 是十进制数字字符串（不是 number）。
          // 旧版代码直接 Number(entry.offset) 能用；这里两种形状都收，但必须有限非负。
          const offset = typeof entry.offset === "number" ? entry.offset : Number(entry.offset);
          if (typeof entry.size !== "number" || entry.size < 0 || !Number.isFinite(offset) || offset < 0) {
            throw new Error(`unsupported asar entry shape: ${relativePath}`);
          }
          const readStart = contentBase + offset;
          if (readStart + entry.size > fileSize) {
            throw new Error(`truncated asar entry: ${relativePath} (need ${entry.size} bytes at ${readStart}, file is ${fileSize})`);
          }
          const buffer = Buffer.alloc(entry.size);
          const bytesRead = readSync(fd, buffer, 0, entry.size, readStart);
          if (bytesRead !== entry.size) {
            throw new Error(`short read for ${relativePath}: got ${bytesRead}, want ${entry.size}`);
          }
          writeFileSync(target, buffer);
        }
        const actual = statSync(target).size;
        if (entry.unpacked) {
          // unpacked 条目以 app.asar.unpacked 里的真实文件为准（头部 size 在部分
          // 官方版本里与磁盘文件不一致；旧桥复盘 0.2.3-alpha.4 起就有此情况）。
          if (actual !== entry.size) {
            unpackedSizes.push(`${relativePath}: header ${entry.size}, file ${actual}`);
          }
        } else if (actual !== entry.size) {
          throw new Error(`size mismatch for ${relativePath}: header ${entry.size}, wrote ${actual}`);
        }
        files += 1;
        bytes += actual;
      }
    };
    mkdirSync(outDir, { recursive: true });
    walk(header, "");
  } finally {
    closeSync(fd);
  }
  return { files, bytes, unpackedFiles, unpackedSizes };
}

/**
 * 只读体检。返回：
 *   { state: "installed"|"outdated"|"legacy"|"absent"|"unrecognized",
 *     layout: "unpacked"|"packed"|"missing",
 *     installed: boolean, legacy: boolean, detail: string,
 *     missingModules?: string[], driftedModules?: string[],
 *     driftedSnippet?: boolean, driftedCli?: string[] }
 *
 * 关键顺序：**先看 app.asar**。DSH 更新会带回新的 app.asar；就算旧 resources/app
 * 目录还留着（里面甚至还有旧桥），Electron 加载的也是新归档 → 必须判 absent。
 */
export function inspectBridge(installRoot, sourceDir = defaultBridgeSourceDir()) {
  const base = {
    state: "unrecognized",
    layout: "missing",
    installed: false,
    legacy: false,
    installedVersion: null,
    detail: "",
  };
  if (!isDshInstallRoot(installRoot)) {
    return { ...base, detail: "目录里没有 DeepSeek Harness.exe / DSH Desktop.exe" };
  }
  const resources = join(installRoot, "resources");
  const appDir = join(resources, "app");
  const asarPath = join(resources, "app.asar");
  const mainPath = join(appDir, "lib", "main.js");
  if (existsSync(asarPath)) {
    return { ...base, state: "absent", layout: "packed", detail: "官方 app.asar 处于生效状态（刚安装或被更新覆盖）" };
  }
  if (!existsSync(mainPath)) {
    return { ...base, state: "absent", layout: "unpacked", detail: "resources/app 下没有 lib/main.js" };
  }
  let text;
  try {
    text = readFileSync(mainPath, "utf8");
  } catch (error) {
    return { ...base, state: "unrecognized", detail: `读 main.js 失败：${String(error?.message ?? error)}` };
  }
  if (hasBridgeSnippet(text)) {
    const installedVersion = readInstalledVersion(join(appDir, "lib", BRIDGE_DIR_NAME));
    if (removeBridgeSnippet(text) === undefined) {
      return {
        ...base,
        state: "outdated",
        layout: "unpacked",
        installedVersion,
        detail: "main.js 中的桥片段形状不可识别（重新启用会被拒绝；需人工恢复官方 main.js 或更新插件）",
        driftedSnippet: true,
      };
    }
    const missingModules = [];
    const driftedModules = [];
    for (const name of BRIDGE_MODULE_FILES) {
      const target = join(appDir, "lib", BRIDGE_DIR_NAME, name);
      const source = join(sourceDir, name);
      if (!existsSync(target)) {
        missingModules.push(name);
        continue;
      }
      try {
        if (!readFileSync(target).equals(readFileSync(source))) driftedModules.push(name);
      } catch {
        driftedModules.push(name);
      }
    }
    if (missingModules.length > 0 || driftedModules.length > 0) {
      return {
        ...base,
        state: "outdated",
        layout: "unpacked",
        installedVersion,
        detail: "桥的安装副本与当前插件版本不一致（插件升级后需要重新启用）",
        missingModules,
        driftedModules,
      };
    }
    const driftedCli = [];
    const checkCli = (filePath, patchFn, label) => {
      try {
        if (!existsSync(filePath)) {
          driftedCli.push(label);
          return;
        }
        const cliText = readFileSync(filePath, "utf8");
        if (patchFn(cliText).status !== "already") driftedCli.push(label);
      } catch {
        driftedCli.push(label);
      }
    };
    checkCli(join(resources, "runtime", "cli", "bin", "dsh.cmd"), patchCliShim, "dsh launcher");
    checkCli(
      join(appDir, "dsh", "node_modules", "@deepseek-ai", "dsh-desktop-host", "lib", "cli.js"),
      patchHostCli,
      "dsh runtime resolution",
    );
    if (driftedCli.length > 0) {
      return {
        ...base,
        state: "outdated",
        layout: "unpacked",
        installedVersion,
        driftedCli,
        detail: "CLI 补丁缺失或被还原（需要重新启用）",
      };
    }
    return { ...base, state: "installed", layout: "unpacked", installed: true, installedVersion, detail: "托盘桥已安装且与当前插件版本一致" };
  }
  if (stripLegacyCdsSnippet(text).removed) {
    return { ...base, state: "legacy", layout: "unpacked", legacy: true, detail: "检测到旧 dsh-cds 壳内桥；启用本插件会把它替换掉" };
  }
  return { ...base, state: "absent", layout: "unpacked", detail: "resources/app 已解包，但没有托盘桥标记" };
}

/** 签名里单个路径的 stat 标记：size+mtimeMs；缺失记 missing，stat 异常记 err。 */
function inspectionStatToken(filePath) {
  try {
    const stats = statSync(filePath);
    return `${stats.size}:${stats.mtimeMs}`;
  } catch (error) {
    const code = error?.code;
    return code === "ENOENT" || code === "ENOTDIR" ? "missing" : "err";
  }
}

/**
 * 为只读体检结果加 stat 签名缓存；inspectBridge 本身保持无缓存。
 * 签名覆盖 inspectBridge 会读取的全部路径（桌面 exe、app.asar、main.js、installed.json、
 * 安装副本与源码的桥模块、两个 CLI 文件），任一 size/mtime 变化即重新体检。
 * `inspect` 可注入便于单测；返回 { inspect(installRoot, sourceDir), clear() }。
 */
export function createInstallInspectionCache(options = {}) {
  const inspect = typeof options?.inspect === "function" ? options.inspect : inspectBridge;
  let cachedSignature = null;
  let cachedResult = null;

  const signatureFor = (installRoot, sourceDir) => {
    const resources = join(installRoot, "resources");
    const appDir = join(resources, "app");
    const installedDir = join(appDir, "lib", BRIDGE_DIR_NAME);
    const paths = [
      ...DESKTOP_EXE_NAMES.map((name) => join(installRoot, name)),
      join(resources, "app.asar"),
      join(appDir, "lib", "main.js"),
      join(installedDir, BRIDGE_MANIFEST_FILE),
      ...BRIDGE_MODULE_FILES.map((name) => join(installedDir, name)),
      ...BRIDGE_MODULE_FILES.map((name) => join(sourceDir, name)),
      join(resources, "runtime", "cli", "bin", "dsh.cmd"),
      join(appDir, "dsh", "node_modules", "@deepseek-ai", "dsh-desktop-host", "lib", "cli.js"),
    ];
    return [String(installRoot), String(sourceDir), ...paths.map((filePath) => `${filePath}=${inspectionStatToken(filePath)}`)].join("\u0000");
  };

  return {
    inspect(installRoot, sourceDir = defaultBridgeSourceDir()) {
      if (typeof installRoot !== "string" || installRoot.length === 0) {
        return inspect(installRoot, sourceDir);
      }
      const signature = signatureFor(installRoot, sourceDir);
      if (cachedResult !== null && signature === cachedSignature) return cachedResult;
      const result = inspect(installRoot, sourceDir);
      cachedSignature = signature;
      cachedResult = result;
      return result;
    },
    clear() {
      cachedSignature = null;
      cachedResult = null;
    },
  };
}

function atomicWriteText(target, text) {
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temp, text, "utf8");
  try {
    renameSync(temp, target);
  } catch (error) {
    try {
      rmSync(temp, { force: true });
    } catch {
      /* best-effort */
    }
    throw error;
  }
}

function assertSourceModules(sourceDir) {
  const missing = BRIDGE_MODULE_FILES.filter((name) => !existsSync(join(sourceDir, name)));
  if (missing.length > 0) throw new Error(`bridge source module(s) missing: ${missing.join(", ")}`);
}

/**
 * 安装/刷新本桥。同步执行（helper 里也是同步的；解包是主要耗时）。
 * 幂等：重复运行只会刷新 main.js 的标记/模块副本/备份，不会重复插片段。
 *
 * @param {string} installRoot DSH 安装目录（含 DeepSeek Harness.exe）
 * @param {{sourceDir?: string, log?: (message: string) => void}} [options]
 * @returns {{ok: true, changed: boolean, extracted: boolean, files: number, beforeState: string}}
 */
export function installBridge(installRoot, options = {}) {
  const sourceDir = options.sourceDir ?? defaultBridgeSourceDir();
  const log = typeof options.log === "function" ? options.log : () => {};
  if (!isDshInstallRoot(installRoot)) {
    throw new Error(`refusing to operate on ${installRoot}: no DeepSeek Harness.exe / DSH Desktop.exe there`);
  }
  assertSourceModules(sourceDir);
  const beforeState = inspectBridge(installRoot, sourceDir).state;
  const resources = join(installRoot, "resources");
  const appDir = join(resources, "app");
  const asarPath = join(resources, "app.asar");
  const asarBackup = `${asarPath}${BACKUP_SUFFIX}`;
  const mainPath = join(appDir, "lib", "main.js");
  const mainBackup = `${mainPath}${BACKUP_SUFFIX}`;
  const cliShimPath = join(resources, "runtime", "cli", "bin", "dsh.cmd");
  const hostCliPath = join(appDir, "dsh", "node_modules", "@deepseek-ai", "dsh-desktop-host", "lib", "cli.js");

  // 失败恢复所需的「本次开始前」快照（只在读得到之后才填）
  let originalMain = null;
  const originalCli = new Map();
  let movedAsar = false;
  let extracted = false;
  let extractedInfo = null;
  let targetDirCreated = false;
  const targetDir = join(appDir, "lib", BRIDGE_DIR_NAME);
  const targetBackup = `${targetDir}${BACKUP_SUFFIX}`;
  let hadTargetDir = false;

  try {
    if (existsSync(asarPath)) {
      if (existsSync(appDir)) rmSync(appDir, { recursive: true, force: true });
      log(`packed layout detected: ${asarPath}`);
      log("extracting app.asar -> resources/app ...");
      extractedInfo = extractAsar(asarPath, appDir);
      extracted = true;
      log(
        `extracted ${extractedInfo.files} files / ${(extractedInfo.bytes / 1024 / 1024).toFixed(1)} MB ` +
          `(${extractedInfo.unpackedFiles} unpacked)`,
      );
      if (existsSync(asarBackup)) rmSync(asarBackup, { force: true });
      renameSync(asarPath, asarBackup);
      movedAsar = true;
      log("app archive moved aside: app.asar -> app.asar.before-dsh-tray-bridge");
    } else if (!existsSync(mainPath)) {
      throw new Error("not a DSH Desktop install: neither resources/app.asar nor resources/app/lib/main.js exists");
    }

    const before = readFileSync(mainPath, "utf8");
    originalMain = before;
    let base = before;
    const legacy = stripLegacyCdsSnippet(base);
    base = legacy.text;
    if (legacy.removed) log("removed legacy dsh-cds shell-tray snippet from main.js");
    if (hasBridgeSnippet(base)) {
      const un = removeBridgeSnippet(base);
      if (un === undefined) throw new Error("main.js contains bridge marker but snippet shape is unrecognized");
      base = un;
    }
    const result = insertBridgeSnippet(base);
    if (result.error !== null) throw new Error(result.error);
    // 写备份前兜底断言：备份必须是「未打本桥标记」的官方原样。
    if (hasBridgeSnippet(base)) throw new Error("main.js contains bridge marker but snippet shape is unrecognized");

    // 先写备份（base 是未打本桥标记的「官方原样」；迁移时已剥旧 cds 片段）。
    writeFileSync(mainBackup, base, "utf8");

    // 重装时先撤下旧 import 再做后续改动：即使中途崩溃/断电，DSH 也能正常启动。
    if (before !== base) {
      atomicWriteText(mainPath, base);
      log("main.js staged without bridge import");
    }

    if (existsSync(targetDir)) {
      if (existsSync(targetBackup)) rmSync(targetBackup, { recursive: true, force: true });
      renameSync(targetDir, targetBackup);
      hadTargetDir = true;
    }
    mkdirSync(targetDir, { recursive: true });
    targetDirCreated = true;
    for (const name of BRIDGE_MODULE_FILES) {
      copyFileSync(join(sourceDir, name), join(targetDir, name));
    }
    writeFileSync(
      join(targetDir, BRIDGE_MANIFEST_FILE),
      JSON.stringify({ version: 1, pluginVersion: pluginVersion(), installedAt: new Date().toISOString() }, null, 2) + "\n",
      "utf8",
    );

    const patchOne = (filePath, backupPath, patchFn, label) => {
      if (!existsSync(filePath)) throw new Error(`${label}: file not present`);
      const current = readFileSync(filePath, "utf8");
      const patched = patchFn(current);
      if (patched.status === "already") {
        log(`${label}: already patched (compatible launcher), left unchanged`);
        return;
      }
      if (patched.status === "unexpected") throw new Error(`${label}: unexpected file shape`);
      originalCli.set(filePath, current);
      writeFileSync(backupPath, current, "utf8");
      atomicWriteText(filePath, patched.text);
      log(`${label}: patched`);
    };
    patchOne(cliShimPath, `${cliShimPath}${BACKUP_SUFFIX}`, patchCliShim, "dsh launcher");
    patchOne(hostCliPath, `${hostCliPath}${BACKUP_SUFFIX}`, patchHostCli, "dsh runtime resolution");

    // 模块与 CLI 都就绪后才把 import 写回 main.js（最后一步）。
    atomicWriteText(mainPath, result.text);
    log(`main.js patched (${result.changed ? `+${result.text.length - base.length} bytes` : "already present, refreshed modules"})`);

    if (hadTargetDir) {
      try {
        rmSync(targetBackup, { recursive: true, force: true });
      } catch {
        /* best-effort */
      }
    }

    return {
      ok: true,
      changed: true,
      extracted,
      files: extractedInfo?.files ?? 0,
      beforeState,
    };
  } catch (error) {
    // ── 回滚本次尝试（尽量恢复开始前状态，失败也不掩盖原错误） ─────────────────
    const rollbackProblems = [];
    try {
      if (originalMain !== null) atomicWriteText(mainPath, originalMain);
    } catch (rollbackError) {
      rollbackProblems.push(`main.js restore failed: ${String(rollbackError?.message ?? rollbackError)}`);
    }
    for (const [filePath, contents] of originalCli) {
      try {
        atomicWriteText(filePath, contents);
      } catch (rollbackError) {
        rollbackProblems.push(`${basename(filePath)} restore failed: ${String(rollbackError?.message ?? rollbackError)}`);
      }
    }
    try {
      if (targetDirCreated) rmSync(targetDir, { recursive: true, force: true });
      if (hadTargetDir && existsSync(targetBackup)) {
        renameSync(targetBackup, targetDir);
      }
    } catch (rollbackError) {
      rollbackProblems.push(`bridge module directory restore failed: ${String(rollbackError?.message ?? rollbackError)}`);
    }
    try {
      if (movedAsar && existsSync(asarBackup) && !existsSync(asarPath)) renameSync(asarBackup, asarPath);
    } catch (rollbackError) {
      rollbackProblems.push(`app.asar restore failed: ${String(rollbackError?.message ?? rollbackError)}`);
    }
    const message = error instanceof Error ? error.message : String(error);
    const suffix = rollbackProblems.length === 0 ? "" : `; rollback problems: ${rollbackProblems.join(" | ")}`;
    throw new Error(`installBridge failed: ${message}${suffix}`);
  }
}

/**
 * 摘掉本桥（用于测试/后续停用入口）：恢复 main.js 的备份（若无备份或备份被污染含 marker
 * 则精确切掉当前片段），
 * 删掉模块目录；若 CLI 补丁是本桥打上的则还原备份。不恢复 app.asar（解包目录
 * 仍可作为官方应用运行；需要恢复 packed 时另见 restorePacked）。
 */
export function removeBridge(installRoot, options = {}) {
  if (!isDshInstallRoot(installRoot)) throw new Error(`refusing to operate on ${installRoot}`);
  const resources = join(installRoot, "resources");
  const appDir = join(resources, "app");
  const mainPath = join(appDir, "lib", "main.js");
  const asarPath = join(resources, "app.asar");
  if (existsSync(asarPath)) return { removed: false, reason: "official app.asar is already active" };
  if (!existsSync(mainPath)) return { removed: false, reason: "main.js not present" };
  let changed = false;
  let text = readFileSync(mainPath, "utf8");
  if (hasBridgeSnippet(text)) {
    const backup = `${mainPath}${BACKUP_SUFFIX}`;
    let backupText = null;
    if (existsSync(backup)) {
      try {
        backupText = readFileSync(backup, "utf8");
      } catch {
        backupText = null;
      }
    }
    // 备份被污染（也含 marker）或缺失时绝不恢复坏 main，改为精确切掉当前片段。
    if (backupText !== null && !hasBridgeSnippet(backupText)) text = backupText;
    else text = removeBridgeSnippet(text) ?? text;
    atomicWriteText(mainPath, text);
    changed = true;
  }
  const targetDir = join(appDir, "lib", BRIDGE_DIR_NAME);
  if (existsSync(targetDir)) {
    rmSync(targetDir, { recursive: true, force: true });
    changed = true;
  }
  const files = [
    join(resources, "runtime", "cli", "bin", "dsh.cmd"),
    join(appDir, "dsh", "node_modules", "@deepseek-ai", "dsh-desktop-host", "lib", "cli.js"),
  ];
  for (const file of files) {
    if (!existsSync(file)) continue;
    const backup = `${file}${BACKUP_SUFFIX}`;
    const contents = readFileSync(file, "utf8");
    if (contents.includes("dsh-tray-bridge:") && existsSync(backup)) {
      atomicWriteText(file, readFileSync(backup, "utf8"));
      changed = true;
    }
  }
  return { removed: changed };
}
