import test from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  API_PREFIX,
  apply,
  buildStatus,
  countActiveWork,
  helperEnv,
  isLoopbackRequest,
} from "../lib/index.js";
import {
  journalFilePath,
  readJournal,
  requestFilePath,
  shellStateFilePath,
  writeJournal,
  writeJsonAtomic,
} from "../lib/journal.js";
import { defaultBridgeSourceDir } from "../lib/installer.js";
import {
  BRIDGE_MANIFEST_FILE,
  BRIDGE_MARKER,
  BRIDGE_MODULE_FILES,
  BRIDGE_SNIPPET,
  insertBridgeSnippet,
  patchCliShim,
  patchHostCli,
} from "../lib/install-lib.js";

const PLUGIN_VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

function tmp(t) {
  const dir = mkdtempSync(join(tmpdir(), "dsh-tray-bridge-host-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeInstallRoot(t) {
  const root = mkdtempSync(join(tmpdir(), "dsh-tray-bridge-hostroot-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "resources"), { recursive: true });
  writeFileSync(join(root, "DeepSeek Harness.exe"), "fake exe");
  return root;
}

function makeCtx(options = {}) {
  const routes = new Map();
  const cleanups = [];
  const agents = options.agents ?? [];
  const jobs = options.jobs ?? [];
  const origin = options.origin ?? "http://127.0.0.1:43210";
  let currentOrigin = origin;
  let entryEnabled = options.entryEnabled !== false;
  const webServer = {
    getOrigin: () => currentOrigin,
    register(route) {
      routes.set(route.path, route);
      return () => routes.delete(route.path);
    },
  };
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  const ctx = {
    logger,
    webServer,
    get(key) {
      if (key === "webServer") return webServer;
      if (key === "agents") return { list: () => agents };
      if (key === "jobs") return { list: () => jobs };
      return undefined;
    },
    emit(_target, event, baseUrl, entries) {
      if (event === "webserver/entry-url" && entryEnabled) entries.push({ url: baseUrl + "/?token=entry-token" });
    },
    inject(_names, callback) {
      callback({
        webServer,
        effect(callback2) {
          const dispose = callback2();
          cleanups.push(dispose);
        },
      });
    },
  };
  return {
    ctx,
    routes,
    cleanups,
    logger,
    origin,
    setOrigin(next) {
      currentOrigin = next;
    },
    setEntryEnabled(enabled) {
      entryEnabled = enabled !== false;
    },
  };
}

function makeLog() {
  const entries = { debug: [], info: [], warn: [], error: [] };
  const log = {};
  for (const level of Object.keys(entries)) {
    log[level] = (message, error) => entries[level].push({ message, error });
  }
  return { log, entries };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 500) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let ok = false;
    try {
      ok = await predicate();
    } catch {
      ok = false;
    }
    if (ok) return;
    if (Date.now() >= deadline) {
      assert.fail(`条件未在 ${timeoutMs}ms 内满足`);
    }
    await sleep(10);
  }
}

function disposeAll(cleanups) {
  for (const dispose of cleanups.splice(0)) {
    if (typeof dispose === "function") dispose();
  }
}

function makeResponse() {
  let resolveDone;
  const done = new Promise((resolve) => {
    resolveDone = resolve;
  });
  const res = {
    status: null,
    body: null,
    headers: null,
    writeHead(status, headers) {
      res.status = status;
      res.headers = headers ?? null;
    },
    end(text) {
      res.body = text === undefined || text === null ? null : String(text);
      resolveDone();
    },
  };
  return { res, done };
}

function request({ method = "GET", url = "/", body, host = "127.0.0.1:43210", address = "127.0.0.1" } = {}) {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
  return {
    method,
    url,
    headers: { host },
    socket: { remoteAddress: address },
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk;
    },
  };
}

async function callRoute(route, req) {
  const { res, done } = makeResponse();
  route.handler(req, res);
  await done;
  return { status: res.status, json: res.body === null ? null : JSON.parse(res.body), headers: res.headers };
}

test("isLoopbackRequest：只认回环 Host、拒绝跨站 Origin", () => {
  assert.equal(isLoopbackRequest(request()), true);
  assert.equal(isLoopbackRequest(request({ address: "10.0.0.2" })), false);
  assert.equal(isLoopbackRequest({ ...request(), headers: { host: "127.0.0.1:43210", "sec-fetch-site": "cross-site" } }), false);
  assert.equal(isLoopbackRequest({ ...request(), headers: { host: "127.0.0.1:43210", origin: "http://evil.example" } }), false);
  assert.equal(isLoopbackRequest({ ...request(), headers: { host: "127.0.0.1:43210", origin: "http://127.0.0.1:43210" } }), true);
});

test("helperEnv：helper 以 Electron Node 模式运行但显式关闭 ASAR 补丁（否则读不了 app.asar 原始字节）", () => {
  const env = helperEnv({ PATH: "p", ELECTRON_RUN_AS_NODE: undefined });
  assert.equal(env.ELECTRON_RUN_AS_NODE, "1");
  assert.equal(env.ELECTRON_NO_ASAR, "1");
  assert.equal(env.PATH, "p");
});

test("countActiveWork：running agent + running job 计入；空闲为 0", () => {
  const idle = new Map([
    ["agents", { list: () => [{ id: "a1", status: "idle", inbox: { nextTurn: [], nextStep: [] } }] }],
    ["jobs", { list: () => [{ id: "j1", status: "done" }] }],
  ]);
  assert.equal(countActiveWork({ get: (key) => idle.get(key) }), 0);

  const busy = new Map([
    [
      "agents",
      {
        list: () => [
          { id: "a1", status: "running", inbox: { nextTurn: [], nextStep: [] } },
          { id: "a2", status: "idle", inbox: { nextTurn: [1], nextStep: [] } },
        ],
      },
    ],
    ["jobs", { list: (_id) => [{ id: "j1", status: "running" }, { id: "j2", status: "stopping" }, { id: "j3", status: "done" }] }],
  ]);
  assert.equal(countActiveWork({ get: (key) => busy.get(key) }), 4);
});

test("apply：注册 state/enable/poll/tray-action/health 五条路由，握手文件写进新目录", async (t) => {
  const dshHome = tmp(t);
  const installRoot = makeInstallRoot(t);
  const { ctx, routes, cleanups } = makeCtx();
  apply(ctx, {}, { dshHome, installRoot, hostPid: 111, mainPid: 222, log: { info() {}, warn() {}, error() {}, debug() {} } });
  t.after(() => {
    for (const dispose of cleanups) {
      if (typeof dispose === "function") dispose();
    }
  });

  for (const suffix of ["/state", "/health", "/enable", "/poll", "/tray/action"]) {
    assert.ok(routes.has(API_PREFIX + suffix), "route " + suffix);
  }
  assert.equal(routes.get(API_PREFIX + "/tray/action").auth, "anonymous");
  assert.equal(routes.get(API_PREFIX + "/state").auth, undefined, "状态路由用默认鉴权");

  const statePath = join(dshHome, "tray-bridge", "shell-bridge.json");
  assert.ok(existsSync(statePath));
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  assert.equal(state.hostPid, 111);
  assert.equal(state.origin, "http://127.0.0.1:43210");
  assert.match(state.guiUrl, /\?token=entry-token/);
  assert.equal(typeof state.token, "string");
  assert.ok(state.token.length >= 32);

  const initial = await callRoute(routes.get(API_PREFIX + "/state"), request({ url: API_PREFIX + "/state" }));
  assert.equal(initial.status, 200);
  assert.equal(initial.json.ok, true);
  assert.equal(initial.json.status, "inactive");
  assert.equal(initial.json.enabled, false);
  assert.equal(initial.json.installState, "absent");
  assert.equal(initial.json.installedVersion, null);
  assert.equal(initial.json.canEnable, true);
  assert.equal(initial.json.version, PLUGIN_VERSION);

  const denied = await callRoute(
    routes.get(API_PREFIX + "/state"),
    request({ url: API_PREFIX + "/state", address: "10.0.0.2" }),
  );
  assert.equal(denied.status, 403);
});

test("tray/action 与 /poll 端到端：token 鉴权 → 入队 → 游标取走；错误 token 403", async (t) => {
  const dshHome = tmp(t);
  const installRoot = makeInstallRoot(t);
  const { ctx, routes, cleanups } = makeCtx();
  apply(ctx, {}, { dshHome, installRoot, hostPid: 111, mainPid: 222, log: { info() {}, warn() {}, error() {}, debug() {} } });
  t.after(() => {
    for (const dispose of cleanups) if (typeof dispose === "function") dispose();
  });
  const state = JSON.parse(readFileSync(shellStateFilePath(dshHome), "utf8"));

  const bad = await callRoute(
    routes.get(API_PREFIX + "/tray/action"),
    request({ method: "POST", url: API_PREFIX + "/tray/action", body: { token: "wrong", action: "new-session" } }),
  );
  assert.equal(bad.status, 403);

  const ok = await callRoute(
    routes.get(API_PREFIX + "/tray/action"),
    request({ method: "POST", url: API_PREFIX + "/tray/action", body: { token: state.token, action: "new-session" } }),
  );
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json, { ok: true });

  const polled = await callRoute(
    routes.get(API_PREFIX + "/poll"),
    request({ url: API_PREFIX + "/poll?afterAction=0" }),
  );
  assert.equal(polled.status, 200);
  assert.deepEqual(polled.json, { actions: [{ seq: 1, action: "new-session" }], actionLastSeq: 1, actionReset: false });

  const after = await callRoute(routes.get(API_PREFIX + "/poll"), request({ url: API_PREFIX + "/poll?afterAction=1" }));
  assert.deepEqual(after.json.actions, []);
  assert.equal(after.json.actionLastSeq, 1);

  // 第二条指令：新页面 bootstrap 只对齐游标，不消费；多客户端同一游标只交付一次。
  const second = await callRoute(
    routes.get(API_PREFIX + "/tray/action"),
    request({ method: "POST", url: API_PREFIX + "/tray/action", body: { token: state.token, action: "new-session" } }),
  );
  assert.equal(second.status, 200);

  const bootstrap = await callRoute(
    routes.get(API_PREFIX + "/poll"),
    request({ url: API_PREFIX + "/poll?afterAction=0&bootstrap=1" }),
  );
  assert.equal(bootstrap.status, 200);
  assert.deepEqual(bootstrap.json.actions, []);
  assert.equal(bootstrap.json.actionLastSeq, 2);
  assert.equal(bootstrap.json.actionReset, false);

  const firstClient = await callRoute(
    routes.get(API_PREFIX + "/poll"),
    request({ url: API_PREFIX + "/poll?afterAction=1" }),
  );
  assert.deepEqual(firstClient.json.actions, [{ seq: 2, action: "new-session" }]);
  assert.equal(firstClient.json.actionLastSeq, 2);

  const laggingClient = await callRoute(
    routes.get(API_PREFIX + "/poll"),
    request({ url: API_PREFIX + "/poll?afterAction=1" }),
  );
  assert.deepEqual(laggingClient.json.actions, []);
  assert.equal(laggingClient.json.actionLastSeq, 2);
  assert.equal(laggingClient.json.actionReset, false);

  const third = await callRoute(
    routes.get(API_PREFIX + "/tray/action"),
    request({ method: "POST", url: API_PREFIX + "/tray/action", body: { token: state.token, action: "new-session" } }),
  );
  assert.equal(third.status, 200);

  const thirdFirst = await callRoute(
    routes.get(API_PREFIX + "/poll"),
    request({ url: API_PREFIX + "/poll?afterAction=1" }),
  );
  assert.deepEqual(thirdFirst.json.actions, [{ seq: 3, action: "new-session" }]);
  const thirdSecond = await callRoute(
    routes.get(API_PREFIX + "/poll"),
    request({ url: API_PREFIX + "/poll?afterAction=1" }),
  );
  assert.deepEqual(thirdSecond.json.actions, []);
});

test("poll bootstrap 对齐已交付游标：不跳过已入队未交付的 new-session；新客户端对齐 deliveredSeq 不重复消费", async (t) => {
  const dshHome = tmp(t);
  const installRoot = makeInstallRoot(t);
  const { ctx, routes, cleanups } = makeCtx();
  apply(ctx, {}, { dshHome, installRoot, hostPid: 111, mainPid: 222, log: { info() {}, warn() {}, error() {}, debug() {} } });
  t.after(() => {
    for (const dispose of cleanups) if (typeof dispose === "function") dispose();
  });
  const state = JSON.parse(readFileSync(shellStateFilePath(dshHome), "utf8"));
  const postAction = async () => {
    const res = await callRoute(
      routes.get(API_PREFIX + "/tray/action"),
      request({ method: "POST", url: API_PREFIX + "/tray/action", body: { token: state.token, action: "new-session" } }),
    );
    assert.equal(res.status, 200);
  };
  const poll = (query) => callRoute(routes.get(API_PREFIX + "/poll"), request({ url: API_PREFIX + "/poll" + query }));

  // 没有任何客户端先领取：seq=1 已入队但未交付。
  await postAction();
  const bootstrap0 = await poll("?afterAction=0&bootstrap=1");
  assert.equal(bootstrap0.status, 200);
  assert.deepEqual(bootstrap0.json, { actions: [], actionLastSeq: 1, deliveredSeq: 0, actionReset: false });

  // 普通 /poll 交付 seq=1，不跳过它。
  const first = await poll("?afterAction=0");
  assert.deepEqual(first.json.actions, [{ seq: 1, action: "new-session" }]);
  assert.equal(first.json.actionLastSeq, 1);
  assert.equal(first.json.deliveredSeq, undefined, "普通 /poll 响应不新增 deliveredSeq 字段");

  // 已交付后，bootstrap（即使 afterAction=0）对齐到 deliveredSeq=1，不再重复消费。
  const bootstrap1 = await poll("?afterAction=0&bootstrap=1");
  assert.deepEqual(bootstrap1.json, { actions: [], actionLastSeq: 1, deliveredSeq: 1, actionReset: false });

  // seq=2 入队未交付：bootstrap 仍报 deliveredSeq=1、actionLastSeq=2。
  await postAction();
  const bootstrap2 = await poll("?afterAction=0&bootstrap=1");
  assert.deepEqual(bootstrap2.json, { actions: [], actionLastSeq: 2, deliveredSeq: 1, actionReset: false });

  // 新客户端按 deliveredSeq=1 的下一次普通 tick 拿到 seq=2。
  const second = await poll("?afterAction=1");
  assert.deepEqual(second.json.actions, [{ seq: 2, action: "new-session" }]);
  assert.equal(second.json.actionLastSeq, 2);
  const bootstrap3 = await poll("?afterAction=0&bootstrap=1");
  assert.equal(bootstrap3.json.deliveredSeq, 2);

  // 普通 poll 再拉不重复交付。
  const again = await poll("?afterAction=1");
  assert.deepEqual(again.json.actions, []);
});

test("apply：webServer origin 延迟就绪 → 重试后发布 shell-bridge.json", async (t) => {
  const dshHome = tmp(t);
  const installRoot = makeInstallRoot(t);
  const fake = makeCtx({ origin: "" });
  const { log } = makeLog();
  apply(fake.ctx, {}, {
    dshHome,
    installRoot,
    hostPid: 111,
    mainPid: 222,
    retryIntervalMs: 10,
    retryTimeoutMs: 200,
    log,
  });
  t.after(() => disposeAll(fake.cleanups));

  const statePath = shellStateFilePath(dshHome);
  assert.equal(existsSync(statePath), false, "origin 为空时不应写状态文件");

  fake.setOrigin("http://127.0.0.1:43210");
  await waitFor(() => existsSync(statePath), 500);

  const state = JSON.parse(readFileSync(statePath, "utf8"));
  assert.equal(state.origin, "http://127.0.0.1:43210");
  assert.equal(state.hostPid, 111);
  assert.equal(typeof state.token, "string");
  assert.ok(state.token.length >= 32, "token 应为非空随机串");
  assert.match(state.guiUrl, /\?token=entry-token/);

  const action = await callRoute(
    fake.routes.get(API_PREFIX + "/tray/action"),
    request({ method: "POST", url: API_PREFIX + "/tray/action", body: { token: state.token, action: "new-session" } }),
  );
  assert.equal(action.status, 200);
  assert.deepEqual(action.json, { ok: true });
});

test("apply：entry-url 晚到 → 重试把 shell-bridge.json.guiUrl 更新为已鉴权 URL", async (t) => {
  const dshHome = tmp(t);
  const installRoot = makeInstallRoot(t);
  const fake = makeCtx({ entryEnabled: false });
  const { log } = makeLog();
  apply(fake.ctx, {}, {
    dshHome,
    installRoot,
    hostPid: 111,
    mainPid: 222,
    retryIntervalMs: 10,
    retryTimeoutMs: 200,
    log,
  });
  t.after(() => disposeAll(fake.cleanups));

  const statePath = shellStateFilePath(dshHome);
  assert.ok(existsSync(statePath), "origin 立刻可用应写出状态文件");
  const initial = JSON.parse(readFileSync(statePath, "utf8"));
  assert.equal(initial.origin, "http://127.0.0.1:43210");
  assert.equal(initial.guiUrl, initial.origin, "entry-url 未就绪时 guiUrl 回落裸 origin");

  fake.setEntryEnabled(true);
  await waitFor(() => {
    const current = JSON.parse(readFileSync(statePath, "utf8"));
    return typeof current.guiUrl === "string" && current.guiUrl.includes("token=entry-token");
  }, 500);

  const updated = JSON.parse(readFileSync(statePath, "utf8"));
  assert.equal(updated.token, initial.token, "只更新 guiUrl，token 不变");
  assert.equal(updated.origin, initial.origin);
  assert.equal(updated.guiUrl, "http://127.0.0.1:43210/?token=entry-token");
});

test("apply：重试有界且 dispose 清理（origin 始终为空）", async (t) => {
  const dshHome = tmp(t);
  const installRoot = makeInstallRoot(t);
  const fake = makeCtx({ origin: "" });
  const { log } = makeLog();
  apply(fake.ctx, {}, {
    dshHome,
    installRoot,
    hostPid: 111,
    mainPid: 222,
    retryIntervalMs: 10,
    retryTimeoutMs: 200,
    log,
  });

  const statePath = shellStateFilePath(dshHome);
  assert.equal(existsSync(statePath), false);
  // 立即执行 disposer：此后即使 origin 就绪也不应再重试写文件。
  disposeAll(fake.cleanups);
  fake.setOrigin("http://127.0.0.1:43210");
  await sleep(60); // > retryIntervalMs * 3

  assert.equal(existsSync(statePath), false, "dispose 后重试定时器不得再写状态文件");
});

test("apply：origin 非空但存储不可写 → 写入失败 warn 仅首次与截止各一次", async (t) => {
  const dshHome = tmp(t);
  const installRoot = makeInstallRoot(t);
  // 用同名文件占住 tray-bridge 目录，使 shell-bridge.json 写盘失败（origin 仍非空）。
  writeFileSync(join(dshHome, "tray-bridge"), "not a directory");
  const fake = makeCtx();
  const { log, entries } = makeLog();
  apply(fake.ctx, {}, {
    dshHome,
    installRoot,
    hostPid: 111,
    mainPid: 222,
    retryIntervalMs: 10,
    retryTimeoutMs: 80,
    log,
  });
  t.after(() => disposeAll(fake.cleanups));

  const statePath = shellStateFilePath(dshHome);
  assert.equal(existsSync(statePath), false);
  assert.equal(entries.warn.length, 1, "首次写盘失败只 warn 一次");
  assert.match(String(entries.warn[0].message), /写入失败/);
  await waitFor(() => entries.warn.length >= 2, 500);
  assert.equal(entries.warn.length, 2, "重试期间不得每拍重复桥写入失败 warn（首次 + 截止共 2 条）");
  assert.equal(entries.error.length, 0);
  assert.match(String(entries.warn[1].message), /超时/);
  assert.equal(existsSync(statePath), false);
});

test("apply：origin 始终为空 → 到 retryTimeoutMs 截止后停止重试并只告警一次", async (t) => {
  const dshHome = tmp(t);
  const installRoot = makeInstallRoot(t);
  const fake = makeCtx({ origin: "" });
  const { log, entries } = makeLog();
  apply(fake.ctx, {}, {
    dshHome,
    installRoot,
    hostPid: 111,
    mainPid: 222,
    retryIntervalMs: 10,
    retryTimeoutMs: 80,
    log,
  });
  t.after(() => disposeAll(fake.cleanups));

  const statePath = shellStateFilePath(dshHome);
  assert.equal(existsSync(statePath), false);
  assert.equal(entries.warn.length, 1, "首次尝试失败只 warn 一次");
  await waitFor(() => entries.warn.length >= 2, 500);
  assert.equal(entries.warn.length, 2, "首次失败与截止各 warn 一次，重试期间不重复输出");
  assert.equal(entries.error.length, 0);

  // 截止后即使 origin 就绪也不再重试。
  fake.setOrigin("http://127.0.0.1:43210");
  await sleep(60); // > retryIntervalMs * 3
  assert.equal(existsSync(statePath), false, "超过 retryTimeoutMs 后不得继续轮询");
  assert.equal(entries.warn.length, 2);
});

test("enable：无活跃任务 → 202、写 request/pending、spawn helper；状态变 pending", async (t) => {
  const dshHome = tmp(t);
  const installRoot = makeInstallRoot(t);
  const { ctx, routes, cleanups } = makeCtx();
  const spawns = [];
  apply(ctx, {}, {
    dshHome,
    installRoot,
    hostPid: 111,
    mainPid: 222,
    spawnHelper: (requestPath) => {
      spawns.push(requestPath);
      return { pid: 99999998 };
    },
    log: { info() {}, warn() {}, error() {}, debug() {} },
  });
  t.after(() => {
    for (const dispose of cleanups) if (typeof dispose === "function") dispose();
  });

  const result = await callRoute(
    routes.get(API_PREFIX + "/enable"),
    request({ method: "POST", url: API_PREFIX + "/enable", body: {} }),
  );
  assert.equal(result.status, 202);
  assert.equal(result.json.ok, true);
  assert.equal(result.json.pending, true);
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0], requestFilePath(dshHome));

  const requestJson = JSON.parse(readFileSync(requestFilePath(dshHome), "utf8"));
  assert.equal(requestJson.installRoot, installRoot);
  assert.equal(requestJson.mainPid, 222);
  assert.equal(requestJson.hostPid, 111);
  assert.equal(requestJson.dshHome, dshHome);
  assert.ok(requestJson.exePath.endsWith("DeepSeek Harness.exe"));

  const journal = readJournal(dshHome);
  assert.equal(journal.phase, "pending");
  assert.equal(journal.attemptId, requestJson.attemptId);
  assert.equal(journal.helperPid, 99999998);

  const stateAfter = await callRoute(routes.get(API_PREFIX + "/state"), request({ url: API_PREFIX + "/state" }));
  assert.equal(stateAfter.json.status, "pending");
  assert.equal(stateAfter.json.pending, true);
  assert.equal(stateAfter.json.canEnable, false);
});

test("enable：有活跃任务 → 409 active-work，不 spawn；force:true 才继续", async (t) => {
  const dshHome = tmp(t);
  const installRoot = makeInstallRoot(t);
  const { ctx, routes, cleanups } = makeCtx({
    agents: [{ id: "a1", status: "running", inbox: { nextTurn: [], nextStep: [] } }],
  });
  let spawnCount = 0;
  apply(ctx, {}, {
    dshHome,
    installRoot,
    hostPid: 111,
    mainPid: 222,
    spawnHelper: () => {
      spawnCount += 1;
      return { pid: 99999997 };
    },
    log: { info() {}, warn() {}, error() {}, debug() {} },
  });
  t.after(() => {
    for (const dispose of cleanups) if (typeof dispose === "function") dispose();
  });

  const blocked = await callRoute(
    routes.get(API_PREFIX + "/enable"),
    request({ method: "POST", url: API_PREFIX + "/enable", body: {} }),
  );
  assert.equal(blocked.status, 409);
  assert.equal(blocked.json.ok, false);
  assert.equal(blocked.json.reason, "active-work");
  assert.equal(blocked.json.activeWork, 1);
  assert.equal(spawnCount, 0);
  assert.equal(readJournal(dshHome), null);

  const forced = await callRoute(
    routes.get(API_PREFIX + "/enable"),
    request({ method: "POST", url: API_PREFIX + "/enable", body: { force: true } }),
  );
  assert.equal(forced.status, 202);
  assert.equal(spawnCount, 1);
});

test("enable：unrecognized / pending 错误响应 ok:false（不被 before.ok 覆盖）", async (t) => {
  const missingHome = tmp(t);
  const missingRoot = join(tmp(t), "not-a-dsh-root");
  const first = makeCtx();
  apply(first.ctx, {}, {
    dshHome: missingHome,
    installRoot: missingRoot,
    hostPid: 111,
    mainPid: 222,
    spawnHelper: () => ({ pid: 99999996 }),
    log: { info() {}, warn() {}, error() {}, debug() {} },
  });
  t.after(() => {
    for (const dispose of first.cleanups) if (typeof dispose === "function") dispose();
  });

  const unrecognized = await callRoute(
    first.routes.get(API_PREFIX + "/enable"),
    request({ method: "POST", url: API_PREFIX + "/enable", body: {} }),
  );
  assert.equal(unrecognized.status, 500);
  assert.equal(unrecognized.json.ok, false);
  assert.equal(unrecognized.json.reason, "unrecognized");

  const dshHome = tmp(t);
  const installRoot = makeInstallRoot(t);
  const second = makeCtx();
  apply(second.ctx, {}, {
    dshHome,
    installRoot,
    hostPid: 111,
    mainPid: 222,
    spawnHelper: () => ({ pid: 99999996 }),
    log: { info() {}, warn() {}, error() {}, debug() {} },
  });
  t.after(() => {
    for (const dispose of second.cleanups) if (typeof dispose === "function") dispose();
  });

  writeJournal(dshHome, { phase: "pending", helperPid: process.pid, message: null });
  const pending = await callRoute(
    second.routes.get(API_PREFIX + "/enable"),
    request({ method: "POST", url: API_PREFIX + "/enable", body: {} }),
  );
  assert.equal(pending.status, 409);
  assert.equal(pending.json.ok, false);
  assert.equal(pending.json.reason, "pending");
});

test("buildStatus：陈旧 pending 状态记录遇到存活 helperPid 也判 failed", (t) => {
  const dshHome = tmp(t);
  const root = tmp(t);
  writeFileSync(join(root, "DeepSeek Harness.exe"), "exe");
  const base = {
    version: 1,
    phase: "installing",
    helperPid: process.pid,
    updatedAt: "2020-01-01T00:00:00.000Z",
    message: null,
  };
  writeJsonAtomic(journalFilePath(dshHome), base);
  const stale = buildStatus({ installRoot: root, dshHome });
  assert.equal(stale.status, "failed");
  assert.equal(stale.pending, false);
  assert.equal(stale.canEnable, true);

  writeJsonAtomic(journalFilePath(dshHome), { ...base, updatedAt: new Date().toISOString() });
  const fresh = buildStatus({ installRoot: root, dshHome });
  assert.equal(fresh.status, "pending");
  assert.equal(fresh.pending, true);
  assert.equal(fresh.canEnable, false);
});

test("buildStatus：状态机各态（inactive/active/outdated/failed/unrecognized）", (t) => {
  const dshHome = tmp(t);
  const root = tmp(t);
  writeFileSync(join(root, "DeepSeek Harness.exe"), "exe");
  const base = { installRoot: root, dshHome };
  assert.equal(buildStatus(base).status, "inactive");

  // 未识别目录
  assert.equal(buildStatus({ ...base, installRoot: join(root, "nope") }).status, "unrecognized");

  // 模拟安装完成
  mkdirSync(join(root, "resources", "app"), { recursive: true });
  writeJournal(dshHome, { phase: "verified", message: null, helperPid: null });
  assert.equal(buildStatus(base).status, "inactive");

  // 有效安装（用真实安装器的完整 fixture 太重：这里只验证状态命名）
  // 见 installer.test.mjs 里 installed 的完整覆盖。

  writeJournal(dshHome, { phase: "failed", message: "boom" });
  const failed = buildStatus(base);
  assert.equal(failed.status, "failed");
  assert.equal(failed.message, "boom");
  assert.equal(failed.canEnable, true);
});

function makeInstalledBridgeFixture(t, { mainTransform = (text) => text, cliDrift = false } = {}) {
  const dshHome = tmp(t);
  const root = tmp(t);
  writeFileSync(join(root, "DeepSeek Harness.exe"), "exe");
  const app = join(root, "resources", "app");
  mkdirSync(join(app, "lib"), { recursive: true });
  const main = 'import { app } from "electron";\nexport {};\n';
  writeFileSync(join(app, "lib", "main.js"), mainTransform(insertBridgeSnippet(main).text));
  const installedModules = join(app, "lib", "dsh-tray-bridge");
  mkdirSync(installedModules, { recursive: true });
  const sourceDir = defaultBridgeSourceDir();
  for (const name of BRIDGE_MODULE_FILES) copyFileSync(join(sourceDir, name), join(installedModules, name));
  writeFileSync(
    join(installedModules, BRIDGE_MANIFEST_FILE),
    JSON.stringify({ version: 1, pluginVersion: PLUGIN_VERSION, installedAt: "2026-12-17T00:00:00.000Z" }),
  );

  // 完整 installed fixture 也包含两处已打补丁的 CLI（inspectBridge 校验 CLI 补丁完好）。
  const cliShimSource = [
    "@echo off",
    "setlocal DisableDelayedExpansion",
    'set "ELECTRON_RUN_AS_NODE=1"',
    '"%~dp0..\\..\\..\\..\\DeepSeek Harness.exe" --expose-internals "%~dp0..\\..\\..\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js" %*',
    "exit /b %errorlevel%",
    "",
  ].join("\r\n");
  const hostCliSource = [
    "async function main() {",
    '\tconst runtimeDir = resolve(import.meta.dirname, "../../../..");',
    '\tawait runDesktopCli(runtimeDir, join(dirname(runtimeArchivePath(runtimeDir) ?? runtimeDir), "runtime"));',
    "}",
    "",
  ].join("\n");
  const cliShimPath = join(root, "resources", "runtime", "cli", "bin", "dsh.cmd");
  const hostCliPath = join(app, "dsh", "node_modules", "@deepseek-ai", "dsh-desktop-host", "lib", "cli.js");
  mkdirSync(join(root, "resources", "runtime", "cli", "bin"), { recursive: true });
  mkdirSync(join(app, "dsh", "node_modules", "@deepseek-ai", "dsh-desktop-host", "lib"), { recursive: true });
  writeFileSync(cliShimPath, cliDrift ? cliShimSource : patchCliShim(cliShimSource).text);
  writeFileSync(hostCliPath, patchHostCli(hostCliSource).text);
  writeJournal(dshHome, { phase: "verified", message: null, helperPid: null });
  return { dshHome, root };
}

test("buildStatus：装好的桥 → active/enabled；新官方 app.asar 放回 → inactive（更新后回退）", (t) => {
  const { dshHome, root } = makeInstalledBridgeFixture(t);

  const active = buildStatus({ installRoot: root, dshHome });
  assert.equal(active.status, "active");
  assert.equal(active.enabled, true);
  assert.equal(active.canEnable, false);
  assert.equal(active.snippetUnrecognized, false);
  assert.equal(active.installState, "installed");
  assert.equal(active.installedVersion, PLUGIN_VERSION);

  // 模拟 DSH 更新：新 app.asar 放回，旧 app 目录还在。必须立刻变 inactive，且面板不自动修。
  writeFileSync(join(root, "resources", "app.asar"), "new official archive");
  const afterUpdate = buildStatus({ installRoot: root, dshHome });
  assert.equal(afterUpdate.status, "inactive");
  assert.equal(afterUpdate.enabled, false);
  assert.equal(afterUpdate.snippetUnrecognized, false);
  assert.equal(afterUpdate.installState, "absent");
  assert.equal(afterUpdate.installedVersion, null);
  assert.equal(afterUpdate.canEnable, true);
});

test("buildStatus：main.js 片段形状不可识别 → outdated/snippetUnrecognized 且 canEnable=false", (t) => {
  const { dshHome, root } = makeInstalledBridgeFixture(t, {
    mainTransform: (text) =>
      text.replace(BRIDGE_SNIPPET, `\n${BRIDGE_MARKER}\nimport "./dsh-tray-bridge/plugin.js";\n`),
  });

  const snippet = buildStatus({ installRoot: root, dshHome });
  assert.equal(snippet.status, "outdated");
  assert.equal(snippet.installState, "outdated");
  assert.equal(snippet.enabled, false);
  assert.equal(snippet.snippetUnrecognized, true);
  assert.equal(snippet.canEnable, false);
  assert.match(snippet.installDetail, /重新启用会被拒绝/);
  assert.match(snippet.installDetail, /人工恢复/);
});

test("buildStatus：CLI 补丁被还原（snippet 正常）→ outdated 但仍可重新启用", (t) => {
  const { dshHome, root } = makeInstalledBridgeFixture(t, { cliDrift: true });

  const cli = buildStatus({ installRoot: root, dshHome });
  assert.equal(cli.status, "outdated");
  assert.equal(cli.snippetUnrecognized, false);
  assert.equal(cli.canEnable, true);
  assert.match(cli.installDetail, /CLI 补丁缺失或被还原/);
});

test("web-compat 路由：GET plan / POST apply / POST recover 可注入调用，方法/Loopback/JSON/错误码映射", async (t) => {
  const dshHome = tmp(t);
  const installRoot = makeInstallRoot(t);
  const { ctx, routes, cleanups } = makeCtx();
  const calls = [];
  let planError = null;
  let applyError = null;
  const webCompat = {
    plan: (options) => {
      calls.push(["plan", options]);
      if (planError !== null) throw planError;
      return { ok: true, runtimeVersion: "0.3.0-rc.3", decisions: [], trial: { bundles: [] } };
    },
    apply: async (options) => {
      calls.push(["apply", options]);
      if (applyError !== null) throw applyError;
      return { ok: true, changed: true, rounds: 1, quarantined: [], applied: { bundles: [], dependencies: {} }, probe: null };
    },
    recover: async (options) => {
      calls.push(["recover", options]);
      return { ok: true, recovered: true };
    },
  };
  apply(ctx, {}, {
    dshHome,
    installRoot,
    hostPid: 111,
    mainPid: 222,
    webCompat,
    log: { info() {}, warn() {}, error() {}, debug() {} },
  });
  t.after(() => {
    for (const dispose of cleanups.splice(0)) {
      if (typeof dispose === "function") dispose();
    }
  });

  for (const suffix of ["/web-compat/plan", "/web-compat/apply", "/web-compat/recover"]) {
    assert.ok(routes.has(API_PREFIX + suffix), "route " + suffix);
  }
  assert.equal(routes.get(API_PREFIX + "/web-compat/plan").auth, undefined, "web-compat 路由用默认鉴权");

  const planRes = await callRoute(
    routes.get(`${API_PREFIX}/web-compat/plan`),
    request({ url: `${API_PREFIX}/web-compat/plan` }),
  );
  assert.equal(planRes.status, 200);
  assert.equal(planRes.json.ok, true);
  assert.deepEqual(calls[0], ["plan", { dshHome, installRoot }]);

  const applyRes = await callRoute(
    routes.get(`${API_PREFIX}/web-compat/apply`),
    request({ method: "POST", url: `${API_PREFIX}/web-compat/apply`, body: { stopService: true } }),
  );
  assert.equal(applyRes.status, 200);
  assert.deepEqual(calls[1], ["apply", { dshHome, installRoot, stopService: true }]);

  const applyDefault = await callRoute(
    routes.get(`${API_PREFIX}/web-compat/apply`),
    request({ method: "POST", url: `${API_PREFIX}/web-compat/apply` }),
  );
  assert.equal(applyDefault.status, 200);
  assert.deepEqual(calls[2], ["apply", { dshHome, installRoot, stopService: false }]);

  const recoverRes = await callRoute(
    routes.get(`${API_PREFIX}/web-compat/recover`),
    request({ method: "POST", url: `${API_PREFIX}/web-compat/recover`, body: { stopService: false } }),
  );
  assert.equal(recoverRes.status, 200);
  assert.deepEqual(calls[3], ["recover", { dshHome, installRoot, stopService: false }]);

  const wrongMethod = await callRoute(
    routes.get(`${API_PREFIX}/web-compat/apply`),
    request({ url: `${API_PREFIX}/web-compat/apply` }),
  );
  assert.equal(wrongMethod.status, 405);
  const denied = await callRoute(
    routes.get(`${API_PREFIX}/web-compat/plan`),
    request({ url: `${API_PREFIX}/web-compat/plan`, address: "10.0.0.2" }),
  );
  assert.equal(denied.status, 403);

  const badReq = {
    ...request({ method: "POST", url: `${API_PREFIX}/web-compat/apply` }),
    async *[Symbol.asyncIterator]() {
      yield Buffer.from("{bad");
    },
  };
  badReq.socket = { remoteAddress: "127.0.0.1" };
  badReq.headers = { host: "127.0.0.1:43210" };
  const badBody = await callRoute(routes.get(`${API_PREFIX}/web-compat/apply`), badReq);
  assert.equal(badBody.status, 400);
  assert.deepEqual(badBody.json, { error: "invalid json body" });

  applyError = Object.assign(new Error("网页版服务正在运行"), { code: "web-service-running" });
  const conflict = await callRoute(
    routes.get(`${API_PREFIX}/web-compat/apply`),
    request({ method: "POST", url: `${API_PREFIX}/web-compat/apply` }),
  );
  assert.equal(conflict.status, 409);
  assert.deepEqual(conflict.json, { ok: false, code: "web-service-running", message: "网页版服务正在运行" });

  planError = Object.assign(new Error("坏策略"), { code: "policy-invalid" });
  const serverError = await callRoute(
    routes.get(`${API_PREFIX}/web-compat/plan`),
    request({ url: `${API_PREFIX}/web-compat/plan` }),
  );
  assert.equal(serverError.status, 500);
  assert.deepEqual(serverError.json, { ok: false, code: "policy-invalid", message: "坏策略" });

  const second = makeCtx();
  apply(second.ctx, {}, {
    dshHome,
    installRoot: null,
    hostPid: 111,
    mainPid: 222,
    webCompat,
    log: { info() {}, warn() {}, error() {}, debug() {} },
  });
  t.after(() => {
    for (const dispose of second.cleanups.splice(0)) {
      if (typeof dispose === "function") dispose();
    }
  });
  const missingRoot = await callRoute(
    second.routes.get(`${API_PREFIX}/web-compat/plan`),
    request({ url: `${API_PREFIX}/web-compat/plan` }),
  );
  assert.equal(missingRoot.status, 500);
  assert.equal(missingRoot.json.code, "install-root-missing");
});

test("卸载清理：插件 dispose 后依赖被移除时清理 profile 残留的包链接", async (t) => {
  const dshHome = tmp(t);
  const installRoot = makeInstallRoot(t);
  const profileDir = tmp(t);
  const target = join(profileDir, "link-target");
  mkdirSync(join(profileDir, "node_modules"), { recursive: true });
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "package.json"), JSON.stringify({ name: "dsh-tray-bridge", version: "0.3.6" }), "utf8");
  writeFileSync(join(target, "keep.txt"), "keep", "utf8");
  const link = join(profileDir, "node_modules", "dsh-tray-bridge");
  symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
  writeFileSync(
    join(profileDir, "package.json"),
    JSON.stringify({
      dependencies: { "dsh-tray-bridge": "link:" + target },
      dsh: { profile: { bundles: ["dsh-tray-bridge"] } },
    }),
    "utf8",
  );
  const { ctx, cleanups } = makeCtx();
  const { log } = makeLog();
  apply(ctx, {}, { dshHome, installRoot, profileDir, hostPid: 111, mainPid: 222, log });
  disposeAll(cleanups);
  writeFileSync(
    join(profileDir, "package.json"),
    JSON.stringify({ dependencies: {}, dsh: { profile: { bundles: [] } } }),
    "utf8",
  );
  await waitFor(() => !existsSync(link), 2000);
  assert.equal(existsSync(join(target, "keep.txt")), true, "不得删除链接目标");
});

test("buildStatus：传入 install 预计算结果时不再自行体检，未传时行为不变", (t) => {
  const dshHome = tmp(t);
  const root = tmp(t);
  writeFileSync(join(root, "DeepSeek Harness.exe"), "exe");
  assert.equal(buildStatus({ installRoot: root, dshHome }).status, "inactive");

  const injected = buildStatus({
    installRoot: join(root, "does-not-exist"),
    dshHome,
    install: {
      state: "outdated",
      layout: "unpacked",
      installed: false,
      legacy: false,
      installedVersion: "0.0.1",
      detail: "injected detail",
    },
  });
  assert.equal(injected.status, "outdated");
  assert.equal(injected.installState, "outdated");
  assert.equal(injected.installDetail, "injected detail");
  assert.equal(injected.installedVersion, "0.0.1");
  assert.equal(injected.layout, "unpacked");
  assert.equal(injected.canEnable, true);
});

test("/state：复用 install 体检缓存；安装文件变化后立即重新体检", async (t) => {
  const { dshHome, root } = makeInstalledBridgeFixture(t);
  const { ctx, routes, cleanups } = makeCtx();
  apply(ctx, {}, {
    dshHome,
    installRoot: root,
    hostPid: 111,
    mainPid: 222,
    log: { info() {}, warn() {}, error() {}, debug() {} },
  });
  t.after(() => disposeAll(cleanups));

  const modulePath = join(root, "resources", "app", "lib", "dsh-tray-bridge", "plugin.js");
  const fixed = new Date("2026-02-01T00:00:00.000Z");
  utimesSync(modulePath, fixed, fixed);

  const first = await callRoute(routes.get(`${API_PREFIX}/state`), request({ url: `${API_PREFIX}/state` }));
  assert.equal(first.json.status, "active");

  // 同 size 改内容并把 mtime 还原：stat 签名不变 → 命中缓存（真实体检会判 module drift）。
  const bytes = readFileSync(modulePath);
  bytes[0] ^= 0x01;
  writeFileSync(modulePath, bytes);
  utimesSync(modulePath, fixed, fixed);
  const cached = await callRoute(routes.get(`${API_PREFIX}/state`), request({ url: `${API_PREFIX}/state` }));
  assert.equal(cached.json.status, "active");

  // 仅改 mtime：签名变化 → 立即重新体检 → outdated。
  const later = new Date(fixed.getTime() + 5000);
  utimesSync(modulePath, later, later);
  const outdated = await callRoute(routes.get(`${API_PREFIX}/state`), request({ url: `${API_PREFIX}/state` }));
  assert.equal(outdated.json.status, "outdated");
  assert.equal(outdated.json.installState, "outdated");

  // app.asar 出现：布局回退 packed → inactive/absent。
  writeFileSync(join(root, "resources", "app.asar"), "new official archive");
  const packed = await callRoute(routes.get(`${API_PREFIX}/state`), request({ url: `${API_PREFIX}/state` }));
  assert.equal(packed.json.installState, "absent");
  assert.equal(packed.json.status, "inactive");
  assert.equal(packed.json.enabled, false);
});

test("enable：/state 缓存过 active 后仍按实时体检判定（app.asar 出现 → 进入 spawn）", async (t) => {
  const { dshHome, root } = makeInstalledBridgeFixture(t);
  const { ctx, routes, cleanups } = makeCtx();
  const spawns = [];
  apply(ctx, {}, {
    dshHome,
    installRoot: root,
    hostPid: 111,
    mainPid: 222,
    spawnHelper: (requestPath) => {
      spawns.push(requestPath);
      return { pid: 99999995 };
    },
    log: { info() {}, warn() {}, error() {}, debug() {} },
  });
  t.after(() => disposeAll(cleanups));

  const state = await callRoute(routes.get(`${API_PREFIX}/state`), request({ url: `${API_PREFIX}/state` }));
  assert.equal(state.json.status, "active");
  assert.equal(state.json.enabled, true);

  // 官方 app.asar 出现：实时体检为 absent；/enable 不得复用缓存 active 而返回 already。
  writeFileSync(join(root, "resources", "app.asar"), "new official archive");
  const enabled = await callRoute(
    routes.get(`${API_PREFIX}/enable`),
    request({ method: "POST", url: `${API_PREFIX}/enable`, body: {} }),
  );
  assert.equal(enabled.status, 202);
  assert.equal(enabled.json.ok, true);
  assert.equal(enabled.json.pending, true);
  assert.equal(enabled.json.already, undefined);
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0], requestFilePath(dshHome));

  const pending = await callRoute(routes.get(`${API_PREFIX}/state`), request({ url: `${API_PREFIX}/state` }));
  assert.equal(pending.json.status, "pending");
  assert.equal(pending.json.pending, true);
});
