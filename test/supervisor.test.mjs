import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createLog, loadConfig } from "../service/supervisor.mjs";

const supervisorPath = fileURLToPath(new URL("../service/supervisor.mjs", import.meta.url));
const LOG_MAX_BYTES = 256 * 1024;

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "dtb-supervisor-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2), "utf8");
  return path;
}

function validConfig(dir, overrides = {}) {
  return {
    dshHome: join(dir, "dsh-home"),
    installRoot: join(dir, "install"),
    cwd: dir,
    host: "127.0.0.1",
    port: 3080,
    ...overrides,
  };
}

function runSupervisor(args, dshHome) {
  return spawnSync(process.execPath, [supervisorPath, ...args], {
    env: { ...process.env, DSH_HOME: dshHome },
    encoding: "utf8",
    timeout: 8000,
  });
}

test("loadConfig：合法配置返回对象；缺 --config / 缺字段 / 相对路径 / 非法 port / 非 loopback 均抛错", (t) => {
  const dir = makeTempDir(t);
  const config = validConfig(dir);
  const configPath = writeJson(join(dir, "config.json"), config);
  assert.deepEqual(loadConfig(["--config", configPath]), config);

  assert.throws(() => loadConfig([]), /usage: node service\/supervisor\.mjs/);

  for (const key of ["dshHome", "installRoot", "cwd", "host"]) {
    const missing = validConfig(dir);
    delete missing[key];
    const missingPath = writeJson(join(dir, `missing-${key}.json`), missing);
    assert.throws(() => loadConfig(["--config", missingPath]), new RegExp(`config\\.${key} missing`), `缺 ${key}`);
  }

  for (const key of ["dshHome", "installRoot", "cwd"]) {
    const relative = validConfig(dir, { [key]: "relative/dir" });
    const relativePath = writeJson(join(dir, `relative-${key}.json`), relative);
    assert.throws(
      () => loadConfig(["--config", relativePath]),
      new RegExp(`config\\.${key} must be absolute`),
      `相对 ${key}`,
    );
  }

  for (const port of [0, 65536, 3.5, "3080", -1]) {
    const badPort = validConfig(dir, { port });
    const badPortPath = writeJson(join(dir, `port-${String(port)}.json`), badPort);
    assert.throws(() => loadConfig(["--config", badPortPath]), /config\.port invalid/, `port=${String(port)}`);
  }

  for (const host of ["0.0.0.0", "192.168.1.5", "example.com"]) {
    const badHost = validConfig(dir, { host });
    const badHostPath = writeJson(join(dir, `host-${host}.json`), badHost);
    assert.throws(
      () => loadConfig(["--config", badHostPath]),
      /config\.host must be a loopback literal/,
      `host=${host}`,
    );
  }
});

test("createLog：token 打码不落盘；超过 256KiB 截断且文件大小受控", (t) => {
  const dir = makeTempDir(t);
  const logPath = join(dir, "web-service.log");
  const log = createLog(logPath);

  log.info("entry http://127.0.0.1:3080/?token=secret&x=1");
  log.warn("retry http://127.0.0.1:3080/?access_token=abc&ok=1");
  const text = readFileSync(logPath, "utf8");
  const lines = text.trimEnd().split("\n");
  assert.equal(lines.length, 2);
  assert.match(lines[0], /\[info\].*\?token=\*\*\*&x=1$/);
  assert.match(lines[1], /\[warn\].*\?access_token=\*\*\*&ok=1$/);
  assert.equal(text.includes("secret"), false, "token 原值不落盘");
  assert.equal(text.includes("access_token=abc"), false, "access_token 原值不落盘");

  writeFileSync(logPath, "x".repeat(LOG_MAX_BYTES + 4096), "utf8");
  log.info("after truncation");
  const truncated = readFileSync(logPath, "utf8");
  assert.ok(truncated.startsWith("-- log truncated --\n"), "截断头部标记");
  assert.match(truncated, /after truncation/);
  const size = statSync(logPath).size;
  assert.ok(size < LOG_MAX_BYTES, `截断后应小于 256KiB，实际 ${size}`);
  assert.ok(size < 140 * 1024, `截断后保留约一半，实际 ${size}`);

  // 日志目录不可写也不能拖垮 launcher。
  const brokenLog = createLog(join(dir, "missing-dir", "web-service.log"));
  assert.doesNotThrow(() => brokenLog.error("never throws"));
});

test("CLI：缺 --config 退出码 1，stderr 含用法，DSH_HOME 日志含 startup failed", (t) => {
  const dir = makeTempDir(t);
  const result = runSupervisor([], dir);
  assert.equal(result.error, undefined, String(result.error));
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /usage: node service\/supervisor\.mjs/);
  const logPath = join(dir, "tray-bridge", "web-service.log");
  assert.equal(existsSync(logPath), true, "启动期错误也要落盘");
  const logText = readFileSync(logPath, "utf8");
  assert.match(logText, /startup failed/);
  assert.match(logText, /usage: node service\/supervisor\.mjs/);
});

test("CLI：已有存活 supervisor 时退出码 0，日志记录且不覆盖 pid 文件", (t) => {
  const dir = makeTempDir(t);
  const config = validConfig(dir);
  const configPath = writeJson(join(dir, "config.json"), config);
  const storageDir = join(config.dshHome, "tray-bridge");
  const supervisorFile = join(storageDir, "web-service-supervisor.json");
  const existing = {
    version: 1,
    pid: process.pid,
    startedAt: "2026-01-01T00:00:00.000Z",
    dshHome: config.dshHome,
    origin: "http://127.0.0.1:3080",
  };
  writeJson(supervisorFile, existing);

  const result = runSupervisor(["--config", configPath], dir);
  assert.equal(result.error, undefined, String(result.error));
  assert.equal(result.status, 0, result.stderr);
  const logText = readFileSync(join(storageDir, "web-service.log"), "utf8");
  assert.match(logText, /another web launcher is already running/);
  assert.deepEqual(JSON.parse(readFileSync(supervisorFile, "utf8")), existing, "原 supervisor.json 未被覆盖/删除");
});

test("CLI：合法 config 但 installRoot 无 exe 时退出码 1，清理 supervisor.json，日志含 cannot locate DSH install", (t) => {
  const dir = makeTempDir(t);
  const config = validConfig(dir);
  mkdirSync(config.installRoot, { recursive: true });
  const configPath = writeJson(join(dir, "config.json"), config);
  const storageDir = join(config.dshHome, "tray-bridge");
  const supervisorFile = join(storageDir, "web-service-supervisor.json");

  const result = runSupervisor(["--config", configPath], dir);
  assert.equal(result.error, undefined, String(result.error));
  assert.equal(result.status, 1, result.stderr);
  const logText = readFileSync(join(storageDir, "web-service.log"), "utf8");
  assert.match(logText, /cannot locate DSH install/);
  assert.equal(existsSync(supervisorFile), false, "自己写入的 web-service-supervisor.json 已清理");
});
