import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  BRIDGE_MANIFEST_FILE,
  BRIDGE_MARKER,
  BRIDGE_MODULE_FILES,
  BRIDGE_SNIPPET,
} from "../lib/install-lib.js";
import {
  BACKUP_SUFFIX,
  createInstallInspectionCache,
  defaultBridgeSourceDir,
  extractAsar,
  inspectBridge,
  installBridge,
  removeBridge,
  resolveInstallRoot,
} from "../lib/installer.js";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const SOURCE_DIR = defaultBridgeSourceDir();
const REPO_VERSION = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")).version;

const MAIN_SOURCE = `import { app } from "electron";
app.whenReady().then(() => console.log("ready"));
export {};
`;
const MAIN_SOURCE_V2 = `import { app } from "electron";
// official build v2 — different bytes, same shape
app.whenReady().then(() => console.log("ready v2"));
export {};
`;
const HOST_CLI_SOURCE = [
  "async function main() {",
  '\tconst runtimeDir = resolve(import.meta.dirname, "../../../..");',
  '\tawait runDesktopCli(runtimeDir, join(dirname(runtimeArchivePath(runtimeDir) ?? runtimeDir), "runtime"));',
  "}",
  "",
].join("\n");
const HOST_CLI_SOURCE_V2 = [
  "async function main() {",
  "\t// official runtime resolution v2 (bytes differ, anchor line unchanged)",
  '\tconst runtimeDir = resolve(import.meta.dirname, "../../../..");',
  '\tawait runDesktopCli(runtimeDir, join(dirname(runtimeArchivePath(runtimeDir) ?? runtimeDir), "runtime"));',
  "}",
  "",
].join("\n");
const DSH_CMD_SOURCE = [
  "@echo off",
  "setlocal DisableDelayedExpansion",
  'set "ELECTRON_RUN_AS_NODE=1"',
  '"%~dp0..\\..\\..\\..\\DeepSeek Harness.exe" --expose-internals "%~dp0..\\..\\..\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js" %*',
  "exit /b %errorlevel%",
  "",
].join("\r\n");
const DSH_CMD_SOURCE_V2 = [
  "@echo off",
  "rem official launcher v2 (bytes differ, shape unchanged)",
  "setlocal DisableDelayedExpansion",
  'set "ELECTRON_RUN_AS_NODE=1"',
  '"%~dp0..\\..\\..\\..\\DeepSeek Harness.exe" --expose-internals "%~dp0..\\..\\..\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js" %*',
  "exit /b %errorlevel%",
  "",
].join("\r\n");
const NATIVE_BYTES = Buffer.from("fake-native-module");

const LEGACY_CDS_SNIPPET = [
  "",
  "// dsh-cds: shell-tray bridge — installed by desktop-bridge/install.mjs; re-run after a desktop upgrade.",
  "// Static import is deliberate: ESM evaluates it before this module body, so the Tray",
  "// hook is in place before the shell creates its tray. The bridge catches its own",
  "// failures and never takes the shell down.",
  'import "./plugin-cds-tray-bridge.js";',
  "",
].join("\n");

function buildAsar(entries, { stringOffsets = false } = {}) {
  const tree = { files: {} };
  let offset = 0;
  for (const entry of entries) {
    const parts = entry.path.split("/");
    let node = tree;
    for (const part of parts.slice(0, -1)) {
      if (node.files[part] === undefined) node.files[part] = { files: {} };
      node = node.files[part];
    }
    const leaf = { size: entry.data.length, offset: entry.unpacked === true ? 0 : offset };
    if (entry.unpacked === true) leaf.unpacked = true;
    else offset += entry.data.length;
    node.files[parts[parts.length - 1]] = leaf;
  }
  const json = Buffer.from(JSON.stringify(tree));
  const headerSize = Math.ceil((8 + json.length) / 4) * 4;
  const header = Buffer.alloc(headerSize);
  header.writeUInt32LE(headerSize - 4, 0);
  header.writeUInt32LE(json.length, 4);
  json.copy(header, 8);
  const outer = Buffer.alloc(8);
  outer.writeUInt32LE(4, 0);
  outer.writeUInt32LE(headerSize, 4);
  const contents = entries.filter((entry) => entry.unpacked !== true).map((entry) => entry.data);
  if (stringOffsets) {
    // 模拟 0.3.0-rc.2 官方归档：把 header JSON 里的 offset 从 number 换成十进制字符串。
    // 重新编码（header 长度/偏移布局必须保持一致，因此 JSON 长度可能变化时重新对齐）。
    // 该分支只用于专门的小 asar 用例。
    const json2 = Buffer.from(JSON.stringify(tree).replace(/"offset":(\d+)/g, '"offset":"$1"'));
    const headerSize2 = Math.ceil((8 + json2.length) / 4) * 4;
    const header2 = Buffer.alloc(headerSize2);
    header2.writeUInt32LE(headerSize2 - 4, 0);
    header2.writeUInt32LE(json2.length, 4);
    json2.copy(header2, 8);
    const outer2 = Buffer.alloc(8);
    outer2.writeUInt32LE(4, 0);
    outer2.writeUInt32LE(headerSize2, 4);
    return Buffer.concat([outer2, header2, ...contents]);
  }
  return Buffer.concat([outer, header, ...contents]);
}

function makeFakeInstall(t, { main = MAIN_SOURCE } = {}) {
  const root = mkdtempSync(join(tmpdir(), "dsh-tray-bridge-install-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const resources = join(root, "resources");
  const runtimeCli = join(resources, "runtime", "cli", "bin");
  const unpacked = join(resources, "app.asar.unpacked", "node_modules");
  mkdirSync(runtimeCli, { recursive: true });
  mkdirSync(unpacked, { recursive: true });
  writeFileSync(join(root, "DeepSeek Harness.exe"), "fake exe marker");
  writeFileSync(join(runtimeCli, "dsh.cmd"), DSH_CMD_SOURCE);
  writeFileSync(join(unpacked, "native.node"), NATIVE_BYTES);
  writeFileSync(
    join(resources, "app.asar"),
    buildAsar([
      { path: "package.json", data: Buffer.from('{"name":"fake-dsh","version":"0.0.0"}') },
      { path: "lib/main.js", data: Buffer.from(main) },
      { path: "dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js", data: Buffer.from(HOST_CLI_SOURCE) },
      { path: "node_modules/native.node", data: NATIVE_BYTES, unpacked: true },
    ]),
  );
  return { root, resources };
}

function count(text, needle) {
  return text.split(needle).length - 1;
}

test("inspect：packed 官方布局 → absent/packed；无 exe 的目录 → unrecognized", (t) => {
  const { root } = makeFakeInstall(t);
  const before = inspectBridge(root, SOURCE_DIR);
  assert.equal(before.state, "absent");
  assert.equal(before.layout, "packed");
  assert.equal(before.installed, false);

  const bad = inspectBridge(join(root, "not-there"), SOURCE_DIR);
  assert.equal(bad.state, "unrecognized");
  assert.equal(bad.installed, false);
});

test("extractAsar：官方 0.3.0-rc.2 asar header 的 offset 为数字字符串也能解包", (t) => {
  const root = mkdtempSync(join(tmpdir(), "dsh-tray-bridge-str-offset-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const asar = join(root, "app.asar");
  writeFileSync(
    asar,
    buildAsar(
      [
        { path: "a.txt", data: Buffer.from("hello-string-offset") },
        { path: "dir/b.json", data: Buffer.from('{"x":1}') },
      ],
      { stringOffsets: true },
    ),
  );
  const out = join(root, "out");
  const info = extractAsar(asar, out);
  assert.equal(info.files, 2);
  assert.equal(readFileSync(join(out, "a.txt"), "utf8"), "hello-string-offset");
  assert.equal(readFileSync(join(out, "dir", "b.json"), "utf8"), '{"x":1}');
});

test("extractAsar：截断归档抛错而不是零填充", (t) => {
  const root = mkdtempSync(join(tmpdir(), "dsh-tray-bridge-truncated-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const asar = join(root, "app.asar");
  writeFileSync(asar, buildAsar([{ path: "lib/main.js", data: Buffer.alloc(200, 0x61) }]));
  const headerSize = readFileSync(asar).readUInt32LE(4);
  const contentBase = 8 + headerSize;
  truncateSync(asar, contentBase + 25);
  const out = join(root, "out");
  assert.throws(() => extractAsar(asar, out), /truncated asar entry|short read/);
  assert.equal(existsSync(join(out, "lib", "main.js")), false);
});

test("extractAsar：拒绝 ../、嵌套逃逸、反斜杠与绝对路径条目，不写出 outDir", (t) => {
  const root = mkdtempSync(join(tmpdir(), "dsh-tray-bridge-unsafe-entry-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const outDir = join(root, "out");
  const cases = [
    { name: "parent", path: "../escaped.txt", escaped: join(root, "escaped.txt") },
    { name: "nested", path: "sub/../../escaped2.txt", escaped: join(root, "escaped2.txt") },
    { name: "backslash", path: "a\\..\\win.txt", escaped: join(root, "win.txt") },
    { name: "absolute", path: "/abs.txt", escaped: join(root, "abs.txt") },
  ];
  for (const testCase of cases) {
    const asar = join(root, `${testCase.name}.asar`);
    writeFileSync(asar, buildAsar([{ path: testCase.path, data: Buffer.from("escaped") }]));
    assert.throws(() => extractAsar(asar, outDir), /unsafe asar entry path/, testCase.name);
    assert.equal(existsSync(testCase.escaped), false, `${testCase.name} 不得写出 outDir：${testCase.escaped}`);
    assert.equal(existsSync(join(root, "abs.txt")), false);
  }
});

test("extractAsar：损坏/截断 asar 头抛错，不分配巨量内存", (t) => {
  const root = mkdtempSync(join(tmpdir(), "dsh-tray-bridge-bad-header-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const outDir = join(root, "out");
  const writeOuter = (name, headerSize, tail = Buffer.alloc(0)) => {
    const outer = Buffer.alloc(8);
    outer.writeUInt32LE(4, 0);
    outer.writeUInt32LE(headerSize, 4);
    const file = join(root, name);
    writeFileSync(file, Buffer.concat([outer, tail]));
    return file;
  };

  // (a) 4 字节文件：连外层 8 字节头都不完整。
  const tiny = join(root, "tiny.asar");
  writeFileSync(tiny, Buffer.from([1, 2, 3, 4]));

  // (b) 8 字节外层头声明 headerSize = 0xffffffff：绝不能在校验前 Buffer.alloc(4GB)。
  const huge = writeOuter("huge.asar", 0xffffffff);

  // (c) headerSize 大于文件剩余长度（fileSize - 8）。
  const beyond = writeOuter("beyond.asar", 32, Buffer.alloc(12));

  // (d) headerSize 合法，但 jsonLength 超出 headerSize - 8。
  const header = Buffer.alloc(16);
  header.writeUInt32LE(12, 0);
  header.writeUInt32LE(100, 4);
  const badJsonLength = writeOuter("bad-json-length.asar", 16, header);

  const started = Date.now();
  for (const [label, file] of [
    ["tiny", tiny],
    ["huge headerSize", huge],
    ["headerSize beyond file", beyond],
    ["jsonLength beyond header", badJsonLength],
  ]) {
    assert.throws(() => extractAsar(file, outDir), /asar header/, label);
  }
  assert.ok(Date.now() - started < 500, "损坏头必须在百毫秒级被拒绝（不分配巨量内存）");
  assert.equal(existsSync(outDir), false);
});

test("packed 安装：解包、归档改名、main.js + CLI 补丁、模块复制、幂等重跑", (t) => {
  const { root, resources } = makeFakeInstall(t);
  const asarPath = join(resources, "app.asar");
  const rawAsar = readFileSync(asarPath);
  const appDir = join(resources, "app");
  const mainPath = join(appDir, "lib", "main.js");
  const cliPath = join(resources, "runtime", "cli", "bin", "dsh.cmd");
  const hostCliPath = join(appDir, "dsh", "node_modules", "@deepseek-ai", "dsh-desktop-host", "lib", "cli.js");

  const result = installBridge(root, { sourceDir: SOURCE_DIR });
  assert.equal(result.ok, true);
  assert.equal(result.beforeState, "absent");
  assert.equal(existsSync(asarPath), false);
  assert.deepEqual(readFileSync(`${asarPath}${BACKUP_SUFFIX}`), rawAsar);
  assert.equal(readFileSync(`${mainPath}${BACKUP_SUFFIX}`, "utf8"), MAIN_SOURCE);

  const patchedMain = readFileSync(mainPath, "utf8");
  assert.equal(count(patchedMain, "dsh-tray-bridge: shell-tray bridge"), 1);
  assert.match(patchedMain, /import "\.\/dsh-tray-bridge\/plugin\.js";/);
  assert.ok(patchedMain.trimEnd().endsWith("export {};"));
  for (const name of BRIDGE_MODULE_FILES) {
    assert.ok(readFileSync(join(appDir, "lib", "dsh-tray-bridge", name)).length > 0, name + " copied");
  }
  assert.deepEqual(readFileSync(join(appDir, "node_modules", "native.node")), NATIVE_BYTES, "unpacked 条目取真实字节");
  assert.match(readFileSync(cliPath, "utf8"), /dsh-tray-bridge: resolve the app directory/);
  assert.match(readFileSync(hostCliPath, "utf8"), /cliSupportRoot/);
  const manifest = JSON.parse(readFileSync(join(appDir, "lib", "dsh-tray-bridge", BRIDGE_MANIFEST_FILE), "utf8"));
  assert.equal(manifest.pluginVersion, REPO_VERSION);
  assert.equal(typeof manifest.installedAt, "string");
  const installedInfo = inspectBridge(root, SOURCE_DIR);
  assert.equal(installedInfo.state, "installed");
  assert.equal(installedInfo.installedVersion, REPO_VERSION);

  const again = installBridge(root, { sourceDir: SOURCE_DIR });
  assert.equal(again.beforeState, "installed");
  assert.equal(count(readFileSync(mainPath, "utf8"), "dsh-tray-bridge: shell-tray bridge"), 1);
  assert.equal(inspectBridge(root, SOURCE_DIR).state, "installed");
});

test("迁移：旧 cds unpacked 桥（旧 main 片段 + 旧 CLI 补丁）→ 剥旧片段、插新片段、CLI 沿用不叠改", (t) => {
  const root = mkdtempSync(join(tmpdir(), "dsh-tray-bridge-legacy-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const resources = join(root, "resources");
  const appDir = join(resources, "app");
  const mainPath = join(appDir, "lib", "main.js");
  const cliPath = join(resources, "runtime", "cli", "bin", "dsh.cmd");
  const hostCliPath = join(appDir, "dsh", "node_modules", "@deepseek-ai", "dsh-desktop-host", "lib", "cli.js");
  mkdirSync(join(appDir, "lib"), { recursive: true });
  mkdirSync(join(resources, "runtime", "cli", "bin"), { recursive: true });
  mkdirSync(join(appDir, "dsh", "node_modules", "@deepseek-ai", "dsh-desktop-host", "lib"), { recursive: true });
  writeFileSync(join(root, "DeepSeek Harness.exe"), "fake exe marker");
  writeFileSync(mainPath, MAIN_SOURCE.replace("export {};", LEGACY_CDS_SNIPPET.trimStart() + "\nexport {};"));
  const legacyCli = DSH_CMD_SOURCE.replace("setlocal DisableDelayedExpansion", "setlocal DisableDelayedExpansion\r\nrem dsh-cds: resolve the app directory");
  const legacyHostCli = HOST_CLI_SOURCE.replace("async function main() {", "async function main() {\r\n\t// dsh-cds: recognize an unpacked `app` directory");
  writeFileSync(cliPath, legacyCli);
  writeFileSync(hostCliPath, legacyHostCli);

  const before = inspectBridge(root, SOURCE_DIR);
  assert.equal(before.state, "legacy");
  assert.equal(before.legacy, true);

  installBridge(root, { sourceDir: SOURCE_DIR });
  const text = readFileSync(mainPath, "utf8");
  assert.equal(count(text, "dsh-cds: shell-tray bridge"), 0);
  assert.equal(count(text, "dsh-tray-bridge: shell-tray bridge"), 1);
  assert.equal(count(text, "plugin-cds-tray-bridge.js"), 0);
  assert.equal(readFileSync(cliPath, "utf8"), legacyCli, "旧 cds 的 dsh.cmd 补丁已兼容 → 一字不改");
  assert.equal(readFileSync(hostCliPath, "utf8"), legacyHostCli);
  assert.equal(inspectBridge(root, SOURCE_DIR).state, "installed");
});

test("模拟 DSH 更新：新 app.asar 放回（旧 app 目录还在）→ absent → 重装用新归档字节 且备份刷新", (t) => {
  const { root, resources } = makeFakeInstall(t);
  const asarPath = join(resources, "app.asar");
  const appDir = join(resources, "app");
  const mainPath = join(appDir, "lib", "main.js");
  const cliPath = join(resources, "runtime", "cli", "bin", "dsh.cmd");
  const hostCliPath = join(appDir, "dsh", "node_modules", "@deepseek-ai", "dsh-desktop-host", "lib", "cli.js");
  installBridge(root, { sourceDir: SOURCE_DIR });
  assert.equal(inspectBridge(root, SOURCE_DIR).state, "installed");

  const v2Asar = buildAsar([
    { path: "package.json", data: Buffer.from('{"name":"fake-dsh","version":"0.0.1"}') },
    { path: "lib/main.js", data: Buffer.from(MAIN_SOURCE_V2) },
    { path: "dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js", data: Buffer.from(HOST_CLI_SOURCE_V2) },
    { path: "node_modules/native.node", data: NATIVE_BYTES, unpacked: true },
  ]);
  writeFileSync(asarPath, v2Asar);
  writeFileSync(cliPath, DSH_CMD_SOURCE_V2);
  writeFileSync(hostCliPath, HOST_CLI_SOURCE_V2);

  assert.equal(inspectBridge(root, SOURCE_DIR).state, "absent", "新 asar 生效时旧解包目录必须被无视");
  assert.equal(inspectBridge(root, SOURCE_DIR).layout, "packed");

  installBridge(root, { sourceDir: SOURCE_DIR });
  const main = readFileSync(mainPath, "utf8");
  assert.match(main, /official build v2/);
  assert.equal(count(main, "dsh-tray-bridge: shell-tray bridge"), 1);
  assert.equal(readFileSync(`${mainPath}${BACKUP_SUFFIX}`, "utf8"), MAIN_SOURCE_V2);
  assert.deepEqual(readFileSync(`${asarPath}${BACKUP_SUFFIX}`), v2Asar);
  assert.equal(readFileSync(`${cliPath}${BACKUP_SUFFIX}`, "utf8"), DSH_CMD_SOURCE_V2);
  assert.equal(readFileSync(`${hostCliPath}${BACKUP_SUFFIX}`, "utf8"), HOST_CLI_SOURCE_V2);
  assert.equal(inspectBridge(root, SOURCE_DIR).state, "installed");
});

test("插件升级后的漂移：模块副本不一致 → outdated；再装一次刷新回 installed", (t) => {
  const { root, resources } = makeFakeInstall(t);
  installBridge(root, { sourceDir: SOURCE_DIR });
  const menuPath = join(resources, "app", "lib", "dsh-tray-bridge", "menu.js");
  writeFileSync(menuPath, readFileSync(menuPath, "utf8") + "\n// local drift\n");
  const drifted = inspectBridge(root, SOURCE_DIR);
  assert.equal(drifted.state, "outdated");
  assert.equal(drifted.installedVersion, REPO_VERSION);
  assert.deepEqual(drifted.driftedModules, ["menu.js"]);

  installBridge(root, { sourceDir: SOURCE_DIR });
  const reinstalled = inspectBridge(root, SOURCE_DIR);
  assert.equal(reinstalled.state, "installed");
  assert.equal(reinstalled.installedVersion, REPO_VERSION);
  assert.equal(readFileSync(menuPath, "utf8"), readFileSync(join(SOURCE_DIR, "menu.js"), "utf8"));
});

test("旧安装副本没有 installed.json：内容一致仍判 installed，installedVersion 为 null", (t) => {
  const { root, resources } = makeFakeInstall(t);
  installBridge(root, { sourceDir: SOURCE_DIR });
  rmSync(join(resources, "app", "lib", "dsh-tray-bridge", BRIDGE_MANIFEST_FILE), { force: true });
  const info = inspectBridge(root, SOURCE_DIR);
  assert.equal(info.state, "installed");
  assert.equal(info.installedVersion, null);
});

test("重复安装成功：不残留目录备份", (t) => {
  const { root, resources } = makeFakeInstall(t);
  const appDir = join(resources, "app");
  installBridge(root, { sourceDir: SOURCE_DIR });
  installBridge(root, { sourceDir: SOURCE_DIR });
  assert.equal(existsSync(join(appDir, "lib", "dsh-tray-bridge" + BACKUP_SUFFIX)), false);
  assert.equal(inspectBridge(root, SOURCE_DIR).state, "installed");
});

test("重装顺序：先撤下 main.js import，再换模块/补 CLI，最后写回 main.js", (t) => {
  const { root, resources } = makeFakeInstall(t);
  const appDir = join(resources, "app");
  const mainPath = join(appDir, "lib", "main.js");
  const targetDir = join(appDir, "lib", "dsh-tray-bridge");
  installBridge(root, { sourceDir: SOURCE_DIR });
  // 把旧模块副本写成过期内容，用于证明「写回 main.js」时模块已刷新。
  writeFileSync(join(targetDir, "menu.js"), "// stale module copy before reinstall\n");

  const messages = [];
  let stagedNoMarker = false;
  let stagedOldModulesPresent = false;
  let patchedHasMarker = false;
  let patchedNewModules = false;
  const log = (message) => {
    messages.push(message);
    if (message.includes("staged without bridge import")) {
      stagedNoMarker = !readFileSync(mainPath, "utf8").includes(BRIDGE_MARKER);
      stagedOldModulesPresent = BRIDGE_MODULE_FILES.every((name) => existsSync(join(targetDir, name)));
    }
    if (message.includes("main.js patched")) {
      patchedHasMarker = count(readFileSync(mainPath, "utf8"), BRIDGE_MARKER) === 1;
      patchedNewModules = BRIDGE_MODULE_FILES.every((name) =>
        readFileSync(join(targetDir, name)).equals(readFileSync(join(SOURCE_DIR, name))),
      );
    }
  };

  installBridge(root, { sourceDir: SOURCE_DIR, log });

  assert.ok(messages.some((message) => message.includes("staged without bridge import")));
  assert.ok(messages.some((message) => message.includes("main.js patched")));
  assert.equal(stagedNoMarker, true, "撤下 import 时 main.js 不含 marker");
  assert.equal(stagedOldModulesPresent, true, "撤下 import 时旧模块目录仍在");
  assert.equal(patchedHasMarker, true, "写回 main.js 时 marker 已恢复");
  assert.equal(patchedNewModules, true, "写回 main.js 时模块副本已刷新");
  assert.equal(count(readFileSync(mainPath, "utf8"), BRIDGE_MARKER), 1);
  assert.equal(inspectBridge(root, SOURCE_DIR).state, "installed");
});

test("重复安装失败回滚：保留启用前已有的桥目录与 main.js 标记", (t) => {
  const { root, resources } = makeFakeInstall(t);
  const appDir = join(resources, "app");
  const libDir = join(appDir, "lib");
  const bridgeDir = join(libDir, "dsh-tray-bridge");
  const mainPath = join(libDir, "main.js");
  const hostCliPath = join(appDir, "dsh", "node_modules", "@deepseek-ai", "dsh-desktop-host", "lib", "cli.js");

  installBridge(root, { sourceDir: SOURCE_DIR });
  assert.equal(count(readFileSync(mainPath, "utf8"), "dsh-tray-bridge: shell-tray bridge"), 1);
  const beforeModules = new Map(BRIDGE_MODULE_FILES.map((name) => [name, readFileSync(join(bridgeDir, name))]));
  const beforeManifest = readFileSync(join(bridgeDir, BRIDGE_MANIFEST_FILE));

  // 破坏 host cli 锚点 → patchHostCli 返回 unexpected，安装中途失败。
  writeFileSync(hostCliPath, "// unrecognized host cli shape\n");
  assert.throws(() => installBridge(root, { sourceDir: SOURCE_DIR }), /unexpected file shape/);

  assert.equal(count(readFileSync(mainPath, "utf8"), "dsh-tray-bridge: shell-tray bridge"), 1);
  assert.equal(existsSync(bridgeDir), true);
  for (const name of BRIDGE_MODULE_FILES) {
    assert.deepEqual(readFileSync(join(bridgeDir, name)), beforeModules.get(name), name + " restored");
  }
  assert.deepEqual(readFileSync(join(bridgeDir, BRIDGE_MANIFEST_FILE)), beforeManifest);

  // 失败时 hostCli 仍是坏内容：新 CLI 校验下不得判 installed，而是 outdated + driftedCli。
  const broken = inspectBridge(root, SOURCE_DIR);
  assert.equal(broken.state, "outdated");
  assert.equal(broken.installed, false);
  assert.ok(broken.driftedCli.includes("dsh runtime resolution"));

  // 把 hostCli 写回官方原样后再重装，补丁重新打上 → 恢复 installed。
  writeFileSync(hostCliPath, HOST_CLI_SOURCE);
  assert.equal(inspectBridge(root, SOURCE_DIR).state, "outdated", "官方未补丁 CLI 仍判 outdated");
  installBridge(root, { sourceDir: SOURCE_DIR });
  assert.equal(inspectBridge(root, SOURCE_DIR).state, "installed");
});

test("inspectBridge：CLI 补丁被还原 → outdated 且重装后恢复 installed", (t) => {
  const { root, resources } = makeFakeInstall(t);
  const appDir = join(resources, "app");
  const cliPath = join(resources, "runtime", "cli", "bin", "dsh.cmd");
  const hostCliPath = join(appDir, "dsh", "node_modules", "@deepseek-ai", "dsh-desktop-host", "lib", "cli.js");
  installBridge(root, { sourceDir: SOURCE_DIR });
  assert.equal(inspectBridge(root, SOURCE_DIR).state, "installed");

  writeFileSync(cliPath, DSH_CMD_SOURCE);
  const cliDrifted = inspectBridge(root, SOURCE_DIR);
  assert.equal(cliDrifted.state, "outdated");
  assert.equal(cliDrifted.installed, false);
  assert.equal(cliDrifted.layout, "unpacked");
  assert.ok(cliDrifted.driftedCli.includes("dsh launcher"));
  installBridge(root, { sourceDir: SOURCE_DIR });
  assert.equal(inspectBridge(root, SOURCE_DIR).state, "installed");

  writeFileSync(hostCliPath, HOST_CLI_SOURCE);
  const hostDrifted = inspectBridge(root, SOURCE_DIR);
  assert.equal(hostDrifted.state, "outdated");
  assert.equal(hostDrifted.installed, false);
  assert.ok(hostDrifted.driftedCli.includes("dsh runtime resolution"));
  installBridge(root, { sourceDir: SOURCE_DIR });
  assert.equal(inspectBridge(root, SOURCE_DIR).state, "installed");
});

test("安装中途失败：main.js 形状不认识 → 回滚，app.asar 仍在原位、内容逐字节不变", (t) => {
  const { root, resources } = makeFakeInstall(t, { main: 'console.log("no export tail");\n' });
  const asarPath = join(resources, "app.asar");
  const raw = readFileSync(asarPath);
  assert.throws(() => installBridge(root, { sourceDir: SOURCE_DIR }), /no trailing `export \{\};`/);
  assert.equal(existsSync(asarPath), true);
  assert.deepEqual(readFileSync(asarPath), raw);
  assert.equal(existsSync(`${asarPath}${BACKUP_SUFFIX}`), false);
  assert.equal(inspectBridge(root, SOURCE_DIR).state, "absent");
});

test("installBridge：marker 存在但 snippet 非逐字匹配 → 抛错且不改 main/不写污染备份", (t) => {
  const BAD_MAIN = MAIN_SOURCE.replace(
    "export {};",
    `${BRIDGE_MARKER}\nimport "./dsh-tray-bridge/plugin.js";\nexport {};`,
  );
  const { root, resources } = makeFakeInstall(t, { main: BAD_MAIN });
  const asarPath = join(resources, "app.asar");
  const rawAsar = readFileSync(asarPath);
  const mainPath = join(resources, "app", "lib", "main.js");

  assert.throws(() => installBridge(root, { sourceDir: SOURCE_DIR }), /snippet shape is unrecognized/i);

  assert.equal(readFileSync(mainPath, "utf8"), BAD_MAIN);
  const mainBackup = `${mainPath}${BACKUP_SUFFIX}`;
  assert.ok(!existsSync(mainBackup) || !readFileSync(mainBackup, "utf8").includes(BRIDGE_MARKER));
  assert.equal(existsSync(asarPath), true);
  assert.deepEqual(readFileSync(asarPath), rawAsar);
  assert.equal(inspectBridge(root, SOURCE_DIR).state, "absent");
});

test("inspectBridge：main.js 带桥标记但片段形状不可识别 → outdated + driftedSnippet，detail 指明重新启用会被拒绝", (t) => {
  const { root, resources } = makeFakeInstall(t);
  installBridge(root, { sourceDir: SOURCE_DIR });
  const mainPath = join(resources, "app", "lib", "main.js");
  const main = readFileSync(mainPath, "utf8");
  assert.ok(main.includes(BRIDGE_SNIPPET), "安装后 main.js 含逐字片段");

  // 构造 driftedSnippet：marker 仍在但片段非逐字匹配（模块/manifest/CLI 都保持完整）。
  writeFileSync(
    mainPath,
    main.replace(BRIDGE_SNIPPET, `\n${BRIDGE_MARKER}\nimport "./dsh-tray-bridge/plugin.js";\n`),
  );

  const info = inspectBridge(root, SOURCE_DIR);
  assert.equal(info.state, "outdated");
  assert.equal(info.layout, "unpacked");
  assert.equal(info.installed, false);
  assert.equal(info.installedVersion, REPO_VERSION);
  assert.equal(info.driftedSnippet, true);
  assert.equal(info.missingModules, undefined, "模块完整时不走模块漂移分支");
  assert.equal(info.driftedModules, undefined, "模块完整时不走模块漂移分支");
  assert.equal(
    info.detail,
    "main.js 中的桥片段形状不可识别（重新启用会被拒绝；需人工恢复官方 main.js 或更新插件）",
  );
  assert.match(info.detail, /重新启用会被拒绝/);
  assert.match(info.detail, /人工恢复/);
});

test("removeBridge：恢复 main.js/CLI 备份、删模块目录 → 官方 unpacked 无桥", (t) => {
  const { root, resources } = makeFakeInstall(t);
  installBridge(root, { sourceDir: SOURCE_DIR });
  const result = removeBridge(root, { sourceDir: SOURCE_DIR });
  assert.equal(result.removed, true);
  const appDir = join(resources, "app");
  assert.equal(readFileSync(join(appDir, "lib", "main.js"), "utf8"), MAIN_SOURCE);
  assert.equal(existsSync(join(appDir, "lib", "dsh-tray-bridge")), false);
  assert.equal(readFileSync(join(resources, "runtime", "cli", "bin", "dsh.cmd"), "utf8"), DSH_CMD_SOURCE);
  assert.equal(inspectBridge(root, SOURCE_DIR).state, "absent");
});

test("removeBridge：备份被污染含 marker 时不恢复坏 main.js", (t) => {
  const { root, resources } = makeFakeInstall(t);
  const mainPath = join(resources, "app", "lib", "main.js");
  installBridge(root, { sourceDir: SOURCE_DIR });
  writeFileSync(
    `${mainPath}${BACKUP_SUFFIX}`,
    `// dsh-tray-bridge: shell-tray bridge\n// polluted backup\n${MAIN_SOURCE}`,
  );
  removeBridge(root, { sourceDir: SOURCE_DIR });
  const text = readFileSync(mainPath, "utf8");
  assert.ok(!text.includes(BRIDGE_MARKER));
  const info = inspectBridge(root, SOURCE_DIR);
  assert.equal(info.state, "absent");
});

test("resolveInstallRoot：从 exe 路径或 DSH_INSTALL_DIR 都能定位，且只认有 exe 的目录", (t) => {
  const { root } = makeFakeInstall(t);
  const exe = join(root, "DeepSeek Harness.exe");
  assert.equal(resolveInstallRoot({ DSH_NODE_EXECUTABLE: exe }, join(tmpdir(), "fake-node.exe")), root);

  const deep = join(root, "resources", "app", "dsh", "node_modules", "@deepseek-ai", "dsh");
  mkdirSync(deep, { recursive: true });
  assert.equal(resolveInstallRoot({ DSH_INSTALL_DIR: deep }, join(tmpdir(), "fake-node.exe")), root);
  assert.equal(resolveInstallRoot({ DSH_NODE_EXECUTABLE: join(tmpdir(), "nope", "x.exe") }, join(tmpdir(), "fake-node.exe")), null);
});

function makeInspectionCacheFixture(t) {
  const root = mkdtempSync(join(tmpdir(), "dsh-tray-bridge-cache-"));
  const sourceDir = mkdtempSync(join(tmpdir(), "dsh-tray-bridge-cache-src-"));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(sourceDir, { recursive: true, force: true });
  });
  writeFileSync(join(root, "DeepSeek Harness.exe"), "fake exe");
  const appDir = join(root, "resources", "app");
  const installedDir = join(appDir, "lib", "dsh-tray-bridge");
  const cliDir = join(root, "resources", "runtime", "cli", "bin");
  const hostCliDir = join(appDir, "dsh", "node_modules", "@deepseek-ai", "dsh-desktop-host", "lib");
  mkdirSync(installedDir, { recursive: true });
  mkdirSync(cliDir, { recursive: true });
  mkdirSync(hostCliDir, { recursive: true });
  const files = {
    main: join(appDir, "lib", "main.js"),
    manifest: join(installedDir, BRIDGE_MANIFEST_FILE),
    cli: join(cliDir, "dsh.cmd"),
    hostCli: join(hostCliDir, "cli.js"),
  };
  writeFileSync(files.main, "main");
  writeFileSync(files.manifest, "{}");
  writeFileSync(files.cli, "cli");
  writeFileSync(files.hostCli, "host-cli");
  for (const name of BRIDGE_MODULE_FILES) {
    writeFileSync(join(installedDir, name), `installed ${name}`);
    writeFileSync(join(sourceDir, name), `source ${name}`);
  }
  return { root, sourceDir, files, installedDir, appDir };
}

test("createInstallInspectionCache：签名未变复用结果；任一输入变化或 clear 后重新体检", (t) => {
  const { root, sourceDir, files, installedDir } = makeInspectionCacheFixture(t);
  const calls = [];
  const cache = createInstallInspectionCache({
    inspect: (installRoot, dir) => {
      const result = { state: "installed", seq: calls.length + 1, installRoot, dir };
      calls.push(result);
      return result;
    },
  });

  const first = cache.inspect(root, sourceDir);
  assert.equal(calls.length, 1);
  assert.equal(cache.inspect(root, sourceDir), first, "未变化时直接返回上次的对象");
  assert.equal(calls.length, 1, "未变化时不调用底层体检");

  let previous = first;
  const expectReinspect = (label, mutate) => {
    const beforeCount = calls.length;
    mutate();
    const result = cache.inspect(root, sourceDir);
    assert.equal(calls.length, beforeCount + 1, `${label} 应触发重新体检`);
    assert.notEqual(result, previous, `${label} 应返回新结果`);
    previous = result;
    assert.equal(cache.inspect(root, sourceDir), result, `${label} 后重新缓存`);
    assert.equal(calls.length, beforeCount + 1, `${label} 后第二次命中缓存`);
  };

  expectReinspect("main.js 内容长度变化", () => {
    writeFileSync(files.main, "main content changed");
  });
  expectReinspect("main.js 仅 mtime 变化（size 不变）", () => {
    const fixed = new Date("2026-03-01T00:00:00.000Z");
    utimesSync(files.main, fixed, fixed);
  });
  expectReinspect("installed.json 变化", () => {
    writeFileSync(files.manifest, '{"version":1}');
  });
  expectReinspect("安装副本桥模块变化", () => {
    writeFileSync(join(installedDir, BRIDGE_MODULE_FILES[0]), "installed plugin changed");
  });
  expectReinspect("源码桥模块变化", () => {
    writeFileSync(join(sourceDir, BRIDGE_MODULE_FILES[1]), "source menu changed");
  });
  expectReinspect("dsh.cmd CLI 变化", () => {
    writeFileSync(files.cli, "cli changed");
  });
  expectReinspect("host CLI 变化", () => {
    writeFileSync(files.hostCli, "host cli changed");
  });
  expectReinspect("app.asar 出现", () => {
    writeFileSync(join(root, "resources", "app.asar"), "archive");
  });
  expectReinspect("app.asar 被移走", () => {
    rmSync(join(root, "resources", "app.asar"));
  });
  expectReinspect("桌面 exe 消失", () => {
    rmSync(join(root, "DeepSeek Harness.exe"));
  });

  const beforeClear = calls.length;
  cache.clear();
  const afterClear = cache.inspect(root, sourceDir);
  assert.equal(calls.length, beforeClear + 1, "clear 后应重新体检");
  assert.notEqual(afterClear, previous);
});
