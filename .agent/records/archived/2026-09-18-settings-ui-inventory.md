# 设置窗口 UI 清单与 Storybook 范围

## Why

用户要求先盘点旧版设置窗口，确认除扩展外的页面和弹窗，再用独立预览核对交互，随后分批接入产品。

## What

2026-09-23 将产品接入分为通用／快捷键／剪贴板／关于和模型／智能体／对话归档两部分。账号与云连接、快速对话、图片内容提取及自动更新当时暂缓，部分能力后来随独立事项交付。下表是旧版源码清单，保留用于对照，实际交付范围见 [Outcome](#outcome)。

参考仓库：`~/Develop/XiaoWei/workspace/src/xiaowei-next`。入口为 `xiaowei/src/pages/SettingsPage.tsx`，下表源码均相对该仓库的 `xiaowei/src/components/settings/`。

| 编号 | 页面／区域 | 旧版 UI 内容 | Storybook 重点状态与交互 | 源码 |
| --- | --- | --- | --- | --- |
| 0 | 窗口框架 | 左侧 207px 导航、8 个页签、固定页标题、内容区滚动、顶部 32px 拖拽区、初始化加载、设置项定位高亮 | 明暗主题、页签切换、长内容滚动、跳转定位高亮；原生拖拽另行验收 | `SettingsLayout.tsx`、`SettingsTabLayout.tsx`、`SettingsAnchor.tsx` |
| 1 | 通用 | 账号卡片；主题（跟随系统／浅色／深色）；开机自启动；全局搜索包含浏览器书签 | 未登录、等待扫码、登录失败；头像／昵称／UIN 复制／退出；未连接、连接中、已连接、登录失效；开关与主题选择 | `GeneralTab.tsx`、`AccountSection.tsx` |
| 2 | 快捷键 | 全局搜索、快速对话、剪贴板 | 已设置、未设置、录制按键、清除、Esc 取消；重复快捷键转移行为 | `ShortcutTab.tsx`、`ShortcutSettingsCard.tsx`，以及 `../ShortcutInput.tsx` |
| 3 | 剪贴板 | 启用记录、自动粘贴、图片内容提取、保留期限（1／7／15／30 天／永久）、已用空间与刷新 | 开关；图片提取已启用／跳转模型页；空间计算中；清理中／完成／失败重试 | `ClipboardTab.tsx` |
| 4a | 模型：默认选择 | 默认模型、小文本任务模型、默认思考模式、图片生成模型 | 无可用模型、已配置模型；思考强度关闭／较小／中等／较大／极大；图片模型验证中／成功／失败 | `LlmTab.tsx`、`DefaultModelSection.tsx` |
| 4b | 模型：提供商 | 提供商列表与选择；添加／修改／删除 | 提供方下拉（首项自定义）、固定／可编辑地址及协议、获取模型列表、默认模型、接口上下文上限与手动覆盖；获取中、空列表、失败重试、保存及删除确认 | `ApiKeySection.tsx`、`ApiKeyModal.tsx`、`ContextWindowField.tsx` |
| 4c | 模型：本地模型 | 启用开关、当前模型、切换弹窗、磁盘占用、打开模型目录 | 关闭／展开；未下载、下载进度、校验中、解压中、已就绪、失败；模型选择 | `LocalModelSection.tsx`、`BaseModelPickerModal.tsx`、`BaseModelRow.tsx`、`ModelStateBadge.tsx` |
| 5 | 智能体 | 单轮工具调用上限（30／50／100／300）；网络搜索源 Bing／Tavily／Brave／Serper；Key 配置和测试 | 未配置 Key、配置／修改／删除 Key 弹窗、删除确认、测试中／成功／失败、设置项高亮 | `AgentTab.tsx`、`WebSearchSection.tsx`、`WebSearchApiKeyModal.tsx` |
| 6a | 扩展：列表与详情 | 生成／新建／导入入口；列表图标和状态；详情返回、调试、本地发布、目录与解释器、触发配置、环境变量、发布管理、开发者信息 | 加载、空列表、错误、无效／已发布／调试中；详情切换、目录丢失、配置错误、禁用动作 | `ExtensionsTab.tsx` |
| 6b | 扩展：弹窗 | 新建、导入、删除 | Script／UI 类型；Bash／AppleScript／Python／JavaScript；图标选择与生成、名称简介、解释器、开发目录、开发者信息；导入确认；删除时可选同时删除源码 | `ExtensionsTab.tsx` |
| 7 | 对话归档 | 不活跃对话归档期限（1／3／7／15 天）；清理期限（关闭／1／3／6 个月／1 年）；归档列表、标题／工作区搜索、恢复、永久删除 | 加载、空列表、无匹配、列表、恢复操作、永久删除确认 | `ArchiveTab.tsx`、`ArchivedSessionList.tsx`、`ArchivedSessionRow.tsx` |
| 8 | 关于 | Logo、应用名、版本、检查更新（开发态隐藏）、版权 | 版本有／无、开发／正式显示差异、明暗主题 | `AboutTab.tsx` |

## How

产品和预览复用展示组件。预览用内存数据模拟回调，产品通过领域服务读取和保存。真实窗口使用原生标题栏，预览中的窗口按钮只模拟外观。交互检查从 Storybook 迁入相邻组件测试，预览按需使用。开发约定见 [Renderer UI](../../../desktop/src/renderer/README.md)。

设置窗口的显示器选择、复用与保存失败处理见[窗口管理](../../../desktop/docs/window-management.md#设置窗口)。各功能说明分别维护在[账号](../../../desktop/docs/account.md#设置交互)、[快捷键](../../../docs/shortcuts.md)、[剪贴板](../../../docs/clipboard.md)、[模型配置](../../../docs/llm-provider.md#settings-模型配置与持久化)、[智能体与会话归档](../../../desktop/docs/chat-ui.md)和[客户端更新](../../../desktop/docs/macos-updates.md)。

模型配置采用独立文件和稳定模型引用，放弃最初统一放入 Storage 的草案。对话归档策略和维护由 Agent 管理，设置页只提供操作入口。剪贴板“清理全部”沿用普通记录的保护条件。旧库离线导入单独处理，设置页不提供迁移入口。

## Outcome

2026-12-12 按用户要求归档。范围收窄为旧版 UI 盘点、七页预览和已交付的产品接入。两份实施计划已清理。旧版清单中未采用的设计、独立能力和未逐项实测的边界列在下方。

### 设置窗口与预览

2026-10-25 的 `cd7bd58` 误删了整套 Storybook；用户随后澄清只要求删除当次新增预览，并要求恢复原有内容。本次恢复删除前已有的 14 个场景文件及配套工具链，pnpm 校验并同步原有锁文件；产品 UI、业务修复与归档结果保持有效。设置与 Quick Chat 的内存 adapter 由 Storybook 和组件测试共用。当前通用流程见上述 Renderer 说明，原有产品验收范围不因此自动完成。

恢复的 14 个场景文件、4 个配置文件及锁文件与 `cd7bd58^` 一致，静态索引包含 98 个场景。`just check`、22 个文件中的 148 项 renderer 测试、桌面源码解析／构建回归、10 项日志测试和 Storybook 静态构建通过。通过 `just storybook` 在现有 Chrome 验证管理页、800 × 600 设置深色主题和 Quick Chat 预览，`Clipboard/Page/NewItemSelection` 交互脚本显示 PASS。首次依赖预优化期间曾出现搜索模拟输入未生效，预览稳定后在独立及嵌入视图复跑通过，未修改原场景。

已交付设置共享框架、七个页面及对应模拟预览，Storybook 按关键展示场景组织，交互回归在同目录组件测试中维护。明暗主题、800 × 600 预览、窗口居中及静态标题栏按钮已验证；产品使用 macOS 原生标题栏，预览不执行系统操作。不宣称完成旧版运行画面的逐像素核对。

### 产品接入与验收

- 通用、快捷键、剪贴板和关于已接入真实设置窗口。早期 Electron 验收核对了原生标题栏和四页导航。快速对话快捷键随后接入录制、清除和重复绑定转移。账号登录、云连接、Sparkle 更新后来分别由对应模块接入。
- 远程模型通过[用户验收](2026-09-24-llm-provider.md#outcome)。对话归档已支持搜索、分页、单条恢复、删除和自动维护。智能体页已接入搜索源及 Key 管理，Bing 和 Tavily 有真实请求证据，Brave 和 Serper 仅验证协议。详见 [Agent 验收记录](2026-09-28-agent-chat/implementation-results.md)。
- 按用户决定取消单轮工具调用次数限制，移除预览中的次数选择器。新建和继续的 Run 同时取消关联的对话生成次数限制。旧历史按记录值校验，运行规则见 [Agent 工具执行](../../../crates/xw-agent/README.md#系统上下文与工具执行)。
- 归档前复现了第 51 次工具调用导致 Run 失败。修改后，第 51 次写文件成功，第 52 次模型生成完成最终回复，历史回读保留 51 次工具调用。通过新构建的 Agent napi、Gateway、worker 和本地模拟模型验证了连续 51 次调用，以及第 26 次调用后压缩上下文再继续的路径。Rust 回归、设置与剪贴板组件测试、窗口与系统服务测试、Agent 原生联调和 `just check` 通过。

### 验收边界与后续

- 签名安装包的开机登录项、系统快捷键与 Chrome 书签开关、真实自动粘贴、窗口重开与跨显示器定位没有完整的逐项人工验收记录。相关系统行为留待独立复验，模拟窗口测试只覆盖控制逻辑。
- 本地模型管理和图片生成配置尚未交付，后续随对应能力独立评估。扩展原本就不在范围内。剪贴板采用[本机后台 OCR](2026-10-25-clipboard-image-understanding.md)，未沿用旧版模型开关。
