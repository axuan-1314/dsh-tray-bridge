// test/web-profile-runtime.test.mjs —— 官方 install 命令构造/执行、探测、web 服务检测与停止、状态文件快照恢复。

import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";

import {
  buildDshCliCommand,
  captureWebServiceStateFile,
  detectRunningWebService,
  resolveDshPluginCli,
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
  const app = join(installRoot, "resources", "app");
  const bin = join(app, "dsh", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
  mkdirSync(join(bin, ".."), { recursive: true });
  writeFileSync(bin, "// cli\n");
  const hostCli = join(app, "dsh", "node_modules", "@deepseek-ai", "dsh-desktop-host", "lib", "cli.js");
  mkdirSync(join(hostCli, ".."), { recursive: true });
  writeFileSync(hostCli, "// desktop cli shim\n");
  return { installRoot, bin, hostCli };
}

function writeAsar(asarPath, files) {
  const tree = { files: {} };
  const contents = [];
  let offset = 0;
  for (const [relPath, data] of Object.entries(files)) {
    const parts = relPath.split("/");
    let node = tree;
    for (const part of parts.slice(0, -1)) {
      node.files[part] ??= { files: {} };
      node = node.files[part];
    }
    const buffer = Buffer.from(data, "utf8");
    node.files[parts.at(-1)] = { size: buffer.length, offset: String(offset) };
    contents.push(buffer);
    offset += buffer.length;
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
  mkdirSync(dirname(asarPath), { recursive: true });
  writeFileSync(asarPath, Buffer.concat([outer, header, ...contents]));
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

test("buildDshCliCommand：plugin 命令优先桌面 CLI shim（内置 pnpm），缺失回退 dsh/lib/bin.js；探测仍用 bin.js；packed 读 asar", () => {
  const root = tempDir();
  try {
    const { installRoot, bin, hostCli } = unpackedInstall(root);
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
    assert.equal(nodeCmd.cli, hostCli);
    assert.deepEqual(nodeCmd.args, [hostCli, "plugin", "--profile", "web", "install"]);
    assert.equal(nodeCmd.env.DSH_HOME, join(root, "home"));

    // 非 plugin（web 宿主探测/启动）沿用 dsh/lib/bin.js
    const probeCmd = buildDshCliCommand({
      installRoot,
      dshHome: join(root, "home"),
      cliArgs: ["--profile", "web", "--no-open"],
      desktopExe: null,
      execPath: "node",
      baseEnv: {},
    });
    assert.equal(probeCmd.cli, bin);
    assert.deepEqual(probeCmd.args, [bin, "--profile", "web", "--no-open"]);

    // 放一个桌面 exe → 使用 <exe> --expose-internals <桌面 CLI shim> ... + ELECTRON_RUN_AS_NODE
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
    assert.deepEqual(exeCmd.args, ["--expose-internals", hostCli, "plugin", "--profile", "web", "install"]);
    assert.equal(exeCmd.env.ELECTRON_RUN_AS_NODE, "1");

    // 缺失桌面 CLI shim → plugin 回退 dsh/lib/bin.js（要求 PATH 有 pnpm）
    rmSync(hostCli);
    const fallbackCmd = buildDshCliCommand({
      installRoot,
      dshHome: join(root, "home"),
      cliArgs: ["plugin", "--profile", "web", "install"],
      desktopExe: null,
      execPath: "node",
      baseEnv: {},
    });
    assert.equal(fallbackCmd.cli, bin);
    assert.deepEqual(fallbackCmd.args, [bin, "plugin", "--profile", "web", "install"]);
    mkdirSync(dirname(hostCli), { recursive: true });
    writeFileSync(hostCli, "// desktop cli shim\n");

    // packed：app.asar 内存在 dsh-desktop-host/lib/cli.js → plugin 用 asar 内 shim；unpacked 残留被忽略
    const asarPath = join(installRoot, "resources", "app.asar");
    writeAsar(asarPath, {
      "dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js": "// packed host cli\n",
      "dsh/node_modules/@deepseek-ai/dsh/lib/bin.js": "// packed bin\n",
    });
    const packedHostCli = join(asarPath, "dsh", "node_modules", "@deepseek-ai", "dsh-desktop-host", "lib", "cli.js");
    assert.equal(resolveDshPluginCli(installRoot), packedHostCli);
    const packedCmd = buildDshCliCommand({
      installRoot,
      dshHome: join(root, "home"),
      cliArgs: ["plugin", "--profile", "web", "install"],
      baseEnv: {},
    });
    assert.equal(packedCmd.cli, packedHostCli);
    assert.deepEqual(packedCmd.args, ["--expose-internals", packedHostCli, "plugin", "--profile", "web", "install"]);

    // packed 且 asar 内没有桌面 CLI shim → resolveDshPluginCli 返回 null（不回退陈旧 unpacked），plugin 回退 asar 内 bin.js
    rmSync(asarPath);
    writeAsar(asarPath, { "dsh/node_modules/@deepseek-ai/dsh/lib/bin.js": "// packed bin\n" });
    assert.equal(resolveDshPluginCli(installRoot), null);
    const packedFallback = buildDshCliCommand({
      installRoot,
      dshHome: join(root, "home"),
      cliArgs: ["plugin", "--profile", "web", "install"],
      baseEnv: {},
    });
    assert.equal(packedFallback.mode, "desktop-exe");
    assert.match(packedFallback.cli.replace(/\\/g, "/"), /app\.asar\/dsh\/node_modules\/@deepseek-ai\/dsh\/lib\/bin\.js$/);
    assert.deepEqual(packedFallback.args.slice(0, 2), ["--expose-internals", packedFallback.cli]);

    // packed 无 exe 必须拒绝（桌面 exe 已在前面被删掉/重新创建控制）
    rmSync(exe);
    assert.throws(
      () => buildDshCliCommand({ installRoot, dshHome: join(root, "home"), cliArgs: ["plugin", "--profile", "web", "install"], desktopExe: null }),
      /packed（app\.asar）布局.*找不到桌面端 exe/,
    );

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
  // 超时用例依赖 unref 的定时器触发，而假子进程没有真实句柄；保活事件循环，避免 Node 22 测试运行器提前判定未决 Promise。
  const keepAlive = setInterval(() => {}, 1000);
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
    assert.match(result.args[0].replace(/\\/g, "/"), /dsh-desktop-host\/lib\/cli\.js$/);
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

    // 超时后进程对 kill 无反应（不 emit close）→ 兜底在 killGraceMs 内强制 settle，不永久挂起
    const stuck = new FakeChild();
    stuck.kill = function kill() {
      this.killCalls.push("noop");
    };
    const stuckResult = await runOfficialInstall({
      installRoot, dshHome, desktopExe: null, execPath: "node", baseEnv: {},
      spawn: fakeSpawnOf(stuck),
      platform: "linux",
      timeoutMs: 10,
      killGraceMs: 10,
    });
    assert.equal(stuckResult.timedOut, true);
    assert.equal(stuckResult.abandoned, true);
    assert.equal(stuckResult.code, null);
  } finally {
    clearInterval(keepAlive);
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

    const verified = [];
    const stateAlive = detectRunningWebService({
      dshHome: home,
      isPidAlive: (pid) => pid === 111,
      verifyProcess: (pid, marker) => {
        verified.push([pid, marker]);
        return true;
      },
    });
    assert.deepEqual(stateAlive, { running: true, source: "web-service-state", pid: 111, origin: "http://127.0.0.1:3080" });
    assert.deepEqual(verified, [[111, "--profile web"]]);
    const supervisorAlive = detectRunningWebService({
      dshHome: home,
      isPidAlive: (pid) => pid === 222,
      verifyProcess: (pid, marker) => {
        verified.push([pid, marker]);
        return true;
      },
    });
    assert.deepEqual(supervisorAlive, { running: true, source: "supervisor", pid: 222, origin: "http://127.0.0.1:3080" });
    assert.deepEqual(verified.at(-1), [222, "supervisor.mjs"]);

    // PID 存活但身份不匹配（PID 被复用）→ 不判运行中
    assert.equal(
      detectRunningWebService({ dshHome: home, isPidAlive: () => true, verifyProcess: () => false }).running,
      false,
    );
    // 身份查询不可用（null，例如 PowerShell 不可用）→ 保守按运行中处理，避免并发改配置
    const unverifiable = detectRunningWebService({
      dshHome: home,
      isPidAlive: (pid) => pid === 111,
      verifyProcess: () => null,
    });
    assert.equal(unverifiable.running, true);
    assert.equal(unverifiable.pid, 111);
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
    const verifiedMarkers = [];
    const result = await stopWebService({
      dshHome: home,
      isPidAlive: (pid) => alive.has(pid),
      verifyProcess: (pid, marker) => {
        verifiedMarkers.push([pid, marker]);
        return true;
      },
      killPid: (pid) => {
        killed.push(pid);
        alive.delete(pid);
      },
      wait: async () => {},
      timeoutMs: 100,
    });
    assert.deepEqual(verifiedMarkers, [[222, "supervisor.mjs"], [111, "--profile web"]]);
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
        verifyProcess: () => true,
        killPid: () => {},
        wait: async () => { now += 1; },
        timeoutMs: 1,
      }),
      (error) => error.code === "stop-service-failed" && /333/.test(error.message),
    );
    assert.equal(existsSync(join(trayDir, "web-service-supervisor.json")), true);
    void now;

    // PID 复用（身份不匹配 false）：不杀任何进程，按陈旧状态清理文件
    const staleKills = [];
    const stale = await stopWebService({
      dshHome: home,
      isPidAlive: (pid) => pid === 333,
      verifyProcess: () => false,
      killPid: (pid) => staleKills.push(pid),
      wait: async () => {},
      timeoutMs: 10,
    });
    assert.deepEqual(stale, { stopped: false, pids: [] });
    assert.deepEqual(staleKills, []);
    assert.equal(existsSync(join(trayDir, "web-service-supervisor.json")), false);

    // 身份查询不可用（null）：拒绝停服、不杀进程、保留状态文件
    writeFileSync(join(trayDir, "web-service-supervisor.json"), JSON.stringify({ version: 1, pid: 555, origin: "http://127.0.0.1:3080" }));
    const unverifiableKills = [];
    await assert.rejects(
      () => stopWebService({
        dshHome: home,
        isPidAlive: (pid) => pid === 555,
        verifyProcess: (pid, marker) => {
          assert.equal(pid, 555);
          assert.equal(marker, "supervisor.mjs");
          return null;
        },
        killPid: (pid) => unverifiableKills.push(pid),
        wait: async () => {},
        timeoutMs: 10,
      }),
      (error) => error.code === "stop-service-failed" && /无法校验网页版服务进程身份/.test(error.message) && /555/.test(error.message),
    );
    assert.deepEqual(unverifiableKills, []);
    assert.equal(existsSync(join(trayDir, "web-service-supervisor.json")), true);
    rmSync(join(trayDir, "web-service-supervisor.json"), { force: true });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("stopWebService：同 pid 双记录逐个候选按各自 marker 校验，再按 pid 聚合 verified/unverifiable/stale", async () => {
  const home = tempDir();
  try {
    const trayDir = join(home, "tray-bridge");
    const supervisorPath = join(trayDir, "web-service-supervisor.json");
    const statePath = join(trayDir, "web-service.json");
    const stopPath = join(trayDir, "web-service-stop.json");
    const writeFiles = (supervisorPid, statePid) => {
      mkdirSync(trayDir, { recursive: true });
      writeFileSync(supervisorPath, JSON.stringify({ version: 1, pid: supervisorPid, origin: "http://127.0.0.1:3080" }));
      writeFileSync(
        statePath,
        JSON.stringify({ origin: "http://127.0.0.1:3080", entryUrl: "http://127.0.0.1:3080/?token=t", pid: statePid }),
      );
      writeFileSync(stopPath, "{}");
    };
    const filesRemaining = () => ({
      supervisor: existsSync(supervisorPath),
      state: existsSync(statePath),
      stop: existsSync(stopPath),
    });
    const runStop = (alivePids, verifyProcess, timeoutMs = 10) => {
      const alive = new Set(alivePids);
      const verifiedMarkers = [];
      const killed = [];
      const promise = stopWebService({
        dshHome: home,
        isPidAlive: (pid) => alive.has(pid),
        verifyProcess: (pid, marker) => {
          verifiedMarkers.push([pid, marker]);
          return verifyProcess(pid, marker);
        },
        killPid: (pid) => {
          killed.push(pid);
          alive.delete(pid);
        },
        wait: async () => {},
        timeoutMs,
      });
      return { promise, verifiedMarkers, killed };
    };

    // 同 pid：supervisor marker=false（陈旧 supervisor.json）、host marker=true → 两次校验，杀一次并清理文件
    writeFiles(333, 333);
    {
      const { promise, verifiedMarkers, killed } = runStop([333], (_pid, marker) => marker !== "supervisor.mjs");
      const result = await promise;
      assert.deepEqual(verifiedMarkers, [[333, "supervisor.mjs"], [333, "--profile web"]], "同一 pid 也逐个候选按各自 marker 校验");
      assert.deepEqual(killed, [333], "聚合为 verified 后只杀一次");
      assert.deepEqual(result, { stopped: true, pids: [333] });
      assert.deepEqual(filesRemaining(), { supervisor: false, state: false, stop: false });
    }

    // 同 pid：true + null → 已 verified，不被第二个不可判定覆盖，仍杀一次且不抛
    writeFiles(333, 333);
    {
      const { promise, verifiedMarkers, killed } = runStop([333], (_pid, marker) => (marker === "supervisor.mjs" ? true : null));
      const result = await promise;
      assert.deepEqual(verifiedMarkers, [[333, "supervisor.mjs"], [333, "--profile web"]]);
      assert.deepEqual(killed, [333]);
      assert.deepEqual(result, { stopped: true, pids: [333] });
      assert.deepEqual(filesRemaining(), { supervisor: false, state: false, stop: false });
    }

    // 同 pid：false + null → unverifiable（不可判定优先于 stale）→ 抛错、不杀、文件保留
    writeFiles(333, 333);
    {
      const { promise, verifiedMarkers, killed } = runStop([333], (_pid, marker) => (marker === "supervisor.mjs" ? false : null));
      await assert.rejects(
        () => promise,
        (error) =>
          error.code === "stop-service-failed" &&
          /无法校验网页版服务进程身份/.test(error.message) &&
          /333/.test(error.message),
      );
      assert.deepEqual(verifiedMarkers, [[333, "supervisor.mjs"], [333, "--profile web"]]);
      assert.deepEqual(killed, []);
      assert.deepEqual(filesRemaining(), { supervisor: true, state: true, stop: true });
    }

    // 同 pid：false + 非布尔不可判定值（如 "unknown"）→ 同样按 unverifiable 处理
    writeFiles(333, 333);
    {
      const { promise, killed } = runStop([333], (_pid, marker) => (marker === "supervisor.mjs" ? false : "unknown"));
      await assert.rejects(() => promise, (error) => error.code === "stop-service-failed" && /333/.test(error.message));
      assert.deepEqual(killed, []);
      assert.deepEqual(filesRemaining(), { supervisor: true, state: true, stop: true });
    }

    // 不同 pid：一个 true + 另一个 null → 任一 pid 不可判定即抛错，不杀任何进程、保留所有文件
    writeFiles(222, 111);
    {
      const { promise, verifiedMarkers, killed } = runStop([111, 222], (pid) => (pid === 222 ? true : null));
      await assert.rejects(
        () => promise,
        (error) =>
          error.code === "stop-service-failed" &&
          /无法校验网页版服务进程身份/.test(error.message) &&
          /111/.test(error.message) &&
          !/222/.test(error.message),
      );
      assert.deepEqual(verifiedMarkers, [[222, "supervisor.mjs"], [111, "--profile web"]]);
      assert.deepEqual(killed, []);
      assert.deepEqual(filesRemaining(), { supervisor: true, state: true, stop: true });
    }

    // 全 false（PID 均被复用）→ 不杀，按陈旧状态清理文件，stopped=false
    writeFiles(333, 333);
    {
      const { promise, verifiedMarkers, killed } = runStop([333], () => false);
      const result = await promise;
      assert.deepEqual(verifiedMarkers, [[333, "supervisor.mjs"], [333, "--profile web"]]);
      assert.deepEqual(killed, []);
      assert.deepEqual(result, { stopped: false, pids: [] });
      assert.deepEqual(filesRemaining(), { supervisor: false, state: false, stop: false });
    }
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
    assert.deepEqual(okResult.disabledRows, []);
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
    assert.deepEqual(badResult.disabledRows, []);

    // DSH 0.4 行级兼容预检禁用日志：ready 但 disabledRows 非空 → ok=false，error 点名，failures 不被污染
    const disabledChild = new FakeChild();
    disabledChild.kill = function kill() { this.killed = true; };
    const disabledSpawn = fakeSpawnOf(disabledChild, (c) => {
      process.nextTick(() => {
        c.stderr.write(
          'dsh: disabling profile plugin row "demo-row": Plugin demo@1.0.0 is incompatible with dsh 0.4.0: requirements {"engines.dsh":">=0.5.0"}.\n',
        );
        c.stderr.write(
          "dsh: disabling profile plugin file:///C:/plugins/demo/index.js: its declared dsh requirements cannot be validated: bad engines\n",
        );
        c.stderr.write('dsh: skipping profile bundle "demo-broken": boom\n');
      });
    });
    const disabledResult = await runProbe({ ...base, spawn: disabledSpawn, probeHttp: async () => true, timeoutMs: 500 });
    assert.equal(disabledResult.ok, false);
    assert.equal(disabledResult.ready, true);
    assert.deepEqual(disabledResult.failures, ["demo-broken"]);
    assert.deepEqual(disabledResult.disabledRows, ['row "demo-row"', "file:///C:/plugins/demo/index.js"]);
    assert.match(disabledResult.error, /点名失败 bundle：demo-broken/);
    assert.match(disabledResult.error, /禁用的插件条目：row "demo-row", file:\/\/\/C:\/plugins\/demo\/index\.js/);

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

    // 假成功窗口：HTTP 探活碰到别的进程返回就绪，但探测宿主自己以非零码退出（如 EADDRINUSE）→ 不能算成功
    const raceChild = new FakeChild();
    const raceSpawn = fakeSpawnOf(raceChild, (child) => {
      process.nextTick(() => child.emit("exit", 1, null));
    });
    const raceResult = await runProbe({ ...base, spawn: raceSpawn, probeHttp: async () => true, timeoutMs: 500 });
    assert.equal(raceResult.ok, false);
    assert.equal(raceResult.ready, true);
    assert.equal(raceResult.exitCode, 1);
    assert.match(raceResult.error, /探测宿主就绪后退出（code 1）/);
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
