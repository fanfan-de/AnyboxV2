# Anybox Harness 审查交接 03

2026-12-23 · 已归档。以下保留当时的复现记录，后续各项均已完成。现行说明见[文档入口](README.md#阶段与验证)。

## 03 已完成 · 空历史与 Web 循环依赖

长输入在首个响应前取消时，主对话保留“当前仅显示部分内容。”和取消状态。合法的终态空首页只读一次，运行中的空页仍能接上后续调用。异常页仍可原地重试。SSE 直接使用公共展示解码器，编译后的入口只依赖 `core/view/decode.js` 和 `core/view/types.js`，不再经过渲染注册表。见 [Web 阅读行为](modules/web/web-frontend.md#项目与会话工作区)、[历史 HTTP 契约](modules/web/harness-http.md#长任务回看)和[实施记录](../.agents/notes/implemented/bug-fix/2026-12-23-harness-web-history.md)。

254 项定向测试全部通过。全仓 `npm run check` 通过，2,904 项测试中 2,882 项通过，22 项按条件跳过，0 项失败。临时 SQLite 和本地 HTTP 复现了输入 17,500 个字符后取消，原生记录仅剩请求的情况。隔离的无头 Chrome 样本分别启用和禁用 `IntersectionObserver`，滚出视口再返回都只读取一次。未连接真实模型，未在其他浏览器或操作系统验证。

## 04 当时的复现与计划 · Run 列表筛选、行解码与恢复枚举

**完成标准**　SQLite 只把符合列表条件的 Run 行交给解码器。同一行的原生输入只解析一次。恢复枚举只返回可接管的 Run 标识和所有权版本，认领时再装配完整记录。保留公开列表的内容、顺序和错误语义，以及原来的取消、所有权校验和关闭等待。Web 合并、摘要模式与路径分页留给后续项。

### 先复现，分别测列表、枚举和认领

1. **构造有父子的五条 Run。** 在[原生 Session 测试](../tests/native-session.test.mjs)复用 `host(t)`，默认不装 Run 组件，避免自动接管。用 [registerNativeRun 和 completedOutcome](../tests/helpers/native-records.mjs)在同一会话、同一创建时间按顺序登记 `z-finished`、`c-child`、`b-root`、`a-root`、`d-pending`，输入和幂等键各用自己的 ID。第一条先成功结算，第二条的 `parentNodeId` 指向第一条的 `resultNodeId`，其余在根。最后一条仅登记。对中间三条用 `completedOutcome(id, 'saved response').records` 取得请求和响应，按[已保存响应样本](../tests/computer-session-resume.test.mjs)调用 `startOperation`、`observeOperation`，用请求的 `exchangeId` 写入游标。再调用 `requestCancellation('b-root', 'now')`。先在重启前测量，重启会结算未获响应的 Run。
2. **只统计被测调用。** 样本准备好后，在测试内包装 `f.db.read` 与 `f.db.transaction` 传给回调的 `get/all`，区分 Run 查询返回行数和读取 `harness_native_records` 的次数。可事先取出五个 `native_input_json` 原串，只统计匹配这些串的 `JSON.parse` 调用。每次单独计数，结束后恢复包装。用返回行数和实际读取的内容做断言，避免依赖机器耗时或完整 SQL 拼写。
3. **列表基线。** 调用 `f.sessions.listRuns(f.session.id, { active: true, parentNodeId })`。父节点依次传 `null`、第一条的结果节点和不存在的 ID，应分别得到 `[a-root, b-root, d-pending]`、`[c-child]`、`[]`。本次实测三次都取出 5 行，每次解析原生输入 15 次。单独 `getRun('a-root')` 也解析 3 次。
4. **恢复基线。** `f.records.listRunResumes()` 应按顺序选出 `a-root`、`b-root`、`c-child`。当前共调用 `get/all` 29 次，其中 5 次读取原生记录，返回对象已经带有完整历史。`claimRunResume('c-child', 1, 'takeover')` 又执行 22 次查询，其中 4 次读取原生记录。用原版本 1 再次认领，虽返回 `stale-run-owner`，仍读取了 2 次原生记录。以上数字来自这组临时库样本，供复现对照。

### 建议的改动顺序

1. **先下推筛选。** [Session 查询](../packages/app-harness/src/core/session/sqlite-records.ts)的 `listRuns` 目前先 `map(runFromRow)` 再过滤。保留会话存在性检查、参数绑定及 `ORDER BY created_at, id`。仅在 `active` 为真时限于 `running`、`cancelling`。省略父节点表示不限分支，显式 `null` 表示树根。指定父节点时同时约束 `history_kind = 'tree'` 和 `parent_node_id IS ?`，避免把旧版 `legacy-unknown` 的空父字段当作树根。
2. **复用单行解码。** 顺着同文件的 `runFromRow`、`nodeFromRow` 和 `sessionTitle` 查询 `storedImages`、`storedFiles` 及 `nativeInput`。对同一行共享一次解析，保留缺省值、v1/v2/v3 兼容、附件校验、冻结和空标题回退。无关行不进入解码，命中行的坏数据仍须报错。用[迁移样本](../tests/conversation-migration.test.mjs)验证旧历史只读。
3. **收窄恢复枚举。** 对照 [SessionRunPort](../packages/app-harness/src/core/session/port.ts)、[Session 转发](../packages/app-harness/src/core/session/component.ts)和 [Run 接管](../packages/app-harness/src/core/run/component.ts)的 `resumeOne`、`handoffs` 与恢复排除列表。候选只需 ID 和 `runOwnerEpoch`。枚举时不要读取 Run 正文、初始化、祖先链或原生记录。按原顺序保留活动、有游标、阶段不是 `model-pending` 的候选。游标是[不透明 JSON](../packages/app-harness/src/core/run/program.ts)，缺字段和显式 JSON `null` 有区别。若用 SQLite JSON 函数筛选，验证这两者及非法恢复状态的处理。
4. **认领仍用同一事务。** 枚举之后可能已取消、结算或被其他所有者认领。重新核对当前状态、阶段、游标与版本，旧版本和不可接管的 Run 在装配历史前拒绝。保留 Computer Operations 所有权转移、恢复版本递增、时间更新和失败回滚。成功只装配一次完整恢复记录。核对原生祖先、跨协议前缀、压缩边界和工具观察。独立的 `loadRunResume` 仍有完整记录的调用者。

### 验收与交付

- 列表按条件只解码 3、1、0 行，另测无筛选、只指定父节点、同时间排序、跨会话和未知会话。检查公开 HTTP 结果和旧样本。不改存储格式，不引入跨请求缓存。
- 恢复枚举不读原生记录。成功认领拿到新版本和完整上下文，过期认领不读历史。重启后未提交响应的请求仍中断，不重发未知操作。保留[第 01 项关闭竞争](../tests/run-recovery-shutdown.test.mjs)、[原 worker 退出](../tests/computer-run-wait.test.mjs)和[第 02 项提问接管](../tests/run-question-recovery.test.mjs)。
- 先核对 `git status`，保留长输出及第 01 至 03 项已跟踪和未跟踪的改动。同步更新 [Session 手册](modules/sessions/session.md#受信执行记录端口)与 [Run 手册](modules/execution/run.md#所有权取消和关闭)。以下定向测试在本次交接时共 123 项，全部通过。若 shell 找不到 `rustc`，本机可临时执行 `export PATH="$HOME/.cargo/bin:$PATH"`。

```sh
npm run build --workspace packages/app-harness
node --test --test-concurrency=4 tests/native-session.test.mjs tests/conversation-tree.test.mjs tests/conversation-migration.test.mjs tests/harness-server-http.test.mjs tests/computer-session-resume.test.mjs tests/context-compaction-ledger.test.mjs tests/computer-run-wait.test.mjs tests/run-recovery-shutdown.test.mjs tests/run-question-recovery.test.mjs
npm run check
```

## 当时的后续顺序

- **05**　Web 批量合并列表，复用稳定终态对象，保留相同 Run 修订号下的视图更新。核对[会话控制器](../packages/app-harness/src/web/session-client.ts)和[面板更新](../packages/app-harness/src/web/session-view.ts)。
- **06**　为列表增加摘要模式，分段读取长路径，按变化定向刷新。验证 CLI 能恢复宽分支会话。
- **07**　复核原审查的 44 个同名转发候选，合并语义一致的部分，清理重复构建。
- **08**　评估持久正文去重和 worker 兼容身份的范围。先核实历史读者、回退要求与旧数据，再决定是否改格式。
