# Gateway Go

独立 Go module `github.com/tctony-labs/xiaowei/gateway/go`。通过 [Gateway v1](../../contracts/proto/gateway/protocol.proto) 在 Unix socket 上提供双向一元调用和响应流。只依赖通用协议和 Protobuf 库。调用方提供业务路由、编解码、权限和进程生命周期。

## 接入

- 为每条连接构造 `Services`。用 `Exports` 指定允许对端调用的方法及 handler，用 `Required` 指定对端必须提供的方法和可选的 options 类型。
- 监听方调用 `Listen(path)`，将 `AcceptUnix()` 接受的 socket 交给 `Accept(ctx, socket, services)`。主动方调用 `Connect(ctx, path, services)`。两者的 context 只控制建连和握手。
- 用 `Peer.Invoke(ctx, call)` 传递业务 PB 字节。handler 收到同一连接的 Peer，可在回复前反向调用。返回 `*gateway.Error` 时仅填写可公开的错误码和消息，其他错误统一返回 `HANDLER_ERROR`。
- 默认拒绝带有 `Call.ContextRef` 的请求。需要不透明引用时，仅对相应方法开启 `Method.AcceptContextRef`，在 handler 中用 `ContextRef(ctx)` 读取。引用最多 64 KiB，宿主负责验证来源和有效期。
- 流式方法在注册项中设置 `Kind`、`StreamPolicy` 和 `Method.Open`，可从 `DefaultStreamPolicy()` 调整限额与超时。`Open` 返回的 `Source` 每次只生成一条数据，返回 `io.EOF` 表示结束。要求对端提供流式方法时也要指定 `Requirement.Kind`。
- 调用方用 `Peer.Open(ctx, call)` 打开流，用 `Stream.Next(ctx)` 读取。前者的 context 覆盖整条流，取消任一等待也会结束流。提前退出时调用 `Stream.Cancel()`。
- handler 应在 context 结束时停止工作并释放资源。取消、超时或断线都会通知执行端，尚未退出的 handler 仍占用并发名额。`Close()` 关闭这一条连接，`Done()` 通知宿主连接已结束。监听器由宿主单独关闭。

[独立进程示例](internal/fixture/main.go)演示两种角色及嵌套调用。在本目录执行 `go test -race ./...`，跨语言测试从仓库根目录执行 `pnpm gateway:test`。
