# Agent Note: 用客户端、Agent 服务和工作电脑直接导航设置

Status: implemented

Superseded: [把三层设置合并到同一条侧栏](2026-12-19-harness-settings-sidebar.md)

## 问题

[上一版](../../implemented/simplification/2026-12-19-harness-settings-navigation.md)把三层关系放到同一页，但左侧分类始终可见，用户需要自行判断每项设置属于哪个对象。查看另一台工作电脑还会直接改写新项目偏好。

## 决策

以三层关系作为设置的一级导航。打开时只显示模块与当前对象，点击后仅展示对应分类或该电脑的详情。保留跨服务的归档入口。只有明确点击「设为默认」才保存新项目的电脑偏好，离开工作电脑模块后恢复显示已保存的默认电脑。

## 备选方案

保留侧栏并折叠分类会留下两套导航；自动展开服务设置会让用户在选择管理对象之前看到一整组表单。先展示三个入口，用户选择后再展开，避免这种歧义。

## 影响与代价

查看电脑和设为默认分开，修改偏好多一次确认动作。服务选择继续影响当前工作区的服务范围，保留草稿与进行中写入的离开保护。客户端本机工具、服务端电脑授权和跨服务归档继续沿用原数据来源。

## 验证

- 设置导航、包资源、连接、目录选择、归档和电脑权限相关的 84 项测试通过。无头 Chrome 使用模拟服务，检查了桌面与 390px 布局、模块切换、服务与电脑切换、默认电脑预选、服务不可用、无连接、草稿阻断和焦点恢复。未连接真实远端电脑进行操作，未实测 Electron。
- 首轮全仓检查中的 Claude 进程清理测试单独复跑通过，所在测试文件共 21 项通过。未修改该测试或相关实现。再次运行 `npm run check` 通过，2,497 项通过、16 项按条件跳过、0 项失败。已比对本地 Web 提供的模板、样式及五个变更模块与构建结果。`git diff --check` 通过。

## 关联

- [设置模板](../../../../packages/app-harness/web/template.html)、[导航](../../../../packages/app-harness/src/web/settings-client.ts)、[工作电脑](../../../../packages/app-harness/src/web/units-client.ts)
- [导航测试](../../../../tests/settings-client.test.mjs)、[电脑测试](../../../../tests/units-client.test.mjs)、[Web 客户端手册](../../../../docs/modules/web/web-frontend.md)
