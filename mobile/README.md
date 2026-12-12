# XiaoWei Mobile

小微的 iOS／Android 客户端。两端共用 Native Shell（NSH）TSX 界面，经 Rust 模块复用账号、HTTPS 和认证 WebSocket。使用小微账号的邮箱和密码登录，服务器为 `https://xiaowei.tctony.com`。账号页显示连接状态，支持重试和退出。

iOS 使用 Keychain，Android 使用 Keystore 支撑的加密存储。首次启动创建设备标识，成功登录后保存会话以供下次启动恢复。App 在后台暂停连接，回到前台恢复。

移动端界面源码位于 `mobile/src/`，入口为 `mobile/App.tsx`；通用 UI 及展示逻辑放在 `mobile/src/ui/` 下，按功能组织。桌面账号界面通过 `@xiaowei/mobile/ui/account` 共用其中的纯 TypeScript 函数。NSH 专属 Rust 适配层位于 `mobile/rust/`（包名 `xiaowei-mobile-nsh`）。

## 准备

安装仓库使用的 Node.js、pnpm、just 和 rustup 后，在仓库根运行 `just ios` 或 `just android`。两个入口都会执行 `just prepare`，按需安装当前平台的 Rust 编译目标和 NSH 原生宿主。再次运行时复用已安装的工具。

NSH 版本由 [nsh.json](nsh.json) 指定。脚本优先使用 `XIAOWEI_NSH_BIN` 指定的可执行文件，然后查找工作区缓存和 PATH。没有匹配版本时，从 [GitHub Releases](https://github.com/longbridge/nsh/releases) 下载 CLI，校验 SHA-256 后安装到 `target/mobile-tools/`。显式指定的路径或版本有误时，修正或取消该变量后再运行。

- iOS 需要 Xcode 与 iOS SDK，最低系统为 iOS 17。真机需启用开发者模式，并使用覆盖应用 ID `com.tctony.xiaowei` 和目标设备的开发描述文件。
- Android 需要 JDK，最低系统为 Android 8（API 26）。脚本从 `ANDROID_HOME`、`ANDROID_SDK_ROOT` 或系统默认目录查找 SDK。缺少 Platform Tools、SDK Platform 36、Build Tools 或 NDK 时，脚本调用 Android SDK Command-line Tools 的 `sdkmanager` 补装，按提示确认许可。真机需启用 USB 调试，模拟器需提前创建 AVD。

iOS 真机签名在本地 `mobile/.ios-signing.json` 设置，文件由 Git 忽略：

```json
{
  "sign": "Apple Development: <身份名称>",
  "profile": "/absolute/path/to/Development.mobileprovision"
}
```

也可通过 `XIAOWEI_IOS_SIGN` 和 `XIAOWEI_IOS_PROFILE` 指定。真机安装和启动时需保持设备解锁。

## 运行

在仓库根运行：

| iOS | Android | 行为 |
| --- | --- | --- |
| `just ios` | `just android` | 启动上次选定的设备；首次运行可从设备列表选择 |
| `just ios -s` | `just android -s` | 改选设备并启动 |
| `just ios <设备 ID>` | `just android <设备 ID 或 AVD 名称>` | 指定设备并保存选择 |

iOS 真机由 NSH 打包签名，再由 Xcode 的 `devicectl` 安装与启动。TSX 随签名包交付，修改后再次执行 `just ios` 即可安装更新。

Android 使用 `nsh run` 启动 Mac 上的开发服务器，经 `adb reverse` 连接手机上的开发宿主。保持 `just android` 运行，保存 TSX 时 NSH 会重新打包，将变化的模块推送给宿主。未受影响的组件保留状态。修改 Rust 模块时，NSH 重新编译并重启宿主。日志入口见[移动端日志](docs/console-logging.md)。

## 检查和验收

如果使用自动下载的 NSH，直接调用 `nsh` 时使用仓库根下的 `target/mobile-tools/nsh-v0.8.1/nsh/bin/nsh`。

```sh
nsh check mobile
cargo test -p xiaowei-mobile --locked
node mobile/tests/verify-account.mjs --target android --device <设备 ID>
```

隔离验证入口使用 Go WebSocket fixture 和独立存储命名空间，验证错密码、登录、认证连接、凭据轮换、恢复和退出。iOS 的 NSH 自动用例使用模拟器；真机验收直接用 `just ios` 打开产品 App，并在机上操作。验证打包时使用 `nsh package mobile --target ios` 或 `nsh package mobile --target android`，签名及架构参数见 [NSH 打包说明](https://github.com/longbridge/nsh/blob/v0.8.1/website/docs/packaging.md)。
