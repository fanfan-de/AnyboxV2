# Agent Note: 等待信号算作提供方有响应

Status: implemented

## 问题

2026-12-22 一次 Run 在 99 次模型请求成功后，第 100 次请求 30 秒没有收到内容，以 `timeout` 结束。该提供方是 DeepSeek，`timeoutMs` 设为 30000。DeepSeek 文档说明请求排队时会持续发送 `: keep-alive` 注释（非流式为空行），推理 10 分钟内没有开始才由服务端断开。Anybox 不把这类信号算作响应，排队超过 `timeoutMs` 就会取消仍然有效的请求。

OpenRouter 的 SSE 注释和 Anthropic 的 `ping` 有同样的作用，因此不是单个提供方的问题。

## 决策

用户确认按通用方式处理，不按提供方分别写：

- **SSE 注释、Anthropic `ping` 和非流式正文之前的空行重新计时。** 前后两类由传输层统一识别，`ping` 由 Anthropic 驱动报告。这替代了[2026-11-11 记录](2026-11-11-stream-inactivity-and-failure-content.md)中“SSE 注释和 ping 不续期”的部分，其余决定不变。
- **只有信号、没有内容时最多续期 10 分钟**，从请求开始或最近一个原生事件算起，重发共用。取值与 DeepSeek 公布的服务端上限相同，作为内部常量，不增加设置项。
- **信号不算内容。** 收到信号后断线仍可重发，信号不写入记录，也不通知界面。
- 设置页的“无新内容超时”改名为“无响应超时”，配置字段和已保存的值不变。

## 备选方案

- 只调大默认超时或用户的设置：真正没有响应的连接也要等同样久，用户仍需猜测排队时长。
- 超时后自动重发：会放弃已经排到的位置并重新排队，还会成倍放大用户设置的上限。
- 任意网络字节都续期：没有写完的事件或正文停住时，会被误认为仍在正常处理。
- 不设总上限：提供方异常时可以靠信号无限占用 Run。

## 影响与代价

真的在排队时，请求可能等 10 分钟再加一个 `timeoutMs` 才失败，期间界面没有单独提示，用户可以取消。Personal Agent 共用 Models，行为相同。没有任何信号的连接仍按 `timeoutMs` 结束。

## 验证

新增用例用受控时钟覆盖四种协议的流式注释与非流式空行、Anthropic `ping`、信号停止后的超时、总上限、内容重置上限、断线重发共用上限，以及未写完的数据不续期。临时关闭续期后，14 项中有 13 项失败。

2026-12-22 在 Linux 开发机运行根 `npm run check` 两次，工作区当时还包含未提交的工具脚本与请求重发改动。第一次 2729 项中 3 项失败、1 项取消，都在 `tests/mcp-execution-environment.test.mjs`：一个 Run 以 `tool-cleanup-failure` 结束，stdio 用例超过 45 秒。该文件随后单独运行 3 次均通过，第二次完整运行 2707 通过、22 跳过、0 失败、0 取消。没有查明第一次失败的原因，也没有在不含本次改动的代码上做对照。

没有用真实提供方验证排队。触发本次变更的那次请求没有保存是否收到过信号，无法确认它当时在排队。OpenAI、Gemini 和 Kimi 的文档中没有找到对应说明。

## 关联

- [Models：等待信号](../../../../docs/modules/models/models.md#等待信号)
- [模型请求重发与失败分类](2026-12-22-model-request-retry.md)
- [等待信号测试](../../../../packages/models/tests/waiting-signals.test.mjs)
- 提供方文档：[DeepSeek](https://api-docs.deepseek.com/quick_start/rate_limit)、[OpenRouter](https://openrouter.ai/docs/api/reference/streaming)、[Anthropic](https://platform.claude.com/docs/en/build-with-claude/streaming)
