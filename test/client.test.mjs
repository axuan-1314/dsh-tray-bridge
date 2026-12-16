import test from "node:test";
import assert from "node:assert/strict";

let spec = null;
globalThis.window = { __ModuleLoader__: { load(entry) { spec = entry; } } };
await import("../client.js");

const ReactStub = {
  createElement: () => null,
  useState: () => [null, () => {}],
  useEffect: () => {},
  useRef: () => ({ current: true }),
  useCallback: (fn) => fn,
  Fragment: Symbol("Fragment"),
};
if (spec === null) throw new Error("client module did not register with __ModuleLoader__");
const mod = spec.factory((name) => {
  if (name === "react") return ReactStub;
  throw new Error("unexpected require: " + name);
});

const flush = () => new Promise((resolve) => setImmediate(resolve));

test("client 模块 id 与 exports：id=dsh-tray-bridge，require 只有 react，导出纯函数与组件", () => {
  assert.equal(spec.id, "dsh-tray-bridge");
  assert.equal(typeof mod.apply, "function");
  assert.deepEqual([...mod.inject], ["slots", "uiWorkspace"]);
  assert.equal(typeof mod.__pure.WebServiceSection, "function");
  assert.equal(mod.__pure.isWebModeState({ mode: "web" }), true);
  assert.equal(mod.__pure.isWebModeState({ status: "active" }), false);
  assert.equal(mod.__pure.isWebModeState(null), false);
  assert.equal(typeof mod.__pure.statusBody, "function");
  assert.equal(typeof mod.__pure.outdatedReason, "function");
  assert.equal(typeof mod.__pure.interpretActionResponse, "function");
  assert.equal(typeof mod.__pure.createBridgeStore, "function");
  assert.equal(typeof mod.__pure.markEnablePending, "function");
  assert.equal(typeof mod.__pure.markWebStopping, "function");
  assert.equal(mod.__pure.webBadgeFor({ status: "stopping" }).text, "正在退出…");
  assert.equal(mod.__pure.webBadgeFor({ mode: "web", status: "web" }).text, "运行中");
  assert.match(mod.__pure.statusBody({ status: "failed", message: "x" }), /x/);
  assert.match(mod.__pure.statusBody({ status: "active" }), /新建会话/);
  assert.match(mod.__pure.statusBody({ status: "outdated", version: "0.3.4", installedVersion: "0.3.4" }), /版本号同为 0\.3\.4.*没有升版本号/);
  assert.match(mod.__pure.statusBody({ status: "outdated", version: "0.3.4", installedVersion: "0.3.3" }), /已安装副本是 0\.3\.3，当前插件是 0\.3\.4/);
  assert.equal(
    mod.__pure.statusBody({ status: "outdated" }),
    "插件更新过，安装副本与当前版本不一致。重新启用后才会用上新版托盘桥。",
  );
  assert.equal(
    mod.__pure.activationCopyFor({ status: "outdated", version: "0.3.4", installedVersion: "0.3.3" }).body,
    "已安装副本是 0.3.3，当前插件是 0.3.4。重新启用后才会用上新版托盘桥。",
  );
  assert.match(mod.__pure.statusBody({ mode: "web", status: "web" }), /网页版服务正在运行/);
  assert.match(mod.__pure.statusBody({ mode: "web", status: "stopping" }), /正在退出网页版服务/);
  assert.doesNotThrow(() => JSON.stringify(mod.__pure.statusBody({ status: "stopping" })));
});

test("插件页引导纯函数：详情徽章、激活文案、启用按钮文案、subject 过滤", () => {
  assert.equal(mod.__pure.isTrayBridgeSubject({ kind: "bundle", pkg: { name: "dsh-tray-bridge" } }), true);
  assert.equal(mod.__pure.isTrayBridgeSubject({ kind: "row", pkg: { name: "dsh-tray-bridge" }, row: { rowId: "dsh-tray-bridge" } }), true);
  assert.equal(mod.__pure.isTrayBridgeSubject({ kind: "bundle", pkg: { name: "other-plugin" } }), false);
  assert.equal(mod.__pure.isTrayBridgeSubject({ kind: "item", id: "dsh-tray-bridge" }), false);
  assert.equal(mod.__pure.isTrayBridgeSubject(null), false);

  assert.deepEqual(mod.__pure.detailBadgeFor({ status: "active" }), { text: "壳内桥已启用", cls: "dtb-badge dtb-badgeOn" });
  assert.equal(mod.__pure.detailBadgeFor({ status: "inactive" }).text, "壳内桥未启用");
  assert.equal(mod.__pure.detailBadgeFor({ status: "outdated" }).text, "需要重新启用");
  assert.equal(mod.__pure.detailBadgeFor({ status: "failed" }).text, "上次启用失败");
  assert.equal(mod.__pure.detailBadgeFor({ status: "pending" }).text, "正在启用…");
  assert.equal(mod.__pure.detailBadgeFor({ status: "unrecognized" }).text, "找不到安装");

  assert.equal(mod.__pure.enableLabelFor({ status: "inactive" }), "启用托盘桥并重启 DSH");
  assert.equal(mod.__pure.enableLabelFor({ status: "failed" }), "重新启用托盘桥并重启 DSH");
  assert.equal(mod.__pure.enableLabelFor({ status: "outdated" }), "重新启用托盘桥并重启 DSH");

  const inactive = mod.__pure.activationCopyFor({ status: "inactive" });
  assert.match(inactive.title, /还需要启用壳内桥/);
  assert.match(inactive.actionLabel, /启用托盘桥并重启 DSH/);
  const failed = mod.__pure.activationCopyFor({ status: "failed", message: "boom" });
  assert.equal(failed.body, "未启用。上次启用没有完成：boom。可以再试一次。");
  assert.equal(mod.__pure.activationCopyFor({ status: "failed" }).body, "未启用。上次启用没有完成。可以再试一次。");
  assert.equal(mod.__pure.activationCopyFor({ status: "pending" }).actionLabel, null);
  assert.equal(mod.__pure.activationCopyFor({ status: "unrecognized" }).actionLabel, null);

  assert.equal(typeof mod.__pure.ActivationEntry, "function");
  assert.equal(typeof mod.__pure.DetailBadgeEntry, "function");
  assert.equal(typeof mod.__pure.DetailSectionEntry, "function");
  assert.match(mod.__pure.CSS_TEXT, /dtb-modalBackdrop/);
  assert.match(mod.__pure.CSS_TEXT, /dtb-badgeWarn/);
});

test("interpretActionResponse：409 确认 / 错误 / 成功 统一归一化", () => {
  assert.deepEqual(
    mod.__pure.interpretActionResponse({ status: 200, ok: true, body: { ok: true, pending: true, message: "m" } }),
    { kind: "ok", body: { ok: true, pending: true, message: "m" } },
  );
  assert.deepEqual(
    mod.__pure.interpretActionResponse({
      status: 409,
      ok: false,
      body: { ok: false, reason: "active-work", activeWork: 2, message: "有 2 个活跃任务" },
    }),
    { kind: "confirm", message: "有 2 个活跃任务", activeWork: 2 },
  );
  assert.equal(
    mod.__pure.interpretActionResponse({ status: 409, ok: false, body: { reason: "active-work", activeWork: 1 } }, "fallback")
      .message,
    "fallback",
  );
  assert.deepEqual(
    mod.__pure.interpretActionResponse({ status: 500, ok: false, body: { message: "boom" } }),
    { kind: "error", message: "boom" },
  );
  assert.deepEqual(mod.__pure.interpretActionResponse({ status: 502, ok: false, body: null }), {
    kind: "error",
    message: "HTTP 502",
  });
});

test("状态迁移：markEnablePending / markWebStopping 不改原快照，null 原样返回", () => {
  const snap = { status: "inactive", canEnable: true };
  const pending = mod.__pure.markEnablePending(snap, "准备中");
  assert.equal(pending.status, "pending");
  assert.equal(pending.pending, true);
  assert.equal(pending.canEnable, false);
  assert.equal(pending.message, "准备中");
  assert.equal(snap.status, "inactive", "原对象不被修改");
  assert.equal(mod.__pure.markEnablePending(null, "x"), null);

  const stopping = mod.__pure.markWebStopping({ mode: "web", status: "web" });
  assert.equal(stopping.status, "stopping");
  assert.equal(stopping.mode, "web");
  assert.equal(mod.__pure.markWebStopping(null), null);
});

test("createBridgeStore：多订阅者共用一次 /state 请求与定时器；停服后忽略旧状态/失败；全部退订清定时器", async () => {
  const requests = [];
  let respond = async () => ({ ok: true, status: 200, body: { ok: true, status: "inactive" } });
  const timers = [];
  const cleared = [];
  const store = mod.__pure.createBridgeStore({
    pollMs: 1234,
    fetch: async (path, init) => {
      requests.push({ path, init });
      return await respond();
    },
    setInterval: (fn, ms) => {
      const handle = { fn, ms };
      timers.push(handle);
      return handle;
    },
    clearInterval: (handle) => cleared.push(handle),
  });

  const seen = [];
  const unsubA = store.subscribe(() => seen.push("a"));
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 1234);
  await flush();
  assert.equal(requests.length, 1);
  assert.match(requests[0].path, /\/state$/);
  assert.equal(store.view().snap.status, "inactive");
  assert.ok(seen.includes("a"));

  const unsubB = store.subscribe(() => seen.push("b"));
  assert.equal(requests.length, 1, "第二订阅者不重复请求");
  assert.equal(timers.length, 1, "第二订阅者不新增定时器");

  // 轮询返回旧快照 → 两个订阅者都收到通知
  respond = async () => ({ ok: true, status: 200, body: { ok: true, status: "active" } });
  await store.refresh();
  assert.equal(store.view().snap.status, "active");
  assert.ok(seen.includes("a") && seen.includes("b"));

  // 停服确认后：旧状态与网络失败都不再覆盖界面、不报红
  respond = async () => ({ ok: true, status: 200, body: { ok: true, mode: "web", status: "web", activeWork: 0 } });
  await store.refresh();
  store.setSnap((prev) => mod.__pure.markWebStopping(prev));
  assert.equal(store.view().snap.status, "stopping");
  await store.refresh();
  assert.equal(store.view().snap.status, "stopping");
  respond = async () => {
    throw new Error("host gone");
  };
  await store.refresh();
  assert.equal(store.view().snap.status, "stopping");
  assert.equal(store.view().loadError, "");

  unsubA();
  assert.equal(cleared.length, 0, "仍有订阅者时保留定时器");
  unsubB();
  assert.deepEqual(cleared, [timers[0]]);
});

test("createBridgeStore：非停服态加载失败会记录 loadError，恢复后清空", async () => {
  let respond = async () => ({ ok: false, status: 503, body: null });
  const store = mod.__pure.createBridgeStore({
    fetch: async () => await respond(),
    setInterval: () => 1,
    clearInterval: () => {},
  });
  const unsubscribe = store.subscribe(() => {});
  await flush();
  assert.match(store.view().loadError, /HTTP 503/);
  respond = async () => ({ ok: true, status: 200, body: { ok: true, status: "active" } });
  await store.refresh();
  assert.equal(store.view().snap.status, "active");
  assert.equal(store.view().loadError, "");
  unsubscribe();
});

test("createActionPoller：首次 bootstrap 对齐游标不补发；之后执行 new-session 并推进游标；reset 重对齐", async () => {
  const bodies = [
    { actionLastSeq: 3, actions: [{ seq: 1, action: "new-session" }], actionReset: false },
    { actionLastSeq: 4, actions: [{ seq: 4, action: "new-session" }], actionReset: false },
    { actionLastSeq: 1, actions: [{ seq: 1, action: "new-session" }], actionReset: true },
    { actionLastSeq: 2, actions: [{ seq: 2, action: "new-session" }], actionReset: false },
  ];
  const urls = [];
  let i = 0;
  const fetchStub = async (url) => {
    urls.push(url);
    const body = bodies[i] ?? bodies[bodies.length - 1];
    i += 1;
    return { ok: true, json: async () => body };
  };
  const actions = [];
  const poller = mod.__pure.createActionPoller({ fetch: fetchStub, onAction: (a) => actions.push(a) });
  await poller._tick();
  assert.equal(actions.length, 0, "bootstrap 不补发");
  assert.equal(poller.snapshot().cursor, 3);

  await poller._tick();
  assert.deepEqual(actions, ["new-session"]);
  assert.equal(poller.snapshot().cursor, 4);

  await poller._tick();
  assert.equal(actions.length, 1, "actionReset 不给旧游标补发");
  assert.equal(poller.snapshot().cursor, 1);

  await poller._tick();
  assert.equal(actions.length, 2);
  assert.match(urls[1], /afterAction=3/);
  poller.stop();
  assert.equal(poller.snapshot().stopped, true);
});

test("executeAction：new-session → uiWorkspace.startSession(undefined)；未知动作忽略", () => {
  let calls = 0;
  mod.__runtime.uiWorkspace = { startSession: (arg) => { calls += 1; assert.equal(arg, undefined); } };
  mod.__pure.executeAction("new-session");
  mod.__pure.executeAction("restart");
  mod.__pure.executeAction("new-session");
  assert.equal(calls, 2);
});

function makeApplyContext() {
  const registrations = [];
  const injected = [];
  const cleanups = [];
  const ctx = {
    get: (key) => (key === "uiWorkspace" ? { startSession() {} } : undefined),
    slots: {
      inject(name, callback) {
        injected.push(name);
        callback();
      },
      register(meta, component) {
        registrations.push({ meta, component });
      },
    },
    effect(callback) {
      const cleanup = callback();
      if (typeof cleanup === "function") cleanups.push(cleanup);
    },
  };
  return { ctx, registrations, injected, cleanups };
}

test("apply（桌面端）：只注册插件页三个官方插槽，不注册 settings.section；启动 poll 并由 effect 清理", async () => {
  const { ctx, registrations, injected, cleanups } = makeApplyContext();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({ actionLastSeq: 0, actions: [], actionReset: false }),
  });
  try {
    mod.apply(ctx);
    await flush();
    assert.deepEqual(injected, ["plugins.bundle.activation", "plugins.detail.badge", "plugins.detail.section"]);
    assert.equal(registrations.length, 3);
    assert.equal(registrations.some((entry) => entry.meta.name === "settings.section"), false);

    const activation = registrations.find((entry) => entry.meta.name === "plugins.bundle.activation");
    assert.equal(activation.meta.key, "dsh-tray-bridge");
    assert.equal(activation.component, mod.__pure.ActivationEntry);

    const badge = registrations.find((entry) => entry.meta.name === "plugins.detail.badge");
    assert.equal(badge.meta.id, "dsh-tray-bridge.badge");
    assert.equal(badge.component, mod.__pure.DetailBadgeEntry);

    const detail = registrations.find((entry) => entry.meta.name === "plugins.detail.section");
    assert.equal(detail.meta.id, "dsh-tray-bridge.section");
    assert.equal(detail.component, mod.__pure.DetailSectionEntry);

    assert.equal(cleanups.length, 1);
    cleanups[0]();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("apply（web profile）：/state 返回 mode=web 时追加注册「托盘桥」设置页（网页版服务退出入口）", async () => {
  const { ctx, registrations, injected, cleanups } = makeApplyContext();
  const originalFetch = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    const body = String(url).includes("/state")
      ? { ok: true, mode: "web", status: "web", activeWork: 0 }
      : { actionLastSeq: 0, actions: [], actionReset: false };
    return { ok: true, json: async () => body };
  };
  try {
    mod.apply(ctx);
    await flush();
    assert.deepEqual(injected, ["plugins.bundle.activation", "plugins.detail.badge", "plugins.detail.section", "settings.section"]);
    assert.equal(registrations.length, 4);
    const section = registrations.find((entry) => entry.meta.name === "settings.section");
    assert.equal(section.meta.id, "dsh-tray-bridge");
    assert.equal(section.meta.order, 16);
    assert.equal(section.meta.label(), "托盘桥");
    assert.equal(section.component, mod.__pure.WebServiceSection);
    assert.ok(urls.some((url) => url.endsWith("/state")));
    assert.equal(cleanups.length, 1);
    cleanups[0]();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("apply（web profile）：/state 检测返回前已清理则不再注册 settings.section", async () => {
  const { ctx, registrations, cleanups } = makeApplyContext();
  const originalFetch = globalThis.fetch;
  let releaseState = null;
  globalThis.fetch = async (url) => {
    if (String(url).includes("/state")) {
      return await new Promise((resolve) => {
        releaseState = () => resolve({ ok: true, json: async () => ({ ok: true, mode: "web" }) });
      });
    }
    return { ok: true, json: async () => ({ actionLastSeq: 0, actions: [], actionReset: false }) };
  };
  try {
    mod.apply(ctx);
    await flush();
    assert.equal(typeof releaseState, "function");
    cleanups[0]();
    releaseState();
    await flush();
    assert.equal(registrations.some((entry) => entry.meta.name === "settings.section"), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
