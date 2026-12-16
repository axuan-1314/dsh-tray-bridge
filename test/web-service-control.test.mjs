// test/web-service-control.test.mjs —— 壳内 bridge 的按需拉起 / 更新握手停服（无 electron 依赖）。

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildWebServiceWmiScript,
  launchWebServiceSync,
  requestGracefulStopSync,
} from "../bridge/web-service-control.js";
import {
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
