# Anybox Harness 工具库

Agent 从[受信环境](tool-environments.md)取得工具。本页说明 Computer 工具的选择和执行边界。MCP 连接与外部工具由独立的 [MCP 执行环境](modules/tools/mcp-environment.md)提供。

## 内置工具契约

内置目录按功能组织。模型使用调用名和参数，Agent 偏好引用稳定 ID，执行端按版本与完整定义核对契约。这样可以保留已有配置，同时让不同模型协议共用一套工具。具体名称、默认项和依赖见[工具选择和历史](modules/tools/README.md#工具选择和历史)。

[发行版 worker](modules/computers/worker-executor.md#发行版按系统选择工具)根据实际平台提供命令、文本文件、搜索、静态图片与系统查询。PTY、独立后台作业、PDF、notebook、客户端联网搜索和子 Agent 尚未接入此工具库。向用户提问和通用脚本编排不属于工具库，由 Agent 服务的内置工具 `ask_user` 和 `run_tool_script` 提供，见 [Run](modules/execution/run.md#向用户提问)与[工具脚本](modules/execution/run.md#工具脚本)。

## 配置、快照和兼容

选用工具时先确认[目标电脑报告的目录](modules/computers/environments.md#工具支持清单)，再核对[Agent 授权与偏好](modules/tools/execution-environments.md)。[默认工具设置](modules/web/web-frontend.md#项目与会话工作区)只决定未单独配置的电脑继承哪些偏好。

[Session](modules/sessions/session.md#agent-工具与会话固定)保存实际选择。旧快照继续用原声明校验和分派。多工作区通过[会话内的工具映射](harness-project-multiple-computers-design.md#如何让模型和-worker-选中同一台机器)确定目标。

## 执行和资源所有权

[协议管道](modules/execution/protocol-agent-registry.md#准备与执行)先做整批预检。[Computer Operations](modules/computers/computer-operations.md)记录操作并查回真实结果。[worker](modules/computers/worker-executor.md)在同一个 Nya 根上装配[四个资源组件](modules/tools/README.md#组件)。命令提前返回后的管道由[进程工具](modules/tools/processes.md)持有，文件写入共用 [Apply Patch](modules/tools/apply-patch.md) 的串行队列。工具退出与清理见[调用和清理契约](modules/tools/README.md#调用和清理契约)。

## 验证和升级

[目录测试](../tests/tool-catalog.test.mjs)核对当前选择、依赖及旧快照。[四协议集成](../tests/native-tool-library.test.mjs)和[协议恢复测试](../tests/computer-protocol-resume.test.mjs)覆盖调用与恢复。其他验证入口见[工具模块](modules/tools/README.md#维护与验证)。升级顺序和旧清单兼容见[工具支持清单](modules/computers/environments.md#工具支持清单)，备份与回退见[会话快照与兼容](tool-environments.md#会话快照与兼容)。
