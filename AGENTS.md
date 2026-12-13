# XiaoWei

## Documentation

- 放置：同一内容只维护一处，通过链接串联。长期文档按 package 边界放置：跨 package 的架构和完整功能说明放根 [`docs/`](docs/)；包内部的实现和使用说明放对应包目录。包 README 说明用途、准备与运行入口，详细内容放包内 `docs/`。
- 授权：根 [`docs/`](docs/) 仅在用户明确要求，或询问并获得用户授权后，才能新增、修改、移动或删除。
- 根 README：根 [`README.md`](README.md) 由用户维护。新增、移动或删除文档时不要在其中增删或改写链接，仅在用户明确要求时修改。
- 依据：实际架构和行为以当前代码为准。发现文档与代码不一致时，按上述规则进行更新。

## Development Records

- 默认：明确目标和验证方式后直接执行；涉及多个步骤、多个文件或常规测试，无需因此创建 record 或 Plan，也不要求先选择或宣告开发路径。需要时用几句话说明步骤即可，本约定不要求进入计划模式；用户已指定执行或跟踪方式时遵循用户选择。
- 存放：事项的 why、what、how、进展和结果按需维护在 `.agent/records/`；当前状态和事实按需维护在 `docs/`；确需落盘的临时实施步骤维护在 `.agent/plans/`。
- record：需要长期保留理由、取舍或跟踪整体事项时，先读取 [`.agent/records/README.md`](.agent/records/README.md)。新建 record 前，须说明拟记录的事项和创建理由并获得用户确认；用户已明确要求创建该 record 时无需重复确认。已有 record 的维护和状态迁移也遵循该 README。
- Plan：仅在用户明确要求落盘计划，或跨会话恢复、交接、关键阶段依赖等信息无法靠现有对话或 record 可靠跟踪时，先读取 [`.agent/plans/README.md`](.agent/plans/README.md) 再创建。简短步骤说明或 Agent 临时任务列表不要求落盘。
- 独立判断：record 不要求配套 Plan，实施步骤可在其 `Current work` 中跟踪。Plan 也不要求 record，不为创建 Plan 或回填结果而擅自新建 record。
- Plan 维护：有关联 record 时，只有正在实施的 active 事项可以拥有 Plan，不要求每个切片都创建；每份 Plan 完成后回填持久信息或报告结果，并删除 Plan 和空目录。
- 文档：无论是否使用 record 或 Plan，都可按需在实施过程中及完成后逐步更新长期文档，不必等到事项归档；修改仍遵循上述 Documentation 授权规则。
- 完成：有关联 record 时，事项实施完成或离开 active 时，必须回填 Outcome，更新相关的当前状态文档，并删除对应 Plan（如有）。
- 归档：事项范围已完成并验证，且不再有基于原事项的重大改动时，应向用户提议沉淀长期说明并归档。归档须由用户明确发起或确认，未获确认时保留在 active。成果仍在生效不妨碍完成归档。
- 归档后：record 冻结，长期文档持续更新。

## Coding Agent Skills

仓库开发与排障流程位于 `.agent/skills/`，约定见 [`.agent/skills/README.md`](.agent/skills/README.md)。命中对应任务时，先完整读取该 `SKILL.md`。

- [manage-dev-instances](.agent/skills/manage-dev-instances/SKILL.md)：检查或重启 Electron 桌面端、Go Server、Rust Agent 和 iOS／Android 开发实例，查询日志、启动 App 或确认移动端热更新时使用。
- [test-isolated-app](.agent/skills/test-isolated-app/SKILL.md)：开发中需要隔离 macOS 桌面 App 的运行数据、按 tag 打包验收或重置指定 tag 的运行数据时使用。Agent 可自行启动和测试隔离包。
- [inspect-running-app](.agent/skills/inspect-running-app/SKILL.md)：通过配套 CLI 和本地 socket 检查工作区或 macOS App 实例的窗口、焦点、Dock、模式和快捷键，或执行任务授权的显示／收起；隐藏窗口也可查询。
- [maintain-gateway-contract](.agent/skills/maintain-gateway-contract/SKILL.md)：修改业务 proto service／消息、Rust 模块依赖的 service、Gateway handler 或 typed client 调用时使用；覆盖生成、接入和验证。
- [maintain-agent-session](.agent/skills/maintain-agent-session/SKILL.md)：用户要求查看或清理 Agent 会话数据时使用；`Workflow Inpsect` 按 session ID 定位 SQLite／JSONL 数据，`Workflow Clean` 离线清理会话历史。
- [release-desktop-app](.agent/skills/release-desktop-app/SKILL.md)：准备或发布桌面 App 时使用；处理代码、版本与更新说明，合回 develop，确认发布范围后推送分支与 tag，触发 CI。
- [depoly-server](.agent/skills/depoly-server/SKILL.md)：用户明确要求部署服务器时使用；手动触发 server 镜像构建，关联本次产物并执行配置预检查、生产部署和上线验收。

## 运行实例

- 需要冷启动开发版桌面 App 时，Agent 先向用户说明目标工作区、启动命令和对现有实例的影响，获得明确授权后才可执行 `just start`。
- 主工作区和项目 `worktrees/` 下的常驻工作区，在对应的 cmux 工作区中新建终端 tab 启动桌面 App，检查、日志和重启优先使用该 console。临时工作区的桌面 App 由 Agent 管理后台进程，使用配套 CLI、进程信息和自己的终端会话检查、读日志及重启，不操作 cmux。具体步骤见 [manage-dev-instances](.agent/skills/manage-dev-instances/SKILL.md)。
- `just start` 使用全局 `~/.xiaowei/.dev.pid`，会停止其中记录的旧开发实例及其子进程，再启动当前工作区；可能影响其他工作区，与旧 `xiaowei-next` 共用此 PID 文件。
- 本地 Go Server 和 Rust Agent 由用户在目标工作区的交互终端自行执行 `just server` 启动。保留该终端的 TTY，用于确认 HTTP 端口接管、按 `r` 重启 Go 或按 `a` 重启 Rust Agent。退出服务端不会停止共享 PostgreSQL，数据库通过 `just db start|stop|restart|status` 独立管理。具体行为见 [服务端本地开发](server/README.md#本地开发)。
- 重启前先检查活进程，通过进程命令中的绝对路径、cwd 和父子进程关系确认 Electron 与开发监听进程属于当前工作区。不能只凭 `.rs`、PID 文件、端口或应用名称判断实例存活及归属。
- 只有确认当前工作区有运行实例后，Agent 才能执行 `just rs`；它只 touch `desktop/.rs`，由该工作区 nodemon 依次构建所有 napi 包、main/preload 并重启；构建失败不启动 Electron。

## 工作区及模块

- 创建或修改 `contracts/proto/xiaowei/` 下的业务契约前，先完整读取并遵循 [业务契约的创建与维护](contracts/proto/xiaowei/README.md)。
- 修改 Rust 模块、napi 接口或相关依赖与构建配置前，先完整读取并遵循 [Rust 原生模块开发](crates/README.md)。调整模块边界或接入方式时同步更新该 README。
- 新增或修改 `desktop/src/main/` 下的代码前，先完整读取 [main 模块组织](desktop/src/main/README.md)，遵循其中的目录职责、service 边界和 Gateway 调用规则。调整模块边界时同步更新该 README。
- 新增或修改 renderer UI、样式、状态展示及交互前，先完整读取并遵循 [Renderer UI 开发](desktop/src/renderer/README.md)。调整通用开发与验收约定时同步更新该 README。
- 新增或修改 `server/` 下的代码、配置或部署文件前，先完整读取并遵循 [服务端开发](server/README.md)。
- 新增或修改客户端与服务器之间的接口前，先完整读取并遵循 [xwapi 服务器调用](docs/xwapi.md)，按其中的契约声明、HTTP／WebSocket 路由、登录态与传输约定实现。
- 新增或调整工作区包、依赖、包入口，或修改构建与测试中的源码加载方式前，先完整读取并遵循 [包和依赖管理](docs/package-management.md)。

其他或更详细的目录结构、模块关系与工具链组织见 [工作区详情](docs/workspace.md)。

## 手写代码的排版与可读性

- 手写源码、协议定义、配置和测试脚本以清晰易读、便于 diff 为优先，不为减少行数压缩声明、语句或空白。Agent 编写的代码同样属于手写代码，不属于生成器产物。
- 独立声明、函数和不同逻辑阶段之间保留适当空行；不要把多条独立语句挤在一行。脚本中作为字符串执行的代码也遵循相同要求。
- Proto 使用 2 空格缩进，每个字段、枚举值和 RPC 声明各占一行；`syntax`、`package`、import 组及各 message／enum／service 之间留空行。空消息可以写成 `message Empty {}`。
- 经常追加项目的配置列表（如 Cargo workspace `members`）采用多行形式，每项一行，避免新增一项改动整行。
- 格式化／lint 通过不代表可读性合格。交付前检查本次修改的手写代码，补齐工具不会自动处理的逻辑分段和排版；不顺带格式化无关代码。
- 生成器产物不纳入人工排版检查，不为美化排版直接修改产物；源定义变化后通过既有生成流程同步，保留生成一致性检查。

## 其他事项

- 汇报前先判断检查结果是否影响本次需求、改动或验收结论，不机械复述测试摘要和日志。
- 与本次改动无关、按设计默认跳过且不影响验收的用例，直接遵循既有跳过规则，不在进展或完成汇报中特意提及，也不列为本次验证缺口。
- 与本次改动相关的失败、未执行检查、验收证据不足，以及实际阻塞必要验证或交付的问题，必须如实说明原因和具体影响。汇报筛选不减少必要检查。
