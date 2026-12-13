# Gateway Rust

本模块提供纯 Rust registry、typed 绑定、事件和响应流；napi 适配由 feature 显式开启。共同语义与线协议见 [Gateway 架构与运行机制](../../docs/gateway.md)，原生模块构建与所有权约定见 [crates README](../../crates/README.md)。

## 调用与绑定

Rust `binding::generate_methods(descriptor, types)` 消费契约的 `FileDescriptorSet`，由调用方提供 PB full name→已生成 Rust message 路径的映射，生成 unary 的 `Method<Req, Res>` 和 server streaming 的 `StreamMethod<Req, Chunk>` 常量；`Method::handler` 和 `Method::call` 提供通用服务端／客户端适配。它不生成消息或 codec，不把测试类型编入 runtime。`StreamMethod::handler`／`stream` 提供流绑定；类型上不提供 unary call。生成工具拒绝 client streaming。

`Method::call`／`Client::invoke` 同步返回 `Rpc<Response>`，创建时在当前 Tokio runtime 启动调用，随后可以 await。需要从另一任务取消时，先取得可克隆的 `cancel_handle()`，再移动 RPC 到等待任务；RPC 与取消句柄的 `cancel()` 均为同步方法，返回 unit；返回时本地终态已确定并已发出取消信号，RPC drop 也发起取消。本地先接受的完成或取消决定终态，不以调用方何时 poll Future 为准。

unary handler 签名仍为 `(request, client)`，通过 `client.context()` 获取上下文，通过 `client.cancellation()` 获取 CancelHandle；需要合作中止时使用 `cancelled().await`／`is_cancelled()`。注入 client 的嵌套 unary 保留权限并继承取消通知，实际未结束的工作继续持有并发许可。共同语义见 [Unary RPC](../../docs/gateway.md#unary-rpc-句柄与取消)。

需要 unary service options 时，使用 `METHOD.with_options::<Options>()` 同时建立调用／handler 绑定；调用为 `call(&client, request, Option<Options>)`，handler 通过 `client.options::<Options>()?` 读取。普通 Method 保持原调用接口，未声明 schema 的方法拒绝额外选项。选项与业务 PB 独立编码，机制见 [service options](../../docs/gateway.md#unary-service-options)。

## 响应流

Rust 使用生成的 `StreamMethod::stream` 返回 `TypedResponseStream<Chunk>`，实现 `Stream<Item = Result<Chunk, GatewayError>>`，并提供 `cancel()`／可克隆的 `cancel_handle()`；drop 也会发起取消。本地命中直接 poll Rust producer，不经 JS。

编码前使用 encoded_len 检查硬上限；限额见 [stream.rs](src/stream.rs)。`bounded_byte_queue` 的 sender 不可克隆，send 需要可变借用。

取消时丢弃所拥有的 source 和 future；主动生产任务须自行响应 channel 关闭／Drop。远端 source drop 发送独立且有超时的 best-effort cancel；远端开流握手也有独立传输期限，成功后使用 owner 返回的 policy。

## 事件与 runtime

Rust 使用 `EventExportRegistration::typed` 和 `RemoteEvents` 的可注入 transport；业务通过 `Client::subscribe` 本地优先订阅。

Rust 本地和远端订阅须在 Tokio runtime 上下文中创建，投递队列保存该 runtime 的 handle；发布事件和 transport delivery 回调可从普通 OS 线程调用（如剪贴板监听线程），sink 始终调度到订阅时的 runtime。该 runtime 须在订阅存续期间保持运行。

remote transport 替换时先使旧 delivery 闭包失效，再重建 persistent 订阅；接入端将 persistent 意图交给 host 管理，断开时调用 `set_transport(None)`。订阅 handle drop 同样清理。

上下文字段私有且不实现反序列化；业务不得从 payload 构造权限。

## Unix socket

在 Unix 平台启用 `uds` feature。用 [`uds::Services`](src/uds.rs) 声明本地 handlers、对端必备 Route 及 options 类型，并由宿主传入对端的 `CallContext`。使用 `uds::listen` 监听，将接受的 UnixStream 传给 `uds::accept`，或使用 `uds::connect` 主动连接。监听方负责清理 socket 文件。

保留 `Connection` 并通过 `client()` 发起调用，handler 内可使用注入的 client 反向调用。等待 `closed()` 可感知断线。`close()` 或释放 Connection 会结束连接。参考[跨进程示例](examples/uds_fixture.rs)。

默认拒绝非空的 `context_ref`。宿主用 `CallContext::accept_reference` 指定可接收引用的路由，handler 用 `client.context().reference()` 读取。引用最多 64 KiB，不能替代调用权限。带引用的上下文发起反向调用也会附上该引用，宿主可以重新构造受限上下文，用 `with_reference` 仅为指定客户端设置引用。

通过流式方法的 `handler` 注册按需产生数据的源，用 `stream` 打开响应流。读取使用 `StreamExt::next`。取消 RPC、丢弃正在开流的 future 或提前释放响应流，都会通知对端停止对应操作。即使调用方没有继续读取，连接关闭也会释放空闲流。

## NSH 通信接入与关闭

开启 `nsh` feature，在 Tokio runtime 内调用 [`nsh::Endpoint::open`](src/framed/mod.rs)，传入 TS 的 hello 和本地一元或响应流 handler。两端在 hello／ready 交换服务清单。该适配器只用于同一 App 内相互信任的 JS 和 Rust 代码，调用身份由宿主设置。NSH 框架绑定留在[移动宿主](../../mobile/rust/src/lib.rs)。

每次 `send` 或 `receive` 传递一个 [Gateway v1 Frame](../../contracts/proto/gateway/protocol.proto)，FFI 已提供消息边界。Rust 用 `endpoint.client()` 调 TS，handler 内嵌套调用使用注入的 client。关闭时 `close` 取消在途调用并唤醒等待接收的一端。流式方法在清单中携带流策略，使用与 UDS 相同的按需读取和取消流程。事件暂不进入清单。

## napi 通信接入与关闭

`xw-gateway::napi::Endpoint` 持有业务传入的同一份 registry／owner；公共 crate 不注册 addon 导出或跨动态库 static。业务 napi 包负责薄封装和 endpoint 工厂，桌面装配见 [main 装配与生命周期](../../desktop/src/main/README.md#gateway-装配与生命周期)。

业务服务可通过 Arc 保持独立生命周期，但每个 endpoint 对应自己的 owner 实例；manifest 与原子发布约定见 [共同协议](../../docs/gateway.md#ts-与-rust-的-napi-通信协议)。

`CallContext::caller()` 保留宿主验证的逻辑 caller，同一客户端的独立调用／流使用同一来源身份。napi 另存每次调用的 transport token，用于回调路由、取消和权限继承；集成适配层可通过 `transport_token()` 关联宿主提供的本次调用 metadata，不可把该临时 token 当作客户端身份。两者均来自宿主上下文，不接受业务 PB 自报。

## 实现易错点

Rust 执行任务不因等待方超时而 abort；已启动并等待中的 `spawn_blocking` 工作继续持有并发许可，直到真实完成。

TSFN 使用 non-blocking 投递，队列有界，并使用 `call_async_catch` 捕获同步 throw，再异步等待 JS Promise；拒绝值不会透传为业务内容。队列满返回 `CONCURRENCY_FULL`，关闭返回 `OWNER_UNAVAILABLE`，其他回调失败返回 `HANDLER_ERROR`。不持有 registry 或 endpoint 锁等待 JS，也不在 Node 主线程同步等待 Rust。现有同步业务仍需保持 spawn_blocking 适配。

napi 薄封装在同步入口克隆 Arc，再用 `Env::spawn_future` 返回 Promise；避免让 JS 对象的 `&self` 借用横跨异步任务与环境销毁。环境清理 hook 只保存 Weak 引用，退出时同步关闭本地状态、不再调用 JS。正常显式 close 会先使 pending 调用失败、释放订阅和 sink，再向 host 通知关闭；关闭确认有超时限制，投递失败或超时明确返回错误。JS GC 不替代显式 close；host 侧 handle.close 会同时清理路由、caller token 和订阅。

远端事件在 source／host 应用 filter 与队列策略，native 接收端对已经接受的投递使用 Ordered，避免重复 Drop／Coalesce 改变结果。订阅可早于 source 接入；owner 重连后恢复意图，不重放离线数据。异步订阅失败、取消和 endpoint 关闭都会释放本实例的本地 sink；迟到成功只清理其原 lease。
