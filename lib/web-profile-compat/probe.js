// dsh-tray-bridge / lib/web-profile-compat/probe.js —— 启动探测日志解析（纯函数）
//
// 只从真实 web 宿主启动输出（stdout+stderr）里识别 DSH 明确点名的 bundle 加载失败：
//   · `skipping profile bundle "<pkg>": <reason>`（DSH app-boot reportSkippedBundles）
//   · `cannot resolve profile bundle "<pkg>" ...`（resolveBundleDir 失败）
// 不解析其他错误；端口占用/超时/启动崩溃等基础设施错误由调用方判定，不隔离任何插件。

function unescapeJsonString(raw) {
  try {
    const value = JSON.parse(`"${raw}"`);
    return typeof value === "string" ? value : raw;
  } catch {
    return raw;
  }
}

/**
 * 提取日志里明确点名的失败 bundle 包名（按出现顺序去重）。
 * @param {string} logText
 * @returns {string[]}
 */
export function parseBootLogFailures(logText) {
  const text = typeof logText === "string" ? logText : "";
  const names = [];
  const seen = new Set();
  const patterns = [
    /skipping profile bundle\s+"((?:[^"\\]|\\.)*)"/g,
    /cannot resolve profile bundle\s+"((?:[^"\\]|\\.)*)"/g,
  ];
  const matches = [];
  for (const pattern of patterns) {
    let match;
    while ((match = pattern.exec(text)) !== null) {
      matches.push({ index: match.index, raw: match[1] });
    }
  }
  matches.sort((left, right) => left.index - right.index);
  for (const { raw } of matches) {
    const name = unescapeJsonString(raw);
    if (typeof name !== "string" || name.trim() === "" || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names;
}

/**
 * 日志尾部（丢弃入口 URL 的 token 查询值，避免跑进错误详情/日志）。
 * @param {string} text
 * @param {number} maxChars
 */
export function redactProbeTail(text, maxChars = 1200) {
  const redacted = String(text ?? "").replace(/([?&](?:token|access_token)=)[^&\s]+/gi, "$1***");
  return redacted.length > maxChars ? redacted.slice(-maxChars) : redacted;
}
