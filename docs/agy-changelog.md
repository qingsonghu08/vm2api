# AGY 官方客户端转发更新日志

本文只记录 VM2API 的 AGY 转发链路、原生桥、会话、面板和兼容性变更。上游项目的
`CHANGELOG.md` 保持原样，不把本地实验记录混入官方更新历史。

维护约定：

- 新条目按日期倒序追加，写清行为变化、兼容性影响、验证范围和未验证项。
- 推理链路必须经过官方 `agy` 子进程；不得把网关改为直接请求 Google 模型接口。
- “测试通过”只代表当次自动化覆盖，不能替代账号级真实上游验证。
- 涉及默认值、环境变量或密钥路由的变更，要同时更新 `docs/agy-forwarder.md`。

## 2026-12-16 - 官方 2.0.213 同步与 2.0.213.1 版本

### 官方更新合并

- 将官方 `origin/main`（`v2.0.213`，`bf6bdebcf`）合并到 `vm-dev`，本地版本号更新为
  `2.0.213.1`。
- 官方本次将 Node 控制面迁移到 `legacy/node/src`，配置与数据库迁移提升到仓库根目录
  `config/`、`migrations/`，并将 Rust workspace 提升到根目录。
- 本地 AGY 改动同步迁移到新布局：`legacy/node/src/lib/agy-forwarder/`、
  `legacy/node/src/lib/agy-installer/`、AGY 测试与 fixture 路径、`package.json`
  脚本命令以及 `contracts/surfaces.json` 分类路径。
- 合并保留原有 AGY 通道、面板、迁移编号修复和 `KIN_LEGACY_NODE=1` 部署约束。
- 将 `900_gemini_agy_channel.sql` 登记到 Rust `vm2-store` 的
  `embedded_migrations.rs`，通过上游 `build.rs` 的迁移同步校验。

### 验证记录

- `node scripts/ci/check-surfaces.mjs`：通过（12 surfaces，511 src files，83 scripts）。
- `node scripts/ci/check-data-ownership.mjs`、`node scripts/ci/check-contracts.mjs`：
  通过。
- `node --test legacy/node/src/lib/agy-forwarder/test/*.test.mjs`：126 项，119 通过，
  7 个真实账号/真实上游测试跳过，0 失败。
- AGY 相关单元测试：82 项，79 通过，3 项因未设置 `VM2API_TEST_PG_URL` 在启动测试库时
  失败；失败均为环境依赖，不是断言失败。
- `pnpm -C web typecheck`：通过；AGY usage-readout 与 key-payload Web 测试：17/17
  通过。
- `legacy/node/test/e2e/agy-forwarder.e2e.test.mjs`：当前环境未提供 PostgreSQL 测试库，
  启动网关失败，未完成端到端验证。
- 当前环境无 Rust 工具链，未执行 Rust 编译/测试；`gateway-upstream` 本地差异已按新
  crate 路径合并且无冲突。

## 2026-12-15 - 官方 2.0.208 同步、AGY 1.5.31 与迁移编号修复

### 官方更新合并

- 将官方 `origin/dev`（`v2.0.208`，含 #4286）合并到 `vm-dev`，生成
  `v2.0.208.1` 热修镜像。官方新增 Rust `kin-gateway` 默认入口、Rust 控制面与
  Gemini/Codex 协议修复。
- 由于本地 `gemini_channel=agy` 路由仍由 Node 实现，Rust `kin-gateway` 尚未识别
  该通道；生产 compose 显式设置 `KIN_LEGACY_NODE=1`，继续使用 Node 控制面，
  避免 AGY 请求被 Rust 数据面分流到 CRAG。

### AGY CLI 1.5.31

- 生产 `AGY_HOME` 从 `1.5.30` 升级到官方稳定版 `1.5.31`。该版本修复长会话本地
  SQLite 会话库的无变化写入和索引重复更新，降低磁盘写放大。
- `1.5.31` 新增 `modelProvider=gemini` 与 `GEMINI_API_KEY` 一致性校验；生产
  `AGY_HOME` 不写该字段，继续使用 Google OAuth。若本地 `settings.json` 显式写了
  `modelProvider: gemini`，升级后会启动失败。
- 已验证 `1.5.31` 能读取生产登录态；离线代理测试在 1.5.30/1.5.31 都会先访问
  `oauth2.googleapis.com` 刷新 token，这是测试代理预期差异。未发起真实上游推理。

### 数据库迁移编号

- 修复合并后 `037_gemini_agy_channel.sql` 与官方
  `037_client_policy_and_device_cooldowns.sql` 前缀冲突导致服务无法启动的问题。
- 本地 AGY 迁移改为 `900_gemini_agy_channel.sql`，避开官方后续连续编号。
  迁移器启动时会把旧的 `037_gemini_agy_channel.sql` 记录自动改记为 `900`，
  然后正常应用官方 `037/038`；在临时 PostgreSQL 库中验证通过。
- 生产库确认 `037/038/900` 均已记录，`api_keys.gemini_channel` 与
  `policy_device_cooldowns` 均存在。

### 验证记录

- `npm run test:agy-forwarder`：126 个测试，119 通过，7 个真实上游测试跳过，0 失败。
- 临时 PG 库迁移回放：旧 AGY 037 自动改号、官方 037/038 应用、重复执行幂等。
- 生产容器：`vm2api-local:v2.0.208.1`，agy `1.5.31`，AGY 账号探测
  `signed_in=true`，`/` 与 `/cc` 返回 200。
- 官方 `test/unit/data-ownership.test.mjs` 仍把双写表数量写死为 13，而官方契约
  实际为 57；这是 `origin/dev` 自带陈旧断言，本次未改动。

## 2026-12-15 - 官方 2.0.205 同步与停驻工具轮续接修复

### 官方更新合并

- 将官方 `origin/main`（`2.0.205`）合并到 `vm-dev`，`VERSION` 跟随官方保持
  `2.0.205`。本次官方更新涉及 CRAG 版本固定、Gemini 图片生成空结果保护、
  网关出站请求对齐等；未改动 AGY 转发会话层。
- 合并无冲突；本地构建仍用 `vm2api-local:v2.0.205` 这类标签区分，不修改应用版本。

### 停驻工具轮续接

- 修复下游在 AGY 工具调用停驻（parked）期间，把 `functionResponse` 和新用户文本
  放进同一请求时的 102 次重试风暴：旧逻辑只识别末尾连续 tool 消息，末尾是 user
  时直接返回 `tool_results_required`，而流式响应头已经提前提交，错误只能写进
  200 流，客户端视为空输出并反复重试。
- 新增 `extractToolContinuation()`：从请求尾部收集连续 user 文本，再收集紧邻的
  连续 tool 结果，不跨 assistant 边界。工具结果照常提交；同一批次的最后一个
  结果会附加一个 MCP text block 回传用户文本（`Additional user message received
  after this tool result:`），只附加一次，上限 32 KiB，超出返回
  `tool_follow_up_too_large`（400）。
- Gemini 同一 `content` 内 `functionResponse` 之后的 text 不再被静默丢弃；text
  出现在 `functionResponse` 之前则返回 `unsupported_part`，避免消息顺序被压平后
  语义错位。
- 语义降级说明：用户文本通过工具结果通道送达，不是一次独立的用户轮次；AGY 侧
  的会话历史不会新增 user turn。

### 流式响应与断连回收

- OpenAI 与 Gemini 流式路径改为惰性提交成功响应头：首个文本增量、工具调用或最终
  结果出现时才 `writeHead(200)`。此前 `runTurn` 之前就写 200，导致
  `tool_results_required`、会话冲突、模型不可用等错误以裸 JSON 混在 200 流里。
  现在这些错误返回真实 HTTP 状态和 `application/json`。
- 断连回收区分“turn 已结算”和“turn 仍在运行”：客户端断开时若有在途 turn，且
  grace 窗口结束时它仍未结算（例如随后被 idle/first-byte 超时打断），则取消并
  回收该会话，不再当作暖会话保留。
- 关闭网关时 `server.close()` 不再被首字节前断开的半关闭连接无限拖住：先等待
  1 秒排空，再强制关闭剩余连接。
- 修复 `agy.kill()` 对信号终止子进程的判断：被信号结束的进程 `exitCode` 为
  `null`、`signalCode` 有值，旧判断会继续等待一个永远不会再来的 `exit` 事件。

### 验证范围

- `npm run test:agy-forwarder`：126 个测试，119 通过，7 个真实账号/真实上游测试
  跳过，0 失败。
- 新增覆盖：停驻工具结果 + 新用户文本同请求、Gemini 与 OpenAI 缺工具结果时返回
  409 并保留停驻 turn、同一 content 内 `functionResponse` 与 text 共存、断连回收。
- `biome check src/lib/agy-forwarder`：28 个文件通过。
- 本轮未执行真实账号的上游推理；缓存命中、额度和 Google 上游行为的结论仍属于
  待验证项。

## 2026-12-14 - 官方 dev 同步与 AGY 工具轮修复

### 官方更新合并

- 将官方 `origin/dev`（`2.0.202`）合并到 `vm-dev`，`VERSION` 保持与官方一致的
  `2.0.202`；本地修复不单独制造版本号，后续官方升级时再随合并同步。
  本次官方更新主要涉及 Anthropic 工具桥接、Gemini 原生路由、SSE 保活、图片输出、
  缓存断点与集群镜像清理；未覆盖 AGY 转发、原生桥、会话池和面板定制。
- 合并冲突只有 `VERSION`，按项目三段式规则取官方版本；本地构建用 `vm-dev`
  等镜像标签区分，不改变应用版本。
- 修正四段式本地版本会被面板版本比较解析成 `0.0.0` 的问题；`VERSION` 统一使用
  官方的三段式 `X.Y.Z`。
- 将 `web/src/features/agy`、AGY 转发器和安装/面板文件登记到
  `contracts/surfaces.json`，`check-surfaces --strict` 无未分类文件。

### 工具发现与缓存

- 在工具集首次出现或变化时，向 AGY 注入一次 `call_mcp_tool` 使用指引，明确
  `server_name` 必须为 `vm2api`，并列出工具名和参数。稳定会话不再重复注入，
  保持 prompt 前缀逐字节不变，避免破坏上游隐式缓存。
- 指引覆盖 `delta` 与 `replay` 两种模式；工具超过 40 个时退化为工具名列表，
  控制提示词体积。修复前同场景冷启动需要三次推理，修复后首个 planner 直接调用
  桥接工具，工具轮未缓存 token 约下降三分之一。

### 工具轮结算与诊断

- 每个响应段记录 `stage`（`settled`、`pending_tool`、`missing_usage`、`failed`）、
  匿名 `turn_id` 和 `segment`，通过 usage、timing、`stop_reason=tool_calls` 与
  `error_details` 落库；未修改 usage 游标和计费逻辑。
- 原生桥拒绝事件时携带工具名、轮次、段号和声明信息，并在错误详情中标明来源；
  指向非 `vm2api` MCP server 的 `call_mcp_tool` 不再被误判为桥事件。
- 修正“agy native tools are disabled”的误导文案，并在日志面板补充
  `tool_calls` 的中文展示。

### 本轮验证

- `node --test src/lib/agy-forwarder/test/*.test.mjs`：119 项，112 通过，
  7 项真实账号测试跳过，0 失败。
- `node --test test/unit/release.test.mjs`：21/21 通过；`node scripts/ci/check-surfaces.mjs
  --strict` 通过；`npm run test:ci` 6 个测试文件全部通过。
- Web 日志展示测试 73 项通过；真实回归使用临时实例和登录态副本，未影响现有服务。
- 真实工具轮：首个 planner 10,640 未缓存并直接调用 `call_mcp_tool`；第二段
  2,209 未缓存 + 8,591 缓存；未再出现 `read_file` 误拒绝。

## 2026-12-12 - 官方 dev 同步、进程清理与 usage 面板修复

### 官方更新合并

- 将官方 `origin/dev` 合并到 `chore/agy-cleanup`，仓库版本更新到 `2.0.186`，
  payload 的 CRAG 版本更新到 `6.0.22`；本次合并没有覆盖 AGY 转发、原生桥、会话池和
  面板改动。
- 同步 scheduler 蓝绿切换修复：`SIGUSR1` 让权时改为 `flush_pending`，只写出当前队列
  而不关闭 `LogSink`；旧实例在完成收尾前仍可记录在途请求，只有最终 `SIGTERM` 的
  `drain` 才关闭日志接收。该更新与 AGY 推理路由无直接关系。
- CRAG 6.0.22 的上游说明涉及长对话压缩后工具续接误报 409 的修复。CRAG 代码保留供
  后续参考，但 AGY Key 不会因此自动切换到 CRAG。

### 额度与缓存读数

- `POST /api/panel/agy/usage` 仍只在显式刷新时调用官方 `agy usage`，并把输出限制在
  额度 bucket、窗口、剩余比例和重置时间等白名单字段；会话 ID、项目 ID、邮箱、
  原始响应和诊断文本不进入投影。UUID 或长十六进制形状的 `id` 也会被丢弃。
- 新增共享 `AgyUsageReadout`，渠道卡片和设置页统一显示按额度组拆分的窗口、剩余比例
  和重置时间。
- 在捕获并确认官方 `agy usage` 的 token 语义之前，面板不再显示 token 和探测耗时。
  当前没有证据证明这些字段是账号累计用量，显示它们会把单次探测误当成累计读数。

### 进程清理

- forwarder 启动清理旧 `agy` 会话时，会在 `SIGTERM` 宽限期结束后、发送 `SIGKILL`
  之前再次核对 `/proc/<pid>/stat` 的启动时间和进程组。如果 leader 已退出但进程组
  仍存活，只会在 PID 未被其他进程复用且组号仍属于原会话时终止；身份不再匹配则跳过
  信号并保留目录，避免宽限期内 PID 复用导致误杀无关进程。

### 本轮验证

- `node --test test/unit/agy-panel.test.mjs`：9/9 通过。
- `npm run test:agy-forwarder`：89 个测试，82 通过，7 个真实账号/真实上游测试跳过，
  0 失败。
- `web` 全量 Vitest：218 个文件、1792 个测试通过。
- `web/node_modules/.bin/tsc -b`：通过。
- 用户态 PostgreSQL 18（`127.0.0.1:15432`）上的 `api-keys` 回归 25/25 通过；历史
  NULL 通道只作为公开投影的兼容输入验证，不向 PG18 的 `NOT NULL DEFAULT 'crag'`
  列写入 NULL。
- AGY usage 组件的 Vitest：3/3 通过。
- 官方更新中的 Rust scheduler 测试本轮未重新执行；真实 Google 上游的缓存命中和额度
  数值仍以账号实测为准，本轮没有把面板字段显示通过当成上游行为已证明。

## 2026-12-12 - `chore/agy-cleanup`

本条目整理 AGY 原生桥接入、会话复用、密钥路由、面板状态和故障回滚，目标是让
AGY 与现有 Claude/Codex 通道并存，同时保持官方 `agy` 是唯一的 Google 推理出口。

### 转发链路

- 保留官方 `agy` 子进程链路：下游请求由 VM2API 解析后送入 `agy`，OAuth、
  模型选择和上游推理仍由官方客户端负责。
- 工具声明、工具调用和工具结果继续通过私有 MCP bridge 往返；调用由下游执行，
  不把工具执行权默认交给网关或本机。
- 网关不会为了兼容 API 而直接构造 Google `generateContent` 或
  `streamGenerateContent` 请求。API 协议转换发生在进入 `agy` 之前。
- CRAG、Claude、Codex、scheduler 和现有 key-scope 逻辑保持独立，不复用 CRAG
  载荷，也不改变其他通道的路由。

### 会话与进程

- 无状态客户端在首个用户问题相同的情况下，会结合 assistant 分支指纹区分不同
  会话，避免两条历史不同的对话误用同一个常驻 `agy` 进程。
- 客户端编辑、压缩、回退或 fork 历史时，如果用户轮次链或 assistant 分支不连续，
  网关会退役旧进程并按新历史重放，不把两份 transcript 混在同一进程中。
- 常驻会话按逻辑会话键复用，受 `AGY_SESSION_TTL_MS`、
  `AGY_MAX_SESSIONS` 和每 Key 上限约束。面板调整 TTL、并发上限或进程模式会作用
  到新的运行配置；进程模式或历史模式切换会主动回收旧会话。
- 账号登录、退出、安装新二进制或运行配置切换时，会递增会话池 epoch。切换前
  启动中的 `agy` 不能跨账号或跨二进制发布到会话池。
- 客户端提前断开且响应已销毁时，会发送取消信号，避免继续占用 `agy` 进程和并发
  名额。还在等待会话 lease 的请求会直接退出，不会取得 lease、写入 prompt 或启动
  新推理。若提示已经送入 `agy` 后才发生错误，该会话会退役，防止客户端重试时把同一
  轮内容重复写入 transcript。
- 每个 detached `agy` 子进程都会在运行目录写入 PID、进程组、启动时间和 boot ID。
  forwarder 启动时清理所属 VM2API 已死的旧运行目录；PID 被复用时只删目录、不向新
  进程发信号。仍由其他存活实例持有的运行目录不会被触碰。

### 密钥与模型权限

- API Key 的模型允许列表会先于模型目录检查。模型目录为空时返回
  `agy_model_catalog_empty`，目录读取失败返回 `agy_model_catalog_unavailable`；
  两种情况都不会退化成放行任意模型。
- Gemini Key 的 `gemini_channel` 支持 `agy` 与 `crag`。只有显式选择 `agy` 的
  Gemini Key 才进入 AGY 通道。
- 旧 CRAG 或历史空通道的 Gemini Key 在 CRAG 关闭时继续保留原通道，不会因为一次
  无关的面板编辑被静默迁移到 AGY。
- 非 Gemini Key 不再暴露有业务意义的 AGY 通道；把其他分组的 Key 改为 Gemini 时
  默认进入 AGY，之后可以由管理员显式选择通道。
- PATCH 中空的 `gemini_channel` 表示保留旧通道。显式切换到 AGY 时才校验 Gemini
  分组，避免历史数据在升级后被错误拒绝或错误放行。

### 用量、缓存与计费

- AGY 的 thinking token 计入计费 output，请求日志和计费记录使用同一映射，避免
  两处统计口径不一致。
- 输入、输出、缓存读取和缓存写入分别映射到现有计费字段；未知字段保持 0，不根据
  模型名称或经验值猜测缓存。
- 缓存指标来自官方 `agy` 实际输出。当前没有把“缓存命中率恒为 0”认定为网关
  缺陷；真实账号下的输入语义和上游缓存行为仍需单独抓取、对比。

### 面板与运维

- 增加 AGY 状态、概览、会话明细、运行参数和额度探测接口，并在 AGY 通道与设置页
  展示安装状态、登录状态、账号摘要、模型、运行中会话和回收计数。
- 面板安装仍只接受官方 updater manifest，校验归档 SHA-512，拒绝路径穿越、符号
  链接和多余归档成员；安装或切换二进制会回收旧常驻会话。
- 额度、账号邮箱和诊断信息经过字段白名单或脱敏；登录 URL、OAuth 凭据、项目 ID
  和子进程原始诊断不进入普通状态响应。
- 额度缓存带 generation 防回填：账号登录态或身份变化后，旧探测结果不能覆盖新账号
  的缓存。显式刷新额度才会重新运行官方 CLI。
- 运行配置变更按顺序提交；持久化失败时恢复旧 forwarder、账号配置和会话状态，并在
  错误 `cause` 中保留底层原因，便于区分校验失败、持久化失败和 `agy` 启动失败。

### 部署与数据

- 本轮没有新增数据库迁移；继续使用现有 API Key 表中的 `group_type`、
  `gemini_channel` 和模型允许字段。
- 从官方版本合并后，先执行仓库现有的 Node 依赖安装、Web 构建和数据库初始化流程，
  再在面板确认 AGY 安装、账号登录、模型目录和 Key 通道。不要在未备份的数据库上手工
  改写 `gemini_channel`。
- PostgreSQL 18 的空间占用尚未在本轮完整压测；生产估算应结合现有数据库大小、WAL、
  请求日志保留期和备份策略，不能只按容器镜像大小估算。

### 验证记录

- `npm run test:agy-forwarder`：85 个测试，78 通过，7 个真实账号/真实上游测试跳过，
  0 失败。
- AGY 面板、配置、运行时和安装相关单元测试：27 通过。
- `web` 的 `npm run test:ci`：9 个测试文件，150 通过。
- `web` 的 `node_modules/.bin/tsc -b`：通过。
- 22 个 AGY MJS 文件的 Biome 检查、相关 Web 文件的 Prettier 检查和
  `git diff --check`：通过。
- `test/unit/api-keys.test.mjs` 的 PostgreSQL 用例需要 `VM2API_TEST_PG_URL`，本轮未
  运行连接真实 PostgreSQL 的用例。
- 本轮最终测试集没有重新执行真实账号的上游推理；涉及真实缓存命中、模型额度和
  Google 上游可见性的结论仍属于待验证项。

### 已知限制与排查入口

- API 协议适配、Prompt replay/delta 和 MCP 工具往返仍然是网关行为，不等同于官方
  客户端发出的逐字节原始请求；不要据此宣称上游完全无法识别。
- 图片、音频和文件输入尚未桥接；Anthropic `/v1/messages` 与 OpenAI
  `/v1/responses` 不属于本通道当前公开范围。
- `max_tokens`、`temperature`、`topP` 和停止序列能否原样交给 `agy` 取决于生成参数
  策略。`AGY_GENERATION_CONTROLS=reject` 会拒绝不能安全桥接的参数；部署中已显式设置
  `AGY_GENERATION_CONTROLS=ignore` 时不要被安装脚本静默覆盖。
- `input_tokens` 是否已经包含缓存读取 token，需要基于官方 `agy` 的真实输出和上游
  口径确认；在此之前不要把缓存字段直接相加来推断总输入。
- 额度页已能显示缓存读取/写入映射，但写入量是否完整取决于官方 CLI 的额度输出；
  显示为 0 不一定代表上游没有缓存写入。
- 账号切换 epoch 和会话池回收只保证进程生命周期隔离，不等同于 KVM、网络命名空间或
  独立出口 IP 隔离。

排查顺序：

1. 在 `设置 -> AGY 官方客户端` 检查安装、登录、账号状态和模型目录。
2. 检查 API Key 是否为 Gemini 分组、`gemini_channel=agy`，并核对模型允许列表。
3. 查看 AGY 会话明细中的 live、reused、expired、evicted、historyMismatch 和最近
   错误，确认是复用、回收还是账号切换导致的新进程。
4. 按错误码区分 `agy_model_catalog_empty`、`agy_model_catalog_unavailable`、
   `agy_native_tool`、`agy_protocol_unsupported` 和 `session_closed`；不要只看 HTTP
   状态码。
5. 需要复现真实上游问题时，保留下游请求的模型、协议、会话头和脱敏后的 `agy` 事件；
   不要在日志中保存 OAuth code、access token 或账号邮箱。
