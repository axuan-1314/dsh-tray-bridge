// test/web-profile-probe.test.mjs —— 启动探测日志失败包名解析（纯函数）。

import test from "node:test";
import assert from "node:assert/strict";

import {
  parseBootLogFailures,
  parseDisabledPluginRows,
  redactProbeTail,
} from "../lib/web-profile-compat/probe.js";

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

test("parseDisabledPluginRows：row \"id\" 与模块 URL/裸名、按出现顺序去重、不混入失败 bundle", () => {
  const log = [
    "dsh: booting web profile",
    'dsh: disabling profile plugin row "demo-row": Plugin demo@1.0.0 is incompatible with dsh 0.4.0: requirements {"engines.dsh":">=0.5.0"}. Update the plugin.',
    "dsh: disabling profile plugin @scope/demo-bare: Plugin @scope/demo-bare@1.0.0 is incompatible with dsh 0.4.0: requirements {}.",
    "dsh: disabling profile plugin file:///C:/plugins/demo/index.js: its declared dsh requirements cannot be validated: bad engines",
    'dsh: disabling profile plugin row "demo-row": duplicate',
    'dsh: disabling profile plugin row "escaped \\"id\\"": more',
    'dsh: skipping profile bundle "demo-broken": boom',
    "",
  ].join("\n");
  assert.deepEqual(parseDisabledPluginRows(log), [
    'row "demo-row"',
    "@scope/demo-bare",
    "file:///C:/plugins/demo/index.js",
    'row "escaped \\"id\\""',
  ]);
  // 行级禁用日志不应被旧解析器当作失败 bundle，反之亦然
  assert.deepEqual(parseBootLogFailures(log), ["demo-broken"]);
  assert.deepEqual(parseBootLogFailures('dsh: disabling profile plugin row "demo-row": x'), []);
});

test("parseDisabledPluginRows：无匹配/空/非字符串输入返回空数组，旧两种格式不受影响", () => {
  assert.deepEqual(parseDisabledPluginRows(""), []);
  assert.deepEqual(parseDisabledPluginRows(null), []);
  assert.deepEqual(parseDisabledPluginRows(undefined), []);
  assert.deepEqual(parseDisabledPluginRows(123), []);
  assert.deepEqual(
    parseDisabledPluginRows(
      [
        'dsh: skipping profile bundle "demo-broken": boom',
        'dsh: cannot resolve profile bundle "demo-missing" from the dsh installation or profile',
        "dsh: disabling profile plugin : no label",
      ].join("\n"),
    ),
    [],
  );
});

test("redactProbeTail：token 打码与长度截断", () => {
  assert.equal(
    redactProbeTail("open http://127.0.0.1:3000/?token=secret&x=1 or http://x/?access_token=abc"),
    "open http://127.0.0.1:3000/?token=***&x=1 or http://x/?access_token=***",
  );
  assert.equal(redactProbeTail("abcdef", 3), "def");
  assert.equal(redactProbeTail(null), "");
});
