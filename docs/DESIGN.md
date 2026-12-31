# dsh-tray-bridge 设计

> 适用版本：0.3.10 · 目标宿主：DSH Desktop `>=0.3.0-0 <0.4.0 || >=0.4.0-0 <0.5.0-0`（Windows）

## 1. 解决什么问题

DSH 官方托盘只有「打开 / 退出」两项，而插件跑在 host 子进程里，拿不到 `electron.Tray`。本插件给官方托盘增加三项（新建会话 / 在浏览器打开 GUI / 重启 DeepSeek Harness），并负责把「壳内桥」安装进 DSH 安装目录、在 DSH 更新覆盖后提示重新启用。

入口统一在 **插件 → 托盘桥** 详情页。网页版 profile 的设置中保留「托盘桥」页面，仅用于查看和停止按需网页版服务。

## 2. 组件与职责

| 组件 | 运行位置 | 职责 |
|---|---|---|
| `lib/index.js` | DSH host 子进程 | 按 `profileContext.name` 分流 desktop / web；注册路由、生成 `/state`、编排启用 |
| `lib/tray-bridge.js` | host | 写 `shell-bridge.json`（token/origin/guiUrl/hostPid）；指令队列（`new-session`）与 `/tray/action` 校验 |
| `lib/installer.js` + `lib/install-lib.js` | host / helper | 解包 asar、补 `main.js` 与 CLI、复制桥模块、检查安装状态、失败回滚 |
| `lib/helper.js` | 脱离进程树的独立进程 | 等旧 DSH 退出 → 安装 → 重新启动 DSH → 等待心跳并写 journal |
| `lib/journal.js` | host / helper | `<DSH_HOME>/tray-bridge/` 路径、原子 JSON 读写、PID 判活 |
| `lib/host-util.js` | host | 路由守卫、logger、活跃任务计数、webserver origin/entry-url 收集 |
| `lib/web-service-host.js` | web profile 宿主 | 写 `web-service.json`、web `/state`、`/web/shutdown`、停服请求轮询、可选闲时退出 |
| `bridge/*.js` | Electron 主进程 | 托盘菜单挂钩与门控、三个动作、重启意图、日志、cookie 清理、网页版拉起/停服 |
| `client.js` | 浏览器半边 | 插件页三插槽（引导弹窗 / 徽章 / 详情区块）+ web 设置页 + `/poll` 指令轮询 + 共享状态 store |
| `service/supervisor.mjs` | 一次性 launcher | spawn `dsh --profile web` 宿主并转发日志；宿主退出后自身退出 |
| `scripts/web-service.mjs` | CLI | 写入配置/启动器、WMI 启动、状态查询、兜底 stop/uninstall |
| `lib/web-profile-compat/*` | host（懒加载）/ CLI | 通用网页版插件兼容（可选模块）：规则/规划/overlay/单槽事务/真实宿主探测/恢复；不改 `bridge/` 核心 |
| `scripts/web-profile-compat.mjs` | CLI | 网页版插件兼容 `plan/status/apply/recover`（JSON/文本输出） |

**复制边界**：`bridge/` 下的 10 个模块会被整体复制到 `<DSH安装目录>/resources/app/lib/dsh-tray-bridge/`，由 `lib/install-lib.js` 的 `BRIDGE_MODULE_FILES` 清单管理（测试校验与目录一致）。它们不能 import `lib/`；常量重复（如 `SHELL_STATE_FILE`）由测试固定校验同值。新增/改名桥模块会改变安装副本，用户需重新启用。安装器还会在同一目录写入 `installed.json`（`{version,pluginVersion,installedAt}`）记录安装时的插件版本；它只是元数据，不参与漂移判定（漂移仍按 10 个模块逐字节比对）。

## 3. 关键流程

### 3.1 首次启用 / 更新后重新启用

```
用户点「启用托盘桥并重启 DSH」
  → host /enable：检查活跃任务(非 force 时 409) → 写 request.json + journal(pending)
  → spawn 脱离进程树的 helper
  → helper：等旧 main/host 退出（必要时 taskkill /PID，不带 /T）
  → 安装（解包 asar → 归档改名 → 先原子写无 import 的 base main.js → 替换模块目录 → 原子补 CLI → 最后原子写回带 import 的 main.js；文件锁退避重试）
  → 拉起 DSH → 等 bridge.log 出现新心跳 → journal verified（失败则 failed，并尽量拉起 DSH）
```

- 安装前 `inspectBridge` 的判定顺序：**先看 `app.asar`**（存在即未启用，旧解包目录不算数）；解包目录存在桥标记时，还会校验 `main.js` 片段精确匹配、10 个桥模块与插件包逐字节一致、两处 CLI 补丁完好（见 §4）。
- 安装严格顺序与原子写：`main.js` 的 base（无 import，且写备份前断言不含本桥 marker）先原子写入 → 模块目录替换 → 两处 CLI 补丁原子写（先写 `.before-dsh-tray-bridge` 备份）→ 最后原子写回带 import 的 `main.js`（均为同目录临时文件 + rename）。中途崩溃/断电时 `main.js` 最多是不带 import 的官方原样，DSH 仍能正常启动。
- `main.js` 严格匹配：marker 在但片段不是逐字匹配（`removeBridgeSnippet` 失败）时 `insertBridgeSnippet` 返回 error，`installBridge` 在写任何备份前直接拒绝，不猜测重写。
- 安装任一步失败都回滚：恢复 `main.js`/CLI、恢复安装前的桥模块目录（替换前把旧目录改名为 `dsh-tray-bridge.before-dsh-tray-bridge`，失败时删本次新目录并改回）、把 `app.asar` 改回原名；成功后再清理备份目录。`removeBridge` 仅在备份存在、可读且不含 marker 时恢复备份，否则精确切掉当前片段。
- `extractAsar` 加固：`readAsarHeader` 校验文件大小、`headerSize`（≥8、≤ `fileSize-8`、≤ 64 MiB）、`jsonLength`、两次 `readSync` 不短读与 JSON 根为对象，截断/损坏归档抛错回滚而不是零填充；条目路径经 `resolveSafeEntryPath` 拒绝空段、`.`/`..`、反斜杠、冒号/盘符与逃出目标目录的绝对路径（unpacked 源路径同样校验）。
- `journal.phase`：`pending → killing → installing → launched → verified | failed | unverified`。host 只在相关 phase、journal 更新时间 <30 分钟、且 helper 存活（或更新时间 <15s）时回报「正在启用…」；helper 每次安装重试刷新 `installingAt`，终态清空 `helperPid`。拉起 DSH 未返回有效 PID（非正整数）直接 failed；心跳等待传入 `isAlive(launchedPid)`，新进程提前退出时立刻结束等待并写 unverified（消息指明进程已退出），不再空等超时。

### 3.2 停用 / 重新启用（运行时门控）

- 判定条件：`shell-bridge.json` 存在且 `hostPid` 存活。
- 停用插件 → host effect 清理删除状态文件 → 壳内桥 750ms 轮询发现不活跃 → 把官方原件菜单设回（两项）。
- 重新启用插件 → host 重新写状态文件 → 轮询用官方菜单模板重建副本并插入三项。
- host 启动期有界重试：webServer/loader 就绪前立即尝试发布状态，之后每 500ms 重试、最多 30s，直到桥运行且已鉴权 `guiUrl` 写入；重试期间同类写盘失败告警只记首次，截止时汇总 warn 一次。
- Electron `Menu` 没有删除 API，所以永远保留官方传入的 `stockMenu` 原件，只在副本上插入。
- 卸载清理：插件 effect 释放（dispose）时启动一次有界轮询；当 profile 的 `package.json` 依赖与 `dsh.profile.bundles` 都不再包含 `dsh-tray-bridge` 后，移除 `<profile>/node_modules/dsh-tray-bridge` 残留目录项。链接 / junction 只删除入口本身，不触碰目标目录；真实目录仅在 `package.json` 包名匹配时删除。

### 3.3 三个托盘动作

- **新建会话**：读 `shell-bridge.json` → 拉起主窗口 → POST `{origin}/api/dsh-tray-bridge/tray/action`（token）→ host 入队 → client `/poll` 取走 → `uiWorkspace.startSession()`。主窗口焦点获取失败时提示并直接返回，不 POST 入队。client 首次 poll 带 `&bootstrap=1`：host 该分支只读、不推进交付游标，响应含 `deliveredSeq`（当前已交付游标）；client 优先把游标对齐到 `deliveredSeq`（旧宿主无该字段时回退 `actionLastSeq`），未交付指令在下一次普通 poll 交付、不会被跳过；host 维护 `lastDeliveredSeq`，多个客户端相同/更旧游标只交付一次指令；`actionReset` 时重对齐。
- **在浏览器打开 GUI**：
  - 入口三态（`inspectWebServiceState`）：`live`（pid 活 + HTTP 探活有应答）→ 直接 `shell.openExternal(entryUrl)`；`absent`/`dead`（无有效状态文件或 pid 已死）→ 按需拉起；`unreachable`（pid 活但探活失败/超时）→ 用 `waitForExistingWebServiceEntry` 在 3 秒宽限内每 500ms 重试（不直接重复拉起）；宽限内变 live 则打开，仍无响应则**不重复拉起**、回退桌面宿主入口（桌面也没有时提示原因）；
  - 无活入口 → `await launchWebService()`（异步 PowerShell，异常被捕获，不阻塞主线程；WMI `Win32_Process.Create` → wscript → 一次性 launcher）→ `waitForWebServiceReady` 等入口就绪：整体超时 70s；从未见到存活的 supervisor（`web-service-supervisor.json` 的 pid）超过 15s 以「启动器未运行」提前失败；见过 supervisor 后其退出/消失则再读一次入口，仍无则提前以「启动器已退出」失败 → 打开；
  - 整个动作单飞（`openBrowserInFlight`）：快速双击复用同一 Promise，只走一次流程、只 `shell.openExternal` 一次；
  - 启动失败或超时（含 `unreachable` 宽限后仍无响应）→ 回退桌面宿主 `guiUrl`（`chooseWebEntry` 纯函数选择），写 `bridge.log` 并发送静默通知说明原因（不弹模态框）。
- **重启**：`restartIntent.arm()` → `app.quit()`；只有真正走到 `will-quit` 才 `app.relaunch()`。意图 15s 过期；`decorateTrayMenu` 用 `wrapOfficialQuitClick` 包装官方退出菜单项（幂等），点击时先同步 `restartIntent.disarm()`（不触发 `onExpire`，异常吞掉不阻断退出），所以取消确认后再点官方「退出」就是退出，不会把下一次退出变成重启；包装失败只记日志，不影响已插入的三项。

失败隔离：托盘动作同步/异步异常都写 `bridge.log` 并弹一次警示框；壳内所有钩子都用 try/catch 包住，不让壳崩。

### 3.4 按需网页版服务

- launcher 只 spawn `dsh --profile web --no-open --host 127.0.0.1 --port 3080`，把日志写到 `web-service.log`（token 打码，256 KiB 封顶）；宿主退出后 launcher 退出，不自动重启、不登录自启。
- launcher 单实例、CLI 启动/停服判定对记录 pid 做 `Win32_Process` 命令行身份校验（launcher 含 `supervisor.mjs`、宿主含 `--profile web`）：身份明确不匹配（PID 复用）按陈旧处理，查询不可用（`null`）保守处理（按已运行/拒绝停服）。
- `web-service.mjs install` 生成的 `web-service-launch.vbs` 用 UTF-16 LE + BOM（FF FE）编码，兼容非 ASCII 路径（Windows Script Host 不识别无 BOM 的 UTF-8，会乱码静默失败）。
- web profile 的宿主插件写 `web-service.json`（含 `origin/entryUrl/pid/supervisorPid/startedAt`），并注册：
  - `GET /api/dsh-tray-bridge/state`：`{ok,mode:"web",status:"web",version,hostPid,pid,origin,activeWork,liveClient,autoExitWhenPageClosed,idleGraceMs,installRoot}`
  - `POST /api/dsh-tray-bridge/web/shutdown`：`{force?}`；有活跃任务且非 force → 409；成功 → 200 `{ok:true,stopping:true}` 并调官方 `appExit(0)`；`appExit` 不可用 → 500 `{ok:false,error:"exit-unavailable"}`（不锁死，可重试）。
- 每 500ms 消费 `web-service-stop.json`（更新握手写），放行规则同上（`force=true` 无条件）。
- 可选 `autoExitWhenPageClosed`（默认关）：用官方 `typertGateway.hasLiveClient()` + `countActiveWork()===0` + 连续断连 ≥60s 才优雅退出。
- 客户端在 web 模式注册「托盘桥」设置页：显示「网页版服务 / 运行中」和「退出网页版服务」。确认停服后本地快照保持 `stopping`，轮询不再把界面打回“运行中”或报错。

### 3.5 更新握手

`autoUpdater.quitAndInstall` 前同步调用 `requestGracefulStopSync()`：先用一次 PowerShell 批量查询 `Win32_Process` 校验候选 PID 命令行（launcher 含 `supervisor.mjs`、宿主含 `--profile web`）并按各自 marker 校验后再去重，不匹配视为 PID 复用并清理陈旧状态；查询不可用（三态 `null`）且没有已验证目标时保留状态文件、不发停服也不强杀。随后原子写入 stop 文件（tmp+rename）等 web 宿主优雅退出（宽限次数 `ceil(graceMs/pollMs)`，`graceMs=0` 不等待）；仍有残留才 `taskkill /PID /T /F`，按最终存活结果报告 `killedPids` / `remainingPids`，全部消失才清理状态文件。普通退出不影响网页版。
- 网页版探活统一用 `bridge/web-service-state.js` 的 `probeHttpUrl`（`node:http`/`node:https`，收到响应头即成功），不受 WHATWG `fetch` 的 6000/10080 等禁用端口限制；托盘按需拉起用异步 PowerShell（`launchWebService`），不阻塞 Electron 主线程；`scripts/web-service.mjs` 的 `open` 用 `rundll32.exe url.dll,FileProtocolHandler` 传参，不经 `cmd.exe`。

### 3.6 网页版插件兼容（可选模块，`lib/web-profile-compat/`）

- **边界**：独立模块，托盘桥核心（`bridge/*.js`、3 个托盘动作、按需网页版、更新握手）不引用它；`lib/index.js` 只在请求时动态 `import("./web-profile-compat/engine.js")`。不改第三方插件、不改用户 `cordis.patch.yml`、不改 desktop profile；不随托盘桥启动自动同步、不做设置同步/HMR/长期备份。
- **纯规划**：`snapshot.js` 读取 desktop/web profile 清单与 bundle manifest（安装目录 anchor 优先、profile 次之；packed `app.asar` 经 `asar.js` 读取），`planner.js` 按优先级（模板/必需 → 官方桌面专用内置表 → 硬跳过 → 隔离名单 → 策略 exclude → 元数据 false → 策略 include → 元数据 probe → 元数据 true / web 客户端 → 非 web 平台 → 其余 probe）+ DSH 版本兼容需求（web 豁免，不继承 desktop）生成 `desired`（不含 probe）与 `trial`（含 probe）及 `hasChanges`/`fingerprint`。`plan()` 只读。
- **overlay**：include/probe 的元数据 `excludeEntries` 与策略全局 `excludeEntries` 合并去重写 `<DSH_HOME>/web-profile-compat/overlay/`（本地 bundle 包，`dsh.bundle.patch` 为 `- id: <entry>\n  disabled: true`），web 依赖用 `link:<绝对路径>`，bundle 名追加到 `dsh.profile.bundles` 末尾（用户 `cordis.patch.yml` 在其后应用，可覆盖）。
- **apply**：`lock.json`（属主 token + pid，陈旧锁 rename 原子回收）→ 拒绝残留事务（提示 `recover`）→ 检测 web 服务在运行则默认拒绝（`--stop-service` 才只停 web 服务 pid）→ 单槽 `transaction/` 快照（web `package.json`/`pnpm-lock.yaml`、`state.json`、overlay 两文件；最后写 `tx.json` ready 标记）→ 写 overlay 与 web 清单 → 官方 `dsh plugin --profile web install`（有桌面 exe 时 `--expose-internals <cli>` + `ELECTRON_RUN_AS_NODE=1`，兼容 packed/unpacked）→ 随机端口真实 web 宿主探测（`DSH_TELEMETRY_DISABLED=1`；探测前后快照/恢复 `tray-bridge/web-service.json`；只解析 `skipping profile bundle` / `cannot resolve profile bundle` 点名的包）→ 成功提交 `state.json` 并删事务；点名且属 trial 受管候选的包隔离并重试（有限次数）；基础设施/未归因失败回滚且不隔离；回滚 = 恢复快照 + 重跑官方 install 对齐 `node_modules` + 清事务（对齐失败保留事务）。
- **recover / status**：`recover` 恢复快照 → 官方 install → 清事务（幂等；服务运行中拒绝）；`status` 只读摘要（policy/state/事务/锁/服务）。
- **UI/路由**：`lib/index.js` 桌面分支懒加载注册 `GET /web-compat/plan`、`POST /web-compat/apply`、`POST /web-compat/recover`（默认鉴权 + loopback；冲突类 409，其他 500，`{ok:false,code,message}`）；`client.js` 的 `WebCompatSection` 嵌入 `plugins.detail.section`，挂载不自动请求，点击才读计划/应用/恢复（apply/recover 超时 5 分钟）；apply 遇 409 `web-service-running` 时提供「停止网页版服务并应用」按钮（重发 body `{stopService:true}`，只停网页端）。

## 4. 状态与数据

### 安装状态（`inspectBridge`）

| 状态 | 判据 | 界面 |
|---|---|---|
| `absent` | 有 `app.asar`，或解包目录无桥标记 | 未启用 |
| `legacy` | 只有旧 `dsh-cds` 标记（启用时会被剥离） | 未启用 |
| `installed` | 无 `app.asar`，`main.js` 带标记且片段精确匹配，10 个桥模块与插件包逐字节一致，两处 CLI 补丁均为 `already` | 已启用 |
| `outdated` | 有标记但 `main.js` 片段形状不可识别（`driftedSnippet`）、模块缺失/内容不一致（`missingModules`/`driftedModules`）、或 CLI 补丁缺失/被还原（`driftedCli`：`dsh launcher` / `dsh runtime resolution`） | 需要重新启用（文案区分版本升级 / 同版本内容不一致） |
| `unrecognized` | 不认识安装目录 / 读文件失败 | 找不到安装 |

桌面 `/state` 返回：`{ok,status,enabled,installState,installDetail,installedVersion,legacy,layout,pending,phase,message,activeWork,canEnable,version,installRoot,hostPid,mainPid,journalUpdatedAt}`。`installedVersion` 来自安装副本的 `installed.json`，旧安装没有该文件时为 `null`。桌面 `/state` 对 `inspectBridge` 结果按文件 size+mtime 签名缓存（覆盖 exe 候选、`app.asar`、`main.js`、`installed.json`、10 个桥模块目标与源文件、两个 CLI 文件）；`/enable` 仍实时体检，`inspectBridge` 本身无缓存。

### `<DSH_HOME>/tray-bridge/` 文件

| 文件 | 读/写方 | 说明 |
|---|---|---|
| `shell-bridge.json` | host 写 / 桥读 | `{version,token,origin,guiUrl,hostPid,updatedAt}`（0600） |
| `bridge.log` | 桥写 | 64 KiB 上限，超限截断前半并保留尾部；`bridge module imported` 心跳、`official tray menu extended with 3 items` 成功记录 |
| `request.json` | host 写 / helper 读 | 启用请求：attemptId、installRoot、exePath、hostPid、mainPid、dshHome |
| `journal.json` | helper 写 / host 读 | 启用状态记录：phase、attemptId、helperPid、launchedPid、message、时间戳 |
| `web-service.json` | web 宿主写 / 桥读 | 按需网页版入口（含 token） |
| `web-service-stop.json` | 桥写 / web 宿主消费 | 更新握手停服请求 `{force,requestedAt}` |
| `web-service-config.json`、`web-service-launch.vbs` | CLI 写 / WMI 拉起 | 网页版配置与隐藏启动器 |
| `web-service-supervisor.json`、`web-service.log` | launcher 写 | launcher pid、带打码日志 |

所有 JSON 写入均为同目录临时文件 + rename。

`<DSH_HOME>/web-profile-compat/`（可选模块，不写 `tray-bridge/`）：`policy.json`（用户手写策略）、`state.json`（managed/quarantine/overlayEntries/lastApply）、`lock.json`（属主 token 锁）、`transaction/`（单槽事务快照，成功即删）、`overlay/`（本地 overlay bundle）。详见 [`WEB-PROFILE-COMPAT.md`](WEB-PROFILE-COMPAT.md)。

## 5. Host 路由

| 路径 | 方法 | 宿主 | 鉴权与说明 |
|---|---|---|---|
| `/api/dsh-tray-bridge/state` | GET/HEAD | desktop / web | 默认登录鉴权 + loopback 守卫 |
| `/api/dsh-tray-bridge/health` | GET/HEAD | desktop | 同上；返回 `{ok,version,hostPid,mainPid}` |
| `/api/dsh-tray-bridge/enable` | POST | desktop | 同上；`{force?}`。已启用 → `200 {ok:true,already:true}`；活跃任务 → 409 `active-work`；成功 → 202 |
| `/api/dsh-tray-bridge/poll?afterAction=N[&bootstrap=1]` | GET/HEAD | desktop | 同上；普通返回 `{actions,actionLastSeq,actionReset}`；`lastDeliveredSeq` 保证多客户端单次交付，`bootstrap=1` 只读返回 `{actions:[],actionLastSeq,deliveredSeq,actionReset:false}`、不推进交付游标 |
| `/api/dsh-tray-bridge/tray/action` | POST | desktop | `auth:"anonymous"` + loopback + token；body `{token,action:"new-session"}`；超 4KB → 400 并 `connection: close` |
| `/api/dsh-tray-bridge/web-compat/plan` | GET/HEAD | desktop | 默认鉴权 + loopback；懒加载可选模块，只读计划 |
| `/api/dsh-tray-bridge/web-compat/apply` | POST | desktop | 默认鉴权 + loopback；body `{stopService?}`；冲突（`web-service-running`/`needs-recover`/`lock-busy`/`transaction-exists`/`stop-service-failed`）409，其余 500；错误体 `{ok:false,code?,message}` |
| `/api/dsh-tray-bridge/web-compat/recover` | POST | desktop | 默认鉴权 + loopback；body `{stopService?}`；恢复残留事务并重跑官方 install |
| `/api/dsh-tray-bridge/web/shutdown` | POST | web | 默认鉴权 + loopback；`{force?}` |

路由守卫统一由 `host-util.allowRequest` 处理（非 loopback 403、方法不允许 405）。loopback 判定检查 remoteAddress、Host、Origin、`sec-fetch-site`（反 CSRF，不是授权边界）。

## 6. Client 入口（`client.js`）

- **桌面端注册**：
  - `plugins.bundle.activation`（key `dsh-tray-bridge`）：打开插件开关后若壳内桥非 active，弹引导弹窗，可一键启用（409 时二次确认）。
  - `plugins.detail.badge`（id `dsh-tray-bridge.badge`）：详情页标题旁真实状态徽章。
  - `plugins.detail.section`（id `dsh-tray-bridge.section`）：作用说明 + 状态 + 启用/重新启用按钮，并内嵌 `WebCompatSection`（网页版插件兼容：查看计划 / 应用到网页版 / 恢复上次失败；挂载不自动请求，apply/recover fetch 超时 5 分钟）。
- **web profile**：`apply` 的 `/state` 模式探测与 `slots` 可用性解耦——无论 slots 是否存在都探测一次；`mode === "web"` 一律 `poller.stop()`；仅 slots 可用且未清理时追加注册 `settings.section`（网页版设置页）。
- 请求超时：`fetchJson` 默认 5s（`AbortSignal.timeout`，不可用时不附；调用方自带 signal 不覆盖）；`/poll` 每拍新建 signal（默认 5s，可由 `fetchTimeoutMs` 覆写），超时/失败释放 `inFlight` 后下一拍继续。
- bootstrap 游标：`createActionPoller` 首次 tick 带 `bootstrap=1`，优先对齐响应 `deliveredSeq`（旧宿主缺失/非法时回退 `actionLastSeq`），只增不减。
- 徽章与详情区块共用 `createBridgeStore` 的单次轮询与同一份快照；启用成功后立即同步为 pending，停服后保持 stopping。
- 纯逻辑（`interpretActionResponse`、`markEnablePending`、`markWebStopping`、`createBridgeStore` 等）都在 `__pure` 导出，`node --test` 直接覆盖。

## 7. 失败与回滚要点

- 安装器不改官方 `app.asar` 字节：先完整解包，再改名备份；失败时改名还原。
- 重装先原子撤下 `main.js` 的 import 再动模块/CLI，最后才写回带 import 的 `main.js`；任何中途失败/中断都不会留下悬空 import。`main.js` 备份写前断言不含 marker，`removeBridge` 遇到缺失/被污染的备份改为精确切片段而不是恢复坏文件。
- helper 的失败路径会写 `journal`（failed/unverified），并尽量重新拉起官方 DSH；拉起未返回有效 PID 直接 failed，心跳等待期间新进程退出则提前 unverified。
- journal 写入失败只记录日志，不影响启用结论，也不会重复启动 DSH。
- 壳内桥所有日志、清理与钩子均不得影响宿主运行：`bridge.log` 格式化与 I/O 失败静默忽略，日志对象提供 `log/warn/error`。
- CLI 两处补丁若已是旧 `dsh-cds` / `dsh-builtin-browser` 的同语义补丁，直接沿用不叠改。
- 旧 `dsh-cds` 的 `main.js` 片段在启用时被整段剥离；旧文件留着无害。

## 8. 实现约束

- **helper 的 Electron Node 模式带 ASAR 补丁**：spawn helper 必须设 `ELECTRON_RUN_AS_NODE=1` + `ELECTRON_NO_ASAR=1`，否则读 `app.asar` 报 ENOENT；重新拉起 DSH 时两个变量都要剥掉。
- **asar header 兼容与校验**：`offset` 可能为数字字符串，`extractAsar` 使用 `Number(offset)` 校验；`readAsarHeader` 先校验文件大小、`headerSize`（≤ `min(fileSize-8, 64 MiB)`）、`jsonLength` 与两次读取长度，条目路径拒绝 `..`/反斜杠/冒号/绝对路径。
- **WMI 启动**：DSH 工具命令在 `KILL_ON_JOB_CLOSE` Job 里，普通 spawn 的后代会被连带杀死；启动 launcher 必须经 `Invoke-CimMethod Win32_Process.Create` 创建 wscript。
- **VBS 启动器编码**：`web-service-launch.vbs` 必须写 UTF-16 LE + BOM（WSH 不识别无 BOM 的 UTF-8，中文用户名/目录会乱码静默失败）。
- **HTTP 请求体**：tray/action 限 4KB；超限断读必须回 `connection: close`，否则脏字节污染 keep-alive。
- **DSH 更新覆盖**：新 `app.asar` 回归后，旧解包目录是惰性目录；`inspectBridge` 必须先看 `app.asar`。

## 9. 已知边界与后续

- 非官方托盘 API：DSH 改 `main.js` 尾标、CLI 形状或托盘锚点时安装/挂钩会失败并留日志，需要适配。
- 仅识别本插件逐字片段：`main.js` 带 marker 但片段被改动/损坏时判 `outdated` 并拒绝自动重装，需人工检查或恢复官方 `main.js`。
- 只支持 Windows 桌面端。
- `removeBridge()` 已实现并有单测，但尚未接界面（目前只能停用或手动重装恢复 packed 布局）。
- 停服兜底按 pid `taskkill`：执行前通过 `Win32_Process` 校验命令行身份，PID 被复用时不会误杀；查询不可用（`null`）时保留状态文件且不发停服/不强杀，需人工或下次握手处理。
- web profile 默认不含桌面端其它插件/MCP；两个宿主同写一个 `DSH_HOME`，没有官方多实例锁（设计上互斥）。
- 网页版插件兼容（可选模块）：探测只验证 web 宿主能以 trial 配置启动就绪且日志未点名 bundle 级加载失败，不是完整功能兼容测试；不自动继承 desktop 版本豁免；overlay 可被用户 `cordis.patch.yml` 覆盖；不修改第三方插件与用户 patch；只处理主 `web` profile 名；单槽事务成功即删、不保留历史备份。
