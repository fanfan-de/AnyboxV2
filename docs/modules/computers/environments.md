# Computer 执行环境管理

[返回 Computer 模块](README.md) · [Projects](../sessions/projects.md) · [目录选择](../../project-directory-picker.md) · [部署](../../harness-server-deployment.md)

Computer 表示工具、进程与文件资源所在的执行环境。一个 harness server 可同时使用本机与多台远端电脑。这里的“本机”指服务所在电脑，它与客户端可以位于不同设备上。创建项目时选定主工作区，还可接入其他已批准电脑上的工作区。在新会话勾选额外工作区后，同一个 Run 可以按工具声明访问各自的 Computer。侧栏文件树继续读取主工作区。

文件读写、搜索、命令与图片读取是 Computer 提供的能力，项目目录是该环境中的 Workspace；Bash、文件夹或单个工具不分别建立环境。内部仍按文件、进程与补丁等资源拆分组件，共用环境身份及执行归属。

## 现有组件与资源归属

环境身份复用单元附着的 `attachmentId`，没有新增环境数据库、Nya 组件或 Context。`harness.unit-attachments` 拥有授权与历史，`harness.unit-transport` 拥有临时连接状态，[Worker 路由](worker-router.md)统一提供执行端口，[Computers](computers.md)持有逻辑资源、实际实例与使用引用，[Workspaces](workspaces.md)固定项目目录与实例。Models、Session 和 Run 的业务归属保持各自边界。

[environments.ts](../../../packages/app-harness/src/core/computer/environments.ts) 是 Computer 模块的纯投影函数：输入现有附着、连接状态、本机平台信息与已经收到的工具清单观察，输出公开环境列表，不执行网络请求或打开 worker 数据目录。本机报告来自客户端已接收的 `info` 内存观察，远端报告来自最近一次轮询携带的能力；没有报告时保留未知。组合根始终登记本机附着并装配惰性本机客户端；读取列表、创建 Session 或查看状态不因此启动 worker，实际计算调用才按需确认本机 worker。

## 接口与状态

认证后的 `GET /api/v1/apps/agent/computer-environments` 返回：

```json
{
  "defaultEnvironmentId": "local:computer",
  "environments": [
    {
      "environmentId": "local:computer",
      "origin": "local",
      "state": "approved",
      "unitId": "computer-local",
      "platform": "linux",
      "architecture": "x64",
      "connectionState": "on-demand",
      "toolSupport": { "state": "unknown" }
    }
  ]
}
```

列表只包含 Computer 附着，本机排首；远端平台与架构来自单元声明，未知时为 null。`state` 为 `pending`、`approved` 或 `revoked`；`connectionState` 为 `on-demand`、`connected`、`offline`、`pending` 或 `revoked`。本机的 `on-demand` 表示可按需确认，不声明进程已经运行；远端连接状态为观察时快照，不是未来执行保证。响应不带凭证、授权目录或私有能力扩展。实例能力声明 `computer-environments`，客户端网关只代理该拥有者侧读取接口，不开放单元认证路由。

### 工具支持清单

每台 Computer 由本机 worker 决定工具数量、名称、参数和执行逻辑。启动时可[装载自己的完整工具模块](../../computer-worker-management.md#装载本机工具模块)，也可使用[发行版按系统选择的工具](worker-executor.md#发行版按系统选择工具)。工具报告在命令名称旁标明 worker 声明的 Bash 或 PowerShell 7。两款应用按项目绑定的附着查询目录。同一 Agent 在不同电脑上可以看到完全不同的工具，同名工具也可以有不同参数。

[清单 v2](../../../packages/computer-protocol/src/manifest.ts) 含 `schemaVersion`、`revision` 和 `tools`。每项提供 `toolId`、`version`、`definition` 及其 SHA-256 摘要 `definitionHash`，还可声明本机依赖的工具 ID 和默认 `shell`（`bash` 或 `pwsh`）。工具按 ID 排序，可选的 `bundledHistory: true` 标记与工具列表一起计入修订摘要，最多 256 项、256 KiB。应用只接收数据，校验结构、名称、依赖和摘要，执行代码留在 worker。空目录明确表示零个工具。无效目录整份拒绝。

环境列表的 `toolSupport` 为 `{ state: 'unknown' }` 或 `{ state: 'reported', workerId, bootId, manifest }`。报告与连接状态、运行依赖、附着上限、[Agent 授权和偏好](../tools/execution-environments.md)各自独立。新会话按目标筛选并固定定义。Run 再核对目标和定义，模型只接收获准且满足依赖的声明。Shell 提示使用相应声明的实际调用名和结构化字段，远端描述仅作为工具定义发送。多工作区的前缀和目录分别固定。

发行版 worker 用 `bundledHistory` 声明支持[旧会话契约](../tools/README.md#工具选择和历史)。执行端与 worker 仅在对应的现行内置定义、版本和依赖与本机报告一致时，才接纳相应历史定义。旧工具仍按原 ID 核验附着范围和授权，历史定义不进入 `tools` 或新选择。自定义工具模块不启用此标记。

升级时先更新执行端，再更新 worker。旧 v1 清单只给出摘要和执行器，由旧内置契约核对并补全定义。无清单的旧协议沿用改名前的内置目录。尚未启动的本机发行版使用当前平台的内置目录。已报告的 v2 空目录不会被补成默认工具。

创建项目继续使用 `POST /projects {path, computerAttachmentId?}`。省略附着始终指向本机；显式附着的路径只在目标环境上解析，离线、越界或目录无效都拒绝登记，不向本机或其他远端重试。项目按规范路径与附着共同去重，名称、项目 ID 和历史绑定保持稳定。既有项目、已接受 Run 和恢复记录不会因默认环境改变而迁移或改绑。

## Web 流程

### 默认工作电脑

在[设置侧栏](../web/web-frontend.md#anybox-harness-设置)选定并连接 Agent 服务后，可在“工作电脑”下选择该服务已批准的电脑查看详情。离开此模块后，选择器重新显示该服务的默认电脑。点击“设为默认”后，浏览器才将 `environmentId` 保存在 `localStorage` 的 `anybox.default-computer.v1.${instanceId}` 中，按服务实例隔离。写入失败时只在当前页面内保留选择。服务端的 `defaultEnvironmentId` 仍为 `local:computer`。

[添加项目](../../project-directory-picker.md)时，默认工作电脑只用于预选主工作区所在电脑。未设置时预选服务所在电脑。已批准的电脑离线时保留预选并提示离线。若原电脑已移除、待批准或已撤销，必须手动选择可用电脑，不会自动换到另一台。为本次创建改选电脑不会改写偏好。

更改默认工作电脑不筛选已有项目，不迁移项目或会话，也不改变项目的额外工作区、Agent 工具授权或运行中的任务。

### 接入电脑

在“Agent 服务 → 电脑接入与工具来源”查看所选服务的电脑、连接状态和权限，生成一次性附着码或撤销远端附着。提供工具的一方通过[本机工具服务或 CLI](../../computer-worker-management.md)填写附着码并指定目录和工具上限。完成后刷新服务的电脑列表即可选用。本机由服务自动批准。

## 生命周期与兼容

不改变现有声明、摘要、附着 epoch、worker owner、实例代次与 scope 退出证明。观察断开不表示工具停止；已接受操作只向原 worker 查回，未知副作用不自动重放，也不因离线切换到另一环境。应用正常关闭仍取消并等待所属 Run，独立 idle worker 继续运行。

环境列表投影只显示当前观察到的报告。远端目标的工具查询优先使用当前认证连接，离线时可从附着能力记录读取最近一次已确认的清单，不能据此判断在线。过时轮询不能覆盖新 boot。查询工具和建立本机会话时可以只读探测已在运行的本机 worker，不会为发现目录启动新进程。

旧非空 `ANYBOX_COMPUTER_UNIT` / `ANYBOX_COMPUTER_ATTACHMENT` 会在启动配置校验时报错并给出移除指引。程序化调用仍传旧 `computerUnit` 或 Projects 的 `defaultComputerAttachmentId` 也明确拒绝，避免 JavaScript 调用方静默落到本机默认。部署时删除旧配置，再为新项目明确选择远端环境；历史项目与 Run 已持久保存的绑定保持原样。删除旧默认配置不会把原远端项目重建成本机项目。

## 其他环境的设计边界

Browser、外部服务连接与 Database 是未来候选，按共享资源身份、权限、状态和生命周期划分：浏览器环境拥有 context、登录态与页面；服务环境固定账号/租户、工作空间及凭据；数据库环境固定连接、schema、事务与查询资源。页面、文档和表是环境内资源。容器或 VM 可表现为不同 Computer 实例；Bash 和项目文件夹通常仍是 Computer 能力及工作区。本轮不为这些候选建立组件、接口或目录。当前 Models 是模型执行基础设施单元，尚未成为 Agent 可操作的工具环境；应用自有业务 SQLite 不因此开放为通用数据库工具。

## 验证入口

- [异构 Computer 端到端测试](../../../tests/native-computer-targets.test.mjs)验证两台独立远端 worker 的同名异参、Shell 提示、授权和实际分派。
- [原生工具库测试](../../../tests/native-tool-library.test.mjs)覆盖本机定义变更、历史保持及空目录。
- `tests/computer-environments.test.mjs`：只读投影、工具清单报告与未知状态、敏感数据过滤。
- `tests/computer-worker-router.test.mjs`：本机与两个真实远端 worker、默认本机、既有远端绑定及重装配，列表不启动本机 worker。
- `tests/remote-harness-server.test.mjs`：正式路由、认证、客户端网关白名单。
- `tests/project-directories.test.mjs`、`tests/computer-workspaces.test.mjs`：环境内项目身份、跨平台绝对路径、固定工作区绑定与失败不回退。
- `tests/harness-client.test.mjs`、`tests/project-directory-client.test.mjs`、`tests/units-client.test.mjs`：捕获连接与环境、状态加载失败、路径隔离、远端不调用本机选择与关闭等待。

完整检查为根 `npm run check`。受控本机多 worker 测试不等同于真实跨机器网络、系统凭据或各操作系统目录窗口验收。

### 2026-11-11 验证记录

Linux x64、Node.js 24.16.0 上 `npm run check` 通过类型检查、构建与完整测试：2123 项测试，2102 项通过、21 项按既有条件跳过、0 失败；`git diff --check` 与受影响文档的相对链接检查通过。多环境行为测试使用本机与两个独立远端 worker，覆盖各自工具执行、重装配保留绑定、离线与取消恢复。原有进程清理测试在未修改 HEAD 基线上复现 Linux TERM trap 隐式退出码 143，测试命令改为显式 `exit 0` 后继续验证真实退出屏障，运行时代码不变。

隔离浏览器宿主使用临时数据库、目录与内存凭据，验证默认本机、在线远端路径登记、离线错误保留环境和路径、待批准项禁选、本机与远端同路径项目并存及可见环境标签，以及环境设置的连接状态。验证后关闭宿主并回收临时数据；未对正在运行的用户实例或真实跨机器设备执行部署，也未验收真实系统目录窗口。
