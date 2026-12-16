// dsh-tray-bridge / lib/web-profile-compat/semver.js —— 紧凑 semver 范围匹配（零依赖）
//
// 只实现 DSH 兼容判定用到的部分：satisfies(version, range) 对应 node-semver 的
// satisfies(version, range, { includePrerelease: true }) 的常用语义（^、~、比较符、
// x 范围、连字符范围、||、预发布版本），空/非法范围一律返回 false（与 DSH 的
// evaluatePluginCompatibility 口径一致）。

const STRICT_VERSION = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const PARTIAL_VERSION =
  /^v?(\d+|x|X|\*)(?:\.(\d+|x|X|\*))?(?:\.(\d+|x|X|\*))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

function makeVersion(major, minor, patch, prerelease = []) {
  return { major, minor, patch, prerelease };
}

export function parseVersion(text) {
  if (typeof text !== "string") return null;
  const match = STRICT_VERSION.exec(text.trim());
  if (match === null) return null;
  return makeVersion(Number(match[1]), Number(match[2]), Number(match[3]), match[4] ? match[4].split(".") : []);
}

function compareIdentifiers(left, right) {
  const leftNumeric = /^\d+$/.test(left);
  const rightNumeric = /^\d+$/.test(right);
  if (leftNumeric && rightNumeric) {
    const a = Number(left);
    const b = Number(right);
    return a === b ? 0 : a < b ? -1 : 1;
  }
  if (leftNumeric) return -1;
  if (rightNumeric) return 1;
  return left === right ? 0 : left < right ? -1 : 1;
}

export function compareVersions(left, right) {
  for (const key of ["major", "minor", "patch"]) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1;
  }
  const a = left.prerelease;
  const b = right.prerelease;
  if (a.length === 0 && b.length === 0) return 0;
  if (a.length === 0) return 1;
  if (b.length === 0) return -1;
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    if (index >= a.length) return -1;
    if (index >= b.length) return 1;
    const order = compareIdentifiers(a[index], b[index]);
    if (order !== 0) return order;
  }
  return 0;
}

function parsePartial(text) {
  const match = PARTIAL_VERSION.exec(text);
  if (match === null) return null;
  const raw = [match[1], match[2], match[3]];
  const isWild = (part) => part === undefined || part === "x" || part === "X" || part === "*";
  const wild = raw.map(isWild);
  if (wild[0]) {
    wild[1] = true;
    wild[2] = true;
  }
  if (wild[1]) wild[2] = true;
  // 预发布只属于完整的三段数字版本。
  if (match[4] !== undefined && (wild[0] || wild[1] || wild[2])) return null;
  const numbers = raw.map((part, index) => (wild[index] ? null : Number(part)));
  return {
    major: numbers[0],
    minor: numbers[1],
    patch: numbers[2],
    prerelease: match[4] === undefined ? [] : match[4].split("."),
    full: !wild[0] && !wild[1] && !wild[2],
  };
}

const gte = (bound) => (value) => compareVersions(value, bound) >= 0;
const gt = (bound) => (value) => compareVersions(value, bound) > 0;
const lte = (bound) => (value) => compareVersions(value, bound) <= 0;
const lt = (bound) => (value) => compareVersions(value, bound) < 0;
const eq = (bound) => (value) => compareVersions(value, bound) === 0;
const never = () => () => false;

function nextBoundary(major, minor) {
  return minor === null ? makeVersion(major + 1, 0, 0, ["0"]) : makeVersion(major, minor + 1, 0, ["0"]);
}

/** 单段比较符 → 谓词数组；无法解析返回 null（整段范围非法）。 */
function parseComparator(operator, text) {
  if (text === "*" || text === "x" || text === "X") {
    if (operator === "" || operator === "=" || operator === ">=" || operator === "<=" || operator === "^" || operator === "~") {
      return [];
    }
    if (operator === ">" || operator === "<") return [never()];
    return null;
  }
  const partial = parsePartial(text);
  if (partial === null) return null;
  const { major, minor, patch, prerelease, full } = partial;
  if (major === null) {
    if (operator === ">" || operator === "<") return [never()];
    return [];
  }
  const lower = makeVersion(major, minor ?? 0, patch ?? 0, prerelease);
  switch (operator) {
    case "":
    case "=": {
      if (full) return [eq(lower)];
      return [gte(makeVersion(major, minor ?? 0, 0, ["0"])), lt(nextBoundary(major, minor))];
    }
    case "^": {
      const lowerBound = full ? lower : makeVersion(major, minor ?? 0, 0, ["0"]);
      let upper;
      if (minor === null || major > 0) upper = makeVersion(major + 1, 0, 0, ["0"]);
      else if (minor > 0) upper = makeVersion(0, minor + 1, 0, ["0"]);
      else upper = patch === null ? makeVersion(0, 1, 0, ["0"]) : makeVersion(0, 0, patch + 1, ["0"]);
      return [gte(lowerBound), lt(upper)];
    }
    case "~": {
      const lowerBound = full ? lower : makeVersion(major, minor ?? 0, 0, ["0"]);
      return [gte(lowerBound), lt(nextBoundary(major, minor))];
    }
    case ">=":
      return [gte(full ? lower : makeVersion(major, minor ?? 0, patch ?? 0, ["0"]))];
    case ">": {
      if (full) return [gt(lower)];
      if (patch === null) return [gte(nextBoundary(major, minor))];
      return [never()];
    }
    case "<":
      return [lt(full ? lower : makeVersion(major, minor ?? 0, 0, ["0"]))];
    case "<=": {
      if (full) return [lte(lower)];
      if (patch === null) return [lt(nextBoundary(major, minor))];
      return [lt(makeVersion(major, minor, patch, ["0"]))];
    }
    default:
      return null;
  }
}

const HYPHEN_RANGE = /^(\S+)\s+-\s+(\S+)$/;
const OPERATOR_ONLY = /^(>=|<=|>|<|=|\^|~)$/;

function parseSet(text) {
  const hyphen = HYPHEN_RANGE.exec(text);
  if (hyphen !== null) {
    const left = parsePartial(hyphen[1]);
    const right = parsePartial(hyphen[2]);
    if (left === null || right === null) return null;
    const predicates = [];
    // node-semver 在 includePrerelease 口径下把连字符下界展开为 major.minor.patch-0（显式写了预发布则保留）；
    // 端点是通配符（* / x）时该侧不设边界。
    if (left.major !== null) {
      predicates.push(
        gte(
          makeVersion(
            left.major,
            left.minor ?? 0,
            left.patch ?? 0,
            left.full && left.prerelease.length > 0 ? left.prerelease : ["0"],
          ),
        ),
      );
    }
    if (right.major !== null) {
      if (right.full) predicates.push(lte(makeVersion(right.major, right.minor, right.patch, right.prerelease)));
      else predicates.push(lt(nextBoundary(right.major, right.minor)));
    }
    return predicates;
  }
  const rawTokens = text.split(/\s+/).filter((token) => token !== "");
  const tokens = [];
  for (let index = 0; index < rawTokens.length; index += 1) {
    const token = rawTokens[index];
    if (OPERATOR_ONLY.test(token)) {
      if (index + 1 >= rawTokens.length) return null;
      tokens.push(token + rawTokens[index + 1]);
      index += 1;
    } else {
      tokens.push(token);
    }
  }
  const predicates = [];
  for (const token of tokens) {
    let operator = "";
    let rest = token;
    for (const candidate of [">=", "<=", ">", "<", "=", "^", "~"]) {
      if (token.startsWith(candidate)) {
        operator = candidate;
        rest = token.slice(candidate.length);
        break;
      }
    }
    if (rest === "") return null;
    const parsed = parseComparator(operator, rest);
    if (parsed === null) return null;
    predicates.push(...parsed);
  }
  return predicates;
}

/**
 * 判断版本是否满足范围（includePrerelease 语义）。
 * @param {string} version 精确版本（可带预发布）
 * @param {string} range semver 范围
 * @returns {boolean}
 */
export function satisfies(version, range) {
  const parsedVersion = parseVersion(version);
  if (parsedVersion === null) return false;
  if (typeof range !== "string") return false;
  const trimmed = range.trim();
  if (trimmed === "") return false;
  for (const rawSet of trimmed.split("||")) {
    const set = rawSet.trim();
    // node-semver 把空比较集（如 "||"、"0.3.0 || "）当作 "*"（OR 上恒真）。
    if (set === "") return true;
    const predicates = parseSet(set);
    if (predicates === null) return false;
    if (predicates.every((predicate) => predicate(parsedVersion))) return true;
  }
  return false;
}
