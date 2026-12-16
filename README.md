# dsh-tray-bridge · 托盘桥

给 DeepSeek Harness 桌面版的官方系统托盘右键菜单加三项快捷动作（**不新增托盘图标**），另带按需启动的网页版服务与桌面更新握手停服。

```
打开 DeepSeek Harness
新建会话
在浏览器打开 GUI
重启 DeepSeek Harness
────────────
退出 DeepSeek Harness
```

- **版本**：0.3.6（变更记录见 [CHANGELOG.md](CHANGELOG.md)）
- **适配宿主**：DSH Desktop `>=0.3.0-0 <0.4.0`（Windows）
- **分发**：私有 GitHub 仓库 · [Release 下载包](https://github.com/axuan-1314/dsh-tray-bridge/releases/latest) · DSH 插件市场索引
- **许可**：MIT（见 [LICENSE](LICENSE)）

## 功能特性

- **三个托盘动作**：新建会话、在浏览器打开 GUI、重启 DeepSeek Harness；插在官方托盘「打开」之后、「退出」之前，只接管首末项都含 DeepSeek Harness 的官方菜单。
- **插件页统一入口**：在「插件 → 托盘桥」详情页查看真实状态（徽章 + 说明区块），一键启用 / 重新启用壳内桥，无需手动跑安装脚本。
- **按需网页版**：点「在浏览器打开 GUI」时才拉起独立的 `dsh --profile web` 宿主（`http://127.0.0.1:3080`），不常驻、不登录自启；桌面版退出后网页版仍可用。
- **更新握手**：DSH 桌面更新调用 `quitAndInstall` 前自动停掉网页版服务，避免安装器被占用的 exe 卡住。
- **网页版插件兼容（可选模块）**：按通用规则、插件自声明 `dsh.webProfile` 与用户策略 `policy.json` 把桌面启用的插件带入网页版；未知插件 apply 时自动 trial 并在临时端口启动真实 web 宿主探测，启动日志明确点名失败才隔离；单槽事务，失败/崩溃可 `recover`。不改用户 `cordis.patch.yml` 与第三方插件。详见 [`docs/WEB-PROFILE-COMPAT.md`](docs/WEB-PROFILE-COMPAT.md)。
- **零运行时依赖**：只用 Node 内置模块；浏览器半边只 `require("react")`；无构建步骤。

## 安装

### 方式一：从私有库索引安装（推荐）

1. DSH 打开 **插件 → 实验性插件 → 自定义插件索引**。
2. 进入 **发现 → 添加索引源**，填入：
   ```
   git+https://github.com/axuan-1314/dsh-tray-bridge.git
   ```
   （仓库为公开仓库，可直接拉取，无需额外访问凭据。）
3. 在发现页找到 **托盘桥**，点安装；索引文件是仓库根目录的 [`index.json`](index.json)。

### 方式二：下载包安装

1. 打开 [Releases](https://github.com/axuan-1314/dsh-tray-bridge/releases/latest) 下载：
   - `dsh-tray-bridge-0.3.6.tgz` —— 可安装的 npm 包（含运行所需文件与必要文档，不含测试与开发材料）；
   - `dsh-tray-bridge-0.3.6.zip` —— 完整源码包（含测试与设计文档）。
2. 在 DSH **插件 → 添加插件** 中填入压缩包路径或本地绝对路径安装。

### 方式三：本地开发（link）

```powershell
# 在 DSH 桌面 profile 的 cordis.patch.yml / bundle 依赖里 link 本仓
link:<本仓库路径>
```

## 使用

首次安装或 DSH 更新后，打开 **插件 → 托盘桥** 详情页，点 **「启用托盘桥并重启 DSH」**（打开插件开关时如未启用也会自动弹引导）：

1. DSH 会立即关闭并重新打开（有活跃任务时会先二次确认，请先保存草稿）。
2. 重新打开后，托盘右键菜单就有三项新增动作。
3. 插件开关保持开启是正常的：它只控制宿主插件（提供徽章与按钮），托盘三项是否生效取决于装进 DSH 安装目录的壳内桥。

> 桌面端没有独立的「设置 → 托盘桥」页。网页版（web profile）设置里保留「托盘桥」页，只用于查看和退出按需网页版服务。

### 验证生效

- 插件详情页徽章显示 `壳内桥已启用`，详情区块列出三项动作；
- 右键托盘 DeepSeek Harness 图标，可见完整的五项菜单。

## 三个动作

- **新建会话**：拉起 DSH 主窗口 → host 入队 → client 调 `uiWorkspace.startSession()`。client 首次 `/poll` 带 `bootstrap=1` 对齐服务端返回的已交付游标 `deliveredSeq`，未交付指令不丢；主窗口焦点获取失败时直接提示，不把请求入队。
- **在浏览器打开 GUI**：优先打开已运行的网页版入口（pid 活 + HTTP 探活）。已存在的网页版 pid 活着但探活超时，会在 3 秒宽限内重试且不重复拉起；宽限后仍无响应不重复启动、回退桌面入口。没有活入口时按需拉起一次网页版：启动器 15 秒未出现或提前退出会快速失败，整体最多等约 70 秒；快速双击只执行一次。启动失败或超时回退桌面宿主入口。
- **重启 DeepSeek Harness**：走官方 `app.quit()`；只有退出真正发生（`will-quit`）时才 `app.relaunch()`。取消确认后点官方「退出」不会误重启（菜单退出在官方点击前先撤销重启意图）。

## 按需网页版服务

- 不常驻、不登录自启。只有托盘点「在浏览器打开 GUI」且没有活入口时，才经 WMI/wscript 拉起一次性 launcher（`dsh --profile web`，固定 `http://127.0.0.1:3080`）。
- 网页版是独立进程：桌面版退出/崩溃不影响正在使用的网页版，桌面版同时运行也不互斥；两者共用同一个 `DSH_HOME`。
- 关闭浏览器标签默认**不会**自动停服务（若开启「页面关闭后自动退出」，所有页面关闭且无活跃任务约 60 秒后会优雅退出）。要停就在网页版设置页「托盘桥」点「退出网页版服务」（有活跃任务会先确认），或用 `node scripts/web-service.mjs stop` 兜底。
- 可选「页面全关后自动退出」（默认关）：在 `profiles/web/cordis.patch.yml` 覆盖 `dsh-tray-bridge` 的 `config.autoExitWhenPageClosed: true`（或环境变量 `DSH_TRAY_BRIDGE_WEB_AUTO_EXIT=1`）。条件：曾经在线过、连续断连 ≥60 秒、且无活跃任务。

管理命令（一般只用 `install` 和 `status`）：

```powershell
node scripts/web-service.mjs install [--cwd <工作区>] [--port 3080]
node scripts/web-service.mjs status | start | stop | restart | open | uninstall
```

首次启用网页版前，需要在 `profiles/web/package.json` 挂载本插件（`dependencies["dsh-tray-bridge"] = "link:<本仓>"`，`dsh.profile.bundles` 加 `dsh-tray-bridge`，然后 `pnpm install`），再执行 `web-service.mjs install`。

> 启动器 `web-service-launch.vbs` 只在执行 `web-service.mjs install` 时重新生成；从旧版本升级到 0.3.6 后需重新运行一次 `install`，才会得到 UTF-16 LE + BOM 编码的新启动器（修复非 ASCII 路径下乱码）。

> 网页版服务已在运行时再次 `install` 会先停掉旧实例、等待旧端口释放，再写入新配置并启动新实例；若新端口被占用或启动器仍在运行会直接报错，不再把旧实例当成成功。

## 网页版插件兼容（可选模块）

`lib/web-profile-compat/` + CLI `scripts/web-profile-compat.mjs`：通用地把桌面 profile `dsh.profile.bundles` 中启用的 bundle 分类并带入网页版 profile（不是按本机插件清单写死）。

- **判定**：web 模板/必需 → 官方桌面专用内置表 → 硬跳过（非 bundle/缺 manifest/electron 或 `dsh-desktop-host` 依赖/平台不支持）→ 隔离名单 → 用户策略 exclude → 插件元数据 `dsh.webProfile.compatible=false` → 用户策略 include → 元数据 `compatible:"probe"` → 元数据 `compatible:true` 或 `dsh.client.platform==="web"` → 非 web 平台跳过 → 其余走 `probe`。
- **插件自声明**：`package.json` 的 `dsh.webProfile: { compatible: true|false|"probe", excludeEntries?: string[], reason?: string }`。
- **用户策略**：`<DSH_HOME>/web-profile-compat/policy.json`（`include` / `exclude` / `excludeEntries`，全局入口级禁用）。
- **入口级禁用**：生成本地 overlay bundle（`<DSH_HOME>/web-profile-compat/overlay/`，patch 为 `- id: <entry>\n  disabled: true`），追加到 web bundles 末尾；不改用户 patch、不改第三方插件。用户 `cordis.patch.yml` 在 bundle 之后应用，可覆盖 overlay。
- **apply**：单槽事务快照 → 写配置 → 运行官方 `dsh plugin --profile web install` → 临时随机端口启动真实 web 宿主探测（只解析日志里 `skipping profile bundle` / `cannot resolve profile bundle` 明确点名的包；点名失败包隔离并重试，基础设施失败回滚且不隔离）→ 成功删事务快照（不保留历史备份）。探测前后快照/恢复 `tray-bridge/web-service.json`。
- **不自动继承 desktop 的 `compatibility.json` 版本豁免**：plan 标 `needs-exemption` 并给出 `dsh plugin --profile web allow-version <pkg>@<ver> --dsh-version <runtime> --accept-risk`，由用户在 web profile 显式授权。
- **网页版服务运行中**：apply 默认拒绝（`web-service-running`）；加 `--stop-service` 才只停 web 服务（不碰桌面端；停服前先校验 PID 命令行身份，PID 被复用按陈旧状态清理不误杀，身份不可校验则拒绝并保留状态文件）。
- **恢复**：失败/崩溃残留事务用 `recover` 恢复快照并重跑官方 install 对齐 `node_modules`；锁带属主 token，陈旧锁原子回收。

```powershell
node scripts/web-profile-compat.mjs plan [--json]      # 只读，不写盘不探测
node scripts/web-profile-compat.mjs status [--json]
node scripts/web-profile-compat.mjs apply [--stop-service]
node scripts/web-profile-compat.mjs recover [--json]
```

桌面端「插件 → 托盘桥」详情页也内嵌「网页版插件兼容」区块（查看计划 / 应用到网页版 / 恢复上次失败，均显式点击触发）。完整规则、数据目录、元数据与策略格式、事务/锁/探测细节见 [`docs/WEB-PROFILE-COMPAT.md`](docs/WEB-PROFILE-COMPAT.md)。

## 停用、卸载与更新

- **停用插件**：壳内桥 750ms 内把官方托盘还原为两项（不卸载桥、不重启 DSH）；重新**启用插件**即恢复三项。
- **DSH 更新后**：更新会带回新的 `app.asar` 覆盖壳内桥，详情页徽章显示「未启用 / 壳内桥未启用」，不会自动修复；回详情页再点一次 **「重新启用托盘桥并重启 DSH」** 即可。
- **卸载**：在 DSH 插件管理里移除 `dsh-tray-bridge`；安装目录里的桥文件仍保留（当前版本未提供界面上的「还原官方安装目录」按钮）。

## 状态说明

| 状态 | 含义 |
|---|---|
| 未启用 | `app.asar` 生效（刚安装或被 DSH 更新覆盖），或解包目录里没有桥标记 |
| 已启用 | 宿主插件活跃，`main.js` 片段精确匹配，`resources/app/lib/dsh-tray-bridge/` 的 10 个模块与当前插件包逐字节一致，且两处 CLI 补丁完好 |
| 需要重新启用 | 插件升级过导致安装副本与当前版本不一致，或 CLI 补丁被还原/缺失、`main.js` 片段形状不可识别、桥模块缺失或内容漂移 |
| 上次启用失败 | `journal.json` 记录了失败原因（锚点变化、文件占用等） |
| 正在启用… | helper 正在运行（`journal.json` 在 pending/killing/installing/launched 且 helper 仍活） |
| 找不到安装 | 找不到 DSH 桌面版安装目录 |

## 安全与隐私

- 本地 HTTP 路由只接受 loopback（检查 remoteAddress、Host、Origin、`sec-fetch-site`）；`/tray/action` 额外校验每次启动随机生成的 token。
- 状态文件写入用户目录 `<DSH_HOME>/tray-bridge/`（权限 0600）；不包含凭据（`web-service.json` 的入口 token 只在本机使用，日志中打码）。
- 不联网、无遥测、不收集使用数据。网页版服务只监听 `127.0.0.1`。
- 安装器只修改 DSH 安装目录内的 `resources/app`、`main.js` 与两处 CLI 启动路径，改动前先写 `.before-dsh-tray-bridge` 备份，改动均为原子写（同目录临时文件 + rename）；重装时先撤下 `main.js` 的 import，再替换模块、补 CLI，最后才写回带 import 的 `main.js`；失败自动回滚。`inspectBridge` 会检查 `main.js` 片段形状与两处 CLI 补丁是否完好；解包 asar 时校验头部边界与条目路径。

## 原理（简版）

- 插件跑在 host 子进程里，拿不到 `electron.Tray`。安装器把 `resources/app.asar` 完整解包到 `resources/app`（归档改名 `app.asar.before-dsh-tray-bridge`），在 `resources/app/lib/main.js` 尾部 `export {};` 前插入 `import "./dsh-tray-bridge/plugin.js";`，并把 `bridge/` 模块复制到 `resources/app/lib/dsh-tray-bridge/`；两处硬编码 `app.asar` 的 CLI 也会打补丁（按 `app` 目录优先）。安装顺序固定为：先原子写无 import 的 base `main.js` → 替换模块目录 → 原子补 CLI → 最后原子写回带 import 的 `main.js`。
- 启用需要退出 DSH：host 写 `request.json` 并 spawn 脱离进程树的 helper；helper 等旧主进程/host 退出 → 安装（遇文件锁退避重试）→ 拉起新 DSH → 等 `bridge.log` 的 `bridge module imported` 心跳后写 verified。拉起未返回有效 PID 直接判 failed；拉起后新进程提前退出则提前判 unverified。失败也会把 DSH 拉起并写 failed 账本。
- 壳内桥在 `Tray.prototype.setContextMenu` 上挂钩，只接管官方托盘菜单并在副本上插入三项；停用插件后轮询发现 `shell-bridge.json` 消失就把官方原件设回。
- 失败隔离：桥的任何异常只写 `bridge.log` 或弹一次警示框，不让壳崩。

完整设计与数据流见 [docs/DESIGN.md](docs/DESIGN.md)。

## 数据与诊断

`<DSH_HOME>/tray-bridge/` 下：

| 文件 | 内容 |
|---|---|
| `shell-bridge.json` | host 每次启动写：`{version,token,origin,guiUrl,hostPid,updatedAt}`，壳内桥点击菜单时读取并校验 `hostPid` 存活 |
| `bridge.log` | 壳内桥落盘日志（64 KiB 上限，超出上限时保留尾部）；`bridge module imported` 是心跳标记 |
| `request.json` / `journal.json` | 启用请求与 helper 账本（`pending → killing → installing → launched → verified/failed`） |
| `web-service.json` | 按需网页版入口 `{origin,entryUrl,host,port,pid,supervisorPid?,startedAt,updatedAt}`（含 token，仅用户可读） |
| `web-service-stop.json` | 更新握手停服请求 `{force,requestedAt}`（壳内桥写，web 宿主插件消费并删除） |
| `web-service-config.json`、`web-service-launch.vbs` | 网页版配置与隐藏启动器（UTF-16 LE + BOM，`web-service.mjs install` 生成） |
| `web-service-supervisor.json`、`web-service.log` | launcher pid 文件与服务日志（token 打码，256 KiB 封顶） |

`<DSH_HOME>/web-profile-compat/`（通用网页版插件兼容方案，可选模块；不写 `tray-bridge/`）下：`policy.json`（用户策略，手写）、`state.json`（managed / quarantine / overlayEntries / lastApply，机器维护）、`lock.json`（属主 token 锁）、`transaction/`（单槽事务快照，成功即删）、`overlay/`（本地 overlay bundle）。详见 [`docs/WEB-PROFILE-COMPAT.md`](docs/WEB-PROFILE-COMPAT.md)。

## 常见问题

**为什么插件开关是开的，托盘却没变化？**
插件开关只控制宿主插件。看详情页徽章：若是 `壳内桥未启用` / `需要重新启用`，点一次「启用托盘桥并重启 DSH」即可（插件升级、桥模块缺失或内容变化、CLI 补丁被还原或缺失都属于这种情况）；若原因是 `main.js` 桥片段形状不可识别（例如 DSH 改了 `main.js` 结构），重新启用会被拒绝，需人工恢复官方 `main.js` 或更新插件适配。

**DSH 更新后托盘三项消失了？**
更新覆盖了壳内桥，回「插件 → 托盘桥」详情页重新启用一次。

**点「在浏览器打开 GUI」没反应或等很久？**
首次会按需启动网页版（最多 ~70 秒，会有「正在启动网页版服务…」通知）；启动器 15 秒未出现或提前退出会提前失败；超时会回退桌面宿主入口并弹出原因。已有网页版短暂无响应时只给 3 秒宽限重试、不会重复启动。可查看 `web-service.log` 与 `bridge.log`。

**网页版关掉浏览器页面后还在运行？**
这是设计行为（宿主里可能仍有任务）。到网页版设置页「托盘桥」点「退出网页版服务」，或运行 `node scripts/web-service.mjs stop`。

## 系统要求

- Windows 10/11 x64，DSH 桌面版 `0.3.0` 及以上（`<0.4.0`）。
- 运行插件本身无需额外依赖；开发测试需要 Node.js ≥ 22。

## 已知边界

- 仍是壳内桥，不是官方托盘 API：DSH 若改变 `main.js` 尾标、CLI 形状或托盘菜单结构，启用会失败并显示原因，需要更新插件适配；若 `main.js` 带本桥标记但片段形状不可识别，安装器会拒绝重装（不猜测剥离），需人工恢复官方 `main.js` 或更新插件。
- 更新握手停网页版前会先用 `Win32_Process` 校验 PID 命令行（launcher 含 `supervisor.mjs`、宿主含 `--profile web`）；PID 被复用时按陈旧状态清理，不误杀无关进程。若 PowerShell/WMI 查询不可用（无法验证身份），会保留状态文件、不发停服也不强杀，留给下次握手或人工处理；宽限超时后仍按已验证的 pid `taskkill /T /F`。
- 启用会强制结束 DSH 主进程（不走官方退出确认），所以有活跃任务时会先二次确认。
- 网页版插件兼容（可选模块）的启动探测只验证 web 宿主能以 trial 配置启动就绪、且日志没有点名 bundle 级加载失败，并不等于对插件所有功能做完整兼容性测试；不会自动继承 desktop 的版本豁免，也不修改用户 `cordis.patch.yml`（用户 patch 可覆盖 overlay 禁用）；只处理主 `web` profile 名，锁仅在同一个 `<DSH_HOME>/web-profile-compat/` 内生效。

## 开发与测试

```bash
npm test                            # 先跑 scripts/check.mjs 自检，再跑全部测试
node scripts/check.mjs              # 仅语法 + JSON 自检
node --test "test/*.test.mjs"       # 仅全部测试
node --test "test/client.test.mjs"  # 单个测试文件
```

发布新版本时：更新 `package.json` 版本号与 `CHANGELOG.md`，提交并打 tag `vX.Y.Z`，用 `npm pack` 生成 `.tgz`、`git archive` 生成 `.zip`，上传到 GitHub Release，并更新根目录 `index.json` 的 `versions`（`source.commit` 指向已包含该版本的提交）。

## 许可证

[MIT](LICENSE)
