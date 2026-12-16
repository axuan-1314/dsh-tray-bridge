// test/web-profile-cli.test.mjs —— CLI 参数解析、JSON/文本输出、退出码、错误映射与真实 engine 只读冒烟。

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";

import {
  formatPlan,
  formatStatus,
  runCli,
  USAGE,
} from "../scripts/web-profile-compat.mjs";
import { createFixture } from "./web-compat-fixture.mjs";

const PLAN_RESULT = {
  runtimeVersion: "0.3.0-rc.3",
  platform: "win32",
  decisions: [
    { name: "demo-web", action: "include", reason: "web-client", message: "ok", version: "1.0.0", excludeEntries: [] },
  ],
  includedBundles: ["demo-web"],
  probeBundles: [],
  pendingExemptions: [],
  webLocalBundles: [],
  overlayEntries: [],
  trial: { bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "demo-web"] },
  addedDependencies: [],
  changedDependencies: [],
  removedBundles: [],
  removedDependencies: [],
  warnings: [],
  hasChanges: true,
};

const STATUS_RESULT = {
  ok: true,
  dataDir: "D:/home/web-profile-compat",
  serviceRunning: false,
  service: null,
  transaction: { exists: false, state: "absent" },
  lock: null,
  policy: { include: [], exclude: [], excludeEntries: [] },
  policyError: null,
  state: { managed: { bundles: [], dependencies: [] }, quarantine: {}, overlayEntries: [], lastApply: null },
};

function fakeEngine(calls, overrides = {}) {
  return {
    plan: (options) => {
      calls.push(["plan", options]);
      return PLAN_RESULT;
    },
    status: (options) => {
      calls.push(["status", options]);
      return STATUS_RESULT;
    },
    apply: async (options) => {
      calls.push(["apply", options]);
      return {
        ok: true,
        changed: true,
        rounds: 1,
        quarantined: ["demo-bad"],
        applied: { bundles: ["a"], dependencies: { a: "1" } },
        probe: { ok: true, port: 4000 },
      };
    },
    recover: async (options) => {
      calls.push(["recover", options]);
      return { ok: true, recovered: true, webProfileDir: "D:/home/profiles/web" };
    },
    ...overrides,
  };
}

async function invoke(argv, options = {}) {
  const out = [];
  const err = [];
  const deps = {
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    env: {},
    execPath: "node",
    resolveInstallRoot: () => null,
    ...options,
  };
  if (options.engine !== undefined) deps.engine = options.engine;
  const code = await runCli(argv, deps);
  return { code, out, err };
}

test("CLI：--help/-h 输出用法退出 0；缺子命令/未知子命令/未知选项退出 1 且不调用 engine", async () => {
  const calls = [];
  const engine = fakeEngine(calls);
  const help = await invoke(["--help"], { engine });
  assert.equal(help.code, 0);
  assert.equal(help.out.join("\n"), USAGE);
  assert.equal((await invoke(["-h"], { engine })).code, 0);

  const missing = await invoke([], { engine });
  assert.equal(missing.code, 1);
  assert.match(missing.err[0], /缺少子命令/);
  const unknown = await invoke(["bogus"], { engine });
  assert.equal(unknown.code, 1);
  assert.match(unknown.err[0], /未知子命令 bogus/);
  const badOption = await invoke(["--nope"], { engine });
  assert.equal(badOption.code, 1);
  assert.match(badOption.err[0], /^dsh-web-profile-compat: /);
  assert.equal(calls.length, 0);
});

test("CLI：plan/apply/recover/status 参数映射、--json 输出、--stop-service 透传", async () => {
  const calls = [];
  const engine = fakeEngine(calls);
  const planRun = await invoke(
    ["plan", "--json", "--dsh-home", "D:\\h", "--install-root", "D:\\i", "--desktop-profile", "d-desk", "--web-profile", "w-web"],
    { engine },
  );
  assert.equal(planRun.code, 0);
  assert.deepEqual(calls.at(-1), ["plan", { dshHome: "D:\\h", installRoot: "D:\\i", desktopProfile: "d-desk", webProfile: "w-web" }]);
  assert.deepEqual(JSON.parse(planRun.out.join("\n")), PLAN_RESULT);

  const statusRun = await invoke(["status", "--json", "--dsh-home", "D:\\h"], { engine });
  assert.equal(statusRun.code, 0);
  assert.deepEqual(calls.at(-1), ["status", { dshHome: "D:\\h", desktopProfile: "desktop", webProfile: "web" }]);
  assert.deepEqual(JSON.parse(statusRun.out.join("\n")), STATUS_RESULT);

  const applyRun = await invoke(["apply", "--json", "--install-root", "D:\\i", "--stop-service"], { engine });
  assert.equal(applyRun.code, 0);
  const applyCall = calls.at(-1);
  assert.equal(applyCall[0], "apply");
  assert.equal(applyCall[1].installRoot, "D:\\i");
  assert.equal(applyCall[1].desktopProfile, "desktop");
  assert.equal(applyCall[1].webProfile, "web");
  assert.equal(applyCall[1].stopService, true);
  assert.equal(typeof applyCall[1].dshHome, "string");
  assert.equal(JSON.parse(applyRun.out.join("\n")).quarantined[0], "demo-bad");

  await invoke(["apply", "--install-root", "D:\\i"], { engine });
  assert.equal(calls.at(-1)[1].stopService, false);

  const recoverRun = await invoke(["recover", "--json", "--install-root", "D:\\i"], { engine });
  assert.equal(recoverRun.code, 0);
  const recoverCall = calls.at(-1);
  assert.equal(recoverCall[0], "recover");
  assert.equal(recoverCall[1].installRoot, "D:\\i");
  assert.equal(recoverCall[1].stopService, false);
  assert.equal(typeof recoverCall[1].dshHome, "string");
  assert.equal(JSON.parse(recoverRun.out.join("\n")).recovered, true);
});

test("CLI：默认 dshHome 取 $DSH_HOME；installRoot 可由 resolveInstallRoot 推算；找不到安装目录报错", async () => {
  const calls = [];
  const engine = fakeEngine(calls);
  const envRun = await invoke(["plan", "--json"], {
    engine,
    env: { DSH_HOME: "D:\\envhome" },
    resolveInstallRoot: () => "D:\\found-install",
  });
  assert.equal(envRun.code, 0);
  const planCall = calls.at(-1)[1];
  assert.equal(planCall.dshHome, "D:\\envhome");
  assert.equal(planCall.installRoot, "D:\\found-install");

  const missing = await invoke(["plan"], { engine, resolveInstallRoot: () => null });
  assert.equal(missing.code, 1);
  assert.match(missing.err[0], /找不到 DSH 安装目录/);
  assert.match(missing.err[0], /--install-root/);
  const missingApply = await invoke(["apply"], { engine, resolveInstallRoot: () => null });
  assert.equal(missingApply.code, 1);
  assert.match(missingApply.err[0], /找不到 DSH 安装目录/);

  // status 不需要 installRoot，也不调用 resolveInstallRoot
  let rootCalls = 0;
  const statusRun = await invoke(["status", "--json", "--dsh-home", "D:\\h"], {
    engine,
    resolveInstallRoot: () => {
      rootCalls += 1;
      return null;
    },
  });
  assert.equal(statusRun.code, 0);
  assert.equal(rootCalls, 0);
});

test("CLI：文本输出（apply 成功/隔离、no-op、recover）与错误码映射", async () => {
  const calls = [];
  const engine = fakeEngine(calls);
  const applyText = await invoke(["apply", "--install-root", "D:\\i"], { engine });
  assert.equal(applyText.code, 0);
  const text = applyText.out.join("\n");
  assert.match(text, /已应用到网页版 profile（尝试 1 次，bundles 1，依赖 1）/);
  assert.match(text, /启动探测：通过（临时端口 4000）/);
  assert.match(text, /已隔离（启动日志点名失败）：demo-bad/);

  const noopEngine = fakeEngine(calls, {
    apply: async () => ({ ok: true, changed: false, rounds: 1, quarantined: [], applied: null, probe: null }),
  });
  const noop = await invoke(["apply", "--install-root", "D:\\i"], { engine: noopEngine });
  assert.equal(noop.code, 0);
  assert.match(noop.out.join("\n"), /已对齐，无需变更/);

  const recoverText = await invoke(["recover", "--install-root", "D:\\i"], { engine });
  assert.equal(recoverText.code, 0);
  assert.match(recoverText.out.join("\n"), /已恢复事务快照并重跑官方 install 对齐：D:\/home\/profiles\/web/);

  const errorEngine = fakeEngine(calls, {
    apply: async () => {
      const error = new Error("网页版服务正在运行（pid 321）；请先停止网页版服务，或使用 --stop-service 只停 web 服务");
      error.code = "web-service-running";
      throw error;
    },
  });
  const failed = await invoke(["apply", "--install-root", "D:\\i"], { engine: errorEngine });
  assert.equal(failed.code, 1);
  assert.deepEqual(failed.out, []);
  assert.equal(
    failed.err[0],
    "dsh-web-profile-compat (web-service-running): 网页版服务正在运行（pid 321）；请先停止网页版服务，或使用 --stop-service 只停 web 服务",
  );

  const plainErrorEngine = fakeEngine(calls, {
    plan: () => {
      throw new Error("policy.json 不是合法 JSON：x");
    },
  });
  const plainFailed = await invoke(["plan", "--install-root", "D:\\i"], { engine: plainErrorEngine });
  assert.equal(plainFailed.code, 1);
  assert.equal(plainFailed.err[0], "dsh-web-profile-compat: policy.json 不是合法 JSON：x");
});

test("formatPlan / formatStatus：needs-exemption、overlay、依赖变更、警告、lastApply 摘要", () => {
  const planLines = formatPlan({
    ...PLAN_RESULT,
    runtimeVersion: "0.3.0-rc.3",
    platform: "win32",
    decisions: [
      { name: "demo-exempt", action: "needs-exemption", reason: "needs-exemption", message: "m", version: "1.0.0", excludeEntries: [] },
      { name: "demo-p", action: "probe", reason: "metadata-probe", message: "", version: null, excludeEntries: ["e1"] },
    ],
    pendingExemptions: [{ command: "dsh plugin --profile web allow-version demo-exempt@1.0.0 --dsh-version 0.3.0-rc.3 --accept-risk" }],
    webLocalBundles: ["web-local-x"],
    overlayEntries: ["e1", "policy-entry"],
    trial: { bundles: ["base", "overlay-pkg"] },
    addedDependencies: [{ name: "demo-web", spec: "link:D:/a" }],
    changedDependencies: [{ name: "demo-web", from: "link:../a", to: "link:D:/a" }],
    removedBundles: ["old-bundle"],
    removedDependencies: ["old-dep"],
    warnings: ["warn one"],
    hasChanges: false,
  });
  const text = planLines.join("\n");
  assert.match(text, /判定：include 0 · probe 1 · skip 0 · needs-exemption 1/);
  assert.match(text, /\[needs-exemption\] demo-exempt \(v1\.0\.0 · needs-exemption\)/);
  assert.match(text, /需在网页版 profile 显式授权/);
  assert.match(text, /allow-version demo-exempt@1\.0\.0/);
  assert.match(text, /保留网页版本地条目：web-local-x/);
  assert.match(text, /overlay 禁用条目：e1, policy-entry/);
  assert.match(text, /新增依赖：demo-web@link:D:\/a/);
  assert.match(text, /更新依赖：demo-web: link:\.\.\/a → link:D:\/a/);
  assert.match(text, /移除 bundle：old-bundle/);
  assert.match(text, /移除依赖：old-dep/);
  assert.match(text, /warn one/);
  assert.match(text, /状态：无变更（已对齐）/);

  const statusText = formatStatus({
    ...STATUS_RESULT,
    serviceRunning: true,
    service: { pid: 88 },
    transaction: { exists: true, state: "ready" },
    lock: { pid: 77, token: "tok" },
    policy: null,
    policyError: "policy.json version 必须为 1",
    state: {
      managed: { bundles: ["demo-web"], dependencies: ["demo-web"] },
      quarantine: { "demo-bad": { version: "1.0.0" } },
      overlayEntries: ["e1"],
      lastApply: { at: "2026-12-17T00:00:00.000Z", fingerprint: "0123456789abcdef", quarantined: ["demo-bad"] },
    },
  }).join("\n");
  assert.match(statusText, /网页版服务：运行中（pid 88）/);
  assert.match(statusText, /事务快照：ready/);
  assert.match(statusText, /锁：pid 77 token tok/);
  assert.match(statusText, /策略：错误：policy\.json version 必须为 1/);
  assert.match(statusText, /受管：bundles 1 · dependencies 1/);
  assert.match(statusText, /隔离名单：demo-bad/);
  assert.match(statusText, /overlay 条目：e1/);
  assert.match(statusText, /最近应用：2026-12-17T00:00:00\.000Z · 0123456789ab · 隔离 demo-bad/);
});

test("CLI 真实 engine 只读冒烟：plan/status 在 fixture 上工作且不创建数据目录", async () => {
  const fx = createFixture();
  try {
    const out = [];
    const err = [];
    const baseDeps = { out: (line) => out.push(line), err: (line) => err.push(line), env: {}, execPath: "node", resolveInstallRoot: () => null };

    const planCode = await runCli(["plan", "--json", "--dsh-home", fx.dshHome, "--install-root", fx.installRoot], baseDeps);
    assert.equal(planCode, 0, err.join("\n"));
    const parsedPlan = JSON.parse(out.join("\n"));
    assert.deepEqual(parsedPlan.includedBundles, ["demo-web"]);
    assert.equal(existsSync(fx.paths.dataDir), false);

    out.length = 0;
    const planTextCode = await runCli(["plan", "--dsh-home", fx.dshHome, "--install-root", fx.installRoot], baseDeps);
    assert.equal(planTextCode, 0, err.join("\n"));
    const planText = out.join("\n");
    assert.match(planText, /网页版插件兼容计划（DSH 0\.3\.0-rc\.3 · win32）/);
    assert.match(planText, /\[include\] demo-web \(v1\.0\.0 · web-client\)/);
    assert.match(planText, /目标 bundles：@deepseek-ai\/dsh-base → @deepseek-ai\/dsh-web-app → dsh-tray-bridge → demo-web/);
    assert.match(planText, /状态：有变更/);

    out.length = 0;
    const statusCode = await runCli(["status", "--json", "--dsh-home", fx.dshHome], baseDeps);
    assert.equal(statusCode, 0, err.join("\n"));
    const parsedStatus = JSON.parse(out.join("\n"));
    assert.equal(parsedStatus.ok, true);
    assert.equal(parsedStatus.serviceRunning, false);
    assert.deepEqual(parsedStatus.transaction, { exists: false, state: "absent" });

    out.length = 0;
    const statusTextCode = await runCli(["status", "--dsh-home", fx.dshHome], baseDeps);
    assert.equal(statusTextCode, 0, err.join("\n"));
    assert.match(out.join("\n"), /网页版插件兼容状态/);
    assert.match(out.join("\n"), /最近应用：无/);
  } finally {
    fx.cleanup();
  }
});
