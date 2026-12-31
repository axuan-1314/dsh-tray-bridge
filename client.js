// dsh-tray-bridge / client.js —— 插件页三插槽（引导弹窗 / 状态徽章 / 详情区块）+ 网页版设置页 + 新建会话轮询
//
// window.__ModuleLoader__.load 的 lazy factory；require("react") 由宿主模块表提供。
// apply 时起一个 1s 的 /poll 循环消费 host 的 new-session 指令（托盘点击 →
// uiWorkspace.startSession），与页面是否打开无关。
// 桌面端不注册 settings.section（设置导航里没有独立「托盘桥」页）：入口统一收在插件页
// （开启引导弹窗 + 详情页徽章/区块）；只有 web profile 才注册「托盘桥」设置页，用于查看
// 按需网页版服务状态并「退出网页版服务」。

window.__ModuleLoader__.load({
  id: "dsh-tray-bridge",
  factory(require) {
    const React = require("react");
    const h = React.createElement;
    const API_BASE = "/api/dsh-tray-bridge";
    const POLL_INTERVAL_MS = 1000;
    const STATE_REFRESH_MS = 2000;
    const FETCH_TIMEOUT_MS = 5000;
    const POLL_TIMEOUT_MS = 5000;
    // 网页版插件兼容 apply/recover 会运行官方 install 并启动一次临时宿主探测，给足 5 分钟。
    const WEB_COMPAT_ACTION_TIMEOUT_MS = 300000;

    const runtime = { uiWorkspace: null, warned: new Set() };

    function isRecord(value) {
      return value !== null && typeof value === "object" && !Array.isArray(value);
    }

    function describeError(error) {
      if (error === null || error === void 0) return "未知错误";
      if (typeof error === "string") return error;
      if (typeof error.message === "string" && error.message.length > 0) return error.message;
      return String(error);
    }

    function logWarn(message) {
      try {
        console.warn("[dsh-tray-bridge] " + message);
      } catch {
        /* ignore */
      }
    }

    function warnOnce(key, message) {
      if (runtime.warned.has(key)) return;
      runtime.warned.add(key);
      logWarn(message);
    }

    function resolveUiWorkspace(ctx) {
      try {
        if (ctx !== null && typeof ctx === "object" && typeof ctx.get === "function") {
          const ui = ctx.get("uiWorkspace");
          if (ui !== null && ui !== void 0) return ui;
        }
      } catch {
        /* 走属性兜底 */
      }
      try {
        if (ctx !== null && typeof ctx === "object") {
          const ui = ctx.uiWorkspace;
          if (ui !== null && ui !== void 0) return ui;
        }
      } catch {
        /* ignore */
      }
      return null;
    }

    async function fetchJson(path, init, timeoutMs = FETCH_TIMEOUT_MS) {
      if (typeof fetch !== "function") throw new Error("宿主无 fetch");
      let requestInit = init;
      if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function" && !init?.signal) {
        requestInit = { ...(init ?? {}), signal: AbortSignal.timeout(timeoutMs) };
      }
      let res;
      try {
        res = await fetch(path, requestInit);
      } catch (error) {
        throw new Error("网络不可达：" + describeError(error));
      }
      let body = null;
      try {
        body = await res.json();
      } catch {
        body = null;
      }
      return { status: res.status, ok: res.ok, body };
    }

    function webCompatErrorText(res) {
      const body = isRecord(res?.body) ? res.body : null;
      if (body !== null && typeof body.message === "string" && body.message.length > 0) return body.message;
      if (body !== null && typeof body.error === "string" && body.error.length > 0) return body.error;
      return "请求失败或响应异常（HTTP " + String(res?.status ?? "?") + "）";
    }

    function webCompatCounts(plan) {
      const counts = { include: 0, probe: 0, skip: 0, needsExemption: 0 };
      if (isRecord(plan) && Array.isArray(plan.decisions)) {
        for (const decision of plan.decisions) {
          if (!isRecord(decision)) continue;
          if (decision.action === "include") counts.include += 1;
          else if (decision.action === "probe") counts.probe += 1;
          else if (decision.action === "skip") counts.skip += 1;
          else if (decision.action === "needs-exemption") counts.needsExemption += 1;
        }
      }
      return counts;
    }

    function webCompatVisibleDecisions(plan) {
      if (!isRecord(plan) || !Array.isArray(plan.decisions)) return [];
      return plan.decisions.filter(
        (decision) =>
          isRecord(decision) &&
          decision.reason !== "web-template" &&
          decision.reason !== "required-by-web-service",
      );
    }

    function webCompatDecisionLine(decision) {
      if (!isRecord(decision)) return "";
      let line = "[" + String(decision.action ?? "?") + "] " + String(decision.name ?? "?");
      if (typeof decision.version === "string" && decision.version.length > 0) line += " v" + decision.version;
      if (typeof decision.message === "string" && decision.message.length > 0) line += " — " + decision.message;
      return line;
    }

    function executeAction(action) {
      if (action !== "new-session") {
        warnOnce("unknown-action-" + String(action), "未知托盘指令（忽略）：" + String(action));
        return;
      }
      const ui = runtime.uiWorkspace;
      if (ui === null || typeof ui?.startSession !== "function") {
        warnOnce("uiworkspace-unavailable", "宿主未注入 uiWorkspace，托盘「新建会话」已忽略");
        return;
      }
      try {
        ui.startSession(void 0);
      } catch (error) {
        logWarn("托盘「新建会话」执行失败：" + describeError(error));
      }
    }

    /**
     * 托盘指令轮询引擎（可注入 fetch/setInterval，纯逻辑无 React）。
     * 第一次响应只对齐游标（bootstrap，不补发历史指令）；actionReset 重对齐；
     * 之后逐条推进游标并执行 new-session。
     */
    function createActionPoller(options = {}) {
      const timerFn = typeof options.setInterval === "function" ? options.setInterval : setInterval;
      const clearFn = typeof options.clearInterval === "function" ? options.clearInterval : clearInterval;
      const doFetch = typeof options.fetch === "function" ? options.fetch : fetch;
      const onAction = typeof options.onAction === "function" ? options.onAction : executeAction;
      const intervalMs = Number(options.intervalMs) > 0 ? Number(options.intervalMs) : POLL_INTERVAL_MS;
      const fetchTimeoutMs = Number(options.fetchTimeoutMs) > 0 ? Number(options.fetchTimeoutMs) : POLL_TIMEOUT_MS;

      const state = { cursor: 0, bootstrapped: false, inFlight: false, stopped: false, timer: null };
      let run;

      async function tick() {
        if (state.inFlight || state.stopped) return;
        state.inFlight = true;
        try {
          const bootstrapQuery = state.bootstrapped ? "" : "&bootstrap=1";
          const requestInit = { cache: "no-store" };
          if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
            requestInit.signal = AbortSignal.timeout(fetchTimeoutMs);
          }
          const res = await doFetch(
            API_BASE + "/poll?afterAction=" + encodeURIComponent(String(state.cursor)) + bootstrapQuery,
            requestInit,
          );
          if (state.stopped) return;
          if (res === null || typeof res !== "object") return;
          if (res.ok !== true) return;
          let body = null;
          try {
            body = await res.json();
          } catch {
            return;
          }
          if (state.stopped || !isRecord(body)) return;
          let last = Number(body.actionLastSeq);
          if (!Number.isInteger(last) || last < 0) last = 0;
          if (!state.bootstrapped) {
            state.bootstrapped = true;
            // 优先对齐服务端已交付游标 deliveredSeq（避免跳过已入队未交付指令）；旧宿主无此字段时回退 actionLastSeq。
            const delivered = body.deliveredSeq;
            const target = Number.isInteger(delivered) && delivered >= 0 ? delivered : last;
            if (target > state.cursor) state.cursor = target;
            return;
          }
          if (body.actionReset === true) {
            state.cursor = last;
            return;
          }
          if (!Array.isArray(body.actions)) return;
          for (const entry of body.actions) {
            if (!isRecord(entry)) continue;
            const seq = Number(entry.seq);
            if (!Number.isInteger(seq) || seq <= state.cursor) continue;
            state.cursor = seq;
            if (typeof entry.action === "string" && entry.action.length > 0) {
              try {
                onAction(entry.action);
              } catch (error) {
                logWarn("托盘指令执行异常：" + describeError(error));
              }
            }
          }
        } catch {
          /* 网络/解析失败：下一拍再试，不打断轮询 */
        } finally {
          state.inFlight = false;
        }
      }

      run = () => setInterval(() => void tick(), intervalMs);

      return {
        start() {
          if (state.timer !== null || state.stopped) return;
          state.timer = run();
          void tick();
        },
        stop() {
          state.stopped = true;
          if (state.timer !== null) clearFn(state.timer);
          state.timer = null;
        },
        snapshot() {
          return { cursor: state.cursor, bootstrapped: state.bootstrapped, stopped: state.stopped };
        },
        _tick: tick,
      };
    }

    const CSS_TEXT = [
      ".dtb-root{display:flex;flex-direction:column;gap:14px;max-width:760px;min-width:0;color:var(--dsw-alias-label-primary,#17171a)}",
      ".dtb-head{display:flex;flex-direction:column;gap:4px}",
      ".dtb-titleRow{display:flex;align-items:center;gap:10px;flex-wrap:wrap}",
      ".dtb-title{font-size:20px;font-weight:600;letter-spacing:-.01em;margin:0}",
      ".dtb-badge{display:inline-flex;align-items:center;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.28));border-radius:999px;padding:2px 9px;font-size:11.5px;line-height:1.5;color:var(--dsw-alias-label-secondary,#525252)}",
      ".dtb-badgeOn{color:var(--dsw-alias-state-business-primary,#2563eb);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2563eb) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2563eb) 8%,transparent)}",
      ".dtb-badgeBusy{color:var(--dsw-alias-state-business-primary,#2563eb)}",
      ".dtb-badgeWarn{color:var(--dsw-alias-state-warning-primary,#b45309);border-color:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#b45309) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#b45309) 8%,transparent)}",
      ".dtb-sub{font-size:12.5px;line-height:1.65;color:var(--dsw-alias-label-secondary,#525252);margin:0}",
      ".dtb-card{display:flex;flex-direction:column;gap:11px;padding:14px 15px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.28));border-radius:12px;background:var(--dsw-alias-bg-layer-1,transparent)}",
      ".dtb-state{font-size:13.5px;line-height:1.7;margin:0}",
      ".dtb-note{font-size:12px;line-height:1.65;color:var(--dsw-alias-label-tertiary,#6f6f6b);margin:0}",
      ".dtb-list{margin:0;padding-left:20px;font-size:12.5px;line-height:1.8}",
      ".dtb-actions{display:flex;align-items:center;gap:9px;flex-wrap:wrap}",
      ".dtb-btn{border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.28));background:transparent;border-radius:8px;padding:6px 12px;font-family:inherit;font-size:12.5px;color:var(--dsw-alias-label-secondary,#525252);cursor:pointer}",
      ".dtb-btn:hover:not(:disabled){color:var(--dsw-alias-label-primary,#17171a);border-color:var(--dsw-alias-border-l4,rgba(128,128,128,.45))}",
      ".dtb-btn:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#2563eb);outline-offset:2px}",
      ".dtb-btn:disabled{opacity:.5;cursor:default}",
      ".dtb-primary{color:var(--dsw-alias-label-primary,#17171a);border-color:var(--dsw-alias-border-l4,rgba(128,128,128,.45));font-weight:500}",
      ".dtb-warn{padding:10px 12px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-business-primary,#2563eb) 28%,transparent);border-radius:9px;background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2563eb) 7%,transparent);font-size:12.5px;line-height:1.65}",
      ".dtb-error{padding:10px 12px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary,#d33333) 28%,transparent);border-radius:9px;background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#d33333) 7%,transparent);font-size:12.5px;line-height:1.65;color:var(--dsw-alias-state-error-primary,#d33333)}",
      ".dtb-meta{font-size:11.5px;line-height:1.7;color:var(--dsw-alias-label-tertiary,#6f6f6b);overflow-wrap:anywhere}",
      ".dtb-modalBackdrop{position:fixed;inset:0;z-index:1000;display:flex;align-items:center;justify-content:center;padding:24px;background:rgba(0,0,0,.45)}",
      ".dtb-modal{width:min(460px,100%);max-width:100%;box-sizing:border-box;padding:18px;border-radius:14px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.28));background:var(--dsw-alias-bg-layer-1,#fff);box-shadow:0 12px 40px rgba(0,0,0,.28);display:flex;flex-direction:column;gap:12px;color:var(--dsw-alias-label-primary,#17171a)}",
      ".dtb-modalTitle{font-size:16px;font-weight:600;margin:0}",
      ".dtb-modalBody{font-size:13px;line-height:1.7;margin:0}",
      ".dtb-modalActions{display:flex;justify-content:flex-end;gap:9px;flex-wrap:wrap;margin-top:4px}",
    ].join("");

    // ── 纯数据 / 文案 / 状态迁移 ────────────────────────────────────────────────
    function webBadgeFor(snap) {
      if (snap?.status === "stopping") return { text: "正在退出…", cls: "dtb-badge dtb-badgeBusy" };
      return { text: "运行中", cls: "dtb-badge dtb-badgeOn" };
    }

    function statusBody(snap) {
      if (snap.status === "stopping") {
        return "正在退出网页版服务，本页面连接将断开。";
      }
      if (snap.mode === "web") {
        return webServiceStatusText(snap);
      }
      if (snap.status === "active") {
        return "已启用。官方托盘现在多了三项：新建会话、在浏览器打开 GUI、重启 DeepSeek Harness。";
      }
      if (snap.status === "pending") {
        return "正在启用：DSH 会退出，安装托盘桥后自动重新打开。请稍候…";
      }
      if (snap.status === "outdated") {
        return outdatedReason(snap);
      }
      if (snap.status === "unrecognized") {
        return "找不到 DSH 桌面版的安装目录。请确认是在官方 Windows 桌面版里使用本插件。";
      }
      if (snap.status === "failed") {
        return "未启用。上次启用没有完成" + (snap.message ? "：" + snap.message : "。可以重新尝试。");
      }
      return "未启用。点击下面的按钮后，DSH 会退出、安装托盘桥、再自动打开。";
    }

    /** outdated 的说明：优先用宿主 installDetail（CLI 补丁缺失、片段不可识别等精确原因）；否则区分「版本升级」与「同版本内容不一致」。 */
    function outdatedReason(snap) {
      if (typeof snap?.installDetail === "string" && snap.installDetail.trim() !== "") {
        return snap.installDetail;
      }
      const installed = typeof snap?.installedVersion === "string" && snap.installedVersion.length > 0 ? snap.installedVersion : null;
      const current = typeof snap?.version === "string" && snap.version.length > 0 ? snap.version : null;
      if (installed !== null && current !== null && installed === current) {
        return "版本号同为 " + current + "，但安装副本与当前源码内容不一致（源码改动后没有升版本号）。重新启用后才会用上新版托盘桥。";
      }
      if (installed !== null && current !== null) {
        return "已安装副本是 " + installed + "，当前插件是 " + current + "。重新启用后才会用上新版托盘桥。";
      }
      return "插件更新过，安装副本与当前版本不一致。重新启用后才会用上新版托盘桥。";
    }

    function isTrayBridgeSubject(subject) {
      if (!isRecord(subject)) return false;
      if (subject.kind !== "bundle" && subject.kind !== "row") return false;
      return isRecord(subject.pkg) && subject.pkg.name === "dsh-tray-bridge";
    }

    /** 仅 web profile 宿主返回 mode === "web"（桌面端 /state 没有 mode 字段）。 */
    function isWebModeState(snap) {
      return isRecord(snap) && snap.mode === "web";
    }

    /** 桌面端插槽（引导弹窗 / 详情徽章 / 详情区块）在 web profile 下不渲染。 */
    function shouldHideDesktopSlots(snap) {
      return isWebModeState(snap);
    }

    function webIdleSeconds(snap) {
      const ms = Number(snap?.idleGraceMs);
      return Math.max(1, Math.round((Number.isFinite(ms) && ms > 0 ? ms : 60_000) / 1000));
    }

    function webServiceStatusText(snap) {
      if (snap?.autoExitWhenPageClosed === true) {
        return "网页版服务正在运行（按需启动，独立于桌面版）。所有页面关闭且无活跃任务约 " + String(webIdleSeconds(snap)) + " 秒后会自动退出；不再需要时请点击下方按钮退出。";
      }
      return "网页版服务正在运行（按需启动，独立于桌面版）。关闭浏览器标签不会自动停止服务；不再需要时请点击下方按钮退出。";
    }

    function webServiceSubtitle(snap) {
      if (snap?.autoExitWhenPageClosed === true) {
        return "网页版 DSH 按需运行：从桌面托盘「在浏览器打开 GUI」启动；已开启页面关闭后自动退出（所有页面关闭且无活跃任务约 " + String(webIdleSeconds(snap)) + " 秒后退出）。桌面版退出后网页版仍可用。";
      }
      return "网页版 DSH 按需运行：从桌面托盘「在浏览器打开 GUI」启动；关闭页面不会自动停止（DSH 宿主可能仍在执行任务）。桌面版退出后网页版仍可用。";
    }

    function detailBadgeFor(snap) {
      const status = snap?.status;
      if (status === "active") return { text: "壳内桥已启用", cls: "dtb-badge dtb-badgeOn" };
      if (status === "pending") return { text: "正在启用…", cls: "dtb-badge dtb-badgeBusy" };
      if (status === "outdated") return { text: "需要重新启用", cls: "dtb-badge dtb-badgeWarn" };
      if (status === "failed") return { text: "上次启用失败", cls: "dtb-badge dtb-badgeWarn" };
      if (status === "unrecognized") return { text: "找不到安装", cls: "dtb-badge" };
      return { text: "壳内桥未启用", cls: "dtb-badge dtb-badgeWarn" };
    }

    function enableLabelFor(snap) {
      return snap?.status === "outdated" || snap?.status === "failed"
        ? "重新启用托盘桥并重启 DSH"
        : "启用托盘桥并重启 DSH";
    }

    function activationCopyFor(snap) {
      const status = snap?.status;
      if (status === "pending") {
        return { title: "正在启用托盘桥…", body: "DSH 会退出、安装托盘桥、再自动打开。请稍候…", actionLabel: null };
      }
      if (status === "outdated") {
        return {
          title: "托盘桥需要重新启用",
          body: outdatedReason(snap),
          actionLabel: "重新启用托盘桥并重启 DSH",
        };
      }
      if (status === "failed") {
        const detail = typeof snap?.message === "string" && snap.message.length > 0 ? "：" + snap.message + "。" : "。";
        return {
          title: "上次启用托盘桥没有完成",
          body: "未启用。上次启用没有完成" + detail + "可以再试一次。",
          actionLabel: "重新启用托盘桥并重启 DSH",
        };
      }
      if (status === "unrecognized") {
        return {
          title: "找不到 DSH 桌面版安装目录",
          body: "找不到 DSH 桌面版的安装目录。请确认是在官方 Windows 桌面版里使用本插件。",
          actionLabel: null,
        };
      }
      return {
        title: "托盘桥还需要启用壳内桥",
        body: "托盘桥插件已启用，但壳内桥还没装进 DSH（DSH 更新后需要重新启用一次）。点击下方按钮会立即重启 DSH 并恢复托盘三项。",
        actionLabel: "启用托盘桥并重启 DSH",
      };
    }

    const CONFIRM_FALLBACK_ENABLE = "还有活跃任务，重启会中断它们。";
    const CONFIRM_FALLBACK_SHUTDOWN = "还有活跃任务，退出会中断它们。";

    /** 归一化 /enable 与 /web/shutdown 的响应；组件只按 kind 分支。 */
    function interpretActionResponse(res, confirmFallback = "还有活跃任务，继续会中断它们。") {
      if (!isRecord(res)) return { kind: "error", message: "未知响应" };
      if (res.status === 409 && isRecord(res.body) && res.body.reason === "active-work") {
        const message = typeof res.body.message === "string" && res.body.message.length > 0 ? res.body.message : confirmFallback;
        return { kind: "confirm", message, activeWork: Number(res.body.activeWork) || 0 };
      }
      if (!res.ok || !isRecord(res.body) || res.body.ok !== true) {
        const detail =
          isRecord(res.body) && typeof res.body.message === "string" && res.body.message.length > 0
            ? res.body.message
            : "HTTP " + String(res.status);
        return { kind: "error", message: detail };
      }
      return { kind: "ok", body: res.body };
    }

    function markEnablePending(snap, message) {
      return snap === null
        ? snap
        : { ...snap, status: "pending", pending: true, canEnable: false, message: message ?? null };
    }

    function markWebStopping(snap) {
      return snap === null ? snap : { ...snap, status: "stopping" };
    }

    /** 二次确认区显示时隐藏主操作按钮，避免两个主按钮并排造成误点。 */
    function primaryActionVisible(control, canEnable) {
      return control?.confirm === null && canEnable === true;
    }

    // ── 共享状态 store：插件页徽章与区块共用同一次 /state 轮询与同一份快照 ─────────
    function createBridgeStore(options = {}) {
      const pollMs = Number(options.pollMs) > 0 ? Number(options.pollMs) : STATE_REFRESH_MS;
      const doFetch = typeof options.fetch === "function" ? options.fetch : fetchJson;
      const setTimer = typeof options.setInterval === "function" ? options.setInterval : setInterval;
      const clearTimer = typeof options.clearInterval === "function" ? options.clearInterval : clearInterval;

      const listeners = new Set();
      let snap = null;
      let epoch = 0;
      let loadError = "";
      let viewSnapshot = { snap: null, loadError: "" };
      let timer = null;
      let inFlight = false;

      function publish() {
        viewSnapshot = { snap, loadError };
        for (const listener of [...listeners]) {
          try {
            listener();
          } catch {
            /* 单个订阅者异常不影响其它订阅者 */
          }
        }
      }

      function setSnap(next) {
        const resolved = typeof next === "function" ? next(snap) : next;
        if (resolved === snap) return;
        snap = resolved;
        epoch += 1;
        if (snap !== null && snap.status === "stopping") loadError = "";
        publish();
      }

      async function refresh() {
        if (inFlight) return;
        inFlight = true;
        const startedEpoch = epoch;
        try {
          const res = await doFetch(API_BASE + "/state", { cache: "no-store" });
          // 已确认停服：宿主退出过程中的旧状态或连接失败都不应把界面打回“运行中”/报红。
          if (snap !== null && snap.status === "stopping") return;
          // 在途请求发出后本地状态已变化（如启用/退出确认）：丢弃旧快照，避免覆盖本地 pending。
          if (epoch !== startedEpoch) return;
          if (res.ok && isRecord(res.body)) {
            snap = res.body;
            epoch += 1;
            loadError = "";
            publish();
            return;
          }
          const message = "读取托盘桥状态失败（HTTP " + String(res.status) + "）";
          if (loadError !== message) {
            loadError = message;
            publish();
          }
        } catch (error) {
          if (snap !== null && snap.status === "stopping") return;
          if (epoch !== startedEpoch) return;
          const message = "读取托盘桥状态失败：" + describeError(error);
          if (loadError !== message) {
            loadError = message;
            publish();
          }
        } finally {
          inFlight = false;
        }
      }

      function subscribe(listener) {
        listeners.add(listener);
        if (listeners.size === 1) {
          void refresh();
          timer = setTimer(() => void refresh(), pollMs);
        }
        return () => {
          listeners.delete(listener);
          if (listeners.size === 0 && timer !== null) {
            clearTimer(timer);
            timer = null;
          }
        };
      }

      return { view: () => viewSnapshot, subscribe, refresh, setSnap };
    }

    let sharedStore = null;
    function getBridgeStore() {
      if (sharedStore === null) sharedStore = createBridgeStore({});
      return sharedStore;
    }

    // ── React hooks ─────────────────────────────────────────────────────────────
    function useBridgeState(options = {}) {
      const enabled = options.enabled !== false;
      const store = getBridgeStore();
      const [view, setView] = React.useState(() => store.view());
      const [busy, setBusy] = React.useState(false);
      const [actionError, setActionError] = React.useState("");
      const [confirm, setConfirm] = React.useState(null);
      const aliveRef = React.useRef(true);

      React.useEffect(() => {
        aliveRef.current = true;
        return () => {
          aliveRef.current = false;
        };
      }, []);

      React.useEffect(() => {
        if (!enabled) return undefined;
        const sync = () => setView(store.view());
        sync();
        return store.subscribe(sync);
      }, [enabled, store]);

      const requestAction = React.useCallback(
        async (action, force) => {
          const shutdown = action === "shutdown";
          setBusy(true);
          setActionError("");
          setConfirm(null);
          try {
            const res = await fetchJson(API_BASE + (shutdown ? "/web/shutdown" : "/enable"), {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ force: force === true }),
            });
            if (!aliveRef.current) return;
            const outcome = interpretActionResponse(
              res,
              shutdown ? CONFIRM_FALLBACK_SHUTDOWN : CONFIRM_FALLBACK_ENABLE,
            );
            if (outcome.kind === "confirm") {
              setConfirm({ action, message: outcome.message, activeWork: outcome.activeWork });
              return;
            }
            if (outcome.kind === "error") {
              setActionError(outcome.message);
              return;
            }
            if (shutdown) {
              store.setSnap((previous) => markWebStopping(previous));
              return;
            }
            if (outcome.body.already === true) {
              await store.refresh();
              return;
            }
            store.setSnap((previous) => markEnablePending(previous, outcome.body.message ?? null));
          } catch (error) {
            if (!aliveRef.current) return;
            const suffix = shutdown ? "" : "。DSH 可能正在重启，请稍候再试。";
            setActionError("请求失败：" + describeError(error) + suffix);
          } finally {
            if (aliveRef.current) setBusy(false);
          }
        },
        [store],
      );

      const enable = React.useCallback((force) => requestAction("enable", force), [requestAction]);
      const shutdownWeb = React.useCallback((force) => requestAction("shutdown", force), [requestAction]);
      const forceConfirm = React.useCallback(() => {
        const action = confirm?.action === "shutdown" ? "shutdown" : "enable";
        return requestAction(action, true);
      }, [confirm, requestAction]);

      return {
        snap: view.snap,
        loadError: view.loadError,
        actionError,
        busy,
        confirm,
        setConfirm,
        enable,
        shutdownWeb,
        force: forceConfirm,
        refresh: store.refresh,
      };
    }

    // ── 小组件 ──────────────────────────────────────────────────────────────────
    function StyleTag() {
      return h("style", { "data-plugin-css": "dsh-tray-bridge/client.css" }, CSS_TEXT);
    }

    function ConfirmPrompt(props) {
      return h("div", { className: "dtb-warn", role: "alert" },
        h("div", null, props.message),
        h("div", { className: "dtb-actions", style: { marginTop: "8px" } },
          h("button", {
            type: "button",
            className: "dtb-btn" + (props.primary ? " dtb-primary" : ""),
            disabled: props.busy,
            onClick: props.onForce,
            ...(props.forceAttrs ?? {}),
          }, props.forceLabel),
          h("button", { type: "button", className: "dtb-btn", disabled: props.busy, onClick: props.onCancel }, "取消"),
        ),
      );
    }

    /**
     * 插件详情页的「网页版插件兼容」区块：显式触发才读计划（只读），
     * 应用/恢复走 host 的 web-compat 路由（懒加载可选模块，不在核心启动路径）。
     */
    function WebCompatSection() {
      const [plan, setPlan] = React.useState(null);
      const [error, setError] = React.useState("");
      const [notice, setNotice] = React.useState("");
      const [busy, setBusy] = React.useState("");
      const [stopOffer, setStopOffer] = React.useState(false);
      const aliveRef = React.useRef(true);
      React.useEffect(() => {
        aliveRef.current = true;
        return () => {
          aliveRef.current = false;
        };
      }, []);

      const loadPlan = React.useCallback(async () => {
        setBusy("plan");
        setError("");
        setStopOffer(false);
        try {
          const res = await fetchJson(API_BASE + "/web-compat/plan", { cache: "no-store" });
          if (!aliveRef.current) return;
          if (!res.ok || !isRecord(res.body)) {
            setError("读取计划失败：" + webCompatErrorText(res));
            return;
          }
          setPlan(res.body);
        } catch (error) {
          if (aliveRef.current) setError("读取计划失败：" + describeError(error));
        } finally {
          if (aliveRef.current) setBusy("");
        }
      }, []);

      const runAction = React.useCallback(async (action, options) => {
        const stopService = options?.stopService === true;
        setBusy(stopService ? "apply-stop" : action);
        setError("");
        setNotice("");
        // 「停止网页版服务并应用」是对已出现提示区的跟进操作，执行期间保留提示区以显示忙碌态。
        if (!stopService) setStopOffer(false);
        try {
          const res = await fetchJson(
            API_BASE + "/web-compat/" + action,
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: stopService ? JSON.stringify({ stopService: true }) : "{}",
            },
            WEB_COMPAT_ACTION_TIMEOUT_MS,
          );
          if (!aliveRef.current) return;
          if (!res.ok || !isRecord(res.body) || res.body.ok !== true) {
            setError(webCompatErrorText(res));
            setStopOffer(
              action === "apply" &&
                res.status === 409 &&
                isRecord(res.body) &&
                res.body.code === "web-service-running",
            );
            return;
          }
          setStopOffer(false);
          const body = res.body;
          if (action === "apply") {
            const quarantined = Array.isArray(body.quarantined)
              ? body.quarantined.filter((name) => typeof name === "string")
              : [];
            let message = body.changed === true ? "已应用到网页版 profile" : "已对齐，无需变更";
            if (quarantined.length > 0) message += "；已隔离：" + quarantined.join("、");
            setNotice(message);
          } else {
            setNotice(
              body.recovered === true
                ? "已恢复上次失败的事务并完成官方 install 对齐"
                : typeof body.message === "string" && body.message.length > 0
                  ? body.message
                  : "没有待恢复的事务",
            );
          }
        } catch (error) {
          if (aliveRef.current) {
            setError(
              (action === "apply" ? "应用" : "恢复") +
                "请求失败：" +
                describeError(error) +
                "（若为超时，宿主可能仍在后台执行，请稍后点「查看计划」确认）",
            );
          }
          return;
        } finally {
          if (aliveRef.current) setBusy("");
        }
        // 操作成功后刷新计划（只读）。
        try {
          const res = await fetchJson(API_BASE + "/web-compat/plan", { cache: "no-store" });
          if (aliveRef.current && res.ok && isRecord(res.body)) setPlan(res.body);
        } catch {
          /* 刷新失败不影响已显示的操作结果 */
        }
      }, []);

      const decisions = webCompatVisibleDecisions(plan);
      const counts = webCompatCounts(plan);
      const exemptions = isRecord(plan) && Array.isArray(plan.pendingExemptions) ? plan.pendingExemptions : [];
      const warnings = isRecord(plan) && Array.isArray(plan.warnings) ? plan.warnings : [];

      return h("div", { className: "dtb-card", "data-dtb-web-compat": "1" },
        h("div", { className: "dtb-titleRow" },
          h("h3", { className: "dtb-title" }, "网页版插件兼容"),
          h("span", { className: "dtb-note" }, "通用规则 · 插件自声明 · 用户策略"),
        ),
        h("p", { className: "dtb-note" },
          "按通用规则把桌面插件带入网页版（不写死插件清单）。apply 会运行官方 dsh plugin --profile web install，并在临时端口启动真实 web 宿主探测：未知插件默认 trial，启动日志明确点名失败才会隔离。不改用户 cordis.patch.yml，也不改第三方插件。",
        ),
        h("div", { className: "dtb-actions" },
          h("button", {
            type: "button",
            className: "dtb-btn",
            "data-dtb-web-compat-plan": "1",
            disabled: busy !== "",
            onClick: () => void loadPlan(),
          }, busy === "plan" ? "正在读取…" : "查看计划"),
          h("button", {
            type: "button",
            className: "dtb-btn dtb-primary",
            "data-dtb-web-compat-apply": "1",
            disabled: busy !== "",
            onClick: () => void runAction("apply"),
          }, busy === "apply" ? "正在应用并探测…" : "应用到网页版"),
          h("button", {
            type: "button",
            className: "dtb-btn",
            "data-dtb-web-compat-recover": "1",
            disabled: busy !== "",
            onClick: () => void runAction("recover"),
          }, busy === "recover" ? "正在恢复…" : "恢复上次失败"),
        ),
        error !== "" ? h("div", { className: "dtb-error", role: "alert", "data-dtb-web-compat-error": "1" }, error) : null,
        stopOffer
          ? h("div", { className: "dtb-warn", role: "status", "data-dtb-web-compat-stop-offer": "1" },
              h("div", null, "可以停止网页版服务后应用（只停网页端，不影响桌面版）。"),
              h("div", { className: "dtb-actions", style: { marginTop: "8px" } },
                h("button", {
                  type: "button",
                  className: "dtb-btn dtb-primary",
                  "data-dtb-web-compat-stop-apply": "1",
                  disabled: busy !== "",
                  onClick: () => void runAction("apply", { stopService: true }),
                }, busy === "apply-stop" ? "正在停止并应用…" : "停止网页版服务并应用"),
                h("button", {
                  type: "button",
                  className: "dtb-btn",
                  "data-dtb-web-compat-stop-cancel": "1",
                  disabled: busy !== "",
                  onClick: () => setStopOffer(false),
                }, "取消"),
              ),
            )
          : null,
        notice !== "" ? h("p", { className: "dtb-state", "aria-live": "polite", "data-dtb-web-compat-notice": "1" }, notice) : null,
        plan !== null
          ? h("div", { "data-dtb-web-compat-result": "1" },
              h("p", { className: "dtb-sub" },
                "DSH " + String(plan.runtimeVersion ?? "?") + " · " + (plan.hasChanges === true ? "有变更" : "已对齐") +
                " · include " + String(counts.include) + " · probe " + String(counts.probe) + " · skip " + String(counts.skip) +
                (counts.needsExemption > 0 ? " · 需授权 " + String(counts.needsExemption) : ""),
              ),
              decisions.length > 0
                ? h("ul", { className: "dtb-list", "data-dtb-web-compat-decisions": "1" },
                    decisions.map((decision, index) =>
                      h("li", {
                        key: String(decision.name ?? index) + ":" + String(index),
                        "data-dtb-decision": String(decision.action ?? "?"),
                      }, webCompatDecisionLine(decision)),
                    ),
                  )
                : h("p", { className: "dtb-note" }, "没有需要带入或跳过的桌面插件（模板 bundle 已固定包含）。"),
              exemptions.length > 0
                ? h("div", { className: "dtb-warn", role: "status", "data-dtb-web-compat-exemptions": "1" },
                    "需在网页版 profile 显式授权：" +
                    exemptions.map((item) => (isRecord(item) && typeof item.command === "string" ? item.command : "")).filter((line) => line !== "").join("；"),
                  )
                : null,
              warnings.length > 0
                ? h("p", { className: "dtb-note" }, "警告：" + warnings.filter((w) => typeof w === "string").join("；"))
                : null,
              plan.hasChanges === true
                ? h("p", { className: "dtb-note" }, "若网页版服务正在运行，应用会被拒绝，届时可一键停止网页版服务后应用（也可使用 CLI 的 --stop-service）。")
                : null,
            )
          : null,
      );
    }

    // ── 入口组件 ────────────────────────────────────────────────────────────────
    /** web profile 设置页「托盘桥」：查看按需网页版服务状态并「退出网页版服务」。 */
    function WebServiceSection() {
      const control = useBridgeState({});
      const snap = control.snap;

      if (snap === null) {
        return h("div", { className: "dtb-root", "data-dtb-section": "dsh-tray-bridge-web" },
          h(StyleTag, null),
          h("div", { className: "dtb-head" },
            h("h2", { className: "dtb-title" }, "托盘桥"),
            h("p", { className: "dtb-note" }, control.loadError !== "" ? control.loadError : "正在读取托盘桥状态…"),
          ),
        );
      }

      const badge = webBadgeFor(snap);
      const stopping = snap.status === "stopping";
      const busy = control.busy || stopping;

      return h("div", { className: "dtb-root", "data-dtb-section": "dsh-tray-bridge-web" },
        h(StyleTag, null),
        h("div", { className: "dtb-head" },
          h("div", { className: "dtb-titleRow" },
            h("h2", { className: "dtb-title" }, "网页版服务"),
            h("span", { className: badge.cls, "data-dtb-status": snap.status ?? "web" }, badge.text),
          ),
          h("p", { className: "dtb-sub" }, webServiceSubtitle(snap)),
        ),
        h("div", { className: "dtb-card" },
          h("p", { className: "dtb-state", "aria-live": "polite" }, statusBody(snap)),
          snap.activeWork > 0
            ? h("p", { className: "dtb-note" }, "当前有 " + String(snap.activeWork) + " 个活跃任务；退出会中断它们，届时需要确认。")
            : null,
          primaryActionVisible(control, true)
            ? h("div", { className: "dtb-actions" },
                h("button", {
                  type: "button",
                  className: "dtb-btn",
                  "data-dtb-web-shutdown": "1",
                  disabled: busy,
                  onClick: () => void control.shutdownWeb(false),
                }, busy ? "正在退出…" : "退出网页版服务"),
              )
            : null,
          control.confirm !== null
            ? h(ConfirmPrompt, {
                message: control.confirm.message,
                busy: control.busy,
                forceLabel: "仍然退出",
                primary: false,
                forceAttrs: { "data-dtb-web-force": "1" },
                onForce: () => void control.force(),
                onCancel: () => control.setConfirm(null),
              })
            : null,
          control.actionError !== "" ? h("div", { className: "dtb-error", role: "alert" }, control.actionError) : null,
          control.loadError !== "" ? h("div", { className: "dtb-error" }, control.loadError) : null,
        ),
        h("p", { className: "dtb-meta" },
          "版本 " + String(snap.version ?? "?") + " · pid " + String(snap.hostPid ?? snap.pid ?? "?") +
          (snap.autoExitWhenPageClosed === true ? " · 页面关闭后自动退出（已开启）" : ""),
        ),
      );
    }

    /** plugins.bundle.activation（key=dsh-tray-bridge）：在插件页打开开关后，若壳内桥未生效则引导一键启用。 */
    function ActivationEntry(props) {
      const packageName = props?.packageName;
      const target = packageName === "dsh-tray-bridge";
      const control = useBridgeState({ enabled: target });
      const status = control.snap?.status;
      const dismiss = typeof props?.onDismiss === "function" ? props.onDismiss : () => {};

      React.useEffect(() => {
        if (target && status === "active") dismiss();
      }, [target, status, dismiss]);

      if (!target || control.snap === null || status === "active") return null;
      if (shouldHideDesktopSlots(control.snap)) return null;
      const snap = control.snap;
      const copy = activationCopyFor(snap);
      const canEnable = snap.canEnable !== false && (status === "inactive" || status === "outdated" || status === "failed");

      return h("div", { className: "dtb-modalBackdrop", role: "presentation", "data-dtb-activation": status ?? "inactive" },
        h(StyleTag, null),
        h("div", { className: "dtb-modal", role: "dialog", "aria-modal": "true", "aria-label": copy.title },
          h("h3", { className: "dtb-modalTitle" }, copy.title),
          h("p", { className: "dtb-modalBody" }, copy.body),
          snap.activeWork > 0 && canEnable && control.confirm === null
            ? h("p", { className: "dtb-note" }, "当前有 " + String(snap.activeWork) + " 个活跃任务；点击启用会先请你确认是否中断。")
            : null,
          control.confirm !== null
            ? h(ConfirmPrompt, {
                message: control.confirm.message,
                busy: control.busy,
                forceLabel: "仍然启用并重启 DSH",
                primary: true,
                forceAttrs: { "data-dtb-activation-force": "1" },
                onForce: () => void control.force(),
                onCancel: () => control.setConfirm(null),
              })
            : null,
          control.actionError !== ""
            ? h("div", { className: "dtb-error", role: "alert" }, control.actionError)
            : null,
          h("div", { className: "dtb-modalActions" },
            h("button", { type: "button", className: "dtb-btn", "data-dtb-activation-later": "1", onClick: dismiss }, "稍后"),
            canEnable && copy.actionLabel !== null && control.confirm === null
              ? h("button", {
                  type: "button",
                  className: "dtb-btn dtb-primary",
                  "data-dtb-activation-enable": "1",
                  disabled: control.busy || snap.canEnable === false,
                  onClick: () => void control.enable(false),
                }, control.busy ? "正在准备…" : copy.actionLabel)
              : null,
          ),
        ),
      );
    }

    /** plugins.detail.badge：插件详情页标题旁显示真实壳内桥状态（而不是只看插件开关）。 */
    function DetailBadgeEntry(props) {
      const relevant = isTrayBridgeSubject(props?.subject);
      const control = useBridgeState({ enabled: relevant });
      if (!relevant || control.snap === null) return null;
      if (shouldHideDesktopSlots(control.snap)) return null;
      const tag = detailBadgeFor(control.snap);
      return h(React.Fragment, null,
        h(StyleTag, null),
        h("span", {
          className: tag.cls,
          "data-dtb-detail-badge": control.snap.status ?? "unknown",
          title: statusBody(control.snap),
        }, tag.text),
      );
    }

    /** plugins.detail.section：插件详情页内的壳内桥状态说明 + 一键启用（含活跃任务二次确认）。 */
    function DetailSectionEntry(props) {
      const relevant = isTrayBridgeSubject(props?.subject);
      const control = useBridgeState({ enabled: relevant });
      if (!relevant) return null;
      if (shouldHideDesktopSlots(control.snap)) return null;
      const snap = control.snap;
      const status = snap?.status;
      const canEnable = snap !== null && snap.canEnable !== false && (status === "inactive" || status === "outdated" || status === "failed");

      return h("div", { className: "dtb-root", "data-dtb-detail-section": "dsh-tray-bridge" },
        h(StyleTag, null),
        h("p", { className: "dtb-sub" }, "给官方系统托盘的 DeepSeek Harness 右键菜单增加「新建会话」「在浏览器打开 GUI」「重启 DeepSeek Harness」三项（不新增托盘图标）。"),
        h("div", { className: "dtb-card" },
          snap === null
            ? h("p", { className: "dtb-note" }, control.loadError !== "" ? control.loadError : "正在读取壳内桥状态…")
            : h("p", { className: "dtb-state", "aria-live": "polite" }, statusBody(snap)),
          snap !== null && control.loadError !== ""
            ? h("div", { className: "dtb-error", role: "status" }, control.loadError + "（当前显示的是上次状态）")
            : null,
          h("p", { className: "dtb-note" }, "托盘三项是否生效取决于装进 DSH 安装目录的壳内桥；本插件的开关只控制宿主插件（提供本区块与启用按钮）。DSH 更新会用新的 app.asar 覆盖壳内桥，届时需要在这里重新启用一次。"),
          snap !== null && status === "active"
            ? h("ul", { className: "dtb-list" },
                h("li", null, "新建会话 —— 在 DSH 里开一个新会话"),
                h("li", null, "在浏览器打开 GUI —— 按需启动/打开网页版（桌面版退出后仍可用）"),
                h("li", null, "重启 DeepSeek Harness —— 经官方退出流程重启"),
              )
            : null,
          snap !== null && status !== "active"
            ? h("p", { className: "dtb-note" }, "托盘桥插件开关保持开启即可；壳内桥被 DSH 更新覆盖后显示「未启用」是正常现象。")
            : null,
          primaryActionVisible(control, canEnable)
            ? h("div", { className: "dtb-actions" },
                h("button", {
                  type: "button",
                  className: "dtb-btn dtb-primary",
                  "data-dtb-detail-enable": "1",
                  disabled: control.busy || snap.canEnable === false,
                  onClick: () => void control.enable(false),
                }, control.busy ? "正在准备…" : enableLabelFor(snap)),
              )
            : null,
          canEnable
            ? h("p", { className: "dtb-note" }, "点击后 DSH 会立即关闭并自动重新打开（一般需要几十秒）。请先保存未提交的内容和输入框草稿。")
            : null,
          snap !== null && snap.activeWork > 0 && canEnable
            ? h("p", { className: "dtb-note" }, "当前有 " + String(snap.activeWork) + " 个活跃任务；点击启用会先请你确认是否中断。")
            : null,
          control.confirm !== null
            ? h(ConfirmPrompt, {
                message: control.confirm.message,
                busy: control.busy,
                forceLabel: "仍然启用并重启 DSH",
                primary: true,
                forceAttrs: { "data-dtb-detail-force": "1" },
                onForce: () => void control.force(),
                onCancel: () => control.setConfirm(null),
              })
            : null,
          control.actionError !== ""
            ? h("div", { className: "dtb-error", role: "alert" }, control.actionError)
            : null,
          snap !== null
            ? h("p", { className: "dtb-meta" },
                "版本 " + String(snap.version ?? "?") +
                (typeof snap.installedVersion === "string" && snap.installedVersion.length > 0 ? " · 已装副本 " + snap.installedVersion : "") +
                " · 安装状态 " + String(snap.installState ?? "?"))
            : null,
        ),
        h(WebCompatSection, null),
      );
    }

    // ── 插件入口 ────────────────────────────────────────────────────────────────
    function apply(ctx) {
      runtime.uiWorkspace = resolveUiWorkspace(ctx);
      if (runtime.uiWorkspace === null || typeof runtime.uiWorkspace.startSession !== "function") {
        warnOnce("uiworkspace-unavailable", "宿主未注入 uiWorkspace，托盘「新建会话」已忽略");
      }
      const poller = createActionPoller({});
      poller.start();
      let disposed = false;
      try {
        if (typeof ctx?.effect === "function") {
          ctx.effect(() => () => {
            disposed = true;
            poller.stop();
          }, "dsh-tray-bridge: poll cleanup");
        }
      } catch (error) {
        logWarn("清理钩子注册失败：" + describeError(error));
      }

      let register = null;
      try {
        if (ctx?.slots === undefined || typeof ctx.slots.inject !== "function") {
          logWarn("宿主未提供 slots，插件页引导未注册。");
        } else {
          register = (slot, options, component) => {
            try {
              ctx.slots.inject(slot, () => {
                try {
                  return ctx.slots.register(options, component);
                } catch (error) {
                  logWarn("插槽注册失败（" + slot + "）：" + describeError(error));
                  return () => {};
                }
              });
            } catch (error) {
              logWarn("插槽注入失败（" + slot + "）：" + describeError(error));
            }
          };
          // 插件页：开启开关后的引导弹窗 + 插件详情页的壳内桥状态徽章/操作区块（官方插槽，与 connector-account 同款）。
          // 桌面端不注册 settings.section：设置导航里没有「托盘桥」独立页，入口统一收在插件详情页。
          register("plugins.bundle.activation", { name: "plugins.bundle.activation", key: "dsh-tray-bridge" }, ActivationEntry);
          register("plugins.detail.badge", { name: "plugins.detail.badge", id: "dsh-tray-bridge.badge" }, DetailBadgeEntry);
          register("plugins.detail.section", { name: "plugins.detail.section", id: "dsh-tray-bridge.section" }, DetailSectionEntry);
        }
      } catch (error) {
        logWarn("插件页插槽注册失败：" + describeError(error));
      }

      // 运行模式探测与 slots 可用性解耦：无论 slots 是否存在都探测 /state；
      // web profile 不需要消费桌面托盘的 new-session 指令，探测到 web 后一律停掉 /poll 定时器；
      // 仅 slots 可用时才追加注册「托盘桥」设置页（查看服务状态并「退出网页版服务」）。
      void fetchJson(API_BASE + "/state", { cache: "no-store" })
        .then((res) => {
          if (disposed || !res.ok || !isWebModeState(res.body)) return;
          poller.stop();
          if (register === null) return;
          register("settings.section", { name: "settings.section", id: "dsh-tray-bridge", order: 16, label: () => "托盘桥" }, WebServiceSection);
        })
        .catch((error) => {
          logWarn("检测运行模式失败，未注册网页版服务设置页：" + describeError(error));
        });
    }

    return {
      inject: ["slots", "uiWorkspace"],
      apply,
      __pure: {
        createActionPoller,
        executeAction,
        resolveUiWorkspace,
        statusBody,
        outdatedReason,
        webBadgeFor,
        interpretActionResponse,
        markEnablePending,
        markWebStopping,
        primaryActionVisible,
        createBridgeStore,
        detailBadgeFor,
        enableLabelFor,
        activationCopyFor,
        isTrayBridgeSubject,
        isWebModeState,
        shouldHideDesktopSlots,
        webIdleSeconds,
        webServiceStatusText,
        webServiceSubtitle,
        fetchJson,
        WebServiceSection,
        ActivationEntry,
        DetailBadgeEntry,
        DetailSectionEntry,
        WebCompatSection,
        webCompatErrorText,
        webCompatCounts,
        webCompatVisibleDecisions,
        webCompatDecisionLine,
        CSS_TEXT,
      },
      __runtime: runtime,
    };
  },
});
