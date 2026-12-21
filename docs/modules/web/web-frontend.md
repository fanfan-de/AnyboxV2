# Application HTTP 监听组件

[宿主模块](README.md) · [harness server 业务适配器](harness-http.md)

`packages/host/src/component.ts` 的 `createApplicationApiComponent(root,catalog,port,{authenticated,host})` 创建 `host-application-api`，提供 `host.http: ApplicationHttpServer`（url、幂等 close）。注入 app.products、app.activity，以及认证模式的 host.access。它不导入 Anybox Harness/Models 类型，应用失败或缺依赖时仍提供目录和控制。

此监听器服务于 Anybox 的管理与承载。应用自己的独立入口不导入这套实现：Harness 的 [独立监听组件](harness-listener.md) 由应用持有，复用自己的业务适配器。D0a.1 不提取公共 HTTP 或认证模块，见[独立业务服务](../../application-standalone-services.md)。

内部 `startApplicationHttpServer` 是客户端和执行端共用的监听器实现。执行端使用 `/api/v1`；客户端 Shell 使用 `/api/client/v1`。组件持有监听 socket、请求集合、监听器生命周期信号及撤销订阅。注册目录拥有精确静态地址与业务前缀；静态文件只从映射读取，不遍历任意路径。

生产执行端认证 Bearer 和 instanceId；应用可在注册目录的 `http.selfAuthenticated` 声明相对前缀（Anybox Harness 为 `/units/unit`），这些路径只在 `/api/v1/apps/:appId` 下可达、没有旧别名，监听器不要求设备令牌，以 `principal: 'unit'` 交给应用自行认证，设备令牌在其上不被接受，`X-Anybox-Instance-Id` 仍随响应返回。无认证客户端校验 Host、Origin 和 Sec-Fetch-Site。设置 CSP/no-store。产品控制保持既有接口，已接受控制不因断连取消。业务归属由目录路由固定，身份头仅能与归属一致。授权、Activity 登记、根上当前适配器捕获均在首次异步业务工作前完成。

桌面客户端额外配置私有 `transportSecret` 时，监听器先以常量时间摘要比较校验 `X-Anybox-Desktop-Transport`，再执行原 Host/Origin 及目录规则。校验覆盖静态资源和全部 API，不能以回环地址替代桥接授权；凭证由桌面受信进程在转发时添加，页面脚本不持有它。执行端访问令牌与此传输凭证的职责和归属独立，普通 Web 监听行为不变。

ApplicationHttpContext 提供 appId、actorId、signal 和 retainUntil。handle Promise 代表请求/流实际退出；finally 等待 retainUntil 保留操作退出后释放租约和 HTTP 任务。监听器关闭会等待这些已受理任务，宿主必须与根资源取消同时排空。GET 是可取消观察，写入默认为阻塞活动。资源或 SSE 应响应 signal 并等待实际退出。接口说明见 `packages/application-api/src/node.ts`，目录校验位于 host 的 `applications/registration.ts`。

close 同步停止 HTTP 准入、发送关闭信号并取消未完成请求体，等待已接受处理完成和 socket 释放；已接受普通写入可完成响应。令牌撤销关闭其活动响应。应用业务取消、DTO 和通知属于应用适配器。Effect 调用同一 close 并报告故障；宿主聚合 HTTP 与 Nya 清理错误。

通用客户端与执行宿主的 `prepareClose()` 同步开始监听器关闭，同时停止产品控制和应用运行时准入；它等待控制与装配退出，保留组件与存储直到宿主 `close()` 卸载整根。HTTP 排空还等待 `retainUntil()` 保留操作及租约实际退出，因此只在 `close()` 中与 Nya 根清理一起等待，避免 Run 需要根清理取消而 HTTP 先等待 Run 的死锁。执行端的 `closing` 从准备阶段开始即为 true，Run 准备同步关闭；已接纳运行的取消与实际退出仍由后续根清理负责。两个方法均幂等，准备失败不跳过后续资源清理。

宿主 shell 在普通关闭、首次 setActive 失败和挂载中关闭时都等待界面 dispose 实际结束，成功前保留 mounted；失败保留同一清理 Promise 与句柄，禁止重挂载和后台控制，并继续参与 canClose、beforeunload 及版本生效检查。页面 SSE 断线只冻结交互，不注销仍存活的界面；重连、ACK 和显式退出均绑定当前 document 的内存登记凭据，全部界面清理成功后才发送 keepalive 退出证明。受控 reload 等退出确认后重载；强制关页中断清理则保留退出未知，不能凭新页面或超时自动清除。协议、恢复边界与回归入口见[页面生命周期协调](../package-management/activation.md#全部页面的关闭保护)及 `tests/application-shell.test.mjs`。

## Anybox Harness 设置

点击 Anybox Harness 工作区侧栏底部的“设置”。所选 Agent 服务正在运行时，默认打开该服务的“会话设置”。当前服务不可用或尚未选择时，默认打开“客户端 → Agent 服务连接”。

设置侧栏从上到下列出客户端、Agent 服务和工作电脑。点击模块名称后，侧栏只展开该模块的分类，右侧显示当前分类的内容。本次打开设置期间，切回同一个模块会回到上次查看的分类。窄屏下点击左上角“设置”可展开导航，点击分类后返回内容。要切换服务或查看另一台电脑，使用对应模块名称下方的选择器。

| 模块 | 点击后可用的设置 |
| --- | --- |
| 客户端 | 当前客户端固定。即使没有连接服务，也可管理[Agent 服务连接](client-connections.md)和[本机工具服务](client-computer.md)。 |
| Agent 服务 | 展开“会话设置”“模型管理”“Agent 工具”“Prompt 管理”“[Skill 管理](../skills/skills.md)”和“电脑接入与工具来源”。这些设置归当前服务所有。 |
| 工作电脑 | 连接 Agent 服务后，可选取该服务已批准的电脑，查看连接状态、目录授权和工具能力。选择另一台电脑只会切换详情，点击“设为默认”才会更改[新项目预选的工作电脑](../computers/environments.md#默认工作电脑)。 |

所选 Agent 服务决定侧栏项目列表、新项目归属和可查看的电脑。服务未连接、离线或尚未启动时，界面引导用户前往“客户端 → Agent 服务连接”，隐藏不可用的服务设置。选择服务不会自动启动它或改用其他服务。

切换服务前会检查已挂载的表单，包括隐藏的分类。未保存的修改或进行中的设置操作会阻止切换，表单保留输入。允许切换后，等待旧界面和已提交的写入退出，再恢复设置弹窗。

设置侧栏底部的“已归档会话”是独立入口，支持跨服务、跨项目查看与恢复。

[Skill 管理和选择器](../../../packages/app-harness/src/web/skills-client.ts)分别使用设置选中的服务和会话所在的连接。未保存编辑或正在提交会阻止服务切换。消息开头输入 `/` 打开选择器，方向键选择，Enter 或 Tab 插入，Esc 关闭。它使用普通草稿文本，命令匹配见 [Run 准入](../execution/run.md#用户级-skill)。分支切换和面板卸载时清除旧候选并取消读取。内置 [Skill 工具](../execution/run-runtime.md#用户级-skill)在轨迹中显示目标名称或失败原因，同名环境工具沿用原展示逻辑。[前端测试](../../../tests/harness-skills-web.test.mjs)覆盖编辑、冲突、操作退出和选择器。

## 项目与会话工作区

Composer 模型列表支持单击切换当前会话、双击同时设为该执行设备与 Agent 的新会话默认模型，不增加独立按钮。单击后保留列表以接收双击，点击外部或 Escape 收起；键盘方向键导航，Enter 选择，Shift+Enter 同时设为默认。打开列表读取当前默认值并显示“默认”标记；双击等待当前会话选模确认后，读取最新默认修订并只提交一次 CAS 写入，失败、冲突或未知结果均不自动重试。沿用 Models 可用性与 Session 协议限制、设备作用域和既有请求清理；内部 `model-picker.ts` 持有可撤销监听与 top layer 列表，面板隐藏、切到轨迹或销毁时关闭，不新增 Nya 组件。

项目会话列表与已归档列表使用 Session 返回的 `title`，无需打开会话或加载对话历史。标题由 Session 从首次已接受输入派生；打开不同分支、关闭面板或刷新页面不改变名称。空会话继续显示短 ID；新会话首次发送后，面板读取 Session 时同步更新列表标题，不再从当前路径或临时 Run 列表缓存名称。

[项目目录对话框](../../project-directory-picker.md)允许为本次创建改选工作电脑。切换电脑时取消并等待旧目录操作退出，失败不改投其他电脑。工作区清理时，设置面板清除一次性秘密并等待已提交写入，旧面板结束清理不能删除替代面板的 DOM。

工作区设置的“Agent 工具”按接入电脑展示[工具授权与偏好](../tools/execution-environments.md)。每台电脑可沿用默认、单独选择或清空，目录中消失的旧选择标记为不可用。下方的 Computer 默认工具偏好按[内置目录](../tools/README.md#工具选择和历史)中的调用名展示，支持单项复选、按调用名、ID 或描述搜索，以及按功能分类筛选。缺少的依赖显示为待补选工具。保存与重新加载都固定设备与 Agent，CAS 冲突保留草稿，未保存或正在保存时参与 canLeave 检查。`tools-client.ts` 属于现有 Web 生命周期，不新增 Nya 组件或数据库。关闭组件取消目录/配置读，等待已提交设置写入。会话创建时固定工具快照，修改 Agent 不变更已打开会话。Composer 上方直接输入消息，底部左侧选择模型，底部右侧提供附件与发送控件，窄面板允许底部控件换行。

内置工具的新调用名和旧会话的原调用名共用轨迹与协议工具卡。多工作区按事件中保存的别名和工具 ID 还原原调用名。两个应用从[内置契约生成工具身份表](../../../scripts/build-computer-tool-identities.mjs)，对带环境绑定的进程和文件工具同时核对环境、调用名、工具 ID 和授权版本，避免把同名自定义工具返回的业务字段当作进程状态。只有缺少绑定的旧记录按名称识别。

卡片通过真实观察显示命令、进程 ID/退出码/信号、输出、文件内容、实际文件变更、未完成项和搜索结果，原始参数/结果保留为可展开的字面 JSON。工具读取的图片使用本会话保留引用生成已有认证资源 URL，显示可打开原图的缩略图；不从工具提供的任意 URL 加载图片。含旧版计划工具的 Run 轨迹组展示最后一份已提交计划或 todo 完整列表；只有 tool-observed 更新列表，空列表明确清空，尚未执行的请求不成为计划事实。Run 关闭的通用操作事件只公开进程退出字段，按 process session ID 补充 `exec_command`、`write_stdin` 及其历史调用卡的最终输出与状态，包括取消时实际终止事实。cleanup-failed 仍保留已有结果、部分文件变更及图片引用。工具事实继续按模型 exchange、requestId 与出现位置隔离；未知工具请求不从任意字段猜测执行动作。测试入口为 `tests/tools-client.test.mjs`、`tests/agent-tools.test.mjs` 和工具轨迹/摘要测试。

会话顶部“分支”提供覆盖式总览，线性对话保留当前祖先路径，轮次旁可切换同父成功分支。内部 `conversation-tree.ts` 只从已查询的成功结果关系与真实节点派生展示索引，`conversation-tree-view.ts` 持有各面板独立的折叠、滚动、焦点及可撤销 DOM 监听，不新增 Nya 组件、HTTP 或持久资源。进行中 Run 以独立状态行进入轨迹；旧历史不补造关系，归档与旧会话仍只读。关闭面板清理监听，隐藏面板不进行零尺寸布局写入。规则和验收入口见[对话树](../../session-conversation-tree.md#查询与-web)。

Anybox Harness 对话与轨迹明细共同挂载四协议各自的展示 v2 内容组件。共享容器管理 exchange 顺序、稳定 mount/update/dispose 以及输入；Markdown、引用、折叠和工具事实为基础 UI，不建立通用原生内容类型或新增 Nya 组件。推理摘要/思考内容/推理内容默认折叠，标题显示生成状态；推理、工具与工具组共用折叠箭头、固定图标槽和标题行样式，左侧对齐，推理竖线仅显示在展开正文中。各面板独立保留手动展开、焦点、滚动及轨迹选中行，刷新后恢复默认。轨迹列表只使用派生摘要和搜索文本，每个模型调用仍只有一个真实计时行。

对话使用 `presentation:'compact'`，推理、工具与工具组的折叠标题行高 28px、上下外边距 2px，保留字号与展开正文、最终回复的阅读间距。Chat Completions 的空白正文块保留挂载身份与原生记录，但隐藏整个显示块，避免正文外边距撑开过程行；流式更新为非空文字时原地恢复显示。工具摘要行呈现名称、动作、真实状态及有效耗时；异常增加一行事实原因。工具摘要纯函数位于 `tool-call-view.ts`，已知命令、状态和补丁变更以持久执行事实为准，无事实只解析完整已知参数；待同步、缺失和读取失败明确区分，不推断执行成功。`protocols/primitives.ts` 持有稳定摘要按钮、原地详情与默认收起的原始参数；详情单一滚动区最多 320px，复制原文并保留截断提示。事实、流式帧和终态同步不重建按钮或丢失焦点、展开与详情滚动。

`protocols/view.ts` 只根据挂载对象的本地工具展示标记排列同一 exchange 内相邻工具，两个及以上显示稳定折叠组；文本、思考、拒绝、服务端工具及截断提示打断分组。组收起仍显示需关注数量和首个异常原因，不累加耗时。单工具增长为组时保留已展开详情或组内焦点，之后尊重用户选择。服务端工具的独立摘要由协议模块解释，不加入本地分组。轨迹模型明细采用 `presentation:'detail'`（默认），工具行打开完整详情。对话和轨迹的交互选择按面板独立保留至关闭；折叠及复制监听随 block、exchange 或面板 `dispose()` 撤销。HTTP、SSE、持久协议和 Nya 生命周期合约保持不变。

协议工具卡仅由请求层展示一处“原始参数”，优先展示和复制模型请求的原始 JSON 字符串；请求展示不完整且已有库工具执行事实时，使用执行记录中的参数并明确标注来源。嵌入的执行详情省略参数披露项，继续展示原始结果与实际执行事实。独立轨迹工具详情仍展示执行记录中的参数，避免去重后失去入口。

事件读取已完成但活动 Run 尚未取得匹配工具事实时，摘要仍为中性的“执行事实待同步”；终态且事件已读取才把缺失事实列为需关注。读取失败独立提示。请求内容和持久结果切换时，先把将被隐藏的复制按钮焦点移到稳定详情区域，保留用户展开和阅读位置。

原生对话与轨迹明细只展示受 48KiB 预算约束的 v2 投影及截断提示，缺少投影时显示读取或不可用状态，不以保存的聚合回复降级；完整聚合文本只参与轨迹摘要与搜索，旧 dialogue-v1 的只读文本展示继续保留。

Agent 用 [`ask_user`](../execution/run.md#向用户提问) 提问时，Composer 上方显示问题和建议选项。点击选项，或在输入框输入后发送，都会作为回答提交到 `/runs/:id/questions/:requestId/answer`。这时发送不会新建 Run，草稿里的图片和文件保留，回答失败时文字也保留。待回答的提问从进行中 Run 的 `tool-started` 事件推出（[纯函数](../../../packages/app-harness/src/web/user-questions.ts)），只认没有环境绑定的内置调用。提交 Run 时，只有所属服务声明了 `user-questions.v1`，页面才带上 `questions: true`。页面在打开会话时预先读取能力，提交时不等待这次查询。能力按连接缓存；不支持或读取失败时，每次提交后会重新检查，结果从下一条消息起生效。行为入口为 `tests/session-client.test.mjs`、`tests/session-view.test.mjs` 与 `tests/user-questions.test.mjs`。

Composer 模型选择旁的上下文用量环显示所关注 Run 最新请求的用量，达到 75% 或 90% 分别提示接近或达到高占用。首包实测返回前可展示运行中的输入估算。同父并发且尚未选定 Run 时显示用量未知。有限额和完整实测才显示占用百分比，旧快照仅借用相同定义版本的公开限制。上下文轨迹对有效 JSON 缩进展示，保留原记号。模型调用详情显示各自的缓存命中和未命中 token。弹层使用原生 top layer，隐藏应用、切换轨迹和 dispose 时关闭并清理监听。弹层在查看成功节点且会话可写时提供“压缩上下文”及其进行中、完成和失败状态；`context-usage.ts` 的 `contextCompactionAction()` 是决定这一段内容的纯函数，动作由会话控制器的 `compactContext()` / `cancelCompaction()` 发出。对话中从摘要开始的轮次上方有可展开的“此前内容已压缩为摘要”标记，轨迹中该 Run 多一条“上下文摘要”明细；摘要正文由控制器按需读取，每条一次。交互与状态见 [Web 客户端设计](../../web-client-design.md#上下文压缩)；[会话面板测试](../../../tests/session-view.test.mjs)和[压缩客户端测试](../../../tests/context-compaction-client.test.mjs)覆盖弹层动作、标记、提交等待与拒绝提示、提示校验及旧执行设备的降级，[隔离浏览器验收宿主](../../../tests/helpers/context-compaction-browser-host.mjs)用四种协议的样本供常规、320px 和四分屏下检查。

`ProtocolViewExchange.usage` 为展示 v2 的可选白名单数字，仅接纳安全非负整数，缺省仍兼容旧视图。四协议由自己的原生字段投影，Anthropic 输入包含缓存读取与创建，其他协议缓存属于已有输入子集不重复相加；实时流保留当前 exchange 的累积统计，终态从耐久原生记录重新派生，不跨请求求和。测试入口为 `tests/context-usage-projection.test.mjs`、`tests/context-usage.test.mjs` 与 `tests/session-view.test.mjs`。

客户端、执行设备和 Web 静态资源同步升级到展示 v2，旧或未知展示格式明确显示不兼容；旧原生记录 v1/v2 和旧绑定版本仍在服务端重新投影，不增加数据库迁移。旧 dialogue-v1 继续只读。

协议展示的行为入口为 `tests/tool-call-view.test.mjs`、`tests/protocol-web-modules.test.mjs`、`tests/session-view.test.mjs` 与 `packages/app-harness/tests/trajectory.test.mjs`。运行 `node tests/helpers/native-view-browser-host.mjs` 可启动隔离浏览器验收宿主，使用内存样本复验四协议内容、1→2→3 工具增长和终态更新、长输出/失败/部分补丁、默认紧凑与详细模式以及约 320px/四分屏布局；不访问真实模型、凭据或工作区数据库。

验证：tests/desktop-host-boundaries.test.mjs、tests/products-api.test.mjs、tests/application-host.test.mjs、tests/remote-harness-server.test.mjs、tests/deployment-boundaries.test.mjs；npm run check。
