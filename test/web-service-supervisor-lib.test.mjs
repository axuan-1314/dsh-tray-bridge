// test/web-service-supervisor-lib.test.mjs —— 网页版 launcher 的纯函数契约。

import test from "node:test";
import assert from "node:assert/strict";

import { redactWebEntryLine, resolveDshCli } from "../service/supervisor-lib.mjs";

test("① 日志打码：?token= 值与 &token= 值都不进日志，其余原样", () => {
  assert.equal(
    redactWebEntryLine("dsh web: http://127.0.0.1:3080/?token=secret123&x=1"),
    "dsh web: http://127.0.0.1:3080/?token=***&x=1",
  );
  assert.equal(redactWebEntryLine("http://127.0.0.1:3080/?a=1&access_token=xyz"), "http://127.0.0.1:3080/?a=1&access_token=***");
  assert.equal(redactWebEntryLine("plain line no secret"), "plain line no secret");
});

test("② CLI 解析：普通 Node 下 app.asar 存在即用 asar 内路径、绝不回退陈旧解包目录；只有解包目录时用 resources/app", () => {
  const root = "D:\\DSH";
  const unpacked = "D:\\DSH\\resources\\app\\dsh\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js";
  const packed = "D:\\DSH\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js";
  const asar = "D:\\DSH\\resources\\app.asar";

  assert.equal(resolveDshCli(root, (p) => p === asar || p === packed || p === unpacked), packed);
  assert.equal(resolveDshCli(root, (p) => p === asar), packed, "普通 Node 看不见 asar 内部也必须返回 packed 路径");
  assert.equal(resolveDshCli(root, (p) => p === asar || p === unpacked), packed, "asar 存在时不得回退陈旧解包目录");
  assert.equal(resolveDshCli(root, (p) => p === unpacked), unpacked);
  assert.equal(resolveDshCli(root, () => false), null);
});
