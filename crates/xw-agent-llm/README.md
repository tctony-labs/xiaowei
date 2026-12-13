# xw-agent-llm

为实现 [AgentHost](../xw-agent/src/host.rs) 的宿主提供模型信息查询和生成流。宿主传入已授权的 Gateway Client，自行处理连接管理、配置与辅助模型选择。这个包只依赖通用 Gateway 和 Agent 领域类型、运行时接口、Llm 契约。

`get_model_info` 校验模型引用、文本输入能力和预算。`generate` 把领域消息编码为 Llm 请求，按需转换响应事件，在取消或提前退出时释放上游流。转换失败的诊断不包含对话内容或工具参数。

在仓库根目录运行 `cargo test --locked -p xw-agent-llm`。
