# 通用网页版插件兼容方案（web-profile-compat）

## 概述

本模块为托盘桥的可选模块（`lib/web-profile-compat/` + CLI `scripts/web-profile-compat.mjs`），用于将桌面 profile 中启用的 DSH bundle 按统一规则、插件元数据与用户策略带入网页版 profile（`profiles/web`）。

- 提供 `plan`、`status`、`apply`、`recover` 四个命令；`plan` 与 `status` 只读。
- `apply` 使用单槽事务保存配置快照，并通过临时端口启动真实 web 宿主进行探测；明确加载失败的插件被隔离，基础设施或未归因失败则回滚且不隔离。
- `recover` 用于从失败或意外中断的 `apply` 中恢复。

本模块不依赖托盘桥核心（`bridge/*.js`、三个托盘操作、按需网页版、更新握手停服），也不修改第三方插件、用户 `cordis.patch.yml` 或桌面 profile。

## 定位

面向**任意用户、任意插件组合**的通用判定与带入方案：把桌面 profile 启用的 DSH bundle（`dsh.profile.bundles`）按统一规则、插件自声明和用户策略分类，带入网页版 profile（`profiles/web`）：

- 哪些插件可进网页版（`include`）、哪些不带（`skip`）、哪些需要先 trial 探测（`probe`）、哪些需要用户显式授权（`needs-exemption`）；
- 未知插件（没有 web 客户端声明）在 `apply` 时**默认自动 trial + 启动探测**；
- 入口级禁用走本地 **overlay bundle** 追加到 web bundles 末尾；
- `apply` 是单槽事务：失败/崩溃可 `recover`，成功不保留历史备份。

不做：随托盘桥启动自动同步、设置同步、HMR 热重载、长期备份目录、按本机插件清单写死规则、修改用户 patch 或第三方插件文件、自动继承 desktop 的版本豁免。

## 快速使用

```powershell
# 只读计划（不写盘、不启动探测）
node scripts/web-profile-compat.mjs plan --json
# 或带显式路径
node scripts/web-profile-compat.mjs plan --install-root "<DSH 安装目录>" --dsh-home "<DSH_HOME 目录>"

# 查看状态/隔离名单/事务/锁/网页版服务是否运行
node scripts/web-profile-compat.mjs status --json

# 应用（写配置 → 官方 `dsh plugin --profile web install` → 临时端口真实宿主探测）
node scripts/web-profile-compat.mjs apply

# 若网页版服务正在运行：默认拒绝；显式 --stop-service 只停止网页版服务（不影响桌面版）
node scripts/web-profile-compat.mjs apply --stop-service

# 上次 apply 失败/崩溃留下事务快照后恢复（恢复快照 → 官方 install 对齐 node_modules）
node scripts/web-profile-compat.mjs recover
```

插件详情页（桌面端「插件 → 托盘桥」）内嵌「网页版插件兼容」区块：**查看计划**（显式触发、只读）、**应用到网页版**、**恢复上次失败**。该区块通过 host 路由懒加载本模块，不在托盘桥核心启动路径上。

`installRoot` 默认从 `DSH_NODE_EXECUTABLE` / `DSH_INSTALL_DIR` / `process.execPath` 推算（`--install-root` 可显式指定）；`dshHome` 默认 `$DSH_HOME` 或 `~/.dsh`（`--dsh-home` 可显式指定）。

## 数据目录

`<DSH_HOME>/web-profile-compat/`（不写 `tray-bridge/`）：

| 文件/目录 | 归属 | 内容 |
|---|---|---|
| `policy.json` | 用户手写 | 用户策略：`{ "version": 1, "include": [], "exclude": [], "excludeEntries": [] }`（可选字段，非法 JSON/类型直接报错） |
| `state.json` | 机器维护 | `{ version, managed: { bundles, dependencies }, quarantine, overlayEntries, lastApply }`；损坏字段降级为空 |
| `lock.json` | 临时 | 操作锁：`{ version, token, pid, startedAt }`；`wx` 原子创建，释放只删 token 匹配的锁；属主 pid 不存活/坏 JSON 的陈旧锁经 `rename` 原子回收 |
| `transaction/` | 临时（单槽） | 失败/崩溃恢复用快照：`tx.json`（ready 标记）+ `snapshot/`（web `package.json`、`pnpm-lock.yaml`、`state.json`、overlay 两个文件）。apply 成功即删除 |
| `overlay/` | 自动生成 | 本地 overlay bundle：`package.json` + `cordis.patch.yml`（无禁用条目时不存在） |

`state.json` 里：

- `managed.bundles` / `managed.dependencies`：**我们加过的**非模板/非必需 bundle 与依赖（含 overlay 包）；清理只删 managed 且不在目标内的项；
- `quarantine`：`{ "<pkg>": { version, at, reason } }`，启动探测明确失败后隔离；**版本相同才生效，插件版本变化自动失效**；
- `overlayEntries`：上次成功写入 overlay 的禁用条目（用于判断是否有变更）；
- `lastApply`：`{ at, fingerprint, bundles, quarantined }` 摘要。

## 判定规则（优先级从高到低）

1. **网页版模板/必需**：`@deepseek-ai/dsh-base`、`@deepseek-ai/dsh-web-app`（模板固定包含）、`dsh-tray-bridge`（网页版服务自身依赖）→ `include`，不能被策略排除或清理。
2. **官方桌面专用内置表**（`lib/web-profile-compat/builtin.json`）→ `skip`，策略不可越过。当前仅收 DSH 官方包：`@deepseek-ai/dsh-desktop-host`、`@deepseek-ai/dsh-office-frame-forwarding-bundle`。只允许官方包、随 DSH 版本维护，**不得加入任何个人/第三方插件名**。
3. **硬跳过**：解析不到 `package.json`（`missing-manifest`）；没有 `dsh.bundle` 声明（`not-a-bundle`）；依赖 `electron` 或 `@deepseek-ai/dsh-desktop-host`（`desktop-only-dependency`）；`dsh.bundle.platforms` 不支持当前平台（`unsupported-platform`）。
4. **隔离名单**：`state.quarantine[name]` 且版本匹配（无版本或同版本）→ `skip`（`quarantined`）。
5. **用户策略 `exclude`** → `skip`（`policy-excluded`）。
6. **插件元数据 `dsh.webProfile.compatible === false`** → `skip`（`metadata-incompatible`，文案用元数据 `reason`）。
7. **用户策略 `include`** → `include`（`policy-included`）。也可把桌面 `dependencies` 中已解析、但桌面未启用的 bundle 拉进候选。
8. **插件元数据 `compatible === "probe"`** → `probe`（`metadata-probe`）。
9. **插件元数据 `compatible === true`** 或 **`dsh.client.platform === "web"`** → `include`。
10. **`dsh.client.platform` 存在且不是 `"web"`** → `skip`（`non-web-platform`）。
11. **其余（无 web 客户端声明）** → `probe`（`probe-unverified`）。`apply` 时进入 trial 并在真实宿主探测。

分类之后的附加检查（仅对 `include` / `probe` 候选）：

- **依赖来源**：安装目录（`resources/app/...` 或 packed `app.asar`）提供的 bundle 不写依赖；profile 来源的 bundle 必须在桌面 profile `dependencies` 里有来源，否则降级 `skip` `missing-dependency-spec`。`link:` / `file:` 相对路径按桌面 profile 目录解析成绝对路径并统一正斜杠；其余 spec 原样保留。`dsh-tray-bridge` 优先沿用 web 现有 spec。
- **DSH 版本兼容需求**：与 DSH app-boot 的 `evaluatePluginCompatibility` 同口径（有 `engines.dsh` 则只看它，否则看 `@deepseek-ai/dsh*` peerDependencies；`workspace:^`/`~`/`*` 视作当前运行时；预发布参与匹配）。不满足且 web profile 的 `compatibility.json` 没有精确豁免 → action=`needs-exemption`，不进入目标，plan 给出官方授权命令（见下文）。
- 畸形 `dsh.webProfile` 元数据 → 忽略该元数据并给 warning，不崩溃。

## 插件作者元数据：`dsh.webProfile`

插件在 `package.json` 的 `dsh.webProfile` 可选声明网页版兼容性：

```json
{
  "name": "example-plugin",
  "version": "1.2.0",
  "dsh": {
    "bundle": { "patch": "./cordis.patch.yml" },
    "webProfile": {
      "compatible": true,
      "excludeEntries": ["example-legacy-entry"],
      "reason": "旧入口在 web 不可用，已由 overlay 禁用"
    }
  }
}
```

- `compatible`：`true`（可进网页版）、`false`（不适用于网页版，`skip`）、`"probe"`（需要启动探测）；省略时按 `dsh.client.platform` 与默认探测规则判定。
- `excludeEntries`：字符串数组，仅在该包进入目标（`include`/`probe`）时把这些 loader 条目 id 写入 overlay bundle 禁用；`dsh.client.platform==="web"` 等默认 include 的插件也可用。
- `reason`：可选说明，`false` / `"probe"` 时作为展示文案。
- 类型不合法（例如 `compatible: "yes"`）整段元数据按未声明处理并给 warning。

## 用户策略：`<DSH_HOME>/web-profile-compat/policy.json`

```json
{
  "version": 1,
  "include": ["example-plugin"],
  "exclude": ["another-plugin"],
  "excludeEntries": ["legacy-entry-id"]
}
```

- 字段都可省略；值必须是非空字符串数组（自动去空白、去重）；非法 JSON 或类型在 plan/apply/status 里直接报错（status 把错误放进 `policyError`）。
- `exclude` 先于 `include`；模板/必需、内置表、硬跳过、隔离名单都先于策略。
- `excludeEntries` 是**全局**的 web 入口级禁用列表，始终写入 overlay（与元数据的 `excludeEntries` 合并去重）。
- `include` 对不在桌面 `dsh.profile.bundles` 里的名字：会从桌面 `dependencies` 已解析的包清单里找 manifest，并作为候选分类（`policyOnly`）。

## 目标配置

- **bundles 顺序**：模板（`base` → `web-app`）→ 必需（`dsh-tray-bridge`）→ `include`（按桌面候选顺序）→ `webLocal`（web 已有、不在 managed 的条目，保留原顺序）→ overlay 包（仅当有禁用条目）。
- **trial**：与目标相同，但额外包含 `probe` 候选。`apply` 总是按 trial 执行与探测；探测成功后 `probe` 候选成为正式受管项。
- **webLocal 保留**：web profile 里不是我们 managed 的 bundle/依赖一律保留（即使它的名字恰好是桌面候选且被判定 `skip`，也只给 warning 不删除）。
- **managed 清理**：上一次 managed、这次不再在目标内的 bundle/依赖会被移除（含已不需要的 overlay 包）。
- **依赖**：保留 web 现有未受管依赖；受管依赖按当前 spec 更新/清理；`include`/`probe` 的 profile 来源插件写入归一化 spec；overlay 包使用 `link:<overlay 绝对路径>`。
- 目标完全一致（bundles/deps/managed/overlay 条目）时 `hasChanges=false`，`apply` 直接返回“已对齐，无需变更”，不运行 install/探测。

## overlay bundle

- 包名 `dsh-web-profile-compat-overlay`，位于 `<DSH_HOME>/web-profile-compat/overlay/`。
- `package.json` 声明 `dsh.bundle.patch: "./cordis.patch.yml"`；patch 内容为每个条目：

```yaml
- id: legacy-entry-id
  disabled: true
```

- 依赖 spec 是 `link:<绝对路径正斜杠>`；web `dsh.profile.bundles` 末尾追加 overlay 包名，需要官方 `dsh plugin --profile web install` 把它链接进 profile `node_modules` 才可被 DSH 解析（bundle 解析先安装目录、后 profile 目录）。
- DSH 的层级顺序：各 bundle patch 按 `dsh.profile.bundles` 顺序应用 → 用户 `cordis.patch.yml` → `$DSH_HOME/cordis.patch.yml` → 启动 `--patch`。**用户 patch 在 bundle 之后，可以覆盖 overlay 的禁用**；本方案不修改用户 patch、不修改第三方插件、不依赖旧 supervisor `--patch`。
- 无禁用条目时 overlay 文件被清理、依赖与 bundle 条目一并移除。

## apply 流程、锁与单槽事务

1. **取锁**：`lock.json`（属主 token + pid）；活跃锁 → `lock-busy`；陈旧锁原子回收。
2. **残留事务检查**：`transaction/` 存在（ready 或不完整）→ 拒绝 `needs-recover`，提示先 `recover`。
3. **网页版服务检查**：`tray-bridge/web-service.json` 或 `web-service-supervisor.json` 中 pid 存活**且命令行身份校验通过**（复用更新握手的 `processCommandMatches`：supervisor 含 `supervisor.mjs`、宿主含 `--profile web`）才视为运行中 → 默认拒绝 `web-service-running`（HTTP 409）。PID 存活但身份不匹配（PID 被复用）按陈旧状态忽略，不视为运行中，也不终止进程；身份查询不可用（`null`）时保守按运行中处理。带 `--stop-service`（CLI `--stop-service`、host 路由 body `{stopService:true}` 与客户端「网页版插件兼容」区块的「停止网页版服务并应用」按钮均支持；也可先手动停服）时只对身份校验通过的 web 服务 pid 执行 `taskkill /T /F` 并清理对应状态文件，**不影响桌面版进程**；身份不匹配 → 不终止进程、仅清理陈旧文件；身份不可校验 → 拒绝 `stop-service-failed` 且不清理状态文件。
4. **单槽事务快照**：建 `transaction/` → 复制 web `package.json`、`pnpm-lock.yaml`、`state.json`、overlay 两个文件（记录原本是否存在）→ 最后原子写 `tx.json`。没有 `tx.json` 的残留目录视为未完成（当时尚未改配置），`recover` 直接丢弃。
5. **写配置**：生成/清理 overlay 文件 → 原子写 web `package.json`（保留其他字段；缺失时创建 `{ name: "dsh-profile-<webProfile>", private: true }` 风格的清单）。
6. **官方 install**：`dsh plugin --profile <webProfile> install`。`plugin` 类命令优先使用官方桌面 CLI shim `@deepseek-ai/dsh-desktop-host/lib/cli.js`（packed 为 `resources/app.asar/...`，unpacked 为 `resources/app/...`，与 `resources/runtime/cli/bin/dsh.cmd` 同源）——它通过 `runCli({ packageManager })` 使用 DSH 安装自带的 pnpm，普通用户机不需要 PATH 上有 pnpm；仅当桌面 CLI shim 缺失时回退 `@deepseek-ai/dsh/lib/bin.js`（该路径要求 PATH 上有 pnpm）。有桌面端 exe 时用 `<exe> --expose-internals <cli> plugin ...` + `ELECTRON_RUN_AS_NODE=1` + `DSH_HOME`（兼容 packed `app.asar`）；否则仅 unpacked 布局回退 `process.execPath`。install 输出有超时（默认 180s；超时后杀进程树并兜底强制结束等待），失败 → 回滚。
7. **启动探测**（apply 才探测，plan 只读）：
   - 取临时随机 loopback 端口，启动真实 web 宿主（同 exe/cli，`--profile web --no-open --host 127.0.0.1 --port <p>`，附加 `DSH_TELEMETRY_DISABLED=1` 减少副作用）；
   - 轮询 loopback HTTP 就绪（任何响应）或进程退出/超时（默认 70s，与既有网页版就绪等待一致）；就绪判定后若发现临时宿主自身已以非零码退出（例如端口被其他进程占用导致 `EADDRINUSE`，HTTP 探活命中其他进程），按基础设施失败处理（`ready` 不参与 `ok`）；采集 stdout+stderr 上限 256 KiB；
   - 只解析明确点名的失败包：`dsh: skipping profile bundle "<pkg>" ...` 与 `dsh: cannot resolve profile bundle "<pkg>" ...`；
   - 探测前后快照并恢复 `<DSH_HOME>/tray-bridge/web-service.json`（真实宿主可能写它，避免覆盖正在运行服务的状态）；
   - 结束（无论成败）终止临时宿主进程树；
   - 日志尾部输出前对 `?token=`/`access_token=` 打码。
8. **判定**：
   - HTTP 就绪且日志无失败点名 → 成功。写 `state.json`（managed / overlayEntries / lastApply），删除事务目录（不保留历史备份）。
   - 日志点名且点名包在当前 trial 的受管候选（非模板/必需、非 overlay）内 → **只隔离这些包**：回滚（恢复快照 + 重跑官方 install 对齐 node_modules + 清事务）→ 把隔离项写入 `state.json` → 重新规划并重试（默认最多 4 次）。多次失败全部隔离后仍不成功才报 `probe-failed`。
   - 日志点名了不可归因的包、HTTP 未就绪、超时、端口占用、进程提前退出、探测抛异常等**基础设施/未归因错误** → 回滚并报 `probe-failed`，**不隔离任何插件**。
9. **失败回滚**：恢复事务快照文件 → 重跑官方 install 对齐 node_modules → 清事务。若对齐 install 也失败 → 保留事务并报 `rollback-install-failed`，由 `recover` 重试。
10. **崩溃残留**：任何一步崩溃后 `transaction/` 仍在（`tx.json` 记录 `webProfile` 名，恢复/对齐按事务记录的 profile 执行；目标路径按 `dshHome + webProfile + 固定 key 白名单` 重建，不信任 `tx.json` 里的任意 source 字段）；`recover` 恢复快照 → 官方 install → 成功后删事务（幂等，可重复执行）。`recover` 在网页版服务运行时同样拒绝（除非显式 `--stop-service`）。

## needs-exemption：不自动继承 desktop 豁免

DSH 的版本豁免是 **per-profile 显式风险授权**。本方案不读取/复制 desktop `compatibility.json`：插件 DSH 版本需求与当前运行时不符且 web profile 没有精确 `name@version → [runtime]` 豁免时，plan 的该决策为 `needs-exemption` 并输出官方命令：

```text
dsh plugin --profile web allow-version <name>@<version> --dsh-version <runtime> --accept-risk
```

（或通过插件管理器界面授权同一豁免）。用户在 web profile 显式授权后，再次 `plan` 该插件按 `include`/`probe` 正常进入目标；未被授权的不会被带入，也不会被探测误隔离。

## CLI

```text
node scripts/web-profile-compat.mjs <plan|status|apply|recover> [选项]
```

选项：`--json`、`--stop-service`（apply/recover）、`--dsh-home <dir>`、`--install-root <dir>`、`--desktop-profile <name>`（默认 `desktop`）、`--web-profile <name>`（默认 `web`）、`-h/--help`。

- 退出码：0 成功；1 失败（错误写到 stderr：`dsh-web-profile-compat (code): message` 或 `dsh-web-profile-compat: message`）。`--json` 时 stdout 只有 JSON。
- 常见错误码：`lock-busy`、`transaction-exists`、`needs-recover`、`web-service-running`、`stop-service-failed`、`install-spawn-failed`、`install-failed`、`rollback-install-failed`、`recover-failed`、`probe-failed`。
- `status --json` 输出 `{ ok, dshHome, dataDir, policy, policyError, state, transaction: { exists, state }, lock, serviceRunning, service }`。

## 托盘桥 host 路由与详情页区块

仅在桌面分支（`profileContext.name !== "web"`）注册，默认登录鉴权 + loopback 守卫（`allowRequest`）：

| 路径 | 方法 | 说明 |
|---|---|---|
| `/api/dsh-tray-bridge/web-compat/plan` | GET/HEAD | 只读计划；懒加载 `lib/web-profile-compat/engine.js` |
| `/api/dsh-tray-bridge/web-compat/apply` | POST | body `{ stopService?: boolean }`；冲突类错误 409，其余 500；错误体 `{ ok:false, code?, message }` |
| `/api/dsh-tray-bridge/web-compat/recover` | POST | body `{ stopService?: boolean }` |

`client.js` 的 `WebCompatSection`（`plugins.detail.section` 内嵌）挂载时**不自动请求**；点击「查看计划」才 GET plan；「应用到网页版」/「恢复上次失败」POST 后（超时 5 分钟）刷新计划并显示隔离名单/提示/错误。

## 已知边界

- 探测只验证 web 宿主能在 trial 配置下启动就绪且日志未点名 bundle 级加载失败，不等于对插件所有功能面（客户端组件、运行时交互）做完整兼容性测试；需要更严格验证的插件可在元数据声明 `compatible: "probe"` 或用户用策略排除。
- overlay 在用户 `cordis.patch.yml` 之前应用，用户 patch 可覆盖其禁用；本方案不修改用户 patch。
- 不修改第三方插件；profile 来源插件的可重装性取决于桌面 `dependencies` 的来源 spec（`link:`/`file:` 归一化为绝对路径；离线包需本机可访问）。
- 客户端区块对 apply/recover 的 fetch 超时为 5 分钟；服务端最坏耗时（多轮 install 180s + probe 70s + 回滚对齐 install 180s）可能超过该值，超时后宿主仍可能继续在后台执行并持有锁，请稍后点「查看计划」确认，确认完成前不要重复 apply（必要时用 `status` 查看锁/事务）。后续可加服务端总时间预算或异步任务状态接口。
- 不自动继承 desktop 版本豁免；需在 web profile 通过官方 `allow-version` 或插件管理器显式授权。
- 已有隔离条目在插件版本变化后自动失效；也可手动编辑/删除 `state.json` 的 `quarantine`。
- 单槽事务：同时只允许一个事务快照；成功即删，不保留历史备份；`transaction/` + `lock.json` 是恢复依赖。
- 只支持主 `webProfile` 名（默认 `web`）；不处理自定义 DSH_HOME 多开并发（锁只在同一 `<DSH_HOME>/web-profile-compat/` 下生效）。
- 产品代码、内置表、测试 fixture 不含本机个人插件名；测试全部使用合成插件名。

## 开发与测试

- 模块：`lib/web-profile-compat/`（constants / semver / policy / builtin.json / overlay / planner / fsutil / transaction / state / asar / snapshot / probe / runtime / engine / index）。
- CLI：`scripts/web-profile-compat.mjs`；UI：`client.js` 的 `WebCompatSection`；host 路由：`lib/index.js`。
- 测试：`test/web-profile-*.test.mjs` 覆盖规则、规划器、事务/锁、asar/snapshot、probe 解析、runtime（注入 spawn/http）、engine 集成（临时 `DSH_HOME` fixture）、CLI；UI 组件用例在 `test/client.test.mjs`，host 路由用例在 `test/host.test.mjs`。
- `npm test`（先运行 `scripts/check.mjs` 进行语法与 JSON 自检）应全部通过，且无 `[dsh-tray-bridge]` 警告输出。
