// test/cli-entry.test.mjs —— CLI 入口守卫：realpath 匹配（link/junction 安装）与端到端直接运行。

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { isDirectRun } from "../lib/cli-entry.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const isWindows = process.platform === "win32";

test("isDirectRun：同路径 true；argv1 为空或指向别的文件 false", () => {
  assert.equal(isDirectRun(import.meta.url, fileURLToPath(import.meta.url)), true);
  const other = fileURLToPath(new URL("../lib/cli-entry.js", import.meta.url));
  assert.equal(isDirectRun(import.meta.url, other), false);
  assert.equal(isDirectRun(other, ""), false);
  assert.equal(isDirectRun(other, undefined), false);
});

test("isDirectRun：realpath 失败（不存在路径 / 非法 moduleUrl）不抛，返回 false", () => {
  const missing = join(tmpdir(), `dsh-cli-entry-missing-${process.pid}-${Date.now()}.mjs`);
  assert.equal(existsSync(missing), false);
  assert.equal(isDirectRun(import.meta.url, missing), false);
  assert.doesNotThrow(() => isDirectRun("not a file url", missing));
  assert.equal(isDirectRun("not a file url", missing), false);
});

test(
  "isDirectRun：moduleUrl 用 realpath 的 file URL、argv1 用临时 junction 路径时 true",
  { skip: !isWindows },
  () => {
    const base = mkdtempSync(join(tmpdir(), "dsh-cli-entry-link-"));
    const targetDir = join(base, "target");
    const targetFile = join(targetDir, "entry.mjs");
    const linkPath = join(base, "linked-target");
    let linked = false;
    try {
      mkdirSync(targetDir);
      writeFileSync(targetFile, "// entry\n", "utf8");
      symlinkSync(targetDir, linkPath, "junction");
      linked = true;
      const moduleUrl = pathToFileURL(targetFile).href;
      assert.equal(isDirectRun(moduleUrl, join(linkPath, "entry.mjs")), true);

      rmdirSync(linkPath);
      linked = false;
      assert.equal(existsSync(linkPath), false, "junction 已删除");
      assert.equal(existsSync(targetFile), true, "只删链接，目标目录文件仍在");
      assert.equal(readFileSync(targetFile, "utf8"), "// entry\n");
    } finally {
      if (linked) rmdirSync(linkPath);
      rmSync(base, { recursive: true, force: true });
    }
  },
);

test(
  "端到端：通过 junction 路径运行四个 CLI 入口均按直接运行执行",
  { skip: !isWindows },
  () => {
    const base = mkdtempSync(join(tmpdir(), "dsh-cli-entry-e2e-"));
    const linkPath = join(base, "linked-repo");
    const dshHome = join(base, "dsh-home");
    let linked = false;
    try {
      mkdirSync(dshHome);
      symlinkSync(repoRoot, linkPath, "junction");
      linked = true;
      const env = { ...process.env, DSH_HOME: dshHome };
      const run = (script, args = []) =>
        spawnSync(process.execPath, [join(linkPath, ...script.split("/")), ...args], {
          env,
          encoding: "utf8",
          timeout: 15000,
          windowsHide: true,
        });

      const status = run("scripts/web-service.mjs", ["status"]);
      assert.equal(status.error, undefined, String(status.error));
      assert.equal(status.status, 0, `stderr: ${status.stderr}`);
      assert.match(status.stdout, /未安装/);

      const help = run("scripts/web-profile-compat.mjs", ["--help"]);
      assert.equal(help.error, undefined, String(help.error));
      assert.equal(help.status, 0, `stderr: ${help.stderr}`);
      assert.match(help.stdout, /用法：node scripts\/web-profile-compat\.mjs/);

      const supervisor = run("service/supervisor.mjs");
      assert.equal(supervisor.error, undefined, String(supervisor.error));
      assert.equal(supervisor.status, 1, `stderr: ${supervisor.stderr}`);
      assert.match(`${supervisor.stdout}\n${supervisor.stderr}`, /usage: node service\/supervisor\.mjs/);
      assert.equal(existsSync(join(dshHome, "tray-bridge", "web-service.log")), true, "日志落在临时 DSH_HOME");

      const helper = run("lib/helper.js");
      assert.equal(helper.error, undefined, String(helper.error));
      assert.equal(helper.status, 1);
      assert.equal(existsSync(join(dshHome, "tray-bridge", "journal.json")), false, "invalid 请求不写 journal");
    } finally {
      if (linked) {
        rmdirSync(linkPath);
        linked = false;
        assert.equal(existsSync(join(repoRoot, "package.json")), true, "删除 junction 后仓库仍完好");
      }
      rmSync(base, { recursive: true, force: true });
    }
  },
);
