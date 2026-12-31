# Run 准入与控制组件

[返回执行模块](README.md) · [返回组件文档](../README.md)

Run 把外部请求验证为一个已接受的执行计划，并把所有权交给 [RunRuntime](run-runtime.md)。它不持有持续运行的协议状态，也不提供持久历史查询；历史经 [Session](../sessions/session.md) 查询。

## 实现与装配

- 源码：[组件](../../../packages/app-harness/src/core/run/component.ts)、[输入和状态转换](../../../packages/app-harness/src/core/run/domain.ts)、[程序契约](../../../packages/app-harness/src/core/run/program.ts)、[等待者](../../../packages/app-harness/src/core/run/waiters.ts)。
- 工厂：`createRunComponent(inputs, agents, isHarnessServerClosing?, closingSignal?)`；组件名：`harness-runs`；配置类型：`void`。
- `inputs` 提供 `now()`、`newId()`；`agents` 是已验证的只读 Agent 定义；可选 `isHarnessServerClosing()` 默认为 false，用于区分整个应用关闭与依赖失效。
- 提供 `harness.runs: RunPort` 和受信宿主控制服务 `harness.run-admission: RunAdmissionPort`。
- 注入 `harness.sessions`、`harness.session-runs`、`harness.agent-prompts`、`models`、`harness.protocol-agents`、`harness.run-runtime`、`harness.projects`、`harness.computer-operations`、`harness.unit-attachments`、`harness.context-compaction`。

## 服务接口

| 方法 | 行为 |
| --- | --- |
| `startRun(input)` | 接受并启动 Run；返回已启动或提前结算的 Run，不承诺执行已经完成 |
| `submitInbox(sessionId, input)` | 接受排队消息或本轮引导，返回消息回执 |
| `getInbox(sessionId)` | 读取执行链位置、待发消息与引导状态 |
| `findInboxMessage(sessionId, key)` | 按原提交键查回消息，包括已经绑定和撤回的消息 |
| `updateInbox(sessionId, action)` | 按修订号编辑、撤回、提升或恢复，返回快照 |
| `cancelRun(id)` | 对准备交接中的 program 或 Runtime 发出取消，并返回当前 Run；未知 ID 可返回 undefined |
| `waitRun(id, signal?)` | 等待恢复候选登记、本 Run 准入交接及实际结束，返回 Run；中止 signal 只退出此次等待 |
| `getView(id)` | 获取当前有界临时展示快照；结束后通常为 undefined |

`RunInput` 必须包含非空 `sessionId`、`idempotencyKey`，以及显式的 `parentNodeId: string | null`；可选非空 `modelId` 是 Models 执行配置 ID。`input` 是文本字符串，`images?: { assetId }[]` 为有序图片引用，`files?: { snapshotId }[]` 为已准备的有序文件快照引用；三者至少一项非空，支持纯图片或纯文件输入。不能直接传文件路径或正文代替 snapshotId。旧 `modelProfileId`、`model`、`selection`、`llmPlan` 参数被拒绝。

## Inbox 调度

[消息契约](../../../packages/app-harness/src/core/run/inbox.ts)与[调度器](../../../packages/app-harness/src/core/run/inbox-dispatch.ts)归 Run 组件。每条执行链在首次投递时由 [Session](../sessions/session.md#排队与引导) 建立 Inbox。普通空闲发送带 `onlyIfIdle: true`，登记事务复核同父位置，已占用返回 `inbox-busy`。用户显式并行发送和旧客户端仍可从同一父节点发起独立 Run。引导交给 [RunRuntime](run-runtime.md) 在当前 Run 内处理。

调度器启动或收到 `harness.inbox.changed` 时重读可执行的队列。冻结准入期间收到的通知留到解冻时处理。通知监听器只唤醒调度，提交方无需等待后续执行。每条链先用 `waitRun` 确认前驱实际退出，再按前驱身份和队头状态原子领取一条消息。成功后自动继续，失败、取消或中断后由用户决定是否从上次成功节点继续。退出未确认时禁止恢复。

出队复用完整准入流程，此时才校验模型、项目、权限与上下文。新 Run 保留 `inbox:` 键前缀供内部派发使用，旧键仍可查回。登记回执丢失时只核对本次生成的 Run ID、原始请求及模型与协议快照，确认后交接一次。重启时尚未绑定的准备可能已经调用过压缩模型，必须暂停等待用户确认。已绑定的 Run 按原身份恢复。

[调度集成测试](../../../tests/harness-inbox.test.mjs)覆盖并行分支、退出顺序、准入失败、丢失回执、重启唤醒、关闭和 HTTP 操作。

## 准入流程

同一个 Session 和幂等键的并发调用共享一个准备 Promise。相同键但原始输入、图片或文件快照身份/顺序、父节点或显式模型不同会抛出 `idempotency-conflict`。数据库中的已接受 Run 在读取当前 Agent、模型、Prompt 和附件前返回，因此配置更新、归档或草稿过期不会让重复请求重新执行。

首次请求按以下顺序处理：读取 Session，拒绝归档状态和旧历史模式；检查项目目录可用；解析 Agent；以 `input.modelId ?? session.modelId ?? agent.modelId` 选模；从[单元附着](../units/unit-attachments.md)解析本机 Models 的绑定及会话选中的项目工作区。默认仅使用[项目](../sessions/projects.md)的主 Computer，本机 worker 为 `local:computer`。显式选择多个工作区后，首次运行需要支持工具调用的模型，且每个工作区至少有一项可用的已授权工具。条件未满足时启动接口返回 HTTP 409，会话仍可更换模型或恢复授权后重试。多工作区会话按已保存的绑定 ID、修订和附着代次复核每台机器，生成逐目标的授权和环境提示；加载 Session 固定初始化并在准备时选择兼容的父上下文。固定工具声明必须与[所绑定目标的目录](../computers/environments.md#工具支持清单)中的版本和定义精确匹配，Session 工具选择快照也须验证；否则拒绝续接。Agent 工具配置更改只影响新 Session，不替换已有会话或分支的工具。

没有固定初始化时，[Agent Prompt](../prompts/agent-prompts.md) 提供 instruction/context；单工作区在授权后仍有声明默认 Shell 的工具时，将该工具实际调用名、Shell、平台及工作目录固定到上下文。多工作区分别给出工作区前缀和平台。该内置提示使用 `system` 角色及 `builtin:computer-environment:v2` 版本，用户 Prompt 的显式角色保持原样。本机取当前平台，远端取附着声明的平台，缺失为 unknown；已固定的历史初始化不增补或替换该提示，旧内置角色仍按原快照读取，要采用新内置提示需新建 Session。新 NativeInitialization v3 保存环境快照与获准的工具声明。模型不支持工具时声明为空，选择快照仍保留。旧 v1 和 v2 初始化保持原样。task-template 每次重新解析，但只把 `{{input}}` 替换为本次原始输入一次，并保存 v3 raw/text/template/images/files 快照，图片和文件内容不参与模板替换。历史不重新套用模板。

[协议注册表](protocol-agent-registry.md) 为这些输入创建 `PreparedRunProgram`。Session 的 `registerRun` 事务复核父上下文引用、协议、初始化和单元附着引用（仍为 approved 且 epoch 相同），并通过图片与项目文件组件的同步 retainIn 固定资源引用，再保存接受结果；引用与 Run 一起提交或回滚。只有 `created: true` 的 Run 会交给 Runtime。事务返回已有幂等结果时，当前多余 program 仍需关闭和释放。

兼容父上下文可使用 Run 进程内缓存，最多 16 个上下文，合计估算上限 16 MiB。缓存按 Session 和不可变父上下文引用查找，并校验模型、协议、初始化、单元和 Models 兼容条件。需要重组时，Session 只读取所选祖先链。用量估算以最近实测输入和后续增量为基准。

## 用户级 Skill

标准装配额外注入 [Skills](../skills/skills.md)。已接受的幂等键直接查回原 Run。新 Run 在模型准备和上下文估算前读取一次文档快照。按原始消息开头的 `/名称` 精确匹配到空白或结尾，不解释模板或附件中的命令。停用项报 `skill-missing`，陌生名称和普通路径仍按原文发送。模型支持工具时，在 256 个函数的上限内依次加入读取、创建和编辑工具。已有环境占用某个名称时跳过对应内置工具。只有启用项可供读取，只有配置用户目录才开放写入。创建不要求已有 Skill，编辑要求本轮可以读取。

[纯函数](../../../packages/app-harness/src/core/skill/runtime.ts)生成 `NativeRunInput` v3 的可选 `skills` v1，包含本轮启用项的名称、描述和文件摘要，显式选择另存选中项的名称、摘要与正文。可选的 `writes` 记录本轮实际开放的写工具名称，旧记录没有此字段，恢复时继续只读。任务原文、模板和 Session 初始化保持原样。[编码和续接](protocol-agent-registry.md#用户级-skill)共用这份输入。[Runtime](run-runtime.md#用户级-skill)只在本次运行持有候选正文。准备阶段取消沿用原准入信号，等待 Skills 返回后才结束。

## 向用户提问

提交方在 `RunInput.questions` 声明自己能回答时，准入才会提供内置工具 `ask_user`。模型还必须支持工具，环境工具中不能已有同名工具，并且加上 Skill 工具后仍在 256 个函数以内。[纯函数](../../../packages/app-harness/src/core/run/questions.ts)把结果写成 `NativeRunInput` v3 的可选 `questions` v1。旧记录没有这个字段，恢复时也不会获得这个工具。声明顺序固定为环境工具、Skill 工具、`ask_user`，由[组合函数](../../../packages/app-harness/src/core/run/builtin-tools.ts)统一给协议编码、批次校验和操作写入使用。

是否声明会改变这次 Run 的函数集合。同一分支前后两次 Run 一个声明、一个不声明时，原生历史的托管工具指纹不同，准入会改用应用历史重新编码，和 Skill 目录变化时一样。

`answerQuestion(runId, { operationId }, answer)` 先等启动恢复和该 Run 的交接完成，再交给 [RunRuntime](run-runtime.md#向用户提问)。只有当前进程持有的 Run 能接收回答。旧客户端仍可用字符串 `requestId` 作第二个参数，须通过[操作唯一性检查](../sessions/session.md#受信执行记录端口)。

## 工具脚本

内置工具 `run_tool_script` 让模型写一小段 JavaScript，在程序里调用本次 Run 的环境工具，只把最终值交回模型。它默认提供，没有开关。标准装配为此注入[脚本引擎](scripts.md)。下面的条件都满足时，准入才提供它：

- 脚本引擎给出了引擎身份，也就是部署里有可用的独立 Node.js。
- 模型支持工具。
- 本次 Run 至少声明了一项环境工具。
- 加上 Skill 工具和 `ask_user` 后不足 256 个函数。
- 环境工具里没有同名工具。

[纯函数](../../../packages/app-harness/src/core/run/scripts.ts)把结果写成 `NativeRunInput` v3 的可选 `scripts` v1：`{ version: 1, engine, results? }`。`engine` 是接受时的[引擎身份](scripts.md#引擎身份)，这次 Run 的程序只在这个引擎上执行。旧记录没有这个字段，恢复时也不会得到这项工具。声明顺序固定为环境工具、Skill 工具、`ask_user`、`run_tool_script`。和 `ask_user` 一样，是否声明会改变函数集合：升级后已有会话的第一次 Run 会改用应用历史重新编码一次。

工具参数是 `{ code }`，`code` 为 1 到 32,768 个字符的程序文本。工具说明控制在 1,024 个字符以内，因为有报告称部分 Chat Completions 提供方拒绝更长的函数说明。执行和入账见 [RunRuntime](run-runtime.md#工具脚本)。

### 结果形状

模型直接调用工具时可以先看结果再决定下一步，写程序时必须事先知道结果长什么样。准入用[纯函数](../../../packages/app-harness/src/core/tool-environments/results.ts)按本次声明的工具生成一份说明，每行是一个工具返回值的类 TypeScript 写法：

- **Computer 工具**：取自 [`@anybox/computer-tools`](../tools/README.md#独立包与环境接入)随内置通用工具维护的结果 schema。仅在原始 ID、版本和定义都匹配时标注。形状相同的工具合成一行，多工作区会话里同一工具的别名合写为 `*__名称`。如果其他工作区声明了同名自定义工具，就只列出匹配的完整别名。
- **MCP 工具**：一行说明全部 MCP 工具共同的外层结构。服务端在工具目录里给出 `outputSchema` 的工具，再各加一行 `structuredContent` 的形状，见 [MCP 执行环境](../tools/mcp-environment.md#工厂与资源所有权)。
- **其他环境的工具**：不描述。工具说明提示模型先直接调用一次。

整份说明不超过 8,000 个字符，放不下的 MCP 工具行以一句“还有 N 个工具没有列出”代替。它只是描述，不用来校验结果。默认九项 Computer 工具的说明约 2,200 个字符。

说明写在 `scripts.results` 里，随本轮用户文本发给模型，位置和 [Skill 上下文](protocol-agent-registry.md#用户级-skill)相同。`results.digest` 是说明全文的哈希。模型的上下文里已经有同一份说明时不重复发送，这次 Run 只保存哈希：

- Run 续接父节点的原生上下文，并且父 Run 的 `results.digest` 相同。
- Run 用应用历史重建上下文（切换模型，或函数声明变了），而历史里某个用户轮次已经带着同样的全文。

其余情况发送全文：会话的第一次 Run、已有会话在升级后第一次得到这项工具、说明内容变了，以及从[压缩摘要](#上下文压缩)开始的 Run，因为摘要替换了原先带着说明的那一轮。

## 上下文压缩

准入用 program 的输入估算和模型快照中的 `limits.context` 判断上下文压力，阈值见[预算](context-compaction.md#预算)。上限未知时不做自动判断，行为与没有压缩时一致。

- **父节点已有摘要**：直接使用。准入经 `loadApplicationHistory(sessionId, parentNodeId, compactionId)` 取得只含摘要消息的前缀，只准备一次，不查进程内上下文缓存。接受时在 `registerRun` 中写入 `applicationPrefix` 和 `compactionId`，这个 Run 成为一个压缩边界；它的后代从边界起按原生记录续接。
- **达到硬阈值且尚无摘要**：关闭刚准备的 program，调用[上下文压缩](context-compaction.md)的 `compact()` 等待摘要，摘要模型是本次 Run 的模型；随后从摘要重新准备。等待期间这次准入保持忙碌，随准入一起被中止。同父并发的 Run 加入同一次生成。
- **摘要失败**：估算仍低于上限时按完整历史重新准备并发送；估算已达到上限时拒绝。
- **达到上限**：无父节点、摘要失败，或使用摘要后仍达到上限时，在接受之前抛出 `context-window-exceeded`。没有 Run 被接受，幂等键没有被占用，输入由调用方保留。
- **介于软硬阈值之间且摘要尚未完成**：按完整历史发送，不等待。

已接受的幂等请求在以上判断之前返回，不触发压缩。

Run 成功结算后，Runtime 调用准入提供的 `onCompleted(run, report)`。回调用结算报告中的 `estimatedContinuationTokens`（下一次 Run 将发送的估算）与该 Run 模型的预算比较，达到软阈值时调用 `compactions.start()` 为结果节点安排后台摘要，摘要模型取会话当时生效的模型。后台生成归压缩组件所有，不延迟结算，失败不影响已结算的 Run。恢复执行的 Run 没有这个估算，不触发后台摘要，由下一次准入处理。同一回调继续负责登记进程内上下文缓存。

压缩只发生在 Run 之间。一个 Run 内部的工具循环超出窗口时仍会失败；提供方以结构化错误码报告的超窗归为 `context-window-exceeded`，没有稳定错误码的保持原类别。

模型请求失败时，Run 保存 Models 的[失败分类](../models/models.md#请求重试与失败分类)，`error` 末尾附状态码、网络错误码和发送次数，例如 `(HTTP 503, 4 attempts)`。同一次请求的重发只对应一个 operation；失败的 Run 不创建节点，后续消息不含它的内容。

## 所有权、取消和关闭

启动恢复不阻塞 `apply`。组件按 [Session 返回的候选](../sessions/session.md#受信执行记录端口)登记每个 Run 的交接，只持有 ID 和所有权版本。认领成功后才取得执行上下文。继续执行前通过 `authorizeRun` 在原 worker 安装栅栏，校验固定的单元附着引用，再调用协议注册表 `prepareResume`。附着被撤销或 epoch 变化时不改绑当前单元，Run 交给 Runtime 清理并结算为 `dependency-unavailable`。恢复使用已接受模型、初始化、原始输入及记录，不读取当前 Prompt，不重新接受 Run。

关闭信号覆盖枚举、认领、准备和交接。枚举迟到时仍须认领原 Run 以排空已有资源。关闭后跳过新的执行准备，已准备的程序交由 Runtime 关闭和释放。交接期间的取消在首次派发前生效，即使意图刚刚写入，也不能据此发出新的模型或工具调用。已有操作只按原身份查回，未派发工具不因此激活 worker。

恢复准备因账户 epoch/协议不兼容被拒绝时，仍交给只清理的 Runtime：持久取消原 worker scope、保存已发生事实、等待实际退出及引用释放，再结算失败。启动还调用 recoverCancelledRuns 排空已结算 interrupted 的遗留 scope，独立于是否能继续协议。

Run 持有尚未交接的 program 和准备阶段 AbortController。`runtime.start()` 必须同步接受所有权：同步抛出表示没有接管，由 Run 关闭 program 并结算；成功返回 Promise 后，无论其后成功或失败，都由 Runtime 清理。

取消未交接 Run 会中止它的 controller，并记录 `cancelling`。取消已交接 Run 使用 Runtime 的 `user-requested` 原因。`waitRun` 先等待恢复候选及 handoff 登记就绪，再等待本 Run 的持久接受交接，避免在记录刚提交但 Runtime 尚未读取时过早返回。其他 Run 的 worker 授权暂时失联或遗留 scope 排空不阻塞本 Run 的等待；signal 在候选登记、交接及运行观察期间均可中止此次等待，不取消 worker 原操作。

Effect 清理先关闭新准入、中止准备并取消已接管的 Run，再等待全部准入和已接受 Run 实际结束。恢复交接、已停止 Run 的目标清理与 Computer 遗留资源排空各自登记。某一支失败或后续任务创建失败时，其他已启动工作仍计入忙碌状态，全部退出后才汇报错误。宿主从 `closeAdmission()` 起使用 `owner-disposed`，单独撤销依赖使用 `dependency-unavailable`。已接受但未交接的 program 只关闭、释放一次。清理失败时结算为 `cleanup-failed`，关闭时传播错误，不创建成功节点。

## 边界与故障

项目不可用、模型不可用、协议不匹配、历史不兼容、估算达到上下文上限或准备失败发生在接受前时，不生成新 Run。接受后即使同步交接被拒绝，Run 和幂等键仍保留并结算为失败。一次接受固定的模型快照和协议代不能在 Runtime 启动时被替换。Run 只消费已准备的程序，不解释 stop reason，不缓存凭据。

## 验证

[恢复与关闭测试](../../../tests/run-recovery-shutdown.test.mjs)在候选枚举、所有权认领、协议准备和调用意图写入处暂停，分别核对外部派发次数、既有观察、关闭原因和失败分支的等待。[Computer 恢复测试](../../../tests/computer-run-wait.test.mjs)还核对原 worker 的取消与关闭回执。

[harness server 核心测试](../../../tests/harness-server-core.test.mjs) 验证幂等、未知模型、同步交接拒绝、快照不匹配、依赖替换与关闭，以及本机单元附着固定与失效附着的恢复结算；[工具库协议测试](../../../tests/native-tool-library.test.mjs) 验证初始 Chat 请求使用 `system` 角色传入 Computer 平台和目录，同时保留用户 Prompt 的角色；[会话树测试](../../../tests/conversation-tree.test.mjs) 验证同父并发、启动窗口取消、等待者中止与分支隔离；[原生 Session 测试](../../../tests/native-session.test.mjs) 验证父引用二次检查和首次初始化竞争；[恢复等待测试](../../../tests/computer-run-wait.test.mjs) 验证跨 Run 等待隔离、观察中止不取消原操作，以及 Effect 仍等待全部恢复与遗留 scope 实际退出。统一执行 `npm run check`。

[工具脚本测试](../../../tests/tool-scripts.test.mjs)验证四种协议下的声明顺序和结果形状说明、同一上下文不重复发送、切换模型后仍只有一份、从压缩摘要开始时重新发送、没有脚本运行时的部署不声明这项工具，以及默认九项 Computer 工具的真实返回值符合各自的结果 schema。其余测试的夹具不提供脚本运行时，所以它们的 Run 不声明这项工具；走默认装配的端到端测试声明它。

[上下文上限准入测试](../../../tests/context-window-admission.test.mjs)验证上限未知、低于上限和达到上限三种准入结果，以及提供方报告超窗时的固定类别；[压缩接入测试](../../../tests/context-compaction-runs.test.mjs)验证后台触发、已有摘要只准备一次且请求不含旧历史、硬阈值等待与同父共享、等待期间关闭、摘要失败的回退与拒绝、重启和切换协议后的前缀。

项目文件只接受已准备的 snapshotId，幂等比较包含 ID 及顺序。新 Run 经 session-runs.readFileSnapshots 获取并校验有界文本，取消使用准入 AbortController，读取后等待 done；协议绑定在模板处理之后附加用户文件资料。已接受幂等请求不重新查草稿期限或源路径，详见[文件引用设计](../../project-file-references-design.md)。

## 归档准入

已接受幂等结果优先于 Session 归档、模型和 Prompt 校验。新 Run 在准备前检查 archivedAt，Session 接受事务再复核，归档先提交时返回 `session-archived`。已准备 program 仍必须关闭、等待实际退出并释放绑定租约；Run 先接受时，Session 归档返回 `session-has-active-runs`，直到取消/完成及资源清理后的终态提交。详见 [Session 组件](../sessions/session.md) 与 [并发行为测试](../../../tests/conversation-tree.test.mjs)。

整根关闭窗口：组合根同步标记 closing 并广播仅用于准入的 AbortSignal。Run 直接入口检查 closing；信号取消尚未完成的 program 准备，使 HTTP 等依赖消费者能够等待请求真实退出，随后 Nya 才卸载 Run 与其依赖。已接受运行的取消、退出和结算仍由 Run/Runtime 清理负责，不在组合根复制依赖图。测试见 `tests/harness-server-core.test.mjs` 的 request-owner 关闭场景。

## 产品运行期准入

`harness.run-admission` 与 Run 属于同一个 Nya 组件，向宿主提供同步 `busy()`、`pauseIfIdle()` 和 `closeAdmission()`。`busy()` 同时检查准备、接受交接、未转移 program 与已接受执行所有权，不只查询 SQLite 的 running 状态。`pauseIfIdle()` 在无异步间隙的检查中，忙时返回 undefined，空闲时冻结新 Run 并返回幂等释放函数；允许多个冻结持有者，直到最后一个释放才恢复准入。

产品活动服务在保存停用目标前调用该冻结端口，覆盖 HTTP 请求已经返回但实际执行仍在继续的 Run。宿主运行期装配器在撤销 Agent 能力前再次取得冻结；忙碌拒绝不取消任务。停用仅在最后一个产品不再引用 Agent 能力时卸载该组件。停止保护和总关闭都按安装时的服务名映射，从根 Context 读取当前准入端口。总关闭调用 `closeAdmission()` 时停止派发、中止准备并立即请求取消已接管的 Run。Run 与 Runtime 的 Effect 等待在途准入、调度和执行实际退出。

[产品运行期测试](../../../tests/harness-server-runtime.test.mjs) 覆盖首次异步读取前的准备窗口、结果早于实际退出、嵌套冻结、恢复准入和 harness server 独立清理。
