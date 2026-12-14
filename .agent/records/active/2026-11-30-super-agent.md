# Super Agent · 从一条对话开始

## Why

手机上的用户应该能随时接着和小微聊，不需要了解助手在哪里运行、如何选择工具或分配工作。先验证一个最小场景。用户让小微写一张海边的明信片，接着说「再短一点」，小微能沿用上一轮内容。

## What

**MVP 已完成。** [iOS 和 Android 客户端](../../../mobile/README.md)登录后进入当前账号的主对话，支持流式回答、停止和多轮追问。Go Server 和 Rust Agent 已分镜像部署，iOS Release 真机和 Android 模拟器验收通过。

## How

```mermaid
flowchart LR
    UI["iOS · NSH TSX"] <-->|Gateway FFI| Mobile["移动端 Rust"]
    Mobile <-->|认证 WebSocket| Go["Go Server"]
    Go <-->|Gateway UDS| Agent["Rust Agent · 内存会话"]
    Go --> DB["PostgreSQL · 账号"]
    Go --> Model["文本模型"]
```

[Go 监听，Rust 主动连接](2026-11-30-super-agent/server-architecture.md)。Go 按账号管理会话归属，Rust 在同一条连接上反向调用 Go 的模型服务。手机断线后可以重新订阅，前提是 Go 与 Agent 之间的连接仍在。

MVP 仅覆盖无工具对话。跨重启恢复、工具和多设备协作留给后续场景，整体方向见 [Personal Agent 提案](../proposed/2026-11-02-personal-agent.md)。

### 与 Mobile、Server 同步

本记录统一跟踪业务进度和验收，两个基础事项各自维护通用能力。三个地方通过链接同步，不复制进度表。

| 事项 | 何时更新 |
| --- | --- |
| [Mobile](2026-10-25-mobile-development.md) | 正式接入若改变登录恢复、凭据或连接生命周期，在该记录补宿主行为与回归结果 |
| [Server](2026-10-11-server-development.md) | 若需调整通用认证、传输、存储或部署，在该记录补复用边界与交付影响 |
| Super Agent | 评审决定、对话行为和联调结果写在下方。正式开发时在同一变更中对齐业务 proto、生成物、服务端实现与 iOS 调用 |

## Current work

- [x] 分支已对齐到 `origin/feat_nsh` 的 `211c172`。用户确认登录后直达对话、回复不带标志、末尾显示动态圆点。
- [x] iOS 和 Android 共用登录后的对话页，左上菜单打开账号抽屉，保留查看连接、重试和退出入口。对话服务未接入时保留草稿并明确提示未发送。
- [x] Go 和 Rust 分镜像，目标是兼容升级时可独立重启 Agent。
- [x] 整理 [Gateway 通用协议与 UDS 适配设计](2026-11-30-super-agent/gateway-uds.md)和[服务端绑定目标](2026-11-30-super-agent/server-architecture.md#服务端-rust-入口与生成目标)。同一条连接承载 Go 调 Agent、Rust 调 Llm，首版共六个方法。
- [x] S1a 已完成[通用协议](../../../contracts/proto/gateway/protocol.proto)、三语言生成、互读和[现有适配器兼容验证](../../../gateway/tests/README.md#gateway-v1-协议兼容)。
- [x] 在 S1a 后插入 [NSH 移动端接入](../../../mobile/README.md#应用内通信)，使用 Gateway v1 双向调用账号和连接观察器。
- [x] S1b 完成 [UDS 双向一元调用](../../../gateway/README.md#unix-socket)，Go、Rust、TS 的九种组合均已互通。
- [x] S2 完成 UDS 响应流、按需读取、远端取消和断线清理。
- [x] S3 合并原服务端绑定和无工具对话两个切片。[Rust 入口](../../../server/agent/README.md)使用共享模型适配，Go 负责每轮授权，双进程联调通过。
- [x] S4 接入[四种模型协议](../../../server/agent/README.md#模型配置)，Go 每次启动配置一个文本模型。
- [x] S5a 接入认证对话 API，已通过真实登录和独立测试客户端验收。
- [x] S5a.1 完善本地开发入口，联动启动、独立重启和退出 Go Server 与 Rust Agent。
- [x] S5b 将 iOS 现有对话界面接到认证响应流，完成真实模型联调。
- [x] S6a Go 和 Rust 分镜像构建，CI 支持按组件发布并固定另一端 digest。
- [x] S6b 隔离 Compose 验证 Agent 独立替换、在途回答中断和原账号连接继续对话。
- [x] S6c 发布 CI 构建两个镜像，生产部署和 iOS 真机验收通过。
- [x] Android 模拟器对话验收完成，覆盖账号恢复、流式回答、停止、追问和本地真实模型联调。

### Server 实施切片

首版只做登录后每个账号一条对话，支持多轮文本、流式显示和停止。以下按交付依赖列出各切片及验收范围。

```mermaid
flowchart LR
    A["S1a 通用协议"] --> B["S1b 双向调用"] --> C["S2 流和取消"]
    C --> E["S3 服务端绑定与无工具对话"]
    E --> F["S4 真实模型"]
    E --> G["S5a 账号与对话 API"] --> J["S5a.1 本地开发入口"] --> H["S5b iOS 联调"]
    F --> J
    F --> I["S6a 分镜像构建"] --> K["S6b 独立更新验收"]
    K --> L["S6c 生产部署"]
    H --> L
```

| 切片 | 交付边界 | 独立验收 |
| --- | --- | --- |
| S1a · 通用协议 | [Gateway 协议](2026-11-30-super-agent/gateway-uds.md)覆盖 Manifest、一元与流式调用、取消和事件。配置 Go、Rust、TS 三个生成目标 | 重生成无差异。三端按六个方向互读 25 个纯 PB 样例，覆盖可选字段、空值和错误。验证 Node-API、MessagePort、Electron IPC 现有能力的协议映射 |
| S1b · UDS 双向调用 | 在 Gateway 实现分帧、监听、连接、握手与清单交换，接入 Go 本地分发、Rust registry 与 TS Node 入口 | 覆盖拆包、粘包、截断、非法长度。独立进程互换角色，同一连接可反向调用。验证空响应、错误、版本或所需方法不兼容、未注册方法 |
| S2 · 流和取消 | 支持开流、按需读取、终态、限额、取消和断线清理 | 同一连接挂起 next 时反向调用仍能完成。取消只影响目标，新连接丢弃旧结果，不重放写请求 |
| S3 · 无工具对话 | [独立 Rust 入口和 Go 绑定](2026-11-30-super-agent/server-architecture.md#服务端-rust-入口与生成目标)开放六个方法。Rust 管理内存会话和执行，Go 提供测试模型并校验每轮归属 | 两端独立构建，通过真实 UDS 反查模型信息、传递上轮回答、去重和隔离并发账号。取消观察不误停，停止后可以继续发送 |
| S4 · 真实模型 | Go 接一个文本模型，凭据和供应商配置留在 Go，复用 S3 的 AgentHost | 真实模型完成多轮追问。用可控上游验证停止、部分响应后失败、缺失终态和再次发送 |
| S5a · 认证对话 API | 在同一变更对齐单会话业务契约、生成物、Go 账号归属和认证 WS 的发送、观察、停止。使用测试客户端验收 | 无需 iOS 或真实模型。首帧返回快照，随后收到增量。重订阅可恢复，其他账号不能观察或中断，原登录及 HTTP 一元调用通过回归 |
| S5a.1 · 本地开发入口 | `just server` 确保共享 PostgreSQL 就绪并启动 Go Server 与 Rust Agent，使用本次启动专属 socket 和已有模型配置 | 两个进程能独立重启。Ctrl+C 或关闭启动终端后，本次启动的服务进程退出，HTTP 端口和 socket 释放，保留共享数据库 |
| S5b · iOS 联调 | 从 xw-api 经 xiaowei-mobile、NSH 接入已认证的响应流和取消，复用登录连接与已有 UI | iOS 展示增量、停止并继续追问。切后台后已接纳的回答继续执行，回前台用快照替换旧视图，不丢失或重复拼接 |
| S6a · 分镜像构建 | Go Server 和 Rust Agent 各自构建镜像 | 发布流程可以单独选择组件，固定另一端镜像摘要 |
| S6b · 独立更新 | Compose 共享专用 socket 目录。Go 监听，Rust 主动连接和重连 | 回答中只替换 Agent，Go 和账号连接保持，未完成回答明确中断。新 Agent 可接收下一次输入，旧请求不自动重放 |
| S6c · 生产验收 | 两个镜像按[部署流程](../../../server/docs/deployment.md)上线 | 服务健康检查、认证连接和 iOS Release 真机对话通过 |

## Outcome

2026-12-14 Android 与 iOS 统一使用[对话入口](../../../mobile/App.tsx)。Android API 36 模拟器通过[账号和对话测试](../../../mobile/README.md#检查和验收)共 8 项。另用隔离 PostgreSQL、Go Server、Rust Agent 和可控流式模型联调，验证切后台期间继续生成、回前台恢复且不重复、手动停止取消上游请求、追问和重开恢复。

同日使用 Android 模拟器连接本地服务和真实模型，Tesla MCP 就绪后，询问车辆充电进度得到电量、功率和预计剩余时间。此次验收覆盖客户端对话，未核对具体工具调用和车辆读数，未在 Android 真机或生产环境复验。

2026-12-13 完成 MVP 验收。发布 CI 构建 Go Server 与 Rust Agent 镜像，生产环境已启用真实模型。用户在 iPhone 15 Plus 上确认 Release 版对话可用。[会话保存在内存中](../../../server/agent/README.md#登录后的对话)，未启用 rollout。Go 与 Agent 重连后从新对话开始。

2026-12-13 S6 本地验收通过。[隔离环境](../../../server/README.md#测试与构建)分别使用流式测试服务和真实模型，在首段文本后替换 Agent。原 WebSocket 收到明确中断，保持账号访问并在新会话完成下一轮。测试服务额外核对旧请求已取消且没有重放。强制终止 Go 后能清理失效 socket，原 Agent 自动重连。继续使用内存会话。发布、升级和回滚入口见[部署文档](../../../server/docs/deployment.md)。

2026-12-13 S5b 已完成。[移动端对话](../../../mobile/rust/src/chat.rs)复用登录后的 WebSocket，通过 [NSH Gateway](../../../mobile/README.md#应用内通信)向 iOS 提供发送、观察和停止。iPhone 17 Pro 模拟器使用临时账号、独立数据库和本地配置的真实模型完成多轮对话。切后台中断观察后，服务端继续回答，回前台按快照恢复。手动停止时 Go 确认模型调用已取消，随后可以继续追问，重开 App 仍能恢复对话和停止状态。

同日曾用 `com.tctony.xiaowei` 直连本地 `just server` 复验上述流程。按 `r` 重新编译并启动 App 后，登录态、部分回答和停止状态均已恢复，继续追问能正确复述首轮代号。此过程保持 Go 和 Rust 进程运行。[Server Agent](../../../server/agent/src/gateway.rs) 仍使用内存会话，未启用 rollout。复验后移除模拟器的 `xcrun` 适配，确认 `just ios` 和 `r` 均可启动 NSH 默认宿主。

2026-12-13 S5b 联调前已统一[服务端配置](../../../server/docs/persistence.md#配置加载)。Go 保留单模型，固定模型引用，支持本地密钥变量和生产直接配置。开发数据库交给 Docker CLI，生产 Compose 与 Go 配置分开维护。独立 PostgreSQL、Rust Agent 联调及 Go 竞态测试通过，隔离 Compose 验证了预检查、登录、重建和备份恢复。首次升级的配置要求见[迁移说明](../../../server/docs/deployment.md#升级与回滚)。

2026-12-13 S5a.1 已完成。[本地开发入口](../../../server/README.md#本地开发)统一为 `just server`。每次启动使用独立的临时 socket。Go 和 Rust 二进制直接由控制脚本管理，避免原来的脱离终端进程组残留。联调测试并入 `just test`。

隔离 Compose 和伪终端验收通过。检查未登录时的对话鉴权、HTTP 就绪和 UDS 握手，分别按 `r`、`a` 后只有目标进程换新，连接恢复。强制终止 Go 后按 `r` 也能清理遗留 socket 并重新连接。Ctrl+C 和关闭终端均释放两个进程、HTTP 端口和临时目录，数据库仍健康。

启动脚本 25 项测试、`just check` 和使用独立 PostgreSQL 的完整 `just test` 通过。格式化测试的临时仓库已补齐 `gateway/go`，Go 竞态测试使用本次构建的 Rust Agent。

2026-12-13 S5a 已完成。[认证对话契约](../../../contracts/proto/xiaowei/server/assistant.proto)由 Go 按登录身份关联主会话。每个账号在当前 UDS 连接上使用稳定创建键，发送与停止校验会话归属。未配置 Agent socket 时保持原有接口集合。[容量与重启限制](../../../server/agent/README.md#登录后的对话)沿用内存会话策略。

[集成测试](../../../server/cmd/server/assistant_integration_test.go)通过 PostgreSQL、真实登录、WebSocket、独立 Rust Agent 和本地流式模型验证快照、增量、断线恢复、跨账号拒绝、HTTP 重试去重、输入冲突、停止和继续发送。取消观察不会停止回答，迟到的停止请求不影响后一轮。并发首次观察和 Agent 离线有独立回归用例。

2026-12-13 S4 已完成。Go 通过 `go-llm` 接入 Chat Completions、Responses 和 Anthropic Messages。该版本未提供原生 Gemini 适配，使用 Google Gen AI Go SDK 调用 `streamGenerateContent`。供应商调用共用文本与事件转换，沿用现有 Gateway、Llm 契约和 Rust AgentHost。

[双进程实测](../../../server/internal/assistant/live_test.go)先用同一代理的 `luna` 别名验证四种协议，再通过 Gemini 原生 `streamGenerateContent` 接口分别调用代理中的两个 Gemini 模型别名 `neon` 和 `hydrogen`。各组均完成两轮流式问答，第二轮正确复述第一轮代号。

[协议测试](../../../server/internal/llm/model_test.go)核对路径、鉴权、用量和 503 不重试。[可控上游](../../../server/internal/assistant/provider_test.go)验证部分输出后失败、缺失终态、停止取消 HTTP 请求，以及同会话继续发送。

2026-12-13 S3 已完成。Go 命令目录改为 `cmd/server` 和 `cmd/healthcheck`，二进制名称不变。桌面端和 [server/agent](../../../server/agent/README.md) 共用 [xw-agent-llm](../../../crates/xw-agent-llm/README.md)。复用原 Agent、Llm 和 Gateway 协议，未新增 proto。Rust 服务端依赖不含桌面入口和 napi。

当时的联调测试用独立 Rust 进程和 Go 测试进程跑通六个方法。第二次仅发送「再短一点」，无记忆测试模型从上轮回答中取得「杭州」。[联调用例](../../../server/internal/assistant/chat_test.go)连续十轮通过竞态检测，覆盖重复和冲突输入、账号隔离、取消观察、指定轮次停止后继续发送，以及断线后不重放。当前会话仅在本条 UDS 连接内有效，重连后重新创建。

Go 在接受 Agent 连接时解析四条路由，未启用监听时无需初始化这些路由。改动前本机 QEMU 运行 AMD64 镜像时曾出现健康检查和登录故障，未确定底层原因。改动后同一 AMD64 镜像两次通过现有 Go 服务的隔离 Compose 验收。带独立 PostgreSQL 和 Rust 进程的 Go 全量竞态检查、Gateway 互操作、Rust Agent、桌面及 iOS 现有回归通过。

2026-12-13 S2 已完成。Go、Rust、Node.js 复用 Gateway v1 的流和取消帧，[九种组合](../../../gateway/tests/README.md#unix-socket)均可在挂起读取时反向调用。三端均验证取消只影响目标、重复取消仍有确认、并发达到限额后拒绝新流。断开后不重放旧请求，旧结果不会进入新连接。未新增 proto 或接入后台业务，NSH 保持一元调用与取消。

2026-12-13 S1b 已完成。[Gateway 互操作测试](../../../gateway/tests/README.md#unix-socket)用独立进程跑通 Go、Rust 和 Node.js 九种监听与连接组合，在同一连接内嵌套调用，验证空 PB、非空 PB 和结构化错误。三端均拒绝不兼容的握手，未知方法和不匹配的调用不会分发到其他服务，过期代次会结束连接。各端单测覆盖分帧和在途调用断线。Rust 与 TS 复用 NSH 的帧分发逻辑，iPhone 17 Pro 模拟器三项回归通过。未修改服务端业务、模型或部署。

2026-12-13 插入的 NSH 改造已完成。NSH 只绑定通用端点，TS 调用 Rust 的账号服务，Rust 反调 TS 通知连接状态。复用 S1a 的 Frame 与清单，现有桌面适配器保持原有协议。Gateway 测试覆盖双向嵌套、取消、关闭和异常帧，iOS 验收见[移动端记录](2026-10-25-mobile-development.md#outcome)。

2026-12-13 S1a 已完成。[契约生成配置](../../../contracts/generate.config.json)从同一份通用协议输出 Go、Rust、TS 三个独立包。连续两次 `just gen` 产物一致，`pnpm contracts:test` 通过 25 组样例的六向互读、截断拒绝和未知字段兼容检查，`just check` 通过。UDS 分帧和握手留在 S1b，事件仅定义协议，已有适配器未迁移。

`pnpm gateway:test` 已验证真实 Rust napi、Worker 和模拟 Electron IPC 的调用、流、取消和错误，支持事件的两端还验证了订阅和投递。独立 Electron 进程的 11 项检查通过，覆盖真实 IPC 调用的 PB 表示。Worker 清单的并发上限可超过 uint32，已用 4294967296 复现编码失败，将该字段按原编号扩为 uint64 并纳入三语言样例。生产代码没有接入新包。

2026-12-13 已移除独立原型工程。后续按[移动端 UI 原型开发约定](../../../mobile/README.md#ui-原型开发)使用同一工程的临时 TSX 入口。验证了预览和正式入口共用包名，正式构建未包含模拟回复。登录与对话页标志对齐、空密码校验时按钮位置、侧栏邮箱与连接状态间距已纳入正式测试，iPhone 17 Pro 模拟器上 3 项测试通过。

2026-12-12 空对话欢迎语上移 5 pt。未发送提示改用输入框上方的 NSH Toast，3 秒后消失，草稿保留。此前提示会把欢迎语上推 10 pt，修复后在 iPhone 17 Pro 模拟器上，提示出现前、显示中和消失后，欢迎语与输入框坐标均不变。账号恢复与异常重试见 [Mobile](2026-10-25-mobile-development.md#current-work)。

2026-12-12 在临时目录调用仓库现有 Rust 绑定生成器，仅选择 `xiaowei.agent.Agent` 和 `xiaowei.llm.Llm`。生成文件只引用 `proto-agent-rs` 和 `proto-llm-rs` 两个业务消息包。生成器自身仍读取其他 descriptor，正式输出路径尚未配置。

2026-12-12 传输层评审草案改用 4 字节大端长度加 PB Frame，替代早期 JSON 控制头试验。在临时目录从同一份协议生成 Go、Rust、TypeScript（Node.js）类型，三种语言分别监听和连接，9 种组合均通过 14 个样例的真实 UDS 收发检查。此检查仅覆盖传输格式，正式适配器、业务接入、取消与重连尚未实现。

2026-12-12 正式 iOS 和原型的对话页顶部居中显示小微标志。无历史时只显示「我能帮你做什么」，移除建议问题。左侧账号抽屉将状态点与服务器地址放在邮箱下方。登录出错时，提示在按钮下方展示。iPhone 17 Pro 模拟器上，正常、邮箱格式错误、密码错误和退出恢复后登录按钮的 y 坐标均为 526 pt。正式与原型共 6 项测试通过，两个模拟器包均构建成功。

2026-12-12 已将确认过的原型接入[正式 iOS 入口](../../../mobile/App.tsx)，移除演示登录与预写回答。通过 NSH 检查和构建、TypeScript、Biome、移动核心测试和 iOS 设备目标编译检查。模拟器包已安装并启动，确认首次打开显示正式登录页。

- [账号链路](../../../mobile/tests/account-flow.tsx)在 iPhone 17 模拟器通过隔离 Go 服务验证未登录限制、错密码、登录、认证 WS、凭据轮换、恢复、草稿保留和退出。模拟器 Keychain 的修复见 [Mobile](2026-10-25-mobile-development.md#current-work)。
- [对话组件](../../../mobile/tests/chat-flow.tsx)使用隔离的测试回复，在模拟器验证了逐步显示、停止保留部分文字、追问和失败后再次发送。该轮仅验证界面，真实服务联调见上方 S5b 和 S6。
