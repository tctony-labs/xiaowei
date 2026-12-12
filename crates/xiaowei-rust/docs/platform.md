# Platform napi 绑定

向 TS 提供通用原生系统能力的 napi 包裹层，当前提供 macOS 前台进程查询、焦点快照和 Sparkle 框架桥接。

## 模块边界

```text
TS main → xiaowei-rust（napi 包裹层）→ xw-platform
Rust 调用方 → xw-platform
```

- [xw-platform](../../xw-platform/README.md) 提供通用原生系统能力的具体实现，Rust 调用方直接依赖它。
- xiaowei-rust 只负责 napi 导出、类型转换、错误转换与原生资源所有权适配，不包含业务逻辑或第二份平台实现。
- `napi/src/platform/` 承载绑定，直接调用 `xw-platform`，不再保留独立平台转发 crate。Rust 调用方直接依赖 `xw-platform`。
- 不提供 Gateway service、owner 或 endpoint，不生成 Gateway binding。TS main 按需直接调用公开 napi 接口；renderer 仍通过宿主的 Gateway 业务入口调用能力，不直接加载原生模块。

例如，捕获前台窗口、查询目标有效性和激活指定窗口属于平台能力；何时归还焦点、恢复哪个窗口、如何轮换 Dock 窗口属于调用方策略。已有 TS `System.HideWindow` 是宿主业务接口，不因调用平台能力而迁入本模块。

## 接口与资源所有权

接口遵循 [xw-platform 的无状态接口约定](../../xw-platform/README.md#无状态接口)。napi 不额外维护会话、历史窗口或全局句柄表；状态由 TS 调用方持有。

需要持有原生引用时，向调用方返回显式拥有和释放的快照或句柄。调用方在使用完毕、取消或退出时释放资源，释放后的操作明确失败；napi GC 仅作为释放兜底。资源所有权适配不承担业务会话生命周期决策。

通用目录、workspace、构建与发布规则见 [Rust 原生模块开发](../../README.md)。

## 焦点接口

- `frontmostProcess()`：读取当前前台进程 ID；不可用时返回 null。
- `captureFocus()`：异步捕获应用实例与可用的 AX 窗口引用，返回独立快照或 null；不请求辅助功能权限。
- `windowSpaceState(handle)` 与 `setWindowCanJoinAllSpaces(handle, enabled)` 在 macOS 主线程根据本进程窗口的 `NSView` 句柄查询窗口当前是否在活跃 Space（及 `windowNumber`、`collectionBehavior`），并分步清除或恢复 `CanJoinAllSpaces` 行为。
- 快照的 `processId` 标识来源进程。`restore(expectedProcess)` 仅在前台仍是预期进程或快照所属应用时请求恢复；目标应用退出返回 false，窗口引用失效时降级为应用激活。返回 true 表示系统接受请求，调用方仍需查询确认。
- `isFrontmost()`：异步查询快照目标是否位于前台。`release()` 幂等释放引用；释放后 restore 和 isFrontmost 拒绝调用。

快照的应用引用用于区分应用实例，不依赖裸 PID 查找并重新启动应用。AX 调用在线程池执行并设置消息超时。其他平台暂返回空快照和空前台进程，不承诺跨平台焦点恢复。

## Sparkle 接口

`SparkleUpdater.open(frameworkPath, callback)` 返回持有原生标准更新窗口的独立 controller。`check(true)` 后台检查，`check(false)` 交互式检查；`resumeInstall()` 恢复被 delegate 延期的安装。`close()` 幂等释放 controller，关闭后的操作失败。所有调用及释放必须在 macOS 主线程进行，不在线程池执行。

`check(false)` 在后台检查期间展示前台等待窗口，重复调用聚焦已有窗口，不因检查忙碌而抛错；等待、取消及结果交接由 [Sparkle 桥接](../../xw-platform/README.md#sparkle-桥接) 管理。宿主在调用成功后登记原生窗口可见状态，避免真正的调用失败造成 Dock 闪现。

callback 通过弱引用 napi threadsafe function 投递日志事件及 `prepare-install` 通知，不阻止进程退出，也不携带 renderer 命令。宿主 TS 的更新 service 决定检查和关闭时机；安装前等待应用资源关闭后再恢复 continuation。打包与发布配置见 [macOS 发布](../../../desktop/docs/macos-release-ci.md)。

`ui-visible`／`ui-hidden` 通过同一 callback 报告 Sparkle 标准原生 UI 的显示与会话结束，供宿主同步 Dock 等可见窗口策略。callback 非阻塞投递到 Node 主线程，不接管 Sparkle 窗口。
