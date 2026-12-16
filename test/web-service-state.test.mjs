// test/web-service-state.test.mjs —— 按需网页版服务入口状态的解读、路径与入口选择。

import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  WEB_SERVICE_STATE_FILE,
  chooseWebEntry,
  isPidAlive,
  parseWebServiceState,
  probeHttpUrl,
  webServiceStatePath,
  webServiceStatePathFor,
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
