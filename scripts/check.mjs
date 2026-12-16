// dsh-tray-bridge / scripts/check.mjs —— 语法 + JSON 自检（node scripts/check.mjs）
import { readdirSync, readFileSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

// 以脚本所在仓库为根，而不是 cwd：在别处调用不能出现「0 files 误判」。
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const skip = new Set(["node_modules", ".git", ".cache"]);
// 本地忽略的示例目录不参与校验：主仓库带 docs/examples/*.json 与干净 worktree 结果一致。
const skipRel = "docs/examples";
function toPosix(rel) {
  return rel.split(sep).join("/");
}
function* walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (skip.has(entry.name)) continue;
    const full = join(dir, entry.name);
    const rel = toPosix(relative(root, full));
    if (entry.isDirectory()) {
      if (rel === skipRel) continue;
      yield* walk(full);
    } else if (entry.isFile()) {
      if (rel.startsWith(skipRel + "/")) continue;
      yield full;
    }
  }
}

let checked = 0;
for (const file of walk(root)) {
  if (/\.(?:mjs|js)$/.test(file)) {
    const result = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
    if (result.status !== 0) {
      console.error(`syntax FAIL: ${relative(root, file)}\n${result.stderr}`);
      process.exit(1);
    }
    checked += 1;
  } else if (file.endsWith(".json")) {
    try {
      JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      console.error(`JSON FAIL: ${relative(root, file)}: ${error.message}`);
      process.exit(1);
    }
    checked += 1;
  }
}
const size = statSync(join(root, "package.json")).size;
console.log(`check OK: ${checked} files (${size} B manifest)`);
