# 移动端日志

NSH 把 iOS App 日志写入 Unified Logging，把 Android App 日志写入 logcat。账号 Rust 模块记录登录会话保存、凭据检查点、连接状态、失败类别及关闭，关键日志包含原始 Rust 文件和行号。

- iOS 开发日志在 `just ios` 的终端中查看。查看真机系统日志时，在 macOS 的 Console 中选择设备，按子系统 `com.tctony.xiaowei` 过滤。
- Android 在 `just android` 的终端中查看开发日志，也可使用 `adb -s <设备 ID> logcat -s nsh`。
- 定位 TSX 异常时，在 `mobile/` 下执行 `nsh build`，再使用生成的 source map。

应用日志记录连接状态和错误类别，账号密码及会话凭据保留在认证流程内部。[NSH 日志说明](https://github.com/longbridge/nsh/blob/v0.10.0/website/docs/dev-server-and-debugging.md#a-packaged-apps-logs)
