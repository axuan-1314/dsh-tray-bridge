import test from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { BRIDGE_MANIFEST_FILE, BRIDGE_MODULE_FILES, insertBridgeSnippet } from "../lib/install-lib.js";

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
  const webServer = {
    getOrigin: () => origin,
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
      if (event === "webserver/entry-url") entries.push({ url: baseUrl + "/?token=entry-token" });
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
  return { ctx, routes, cleanups, logger, origin };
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

test("buildStatus：陈旧 pending 账本遇到存活 helperPid 也判 failed", (t) => {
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

test("buildStatus：装好的桥 → active/enabled；新官方 app.asar 放回 → inactive（更新后回退）", (t) => {
  const dshHome = tmp(t);
  const root = tmp(t);
  writeFileSync(join(root, "DeepSeek Harness.exe"), "exe");
  const app = join(root, "resources", "app");
  mkdirSync(join(app, "lib"), { recursive: true });
  const main = 'import { app } from "electron";\nexport {};\n';
  writeFileSync(join(app, "lib", "main.js"), insertBridgeSnippet(main).text);
  const installedModules = join(app, "lib", "dsh-tray-bridge");
  mkdirSync(installedModules, { recursive: true });
  const sourceDir = defaultBridgeSourceDir();
  for (const name of BRIDGE_MODULE_FILES) copyFileSync(join(sourceDir, name), join(installedModules, name));
  writeFileSync(
    join(installedModules, BRIDGE_MANIFEST_FILE),
    JSON.stringify({ version: 1, pluginVersion: PLUGIN_VERSION, installedAt: "2026-12-17T00:00:00.000Z" }),
  );
  writeJournal(dshHome, { phase: "verified", message: null, helperPid: null });

  const active = buildStatus({ installRoot: root, dshHome });
  assert.equal(active.status, "active");
  assert.equal(active.enabled, true);
  assert.equal(active.canEnable, false);
  assert.equal(active.installState, "installed");
  assert.equal(active.installedVersion, PLUGIN_VERSION);

  // 模拟 DSH 更新：新 app.asar 放回，旧 app 目录还在。必须立刻变 inactive，且面板不自动修。
  writeFileSync(join(root, "resources", "app.asar"), "new official archive");
  const afterUpdate = buildStatus({ installRoot: root, dshHome });
  assert.equal(afterUpdate.status, "inactive");
  assert.equal(afterUpdate.enabled, false);
  assert.equal(afterUpdate.installState, "absent");
  assert.equal(afterUpdate.installedVersion, null);
  assert.equal(afterUpdate.canEnable, true);
});
