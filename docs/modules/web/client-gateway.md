# Client Gateway 组件

[宿主与客户端模块](README.md)

`packages/app-harness/src/client/gateway.ts` 的 `createClientGatewayComponent({localInstanceId?}, directoryPicker = false)` 创建 Anybox Harness 内部 `client-gateway`，提供 `client.gateway: HarnessGateway`（handle、幂等 close）。inject `client.connections`、`app.activity` 与 `client.computer`；仅本代已取得兼容的可选目录能力时，才由 `directoryPicker: true` 加入 `host.directory-picker`。组件仅在 Anybox Harness 客户端打开时安装，拥有在途连接、上传、SSE 和下载流；常驻监听器及静态页面属于 [Client Shell](client-shell.md)。`client.connections` 是随 Harness 应用启停的私有[连接组件](client-connections.md)，`host.directory-picker` 是由受信组合声明、按实际消费者装配的共享[目录窗口](directory-picker.md)，最后消费者完成清理后才卸载；转发的通用部分（请求绑定校验、租约获取、认证与实例头、重定向与实例不匹配拒绝、双向流管道与超时）是应用私有 `packages/app-harness/src/client/connection-proxy.ts` 的 `forwardConnectionRequest`，网关还管理 Anybox Harness 的白名单、连接管理路由、本机状态、目录窗口与网页预览授权。

客户端注册声明 required `storage.sqlite@^1.0.0` 与 optional `system.directory-picker@^1.0.0`，应用运行时从冻结的 `ApplicationRuntimeContext.capabilities` 判断本代是否取得目录能力。组件从本轮 `deps` 读取所选服务；缺少、平台不支持或版本冲突时不声明目录依赖，`picker` 保持 undefined，应用内路径流程继续可用。不能因根上存在其他消费者的目录服务而越过本代能力选择，也不能在请求中临时查找另一个版本作为后备。

每个委托请求在首次异步读取之前登记 Anybox Harness Activity 租约。写入阻止关闭客户端应用，读操作可取消但等待实际退出。`createHarnessGateway` 为内部闭包工厂；`createHarnessGateway` 仅组合相同 Gateway 与 Shell 的嵌入/测试入口，没有第二套产品生命周期。

Shell 只监听 127.0.0.1 并检查精确 Host/Origin 和同源约束；通过后交给 Anybox Harness Gateway。`/api/client/v1/connections` GET/POST 查询和保存连接；`/:id/check`、`/:id/delete`、`/:id/pick` POST 执行检查、移除和本机目录窗口。`/api/client/v1/local` 返回启动器确认的本机身份与目录能力，启用本机配对时附加[连接组件](client-connections.md#请求与资源归属)提供的非秘密 status。`POST /api/client/v1/local/retry {}` 仅在受信本机配对配置启用时可用，不接受地址、身份或 token；普通 Web 返回 local-pairing-unavailable。目录窗口必须匹配受信配对已确认身份或启动器 localInstanceId，不能按 hostname 推断。

`/api/connections/:connectionId/v1/...` 只转发声明的业务路由。连接服务捕获配置代、地址、令牌、实例，网关自行生成 Authorization 与期望实例头，只转发必要 Content-Type/Length 与经过格式校验的 `X-Anybox-Product-Id`，不转发浏览器认证与代理身份头。不接受任意 URL，不跟随重定向、不重试写入，拒绝响应实例不匹配。JSON、图片、资源与 SSE 保留流背压，断开观察不取消 Run。

新会话默认值白名单只接纳 `GET` / `POST /agents/:id/session-defaults`。默认属于固定连接所指的执行设备，不在客户端 SQLite 或 sessionStorage 另存权威副本。浏览器将 settings Api 固定到正在管理的服务，独立于工作区服务。模型目录与响应保留本地 ID，Agent 选择器的作用域 ID 在进入该 Api 前转为本地 ID。聚合 Api 则对请求解包，并将响应的 agentId、modelId、fallbackModelId、effectiveModelId 包装回同一 instanceId。设备切换或连接版本变化不会把旧草稿提交到其他实例；冲突、断开或未知写入结果不会自动重试。

单元附着增加拥有者侧白名单：`GET /units/attachments`、`POST /units/attach-codes`、`POST /units/attachments/:id/revoke`，以及本机 worker 控制的 `GET` / `POST /units/local-computer/attachments` 与 `POST /units/local-computer/attachments/:id/revoke`；这些路径上游只存在于 `/api/v1/apps/agent` 下，网关对 `/units/*` 使用应用路径而不是兼容别名。单元侧 `/units/unit/*` 不经网关，远端单元直接拨出到 harness server。工具库增加精确 `GET /tools` 和 `GET` / `POST /agents/:id/tools` 白名单，不允许目录写入或任意子路径。目录与工具设置也使用同一服务的固定 Api。toolId、toolIds 和 toolSelection 内的声明是跨设备稳定工具身份，不做 instanceId 包装；Agent 和会话资源身份仍按原规则固定设备。不存在按来源标签分流模型或跨设备合并后保存配置的路径。

目录选择只增加精确的 POST `/projects/directories/browse`、`/projects/directories/create` 与 `/projects/directories/close` 白名单，路径作为 JSON 业务参数，不成为代理目标 URL。create 只转发 `{browseId,name}`，属于写请求；目标 Projects 在认证调用方已加载的当前浏览目录下创建单个子目录，不递归创建或登记项目。选择器请求携带 `X-Anybox-Expected-Instance-Id` 和 `X-Anybox-Connection-Revision`；网关获取同一连接租约后比较，匹配才访问上游。新增头只在网关消费，旧客户端未发送时仍兼容。系统目录窗口同样检查预期连接。浏览器在“添加项目”时固定服务身份与连接版本，再按选定工作电脑决定可用的目录选择方式。确认登记和新建文件夹不会跟随另一标签页的连接修改，创建未知结果也不自动重试。完整协议见[项目目录选择](../../project-directory-picker.md)。

新建入口以目标声明的 `projects.create-directory` 为准；缺少该能力时隐藏入口，原有 `projects.browse` 流程继续可用。创建代理和目标 harness server 都需要升级，能力协商不新增数据库或迁移。

Effect 停止接收请求，取消网络、上传和流读取并等待实际关闭；连接组件与 SQLite 随后清理。客户端关闭不发送 Run 取消或 harness server 关闭；目录对话框关闭会释放自己的短期浏览会话，不影响执行。失败用稳定代码区分认证、实例不匹配、配置冲突和不可达。

浏览器 `packages/app-harness/src/web/harness-client.ts` 实现固定连接的 settings Api 和多实例查询/命令/上传/资源/订阅。资源身份用 instanceId，SSE 按实例分组；dispose 只关闭本地连接资源。草稿、pending、位置与布局使用实例限定 ID；结果未知先向原实例按幂等键补查。旧状态处理由 `legacy-state.ts` 所属客户端逻辑完成，不是新组件。

测试：`tests/application-optional-capabilities.test.mjs` 验证可选目录降级、条件依赖与跨版本隔离；`tests/remote-harness-server.test.mjs`、`tests/harness-client.test.mjs`、`tests/deployment-boundaries.test.mjs`；浏览器测试宿主 `tests/helpers/remote-browser-host.mjs` 提供三个受控实例。运行 `npm run check`。

应用控制代理仅允许已知 `/products`、`/products/:id` 与 `/:id/open|stop|retry`，不提供模块列表、创建或定义写入。每个代理请求固定所属 Anybox Harness 应用及期望实例/连接 revision，业务端核验该设备的 Anybox Harness 运行目标。

图片 `<img>` 无法携带自定义请求头时，仅 GET `/sessions/:id/images/:assetId/content` 可通过 `__anyboxProductId`、`__anyboxInstanceId`、`__anyboxConnectionRevision` 三个保留查询参数携带同样绑定。网关验证完整性和与头的一致性，剥离这些参数，再生成上游产品头；其他路由拒绝这些保留参数。SSE 通过带头的流式 fetch 发起。`tests/products-api.test.mjs` 验证产品来源转发、实例/revision 冲突、查询参数剥离与白名单。

网关通过 Anybox Harness 注册提供 /api/client/v1/apps/agent 下的应用相对路由，旧连接与代理路径是目录别名。handle 等待转发管道真实退出，并响应监听器的关闭信号。上游仍使用相同白名单及兼容执行入口；应用 open/stop/retry 的响应等待上限为 120 秒，普通连接握手 15 秒、活动空闲 35 秒。断连或超时不自动重试已接受控制。

## 独立文件预览

网关持有[文件预览适配器](../../../packages/app-harness/src/client/file-preview.ts)。`GET /api/connections/:connectionId/v1/sessions/:sessionId/project-files/document?path=…` 只接受一个项目相对路径。客户端必须通过请求头提供应用、实例和连接版本。网关按[独立文件规则](../sessions/project-files.md#文件预览资源)核对路径，通过[已认证的服务端接口](harness-http.md)读取并复核响应实例、MIME 和大小。响应为禁用缓存的 JSON，只有 `contentType`、`byteLength` 和 `base64`。网关不为独立文件签发资源地址，也不把上游 `asset` 路由加入通用代理。观察者断开时，托管角色代理会把这次 GET 的取消传递到网关和上游读取。

## 网页预览

客户端通过 `POST /api/connections/:connectionId/v1/sessions/:sessionId/project-files/html` 提交项目内 HTML 入口路径。网关核对应用、连接版本和实例，通过[已认证的服务端接口](harness-http.md)读取完整入口。成功后返回 UTF-8 源码和随机预览 ID。首次导航复用同一份入口字节，后续依赖按需读取。网关最多保留 64 个授权，尚未消费的入口合计最多 32 MiB，超出时淘汰最早的授权。

页面从 `GET /api/client/v1/apps/agent/sandbox-assets/:previewId/:path` 加载，授权绑定连接、会话和入口。每次请求复查连接，拒绝重定向、响应实例或 MIME 不符及超限内容。只把[允许的资源路径](../sessions/project-files.md)发给目标，页面查询参数不参与路径解析。网关决定响应头，CSP 沙箱允许脚本，禁止同源身份、嵌套框架、表单和外部网络资源。无凭据的跨源读取仅对不透明来源开放。网关不保存页面历史或凭据副本。

切换或关闭预览时，客户端向原入口追加 `/close` 提交预览 ID，网关回收授权并等待在途读取退出。遗失的授权在 10 分钟后自动回收，之后要加载新资源可点击刷新。网关停止时清空授权、取消请求并等待退出。验证见[网页与独立文件预览测试](../../../tests/html-preview.test.mjs)。

## 用户级 Skill 代理

`/api/connections/:id/v1/skills` 按连接路由到 [Skill 管理接口](harness-http.md#用户级-skill-接口)。白名单只允许列表、详情、导入或更新、启停和删除对应的方法与路径。

## 项目目录树代理

白名单显式接纳上下文压缩的四条拥有者侧路径：`GET` / `POST /sessions/:id/nodes/:nodeId/compaction`、`POST /sessions/:id/nodes/:nodeId/compaction/cancel` 和 `GET /sessions/:id/compactions/:compactionId`。它们与其他会话路由一样固定连接版本与 instanceId，使用同样的上游别名；启动和取消是写请求，不重试。

[Inbox 接口](harness-http.md#api项目会话与-run)沿用选定连接和会话范围。网关允许 GET 与 POST `/sessions/:id/inbox`、GET `/sessions/:id/inbox/by-key/:key` 及 POST `/sessions/:id/inbox/actions`。消息和附件由执行设备持有。

回答只转发 `POST /runs/:id/questions/answer` 和旧版 `POST /runs/:id/questions/:requestId/answer`，复用固定连接的请求绑定。新接口把操作编号放在 JSON 请求体里。旧路径段解码后不能是点段，不能含斜杠、反斜杠或 NUL。同一路径的 GET 和更深的子路径不转发。见[回答接口](harness-http.md#api项目会话与-run)和[路径测试](../../../tests/user-questions.test.mjs)。

白名单显式接纳会话文件树的 `tree/open`、`tree/page` 和 `tree/close` POST 路径，复用固定连接版本与 instanceId 的请求绑定。游标 ID 不决定设备，不跨连接或应用重试；取消网络观察仍等待实际退出。浏览器按活动 thread 读取所属项目，不受设置中所选设备影响。详情见[三栏工作区](../../harness-three-column-workspace.md)。

## 独立 Computer 管理

客户端 `/api/client/v1/apps/agent/computer` 路由直接消费 [Client Computer](client-computer.md)，提供状态、显式启动、附着、权限修改与撤销。它不获取远端连接租约，不转发到任何 harness server；新路由不属于远端代理白名单。写入同样登记 Activity，断开只取消本地观察，worker 已接纳的操作继续完成。旧 `/units/local-computer/attachments` 白名单保留给已有 API 调用方，新界面不再使用。
