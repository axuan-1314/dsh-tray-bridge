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

test("outdatedReason：优先使用宿主 installDetail；无 installDetail 或为空白时保留原三个分支", () => {
  const detail = "main.js 中的桥片段形状不可识别（重新启用会被拒绝；需人工恢复官方 main.js 或更新插件）";
  assert.equal(
    mod.__pure.outdatedReason({ status: "outdated", version: "0.3.6", installedVersion: "0.3.6", installDetail: detail }),
    detail,
  );
  assert.equal(
    mod.__pure.statusBody({ status: "outdated", version: "0.3.6", installedVersion: "0.3.6", installDetail: detail }),
    detail,
  );
  assert.equal(
    mod.__pure.activationCopyFor({ status: "outdated", version: "0.3.6", installedVersion: "0.3.6", installDetail: detail }).body,
    detail,
  );
  // installDetail 缺失或只有空白 → 回退原有三个分支。
  assert.match(
    mod.__pure.outdatedReason({ status: "outdated", version: "0.3.6", installedVersion: "0.3.6", installDetail: "   " }),
    /版本号同为 0\.3\.6.*没有升版本号/,
  );
  assert.match(
    mod.__pure.outdatedReason({ status: "outdated", version: "0.3.6", installedVersion: "0.3.5", installDetail: "" }),
    /已安装副本是 0\.3\.5，当前插件是 0\.3\.6/,
  );
  assert.equal(
    mod.__pure.outdatedReason({ status: "outdated" }),
    "插件更新过，安装副本与当前版本不一致。重新启用后才会用上新版托盘桥。",
  );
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

test("createBridgeStore：在途 /state 不会覆盖本地 pending", async () => {
  let releaseFirst;
  let calls = 0;
  const store = mod.__pure.createBridgeStore({
    fetch: async () => {
      calls += 1;
      if (calls === 1) return await new Promise((resolve) => { releaseFirst = resolve; });
      return { ok: true, status: 200, body: { ok: true, status: "outdated" } };
    },
    setInterval: () => 1,
    clearInterval: () => {},
  });
  const unsub = store.subscribe(() => {});
  assert.equal(calls, 1);
  store.setSnap((prev) => mod.__pure.markEnablePending({ ok: true, status: "outdated", activeWork: 0 }, "restarting"));
  assert.equal(store.view().snap.status, "pending");
  releaseFirst({ ok: true, status: 200, body: { ok: true, status: "outdated" } });
  await flush();
  assert.equal(store.view().snap.status, "pending");
  unsub();
});

test("statusBody：web 模式 autoExitWhenPageClosed=true 时说明会自动退出", () => {
  assert.equal(typeof mod.__pure.webServiceStatusText, "function");
  assert.equal(typeof mod.__pure.webServiceSubtitle, "function");
  const enabled = mod.__pure.statusBody({ mode: "web", status: "web", autoExitWhenPageClosed: true, idleGraceMs: 60000 });
  assert.match(enabled, /自动退出/);
  assert.match(enabled, /60 秒/);
  assert.doesNotMatch(enabled, /不会自动停止/);
  const disabled = mod.__pure.statusBody({ mode: "web", status: "web", autoExitWhenPageClosed: false });
  assert.match(disabled, /关闭浏览器标签不会自动停止服务/);

  assert.match(mod.__pure.webServiceSubtitle({ autoExitWhenPageClosed: true, idleGraceMs: 60000 }), /自动退出/);
  assert.match(mod.__pure.webServiceSubtitle({ autoExitWhenPageClosed: false }), /不会自动停止/);
  assert.equal(mod.__pure.webServiceSubtitle({ autoExitWhenPageClosed: true }), mod.__pure.webServiceSubtitle({ autoExitWhenPageClosed: true, idleGraceMs: 60000 }));
});

test("web 模式隔离：shouldHideDesktopSlots 对 web 快照返回 true、桌面 false", () => {
  assert.equal(typeof mod.__pure.shouldHideDesktopSlots, "function");
  assert.equal(mod.__pure.shouldHideDesktopSlots({ mode: "web", status: "web" }), true);
  assert.equal(mod.__pure.shouldHideDesktopSlots({ status: "active" }), false);
  assert.equal(mod.__pure.shouldHideDesktopSlots(null), false);
});

test("primaryActionVisible：确认区存在时主操作按钮不可见", () => {
  assert.equal(typeof mod.__pure.primaryActionVisible, "function");
  assert.equal(mod.__pure.primaryActionVisible({ confirm: null }, true), true);
  assert.equal(mod.__pure.primaryActionVisible({ confirm: { action: "enable", message: "x" } }, true), false);
  assert.equal(mod.__pure.primaryActionVisible({ confirm: null }, false), false);
});

test("fetchJson：附带超时 signal 且挂起请求会超时失败；调用方自带 signal 不被覆盖", async () => {
  // 挂起请求仅靠 AbortSignal.timeout 触发失败，没有其他真实句柄；保活事件循环避免 Node 22 测试运行器提前判定未决 Promise。
  const keepAlive = setInterval(() => {}, 1000);
  const originalFetch = globalThis.fetch;
  const seenSignals = [];
  globalThis.fetch = async (path, init) => {
    seenSignals.push(init?.signal);
    if (String(path).endsWith("/hang")) {
      return await new Promise((resolve, reject) => {
        const signal = init?.signal;
        if (!signal) {
          reject(new Error("缺少超时 signal"));
          return;
        }
        signal.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), { once: true });
      });
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  try {
    await assert.rejects(() => mod.__pure.fetchJson("/api/hang", {}, 20), /网络不可达/);
    assert.ok(seenSignals[0] instanceof AbortSignal, "fetchJson 自动附带 AbortSignal.timeout");
    assert.equal(seenSignals[0].aborted, true, "短超时后 signal 已中止");

    const controller = new AbortController();
    const res = await mod.__pure.fetchJson("/api/ok", { signal: controller.signal }, 20);
    assert.equal(res.ok, true);
    assert.equal(seenSignals[1], controller.signal, "调用方自带 signal 不被覆盖");
  } finally {
    clearInterval(keepAlive);
    globalThis.fetch = originalFetch;
  }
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
  assert.match(urls[0], /afterAction=0/);
  assert.match(urls[0], /[?&]bootstrap=1/);
  assert.match(urls[1], /afterAction=3/);
  assert.doesNotMatch(urls[1], /bootstrap=1/);
  poller.stop();
  assert.equal(poller.snapshot().stopped, true);
});

test("createActionPoller：bootstrap 使用 deliveredSeq 对齐，不跳过未交付指令", async () => {
  const bodies = [
    { actions: [], actionLastSeq: 5, deliveredSeq: 3, actionReset: false },
    {
      actions: [
        { seq: 4, action: "new-session" },
        { seq: 5, action: "new-session" },
      ],
      actionLastSeq: 5,
      actionReset: false,
    },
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
  assert.equal(poller.snapshot().cursor, 3, "bootstrap 对齐 deliveredSeq 而非 actionLastSeq");
  assert.match(urls[0], /[?&]bootstrap=1/);

  await poller._tick();
  assert.deepEqual(actions, ["new-session", "new-session"], "未交付的 seq=4/5 都要交付");
  assert.equal(poller.snapshot().cursor, 5);
  assert.match(urls[1], /afterAction=3/);
  assert.doesNotMatch(urls[1], /bootstrap=1/);
  poller.stop();
});

test("createActionPoller：一次 /poll 挂起超时后释放 inFlight，下一拍继续交付", async () => {
  // 第二次请求仅靠 AbortSignal.timeout 触发失败，没有其他真实句柄；保活事件循环避免 Node 22 测试运行器提前判定未决 Promise。
  const keepAlive = setInterval(() => {}, 1000);
  try {
    const signals = [];
    let calls = 0;
    const fetchStub = async (url, init) => {
      calls += 1;
      const signal = init?.signal;
      signals.push(signal);
      if (calls === 1) {
        return { ok: true, json: async () => ({ actions: [], actionLastSeq: 0, actionReset: false }) };
      }
      if (calls === 2) {
        return await new Promise((resolve, reject) => {
          if (!signal) {
            reject(new Error("缺少超时 signal"));
            return;
          }
          signal.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), { once: true });
        });
      }
      return {
        ok: true,
        json: async () => ({ actions: [{ seq: 1, action: "new-session" }], actionLastSeq: 1, actionReset: false }),
      };
    };
    const actions = [];
    const poller = mod.__pure.createActionPoller({
      fetch: fetchStub,
      fetchTimeoutMs: 20,
      onAction: (a) => actions.push(a),
    });
    await poller._tick();
    assert.equal(poller.snapshot().bootstrapped, true, "第一次成功 bootstrap");
    assert.equal(calls, 1);
    assert.ok(signals[0] instanceof AbortSignal, "每次 tick 附带超时 signal");

    const startedAt = Date.now();
    await poller._tick();
    assert.equal(calls, 2);
    assert.ok(signals[1] instanceof AbortSignal, "第二次 tick 也有超时 signal");
    assert.equal(signals[1].aborted, true, "挂起请求被超时 signal 中止");
    assert.notEqual(signals[0], signals[1], "每次 tick 生成新的 timeout signal");
    assert.ok(Date.now() - startedAt < 2000, "未等待默认超时");

    await poller._tick();
    assert.equal(calls, 3, "超时后 inFlight 已释放，下一拍继续请求");
    assert.notEqual(signals[1], signals[2]);
    assert.deepEqual(actions, ["new-session"]);
    assert.equal(poller.snapshot().cursor, 1);
    assert.equal(poller.snapshot().stopped, false);
    poller.stop();
  } finally {
    clearInterval(keepAlive);
  }
});

test("executeAction：new-session → uiWorkspace.startSession(undefined)；未知动作忽略", () => {
  let calls = 0;
  mod.__runtime.uiWorkspace = { startSession: (arg) => { calls += 1; assert.equal(arg, undefined); } };
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => {
    warnings.push(args.map(String).join(" "));
  };
  try {
    mod.__pure.executeAction("new-session");
    mod.__pure.executeAction("restart");
    mod.__pure.executeAction("new-session");
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(calls, 2);
  assert.equal(warnings.length, 1, "未知动作仅告警一次");
  assert.match(warnings[0], /未知托盘指令/);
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

test("apply（web profile）：检测到 mode=web 后停止 /poll 定时器", async () => {
  const originalFetch = globalThis.fetch;
  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;
  const urls = [];
  const intervalCallbacks = [];
  const cleared = [];
  const fakeHandle = { fakeHandle: true };
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    const body = String(url).includes("/state")
      ? { ok: true, mode: "web", status: "web", activeWork: 0, autoExitWhenPageClosed: true, idleGraceMs: 60000 }
      : { actions: [], actionLastSeq: 0, actionReset: false };
    return { ok: true, json: async () => body };
  };
  globalThis.setInterval = (fn) => {
    intervalCallbacks.push(fn);
    return fakeHandle;
  };
  globalThis.clearInterval = (handle) => {
    cleared.push(handle);
  };
  const { ctx, cleanups } = makeApplyContext();
  try {
    mod.apply(ctx);
    await flush();
    assert.ok(intervalCallbacks.length >= 1, "启动了 /poll 定时器");
    assert.ok(cleared.includes(fakeHandle), "检测到 web mode 后清掉了 /poll 定时器");
    const pollCount = () => urls.filter((url) => url.includes("/poll")).length;
    const before = pollCount();
    for (const fn of intervalCallbacks) fn();
    await flush();
    assert.equal(pollCount(), before, "手动触发已捕获的 interval 回调不会再发 /poll");
    assert.equal(cleanups.length, 1);
    cleanups[0]();
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.setInterval = originalSetInterval;
    globalThis.clearInterval = originalClearInterval;
  }
});

test("apply（web profile，宿主无 slots）：/state 探测到 web 仍停止 /poll 定时器，不注册 settings.section", async () => {
  const originalFetch = globalThis.fetch;
  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;
  const urls = [];
  const intervalCallbacks = [];
  const cleared = [];
  const fakeHandle = { fakeHandle: true };
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    const body = String(url).includes("/state")
      ? { ok: true, mode: "web", status: "web", activeWork: 0, autoExitWhenPageClosed: true, idleGraceMs: 60000 }
      : { actions: [], actionLastSeq: 0, actionReset: false };
    return { ok: true, json: async () => body };
  };
  globalThis.setInterval = (fn) => {
    intervalCallbacks.push(fn);
    return fakeHandle;
  };
  globalThis.clearInterval = (handle) => {
    cleared.push(handle);
  };
  const { ctx, registrations, injected, cleanups } = makeApplyContext();
  delete ctx.slots;
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => {
    warnings.push(args.map(String).join(" "));
  };
  try {
    mod.apply(ctx);
    await flush();
    assert.ok(
      warnings.some((line) => line.includes("未提供 slots")),
      "无 slots 时记录告警",
    );
    assert.ok(intervalCallbacks.length >= 1, "启动了 /poll 定时器");
    assert.ok(urls.some((url) => String(url).endsWith("/state")), "无 slots 时仍探测 /state");
    assert.ok(cleared.includes(fakeHandle), "无 slots 仍检测到 web mode 后清掉 /poll 定时器");
    assert.equal(registrations.length, 0, "无 slots 不注册 settings.section");
    assert.deepEqual(injected, []);
    const pollCount = () => urls.filter((url) => url.includes("/poll")).length;
    const before = pollCount();
    for (const fn of intervalCallbacks) fn();
    await flush();
    assert.equal(pollCount(), before, "手动触发已捕获的 interval 回调不会再发 /poll");
    assert.equal(cleanups.length, 1);
    cleanups[0]();
  } finally {
    console.warn = originalWarn;
    globalThis.fetch = originalFetch;
    globalThis.setInterval = originalSetInterval;
    globalThis.clearInterval = originalClearInterval;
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

// ── 测试用 React hook runtime：真正执行组件、支持重渲染与 effect cleanup ────────
function createHookRuntime() {
  const Fragment = Symbol("Fragment");
  const instances = new Map();
  let visited = new Set();
  let rendering = null;
  let pendingEffects = [];
  let lastTree = null;
  let rootElement = null;
  let mounted = false;
  let scheduled = false;

  function depsChanged(prev, next) {
    if (!Array.isArray(prev) || !Array.isArray(next)) return true;
    if (prev.length !== next.length) return true;
    for (let i = 0; i < prev.length; i += 1) {
      if (!Object.is(prev[i], next[i])) return true;
    }
    return false;
  }

  function createElement(type, props, ...children) {
    const finalProps = { ...(props ?? {}) };
    if (children.length === 1) finalProps.children = children[0];
    else if (children.length > 1) finalProps.children = children;
    return { type, props: finalProps };
  }

  function hookSlot() {
    const inst = rendering;
    const idx = inst.index;
    inst.index += 1;
    return { inst, idx, slot: inst.hooks[idx] };
  }

  function unmountInstance(inst) {
    for (const hook of inst.hooks) {
      if (hook && hook.kind === "effect" && typeof hook.cleanup === "function") {
        const cleanup = hook.cleanup;
        hook.cleanup = null;
        try {
          cleanup();
        } catch {
          /* 单个 cleanup 异常不影响其余清理 */
        }
      }
    }
    instances.delete(inst.path);
  }

  function scheduleRender() {
    if (!mounted || scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      if (!scheduled) return;
      scheduled = false;
      if (mounted) render();
    });
  }

  const React = {
    Fragment,
    createElement,
    useState(initial) {
      const { inst, idx, slot } = hookSlot();
      if (!slot || slot.kind !== "state") {
        inst.hooks[idx] = { kind: "state", value: typeof initial === "function" ? initial() : initial };
      }
      const hook = inst.hooks[idx];
      const setState = (update) => {
        if (!instances.has(inst.path)) return;
        const next = typeof update === "function" ? update(hook.value) : update;
        if (Object.is(next, hook.value)) return;
        hook.value = next;
        scheduleRender();
      };
      return [hook.value, setState];
    },
    useRef(initial) {
      const { inst, idx, slot } = hookSlot();
      if (!slot || slot.kind !== "ref") inst.hooks[idx] = { kind: "ref", current: initial };
      return inst.hooks[idx];
    },
    useCallback(fn, deps) {
      const { inst, idx, slot } = hookSlot();
      if (!slot || slot.kind !== "callback" || depsChanged(slot.deps, deps)) {
        inst.hooks[idx] = { kind: "callback", fn, deps };
      }
      return inst.hooks[idx].fn;
    },
    useEffect(effect, deps) {
      const { inst, idx, slot } = hookSlot();
      if (!slot || slot.kind !== "effect") {
        inst.hooks[idx] = { kind: "effect", deps, cleanup: null };
        pendingEffects.push({ inst, idx, effect, prevCleanup: null });
      } else if (depsChanged(slot.deps, deps)) {
        const prevCleanup = slot.cleanup;
        slot.deps = deps;
        slot.cleanup = null;
        pendingEffects.push({ inst, idx, effect, prevCleanup });
      }
    },
  };

  function getInstance(path, type) {
    let inst = instances.get(path);
    if (!inst || inst.type !== type) {
      if (inst) unmountInstance(inst);
      inst = { path, type, hooks: [], index: 0 };
      instances.set(path, inst);
    }
    return inst;
  }

  function expandChildren(children, path, out) {
    if (children === null || children === undefined || typeof children === "boolean") return;
    if (Array.isArray(children)) {
      for (let i = 0; i < children.length; i += 1) expandNode(children[i], `${path}.${i}`, out);
      return;
    }
    expandNode(children, path, out);
  }

  function expandNode(element, path, out) {
    if (element === null || element === undefined || typeof element === "boolean") return;
    if (typeof element === "string" || typeof element === "number") {
      out.push({ text: String(element) });
      return;
    }
    if (Array.isArray(element)) {
      expandChildren(element, path, out);
      return;
    }
    if (typeof element !== "object") return;
    if (element.type === Fragment) {
      expandChildren(element.props?.children, `${path}F`, out);
      return;
    }
    if (typeof element.type === "function") {
      const inst = getInstance(path, element.type);
      visited.add(inst);
      const previous = rendering;
      rendering = inst;
      inst.index = 0;
      let output;
      try {
        output = element.type(element.props);
      } finally {
        rendering = previous;
      }
      expandChildren(output, `${path}/${element.type.name || "fn"}`, out);
      return;
    }
    const node = { tag: String(element.type), props: element.props ?? {}, children: [] };
    out.push(node);
    expandChildren(element.props?.children, `${path}/${String(element.type)}`, node.children);
  }

  function render() {
    if (!mounted) return;
    pendingEffects = [];
    visited = new Set();
    const out = [];
    expandNode(rootElement, "root", out);
    const effectsToRun = pendingEffects;
    pendingEffects = [];
    for (const inst of [...instances.values()]) {
      if (!visited.has(inst)) unmountInstance(inst);
    }
    lastTree = out;
    for (const item of effectsToRun) {
      if (typeof item.prevCleanup === "function") {
        try {
          item.prevCleanup();
        } catch {
          /* ignore */
        }
      }
    }
    for (const item of effectsToRun) {
      if (!instances.has(item.inst.path)) continue;
      const slot = item.inst.hooks[item.idx];
      if (!slot || slot.kind !== "effect") continue;
      const cleanup = item.effect();
      slot.cleanup = typeof cleanup === "function" ? cleanup : null;
    }
  }

  function mount(component, props) {
    if (mounted) throw new Error("hook runtime already mounted");
    mounted = true;
    rootElement = createElement(component, props ?? {});
    render();
    return {
      tree: () => lastTree,
      unmount() {
        if (!mounted) return;
        mounted = false;
        scheduled = false;
        rootElement = null;
        for (const inst of [...instances.values()]) unmountInstance(inst);
        instances.clear();
        visited = new Set();
        pendingEffects = [];
        lastTree = null;
      },
    };
  }

  return { React, mount };
}

function collectText(nodes) {
  let out = "";
  for (const node of nodes) {
    if (typeof node.text === "string") out += node.text;
    else out += collectText(node.children ?? []);
  }
  return out;
}

function collectNodes(nodes, predicate, found = []) {
  for (const node of nodes) {
    if (typeof node.text === "string") continue;
    if (predicate(node)) found.push(node);
    if (Array.isArray(node.children)) collectNodes(node.children, predicate, found);
  }
  return found;
}

/**
 * 每个组件用例都用 spec.factory(harness.React) 新建独立模块实例（getBridgeStore 是模块级单例），
 * 并把 setInterval/clearInterval 换成可控假定时器，避免 2s 轮询定时器挂起测试进程或跨用例串扰。
 */
async function setupEntry(t, componentName, props, handler) {
  const originalFetch = globalThis.fetch;
  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;
  const intervals = [];
  const cleared = [];
  const requests = [];
  globalThis.setInterval = (fn, ms) => {
    const handle = { fn, ms };
    intervals.push(handle);
    return handle;
  };
  globalThis.clearInterval = (handle) => {
    cleared.push(handle);
  };
  globalThis.fetch = async (url, init) => {
    const request = { url: String(url), init: init ?? {} };
    requests.push(request);
    const reply = (await handler(request)) ?? {};
    const status = typeof reply.status === "number" ? reply.status : 200;
    return {
      ok: typeof reply.ok === "boolean" ? reply.ok : status >= 200 && status < 300,
      status,
      json: async () => reply.body ?? null,
    };
  };
  const harness = createHookRuntime();
  const fresh = spec.factory((name) => {
    if (name === "react") return harness.React;
    throw new Error("unexpected require: " + name);
  });
  let mounted = null;
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try {
      mounted?.unmount();
    } catch {
      /* ignore */
    }
    globalThis.fetch = originalFetch;
    globalThis.setInterval = originalSetInterval;
    globalThis.clearInterval = originalClearInterval;
  };
  t.after(cleanup);
  try {
    mounted = harness.mount(fresh.__pure[componentName], props ?? {});
    await flush();
  } catch (error) {
    cleanup();
    throw error;
  }
  return {
    mod: fresh,
    requests,
    intervals,
    cleared,
    cleanup,
    tree: () => mounted.tree() ?? [],
    text: () => collectText(mounted.tree() ?? []),
    byAttr(attr) {
      return collectNodes(mounted.tree() ?? [], (node) => node.props != null && node.props[attr] !== undefined);
    },
    async settle() {
      await flush();
      await flush();
    },
  };
}

test("WebServiceSection：渲染服务状态与退出按钮，点击触发 POST /web/shutdown，卸载清理轮询定时器", async (t) => {
  const ctx = await setupEntry(t, "WebServiceSection", {}, (request) => {
    if (request.url.endsWith("/state")) {
      return {
        status: 200,
        body: { ok: true, mode: "web", status: "web", activeWork: 0, version: "0.3.5", pid: 4321 },
      };
    }
    if (request.url.endsWith("/web/shutdown")) {
      return { status: 200, body: { ok: true } };
    }
    throw new Error("unexpected request: " + request.url);
  });

  assert.equal(ctx.requests.length, 1, "挂载后只发一次 /state");
  assert.match(ctx.requests[0].url, /\/api\/dsh-tray-bridge\/state$/);
  assert.equal(ctx.text().includes("网页版服务"), true);
  assert.equal(ctx.text().includes("退出网页版服务"), true);
  assert.equal(ctx.text().includes("网页版服务正在运行"), true);
  const [shutdownButton] = ctx.byAttr("data-dtb-web-shutdown");
  assert.ok(shutdownButton, "主退出按钮可见");
  assert.equal(ctx.byAttr("data-dtb-web-force").length, 0);

  shutdownButton.props.onClick();
  await ctx.settle();
  const shutdownRequests = ctx.requests.filter((r) => r.url.endsWith("/web/shutdown"));
  assert.equal(shutdownRequests.length, 1);
  assert.equal(shutdownRequests[0].url, "/api/dsh-tray-bridge/web/shutdown");
  assert.equal(shutdownRequests[0].init.method, "POST");
  assert.deepEqual(JSON.parse(shutdownRequests[0].init.body), { force: false });
  assert.equal(ctx.text().includes("正在退出…"), true, "停止中显示进行时文案");

  assert.equal(ctx.intervals.length, 1);
  assert.equal(ctx.intervals[0].ms, 2000);
  ctx.cleanup();
  assert.deepEqual(ctx.cleared, [ctx.intervals[0]], "卸载时清理 /state 轮询定时器");
});

test("WebServiceSection：409 active-work 出现 data-dtb-web-force 且主退出隐藏；确认后 force=true 重发", async (t) => {
  let shutdownCalls = 0;
  const ctx = await setupEntry(t, "WebServiceSection", {}, (request) => {
    if (request.url.endsWith("/state")) {
      return {
        status: 200,
        body: { ok: true, mode: "web", status: "web", activeWork: 2, version: "0.3.5", pid: 4321 },
      };
    }
    if (request.url.endsWith("/web/shutdown")) {
      shutdownCalls += 1;
      if (shutdownCalls === 1) {
        return {
          status: 409,
          ok: false,
          body: { ok: false, reason: "active-work", activeWork: 2, message: "还有 2 个活跃任务，退出会中断它们。" },
        };
      }
      return { status: 200, body: { ok: true } };
    }
    throw new Error("unexpected request: " + request.url);
  });

  assert.equal(ctx.text().includes("当前有 2 个活跃任务"), true);
  const [shutdownButton] = ctx.byAttr("data-dtb-web-shutdown");
  assert.ok(shutdownButton);
  shutdownButton.props.onClick();
  await ctx.settle();

  assert.equal(ctx.byAttr("data-dtb-web-shutdown").length, 0, "确认区出现时主退出按钮隐藏");
  const [forceButton] = ctx.byAttr("data-dtb-web-force");
  assert.ok(forceButton, "409 active-work 后显示确认按钮");
  assert.equal(ctx.text().includes("还有 2 个活跃任务，退出会中断它们。"), true);
  assert.equal(ctx.text().includes("仍然退出"), true);

  forceButton.props.onClick();
  await ctx.settle();
  const shutdownRequests = ctx.requests.filter((r) => r.url.endsWith("/web/shutdown"));
  assert.equal(shutdownRequests.length, 2);
  assert.deepEqual(JSON.parse(shutdownRequests[0].init.body), { force: false });
  assert.deepEqual(JSON.parse(shutdownRequests[1].init.body), { force: true });
  assert.equal(ctx.text().includes("正在退出网页版服务，本页面连接将断开。"), true);
});

test("DetailBadgeEntry：非托盘桥 subject 返回 null 且不轮询", async (t) => {
  const ctx = await setupEntry(
    t,
    "DetailBadgeEntry",
    { subject: { kind: "bundle", pkg: { name: "other-plugin" } } },
    () => {
      throw new Error("非托盘桥 subject 不应发请求");
    },
  );
  assert.deepEqual(ctx.tree(), []);
  assert.equal(ctx.requests.length, 0);
  assert.equal(ctx.intervals.length, 0);
});

test("DetailBadgeEntry：托盘桥 subject active 渲染徽章，outdated 渲染「需要重新启用」", async (t) => {
  const subject = { kind: "bundle", pkg: { name: "dsh-tray-bridge" } };

  const active = await setupEntry(t, "DetailBadgeEntry", { subject }, (request) => {
    if (request.url.endsWith("/state")) {
      return { status: 200, body: { ok: true, status: "active", version: "0.3.5" } };
    }
    throw new Error("unexpected request: " + request.url);
  });
  const [activeBadge] = active.byAttr("data-dtb-detail-badge");
  assert.ok(activeBadge, "active 徽章可见");
  assert.equal(activeBadge.props["data-dtb-detail-badge"], "active");
  assert.equal(activeBadge.props.className, "dtb-badge dtb-badgeOn");
  assert.equal(active.text().includes("壳内桥已启用"), true);
  active.cleanup();

  const outdated = await setupEntry(t, "DetailBadgeEntry", { subject }, (request) => {
    if (request.url.endsWith("/state")) {
      return {
        status: 200,
        body: { ok: true, status: "outdated", version: "0.3.5", installedVersion: "0.3.4" },
      };
    }
    throw new Error("unexpected request: " + request.url);
  });
  const [warnBadge] = outdated.byAttr("data-dtb-detail-badge");
  assert.ok(warnBadge, "outdated 徽章可见");
  assert.equal(warnBadge.props["data-dtb-detail-badge"], "outdated");
  assert.equal(warnBadge.props.className, "dtb-badge dtb-badgeWarn");
  assert.equal(outdated.text().includes("需要重新启用"), true);
  outdated.cleanup();
});

test("DetailSectionEntry：非托盘桥 subject 返回 null 且不轮询", async (t) => {
  const ctx = await setupEntry(
    t,
    "DetailSectionEntry",
    { subject: { kind: "row", pkg: { name: "other-plugin" }, row: { rowId: "other" } } },
    () => {
      throw new Error("非托盘桥 subject 不应发请求");
    },
  );
  assert.deepEqual(ctx.tree(), []);
  assert.equal(ctx.requests.length, 0);
  assert.equal(ctx.intervals.length, 0);
});

test("DetailSectionEntry：active 渲染已启用文案且无启用按钮", async (t) => {
  const ctx = await setupEntry(
    t,
    "DetailSectionEntry",
    { subject: { kind: "bundle", pkg: { name: "dsh-tray-bridge" } } },
    (request) => {
      if (request.url.endsWith("/state")) {
        return { status: 200, body: { ok: true, status: "active", version: "0.3.5" } };
      }
      throw new Error("unexpected request: " + request.url);
    },
  );
  assert.equal(ctx.byAttr("data-dtb-detail-section").length, 1);
  assert.equal(
    ctx.text().includes("已启用。官方托盘现在多了三项：新建会话、在浏览器打开 GUI、重启 DeepSeek Harness。"),
    true,
  );
  assert.equal(ctx.byAttr("data-dtb-detail-enable").length, 0, "active 不显示启用按钮");
});

test("DetailSectionEntry：outdated 渲染 /重新启用/ 与启用按钮，点击 POST /enable", async (t) => {
  const ctx = await setupEntry(
    t,
    "DetailSectionEntry",
    { subject: { kind: "bundle", pkg: { name: "dsh-tray-bridge" } } },
    (request) => {
      if (request.url.endsWith("/state")) {
        return {
          status: 200,
          body: {
            ok: true,
            status: "outdated",
            version: "0.3.5",
            installedVersion: "0.3.4",
            activeWork: 0,
            canEnable: true,
            installState: "outdated",
          },
        };
      }
      if (request.url.endsWith("/enable")) {
        return { status: 200, body: { ok: true, pending: true, message: "正在启用" } };
      }
      throw new Error("unexpected request: " + request.url);
    },
  );

  assert.match(ctx.text(), /重新启用/);
  assert.equal(
    ctx.text().includes("已安装副本是 0.3.4，当前插件是 0.3.5。重新启用后才会用上新版托盘桥。"),
    true,
  );
  assert.equal(ctx.text().includes("重新启用托盘桥并重启 DSH"), true);
  const [enableButton] = ctx.byAttr("data-dtb-detail-enable");
  assert.ok(enableButton, "outdated 显示启用按钮");

  enableButton.props.onClick();
  await ctx.settle();
  const enableRequests = ctx.requests.filter((r) => r.url.endsWith("/enable"));
  assert.equal(enableRequests.length, 1);
  assert.equal(enableRequests[0].url, "/api/dsh-tray-bridge/enable");
  assert.equal(enableRequests[0].init.method, "POST");
  assert.deepEqual(JSON.parse(enableRequests[0].init.body), { force: false });
  assert.equal(ctx.text().includes("正在启用：DSH 会退出，安装托盘桥后自动重新打开。请稍候…"), true);
});

test("DetailSectionEntry：outdated 且 canEnable=false（如片段不可识别）不渲染启用按钮，显示 installDetail", async (t) => {
  const detail = "main.js 中的桥片段形状不可识别（重新启用会被拒绝；需人工恢复官方 main.js 或更新插件）";
  const ctx = await setupEntry(
    t,
    "DetailSectionEntry",
    { subject: { kind: "bundle", pkg: { name: "dsh-tray-bridge" } } },
    (request) => {
      if (request.url.endsWith("/state")) {
        return {
          status: 200,
          body: {
            ok: true,
            status: "outdated",
            version: "0.3.6",
            installedVersion: "0.3.6",
            activeWork: 0,
            canEnable: false,
            snippetUnrecognized: true,
            installState: "outdated",
            installDetail: detail,
          },
        };
      }
      throw new Error("unexpected request: " + request.url);
    },
  );

  assert.equal(ctx.text().includes(detail), true, "显示宿主 installDetail 原因");
  assert.equal(ctx.byAttr("data-dtb-detail-enable").length, 0, "canEnable=false 不渲染启用按钮");
  assert.equal(ctx.text().includes("点击后 DSH 会立即关闭"), false, "不显示启用说明");
  assert.equal(ctx.requests.filter((r) => r.url.endsWith("/enable")).length, 0);
});

test("ActivationEntry：outdated 且 canEnable=false 不渲染启用按钮，显示 installDetail", async (t) => {
  const detail = "main.js 中的桥片段形状不可识别（重新启用会被拒绝；需人工恢复官方 main.js 或更新插件）";
  const ctx = await setupEntry(t, "ActivationEntry", { packageName: "dsh-tray-bridge" }, (request) => {
    if (request.url.endsWith("/state")) {
      return {
        status: 200,
        body: {
          ok: true,
          status: "outdated",
          version: "0.3.6",
          installedVersion: "0.3.6",
          activeWork: 0,
          canEnable: false,
          snippetUnrecognized: true,
          installState: "outdated",
          installDetail: detail,
        },
      };
    }
    throw new Error("unexpected request: " + request.url);
  });

  assert.equal(ctx.text().includes(detail), true, "显示宿主 installDetail 原因");
  assert.equal(ctx.byAttr("data-dtb-activation-enable").length, 0, "canEnable=false 不渲染启用按钮");
});

test("ActivationEntry：packageName 非 dsh-tray-bridge 返回 null 且不轮询", async (t) => {
  const ctx = await setupEntry(t, "ActivationEntry", { packageName: "other-plugin" }, () => {
    throw new Error("非匹配 packageName 不应发请求");
  });
  assert.deepEqual(ctx.tree(), []);
  assert.equal(ctx.requests.length, 0);
  assert.equal(ctx.intervals.length, 0);
});

test("ActivationEntry：匹配且 inactive 渲染弹窗与启用按钮，点击 POST /enable", async (t) => {
  const ctx = await setupEntry(t, "ActivationEntry", { packageName: "dsh-tray-bridge" }, (request) => {
    if (request.url.endsWith("/state")) {
      return {
        status: 200,
        body: { ok: true, status: "inactive", canEnable: true, version: "0.3.5", activeWork: 0 },
      };
    }
    if (request.url.endsWith("/enable")) {
      return { status: 200, body: { ok: true, pending: true, message: "正在启用" } };
    }
    throw new Error("unexpected request: " + request.url);
  });

  const [backdrop] = ctx.byAttr("data-dtb-activation");
  assert.ok(backdrop, "弹窗背板可见");
  assert.equal(backdrop.props["data-dtb-activation"], "inactive");
  assert.equal(ctx.text().includes("托盘桥还需要启用壳内桥"), true);
  assert.equal(ctx.text().includes("托盘桥插件已启用，但壳内桥还没装进 DSH"), true);
  assert.equal(ctx.text().includes("启用托盘桥并重启 DSH"), true);
  const [enableButton] = ctx.byAttr("data-dtb-activation-enable");
  assert.ok(enableButton, "inactive 显示启用按钮");

  enableButton.props.onClick();
  await ctx.settle();
  const enableRequests = ctx.requests.filter((r) => r.url.endsWith("/enable"));
  assert.equal(enableRequests.length, 1);
  assert.equal(enableRequests[0].url, "/api/dsh-tray-bridge/enable");
  assert.equal(enableRequests[0].init.method, "POST");
  assert.deepEqual(JSON.parse(enableRequests[0].init.body), { force: false });
  assert.equal(ctx.text().includes("正在启用托盘桥…"), true);
});

test("webCompat 纯函数：错误文案、计数、可见决策过滤与决策行", () => {
  const pure = mod.__pure;
  assert.equal(pure.webCompatErrorText({ status: 409, ok: false, body: { message: "m" } }), "m");
  assert.equal(pure.webCompatErrorText({ status: 400, ok: false, body: { error: "e" } }), "e");
  assert.equal(pure.webCompatErrorText({ status: 500, ok: false, body: null }), "请求失败或响应异常（HTTP 500）");
  const plan = {
    decisions: [
      { name: "base", action: "include", reason: "web-template", message: "t", excludeEntries: [] },
      { name: "forced", action: "include", reason: "required-by-web-service", message: "r", excludeEntries: [] },
      { name: "demo-web", action: "include", reason: "web-client", message: "m", version: "1.0.0", excludeEntries: [] },
      { name: "demo-p", action: "probe", reason: "probe-unverified", message: "p", excludeEntries: [] },
      { name: "demo-e", action: "needs-exemption", reason: "needs-exemption", message: "x", excludeEntries: [] },
      { name: "demo-x", action: "weird" },
      null,
    ],
  };
  assert.deepEqual(pure.webCompatCounts(plan), { include: 3, probe: 1, skip: 0, needsExemption: 1 });
  assert.deepEqual(pure.webCompatCounts(null), { include: 0, probe: 0, skip: 0, needsExemption: 0 });
  const visible = pure.webCompatVisibleDecisions(plan);
  assert.deepEqual(visible.map((decision) => decision.name), ["demo-web", "demo-p", "demo-e", "demo-x"]);
  assert.deepEqual(pure.webCompatVisibleDecisions(null), []);
  assert.equal(pure.webCompatDecisionLine(visible[0]), "[include] demo-web v1.0.0 — m");
  assert.equal(pure.webCompatDecisionLine(visible[1]), "[probe] demo-p — p");
  assert.equal(pure.webCompatDecisionLine(null), "");
  assert.equal(typeof pure.WebCompatSection, "function");
});

test("WebCompatSection：显式查看计划/应用（隔离提示）/恢复；成功后刷新计划且不轮询", async (t) => {
  const plan = {
    runtimeVersion: "0.3.0-rc.3",
    platform: "win32",
    hasChanges: true,
    decisions: [
      { name: "@deepseek-ai/dsh-base", action: "include", reason: "web-template", message: "模板固定包含", excludeEntries: [] },
      { name: "demo-web", action: "include", reason: "web-client", message: "插件声明了 web 客户端", version: "1.0.0", excludeEntries: [] },
      { name: "demo-exempt", action: "needs-exemption", reason: "needs-exemption", message: "需授权", version: "1.0.0", excludeEntries: [] },
      { name: "demo-probe", action: "probe", reason: "probe-unverified", message: "待探测", excludeEntries: [] },
    ],
    pendingExemptions: [
      { command: "dsh plugin --profile web allow-version demo-exempt@1.0.0 --dsh-version 0.3.0-rc.3 --accept-risk" },
    ],
    warnings: ["warn demo"],
    trial: { bundles: [] },
  };
  let applyCalls = 0;
  const ctx = await setupEntry(t, "WebCompatSection", {}, (request) => {
    if (request.url.endsWith("/web-compat/plan")) return { status: 200, body: plan };
    if (request.url.endsWith("/web-compat/apply")) {
      applyCalls += 1;
      return {
        status: 200,
        body: {
          ok: true,
          changed: true,
          rounds: 2,
          quarantined: ["demo-bad"],
          applied: { bundles: [], dependencies: {} },
          probe: { ok: true, port: 41000 },
        },
      };
    }
    if (request.url.endsWith("/web-compat/recover")) {
      return { status: 200, body: { ok: true, recovered: true } };
    }
    throw new Error("unexpected request: " + request.url);
  });
  assert.equal(ctx.requests.length, 0, "挂载不自动请求（显式触发）");
  assert.equal(ctx.intervals.length, 0, "不注册轮询定时器");
  assert.equal(ctx.text().includes("网页版插件兼容"), true);

  ctx.byAttr("data-dtb-web-compat-plan")[0].props.onClick();
  await ctx.settle();
  assert.equal(ctx.requests.length, 1);
  assert.equal(ctx.requests[0].url, "/api/dsh-tray-bridge/web-compat/plan");
  const planText = ctx.text();
  assert.match(planText, /DSH 0\.3\.0-rc\.3 · 有变更 · include 2 · probe 1 · skip 0 · 需授权 1/);
  assert.equal(planText.includes("[include] demo-web v1.0.0 — 插件声明了 web 客户端"), true);
  assert.equal(planText.includes("[probe] demo-probe — 待探测"), true);
  assert.equal(planText.includes("[include] @deepseek-ai/dsh-base"), false);
  assert.match(planText, /需在网页版 profile 显式授权：dsh plugin --profile web allow-version demo-exempt@1\.0\.0/);
  assert.match(planText, /警告：warn demo/);
  assert.match(planText, /若网页版服务正在运行，应用会被拒绝/);

  const beforeApply = ctx.requests.length;
  ctx.byAttr("data-dtb-web-compat-apply")[0].props.onClick();
  await ctx.settle();
  await ctx.settle();
  await ctx.settle();
  const applyReq = ctx.requests.slice(beforeApply).find((request) => request.url.endsWith("/web-compat/apply"));
  assert.ok(applyReq, "点击应用发出 POST /web-compat/apply");
  assert.equal(applyReq.init.method, "POST");
  assert.deepEqual(JSON.parse(applyReq.init.body), {});
  assert.equal(applyReq.init.headers["content-type"], "application/json");
  assert.equal(applyCalls, 1);
  assert.equal(ctx.text().includes("已应用到网页版 profile；已隔离：demo-bad"), true);
  assert.equal(
    ctx.requests.slice(beforeApply).some((request) => request.url.endsWith("/web-compat/plan")),
    true,
    "成功后刷新计划",
  );

  const beforeRecover = ctx.requests.length;
  ctx.byAttr("data-dtb-web-compat-recover")[0].props.onClick();
  await ctx.settle();
  await ctx.settle();
  await ctx.settle();
  const recoverReq = ctx.requests.slice(beforeRecover).find((request) => request.url.endsWith("/web-compat/recover"));
  assert.ok(recoverReq);
  assert.equal(recoverReq.url, "/api/dsh-tray-bridge/web-compat/recover");
  assert.equal(recoverReq.init.method, "POST");
  assert.equal(ctx.text().includes("已恢复上次失败的事务并完成官方 install 对齐"), true);
});

test("WebCompatSection：读取失败/应用被拒（409）显示错误，失败后不刷新计划", async (t) => {
  let planReply = { status: 500, body: { ok: false, code: "policy-invalid", message: "policy.json 不是合法 JSON" } };
  const plan = {
    runtimeVersion: "0.3.0-rc.3",
    hasChanges: false,
    decisions: [],
    pendingExemptions: [],
    warnings: [],
    trial: { bundles: [] },
  };
  const ctx = await setupEntry(t, "WebCompatSection", {}, (request) => {
    if (request.url.endsWith("/web-compat/plan")) return planReply;
    if (request.url.endsWith("/web-compat/apply")) {
      return { status: 409, body: { ok: false, code: "web-service-running", message: "网页版服务正在运行（pid 321）" } };
    }
    throw new Error("unexpected: " + request.url);
  });

  ctx.byAttr("data-dtb-web-compat-plan")[0].props.onClick();
  await ctx.settle();
  assert.equal(ctx.byAttr("data-dtb-web-compat-error")[0].props.role, "alert");
  assert.equal(ctx.text().includes("读取计划失败：policy.json 不是合法 JSON"), true);

  // 修正响应后重试：错误清除并展示计划
  planReply = { status: 200, body: plan };
  ctx.byAttr("data-dtb-web-compat-plan")[0].props.onClick();
  await ctx.settle();
  assert.equal(ctx.byAttr("data-dtb-web-compat-error").length, 0);
  assert.equal(ctx.text().includes("已对齐 · include 0 · probe 0 · skip 0"), true);
  assert.equal(ctx.text().includes("没有需要带入或跳过的桌面插件"), true);

  // 应用被拒 409：显示错误，且失败后不刷新计划
  const before = ctx.requests.length;
  ctx.byAttr("data-dtb-web-compat-apply")[0].props.onClick();
  await ctx.settle();
  await ctx.settle();
  assert.equal(ctx.text().includes("网页版服务正在运行（pid 321）"), true);
  assert.equal(ctx.requests.slice(before).some((request) => request.url.endsWith("/web-compat/plan")), false);
  // 失败后按钮恢复可点（busy 清空）
  assert.equal(ctx.byAttr("data-dtb-web-compat-apply")[0].props.disabled, false);
});

test("WebCompatSection：apply 因网页版服务运行被拒（409）时可一键停止网页版服务并应用", async (t) => {
  const plan = {
    runtimeVersion: "0.3.0-rc.3",
    hasChanges: true,
    decisions: [],
    pendingExemptions: [],
    warnings: [],
    trial: { bundles: [] },
  };
  let releaseStop = null;
  const ctx = await setupEntry(t, "WebCompatSection", {}, (request) => {
    if (request.url.endsWith("/web-compat/plan")) return { status: 200, body: plan };
    if (request.url.endsWith("/web-compat/apply")) {
      const body = JSON.parse(request.init.body);
      if (body.stopService === true) {
        return new Promise((resolve) => {
          releaseStop = () =>
            resolve({
              status: 200,
              body: { ok: true, changed: true, quarantined: ["demo-bad"], applied: { bundles: [], dependencies: {} } },
            });
        });
      }
      return { status: 409, body: { ok: false, code: "web-service-running", message: "网页版服务正在运行（pid 321）…" } };
    }
    throw new Error("unexpected: " + request.url);
  });

  // 计划区提示保留「若网页版服务正在运行，应用会被拒绝」并说明可一键停止
  ctx.byAttr("data-dtb-web-compat-plan")[0].props.onClick();
  await ctx.settle();
  assert.match(ctx.text(), /若网页版服务正在运行，应用会被拒绝/);

  // 普通 apply 被 409 拒绝：保留错误文本，同时出现停止服务并应用的提示区
  ctx.byAttr("data-dtb-web-compat-apply")[0].props.onClick();
  await ctx.settle();
  await ctx.settle();
  const rejected = ctx.requests.find((request) => request.url.endsWith("/web-compat/apply"));
  assert.equal(rejected.init.method, "POST");
  assert.deepEqual(JSON.parse(rejected.init.body), {});
  assert.equal(rejected.init.headers["content-type"], "application/json");
  assert.equal(ctx.byAttr("data-dtb-web-compat-error").length, 1);
  assert.equal(ctx.byAttr("data-dtb-web-compat-error")[0].props.role, "alert");
  assert.equal(ctx.text().includes("网页版服务正在运行（pid 321）…"), true);
  const offers = ctx.byAttr("data-dtb-web-compat-stop-offer");
  assert.equal(offers.length, 1);
  assert.equal(offers[0].props.className.includes("dtb-warn"), true);
  assert.ok(offers[0].props.role === "alert" || offers[0].props.role === "status");
  assert.match(ctx.text(), /只停网页端，不影响桌面版/);
  assert.equal(collectText(ctx.byAttr("data-dtb-web-compat-stop-apply")[0].children), "停止网页版服务并应用");
  assert.equal(collectText(ctx.byAttr("data-dtb-web-compat-stop-cancel")[0].children), "取消");

  // 取消清掉提示区，但保留错误文本
  ctx.byAttr("data-dtb-web-compat-stop-cancel")[0].props.onClick();
  await ctx.settle();
  assert.equal(ctx.byAttr("data-dtb-web-compat-stop-offer").length, 0);
  assert.equal(ctx.byAttr("data-dtb-web-compat-stop-apply").length, 0);
  assert.equal(ctx.text().includes("网页版服务正在运行（pid 321）…"), true);

  // 再次被拒后，开始新的读计划也会清掉提示区
  ctx.byAttr("data-dtb-web-compat-apply")[0].props.onClick();
  await ctx.settle();
  await ctx.settle();
  assert.equal(ctx.byAttr("data-dtb-web-compat-stop-apply").length, 1);
  ctx.byAttr("data-dtb-web-compat-plan")[0].props.onClick();
  await ctx.settle();
  assert.equal(ctx.byAttr("data-dtb-web-compat-stop-offer").length, 0);

  // 再次被拒后点击「停止网页版服务并应用」
  ctx.byAttr("data-dtb-web-compat-apply")[0].props.onClick();
  await ctx.settle();
  await ctx.settle();
  const beforeStop = ctx.requests.length;
  ctx.byAttr("data-dtb-web-compat-stop-apply")[0].props.onClick();
  await flush();
  const stopReq = ctx.requests.slice(beforeStop).find((request) => request.url.endsWith("/web-compat/apply"));
  assert.ok(stopReq, "点击停止并应用重新 POST /web-compat/apply");
  assert.equal(stopReq.init.method, "POST");
  assert.deepEqual(JSON.parse(stopReq.init.body), { stopService: true });
  assert.equal(stopReq.init.headers["content-type"], "application/json");
  // 执行期间提示区保留并显示忙碌态
  const busyButton = ctx.byAttr("data-dtb-web-compat-stop-apply")[0];
  assert.equal(busyButton.props.disabled, true);
  assert.equal(collectText(busyButton.children), "正在停止并应用…");
  assert.equal(ctx.byAttr("data-dtb-web-compat-apply")[0].props.disabled, true);

  // 200 成功后：notice 文案出现、刷新计划、提示区消失
  assert.equal(typeof releaseStop, "function");
  releaseStop();
  await ctx.settle();
  await ctx.settle();
  await ctx.settle();
  assert.equal(ctx.byAttr("data-dtb-web-compat-stop-offer").length, 0);
  assert.equal(ctx.byAttr("data-dtb-web-compat-error").length, 0);
  assert.equal(ctx.text().includes("已应用到网页版 profile；已隔离：demo-bad"), true);
  assert.equal(
    ctx.requests.slice(beforeStop).some((request) => request.url.endsWith("/web-compat/plan")),
    true,
    "停止并应用成功后刷新计划",
  );
  assert.equal(ctx.byAttr("data-dtb-web-compat-apply")[0].props.disabled, false);
});

test("WebCompatSection：其它 apply 失败（500 / 非 web-service-running 的 409）不显示停止服务并应用按钮", async (t) => {
  let applyReply = { status: 500, body: { ok: false, code: "apply-failed", message: "内部错误" } };
  let recoverReply = { status: 409, body: { ok: false, code: "web-service-running", message: "网页版服务正在运行（pid 88）" } };
  const ctx = await setupEntry(t, "WebCompatSection", {}, (request) => {
    if (request.url.endsWith("/web-compat/apply")) return applyReply;
    if (request.url.endsWith("/web-compat/recover")) return recoverReply;
    throw new Error("unexpected: " + request.url);
  });

  ctx.byAttr("data-dtb-web-compat-apply")[0].props.onClick();
  await ctx.settle();
  await ctx.settle();
  assert.equal(ctx.text().includes("内部错误"), true);
  assert.equal(ctx.byAttr("data-dtb-web-compat-stop-apply").length, 0);
  assert.equal(ctx.byAttr("data-dtb-web-compat-stop-offer").length, 0);

  applyReply = { status: 409, body: { ok: false, code: "needs-recover", message: "存在未恢复的失败事务" } };
  ctx.byAttr("data-dtb-web-compat-apply")[0].props.onClick();
  await ctx.settle();
  await ctx.settle();
  assert.equal(ctx.text().includes("存在未恢复的失败事务"), true);
  assert.equal(ctx.byAttr("data-dtb-web-compat-stop-apply").length, 0);
  assert.equal(ctx.byAttr("data-dtb-web-compat-stop-offer").length, 0);

  // recover 的 409 即便 code 相同也不提供「停止网页版服务并应用」
  ctx.byAttr("data-dtb-web-compat-recover")[0].props.onClick();
  await ctx.settle();
  await ctx.settle();
  assert.equal(ctx.text().includes("网页版服务正在运行（pid 88）"), true);
  assert.equal(ctx.byAttr("data-dtb-web-compat-stop-apply").length, 0);
  assert.equal(ctx.byAttr("data-dtb-web-compat-stop-offer").length, 0);
});

test("WebCompatSection：应用请求网络/超时异常提示宿主可能仍在后台执行", async (t) => {
  const ctx = await setupEntry(t, "WebCompatSection", {}, (request) => {
    if (request.url.endsWith("/web-compat/apply")) throw new Error("timeout");
    throw new Error("unexpected: " + request.url);
  });
  ctx.byAttr("data-dtb-web-compat-apply")[0].props.onClick();
  await ctx.settle();
  await ctx.settle();
  const text = ctx.text();
  assert.match(text, /应用请求失败：网络不可达：timeout/);
  assert.match(text, /若为超时，宿主可能仍在后台执行，请稍后点「查看计划」确认/);
  assert.equal(ctx.byAttr("data-dtb-web-compat-apply")[0].props.disabled, false);
});

test("DetailSectionEntry：托盘桥详情页内嵌网页版插件兼容区块（挂载不自动读计划，点击才请求）", async (t) => {
  const ctx = await setupEntry(
    t,
    "DetailSectionEntry",
    { subject: { kind: "bundle", pkg: { name: "dsh-tray-bridge" } } },
    (request) => {
      if (request.url.endsWith("/state")) {
        return { status: 200, body: { ok: true, status: "active", version: "0.3.6" } };
      }
      if (request.url.endsWith("/web-compat/plan")) {
        return {
          status: 200,
          body: {
            runtimeVersion: "0.3.0-rc.3",
            platform: "win32",
            hasChanges: true,
            decisions: [
              { name: "demo-web", action: "include", reason: "web-client", message: "ok", version: "1.0.0", excludeEntries: [] },
            ],
            pendingExemptions: [],
            warnings: [],
            trial: { bundles: [] },
          },
        };
      }
      throw new Error("unexpected request: " + request.url);
    },
  );
  assert.equal(ctx.byAttr("data-dtb-detail-section").length, 1);
  assert.equal(ctx.byAttr("data-dtb-web-compat").length, 1);
  assert.equal(ctx.requests.filter((request) => request.url.includes("/web-compat/")).length, 0);
  ctx.byAttr("data-dtb-web-compat-plan")[0].props.onClick();
  await ctx.settle();
  assert.equal(ctx.requests.filter((request) => request.url.endsWith("/web-compat/plan")).length, 1);
  assert.equal(ctx.text().includes("[include] demo-web v1.0.0 — ok"), true);
});
