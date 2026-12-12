# macOS 隔离测试包

开发版和无 tag 的正式包共享日常数据。开发中需要独立的登录态、数据库、剪贴板历史或 Agent 配置时，按 [test-isolated-app](../../.agent/skills/test-isolated-app/SKILL.md) 从当前工作区打包并验收。验证 Sparkle 更新时使用[本地两版本更新联调](macos-updates.md#本地两版本更新联调)。

## 隔离标识

`package:mac --tag <tag>` 将隔离标识写入包内 `package.json` 的 `xiaoweiTag`。标识由小写英文字母和数字组成，可用单个连字符分隔，例如 `inspect`、`local-update`。它决定本机的应用身份和数据目录，与 Git tag、版本和工作区无关。

打包脚本和 Electron main 通过 [app-identity.ts](../app-identity.ts) 统一生成名称和 Bundle ID。例如 `inspect` 对应 `XiaoWei Inspect.app` 和 `com.tctony.xiaowei.inspect`。普通隔离包使用 ad-hoc 签名，输出到 `desktop/dist/isolated/<tag>/`，不携带 Sparkle、不使用正式更新源，也不支持 `--signed`。

## 运行数据目录

隔离包首次启动时创建 `~/Library/Application Support/com.tctony.xiaowei/isolated/<tag>/`，并在请求单实例锁前将其设为 Electron 的 `userData`。同一台 Mac 上，同一用户的相同 tag 跨版本、跨工作区复用这份数据。路径由 [app/paths.ts](../src/main/app/paths.ts) 决定。

目录下的常见内容如下，具体文件随 Electron 版本、运行状态和使用情况而变化。

| 相对路径 | 内容 |
| --- | --- |
| `xiaowei/agent/` | Agent 会话、用户级技能和 `models.json` |
| `xiaowei/auth.json`、`xiaowei/storage.sqlite` | 登录态和业务数据库 |
| `xiaowei/clipboard/`、`xiaowei/cache/`、`xiaowei/logs/` | 剪贴板文件、应用缓存和日志 |
| `Cache/`、`Code Cache/`、`GPUCache/` | Chromium 缓存 |
| `Local Storage/`、`Session Storage/`、`Cookies` | 浏览器存储 |
| `Preferences`、`Local State` | Chromium 配置 |
| `SingletonLock`、`SingletonSocket` 等 | 运行期间的单实例控制文件 |

隔离包忽略 `XIAOWEI_AGENT_HOME` 和 `XIAOWEI_LLM_CONFIG`。系统剪贴板仍由 macOS 共享。

## 全局快捷键

所有带 tag 的包（含本地更新联调包）默认将主入口、剪贴板和快速对话的全局快捷键留空。开发版和普通正式包的默认绑定不变。隔离包可通过包内 CLI 的 `show search`、`show clipboard` 或 `show quick-chat` 打开对应窗口。

复用 tag 时会保留已保存的绑定，这些绑定仍可能与其他应用冲突。用包内 `xiaowei-inspect shortcuts --json` 核对实际注册状态。未绑定的快捷键返回 `accelerator: null`、`registered: false` 和 `state: "disabled"`。

## 清理单个 tag 的运行数据

运行数据不会自动清理。删除 App、重新打包或执行 [`just clean`](../../scripts/clean.mjs) 都会保留已有运行数据。`just clean` 会清除 `desktop/dist/` 等构建产物。

1. 确认目标 tag。若应用正在运行，用该包内的 `xiaowei-inspect identify --json` 核对 `source.path` 和 `result.dataPath`。例如 `inspect` 的数据目录应以 `/isolated/inspect` 结尾。
2. 完全退出该 tag 的应用。仅收起 Launcher 后，后台进程仍可能写入数据。
3. 在 Finder 中按 `⌘⇧G`，前往 `~/Library/Application Support/com.tctony.xiaowei/isolated/`。将目标 tag 的整个子目录移到备份位置，确认无需保留时再删除。只移走其中的 `xiaowei/` 会留下 Chromium 的缓存和浏览器存储。保留其他 tag 和上级共享目录。
4. 下次启动该 tag 的包时，应用会重新创建目录。原有登录态、会话和模型配置不会自动恢复。

## 迁移旧版 Local Update 数据

旧版 Local Update 的数据如需保留，在退出旧版且目标不存在时，将原 `com.tctony.xiaowei.local-update/` 整体移至 `com.tctony.xiaowei/isolated/local-update/`。

[返回打包与更新总览](macos-packaging-and-updates.md)
