# Agent Note: Anybox Harness Code Mode

Status: proposed

## 问题

模型每调用一次工具，结果都要回到模型上下文，再由模型发起下一次调用。需要连续读取、筛选或汇总多个工具结果的任务，会消耗多轮模型往返，中间结果也全部计入上下文。[工具库](../../../../docs/tools-library-design.md)原先把“通用脚本编排”列为尚未接入。

用户在 2026-12-21 询问 Code Mode 应该怎样实现、对应的工具做在 Computer worker 还是 Agent 服务，随后要求制定一版计划，并追问脚本在哪里运行、同类产品怎么做。同一天用户就脚本引擎作了四次决定，之后要求开始实施，见下一节。

## 方向

设计理由和未完成项写在 [Code Mode 设计](../../../../docs/code-mode-design.md)，已实施的行为写在组件手册。本节按来源分开写。

### 用户确认的方向

2026-12-21，按先后：

1. 用 V8 执行脚本。此前的计划草案用编译成 WebAssembly 的 QuickJS，用户了解两者的差别后决定改用 V8。
2. 脚本与 Agent 服务隔开，不采用 Node.js 自带、不隔离的 `node:vm` 做法。
3. 协作者报告现成的独立 V8 组件 `isolated-vm` 在桌面版内置的 Electron 里会让进程中止之后，用户在三个选项里选了“仍用 V8，线程内隔离”，没有选自己维护补丁版组件，也没有选回到 QuickJS。选项里写明的代价是：程序文本不能含 `import(`、`<!--`、`-->` 等写法，不能用类型化数组，每次调用多约 0.1 秒，隔离强度比独立引擎弱一档。
4. 把这个线程放进每次调用单独启动的脚本进程。用户作第三项决定时，协作者只测过两种耗内存的写法；之后补测发现，线程直接放在 Agent 服务进程里时，一段耗尽内存的程序会让整个服务进程中止，见[验证](#验证)。协作者报告了这个发现并提出改法，用户确认采用。提问时写明的代价是：每次调用的固定开销从约 0.1 秒变成约 0.17 秒；脚本进程要用独立的 Node.js 启动，打包后的桌面版目前没有带，在随包的 Node.js 完成之前那里没有这项工具。同一次提问还问了是否接受后一项代价，并给出改回 QuickJS 这条不需要独立 Node.js 的路。用户的答复是选择隔开的做法，没有单独回答这一问。协作者据此记为接受这项代价、不改回 QuickJS，并在回复里向用户写明了这个理解。
5. 开始实施。
6. 这项工具默认打开，不做开关。此前的计划是先用受信配置控制，再做成按 Agent 的用户设置，默认关闭。
7. 给工具补上“返回结果长什么样”的说明。协作者把它列为待确认事项，并写明没有它模型容易猜错结果格式，用户答复需要。

### 提出过、用户没有回答的事项

协作者在同一次提问里还列了两项，用户没有回答，实施时按协作者自己的建议处理：

- **首期范围。** 串行执行、和其他工具并存、脚本内工具返回的图片不带回模型。按此实施。
- **阶段二之后是否先做真实模型评估，再投入重放恢复和展示。** 协作者建议先评估，所以这次只做到阶段二。

### 协作者在这些方向内的实施决定

没有逐项向用户确认。

脚本引擎：

- 语言级隔离用 `ses` 2.4.1 的 `lockdown()` 加一个 `Compartment`。
- 在线程和隔离库之间加一层空的 `node:vm` 上下文。起因是 `ses` 在 2026-12 修过一处经新语法到达宿主模块加载器的漏洞，用 2.3.0 复现后确认这一层能在宿主一侧挡住它。
- 宿主和上下文之间只传原始值；全局对象按白名单保留；删除类型化数组、`ArrayBuffer`、`DataView`、`eval` 和 `Function`；对程序隐藏调用栈；语法错误在 Agent 服务一侧预检。
- `lockdown()` 的选项、各项限制的取值和引擎身份的组成。
- 脚本进程每次调用新建一个，用过即弃，不做常驻进程；同时存活的数量设上限。
- 脚本进程的主线程只转发消息，和 Agent 服务的连接断开时结束整个进程。
- 脚本进程以空的环境变量和 Node.js 权限模型启动；入口代码作为启动参数传入，线程代码和隔离库的脚本文本经进程间通道发送，不读磁盘文件。
- 找不到独立的 Node.js，或它的版本低于 22.13 时，不提供这项工具。
- 引擎身份在第一次有 Run 需要时才向脚本运行时取一次，不在组件启动时取。
- 脚本进程退出的证明用 `exit` 事件加错误输出读完。原计划等 `close` 事件，实测 Agent 服务一侧关闭进程间通道后 Node.js 不再发出它。

Run 内置工具，这些是计划里的做法，用户说开始时没有逐项讨论：

- 做成 Agent 服务里 Run 的内置工具 `run_tool_script`，和 `ask_user`、Skill 工具走同一条路径。Computer worker 不改。
- 脚本里的每次工具调用是一条独立的耐久操作，ID 由脚本操作 ID 和序号派生，走现有的授权准入和意图、观察屏障。串行。
- 工具不可用、超时、被取消或结果未知时终止程序并让 Run 失败，不把这类失败交给程序处理。
- 进程异常退出后，没有观察的脚本调用以 `tool-unavailable` 结束，不重跑程序。
- 接受 Run 时的引擎身份和执行时不一致时，这次调用返回 `script-engine-failed` 的结果，Run 继续，模型可以改为直接调用工具。

结果形状说明：

- Computer 工具的结果 schema 写在 `@anybox/computer-tools` 里，和工具一起维护。MCP 工具保留服务端的 `outputSchema`，放在工具版本之外。自定义环境的工具不描述。
- 说明随本轮用户文本发送，位置和 Skill 上下文相同。模型的上下文里已经有同一份时不重复，判断办法是父 Run 记录的说明哈希相同，或重建上下文所用的应用历史里已有同样的全文。
- 整份说明上限 8,000 个字符，只是描述，不校验结果。
- 工具说明控制在 1,024 个字符以内。

其他：

- 取消开关后，`AgentDefinition.toolScripts`、`harness_agent_tool_settings` 的新列和 `/instance` 的 `tool-scripts.v1` 能力都不做。
- 组合根增加可选的 `scriptRuntime`，原样传给脚本引擎组件。测试夹具用它代表没有脚本运行时的部署。

### 已完成与剩余

- 已完成：脚本引擎组件、Run 内置工具、结果形状说明、组件手册。
- 剩余：按账本重放恢复、Web 和 CLI 的展示，见[待办清单](../../../../docs/harness-todo.md#9-工具脚本code-mode)的 H-16、H-17；真实模型评估和其他平台的验证是同一清单的 V-05、V-06。
- 这篇记录因此留在 `proposed`。

## 备选方案

- **把脚本执行放在 Computer worker。** worker 只知道自己的工具目录，MCP 连接在执行端；拨出协议没有 worker 发起的调用，需要新增反向通道，让权限受限的远端设备驱动其他电脑和 MCP；嵌套调用也无法逐条进入 Agent 服务的授权和操作账本。未采用。
- **做成一个保留的工具环境，像 `model-search` 那样经授权和偏好开启。** 能复用现有设置界面和撤权语义，但环境的执行入口无法回到 RunRuntime 分派其他工具，还要在两款应用共用的注册表里再加一处特判。未采用。
- **只用 `node:vm`（原生 V8，与宿主同一个 isolate）。** Node 文档说明它不是安全机制。实测放进线程后，只要向上下文放入一个宿主函数，程序一行代码就在宿主上执行了 shell 命令并读到宿主文件。副作用可以绕过操作账本，逐条入账、取消等待和按账本重放都不再成立。用户的第二项决定排除了它。
- **线程直接放在 Agent 服务进程里，不另起进程。** 这是用户作第三项决定时的做法，整套引擎测试在三种运行环境下都通过。补测 40 段耗内存的程序时，Node.js 24 有 15 段、Node.js 22.13 有 14 段、Electron 44 有 9 段让所在进程中止，在真实的 Electron `utilityProcess` 里也复现了。这些程序里 V8 打印 `Reached heap limit` 或 `CALL_AND_RETRY_LAST` 后中止了整个进程，线程的堆上限没有拦住。用户的第四项决定改为放进脚本进程。只在打包后的桌面版里退回这个做法，可以不等随包的 Node.js，但那里的服务进程同样会被中止，未采用。
- **程序直接跑在脚本进程的主线程上，不用线程。** 启动更快，中位 113 到 133 毫秒。但 Agent 服务被强杀后，死循环的程序 3 秒后仍在运行：主线程被程序占着，处理不了连接断开。未采用。
- **一个常驻的脚本进程，每次调用在其中开一个线程。** 没有实测。一段程序让进程中止时，同一进程里其他 Run 的脚本会一起结束。未采用。
- **`isolated-vm`（原生 V8，独立 isolate）。** 在 Node.js 上边界和速度都好。在桌面版的 Electron 44.5.1 里，发布版编译不过，补上接口差异后在创建 isolate 时中止进程；要再改两处才能通过全部测试，其中一处依赖 Node 的内部符号，而且每次升级 Electron 都要重新验证，macOS 上没有验证。它是需要编译、按 Node ABI 发布预编译文件的组件，README 写明处于维护模式，并要求 Node.js 20 以上加 `--no-node-snapshot`。它同样拦不住内存中止：9 段耗内存的程序里有 2 段让进程中止。用户在第三项决定里没有选它。放进脚本进程后它不再受 Electron 影响，其余代价不变。未采用。
- **只用 SES，放在线程自身的环境里，不加空上下文。** `ses` 2.3.0 在 Node.js 24.22.3 上实测，程序用 `import.source()` 让宿主加载了磁盘上的文件。2.4.1 已在文本检查里拦住这个写法，但引擎以后增加别的导入语法时会再出现同类问题。未采用。
- **编译成 WebAssembly 的 QuickJS。** 用户决定用 V8 之前的计划。它不需要独立的 Node.js，线程放在服务进程里也安全：内存上限由 `WebAssembly.Memory` 硬性限定，超限是程序内可捕获的异常，不会中止进程；程序拿不到宿主对象是结构性的。代价是同样的计算慢 2.5 到 13 倍，没有 `Intl`。用户选择了 V8；作第四项决定时协作者再次给出这条路，用户仍选择 V8 加脚本进程。
- **直接使用 OpenCode 的解释器 `psychoscript`。** 0.20.0 版本对 `effect` ^4.1.0 有 peer 依赖，`effect` 4.2.1 解包后 79 MB；语言是自研的 JavaScript 子集，不支持的语法要靠持续补齐。未采用。
- **自己写受限子集解释器。** 没有新依赖，执行步数和确定性完全可控，但要长期维护语言覆盖，还要自己防止宿主对象通过原型链泄漏。未采用。
- **保存执行状态的快照来恢复。** OpenCode 的快照只能在同一解释器构建上恢复，等于引入一种无法迁移的持久格式；V8 没有可以跨进程恢复的执行快照。未采用。
- **把脚本放进远端沙箱，再把工具调用传回来。** Anthropic API 和 Cloudflare 使用平台托管的沙箱。隔离更强，但要多管理一套远端基础设施和传回协议。首期不采用；引擎接口不暴露进程和线程，以后可以替换。
- **打包后的桌面版由 Electron 主进程代为启动一个 utility 进程来跑脚本。** 没有验证。它不需要独立的 Node.js，但要给通用宿主增加一项代应用启动进程的能力。未采用：用户确认脚本进程时已知打包后的桌面版要等随包的 Node.js。
- **把结果形状写进 `run_tool_script` 的工具说明。** 有报告称 OpenAI 和 Azure 的 Chat Completions 拒绝超过 1,024 个字符的函数说明。这只来自论坛和第三方错误库，没有在官方文档里找到，也没有向真实提供方验证。九项默认工具的形状约 2,200 个字符，放不进去。未采用。
- **改写各工具自己的说明，在里面加上结果形状。** 工具定义是会话固定的快照，参与版本和授权核对；改它会让已有会话的工具全部失配。未采用。
- **每一轮都发送结果形状说明。** 实现最简单，但每轮用户文本都多出同一份说明，全部留在历史里。未采用，改为上下文里已有同一份时不重复。
- **另做一个按需查询结果形状的工具。** 多一次模型往返，还要靠模型自己想到去查。没有实现，也没有测量。未采用。
- **给嵌套调用的意图加 `script: { operationId, index }` 字段。** 这是原计划的做法。实施时没有加：ID 的派生规则已经表达了这层关系，意图也因此和模型直接调用时形状相同。
- **测试夹具默认带脚本运行时，逐个修改现有测试的预期。** 默认打开后第一次完整测试有 79 项失败，原因都是现有测试精确断言了工具声明列表、请求文本或转写内容。逐个修改会让这些与工具脚本无关的测试都带上它的内容。未采用：夹具默认代表没有脚本运行时的部署，和夹具不配置 Skill 目录的做法相同；只有工具脚本的测试和经过默认装配的端到端测试看得到这项工具。

## 影响与代价

- 新增 `ses` 和 3 个 `@endo` 包，安装后约 5 MB。新增一个 Nya 组件。每次脚本调用多一个子进程和其中的一个线程，固定开销约 0.17 秒，空载时约占 77 MiB 常驻内存。
- 没有开关。部署里有可用的独立 Node.js 时，声明了环境工具的 Run 都会得到这项工具，不能按 Agent 或按用户关掉。
- 升级后，已有会话的第一次 Run 多了一项函数声明，不能沿用原生续接，改用应用历史重新编码一次。
- 每个模型上下文多出一份工具说明和一份结果形状说明。结果形状说明是那一轮用户文本的一部分，会出现在可移植历史和压缩转写里。
- 程序看到的语言有删减：没有类型化数组、`eval`、`Function`、`Intl`、当前时间、随机数和定时器；程序文本里任何位置都不能出现 `import(`、`import.`、`eval(`、`<!--` 和 `-->`。
- 隔离是语言级的，挡不住 V8 自身的漏洞。`ses` 的安全说明写明它仍在开发和安全评审中，只对最新分支发布安全修复，需要跟进版本；升级 Node.js 时要重跑引擎测试。
- 堆上限不是硬上限，实测脚本进程的常驻内存最高到过约 0.8 GiB。执行时间按墙钟计，不是确定性的。
- 打包后的桌面版要等随包的 Node.js，在那之前不提供这项工具。
- 进程异常退出时，没有观察的脚本调用让 Run 失败，程序不会重跑。重放恢复没有做。
- Web 和 CLI 把脚本里的调用显示成普通的平级工具调用。展示没有做。
- 持久格式增加可选字段，不新建表，不升级 `run-state`，明细见[当前持久格式](../../../../docs/modules/README.md#当前持久格式)。
- 默认的测试夹具不带脚本运行时，现有的大部分测试因此不覆盖声明了这项工具的 Run。
- 首期不减少工具声明占用的 token，收益只来自更少的模型往返和不进上下文的中间结果。
- 嵌套调用的图片不带回模型；Personal Agent 不接入。

## 验证

全部在 2026-12-21、Linux x64 上进行。[实施后的检查](#实施后的检查)用的是入库的代码。其余各小节是实施之前在临时目录用原型做的实测，运行时是 Node.js 24.22.3（V8 13.6）、Node.js 22.13.0（V8 12.4）和 Electron 44.5.1（Node 24.21.0，V8 15.2），实测脚本没有入库。

### 实施后的检查

Agent 服务一侧是 Node.js 24.22.3。

- [引擎行为测试](../../../../tests/script-engine.test.mjs)：21 项，在 Node.js 24.22.3 和 22.13.0 上都通过。
- [工具脚本行为测试](../../../../tests/tool-scripts.test.mjs)：20 项通过，只在 Node.js 24.22.3 上跑过。覆盖的内容列在 [Run](../../../../docs/modules/execution/run.md#工具脚本) 和 [RunRuntime](../../../../docs/modules/execution/run-runtime.md#工具脚本) 手册的验证段落。
- 功能刚写完时的第一次 `npm test`：2,694 项里 79 项失败、1 项被取消。失败的都是现有测试对工具声明列表、请求文本或转写内容的精确断言。其中两项是 180 秒超时，原因是断言先抛出、夹具里模拟的模型调用没有收尾，不是产品挂起。
- 这次失败暴露了一处设计缺陷：换模型后用应用历史重建的上下文里已经带着结果形状说明，新的 Run 又发了一遍，原来的测试只断言了“至少一份”。修正后改为断言恰好一份。
- 之后夹具改为默认不带脚本运行时，并更新了四个经过默认装配的端到端测试文件的预期。
- 最终代码上的 `npm run check`（文档检查、类型检查和全部测试）跑了两次，各 2,696 项测试、22 项跳过。第一次 2,673 项通过、1 项失败：[`cli-terminal.test.mjs`](../../../../packages/app-harness/tests/cli-terminal.test.mjs) 里用真实 PTY 的一项，断言的是输入的密文没有被终端回显。这次改动没有碰终端代码，单独重跑这个文件 5 次都通过。第二次 2,674 项全部通过。
- 没有做的检查见[未验证](#未验证)。

### 最终结构：脚本进程里的线程

- 整套引擎测试在四种组合下通过：Agent 服务一侧分别是 Node.js 24.22.3、Node.js 22.13.0，以及真实的 Electron `utilityProcess` 搭配这两个版本的独立 Node.js。去掉耗时后，四份结果逐字相同，也和线程直接放在服务进程里时相同。
- 测试覆盖：时钟、随机数和 `Intl` 的处理；程序两次执行的返回值和调用顺序相同；工具报错可捕获；死循环、等待之后的死循环、不停排入微任务和正则回溯都在时间上限处被终止；数组和字符串撑满堆；栈溢出是可捕获的 `RangeError`；取消；停滞；返回值过大和调用次数超限；经函数、Promise、异步函数和生成器的 `constructor` 取宿主对象都抛 `TypeError`；`eval`、`Function` 和各种构造器路径都不可用；程序读到的 `stack` 是空字符串；运行时错误和语法错误的行号。
- 程序最终能看到 43 个全局名称：41 个语言内建，加上 `tools` 和 `console`。`ArrayBuffer`、各类型化数组、`DataView`、`WebAssembly`、`WeakRef`、`FinalizationRegistry`、`Atomics`、`Intl`、`setTimeout`、`process`、`require` 都不存在。
- 耗时：从启动脚本进程到拿到结果，中位 169 到 184 毫秒，最长 226 毫秒，其中加载隔离库 37 到 42 毫秒，`lockdown()` 18 到 20 毫秒。提前准备好脚本进程时中位 13 到 15 毫秒。8 段脚本同时运行共 339 到 412 毫秒。
- 退出：拿到结果后脚本进程在 23 毫秒内退出，取消后 9 到 15 毫秒退出。程序空转期间，Agent 服务一侧 5 毫秒定时器的最大延迟为 17 毫秒。
- 语法错误在 Agent 服务一侧 0.4 到 1.2 毫秒内报告，不启动脚本进程。

### 内存耗尽

40 段程序用不同写法申请远超 64 MiB 堆上限的内存，每段在单独的进程里跑，观察宿主进程是否存活。

| 做法 | Node.js 24.22.3 | Node.js 22.13.0 | Electron 44.5.1 |
| --- | --- | --- | --- |
| 线程直接放在宿主进程里 | 15 段让宿主进程中止 | 14 段 | 9 段（以 Node 方式运行） |
| 线程放在脚本进程里 | 0 段 | 0 段 | 没有单独测，脚本运行时不是 Electron |

- 让宿主进程中止的写法包括：把数组拼成一个大字符串、展开一个长字符串、`new Array(n).fill()`、`Array.from({ length: n })`、给对象加几百万个键。V8 打印 `Reached heap limit` 或 `CALL_AND_RETRY_LAST` 后中止。在真实的 Electron `utilityProcess` 里试了其中 3 段，utility 进程都以退出码 134 结束。
- 线程放在脚本进程里时，Node.js 24 上 32 段以内存超限结束（其中 13 段是脚本进程自行中止），7 段正常返回，1 段到时间上限；Node.js 22.13 上是 29 段（9 段中止）、10 段和 1 段。代替 Agent 服务的进程常驻内存没有超过 57 MiB。
- 堆上限不是硬上限：脚本进程的常驻内存最高到过 719 MiB（Node.js 24）和 819 MiB（Node.js 22.13），有的程序在 64 MiB 上限下建出 512 MiB 的字符串并正常返回。
- 类型化数组完全不受堆上限约束：早先不删除它们的版本里，32 MiB 上限下程序分配了 512 MiB。

### Agent 服务被强杀

对代替 Agent 服务的进程发送 SIGKILL，观察脚本进程。两个 Node.js 版本结果相同：

- 线程放在脚本进程里：程序在死循环或在等工具结果时，脚本进程都在 21 到 24 毫秒后退出。
- 程序直接跑在脚本进程主线程上：等工具结果时 21 毫秒后退出，死循环时 3 秒后仍在运行。

### 脚本进程的启动方式

- 以 `--permission --allow-worker` 和空环境变量启动时，主线程和线程里读文件、写文件、启动进程都被拒绝，环境变量为 0 个，监听 TCP 端口仍然成功。两个 Node.js 版本结果相同。
- 入口代码用 `-e` 传入、不给任何文件读取权限时，脚本进程正常启动并执行程序。
- Node.js 对 `--allow-worker` 打印一条安全警告。文档说明权限模型不防恶意代码，显式指定 `execArgv` 创建的线程不继承这些限制。

### `ses` 的文本检查与动态导入

- `ses` 2.3.0 发布于 2026-08-13，2.3.1 发布于 2026-12-05 并同时发布了 1.15.1 和 0.18.9，2.4.1 发布于 2026-12-11。2.3.1 和 2.4.1 的更新说明写的是：支持新导入语法的引擎把 `import.source()` 和 `import.defer()` 当作动态导入，程序借此从 compartment 里到达了宿主的模块加载器。
- 复现：`ses` 2.3.0、Node.js 24.22.3，`Compartment` 建在线程自身的环境里，程序用 `import.source()` 得到了磁盘上一个 WASM 文件的模块对象。同一段程序在空的 `node:vm` 上下文里得到 `ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING`。`import.source()` 只在 Node.js 24.22.3 上能解析，Node.js 22.13 和 Electron 44.5.1 不认识这个语法。
- 2.4.1 的文本检查：`import(`、`import.`、`<!--`、`-->` 和独立的 `eval(` 出现在字符串、模板、正则或注释里都会被拒绝，例如 `'see import.meta'` 和不带空格的 `i-->0`；`'the important thing'`、`'reimport(x)'`、`'medieval(x)'` 和带空格的 `i-- > 0` 不受影响。隔离库的改写选项把字符串 `'a --> b'` 改成了 `'a -- > b'`，所以不用。
- 默认的 `lockdown()` 下，给普通对象的 `constructor`、`hasOwnProperty`、`toLocaleString` 赋值会抛错，`overrideTaming: 'severe'` 下不抛。`errorTaming` 取默认值时程序读不到调用栈；设为 `'unsafe'` 时程序能读到含宿主文件路径的调用栈。

### 线程直接放在服务进程里

用户作第三项决定时依据的是这一组结果，内存问题是之后才测出来的。

- 整套引擎测试在 Node.js 24.22.3、Node.js 22.13.0 和真实的 Electron 44.5.1 `utilityProcess` 里通过。Electron 的结果只多出 `Temporal`，被白名单删除。
- 从新建线程到拿到结果中位 99、104 和 90 毫秒；提前准备好线程时 10、10 和 4 毫秒。

### `isolated-vm`

- Node.js：7.0.3 要求 Node.js 24 以上，6.2.0 要求 22 以上。引擎原型的测试在 Node.js 24.22.3 加 7.0.3、24.22.3 加 6.2.0、22.13.0 加 6.2.0 下结果相同。每段脚本启动中位 4.4 毫秒。`--no-node-snapshot` 让进程启动从约 39 毫秒变为约 106 毫秒（Node.js 24）。
- Electron 44.5.1：发布的 7.0.3 和 6.2.0 编译不过。改 6 行接口后 7.0.3 能编译，在 `new ivm.Isolate` 处中止进程。用一个最小的原生模块验证，按 V8 公开接口创建的第二个 isolate 都在同一处中止。原因是 Electron 用内嵌的 Node 启动快照创建主 isolate，同一进程里的 isolate 必须共用它，见 Electron 源码的 [`javascript_environment.cc`](https://github.com/electron/electron/blob/v44.5.1/shell/browser/javascript_environment.cc)。
- 再改两处后，整套测试在 Electron 的 Node 方式和真实的 `utilityProcess` 里通过：一处改为取用宿主的 Node 快照，依赖 Node 的内部符号；一处把内存分配改到 V8 沙箱之内。macOS 没有验证。
- 内存：7.0.3、Node.js 24.22.3，`memoryLimit` 为 64 时，9 段耗内存的程序里 2 段让进程以退出码 134 结束，5 段以内存超限结束，2 段正常返回。README 说明这个上限只是参考值。

### 用户决定用 V8 之前：QuickJS 与 `node:vm`

`quickjs-emscripten-core` 0.32.0 加 `@jitl/quickjs-wasmfile-release-sync` 0.32.0，Node.js 24.22.3。

- 依赖：安装后 3 个包共 1.7 MB，WASM 文件 503 KB，MIT 许可。
- 权限：关闭 `Date` 内建并删除 `Math.random` 后，程序里 `Date`、`Math.random`、`setTimeout`、`fetch`、`process`、`require`、`WebAssembly` 都不存在。放入一个宿主函数后，经它的 `constructor` 得到的 `process` 和 `require` 都是 `undefined`。
- 确定性：同一程序执行两次，中断计数都是 61；回放记录后调用顺序和最终值相同。
- 耗时：每段脚本一个新线程，从新建线程到拿到结果中位 64 毫秒。
- 与原生 V8 对照，各取 5 次中位数：300 万次数值循环 482 毫秒对 65 毫秒，`fib(27)` 54 毫秒对 4.1 毫秒，5 万行数据的序列化、解析、过滤、排序和分组 554 毫秒对 108 毫秒，500 行数据 5.3 毫秒对 2.1 毫秒。宿主调用每次约 87 微秒对约 4 微秒。
- 语言覆盖：缺 `Intl`、`Array.fromAsync` 和 `using` 声明。没有 `Intl` 时 `localeCompare` 排出 `C,a,b`，原生为 `a,b,C`。
- 内存：`setMemoryLimit` 不生效，原因没有查证。改为给实例传入最大 32 MiB 的 `WebAssembly.Memory` 后，程序在 0.1 到 0.2 秒内得到可捕获的内存不足异常，上下文仍可使用。
- 栈：`setMaxStackSize` 不超过 256 KiB 时，无限递归得到 `InternalError: stack overflow`；更大时宿主收到 `RangeError`，释放运行时时出现断言失败。
- `node:vm`：上下文对象用空原型、只放入一个宿主函数时，程序用 `call.constructor('return process')()` 取到了宿主的 `process`。放在线程里时，程序用它执行了 shell 命令、读了宿主文件、看到 47 个环境变量；32 MiB 堆上限下分配了 1,536 MiB 类型化数组。

### 未验证

- Windows 和 macOS，包括终止进程、进程自行中止时的退出码和进程间通道。桌面版目前只发 macOS arm64。
- 打包后的桌面版。成品里没有随包的 Node.js，这项工具在那里不会提供。
- 从 Electron 的 `utilityProcess` 里启动独立 Node.js 的做法，只用选型阶段的原型测过，没有用入库的引擎代码重测。
- 没有用真实模型跑过。模型是否会在合适的时机使用这项工具、结果形状说明是否够用、写出的程序撞上文本限制的频率，都不知道。四种协议的测试用的是模拟的模型服务。
- 1,024 个字符的函数说明上限没有向真实提供方验证。
- 没有在浏览器或终端里看过脚本调用的实际显示，只读了 Web 工具轨迹的代码。
- 脚本进程常驻内存的硬上限；脚本进程自行中止时系统留下崩溃转储的情况。
- 各项限制的取值没有按真实使用校准。
- 没有做过专门的安全评审。

### 同类实现的脚本运行位置

2026-12-21 查阅了公开文档和源码。制定计划时只读过 OpenCode，其余是用户追问后补查的。

| 实现 | 脚本运行位置 | 工具调用怎样到达工具 |
| --- | --- | --- |
| OpenAI Codex | 2026-03 的 PR 把外部 Node 进程改为进程内嵌入的 V8，每次 `exec` 一个线程。现在的 main 分支同时有进程内会话和经 gRPC 连接的独立 host，默认用哪种没有查清 | 脚本里用 `tools.*` 调用 Codex 的工具，分派和审批的细节没有查清 |
| Claude Code（实验功能，默认关闭） | “在你的会话里运行”。JavaScript 本身和它的文件、网络、MCP 工具调用在系统沙箱之外，只有脚本里的 shell 命令进沙箱。引擎没有说明 | 权限规则和 hook 按各工具原名对每次调用生效 |
| OpenCode | 进程内的自研解释器 `psychoscript` | 宿主的 `execute` 与前后 hook |
| goose | 内嵌的 Rust 引擎 Boa，每次执行用独立的 worker 和上下文 | 保留原有的权限流程和取消 |
| OpenClaw | 默认是 worker 线程里的 `node:vm`，文档说明它不是安全边界；可选 worker 线程里的 QuickJS-WASI，没有环境权限 | 每次嵌套调用带着会话、沙箱和审批策略重新进入正常分派 |
| LangChain Deep Agents | agent 进程内，QuickJS-Emscripten 的 WASM | 经解释器桥直接执行，文档说明不走正常工具路径，逐次审批不生效 |
| Pydantic AI Code Mode | Rust 写的 Python 子集解释器 Monty。Python 和 JS 绑定固定在 worker 子进程里运行，不提供进程内模式 | 宿主函数调用时暂停，由宿主执行 |
| smolagents | 默认是本地环境里的 AST 解释器，文档称它只是第一层防护；可选 E2B、Docker、Modal 等远端执行器 | 远端片段方式不传密钥，不支持多 agent |
| Anthropic API 程序化工具调用 | Anthropic 托管的沙箱容器，Python | 代码暂停，API 把 `tool_use` 返回给客户端应用执行 |
| Cloudflare Code Mode | 每段代码一个新的 V8 isolate，没有网络、文件系统和环境变量 | 经 RPC 回到持有令牌的 agent 主循环 |

- 没有一家把编排脚本放在某个工具执行端，再由它反向调用其他工具。工具分派都留在宿主一侧：脚本要么在分派方旁边的内嵌解释器里，要么在隔离沙箱里并把调用传回分派方。
- 脚本直接放进电脑或容器的做法（Anthropic 的 “Code execution with MCP” 文章、smolagents 的远端执行器），前提是 agent 的工具都在那个沙箱里。
- 自托管的 harness 都属于第一种。这里也把分派留在 Agent 服务一侧；引擎用 V8，这一点和 Codex 相同，另起进程这一点和 Pydantic Monty 的绑定相同。
- Cloudflare 的持久运行时靠重放恢复，重放时返回已记录的步骤结果，并要求可暂停的执行按顺序发起调用，理由是并发调用到达重放游标的顺序可能不同。这与阶段三打算采用的重放、以及现在的串行执行一致。OpenClaw 的续跑状态不跨重启保留。
- Anthropic 的文档另有 “Alternative implementations” 一节，列出客户端直接执行、自管沙箱和 Anthropic 托管三种做法。这一节拿到的是摘要，不是逐字原文。
- 对 Cursor 和 Gemini CLI 各搜索了一次，没有找到同类功能，不能据此断定没有。

## 关联

- [Code Mode 设计](../../../../docs/code-mode-design.md)
- 组件手册：[脚本引擎](../../../../docs/modules/execution/scripts.md)、[Run 的工具脚本](../../../../docs/modules/execution/run.md#工具脚本)、[RunRuntime 的工具脚本](../../../../docs/modules/execution/run-runtime.md#工具脚本)、[协议 Agent 注册表](../../../../docs/modules/execution/protocol-agent-registry.md#工具脚本)、[Session 的受信执行记录端口](../../../../docs/modules/sessions/session.md#受信执行记录端口)
- 源码：[脚本引擎](../../../../packages/app-harness/src/core/script/component.ts)、[准入函数](../../../../packages/app-harness/src/core/run/scripts.ts)、[嵌套调用的分派](../../../../packages/app-harness/src/core/run/runtime-component.ts)、[结果形状的生成](../../../../packages/app-harness/src/core/tool-environments/results.ts)、[Computer 工具的结果 schema](../../../../packages/computer-tools/src/contracts/results.ts)
- 测试：[引擎行为](../../../../tests/script-engine.test.mjs)、[工具脚本行为](../../../../tests/tool-scripts.test.mjs)
- [向用户提问的决策记录](../../implemented/feature/2026-12-20-harness-ask-user.md)：内置工具路径的先例
- [RunRuntime](../../../../docs/modules/execution/run-runtime.md)、[环境提供工具](../../../../docs/tool-environments.md)、[执行环境授权](../../../../docs/modules/tools/execution-environments.md)
- [worker 拨出](../../../../docs/modules/computers/worker-dialout.md)、[MCP 执行环境](../../../../docs/modules/tools/mcp-environment.md)
- [OpenCode codemode README](https://github.com/anomalyco/opencode/blob/dev/packages/codemode/README.md)
- 同类实现的来源：[Codex PR #15276](https://github.com/openai/codex/pull/15276) 与 [codex-rs](https://github.com/openai/codex/tree/main/codex-rs)、[Claude Code Code Mode](https://code.claude.com/docs/en/code-mode.md)、[goose Code Mode](https://goose-docs.ai/docs/guides/managing-tools/code-mode)、[OpenClaw Code Mode internals](https://docs.openclaw.ai/tools/code-mode/internals.md)、[LangChain interpreters](https://docs.langchain.com/oss/javascript/deepagents/interpreters.md) 与[博客](https://www.langchain.com/blog/running-untrusted-agent-code-without-a-sandbox)、[Pydantic Monty](https://github.com/pydantic/monty)、[smolagents 安全执行](https://huggingface.co/docs/smolagents/tutorials/secure_code_execution)、[Anthropic 程序化工具调用](https://platform.claude.com/docs/en/agents-and-tools/tool-use/programmatic-tool-calling)、[Cloudflare Code Mode](https://blog.cloudflare.com/code-mode/) 与 [API 参考](https://developers.cloudflare.com/agents/api-reference/codemode)
- 引擎选型的来源：[`ses`](https://www.npmjs.com/package/ses) 2.4.1 包内的 `CHANGELOG.md` 与 `SECURITY.md`、[修复 `import.source()` 的改动](https://github.com/endojs/endo/pull/3395)、[`isolated-vm`](https://github.com/laverdet/isolated-vm) 的 README、[Node.js 权限模型](https://nodejs.org/docs/latest-v24.x/api/permissions.html)
- 函数说明长度上限的来源，都不是官方文档：OpenAI 开发者论坛的[一](https://community.openai.com/t/tool-calling-api-upgrade-1024-char-limit-is-limiting/951951)、[二](https://community.openai.com/t/was-the-character-limit-for-schema-descriptions-upgraded/1225975)两个帖子，[Portkey 错误库](https://portkey.ai/error-library/input-validation-error-10500)，[Cursor 论坛的报错帖](https://forum.cursor.com/t/invalid-tools-11-function-description-string-too-long/50808)
- 脚本运行时的现状：[本机 Node 与可选工具运行时](../../../../docs/native-platform-support.md#本机-node-与可选工具运行时)、[`runtime-path.ts`](../../../../packages/app-harness/src/core/platform/runtime-path.ts)、[桌面打包配置](../../../../forge.config.mjs)
