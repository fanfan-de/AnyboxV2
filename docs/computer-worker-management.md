# Computer worker 独立管理

[文档首页](README.md) · [运行角色](runtime-roles-and-distribution.md) · [部署](harness-server-deployment.md) · [客户端组件](modules/web/client-computer.md)

Computer worker 可以由本机客户端或命令行直接管理，无须安装、打开或连接本机 harness server。worker 独占执行账本、附着记录与系统凭据，管理端只读取私有回环 endpoint 并发送请求，不打开 worker 数据库，也不安装 Models、Session 或 Run。

## 桌面与 Web 客户端

在提供工具的电脑上，打开 Anybox Harness 的“设置 → 这台电脑 → 本机工具服务”即可查看本机 Worker 状态。此入口无需选择 Agent 服务。Personal Agent 的对应入口仍在“设置 → 执行环境 → 客户端电脑”。

1. 读取状态不会启动 worker；未运行时明确点击“启动 Computer worker”。Windows 原生 worker 已支持；是否可启动取决于本包原生 helper、独立 Node 与所选工具 shell 是否可用，见[原生平台支持](native-platform-support.md)。
2. 在需要使用这台电脑的 Anybox Harness 中，从[设置侧栏](modules/web/web-frontend.md#anybox-harness-设置)进入本机或远程服务的“工作电脑”，展开“接入另一台电脑”，生成 Computer 附着码。Personal Agent 在“执行环境”中生成附着码。
3. 在提供工具的电脑上打开本机 worker 管理，展开“连接到其他 Agent 服务”（Personal Agent 为“连接到其他执行设备”），填写目标 HTTPS 地址、附着码和目录／工具上限。仅回环地址允许 HTTP。收起表单或提交时会清除输入的附着码。网络结果不明时先刷新状态，不自动再次消费。
4. “刷新状态”显示 worker 身份、附着及 connected / connecting / offline / instance-mismatch / revoked 状态与最近错误。
5. “配置权限”可修改目录和工具上限；不限需明确勾选，未勾选且列表为空表示不允许。保存会暂停该附着准入，持久化新上限，取消并等待其当前工具退出，再开放新请求。若退出无法确认，返回 `worker-cleanup-failed`，本次 worker 启动内持续拒绝该附着的新工作；重试清理、查询已有结果和撤销仍可进行，重新开放需要重启 worker。已接受事实和历史保留。这里的目录是项目／工具接纳上限，不是操作系统文件沙箱；远端已批准的 scope 仍约束远端可发起的工作，扩大本地上限不会自动扩大远端授权。
6. “撤销附着”先在本机阻止新调用、取消并排空该附着的 Run、删除系统凭据，再尽力通知远端；远端离线也能本地撤销。撤销后重新连接需要新附着码。
7. 需要更新、卸载应用或重启本机 Computer 时，等任务结束后点击“空闲时停止”。这会断开当前附着的通信，保留授权记录。仍有任务或查询时会拒绝停止。若提示实例已变化，先刷新核对。旧 worker 不支持空闲停止时，请通过启动它的原管理入口处理。独立系统服务由系统服务管理器控制。

关闭面板、客户端或桌面只结束管理观察，不停止独立 worker，也不撤销附着。worker 故障不会由状态查看自动重启；需要显式启动，常驻部署使用独立系统服务管理器。

旧 worker、构建身份不同或 worker 自己的辅助程序不可用时，状态为 `restart-required`，管理界面提示等待任务退出后受控重启，并停止新的工具调用及附着表单。已有事实查询、权限收紧、撤销、取消和清理继续可用；不会因刷新状态或点击启动自动终止旧 worker。`supported` 只描述客户端包的本机条件，实际就绪以 worker 自身报告为准。

桌面固定使用用户数据目录下 `data/harness.sqlite.computer-worker`，与已有本机执行角色共用同一 worker 实例。独立客户端的默认目录为 `${ANYBOX_HARNESS_DATABASE ?? './data/harness.sqlite'}.computer-worker`，可通过 `ANYBOX_COMPUTER_WORKER_DIRECTORY` 指向已经部署的 worker。该变量只为客户端选择管理目标，不修改 harness server 的 worker 配置。目录沿用既有格式，未迁移或合并任何数据库。

## 无界面命令

构建后使用 `node packages/distribution/dist/entrypoints/anybox-main.js computer-worker …`；源码启动也可用 `npm run computer:worker -- …`，后者会先构建。

```sh
# 前台运行，适用于系统服务（旧形式 <directory> 仍兼容）
node packages/distribution/dist/entrypoints/anybox-main.js computer-worker serve ./data/worker
# 明确启动后台进程或复用现有实例
node packages/distribution/dist/entrypoints/anybox-main.js computer-worker start ./data/worker
# 只读，不创建数据目录或启动进程
node packages/distribution/dist/entrypoints/anybox-main.js computer-worker status ./data/worker
# 已运行的 worker 消费标准输入中的 JSON
node packages/distribution/dist/entrypoints/anybox-main.js computer-worker attach ./data/worker
node packages/distribution/dist/entrypoints/anybox-main.js computer-worker permissions ./data/worker <attachment-id>
node packages/distribution/dist/entrypoints/anybox-main.js computer-worker revoke ./data/worker <attachment-id>
# 停止全部附着服务，取消并等待 worker 工具及根清理
node packages/distribution/dist/entrypoints/anybox-main.js computer-worker stop ./data/worker
```

`attach` / `permissions` 必须通过管道提供 JSON 标准输入；直接以交互终端调用会提示输入方式。附着码不作为命令行参数，不在输出中回显。输出为非秘密 JSON，错误退出码为 1。attach / permissions / revoke 要求 worker 已运行，不隐式启动它。

遇到 `restart-required` 时，先等待工作退出，再用同一目录执行 `stop`，确认实际清理完成后执行 `start`。单独刷新页面或重启观察端不会更新独立 worker。历史操作不重放，数据库、附着及兼容数据保留。

`attach` 输入：

```json
{"harnessUrl":"https://harness.example.com","code":"<一次性附着码>","ceiling":{"kind":"computer","projects":["/work/project"],"tools":["bash"]}}
```

`permissions` 接收权限上限。`tools` 使用[稳定工具 ID](modules/tools/README.md#工具选择和历史)。下例允许在指定项目内执行命令、发送输入和应用补丁。

```json
{"kind":"computer","projects":["/work/project"],"tools":["exec_command","write_stdin","apply_patch"]}
```

目录必须是执行设备上的绝对路径。`"all"` 表示不限，`[]` 表示不允许。使用交互输入或受信管道提供附着码，不需要把凭据写入文件；正式单元凭据仍仅存在 worker 的系统 Vault（`ANYBOX_COMPUTER_WORKER_NAMESPACE`，默认 `anybox.computer-worker`）。

## 选择本机系统工具

普通启动会自动加载[适用的系统工具](modules/computers/worker-executor.md#发行版按系统选择工具)，无需额外指定系统或工具文件。在 Anybox Harness 中打开目标服务的“工作电脑”，查看设备报告及默认 Shell。到“Agent 工具”中为目标电脑勾选所需授权，保存后再勾选该电脑的工具偏好并保存。创建使用该电脑工作区的新会话即可调用。例如，只授权和选用 `macos.battery` 就能询问 Mac 剩余电量。只调整 Agent 使用范围时保留当前 worker；需要完全替换执行实现时再装载本机模块。

## 装载本机工具模块

在仓库根目录构建后，以下命令用独立目录启动[机器状态示例](../examples/computer-worker-tools.mjs)。这个示例只提供 `example.machine_status`，读取平台、架构与可用并行度，无需模型或凭据。

```sh
node packages/distribution/dist/entrypoints/anybox-main.js computer-worker serve ./data/status-worker --tools "$PWD/examples/computer-worker-tools.mjs"
```

在第二个终端执行 `node packages/distribution/dist/entrypoints/anybox-main.js computer-worker status ./data/status-worker`，可在 `toolManifest.tools` 看到该工具。改用 `stop` 即可关闭。运行时接入 Agent 服务仍须按上文完成附着，并在 Agent 工具设置中按设备授权和选用。

`--tools` 只适用于前台 `serve`，需指定受信本机模块的绝对文件路径。模块以 worker 进程的权限运行，导出的 `tools` 数组替换随包工具，接口见[执行器手册](modules/computers/worker-executor.md#由-worker-提供工具)。模块路径不写入工作目录，也不由 Agent 服务下发。**每次重启都要显式传入同一参数**。省略参数或使用普通 `start` 新建进程时会采用随包工具。常驻部署应在服务管理器中保留完整启动命令并使用单独的 worker 数据目录。

## 生命周期与兼容

管理请求固定一次连接，不自动重放附着、权限修改或撤销。关闭管理观察只中止等待；worker 已接纳的管理变更继续完成，应重连查询实际状态。权限变更与撤销按附着串行，不允许并发修改恢复已撤销的记录。worker 根关闭取消拨出请求，并等待在途管理操作、工具执行和存储退出。

`endpoint.json` 的回环令牌留在设备上，不返回浏览器或 CLI。既有 harness server `/units/local-computer/attachments` 路由保留兼容；新版本机管理界面不再调用它。远端拨出协议、attachment ID、epoch、数据库格式和持久凭据位置保持兼容。

验证入口：`tests/computer-worker-management.test.mjs`（真实存储、执行器、拨出与 HTTP 适配器，替换 OS 工具和远端 HTTP）、`tests/units-client.test.mjs`、`tests/runtime-roles.test.mjs`，完整检查 `npm run check`。Windows worker、各平台 Vault、系统服务和宿主包管理分别验证；旧分支结果与本轮迁入记录见[原生平台支持](native-platform-support.md)。

早期浏览器检查使用 Windows 上仅运行客户端的临时实例，确认没有远端连接时入口仍可用、当时启动因平台限制禁用，并检查普通及 700px 窄窗口布局。该记录保留当时状态，当前 Windows worker 支持见原生平台文档。现有 Classic 页面固定浅色；本次复用其 token 与控件，不新增主题系统。
