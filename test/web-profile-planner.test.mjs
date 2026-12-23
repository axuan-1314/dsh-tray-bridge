// test/web-profile-planner.test.mjs —— 网页版插件兼容纯规划器契约（全部使用合成插件 fixture）。

import test from "node:test";
import assert from "node:assert/strict";

import { planWebProfile } from "../lib/web-profile-compat/planner.js";
import { OVERLAY_PACKAGE_NAME } from "../lib/web-profile-compat/constants.js";

const RUNTIME = "0.3.0-rc.3";
const OVERLAY_SPEC = "link:D:/home/web-profile-compat/overlay";

function pkg(name, version = "1.0.0", dsh = {}) {
  return { name, version, dsh: { bundle: { patch: "./cordis.patch.yml" }, ...dsh } };
}

function makeSnapshot({
  desktopBundles,
  desktopDeps = {},
  bundles = {},
  webBundles = [],
  webDeps = {},
  webCompatibility = {},
  runtimeVersion = RUNTIME,
  platform = "win32",
  dshHome = "D:\\home",
  desktopDir = "D:\\dsh\\profiles\\desktop",
  webDir = "D:\\dsh\\profiles\\web",
  webManifestPresent = true,
} = {}) {
  return {
    dshHome,
    runtimeVersion,
    platform,
    desktop: {
      dir: desktopDir,
      manifest: { dependencies: desktopDeps, dsh: { profile: { bundles: desktopBundles } } },
      bundles,
    },
    web: {
      dir: webDir,
      manifest: webManifestPresent ? { dependencies: webDeps, dsh: { profile: { bundles: webBundles } } } : null,
      compatibility: webCompatibility,
    },
  };
}

function decisionOf(plan, name) {
  return plan.decisions.find((decision) => decision.name === name);
}

test("规划器：分类优先级、依赖归一化、overlay、managed 清理、webLocal 保留、trial 与 needs-exemption", () => {
  const snapshot = makeSnapshot({
    desktopDir: "D:\\dsh\\profiles\\desktop",
    desktopBundles: [
      "@deepseek-ai/dsh-base",
      "@deepseek-ai/dsh-web-app",
      "@deepseek-ai/dsh-desktop-host",
      "demo-web",
      "demo-probe",
      "demo-meta-false",
      "demo-policy",
      "demo-desktop",
      "demo-exempt",
      "demo-excluded",
      "demo-quarantined",
      "demo-invalid-meta",
      "dsh-tray-bridge",
    ],
    desktopDeps: {
      "dsh-tray-bridge": "link:..\\..\\plugins\\tray-bridge-desktop",
      "demo-web": "link:..\\..\\plugins\\demo-web",
      "demo-probe": "file:..\\..\\plugins\\demo-probe.tgz",
      "demo-meta-false": "link:..\\..\\plugins\\demo-meta-false",
      "demo-policy": "link:..\\..\\plugins\\demo-policy",
      "demo-desktop": "link:..\\..\\plugins\\demo-desktop",
      "demo-exempt": "link:..\\..\\plugins\\demo-exempt",
      "demo-excluded": "link:..\\..\\plugins\\demo-excluded",
      "demo-invalid-meta": "link:..\\..\\plugins\\demo-invalid-meta",
      "demo-quarantined": "link:..\\..\\plugins\\demo-quarantined",
    },
    bundles: {
      "@deepseek-ai/dsh-base": { origin: "installation", manifest: pkg("@deepseek-ai/dsh-base") },
      "@deepseek-ai/dsh-web-app": { origin: "installation", manifest: pkg("@deepseek-ai/dsh-web-app") },
      "@deepseek-ai/dsh-desktop-host": { origin: "installation", manifest: pkg("@deepseek-ai/dsh-desktop-host") },
      "demo-web": {
        origin: "profile",
        manifest: pkg("demo-web", "1.0.0", {
          client: { platform: "web" },
          webProfile: { compatible: true, excludeEntries: ["demo-legacy-entry"] },
        }),
      },
      "demo-probe": { origin: "profile", manifest: pkg("demo-probe", "2.0.0") },
      "demo-meta-false": {
        origin: "profile",
        manifest: pkg("demo-meta-false", "1.0.0", { webProfile: { compatible: false, reason: "仅桌面" } }),
      },
      "demo-policy": {
        origin: "profile",
        manifest: pkg("demo-policy", "1.0.0", { client: { platform: "desktop" } }),
      },
      "demo-desktop": {
        origin: "profile",
        manifest: pkg("demo-desktop", "1.0.0", { client: { platform: "desktop" } }),
      },
      "demo-exempt": {
        origin: "profile",
        manifest: { ...pkg("demo-exempt", "1.0.0"), engines: { dsh: ">=0.4.0" } },
      },
      "demo-excluded": {
        origin: "profile",
        manifest: pkg("demo-excluded", "1.0.0", { client: { platform: "web" } }),
      },
      "demo-quarantined": {
        origin: "profile",
        manifest: pkg("demo-quarantined", "1.2.3", { client: { platform: "web" } }),
      },
      "demo-invalid-meta": {
        origin: "profile",
        manifest: pkg("demo-invalid-meta", "1.0.0", { webProfile: { compatible: "maybe" } }),
      },
      "dsh-tray-bridge": {
        origin: "profile",
        manifest: pkg("dsh-tray-bridge", "0.3.6", { client: { platform: "web" } }),
      },
    },
    webBundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-tray-bridge", "web-local-plugin", "old-managed"],
    webDeps: {
      "dsh-tray-bridge": "link:D:/web/tray-bridge",
      "web-local-plugin": "link:D:/web/local",
      "old-managed": "link:D:/old/managed",
    },
  });

  const plan = planWebProfile(snapshot, {
    policy: { version: 1, include: ["demo-policy"], exclude: ["demo-excluded"], excludeEntries: ["policy-entry"] },
    managed: { bundles: ["old-managed"], dependencies: ["old-managed"] },
    quarantine: { "demo-quarantined": { version: "1.2.3", reason: "probe-failed", at: "2026-12-17T00:00:00.000Z" } },
    overlayEntries: [],
  });

  // 决策
  assert.equal(decisionOf(plan, "@deepseek-ai/dsh-base").reason, "web-template");
  assert.equal(decisionOf(plan, "@deepseek-ai/dsh-web-app").reason, "web-template");
  assert.equal(decisionOf(plan, "@deepseek-ai/dsh-desktop-host").reason, "desktop-host");
  assert.deepEqual(
    { action: decisionOf(plan, "demo-web").action, reason: decisionOf(plan, "demo-web").reason, entries: decisionOf(plan, "demo-web").excludeEntries },
    { action: "include", reason: "metadata-compatible", entries: ["demo-legacy-entry"] },
  );
  assert.equal(decisionOf(plan, "demo-web").spec, "link:D:/dsh/plugins/demo-web");
  assert.equal(decisionOf(plan, "demo-probe").action, "probe");
  assert.equal(decisionOf(plan, "demo-probe").spec, "file:D:/dsh/plugins/demo-probe.tgz");
  assert.equal(decisionOf(plan, "demo-meta-false").action, "skip");
  assert.equal(decisionOf(plan, "demo-meta-false").reason, "metadata-incompatible");
  assert.equal(decisionOf(plan, "demo-meta-false").message, "仅桌面");
  assert.equal(decisionOf(plan, "demo-policy").reason, "policy-included");
  assert.equal(decisionOf(plan, "demo-desktop").reason, "non-web-platform");
  assert.equal(decisionOf(plan, "demo-exempt").action, "needs-exemption");
  assert.equal(decisionOf(plan, "demo-excluded").reason, "policy-excluded");
  assert.equal(decisionOf(plan, "demo-quarantined").reason, "quarantined");
  assert.equal(decisionOf(plan, "demo-invalid-meta").action, "probe");
  assert.equal(decisionOf(plan, "dsh-tray-bridge").reason, "required-by-web-service");
  assert.equal(plan.warnings.some((line) => line.includes("demo-invalid-meta") && line.includes("畸形的 dsh.webProfile")), true);

  // 分组
  assert.deepEqual(plan.includedBundles, ["demo-web", "demo-policy"]);
  assert.deepEqual(plan.probeBundles, ["demo-probe", "demo-invalid-meta"]);
  assert.deepEqual(plan.webLocalBundles, ["web-local-plugin"]);
  assert.deepEqual(plan.pendingExemptions, [
    {
      name: "demo-exempt",
      version: "1.0.0",
      requirements: { "engines.dsh": ">=0.4.0" },
      runtimeVersion: RUNTIME,
      command: "dsh plugin --profile web allow-version demo-exempt@1.0.0 --dsh-version 0.3.0-rc.3 --accept-risk",
    },
  ]);

  // overlay 条目：policy 全局 + 进入目标的元数据条目（排序去重）
  assert.deepEqual(plan.overlayEntries, ["demo-legacy-entry", "policy-entry"]);
  assert.deepEqual(plan.desired.overlayEntries, ["demo-legacy-entry", "policy-entry"]);
  assert.deepEqual(plan.trial.overlayEntries, ["demo-legacy-entry", "policy-entry"]);

  // 目标 bundles：模板 → 必需 → include（候选顺序）→ webLocal → overlay
  assert.deepEqual(plan.desired.bundles, [
    "@deepseek-ai/dsh-base",
    "@deepseek-ai/dsh-web-app",
    "dsh-tray-bridge",
    "demo-web",
    "demo-policy",
    "web-local-plugin",
    OVERLAY_PACKAGE_NAME,
  ]);
  assert.deepEqual(plan.trial.bundles, [
    "@deepseek-ai/dsh-base",
    "@deepseek-ai/dsh-web-app",
    "dsh-tray-bridge",
    "demo-web",
    "demo-policy",
    "demo-probe",
    "demo-invalid-meta",
    "web-local-plugin",
    OVERLAY_PACKAGE_NAME,
  ]);

  // 依赖：必需沿用 web 现有 spec；include 归一化写入；managed 清理 old-managed；webLocal 依赖保留
  assert.equal(plan.desired.dependencies["dsh-tray-bridge"], "link:D:/web/tray-bridge");
  assert.equal(plan.desired.dependencies["demo-web"], "link:D:/dsh/plugins/demo-web");
  assert.equal(plan.desired.dependencies["demo-policy"], "link:D:/dsh/plugins/demo-policy");
  assert.equal(plan.desired.dependencies["web-local-plugin"], "link:D:/web/local");
  assert.equal(plan.desired.dependencies[OVERLAY_PACKAGE_NAME], OVERLAY_SPEC);
  assert.equal(Object.prototype.hasOwnProperty.call(plan.desired.dependencies, "old-managed"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(plan.desired.dependencies, "demo-probe"), false);
  assert.equal(plan.trial.dependencies["demo-probe"], "file:D:/dsh/plugins/demo-probe.tgz");
  assert.equal(plan.trial.dependencies["demo-invalid-meta"], "link:D:/dsh/plugins/demo-invalid-meta");

  assert.deepEqual(plan.addedDependencies.map((item) => item.name).sort(), [
    "demo-invalid-meta",
    "demo-policy",
    "demo-probe",
    "demo-web",
    OVERLAY_PACKAGE_NAME,
  ]);
  assert.deepEqual(plan.removedBundles, ["old-managed"]);
  assert.deepEqual(plan.removedDependencies, ["old-managed"]);

  // managed：只含非模板/非必需 + overlay；trial 含 probe 候选
  assert.deepEqual(plan.desired.managed, {
    bundles: ["demo-web", "demo-policy", OVERLAY_PACKAGE_NAME],
    dependencies: ["demo-web", "demo-policy", OVERLAY_PACKAGE_NAME],
  });
  assert.deepEqual(plan.trial.managed, {
    bundles: ["demo-web", "demo-policy", "demo-probe", "demo-invalid-meta", OVERLAY_PACKAGE_NAME],
    dependencies: ["demo-web", "demo-policy", "demo-probe", "demo-invalid-meta", OVERLAY_PACKAGE_NAME],
  });

  assert.equal(plan.hasChanges, true);
  assert.match(plan.fingerprint, /^[0-9a-f]{64}$/);
  assert.equal(planWebProfile(snapshot, {
    policy: { include: ["demo-policy"], exclude: ["demo-excluded"], excludeEntries: ["policy-entry"] },
    managed: { bundles: ["old-managed"], dependencies: ["old-managed"] },
    quarantine: { "demo-quarantined": { version: "1.2.3", reason: "probe-failed" } },
    overlayEntries: [],
  }).fingerprint, plan.fingerprint);
});

test("needs-exemption：web profile 已有精确豁免时正常 include；desktop 豁免不会被读取", () => {
  const snapshot = makeSnapshot({
    desktopBundles: ["demo-exempt"],
    desktopDeps: { "demo-exempt": "link:..\\..\\plugins\\demo-exempt" },
    bundles: {
      "demo-exempt": {
        origin: "profile",
        manifest: { ...pkg("demo-exempt", "1.0.0", { client: { platform: "web" } }), engines: { dsh: ">=0.4.0" } },
      },
    },
    webCompatibility: { "demo-exempt@1.0.0": ["0.3.0-rc.3"] },
  });
  // 桌面若存在豁免文件也不会被读取（快照层只读 web compatibility.json）；这里显式塞入反证。
  snapshot.desktop.compatibility = { "demo-exempt@1.0.0": ["0.3.0-rc.3"] };
  const plan = planWebProfile(snapshot, {});
  assert.equal(decisionOf(plan, "demo-exempt").action, "include");
  assert.deepEqual(plan.pendingExemptions, []);
  assert.deepEqual(plan.includedBundles, ["demo-exempt"]);

  const withoutExemption = planWebProfile(makeSnapshot({
    desktopBundles: ["demo-exempt"],
    desktopDeps: { "demo-exempt": "link:..\\..\\plugins\\demo-exempt" },
    bundles: snapshot.desktop.bundles,
  }), {});
  assert.equal(decisionOf(withoutExemption, "demo-exempt").action, "needs-exemption");
  assert.equal(withoutExemption.pendingExemptions.length, 1);
});

test("缺失依赖来源 → 降级 skip missing-dependency-spec", () => {
  const snapshot = makeSnapshot({
    desktopBundles: ["demo-no-spec", "@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"],
    desktopDeps: {},
    bundles: {
      "demo-no-spec": { origin: "profile", manifest: pkg("demo-no-spec", "1.0.0", { client: { platform: "web" } }) },
    },
  });
  const plan = planWebProfile(snapshot, {});
  assert.equal(decisionOf(plan, "demo-no-spec").action, "skip");
  assert.equal(decisionOf(plan, "demo-no-spec").reason, "missing-dependency-spec");
  assert.deepEqual(plan.includedBundles, []);
  // 必需插件 dsh-tray-bridge：桌面/web 清单都没有来源 → 仍 include 但给 warning
  assert.equal(decisionOf(plan, "dsh-tray-bridge").action, "include");
  assert.equal(plan.warnings.some((line) => line.includes("无法确定 dsh-tray-bridge 的依赖来源")), true);
});

test("policy.include 能把桌面依赖里已解析、但桌面未启用的 bundle 带入网页版", () => {
  const snapshot = makeSnapshot({
    desktopBundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-tray-bridge"],
    desktopDeps: { "demo-extra": "link:..\\..\\plugins\\demo-extra", "demo-other": "link:..\\..\\plugins\\demo-other" },
    bundles: {
      "demo-extra": { origin: "profile", manifest: pkg("demo-extra", "1.0.0", { client: { platform: "web" } }) },
      "demo-other": { origin: "profile", manifest: pkg("demo-other", "1.0.0", { client: { platform: "desktop" } }) },
    },
    webBundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-tray-bridge"],
    webDeps: { "dsh-tray-bridge": "link:D:/web/tray-bridge" },
  });
  const plan = planWebProfile(snapshot, { policy: { include: ["demo-extra"] } });
  assert.equal(decisionOf(plan, "demo-extra").action, "include");
  assert.equal(decisionOf(plan, "demo-extra").reason, "policy-included");
  assert.equal(decisionOf(plan, "demo-extra").policyOnly, true);
  assert.deepEqual(plan.includedBundles, ["demo-extra"]);
  assert.deepEqual(plan.trial.bundles, ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-tray-bridge", "demo-extra"]);
  assert.equal(plan.trial.dependencies["demo-extra"], "link:D:/dsh/plugins/demo-extra");
  assert.equal(plan.decisions.some((decision) => decision.name === "demo-other"), false);
});

test("probe 候选的元数据 excludeEntries：只进 trial overlay，不进 desired", () => {
  const snapshot = makeSnapshot({
    desktopBundles: ["demo-probe"],
    desktopDeps: { "demo-probe": "link:..\\..\\plugins\\demo-probe" },
    bundles: {
      "demo-probe": {
        origin: "profile",
        manifest: pkg("demo-probe", "1.0.0", { webProfile: { compatible: "probe", excludeEntries: ["probe-entry"] } }),
      },
    },
    webBundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-tray-bridge"],
    webDeps: { "dsh-tray-bridge": "link:D:/web/tray-bridge" },
  });
  const plan = planWebProfile(snapshot, {});
  assert.deepEqual(plan.desired.overlayEntries, []);
  assert.deepEqual(plan.trial.overlayEntries, ["probe-entry"]);
  assert.equal(plan.desired.bundles.includes(OVERLAY_PACKAGE_NAME), false);
  assert.equal(plan.trial.bundles.includes(OVERLAY_PACKAGE_NAME), true);
  assert.equal(plan.trial.bundles.at(-1), OVERLAY_PACKAGE_NAME);
  assert.deepEqual(plan.desired.managed.bundles, []);
  assert.deepEqual(plan.desired.managed.dependencies, []);
  assert.deepEqual(plan.trial.managed.bundles, ["demo-probe", OVERLAY_PACKAGE_NAME]);
  assert.equal(plan.desired.bundles.includes("demo-probe"), false);
  assert.equal(plan.trial.dependencies[OVERLAY_PACKAGE_NAME], OVERLAY_SPEC);
});

test("webLocal 保留：未 managed 的网页版已有条目（含与桌面候选同名的 skip 项）不删、不清", () => {
  const snapshot = makeSnapshot({
    desktopBundles: ["demo-desktop"],
    desktopDeps: { "demo-desktop": "link:..\\..\\plugins\\demo-desktop" },
    bundles: {
      "demo-desktop": { origin: "profile", manifest: pkg("demo-desktop", "1.0.0", { client: { platform: "desktop" } }) },
    },
    webBundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-tray-bridge", "web-local-x", "demo-desktop", "old-managed"],
    webDeps: {
      "dsh-tray-bridge": "link:D:/web/tray-bridge",
      "web-local-x": "link:D:/web/local-x",
      "demo-desktop": "link:D:/web/manual-desktop",
      "old-managed": "link:D:/old/managed",
    },
  });
  const plan = planWebProfile(snapshot, {
    managed: { bundles: ["old-managed"], dependencies: ["old-managed"] },
  });
  assert.deepEqual(plan.webLocalBundles, ["web-local-x", "demo-desktop"]);
  assert.deepEqual(plan.trial.bundles, [
    "@deepseek-ai/dsh-base",
    "@deepseek-ai/dsh-web-app",
    "dsh-tray-bridge",
    "web-local-x",
    "demo-desktop",
  ]);
  assert.equal(plan.trial.dependencies["web-local-x"], "link:D:/web/local-x");
  assert.equal(plan.trial.dependencies["demo-desktop"], "link:D:/web/manual-desktop");
  assert.equal(Object.prototype.hasOwnProperty.call(plan.trial.dependencies, "old-managed"), false);
  assert.equal(plan.warnings.some((line) => line.includes("demo-desktop") && line.includes("webLocal")), true);
  assert.equal(plan.hasChanges, true);
});

test("webLocal 保留尊重 quarantine：已隔离的 webLocal 条目剔除并给出提示，版本不匹配的隔离项不影响", () => {
  const snapshot = makeSnapshot({
    desktopBundles: ["demo-desktop"],
    desktopDeps: { "demo-desktop": "link:..\\..\\plugins\\demo-desktop" },
    bundles: {
      "demo-desktop": { origin: "profile", manifest: pkg("demo-desktop", "1.0.0", { client: { platform: "desktop" } }) },
      "web-local-versioned": { origin: "profile", manifest: pkg("web-local-versioned", "1.0.0") },
    },
    webBundles: [
      "@deepseek-ai/dsh-base",
      "@deepseek-ai/dsh-web-app",
      "dsh-tray-bridge",
      "web-local-x",
      "web-local-versioned",
      "demo-desktop",
    ],
    webDeps: {
      "dsh-tray-bridge": "link:D:/web/tray-bridge",
      "web-local-x": "link:D:/web/local-x",
      "web-local-versioned": "link:D:/web/local-versioned",
      "demo-desktop": "link:D:/web/manual-desktop",
    },
  });
  const plan = planWebProfile(snapshot, {
    quarantine: {
      "web-local-x": { version: null, at: "2026-01-01T00:00:00.000Z", reason: "probe-failed" },
      "web-local-versioned": { version: "1.0.0", at: "2026-01-01T00:00:00.000Z", reason: "probe-failed" },
      "demo-desktop": { version: "0.9.0", at: "2026-01-01T00:00:00.000Z", reason: "probe-failed" },
    },
  });
  assert.deepEqual(plan.webLocalBundles, ["demo-desktop"]);
  assert.equal(plan.trial.bundles.includes("web-local-x"), false);
  assert.equal(plan.trial.bundles.includes("web-local-versioned"), false);
  assert.equal(plan.trial.bundles.includes("demo-desktop"), true);
  assert.equal(plan.trial.dependencies["web-local-x"], "link:D:/web/local-x");
  assert.equal(plan.warnings.some((line) => line.includes("web-local-x") && line.includes("隔离")), true);
});

test("no-op：目标与 web 现状、managed、overlay 完全一致时 hasChanges=false", () => {
  const spec = "link:D:/dsh/plugins/demo-web";
  const snapshot = makeSnapshot({
    desktopBundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "demo-web", "dsh-tray-bridge"],
    desktopDeps: { "demo-web": "link:..\\..\\plugins\\demo-web", "dsh-tray-bridge": "link:..\\..\\plugins\\tray" },
    bundles: {
      "demo-web": { origin: "profile", manifest: pkg("demo-web", "1.0.0", { client: { platform: "web" } }) },
    },
    webBundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-tray-bridge", "demo-web"],
    webDeps: { "dsh-tray-bridge": "link:D:/web/tray-bridge", "demo-web": spec },
  });
  const plan = planWebProfile(snapshot, {
    managed: { bundles: ["demo-web"], dependencies: ["demo-web"] },
    overlayEntries: [],
  });
  assert.equal(plan.hasChanges, false);
  assert.deepEqual(plan.removedBundles, []);
  assert.deepEqual(plan.removedDependencies, []);
  assert.deepEqual(plan.trial.bundles, ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-tray-bridge", "demo-web"]);
});

test("overlay 条目但无 overlayDir/dshHome → 抛错；输入缺失硬字段 → TypeError", () => {
  const snapshot = makeSnapshot({
    desktopBundles: ["demo-web"],
    desktopDeps: { "demo-web": "link:..\\plugins\\demo-web" },
    bundles: { "demo-web": { origin: "profile", manifest: pkg("demo-web") } },
    dshHome: undefined,
  });
  snapshot.dshHome = undefined;
  assert.throws(
    () => planWebProfile(snapshot, { policy: { excludeEntries: ["x"] } }),
    /overlayDir is required/,
  );
  assert.throws(() => planWebProfile({}, {}), /desktop snapshot is required/);
  assert.throws(
    () => planWebProfile({ desktop: { manifest: {} }, runtimeVersion: RUNTIME }, {}),
    /missing dsh\.profile\.bundles/,
  );
  assert.throws(
    () => planWebProfile({ desktop: { manifest: { dsh: { profile: { bundles: [] } } } } }, {}),
    /runtimeVersion is required/,
  );
});

test("state 丢失时的悬空 overlay 依赖会被清理；managed 里的必需/overlay 依赖受保护", () => {
  // 场景 a：web 里残留 dsh-web-profile-compat-overlay 依赖，但当前无禁用条目且 managed 为空（state 丢失）
  const staleOverlay = makeSnapshot({
    desktopBundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-tray-bridge"],
    desktopDeps: {},
    bundles: {
      "dsh-tray-bridge": { origin: "profile", manifest: pkg("dsh-tray-bridge", "0.3.6", { client: { platform: "web" } }) },
    },
    webBundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-tray-bridge"],
    webDeps: {
      "dsh-tray-bridge": "link:D:/web/tray-bridge",
      [OVERLAY_PACKAGE_NAME]: "link:D:/stale/overlay",
    },
  });
  const cleaned = planWebProfile(staleOverlay, { managed: { bundles: [], dependencies: [] } });
  assert.equal(Object.prototype.hasOwnProperty.call(cleaned.trial.dependencies, OVERLAY_PACKAGE_NAME), false);
  assert.deepEqual(cleaned.trial.bundles, ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-tray-bridge"]);
  assert.deepEqual(cleaned.removedDependencies, [OVERLAY_PACKAGE_NAME]);
  assert.equal(cleaned.hasChanges, true);

  // 场景 b：损坏/手改的 managed.dependencies 含必需插件依赖 → 保留必需依赖与原 spec
  const requiredInManaged = makeSnapshot({
    desktopBundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-tray-bridge"],
    desktopDeps: { "dsh-tray-bridge": "link:D:/desk/tray" },
    bundles: {
      "dsh-tray-bridge": { origin: "profile", manifest: pkg("dsh-tray-bridge", "0.3.6", { client: { platform: "web" } }) },
    },
    webBundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-tray-bridge"],
    webDeps: { "dsh-tray-bridge": "link:D:/web/tray-bridge" },
  });
  const kept = planWebProfile(requiredInManaged, {
    managed: { bundles: [], dependencies: ["dsh-tray-bridge"] },
  });
  assert.equal(kept.trial.dependencies["dsh-tray-bridge"], "link:D:/web/tray-bridge");
  assert.deepEqual(kept.removedDependencies, []);
  assert.deepEqual(kept.trial.managed.dependencies, []);
});

test("畸形 DSH 兼容需求（engines 非对象）→ skip compatibility-check-failed 并给 warning", () => {
  const snapshot = makeSnapshot({
    desktopBundles: ["demo-bad-compat"],
    desktopDeps: { "demo-bad-compat": "link:..\\..\\plugins\\demo-bad-compat" },
    bundles: {
      "demo-bad-compat": {
        origin: "profile",
        manifest: { ...pkg("demo-bad-compat", "1.0.0", { client: { platform: "web" } }), engines: ">=0.3.0" },
      },
    },
  });
  const plan = planWebProfile(snapshot, {});
  assert.equal(decisionOf(plan, "demo-bad-compat").action, "skip");
  assert.equal(decisionOf(plan, "demo-bad-compat").reason, "compatibility-check-failed");
  assert.match(decisionOf(plan, "demo-bad-compat").message, /engines must be an object/);
  assert.equal(plan.warnings.some((line) => line.includes("demo-bad-compat") && line.includes("DSH 兼容需求判定失败")), true);
  assert.deepEqual(plan.includedBundles, []);
});

test("隔离名单版本变化自动失效；元数据 compatible:false 优先于策略 include", () => {
  const snapshot = makeSnapshot({
    desktopBundles: ["demo-q", "demo-mf"],
    desktopDeps: { "demo-q": "link:..\\plugins\\demo-q", "demo-mf": "link:..\\plugins\\demo-mf" },
    bundles: {
      "demo-q": { origin: "profile", manifest: pkg("demo-q", "1.0.1", { client: { platform: "web" } }) },
      "demo-mf": {
        origin: "profile",
        manifest: pkg("demo-mf", "1.0.0", { webProfile: { compatible: false } }),
      },
    },
  });
  const plan = planWebProfile(snapshot, {
    quarantine: { "demo-q": { version: "1.0.0", reason: "probe-failed" } },
    policy: { include: ["demo-q", "demo-mf"] },
  });
  assert.equal(decisionOf(plan, "demo-q").action, "include");
  assert.equal(decisionOf(plan, "demo-q").reason, "policy-included");
  assert.equal(decisionOf(plan, "demo-mf").action, "skip");
  assert.equal(decisionOf(plan, "demo-mf").reason, "metadata-incompatible");
});
