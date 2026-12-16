// test/bridge-log.test.mjs —— 壳内落盘日志护航（bridge/bridge-log.js）。
//
// 背景（2026-11-15 复查 A3 坐实）：官方壳主进程无任何 console 落盘机制，桥的
// console.* 在生产等于不可见。本模块把日志写进 ~/.dsh/tray-bridge/bridge.log（64KB 上限，
// 超限超出上限时保留尾部），约束 = 日志写入失败不影响宿主。这里用临时目录 + 小上限把四条路径校验：
// 格式/镜像开关/轮转对齐/I/O 失败静默。

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { BRIDGE_LOG_FILE, BRIDGE_LOG_MAX_BYTES, bridgeLogPath, createBridgeLog } from "../bridge/bridge-log.js";

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), "dsh-tray-bridge-blog-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("① 写入格式：时间戳/级别/消息；Error 落堆栈（多行）；镜像可关", async (t) => {
  const dir = await tempDir(t);
  const file = join(dir, BRIDGE_LOG_FILE);
  const log = createBridgeLog({ file, mirrorConsole: false });
  log.log("[dsh-tray-bridge] ready");
  log.error("[dsh-tray-bridge] focus failed", new Error("boom"));
  const text = (await readFile(file, "utf8")).trimEnd();
  const records = text.split("\n[");
  assert.equal(records.length, 2, "两条记录（记录以时间戳开头；Error 堆栈的物理行归入同一条）");
  assert.match(records[0], /^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z\] \[log\] \[dsh-tray-bridge\] ready$/);
  assert.match(records[1], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z\] \[error\] \[dsh-tray-bridge\] focus failed :: Error: boom/);
  assert.match(records[1], /at /, "Error 类型落完整堆栈");
});

test("② 缺省路径与目录 = ~/.dsh/tray-bridge/bridge.log；上限常量 64KB", () => {
  const saved = process.env.DSH_HOME;
  delete process.env.DSH_HOME;
  try {
    assert.equal(bridgeLogPath(), join(homedir(), ".dsh", "tray-bridge", BRIDGE_LOG_FILE));
  } finally {
    if (saved !== undefined) process.env.DSH_HOME = saved;
  }
  assert.equal(BRIDGE_LOG_MAX_BYTES, 65536);
});

test("③ 空串 error 与缺失同视（runtime.js safeLog 传 \"\" 的形状）", async (t) => {
  const dir = await tempDir(t);
  const file = join(dir, BRIDGE_LOG_FILE);
  const log = createBridgeLog({ file, mirrorConsole: false });
  log.error("[dsh-tray-bridge] setBackgroundThrottling failed", "");
  const text = await readFile(file, "utf8");
  assert.match(text, /^\[.+\] \[error\] .+ failed\n$/m, "行尾不挂 \" :: \"");
});

test("④ 超出上限时保留尾部：≤上限、含截断标记、保最新、行对齐无半行", async (t) => {
  const dir = await tempDir(t);
  const file = join(dir, BRIDGE_LOG_FILE);
  const log = createBridgeLog({ file, maxBytes: 600, mirrorConsole: false });
  for (let i = 0; i < 40; i += 1) {
    log.log(`line-${String(i).padStart(2, "0")}-padding-padding-padding-padding`);
  }
  const size = (await stat(file)).size;
  assert.ok(size <= 600, `size ${size} ≤ cap`);
  const text = await readFile(file, "utf8");
  assert.ok(text.startsWith("-- log truncated --\n"));
  assert.ok(text.includes("line-39"), "最新一条保留");
  assert.ok(!text.includes("line-00"), "最旧被砍");
  for (const line of text.trimEnd().split("\n")) {
    assert.ok(line.startsWith("[") || line.startsWith("--"), `行对齐：${JSON.stringify(line)}`);
  }
});

test("⑤ I/O 失败静默（日志写入失败不影响宿主）：目录位置是文件、路径非法都不抛", async (t) => {
  const dir = await tempDir(t);
  const blocker = join(dir, "blocker");
  await writeFile(blocker, "x");
  const log = createBridgeLog({ file: join(blocker, "nested", BRIDGE_LOG_FILE), mirrorConsole: false });
  assert.doesNotThrow(() => log.log("should swallow"));
  assert.doesNotThrow(() => log.error("should swallow too", new Error("ignored")));
});

test("⑥ API 形状 log/warn/error；坏 error 对象也不会抛出（格式异常同样被吞）", async (t) => {
  const dir = await tempDir(t);
  const file = join(dir, BRIDGE_LOG_FILE);
  const log = createBridgeLog({ file, mirrorConsole: false });
  assert.deepEqual(Object.keys(log).sort(), ["error", "log", "warn"]);
  log.warn("[dsh-tray-bridge] updater unavailable");
  log.error("normal error");
  const hostileError = new Error("hostile");
  Object.defineProperty(hostileError, "stack", { get() { throw new Error("hostile getter"); } });
  assert.doesNotThrow(() => log.error("bad error object", hostileError));
  assert.doesNotThrow(() => log.log(Object.create(null)));
  const text = await readFile(file, "utf8");
  assert.match(text, /\[warn\] \[dsh-tray-bridge\] updater unavailable/);
  assert.match(text, /\[error\] normal error/);
});
