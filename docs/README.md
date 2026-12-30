# Anybox 文档

Anybox 是 NyaCore 应用的宿主产品，Anybox Harness 是其中的 Agent 产品；harness server 是 Anybox Harness 可部署到本地或远端服务器的通用服务端核心。Personal Agent 是另一个正式应用；原直接消费 Claude Agent SDK 的 Claude Agent 已退役，由[开发工作台计划](coding-workbench-plan.md)接续。完整命名及兼容标识见 [命名与边界](naming.md)。项目文档保留组件手册、跨组件设计、部署指南与待实施方案。开发时从 [模块与组件手册](./modules/README.md) 进入：每个实际 Nya 组件有独立 Markdown 文档，协作完成同一职责的组件归入同一模块目录。

通用宿主、应用和默认组合入口分别位于 `packages/host/src/`、`packages/app-harness/`/`packages/app-personal-agent/` 与 `packages/distribution/src/entrypoints/`；当前目录和依赖约定见 [Anybox 宿主与 Anybox Harness 应用边界](./harness-module-boundary.md)。宿主只管理应用的下载、安装、使版本生效、打开运行、关闭、卸载及界面承载；应用自己负责业务初始化、取消、清理与数据迁移。完整目标状态图和当前运行状态的区别见[宿主目标生命周期](products-v1.md#目标生命周期)，源码对照与实施顺序见[应用包设计](application-packages-design.md)。

- [Anybox 产品设计草案](./anybox-product-design.md)：产品定位、跨领域应用、用户创作流程、首期范围与待决定事项；区分已明确方向、建议方案和当前实现。
- [通用应用宿主与目标生命周期](products-v1.md)：包与运行两层状态图、宿主只管生命周期的职责边界、应用通用接入和界面承载；标明当前启停状态与目标的区别。
- [Anybox 发行与服务器部署计划](anybox-distribution-plan.md)列出本机使用、连接已有服务器和自建服务器的目标体验，以及五轮交付与验收标准。
- [应用模块化分发与按需安装](application-packages-design.md)：源码证据与能力缺口、D0b 按消费者装配、D1 本地安装至卸载闭环的分步依赖、D2 在线下载及后续升级/平台验收；D0a、D0a.1、客户端业务独立归属、D0b、D1.1 账本、D1.2 独立产物与归档验证、D1.3 本地文件安装及恢复和 D1.4 正式角色加载及生效、D1.5 本机卸载及代码回收已接入；D2 [应用中心](modules/package-management/installation.md#应用中心)已接入，旧默认发行迁入仍待完成。
- [应用归档、准备验证与独立产物（D1.2）](modules/package-management/archives.md)：最小宿主、完整应用包、发布者信任、受限 ZIP、静态资源和独立准备进程；不包含安装或卸载入口。
- [本地与在线安装、中断恢复（D1.3、D2）](modules/package-management/installation.md)：预身份接收、独立暂存、不可变提交、工作退出证明、取消和显式恢复；成功仅登记已安装待生效，不自动打开或卸载。
- [正式加载、生效与卸载（D1.4/D1.5）](modules/package-management/activation.md)：精确快照、连续使用锁、受控角色重启、全部页面 guard/dispose、安全 reload 与显式恢复；默认保留数据的本机卸载、排他文件回收与原批次恢复；宿主不介入业务，新装生效保持关闭。
- [应用业务服务独立运行（D0a.1）](application-standalone-services.md)：应用自己的业务装配、HTTP、认证和服务入口；Anybox 复用相同实现，保持数据、命令、进程与清理兼容，先于 D0b 按消费者装配实施。
- [应用客户端业务独立归属](application-client-isolation.md)：取消应用间共享连接业务层；各应用拥有连接、凭据、配对、转发和管理 UI，含旧共享数据迁入及生命周期边界。
- [发行与独立运行角色](runtime-roles-and-distribution.md)：统一产品与宿主入口、应用按需交付、四种运行角色独立进程与部署、按需启用和生命周期归属；列明当前实现差距与完成条件。
- [harness server 独立部署与多设备接入](harness-server-deployment.md)：启动、配对、发行物、HTTPS、服务与恢复。
- [Computer worker 独立管理](computer-worker-management.md)：无本机 harness server 的客户端与 CLI 附着、权限、状态和撤销。
- [统一 CLI 与 Harness 终端客户端](cli.md) 提供交互、脚本、本机服务、远程目标和命令契约说明，另见[实施计划](harness-cli-plan.md)。
- [Anybox 桌面构建与安装](desktop-packaging.md)：macOS Electron 开发、打包及安装验收；[桌面运行边界](desktop-runtime.md)说明共享页面、私有进程、配对和退出。

## 按模块阅读

| 模块 | 文档入口 | 主要问题 |
| --- | --- | --- |
| 应用生命周期 | [products](./modules/products/README.md) | 当前目录与启停组件如何对应实际资源，以及完整生命周期目标与实现缺口 |
| Personal Agent | [personal-agent](./modules/personal-agent/README.md) | Agent 目录与各自的 Prompt、唯一 Session 与历史子链、原生 Run 与 Computer |
| Models | [models](./modules/models/README.md) | 定义、连接、配置、凭据、目录与原生协议如何协作 |
| 执行 | [execution](./modules/execution/README.md) | Run 如何准入、选择协议 Loop、执行操作并等待资源退出 |
| Computer 资源 | [computers](./modules/computers/README.md) | 本机按需实例、固定工作区、工具声明接纳和实际 scope 退出 |
| 项目与会话 | [sessions](./modules/sessions/README.md) | 项目身份、文件快照、对话树、归档与运行事实归谁所有 |
| 图片资源 | [images](./modules/images/README.md) | 上传验证、原字节保存、草稿续期、原子保留与回收 |
| 用户级 Skill | [skills](./modules/skills/README.md) | 如何导入、全局启停、手动选择和按需读取任务指令 |
| Prompt | [prompts](./modules/prompts/README.md) | 草稿、发布版本、Agent 绑定与运行快照如何生效 |
| 工具 | [tools](./modules/tools/README.md) | 如何选择通用工具，文件/进程/图片如何执行、取消及记录实际结果 |
| 基础存储 | [infrastructure](./modules/infrastructure/README.md) | 业务 SQLite 的排他所有权、事务与领域迁移 |
| Web 宿主 | [web](./modules/web/README.md) | 本机 HTTP、SSE、附件草稿、归档界面与原生目录选择 |
| 资源归属验证 | [diagnostics](./modules/diagnostics/README.md) | H0 探针如何证明结果与真实退出的区别 |

## 跨组件设计

| 文档 | 内容 |
| --- | --- |
| [命名与边界](naming.md) | 产品、服务端与客户端命名，源码标识及持久兼容约定 |
| [多语言治理与接入方案](i18n-governance-design.md) | 已接入宿主与 Claude Agent 的中英文 Web 主流程：应用自有资源、只读语言建议、原位切换及剩余范围；复用评估后保留局部实现，没有共享包或 Nya 组件 |
| [应用模块化分发与按需安装](application-packages-design.md) | 最小核心、基础能力与应用业务；完整生命周期能力对照、包依赖与契约、本地安装/生效/卸载的实施顺序和验收 |
| [应用业务服务独立运行（D0a.1）](application-standalone-services.md) | 单应用独立服务及 Anybox 集成共用业务装配；应用 HTTP/认证归属、兼容数据与命令、隔离安装和实际退出验收 |
| [开发工作台应用实施计划](coding-workbench-plan.md) | 参照 T3 Code 的 Claude + Codex 开发工作台，接续已退役的 Claude Agent；已开始 P0：[原生探针与实际证据](coding-workbench-p0.md)、[旧能力与迁入对照](coding-workbench-capability-audit.md)。P0 尚未通过，正式应用未接入 |
| [通用应用宿主](products-v1.md) | 下载、安装、生效、打开运行、关闭、卸载的目标状态图；通用生命周期契约、当前启停与界面状态 |
| [应用开发者接入](application-development.md) | 声明目录、装配运行时、HTTP/Web 入口与退出语义；应用自有业务资源的初始化、取消和实际清理 |
| [最小测试应用 Anybox Test](host-test-application.md) | 可直接安装的纯界面目录，用于验证宿主安装、切换、草稿保护、任务取消及清理 |
| [Anybox 宿主与 Anybox Harness 应用边界](./harness-module-boundary.md) | 当前目录、宿主与应用依赖方向、组合入口与资源归属 |
| [harness server 组件协作总览](./harness-server-components.md) | 单根装配、资源所有权与关键调用路径 |
| [原生协议框架设计](./native-protocol-agent-framework-design.md) | 协议边界、迁移、恢复、验收矩阵和真实 API 测试入口 |
| [Anybox Harness 原生 Computer 支持](./native-platform-support.md) | Windows worker、Job/Unix 进程组、私有平台适配、工具运行时与宿主包管理边界；历史和本轮验证分开记录 |
| [Computer 资源设计](./computer-resource-design.md) | 本机按需资源、独立 worker 与工具等待重启接续；跨机器工作区及独立模型 exchange 按后续阶段实施 |
| [可组合部署单元设计](./composable-units-design.md) | harness server、Models、Computer 三个单元各自独立部署与任意跨机器组合的通用规则、附着与绑定、契约形状及分阶段验收；U0 附着登记与 U1 远端 Computer 已实施，远端 Models 等后续阶段待实施 |
| [工具库设计](./tools-library-design.md) | 内置工具契约与稳定身份、不可变会话快照、Run 进程清理和原生工具图片 |
| [环境提供工具](./tool-environments.md) | 受信环境、MCP 多目标、会话快照、Agent 执行与原操作恢复 |
| [Harness 项目接入多台 Computer](./harness-project-multiple-computers-design.md) | 同一 Run 在开发机改代码、测试，在服务器部署固定版本并查日志，覆盖目标授权、取消与恢复 |
| [Agent 执行环境管理设计](./agent-execution-environments-design.md) | 两款应用如何统一管理工具的环境归属、Agent 授权、函数调用与托管搜索，以及撤权和历史兼容 |
| [多模态图片输入设计](./multimodal-image-input-design.md) | 四种原生协议图片输入的端到端链路、历史升级兼容与验收 |
| [项目目录选择](./project-directory-picker.md) | 多实例目录浏览、固定连接、分页清理和旧版兼容 |
| [项目文件引用](./project-file-references-design.md) | @ 搜索、发送快照、原子保留、幂等提交与历史恢复 |
| [Session 对话树](./session-conversation-tree.md) | 父节点选择、分支并发、原子成功节点、归档恢复及旧历史读取 |
| [通用内容生成设计](./content-generation-design.md) | 复用 Models 的单次非流式生成、默认与用途选模、资源退出及标题接入，待实施 |
| [会话自动命名实施计划](./session-titles-design.md) | 首轮摘要、后台模型命名、持久标题、人工改名保护及列表同步，待实施 |
| [上下文压缩设计与实施](./context-compaction-design.md) | Run 之间的应用层压缩：摘要边界、阈值触发、摘要调用、取消与历史兼容；已实施，含实施结果与未验证范围 |
| [Code Mode 设计](./code-mode-design.md) | 模型用受限 JavaScript 组合本次 Run 的工具：Agent 服务的内置工具、单独脚本进程里锁定的 V8、嵌套调用逐条入账、结果形状说明；脚本引擎和内置工具已实施，按账本重放与展示待实施，未用真实模型验证 |
| [Prompt 管理设计](./prompt-management-design.md) | 提示词产品语义、权限与版本固定 |
| [业务 SQLite 设计](./local-sqlite-storage.md) | 存储契约、领域迁移及已有表归属 |
| [Web 客户端设计](./web-client-design.md) | 本机协议、分屏、变更通知与交互验收 |
| [Anybox Harness 三栏工作区](./harness-three-column-workspace.md) | 项目导航、Thread View、目录树与文件预览、边栏恢复和清理 |
| [Anybox Harness 设置与工作区](./harness-settings-plan.md) | 本机入口、远程服务、工作电脑与跨实例隔离的实施结果和验收范围 |
| [Models 包 README](../packages/models/README.md) | 独立使用通用包的安装示例与公共契约 |

## 阶段与验证

Anybox Harness 本轮 01–08 项审查已完成。当前行为见 [Run 与恢复](modules/execution/run.md)、[会话账本](modules/sessions/session.md)、[HTTP 分页](modules/web/harness-http.md#会话历史分页)、[Web 会话工作区](modules/web/web-frontend.md#项目与会话工作区)、[CLI](cli.md) 和 [worker 构建身份](modules/computers/worker-executor.md#构建身份与运行条件)。

[harness server 计划](./harness-server-plan.md) 保留阶段进度与验收边界。当前行为以源码、对应行为测试和组件手册为依据；发现差异应同步修正文档。

[Anybox Harness 待办清单](./harness-todo.md) 汇总各设计与计划中已写明、但尚未实现或尚未验收的事项及其依据入口；尚未确定的候选单独列出。完成一项即从清单删除并更新所依据的设计。

[决策记录（Agent Notes）](../.agents/notes/README.md) 按状态和类别保存有决策的变更的问题、方向、理由、代价与验证入口；沿目录或文件日期查找。当前用法和接口仍在本文档树维护。

验证从根 `npm run check` 开始。文档检查通过后，`npm test` 按依赖顺序构建全部工作区及测试提供方一次，在构建中完成 TypeScript 检查和 Web 资源校验，再运行测试。单独检查当前平台的工作区可用 `npm run typecheck`。应用宿主、模型目录及三栏工作区的隔离浏览器复验入口分别见 [应用开发者接入](application-development.md#验证)、[Web 客户端设计](web-client-design.md#验收) 与 [三栏工作区](harness-three-column-workspace.md#验证)。

## 外部参考

- [下一道扩展难题（Tetral，中文译文）](./references/tetral-the-next-scaling-problem.zh-CN.md)：Yang Li 关于智能体运行时、持久化执行与按需计算机资源的文章，含原文配图。

## 维护约定

新增组件时，在所属模块目录新增一篇组件文档并更新模块 README 和 [组件清单](./modules/README.md)。新增内聚模块时再建立目录；模块分组只表达职责，不创建新的 Nya Context，也不要求移动源码。

组件文档至少说明工厂和组件名、提供服务和注入依赖、配置与接口、功能流程、数据及资源归属、初始化/取消/清理、失败与兼容限制、测试及关联源码。一个组件提供多个服务时写在同一篇；同一工厂创建不同协议绑定时分别写出各实例的行为。内部提供方、领域函数、浏览器视图和配置数据在所属组件文档中解释，不伪装成独立 Nya 组件。

一个事实只写在一处，其他地方用链接。组件手册描述现状；设计文档在实施后只保留理由、范围和未完成项，行为描述移入组件手册。[AGENTS.md](../AGENTS.md) 只写协作规则和硬约束，不写实现状态。

有决策的变更写一篇 [Agent Note](../.agents/notes/README.md)，何时需要写见其说明；机械、局部、纯文档和小型界面调整由提交信息说明原因与验证。记录实施后冻结，下述历史快照清理不删除决策记录。现有阶段记录和设计内决策表继续维护，新增记录以链接引用，不重复抄写。

变更服务、依赖、持久格式或退出语义时，同步更新对应组件文档及跨组件设计；删除实现时删除已停用路径的说明，保留明确标注的迁移和只读兼容记录。已被现行文档替代的历史快照、一次性验收稿和专属图片、视频、原型一并清理，实施进度和未决方案仍保留；需要追溯时查阅 Git 历史。文档中的源码、测试和相邻文档使用可跟随的相对链接；仍需引用已删除文件时，使用最后包含它的提交的 GitHub 永久链接。修改完成运行根 `npm run check`，其中的 `npm run docs:check` 检查全部 Markdown 的相对链接与标题锚点，并限制 AGENTS.md 的体积；已实施和已否决的决策记录已冻结，不参与链接检查。
