# Client Connections 组件

[宿主与客户端模块](README.md)

`packages/app-harness/src/client/connections.ts` 的 `createConnectionsComponent(options)` 创建 Harness 私有 `client-connections`，提供稳定服务 `client.connections`，inject 同一客户端根的 `local-storage`。组件由 Harness 客户端 runtime 在打开应用时安装，停止时取消并等待自己的网络、配对及凭据操作；不由 distribution 常驻安装，不供其他应用使用。同目录 `connection-proxy.ts` 是本应用自己的转发实现。默认凭据 namespace 为 `anybox.client.agent`，自定义 namespace 追加 `.agent`；旧 namespace 只用于读取迁入。

连接、管理 API 与界面均由 Anybox Harness 自己提供。应用停止时释放组件资源，但保留已保存连接与凭据。Personal Agent 的连接、凭据和管理界面独立。通用外壳不管理本地或远程目标。

在“设置 → 这台电脑 → 客户端”打开“Agent 服务连接”。列表显示客户端保存的全部服务，“工作区使用中”与 Agent 运行状态分别标记。可逐条检查连接、管理访问令牌或通过网关显式启停目标宿主的 Agent。连接组件只拥有连接和凭据。管理客户端电脑的 worker 见[本机工具服务](client-computer.md)。

尚无连接时直接显示添加表单。已有连接时点击“添加连接”或“编辑”打开表单，取消会丢弃本次输入并返回列表。新增连接需提供访问令牌，编辑同一地址时留空可沿用原令牌，改地址必须重新提供令牌。保存后刷新连接列表和[设置入口](web-frontend.md#anybox-harness-设置)，保留已有工作区选择。关闭设置或按 Esc 会清空未保存的访问令牌与已发行令牌的临时展示，保留名称和地址草稿。收起令牌区域也会清除临时展示。

## 工作区服务

有多个连接或需要重新选择时，项目侧栏顶部显示“工作区服务”。工作区优先使用路由的 `host`，其次读取当前标签页的 `anybox.client.selected`。仅在没有选择记录且只有一个连接时自动选中。移除连接需在对应连接下确认。移除工作区正在使用的连接时，界面提示影响，移除后清除路由目标并记录空选择。刷新页面后仍需显式重选。移除其他连接或服务暂时离线均保留原选择。

显式切换工作区服务时先固定新路由，再重建本应用界面。旧页面退出时不能覆盖新选择。查看项目、会话或其他服务的设置不改变工作区选择，已有会话请求继续按自身 instanceId 路由。

## 请求与资源归属

关闭设置时清除附着码输入与临时展示，本机权限和接入表单的非秘密草稿可继续编辑。释放面板时等待已提交的写入退出，迟到的响应不能重新显示附着码或覆盖新面板。相关行为见[本机工具服务](client-computer.md)和[工作电脑](../computers/environments.md#接入电脑)。

Anybox Harness 的系统目录窗口同时要求所选执行环境为本机、连接确认为本机且执行端声明 `projects.local-directories`；浏览器与 Harness 网关均核对这一能力。本机与多个远端 Computer 同时存在，项目对话框中的远端环境只提供手工绝对路径登记。本机环境缺少系统窗口能力时使用目录浏览或手工路径；缺少环境列表的旧执行端须升级。

侧栏项目与会话树仅包含工作区服务所对应 instanceId 的项目，位于顶部操作栏下方。项目折叠状态按完整项目 ID 保存在当前标签页的边栏偏好中，刷新网页、设备切换和工作区恢复时保留；恢复选中项目不自动展开，项目行直接从项目名称开始，不显示装饰性文件夹图标或独立折叠箭头；点击项目行选中该项目并切换其会话展开状态，新建会话则展开对应项目。项目行右侧按钮在该项目中新建会话，空工作区“新建会话”使用该设备的侧栏选中项目；原选择属于另一设备时重新选择当前设备的项目，无项目或所选项目不可用时禁用，不沿用隐藏设备的项目。所选设备离线或未启动时，不展示其他设备项目；所属设备的不可用占位项目可以保留，已有跨设备会话面板仍保留。工作区继续保存全量项目资源，供已打开面板的标题、模型与附件归属及跨设备全局归档查询使用，侧栏筛选不改变既有 Session 的设备。

组件拥有 `agent-client-connections` v2 的私有连接表、凭据意图日志和单条本机归属记录，以及独立 system-keyring-store 句柄。公开 list/save/check/remove 不返回 token 或 credentialRef；只有受信网关 acquire 获得本次固定的配置版本与 token。连接包含本机 ID、名称、地址、固定 instanceId、revision；编辑使用 expectedRevision。相同 instanceId 不重复登记。

远端连接的令牌保存在系统凭据库，记录只含引用。启动器提供的本机连接没有 `credentialRef`：它的令牌由启动器每代签发，只保存在本代组件内存中，不写入系统凭据库、SQLite 或文件，表结构与迁移版本不变。

安装包在正式运行时从 `context.services.agent` 取得同应用的 [配对句柄](../package-management/activation.md#应用命名的按需服务)。兼容的桌面组合与 `web:local` 通过 `DesktopLocalPairingOptions` 接入。组件开始时异步查询 `getLocal(signal)`，不阻塞初始化。没有已启动的服务时返回 `enabled: true, state: disabled`，不启动服务或发行凭据。可选 `start(signal)` 只通过显式重试调用。`issue` 和 `reconcile` 走受信控制面。

`GET /local` 的 `status` 与 `POST /local/retry` 的返回值共用 `localStatus()` 的非秘密字段。`canStart` 表示启动器是否提供 `start` 回调。启用配对但暂时没有本机 `instanceId` 时，组件会核对本机归属记录与现存连接的 ID 和实例。匹配时返回 `ownedConnectionId`，仅用于避免在远程分组重复列出本机。删除连接后清除此提示。历史归属不证明服务在线，不能用于认证或开放系统目录窗口。客户端不会根据名称、回环地址或连接顺序推断本机身份。

`web:local` 在同一进程及根内通过私有回调获取本机描述、发行及 reconcile，请求始终到达该组合实际创建的执行端，不新增公开 HTTP 配对端口。Harness 的 managed owner 仍是 `anybox.web.local`，Personal Agent 使用独立 owner，彼此不撤销凭据。该入口不提供 `start` 回调；打开客户端应用只建立连接，不自动打开后台 Agent。完整 token 只在私有调用和本代连接组件内存中流转，不进入系统 Vault、SQLite、环境变量、日志或浏览器。启动期收到关闭请求会被记住，工厂结束后由唯一根清理并等待退出。

首次使用时的选择见[界面流程](web-frontend.md#首次使用-anybox-harness)。设置中的“启动本机服务”也会调用 `POST /local/retry`，未保存表单会阻止操作。状态轮询、打开客户端和选择远端都不请求启动。受管服务的启动回执不代表 Agent 已打开。安装版在连接状态检查和每次使用内存令牌前比对 generation、实例和地址。服务消失、换代或回环端口复用时丢弃旧令牌，等待显式重新配对。

本机信任来自把客户端与执行端组合在一起的启动器，不来自保存的秘密。每代组件首次配对先 reconcile 撤销本 owner 以前各代的令牌，再发行一枚新令牌，校验实例后只放入内存，最后 reconcile 保留它；同一代内的重试优先复用仍有效的内存令牌，仅明确认证失败或非 managed token 才发行替代。本机配对全程不读取或写入系统凭据库，凭据库锁定、缺失或无法弹出解锁窗口都不影响本机连接，用户不需要任何配置。

首次自动保存与本机 connectionId/instanceId 归属同事务提交。已有本机连接保留 ID 和名称，仅端口变化时保存新地址；地址和名称未变时不增加 revision，更换内存令牌本身不改变记录。执行库身份变化拒绝静默替换。保存失败的新 token 由受信回收或下一次配对撤销，远端连接继续可用；自动配对不启动 Agent。

兼容与边界：旧版本保存在凭据库的本机令牌不再读取，首次配对时原记录沿用 ID、名称、归属和 revision，去掉凭据引用并登记清理意图，旧令牌由 reconcile 撤销；按 instanceId 匹配到的用户自建连接同样被接管。用户在本机连接上显式填写令牌时，该令牌按远端规则保存并立即生效，下一次配对重新接管并清理它。没有启动器配对的入口（独立 `client`/`web`）仍会列出遗留的本机连接，但它不持有凭据，使用时返回 `connection-unavailable`；要连接单独启动的同一执行端，须编辑该连接并填写令牌。移除本机连接只删除记录与内存令牌。连接管理展示 pending/失败状态，提供显式重试，成功后只刷新本应用。桌面配对启用且界面活动时，pending 每 500 毫秒、其他状态每 5 秒读取非秘密状态，以观察明确重启后的连接版本；已有未保存表单或工作区不能离开时推迟重建。停用或释放界面停止计时器，状态读取不触发配对或重启。

只允许 HTTPS 或显式 127.0.0.1 / ::1 HTTP，拒绝 URL 用户信息、query、fragment。配对调用认证后的实例信息接口，禁止重定向、限制响应大小与 15 秒超时，核对 API 版本；改地址须匹配原 instanceId。网络检查不占用串行配置/凭据队列，提交时重新检查版本，离线设备不阻塞其他设备读取。

项目选择从打开到登记固定 connectionId、instanceId 和 revision；网关获取租约后检查浏览器预期版本，配置变化要求重新打开选择器，不改向另一地址提交。能力 projects.browse 是 API v1 的可选扩展，缺少时使用应用内手动路径兼容；认证或连接失败不按旧版降级。

远端连接写入新令牌先事务记录 intent，再等待原生系统凭据写入，再事务替换引用并登记旧条目清理。失败保留原连接，未清理 intent 下次编辑/启动重试。凭据不可用返回固定错误，元数据仍可查询；不使用明文或 SQLite 后备。本机连接不经过这一流程。移除仅删除连接及其凭据引用，不调用目标 Run 或进程控制。

Effect 停止准入、取消握手和本代私有配对操作、等待全部已接受操作与 native keyring 实际完成，清空本代内存令牌，然后关闭凭据句柄；数据库由其提供方随后关闭。请求可通过 AbortSignal 提前退出网络检查。组件初始化后立即返回。配对回调收到取消信号仍必须等待自身实际退出，不缓存跨代组件引用。

测试：应用包内 `packages/app-harness/tests/client-connections.test.mjs` 覆盖独立持久化、凭据引用与绑定契约；`tests/remote-harness-server.test.mjs` 的失败写入、重启、身份变化、凭据不可用和元数据无秘密；`tests/desktop-local-pairing.test.mjs` 覆盖自动配对、每代签发且不写凭据库、端口修订、凭据库不可用时本机仍就绪、旧格式本机记录接管、managed orphan 回收、身份变化、并发重试及取消实际退出；`tests/web-local-pairing.test.mjs` 使用真实组合子进程与内存 Vault 验证本机自动配对全程零次凭据库访问、重启保留连接身份、应用隔离、凭据库不可用时仅远端连接保存失败，以及启动期和远端凭据写入期关闭等待；`tests/desktop-local-pairing-ui.test.mjs` 验证配对就绪、版本变化、未保存表单保护与独立 Web 停用配对轮询。真实平台测试由 `ANYBOX_DEPLOYMENT_TESTS=1` 门控，跳过不代表验收通过。根验证 `npm run check`。

旧共享记录及凭据的单次、只读迁入规则见[应用客户端业务独立归属](../../application-client-isolation.md)；旧表与 namespace 不再写入，删除本应用连接不会破坏另一应用尚未完成的迁入。

[发行迁移](../../unified-application-host-migration.md)只通过对应应用的 `readLocalInstanceBinding` 读取已有本机归属，不创建连接、不获取令牌。旧记录与旧凭据由原有应用组件在实际装配时按规定处理。

### 共享终端受管服务

默认组合可[显式启用共享模式](../../cli.md#受管本机服务)。[客户端入口](../../../packages/distribution/src/entrypoints/client-main.ts)选择独立客户端数据库并注入 `managedLocalPairing`，仍由本组件管理本机连接。被动查询不启动执行端，显式启动调用私有控制端口。配对绑定当前服务代次，凭据保留在内存中。切换模式不会重写桌面私有实例的连接记录。[跨客户端测试](../../../packages/distribution/tests/cli-pairing.test.mjs)验证同一会话和独立关闭。
