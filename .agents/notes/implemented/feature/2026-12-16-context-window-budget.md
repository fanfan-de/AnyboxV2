# Agent Note: 上下文预算与超窗类别

Status: implemented

## 问题

Run 准入不检查模型上下文上限，超窗由提供方报告：Anthropic 归为 `incomplete-response`，其余协议的 HTTP 400 归为 `provider-failure`，与其他失败无法区分。这是[上下文压缩计划](2026-12-16-context-compaction-plan.md)的第 1 步，可以独立交付。用户在 2026-12-16 要求按计划开始实施。

## 决策

阈值取值由用户在 2026-12-16 确认；其余为协作者按计划作出的实施决定。

- 新增纯函数 `contextBudget` 与 `contextPressure`（`packages/app-harness/src/core/compaction/budget.ts`）。软阈值取上限的 75% 与 200,000 tokens 中较小的一个，硬阈值取 90%。上限未知或估算缺失时结果为 `unknown`，不做自动判断。
- 准入在 program 准备之后、接受之前比较输入估算与模型快照的 `limits.context`。达到上限时抛出 `context-window-exceeded`：不访问提供方，不接受 Run，不占用幂等键，已准备的 program 被关闭和释放。HTTP 返回 413。
- Models 新增固定错误码 `context-window-exceeded`。Responses 与 Chat Completions 识别错误码 `context_length_exceeded`，来源包括被拒绝请求的错误体、失败的终态响应和流内错误事件。单次文本生成另外识别 Anthropic 的停止原因 `model_context_window_exceeded`。
- Anybox Harness 的 Anthropic 循环把 `model_context_window_exceeded` 归为 `context-window-exceeded`，`max_tokens` 仍是 `incomplete-response`。
- 分类只看结构化错误码，不解析错误消息。Anthropic 与 Gemini 的 HTTP 400 只在消息里说明超窗，保持 `provider-failure`。
- 读取错误体只对 4xx 响应进行：传输层增加 `classifyHttpStatus`，Responses 与 Chat Completions 用它把范围限定在被拒绝的请求。原因是此前这两个协议不读取失败响应的正文，5xx 的正文可能不结束。
- Personal Agent 的类别映射增加一行，把 Models 的新错误码映射回 `provider-failure`，使它的行为不变。它没有上下文压缩，不在本计划范围内。

## 备选方案

- **按错误消息匹配超窗**。可以覆盖 Anthropic、Gemini 和一些兼容端点，但消息没有契约，计划已写明“没有稳定错误码的保持原类别”，未采用。
- **对所有失败状态读取错误体**。实现更简单，但会让无限正文的 5xx 响应从立即失败变成等到超时，未采用。
- **让 Personal Agent 一并使用新类别**。它的界面和文档没有这个类别，属于该应用自己的变更，未采用。

## 影响与代价

- 估算是近似值：未被提供方实测的内容按 UTF-8 字节数除以 3 计算，对英文偏高。估算达到上限而实际仍能放下的输入会被拒绝；步骤 4 接入压缩后，有父节点的情形先尝试压缩。
- Models 的错误码集合多了一项。`generateText` 对 Anthropic 的 `model_context_window_exceeded` 由 `incomplete-response` 改为 `context-window-exceeded`。
- Responses 与 Chat Completions 现在会读取 4xx 响应的正文，上限仍是传输层已有的 32 MiB。
- Run 的失败类别多了一项，旧数据不受影响。

## 验证

- `packages/models/tests/context-window-errors.test.mjs`：两个协议的错误体、终态响应和流内错误分类，非字符串或缺失的错误码、畸形正文和 5xx 保持 `provider-failure`，Anthropic 与 Gemini 的 HTTP 400 保持原类别。
- `packages/models/tests/generation-anthropic-gemini-errors.test.mjs`：原有一条期望随行为改为新类别。
- `packages/app-harness/tests/compaction-budget.test.mjs`：阈值取值与边界。
- `tests/context-window-admission.test.mjs`：上限未知、低于上限、达到上限三种准入结果；拒绝后没有 Run、幂等键可重用、准入不再忙碌；三种协议由提供方报告超窗时 Run 以固定类别失败；四种协议未识别的错误保持 `provider-failure`。
- 全量检查结果见[文档与收尾](../process/2026-12-16-context-compaction-docs.md#验证)。
- 未验证：真实提供方返回的错误形状。分类依据计划所引的官方文档，测试使用脚本化的响应。

## 关联

- [上下文压缩设计与实施](../../../../docs/context-compaction-design.md)
- [Models 协调服务](../../../../docs/modules/models/models.md)、[Run](../../../../docs/modules/execution/run.md)
- 后续：[Run 准入接入](2026-12-16-context-compaction-admission.md)
