# Agent Note: 压缩记录账本与历史组包

Status: implemented

## 问题

[上下文压缩计划](../feature/2026-12-16-context-compaction-plan.md)的第 2 步：压缩需要一条可恢复的边界，使新 Run 准备、后代续接和重启恢复得到相同的模型上下文，同时不改写任何已有节点或原生记录。

## 决策

压缩沿用已有的 `application_prefix` 边界、由 Session 持有记录，这两点是计划中协作者的建议，用户没有逐项确认；以下为实施时的具体决定。

- `run-state` v16 新增表 `harness_context_compactions`，并为 `harness_runs` 增加可空列 `compaction_id`，约束为非空时 `application_prefix = 1`。表和列都加了不可变触发器，表另有保留触发器。只保存已完成的摘要，每个节点最多一条。
- 带 `compaction_id` 的 Run 是压缩边界：前缀是一条用户角色的摘要消息，不再是父路径的全部应用事件。
- 组包规则集中在 `packages/app-harness/src/core/session/history-boundary.ts` 的两个纯函数。`applicationSpan` 从路径上最近一个压缩边界的摘要开始；`nativeSpan` 从最近一个 `application_prefix` 边界重放记录，并按该边界是否带压缩决定前缀。`loadNativeHistory`、`loadApplicationHistory`、`loadCompactionSource` 和 `loadRunResume` 都经它们取得前缀。
- `saveContextCompaction` 在事务中核对会话未归档、覆盖节点是本会话的成功节点且上下文引用一致；同一节点的并发保存保留先提交的记录。
- `registerRun` 接受带 `compactionId` 的 Run 时核对：必须同时带 `applicationPrefix`，记录属于本会话，覆盖节点等于父节点，覆盖的上下文引用等于 `parentContextRef`。不符以 `invalid-history` 拒绝。读取路径时还核对边界 Run 的摘要确实覆盖它被接受时的父上下文。
- 摘要消息外层的固定说明文字带版本，与总结指令共用 `instruction_version`。已有版本不可修改。
- 应用历史返回的 `modelSnapshots` 仍包含整条路径上各轮的快照，因为摘要由它们的内容生成，提供方的账户范围和端点规则应继续对全部祖先生效。
- 公开的 Run 增加可选的 `compactionId`；摘要正文经 `getContextCompaction` 单独读取。

## 备选方案

- **把摘要写进边界 Run 的首个请求记录**。恢复时不必查表，但摘要会成为原生记录的一部分，切换协议时无法把它与用户输入区分开，未采用。
- **在压缩表里保存进行中的状态**。计划已说明压缩除模型费用外没有外部副作用，不需要恢复状态机，未采用。
- **压缩边界之后只取边界之后各轮的模型快照**。会让摘要绕过对更早祖先的端点检查，未采用。

## 影响与代价

- 迁移只增加表和可空列，不改写旧数据；旧 Run 和已有的模型切换边界读取结果不变。
- 每次读取含压缩边界的路径多一次按主键读取摘要。
- 摘要说明文字成为持久上下文的一部分，改动措辞需要新增版本。

## 验证

- `tests/context-compaction-ledger.test.mjs`：两个纯函数的边界选择；摘要消息的格式与校验；每个节点一条记录、不可修改和删除；归档会话、未知节点、上下文不符和非法内容被拒绝；接受事务的五种拒绝；边界 Run 只以摘要为前缀，后代原生续接，更早节点与兄弟分支不受影响；切换协议从摘要组包；嵌套压缩取最近一次；重启接管得到相同前缀。
- 同一文件的迁移用例：用当前代码写入数据后，把 v16 的表、列和触发器逆向移除并把账本版本改回 15，再打开。核对迁移后版本为 16、原有行逐列相同、七项读取结果不变，并能在旧历史上保存摘要和接受边界 Run。这个样本是把 v16 迁移逆向得到的 v15 结构，不是历史版本生成的数据库文件。
- `tests/conversation-migration.test.mjs` 中的账本版本期望由 15 改为 16。
- 全量检查结果见[文档与收尾](../process/2026-12-16-context-compaction-docs.md#验证)。
- 真实旧库：把本机 `web:local` 服务（0.1.15）写出的 `data/harness.sqlite` 及其检查点复制到临时目录，用新代码打开副本。账本版本由 15 升到 16；十张会话与 Run 相关的表逐行相同，新列全部为空；3 个节点的原生历史、应用历史和压缩素材都能读取。副本用后已删除，原库没有被打开或修改。这个库很小（2 个会话、3 个 Run），不含模型切换边界。
- 未验证：数据量大的旧库，以及含模型切换边界的真实旧库；后者由上面的自动化用例覆盖。

## 关联

- [Session 组件手册](../../../../docs/modules/sessions/session.md#上下文压缩边界)、[Session 对话树](../../../../docs/session-conversation-tree.md)
- [上下文压缩设计与实施](../../../../docs/context-compaction-design.md)
- 前项：[预算与超窗类别](../feature/2026-12-16-context-window-budget.md)；后续：[压缩组件](../feature/2026-12-16-context-compaction-component.md)
