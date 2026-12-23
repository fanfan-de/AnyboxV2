# Anybox Harness 待办清单

[文档首页](README.md) · [harness server 计划](harness-server-plan.md) · [组件手册](modules/README.md)

状态：2026-12-16 建立，基线为 Anybox Harness 0.1.15（HEAD `5e3abcd` 及当日未提交的工作区）。本清单汇总**项目文档已经写明要做、目前尚未实现或尚未验收**的事项，并指向各自的设计或计划。它不复制设计内容，不排优先级，也不是新的计划。

## 收录与维护规则

- 每一项都能在现有设计、阶段计划或组件手册中找到“待实施”“后续阶段”“另行验收”一类的明确表述，并附依据链接。
- 待决定事项、评估稿中未采纳的建议，以及没有写入任何设计的想法单独列在[未列入](#未列入尚未确定的候选)，其中包括[暂缓的审查建议](#暂缓的审查建议)。用户确认要做并补上设计或计划后再移入正式清单。
- 完成一项即从本清单删除，并更新它所依据的设计文档状态；实施过程按约定另建 [Agent Note](../.agents/notes/README.md)。
- “就绪度”说明动手前还缺什么：
  - **有实施计划**：分步方案和验收已写好，可以直接开工。
  - **有验收标准**：阶段目标和退出标准已定，还没有分步实施方案。
  - **需先设计**：只有方向或一句后续说明，第一步是写设计。

## 1. 会话与内容生成

| 编号 | 事项 | 就绪度 | 完成判据（摘要） | 依据 |
| --- | --- | --- | --- | --- |
| H-01 | 通用内容生成服务：Models 增加四协议非流式完整响应契约，再实现内容生成组件、用途设置持久化和 Web 选模 | 有实施计划 | 四协议实际 `stream: false`；默认与用途覆盖明确；超时、取消后实际退出、协议注销和整根关闭等待均有行为测试 | [内容生成设计](content-generation-design.md#实施与验收) |
| H-02 | 会话自动命名：持久标题与迁移、首次 Run 接受事务内调度后台命名、重命名接口与 SSE、Web 列表同步 | 有实施计划 | 不打开会话也生成标题；并发与幂等只创建一次；人工名称优先；刷新、多设备和多客户端显示一致 | [会话命名计划](session-titles-design.md#实施顺序与验收) |

H-02 依赖 H-01。命名计划写的是在 `run-state` 账本新增 v9，而该账本当前已到 v16（v16 由[上下文压缩](context-compaction-design.md)占用），开工前需先更新计划里的迁移编号和旧数据基线。

## 2. 恢复与部署形态

两份设计的阶段编号各自独立：“阶段 N”来自 [Computer 资源设计](computer-resource-design.md#71-阶段退出标准)，“U N”来自[可组合部署单元设计](composable-units-design.md#9-分阶段实施与验收)。阶段 1、2 与 U0、U1 已完成。

| 编号 | 事项 | 就绪度 | 完成判据（摘要） | 依据 |
| --- | --- | --- | --- | --- |
| H-04 | 阶段 3 剩余：portable-managed 托管工作区、checkpoint、产物保存、排他写租约和跨机器写权移交。固定远端 worker 的认证连接已由 U1 承接 | 有验收标准 | A 机产生未提交文件和产物并发布 checkpoint，A 退出后 B 校验字节与摘要并继续执行；旧 A 不能发布新 head；运行中 scope 阻止移交；能力不兼容时明确拒绝 | [阶段退出标准](computer-resource-design.md#71-阶段退出标准)、[Workspaces](modules/computers/workspaces.md) |
| H-05 | U2 Models 本地独立进程，即阶段 4 的模型 exchange owner：模型 execution 与原始响应移交独立进程，harness server 经代理组件调用 | 有验收标准 | 四协议文本、工具、流式、图片和重启续接在独立进程形态下通过；Runtime 被 SIGKILL 后模型响应不丢失；流式帧丢失不影响记录提交 | [U2](composable-units-design.md#9-分阶段实施与验收)、[阶段 4](computer-resource-design.md#71-阶段退出标准) |
| H-06 | 阶段 4 剩余：Runtime 独立部署，把 Runtime 移出 Authority 进程 | 有验收标准 | 响应保存或 Session 接纳的确认丢失只提交一次；工具结果并入后不重复追加；清理与最终结算窗口重启只创建一个节点；账户 epoch 变化阻止不兼容续接 | [阶段 4](computer-resource-design.md#71-阶段退出标准) |
| H-07 | U3 Models 远端与共用：远端附着、管理与使用附着的作用域、调用方配额、密钥不出单元 | 有验收标准 | 两个 harness server 共用一个 Models 单元，使用方看不到 Key 状态和地址；撤销附着后新 Run 被拒绝、在途 Run 正常退出 | [U3](composable-units-design.md#9-分阶段实施与验收) |
| H-08 | U4 单元通用化：附着与代理按 `unitKind` 通用，并新增一个示例单元验证规则 | 有验收标准 | 新单元只新增自己的契约、代理和进程入口，不改 Run、RunRuntime 与 Session | [U4](composable-units-design.md#9-分阶段实施与验收) |
| H-09 | 阶段 5 弹性提供方：按需容器或 VM 的创建、恢复、共享激活、容量和闲置回收，以 Computer 单元形式接入 | 有验收标准 | 并发冷调用共享一次激活；创建成功但确认丢失能查回同一实例；迟到激活不能覆盖新绑定；已接受任务和未回收产物阻止提前回收 | [阶段 5](computer-resource-design.md#71-阶段退出标准) |

依赖关系：

- 实施顺序为 U2、U3、U4；H-04 与 H-05 互不依赖，可以并行。
- H-06 在 H-05 之后；H-05 完成前，模型请求进行中被杀的 Run 仍结算为 `interrupted`。
- H-07 开工前要先定[四项待决定事项](composable-units-design.md#11-待决定事项)：配额计量与超限行为、附着凭证的轮换与过期、流式投影回传节奏、使用附着能否触发目录刷新。
- 同一份资源设计另记一项未实现的目标：显式卸载 Runtime 组件或依赖撤销时“仅停止观察”的无损 Nya 换代，目前仍取消并排空 Run。

## 3. CLI

终端与受管服务的首期进展见 [CLI 实施计划](harness-cli-plan.md)。

| 编号 | 事项 | 就绪度 | 完成判据（摘要） | 依据 |
| --- | --- | --- | --- | --- |
| H-10 | 已安装应用的 CLI 接入包管理：磁盘上已安装包的自动发现，并与耐久包身份、使用锚和卸载 guard 接通 | 需先设计 | 待设计确定；现有的 help 与元数据契约不能替代这些加载安全条件 | [CLI](cli.md#验证与后续) |
| H-11 | CLI 平台补齐：Windows 目标存储的 ACL 适配（当前拒绝操作）、Windows 与 macOS 真机信号及隐藏输入验收 | 需先设计 | Windows 目标存储不再拒绝操作；各平台完成实测 | [CLI](cli.md#验证与后续) |
| H-12 | CLI 后续能力：按会话选择工具环境、默认桌面配置与独立受管服务的无缝切换 | 需先设计 | 待设计确定 | [CLI](cli.md#验证与后续) |

## 4. Prompt 管理

| 编号 | 事项 | 就绪度 | 完成判据（摘要） | 依据 |
| --- | --- | --- | --- | --- |
| H-13 | Prompt 列表的名称与类型筛选（落地步骤 1 中未实现的部分）；归档与团队共享（后续设计） | 需先设计 | 筛选可用；归档前处理活动绑定，历史版本和 Run 快照仍可查询 | [Prompt 管理设计](prompt-management-design.md#用户操作与权限) |

## 5. 多语言

| 编号 | 事项 | 就绪度 | 完成判据（摘要） | 依据 |
| --- | --- | --- | --- | --- |
| H-14 | Anybox Harness Web 的中英文接入：多语言方案的 L4 阶段，资源归应用自有，按工作区、模型、Prompt、连接等功能分批扩展。CLI 文案同样列为另行交付 | 有验收标准 | 提取前后行为一致，应用可独立发行；未迁移的界面在清点中逐项列出 | [多语言方案](i18n-governance-design.md#9-实施阶段与完成条件) |

## 6. 产品面

| 编号 | 事项 | 就绪度 | 完成判据（摘要） | 依据 |
| --- | --- | --- | --- | --- |
| H-15 | 产品 Gateway、Client SDK、多端宿主和完整 UI；远程产品宿主与账号体系。当前 Web 是本机单用户参考实现 | 需先设计 | 待设计确定 | [计划：实施顺序](harness-server-plan.md#实施顺序)、[验收与后续](harness-server-plan.md#验收与后续) |

## 7. 验收缺口

这一组不是新功能，是已有实现还没有做过的验证。被门控跳过的真实凭据、平台或故障测试不能视为通过。

| 编号 | 事项 | 入口或现状 | 依据 |
| --- | --- | --- | --- |
| V-01 | 四种原生协议的真实模型联网验收 | 构建后显式设置 `ANYBOX_NATIVE_API_TESTS=1` 与 `ANYBOX_NATIVE_API_PROTOCOLS`；普通 `npm run check` 不调用真实模型 | [独立联网验证入口](native-protocol-agent-framework-design.md#11-独立联网验证入口)、[计划 H4 行](harness-server-plan.md#实施顺序) |
| V-02 | 各平台系统凭据库验收：macOS Keychain、Windows Credential Manager、Linux Secret Service | `ANYBOX_KEYRING_TESTS=1` 门控；Models Vault 的验收不能继承旧凭据组件的结论 | [计划：当前基线](harness-server-plan.md#当前基线) |
| V-03 | 平台服务托管：systemd unit 与真实 macOS 部署，以及 launchd、Windows 服务的独立启动、停止、重启和状态观察 | 仓库只提供 unit 示例，尚未按实际运维环境验收 | [HTTPS 和进程服务](harness-server-deployment.md#https-和进程服务)、[通信与生命周期](runtime-roles-and-distribution.md#4-通信与生命周期) |
| V-04 | 远端 harness server 进程被 SIGKILL 的真实跨机器验收 | 2026-10-14 的真实验收未做这一项，只有进程内子进程用例覆盖 | [U1 验收记录](composable-units-design.md#9-分阶段实施与验收) |
| V-05 | [工具脚本](code-mode-design.md)的真实模型评估：模型是否在合适的时机使用 `run_tool_script`、结果形状说明是否够用、写出的程序撞上文本限制的频率 | 没有做过；四种协议的行为测试用的是模拟的模型服务 | [未验证](code-mode-design.md#未验证) |
| V-06 | 工具脚本在 macOS、Windows 上的验证，以及从 Electron 的 `utilityProcess` 用入库的引擎代码重测 | 只在 Linux x64 的 Node.js 22.13.0 和 24.22.3 上测过 | [未验证](code-mode-design.md#未验证) |

## 8. 在宿主侧推进、Harness 受其约束的发行事项

这些工作属于宿主与发行，不在 Harness 包内实现，但决定 Harness 能否作为按需安装的应用交付。

| 编号 | 事项 | 依据 |
| --- | --- | --- |
| D-01 | D2 在线分发：官方目录、缓存、目标选择、下载与重试 | [应用包设计：实施顺序](application-packages-design.md#12-实施顺序) |
| D-02 | D3 更新及旧版迁移：Harness 从静态默认组合迁为按需安装的应用包，含多版本升级、数据门禁和兼容回退 | [应用包设计：实施顺序](application-packages-design.md#12-实施顺序) |
| D-03 | 三平台宿主与独立应用包成品、自包含运行时、签名与公证；当前桌面打包只限 macOS arm64，Node 发行仍依赖目标机器安装 Node 和 npm 依赖。打包后的桌面版要有随包的 Node.js，才提供 Harness 的[工具脚本](code-mode-design.md#脚本运行时) | [当前实现与差距](runtime-roles-and-distribution.md#6-当前实现与差距)、[完成条件](runtime-roles-and-distribution.md#7-完成条件) |
| D-04 | 宿主包管理在 Windows 与 Electron 下的后台 `prepare` 和独立角色启动限制。Harness 的原生 Windows worker 已可用，但不代表 Windows 已完成安装、生效、独立角色或卸载验收 | [与宿主包管理的区别](native-platform-support.md#与宿主包管理的区别) |

## 9. 工具脚本（Code Mode）

阶段一、二已在 2026-12-21 实施，现状见 [Run](modules/execution/run.md#工具脚本)。协作者建议先完成 V-05 的真实模型评估，再决定是否投入下面两项；用户还没有就此表态。

| 编号 | 事项 | 就绪度 | 完成判据（摘要） | 依据 |
| --- | --- | --- | --- | --- |
| H-16 | 工具脚本的重放恢复：进程异常退出后按账本从头重放程序并继续执行，代替现在的以 `tool-unavailable` 结束 | 有验收标准 | 在三个位置对 Runtime 进程发送 SIGKILL：Computer 上每条命令只执行一次并继续完成；MCP 在途调用记为未知且不重发；意图不一致时不产生新调用 | [阶段三](code-mode-design.md#阶段三按账本重放恢复) |
| H-17 | 工具脚本的展示：Web 把嵌套调用收在脚本调用下面，显示程序文本、日志和返回值；CLI 给嵌套调用加缩进 | 有验收标准 | 嵌套调用显示在脚本调用之下；刷新和重连后历史一致；多工作区别名与目标显示正确 | [阶段四](code-mode-design.md#阶段四展示) |

## 未列入：尚未确定的候选

以下事项在 2026-12-16 的现状分析中被提到，但现有文档没有把它们定为要做，所以不在清单内。

- **Run 内部的中途压缩与提供方服务端压缩**：Run 之间的应用层压缩已在 2026-12-16 实施，见[上下文压缩设计与实施](context-compaction-design.md)。长工具循环在一轮之内超窗的处理，以及 Anthropic、Responses 的服务端压缩，在[上下文压缩计划](context-compaction-design.md#范围)中写明不在范围内，没有设计。
- **Anthropic 提示缓存**：Anthropic 驱动不发送缓存标记，长工具循环每次按全价计入完整历史；没有设计。
- **加载项目指令文件**（`AGENTS.md`、`CLAUDE.md` 等）：尚无设计。关于 `AGENTS.md` 的建议见[暂缓的审查建议](#暂缓的审查建议)。
- **PTY、独立后台作业、PDF、notebook、客户端联网搜索、子 Agent**：[工具库](tools-library-design.md#内置工具契约)只写“尚未接入”，[架构评估](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/docs/harness-architecture-review-2026-10-15.md#待决定事项)把是否转向这些产品能力列为待决定事项。
- **Git 集成与 commit、PR 文本生成**：[内容生成设计](content-generation-design.md)只说在这些功能实际实现时接入，Git 和 PR 功能本身没有计划。
- **架构评估的七条建议**：Run 持久化拆出 Session、Run 生命周期显式状态机、栅栏标识显式化、门面合并与路由表、`computer` 目录按进程侧拆分、读兼容清理、固定 NyaCore 版本。[评估](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/docs/harness-architecture-review-2026-10-15.md)是评估稿，未采纳为计划，2026-12-17 已从文档树移除，链接指向最后一版。
- **把两个应用的相同代码下沉为共享包**：与“应用间不设共享业务层”的现行约定相反，需要用户决定。

### 暂缓的审查建议

2026-12-23 决定暂缓以下七项，仅保留问题和后续评估方向。P1、P2 沿用本次架构审查的建议优先级，均未排期。

| 原优先级 | 事项 | 后续评估重点 |
| --- | --- | --- |
| P1 | [失败 Run 的显式续接](modules/sessions/session.md#接受分支与成功结算) | 让用户从失败处继续，带入已确认的工作和未决事项。保留原 Run 的失败状态，结果未知的外部操作只按原身份查回。 |
| P1 | [长命令与输出首尾](modules/tools/processes.md)、[搜索忽略规则](modules/tools/files.md) | 让模型知道命令时限，支持长时间验证任务。输出截断时保留开头和末尾的报错，搜索默认遵守 `.gitignore` 并允许显式覆盖。 |
| P1 | [默认 Prompt](modules/prompts/agent-prompts.md) 与项目 `AGENTS.md` | 补充默认工作方法，明确项目和目录指令的发现范围、优先级及与用户绑定 Prompt 的关系，保留已有会话快照。 |
| P1 | [模型协议兼容性](modules/models/chat-completions.md)与[输出截断处理](modules/models/anthropic-messages.md) | 评估 Chat Completions 的 `tool_calls: null` 和缺少 `[DONE]` 的响应，区分完整结束与意外断流。评估 Anthropic 输出上限和截断后的续接。 |
| P2 | [流式传输](modules/web/harness-http.md#sse-与原生视图) | [主对话分段回看](modules/web/harness-http.md#长任务回看)和[流式合并](modules/execution/protocol-agent-registry.md)已实施。是否继续改成增量传输，留待真实负载下测量。 |
| P2 | [接口声明收敛](modules/web/client-gateway.md)、[文档整理](modules/README.md)与历史冗余清理 | 减少路由、白名单和转发层的重复声明，核对手册版本。清理旧实现和文档前查明引用及旧数据兼容需求。 |
| P2 | [SQLite](modules/infrastructure/local-sqlite.md) 与[工具账本](modules/computers/computer-operations.md)性能审查 | 分别测量事务、强制写盘和结果副本的成本，评估能合并的写入。保留撤权保护、故障恢复和资源实际退出的保证。 |
