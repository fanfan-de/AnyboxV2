# Agent Note: 上下文压缩的文档与收尾

Status: implemented

## 问题

[上下文压缩计划](../feature/2026-12-16-context-compaction-plan.md)的第 7 步：新增了一个 Nya 组件、一个迁移版本、四条路由和 Models 的两个可选参数，组件手册、设计文档、协作说明和待办清单需要与实现一致，并完成全量检查。

## 决策

以下为协作者按仓库的文档约定作出的决定，没有另外与用户讨论。

- 新增[上下文压缩组件手册](../../../../docs/modules/execution/context-compaction.md)，并在执行模块 README、组件文档总览和组件清单中登记。
- 更新 Session、Run、RunRuntime、协议 Agent 注册表、Anthropic Agent、harness HTTP、客户端网关和 Web 前端的手册，以及 Session 对话树和 Web 客户端设计。
- 更新 Models 的手册、四个协议驱动的手册和包内 README：新的错误码、`generateText` 的 `responseMode` 与 `admit`。
- 设计文档改名为“设计与实施”，状态改为已实施，增加“实施结果”一节，写明与计划不同之处和没有做的事项。原计划正文保留。
- 根协作说明增加一段上下文压缩的现状，并把 `run-state` 的当前版本由 v11 更正为 v16，补上 v12 至 v15 各自增加的内容。v12 至 v15 是此前的变更，本次只是对照迁移源码补记。
- 待办清单删除 H-16，并更新 H-02 所依赖的账本版本说明。
- 计划记录由 `proposed` 移到 `implemented`，并删除因此变空的 `proposed/feature` 目录。
- 应用和 Models 包的版本号没有提升。计划没有要求，版本提升会牵动应用清单和发行产物，留给发布时决定。

## 备选方案

未比较其他方案。

## 影响与代价

- 只涉及文档和记录，没有运行时行为变化。
- 设计文档同时包含原计划和实施结果，当前行为以组件手册为准，文档开头已注明。

## 验证

- 全量检查：`npm run check`（类型检查、构建含浏览器资源图校验、全部测试）在 Linux 开发机上运行了两次。
  - 第一次：2,497 项测试，2,476 通过，20 跳过，1 失败。失败的是 `packages/models/tests/anthropic-gemini-generation.test.mjs` 中一条既有断言，它把 Anthropic 的 `model_context_window_exceeded` 固定为 `incomplete-response`；步骤 1 有意改变了这个类别，断言随之更新。
  - 第二次（修正后）：退出码 0，2,497 项测试，2,477 通过，0 失败，20 跳过。
  - 跳过的 20 项是原有的门控用例：四种协议的真实模型冒烟（`ANYBOX_NATIVE_API_TESTS=1`，8 项）、真实系统凭据库（`ANYBOX_KEYRING_TESTS=1`）、真实部署平台，以及 macOS、Windows 和桌面打包专属用例。
- 本次新增测试文件 10 个：Models 2 个、Anybox Harness 包内 2 个、仓库级 6 个，以及两个测试辅助模块（`tests/helpers/native-harness.mjs` 和隔离浏览器验收宿主）；另在 `tests/session-view.test.mjs` 增加 3 项，并更新了 3 处既有期望（两条 Anthropic 类别、一条账本版本号）。
- 文档链接：对本次新建和修改的 26 个 Markdown 文件检查了相对链接与锚点，全部存在。
- 真实浏览器与真实旧库的检查分别记在 [Web](../feature/2026-12-16-context-compaction-web.md#验证)和[账本与历史组包](../architecture/2026-12-16-context-compaction-ledger.md#验证)。
- 未验证：四种协议的真实模型；macOS 与 Windows；桌面打包；真实跨机器的远端执行设备。本机正在运行的 `web:local` 服务没有重启，仍是构建前加载的代码，新功能要在它重启后才生效，重启时业务库会迁移到 v16。

## 关联

- [上下文压缩设计与实施](../../../../docs/context-compaction-design.md)、[组件文档总览](../../../../docs/modules/README.md)、[待办清单](../../../../docs/harness-todo.md)
- 前项：[Web](../feature/2026-12-16-context-compaction-web.md)
