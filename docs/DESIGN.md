# dsh-tray-bridge 设计

> 版本：0.3.5 · 目标：DSH Desktop 0.3.0（Windows）

## 1. 解决什么问题

DSH 官方托盘只有「打开 / 退出」两项，而插件跑在 host 子进程里，拿不到 `electron.Tray`。本插件给官方托盘增加三项（新建会话 / 在浏览器打开 GUI / 重启 DeepSeek Harness），并负责把「壳内桥」安装进 DSH 安装目录、在 DSH 更新覆盖后提示重新启用。

入口统一在 **插件 → 托盘桥** 详情页（0.3.2 起桌面端不再注册设置页）。网页版 profile 的设置里保留一个「托盘桥」页，只用于查看和退出按需网页版服务。

## 2. 组件与职责

| 组件 | 运行位置 | 职责 |
|---|---|---|
| `lib/index.js` | DSH host 子进程 | 按 `profileContext.name` 分流 desktop / web；注册路由、生成 `/state`、编排启用 |
| `lib/tray-bridge.js` | host | 写 `shell-bridge.json`（token/origin/guiUrl/hostPid）；指令队列（`new-session`）与 `/tray/action` 校验 |
| `lib/installer.js` + `lib/install-lib.js` | host / helper | 解包 asar、补 `main.js` 与 CLI、复制桥模块、检查安装状态、失败回滚 |
| `lib/helper.js` | 脱离进程树的独立进程 | 等旧 DSH 退出 → 安装 → 重新拉起 DSH → 等心跳写账本 |
| `lib/journal.js` | host / helper | `<DSH_HOME>/tray-bridge/` 路径、原子 JSON 读写、PID 判活 |
| `lib/host-util.js` | host | 路由守卫、logger、活跃任务计数、webserver origin/entry-url 收集 |
| `lib/web-service-host.js` | web profile 宿主 | 写 `web-service.json`、web `/state`、`/web/shutdown`、停服请求轮询、可选闲时退出 |
| `bridge/*.js` | Electron 主进程 | 托盘菜单挂钩与门控、三个动作、重启意图、日志、cookie 清理、网页版拉起/停服 |
| `client.js` | 浏览器半边 | 插件页三插槽（引导弹窗 / 徽章 / 详情区块）+ web 设置页 + `/poll` 指令轮询 + 共享状态 store |
| `service/supervisor.mjs` | 一次性 launcher | spawn `dsh --profile web` 宿主并转发日志；宿主退出后自身退出 |
| `scripts/web-service.mjs` | CLI | 写入配置/启动器、WMI 启动、状态查询、兜底 stop/uninstall |

**复制边界**：`bridge/` 下的 10 个模块会被整体复制到 `<DSH安装目录>/resources/app/lib/dsh-tray-bridge/`，由 `lib/install-lib.js` 的 `BRIDGE_MODULE_FILES` 清单管理（测试校验与目录一致）。它们不能 import `lib/`；常量重复（如 `SHELL_STATE_FILE`）由测试校验同值。新增/改名桥模块会改变安装副本，用户需重新启用。安装器还会在同一目录写入 `installed.json`（`{version,pluginVersion,installedAt}`）记录安装时的插件版本；它只是元数据，不参与漂移判定（漂移仍按 10 个模块逐字节比对）。

## 3. 关键流程

### 3.1 首次启用 / 更新后重新启用

```
用户点「启用托盘桥并重启 DSH」
  → host /enable：检查活跃任务(非 force 时 409) → 写 request.json + journal(pending)
  → spawn 脱离进程树的 helper
  → helper：等旧 main/host 退出（必要时 taskkill /PID，不带 /T）
  → 安装（解包 asar → 归档改名 → 补 main.js/CLI → 复制模块；文件锁退避重试）
  → 拉起 DSH → 等 bridge.log 出现新心跳 → journal verified（失败则 failed，并尽量拉起 DSH）
```

- 安装前 `inspectBridge` 的判定顺序：**先看 `app.asar`**（存在即未启用，旧解包目录不算数）。
- 安装任一步失败都回滚：恢复 `main.js`/CLI、恢复安装前的桥模块目录（替换前把旧目录改名为 `dsh-tray-bridge.before-dsh-tray-bridge`，失败时删本次新目录并改回）、把 `app.asar` 改回原名；成功后再清理备份目录。`extractAsar` 对条目做 `contentBase+offset+size <= 文件大小` 与 `readSync` 返回字节数校验，截断归档直接抛错回滚而不是零填充。
- `journal.phase`：`pending → killing → installing → launched → verified | failed | unverified`。host 只在相关 phase、账本更新时间 <30 分钟、且 helper 存活（或更新时间 <15s）时回报「正在启用…」；helper 每次安装重试刷新 `installingAt`，终态清空 `helperPid`。

### 3.2 停用 / 重新启用（运行时门控）

- 真值：`shell-bridge.json` 存在且 `hostPid` 活着。
- 停用插件 → host effect 清理删除状态文件 → 壳内桥 750ms 轮询发现不活跃 → 把官方原件菜单设回（两项）。
- 重新启用插件 → host 重新写状态文件 → 轮询用官方菜单模板重建副本并插入三项。
- Electron `Menu` 没有删除 API，所以永远保留官方传入的 `stockMenu` 原件，只在副本上插入。

### 3.3 三个托盘动作

- **新建会话**：读 `shell-bridge.json` → 拉起主窗口 → POST `{origin}/api/dsh-tray-bridge/tray/action`（token）→ host 入队 → client `/poll` 取走 → `uiWorkspace.startSession()`。client 首次 poll 带 `&bootstrap=1` 只对齐游标不补发历史（host 该分支只读、不推进交付游标）；host 维护 `lastDeliveredSeq`，多个客户端相同/更旧游标只交付一次指令；`actionReset` 时重对齐。
- **在浏览器打开 GUI**：
  - `web-service.json` 有效（pid 活 + HTTP 探活）→ 直接 `shell.openExternal(entryUrl)`；
  - 无活入口 → `await launchWebService()`（异步 PowerShell，不阻塞主线程；WMI `Win32_Process.Create` → wscript → 一次性 launcher）→ 轮询等入口就绪（≤70s）→ 打开；
  - 启动失败或超时 → 回退桌面宿主 `guiUrl`（`chooseWebEntry` 纯函数选择）。
- **重启**：`restartIntent.arm()` → `app.quit()`；只有真正走到 `will-quit` 才 `app.relaunch()`。意图 15s 过期，确认框被取消不会把下一次退出变成重启。

失败隔离：托盘动作同步/异步异常都写 `bridge.log` 并弹一次警示框；壳内所有钩子都用 try/catch 包住，不让壳崩。

### 3.4 按需网页版服务

- launcher 只 spawn `dsh --profile web --no-open --host 127.0.0.1 --port 3080`，把日志写到 `web-service.log`（token 打码，256 KiB 封顶）；宿主退出后 launcher 退出，不自动重启、不登录自启。
- web profile 的宿主插件写 `web-service.json`（含 `origin/entryUrl/pid/supervisorPid/startedAt`），并注册：
  - `GET /api/dsh-tray-bridge/state`：`{ok,mode:"web",status:"web",version,hostPid,pid,origin,activeWork,liveClient,autoExitWhenPageClosed,idleGraceMs,installRoot}`
  - `POST /api/dsh-tray-bridge/web/shutdown`：`{force?}`；有活跃任务且非 force → 409；成功 → 200 `{ok:true,stopping:true}` 并调官方 `appExit(0)`；`appExit` 不可用 → 500 `{ok:false,error:"exit-unavailable"}`（不锁死，可重试）。
- 每 500ms 消费 `web-service-stop.json`（更新握手写），放行规则同上（`force=true` 无条件）。
- 可选 `autoExitWhenPageClosed`（默认关）：用官方 `typertGateway.hasLiveClient()` + `countActiveWork()===0` + 连续断连 ≥60s 才优雅退出。
- 客户端在 web 模式注册「托盘桥」设置页：显示「网页版服务 / 运行中」和「退出网页版服务」。确认停服后本地快照保持 `stopping`，轮询不再把界面打回“运行中”或报错。

### 3.5 更新握手

`autoUpdater.quitAndInstall` 前同步调用 `requestGracefulStopSync()`：先用 `Win32_Process` 校验候选 PID 命令行（launcher 含 `supervisor.mjs`、宿主含 `--profile web`），不匹配视为 PID 复用并清理陈旧状态；查询不可用（三态 `null`）且没有已验证目标时保留状态文件、不发停服也不强杀。随后原子写入 stop 文件（tmp+rename）等 web 宿主优雅退出（宽限次数 `ceil(graceMs/pollMs)`，`graceMs=0` 不等待）；仍有残留才 `taskkill /PID /T /F`，按最终存活结果报告 `killedPids` / `remainingPids`，全部消失才清理状态文件。普通退出不碰网页版。
- 网页版探活统一用 `bridge/web-service-state.js` 的 `probeHttpUrl`（`node:http`/`node:https`，收到响应头即成功），不受 WHATWG `fetch` 的 6000/10080 等禁用端口限制；托盘按需拉起用异步 PowerShell（`launchWebService`），不阻塞 Electron 主线程；`scripts/web-service.mjs` 的 `open` 用 `rundll32.exe url.dll,FileProtocolHandler` 传参，不经 `cmd.exe`。

## 4. 状态与数据

### 安装状态（`inspectBridge`）

| 状态 | 判据 | 界面 |
|---|---|---|
| `absent` | 有 `app.asar`，或解包目录无桥标记 | 未启用 |
| `legacy` | 只有旧 `dsh-cds` 标记（启用时会被剥离） | 未启用 |
| `installed` | 无 `app.asar`，`main.js` 有标记，10 个桥模块与插件包逐字节一致 | 已启用 |
| `outdated` | 有标记但模块缺失/内容不一致 | 需要重新启用（文案区分版本升级 / 同版本内容不一致） |
| `unrecognized` | 不认识安装目录 / 读文件失败 | 找不到安装 |

桌面 `/state` 返回：`{ok,status,enabled,installState,installDetail,installedVersion,legacy,layout,pending,phase,message,activeWork,canEnable,version,installRoot,hostPid,mainPid,journalUpdatedAt}`。`installedVersion` 来自安装副本的 `installed.json`，旧安装没有该文件时为 `null`。

### `<DSH_HOME>/tray-bridge/` 文件

| 文件 | 读/写方 | 说明 |
|---|---|---|
| `shell-bridge.json` | host 写 / 桥读 | `{version,token,origin,guiUrl,hostPid,updatedAt}`（0600） |
| `bridge.log` | 桥写 | 64 KiB 上限，超出上限时保留尾部；`bridge module imported` 心跳、`official tray menu extended with 3 items` 成功标记 |
| `request.json` | host 写 / helper 读 | 启用请求：attemptId、installRoot、exePath、hostPid、mainPid、dshHome |
| `journal.json` | helper 写 / host 读 | 账本：phase、attemptId、helperPid、launchedPid、message、时间戳 |
| `web-service.json` | web 宿主写 / 桥读 | 按需网页版入口（含 token） |
| `web-service-stop.json` | 桥写 / web 宿主消费 | 更新握手停服请求 `{force,requestedAt}` |
| `web-service-config.json`、`web-service-launch.vbs` | CLI 写 / WMI 拉起 | 网页版配置与隐藏启动器 |
| `web-service-supervisor.json`、`web-service.log` | launcher 写 | launcher pid、带打码日志 |

所有 JSON 写入均为同目录临时文件 + rename。

## 5. Host 路由

| 路径 | 方法 | 宿主 | 鉴权与说明 |
|---|---|---|---|
| `/api/dsh-tray-bridge/state` | GET/HEAD | desktop / web | 默认登录鉴权 + loopback 守卫 |
| `/api/dsh-tray-bridge/health` | GET/HEAD | desktop | 同上；返回 `{ok,version,hostPid,mainPid}` |
| `/api/dsh-tray-bridge/enable` | POST | desktop | 同上；`{force?}`。已启用 → `200 {ok:true,already:true}`；活跃任务 → 409 `active-work`；成功 → 202 |
| `/api/dsh-tray-bridge/poll?afterAction=N[&bootstrap=1]` | GET/HEAD | desktop | 同上；返回 `{actions,actionLastSeq,actionReset}`；`lastDeliveredSeq` 保证多客户端单次交付，`bootstrap=1` 只读返回 `actions:[]` 不消费 |
| `/api/dsh-tray-bridge/tray/action` | POST | desktop | `auth:"anonymous"` + loopback + token；body `{token,action:"new-session"}`；超 4KB → 400 并 `connection: close` |
| `/api/dsh-tray-bridge/web/shutdown` | POST | web | 默认鉴权 + loopback；`{force?}` |

路由守卫统一由 `host-util.allowRequest` 处理（非 loopback 403、方法不允许 405）。loopback 判定检查 remoteAddress、Host、Origin、`sec-fetch-site`（反 CSRF，不是授权边界）。

## 6. Client 入口（`client.js`）

- **桌面端注册**：
  - `plugins.bundle.activation`（key `dsh-tray-bridge`）：打开插件开关后若壳内桥非 active，弹引导弹窗，可一键启用（409 时二次确认）。
  - `plugins.detail.badge`（id `dsh-tray-bridge.badge`）：详情页标题旁真实状态徽章。
  - `plugins.detail.section`（id `dsh-tray-bridge.section`）：作用说明 + 状态 + 启用/重新启用按钮。
- **web profile**：`apply` 拉一次 `/state`，`mode === "web"` 才追加注册 `settings.section`（网页版设置页）；清理先于响应返回则不注册。
- 徽章与详情区块共用 `createBridgeStore` 的单次轮询与同一份快照；启用成功后立即同步为 pending，停服后保持 stopping。
- 纯逻辑（`interpretActionResponse`、`markEnablePending`、`markWebStopping`、`createBridgeStore` 等）都在 `__pure` 导出，`node --test` 直接覆盖。

## 7. 失败与回滚要点

- 安装器不改官方 `app.asar` 字节：先完整解包，再改名备份；失败时改名还原。
- helper 的失败路径会写 `journal`（failed/unverified），并尽量拉起官方 DSH，不把用户留在关着的状态。
- 账本写入失败只记日志，不影响启用结论，也不会重复拉起 DSH。
- 壳内桥所有日志/清理/钩子都遵守“不影响宿主”：`bridge.log` 格式化与 I/O 失败被吞，日志对象提供 `log/warn/error`。
- CLI 两处补丁若已是旧 `dsh-cds` / `dsh-builtin-browser` 的同语义补丁，直接沿用不叠改。
- 旧 `dsh-cds` 的 `main.js` 片段在启用时被整段剥离；旧文件留着无害。

## 8. 实现约束与注意事项

- **helper 的 Electron Node 模式带 ASAR 补丁**：spawn helper 必须设 `ELECTRON_RUN_AS_NODE=1` + `ELECTRON_NO_ASAR=1`，否则读 `app.asar` 报 ENOENT；重新拉起 DSH 时两个变量都要剥掉。
- **asar header 兼容**：0.3.0-rc.2 的 `offset` 是数字字符串，`extractAsar` 用 `Number(offset)` 校验。
- **WMI 启动**：DSH 工具命令在 `KILL_ON_JOB_CLOSE` Job 里，普通 spawn 的后代会被连带杀死；启动 launcher 必须经 `Invoke-CimMethod Win32_Process.Create` 创建 wscript。
- **HTTP 请求体**：tray/action 限 4KB；超限断读必须回 `connection: close`，否则脏字节污染 keep-alive。
- **DSH 更新覆盖**：新 `app.asar` 回归后，旧解包目录是惰性目录；`inspectBridge` 必须先看 `app.asar`。

## 9. 已知边界与后续

- 非官方托盘 API：DSH 改 `main.js` 尾标、CLI 形状或托盘锚点时安装/挂钩会失败并留日志，需要适配。
- 只支持 Windows 桌面端。
- `removeBridge()` 已实现并有单测，但尚未接界面（目前只能停用或手动重装恢复 packed 布局）。
- 停服兜底按 pid `taskkill`：0.3.5 起 kill 前已用 `Win32_Process` 校验命令行身份，PID 被复用时不会误杀；查询不可用（`null`）时保留状态文件且不发停服/不强杀，需人工或下次握手处理。
- web profile 默认不含桌面端其它插件/MCP；两个宿主同写一个 `DSH_HOME`，没有官方多实例锁（设计上互斥）。
