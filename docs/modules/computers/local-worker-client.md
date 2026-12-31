# 本机 Worker 客户端组件

[返回 Computer 模块](README.md) · [Worker 执行器](worker-executor.md)

`createLocalComputerWorkerComponent(options)` 在 Authority 根安装 `computer-local-worker-client`，提供 `computer.local-worker: ComputerWorkerPort` 与 `computer.local-worker-control: LocalComputerWorkerControl`；核心组件消费的 `computer.worker` 由 [Worker 路由](worker-router.md)提供，`local:computer` 的调用经路由到达这里。它只拥有本代 HTTP 请求、超时和观察连接；不拥有 worker 的工具进程。源码：[客户端](../../../packages/app-harness/src/core/computer/worker-client.ts)、[受信端口](../../../packages/app-harness/src/core/computer/worker-port.ts)、[独立入口](../../../packages/app-harness/src/entrypoints/computer-worker-main.ts)。

组件没有 inject。受信装配固定 `directory`，生产默认目录为业务库路径附加 `.computer-worker`，一个目录只归一个 worker，受信本机管理端共享同一 endpoint；可选 executable、startupTimeoutMs、requestTimeoutMs 用于指定启动设备的 Node 和连接期限。创建组件或查询 Session 不启动 worker。组件初始化用 `refreshInfo()` 读取已发布的本机 endpoint，若已有 worker 则通过认证的 `/info` 发现其工具。没有 worker 时不创建目录，直到首次需要计算资源才按需启动独立进程；之后每次调用先检查已连接 worker 的 PID 仍存活，worker 异常退出后下一次本地调用即重新查回或启动，而不是先失败一次。客户端只在有本地调用时才会这样做，不监督空闲 worker：仅为远端 harness server 服务的设备上，异常退出的 worker 直到下一次本地调用（例如执行端激活本机计算资源）才会重启，生产部署应由 systemd 等外部监督。worker 的 stdio 和进程组不依附 Runtime，Runtime 进程 PID 的 SIGKILL 不终止它。detached 不脱离 systemd cgroup，生产接续需预先启动独立 worker unit，见[部署说明](../../harness-server-deployment.md)。

`connectLocalComputerWorker(options)` 是内部客户端工厂，返回同一端口、`control`、`status(signal?)`、`start()`、`stopIfIdle(expectedBootId,signal?)`、同步 `observedInfo()` 及 `closeObserver()`。`info` 返回稳定 workerId、本次 bootId、平台、架构及可选 `toolManifest`；`observedInfo()` 返回最近的有界 `ObservedWorkerInfo` 内存观察或 undefined；`claimRun` 设置单调 owner epoch；`submit` 持久接纳工具、取消或 scope 关闭声明；`get` 查询同一次执行事实；`query` 是不经账本的只读查询（stat、列目录、搜索、读取文本和[文件预览资源](../sessions/project-files.md#文件预览资源)）。每个授权都带 `attachmentId`，本机 harness server 固定使用 `local:computer`；请求固定原 endpoint，不跨机器重试。声明 ID、摘要和 placement 由 Authority 固定，授权 owner 与附着都不进入不可变摘要。

客户端保留已经成功接收且端点身份吻合的 `info` 内存观察，供 Computer 环境列表同步读取工具支持报告；工具报告仅作为有界、深冻结的不透明 JSON 保存，客户端不加载执行端目录或工具实现，目录格式由执行端的环境投影核验。该读取不触发 HTTP、endpoint 检查、worker 目录访问或按需启动；从未收到报告或旧 worker 没有清单时保持未知。报告固定所属 `workerId/bootId`，仅说明该 boot 支持的工具契约，不证明当前进程仍存活、依赖已就绪或操作已获授权，也不承担准入判断。刷新时按新 endpoint 的 bootId 重新核对，即便同一进程重新安装了 worker 也不会沿用旧目录。没有新增持久缓存或后台探测。

`info` 另含加载时固定的 `buildId` 及 worker 自身的 `runtime` 健康；旧 worker 可缺少这些字段并继续只读观察。显式 `start()` 及每个新工具提交都读取实际 worker 的身份与健康；本地构建身份不同、报告缺失或 `runtime.state` 不为 ready 时返回 `worker-restart-required`，不自动终止存量进程。`status()` 对可连接但不就绪的 worker 返回 `restart-required`、`worker-build-mismatch` 或 `worker-runtime-unavailable` 原因，以及实际/预期构建身份。`supported` 仍描述客户端包的本机平台条件，不能代替实际 worker 的报告。

已存在 operation 的重复 submit 继续交给原 worker 校验摘要与绑定并返回原事实；get、query、claim、cancel、close-scope、权限管理、撤销和 shutdown 不受新工具健康栅栏阻塞。旧 boot 的提交仍优先返回 `worker-instance-replaced`，不把未知副作用改写为普通拒绝。

回环返回的工具图片仍以 base64 内嵌在 `WorkerOperation.images` 中，Operations 校验摘要后导入本机资源组件；这是回环传输的既有形态，拨出传输改用字节通道（见[worker 拨出](worker-dialout.md)）。

`control` 是设备拥有者对本机 worker 附着的控制面，经回环转发到 worker 的 `/attachments/list`、`/attachments/consume`、`/attachments/revoke`、`/attachments/permissions`：列出附着及连接状态、消费其他 harness server 的附着码并设定目录与工具上限、撤销。这些调用会按需启动 worker，因为单元必须运行才能服务远端；HTTP 层在 `/units/local-computer/attachments` 路由暴露它们。统一环境装配始终提供该本机控制服务；读取执行环境列表不调用它，也不因此启动 worker。

Effect 关闭本代准入、取消本地 HTTP 并等待请求实际退出，不调用 worker shutdown，也不把已接受操作标 cancelled。启动锁等待可在观察关闭时取消；本代已生成子进程时，关闭须等待有限的启动移交或失败清理，内部启动确认不受公共 HTTP 观察取消影响。明确 `shutdown()` 请求 worker 停止准入、取消和排空实际工具，等待服务退出；这与 Runtime 换代及客户端观察关闭是不同控制意图。请求断开、超时或确认丢失只表示当前观察失败，不能证明工具未执行。

独占 worker 目录保存私有 endpoint 元数据、workerId、执行账本与输出/图片数据。endpoint 使用回环地址和每次启动生成的本机令牌，文件按私有权限写入；令牌不进入 Session、模型历史或浏览器 API。worker 不持有模型 Key，也不直连 Authority 业务库。该实现仅为本机受信连接，远端认证/TLS、托管工作区和弹性实例留待后续阶段。

worker 启动与状态读取使用独立 `@anybox/computer-tools/platform/process-runtime` 判断原生 helper 是否可用，Windows 不再固定拒绝。Node 默认使用当前 Node，worker 入口始终相对本应用定位；Electron 必须提供独立 Node，可选 `ANYBOX_RUNTIME_DIRECTORY` 或 `ANYBOX_DEVELOPMENT_NODE_EXECUTABLE`，也可使用受信 executable/既有 launch 回调。Windows 未发布子进程用自身 PID 终止并等待，Unix 保留进程组清理；已发布 idle worker 仍独立存活。私有目录通过 Windows DACL 或 Unix 0700 保护。相关适配不注册额外 Nya 服务，详见[原生平台支持](../../native-platform-support.md)。

验证：[真实 Runtime 强杀与故障注入](../../../tests/computer-worker-resume.test.mjs)、[Worker 行为](../../../tests/computer-worker.test.mjs)、[启动并发与清理](../../../tests/computer-worker-startup.test.mjs)。完整入口为 `npm run check`。

## 独立管理形态

客户端与 CLI 使用 `autoStart: false`：附着、修改权限、撤销要求已运行，`status()` 无条件保持只读，不创建目录、不启动／重启 worker，最多等待状态 HTTP 5 秒。`start()` 才明确启动或复用实例。既有执行端适配器保留按需启动行为。管理观察支持 AbortSignal，关闭只终止 HTTP 等待，已被 worker 接纳的变更仍由 worker 完成。完整入口见 [独立管理](../../computer-worker-management.md)。

`stopIfIdle(expectedBootId, signal?)` 从应用指定目录读取端点并核对启动身份。只向这个端点发送受信的 `/shutdown-idle`。请求得到接受后等待同一启动身份的端点撤下和 `shutdown.json` 清理回执。最长观察 120 秒。缺少回执、身份不符、清理错误或超时均不报告成功。即使观察结束，已接受的停止也不可自动重发。关闭或重建客户端本身不调用此操作。

被动连接与显式启动不共享失败结果；同一观察端的并发启动合并为一次。跨进程启动使用目录内独立 `startup.sqlite` 的短期 SQLite 排他事务，取得锁后重新读取 endpoint，避免多个客户端或 CLI 同时生成 worker。协调文件限制为私有权限，不打开 worker 业务库；文件存在不表示锁，进程退出由操作系统释放锁，不删除或猜测残留 PID 文件。只有显式或执行端按需启动才创建这些资源。锁等待与启动共用 `startupTimeoutMs` 期限，仅 BUSY/LOCKED 异步重试，其他锁错误立即失败。endpoint 发布前生成的子进程属于本次启动，超时或失败须终止并等待其真实退出后才释放锁；endpoint 发布后由独立 worker 自己持有资源，观察关闭不会停止它。


## 安装包的独立角色启动

`ComputerWorkerOptions.launch(directory, signal)` 是应用私有的可选启动适配。当前两款应用使用 `ApplicationPackageRuntimeContext.startIndependentWorker`，将 `['serve', directory]` 交给同包固定入口。执行端由 `HarnessServerCoreOptions.localWorkerLaunch` 传到同一本机观察客户端。未提供回调的静态组合和独立应用使用应用自己的直接入口和独立 Node。受信包加载范围见[独立工作进程](../package-management/activation.md#独立工作进程)。

应用取得 `startup.sqlite` 排他锁、二次确认端点后调用回调，并发启动合并为一次。交接前关闭观察端会请求取消启动并等待真实退出，交接成功后不再取消独立进程。启动后的端点发布、认证、`/info` 确认与错误处理继续由应用负责。

正式加载带 worker 的安装包要求签名清单声明 `lifecycleVersion: 1`。固定宿主 bootstrap 在导入 worker 前持有该包的独立使用凭证和实际 SHARED 锚；就绪后断开父 IPC，worker 仍持有进程级代码使用锁。客户端、执行端及生命周期管理者退出均不释放这个子进程的锁。worker 实际退出后才可由注册库排他证明并撤销；仍运行的独立 worker 会阻止相关版本切换，宿主不自动停止它。旧签名包仍可查看与安装，但缺少该声明时需要更新后才能正式加载，不把它归为损坏。

行为验证：[应用启动适配](../../../packages/app-harness/tests/worker-package-lifecycle.test.mjs)、[独立角色与真实使用锁](../../../packages/host/tests/package-independent-role.test.mjs)、[加载器生命周期门禁](../../../packages/host/tests/package-loader.test.mjs)。
