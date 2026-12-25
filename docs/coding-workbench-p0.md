# 开发工作台 P0：原生探针

初次验证 2026-12-06，Linux 复核 2026-12-25。**P0 仍在验证中，尚未进入 P1 正式应用接入。**

[实施计划](coding-workbench-plan.md) · [旧能力与迁入对照](coding-workbench-capability-audit.md) · [P0 方向记录](../.agents/notes/proposed/architecture/2026-12-06-coding-workbench-p0.md) · [无认证验证记录](../.agents/notes/implemented/testing/2026-12-06-coding-workbench-protocol-probes.md)

## 已落地的范围

实现了开发期探针命令、Claude SDK 实验、Codex stdio JSON-RPC 实验及无认证的行为回归。用户确认暂无专用已登录配置后，新增 `--protocol` 模式，完成真实二进制的控制协议、零模型输入和退出验证。它们不注册 Anybox 应用、不打开业务数据库、不读取旧应用历史，不是生产 Provider 或新的 Nya 组件。

本轮实施采用独立技术身份 `coding-workbench`，工作名称“开发工作台”；正式对外品牌仍可调整。P1 的源码包使用 `packages/app-coding-workbench`，应用自己的业务库、资产、客户端连接和凭据 namespace 必须独立，不能复制旧应用的 Harness 数据库缺省值。目前尚未创建这个包。

初期 Codex 采用**每活动线程独占 app-server 进程**的接入方向，不建立跨线程共享池；Claude 先沿用每 Run 独占 Query/原生进程。两者都要固定 Provider 配置目录和原生会话身份。独占进程只缩小取消影响范围，仍不能替代真实后台任务与唯一写入所有权验证。

## 命令

```sh
# 默认仅读 SDK 元数据和可执行文件是否存在，不启动 CLI、MCP、hooks 或登录。
npm run coding-workbench:probe

# 无认证即可执行的真实原生协议验证，不发送用户消息或模型任务。
npm run coding-workbench:probe -- --protocol --timeout-ms 15000

# 显式启动真实二进制；自动生成临时项目及互相隔离的原生配置目录。
# 空配置不复制现有登录，因此通常只能通过初始化与退出部分。
npm run coding-workbench:probe -- --live --timeout-ms 15000

# 对单个引擎使用已经准备好的专用测试配置，路径必须为绝对路径。
npm run coding-workbench:probe -- --live --provider codex --codex-config /absolute/test/codex-config
npm run coding-workbench:probe -- --live --provider claude --claude-config /absolute/test/claude-config

# 参数与可执行文件、模型的显式覆盖：
npm run coding-workbench:probe -- --help

# 不需要认证或模型调用的行为测试：
npm run coding-workbench:test
```

默认 inspect 只读安装信息。`--protocol` 始终使用全新临时配置，不接受 `--live`、配置目录或模型参数的混用；可用 `--provider` 单独选择引擎，或显式指定可执行文件。它不提交模型输入，也不请求登录，但原生初始化仍可能执行自身的网络检查，因此不把它称为完全离线测试。

`--live` 的专用测试配置由使用者通过对应原生工具准备。探针不复制登录文件、不输出密钥、不发起登录、不修改 `HOME`，拒绝用户默认 `~/.claude` / `~/.codex` 配置目录。显式提供的配置必须专用于测试；其中原生设置和认证仍由原生工具拥有，探针不会删除它。环境中已有认证可由原生引擎使用，但环境值不进入报告。

`--live` 可能使用真实模型额度，工作区始终是新建的临时目录；不会在当前源码目录执行模型任务。两个引擎顺序执行。超时按每项原生操作计；SIGINT/SIGTERM 关闭后续准入并清理已启动进程。退出未知时停止余下探针，保留临时目录并在 JSON 中给出 `retainedDirectory`；只有已确认退出或根本未启动才删除自动创建的数据。

报告格式为 `schemaVersion: 1`，只包含版本、布尔值、计数、固定原因码及必要的保留目录，不含原生 session ID、对话、账号、认证、原始错误或工具内容。各检查区分 `passed / failed / blocked / not-tested`。`mode` 区分 inspect/protocol/live；`scopeStatus` 表示本次选定范围，退出码为 0 通过、1 失败、2 未满足条件，缺二进制/检查证据或中途取消均不能通过。`evidenceSource` 区分实际安装工具与单元测试注入的 controlled 提供方。

当前 `p0Status` 始终保持 `incomplete`，即使协议范围通过也不能覆盖模型与权限等剩余验收场景。需要纯 JSON 时直接执行 `node scripts/coding-workbench/run-probes.mjs --protocol`，避开 npm 的命令提示。

## 探针与退出边界

- Claude 使用本仓库精确依赖的 SDK，通过 `spawnClaudeCodeProcess` 持有独立 Unix 进程组。协议模式以不产生用户消息的异步输入流等待 `initializationResult()`，版本来自控制握手；stdin 整帧校验，仅允许 initialize 和 control_cancel_request，分块输入及 EOF/end 不能绕过。禁用探针的 hooks/MCP/插件/Skills。live 基础任务无工具，审批实验仅提供 Write，回执必须匹配本次指定文件；先保存随机标记，下一原生进程通过同一 session 回忆标记，才可报告续接通过。
- Codex 使用自己独立的 `CODEX_HOME` 与 stdio app-server，显式 `initialize` / `initialized`，固定临时 cwd，采用原生 read-only sandbox 和 untrusted 审批。首先核对两个新线程的不同身份与同一工作目录；后续模型完成与重启续接须验证助手回忆前轮随机标记。拒绝/取消审批绑定当前 thread、turn、item 及目标文件，不能借用别轮回执。
- Codex 协议模式仅允许 initialize、thread/start、thread/read、thread/loaded/list 请求，固定两个新线程并核对创建、读取和当前已加载身份；禁止 turn、command/exec、登录等请求。没有模型任务或跨进程续接事实。
- Codex JSON-RPC 有请求期限、单帧上限、有界事件窗口和出站缓冲上限。事件早于响应也可按游标补读；游标丢失明确失败。超时、断连或丢失响应不重新发送原请求。未知原生请求返回不支持，不自动批准。原生回调默认最多并发 32 个、同连接请求 ID 记录最多 1,024 个，调用者 pending/观察者分别最多 128 个；重复服务端请求 ID 拒绝再次调用 handler，超过上限失败关闭。这是开发探针的保守边界，不宣称原生协议普遍禁止已结束 ID 复用。
- 两套探针都等待直接子进程 close 与本次创建的进程组消失。先关闭协议/SDK，再按需要 TERM/KILL 自己的组；`result`、`turn/completed`、interrupt 回执或仅父进程退出都不等同于清理结束。报告的 `process-exit` 仅指这个已持有的直接进程和进程组，不涵盖脱离该组的后台工作。
- RPC 回调在关闭/异常时收到 AbortSignal，关闭有界等待已受理回调结束；即使 native 进程已经退出，回调仍挂起也返回 `cleanup: unknown` 并保留临时目录，关闭后不发送迟到回执。

Codex 的实验协议参考[官方 app-server 文档](https://developers.openai.com/codex/app-server/)，字段还与本机 `0.173.0-alpha.4.1` 的 `generate-ts --experimental` 产物核对。该产物为临时检查材料，不加入应用依赖，也不把 alpha 版本视为已确定的最低支持版本。官方描述中的后台终端查询和清理需要实验能力，单次清理响应本身不是全部所属工作退出的证明。

## 本机实际证据

### macOS arm64 初次验证

环境：macOS arm64，Node v24.22.3。真实运行使用新建空配置，没有复制现有登录或旧数据。以下结果不延伸为 Windows/Linux、远端或正式宿主角色验收。

本轮执行 `node scripts/coding-workbench/run-probes.mjs --protocol --timeout-ms 15000`：Claude 2.1.301 控制握手通过，提交用户消息为 0；Codex 0.173.0-alpha.4.1 握手、两个线程创建/读取/已加载身份核对通过，turn 请求为 0。两边进程及已受理回调均已退出，自动临时目录清理完成，`scopeStatus: passed`、退出码 0；模型完成、续接和审批仍为 `not-tested / model-probe-required`，`p0Status: incomplete`。Codex 仍需要终止其独占进程组，不记为 graceful 或共享进程退出证明。

下表为前轮空配置 live 的证据，用于区分认证失败与本轮零模型调用的协议验证：

| 项目 | 2026-12-06 的实际结果 | 含义 |
| --- | --- | --- |
| Claude SDK | 安装版本 0.3.301 | 与当前依赖一致；默认静态检查可识别。 |
| Claude native | SDK 平台包内 2.1.301，真实 init 确认 | PATH 中没有 Claude，SDK 的 native optional package 可用于显式实验。 |
| Claude 完成/续接/审批 | 原生 `authentication_failed`；其后未执行 | 固定原因码 `authentication-required`，不得报告真实任务与审批通过。 |
| Claude 进程退出 | 一个已启动进程及所属组确认退出 | 证明本次初始化/失败路径的收尾，尚未证明工具运行期间的退出。 |
| Codex native | ChatGPT bundle 内 0.173.0-alpha.4.1 | 握手确认；尚未确定生产兼容范围。 |
| Codex 初始化/线程 | 握手通过；两个不同线程均固定到临时 cwd | 未执行模型，不能作为双线程任务并行或互不干扰证据。 |
| Codex 完成/续接/审批 | `account/read` 报告需认证；未发送模型任务 | `completion` 为 blocked，后续为 not-tested。 |
| Codex 进程退出 | EOF 后需要终止所属进程组，最终确认退出 | 属于独占进程关闭路径；不能据此接入共享进程或宣布 graceful shutdown 通过。 |
| 临时数据 | 原生进程退出后已清除 | 用户配置和旧应用数据没有被复制或删除。 |

无认证回归覆盖默认不启动、协议模式方法/整帧限制、错误/原始内容不进入报告、重复/非法参数、请求关联、迟到事件、超时不重发、审批身份、上下文标记、输出上限、事件游标丢失、取消、崩溃不重连、卡住的 iterator/handler、重复回调、队列上限、迟到回复、迟到 spawn、直接子进程先退出而后代仍活动。还验证临时数据保留、显式配置保留和部分检查不得报告通过。测试使用受控 Query/真实 Node 子进程；通过不能代替真实模型与原生权限测试。

本轮 `npm run coding-workbench:test` 的 60 项测试全部通过；`npm run check` 完成类型检查、构建和浏览器资源图校验，2,592 项测试中 2,574 通过、18 按条件跳过、0 失败、0 取消。检查包含工作区已有标题栏改动，不将其作为本轮实现。

### Linux x64 复核与分发约束

2026-12-25 在 Linux x64、Node v24.23.0 上运行 `npm run coding-workbench:probe` 与 `npm run coding-workbench:test`。安装检查通过，60 项受控测试全部通过。随后仅保留 `PATH`、`HOME` 和 `LANG` 环境变量，在临时项目与空配置上执行 `node scripts/coding-workbench/run-probes.mjs --protocol --timeout-ms 15000`。

| 实测路径 | 结果 | 尚未证明 |
| --- | --- | --- |
| Claude Agent SDK 0.3.301 与平台包中的 Claude 2.1.301 | 控制握手通过，提交消息 0，进程退出 | 登录、模型执行、审批、原生续接 |
| PATH 中的 Codex 0.177.3 | 握手、两个独立线程的创建与读取、已加载身份核对均通过，发送轮次 0。清理结果为 `exited`、`forced: true` | 自然退出、真实任务互不干扰、后台工作退出 |

本次范围 `scopeStatus: passed`，临时数据清理完成，`p0Status: incomplete`。这两项结果没有覆盖正式应用安装或执行角色。

**分开发放 SDK 和原生程序的可行性。** 本机 `@anthropic-ai/claude-agent-sdk-linux-x64` 中的可执行文件为 267,955,384 字节（约 255.5 MiB），超过[应用目录单文件上限](../packages/host/src/package-management/directory-format.ts) 128 MiB。[产物脚本](../scripts/application-artifacts.mjs)会遍历与目标匹配的可选依赖，直接将该平台包随 SDK 打包会超限。

复测时将探针与 SDK 复制到仓库外的临时目录，仅链接 SDK 声明的三个 peer 依赖，不在该目录安装原生平台包。用 `--provider claude --protocol --claude <绝对路径>` 指向原平台包的同一个程序。握手报告来源 `explicit`、原生版本 2.1.301、零消息、进程已退出。该结果只证明 SDK 可以显式调用外部路径，独立安装的其他 CLI 版本与最终产物仍需分别验证。

## P0 剩余门槛

1. 专用已认证环境下，两引擎的真实完成、原生续接、审批拒绝与审批中取消通过；固定实际模型与协议版本证据。
2. 实现并验证审批允许、必要问答/认证 elicitation、启动中取消和原生崩溃。当前探针只自动拒绝审批，尚无这些覆盖。
3. 实际工具和原生后台任务的退出归属、可能脱离进程组的工作，以及同一原生 session 的唯一写入所有权。不能以 PID、超时或进程组实验取代这些证据。
4. 固定 Provider 实例/配置隔离、同目录串行的应用契约及最低支持版本；共享 Codex 进程留在后续独立范围，不阻塞采用独占进程的首版，但独占路径也须满足以上门槛。

证据齐全后按[实施顺序](coding-workbench-plan.md#13-实施顺序与阶段出口)进入 P1。旧 Claude Agent 已退役，是否导入旧数据见[旧应用退役与旧数据](coding-workbench-plan.md#12-旧应用退役与旧数据)。
