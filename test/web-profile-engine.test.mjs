// test/web-profile-engine.test.mjs —— apply/recover/status 编排层集成测试（合成 fixture，临时 DSH_HOME）。

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { apply, plan, recover, status } from "../lib/web-profile-compat/engine.js";
import { OVERLAY_PACKAGE_NAME } from "../lib/web-profile-compat/constants.js";
import { acquireLock, readLockOwner, releaseLock } from "../lib/web-profile-compat/fsutil.js";
import { overlayDependencySpec } from "../lib/web-profile-compat/overlay.js";
import {
  createTransaction,
  readTransaction,
  transactionDirFor,
} from "../lib/web-profile-compat/transaction.js";
import { createFixture, createRecorder, pluginManifest } from "./web-compat-fixture.mjs";

function baseOptions(fx, deps = {}) {
  return { dshHome: fx.dshHome, installRoot: fx.installRoot, ...deps };
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

test("plan：只读输出计划与原因，不创建数据目录、不改 web 清单；坏 policy 抛错", () => {
  const fx = createFixture();
  try {
    const beforeWeb = fx.readWebManifest();
    const result = plan(baseOptions(fx));
    assert.deepEqual(result.includedBundles, ["demo-web"]);
    assert.deepEqual(result.probeBundles, []);
    assert.deepEqual(result.trial.bundles, [
      "@deepseek-ai/dsh-base",
      "@deepseek-ai/dsh-web-app",
      "dsh-tray-bridge",
      "demo-web",
    ]);
    assert.deepEqual(result.trial.dependencies, {
      "dsh-tray-bridge": "link:D:/web/tray-bridge",
      "demo-web": "link:D:/plugins/demo-web",
    });
    assert.equal(result.hasChanges, true);
    assert.equal(existsSync(fx.paths.dataDir), false, "plan 不得创建数据目录");
    assert.deepEqual(fx.readWebManifest(), beforeWeb, "plan 不得改 web 清单");

    fx.writePolicyText("{bad");
    assert.throws(() => plan(baseOptions(fx)), /policy\.json 不是合法 JSON/);
  } finally {
    fx.cleanup();
  }
});

test("apply 成功：自动 trial+探测、写清单/状态、释放锁、探测前后恢复 web-service.json；再次 apply 为 no-op", async () => {
  const fx = createFixture({
    desktopBundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "demo-web", "demo-probe", "dsh-tray-bridge"],
  });
  try {
    const trayDir = join(fx.dshHome, "tray-bridge");
    mkdirSync(trayDir, { recursive: true });
    writeFileSync(join(trayDir, "web-service.json"), "original-web-state");

    let probeStateSeen = null;
    const { calls, deps } = createRecorder(fx, {
      runProbe: async () => {
        writeFileSync(join(trayDir, "web-service.json"), "written-by-probe");
        probeStateSeen = fx.readWebManifest();
        calls.probe.push({ manifest: fx.readWebManifest() });
        return { ok: true, ready: true, failures: [], exitCode: null, timedOut: false, error: null, port: 41001 };
      },
    });
    const result = await apply(baseOptions(fx, deps));
    assert.equal(result.ok, true);
    assert.equal(result.changed, true);
    assert.equal(result.rounds, 1);
    assert.deepEqual(result.quarantined, []);
    assert.deepEqual(result.applied.bundles, [
      "@deepseek-ai/dsh-base",
      "@deepseek-ai/dsh-web-app",
      "dsh-tray-bridge",
      "demo-web",
      "demo-probe",
    ]);
    assert.deepEqual(result.applied.dependencies, {
      "dsh-tray-bridge": "link:D:/web/tray-bridge",
      "demo-web": "link:D:/plugins/demo-web",
      "demo-probe": "link:D:/plugins/demo-probe",
    });

    const manifest = fx.readWebManifest();
    assert.equal(manifest.name, "dsh-profile-web");
    assert.equal(manifest.private, true);
    assert.deepEqual(manifest.dependencies, result.applied.dependencies);
    assert.deepEqual(manifest.dsh.profile.bundles, result.applied.bundles);

    assert.equal(calls.install.length, 1);
    assert.deepEqual(calls.install[0].manifest.dsh.profile.bundles, result.applied.bundles);
    assert.equal(probeStateSeen !== null && probeStateSeen.dependencies["demo-probe"], "link:D:/plugins/demo-probe");
    assert.equal(calls.probe.length, 1);

    // 探测写入的 web-service.json 被恢复为原内容
    assert.equal(readFileSync(join(trayDir, "web-service.json"), "utf8"), "original-web-state");

    const state = fx.readState();
    assert.deepEqual(state.managed, {
      bundles: ["demo-web", "demo-probe"],
      dependencies: ["demo-web", "demo-probe"],
    });
    assert.deepEqual(state.overlayEntries, []);
    assert.deepEqual(state.quarantine, {});
    assert.equal(state.lastApply.at, "2026-12-17T00:00:00.000Z");
    assert.equal(state.lastApply.fingerprint, result.plan.fingerprint);
    assert.deepEqual(state.lastApply.bundles, result.applied.bundles);
    assert.deepEqual(state.lastApply.quarantined, []);

    assert.equal(existsSync(transactionDirFor(fx.dshHome)), false);
    assert.equal(readLockOwner(fx.dshHome), null);
    assert.equal(existsSync(fx.paths.overlayDir), false);

    // 再次 apply：已对齐 → no-op，不再 install/probe
    const second = createRecorder(fx);
    const again = await apply(baseOptions(fx, second.deps));
    assert.equal(again.ok, true);
    assert.equal(again.changed, false);
    assert.equal(again.applied, null);
    assert.equal(second.calls.install.length, 0);
    assert.equal(second.calls.probe.length, 0);
    assert.equal(readLockOwner(fx.dshHome), null);
  } finally {
    fx.cleanup();
  }
});

test("apply 自动 trial+探测：点名失败包隔离 → 回滚 → 重试成功；install 对齐调用的清单快照正确", async () => {
  const fx = createFixture({
    desktopBundles: [
      "@deepseek-ai/dsh-base",
      "@deepseek-ai/dsh-web-app",
      "demo-web",
      "demo-ok",
      "demo-bad",
      "dsh-tray-bridge",
    ],
    bundles: {
      "demo-ok": pluginManifest("demo-ok", "1.1.0"),
      "demo-bad": pluginManifest("demo-bad", "1.0.0"),
    },
  });
  try {
    const installs = [];
    const probes = [];
    let probeCount = 0;
    const deps = {
      now: () => new Date("2026-12-17T00:00:00.000Z"),
      isPidAlive: () => false,
      detectService: () => ({ running: false, source: null, pid: null, origin: null }),
      runInstall: async () => {
        installs.push(fx.readWebManifest().dsh.profile.bundles);
        return { code: 0, stdout: "", stderr: "", timedOut: false };
      },
      runProbe: async () => {
        probeCount += 1;
        probes.push(fx.readWebManifest().dsh.profile.bundles);
        if (probeCount === 1) {
          return { ok: false, ready: true, failures: ["demo-bad"], error: "启动日志点名失败 bundle：demo-bad" };
        }
        return { ok: true, ready: true, failures: [], port: 41002 };
      },
    };
    const result = await apply(baseOptions(fx, deps));
    assert.equal(result.ok, true);
    assert.equal(result.changed, true);
    assert.equal(result.rounds, 2);
    assert.deepEqual(result.quarantined, ["demo-bad"]);
    assert.deepEqual(result.applied.bundles, [
      "@deepseek-ai/dsh-base",
      "@deepseek-ai/dsh-web-app",
      "dsh-tray-bridge",
      "demo-web",
      "demo-ok",
    ]);
    assert.equal(probes.length, 2);
    assert.deepEqual(probes[0], [
      "@deepseek-ai/dsh-base",
      "@deepseek-ai/dsh-web-app",
      "dsh-tray-bridge",
      "demo-web",
      "demo-ok",
      "demo-bad",
    ]);
    assert.deepEqual(probes[1], [
      "@deepseek-ai/dsh-base",
      "@deepseek-ai/dsh-web-app",
      "dsh-tray-bridge",
      "demo-web",
      "demo-ok",
    ]);
    assert.deepEqual(installs, [
      ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-tray-bridge", "demo-web", "demo-ok", "demo-bad"],
      ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-tray-bridge"],
      ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-tray-bridge", "demo-web", "demo-ok"],
    ]);
    assert.deepEqual(fx.readWebManifest().dsh.profile.bundles, result.applied.bundles);

    const state = fx.readState();
    assert.deepEqual(state.quarantine, {
      "demo-bad": { version: "1.0.0", at: "2026-12-17T00:00:00.000Z", reason: "probe-failed" },
    });
    assert.deepEqual(state.managed, { bundles: ["demo-web", "demo-ok"], dependencies: ["demo-web", "demo-ok"] });
    assert.deepEqual(state.lastApply.quarantined, ["demo-bad"]);
    assert.equal(existsSync(transactionDirFor(fx.dshHome)), false);
    assert.equal(readLockOwner(fx.dshHome), null);
  } finally {
    fx.cleanup();
  }
});

test("探测基础设施失败：回滚并重跑官方 install 对齐，不隔离任何插件", async () => {
  const fx = createFixture({
    desktopBundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "demo-web", "demo-probe", "dsh-tray-bridge"],
  });
  try {
    const before = fx.readWebManifest();
    const installs = [];
    const deps = {
      now: () => new Date("2026-12-17T00:00:00.000Z"),
      isPidAlive: () => false,
      detectService: () => ({ running: false, source: null, pid: null, origin: null }),
      runInstall: async () => {
        installs.push(fx.readWebManifest());
        return { code: 0, stdout: "", stderr: "", timedOut: false };
      },
      runProbe: async () => ({
        ok: false, ready: false, failures: [], exitCode: null, timedOut: true, error: "探测宿主启动超时（30ms）",
      }),
    };
    await assert.rejects(
      () => apply(baseOptions(fx, deps)),
      (error) => error.code === "probe-failed" && /未隔离/.test(error.message) && /超时/.test(error.message),
    );
    assert.deepEqual(fx.readWebManifest(), before, "web 清单必须恢复为 apply 前");
    assert.equal(fx.readState(), null, "state.json 恢复为不存在（apply 前无状态）");
    assert.equal(existsSync(transactionDirFor(fx.dshHome)), false);
    assert.equal(existsSync(fx.paths.overlayDir), false);
    assert.equal(readLockOwner(fx.dshHome), null);
    assert.equal(installs.length, 2);
    assert.equal(installs[0].dependencies["demo-probe"], "link:D:/plugins/demo-probe");
    assert.deepEqual(installs[1], before);
  } finally {
    fx.cleanup();
  }
});

test("探测日志点名了不在 trial 受管列表的包：不隔离、回滚报错并带上包名", async () => {
  const fx = createFixture();
  try {
    const before = fx.readWebManifest();
    const { calls, deps } = createRecorder(fx, {
      runProbe: async () => ({
        ok: false, ready: true, failures: ["preexisting-weblocal"], exitCode: null, timedOut: false, error: "",
      }),
    });
    await assert.rejects(
      () => apply(baseOptions(fx, deps)),
      (error) => error.code === "probe-failed" && /未隔离/.test(error.message) && /preexisting-weblocal/.test(error.message),
    );
    assert.deepEqual(fx.readWebManifest(), before);
    assert.equal(fx.readState(), null);
    assert.equal(calls.install.length, 2);
    assert.equal(existsSync(transactionDirFor(fx.dshHome)), false);
    assert.equal(readLockOwner(fx.dshHome), null);
  } finally {
    fx.cleanup();
  }
});

test("install 失败：回滚配置 + 对齐 install；若对齐也失败则保留事务，recover 可重试成功", async () => {
  // 场景 1：apply install 失败，回滚对齐成功
  const fx1 = createFixture();
  try {
    const before = fx1.readWebManifest();
    let installCount = 0;
    const deps1 = {
      now: () => new Date("2026-12-17T00:00:00.000Z"),
      isPidAlive: () => false,
      detectService: () => ({ running: false }),
      runInstall: async () => {
        installCount += 1;
        if (installCount === 1) return { code: 1, stdout: "", stderr: "ERR_PNPM boom", timedOut: false };
        return { code: 0, stdout: "", stderr: "", timedOut: false };
      },
      runProbe: async () => ({ ok: true, ready: true, failures: [] }),
    };
    await assert.rejects(
      () => apply(baseOptions(fx1, deps1)),
      (error) => error.code === "install-failed" && /ERR_PNPM boom/.test(error.message) && /已回滚/.test(error.message),
    );
    assert.deepEqual(fx1.readWebManifest(), before);
    assert.equal(fx1.readState(), null);
    assert.equal(installCount, 2);
    assert.equal(existsSync(transactionDirFor(fx1.dshHome)), false);
    assert.equal(readLockOwner(fx1.dshHome), null);
  } finally {
    fx1.cleanup();
  }

  // 场景 2：apply install 失败 + 回滚对齐也失败 → 事务保留；recover 重试成功
  const fx2 = createFixture();
  try {
    const before = fx2.readWebManifest();
    let mode = "fail-both";
    const installSnapshots = [];
    const deps2 = {
      now: () => new Date("2026-12-17T00:00:00.000Z"),
      isPidAlive: () => false,
      detectService: () => ({ running: false }),
      runInstall: async () => {
        installSnapshots.push(fx2.readWebManifest());
        if (mode === "fail-both") return { code: 1, stdout: "", stderr: "ERR_PNPM down", timedOut: false };
        return { code: 0, stdout: "", stderr: "", timedOut: false, mode: "node" };
      },
      runProbe: async () => ({ ok: true, ready: true, failures: [] }),
    };
    await assert.rejects(
      () => apply(baseOptions(fx2, deps2)),
      (error) => error.code === "rollback-install-failed" && /事务已保留/.test(error.message) && /recover/.test(error.message),
    );
    assert.equal(readTransaction(fx2.dshHome).state, "ready");
    assert.deepEqual(fx2.readWebManifest(), before);
    assert.equal(readLockOwner(fx2.dshHome), null);
    assert.equal(installSnapshots.every((m) => m !== null && m.dsh !== undefined), true);

    mode = "ok";
    const recovered = await recover(baseOptions(fx2, deps2));
    assert.equal(recovered.ok, true);
    assert.equal(recovered.recovered, true);
    assert.equal(recovered.restored, true);
    assert.deepEqual(fx2.readWebManifest(), before);
    assert.equal(existsSync(transactionDirFor(fx2.dshHome)), false);
    assert.equal(readLockOwner(fx2.dshHome), null);
    const again = await recover(baseOptions(fx2, deps2));
    assert.equal(again.recovered, false);
  } finally {
    fx2.cleanup();
  }
});

test("崩溃残留：apply 拒绝并提示 recover；recover 拒绝运行中的服务/丢弃不完整事务/恢复完整事务", async () => {
  const fx = createFixture();
  try {
    const before = fx.readWebManifest();
    createTransaction(fx.dshHome, { token: "tx", webProfileDir: fx.webDir, now: () => 0 });
    fx.writeWebManifest({ name: "broken-half-applied", dependencies: { junk: "1" }, dsh: { profile: { bundles: ["junk"] } } });
    fx.writeState({ version: 1, managed: { bundles: ["junk"], dependencies: ["junk"] }, quarantine: {} });

    const rec = createRecorder(fx);
    await assert.rejects(
      () => apply(baseOptions(fx, rec.deps)),
      (error) => error.code === "needs-recover" && /recover/.test(error.message),
    );
    assert.equal(rec.calls.install.length, 0, "存在残留事务时 apply 不得改动/安装");
    assert.equal(readTransaction(fx.dshHome).state, "ready");
    assert.equal(readLockOwner(fx.dshHome), null);

    const runningRec = createRecorder(fx, { detectService: () => ({ running: true, pid: 777, origin: null }) });
    await assert.rejects(
      () => recover(baseOptions(fx, runningRec.deps)),
      (error) => error.code === "web-service-running" && /777/.test(error.message),
    );
    assert.equal(readTransaction(fx.dshHome).state, "ready");
    assert.equal(runningRec.calls.install.length, 0);

    const okRec = createRecorder(fx, {
      runInstall: async () => {
        okRec.calls.install.push({ manifest: fx.readWebManifest() });
        return { code: 0, stdout: "", stderr: "", timedOut: false, mode: "node" };
      },
    });
    const recovered = await recover(baseOptions(fx, okRec.deps));
    assert.equal(recovered.recovered, true);
    assert.deepEqual(fx.readWebManifest(), before);
    assert.equal(fx.readState(), null, "apply 前的 state.json 不存在 → recover 后删除");
    assert.equal(okRec.calls.install.length, 1);
    assert.deepEqual(okRec.calls.install[0].manifest, before);
    assert.equal(existsSync(transactionDirFor(fx.dshHome)), false);
    assert.equal(readLockOwner(fx.dshHome), null);

    // 不完整事务目录（无 tx.json）：可安全丢弃，不跑 install
    mkdirSync(transactionDirFor(fx.dshHome), { recursive: true });
    writeFileSync(join(transactionDirFor(fx.dshHome), "junk.txt"), "x");
    const incompleteRec = createRecorder(fx);
    const discarded = await recover(baseOptions(fx, incompleteRec.deps));
    assert.equal(discarded.recovered, false);
    assert.equal(discarded.discardedIncomplete, true);
    assert.equal(incompleteRec.calls.install.length, 0);
    assert.equal(existsSync(transactionDirFor(fx.dshHome)), false);

    // 没有事务：no-op
    const none = await recover(baseOptions(fx, incompleteRec.deps));
    assert.equal(none.recovered, false);
    assert.equal(none.discardedIncomplete, false);
  } finally {
    fx.cleanup();
  }
});

test("锁竞争：活跃锁存在时 apply 拒绝 lock-busy，不改配置/不安装/不误删他人锁", async () => {
  const fx = createFixture();
  try {
    acquireLock(fx.dshHome, { token: "held-by-other", pid: 999, isPidAlive: (pid) => pid === 999 });
    const { calls, deps } = createRecorder(fx, { isPidAlive: (pid) => pid === 999 });
    await assert.rejects(
      () => apply(baseOptions(fx, deps)),
      (error) => error.code === "lock-busy" && error.owner?.token === "held-by-other",
    );
    assert.equal(calls.install.length, 0);
    assert.equal(calls.probe.length, 0);
    assert.equal(readLockOwner(fx.dshHome).token, "held-by-other");
    releaseLock(fx.dshHome, "held-by-other");
  } finally {
    fx.cleanup();
  }
});

test("web 服务运行中：默认拒绝 --stop-service 才停；停服失败向上报错且不安装", async () => {
  const fx = createFixture();
  try {
    const running = () => ({ running: true, source: "web-service-state", pid: 321, origin: "http://127.0.0.1:3080" });
    const rec = createRecorder(fx, { detectService: running });
    await assert.rejects(
      () => apply(baseOptions(fx, rec.deps)),
      (error) => error.code === "web-service-running" && /321/.test(error.message) && /--stop-service/.test(error.message),
    );
    assert.equal(rec.calls.stop.length, 0);
    assert.equal(rec.calls.install.length, 0);
    assert.equal(readLockOwner(fx.dshHome), null);

    const stopped = await apply({ ...baseOptions(fx, rec.deps), stopService: true });
    assert.equal(stopped.ok, true);
    assert.equal(stopped.changed, true);
    assert.equal(rec.calls.stop.length, 1);
    assert.equal(rec.calls.install.length, 1);
    assert.equal(rec.calls.probe.length, 1);
    assert.equal(readLockOwner(fx.dshHome), null);

    // stopService 失败：错误透传，不安装
    const rec2 = createRecorder(fx, {
      detectService: running,
      stopServiceFn: async () => {
        const error = new Error("停止网页版服务失败：pid 321 仍然存活");
        error.code = "stop-service-failed";
        throw error;
      },
    });
    await assert.rejects(
      () => apply({ ...baseOptions(fx, rec2.deps), stopService: true }),
      (error) => error.code === "stop-service-failed" && /321/.test(error.message),
    );
    assert.equal(rec2.calls.install.length, 0);
    assert.equal(readLockOwner(fx.dshHome), null);
  } finally {
    fx.cleanup();
  }
});

test("needs-exemption：未显式豁免时不带入；在 web profile 授权后 apply 才带入", async () => {
  const fx = createFixture({
    desktopBundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-tray-bridge", "demo-exempt"],
    bundles: {
      "demo-exempt": {
        ...pluginManifest("demo-exempt", "1.0.0", { client: { platform: "web" } }),
        engines: { dsh: ">=0.4.0" },
      },
    },
  });
  try {
    const planned = plan(baseOptions(fx));
    assert.deepEqual(planned.includedBundles, []);
    assert.deepEqual(planned.pendingExemptions, [
      {
        name: "demo-exempt",
        version: "1.0.0",
        requirements: { "engines.dsh": ">=0.4.0" },
        runtimeVersion: "0.3.0-rc.3",
        command: "dsh plugin --profile web allow-version demo-exempt@1.0.0 --dsh-version 0.3.0-rc.3 --accept-risk",
      },
    ]);
    assert.equal(planned.hasChanges, false);

    const rec = createRecorder(fx);
    const unchanged = await apply(baseOptions(fx, rec.deps));
    assert.equal(unchanged.ok, true);
    assert.equal(unchanged.changed, false);
    assert.equal(rec.calls.install.length, 0);
    assert.equal(rec.calls.probe.length, 0);
    assert.equal(fx.readWebManifest().dsh.profile.bundles.includes("demo-exempt"), false);

    // 在 web profile 通过官方机制显式豁免
    fx.writeWebCompatibility({ "demo-exempt@1.0.0": ["0.3.0-rc.3"] });
    const rec2 = createRecorder(fx);
    const applied = await apply(baseOptions(fx, rec2.deps));
    assert.equal(applied.changed, true);
    assert.deepEqual(applied.applied.bundles, [
      "@deepseek-ai/dsh-base",
      "@deepseek-ai/dsh-web-app",
      "dsh-tray-bridge",
      "demo-exempt",
    ]);
    assert.equal(applied.applied.dependencies["demo-exempt"], "link:D:/plugins/demo-exempt");
    assert.equal(rec2.calls.install.length, 1);
    assert.equal(rec2.calls.probe.length, 1);
    assert.deepEqual(fx.readState().managed, { bundles: ["demo-exempt"], dependencies: ["demo-exempt"] });
  } finally {
    fx.cleanup();
  }
});

test("managed 清理与 webLocal 保留：只删我们加过的旧项，用户手装项原样保留", async () => {
  const fx = createFixture({
    desktopBundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-tray-bridge"],
    webManifest: {
      name: "dsh-profile-web",
      private: true,
      dependencies: {
        "dsh-tray-bridge": "link:D:/web/tray-bridge",
        "web-local-x": "link:D:/web/local-x",
        "old-managed": "link:D:/old/managed",
      },
      dsh: { profile: { bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-tray-bridge", "web-local-x", "old-managed"] } },
    },
    state: {
      version: 1,
      managed: { bundles: ["old-managed"], dependencies: ["old-managed"] },
      quarantine: {},
      overlayEntries: [],
    },
  });
  try {
    const rec = createRecorder(fx);
    const result = await apply(baseOptions(fx, rec.deps));
    assert.equal(result.changed, true);
    const manifest = fx.readWebManifest();
    assert.deepEqual(manifest.dsh.profile.bundles, [
      "@deepseek-ai/dsh-base",
      "@deepseek-ai/dsh-web-app",
      "dsh-tray-bridge",
      "web-local-x",
    ]);
    assert.deepEqual(manifest.dependencies, {
      "dsh-tray-bridge": "link:D:/web/tray-bridge",
      "web-local-x": "link:D:/web/local-x",
    });
    assert.deepEqual(fx.readState().managed, { bundles: [], dependencies: [] });
    assert.equal(rec.calls.install.length, 1);
  } finally {
    fx.cleanup();
  }
});

test("overlay bundle：policy.excludeEntries 生成并挂到最后；清空策略后随 apply 移除", async () => {
  const fx = createFixture({
    desktopBundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "demo-web", "dsh-tray-bridge"],
    policy: { version: 1, excludeEntries: ["legacy-entry"] },
  });
  try {
    const rec = createRecorder(fx);
    const result = await apply(baseOptions(fx, rec.deps));
    assert.equal(result.changed, true);
    const manifest = fx.readWebManifest();
    assert.deepEqual(manifest.dsh.profile.bundles, [
      "@deepseek-ai/dsh-base",
      "@deepseek-ai/dsh-web-app",
      "dsh-tray-bridge",
      "demo-web",
      OVERLAY_PACKAGE_NAME,
    ]);
    assert.equal(manifest.dependencies[OVERLAY_PACKAGE_NAME], overlayDependencySpec(fx.paths.overlayDir));
    assert.match(manifest.dependencies[OVERLAY_PACKAGE_NAME], /^link:[A-Za-z]:\//);

    const overlayPackage = readJson(join(fx.paths.overlayDir, "package.json"));
    assert.equal(overlayPackage.name, OVERLAY_PACKAGE_NAME);
    assert.equal(overlayPackage.dsh.bundle.patch, "./cordis.patch.yml");
    const patch = readFileSync(join(fx.paths.overlayDir, "cordis.patch.yml"), "utf8");
    assert.match(patch, /- id: legacy-entry\n  disabled: true/);
    assert.equal(rec.calls.install[0].overlayExists, true);
    assert.equal(rec.calls.probe[0].overlayExists, true);
    assert.deepEqual(fx.readState().overlayEntries, ["legacy-entry"]);
    assert.deepEqual(fx.readState().managed.bundles, ["demo-web", OVERLAY_PACKAGE_NAME]);
    assert.equal(rec.calls.install.length, 1);

    // 清空策略 → 移除 overlay 文件/依赖/bundle
    fx.writePolicy({ version: 1, excludeEntries: [] });
    const rec2 = createRecorder(fx);
    const removed = await apply(baseOptions(fx, rec2.deps));
    assert.equal(removed.changed, true);
    assert.equal(existsSync(fx.paths.overlayDir), false);
    const manifest2 = fx.readWebManifest();
    assert.deepEqual(manifest2.dsh.profile.bundles, [
      "@deepseek-ai/dsh-base",
      "@deepseek-ai/dsh-web-app",
      "dsh-tray-bridge",
      "demo-web",
    ]);
    assert.equal(Object.prototype.hasOwnProperty.call(manifest2.dependencies, OVERLAY_PACKAGE_NAME), false);
    assert.equal(rec2.calls.install[0].overlayExists, false);
    assert.deepEqual(fx.readState().overlayEntries, []);
    assert.deepEqual(fx.readState().managed.bundles, ["demo-web"]);
  } finally {
    fx.cleanup();
  }
});

test("web profile 清单缺失：apply 创建最小 profile 清单（name/private/dependencies/dsh.profile.bundles）", async () => {
  const fx = createFixture({
    desktopBundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "demo-web", "dsh-tray-bridge"],
    webManifest: null,
  });
  try {
    const rec = createRecorder(fx);
    const result = await apply(baseOptions(fx, rec.deps));
    assert.equal(result.changed, true);
    const manifest = fx.readWebManifest();
    assert.equal(manifest.name, "dsh-profile-web");
    assert.equal(manifest.private, true);
    assert.deepEqual(manifest.dsh.profile.bundles, [
      "@deepseek-ai/dsh-base",
      "@deepseek-ai/dsh-web-app",
      "dsh-tray-bridge",
      "demo-web",
    ]);
    assert.deepEqual(manifest.dependencies, {
      "dsh-tray-bridge": "link:D:/plugins/dsh-tray-bridge",
      "demo-web": "link:D:/plugins/demo-web",
    });
    assert.equal(rec.calls.install.length, 1);
  } finally {
    fx.cleanup();
  }
});

test("坏 policy：apply 抛错且释放锁、不改配置、不安装；探测抛异常也会恢复 web-service 快照并回滚", async () => {
  const fx = createFixture();
  try {
    const before = fx.readWebManifest();
    fx.writePolicyText("{bad");
    const rec = createRecorder(fx);
    await assert.rejects(() => apply(baseOptions(fx, rec.deps)), /policy\.json 不是合法 JSON/);
    assert.equal(readLockOwner(fx.dshHome), null);
    assert.equal(rec.calls.install.length, 0);
    assert.deepEqual(fx.readWebManifest(), before);

    // 修复 policy，模拟探测函数抛异常 + 注入 capture/restore 断言恢复调用
    fx.writePolicy({ version: 1 });
    let probeState = "orig";
    let restoredArg = null;
    const rec2 = createRecorder(fx);
    const deps = {
      ...rec2.deps,
      captureWebState: () => ({ snap: probeState }),
      restoreWebState: (snap) => {
        restoredArg = snap;
      },
      runProbe: async () => {
        probeState = "dirty";
        throw new Error("probe boom");
      },
    };
    await assert.rejects(
      () => apply(baseOptions(fx, deps)),
      (error) => error.code === "probe-failed" && /探测执行异常：probe boom/.test(error.message) && /未隔离/.test(error.message),
    );
    assert.deepEqual(restoredArg, { snap: "orig" });
    assert.equal(probeState, "dirty", "注入的 restore 只记录参数（真实 restore 由 runtime 单测覆盖）");
    assert.deepEqual(fx.readWebManifest(), before);
    assert.equal(fx.readState(), null);
    assert.equal(rec2.calls.install.length, 2);
    assert.equal(existsSync(transactionDirFor(fx.dshHome)), false);
    assert.equal(readLockOwner(fx.dshHome), null);
  } finally {
    fx.cleanup();
  }
});

test("status：只读摘要含 policy/state/事务/锁/服务状态与 policyError", () => {
  const fx = createFixture({
    state: {
      version: 1,
      managed: { bundles: ["demo-web"], dependencies: ["demo-web"] },
      quarantine: { "demo-bad": { version: "1.0.0", at: "t", reason: "probe-failed" } },
      overlayEntries: [],
    },
  });
  try {
    const initial = status({ dshHome: fx.dshHome });
    assert.equal(initial.ok, true);
    assert.deepEqual(initial.policy, { include: [], exclude: [], excludeEntries: [] });
    assert.equal(initial.policyError, null);
    assert.deepEqual(initial.state.managed, { bundles: ["demo-web"], dependencies: ["demo-web"] });
    assert.equal(initial.state.quarantine["demo-bad"].reason, "probe-failed");
    assert.deepEqual(initial.transaction, { exists: false, state: "absent" });
    assert.equal(initial.lock, null);
    assert.equal(initial.serviceRunning, false);

    fx.writePolicyText("{bad");
    const bad = status({ dshHome: fx.dshHome });
    assert.equal(bad.policy, null);
    assert.match(bad.policyError, /policy\.json 不是合法 JSON/);

    acquireLock(fx.dshHome, { token: "tok-status", pid: 44, isPidAlive: () => true });
    createTransaction(fx.dshHome, { token: "tx", webProfileDir: fx.webDir });
    const withLock = status({
      dshHome: fx.dshHome,
      detectService: () => ({ running: true, pid: 55, origin: "http://127.0.0.1:3080" }),
    });
    assert.equal(withLock.lock.token, "tok-status");
    assert.deepEqual(withLock.transaction, { exists: true, state: "ready" });
    assert.equal(withLock.serviceRunning, true);
    assert.equal(withLock.service.pid, 55);
    releaseLock(fx.dshHome, "tok-status");
  } finally {
    fx.cleanup();
  }
});

test("recover：使用事务记录的 webProfile 名对齐（自定义 profile 不重复传参也正确）；apply 写入事务的 webProfile 正确", async () => {
  const fx = createFixture({ webProfile: "webx" });
  try {
    const before = fx.readWebManifest();
    createTransaction(fx.dshHome, { token: "tx", webProfile: "webx", webProfileDir: fx.webDir, now: () => 0 });
    fx.writeWebManifest({ name: "broken", dependencies: {}, dsh: { profile: { bundles: ["junk"] } } });

    const installCalls = [];
    const rec = createRecorder(fx, {
      runInstall: async (options) => {
        installCalls.push(options);
        return { code: 0, stdout: "", stderr: "", timedOut: false, mode: "node" };
      },
    });
    const result = await recover({
      dshHome: fx.dshHome,
      installRoot: fx.installRoot,
      webProfile: "web",
      ...rec.deps,
    });
    assert.equal(result.recovered, true);
    assert.equal(result.webProfile, "webx");
    assert.deepEqual(fx.readWebManifest(), before);
    assert.equal(installCalls.length, 1);
    assert.equal(installCalls[0].webProfile, "webx");
    assert.equal(installCalls[0].webProfileDir, fx.webDir);
    assert.equal(existsSync(transactionDirFor(fx.dshHome)), false);
    assert.equal(readLockOwner(fx.dshHome), null);

    // apply 在自定义 webProfile 下创建的事务 meta 记录同一个 webProfile 名（回滚/对齐也用它）
    const installed = [];
    const rec2 = createRecorder(fx, {
      runInstall: async (options) => {
        installed.push(options);
        if (installed.length === 1) return { code: 1, stdout: "", stderr: "boom", timedOut: false };
        return { code: 0, stdout: "", stderr: "", timedOut: false, mode: "node" };
      },
    });
    await assert.rejects(
      () => apply({ dshHome: fx.dshHome, installRoot: fx.installRoot, webProfile: "webx", ...rec2.deps }),
      (error) => error.code === "install-failed",
    );
    assert.equal(installed.every((options) => options.webProfile === "webx" && options.webProfileDir === fx.webDir), true);
    assert.equal(existsSync(transactionDirFor(fx.dshHome)), false);
    assert.deepEqual(fx.readWebManifest(), before);
  } finally {
    fx.cleanup();
  }
});
