# WebSocket 接入

`GET /api/ws` 从同一服务器基础地址升级到 WS／WSS。[WebSocket 接入层](../internal/httpapi/ws/)负责帧、请求执行与资源生命周期；[ConnectionHub](../internal/httpapi/websocket.go) 接入设备会话，由进程装配并关闭。服务端实现对外接口和 HTTP／WebSocket 规范，客户端访问库位于 Rust xw-api。

## 认证与导出

升级后的首个二进制消息必须在 5 秒内提供 access token 和空的客户端 manifest，token 不进入 URL。空 manifest 保留已发布握手格式；声明任何客户端方法或事件均拒绝。认证成功后，服务端公布可调用接口和可订阅通知，调用仍需满足接口的消息契约。

服务端响应流只向已认证的 WebSocket 导出。取消观察只释放该订阅，对话的停止语义见[对话契约](../../contracts/proto/xiaowei/server/assistant.proto)。

产品网络方法从共享 API 注册与 proto 元信息派生，规则统一见[客户端调用约定](../../docs/xwapi.md#方法与登录要求)。服务端接入层只接收接口调用、订阅和控制请求，并交付响应或通知；不持有客户端接口表，不调用客户端方法或订阅客户端事件。

user、device 和 session 来自服务端验证，不能由业务 payload 覆盖。连接登记后再次鉴权，覆盖认证与撤销并发的窗口；每次调用／心跳前及后台每 5 秒复验 access token。过期、撤销或数据库不可用都会结束连接；认证失效通过安全的 `connection.end` 原因通知客户端。会话撤销与同设备替换只关闭受影响的连接，账号规则见 [认证与会话](authentication.md)。

WS Logout 是退出响应的特殊生命周期：数据库先撤销 session，最终响应实际写入 socket 后再关闭调用连接并释放会话通知。终止期间拒绝新业务调用，周期复验不抢先关闭连接；取消、超时、写失败和关闭同样执行一次性收尾，迟到 handler 注册的通知立即释放。WS 协议层提供请求完成机制，账号规则由 auth 处理。

## 传输与资源限制

一条二进制消息依次包含：4 字节大端 JSON 元数据长度、UTF-8 JSON 元数据、原始 PB payload、可选独立 PB options；不使用 Base64。帧版本为 1，已发布控制／契约版本为 3／1。每条连接使用随机 generation，客户端请求和服务端通知使用独立的 ID 前缀，旧连接的帧不可用于新连接。编解码与契约校验见 [wire.go](../internal/httpapi/ws/wire.go)。

路由兼容性检查方法标识、调用种类和控制／契约版本；`input`／`output` 的 PB 消息全名用于描述接口，不要求两端一致。请求和响应（含流消息）各自按接收端的本地方法契约解码，因此字段编号和字段类型保持兼容时，重命名消息或调整消息所属 package 不会阻止调用。字段名相同不代表 PB 二进制兼容；无法解码的请求仍返回 `INVALID_ARGUMENT`，消息重命名也不改变方法标识或事件订阅名。

| 边界 | 当前限制 |
| --- | --- |
| 每进程连接 | 256 条，包括等待认证的连接；升级前占用，结束后释放 |
| 单帧 | 元数据 64 KiB、payload 8 MiB、options 64 KiB |
| 每连接请求关联 | 业务 128 项，取消／退订／心跳额外 32 项 |
| 每连接发送缓冲 | 16 MiB |
| 每事件订阅 | 待投递 16 项或 4 MiB，另允许一项正在交付；ordered 溢出关闭连接 |

Go 产品方法未声明业务 options schema，非空 options 明确拒绝；客户端执行选项由客户端访问层消费。方法执行期限、并发及流策略由注册项和握手 manifest 公布，默认值见 [runtime.go](../internal/httpapi/ws/runtime.go)，不在这里维护另一份策略表。

每次 unary 调用独立记录方法、耗时与实际响应的 `code`／`msg`，包括进入 handler 前的路由、契约和 PB 校验失败。业务响应保留数值业务码；协议失败保留 `INCOMPATIBLE` 等字符串码及原始 message，不折叠为 `outcome`。Go slog 的主日志字段已占用 `msg`，响应消息记录为 `response_msg`；Rust xw-api 使用 `msg`。未知路由只记录固定占位方法名，不输出调用方提交的任意名称；请求内容、凭据和响应 data 不进入日志。

xw-api 同时记录请求开始、取消及响应校验错误；已有 `code`／`msg` 保留原始响应，客户端校验失败另记 `error_code`／`error_msg`。界面错误提示按实际协议码转换为中文，不再拼接原始协议码和 message；未识别的协议码使用服务器原始 message，message 为空时提示“服务器请求失败”。原始 code 和 message 完整保留在日志中。接口失败不等于连接断开，不因单次调用失败关闭仍可用的 WS 或回放为 HTTP。连接鉴权、断开及底层传输失败保留各自的错误原因。

两端连接日志使用 `connection_id` 关联，值为握手已有的随机 wire generation，每次重连都会更换；客户端的数字 `generation` 仍表示宿主目标代次。服务端连接成功日志保留 user／session 与该 ID 的对应关系。每条连接仅记录一次首次关闭原因，后续取消与清理不会覆盖：`source` 区分本地主动关闭、读写错误、服务端读空闲超时、协议错误、认证拒绝及队列限额。服务端保留底层 `error` 和可用的 `ws_close_code`；客户端保留 `code`／`msg`。两端均仅保留 Close 帧的状态码，不记录任意关闭文本。正常关闭记为 info，服务端异常关闭记为 warn。

关闭记录中的 `duration_ms` 为连接持续时间，`last_received_ms`／`last_sent_ms` 为距最近成功收发消息的时间，`pending_requests`／`queued_bytes` 为关闭前的在途请求和发送缓冲状态。客户端另记心跳失败的原始错误、建连失败阶段，以及重连所用的服务器、退避时间和随机抖动。成功心跳仅更新收发时间，不逐条输出日志。日志不记录 token、认证帧或业务消息内容。TLS 意外 EOF 仍需结合相同连接 ID 的两端记录和代理日志定位，单端读错误不直接证明故障归属。

流按 next 逐条 pull，不预读，每流只允许一个 pending next；取消清理有界等待，未完成时明确返回超时。服务端按连接交付通知并等待客户端确认，发布时须按订阅 filter 和会话权限匹配，不提供跨用户广播。取消、超时和断线结束调用方等待，但不合作的 handler／producer 在实际退出前继续占用许可。重连创建新实例，业务方重新建立订阅，不重放请求、事件或流；响应丢失后的幂等与恢复归业务方。

## 部署与验证

[Nginx 模板](../deploy/nginx.example.conf) 为升级入口单独配置 Upgrade／Connection、可信代理头和关闭缓冲；location 自行设置 proxy headers 后不会继承上层头，不能省略 Host／来源头。配置及上线验收见 [部署交付](deployment.md)。客户端心跳、重连与账号恢复归 [桌面云连接](../../desktop/docs/account.md#云连接)，服务端读空闲期限为 45 秒。

进程关闭时，Hub 同时取消等待认证的握手并关闭已认证连接，不能只依赖 `http.Server.Shutdown`。

验证入口：

- [Go 测试](../README.md#测试与构建)：真实数据库上的认证、会话隔离、撤销、退出顺序及关闭清理。
- [Rust／Go WS 回归](../../crates/xw-api/tests/websocket.rs)：隔离 fixture 的 PB、流、事件、取消及队列边界，含 race 检查；fixture 不进入产品二进制。
- [桌面连接回归](../../desktop/tests/main/server-connection.test.ts)：连接切换、失效、默认优先 WS／不可用时使用 HTTP，以及已发出请求不重放的行为。
