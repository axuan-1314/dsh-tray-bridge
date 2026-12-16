// dsh-tray-bridge / lib/web-profile-compat/policy.js —— 通用网页版插件兼容判定（纯逻辑）
//
// 判定优先级（先硬后软）：
//   1. web 模板/必需（base、web-app、dsh-tray-bridge）→ include
//   2. 官方桌面专用内置表 → skip（策略不可越过）
//   3. 非 bundle / 缺 manifest / electron 或 dsh-desktop-host 依赖 / bundle 平台不支持 → skip
//   4. 隔离名单（按包名 + 版本；版本变化自动失效）→ skip
//   5. 用户策略 exclude → skip
//   6. 插件元数据 dsh.webProfile.compatible === false → skip
//   7. 用户策略 include → include
//   8. 插件元数据 compatible === "probe" → probe
//   9. 插件元数据 compatible === true 或 dsh.client.platform === "web" → include
//  10. dsh.client.platform 存在且不是 "web" → skip
//  11. 其余（无 web 客户端声明）→ probe（apply 时 trial + 真实宿主探测）
//
// 另提供 DSH 兼容需求判定（与 @deepseek-ai/dsh-app-boot 的 evaluatePluginCompatibility 同口径）
// 和用户策略校验。不读盘、不写盘。

import { readFileSync } from "node:fs";

import {
  DESKTOP_ONLY_DEPENDENCIES,
  WEB_PROFILE_METADATA_FIELD,
  WEB_REQUIRED_BUNDLES,
  WEB_TEMPLATE_BUNDLES,
} from "./constants.js";
import { parseVersion, satisfies } from "./semver.js";

const BUILTIN_URL = new URL("./builtin.json", import.meta.url);
const VERDICTS = new Set(["skip"]);
const WORKSPACE_RANGES = new Set(["workspace:^", "workspace:~", "workspace:*"]);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "";
}

function makeDecision(action, reason, message) {
  return { action, reason, message, excludeEntries: [] };
}

/** 校验内置桌面专用表；不合法直接抛错。 */
export function validateBuiltinTable(table) {
  if (!isPlainObject(table)) throw new Error("builtin.json 必须是对象");
  if (table.version !== 1) throw new Error(`builtin.json version 必须为 1（实际 ${JSON.stringify(table.version)}）`);
  if (!Array.isArray(table.rules)) throw new Error("builtin.json rules 必须是数组");
  const seen = new Set();
  for (const rule of table.rules) {
    if (!isPlainObject(rule)) throw new Error("builtin.json rule 必须是对象");
    if (!nonEmptyString(rule.name)) throw new Error("rule.name 必须是非空字符串");
    if (seen.has(rule.name)) throw new Error(`builtin.json 含重复规则：${rule.name}`);
    seen.add(rule.name);
    if (rule.verdict !== undefined && !VERDICTS.has(rule.verdict)) {
      throw new Error(`rule.verdict 非法：${String(rule.verdict)}（${rule.name}）`);
    }
    if (!nonEmptyString(rule.reason)) throw new Error(`rule.reason 必须是非空字符串（${rule.name}）`);
    if (!nonEmptyString(rule.message)) throw new Error(`rule.message 必须是非空字符串（${rule.name}）`);
  }
  return table;
}

export function loadBuiltinTable() {
  return validateBuiltinTable(JSON.parse(readFileSync(BUILTIN_URL, "utf8")));
}

export function matchBuiltinRule(table, name) {
  if (!isPlainObject(table) || !Array.isArray(table.rules)) return undefined;
  return table.rules.find((rule) => isPlainObject(rule) && rule.name === name);
}

/**
 * 校验并归一化用户策略（policy.json）。
 * @param {unknown} value
 * @returns {{ include: string[], exclude: string[], excludeEntries: string[] }}
 */
export function validatePolicy(value) {
  if (value === undefined || value === null) return { include: [], exclude: [], excludeEntries: [] };
  if (!isPlainObject(value)) throw new Error("policy.json 必须是 JSON 对象");
  if (value.version !== undefined && value.version !== 1) {
    throw new Error(`policy.json version 必须为 1（实际 ${JSON.stringify(value.version)}）`);
  }
  const normalized = {};
  for (const key of ["include", "exclude", "excludeEntries"]) {
    const raw = value[key];
    if (raw === undefined) {
      normalized[key] = [];
      continue;
    }
    if (!Array.isArray(raw) || !raw.every(nonEmptyString)) {
      throw new Error(`policy.json 的 ${key} 必须是非空字符串数组`);
    }
    const seen = new Set();
    const list = [];
    for (const item of raw) {
      const text = item.trim();
      if (seen.has(text)) continue;
      seen.add(text);
      list.push(text);
    }
    normalized[key] = list;
  }
  return normalized;
}

/**
 * 读取插件 manifest 里的 dsh.webProfile 元数据；畸形声明不崩溃，返回 invalid + error。
 * @param {object|null} manifest
 */
export function readWebProfileMetadata(manifest) {
  const raw = isPlainObject(manifest) && isPlainObject(manifest.dsh) ? manifest.dsh[WEB_PROFILE_METADATA_FIELD] : undefined;
  if (raw === undefined) return { present: false, valid: true, compatible: undefined, excludeEntries: [], reason: "" };
  if (!isPlainObject(raw)) {
    return { present: true, valid: false, compatible: undefined, excludeEntries: [], reason: "", error: `dsh.${WEB_PROFILE_METADATA_FIELD} 必须是对象` };
  }
  let error = "";
  let compatible;
  if (raw.compatible !== undefined) {
    if (raw.compatible === true || raw.compatible === false || raw.compatible === "probe") compatible = raw.compatible;
    else error = `dsh.${WEB_PROFILE_METADATA_FIELD}.compatible 只能是 true、false 或 "probe"`;
  }
  let excludeEntries = [];
  if (raw.excludeEntries !== undefined) {
    if (Array.isArray(raw.excludeEntries) && raw.excludeEntries.every(nonEmptyString)) {
      excludeEntries = [...new Set(raw.excludeEntries.map((item) => item.trim()))];
    } else if (error === "") {
      error = `dsh.${WEB_PROFILE_METADATA_FIELD}.excludeEntries 必须是非空字符串数组`;
    }
  }
  const reason = typeof raw.reason === "string" ? raw.reason.trim() : "";
  if (error !== "") {
    return { present: true, valid: false, compatible: undefined, excludeEntries: [], reason, error };
  }
  return { present: true, valid: true, compatible, excludeEntries, reason };
}

function desktopDependencyHits(manifest) {
  const hits = [];
  for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) {
    const deps = manifest[field];
    if (!isPlainObject(deps)) continue;
    for (const dep of DESKTOP_ONLY_DEPENDENCIES) {
      if (Object.prototype.hasOwnProperty.call(deps, dep) && !hits.includes(dep)) hits.push(dep);
    }
  }
  return hits;
}

const NODE_PLATFORMS = new Set([
  "aix", "android", "darwin", "freebsd", "haiku", "linux", "openbsd", "sunos", "win32", "cygwin", "netbsd",
]);

function bundlePlatformSupported(platforms, platform) {
  if (platforms === undefined) return true;
  if (!Array.isArray(platforms) || platforms.length === 0) return false;
  if (!platforms.every((item) => typeof item === "string" && (item === "wsl" || NODE_PLATFORMS.has(item)))) return false;
  return platforms.includes(platform);
}

function quarantineApplies(entry, manifestVersion) {
  if (entry === null || entry === undefined) return false;
  if (entry === true) return true;
  if (typeof entry !== "object" || Array.isArray(entry)) return false;
  const quarantinedVersion = entry.version;
  if (typeof quarantinedVersion !== "string" || quarantinedVersion === "") return true;
  if (typeof manifestVersion !== "string" || manifestVersion === "") return true;
  return quarantinedVersion === manifestVersion;
}

/**
 * 对桌面 profile 的一个候选 bundle 做分类（纯函数）。
 * @param {{ name?: string, origin?: string, manifest?: object|null }} info
 * @param {{ rule?: object, builtinTable?: object, policy?: object, quarantine?: object, platform?: string }} options
 */
export function classifyBundle(info = {}, options = {}) {
  const name = typeof info.name === "string" ? info.name : "";
  const origin = typeof info.origin === "string" ? info.origin : "missing";
  const manifest = isPlainObject(info.manifest) ? info.manifest : null;
  const policy = isPlainObject(options.policy) ? options.policy : {};
  const includePolicy = Array.isArray(policy.include) ? policy.include : [];
  const excludePolicy = Array.isArray(policy.exclude) ? policy.exclude : [];
  const quarantine = isPlainObject(options.quarantine) ? options.quarantine : {};
  const platform = typeof options.platform === "string" && options.platform !== "" ? options.platform : process.platform;
  const rule = options.rule ?? matchBuiltinRule(options.builtinTable, name);

  if (WEB_TEMPLATE_BUNDLES.includes(name)) return makeDecision("include", "web-template", "网页版模板固定包含");
  if (WEB_REQUIRED_BUNDLES.includes(name)) return makeDecision("include", "required-by-web-service", "网页版服务自身依赖，始终带入");

  if (isPlainObject(rule) && (rule.verdict === undefined || rule.verdict === "skip")) {
    return makeDecision("skip", rule.reason, rule.message);
  }

  if (origin === "missing" || manifest === null) {
    return makeDecision("skip", "missing-manifest", "解析不到该 bundle 的 package.json（未安装或无法读取）");
  }
  if (!isPlainObject(manifest.dsh) || !isPlainObject(manifest.dsh.bundle)) {
    return makeDecision("skip", "not-a-bundle", "该包没有声明 dsh.bundle，不是 DSH 组合包");
  }
  const desktopHits = desktopDependencyHits(manifest);
  if (desktopHits.length > 0) {
    return makeDecision("skip", "desktop-only-dependency", `依赖桌面专用包（${desktopHits.join(", ")}），网页版不能加载`);
  }
  if (!bundlePlatformSupported(manifest.dsh.bundle.platforms, platform)) {
    return makeDecision("skip", "unsupported-platform", `bundle 声明的平台不包含当前平台（${platform}）`);
  }

  const manifestVersion = typeof manifest.version === "string" ? manifest.version : "";
  if (Object.prototype.hasOwnProperty.call(quarantine, name) && quarantineApplies(quarantine[name], manifestVersion)) {
    const entry = quarantine[name];
    const reason = isPlainObject(entry) && nonEmptyString(entry.reason) ? entry.reason : "probe-failed";
    return makeDecision("skip", "quarantined", `上次启动探测失败已隔离（${reason}）；升级插件或清理隔离名单后重试`);
  }

  if (excludePolicy.includes(name)) return makeDecision("skip", "policy-excluded", "用户策略 exclude 排除");

  const metadata = readWebProfileMetadata(manifest);
  if (metadata.valid && metadata.compatible === false) {
    return makeDecision(
      "skip",
      "metadata-incompatible",
      metadata.reason !== "" ? metadata.reason : "插件声明 dsh.webProfile.compatible=false（不适用于网页版）",
    );
  }

  if (includePolicy.includes(name)) return makeDecision("include", "policy-included", "用户策略 include 指定带入");

  if (metadata.valid && metadata.compatible === "probe") {
    return makeDecision("probe", "metadata-probe", metadata.reason !== "" ? metadata.reason : "插件声明需要启动探测（compatible: probe）");
  }

  const client = isPlainObject(manifest.dsh.client) ? manifest.dsh.client : null;
  const clientPlatform = client !== null && nonEmptyString(client.platform) ? client.platform : null;
  if (metadata.valid && metadata.compatible === true) {
    return makeDecision("include", "metadata-compatible", metadata.reason !== "" ? metadata.reason : "插件声明 dsh.webProfile.compatible=true");
  }
  if (clientPlatform === "web") {
    return makeDecision("include", "web-client", "插件声明了 web 客户端（dsh.client.platform=web）");
  }
  if (clientPlatform !== null) {
    return makeDecision("skip", "non-web-platform", `插件客户端仅声明了 ${clientPlatform} 平台，不是 web`);
  }
  return makeDecision("probe", "probe-unverified", "未声明 web 客户端或兼容性，apply 时 trial 启动探测");
}

/**
 * 与 DSH app-boot 同口径的插件兼容需求判定。
 * @param {object} manifest 插件 package.json
 * @param {Record<string, string[]>} exemptions web profile 的 compatibility.json 内容
 * @param {string} runtimeVersion 当前 DSH 运行时精确版本
 * @returns {{ name, version, runtimeVersion, requirements: Record<string,string>, exempted: boolean } | undefined}
 */
function objectField(value, field) {
  if (!isPlainObject(value)) throw new Error(`${field} must be an object`);
  return value;
}

export function evaluateCompatibility(manifest, exemptions = {}, runtimeVersion) {
  if (typeof runtimeVersion !== "string" || parseVersion(runtimeVersion) === null) {
    throw new Error(`无效的 DSH 运行时版本：${JSON.stringify(runtimeVersion)}`);
  }
  const fields = isPlainObject(manifest) ? manifest : {};
  const requirements = {};
  const engines =
    fields.engines !== undefined ? objectField(fields.engines, "Plugin manifest engines") : {};
  if (Object.prototype.hasOwnProperty.call(engines, "dsh")) {
    const range = engines.dsh;
    if (typeof range !== "string") throw new Error("Plugin manifest engines.dsh must be a string");
    if (!satisfies(runtimeVersion, range)) requirements["engines.dsh"] = range;
  } else if (fields.peerDependencies !== undefined) {
    const peers = objectField(fields.peerDependencies, "Plugin manifest peerDependencies");
    for (const [depName, range] of Object.entries(peers)) {
      if (depName !== "@deepseek-ai/dsh" && !depName.startsWith("@deepseek-ai/dsh-")) continue;
      if (typeof range !== "string") {
        throw new Error(`Plugin manifest peerDependencies[${JSON.stringify(depName)}] must be a string`);
      }
      const effective = WORKSPACE_RANGES.has(range) ? runtimeVersion : range;
      if (!satisfies(runtimeVersion, effective)) requirements[depName] = range;
    }
  }
  if (Object.keys(requirements).length === 0) return undefined;
  // 与 DSH 同口径：失配时必须能标识精确 name@version，否则视为畸形 manifest。
  if (!nonEmptyString(fields.name)) throw new Error("Plugin manifest name must be a non-empty string when dsh requirements are unmet");
  if (!nonEmptyString(fields.version)) throw new Error("Plugin manifest version must be a non-empty string when dsh requirements are unmet");
  const name = fields.name;
  const version = fields.version;
  const exemptionKey = `${name}@${version}`;
  const exempted =
    Object.prototype.hasOwnProperty.call(exemptions, exemptionKey) &&
    Array.isArray(exemptions[exemptionKey]) &&
    exemptions[exemptionKey].includes(runtimeVersion);
  return { name, version, runtimeVersion, requirements, exempted };
}

/** 给出 web profile 官方显式授权命令。 */
export function allowVersionCommand(issue, profile = "web") {
  return `dsh plugin --profile ${profile} allow-version ${issue.name}@${issue.version} --dsh-version ${issue.runtimeVersion} --accept-risk`;
}
