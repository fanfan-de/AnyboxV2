# Anybox Harness Code Mode 设计

[文档首页](README.md) · [Run](modules/execution/run.md#工具脚本) · [RunRuntime](modules/execution/run-runtime.md#工具脚本) · [脚本引擎](modules/execution/scripts.md) · [决策记录](../.agents/notes/proposed/feature/2026-12-21-harness-code-mode.md)

状态：阶段一（脚本引擎）和阶段二（Run 内置工具，含结果形状说明）已在 2026-12-21 实施，当前行为写在组件手册里。阶段三（按账本重放恢复）和阶段四（展示）没有实施，见[后续阶段](#后续阶段)。原计划的用户开关按用户的决定取消。这项功能还没有用真实模型跑过，见[未验证](#未验证)。

Code Mode 让模型写一小段受限的 JavaScript，在程序里把本次 Run 已有的工具当函数调用，自己处理中间结果，只把最终值交回模型。它减少模型往返，并让中间结果不进入模型上下文。做法参考 [OpenCode codemode](https://github.com/anomalyco/opencode/blob/dev/packages/codemode/README.md)，执行、授权和恢复按本仓库的约束重新设计。

本文只保留理由、范围和未完成项。已经实施的行为以组件手册为准：

| 内容 | 手册 |
| --- | --- |
| 何时提供这项工具、工具契约、结果形状说明 | [Run](modules/execution/run.md#工具脚本) |
| 程序里的工具调用怎样入账、授权、取消，以及进程重启后的处理 | [RunRuntime](modules/execution/run-runtime.md#工具脚本) |
| 程序的执行环境、限制、错误码、脚本进程和引擎身份 | [脚本引擎](modules/execution/scripts.md) |
| 嵌套调用的父引用和事件字段 | [Session](modules/sessions/session.md#受信执行记录端口)、[HTTP](modules/web/harness-http.md) |
| MCP 工具的结果说明、Computer 工具的结果 schema | [MCP 执行环境](modules/tools/mcp-environment.md#工厂与资源所有权)、[工具模块](modules/tools/README.md#独立包与环境接入) |
| 持久格式的变化 | [当前持久格式](modules/README.md#当前持久格式) |

## 范围

首期不做：并行执行嵌套调用、用 `search()` 按需发现工具来替代全量声明、脚本中途让出后由模型续跑或终止（Codex 和 OpenClaw 的 `exec` 加 `wait`）、把脚本内工具返回的图片带回模型、在脚本里调用 Skill 工具和 `ask_user`、在多次脚本调用之间保留变量（REPL 式会话）、Personal Agent 接入。

首期不减少工具声明占用的 token：`run_tool_script` 和其他工具并存，收益只来自更少的模型往返和不进上下文的中间结果。

## 放置

`run_tool_script` 是 Agent 服务里 Run 的内置工具，和 [`ask_user`](modules/execution/run.md#向用户提问)、Skill 工具走同一条路径。Computer worker 不改。

- 脚本要组合的是本次 Run 的全部工具。MCP 连接和凭据只在执行端，[worker 不装配](modules/tools/mcp-environment.md)，每台 worker 也只知道自己的目录。
- [worker 拨出协议](modules/computers/worker-dialout.md)只有 `info`、`claim`、`submit`、`get`、`query`，都由 Agent 服务发起。脚本放在 worker 就要新增反向调用，让权限受限的远端设备去驱动别的电脑和 MCP。
- 授权准入和意图、观察账本在 Agent 服务。嵌套调用必须逐条经过它们，才能在故障后按原操作查回。
- 脚本本身只有纯计算和工具调用。只用 MCP 的 Run 不应为此激活一台 Computer。

需要在电脑上做的重计算，由脚本调用 `exec_command` 完成，那仍然是 worker 的工具。比较过的其他做法见[决策记录](../.agents/notes/proposed/feature/2026-12-21-harness-code-mode.md#备选方案)。

查阅过的同类实现都把工具分派留在宿主一侧，没有把编排脚本放在工具执行端的。自托管的 harness（Codex、Claude Code、OpenCode、goose、OpenClaw、LangChain Deep Agents）在自己一侧的内嵌引擎里执行脚本；托管平台（Anthropic API、Cloudflare）在平台沙箱里执行，再把工具调用传回持有凭据的应用。逐项对照和来源见[决策记录](../.agents/notes/proposed/feature/2026-12-21-harness-code-mode.md#同类实现的脚本运行位置)。

## 默认提供，没有开关

用户在 2026-12-21 决定：这项工具默认打开，不做开关。原计划先用受信配置 `AgentDefinition.toolScripts` 控制，再做成“Agent 工具”里的用户设置；这两步、对应的 `harness_agent_tool_settings` 列和 `/instance` 能力都不再做。

由此带来两点：

- 是否提供只取决于[准入条件](modules/execution/run.md#工具脚本)。部署里没有可用的独立 Node.js 时不提供，其余行为不变。
- 升级后，已有会话的第一次 Run 多了一项函数声明，托管工具指纹变了，这一次不能沿用原生续接，改用应用历史重新编码。这和 `ask_user` 的声明变化相同，只发生一次。

## 结果形状

模型直接调用工具时可以先看结果再决定下一步，写脚本时必须在看到结果之前就知道它的形状。这是这项功能能否见效的最大风险，同类实现都向模型提供带输出类型的签名。用户在 2026-12-21 确认要补这一块。实施时的几个取舍：

- **形状从哪里来。** [`ToolDefinition`](../packages/tool-api/src/index.ts) 只有输入 schema。Computer 工具的结果 schema 写在工具包里，和工具一起维护，并有测试用真实调用逐个核对。MCP 工具保留服务端给出的 `outputSchema`；没有给的只能说明共同的外层结构。自定义环境的工具没有来源，不描述。
- **不放进工具说明。** 有报告称 OpenAI 和 Azure 的 Chat Completions 拒绝超过 1,024 个字符的函数说明。这只来自论坛和第三方错误库，没有在官方文档里找到；九项默认工具的形状约 2,200 个字符，放不进去。
- **不改各工具自己的说明。** 工具定义是会话固定的快照，参与版本和授权核对；改它会让已有会话的工具全部失配。
- **随用户文本发送，上下文里已经有就不再发。** 位置和 Skill 上下文相同。续接同一个原生上下文，或用应用历史重建上下文而历史里已经带着同一份说明时，只保存说明的哈希、不重复全文；从压缩摘要开始时再发一次，因为摘要替换了带着说明的那一轮。这样既不每轮重复，又不会在压缩后丢失。
- **只是描述。** 不按它校验结果，工具返回了别的形状时程序照常得到真实结果。

没有解决的部分：MCP 工具的调用名是 `mcp_<连接>_<工具>_<24 位摘要>`，写在代码里容易出错；多数 MCP 工具不给 `outputSchema`，结果是需要再解析的文本块。脚本内按连接分命名空间没有做。

另一种缓解办法是在多次脚本调用之间保留变量：模型先把结果取进变量、查看一小部分，再写下一段处理它。LangChain 可按配置这样做，goose 每次调用后丢弃状态。代价是脚本进程和其中的变量要长期持有，并在 Agent 服务重启后恢复。首期每次调用都从零开始。

## 脚本引擎

程序由 Node.js 自带的 V8 执行，运行在 Agent 服务为这次调用启动的脚本进程里。它必须没有任何环境权限，只能通过宿主给的一个入口调用工具，原因有两个：

- 副作用只有全部经过这个入口，逐条入账、取消等待和按账本重放才成立。
- Run 没有接入服务所在电脑时，程序不能因此得到那台电脑上的权限。Agent 服务进程还持有业务库、系统凭据访问和 MCP 连接。

服务所在电脑作为本机 Computer 接入时，模型本来就能在上面执行命令。这时这条边界保护的是账本，不是那台电脑。

用户在 2026-12-21 先后确认了四点：用 V8 执行脚本；脚本与 Agent 服务隔开；隔开的方式是线程内的语言级隔离，不引入需要编译的组件；这个线程放进每次调用单独启动的脚本进程。第四点来自前三点确认之后的实测：线程直接放在 Agent 服务进程里时，一段耗尽内存的程序会让整个服务进程中止。其他做法的实测和未采用的原因见[决策记录](../.agents/notes/proposed/feature/2026-12-21-harness-code-mode.md#备选方案)。

### 每一层为什么不能省

[四层结构](modules/execution/scripts.md#四层结构)的每一层都有实测依据，数据写在[决策记录](../.agents/notes/proposed/feature/2026-12-21-harness-code-mode.md#验证)：

- **进程不能省。** V8 在某次内存分配经回收后仍然不够时，会直接中止所在的整个进程，线程的堆上限拦不住这种情况。用 40 段耗内存的程序实测，线程直接放在服务进程里时，Node.js 24 有 15 段、Node.js 22.13 有 14 段、Electron 44 有 9 段让服务进程中止，其中有把字符串拼成一个大字符串、按长度建数组、给对象加几百万个键这类普通写法。放进脚本进程后，40 段在两个 Node.js 版本上都没有影响服务进程。
- **线程不能省。** 程序直接跑在脚本进程的主线程上时，Agent 服务被强杀后，一段死循环的程序会一直占着处理器。有线程时，脚本进程在 21 到 24 毫秒内自行退出。
- **空上下文不能省。** 语言级隔离靠检查程序文本来拦截动态导入，引擎增加新语法时可能漏掉：`ses` 在 2026-12 发布的 2.3.1 和 2.4.1 修的就是 `import.source()` 这一处。实测用 2.3.0 时，放在线程自身环境里的程序用这个写法让宿主加载了磁盘上的文件；放进空上下文后，同一段程序得到 `ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING`。
- **只用 `node:vm` 不够。** 只要有一个宿主对象进入上下文，程序就能经它的 `constructor` 回到宿主。

依赖是 `ses` 2.4.1，Apache-2.0，纯 JavaScript，连同 3 个 `@endo` 包安装后约 5 MB。

这几层挡不住 V8 自身的漏洞。程序越过语言级隔离后仍在脚本进程里，受权限模型和空环境变量限制；但 Node.js 文档说明权限模型不是防恶意代码的安全边界，它也不限制网络。`ses` 的安全说明写明它仍在开发和安全评审中，只对最新分支发布安全修复，所以要跟进它的版本，升级 Node.js 时重跑引擎测试。

### 脚本运行时

脚本进程用 [`resolveBackgroundRuntime()`](../packages/app-harness/src/core/platform/runtime-path.ts) 找到的独立 Node.js 启动，和本机 Computer worker 用的是同一个：

| 部署形态 | 脚本运行时 |
| --- | --- |
| Agent 服务跑在 Node.js 上 | 服务自己的 Node.js |
| 从源码启动的桌面版 | 启动开发脚本的 Node.js，或 `ANYBOX_DEVELOPMENT_NODE_EXECUTABLE` 指定的那个 |
| 打包后的桌面版 | 随包运行时目录里的 Node.js。目前成品没有带这个目录，见[待办 D-03](harness-todo.md#8-在宿主侧推进harness-受其约束的发行事项)；在它完成之前，成品里不提供这项工具 |

设置了 `ANYBOX_RUNTIME_DIRECTORY` 时，三种形态都用该目录里的 Node.js。桌面版的 Agent 服务跑在 Electron 的 `utilityProcess` 里，成品关闭了 Electron 的 RunAsNode，不能拿 Electron 自己当 Node.js 用。背景见[本机 Node 与可选工具运行时](native-platform-support.md#本机-node-与可选工具运行时)。

### 实测得出的硬性要求

- **宿主和上下文之间只传字符串、数字和布尔值。** 宿主交给上下文的函数只留在引导代码的闭包里，不抛错也不返回值；工具参数和结果以 JSON 文本往返，在上下文里解析。
- **删除类型化数组、`ArrayBuffer` 和 `DataView`。** 它们的内存完全不计入线程的堆上限，实测 32 MiB 上限下程序分配了 512 MiB。
- **删除 `eval` 和 `Function`。** 程序不需要在运行时生成代码。删除后，经普通函数、异步函数和生成器的原型取构造器的写法都抛错。
- **不提供当前时间、随机数和定时器。** 程序的输出只取决于程序文本、工具结果和引擎身份，这是按账本重放的前提。
- **对程序隐藏调用栈。** 引导代码用隔离库留给它的 `getStackString` 取行号，程序自己读到的是空字符串。
- **脚本进程用过即弃。** 实测进程在拿到结果后 23 毫秒内退出，取消后 9 到 15 毫秒退出；程序空转期间 Agent 服务主线程定时器的最大延迟为 17 毫秒。
- **退出的证明用进程的 `exit` 事件加错误输出读完，不用 `close` 事件。** Agent 服务一侧关闭进程间通道之后，Node.js 不再为这个子进程发出 `close`。

`lockdown()` 的选项是 `overrideTaming: 'severe'`、`localeTaming: 'unsafe'`、`errorTaming: 'safe'`、`consoleTaming: 'unsafe'` 和 `reporting: 'none'`。第一项让程序可以给普通对象的 `constructor`、`toString` 这类键赋值，默认设置下这样写会抛错。第二项保留按区域的排序和数字格式化，`Intl` 对象本身不提供。后三项对程序隐藏调用栈，并让隔离库不替换上下文里并不存在的 `console`、不向它报告。

### 程序文本与语言版本

隔离库拒绝含 `import(`、`import.`、`<!--`、`-->` 或独立 `eval(` 的程序文本，写在字符串和注释里也一样。它另有选项把这些写法改写后放行，实测它连字符串的内容一起改了，所以不用。这条限制写进了工具说明。

语言版本随脚本运行时变化：Node.js 22.13 是 V8 12.4，Node.js 24 是 V8 13.6。同一段程序用到较新的语法时，可能只在较新的运行时上通过。实测两个版本上整套引擎测试的结果完全一致。

桌面版的 Agent 服务自己跑在 Electron 的 V8 15.2 上，语法预检和脚本运行时的 V8 版本可能不同。预检放过而脚本运行时不认识的写法，会在求值时以 `script-syntax` 返回，这时没有行号。

### 限制的取值

[各项限制](modules/execution/scripts.md#限制)是首期常量，没有按真实使用校准。几点实测背景：

- 执行时间按墙钟计，V8 没有可用的步数计数。接近上限的程序两次执行可能在不同位置超时，这影响[阶段三](#阶段三按账本重放恢复)的重放。
- 堆上限不是硬上限：实测 64 MiB 上限下，脚本进程的常驻内存最高到过约 0.8 GiB，随后才结束或正常返回。实测中代替 Agent 服务的那个进程，常驻内存没有超过 57 MiB。
- 每次调用的固定开销约 0.17 秒：实测从启动脚本进程到拿到结果中位 169 到 184 毫秒，其中加载隔离库 37 到 42 毫秒，`lockdown()` 18 到 20 毫秒，其余是进程和线程的启动。提前准备好下一个脚本进程时降到 13 到 15 毫秒，首期不做。一个空载的脚本进程约占 77 MiB 常驻内存。

引擎接口不暴露进程和线程，第三方类型不越过组件边界：以后要换成远端沙箱或别的引擎，RunRuntime 不用改。引擎放在 `packages/app-harness/src/core/script/`，Personal Agent 要用时再抽成基础包。

## 嵌套调用与账本

程序里的每次工具调用是一条独立的耐久操作，规则见 [RunRuntime](modules/execution/run-runtime.md#工具脚本)。几条规则的理由：

- **身份由脚本调用和序号派生，不随机生成。** 接管方只凭脚本调用的操作 ID 就能逐个找到它登记过的嵌套调用，不需要另存一张清单。
- **基础设施失败不交给程序。** 工具不可用、超时、被取消或结果未知时直接终止程序并让 Run 失败，避免程序吞掉未知结果后继续产生副作用。
- **串行。** 协议 Loop、RunRuntime 和 worker 的 Run 队列现在都是串行的；按发起顺序执行也是重放的前提。
- **程序自己结束时不取消在途调用。** 那次调用已经发出，等它提交真实观察；只有取消 Run 才取消它。
- **嵌套调用的意图和模型直接调用时形状相同。** 原计划给意图加 `script: { operationId, index }`，实施时没有加：ID 的派生规则已经表达了这层关系。

## 后续阶段

每个阶段单独可交付，结束时通过根 `npm run check`。阶段一、二已完成；原阶段五（用户开关）取消。

| 阶段 | 改动范围 | 验收结果 |
| --- | --- | --- |
| 三 重放恢复 | RunRuntime 的重放路径、引擎身份核对 | 在嵌套调用登记前、发送后、观察提交前三个位置对 Runtime 进程发送 SIGKILL：Computer 上每条命令只执行一次并继续完成；MCP 在途调用记为未知且不重发；worker 被杀时保留未知结果；意图不一致时不产生新调用 |
| 四 展示 | Web 工具轨迹与脚本视图、CLI 输出 | 嵌套调用显示在脚本调用之下；脚本调用显示程序文本、日志和返回值；刷新和重连后历史一致；多工作区别名与目标显示正确 |

是否投入这两个阶段，取决于[真实模型评估](#待确认事项)。

### 阶段三：按账本重放恢复

现在进程异常退出后，没有观察的脚本调用以 `tool-unavailable` 结束，Run 失败。阶段三改为从头重放程序，用账本里已有的结果代替真正的调用，直到追上中断的位置：

| 接管时的账本状态 | 现在 | 阶段三 |
| --- | --- | --- |
| 脚本调用已有观察 | 复用原结果 | 同左 |
| 脚本调用有意图、无观察 | 以 `tool-unavailable` 结束，不重跑程序 | 引擎身份与准入时一致则从头重放程序 |
| 重放到已有观察的嵌套调用 | 不适用 | 核对意图一致后直接取账本结果，不触达工具 |
| 重放到有意图、无观察的嵌套调用 | 只查回原操作，不重发 | 按[现有规则](tool-environments.md#执行取消与恢复)：Computer 以 `resuming: true` 查回原操作；MCP 和其他未声明原操作查询的环境记为未知，脚本终止，Run 失败 |
| 重放出的调用与账本里同序号的意图不一致，或程序正常结束时账本里还有没重放到的调用 | 不适用 | 不发出任何新调用，Run 以状态错误失败 |
| 重放在用完账本里的调用之前超出执行时间或内存上限，或脚本进程意外退出 | 不适用 | 脚本调用以 `script-limit` 或 `script-engine-failed` 结束，不发出新调用；账本里已有的嵌套调用保留 |
| 引擎身份与准入时不同 | 不适用 | 不重放，以 `tool-unavailable` 结束 |

程序的执行状态不落盘，V8 也没有可以跨进程恢复的执行快照。恢复只依赖已有的意图和观察记录。被程序拒绝的调用（名称或参数不合法）不登记，重放时要由同样的校验再次拒绝，这依赖固定的工具声明。

### 阶段四：展示

HTTP 事件已经把 `parentRequestId` 交给客户端。现在的 Web 和 CLI 不认识这个字段，把嵌套调用显示成普通的平级工具调用，脚本调用本身显示为一次带 `code` 参数的普通工具调用。阶段四让 Web 把嵌套调用收在脚本调用下面，CLI 的交互输出给嵌套调用加缩进。

## 待确认事项

用户已经确认的方向：脚本引擎的四点（见[脚本引擎](#脚本引擎)）、开始实施、默认打开且不做开关、补结果形状说明。用 `ses` 实现、加一层空上下文、删除类型化数组和 `eval`、脚本进程的启动方式、结果形状说明的生成和发送方式，是协作者在这些方向内作出的实施决定，没有逐项向用户确认。

打包后的桌面版要等随包的 Node.js 才提供这项工具。这是用户确认脚本进程时已经写明的代价。

下面两项提出过，用户没有回答，实施时按协作者的建议处理：

- **首期范围。** 按[范围](#范围)一节实施：串行、和其他工具并存、不带图片。
- **阶段二之后是否先做真实模型评估，再投入阶段三、四。** 协作者建议先评估，所以这次只做到阶段二。Anthropic 公布的数字显示收益集中在多次读取再汇总的任务，逐步判断的任务没有收益、成本略增。评估不理想时，重放恢复和展示的投入可以省下。

## 未验证

- 只在 Linux x64 上测过：Node.js 22.13.0 和 24.22.3。Windows 和 macOS 没有测，包括终止进程、进程自行中止时的退出码和进程间通道；桌面版目前只发 macOS arm64。
- 从 Electron 的 `utilityProcess` 里启动独立 Node.js 的做法，只用选型阶段的原型测过，没有用入库的引擎代码重测。
- 打包后的桌面版没有测。成品里没有随包的 Node.js，这项工具在那里不会提供。
- 没有用真实模型跑过：模型是否会在合适的时机使用这项工具、结果形状说明是否够用、写出的程序撞上文本限制的频率，都不知道。四种协议的测试用的是模拟的模型服务。
- 1,024 个字符的函数说明上限没有向真实提供方验证过。
- 脚本进程常驻内存的硬上限没有做。它的主线程空闲，可以定时查看自己的常驻内存并在超限时结束进程，这个做法没有测；单次很大的分配它也拦不住。
- 脚本进程因内存自行中止时，系统可能按自身设置留下崩溃转储，没有评估。
- 执行时间、堆上限和并发数的取值没有按真实使用校准。
- 隔离只按决策记录里列出的写法测过，没有做过专门的安全评审。

## 相关依据

- [RunRuntime 的操作屏障与内置工具分派](../packages/app-harness/src/core/run/runtime-component.ts)
- [内置工具声明顺序](../packages/app-harness/src/core/run/builtin-tools.ts)、[工具脚本的准入函数](../packages/app-harness/src/core/run/scripts.ts)、[结果形状的生成](../packages/app-harness/src/core/tool-environments/results.ts)
- [操作意图、观察与工具事件](../packages/app-harness/src/core/session/sqlite-records.ts)、[事件格式](../packages/app-harness/src/core/run/execution.ts)
- [环境注册表的执行与恢复入口](../packages/execution-environments/src/catalog.ts)
- [Computer worker 的取消、清理与故障边界](modules/computers/worker-executor.md#取消清理与故障边界)、[MCP 的执行、取消与恢复](modules/tools/mcp-environment.md#执行取消与恢复)
- [Web 工具轨迹](../packages/app-harness/src/web/tool-trace.ts)、[HTTP 事件投影](../packages/app-harness/src/http/handler.ts)
- [引擎行为测试](../tests/script-engine.test.mjs)、[工具脚本行为测试](../tests/tool-scripts.test.mjs)
- [Tetral 文章中的 Code Mode 段落](references/tetral-the-next-scaling-problem.zh-CN.md)
