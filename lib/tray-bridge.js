// ═══════════════════════════════════════════════════════════════════════════════
// dsh-tray-bridge / lib/tray-bridge.js —— host 半边的壳内桥配套（状态文件 + 指令队列）
//
// 职责只有两件：
//   ① 写 <DSH_HOME>/tray-bridge/shell-bridge.json（token / origin / guiUrl / hostPid），
//      供壳内 bridge 点击托盘菜单时读取（origin 每次启动都变，不能硬编码）；
//   ② 处理 POST /api/dsh-tray-bridge/tray/action：壳内 bridge 用 token 投递
//      new-session，入队后由 client 经 /poll 取走并调 uiWorkspace.startSession()。
//      「在浏览器打开 GUI」「重启」由壳内 bridge 自己完成，不经过 host。
//
// 安全：端点要求回环 + 每次启动随机的 token；token 随状态文件落用户目录（mode 0600）。
// stop() 删除状态文件；host 崩溃留下的陈旧文件由壳内 bridge 用 hostPid 判活兜底。
//
// 本模块只依赖 node: 内置模块与 ./host-util.js，不 import lib/index.js（避免循环依赖）。
// ═══════════════════════════════════════════════════════════════════════════════

import { randomBytes } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { writeJson } from "./host-util.js";
import { SHELL_STATE_FILE } from "./journal.js";

export { SHELL_STATE_FILE };

/** 托盘动作白名单（冻结）：壳内 bridge 与 action 回调共用这一份词表。 */
export const TRAY_ACTIONS = Object.freeze(["new-session"]);

const SHELL_STATE_VERSION = 1;
/** 指令队列容量：超出丢最旧（actionReset 会告知 client 重对齐）。 */
const QUEUE_CAPACITY = 50;
/** action body 上限（4KB 足够 {token, action}，挡住异常大包的读盘放大）。 */
const MAX_ACTION_BODY_BYTES = 4 * 1024;
const GUARD_ERROR = "loopback requests only";

/** 静默日志包装：缺省吞掉全部日志，日志永远不抛错主流程。 */
function normalizeLogger(logger) {
  const wrap = (level) => {
    const fn = logger === null || logger === void 0 ? void 0 : logger[level];
    if (typeof fn !== "function") return () => {};
    return (message, error) => {
      try {
        fn.call(logger, message, error === void 0 ? "" : error);
      } catch {
        /* 日志不中断主流程 */
      }
    };
  };
  return { debug: wrap("debug"), info: wrap("info"), warn: wrap("warn"), error: wrap("error") };
}

/** 极简 loopback 兜底判定（只看 remoteAddress）；接线方应传入 lib/host-util.js 的 isLoopbackRequest。 */
function defaultIsLoopback(req) {
  const address = req?.socket?.remoteAddress;
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

/**
 * 读 action body：解析后的 JSON / undefined（坏 JSON 或不可迭代 → 400）/
 * null（超过 4KB 上限 → 400 并要求关闭连接）。
 */
async function readActionBody(req) {
  if (req === null || typeof req !== "object" || typeof req[Symbol.asyncIterator] !== "function") {
    return void 0;
  }
  const chunks = [];
  let size = 0;
  let oversized = false;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_ACTION_BODY_BYTES) {
      oversized = true;
      break;
    }
    chunks.push(chunk);
  }
  if (oversized) return null;
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return void 0;
  }
}

/**
 * 指令总线：seq 单调 + 容量裁剪 + 游标读取。
 * 游标语义：seq 严格大于 after 才返回；after 越界或已被容量裁掉 → actionReset:true
 * （动作型指令迟到补发比丢一条更有害，作废游标不补发）。
 */
export function createActionBus() {
  let actionLastSeq = 0;
  const queue = [];

  function enqueue(action) {
    actionLastSeq += 1;
    queue.push({ seq: actionLastSeq, action });
    if (queue.length > QUEUE_CAPACITY) queue.splice(0, queue.length - QUEUE_CAPACITY);
  }

  function read(after) {
    const raw = Number(after);
    const cursor = Number.isInteger(raw) && raw >= 0 ? raw : 0;
    const actions = queue.filter((entry) => entry.seq > cursor);
    const oldest = queue.length > 0 ? queue[0].seq : actionLastSeq + 1;
    return { actions, actionLastSeq, actionReset: cursor > actionLastSeq || cursor < oldest - 1 };
  }

  /** 清空积压指令；seq 不回退（不再触发 actionReset）。 */
  function clear() {
    queue.length = 0;
  }

  function snapshot() {
    return [...queue];
  }

  return { enqueue, read, snapshot, clear };
}

/**
 * 造托盘桥（host 半边）。deps 均可注入（测试替身）：
 *   log          {debug,info,warn,error}（缺省静默）
 *   storageDir   状态文件目录；缺省 null = 不落盘（仅测试态，真接线必须给）
 *   getOrigin    () => string（回环 origin；缺失/抛错/空串 → start() 返回 false）
 *   getGuiUrl    () => string（已鉴权 GUI 地址；取不到时回落 origin，打开会 401）
 *   pid          缺省 process.pid
 *   randomToken  缺省 crypto randomBytes(32).toString("hex")
 *   now          缺省 Date.now
 *   isLoopback   (req) => boolean；接线方传入 host-util 的 isLoopbackRequest
 *   bus          指令总线；缺省 createActionBus() 独立实例
 *
 * 返回 {start, stop, updateGuiUrl, handleActionRequest, readActions, isRunning, _internals}。
 */
export function createTrayBridge(deps = {}) {
  const log = normalizeLogger(deps.log);
  const randomToken =
    typeof deps.randomToken === "function" ? deps.randomToken : () => randomBytes(32).toString("hex");
  const nowFn = typeof deps.now === "function" ? deps.now : Date.now;
  const storageDir = deps.storageDir === void 0 ? null : deps.storageDir;
  const hostPid = deps.pid === void 0 ? process.pid : deps.pid;
  const isLoopback = typeof deps.isLoopback === "function" ? deps.isLoopback : defaultIsLoopback;
  const bus = deps.bus === void 0 || deps.bus === null ? createActionBus() : deps.bus;

  // 生命周期：idle → running → stopped（stop 后可再次 start：换 token 重写状态）。
  let phase = "idle";
  let token = null;
  let stateFile = null;
  let stateSnapshot = null;

  function enqueueAction(action) {
    bus.enqueue(action);
  }

  function readActions(after) {
    return bus.read(after);
  }

  /** 状态文件原子写（tmp + rename），保证壳内 bridge 只会读到完整 JSON。 */
  function writeStateFile(target, payload) {
    const temp = `${target}.${process.pid}.tmp`;
    mkdirSync(storageDir, { recursive: true });
    writeFileSync(temp, JSON.stringify(payload), { mode: 0o600 });
    try {
      renameSync(temp, target);
    } catch (error) {
      try {
        rmSync(temp, { force: true });
      } catch {
        /* best-effort 清临时文件 */
      }
      throw error;
    }
  }

  function readOriginParam() {
    if (typeof deps.getOrigin !== "function") {
      log.warn("未注入 getOrigin（宿主无 webServer？）——壳内 bridge 状态不发布");
      return "";
    }
    try {
      const origin = deps.getOrigin();
      if (typeof origin === "string" && origin.length > 0) return origin;
      log.warn("getOrigin() 返回空——webServer 未就绪，壳内 bridge 状态不发布");
    } catch (error) {
      log.warn("getOrigin() 抛错——壳内 bridge 状态不发布", error);
    }
    return "";
  }

  function readGuiUrlParam(origin) {
    if (typeof deps.getGuiUrl !== "function") return origin;
    try {
      const authenticated = deps.getGuiUrl();
      if (typeof authenticated === "string" && authenticated.length > 0) return authenticated;
    } catch {
      /* 已鉴权地址取不到：回落 origin（菜单仍可点，打开是 401，可观测） */
    }
    return origin;
  }

  function start() {
    if (phase === "running") {
      log.warn("tray bridge 已在运行，拒绝重复 start（重复写会换 token）");
      return false;
    }
    const origin = readOriginParam();
    if (origin === "") return false;

    token = randomToken();
    const payload = {
      version: SHELL_STATE_VERSION,
      token,
      origin,
      guiUrl: readGuiUrlParam(origin),
      hostPid,
      updatedAt: nowFn(),
    };
    if (storageDir !== null) {
      stateFile = join(storageDir, SHELL_STATE_FILE);
      try {
        writeStateFile(stateFile, payload);
      } catch (error) {
        token = null;
        stateFile = null;
        log.warn("壳内 bridge 状态文件写入失败——托盘三项不可用", error);
        return false;
      }
    }
    stateSnapshot = payload;
    phase = "running";
    return true;
  }

  /** 幂等收尾：清空指令总线 → 删除状态文件（失败 best-effort）→ 清 token。 */
  function stop() {
    if (phase !== "running") return;
    phase = "stopped";
    bus.clear();
    const target = stateFile;
    stateFile = null;
    stateSnapshot = null;
    token = null;
    if (target !== null) {
      try {
        rmSync(target, { force: true });
      } catch (error) {
        log.warn("壳内 bridge 状态文件清理失败（best-effort）", error);
      }
    }
  }

  /** connection 晚就绪后把裸 origin 换成已鉴权 guiUrl；只重写文件，token 不变。 */
  function updateGuiUrl(nextGuiUrl) {
    if (phase !== "running" || stateSnapshot === null) return false;
    if (typeof nextGuiUrl !== "string" || nextGuiUrl.length === 0) return false;
    try {
      const parsed = new URL(nextGuiUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    } catch {
      return false;
    }
    const payload = { ...stateSnapshot, guiUrl: nextGuiUrl, updatedAt: nowFn() };
    if (stateFile !== null) {
      try {
        writeStateFile(stateFile, payload);
      } catch (error) {
        log.warn("已鉴权 guiUrl 写盘失败（保留裸 origin，菜单可点但可能 401）", error);
        return false;
      }
    }
    stateSnapshot = payload;
    return true;
  }

  /**
   * POST /api/dsh-tray-bridge/tray/action 的 handler。
   * 校验顺序：loopback（403）→ method（405）→ body（400）→ token（403）→ action（400）。
   */
  async function handleActionRequest(req, res) {
    try {
      if (!isLoopback(req)) {
        writeJson(res, 403, { error: GUARD_ERROR });
        return;
      }
      if (req.method !== "POST") {
        writeJson(res, 405, { error: "method not allowed" });
        return;
      }
      const body = await readActionBody(req);
      if (body === null) {
        // 超限分支只读了前 4KB 就断读；请求体未排空会污染 keep-alive 连接，要求关闭连接。
        writeJson(res, 400, { error: "request too large" }, { connection: "close" });
        return;
      }
      if (body === void 0) {
        writeJson(res, 400, { error: "invalid json" });
        return;
      }
      if (token === null || body === null || typeof body !== "object" || body.token !== token) {
        writeJson(res, 403, { error: "forbidden" });
        return;
      }
      if (!TRAY_ACTIONS.includes(body.action)) {
        writeJson(res, 400, { error: "unknown action" });
        return;
      }
      enqueueAction(body.action);
      writeJson(res, 200, { ok: true });
    } catch (error) {
      log.error("/tray/action 处理异常", error);
      writeJson(res, 500, { error: "internal error" });
    }
  }

  return {
    start,
    stop,
    updateGuiUrl,
    handleActionRequest,
    readActions,
    isRunning: () => phase === "running",
    _internals: {
      getToken: () => token,
      enqueueAction,
      getStateFile: () => stateFile,
      getState: () => stateSnapshot,
      getQueueSnapshot: () => bus.snapshot(),
    },
  };
}
