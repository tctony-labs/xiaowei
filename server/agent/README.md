# xiaowei-server-agent

独立 Rust 二进制。使用 [xw-agent](../../crates/xw-agent/README.md) 管理内存会话，通过 [xw-agent-llm](../../crates/xw-agent-llm/README.md) 反向调用 Go 模型服务。没有桌面端或 napi 依赖。

Go 只有在配置 `server.agent_socket` 或 `XIAOWEI_AGENT_SOCKET` 时才监听。路径必须为绝对路径，父目录由宿主提前创建，只允许两个服务访问。Rust 从进程环境读取 `XIAOWEI_AGENT_SOCKET`，默认连接 `/run/xiaowei/gateway.sock`。Go 只接纳一个活跃连接，Rust 断开后退避重连。每条连接拥有独立的内存会话，断开后未完成请求不重放。

Go 的 [assistant](../internal/assistant/chat.go) 提供创建、观察、发送、停止四个内部操作。调用方传入可信账号 ID，Go 检查会话归属。Rust 只接收文本，不注册工具。会话订阅先给出快照，随后推送增量和终态。取消订阅不会停止生成，显式停止指定会话和轮次，结果以 `RunCompleted` 为准。

[模型服务](../internal/llm/gateway.go) 提供 `GetModelInfo` 和 `Generate`。当前使用无记忆的测试模型，尚未接入外部供应商或面向客户端的对话 API。Go 为每次发送生成随机引用，通过 `StartRun` 交给 Rust。Rust 只在本轮 `Generate` 时回传引用。Go 独立观察本轮执行，终态或断线时释放授权。

从仓库根目录执行以下命令。集成测试使用独立临时 socket 和测试模型，无需数据库或模型凭据。

```sh
cargo build --locked -p xiaowei-server-agent
just test-server-agent
```
