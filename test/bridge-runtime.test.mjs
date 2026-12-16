// test/bridge-runtime.test.mjs —— 壳内 bridge 启动期运行时设置（纯逻辑，electron 用替身）。
//
// 钉两件「后台通知/声音」的前置条件：
//   ① Windows AUMID 固定为开始菜单快捷方式 AppID（com.deepseek.dsh）——Electron 默认
//      随机 AUMID 会让系统通知不归到 DSH 名下；
//   ② 每个 BrowserWindow 的 webContents 都关掉 backgroundThrottling——否则最小化/
//      遮挡时 Chromium 降频定时器，client 的 1s 轮询与系统通知会迟到。
//
// 失败隔离：electron 缺 API / 抛错只记日志，不影响宿主（bridge 是锦上添花型模块）。

import test from "node:test";
import assert from "node:assert/strict";

import { APP_USER_MODEL_ID, installRuntimeHooks } from "../bridge/runtime.js";

function makeHarness(options = {}) {
  const calls = [];
  const listeners = new Map();
  const errors = [];
  const windows = [];
  const makeWindow = (id) => ({
    id,
    webContents: {
      setBackgroundThrottling(value) {
        if (options.throttleThrows === true) throw new Error("throttle boom");
        calls.push(["throttle", id, value]);
      },
    },
  });
  windows.push(makeWindow("existing"));
  const app = {
    setAppUserModelId(id) {
      if (options.aumidThrows === true) throw new Error("aumid boom");
      calls.push(["aumid", id]);
    },
    on(name, listener) {
      listeners.set(name, listener);
    },
    whenReady() {
      return Promise.resolve();
    },
  };
  const BrowserWindow = {
    getAllWindows() {
      if (options.getAllThrows === true) throw new Error("windows boom");
      return windows;
    },
  };
  return {
    calls,
    listeners,
    errors,
    windows,
    app,
    BrowserWindow,
    logger: { error: (...args) => errors.push(args) },
    makeWindow,
  };
}

async function drain() {
  for (let i = 0; i < 3; i++) await Promise.resolve();
}

test("① AUMID 固定为 com.deepseek.dsh，且早于窗口钩子生效", () => {
  const h = makeHarness();
  installRuntimeHooks({ app: h.app, BrowserWindow: h.BrowserWindow }, h.logger);
  assert.equal(APP_USER_MODEL_ID, "com.deepseek.dsh");
  assert.deepEqual(h.calls[0], ["aumid", "com.deepseek.dsh"], "AUMID 必须最先设置（通知归组的前提）");
});

test("② 已存在窗口与后创建窗口都关闭 backgroundThrottling", async () => {
  const h = makeHarness();
  installRuntimeHooks({ app: h.app, BrowserWindow: h.BrowserWindow }, h.logger);
  await drain();
  assert.deepEqual(h.calls.filter((c) => c[0] === "throttle"), [["throttle", "existing", false]], "whenReady 时应兜底已有窗口");

  const created = h.makeWindow("created");
  h.listeners.get("browser-window-created")(null, created);
  assert.deepEqual(h.calls.filter((c) => c[0] === "throttle").at(-1), ["throttle", "created", false], "后创建窗口由事件钩子接管");
});

test("③ 缺 API / 抛错只记日志，不向调用方抛错", async () => {
  const h = makeHarness({ aumidThrows: true, throttleThrows: true, getAllThrows: true });
  const result = installRuntimeHooks({ app: h.app, BrowserWindow: h.BrowserWindow }, h.logger);
  await drain();
  assert.equal(typeof result.keepRendererActive, "function");
  assert.ok(h.errors.length >= 2, "两类失败都应落日志（AUMID + 节流/取窗口）");
  assert.doesNotThrow(() => result.keepRendererActive(null));
  assert.doesNotThrow(() => result.keepRendererActive({}));

  // 连 app 都缺 → 明确抛错（bridge 外层会 catch 并记日志，不静默半初始化）。
  assert.throws(() => installRuntimeHooks({}, h.logger), /electron\.app is required/);
});
