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
  powerShellEncodedArgs,
  processCommandMatches,
  processCommandsMatch,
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

function b64(text) {
  return Buffer.from(text, "utf8").toString("base64");
}

test("powerShellEncodedArgs：共享参数数组，UTF-16LE base64 可还原原脚本", () => {
  const script = "$ErrorActionPreference = 'Stop'; Write-Output '中文'";
  const args = powerShellEncodedArgs(script);
  assert.equal(args.length, 6);
  assert.deepEqual(args.slice(0, 5), ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand"]);
  assert.equal(Buffer.from(args[5], "base64").toString("utf16le"), script);
});

test("processCommandsMatch：一次 spawnSync 批量查询，按行协议解析 missing/ok/noread/缺行", () => {
  let calls = 0;
  let seen = null;
  const arbitrary = "C:\\Users\\张三\\node.exe\tsupervisor.mjs --config D:\\a b\\config.json\r\n--profile web";
  const fakeSpawnSync = (command, args, options) => {
    calls += 1;
    seen = { command, args, options };
    return {
      status: 0,
      stdout: [
        "111\tmissing",
        `222\tok\t${b64("Node.exe D:\\app\\service\\SUPERVISOR.MJS --config x")}`,
        `333\tok\t${b64(arbitrary)}`,
        "444\tnoread",
        "",
      ].join("\r\n"),
    };
  };
  const verdicts = processCommandsMatch(
    [
      { pid: 111, marker: "supervisor.mjs" },
      { pid: 222, marker: "supervisor.mjs" },
      { pid: 333, marker: "--profile web" },
      { pid: 444, marker: "--profile web" },
      { pid: 555, marker: "--profile web" },
      { pid: 0, marker: "--profile web" },
      { pid: 1.5, marker: "--profile web" },
      { pid: 222, marker: "" },
      { pid: 222, marker: "--profile web" },
    ],
    { spawnSync: fakeSpawnSync },
  );
  assert.equal(calls, 1, "所有有效 pid 只调用一次 PowerShell");
  assert.equal(seen.command, "powershell.exe");
  const flagIndex = seen.args.indexOf("-EncodedCommand");
  assert.ok(flagIndex >= 0, "应通过 -EncodedCommand 传脚本");
  const script = Buffer.from(seen.args[flagIndex + 1], "base64").toString("utf16le");
  assert.match(script, /Get-CimInstance Win32_Process/);
  assert.match(script, /ProcessId=111 OR ProcessId=222 OR ProcessId=333 OR ProcessId=444 OR ProcessId=555/);
  assert.doesNotMatch(script, /ProcessId=0\b/, "非法 pid 不参与查询");
  assert.doesNotMatch(script, /SilentlyContinue/, "不能吞掉 CIM 查询错误");
  assert.match(script, /-ErrorAction Stop/);
  assert.match(script, /exit 1/, "查询异常 → exit 1");
  assert.match(script, /missing/);
  assert.match(script, /noread/);
  assert.deepEqual(
    verdicts,
    [false, true, true, null, null, false, false, false, false],
    "missing=false；ok 大小写不敏感且可无损承载任意命令行；noread/缺行=null；非法项=false",
  );
});

test("processCommandsMatch：exit 非 0 / spawn error / 抛出 → 有效项全 null，非法项仍 false；无有效 query 不 spawn", () => {
  let calls = 0;
  const runner = (result) => ({
    spawnSync: () => {
      calls += 1;
      return result;
    },
  });
  const queries = [
    { pid: 111, marker: "--profile web" },
    { pid: 222, marker: "supervisor.mjs" },
    { pid: -1, marker: "x" },
  ];
  assert.deepEqual(processCommandsMatch(queries, runner({ status: 1, stdout: "" })), [null, null, false]);
  assert.deepEqual(processCommandsMatch(queries, runner({ status: 2 })), [null, null, false]);
  assert.deepEqual(processCommandsMatch(queries, runner({ error: new Error("timeout") })), [null, null, false]);
  assert.deepEqual(
    processCommandsMatch(queries, runner({ status: null, error: new Error("ETIMEDOUT") })),
    [null, null, false],
  );
  const throwing = {
    spawnSync: () => {
      calls += 1;
      throw new Error("boom");
    },
  };
  assert.deepEqual(processCommandsMatch(queries, throwing), [null, null, false]);
  assert.equal(calls, 5);

  const before = calls;
  const noSpawn = {
    spawnSync: () => {
      calls += 1;
      return { status: 0, stdout: "" };
    },
  };
  assert.deepEqual(processCommandsMatch([], noSpawn), []);
  assert.deepEqual(
    processCommandsMatch([{ pid: 0, marker: "x" }, { pid: 111, marker: "" }, { pid: "111", marker: "x" }], noSpawn),
    [false, false, false],
  );
  assert.equal(calls, before, "没有有效 query 时不得 spawn PowerShell");
});

test("processCommandsMatch：缺行 / 重复行 / 非法 base64 / 未知格式 / 空命令行 → 该项 null，其余项不受影响", () => {
  const cases = [
    { stdout: "", expect: null }, // 缺行
    { stdout: "111\tnoread", expect: null },
    { stdout: "111\tbogus", expect: null },
    { stdout: "111\tmissing\textra", expect: null },
    { stdout: "111\tok\tnot-base64!!", expect: null },
    { stdout: "111\tok\t", expect: null },
    { stdout: `111\tok\t${b64("")}`, expect: null }, // 空命令行等价于不可读
    { stdout: `111\tok\t${b64("node app.js")}\textra`, expect: null },
    { stdout: `111\tmissing\r\n111\tok\t${b64("node supervisor.mjs")}`, expect: null }, // 重复行
    { stdout: `999\tok\t${b64("node supervisor.mjs")}`, expect: null }, // 未知 pid + 缺行
  ];
  for (const { stdout, expect } of cases) {
    let calls = 0;
    const verdict = processCommandsMatch([{ pid: 111, marker: "supervisor.mjs" }], {
      spawnSync: () => {
        calls += 1;
        return { status: 0, stdout };
      },
    });
    assert.deepEqual(verdict, [expect], `stdout=${JSON.stringify(stdout)}`);
    assert.equal(calls, 1);
  }

  const mixed = processCommandsMatch(
    [{ pid: 111, marker: "supervisor.mjs" }, { pid: 222, marker: "--profile web" }],
    {
      spawnSync: () => ({
        status: 0,
        stdout: `999\tmissing\r\n111\tmissing\r\n222\tok\t${b64("x --profile web")}\r\n`,
      }),
    },
  );
  assert.deepEqual(mixed, [false, true], "未知 pid 行被忽略，不影响有效 pid");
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

test("requestGracefulStopSync：默认批量校验 —— 一次查询 supervisor 在前、宿主在后，优雅退出后清状态文件", (t) => {
  const dshHome = tmp(t);
  mkdirSync(join(dshHome, "tray-bridge"), { recursive: true });
  writeFileSync(webServiceStatePathFor(dshHome), JSON.stringify({ pid: 111 }));
  writeFileSync(webServiceSupervisorPathFor(dshHome), JSON.stringify({ pid: 222 }));
  const alive = new Set([111, 222]);
  let calls = 0;
  let seenQueries = null;
  let requestSeen = false;
  const result = requestGracefulStopSync({
    dshHome,
    graceMs: 1000,
    pollMs: 10,
    verifyProcesses: (queries) => {
      calls += 1;
      seenQueries = queries;
      return [true, true];
    },
    isAlive: (pid) => alive.has(pid),
    sleep: () => {
      requestSeen = existsSync(webServiceStopPathFor(dshHome));
      alive.clear();
    },
    kill: () => {
      throw new Error("graceful path must not kill");
    },
  });
  assert.equal(calls, 1, "批量校验只调用一次");
  assert.deepEqual(seenQueries, [
    { pid: 222, marker: "supervisor.mjs" },
    { pid: 111, marker: "--profile web" },
  ]);
  assert.deepEqual(result.targetPids, [222, 111], "targetPids 保持 supervisor 在前的原顺序");
  assert.equal(result.requested, true);
  assert.equal(result.graceful, true);
  assert.equal(requestSeen, true, "宽限前已写停服请求");
  assert.equal(existsSync(webServiceStatePathFor(dshHome)), false);
  assert.equal(existsSync(webServiceSupervisorPathFor(dshHome)), false);
  assert.equal(existsSync(webServiceStopPathFor(dshHome)), false);
});

test("requestGracefulStopSync：批量校验混合结果 —— false 忽略、null 保留状态文件、true 按原顺序进 targetPids", (t) => {
  const dshHome = tmp(t);
  mkdirSync(join(dshHome, "tray-bridge"), { recursive: true });
  const writeState = () => {
    writeFileSync(webServiceStatePathFor(dshHome), JSON.stringify({ pid: 111 }));
    writeFileSync(webServiceSupervisorPathFor(dshHome), JSON.stringify({ pid: 222 }));
  };
  const alive = new Set([111, 222]);

  // supervisor=false（PID 复用）、宿主=true → 只停宿主
  writeState();
  const onlyHost = requestGracefulStopSync({
    dshHome,
    graceMs: 100,
    pollMs: 10,
    verifyProcesses: () => [false, true],
    isAlive: (pid) => alive.has(pid),
    sleep: () => alive.clear(),
    kill: () => {
      throw new Error("graceful path must not kill");
    },
  });
  assert.deepEqual(onlyHost.targetPids, [111]);
  assert.equal(onlyHost.requested, true);
  assert.equal(onlyHost.graceful, true);

  // supervisor=true、宿主=false → 只停 supervisor
  alive.clear();
  alive.add(111);
  alive.add(222);
  writeState();
  const onlySupervisor = requestGracefulStopSync({
    dshHome,
    graceMs: 100,
    pollMs: 10,
    verifyProcesses: () => [true, false],
    isAlive: (pid) => alive.has(pid),
    sleep: () => alive.clear(),
    kill: () => {
      throw new Error("graceful path must not kill");
    },
  });
  assert.deepEqual(onlySupervisor.targetPids, [222]);
  assert.equal(onlySupervisor.requested, true);

  // supervisor=false、宿主=null → 无可停目标但存在不可校验候选 → 保留状态文件、不发停服
  alive.clear();
  alive.add(111);
  alive.add(222);
  writeState();
  let kills = 0;
  const unverifiable = requestGracefulStopSync({
    dshHome,
    verifyProcesses: () => [false, null],
    isAlive: (pid) => alive.has(pid),
    sleep: () => {
      throw new Error("must not sleep");
    },
    kill: () => {
      kills += 1;
    },
  });
  assert.deepEqual(unverifiable, { requested: false, graceful: false, targetPids: [], killedPids: [], remainingPids: [] });
  assert.equal(kills, 0, "不可校验时不能误杀");
  assert.equal(existsSync(webServiceStatePathFor(dshHome)), true, "保留状态文件");
  assert.equal(existsSync(webServiceSupervisorPathFor(dshHome)), true);
  assert.equal(existsSync(webServiceStopPathFor(dshHome)), false, "未写停服请求");
});

test("requestGracefulStopSync：批量校验抛错或返回非数组 → 按全部 null 处理，保留状态文件不杀", (t) => {
  const dshHome = tmp(t);
  mkdirSync(join(dshHome, "tray-bridge"), { recursive: true });
  writeFileSync(webServiceStatePathFor(dshHome), JSON.stringify({ pid: 111 }));
  writeFileSync(webServiceSupervisorPathFor(dshHome), JSON.stringify({ pid: 222 }));
  const batchImpls = [
    () => {
      throw new Error("powershell unavailable");
    },
    () => null,
  ];
  for (const verifyProcesses of batchImpls) {
    let kills = 0;
    const result = requestGracefulStopSync({
      dshHome,
      verifyProcesses,
      isAlive: () => true,
      sleep: () => {
        throw new Error("must not sleep");
      },
      kill: () => {
        kills += 1;
      },
    });
    assert.deepEqual(result, { requested: false, graceful: false, targetPids: [], killedPids: [], remainingPids: [] });
    assert.equal(kills, 0);
    assert.equal(existsSync(webServiceStatePathFor(dshHome)), true, "保留状态文件");
    assert.equal(existsSync(webServiceSupervisorPathFor(dshHome)), true);
    assert.equal(existsSync(webServiceStopPathFor(dshHome)), false, "未写停服请求");
  }
});

test("requestGracefulStopSync：批量路径不预去重 —— 同 pid 按各自 marker 依次校验，校验后去重（与注入 verifyProcess 等价）", (t) => {
  const scenarios = [
    {
      name: "supervisor=false、宿主=true → 仍按宿主 marker 匹配进入 targetPids",
      supervisorVerdict: false,
      hostVerdict: true,
      target: [222],
      requested: true,
    },
    {
      name: "supervisor=true、宿主=null → 已 verified，不被第二个 null 记为 unverifiable",
      supervisorVerdict: true,
      hostVerdict: null,
      target: [222],
      requested: true,
    },
    {
      name: "supervisor=null、宿主=true → 宿主匹配进入 targetPids",
      supervisorVerdict: null,
      hostVerdict: true,
      target: [222],
      requested: true,
    },
    {
      name: "supervisor=false、宿主=null → 无目标且不可校验，保留状态文件不发停服",
      supervisorVerdict: false,
      hostVerdict: null,
      target: [],
      requested: false,
      stateKept: true,
    },
    {
      name: "supervisor=false、宿主=false → 全部明确不匹配，清理陈旧文件",
      supervisorVerdict: false,
      hostVerdict: false,
      target: [],
      requested: false,
      stateKept: false,
    },
  ];

  for (const scenario of scenarios) {
    for (const mode of ["batch", "injected"]) {
      const dshHome = tmp(t);
      mkdirSync(join(dshHome, "tray-bridge"), { recursive: true });
      writeFileSync(webServiceStatePathFor(dshHome), JSON.stringify({ pid: 222 }));
      writeFileSync(webServiceSupervisorPathFor(dshHome), JSON.stringify({ pid: 222 }));
      const alive = new Set([222]);
      const verdictFor = (marker) => (marker === "supervisor.mjs" ? scenario.supervisorVerdict : scenario.hostVerdict);
      const seenQueries = [];
      let batchCalls = 0;
      let requestSeen = false;
      const options = {
        dshHome,
        graceMs: 100,
        pollMs: 10,
        settleSteps: 0,
        isAlive: (pid) => alive.has(pid),
        sleep: () => {
          requestSeen = existsSync(webServiceStopPathFor(dshHome));
          alive.clear();
        },
        kill: () => {
          throw new Error("graceful path must not kill");
        },
      };
      if (mode === "batch") {
        options.verifyProcesses = (queries) => {
          batchCalls += 1;
          seenQueries.push(queries);
          return queries.map(({ marker }) => verdictFor(marker));
        };
      } else {
        options.verifyProcess = (pid, marker) => verdictFor(marker);
      }
      const result = requestGracefulStopSync(options);
      const label = `${scenario.name} [${mode}]`;
      if (mode === "batch") {
        assert.equal(batchCalls, 1, `${label}：批量校验仍只调用一次`);
        assert.deepEqual(
          seenQueries,
          [[{ pid: 222, marker: "supervisor.mjs" }, { pid: 222, marker: "--profile web" }]],
          `${label}：不预去重，按 supervisor→宿主原始顺序传两个候选`,
        );
      }
      assert.deepEqual(result.targetPids, scenario.target, label);
      assert.equal(result.requested, scenario.requested, label);
      assert.equal(requestSeen, scenario.requested, `${label}：停服请求文件`);
      const stateKept = scenario.stateKept === true;
      assert.equal(existsSync(webServiceStatePathFor(dshHome)), stateKept, `${label}：状态文件保留/清理`);
      assert.equal(existsSync(webServiceSupervisorPathFor(dshHome)), stateKept, `${label}：supervisor 文件保留/清理`);
    }
  }
});

test("requestGracefulStopSync：批量路径跳过不存活候选；全不存活不调用批量校验", (t) => {
  const dshHome = tmp(t);
  mkdirSync(join(dshHome, "tray-bridge"), { recursive: true });
  writeFileSync(webServiceStatePathFor(dshHome), JSON.stringify({ pid: 111 }));
  writeFileSync(webServiceSupervisorPathFor(dshHome), JSON.stringify({ pid: 222 }));
  const alive = new Set([222]);
  const calls = [];
  const result = requestGracefulStopSync({
    dshHome,
    graceMs: 100,
    pollMs: 10,
    settleSteps: 0,
    verifyProcesses: (queries) => {
      calls.push(queries);
      return [true];
    },
    isAlive: (pid) => alive.has(pid),
    sleep: () => alive.clear(),
    kill: () => {
      throw new Error("graceful path must not kill");
    },
  });
  assert.deepEqual(calls, [[{ pid: 222, marker: "supervisor.mjs" }]], "不存活候选不参与查询");
  assert.deepEqual(result.targetPids, [222]);
  assert.equal(result.requested, true);

  writeFileSync(webServiceStatePathFor(dshHome), JSON.stringify({ pid: 111 }));
  writeFileSync(webServiceSupervisorPathFor(dshHome), JSON.stringify({ pid: 222 }));
  let batchCalls = 0;
  const none = requestGracefulStopSync({
    dshHome,
    verifyProcesses: () => {
      batchCalls += 1;
      return [true, true];
    },
    isAlive: () => false,
    sleep: () => {
      throw new Error("must not sleep");
    },
  });
  assert.equal(batchCalls, 0, "没有存活候选时不调用 PowerShell 批量校验");
  assert.deepEqual(none, { requested: false, graceful: true, targetPids: [], killedPids: [], remainingPids: [] });
  assert.equal(existsSync(webServiceStatePathFor(dshHome)), false);
  assert.equal(existsSync(webServiceSupervisorPathFor(dshHome)), false);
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
