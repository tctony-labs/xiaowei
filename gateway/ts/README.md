# Gateway TypeScript

本模块提供 TS host／client、typed 绑定及 TS ↔ Rust NSH／napi、Worker MessagePort／Electron IPC 通信适配层。共同调用语义与线协议见 [Gateway 架构与运行机制](../../docs/gateway.md)，产品装配见 [main README](../../desktop/src/main/README.md#gateway-装配与生命周期)，页面调用见 [renderer README](../../desktop/src/renderer/README.md#gateway-业务调用)。

## 调用与绑定

TS 使用契约包的 service descriptor：`bindHandlers(service, handlers)` 创建完整服务注册项；同一服务跨 owner 时显式使用第三个参数 `{ partial: true }`，只注册所提供的方法，默认模式仍要求所有 unary handler。`bindClient(service, client)` 推导 unary 方法的请求和返回类型。unary 和流 handler 统一为 `(request, client)`，client 保留原调用权限；上下文从 `client.context()` 获取，取消信号从 `client.cancellation()` 获取。只需要 request 的 handler 无需声明第二个参数，嵌套调用使用注入 client。

unary 同步返回 `Rpc<Response>`，兼容 Promise，并提供同步、幂等的 `cancel(): void`，不需要 await：

```ts
const rpc = api.echo(request);
// 需要取消时，从另一事件处理器调用 rpc.cancel()。
const response = await rpc;
```

本地先接受的完成或取消决定终态，取消先到时 await 抛出 code 为 `CANCELLED` 的 GatewayFailure。取消后仍需处理结果 Promise 的 rejection；cancel() 返回时不保证远端实际工作已退出。行为与资源边界见 [请求生命周期](../../docs/gateway.md#unary-rpc-句柄与取消)。

需要 unary service options 时，为 bindClient 与 bindHandlers 显式传入 `{ optionsSchema }`；调用使用 `api.method(request, options?)`，handler 使用 `client.options(schema)`。普通 service 不配置 schema，保持单参数调用。选项与业务 payload 分开编码，不自动继承到嵌套调用，具体机制见 [service options](../../docs/gateway.md#unary-service-options)。

## 响应流

TS 原始 client 使用 `await client.stream(route, requestBytes, { signal })`；PB client 使用 `bindStreamClient(service, client)`，按方法调用后返回 typed `ResponseStream`。`bindStreamHandlers` 只生成 streaming 注册项，`bindHandlers` 只生成 unary 注册项，两者可合并后一次注册。handler 从注入 client 获取原权限上下文及 AbortSignal。

TS 编码前限制对象节点数、深度及字符串／bytes 预算，防止编码阶段无界分配；具体限制见 [typed binding](src/binding/index.ts)。字符串预算按每 UTF-16 单元最多 3 字节计。

`boundedByteQueue` 要求 await send；并发 send 显式失败。不合作的 pending factory／next／return 保留 admission 到真实退出，不能靠取消绕过配额。

## 事件与上下文

本地事件使用 `bindEvent`，远端使用含 `attach` 回调的 event export；host 负责远端 owner 重新出现时重新 attach persistent 订阅。

事件投递由 `DeliveryQueue` 异步启动：存在 `globalThis.setImmediate` 时使用它进入 Node 事件循环，避免 Electron 原生回调缺少微任务检查点时通知滞留；浏览器无该 API 时使用 `queueMicrotask`，共享入口不导入 Node 模块。业务直接 publish，不需要包装回调。Ordered／Coalesce／Drop 仍按每个订阅的待投递队列生效；调度前取消订阅或移除 owner 会清理待投递消息。此调度不承诺与其他任务的跨队列顺序或固定毫秒延迟。

上下文使用私有 WeakMap 校验，反序列化对象或复制 trusted 字段无效；client transport 不接受 caller 元数据。

## Unix socket

Node.js 使用 [`xiaowei-gateway/uds`](src/uds/index.ts)。监听方在 `listen(path, onSocket)` 的回调中调用 `accept(socket, services)`，主动方用 `connect(path, services)`。宿主传入本地 handlers、对端所需方法 required 和本地赋予对端的 peer 权限。连接提供 `client`、`close()` 和 `closed`。调用见[独立进程示例](../tests/uds-peer.mjs)。

使用 `streamHandler` 注册返回异步迭代器的流式方法。调用方通过 `client.stream(route, payload, { signal })` 打开响应流，用 `for await` 读取。触发 abort 可以中断开流或读取，提前跳出循环也会取消远端流。执行端从 `client.cancellation()` 取得取消信号。

工作区 Node 进程使用 `--conditions=source --import tsx` 加载 Gateway 和协议源码。`node:net` 仅由 UDS 入口加载。

## NSH 通信适配层

[`xiaowei-gateway/nsh`](src/nsh/index.ts) 供 NSH 直接打包 TS 源码，不依赖 Node 或 Electron。`connectNsh(open, handlers)` 向同一 App 内的 Rust 端点发送 hello，读取 ready 后返回 `client` 和 `close`。用 `bindHandlers` 提供 Rust 可调用的 TS 方法，用 `bindClient` 调用 Rust。接收循环持续读取下一帧，允许 handler 在答复前发起嵌套调用。

响应流用 `bindStreamHandlers` 提供，用 `bindStreamClient` 调用。取消观察时传入的 `AbortSignal` 会终止对应的流。每个界面实例持有独立端点，销毁时调用 `close()`。用法见[移动端装配](../../mobile/src/gateway.ts)。

## TS ↔ Rust napi 通信适配层

宿主通过 `xiaowei-gateway/rust-napi` 的 `attachRustNapi(host, name, endpoint, permissions?)` 接入。顺序为读取并校验 manifest → 预留全局 route／event 名称 → 绑定回调与来源上下文 → 激活 Rust endpoint → 原子发布。预留期间不暴露 route 或 event；失败会撤销预留并关闭新 endpoint，保留同名旧实例。返回的 handle 提供显式异步 `close()`；旧 handle 的关闭不会影响替换后的实例。

host 侧 handle.close 同时清理路由、caller token 和订阅。线协议与固定 manifest 要求见 [共同协议](../../docs/gateway.md#ts-与-rust-的-napi-通信协议)。

## Worker MessagePort 通信适配层

main 从 `xiaowei-gateway/worker-host` 导入 `attachWorker(host, name, worker)`，传入一个新建的专用 Node Worker；worker 从 `xiaowei-gateway/worker` 导入 `exposeWorkerEndpoint(parentPort, registrations)`。registration 可直接合并 `bindHandlers` 与 `bindStreamHandlers` 的返回值。main 是唯一全局 GatewayHost；worker 仅保存固定 manifest 和本地执行 endpoint，嵌套 unary／stream 一律经 main 路由并保留原 caller 权限。默认、renderer、preload 入口不引入 Node worker 代码。当前不支持事件导出、订阅或后台自主 client；订阅与事件 manifest 均明确拒绝。

worker 的 `ExecutionScope` 负责 unary 执行并发、超时、owner／caller 流配额与实际清理，复用 core 的 `openStream` 状态机。main 的远端 stream dispatcher 只保存连接关联和读取终态，不重复包 producer 状态机或计算 service 配额。流配额按所在 worker 计算，不是跨所有 worker 的全局配额。本地 main handler 共用另一执行 scope，保持跨本地 owner 的 caller 统计。

线程传控制对象和 PB Uint8Array，使用 structured clone，不转移 Buffer 底层内存。每条连接带随机 generation，回调上下文 token 由 main 随机创建并保存；worker 不能自行声明 trusted。子流在 main 保存自己的授权上下文，父 unary 返回后仍可继续 next／cancel。远端流逐条 pull，不预读；服务端终态主动通知 reader 并删除句柄，不积累 tombstone。

双向业务请求关联表上限 256，清理操作额外预留 32 个槽位，传输 payload 上限 64 MiB。握手／激活和请求接收确认等待 5 秒；接收端在授权及 route 契约校验后，通过一次 `accepted` 帧公布本次 unary timeout 或 openTimeout，通信等待随之调整为该预算加 1 秒，不用固定默认值覆盖 service 策略。main 为嵌套调用从已授权的路由查询只读执行策略；查询与发起执行之间不异步让出。每个请求只接受一次预算通知，仍有有限失联期限。next 等待 producer idle 加 1 秒；取消／关闭等待 1.5 秒。通信超时只代表等待已结束，不代表实际执行停止。service 自身的执行限制仍以 worker 为准；不合作的 factory／next／return 真实退出前继续占用 worker 执行许可。

接入顺序为 manifest → 名称预留 → endpoint 激活 → 原子发布。失败回收新 worker，不替换旧 owner。返回 handle 的 `close()` 幂等并复用同一 Promise：先停止新请求、结束调用等待，再请求 worker 清理；清理失败或超时明确报错，最终 terminate 专用 worker 并移除监听器。异常退出、损坏帧和 owner 替换会终结所有关联；旧 handle 不影响新 owner。不自动重启或重放。

源码 worker 回归、plain Node 构建验证和 Rust napi 通信联调统一运行 `pnpm gateway:test`。LLM service 的产品 worker 入口与 Electron 构建已接线，业务行为见 [LLM provider](../../docs/llm-provider.md)，历史验收见 [归档 record](../../.agent/records/archived/2026-09-24-llm-provider.md)。

## Electron 接入

`xiaowei-gateway/electron` 的 `attachElectron(host, ipcMain)` 管理 main 侧会话；创建窗口后、加载页面前调用 `register(webContents)`。只有已注册窗口的主 frame 可连接，信任与权限由宿主提供；请求不能指定权限或目标窗口。`target(client.context())` 从 handler 注入 client 的上下文取得窗口，缺失或过期上下文明确失败。

preload 使用 `xiaowei-gateway/preload` 的 `createPreloadBridge(ipcRenderer)`，通过 contextBridge 暴露 `request`／`listen` 两个普通方法；renderer 使用 `xiaowei-gateway/renderer` 的 `createRendererClient(window.gateway)`。单一请求通道 `xiaowei:gateway` 承载 invoke／invoke.cancel、subscribe／unsubscribe、stream open／next／cancel；事件走私有通道并定向到所属 frame。AsyncIterator 只在 renderer 内创建，不跨 contextBridge。默认入口及 renderer 运行依赖不包含 Node、Electron 或原生包。

每个 renderer client 使用独立的随机 UUID 前缀和递增序号生成 RPC／订阅／流句柄 ID；热更新重建 client 而 preload 会话仍存活时，新旧句柄不会复用，旧句柄关闭或新请求失败清理也不会取消其他 client 的资源。

宿主分配 session／generation，主 frame 实际提交导航（`did-navigate`）、renderer 退出、窗口销毁时取消在途 RPC 并清理订阅和流。不能在 `did-start-navigation` 清理：导航可能随后被窗口策略取消，旧 document 仍需继续使用原会话。提交导航后、新 preload 连接前清理旧会话；新连接分配新 generation，旧 bridge 仍被拒绝。每会话的订阅和流句柄均有上限，具体限制见 [Electron adapter](src/main/electron.ts)；取消尚未 ready 的订阅后，初始化槽位保留到 attach 结束，迟到成功立即关闭。订阅先安装本地 listener，再等待远端 ready。流 open 不预取，cancel 和窗口销毁会取消实际 native producer；typed handler 返回的源在首次 next 前取消也会被释放。


## 服务器通信

服务器 HTTP／WebSocket 已迁至纯 Rust [xw-api](../../crates/xw-api/README.md)，不再提供 `/websocket` npm 出口。桌面通过原生 Gateway owner 代理服务端 API，调用方仍使用 typed Auth／Health；本地 Gateway 不向服务器导出 handler。
