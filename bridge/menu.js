// ═══════════════════════════════════════════════════════════════════════════════
// dsh-tray-bridge / bridge/menu.js —— 官方托盘菜单的纯规划层（无 electron 依赖）
//
// 壳内 bridge 拿到的是已经 build 好的 Menu 实例（DesktopTray.relabel() →
// Menu.buildFromTemplate([打开, 分隔线, 退出])），所以插入位置与文案都在这里算，
// bridge 只负责把结果换成 MenuItem 并 menu.insert()。拆出来是为了能在 node --test
// 里直接测（Electron 主进程模块无法在测试进程 import）。
//
// 识别口径（2026-11-15 复查 B1 改锚）：官方模板项没有 id/role 可依赖（rc.3
// main.js 19956 起，只有 label+click），旧锚点枚举中英四条文案——官方 8 语言里
// 其余 6 种静默失配、改一个字也炸。现锚 = **品牌串 + 结构**：官方 8 语言的
// 打开/退出文案全部含 "DeepSeek Harness"，模板恒为首项=打开、末项=退出。
// 当前验证版本：DSH Desktop 0.2.2-rc.3（main.js 12911-14251 八语言文案表逐行核对）。
// ═══════════════════════════════════════════════════════════════════════════════

/** MenuItem.id 前缀：既用于幂等判定（已插入就跳过），也方便人工排查。 */
export const TRAY_MENU_ID_PREFIX = "dsh-tray-bridge:";

/** 品牌串：官方 8 语言的托盘打开/退出文案全部含它——锚点只认品牌+结构。 */
export const SHELL_BRAND = "DeepSeek Harness";

/** 官方托盘文案表（rc.3 main.js 逐行核对）：labelsFor 用「打开」文案反查界面
 *  语言——官方语言可能来自用户在应用内选择（缓存 locale），比 app.getLocale
 *  （系统语言）更权威，所以从菜单文案本身取。 */
const OFFICIAL_LABELS = Object.freeze({
  zh: Object.freeze({ open: "打开 DeepSeek Harness", quit: "退出 DeepSeek Harness" }),
  en: Object.freeze({ open: "Open DeepSeek Harness", quit: "Quit DeepSeek Harness" }),
  ja: Object.freeze({ open: "DeepSeek Harness を開く", quit: "DeepSeek Harness を終了" }),
  es: Object.freeze({ open: "Abrir DeepSeek Harness", quit: "Salir de DeepSeek Harness" }),
  fr: Object.freeze({ open: "Ouvrir DeepSeek Harness", quit: "Quitter DeepSeek Harness" }),
  de: Object.freeze({ open: "DeepSeek Harness öffnen", quit: "DeepSeek Harness beenden" }),
  ru: Object.freeze({ open: "Открыть DeepSeek Harness", quit: "Выйти из DeepSeek Harness" }),
  pt: Object.freeze({ open: "Abra DeepSeek Harness", quit: "Sair de DeepSeek Harness" }),
});

/** 三项增量菜单文案（手译表，官方没有对应键；顺序固定为：新建会话/浏览器 GUI/重启）。 */
const ITEM_LABELS = Object.freeze({
  zh: Object.freeze({ newSession: "新建会话", openBrowser: "在浏览器打开 GUI", restart: "重启 DeepSeek Harness" }),
  en: Object.freeze({ newSession: "New Session", openBrowser: "Open GUI in Browser", restart: "Restart DeepSeek Harness" }),
  ja: Object.freeze({ newSession: "新規セッション", openBrowser: "ブラウザーで GUI を開く", restart: "DeepSeek Harness を再起動" }),
  es: Object.freeze({ newSession: "Nueva sesión", openBrowser: "Abrir GUI en el navegador", restart: "Reiniciar DeepSeek Harness" }),
  fr: Object.freeze({ newSession: "Nouvelle session", openBrowser: "Ouvrir la GUI dans le navigateur", restart: "Redémarrer DeepSeek Harness" }),
  de: Object.freeze({ newSession: "Neue Sitzung", openBrowser: "GUI im Browser öffnen", restart: "DeepSeek Harness neu starten" }),
  ru: Object.freeze({ newSession: "Новый сеанс", openBrowser: "Открыть GUI в браузере", restart: "Перезапустить DeepSeek Harness" }),
  pt: Object.freeze({ newSession: "Nova sessão", openBrowser: "Abrir GUI no navegador", restart: "Reiniciar DeepSeek Harness" }),
});

function hasBrandLabel(value) {
  return typeof value === "string" && value.includes(SHELL_BRAND);
}

/** 是否官方托盘菜单：首末项都含品牌串（模板恒为首项=打开、末项=退出，AND 锚
 *  防止只中一头的非官方菜单误插）。官方改措辞/加语言只要品牌串还在就仍识别。 */
export function isShellTrayMenu(items) {
  if (!Array.isArray(items) || items.length < 2) return false;
  const first = items[0];
  const last = items[items.length - 1];
  const firstLabel = first !== null && typeof first === "object" ? first.label : void 0;
  const lastLabel = last !== null && typeof last === "object" ? last.label : void 0;
  return hasBrandLabel(firstLabel) && hasBrandLabel(lastLabel);
}

/** 疑似官方但锚点未命中的观测面：任一项含品牌串即「疑似」。bridge 在 plan 为
 *  null 且未幂等命中时据此记一行日志（生产排查「托盘少三项」用）。 */
export function looksLikeShellTrayMenu(items) {
  if (!Array.isArray(items)) return false;
  return items.some((item) => item !== null && typeof item === "object" && hasBrandLabel(item.label));
}

/** 按官方「打开」文案反查界面语言，取同语言的三项文案；未知文案（官方未来加
 *  语言/改表）落英文兜底——锚点只认品牌串，兜底只影响我们三项的措辞，不影响
 *  插入本身。 */
export function labelsFor(openLabel) {
  for (const locale of Object.keys(OFFICIAL_LABELS)) {
    if (OFFICIAL_LABELS[locale].open === openLabel) return ITEM_LABELS[locale];
  }
  return ITEM_LABELS.en;
}

/** 三项定义（顺序固定为：新建会话 / 在浏览器打开 GUI / 重启）。 */
export function buildTrayItems(openLabel) {
  const labels = labelsFor(openLabel);
  return [
    { id: `${TRAY_MENU_ID_PREFIX}new-session`, label: labels.newSession, action: "new-session" },
    { id: `${TRAY_MENU_ID_PREFIX}open-browser`, label: labels.openBrowser, action: "open-browser" },
    { id: `${TRAY_MENU_ID_PREFIX}restart`, label: labels.restart, action: "restart" },
  ];
}

/**
 * 规划插入：返回 {insertAt, items:[{id,label,action}]}，或 null（不是官方菜单/
 * 已插入过）。插入位置=打开项之后、分隔线之前，最终顺序：
 *   打开 · 新建会话 · 在浏览器打开 GUI · 重启 · ─── · 退出
 * 幂等：MenuItem.id 已带前缀就跳过（relabel 每次重建 Menu，正常不会命中；
 * 命中说明调用方复用了同一个 Menu，也不该插第二遍）。
 */
export function planTrayDecoration(items) {
  if (!isShellTrayMenu(items)) return null;
  const already = items.some(
    (item) => item !== null && typeof item === "object" && typeof item.id === "string" && item.id.startsWith(TRAY_MENU_ID_PREFIX),
  );
  if (already) return null;
  return { insertAt: 1, items: buildTrayItems(items[0].label) };
}

/** 幂等标记：挂在已包装的官方退出 MenuItem 上（不可枚举，不改变 item 可枚举形状）。 */
const QUIT_WRAP_MARKER = "__dshTrayBridgeQuitWrap";

/**
 * 包装官方菜单末项（模板恒为「退出」）的 click（2026-12-17 C1）：
 * 点击时先同步调用 beforeQuit()（异常吞掉，绝不阻断退出），再以原 this / 参数调用
 * 原 click 并原样返回其结果；原本没有 click 则调用 beforeQuit 后返回 undefined。
 *
 * 为什么：点「重启」后取消官方确认弹窗，意图在窗口内仍残留；此时点官方「退出」，
 * will-quit 的 consume() 会把「退出」变成「重启」。本包装在退出入口同步 disarm()。
 *
 * 幂等：同一 item 重复包装直接返回 false（不重复包一层，点击时 beforeQuit 只调一次）。
 * 返回是否本次完成包装；非数组/类数组、空数组、末项非对象一律 false 且不抛。
 */
export function wrapOfficialQuitClick(items, beforeQuit) {
  if (items === null || typeof items !== "object") return false;
  const length = items.length;
  if (typeof length !== "number" || !Number.isInteger(length) || length < 1) return false;
  const last = items[length - 1];
  if (last === null || typeof last !== "object") return false;
  if (last[QUIT_WRAP_MARKER] === true) return false;

  const before = typeof beforeQuit === "function" ? beforeQuit : null;
  const originalClick = typeof last.click === "function" ? last.click : null;

  const wrapped = function (...args) {
    if (before !== null) {
      try {
        before();
      } catch {
        /* beforeQuit 失败不得阻断官方退出动作 */
      }
    }
    if (originalClick === null) return undefined;
    return originalClick.apply(this, args);
  };

  try {
    Object.defineProperty(last, QUIT_WRAP_MARKER, {
      value: true,
      enumerable: false,
      configurable: true,
      writable: false,
    });
    last.click = wrapped;
  } catch {
    try {
      delete last[QUIT_WRAP_MARKER];
    } catch {
      /* 回滚失败也不再抛 */
    }
    return false;
  }
  return true;
}
