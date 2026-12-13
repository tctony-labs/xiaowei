# Go 服务端

独立 Go HTTP 服务，使用 PostgreSQL 持久化。目前提供运行配置、启动迁移、用户存储、邮箱密码登录、首次管理员初始化、设备会话、健康检查、认证 WebSocket 和可选的[单会话对话服务](agent/README.md)；邮箱注册与找回密码尚未实现。Go 版本见 [go.mod](go.mod)，当前实现见下列模块文档，未完成范围由 [server-development](../.agent/records/active/2026-10-11-server-development.md) 跟进；历史取舍与验收见 [用户与登录归档](../.agent/records/archived/2026-09-25-user-authentication.md)。

## 模块索引

| 目录 | 职责 |
| --- | --- |
| `cmd/server/` | 进程入口、模块装配与启动退出 |
| `cmd/healthcheck/` | 容器内 readiness 探针，检查 HTTP 状态与业务 code |
| `internal/config/` | 配置读取与校验 |
| `internal/db/` | PostgreSQL 连接、迁移及用户、身份与会话存储 |
| [`agent/`](agent/README.md) | Rust Agent 独立进程，主动连接 Go |
| `internal/assistant/` | 监听私有 Unix socket，管理 Agent 连接和会话归属 |
| `internal/llm/` | 仅向 Agent 提供模型能力 |
| `internal/auth/` | 密码校验、随机登录凭据与设备会话规则 |
| `internal/httpapi/` | 共享 API 注册、HTTP／认证 WS 接入、限流与健康检查 |
| `internal/httpapi/ws/` | WebSocket 接口协议、请求执行、服务端通知及响应流 |
| `internal/scheduler/` | 后台定时任务、执行超时与退出取消 |
| `config/` | YAML、`.env` 及模板 |
| `deploy/` | Dockerfile、独立生产 Compose、部署模板与隔离容器验收 |

## 文档

文档按配置准备、通用接入规则、业务功能、部署交付的顺序排列；通用规则在前，具体业务在后。

- [配置模板](config/server.example.yaml)
- [环境变量模板](config/.env.example)
- [配置、存储与迁移](docs/persistence.md)
- [HTTP 接口](docs/http.md)
- [限流设计](docs/rate-limiting.md)
- [WebSocket 接入](docs/websocket.md)
- [认证与会话](docs/authentication.md)
- [部署交付](docs/deployment.md)

生产使用 CI 发布的 GHCR 镜像和部署包，不需要服务器持有源码。生产 Compose 与本地开发依赖清单独立；发布、HTTPS、初始化、升级与备份恢复步骤统一维护在部署文档。

## 本地开发

安装 Node.js（版本要求见根目录 [package.json](../package.json)）、Go、Rust（含 Cargo）、just 和 Docker。日常在 Docker 中运行 PostgreSQL，在本机运行 Go 和 Rust Agent；以下命令在仓库根目录执行。

在目标工作区的交互终端中运行以下命令。保留该终端的 TTY，用于确认端口接管和独立重启服务。

```sh
just server
```

`just server` 依次检查配置、检查 HTTP 端口并处理接管确认、确保共享 PostgreSQL 就绪，再并行编译 Go server 和 Rust Agent。Go 编译成功后立即启动。Rust Agent 编译成功并且 Go 已创建本次 Gateway 的 Unix socket 后，启动器才运行 Agent。等待 socket 最长 65 秒。Go 首次编译或启动失败时，按 `r` 重试，成功后会直接启动已编译好的 Agent。端口接管回答 `no` 时不会操作数据库。Go 默认监听 `127.0.0.1:10001`，连接 Docker 数据库的 `127.0.0.1:5432`。

每次启动在 `/tmp/xw-server-<随机串>/agent.sock` 创建专用 Unix socket。父目录权限为 `0700`。启动器打印路径并分别通过 `XIAOWEI_SERVER__AGENT_SOCKET` 和 `XIAOWEI_AGENT_SOCKET` 传给 Go 和 Rust，覆盖本地配置的 socket 路径。Go 监听，Rust 主动连接。看到 `Agent connected to Go server` 表示握手成功。未设置 [`llm`](agent/README.md#模型配置) 时使用测试模型。

单独重启任一服务会复用路径并重新连接，当前内存对话随连接断开而清空。编译失败保留原进程，可以按同一个键重试。Ctrl+C 或关闭终端会停止两个进程并清理临时目录。

运行终端支持直接按键，无需回车：

| 按键 | 行为 |
| --- | --- |
| `r` | 重新编译并重启 Go server，保留 Rust Agent |
| `a` | 重新编译并重启 Rust Agent，保留 Go server |
| `h` | 显示帮助 |
| `Ctrl+C` | 退出 Go server、Rust Agent 和控制脚本，保留共享 PostgreSQL 运行 |

首次运行时，[启动脚本](../scripts/dev/server-config.mjs) 会从模板补齐 `server/config/server.yaml` 和同目录的 `.env`，新文件权限为 `0600`，保留已有文件。Go 读取这两份配置，详见[配置加载及旧变量迁移](docs/persistence.md#配置加载)。可在 YAML 填写[模型配置](agent/README.md#模型配置)和[所有账号共享的 MCP 服务](agent/README.md#共享-mcp)。首次登录见[管理员初始化](docs/authentication.md#首次管理员初始化)。

首次启动时，开发脚本 `scripts/dev/server.mjs` 在运行 Go 前检查配置中的监听地址能否绑定；配置优先级为默认值 < YAML < `.env` < 外部进程环境变量。地址被占用时调用本机 `lsof`／`ps` 报告监听地址、PID、父进程和 cwd，并在终端询问是否终止已展示的监听进程：输入 `yes`／`y` 后发送 SIGTERM，确认端口释放后继续本次启动；输入 `no`、直接回车或结束输入则退出。确认后会重新核对进程身份；信息不足、终止失败或端口五秒内未释放时停止，不自动强杀。非交互终端不终止占用者。`r` 不执行预检；预检释放端口后仍可能发生竞争，最终以 Go 的实际监听结果为准。

接管只向确认过的监听进程发送信号。如果旧实例也使用本版启动脚本，Go 正常退出或被 SIGTERM 终止时，旧脚本会停止自己的 Rust Agent、清理临时目录并退出，保留共享数据库。脚本内部按 `r` 重启不触发这项清理。Go 异常崩溃时，交互终端仍可按 `r` 重试。

需要单独管理共享 PostgreSQL 时，可使用以下命令。日常启动无需提前运行 `just db start`。

```sh
just db start
just db stop
just db restart
just db status
```

`start` 创建或启动数据库并等待就绪；`stop` 停止数据库，保留容器与数据卷；`restart` 先停止再启动；`status` 只查询容器状态、健康状态和端口。停止或重启会影响所有工作区的数据库连接。

[数据库脚本](../scripts/dev/pgsql.mjs) 直接使用 Docker CLI，不读取应用配置。各工作区共用容器 `xiaowei-dev-db-1` 和卷 `xiaowei-dev_postgres_data`，沿用原有数据。首次创建使用 PostgreSQL 17.9，库名和用户均为 `xiaowei`，本地密码为 `password`，与 YAML 模板一致。已有数据库沿用原账号，修改 Go 配置只改变连接参数。停止和重启会影响所有工作区的连接。

## 配置与健康检查

主配置模板见 [server.example.yaml](config/server.example.yaml)，可选 env 覆盖见 [.env.example](config/.env.example)。优先级为默认值 < YAML < 同目录 `.env` < 外部进程 env。密码含 `$` 或 `#` 时用单引号包裹。真实配置不提交到 Git。

`just server` 默认读取 `server/config/server.yaml` 及同目录的 `.env`。其他 YAML 路径可在 `server/` 中指定，程序同样读取它旁边的可选 `.env`：

```sh
go run ./cmd/server --config /path/to/server.yaml
```

仅检查配置、不连接数据库或启动 HTTP：

```sh
go run ./cmd/server --config /path/to/server.yaml --check-config
```

检查复用正常启动的配置加载与静态校验，成功退出 0，失败返回非零且不输出配置秘密；数据库连通性和迁移仍由启动验收覆盖。

服务完成数据库连接、迁移及按需管理员初始化后才监听 HTTP，失败则退出。迁移使用 UTC 时间戳版本；其他分支已执行的迁移会保留并提示，不阻止启动。迁移约定见 [数据库迁移](docs/persistence.md#数据库迁移)。另开终端检查：

```sh
curl -f -X POST -H 'Content-Type: application/json' -d '{}' \
  http://127.0.0.1:10001/api/Health/Check
curl -f -X POST -H 'Content-Type: application/json' -d '{}' \
  http://127.0.0.1:10001/api/Health/Ready
```

检查响应中的 `code = 0`，不能仅凭 HTTP 200 或 curl 退出状态判断就绪。语义见 [HTTP 接口](docs/http.md#健康检查)。

## 测试与构建

测试与实现并排放置。

仓库根目录的 `just test` 包含 Go 与 Rust 联调测试。测试自行启动临时 Agent，结束后退出，无需先运行 `just server`。设置下述 `XIAOWEI_TEST_DATABASE_URL` 后，同一命令还会通过真实登录和 WebSocket 运行[对话集成测试](cmd/server/assistant_integration_test.go)。

在 `server/` 中执行：

```sh
go test ./...
go test -race ./...
go vet ./...
CGO_ENABLED=0 go build -trimpath -o bin/xiaowei-server ./cmd/server
```

数据库和认证集成测试需设置 `XIAOWEI_TEST_DATABASE_URL`，使用具有建库权限的专用测试连接。测试只操作自身创建的隔离数据库；认证测试通过真实 TCP HTTP 验证登录、刷新、退出及服务重启。未设置该变量时明确跳过，不能视为完整存储或认证验收。

开发启动脚本的测试在仓库根目录执行：

```sh
node --test scripts/dev/server.test.mjs scripts/dev/pgsql.test.mjs
```

生产容器验收另需 Docker Compose v2，在仓库根目录执行，仅使用自己创建的隔离 Compose 项目和临时数据目录：

```sh
docker build -f server/deploy/Dockerfile -t xiaowei-server:delivery-test .
docker build -f server/agent/Dockerfile -t xiaowei-server-agent:delivery-test .
XIAOWEI_DEPLOY_TEST_IMAGE=xiaowei-server:delivery-test \
  XIAOWEI_DEPLOY_TEST_AGENT_IMAGE=xiaowei-server-agent:delivery-test \
  node server/deploy/verify.mjs
```

本地按 Docker 宿主架构构建。默认使用隔离的流式模型服务，首轮收到文本后单独替换 Agent，检查上游请求取消、旧订阅明确中断、原 WebSocket 的账号访问和新对话，并核对没有重放。还会强制终止 Go，验证原 Agent 重连。如需对真实模型执行两次请求，在上述验收命令中设置 `XIAOWEI_TEST_LLM_CONFIG`，指向包含 `llm` 的 YAML。需安装工作区 JS 依赖并提供对应的密钥环境变量或 `api_key`，调用可能产生费用。测试仅把模型配置写入临时私有目录，备份测试前移除。

验收还覆盖无数据库配置预检查、检查失败保留旧服务、管理员初始化、真实认证 HTTP、重建保留会话、数据库故障 readiness、单份备份、备份失败恢复旧服务、重试保护和数据库恢复。服务端发布仅面向 linux/amd64：手动触发 CI，执行该验收和真实 PostgreSQL race 测试，通过后发布 GHCR 镜像。实际发布与线上验收需由用户发起部署，具体步骤见部署文档。
