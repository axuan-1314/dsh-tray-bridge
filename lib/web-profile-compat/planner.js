// dsh-tray-bridge / lib/web-profile-compat/planner.js —— 网页版插件兼容纯规划器（不读写磁盘）
//
// 输入：snapshot（desktop/web profile 清单、已解析的 bundle info、运行时版本、平台、路径）
//      + options（policy、managed、quarantine、overlayEntries、builtinTable、webProfileName）
// 输出：逐项决策 + desired（不带 probe）+ trial（含 probe，apply 用）+ 依赖/overlay/managed 目标 + hasChanges + fingerprint。

import { createHash } from "node:crypto";
import { isAbsolute, join, resolve } from "node:path";

import {
  DATA_DIR_NAME,
  OVERLAY_DIR,
  OVERLAY_PACKAGE_NAME,
  WEB_REQUIRED_BUNDLES,
  WEB_TEMPLATE_BUNDLES,
} from "./constants.js";
import { overlayDependencySpec } from "./overlay.js";
import {
  allowVersionCommand,
  classifyBundle,
  evaluateCompatibility,
  loadBuiltinTable,
  readWebProfileMetadata,
  validatePolicy,
} from "./policy.js";

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "";
}

// 与 policy.quarantineApplies 同口径：隔离条目按版本匹配，缺版本信息时保守按已隔离处理。
function quarantineApplies(entry, manifestVersion) {
  if (entry === null || entry === undefined) return false;
  if (entry === true) return true;
  if (!isPlainObject(entry)) return false;
  const quarantinedVersion = entry.version;
  if (typeof quarantinedVersion !== "string" || quarantinedVersion === "") return true;
  if (typeof manifestVersion !== "string" || manifestVersion === "") return true;
  return quarantinedVersion === manifestVersion;
}

function stringList(value) {
  if (!Array.isArray(value)) return [];
  const list = [];
  for (const item of value) {
    if (typeof item === "string" && item.trim() !== "") list.push(item);
  }
  return list;
}

function uniqueSorted(list) {
  return [...new Set(list)].sort();
}

function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

function sameStringArray(left, right) {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function sameDependencyMap(left, right) {
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  if (!sameStringArray(leftKeys, rightKeys)) return false;
  return leftKeys.every((key) => left[key] === right[key]);
}

/**
 * 把 profile 依赖 spec 归一化为可写进网页版 profile 的形式：
 * `link:` / `file:` 相对路径按来源 profile 目录解析为绝对路径并统一正斜杠；
 * 绝对路径统一正斜杠；其余 spec 原样返回。
 */
export function normalizeDependencySpec(spec, profileDir) {
  if (typeof spec !== "string") return spec;
  for (const prefix of ["link:", "file:"]) {
    if (!spec.startsWith(prefix)) continue;
    const target = spec.slice(prefix.length);
    if (target === "") return spec;
    if (isAbsolute(target) || /^[a-zA-Z]:[\\/]/.test(target) || target.startsWith("\\\\") || target.startsWith("//")) {
      return prefix + target.replace(/\\/g, "/");
    }
    if (!nonEmptyString(profileDir)) return spec;
    return prefix + resolve(profileDir, target).replace(/\\/g, "/");
  }
  return spec;
}

/**
 * 生成网页版插件兼容计划（纯函数）。
 * @param {object} snapshot
 * @param {object} options
 */
export function planWebProfile(snapshot, options = {}) {
  if (!isPlainObject(snapshot) || !isPlainObject(snapshot.desktop) || !isPlainObject(snapshot.desktop.manifest)) {
    throw new TypeError("planWebProfile: desktop snapshot is required");
  }
  const desktop = snapshot.desktop;
  const rawBundles = desktop.manifest?.dsh?.profile?.bundles;
  if (!Array.isArray(rawBundles)) {
    throw new TypeError("planWebProfile: desktop profile manifest missing dsh.profile.bundles");
  }
  const desktopDir = typeof desktop.dir === "string" ? desktop.dir : "";
  const desktopDeps = isPlainObject(desktop.manifest.dependencies) ? desktop.manifest.dependencies : {};
  const bundleInfoMap = isPlainObject(desktop.bundles) ? desktop.bundles : {};
  const web = isPlainObject(snapshot.web) ? snapshot.web : {};
  const webManifest = isPlainObject(web.manifest) ? web.manifest : null;
  const webDeps = webManifest !== null && isPlainObject(webManifest.dependencies) ? { ...webManifest.dependencies } : {};
  const webBundles = webManifest !== null ? stringList(webManifest.dsh?.profile?.bundles) : [];
  const webCompatibility = isPlainObject(web.compatibility) ? web.compatibility : {};
  const platform = nonEmptyString(snapshot.platform) ? snapshot.platform : process.platform;
  const runtimeVersion = snapshot.runtimeVersion;
  if (!nonEmptyString(runtimeVersion)) throw new TypeError("planWebProfile: snapshot.runtimeVersion is required");

  const policy = validatePolicy(options.policy ?? snapshot.policy);
  const managedInput = isPlainObject(options.managed) ? options.managed : {};
  const managedBundles = new Set(stringList(managedInput.bundles));
  const managedDeps = new Set(stringList(managedInput.dependencies));
  const quarantine = isPlainObject(options.quarantine) ? options.quarantine : {};
  const previousOverlayEntries = stringList(options.overlayEntries);
  const builtinTable = options.builtinTable ?? loadBuiltinTable();
  const webProfileName = nonEmptyString(options.webProfileName) ? options.webProfileName : "web";
  const overlayDir = nonEmptyString(snapshot.overlayDir)
    ? snapshot.overlayDir
    : nonEmptyString(options.overlayDir)
      ? options.overlayDir
      : nonEmptyString(snapshot.dshHome)
        ? join(snapshot.dshHome, DATA_DIR_NAME, OVERLAY_DIR)
        : null;

  const warnings = [];
  if (webManifest === null && nonEmptyString(web.error)) {
    warnings.push(`网页版 profile 清单读取失败，按空清单处理：${web.error}`);
  }

  const candidates = [];
  const seen = new Set();
  for (const rawName of rawBundles) {
    if (!nonEmptyString(rawName)) {
      warnings.push(`桌面 profile 的 dsh.profile.bundles 含非法项 ${JSON.stringify(rawName)}，已忽略`);
      continue;
    }
    if (seen.has(rawName)) {
      warnings.push(`桌面 profile 的 dsh.profile.bundles 含重复项 ${rawName}，以首次出现为准`);
      continue;
    }
    seen.add(rawName);
    candidates.push({ name: rawName, policyOnly: false });
  }
  for (const name of policy.include) {
    if (seen.has(name)) continue;
    seen.add(name);
    candidates.push({ name, policyOnly: true });
  }

  const decisions = [];
  for (const { name, policyOnly } of candidates) {
    const info = isPlainObject(bundleInfoMap[name]) ? bundleInfoMap[name] : { origin: "missing", manifest: null };
    const manifest = isPlainObject(info.manifest) ? info.manifest : null;
    const origin = nonEmptyString(info.origin) ? info.origin : manifest !== null ? "profile" : "missing";
    const classification = classifyBundle(
      { name, origin, manifest },
      { builtinTable, policy, quarantine, platform },
    );
    const decision = {
      name,
      action: classification.action,
      reason: classification.reason,
      message: classification.message,
      version: manifest !== null && nonEmptyString(manifest.version) ? manifest.version : null,
      origin,
      excludeEntries: [],
      ...(policyOnly ? { policyOnly: true } : {}),
    };
    const metadata = manifest !== null ? readWebProfileMetadata(manifest) : { present: false, valid: true };
    if (metadata.present && !metadata.valid) {
      warnings.push(`${name}: 忽略畸形的 dsh.webProfile 元数据（${metadata.error}）`);
    }

    const isReservedDecision =
      WEB_TEMPLATE_BUNDLES.includes(name) || WEB_REQUIRED_BUNDLES.includes(name);
    if ((decision.action === "include" || decision.action === "probe") && !isReservedDecision) {
      // 依赖来源：安装目录提供的 bundle 不需要写依赖；profile 来源必须有 desktop dependencies 来源。
      if (origin !== "installation") {
        const rawSpec = desktopDeps[name];
        if (!nonEmptyString(rawSpec)) {
          decision.action = "skip";
          decision.reason = "missing-dependency-spec";
          decision.message = "桌面 profile 的 dependencies 中没有该插件的安装来源，无法在网页版重装";
          decision.excludeEntries = [];
        } else {
          decision.spec = normalizeDependencySpec(rawSpec, desktopDir);
          decision.rawSpec = rawSpec;
        }
      }
      if (decision.action === "include" || decision.action === "probe") {
        try {
          const issue = evaluateCompatibility(manifest, webCompatibility, runtimeVersion);
          if (issue !== undefined && !issue.exempted) {
            const command = allowVersionCommand(issue, webProfileName);
            decision.action = "needs-exemption";
            decision.reason = "needs-exemption";
            decision.needsExemption = { ...issue, command };
            decision.message =
              `与当前 DSH ${issue.runtimeVersion} 的版本要求不匹配（${JSON.stringify(issue.requirements)}）；` +
              `需在网页版 profile 显式授权后重试：${command}`;
            decision.excludeEntries = [];
          }
        } catch (error) {
          decision.action = "skip";
          decision.reason = "compatibility-check-failed";
          decision.message = `DSH 兼容需求判定失败：${error instanceof Error ? error.message : String(error)}`;
          decision.excludeEntries = [];
          warnings.push(`${name}: DSH 兼容需求判定失败（${error instanceof Error ? error.message : String(error)}），按不兼容处理`);
        }
      }
    } else if (decision.action === "include" && name === "dsh-tray-bridge") {
      // 必需插件：网页版已有 spec 优先；缺失时回退到桌面来源（不纳入 managed，永不被清理）。
      const current = webDeps[name];
      if (!nonEmptyString(current)) {
        const rawSpec = desktopDeps[name];
        if (nonEmptyString(rawSpec)) {
          decision.spec = normalizeDependencySpec(rawSpec, desktopDir);
          decision.rawSpec = rawSpec;
        } else {
          warnings.push("无法确定 dsh-tray-bridge 的依赖来源（桌面与网页版清单都没有），网页版可能缺少托盘桥依赖");
        }
      }
    }

    if (decision.action === "include" || decision.action === "probe") {
      decision.excludeEntries =
        metadata.valid && Array.isArray(metadata.excludeEntries) ? uniqueSorted(metadata.excludeEntries) : [];
    } else {
      decision.excludeEntries = [];
    }
    decisions.push(decision);
  }

  // 网页版服务自身必需 bundle 始终存在（桌面未启用时补合成决策）。
  for (const required of WEB_REQUIRED_BUNDLES) {
    if (decisions.some((decision) => decision.name === required)) continue;
    const decision = {
      name: required,
      action: "include",
      reason: "required-by-web-service",
      message: "网页版服务自身依赖，始终带入",
      version: null,
      origin: "synthetic",
      excludeEntries: [],
    };
    if (!nonEmptyString(webDeps[required])) {
      const rawSpec = desktopDeps[required];
      if (nonEmptyString(rawSpec)) {
        decision.origin = "profile";
        decision.spec = normalizeDependencySpec(rawSpec, desktopDir);
        decision.rawSpec = rawSpec;
      } else {
        warnings.push("无法确定 dsh-tray-bridge 的依赖来源（桌面与网页版清单都没有），网页版可能缺少托盘桥依赖");
      }
    }
    decisions.push(decision);
  }
  for (const templateName of WEB_TEMPLATE_BUNDLES) {
    if (policy.exclude.includes(templateName)) {
      warnings.push(`${templateName} 是网页版模板固定 bundle，忽略 exclude 策略`);
    }
  }

  const templateSet = new Set(WEB_TEMPLATE_BUNDLES);
  const requiredSet = new Set(WEB_REQUIRED_BUNDLES);
  const reserved = new Set([...WEB_TEMPLATE_BUNDLES, ...WEB_REQUIRED_BUNDLES, OVERLAY_PACKAGE_NAME]);
  const reservedDependencies = reserved;

  const includeDecisions = decisions.filter((decision) => decision.action === "include");
  const probeDecisions = decisions.filter((decision) => decision.action === "probe");
  const skipped = decisions.filter((decision) => decision.action === "skip");
  const needsExemptionDecisions = decisions.filter((decision) => decision.action === "needs-exemption");

  const pluginIncludes = includeDecisions.filter((decision) => !templateSet.has(decision.name) && !requiredSet.has(decision.name));
  const managedPluginDecisions = [...pluginIncludes, ...probeDecisions];

  // 元数据 excludeEntries 只对进入目标（include/probe）的 bundle 生效；policy.excludeEntries 始终生效。
  const metadataEntriesFor = (list) => {
    const entries = [...policy.excludeEntries];
    for (const decision of list) {
      if (Array.isArray(decision.excludeEntries)) entries.push(...decision.excludeEntries);
    }
    return uniqueSorted(entries);
  };
  const desiredOverlayEntries = metadataEntriesFor(pluginIncludes);
  const trialOverlayEntries = metadataEntriesFor(managedPluginDecisions);

  if ((desiredOverlayEntries.length > 0 || trialOverlayEntries.length > 0) && overlayDir === null) {
    throw new Error("planWebProfile: overlayDir is required when overlay entries exist (pass snapshot.overlayDir or snapshot.dshHome)");
  }
  const overlaySpec = overlayDir !== null ? overlayDependencySpec(overlayDir) : null;

  const decisionByName = new Map(decisions.map((decision) => [decision.name, decision]));

  // 构建某个目标配置（includeOnly 或 include+probe）。
  const buildTarget = (managedDecisionList) => {
    const bundles = [];
    const pushBundle = (name) => {
      if (!bundles.includes(name)) bundles.push(name);
    };
    for (const name of WEB_TEMPLATE_BUNDLES) pushBundle(name);
    for (const name of WEB_REQUIRED_BUNDLES) pushBundle(name);
    for (const decision of includeDecisions) pushBundle(decision.name);
    if (managedDecisionList === "trial") {
      for (const decision of probeDecisions) pushBundle(decision.name);
    }

    // webLocal：web 现有、不在 managed 管理范围（保留用户手动装在网页版的条目；已隔离的剔除）。
    const webLocal = [];
    for (const name of webBundles) {
      if (reserved.has(name)) continue;
      if (managedBundles.has(name)) continue;
      if (bundles.includes(name)) continue;
      if (Object.prototype.hasOwnProperty.call(quarantine, name)) {
        const info = isPlainObject(bundleInfoMap[name]) ? bundleInfoMap[name] : null;
        const manifest = info !== null && isPlainObject(info.manifest) ? info.manifest : null;
        const manifestVersion = manifest !== null && typeof manifest.version === "string" ? manifest.version : "";
        if (quarantineApplies(quarantine[name], manifestVersion)) {
          const entry = quarantine[name];
          const reason = isPlainObject(entry) && nonEmptyString(entry.reason) ? entry.reason : "probe-failed";
          warnings.push(`网页版已有的 ${name} 已被隔离（${reason}），本次不带入`);
          continue;
        }
      }
      webLocal.push(name);
      pushBundle(name);
    }

    const overlayEntries = managedDecisionList === "trial" ? trialOverlayEntries : desiredOverlayEntries;
    if (overlayEntries.length > 0) pushBundle(OVERLAY_PACKAGE_NAME);

    const managedBundlesNext = [];
    for (const decision of managedDecisionList === "trial" ? managedPluginDecisions : pluginIncludes) {
      if (!managedBundlesNext.includes(decision.name)) managedBundlesNext.push(decision.name);
    }
    if (overlayEntries.length > 0) managedBundlesNext.push(OVERLAY_PACKAGE_NAME);

    // 依赖：现有 web 依赖 − 被清理的 managed + 本次目标 spec（+ overlay）。
    const dependencies = { ...webDeps };
    const addedDependencies = [];
    const changedDependencies = [];
    const activeDecisions = managedDecisionList === "trial" ? [...includeDecisions, ...probeDecisions] : includeDecisions;
    const desiredManagedDepNames = new Set();
    for (const decision of activeDecisions) {
      if (templateSet.has(decision.name) || requiredSet.has(decision.name)) continue;
      if (decision.origin === "installation") continue;
      if (nonEmptyString(decision.spec)) desiredManagedDepNames.add(decision.name);
    }
    if (overlayEntries.length > 0) desiredManagedDepNames.add(OVERLAY_PACKAGE_NAME);
    for (const name of managedDeps) {
      // reserved（模板/必需/overlay）永不由 managed 清理删除：overlay 依赖在下文按条目有无单独处理，
      // 必需插件依赖缺失时由下文从桌面来源补齐；state 损坏/手工编辑也不至于删掉它们。
      if (reservedDependencies.has(name)) continue;
      if (!desiredManagedDepNames.has(name)) delete dependencies[name];
    }

    // 必需插件：保留现有 spec；缺失时用桌面来源补（不纳入 managed）。
    for (const required of WEB_REQUIRED_BUNDLES) {
      const current = webDeps[required];
      if (nonEmptyString(current)) continue;
      const decision = decisionByName.get(required);
      if (decision !== undefined && nonEmptyString(decision.spec)) {
        dependencies[required] = decision.spec;
        addedDependencies.push({ name: required, spec: decision.spec });
      }
    }

    for (const decision of activeDecisions) {
      if (templateSet.has(decision.name) || requiredSet.has(decision.name)) continue;
      if (decision.origin === "installation") continue;
      if (!nonEmptyString(decision.spec)) continue;
      const name = decision.name;
      if (!Object.prototype.hasOwnProperty.call(webDeps, name)) {
        dependencies[name] = decision.spec;
        addedDependencies.push({ name, spec: decision.spec });
      } else if (webDeps[name] !== decision.spec) {
        dependencies[name] = decision.spec;
        changedDependencies.push({ name, from: webDeps[name], to: decision.spec });
      }
    }
    if (overlayEntries.length > 0) {
      if (!Object.prototype.hasOwnProperty.call(webDeps, OVERLAY_PACKAGE_NAME)) {
        dependencies[OVERLAY_PACKAGE_NAME] = overlaySpec;
        addedDependencies.push({ name: OVERLAY_PACKAGE_NAME, spec: overlaySpec });
      } else if (webDeps[OVERLAY_PACKAGE_NAME] !== overlaySpec) {
        dependencies[OVERLAY_PACKAGE_NAME] = overlaySpec;
        changedDependencies.push({ name: OVERLAY_PACKAGE_NAME, from: webDeps[OVERLAY_PACKAGE_NAME], to: overlaySpec });
      }
    } else {
      // 没有禁用条目时 overlay 依赖必须清除（即使 state.managed 丢失/损坏也不留下悬空 link: 依赖）。
      delete dependencies[OVERLAY_PACKAGE_NAME];
    }

    const managedDependenciesNext = [];
    for (const name of desiredManagedDepNames) managedDependenciesNext.push(name);
    if (overlayEntries.length > 0) {
      if (!managedDependenciesNext.includes(OVERLAY_PACKAGE_NAME)) managedDependenciesNext.push(OVERLAY_PACKAGE_NAME);
    }

    // webLocal 中被判定 skip 的条目给出提示（不会因此删除：不在 managed 列表）。
    for (const name of webLocal) {
      const decision = decisionByName.get(name);
      if (decision !== undefined && decision.action !== "include" && decision.action !== "probe") {
        warnings.push(`网页版已有的 ${name} 被判定为不带入（${decision.reason}），但不在 managed 列表，按 webLocal 保留`);
      }
    }

    return {
      bundles,
      dependencies,
      overlayEntries,
      webLocal,
      managed: { bundles: managedBundlesNext, dependencies: managedDependenciesNext },
      addedDependencies,
      changedDependencies,
    };
  };

  const desiredTarget = buildTarget("desired");
  const trialTarget = buildTarget("trial");

  // buildTarget 被 desired/trial 各调用一次，webLocal 提示会重复：按内容去重。
  const dedupedWarnings = [...new Set(warnings)];

  const removedBundles = webBundles.filter((name) => !trialTarget.bundles.includes(name));
  const removedDependencies = Object.keys(webDeps).filter(
    (name) => !Object.prototype.hasOwnProperty.call(trialTarget.dependencies, name),
  );

  const managedEqual =
    sameStringArray(uniqueSorted(trialTarget.managed.bundles), uniqueSorted(stringList(managedInput.bundles))) &&
    sameStringArray(uniqueSorted(trialTarget.managed.dependencies), uniqueSorted(stringList(managedInput.dependencies)));
  const overlayEqual = sameStringArray(uniqueSorted(trialTarget.overlayEntries), uniqueSorted(previousOverlayEntries));
  const hasChanges =
    webManifest === null ||
    !sameStringArray(webBundles, trialTarget.bundles) ||
    !sameDependencyMap(webDeps, trialTarget.dependencies) ||
    !overlayEqual ||
    !managedEqual;

  const fingerprintPayload = {
    runtimeVersion,
    platform,
    decisions: decisions.map((decision) => ({
      name: decision.name,
      action: decision.action,
      reason: decision.reason,
      spec: decision.spec ?? null,
      excludeEntries: decision.excludeEntries ?? [],
    })),
    trial: {
      bundles: trialTarget.bundles,
      dependencies: trialTarget.dependencies,
      overlayEntries: trialTarget.overlayEntries,
      managed: trialTarget.managed,
    },
  };
  const fingerprint = createHash("sha256").update(canonicalJson(fingerprintPayload)).digest("hex");

  const pendingExemptions = needsExemptionDecisions.map((decision) => ({
    name: decision.name,
    version: decision.version,
    requirements: { ...decision.needsExemption.requirements },
    runtimeVersion,
    command: decision.needsExemption.command,
  }));

  return {
    ok: true,
    runtimeVersion,
    platform,
    desktopDir: desktopDir !== "" ? desktopDir : null,
    webDir: nonEmptyString(web.dir) ? web.dir : null,
    decisions,
    includedBundles: pluginIncludes.map((decision) => decision.name),
    probeBundles: probeDecisions.map((decision) => decision.name),
    skipped,
    pendingExemptions,
    webLocalBundles: trialTarget.webLocal,
    templateBundles: [...WEB_TEMPLATE_BUNDLES],
    requiredBundles: [...WEB_REQUIRED_BUNDLES],
    overlayEntries: trialTarget.overlayEntries,
    desired: {
      bundles: desiredTarget.bundles,
      dependencies: desiredTarget.dependencies,
      overlayEntries: desiredTarget.overlayEntries,
      managed: desiredTarget.managed,
    },
    trial: {
      bundles: trialTarget.bundles,
      dependencies: trialTarget.dependencies,
      overlayEntries: trialTarget.overlayEntries,
      managed: trialTarget.managed,
    },
    addedDependencies: trialTarget.addedDependencies,
    changedDependencies: trialTarget.changedDependencies,
    removedBundles,
    removedDependencies,
    warnings: dedupedWarnings,
    hasChanges,
    fingerprint,
  };
}
