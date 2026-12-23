# 上下文压缩组件

[返回执行模块](README.md) · [返回组件文档](../README.md) · [实施计划](../../context-compaction-design.md)

上下文压缩组件为一个成功节点生成摘要。此后从该节点发出的 Run 以摘要代替此前的历史发送给模型，四种原生协议使用同一机制。组件只持有进行中的摘要调用；已完成的摘要和全部历史组包规则归 [Session](../sessions/session.md)，何时需要摘要由 [Run 准入](run.md)判断。早先的节点、原生记录和轨迹不被改写。

## 实现与装配

- 源码：[组件](../../../packages/app-harness/src/core/compaction/component.ts)、[服务契约](../../../packages/app-harness/src/core/compaction/port.ts)、[对话稿与总结指令](../../../packages/app-harness/src/core/compaction/transcript.ts)、[预算](../../../packages/app-harness/src/core/compaction/budget.ts)。
- 工厂：`createContextCompactionComponent(inputs, agents)`；组件名：`harness-context-compaction`；配置类型：`void`。
- `inputs` 提供 `now()`、`newId()`；`agents` 是已验证的只读 Agent 定义，用于在未指定模型时取 Agent 默认模型。
- 提供 `harness.context-compaction: ContextCompactionPort`。
- 注入 `harness.sessions`、`harness.session-runs`、`models` 与 `models.settings`。`models.settings` 用于判断传输方式和核对提供方版本。组件不依赖 Run、RunRuntime 或协议 Agent 注册表；Run 准入注入本组件。

对话稿渲染、分段、总结指令、摘要校验和阈值判断都是同目录的纯函数，没有额外的 Nya 组件。

## 服务接口

| 方法 | 行为 |
| --- | --- |
| `start(sessionId, nodeId, request?)` | 幂等地启动或加入该节点的摘要生成，不等待结果；已有摘要时返回它 |
| `compact(sessionId, nodeId, request?)` | 启动或加入并等待摘要；`request.signal` 中止的只是这次等待 |
| `status(sessionId, nodeId)` | 返回 `none`、`running`、`completed` 或本进程最近一次 `failed` 及固定类别 |
| `cancel(sessionId, nodeId)` | 取消进行中的生成，等模型调用实际退出后返回；已完成的摘要不删除 |

`request.modelId` 指定摘要模型，缺省为会话当前生效的模型（`session.modelId`，其次 Agent 默认）。`request.tokensBefore` 是调用方对被替代上下文的估算，缺省使用对话稿估算。

`start()` 在创建生成之前检查会话未归档、为原生历史模式且节点已成功完成，不合条件时直接拒绝，不留下失败状态。`compact()` 把同样的检查放在生成内部，失败以 `CompactionFailure` 抛出，`code` 固定为 `context-compaction-failed`，`category` 为固定类别。

状态变化通过 Nya 事件 `harness.context-compaction.changed` 发出，内容只有 `sessionId`、`nodeId` 和 `state`；它是提示，事实仍通过 `status()` 读取。

## 一次生成的步骤

1. 取得并发名额。同时最多两个生成，其余排队，排队中的生成可以被取消。
2. 读取会话，拒绝归档会话和旧 `dialogue-v1` 会话；节点已有摘要时直接返回它。
3. 经 Session 的 `loadCompactionSource` 取得覆盖节点的应用历史：路径上最近一次压缩的摘要（如果有），加上其后的可移植事件。
4. 把事件渲染成纯文本对话稿，按摘要模型的上下文上限决定是否分段。
5. 逐段调用 Models 的 `generateText`；每段把前面得到的摘要与下一段一起总结。
6. 校验摘要后经 Session 的 `saveContextCompaction` 保存。同一节点已有记录时保留先提交的那条。

### 对话稿

用户输入和助手正文原样保留。工具调用写出名称、调用 ID 和参数；工具结果超过 8 KiB 时保留首尾各 4 KiB，并标明省略的字节数。图片写成占位说明，不含图片内容。提供方托管工具的调用与结果按 JSON 写出，过长时同样截断。一个“轮次”从一条用户消息开始，因此工具调用与它的结果不会被轮次边界分开。

### 分段

对话稿估算不超过摘要模型上下文上限的 60% 时，一次调用完成；上限未知时也一次发送。超过时按轮次边界分段，每段为前一步的摘要预留空间，逐段折叠。只有单独一轮就放不下时才在该轮的事件之间拆分，单个事件仍放不下时在其文本内部按字符边界拆分。一次压缩最多 32 段，超过时以 `context-window-exceeded` 失败。

估算规则与 Run 的输入估算一致：UTF-8 字节数除以 3 向上取整。

### 总结指令与摘要

总结指令固定且带版本，不进入 [Prompt 管理](../prompts/README.md)，也不写入会话历史。它要求保留用户的要求和约束、已作出的决定及理由、当前进展、未完成事项、遇到的问题及处理结果，以及路径、命令、标识符等难以重建的细节；要求使用用户的语言、只输出正文、不调用工具。

摘要去除首尾空白后必须非空且不超过 32 KiB，分段过程中的中间摘要适用同样的限制。摘要在会话里以一条用户角色消息出现，外层的固定说明文字与指令共用一个版本号（`instruction_version`）；已有版本的文字不可修改，只能新增版本，因为它是边界之后每个上下文的一部分。

### 模型调用

每次调用使用 `models.generateText`，是独立的纯文本请求，不恢复原生历史，不声明工具。模型有效支持流式且协议声明 `stream` 模式时使用流式传输：每收到一个事件就重置提供方的无响应超时，长摘要不必在单个超时内完成。模型保存了托管搜索工具时，请求同样不带任何工具。

摘要模型读取这段历史时，遵守与“切换模型后重新编码历史的 Run”相同的规则（[`validateApplicationHistoryScope`](../../../packages/app-harness/src/core/run/history-scope.ts)）：同一提供方定义下，历史只能发往原账户范围和原端点。更换 Key 不受影响；修改地址或认证方式后，摘要以 `history-incompatible` 失败，请求不会发出。

## 预算

[预算函数](../../../packages/app-harness/src/core/compaction/budget.ts)由 Run 准入使用，取值为固定常量。

| 名称 | 取值 | 作用 |
| --- | --- | --- |
| 软阈值 | 上限的 75% 与 200,000 tokens 取小 | Run 结算后达到则在后台生成摘要 |
| 硬阈值 | 上限的 90% | 准入时达到则等待摘要 |
| 上限 | 模型快照的 `limits.context` | 准入时达到且无法压缩则拒绝 |

上限未知或估算缺失时判断结果为 `unknown`，不做任何自动决定；手动压缩不受影响。

## 资源归属、取消与关闭

组件持有进行中的生成及其模型调用。每个生成在首次异步步骤之前登记；同一会话同一节点只有一个生成，后来的请求加入并得到同一结果。

取消通过生成的 AbortSignal 传给 `generateText`。生成只在它的模型调用实际退出之后才结束并从在途表移除，`cancel()` 和组件清理都等到这一点。组件卸载、依赖撤销或整根关闭时停止接收新请求，取消并等待全部生成；模型调用的退出失败会使清理以 `cleanup-failure` 失败。

后台生成不阻止应用停止，也不占用 Run 准入的忙碌状态。准入等待中的生成属于那次准入：准入被中止时只结束等待，其他调用方共享的生成继续运行。

进行中和失败的状态只存在于本进程内存。进程退出后它们丢失，需要时重新生成；压缩除模型费用外没有外部副作用，不需要恢复状态机。失败状态最多保留 256 条，按节点覆盖。

## 失败与边界

| 类别 | 含义 |
| --- | --- |
| `unsupported-request` | 模型回复了工具调用，或配置不能用于纯文本生成 |
| `refused-response`、`incomplete-response`、`invalid-response` | 拒绝、截断、空输出或超过 32 KiB |
| `timeout`、`provider-failure`、`context-window-exceeded` | 提供方超时、失败或报告超窗 |
| `authentication`、`insufficient-balance`、`rate-limited`、`provider-unavailable`、`connection-failed` | 提供方拒绝请求或连接失败，见[失败分类](../models/models.md#请求重试与失败分类) |
| `credential-missing`、`credential-unavailable`、`model-unavailable`、`dependency-unavailable` | 模型或其依赖不可用 |
| `history-incompatible` | 历史不能发往当前的连接配置 |
| `session-archived`、`legacy-session-readonly`、`node-not-found`、`invalid-history` | 会话或节点不能压缩 |
| `cancelled`、`closing`、`cleanup-failure` | 已取消、组件正在关闭、资源未能释放 |

失败不改变任何已有事实，也不保存记录。组件不重新发起失败的摘要；单次请求的重发由 [Models](../models/models.md#请求重试与失败分类) 负责。会话在生成期间被归档时，结果在保存事务中被丢弃，以 `session-archived` 结束。取消后节点回到没有摘要的状态，不记为失败。

组件不做 Run 内部的中途压缩，不调用提供方的服务端压缩，不保留最近几轮原文，也不为同一节点重新生成或撤销摘要。需要回到压缩前的上下文时，从更早的节点分支。

## 验证

- [组件行为测试](../../../tests/context-compaction-component.test.mjs)：四种协议各完成一次摘要；同节点并发只调用一次模型；并发上限与排队取消；取消和整根关闭等待传输实际退出；分段折叠；各类失败的固定类别且不保存记录；归档后完成的结果被丢弃；托管搜索模型不声明工具；端点变更后拒绝发送；流式传输。
- [对话稿纯函数测试](../../../packages/app-harness/tests/compaction-transcript.test.mjs)与[预算测试](../../../packages/app-harness/tests/compaction-budget.test.mjs)。
- [Run 接入测试](../../../tests/context-compaction-runs.test.mjs)覆盖后台触发、准入等待和回退，见 [Run](run.md#上下文压缩)。
