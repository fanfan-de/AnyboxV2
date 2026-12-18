# harness server 组件说明

多实例部署已实现，当前目录与 HTTP/客户端边界见 [Anybox Harness 模块边界](harness-module-boundary.md)；独立启动和凭据/恢复见[部署说明](harness-server-deployment.md)。每个执行进程保留以下单根组件关系，独立客户端部署使用独立根，单机 `web:local` 与执行端共享同一根。

本文以 harness server 的服务端核心为主，附列客户端与通用宿主组件以说明调用和资源边界；它们分别位于各自进程根。本文保留跨组件协作总览；逐个组件的完整说明见 [模块与组件手册](./modules/README.md)，按 Models、执行、Computer 资源、项目与会话、图片、Prompt、工具、存储、Web 和资源验证分目录。新增组件或调整接口、依赖和清理行为时，同步更新相应独立文档。

状态：2026-10-10，已接入本机按需资源、pinned-local 工作区、独立耐久 worker 和模型响应已保存后的工具等待重启接续；跨机器迁移及独立模型 exchange 尚未实现。组件契约见本文、[Computer 模块](./modules/computers/README.md)、[会话树](./session-conversation-tree.md)与[Models 模块](../packages/models/README.md)，具体行为以当前源码及行为测试为依据。后续演进见[资源设计](./computer-resource-design.md)。

Anybox 宿主与 Anybox Harness 应用的当前目录和依赖方向见 [目录边界](./harness-module-boundary.md)。通用宿主位于 `packages/host/src/`，Anybox Harness 的注册、核心、HTTP、客户端和界面集中在 `packages/app-harness/src/`，默认组合在 `packages/distribution/src/entrypoints/`。目录拆分不增加 Nya Context 或组件，本文记录现有单根装配和实际生命周期。

[D0a.1 独立业务服务](application-standalone-services.md)在 D0a 后先解除业务对宿主管理的启动依赖。`createHarnessServerRuntime()` 安装同一业务实现，Anybox 注册适配提供活动保护与宿主认证端口；`createStandaloneHarnessServer()` 自建唯一根，安装应用自己的访问与监听组件，不使用 `createExecutionHost()`。独立 CLI `anybox-harness-server` 与原 `anybox harness-server` 默认组合分别保留；原业务数据、实例、令牌与迁移账本不变，同一数据文件只允许一个持有者。

## 根、服务与资源归属

每个进程只使用一个 Nya 根 Context。Authority 与 Runtime 当前同进程：Models、业务 SQLite、图片资源、单元附着、Projects、Project Files、Computer 协调及 worker 客户端、Prompt、Session、协议绑定、RunRuntime、Run 和 Web 直接安装在其根上；独立 worker 在自己的根安装执行器、固定项目绑定、独占存储、图片与四工具。Provider、Model、项目与 Session 都是数据身份，不建立子 Context。`packages/app-harness/src/core/index.ts` 提供 Prompt/Agent 组件分组和受信门面，`packages/app-harness/src/server-runtime.ts` 根据该设备的 Anybox Harness 打开目标保留根级 Fiber 句柄；Agent 定义是启动时校验的只读配置，不是独立服务。组件用 `inject` 声明依赖并使用 `apply` 的 `deps` 快照；外部请求通过根的 `get()` 取得当前服务。Nya 负责撤销与清理顺序，组合根不复制依赖图。

| 组件 | 服务 / 主要依赖 | 独占资源与关闭行为 |
| --- | --- | --- |
| Models 配置存储 | `models.store` | 独占 JSON、配置版本与凭据意图；等已接受保存退出 |
| Models Vault | `models.vault` | 系统凭据操作；取消并等待，不回退到文件或 SQLite |
| Models 协调服务 | `models`、`models.settings`、`models.protocols`、`models.source-data`；注入 store/vault | 连接配置队列、驱动注册代、execution、管理操作；停止准入、撤销并等待 |
| 四种协议驱动 | 注入 `models.protocols` | 原生参数、JSON/SSE、codec 和 HTTP；按注册代注销 |
| 目录来源 | `models.catalog-source` | 匿名 HTTP、reader、ETag；取消并等待 |
| 目录缓存 | `models.catalog-cache` | 独立 SQLite；等缓存写入，初始化可用内存后备 |
| 目录调度 | `models.catalog`；注入 source/cache/source-data | 定时器、刷新及接纳；停止调度、取消并等待提交 |
| 业务 SQLite | `local-storage` | 排他连接、串行事务和领域迁移；等所有下游退出 |
| 图片资源 | `harness.image-assets`；注入 local-storage | 排他图片目录、校验队列、临时文件、读取与 GC；取消并等待实际退出 |
| Projects | `harness.projects`；注入 local-storage/computer.worker | 项目目录身份与 Computer 附着绑定、本机或经单元查询面的目录检查、有界浏览会话/目录句柄及取消清理 |
| Project Files | `harness.project-files`；注入 local-storage/projects/computer.worker | 文件搜索、读取、SQLite 快照、准备批次与保留凭证，按项目绑定选本机文件系统或单元查询面；取消并等待文件和数据库操作 |
| 单元附着 | `harness.unit-attachments`；注入 local-storage | `unit-attachments` 账本、本机单元的自动附着与本次装配 bootId、单元凭证认证；停止准入并等待账本操作退出 |
| 单元传输 | `harness.unit-transport`；注入 unit-attachments | 远端单元拨出的内存邮箱：长轮询领取、回执、连接状态；关闭拒绝等待中的请求并释放轮询，不取消单元已接受的工作 |
| 本机 worker 客户端 | `computer.local-worker`、`computer.local-worker-control`；无 inject | 惰性连接或启动独立 worker，经回环转发附着控制；Effect 只取消并等待本地 HTTP 观察 |
| Worker 路由 | `computer.worker`、`computer.instance-provider`；注入 unit-transport、unit-attachments 与 computer.local-worker，本机和远端并存 | 按授权附着路由到回环 worker 或单元传输，claim 缓存与 `get` 提示，按需确认实例；Effect 只中止本地远端观察 |
| Computers | `harness.computers`；注入 local-storage/instance-provider | 逻辑资源、按需共享激活、实例代次和 pin；取消并等待提供方实际退出 |
| Workspaces | `harness.workspaces`；注入 projects/local-storage | pinned-local 映射、scope reservation 与固定 binding；取消并等待准备和查询 |
| Computer Operations | `harness.computer-operations`；注入 computers/workspaces/local-storage/worker/image-assets/unit-attachments | 声明、receipt、结果、scope 与固定的 Computer 附着引用；远端附着的声明放在 `unit:<attachmentId>` 逻辑计算机上；新声明前复核附着；Effect 取消并等待本代观察 |
| worker 固定项目绑定 | worker 根的 `harness.projects`；无 inject | 仅接受 fixed workspacePath 的工具兼容端口，不反查 Authority |
| worker 执行器 | worker 根的 `computer.worker`；注入 worker 存储/四工具/图片/worker-attachments | 独立账本、按附着区分的 Run 授权与上限检查、工具调用及 Run 进程 scope；关闭 worker 服务才取消并等待此根 |
| worker 附着账本 | worker 根的 `computer.worker-attachments`；注入 worker 存储 | 服务的 harness server 记录、作用域上限、系统凭据命名空间中的单元凭证与意图日志；停止变更并等待凭据操作 |
| worker 拨出 | worker 根的 `computer.worker-dialout`；注入 computer.worker/worker-attachments | 消费附着码、每个 approved 附着一条长轮询循环与回执；取消并等待循环及在途 HTTP |
| Bash / Apply Patch | `tools.bash` / `tools.apply-patch`；注入 projects | 既有前台命令 / 跨项目文件队列与临时资源；取消后等实际退出 |
| 进程工具 | `tools.processes`；注入 projects | 每 Run 的管道进程组、stdin 与增量输出；正常结束也关闭 scope 并等实际退出 |
| 文件工具 | `tools.files`；注入 projects/image-assets/apply-patch | 读取 handle、搜索进程、图片导入和共享文本提交；取消并等待 |
| Prompt | `harness.prompts`；注入 local-storage | 草稿、不可变发布版本及已接纳写入 |
| Agent Prompt | `harness.agent-prompts`；注入 prompts/local-storage | Agent 绑定及 Prompt 快照解析 |
| [执行环境授权](modules/tools/execution-environments.md) | `harness.execution-environments`；注入 local-storage | Agent 逐工具授权、已接纳调用、退出回执与撤权排空 |
| [MCP 执行环境](modules/tools/mcp-environment.md) | `harness.mcp-environment`，注入 local-storage | 私有 Streamable HTTP 和 stdio 连接、经验证的工具目录、受管本地进程及退出记录 |
| Session | `harness.sessions`、`harness.session-runs`；注入 local-storage/projects/image-assets/project-files/computer-operations/unit-attachments | 新会话默认值、Agent 工具配置及会话不可变选择、归档状态、Run、节点、原生记录与事务；计算工具意图/观察同事务参与，接受事务复核单元附着引用；等已接受写入与通知 |
| [上下文压缩](modules/execution/context-compaction.md) | `harness.context-compaction`；注入 sessions/session-runs/models/models.settings | 进行中的摘要生成及其模型调用，同节点合并、并发上限 2；卸载时取消并等待调用实际退出，已完成的摘要归 Session |
| 协议应用注册 | `harness.protocol-agents`；注入 models/models.settings/models.protocols/image-assets | 固定驱动与 Loop 组合、准备中的资源、Run 租约；撤销后等 program 释放 |
| 单协议应用绑定 | 注入 protocol-agents/models.protocols | 该驱动代租约；完整安装后发布准入，卸载只撤销本代 |
| RunRuntime | `harness.run-runtime`；必需 session-runs，其余由本代 binding.inject 声明，Computer 绑定加入 computer-operations | program、工具观察、owner、取消/等待者和临时视图；所有环境 scope 与 program 退出后结算 |
| Run | `harness.runs`；注入 projects/sessions/session-runs/agent-prompts/models/protocol-agents/run-runtime/computer-operations/unit-attachments/context-compaction | 准入、幂等、单元附着引用（本机或组合固定的远端 Computer 附着）和交接前资源；恢复接管前校验附着引用；停止准入并等交接与在途 Run |
| Anybox 托管访问管理 | `host.access` | 既有业务库中的实例身份与令牌摘要；撤销观察连接 |
| Harness 独立访问管理 | `harness.access`；注入 local-storage | 应用自己的认证实现，兼容 host-access v2 迁移、原身份/令牌表；等待写入与撤销观察退出 |
| Harness 独立监听 | `harness.listener`；注入 harness.access | 应用自己的 socket、认证分派、请求/SSE 与保留操作；业务在其后安装，关闭先取消业务再等待保留请求 |
| 客户端连接 | `client.connections` | 独立 client.sqlite 与系统凭据意图日志 |
| 客户端外壳 | `app.client-http` | 常驻回环监听器、静态页面与应用控制 |
| Anybox Harness 客户端网关 | `client.gateway` | 随 Anybox Harness 安装的连接、JSON/上传/SSE 转发与退出等待 |
| 本机目录选择器 | `host.directory-picker` | 客户端根中的原生对话框；仅匹配启动确认的本机实例 |
| Web | `host.http`；应用入口注入访问、产品与活动管理服务 | 通用监听与应用分派；停止监听并等待请求真实退出 |

独立服务 HTTP 与认证归应用；`harness-http` 通过可选集成来源声明真实依赖，独立模式消费 `harness.access`，Anybox 注册适配消费 `app.activity` / `host.access`。业务 HTTP 本身无必需宿主依赖，单元凭据仍由单元组件认证。组件详见 [Harness Access](modules/web/harness-access.md)、[Harness Listener](modules/web/harness-listener.md) 和 [业务 HTTP](modules/web/harness-http.md)，没有公共 HTTP 或认证模块。

源码入口分别位于 `packages/models/src/`、`packages/app-harness/src/core/`、应用的 `http/` 与 `client/`，通用监听器和外壳位于 `packages/host/src/`。Session 的 `sqlite-records.ts` 是内部提供方，不额外注册组件。H0 的 `packages/distribution/src/resource-probe.ts` 仅用于资源归属验证，不是正式执行路径。

Models JSON 配置文件、旧配置导入源、目录缓存与业务数据库路径不能相同。配置文件持有定义、连接、版本化原生参数、`historyScopeEpoch` 和 Vault 意图；目录缓存只存公开来源；业务库持有 Session/Run/Prompt/Projects、图片元数据/保留凭证及文件快照正文/准备批次/保留凭证。图片原字节另存图片组件独占目录，文本快照不新增目录。系统凭据始终由 macOS Keychain、Windows Credential Manager 或 Linux Secret Service 保存。各业务领域组件在 `apply` 中调用 `migrate(domain, migrations)`，通用 SQLite 不接收业务迁移列表。

## Models 原生边界

`models.list/get` 查询实际配置，`models.openNative({ modelId, lease, restore?, resources?, requirements?, signal? })` 固定连接、参数、能力和驱动代；只读取一次凭据。配置队列仅覆盖本地初始化，不覆盖网络。设置、改名、启停或 Key 修改只影响新 execution。

`models.protocols.register(driver)` 返回本代登记与类型化 `acquire()` 租约；注销立即撤销准入、取消本代 execution 与管理操作，等待退出。应用绑定持有具体代租约；不能把新的实现偷偷替换进旧 Run。其他协议及 Session 查询继续可用。

`NativeExecution.prepareExchange(intent, { resourceRefs })` 无外部副作用地固定本次请求、上下文版本、增量记录和单次 `start()`。启动再次检查撤销、占用、上下文版本与单次消费。原生 intent 的认证、模型、地址、存储策略、本地工具声明不能由保存的参数覆盖。执行返回原生响应及版本化记录，不再公开统一消息或 `ModelResult`。同一 execution 不允许重叠调用。

操作的 `result` 与 `done` 含义不同：底层结果可能早于退出，`done` 表示工作与清理已经结束（拒绝表示清理失败）。Models 在底层真实退出后才提交候选上下文并返回公共结果；`done` 失败不会无限等待悬空的 `result`。`close()` 同步关闭准入，幂等取消、等待和冻结退出报告，报告保留已确认记录、诊断、恢复元数据与清理状态，再释放凭据与可变上下文。即使关闭失败，已知事实不能被成功状态替代或丢弃。

旧 Models SQLite schema v3 导入前将可无损转换的通用参数纯函数转换为 `{ protocolId, formatVersion: 1, value }`，不访问网络或 Vault，不修改旧版本 JSON。未知扩展或不能无损转换的参数保留 formatVersion 0 可读状态，禁止执行并显示待迁移。宿主仅装配 Responses、标准 Chat Completions、Anthropic Messages 和 Gemini Interactions 四种协议，DeepSeek 使用 `chat-completions`。旧 DeepSeek 当前配置由停机时的一次性配置迁移改为标准协议，保留连接与配置 ID、凭据引用、epoch 和不可变历史；运行期不保留旧驱动、别名或隐式关闭推理的策略。旧协议历史可查看但不能续接，新 Run 使用标准协议会话。Anthropic 新配置显式初始化 `max_tokens: 4096`，执行时不补隐藏默认值。

## 协议应用绑定与独立 Loop

`packages/app-harness/src/core/protocol-agents/registry.ts` 将具体驱动代、Loop、输入编码、历史策略和展示投影闭包绑定为 `PreparedRunProgram`。公共 Run 准备并交接 program，Runtime 通过 `execute(host)` 和 `close()` 驱动。初始化声明来自 Session 固定的受信工具选择，MCP 工具来自所属应用经认证的管理流程。NativeInitialization v3 保存环境及工具快照，旧 v1/v2 保留原有读取兼容。每次 Run 固定当前执行依赖、协议代以及确切授权绑定。

| 协议 | 原生历史与 Loop 决策 | 参数与专属能力 |
| --- | --- | --- |
| Responses | 有序 output items、reasoning/encrypted_content、phase、item ID 与 call_id；回填 function_call_output | `store:false`；web_search 显式能力门控，正文 URL 引用；拒绝/未完成不成功 |
| Anthropic Messages | 完整 content、thinking/signature/redacted、tool_use 与 server_tool_use；只执行本地工具；pause_turn 自动继续 | 固定版本头与 x-api-key；`max_tokens`；基础 web_search_20250305；跨响应保留服务端 ID |
| Chat Completions | 原生 messages、assistant/tool_calls、tool 消息与 finish_reason | 互斥的 `max_completion_tokens` / `max_tokens`、reasoning_effort、显式 thinking；无统一消息恢复来源 |
| Gemini Interactions | 按时间顺序保留 steps、thought signature、函数身份与结果 | generation_config；`store:false`；不用 previous_interaction_id 或后台任务 |

四种协议使用驱动 2.1.0、Loop 1.3.0、记录 v2，兼容 Loop 1.0.0/1.1.0 及旧文本 v1，均支持 JSON、流式消费、客户端工具往返、持久记录、跨 Run/重启恢复和安全 Turn 展示，也均支持显式声明能力的静态 JPEG/PNG/WebP 本地图片输入和项目文本文件资料。工具读图通过文本工具结果后的用户图片块复用原生图片编码；音频、模型图片输出、用户交互等待、远端后台任务、PTY 及并行工具调度不在本期范围。图片及搜索能力必须由配置明确声明，不按协议 ID 推断模型能力。

原生恢复记录可包含签名与加密 continuation，但不含密钥、认证头、Vault 引用或句柄。它们是受信服务端数据。浏览器从白名单投影读取文本、摘要、工具状态和安全 http(s) 引用，不能下载任意原生记录。

## Run 准入与资源交接

1. 校验请求形状，先按 Session 和幂等键查已接受 Run；重试不重新读取当前配置、Prompt 或打开模型。
2. 检查项目、Session 模式、归档状态、选模与协议。`dialogue-v1` 和归档会话只读；新 Run 必须显式给出可空 `parentNodeId`。
3. 只读取指定成功父链。创建 Session 时已经复制 Agent 的不可变工具选择；首次接受固定 instruction/context 和实际工具声明，所有根分支及后代继承。每个新 Run 固定当前 task-template，只替换本次原始输入一次。
4. 经 Session 受管读取本轮文件快照并等待退出，在模板文本后附加用户文件资料、编码图片引用，再准备独立 program/execution；检查连接、模型、语义参数、历史格式和工具契约兼容。地址、认证方式或成功 Key 变更改变 epoch；失败写 Key、改名、超时、启停和目录刷新不改变。
5. Session 接纳事务复核归档状态、本轮绑定、父上下文及固定初始化，在同一事务保留图片和文件引用，并保存历史组包方式。失败准备由 Run 关闭并等待。
6. `RunRuntime.start({ runId, program })` 在第一次异步读取前同步登记所有权。同步拒绝表示未接管，由 Run 清理；之后均由 Runtime 清理和结算。

`waitRun()` 覆盖已接受但尚未交接的窗口。取消 waiter 只停止等待，不取消 Run。关闭 `installHarnessServerCore()` 安装句柄先阻止新调用，随后只卸载该次安装的 harness server 核心组件，等待准备、工具与记录实际退出；宿主提供的 Models、Vault、数据库和图片组件由宿主关闭。应用宿主总关闭先停止产品装配与业务准入，再卸载根全部组件；harness server API 不暴露 `close()`；关闭后的门面不可复用。

## RunRuntime 与持久屏障

Runtime 不包含“模型→工具→模型”的协议阶段机。`RunHost.perform()` 顺序固定为：提交启动意图及请求配方 → 检查停止 → 同步启动并登记句柄 → 立即观察 result/done → 等实际退出 → 提交观察 → 返回协议 Loop。任何持久化失败立即关闭新操作准入；启动意图失败时零外部操作，观察失败时不能开始下一项操作。

计算工具接纳时，Session 在同一业务事务复核固定声明，调用 Computer Operations.acceptIn 保存声明及逻辑 computer/workspace 需求；观察事务同时提交 observed 标记。Operations 依赖 Computers、Workspaces、存储、worker 代理及图片资源；Computers 不反查 Operations，Projects 不反向依赖 Workspaces。四工具由独立 worker 执行器持有，Operations 首次按需准备 binding 并同事务建立实例 pin，后续工具复用固定路径与代次。纯模型和计划调用不激活 computer。

工具整批校验名称、ID 与参数，再逐个通过同一屏障执行。Apply Patch 的补丁业务校验由工具处理；可修正结果回到协议 Loop。取消不会撤销已发生的工具事实；当前文件发布与临时资源清理仍需等待。Runtime 保存真实观察，包括清理失败前返回的部分提交，随后关闭所有环境 scope，通过 `intent.kind=tool-environment-cleanup` 的通用 operation 持久化按环境聚合的最终退出、剩余输出与清理结果；正常结束也执行这一步，之后关闭 program。已有 `computer-scope-close` 操作及 `tool-process-cleanup` 原始回执只由历史适配复用，不改写已提交事实。资源清理失败、模型拒绝/截断或持久化失败不能创建成功节点。

Computer scope 持有实例 pin 与工作区 reservation 至所有调用和长进程实际退出；worker 保存关闭凭证后同事务释放，未知执行或清理失败保留引用。Runtime 进程 SIGKILL/异常重启后，Run 原子提升 owner 并先授权 worker，再从独立游标接续 response、cleanup 或 settling。无新凭证的旧 Run 和未保存模型响应的 model-pending 仍 interrupted，不重发副作用；此前已接纳的长进程仍取消并排空。显式 Nya 组件撤销仍取消所属 Run，独立 idle worker 不随应用关闭退出。

Session 独占 Run 终态事务；Runtime 仅提议完成、失败或取消。`ProtocolConclusion` 是应用结束提案和结果记录引用，不是每次 API 响应归一化。成功结果还需通过输出上限和资源退出检查。结算结束后才释放应用/驱动租约和等待者。

## Session 原生持久化与恢复

`harness.sessions` 提供会话、节点、Run、事件与记录查询。`harness.session-runs` 提供幂等查找、原子接受、父链恢复、启动/观察账本、取消与结算。Session 不持有模型 execution、模型/工具调用句柄或凭据，也不按协议停止原因驱动执行。

Session 同时管理该执行设备按 Agent 保存的新会话默认模型配置 ID，通过 `getSessionDefaults` / `setSessionDefaults` 查询和 CAS 修改。创建事务按显式模型、持久覆盖、启动只读 Agent 默认、null 的顺序复制 modelId；修改默认不改已有会话，本会话选模也不改默认。harness server API 和 HTTP 在保存新覆盖时验证 Models 当前可用状态；已保存但后来不可用的引用保留，禁止静默更换账号或协议。复用既有组件、业务存储及关闭等待，不新增 Models 属性、Nya 组件或项目级继承。

`run-state` v10 保存（v5 原生结构、v6 通用资源引用列、v7 会话归档状态及索引、v8 默认模型、v9 工具选择、v10 独立 resume 状态及 owner）：Session 默认值、历史模式和协议绑定；版本化原始输入、根初始化与 schemaVersion 3 模型快照；增量请求/响应记录；公共操作账本；不可变上下文链节；节点结果引用。请求配方引用前驱和本次增量；链节引用父链与本 Run 记录，不存从根开始的 ID 数组或重复完整历史。恢复时 codec 才在内存中重建原生请求。

成功终态、最终记录、恢复引用、完整节点、结果引用和终态事件在同一事务提交。失败、取消、清理失败只能归档事实与诊断，不发布可继续节点。重启保留有凭证及有效游标的活动 Run 供接管；其余遗留 Run 标为 interrupted，不重放网络或未知工具。只恢复所选父链；同父并发、编辑和重新生成均不包含兄弟或被替换节点。

旧 Session、节点、事件和 schemaVersion 1/2 或 profile 快照保留读取兼容，旧 JSON 不重写，不保留旧写入器。编辑/重新生成取原始输入与原节点父引用，不能将已套模板的文本再次套模板。首次接纳后取消或失败仍保留已固定的逻辑初始化。

`archiveSession` / `restoreSession` 幂等修改可空 archivedAt。项目列表默认排除归档会话，`listArchivedSessions` 跨项目按归档时间倒序查询。归档与接受 Run 在业务事务中串行裁决：存在 running/cancelling Run 时拒绝归档，归档先提交则新 Run 被拒绝，已经接受的幂等结果仍优先返回。归档不删除节点、原生记录、图片或文件引用；历史查询和附件读取、草稿续期继续可用，恢复旧 dialogue-v1 仍不能继续执行。

## Web 展示与重连

共享工作区负责四面板、分支导航、Run 控制、滚动、订阅和重连；协议模块负责输入、原生参数表单、展示 decoder/reducer 和 Turn。Turn 按 Run/节点稳定挂载，更新调用 update，移除调用 dispose，不在每个 delta 重建整段历史。

`GET /api/v1/runs/:id/view` 返回白名单快照：活动视图来自 Runtime，历史视图由已提交记录投影。信封包括 Session、Run、协议、展示版本、exchange、块 ID 和独立 viewRevision。当前实现发送有界全量替换快照；旧帧忽略，断号、重连、首次发现活动 Run 与终态触发校准，最终持久投影覆盖临时内容。工具最终观察由持久 Run trace 展示。

四 Session 共用 SSE；未发送的同 Run 快照可合并，背压预算和慢连接清理仍有效。显示裁剪只影响投影，不影响原生历史。旧会话显示只读及新建空会话入口。旧浏览器待提交键先查询已接受 Run，未接受内容不自动转换或重新提交。图片选择、粘贴和拖拽共用有序上传队列；草稿及 pending 只保存文本与引用，覆盖所有分支续期，失效图片保留占位并阻止发送。

项目文件通过 @ 搜索或附件入口选择，发送时准备快照；pending v3 先保存准备键，再保存快照 ID，最后提交 Run。历史编辑和重新生成默认复用快照，只有显式更新才读取当前文件。归档成功关闭对应面板并保留草稿、位置；统一归档列表支持只读查看与恢复，归档状态通过查询校准，不增加 SSE 事件。

## 工具、目录与恢复的独立边界

Bash 保留既有前台契约；进程工具持有按 Run 的管道命令会话，文件工具持有读取和搜索，来源参数适配与静态目录不额外注册组件。Apply Patch 独占跨项目串行队列、全量文件预检、逐文件发布和临时资源。补丁仅接受普通 UTF-8，拒绝目标符号链接、多硬链接、二进制、混合换行和不唯一上下文；项目目录是路径基准，不是沙箱。多文件变更不构成原子事务，changes/pending 必须反映实际事实，取消不回滚已完成文件。

目录匿名消费 models.dev，SDK 标签只作数据。启动使用已接纳来源、有效缓存或验证过 provenance/SHA-256 的随包快照；24 小时后台 ETag 刷新，失败保留旧来源并在一小时后重试。普通构建测试不下载目录，只有显式 catalog:update 更新快照。来源刷新不覆盖连接、Key、已有执行参数、启停、选模或在途 execution。

协议撤销通知同时关闭应用 Run 准入并取消该代受管操作（包括本地工具），等待清理后释放租约。其他协议继续工作；撤销 Models 服务则由 Nya 让其消费者先退出。撤销 Session/业务 SQLite 时，下游先取消并结算，存储再等待已接受写入。异常进程退出后需确认原进程消失再处理排他锁。

## 本地升级与验证

Models JSON schema 1 保存当前配置与全部不可变版本，首次不存在时兼容导入旧 SQLite schema v3；配置保存与业务库中的各领域迁移独立提交；业务库当前包含 `run-state` v10、`image-assets` v1、`project-files` v1、`computers` v1、`workspaces` v1 与 `computer-operations` v2；worker 使用另一连接的 `computer-worker` v1，不能用 Session 的迁移版本代表通用存储版本。不建立跨库事务；任一必需组件启动失败均阻止 Run 准入。升级真实数据前先调用应用宿主 `close()` 等全部资源退出，备份 Models JSON、旧配置库、业务库及图片原字节目录，再启动新组合根。代码回退须同时恢复备份，旧代码不能读取新 JSON，也不能直接打开升级业务库。

worker 账本升级或完整备份还需在所属 Run 排空后明确停止 worker 服务，另行备份其独占目录；应用 close 不等于 idle worker 退出。Authority 和 worker 的两个 SQLite 连接不能共用同一文件，恢复时使用相配的业务库及 worker 目录。

根 `npm run check` 覆盖 Models 与应用行为测试。协议使用临时 SQLite、内存凭据和模拟 HTTP；Computer 故障注入使用真实 Linux worker/Runtime 进程。真实模型 API、各平台系统凭据与 systemd 部署仍需分别门控验收，本地测试不能替代这些结论。

## 图片资源与原生请求

完整契约见[图片输入设计](./multimodal-image-input-design.md)。图片组件保存原始字节，并在与 Run 共用的业务事务中保留引用；当前 NativeRunInput v3 与原生 v2 请求只存图片元数据和引用，不含 base64。四种协议的 execution 固定作用域读取端口，只有操作意图持久化且 start 登记后才读取、校验并编码请求：Responses 与 Chat Completions 使用 data URL，Anthropic 使用 base64 source，Gemini 使用 data/mime_type。工具续轮和重启从所选父路径恢复引用。读失败、摘要不符和超限都明确失败；不退回纯文本。

四种协议驱动均为 2.1.0、Loop 为 1.3.0、新记录为 v2，读取 Loop 1.0/1.1/1.2/1.3、旧 v1 文本历史及混合父链。只有验证整条父路径无图片时允许有效 imageInput 从 false 变 true；streaming 只改变传输方式，允许两向切换后续接。账户 epoch、模型定义版本、参数和其他执行语义能力仍严格比较。内置协议的 streaming 默认开启，配置 unknown 不阻止流式，显式 unsupported 关闭；已有 unknown 配置不需要迁移。

## 项目文件引用

harness server 在应用根安装 [Project Files](modules/sessions/project-files.md)，注入 Projects 与业务存储，Session 通过依赖使用它。组件独占文本文件搜索、读取、SQLite 快照和回收，project-files v1 自行登记表。Session 接受事务同步保留文件引用，Run 准备时读取本轮内容并等待退出，协议注册表仅编码用户资料。没有新增数据库连接、文件目录、Context 或模型工具。详见[跨组件设计](project-file-references-design.md)。

harness server 业务 HTTP/SSE 已归 [harness server HTTP](modules/web/harness-http.md)（harness-http / harness.http）；仅在执行端应用打开时安装。通用注册目录与运行时不是组件，详见[应用宿主设计](products-v1.md)。

工具图片扩展不新增数据库或目录。File Tools 导入原字节，Session 保存工具观察时同事务保留图片，program 在提交后接纳私有读取许可，四种 Loop 在文本工具结果后附加既有用户图片块。工具库和 Run 进程退出关系详见[工具库设计](./tools-library-design.md)。

## 单机共根装配

`distribution/composition/local-web.ts` 只拥有一个根与最终退出。执行端通过 Nya 安装绑定把 `local-storage`、`app.products`、`app.activity` 和 Models 系列服务映射到独立身份。Personal Agent 在同一个执行宿主中拥有独立业务库和 Models 绑定，可以与 Anybox Harness 同时运行并独立退出。组件依赖仍通过 inject 和 deps 由 Nya 管理，根上门面通过明确绑定读取本代服务。独立 harness server 继续使用原服务名和相同业务实现。详见 [Personal Agent 装配](modules/personal-agent/runtime.md)与本机装配测试 `tests/local-web-host.test.mjs`。
