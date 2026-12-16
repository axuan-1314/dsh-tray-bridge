// test/bridge-cookie-hygiene.test.mjs —— 启动期陈年内核认证 cookie 清理护航。
//
// 背景（2026-10-31 启动事故）：内核认证 cookie 名含端口、每次启动换名且 30 天
// 不过期，Chromium 聚合后全量随握手请求发送；~71 条 ≈16KB 撞内核 Node 服务端
// 16KB 请求头上限 → "desktop welcome: Web authentication failed"。
//
// 校验的行为面：
//   ① 纯函数只删「比最新一条早超过保留窗口」的 dsh-auth-*，新种 cookie（剩余
//      有效期最长）天然免杀，窗口边界（恰好 24h）保留；
//   ② 非 dsh-auth 前缀的 cookie 一律不碰（安全性质：别的 cookie 永不动）；
//   ③ purgeStaleAuthCookies 注入假 session 逐条 remove，单条失败不中断、总失败
//      返回 -1，不影响宿主。
//
// 单位约定：expirationDate 是秒（Chromium cookie 约定）；本文件时间常量一律毫秒，
// 只在 authCookie() 里除以 1000 落进快照。

import test from "node:test";
import assert from "node:assert/strict";

import {
  DSH_AUTH_COOKIE_PREFIX,
  KEEP_WINDOW_MS,
  cookieRemovalUrl,
  planStaleAuthCookiePurge,
  purgeStaleAuthCookies,
} from "../bridge/cookie-hygiene.js";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const MAX_AGE = 30 * DAY; // 内核固定 30 天 Max-Age（毫秒）
const NOW = 1_793_500_000_000; // 固定时钟（毫秒）

/** 造一条内核样式的 dsh-auth cookie（名含 authority 哈希；remaining=剩余有效期毫秒）。 */
function authCookie(remainingMs, index = 0) {
  return {
    name: `${DSH_AUTH_COOKIE_PREFIX}${String(index).padStart(4, "0")}hash`,
    value: "v1.payload.signature",
    domain: "127.0.0.1",
    path: "/",
    secure: false,
    httpOnly: true,
    expirationDate: (NOW + remainingMs) / 1000,
  };
}

test("① 零条/单条不动作；只删比最新早超过保留窗口的，窗口边界恰好 24h 的保留", () => {
  assert.deepEqual(planStaleAuthCookiePurge([]), []);
  assert.deepEqual(planStaleAuthCookiePurge([authCookie(MAX_AGE)]), []);

  const fresh = authCookie(MAX_AGE, 2); // 最新：剩余 30 天
  const dayOld = authCookie(MAX_AGE - DAY, 1); // 早恰好 24h = 窗口边界 → 保留（严格小于才删）
  const stale = authCookie(MAX_AGE - DAY - MINUTE, 0); // 早 24h+1min → 删
  const nearNew = authCookie(MAX_AGE - 2 * HOUR, 3); // 早 2h → 留
  const doomed = planStaleAuthCookiePurge([stale, dayOld, fresh, nearNew]);
  assert.deepEqual(doomed, [stale]);
  assert.equal(KEEP_WINDOW_MS, DAY, "默认保留窗口=24h（本用例依赖该契约）");
});

test("② 非 dsh-auth 前缀的 cookie 一律不碰；坏输入返回空数组", () => {
  const foreign = { name: "session", domain: "127.0.0.1", path: "/", expirationDate: 1 };
  const staleAuth = authCookie(MINUTE, 0); // 剩余 1 分钟，必删区间
  const freshAuth = authCookie(MAX_AGE, 1);
  const doomed = planStaleAuthCookiePurge([foreign, staleAuth, freshAuth]);
  assert.deepEqual(doomed, [staleAuth]);

  for (const bad of [undefined, null, "cookies", 42, { name: "dsh-auth-x" }, [null, 1, "x", {}]]) {
    assert.deepEqual(planStaleAuthCookiePurge(bad), [], String(bad));
  }
});

test("③ 缺/坏 expirationDate 按 0 处理（有带日期的同伴时被删；内核 cookie 恒带 Max-Age，仅防御）", () => {
  const fresh = authCookie(MAX_AGE, 1);
  const undated = { name: `${DSH_AUTH_COOKIE_PREFIX}undated`, domain: "127.0.0.1", path: "/" };
  assert.deepEqual(planStaleAuthCookiePurge([undated, fresh]), [undated]);
  // 单条无日期：基准=0，0 不小于 0-窗口 → 留
  assert.deepEqual(planStaleAuthCookiePurge([undated]), []);
});

test("④ keepWindowMs 可调：窗口收紧到 1h，早 2h 的删、早 10min 的留", () => {
  const fresh = authCookie(MAX_AGE, 2);
  const twoHourOld = authCookie(MAX_AGE - 2 * HOUR, 1);
  const tenMinOld = authCookie(MAX_AGE - 10 * MINUTE, 0);
  const doomed = planStaleAuthCookiePurge([twoHourOld, fresh, tenMinOld], HOUR);
  assert.deepEqual(doomed, [twoHourOld]);
});

test("⑤ cookieRemovalUrl：host-only/带点域名/secure/异常 path", () => {
  assert.equal(cookieRemovalUrl({ domain: "127.0.0.1", path: "/" }), "http://127.0.0.1/");
  assert.equal(cookieRemovalUrl({ domain: ".example.com", path: "/" }), "http://example.com/");
  assert.equal(cookieRemovalUrl({ domain: "127.0.0.1", path: "/sub", secure: true }), "https://127.0.0.1/sub");
  assert.equal(cookieRemovalUrl({}), "http://127.0.0.1/");
  assert.equal(cookieRemovalUrl({ domain: "127.0.0.1", path: "not-a-path" }), "http://127.0.0.1/");
});

test("⑥ purgeStaleAuthCookies：按计划逐条 remove 并返回条数；一条失败不中断", async () => {
  const fresh = authCookie(MAX_AGE, 2);
  const staleA = authCookie(MINUTE, 0);
  const staleB = authCookie(MAX_AGE - 3 * DAY, 1);
  const removed = [];
  const session = {
    cookies: {
      async get() {
        return [fresh, staleA, staleB, { name: "other", expirationDate: 1 }];
      },
      async remove(url, name) {
        if (name === staleA.name) throw new Error("boom");
        removed.push([url, name]);
      },
    },
  };
  const logs = [];
  const logger = { log: (...parts) => logs.push(parts.join(" ")), error: (...parts) => logs.push(parts.join(" ")) };
  const count = await purgeStaleAuthCookies(session, logger);
  assert.equal(count, 1);
  assert.deepEqual(removed, [["http://127.0.0.1/", staleB.name]]);
  assert.ok(logs.some((line) => line.includes("cookie remove failed")), "单条失败要有日志");
  assert.ok(logs.some((line) => line.includes("purged 1/2")), "汇总日志写清删了几条");
});

test("⑦ purgeStaleAuthCookies：无陈年 cookie 不打日志不调 remove；环境异常返回 -1 不抛错", async () => {
  let removeCalls = 0;
  const quiet = {
    cookies: {
      async get() {
        return [authCookie(MAX_AGE, 0)];
      },
      async remove() {
        removeCalls += 1;
      },
    },
  };
  assert.equal(await purgeStaleAuthCookies(quiet, console), 0);
  assert.equal(removeCalls, 0);

  for (const broken of [null, undefined, {}, { cookies: null }, { cookies: {} }]) {
    assert.equal(await purgeStaleAuthCookies(broken, console), -1, String(broken));
  }

  const throwing = {
    cookies: {
      async get() {
        throw new Error("jar gone");
      },
      async remove() {},
    },
  };
  const errors = [];
  assert.equal(await purgeStaleAuthCookies(throwing, { log: () => {}, error: (...parts) => errors.push(parts.join(" ")) }), -1);
  assert.ok(errors.some((line) => line.includes("cookie purge failed")));
});
