# Computer Tools

发行版默认的受信计算机工具能力包，不依赖 Anybox Harness、Models、Session 或 Projects。调用方先固定工作目录，并用自己的不透明 scope 身份关联调用。

`/contracts` 提供[通用工具目录与历史契约](../../docs/modules/tools/README.md#工具选择和历史)、schema 和纯预检。`/adapters` 将模型调用转换为中立执行请求。这两个入口不加载 Nya、文件系统、进程或原生二进制。

`/environment` 提供默认目录、历史兼容和既有消费入口。通用目标身份、执行作用域与原调用恢复适配位于 [`@anybox/computer-protocol`](../computer-protocol/README.md)。[自定义 worker 工具](../../docs/computer-worker-management.md#装载本机工具模块)可独立定义自己的接口。

[Computer Runtime](../computer-runtime/README.md) 负责组装本机目录。本包的 Shell 和原生进程适配只构建目标系统版本。

执行入口 `/bash`、`/processes`、`/apply-patch`、`/files` 保留四个真实 Nya 组件及原服务名称。每个进程只有一个调用方拥有的根；Files 通过注入共享 Apply Patch 写入队列，图片仅通过 `tools.images` 的窄导入能力交给调用方。组件停止准入、取消并等待所有真实资源退出后才完成卸载。命令提前返回后的进程由 scope 持有，`scope.close().done` 等待它们全部退出。

工作目录是相对路径基准，不是文件系统沙箱；权限、目录绑定与调用接纳由调用方提供。工具仅报告执行事实，不读取或决定 Agent 任务状态。外部操作的耐久账本、查询原结果、恢复与重试属于调用方。

`/platform/process-runtime` 随包携带原生进程监督器；独立构建在开发机编译该包的目标二进制，安装快照不运行构建脚本。shell runtime 目录通过选项注入，既有显式 shell 环境变量保持兼容。测试运行 `npm test --workspace @anybox/computer-tools`。

`processRuntimeAvailable()` 核对当前加载包自己的 helper 平台元数据、普通文件及执行权限；`/files` 的 `searchRuntimeAvailable()` 检查自己解析的搜索二进制。两者都是不启动工具的只读运行条件检查，调用方可用于状态与准入，不构成未来执行成功或资源退出保证。
