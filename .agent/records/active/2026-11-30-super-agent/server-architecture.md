# Super Agent · Go Server 与 Rust Agent 的边界

[主记录](../2026-11-30-super-agent.md) · [Personal Agent 总体方向](../../proposed/2026-11-02-personal-agent.md)

**Go 监听，Rust Agent 主动连接。双方共用一条全双工 Unix socket 连接。** Go 管理会话归属和模型调用，Rust 执行多轮文本对话和可选的 [WebFetch](../../../../server/agent/README.md#webfetch)。两端已通过[模型服务](../../../../server/agent/README.md#模型配置)验证真实文本生成，Go 已接入[认证对话服务](../../../../server/agent/README.md#登录后的对话)，[分镜像编排](../../../../server/docs/deployment.md#单独更新-agent)已通过独立替换验收。

遵循 [Gateway 的依赖方向](../../../../gateway/README.md#依赖方向)，Go Server 和 Rust Agent 各自装配 Gateway 的 UDS 适配器，无需引入小微桌面端组件。复用现有业务 PB、方法路由、流和取消语义。

## 谁建立连接

Go 是常驻宿主，按[进程配置](../../../../server/agent/README.md)启用监听。生产环境使用共享目录下的 `/run/xiaowei/gateway.sock`。只有 Go 创建和清理 socket 文件，Rust 连接失败或断线后退避重连。Agent 独立升级时，监听端和客户端账号连接可以保持。Go 重启后也由 Rust 恢复连接。

```mermaid
sequenceDiagram
    participant G as Go Server
    participant R as Rust Agent
    G->>G: 监听 gateway.sock
    R->>G: connect
    G-->>R: hello，连接代次与 Llm 清单
    R-->>G: ready，相同代次与 Agent 清单
    G->>R: 调用 Agent 服务
    R->>G: 按需调用 Llm 服务
    Note over G,R: 两个方向都通过同一条连接发起调用
```

由 Go 分配本次连接的 `generation`。双方检查帧版本和[首版所需方法](#首版开放的六个-rpc)。Rust 核对 Go 的两个 Llm 方法，完成本地注册后回送 `ready`。Go 核对 Rust 的四个 Agent 方法后启用连接。首版只接一个 Agent 进程，已有活跃连接时拒绝第二个连接。握手前或断线期间，助手调用返回 `OWNER_UNAVAILABLE`，不阻塞 Go 其他服务。只向两个容器挂载专用目录，约定进程组和文件权限，不暴露 TCP 端口。

## UDS 帧与调用协议

通用部分见 [Gateway 通信协议与 UDS 适配](gateway-uds.md)和[跨语言帧定义](../../../../contracts/proto/gateway/protocol.proto)。双方按同一份契约读取 4 字节大端帧长和一条 PB Frame。Go 监听和 Rust 连入是本部署的选择。Gateway 适配器不依赖业务、账号或特定宿主。

## 服务端 Rust 入口与生成目标

Rust 的 PB 消息包和 Gateway 方法绑定分开生成。桌面与服务端共享消息，分别选择所需 service。[Go 生成目标](../../../../contracts/generate.config.json)在 `proto-server-go` 中包含 Agent、Llm 的消息与描述符。

| 消费者 | PB 类型来源 | Gateway 方法绑定 |
| --- | --- | --- |
| `crates/xw-agent` 核心 | `proto-agent-rs` | 通过 [AgentHost](../../../../crates/xw-agent/src/host.rs) 接收模型能力，核心不接 UDS |
| `crates/xiaowei-agent` 桌面入口 | `proto-agent-rs`、`proto-llm-rs`、`proto-desktop-rs` | `crates/xiaowei-agent/src/gateway_binding.rs`，选择 Agent、Settings、ModelSettings |
| `crates/xw-agent-llm` 公共适配 | `proto-llm-rs` | `crates/xw-agent-llm/src/gateway_binding.rs`，选择 Llm |
| `server/agent` 服务端入口 | `proto-agent-rs` | **独立输出** `server/agent/src/gateway_binding.rs`，只选 `xiaowei.agent.Agent`，模型调用复用公共适配 |
| Rust UDS 适配器 | `proto-gateway-rs` | 仅处理通用帧，不生成业务方法 |

- [绑定配置](../../../../gateway/rust/business_binding_config.rs)直接使用仓库相对路径 `server/agent`，沿用 NSH 接入时已有的模块路径解析规则。
- 服务端二进制装配 `AgentService::new(host)`，实现 AgentHost 时通过类型化客户端调用 Go 的两个 Llm 方法，通过 `auxiliary` 查询辅助模型，未配置时不注册 WebFetch。不引用桌面入口、桌面配置或 napi。服务级绑定能生成更多方法，注册和授权仍限于下表六项。
- `proto-server-rs` 承载 `xiaowei.server.*` 对外 API。服务端内部使用 Agent 和 Llm 不需要引入该包。Go 在 `server/internal/assistant/` 调 Agent，在 `server/internal/llm/` 实现模型服务。两个 Go 模块从原业务 proto 生成对应的消息和描述符。
- `gateway/rust` 的 UDS 适配器只将入站请求分发给绑定的本地 owner。出站使用 [set_remote_invoker_cancellable 和 set_remote_stream](../../../../gateway/rust/src/invoke.rs)。账号归属和供应商凭据留在 Go 业务层。

## 首版开放的六个 RPC

沿用 [Agent](../../../../contracts/proto/xiaowei/agent.proto) 和 [Llm](../../../../contracts/proto/xiaowei/llm/llm.proto) 的完整服务名和消息。两个宿主只在这条连接上开放下列方法。

| Gateway 方法名 | 请求 | 响应 | 语义 |
| --- | --- | --- | --- |
| `xiaowei.agent.Agent.CreateSession` | `CreateSessionRequest` | `CreateSessionResponse` | Go 指定允许的 `config.model_ref` 和稳定的 `client_request_id`，不传工作目录 |
| `xiaowei.agent.Agent.SubscribeSession` | `SubscribeSessionRequest` | `stream AgentEvent` | 首帧为当前会话快照，随后持续观察多轮对话 |
| `xiaowei.agent.Agent.StartRun` | `StartRunRequest` | `StartRunResponse` | 传 `session_id`、`input_id` 和文本，返回已接纳的 `run` |
| `xiaowei.agent.Agent.InterruptRun` | `InterruptRunRequest` | `InterruptRunResponse` | 按 `session_id` 和 `run_id` 停止指定轮次 |
| `xiaowei.llm.Llm.GetModelInfo` | `GetModelInfoRequest` | `ModelInfo` | 按 `model_ref` 查询安全的模型元数据，创建会话时即可调用 |
| `xiaowei.llm.Llm.Generate` | `GenerateRequest` | `stream GenerateEvent` | Rust 传模型引用、系统提示、消息历史和生成选项，有工具时通过上下文更新传递工具声明，并在下一次生成时带上调用和结果 |

```mermaid
sequenceDiagram
    participant I as iOS
    participant G as Go 对话入口
    participant R as Rust Agent
    participant L as Go 模型入口
    participant P as 模型供应商
    Note over G,L: 两个 Go 入口在同一进程
    I->>G: Observe 观察当前账号对话
    G->>G: 验证登录，查找账号的主会话
    opt 首次创建
        G->>R: CreateSession
        R->>L: 按需 GetModelInfo
        L-->>R: ModelInfo
        R-->>G: session_id
    end
    G->>R: SubscribeSession
    R-->>G: SubscriptionReady 会话快照
    G-->>I: 返回会话 ID 和对话快照
    I->>G: Send 发送文本
    G->>G: 验证会话归属和可用模型
    G->>R: SubscribeSession 独立跟踪本轮执行
    R-->>G: SubscriptionReady 会话快照
    G->>R: StartRun(session_id, input_id, input)
    par 接纳响应
        R-->>G: StartRunResponse 含 run_id
        G-->>I: 返回发送回执
    and 后台执行
        R-->>G: RunStarted
        R->>L: Generate
        L->>P: 使用服务端凭据请求生成
        loop 回答中
            P-->>L: 内容片段
            L-->>R: GenerateEvent
            R-->>G: AgentMessageDelta
            G-->>I: 更新回答
        end
        L-->>R: usage 和 finished
        R-->>G: ItemCompleted 和 RunCompleted
        G-->>I: 本轮结束
    end
```

两个 Go 入口共用同一条 UDS 连接。Go 等待 Agent 时释放模型入口需要的锁。每个会话同时只允许一轮执行。

Go 在创建与发送时提供已验证的调用来源。Rust 使用远端来源，禁止复用[桌面注册逻辑](../../../../crates/xiaowei-agent/src/gateway.rs)中的桌面身份和权限。Go 在 `StartRun` 的 `Call.context_ref` 中传入不透明的执行上下文引用，Rust 在本轮 `Generate` 的 `Call.context_ref` 中回传该引用，由 Go 关联会话和授权。该引用随已接纳的执行保留至终态，不随 `StartRun` 返回而失效。创建阶段的 `GetModelInfo` 只返回向 Agent 开放的模型元数据。禁止传递登录凭据、模型密钥或客户端自报的信任标志。供应商的 `options.session_id` 不参与授权。

[Go 发送入口](../../../../server/internal/assistant/chat.go)先建立独立订阅，再为本次提交生成 32 字节随机引用。引用仅在当前连接有效，绑定账号、会话、输入 ID 和模型。[Rust Host](../../../../server/agent/src/host.rs) 用单独的生成客户端携带引用。重复提交或冲突不会替换在途执行的 Host。Go 在拒绝提交、收到终态或断线时撤销对应授权。内部观察流落后时重新订阅，连续三次没有进展才撤销授权，建立订阅或读取快照失败也计入上限。用户侧订阅可独立取消。

公共 Llm 调用和消息转换已从桌面入口提取到 [xw-agent-llm](../../../../crates/xw-agent-llm/README.md)，服务端不直接依赖 `xiaowei-agent`。早期 HTTP over UDS 试验和 Rust 直连模型的实现已移除。

## 流、停止与失败

- **观察会话**。Go 收到 `subscription_ready.session` 后再发送第一条输入。快照包含近期内容，首版无需额外调用 `ReadSession`。同一次 RPC 内的事件有序，`RunStarted` 可能先于 `StartRunResponse` 到达。用稳定的 `input_id` 关联两者，按 `session_id / run_id / item_id` 追加文本，用 `ItemCompleted` 校正内容，按 `RunCompleted.run.status` 判定本轮结果。订阅跨轮次保持。
- **生成模型回复**。Go 按 Llm 契约发送内容块和增量，成功时依次发送 `usage`、`finished`。供应商失败只发一次 `failed`，不再发 `finished`。生成流缺少终态就结束时，保留部分文字并按失败或中断处理。iOS 只收到 Go 从 Agent 事件整理出的对话更新。
- **停止与断线**。手机断线只解除观察，不停止已接纳的执行。用户点停止时才调用 `InterruptRun`。Rust 取消生成流，Go 将取消信号传给供应商请求。`found` 和 `cancellation_requested` 只确认中断请求，最终状态以会话事件或重新订阅的快照为准。
- **错误与重连**。参数错误、无权访问、会话缺失、状态冲突、资源不足、服务离线分别映射到 `INVALID_ARGUMENT`、`UNAUTHORIZED`、`NOT_FOUND`、`CONFLICT`、`RESOURCE_EXHAUSTED`、`OWNER_UNAVAILABLE`。订阅掉线或消费落后时重新订阅，用首帧替换当前视图，不拼接旧增量。会话不存在时明确提示上下文不可用。
- **避免重复生成**。创建、发送和生成均不自动重试。创建键和会话仅在当前 UDS 连接内有效。同一会话内相同 ID 搭配不同输入或配置视为冲突。iOS 收不到发送回执时保留草稿，提示用户先查看对话。手动再次发送会生成新的 `input_id`，可能重复提交已接纳的消息。

## 独立更新的边界

[生产 Compose](../../../../server/deploy/compose.yaml) 运行 `server`、`agent` 和 `db`。[Go Server](../../../../server/deploy/Dockerfile) 和 [Rust Agent](../../../../server/agent/Dockerfile) 各自构建镜像、固定摘要并检查健康状态。Go 的就绪检查不依赖 Agent。Agent 仅加入独立的出站网络，只读挂载共享 socket 目录，在自己的临时目录记录连接状态。

[单独更新 Agent](../../../../server/docs/deployment.md#单独更新-agent) 要求新旧版本兼容。保留方法全名、消息全名、字段编号和既有事件语义，新增字段允许旧端缺省。上线前验证现有 Go 与新旧 Rust 的组合。

[隔离验收](../2026-11-30-super-agent.md#outcome)已验证回答中替换 Agent 时，Go 和客户端账号连接保持，未完成的回答明确中断。新 Agent 就绪后可在原 WebSocket 上发起新对话，旧请求不会自动重放。[内存会话](../../../../server/agent/README.md#登录后的对话)随 UDS 连接结束，MVP 不恢复跨重启的上下文。
