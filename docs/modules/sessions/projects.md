# Projects 组件

[返回项目与会话模块](README.md) · [返回组件文档](../README.md)

Projects 为执行设备目录建立稳定项目身份，查询目录当前是否仍可用，并提供项目选择所需的有界目录浏览与单层子目录创建。浏览和创建协议、DTO 及客户端流程见[项目目录选择](../../project-directory-picker.md)。它不持有会话、Run、模型或文件系统沙箱；项目路径只是工具运行的相对路径基准。

## 实现与装配

- 源码：[Projects 组件](../../../packages/app-harness/src/core/project/component.ts)、[RuntimeInputs](../../../packages/app-harness/src/core/contracts.ts)。
- 工厂：`createProjectComponent(inputs, options?)`；组件名：`harness-projects`；配置类型：`void`。
- `options.directoryHome` 来自 `HarnessServerCoreOptions.projectDirectoryHome`。[已安装应用和静态组合](../../../packages/app-harness/src/registration.ts)在创建执行端运行时才读取系统用户主目录，安装准备阶段不读取。[独立服务](../../../packages/app-harness/src/server.ts)沿用相同默认值。显式传入的主目录优先。直接嵌入底层运行时且未配置主目录时，仍可登记绝对路径。
- `options.initialProjects` 接收受信宿主预登记路径；每次依赖就绪后的激活先幂等登记，再提供服务，因此首次启用 Agent 或从 PENDING 恢复均会处理宿主配置。路径无效会使该次组件启动失败，先前成功登记的项目仍保留，显式重试继续幂等登记。
- `inputs.now()` 和 `inputs.newId()` 由组合根注入，默认时间与 ID 生成不写死在领域动作里。
- 注入 [本地存储](../infrastructure/local-sqlite.md) 的 `local-storage`；提供 `harness.projects: ProjectPort`。远端查询经组合根传入的 `computerQuery` 按调用解析当前 [Worker 路由](../computers/worker-router.md)，避免与 worker 根工具的 Projects 依赖形成循环。
- 新项目未显式指定 `computerAttachmentId` 时始终绑定 `local:computer`，即 harness server 所在设备；本机与多个远端执行环境并存，不提供全局默认远端配置。既有项目与 Run 的绑定不变。
- `localDirectorySelectionSupported` 表示本机环境允许受信目录选择；浏览和创建能力仍由本机目录提供方决定。Web 在选中本机环境时使用这些能力，选中远端时只提交该环境的绝对路径，不把本机浏览结果登记为远端目录。
- `apply` 等待 `migrate('projects', migrations)` 后注册服务；当前迁移版本为 3。

## 数据与接口

`Project` 包含 `id`、规范化 `path`、`name`、`createdAt`、`available` 与 `computerAttachmentId`。前四项和绑定是持久事实；available 在读取时计算，不持久缓存目录存活状态：绑定 `local:computer` 的项目在本机 stat，绑定远端附着的项目经组合根提供的 `computerQuery` 入口（当前 `computer.worker` 的 `stat` 查询）由单元回答；单元离线时项目不可用，Run 与会话准入随之拒绝，不等待单元回来。路径是所绑定单元上的绝对路径（pinned-local），只对该单元有意义。名称初始为规范路径 basename，没有项目改名、改绑或删除接口。

| 方法 | 输入和结果 |
| --- | --- |
| `openProject(path, { computerAttachmentId? })` | 只接受非空绝对目录路径。本机绑定 realpath 并确认目录；远端绑定由单元的 `stat` 查询在其附着上限内解析规范路径并确认目录，不可达、越界或非目录都返回 `project-unavailable`。按 (规范路径, 绑定) 去重，返回 available=true 的项目 |
| `listProjects()` | 按 createdAt、id 排序返回所有项目，并并行检查每个目录当前可用性 |
| `getProject(id)` | 不存在返回 undefined；存在则重新检查目录 |
| `getIn(reader,id)` | 受信同步事务参与接口，仅返回稳定项目元数据，available=false；不检查目录、不激活计算资源 |
| `requireAvailable(id)` | 不存在抛 unknown project；不可用抛 `ProjectUnavailableError`，code 为 project-unavailable |

### 项目工作区成员

`GET /api/v1/projects/:id/workspaces` 返回 `revision` 和 `workspaces`。每个成员含 `id`、`projectId`、`name`、`primary`、`computerAttachmentId`、规范 `path` 和稳定的绑定 `revision`。列表只读配置；实时连通性由 `/computer-environments` 提供。项目列表另有 `workspaceCount`。Projects v3 将原项目 ID、原电脑和原路径保留为主成员，旧远端项目继续指向原远端。

在同一地址 POST `requestId`、`expectedRevision`、`computerAttachmentId`、`path` 和 `name` 可添加成员。远程目录先经目标 Computer 检查，提交时在同一事务中核对项目配置修订和已批准附着的代次。当前每个项目的每个附着只可存在一个有效成员。`POST …/workspaces/:memberId/rename` 另传 `name`；`POST …/workspaces/:memberId/remove` 退役附加成员。操作都以原 `requestId` 与相同输入查询或重试，相同请求返回当时提交的完整快照；复用 ID 却改变输入返回 `project-workspace-request-conflict`。修订过期需重新读取，主成员不可移除。

`selectWorkspacesIn` 在 Session 的事务中按预期修订选择成员并纳入主成员，单次选择最多包含 32 个工作区。`resolveWorkspacesIn` 核对既有绑定身份与版本。改名只提高项目配置修订，旧引用继续使用原目录。Run 受理时通过 `retainWorkspacesIn` 保存附加成员的使用，终结时通过 `releaseWorkspacesIn` 释放；已被保留的成员返回 `project-workspace-in-use`。退役后的记录和先前的使用回执仍可供读取，重新加入会得到新成员 ID。工作区配置表、编辑回执和 Run 使用记录均由 Projects 拥有。[成员实现](../../../packages/app-harness/src/core/project/members.ts) · [迁移及并发测试](../../../tests/project-workspaces.test.mjs)

浏览服务还提供 `directoryBrowsingSupported`、`openDirectoryBrowse(owner,input,signal?)`、`readDirectoryPage(owner,browseId,page,signal?)` 与 `closeDirectoryBrowse(owner,browseId)`。`directoryCreationSupported` 声明子目录创建能力，`createDirectory(owner,browseId,name,signal?)` 在同一 owner 的已加载浏览目录下创建一个子目录，返回 `OwnedCall<{path:string}>`。open/page 同样返回 OwnedCall，close 幂等并等待实际退出；owner 由受信宿主提供。`onDirectoryBrowseRetired(listener)` 在实际清理后通知宿主移除认证归属跟踪，并返回取消订阅函数。预留、浏览和创建不登记项目，所有 DTO 见[公开协议](../../project-directory-picker.md#api-v1-与公开-dto)。

harness server API 提供登记、查询与浏览接口；`getIn` 只供受信组件事务使用，不进入 HTTP 或公开门面。`requireAvailable` 供 Session、Run、Workspaces 准备及未指定固定路径的工具兼容调用使用。

## 业务流程与持久归属

openProject 首先 realpath 解析目录别名，并确认目标是目录；文件、已删除路径或权限导致不可达的路径被拒绝。随后在事务内按规范路径与 Computer 附着查询，已存在则复用同一 ID，否则插入新 ID、目录名和时间。数据库的 UNIQUE(path, computer_attachment_id) 保证环境内规范路径身份唯一，打开同一目录的不同路径表示不会创建多个项目。

`harness_projects` 表由本组件的 projects 迁移域拥有，v2 增加 `computer_attachment_id` 并把唯一键改为 (path, computer_attachment_id)，旧项目迁入时绑定 `local:computer`。会话表以外键引用项目且存储强制外键，因此 v2 在事务内以 `PRAGMA defer_foreign_keys = ON` 重建同名表：先复制到临时表、删除原表、建新表并按原 ID 回填，提交时延迟检查通过；空表测试不覆盖这一点，[目录测试](../../../tests/project-directories.test.mjs)用带会话引用的 v1 账本验证。SQLite 连接归存储组件。本组件不打开额外连接，不建立每项目数据库或 Nya Context。目录失效只影响 available 和新操作准入，不删除项目记录及其 Session 历史。

[Workspaces](../computers/workspaces.md) 按需读取 Projects.getIn，为各项目成员建立独立 pinned-local 身份。主成员通过 requireAvailable，附加成员通过 requireWorkspaceAvailable 核对目录。Projects 不依赖 Workspaces、Computers 或 Operations，项目登记和会话创建不会因此激活 computer。本阶段仍保留本机绝对路径与共享目录语义，不承诺项目目录跨机器迁移。

## 取消、清理与限制

原有项目登记与查询接口没有独立取消信号；组件跟踪每个已接收 Promise。Effect 先设置 accepting=false，再等待所有 pending 操作完成；后续请求以 project service is closing 拒绝，已接收的目录校验和事务不会被提前丢弃。

目录浏览的内部提供方独占句柄、最多 16 个会话、2 个扫描和空闲 60 秒回收计时器。每页最多 100 项、扫描 1,000 项或达到 200 ms 软预算。Effect 停止准入与计时器，取消并等待全部浏览及句柄清理；清理失败必须报告。会话只存在内存，关闭后的标识不能重新创建资源，不修改 projects 迁移域。

子目录创建复用已加载且认证归属匹配的浏览会话，父规范路径和目录身份由会话固定，创建前重新检查；枚举结束并关闭句柄不丢弃仍有效会话的创建权限。只接受有效的单个名称，不递归创建或复用同名文件、目录或链接。能力不可用、无效名称和已有目标分别返回 `directory-create-unsupported`、`directory-name-invalid` 与 `directory-exists`，权限不足或父目录失效沿用目录错误。创建操作由既有内部提供方拥有，组件关闭、浏览会话关闭或调用取消都等待文件系统操作实际退出；取消不删除已经创建的目录。此功能不新增组件、数据库或迁移域。

浏览只处理当前层，允许有效目录链接并在进入后 realpath；断链、链接循环和权限不足返回固定原因，不继承 Project Files 的链接禁用或目录排除规则。

可用性是检查时的状态，不保证未来文件操作一定成功。工具使用固定 workspacePath 时继续负责实际进程启动、文件打开及补丁预检；省略时保留原目录查询。项目路径不是访问控制或路径沙箱，不能把选择项目当作权限限制。服务没有遗留项目格式导入逻辑，迁移由通用存储按已登记版本执行。

## 验证

[可选能力测试](../../../tests/application-optional-capabilities.test.mjs)验证没有可用的系统目录选择器时仍可浏览执行端主目录。[安装包验收](../../../tests/helpers/installed-harness-smoke.mjs)使用临时主目录验证能力声明、首页读取、关闭与浏览不登记项目。

`tests/remote-project-directory-selection.test.mjs` 验证统一环境下本机目录能力与显式远端登记可以并存；前端控制器测试保证远端选择不调用本机浏览、创建或系统目录窗口。`tests/project-directories.test.mjs` 覆盖本机默认、多环境同路径、跨平台远端路径与失败不回退。

[目录浏览测试](../../../tests/project-directories.test.mjs) 验证分页、单层创建、名称与重名校验、认证归属、取消和实际退出等待及句柄清理；[多项目测试](../../../tests/multi-project.test.mjs) 验证规范目录身份、项目间 Session 隔离、并发 Run、重启后的历史以及目录不可用时历史可读；[Session 测试](../../../tests/session.test.mjs) 验证创建期间的项目检查会被关闭等待；[本地 SQLite 测试](../../../packages/storage-sqlite/tests/storage.test.mjs) 验证底层独占存储与迁移。统一执行 `npm run check`。
