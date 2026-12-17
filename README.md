# dsh-tray-bridge · 托盘桥

[![CI](https://github.com/axuan-1314/dsh-tray-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/axuan-1314/dsh-tray-bridge/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Latest Release](https://img.shields.io/github/v/release/axuan-1314/dsh-tray-bridge)](https://github.com/axuan-1314/dsh-tray-bridge/releases/latest)

为 DeepSeek Harness 桌面版的系统托盘菜单增加三项快捷操作：**新建会话**、**在浏览器打开 GUI**、**重启 DeepSeek Harness**。插件不新增托盘图标。

> [!NOTE]
> 非 DeepSeek 官方插件，与 DeepSeek 官方无关。插件启用时会解包并修改 DeepSeek Harness 桌面版的安装目录文件（`app.asar`、`main.js` 与 CLI 入口），并在本机回环地址按需启动网页版服务；启用前请阅读本文档与 [SECURITY.md](SECURITY.md)。

```
打开 DeepSeek Harness
新建会话
在浏览器打开 GUI
重启 DeepSeek Harness
────────────
退出 DeepSeek Harness
```

- 当前版本：0.3.7（变更记录见 [CHANGELOG.md](CHANGELOG.md)）
- 适配环境：Windows 10/11 x64；DSH Desktop `>=0.3.0-0 <0.4.0`
- 发布包：[GitHub Releases](https://github.com/axuan-1314/dsh-tray-bridge/releases/latest)
- 许可证：MIT（见 [LICENSE](LICENSE)）

## 功能特性

- **托盘菜单扩展**：在官方托盘菜单的「打开」与「退出」之间插入三项操作，不新增托盘图标，不改变官方菜单原有行为。
- **按需网页版**：点击「在浏览器打开 GUI」时才启动独立网页版服务（`http://127.0.0.1:3080`），不常驻后台、不随系统启动；桌面版退出后网页版仍可继续使用。
- **更新前自动停服**：DSH 桌面版更新安装前自动停止网页版服务，避免安装程序因文件占用被阻塞。
- **插件页统一入口**：在「插件 → 托盘桥」详情页查看安装状态、启用或重新启用壳内桥；DSH 更新覆盖后重新启用一次即可。
- **网页版插件兼容（可选）**：按统一规则、插件元数据与用户策略将桌面版启用的插件带入网页版；支持启动探测、失败隔离与事务恢复。详见 [docs/WEB-PROFILE-COMPAT.md](docs/WEB-PROFILE-COMPAT.md)。
- **零运行时依赖**：仅使用 Node.js 内置模块，无构建步骤。

## 安装

### 方式一：插件索引安装（推荐）

1. 打开 DSH **插件 → 实验性插件 → 自定义插件索引**。
2. 进入 **发现 → 添加索引源**，填写：
   ```
   git+https://github.com/axuan-1314/dsh-tray-bridge.git
   ```
   仓库为公开仓库，可直接拉取，无需额外访问凭据。
3. 在发现页找到 **托盘桥** 并安装。索引文件为仓库根目录的 [index.json](index.json)。

### 方式二：发布包安装

1. 从 [Releases](https://github.com/axuan-1314/dsh-tray-bridge/releases/latest) 下载：
   - `dsh-tray-bridge-0.3.7.tgz`：安装包，包含运行所需文件；
   - `dsh-tray-bridge-0.3.7.zip`：完整源码包，包含测试与文档。
2. 在 DSH **插件 → 添加插件** 中选择压缩包，或填写压缩包的绝对路径。

### 方式三：本地开发链接

在 DSH 桌面 profile 的 `cordis.patch.yml` 或 bundle 依赖中链接本仓库：

```
link:<本仓库绝对路径，例如 D:/dev/dsh-tray-bridge>
```

## 使用

### 首次启用与更新后重新启用

首次安装或 DSH 更新后，打开 **插件 → 托盘桥** 详情页，点击 **「启用托盘桥并重启 DSH」**（开启插件开关时如尚未启用，也会弹出引导）：

1. DSH 将关闭并在安装壳内桥后自动重新打开。若有活跃任务，会先要求确认。
2. 重新打开后，托盘右键菜单将显示新增的三项操作。
3. 插件开关保持开启即可；托盘桥是否生效以详情页徽章与状态说明为准。

> 桌面端不提供独立的「设置 → 托盘桥」页面。所有启用与状态操作位于 **插件 → 托盘桥** 详情页；网页版设置中保留「托盘桥」页面，用于查看和停止网页版服务。

验证生效：详情页徽章显示「壳内桥已启用」，托盘右键菜单显示完整五项。

### 三个托盘操作

- **新建会话**：打开 DSH 主窗口并新建会话。首次轮询会与已交付游标对齐，不丢失请求；主窗口无法打开时直接提示，不进入队列。
- **在浏览器打开 GUI**：优先打开已运行的网页版；否则按需启动一次。启动最多等待约 70 秒，失败或超时后回退到桌面版入口。连续点击只执行一次；已有服务暂时无响应时在 3 秒宽限内重试，不重复启动。
- **重启 DeepSeek Harness**：通过官方退出流程重启桌面版。取消重启确认后再点击官方「退出」为普通退出，不会触发重启。

### 按需网页版服务

- 默认不运行，仅在托盘点击「在浏览器打开 GUI」且无可用网页版实例时启动。
- 网页版为独立进程，关闭桌面版不影响正在使用的网页版，两者可同时运行，共用同一 `DSH_HOME`。
- 关闭浏览器页面不会立即停止服务。停止方式：网页版设置页「托盘桥」→「退出网页版服务」，或执行：
  ```powershell
  node scripts/web-service.mjs stop
  ```
- 可选「页面全部关闭后自动退出」：在 `profiles/web/cordis.patch.yml` 中为 `dsh-tray-bridge` 设置 `config.autoExitWhenPageClosed: true`（或设置环境变量 `DSH_TRAY_BRIDGE_WEB_AUTO_EXIT=1`）。条件为曾在线、连续断连至少 60 秒且无活跃任务。

管理命令：

```powershell
node scripts/web-service.mjs install [--cwd <工作区>] [--port 3080]
node scripts/web-service.mjs status | start | stop | restart | open | uninstall
```

首次启用网页版前，需在 `profiles/web/package.json` 中挂载本插件（`dependencies["dsh-tray-bridge"] = "link:<本仓库路径>"`，`dsh.profile.bundles` 加入 `dsh-tray-bridge`，然后执行 `pnpm install`），再运行 `web-service.mjs install`。

> 如使用网页版，请运行 `node scripts/web-service.mjs install` 安装或更新启动器（处理非 ASCII 路径下的编码问题）。

### 网页版插件兼容（可选）

该模块用于将桌面版启用的插件按需带入网页版。入口位于 **插件 → 托盘桥** 详情页的「网页版插件兼容」区域，也可使用命令行：

```powershell
node scripts/web-profile-compat.mjs plan [--json]      # 只读，不写盘、不探测
node scripts/web-profile-compat.mjs status [--json]
node scripts/web-profile-compat.mjs apply [--stop-service]
node scripts/web-profile-compat.mjs recover [--json]
```

操作流程：

1. **查看计划**：显示各插件的处理方式（直接带入、自动探测、暂不带入等）。
2. **应用到网页版**：保存当前配置快照并启动一次临时网页版进行探测。无法确认兼容性的插件若能正常加载则保留；明确加载失败则自动隔离，不影响其他插件。
3. **恢复上次失败**：操作失败或意外中断后，恢复到操作前状态。

该模块仅调整网页版加载的插件集合，不修改桌面版配置及第三方插件文件。完整规则见 [docs/WEB-PROFILE-COMPAT.md](docs/WEB-PROFILE-COMPAT.md)。

### 停用、卸载与更新

- **停用插件**：托盘菜单会在短时间（约 750 毫秒）内恢复为官方两项，无需重启 DSH；重新启用插件后自动恢复三项。
- **DSH 更新后**：更新会覆盖安装目录中的壳内桥，详情页显示「未启用 / 壳内桥未启用」。返回详情页再次点击「重新启用托盘桥并重启 DSH」即可。
- **卸载插件**：在 DSH 插件管理中移除 `dsh-tray-bridge`。当前版本不会自动删除已安装到 DSH 安装目录的壳内桥文件。若此前通过本地 `link:` 安装，卸载时插件会自动清理 profile 的 `node_modules/dsh-tray-bridge` 残留链接，避免下次安装因 `EPERM` 失败；如 DSH 已退出未执行清理，手动删除该链接后重装即可。

### 状态说明

| 状态 | 含义 |
|---|---|
| 已启用 | 宿主插件运行正常，壳内桥模块与当前插件包一致，启动补丁完好 |
| 未启用 | `app.asar` 处于生效状态（首次安装或 DSH 更新后），或解包目录中无壳内桥标记 |
| 需要重新启用 | 插件升级导致安装副本不一致，桥模块缺失或内容变化，CLI 补丁被还原，或 `main.js` 片段无法识别 |
| 正在启用 | 后台 helper 正在安装壳内桥并等待心跳 |
| 上次启用失败 | 启用流程未完成，详情页展示失败原因 |
| 找不到安装 | 未找到 DSH 桌面版安装目录 |

### 常见问题

**插件开关已开启，但托盘菜单没有变化？**
插件开关控制宿主插件；壳内桥是否生效以详情页徽章为准。若显示「壳内桥未启用」或「需要重新启用」，点击「启用托盘桥并重启 DSH」。若提示 `main.js` 片段无法识别（通常因 DSH 更改了入口结构），需恢复官方文件或等待插件适配更新。

**DSH 更新后托盘三项消失？**
更新过程覆盖了壳内桥文件，属于预期行为。返回「插件 → 托盘桥」详情页重新启用一次即可。

**点击「在浏览器打开 GUI」无响应或耗时较长？**
首次使用会按需启动网页版，最多约 70 秒，期间显示「正在启动网页版服务…」提示。启动失败或超时会回退到桌面版入口。排查时可查看 `web-service.log` 与 `bridge.log`。

**关闭浏览器页面后网页版仍在运行？**
属于正常行为，后台可能仍有任务。在网页版设置页「托盘桥」点击「退出网页版服务」，或运行 `node scripts/web-service.mjs stop`。

**详情页显示「需要重新启用」是什么原因？**
常见原因包括插件升级、桥模块缺失或内容变化、CLI 补丁丢失或还原。大多数情况重新启用一次即可恢复；若 `main.js` 片段无法识别，需恢复官方文件或等待插件更新。

### 兼容性与已知限制

- 仅支持 Windows 10/11 x64 桌面版，DSH Desktop `>=0.3.0-0 <0.4.0`。
- 壳内桥通过解包 `app.asar` 并修改 `main.js` 与 CLI 启动路径实现，不属于官方托盘 API。DSH 如需更改入口结构、CLI 形状或托盘菜单锚点，需要同步更新插件。
- 网页版插件兼容的启动探测仅验证 web 宿主能使用试运行配置启动就绪，不等同于插件全部功能的兼容性测试。
- 详细实现与边界见 [docs/DESIGN.md](docs/DESIGN.md) 与 [docs/WEB-PROFILE-COMPAT.md](docs/WEB-PROFILE-COMPAT.md)。

## 文档

- [docs/DESIGN.md](docs/DESIGN.md)：架构、组件、数据流与状态文件说明
- [docs/WEB-PROFILE-COMPAT.md](docs/WEB-PROFILE-COMPAT.md)：网页版插件兼容模块规格
- [docs/DETAIL.md](docs/DETAIL.md) / [docs/DETAIL.en.md](docs/DETAIL.en.md)：插件详情页文案
- [docs/RELEASING.md](docs/RELEASING.md)：版本发布流程
- [CONTRIBUTING.md](CONTRIBUTING.md)：贡献指南
- [SECURITY.md](SECURITY.md)：安全策略与漏洞报告

## 开发与测试

需要 Node.js 22 及以上版本。

```bash
npm test                            # 语法/JSON 自检 + 全部测试
node scripts/check.mjs              # 仅语法与 JSON 检查
node --test "test/*.test.mjs"       # 仅运行测试
```

发布流程见 [docs/RELEASING.md](docs/RELEASING.md)。

## English Overview

`dsh-tray-bridge` is an unofficial community plugin for DeepSeek Harness Desktop on Windows 10/11 x64 (DSH Desktop `>=0.3.0-0 <0.4.0`). It adds **New Session**, **Open in Browser**, and **Restart DeepSeek Harness** to the official tray menu without adding a new tray icon. It also includes an on-demand local web service and optional web-profile plugin compatibility.

- Install via the DSH plugin index source: `git+https://github.com/axuan-1314/dsh-tray-bridge.git`, or download the `.tgz` / `.zip` assets from [GitHub Releases](https://github.com/axuan-1314/dsh-tray-bridge/releases/latest).
- Requires Node.js 22+ for development and testing (`npm test`); the plugin has zero runtime dependencies and no build step.
- This project is not affiliated with or endorsed by DeepSeek. Enabling the plugin modifies files in the DeepSeek Harness installation directory and may start a local loopback web service on demand; see [SECURITY.md](SECURITY.md) and [docs/DESIGN.md](docs/DESIGN.md).
- Documentation is primarily in Chinese; see [docs/DETAIL.en.md](docs/DETAIL.en.md) for the English plugin detail copy.

## 许可证

[MIT](LICENSE)
