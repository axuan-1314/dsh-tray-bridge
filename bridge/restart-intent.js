// ═══════════════════════════════════════════════════════════════════════════════
// dsh-tray-bridge / bridge/restart-intent.js —— 「重启」意图的生命周期（无 electron 依赖）
//
// 为什么存在（2026-11-15 对抗复查坐实）：托盘「重启」不能在点击时就 app.relaunch()。
// 官方 before-quit 一律先 preventDefault 再走确认弹窗（rc.3 main.js 21678 起实证），
// 有活跃/定时任务时用户可以取消——而 Electron 的 relaunch 登记**没有撤销 API**、
// 被取消的退出也不清登记：残留的 flag 会在用户下一次主动退出时把「退出」变成
// 「重启」；多次取消还会叠加（官方文档："multiple instances will be started"）。
//
// 语义：relaunch 只在「退出真正发生」时登记——
//   - 点击「重启」→ arm()（只武装意图）→ 壳内 bridge 调 app.quit()，不调 relaunch；
//   - will-quit（官方确认通过后 finishQuit 的二次 app.quit() 不再被拦才会走到）
//     → consume() 返回 true 才 app.relaunch()；
//   - 确认被取消 → quit 停在 before-quit，will-quit 不会来 → arm() 时的定时器到
//     RESTART_INTENT_WINDOW_MS 把意图作废。过期后用户再确认退出 = 普通退出不重启
//     （fail-safe：宁可不重启，不出「退出变重启」；用户再点一次重启即可）。
//     窗口取 15s：覆盖确认弹窗的常见停留时长；已知窄缝竞态并接受——窗口内恰好
//     发生安装器接管退出/系统关机时，会多拉起一次实例。
//   - 窗口内用户点官方「退出」→ menu.js 的 wrapOfficialQuitClick 在官方 click 前
//     同步 disarm()（2026-12-17 C1）：残留意图立刻作废，不等过期、不触发 onExpire，
//     随后的 will-quit consume() 为 false → 退出就是退出，绝不变成重启。
//
// 本模块不 import electron：定时器可注入，node --test 用假钟直接覆盖。
// ═══════════════════════════════════════════════════════════════════════════════

/** 意图有效期：覆盖「确认弹窗出现 → 用户决定」的正常时长。 */
export const RESTART_INTENT_WINDOW_MS = 15_000;

/**
 * 造一个重启意图（一次性消费；重复 arm 重置窗口）。
 *
 * @param {{windowMs?: number, setTimeoutFn?: Function, clearTimeoutFn?: Function,
 *          onExpire?: Function}} [options]
 *   windowMs       意图有效期，缺省 RESTART_INTENT_WINDOW_MS（非法值回退缺省）。
 *   setTimeoutFn/clearTimeoutFn 定时器注入点（测试用假钟；缺省全局定时器）。
 *   onExpire       意图过期回调（观测面：bridge 据此写一行日志）。
 * @returns {{arm: Function, consume: Function, isPending: Function, disarm: Function}}
 *   arm()      点击「重启」时武装意图并开窗；重复调用重置窗口（不叠加）。
 *   consume()  will-quit 时消费：返回「是否该 relaunch」，消费即清（含定时器）。
 *   isPending() 意图当前是否在期（测试/诊断面）。
 *   disarm()   同步取消：立即清 pending 与定时器，返回取消前的 pending 布尔值；
 *              不触发 onExpire；未武装时返回 false 且不创建定时器。
 */
export function createRestartIntent(options = {}) {
  const windowMs = typeof options.windowMs === "number" && options.windowMs > 0
    ? options.windowMs
    : RESTART_INTENT_WINDOW_MS;
  const setTimeoutFn = typeof options.setTimeoutFn === "function" ? options.setTimeoutFn : setTimeout;
  const clearTimeoutFn = typeof options.clearTimeoutFn === "function" ? options.clearTimeoutFn : clearTimeout;
  const onExpire = typeof options.onExpire === "function" ? options.onExpire : null;

  let pending = false;
  let handle = null;

  /** 到期作废：确认弹窗被取消（或用户停留超窗）时 will-quit 永远不会来。 */
  function expire() {
    handle = null;
    if (!pending) return;
    pending = false;
    if (onExpire !== null) onExpire();
  }

  function arm() {
    pending = true;
    if (handle !== null) clearTimeoutFn(handle);
    handle = setTimeoutFn(expire, windowMs);
  }

  function consume() {
    if (handle !== null) {
      clearTimeoutFn(handle);
      handle = null;
    }
    const was = pending;
    pending = false;
    return was;
  }

  function isPending() {
    return pending;
  }

  /** 同步取消（C1）：清 pending 与定时器，不触发 onExpire；返回取消前是否在期。 */
  function disarm() {
    if (handle !== null) {
      clearTimeoutFn(handle);
      handle = null;
    }
    const was = pending;
    pending = false;
    return was;
  }

  return { arm, consume, isPending, disarm };
}
