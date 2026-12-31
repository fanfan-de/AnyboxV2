# harness server HTTP 适配组件

[宿主模块](README.md) · [通用监听器](web-frontend.md)

`packages/app-harness/src/http/harness-http.ts` 的 `createHarnessServerHttpComponent(root, agents, integration?)` 创建 `harness-http`，提供 `harness.http: HarnessServerHttpHandler`。它是 harness server 安装的一部分，不持有监听端口。业务实现没有必需宿主依赖；可选集成来源以 `inject` 和 `resolve(deps)` 声明本轮适配端口：Anybox 注册适配消费 `app.activity` / `host.access`，独立服务消费自己安装的 `harness.access`。依赖撤销关闭旧代适配器及观察，再由 Nya 重绑。受信请求入口同步从根捕获当前 Session、Run、Projects、Models、Prompt 和单元附着服务快照，缺失服务只影响对应业务。Agent 列表为只读配置。

`HarnessServerHttpIntegrationSource` 的 `inject` 列出本轮集成依赖，`resolve(deps)` 返回 `HarnessServerHttpIntegration`。其中 `directoryPicker?: DirectoryPickerPort | null` 明确区分本代已选服务、禁用和独立装配：Anybox 注册声明 optional `system.directory-picker@^1.0.0`，取得时才将 `host.directory-picker` 加入条件 inject 并传入本轮 deps 的服务；未取得时传入 null，明确关闭此能力。即使根上有其他消费者持有的目录服务，也不能回退读取该服务或跨版本使用。undefined 仅保留独立或嵌入装配原有的根快照读取，不替代 Anybox 的能力选择。目录提供方按消费者装配、最后释放时等待实际退出，不属于常驻 HTTP 或应用业务层。

内部 `createHarnessServerHttpHandler`、`models-api.ts` 负责业务路由、DTO、图片/文件、Models 管理和通知 SSE，`validation.ts` 保留 Prompt revision 等业务输入转换；不创建额外组件。每次调用固定该代服务；重启不重放旧请求。Run 通知订阅由此组件持有，通用监听器不导入任何 Anybox Harness 服务。

HTTP 与[进程内 API](../../../packages/app-harness/src/core/index.ts) 通过 [forwardCommands](../../../packages/app-harness/src/core/commands.ts) 共享 Projects、Session 和 Run 中参数与返回值完全相同的调用。HTTP 在单次请求内取同一份服务快照，进程内 API 在每次调用时从根取得当前服务。转发保持原接收对象、取消信号及 `OwnedCall` 的两个出口。需要补充操作者身份、校验模型或处理专属错误的入口各自适配。

浏览器轨迹由 `session-view.ts` 挂载 `trajectory-view.ts`，默认以连续角色表展示本会话全部 Run，提供三通道时间轴、折叠、搜索和行明细。纯函数 `trajectory.ts` 复用 `run-trace.ts`、`tool-trace.ts` 的真实步骤与工具事实，模型内容只消费匹配 Run/协议的 `/view` 白名单投影。`session-client.ts` 用共享两个并发槽按活动、聚焦和可见运行读取事件/视图，非空搜索逐步补读其余运行，终态复用缓存；实时刷新保留选中行、折叠与独立滚动位置。旧记录缺失值不推断、未观察操作和中断恢复不伪造退出时间，取消及清理失败仍展示真实工具结果和部分补丁变更。没有新 HTTP 路由、Nya 组件、恢复语义或原生记录格式。行为入口为 `packages/app-harness/tests/trajectory.test.mjs`、`tests/run-trace.test.mjs`、`packages/app-harness/tests/tool-trace.test.mjs`、`tests/session-view.test.mjs` 和 `tests/session-client.test.mjs`，说明见[Web 客户端设计](../../web-client-design.md)。

Thread 对话和轨迹明细共同使用四协议各自的内容组件，正文及可公开推理文本复用内部 `web/markdown.ts` 渲染 CommonMark/GFM；用户输入、协议状态和工具事实保留原文。解析器由 `scripts/build-web-vendors.mjs` 打包为同源、无运行期导入的 ESM，许可证随 dist 发行，通过应用精确资源图校验。渲染仅创建固定标签与文本节点；HTML 按字面显示，HTTP(S) 链接复用来源 URL 校验，远程图片只显示链接。引用使用 Markdown 源位置添加编号，实体、代码或链接边界的编号放在相应节点之后，并保留来源列表；无位置的安全引用作为块级来源。代码提供复制，宽表格与代码在块内滚动。展示升级不新增 Nya 组件、HTTP 路由或原生持久格式。细节及 `tests/session-view.test.mjs` 验证入口见[Web 客户端设计](../../web-client-design.md)。

Anybox 接入时请求按注册归属获得 Activity 租约；独立监听器直接管理请求，不安装宿主活动服务。已接受 Run 使用 retainUntil(waitRun) 保留到实际退出；关闭监听器不取消 Run。SSE/等待/目录/资源请求响应监听器 signal，OwnedCall 等待 result/done。目录浏览保留自己的观察租约，绑定认证令牌和创建它的服务代；新建目录使用该会话捕获的创建端口，不跨组件重启转交写入。创建请求同样响应断开、令牌撤销和关闭，并等待文件系统操作及清理实际退出。业务 DTO 不暴露恢复句柄、凭据或 execution。

Effect 停止新业务，取消并等待受管资源请求和 SSE、释放目录浏览句柄及通知订阅。普通已接受写入完成真实提交；整根退出仍由宿主先关闭准入与 HTTP，再交由 Nya 卸载领域资源。关闭失败保留诊断。

应用独立入口 `createStandaloneHarnessServer()` 复用相同业务装配，自行在 `http/server.ts` 持有监听、拥有者认证、实例校验、旧路由别名、单元自认证入口与请求排空。其关闭将 HTTP 排空和唯一根清理并行等待；配置和命令见[独立业务服务](../../application-standalone-services.md)。HTTP/认证实现没有提取为公共模块。

验证：`tests/application-optional-capabilities.test.mjs` 覆盖可选目录的显式禁用与跨版本隔离；`harness-server-http.test.mjs`、`remote-harness-server.test.mjs`、`products-api.test.mjs`、`products-host.test.mjs`，根入口 npm run check。

## 无界面服务器的安装检查

已安装应用的[执行入口](../../../packages/app-harness/src/package/execution.ts)导出 [`setupServer`](../../../packages/app-harness/src/package/server-setup.ts)。宿主显式调用时，Harness 按宿主提供的执行数据库路径和应用私有目录生成执行配置。私有目录内分别保存图片和 Models 配置、旧库及目录缓存。[系统凭据库](../models/vault.md)的命名空间由该目录的绝对路径稳定派生。更换目录会改变命名空间，迁移时须核对凭据。安装检查本身不启动应用、不写业务数据。

| 检查 | 结果含义 |
| --- | --- |
| `endpoint` | 接受 HTTPS 根地址，只有显式 `127.0.0.1` 或 `[::1]` 允许 HTTP。向该地址发送一次不带凭据的 `HEAD /api/v1/instance`，不跟随重定向。401 只表明未授权请求被拒绝，须经设备配对确认实例。未收到响应时应在启动后检查监听地址、代理和证书。 |
| `vault` | Linux 通过 `busctl` 查询当前用户 Secret Service 的默认集合及其锁定状态，不激活服务、解锁或读取条目。集合锁定、缺失或服务不可用时检查受阻。缺少检测工具时报告未知。即使集合未锁定，也须另行验证服务账户能在无人登录重启后完成模型调用。 |

[配置检查测试](../../../packages/app-harness/tests/server-setup.test.mjs)覆盖地址限制、配置信息隔离、锁定和缺失状态、重定向拒绝及请求取消。

## API：项目、会话与 Run

以下路径统一以 `/api/v1/apps/agent` 为前缀（旧 `/api/v1` 为兼容别名），动态 ID 经 URL 编解码。

| 方法 / 路径 | 输入或行为 |
| --- | --- |
| `GET /agents` | 可选 Agent ID 列表 |
| `GET /agents/:id/session-defaults` | 该设备与 Agent 的新会话默认模型，返回 modelId、fallbackModelId、effectiveModelId 和 revision |
| `POST /agents/:id/session-defaults` | `{ modelId: string \| null, expectedRevision }`；保存可用模型配置覆盖，null 恢复启动后备值，expectedRevision 为非负安全整数 |
| `GET /tools` | [Computer 通用工具目录](../tools/README.md#工具选择和历史)，包含稳定 `toolId`、版本、调用名 `name`、功能类别、声明、依赖与可选状态 |
| `GET /agents/:id/tools` | 该设备 Agent 的 `{ agentId, toolIds, revision }`；尚无保存记录时使用默认工具选择 |
| `POST /agents/:id/tools` | `{ toolIds: string[], expectedRevision }`；已知工具和依赖校验，CAS 保存，空数组明确关闭工具；冲突返回 agent-tools-conflict |
| `GET /projects` | 项目列表 |
| `POST /projects` | `{path}`，目标端绝对目录，经 Projects 校验、规范化和登记 |
| `POST /projects/directories/browse` | `{action:"open",path?,query?,showHidden?}` 预留会话；`{action:"page",browseId,page}` 分页浏览 |
| `POST /projects/directories/close` | `{browseId}`，幂等关闭并等待清理 |
| `POST /projects/directories/create` | `{browseId,name}`，在已读取且属于当前认证调用方的目录下创建一个子目录，返回 201 与 `{path}`；不登记项目 |
| `GET /projects/:id/workspaces` | 项目配置修订和已核验的具名工作区，主工作区排首 |
| `POST /projects/:id/workspaces`、成员的 `/:workspaceId/rename` 与 `/:workspaceId/remove` | 使用请求 ID 和预期修订添加、改名或移除附加绑定，目标设备核验新增目录 |
| `GET /projects/:id/sessions` | 项目下未归档会话 |
| `POST /sessions` | `{ projectId, agentId, modelId?, workspaceIds?, projectWorkspaceRevision? }`；创建事务按显式模型、已保存 Agent 覆盖、启动后备值复制 modelId |
| `GET /sessions/archived` | 跨项目归档列表，按归档时间倒序 |
| `GET /sessions/:id` | 会话 DTO |
| `POST /sessions/:id/archive`、`POST /sessions/:id/restore` | `{}`；幂等归档 / 恢复，归档要求没有活动 Run |
| `POST /sessions/:id/model` | `{ modelId }`，持久选择配置并校验协议 |
| `GET /sessions/:id/nodes` | 必填 `parentNodeId`，根用 `root`；可选 `cursor`、`limit`（1..100，默认领域值 50） |
| `GET /sessions/:id/nodes/:nodeId` | 查询一个完整节点 |
| `GET /sessions/:id/nodes/:nodeId/path` | 查询该节点成功祖先路径，`nodeId=root` 表示空路径。可用 `limit` [分段读取](#会话历史分页) |
| `GET /sessions/:id/nodes/:nodeId/compaction` | 该节点的压缩状态：`none`、`running`、`completed`（含不带正文的摘要元数据）或 `failed`（`code: context-compaction-failed` 及固定 `category`） |
| `POST /sessions/:id/nodes/:nodeId/compaction` | `{}`；幂等启动摘要生成并立即返回状态，已有摘要时返回它，进行中时加入 |
| `POST /sessions/:id/nodes/:nodeId/compaction/cancel` | `{}`；取消进行中的生成，在模型调用实际退出后返回状态；已完成的摘要不删除 |
| `GET /sessions/:id/compactions/:compactionId` | 摘要元数据与正文；不属于该会话时 404 |
| `GET /sessions/:id/runs` | 可选 `status=active`、`parentNodeId`（根用 `root`）。加 `summary=1` 读取[摘要页](#会话历史分页) |
| `GET /sessions/:id/runs/by-key/:key` | 按已接受幂等键只读查询 |
| `POST /sessions/:id/runs` | `{ parentNodeId, input, images?: [{ assetId }], files?: [{ snapshotId }], idempotencyKey, modelId?, questions?: boolean, onlyIfIdle?: boolean }`；显式父节点 ID 或 `null`；文本/图片/文件至少一项非空，附件由 Session 校验和原子保留。`questions: true` 表示提交方能回答[向用户提问](../execution/run.md#向用户提问)，只在服务声明 `user-questions.v1` 时发送。`inbox.v1` 支持 [空闲复核](../execution/run.md#inbox-调度) |
| `GET /sessions/:id/inbox` | `inbox.v1` 返回 `{ inboxes, messages }`，含队列位置、运行目标、暂停原因、修订号、待发消息和引导状态 |
| `POST /sessions/:id/inbox` | 提交 `{ delivery, input, idempotencyKey }` 和目标，返回消息回执。`queue` 必须在 `runId` 与 `inboxId` 中指定一个目标，可带 `modelId`、`images`、`files`、`questions`。`steer` 必须指定当前 `runId`，只接受最多 16 KiB 的 UTF-8 文本 |
| `GET /sessions/:id/inbox/by-key/:key` | 按原提交键查回状态，未找到返回 404。同键不同提交返回 409 |
| `POST /sessions/:id/inbox/actions` | 提交 `{ action, id, revision }`，返回最新快照。消息操作有 `edit`（提供 `input`）、`withdraw` 和 `promote`（提供当前 `runId`）。`resume` 使用队列 ID 和修订号。修订不匹配或状态已变化返回 409 |
| `POST /sessions/:id/images` | 单图二进制流；返回 201 与受信 `ImageRef`，不接受远端 URL 或本地路径 |
| `GET /sessions/:id/images/:assetId/content` | 核对会话归属后读取原字节，返回真实 MIME，拒绝跨 origin / cross-site 请求 |
| `POST /sessions/:id/images/renew` | `{ assetIds }`（最多 8 项）；返回 `{ valid, invalid }`，不复活已过期图片 |
| `GET /runs/:id` | 已提交 Run 状态 DTO |
| `GET /runs/:id/view` | 原生白名单视图，运行中可为 provisional，结束后为 committed。另支持[长任务回看](#长任务回看)查询 |
| `GET /runs/:id/events` | 可选非负安全整数 `afterSeq`，默认 0。多工作区工具轨迹包括原工具名、Run 固定的工作区名称及目录。[工具脚本](../execution/run-runtime.md#工具脚本)里发起的调用，其 `tool-started` 事件带 `parentRequestId`，值是所属 `run_tool_script` 调用的请求 ID。因引导跳过的调用只出现 `tool-skipped`，提供 `requestId`、`operationId` 与调用摘要，不计入已执行工具 |
| `GET /runs/:id/wait` | 可选 `timeoutMs`（0..25000，默认 25000）；返回 `{ done, timedOut, run }` |
| `POST /runs/:id/cancel` | `{}`；请求取消并返回当前状态，实际结束由 wait/查询确认 |
| `POST /runs/:id/questions/answer` | `{ operationId, answer }`，使用 `tool-started` 给出的操作编号，落库后返回 `{ operationId, requestId, answer }` |
| `POST /runs/:id/questions/:requestId/answer` | 兼容旧客户端，接收 `{ answer }`。调用编号在该 Run 内唯一且操作仍待答时，落库后返回 `{ requestId, answer }`。有歧义返回 409 `question-ambiguous` |
| `GET /changes` | 重复 `sessionId` 参数，订阅 1..4 个不同会话的 SSE；除 `run-changed` 和协议视图外，还发送压缩状态提示 `compaction-changed`，以及仅含 `sessionId` 的队列刷新提示 `inbox-changed` |

能够转交回答的装配在 `/instance` 的能力中声明 `user-questions.v1`。没有这项能力时，Run 请求里的 `questions` 不生效，也不开放回答路由。新旧服务沿用这项声明。具体回答方式由提问事件确定。有 `operationId` 时客户端将它原样放入请求体，失败后不改用调用编号重发。旧事件缺少此字段时，只能使用可安全编码为单一路径段且未见复用的 `requestId`。工具结果和失败事件带回对应操作编号，旧记录的读取规则见 [Session](../sessions/session.md)。

两个接口都要求 `answer` 去掉首尾空白后为 1..16384 UTF-8 字节，不含 NUL。相同操作的并发同文提交共享确认。不同答案冲突返回 409 `question-answered`，无对应等待返回 409 `question-not-pending`，Run 不存在返回 404 `run-not-found`，无法确认写入返回 503 `question-unavailable`。详见 [RunRuntime](../execution/run-runtime.md#向用户提问)和 [HTTP 回归测试](../../../tests/harness-server-http.test.mjs)。

目录浏览公开 DTO、分页上限、错误码与生命周期见[项目目录选择](../../project-directory-picker.md)。API v1 的 projects.browse 能力由实际 Projects 配置决定；浏览会话绑定认证令牌，目录操作不写项目表。旧无认证测试宿主保留的原生 pick 路由不属于生产浏览流程。

等待超时只取消本次 waiter，不取消 Run；HTTP 断开也是如此。兄弟 Run 可以并发，浏览器必须选择明确父节点，服务端不推断 head。幂等恢复、成功节点创建条件及旧 Session 只读规则见 [Session](../sessions/session.md) 与 [Run](../execution/run.md)。

新会话默认值由现有 Session 组件持久保存，不属于 Models 目录或浏览器偏好。保存非空值时 HTTP 捕获的 Models 服务检查配置存在且当前可用；已保存默认后来停用或删除时，查询与新会话创建保留其 ID，不静默换模型。未知 Agent 或新保存的模型返回 404；不可用模型返回 `409 model-unavailable`，过期 revision 返回 `409 session-defaults-conflict`，非法字段或缺失 modelId/revision 返回 400。revision 初始为 0，保存及清除均递增。默认变更只影响之后新建的会话。已有会话可显式选模，单次 Run 可覆盖会话选择。

## API：单元附着

以下路径只使用 `/api/v1/apps/agent` 前缀，没有旧 `/api/v1` 别名；Web 尚未接入（U1 第 5 步）。拥有者侧路径使用设备令牌：

| 方法 / 路径 | 输入或行为 |
| --- | --- |
| `GET /units/attachments` | 附着记录列表，含本机自动附着；不含附着码或凭证 |
| `POST /units/attach-codes` | `{ unitKind, scope, ttlMs? }`；记录 pending 附着并返回 201 与一次性 `code`；种类与作用域不一致或 ttl 非整数返回 400 |
| `POST /units/attachments/:id/revoke` | `{}`；远端附着幂等撤销并递增 epoch；本机附着返回 `409 unit-attachment-local`，未知 ID 返回 404 |
| `POST /projects`（既有路由） | 新增可选 `computerAttachmentId`：把项目绑定到该 Computer 附着，路径由单元解析；缺省为组合的默认绑定。Project DTO 带主工作区的 `computerAttachmentId` 及工作区数量 `workspaceCount` |
| `GET /units/local-computer/attachments` | 本机 worker 的附着记录及连接状态，经 `computer.local-worker-control` 回环转发；远端 Computer 形态没有该服务时返回 503 |
| `POST /units/local-computer/attachments` | `{ harnessUrl, code, ceiling }`；本机 worker 消费另一台 harness server 的附着码并设定目录与工具上限，返回 201；远端返回的 `unit-*` 错误码按附着错误映射，地址非法返回 400，不可达返回 502 |
| `POST /units/local-computer/attachments/:id/revoke` | `{}`；本机 worker 撤销自己的远端附着并删除凭证；`local:computer` 返回 409，未知返回 404 |

单元侧路径 `/units/unit/*` 在应用注册中声明为自认证前缀：通用监听器不要求设备令牌，也不接受设备令牌，以 `principal: 'unit'` 交给本组件。除 `attach` 外都以 `Authorization: Unit <attachmentId>:<credential>` 认证，并要求 `X-Anybox-Instance-Id` 等于本实例；凭证错误返回 `401 unit-credential-invalid`，附着已撤销返回 `409 unit-attachment-state`。

| 方法 / 路径 | 输入或行为 |
| --- | --- |
| `POST /units/unit/attach` | `{ code, unitKind, unitId, contractVersion, capabilities?, ceiling }`；消费附着码，返回 201 `{ attachment, credential, instanceId }`，凭证只返回这一次 |
| `GET /units/unit/poll?unitId&bootId&platform&architecture&waitMs` | 长轮询领取请求，最长 30 秒；返回 `{ requests: [{ requestId, kind, payload }] }`，无请求时为空数组；断开不领取 |
| `POST /units/unit/replies` | `{ bootId, replies: [{ requestId, value } \| { requestId, error: { code, name?, message?, category? } }] }`，上限 32 MiB；未知 requestId 忽略 |
| `POST /units/unit/bytes?scope=<sessionId>` | 字节通道：请求体为图片原字节，`Content-Type` 为允许的图片类型，`X-Anybox-Sha256`、`X-Anybox-Byte-Length` 声明摘要与长度；经 Session 导入为该会话的草稿资源，摘要或长度不符返回 `409 bytes-mismatch`，成功返回 201 `{ assetId, sha256, byteLength, mimeType }`，单元在回执中引用它 |
| `POST /units/unit/revoke` | `{}`；单元侧撤销自己的附着 |

## API：项目文件快照

以下路径也使用 `/api/v1/apps/agent` 前缀。所有读取与准备均经 Session 验证归属，GET 也检查 Origin 与 Sec-Fetch-Site；浏览器不能提供绝对路径。

| 方法 / 路径 | 输入或行为 |
| --- | --- |
| `POST /sessions/:id/project-files/tree/open` | `{ path }`；空路径为项目根，返回目录第一页 |
| `POST /sessions/:id/project-files/tree/page` | `{ cursorId, page }`；游标绑定会话及受信 actor |
| `POST /sessions/:id/project-files/tree/close` | `{ cursorId }`；取消并等待游标退出 |
| `GET /sessions/:id/project-files/search` | 可选 `q`，返回相对 paths 和 incomplete |
| `POST /sessions/:id/project-files/preview` | `{ path, range?: { start, end } }`，有界当前内容预览；不保存快照 |
| `GET /sessions/:id/project-files/asset` | 已认证的[客户端网关](client-gateway.md#独立文件预览)按会话读取单个[预览资源](../sessions/project-files.md#文件预览资源)。`entry` 是项目内入口，`path` 相对入口目录，独立文件必须精确匹配入口文件名。响应含字节、MIME、长度及禁止执行脚本的 CSP。撤销认证或断开连接时取消读取并等待退出 |
| `POST /sessions/:id/project-files/prepare` | `{ preparationKey, selections }`，原子准备最多 8 个有序快照，返回 FileRef 数组 |
| `GET /sessions/:id/project-files/snapshots/:snapshotId` | 返回 `{ file, text }`，只读取保存内容 |
| `POST /sessions/:id/project-files/renew` | `{ snapshotIds }`（最多 8 项），返回 `{ valid, invalid }` |

selection 为 `{ kind: 'project-file', path, range? }` 或 `{ kind: 'snapshot', snapshotId }`；后者复用原内容。归档会话拒绝新的 prepare，历史读取和续期保留。单源 10 MiB、单引用 64 KiB、每轮合计 256 KiB，编码资料 1 MiB；完整限制、幂等批次、过期和退出语义见 [Project Files](../sessions/project-files.md)。

## API：Models 与目录

| 方法 / 路径 | 输入或行为 |
| --- | --- |
| `GET /models` | 执行配置及可用状态 |
| `GET /models/templates`、`GET /models/protocols` | 宿主连接模板、注册协议与字段说明 |
| `GET /models/catalog` | 目录刷新状态 |
| `POST /models/catalog/refresh` | `{}`；可取消并等待的目录刷新 |
| `GET /models/providers`、`GET /models/definitions` | 统一 Provider/Model 定义及显式协议映射产生的连接建议 |
| `POST /models/providers`、`POST /models/definitions` | 分别创建 `ProviderInput`、`ModelInput` 用户定义 |
| `POST /models/providers/:id`、`POST /models/definitions/:id` | `{ patch, expectedRevision }` |
| `GET /models/providers/:id/history`、`GET /models/definitions/:id/history` | 定义历史 |
| `GET /models/provider-settings`、`POST /models/provider-settings` | 列表 / 用 `providerId` 和 `ProviderSettingsInput` 创建该提供方的设置，可带 `apiKey` |
| `POST /models/provider-settings/:id` | `{ patch, expectedRevision }` |
| `GET /models/provider-settings/:id/history`、`GET /models/provider-settings/:id/models` | 提供方设置历史 / 该提供方模型的可用状态和原因 |
| `POST /models/provider-settings/:id/key` | `{ apiKey, expectedRevision }` |
| `POST /models/provider-settings/:id/key/delete`、`POST /models/provider-settings/:id/delete` | `{ expectedRevision }`；删除 Key / 移除该提供方的本地设置 |
| `POST /models/provider-settings/:id/retry` | `{}`；重试模型设置补齐 |
| `POST /models/provider-settings/:id/discover`、`POST /models/provider-settings/:id/check` | `{}`；可取消的远端模型发现 / 连通性检查 |
| `GET /models/settings` | 可选 `providerId` 过滤 |
| `POST /models/settings` | 使用模型定义 ID `modelId` 保存一套 `ModelSettingsInput`。已存在时返回冲突 |
| `POST /models/settings/:id` | 按模型定义 ID 提交 `{ patch, expectedRevision }` |
| `GET /models/settings/:id/history` | 模型设置历史 |

定义查询接受 `sourceId`、`providerId`、`search` 和字符串布尔值 `includeDeprecated`、`includeMissing`、`textOnly`。写操作的主字段白名单与完整类型以 [模型 HTTP 适配](../../../packages/app-harness/src/http/models-api.ts)及 [Models 模块](../models/README.md) 为准。`expectedRevision` 必须为大于零的安全整数，并交由领域服务执行版本冲突检查。

每个提供方在该执行端只有一套设置，重复创建返回冲突。Key 写入直接交给 Models Settings，查询仅返回配置状态；没有返回 Key 内容的 GET 接口。目录建议来自定义与显式 sourceMappings，不按 hostname 猜协议。保存提供方设置和 Key 后适用模型的基础配置补齐、失败重试和来源删除保留既有配置均由 Models 负责。

## 用户级 Skill 接口

配置 [Skills](../skills/skills.md) 的服务声明 `skills.v1`。使用现有设备认证和应用归属校验，以下路径相对 `/api/v1/apps/agent/skills`。请求不得带服务端路径或查询参数。摘要含 `name`、`description`、`digest` 和 `enabled`。

| 方法与路径 | 请求与结果 |
| --- | --- |
| GET 根路径 | 返回 `{skills: 摘要[]}` |
| POST 根路径 | `{source,expectedDigest?}` 导入或按旧摘要更新，返回 `{skill: 摘要}` |
| GET `/:name` | 返回 `{skill}`，在摘要上增加 `source`、`instructions` |
| POST `/:name/enabled` | `{enabled,expectedDigest}` 返回 `{skill: 摘要}` |
| POST `/:name/remove` | `{expectedDigest}` 返回 `{removed:true}` |

[路由](../../../packages/app-harness/src/http/skills-api.ts)将无效输入、缺失、并发版本冲突和超限分别映射到 400、404、409 和 413。服务不可用或取消为 503。认证撤销和关闭取消并等待管理调用退出。[HTTP 与网关测试](../../../tests/harness-skills-http.test.mjs)覆盖路由、权限、版本和退出。

## API：Prompt 与 Agent 绑定

| 方法 / 路径 | 输入或行为 |
| --- | --- |
| `GET /prompts`、`GET /prompts/:id` | Prompt 列表 / 文档 |
| `POST /prompts` | `{ name, description?, kind, role, content }`，用途与角色组合由领域校验 |
| `POST /prompts/:id` | 可编辑字段及 `expectedRevision` |
| `GET /prompts/:id/versions` | 已发布版本 |
| `POST /prompts/:id/publish` | `{ expectedRevision }` |
| `GET /agents/:id/prompts` | 已绑定 Prompt 快照 |
| `POST /agents/:id/prompts` | `{ versionId }`，绑定已发布版本 |

发布前校验浏览器所见草稿 revision；权限由宿主固定身份对应的领域访问规则执行。Prompt 内容展开与首次 Run 固定 instruction/context 的行为分别由 [Prompts](../prompts/prompts.md)、[Agent Prompts](../prompts/agent-prompts.md)、Session 和 Run 决定。浏览器发送原始本次文本、有序图片及文件快照引用，不提前扩展 task-template。模板仅对文本替换 `{{input}}` 一次，随后附加用户文件资料，最后依次排列图片，不支持任意文本图片交错。四种协议均允许纯文件或纯图片消息；有图片时所选模型必须具备有效图片能力，无图片时沿用原文本编码。

## 图片草稿与保留

图片字节归根上的 `harness.image-assets` 组件，Web 仅经 `harness.sessions` 导入、读取和续期，不直接操作图片目录或资源表。宿主按 Agent 能力装配，在业务存储之后、Session 之前安装图片组件；`ANYBOX_IMAGE_ASSETS_DIRECTORY` 默认是 `${ANYBOX_HARNESS_DATABASE}.images`。应用关闭由宿主统一卸载根组件，应用停用卸载整个 harness server 安装。Web 不提供通用文件管理、远端 URL 抓取、格式转换、缩略图持久缓存或删除已接受历史的入口。

`image-client.ts` 统一处理文件选择、粘贴文件与拖入文件，最多同时上传两张，先分配槽位再上传以固定顺序。图片限制与宿主共享 `image/limits.ts`：静态 JPEG/PNG/WebP，每张 10 MiB、宽高各不超过 4096 像素；一条消息最多 8 张、合计 20 MiB。真正格式和完整解码由图片组件验证，不能相信扩展名、浏览器 MIME 或客户端尺寸。预览使用同源内容 URL，CSP 不开放远端图片或 data/blob URL。

草稿按 Session 与显式父节点保存文本、图片引用、文件选择和状态到 `sessionStorage`，没有图片字节/base64或文件正文；未完成上传刷新后保留失败占位，不能静默丢图后发送。当前 `PendingSubmission` v3 保存完整图片引用与文件准备状态，发往 Run 的附件 JSON 仅含 assetId/snapshotId；旧 v1 文本及 v2 图片记录仍可读取，未知或破损附件格式只恢复为待确认草稿。幂等恢复先查询已接受键，再检查当前模型与附件有效性。编辑重发与重新生成保留原图和顺序；图片未就绪、过期或模型不支持时禁止发送，纯图片可以发送。

幂等键确认未接受后，若当前能力或协议校验失败，pending 恢复到原父节点草稿并解除提交锁定。原位置已有新草稿时保留双方文字及有序图片并明确提示确认；合并草稿即使超过图片上限也可刷新恢复，但发送前必须删减到数量和字节限制以内。

未接受图片有 24 小时 TTL；工作区每 5 分钟及页面重新可见时续期所有父节点草稿和 pending 图片，每批最多 8 个，不依赖面板是否挂载或可见。提交前再续期；失效图片保留明确占位，要求用户重新添加。关闭面板只移除视图；整个工作区销毁才取消上传与保活。已接受 Run 的永久引用由 Session 事务固定，Web 移除草稿图片只停止续期，不能删掉历史资源。

## 会话历史分页

省略 `summary` 的 Run 列表仍返回完整 Run DTO 数组。`?summary=1` 返回 `{ runs, nextCursor? }`，每页默认 100 条，`limit` 可取 1–100。下一次请求带回原筛选条件和 `cursor=上页的 nextCursor`，没有 nextCursor 即已读完。游标必须属于当前会话。分页以创建时间和 ID 排序，期间发生的状态变化由[变更通知和重新查询](#sse-与原生视图)校准。

摘要只含 Run 和会话标识、状态与修订、创建和更新时间、父子关系、模型配置 ID、协议标识与展示版本、输入估算、压缩标识、错误类别及 `inputPreview`。缺省字段沿用 Run DTO 的可选语义。输入短标签最多 120 个 Unicode 字符，只供选取分支。原文、附件、模型快照、错误详情和回复仍从单条 Run 或选定路径读取。

路径默认返回根到指定节点的数组。指定 `?limit=1…100` 时返回以该节点结尾的一段，段内保持祖先在前。按完整节点控制每段约 6 MiB，至少返回一个已有节点，单个大节点不截断。若首项的 `parentId` 非空，下次以它为路径终点继续向前读取。空根返回空数组，断链、循环和跨会话引用不能拼接。

## SSE 与原生视图

组件监听 Nya `runChangedEvent` 和 `runViewEvent`，转发到当前 HTTP 服务。每条流先发 `ready`，随后发 `run-changed` 刷新提示和 `protocol-view` 完整替换视图；每 15 秒空闲心跳。没有持久重放游标，初次连接/重连必须通过查询校准。

一条流订阅 1..4 个不同 Session，服务最多同时 64 条流。背压时每个 Session 仅保留最新变更提示，原生视图按 Session/Run 替换；最多缓存 128 个视图、262144 字节，超过上限或 15 秒未 drain 就关闭该流。慢浏览器不会阻塞模型回调。

Run 查询可包含首包估算 `estimatedInputTokens`。协议用量可包含逐次调用的 `cachedInputTokens` 和 `uncachedInputTokens`，供轨迹显示。

运行中 `getRunView` 先使用 Run 的有效临时视图，核对会话、Run 和协议；否则从 Session 的原生记录生成投影。结束后读取持久记录生成 committed 视图。每个 exchange 可选 `inputs: {id,role,text}[]`，role 仅为 system/context/user，`blocks` 仍为响应。协议投影只读取真实增量请求的明确文本位置；首次请求中实际包含的初始 Prompt 由该 Run 保存的 Prompt kind 精确分类，后代继承的 Prompt 不伪装成重新发送。模板已处理的正文和当时的文件资料直接读取请求，不再展开模板、读取当前配置或重读源文件；图片仅保留空文本用户行供附件事实关联，不返回图片编码。工具返还及 assistant 续轮不生成用户行，工具观察继续读取事件。

内部 Run 的 `promptSnapshots` 来自现有 prompts_json，不加入 Run DTO 或轮次列表；仅在协议投影中使用。实时 prepare 后立即发布输入，后续流式和最终响应保持同一输入与内容身份；request-only 失败也保留已保存输入。inputs 和响应共同受 48KiB、exchange/块数及单字段展示上限约束，截断使用唯一提示，移除无法定位的引用；视图不保证覆盖完整长 Run。HTTP、SSE 和 Runtime 统一输出信封版本 1、`viewSchemaVersion=2`，浏览器按协议白名单解析带协议前缀的内容类型及安全 HTTP(S) 引用，明确拒绝旧或未知展示版本，不提供通用原生内容降级。旧原生记录 v1/v2 读取时重新投影，旧绑定 JSON 不改写，展示版本不阻止原生恢复。签名、加密续接、redacted 正文、诊断原文和认证字段不进入投影；失败诊断只显示已保存的部分内容及白名单状态并明确标记。临时帧可能合并或丢失，不能作为恢复事实或成功终态证据。

推理组件按协议分别使用“推理摘要”“思考内容”“推理内容”及隐藏占位，默认折叠并在当前面板保留手动展开。内容更新复用稳定组件实例，持久投影不会重建整个交互容器。工具请求与实际执行分开：两种视图通过 Run、来源模型 exchange、请求 ID、工具名称及事件位置关联持久工具库与兼容 Bash/Apply Patch 事实，事件待读取、读取失败和结果缺失分别展示，不生成 `tools-N` 临时结果。工具 result/images 在观察和清理失败时都可投影；图片只通过保留于本会话的资源读取。通用 operation 的任意 result 不公开，只投影已知进程退出列表：sessionId、exitCode、signal、有界 output、truncated、terminated、timedOut 与有界 error。服务端搜索仍由所属原生类型展示。客户端、执行设备与 Web 资源统一构建发行，升级后刷新浏览器。

### 长任务回看

普通 `/view` 和 SSE 保留展示 v2 的替换语义。持久查询从 [Session 展示读取](../sessions/session.md)取得最近一批数据，未读完或超过展示预算时返回一条范围提示。首个请求已不在批次内时不猜测 Prompt 类别。浏览器只在主对话有需要时查询以下内容。

| GET 查询 | 返回范围 |
| --- | --- |
| `/runs/:id/view?activity=1` | 从[内容结构索引](../sessions/session.md#执行内容结构索引)投影版本 1 的执行概览，返回会话、Run、协议、持久修订、展示状态、末次已保存的模型调用身份及按顺序排列的区间 |
| `activity=1&before=N` | 按概览返回的 `older` 向前读取 N 之前的区间。适用于运行中或无法整轮折叠的任务 |
| `activity=1&stages=1` | 按需返回整轮摘要内的阶段和过程正文。响应含首个区间下标 `offset` 和区间总数 `total`。默认从头读取，可选 `offset=N` 从下标 N 开始、`before=N` 向前读至 N 之前，或 `call=N` 直接从包含第 N 个工具请求的阶段开始。三种参数互斥，下标从 0 开始 |
| `/runs/:id/view?history=1` | 返回 `snapshot`、`fields` 和可选 `older`。每页按时间正序显示已提交的响应和诊断，可在 Run 活跃时读取此前已提交的调用 |
| `history=1&before=N` | 从序号 N 之前继续读取更早的记录。若游标还含 `end=B&sub=P`，则从 N 记录的第 B 块、第 P 个子项开始向前读取，包含该子项 |
| `record=N&block=B&part=P&offset=O` | 只读取该 Run 指定记录在协议白名单投影中的一个字段。返回会话、Run、协议、原查询坐标、总长度和当前文本段。块和子项从 0 计，扁平字段用 P=0。偏移、总长和每段至多 65,536 的长度按 UTF-16 代码单元计算，不能从代理对中间读取 |

[执行概览](../../../packages/app-harness/src/core/protocol-agents/activity-overview.ts)的 `process` 区间含首尾块坐标、推理块数和工具请求定位信息，省略推理正文、参数和结果。工具执行状态沿用事件。可见正文等 `content` 区间使用单条记录的白名单历史投影，保留长字段的原始位置。

成功 Run 根据结果记录关系和块类型保留答复，只有确定不含受保护边界的过程才能标记 `whole`。其中包含过程正文时标记 `staged`。概览只读取最终答复所需的原生记录。阶段页按[共享分段规则](../../../packages/app-harness/src/core/view/content.ts)返回答复之前的内容，`process` 用 `callStart` 和 `callCount` 引用整轮的工具请求列表，省略重复的工具定位信息。只有 `staged` 的整轮过程提供阶段页。

每页概览最多 128 个区间，每页阶段最多 24 个区间。两者各自最多读取 32 条可见记录，区间序列预算均为 512 KiB。不能整轮折叠时从最新区间开始，按完整区间分页，页内仍按时间正序排列。整轮摘要和最终答复始终一起返回。没有可聚合过程、索引不可用、身份歧义、游标越界、可见内容无法安全切分或整轮概览超限时返回 404 `view-unavailable`，主对话仍可按原游标回看。概览和阶段查询不能与历史或长字段参数混用。

只有请求、尚无响应或诊断时，历史首页返回 200，`snapshot.exchanges` 和 `fields` 都为空数组，省略 `older`。例如长输入在首个响应前取消，普通视图仍有裁剪提示和输入预览，历史首页的 `snapshot.status` 为 `committed`。历史查询不会用请求记录填充空页。

每页最多 128 个内容项，内容和定位信息按约 112 KiB 分配。长推理、工具参数和超大正文先返回预览。`fields` 给出定位所需的 `record/block/part/total` 和本页的 `at`（调用、块、子项下标）。位置引用只随完整可定位文本提供。来源或引用受限时有 `referencesOmitted` 提示。文本段的 JSON 转义大小可能大于原始文本。所有读取都遵循同一协议白名单和请求取消、关闭等待规则，禁止透传原始记录。测试见[分页与 HTTP 退出](../../../tests/run-view-history-http.test.mjs)。

## 关闭、依赖重启与故障

`apply` 创建业务 handler、登记清理 Effect 和本轮事件订阅后返回，不创建监听端口。Nya 停止本轮组件时撤销事件订阅并等待 handler 清理；稳定控制依赖恢复后创建新 handler。业务组件不构成 handler 的注入依赖，其卸载由应用活动屏障或整根关闭顺序保护。每个请求同步捕获当前服务，旧请求不转交给重启后的服务。

服务先同步关闭控制、Run 与 HTTP 准入并启动监听排空，再并行等待根清理和 HTTP 请求退出。监听请求可通过 `retainUntil()` 保留已接受 Run 的租约，直到实际退出；因此不能先等待监听器排空再开始卸载 Run 组件。

`HarnessServerHttpHandler.close()` 幂等：先停止业务准入，中止未完成请求体、目录选择、图片上传/读取、项目文件操作和正在等待远端的 Models 请求，释放 Run waiters，关闭 SSE，再等待已登记 handler、流、Models/附件任务和目录浏览清理实际退出。监听 socket 和 HTTP 请求集合由当前运行方式的监听组件关闭：Anybox 集成使用 `host.http`，独立服务使用 `harness.listener`。普通已接受的 Prompt/配置写入、归档/恢复及附件续期由所属服务完成，handler 等待对应请求结束。附件请求断开会显式取消 `OwnedCall`；HTTP 成功响应和关闭都等待 `result` 与 `done`，不能以结果已就绪代替真实退出。

单独替换/卸载业务 HTTP 适配器不取消已经接受的 Run；完整服务 `close()` 同步关闭控制与 Run 准入并取消准备，等待已接受装配操作退出，然后由 Nya 卸载组件、取消并等待执行，同时完成 HTTP 排空。模型发现、连通性检查和目录刷新因请求断开而取消；普通等待断开只释放 waiter。目录选择的具体退出保证见 [Directory Picker](directory-picker.md)。

HTTP 只返回安全 `{ error: { code, fileIndex?, category? } }`，fileIndex 仅在有效文件位置错误时返回，category 仅随 `context-compaction-failed` 返回固定失败类别：非法输入 400，JSON 类型 415，体积上限 413，准入估算达到模型上下文上限为 413 `context-window-exceeded`，不存在 404，revision/幂等/协议/历史冲突及归档限制通常 409，超时 504，不可用 503，未知异常 500 `internal-error`。已发头后的异常直接关闭响应，避免追加不匹配的 JSON。原始内部异常不直接发送到浏览器。

## 测试与替换边界

- [image-client.test.mjs](../../../tests/image-client.test.mjs)：上传保序、并发、取消、草稿恢复、跨父节点续期与批量上限。
- [session-client.test.mjs](../../../tests/session-client.test.mjs)：纯图片/文件提交、pending v3 与旧记录恢复、编辑/重新生成、过期引用、归档只读及已接受幂等键恢复。
- [archive-client.test.mjs](../../../tests/archive-client.test.mjs)：归档列表、恢复、读请求取消和过期响应隔离。
- [products-api.test.mjs](../../../tests/products-api.test.mjs)：空工作台常驻 API、可选服务重装、写入与 Run 活动归属、SSE 停用、产品操作断连和网关身份绑定。
- [products-host.test.mjs](../../../tests/products-host.test.mjs)：真实客户端与两个执行端、远程打开不启动本地执行、连接归属、数据保留、重启恢复与停止。
- [harness-server-http.test.mjs](../../../tests/harness-server-http.test.mjs)：HTTP 约束、Prompt 固定身份、秘密过滤、会话树、等待与取消、SSE、依赖重启、前端替换和关闭等待。
- [run-change-stream.test.mjs](../../../tests/run-change-stream.test.mjs)、[run-change-client.test.mjs](../../../tests/run-change-client.test.mjs)：背压、有界帧、断开、重连和计时器清理。
- [models-directory-web.test.mjs](../../../tests/models-directory-web.test.mjs)：目录建议、自动基础配置、多协议执行、刷新断开及真实读流退出等待。
- [protocol-web-modules.test.mjs](../../../tests/protocol-web-modules.test.mjs)、[protocol-view-client.test.mjs](../../../tests/protocol-view-client.test.mjs)：协议隔离、白名单、替换视图顺序与不兼容拒绝。

`createHarnessServerHttpHandler` 可通过 `HarnessServerApiCommands` 测试替身和通用监听器独立验证；替换浏览器或 HTTP 实现时保持显式父节点、幂等键、临时/持久状态区分和清理语义。完整验收运行 `npm run check`。

## 项目文件引用

输入框支持 @ 搜索或“引用项目文件”，默认整文件，预览可选择闭区间行范围。搜索包含点文件及 ignore 文件，仅排除元数据和依赖目录。发送时通过 Session 准备不可变快照，再以 ID 提交 Run。pending v3 先保存准备键，取得快照后先保存 ID，再发送；重试和重新生成默认复用快照。历史预览读取快照，编辑可显式更新为当前文件。

HTTP 路由见上方接口表，跨组件恢复规则见[文件引用设计](../../project-file-references-design.md)。文件操作使用既有请求取消/实际退出包装，错误只暴露固定 code 及可选 fileIndex。[draft-client](../../../packages/app-harness/src/web/draft-client.ts) 是通用草稿存储，[file-client](../../../packages/app-harness/src/web/file-client.ts) 管理文件待提交和 5 分钟租期，[file-view](../../../packages/app-harness/src/web/file-view.ts) 拥有各面板的候选查询与附件卡片；右栏文件标签拥有预览，内部树客户端拥有分页和游标关闭。组件关闭/面板卸载取消对应展示操作，不取消 Run。三栏状态、抽屉和文件引用规则见[工作区设计](../../harness-three-column-workspace.md)。

## 会话归档

公开 `GET /api/v1/sessions/archived`、`POST /api/v1/sessions/:id/archive` 和 `POST /api/v1/sessions/:id/restore`；静态归档路由先于 ID 路由，投影包含可空 archivedAt。不存在返回 404，`session-archived` / `session-has-active-runs` 返回 409。通过本次请求获取的 Session 服务执行，不新增组件或数据库。

项目菜单提供归档；“设置 → 已归档会话”展示跨设备、跨项目的列表并提供查看和恢复，不受侧栏设备筛选限制。查看时关闭设置并打开只读历史。成功归档关闭对应分屏并保存布局，保留草稿与位置；归档历史可显式打开或通过直达链接只读查看。恢复刷新列表及已打开面板，不自动打开未显示会话。控制器和视图共同禁止输入、附件添加、选模和重跑；附件历史仍可读取。会话轮询发现未归档→已归档时关闭面板，页面重新可见刷新列表；不新增 SSE 事件。未知提交先查幂等结果，未接受输入合并回原位置草稿，不自动重发。

内部 `archive-client.ts` 管理设置内归档面板的列表读请求、过期响应隔离及操作，归 Workspace 关闭，不是 Nya 组件。[HTTP 测试](../../../tests/harness-server-http.test.mjs)、[控制器测试](../../../tests/session-client.test.mjs) 和 [归档列表测试](../../../tests/archive-client.test.mjs) 覆盖入口、只读、草稿恢复和请求乱序。
