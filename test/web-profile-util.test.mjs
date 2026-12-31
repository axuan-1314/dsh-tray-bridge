// test/web-profile-util.test.mjs —— web-profile-compat 共享纯工具函数与隔离版本匹配语义。

import test from "node:test";
import assert from "node:assert/strict";

import { quarantineApplies } from "../lib/web-profile-compat/policy.js";
import { isPlainObject, nonEmptyString, stringList, validProfileName } from "../lib/web-profile-compat/util.js";

test("isPlainObject：非 null 且非数组的对象；类实例沿用原判定视为对象", () => {
  class Box {}
  assert.equal(isPlainObject({}), true);
  assert.equal(isPlainObject({ a: 1 }), true);
  assert.equal(isPlainObject(new Box()), true);
  assert.equal(isPlainObject(new Date()), true);
  assert.equal(isPlainObject(null), false);
  assert.equal(isPlainObject(undefined), false);
  assert.equal(isPlainObject([]), false);
  assert.equal(isPlainObject(["x"]), false);
  assert.equal(isPlainObject("text"), false);
  assert.equal(isPlainObject(1), false);
  assert.equal(isPlainObject(true), false);
  assert.equal(isPlainObject(() => {}), false);
});

test("nonEmptyString：仅接受 trim 后非空的字符串", () => {
  assert.equal(nonEmptyString("x"), true);
  assert.equal(nonEmptyString("  x  "), true);
  assert.equal(nonEmptyString(""), false);
  assert.equal(nonEmptyString("   "), false);
  assert.equal(nonEmptyString("\t\n"), false);
  assert.equal(nonEmptyString(null), false);
  assert.equal(nonEmptyString(undefined), false);
  assert.equal(nonEmptyString(0), false);
  assert.equal(nonEmptyString({}), false);
  assert.equal(nonEmptyString(["x"]), false);
});

test("validProfileName：拒绝空串/空白/点目录/node_modules/路径分隔符", () => {
  assert.equal(validProfileName("web"), true);
  assert.equal(validProfileName("desktop"), true);
  assert.equal(validProfileName("web-1"), true);
  assert.equal(validProfileName(""), false);
  assert.equal(validProfileName(" "), false);
  assert.equal(validProfileName("\t"), false);
  assert.equal(validProfileName("."), false);
  assert.equal(validProfileName(".."), false);
  assert.equal(validProfileName("node_modules"), false);
  assert.equal(validProfileName("a/b"), false);
  assert.equal(validProfileName("a\\b"), false);
  assert.equal(validProfileName("../web"), false);
  assert.equal(validProfileName(null), false);
  assert.equal(validProfileName(undefined), false);
  assert.equal(validProfileName(42), false);
  assert.equal(validProfileName({}), false);
});

test("stringList 默认：只过滤非字符串与纯空白项，不 trim、不去重、保持顺序", () => {
  assert.deepEqual(stringList(undefined), []);
  assert.deepEqual(stringList(null), []);
  assert.deepEqual(stringList("not-array"), []);
  assert.deepEqual(stringList({ 0: "a", length: 1 }), []);
  const input = [" a ", "a", "", "   ", 1, null, undefined, " b ", "a"];
  assert.deepEqual(stringList(input), [" a ", "a", " b ", "a"]);
  assert.deepEqual(input, [" a ", "a", "", "   ", 1, null, undefined, " b ", "a"], "不修改入参");
});

test("stringList 选项：trim 与 dedupe 仅在显式开启时生效", () => {
  assert.deepEqual(stringList([" a ", "a", "  ", "b"], { trim: true }), ["a", "a", "b"]);
  assert.deepEqual(stringList([" a ", "a", " b ", " b "], { dedupe: true }), [" a ", "a", " b "]);
  assert.deepEqual(
    stringList([" a ", "a ", "b", "b", "", "   ", "b "], { trim: true, dedupe: true }),
    ["a", "b"],
  );
});

test("quarantineApplies：隔离条目按版本匹配，缺版本信息时保守视为命中", () => {
  assert.equal(quarantineApplies(null, "1.0.0"), false);
  assert.equal(quarantineApplies(undefined, "1.0.0"), false);
  assert.equal(quarantineApplies(false, "1.0.0"), false);
  assert.equal(quarantineApplies("true", "1.0.0"), false);
  assert.equal(quarantineApplies(["1.0.0"], "1.0.0"), false);
  assert.equal(quarantineApplies(42, "1.0.0"), false);
  assert.equal(quarantineApplies(true, "1.0.0"), true);
  assert.equal(quarantineApplies({}, "1.0.0"), true);
  assert.equal(quarantineApplies({ version: "" }, "1.0.0"), true);
  assert.equal(quarantineApplies({ version: "1.0.0" }, ""), true);
  assert.equal(quarantineApplies({ version: "1.0.0" }, "1.0.0"), true);
  assert.equal(quarantineApplies({ version: "1.0.0" }, "1.0.1"), false);
});
