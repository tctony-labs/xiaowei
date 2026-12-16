# XiaoWei Mobile

小微的 iOS／Android 客户端。两端共用 Native Shell（NSH）TSX 界面，经 Rust 模块复用账号、HTTPS 和认证 WebSocket。使用小微账号的邮箱和密码登录，服务器为 `https://xiaowei.tctony.com`。

iOS 和 Android 登录或恢复成功后直接进入对话。加载历史消息时，页面中央显示三点动画。确认没有历史消息后才显示「我能帮你做什么」。从屏幕左缘向右滑动或点左上角的菜单按钮，可展开账号侧栏。邮箱下方显示连接状态圆点和服务器地址。绿点表示已连接，断开时可点「重试连接」。点侧栏外的遮罩返回对话，草稿会保留。点侧栏底部的「退出登录」返回登录页。

用户消息保留原文。助手回复由 NSH 的 `TextView` 流式渲染 Markdown，保留单行换行，支持选中复制和点击链接。图片只显示替代文字。停止回答后保留已收到的文字。手机重连后按服务端快照恢复对话。若 [Go 与 Agent 的连接](../server/agent/README.md#登录后的对话)也曾断开，原对话的历史会丢失，重连后从新对话开始。

iOS 使用 Keychain，Android 使用 Keystore 支撑的加密存储。首次启动创建设备标识，成功登录后保存会话以供下次启动恢复。App 在后台暂停连接，回到前台恢复。

移动端界面源码位于 `mobile/src/`，入口为 `mobile/App.tsx`；移动端共用的 UI 及展示逻辑放在 `mobile/src/ui/` 下，按功能组织。桌面端和移动端各自维护登录与连接状态展示，桌面构建无需准备 NSH 环境。NSH 专属 Rust 适配层位于 `mobile/rust/`（包名 `xiaowei-mobile-nsh`）。

## 应用内通信

[TS 入口](src/gateway.ts)和 [Rust 入口](rust/src/lib.rs)共用一个进程内 Gateway。NSH 只绑定 `GatewayEndpoint` 的 `open`、`send`、`receive` 和 `close`。新增业务方法时，在[移动契约](../contracts/proto/xiaowei/mobile/)声明，新增 service 时也将全名加入 [mobile/rust 的绑定配置](../gateway/rust/business_binding_config.rs)。执行 `just gen` 后，在服务提供方注册 handler，在调用方使用生成类型和 Gateway client。无需为业务方法添加 NSH 宏。

- TS 调用 Rust 的 `Account`。移动端使用单服务器，前后台切换分别调用 `Activate` 和 `Pause`。[Rust 账号模块](rust/src/account.rs)为登录补齐本机设备 ID，将请求转换成 `xiaowei.server.LoginRequest` 交给 `xiaowei-mobile`。会话令牌留在 Rust 侧。
- 对话页通过 `Chat` 观察、发送和停止。[Rust 适配层](rust/src/chat.rs) 复用登录后的认证 WebSocket 访问 [Assistant 服务](../server/agent/README.md#登录后的对话)，把快照和逐项增量转换为完整轮次。取消观察仅停止接收更新，只有显式停止才中断回答。模型配置和密钥留在 Go 服务端。
- [Rust 观察器](rust/src/gateway.rs)从共享客户端订阅连接状态，反向调用 TS 的 `ConnectionObserver.Changed`，等 TS 确认后再取下一条。界面销毁时关闭端点并停止订阅。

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
| `just ios --release` | `just android --release` | 打包、安装并启动独立版，随后退出命令 |

### 独立安装

`--release` 沿用上次选择的设备，也可以和 `-s` 或设备 ID 一起用，例如 `just ios --release -s`。独立版和开发版共用应用标识，安装时会替换同一设备上的另一版本。独立版通过 `nsh package` 将界面和资源打进应用，关闭终端后仍能重新启动。登录和聊天需要联网访问线上服务。

iPhone 沿用本机开发签名，脚本从签名 IPA 中取出 App，通过 `devicectl` 安装并启动。iOS 模拟器使用模拟器专用包。Android 仅打包所选设备的 CPU 架构，使用 NSH 默认的调试签名。该命令用于本机安装，不生成商店发布包。

### 开发与热重载

不传 `--release` 时，在 `just ios` 或 `just android` 的交互终端直接按 `r`，在原设备重新编译并启动，无需回车或重新选设备。构建失败后可以按 `r` 重试。`Ctrl+C` 退出开发命令。

iOS 和 Android 的模拟器、真机都使用 `nsh run`。保持开发命令运行，保存 TSX 后界面会自动刷新。Rust 改动需要重新编译并重启原生宿主，若 NSH 未自动完成，按 `r`。日志入口见[移动端日志](docs/console-logging.md)。

`just ios` 在模拟器和真机上都使用 [nsh.json](nsh.json) 中的应用标识 `com.tctony.xiaowei`、名称「小微」和图标。真机首次启动开发宿主时，请允许「本地网络」访问，确保 iPhone 能通过局域网连接 Mac。终端显示 `iPhone connected` 后即可热重载，无需打开登录页的「连接本地服务器」。

### 连接本地服务器

先按[服务端本地开发](../server/README.md#本地开发)启动 `just server`，再在调试版登录按钮下方打开「连接本地服务器」。首次默认连接线上，调试版记住上次选择。切换时会清空表单并重新连接，登录态按服务器地址分别保存和恢复。已登录时先退出账号，再切换服务器。

- iOS 模拟器直接访问 Mac 上的 `http://127.0.0.1:10001`。iOS 真机上的这个地址指向手机本身，连接线上服务时保持开关关闭。
- Android 模拟器和真机都访问 `http://127.0.0.1:10001`。`just android` 在启动和按 `r` 重启时执行 `adb -s <设备 ID> reverse tcp:10001 tcp:10001`，将设备上的连接转发到开发机。若 ADB 重连后转发消失，按 `r` 恢复。

## UI 原型开发

原型和正式 App 共用 [nsh.json](nsh.json)、包名、构建配置和资源。正式入口 [App.tsx](App.tsx) 始终可运行，不加预览开关。

- 已有页面直接调整正式组件。探索新页面时，在 `mobile/` 下与 `nsh.json` 同级临时创建 `Preview.tsx`，挂载需要评审的组件。通过组件参数传入模拟数据或回调，不读写真实账号。
- 对比多个方案时，把有差异的组件临时放在 `mobile/previews/`，从 `Preview.tsx` 切换。各方案使用相同的示例数据，复用正式组件和资源。
- 默认使用已打开的 iOS 模拟器。先用 `xcrun simctl list devices booted` 确认设备，在 `mobile/` 下执行 `nsh run Preview.tsx --target ios --device <已启动的模拟器 UDID>`。常规启动仍用仓库根目录的 `just ios`。
- 评审通过后，把选中的实现合入 `src/`，将需要长期验证的场景转为 `tests/` 下的用例。删除临时入口、未采用的方案和仅供演示的数据，再从正式入口验收。

例如，临时的 `Preview.tsx` 只需导入[对话测试入口](tests/ChatFixture.tsx)，它会挂载正式的 `Conversation`，通过测试用 `ChatClient` 模拟快照、增量、停止和失败。

```tsx
import "./tests/ChatFixture";
```

## 检查和验收

如果使用自动下载的 NSH，直接调用 `nsh` 时使用仓库根下的 `target/mobile-tools/nsh-v0.10.0/nsh/bin/nsh`。

```sh
nsh check mobile
pnpm exec tsgo --noEmit -p mobile/tsconfig.json
cargo test -p xiaowei-mobile -p xiaowei-mobile-nsh --locked
node mobile/tests/verify-account.mjs --target ios --device <模拟器 UDID>
node mobile/tests/verify-account.mjs --target android --device <设备 ID>
```

隔离验证入口使用 Go WebSocket fixture 和独立存储命名空间，验证错密码、登录、认证连接、凭据轮换、恢复和退出。两端共用登录后的对话页和账号抽屉用例，另用独立测试入口验证对话增量、停止、追问、失败恢复和多行输入。iOS 自动用例使用模拟器，与常规包使用不同的 Keychain 标识。真机验收使用 `just ios` 或 `just android` 打开产品 App，并在机上操作。验证打包时使用 `nsh package mobile --target ios` 或 `nsh package mobile --target android`，签名及架构参数见 [NSH 打包说明](https://github.com/longbridge/nsh/blob/v0.10.0/website/docs/packaging.md)。
