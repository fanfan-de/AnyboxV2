# Anybox Harness 审查交接 01

2026-12-23 · 已归档。以下保留当时的复现记录，后续各项均已完成。现行说明见[文档入口](README.md#阶段与验证)。

## 01 已完成 · 恢复期间关闭与存储故障下的资源退出

关闭后晚到的 Run 仍接管原有资源，不再派发新模型请求或工具调用。所有恢复分支退出后才结束关闭。读账本失败也会关闭环境并核实每个目标的退出证明。写入终态出错时只重试幂等结算。停止保护与总关闭都能找到重新绑定的服务。

第 01 项的 136 项定向测试和全仓 `npm run check` 均通过。[Run 手册](modules/execution/run.md#所有权取消和关闭)和 [RunRuntime 手册](modules/execution/run-runtime.md#结算取消与关闭)记录当前行为。[实施记录](../.agents/notes/implemented/bug-fix/2026-12-23-harness-run-shutdown.md)列出取舍和验证边界。

## 02 当时的复现与计划 · 回答只属于原来的问题

**完成标准**　同一 Run 连问两次，即使模型复用调用编号，第一问的旧请求也不能回答第二问。纯空白问题不能卡住 Run，迟到的提交确认不能清掉新草稿。

### 先写三个会失败的行为测试

以下三项已在第 01 项完成后的构建上复现。可直接扩展[现有 HTTP 提问用例](../tests/harness-server-http.test.mjs)、[协议重试用例](../tests/native-protocol-agents.test.mjs)、[提问识别用例](../tests/user-questions.test.mjs)和[会话控制器用例](../tests/session-client.test.mjs)。启动 Run 时传 `questions: true`。

1. **旧回答误投**　在同一 Run 的两个模型轮次各返回一个内置 `ask_user`，两次调用都用 `id = "reused"`。第一问选数据库，答 `SQLite`。等第二问询问地区时，原样重试第一个 HTTP 请求。审查时两次都返回 200，两个不同工具操作的观察都成了 `SQLite`。修复后第二问应继续等待，显式答 `东京` 才能前进。核对两条持久观察和模型真正收到的反馈。
2. **看不见的问题**　让内置工具收到 `{ "question": "   " }`。目前可写入 `tool-started`，Web 和 TUI 去空白后都无法展示，Run 一直等待。测试要有退出清理，避免挂住整套检查。
3. **迟到的确认**　拦住回答请求，提交 `SQLite` 后在相同分支继续输入 `Follow-up draft`，再让原回答成功。当前新文字会被清空。补测改成别的文字再改回原文、切换分支、选择按钮、请求失败和带图片或文件的草稿。

### 建议的改动顺序

1. **沿用已有操作身份。** [批次校验](../packages/app-harness/src/core/run/domain.ts)只保证同一批内的 `request.id` 唯一。[RunRuntime](../packages/app-harness/src/core/run/runtime-component.ts)已经按 Run、批次和序号生成 `operationId`，但 `questions` 仍用模型调用编号作键。让等待、回答、确认和恢复都能定位同一操作。保留原生调用编号供模型协议配对。无需增加第二套持久编号或全局登记表。
2. **贯通事件与回答接口。** 从 [Session 事件写入](../packages/app-harness/src/core/session/sqlite-records.ts)、[Run 入口](../packages/app-harness/src/core/run/component.ts)到 [HTTP 投影及路由](../packages/app-harness/src/http/handler.ts)，追踪 `tool-started`、观察或失败、回答确认。可用与原操作一一对应的公开引用。具体字段与能力协商方式留给实施时确定。检查[网关](../packages/app-harness/src/client/gateway.ts)的路径限制和 `user-questions.v1` 新旧互通，不能把未经处理的任意编号拼进路径。
3. **保证旧请求安全。** 旧接口 `POST /api/v1/runs/:id/questions/:requestId/answer` 只有能证明该编号在此 Run 唯一、且仍可回答时才接受。判断须包含重启前的提问。有歧义时明确返回 409。旧事件、操作、节点和原生记录保持原样。相同问题同答案的并发重试共享写入，不同答案冲突，成功响应仍须等待观察落库。取消或终态之后不能重新激活问题。
4. **在进入等待前拒绝空白。** 核对[内置声明](../packages/app-harness/src/core/run/questions.ts)和[协议整批预检](../packages/app-harness/src/core/protocol-agents/shared.ts)。复用已有的有限纠错次数。混合批次不得先执行其他工具。只约束内置提问，保留同名环境工具和旧快照的语义。
5. **更新消费端并保护草稿。** 核对 [Web 待答选择](../packages/app-harness/src/web/user-questions.ts)、[工具轨迹](../packages/app-harness/src/web/tool-trace.ts)、[CLI](../packages/app-harness/src/cli/conversations.ts) 和 [TUI](../packages/app-harness/src/tui/run.ts)。在 [Web 提交](../packages/app-harness/src/web/session-client.ts)前记住会话、父节点和[草稿](../packages/app-harness/src/web/draft-client.ts)版本或等价的对象身份。确认回来时只清除仍对应本次提交的文字，保留附件。仅比较字符串会漏掉改回相同文字的编辑。

### 验收与交付

- 覆盖正常两问、跨轮重复编号、两客户端竞争、重启后旧请求、取消后重试、无歧义旧客户端和新旧服务端组合。重启实验须先持久化第一问的观察，并让第二问保持未答。
- 在仓库根目录运行以下命令。这里的定向测试在第 01 项完成时有 272 项，新增回归后数量会变。若当前 shell 找不到 `rustc`，本机可临时执行 `export PATH="$HOME/.cargo/bin:$PATH"`。同步更新[执行](modules/execution/run-runtime.md#向用户提问)、[HTTP](modules/web/harness-http.md)、[网关](modules/web/client-gateway.md)、[Web](modules/web/web-frontend.md)及实际受影响的手册。

```sh
npm run build --workspace packages/app-harness
node --test --test-concurrency=4 tests/native-protocol-agents.test.mjs tests/harness-server-http.test.mjs tests/user-questions.test.mjs tests/session-client.test.mjs tests/session-view.test.mjs tests/run-recovery-shutdown.test.mjs packages/app-harness/tests/cli-chat-terminal.test.mjs
npm run check
```

## 当时的后续顺序

- **03**　修复长输出的空历史误报，解除 Web 循环依赖。用 17,500 个 ASCII 字符，在首轮响应前取消。若只有请求、历史首页为空且无后续游标，应保留裁剪提示并结束加载。错误 Run、坏游标和异常空中间页仍须报错。检查 [SSE 客户端](../packages/app-harness/src/web/run-change-client.ts)能否直接复用[公共解码器](../packages/app-harness/src/core/view/decode.ts)，保留协议和版本校验，用编译后的静态导入图复核。
- **04**　把筛选下推到 SQL，复用行解码结果，恢复枚举只取候选标识和所有权版本。
- **05**　Web 批量合并列表，复用稳定终态对象，保留相同 Run 修订号下的视图更新。
- **06**　为列表增加摘要模式，分段读取长路径，按变化定向刷新。验证 CLI 能恢复宽分支会话。
- **07**　复核原审查的 44 个同名转发候选，合并语义一致的部分，清理重复构建。
- **08**　评估持久正文去重和 worker 兼容身份的范围。先核实历史读者、回退要求与旧数据，再决定是否改格式。
