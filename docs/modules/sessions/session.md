# Session 组件

[返回项目与会话模块](README.md) · [返回组件文档](../README.md)

Session 是会话、新会话初始化默认值、不可变对话节点、Run 状态、事件和原生恢复记录的唯一领域所有者。一个组件提供公开事实查询和受信执行记录两个端口；内部 SQLite 实现不是另一个 Nya 组件。活跃模型、调用句柄、取消控制器归 [RunRuntime](../execution/run-runtime.md)。

## 实现与装配

- 源码：[组件](../../../packages/app-harness/src/core/session/component.ts)、[完整端口](../../../packages/app-harness/src/core/session/port.ts)、[领域值与路径校验](../../../packages/app-harness/src/core/session/domain.ts)、[SQLite 记录实现](../../../packages/app-harness/src/core/session/sqlite-records.ts)、[Run 事件读写](../../../packages/app-harness/src/core/run/execution.ts)。
- 工厂：`createSessionComponent(inputs, agents, environments?)`；组件名：`harness-sessions`；配置类型：`void`。正式组合根传入与 Run 共用的纯环境目录；目录不含 `openScope`，Session 不持有本代执行提供方。
- `inputs` 注入 now/newId；`agents` 是组合根启动时校验的只读定义，用于创建校验与默认模型。
- 注入 `local-storage`、`harness.projects`、`harness.image-assets`、`harness.project-files` 和 [Computer Operations](../computers/computer-operations.md) 的 `harness.computer-operations`；提供 `harness.sessions: SessionPort` 与 `harness.session-runs: SessionRunPort`。服务名称不构成访问权限边界。

## 公开查询与会话接口

| 方法 | 语义 |
| --- | --- |
| `getSessionDefaults(agentId)` | 查询该执行设备上指定 Agent 的新会话模型覆盖、启动后备值、有效默认值和 revision |
| `setSessionDefaults(agentId, modelId, expectedRevision)` | CAS 保存模型配置 ID；modelId 为 null 时清除覆盖，恢复启动后备值；初始 revision 为 0 |
| `getAgentTools(agentId)` / `setAgentTools(agentId, { toolIds, expectedRevision })` | 查询或 CAS 保存该设备上 Agent 的新会话 Computer 工具偏好；独立 revision；空数组清空 Computer 工具，其他环境由其自身定义提供 |
| `createSession(projectId, agentId, modelId?)` | 检查 Agent 和可用项目，在创建事务内按显式模型、已保存覆盖、Agent 启动默认、null 的顺序选定并复制 modelId |
| `selectSessionModel(sessionId, modelId, protocolId?)` | 保存后续 Run 默认模型；已绑定协议时必须匹配，旧 Session 不可修改 |
| `getSession(id)` / `listSessions(projectId)` | 按 ID 查询包含归档会话；项目列表只返回未归档会话，要求项目存在但目录可暂时不可用 |
| `archiveSession(id)` / `restoreSession(id)` | 幂等归档与恢复，返回 Session；归档时间使用注入时钟，不依赖项目目录、模型或凭据 |
| `listArchivedSessions()` | 跨项目归档列表，按 archivedAt 倒序、id 升序 |
| `getNode(sessionId, id)` | 查询指定 Session 内节点；不存在返回 undefined |
| `getNodePath(sessionId, id, limit?)` | 默认完整路径，null 返回空路径。指定 1–100 时只解码末段，首个节点的 parentId 指向上一段终点。校验未返回的祖先只读标识和父关系，结果从祖先排到后代 |
| `listNodes(sessionId, parentId, query?)` | 查询同父直接子节点；limit 默认 50，范围 1–100；cursor 必须是同 Session 同父的节点 ID |
| `getRun(id)` / `getRunByKey(sessionId, key)` | 按身份或会话内幂等键查询 Run |
| `listRuns(sessionId, query?)` | SQLite 先按会话、活动状态及分支筛选，再按创建时间和 ID 排序。省略 parentNodeId 包含全部历史，显式 null 只含树根。每个命中行只解析一次原生输入 |
| `listRunSummaries(sessionId, query?)` | 复用 Run 筛选，按同会话游标的创建时间和 ID 续读。[摘要投影](../web/harness-http.md#会话历史分页)直接读取标识、分支、状态、展示所需元数据和输入短标签，不装配模型快照、原生输入和回复 |
| `getRunEvents(id, afterSeq?)` | 按递增 seq 读取事件，游标默认 0、必须为非负安全整数；未知 Run 返回 undefined |
| `getRunRecords(id)` | 读取该 Run 的不可变受信原生记录；未知 Run 抛错 |
| `getRunDisplayRecords(id, query, signal)` | 只读查询同一 Run 的受信原生记录片段，供[展示投影](../web/harness-http.md#长任务回看)使用 |
| `getRunContentIndex(id, revision, signal)` | 读取同一 Run 指定修订的[内容结构索引](#执行内容结构索引)，无法提供完整结果时返回 undefined |

展示读取利用已有的 `(run_id, seq)` 索引。先取序号和 JSON 字节数，再解析选中的记录。`latest` 按正序返回最近至多 128 条请求、响应或诊断。`history` 按倒序读至多 8 条响应或诊断，使用序号定位。`record` 在相同范围内按序号取单条。批次的原生 JSON 预算为 256 KiB，单条超限时允许只读这一条。读取可取消，不改写旧记录，不生成续接状态。单个超大字段的每次翻段仍需解析其所在记录。

Session 保存 id、projectId、agentId、可空 modelId、toolSelection、historyMode、可空 protocolId、可空 archivedAt、createdAt。ConversationNode 保存 id、sessionId、parentId、原始 input、output、sourceRunId，并从来源 Run 的 nativeInput 投影 images 和 files：v1 两者为空，v2 只有图片，v3 包含图片和文件引用。节点不承载当前选中位置或全局 head。harness server API 在显式选模时先通过 Models 验证配置，并传入真实协议 ID；Session 本身不注入 Models，也不查凭据。

所有返回 Session 的入口统一提供可空 `title` 展示投影，列表读取即可获得，无须打开会话或加载历史。原生会话使用首个已接受 Run 的原始 input，按保留的 SQLite rowid 接受顺序选取，因此同时间、失败、取消、中断、后续分支和选中路径均不改变标题。旧 `dialogue-v1` 会话使用 seq 最早的根节点，不从关联不明确的旧 Run 推断。标题压缩空白，最多 120 个 Unicode 字符，超出以省略号截断；无正文时提供图片/文件数量摘要，空会话返回 null。标题读取不使用 task-template 展开正文，不写回历史或增加迁移，也不包含恢复记录、凭据和执行句柄。

## 执行内容结构索引

Session 在已有连接上登记独立迁移域 `run-content-index` v1。[派生表](../../../packages/app-harness/src/core/session/sqlite-content-index.ts) `harness_run_content_index` 以原生记录的 `seq` 为主键，保存[公开投影](../../../packages/app-harness/src/core/protocol-agents/content-index.ts)的结构。只在首次写入响应或诊断时，在同一事务内生成一行。重复提交相同记录时跳过索引写入。索引保存块的种类、定位信息、工具名、请求标识和需要独立展示的状态标记，省略正文、推理文本、工具参数和结果。最终答复归属从本轮结果节点与 `harness_native_results` 读取。投影失败或可单独回滚的索引写入失败时，原始观察仍可提交。Run 的接管与恢复仅使用原始账本。

迁移只建空表。索引查询只读，每批最多读取 32 条响应或诊断的结构和归属信息，不读取原生正文，不补建或修复索引。批次间释放连接，再次读取时复核 Run 修订及原生记录末尾序号。Session 关闭时取消并等待进行中的索引查询。

单条结构上限为 256 KiB，单轮最多 16,384 条记录且结构及响应标识合计不超过 8 MiB。索引缺行、结构无效、超过上限或读取期间记录发生变化时，整轮索引不可用。调用方仍可按页回看原生历史，避免把局部计数当成整轮总数。

[索引行为测试](../../../tests/run-content-index.test.mjs)覆盖事务回滚、幂等、结果归属、千次工具调用、只读查询、缺项与损坏、并发追加、取消与关闭等待。

## 新会话默认模型

默认值属于执行设备的 harness server，会按 Agent ID 保存，适用于该设备上所有项目及浏览器/API 调用。`SessionDefaults` 返回 `{ agentId, modelId, fallbackModelId, effectiveModelId, revision }`：modelId 是可空的持久覆盖，fallbackModelId 来自启动时只读 AgentDefinition，effectiveModelId 为覆盖或后备值，二者都不存在时为 null。保存的是本机 Models 执行配置 ID，包含连接与参数预设身份，不是目录模型定义、名称或远端 ID。

默认值在创建 Session 的同一事务读取和复制。会话选模和新会话默认值各自保存。Run 按显式输入模型、Session 已保存模型、Agent 启动默认的顺序选模，协议归本次 Run。

harness server API 及 HTTP 保存非空覆盖时检查 Models 配置存在且当前可用；Session 组件只拥有初始化数据和 CAS，不引入 Models 依赖。已保存模型后来停用、删除 Key 或删除连接时，保留引用和 revision，新会话仍复制原 ID，展示层报告不可用并允许用户重新选择，不能静默切换到后备、其他账号或目录第一项。覆盖和启动后备值均未设置时允许创建 modelId 为 null 的会话。

首次查询没有持久记录时 revision 为 0；写入与清除都提交新 revision，过期 expectedRevision 返回 `session-defaults-conflict`，不覆盖另一调用方的结果。此配置复用 Session 既有操作跟踪、业务 SQLite 连接与生命周期，没有额外 Nya 组件、数据库或项目级继承。

## Agent 工具与会话固定

Harness 的 run-state v14 和 Personal Agent 的 v20 为环境偏好、会话选择版本和 Run 的实际授权绑定增加独立记录。接受 Run 的事务再次核对 Agent、目标、工具契约、授权代次及选择版本。历史声明供查看，实际可执行范围取决于当前精确授权。普通会话维持首次声明。Personal Agent 连续会话可显式采纳新环境与 MCP 连接目标，已接受 Run 仍引用原绑定。 [环境授权与恢复](../tools/execution-environments.md) · [MCP 标识](../tools/mcp-environment.md)

正式装配从 `AgentDefinition.environmentIds` 选择[工具环境](../../tool-environments.md)，缺省使用 Computer，显式空数组不提供工具。创建事务保存不可变的 `toolEnvironments` 与工具完整定义；环境配置变更只影响新会话。[Computer 目录](../computers/environments.md#工具支持清单)按项目工作区分别取得，依次应用附着范围、[按目标保存的工具偏好](../tools/execution-environments.md)与依赖关系。`run-state` v12 增加不可变 `tool_environments_json`，旧行保留 null 并继续使用原 Computer 兼容路径。

`setAgentTools` 保存内置目录的通用偏好，先验证已知工具及明确依赖，再通过独立 revision 提交，冲突返回 `agent-tools-conflict`。按电脑保存的偏好可以选用内置目录之外的工具。

创建普通 Session 的同一业务库事务读取 Agent 的最新选择，保存工具选择及环境快照。单工作区 v2 为工具保存具体 `targetId`，多工作区 v3 还固定工作区、原名和模型别名。v1 环境继续读取。数据库禁止改写普通 Session 的 `tool_selection_json` 和 `tool_environments_json`。工具运行资源归对应执行组件，配置和快照只保存契约与身份。

新环境会话的首次 Run 使用原生 initialization v3，同时保存环境与工具快照；接受事务复核二者等于 Session 事实并再次验证当前环境契约。其后所有根、分支和重新生成复用同一 initialization。无工具能力模型继续纯文本调用。没有环境快照的旧会话保留 initialization v1/v2 与原有工具选择，历史记录 JSON 原样保留。Computer 快照恢复须匹配[现行工具契约](../tools/README.md#工具选择和历史)。非 Computer 工具只保存通用操作意图与观察，不建立 Computer 声明或 scope。

## 受信执行记录端口

| 方法 | 职责 |
| --- | --- |
| `findAcceptedRun(input)` | 在解析当前配置之前查已接受幂等键，同时验证原始输入、附件 ID 与顺序、父节点和显式模型一致 |
| `inbox` | [排队与引导](#排队与引导)的消息提交、查询、操作和调度事务 |
| `readSteers(runId, ownerEpoch, conclusion?)` | 按所有权版本取本轮尚未绑定模型请求的引导。给出结论且没有待用引导时，同一事务封闭接收并保存结论 |
| `describeImages(sessionId, assetIds)` | 准备阶段读取受信图片元数据 |
| `readFileSnapshots(sessionId, ids, signal?)` | 返回受管文件正文读取；只读取保存的快照，不重新打开项目源文件 |
| `registerRun(id, input, now, prompts, model, native)` | 原子复核并接受 Run，返回 `{ run, created }`；`native.units` 存在时经单元附着组件 `requireApprovedIn` 复核并固定到 Run |
| `loadNativeInitialization(sessionId)` | 读取首次接受后固定的 instruction/context 与工具声明 |
| `loadNativeHistory(sessionId, parentNodeId)` | 校验所选成功路径，临时物化其原生记录、绑定、快照和 checkpoint |
| `loadApplicationHistory(sessionId, parentNodeId, compactionId?)` | 从所选成功祖先链转换应用事件，并提供父上下文及各轮的非秘密模型快照；路径上有压缩边界时从最近一次的摘要开始。带 `compactionId` 时只返回该摘要消息，它必须正好覆盖 `parentNodeId` |
| `loadCompactionSource(sessionId, nodeId)` | 返回为该节点生成摘要所需的材料：路径上最近一次摘要的正文（如果有）、其后的应用事件、上下文引用和各轮模型快照 |
| `findContextCompaction(sessionId, nodeId)` | 返回覆盖该节点的已完成摘要 |
| `saveContextCompaction(record)` | 保存一条已完成的摘要并返回 `{ compaction, created }`；同一节点已有记录时返回已有的那条 |
| `getCompletedContextRef(sessionId, nodeId, runId?)` | 核对已提交成功节点，返回可作缓存键的不可变引用 |
| `startOperation(runId, operation, at)` | running 接受正常操作，cancelling 仅接受显式 cleanup:true 且 kind:operation 的清理操作。接受时保存 intent、初始记录及 started 事件，返回 true。拒绝返回 false，因引导跳过顶层工具返回 `skipped` |
| `observeOperation(runId, operationId, observation, at)` | 允许 running/cancelling 的已开始操作提交结果、错误或清理失败事实 |
| `loadRunContext(id)` | 返回已接受 Run 与项目 ID，不含运行期模型计划 |
| `getRun(id)` / `getRunExecution(id)` | 读取 Run 和执行计数/阶段 |
| `loadRunResume(id)` | 读取完整恢复记录，含初始化、祖先上下文、本轮原生记录及恢复状态 |
| `listRunResumes()` | 按创建时间和 ID 枚举活动、有游标且阶段非 model-pending 的 Run，只返回 id 与 runOwnerEpoch。显式 JSON null 也是游标，缺少字段才表示无游标 |
| `loadRunResumeState(id)` | 读取当前 Run 的恢复游标 |
| `claimRunResume(id,expectedEpoch,at)` | 事务内复核活动状态、阶段、游标和版本，提升 owner 并装配一次完整记录。使用 Computer 时同事务调用 Operations.claimRunIn，任何一步失败都回滚 |
| `saveRunResume(id,ownerEpoch,patch,at)` | 同事务固定批次、游标、清理或结算提案；重复相同 patch 幂等 |
| `getRunOperation(runId,id)` | 查询原意图与已提交观察，用于重启后复用原事实 |
| `resolvePendingTool(runId,requestId)` | 旧回答按 Run 和原调用编号查至多两个工具操作，包含已观察和重启前的操作。多条返回 `ambiguous`，仅有一条且仍为 `started` 时返回其 `operationId`，其余返回 undefined |
| `requestCancellation(id, now)` | 把 running 改为 cancelling；未知 ID 返回 undefined，终态不改变 |
| `settleRun(id, outcome, now)` | 原子保存终态和成功节点；调用前 Runtime 必须已经等待所有资源实际退出 |

`RunOperationStart` 包含 id、kind（model/operation/tool）、JSON intent、可选 records 与 tool，以及只用于通用 operation 的 cleanup:true 准入标记。Session 不解释 intent 来推断清理，模型或工具操作不能利用该标记在取消后启动。observation 的 kind 为 value/error/cleanup-failed，可携 records、checkpoint、工具事实、通用 JSON result 和失败分类；结果在现有 observation_json 中持久化，不增加事件种类。

计算工具的 startOperation 在同一业务事务中复核固定工具声明，调用 Computer Operations.acceptIn 并传入 Run 固定的 Computer 附着引用，提交 Session 意图、started 事件、计算声明和逻辑实例/工作区需求。observeOperation 同事务提交真实工具观察、图片保留以及 Operations.observeIn 的 observed 标记。事务内不等待激活、目录检查或实际工具退出；模型 operation 不创建 computer 声明。新增账本仍归各领域组件，Session 不直接读写其表。

新写入的 `tool-started`、`tool-observed` 和 `tool-failed` 事件都携带原工具操作的 `operationId`。历史事件可以没有该字段。若末条事件为旧格式的 `ask_user` 开始事件，且账本中恰有一个尚未观察的工具操作、完整调用与事件一致，读取时为该事件补出操作编号，供升级后回答。旧事件、节点与原生记录均不改写。见[提问接管与竞争测试](../../../tests/run-question-recovery.test.mjs)。

`RunOperationStart` 的可选 `parent: { operationId, requestId }` 表示这次工具调用由一段[工具脚本](../execution/run-runtime.md#工具脚本)发起。只有 Run 的输入带 `scripts` 时才接受它，登记时核对：kind 为 tool；父操作属于同一 Run，已开始、尚无观察，工具名是 `run_tool_script`，请求 ID 等于 `parent.requestId`；被调用的工具在会话固定的环境工具声明里，内置工具不能被嵌套调用。通过后 `tool-started` 事件带 `parentRequestId`，旧事件没有这个字段。

run-state v10 新增独立版本化 RunResumeState，不复活旧 Run phase 写入器。接受、模型意图、完整工具批次、工具观察/额度、清理及结算提案与恢复游标原子提交；runOwnerEpoch 是授权，写操作拒绝旧 owner。protocolCursor 由 Loop 解释，Session 只保存不透明 JSON。startOperation、observeOperation 与 settleRun 接受 ownerEpoch，缺省值只用于原 owner 兼容调用。

当前消费事实使用 Operations 的 observed:boolean 及 Session 原观察账本。下一原生请求记录与 stage=model-pending 同事务固定，是工具结果已进入请求的隐含证明；目标三态中的 incorporated 尚无独立持久字段。重复消费不增事件、计数或额度；下一响应未保存时不会从 model-pending 重发请求，任意模型阶段接续仍待独立 exchange owner。

## 接受、分支与成功结算

新 Session 使用 `native-local-v1`。`registerRun` 在事务内先检查已接受幂等键，再复核归档状态、Run 的模型和协议绑定、精确的父上下文引用、固定初始化及单元附着。图片和文件引用通过附件组件的 `retainIn` 同事务保留。首次接纳固定逻辑初始化，后续根分支和后代沿用同一份指令和工具声明。Session 的 `protocolId` 记录首次接纳的协议，各 Run 的绑定可使用不同协议。

父路径校验拒绝不存在、跨 Session、断链和循环节点。每个节点都来自已成功提交的原生 Run，并核对链节身份、绑定和记录版本。`loadApplicationHistory` 只转换指定节点的成功祖先。`loadNativeHistory` 在重组边界之前恢复应用前缀，随后重放原生记录。`getCompletedContextRef` 直接核对成功节点与上下文引用供缓存使用。`loadRunResumeState` 只读本 Run 游标，更新游标后无需构建完整恢复对象。

每次 operation 先保存 intent 和 started，再保存 observation；取消不会删除已经发生的操作。成功结算要求没有仍为 started 的操作，必须有 checkpoint 和非空、不重复且属于本 Run 的结果记录引用。事务同时写入 Run 终态、记录、执行状态、终态事件、context 链节、完整节点、结果引用及 resultNodeId；任一步失败全部回滚。重复结算返回既有终态，不创建第二个节点。

原生记录供协议续接和展示读取，操作账本保留完整的意图和观察供幂等核对。读取原生记录只额外检查 Run 是否存在，重复登记意图无需取回观察正文。写入一批记录时先核对输入图片，缺少的引用只查询本 Run 的工具图片数组一次，仍逐条核对标识、摘要、大小和媒体类型。跨版本兼容与存储取舍见[正文读取决策](../../../.agents/notes/implemented/simplification/2026-12-23-harness-record-storage.md)。

## 上下文压缩边界

`run-state` v16 新增 `harness_context_compactions`，并在 `harness_runs` 增加可空的 `compaction_id`。每条压缩记录是一个成功节点的已完成摘要：覆盖的节点（每个节点最多一条）、该节点的上下文引用、摘要正文（非空，最多 32 KiB）、总结指令版本、生成摘要的模型配置身份、压缩前的上下文估算和摘要估算。表受不可变和保留触发器保护；`compaction_id` 不可修改，并约束为非空时 `application_prefix = 1`。迁移只增加表和可空列，不改写旧数据。进行中的摘要不入库，由[上下文压缩组件](../execution/context-compaction.md)持有。

压缩沿用切换模型时已有的 `application_prefix` 边界，只改变前缀的内容。带 `compaction_id` 的 Run 以一条用户角色的摘要消息为前缀，不再是父路径的全部应用事件；初始指令和工具声明照常保留。节点、原生记录和事件都不改写，压缩只决定下一次模型请求加载哪些内容。

历史组包规则是 [`history-boundary.ts`](../../../packages/app-harness/src/core/session/history-boundary.ts) 中的两个纯函数，`loadNativeHistory`、`loadApplicationHistory`、`loadCompactionSource` 和重启恢复（`loadRunResume`）都经它们取得前缀，因此新 Run 准备、后代续接和重启恢复得到相同的内容：

- `applicationSpan(steps)`：应用历史从路径上最近一个压缩边界的摘要开始，加上边界 Run 及其后的应用事件；没有压缩边界时是全部事件。
- `nativeSpan(steps)`：原生续接从最近一个 `application_prefix` 边界开始重放记录。该边界带压缩时前缀只有摘要；不带压缩（切换模型）时前缀是它之前那段路径的应用历史，其中更早的压缩边界同样生效。

`saveContextCompaction` 在事务中核对会话未归档且为原生历史模式、覆盖节点是本会话的成功节点、上下文引用与该节点一致，并校验摘要与版本；同一节点的并发保存保留先提交的记录。归档后完成的摘要在这里以 `session-archived` 被丢弃。`registerRun` 接受带 `compactionId` 的 Run 时核对：必须同时带 `applicationPrefix`，记录属于本会话，覆盖节点等于本次 Run 的父节点，覆盖的上下文引用等于 `parentContextRef`；任何一项不符以 `invalid-history` 拒绝。读取路径时还会核对边界 Run 的摘要确实覆盖它被接受时的父上下文。

应用历史返回的 `modelSnapshots` 始终包含整条路径上各轮的快照：摘要由它们的内容生成，提供方的账户范围和端点规则继续对全部祖先生效。

公开的 Run 带可选的 `compactionId`。摘要正文不随 Run 返回，经 `SessionPort.getContextCompaction(sessionId, id)` 单独读取；`findContextCompaction(sessionId, nodeId)` 按覆盖节点查询。

## 排队与引导

Session 在 `apply` 登记 [run-inbox v1](../../../packages/app-harness/src/core/session/sqlite-inbox-schema.ts)。[消息账本](../../../packages/app-harness/src/core/session/sqlite-inbox.ts)使用 `harness_run_inboxes` 保存每条执行链的当前成功节点、正在执行或上一次结算的 Run、暂停原因和修订号。`harness_inbox_runs` 记录各轮所属的执行链，`harness_inbox_messages` 保存原始提交、投递顺序及处理状态。首次投递用运行中或已成功的 Run 建立队列，之后从该链任何已绑定的 Run 均可定位同一队列。同父并行的 Run 互不接续。没有投递的历史无需补数据。

同一会话内按幂等键查原始提交，相同请求返回同一消息的当前状态，修改原始目标、输入、模型选择或有序附件后复用键会报冲突。新队列消息固定提交时显式选择的模型 ID，缺省时取会话模型，再取该链当前或上一轮的模型。入队事务一并保留[图片](../images/image-assets.md)与[文件快照](project-files.md)。操作按修订号校验，只有仍在等待的排队消息可改文字、撤回，或提升为当前 Run 的纯文本引导。提升保留消息 ID，顺序按实际提升时间重排。快照包含已建立的队列、等待或准备中的排队消息及引导，可通过原幂等键单独查回已绑定或撤回的消息。

[Run 组件](../execution/run.md)使用 `ready`、`claim` 和 `block` 调度。领取队头时核对前一轮身份，使用当前成功节点作为父节点。`registerRun` 事务复核领取的消息、修订号和完整输入，在同一提交中绑定 Run、转交附件并占用该链。直接发送带 `onlyIfIdle` 时，同父已有活动 Run 或待发消息会拒绝。队列排空后从其最新成功节点普通发送仍沿用原执行链。结算成功时新节点与队列位置一起提交。有待发消息的前驱失败、取消或中断时保留原位置并暂停。准入失败也暂停，已领取但没有绑定证明的准备在重启后须显式恢复。提交后通过 `harness.inbox.changed` 提醒调度方重新查询。

结算已提交但回执丢失时，幂等确认会对仍有待发消息的链再次发送调度通知，不重复写入终态或节点。若前驱的实际退出无法确认，`failedExit` 在事务内复核前驱和等待队头，将该链标为 `exit-unconfirmed`。用户只能撤回剩余消息。最后一条撤回或服务重启都不会解除此标记，也不会改写 Run 结果。

[Steer 事务](../../../packages/app-harness/src/core/session/sqlite-steers.ts)只接受发往本链当前运行中、尚未进入清理的 Run 的纯文本。顶层工具写入意图前遇到引导，事务在 `harness_skipped_tools` 保存跳过决定，并仅追加一次 `tool-skipped` 事件，不登记外部操作。已登记操作仍按原身份查回，工具脚本内部调用不在此处截断。读取引导后状态为 `preparing`，写入模型意图的事务校验 `steerIds` 顺序并绑定为 `bound`。准备后新到的消息留在下一次读取。成功观察响应记为 `responded`，表示模型返回了响应。无成功观察的已绑定请求记为 `unknown`，结算时尚未绑定的引导记为 `undelivered`，两者均不自动重发。

[消息账本测试](../../../tests/inbox-ledger.test.mjs)覆盖同链顺序、幂等、竞争、归档、跳过与中断恢复、附件过期和事务回滚。

## 表、通知与资源归属

`run-state` v13 在 `harness_runs` 中保存不可变的 `application_prefix` 和 `estimated_input_tokens`。旧 Run 默认使用原生历史，输入估算缺省，无需改写旧 JSON。该组件拥有 `harness_context_compactions`、`harness_run_resumes`、`harness_agent_tool_settings`、`harness_session_defaults`、`harness_sessions`、`harness_runs`、`harness_nodes`、`harness_run_events`、`harness_native_initializations`、`harness_native_records`、`harness_run_operations`、`harness_native_contexts`、`harness_native_results` 的领域规则。节点、原生记录和恢复链受不可变约束保护。SQLite 连接与排他锁归[存储组件](../infrastructure/local-sqlite.md)。

每次 Run 变更提交后发送 `harness.run.changed`，载荷为 sessionId、runId、revision。监听失败只记录警告，不回滚已提交事实。原生记录可能含签名、加密续接和工具原生 ID，属于受信恢复面；浏览器必须使用白名单投影。Key、认证头、凭据引用和运行句柄不得写入历史。

工具读取图片的 `observation.tool.images` 在同一观察事务通过图片组件 retainIn 保留，所有者键为 `run-tool:<runId>:<operationId>`；失败事务不保留图片或半份观察。随后增量原生请求可引用同 Run 已观察图片，资源元数据必须与受信输入或已保存观察一致。tool-failed 同样保留清理失败时已有的工具 result/images，工具名称必须与 started 意图一致。普通操作还可在 observation.result 保存版本化 JSON 事实，例如实际进程清理结果，并附在 operation-observed/failed 内部事件；不保存实时进程对象。浏览器只接收 HTTP 白名单投影的进程退出字段。

## 关闭、恢复与兼容

Effect 先停止新调用，取消并等待图片及文件搜索/预览/准备/读取的包装调用退出，再等待已接受的记录操作，包括新会话默认值写入、尚在项目检查中的 Session 创建、归档/恢复及附件续期。包装调用同时观察 result/done；done 清理失败必须上报，不能因底层结果悬空而无限等待。图片与文件组件在 Session 之后清理。组件不负责取消模型或工具；Nya 的依赖关系让执行消费者先退出。

打开记录实现时，保留带有效恢复状态的 response/cleanup/settling 活动 Run 供 Run 组件提升 owner 后接管。没有新恢复凭证的旧 Run、未保存模型响应的 model-pending 在事务内结算 interrupted，追加中断事件和 revision，不重发模型或未知工具，也不生成成功节点。已留下 worker scope 的 interrupted Run 由 Operations 独立协调耐久取消及真实排空。清理失败或状态写入故障不能被普通取消覆盖；失败、取消、interrupted 的原生诊断可读但不能作为继续节点。

旧 `dialogue-v1` Session 保留查询，历史 turns 迁移为不可变节点。旧模型快照和事件 JSON 保持原样。`bashCalls` 和 `bash-*` 只在读取时归一化。已接纳 Run 按其快照和 `application_prefix` 恢复。切换 API 或换 Key 的应用历史组包用于后续新 Run，转换边界见[会话树](../../session-conversation-tree.md)。

## 验证

[Agent 工具测试](../../../tests/agent-tools.test.mjs) 验证混合选择、空配置、Agent 隔离、CAS、原子复制、重启、关闭等待、不可变会话快照及工具图片观察与引用的事务保留。

[Session 生命周期](../../../tests/session.test.mjs) 验证关闭等待与替换后事实保留；[新会话默认模型](../../../tests/session-defaults.test.mjs) 验证创建复制、显式优先、Agent 隔离、CAS、无效引用保留、重启与关闭等待；[原生 Session](../../../tests/native-session.test.mjs) 验证列表标题、首次失败、分支与同时间接受顺序、Unicode 截断、重启、协议固定、父引用复核、原生记录不可变和事务回滚；[HTTP](../../../tests/harness-server-http.test.mjs) 验证未加载历史的标题投影与文件摘要；[原生协议](../../../tests/native-protocol-agents.test.mjs) 验证纯图片标题；[会话树](../../../tests/conversation-tree.test.mjs) 验证并发兄弟、路径隔离、结算与取消竞争；[迁移](../../../tests/conversation-migration.test.mjs) 验证旧标题来源与历史不改写，[多项目](../../../tests/multi-project.test.mjs) 与[Apply Patch 循环](../../../tests/apply-patch-loop.test.mjs) 验证旧数据、重启和不重放副作用。统一执行 `npm run check`。

## 用户级 Skill

[Run 输入](../execution/run.md#用户级-skill)中的可选 Skill 数据与任务原文同事务保存，既有记录无需迁移。开始工具操作时，按已接受 Run 的目录、写入能力和固定的环境声明校验 [Skill 工具](../execution/run-runtime.md#用户级-skill)。提交的原文随工具意图保存，实际返回值沿用原观察记录，外部环境的授权快照不随 Skill 变化。

## 图片输入与引用

`importImage(sessionId, bytes, signal?)` 和 `getImage(sessionId, assetId, signal?)` 返回 OwnedCall；`renewImages(sessionId, assetIds)` 续期草稿，所有入口先验证 Session。受信 `describeImages` 在准备时取得服务端元数据；Run 接受事务调用图片组件 `retainIn`，核对不可变元数据并写入不透明 Run 保留凭证。已接受失败/取消 Run 同样保留输入。图片字节、读取与 GC 归[图片组件](../images/image-assets.md)。

原生 v2 请求的顶层 resourceRefs 保存到独立列，Session 校验其与本 Run 已接受图片一致；不解释 payload 中的协议图片块。幂等比较包含图片 ID 和顺序，重复接纳不会重复保留或重新检查已接受输入的草稿期限。

## 项目文件引用

Session 对外提供 openProjectFileTree、readProjectFileTreePage、closeProjectFileTree、onProjectFileTreeRetired，以及 searchProjectFiles、previewProjectFile、readPreviewAsset、prepareProjectFiles、getFileSnapshot、renewProjectFiles，先验证会话，再调用 [Project Files](project-files.md)。受信 session-runs 提供 readFileSnapshots，Run 准入等待读取和实际退出。树游标和文件搜索/读取句柄归 Project Files；Session 固定项目，跟踪并在关闭时取消、等待包装调用与自己接纳的游标。关闭树入口幂等且不重新读取会话；HTTP actor 不能由请求体或头部改写。

项目目录、搜索和当前文件预览只读取所属项目，允许旧 `dialogue-v1` 及归档会话使用。此例外不开放旧会话的快照、图片或原生恢复入口；文件准备、图片导入和 Run 继续遵守原生会话及归档只读限制。旧格式资源限制返回带 code 的 `legacy-session-readonly`，HTTP 映射为 409，不退为通用 500。

NativeRunInput v3 保存文件引用及顺序，v1/v2 读取时 files=[]，旧 JSON 不改写。Run 和节点投影返回 files 元数据；正文经单独的会话作用域接口读取。接受事务复核引用 ID、项目及元数据，并调用同步 retainIn，与图片及 Run 一起提交。已接受失败/取消/interrupted 仍永久保留。新表归 project-files 迁移域，文件引用不增加 run-state 迁移；会话归档使用 v7，新会话默认模型使用 v8。

## 归档与恢复

归档事务检查 running/cancelling Run，存在活动记录返回 `session-has-active-runs`，待发或准备中的排队消息返回 `inbox-session-pending`。归档不主动取消工作。Run 接受事务在幂等检查后复核 archivedAt，与归档串行裁决。已接受幂等请求仍返回原 Run，冲突仍报错。准备后拒绝的 program 由 Run 清理并等待退出，不发布节点或保留资源。重复归档保留原时间，恢复清空时间。归档后选模和新 Run 返回 `session-archived`。旧 dialogue-v1 也可归档和恢复，恢复不解除旧格式只读限制。

归档不改历史、协议绑定、节点、原生记录、图片和文件快照。图片导入/文件准备在准入时拒绝归档会话，已开始的草稿操作继续按原生命周期退出；历史查询、附件读取和草稿续期保持可用。归档/恢复通过现有 track 操作管理，组件关闭等待已接受写入。

[会话树测试](../../../tests/conversation-tree.test.mjs) 覆盖幂等、并发裁决、取消实际退出、准备清理和重启；[Session 生命周期测试](../../../tests/session.test.mjs) 覆盖归档写入关闭等待；[迁移测试](../../../tests/conversation-migration.test.mjs) 验证旧数据保持只读。

### 项目工作区选择

Anybox Harness 的 run-state v15 保存会话创建时选定的工作区 ID、修订、名称与路径。创建会话可一起提交 `workspaceIds` 和 `projectWorkspaceRevision`，服务端在同一事务中校验项目修订、工作区归属与可用工具授权。主工作区总会纳入，旧客户端省略这两个字段时沿用原有单机行为。多工作区的工具声明在会话内固定，项目成员调整后从新会话选择。接受 Run 的事务再次核验绑定和授权，并为使用中的附加工作区登记占用。终态解除项目配置的占用，尚待核实的 worker 操作保留其耐久身份和原路径。[项目工作区与发布示例](../../harness-project-multiple-computers-design.md)
