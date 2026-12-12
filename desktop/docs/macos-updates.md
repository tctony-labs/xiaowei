# macOS 客户端自动更新

[打包与更新总览](macos-packaging-and-updates.md) · [更新源与更新说明](macos-release-ci.md#更新源与更新说明) · [两版本联调步骤](../../.agent/skills/release-desktop-app/references/local-validation.md#本地两版本更新联调)

## 客户端更新行为

main 持有更新 service。正式 macOS 包启动后执行后台检查，Sparkle 按一周间隔检查；自动下载关闭，用户在原生窗口决定下载和安装。关于页通过 `System.CheckForUpdates` 发起交互式检查。开发态隐藏按钮，开发版和普通隔离包均不初始化 Sparkle。不支持的平台或缺少正确配置的包没有有效更新能力。

Sparkle 标准 user driver delegate 将原生 UI 生命周期接入 Dock 可见状态。即使设置窗口关闭，更新提示、检查或下载安装 UI 仍在会话中时 Dock 保持可见；会话结束后按其余普通窗口决定显隐。更新重启沿用普通后台启动行为。

```mermaid
sequenceDiagram
    participant UI as 关于页
    participant Main as Electron main
    participant Sparkle
    participant GH as GitHub Releases
    UI->>Main: System.CheckForUpdates
    Main->>Sparkle: 交互式检查
    Sparkle->>GH: 下载并验证签名 appcast
    Sparkle->>Sparkle: 展示更新说明，确认下载与安装
    Sparkle->>GH: 下载并验证 ZIP
    Sparkle->>Main: prepare-install（延期安装）
    Main->>Main: 关闭 Gateway 与后台业务
    Main->>Sparkle: resumeInstall
    Sparkle->>Sparkle: 安装并重新启动应用
```

原生安装 delegate 暂缓安装，main 收到 `prepare-install` 后等待 Gateway、Agent／LLM、剪贴板和 Storage 等业务关闭，再恢复安装 continuation。正常退出复用同一次关闭 Promise，controller 在 `will-quit` 释放。更新初始化、检查、发现版本、错误及安装准备进入既有桌面日志。

## 本地两版本更新联调

`package:mac:test` 固定使用 [`local-update` 隔离标识](macos-isolated-packages.md)，保留 `XiaoWei Local Update` 名称和 `com.tctony.xiaowei.local-update` appId。该入口额外启用 Sparkle、本地 `http://127.0.0.1:18765/appcast.xml` feed 和 HTTP 所需的 ATS 本地网络配置。单独指定 `--tag local-update` 只复用该身份和数据，不启用更新联调。

`package:mac:test` 在内存中生成临时 Ed25519 密钥，通过 stdin 交给签名工具，不保存私钥或写入个人 Keychain。当前 package 版本作为旧版、patch 加一作为新版，不改仓库版本；两个包复用一次 native 和 desktop 构建，仅打包版本不同。

`desktop/dist/local-update/` 保存两版 app／DMG／ZIP、`installed/` 旧版副本、`source/` 新版 ZIP、delta 和签名 feed，以及不含私钥的 `test.json`。正常 feed 为 `appcast.xml`，另存不含 delta 的签名 `appcast-full.xml`。已有成功测试对时拒绝覆盖。

本地 HTTP 服务仅监听 127.0.0.1，启动时验证 feed 和全部待提供的更新包，只公开 feed 中的更新附件并记录请求。`valid` 提供正常 delta 与完整 ZIP，`full-only` 提供不含 delta 的签名 feed；`invalid-feed` 篡改 feed，`invalid-delta` 仅篡改补丁响应，`invalid-archive` 使用完整更新 feed 并篡改 ZIP。HTTP 源始终通过 `/appcast.xml` 提供所选 feed，不公开测试 manifest 或内部 feed 文件。

本地测试 feed 尚未填更新说明，Sparkle 显示紧凑提示；正式 feed 的非空 `description` 启用说明区域和窗口缩放。服务本身不启动 Electron，本地 ad-hoc 验证不证明正式签名、公证或公开下载链路已通过。

## 验证边界

自动回归覆盖 Gateway 调用、开发态禁用、原生桥接失败、并发检查、安装前等待关闭、关闭后的迟到事件、关于页交互，以及更新说明校验和签名 feed 嵌入。增量更新测试覆盖历史基线选择与验签、下载错误、真实 Sparkle 工具生成和应用补丁、还原应用的逐文件一致性与代码签名、基线不匹配及 HTTP 签名错误场景；这些测试同时进入正式发布检查。实际 Electron 更新 UI、安装、重启及自动回退仍需通过本地两版本入口验收。常规发布依赖 CI 自动检查，触发流程见 [发布技能](../../.agent/skills/release-desktop-app/SKILL.md#2-推送并触发-ci)。
