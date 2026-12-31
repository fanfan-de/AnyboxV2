# RunRuntime 运行期组件

[返回执行模块](README.md) · [返回组件文档](../README.md)

RunRuntime 独占每个已接管 Run 的 program、在途操作、取消控制、临时展示和清理等待。它通过应用自有的 `RunHost` 操作契约执行协议程序，不解释原生响应或协议停止原因。

正式装配同时注入本应用的[执行环境授权组件](../tools/execution-environments.md)、[Skills 服务](../skills/skills.md)和[脚本引擎](scripts.md)。RunRuntime 读取已接纳 Run 的固定工具绑定，对照原目标核验函数分派，并让撤权可以取消仍持有进程等资源的 scope。首次派发只为实际使用的目标建立 scope。Models 在每次请求真正发送前校验最终声明和准确的多目标绑定。Session 观察、业务结果及资源退出分别记实。

## 实现与装配

- 源码：[组件](../../../packages/app-harness/src/core/run/runtime-component.ts)、[RunHost / PreparedRunProgram](../../../packages/app-harness/src/core/run/program.ts)、[OwnedCall](../../../packages/app-harness/src/core/contracts.ts)、[工具校验和限制](../../../packages/app-harness/src/core/run/domain.ts)。
- 工厂 `createRunRuntimeComponent(inputs, binding?, bindingSource?, resolveTargets?)`。组件名 `harness-run-runtime`，配置类型 `void`。`inputs` 提供 `now()` 和 `newId()`。组合根的同一份[工具注册](../../tool-environments.md#插入与选择)为 Session 和 Run 提供纯目录，为 Runtime 生成执行依赖与 `bind(deps)`。适配器为项目绑定的环境解析确切目标。
- 提供 `harness.run-runtime: RunRuntimePort`。
- 始终注入 [Session](../sessions/session.md) 的 `harness.session-runs`；环境适配器依赖由 `binding.inject` 声明。正式 Computer 绑定加入 [Computer Operations](../computers/computer-operations.md) 的 `harness.computer-operations`，并从附着、传输与本机 worker 观察服务读取[目标目录](../computers/environments.md#工具支持清单)。纯自定义环境可以在未安装 Computer Operations 时执行和结算。四种 Computer 工具服务只由独立 worker 执行器持有，Runtime 不持有 OS 进程。

## 服务与程序契约

| 接口 | 语义 |
| --- | --- |
| `start({ runId, program, resume? })` | 在任何异步读取前同步取得 program 所有权；resume 固定本代 owner 与已有游标；同步拒绝不取得所有权 |
| `cancel(runId, reason)` | 请求取消；reason 为 `user-requested`、`owner-disposed` 或 `dependency-unavailable` |
| `wait(runId, signal?)` | 等待该 Run 的结束和清理；无活跃所有者时读取持久记录 |
| `getView(runId)` | 返回临时视图的结构化克隆，避免调用者修改内部状态 |
| `recoverStoppedScopes(excludeRunIds, signal?)` | 启动时接手终态 Run 已登记的目标清理，返回接手的 Run ID 和清理等待入口，信号可通知恢复观察端结束 |

同 ID、同 program 的重复 `start` 复用已有 Promise；同 ID、不同 program 被拒绝。Runtime 区分 `started` 与 `finished`：第一次实际启动操作后可以返回 started；尚未启动即失败时由 finished 决定返回值。调用方通过 `wait` 等待完成。

程序收到的 `RunHost` 包含取消 `signal`、`readSteers(conclusion?)`、`perform(descriptor, start)`、`executeTools(requests, 'serial')`、`publish(frame)`。`OperationDescriptor` 指定 ID、`model | operation` 类型、序列化 intent、可选初始记录，以及必需的结果转换函数 `observe`。`OwnedCall` 的 `result` 是业务结果，`done` 是资源实际退出，两者必须都被观察。

## 操作屏障与工具循环

每次 `perform` 都按固定顺序执行：检查停止状态；持久化 `startOperation`；再次检查停止状态；同步启动并登记调用句柄；等待业务结果和实际退出；持久化 observation；再允许下一操作。启动句柄与登记之间没有 await，避免取消落在无主资源窗口。

状态写入失败立即关闭新操作准入并中止内部 signal。取消后仍提交已经发生的真实 observation，包括 Apply Patch 部分变更。若 `done` 提前失败，即使 `result` 永不返回也能识别清理失败；如果已有工具结果，还会尽量保留它。

工具按 program 固定声明分派，来源包括各 Computer、自定义环境和 MCP 连接。计划及待办契约仅用于已有 Session 的冻结声明。先整批验证名称、ID 与声明中的参数 schema，再按模型给出的顺序串行执行。调用 ID 必须非空、唯一且不超过 256 字符，工具名称必须精确命中当轮声明。旧 Bash/Apply Patch 参数仍必须恰有对应的一个字段。

协议共享管道在调用 Runtime 之前对整批做纯预检：合法 ID 关联的未知工具名或 schema 错误返回结构化 `invalid-tool-request` 反馈供模型修正，合法同伴返回 `batch-rejected`，整批均未执行。每个 Run 累计最多三批拒绝反馈，第四批终止；额度通过已有 protocolCursor 随模型响应保存并在恢复时继承。Runtime 仍在接受工具前重新验证完整批次，不能把执行、存储或清理异常当作可修正预检结果。损坏或无法唯一关联的 ID、损坏原生 JSON 仍终止运行。补丁文本语法错误属于已经执行的工具结果，沿既有往返路径允许模型修正，不计入纯预检拒绝额度。完整边界见[协议 Agent 注册表](protocol-agent-registry.md#准备与执行)。

Runtime 先保存完整恢复批次与 operation ID，再按 Session 固定的[环境快照](../../tool-environments.md)路由。新目标在持久工具意图前登记作用域准入。纯环境目录校验精确声明，`bind` 生成本代执行注册表。各应用组合根将确切目标的解析委托给环境适配器。Computer 工具的 Session 意图、声明及资源需求在同一业务事务同步接纳到 Computer Operations。目录、注册表与历史适配复用现有应用组件。

Computer 适配在本轮依赖快照内创建，惰性打开原观察 scope；Operations 按需准备确切实例和工作区 binding，再提交独立 worker。Computer 工具使用固定 workspacePath，长进程存活期间 scope 保留实例 pin 和工作区 reservation。模型调用不激活 computer。worker 保存接纳凭证、原结果与实际退出，确认丢失重查同 ID/摘要，不重复派发副作用。

取消先启动环境 scope 的取消，再同时等待在途调用退出，防止等待依赖环境取消才能释放的调用。所有已打开环境都必须完成 close 的实际退出；部分结果与退出错误分别保存。新初始化 v3 固定环境与精确工具定义；已有观察直接复用，有意图而无观察的调用仅向声明支持原操作查询的环境传递 `resuming: true`。未声明或未知结果均不重新执行。恢复中出现的新清理失败优先于之前保存的成功提案。

最终文本最多 65,536 UTF-8 字节；累计工具输出不设 Run 级上限，不因累计字节数终止任务。Session 继续持久统计 `totalToolOutputBytes`：旧 Bash 计 stdout/stderr，其他工具计结果 JSON，进程关闭时收集的尾部输出也计入；图片原字节不进入工具文本结果。各工具自身的单次输出和缓冲限制保持有效。除纯预检拒绝反馈的三批额度外，当前不设置固定模型轮次或工具次数上限。`publish` 每个活跃 Run 只保存一份不超过 1,048,576 UTF-8 字节的克隆快照，广播 `harness.run-view`；展示监听和不可序列化帧不能破坏执行，结束时删除快照。

协议 program 发布展示 v2 的有界完整快照，Runtime 不解释其原生内容类型、停止状态或诊断。模型工具请求保留其来源 exchange；已接纳的本地调用使用 `tool-started`、`tool-observed`、`tool-failed` 事件。前端按 Run、来源模型 exchange、请求 ID、名称和事件位置关联事实，不发布额外 `tools-N` 临时 exchange，也不以请求快照推断工具完成。取消和清理失败时，已经保存的真实工具结果及部分补丁事实继续可查询。

多工作区会话按模型实际发出的别名查回原工具、工作区绑定和确切目标，并把这几项随操作意图持久保存。Runtime 只为实际使用的目标取得作用域。恢复先定位各自曾经打开的作用域，仍使用原操作 ID。各台 Computer 分别提供取消、关闭和实际退出回执，任一目标退出仍未证实时保留失败事实。模型回填和对话历史使用当时的别名。相关用例覆盖[目标分派与恢复](../../../packages/execution-environments/tests/targets.test.mjs)和[四种原生协议往返](../../../tests/native-protocol-agents.test.mjs)。

## 运行中引导

Runtime 通过本轮依赖快照和所有权代次访问 [Session](../sessions/session.md) 的引导。当前模型请求等待结果及实际退出。已登记意图的工具同样等待实际观察，重启后只按原操作身份查回。已开始的脚本及其内部调用作为同一个顶层工具处理。正在等回答的 `ask_user` 仍需单独作答，引导不会代答。

- 每个顶层工具写意图时，由 Session 在同一事务内判断是否已有待处理引导。若有，未准入的调用保存 `tool-skipped`，没有工具意图、开始事件、执行计数或执行耗时。恢复重走该批次时沿用同一决定。应用仍须关闭准备阶段已取得的目标作用域。
- 下一次[协议允许的模型请求](protocol-agent-registry.md#运行中引导)读取已排定的引导。模型操作意图、原生请求和引导 ID 同事务绑定。准备期间再到的引导留给下一次检查。失败或中断后不会按新操作重发结果未知的请求。
- 协议完成时，带候选结论的 `readSteers` 在同一事务中返回引导或保存清理阶段和结论。进入清理后拒绝新引导。清理、取消和结算遵循原退出规则。

[原生行为测试](../../../tests/native-protocol-agents.test.mjs)覆盖已提问时接收引导和同批后续跳过。[轨迹测试](../../../packages/app-harness/tests/trajectory.test.mjs)验证跳过与真实执行的区分及补充输入顺序。

## 用户级 Skill

[本轮准入](run.md#用户级-skill)的内置 Skill 工具与环境工具共用整批预检、操作意图、观察、事件和恢复游标。它们不接受文件路径，也不打开 Computer 或其他环境的作用域。同批其他操作和受管模型发送仍按原授权核验。

- `read_skill({name})` 查询本轮快照。开放编辑时返回完整 `source`、名称和摘要，否则返回指令正文、名称和摘要。
- `create_skill({source})` 提交完整的 `SKILL.md`，只允许新建。
- `update_skill({source, expectedDigest})` 使用读取获得的摘要定位本轮启用项。服务端按原名称更新，停用、改名或文件版本变化时返回 `skill-conflict`。两种写入都复用 [Skills 服务](../skills/skills.md#服务与归属)，发布后不修改当前快照。取消会等待实际清理完成。

进程重启后，有观察的操作复用原结果。未观察的读取只允许当前仍启用且摘要相符的版本，缺失或变动返回 `skill-version-unavailable`，目录外名称返回 `skill-missing`。已记录写入意图却没有观察时，以 `tool-unavailable` 结束，不重发写入。

## 向用户提问

[准入](run.md#向用户提问)开放 `ask_user` 后，它和 Skill 工具一样走整批预检、操作意图、观察、事件和恢复游标，但不打开任何环境作用域，也不经过环境授权。调用参数是 `{ question, options? }`。执行内容就是等待回答，结果是 `{ answer }`。

- `answer(runId, { operationId }, answer)` 使用工具批次已登记的操作身份。等待、回答与写入确认共用这个键。模型调用编号 `requestId` 只在同批内唯一，原样用于协议配对。旧请求由 Session 按整个 Run 的操作账本消歧，再按查到的操作提交。接口与错误码见[回答路由](../web/harness-http.md#api项目会话与-run)。
- 同一操作先到的回答生效。并发相同文本共享一次写入，不同文本冲突。观察提交后才确认，若提交回执丢失，只查原操作的观察。当前属主持有的已答操作可按原操作编号重取同一确认，即便下一问正在等待，也不会改变下一问。取消或进入结算后不再接收回答。
- 取消 Run 或关闭服务时，等待随之结束，这次调用记为 `tool-cancelled`，不会再发模型请求。服务正常关闭后，这个 Run 以已取消结算。
- 进程异常退出后，新属主按原操作重新等待未观察的有效提问，已观察的直接复用原回答。新批次的纯空白问题由[协议预检](protocol-agent-registry.md)拒绝。升级前已登记的批次可能执行过其他工具，恢复到其中未答的空白问题时按 `invalid-tool-request` 失败，不进入等待。
- 等待期间，Run 已经打开的资源保持不变，例如之前启动的进程和工作区占用，结束时照常释放。

## 工具脚本

[准入](run.md#工具脚本)开放 `run_tool_script` 后，这次调用本身和 Skill 工具一样走整批预检、操作意图、观察、事件和恢复游标，不打开环境作用域。Runtime 把程序交给[脚本引擎](scripts.md)执行，程序里可以调用的是本次 Run 声明的环境工具，不包括 Skill 工具、`ask_user` 和它自己。

程序里的每次 `tools.<name>(args)` 回到 Runtime，成为一条独立的操作，和模型直接调用走同一条路径：

- **身份由脚本调用派生。** 操作 ID 是 `<脚本操作 ID>:call:<序号>`，请求 ID 是 `<脚本请求 ID>:call:<序号>`，脚本请求 ID 超过 200 个字符时先取 SHA-256。序号按程序发起调用的顺序从 0 递增，只有通过校验的调用占用序号。
- **意图带父引用。** `RunOperationStart.parent` 是 `{ operationId, requestId }`。[Session](../sessions/session.md#受信执行记录端口) 在登记时核对父操作是同一 Run 里已开始、尚无观察的 `run_tool_script` 调用，并在 `tool-started` 事件里写入 `parentRequestId`。意图的其余内容和模型直接调用时相同。
- **准入不变。** 每次调用先复核 Run 的路由和授权，再按固定授权代次取得准入；首次使用的目标仍在登记意图前打开作用域，Computer 工具仍在同一事务接纳到 [Computer Operations](../computers/computer-operations.md)。
- **串行。** 程序可以写 `Promise.all`，Runtime 按发起顺序逐个执行。

每次调用有三种结局：

| 情况 | 程序里的表现 | Run |
| --- | --- | --- |
| 工具正常返回，包括结果 JSON 里带业务错误 | 得到和模型直接调用相同的结果 JSON | 继续 |
| 名称不在声明里，或参数不符合该工具的 schema | 抛出可捕获的异常；不登记操作，没有副作用，不占用序号 | 继续 |
| 工具不可用、超时、被取消、清理失败，或授权已被撤销 | 程序终止，此后不再登记任何调用 | 按该类别失败，和模型直接调用时相同 |

程序的语法错误、未捕获的异常和超出[限制](scripts.md#限制)都是这次调用的正常结果，交回模型修正，Run 继续；已经完成的嵌套调用保留为事实。这时已经发出的那次嵌套调用不取消，等它提交观察后脚本调用才结算。嵌套调用产生的图片引用照常随观察保留在 Session，但不进入程序，也不带回模型。

接受 Run 时的[引擎身份](scripts.md#引擎身份)和当前不一致，或脚本引擎当前不可用时，不执行程序，这次调用以 `script-engine-failed` 的结果返回，提示模型改为直接调用工具。

**取消。** 取消 Run 时终止脚本进程，并取消在途的那次嵌套调用，后者由原有逻辑保存真实观察。脚本调用的 `done` 等到脚本进程实际退出。撤销本次 Run 用到的某项工具授权时，[整 Run 取消](../tools/execution-environments.md#撤权与发送的先后关系)的语义不变。

**进程重启后。** 已有观察的脚本调用复用原结果。有意图而没有观察的脚本调用以 `tool-unavailable` 结束，不重新执行程序：程序执行到哪里无法得知，重跑可能重复它的调用。它已经登记的嵌套调用按记录逐个处理：有观察的保留；没有观察的按[现有规则](../../tool-environments.md#执行取消与恢复)只查回原操作，不重新发送。上一代的脚本进程在通道断开时自行退出，它不持有外部资源。按账本重放后继续执行尚未实施，见[设计](../../code-mode-design.md#后续阶段)。

## 结算、取消与关闭

启动后先读取 Session 保存的 Run 和项目归属，验证原生上下文模式、绑定代与完整模型快照和 program 一致。执行结束时中止新操作，取消仍在途句柄，等待每个 `done` 和所有受管 Promise。已打开环境用 `<runId>:tool-environment-scope-close` 和 `intent.kind=tool-environment-cleanup` 保存关闭操作。`environments` 中每项保留 `environmentId`、`result`，多目标 scope 还包含 `targetId`。正常路径在保存关闭观察后，按各目标自己的实际退出证明解除授权占用。Computer 适配终止并等待进程组，释放实例与工作区引用并报告剩余输出。随后执行 `program.close()`，等待取消状态写入，再请求 Session 原子结算。正常模型完成也关闭 scope。最终 `program.release()` 在清理和持久结算之后释放绑定租约。

清理先按原操作身份查回未决观察。读取恢复游标、操作记录或登记关闭操作失败时，停止依赖账本的查回，仍取消并关闭本次打开的环境，等待实际退出。各目标分别核实退出证明，已确认的目标释放占用，无法证明退出的目标继续保留占用。读取失败不会触发工具重发。

Runtime 只向每个在途句柄发出一次取消，覆盖提供方在交回句柄时同步撤销依赖的情况。同一个活跃 Run 的用户取消和宿主关闭共用一次取消写入。依赖撤销不会替换这次写入。即使取消发生在结算提案保存期间，提交终态前也须等待写入并复核结局。提交失败或确认丢失时只再次请求 Session 幂等结算，已经关闭的环境不会再次收到取消或关闭。

历史读取适配集中处理旧 `computer-scope-close` ID、`tool-process-cleanup` / `computer-scope-cleanup` 意图及未包裹的 Computer 回执。恢复复用已存在操作与不可变观察，不新建替代身份，也不将新格式回写到旧观察；仍须等待本次实际退出。即使历史回执已经成功，恢复中新发生的 `done` 失败也必须保留为清理失败。

清理错误优先成为 `cleanup-failed`；持久状态读写失败沿用 `state-write-failure`；依赖撤销成为 `dependency-unavailable`；普通用户取消或 owner 关闭成为 cancelled。清理失败与状态故障不能被普通取消掩盖，也不能生成成功节点。结算提案先保存到独立恢复状态；提交确认丢失时复用原终态、节点与事件，不重新创建节点。未知执行不会自动重放。

Effect 先停止接收，再取消并等待所有活跃 Run，清空临时视图，最后传播累计清理错误。中止 `wait` 的 signal 只移除这个等待者，不取消 Run。

## 进程重启接续

正常运行清理只读取当前 Run 的耐久恢复游标。每次成功结算后，Runtime 调用 `start()` 收到的可选 `onCompleted(run, report)` 一次，把结算后的 Run 和 program 的退出报告交给 Run 准入；回调失败不改变已结算的 Run。准入用它登记可用的原生续接句柄，并判断是否安排[后台上下文摘要](run.md#上下文压缩)；没有续接句柄时下一轮从持久记录恢复。缓存由 Run 准入按父上下文管理。恢复接管的 Run 不带这个回调。

Run 接管 `run-state` v10 的独立 resume 状态，提升 runOwnerEpoch，并先在已使用 worker 安装栅栏，再准备程序。Runtime 的 response 阶段复用完整工具批次、operation ID 和已观察结果；Session 原子消费观察及累计输出统计，恢复时不会因已有统计值超过旧 128 KiB 门槛而终止。cleanup 阶段重查原 close-scope，settling 阶段重用已保存提案。协议 Loop 解释 opaque protocolCursor，先回放已保存原生响应，再固定下一增量请求；不恢复旧 Run phase 写入路径。

protocolCursor 的可选 `toolRequestCorrections` 保存当前 Run 已使用的纯预检拒绝额度，缺省为零；它属于协议续轮账本，不是 worker 工具执行次数。重放最后耐久响应时复用已保存的额度，下一模型请求登记前的同一拒绝可确定性重建；不会在进程恢复或成功工具批次后重新获得三次额度。

Runtime 进程 SIGKILL 后，worker 存活且模型响应已保存时可接续。恢复根据耐久记录打开实际使用过的目标，各自核对退出证明。继续运行还须核对固定声明与授权。`model-pending` 且响应未保存的 Run 结算为 `interrupted`，启动恢复仅清理已有目标。账户或参数不兼容时也先排空原资源。无法证明退出的目标保留未知状态。组件卸载、依赖撤销或应用正常关闭仍取消并等待所属 Run，空闲 worker 由其独立生命周期管理。

## 验证

[环境运行期测试](../../../tests/tool-environment-runtime.test.mjs)覆盖恢复读取持续失败、延迟或失败的退出、多目标分别释放以及终态写入故障。[工具库运行期测试](../../../tests/tool-library-runtime.test.mjs)会启动常驻子进程，验证恢复读取失败时进程在结算前已退出。[核心测试](../../../tests/harness-server-core.test.mjs)覆盖取消写入与依赖撤销、结算提案并发。

[harness server 核心测试](../../../tests/harness-server-core.test.mjs) 覆盖早期取消、结果/退出分离、清理异常、Runtime 组件替换；[工具循环](../../../tests/tool-loop.test.mjs) 覆盖串行批次、纯预检反馈、超过旧累计输出门槛后的后续工具与模型调用、最终文本限额、退出等待；[工具库运行期测试](../../../tests/tool-library-runtime.test.mjs) 覆盖文件读取累计超过旧门槛仍能完成，以及进程尾部输出不再导致超限失败；[Apply Patch 循环](../../../tests/apply-patch-loop.test.mjs) 覆盖错误参数修正、部分变更与取消；[会话树](../../../tests/conversation-tree.test.mjs) 覆盖结算原子性；[真实故障注入](../../../tests/computer-worker-resume.test.mjs)覆盖独立 worker 与 Runtime 进程 SIGKILL、确认丢失、取消断网和清理接续；[协议恢复测试](../../../tests/computer-protocol-resume.test.mjs) 验证工具预检修正额度跨恢复继承。统一执行 `npm run check`。

[工具脚本测试](../../../tests/tool-scripts.test.mjs)覆盖：程序组合 Computer、自定义环境和 MCP 工具，每次调用单独登记和观察；引导到达时已登记的程序及其子调用继续执行，同批后续顶层工具跳过；程序失败、被拒绝的调用和未声明的名称作为结果交回模型；工具底层失败时程序和 Run 的结局与模型直接调用相同；引擎身份不一致时不执行程序；取消和撤权后嵌套调用、脚本进程都实际退出；服务进程被强杀后，接管方不重跑程序、不重复任何调用。

图片读取和 data URL 编码属于模型 operation 的内部工作，与网络请求共享取消和实际退出屏障。文件工具使用图片组件导入原字节；Runtime 将图片引用与工具观察交给 Session 同事务保留，只在提交后交 program 私有许可表接纳，不接触原图字节；图片读取/校验失败阻止发出模型请求，清理失败不创建成功节点。
