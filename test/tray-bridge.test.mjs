// test/tray-bridge.test.mjs —— host 半边（lib/tray-bridge.js）护航。
//
//   ① start() 把 {token, origin, guiUrl, hostPid} 原子写进
//      <DSH_HOME>/tray-bridge/shell-bridge.json，供壳内 bridge 点击菜单时读取；
//   ② handleActionRequest 校验 token，new-session 入指令总线，经 /poll 到 client
//      执行；open-browser / restart 由壳内 bridge 自己做，不走本路由。
//
// 本文件用固定 token/时钟/临时目录，不依赖真定时器。

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  SHELL_STATE_FILE,
  TRAY_ACTIONS,
  createActionBus,
  createTrayBridge,
} from "../lib/tray-bridge.js";

const ORIGIN = "http://127.0.0.1:59020";
const GUI_URL = ORIGIN + "/?token=gui-token";
const TOKEN = "fixed-token";
const HOST_PID = 4242;
const NOW = 1792900000000;

function makeBridge(overrides = {}) {
  return createTrayBridge({
    getOrigin: () => ORIGIN,
    getGuiUrl: () => GUI_URL,
    randomToken: () => TOKEN,
    now: () => NOW,
    pid: HOST_PID,
    bus: createActionBus(),
    ...overrides,
  });
}

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), "dsh-tray-bridge-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function request(options = {}) {
  const {
    method = "POST",
    address = "127.0.0.1",
    host = "127.0.0.1:59020",
    body,
    chunks,
    headers = {},
  } = options;
  const parts = chunks ?? (body === void 0 ? [] : [Buffer.from(typeof body === "string" ? body : JSON.stringify(body))]);
  return {
    method,
    headers: { host, ...headers },
    socket: { remoteAddress: address },
    async *[Symbol.asyncIterator]() {
      for (const part of parts) yield Buffer.isBuffer(part) ? part : Buffer.from(part);
    },
  };
}

function response() {
  const res = {
    status: null,
    body: null,
    headers: null,
    writeHead(status, headers) {
      res.status = status;
      res.headers = headers ?? null;
      return res;
    },
    end(text) {
      res.body = text === void 0 ? null : String(text);
    },
  };
  return res;
}

async function call(handler, req) {
  const res = response();
  await handler(req, res);
  return { status: res.status, body: res.body === null ? null : JSON.parse(res.body) };
}

function stateFile(dir) {
  return join(dir, SHELL_STATE_FILE);
}

// ═══════════════════════════════════════════════════════════════════════════════
// start / stop：状态文件即契约
// ═══════════════════════════════════════════════════════════════════════════════

test("① start 写 shell-bridge.json：token/origin/guiUrl/hostPid/version/updatedAt", async (t) => {
  const dir = await tempDir(t);
  const bridge = makeBridge({ storageDir: dir });
  assert.equal(bridge.start(), true);
  assert.equal(bridge.isRunning(), true);
  const payload = JSON.parse(await readFile(stateFile(dir), "utf8"));
  assert.deepEqual(payload, {
    version: 1,
    token: TOKEN,
    origin: ORIGIN,
    guiUrl: GUI_URL,
    hostPid: HOST_PID,
    updatedAt: NOW,
  });
  bridge.stop();
});

test("② getGuiUrl 抛错/返回空 → guiUrl 回落 origin（菜单可点，401 fail-visible）", async (t) => {
  const dir = await tempDir(t);
  for (const getGuiUrl of [() => { throw new Error("no connection"); }, () => ""]) {
    const bridge = makeBridge({ storageDir: dir, getGuiUrl });
    assert.equal(bridge.start(), true);
    const payload = JSON.parse(await readFile(stateFile(dir), "utf8"));
    assert.equal(payload.guiUrl, ORIGIN);
    bridge.stop();
  }
});

test("③ getOrigin 缺席/抛错/空串 → start=false、不写文件、不抛错", async (t) => {
  const dir = await tempDir(t);
  const variants = [
    { getOrigin: undefined },
    { getOrigin: () => { throw new Error("webServer not ready"); } },
    { getOrigin: () => "" },
  ];
  for (const variant of variants) {
    const bridge = makeBridge({ storageDir: dir, ...variant });
    assert.equal(bridge.start(), false);
    assert.equal(bridge.isRunning(), false);
    await assert.rejects(readFile(stateFile(dir), "utf8"), { code: "ENOENT" });
  }
});

test("④ 重复 start 被拒（不换 token），stop 幂等且删文件", async (t) => {
  const dir = await tempDir(t);
  const bridge = makeBridge({ storageDir: dir });
  assert.equal(bridge.start(), true);
  const first = await readFile(stateFile(dir), "utf8");
  assert.equal(bridge.start(), false);
  assert.equal(await readFile(stateFile(dir), "utf8"), first);
  bridge.stop();
  bridge.stop();
  assert.equal(bridge.isRunning(), false);
  assert.equal(bridge._internals.getToken(), null);
  await assert.rejects(readFile(stateFile(dir), "utf8"), { code: "ENOENT" });
});

test("⑤ 状态文件写盘失败 → start=false（不留假就绪）", async (t) => {
  const dir = await tempDir(t);
  const notADirectory = join(dir, "file");
  await writeFile(notADirectory, "x");
  const bridge = makeBridge({ storageDir: notADirectory });
  assert.equal(bridge.start(), false);
  assert.equal(bridge.isRunning(), false);
  assert.equal(bridge._internals.getToken(), null);
});

test("⑥ storageDir=null（测试态）→ start 成功但不落盘", () => {
  const bridge = makeBridge({ storageDir: null });
  assert.equal(bridge.start(), true);
  assert.equal(bridge._internals.getStateFile(), null);
  bridge.stop();
});

test("⑥b connection 晚就绪：updateGuiUrl 重写已鉴权地址，token/hostPid 不变", async (t) => {
  const dir = await tempDir(t);
  const bridge = makeBridge({ storageDir: dir });
  assert.equal(bridge.updateGuiUrl(GUI_URL), false, "未 start 不写");
  assert.equal(bridge.start(), true);
  const authenticated = ORIGIN + "/?token=process-token";
  assert.equal(bridge.updateGuiUrl(authenticated), true);
  const payload = JSON.parse(await readFile(stateFile(dir), "utf8"));
  assert.equal(payload.guiUrl, authenticated);
  assert.equal(payload.token, TOKEN, "token 不因更新换发");
  assert.equal(payload.hostPid, HOST_PID);
  assert.equal(bridge.updateGuiUrl("file:///c:/x"), false, "非 http(s) 拒绝");
  assert.equal(bridge.updateGuiUrl(""), false);
  assert.equal(JSON.parse(await readFile(stateFile(dir), "utf8")).guiUrl, authenticated, "非法值不落盘");
  bridge.stop();
  assert.equal(bridge.updateGuiUrl(authenticated), false, "stop 后不写");
});

// ═══════════════════════════════════════════════════════════════════════════════
// action 路由：loopback → method → JSON → token → action
// ═══════════════════════════════════════════════════════════════════════════════

test("⑦ 未 start（token=null）→ 一律 403，body 再合法也不入队", async () => {
  const bridge = makeBridge({ storageDir: null });
  const result = await call(bridge.handleActionRequest, request({ body: { token: TOKEN, action: "new-session" } }));
  assert.equal(result.status, 403);
  assert.deepEqual(bridge._internals.getQueueSnapshot(), []);
});

test("⑧ 校验顺序与白名单：403/405/400/403/400/200", async (t) => {
  const dir = await tempDir(t);
  const bridge = makeBridge({ storageDir: dir });
  assert.equal(bridge.start(), true);
  t.after(() => bridge.stop());
  const handler = bridge.handleActionRequest;

  assert.equal((await call(handler, request({ address: "10.0.0.1", body: { token: TOKEN, action: "new-session" } }))).status, 403);
  assert.equal((await call(handler, request({ method: "GET" }))).status, 405);
  assert.equal((await call(handler, request({ body: "{" }))).status, 400);
  assert.equal((await call(handler, request({ chunks: [Buffer.alloc(5000, 120)] }))).status, 400);
  assert.equal((await call(handler, request({ body: { token: "wrong", action: "new-session" } }))).status, 403);
  assert.equal((await call(handler, request({ body: 123 }))).status, 403);
  assert.equal((await call(handler, request({ body: [] }))).status, 403);
  assert.deepEqual(
    await call(handler, request({ body: { token: TOKEN, action: "restart" } })),
    { status: 400, body: { error: "unknown action" } },
    "restart/open-browser 不进 host 词表——壳内 bridge 自己完成",
  );
  assert.deepEqual(
    await call(handler, request({ body: { token: TOKEN, action: "new-session" } })),
    { status: 200, body: { ok: true } },
  );
  assert.deepEqual(bridge._internals.getQueueSnapshot(), [{ seq: 1, action: "new-session" }]);
});

test("⑨ readActions 读到的就是注入的总线（/poll 与 /tray/action 共用同一队列）", () => {
  const bus = createActionBus();
  const bridge = makeBridge({ storageDir: null, bus });
  bridge._internals.enqueueAction("new-session");
  assert.deepEqual(bridge.readActions(0), bus.read(0));
  assert.deepEqual(bridge.readActions(0).actions, [{ seq: 1, action: "new-session" }]);
});

// ═══════════════════════════════════════════════════════════════════════════════
// 指令总线游标（与 poll 的 actions 面共用）
// ═══════════════════════════════════════════════════════════════════════════════

test("⑩ 游标：增量 / 越界 reset / 容量裁剪后旧游标 reset", () => {
  const bus = createActionBus();
  assert.deepEqual(bus.read(0), { actions: [], actionLastSeq: 0, actionReset: false });
  bus.enqueue("new-session");
  bus.enqueue("new-session");
  assert.deepEqual(bus.read(0).actions.map((entry) => entry.seq), [1, 2]);
  assert.deepEqual(bus.read(1).actions.map((entry) => entry.seq), [2]);
  assert.equal(bus.read(2).actionReset, false);
  assert.equal(bus.read(99).actionReset, true);
  assert.deepEqual(bus.read(99).actions, []);

  for (let i = 0; i < 55; i += 1) bus.enqueue("new-session");
  const trimmed = bus.read(0);
  assert.equal(trimmed.actionLastSeq, 57);
  assert.equal(trimmed.actions.length, 50, "容量 50，超出丢最旧");
  assert.equal(trimmed.actions[0].seq, 8);
  assert.equal(trimmed.actionReset, true, "游标落在被裁掉的区间 → 作废重对齐");
});

test("⑪ TRAY_ACTIONS 冻结且仅 new-session（open-browser/restart 不经过 host）", () => {
  assert.deepEqual([...TRAY_ACTIONS], ["new-session"]);
  assert.throws(() => {
    "use strict";
    TRAY_ACTIONS.push("restart");
  }, TypeError);
});

// ═══════════════════════════════════════════════════════════════════════════════
// 2026-11-15 复查批：总线清空 + 超限连接关闭
// ═══════════════════════════════════════════════════════════════════════════════

test("⑫ 超限请求回 400 且声明 connection: close（未排空的请求体不污染 keep-alive）", async (t) => {
  const dir = await tempDir(t);
  const bridge = makeBridge({ storageDir: dir });
  assert.equal(bridge.start(), true);
  t.after(() => bridge.stop());

  const oversized = response();
  await bridge.handleActionRequest(request({ chunks: [Buffer.alloc(5000, 120)] }), oversized);
  assert.equal(oversized.status, 400);
  assert.equal(oversized.headers?.connection, "close", "断读后剩余字节会留脏，必须弃置套接字");

  const ok = response();
  await bridge.handleActionRequest(request({ body: { token: TOKEN, action: "new-session" } }), ok);
  assert.equal(ok.status, 200);
  assert.ok(ok.headers !== null && ok.headers.connection === undefined, "正常路径保持 keep-alive");
});

test("⑬ bus.clear：积压作废、seq 不回退；落后游标按既有裁剪语义 reset 重对齐", () => {
  const bus = createActionBus();
  bus.enqueue("new-session");
  bus.enqueue("new-session");
  bus.clear();
  // 游标落在被作废区间（1 < lastSeq 2）→ 与容量裁剪同一语义：作废游标重对齐、
  // 不补发（client 据此把游标跳到 actionLastSeq，积压指令不迟到执行）。
  const lagging = bus.read(1);
  assert.deepEqual(lagging.actions, []);
  assert.equal(lagging.actionLastSeq, 2, "seq 单调不回退");
  assert.equal(lagging.actionReset, true, "落后的游标作废重对齐");
  // 跟上进度的游标（已拿到全部指令）不 reset。
  assert.equal(bus.read(2).actionReset, false);
  bus.enqueue("new-session");
  assert.deepEqual(bus.read(2).actions, [{ seq: 3, action: "new-session" }], "清空后新指令接续编号");
});

test("⑭ stop() 清总线：禁用前排队的指令一并作废，不迟到补发；重启用后 seq 接续", async (t) => {
  const dir = await tempDir(t);
  const bridge = makeBridge({ storageDir: dir });
  assert.equal(bridge.start(), true);
  bridge._internals.enqueueAction("new-session");
  assert.equal(bridge._internals.getQueueSnapshot().length, 1);
  bridge.stop();
  assert.deepEqual(bridge._internals.getQueueSnapshot(), [], "迟到补发比丢一条更有害——stop 即作废");

  assert.equal(bridge.start(), true, "重挂（换 token 重写状态）");
  t.after(() => bridge.stop());
  bridge._internals.enqueueAction("new-session");
  assert.deepEqual(bridge.readActions(1).actions, [{ seq: 2, action: "new-session" }], "seq 跨 stop 单调接续");
});
