# Electron main 模块组织

本文规定 main 的模块职责、Gateway 接入与生命周期。业务实现和迁移取舍维护在所属模块或 record，不在这里维护各业务的进度与测试流水。

## 职责规则

- `index.ts` 只计算构建产物目录并调用应用启动流程。
- `app/` 负责应用身份、单实例、启动／退出、菜单、路径、日志和 Gateway 装配；不承载业务规则。
- `windows/` 负责 BrowserWindow、布局、焦点、显隐、导航限制和窗口生命周期。
- `services/` 按能力归属组织 TS owner。Electron 系统能力归 `system/`，全局快捷键归 `shortcuts/`，窗口关联的搜索呈现归 `launcher/`。“由设置变更触发”不构成单独的 settings 模块。
- Rust 模块持有其业务状态、后台任务和设置订阅。TS 不代管原生模块的业务调度，也不为其读取数据库、处理记录或统计文件。
- 前端及跨模块业务调用统一通过 proto service／Gateway；preload 只承载 Gateway bridge，不新增 raw 业务 IPC 或专用跨语言副作用回调。
- `resources/` 负责渲染资源协议和缓存；资源 URL 不作为绕过 Gateway 的业务命令入口。
- xwapi 的实例创建、共享上下文和 Gateway 注册均由 `xiaowei-rust` 在 Rust 内完成，desktop 不保留 xwapi 模块或专用代理。普通服务器调用沿用 typed Gateway；HTTP／WS、契约编解码、鉴权检查、心跳和重连由纯 Rust [xw-api](../../../crates/xw-api/README.md) 实现。
- AccountService／AccountStore 保持桌面登录态、服务器选择、保存／回滚、快照和调度。`services/account/session.ts` 交付宿主会话并经固定 napi 方法接入 [xw-api::account](../../../crates/xw-api/README.md#账号会话)，不创建或接收 Xwapi 原生实例；共享核心直接调用同一 crate 的网络能力执行认证、刷新、WS 鉴权和有限恢复。组合 endpoint 由 Rust 注册；每一步保留原 caller 的 Auth 权限。新地址检查仍使用 typed Health 和宿主操作的隔离目标。凭据只由宿主操作上下文输入／交付，不进入服务端 request、options、UI 快照或广播事件；固定 napi 方法仅在 main 内部使用，普通 Gateway 调用方无法覆盖会话身份。刷新检查点先交回 TS 保留并保存，再继续网络验证。
- 每个 owner 提供显式接入与关闭入口。导入模块不自动注册服务或启动后台任务；不预建空目录、通用 utils 或多层转发包装。

## 目录

```text
desktop/src/main/
├── index.ts
├── app/
│   ├── bootstrap.ts       # 应用启动、退出、单实例
│   ├── gateway.ts         # host、owner、Rust napi endpoint 装配
│   ├── paths.ts           # 应用路径
│   ├── logging.ts         # 日志接线
│   ├── tray.ts            # Tray 图标、菜单与生命周期
│   └── menu.ts            # 应用菜单
├── windows/
│   ├── launcher.ts
│   ├── launcher-shortcuts.ts # 唤起、焦点与定位
│   ├── ordinary-windows.ts # 普通窗口登记、Dock 显隐与轮换
│   ├── focus-session.ts  # Launcher 唤起来源、归还与取消策略
│   ├── system-focus.ts   # Electron 窗口与平台 napi 焦点快照适配
│   ├── navigation.ts      # 导航限制
│   └── settings.ts
├── services/
│   ├── inspect/           # 配套 CLI 的本地检查与窗口操作入口
│   ├── account/           # 桌面登录态、服务器选择、保存及共享会话核心接入
│   ├── llm/               # worker 内的 Pi provider 与宿主接线
│   ├── launcher/gateway.ts
│   ├── shortcuts/         # 全局快捷键注册与 Gateway owner
│   ├── system/gateway.ts  # Electron 系统与调用方窗口能力
│   └── update/service.ts  # Sparkle 检查与安装前关闭协调
└── resources/app-icons/  # 图标缓存与协议
```

开发版和无 tag 的正式包中，Agent 与模型设置的公共根目录由 app/paths.ts 解析，默认 `~/.xiaowei`，可通过绝对路径环境变量 `XIAOWEI_AGENT_HOME` 覆盖。Agent 直接使用根目录，不附加 `agent/`；模型设置使用其中的 `models.json`，`XIAOWEI_LLM_CONFIG` 保留单文件覆盖。Storage、日志、剪贴板、登录态与 Electron userData 沿用原应用数据目录。

带 tag 的 macOS 包由 bootstrap 读取包内标识，调用 [app-identity.ts](../../app-identity.ts) 确定身份，再由 app/paths.ts 选择独立的 userData 和 Agent 目录。路径、配置覆盖与清理见[按 tag 隔离本地测试包](../../docs/macos-isolated-packages.md)。

main 统一接收并写入各执行环境的日志，链路、轮转保留和接入约定见 [桌面日志](../../../docs/desktop-logging.md)。

LLM 的生成接口、模型配置持久化与 Responses WebSocket 行为见 [LLM provider](../../../docs/llm-provider.md)。

账号的服务器选择、设备身份、登录态持久化及恢复规则见 [桌面账号](../../docs/account.md)；服务器 typed API 与传输边界见 [xwapi](../../../docs/xwapi.md)。

macOS 正式包的更新由 `services/update/service.ts` 持有，通过平台 napi 调用 Sparkle 原生窗口；关于页沿用 System service 的 typed 调用。安装前等待应用 Gateway／后台业务关闭，再恢复 Sparkle 的安装 continuation；controller 在 `will-quit` 释放。开发态、普通隔离包和其他平台不初始化 updater。本地两版本联调包使用独立更新源。更新行为与本地联调见 [macOS 客户端自动更新](../../docs/macos-updates.md)。

更新 service 将 Sparkle 的原生 UI 生命周期通知转交 `windows/ordinary-windows.ts`，与 Electron 普通窗口共同决定 Dock 显隐。交互式检查发起时登记其检查窗口，发起失败则恢复之前状态；会话结束或 service 关闭时清除原生窗口状态。Dock 管理器仅管理可见策略，不接管原生更新窗口。

普通窗口追踪器负责 Dock 显隐和激活轮换。Launcher owner 管理主窗口的显隐、浮动层级和焦点。窗口职责和焦点策略见 [窗口管理](../../docs/window-management.md)。

`services/inspect/` 为工作区开发实例和 macOS 正式包提供按代码来源定位的本地 Unix socket，CLI 查询不会激活窗口；显式窗口操作复用 `windows/` owner。bootstrap 负责启动和退出清理，窗口状态读取归 `windows/snapshots.ts`，焦点、Dock 与实际快捷键注册由各自 owner 提供只读快照。接口不修改数据路径、单实例或开发运行规则，业务调用继续经 typed Gateway。接入边界见 [运行实例检查](../../docs/inspect.md)，配套 Rust CLI 位于 [`desktop/inspect/`](../../inspect/README.md)。

## Host 与 worker 的代码组织

service 使用 worker 执行业务时，按执行位置划分目录，让路径直接表达运行边界。位于 `src/main/` 下只表示由 main 装配，不表示全部在主线程执行。

```text
services/<service>/
├── host.ts              # main：创建、挂载、关闭 worker，提供宿主调用入口
├── <host-module>.ts     # 按需保留宿主专属的输入读取或系统接线
├── shared/              # 两侧实际共用的类型、纯校验与编解码
└── worker/
    ├── index.ts         # worker 启动入口，初始化并暴露 endpoint
    ├── gateway.ts       # 业务 handler 注册与接入
    └── <business>.ts    # 业务实现、状态及依赖适配
```

- **host 负责装配，worker 负责业务执行。** host 持有 worker 生命周期和 Gateway 接入；业务状态、执行配额、超时、流状态与取消清理由 worker 内的 service／endpoint 持有，不在 host 重复维护。宿主输入读取与业务处理分开，文件按职责命名。
- **通过通信边界调用。** host 不导入 `worker/` 的实现，只创建构建后的 worker 入口并通过 Gateway 调用；worker 不导入宿主实现或 Electron，需要宿主能力时通过 Gateway 调用对应 owner。线程传输机制复用 Gateway，不在 service 内另建业务消息通道。
- **shared 只放两侧真正共用的代码。** 两侧都可依赖 `shared/`，它不反向依赖 host／worker，不加载业务 SDK，不读取文件、环境变量或调用 Electron。类型、纯数据校验和编解码可放入其中；只被一侧使用的实现留在该侧，不为对称而抽取共享层。
- **共用代码不等于共享状态。** shared 模块在两侧各自执行；跨线程传递可序列化数据，不依赖可变对象引用或模块单例在两侧共享。状态归属和更新语义由所属 service 明确。
- **入口与构建保持一致。** worker 的 `index.ts` 只做启动接线，构建配置显式指定独立产物，host 使用该产物路径。移动源码时同步更新构建、调用方、测试和验收工具，验证构建后的 worker 能实际加载并完成 Gateway 调用。
- **日志使用通用采集。** host 使用 `@xiaowei/source-log/worker` 的 `createLoggedWorker`，worker 入口调用 `initializeWorkerLogging`，业务仍使用 `console.*`。源码位置由既有插件注入；通用采集层通过 Node stdout/stderr 保留等级和正文，交给宿主统一落盘，不在业务 MessagePort 新增日志协议。接入方式见 [source-log](../../../packages/source-log/README.md#node-worker-日志采集)。

LLM 生成失败在 worker 的 provider 事件／异常边界记录一次诊断，包含 session、model、API、HTTP 状态或固定错误分类；缺失懒加载实现时保留 chunk 文件名。原始 provider 文案可能包含响应正文或凭据，不直接输出。页面和会话历史继续使用安全错误；Gateway 打开／消费失败由 Rust 集成层补充阶段与错误码，不重复记录已由 worker 诊断的 provider Failed 事件。

该结构只用于实际使用 worker 的 service；按需创建目录，不为普通 service 预建 host／worker／shared 空层。各 service 的具体文件职责、协议和业务行为维护在所属模块文档或 record。

## Gateway 装配与生命周期

平台原语的直接 napi 调用边界见 [xiaowei-rust 平台绑定](../../../crates/xiaowei-rust/docs/platform.md#模块边界)。窗口策略与唤起会话由 `windows/` 管理；System.HideWindow 等宿主业务入口仍由 TS Gateway owner 提供，不在平台包注册服务。

System.OpenPath 校验绝对路径、空字符和文件存在性。macOS 将路径编码为 file URL 后使用 `shell.openExternal` 的原生异步接口，避免 `shell.openPath` 在主线程同步等待首次打开确认；其他平台沿用 `shell.openPath`。System.OpenPath 仍等待操作结果并传播失败，调用方自行决定是否等待；System.OpenUrl 继续只接受 HTTP(S)，不开放任意 file URL 输入。

`services/shortcuts/registry.ts` 统一持有全局快捷键注册及其回调，负责菜单期间的注销与恢复；设置快捷键 owner 通过该注册表管理绑定。Tray 只将注册表快照映射为原生菜单快捷键，不枚举快捷键业务；可见菜单动作与这份快照独立。配置、更新与原生交接见 [桌面快捷键](../../../docs/shortcuts.md)。

- 业务 handler 模块的命名与边界遵循 [Gateway 接入约定](../../../gateway/README.md#接入约定)。
- main 只创建一个 host。业务 endpoint 复用其模块持有的实例，不能因接入 Gateway 再建一份业务状态。
- 先接入依赖，再初始化业务模块、启动模块的后台服务；退出时先关闭 Electron 请求入口，再关闭消费者，最后关闭 Storage 等依赖。初始化失败也要关闭尚未完全接入的实例。
- `app/gateway.ts` 仅调用原生实例的初始化／启动／关闭入口，不判断设置值或编排业务动作。剪贴板的 settings 订阅和 Select 全部在 Rust，main 不再设置剪贴板专属 TS owner。
- 通用 Settings 的校验、持久化和变更协调由 Rust SettingsService 负责；需要立即执行的宿主能力通过 Gateway 调用对应 owner，失败后恢复旧值。这些宿主能力 owner 不读写通用设置存储。独立 service 自己拥有的文件配置仍归该 service，其宿主 gateway 模块可持有配置状态和更新协调，文件格式与读写留在配置模块，不按 Settings 页面来源另建模块。
- handler 的嵌套调用保留原 client 的权限与调用上下文，不能换成高权限宿主 client。窗口目标通过 `electron.target(client.context())` 取得，不接受请求传入窗口 ID；无有效窗口的调用必须失败。
- 清理支持重复调用并等待同一次关闭完成。模块后台任务和订阅先停止，再释放 endpoint 与临时资源，避免访问已关闭依赖。
- preload／renderer 的构建路径从入口传入窗口模块，不能按窗口源码目录推导。

## 开发重载与导航

Launcher 与设置窗口统一使用 `windows/navigation.ts`：开发态只允许当前完整 URL（含 query）的原地址重载，供 Vite fallback reload 使用；其他目标仍拒绝。生产态继续拒绝页面发起的导航；新窗口与 webview 始终禁用。

导航尝试可能被取消，不能在 `did-start-navigation` 销毁当前 document 的 Gateway 会话。主 frame 实际提交导航后清理旧会话，再由新 preload 连接；renderer 退出和窗口销毁也清理。前端不能自动重连复活过期会话。组件热更新边界见 [renderer README](../renderer/README.md#react-热更新边界)。
