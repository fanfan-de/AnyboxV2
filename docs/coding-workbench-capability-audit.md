# 开发工作台 P0：旧能力与迁入边界

> 2026-12-16：`app-claude-agent` 已退役并从仓库删除。本文保留为当时的静态盘点，源码与手册链接固定到最后基线提交 `5e3abcd`；原数据仍保留在磁盘，导入与否见[计划第 12 节](coding-workbench-plan.md#12-旧应用退役与旧数据)。

日期：2026-12-06。范围：当时工作区 `app-claude-agent` 0.1.11、精确依赖 Claude Agent SDK 0.3.301 的源码、测试入口及现行手册。本文是静态盘点，不代表新应用已具备这些能力，也不代表本轮执行了真实 Claude/Codex 验收；原生实测由 P0 探针另行记录。

[实施计划](coding-workbench-plan.md) · [Claude Agent 模块](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/docs/modules/claude-agent/README.md)

## 实施取舍

首版按计划 P1–P3 验收 Claude + Codex 的本机工作闭环。旧应用保持可用；以下 P4 项目即使尚未进入首版，也必须在撤下旧入口前给出“已迁入 / 有可用替代路径 / 继续保留旧入口”的结论。高级能力的用户优先级尚未逐项确认，本文不把实施建议记为用户确认。

工作名称与独立 ID 沿用计划候选 `coding-workbench`，源码候选 `packages/app-coding-workbench`；这是实施方向，不是对外品牌命名。新应用需要自己的数据库、资产与客户端凭据 namespace，不能复制旧配置默认值后直接运行。旧独立服务目前沿用 `ANYBOX_HARNESS_DATABASE`，缺省 `./data/harness.sqlite`，同一文件可能还包含其他应用及访问管理表；新应用不在该库原地改写旧表。证据：[旧服务配置](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/packages/app-claude-agent/src/server-config.ts)、[旧业务装配](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/packages/app-claude-agent/src/server-runtime.ts)、[连接归属](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/docs/modules/claude-agent/client-connections.md)。

新库保存应用自己的消息与活动历史。旧库只保存索引、Run 结果和操作记录，完整会话转录在 Claude 原生环境；不能把导入 `claude_agent_threads` 当作历史已经迁入。原生 session 引用需绑定执行环境、Provider 实例、项目实际目录和接管代次，证明旧写入者退出后才能接管；无法证明则只读保留。

## 能力对照与阶段门槛

| 能力 | 当前实现事实与证据 | 新工作台首版 / 退役门槛 |
| --- | --- | --- |
| 模型与参数 | SDK `supportedModels()` 给出当前项目模型；请求模型与 init 实际模型分开保存。支持 effort、预算、最大轮次、备用模型。[端口](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/packages/app-claude-agent/src/core/sdk/port.ts)、[模型测试](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/tests/claude-agent-models.test.mjs)、[工作区测试](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/tests/claude-agent-workspace.test.mjs) | P1/P2 由各原生引擎提供模型、参数与限制；不通过 Models 包另建工具循环。预算/备用模型等高级设置若未迁入，在 P4 对照说明。 |
| 权限模式与单次审批 | `default / acceptEdits / plan / auto / dontAsk`；不暴露 `bypassPermissions`。`canUseTool` 请求与 Run、toolUseId 绑定；`AskUserQuestion` 使用结构化答案。模式修改在原生确认后保存。[DTO](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/packages/app-claude-agent/src/core/view.ts)、[审批](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/packages/app-claude-agent/src/core/runs/approvals.ts)、[能力测试](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/tests/claude-agent-capabilities.test.mjs) | P1/P2 必须完成原生选项、允许/拒绝/取消、问答及迟到回答隔离；只展示实测支持的模式，不能靠自动批准模拟权限。 |
| 跨轮授权 | 应用保存显式选择的可复用原生建议，绑定 thread/session/projectPath，先事务提交再放行工具；不同线程不继承，空闲时才能撤销。原生规则仍由 CLI 匹配。[权限格式](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/packages/app-claude-agent/src/core/permissions.ts)、[跨轮授权测试](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/tests/claude-agent-session-permissions.test.mjs) | P1 必须避免无意扩大权限；可先只支持单次审批。P4 决定是否提供完整会话授权替代；迁入时不直接激活旧批准，不跨引擎复制规则。 |
| MCP、认证及问答 | 会话 MCP 配置允许 stdio 或 HTTP/SSE，不接收 env/headers/token。连接检查是可取消的后台操作；elicitation 按 thread + id 回答一次，认证答案只在内存转交。支持动态配置、启停、重连及逐服务权限。[工作区契约](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/packages/app-claude-agent/src/core/workspace.ts)、[操作编排](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/packages/app-claude-agent/src/core/runs/workspace.ts)、[工作区测试](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/tests/claude-agent-workspace.test.mjs) | P1/P2 必须承接已启用原生工具所需的审批和认证问答。MCP 管理面板及动态配置可留 P4，但不能让当前执行卡在无法回答的请求。不得把认证内容存入历史。 |
| Skills、原生 Agent 与插件环境 | CLI 保留用户认证/配置环境，`supportedCommands/supportedAgents` 投影能力，活动 Run 支持 reload-skills。该查询可能启动已配置 MCP；不是被动状态读取。[SDK 手册](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/docs/modules/claude-agent/sdk.md)、[能力适配](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/packages/app-claude-agent/src/core/sdk/capabilities.ts) | P1/P2 保留原生读取和权限语义；打开页面只读已知状态，需要真实查询时显式发起并跟踪取消/退出。高级列表/刷新管理在 P4 对照。 |
| 附件 | PNG/JPEG/GIF/WebP/PDF/UTF-8 文本；8 MiB 单文件，每条最多 5 个、16 MiB，总声明 256 MiB。块提交、格式与摘要校验、引用防删除；字节留执行端存储。[附件校验](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/packages/app-claude-agent/src/core/attachments.ts)、[资产存储](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/packages/app-claude-agent/src/core/store/assets.ts)、[交互测试](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/tests/claude-agent-interactive.test.mjs) | P1/P2 按计划先承接图片/文本的受管上传、不可变引用和能力限制；各引擎不支持的类型明确拒绝。PDF 及完整类型集合若未迁入，P4 保留旧入口或提供明确替代。 |
| 追加输入 | 单个 Query 的输入队列最多 20 条，在前一轮结果后逐条发送；尚未发送项可撤回。应用先保存请求键及指纹；重启将 queued/sent 变为 unknown，不重发。[输入队列](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/packages/app-claude-agent/src/core/sdk/input.ts)、[交互测试](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/tests/claude-agent-interactive.test.mjs) | P1/P2 区分原生即时干预与等待下一轮；UI 不能把队列状态标成已送达。持久请求身份、重复提交和取消竞争是首版门槛。 |
| 历史、续接及子 Agent | 主线程与子 Agent 历史经 SDK worker 从原生文件分页读取；本地索引可导入同项目已存在的原生会话。实时子输出与主输出分开且有界，完整历史不由内存视图恢复。[历史 worker](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/packages/app-claude-agent/src/core/sdk/history-worker.ts)、[转录测试](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/tests/claude-agent-transcript.test.mjs)、[工作区测试](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/tests/claude-agent-workspace.test.mjs) | P1/P2 保存新应用独立展示历史并证明同引擎原生续接；缺失原生历史不能伪造。旧历史/子 Agent 历史完整迁入与接管在 P4；首版不承诺跨引擎无损续接。 |
| 账号与额度 | SDK 实验性 usage 接口及 accountInfo 投影当前账号、套餐、5 小时/周窗口。读取有界且不持久化，缺失值不能视作 0；活动 Run 可复用 Query。[账号适配](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/packages/app-claude-agent/src/core/sdk/account.ts)、[账号测试](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/tests/claude-agent-account.test.mjs) | P1/P2 首先明确安装/认证不可用原因。额度面板属 P4 能力对照；其 SDK 接口实验性，不能承诺 Codex 存在同等字段。 |
| 文件、差异与恢复 | 当前通过 `Query.readFile` 预览文本/图片/PDF；检查点仅存消息 UUID，原生备份由 Claude 拥有，`rewindFiles` 区分预览和真实恢复。未知写入只留意图，不重放。[SDK 工作区](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/packages/app-claude-agent/src/core/sdk/workspace.ts)、[恢复测试](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/tests/claude-agent-workspace.test.mjs) | P3 新建属于应用的工作区文件/Git 差异能力，文本有界且不越界跟随符号链接；先固定基线再建 worktree，不自动清理脏文件。原生检查点恢复与图片/PDF 预览在 P4 对照；不能用 Git 差异冒充原生恢复。 |
| 会话管理 | 改名、标签、归档、原生分叉/删除均已有入口；原生副作用先预留 mutations 意图，unknown 不重放，分叉不复制授权/检查点。[工作区编排](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/packages/app-claude-agent/src/core/runs/workspace.ts)、[工作区测试](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/tests/claude-agent-workspace.test.mjs)、[交互测试](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/tests/claude-agent-interactive.test.mjs) | P1–P3 包含创建、改名、归档与分页历史。标签、原生分叉/删除等在 P4 逐项对照；不得因初期 UI 无入口就删旧数据。 |
| 本机与远端 | 正式安装本机通过同包角色通道，不进入 connections，不发行本机 token；远端由应用自己的连接/Vault/网关管理。旧 distribution 仍有本机配对兼容。[本机组件](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/docs/modules/claude-agent/local-execution.md)、[连接组件](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/docs/modules/claude-agent/client-connections.md)、[本机测试](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/packages/app-claude-agent/tests/local-execution.test.mjs) | P1 必须验收正式安装角色路径；P3 的 macOS Web/桌面不能只以旧 distribution 通过代替。P4 验收独立远端服务/连接；新应用重新建立合法凭据，不复制秘密。 |
| 准入、停止与 guard | 同 thread/nativeSession 只允许一个活动 Run；不同线程可并行。结算等待 result、done 和索引写入；页面断线只结束观察，组件关闭取消并排空任务。[Runs](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/packages/app-claude-agent/src/core/runs/component.ts)、[Run 测试](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/tests/claude-agent-runs.test.mjs)、[重连测试](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/tests/claude-agent-reconnect.test.mjs) | P1 还须增加同一真实可写工作区的串行准入，旧实现未提供该边界。P1/P2 证明结果与实际退出分离；P3 再验收双 worktree 并行及双客户端竞争。 |

高级原生功能可以暂留旧应用，但审批、必要认证问答、取消与真实退出不能推迟到退役阶段。后台任务若尚未退出，结果已到达也不能解除新工作台的活动保护。

## 旧数据格式清单

以下来自实际迁移 v1–v6。当前 [Store 手册](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/docs/modules/claude-agent/store.md) 的入口表仍写 v4，后文已列 v5/v6；导出实现应以实际迁移和旧格式样本为准，不按入口摘要遗漏新表。证据：[Store](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/packages/app-claude-agent/src/core/store/component.ts)、[v6 迁移](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/packages/app-claude-agent/src/core/store/assets.ts)。本文没有打开任何用户业务库。

| 存储位置 | 现有字段/格式重点 | 导出与接管要求 |
| --- | --- | --- |
| `claude_agent_threads` | id、project_path、title/title_source、native_session_id、created/updated_at、last_run_id/status；permission_mode、options_json/options_revision、archived、tag、forked_from、deleted | 保存来源实例/旧 ID/修订映射、归档删除事实、目录身份与原生引用；不把最近 Run 状态当成当前原生执行证据。 |
| `claude_agent_runs` | thread_id + idempotency_key 唯一；prompt、请求/实际模型、effort、原生 session、状态/时间、result_json/error_json；permission_mode、options_json、context_json、attachments_json | 按旧状态导入审计记录，保留请求/实际模型差异及附件引用；不是完整对话历史，也不能自动重新执行 interrupted/unknown。 |
| `claude_agent_approvals` | Run/thread/tool_use_id、tool_name/kind、request_json、decision、answers_json、requested/resolved_at | 导出允许的展示投影和终态；旧 pending 不变成新引擎的待答请求。问答内容需按来源用途审查，MCP 认证答案不在该表。 |
| `claude_agent_session_grants` | 原生 session + projectPath + thread/approval 绑定；permissions_json 为 `{allow:[{tool,pattern}],directories:[]}`，created/revoked_at | 权限审计与有效授权分开；不自动扩大、不跨 Provider 复制。显式接管前继续只读，撤销事实保留。 |
| `claude_agent_checkpoints` | thread + 消息 id 主键、run_id、native_session_id、created_at | 仅检查点索引，不含原生备份字节。原环境/备份不可用则保留历史并报告不能恢复。 |
| `claude_agent_mutations` | id、thread、action、规范 input、pending/completed/unknown、可空 result | 保留原意图及已知结果身份；unknown 不因新导入而重新发送。原生分叉成功但索引失败的身份不能丢失。 |
| `claude_agent_assets` | request_key 唯一、name/mime/size/received、data BLOB、可空 SHA-256、created_at | 完成资产逐个验证长度、格式与摘要，未完成上传单列；建立新旧资产映射，不从项目目录猜测附件。 |
| `claude_agent_inputs` | run + request_key 唯一、fingerprint、view_json；view 含 prompt、附件元数据、queued/sent/completed/failed/cancelled/unknown | 保留未确定送达事实；queued/sent 在旧进程重启变 unknown 的规则不能被迁入重置。 |
| Claude 原生环境 | 主/子会话转录、原生标题/标签、checkpoint 备份、账号/认证/配置/插件 | 经旧应用受控导出或原生受限读取取得可展示历史；不复制认证、配置目录或原生缓存到业务库。账号、工作目录和唯一写入资格另验。 |
| 客户端库及 Vault | `claude_agent_client_connections`、`claude_agent_client_credential_intents`、`claude_agent_client_local_connection`；Vault namespace 默认 `anybox.client.claude-agent` | 旧连接元数据可用于提示重新连接；凭据、未完成 credential intent 不搬作新授权。本机正式角色通道不需要这些表。 |
| 访问身份表 | 独立服务兼容 `host-access` v2 的 `host_identity`/`host_access_tokens` | 不是线程数据；不得把旧服务身份/令牌摘要复制成新服务权限。证据：[独立访问组件](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/docs/modules/claude-agent/access.md)。 |

导出必须由旧存储所有者协调，或在旧进程完全关闭后一致读取；不能拷贝运行中的 SQLite 单文件冒充快照。导入按来源实例、对象身份、修订与内容摘要去重，附件与历史逐项核对。展示历史导入完成与原生写入权接管是两个阶段；任一环节失败保留原库、原入口和可查询回执。

## Codex 进程策略：P0 决策依据

当前应用只有 Claude 的每 Run 一个 SDK Query/进程实现；仓库现有 `codex_exec_command` 等工具适配并不是 Codex app-server Provider。不能以工具名字证明已有 Codex 会话、审批或共享进程能力。

P0 应先用独立、可追踪的 app-server 进程完成协议探针。正式 P2 的优先建议是每个活动线程独占一个 app-server，线程空闲后可关闭；后续恢复仍使用固定 Provider 实例及原生 thread 引用。是否跨多个 Run 保留线程进程，由原生退出与续接实测决定，不提前实现共享池。

| 策略 | 直接收益 | 进入正式接入前必须证明 |
| --- | --- | --- |
| 每活动线程独占进程 | Run/线程控制范围清楚；需要强制关闭时可限制影响，Provider 实例不共享可变连接状态 | 线程内 turn 终态与所属工具/后台工作退出有独立证据；停止后所有进程资源退出；复用原生 thread 不并发写入；进程和配置目录作用域均固定。多个进程共享同一认证环境不等于具有会话写入隔离。 |
| 每 Provider 实例共享进程 | 降低进程启动和模型目录查询成本，可同时承载多个原生线程 | 按原生 thread + turn + request 身份路由审批/问答；单轮 interrupt 不影响另一线程；工具仍在运行时不能以 turn result 判 done；服务崩溃、关闭及协议未知请求有明确归属；跨账号/配置目录不共享进程。 |

共享进程不是首版成功标准。若原生协议无法可靠证明某轮工具已退出，应保留待核对状态并阻止正式接入；不能通过杀共享进程影响其他线程来满足单轮取消，也不能用 timeout/PID 存在性猜测业务完成。独占进程同样需要证明子进程和进程组实际退出，不因隔离更简单就跳过 P0 门槛。

## 本轮核对与仍缺的证据

本次静态读取核对了上述源码、迁移定义、DTO、组件手册及测试用例；未修改旧应用，未读取用户业务数据，未执行迁入。文档链接由本轮实施交付统一检查。

现有 [真实 Claude 测试](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/tests/claude-agent-sdk.test.mjs) 由 `ANYBOX_CLAUDE_AGENT_TESTS=1` 门控；文件内说明默认跳过不代表验收通过。其他名称中含“real SDK transport”的测试主要使用真实 SDK 加受控 CLI，能验证本应用协议桥接，不能替代真实已登录 CLI 的权限与进程树实测。

P0 仍需要记录实际本机二进制版本、SDK/协议版本、安装/认证可用性、基础一轮、审批允许/拒绝/问答、启动及审批中取消、同引擎续接、原生崩溃与所有权证据。Codex 的实际协议和共享策略结论以探针结果为准。P1–P4 仍须各自验收正式角色、数据持久化、界面和迁入路径；本文盘点不能作为这些阶段已经完成的证明。
