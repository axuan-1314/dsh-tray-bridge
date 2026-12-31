// test/web-service-host.test.mjs —— web profile 宿主半边：入口状态、显式退出、停服请求、可选闲时退出。

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { API_PREFIX, apply } from "../lib/index.js";
import { readLiveClient, shouldHonorStopRequest, stepIdleExit } from "../lib/web-service-host.js";
import {
  parseWebServiceStopRequest,
  webServiceStatePathFor,
  webServiceStopPathFor,
} from "../bridge/web-service-state.js";

function tmp(t) {
  const dir = mkdtempSync(join(tmpdir(), "dsh-tray-bridge-web-host-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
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
    writtenHead: false,
    writeHead(status, headers) {
      this.writtenHead = true;
      this.status = status;
      this.headers = headers ?? null;
    },
    end(text) {
      this.body = text === undefined || text === null ? null : String(text);
      resolveDone();
    },
  };
  return { res, done };
}

function request({ method = "GET", url = "/", body, host = "127.0.0.1:3080", address = "127.0.0.1" } = {}) {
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

function makeWebCtx(options = {}) {
  const routes = new Map();
  const cleanups = [];
  const exits = [];
  const listeners = [];
  const agents = options.agents ?? [];
  const jobs = options.jobs ?? [];
  const origin = options.origin ?? "http://127.0.0.1:3080";
  let entryUrl = options.entryUrl ?? origin + "/?token=web-token";
  const gateway = options.gateway;
  const webServer = {
    getOrigin: () => origin,
    register(route) {
      routes.set(route.path, route);
      return () => routes.delete(route.path);
    },
  };
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  const services = new Map([
    ["webServer", webServer],
    ["agents", { list: () => agents }],
    ["jobs", { list: () => jobs }],
    ["profileContext", { name: "web" }],
    ["appExit", (code) => exits.push({ code, via: "appExit" })],
  ]);
  if (gateway !== undefined) services.set("typertGateway", gateway);
  const ctx = {
    logger,
    webServer,
    get(key) {
      return services.get(key);
    },
    emit(_target, event, baseUrl, entries) {
      if (event === "webserver/entry-url") {
        entries.push({ url: entryUrl });
        for (const listener of listeners) listener(baseUrl, entries);
      }
    },
    on(event, listener) {
      if (event === "webserver/entry-url") listeners.push(listener);
      return () => {
        const index = listeners.indexOf(listener);
        if (index >= 0) listeners.splice(index, 1);
      };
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
  return { ctx, routes, cleanups, exits, origin, entryUrl, setEntryUrl: (value) => { entryUrl = value; } };
}

async function waitFor(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return predicate();
}

test("stepIdleExit：默认关不退出；未知信号不判定；必须见过在线页面；有活跃任务不退出", () => {
  const base = { sawLiveClient: true, disconnectedSince: null };
  assert.deepEqual(stepIdleExit(base, { autoExit: false, liveClient: true, activeWork: 0, now: 1000, graceMs: 60_000 }), {
    sawLiveClient: true,
    disconnectedSince: null,
    exit: false,
  });
  assert.deepEqual(stepIdleExit({ sawLiveClient: false, disconnectedSince: null }, { autoExit: true, liveClient: null, activeWork: 0, now: 1000, graceMs: 60_000 }), {
    sawLiveClient: false,
    disconnectedSince: null,
    exit: false,
  });
  assert.deepEqual(stepIdleExit({ sawLiveClient: false, disconnectedSince: null }, { autoExit: true, liveClient: false, activeWork: 0, now: 1000, graceMs: 60_000 }), {
    sawLiveClient: false,
    disconnectedSince: null,
    exit: false,
  });

  let state = stepIdleExit({ sawLiveClient: false, disconnectedSince: null }, { autoExit: true, liveClient: true, activeWork: 0, now: 1000, graceMs: 1000 });
  assert.equal(state.sawLiveClient, true);
  assert.equal(state.disconnectedSince, null);

  state = stepIdleExit(state, { autoExit: true, liveClient: false, activeWork: 0, now: 2000, graceMs: 1000 });
  assert.equal(state.exit, false);
  assert.equal(state.disconnectedSince, 2000);

  assert.equal(stepIdleExit(state, { autoExit: true, liveClient: false, activeWork: 0, now: 2999, graceMs: 1000 }).exit, false);
  assert.equal(stepIdleExit(state, { autoExit: true, liveClient: false, activeWork: 1, now: 4000, graceMs: 1000 }).exit, false);
  assert.equal(stepIdleExit(state, { autoExit: true, liveClient: false, activeWork: 0, now: 4000, graceMs: 1000 }).exit, true);
  // 重新连上 → 清掉断开计时
  assert.deepEqual(stepIdleExit(state, { autoExit: true, liveClient: true, activeWork: 0, now: 5000, graceMs: 1000 }), {
    sawLiveClient: true,
    disconnectedSince: null,
    exit: false,
  });
});

test("shouldHonorStopRequest：force 无条件放行，否则只在无活跃任务时放行", () => {
  assert.equal(shouldHonorStopRequest({ force: true }, 3), true);
  assert.equal(shouldHonorStopRequest({ force: false }, 0), true);
  assert.equal(shouldHonorStopRequest({ force: false }, 2), false);
  assert.equal(shouldHonorStopRequest(null, 0), false);
});

test("readLiveClient：读取 typertGateway.hasLiveClient()；缺失/抛错返回 null", () => {
  assert.equal(readLiveClient({ get: () => ({ hasLiveClient: () => true }) }), true);
  assert.equal(readLiveClient({ get: () => ({ hasLiveClient: () => false }) }), false);
  assert.equal(readLiveClient({ get: () => undefined }), null);
  assert.equal(readLiveClient({ get: () => ({ hasLiveClient() { throw new Error("boom"); } }) }), null);
});

test("parseWebServiceStopRequest：对象才有效，force 严格 true", () => {
  assert.deepEqual(parseWebServiceStopRequest(JSON.stringify({ force: true })), { force: true });
  assert.deepEqual(parseWebServiceStopRequest(JSON.stringify({ force: "yes" })), { force: false });
  assert.equal(parseWebServiceStopRequest("null"), null);
  assert.equal(parseWebServiceStopRequest("[]"), null);
  assert.equal(parseWebServiceStopRequest("{"), null);
});

test("web 模式 apply：只注册 state/web-shutdown，写 web-service.json；dispose 清理状态与路由", (t) => {
  const dshHome = tmp(t);
  const { ctx, routes, cleanups, origin, entryUrl } = makeWebCtx({});
  apply(ctx, {}, { dshHome, hostPid: 333, supervisorPid: 444, log: { info() {}, warn() {}, error() {}, debug() {} }, pollMs: 100_000 });
  t.after(() => {
    for (const dispose of cleanups) if (typeof dispose === "function") dispose();
  });

  assert.ok(routes.has(API_PREFIX + "/state"));
  assert.ok(routes.has(API_PREFIX + "/web/shutdown"));
  assert.equal(routes.has(API_PREFIX + "/enable"), false, "web 模式不提供桌面启用路由");
  assert.equal(routes.has(API_PREFIX + "/poll"), false);
  assert.equal(routes.has(API_PREFIX + "/tray/action"), false);
  assert.equal(routes.get(API_PREFIX + "/state").auth, undefined, "state 用默认鉴权");
  assert.equal(routes.get(API_PREFIX + "/web/shutdown").auth, undefined, "shutdown 用默认鉴权");

  const statePath = webServiceStatePathFor(dshHome);
  assert.ok(existsSync(statePath), "web-service.json 应已写入");
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  assert.equal(state.origin, origin);
  assert.equal(state.entryUrl, entryUrl);
  assert.equal(state.pid, 333);
  assert.equal(state.supervisorPid, 444);
  assert.equal(state.port, 3080);

  // 不应写 shell-bridge.json（那是 desktop 模式的文件）
  assert.equal(existsSync(join(dshHome, "tray-bridge", "shell-bridge.json")), false);

  for (const dispose of cleanups) if (typeof dispose === "function") dispose();
  cleanups.length = 0;
  assert.equal(existsSync(statePath), false, "dispose 后应删除自己的 web-service.json");
  assert.equal(routes.has(API_PREFIX + "/state"), false, "dispose 后路由注销");
});

test("web /state 与 /web/shutdown：有活跃任务 409 active-work；force 或空闲 → 200 并请求优雅退出；非回环 403", async (t) => {
  const dshHome = tmp(t);
  const agents = [{ id: "a1", status: "idle", inbox: { nextTurn: [], nextStep: [] } }];
  const { ctx, routes, cleanups, exits } = makeWebCtx({ agents });
  apply(ctx, {}, { dshHome, hostPid: 333, log: { info() {}, warn() {}, error() {}, debug() {} }, pollMs: 100_000 });
  t.after(() => {
    for (const dispose of cleanups) if (typeof dispose === "function") dispose();
  });

  const state = await callRoute(routes.get(API_PREFIX + "/state"), request({ url: API_PREFIX + "/state" }));
  assert.equal(state.status, 200);
  assert.equal(state.json.ok, true);
  assert.equal(state.json.mode, "web");
  assert.equal(state.json.status, "web");
  assert.equal(state.json.activeWork, 0);

  const denied = await callRoute(
    routes.get(API_PREFIX + "/web/shutdown"),
    request({ method: "POST", url: API_PREFIX + "/web/shutdown", body: {}, address: "10.0.0.2" }),
  );
  assert.equal(denied.status, 403);

  const wrongMethod = await callRoute(routes.get(API_PREFIX + "/web/shutdown"), request({ method: "GET", url: API_PREFIX + "/web/shutdown" }));
  assert.equal(wrongMethod.status, 405);

  // 有活跃任务：无 force → 409，不退出
  agents[0].status = "running";
  const blocked = await callRoute(
    routes.get(API_PREFIX + "/web/shutdown"),
    request({ method: "POST", url: API_PREFIX + "/web/shutdown", body: {} }),
  );
  assert.equal(blocked.status, 409);
  assert.equal(blocked.json.reason, "active-work");
  assert.equal(blocked.json.activeWork, 1);
  assert.equal(exits.length, 0);

  const forced = await callRoute(
    routes.get(API_PREFIX + "/web/shutdown"),
    request({ method: "POST", url: API_PREFIX + "/web/shutdown", body: { force: true } }),
  );
  assert.equal(forced.status, 200);
  assert.equal(forced.json.stopping, true);
  assert.equal(exits.length, 1);
  assert.equal(exits[0].code, 0);
  assert.equal(exits[0].via, "appExit");
});

test("web 模式：退出请求失败不锁死（/web/shutdown 回 500，重试可成功）", async (t) => {
  const dshHome = tmp(t);
  const { ctx, routes, cleanups } = makeWebCtx();
  let calls = 0;
  apply(ctx, {}, {
    dshHome,
    hostPid: 335,
    log: { info() {}, warn() {}, error() {}, debug() {} },
    requestExit: () => {
      calls += 1;
      if (calls === 1) throw new Error("appExit unavailable");
      return true;
    },
  });
  t.after(() => {
    for (const dispose of cleanups) if (typeof dispose === "function") dispose();
  });

  const route = routes.get(API_PREFIX + "/web/shutdown");
  const first = await callRoute(route, request({ method: "POST", url: API_PREFIX + "/web/shutdown", body: {} }));
  assert.equal(first.status, 500);
  assert.equal(first.json.ok, false);
  assert.equal(first.json.error, "exit-unavailable");

  const second = await callRoute(route, request({ method: "POST", url: API_PREFIX + "/web/shutdown", body: {} }));
  assert.equal(second.status, 200);
  assert.equal(second.json.stopping, true);
  assert.equal(calls, 2, "首次失败后仍会重试退出请求");
});

test("web 模式：停服请求文件被接受并触发优雅退出；force=false 且有活跃任务时忽略", async (t) => {
  const dshHome = tmp(t);
  const agents = [{ id: "a1", status: "running", inbox: { nextTurn: [], nextStep: [] } }];
  const requested = [];
  const { ctx, cleanups } = makeWebCtx({ agents });
  apply(ctx, {}, {
    dshHome,
    hostPid: 333,
    log: { info() {}, warn() {}, error() {}, debug() {} },
    pollMs: 10,
    supervisorPid: 444,
    requestExit: (code, reason) => {
      requested.push({ code, reason });
      return true;
    },
  });
  t.after(() => {
    for (const dispose of cleanups) if (typeof dispose === "function") dispose();
  });

  const stopPath = webServiceStopPathFor(dshHome);
  // force=false 且有活跃任务 → 被消费但不退出
  writeFileSync(stopPath, JSON.stringify({ force: false }));
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(requested.length, 0);
  assert.equal(existsSync(stopPath), false, "请求文件应被消费");

  // force=true → 退出
  writeFileSync(stopPath, JSON.stringify({ force: true }));
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(requested.length, 1);
  assert.deepEqual(requested[0], { code: 0, reason: "stop-request" });
});

test("web 模式：初始无入口时由轮询定时器在入口可用后自动发布 web-service.json，dispose 后不再发布", async (t) => {
  const dshHome = tmp(t);
  const { ctx, cleanups, origin, setEntryUrl } = makeWebCtx({ entryUrl: "" });
  apply(ctx, {}, {
    dshHome,
    hostPid: 333,
    log: { info() {}, warn() {}, error() {}, debug() {} },
    pollMs: 10,
  });
  t.after(() => {
    for (const dispose of cleanups) if (typeof dispose === "function") dispose();
  });

  const statePath = webServiceStatePathFor(dshHome);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(existsSync(statePath), false, "入口未就绪前不应写状态文件");

  const readyEntryUrl = origin + "/?token=web-token";
  setEntryUrl(readyEntryUrl);
  assert.equal(
    await waitFor(() => existsSync(statePath), 1000),
    true,
    "轮询定时器应在入口可用后发布 web-service.json",
  );
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  assert.equal(state.entryUrl, readyEntryUrl);
  assert.equal(state.origin, origin);
  assert.equal(state.port, 3080);
  assert.equal(state.pid, 333);

  for (const dispose of cleanups) if (typeof dispose === "function") dispose();
  cleanups.length = 0;
  assert.equal(existsSync(statePath), false, "dispose 后应删除状态文件");
  setEntryUrl(origin + "/?token=web-token-2");
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(existsSync(statePath), false, "dispose 后轮询不再发布 web-service.json");
});

test("web 模式：可选闲时退出默认关；开启后用 hasLiveClient + activeWork 判定并请求优雅退出", async (t) => {
  const dshHome = tmp(t);
  const gateway = { live: true, hasLiveClient() { return this.live; } };
  const requested = [];
  let fakeNow = 10_000;
  const { ctx, cleanups } = makeWebCtx({ gateway });
  apply(ctx, {}, {
    dshHome,
    hostPid: 333,
    log: { info() {}, warn() {}, error() {}, debug() {} },
    pollMs: 10,
    autoExitWhenPageClosed: true,
    graceMs: 1000,
    now: () => fakeNow,
    requestExit: (code, reason) => {
      requested.push({ code, reason });
      return true;
    },
  });
  t.after(() => {
    for (const dispose of cleanups) if (typeof dispose === "function") dispose();
  });

  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(requested.length, 0, "页面在线时不退出");

  gateway.live = false;
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(requested.length, 0, "刚断开还在宽限期");

  fakeNow += 2000;
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(requested.length, 1);
  assert.deepEqual(requested[0], { code: 0, reason: "idle" });
});
