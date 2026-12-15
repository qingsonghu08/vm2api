# AGY 官方客户端转发：部署与运维

本文说明如何把 vm2api 的 AGY 通道部署到一台 Docker 宿主机，并记录安装位置、
登录态、会话回收、生成参数、代理和升级回滚的注意事项。

协议适配、原生 MCP bridge 和转发器内部行为的完整说明见
[AGY 官方客户端转发](agy-forwarder.md)。本文件只覆盖部署和日常运维。

## 链路边界

```text
下游客户端
  -> vm2api :8787 (/v1/chat/completions 或 /v1beta/...)
  -> vm2api AGY forwarder
  -> 官方 agy 子进程
  -> agy 管理的 Google OAuth
  -> Google
```

必须保持以下边界：

- 推理请求由官方 `agy` 进程发出，vm2api 不直接构造 Google
  `generateContent` 或 `streamGenerateContent` HTTP 请求。
- 工具声明、工具调用和工具结果通过私有 MCP bridge 往返，工具默认由下游执行。
- 不复用 CRAGGemini 的签名载荷、订阅或授权文件。
- 不把 OAuth token 从 `agy` 中抽取出来再转发。
- 这条链路不能保证上游完全无法识别协议适配；它保证的是推理出口仍然是官方客户端。

当前只实现 OpenAI Chat Completions 和 Gemini `generateContent` /
`streamGenerateContent`。图片、音频、文件输入以及 Anthropic `/v1/messages`
尚未接入 AGY 通道。

## 安装位置与加载顺序

推荐只设置一个持久化变量：

```dotenv
AGY_HOME=/opt/vm2api/agy-home
```

安装和推理会使用同一套路径：

| 内容 | 路径 |
| --- | --- |
| 面板安装根目录 | `/opt/vm2api/agy-home/.local/share/agy-official` |
| AGY 二进制 | `/opt/vm2api/agy-home/.local/share/agy-official/<版本>/antigravity` |
| Google 登录态 | `/opt/vm2api/agy-home/.gemini` |
| 会话临时 HOME | 运行时临时目录，会链接回 `AGY_HOME` 的登录和安装状态 |

不要手工创建 `agy` 文件来代替 `antigravity`。面板安装器识别的是版本号子目录下的
`antigravity`，并且会自动选择最新版本。

面板安装完成后会自动切到新二进制；如果是手工放置文件或修改 `AGY_BIN`，需要重启
vm2api 后才会按新的路径加载。

二进制查找顺序：

1. 显式设置的 `AGY_BIN`。
2. `AGY_INSTALL_ROOT` 下最新的 `<版本>/antigravity`。
3. 默认的 `$AGY_HOME/.local/share/agy-official/<版本>/antigravity`。
4. `PATH` 中的 `agy`。

因此，正常部署时不要设置 `AGY_BIN` 和 `AGY_INSTALL_ROOT`，让面板安装和
forwarder 自动使用同一个 `AGY_HOME`。如果你的二进制已经放在其他位置，可以设置
`AGY_INSTALL_ROOT`；它只改变二进制根目录，登录态仍然由 `AGY_HOME` 决定。

## Docker 配置

在现有部署目录增加一个 overlay 文件，例如 `docker-compose.agy.yml`：

```yaml
services:
  vm2api:
    environment:
      AGY_HOME: ${AGY_HOME:-/opt/vm2api/agy-home}
    volumes:
      - ${VM2API_AGY_HOME_DIR:-./data/agy-home}:${AGY_HOME:-/opt/vm2api/agy-home}
```

`.env` 中的推荐配置：

```dotenv
AGY_HOME=/opt/vm2api/agy-home
AGY_PROCESS_MODE=resident
AGY_SESSION_TTL_MS=3600000
AGY_MAX_SESSIONS=24
AGY_MAX_SESSIONS_PER_KEY=24
```

说明：

- `AGY_PROCESS_MODE=resident` 会按逻辑会话复用常驻 `agy` 进程，适合连续对话和缓存
  局部性。`one-shot` 每轮结束就退役进程，下一轮会重放对话历史。
- `AGY_SESSION_TTL_MS` 的默认值是 1 小时，但最终 TTL 取它与面板 sticky TTL 的较小值。
- `AGY_MAX_SESSIONS` 和 `AGY_MAX_SESSIONS_PER_KEY` 默认都是 24，控制进程池上限；
  单进程常驻约 240 MB RSS，24 个约 5.8 GB，按宿主机内存调整。
- AGY 安装和登录必须落在持久化卷里。没有挂载 `AGY_HOME` 时，容器重建会丢失登录态
  和已安装版本。
- 容器内不要覆盖现有的 `src/config/routing.json`。该文件会从宿主机挂载，并参与
  sticky/session 策略。
- 当前本地 AGY 通道由 Node 控制面处理，尚未接入 Rust `kin-gateway` 数据面。
  在官方 `v2.0.208+` 上部署时必须设置 `KIN_LEGACY_NODE=1`，否则默认的 Rust
  网关会把 Gemini 分组请求分流到自己的通道，绕过 AGY forwarder。

### 代理

面板下载 AGY 时读取 `AGY_INSTALL_PROXY`，没有设置时回退到 `HTTPS_PROXY` /
`ALL_PROXY`。推理时官方 `agy` 子进程会继承常规代理环境变量。需要让安装和推理走
同一个出口时，在 `.env` 中同时设置对应的 `HTTPS_PROXY` / `ALL_PROXY`，不要只给
安装器设置代理。

## 构建与启动

官方镜像 `ghcr.io/dofastted/vm2api:latest` 不包含本地分支代码，不能直接拉取后
获得 AGY 改动。需要在该分支上构建本地镜像。

先备份现有部署：

```bash
cd /path/to/existing/vm2api
cp -a .env .env.bak-$(date +%F)
# 使用现有备份流程备份 PostgreSQL；不要执行 docker compose down -v
```

在单独的构建目录中构建，避免把构建产物和运行数据混在一起：

```bash
cd /path/to/vm2api-build

VM2API_IMAGE=vm2api-local \
VM2API_IMAGE_TAG=agy-local \
docker compose \
  --env-file /path/to/existing/vm2api/.env \
  -f docker-compose.yml \
  -f docker-compose.build.yml \
  build vm2api
```

然后在现有部署的 `.env` 中固定镜像：

```dotenv
VM2API_IMAGE=vm2api-local
VM2API_IMAGE_TAG=agy-local
```

启动时同时加载运行 overlay：

```bash
cd /path/to/existing/vm2api
docker compose \
  -f docker-compose.yml \
  -f docker-compose.agy.yml \
  up -d vm2api
```

不要覆盖现有 `data/`、`vms/`、`store/`、`bin/` 和 `src/config/`。如果宿主机的
构建能力较弱，可以在另一台 amd64 Docker 主机构建后用 `docker save` / `docker load`
传输镜像。

## 面板初始化

1. 以管理员身份登录 vm2api 面板。
2. 打开 `Settings -> AGY 官方客户端`，确认运行环境是 Linux x64。
3. 点击安装 AGY，等待安装完成。
4. 点击登录，打开面板输出的 `agy login --no-browser` 链接，在 Google 完成授权，
   把 authorization code 或完整 callback URL 粘贴回面板。
5. 确认账号状态和 `agy models` 返回的模型列表。
6. 新建 API Key，分组选择 `gemini`，通道选择 `AGY 官方客户端`
   （内部值为 `gemini_channel=agy`），并在允许列表中选择要开放的模型。

只有同时满足 `group_type=gemini` 和 `gemini_channel=agy` 的 managed Key 才会进入
AGY 通道。Codex、Claude、master key 和 `group_type=all` 不会因为这份配置被接管。

## 下游调用

OpenAI 兼容接口：

```text
Base URL: http://<宿主机>:8787/v1
POST /chat/completions
```

Gemini 兼容接口：

```text
Base URL: http://<宿主机>:8787
POST /v1beta/models/<model>:generateContent
POST /v1beta/models/<model>:streamGenerateContent
```

鉴权支持 `Authorization: Bearer <vm2api-key>`、`x-api-key`、`x-goog-api-key`
和 Gemini 的 `?key=`。

模型名必须来自该 AGY 账号实际返回的模型列表，并与 Key 的 `allowed_models` 相交。
如果列表为空，网关会返回 `agy_model_catalog_empty`；如果读取失败，会返回
`agy_model_catalog_unavailable`，不会退化成放行任意模型。

下游是标准 AGY 客户端时，客户端可能在模型名前加自己的 provider 前缀。以客户端
实际解析结果为准，不要把网关不认识的 provider 前缀当作模型名发给 AGY。

## 会话、缓存与工具续接

会话键至少包含 API Key、模型和逻辑会话 ID，不同下游 Key 不会共享同一个常驻
`agy` 进程。会话回收受以下条件约束：

- `AGY_SESSION_TTL_MS` 和面板 sticky TTL 的较小值；
- `AGY_MAX_SESSIONS` 和 `AGY_MAX_SESSIONS_PER_KEY`；
- 进程模式、历史模式、账号登录、二进制版本或运行配置切换；
- 客户端主动断开、进程死亡或超时。

`AGY_SESSION_POLICY=inherit` 会跟随面板的 sticky 配置：`passthrough` 保留调用方
会话 ID，其他策略重建会话 ID。`x-vm2api-session-id` 始终用于工具调用续接，必须在
下一次请求中带回；它不会被面板的重建策略覆盖。

会话被回收后，同一逻辑会话再次到达并不保证恢复原来的 Google 上游缓存。resident
模式会尽量复用进程；进程被回收后，`auto` 历史模式会把必要的历史重新送入新进程。
缓存是否命中最终仍取决于官方 `agy` 和上游。

标准 AGY 客户端如果发送了本地 `Conversation ID`，forwarder 会在
`systemInstruction` 的 `<user_information>` 中识别它；只有 Conversation ID 和
Artifact Directory Path 一致时才会使用该 UUID，避免普通提示文本伪造会话身份。

## 生成参数

官方 `agy --input-format stream-json` 的用户输入帧不包含 `temperature`、
`max_tokens` 或 `stop` 等生成参数，因此网关默认会拒绝非空的这些参数，返回
`unsupported_generation_control`。

如果下游客户端会无条件发送这些字段，并且你能接受它们不被转发，可以设置：

```dotenv
AGY_GENERATION_CONTROLS=ignore
```

`ignore` 只是兼容选项，不代表参数已经到达 `agy` 或 Google。思考等级是例外：
Gemini 的 `generationConfig.thinkingConfig` 和 OpenAI 的 `reasoning_effort` 会映射
为 `agy --effort`，并进入会话键，避免不同思考等级共用同一个进程。

## 升级与回滚

升级流程：

1. 备份 `.env`、`data/`、`vms/`、`store/`、`bin/`、`src/config/` 和数据库。
2. 在独立构建目录拉取并构建新的固定 tag。
3. 只重建 `vm2api` 控制面容器，保留 PostgreSQL、Redis 和数据卷。
4. 在面板检查 AGY 安装状态、登录状态、模型目录和会话回收。

回滚时把 `.env` 中的 `VM2API_IMAGE` / `VM2API_IMAGE_TAG` 改回旧值，再执行
`docker compose up -d vm2api`。不要为了回滚删除数据卷。

AGY 二进制版本切换会回收旧常驻会话；登录账号切换也会递增会话池 epoch，旧进程不会
跨账号继续使用。

## 故障排查

| 现象 | 优先检查 |
| --- | --- |
| `agy_forwarder_unavailable` | `AGY_HOME` 是否可写、面板是否安装成功、日志中的 `AGY_BIN` 解析结果 |
| 登录失败或启动即退出 | `AGY_HOME/.gemini` 是否持久化、账号是否有模型权限、代理是否可用 |
| `agy_model_catalog_empty` | Key 的允许列表是否与账号模型有交集、是否需要刷新模型目录 |
| `agy_model_catalog_unavailable` | 官方 `agy models` 是否能在同一 `AGY_HOME` 下运行 |
| `unsupported_generation_control` | 下游是否发送 `temperature` / `max_tokens`；确认后再设置 `AGY_GENERATION_CONTROLS=ignore` |
| `agy_protocol_unsupported` | 请求是否使用了 AGY 通道未实现的 Anthropic 或其他端点 |
| 客户端断开后仍占用会话 | 查看面板会话明细和日志，确认取消信号与 TTL 是否生效 |
| 容器重建后账号消失 | `AGY_HOME` 没有挂载到持久化目录 |

排查时保留 vm2api 日志和面板的 AGY 会话明细，但不要记录 OAuth token、API Key 或
完整授权回调 URL。

## 源码传输与清理

以下目录是运行数据或可再生构建产物，不应提交，也不应作为源码包传输：

- `node_modules/`、`web/node_modules/`
- `web/dist/`
- `scheduler/target/`（Rust 构建缓存，可能很大，可重新生成）
- `bin/`、`share/`、`data/`、`vms/`、`store/`
- `.env`、日志、临时文件、备份文件

`scheduler/target/` 不是必须保留的源码；磁盘紧张时可以执行 `cargo clean` 或直接
删除该目录，之后重新构建即可。升级现有部署时不要删除 `bin/` 和 `data/`，它们是
运行时挂载目录。源码传输优先使用 `git bundle`，或使用 `rsync` 并排除上述目录。

仓库的 `.gitignore` 已经覆盖这些路径。`data/panel-sessions.json`、
`data/run/scheduler.token` 等文件属于本机运行状态，不要复制到另一台实例。
