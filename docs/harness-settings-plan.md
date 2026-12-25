# Anybox Harness 设置与工作区

[文档首页](README.md) · [设置操作](modules/web/web-frontend.md#anybox-harness-设置) · [方案取舍](../.agents/notes/implemented/feature/2026-12-19-harness-settings-environments.md)

2026-12-19 已实施。用户可以在本机 A 上使用 B 的项目，同时配置 A 的模型。关闭设置后，工作区仍在 B。C 只向 B 提供工具时，A 的设置侧栏只列出本机和 B。

## 实施结果

| 需要解决的问题 | 实现与操作说明 |
| --- | --- |
| 怎样识别本机，服务停用后如何避免重复入口 | [本机配对与连接归属](modules/web/client-connections.md)、[网关能力](modules/web/client-gateway.md) |
| 如何切换项目来源，移除服务后怎样重新选择 | [工作区服务](modules/web/client-connections.md#工作区服务) |
| 如何单独管理每个服务的会话、模型、工具、Prompt、Skill 和工作电脑 | [设置导航及生命周期](modules/web/web-frontend.md#anybox-harness-设置) |
| 哪台电脑控制权限，选择默认电脑影响哪些项目 | [本机工具服务](modules/web/client-computer.md)、[默认工作电脑](modules/computers/environments.md#默认工作电脑)、[工具授权](modules/tools/execution-environments.md#设置与-http) |

## 验证

- [导航与草稿](../tests/settings-client.test.mjs)、[连接管理](../tests/desktop-local-pairing-ui.test.mjs)、[工作区路由](../tests/harness-navigation.test.mjs)、[项目列表](../tests/project-navigation.test.mjs)、[跨实例请求](../tests/harness-client.test.mjs)及[电脑管理](../tests/units-client.test.mjs)覆盖选择、删除、离线、连接修订、关闭和迟到响应。
- 无头 Chrome 挂载实际页面，以模拟接口复验单机、无连接、仅远端、远端离线、同名 Agent、长服务名及 320 至 1260 像素宽度。验证了在 B 工作时切换 A 的 Agent、保存 A 的默认模型、在 B 中预选 C、快速切回 A、按 Esc 关闭和后续新建会话请求的目标。
- 在本机用四个隔离进程运行客户端、服务 A、服务 B 和 Worker C。通过客户端网关配对 A 和 B，由 B 签发附着码接入 C。验证 A、B 各自的电脑清单、在 C 上登记 B 的项目、新旧会话模型隔离、撤销 C 以及停用 B 后修改 A。电脑预选使用临时内存存储。
- 两组复验分开进行。进程测试使用回环网络、临时数据库、内存凭据、受控模型和服务端本机 Worker 测试实现。未覆盖跨物理设备的真实网络、生产凭据库、真实模型和 Electron 原生窗口。
