# 协议 Agent 注册表组件

[返回执行模块](README.md) · [返回组件文档](../README.md)

注册表把一个 Models 原生驱动注册代与对应协议 Loop 固定配对，按 Run 准备独立 `PreparedRunProgram`。它持有准备和 Run 的租约，不另建一份原生执行上下文，也不替代 Models 的协议注册服务。

## 实现与装配

- 源码：[注册与准备](../../../packages/app-harness/src/core/protocol-agents/registry.ts)、[公共契约](../../../packages/app-harness/src/core/run/program.ts)、[共享交换管道](../../../packages/app-harness/src/core/protocol-agents/shared.ts)、[展示投影](../../../packages/app-harness/src/core/protocol-agents/projection.ts)。
- 工厂：`createProtocolAgentsComponent()`；组件名：`harness-protocol-agents`；配置类型：`void`。
- 注入 `models`、`models.settings`、`models.protocols` 和 `harness.image-assets`。提供 `harness.protocol-agents`，其运行接口为 `ProtocolAgentPort`，受信绑定接口为 `ProtocolAgentRegistry`。

## 接口与固定版本

| 接口 | 行为 |
| --- | --- |
| `protocolForModel(modelId)` | 从 Models 执行配置的原生参数协议取 ID；模型不存在时报 model-unavailable |
| `register(protocolId, driverLease)` | 注册受支持的驱动/Loop 配对，返回本绑定代 `generationId` 和异步 `unregister()` |
| `prepare(input)` | 获取同代驱动租约，打开原生 execution，返回只能执行一次的 program |
| `prepareResume({resume,signal})` | 从已接受快照、指定成功父链与本 Run 记录重建 execution，使用协议游标回放最后已保存响应 |

支持的协议为 `responses`、`anthropic-messages`、`chat-completions`、`gemini-interactions`。DeepSeek 使用标准 `chat-completions` 与 `runChat`，没有单独绑定或旧协议别名；旧协议历史可查看但不能准备或续接 Run。注册表不是任意脚本或 SDK 的动态加载器。

`PrepareRunInput` 包含 runId、sessionId、modelId、signal、initialization、input，以及可选 history 和 fileContents。新 initialization 使用 `schemaVersion: 2`、`tool-library-v1`、Prompt 快照、实际工具定义与 Session 不可变 toolSelection；声明必须属于已选择的稳定 ID/版本，且完整定义精确匹配。旧 schemaVersion 1/known-tools-v1 仅接纳原 Bash/Apply Patch 定义，原 JSON 不改写；均不允许重名。新 input v3 保存 raw、text、template、有序 images 和 files 引用；旧 v1 无附件，v2 按 files=[] 读取。fileContents 是受管读取的本轮文件正文，编码前核对其引用与 input.files 一致，仅忽略会变化的 expiresAt。

`ProtocolBindingSnapshot` 保存 protocolId、由绑定代和驱动代组成的 generationId、实际 driverVersion、Loop 版本（四种协议均为 1.5.0）、execution 实际记录格式（四种协议均为 2）和新 Run 的 `viewSchemaVersion: 2`。驱动、Loop 与记录格式用于恢复兼容判断；展示版本不是原生恢复的新门槛。旧 binding 的展示版本保留原值，旧原生记录在查询时重新投影为展示 v2，不改写历史 JSON。

## 准备与执行

prepare 先验证历史的协议、Loop 版本、记录格式和工具契约；checkpoint 必须是对象，其 protocolId、recordFormatVersion 与 modelSnapshot 必须与历史一致。随后获取 Models 协议租约并核对它仍等于绑定保存的驱动代，防止准备中途切到新驱动。

每个 program 合并调用方、绑定代、owner 与驱动的取消信号。兼容父链通过 `NativeRestoreState` 或缓存的 `NativeContinuation` 交给 `models.openNative`。需要重组时，注册表编码应用轮次并传入 `historyPrefix`。用 `models.settings` 核对目标提供方在该路径上的旧版本和本轮实际 execution 版本。相同提供方的连接身份、地址及认证方式须一致；这条规则是纯函数 [`validateApplicationHistoryScope`](../../../packages/app-harness/src/core/run/history-scope.ts)，[上下文压缩](context-compaction.md)的摘要调用使用同一条。应用前缀可以是完整的应用轮次，也可以是一条压缩摘要消息，注册表对两者同样编码。图片与工具能力仍由目标配置和协议校验。

活跃 Run 恢复使用独立版本化 protocolCursor，由对应 Loop 解释。prepareResume 不重新套模板、不读取当前 Prompt；重建 execution 的完整本 Run 记录后，首次 runner.call 仅回放最后耐久响应。已观察工具按原顺序形成下一增量请求，原请求与工具结果固定后才发出下一模型调用。没有保存响应的 model-pending 不经此接口重发；任意模型阶段接续属于后续独立 exchange owner。

program 的退出报告在新 Run 每次干净退出时给出 `estimatedContinuationTokens`，即下一次 Run 在此上下文上将发送的估算：最近一次模型实测输入加上其后进入上下文的片段。它不依赖是否产生了可复用的进程内续接句柄；恢复接管的 Run 不提供这个估算。

首次执行按协议编码固定 Prompt、当前输入与工具声明；有父历史时只编码新增输入，工具和原生上下文由恢复状态提供。program 的 `execute(host)` 最多调用一次，通过 `createExchangeRunner` 运行协议 Loop。共享管道只负责准备交换、把请求和结果交给 host.perform、串行工具及安全展示，不决定停止语义。

工具调用先经过纯名称/参数批次预检。原生调用 ID 必须合法、在同一批内唯一且在长度上限内。未知或未选择的调用名、已选择工具的参数 schema 错误会作为可修正反馈交回模型，继续由各协议编码下一轮工具结果。反馈保持每个原始 ID，整批中已经合法的同伴调用也返回 `batch-rejected`，整批不产生工具资源、工具操作声明或业务副作用。调用名精确匹配本 Session 固定声明。多工作区会话在声明中保存每台 Computer 的模型别名，例如 `main__exec_command`。四种协议的工具调用、结果配对和跨 API 历史都沿用该别名。原契约负责参数校验，分派器依据受信映射选择工作区。

仅在本轮输入启用[内置提问](run-runtime.md#向用户提问)时，预检还要求 `ask_user.question` 去掉首尾空白后有内容。纯空白返回 `invalid-arguments`，提示模型补充问题正文，计入同一纠错额度。同名环境工具仍按自身声明校验。此规则保留 v1 声明和受管工具指纹。恢复时若回放响应的 exchangeId 与已登记批次一致，该批次可能已执行部分调用，须交给 Runtime 按原操作接续，不能将整批报告为未执行。

反馈 JSON 为 `{error:{code:'invalid-tool-request',reason,message,executed:false,availableTools,schema?}}`。reason 是 `unknown-tool`、`invalid-arguments` 或同批同伴的 `batch-rejected`；message 使用固定说明，availableTools 是实际声明的精确调用名，已选择工具的参数错误附相应 schema。Responses/Chat/Gemini 按原生工具结果结构传回 JSON，Anthropic 同时设置 `is_error:true`。缺失、重复、过长或损坏 ID、损坏原生响应/参数 JSON 仍为致命错误；存储、工具执行、超时、取消及清理故障不转换为预检反馈，也不自动重试副作用。

每个 Run 最多返回三批预检拒绝反馈，第四批拒绝以 `invalid-tool-request` 结束；成功批次不重置累计数。计数位于既有不透明 protocolCursor 的可选 `toolRequestCorrections` 字段，旧游标缺省为零，并随下一次模型响应原子保存。恢复最后耐久响应时从已保存额度开始；在下一请求登记前崩溃会确定性地产生同一拒绝，不重复消耗额度，进入 model-pending 后仍不重发未知模型请求。引导跳过工具与预检拒绝分开处理，前者不消耗纠错额度。

共享交换管道在 prepare 后立即发布白名单输入投影，响应增量及最终替换保留同一 exchange 的 inputs。持久记录投影按 exchange 合并 request/response，只有请求的失败也可展示。`projectNativeRequest` 只读取各协议明确的文本位置；确实包含初始化内容的首请求以接受时 Prompt 快照的 kind 区分 system/context，继承的 Prompt 不附加到后代的增量请求。工具返还、assistant 续轮、图片编码及未知内容块不成为用户文本；本轮 task-template 已执行一次，投影直接读取实际编码文本。没有快照的旧样本按明确原生 role 保守显示。

[流式合并](../../../packages/app-harness/src/core/protocol-agents/stream-batch.ts)由当前模型调用持有，在构造整轮快照前，按协议将可公开的连续文本归入一批。首段和正文、推理之间的切换立即发布。后续正文等待最多 50 ms，推理等待最多 100 ms。定时器从该批首个待发事件起算，累计到 256 个事件或 16,000 个 UTF-16 代码单元则提前发布。工具、用量、状态等事件即时合入。完整响应校正临时展示，失败时发布已有的可展示片段，取消或调用退出撤销定时器和监听器。模型请求、落盘和退出边界不依赖显示节奏。见[合并与并发测试](../../../packages/app-harness/tests/stream-batch.test.mjs)。

被裁过的正文、推理和摘要可带 `textOffset`，表示此字段首个保留字符在原文中的 UTF-16 偏移。只有追加事件继承偏移，完整替换重新计算。保留尾段时避开代理对中间位置。[历史页与分段](../../../packages/app-harness/src/core/protocol-agents/history.ts)复用四协议的输出白名单，查询范围见 [HTTP 手册](../web/harness-http.md#长任务回看)。

inputs 与响应共用既有 48KiB 展示预算和唯一截断提示，裁剪后移除无法定位到正文的引用。展示信封仍为 1，`viewSchemaVersion` 为 2；四个协议各自定义带协议前缀的内容类型、纯投影和流式归约，公共层只固定分派、管理 exchange 与预算，不把语义不同的内容归并为 text/reasoning/tool/status。实时与持久投影使用相同身份和结构，保留父子顺序、消息阶段和原生停止状态；诊断仅显示已保存的白名单部分输出或状态。原生完整事实及私有 continuation 仍归 execution/Session，展示不作为恢复依据，不升级驱动、Loop 或原生记录版本。

program 的 `close()` 缓存关闭 Promise，等待 execution 退出，返回原生记录、可序列化 checkpoint 和 cleanup 状态；`release()` 幂等释放 Run owner 及驱动租约。关闭和释放是两个步骤：资源退出与持久结算完成后才能 release。

## 运行中引导

四种协议都沿用已接纳的 Run、原生 execution、工具声明和累计纠错额度。每次协议 Loop 返回候选成功结果时，注册表请 [RunRuntime](run-runtime.md#运行中引导) 在当前 Run 内检查待投递的引导。若有，沿原对话继续请求模型，只有最后一次确认的响应进入结果关联。此前的回答仍可在过程和原生记录里查看。拒绝、失败或取消不触发额外调用。

[交换管道](../../../packages/app-harness/src/core/protocol-agents/shared.ts)在工具反馈之后、准备下一请求之前读取引导。首请求、恢复时回放的响应和 Anthropic 的 `pause_turn` 空消息续接均保持原样。每条引导使用一条独立用户消息，按接纳顺序放在工具结果和工具图片之后。它只含原始文字，不重新套用任务模板、加载文件或修改提示词和工具。这样后代通过原生恢复、跨协议历史和压缩都能按实际顺序读取引导。

| 协议 | 引导在增量请求中的位置 |
| --- | --- |
| Responses | `input` 中的 `user` 文本，排在所有 `function_call_output` 之后 |
| Chat Completions | `messages` 中的 `user` 文本，排在所有 `tool` 消息之后 |
| Anthropic Messages | `messages` 中单独的 `user` 文本块消息，工具结果消息只包含 `tool_result` 块 |
| Gemini Interactions | `input` 中单独的 `user_input` 文本步骤，排在所有 `function_result` 之后 |

工具因引导跳过时仍使用原始调用 ID 按顺序返回 `error.code = user-steered`、`executed = false`，Anthropic 同时设置 `is_error`。模型请求携带引导 ID 到受信持久化端口，ID 不进入模型正文。[原生协议测试](../../../tests/native-protocol-agents.test.mjs)验证四协议工具配对、候选结果续轮、投影与跨协议历史。[恢复测试](../../../tests/computer-protocol-resume.test.mjs)覆盖旧版响应回放和服务端暂停。

## 绑定代撤销与失败

同协议再次 register 会停止旧代准入、撤销旧代信号，把旧代保留在 retired 集合等待其 owner 释放；新 prepare 使用新代。`unregister` 只移除它自己仍占有的当前条目，等待该代全部 owner 的 done。其他协议条目仍可服务。

组件 Effect 关闭所有当前和已退役条目的准入，取消并等待租约归还。每个 [协议绑定组件](README.md) 在清理时先等待 registration.unregister，再释放其长期驱动租约。即使 Run 正处于本地工具阶段，program.signal 也会立即通知 Runtime 取消。

准备失败时关闭已经创建的 execution 并归还 owner；Loop 错误映射为项目自有失败分类，取消期间的错误交给 Runtime 处理。注册表不保存 Key 或认证头。原生签名和续接数据只进入 Session 受信原生记录；临时/浏览器视图通过白名单投影生成。

## 验证与限制

[原生协议测试](../../../tests/native-protocol-agents.test.mjs) 对四协议验证历史恢复、重启、独立分支、无流式时的即时输入及实时/持久输入一致，拒绝错误 checkpoint；[原生投影测试](../../../tests/native-projection.test.mjs) 验证各原生类型、阶段、停止状态、引用、Prompt 分类、增量与继承边界、request-only 失败、旧原生记录 v1/v2、秘密排除及有界展示不修改恢复记录；[展示解码测试](../../../tests/protocol-view-client.test.mjs) 验证展示 v2 的协议白名单及明确拒绝旧/未知展示版本；[harness server 核心测试](../../../tests/harness-server-core.test.mjs) 验证依赖撤销和实际退出等待。Models 的[运行期测试](../../../packages/models/tests/runtime.test.mjs) 与[生命周期测试](../../../packages/models/tests/lifecycle-review.test.mjs) 验证驱动代、凭据初始化和注销等待。

[工具库原生测试](../../../tests/native-tool-library.test.mjs)、[工具循环](../../../tests/tool-loop.test.mjs) 与 [Apply Patch 循环](../../../tests/apply-patch-loop.test.mjs) 验证未知名称/错误参数反馈、同批合法调用不执行、修正后续轮与拒绝额度；[协议恢复测试](../../../tests/computer-protocol-resume.test.mjs) 验证修正额度跨响应游标恢复且不重放未知副作用。

新 Run 可按[会话树规则](../../session-conversation-tree.md)转换受支持的应用事件。协议私有续接数据仍留在原生记录里。旧文本路径和 `dialogue-v1` 只供查看。统一执行 `npm run check`。

## 图片资源与版本兼容

各协议把模板文本与图片资源 URI 编码为同一个用户 content 数组（Gemini 使用 user_input）；每个 exchange 携带其增量 intent 中图片的匹配 resourceRefs，工具续轮不重复声明无关祖先资源。注册表始终提供 execution 私有读取端口，初始许可仅包含本轮与所选成功父路径资源；工具图片必须先随 Session 工具观察同事务保留，再由 program 接纳引用。作用域固定为当前 Session。Models 在受管 start 后读取字节并生成实际请求。Session 不解释协议 URI，Runtime 不解释图片块。

四种协议均接受 Loop 1.0.0 至 1.5.0 与记录 v1/v2，checkpoint 与历史 binding/snapshot 必须自洽；驱动版本兼容由 Models 明确检查。旧链可包含 v1/v2 的不同 Run，本 Run 内仍固定一种记录格式。

## 用户级 Skill

四协议在本轮用户文本之后、文件资料之前附加 [Skill 上下文](run.md#用户级-skill)，目录只向模型发送名称和描述，显式选中的指令直接附加。它们参与首包估算，随原生请求留存。恢复旧轮次只沿已有记录，切换协议重组历史也不重新读取旧文件。

从本轮输入还原 [Skill 工具](run-runtime.md#用户级-skill)，附加到环境工具声明之后。协议声明、受管出站的模型指纹、整批校验和 Session 意图校验使用同一份定义。工具增减造成指纹变化时，沿用已有的应用历史重组与提供方兼容检查。旧父记录缺少受管工具指纹时，新增 Skill 工具直接使用应用历史重组。执行边界见 [RunRuntime](run-runtime.md#用户级-skill)。

## 工具脚本

本轮输入带[结果形状说明](run.md#结果形状)的全文时，四协议把它附加在 Skill 上下文之后、文件资料之前。它参与首包估算，随原生请求留存；输入里只有说明的哈希、没有全文时不附加。恢复旧轮次只沿已有记录。

从本轮输入还原 `run_tool_script` 的声明，排在 `ask_user` 之后。它和 Skill 工具共用同一套协议声明、模型指纹、整批校验和 Session 意图校验，声明增减同样触发应用历史重组。执行边界见 [RunRuntime](run-runtime.md#工具脚本)。

## 项目文件资料

PrepareRunInput.fileContents 是 Run 从 Session 读取的本轮文件内容。注册表将相对路径、实际行范围和正文按 project-file-context v1 JSON 附加在本轮用户文本之后、图片之前。文件正文不参与 task-template，不成为系统提示词；NativeRunInput v3 只保存引用，原生请求记录保存实际资料文本。父链恢复直接复用原生记录，不读取源文件、不重复附加祖先文件。四种协议复用现有文本编码和 Models 图片 resourceRefs；新初始化为 v2，驱动和原生记录格式不因本次工具反馈改动升级。
