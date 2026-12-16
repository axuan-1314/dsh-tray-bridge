// test/web-profile-fsutil.test.mjs —— 原子写、锁、state/policy IO、单槽事务快照/恢复。

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  acquireLock,
  atomicWriteFile,
  atomicWriteJson,
  readJsonSafe,
  readLockOwner,
  readTextFile,
  releaseLock,
} from "../lib/web-profile-compat/fsutil.js";
import {
  emptyState,
  loadPolicy,
  normalizeState,
  readState,
  withQuarantine,
  writeState,
} from "../lib/web-profile-compat/state.js";
import {
  clearTransaction,
  createTransaction,
  readTransaction,
  restoreTransactionFiles,
  transactionDirFor,
} from "../lib/web-profile-compat/transaction.js";
import { compatPaths } from "../lib/web-profile-compat/constants.js";

function tempDir() {
  return mkdtempSync(join(tmpdir(), "dsh-web-compat-test-"));
}

test("atomicWriteFile/Json：创建父目录、覆盖写、UTF-8、无临时文件残留", () => {
  const dir = tempDir();
  try {
    const file = join(dir, "a", "b", "x.json");
    atomicWriteJson(file, { ok: true, text: "中文" });
    assert.equal(readFileSync(file, "utf8"), '{\n  "ok": true,\n  "text": "中文"\n}\n');
    atomicWriteFile(file, "plain");
    assert.equal(readFileSync(file, "utf8"), "plain");
    atomicWriteFile(file, Buffer.from("bytes"));
    assert.equal(readFileSync(file, "utf8"), "bytes");
    assert.deepEqual(readdirSync(join(dir, "a", "b")), ["x.json"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readTextFile / readJsonSafe：缺失、非法、非对象都返回 null", () => {
  const dir = tempDir();
  try {
    assert.equal(readTextFile(join(dir, "missing")), null);
    assert.equal(readJsonSafe(join(dir, "missing")), null);
    writeFileSync(join(dir, "bad.json"), "{oops");
    assert.equal(readJsonSafe(join(dir, "bad.json")), null);
    writeFileSync(join(dir, "array.json"), "[1,2]");
    assert.equal(readJsonSafe(join(dir, "array.json")), null);
    writeFileSync(join(dir, "ok.json"), '{"a":1}');
    assert.deepEqual(readJsonSafe(join(dir, "ok.json")), { a: 1 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("锁：wx 创建、活跃锁拒绝、token 释放、陈旧锁/坏锁原子回收", () => {
  const home = tempDir();
  try {
    const lockPath = compatPaths(home).lockPath;
    const first = acquireLock(home, { token: "t1", pid: 12345, isPidAlive: () => true, now: () => 1000 });
    assert.equal(first.token, "t1");
    assert.deepEqual(readLockOwner(home), {
      version: 1,
      token: "t1",
      pid: 12345,
      startedAt: new Date(1000).toISOString(),
    });

    assert.throws(
      () => acquireLock(home, { token: "t2", pid: 222, isPidAlive: () => true }),
      (error) => error.code === "lock-busy" && error.owner.pid === 12345,
    );
    assert.equal(releaseLock(home, "wrong"), false);
    assert.equal(readLockOwner(home).token, "t1");
    assert.equal(releaseLock(home, "t1"), true);
    assert.equal(readLockOwner(home), null);

    // 陈旧锁（pid 不存活）：回收并换新 token，无 tomb 残留
    writeFileSync(lockPath, JSON.stringify({ version: 1, token: "old", pid: 999, startedAt: "x" }));
    const reclaimed = acquireLock(home, { token: "t2", pid: 222, isPidAlive: (pid) => pid === 222 });
    assert.equal(reclaimed.token, "t2");
    assert.equal(readLockOwner(home).token, "t2");
    assert.deepEqual(readdirSync(join(home, "web-profile-compat")), ["lock.json"]);

    // 坏锁（非法 JSON）：当作陈旧回收
    writeFileSync(lockPath, "{not json");
    const afterCorrupt = acquireLock(home, { token: "t3", pid: 333, isPidAlive: (pid) => pid === 333 });
    assert.equal(afterCorrupt.token, "t3");
    assert.equal(readLockOwner(home).token, "t3");

    // 缺 token/pid 的锁同样按陈旧回收
    writeFileSync(lockPath, JSON.stringify({ pid: 0 }));
    assert.equal(acquireLock(home, { token: "t4", pid: 444, isPidAlive: () => true }).token, "t4");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("state 规范化：坏字段降级、隔离条目兼容 true/对象、lastApply 摘要", () => {
  assert.deepEqual(emptyState(), {
    version: 1,
    managed: { bundles: [], dependencies: [] },
    quarantine: {},
    overlayEntries: [],
    lastApply: null,
  });
  const normalized = normalizeState({
    managed: { bundles: [" a ", "a", 7, ""], dependencies: "no" },
    quarantine: {
      legacy: true,
      " demo-q ": { version: "1.0.0", at: "2026-12-17T00:00:00.000Z", reason: "probe-failed" },
      bad: "x",
    },
    overlayEntries: ["e2", "e1", "e2"],
    lastApply: { at: "2026-12-17T01:00:00.000Z", fingerprint: "abc", bundles: ["x"], quarantined: ["demo-v1"], extra: 1 },
  });
  assert.deepEqual(normalized.managed, { bundles: ["a"], dependencies: [] });
  assert.deepEqual(normalized.quarantine, {
    legacy: { version: null, at: null, reason: "probe-failed" },
    "demo-q": { version: "1.0.0", at: "2026-12-17T00:00:00.000Z", reason: "probe-failed" },
  });
  assert.deepEqual(normalized.overlayEntries, ["e2", "e1"]);
  assert.deepEqual(normalized.lastApply, {
    at: "2026-12-17T01:00:00.000Z",
    fingerprint: "abc",
    bundles: ["x"],
    quarantined: ["demo-v1"],
    extra: 1,
  });
  assert.equal(normalizeState(null).version, 1);
  assert.deepEqual(
    withQuarantine({ a: { version: "1.0.0", at: "old", reason: "probe-failed" } }, [{ name: "b", version: "2.0.0" }, { name: "c" }], "2026-12-17T02:00:00.000Z"),
    {
      a: { version: "1.0.0", at: "old", reason: "probe-failed" },
      b: { version: "2.0.0", at: "2026-12-17T02:00:00.000Z", reason: "probe-failed" },
      c: { version: null, at: "2026-12-17T02:00:00.000Z", reason: "probe-failed" },
    },
  );
});

test("policy.json / state.json：缺失默认、非法抛错、写读往返", () => {
  const home = tempDir();
  try {
    assert.deepEqual(loadPolicy(home), { include: [], exclude: [], excludeEntries: [] });
    assert.deepEqual(readState(home), emptyState());
    const policyPath = compatPaths(home).policyPath;
    mkdirSync(join(home, "web-profile-compat"), { recursive: true });
    writeFileSync(policyPath, '{"include":["demo-a"],"excludeEntries":["e1"]}');
    assert.deepEqual(loadPolicy(home), { include: ["demo-a"], exclude: [], excludeEntries: ["e1"] });
    writeFileSync(policyPath, "{bad");
    assert.throws(() => loadPolicy(home), /policy\.json 不是合法 JSON/);
    writeFileSync(policyPath, '{"include":"x"}');
    assert.throws(() => loadPolicy(home), /include 必须是非空字符串数组/);

    writeState(home, {
      managed: { bundles: ["demo-a"], dependencies: ["demo-a"] },
      quarantine: { "demo-b": { version: "1.0.0", at: "2026-12-17T00:00:00.000Z", reason: "probe-failed" } },
      overlayEntries: ["e1"],
      lastApply: { at: "t", fingerprint: "f", bundles: ["demo-a"], quarantined: [] },
    });
    const state = readState(home);
    assert.deepEqual(state.managed, { bundles: ["demo-a"], dependencies: ["demo-a"] });
    assert.deepEqual(state.overlayEntries, ["e1"]);
    assert.equal(state.quarantine["demo-b"].version, "1.0.0");
    assert.equal(state.lastApply.fingerprint, "f");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("单槽事务：创建/恢复/清理、缺失文件按 absent 删除、重复创建拒绝", () => {
  const home = tempDir();
  try {
    const webProfileDir = join(home, "profiles", "web");
    mkdirSync(webProfileDir, { recursive: true });
    writeFileSync(join(webProfileDir, "package.json"), '{"v":1}\n');
    writeFileSync(join(webProfileDir, "pnpm-lock.yaml"), "lock-v1\n");
    const { overlayDir, statePath } = compatPaths(home);
    mkdirSync(overlayDir, { recursive: true });
    writeFileSync(join(overlayDir, "package.json"), "overlay-old\n");
    writeFileSync(join(overlayDir, "cordis.patch.yml"), "patch-old\n");
    writeFileSync(statePath, "state-old\n");

    assert.deepEqual(readTransaction(home), { exists: false, state: "absent" });

    const meta = createTransaction(home, { token: "tx1", webProfileDir, now: () => 0 });
    assert.equal(meta.token, "tx1");
    assert.equal(meta.entries.length, 5);
    assert.equal(meta.entries.every((entry) => entry.existed === true), true);
    const info = readTransaction(home);
    assert.equal(info.exists, true);
    assert.equal(info.state, "ready");

    assert.throws(
      () => createTransaction(home, { token: "tx2", webProfileDir }),
      (error) => error.code === "transaction-exists",
    );

    // 模拟 apply 修改
    writeFileSync(join(webProfileDir, "package.json"), '{"v":2}\n');
    rmSync(join(webProfileDir, "pnpm-lock.yaml"));
    writeFileSync(join(overlayDir, "package.json"), "overlay-new\n");
    rmSync(join(overlayDir, "cordis.patch.yml"));
    writeFileSync(statePath, "state-new\n");

    const restored = restoreTransactionFiles(home);
    assert.equal(restored.restored, true);
    assert.equal(readFileSync(join(webProfileDir, "package.json"), "utf8"), '{"v":1}\n');
    assert.equal(readFileSync(join(webProfileDir, "pnpm-lock.yaml"), "utf8"), "lock-v1\n");
    assert.equal(readFileSync(join(overlayDir, "package.json"), "utf8"), "overlay-old\n");
    assert.equal(readFileSync(join(overlayDir, "cordis.patch.yml"), "utf8"), "patch-old\n");
    assert.equal(readFileSync(statePath, "utf8"), "state-old\n");
    assert.equal(readTransaction(home).state, "ready", "恢复后事务保留到 install 对齐成功");

    clearTransaction(home);
    assert.deepEqual(readTransaction(home), { exists: false, state: "absent" });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("单槽事务：原本 absent 的文件恢复时被删除；overlay 空目录被清理", () => {
  const home = tempDir();
  try {
    const webProfileDir = join(home, "profiles", "web");
    mkdirSync(webProfileDir, { recursive: true });
    createTransaction(home, { token: "tx1", webProfileDir });
    writeFileSync(join(webProfileDir, "package.json"), "{}\n");
    writeFileSync(join(webProfileDir, "pnpm-lock.yaml"), "lock\n");
    const { overlayDir, statePath } = compatPaths(home);
    mkdirSync(overlayDir, { recursive: true });
    writeFileSync(join(overlayDir, "package.json"), "new\n");
    writeFileSync(join(overlayDir, "cordis.patch.yml"), "new\n");
    writeFileSync(statePath, "new\n");

    const restored = restoreTransactionFiles(home);
    assert.equal(restored.restored, true);
    assert.equal(existsSync(join(webProfileDir, "package.json")), false);
    assert.equal(existsSync(join(webProfileDir, "pnpm-lock.yaml")), false);
    assert.equal(existsSync(join(overlayDir, "package.json")), false);
    assert.equal(existsSync(join(overlayDir, "cordis.patch.yml")), false);
    assert.equal(existsSync(overlayDir), false);
    assert.equal(existsSync(statePath), false);
    clearTransaction(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("单槽事务：无 tx.json / 坏 tx.json 的残留目录按不完整丢弃；缺快照文件时恢复报错且保留事务", () => {
  const home = tempDir();
  try {
    const txDir = transactionDirFor(home);
    mkdirSync(txDir, { recursive: true });
    writeFileSync(join(txDir, "junk"), "x");
    assert.deepEqual(readTransaction(home), { exists: true, state: "incomplete" });
    assert.deepEqual(restoreTransactionFiles(home), { restored: false, discardedIncomplete: true });
    assert.equal(existsSync(txDir), false);

    mkdirSync(txDir, { recursive: true });
    writeFileSync(join(txDir, "tx.json"), "{bad");
    assert.deepEqual(readTransaction(home), { exists: true, state: "incomplete" });
    assert.deepEqual(restoreTransactionFiles(home), { restored: false, discardedIncomplete: true });

    // 缺快照文件：抛错并保留事务，供下次 recover 重试
    const webProfileDir = join(home, "profiles", "web");
    mkdirSync(webProfileDir, { recursive: true });
    writeFileSync(join(webProfileDir, "package.json"), "{}\n");
    createTransaction(home, { token: "tx1", webProfileDir });
    rmSync(join(txDir, "snapshot", "web-package.json"));
    assert.throws(() => restoreTransactionFiles(home), /事务快照缺少文件/);
    assert.equal(readTransaction(home).state, "ready");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("单槽事务：篡改 tx.json 的 entry.source / 未知 key / 非法 webProfile 不会越界删改任意路径", () => {
  const home = tempDir();
  try {
    const webProfileDir = join(home, "profiles", "web");
    mkdirSync(webProfileDir, { recursive: true });
    writeFileSync(join(webProfileDir, "package.json"), "{}\n");
    const victimDir = join(home, "victim");
    mkdirSync(victimDir, { recursive: true });
    const victim = join(victimDir, "important.txt");
    writeFileSync(victim, "keep");

    createTransaction(home, { token: "tx1", webProfileDir });
    const txDir = transactionDirFor(home);
    const metaPath = join(txDir, "tx.json");
    const meta = JSON.parse(readFileSync(metaPath, "utf8"));
    assert.equal(meta.webProfile, "web");
    meta.entries[0].source = victim;
    meta.overlayDir = victimDir;
    meta.statePath = victim;
    writeFileSync(metaPath, JSON.stringify(meta));
    writeFileSync(join(webProfileDir, "package.json"), "{changed}\n");
    const restored = restoreTransactionFiles(home);
    assert.equal(restored.restored, true);
    assert.equal(readFileSync(join(webProfileDir, "package.json"), "utf8"), "{}\n", "按可信 key 路径恢复真实目标");
    assert.equal(readFileSync(victim, "utf8"), "keep", "被篡改的 source/overlayDir/statePath 不被触碰");
    clearTransaction(home);

    // 未知 key → 判不完整并整体丢弃（不触碰任何文件）
    createTransaction(home, { token: "tx2", webProfileDir });
    const meta2 = JSON.parse(readFileSync(metaPath, "utf8"));
    meta2.entries.push({ key: "evil", source: victim, existed: false, snapshot: "snapshot/x" });
    writeFileSync(metaPath, JSON.stringify(meta2));
    assert.deepEqual(readTransaction(home), { exists: true, state: "incomplete" });
    assert.deepEqual(restoreTransactionFiles(home), { restored: false, discardedIncomplete: true });
    assert.equal(readFileSync(victim, "utf8"), "keep");

    // 非法 webProfile（路径穿越）→ 判不完整并整体丢弃
    createTransaction(home, { token: "tx3", webProfileDir });
    const meta3 = JSON.parse(readFileSync(metaPath, "utf8"));
    meta3.webProfile = "../web";
    writeFileSync(metaPath, JSON.stringify(meta3));
    assert.equal(readTransaction(home).state, "incomplete");
    assert.deepEqual(restoreTransactionFiles(home), { restored: false, discardedIncomplete: true });
    assert.equal(existsSync(victim), true);

    // 窄兼容旧格式事务（缺 webProfile，仅 webProfileDir 恰为 <dshHome>/profiles/<合法名>）→ 推导后仍可恢复
    createTransaction(home, { token: "tx4", webProfileDir });
    const meta4 = JSON.parse(readFileSync(metaPath, "utf8"));
    delete meta4.webProfile;
    writeFileSync(metaPath, JSON.stringify(meta4));
    writeFileSync(join(webProfileDir, "package.json"), "{half-applied}\n");
    const legacyInfo = readTransaction(home);
    assert.equal(legacyInfo.state, "ready");
    assert.equal(legacyInfo.meta.webProfile, "web");
    const legacyRestored = restoreTransactionFiles(home);
    assert.equal(legacyRestored.restored, true);
    assert.equal(readFileSync(join(webProfileDir, "package.json"), "utf8"), "{}\n");
    clearTransaction(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
