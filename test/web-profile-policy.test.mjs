// test/web-profile-policy.test.mjs —— 通用兼容规则：semver、策略校验、元数据、分类优先级、DSH 兼容需求判定。

import test from "node:test";
import assert from "node:assert/strict";

import { satisfies } from "../lib/web-profile-compat/semver.js";
import {
  allowVersionCommand,
  classifyBundle,
  evaluateCompatibility,
  loadBuiltinTable,
  matchBuiltinRule,
  readWebProfileMetadata,
  validateBuiltinTable,
  validatePolicy,
} from "../lib/web-profile-compat/policy.js";
import { WEB_PROFILE_METADATA_FIELD } from "../lib/web-profile-compat/constants.js";

const RUNTIME = "0.3.0-rc.3";

function bundle(extra = {}, dshExtra = {}) {
  return {
    name: "demo-plugin",
    version: "1.0.0",
    dsh: {
      bundle: { patch: "./cordis.patch.yml" },
      ...dshExtra,
    },
    ...extra,
  };
}

test("semver：预发布与常用范围（与 DSH includePrerelease 口径一致）", () => {
  assert.equal(satisfies(RUNTIME, ">=0.3.0-0 <0.4.0"), true);
  assert.equal(satisfies(RUNTIME, "^0.3.0"), false);
  assert.equal(satisfies(RUNTIME, "^0.3"), true);
  assert.equal(satisfies(RUNTIME, ">=0.3.0-alpha.1"), true);
  assert.equal(satisfies(RUNTIME, "<0.4.0"), true);
  assert.equal(satisfies(RUNTIME, ">=0.3.0"), false);
  assert.equal(satisfies(RUNTIME, "~0.3.0"), false);
  assert.equal(satisfies(RUNTIME, "~0.3"), true);
  assert.equal(satisfies(RUNTIME, "0.3.x"), true);
  assert.equal(satisfies(RUNTIME, "*"), true);
  assert.equal(satisfies(RUNTIME, "^0.4.0"), false);
  assert.equal(satisfies(RUNTIME, "0.3.0-0 - 0.4.0"), true);
  assert.equal(satisfies(RUNTIME, ">=0.3.0-0 <0.4.0 || >=1.0.0"), true);
  assert.equal(satisfies(RUNTIME, ""), false);
  assert.equal(satisfies(RUNTIME, "not-a-range"), false);
  assert.equal(satisfies("not-a-version", ">=0.3.0-0"), false);
  assert.equal(satisfies("0.4.0-rc.1", "<0.4"), false);
  assert.equal(satisfies("0.4.0-rc.1", "<0.4.0"), true);
  // 连字符范围（includePrerelease 口径下界 -0）与带前缀通配符，与 node-semver 对齐
  assert.equal(satisfies(RUNTIME, "0.3.0 - 0.4.0"), true);
  assert.equal(satisfies(RUNTIME, "0.3.0 - 0.4"), true);
  assert.equal(satisfies(RUNTIME, "0.3.0 - 0.3.0"), true);
  assert.equal(satisfies("0.4.1", "0.3.0 - 0.4.0"), false);
  assert.equal(satisfies("0.3.5", "0.3.0 - 0.3.0"), false);
  assert.equal(satisfies("0.3.0-rc.3", "0.3.0-rc.1 - 0.4.0"), true);
  assert.equal(satisfies("0.3.0-0", "0.3.0-rc.1 - 0.4.0"), false);
  assert.equal(satisfies(RUNTIME, "0.3 - 0.4"), true);
  assert.equal(satisfies("0.4.1", "0.3 - 0.4"), true);
  assert.equal(satisfies("0.5.0-rc.1", "0.3 - 0.4"), false);
  for (const wildcard of ["^*", "~*", "^x", "~x", "^X", "~X", "*"]) {
    assert.equal(satisfies(RUNTIME, wildcard), true, wildcard);
  }
  // 极端范围：通配端点连字符、空 OR 比较集（与 node-semver includePrerelease 对齐）
  assert.equal(satisfies(RUNTIME, "* - 0.4.0"), true);
  assert.equal(satisfies("0.4.0", "* - 0.4.0"), true);
  assert.equal(satisfies("0.4.1", "* - 0.4.0"), false);
  assert.equal(satisfies(RUNTIME, "0.3.0 - *"), true);
  assert.equal(satisfies("0.0.0", "0.3.0 - *"), false);
  assert.equal(satisfies("0.0.0", "x - x"), true);
  for (const emptyOr of ["||", "0.3.0 || ", "|| 0.3.0"]) {
    assert.equal(satisfies("0.0.0", emptyOr), true, emptyOr);
    assert.equal(satisfies(RUNTIME, emptyOr), true, emptyOr);
  }
  assert.equal(satisfies(RUNTIME, "garbage || >=0.3.0-0"), false);
});

test("内置表：只收 DSH 官方桌面专用包且结构校验严格", () => {
  const table = loadBuiltinTable();
  assert.deepEqual(
    table.rules.map((rule) => rule.name).sort(),
    ["@deepseek-ai/dsh-desktop-host", "@deepseek-ai/dsh-office-frame-forwarding-bundle"],
  );
  assert.throws(() => validateBuiltinTable(null), /必须是对象/);
  assert.throws(() => validateBuiltinTable({ version: 2, rules: [] }), /version 必须为 1/);
  assert.throws(
    () => validateBuiltinTable({ version: 1, rules: [{ name: "a", reason: "r", message: "m" }, { name: "a", reason: "r", message: "m" }] }),
    /重复规则/,
  );
  assert.throws(() => validateBuiltinTable({ version: 1, rules: [{ name: "a", verdict: "include", reason: "r", message: "m" }] }), /verdict 非法/);
  assert.equal(matchBuiltinRule(table, "@deepseek-ai/dsh-desktop-host")?.reason, "desktop-host");
  assert.equal(matchBuiltinRule(table, "demo-plugin"), undefined);
});

test("policy.json 校验：缺省空、去重、非法类型抛错", () => {
  assert.deepEqual(validatePolicy(undefined), { include: [], exclude: [], excludeEntries: [] });
  assert.deepEqual(validatePolicy({}), { include: [], exclude: [], excludeEntries: [] });
  assert.deepEqual(
    validatePolicy({ version: 1, include: [" a ", "a", "b"], exclude: ["c"], excludeEntries: ["e1", "e1"] }),
    { include: ["a", "b"], exclude: ["c"], excludeEntries: ["e1"] },
  );
  assert.throws(() => validatePolicy([]), /必须是 JSON 对象/);
  assert.throws(() => validatePolicy({ version: 2 }), /version 必须为 1/);
  assert.throws(() => validatePolicy({ include: "pkg" }), /include 必须是非空字符串数组/);
  assert.throws(() => validatePolicy({ exclude: [""] }), /exclude 必须是非空字符串数组/);
  assert.throws(() => validatePolicy({ excludeEntries: [42] }), /excludeEntries 必须是非空字符串数组/);
});

test("dsh.webProfile 元数据：合法/缺省/畸形", () => {
  assert.deepEqual(readWebProfileMetadata({}), { present: false, valid: true, compatible: undefined, excludeEntries: [], reason: "" });
  assert.deepEqual(
    readWebProfileMetadata({ dsh: { [WEB_PROFILE_METADATA_FIELD]: { compatible: true, excludeEntries: ["x", "x"], reason: " ok " } } }),
    { present: true, valid: true, compatible: true, excludeEntries: ["x"], reason: "ok" },
  );
  assert.equal(readWebProfileMetadata({ dsh: { webProfile: { compatible: "probe" } } }).compatible, "probe");
  const badType = readWebProfileMetadata({ dsh: { webProfile: { compatible: "yes" } } });
  assert.equal(badType.valid, false);
  assert.match(badType.error, /compatible 只能是 true、false 或 "probe"/);
  const badEntries = readWebProfileMetadata({ dsh: { webProfile: { excludeEntries: "x" } } });
  assert.equal(badEntries.valid, false);
  const notObject = readWebProfileMetadata({ dsh: { webProfile: "true" } });
  assert.equal(notObject.valid, false);
});

test("分类优先级：模板/必需 → 内置表 → 硬跳过 → 隔离 → 策略/元数据/客户端", () => {
  const builtinTable = loadBuiltinTable();

  // 1. 模板/必需永远 include
  assert.equal(classifyBundle({ name: "@deepseek-ai/dsh-base", origin: "missing", manifest: null }, { policy: { exclude: ["@deepseek-ai/dsh-base"] } }).reason, "web-template");
  assert.equal(classifyBundle({ name: "dsh-tray-bridge", origin: "missing", manifest: null }, { policy: { exclude: ["dsh-tray-bridge"] } }).reason, "required-by-web-service");

  // 2. 内置表硬跳过，策略 include 不能越过
  const desktopHost = { name: "@deepseek-ai/dsh-desktop-host", origin: "installation", manifest: bundle() };
  assert.equal(classifyBundle(desktopHost, { builtinTable, policy: { include: ["@deepseek-ai/dsh-desktop-host"] } }).action, "skip");
  assert.equal(classifyBundle(desktopHost, { builtinTable }).reason, "desktop-host");

  // 3. 硬跳过
  assert.equal(classifyBundle({ name: "a", origin: "missing", manifest: null }, { policy: { include: ["a"] } }).reason, "missing-manifest");
  assert.equal(classifyBundle({ name: "a", origin: "profile", manifest: { name: "a" } }, { policy: { include: ["a"] } }).reason, "not-a-bundle");
  assert.equal(
    classifyBundle({ name: "a", origin: "profile", manifest: bundle({ dependencies: { electron: "1.0.0" } }) }, { policy: { include: ["a"] } }).reason,
    "desktop-only-dependency",
  );
  const oldPlatform = bundle({}, { bundle: { patch: "./p.yml", platforms: ["darwin"] } });
  assert.equal(classifyBundle({ name: "a", origin: "profile", manifest: oldPlatform }, { platform: "win32" }).reason, "unsupported-platform");
  const badPlatformShape = bundle({}, { bundle: { patch: "./p.yml", platforms: [] } });
  assert.equal(classifyBundle({ name: "a", origin: "profile", manifest: badPlatformShape }, { platform: "win32" }).reason, "unsupported-platform");
  assert.equal(
    classifyBundle({ name: "a", origin: "profile", manifest: bundle() }, { platform: "win32" }).action,
    "probe",
  );

  // 4. 隔离名单：版本相同生效，版本变化自动失效
  const quarantined = { a: { version: "1.0.0", reason: "probe-failed" } };
  const webClientV1 = bundle({}, { client: { platform: "web" } });
  const webClientV101 = bundle({ version: "1.0.1" }, { client: { platform: "web" } });
  assert.equal(classifyBundle({ name: "a", origin: "profile", manifest: webClientV1 }, { quarantine: quarantined }).reason, "quarantined");
  assert.equal(classifyBundle({ name: "a", origin: "profile", manifest: webClientV101 }, { quarantine: quarantined }).action, "include");
  // 隔离先于用户策略 include
  assert.equal(
    classifyBundle({ name: "a", origin: "profile", manifest: webClientV1 }, { quarantine: quarantined, policy: { include: ["a"] } }).reason,
    "quarantined",
  );

  // 5-6. 策略 exclude / 元数据 false 先于策略 include
  const metaFalse = bundle({}, { [WEB_PROFILE_METADATA_FIELD]: { compatible: false, reason: "只能桌面用" } });
  const metaTrue = bundle({}, { [WEB_PROFILE_METADATA_FIELD]: { compatible: true } });
  const metaProbe = bundle({}, { [WEB_PROFILE_METADATA_FIELD]: { compatible: "probe" } });
  assert.equal(classifyBundle({ name: "a", origin: "profile", manifest: metaTrue }, { policy: { exclude: ["a"], include: ["a"] } }).reason, "policy-excluded");
  assert.equal(classifyBundle({ name: "a", origin: "profile", manifest: metaFalse }, { policy: { include: ["a"] } }).reason, "metadata-incompatible");
  assert.equal(classifyBundle({ name: "a", origin: "profile", manifest: metaFalse }, {}).message, "只能桌面用");

  // 7-9. 策略 include → 元数据 probe → 元数据 true / web 客户端
  assert.equal(classifyBundle({ name: "a", origin: "profile", manifest: metaProbe }, { policy: { include: ["a"] } }).reason, "policy-included");
  assert.equal(classifyBundle({ name: "a", origin: "profile", manifest: metaProbe }, {}).action, "probe");
  assert.equal(classifyBundle({ name: "a", origin: "profile", manifest: metaTrue }, {}).reason, "metadata-compatible");
  const webClient = bundle({}, { client: { platform: "web" } });
  assert.equal(classifyBundle({ name: "a", origin: "profile", manifest: webClient }, {}).reason, "web-client");

  // 10. 非 web 平台客户端跳过；但元数据 compatible:true 在先（按优先级表）
  const desktopClient = bundle({}, { client: { platform: "desktop" } });
  assert.equal(classifyBundle({ name: "a", origin: "profile", manifest: desktopClient }, {}).reason, "non-web-platform");
  assert.equal(classifyBundle({ name: "a", origin: "profile", manifest: bundle({}, { client: { platform: "desktop" }, webProfile: { compatible: true } }) }, {}).reason, "metadata-compatible");

  // 11. 其余无客户端声明 → probe；畸形元数据当作未声明
  assert.equal(classifyBundle({ name: "a", origin: "profile", manifest: bundle() }, {}).reason, "probe-unverified");
  const malformedMeta = bundle({}, { [WEB_PROFILE_METADATA_FIELD]: { compatible: "yes" } });
  assert.equal(classifyBundle({ name: "a", origin: "profile", manifest: malformedMeta }, {}).reason, "probe-unverified");
});

test("DSH 兼容需求：engines.dsh 独占；peers 聚合；workspace:* 视作当前运行时", () => {
  assert.equal(evaluateCompatibility({ name: "a", version: "1.0.0", engines: { dsh: ">=0.3.0-0 <0.4.0" } }, {}, RUNTIME), undefined);
  const incompatible = evaluateCompatibility(
    { name: "a", version: "1.0.0", engines: { dsh: ">=0.4.0" }, peerDependencies: { "@deepseek-ai/dsh-tools": ">=99.0.0" } },
    {},
    RUNTIME,
  );
  assert.deepEqual(incompatible, {
    name: "a",
    version: "1.0.0",
    runtimeVersion: RUNTIME,
    requirements: { "engines.dsh": ">=0.4.0" },
    exempted: false,
  });
  // engines 存在时忽略 peers
  assert.equal(
    evaluateCompatibility({ name: "a", version: "1.0.0", engines: { dsh: ">=0.3.0-0" }, peerDependencies: { "@deepseek-ai/dsh-tools": ">=99.0.0" } }, {}, RUNTIME),
    undefined,
  );
  // 没有 engines 时检查 @deepseek-ai/dsh 与 @deepseek-ai/dsh-* peers
  const peerIssue = evaluateCompatibility(
    {
      name: "a",
      version: "2.0.0",
      peerDependencies: {
        "@deepseek-ai/dsh": "^0.2.0",
        "@deepseek-ai/dsh-tools": "workspace:*",
        "@deepseek-ai/dsh-client-ui-slots": ">=0.3.0-0 <0.4.0",
        "react": "^18.0.0",
      },
    },
    {},
    RUNTIME,
  );
  assert.deepEqual(peerIssue.requirements, { "@deepseek-ai/dsh": "^0.2.0" });
  // 空/非法 range 视为不满足
  const invalidRange = evaluateCompatibility({ name: "a", version: "1.0.0", engines: { dsh: "" } }, {}, RUNTIME);
  assert.deepEqual(invalidRange.requirements, { "engines.dsh": "" });
  const badRange = evaluateCompatibility({ name: "a", version: "1.0.0", engines: { dsh: "nonsense" } }, {}, RUNTIME);
  assert.deepEqual(badRange.requirements, { "engines.dsh": "nonsense" });
  const workspaceEngine = evaluateCompatibility({ name: "a", version: "1.0.0", engines: { dsh: "workspace:*" } }, {}, RUNTIME);
  assert.deepEqual(workspaceEngine.requirements, { "engines.dsh": "workspace:*" });

  // 畸形字段与 DSH 同口径抛错（planner 会捕获为 compatibility-check-failed）
  assert.throws(
    () => evaluateCompatibility({ name: "a", version: "1.0.0", engines: ">=0.3.0" }, {}, RUNTIME),
    /Plugin manifest engines must be an object/,
  );
  assert.throws(
    () => evaluateCompatibility({ name: "a", version: "1.0.0", engines: { dsh: 123 } }, {}, RUNTIME),
    /Plugin manifest engines\.dsh must be a string/,
  );
  assert.throws(
    () => evaluateCompatibility({ name: "a", version: "1.0.0", peerDependencies: [] }, {}, RUNTIME),
    /Plugin manifest peerDependencies must be an object/,
  );
  assert.throws(
    () => evaluateCompatibility({ name: "a", version: "1.0.0", peerDependencies: { "@deepseek-ai/dsh-tools": 5 } }, {}, RUNTIME),
    /peerDependencies\["@deepseek-ai\/dsh-tools"\] must be a string/,
  );
  assert.throws(
    () => evaluateCompatibility({ version: "1.0.0", engines: { dsh: ">=0.4.0" } }, {}, RUNTIME),
    /Plugin manifest name must be a non-empty string/,
  );
  assert.throws(
    () => evaluateCompatibility({ name: "a", engines: { dsh: ">=0.4.0" } }, {}, RUNTIME),
    /Plugin manifest version must be a non-empty string/,
  );
});

test("DSH 兼容需求：精确 name@version + runtime 的 web 豁免才生效；命令提示", () => {
  const manifest = { name: "a", version: "1.0.0", engines: { dsh: ">=0.4.0" } };
  const issue = evaluateCompatibility(manifest, { "a@1.0.0": ["0.3.0-rc.3"] }, RUNTIME);
  assert.equal(issue.exempted, true);
  assert.equal(evaluateCompatibility(manifest, { "a@1.0.0": ["0.3.0-alpha.1"] }, RUNTIME).exempted, false);
  assert.equal(evaluateCompatibility(manifest, { "a@1.0.0": RUNTIME }, RUNTIME).exempted, false);
  assert.equal(evaluateCompatibility(manifest, { "a@1.0.1": ["0.3.0-rc.3"] }, RUNTIME).exempted, false);
  assert.equal(
    allowVersionCommand(issue),
    "dsh plugin --profile web allow-version a@1.0.0 --dsh-version 0.3.0-rc.3 --accept-risk",
  );
  assert.throws(() => evaluateCompatibility(manifest, {}, "not-a-version"), /无效的 DSH 运行时版本/);
});
