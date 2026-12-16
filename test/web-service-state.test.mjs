// test/web-service-state.test.mjs —— 按需网页版服务入口状态的解读、路径与入口选择。

import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  WEB_SERVICE_STATE_FILE,
  WEB_SERVICE_SUPERVISOR_FILE,
  chooseWebEntry,
  inspectWebServiceState,
  isPidAlive,
  parseWebServiceState,
  probeHttpUrl,
  waitForExistingWebServiceEntry,
  waitForWebServiceReady,
  webServiceStatePath,
  webServiceStatePathFor,
  webServiceSupervisorPath,
  webServiceSupervisorPathFor,
} from "../bridge/web-service-state.js";
import { BRIDGE_MODULE_FILES } from "../lib/install-lib.js";

const GOOD = {
  version: 1,
  origin: "http://127.0.0.1:3080",
  entryUrl: "http://127.0.0.1:3080/?token=abc",
  host: "127.0.0.1",
  port: 3080,
  pid: 4321,
  supervisorPid: 4320,
  startedAt: "2026-12-14T14:00:00.000Z",
  updatedAt: "2026-12-14T14:00:01.000Z",
};

test("① 路径：<DSH_HOME>/tray-bridge/web-service.json；模块在安装清单里", () => {
  assert.equal(WEB_SERVICE_STATE_FILE, "web-service.json");
  assert.equal(webServiceStatePath("C:\\Users\\example"), join("C:\\Users\\example", ".dsh", "tray-bridge", "web-service.json"));
  assert.equal(webServiceStatePathFor("D:\\home"), join("D:\\home", "tray-bridge", "web-service.json"));
  assert.ok(BRIDGE_MODULE_FILES.includes("web-service-state.js"), "安装器必须把它复制进壳");
});

test("② 合法状态只返回 origin/entryUrl/pid，且 entryUrl 规范化", () => {
  assert.deepEqual(parseWebServiceState(JSON.stringify(GOOD)), {
    origin: GOOD.origin,
    entryUrl: GOOD.entryUrl,
    pid: GOOD.pid,
  });
});

test("③ 坏输入一律 null：坏 JSON / 不同源 / 非回环 / 非 http / pid 非法", () => {
  const bad = [
    "",
    "{",
    "null",
    "[]",
    JSON.stringify({ ...GOOD, origin: "http://example.com:3080" }),
    JSON.stringify({ ...GOOD, entryUrl: "http://example.com:3080/?token=abc" }),
    JSON.stringify({ ...GOOD, origin: "file:///c:/x" }),
    JSON.stringify({ ...GOOD, entryUrl: "javascript:alert(1)" }),
    JSON.stringify({ ...GOOD, origin: "http://127.0.0.1:3081" }),
    JSON.stringify({ ...GOOD, entryUrl: "https://127.0.0.1:3080/?token=abc" }),
    JSON.stringify({ ...GOOD, pid: 0 }),
    JSON.stringify({ ...GOOD, pid: "4321" }),
    JSON.stringify({ ...GOOD, pid: 1.5 }),
  ];
  for (const text of bad) assert.equal(parseWebServiceState(text), null, `应拒绝：${text}`);
  assert.equal(parseWebServiceState(undefined), null);
});

test("④ 回环变体都接受", () => {
  for (const origin of ["http://localhost:3080", "http://[::1]:3080"]) {
    const state = parseWebServiceState(JSON.stringify({ ...GOOD, origin, entryUrl: origin + "/?token=x" }));
    assert.equal(state?.origin, origin);
  }
});

test("①b 安装清单与 bridge/ 目录一一对应（新增/删除模块不会漏同步）", () => {
  const bridgeDir = join(dirname(fileURLToPath(import.meta.url)), "..", "bridge");
  const files = readdirSync(bridgeDir).filter((name) => name.endsWith(".js")).sort();
  assert.deepEqual([...BRIDGE_MODULE_FILES].sort(), files);
});

test("④b isPidAlive：当前进程为真，非法/不存在的 pid 为假", () => {
  assert.equal(isPidAlive(process.pid), true);
  for (const pid of [0, -1, 1.5, "123", null, undefined]) assert.equal(isPidAlive(pid), false, String(pid));
});

test("⑤ 浏览器入口选择：网页版优先，其次桌面宿主，都没有 → null", () => {
  const web = { origin: "http://127.0.0.1:3080", entryUrl: "http://127.0.0.1:3080/?token=abc", pid: 4321 };
  const desktop = { origin: "http://127.0.0.1:53858", guiUrl: "http://127.0.0.1:53858/?token=desk", hostPid: 100 };

  assert.deepEqual(chooseWebEntry(web, desktop), {
    kind: "web-service",
    url: web.entryUrl,
    origin: web.origin,
  });
  assert.deepEqual(chooseWebEntry(null, desktop), {
    kind: "desktop",
    url: desktop.guiUrl,
    origin: desktop.origin,
  });
  assert.equal(chooseWebEntry(null, null), null);
});

test("⑥ probeHttpUrl：普通 HTTP 服务返回 true，关闭端口返回 false，永不 reject", async (t) => {
  const server = createServer((req, res) => {
    res.statusCode = 401;
    res.end("no");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections?.();
    return new Promise((resolve) => server.close(resolve));
  });
  const port = server.address().port;
  assert.equal(await probeHttpUrl("http://127.0.0.1:" + port), true, "401 也算有应答");

  // 刚关闭的端口：连接被拒绝 → false
  const closed = createServer();
  await new Promise((resolve) => closed.listen(0, "127.0.0.1", resolve));
  const closedPort = closed.address().port;
  await new Promise((resolve) => closed.close(resolve));
  assert.equal(await probeHttpUrl("http://127.0.0.1:" + closedPort), false);

  // 坏输入 / 非 http(s)：直接 false，不抛异常
  for (const value of ["", "not a url", null, undefined, "ftp://127.0.0.1:1", "file:///c:/x"]) {
    assert.equal(await probeHttpUrl(value), false, `应返回 false：${String(value)}`);
  }

  // 只建连不应答：超时 → false（不挂起）
  const sockets = new Set();
  const silent = createServer(() => {});
  silent.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => silent.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    return new Promise((resolve) => silent.close(resolve));
  });
  assert.equal(await probeHttpUrl("http://127.0.0.1:" + silent.address().port, 150), false);

  // 6000 是 WHATWG fetch 禁用端口：node:http 探活不受限（端口被占则跳过该子断言）
  let sixThousand = null;
  try {
    const candidate = createServer((req, res) => {
      res.statusCode = 200;
      res.end("ok");
    });
    await new Promise((resolve, reject) => {
      candidate.once("error", reject);
      candidate.listen(6000, "127.0.0.1", resolve);
    });
    sixThousand = candidate;
  } catch {
    sixThousand = null;
  }
  if (sixThousand !== null) {
    t.after(() => {
      sixThousand.closeAllConnections?.();
      return new Promise((resolve) => sixThousand.close(resolve));
    });
    assert.equal(await probeHttpUrl("http://127.0.0.1:6000"), true, "6000 端口不被 WHATWG 禁用端口限制");
  }
});

test("⑦ 路径：supervisor 默认路径 <DSH_HOME>/tray-bridge/web-service-supervisor.json", () => {
  assert.equal(WEB_SERVICE_SUPERVISOR_FILE, "web-service-supervisor.json");
  assert.equal(
    webServiceSupervisorPath("C:\\Users\\example"),
    join("C:\\Users\\example", ".dsh", "tray-bridge", "web-service-supervisor.json"),
  );
  assert.equal(
    webServiceSupervisorPathFor("D:\\home"),
    join("D:\\home", "tray-bridge", "web-service-supervisor.json"),
  );
});

test("⑧ inspectWebServiceState：absent / dead 不探活 / live / unreachable（probe=false 与抛错）", async () => {
  const parsedState = { origin: GOOD.origin, entryUrl: GOOD.entryUrl, pid: GOOD.pid };
  let aliveCalls = 0;
  let probeCalls = 0;
  const isAlive = (pid) => {
    aliveCalls += 1;
    return pid === GOOD.pid;
  };
  const probe = async () => {
    probeCalls += 1;
    return true;
  };

  assert.deepEqual(await inspectWebServiceState("{", { isAlive, probe }), { status: "absent", state: null });
  assert.deepEqual(await inspectWebServiceState(undefined, { isAlive, probe }), { status: "absent", state: null });
  assert.deepEqual(await inspectWebServiceState(JSON.stringify({ ...GOOD, pid: 0 }), { isAlive, probe }), {
    status: "absent",
    state: null,
  });
  assert.equal(aliveCalls, 0, "absent 不判活");
  assert.equal(probeCalls, 0, "absent 不探活");

  assert.deepEqual(await inspectWebServiceState(JSON.stringify(GOOD), { isAlive: () => false, probe }), {
    status: "dead",
    state: null,
  });
  assert.equal(probeCalls, 0, "dead 不探活");

  const seenProbe = [];
  const live = await inspectWebServiceState(JSON.stringify(GOOD), {
    isAlive,
    probe: async (url, timeoutMs) => {
      seenProbe.push({ url, timeoutMs });
      return true;
    },
  });
  assert.deepEqual(live, { status: "live", state: parsedState });
  assert.deepEqual(seenProbe, [{ url: GOOD.origin, timeoutMs: 1500 }], "默认探活超时 1500ms");

  const unreachableFalse = await inspectWebServiceState(JSON.stringify(GOOD), {
    isAlive,
    probe: async () => false,
  });
  assert.equal(unreachableFalse.status, "unreachable");
  assert.equal(unreachableFalse.state.pid, GOOD.pid);

  const unreachableThrow = await inspectWebServiceState(JSON.stringify(GOOD), {
    isAlive,
    probe: async () => {
      throw new Error("probe exploded");
    },
  });
  assert.equal(unreachableThrow.status, "unreachable", "probe 抛错按 unreachable，不外抛");
  assert.equal(unreachableThrow.state.pid, GOOD.pid);

  const aliveThrow = await inspectWebServiceState(JSON.stringify(GOOD), {
    isAlive: () => {
      throw new Error("kill exploded");
    },
    probe: async () => true,
  });
  assert.deepEqual(aliveThrow, { status: "dead", state: null }, "isAlive 抛错按 dead，不探活、不外抛");

  const seenTimeout = [];
  await inspectWebServiceState(JSON.stringify(GOOD), {
    isAlive,
    timeoutMs: 25,
    probe: async (url, timeoutMs) => {
      seenTimeout.push(timeoutMs);
      return false;
    },
  });
  assert.deepEqual(seenTimeout, [25], "自定义 timeoutMs 透传给 probe");
});

test("⑨ waitForExistingWebServiceEntry：非 unreachable 立即返回；宽限内重试到 live；耗尽返回最后的 unreachable", async () => {
  const state = { origin: GOOD.origin, entryUrl: GOOD.entryUrl, pid: GOOD.pid };
  const liveEntry = { status: "live", state };

  let calls = 0;
  let sleeps = 0;
  const immediate = await waitForExistingWebServiceEntry({
    readEntry: async () => {
      calls += 1;
      return liveEntry;
    },
    now: () => 1000,
    sleep: async () => {
      sleeps += 1;
    },
  });
  assert.equal(immediate, liveEntry);
  assert.equal(calls, 1);
  assert.equal(sleeps, 0, "非 unreachable 不等待");

  // 宽限内：unreachable ×2 后 live（假钟 + 假 sleep，不真实等待）
  let tick = 0;
  const scripted = [{ status: "unreachable", state }, { status: "unreachable", state }, liveEntry];
  calls = 0;
  sleeps = 0;
  const recovered = await waitForExistingWebServiceEntry({
    readEntry: async () => {
      calls += 1;
      return scripted[Math.min(calls - 1, scripted.length - 1)];
    },
    graceMs: 3000,
    pollMs: 500,
    now: () => 10_000 + tick * 500,
    sleep: async (ms) => {
      sleeps += 1;
      assert.equal(ms, 500);
      tick += 1;
    },
  });
  assert.equal(recovered, liveEntry);
  assert.equal(calls, 3);
  assert.equal(sleeps, 2);
  assert.equal(tick, 2);

  // 宽限耗尽：始终 unreachable → 返回最后一次结果
  let lastEntry = null;
  calls = 0;
  sleeps = 0;
  tick = 0;
  const expired = await waitForExistingWebServiceEntry({
    readEntry: async () => {
      calls += 1;
      lastEntry = { status: "unreachable", state: { ...state, pid: GOOD.pid + calls } };
      return lastEntry;
    },
    graceMs: 3000,
    pollMs: 500,
    now: () => 20_000 + tick * 500,
    sleep: async (ms) => {
      sleeps += 1;
      assert.equal(ms, 500);
      tick += 1;
    },
  });
  assert.equal(expired, lastEntry, "返回最后一次结果");
  assert.equal(expired.status, "unreachable");
  assert.equal(sleeps, 6, "3000 / 500 = 6 次等待后到期");
  assert.equal(calls, 7);

  // 不传 graceMs/pollMs 时默认 3000ms / 500ms
  calls = 0;
  sleeps = 0;
  tick = 0;
  const defaultExpired = await waitForExistingWebServiceEntry({
    readEntry: async () => {
      calls += 1;
      return { status: "unreachable", state };
    },
    now: () => 30_000 + tick * 500,
    sleep: async () => {
      sleeps += 1;
      tick += 1;
    },
  });
  assert.equal(defaultExpired.status, "unreachable");
  assert.equal(sleeps, 6, "默认 graceMs=3000 / pollMs=500");
  assert.equal(calls, 7);

  // absent 立即返回，不 sleep
  const absentEntry = { status: "absent", state: null };
  const absent = await waitForExistingWebServiceEntry({
    readEntry: async () => absentEntry,
    sleep: async () => {
      throw new Error("must not sleep");
    },
  });
  assert.equal(absent, absentEntry);

  // readEntry 抛错不外抛（按 absent 立即返回）
  const thrown = await waitForExistingWebServiceEntry({
    readEntry: async () => {
      throw new Error("read failed");
    },
    sleep: async () => {
      throw new Error("must not sleep");
    },
  });
  assert.deepEqual(thrown, { status: "absent", state: null });
});

test("⑩ waitForWebServiceReady：立即就绪 / supervisor 启动后就绪 / 未出现 / 出现后退出 / 存活但超时", async () => {
  const state = { origin: GOOD.origin, entryUrl: GOOD.entryUrl, pid: GOOD.pid };

  // 1) 立即就绪：不读 supervisor，不 sleep
  let supervisorReads = 0;
  let sleeps = 0;
  const immediate = await waitForWebServiceReady({
    readLiveState: async () => state,
    readSupervisorPid: () => {
      supervisorReads += 1;
      return null;
    },
    isAlive: () => true,
    sleep: async () => {
      sleeps += 1;
    },
    now: () => 1000,
  });
  assert.deepEqual(immediate, { state, error: null, timedOut: false });
  assert.equal(supervisorReads, 0);
  assert.equal(sleeps, 0);

  // 2) supervisor 启动后就绪：第 1 拍无 supervisor，第 2 拍 supervisor 存活，第 3 拍入口出现
  let now = 0;
  let liveCalls = 0;
  let pidCalls = 0;
  sleeps = 0;
  const startedAfter = await waitForWebServiceReady({
    readLiveState: async () => {
      liveCalls += 1;
      return liveCalls >= 3 ? state : null;
    },
    readSupervisorPid: () => {
      pidCalls += 1;
      return pidCalls >= 2 ? 555 : null;
    },
    isAlive: (pid) => pid === 555,
    sleep: async (ms) => {
      sleeps += 1;
      assert.equal(ms, 500);
      now += ms;
    },
    now: () => now,
  });
  assert.deepEqual(startedAfter, { state, error: null, timedOut: false });
  assert.equal(sleeps, 2);
  assert.equal(liveCalls, 3);
  assert.equal(pidCalls, 2);
  assert.equal(now, 1000);

  // 3) supervisor 始终未出现（缺失或 pid 不活）→ 启动器未运行（默认 15s，而非 70s 整体超时）
  for (const pidFor of [
    () => null,
    () => 999, // pid 文件存在但进程已死：同样算从未见到存活 supervisor
  ]) {
    now = 0;
    sleeps = 0;
    const neverStarted = await waitForWebServiceReady({
      readLiveState: async () => null,
      readSupervisorPid: pidFor,
      isAlive: () => false,
      sleep: async (ms) => {
        sleeps += 1;
        now += ms;
      },
      now: () => now,
    });
    assert.equal(neverStarted.state, null);
    assert.equal(neverStarted.error, "网页版启动器未运行（可能启动失败）");
    assert.match(neverStarted.error, /启动器未运行/);
    assert.equal(neverStarted.timedOut, false);
    assert.equal(sleeps, 30, "默认 launcherTimeoutMs=15000 / pollMs=500");
    assert.equal(now, 15_000);
  }

  // 4) supervisor 出现后退出 → 再读一次入口仍空 → 启动器已退出
  let step = 0;
  const pidSeq = [777, null];
  now = 0;
  sleeps = 0;
  liveCalls = 0;
  const exited = await waitForWebServiceReady({
    readLiveState: async () => {
      liveCalls += 1;
      return null;
    },
    readSupervisorPid: () => pidSeq[Math.min(step++, pidSeq.length - 1)],
    isAlive: (pid) => pid === 777,
    sleep: async (ms) => {
      sleeps += 1;
      now += ms;
    },
    now: () => now,
  });
  assert.equal(exited.state, null);
  assert.equal(exited.error, "网页版服务启动器已退出，未等到入口就绪");
  assert.match(exited.error, /启动器已退出/);
  assert.equal(exited.timedOut, false);
  assert.equal(sleeps, 1);
  assert.equal(liveCalls, 3, "第 2 拍发现 supervisor 退出后再读一次入口");

  // 4b) supervisor 退出时入口恰好写出：再读一次拿到 state → 成功
  let raceStep = 0;
  let raceLiveCalls = 0;
  now = 0;
  sleeps = 0;
  const race = await waitForWebServiceReady({
    readLiveState: async () => {
      raceLiveCalls += 1;
      return raceLiveCalls >= 3 ? state : null;
    },
    readSupervisorPid: () => (raceStep++ === 0 ? 777 : null),
    isAlive: (pid) => pid === 777,
    sleep: async (ms) => {
      sleeps += 1;
      now += ms;
    },
    now: () => now,
  });
  assert.deepEqual(race, { state, error: null, timedOut: false });
  assert.equal(sleeps, 1);
  assert.equal(raceLiveCalls, 3);

  // 5) supervisor 一直存活但入口始终未就绪 → 整体 70s 超时 timedOut:true
  now = 0;
  sleeps = 0;
  const stuck = await waitForWebServiceReady({
    readLiveState: async () => null,
    readSupervisorPid: () => 555,
    isAlive: (pid) => pid === 555,
    sleep: async (ms) => {
      sleeps += 1;
      now += ms;
    },
    now: () => now,
  });
  assert.equal(stuck.state, null);
  assert.equal(stuck.error, "等待网页版服务就绪超时");
  assert.match(stuck.error, /超时/);
  assert.equal(stuck.timedOut, true);
  assert.equal(sleeps, 140, "默认 timeoutMs=70000 / pollMs=500");
  assert.equal(now, 70_000);
});

test("⑩b waitForWebServiceReady：注入回调抛错不外抛，readLiveState 恢复后仍能就绪", async () => {
  const state = { origin: GOOD.origin, entryUrl: GOOD.entryUrl, pid: GOOD.pid };
  let now = 0;
  let liveCalls = 0;
  let aliveCalls = 0;
  const result = await waitForWebServiceReady({
    readLiveState: async () => {
      liveCalls += 1;
      if (liveCalls === 1) throw new Error("transient");
      return state;
    },
    readSupervisorPid: () => {
      throw new Error("supervisor read failed");
    },
    isAlive: () => {
      aliveCalls += 1;
      throw new Error("kill failed");
    },
    sleep: async (ms) => {
      now += ms;
    },
    now: () => now,
  });
  assert.deepEqual(result, { state, error: null, timedOut: false });
  assert.equal(liveCalls, 2);
  assert.equal(aliveCalls, 0, "pid 缺失时不调用 isAlive");
});
