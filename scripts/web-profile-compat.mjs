#!/usr/bin/env node
// ═══════════════════════════════════════════════════════════════════════════════
// dsh-tray-bridge / scripts/web-profile-compat.mjs —— 通用网页版插件兼容方案 CLI
//
//   node scripts/web-profile-compat.mjs plan    [--json]
//   node scripts/web-profile-compat.mjs status  [--json]
//   node scripts/web-profile-compat.mjs apply   [--stop-service] [--json]
//   node scripts/web-profile-compat.mjs recover [--stop-service] [--json]
//
// 通用选项：--dsh-home <dir> --install-root <dir>
//           --desktop-profile <name> --web-profile <name> -h/--help
//
// 数据目录：<DSH_HOME>/web-profile-compat/（policy.json 用户策略、state.json 机器状态、
// lock.json、transaction/ 单槽事务、overlay/ 本地 overlay bundle）。
// ═══════════════════════════════════════════════════════════════════════════════

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { resolveInstallRoot } from "../lib/installer.js";
import { resolveDshHome } from "../lib/journal.js";
import { apply, plan, recover, status } from "../lib/web-profile-compat/index.js";

const CLI_OPTIONS = {
  json: { type: "boolean", default: false },
  "stop-service": { type: "boolean", default: false },
  "dsh-home": { type: "string" },
  "install-root": { type: "string" },
  "desktop-profile": { type: "string" },
  "web-profile": { type: "string" },
  help: { type: "boolean", short: "h", default: false },
};

export const USAGE = [
  "用法：node scripts/web-profile-compat.mjs <plan|status|apply|recover> [选项]",
  "",
  "命令：",
  "  plan     只读：输出通用兼容判定与目标计划（不写盘、不启动探测）",
  "  status   只读：状态 / 隔离名单 / 事务 / 锁 / 网页版服务运行状态",
  "  apply    应用计划：官方 dsh plugin install + 临时端口真实宿主探测",
  "           （未知插件自动 trial，日志明确点名失败者自动隔离并重试；基础设施失败回滚且不隔离）",
  "  recover  恢复上次失败/崩溃留下的事务快照并重跑官方 install 对齐 node_modules",
  "",
  "选项：",
  "  --json                   输出机器可读 JSON",
  "  --stop-service           apply/recover 时若网页版服务在运行，先只停 web 服务（不碰桌面端）",
  "  --dsh-home <dir>         DSH 家目录（默认 $DSH_HOME 或 ~/.dsh）",
  "  --install-root <dir>     DSH 安装目录（默认从 DSH_NODE_EXECUTABLE / DSH_INSTALL_DIR / execPath 推算）",
  "  --desktop-profile <name> 桌面 profile 名（默认 desktop）",
  "  --web-profile <name>     网页版 profile 名（默认 web）",
  "  -h, --help               显示本帮助",
].join("\n");

function nonEmpty(value) {
  return typeof value === "string" && value.trim() !== "";
}

export function formatPlan(result) {
  const lines = [];
  lines.push(`网页版插件兼容计划（DSH ${result.runtimeVersion} · ${result.platform}）`);
  const count = (action) => result.decisions.filter((decision) => decision.action === action).length;
  lines.push(
    `判定：include ${count("include")} · probe ${count("probe")} · skip ${count("skip")} · needs-exemption ${count("needs-exemption")}`,
  );
  for (const decision of result.decisions) {
    const extra = [];
    if (nonEmpty(decision.version)) extra.push(`v${decision.version}`);
    extra.push(decision.reason);
    if (Array.isArray(decision.excludeEntries) && decision.excludeEntries.length > 0) {
      extra.push(`excludeEntries=${decision.excludeEntries.join(",")}`);
    }
    lines.push(`  - [${decision.action}] ${decision.name} (${extra.join(" · ")})${nonEmpty(decision.message) ? ` — ${decision.message}` : ""}`);
  }
  if (result.pendingExemptions.length > 0) {
    lines.push("需在网页版 profile 显式授权（不会自动继承桌面豁免）：");
    for (const item of result.pendingExemptions) lines.push(`  - ${item.command}`);
  }
  if (result.webLocalBundles.length > 0) lines.push(`保留网页版本地条目：${result.webLocalBundles.join(", ")}`);
  if (result.overlayEntries.length > 0) lines.push(`overlay 禁用条目：${result.overlayEntries.join(", ")}`);
  lines.push(`目标 bundles：${result.trial.bundles.join(" → ")}`);
  if (result.addedDependencies.length > 0) {
    lines.push(`新增依赖：${result.addedDependencies.map((item) => `${item.name}@${item.spec}`).join(", ")}`);
  }
  if (result.changedDependencies.length > 0) {
    lines.push(`更新依赖：${result.changedDependencies.map((item) => `${item.name}: ${item.from} → ${item.to}`).join(", ")}`);
  }
  if (result.removedBundles.length > 0) lines.push(`移除 bundle：${result.removedBundles.join(", ")}`);
  if (result.removedDependencies.length > 0) lines.push(`移除依赖：${result.removedDependencies.join(", ")}`);
  if (result.warnings.length > 0) {
    lines.push("警告：");
    for (const warning of result.warnings) lines.push(`  - ${warning}`);
  }
  lines.push(
    result.hasChanges
      ? "状态：有变更（apply 将写配置、运行官方 install 并在临时端口启动真实宿主探测）"
      : "状态：无变更（已对齐）",
  );
  return lines;
}

export function formatApply(result) {
  const lines = [];
  if (result.changed === true) {
    const bundleCount = Array.isArray(result.applied?.bundles) ? result.applied.bundles.length : 0;
    const depCount = result.applied?.dependencies ? Object.keys(result.applied.dependencies).length : 0;
    lines.push(`已应用到网页版 profile（尝试 ${String(result.rounds)} 次，bundles ${bundleCount}，依赖 ${depCount}）`);
    if (result.probe !== null && result.probe !== undefined) {
      lines.push(`启动探测：通过${Number.isInteger(result.probe.port) ? `（临时端口 ${result.probe.port}）` : ""}`);
    }
  } else {
    lines.push("已对齐，无需变更（未运行官方 install 与启动探测）");
  }
  if (Array.isArray(result.quarantined) && result.quarantined.length > 0) {
    lines.push(`已隔离（启动日志点名失败）：${result.quarantined.join(", ")}`);
  }
  return lines;
}

export function formatRecover(result) {
  if (result.recovered === true) {
    return [`已恢复事务快照并重跑官方 install 对齐：${result.webProfileDir ?? "(web profile)"}`];
  }
  return [typeof result.message === "string" && result.message !== "" ? result.message : "没有待恢复的事务快照"];
}

export function formatStatus(result) {
  const lines = ["网页版插件兼容状态"];
  lines.push(`  数据目录：${result.dataDir}`);
  lines.push(
    `  网页版服务：${result.serviceRunning ? `运行中（pid ${String(result.service?.pid)}）` : "未运行"}`,
  );
  lines.push(`  事务快照：${result.transaction?.exists ? result.transaction.state : "无"}`);
  lines.push(`  锁：${result.lock ? `pid ${String(result.lock.pid)} token ${String(result.lock.token)}` : "无"}`);
  lines.push(
    `  策略：${result.policyError ? `错误：${result.policyError}` : `include ${result.policy.include.length} · exclude ${result.policy.exclude.length} · excludeEntries ${result.policy.excludeEntries.length}`}`,
  );
  lines.push(
    `  受管：bundles ${result.state.managed.bundles.length} · dependencies ${result.state.managed.dependencies.length}`,
  );
  const quarantineNames = Object.keys(result.state.quarantine);
  lines.push(`  隔离名单：${quarantineNames.length > 0 ? quarantineNames.join(", ") : "无"}`);
  lines.push(`  overlay 条目：${result.state.overlayEntries.length > 0 ? result.state.overlayEntries.join(", ") : "无"}`);
  if (result.state.lastApply !== null && result.state.lastApply !== undefined) {
    const fingerprint = typeof result.state.lastApply.fingerprint === "string" ? result.state.lastApply.fingerprint.slice(0, 12) : "-";
    const quarantined = result.state.lastApply.quarantined.length > 0 ? result.state.lastApply.quarantined.join(", ") : "无";
    lines.push(`  最近应用：${String(result.state.lastApply.at)} · ${fingerprint} · 隔离 ${quarantined}`);
  } else {
    lines.push("  最近应用：无");
  }
  return lines;
}

/**
 * CLI 入口（可注入 engine/输出流/env 供测试）。
 * @returns {Promise<number>} 退出码
 */
export async function runCli(argv = process.argv.slice(2), deps = {}) {
  const out = typeof deps.out === "function" ? deps.out : (line) => process.stdout.write(`${line}\n`);
  const err = typeof deps.err === "function" ? deps.err : (line) => process.stderr.write(`${line}\n`);
  const env = deps.env ?? process.env;
  const engine = deps.engine ?? { plan, apply, recover, status };
  const fail = (message, code) => {
    err(code ? `dsh-web-profile-compat (${code}): ${message}` : `dsh-web-profile-compat: ${message}`);
    return 1;
  };

  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: CLI_OPTIONS });
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
  const { values, positionals } = parsed;
  if (values.help === true) {
    for (const line of USAGE.split("\n")) out(line);
    return 0;
  }
  const command = positionals[0];
  if (!nonEmpty(command)) return fail("缺少子命令（可用：plan/status/apply/recover）");
  if (!["plan", "status", "apply", "recover"].includes(command)) {
    return fail(`未知子命令 ${command}（可用：plan/status/apply/recover）`);
  }

  const dshHome = nonEmpty(values["dsh-home"]) ? values["dsh-home"].trim() : resolveDshHome(env);
  const desktopProfile = nonEmpty(values["desktop-profile"]) ? values["desktop-profile"].trim() : "desktop";
  const webProfile = nonEmpty(values["web-profile"]) ? values["web-profile"].trim() : "web";
  const resolveRoot =
    typeof deps.resolveInstallRoot === "function"
      ? deps.resolveInstallRoot
      : (environment) => resolveInstallRoot(environment, deps.execPath ?? process.execPath);
  const installRootFor = () => {
    if (nonEmpty(values["install-root"])) return values["install-root"].trim();
    const found = resolveRoot(env);
    if (!nonEmpty(found)) {
      throw new Error(
        "找不到 DSH 安装目录：请用 --install-root 指定，或在 DSH 的 shell 里运行（需要 DSH_NODE_EXECUTABLE / DSH_INSTALL_DIR）",
      );
    }
    return found;
  };

  try {
    if (command === "plan") {
      const result = engine.plan({ dshHome, installRoot: installRootFor(), desktopProfile, webProfile });
      if (values.json === true) out(JSON.stringify(result, null, 2));
      else for (const line of formatPlan(result)) out(line);
      return 0;
    }
    if (command === "status") {
      const result = engine.status({ dshHome, desktopProfile, webProfile });
      if (values.json === true) out(JSON.stringify(result, null, 2));
      else for (const line of formatStatus(result)) out(line);
      return 0;
    }
    if (command === "apply") {
      const result = await engine.apply({
        dshHome,
        installRoot: installRootFor(),
        desktopProfile,
        webProfile,
        stopService: values["stop-service"] === true,
      });
      if (values.json === true) out(JSON.stringify(result, null, 2));
      else for (const line of formatApply(result)) out(line);
      return 0;
    }
    const result = await engine.recover({
      dshHome,
      installRoot: installRootFor(),
      desktopProfile,
      webProfile,
      stopService: values["stop-service"] === true,
    });
    if (values.json === true) out(JSON.stringify(result, null, 2));
    else for (const line of formatRecover(result)) out(line);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = error !== null && typeof error === "object" && typeof error.code === "string" ? error.code : null;
    return fail(message, code);
  }
}

const HERE = fileURLToPath(import.meta.url);
const invoked = process.argv[1] ? resolve(process.argv[1]).toLowerCase() : "";
if (invoked !== "" && invoked === resolve(HERE).toLowerCase()) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(`dsh-web-profile-compat: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
