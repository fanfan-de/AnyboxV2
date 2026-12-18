# Agent Note: 上下文压缩组件

Status: implemented

## 问题

[上下文压缩计划](2026-12-16-context-compaction-plan.md)的第 3 步：需要一个组件生成摘要并持有进行中的模型调用，支持同节点合并、取消和等待实际退出。Models 的 `generateText` 固定非流式，长输入的摘要可能在提供方超时内无法完成。

## 决策

摘要使用会话当前模型由用户在 2026-12-16 确认。使用纯文本对话稿和 `generateText`、新增组件及其所有权划分是计划中协作者的建议；以下为实施时的具体决定。

- 新增根上的 Nya 组件 `harness-context-compaction`，提供 `harness.context-compaction`，源码在 `packages/app-harness/src/core/compaction/`。接口为 `start`、`compact`、`status`、`cancel`。
- 同一会话同一节点只有一个生成，后来的请求加入；同时最多两个生成，其余排队。每个生成在首次异步步骤前登记，模型调用实际退出后才结束。组件卸载和整根关闭取消并等待全部生成。
- 进行中和失败的状态只在内存中，失败最多保留 256 条。被取消的生成让节点回到没有摘要的状态，不记为失败。
- 对话稿、分段、总结指令和校验是纯函数（`transcript.ts`）。工具结果超过 8 KiB 保留首尾各 4 KiB；对话稿估算超过摘要模型上限的 60% 时按轮次分段折叠，最多 32 段。
- `generateText` 增加可选的 `responseMode`。压缩在模型有效支持流式且协议声明该模式时使用流式传输，事件到达即重置无活动超时。返回契约不变。
- `generateText` 增加可选的 `admit(snapshot)` 回调，在 execution 打开后、请求准备前调用。压缩用它执行与切换模型的 Run 相同的历史范围规则；该规则从协议注册表移到 `packages/app-harness/src/core/run/history-scope.ts`，两处共用。这一项计划没有提到，是实施时发现摘要调用会把历史发往摘要模型的端点后增加的。
- 组件另外注入 `harness.sessions` 和 `models.settings`，计划只列了 `harness.session-runs` 与 `models`。
- 状态变化以 Nya 事件 `harness.context-compaction.changed` 发出，只含会话、节点和状态。

## 备选方案

- **恢复原生历史后追加总结指令**。计划已比较并放弃：原生恢复要求托管工具指纹一致，请求会带工具声明，且无法处理已超窗的历史。
- **在压缩组件里重写一份端点比较**。Models 的公开设置接口不暴露账户范围（`restoreScopeId`），只能比较地址和认证方式，无法与 Run 的规则完全一致，因此改为让 `generateText` 把确切的模型快照交给调用方核对。
- **摘要超过 32 KiB 时截断保存**。会保存不完整的摘要，计划要求视为失败，未采用。
- **取消记为 `failed`**。会让用户主动取消的节点显示失败，未采用。

## 影响与代价

- 每次压缩按全价计入一次完整输入；分段时是多次调用。
- Models 的公开接口增加两个可选字段，默认行为不变。
- 已保存托管搜索工具的模型在受管的 Models 根上生成摘要时不带任何工具，这是 `generateText` 在该形态下已有的行为，本次用测试确认。
- 修改过提供方地址或认证方式后，旧历史无法压缩，与无法在该分支继续 Run 的情形一致。
- 测试里手工装配 Run 的夹具（`installTestProtocolAgents`）现在同时安装压缩组件，因为步骤 4 让 Run 注入它。

## 验证

- `packages/models/tests/text-generation-stream.test.mjs`：四种协议的流式与完整模式结果相同、请求体只差传输字段；非法模式、模型不支持流式和协议未声明时在传输前拒绝；逐事件重置超时（流式在数倍超时的总时长内完成，完整模式超时）；`admit` 在发送前看到确切快照，拒绝后不发送任何请求且后续调用正常。
- `packages/app-harness/tests/compaction-transcript.test.mjs`：渲染、按字符边界截断、轮次打包和拆分、分段计划、输入格式。
- `tests/context-compaction-component.test.mjs`：四种协议各完成一次摘要并核对请求内容；同节点并发只调用一次模型；并发上限和排队取消；取消与整根关闭等待传输实际退出；中止一次等待不影响共享的生成；分段折叠；七种失败与超时各报告固定类别、不保存记录、可重试；归档后完成的结果被丢弃；未知节点和模型在调用前失败；两种协议下已保存托管搜索的模型不声明工具；端点变更后拒绝发送、更换 Key 后允许；流式摘要。
- 全量检查结果见[文档与收尾](../process/2026-12-16-context-compaction-docs.md#验证)。
- 未验证：真实模型生成的摘要质量和长度是否符合指令。测试中的摘要文本是脚本给出的。

## 关联

- [上下文压缩组件手册](../../../../docs/modules/execution/context-compaction.md)、[Models 协调服务](../../../../docs/modules/models/models.md)
- 前项：[账本与历史组包](../architecture/2026-12-16-context-compaction-ledger.md)；后续：[Run 准入接入](2026-12-16-context-compaction-admission.md)
