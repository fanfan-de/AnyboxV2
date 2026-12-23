# 脚本引擎组件

[返回执行模块](README.md) · [返回组件文档](../README.md) · [设计理由与未完成项](../../code-mode-design.md)

脚本引擎执行模型写的一小段 JavaScript。程序没有任何环境权限，只能通过宿主给的一个入口调用工具。组件持有隔离库的脚本文本和全部在途的脚本进程；工具怎样分派、授权和入账由 [RunRuntime](run-runtime.md#工具脚本) 负责，是否向模型提供这项工具由 [Run 准入](run.md#工具脚本)决定。

## 实现与装配

- 源码：[组件](../../../packages/app-harness/src/core/script/component.ts)、[服务契约](../../../packages/app-harness/src/core/script/port.ts)、[脚本进程的管理](../../../packages/app-harness/src/core/script/engine.ts)、[脚本进程、线程和上下文里运行的代码文本](../../../packages/app-harness/src/core/script/engine-code.ts)、[限制与纯函数](../../../packages/app-harness/src/core/script/domain.ts)。
- 工厂：`createScriptsComponent({ runtime?, limits? })`；组件名：`harness-scripts`；配置类型：`void`；不注入其他服务。
- `runtime` 返回脚本运行时，缺省为 [`resolveBackgroundRuntime()`](../../../packages/app-harness/src/core/platform/runtime-path.ts) 找到的独立 Node.js，和本机 Computer worker 用的是同一个。`limits` 供受信装配和测试调低[限制](#限制)。
- 提供 `harness.scripts: ScriptsPort`。[组合根](../../../packages/app-harness/src/core/index.ts)在 Agent 组件里安装它，Run 和 RunRuntime 注入它。组合根的可选项 `scriptRuntime` 原样作为 `runtime` 传入，默认装配不传。
- 依赖 `ses` 2.4.1。它的脚本文本由组件从 `node_modules` 读入，随 Agent 应用的生产依赖一起发行。

## 服务接口

| 方法 | 行为 |
| --- | --- |
| `identity(signal?)` | 返回[引擎身份](#引擎身份)。第一次调用时启动一次脚本运行时取得，此后复用。没有可用的脚本运行时、它的版本低于 22.13、组件正在关闭，或发现运行时已被替换时，返回 `undefined` |
| `run({ code, tools, call, signal? })` | 同步取得句柄 `{ result, cancel, done }`。`identity()` 还没有得到引擎时抛错 |

`tools` 是程序里可以用 `tools.<name>` 调用的名称。程序每发起一次调用，引擎就调用一次 `call(name, args)`，按发起顺序逐个进行，前一次结束后才开始下一次。`call` 的三种结局：

- 返回 JSON 值：成为程序里那次调用的结果。超过 4 MiB 时程序得到可捕获的异常。
- 以 `ScriptCallRejection` 拒绝：程序得到可捕获的异常，这次调用不计入 `calls`。
- 以其他错误拒绝：脚本终止，这个错误成为 `result` 的拒绝原因。

句柄的三个成员：

- `result` 在程序结束、并且已经交给 `call` 的那次调用也结束之后结算。程序结束时还在排队、没有交给 `call` 的调用直接丢弃。
- `cancel()` 终止脚本进程。`result` 以 `category: 'cancelled'` 的错误拒绝。
- `done` 在观察到脚本进程实际退出之后结算。进程无法终止时以 `category: 'cleanup-failure'` 的错误拒绝。

## 程序得到的结果

`result` 是交给模型的 JSON 对象：

- 成功：`{ value, logs, calls }`。`value` 是程序的返回值，没有返回时为 `null`。
- 失败：`{ error: { code, message, line? }, logs, calls }`。
- `logs` 是 `console.log` 等输出的行。`calls` 按顺序列出已经交给 `call` 的调用名称，程序中途失败时据此知道哪些调用已经发生。

| `code` | 含义 |
| --- | --- |
| `script-syntax` | 程序文本不能编译，或含有隔离库拒绝的写法 |
| `script-exception` | 程序抛出了没有捕获的异常 |
| `script-limit` | 超出调用次数、执行时间或内存，或程序停在一个永远不会结算的等待上 |
| `script-result-too-large` | 返回值与日志合计超过上限 |
| `script-engine-failed` | 脚本进程没能启动，或不是因为内存而意外退出 |

这些都是正常的 `result`，不是拒绝：模型可以据此修正程序。

## 程序的执行环境

程序是一个异步函数的函数体，可以用 `await` 和 `return`。它能看到 41 个语言内建对象，加上 `tools` 和 `console`。

- 没有文件、网络、进程、模块、定时器、`eval`、`Function`、类型化数组、`ArrayBuffer`、`DataView`、`WebAssembly` 和 `Intl` 对象。
- `Date.now()`、无参数的 `new Date()` 和 `Math.random()` 抛错，给定时间值的 `Date` 可用。程序的输出只取决于程序文本、工具结果和引擎身份。
- 程序读到的 `stack` 是空字符串，宿主的文件路径不外泄。
- 程序文本里出现 `import(`、`import.`、`<!--`、`-->` 或独立的 `eval(` 时以 `script-syntax` 返回，写在字符串、模板、正则和注释里也一样。运行时拼出来的字符串和工具结果不受影响。
- 不带参数调用 `tools.<name>()` 时发送空对象。参数必须能序列化为 JSON，单次不超过 1 MiB。

## 四层结构

每次 `run` 启动一个脚本进程，用完即弃。程序外面有四层：

| 层 | 负责 |
| --- | --- |
| 脚本进程 | Agent 服务的子进程，由独立的 Node.js 启动。程序耗尽内存或引擎崩溃时只有它退出。启动时环境变量为空（Windows 上只保留 `SystemRoot`），并打开 Node.js 的权限模型：不能读写文件、启动进程和加载原生模块 |
| 进程里的一个 `worker_threads` 线程 | 程序在这个线程里运行，线程有堆上限和栈上限。进程的主线程只转发消息，和 Agent 服务的连接一断，它就结束整个进程 |
| 线程里一个空的 `node:vm` 上下文 | 上下文里没有 `process`、`require`、定时器和网络，动态导入没有可用的回调。隔离库和程序都在这个上下文里求值 |
| `ses` 的 `lockdown()` 加一个 `Compartment` | 冻结全部内建对象。程序只看到白名单里的对象，经函数或 Promise 的 `constructor` 取不到别的对象 |

脚本进程不从磁盘读任何文件：入口代码作为启动参数传入，线程代码和隔离库的脚本文本经进程间通道发送。宿主和上下文之间只传字符串、数字和布尔值，工具参数和结果以 JSON 文本往返。语法错误由 Agent 服务用 `node:vm` 只编译、不执行来报告，这时不启动脚本进程。

每一层为什么不能省、各自的实测数据，见[设计理由](../../code-mode-design.md#脚本引擎)。这几层挡不住 V8 自身的漏洞。

## 限制

| 限制 | 取值 | 超出时 |
| --- | --- | --- |
| 调用次数 | 每次脚本 100 次，包括被拒绝的 | `script-limit` |
| 执行时间 | 累计 10 秒，只计程序占用线程的时间，不含启动和等待工具 | 终止脚本进程，`script-limit` |
| 启动 | 脚本进程 30 秒内没有就绪 | `script-engine-failed` |
| 内存 | 线程堆上限：老生代 64 MiB，新生代 8 MiB | 线程以内存不足结束，或脚本进程自行中止；`script-limit`，程序内无法捕获 |
| 栈 | 线程栈 4 MB | 程序内得到可捕获的 `RangeError` |
| 单次调用的参数 | 1 MiB | 程序内抛出可捕获的异常 |
| 单次工具结果 | 4 MiB | 程序内抛出可捕获的异常 |
| 返回 | `value` 与日志合计 65,536 字节，日志先截到 8 KiB | `script-result-too-large` |
| 停滞 | 没有在途调用也没有待执行任务，而程序仍未结束 | `script-limit` |
| 同时存活的脚本进程 | 每个 Agent 服务 8 个 | 新的调用排队，排队期间可以取消 |

执行时间按墙钟计，不是确定性的。堆上限不是硬上限，一次很大的分配可以超过它，多出的内存在脚本进程里。

## 引擎身份

引擎身份是 `{ ses, node, v8, icu, locale, timeZone, boot }`：隔离库版本，脚本运行时的 Node.js、V8 与 ICU 版本，默认区域和时区，以及引导代码的版本。其中任何一项变了，同一段程序的输出都可能不同。

组件在第一次 `identity()` 时启动一次脚本运行时取得这些值，之后每个脚本进程就绪时再报告一次。两者不一致说明运行时在服务运行期间被替换：这次调用以 `script-engine-failed` 结束，此后 `identity()` 返回 `undefined`，直到服务重启。

## 资源归属、取消与关闭

组件持有每个脚本进程，直到观察到它退出。终止同时用两种方式：发送 `SIGKILL`，并关闭进程间通道。退出的证明是进程的 `exit` 事件，加上它的错误输出读到结尾。

Effect 清理先拒绝新的 `run`，再终止全部脚本进程并等待每一个实际退出；有进程无法终止时清理以错误结束。Agent 服务被强杀时，脚本进程在通道断开后自行退出。

脚本进程不持有任何外部资源，它唯一的出口是和 Agent 服务之间的通道。

## 验证

[引擎行为测试](../../../tests/script-engine.test.mjs)用真实的脚本进程覆盖：全局对象清单；时钟、随机数和 `Intl`；两次执行结果一致；经函数、Promise、异步函数和生成器的 `constructor` 取不到宿主对象；调用栈不外泄；文本检查与空上下文里的动态导入；堆上限、让 V8 中止进程的内存写法、栈溢出、死循环、不停排入微任务、停滞；调用次数、参数、工具结果和返回值的上限；工具报错可捕获；取消与脚本进程退出；并发上限与排队取消；组件关闭；服务进程被强杀后脚本进程自行退出；找不到脚本运行时、运行时被替换，以及版本下限的判断。

同一套测试在 Linux x64 的 Node.js 22.13.0 和 24.22.3 上通过。macOS、Windows 和打包后的桌面版没有测，范围见[未验证](../../code-mode-design.md#未验证)。
