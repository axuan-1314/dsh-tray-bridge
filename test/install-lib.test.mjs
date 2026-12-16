import test from "node:test";
import assert from "node:assert/strict";

import {
  BRIDGE_MARKER,
  BRIDGE_SNIPPET,
  CLI_SHIM_MARKER,
  HOST_CLI_MARKER,
  hasBridgeSnippet,
  insertBridgeSnippet,
  patchCliShim,
  patchHostCli,
  removeBridgeSnippet,
  stripLegacyCdsSnippet,
} from "../lib/install-lib.js";

const MAIN = 'import { app } from "electron";\napp.whenReady().then(() => console.log("ready"));\nexport {};\n';

const LEGACY_CDS = [
  "",
  "// dsh-cds: shell-tray bridge — installed by desktop-bridge/install.mjs; re-run after a desktop upgrade.",
  "// Static import is deliberate: ESM evaluates it before this module body, so the Tray",
  "// hook is in place before the shell creates its tray. The bridge catches its own",
  "// failures and never takes the shell down.",
  'import "./plugin-cds-tray-bridge.js";',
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

const HOST_CLI_SOURCE = [
  "async function main() {",
  '\tconst runtimeDir = resolve(import.meta.dirname, "../../../..");',
  '\tawait runDesktopCli(runtimeDir, join(dirname(runtimeArchivePath(runtimeDir) ?? runtimeDir), "runtime"));',
  "}",
  "",
].join("\n");

test("插入 main.js 片段：幂等、保留 export 尾标、可逐字回滚", () => {
  const first = insertBridgeSnippet(MAIN);
  assert.equal(first.error, null);
  assert.equal(first.changed, true);
  assert.ok(first.text.includes(BRIDGE_MARKER));
  assert.ok(first.text.includes('import "./dsh-tray-bridge/plugin.js";'));
  assert.ok(first.text.trimEnd().endsWith("export {};"));
  assert.equal(first.text.split(BRIDGE_MARKER).length - 1, 1);

  const again = insertBridgeSnippet(first.text);
  assert.equal(again.changed, false);
  assert.equal(again.error, null);
  assert.equal(again.text, first.text);

  assert.equal(removeBridgeSnippet(first.text), MAIN);
});

test("marker 存在但 snippet 非逐字匹配 → insertBridgeSnippet 返回 error，文本不变", () => {
  const bad = MAIN.replace(
    "export {};",
    `${BRIDGE_MARKER}\nimport "./dsh-tray-bridge/plugin.js";\nexport {};`,
  );
  assert.ok(hasBridgeSnippet(bad));
  assert.ok(!bad.includes(BRIDGE_SNIPPET));
  assert.equal(removeBridgeSnippet(bad), undefined);

  const result = insertBridgeSnippet(bad);
  assert.equal(result.changed, false);
  assert.equal(result.error, "bridge marker present but snippet shape unrecognized");
  assert.equal(result.text, bad);
});

test("没有 export {}; 尾标 → 拒绝动手（error），不改文本", () => {
  const bad = 'console.log("no export tail");\n';
  const result = insertBridgeSnippet(bad);
  assert.equal(result.changed, false);
  assert.match(result.error, /unexpected main\.js shape/);
  assert.equal(result.text, bad);
  assert.equal(insertBridgeSnippet("").error, "main.js is empty");
});

test("剥离旧 dsh-cds 片段：只删旧标记块 + import，其余原样；不会误伤我们的片段", () => {
  const oldMain = MAIN.replace("export {};", LEGACY_CDS.trimStart() + "\nexport {};");
  const stripped = stripLegacyCdsSnippet(oldMain);
  assert.equal(stripped.removed, true);
  assert.ok(!stripped.text.includes("dsh-cds: shell-tray bridge"));
  assert.ok(!stripped.text.includes('import "./plugin-cds-tray-bridge.js";'));
  assert.ok(stripped.text.includes('app.whenReady().then'));
  assert.ok(stripped.text.includes("export {};"));

  const ours = insertBridgeSnippet(MAIN).text;
  const notLegacy = stripLegacyCdsSnippet(ours);
  assert.equal(notLegacy.removed, false);
  assert.equal(notLegacy.text, ours);

  const half = "// dsh-cds: shell-tray bridge\nno import here\nexport {};\n";
  assert.equal(stripLegacyCdsSnippet(half).removed, false);
});

test("CLI dsh.cmd 补丁：改后含标记与 DSH_APP；重复调用 already；旧 cds 补丁沿用不叠改", () => {
  const result = patchCliShim(DSH_CMD_SOURCE);
  assert.equal(result.status, "patched");
  assert.ok(result.text.includes(CLI_SHIM_MARKER));
  assert.ok(result.text.includes('set "DSH_APP=%~dp0..\\..\\..\\app"'));
  assert.ok(result.text.includes('if not exist "%DSH_APP%\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js"'));
  assert.ok(result.text.includes('app.asar'));
  assert.ok(result.text.includes('--expose-internals "%DSH_APP%\\dsh\\'));
  assert.equal(patchCliShim(result.text).status, "already");

  const legacy = DSH_CMD_SOURCE.replace(
    "setlocal DisableDelayedExpansion",
    "setlocal DisableDelayedExpansion\r\nrem dsh-cds: resolve the app directory",
  );
  assert.equal(patchCliShim(legacy).status, "already");
  assert.equal(patchCliShim(legacy).text, legacy);
  assert.equal(patchCliShim("@echo off\r\n").status, "unexpected");
});

test("desktop-host cli.js 补丁：识别两种官方形状，重复调用 already；不认形状就 unexpected", () => {
  const two = patchHostCli(HOST_CLI_SOURCE);
  assert.equal(two.status, "patched");
  assert.ok(two.text.includes(HOST_CLI_MARKER));
  assert.ok(two.text.includes("cliSupportRoot"));
  assert.equal(patchHostCli(two.text).status, "already");

  const oneArg = HOST_CLI_SOURCE.replace(
    "await runDesktopCli(runtimeDir, join(dirname(runtimeArchivePath(runtimeDir) ?? runtimeDir), \"runtime\"));",
    "await runDesktopCli(join(dirname(runtimeArchivePath(runtimeDir) ?? runtimeDir), \"runtime\"));",
  );
  const one = patchHostCli(oneArg);
  assert.equal(one.status, "patched");
  assert.ok(one.text.includes('runDesktopCli(join(cliSupportRoot, "runtime"))'));

  assert.equal(patchHostCli("some other code").status, "unexpected");
});
