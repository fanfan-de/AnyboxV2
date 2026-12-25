# 开发工作台应用：第一版计划

版本：v0.3<br>
初稿 2026-12-06，源码复核 2026-12-25<br>
状态：proposed，已开始 P0；探针与旧能力审计已落地，原生验收尚未完成

[文档首页](README.md) · [已退役 Claude Agent 设计](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/docs/claude-agent-design.md) · [本轮方向记录](../.agents/notes/proposed/architecture/2026-12-06-coding-workbench-plan.md)

本文规划一个运行在 Anybox 内的开发工作台应用，参考 T3 Code 对现成 coding agents 的组织方式，接续已于 2026-12-16 退役的 Claude Agent。计划版本与未来应用发行版本分开。用户已要求开始实施；实际进度和未通过项见 [P0 原生探针](coding-workbench-p0.md)，旧能力与迁入边界见[能力对照](coding-workbench-capability-audit.md)。

## 1. 已明确的目标与本稿假设

**用户已明确：** 参考 T3 Code，制作替代当前 Claude Agent 的应用，先编写第一版计划；首版采用 **Claude + Codex 的最小开发工作台**。

**本稿建议：** 用“开发工作台”作为工作名称；新应用拥有线程、工作区与任务状态，分别通过 Claude Agent SDK 和 Codex app-server 接入两个已确定的执行引擎。先完成可用的本机工作闭环，再按能力对照与远端验收扩展；旧数据导入是否需要待用户决定。

**本轮实施决策：** 工作名称采用“开发工作台”，独立技术身份使用 `coding-workbench`。原“保留旧应用并分阶段迁入”已被用户 2026-12-16 提前删除 Claude Agent 的决定取代，见[第 12 节](#12-旧应用退役与旧数据)。正式品牌、旧会话续接优先级及高级能力取舍仍待后续明确，不能将实施决策记为用户逐项确认。

当前实施集中在 P0 的隔离探针、协议和生命周期验证；P0 门槛未通过前不注册半成品应用；不复用已退役 `claude-agent` 的应用 ID 或数据路径。

## 2. 产品定位与成功标准

**让用户围绕项目和任务使用 coding agents：选择执行环境与引擎，持续推进任务，理解代码变化，处理审批，并在中断后清楚地继续。**

面向已有本地或远端代码项目、使用 Claude/Codex 完成开发工作的个人用户。新应用管理的是一项工作的完整过程：项目、线程、执行、文件变化与结果；底层引擎继续承担其模型调用、原生上下文、工具循环和权限执行。

首版成功标准是：用户可以在同一个应用中用 Claude 和 Codex 各自完成真实代码任务，查看历史与差异，安全停止任务，刷新或重开客户端后继续观察；任务的归属、完成状态及失败原因都可确认。首版不要求达到 T3 Code 的全部功能数量。

**建议用“在 Anybox 里制作一个应用”验收实际体验。** 例如让 Codex 生成一个读书清单应用，用户在工作台检查清单文件、代码差异和测试结果，再通过现有[本地目录安装流程](application-development.md#agent-直接创建并安装应用文件夹)显式信任和安装。等任务退出且页面允许关闭后，由宿主应用更改。再次打开原线程，用户可以继续要求增加搜索。这个场景符合 [Anybox 的创作目标](anybox-product-design.md#产品定位)，无需工作台自己管理安装权限或替换正在使用的版本。

旧应用已先行退役，不再设“替代完成”门槛；若之后提供旧数据导入，仍须保证导入可查、不与其他写入者并发写同一原生会话。

## 3. 从 T3 Code 借鉴什么

本次按 T3 Code 上游提交 [ed9b2a2](https://github.com/pingdotgg/t3code/tree/ed9b2a2552fe947bd1ffccd9b949221d70169e1a) 复核。**工作台持有开发线程，引擎持有原生会话。** 用户刷新界面可以找回仍在等待审批的请求。即使原生会话丢失，工作台也能显示已保存的历史，但要单独判断原任务是否仍在执行、能否继续。

### 3.1 一条消息如何变成一次开发任务

T3 的 [Web](https://github.com/pingdotgg/t3code/blob/ed9b2a2552fe947bd1ffccd9b949221d70169e1a/apps/web/package.json) 使用 React，[桌面端](https://github.com/pingdotgg/t3code/blob/ed9b2a2552fe947bd1ffccd9b949221d70169e1a/apps/desktop/package.json) 使用 Electron，[移动端](https://github.com/pingdotgg/t3code/blob/ed9b2a2552fe947bd1ffccd9b949221d70169e1a/apps/mobile/package.json) 使用 React Native。三端共用连接逻辑，经认证后通过 WebSocket RPC 等接口访问执行设备上的 [TypeScript 服务](https://github.com/pingdotgg/t3code/blob/ed9b2a2552fe947bd1ffccd9b949221d70169e1a/docs/internals/02_effect-services.md)。后者用 Effect 管理服务与资源，持有 SQLite、项目文件、Git 和 Agent 进程。Anybox 已有自己的外壳和 Nya 生命周期，工作台只需实现应用内的业务部分。

以“修复登录超时并运行测试”为例，以下追踪空闲线程上立即开始的一轮。左列是 T3 源码，右列是 Anybox 的拟议做法。

| T3 的处理步骤 | 对工作台的意义 |
| --- | --- |
| 1. [Orchestrator](https://github.com/pingdotgg/t3code/blob/ed9b2a2552fe947bd1ffccd9b949221d70169e1a/apps/server/src/orchestration-v2/Orchestrator.ts#L19513) 接收 `message.dispatch`，根据线程状态决定立即开始、干预当前轮或排队。 | 发送时固定执行设备、真实工作目录、引擎实例和请求键。运行中追加的内容要区分“已送达本轮”和“等待下一轮”。 |
| 2. [EventSink](https://github.com/pingdotgg/t3code/blob/ed9b2a2552fe947bd1ffccd9b949221d70169e1a/apps/server/src/orchestration-v2/EventSink.ts#L1296-L1442) 将事件、查询所需的当前状态、命令回执及待执行动作写入同一事务，提交后通知订阅者。 | “已接受”只证明工作台记下了任务。丢失响应时按原请求键查回，不能再启动一轮。展示历史单独保存，有限的增量事件只用于补读。 |
| 3. [EffectWorker](https://github.com/pingdotgg/t3code/blob/ed9b2a2552fe947bd1ffccd9b949221d70169e1a/apps/server/src/orchestration-v2/EffectWorker.ts#L280) 在事务外调用 [ProviderTurnStartService](https://github.com/pingdotgg/t3code/blob/ed9b2a2552fe947bd1ffccd9b949221d70169e1a/apps/server/src/orchestration-v2/ProviderTurnStartService.ts)，由实例对应的适配器建立或续接会话并开始一轮。 | 引擎在项目所在设备运行。即使启动卡住，用户仍能请求停止。还没拿到原生轮次 ID 时先记下取消，迟到的启动结果仍归原任务处理。 |
| 4. [ProviderEventIngestor](https://github.com/pingdotgg/t3code/blob/ed9b2a2552fe947bd1ffccd9b949221d70169e1a/apps/server/src/orchestration-v2/ProviderEventIngestor.ts#L724-L902) 接收消息、工具活动、问题、审批和轮次终态。[ThreadStream](https://github.com/pingdotgg/t3code/blob/ed9b2a2552fe947bd1ffccd9b949221d70169e1a/apps/server/src/orchestration-v2/ThreadStream.ts) 向观察者提供有界快照和增量。 | 当写文件需要授权时，重开页面应看到同一张待答卡。两个客户端同时回答，仅首个有效决定能交给原生请求。子任务结束不能结束父任务。 |
| 5. [轮次结束与检查点](https://github.com/pingdotgg/t3code/blob/ed9b2a2552fe947bd1ffccd9b949221d70169e1a/docs/internals/01_architecture.md#turn-completion-and-checkpoints) 分开处理。T3 可以在引擎回合结束时标记 Run 完成，稍后再捕获 Git 检查点。 | Anybox 还要确认所属工作实际退出。分别显示“已收到答复”“后台工作仍在运行”和“差异计算中”，按[退出规则](#11-停止关闭与资源归属)释放占用。 |

### 3.2 接入一个新 Agent 需要什么

T3 的 [ProviderAdapter](https://github.com/pingdotgg/t3code/blob/ed9b2a2552fe947bd1ffccd9b949221d70169e1a/packages/provider-core/src/server/ProviderAdapter.ts#L896) 将建会话、开一轮、订阅事件、回答请求、打断和后台活动放在同一边界内。[Provider 规则](https://github.com/pingdotgg/t3code/blob/ed9b2a2552fe947bd1ffccd9b949221d70169e1a/docs/internals/03_providers.md)要求按配置实例路由。比如同一台机器上的个人 Codex 和工作 Codex 是两个实例，切换默认账号不能把已有线程的审批送给另一个进程。

| 接入对象 | T3 使用的入口 | Anybox 的建议 |
| --- | --- | --- |
| Claude | [ClaudeAdapter](https://github.com/pingdotgg/t3code/blob/ed9b2a2552fe947bd1ffccd9b949221d70169e1a/apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts) 通过 [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview) 的 `query` 接收事件，以 `canUseTool` 处理工具请求。 | 首版验证 SDK 与指定原生程序的组合，确认审批、问答和中止后的收尾。 |
| Codex | [CodexAdapter](https://github.com/pingdotgg/t3code/blob/ed9b2a2552fe947bd1ffccd9b949221d70169e1a/apps/server/src/orchestration-v2/Adapters/CodexAdapter.ts#L2188) 在一个实例内让多线程共享 app-server，按原生线程和请求路由。 | 使用 [app-server](https://developers.openai.com/codex/app-server/) 的 stdio JSON-RPC，先为每个活动线程独占进程。共享需要另证一轮停止不会影响其他线程。 |
| 其他支持 ACP 的工具 | [通用 ACP 入口](https://github.com/pingdotgg/t3code/blob/ed9b2a2552fe947bd1ffccd9b949221d70169e1a/docs/user/providers-acp.md) 可对接本地命令或注册表中的 Agent。 | 双引擎稳定后，优先验证一个已安装的 [ACP](https://agentclientprotocol.com/protocol/v1/prompt-turn) 工具。按协商结果开放能力，缺少续接就只允许新会话，权限与退出无法保证时不开放执行。 |
| OpenCode、GitHub Copilot | 分别有 [OpenCode 服务接入](https://github.com/pingdotgg/t3code/blob/ed9b2a2552fe947bd1ffccd9b949221d70169e1a/docs/user/providers-opencode.md) 和 [Copilot SDK 适配](https://github.com/pingdotgg/t3code/blob/ed9b2a2552fe947bd1ffccd9b949221d70169e1a/packages/provider-copilot/src/server/sdk.ts)。 | 当通用协议缺少用户确实需要的能力时，再按各自接口接入。连接已有服务与启动自有进程的关闭权限不同。 |

**区分续接、交接和委派。** 同一引擎继续任务可以使用原生会话。换引擎接手需要[筛选历史](https://github.com/pingdotgg/t3code/blob/ed9b2a2552fe947bd1ffccd9b949221d70169e1a/docs/user/portable-handoffs.md)，重新建立会话。由一个 Agent 委派另一个 Agent 则涉及[独立子任务](https://github.com/pingdotgg/t3code/blob/ed9b2a2552fe947bd1ffccd9b949221d70169e1a/docs/user/subagents.md)、权限上限、工作区和父子取消关系。首版支持原生续接和用户手动创建的独立线程并行，跨引擎交接和委派留在后续范围。

### 3.3 是否直接依赖 T3 Code

[T3 的 MCP 接口](https://github.com/pingdotgg/t3code/blob/ed9b2a2552fe947bd1ffccd9b949221d70169e1a/docs/user/outside-agents.md)适合用户已经运行 T3、只希望从别处发起和跟踪原有任务的场景。此时线程、进程和权限仍归 T3，部分委派与预览工具仅供其内部线程使用。当前目标是让只装了原生 Agent 的用户也能在 Anybox 中开发，因此建议工作台直接管理这些引擎。ACP 处理工作台与 Agent 之间的会话交互，MCP 可以另行向 Agent 提供工具，两者职责分开。

## 4. 核心使用流程

### 4.1 开始一个任务

用户在应用内选择执行设备和该设备上的项目目录，创建线程，选择 Claude 或 Codex、模型及该引擎支持的权限模式，输入任务后开始执行。首次发送前显示实际工作目录；尚未安装或登录的引擎给出明确原因，用户可继续查看已有工作。

Git 项目可使用原工作目录或创建独立 worktree。创建前说明来源分支/提交及未提交文件不会自动带入新 worktree。普通目录仍能执行任务，Git 相关操作显示不可用原因。

### 4.2 推进、观察和停止

线程展示消息、工具活动、审批、待发送输入和运行状态。用户可查看当前文件与差异、回答问题、停止本次执行。运行中消息按原生能力区分“已送达本轮”和“等待下一次执行”，不将排队冒充即时干预。

刷新、切换 Anybox 应用或关闭当前界面只结束观察。再次打开时补读持久状态，并接回仍在运行的任务。停止任务后先显示取消中，直到所属活动确实结束才给出终态。

### 4.3 继续或交接

同一引擎优先使用原生会话继续。首版允许不同线程使用不同引擎，每个线程固定自身引擎；首版完成不依赖跨引擎迁移。后续跨引擎接手建议先采用显式“交接为新线程”，展示带入的对话范围、目标设备/工作区和新的权限选择。

例如让 Claude 审查 Codex 的修改时，用户可以选择原始要求、最近结论、测试结果以及明确的提交或差异作为交接材料。新 worktree 不会自动带入原目录的未提交改动。没有可供审查的代码版本时，先提示用户选择差异或等待写入退出后使用原目录。保留源线程，单独选择新线程的权限，不迁移隐藏推理、原生缓存、未完成的工具调用或既有批准。

## 5. 交付范围

| 范围 | 首个可用版本（P1–P3） | 完整验收（P4）或后续 |
| --- | --- | --- |
| 执行引擎 | Claude + Codex，各自模型、参数与原生权限能力 | ACP 和其他引擎按需求增加 |
| 项目与线程 | 项目目录、创建/改名/归档线程、分页历史、一线程一个活动 Run | 多仓库项目、复杂线程分叉 |
| 运行交互 | 流式输出、工具状态、审批/问答、取消、断线重连、按能力排队输入 | 原生高级控制逐项对照 |
| 文件与 Git | 普通文本预览、当前差异、创建/选用 worktree | 内置编辑器、终端、提交/推送/PR、检查点恢复 |
| 上下文 | 同引擎原生续接；线程固定引擎，应用保存独立历史 | 显式交接新线程、同线程跨引擎切换、历史召回工具 |
| 附件 | 承接当前常用图片/文本附件的受管上传、引用与限制，按引擎能力使用 | 其他媒体与更复杂附件处理 |
| 多任务 | 独立工作目录的线程可并行；同一可写目录在应用内串行 | 应用级委派、跨机器子任务、工作流 |
| 部署 | 优先 macOS 本机 Web/桌面与正式本机角色通道 | P4 验收应用自有远端服务；Windows/Linux 单独验收 |
| 旧数据 | 旧应用已退役，原数据保留在磁盘 | 是否提供只读导入及原生续接待用户决定 |

首版不包含公网中继、原生手机 App、团队权限系统、完整 IDE、自动浏览器操作、定时任务或自动 PR 值守。这些能力需独立需求与资源归属设计；已有浏览器/终端外部工具仍由用户正常使用。

现有 Claude 的 Skills/MCP/插件环境继续由原生引擎读取；首版必须正确承接其工具审批及必要的认证问答。高级管理面板、账号额度、子 Agent 详情和原生文件恢复的迁移顺序由 P0 对照决定，未承接时不能宣布达到原 Claude Agent 的能力。

## 6. 领域对象与数据所有权

| 对象 | 应用保存的事实与约束 |
| --- | --- |
| 执行环境 | 本机角色或远端应用实例的稳定身份、可用状态；不把 UI 所在电脑默认为执行设备 |
| Project | 所属执行环境、规范化目录身份、Git 信息和项目偏好 |
| Workspace | 项目原目录或受管 worktree、创建意图、固定基线与实际路径；路径变化需重新核验 |
| Thread | 自有 ID、项目/工作区、标题、归档状态、对话历史与所选 Provider 实例 |
| Provider instance | 引擎类型、受信配置及版本、能力、账号/配置目录身份引用；同类型实例不共用可变状态 |
| Provider session | 与原生会话的限定作用域绑定、代次、可否续接与失效原因 |
| Run | 固定线程/目标/工作区、幂等请求键、输入与参数快照、接受及退出事实、业务结果 |
| Message / Activity | 用户和助手可见内容、工具活动白名单投影、来源、顺序与资产引用 |
| Approval / Input | 原请求身份、原生选项、当前状态、用户决定及是否已交付；迟到回答不得落到另一轮 |

应用保存自己的可展示、可交接历史；原生恢复状态继续由适配器及原生环境负责。两者通过来源与原生引用对账，不能用展示历史冒充原生上下文，也不能把同一消息重复入账。原生历史缺失时，已有应用历史仍可查看，续接明确报告不可用。

认证令牌、认证头、子进程环境和凭据文件不复制进业务历史、事件或日志。SDK 原始对象及类型留在适配器内；浏览器只接收版本化白名单 DTO。附件由应用拥有不可变字节和引用，不能为了绕过原生权限而写入项目目录。

Run 接受后固定目标；切换 UI 当前设备或修改默认模型只影响下一次提交。业务库、资产与原生会话默认随应用卸载保留，删除业务数据不进入本期宿主管理范围。

## 7. 与 Anybox 的架构关系

应用客户端通过自己的网关访问本机角色通道或远端应用服务。执行端在所属进程的唯一 Nya 根内装配业务，再通过 Claude/Codex 适配器控制原生进程；项目、线程和任务都只是业务对象，不创建额外 Context。

| 边界 | 所有者 |
| --- | --- |
| 包身份、不可变安装、版本生效、通用 guard、页面退出与卸载 | Anybox 宿主 |
| 项目、线程、运行、审批、Git、历史、资产和迁移 | 新应用执行端 |
| 原生进程、协议、恢复引用、能力探测和原生错误转换 | 应用私有 Provider 适配器 |
| 远端连接、访问凭据、配对及转发白名单 | 新应用客户端及独立服务 |
| 布局、草稿、活动视图、应用设置与展示语言 | 新应用 Web 界面 |

**本机数据路径。** Web 界面通过应用自己的 HTTP/SSE 与客户端通信。客户端使用 [`channel.request`](../packages/application-api/src/node.ts)，同包执行端在 `channel.handle` 中从本轮根取得工作台服务。已接受的 Run 由执行端持有，[活动保护](modules/products/activity.md)持续到所属工作实际退出。页面断开只取消当前观察请求。本机目标不进入远端连接表，不额外发行本机业务令牌。旧 distribution 组合与正式安装路径分别验收。

[同包通道](modules/package-management/activation.md#同包角色私有通道)只接收有界 JSON，单次请求或返回值上限 1 MiB。建议将命令和观察分开处理。

- **命令**携带请求键，提交后返回稳定回执。显式停止指向原 Run。审批回答还要匹配实例、会话代次、轮次和原生请求，过期时返回最新状态。
- **观察**先取一页快照，再按游标等待一批增量，客户端转成 SSE。对序列化后的整包限制字节数，长文本和附件分块读取。参考 [T3 连接恢复](https://github.com/pingdotgg/t3code/blob/ed9b2a2552fe947bd1ffccd9b949221d70169e1a/docs/internals/09_connection-runtime.md)，游标同时标识事件流及序号，应用完一批后再推进。流已更换或序号过期时重取快照，重连绝不重发业务命令。

**应用接入。** P1 需要分别提供 [Web 挂载](../packages/application-api/src/web.ts)、客户端和执行端纯注册工厂，通过 [`createApplicationRuntime`](../packages/application-api/src/nya.ts) 装配。生产构建还要更新[工作区构建顺序](../scripts/build-workspaces.mjs)、[浏览器资源校验](../scripts/verify-web-assets.mjs)、[应用依赖及资源映射](../scripts/application-artifacts.mjs)和[发行清单与信任示例](../scripts/build-application-artifacts.mjs)。验收从空宿主安装、应用更改、显式打开开始。

按真实资源所有权安排 Nya 组件：持久化、Run 准入与编排、两种 Provider 的进程资源、Git 操作，以及客户端连接/HTTP/通道观察。具体工厂、服务与 inject 在各阶段实现时确定；纯状态转换、投影、校验和配置数据不建立组件。每个实际新增组件同步增加模块手册。

新应用可从已退役 Claude Agent 的提交 `5e3abcd` 选择性迁入 SDK/生命周期/网关实现并注明源码基线，但不运行时导入 `app-harness` 或 `app-personal-agent`，也不抽取跨应用业务框架。共享依赖限于已有公共 API、Nya、SQL、目录和凭据基础适配。`harness server` 名称继续专指 Anybox Harness 的服务端，本应用使用自己的服务名称。

应用拥有独立 `package.json`、依赖、公开入口、构建与测试；注册准备只做纯构造。产物优先输出含 `manifest.json`、可运行载荷及完整依赖的可安装目录，沿用显式本地信任或正式签名规则，宿主不执行 npm/构建脚本。独立服务与 Anybox 注册复用同一业务装配，独立入口不依赖宿主实现；版本生效和旧 distribution 接入分别验证。

建议为新应用选择独立业务库及资产路径，由唯一存储所有者排他持有；这不搬迁或拆分旧应用留下的数据库内容。原生 Claude/Codex 会话、配置和认证仍按对应原生环境归属，应用数据库保存受限引用与自己的业务记录。

## 8. Provider 契约与能力差异

最小契约覆盖：读取已知状态和能力、打开/恢复原生会话、开始执行、订阅事件、回答审批、取消并等待本次工作退出、读取原生历史及关闭所属资源。各方法的确认含义必须区分“应用已接受”“原生已接受”“结果已产生”和“实际退出”。

首版建议使用执行设备上明确选定的原生程序，固定并核验实际版本。Claude SDK 的平台依赖在 Linux x64 上超过当前应用包单文件上限，见[P0 分离验证](coding-workbench-p0.md#linux-x64-复核与分发约束)。打包时仅为工作台排除无需随包交付的原生可选依赖，保留 SDK 运行依赖，在产物说明中列出外部程序。缺失或不兼容时只禁用对应引擎，仍能读历史。正式安装需在没有仓库 `node_modules` 的设备上单独验证。

Codex 通过 app-server 使用自身认证。Claude 使用当前实例选定的原生配置，不覆盖 `HOME`。接入 SDK 时按 [Anthropic 的认证说明](https://code.claude.com/docs/en/agent-sdk/overview#get-started)选择支持的方式，未经批准不能向第三方用户提供 claude.ai 登录或订阅额度。若应用管理 API 密钥，密钥只进入系统 Vault。原生程序可运行、账号可用和对外发行允许的认证方式分别核对。

模型清单、参数、工具执行及权限由引擎负责，不把引擎接入 [Harness 的模型协议循环](../packages/app-harness/src/core/protocol-agents/registry.ts)，也不假设 [Anybox 的工具授权](agent-execution-environments-design.md)能约束第三方进程。

权限、计划模式、原生续接、排队/steer、附件、分叉、回滚、子任务等分别声明能力。统一界面只统一语义可兼容的部分，保留原生选项与限制；权限模式必须由原生引擎执行，不通过自动回答审批模拟。切换引擎或账号不继承上一引擎的批准规则。

被动状态读取不得隐式启动 Agent、MCP、hooks 或登录流程。需要打开真实原生会话的能力发现由用户显式触发，纳入取消、超时和退出跟踪；“未探测”与“不支持”分开。

Claude 先按每 Run 一个 Query 和原生进程验证。两种引擎都按[独占进程方案](coding-workbench-p0.md#已落地的范围)先验证单线程控制与后台工作退出。日后若引入共享服务，单个 Run 的 `done` 仍须等待该轮及其所属工具、后台工作全部结束。共享进程由 Provider 组件关闭并等待退出，停止一轮不得取消其他线程。

## 9. 持久化、并发与恢复

首期采用应用自有 SQLite 状态、请求回执、动作意图和有界观察事件；完整可见历史另行分页保存，不依赖有限事件窗口重建。状态转换通过纯函数决定，外部 I/O 留在受管执行边界。

1. 请求校验、幂等回执、Run 输入和动作意图在同一事务保存，再向原生引擎发送。相同请求键返回原结果，内容不同报告冲突。
2. 状态变化和对应观察事件同步提交。每次订阅有序号与快照版本；游标失效时获取新快照，不重复发送业务命令。
3. 进程重启后逐项对账。未发送可证明的意图与已经可能送达的意图区分；未知外部结果进入 interrupted/待核对，不自动新建一次执行。
4. 原生可恢复会话不等于上次 Run 仍在执行。只有实际原生证据与唯一写入所有权成立，才恢复观察或允许续接；不能凭 PID、超时或最后一条消息猜测成功。
5. 同线程只接受一个活动 Run；初期在本应用内对同一真实可写工作区串行准入。并行工作使用不同 worktree。该规则不锁住外部编辑器或其他应用，必须检测并呈现外部变化。
6. 多客户端同时提交、取消或回答审批时，使用修订与原请求身份判定胜负，客户端不自行合成终态。

运行状态至少能表达已接受、启动中、执行/等待输入、取消中、成功、失败、中断和需要核对。业务结果与退出事实分别保存；结果已返回但仍有所属后台工作时，应用仍报告有活动并保持 guard。收尾差异计算失败独立呈现，不伪装模型还在运行，也不把它隐去为完整成功。

## 10. 工作区、Git 与界面

### 工作区与 Git

所有 Git 和文件操作在所属执行设备完成；请求固定项目和工作区身份。创建 worktree 先记录意图和确定的基线提交，再执行 Git；失败时保留可核对的实际结果。首期不自动执行项目 setup 脚本，不自动 stash、reset、checkout 用户当前目录或清除脏文件。

差异分别标明比较基线和当前工作区状态，不能把所有变化宣称为本轮 Agent 独占产生。文件预览应有大小/编码限制，首期不跟随越过工作区边界的符号链接。worktree 删除必须是显式动作，核对所有使用已退出且无未保存改动；首期不提供强制删除或整树回滚。

### 界面

建议采用应用内三栏：左侧项目与线程，中间对话、活动和输入，右侧按需打开文件/差异。执行设备、工作目录、引擎/模型和任务状态在当前线程上下文中可见；高级设置按需展开，空态引导到第一个可执行动作。

输入区保留每线程草稿及附件，审批靠近所属任务展示。队列、未确认发送和取消中均有明确文案。隐藏挂载保留位置与草稿，暂停不必要的布局和观察；dispose 等待自身观察、订阅、上传与 UI 资源退出。

布局留在应用内，使用宿主现有桌面外观、主题和可选语言建议契约，不为这个应用增加宿主业务侧栏。首版按现有语言方向提供中英文主流程词条，原始代码、工具输出和用户内容保留原文。窄窗口先做可用布局，原生手机客户端另行计划。

## 11. 停止、关闭与资源归属

| 动作 | 预期行为 |
| --- | --- |
| 切换线程/应用、断线或关闭客户端 | 保留已接受执行；释放本次观察，重连补读 |
| 停止 Run | 关闭后续输入准入，结清待回答请求，向原生发送取消，等待该 Run 所属工作结束 |
| 归档线程 | 保留历史；有活动执行或未处理写入时拒绝并说明 |
| 停止应用/角色 | 先按现有 guard 协商；进入被允许的关闭后停止准入，取消并等待所属任务、进程与写入 |
| 更新或卸载包 | 遵守全部角色和页面的 guard、canClose、真实 dispose 与代码使用证明；忙碌保留待处理 |
| 原生崩溃/退出未知 | 保存中断或待核对状态，保留必要资源信息，不重放任务或谎报清理完成 |

Nya 组件 `apply` 完成初始化后返回，长期工作不阻塞启动。Effect 登记并等待自己的资源清理；组件通过本轮 `deps` 获取依赖，控制面需要当前服务时从根读取。浏览器、应用、Provider 与宿主使用锁分别履行各自生命周期，不能以“Agent 正在开发”绕过宿主退出保护。

## 12. 旧应用退役与旧数据

2026-12-16 用户决定提前删除 Claude Agent，不再等待本计划完成替代：`packages/app-claude-agent`、其默认组合注册、专属测试与组件文档已移除（[退役记录](../.agents/notes/implemented/simplification/2026-12-16-retire-claude-agent.md)）。最后的源码基线为提交 `5e3abcd`，下文以固定链接引用。新应用继续采用独立身份及数据命名空间 `coding-workbench` / `packages/app-coding-workbench`；P0 探针所需的 Claude Agent SDK 改为仓库根开发依赖，应用目录仍在 P1 创建。

退役不删除数据：执行端业务库中 `claude-agent` 迁移域（v1–v6）的线程、Run、附件、审批与授权记录，客户端库中的 `claude_agent_client_*` 远端连接及系统凭据，以及用户 `~/.claude` 原生会话均原样保留，但当前没有代码读取。是否以及何时为开发工作台提供旧线程导入**尚待用户决定**；若需要，按下列原则实现只读导入，并以提交 `5e3abcd` 的存储格式和旧格式样本验证：

1. **盘点与快照。** 依据旧 [Store 迁移](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/packages/app-claude-agent/src/core/store/component.ts)列出实际格式，在停机后的一致快照上读取；不包含认证秘密，不改写 Claude 原生会话文件。
2. **幂等导入与验证。** 新应用保存来源实例/线程/修订和导入记录，先导入为可查历史，核对数量、附件摘要及原生引用；部分失败显示成功范围，再次导入只观察或继续原操作。缺失的原生转录明确标注，不合成内容。
3. **原生续接。** 续接必须确认原环境、账号、工作区和会话兼容；旧会话授权不自动扩大或跨引擎复制，远端访问凭据由新应用自己的流程重新建立。

旧应用的能力清单仍以[能力对照](coding-workbench-capability-audit.md)盘点，用于决定新应用的范围，不再作为撤下旧入口的门槛。

## 13. 实施顺序与阶段出口

各阶段按依赖推进，不给出缺少实测依据的工期承诺。P0 的协议探针和风险发现可调整后续拆分；只有验收证据成立才推进状态。

| 阶段 | 交付内容 | 出口条件 |
| --- | --- | --- |
| P0：范围与原生验证 | 冻结身份、MVP 与旧能力对照；用隔离数据验证两种原生接口、版本、审批、取消、续接和所有权；明确共享 Codex 进程策略 | 记录真实能力/限制及测试证据；无法满足取消与退出契约的路径不进入正式接入 |
| P1：Claude 纵向闭环 | 新应用注册、存储、线程历史、Claude 适配、Run/审批/附件、最小界面、本机角色通道 | 从新装默认关闭到显式打开、完成/取消一轮、重启查看历史全部通过；不导入其他应用业务 |
| P2：Codex 与通用契约 | Codex 适配、Provider 实例隔离、能力驱动 UI、原生续接、同线程准入及独占进程清理 | 两引擎通过相同行为用例，不同线程/实例互不误路由，停止一轮不影响另一轮 |
| P3：可日常使用的工作台 | 项目/线程导航、worktree、文件/差异、可靠重连与草稿、主流程语言和窄窗口 | 两个独立 worktree 的真实任务并行完成；多客户端及首期故障矩阵通过，首个可用版本可发布试用 |
| P4：完整能力 | 旧能力对照补齐、应用自有远端部署/连接、打包与生命周期验收；如用户确认，再加旧数据只读导入 | 能力验收有证据；本机和远端运行/取消/断线可靠；若有导入，不双写原生会话且导入数据可查 |
| P5：按需求扩展 | 跨引擎上下文交接、应用级委派、跨设备任务、PR/CI、终端/浏览器、自动化、ACP | 每项另立范围、资源所有权与验收，不反向阻塞 MVP |

依赖顺序为 P0 → P1 → P2 → P3 → P4。P5 不属于首版承诺。各阶段同步维护本计划、对应组件手册及[需要保留的决策](../.agents/notes/README.md)，按实际需求创建目录与契约。

## 14. 验收与风险

以下是实施期要证明的完整行为。P0 已执行的受控与真实探针范围见[验证记录](coding-workbench-p0.md#本机实际证据)，不能替代下表的完整验收。P1–P3 验收首期范围，远端及可选旧数据导入在 P4 验收，跨引擎交接在其后续阶段验收。

| 场景 | 必须观察到的结果 |
| --- | --- |
| 重复提交、丢失响应、双客户端发送 | 只接受一次业务请求；第二客户端能查询原请求，不重新启动 Agent |
| 原生返回结果后工具/后台工作仍在运行 | 结果可见，但退出与 guard 保持真实；完成时不遗留所属工作 |
| 启动中取消、审批中取消、退出失败 | 无迟到执行或批准；取消不只改 UI；未知退出保留待核对 |
| 页面断线、关闭界面、后台角色重启 | 观察断开不取消任务；重启不重放；历史、审批终态和输入账本一致 |
| 同线程竞争、独立 Codex 进程、双账号实例 | 请求固定原线程/实例，无串话、串凭据或连带取消。若日后共享进程，须重跑隔离与故障用例 |
| 同目录任务、外部文件修改、脏 worktree 删除 | 应用内写入准入符合规则；差异说明真实基线；不清除用户改动 |
| 缺失原生会话、交接超限、附件不可用 | 保留可查历史及来源，说明限制，不假装原生无损续接 |
| （可选）旧数据导入部分失败 | 不双写原生会话，幂等恢复原导入；旧数据和未导入项可查 |
| 本机正式安装、版本生效、卸载 | 纯注册无业务初始化；guard/dispose 与使用锁生效；默认保留数据 |
| 远端设备与浏览器位置不同 | 路径、Git、凭据及任务固定在目标执行设备；断线不转到本机执行 |

验证采用纯函数与适配契约测试、真实协议样本回放、隔离 HTTP/角色通道测试，以及真实 Claude/Codex 和 Web/Electron 的人工或自动验收。mock 通过不能代替真实进程退出、权限机制或原生续接。正式实现阶段按仓库要求运行 `npm run check`，新增的真实调用应显式门控并使用隔离项目和数据。

性能先记录长历史打开、流式更新、重连补读、空闲 CPU/内存和双引擎并行的基线，再确定预算；分页、有界队列和背压从首期纳入。macOS 的通过不自动延伸为 Windows/Linux 通过，平台、运行时和验证过的 Provider 版本分别记录。

主要风险是原生协议变化、历史双重来源对账、进程与后台任务清理、工作目录竞争和旧会话接管。P0 优先验证这些边界；产品范围过大则通过 P3/P4/P5 分界控制，不以提前抽取通用框架解决。

## 15. 当前状态与下一步

已完成技术身份选择、旧能力与数据格式盘点、安装检查、原生协议探针及受控故障测试。macOS arm64 与 Linux x64 上的零模型握手和退出证据按平台记录在 [P0 验证记录](coding-workbench-p0.md#本机实际证据)。

P0 仍未通过：空测试配置没有可用认证，未完成真实模型、续接及审批验收；审批允许/问答、后台任务退出及唯一原生会话写入权等门槛仍需实现和证明。详细缺口与可复现命令见 [P0 文档](coding-workbench-p0.md)。P1–P4 尚未开始，没有新应用安装包。Claude Agent 已于 2026-12-16 退役，当前没有可用的 Claude 应用。

**下一项建议验收同一个真实文件任务。** 在隔离目录中请求写入一个指定文件，分别允许、拒绝、等待审批时取消。检查实际文件内容或缺失、回执次数、迟到回答和全部所属工作退出。随后在新进程中续接同一会话，并验证第二个写入者无法同时接管。两种引擎使用同一组行为预期，各自保留原生证据。尚无专用认证时可先用受控进程补齐乱序、取消和崩溃测试，不能据此跳过[真实验收](coding-workbench-p0.md#p0-剩余门槛)。

## 16. 现状与参考入口

- 已退役实现（提交 `5e3abcd`）：[应用定义](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/packages/app-claude-agent/src/definition.ts)、[SDK 端口](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/packages/app-claude-agent/src/core/sdk/port.ts)、[业务装配](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/packages/app-claude-agent/src/server-runtime.ts)、[存储与实际迁移](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/packages/app-claude-agent/src/core/store/component.ts)。存储当前含 v1–v6，不能只按早期设计中的 v4 表述规划迁移。
- 已退役行为：[Claude Agent 设计](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/docs/claude-agent-design.md)、[组件手册](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/docs/modules/claude-agent/README.md)、[本机角色通道](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/docs/modules/claude-agent/local-execution.md)、[原生能力审计](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/docs/claude-agent-sdk-api-audit-2026-10-18.md)。审计用于盘点，能力和版本实施前再以源码及实际原生版本核对。
- 宿主约束：[应用开发](application-development.md)、[应用包与生命周期](application-packages-design.md)、[独立业务服务](application-standalone-services.md)、[应用私有连接](application-client-isolation.md)、[命名](naming.md)。
- T3 参考入口见[第 3 节](#3-从-t3-code-借鉴什么)及[领域词汇](https://github.com/pingdotgg/t3code/blob/ed9b2a2552fe947bd1ffccd9b949221d70169e1a/docs/internals/00_glossary.md)。本文为适配 Anybox 的建议，未复制其业务实现。
