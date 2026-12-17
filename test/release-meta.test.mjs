import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (rel) => readFileSync(join(root, rel), "utf8");
const readJson = (rel) => JSON.parse(read(rel));
const toPosix = (rel) => rel.split("\\").join("/");

test("版本元数据：package.json 与 index.json 最新版本一致", () => {
  const pkg = readJson("package.json");
  const index = readJson("index.json");
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
  assert.equal(index.format, 1);
  const plugin = index.plugins.find((item) => item.name === pkg.name);
  assert.ok(plugin, "index.json 应包含本插件");
  assert.ok(plugin.title?.zh && plugin.title?.en, "index.json 缺少插件标题");
  assert.ok(plugin.description?.zh && plugin.description?.en, "index.json 缺少插件简介");
  const latest = plugin.versions?.[0];
  assert.ok(latest, "index.json 缺少版本记录");
  assert.equal(latest.version, pkg.version);
  assert.equal(latest.engines?.dsh, pkg.engines.dsh);
  const normalize = (url) => new URL(url.replace(/^git\+/, "")).href.replace(/\.git$/, "");
  assert.equal(normalize(latest.source.url), normalize(pkg.repository.url));
  assert.match(latest.source.commit, /^[0-9a-f]{40}$/);
  assert.ok(Number.isInteger(latest.publishTimestamp) && latest.publishTimestamp > 0);
});

test("更新说明与介绍：CHANGELOG 已归档当前版本，README/DETAIL 指向当前版本", () => {
  const pkg = readJson("package.json");
  const changelog = read("CHANGELOG.md");
  assert.match(changelog, new RegExp(`^## \\[${pkg.version.replace(/\./g, "\\.")}\\] - \\d{4}-\\d{2}-\\d{2}`, "m"));
  assert.doesNotMatch(changelog, /##\s*未发布/, "发布前应把「未发布」并入具体版本");
  const readme = read("README.md");
  assert.ok(readme.includes(pkg.version), "README 应标明当前版本");
  assert.ok(readme.includes(`dsh-tray-bridge-${pkg.version}.tgz`), "README 安装包名应对应当前版本");
  assert.ok(readme.includes(`dsh-tray-bridge-${pkg.version}.zip`), "README 源码包名应对应当前版本");
  for (const localeFile of ["locale/zh.json", "locale/en.json"]) {
    const meta = readJson(localeFile).meta;
    assert.ok(meta, `${localeFile} 缺少 meta`);
    assert.ok(meta.title && meta.description, `${localeFile} 缺少标题或简介`);
    assert.ok(existsSync(join(root, meta.detail)), `${localeFile} 的 detail 文件不存在: ${meta.detail}`);
  }
  assert.ok(existsSync(join(root, "docs/RELEASING.md")), "缺少发布流程文档 docs/RELEASING.md");
});

test("发布清单：package.json 的入口与发布文件都存在", () => {
  const pkg = readJson("package.json");
  const files = new Set(pkg.files);
  for (const rel of [
    "lib",
    "bridge",
    "service",
    "scripts/web-service.mjs",
    "scripts/web-profile-compat.mjs",
    "client.js",
    "cordis.patch.yml",
    "locale",
    "README.md",
    "CHANGELOG.md",
    "docs/DESIGN.md",
    "docs/DETAIL.md",
    "docs/DETAIL.en.md",
    "docs/WEB-PROFILE-COMPAT.md",
    "LICENSE",
    "icon.svg",
  ]) {
    assert.ok(files.has(rel), `package.json files 缺少 ${rel}`);
    assert.ok(existsSync(join(root, rel)), `文件不存在: ${rel}`);
  }
  const exportsMap = pkg.exports ?? {};
  for (const [key, rel] of Object.entries(exportsMap)) {
    if (rel.includes("*")) continue;
    assert.ok(existsSync(join(root, rel)), `exports[${key}] 指向的文件不存在: ${rel}`);
  }
});
