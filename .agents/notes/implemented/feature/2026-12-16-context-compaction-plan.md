# Agent Note: 应用层上下文压缩计划

Status: implemented

## 问题

Anybox Harness 没有上下文压缩。会话历史只增不减，每次 Run 都发送所选父路径的完整历史。准入阶段不检查模型上限，超窗由提供方报告：Anthropic 归为 `incomplete-response`，其余协议的 HTTP 400 归为 `provider-failure`，无法与其他失败区分。失败的 Run 不产生可继续节点。

用户在 2026-12-16 要求调研实现方式，随后要求制定应用层压缩的计划，并在同日要求按计划开始实施。

## 决策

编写了[上下文压缩设计与实施](../../../../docs/context-compaction-design.md)，并按其中的七个步骤实施完成。每个步骤有自己的记录，见[关联](#关联)；本篇只保留计划层面的方向。

计划的要点如下，均为协作者提出的建议，用户没有逐项确认：

- 压缩作为会话里一个新的上下文边界，沿用已有的 `application_prefix` 边界机制，前缀内容由完整应用历史换成一条摘要消息。原生记录和节点不改写。
- 只做 Run 之间的压缩，摘要覆盖到父节点，不保留最近几轮原文。
- 压缩记录由 Session 持有，放在 `run-state` v16；Run 在接受事务中固定引用。
- 新增 `harness-context-compaction` 组件持有在途的摘要调用，使用纯文本对话稿和 Models 已有的 `generateText`。
- 结算后达到软阈值时后台预先压缩，准入时达到硬阈值则等待。

用户在 2026-12-16 就三项选择作出决定，实施按此进行：软阈值取模型上限的 75% 与 200,000 tokens 中较小的一个，硬阈值取 90%；摘要使用会话当前模型；准入达到硬阈值时由服务端等待压缩完成。三项均有其他选项供比较，用户选择了协作者建议的默认值。

实施中与计划不同的地方记录在设计文档的[实施结果](../../../../docs/context-compaction-design.md#实施结果)一节，其中一项是计划没有提到的：摘要调用需要遵守历史的账户范围与端点规则，为此 Models 的 `generateText` 增加了 `admit` 回调。

## 备选方案

- **提供方的服务端压缩**（Anthropic `compact_20260112`、OpenAI Responses `context_management`）。只覆盖两家官方端点且为 beta，OpenAI 的压缩项加密不可读，切换模型后无法带走。它能在一轮内部压缩，留作后续可选补充，未纳入本计划。
- **恢复原生历史后追加总结指令**。能命中提供方前缀缓存，调研阶段曾作为首选。核对代码后放弃：原生恢复要求托管工具指纹一致，托管发送绑定在具体 Run 的授权上；请求会带上工具声明和托管搜索；且无法处理已超窗的历史。
- **保留最近几轮原文**。Claude 新模型的思考块与对话前缀绑定，DeepSeek 思考模式限制在历史中插入工具调用，未采用。
- **Run 内部中途压缩**。需要改动 Models execution、记录格式和恢复路径，未纳入本计划。

## 影响与代价

新增一张表和一个可空列、一个 Nya 组件、四条 HTTP 路由，以及每次压缩一次全价的摘要调用；分段时是多次调用。压缩之后模型看不到此前的图片。应用和 Models 包的版本号没有随本次变更提升。

## 验证

- 制定计划时，引用的现有机制均对照源码核对：`application_prefix` 边界与历史组包（`session/sqlite-records.ts`）、准入与进程内上下文缓存（`run/component.ts`）、前缀编码与输入估算（`protocol-agents/registry.ts`）、`generateText` 与托管工具绑定（`packages/models/src/component.ts`、`managed-tools.ts`）、用量环阈值（`web/context-usage.ts`）。
- 外部能力对照了 Anthropic 与 OpenAI 的官方压缩文档。Gemini、xAI、Mistral、DeepSeek、阿里云百炼各只检索了一次，结论未逐一对照接口文档。
- 实施后的验证写在各步骤记录中，全量检查结果见[文档与收尾](../process/2026-12-16-context-compaction-docs.md#验证)。
- 未验证：四种协议的真实模型（`ANYBOX_NATIVE_API_TESTS=1` 没有运行）。

## 关联

- [上下文压缩设计与实施](../../../../docs/context-compaction-design.md)
- 步骤记录：[预算与超窗类别](2026-12-16-context-window-budget.md)、[账本与历史组包](../architecture/2026-12-16-context-compaction-ledger.md)、[压缩组件](2026-12-16-context-compaction-component.md)、[Run 准入接入](2026-12-16-context-compaction-admission.md)、[HTTP 与客户端网关](2026-12-16-context-compaction-http.md)、[Web](2026-12-16-context-compaction-web.md)、[文档与收尾](../process/2026-12-16-context-compaction-docs.md)
- [Anybox Harness 待办清单](../../../../docs/harness-todo.md)及其[建立记录](../process/2026-12-16-harness-todo-list.md)
- [Composer 上下文用量环](2026-11-14-composer-context-usage.md)
- [通用内容生成设计](../../../../docs/content-generation-design.md)
