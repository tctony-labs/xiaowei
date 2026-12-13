# xw-agent-tools-mcp

共享 Rust 库，基于 `rmcp` 的 Streamable HTTP 客户端。宿主负责配置和授权。该库不读配置文件，不维护账号关系，也没有默认连接。[服务端 Agent](../../server/agent/README.md#共享-mcp) 为同一条 UDS 连接上的所有账号装配一个 Manager。

## 连接和会话

在 Tokio runtime 中为每个授权范围创建独立的 `Arc<Manager>`。用 `apply(Vec<ServerConfig>)` 提交完整快照，每项包含唯一的 `id`、HTTP(S) 地址、可选 Bearer token 和超时。ID 使用最多 24 个 ASCII 字母、数字、下划线或连字符，不能包含连续两个下划线。凭据仅用于 HTTP 请求。客户端禁用重定向，并用 WebPKI 根证书校验 HTTPS。

`apply` 返回时连接可能仍在建立。通过 `status(id)` 查询状态，或用 `wait_for_initial()` 等待当前各服务首次就绪或失败。每个服务独立初始化、分页读取工具列表并监听 `notifications/tools/list_changed`。连接或刷新失败时清空对应目录，重连从 1 秒开始指数退避，上限 60 秒。配置未变的连接保留，删除或变更立即撤销旧句柄。移除全部服务用空快照。取消或超时不自动重试工具调用，无法保证远端副作用已经停止。

宿主在会话加载后用 `AgentService::set_session_tool_source` 绑定 Manager。[通用工具发现](../xw-agent/README.md#系统上下文与工具执行) 负责按需加载。模型直接调用 `mcp__服务ID__工具名`，遇到不兼容字符或超长名称时使用截断和哈希后缀，转发时仍用原名。参数按工具的 JSON Schema 校验，禁用外部文件和 HTTP 引用解析。模型可见结果包含结构化数据及文本，最多 32 KiB，超出时按 UTF-8 字符边界截断并标注。工具返回的错误沿用 Agent 工具失败路径。

## 测试

在仓库根目录执行 `cargo test --locked -p xw-agent-tools-mcp`。测试使用临时回环 HTTP 服务，覆盖鉴权、分页、取消、超时、重连、目录通知、配置替换、撤销和完整 Agent 对话。
