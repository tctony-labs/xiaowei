# Gateway 通信协议 v1 与 UDS 适配设计

[Super Agent 记录](../2026-11-30-super-agent.md) · [当前使用场景](server-architecture.md) · [帧定义](../../../../contracts/proto/gateway/protocol.proto) · [跨语言样例](../../../../contracts/tests/protocol-vectors.json)

S1a 已完成通用协议与三语言契约包。S1b 与 S2 已在 [Go、Rust 和 Node.js 的 UDS 适配器](../../../../gateway/README.md#unix-socket)实现双向一元调用、按需响应流和远端取消。事件与订阅保留协议定义，尚未接入 UDS。

Gateway 的两个端点通过一条全双工 Unix 域流式套接字（`SOCK_STREAM`）通信。Go、Rust、TypeScript（Node.js）均可监听或主动连接，握手后均可发起和处理调用。协议不指定宿主、业务、进程生命周期或 socket 路径。

## 通用协议与适配器

Gateway Core 负责本地注册、路由、授权和执行。通用协议描述两端交换的消息。适配器负责如何传递消息、维护连接和释放资源。服务注册发生在本地，对端通过 Manifest 获知本连接可用的服务，不增加远程注册、注销或查询接口。

| 接入方式 | 消息如何传递 | 本次范围 |
| --- | --- | --- |
| [NSH（进程内 FFI）](../../../../mobile/README.md#应用内通信) | 每次传递一个完整 PB Frame，无长度前缀 | 已接入清单、双向一元调用和取消 |
| Node-API（FFI） | 函数参数和回调 | 沿用已有实现 |
| MessagePort、Electron IPC | 消息对象 | 沿用已有实现 |
| UDS（SOCK_STREAM） | 每个 PB Frame 前加 4 字节长度 | 已接入分帧、清单交换、一元调用、响应流和取消 |

S1a 定义完整的通用消息，包括事件订阅、投递和退订。事件的 UDS 运行时后续按需实现。在实现之前，UDS 端点不公布事件。已有适配器可按需复用公共类型，无需把每次调用封装成完整 Frame。

服务端首版仅新增 UDS transport。TCP 和 WebSocket（WS）列为 Gateway 后续可选的 transport，本次均不实现。TCP 可复用 UDS 的长度前缀分帧逻辑，WebSocket 可用一条二进制消息承载一个 PB Frame。

### 现有适配器的兼容边界

[兼容测试](../../../../gateway/tests/README.md#gateway-v1-协议兼容)只在测试中转换公共字段。现有适配器无需识别新 Frame。通用帧版本为 1，Route 继续使用控制版本 3 和契约版本 1。RPC 消息按操作区分一元与流，Manifest 则显式声明方法种类。旧 TS Host 接受超过 32 位的并发限制，`max_concurrency` 用 uint64 保存。TS 生成类型为 bigint，映射回旧接口时只能使用安全整数范围内的值。

- Node-API 的 JSON 控制信息、Buffer 参数和事件回调由原接口承载。对应到通用协议时，业务 payload 和 service options 分开，保留 options 未传与空字节的区别。
- MessagePort 的数字请求 ID、执行受理通知和流终态通知由适配器管理。旧 Worker 给一元方法附带的默认流策略没有执行含义，转换清单时仅为流式方法保留策略。当前不导出事件。
- Electron IPC 使用宿主注册表，renderer 不交换 Manifest。会话和调用句柄可对应到 generation 和请求 ID。现有 IPC 在订阅完成前就可能收到事件，原有监听时序不变。下文的订阅确认顺序只约束未来的 UDS 事件实现。

各适配器负责把控制消息关联到本地句柄。权限、可信标志和身份仍由宿主管理，不能把它们从调用者的 PB 消息直接还原为授权。

## 接口和生成目标

| 操作 | 职责 |
| --- | --- |
| `listen(path)`、`accept()`、`connect(path)` | 监听方持有路径并接收连接，主动方按路径连接。两边都得到独立的连接对象 |
| `attach(connection, localServices)` | 接入本地注册的方法及授权上下文，启动收发和握手。只分发到已授权的本地处理器，查找失败不回送 |
| `invoke`、`openStream` | 任意一端用本地契约发起一元或流式调用。调用方可取消，流按需读取 |
| `close()` | 结束该连接的在途调用和流。关闭一条连接不关闭监听端 |

上表约定行为，各语言沿用现有命名和取消机制。TS 的套接字适配放在独立的 Node 入口，默认入口不引用 `node:net`。Rust 适配器接入 registry，Go 适配器向宿主提供同等的调用和分发能力。

[通用协议](../../../../contracts/proto/gateway/protocol.proto)是三个独立[契约包](../../../../contracts/README.md#组织与消费)的唯一来源。业务 PB 作为原始字节传递，由发起端和处理端按方法契约编解码。

## Manifest 与服务发现

`hello` 和 `ready` 分别携带发送方的 Manifest。清单只列出宿主实际向该对端开放的本地方法和事件，允许为空。它不包含转发来的远端服务，也不能授予权限。双方都可以只消费服务。

- 每条 `RouteRegistration` 包含方法全名、控制与契约版本、输入输出类型、方法种类、超时和并发限制。一元方法可声明 options 的 PB 全名，服务端流公布实际 StreamPolicy。策略由执行端落实。
- 每条 `EventDescriptor` 包含事件 PB 全名和投递策略。方法集合内和事件集合内分别禁止重名。拒绝未指定的种类或策略、无效限制、与方法类型冲突的选项或流策略。
- 握手时按本地使用的契约核对所需方法的名称、种类、版本、输入输出和 options 类型。缺少宿主要求的方法或类型不兼容时拒绝接入。允许对端提供额外的合法方法。清单校验不保证业务字段或行为兼容。
- 校验通过后一次性建立该连接的远端路由。清单在同一代次内固定，导出变化时重新接入。断线只移除该代次的路由和在途操作。入站请求仍检查本地授权和注册表，未命中返回 `UNKNOWN_ROUTE`，不回送给来源。

## UDS 字节布局

```text
| 4 bytes, uint32 big-endian N | N bytes, xiaowei.gateway.v1.Frame |
```

N 仅统计后续 Protobuf 消息的字节数。每帧恰有一个 Frame，不使用 JSON 头、Base64 或第二层长度前缀。先读满 4 字节并校验 `1 ≤ N ≤ 9 MiB`，再读满 N 字节。外层给 8 MiB 业务负载和控制信息留出空间，单条业务 PB 最多 8 MiB，一元调用的可选 service options 最多 64 KiB，流还受协商返回的 chunk 上限约束。部分读取时继续等待，多帧合并时逐帧消费。截断、非法长度、无法解码、缺少操作或未知操作均关闭本连接。

例如测试用的首帧 `version=1, generation="test", hello={}` 为 `00 00 00 0a 08 01 12 04 74 65 73 74 22 00`。前四字节表示接下来读 10 字节。[样例文件](../../../../contracts/tests/protocol-vectors.json)中的 `hex` 只表示与 TextProto 对应的 PB 字节。4 字节前缀由 UDS 适配器读写。样例顺序不代表会话顺序。实现按字段语义判断一致性，允许合法的 PB 字段排序差异。

## 建连与请求关联

1. 监听方接受连接后分配本连接唯一的非空 `generation`，用 `hello` 发送本端清单。连接方校验版本、清单和本地准备状态，用相同代次的 `ready` 回传本端清单。监听方在接受调用前校验 `ready`。握手帧的 `id` 为空。双方按连接顺序完成握手后才能处理请求。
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
| `subscribe` | 事件全名、可选过滤条件和持久订阅意图 | `ack`，本次请求 ID 同时是订阅 ID |
| `deliver` | 订阅 ID 和事件 PB，使用发布端新分配的请求 ID | `ack`，接收端已完成此次投递 |
| `unsubscribe` | 原订阅 ID | `ack`，重复退订幂等 |

所有请求均可返回 `error`，包含 Gateway 的大写错误码和安全消息。空 PB 是显式的 `data` 零字节，不能当作流结束。一次只允许一个未完成的 next，第二个返回 `CONFLICT`。流的 done、源错误、取消或连接关闭均释放流，后续 next 返回 `NOT_FOUND`。取消命令使用新的请求 ID，可打断等待中的 invoke、open 或 next，重复取消也返回 ack。ack 表示已受理，不承诺回滚副作用。

```mermaid
sequenceDiagram
    participant L as 监听端
    participant D as 连接端
    D->>L: connect
    L->>D: hello，监听端清单
    D->>L: ready，连接端清单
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

## 事件与订阅

沿用 [Gateway 事件语义](../../../../docs/gateway.md#事件)。源端按事件类型验证和匹配 filter，未传与显式空字节有区别。订阅成功的 ack 先于第一条 deliver。订阅失败返回 error，不建立订阅。多个订阅用各自的 ID 和队列，即使订阅同一事件也互不影响。

每个订阅一次只等待一条投递的结果。等待期间由源端按策略处理后续事件。Ordered 保留顺序，Coalesce 仅保留最新待投递项，Drop 在已有待投递项时丢弃新项。每次 deliver 以自己的 ID 关联结果，投递失败不重发。退订关闭待投递队列，迟到投递不再触发回调。断线释放全部订阅。persistent 只保留订阅意图，源替换后可重新绑定。跨连接恢复由宿主重新订阅，使用新的 ID，不补发历史事件。

## 验证范围

S1a 已接入[正式契约测试](../../../../contracts/README.md#生成与检查)，覆盖原有 14 个样例的 PB 字节和新增 11 个清单与事件样例。[UDS 测试](../../../../gateway/tests/README.md#unix-socket)覆盖 S1b 的分帧、握手、清单兼容性和双向调用，以及 S2 的按需读取、流控、远端取消、断线清理和重连隔离。
