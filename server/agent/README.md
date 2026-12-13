# xiaowei-server-agent

独立 Rust 二进制。使用 [xw-agent](../../crates/xw-agent/README.md) 管理内存会话，通过 [xw-agent-llm](../../crates/xw-agent-llm/README.md) 反向调用 Go 模型服务。没有桌面端或 napi 依赖。

本地运行使用 [`just server`](../README.md#本地开发)，启动器自动分配 socket。单独启动 Go 时，只有在配置 `server.agent_socket` 或 `XIAOWEI_SERVER__AGENT_SOCKET` 时才监听。路径必须为绝对路径，父目录由宿主提前创建，只允许两个服务访问。Rust 从进程环境读取 `XIAOWEI_AGENT_SOCKET`，默认连接 `/run/xiaowei/gateway.sock`。Go 只接纳一个活跃连接，Rust 断开后退避重连。每条连接拥有独立的内存会话，断开后未完成请求不重放。

生产使用[独立镜像与 Compose](../docs/deployment.md#单独更新-agent)。容器内的 `XIAOWEI_AGENT_READY_FILE` 指向私有 tmpfs，握手并加载 MCP 配置后创建标记，连接关闭时删除。`--healthcheck` 只检查该标记，不连接业务 socket，也不要求所有外部服务在线。本地开发无需设置。

断开后，Agent 等待 100 毫秒再连接。每次失败后等待时间翻倍，最多 5 秒。短暂重启只记录断开和连接成功。断开 5 秒后若仍无法连接 socket，下一次失败会记录原因和重试间隔，此后每 30 秒最多提醒一次。首次启动就无法连接时立即提醒。握手超时和协议错误单独记录。

Go 的 [assistant](../internal/assistant/chat.go) 提供创建、观察、发送、停止四个内部操作。调用方传入可信账号 ID，Go 检查会话归属。Rust 接收文本，按[模型配置](#模型配置)决定是否注册 WebFetch。服务端主会话关闭自动标题生成。会话订阅先给出快照，随后推送增量和终态。取消订阅不会停止生成，显式停止指定会话和轮次，结果以 `RunCompleted` 为准。

[模型服务](../internal/llm/gateway.go) 提供 `GetModelInfo` 和 `Generate`。Go 为每次发送生成随机引用，通过 `StartRun` 交给 Rust。Rust 只在本轮 `Generate` 时回传引用。Go 独立观察本轮执行，终态或断线时释放授权。

## 登录后的对话

启用 Agent socket 后，Go 注册[对话契约](../../contracts/proto/xiaowei/server/assistant.proto)。每个账号在当前 Agent 连接上共享一条主会话。先通过认证 WebSocket 观察对话，用首帧快照替换当前视图，再按轮次和消息 ID 更新内容。发送和停止也支持认证 HTTP。发送回执丢失时先重新观察，避免自动重发。

手机断线或取消观察时，已接纳的回答继续生成。重新连接后能恢复最近的对话和进行中的回答。历史保存在内存中，Go 与 Agent 的 UDS 连接中断后会失去上下文。当前每个 Agent 实例沿用 [16 条会话上限](../../crates/xw-agent/src/session.rs)，退出账号不释放已有对话。

## 模型配置

在 Go 的 [server.yaml 模板](../config/server.example.yaml) 中启用顶层 `llm`，填写主模型的 `api`、`base_url`、上游模型名 `model_id`、`context_window` 和 `max_tokens`。Go 创建会话时固定传入 `model_ref = "default"`。Rust 在 `GetModelInfo` 和 `Generate` 中回传该引用。App 不传模型参数，模型密钥只在 Go 端使用。

本地可将 `llm.env_key` 设为已有的密钥变量名，Go 先查进程环境，再查同目录的 `.env`。生产可直接填写 `llm.api_key`。两项并存时，先按[配置优先级](../docs/persistence.md#配置加载)合并字段，再使用 `env_key` 指向的非空密钥，否则回退到 `api_key`。未配置 `llm` 时使用内置测试模型。启用模型后若缺少密钥或其他必填项，启动失败。

| `api` | 协议 | 当 `base_url` 以 `/v1` 结尾时的请求路径 |
|---|---|---|
| `openai-completions` | Chat Completions | `/v1/chat/completions` |
| `openai-responses` | Responses | `/v1/responses` |
| `anthropic-messages` | Messages | `/v1/messages` |
| `google-generative-ai` | Gemini | `/v1beta/models/{model_id}:streamGenerateContent?alt=sse` |

四种协议共用 Pi Go 的流式生成与历史转换。常规对话按会话使用稳定的缓存键，隔离生成不传会话标识。Gemini 将地址末尾的 `/v1` 替换为 `/v1beta`。

| 协议 | 新增工具 | 移除工具 |
|---|---|---|
| Responses | `additional_tools` | 保留历史，追加不可用提示并用 `allowed_tools` 限制调用 |
| Anthropic Messages | `tool_addition` | `tool_removal` |
| Chat Completions | 更新完整列表 | 支持 `allowed_tools` 时保持原声明，只更新可选集合 |
| Gemini | 更新完整列表 | 更新完整列表 |

`llm.compat.incremental_tools` 控制 Responses 和 Messages 的增量能力，默认开启。兼容代理不支持时设为 `false`。Messages 使用 Pi 的 inline-tools 和缓存断点。实际命中情况由供应商决定。

`llm.compat.allowed_tools` 控制 OpenAI 协议的工具白名单。默认在增量 Responses 和 `api.openai.com` 的 Chat Completions 上启用，兼容 Chat 代理确认支持后可显式设为 `true`。移除全部工具时使用 `tool_choice: none`。关闭白名单后发生移除时发送当前完整列表。Go 按当前有效集合检查模型输出，Rust 在执行前再次校验会话可见性。

主模型可通过 [ToolSearch](../../crates/xw-agent/README.md#系统上下文与工具执行) 加载并直接调用 `CurrentTime`，无需辅助模型。

### WebFetch

在同一 `llm` 下设置可选的 `auxiliary_model_id`，下次启动后，新连接创建首个会话时通过 `GetModelInfo` 查询 `auxiliary`。配置了辅助模型才注册 [WebFetch](../../crates/xw-agent-tools-web/README.md)。主模型和辅助模型共用 API、地址、凭据和模型预算，前者负责决定何时调用工具及组织最终回复，后者只在提取网页内容时使用。提取请求只含网页和提取指令，不带对话历史或工具。主对话和提取共用本轮授权，停止回答时取消正在进行的抓取或提取。

例如发送「请用 WebFetch 读取 https://example.com/ 并给出英文标题」。服务端与桌面端共用 `WebFetch::new()`，使用运行环境的 DNS 和默认 HTTPS 客户端设置，允许访问网络可达的内网地址和自定义端口，仍校验 TLS 证书。生产容器使用[独立网络](../docs/deployment.md#上海部署目录)。

## 共享 MCP

在 Go 的 `server.yaml` 中启用顶层 `mcp.servers`，见[本地模板](../config/server.example.yaml)和[部署模板](../deploy/server.example.yaml)。省略或配置空列表时不连接外部 MCP。**所有已登录用户共享同一组服务和凭据，均可调用服务开放的工具，包括写操作。** 请只配置允许所有账号使用的权限。每个会话仍须独立通过 ToolSearch 加载工具声明。

每个服务需要唯一的 `id` 和 Rust Agent 可达的 Streamable HTTP `url`。ID 为 1–24 个 ASCII 字母、数字、下划线或连字符，不能含 `__`。单次操作的 `timeout` 默认 `30s`，须为正的整毫秒数。匿名服务可省略凭据。需要认证时，`bearer_token` 填原始令牌，或用 `env_key` 指定变量名。Go 优先查进程环境，变量不存在时查同目录的 `.env`，取不到非空值时回退到 `bearer_token`。指定了 `env_key` 却没有可用令牌会导致配置检查失败。

Rust 在每次 UDS 建连时通过私有的 [Mcp.GetServers](../../contracts/proto/xiaowei/agenthost/mcp.proto) 读取一次快照，使用[共享 MCP 客户端](../../crates/xw-agent-tools-mcp/README.md)连接服务。首次发现工具最多等待 1 秒，尚未就绪的服务在后台继续连接，失败时自动重试。Go 不向 App 或模型传递连接配置。修改服务列表或凭据后重启 Go，Rust 会自动重连，原内存会话随连接断开而丢失。

## 验证

仓库根目录的 `just test` 包含 Go 与 Rust 的联调测试，默认使用独立临时 socket 和测试模型，无需数据库或模型凭据。设置[测试数据库](../README.md#测试与构建)后，额外验证登录、认证对话、断线恢复和账号隔离，模型请求只访问本地测试服务。

`TestSharedMCPAcrossAccounts` 和 `TestMCPFailureAndGoRestart` 使用本地模拟 HTTP 服务验证跨账号共享、按会话发现、服务故障时继续对话和重连后更新配置。

### 真实 MCP 验收

1. 在 `server/config/server.yaml` 中配置支持工具调用的主模型和[共享 MCP](#共享-mcp)。`mcp.servers` 是对象数组，需在 YAML 中维护，凭据可以通过 `env_key` 引用。建议先用只读凭据。
2. 在仓库根目录执行 `just server`。若已启动，在同一终端按 `r` 重启 Go。启动日志中 `MCP server=<id> status=Ready` 表示已获取工具目录。`Connecting` 表示首次等待结束时仍在连接。
3. 使用 App 登录本地服务，分别询问 Home Assistant 中已知传感器的读数和 Tesla 当前电量。确认回答与各自服务的数据一致，并通过服务端调用记录核对确实调用了对应的查询工具。
4. 换另一个账号重复查询，确认也能使用同一组服务，并且看不到前一个账号的对话。

### 真实模型与内置工具验收

需要实测时，将 `XIAOWEI_TEST_LLM_CONFIG` 指向包含 `llm` 的完整 Go 配置文件。以下命令通过私有 socket 启动独立的 Rust Agent，向配置的供应商发送两轮测试消息，可能产生费用。

```sh
cargo build --locked --target-dir target -p xiaowei-server-agent
XIAOWEI_TEST_AGENT_BIN="$PWD/target/debug/xiaowei-server-agent" \
    XIAOWEI_TEST_LLM_CONFIG="$PWD/server/config/server.yaml" \
    go -C server test -count=1 -run '^TestLiveModel$' ./internal/assistant
```

把上述测试名替换为 `^TestLiveWebFetch$` 可验证网页提取和结果回传。需要配置辅助模型，并能访问测试网页。该测试会请求 example.com 并调用配置的两个模型。

`^TestLiveDeferredTime$` 在没有辅助模型的情况下验证时间工具的搜索和调用。使用同一配置运行 `go -C server test -v -count=1 -run '^TestLiveToolChanges$' ./internal/llm` 可单独检验六轮工具变化和缓存统计，只使用合成工具声明。
