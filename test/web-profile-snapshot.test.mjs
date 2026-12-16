// test/web-profile-snapshot.test.mjs —— 安装布局、asar 读取、profile 快照与 bundle 解析。

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readFileFromAsar, splitAsarPath, virtualFileExists } from "../lib/web-profile-compat/asar.js";
import {
  appLayoutFor,
  nodeModulePaths,
  readProfileSnapshot,
  resolveBundlePackage,
  runtimeVersionFor,
} from "../lib/web-profile-compat/snapshot.js";

function tempDir() {
  return mkdtempSync(join(tmpdir(), "dsh-web-compat-snap-"));
}

function writeJson(path, value) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function manifest(name, version = "1.0.0", extra = {}) {
  return { name, version, ...extra };
}

function writeUnpackedInstall(installRoot, version = "0.3.0-rc.3") {
  const app = join(installRoot, "resources", "app");
  const modules = join(app, "dsh", "node_modules");
  writeJson(join(modules, "@deepseek-ai", "dsh-app-boot", "package.json"), { name: "@deepseek-ai/dsh-app-boot", version });
  writeJson(join(modules, "@deepseek-ai", "dsh", "package.json"), { name: "@deepseek-ai/dsh", version });
  return app;
}

function buildAsar(entries) {
  const tree = { files: {} };
  const contents = [];
  let offset = 0;
  for (const entry of entries) {
    const parts = entry.path.split("/");
    let node = tree;
    for (const part of parts.slice(0, -1)) {
      node.files[part] ??= { files: {} };
      node = node.files[part];
    }
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, "utf8");
    if (entry.unpacked === true) {
      node.files[parts.at(-1)] = { size: data.length, offset: "0", unpacked: true };
    } else {
      node.files[parts.at(-1)] = { size: data.length, offset: String(offset) };
      contents.push(data);
      offset += data.length;
    }
  }
  const json = Buffer.from(JSON.stringify(tree), "utf8");
  const padded = Math.ceil((8 + json.length) / 4) * 4;
  const header = Buffer.alloc(padded);
  header.writeUInt32LE(padded - 4, 0);
  header.writeUInt32LE(json.length, 4);
  json.copy(header, 8);
  const outer = Buffer.alloc(8);
  outer.writeUInt32LE(padded - 4, 0);
  outer.writeUInt32LE(padded, 4);
  return Buffer.concat([outer, header, ...contents]);
}

test("appLayoutFor：app.asar 优先于 resources/app；都没有则报错", () => {
  const root = tempDir();
  try {
    assert.throws(() => appLayoutFor(root), /找不到 DSH 安装/);
    mkdirSync(join(root, "resources", "app"), { recursive: true });
    assert.equal(appLayoutFor(root).layout, "unpacked");
    writeFileSync(join(root, "resources", "app.asar"), "stub");
    const packed = appLayoutFor(root);
    assert.equal(packed.layout, "packed");
    assert.equal(packed.appRoot, join(root, "resources", "app.asar").replace(/\\/g, "/"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("nodeModulePaths：从 anchor 目录向上枚举 node_modules，跳过重复 node_modules 段", () => {
  assert.deepEqual(nodeModulePaths("D:/app/dsh/node_modules/@deepseek-ai/dsh"), [
    "D:/app/dsh/node_modules/@deepseek-ai/dsh/node_modules",
    "D:/app/dsh/node_modules/@deepseek-ai/node_modules",
    "D:/app/dsh/node_modules",
    "D:/app/node_modules",
    "D:/node_modules",
  ]);
  assert.deepEqual(nodeModulePaths("/home/u/p/app"), [
    "/home/u/p/app/node_modules",
    "/home/u/p/node_modules",
    "/home/u/node_modules",
    "/home/node_modules",
    "/node_modules",
  ]);
});

test("resolveBundlePackage：安装目录优先、profile 次之、缺失给出 missing；坏 manifest 捕获错误", () => {
  const root = tempDir();
  try {
    const installRoot = join(root, "install");
    const app = writeUnpackedInstall(installRoot);
    const modules = join(app, "dsh", "node_modules");
    writeJson(join(modules, "@deepseek-ai", "dsh-base", "package.json"), manifest("@deepseek-ai/dsh-base", "0.3.0-rc.3", { dsh: { bundle: { patch: "./p.yml" } } }));
    writeJson(join(modules, "demo-both", "package.json"), manifest("demo-both", "0.1.0"));
    mkdirSync(join(modules, "demo-bad"), { recursive: true });
    writeFileSync(join(modules, "demo-bad", "package.json"), "{oops");
    const profileDir = join(root, "home", "profiles", "desktop");
    mkdirSync(join(profileDir, "node_modules", "demo-both"), { recursive: true });
    writeJson(join(profileDir, "node_modules", "demo-both", "package.json"), manifest("demo-both", "0.2.0"));
    mkdirSync(join(profileDir, "node_modules", "demo-local"), { recursive: true });
    writeJson(join(profileDir, "node_modules", "demo-local", "package.json"), manifest("demo-local", "2.0.0"));

    const base = resolveBundlePackage({ installRoot, profileDir, packageName: "@deepseek-ai/dsh-base" });
    assert.equal(base.origin, "installation");
    assert.equal(base.manifest.version, "0.3.0-rc.3");
    assert.equal(base.dir.endsWith("/dsh/node_modules/@deepseek-ai/dsh-base"), true);

    const both = resolveBundlePackage({ installRoot, profileDir, packageName: "demo-both" });
    assert.equal(both.origin, "installation", "安装目录 anchor 优先于 profile");
    assert.equal(both.manifest.version, "0.1.0");

    const local = resolveBundlePackage({ installRoot, profileDir, packageName: "demo-local" });
    assert.equal(local.origin, "profile");
    assert.equal(local.manifest.version, "2.0.0");

    const missing = resolveBundlePackage({ installRoot, profileDir, packageName: "demo-missing" });
    assert.deepEqual({ origin: missing.origin, dir: missing.dir, manifest: missing.manifest }, { origin: "missing", dir: null, manifest: null });

    // 坏 manifest 在安装 anchor 命中时返回 origin=installation + manifest=null + error；不会回退 profile
    const bad = resolveBundlePackage({ installRoot, profileDir, packageName: "demo-bad" });
    assert.equal(bad.origin, "installation");
    assert.equal(bad.manifest, null);
    assert.equal(typeof bad.error, "string");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runtimeVersionFor：app-boot 优先、回退 dsh 包版本、都没有抛错", () => {
  const root = tempDir();
  try {
    const installRoot = join(root, "install");
    const app = writeUnpackedInstall(installRoot, "0.3.0-rc.3");
    assert.equal(runtimeVersionFor(app.replace(/\\/g, "/")), "0.3.0-rc.3");
    rmSync(join(app, "dsh", "node_modules", "@deepseek-ai", "dsh-app-boot"), { recursive: true, force: true });
    writeJson(join(app, "dsh", "node_modules", "@deepseek-ai", "dsh", "package.json"), { name: "@deepseek-ai/dsh", version: "0.3.0-rc.9" });
    assert.equal(runtimeVersionFor(app.replace(/\\/g, "/")), "0.3.0-rc.9");
    rmSync(join(app, "dsh", "node_modules", "@deepseek-ai", "dsh"), { recursive: true, force: true });
    rmSync(join(app, "dsh", "package.json"), { force: true });
    assert.throws(() => runtimeVersionFor(app.replace(/\\/g, "/")), /无法读取 DSH 运行时版本/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("readProfileSnapshot：unpacked 布局读取 desktop/web 清单、依赖/策略候选的 bundle 解析与 web 可选性", () => {
  const root = tempDir();
  try {
    const installRoot = join(root, "install");
    writeUnpackedInstall(installRoot);
    const dshHome = join(root, "home");
    const desktopDir = join(dshHome, "profiles", "desktop");
    writeJson(join(desktopDir, "package.json"), {
      name: "dsh-profile-desktop",
      dependencies: { "demo-local": "link:../local", "demo-extra": "link:../extra" },
      dsh: { profile: { bundles: ["@deepseek-ai/dsh-base", "demo-local", "demo-missing"] } },
    });
    for (const [name, version] of [["demo-local", "1.0.0"], ["demo-extra", "3.0.0"]]) {
      mkdirSync(join(desktopDir, "node_modules", name), { recursive: true });
      writeJson(join(desktopDir, "node_modules", name, "package.json"), manifest(name, version));
    }
    const webDir = join(dshHome, "profiles", "web");
    writeJson(join(webDir, "package.json"), { name: "dsh-profile-web", dependencies: {}, dsh: { profile: { bundles: [] } } });
    writeJson(join(webDir, "compatibility.json"), { "demo-local@1.0.0": ["0.3.0-rc.3"] });
    const app = join(installRoot, "resources", "app");
    writeJson(join(app, "dsh", "node_modules", "@deepseek-ai", "dsh-base", "package.json"), manifest("@deepseek-ai/dsh-base", "0.3.0-rc.3"));

    const snap = readProfileSnapshot({
      dshHome,
      installRoot,
      desktopProfile: "desktop",
      webProfile: "web",
      platform: "win32",
      extraBundleNames: ["demo-extra"],
    });
    assert.equal(snap.layout, "unpacked");
    assert.equal(snap.runtimeVersion, "0.3.0-rc.3");
    assert.equal(snap.platform, "win32");
    assert.equal(snap.dataDir, join(dshHome, "web-profile-compat"));
    assert.equal(snap.overlayDir, join(dshHome, "web-profile-compat", "overlay"));
    assert.equal(snap.desktop.bundles["@deepseek-ai/dsh-base"].origin, "installation");
    assert.equal(snap.desktop.bundles["demo-local"].origin, "profile");
    assert.equal(snap.desktop.bundles["demo-local"].manifest.version, "1.0.0");
    assert.equal(snap.desktop.bundles["demo-extra"].manifest.version, "3.0.0");
    assert.equal(snap.desktop.bundles["demo-missing"].origin, "missing");
    assert.deepEqual(snap.web.compatibility, { "demo-local@1.0.0": ["0.3.0-rc.3"] });
    assert.equal(snap.web.manifest.name, "dsh-profile-web");

    // web profile 清单缺失 → manifest null（不抛错）；可选性交给 planner/apply
    rmSync(join(webDir, "package.json"));
    assert.equal(readProfileSnapshot({ dshHome, installRoot }).web.manifest, null);

    // web 清单存在但坏 JSON → 抛错（避免覆盖坏清单）
    writeFileSync(join(webDir, "package.json"), "{oops");
    assert.throws(() => readProfileSnapshot({ dshHome, installRoot }), /网页版 profile 清单.*不是合法 JSON/);

    // 桌面清单缺失/坏 JSON、非法 profile 名（路径穿越）
    assert.throws(() => readProfileSnapshot({ dshHome, installRoot, desktopProfile: "../web" }), /桌面 profile 名称非法/);
    assert.throws(() => readProfileSnapshot({ dshHome, installRoot, webProfile: "a/b" }), /网页版 profile 名称非法/);
    assert.throws(() => readProfileSnapshot({ dshHome, installRoot, desktopProfile: "nope" }), /无法读取 桌面 profile 清单/);
    assert.throws(() => readProfileSnapshot({ installRoot }), /dshHome 不能为空/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("asar：从 packed app.asar 解析运行时版本与安装目录 bundle manifest（asar 优先于残留 app 目录）", () => {
  const root = tempDir();
  try {
    const installRoot = join(root, "install");
    const resources = join(installRoot, "resources");
    mkdirSync(resources, { recursive: true });
    const asarPath = join(resources, "app.asar");
    const files = [
      {
        path: "dsh/node_modules/@deepseek-ai/dsh-app-boot/package.json",
        data: JSON.stringify({ name: "@deepseek-ai/dsh-app-boot", version: "0.3.0-rc.3" }),
      },
      {
        path: "dsh/node_modules/@deepseek-ai/dsh-base/package.json",
        data: JSON.stringify({
          name: "@deepseek-ai/dsh-base",
          version: "0.3.0-rc.3",
          dsh: { bundle: { patch: "./cordis.patch.yml" } },
        }),
      },
      { path: "dsh/unpacked.txt", data: "unpacked-bytes", unpacked: true },
    ];
    writeFileSync(asarPath, buildAsar(files));
    mkdirSync(join(asarPath + ".unpacked", "dsh"), { recursive: true });
    writeFileSync(join(asarPath + ".unpacked", "dsh", "unpacked.txt"), "unpacked-bytes");
    // 残留的旧 resources/app：不应被使用（packed 生效）
    writeJson(join(resources, "app", "dsh", "node_modules", "@deepseek-ai", "dsh-app-boot", "package.json"), {
      name: "@deepseek-ai/dsh-app-boot",
      version: "9.9.9",
    });

    assert.deepEqual(splitAsarPath(join(asarPath, "dsh", "x.json")), {
      asarPath,
      innerPath: "dsh/x.json",
    });
    assert.equal(splitAsarPath(join(resources, "app", "dsh", "x.json")), null);
    assert.equal(readFileFromAsar(asarPath, "dsh/node_modules/@deepseek-ai/dsh-base/package.json") !== null, true);
    assert.equal(readFileFromAsar(asarPath, "dsh/missing.json"), null);
    assert.equal(readFileFromAsar(asarPath, "dsh/unpacked.txt").toString("utf8"), "unpacked-bytes");
    assert.equal(virtualFileExists(`${asarPath.replace(/\\/g, "/")}/dsh/node_modules/@deepseek-ai/dsh-base/package.json`), true);
    assert.equal(virtualFileExists(`${asarPath.replace(/\\/g, "/")}/dsh/nope.json`), false);

    const layout = appLayoutFor(installRoot);
    assert.equal(layout.layout, "packed");
    assert.equal(runtimeVersionFor(layout.appRoot), "0.3.0-rc.3", "packed 布局必须读 asar 内版本，而不是残留 app 目录");

    const dshHome = join(root, "home");
    writeJson(join(dshHome, "profiles", "desktop", "package.json"), {
      dependencies: {},
      dsh: { profile: { bundles: ["@deepseek-ai/dsh-base"] } },
    });
    const snap = readProfileSnapshot({ dshHome, installRoot });
    assert.equal(snap.layout, "packed");
    assert.equal(snap.runtimeVersion, "0.3.0-rc.3");
    assert.equal(snap.desktop.bundles["@deepseek-ai/dsh-base"].origin, "installation");
    assert.equal(snap.desktop.bundles["@deepseek-ai/dsh-base"].manifest.version, "0.3.0-rc.3");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
