# Agent Note: 桌面标题栏融入应用界面

Status: implemented

## 问题

macOS 桌面使用默认系统标题栏，顶部白色横条和下方应用背景之间有明显分界。用户希望像 T3 Code 一样让窗口控制融入页面。

## 决策

默认 distribution 桌面和最小 host 桌面复用宿主的窗口外观配置，macOS 使用 hiddenInset 并保留原生窗口按钮。宿主页面读取 Window Controls Overlay 的实际几何信息，提供透明拖动区域、窗口按钮安全区及悬浮菜单避让。应用继续从 top 0 挂载，仅在各自的顶部布局消费安全区并声明可拖动空白；不新增宿主导航栏，不改应用业务。

## 备选方案

仅隐藏标题栏会让窗口按钮遮住页面和悬浮菜单；增加一条固定底色的宿主标题栏仍会分割不同应用背景；无边框重画窗口按钮会增加原生交互维护。本次保留原生按钮并让应用背景延伸到窗口顶部。其他平台保持原有标题栏。

## 影响与代价

窗口拖动和安全区归宿主，应用只有少量顶部布局适配。普通 Web 和未启用覆盖的窗口不启用该适配。退出保护、窗口关闭隐藏、后台角色及存储保持既有行为。

## 验证

- host、Claude Agent 与 distribution 的 workspace 构建通过；最终 `npm run desktop:dev` 完成全仓构建及原生模块构建并启动开发版 Electron。`node scripts/verify-web-assets.mjs` 与 `git diff --check` 通过。
- 悬浮菜单、应用外壳、桌面退出、应用生命周期及主进程启动五组回归共 55 项通过。新增菜单行为覆盖旧坐标避让、拖动边界、全屏安全区变化与监听清理。
- 本机 macOS / Electron 44.5.1 使用隔离用户目录运行默认桌面和最小宿主，分别通过 16 项与 10 项检查：挂载顶部为 0、实际按钮区域为 84×40、菜单避让、三个默认应用的顶部与拖动样式、交互按钮排除拖动、全屏切换、旧坐标恢复及普通关闭隐藏。另检查三个应用的页面截图；页面捕获不包含原生窗口按钮，其位置由原生窗口 API 核对。
- `node tests/helpers/desktop-quit-electron.mjs` 真实 Electron 验证通过，草稿/运行中退出拒绝、窗口隐藏及最终退出清理仍成立。
- 未在 Windows/Linux、其他 macOS 显示缩放及打包发行版实测；没有将计算样式检查视为真实鼠标拖动验收。

## 关联

- [前项：悬浮应用菜单](../feature/2026-11-11-floating-application-menu.md)
- [桌面运行](../../../../docs/desktop-runtime.md)
- [宿主页面](../../../../docs/modules/web/client-shell.md)
- [应用接入](../../../../docs/application-development.md)
- [菜单行为测试](../../../../packages/host/tests/floating-application-menu.test.mjs)
- [真实 Electron 退出验证](../../../../tests/helpers/desktop-quit-electron.mjs)
