// test/web-service-cli.test.mjs —— 网页版服务 CLI：重装编排、启动失败上报与安全打开浏览器。

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { webServiceConfigPathFor, webServiceLauncherPathFor } from "../bridge/web-service-state.js";
import { browserOpenSpec, cmdInstall, cmdOpen, encodeVbsLauncher } from "../scripts/web-service.mjs";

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
