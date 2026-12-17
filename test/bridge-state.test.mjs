// test/bridge-state.test.mjs —— 壳内 bridge 状态文件的解读与路径契约。
//
// 状态文件是 host 与壳内 bridge 之间唯一的运行期握手：host 写、壳内 bridge 点菜单
// 时读。两边的文件名常量分别住在插件包（lib/tray-bridge.js）与安装目录
// （bridge/state.js），不能互相 import，故本文件固定校验「两边必须一致」。

import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";

import {
  SHELL_STATE_FILE as BRIDGE_STATE_FILE,
  parseShellState,
  shellStatePath,
} from "../bridge/state.js";
import { SHELL_STATE_FILE as HOST_STATE_FILE } from "../lib/tray-bridge.js";

const GOOD = {
  version: 1,
  token: "abc123",
  origin: "http://127.0.0.1:59020",
  guiUrl: "http://127.0.0.1:59020/?token=gui",
  hostPid: 1408,
  updatedAt: 1792900000000,
};

test("① 文件名两端一致，路径=~/.dsh/tray-bridge/shell-bridge.json", () => {
  assert.equal(BRIDGE_STATE_FILE, HOST_STATE_FILE);
  assert.equal(shellStatePath("C:\\Users\\example"), join("C:\\Users\\example", ".dsh", "tray-bridge", "shell-bridge.json"));
});

test("② 合法状态：返回四个必需字段（version/updatedAt 不参与判定）", () => {
  assert.deepEqual(parseShellState(JSON.stringify(GOOD)), {
    token: GOOD.token,
    origin: GOOD.origin,
    guiUrl: GOOD.guiUrl,
    hostPid: GOOD.hostPid,
  });
});

test("③ 坏输入：JSON 坏 / 非对象 / 缺字段 / 非回环 origin / 非 http guiUrl / pid 非法 → null", () => {
  const bad = [
    "",
    "{",
    "null",
    "[]",
    JSON.stringify({ ...GOOD, token: "" }),
    JSON.stringify({ ...GOOD, token: 1 }),
    JSON.stringify({ ...GOOD, origin: "http://example.com:59020" }),
    JSON.stringify({ ...GOOD, origin: "file:///c:/x" }),
    JSON.stringify({ ...GOOD, guiUrl: "not-a-url" }),
    JSON.stringify({ ...GOOD, guiUrl: "file:///c:/x" }),
    JSON.stringify({ ...GOOD, hostPid: 0 }),
    JSON.stringify({ ...GOOD, hostPid: "1408" }),
    JSON.stringify({ ...GOOD, hostPid: 1.5 }),
  ];
  for (const text of bad) {
    assert.equal(parseShellState(text), null, `应拒绝：${text}`);
  }
  assert.equal(parseShellState(undefined), null);
});

test("④ 回环变体都接受（127.0.0.1 / localhost / [::1]）", () => {
  for (const origin of ["http://127.0.0.1:59020", "http://localhost:59020", "http://[::1]:59020"]) {
    assert.ok(parseShellState(JSON.stringify({ ...GOOD, origin })) !== null, origin);
  }
});
