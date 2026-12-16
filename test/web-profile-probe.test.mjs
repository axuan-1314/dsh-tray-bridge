// test/web-profile-probe.test.mjs —— 启动探测日志失败包名解析（纯函数）。

import test from "node:test";
import assert from "node:assert/strict";

import { parseBootLogFailures, redactProbeTail } from "../lib/web-profile-compat/probe.js";

test("parseBootLogFailures：两种 DSH 点名格式、按出现顺序去重、忽略无关行", () => {
  const log = [
    "dsh: booting web profile",
    'dsh: skipping profile bundle "demo-broken": Error: boom',
    'dsh: cannot resolve profile bundle "demo-missing" from the dsh installation or profile',
    'dsh: skipping profile bundle "demo-broken": duplicate',
    'dsh: skipping profile bundle "demo-second": another',
    "Error: listen EADDRINUSE: address already in use 127.0.0.1:1234",
    "",
  ].join("\n");
  assert.deepEqual(parseBootLogFailures(log), ["demo-broken", "demo-missing", "demo-second"]);
});

test("parseBootLogFailures：跨行顺序保持、重复报错去重、JSON 转义还原", () => {
  const log = [
    'dsh: cannot resolve profile bundle "demo-a" from x',
    'dsh: skipping profile bundle "demo-b" : bad',
    'dsh: skipping profile bundle "demo-a": dup',
  ].join("\n");
  assert.deepEqual(parseBootLogFailures(log), ["demo-a", "demo-b"]);

  const escaped = 'dsh: skipping profile bundle "demo-\\\\weird": x';
  assert.deepEqual(parseBootLogFailures(escaped), ["demo-\\weird"]);

  const empty = 'dsh: skipping profile bundle "": x';
  assert.deepEqual(parseBootLogFailures(empty), []);
  assert.deepEqual(parseBootLogFailures(""), []);
  assert.deepEqual(parseBootLogFailures(null), []);
  assert.deepEqual(parseBootLogFailures(123), []);
});

test("redactProbeTail：token 打码与长度截断", () => {
  assert.equal(
    redactProbeTail("open http://127.0.0.1:3000/?token=secret&x=1 or http://x/?access_token=abc"),
    "open http://127.0.0.1:3000/?token=***&x=1 or http://x/?access_token=***",
  );
  assert.equal(redactProbeTail("abcdef", 3), "def");
  assert.equal(redactProbeTail(null), "");
});
