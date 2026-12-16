// dsh-tray-bridge / lib/web-profile-compat/snapshot.js —— 读取桌面/网页版 profile 快照与运行时版本
//
// bundle 解析顺序与 DSH resolveBundleDir 一致：先安装目录 anchor（resources/app/dsh/...），
// 再 profile 目录 anchor；兼容 unpacked（resources/app）与 packed（resources/app.asar，经 asar.js 读 manifest）。

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { compatPaths } from "./constants.js";
import { readVirtualText, splitAsarPath, virtualFileExists } from "./asar.js";
import { readTextFile } from "./fsutil.js";

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "";
}

function toPosix(value) {
  return String(value).replace(/\\/g, "/");
}

function stringList(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((item) => typeof item === "string" && item.trim() !== "");
}

function validProfileName(name) {
  return (
    nonEmptyString(name) &&
    name !== "." &&
    name !== ".." &&
    name !== "node_modules" &&
    !name.includes("/") &&
    !name.includes("\\")
  );
}

/**
 * 定位当前生效的 DSH 安装布局（app.asar 优先，其次 resources/app）。
 * @param {string} installRoot
 * @returns {{ layout: "packed"|"unpacked", appRoot: string, installRoot: string }}
 */
export function appLayoutFor(installRoot) {
  if (!nonEmptyString(installRoot)) throw new Error("installRoot 不能为空");
  const resourcesDir = join(installRoot, "resources");
  const asarPath = join(resourcesDir, "app.asar");
  if (existsSync(asarPath)) {
    return { layout: "packed", appRoot: toPosix(asarPath), installRoot };
  }
  const appDir = join(resourcesDir, "app");
  if (existsSync(appDir)) {
    return { layout: "unpacked", appRoot: toPosix(appDir), installRoot };
  }
  throw new Error(`找不到 DSH 安装：${resourcesDir} 下既没有 app.asar 也没有 app 目录`);
}

/**
 * 读取 profile 的 package.json；缺失/非法/非对象抛错。
 * @param {string} path
 * @param {string} label
 */
export function readProfileManifestFile(path, label = "profile") {
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    throw new Error(`无法读取 ${label} 清单 ${path}：${error instanceof Error ? error.message : String(error)}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`${label} 清单 ${path} 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isPlainObject(parsed)) throw new Error(`${label} 清单 ${path} 必须是 JSON 对象`);
  return parsed;
}

/** 读取 DSH 运行时版本（app-boot 包版本优先，回退 dsh 包版本）。 */
export function runtimeVersionFor(appRoot) {
  const candidates = [
    `${appRoot}/dsh/node_modules/@deepseek-ai/dsh-app-boot/package.json`,
    `${appRoot}/dsh/node_modules/@deepseek-ai/dsh/package.json`,
    `${appRoot}/dsh/package.json`,
  ];
  const errors = [];
  for (const candidate of candidates) {
    try {
      const manifest = JSON.parse(readVirtualText(candidate));
      if (isPlainObject(manifest) && nonEmptyString(manifest.version)) return manifest.version;
      errors.push(`${candidate} 缺少 version`);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  throw new Error(`无法读取 DSH 运行时版本（已尝试 ${candidates.length} 个位置：${errors[0] ?? ""}）`);
}

/**
 * 模拟 Node createRequire(anchor).resolve.paths 产生的 node_modules 搜索目录列表（正斜杠）。
 * @param {string} fromDir 正斜杠目录
 */
export function nodeModulePaths(fromDir) {
  const normalized = toPosix(fromDir);
  const drive = /^[A-Za-z]:\//.test(normalized);
  const prefix = normalized.startsWith("/") ? "/" : drive ? `${normalized.slice(0, 2)}/` : "";
  const rest = normalized.startsWith("/") ? normalized.slice(1) : drive ? normalized.slice(3) : normalized;
  const segments = rest.split("/").filter((segment) => segment !== "" && segment !== ".");
  const paths = [];
  for (let index = segments.length; index >= 0; index -= 1) {
    const last = index > 0 ? segments[index - 1] : "";
    if (last === "node_modules") continue;
    const base = prefix + segments.slice(0, index).join("/");
    paths.push(base === "" ? "node_modules" : `${base.replace(/\/+$/, "")}/node_modules`);
  }
  return paths;
}

function findPackageInSearchPaths(searchPaths, packageName) {
  for (const searchPath of searchPaths) {
    const dir = `${searchPath}/${packageName}`;
    if (virtualFileExists(`${dir}/package.json`)) return dir;
  }
  return null;
}

/**
 * 解析一个包目录：安装目录 anchor 优先，然后 profile anchor（正斜杠虚拟路径）。
 * @param {{ installRoot: string, layout?: object, profileDir: string, packageName: string }} options
 * @returns {{ origin: "installation"|"profile"|"missing", dir: string|null, manifest: object|null, error: string|null }}
 */
export function resolveBundlePackage(options) {
  const layout = options.layout ?? appLayoutFor(options.installRoot);
  const packageName = options.packageName;
  const profileDirPosix = toPosix(options.profileDir);
  const installationAnchorDir = `${layout.appRoot}/dsh/node_modules/@deepseek-ai/dsh`;
  const anchors = [
    { origin: "installation", dir: findPackageInSearchPaths(nodeModulePaths(installationAnchorDir), packageName) },
    { origin: "profile", dir: findPackageInSearchPaths(nodeModulePaths(profileDirPosix), packageName) },
  ];
  for (const anchor of anchors) {
    if (anchor.dir === null) continue;
    try {
      const manifest = JSON.parse(readVirtualText(`${anchor.dir}/package.json`));
      if (!isPlainObject(manifest)) throw new Error("package.json 必须是 JSON 对象");
      return { origin: anchor.origin, dir: anchor.dir, manifest, error: null };
    } catch (error) {
      return {
        origin: anchor.origin,
        dir: anchor.dir,
        manifest: null,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
  return { origin: "missing", dir: null, manifest: null, error: "未在安装目录或 profile node_modules 中解析到该包" };
}

function readCompatibilityFile(path) {
  const text = readTextFile(path);
  if (text === null) return {};
  try {
    const parsed = JSON.parse(text);
    return isPlainObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * 读取 desktop/web profile 快照。
 * @param {{
 *   dshHome: string,
 *   installRoot: string,
 *   desktopProfile?: string,
 *   webProfile?: string,
 *   platform?: string,
 *   extraBundleNames?: string[],
 * }} options
 */
export function readProfileSnapshot(options = {}) {
  const dshHome = options.dshHome;
  const installRoot = options.installRoot;
  if (!nonEmptyString(dshHome)) throw new Error("dshHome 不能为空");
  if (!nonEmptyString(installRoot)) throw new Error("installRoot 不能为空");
  const desktopProfile = options.desktopProfile ?? "desktop";
  const webProfile = options.webProfile ?? "web";
  if (!validProfileName(desktopProfile)) throw new Error(`桌面 profile 名称非法：${JSON.stringify(desktopProfile)}`);
  if (!validProfileName(webProfile)) throw new Error(`网页版 profile 名称非法：${JSON.stringify(webProfile)}`);
  const platform = nonEmptyString(options.platform) ? options.platform : process.platform;

  const layout = appLayoutFor(installRoot);
  const runtimeVersion = runtimeVersionFor(layout.appRoot);
  const paths = compatPaths(dshHome);

  const desktopDir = join(dshHome, "profiles", desktopProfile);
  const desktopManifest = readProfileManifestFile(join(desktopDir, "package.json"), "桌面 profile");
  const webDir = join(dshHome, "profiles", webProfile);
  const webManifestPath = join(webDir, "package.json");
  const webManifest = existsSync(webManifestPath) ? readProfileManifestFile(webManifestPath, "网页版 profile") : null;

  const bundleNames = [];
  const seen = new Set();
  const addName = (name) => {
    if (!nonEmptyString(name) || seen.has(name)) return;
    seen.add(name);
    bundleNames.push(name);
  };
  for (const name of stringList(desktopManifest.dsh?.profile?.bundles)) addName(name);
  if (isPlainObject(desktopManifest.dependencies)) {
    for (const name of Object.keys(desktopManifest.dependencies)) addName(name);
  }
  for (const name of stringList(options.extraBundleNames)) addName(name);

  const profileDirPosix = toPosix(desktopDir);
  const bundles = {};
  const cache = new Map();
  for (const name of bundleNames) {
    let resolved = cache.get(name);
    if (resolved === undefined) {
      resolved = resolveBundlePackage({ installRoot, layout, profileDir: profileDirPosix, packageName: name });
      cache.set(name, resolved);
    }
    bundles[name] = resolved;
  }

  return {
    dshHome,
    installRoot: toPosix(installRoot),
    dataDir: paths.dataDir,
    overlayDir: paths.overlayDir,
    layout: layout.layout,
    appRoot: layout.appRoot,
    runtimeVersion,
    platform,
    desktopProfile,
    webProfile,
    desktop: { dir: desktopDir, manifest: desktopManifest, bundles },
    web: {
      dir: webDir,
      manifest: webManifest,
      compatibility: readCompatibilityFile(join(webDir, "compatibility.json")),
    },
  };
}

export { splitAsarPath };
