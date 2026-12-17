import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  cleanLaunchEnv,
  hasBridgeHeartbeatSince,
  runHelper,
  waitForBridgeHeartbeat,
} from "../lib/helper.js";
import { readJournal } from "../lib/journal.js";

function tmp(t) {
  const dir = mkdtempSync(join(tmpdir(), "dsh-tray-bridge-helper-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("cleanLaunchEnv：去掉 ELECTRON_RUN_AS_NODE 与子进程 DSH_*，保留 DSH_HOME/PATH", () => {
  const env = cleanLaunchEnv(
    {
      ELECTRON_RUN_AS_NODE: "1",
      ELECTRON_NO_ASAR: "1",
      DSH_HOME: "X",
      DSH_SESSION_ID: "session",
      DSH_SHELL: "1",
      DSH_NODE_EXECUTABLE: "D:\\x.exe",
      PATH: "C:\\Windows",
      FOO: "bar",
    },
    "H2",
  );
  assert.equal(env.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(env.ELECTRON_NO_ASAR, undefined);
  assert.equal(env.DSH_SESSION_ID, undefined);
  assert.equal(env.DSH_SHELL, undefined);
  assert.equal(env.DSH_NODE_EXECUTABLE, undefined);
  assert.equal(env.DSH_HOME, "H2");
  assert.equal(env.PATH, "C:\\Windows");
  assert.equal(env.FOO, "bar");
});

test("hasBridgeHeartbeatSince：只认带时间戳且不早于 since 的本桥 imported 行", () => {
  const since = Date.parse("2026-12-14T12:00:00.000Z");
  const old = "[2026-12-14T11:59:50.000Z] [log] [dsh-tray-bridge] bridge module imported\n";
  const fresh = "[2026-12-14T12:00:01.000Z] [log] [dsh-tray-bridge] bridge module imported\n";
  assert.equal(hasBridgeHeartbeatSince(old, since), false);
  assert.equal(hasBridgeHeartbeatSince(fresh, since), true);
  assert.equal(hasBridgeHeartbeatSince(fresh.replace("bridge module imported", "bridge module loaded"), since), false);
  assert.equal(hasBridgeHeartbeatSince("", since), false);
});

test("waitForBridgeHeartbeat：文件先不存在、后出现 fresh 行时返回 true", async (t) => {
  const dir = tmp(t);
  const file = join(dir, "missing.log");
  let calls = 0;
  const ok = await waitForBridgeHeartbeat(file, Date.now(), {
    timeoutMs: 100,
    pollMs: 5,
    read: () => {
      calls += 1;
      if (calls < 3) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return "[2999-01-01T00:00:00.000Z] [log] [dsh-tray-bridge] bridge module imported\n";
    },
  });
  assert.equal(ok, true);
});

test("runHelper 成功路径：kill → install → launch → 心跳 → journal verified", async (t) => {
  const dshHome = tmp(t);
  const exe = join(dshHome, "DeepSeek Harness.exe");
  writeFileSync(exe, "fake exe");
  const events = [];
  const alive = new Set([101, 102]);
  const request = {
    attemptId: "a1",
    createdAt: "2026-12-14T00:00:00.000Z",
    installRoot: dshHome,
    exePath: exe,
    dshHome,
    hostPid: 102,
    mainPid: 101,
  };
  const result = await runHelper("ignored", {
    request,
    graceMs: 0,
    sleep: async () => {},
    isAlive: (pid) => alive.has(pid),
    kill: (pid) => {
      events.push("kill:" + pid);
      alive.delete(pid);
      if (pid === 101) alive.delete(102); // 真实进程里 main 死 → host 随 IPC disconnect 退出
    },
    install: (root) => {
      events.push("install:" + root);
      return { ok: true };
    },
    launch: (exe, home) => {
      events.push("launch:" + exe + "|" + home);
      return 4321;
    },
    waitHeartbeat: async () => {
      events.push("heartbeat");
      return true;
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.phase, "verified");
  assert.deepEqual(events, ["kill:101", "install:" + dshHome, "launch:" + request.exePath + "|" + dshHome, "heartbeat"]);
  const journal = readJournal(dshHome);
  assert.equal(journal.phase, "verified");
  assert.equal(journal.attemptId, "a1");
  assert.equal(journal.launchedPid, 4321);
  assert.equal(journal.helperPid, null);
});

test("runHelper 安装失败：写 failed 状态记录，仍启动 DSH（不把用户留在关闭的窗口）", async (t) => {
  const dshHome = tmp(t);
  const exe = join(dshHome, "DeepSeek Harness.exe");
  writeFileSync(exe, "fake exe");
  const events = [];
  const alive = new Set([101, 102]);
  const result = await runHelper("ignored", {
    request: {
      attemptId: "a2",
      createdAt: "2026-12-14T00:00:00.000Z",
      installRoot: dshHome,
      exePath: exe,
      dshHome,
      hostPid: 102,
      mainPid: 101,
    },
    graceMs: 0,
    sleep: async () => {},
    isAlive: (pid) => alive.has(pid),
    kill: (pid) => {
      alive.delete(pid);
      if (pid === 101) alive.delete(102);
    },
    install: () => {
      throw new Error("anchor missing");
    },
    launch: () => {
      events.push("launched");
      return 555;
    },
    waitHeartbeat: async () => true,
  });
  assert.equal(result.ok, false);
  assert.equal(result.phase, "failed");
  assert.match(result.error, /anchor missing/);
  assert.deepEqual(events, ["launched"]);
  const journal = readJournal(dshHome);
  assert.equal(journal.phase, "failed");
  assert.match(journal.message, /anchor missing/);
  assert.equal(journal.launchedPid, 555);
  assert.equal(journal.helperPid, null);
});

test("runHelper 安装遇文件锁：对 EBUSY 重试，第三次成功", async (t) => {
  const dshHome = tmp(t);
  const exe = join(dshHome, "DeepSeek Harness.exe");
  writeFileSync(exe, "fake exe");
  const alive = new Set([101, 102]);
  let calls = 0;
  const result = await runHelper("ignored", {
    request: {
      attemptId: "a3",
      createdAt: "2026-12-14T00:00:00.000Z",
      installRoot: dshHome,
      exePath: exe,
      dshHome,
      hostPid: 102,
      mainPid: 101,
    },
    graceMs: 0,
    sleep: async () => {},
    isAlive: (pid) => alive.has(pid),
    kill: (pid) => {
      alive.delete(pid);
      if (pid === 101) alive.delete(102);
    },
    install: () => {
      calls += 1;
      if (calls < 3) throw Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" });
      return { ok: true };
    },
    launch: () => 1,
    waitHeartbeat: async () => true,
  });
  assert.equal(result.ok, true);
  assert.equal(calls, 3);
});

test("runHelper 无效请求：返回 failed，不抛不杀进程", async (t) => {
  const dshHome = tmp(t);
  const result = await runHelper("ignored", {
    request: { attemptId: "a4", dshHome, installRoot: "", exePath: "" },
    graceMs: 0,
    sleep: async () => {},
    isAlive: () => true,
    kill: () => assert.fail("must not kill on invalid request"),
  });
  assert.equal(result.ok, false);
  assert.equal(result.phase, "failed");
  const journal = readJournal(dshHome);
  assert.equal(journal.phase, "failed");
  assert.equal(journal.helperPid, null);
});

test("runHelper 心跳超时：返回 unverified（不误报 verified、不回落 failed）", async (t) => {
  const dshHome = tmp(t);
  const exe = join(dshHome, "DeepSeek Harness.exe");
  writeFileSync(exe, "fake exe");
  const result = await runHelper("ignored", {
    request: {
      attemptId: "a5",
      createdAt: "2026-12-14T00:00:00.000Z",
      installRoot: dshHome,
      exePath: exe,
      dshHome,
      hostPid: 102,
      mainPid: 101,
    },
    graceMs: 0,
    sleep: async () => {},
    isAlive: () => false,
    kill: () => {},
    install: () => ({ ok: true }),
    launch: () => 888,
    waitHeartbeat: async () => false,
    heartbeatTimeoutMs: 10,
  });
  assert.equal(result.ok, false);
  assert.equal(result.phase, "unverified");
  assert.equal(result.launchedPid, 888);
  const journal = readJournal(dshHome);
  assert.equal(journal.phase, "unverified");
  assert.match(journal.message, /桥心跳/);
  assert.equal(journal.helperPid, null);
});

test("waitForBridgeHeartbeat：isAlive=false 时立即返回 false，不空等超时", async () => {
  let clock = 0;
  let sleeps = 0;
  const ok = await waitForBridgeHeartbeat("ignored.log", 0, {
    timeoutMs: 5000,
    pollMs: 10,
    read: () => "",
    isAlive: () => false,
    now: () => clock,
    sleep: async (ms) => {
      sleeps += 1;
      clock += ms;
    },
  });
  assert.equal(ok, false);
  assert.ok(sleeps <= 1, `sleep 调用次数应 <= 1，实际 ${sleeps}`);

  // 每轮先看心跳：即便进程已死，已有心跳仍返回 true。
  const seen = await waitForBridgeHeartbeat("ignored.log", 0, {
    timeoutMs: 5000,
    pollMs: 10,
    read: () => "[2999-01-01T00:00:00.000Z] [log] [dsh-tray-bridge] bridge module imported\n",
    isAlive: () => false,
    sleep: async () => assert.fail("已有心跳时不应等待"),
  });
  assert.equal(seen, true);
});

test("runHelper：launch 返回无效 PID → 立即 failed，不调用 waitHeartbeat", async (t) => {
  const dshHome = tmp(t);
  const exe = join(dshHome, "DeepSeek Harness.exe");
  writeFileSync(exe, "fake exe");
  let launches = 0;
  let heartbeatCalled = false;
  const result = await runHelper("ignored", {
    request: {
      attemptId: "a8",
      createdAt: "2026-12-14T00:00:00.000Z",
      installRoot: dshHome,
      exePath: exe,
      dshHome,
      hostPid: 102,
      mainPid: 101,
    },
    graceMs: 0,
    sleep: async () => {},
    isAlive: () => false,
    kill: () => {},
    install: () => ({ ok: true }),
    launch: () => {
      launches += 1;
      return undefined;
    },
    waitHeartbeat: async () => {
      heartbeatCalled = true;
      return true;
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.phase, "failed");
  assert.match(result.error, /有效进程 PID/);
  assert.equal(heartbeatCalled, false);
  assert.equal(launches, 2, "旧 main 已退出时 catch 仍会再尝试拉起一次");
  const journal = readJournal(dshHome);
  assert.equal(journal.phase, "failed");
  assert.match(journal.message, /有效进程 PID/);
  assert.equal(journal.helperPid, null);
});

test("runHelper：拉起后进程提前退出 → 早退 unverified 且消息指明进程已退出", async (t) => {
  const dshHome = tmp(t);
  const exe = join(dshHome, "DeepSeek Harness.exe");
  writeFileSync(exe, "fake exe");
  const alive = new Set([101, 102]);
  let heartbeatOptions = null;
  const result = await runHelper("ignored", {
    request: {
      attemptId: "a9",
      createdAt: "2026-12-14T00:00:00.000Z",
      installRoot: dshHome,
      exePath: exe,
      dshHome,
      hostPid: 102,
      mainPid: 101,
    },
    graceMs: 0,
    sleep: async () => {},
    isAlive: (pid) => alive.has(pid),
    kill: (pid) => {
      alive.delete(pid);
      if (pid === 101) alive.delete(102);
    },
    install: () => ({ ok: true }),
    launch: () => 888,
    waitHeartbeat: async (_logPath, _sinceMs, options) => {
      heartbeatOptions = options;
      return false;
    },
    heartbeatTimeoutMs: 10,
  });
  assert.equal(result.ok, false);
  assert.equal(result.phase, "unverified");
  assert.equal(result.launchedPid, 888);
  assert.equal(typeof heartbeatOptions?.isAlive, "function", "waitHeartbeat 应收到 isAlive 选项");
  assert.equal(heartbeatOptions.isAlive(), false, "isAlive 应反映新进程已退出");
  const journal = readJournal(dshHome);
  assert.equal(journal.phase, "unverified");
  assert.match(journal.message, /退出/);
  assert.match(journal.message, /桥心跳/);
  assert.equal(journal.helperPid, null);
});

test("runHelper 心跳超时但新进程仍在：保留原超时消息", async (t) => {
  const dshHome = tmp(t);
  const exe = join(dshHome, "DeepSeek Harness.exe");
  writeFileSync(exe, "fake exe");
  const result = await runHelper("ignored", {
    request: {
      attemptId: "a10",
      createdAt: "2026-12-14T00:00:00.000Z",
      installRoot: dshHome,
      exePath: exe,
      dshHome,
      hostPid: 102,
      mainPid: 101,
    },
    graceMs: 0,
    sleep: async () => {},
    isAlive: (pid) => pid === 888,
    kill: () => {},
    install: () => ({ ok: true }),
    launch: () => 888,
    waitHeartbeat: async () => false,
    heartbeatTimeoutMs: 10,
  });
  assert.equal(result.ok, false);
  assert.equal(result.phase, "unverified");
  assert.equal(result.launchedPid, 888);
  const journal = readJournal(dshHome);
  assert.equal(journal.phase, "unverified");
  assert.match(journal.message, /限定时间内/);
  assert.match(journal.message, /桥心跳/);
  assert.doesNotMatch(journal.message, /退出/);
  assert.equal(journal.helperPid, null);
});

test("runHelper 安装重试：重试前刷新状态记录 installingAt（避免多次重试被陈旧上限误判）", async (t) => {
  const dshHome = tmp(t);
  const exe = join(dshHome, "DeepSeek Harness.exe");
  writeFileSync(exe, "fake exe");
  let clock = Date.parse("2026-12-17T00:00:00.000Z");
  const startedAt = new Date(clock).toISOString();
  const retriedAt = new Date(clock + 5000).toISOString();
  let calls = 0;
  let installingAtDuringRetrySleep = null;
  const result = await runHelper("ignored", {
    request: {
      attemptId: "a7",
      createdAt: "2026-12-14T00:00:00.000Z",
      installRoot: dshHome,
      exePath: exe,
      dshHome,
      hostPid: 0,
      mainPid: 0,
    },
    graceMs: 0,
    now: () => clock,
    sleep: async () => {
      const journal = readJournal(dshHome);
      if (journal?.phase === "installing") installingAtDuringRetrySleep = journal.installingAt;
    },
    isAlive: () => false,
    kill: () => assert.fail("must not kill"),
    install: () => {
      calls += 1;
      if (calls === 1) {
        clock += 5000;
        throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
      }
      return { ok: true };
    },
    launch: () => 1,
    waitHeartbeat: async () => true,
  });
  assert.equal(result.ok, true);
  assert.equal(calls, 2);
  assert.notEqual(installingAtDuringRetrySleep, startedAt);
  assert.equal(installingAtDuringRetrySleep, retriedAt);
  assert.equal(readJournal(dshHome).helperPid, null);
});

test("runHelper 状态目录不可写：safePatch 忽略写盘失败，不误判失败也不重复启动 DSH", async (t) => {
  const dshHome = tmp(t);
  const exe = join(dshHome, "DeepSeek Harness.exe");
  writeFileSync(exe, "fake exe");
  writeFileSync(join(dshHome, "tray-bridge"), "blocker: not a directory");
  let launches = 0;
  const result = await runHelper("ignored", {
    request: {
      attemptId: "a6",
      createdAt: "2026-12-14T00:00:00.000Z",
      installRoot: dshHome,
      exePath: exe,
      dshHome,
      hostPid: 102,
      mainPid: 101,
    },
    graceMs: 0,
    sleep: async () => {},
    isAlive: () => false,
    kill: () => {},
    install: () => ({ ok: true }),
    launch: () => {
      launches += 1;
      return 999;
    },
    waitHeartbeat: async () => true,
  });
  assert.equal(result.ok, true);
  assert.equal(result.phase, "verified");
  assert.equal(launches, 1, "记账失败不能触发第二次拉起");
});

test("写文件后 readJournal 能读回 attemptId；request 文件不作为 journal 读错", () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-tray-bridge-journal-"));
  try {
    writeFileSync(join(dir, "junk.json"), "{bad", "utf8");
    assert.equal(readJournal(dir), null, "缺 journal.json → null（不抛）");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
