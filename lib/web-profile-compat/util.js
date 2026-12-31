// dsh-tray-bridge / lib/web-profile-compat/util.js —— web-profile-compat 内部共享的纯工具函数
//
// 只包含无副作用、无外部依赖的判定与列表规范化函数，供 engine/fsutil/planner/policy/snapshot/state/transaction 复用。

export function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function nonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "";
}

/** profile 目录名白名单校验：非空字符串，且不是 . / .. / node_modules，不含路径分隔符。 */
export function validProfileName(name) {
  return (
    nonEmptyString(name) &&
    name !== "." &&
    name !== ".." &&
    name !== "node_modules" &&
    !name.includes("/") &&
    !name.includes("\\")
  );
}

/**
 * 过滤字符串列表：丢弃非字符串与纯空白项。
 * 默认保留原值、不去重、保持顺序；trim / dedupe 仅在显式开启时生效。
 * @param {unknown} value
 * @param {{ trim?: boolean, dedupe?: boolean }} [options]
 */
export function stringList(value, { trim = false, dedupe = false } = {}) {
  if (!Array.isArray(value)) return [];
  const seen = dedupe ? new Set() : null;
  const list = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const text = trim ? item.trim() : item;
    if (text.trim() === "") continue;
    if (seen !== null) {
      if (seen.has(text)) continue;
      seen.add(text);
    }
    list.push(text);
  }
  return list;
}
