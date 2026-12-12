# macOS 桌面打包与更新

| 任务 | 设计与实现 | 操作步骤 |
| --- | --- | --- |
| 用独立数据验收桌面功能 | [隔离测试包](macos-isolated-packages.md) · [清理单个 tag](macos-isolated-packages.md#清理单个-tag-的运行数据) | [按 tag 打包并核对实例](../../.agent/skills/test-isolated-app/SKILL.md) |
| 检查安装包或排查崩溃 | [构建与包内容](#构建与包内容) · [签名、公证与调试信息](macos-signing.md) | [本地打包](../../.agent/skills/release-desktop-app/references/local-validation.md#本地打包) · [调试归档](../../.agent/skills/release-desktop-app/references/local-validation.md#调试归档与崩溃定位) |
| 发布稳定版本 | [CI 发布与更新源](macos-release-ci.md) | [准备与发布](../../.agent/skills/release-desktop-app/SKILL.md) |
| 验证自动更新 | [客户端更新行为与本地联调](macos-updates.md) | [两版本更新联调](../../.agent/skills/release-desktop-app/references/local-validation.md#本地两版本更新联调) |

## 平台、版本与产物

桌面使用 electron-builder 打包，Sparkle 2.10.0 提供原生检查、下载、安装与重启界面。目前仅支持 macOS Apple Silicon（arm64）和稳定 `x.y.z` 版本，通过公开仓库 `tctony-labs/xiaowei` 的 GitHub Releases 分发。

正式发布的应用版本唯一来源是 `desktop/package.json`，对应 Git tag 为 `v<version>`。关于页的 `app.getVersion()`、`CFBundleShortVersionString`、`CFBundleVersion`、产物文件名和 Sparkle 版本均由它派生；内部 workspace npm 包和 Rust crate 不跟随应用版本递增。后续版本必须单调递增，tag 与应用版本不一致时 CI 拒绝发布。

| 产物 | 用途 |
| --- | --- |
| `desktop/dist/mac-arm64/XiaoWei.app` | 打包、签名和公证阶段使用的应用目录 |
| `XiaoWei-<version>-arm64.dmg` | 用户下载安装 |
| `XiaoWei-<version>-arm64.zip` | Sparkle 完整更新包 |
| `*.delta` | 官方 Sparkle 工具生成的旧版到新版增量更新包 |
| `XiaoWei-<version>-arm64-debug-symbols.zip` | 与实际发布代码匹配的独立调试信息 |
| `appcast.xml` | 带签名的稳定更新源 |

分发附件位于 `desktop/dist/`。发布时为最近 3 个较旧稳定版本生成直达最新版的 delta；appcast 只保留本次版本的条目，在该条目的 `sparkle:deltas` 中列出补丁。没有匹配补丁或补丁无法应用时，Sparkle 使用完整 ZIP；历史版本通过 GitHub Releases 列表查询。

## 构建与包内容

### JavaScript 与原生依赖

main、LLM worker、preload 和 renderer 的 JS／TS 由 electron-vite 构建到 `out/`，包括工作区包与第三方 SDK。main／preload 关闭依赖自动外置，工作区通过 `source` 条件消费源码。Electron 和 Node 内置模块由宿主提供，不复制进应用。

生产运行依赖只保留 `xiaowei-agent` 和 `xiaowei-rust` 两个 native 包；pi-ai、electron-log、Gateway、contracts、protobuf 和前端依赖均为构建输入，放在 `devDependencies`。`xiaowei-rust` 聚合 Storage／Clipboard／Search／Platform 绑定，Rust 核心仍按 `xw-*` 划分；Agent 独立链接。

发布 FileSet 显式收集 `out/`、应用元数据，以及两个 native 包的 `index.js`、`package.json` 和 `darwin-arm64.node`。electron-builder 不遵循依赖包的 npm `files` 清单，因此先重置默认全选，再声明实际输入；不维护逐 SDK、源码或其他平台文件的打包后删除规则。

动态 import 通过相邻 chunk 保留，目标须可被 bundler 静态分析。Bedrock 使用 pi-ai 的公开 `lazyApi` 和字面量 `import("@earendil-works/pi-ai/api/bedrock-converse-stream")`，在首次使用时加载 AWS 实现，不通过外置整个 SDK 绕过打包。

### 资源、压缩与校验

应用图标通过 `extraResources` 收集，启用更新的包通过 `extraFiles`／`extraResources` 收集 Sparkle framework 和 LICENSE。新增运行时资源须显式声明文件和用途。`mac.electronLanguages` 仅保留简体中文（`zh_CN`）和英文（`en`）；`CFBundleLocalizations` 声明语言支持，不负责裁剪资源。

正式构建对 main／preload 启用 `minify: "esbuild"`，renderer 使用 Vite 默认生产压缩；开发构建不压缩 main／preload。不引入混淆或字节码，日志源码位置注入仍保留。正式 JS 生成 hidden source map，既不写 `sourceMappingURL`，也不将 `.map` 放进应用；映射进入[独立调试归档](macos-signing.md#发布调试信息)。

`scripts/release/verify-package-content.mjs` 检查实际 ASAR、隔离标识、应用依赖声明、必需入口和 `app.asar.unpacked`。多余运行包、原始源码、类型声明、source map、其他架构二进制或必需文件缺失均阻止发布。原生 arm64、签名、元数据和 addon 加载由打包入口继续校验。

构建边界由 `scripts/dev/desktop-source-resolution.test.mjs` 验证，允许的外部入口仅为宿主和两个 native 包；`desktop/tests/llm/bundled-worker.test.mjs` 在工作区外、不复制 SDK node_modules 的条件下验证十种 provider chunk、HTTP/SSE、WebSocket、失败、取消和关闭。

### Agent 命令行工具

开发启动和打包的 app 阶段共用 [ripgrep 准备脚本](../../scripts/embedded-rg.mjs)。脚本按 macOS 架构下载版本锁定的上游预编译包，验证 SHA‑256，并把可执行文件放到当前工作区的 `desktop/.embedded/bin/rg`。各工作区的缓存独立，macOS 开发启动在缓存有效时直接复用。开发准备失败会记录警告，Agent 仍可使用系统 PATH 上的 rg 或内置搜索。

打包要求准备成功。electron-builder 把 rg 放到 `Contents/Resources/bin/rg` 并签名，两份上游许可证位于 `Contents/Resources/licenses/ripgrep/`。打包检查权限、架构、签名、系统依赖、版本和许可证。开发和安装包分别将工作区的 `desktop/.embedded/bin` 与 `process.resourcesPath/bin` 交给 Agent。搜索命令和 Bash 子进程的 PATH 查找顺序见 [Agent runtime](../../crates/xw-agent-runtime/README.md#bash)。

### 体积维护与优化边界

正式 `v0.1.2` 的体积测量保存在 [体积优化归档](../../.agent/records/archived/2026-10-16-release-size.md#正式-v011-与-v012-对比)，作为比较 baseline；测量操作见[包体积与隔离验证](../../.agent/skills/release-desktop-app/references/local-validation.md#包体积与隔离验证)。归档是历史快照，当前构建行为以源码及本文为准。

当前保留 SwiftShader 作为 GPU 不可用时的软件回退。业务与 Agent 使用两个独立 addon，尚未引入额外共享动态库，也未额外启用 Rust LTO。依赖或构建策略调整需同时评估体积、构建耗时和功能回归，不能只按文件大小裁剪运行组件。
