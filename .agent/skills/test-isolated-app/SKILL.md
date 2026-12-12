---
name: test-isolated-app
description: >-
  开发中需要用独立的登录态、数据库、剪贴板历史或 Agent 配置验收 XiaoWei macOS App，
  或用户要求按 tag 构建隔离测试包、重置指定 tag 的运行数据时使用。
  Agent 可自行启动和测试隔离包，无需用户手动启动。
---

# macOS 隔离测试包验收

开发版默认与正式版共享日常数据。需要独立数据时，从目标工作区用 `--tag` 打包。这里的 tag 是本机隔离标识，无需创建 Git tag、合并分支或发布。若目标是验证 Sparkle 升级，使用[本地两版本更新联调](../release-desktop-app/references/local-validation.md#本地两版本更新联调)。

## 选择测试数据

沿用用户指定的 tag。同一测试用途优先复用已有 tag，跨工作区和版本也会复用数据。需要全新环境时，先核对[运行数据目录](../../../desktop/docs/macos-isolated-packages.md#运行数据目录)，选用未使用的 tag 或按用户要求重置。测试包有独立的 Agent 和模型配置，验收前按需确认测试模型可用。

## 打包与验收

以 `inspect` 为例，在仓库根目录执行以下命令。其他 tag 使用对应的[应用名称与输出路径](../../../desktop/docs/macos-isolated-packages.md#隔离标识)。

```sh
pnpm --dir desktop package:mac --tag inspect --dir
```

Agent 可直接启动目标隔离包并执行任务范围内的测试。使用明确的 App 路径，不执行 `just start` 或 `just rs`，无需停止开发版或正式版。若已运行，先核对实例归属。修改代码后先退出本次启动的旧实例，再重新打包并启动。

```sh
app="$PWD/desktop/dist/isolated/inspect/mac-arm64/XiaoWei Inspect.app"
cli="$app/Contents/Resources/bin/xiaowei-inspect"
open "$app"
```

启动后用 `"$cli" identify --json` 检查就绪状态。若返回 `APP_NOT_RUNNING`，等待初始化后有限重试。确认 `ok` 为 `true`、`source.kind` 为 `app`、`source.path` 与目标 App 的规范路径一致，且 `result.dataPath` 指向目标 tag 的运行目录。连接失败或身份不符时停止操作，不改连其他实例。

隔离包的主入口、剪贴板和快速对话全局快捷键默认均为空，已有自定义绑定仍会生效。按 [inspect-running-app](../inspect-running-app/SKILL.md) 使用同一份包内 CLI 查询 `shortcuts --json`，通过 `show search`、`show clipboard` 或 `show quick-chat` 唤起窗口，再验证任务要求的功能。分别报告打包结果和实际运行结果。

## 重置指定 tag

仅在用户明确要求清理或重置时，按[清理单个 tag 的运行数据](../../../desktop/docs/macos-isolated-packages.md#清理单个-tag-的运行数据)核对目标、确认应用已退出并处理对应目录。普通验收结束后保留数据。
