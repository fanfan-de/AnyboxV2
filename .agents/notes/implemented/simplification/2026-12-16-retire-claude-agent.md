# Agent Note: 退役并删除 Claude Agent 应用

Status: implemented

## 问题

用户决定删除专门消费 Claude Agent SDK 的 Claude Agent 应用（`packages/app-claude-agent`，ID `claude-agent`），后续改做类似 T3 Code 的开发工作台。原[开发工作台计划](../../proposed/architecture/2026-12-06-coding-workbench-plan.md)假设新旧应用并存、P4 迁入旧数据后再撤下旧入口，与这一决定不再一致。

## 方向

提前退役，一次移除源码与运行路径：

- 删除 `packages/app-claude-agent` 及其包内测试，删除根 `tests/claude-agent-*.test.mjs` 与三个专属 helper；从 distribution 的客户端、执行端、`web:local`、桌面角色和本机配对 owner 列表中移除注册，同时更新构建顺序、产物构建、发布者策略样例和 Web 资源校验脚本。
- 产物脚本不再排除 SDK 平台二进制，NOTICE 去掉 Claude 说明；随包测试的相应断言一并删除。
- 共享测试中原来把 Claude Agent 当作“第二个应用”的场景（连接隔离、可选目录能力、桌面 managed owner、`web:local` 配对、桌面生命周期），改用 Personal Agent。它有同构的私有连接组件、网关与目录能力。独立服务隔离与托管/独立兼容测试只保留 Harness，因为 Personal Agent 没有独立服务入口。
- `@anthropic-ai/claude-agent-sdk@0.3.301` 改为仓库根开发依赖，保证 `coding-workbench:probe` 及其测试仍能解析 SDK；它不进入任何应用的生产闭包。
- 删除 `docs/claude-agent-*`、`docs/modules/claude-agent/` 与 Claude Agent 架构图；其余文档改写现状描述。仍需引用旧实现的链接（含历史记录）固定到最后基线 `5e3abcd` 的 GitHub 永久链接，阶段验收等历史记录保持原文。
- 宿主同包角色私有通道保持原契约与测试，文档注明当前没有消费者。

## 备选方案

- 按原计划保留旧应用直到开发工作台完成 P4：用户已明确要求现在删除，不采用。
- 删除 SDK 依赖，让探针报告 `sdk-import-failed`：会让 P0 探针失效，不采用。
- 在源码中保留只读兼容代码以便以后导入：当前没有新应用来消费，按仓库约定不预留；需要时从 `5e3abcd` 的格式实现导入。

## 影响与代价

- 当前没有可用的 Claude 应用。用户数据不删除：执行端业务库中的 `claude-agent` 迁移域（v1–v6）表、客户端库 `claude_agent_client_*` 连接及系统凭据、用户 `~/.claude` 原生会话均原样保留，但没有代码读取；遗留的 Products 目标行与工作区路由按移出目录的既有规则处理。是否为开发工作台提供旧数据导入待用户决定。
- 桌面执行端的本机令牌请求不再接受 `claude-agent`。执行端业务库中已有的 `anybox.*.local.claude-agent` managed 令牌摘要不再被发行或 reconcile，但仍以摘要形式留在 `host-access` 表中，直到显式撤销。
- 本轮开始时工作区已有未提交的[本机连接内存令牌](../architecture/2026-12-16-local-connection-memory-token.md)改动，其中包括 Claude Agent 的部分，这部分随应用一并删除；该记录未改写，涉及 Claude Agent 的描述已被本记录取代。
- 开发工作台计划第 12 节改为“旧应用退役与旧数据”，P4 不再以撤下旧入口为门槛。

## 验证

- `npm run typecheck`：全部 workspace 严格类型检查与构建通过。
- `npm run check`（Linux、Node v24.22.3，需 `~/.cargo/bin` 在 PATH）：类型检查、构建和资源校验通过；2414 项测试中 2393 通过、20 跳过、1 失败、0 取消。失败项是改写后的 `tests/application-optional-capabilities.test.mjs` 目录能力用例：默认组合给 Personal Agent 的本机实例 ID 走 `personalAgent.localInstanceId`，用例漏传。补上后单独重跑该文件 6/6 通过；修复后没有再跑全量。
- 静态核对：`git grep` 在 `packages/`、`scripts/`、`tests/` 中除 coding-workbench 探针与 Claude Code 工具契约外没有 `claude-agent` 引用；所有 Markdown 的相对链接都能解析。

## 关联

- [开发工作台计划方向](../../proposed/architecture/2026-12-06-coding-workbench-plan.md)
- [开发工作台计划](../../../../docs/coding-workbench-plan.md#12-旧应用退役与旧数据)
- [本机连接内存令牌](../architecture/2026-12-16-local-connection-memory-token.md)
