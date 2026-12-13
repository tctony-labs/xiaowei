# xiaowei-server-agent

独立 Rust 二进制。使用 [xw-agent](../../crates/xw-agent/README.md) 管理内存会话，通过 [xw-agent-llm](../../crates/xw-agent-llm/README.md) 反向调用 Go 模型服务。没有桌面端或 napi 依赖。

Go 只有在配置 `server.agent_socket` 或 `XIAOWEI_AGENT_SOCKET` 时才监听。路径必须为绝对路径，父目录由宿主提前创建，只允许两个服务访问。Rust 从进程环境读取 `XIAOWEI_AGENT_SOCKET`，默认连接 `/run/xiaowei/gateway.sock`。Go 只接纳一个活跃连接，Rust 断开后退避重连。每条连接拥有独立的内存会话，断开后未完成请求不重放。

Go 的 [assistant](../internal/assistant/chat.go) 提供创建、观察、发送、停止四个内部操作。调用方传入可信账号 ID，Go 检查会话归属。Rust 只接收文本，不注册工具。会话订阅先给出快照，随后推送增量和终态。取消订阅不会停止生成，显式停止指定会话和轮次，结果以 `RunCompleted` 为准。

[模型服务](../internal/llm/gateway.go) 提供 `GetModelInfo` 和 `Generate`。客户端对话 API 尚未接入。Go 为每次发送生成随机引用，通过 `StartRun` 交给 Rust。Rust 只在本轮 `Generate` 时回传引用。Go 独立观察本轮执行，终态或断线时释放授权。

## 模型配置

在 Go 的 [server.yaml 模板](../config/server.example.yaml) 中启用顶层 `llm`，每次启动选择一个文本模型。`model_ref` 是会话和授权使用的本地引用，`model_id` 是上游模型名。按模型能力填写 `context_window` 和 `max_tokens`。仅在 `env_key` 填写环境变量名，密钥由 Go 从进程环境或同目录的 `.env` 读取。未配置 `llm` 时沿用测试模型。已配置但缺少密钥时启动失败。

| `api` | 协议 | 当 `base_url` 以 `/v1` 结尾时的请求路径 |
|---|---|---|
| `openai-completions` | Chat Completions | `/v1/chat/completions` |
| `openai-responses` | Responses | `/v1/responses` |
| `anthropic-messages` | Messages | `/v1/messages` |
| `google-generative-ai` | Gemini | `/v1beta/models/{model_id}:streamGenerateContent?alt=sse` |

前三种由 `go-llm` 处理。Gemini 使用 Google Gen AI Go SDK，保留代理地址前缀，将末尾的 `/v1` 替换为 `/v1beta`。所有协议共用文本历史和输出事件转换，生成失败不自动重发。

## 验证

从仓库根目录执行以下命令。集成测试使用独立临时 socket 和测试模型，无需数据库或模型凭据。

```sh
cargo build --locked -p xiaowei-server-agent
just test-server-agent
```

需要实测时，将 `XIAOWEI_TEST_LLM_CONFIG` 指向包含 `llm` 的完整 Go 配置文件。以下命令通过私有 socket 启动独立的 Rust Agent，向配置的供应商发送两轮测试消息，可能产生费用。

```sh
XIAOWEI_TEST_LLM_CONFIG="$PWD/server/config/server.yaml" just test-server-agent
```
