// test/web-service-state.test.mjs —— 按需网页版服务入口状态的解读、路径与入口选择。

import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  WEB_SERVICE_STATE_FILE,
  chooseWebEntry,
  isPidAlive,
  parseWebServiceState,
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
