# NSH 移动客户端与设备授权

## Why

剪贴板收藏同步需要端到端加密，服务器无法直接读取同步内容。首台客户端需要生成内容密钥，后续客户端需要通过可信授权获得密钥；登录服务器与取得解密能力是两个独立步骤。

用户无法让两台桌面设备同时在场，但可以携带手机。因此引入 iOS 客户端作为随身授权设备，不要求旧电脑同时参与。2026-10-27 用户提出手机创建密钥作为候选想法，并明确要求评估；初始化端尚未定案，不将该想法记作已确认需求。设备配对不能只按“两台桌面同时在线”设计。

用户于 2026-10-25 明确要求启动本 record，随后确认采用 SwiftUI，并要求评估将 TS 的 xwapi 和 WebSocket 迁往 Rust，以便桌面与 iOS 共用。共享核心与移动 Rust 模块已按独立前置任务实施；2026-10-26 用户明确要求本事项进入 active 并拆分任务，开始按 record + Plans 推进完整 iOS 接入。iOS 工程与运行基线的结果见 Outcome。

2026-11-16 用户明确排除 React Native，并确认长期共享 iOS／Android 界面的目标。2026-11-20 按用户要求将本 record 与关联计划统一改名为 `mobile-development`。

2026-12-08 用户确认使用 Native Shell（NSH），复用现有 React 前端中可移植的 TypeScript 代码、交互、设计和现有 Rust 核心。移动端处于开发阶段，按新安装验收。[longbridge/nsh](https://github.com/longbridge/nsh)

## What

首期目标是一个 iOS／Android 共享 NSH TSX 界面 的最小移动客户端，覆盖账号登录与恢复、密钥保管、首次配对和手机授权新电脑。先完成 NSH 接入及现有能力迁移，再推进授权与通用加密同步。2026-10-27 确定的单服务器范围继续生效，沿用现有服务器地址，不将多服务器作为前置要求。通用加密同步与设备授权先于剪贴板业务接入；首期不要求手机提供收藏列表。

iOS 无工具对话 MVP 已通过[真机验收](2026-11-30-super-agent.md#outcome)。本事项负责移动宿主、登录与连接生命周期。助手接入时复用这些能力，只有通用能力或回归范围变化时才在这里更新。Android 已共用[对话入口](2026-11-30-super-agent.md#outcome)。

已确认的整体顺序与边界：

1. 先完成单服务器的密钥初始化与手机授权闭环，再建立与业务内容无关的客户端／服务端加密同步机制。
2. 再在该机制之上实现剪贴板收藏同步；普通剪贴板历史留在本机。
3. 首期按同一服务器、同一账号、一个同步库及多台可信设备设计；多服务器库归属、密钥共享、数据转发和逐服务器续传不在当前范围，也不预建扩展层。
4. 同步内容在客户端加密和解密，服务器不持有明文内容密钥；手机是可信客户端，不是服务端解密代理。

本事项承载 NSH 双平台工程、既有能力迁移与授权接入，以及完成该链路所必需的桌面／服务端集成。通用同步协议保持跨平台、与业务无关；收藏数据模型和完整收藏同步实现属于后续范围。

首期完成标准：

- NSH iOS／Android 工程可重复构建；从两个平台的 NSH 应用入口验证登录、认证连接、安全存储、凭据轮换、重启恢复、会话失效与前后台行为。现有桌面账号管理行为保持，本事项仅验收同一服务器下的新同步能力。
- 完成选定的首台初始化流程，手机安全取得并保管同步库密钥；之后授权另一台电脑时不要求旧电脑参与。手机创建与电脑创建密钥是待评估的两个入口候选。
- 使用无业务含义的测试数据验证获授权客户端的加密与解密互通，服务端只保存和转送密文及必要协议元数据。
- 申请过期、拒绝、取消、重复领取、配对身份或公钥被替换、断线及账号上下文变更的失败路径有明确结果，旧请求不污染新上下文。
- 手机挂起、退出或网络中断后可在前台恢复；不以 iOS 或 Android 后台长连接常驻作为授权或同步正确性的前提。

首期不包括多服务器同步、完整剪贴板界面、系统剪贴板后台采集、分享扩展、远程桌面控制、微信登录、应用商店上架或生产部署，也不增加 App 锁或 Face ID。后续按实际需求分别决定，不预建无消费者的跨平台层。

## How

共享 Rust 核心及桌面接入已完成，验证结果见下述迁移方案。移动 Rust 功能模块与 Swift／Kotlin 绑定也已作为独立前置切片实现，当前行为见[模块文档](../../../crates/xiaowei-mobile/README.md)，决策与验证见[移动接入结果](2026-10-25-mobile-development/mobile-module-interface.md)。设备配对、内容密钥保管及加密同步见[单服务器总体方案](2026-10-25-mobile-development/pairing-and-sync-protocol.md)。

### 现有基础

- [服务器建设事项](2026-10-11-server-development.md) 已交付统一 HTTP／WS API、设备会话、桌面服务器切换和连接恢复；收藏上传与同步不在该事项范围。
- [xwapi](../../../docs/xwapi.md)、[服务端契约](../../../contracts/proto/xiaowei/server/README.md) 和 [WebSocket 接入](../../../server/docs/websocket.md) 是客户端接入的现有依据。
- [契约工程](../../../contracts/README.md) 生成 TS、Rust、Go 服务器业务消息。NSH 移动端通过 Rust 使用 `proto-server-rs` 和 xwapi。Swift／Kotlin 的独立库绑定使用 UniFFI。

### NSH 移动技术栈

采用 [NSH](../../../mobile/nsh.json) 的 TSX + Rust 模式。iOS 通过 UIKit 渲染，Android 通过原生 View 渲染，两端共用移动页面。前端参考桌面登录和账号页的交互与设计，用 NSH 组件和 signals 实现移动页面。现有 React Hooks、DOM／CSS 和 Electron 接口的依赖在移植时按 NSH 的运行时与平台 API 适配。[NSH 项目](https://github.com/longbridge/nsh) · [NSH 响应式模型](https://nsh.dev/docs/reactivity)

| 能力 | 分工 | 接入边界 |
| --- | --- | --- |
| 登录与账号界面 | NSH TSX | 移动端共用 UI 放在 `mobile/src/ui/`。两端分别维护邮箱规范化、提交条件及连接状态判断 |
| Rust 业务与 TSX 调用 | `xiaowei-mobile-nsh` → `xiaowei-mobile` → `xw-api` | NSH 从 Rust 签名生成通用端点声明，TS 与 Rust 在端点上双向调用 Gateway 服务 |
| 消息与 API | [移动契约](../../../contracts/proto/xiaowei/mobile/account.proto)生成 `proto-mobile-ts` 和 `proto-mobile-rs` | 本地账号接口按各端需求定义，Rust 移动账号层将登录参数转换为共享的 `xiaowei.server.LoginRequest` |
| 安全存储 | iOS Keychain；Android Keystore 支撑的加密存储 | NSH 新装后创建设备 ID，保存本次登录的会话；分别验证读写、访问条件、备份与失效行为 |
| 扫码与生命周期 | NSH 生命周期信号和平台能力 | 验证后台取消、清理及前台恢复；扫码阶段单独验证相机权限与取消，按需接入平台适配 |
| 加密与配对 | 共享 Rust 实现 | 后续由移动模块组合，初始化端与协议决策见单服务器总体方案 |

NSH 工程位于 `mobile/`，`App.tsx` 挂载两端共用的界面，业务源码在 `mobile/src/`。账号编排、平台安全存储和 NSH 绑定位于 `mobile/rust/`。开发使用 `just ios` 和 `just android`。[运行与验证](../../../mobile/README.md)

### xwapi 与 Account 的 Rust 迁移

已明确的职责是：Gateway 负责同一个 App 内的跨进程和跨模块代理，xwapi 负责客户端／服务端契约与 HTTP／WS 通道，Account 负责账号与会话生命周期。桌面 UI／TS 业务通过 Gateway 使用 Rust 提供方；共享 Rust 内部的 account 直接调用 api，无需绕行桌面 Gateway，也不需要认证调用接口注入。

用户明确要求梳理 AccountService：多端共同需要的认证操作与会话维护下沉 Rust，桌面继续自行维护登录态，要求与迁移前行为 100% 兼容。共享 account 只处理当前账号的登录、退出、传入会话的校验与连接维护，不提供存储或存储接口；各端自行加载、保存和提交登录态。桌面的服务器集合、选择、退出全部、UI 聚合快照与 Gateway 注册不进入共享核心，既有 AccountService／AccountStore 保留上述职责。移动端通过 NSH 接入本地 Gateway，xwapi 和共享会话核心均不依赖它。

共享实现放在 `xw-api` crate，网络客户端与 `account` 会话模块在内部按职责组织。桌面现有 `xiaowei-rust/napi` 依赖该 crate 并提供 Gateway handlers 与 endpoint，由 main 通过既有 napi 接入 Gateway；移动端由独立功能模块组合网络与会话能力。职责拆分与桌面验证维护在 [客户端 Rust 迁移方案](2026-10-25-mobile-development/client-rust-migration.md)，移动模块当前说明维护在包内文档。网络迁移、会话提取及移动模块的前置成果直接复用；NSH 接入、配对及通用同步按剩余切片推进。

### 已交付的 Swift／Kotlin 绑定基线

Rust 业务核心可由 Swift 和 Android 共用，但需要显式的外部接口和各平台构建产物。现有 napi 只服务桌面 Node，不能用于移动端；Protobuf 解决消息编码，也不会自动提供 Swift／JVM 到 Rust 的函数调用绑定。

独立前置切片已采用 UniFFI 0.32.2，从同一移动模块接口生成 Swift 和 Kotlin 绑定，并完成 macOS 上的双语言真实链路验证。其[官方支持范围](https://mozilla.github.io/uniffi-rs/latest/#supported-languages)包含两种语言；实际接入和验证边界见[绑定说明](../../../crates/xiaowei-mobile/ffi/README.md)。下表记录原生基线的接入方式。NSH 的 Rust 链接和运行验收按双平台分别执行。

| 调用端 | 候选接入方式 | 需要承担的接入工作 |
| --- | --- | --- |
| Swift | UniFFI 生成 Swift／C FFI 绑定，链接 Rust 静态库 | 已接入 iOS App 的静态 framework／XCFramework、最小 UI 与生命周期；运行范围及未验证边界见 Outcome |
| Kotlin | UniFFI 生成 Kotlin 绑定，加载 Android Rust `.so` | 当前官方后端依赖 JNA；集成 NDK、目标 ABI、Gradle、协程和资源关闭 |
| Java | 优先通过薄 Kotlin facade 调用相同绑定 | 对外提供 Java 易用的 callback／future，避免直接暴露 suspend；若要求纯 Java 则另外评估 JNI，不把 Java 视为官方 Kotlin 后端的同等直接支持 |
| 桌面 TS | 既有 napi 薄适配 | 继续调用同一纯 Rust 核心，不为统一绑定而替换桌面本地通信 |

移动功能模块组合 xw-api 网络与 account 会话模块的操作、结果和必要通知，管理自己的运行时与资源；FFI 仅适配该模块的公开 API。Rust 的泛型、借用、锁和内部 Tokio future 不原样暴露给 Swift／JVM；边界转换为受支持的数据类型和拥有明确生命周期的句柄。移动绑定不暴露 App 内部 Gateway 的 registry、owner 或调用上下文，业务消息仍以 proto 为唯一声明来源；具体接口与资源语义见[统一接口](../../../crates/xiaowei-mobile/docs/interfaces.md)，NSH 应用内部通信见[移动端装配](../../../mobile/README.md#应用内通信)。

绑定前置已验证下列库层语义，App 的平台验证结果与边界另见 Outcome：

- **异步与取消**：[UniFFI async 文档](https://mozilla.github.io/uniffi-rs/latest/futures.html)支持 Rust async 到 Swift async／Kotlin suspend 的映射，但明确要求库自行提供取消通道。将 Swift Task／Kotlin coroutine 取消桥接到 xwapi 自己的请求生命周期，并区分取消等待与已提交的远端副作用；网络核心所需 Tokio runtime 要独立管理，不能依赖 napi、桌面 Gateway 或仅依靠生成的异步语法。
- **线程与事件流**：Rust 后台通知不直接更新 UI，由 Swift actor／Kotlin dispatcher 切回正确上下文；明确订阅关闭、队列上限及迟到回调处理。事件接口不会因使用绑定生成器就自动具有 AsyncStream／Flow 的完整语义。
- **内存与资源所有权**：Swift ARC、JVM GC 和 Rust Arc 不共享同一种回收机制。请求、订阅、核心实例都提供显式关闭和幂等清理，避免跨端互相持有回调造成资源遗留；[Kotlin 生命周期说明](https://mozilla.github.io/uniffi-rs/latest/kotlin/lifetimes.html)要求显式 close 以保证 Rust 资源及时释放。
- **Swift 并发兼容**：[Swift 绑定说明](https://mozilla.github.io/uniffi-rs/latest/swift/overview.html)仍标注 Swift 6 支持存在边界，尤其涉及 Sendable 与 async；选定版本后用实际 Xcode／Swift 语言模式验证，不能仅凭支持 Swift 就认定已通过当前严格并发检查。
- **错误与拷贝成本**：预期错误使用结构化结果，panic 不作为业务错误跨语言传播；区分业务非零 code、传输失败与取消。字符串和字节缓冲可能经过复制，优先在 Rust 内完成网络收发与协议处理，外部传操作及批量结果，附件使用有界分块，避免每个 WS 帧跨 FFI 往返。
- **交付与升级**：UniFFI 不代替跨平台编译和打包。固定生成器与运行库版本，绑定和 Rust 二进制同步交付；分别验证 iOS 架构／平台与 Android ABI 的加载、TLS、取消和关闭行为，不能以桌面构建通过推定移动端可用。

最小跨端验证已按独立前置执行，Swift／Kotlin 均通过真实 fixture 请求、取消、状态与关闭，并覆盖账号检查点和凭据收取。UniFFI 是现有原生基线的绑定方案。NSH 的模块调用、系统存储和生命周期通过各平台应用入口独立验收。

### 手机授权的目标流程

电脑展示二维码、手机扫码的方向已确认。手机创建第一份密钥只是用户提出的候选，不是已确认决定；初始化端与日常授权端分开评估。两种首用路径、完整用户流程与交付里程碑统一维护在[单服务器总体方案](2026-10-25-mobile-development/pairing-and-sync-protocol.md)。

设备身份、服务器登录会话和同步库身份分别管理。首台可信设备在本地生成内容密钥；各设备持有自己的设备私钥，授权只向目标设备分发所需内容密钥。服务器转送申请和密钥包，不生成或接收明文内容密钥。首期不做恢复码或云端密钥备份，全部密钥副本遗失后无法恢复旧密文；利用仍可信设备恢复新手机属于总体方案中的恢复路径。

配对应绑定申请、目标设备公钥、同步库、协议版本和有效期，并使用成熟的认证密钥交换或密钥封装方案。二维码可用于建立带外信任，但不能只依赖服务端自报设备名称或替换后的公钥；日志不记录配对秘密或明文密钥。手工配对码、PAKE 和具体算法仍是候选，未确定为首期必选实现。

手机只在初始化及设备授权等交互时参与。电脑获授权后独立执行加密同步，不要求手机持续在线或逐条审批收藏变化。服务器仍可见账号、必要路由标识、密文大小与时序；“无法查看内容”不表示隐藏全部元数据。

### 单服务器范围与同步机制

首期仅实现当前服务器账号下同步库的本地待上传队列与拉取游标；登录 token 轮换不重置进度。退出、挂起或账号上下文变化取消旧任务和配对上下文，迟到响应不得越界写入。

内容同步、幂等操作、删除记录和本地事务由通用同步机制设计，iOS 与 Android 接入同一机制。业务数据应在进入服务端存储前完成加密；服务端不依赖明文正文、备注或分类来执行通用同步。

此前讨论中，用户说明服务器不通信、按本机对应服务器进度续传，并选择由客户端将本地数据同步给切换后的服务器；随后明确收窄为先做单服务器，多服务器可以不做。这些讨论不再构成本事项的实施或验收前置；不继续追问跨服务器密钥与数据归属，也不据此设计额外同步层。

### 待对齐的安全与生命周期决策

- 初始化端按完整首用流程评估，手机创建只是候选；电脑展示二维码而手机扫码已确认。其余默认行为作为统一总体方案提出，不拆成零散产品提问。
- 内容密钥、设备密钥和授权记录的层级与版本；扫码绑定与加密密钥包的具体协议及可信库。
- 手机锁定后的密钥访问条件，是否要求设备解锁或生物识别；手机备份、换机与重装时的密钥行为。
- 用户已接受首期不做恢复码或云端密钥备份；手机遗失时通过仍可信的设备重新授权，全部设备密钥遗失后旧密文无法恢复。
- 撤销设备、退出账号和移除服务器对本地密钥及远端权限的影响；已交付给设备的密钥不能通过删除服务器记录收回，后续数据的密钥轮换策略待定。

## Alternatives considered

- **React Native**：2026-11-16 用户明确排除，不再作为候选。
- **双端原生 UI**：SwiftUI 已完成 iOS 基线，Kotlin 绑定已完成 macOS/JVM 验证；双端原生方案需要分别维护 UI，用户优先考虑长期共享 iOS／Android 界面。
- **各端分别实现 HTTP／WS 与账号规则**：Swift 可使用 URLSession，但会重复维护路由、鉴权、重连和恢复状态机。当前更推荐 Rust 共享核心；其代价是新增网络依赖、Swift FFI、iOS 构建和跨语言生命周期验证。
- **仅桌面配对**：不能覆盖用户无法同时拿到两台桌面的使用场景，不作为主要授权入口。
- **仅恢复码／同步密码**：可以独立解锁，但用户本轮明确希望通过手机授权电脑，不以此替代手机；是否作为手机遗失后的恢复方式另行决定。

## Current work

NSH 账号层区分主动暂停和连接失败。切后台仍暂停 WebSocket，回前台时忽略暂停产生的迟到断开通知。iPhone 17 Pro 模拟器连续两次切回对话均未显示断线提示。无头测试覆盖网络重连、认证拒绝与账号恢复失败，异常时仍可打开抽屉重试。

iOS 模拟器的 NSH 宿主最初缺少应用标识，读取 Keychain 返回 `-34018`。现仅在模拟器构建中嵌入应用标识，隔离账号用例与常规 App 分开。真机仍由签名提供标识。iPhone 17 模拟器的登录、凭据轮换、重开恢复和退出已通过，详情见 [Super Agent](2026-11-30-super-agent.md#outcome)。

NSH 登录及连接已完成双平台真机验收。下一片为 03 的单服务器方案与协议定案，初始化端仍待评估。[实施顺序与任务拆分](../../plans/2026-10-25-mobile-development/00-implementation-order.md)

## Outcome

2026-12-13 解除桌面对移动应用包的依赖。原有账号页面引用会让 Vite 在桌面构建时读取 NSH 生成的 TypeScript 配置，干净检出时缺少该文件。移除跨应用导出后，桌面完整测试在没有该配置的环境中通过。移动端类型检查通过。

2026-12-13 iOS 和 Android 调试版支持[切换本地服务器](../../../mobile/README.md#连接本地服务器)，按服务器地址隔离登录态。两端均已在模拟器验证登录流程和按 `r` 重新编译启动，Android 重启时会恢复端口转发。调试版切换服务器和重启未在真机验证。iOS Release 的生产对话验收见 [Super Agent](2026-11-30-super-agent.md#outcome)。

2026-12-13 [NSH 账号通信](../../../mobile/README.md#应用内通信)已迁移到 Gateway。iPhone 17 Pro 模拟器上的 3 项回归通过，包括错误密码、登录、认证连接状态回传、凭据轮换、重开恢复、退出，以及两项模拟对话用例。Rust 测试覆盖本机设备 ID、密码首尾空格和非法操作枚举。此次没有重新验收 Android 或真机。

已交付的前置成果为纯 Rust xw-api 及 account 会话模块、桌面既有 Gateway／napi 接入、xiaowei-mobile 功能模块与 Swift／Kotlin 绑定。迁移与验证证据分别见[客户端 Rust 迁移](2026-10-25-mobile-development/client-rust-migration.md#outcome)和[移动接入结果](2026-10-25-mobile-development/mobile-module-interface.md#outcome)。

2026-10-26 按用户要求执行 br-merge：前置模块、record 状态迁移与初始任务计划提交为 `c0f3363`，合入含 WebSocket／账号修复的 develop，合并结果为 `1ea785d`；atlas 保留并恢复至该结果。01 随后基于该版本实施，提交与再次合并结果见下段。

随后用户要求 br-merge 并继续 02：01 提交为 `a2d45e2`，合并至包含两项桌面修复的 develop，结果为 `1a7674a`；atlas 保留并恢复至合并结果，合并后 just check 通过。02 实施期间的新增改动未提交。

2026-12-13 移除旧 SwiftUI 工程、专用打包脚本及 Swift 服务器协议生成包。保留共享业务协议和独立的 UniFFI 绑定。三端编解码、Swift／Kotlin 绑定、iOS 库编译链接及 iPhone 17 Pro 模拟器上的 3 项账号和对话测试通过。当前入口见 [NSH App](../../../mobile/README.md)。下方 01、02 保留原生方案的历史验收结果。

### 01 iOS 工程与运行基线

已交付原生 SwiftUI App、共享 scheme、静态 Swift 绑定 framework、Rust XCFramework 打包与统一准备／运行验证入口。AppModel 按同一串行任务链交接前台、后台及 shutdown，取消请求、停止订阅、等待 Rust 清理并隔离迟到结果；关闭后的客户端可以重建。

用户于本轮明确允许跳过真机到 Mac 的局域网 fixture。因此本片真机范围收窄为签名／安装／启动、公开 HTTPS、前后台与停止后重建；隔离 HTTP／WS、取消、账号检查点和连接关闭仍由模拟器实际验证。真机局域网权限允许／拒绝、认证 WS 和实际请求取消没有通过验收，不能由模拟器结果替代。

| 层次 | 实际结果与证据 |
| --- | --- |
| 构建与配置 | Xcode 26.3（17C529）、Swift 6.2.4、SDK 26.2；arm64 真机／模拟器 Debug 与 Release 构建通过，Release 产物不含 fixture-control、调试加载方法或本地网络测试 plist |
| iOS 26.3.1 模拟器 | iPhone 16 Plus 实际安装／启动，1 个 UI 测试及 2 个宿主测试通过；UI 完成 3 次健康请求、3 次 WS 建连、前后台断开／重连及停止后重建，最终 0 个 WS；报告 `target/ios/runs/2026-10-26T04-25-23.824Z/` |
| iOS 18.3.1 模拟器 | 同组 3 个测试与 fixture 断言通过；报告 `target/ios/runs/2026-10-26T04-26-51.275Z/` |
| iOS 26.5 真机 | iPhone 15 Plus 经个人开发签名安装并运行；`--public-only` 的 UI 与宿主测试各 1 个通过，覆盖真实 Rust HTTPS、前后台、停止和重建；报告 `target/ios/runs/2026-10-26T04-24-56.197Z/` |
| 原入口与仓库检查 | xiaowei-mobile Rust 测试、macOS Swift／Kotlin fixture、两个 iOS 15.0 库层编译／链接和完整 `just check` 通过；fixture 启动失败能传播错误并退出，无服务残留 |

各运行报告包含源码基线与未提交内容哈希、实际工具链／destination、范围和安全断言，不保存凭据。模拟器与真机截图均已从实际 UI 测试核对。最低 iOS 17 当前没有安装 runtime，仅完成 deployment 编译基线，不宣称 17 已运行验证。

上述 01 结束时，Keychain、产品账号与重启恢复、设备授权及通用加密同步仍属后续；02 的结果见下节。当时 Android App、收藏业务同步、上架与生产部署留在首期范围之外；当前范围见 What。


### 02 Swift 契约、账号与平台登录态

已实现唯一 Swift 服务器契约输出及 descriptor 方法常量、精确 SwiftProtobuf 1.39.0 依赖与解析锁、密码登录表单、真实 Keychain store 和 AccountSession 平台编排。产品仍用单个 MobileClient。会话采用用户确认的 AfterFirstUnlockThisDeviceOnly，不增加 App 锁或 Face ID。验收完成后按用户要求进入 br-merge 提交与合并流程。

实际 UI 验收复现并修复了账号句柄关闭误断已提交连接：Rust 回归测试先证实 generation 从 1 错误重置为 2，再验证关闭只结算隔离操作、连接继续由 MobileClient 管理。Swift 侧也验证同一 generation 的断线重连会再次校验账号。另修复库验收与 App 打包共用 Cargo 产物导致 15.0 链接误用 17.0 增量对象，SDK 缓存现按 deployment 版本隔离；不改共享业务或 App 最低版本。

| 层次 | 实际结果与证据 |
| --- | --- |
| Swift 契约 | 生成／漂移、唯一提供方、manifest／解析锁缓存失效与消息／方法常量缺失、多余、陈旧产物检查通过；服务器登录／健康消息在 TS／Rust／Go／Swift 双向遍历通过，原 Envelope 三语言检查保留；日志 `/tmp/xiaowei-ios02-codec-final.log`、`/tmp/xiaowei-ios02-contracts-cache.log` |
| iOS 26.3.1 模拟器 | 6 个 XCTest 及 fixture 断言通过：真实 Keychain、10 项账号保存／取消／失效／离线／补偿场景、账号表单与进程重启、同会话重连、原生命周期 UI 与 Rust 网络宿主；账号 UI 3 次登录请求、3 次用户校验、3 次连接、1 次退出，最终 0 个 WS；最终打包入口复验报告 `target/ios/runs/2026-10-26T05-24-35.206Z/`；初轮完整报告 `target/ios/runs/2026-10-26T05-19-20.691Z/` |
| iOS 18.3.1 模拟器 | 同组 6 个测试、10 项账号场景及 fixture 断言通过；报告 `target/ios/runs/2026-10-26T05-21-38.853Z/` |
| 构建与原入口 | 两个 SDK 的 Debug／Release 构建通过，Release 不含 fixture／account-fixture／verification-public 入口或测试网络 plist；Rust 移动测试、Swift／Kotlin 原绑定验证、iOS 15.0 库编译／链接及 just check 通过；最终库日志 `/tmp/xiaowei-ios02-ios-library-final.log`，仓库检查日志 `/tmp/xiaowei-ios02-just-check-final.log`，其余日志前缀 `/tmp/xiaowei-ios02-` |
| Keychain 补充验收 | 两版模拟器以禁止认证 UI 的新 LAContext 实际读回字节；报告 `target/ios/runs/2026-10-26T05-28-52.274Z/`、`target/ios/runs/2026-10-26T05-29-05.008Z/` |
| iOS 26.5 真机 | 用户重新连接并解锁 iPhone 15 Plus 后，个人开发签名安装／运行，`--public-only` 的 3 项 XCTest 全部通过：真实 Keychain 读写、访问属性、禁止认证 UI 的实际读回，Rust 公开 HTTPS，以及 App 前后台／停止重建；报告 `target/ios/runs/2026-10-26T06-11-53.656Z/`，实际 UI 截图已核对 |
| 真实产品账号 | 已打开无测试参数的正常 App，用户自行输入账号并明确确认“已登录且已连接”；按 Rust 的连接状态语义，此状态对应认证 WSS 成功。已结束原进程并启动新进程，用户再次明确确认“已自动恢复，无需密码”，页面恢复为“已登录”“已连接”。该链路为真机产品入口的人工验收，独立于合成 fixture 与公开 HTTPS 自动测试。凭据未进入对话、参数或报告。真机到 Mac 的局域网 fixture 沿用用户已授权的跳过决定 |

02 的实现与约定验收已完成，结果回填后删除对应 Plan。验收结束时正常 App 留在真机继续使用，真实凭据由 App 自行保存在设备 Keychain，不进入对话、命令参数或报告。真机局域网 fixture 的允许／拒绝、隔离账号失败与取消仍未执行，沿用已授权的跳过边界；对应失败路径已由模拟器验证。后续进展见 NSH 工程与登录。

### NSH 工程与登录

2026-12-08 完成 NSH 0.8.1 接入。移动界面复用桌面登录和账号展示中的 TypeScript 逻辑，账号操作经 `xiaowei-mobile-nsh` 调用既有 Rust 核心。iOS 以 Keychain 保存会话，Android 使用 Keystore 支撑加密存储。按新安装处理，清理旧移动框架的源码、工具链、语言桥接和文档。早期移动实现的验收证据保存在 Git 历史 `6901f28`。

- iPhone 15 Plus 真机通过 `just ios` 签名、安装和启动，用户确认密码登录成功，账号页显示「已连接」。
- vivo V2309A 真机通过 `just android` 构建、安装和启动，用户完成登录。日志记录会话保存及认证 WebSocket 进入 `Connected`，切回 App 后重新连接成功。
- 登录页加大标题行高，键盘弹出时缩小可滚动区域并减少表单顶部留白。Android 真机测得密码框和登录按钮都在键盘上方。按用户要求，iOS 在该界面修改后未重新安装运行。
- 登录提交时清理旧错误并显示进行中状态，登录成功时一并更新账号结果和连接状态，真实失败在请求结算后显示。
- 共享移动 Rust 13 项测试、Swift／Kotlin 绑定回归及桌面账号 14 项测试通过。NSH 真机会话轮换、冷重启和错误路径还需通过独立验收用例复验。

2026-12-16 将 NSH CLI、iOS／Android 运行时和 Rust 依赖升级到 0.10.0。两端模拟器各通过 8 项账号和对话回归，`just ios` 在 iPhone 17 Pro 模拟器上以小微的应用标识启动并连接成功。
