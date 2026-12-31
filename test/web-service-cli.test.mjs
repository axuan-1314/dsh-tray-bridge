// test/web-service-cli.test.mjs —— 网页版服务 CLI：重装编排、启动失败上报与安全打开浏览器。

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  webServiceConfigPathFor,
  webServiceLauncherPathFor,
  webServiceStatePathFor,
  webServiceStopPathFor,
  webServiceSupervisorPathFor,
} from "../bridge/web-service-state.js";
import {
  browserOpenSpec,
  cmdInstall,
  cmdOpen,
  encodeVbsLauncher,
  planSupervisorStop,
  startSupervisor,
  stopSupervisor,
  supervisorAlreadyRunning,
} from "../scripts/web-service.mjs";

function tmpDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function withDshHome(t, dir) {
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
  });
}

function makeDeps(cwd, calls, overrides = {}) {
  return {
    resolveInstallRoot: () => "D:\\DSH",
    resolveDshCli: () => "D:\\DSH\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js",
    readLiveState: async () => ({
      origin: "http://127.0.0.1:3080",
      entryUrl: "http://127.0.0.1:3080/?token=t",
      pid: 1,
    }),
    stopSupervisor: () => {
      calls.push("stop");
    },
    waitForPortFree: async (port) => {
      calls.push("wait:" + port);
      return true;
    },
    portInUse: async () => {
      calls.push("port");
      return false;
    },
    startSupervisor: () => {
      calls.push("start");
      return true;
    },
    waitForReady: async () => {
      calls.push("ready");
      return { origin: "http://127.0.0.1:4000", entryUrl: "http://127.0.0.1:4000/?token=t", pid: 2 };
    },
    printStatus: () => {
      calls.push("print");
    },
    mkdirSync: (dir, opts) => mkdirSync(dir, opts),
    writeFileSync: (p, data, opts) => writeFileSync(p, data, opts),
    rmSync: (p, opts) => rmSync(p, opts),
    existsSync: (p) => existsSync(p),
    startupEntryPath: () => join(cwd, "NoStartup.vbs"),
    log: () => {},
    ...overrides,
  };
}

test("① browserOpenSpec：经 rundll32 参数数组打开，不经 cmd.exe，含 & 的完整 URL 原样保留", () => {
  const url = "http://127.0.0.1:3080/?token=a&x=1";
  const spec = browserOpenSpec(url);
  assert.deepEqual(spec, { file: "rundll32.exe", args: ["url.dll,FileProtocolHandler", url] });
  assert.notEqual(spec.file.toLowerCase(), "cmd.exe");
  assert.ok(spec.args.includes(url), "URL 必须作为单个参数原样传递（含 &）");
});

test("② cmdOpen：用 rundll32 打开当前入口 URL 并 detached/unref", async () => {
  const calls = [];
  const state = {
    origin: "http://127.0.0.1:3080",
    entryUrl: "http://127.0.0.1:3080/?token=a&x=1",
    pid: 1,
  };
  await cmdOpen({
    readLiveState: async () => state,
    spawn: (file, args, opts) => {
      calls.push({ file, args, opts });
      return { unref: () => calls.push("unref") };
    },
    log: () => {},
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].file, "rundll32.exe");
  assert.deepEqual(calls[0].args, ["url.dll,FileProtocolHandler", state.entryUrl]);
  assert.equal(calls[0].opts.detached, true);
  assert.equal(calls[0].opts.stdio, "ignore");
  assert.equal(calls[0].opts.windowsHide, true);
  assert.equal(calls[1], "unref");
});

test("③ cmdInstall：已有存活实例 → 先停旧实例、等旧端口释放、再检查端口、写新配置并启动，顺序正确", async (t) => {
  const dshHome = tmpDir(t, "dsh-tray-bridge-cli-home-");
  withDshHome(t, dshHome);
  const cwd = tmpDir(t, "dsh-tray-bridge-cli-cwd-");
  const calls = [];

  await cmdInstall({ cwd, port: "4000" }, makeDeps(cwd, calls));

  const index = (entry) => calls.indexOf(entry);
  for (const entry of ["stop", "wait:3080", "port", "start", "ready", "print"]) {
    assert.ok(calls.includes(entry), `calls 缺少 ${entry}：${JSON.stringify(calls)}`);
  }
  assert.ok(index("stop") < index("wait:3080"), `stop 应在 wait:3080 之前：${JSON.stringify(calls)}`);
  assert.ok(index("wait:3080") < index("port"), `wait:3080 应在 port 之前：${JSON.stringify(calls)}`);
  assert.ok(index("port") < index("start"), `port 应在 start 之前：${JSON.stringify(calls)}`);
  assert.ok(index("start") < index("ready"), `start 应在 ready 之前：${JSON.stringify(calls)}`);
  assert.ok(index("ready") < index("print"), `print 应在 ready 之后：${JSON.stringify(calls)}`);
  assert.equal(calls.filter((c) => c === "stop").length, 1, "旧实例只停一次");

  const config = JSON.parse(readFileSync(webServiceConfigPathFor(dshHome), "utf8"));
  assert.equal(config.port, 4000);
  assert.equal(config.cwd, cwd);
  assert.equal(config.installRoot, "D:\\DSH");
  assert.equal(config.dshHome, dshHome);
  assert.ok(existsSync(webServiceLauncherPathFor(dshHome)), "应生成隐藏启动器");
});

test("④ cmdInstall：startSupervisor 返回 false 时抛错，不报成功也不等就绪", async (t) => {
  const dshHome = tmpDir(t, "dsh-tray-bridge-cli-home-");
  withDshHome(t, dshHome);
  const cwd = tmpDir(t, "dsh-tray-bridge-cli-cwd-");
  const calls = [];
  const deps = makeDeps(cwd, calls, {
    startSupervisor: () => {
      calls.push("start");
      return false;
    },
  });

  await assert.rejects(() => cmdInstall({ cwd, port: "4000" }, deps), /无法启动新实例|已在运行/);
  assert.equal(calls.includes("ready"), false, "启动失败后不得再等待就绪当作成功");
  assert.equal(calls.includes("print"), false, "启动失败后不得打印成功状态");
});

test("⑤ cmdInstall：旧实例停掉后端口仍未释放 → 抛错且不写新配置、不启动", async (t) => {
  const dshHome = tmpDir(t, "dsh-tray-bridge-cli-home-");
  withDshHome(t, dshHome);
  const cwd = tmpDir(t, "dsh-tray-bridge-cli-cwd-");
  const calls = [];
  const deps = makeDeps(cwd, calls, {
    waitForPortFree: async (port) => {
      calls.push("wait:" + port);
      return false;
    },
  });

  await assert.rejects(() => cmdInstall({ cwd, port: "4000" }, deps), /仍被占用/);
  assert.equal(calls.includes("port"), false, "旧端口未释放时不得继续检查端口");
  assert.equal(calls.includes("start"), false, "旧端口未释放时不得启动新实例");
  assert.equal(existsSync(webServiceConfigPathFor(dshHome)), false, "失败时不应留下新配置");
});

test("⑥ encodeVbsLauncher：UTF-16 LE + BOM，中文文本可原样解码", () => {
  const text = "' 启动器\r\nSet sh = CreateObject(\"WScript.Shell\")\r\n' 中文路径 C:\\用户\\托盘桥\r\n";
  const buf = encodeVbsLauncher(text);
  assert.ok(Buffer.isBuffer(buf), "应返回 Buffer");
  assert.equal(buf[0], 0xff, "首字节应为 UTF-16 LE BOM 0xFF");
  assert.equal(buf[1], 0xfe, "次字节应为 UTF-16 LE BOM 0xFE");
  assert.equal(buf.length, 2 + text.length * 2);
  assert.equal(buf.subarray(2).toString("utf16le"), text);
});

test("⑧ planSupervisorStop：三态校验 —— true=verified、false=stale、null/undefined/抛出=unverifiable，同 pid 逐 marker 校验后聚合", () => {
  const alive = (set) => (pid) => set.has(pid);
  const calls = [];
  const verifyAll = (verdict) => (pid, marker) => {
    calls.push([pid, marker]);
    return verdict;
  };
  const both = { supervisor: { pid: 222 }, state: { pid: 111 } };
  const bothAlive = alive(new Set([111, 222]));

  assert.deepEqual(planSupervisorStop({ ...both, isAlive: bothAlive, verifyProcess: verifyAll(true) }), {
    verified: [222, 111],
    stale: [],
    unverifiable: [],
  });
  assert.deepEqual(calls, [[222, "supervisor.mjs"], [111, "--profile web"]], "候选顺序 supervisor 在前、宿主在后");

  calls.length = 0;
  assert.deepEqual(planSupervisorStop({ ...both, isAlive: bothAlive, verifyProcess: verifyAll(false) }), {
    verified: [],
    stale: [222, 111],
    unverifiable: [],
  });
  assert.deepEqual(calls, [[222, "supervisor.mjs"], [111, "--profile web"]]);

  // 三态混合：supervisor=true、宿主=null
  const mixedCalls = [];
  assert.deepEqual(
    planSupervisorStop({
      ...both,
      isAlive: bothAlive,
      verifyProcess: (pid, marker) => {
        mixedCalls.push([pid, marker]);
        return pid === 222 ? true : null;
      },
    }),
    { verified: [222], stale: [], unverifiable: [111] },
  );
  assert.deepEqual(mixedCalls, [[222, "supervisor.mjs"], [111, "--profile web"]]);

  // 混合：supervisor=false（PID 复用）、宿主=true → 只杀宿主
  assert.deepEqual(
    planSupervisorStop({
      ...both,
      isAlive: bothAlive,
      verifyProcess: (pid) => pid === 111,
    }),
    { verified: [111], stale: [222], unverifiable: [] },
  );

  // undefined / 抛出 → unverifiable（保守不可校验）
  for (const verifyProcess of [
    () => undefined,
    () => {
      throw new Error("powershell down");
    },
  ]) {
    assert.deepEqual(
      planSupervisorStop({ supervisor: { pid: 222 }, state: null, isAlive: alive(new Set([222])), verifyProcess }),
      { verified: [], stale: [], unverifiable: [222] },
    );
  }

  // 不存活/缺省/非法 pid 不进入任何列表，也不调用身份校验
  let verifyCalls = 0;
  assert.deepEqual(
    planSupervisorStop({
      supervisor: { pid: 222 },
      state: { pid: "bad" },
      isAlive: () => false,
      verifyProcess: () => {
        verifyCalls += 1;
        return true;
      },
    }),
    { verified: [], stale: [], unverifiable: [] },
  );
  assert.equal(verifyCalls, 0);
  assert.deepEqual(planSupervisorStop({ supervisor: null, state: null }), {
    verified: [],
    stale: [],
    unverifiable: [],
  });

  // supervisor 与宿主同 pid：不预去重，按各自 marker 依次校验，再按 pid 首次出现顺序聚合（结果不重复）
  const samePid = { supervisor: { pid: 333 }, state: { pid: 333 } };
  const samePidAlive = alive(new Set([333]));
  const runSamePid = (supervisorVerdict, hostVerdict) => {
    const seen = [];
    const plan = planSupervisorStop({
      ...samePid,
      isAlive: samePidAlive,
      verifyProcess: (pid, marker) => {
        seen.push([pid, marker]);
        return marker === "supervisor.mjs" ? supervisorVerdict : hostVerdict;
      },
    });
    assert.deepEqual(
      seen,
      [[333, "supervisor.mjs"], [333, "--profile web"]],
      "同 pid 的两个候选都要用各自 marker 依次校验（不预去重）",
    );
    return plan;
  };

  // 第一候选 false / 第二候选 true → verified 含该 pid 且只一次
  assert.deepEqual(runSamePid(false, true), { verified: [333], stale: [], unverifiable: [] });
  assert.deepEqual(runSamePid(true, true), { verified: [333], stale: [], unverifiable: [] });
  // 第一候选 true / 第二候选 null → 已 verified，不被第二个 null 记为 unverifiable
  assert.deepEqual(runSamePid(true, null), { verified: [333], stale: [], unverifiable: [] });
  // 第一候选 null / 第二候选 true → verified
  assert.deepEqual(runSamePid(null, true), { verified: [333], stale: [], unverifiable: [] });
  // 第一候选 false / 第二候选 null（或 undefined）→ unverifiable（不可判定优先于 stale）
  assert.deepEqual(runSamePid(false, null), { verified: [], stale: [], unverifiable: [333] });
  assert.deepEqual(runSamePid(false, undefined), { verified: [], stale: [], unverifiable: [333] });
  // 第一候选 null / 第二候选 false → 同样 unverifiable
  assert.deepEqual(runSamePid(null, false), { verified: [], stale: [], unverifiable: [333] });
  // 全部明确 false → stale
  assert.deepEqual(runSamePid(false, false), { verified: [], stale: [333], unverifiable: [] });
  // 校验抛出等同不可判定；两个候选都抛错也只聚合出一个 unverifiable
  assert.deepEqual(
    planSupervisorStop({
      ...samePid,
      isAlive: samePidAlive,
      verifyProcess: () => {
        throw new Error("powershell down");
      },
    }),
    { verified: [], stale: [], unverifiable: [333] },
  );
});

test("⑨ stopSupervisor：仅杀身份校验通过的 pid；false 不杀但清陈旧文件；null 抛错且不杀不清理", (t) => {
  const makeHome = () => {
    const home = tmpDir(t, "dsh-tray-bridge-cli-stop-");
    mkdirSync(join(home, "tray-bridge"), { recursive: true });
    writeFileSync(webServiceSupervisorPathFor(home), JSON.stringify({ pid: 222 }));
    writeFileSync(webServiceStatePathFor(home), JSON.stringify({ pid: 111 }));
    writeFileSync(webServiceStopPathFor(home), JSON.stringify({ force: true }));
    return home;
  };
  const remaining = (home) => ({
    supervisor: existsSync(webServiceSupervisorPathFor(home)),
    state: existsSync(webServiceStatePathFor(home)),
    stop: existsSync(webServiceStopPathFor(home)),
  });

  // 全部 true → 全部杀掉并清文件
  {
    const home = makeHome();
    const killed = [];
    stopSupervisor({
      dshHome: home,
      isAlive: () => true,
      verifyProcess: () => true,
      killPid: (pid) => killed.push(pid),
    });
    assert.deepEqual(killed, [222, 111]);
    assert.deepEqual(remaining(home), { supervisor: false, state: false, stop: false });
  }

  // 全部 false（PID 复用）→ 不杀但清理陈旧状态文件
  {
    const home = makeHome();
    const killed = [];
    stopSupervisor({
      dshHome: home,
      isAlive: () => true,
      verifyProcess: () => false,
      killPid: (pid) => killed.push(pid),
    });
    assert.deepEqual(killed, [], "PID 被无关进程复用不得 taskkill");
    assert.deepEqual(remaining(home), { supervisor: false, state: false, stop: false });
  }

  // 混合：supervisor=false、宿主=true → 只杀宿主
  {
    const home = makeHome();
    const killed = [];
    stopSupervisor({
      dshHome: home,
      isAlive: () => true,
      verifyProcess: (pid) => pid === 111,
      killPid: (pid) => killed.push(pid),
    });
    assert.deepEqual(killed, [111]);
    assert.deepEqual(remaining(home), { supervisor: false, state: false, stop: false });
  }

  // 混合：supervisor=true、宿主=null → 抛错，不杀任何进程，也不清理状态文件
  {
    const home = makeHome();
    const killed = [];
    assert.throws(
      () =>
        stopSupervisor({
          dshHome: home,
          isAlive: () => true,
          verifyProcess: (pid) => (pid === 222 ? true : null),
          killPid: (pid) => killed.push(pid),
        }),
      /无法校验网页版服务进程身份.*111.*未执行停止/,
    );
    assert.deepEqual(killed, [], "不可校验时不得先杀已验证 pid");
    assert.deepEqual(remaining(home), { supervisor: true, state: true, stop: true }, "不清理状态文件");
  }

  // 全部 null / undefined → 抛错且不清理
  {
    const home = makeHome();
    const killed = [];
    assert.throws(
      () =>
        stopSupervisor({
          dshHome: home,
          isAlive: () => true,
          verifyProcess: () => undefined,
          killPid: (pid) => killed.push(pid),
        }),
      /无法校验网页版服务进程身份（pid 222, 111）/,
    );
    assert.deepEqual(killed, []);
    assert.deepEqual(remaining(home), { supervisor: true, state: true, stop: true });
  }

  // 同 pid：supervisor.json 与 web-service.json 记录同一 pid，按各自 marker 依次校验后聚合
  const makeSamePidHome = () => {
    const home = tmpDir(t, "dsh-tray-bridge-cli-stop-");
    mkdirSync(join(home, "tray-bridge"), { recursive: true });
    writeFileSync(webServiceSupervisorPathFor(home), JSON.stringify({ pid: 222 }));
    writeFileSync(webServiceStatePathFor(home), JSON.stringify({ pid: 222 }));
    writeFileSync(webServiceStopPathFor(home), JSON.stringify({ force: true }));
    return home;
  };
  // supervisor marker=false、宿主 marker=true → 仍杀掉该 pid 且只杀一次，清理文件
  {
    const home = makeSamePidHome();
    const killed = [];
    stopSupervisor({
      dshHome: home,
      isAlive: () => true,
      verifyProcess: (pid, marker) => marker === "--profile web",
      killPid: (pid) => killed.push(pid),
    });
    assert.deepEqual(killed, [222]);
    assert.deepEqual(remaining(home), { supervisor: false, state: false, stop: false });
  }
  // supervisor marker=null、宿主 marker=true → verified 优先于不可校验
  {
    const home = makeSamePidHome();
    const killed = [];
    stopSupervisor({
      dshHome: home,
      isAlive: () => true,
      verifyProcess: (pid, marker) => (marker === "supervisor.mjs" ? null : true),
      killPid: (pid) => killed.push(pid),
    });
    assert.deepEqual(killed, [222]);
    assert.deepEqual(remaining(home), { supervisor: false, state: false, stop: false });
  }
  // supervisor marker=true、宿主 marker=null → 已 verified，不被第二个 null 记为 unverifiable
  {
    const home = makeSamePidHome();
    const killed = [];
    stopSupervisor({
      dshHome: home,
      isAlive: () => true,
      verifyProcess: (pid, marker) => (marker === "supervisor.mjs" ? true : null),
      killPid: (pid) => killed.push(pid),
    });
    assert.deepEqual(killed, [222]);
    assert.deepEqual(remaining(home), { supervisor: false, state: false, stop: false });
  }
  // supervisor marker=false、宿主 marker=null → 无 verified 且存在不可校验 → 抛错，不杀不清理
  {
    const home = makeSamePidHome();
    const killed = [];
    assert.throws(
      () =>
        stopSupervisor({
          dshHome: home,
          isAlive: () => true,
          verifyProcess: (pid, marker) => (marker === "supervisor.mjs" ? false : null),
          killPid: (pid) => killed.push(pid),
        }),
      /无法校验网页版服务进程身份（pid 222）/,
    );
    assert.deepEqual(killed, []);
    assert.deepEqual(remaining(home), { supervisor: true, state: true, stop: true });
  }
  // 两个 marker 都明确 false → stale，不杀但清理陈旧文件
  {
    const home = makeSamePidHome();
    const killed = [];
    stopSupervisor({
      dshHome: home,
      isAlive: () => true,
      verifyProcess: () => false,
      killPid: (pid) => killed.push(pid),
    });
    assert.deepEqual(killed, []);
    assert.deepEqual(remaining(home), { supervisor: false, state: false, stop: false });
  }
});

test("⑩ supervisorAlreadyRunning / startSupervisor：true/null 视为已运行；false 视为陈旧并继续启动新 launcher", (t) => {
  const markerCalls = [];
  const verifyWith = (verdict) => (pid, marker) => {
    markerCalls.push([pid, marker]);
    return verdict;
  };

  assert.equal(supervisorAlreadyRunning({ supervisor: null }), false);
  assert.equal(supervisorAlreadyRunning({ supervisor: { pid: 0 } }), false);
  assert.equal(
    supervisorAlreadyRunning({ supervisor: { pid: 222 }, isAlive: () => false, verifyProcess: () => true }),
    false,
  );
  assert.equal(
    supervisorAlreadyRunning({ supervisor: { pid: 222 }, isAlive: () => true, verifyProcess: verifyWith(true) }),
    true,
  );
  assert.equal(
    supervisorAlreadyRunning({ supervisor: { pid: 222 }, isAlive: () => true, verifyProcess: verifyWith(null) }),
    true,
    "查询不可用（null）保守按已运行",
  );
  assert.equal(
    supervisorAlreadyRunning({ supervisor: { pid: 222 }, isAlive: () => true, verifyProcess: verifyWith(undefined) }),
    true,
    "查询不可用（undefined）保守按已运行",
  );
  assert.equal(
    supervisorAlreadyRunning({
      supervisor: { pid: 222 },
      isAlive: () => true,
      verifyProcess: () => {
        throw new Error("powershell down");
      },
    }),
    true,
    "身份校验抛出保守按已运行",
  );
  assert.equal(
    supervisorAlreadyRunning({ supervisor: { pid: 222 }, isAlive: () => true, verifyProcess: verifyWith(false) }),
    false,
    "PID 被复用 → 视为陈旧，不跳过启动",
  );
  assert.deepEqual(markerCalls[0], [222, "supervisor.mjs"], "supervisor 身份 marker 为 supervisor.mjs");

  // startSupervisor：launcher 缺失报错
  const emptyHome = tmpDir(t, "dsh-tray-bridge-cli-start-");
  assert.throws(() => startSupervisor({ dshHome: emptyHome }), /缺少启动器/);

  const home = tmpDir(t, "dsh-tray-bridge-cli-start-");
  mkdirSync(join(home, "tray-bridge"), { recursive: true });
  writeFileSync(webServiceLauncherPathFor(home), "vbs");
  writeFileSync(webServiceSupervisorPathFor(home), JSON.stringify({ pid: 222 }));
  writeFileSync(webServiceStopPathFor(home), JSON.stringify({ force: true }));

  // 身份 true → 返回 false（已运行），不拉起 WMI、不动停服请求
  let wmiCalls = 0;
  assert.equal(
    startSupervisor({
      dshHome: home,
      isAlive: () => true,
      verifyProcess: () => true,
      runPowerShell: () => {
        wmiCalls += 1;
        return { status: 0, stdout: "1" };
      },
    }),
    false,
  );
  assert.equal(wmiCalls, 0);
  assert.equal(existsSync(webServiceStopPathFor(home)), true, "已运行时不清停服请求");

  // 身份 null → 保守按已运行
  assert.equal(
    startSupervisor({
      dshHome: home,
      isAlive: () => true,
      verifyProcess: () => null,
      runPowerShell: () => {
        wmiCalls += 1;
        return { status: 0, stdout: "1" };
      },
    }),
    false,
  );
  assert.equal(wmiCalls, 0);

  // 身份 false（PID 复用）→ 视为陈旧，清旧停服请求并真正拉起新 launcher
  const scripts = [];
  assert.equal(
    startSupervisor({
      dshHome: home,
      isAlive: () => true,
      verifyProcess: () => false,
      runPowerShell: (script) => {
        scripts.push(script);
        return { status: 0, stdout: "4242" };
      },
    }),
    true,
  );
  assert.equal(scripts.length, 1);
  assert.match(scripts[0], /Win32_Process -MethodName Create/);
  assert.equal(existsSync(webServiceStopPathFor(home)), false, "陈旧 pid 继续启动前清掉旧停服请求");

  // 没有 supervisor 记录（None）也会正常拉起
  rmSync(webServiceSupervisorPathFor(home), { force: true });
  assert.equal(
    startSupervisor({
      dshHome: home,
      isAlive: () => true,
      verifyProcess: () => true,
      runPowerShell: () => {
        wmiCalls += 1;
        return { status: 0, stdout: "1" };
      },
    }),
    true,
  );
  assert.equal(wmiCalls, 1);
});

test("⑦ cmdInstall：生成 VBS 启动器为 UTF-16 LE + BOM，含非 ASCII 配置路径", async (t) => {
  const dshHome = tmpDir(t, "dsh-托盘桥-cli-home-");
  withDshHome(t, dshHome);
  const cwd = tmpDir(t, "dsh-tray-bridge-cli-cwd-");
  const calls = [];

  await cmdInstall({ cwd, port: "4000" }, makeDeps(cwd, calls));

  const raw = readFileSync(webServiceLauncherPathFor(dshHome));
  assert.ok(Buffer.isBuffer(raw));
  assert.equal(raw[0], 0xff, "VBS 首字节应为 BOM 0xFF");
  assert.equal(raw[1], 0xfe, "VBS 次字节应为 BOM 0xFE");
  const decoded = raw.subarray(2).toString("utf16le");
  assert.ok(decoded.includes('CreateObject("WScript.Shell")'), "VBS 应包含 WScript.Shell 创建逻辑");
  assert.ok(decoded.includes("sh.Run"), "VBS 应保留 sh.Run 启动逻辑");
  assert.ok(decoded.includes(webServiceConfigPathFor(dshHome)), "VBS 应包含配置文件完整路径");
  assert.ok(decoded.includes("dsh-tray-bridge"), "VBS 应包含 dsh-tray-bridge 路径片段");
  assert.ok(decoded.includes("托盘桥"), "VBS 应按 UTF-16 正确解码出中文路径片段");
});
