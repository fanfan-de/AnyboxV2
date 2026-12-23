# Anybox Harness 审查交接 02

2026-12-23 · 已归档。以下保留当时的复现记录，后续各项均已完成。现行说明见[文档入口](README.md#阶段与验证)。

## 02 已完成 · 回答只属于原来的问题

回答和确认按已有工具操作编号定位，模型仍收到原调用编号。旧请求在整个 Run 的账本里查重，包含重启前的调用。内置空白问题走整批纠错。Web 会拦住尚未重绘的旧选项和表单，迟到的确认只清除原位置未改动的文字。终端不会把上一问的排队输入交给下一问。

314 项定向测试全部通过，包含实际子进程中断、临时 SQLite 接管和终端交互。全仓 `npm run check` 通过，2894 项测试中 2872 项通过，22 项按条件跳过，0 项失败。未连接真实模型，未手工验证浏览器或其他操作系统。

新客户端发现编号有歧义时会拒绝按旧编号发送。要防止已发出的旧请求在途中遇到编号复用，仍需升级服务端。详见 [RunRuntime](modules/execution/run-runtime.md#向用户提问)、[HTTP](modules/web/harness-http.md#api项目会话与-run)和[实施记录](../.agents/notes/implemented/bug-fix/2026-12-23-harness-question-identity.md)。

## 03 当时的复现与计划 · 长输出空历史误报与 Web 循环依赖

**完成标准**　长输入在首个响应前取消，主对话保留“当前仅显示部分内容。”并结束历史加载。没有历史可读时不显示“读取失败”或“重新读取”，不反复请求。错误身份、损坏页和异常分页仍按原规则报错。SSE 客户端解码展示帧时不再经由渲染模块形成循环，现有协议白名单、版本提示和订阅隔离继续生效。

### 先复现，分别锁定接口事实和用户看到的结果

1. **只有请求的终态。** 在[历史 HTTP 用例](../tests/run-view-history-http.test.mjs)复用 [nativeHarness](../tests/helpers/native-harness.mjs)。使用默认 Chat Completions 和 `{ http: true }`，让 `state.gate` 通知已进入模型调用并返回一个尚未解除的 Promise。用 `harness.startRun` 发 `'x'.repeat(17_500)`，用独立短幂等键。等进入 gate，再 `cancelRun` 和 `waitRun`。测试末尾释放 gate、关闭宿主并清理临时目录。不要用要求成功终态的 `f.run`。
2. **核对两种读取。** 本次在第 02 项构建上实测，Run 为 `cancelled`，原生记录只有 `request`。普通 `GET /api/v1/runs/:id/view` 返回 200，含 `harness.display_limit` 和没有响应块的请求。追加 `?history=1` 也返回 200，同一 Session、Run 和协议，`snapshot.status = "committed"`，`snapshot.exchanges = []`，`fields = []`，没有 `older`。历史页只读响应和诊断，见 [Session 查询](../packages/app-harness/src/core/session/sqlite-records.ts)与[安全投影](../packages/app-harness/src/core/protocol-agents/history.ts)。不要为填满空页把原生请求、签名或凭据交给浏览器。
3. **写出会失败的 Web 行为测试。** 在[协议展示用例](../tests/protocol-web-modules.test.mjs)中用对应普通帧和历史页挂载主对话，等待异步读取完成。检查可见提示、没有重试按钮和残留加载状态，更新同一帧或离屏再进入后也不重复读取已确认的终态空页。核对有无 `IntersectionObserver` 两条路径，保留现有活跃帧衔接、滚动、重试与释放验证。

### 建议的改动顺序

1. [历史页加载器](../packages/app-harness/src/web/protocols/history.ts)的 `load` 先解码并检查游标，目前把所有终态空页判作异常。只为合法空首页且无后续游标的情形结束加载。区分运行中暂时无响应和终态已无更多内容，后续模型调用或终态替换仍要能重新读取。错误 Run、会话、协议、字段、带 `older` 的空页、请求带游标的空页，以及重复或倒退方向错误的游标不得被吞掉。
2. [展示挂载](../packages/app-harness/src/web/protocols/view.ts)中，`mountPage` 只要有历史读取器就跳过整条或单块 `harness.display_limit`。单独放宽空页判断会丢失提示。检查 `mountProtocolTurn` 的重建、释放和更新，确保原提示只显示一次，正常有内容的历史页继续补回正文，失败或取消状态保留。对照[会话面板用例](../tests/session-view.test.mjs)。
3. **切断 SSE 到渲染模块的依赖。** 本次用 TypeScript 解析 `packages/app-harness/dist/web` 下编译后的静态导入和再导出，确认有这条环路。
   `run-change-client.js → protocols/modules.js → protocols/view.js → protocols/primitives.js → tool-call-view.js → image-client.js → harness-client.js → run-change-client.js`。
   [SSE 客户端](../packages/app-harness/src/web/run-change-client.ts)目前只为 `decodeProtocolWebView` 引入[渲染注册表](../packages/app-harness/src/web/protocols/modules.ts)。核对[公共解码器](../packages/app-harness/src/core/view/decode.ts)的四协议白名单和块命名空间后，优先直接复用。检索包装函数所有引用，移除失去运行用途的入口，把独有断言放到仍在使用的边界。保留按选定模型协议检查的模块解码和渲染。
4. 在 [SSE 测试](../tests/run-change-client.test.mjs)补未知协议、协议与块不符、损坏内容、跨会话和跨 Run、过期订阅及版本不兼容只提示一次的验证。构建后从 `run-change-client.js` 递归解析相对静态 `import` 与 `export ... from`，对照上面的链路，复核 Web 图中涉及该客户端的循环已消失。只看源码里的类型导入会误判。

### 验收与交付

先核对 `git status`。现有长输出改动包含未跟踪的历史读取器、投影和测试文件，保留它们及第 01、02 项改动。同步更新 [Web 手册](modules/web/web-frontend.md#项目与会话工作区)及实际受影响的[历史 HTTP 手册](modules/web/harness-http.md#长任务回看)。

以下定向测试在第 02 项完成时共 244 项，全部通过。新增上述回归后数量会变。若 shell 找不到 `rustc`，本机可临时执行 `export PATH="$HOME/.cargo/bin:$PATH"`。

```sh
npm run build --workspace packages/app-harness
node --test --test-concurrency=4 tests/run-view-history-http.test.mjs tests/protocol-web-modules.test.mjs tests/protocol-view-client.test.mjs tests/run-change-client.test.mjs tests/harness-client.test.mjs tests/session-client.test.mjs tests/session-view.test.mjs tests/native-projection.test.mjs
npm run check
```

## 当时的后续顺序

- **04**　把 Run 列表筛选下推到 SQL，复用行解码结果，恢复枚举只取候选标识和所有权版本。核对 [Session 查询](../packages/app-harness/src/core/session/sqlite-records.ts)和 [Run 接管](../packages/app-harness/src/core/run/component.ts)，保留取消、所有权校验和关闭等待。
- **05**　Web 批量合并列表，复用稳定终态对象，保留相同 Run 修订号下的视图更新。
- **06**　为列表增加摘要模式，分段读取长路径，按变化定向刷新。验证 CLI 能恢复宽分支会话。
- **07**　复核原审查的 44 个同名转发候选，合并语义一致的部分，清理重复构建。
- **08**　评估持久正文去重和 worker 兼容身份的范围。先核实历史读者、回退要求与旧数据，再决定是否改格式。
