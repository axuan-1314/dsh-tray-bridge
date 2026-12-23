# 贡献指南

感谢愿意改进 dsh-tray-bridge！提交 Issue 或 Pull Request 前请先阅读以下约定。

## 开发环境

- Windows 10/11 x64（本项目仅支持 Windows 桌面版 DeepSeek Harness）
- Node.js >= 22（ESM，零运行时依赖，无构建步骤）
- 适配的 DSH Desktop 版本：`>=0.3.0-0 <0.4.0 || >=0.4.0-0 <0.5.0-0`

## 本地验证

```powershell
npm test                            # 语法/JSON 自检 + 全部单元测试
node scripts/check.mjs              # 仅语法与 JSON 检查
node --test "test/*.test.mjs"       # 仅运行测试
npm pack --dry-run                  # 检查发布包文件清单
```

提交 PR 前请确保以上检查通过；如改动涉及行为变化，请补充或更新 `test/` 下对应测试。

## 代码约定

- 2 空格缩进、双引号、分号；不使用 TypeScript，不引入构建步骤。
- **不新增运行时依赖**（仅使用 Node.js 内置模块）。
- `bridge/*.js` 运行在 DSH 壳内，只能 import `node:` 内置模块与同目录文件，不能 import `lib/`；新增或改名 `bridge/*.js` 需同步更新 `BRIDGE_MODULE_FILES` 及相关测试。
- `lib/web-profile-compat/builtin.json` 只允许收录 DSH 官方仅在桌面渲染进程可用的包，不要加入个人或第三方插件名。
- 文档与示例请使用通用占位符（如 `<DSH 安装目录>`、`<DSH_HOME>`），不要写入个人路径、用户名、token 或日志原文。
- 面向用户的变更请同步更新 `README.md`、`docs/` 与 `CHANGELOG.md`；提交信息沿用现有风格（`feat:` / `fix:` / `docs:` / `test:` / `chore:` 等）。

## 提交 Pull Request

1. 从 `main` 创建独立分支，保持改动聚焦；
2. 确认 `npm test` 全部通过；
3. 在 PR 描述中说明变更内容、原因、验证方式与兼容性影响（涉及托盘菜单、安装器、网页版服务或插件兼容模块时请特别注明）；
4. 本仓库启用 CI（`windows-latest`，Node 22/24），请确认工作流通过。

## 安全相关

发现安全问题时请不要公开开 Issue，按 [SECURITY.md](SECURITY.md) 的方式私密报告。
