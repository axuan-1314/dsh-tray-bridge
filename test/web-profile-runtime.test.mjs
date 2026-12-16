// test/web-profile-runtime.test.mjs —— 官方 install 命令构造/执行、探测、web 服务检测与停止、状态文件快照恢复。

import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import {
  buildDshCliCommand,
  captureWebServiceStateFile,
  detectRunningWebService,
  restoreWebServiceStateFile,
  runOfficialInstall,
  runProbe,
  stopWebService,
} from "../lib/web-profile-compat/runtime.js";
function tempDir() {
  return mkdtempSync(join(tmpdir(), "dsh-web-compat-runtime-"));
}

function writeJson(path, value) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function unpackedInstall(root) {
  const installRoot = join(root, "install");
  const bin = join(installRoot, "resources", "app", "dsh", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
  mkdirSync(join(bin, ".."), { recursive: true });
  writeFileSync(bin, "// cli\n");
  return { installRoot, bin };
}

class FakeChild extends EventEmitter {
  constructor(pid = 4321) {
    super();
    this.pid = pid;
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.killCalls = [];
  }

  kill(signal) {
    this.killCalls.push(signal ?? "SIGTERM");
    this.emit("exit", 0, signal ?? null);
  }
}

function fakeSpawnOf(child, onSpawn) {
  const calls = [];
  const spawn = (command, args, options) => {
    calls.push({ command, args, options });
    if (onSpawn) onSpawn(child, command, args, options);
    return child;
  };
  spawn.calls = calls;
  return spawn;
}

test("buildDshCliCommand：unpacked 无 exe 回退 node；有 exe 用 Electron-as-Node；packed 无 exe 报错", () => {
  const root = tempDir();
  try {
    const { installRoot, bin } = unpackedInstall(root);
    const nodeCmd = buildDshCliCommand({
      installRoot,
      dshHome: join(root, "home"),
      cliArgs: ["plugin", "--profile", "web", "install"],
      desktopExe: null,
      execPath: "node",
      baseEnv: { PATH: "x" },
    });
    assert.equal(nodeCmd.mode, "node");
    assert.equal(nodeCmd.command, "node");
    assert.deepEqual(nodeCmd.args, [bin, "plugin", "--profile", "web", "install"]);
    assert.equal(nodeCmd.env.DSH_HOME, join(root, "home"));

    // 放一个桌面 exe → 使用 <exe> --expose-internals <cli> ... + ELECTRON_RUN_AS_NODE
    const exe = join(installRoot, "DeepSeek Harness.exe");
    writeFileSync(exe, "");
    const exeCmd = buildDshCliCommand({
      installRoot,
      dshHome: join(root, "home"),
      cliArgs: ["plugin", "--profile", "web", "install"],
      baseEnv: {},
    });
    assert.equal(exeCmd.mode, "desktop-exe");
    assert.equal(exeCmd.command, exe);
    assert.deepEqual(exeCmd.args, ["--expose-internals", bin, "plugin", "--profile", "web", "install"]);
    assert.equal(exeCmd.env.ELECTRON_RUN_AS_NODE, "1");

    // packed：app.asar 存在但只有 unpacked 残留 → resolveDshCli 返回 asar 内路径；无 exe 必须拒绝
    rmSync(exe);
    writeFileSync(join(installRoot, "resources", "app.asar"), "stub");
    assert.throws(
      () => buildDshCliCommand({ installRoot, dshHome: join(root, "home"), cliArgs: ["x"], desktopExe: null }),
      /packed（app\.asar）布局.*找不到桌面端 exe/,
    );
    writeFileSync(exe, "");
    const packedCmd = buildDshCliCommand({ installRoot, dshHome: join(root, "home"), cliArgs: ["x"], baseEnv: {} });
    assert.equal(packedCmd.cli.endsWith("app.asar/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js") || packedCmd.cli.includes("app.asar"), true);

    // 完全找不到 CLI → 抛错
    const empty = tempDir();
    try {
      mkdirSync(join(empty, "resources", "app"), { recursive: true });
      assert.throws(
        () => buildDshCliCommand({ installRoot: empty, dshHome: join(root, "home"), cliArgs: ["x"], desktopExe: null }),
        /找不到 DSH CLI/,
      );
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runOfficialInstall：命令/参数/环境/输出捕获、非零退出透传、超时杀进程、spawn 失败包装错误", async () => {
  const root = tempDir();
  try {
    const { installRoot } = unpackedInstall(root);
    const dshHome = join(root, "home");
    const webProfileDir = join(dshHome, "profiles", "web");
    mkdirSync(webProfileDir, { recursive: true });

    const child = new FakeChild();
    const spawn = fakeSpawnOf(child, (c) => {
      process.nextTick(() => {
        c.stdout.write("stdout line\n");
        c.stderr.write("stderr line\n");
        c.emit("close", 0, null);
      });
    });
    const result = await runOfficialInstall({
      installRoot,
      dshHome,
      webProfile: "web",
      desktopExe: null,
      execPath: "node",
      baseEnv: {},
      spawn,
      platform: "linux",
    });
    assert.equal(result.code, 0);
    assert.equal(result.timedOut, false);
    assert.match(result.stdout, /stdout line/);
    assert.match(result.stderr, /stderr line/);
    assert.equal(result.args[0].endsWith("bin.js"), true);
    assert.deepEqual(result.args.slice(1), ["plugin", "--profile", "web", "install"]);
    assert.equal(spawn.calls[0].options.cwd, webProfileDir);
    assert.equal(spawn.calls[0].options.env.DSH_HOME, dshHome);

    // 非零退出透传
    const failChild = new FakeChild();
    const failSpawn = fakeSpawnOf(failChild, (c) => {
      process.nextTick(() => c.emit("close", 1, null));
    });
    const failed = await runOfficialInstall({
      installRoot, dshHome, desktopExe: null, execPath: "node", baseEnv: {}, spawn: failSpawn, platform: "linux",
    });
    assert.equal(failed.code, 1);
    assert.equal(failed.timedOut, false);

    // 超时：kill 被调用并标记 timedOut
    const hangChild = new FakeChild();
    hangChild.kill = function kill(signal) {
      this.killCalls.push(signal ?? "SIGKILL");
      this.emit("close", null, this.killCalls.at(-1) ?? null);
    };
    const hangSpawn = fakeSpawnOf(hangChild);
    const timedOut = await runOfficialInstall({
      installRoot, dshHome, desktopExe: null, execPath: "node", baseEnv: {}, spawn: hangSpawn, platform: "linux", timeoutMs: 15,
    });
    assert.equal(timedOut.timedOut, true);
    assert.equal(hangChild.killCalls.length > 0, true);

    // spawn 抛错 → code="install-spawn-failed"
    await assert.rejects(
      () => runOfficialInstall({
        installRoot, dshHome, desktopExe: null, execPath: "node", baseEnv: {},
        spawn: () => { throw new Error("spawn EACCES"); },
        platform: "linux",
      }),
      (error) => error.code === "install-spawn-failed" && /spawn EACCES/.test(error.message),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("detectRunningWebService：state/supervisor 任一 pid 存活即运行中，否则未运行", () => {
  const home = tempDir();
  try {
    assert.deepEqual(detectRunningWebService({ dshHome: home }), {
      running: false, source: null, pid: null, origin: null,
    });
    const trayDir = join(home, "tray-bridge");
    mkdirSync(trayDir, { recursive: true });
    writeFileSync(
      join(trayDir, "web-service.json"),
      JSON.stringify({ origin: "http://127.0.0.1:3080", entryUrl: "http://127.0.0.1:3080/?token=t", pid: 111 }),
    );
    writeFileSync(join(trayDir, "web-service-supervisor.json"), JSON.stringify({ version: 1, pid: 222, origin: "http://127.0.0.1:3080" }));

    const stateAlive = detectRunningWebService({ dshHome: home, isPidAlive: (pid) => pid === 111 });
    assert.deepEqual(stateAlive, { running: true, source: "web-service-state", pid: 111, origin: "http://127.0.0.1:3080" });
    const supervisorAlive = detectRunningWebService({ dshHome: home, isPidAlive: (pid) => pid === 222 });
    assert.deepEqual(supervisorAlive, { running: true, source: "supervisor", pid: 222, origin: "http://127.0.0.1:3080" });
    assert.equal(detectRunningWebService({ dshHome: home, isPidAlive: () => false }).running, false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("stopWebService：只杀 web 服务 pid 并清状态文件；杀不掉报 stop-service-failed", async () => {
  const home = tempDir();
  try {
    const trayDir = join(home, "tray-bridge");
    mkdirSync(trayDir, { recursive: true });
    writeFileSync(
      join(trayDir, "web-service.json"),
      JSON.stringify({ origin: "http://127.0.0.1:3080", entryUrl: "http://127.0.0.1:3080/?token=t", pid: 111 }),
    );
    writeFileSync(join(trayDir, "web-service-supervisor.json"), JSON.stringify({ version: 1, pid: 222, origin: "http://127.0.0.1:3080" }));
    writeFileSync(join(trayDir, "web-service-stop.json"), "{}");

    const alive = new Set([111, 222]);
    const killed = [];
    const result = await stopWebService({
      dshHome: home,
      isPidAlive: (pid) => alive.has(pid),
      killPid: (pid) => {
        killed.push(pid);
        alive.delete(pid);
      },
      wait: async () => {},
      timeoutMs: 100,
    });
    assert.deepEqual(killed, [222, 111], "先杀 supervisor 再杀宿主 pid");
    assert.deepEqual(result, { stopped: true, pids: [222, 111] });
    assert.equal(existsSync(join(trayDir, "web-service.json")), false);
    assert.equal(existsSync(join(trayDir, "web-service-supervisor.json")), false);
    assert.equal(existsSync(join(trayDir, "web-service-stop.json")), false);

    // 没有运行中的服务：stopped=false，状态文件仍被清理
    const none = await stopWebService({ dshHome: home, isPidAlive: () => false, killPid: () => {}, wait: async () => {} });
    assert.deepEqual(none, { stopped: false, pids: [] });

    // 杀不掉 → 抛 stop-service-failed，不删除状态文件
    writeFileSync(join(trayDir, "web-service-supervisor.json"), JSON.stringify({ version: 1, pid: 333, origin: "http://127.0.0.1:3080" }));
    let now = 0;
    await assert.rejects(
      () => stopWebService({
        dshHome: home,
        isPidAlive: (pid) => pid === 333,
        killPid: () => {},
        wait: async () => { now += 1; },
        timeoutMs: 1,
      }),
      (error) => error.code === "stop-service-failed" && /333/.test(error.message),
    );
    assert.equal(existsSync(join(trayDir, "web-service-supervisor.json")), true);
    void now;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("web-service.json 探测快照/恢复：原本存在则还原字节，原本不存在则删除探测写入", () => {
  const home = tempDir();
  try {
    const statePath = join(home, "tray-bridge", "web-service.json");
    const absent = captureWebServiceStateFile(home);
    assert.deepEqual({ path: absent.path, existed: absent.existed }, { path: statePath, existed: false });
    mkdirSync(join(home, "tray-bridge"), { recursive: true });
    writeFileSync(statePath, "written-by-probe");
    restoreWebServiceStateFile(absent);
    assert.equal(existsSync(statePath), false);

    writeFileSync(statePath, '{"original":true}\n');
    const present = captureWebServiceStateFile(home);
    assert.equal(present.existed, true);
    writeFileSync(statePath, "changed");
    restoreWebServiceStateFile(present);
    assert.equal(readFileSync(statePath, "utf8"), '{"original":true}\n');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("runProbe：就绪且日志干净=成功；点名失败返回 failures；超时/提前退出为基础设施失败", async () => {
  const root = tempDir();
  try {
    const { installRoot } = unpackedInstall(root);
    const dshHome = join(root, "home");
    const base = {
      installRoot,
      dshHome,
      webProfile: "web",
      desktopExe: null,
      execPath: "node",
      baseEnv: {},
      platform: "linux",
      pickPort: async () => 41234,
      wait: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 1))),
      readyGraceMs: 5,
      exitGraceMs: 5,
    };

    // 成功
    const okChild = new FakeChild();
    okChild.kill = function kill() { this.killed = true; };
    const okSpawn = fakeSpawnOf(okChild, (c) => {
      process.nextTick(() => c.stdout.write("dsh: web ready-ish\n"));
    });
    const okResult = await runProbe({
      ...base,
      spawn: okSpawn,
      probeHttp: async (url) => url === "http://127.0.0.1:41234/",
      timeoutMs: 500,
    });
    assert.equal(okResult.ok, true);
    assert.equal(okResult.ready, true);
    assert.deepEqual(okResult.failures, []);
    assert.equal(okResult.port, 41234);
    assert.equal(okChild.killed, true, "探测结束必须终止临时宿主");
    const spawnCall = okSpawn.calls[0];
    assert.deepEqual(spawnCall.args.slice(1), ["--profile", "web", "--no-open", "--host", "127.0.0.1", "--port", "41234"]);
    assert.equal(spawnCall.options.env.DSH_HOME, dshHome);
    assert.equal(spawnCall.options.env.DSH_TELEMETRY_DISABLED, "1");

    // 日志点名失败 bundle：ready 但 failures 非空 → ok=false
    const badChild = new FakeChild();
    badChild.kill = function kill() { this.killed = true; };
    const badSpawn = fakeSpawnOf(badChild, (c) => {
      process.nextTick(() => {
        c.stderr.write('open http://127.0.0.1:3081/?token=supersecret\n');
        c.stderr.write('dsh: skipping profile bundle "demo-broken": boom\n');
      });
    });
    const badResult = await runProbe({ ...base, spawn: badSpawn, probeHttp: async () => true, timeoutMs: 500 });
    assert.equal(badResult.ok, false);
    assert.equal(badResult.ready, true);
    assert.deepEqual(badResult.failures, ["demo-broken"]);
    assert.match(badResult.error, /点名失败 bundle：demo-broken/);
    assert.match(badResult.logTail, /token=\*\*\*/);
    assert.equal(badResult.logTail.includes("supersecret"), false);

    // 超时：宿主没就绪，不产生 failures
    const hangChild = new FakeChild();
    hangChild.kill = function kill() { this.killed = true; };
    const hangSpawn = fakeSpawnOf(hangChild);
    const timeoutResult = await runProbe({ ...base, spawn: hangSpawn, probeHttp: async () => false, timeoutMs: 20 });
    assert.equal(timeoutResult.ok, false);
    assert.equal(timeoutResult.ready, false);
    assert.equal(timeoutResult.timedOut, true);
    assert.deepEqual(timeoutResult.failures, []);
    assert.match(timeoutResult.error, /超时/);
    assert.equal(hangChild.killed, true);

    // 提前退出：基础设施失败
    const exitChild = new FakeChild();
    const exitSpawn = fakeSpawnOf(exitChild, (c) => {
      process.nextTick(() => {
        c.stderr.write("Error: listen EADDRINUSE\n");
        c.emit("exit", 1, null);
      });
    });
    const exitResult = await runProbe({ ...base, spawn: exitSpawn, probeHttp: async () => false, timeoutMs: 500 });
    assert.equal(exitResult.ok, false);
    assert.equal(exitResult.ready, false);
    assert.equal(exitResult.exitCode, 1);
    assert.deepEqual(exitResult.failures, []);
    assert.match(exitResult.error, /提前退出（code 1）/);

    // spawn 抛错
    const spawnError = await runProbe({
      ...base,
      spawn: () => { throw new Error("ENOENT exe"); },
      probeHttp: async () => false,
      timeoutMs: 100,
    });
    assert.equal(spawnError.ok, false);
    assert.match(spawnError.error, /无法启动探测宿主：ENOENT exe/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runProbe：找不到 CLI / 端口分配失败时返回失败且不隔离插件", async () => {
  const root = tempDir();
  try {
    mkdirSync(join(root, "install", "resources", "app"), { recursive: true });
    const noCli = await runProbe({
      installRoot: join(root, "install"),
      dshHome: join(root, "home"),
      desktopExe: null,
      execPath: "node",
      baseEnv: {},
      pickPort: async () => 4000,
      probeHttp: async () => false,
      wait: async () => {},
      timeoutMs: 50,
    });
    assert.equal(noCli.ok, false);
    assert.match(noCli.error, /找不到 DSH CLI/);

    const { installRoot } = unpackedInstall(root);
    const noPort = await runProbe({
      installRoot,
      dshHome: join(root, "home"),
      desktopExe: null,
      execPath: "node",
      baseEnv: {},
      pickPort: async () => { throw new Error("no port"); },
      probeHttp: async () => false,
      wait: async () => {},
      timeoutMs: 50,
    });
    assert.equal(noPort.ok, false);
    assert.match(noPort.error, /无法分配探测端口：no port/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
