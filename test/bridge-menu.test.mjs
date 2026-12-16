// test/bridge-menu.test.mjs —— 官方托盘菜单插入规划（纯逻辑，无 electron）。
//
// 壳内 bridge 的真实菜单来自 Electron Menu 实例；这里只钉「哪些菜单该插、插在哪、
// 文案/顺序/幂等」这一层，Electron 侧的 menu.insert 由手动验证覆盖。

import test from "node:test";
import assert from "node:assert/strict";

import {
  TRAY_MENU_ID_PREFIX,
  buildTrayItems,
  isShellTrayMenu,
  labelsFor,
  looksLikeShellTrayMenu,
  planTrayDecoration,
} from "../bridge/menu.js";

const ZH_TRAY = [
  { label: "打开 DeepSeek Harness" },
  { type: "separator" },
  { label: "退出 DeepSeek Harness" },
];
const EN_TRAY = [
  { label: "Open DeepSeek Harness" },
  { type: "separator" },
  { label: "Quit DeepSeek Harness" },
];

test("① 识别官方托盘（中/英）；自定义菜单与过短菜单不动", () => {
  assert.equal(isShellTrayMenu(ZH_TRAY), true);
  assert.equal(isShellTrayMenu(EN_TRAY), true);
  assert.equal(isShellTrayMenu([{ label: "Open" }, { type: "separator" }, { label: "Quit" }]), false);
  assert.equal(isShellTrayMenu([{ label: "打开 DeepSeek Harness" }]), false);
  assert.equal(isShellTrayMenu([]), false);
  assert.equal(isShellTrayMenu(undefined), false);
});

test("② 中文菜单：插在「打开」之后、分隔线之前；顺序=新建会话/浏览器/重启", () => {
  const plan = planTrayDecoration(ZH_TRAY);
  assert.ok(plan !== null);
  assert.equal(plan.insertAt, 1);
  assert.deepEqual(plan.items.map((item) => item.label), [
    "新建会话",
    "在浏览器打开 GUI",
    "重启 DeepSeek Harness",
  ]);
  assert.deepEqual(plan.items.map((item) => item.action), ["new-session", "open-browser", "restart"]);
  assert.deepEqual(plan.items.map((item) => item.id), [
    "dsh-tray-bridge:new-session",
    "dsh-tray-bridge:open-browser",
    "dsh-tray-bridge:restart",
  ]);
});

test("③ 英文菜单：同一顺序的英文文案（语言跟随官方首项）", () => {
  const plan = planTrayDecoration(EN_TRAY);
  assert.ok(plan !== null);
  assert.deepEqual(plan.items.map((item) => item.label), [
    "New Session",
    "Open GUI in Browser",
    "Restart DeepSeek Harness",
  ]);
  assert.equal(labelsFor("Open DeepSeek Harness").restart, "Restart DeepSeek Harness");
  assert.equal(labelsFor("打开 DeepSeek Harness").restart, "重启 DeepSeek Harness");
});

test("④ 幂等：菜单里已有 dsh-tray-bridge 前缀的项就跳过（不插第二遍）", () => {
  const decorated = [
    { label: "打开 DeepSeek Harness" },
    { id: `${TRAY_MENU_ID_PREFIX}new-session`, label: "新建会话" },
    { type: "separator" },
    { label: "退出 DeepSeek Harness" },
  ];
  assert.equal(planTrayDecoration(decorated), null);
});

test("⑤ 非官方菜单/缺首项：一律不插", () => {
  assert.equal(planTrayDecoration([{ label: "退出 DeepSeek Harness" }, { type: "separator" }, { label: "x" }]), null);
  assert.equal(planTrayDecoration(null), null);
  assert.equal(planTrayDecoration([null, null]), null);
});

test("⑥ buildTrayItems 的 id 全部唯一且带前缀（MenuItem.id 的幂等判定依据）", () => {
  const items = buildTrayItems("打开 DeepSeek Harness");
  assert.equal(new Set(items.map((item) => item.id)).size, items.length);
  for (const item of items) assert.ok(item.id.startsWith(TRAY_MENU_ID_PREFIX));
});

// ═══════════════════════════════════════════════════════════════════════════════
// 2026-11-15 复查 B1：品牌串+结构锚（旧锚点只认中英，官方 8 语言其余 6 种静默失配）
// ═══════════════════════════════════════════════════════════════════════════════

test("⑦ 8 语言官方托盘全部识别并插入（品牌串+结构锚，文案表逐行核对 rc.3 main.js）", () => {
  const officialTrays = [
    ["打开 DeepSeek Harness", "退出 DeepSeek Harness"],
    ["Open DeepSeek Harness", "Quit DeepSeek Harness"],
    ["DeepSeek Harness を開く", "DeepSeek Harness を終了"],
    ["Abrir DeepSeek Harness", "Salir de DeepSeek Harness"],
    ["Ouvrir DeepSeek Harness", "Quitter DeepSeek Harness"],
    ["DeepSeek Harness öffnen", "DeepSeek Harness beenden"],
    ["Открыть DeepSeek Harness", "Выйти из DeepSeek Harness"],
    ["Abra DeepSeek Harness", "Sair de DeepSeek Harness"],
  ];
  for (const [open, quit] of officialTrays) {
    const tray = [{ label: open }, { type: "separator" }, { label: quit }];
    assert.equal(isShellTrayMenu(tray), true, open);
    const plan = planTrayDecoration(tray);
    assert.ok(plan !== null, open);
    assert.equal(plan.insertAt, 1);
    assert.equal(plan.items.length, 3);
    assert.ok(plan.items.every((item) => item.id.startsWith(TRAY_MENU_ID_PREFIX)), open);
  }
});

test("⑧ AND 锚语义：两头都认品牌串才算官方；改措辞不抛错、丢品牌串拒绝", () => {
  assert.equal(
    isShellTrayMenu([{ label: "启动 DeepSeek Harness" }, { type: "separator" }, { label: "DeepSeek Harness 終了" }]),
    true,
    "官方改措辞只要品牌串还在就识别",
  );
  assert.equal(
    isShellTrayMenu([{ label: "打开" }, { type: "separator" }, { label: "退出 DeepSeek Harness" }]),
    false,
    "首项丢品牌串不认",
  );
  assert.equal(
    isShellTrayMenu([{ label: "打开 DeepSeek Harness" }, { type: "separator" }, { label: "退出" }]),
    false,
    "末项丢品牌串不认",
  );
  assert.equal(
    isShellTrayMenu([{ label: "x" }, { type: "separator" }, { label: "退出 DeepSeek Harness" }]),
    false,
    "只中 quit 一头不认（旧 OR 锚会误插）",
  );
});

test("⑨ labelsFor：8 语言各自三项文案；未知文案落英文兜底（插入不受影响）", () => {
  assert.deepEqual(
    labelsFor("DeepSeek Harness を開く"),
    { newSession: "新規セッション", openBrowser: "ブラウザーで GUI を開く", restart: "DeepSeek Harness を再起動" },
  );
  assert.equal(labelsFor("Открыть DeepSeek Harness").newSession, "Новый сеанс");
  assert.equal(labelsFor("Abrir DeepSeek Harness").openBrowser, "Abrir GUI en el navegador");
  assert.equal(labelsFor("DeepSeek Harness öffnen").openBrowser, "GUI im Browser öffnen");
  assert.equal(labelsFor("Ouvrir DeepSeek Harness").openBrowser, "Ouvrir la GUI dans le navigateur");
  assert.equal(labelsFor("Abra DeepSeek Harness").newSession, "Nova sessão");
  assert.equal(labelsFor("未来新增的 DeepSeek Harness 文案").newSession, "New Session", "未知语言落英文兜底");
});

test("⑩ looksLikeShellTrayMenu：任一项含品牌串即疑似（miss 日志的观测面）", () => {
  assert.equal(looksLikeShellTrayMenu([{ label: "打开" }, { label: "Quit DeepSeek Harness" }]), true);
  assert.equal(looksLikeShellTrayMenu([{ label: "x" }, { label: "y" }]), false);
  assert.equal(looksLikeShellTrayMenu(null), false);
  assert.equal(looksLikeShellTrayMenu(undefined), false);
});
