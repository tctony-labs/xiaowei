# Gateway 共享验收

`wire-cases.json` 由 Rust `tests/core.rs` 和 TS `test/core.test.ts` 共同执行，覆盖空 PB message、uint64 上限和损坏 wire。复杂 optional／oneof／2 MiB bytes 往返使用 `testing.Fixture` 契约，在 TS `test/transport.test.ts` 与 Rust `examples/fixture_transport.rs` 间执行；测试 service 不向产品注册。

Rust `tests/core.rs` 覆盖注册、typed 参数、远端回退、并发、filter、Ordered burst、backend 订阅保留／解绑、旧连接投递和 owner 清理语义，以及批内重名、跨 routes／events 原子性、超时后真实任务占用、连接替换与迟到结果、白名单及协议兼容测试。两端有编译期错误入参／返回值反例。

统一入口为 `pnpm gateway:test`（等价于 Gateway TS 包的 `test`）。`run.mjs` 依次执行 Rust 核心／文档测试、TS 核心与 worker 测试、构建后 plain Node 测试，以及 `ts/test/rust-napi/` 的真实 Rust napi 通信联调。不会构建 desktop 或运行业务测试，也不启动 Electron。

通信联调通过共享的 `scripts/tests/rust-napi-fixtures.mjs` 为搜索、剪贴板准备正式 debug addon 和 `gateway-fixtures`。正式产物留在包目录，fixture 的 `.node`、JS 加载器和类型声明输出到忽略的 `target/rust-napi-tests/<name>/`，并补充 `type: commonjs` 的 `package.json`，供 plain Node 加载目录入口；测试显式加载 fixture，finally 检查正式包不含测试导出，无需重建恢复。构建、测试或产物检查失败均使命令失败。

根 `pnpm test` 在 workspace 测试前统一准备两套 addon，Gateway 与 desktop 通过仅传给本轮测试子进程的 `XIAOWEI_TEST_NAPI_PREPARED=1` 复用它们；单独运行 `pnpm gateway:test` 时仍自行准备，不凭已有文件跳过构建。不要手动设置该内部标记。Gateway 与 desktop 的独立测试入口不可并行执行，也不可与这些包的构建重叠；根测试保持串行执行。

TS ↔ Rust napi 通信测试覆盖本地优先、双向调用、重入、PB 大字节、超时／并发、事件过滤／取消／重连、接入回滚、上下文权限、TSFN throw／reject／队列满、显式关闭和 Worker 环境销毁。测试 feature 使用两个同源生成的 Fixture／PeerFixture service。

`ts/test/stream.test.ts` 和 `rust/tests/stream.rs` 验证惰性 typed 流、模拟 SSE、单流并发、取消／drop、owner／caller 清理、分阶段可控时钟、配额和主动队列。napi 跨语言流测试覆盖 TS→Rust、Rust 本地、A→main→B、有序 PB bytes、生产错误、pending open／next 取消、句柄归属及实际 producer 计数归零。`StreamMethod` 的生成漂移检查和两端编译反例验证方法种类与 chunk 类型。

Storage、搜索／剪贴板业务、LLM 和桌面装配测试归 [desktop/tests](../../desktop/tests/README.md)，由 desktop 的统一 `test` 入口运行。

## Gateway v1 协议兼容

`pnpm gateway:test` 通过[共享兼容用例](../ts/test/fixtures/protocol.ts)检查现有 Client 和 Manifest 的信息能否由 [Gateway v1](../../contracts/proto/gateway/protocol.proto) 表达。测试用 PB 往返后的路由和请求驱动原有适配器，再核对响应、流策略、结束、取消和不兼容错误。选项分别测试未传、空 PB 和非空 PB。

| 入口 | 验证边界 |
| --- | --- |
| [Node-API](../ts/test/rust-napi/bridge.test.ts) | 加载真实 Rust addon，检查登记清单、调用、流及带过滤条件的事件订阅、投递和退订 |
| [MessagePort](../ts/test/worker.test.ts) | 使用真实 Worker，覆盖超过 32 位的并发上限。当前端点不导出事件 |
| [Electron IPC](../ts/test/electron.test.ts) | 使用现有 main、preload、renderer 适配器及模拟 IPC，检查宿主注册的清单、调用、流和事件。独立 Electron 集成验收另取真实跨 contextBridge 请求，核对 ID、会话、方法和 payload |

适配器仍使用各自的消息格式。协议兼容用例只转换共享语义，不要求旧端点直接解码 v1 Frame。原有连接管理、权限上下文、请求关联和回调机制由各自的测试覆盖。

[NSH TS 测试](../ts/test/nsh.test.ts)和 [Rust 测试](../rust/tests/nsh.rs)直接收发 Gateway v1 帧，覆盖清单冲突、嵌套反向调用、开流、按需读取、取消、过期帧和关闭。真实 NSH 运行时的双向账号调用由[移动端回归](../../mobile/tests/verify-account.mjs)覆盖。

## Unix socket

`pnpm gateway:test` 执行 [Go 竞态检查](../go/uds_test.go)、[Rust](../rust/src/uds.rs) 和 [TS](../ts/test/uds.test.ts) 的分帧、关闭测试，再运行[三语言互操作测试](uds.test.mjs)。每一组都启动独立的监听进程与连接进程，使用临时 socket，连接方发起请求，监听方在回复前反向调用。九种组合均覆盖按需读取、读取中反向调用、空 PB、非空 PB、流结束和错误。

手工构造的帧覆盖错误握手、无效策略、未知路由、类型不匹配、未授权上下文、过期代次和重复的在途 ID。对三种执行端分别验证一元调用、开流、读取时的取消，检查嵌套调用取消、重复确认、迟到结果、并发上限以及其他流不受影响。

[Go 流测试](../go/stream_test.go)覆盖开流、生产、消费和总时长超时、单条消息大小与名额释放。Rust 测试验证断线后空闲流主动结束。TS 测试在新连接开流后释放旧处理器，验证不会重放旧请求或收到旧结果。

## Worker 验证

`ts/test/worker.test.ts` 使用真实 Node Worker，验证 typed handler 的线程归属、交错流、执行配额、超时后仍占许可、pending open／next／return 的取消、权限回传和子流寿命、CPU 阻塞下 main 继续响应、错误／退出／替换、损坏帧与 token 拒绝、传输表及 payload 上限。控制门闩走独立测试 MessagePort，不把测试信号混入 Gateway 协议。门闩释放与业务请求经过不同端口，iterator 的 returned 通知也早于框架配额清理；释放后的可用性断言仅对对应的配额占满错误进行最多 5 秒的等待重试，其他错误立即失败，配额未释放也会失败。释放前仍直接断言配额占满，不能用重试掩盖提前释放。

`ts/test/worker-built.test.mjs` 由统一入口在构建后运行，再由 plain Node 消费 `/worker-host` 和 `/worker` 导出，验证实际 dist 路径及 PB 字节往返；该模式不加载 tsx，也不启用 `source`；其他源码测试显式启用 `source`，不依赖它生成的 dist。源码 fixture 由单次 `tsx/esm/api` 的 tsImport 加载，保持 binding、endpoint 与 GatewayFailure 的模块身份一致。

`ts/test/rust-napi/worker.test.ts` 在上述 fixture addon 构建窗口执行 Rust typed caller → napi → main → Worker 联调；验证多段 PB 顺序、部分数据后失败、pending next 取消和 worker 退出，不修改业务 proto 或 Rust 生产源码。

unary 取消回归覆盖本地完成／取消竞争、同步幂等取消、Rust 普通线程通过克隆句柄取消、nested client 传播、caller 清理、真实工作保留 admission，以及 Electron main 已完成但响应仍在传输时的本地取消。Electron 单元测试还验证跨 frame／HMR client 隔离和导航清理；Worker 与真实 napi fixture 覆盖取消控制的独立传递、Rust reentry 及取消后服务继续可用。

service options 回归覆盖独立 PB 编码、省略选项、无 schema 拒绝、类型检查，以及 Electron／真实 Worker／双向 napi 的选项传递。

## 更新测试绑定

从仓库根目录使用以下命令更新测试绑定；Rust 测试比较生成内容以发现漂移：

```sh
cargo run -q -p xw-gateway --example generate_fixture > gateway/rust/tests/fixture_bindings.rs
```

## Electron 集成验收

`electron/` 保存真实 contextBridge 验收脚本及 preload／renderer 测试资产。依赖由本目录的私有 workspace 包 `@xiaowei/gateway-tests` 声明。

`pnpm --filter @xiaowei/gateway-tests build:electron` 只构建测试资产并输出临时目录。main／preload／renderer 均内联 Gateway 源码，无需 Gateway dist。在已有 Electron 主进程的调试会话中导入输出目录的 `main.mjs` 并调用 `run(directory)`；执行前构建原生 fixture 和正式 Storage addon。main 资产中的原生包与 fixture 路径固定到生成它的 checkout，移动 checkout 后需重新构建。它创建隔离测试窗口，结束后清理，不属于 `pnpm test` 自动执行范围。

服务器网络测试已迁至 [xw-api](../../crates/xw-api/README.md)，由 desktop runner 执行。旧 TS 网络的反向 App handler 导出已移除，其用例不计为迁移覆盖。
