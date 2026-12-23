# 工具模块

环境插入、会话快照、通用执行与恢复契约见[环境提供工具](../../tool-environments.md)。四个资源组件之外，worker 的[图片窄适配](image-adapter.md)将应用图片能力提供给独立 Files 工具，不另持有资源。

[返回模块导航](../README.md)

每个 Computer 向执行端提供[独立目录](../computers/environments.md#工具支持清单)。新增本机工具只需在该 worker 提供定义和执行函数。发行版按机器能力选用[通用工具](#工具选择和历史)和[系统专用工具](../computers/worker-executor.md#发行版按系统选择工具)。模型协议由所选模型决定。

## 独立包与环境接入

[执行环境授权组件](execution-environments.md)在每个应用的执行端持有 Agent 授权、准入和撤权排空。共享契约检验工具定义与具体目标，Run 保存本轮使用的确切绑定。

[MCP 执行环境组件](mcp-environment.md)运行在 Anybox Harness 和 Personal Agent 各自的执行端，提供多条 Streamable HTTP 或 stdio 连接、工具发现和逐工具授权所需的目标目录。stdio 进程由执行端持有并等待实际退出。

[`@anybox/tool-api`](../../../packages/tool-api/README.md) 定义中立的 `ToolDefinition`、`ToolDescriptor`、`ToolCall`、纯 `ToolEnvironmentDescriptor` 与带执行入口的 `ToolEnvironment`，不依赖模型、Harness、Nya 或传输。受信组合根把描述注入纯目录，Agent 的 `environmentIds` 选择其环境；省略时使用 `computer`。Session 只消费目录，运行时将当前依赖代的执行提供方精确绑定到目录；绑定不打开 scope，缺失、重复或声明不匹配均拒绝。模型协议 Loop 只编码已固定的定义。

[`@anybox/computer-tools`](../../../packages/computer-tools/README.md) 是独立计算机工具能力包。`/contracts` 保存内置声明、历史契约和纯校验，`/adapters` 将模型调用转换成中立请求，两者均不导入 Node 或执行组件。`/contracts` 还为每类工具保存一份[结果 schema](../../../packages/computer-tools/src/contracts/results.ts)，`/adapters` 的 `computerToolResultSchema(name)` 按调用名返回它，包括历史调用名。它描述工具实际返回的 JSON，供 Anybox Harness 生成[工具脚本的结果形状](../execution/run.md#结果形状)，不用于校验结果；修改某个工具的返回字段时同步修改这份 schema。`/bash`、`/processes`、`/apply-patch`、`/files` 提供实际 Nya 组件。工具包不读取 Agent、Session、Projects 或 Computer 业务；Harness 的 Computer 环境适配继续持有工作区绑定、权限和耐久操作。

## 组件

发行版默认 worker 在唯一根上装配以下四个 Nya 组件。使用自定义工具模块时跳过这些组件。

| 组件 | Nya 名称 | 服务 | 资源所有权 |
| --- | --- | --- | --- |
| [Bash](bash.md) | `bash-tool` | `tools.bash` | 既有前台 Bash 子进程、输出缓冲及终止计时器 |
| [Apply Patch](apply-patch.md) | `apply-patch-tool` | `tools.apply-patch` | 跨项目串行队列、文件预检、逐文件提交及临时文件/目录 |
| [进程工具](processes.md) | `process-tools` | `tools.processes` | 按调用方 scope 的管道进程组、stdin、增量输出及关闭等待 |
| [文件工具](files.md) | `file-tools` | `tools.files` | 文件读取 handle、随包搜索进程、图片导入及嵌套变更调用 |

组件通过 inject 获取真实依赖和本轮 deps 快照。每次执行必须提供受信绝对 `workspacePath`；工具不接收项目 ID，也不回查 Projects。路径是相对路径基准，不是文件系统沙箱；命令具有应用用户的文件及网络访问权限。`write_file` 和 `edit_file` 共用 Apply Patch 的预检与串行提交所有权；Files 还通过 `tools.images` 窄能力导入图片。工具目录不会复制生命周期或写入队列。

[各系统的 Worker 工具和动态发现](../computers/worker-executor.md#发行版按系统选择工具)由对应发行版装配。原生进程监督器与 shell 适配位于 `packages/computer-tools/src/platform/`，随独立工具包构建和分发；Harness 的目录身份、私有目录权限和 worker 入口定位继续位于应用自身的平台适配中。两者均不新增平台 Nya 服务。Files 搜索同样进入受管进程后端。当前配置与验证边界见[原生平台支持](../../native-platform-support.md)。

## 工具选择和历史

[通用目录](../../../packages/computer-tools/src/contracts/index.ts)按功能提供工具。`name` 与 `definition.name` 一致，是模型调用名。配置和授权使用稳定的 `toolId`。出厂默认选择九项 `2.0.0` 契约，另可选一项前台命令。

| 调用名 | 稳定 ID（依次对应） | 选择 |
| --- | --- | --- |
| `exec_command`、`write_stdin` | `codex.exec_command`、`codex.write_stdin` | 默认，必须成对选择 |
| `apply_patch`、`view_image` | `codex.apply_patch`、`codex.view_image` | 默认 |
| `read_file`、`write_file`、`edit_file` | `claude-code.Read`、`claude-code.Write`、`claude-code.Edit` | 默认 |
| `glob`、`grep` | `claude-code.Glob`、`claude-code.Grep` | 默认 |
| `bash` | `anybox.bash` | 可选，沿用 `known-tools-v1`，等待退出后返回 |

[Agent 偏好](execution-environments.md)可为每台 Computer 单独选择工具，没有覆盖时沿用通用偏好。可显式选空。保存通用偏好时拒绝缺少依赖的组合。生成声明时按目标目录和授权筛选，再移除在同一目标缺少依赖的工具及其间接依赖者。

普通项目会话在创建时固定确切目标与定义，分支、编辑和重新生成沿用原快照。Personal Agent 连续对话按 Run 重新选择。执行前复核原定义，目标变更不能把已有调用改派给另一台电脑。

带环境快照的新会话首次接受 Run 时固定 NativeInitialization v3 / tool-environments-v1、Prompt、环境快照与实际声明。无工具能力的模型声明为空，仍保留会话选择。已有 v2 / tool-library-v1 和 v1 / known-tools-v1 初始化、快照及原生记录保持原样。

旧快照按工具 ID、版本及完整定义核验。带来源前缀的旧调用、旧版 `anybox.apply_patch` 和退役的计划、待办工具只用于原会话执行与恢复。新选择不接受退役 ID，不把旧调用名当作新声明的别名，也不将退役工具的权限转给同功能工具。兼容边界见[工具支持清单](../computers/environments.md#工具支持清单)与[执行环境授权](execution-environments.md)。

## 调用和清理契约

工具声明使用 `@anybox/tool-api` 的 ToolDefinition，各协议 Loop 负责原生编码。通用 schema 校验只接受明确支持的子集，未支持的关键词在环境注册时拒绝；发行版内置工具的附加参数语义由 `/contracts` 验证，调用参数转换由 `/adapters` 完成。RunRuntime 在任何工具资源启动前验证完整调用批次、调用参数及是否确实声明，再按模型顺序串行分派。工具不读取原生可变状态，不持有凭据，也不自己决定 Run 终态。

协议管道在调用 Runtime 前进行纯名称/schema 预检：在原生调用 ID 合法、唯一且有界时，未知工具名和参数错误作为同 ID 的结构化 invalid-tool-request 反馈给模型，列出精确 availableTools 和适用 schema；合法同伴也收到 batch-rejected，整批不执行。每 Run 累计最多三批反馈，第四批终止，额度随 protocolCursor 跨恢复保留。不为未声明的名称补别名，不做模糊匹配或隐式副作用重试；损坏原生 JSON/ID，以及实际执行、存储或清理故障不进入此修正路径。详见[协议 Agent 注册表](../execution/protocol-agent-registry.md#准备与执行)。

Session 同事务接纳计算声明及恢复批次，[Computer Operations](../computers/computer-operations.md) 按需准备本机实例与 pinned-local 工作区，提交独立 [worker 执行器](../computers/worker-executor.md)。Bash、补丁、进程和文件工具使用必填的固定 workspacePath，`write_file` 和 `edit_file` 的嵌套写入同样传递此路径；原模型工具契约不增加路径参数。worker 不再为工具装配 Projects 兼容端口。独立消费者只需固定工作目录、提供所需图片能力并装配资源组件。Runtime 进程异常退出后，worker 保留工具与真实结果；worker 自身故障的未知副作用不重放。

`ToolCall`（兼容类型名 `OwnedCall`）分离 result、cancel 和 done：结果可早于资源退出；取消只发出请求；done 必须等待实际退出及清理。`exec_command` 提前返回后的进程由不透明调用方 scope 继续持有；Harness 将该 scope 绑定到所属 Run，正常模型结束也关闭 scope。新关闭操作统一为 tool-environment-cleanup，结果按环境聚合，不通过 `hasProcesses` 探测资源；已有 Computer 清理身份和原始进程回执仅在历史读取适配中复用。所有实际退出事实保存后才结算，清理失败不创建成功节点，取消不回滚已发生文件修改。

工具事实继续使用 tool-started、tool-observed、tool-failed 及 toolCalls，旧 bash-* / bashCalls 仅在读取边界归一化。旧会话的兼容计划工具返回完整列表形成持久观察，不建立独立后台任务。普通文件和补丁诊断可交回模型修正；存储、资源清理和依赖撤销仍阻止继续执行。

工具读图经注入的 `tools.images` 保存不可变 JPEG/PNG/WebP 原字节，工具只识别不透明 scope 与 `ToolImageRef`。Harness 的窄适配把它绑定到既有图片组件和所属 Session，Session 与工具观察同业务事务保留引用。协议 Loop 在文本工具结果后追加用户图片块和匹配资源引用；模型调用启动后才编码原图，base64 不进入持久历史。文本模型获得明确不支持结果。PTY、独立后台作业、PDF、notebook、联网搜索和子 Agent 未纳入当前库。

## 维护与验证

独立包测试为 `packages/tool-api/tests/validation.test.mjs`、`packages/computer-tools/tests/{independent-tools,apply-patch-domain,package-consumer}.test.mjs`，覆盖 schema 拒绝、独立 Nya 根、真实生产文件闭包和原生资源。可分别运行 `npm test --workspace @anybox/tool-api` 与 `npm test --workspace @anybox/computer-tools`。目录和进程测试位于 tool-catalog.test.mjs、process-tools.test.mjs，文件行为位于 file-tools.test.mjs，跨协议、图片、选择和生命周期集成位于 native-tool-library.test.mjs；已有工具循环、Apply Patch 循环及组件测试继续验证兼容。修改取消、资源所有权或清理时同步更新行为测试，完成后执行根 npm run check。
