# Agent Note: 用运行环境串联 Anybox Harness 的三层设置

Status: implemented

## 问题

原来的七个分类平铺在一起，设备选择器随分类移动，「执行环境」还把所选服务可用的电脑和客户端本机的工具服务放在同一页。用户难以判断自己正在连接哪个服务、在哪台电脑上工作、修改设置会影响哪些项目。

## 决策

设置默认打开「运行环境」，在同一页依次展示只读的当前客户端、可切换的 Agent 服务和依赖该服务的默认工作电脑。按用户确认的 A 方案，每个服务独立记住新建项目的主工作区预选电脑。已有项目可以同时使用多台电脑，切换默认值不会筛选项目、迁移会话或改动工作区和授权。

服务选择器固定在首页。其余入口按客户端、所选 Agent 服务和全部服务分组。本机工具服务始终使用客户端接口，工作电脑列表取自当前服务，不等待工具目录。沿用原有服务切换和离开检查，切换时恢复弹窗及选择器焦点。

## 备选方案

只按资源分组仍需在多页间拼出连接关系。B 方案用工作电脑筛选整个工作区，会让同时绑定多台电脑的项目归属不清。把三层放在一起，并标明第三层只影响新项目，更贴合项目与多工作区的关系。

## 影响与代价

默认工作电脑按服务实例保存在当前浏览器，写入失败时仅在当前页面有效。未设置时使用服务所在电脑，已批准但离线的选择显示提示，失效时要求重选。新建项目允许单次改选。服务切换仍影响侧栏项目列表和新项目归属，已打开的会话和分屏继续使用原服务。沿用已有服务端接口，不更改 Personal Agent。

## 验证

- 83 项相关测试通过，覆盖导航、服务切换、草稿保护、本机与远端工具、归档及项目目录预选。另用无头 Chrome 和模拟服务验证首次无连接、切换服务再切回、未启动服务、连接草稿阻断、撤销默认电脑、临时改选，以及桌面与 390px 窄屏布局。
- 已核对本机 Web 返回的模板、样式和编译模块与当前构建相符，读取本机服务状态和电脑清单。未在真实远端电脑上创建项目，未实测 Electron 窗口。
- 首次全仓检查发现已退役应用的旧 dist 目录被当作工作区。将该目录移至本机 artifacts 保留后，5 项工作区边界检查单独通过。重新运行 `npm run check` 通过，2,496 项测试通过，16 项按条件跳过，无失败。跳过项包括其他平台、真实凭据和在线模型验证。`git diff --check` 通过。

## 关联

- 前项：[设备切换](../../implemented/feature/2026-11-16-settings-device-switcher.md)、[侧栏入口调整](../../implemented/simplification/2026-11-22-harness-sidebar-device-picker.md)、[执行环境设置](../../implemented/simplification/2026-11-22-clarify-execution-environment-settings.md)。
- 实施入口：[设置模板](../../../../packages/app-harness/web/template.html)、[布局](../../../../packages/app-harness/web/style.css)、[导航](../../../../packages/app-harness/src/web/settings-client.ts)、[页面装配](../../../../packages/app-harness/src/web/agent-client.ts)、[默认电脑与目录选择](../../../../packages/app-harness/src/web/project-directory-client.ts)、[工作电脑与本机工具管理](../../../../packages/app-harness/src/web/units-client.ts)。
- 验证入口：[导航](../../../../tests/settings-client.test.mjs)、[本机与远端管理](../../../../tests/units-client.test.mjs)、[切换与草稿保护](../../../../tests/desktop-local-pairing-ui.test.mjs)、[目录选择](../../../../tests/project-directory-client.test.mjs)、[归档](../../../../tests/archive-client.test.mjs)。
- 现行手册：[设置](../../../../docs/modules/web/web-frontend.md#anybox-harness-设置)、[默认工作电脑](../../../../docs/modules/computers/environments.md#默认工作电脑)、[连接管理](../../../../docs/modules/web/client-connections.md)、[本机工具服务](../../../../docs/modules/web/client-computer.md)、[执行环境授权](../../../../docs/modules/tools/execution-environments.md)。
