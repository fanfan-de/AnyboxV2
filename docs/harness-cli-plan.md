# Anybox Harness CLI 实施计划

[使用手册](cli.md) · [待办清单](harness-todo.md) · [客户端连接](modules/web/client-connections.md)

## 首期目标

终端用户可以在项目目录中启动交互、执行单次任务、观察工具调用并恢复同一条对话；已有脚本能继续使用原有命令和 v1 输出。复用独立 harness server，使终端退出与任务生命周期分离。客户端不装配第二套 Agent Runtime。

| 阶段 | 验收路径 | 进展 |
| --- | --- | --- |
| C0 入口和凭据 | 两个 bin 可执行，帮助无业务加载，旧目标可恢复迁入 Vault | 已接入，系统 Vault 使用隔离替身测试 |
| C1 项目与会话 | 由服务器核验目录和会话，明确父节点，跨分支恢复 | 已接入 |
| C2 终端和脚本 | 多轮、模型切换、会话恢复、管道输入与 NDJSON | 已接入 |
| C3 实时执行 | 临时视图、工具摘要、断线恢复、区分退出与取消 | 已接入 |
| C4 本机服务 | 并发启动、独立停止、Web 和 Desktop 客户端复用同一会话 | 已接入，桌面共享需显式启用 |

## 后续范围

- C5 按需加入分支浏览、上下文压缩、附件、工作区与工具环境选择，沿用服务端授权。交互模式已能回答 Agent 的提问，见[使用手册](cli.md#在终端使用-harness)。
- C6 处理安装包命令发现、版本占用和卸载保护，补足 Windows ACL 与本机通信机制，在 Linux、macOS、Windows 上验收安装、升级、信号和真实 Vault。当前测试不能替代 Electron 成品验收。

现行使用和退出规则集中在[使用手册](cli.md)，组件资源由[独立监听](modules/web/harness-listener.md)和[访问管理](modules/web/harness-access.md)说明。
