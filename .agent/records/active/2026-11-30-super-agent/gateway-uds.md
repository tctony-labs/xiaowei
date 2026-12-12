# Gateway 的 Unix Domain Socket 传输协议 v1（草案）

[Super Agent 记录](../2026-11-30-super-agent.md) · [当前使用场景](server-architecture.md) · [帧定义](uds.proto) · [跨语言样例](uds-vectors.json)

Gateway 的两个端点通过一条全双工 Unix 域流式套接字（`SOCK_STREAM`）通信。Go、Rust、TypeScript（Node.js）均可监听或主动连接，握手后均可发起和处理调用。协议不指定宿主、业务、进程生命周期或 socket 路径。

首版只覆盖一元调用和服务端流。本文与同目录的 proto、样例用于协议评审。各语言的正式 Gateway UDS 适配器尚未接入。

## 接口和生成目标

| 操作 | 职责 |
| --- | --- |
| `listen(path)`、`accept()`、`connect(path)` | 监听方持有路径并接收连接，主动方按路径连接。两边都得到独立的连接对象 |
| `attach(connection, localServices)` | 接入本地注册的方法及授权上下文，启动收发和握手。只分发到已授权的本地处理器，查找失败不回送 |
| `invoke`、`openStream` | 任意一端用本地契约发起一元或流式调用。调用方可取消，流按需读取 |
| `close()` | 结束该连接的在途调用和流。关闭一条连接不关闭监听端 |

上表约定行为，各语言沿用现有命名和取消机制。TS 的套接字适配放在独立的 Node 入口，默认入口不引用 `node:net`。Rust 适配器接入 registry，Go 适配器向宿主提供同等的调用和分发能力。

正式实施时将 [uds.proto](uds.proto) 迁入 `contracts/proto/gateway/uds.proto` 作为唯一源，按[生成规则](../../../../contracts/README.md)输出 `proto-gateway-go`、`proto-gateway-rs`、`proto-gateway-ts`。三者仅包含通用帧及编解码类型。业务 PB 作为原始字节传递，由发起端和处理端按方法契约编解码。

## 字节布局

```text
| 4 bytes, uint32 big-endian N | N bytes, xiaowei.gateway.uds.v1.Frame |
```

N 仅统计后续 Protobuf 消息的字节数。每帧恰有一个 Frame，不使用 JSON 头、Base64 或第二层长度前缀。先读满 4 字节并校验 `1 ≤ N ≤ 9 MiB`，再读满 N 字节。外层给 8 MiB 业务负载和控制信息留出空间，单条业务 PB 最多 8 MiB，一元调用的可选 service options 最多 64 KiB，流还受协商返回的 chunk 上限约束。部分读取时继续等待，多帧合并时逐帧消费。截断、非法长度、无法解码、缺少操作或未知操作均关闭本连接。

例如测试用的首帧 `version=1, generation="test", hello={}` 为 `00 00 00 0a 08 01 12 04 74 65 73 74 22 00`。前四字节表示接下来读 10 字节。[样例文件](uds-vectors.json)给出独立的 TextProto 和带长度的十六进制帧。样例顺序不代表会话顺序。实现按字段语义判断一致性，允许合法的 PB 字段排序差异。

## 建连与请求关联

1. 监听方接受连接后分配本连接唯一的非空 `generation`，发送 `hello`。连接方校验版本和本地准备状态，回送相同代次的 `ready`。握手帧的 `id` 为空。双方按连接顺序完成握手后才能处理请求。
2. 每帧都有 `version=1` 和本连接的 `generation`。不兼容的帧版本、代次错误、非法握手顺序或重复在途 ID 都关闭本连接。认证和权限由宿主提供，代次不代表身份。
3. 请求 ID 由发起端递增分配，监听端用 `l:1`、`l:2`，连接端用 `d:1`、`d:2`，不能在同一连接内复用。响应 `result` 回显**请求** ID。每个请求各有一个结果，已取消请求的迟到结果丢弃。
4. `Call.route` 沿用 [Gateway](../../../../gateway/rust/src/protocol.rs) 的方法全名、输入和输出 PB 全名、控制版本 3 和契约版本 1。方法类型由 `invoke` 或 `stream_open` 给出。与本地描述符不匹配时返回错误，不调用 handler。`context_ref` 是可选的不透明引用，宿主验证来源和作用域，不允许调用方自报权限。未传 `service_options` 与显式空字节不同。

## 操作和结果

| Frame.body | 请求内容 | 成功时的 Result.outcome |
| --- | --- | --- |
| `invoke` | `Call` | `data`，一个响应 PB |
| `invoke_cancel` | 原 invoke 的 ID | `ack` |
| `stream_open` | `Call`，不传 service options | `opened`，携带执行端的 StreamPolicy。open 请求 ID 同时是流 ID |
| `stream_next` | 流 ID | `data` 为一个 PB，`done` 为自然结束 |
| `stream_cancel` | 流 ID | `ack` |

所有请求均可返回 `error`，包含 Gateway 的大写错误码和安全消息。空 PB 是显式的 `data` 零字节，不能当作流结束。一次只允许一个未完成的 next，第二个返回 `CONFLICT`。流的 done、源错误、取消或连接关闭均释放流，后续 next 返回 `NOT_FOUND`。取消命令使用新的请求 ID，可打断等待中的 invoke、open 或 next，重复取消也返回 ack。ack 表示已受理，不承诺回滚副作用。

```mermaid
sequenceDiagram
    participant L as 监听端
    participant D as 连接端
    D->>L: connect
    L->>D: hello
    D->>L: ready
    L->>D: stream_open id=l:1
    D-->>L: result id=l:1 opened
    L->>D: stream_next id=l:2 流=l:1
    D->>L: invoke id=d:1
    L-->>D: result id=d:1 data
    D-->>L: result id=l:2 data
    L->>D: stream_cancel id=l:3 流=l:1
    D-->>L: result id=l:3 ack
```

每条连接串行写完整帧，读循环登记请求后并发分发，不在读循环等待 handler 或流。执行端按 [Gateway 流策略](../../../../gateway/rust/src/stream.rs)限制并发、队列和等待时间。断线时等待方收到 `OWNER_UNAVAILABLE`，通知执行端取消并释放连接资源。新连接重新握手，不重放旧请求。是否重连、重新订阅或停止业务执行由宿主决定。

## 验证范围

用临时程序从同一份 proto 生成三种语言的类型，逐对通过真实 UDS 收发样例。测试覆盖两个角色、PB 编解码、空消息和错误等帧形态。实现适配器时仍需验证握手状态机、反向嵌套调用、拉取背压、取消竞态和重连隔离。
