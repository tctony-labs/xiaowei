# macOS 签名、公证与调试信息

[打包与更新总览](macos-packaging-and-updates.md) · [本地打包](../../.agent/skills/release-desktop-app/references/local-validation.md#本地打包) · [CI 签名配置](macos-release-ci.md#ci-配置) · [调试归档与崩溃定位](../../.agent/skills/release-desktop-app/references/local-validation.md#调试归档与崩溃定位)

## 构建和签名顺序

不带隔离标识的 `package:mac` 使用 SHA-256 固定的官方 Sparkle 归档（缓存于 `desktop/.sparkle/`），先构建两个 Rust napi release 产物和 desktop，再打包。默认使用 ad-hoc 签名，不公证或上传；`--signed` 要求显式 Developer ID 和 Apple 公证配置；`--dir` 只生成应用目录与调试归档。通用 `package` 入口不携带 Sparkle。

原生 release 构建启用 `debug=2`、`split-debuginfo=unpacked`、`strip=none`。每个 `.node` 构建成功后，先通过 `dsymutil` 生成 dSYM 并核对架构和 UUID，再用 `strip -x` 裁剪并复核 UUID。该过程发生在原生测试、ASAR 完整性元数据及签名前；失败阻止发布。`build:debug` 不受影响，`packageMac({ build: false })` 复用已完成处理和测试的产物。

正式完整打包仅向 Apple 提交最终 DMG 公证一次。

```mermaid
flowchart LR
    A[构建并提取调试信息] --> B[打包并签名 app]
    B --> C[制作并签名 DMG]
    C --> D[提交 DMG 公证]
    D --> E[给 DMG 和 app 附加票据并验证]
    E --> F[从 app 制作更新 ZIP]
    F --> G[归档调试信息]
    G --> H[下载并验签历史基线 ZIP]
    H --> I[生成并验签 delta 和 feed]
```

Apple 为 DMG 内的代码生成票据，工作目录 app 因签名身份相同可取得自身票据。electron-builder 自动公证关闭；公证后不再重新打包或签名，更新 ZIP 由 ditto 从已附加票据的 app 生成。DMG 携带外层票据，ZIP 内 app 携带自身票据；两种安装路径需要分别验收。依据见 [Apple 公证工作流](https://developer.apple.com/documentation/security/customizing-the-notarization-workflow)。

脚本验证主 app、Electron／Sparkle framework、Squirrel 的 ShipIt、Sparkle helper／XPC 和两个 napi 的 Team ID、Developer ID、安全时间戳及 hardened runtime；DMG 验证 Developer ID 和安全时间戳。随后验证 app／DMG 票据和 Gatekeeper。stapler 的 CloudKit 错误 68 按 5、10、20 秒重试，其他错误或重试耗尽直接失败，不重复提交公证。独立 ZIP 阶段也必须通过 app 票据与 Gatekeeper 校验。`--signed --dir` 没有 DMG，改用临时 ZIP 对 app 公证一次，附加票据后删除临时 ZIP。

`mac.signIgnore` 让 `Resources/` 下的普通资源由父 bundle 签名封存，其中的 `.node` 原生模块和 Squirrel 的 `Resources/ShipIt` 可执行文件仍单独签名。新增位于资源目录中的可执行代码时，须同步核对忽略规则和签名校验，不能只依赖父 bundle 的封存。默认签名器会把二进制资源也单独签名，产生 Sparkle 不支持的 `com.apple.cs.*` 扩展属性；打包验证因此同时检查并拒绝这些属性，不在签名后剥除它们。

## 发布调试信息

`scripts/release/debug-symbols.mjs` 在最终 ZIP 生成后归档；`--dir` 在应用签名验证后归档。带隔离标识的包（含本地两版本联调）不生成调试归档。它不进入 app、DMG 或 Sparkle feed，不增加用户安装包体积。

| 调试 ZIP 内容 | 约束 |
| --- | --- |
| `native/` | 从已打包 app 复制两个实际 `.node`（含代码签名）和对应 dSYM；架构与 UUID 必须一致 |
| `javascript/out/` | 包内 JS 与本次构建逐字节相同；对应 `.map` 包含文件名、映射和内嵌源码，不含公开映射引用；无源码来源的 Vite 辅助 chunk 允许空映射 |
| `electron/SHASUMS256.txt` | 对应 Electron 官方版本的校验清单 |
| `manifest.json` | 应用版本、源码 commit、工作区状态、工具链版本、原生和 Electron UUID、文件 SHA-256，以及匹配版本／架构的 Electron 官方符号 URL 与校验值 |
| `source.patch` | 工作区有已跟踪差异时保存 `git diff --binary HEAD`；未跟踪文件仅记于工作区状态，不代表可完整重建 |

Electron 符号按版本引用，不向每个 Release 重复上传；清单必须同时包含 `dsym.tar.xz` 和 `symbols.zip`，包内 Electron 版本必须与依赖声明一致。仅安装 Command Line Tools 时 manifest 的 Xcode 版本为 `null`。

归档入口先在临时目录生成 ZIP，成功后替换目标，失败时保留旧归档并清理临时目录。网络、映射、UUID 或符号校验失败会阻止发布。dSYM 和 source map 必须匹配实际发布的同一次构建；应用运行时不自动加载这些外部映射。
