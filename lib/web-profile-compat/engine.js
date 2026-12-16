// dsh-tray-bridge / lib/web-profile-compat/engine.js —— 通用网页版插件兼容方案编排层
//
//   plan()    只读：读策略/状态/快照 → 纯规划器输出（不写任何文件、不探测）
//   apply()   加锁 → 拒绝运行中的 web 服务（除非 --stop-service）→ 单槽事务快照 →
//             写 overlay/web 清单 → 官方 dsh plugin install → 随机端口真实宿主探测 →
//             成功提交 / 点名失败隔离并重试 / 基础设施失败回滚且不隔离；失败恢复后重跑官方 install 对齐。
//   recover() 恢复残留事务快照 + 重跑官方 install 对齐 node_modules。
//   status()  只读摘要：state/quarantine/事务/锁/服务运行状态/policy 校验。
//
// 依赖（runInstall/runProbe/detectService/stopService 等）可注入，便于测试。

import { randomUUID } from "node:crypto";
import { rmdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import {
  DEFAULT_APPLY_ROUNDS,
  OVERLAY_PACKAGE_NAME,
  compatPaths,
} from "./constants.js";
import {
  acquireLock,
  atomicWriteFile,
  atomicWriteJson,
  readLockOwner,
  releaseLock,
} from "./fsutil.js";
import {
  OVERLAY_PATCH_FILENAME,
  OVERLAY_PACKAGE_FILENAME,
  renderOverlayFiles,
} from "./overlay.js";
import { planWebProfile } from "./planner.js";
import * as runtime from "./runtime.js";
import { readProfileSnapshot } from "./snapshot.js";
import { loadPolicy, readState, withQuarantine, writeState } from "./state.js";
import {
  clearTransaction,
  createTransaction,
  readTransaction,
  restoreTransactionFiles,
} from "./transaction.js";

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "";
}

function mustString(value, name) {
  if (!nonEmptyString(value)) throw new Error(`${name} 不能为空`);
  return value;
}

function codedError(code, message, extra = {}) {
  const error = new Error(message);
  error.code = code;
  Object.assign(error, extra);
  return error;
}

function defaultNow() {
  return new Date();
}

function makeIsoNow(nowFn) {
  return () => {
    const value = nowFn();
    if (value instanceof Date) return value.toISOString();
    if (typeof value === "string") return value;
    return new Date(value).toISOString();
  };
}

function readSnapshotFor(options, { dshHome, installRoot, desktopProfile, webProfile, policy }) {
  const readSnapshot = typeof options.readSnapshot === "function" ? options.readSnapshot : readProfileSnapshot;
  return readSnapshot({
    dshHome,
    installRoot,
    desktopProfile,
    webProfile,
    platform: options.platform,
    extraBundleNames: policy.include,
  });
}

/** 只读计划（绝不写盘、绝不启动探测宿主）。 */
export function plan(options = {}) {
  const dshHome = mustString(options.dshHome, "dshHome");
  const installRoot = mustString(options.installRoot, "installRoot");
  const desktopProfile = options.desktopProfile ?? "desktop";
  const webProfile = options.webProfile ?? "web";
  const policy = loadPolicy(dshHome);
  const state = readState(dshHome);
  const snapshot = readSnapshotFor(options, { dshHome, installRoot, desktopProfile, webProfile, policy });
  return planWebProfile(snapshot, {
    policy,
    managed: state.managed,
    quarantine: state.quarantine,
    overlayEntries: state.overlayEntries,
    webProfileName: webProfile,
    builtinTable: options.builtinTable,
  });
}

function installFailureDetail(result) {
  if (result.timedOut === true) return "官方 dsh plugin install 超时";
  const tail = typeof result.stderr === "string" && result.stderr.trim() !== ""
    ? result.stderr
    : typeof result.stdout === "string"
      ? result.stdout
      : "";
  const lines = tail.trim().split(/\r?\n/).filter((line) => line !== "").slice(-8).join("\n");
  return `官方 dsh plugin install 退出码 ${String(result.code)}${lines !== "" ? `：${lines}` : ""}`;
}

async function runInstallOnce(options, context) {
  const runInstall = typeof options.runInstall === "function" ? options.runInstall : runtime.runOfficialInstall;
  try {
    const result =
      (await runInstall({
        installRoot: options.installRoot,
        dshHome: options.dshHome,
        webProfile: context.webProfile,
        webProfileDir: context.webProfileDir,
        timeoutMs: options.installTimeoutMs,
        platform: options.platform,
        desktopExe: options.desktopExe,
        execPath: options.execPath,
      })) ?? {};
    const failed = result.timedOut === true || result.code !== 0;
    return {
      failed,
      code: typeof result.code === "number" ? result.code : null,
      timedOut: result.timedOut === true,
      detail: failed ? installFailureDetail(result) : null,
      mode: typeof result.mode === "string" ? result.mode : null,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { failed: true, code: null, timedOut: false, detail: message, mode: null };
  }
}

async function probeOnce(options, context) {
  const capture = typeof options.captureWebState === "function" ? options.captureWebState : runtime.captureWebServiceStateFile;
  const restore = typeof options.restoreWebState === "function" ? options.restoreWebState : runtime.restoreWebServiceStateFile;
  const runProbe = typeof options.runProbe === "function" ? options.runProbe : runtime.runProbe;
  let captured = null;
  try {
    captured = capture(options.dshHome);
  } catch {
    captured = null;
  }
  try {
    const probe = await runProbe({
      installRoot: options.installRoot,
      dshHome: options.dshHome,
      webProfile: context.webProfile,
      timeoutMs: options.probeTimeoutMs,
      platform: options.platform,
      desktopExe: options.desktopExe,
      execPath: options.execPath,
    });
    return { probe: isPlainObject(probe) ? probe : { ok: false, ready: false, failures: [], error: "探测返回空结果" } };
  } catch (error) {
    return {
      probe: {
        ok: false,
        ready: false,
        failures: [],
        timedOut: false,
        error: `探测执行异常：${error instanceof Error ? error.message : String(error)}`,
      },
    };
  } finally {
    try {
      restore(captured);
    } catch {
      /* best-effort */
    }
  }
}

function probeFailureMessage(probe, failedNames) {
  if (isPlainObject(probe) && nonEmptyString(probe.error)) return probe.error;
  if (failedNames.length > 0) return `启动日志点名失败 bundle：${failedNames.join(", ")}`;
  if (isPlainObject(probe) && probe.timedOut === true) return "探测宿主启动超时";
  return "探测宿主未就绪";
}

/** 回滚：恢复快照文件 → 重跑官方 install 对齐 node_modules → 清理事务；对齐失败则保留事务。 */
async function rollbackTransaction(options, context, reasonLabel) {
  let restored;
  try {
    restored = restoreTransactionFiles(options.dshHome);
  } catch (error) {
    throw codedError(
      "recover-failed",
      `${reasonLabel}；恢复事务快照失败：${error instanceof Error ? error.message : String(error)}（事务已保留，请运行 recover）`,
      { cause: error },
    );
  }
  if (!restored.restored) return { restored: false };
  const restoredProfile =
    typeof restored.meta?.webProfile === "string" && restored.meta.webProfile !== ""
      ? restored.meta.webProfile
      : context.webProfile;
  const webProfileDir = restored.meta?.webProfileDir ?? join(options.dshHome, "profiles", restoredProfile);
  const alignment = await runInstallOnce(options, { webProfile: restoredProfile, webProfileDir });
  if (alignment.failed) {
    throw codedError(
      "rollback-install-failed",
      `${reasonLabel}；已恢复配置快照，但重跑官方 install 对齐 node_modules 也失败：${alignment.detail}（事务已保留，请运行 recover 重试）`,
    );
  }
  clearTransaction(options.dshHome);
  return { restored: true, alignment };
}

function buildWebManifest(existing, trial, webProfile) {
  const manifest = isPlainObject(existing)
    ? JSON.parse(JSON.stringify(existing))
    : { name: `dsh-profile-${webProfile}`, private: true };
  manifest.dependencies = { ...trial.dependencies };
  manifest.dsh = isPlainObject(manifest.dsh) ? manifest.dsh : {};
  manifest.dsh.profile = isPlainObject(manifest.dsh.profile) ? manifest.dsh.profile : {};
  manifest.dsh.profile.bundles = [...trial.bundles];
  return manifest;
}

function syncOverlayFiles(paths, overlayEntries) {
  const files = renderOverlayFiles(overlayEntries);
  if (files === null) {
    rmSync(join(paths.overlayDir, OVERLAY_PACKAGE_FILENAME), { force: true });
    rmSync(join(paths.overlayDir, OVERLAY_PATCH_FILENAME), { force: true });
    try {
      rmdirSync(paths.overlayDir);
    } catch {
      /* 非空或不存在 */
    }
    return;
  }
  atomicWriteFile(join(paths.overlayDir, OVERLAY_PACKAGE_FILENAME), files.packageJson);
  atomicWriteFile(join(paths.overlayDir, OVERLAY_PATCH_FILENAME), files.patchYaml);
}

function decisionVersion(planResult, name) {
  const decision = Array.isArray(planResult?.decisions)
    ? planResult.decisions.find((item) => item.name === name)
    : undefined;
  return decision !== undefined && nonEmptyString(decision.version) ? decision.version : null;
}

/**
 * 应用：自动 trial + 真实宿主探测；点名失败→隔离并重试；成功/失败/崩溃都保持单槽事务可恢复。
 */
export async function apply(options = {}) {
  const dshHome = mustString(options.dshHome, "dshHome");
  const installRoot = mustString(options.installRoot, "installRoot");
  const webProfile = options.webProfile ?? "web";
  const desktopProfile = options.desktopProfile ?? "desktop";
  const paths = compatPaths(dshHome);
  const nowFn = typeof options.now === "function" ? options.now : defaultNow;
  const isoNow = makeIsoNow(nowFn);
  const token = nonEmptyString(options.token) ? options.token : randomUUID();
  const maxRounds = Number.isInteger(options.maxRounds) && options.maxRounds > 0 ? options.maxRounds : DEFAULT_APPLY_ROUNDS;
  const aliveOpt = options.isPidAlive;

  acquireLock(dshHome, { token, pid: options.pid, isPidAlive: aliveOpt, now: nowFn });
  try {
    const leftover = readTransaction(dshHome);
    if (leftover.exists) {
      throw codedError(
        "needs-recover",
        "检测到上次未完成的事务快照（配置可能只改了一半），请先运行 recover 再 apply",
      );
    }

    const detectService = typeof options.detectService === "function" ? options.detectService : runtime.detectRunningWebService;
    const service = detectService({ dshHome, isPidAlive: aliveOpt });
    if (isPlainObject(service) && service.running === true) {
      if (options.stopService !== true) {
        throw codedError(
          "web-service-running",
          `网页版服务正在运行（pid ${String(service.pid)}${nonEmptyString(service.origin) ? `，${service.origin}` : ""}）；请先停止网页版服务，或使用 --stop-service 只停 web 服务`,
          { service },
        );
      }
      const stopService = typeof options.stopServiceFn === "function" ? options.stopServiceFn : runtime.stopWebService;
      await stopService({ dshHome, isPidAlive: aliveOpt });
    }

    const quarantinedAll = [];
    let round = 0;
    while (round < maxRounds) {
      round += 1;
      const policy = loadPolicy(dshHome);
      const state = readState(dshHome);
      const snapshot = readSnapshotFor(options, { dshHome, installRoot, desktopProfile, webProfile, policy });
      const planResult = planWebProfile(snapshot, {
        policy,
        managed: state.managed,
        quarantine: state.quarantine,
        overlayEntries: state.overlayEntries,
        webProfileName: webProfile,
        builtinTable: options.builtinTable,
      });
      if (!planResult.hasChanges) {
        return {
          ok: true,
          changed: false,
          plan: planResult,
          applied: null,
          quarantined: [...quarantinedAll],
          rounds: round,
          probe: null,
        };
      }
      const trial = planResult.trial;
      createTransaction(dshHome, { token, webProfile, webProfileDir: snapshot.web.dir, now: nowFn });
      syncOverlayFiles(paths, trial.overlayEntries);
      atomicWriteJson(join(snapshot.web.dir, "package.json"), buildWebManifest(snapshot.web.manifest, trial, webProfile));

      const install = await runInstallOnce(options, { webProfile, webProfileDir: snapshot.web.dir });
      if (install.failed) {
        await rollbackTransaction(options, { webProfile }, `install 失败（${install.detail}）`);
        throw codedError("install-failed", `官方 dsh plugin install 失败，已回滚：${install.detail}`);
      }

      const { probe } = await probeOnce(options, { webProfile });
      const failedNames = Array.isArray(probe.failures)
        ? [...new Set(probe.failures.filter((name) => nonEmptyString(name)))]
        : [];
      const attributableNames = new Set(
        trial.managed.bundles.filter((name) => name !== OVERLAY_PACKAGE_NAME),
      );
      const failedAttributable = failedNames.filter((name) => attributableNames.has(name));

      if (failedAttributable.length > 0) {
        const failures = failedAttributable.map((name) => ({
          name,
          version: decisionVersion(planResult, name),
          reason: "probe-failed",
        }));
        await rollbackTransaction(options, { webProfile }, `启动探测失败：${failedAttributable.join(", ")}`);
        const restoredState = readState(dshHome);
        restoredState.quarantine = withQuarantine(restoredState.quarantine, failures, isoNow());
        writeState(dshHome, restoredState);
        quarantinedAll.push(...failedAttributable);
        if (round >= maxRounds) {
          throw codedError(
            "probe-failed",
            `启动探测多次失败，已隔离：${quarantinedAll.join(", ")}；请检查插件或清理隔离名单后重试`,
            { quarantined: [...quarantinedAll] },
          );
        }
        continue;
      }

      if (probe.ok !== true) {
        const message = probeFailureMessage(probe, failedNames);
        await rollbackTransaction(options, { webProfile }, `启动探测失败（未隔离任何插件）：${message}`);
        throw codedError("probe-failed", `启动探测失败（未隔离任何插件），已回滚：${message}`, { probe });
      }

      const committed = readState(dshHome);
      committed.managed = {
        bundles: [...trial.managed.bundles],
        dependencies: [...trial.managed.dependencies],
      };
      committed.overlayEntries = [...trial.overlayEntries];
      committed.lastApply = {
        at: isoNow(),
        fingerprint: planResult.fingerprint,
        bundles: [...trial.bundles],
        quarantined: [...quarantinedAll],
      };
      writeState(dshHome, committed);
      clearTransaction(dshHome);
      return {
        ok: true,
        changed: true,
        plan: planResult,
        applied: {
          bundles: [...trial.bundles],
          dependencies: { ...trial.dependencies },
          overlayEntries: [...trial.overlayEntries],
          managed: {
            bundles: [...trial.managed.bundles],
            dependencies: [...trial.managed.dependencies],
          },
        },
        quarantined: [...quarantinedAll],
        rounds: round,
        probe: {
          ok: probe.ok === true,
          ready: probe.ready === true,
          failures: failedNames,
          port: Number.isInteger(probe.port) ? probe.port : null,
        },
      };
    }
    throw codedError("probe-failed", "启动探测重试次数已用尽");
  } finally {
    releaseLock(dshHome, token);
  }
}

/**
 * 恢复残留事务：恢复快照文件 → 重跑官方 install → 清理事务（可重复执行/幂等）。
 */
export async function recover(options = {}) {
  const dshHome = mustString(options.dshHome, "dshHome");
  mustString(options.installRoot, "installRoot");
  const webProfile = options.webProfile ?? "web";
  const nowFn = typeof options.now === "function" ? options.now : defaultNow;
  const token = nonEmptyString(options.token) ? options.token : randomUUID();
  const aliveOpt = options.isPidAlive;

  acquireLock(dshHome, { token, pid: options.pid, isPidAlive: aliveOpt, now: nowFn });
  try {
    const info = readTransaction(dshHome);
    if (!info.exists) {
      return { ok: true, recovered: false, discardedIncomplete: false, message: "没有待恢复的事务快照" };
    }
    if (info.state === "incomplete") {
      clearTransaction(dshHome);
      return {
        ok: true,
        recovered: false,
        discardedIncomplete: true,
        message: "丢弃了不完整的事务快照（当时尚未修改网页版配置）",
      };
    }

    const detectService = typeof options.detectService === "function" ? options.detectService : runtime.detectRunningWebService;
    const service = detectService({ dshHome, isPidAlive: aliveOpt });
    if (isPlainObject(service) && service.running === true) {
      if (options.stopService !== true) {
        throw codedError(
          "web-service-running",
          `网页版服务正在运行（pid ${String(service.pid)}）；请先停止网页版服务后再 recover`,
          { service },
        );
      }
      const stopService = typeof options.stopServiceFn === "function" ? options.stopServiceFn : runtime.stopWebService;
      await stopService({ dshHome, isPidAlive: aliveOpt });
    }

    let restored;
    try {
      restored = restoreTransactionFiles(dshHome);
    } catch (error) {
      throw codedError(
        "recover-failed",
        `恢复事务快照失败：${error instanceof Error ? error.message : String(error)}（事务已保留，可修复后重试 recover）`,
        { cause: error },
      );
    }
    if (!restored.restored) {
      return { ok: true, recovered: false, discardedIncomplete: false, message: "没有可恢复的事务快照" };
    }
    const restoredProfile =
      typeof restored.meta?.webProfile === "string" && restored.meta.webProfile !== ""
        ? restored.meta.webProfile
        : webProfile;
    const webProfileDir = restored.meta?.webProfileDir ?? join(dshHome, "profiles", restoredProfile);
    const alignment = await runInstallOnce(options, { webProfile: restoredProfile, webProfileDir });
    if (alignment.failed) {
      throw codedError(
        "recover-failed",
        `已恢复配置快照，但重跑官方 install 对齐 node_modules 失败：${alignment.detail}（事务已保留，可重试 recover）`,
      );
    }
    clearTransaction(dshHome);
    return {
      ok: true,
      recovered: true,
      discardedIncomplete: false,
      restored: true,
      webProfile: restoredProfile,
      webProfileDir,
      install: { code: alignment.code, mode: alignment.mode },
    };
  } finally {
    releaseLock(dshHome, token);
  }
}

/** 只读状态摘要（不写盘、不探测、不启动服务）。 */
export function status(options = {}) {
  const dshHome = mustString(options.dshHome, "dshHome");
  const paths = compatPaths(dshHome);
  let policy = null;
  let policyError = null;
  try {
    policy = loadPolicy(dshHome);
  } catch (error) {
    policyError = error instanceof Error ? error.message : String(error);
  }
  const state = readState(dshHome);
  const transaction = readTransaction(dshHome);
  const lock = readLockOwner(dshHome);
  const detectService = typeof options.detectService === "function" ? options.detectService : runtime.detectRunningWebService;
  let service = null;
  try {
    service = detectService({ dshHome, isPidAlive: options.isPidAlive });
  } catch {
    service = null;
  }
  return {
    ok: true,
    dshHome,
    dataDir: paths.dataDir,
    policy,
    policyError,
    state,
    transaction: { exists: transaction.exists === true, state: transaction.state },
    lock,
    serviceRunning: isPlainObject(service) && service.running === true,
    service: isPlainObject(service) && service.running === true ? service : null,
  };
}
