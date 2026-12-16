// ═══════════════════════════════════════════════════════════════════════════════
// dsh-tray-bridge / bridge/tray-gate.js —— 托盘三项的启停门控（无 electron 依赖）
//
// 目标：DSH 插件管理里**停用** dsh-tray-bridge 时，官方托盘立即回到原样两项；
// 重新**启用**插件时，三项菜单恢复。这个模块不碰 electron，靠注入的五个动作：
//   readActive()       当前插件 host 是否活跃（plugin.js 读 shell-bridge.json + hostPid）
//   isOfficialMenu()   只接管官方「打开/退出」托盘，别的 Tray 一律放行
//   buildMenu(items)   Menu.buildFromTemplate(原菜单项) → 新的未装饰 Menu 副本
//   decorate(menu)     往 Menu 副本里插三项（保留旧 planTrayDecoration 识别/幂等）
//   apply(tray, menu)  调用原始 Tray.prototype.setContextMenu 生效
//
// 为什么不直接改官方传进来的 Menu：Electron Menu 没有删除 API（只能 append/insert），
// 所以永远保留官方传来的 stockMenu 原件（不动它），active 时把它的 items 作为
// Menu.buildFromTemplate 的模板复制出一个副本再插三项；inactive 时把 stockMenu 原件
// 设回去。host 启动晚于 Tray 创建 => 初始 inactive，靠 refresh() 轮询在 host 就绪后
// 自动变为 active（不是只赌官方下一次 relabel）。停用插件 => host effect 清理
// shell-bridge.json => 下一次 refresh 变 inactive。
// ═══════════════════════════════════════════════════════════════════════════════

/** plugin.js 的轮询周期（毫秒）；测试只用作断言。 */
export const TRAY_GATE_POLL_MS = 750;

/**
 * @param {{
 *   readActive: () => boolean,
 *   isOfficialMenu: (items: unknown[]) => boolean,
 *   buildMenu: (items: unknown[]) => any,
 *   decorate: (menu: any) => void,
 *   apply: (tray: any, menu: any) => void,
 *   log?: (message: string, error?: unknown) => void,
 * }} deps
 */
export function createTrayGate(deps) {
  const { readActive, isOfficialMenu, buildMenu, decorate, apply, log } = deps;
  for (const [name, fn] of Object.entries({ readActive, isOfficialMenu, buildMenu, decorate, apply })) {
    if (typeof fn !== "function") throw new TypeError(`createTrayGate: ${name} must be a function`);
  }

  let tray = null;
  let stockMenu = null;
  let active = null; // null = 还没观察过；true = 三项已挂；false = 官方原样

  function say(message, error) {
    try {
      if (typeof log === "function") log(message, error);
    } catch {
      /* 日志不抛错 */
    }
  }

  function readNow() {
    try {
      return Boolean(readActive());
    } catch {
      return false;
    }
  }

  function trayDestroyed() {
    return tray !== null && typeof tray.isDestroyed === "function" && tray.isDestroyed() === true;
  }

  function forgetTray() {
    tray = null;
    stockMenu = null;
    active = null;
  }

  // 真正把某状态呈现到托盘的唯一出口。抛错时不会把 active 当成功；由调用方兜底。
  function present(nextActive) {
    if (nextActive) {
      const decorated = buildMenu(stockMenu.items);
      decorate(decorated);
      apply(tray, decorated);
    } else {
      apply(tray, stockMenu);
    }
    const previous = active;
    active = nextActive;
    if (previous !== nextActive) {
      if (nextActive) {
        say("[dsh-tray-bridge] tray gate ACTIVE: plugin active → tray bridge 3 items enabled");
      } else {
        say("[dsh-tray-bridge] tray gate INACTIVE: plugin disabled/not ready → stock tray restored (2 items)");
      }
    }
  }

  /**
   * Tray.prototype.setContextMenu 的入口。返回 true 表示已经由本门控接管并调用
   * apply（核心 patched hook 不应再调用 original）；返回 false 表示不是官方托盘菜单，
   * 调用方原样交给 original。
   */
  function handle(newTray, menu) {
    if (menu === null || menu === void 0 || !Array.isArray(menu.items)) return false;
    let official = false;
    try {
      official = Boolean(isOfficialMenu(menu.items));
    } catch {
      official = false;
    }
    if (!official) return false;

    tray = newTray;
    stockMenu = menu; // 官方原件：绝不 insert，永远保留给 inactive 时使用
    const next = readNow();
    try {
      present(next);
    } catch (error) {
      active = false;
      say("[dsh-tray-bridge] tray gate failed to apply menu; falling back to stock tray", error);
      try {
        apply(tray, stockMenu);
      } catch {
        /* 已尽力 */
      }
    }
    return true;
  }

  /** 轮询入口：只在读到的 active 状态与上次不同且已有官方菜单时换菜单。 */
  function refresh() {
    if (tray === null || stockMenu === null) return false;
    if (trayDestroyed()) {
      forgetTray();
      return false;
    }
    const next = readNow();
    if (next === active) return false;
    try {
      present(next);
      return true;
    } catch (error) {
      say("[dsh-tray-bridge] tray gate refresh failed; falling back to stock tray", error);
      try {
        apply(tray, stockMenu);
      } catch {
        /* 已尽力 */
      }
      active = false;
      return false;
    }
  }

  return {
    handle,
    refresh,
    snapshot: () => ({ active, hasTray: tray !== null, hasStockMenu: stockMenu !== null }),
  };
}
