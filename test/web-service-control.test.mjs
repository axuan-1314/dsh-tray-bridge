// test/web-service-control.test.mjs —— 壳内 bridge 的按需拉起 / 更新握手停服（无 electron 依赖）。

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildWebServiceWmiScript,
  launchWebService,
  launchWebServiceSync,
  processCommandMatches,
  requestGracefulStopSync,
} from "../bridge/web-service-control.js";
import {
  webServiceConfigPathFor,
  webServiceLauncherPathFor,
  webServiceStatePathFor,
  webServiceStopPathFor,
  webServiceSupervisorPathFor,
} from "../bridge/web-service-state.js";
import { BRIDGE_MODULE_FILES } from "../lib/install-lib.js";

function tmp(t) {
  const dir = mkdtempSync(join(tmpdir(), "dsh-tray-bridge-web-control-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("buildWebServiceWmiScript：经 WMI Win32_Process.Create 拉起 wscript 启动器，单引号转义", () => {
  const script = buildWebServiceWmiScript("C:\\Users\\O'Brien\\.dsh\\tray-bridge\\web-service-launch.vbs");
  assert.match(script, /Invoke-CimMethod -ClassName Win32_Process -MethodName Create/);
  assert.match(script, /wscript\.exe "C:\\Users\\O''Brien\\\.dsh\\tray-bridge\\web-service-launch\.vbs"/);
  assert.match(script, /ReturnValue/);
  assert.ok(BRIDGE_MODULE_FILES.includes("web-service-control.js"), "安装器必须把它复制进壳");
});

test("processCommandMatches：PowerShell 脚本用 -ErrorAction Stop，区分无匹配/CommandLine 不可读/查询异常退出码", () => {
  let seen = null;
  const fakeSpawnSync = (command, args, options) => {
    seen = { command, args, options };
    return { status: 0, stdout: "" };
  };
  const verdict = processCommandMatches(1234, "--profile web", { spawnSync: fakeSpawnSync });
  assert.equal(verdict, false, "stdout 空串 = 明确无匹配进程");
  assert.ok(seen, "应调用注入的 spawnSync");
  assert.equal(seen.command, "powershell.exe");
  const flagIndex = seen.args.indexOf("-EncodedCommand");
  assert.ok(flagIndex >= 0, "应通过 -EncodedCommand 传脚本");
  const script = Buffer.from(seen.args[flagIndex + 1], "base64").toString("utf16le");
  assert.match(script, /Get-CimInstance Win32_Process/);
  assert.match(script, /ProcessId=1234/);
  assert.match(script, /-ErrorAction Stop/);
  assert.doesNotMatch(script, /SilentlyContinue/, "不能吞掉 CIM 查询错误");
  assert.match(script, /exit 2/, "进程存在但 CommandLine 不可读 → exit 2");
  assert.match(script, /exit 1/, "查询异常 → exit 1");
});

test("processCommandMatches：命令行匹配返回 true，不匹配返回 false；非法入参不调用 PowerShell", () => {
  let calls = 0;
  const fakeSpawnSync = () => {
    calls += 1;
    return { status: 0, stdout: "C:\\DeepSeek\\DeepSeek Harness.exe --profile web --host 127.0.0.1" };
  };
  assert.equal(processCommandMatches(111, "--profile web", { spawnSync: fakeSpawnSync }), true);
  assert.equal(processCommandMatches(111, "supervisor.mjs", { spawnSync: fakeSpawnSync }), false);
  assert.equal(calls, 2);
  assert.equal(processCommandMatches(0, "--profile web", { spawnSync: fakeSpawnSync }), false);
  assert.equal(processCommandMatches(111, "", { spawnSync: fakeSpawnSync }), false);
  assert.equal(calls, 2, "非法 pid/marker 不应调用 PowerShell");
});

test("processCommandMatches：空 stdout=false；exit 1 / exit 2 / error → null（查询不可用）", () => {
  const runner = (result) => ({ spawnSync: () => result });
  assert.equal(processCommandMatches(111, "--profile web", runner({ status: 0, stdout: "" })), false);
  assert.equal(processCommandMatches(111, "--profile web", runner({ status: 0 })), false);
  assert.equal(processCommandMatches(111, "--profile web", runner({ status: 1 })), null);
  assert.equal(processCommandMatches(111, "--profile web", runner({ status: 2 })), null);
  assert.equal(processCommandMatches(111, "--profile web", runner({ error: new Error("timeout") })), null);
});

test("launchWebServiceSync：缺启动器报错；有启动器清旧停服请求并调用 WMI；失败透传 stderr", (t) => {
  const dshHome = tmp(t);
  const missing = launchWebServiceSync({ dshHome, runPowerShell: () => ({ status: 0, stdout: "1" }) });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /缺少启动器/);

  mkdirSync(join(dshHome, "tray-bridge"), { recursive: true });
  writeFileSync(webServiceLauncherPathFor(dshHome), "vbs");
  writeFileSync(join(dshHome, "tray-bridge", "web-service-config.json"), "{}");
  writeFileSync(webServiceStopPathFor(dshHome), JSON.stringify({ force: true }));
  let seenScript = null;
  const ok = launchWebServiceSync({
    dshHome,
    runPowerShell: (script) => {
      seenScript = script;
      return { status: 0, stdout: "4242" };
    },
  });
  assert.equal(ok.ok, true);
  assert.match(seenScript, /web-service-launch\.vbs/);
  assert.equal(existsSync(webServiceStopPathFor(dshHome)), false, "启动前应清掉旧停服请求");

  const failed = launchWebServiceSync({
    dshHome,
    runPowerShell: () => ({ status: 1, stderr: "WMI denied" }),
  });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /WMI denied/);
});

test("requestGracefulStopSync：写停服请求，宿主优雅退出 → graceful=true 不杀进程，并清状态文件", (t) => {
  const dshHome = tmp(t);
  mkdirSync(join(dshHome, "tray-bridge"), { recursive: true });
  writeFileSync(webServiceStatePathFor(dshHome), JSON.stringify({ pid: 111 }));
  writeFileSync(webServiceSupervisorPathFor(dshHome), JSON.stringify({ pid: 222 }));
  const alive = new Set([111, 222]);
  let seenRequest = null;
  const result = requestGracefulStopSync({
    dshHome,
    graceMs: 1000,
    pollMs: 10,
    verifyProcess: () => true,
    isAlive: (pid) => alive.has(pid),
    sleep: () => {
      if (existsSync(webServiceStopPathFor(dshHome))) {
        seenRequest = JSON.parse(readFileSync(webServiceStopPathFor(dshHome), "utf8"));
        alive.clear();
      }
    },
    kill: () => {
      throw new Error("graceful path must not kill");
    },
  });
  assert.deepEqual(result.targetPids, [222, 111]);
  assert.equal(result.requested, true);
  assert.equal(result.graceful, true);
  assert.deepEqual(result.killedPids, []);
  assert.equal(seenRequest.force, true);
  assert.equal(existsSync(webServiceStatePathFor(dshHome)), false);
  assert.equal(existsSync(webServiceSupervisorPathFor(dshHome)), false);
  assert.equal(existsSync(webServiceStopPathFor(dshHome)), false);
});

test("requestGracefulStopSync：宽限内没退 → taskkill 兜底并等进程消失", (t) => {
  const dshHome = tmp(t);
  mkdirSync(join(dshHome, "tray-bridge"), { recursive: true });
  writeFileSync(webServiceStatePathFor(dshHome), JSON.stringify({ pid: 111 }));
  writeFileSync(webServiceSupervisorPathFor(dshHome), JSON.stringify({ pid: 222 }));
  const alive = new Set([111, 222]);
  const killed = [];
  let sleeps = 0;
  const result = requestGracefulStopSync({
    dshHome,
    graceMs: 50,
    pollMs: 10,
    settleSteps: 3,
    settleMs: 1,
    verifyProcess: () => true,
    isAlive: (pid) => alive.has(pid),
    sleep: () => {
      sleeps += 1;
    },
    kill: (pid) => {
      killed.push(pid);
      alive.delete(pid);
    },
  });
  assert.equal(result.requested, true);
  assert.equal(result.graceful, false);
  assert.deepEqual(result.killedPids, [222, 111]);
  assert.deepEqual(killed, [222, 111]);
  assert.ok(sleeps >= 4, "先等宽限再等 kill 沉降");
  assert.equal(existsSync(webServiceStatePathFor(dshHome)), false);
});

test("requestGracefulStopSync：没有活进程 → 不写请求、清理陈旧状态文件", (t) => {
  const dshHome = tmp(t);
  mkdirSync(join(dshHome, "tray-bridge"), { recursive: true });
  writeFileSync(webServiceStatePathFor(dshHome), JSON.stringify({ pid: 111 }));
  const result = requestGracefulStopSync({
    dshHome,
    verifyProcess: () => true,
    isAlive: () => false,
    sleep: () => {
      throw new Error("must not sleep");
    },
  });
  assert.deepEqual(result, { requested: false, graceful: true, targetPids: [], killedPids: [], remainingPids: [] });
  assert.equal(existsSync(webServiceStatePathFor(dshHome)), false);
});

test("requestGracefulStopSync：taskkill 失败仍有残留 → 计入 remainingPids 并保留状态文件", (t) => {
  const dshHome = tmp(t);
  mkdirSync(join(dshHome, "tray-bridge"), { recursive: true });
  writeFileSync(webServiceStatePathFor(dshHome), JSON.stringify({ pid: 111 }));
  writeFileSync(webServiceSupervisorPathFor(dshHome), JSON.stringify({ pid: 222 }));
  const result = requestGracefulStopSync({
    dshHome,
    graceMs: 20,
    pollMs: 10,
    settleSteps: 1,
    settleMs: 1,
    verifyProcess: () => true,
    isAlive: () => true,
    sleep: () => {},
    kill: () => false,
  });
  assert.equal(result.requested, true);
  assert.equal(result.graceful, false);
  assert.deepEqual(result.killedPids, []);
  assert.deepEqual(result.remainingPids, [222, 111]);
  assert.equal(existsSync(webServiceStatePathFor(dshHome)), true, "有残留时保留状态文件");
  assert.equal(existsSync(webServiceSupervisorPathFor(dshHome)), true);
});

test("requestGracefulStopSync：verifyProcess=false → 不因 PID 存活而写停服/杀进程，按陈旧状态清理", (t) => {
  const dshHome = tmp(t);
  mkdirSync(join(dshHome, "tray-bridge"), { recursive: true });
  writeFileSync(webServiceStatePathFor(dshHome), JSON.stringify({ pid: 111 }));
  writeFileSync(webServiceSupervisorPathFor(dshHome), JSON.stringify({ pid: 222 }));
  let kills = 0;
  const result = requestGracefulStopSync({
    dshHome,
    isAlive: () => true,
    verifyProcess: () => false,
    sleep: () => {
      throw new Error("must not sleep");
    },
    kill: () => {
      kills += 1;
      throw new Error("must not kill");
    },
  });
  assert.deepEqual(result, { requested: false, graceful: true, targetPids: [], killedPids: [], remainingPids: [] });
  assert.equal(kills, 0, "明确不是我们的进程（PID 复用）不能杀");
  assert.equal(existsSync(webServiceStatePathFor(dshHome)), false, "陈旧状态文件被清理");
  assert.equal(existsSync(webServiceSupervisorPathFor(dshHome)), false);
  assert.equal(existsSync(webServiceStopPathFor(dshHome)), false, "不应写停服请求");
});

test("requestGracefulStopSync：verifyProcess=null → 查询不可用时保留状态文件、不发停服/不杀", (t) => {
  const dshHome = tmp(t);
  mkdirSync(join(dshHome, "tray-bridge"), { recursive: true });
  writeFileSync(webServiceStatePathFor(dshHome), JSON.stringify({ pid: 111 }));
  let kills = 0;
  const result = requestGracefulStopSync({
    dshHome,
    isAlive: () => true,
    verifyProcess: () => null,
    sleep: () => {
      throw new Error("must not sleep");
    },
    kill: () => {
      kills += 1;
      throw new Error("must not kill");
    },
  });
  assert.equal(result.requested, false);
  assert.equal(result.graceful, false);
  assert.deepEqual(result.targetPids, []);
  assert.deepEqual(result.killedPids, []);
  assert.deepEqual(result.remainingPids, []);
  assert.equal(kills, 0, "身份不可验证时不能误杀");
  assert.equal(existsSync(webServiceStatePathFor(dshHome)), true, "保留状态文件便于重试/排查");
  assert.equal(existsSync(webServiceStopPathFor(dshHome)), false, "未写停服请求文件");
});

test("requestGracefulStopSync：grace 等待次数 = ceil(graceMs / pollMs)，graceMs=0 不睡", (t) => {
  const dshHome = tmp(t);
  mkdirSync(join(dshHome, "tray-bridge"), { recursive: true });
  writeFileSync(webServiceStatePathFor(dshHome), JSON.stringify({ pid: 111 }));
  let sleeps = 0;
  const result = requestGracefulStopSync({
    dshHome,
    graceMs: 50,
    pollMs: 10,
    settleSteps: 0,
    verifyProcess: () => true,
    isAlive: () => true,
    kill: () => false,
    sleep: () => {
      sleeps += 1;
    },
  });
  assert.equal(sleeps, 5, "ceil(50 / 10) = 5");
  assert.equal(result.requested, true);
  assert.equal(result.graceful, false);

  sleeps = 0;
  const immediate = requestGracefulStopSync({
    dshHome,
    graceMs: 0,
    pollMs: 10,
    settleSteps: 0,
    verifyProcess: () => true,
    isAlive: () => true,
    kill: () => false,
    sleep: () => {
      sleeps += 1;
    },
  });
  assert.equal(sleeps, 0, "graceMs=0 不等宽限");
  assert.equal(immediate.requested, true);
  assert.equal(immediate.graceful, false);
});

test("launchWebService（异步）：注入 runPowerShellAsync 成功/失败；缺启动器报错", async (t) => {
  const missingHome = tmp(t);
  const missing = await launchWebService({
    dshHome: missingHome,
    runPowerShellAsync: async () => ({ status: 0, stdout: "1" }),
  });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /缺少启动器/);

  const dshHome = tmp(t);
  mkdirSync(join(dshHome, "tray-bridge"), { recursive: true });
  writeFileSync(webServiceLauncherPathFor(dshHome), "vbs");
  writeFileSync(webServiceConfigPathFor(dshHome), "{}");
  writeFileSync(webServiceStopPathFor(dshHome), JSON.stringify({ force: true }));
  let seenScript = null;
  const ok = await launchWebService({
    dshHome,
    runPowerShellAsync: async (script) => {
      seenScript = script;
      return { status: 0, stdout: "42" };
    },
  });
  assert.equal(ok.ok, true);
  assert.match(seenScript, /web-service-launch\.vbs/);
  assert.equal(existsSync(webServiceStopPathFor(dshHome)), false, "启动前应清掉旧停服请求");

  const failed = await launchWebService({
    dshHome,
    runPowerShellAsync: async () => ({ status: 1, stderr: "denied" }),
  });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /denied/);
});

test("requestGracefulStopSync：停服请求文件为完整 JSON 且无残留 .tmp", (t) => {
  const dshHome = tmp(t);
  mkdirSync(join(dshHome, "tray-bridge"), { recursive: true });
  writeFileSync(webServiceStatePathFor(dshHome), JSON.stringify({ pid: 111 }));
  let seenRequest = null;
  const result = requestGracefulStopSync({
    dshHome,
    graceMs: 10,
    pollMs: 10,
    verifyProcess: () => true,
    isAlive: () => true,
    kill: () => false,
    sleep: () => {
      seenRequest = JSON.parse(readFileSync(webServiceStopPathFor(dshHome), "utf8"));
    },
  });
  assert.equal(result.requested, true);
  assert.equal(seenRequest.version, 1);
  assert.equal(seenRequest.force, true);
  const leftovers = readdirSync(join(dshHome, "tray-bridge")).filter((name) =>
    /^web-service-stop\.json\..*\.tmp$/.test(name),
  );
  assert.deepEqual(leftovers, [], "原子写不应留下 .tmp 残留");
});
