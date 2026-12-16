import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoCheckScript = fileURLToPath(new URL("../scripts/check.mjs", import.meta.url));

test("check.mjs：跳过 docs/examples 与 .cache，只校验有效源码与 JSON", (t) => {
  const fixture = mkdtempSync(join(tmpdir(), "dtb-check-"));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));

  const fixtureScript = join(fixture, "scripts", "check.mjs");
  mkdirSync(dirname(fixtureScript), { recursive: true });
  copyFileSync(repoCheckScript, fixtureScript);

  // check.mjs 末尾无条件 statSync(package.json)；内容最小化为 2 B manifest。
  writeFileSync(join(fixture, "package.json"), "{}", "utf8");
  mkdirSync(join(fixture, "lib"), { recursive: true });
  writeFileSync(join(fixture, "lib", "a.js"), "export const a = 1;\n", "utf8");
  writeFileSync(join(fixture, "lib", "b.json"), '{"ok":true}\n', "utf8");

  // 本地忽略目录：非法 JSON 与语法错误都不能影响校验结果。
  mkdirSync(join(fixture, "docs", "examples"), { recursive: true });
  writeFileSync(join(fixture, "docs", "examples", "bad.json"), "{not json", "utf8");
  mkdirSync(join(fixture, ".cache"), { recursive: true });
  writeFileSync(join(fixture, ".cache", "bad.js"), "function ( {", "utf8");

  const pass = spawnSync(process.execPath, [fixtureScript], { encoding: "utf8", timeout: 8000 });
  assert.equal(pass.status, 0, pass.stderr || pass.stdout);
  assert.match(pass.stdout, /^check OK: 4 files \(2 B manifest\)\s*$/m);

  // 真实仓库文件出现非法 JSON 时必须失败。
  writeFileSync(join(fixture, "lib", "bad.json"), "{broken", "utf8");
  const fail = spawnSync(process.execPath, [fixtureScript], { encoding: "utf8", timeout: 8000 });
  assert.equal(fail.status, 1);
  assert.match(fail.stderr + fail.stdout, /JSON FAIL: lib[\\/]bad\.json/);
});
