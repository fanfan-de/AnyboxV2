# Agent Note: Agent 在 Run 中途向用户提问

Status: implemented

## 问题

原 H-03 的“向用户提问”一直没有交付。模型需要用户做决定或补充信息时，只能结束这一轮，等用户重新发消息。2026-12-20 用户确认这项要做，要求直接实现，并确认做在 Agent 服务里。同一天用户否决了工具审批，见[决策记录](../../rejected/feature/2026-12-20-harness-tool-approvals.md)。

## 决策

用户确认的方向：提问是 Agent 服务（harness server）里的一项能力，不进 Computer worker。下面是协作者在这个范围内做的实施决定。

- `ask_user` 是 Run 的内置工具，走 Skill 工具同一条路径：整批预检、操作意图、观察、事件和恢复游标都相同。它不打开环境作用域，也不经过环境授权。参数为 `{ question, options? }`，结果为 `{ answer }`。
- 是否提供由提交方声明。`RunInput.questions` 为真，且模型支持工具、名称未被环境占用、总数不超过 256 时才提供。结果写进 `NativeRunInput` v3 的可选 `questions` v1，旧 Run 恢复时不会得到这个工具。服务在 `/instance` 能力里声明 `user-questions.v1`，客户端据此决定是否发送这个字段。Web 在支持的服务上总是声明；CLI 只在交互模式声明，单次执行不声明。
- 回答直接成为这次调用的观察，不新建表，也不升级 `run-state`。观察提交后 HTTP 才返回成功。同一调用先到的回答生效，相同文本的重复提交得到同一结果。
- 等待语义：取消 Run 或服务正常关闭时，调用记为 `tool-cancelled`，Run 以已取消结算。进程异常退出后，新的属主对同一个未观察的调用重新等待。提问没有副作用，重复等待是安全的。
- Web 在 Composer 上方显示问题和选项，发送即回答。CLI 交互模式打印问题和编号选项，下一行输入就是回答。

## 备选方案

- **总是提供 `ask_user`，不要求客户端声明**：函数集合保持稳定，但旧客户端和 CLI 单次执行无法作答，Run 会一直等到被取消。未采用。
- **直接在请求体加字段，不检查能力**：旧服务的 `requestObject` 拒绝未知字段，新客户端在旧服务上会提交失败。因此按 `/instance` 能力决定是否发送。
- **为回答建独立的待答表**：可以保留“已回答但尚未成为观察”的回答，代价是增加持久格式和迁移。现在的做法下，观察提交前进程崩溃，用户需要再回答一次。未采用。
- **在页面里另加一个回答输入框**：会话页面用 `querySelector('textarea')` 和 `querySelector('form')` 取 Composer 元素，第二个输入框会和它冲突，还要维护两套输入。改为复用 Composer。

## 影响与代价

- 同一分支前后两次 Run，一次声明、一次不声明时（例如 Web 和 CLI 单次执行交替使用），托管工具指纹不同。这时准入改用应用历史重新编码，这一轮不能沿用原生续接。
- 服务正常关闭会取消正在等待回答的 Run。不新增“跨正常重启保留”的暂停状态。
- 等待期间，Run 已打开的资源保持占用，结束时照常释放。
- Personal Agent 没有接入，按应用间不设共享业务层的约定另行计划。

## 验证

新增和修改的行为测试：

- [四协议离线运行](../../../../tests/native-protocol-agents.test.mjs)：未声明时不提供；模型不支持工具时不提供。回答后结果回到模型；重复和并发的不同回答；取消 Run；关闭服务后不再等待。
- [接管恢复](../../../../tests/tool-environment-runtime.test.mjs)：Runtime 丢失后，新的属主重新等待同一调用，再继续。
- [HTTP](../../../../tests/harness-server-http.test.mjs)：能力声明、字段校验、同源检查，以及 400、404、409 的返回。
- [纯函数与网关](../../../../tests/user-questions.test.mjs)。
- [Web 控制器](../../../../tests/session-client.test.mjs)和[面板](../../../../tests/session-view.test.mjs)。
- [CLI 交互与单次执行](../../../../packages/app-harness/tests/cli-chat-terminal.test.mjs)。

全量 `npm run check`（Linux、Node v24.22.3，`~/.cargo/bin` 在 PATH）：2655 项测试，2633 通过、22 跳过，0 失败，退出码 0。跳过的都是带门控的平台、系统凭据库、真实模型和桌面打包测试。未验证：真实模型是否会在合适的时机调用 `ask_user`，测试只用离线替身；真实浏览器中的界面效果；Windows 与 macOS 平台。

## 关联

- [Run 准入](../../../../docs/modules/execution/run.md#向用户提问)、[RunRuntime](../../../../docs/modules/execution/run-runtime.md#向用户提问)
- [HTTP 接口](../../../../docs/modules/web/harness-http.md#api项目会话与-run)、[Web 前端](../../../../docs/modules/web/web-frontend.md#项目与会话工作区)、[CLI](../../../../docs/cli.md#在终端使用-harness)
- [工具审批的否决记录](../../rejected/feature/2026-12-20-harness-tool-approvals.md)
