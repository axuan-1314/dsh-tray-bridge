import test from "node:test";
import assert from "node:assert/strict";

import { TRAY_GATE_POLL_MS, createTrayGate } from "../bridge/tray-gate.js";
import { isShellTrayMenu } from "../bridge/menu.js";
import { BRIDGE_MODULE_FILES } from "../lib/install-lib.js";

function stockItems() {
  return [
    { label: "打开 DeepSeek Harness" },
    { type: "separator" },
    { label: "退出 DeepSeek Harness" },
  ];
}

function cloneMenu(items) {
  // intentionally shallow clone of item descriptors + fresh items array
  return { items: items.map((item) => ({ ...item })), inserted: [] };
}

function harness() {
  let active = false;
  const applied = [];
  const logs = [];
  const gate = createTrayGate({
    readActive: () => active,
    isOfficialMenu: (items) => isShellTrayMenu(items),
    buildMenu: (items) => cloneMenu(items),
    decorate: (menu) => {
      // mimic planTrayDecoration: only official menu + idempotent, insert at 1
      if (!isShellTrayMenu(menu.items)) return;
      if (menu.items.some((x) => String(x.id ?? "").startsWith("dsh-tray-bridge:"))) return;
      menu.items.splice(1, 0,
        { id: "dsh-tray-bridge:new-session", label: "新建会话" },
        { id: "dsh-tray-bridge:open-browser", label: "在浏览器打开 GUI" },
        { id: "dsh-tray-bridge:restart", label: "重启 DeepSeek Harness" },
      );
    },
    apply: (tray, menu) => applied.push({ tray, menu }),
    log: (message, error) => logs.push({ message, error }),
  });
  return { gate, applied, logs, setActive: (v) => { active = v; } };
}

const tray = { id: "desktop-tray" };

test("TRAY_GATE_POLL_MS = 750（host 状态轮询周期）", () => {
  assert.equal(TRAY_GATE_POLL_MS, 750);
  assert.ok(BRIDGE_MODULE_FILES.includes("tray-gate.js"), "安装器必须把门控模块复制进壳");
});

test("handle：初始 host 未就绪 → 官方原菜单；host 就绪后 refresh 挂三项；停用后恢复原件", () => {
  const h = harness();
  const stock = cloneMenu(stockItems());
  assert.equal(h.gate.handle(tray, stock), true);
  assert.equal(h.applied.length, 1);
  assert.equal(h.applied[0].menu, stock, "inactive 第一次：原菜单对象原样设回");
  assert.equal(h.gate.snapshot().active, false);
  assert.match(h.logs.map((l) => l.message).join("\n"), /tray gate INACTIVE/);

  h.setActive(true);
  assert.equal(h.gate.refresh(), true);
  assert.equal(h.applied.length, 2);
  const decorated = h.applied[1].menu;
  assert.notEqual(decorated, stock, "active 用副本，不能改官方原件");
  assert.equal(stock.items.length, 3, "官方原件仍是三项（未插）");
  assert.equal(decorated.items.length, 6, "副本：打开 + 三项 + 分隔线 + 退出");
  assert.deepEqual(decorated.items.map((i) => i.label || i.type), [
    "打开 DeepSeek Harness", "新建会话", "在浏览器打开 GUI", "重启 DeepSeek Harness", "separator", "退出 DeepSeek Harness",
  ]);
  assert.match(h.logs.map((l) => l.message).join("\n"), /tray gate ACTIVE/);
  assert.equal(h.gate.refresh(), false, "active 不变不重复 apply");
  assert.equal(h.applied.length, 2);

  h.setActive(false);
  assert.equal(h.gate.refresh(), true);
  assert.equal(h.applied[2].menu, stock, "停用：原件恢复（只有打开/退出+分隔线）");
  assert.equal(stock.items.length, 3);
  assert.equal(h.gate.snapshot().active, false);

  h.setActive(true);
  assert.equal(h.gate.refresh(), true);
  assert.equal(h.applied[3].menu.items.length, 6, "再启用：从原件重新建副本");
  assert.equal(stock.items.length, 3, "再次启用也不污染原件");
});

test("只接管官方托盘：非官方菜单 handle=false，不记录、不 apply", () => {
  const h = harness();
  const custom = { items: [{ label: "Open" }, { label: "Quit" }] };
  assert.equal(h.gate.handle(tray, custom), false);
  assert.equal(h.applied.length, 0);
  assert.equal(h.gate.snapshot().hasStockMenu, false);
  assert.equal(h.gate.refresh(), false);
  assert.equal(h.gate.handle(tray, { items: [] }), false);
  assert.equal(h.gate.handle(tray, null), false);
});

test("官方 relabel 来新原件：active 时从新原件重建副本，旧原件不被复用", () => {
  const h = harness();
  h.setActive(true);
  const stockA = cloneMenu(stockItems());
  const stockB = cloneMenu([{ label: "Open DeepSeek Harness" }, { type: "separator" }, { label: "Quit DeepSeek Harness" }]);
  h.gate.handle(tray, stockA);
  h.gate.handle(tray, stockB);
  const last = h.applied[h.applied.length - 1].menu;
  assert.equal(last.items[0].label, "Open DeepSeek Harness");
  assert.equal(last.items[1].label, "新建会话");
  assert.equal(stockB.items.length, 3);
  assert.equal(stockA.items.length, 3);
  h.setActive(false);
  h.gate.refresh();
  assert.equal(h.applied[h.applied.length - 1].menu, stockB, "停用时用最新的官方原件");
});

test("active 时 buildMenu/decorate 抛错：handle 仍返回 true 并回退原菜单，不影响宿主；之后 refresh 可重试", () => {
  let active = true;
  let fail = true;
  const applied = [];
  const gate = createTrayGate({
    readActive: () => active,
    isOfficialMenu: (items) => isShellTrayMenu(items),
    buildMenu: (items) => {
      if (fail) throw new Error("boom");
      return cloneMenu(items);
    },
    decorate: () => {},
    apply: (tray_, menu) => applied.push(menu),
    log: () => {},
  });
  const stock = cloneMenu(stockItems());
  assert.equal(gate.handle(tray, stock), true);
  assert.equal(applied[0], stock, "失败回退原菜单");
  assert.equal(gate.snapshot().active, false);
  fail = false;
  assert.equal(gate.refresh(), true);
  assert.equal(gate.snapshot().active, true);
  assert.notEqual(applied[applied.length - 1], stock);
});

test("Tray 已销毁：refresh 静默清理引用，不再对死 Tray 调 apply/打 ERROR", () => {
  const h = harness();
  let destroyed = false;
  const liveTray = { id: "desktop-tray", isDestroyed: () => destroyed };
  const stock = cloneMenu(stockItems());
  assert.equal(h.gate.handle(liveTray, stock), true);
  h.setActive(true);
  assert.equal(h.gate.refresh(), true);
  const appliedBefore = h.applied.length;
  const logsBefore = h.logs.length;

  destroyed = true;
  assert.equal(h.gate.refresh(), false);
  assert.equal(h.applied.length, appliedBefore, "不能对已销毁 Tray 调 apply");
  const freshLogs = h.logs.slice(logsBefore).map((l) => l.message).join("\n");
  assert.doesNotMatch(freshLogs, /refresh failed|Tray is destroyed/i);
  assert.equal(h.gate.snapshot().hasTray, false);
  assert.equal(h.gate.snapshot().hasStockMenu, false);

  // 之后用新 Tray 调 handle 仍正常
  h.setActive(false);
  const nextTray = { id: "desktop-tray-2", isDestroyed: () => false };
  const nextStock = cloneMenu(stockItems());
  assert.equal(h.gate.handle(nextTray, nextStock), true);
  assert.equal(h.gate.snapshot().hasTray, true);
  assert.equal(h.applied[h.applied.length - 1].tray, nextTray);
  assert.equal(h.applied[h.applied.length - 1].menu, nextStock);
});
