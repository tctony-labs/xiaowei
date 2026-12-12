# macOS 发布与更新源

[打包与更新总览](macos-packaging-and-updates.md) · [发布流程](../../.agent/skills/release-desktop-app/SKILL.md) · [签名与公证](macos-signing.md) · [客户端更新行为](macos-updates.md)

## 更新源与更新说明

### 签名与下载契约

Sparkle Ed25519 密钥和 Apple 代码签名证书相互独立。正式应用的 `Info.plist` 携带长期 `SUPublicEDKey`，同时要求签名 feed 和更新包。固定 feed 为 `https://github.com/tctony-labs/xiaowei/releases/latest/download/appcast.xml`，ZIP URL 指向对应 tag 的 Release 附件；正式 Release 设为 latest 后更新源生效，草稿和 prerelease 不进入这条稳定 feed。

`scripts/release/generate-appcast.mjs` 校验 tag 与当前应用版本，借助 `delta-baselines.mjs` 和 GitHub CLI 分页读取 Release 列表，按数值版本选择最近 3 个较旧稳定版本；排除草稿、prerelease、当前版和更高版本。每个基线只下载对应的 arm64 更新 ZIP 与 `appcast.xml`，用当前构建公钥验证历史 feed 和 ZIP 的签名、长度、版本与下载地址，再交给生成器。候选版本缺少 ZIP 或 feed 时记录并跳过，不以更旧版本补足；没有历史基线时生成完整更新。API、下载或验签失败会阻止发布。

官方 `generate_appcast` 接收新版 ZIP 和已验证的基线 ZIP，设置 `--maximum-versions 1 --maximum-deltas 3`，私钥通过 stdin 传入，不隐式读取个人 Keychain。生成器自动决定补丁格式及是否值得生成；实际补丁数可能少于 3。生成后执行官方 `sign_update --verify`，并通过构建公钥验证 feed、完整 ZIP 和每个 delta 的 Ed25519 签名、长度、版本、下载地址及来源版本。全部通过后将补丁和 feed 移出临时目录，日志记录基线、实际补丁数及补丁相对完整 ZIP 的体积。

已验证的正式 0.1.3、0.1.4、0.1.5 更新包仍带有二进制资源的代码签名扩展属性，不能作为 delta 基线。历史原始包保持不变，由官方工具报告不兼容并跳过，用户继续取得完整 ZIP。首个使用修正后签名方式的版本也需完整更新；其后发布才能开始为该版本生成 delta，并逐步让最近 3 个稳定版本都具备增量更新能力。

### 单一更新说明来源

`desktop/release-notes/<version>.md` 同时作为 GitHub Release 正文与 Sparkle 更新弹窗内容。`scripts/release/release-notes.mjs` 校验稳定版本、文件存在、首行 `# XiaoWei <version>` 和非空正文；只有标题、空章节或注释会被拒绝。

CI 在构建前校验说明，发布时使用 `gh release create --notes-file`，不再使用 `--generate-notes`。appcast 生成器将同一份 Markdown 放入与 ZIP 同名的临时 `.md`，通过 Sparkle 的 `--embed-release-notes` 生成带 Markdown 格式的 `description`，正文与 feed 一起签名，无须额外托管说明文件或增加 Markdown 转换依赖。

`fullReleaseNotesLink` 指向 `https://github.com/tctony-labs/xiaowei/releases`，供“已是最新版本”提示的版本历史入口使用。它与更新弹窗的 `description` 职责不同，不用单版本详情页代替历史列表。

## CI 发布实现

[macOS release workflow](../../.github/workflows/macos-release.yml) 支持推送 `v*` tag 或手动传入已有 tag，在 macOS runner 检出该 tag。发布任务串行执行，不取消先前发布；源码、应用版本和 tag 必须一致。

流水线依次校验说明和发布配置、安装 locked 依赖、构建一次两个生产 release addon，再由 `test-prebuilt.mjs` 执行工作区检查、tooling、Gateway、原生包和 desktop 测试。desktop 测试生成的 JS 构建输出与生产 addon 供后续打包复用。

发布和 develop 测试流水线使用相同 key 恢复 pnpm、Go 和 Cargo 缓存；Rust 编译前恢复未变输入的时间戳，测试通过后记录新快照。tag 运行可以读取默认分支 develop 的缓存，仍需编译其中缺少的 release profile 产物；跨 tag 缓存范围、输入及收益验证见 [CI 构建缓存](../../scripts/ci/README.md)。分发应用、签名和公证产物继续由本次构建生成。

测试 fixture 在独立的 `target/rust-napi-tests/rust` 和 `target/rust-napi-tests/agent` 构建，成功后才给消费测试设置 `XIAOWEI_TEST_NAPI_PREPARED=1`。fixture 使用 debug profile，不进入发布包。测试前后生产 `.node` 的 SHA-256 必须不变；测试失败、生产文件缺失或变化均阻止打包。普通 test workflow 保持原有 debug 构建和 fixture 流程。

打包阶段以 `packageMac({ signed: true, build: false, stage })` 拆成独立的 `app`、`dmg`、`notarize`、`zip` step，复用同一产物，不重复编译。随后使用 `GH_TOKEN` 读取历史基线，生成并验证 delta 与 appcast，将实际生成的补丁一并上传 Actions artifact 和 GitHub Release，直接创建稳定 Release 并设为 latest。没有 delta 时仍可发布完整更新。任一前置阶段失败都不继续发布；没有人工草稿转正式阶段。

### CI 配置

Apple 配置来自 tctony-labs org，Sparkle 私钥单独保存在 xiaowei 仓库。证书由 electron-builder 导入构建临时 Keychain，密码和私钥仅注入需要它们的步骤，不自动创建或替换长期密钥。

| 配置类型 | 配置名称 | 脚本环境变量与用途 |
| --- | --- | --- |
| Variable | `APPLE_ID` | `APPLE_ID`：公证 Apple ID |
| Variable | `APPLE_TEAM_ID` | `APPLE_TEAM_ID`：Developer Team ID |
| Variable | `MACOS_APPLICATION_CERT_NAME` | `CSC_NAME`：完整 Developer ID Application 证书名 |
| Secret | `MACOS_APPLICATION_CERT_P12` | `CSC_LINK`：含证书及私钥的 Base64 `.p12` |
| Secret | `MACOS_APPLICATION_CERT_P12_PASS` | `CSC_KEY_PASSWORD`：证书密码 |
| Secret | `APPLE_ID_PASS` | `APPLE_APP_SPECIFIC_PASSWORD`：app-specific password |
| Repository Secret | `SPARKLE_PRIVATE_KEY` | `SPARKLE_ED_PRIVATE_KEY`：32 字节 seed 或兼容的 96 字节导出，支持省略 Base64 padding |

CI 推导 `SPARKLE_ED_PUBLIC_KEY` 并验证公私钥配对，只把公钥传入后续打包环境，无须单独配置 org 公钥变量。签名证书名必须是完整的 Developer ID Application 身份且与十位 Team ID 一致；builder 不回退到开发证书。
