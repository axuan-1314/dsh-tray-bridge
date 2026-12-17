// ═══════════════════════════════════════════════════════════════════════════════
// dsh-tray-bridge / bridge/restart-intent.js —— 「重启」意图的生命周期（无 electron 依赖）
//
// 托盘「重启」不能在点击时直接调用 app.relaunch()：官方 before-quit 会先拦截并
// 弹出确认窗口，用户可取消；Electron 的 relaunch 登记没有撤销 API，取消退出也不会
// 清除登记，残留标记会把下一次正常退出变成重启，多次取消还会叠加为多实例。
//
// 语义：relaunch 仅在退出真正发生时登记：
//   - 点击「重启」→ arm() 记录意图 → 壳内 bridge 调用 app.quit()，不调用 relaunch；
//   - will-quit（官方确认通过后进入）→ consume() 返回 true 才调用 app.relaunch()；
//   - 确认被取消 → 定时器在 RESTART_INTENT_WINDOW_MS 后清除意图；
//   - 有效期内点击官方「退出」→ menu.js 的 wrapOfficialQuitClick 在官方 click 前
//     同步调用 disarm()，残留意图立即失效，不触发 onExpire，随后 will-quit 的
//     consume() 为 false，按普通退出处理。
//
// 本模块不 import electron：定时器可注入，测试使用模拟时钟覆盖。
// ═══════════════════════════════════════════════════════════════════════════════

/** 意图有效期：覆盖「确认弹窗出现 → 用户决定」的正常时长。 */
export const RESTART_INTENT_WINDOW_MS = 15_000;

/**
 * 造一个重启意图（一次性消费；重复 arm 重置窗口）。
 *
 * @param {{windowMs?: number, setTimeoutFn?: Function, clearTimeoutFn?: Function,
 *          onExpire?: Function}} [options]
 *   windowMs       意图有效期，缺省 RESTART_INTENT_WINDOW_MS（非法值回退缺省）。
 *   setTimeoutFn/clearTimeoutFn 定时器注入点（测试使用模拟时钟；默认全局定时器）。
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

  /** 同步取消：清空 pending 与定时器，不触发 onExpire；返回取消前是否在有效期。 */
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
