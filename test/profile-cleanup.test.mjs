import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  isPluginReferenced,
  removeStaleProfilePackage,
  scheduleStaleProfileCleanup,
} from "../lib/profile-cleanup.js";

function tmpDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeManifest(profileDir, manifest) {
  writeFileSync(join(profileDir, "package.json"), JSON.stringify(manifest), "utf8");
}

function makeLinkedProfile(t, manifest) {
  const root = tmpDir(t, "dtb-cleanup-");
  const profileDir = join(root, "profile");
  const target = join(root, "linked-target");
  mkdirSync(join(profileDir, "node_modules"), { recursive: true });
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "package.json"), JSON.stringify({ name: "dsh-tray-bridge", version: "0.3.6" }), "utf8");
  writeFileSync(join(target, "keep.txt"), "keep", "utf8");
  writeFileSync(join(target, ".git-marker"), "keep", "utf8");
  writeManifest(profileDir, manifest);
  const link = join(profileDir, "node_modules", "dsh-tray-bridge");
  symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
  return { root, profileDir, target, link };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() >= deadline) assert.fail(`condition not met within ${timeoutMs}ms`);
    await sleep(10);
  }
}

test("isPluginReferenced：依赖或 bundle 仍声明时视为在用，缺失清单保守视为在用", () => {
  assert.equal(isPluginReferenced({ dependencies: { "dsh-tray-bridge": "link:/x" } }), true);
  assert.equal(isPluginReferenced({ devDependencies: { "dsh-tray-bridge": "link:/x" } }), true);
  assert.equal(isPluginReferenced({ optionalDependencies: { "dsh-tray-bridge": "file:/x.tgz" } }), true);
  assert.equal(
    isPluginReferenced({ dependencies: {}, dsh: { profile: { bundles: ["dsh-tray-bridge"] } } }),
    true,
  );
  assert.equal(isPluginReferenced({ dependencies: {}, dsh: { profile: { bundles: ["other"] } } }), false);
  assert.equal(isPluginReferenced(null), true);
});

test("removeStaleProfilePackage：只移除链接本身，不触碰链接目标", (t) => {
  const { profileDir, target, link } = makeLinkedProfile(t, { dependencies: {} });
  const result = removeStaleProfilePackage(profileDir);
  assert.equal(result.removed, true);
  assert.equal(result.kind, "link");
  assert.equal(existsSync(link), false);
  assert.equal(existsSync(join(target, "package.json")), true);
  assert.equal(existsSync(join(target, "keep.txt")), true);
  assert.equal(readFileSync(join(target, "keep.txt"), "utf8"), "keep");
});

test("removeStaleProfilePackage：真实包目录校验包名后移除，不同包名保持不动", (t) => {
  const root = tmpDir(t, "dtb-cleanup-dir-");
  const profileDir = join(root, "profile");
  const packageDir = join(profileDir, "node_modules", "dsh-tray-bridge");
  mkdirSync(packageDir, { recursive: true });
  writeFileSync(join(packageDir, "package.json"), JSON.stringify({ name: "other-package" }), "utf8");
  assert.equal(removeStaleProfilePackage(profileDir).removed, false);
  assert.equal(existsSync(packageDir), true);
  writeFileSync(join(packageDir, "package.json"), JSON.stringify({ name: "dsh-tray-bridge" }), "utf8");
  writeFileSync(join(packageDir, "stale.js"), "stale", "utf8");
  assert.equal(removeStaleProfilePackage(profileDir).removed, true);
  assert.equal(existsSync(packageDir), false);
});

test("scheduleStaleProfileCleanup：依赖移除后清理残留链接，目标目录保持不变", async (t) => {
  const { profileDir, target, link } = makeLinkedProfile(t, {
    dependencies: { "dsh-tray-bridge": "link:/x" },
    dsh: { profile: { bundles: ["dsh-tray-bridge"] } },
  });
  const stop = scheduleStaleProfileCleanup(profileDir, { intervalMs: 10, timeoutMs: 1000 });
  t.after(stop);
  await sleep(40);
  assert.equal(existsSync(link), true, "依赖仍在时不得删除链接");
  writeManifest(profileDir, { dependencies: {}, dsh: { profile: { bundles: [] } } });
  await waitFor(() => !existsSync(link), 1000);
  assert.equal(existsSync(join(target, "keep.txt")), true);
});

test("scheduleStaleProfileCleanup：仅停用（依赖仍在）超时后不删除残留", async (t) => {
  const { profileDir, link } = makeLinkedProfile(t, {
    dependencies: { "dsh-tray-bridge": "link:/x" },
    dsh: { profile: { bundles: [] } },
  });
  scheduleStaleProfileCleanup(profileDir, { intervalMs: 10, timeoutMs: 40 });
  await sleep(120);
  assert.equal(existsSync(link), true);
});
