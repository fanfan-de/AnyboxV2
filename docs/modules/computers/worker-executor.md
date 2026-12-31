# Computer Worker 执行器组件

[返回 Computer 模块](README.md) · [本机客户端](local-worker-client.md) · [固定项目绑定](worker-project-bindings.md)

`createComputerWorkerExecutorComponent({workerId,bootId}, tools?)` 在独立 worker 进程的唯一 Nya 根安装 `computer-worker-executor`，提供该根的 `computer.worker`。可查看[执行器](../../../packages/app-harness/src/core/computer/worker-component.ts)、[执行适配器](../../../packages/app-harness/src/core/computer/worker-execution.ts)和[服务生命周期](../../../packages/app-harness/src/core/computer/worker-server.ts)。Authority 根中的同名服务是 HTTP 代理，两个进程不直接 inject 彼此。

执行器 inject worker 独占的 `local-storage`、`harness.image-assets` 和 [`computer.worker-attachments`](worker-attachments.md)。每个 Run scope 固定工具依赖代及精确 WorkspaceBinding。调用使用 binding.path，不读取 Authority 项目目录或 Session 表。内部 `createWorkerExecution` 是闭包适配器，不另注册组件。

省略 `tools` 时，worker 装配随包发布的 `@anybox/computer-tools`。执行器进一步 inject `tools.bash`、`tools.apply-patch`、`tools.processes`、`tools.files`。调用参数先经纯 adapter 转换为中立文件和进程操作，各资源由组件 Effect 持有。`computer-worker-tool-images` 将 `harness.image-assets` 窄适配为 `tools.images`，详见[图片适配](../tools/image-adapter.md)。

此根支持 Harness 私有原生后端：Windows 工具进程由 Job Object 监督，Unix 使用进程组；Bash、Processes、Files 与图片仍由现有组件持有，不新增平台组件。Windows 目录授权在 canonical 路径检查之上核对真实目录身份，同时保留设备 ceiling 与批准 scope 的交集，junction 与大小写别名不能扩大范围。平台配置、宿主启动边界及分轮验证见[原生平台支持](../../native-platform-support.md)。

## 发行版按系统选择工具

Anybox Harness 和 Personal Agent 共用 [Worker 运行时](../../../packages/computer-runtime/src/index.ts)。[构建脚本](../../../scripts/computer-providers.mjs)只将目标平台的实现编入运行时，同时[编译对应的 Shell 适配](../../../packages/computer-tools/scripts/build-tools.mjs)和原生监督器。Node 发行包、桌面打包目录和独立应用包均排除三个平台源码工作区。发行时核对平台、架构和工具实现摘要。

Worker 启动时探测本机依赖，按同一份结果注册处理器并发布[工具目录](environments.md#工具支持清单)。项目绑定到远端时只认远端的报告。客户端系统与 Agent 服务所在系统均不改变远端选择。下表统计[通用目录](../tools/README.md#工具选择和历史)和系统专用查询的总数。实际可选工具还受电脑授权范围限制。

| Worker 所在系统 | 默认命令 | 专用查询 | 满足依赖时的目录总数 |
| --- | --- | --- | --- |
| [macOS](../../../packages/computer-macos/src/index.ts) | Bash | `macos.system_info` 查询系统版本与架构，`macos.battery` 查询电源、电量和剩余时间，`macos.disk_info` 查询工作区所在卷的容量 | 13 |
| [Linux](../../../packages/computer-linux/src/index.ts) | Bash | `linux.system_info` 查询发行版与内核，`linux.memory` 查询内存、交换区和可用的 cgroup v2 限额，`linux.load` 查询负载与运行时长，`linux.filesystem` 查询工作区磁盘，`linux.service_status` 查询一项 systemd 服务 | 14 或 15 |
| [Windows](../../../packages/computer-windows/src/index.ts) | PowerShell 7 | `windows.system_info` 查询系统版本、内存和启动时间，`windows.drives` 查询本地磁盘，`windows.services` 查询服务，`windows.processes` 查询进程名、PID 和工作集 | 13 |

Windows 目录省略前台 `bash`。生成目录时调用绝对路径的 `pwsh.exe --version`，最多等待 3 秒。检测不到 PowerShell 7 时省略四项专用查询和 `exec_command`、`write_stdin`。macOS 和 Linux 缺少可执行的 Bash 时省略这对命令和前台 `bash`。macOS 按系统程序是否可执行筛选查询。Linux 按 `/proc` 文件可读性筛选内存和负载查询，只有检测到 systemd 运行目录、控制套接字和可执行的 systemctl 时才提供服务查询。实际访问取决于本机服务状态与权限。

专用查询全部只读，可在[Agent 工具](../tools/execution-environments.md)单独授权并选用，无需命令权限。Linux 服务查询要求 `{"unit":"nginx.service"}` 这样的完整服务名。Windows 盘符过滤参数为 `letter`，服务和进程支持 `name` 精确匹配、`offset` 与 `limit` 分页，默认 25 项、最多 100 项，分别可再按 `status` 或 `pid` 筛选。其余查询使用空对象。无电池的 Mac 报告电源类型及 `battery: null`。

[系统查询适配](../../../packages/computer-shared/src/index.ts)直接读取受限字段或执行固定的系统程序。Windows 查询经 PowerShell 7 的固定脚本执行，过滤参数作为环境数据传入。命令查询输出上限 256 KiB，15 秒后请求终止，取消后继续等待原生监督器的实际退出。文件查询等待读取和关闭完成。此处没有增加服务组件或持久状态。

## 由 Worker 提供工具

Anybox Harness 与 Personal Agent 的 `openComputerWorker(directory, { tools })` 都接受 [ComputerWorkerTool 数组](../../../packages/tool-api/src/computer.ts)。该数组决定本次启动的完整目录。传入 `[]` 只保留控制和工作区查询能力。自定义目录不安装随包的四个工具组件和工具图片适配器，也不要求进程和搜索辅助程序就绪。

本机受信模块导出名为 `tools` 的数组。参见[机器状态示例](../../../examples/computer-worker-tools.mjs)和[命令行用法](../../computer-worker-management.md#装载本机工具模块)。应用代码也能在独立 worker 的启动入口直接提供同一数组。

```ts
import { openComputerWorker } from '@anybox/app-harness/core/computer/worker-server'
import { tools } from './computer-worker-tools.mjs'

const worker = await openComputerWorker('./data/status-worker', { tools })
// 进程关闭时等待 worker.close()。
```

启动时固定每个实现和声明，拒绝工具 ID、调用名重复或 schema 无法校验的目录。`info()` 只发布 JSON 声明和稳定 workerId、本次 bootId、平台与架构。目录格式和目标绑定见[执行环境管理](environments.md#工具支持清单)。报告本身不授予调用权限。实现代码仅由设备所有者在 worker 进程装载。

通过 `execute({ operationId, runId, sessionId, workspacePath, arguments, signal })` 执行。目录基准来自已固定的工作区。三个 ID 都作为不透明标识使用。处理器须同步返回 `{ result, cancel, done }`，其中 `result` 为解析成 `{ result: JSON值 }` 的 Promise。单次取消会触发该调用的 signal 和 cancel。每次调用必须在 done 中等待其全部资源退出，清理失败让 done 拒绝。工具可使用设备本地任意实现，修改行为时应同步更新契约版本。相同调用名在不同设备上可以有不同参数要求。

## 账本与执行提交

`WorkerOperation` 事实带工具操作的 `sessionId`（来自固定声明），拨出循环据此读取并推送该操作的图片字节。`computer-worker` 迁移域归执行器，当前 v3：v1 使用独立 `worker.sqlite` 保存 Run owner、不可变 binding、scope 状态，以及 operation 声明、摘要、接纳 receipt、实际 dispatch 次数、结果、错误、ProcessRef 与图片引用；v2 在 Run 表增加 `attachment_id`，旧行默认 `local:computer`。v3 增加可空的父 Run 和工作区绑定身份，新声明在首次接纳工具的事务中固定它们。SQLite 使用跨事务排他 OS 锁；Runtime 无权打开此连接。workerId 跨启动稳定，bootId 每次启动更新；进程恢复凭证不能只由 PID 构成。

接纳先校验 owner、声明摘要、当前目录中的工具 ID、版本、完整定义、原始调用名和参数，固定 Run placement，再同一 worker 事务创建 receipt/queued 记录。同 ID、同摘要及同 binding 返回原 receipt，原工具已下线时也能查询。排队操作在进入 starting 前再次核对当前目录，旧 boot 排队的调用不能改用不同的工具契约。启动前先耐久记录 starting 和 executeCount，再同步取得工具资源，保存 running。等 result/done 实际退出后保存终态及原始结果。重复领取返回原结果，包括固定输出范围、截断、部分补丁事实和调用时间，不再次执行或 drain 输出。

`claimRun` 只允许 owner epoch 单调提升；旧 owner 的接纳、查询、stdin、取消和关闭被拒绝。提升 owner 不取消原已接纳执行；新 owner 可观察原事实。instanceGeneration、workspaceEpoch 以及整个 Run binding 也在 worker 接纳端校验，不重新解析当前机器。

`query({ attachmentId, query }, signal?)` 是只读查询面：`stat` 解析绝对路径并报告是否目录，`list` 返回项目目录一次有界列表与目录身份，`search` 与 `read` 复用 Project Files 的文件系统规则（符号链接、越界、文本限制与错误码相同）。查询要求附着 approved；worker 本机解析根及授权目录的 canonical 路径，同时复核设备 ceiling 与批准 scope 的 projects 交集，目录别名不能扩大读取范围（`worker-scope-rejected`），只读查询不受 tools 选择限制。后续读取使用校验后的 canonical 根，项目内条目仍不跟随符号链接。查询不写账本、不占用 Run scope，可自由重试。

`preview-asset` 在通过相同的目录授权后重新执行 [Project Files 资源规则](../sessions/project-files.md#文件预览资源)，只读取入口本身或 HTML 入口允许的相对依赖。只读查询回传字节数和 Base64 内容，接收端校验规范编码、大小和字节数，按本地规则选择内容类型。该查询不执行网页脚本，不生成工具图片或文件引用记录。

`list` 最多扫描 1,000 个目录项（忽略项也计入），额外读取一个条目判断是否截断；恰好 1,000 项且已到结尾时仍为完整列表。返回 `truncated:true` 时 Project Files 明确拒绝该目录的树浏览，不把前缀分页伪装为完整目录；搜索和手工文件引用仍可读取未列出的文件。单次查询内打开并关闭句柄，不建立跨请求的远端目录游标。

每个授权还带 `attachmentId`：`claimRun` 在事务内经附着账本要求该附着为 approved（回环 `local:computer` 恒为 approved，不存在或已撤销返回 `worker-attachment-rejected`），Run 首次 claim 固定其附着，之后其他附着对同一 Run 的 claim、submit 与 get 一律 `worker-owner-rejected`。新工具接纳在同一事务里按 worker 本机 canonical 身份检查固定的 `binding.path` 是否同时落在设备 ceiling 与批准 scope 的 projects 内，并复核两者的工具契约 ID 许可；越界返回 `worker-scope-rejected`，不产生副作用。既有 operation 幂等读取及控制/恢复不重新套用新工作准入。附着被撤销时执行器取消并排空该附着尚未关闭的 Run：置位取消、终止活动调用、关闭 scope 并保存清理结果，无法证明退出的 Run 保留 uncertain；其他附着的 Run 不受影响。

`exec_command` 返回的数字 `session_id` 映射到包含 worker boot、Run 与确切实例代次的 ProcessRef。长进程仍在原 worker scope 中；每次 `write_stdin` 输入或轮询都是独立稳定 operation，重复同 ID 返回原结果。此阶段保证 worker 存活时 Runtime 换代接续；worker 自身崩溃不能据账本恢复原 OS 管道。

## 项目工作区的独立执行

当前 worker 在 `info()` 中报告 `workspaceScopeVersion: 1`。harness server 在首次派发每个新工作区操作前，向它的确切附着检查当前 boot 的能力。旧 worker 无此能力时，操作账本保留 `worker-scope-version-unsupported`，公开 Run 和工具轨迹以 `computer-worker-upgrade-required` 提示用户升级并重启该工作区设备上的 worker。

v2 Computer 声明包含父 Run、项目工作区绑定和确切附着身份。这些字段进入声明摘要。worker 核对本次交付的附着、授权代次以及推导出的子 scope ID，同一物理 worker 经不同附着接入时也独立持有各自的工具进程和关闭回执。即时输出和恢复均按原操作 ID 查询。旧 v1 声明及历史控制操作保留原摘要与 ID。

## 取消、清理与故障边界

取消是独立去重声明，绕过工具串行队列，先持久登记目标取消，再终止已运行调用或阻止未启动调用。取消不回滚已发生的 Shell/文件副作用，仍保存真实结果和部分变更。close-scope 有稳定 ID，等待所有相关调用、进程组及临时资源实际退出，耐久保存关闭结果后才允许 Authority 释放 pins。

每个查询在首次异步读取前登记本代在途集合；执行器收到单次查询的取消信号后只中止该查询，仍等待 stat、文件打开/读取与句柄关闭实际退出。本机 HTTP 连接断开会中止对应查询；跨机器 HTTP/transport 取消目前只停止 Authority 观察，没有单次查询取消与退出确认协议，不能据观察结束证明 worker 资源退出。worker 始终独立拥有已接纳查询；附着撤销取消并等待该附着的查询，`shutdown()` 与 Effect 均先停止新准入，取消并等待全部查询。文件句柄清理失败停止准入，并使 worker 清理失败。

Effect 停止接纳，取消本机 scope/调用，等待执行和实际清理，再保存可证明的退出事实。即使取消标记写入失败，仍等待已登记的工具和查询退出。停止 worker 服务会关闭该根；整套应用关闭只取消并等待所属 Run，独立 idle worker 继续运行。Runtime 的 HTTP 观察消失不会触发 worker 的 Effect。显式撤销 Runtime 的 Nya 依赖仍会通过 Run 控制取消工具，不能等同于进程 SIGKILL 的接续窗口。

## 空闲停止

只有本机认证的控制端点可请求 `/shutdown-idle`。先阻止并发的附着变更，再由物理执行器的 `prepareIdleStop(expectedBootId)` 与 `claimRun`、`submit` 共用数据库串行顺序，核对启动身份、未关闭的 Run、未完成的操作及内存中的查询、scope 和调用。忙碌返回 `worker-busy`，换代返回 `worker-instance-replaced`。这两种拒绝都不进入关闭流程。

检查通过后在同一次读取中关闭准入，再按已有流程关闭监听与根、记录清理回执。普通观察、远端附着请求和关闭面板都不能触发停止。原来的显式 `/shutdown` 保留取消并等待工具退出的语义。行为见[两个应用的管理测试](../../../tests/computer-worker-management.test.mjs)与[在途查询测试](../../../tests/computer-worker-query.test.mjs)。

worker 异常重启将可能开始的 starting/running 操作转为 outcome-unknown，对其 Run 保留 uncertain。既有 queued 记录只有在可证明尚未启动且 scope 可用时才能继续。未知操作不重新 spawn/写入；无法证明 scope 已退出时拒绝新副作用和关闭成功，不释放原绑定。uncertain 的 Run 在本 worker 上不可能再执行，因此不参与“同一 workspace 的其他活动 Run 必须同代次”的栅栏，新 boot 上的后续 Run 以新 instanceGeneration 接纳；旧 boot 的孤儿进程不由新 boot 终止或接管，其后续文件改动属于未知外部副作用。Apply Patch 的部分结果在 worker 存活时可回传；worker 在未保存事实的逐文件窗口崩溃时保留未知范围，不能把未记录部分宣称回滚。

不承诺任意 Shell 外部副作用 exactly-once，不迁移正在运行的进程，不支持 portable-managed、checkpoint 或独立模型 exchange。远端 harness server 的请求经[拨出](worker-dialout.md)循环到达同一端口，执行器不区分传输。这些边界详见[设计](../../computer-resource-design.md)。

## 构建身份与运行条件

Anybox Harness 构建在 `dist/core/computer/worker-build.json` 保存格式 v1 的确定性身份。构建脚本从独立入口、Computer Operations 和 Worker 路由跟随编译后的静态导入与字面量动态导入，对应用清单、实际引用的应用代码和安装的生产依赖文件计算身份，包含工具包、Nya 与原生辅助程序。未引用的 Session、Web 或残留编译文件不参与。设备所有者通过 `--tools` 提供的外部模块单独部署，其他无法解析的动态导入使构建失败。新旧计算规则的身份不同，切换版本后本地新工具调用需先受控重启已有 worker，见[本机客户端](local-worker-client.md)。

加载模块时固定身份。`info()` 的 `runtime` 每次核对当前构建回执，随包工具还会核对进程 helper 与搜索二进制的平台、普通文件及可执行条件，分别报告 `build-changed`、`process-unavailable` 或 `search-unavailable`。检查不启动工具进程，也不保证未来执行成功。绕过应用构建单独替换依赖内容，不保证由回执检查发现。

新工具在原 boot、声明及授权检查后、持久接纳前检查健康；已有 operation 的幂等事实与控制清理继续可用。远端 worker 只检查其自身运行条件，不与 harness server 的本机构建身份比较。实现位于 [构建身份](../../../packages/app-harness/src/core/computer/worker-build.ts)、[运行条件](../../../packages/app-harness/src/core/computer/worker-runtime.ts)及[身份生成脚本](../../../packages/app-harness/scripts/build-worker-identity.mjs)。

## 验证

[构建和运行时测试](../../../tests/computer-worker-runtime.test.mjs)隔离修改入口、执行器、客户端、通信适配、跨目录依赖、无关模块及依赖包，验证回执只在构建成功后更新。另在独立安装的真实 worker 上检查构建替换、辅助程序缺失、已接受操作查回及正常清理。

[分平台构建与独立安装](../../../tests/computer-platform-builds.test.mjs)、[本机清单](../../../tests/computer-tool-support.test.mjs)及[逐项授权到模型调用](../../../tests/native-tool-library.test.mjs)覆盖两款应用的目录选择和 Harness 请求链路。系统专项测试见 [macOS](../../../packages/computer-macos/tests/macos-tools.test.mjs)、[Linux](../../../packages/computer-linux/tests/linux-tools.test.mjs)、[Windows](../../../packages/computer-windows/tests/windows-tools.test.mjs) 和[查询取消与资源退出](../../../packages/computer-shared/tests/platform-query.test.mjs)。

[自定义目录与命令行测试](../../../tests/computer-worker-native-tools.test.mjs)覆盖空目录、声明篡改、工具删除后查回、显式取消与本机模块装载。[多台电脑集成测试](../../../tests/native-computer-targets.test.mjs)让两台拨出 worker 提供同名但 schema 不同的工具，验证按设备选择、授权、模型声明和实际路由。

[Worker 行为](../../../tests/computer-worker.test.mjs)与[故障注入](../../../tests/computer-worker-resume.test.mjs)验证真实独立进程、接纳去重、owner 栅栏、排队取消、固定 scope、stdin/output 重复领取、worker 故障未知事实及 Runtime SIGKILL 后接续；[worker 附着测试](../../../tests/computer-worker-attachments.test.mjs)验证按附着授权与上限拒绝。[只读查询测试](../../../tests/computer-worker-query.test.mjs)以真实 SQLite 和文件句柄验证关闭/取消/撤销等待、canonical 范围交集及远端目录上限。补丁逐文件事实及取消屏障继续由 [Apply Patch 测试](../../../tests/apply-patch-component.test.mjs)验证。完整入口为 `npm run check`。

本机权限修改与撤销均按附着取消并排空当前 Run。权限修改期间附着账本暂停新准入；执行器等待实际工具退出后才确认管理变更完成，scope 清理失败标 uncertain 并返回 `worker-cleanup-failed`。失败 scope 的本代句柄继续由执行器持有，后续权限通知、撤销、Run 的 cancel / close-scope 和根关闭均可再次等待它的实际退出，失败路径不得删除句柄。uncertain Run 的控制重试即使成功释放资源也仍报告 `outcome-unknown`，不能把先前的未知事实改写为成功清理证明。

权限清理失败的附着在同一 boot 内保持关闭新准入；重复修改权限不会解除失败栅栏，必须重启 worker。get 与已接纳声明的幂等读取、取消和关闭仍可进行。新 boot 沿用既有未知操作不重放规则，旧 uncertain Run 不栅栏新代 workspace。其他附着的 Run 不受影响。行为验证见 `tests/computer-worker-management.test.mjs` 与 `tests/computer-worker-permissions-failure.test.mjs`，后者以真实子进程验证失败后拒绝新工作、控制重试等待实际退出及重启后的新 Run。
