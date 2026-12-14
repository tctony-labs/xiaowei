# 部署交付

上海生产环境为 `https://xiaowei.tctony.com`。只部署本次 CI 验收通过的 `linux/amd64` 镜像。单实例原地升级时，重建 Go 会短暂停机，Go 与 Agent 断开会中断回答并清空内存对话。

- **日常发布**：[选择版本](#发布链路) → [核对镜像](#镜像拉取与版本核对) → [常规升级](#常规升级)或[单独更新 Agent](#单独更新-agent) → [验收](#日常检查)。
- **其他操作**：[同版本重新部署](#同版本重新部署) · [仅更新配置](#仅更新配置) · [首次部署](#首次部署) · [备份与恢复](#备份与恢复)。

## 发布链路

首次部署或发布新镜像时，按 [depoly-server](../../.agent/skills/depoly-server/SKILL.md) 手动触发 [Server image](../../.github/workflows/server-image.yml)。默认将远端 `develop` 解析为完整 SHA，作为 `source_ref`。用本次 run ID 和源码 SHA 定位产物，workflow 的 `headSha` 只标识工作流版本。

| `component` | 构建范围 | `peer_digest` |
| --- | --- | --- |
| `both` | 两端一起发布或首次引入 Agent | 留空 |
| `server` | 只更新 Go | 线上 Rust 镜像的完整 `sha256:…` |
| `agent` | 只更新 Rust | 线上 Go 镜像的完整 `sha256:…` |

CI 在 amd64 上运行 Go 竞态检查、vet 和隔离 PostgreSQL／Compose 验收，发布通过验收的镜像到 GHCR。下载对应 run 的 `server-deployment` 产物，将 `server-deployment.tar.gz` 解压到新的 `releases/<version>/`，保留原件。包中包含模板、备份脚本和版本信息，真实配置由部署环境提供。

## 上海部署目录

在 `tctony.com` 上使用 Docker Compose v2，项目名为 `xiaowei`。以下路径相对于 `/data/xiaowei/`。

| 路径 | 用途 |
| --- | --- |
| `compose.yaml`、`release.txt` | 当前运行清单和版本。清单含数据库密码，权限 0600 |
| `compose.override.yaml` | 可选的主机专属配置，权限 0600，由部署者维护，不随 CI 包发布 |
| `config/` | 目录 0700，`server.yaml`、`.env` 各 0644，分别只读挂载到 Go 的 `/etc/xiaowei/` |
| `releases/<version>/` | 原始 CI 部署包、`image.txt`、`agent-image.txt` 和 `release.txt` |
| `data/postgres/` | 数据库持久目录，由 PostgreSQL 管理权限，不发布端口 |
| `backups/` | 最近一次升级前的 `latest.tar`（0600）及待验收标记 `upgrade-pending` |
| `logs/` | Nginx 日志，每天轮转，保留 14 份。容器日志每个服务保留 3 × 10 MiB |

Go 只向宿主机发布 `127.0.0.1:10001`，监听共享 tmpfs 中的 `/run/xiaowei/gateway.sock`。Agent 只读挂载 socket 目录，只加入 `agent_egress` 网络，不挂载 Go 配置或数据库。两端以 UID 65532 运行。

在同一 Bash 会话中执行下文命令，任一步失败即停止。先加载生产 Compose 引用的环境变量，避免额外的 `XIAOWEI_*` 或 `COMPOSE_*` 覆盖。将 `release_dir` 设为本次发布目录的绝对路径。

显式指定 `--file` 时，Compose 只加载指定的文件。预检查、启动、备份和回滚都先读取目标目录的基础清单，再按需叠加同目录的覆盖文件。覆盖文件只放主机专属设置，例如服务的环境变量和主机名映射。镜像引用由基础清单维护。

```bash
xiaowei_compose_at() {
    local root="$1"
    shift
    local files=(--file "$root/compose.yaml")
    if [ -f "$root/compose.override.yaml" ]; then
        files+=(--file "$root/compose.override.yaml")
    fi
    docker compose --project-name xiaowei --project-directory "$root" "${files[@]}" "$@"
}

xiaowei_compose() {
    xiaowei_compose_at /data/xiaowei "$@"
}
```

## 镜像拉取与版本核对

先核对原始 `release.txt` 的 `run_id`、`sha`、`component` 和两份镜像引用。新建镜像的 `server_sha` 或 `agent_sha` 应等于本次源码 SHA，复用端的 digest 和 revision 应与线上一致。

在目标机直接使用部署包中的 GHCR 官方引用（`ghcr.io`），按完整 digest 拉取两个镜像。

```sh
(
    set -eu
    for file in image.txt agent-image.txt; do
        image=$(cat "$release_dir/$file")
        case "$file:$image" in
            image.txt:ghcr.io/tctony-labs/xiaowei-server@sha256:*) ;;
            agent-image.txt:ghcr.io/tctony-labs/xiaowei-server-agent@sha256:*) ;;
            *) echo "Unexpected image reference" >&2; exit 1 ;;
        esac
        docker pull --platform linux/amd64 "$image"
        docker image inspect "$image" --format \
            '{{.Os}}/{{.Architecture}} {{index .Config.Labels "org.opencontainers.image.revision"}}'
        docker image inspect "$image" --format '{{json .RepoDigests}}'
    done
)
```

两端都须完整拉取成功。确认平台为 `linux/amd64`、revision 匹配且 `RepoDigests` 包含部署包中的引用。失败时保持旧服务运行，排查 GHCR 和下载节点后再重试。不要换源、更换 digest、使用 `latest`、从本机中转镜像或修改全局网络配置。

将 `image.txt` 和 `agent-image.txt` 的内容分别填入候选 `compose.yaml` 的 `services.server.image` 和 `services.agent.image`，原样复制部署包的 `release.txt`。首次部署直接在服务根目录准备这两个文件。

## 升级与回滚

### 常规升级

1. 进入 `/data/xiaowei/`，[检查线上状态](#日常检查)，记录容器 ID 和镜像。若有 `backups/upgrade-pending`，先处理上次验收或回滚，禁止覆盖原回滚点。
2. 在私有候选目录复制现有 `compose.yaml`、`config/` 和 `release.txt`，若有 `compose.override.yaml` 也一并复制，保留权限和用户值。对照本次模板合并差异，填写[镜像及版本信息](#镜像拉取与版本核对)。保留数据库目录、版本和身份，不从开发机复制地址或密钥。
3. 用候选 Go 镜像执行下方预检查。检查通过后运行 `bash "$release_dir/backup.sh" /data/xiaowei`。[备份](#备份与恢复)成功后旧 Go 保持停止，此时才安装候选清单、完整配置目录和版本文件。
4. 按下方顺序启动服务，逐步确认健康，失败即停止并按[回滚流程](#备份与恢复)处理。只更新 Go 时保留原 Agent，确认它自动重连。数据库容器 ID 不应变化。
5. 完成[技术检查与用户验收](#日常检查)，通过后再清除待验收标记。

**配置预检查**：`candidate_dir` 使用绝对路径。临时容器沿用上线时的挂载和环境，不发布端口、不启动依赖、不连接数据库或执行迁移。要求退出码为 0，并核对未知字段警告。失败时只修正候选配置。

```sh
xiaowei_compose_at "$candidate_dir" config --quiet
xiaowei_compose_at "$candidate_dir" run --rm --no-deps -T \
    server --check-config --config /etc/xiaowei/server.yaml
```

**备份和安装完成后**，先启动 Go，双端更新时再启动 Agent：

```sh
xiaowei_compose up --detach --no-deps --wait --wait-timeout 120 server
xiaowei_compose up --detach --no-deps --wait --wait-timeout 120 agent
```

### 同版本重新部署

仅重建已有服务或验证部署流程，且镜像内容无需更新时，沿用线上版本。无需触发 CI、重发镜像或替换升级备份。保留现有 `release.txt` 和原 CI 发布材料。

1. 完成[日常检查](#日常检查)，记录三个容器 ID。若有待验收升级，先确认上次验收或回滚结果。核对当前清单与原 CI 产物中的两个镜像引用、运行容器的镜像 ID、平台和 revision。若镜像缺失，按[原 digest 拉取](#镜像拉取与版本核对)。不一致时先查明原因。
2. 配置不变时，将 `candidate_dir` 设为 `/data/xiaowei`，执行[配置预检查](#常规升级)。确认生产环境变量和主机覆盖文件均已加载。不输出包含密钥的完整配置。
3. 确认无进行中的回答后，按[重建命令](#重建命令)仅重建指定服务。只重建 Go 时核对原 Agent 自动重连，Agent 和数据库容器 ID 不变。只重建 Agent 时核对 Go 和数据库容器 ID 不变。
4. 重新核对镜像、环境变量和[服务健康](#日常检查)。失败时保留原版本与数据，排查配置和启动日志，恢复受影响的服务。

### 仅更新配置

先保存原文件的私有副本，记录哪些文件是本次新增的。在候选目录合并变更并完成[配置预检查](#常规升级)，确认镜像和数据库不变后再安装变更文件。保留已有升级备份及验收标记。失败时恢复原文件，移走本次新增的覆盖文件，按相同顺序重建并[检查](#日常检查)。

### 重建命令

同版本重建和仅更新配置共用以下命令。只执行受影响服务对应的命令，两个服务都需要重建时先启动 Go。

```sh
xiaowei_compose up --detach --no-deps --pull never --no-build --force-recreate \
    --wait --wait-timeout 120 server
xiaowei_compose up --detach --no-deps --pull never --no-build --force-recreate \
    --wait --wait-timeout 120 agent
```

### 单独更新 Agent

仅适用于协议兼容、Go、配置和数据库均不变且没有待验收升级的情况。将当前清单、可选覆盖文件、配置目录和版本文件复制到私有候选目录，另存原清单和版本文件。候选文件只更新 Agent 引用及版本信息。核对 Go digest 不变，[预检查](#常规升级)通过后安装两个文件。无需停写备份。

```sh
xiaowei_compose up --detach --no-deps --force-recreate --wait --wait-timeout 120 agent
xiaowei_compose exec -T agent /xiaowei-server-agent --healthcheck
```

确认 Agent 已替换，Go 和数据库容器 ID 不变，原账号连接可继续使用，旧请求不重放。用户确认能继续对话后清理临时副本。失败时恢复两个文件并重跑上述命令，只回退 Agent。

## 日常检查

```sh
xiaowei_compose ps
xiaowei_compose logs --tail 100 server agent
xiaowei_compose exec -T server /xiaowei-healthcheck
xiaowei_compose exec -T agent /xiaowei-server-agent --healthcheck
curl --fail --silent --show-error -H 'Content-Type: application/json' \
    -d '{}' https://xiaowei.tctony.com/api/Health/Ready
```

- **服务**：三个容器健康，公网 Ready 返回 HTTP 200 且整数 `code` 为 0。核对数据库迁移、管理员初始化记录、代理配置和 Agent 握手日志。数据库和应用端口均不对公网开放。
- **业务**：用户验证登录、已有登录态恢复、认证 WSS 调用和新对话。启用 WebFetch 或 MCP 时还要验证实际工具调用。健康探针不覆盖模型或外部服务。未经单独授权，Agent 不读取用户凭据或执行生产登录、刷新、退出。
- **收尾**：升级或回滚的技术检查和用户验收都通过后才删除 `backups/upgrade-pending`。保留 `latest.tar`、旧镜像和发布材料。恢复演练只在隔离数据库执行。

## 备份与恢复

[backup.sh](../deploy/backup.sh) 核对运行镜像、清单和版本文件，停止 Go 写入并保持数据库运行。它打包 PostgreSQL 自定义格式的 `database.dump`、`compose.yaml`、可选的 `compose.override.yaml`、`config/`、`release.txt` 和 `backup.txt`。校验归档和 `pg_restore --list` 成功后，原子替换唯一的 `latest.tar` 并保留待验收标记。

备份失败时脚本尝试恢复旧服务。先检查 readiness，不切换新版本。若残留 `.backup-lock`，确认无备份进程并核对归档完整性后再处理。失败重试沿用原升级前备份。

**回滚前先检查迁移兼容性。** 停止新 Go，核对备份版本。若旧镜像兼容现有数据库，只恢复配套配置、清单和版本文件。回到没有 Agent 的版本时，先用新清单执行 `xiaowei_compose rm --stop --force agent`。

```sh
cd /data/xiaowei
umask 077
rollback_dir=$(mktemp -d /data/xiaowei/backups/.restore-XXXXXX)
tar -xpf backups/latest.tar -C "$rollback_dir"
xiaowei_compose stop server
mv config "$rollback_dir/replaced-config"
cp -pR "$rollback_dir/config" config
cp "$rollback_dir/compose.yaml" compose.yaml
if [ -f compose.override.yaml ]; then
    mv compose.override.yaml "$rollback_dir/replaced-override.yaml"
fi
if [ -f "$rollback_dir/compose.override.yaml" ]; then
    cp -p "$rollback_dir/compose.override.yaml" compose.override.yaml
fi
cp "$rollback_dir/release.txt" release.txt
```

**仅在必须恢复数据库时**，确认目标库由小微独占，身份与备份一致。若升级后已有写入，先说明备份后会丢失的数据并取得用户确认。以下命令会删除并重建目标库，保留数据库容器和 `data/`：

```sh
xiaowei_compose exec -T db sh -eu -c '
    dropdb --username "$POSTGRES_USER" --force "$POSTGRES_DB"
    createdb --username "$POSTGRES_USER" --owner "$POSTGRES_USER" "$POSTGRES_DB"
'
xiaowei_compose exec -T db sh -c \
    'exec pg_restore --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" --exit-on-error' \
    < "$rollback_dir/database.dump"
```

每步失败即停止。恢复成功后按旧清单先启动 Go，再恢复原有 Agent。完成[验收](#日常检查)，核对用户、设备和会话后清理临时目录。

## 首次部署

准备 Docker、Compose v2、Nginx 和有效证书。创建服务目录，解压部署包后仅在首次部署时复制模板：

```sh
mkdir -p /data/xiaowei/{releases,config,data,backups,logs}
cd /data/xiaowei
cp "$release_dir/compose.yaml" compose.yaml
cp "$release_dir/release.txt" release.txt
cp "$release_dir/config/server.example.yaml" config/server.yaml
cp "$release_dir/config/.env.example" config/.env
chmod 600 compose.yaml
chmod 700 config
chmod 644 config/server.yaml config/.env
```

1. 填写[运行镜像和版本](#镜像拉取与版本核对)。为 Compose 的 `POSTGRES_PASSWORD` 和 Go 的 `database.password` 设置同一随机密码。Compose 字面量 `$` 写成 `$$`。PostgreSQL 初始化变量仅对空库生效。
2. 用户在 `config/.env` 填写[首次管理员凭据](authentication.md#首次管理员初始化)，保留两项变量和首次初始化注释。已有初始化记录时不会重置密码。配置检查只验证两项是否成对填写。
3. 按需设置[模型和共享 MCP](../agent/README.md#模型配置)。省略 `llm` 会使用测试模型。使用 `env_key` 时确保 Go 容器能读取变量。启用 MCP 前确认 Agent 可访问目标且所有登录账号均可使用令牌的完整权限，包括写操作。
4. 以服务根目录作为 `candidate_dir` 执行[配置预检查](#常规升级)，通过后运行 `xiaowei_compose up --detach --wait --wait-timeout 120`，依次启动数据库、Go 和 Agent。配置[反向代理](#可信反向代理)并完成[验收](#日常检查)。

## 可信反向代理

宿主机 Nginx 终止 HTTPS，向 Go 转发 `/api/` 和 `/api/ws`，覆盖 `X-Real-IP`。Go 仅信任 `server.trusted_proxy_cidrs` 中的直接来源。上海模板默认 `172.19.0.1/32`，换主机或重建网络后复核网关。无代理时设为 `[]`。详见[配置覆盖](persistence.md#配置加载)和[限流](rate-limiting.md#配置)。

```sh
docker network inspect xiaowei_default --format '{{range .IPAM.Config}}{{.Gateway}}{{end}}'
```

仅首次接入或站点配置变化时安装对应模板，检查通过后重载。常规升级保留现有 Nginx 和证书。

```sh
cp "$release_dir/nginx.example.conf" /etc/nginx/sites-enabled/xiaowei.tctony.com
cp "$release_dir/nginx.logrotate" /etc/logrotate.d/xiaowei
nginx -t && systemctl reload nginx
```

## 明确要求清库后重新初始化

仅在用户明确要求清库时执行。先由用户配置初始管理员凭据，停止 Go，在事务内核对并清理账号、邮箱身份、设备、会话、访问令牌和 `admin_bootstrap` 记录。保留表结构与 `schema_migrations`，避免无范围限制的级联删除。重启后核对健康和初始化记录数量，由用户验证登录。

## 容器内管理命令约定（待实施）

计划中的 `xiaowei-server invite` 将通过同一 Compose 项目的 `exec -T server` 启动独立进程，沿用 `--config /etc/xiaowei/server.yaml`。普通邀请码不授予管理员权限。该命令和 SMTP 邀请注册尚未实现。
