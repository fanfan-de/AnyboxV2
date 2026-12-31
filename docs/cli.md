# Anybox CLI 与 Harness 终端客户端

`anybox` 是 distribution 的统一命令入口。它显式组合受信的应用 CLI 注册，仅在执行具体命令时导入该应用的执行模块。当前组合注册了 Anybox Harness；Personal Agent 和未来应用未注册 CLI，因此不会出现在应用命令列表中。静态组合不扫描安装目录。最小宿主可通过[应用中心命令](modules/package-management/installation.md#本机管理入口与-cli)发现和安装签名应用。[server 命令](harness-server-deployment.md#用空宿主部署到无桌面的-linux)按指定应用 ID 从已安装的执行入口发现配置向导，未开放任意应用命令。

通用契约和解析器位于 `@anybox/application-api/cli`，Node 标准输入输出和进程信号适配位于 `/cli-node`。它们不导入 host、应用实现、Nya、Models 或业务存储。distribution 负责选择目录；Harness 自己负责目标、认证、HTTP/SSE 和业务命令。这里没有新增 Nya 组件或业务 Context。

## 入口与兼容

`anybox host [命令]` 转发至通用宿主入口。源码开发可运行 `npm run host -- --help`，独立发行使用 `./host/anybox --help` 或 Debian 包的 `anybox-host --help`。不带命令时启动本机管理界面。应用安装与生效见[包管理](modules/package-management/installation.md)，无界面部署见[服务器部署](harness-server-deployment.md#用空宿主部署到无桌面的-linux)。

`anybox migrate-desktop` 只属于含旧版兼容适配的 distribution。它核对旧桌面配置、身份和两份签名包，准备安装后仍需在目标宿主确认生效。纯宿主不打包这两个应用的迁移代码。命令与失败处理见[离线迁移](unified-application-host-migration.md#旧桌面离线迁移)。

构建工作区后，distribution 的 npm bin 为 `anybox`，Harness 的独立 bin 为 `anybox-harness`。仓库内也可直接运行：

```sh
node packages/distribution/dist/entrypoints/anybox-main.js --help
node packages/distribution/dist/entrypoints/anybox-main.js harness agents list --json
node packages/app-harness/dist/entrypoints/cli-main.js agents list --json
```

`anybox-harness <args>` 把 Harness 注册挂在自己的根上，共用同一解析器、元数据和执行模块；执行上下文里的命令路径仍是 `harness …`。独立入口 `--version` 返回应用包版本，统一入口返回 distribution 版本。

既有 `anybox client`、`anybox harness-server …`、`anybox computer-worker …` 继续把参数原样传给原角色入口，保留原输出、退出处理和进程生命周期。旧角色必须放在第一个参数位置，`--json` 和本文的新退出码契约仅用于新 CLI 命令；旧角色不被包装为 JSON，也不自动改变其参数。`npm run client`、`harness:server`、`computer:worker` 等脚本保留。

## 在终端使用 Harness

在仓库根目录执行 `npm run build` 后，Linux 和 macOS 可直接调用 `./node_modules/.bin/anybox-harness`。下列示例假定这两个 bin 在 PATH 中。进入项目目录，执行 `anybox-harness --local`，首次登记目录时确认路径。空配置的受管服务有自己的模型设置，首次使用可在仓库根目录执行 `ANYBOX_HARNESS_CLI_PAIR=1 npm run client`，打开 Anybox Harness，连接本机服务，在设置中配置可运行模型，再回终端执行命令。

```sh
anybox-harness
anybox harness "解释这个项目"
anybox-harness --continue
anybox-harness --resume
anybox-harness --resume SESSION --parent NODE
anybox-harness --agent assistant --model MODEL
anybox-harness --local --cwd ./packages/app-harness
anybox-harness --target remote --project PROJECT
anybox-harness -p "给出构建步骤"
git diff | anybox-harness -p "审查变更" --stdin --json
anybox-harness --resume SESSION -p "继续" --request-id next-step --detach --json
```

- **选择服务**。交互和单次执行共用默认子命令 `chat`。指定 `--local` 会发现或按需启动受管服务。指定 `--target NAME` 使用保存的目标，两者互斥。均省略时优先使用已选目标，目标列表为空才自动用本机。已有目标但未选中时要求显式选择，目标失效时停止。原有 agents、models、projects、session 和 run 命令继续使用保存的目标，也可显式加 `--local`。
- **选择项目**。仅受管本机模式将当前目录或 `--cwd` 解析为真实路径，匹配本机 Computer 上的项目。交互时确认登记新目录，单次执行直接登记，恢复会话时不新建项目。已保存的目标即使是回环地址也不会收到当前目录，交互时选择远端已有项目，脚本用 `--project` 或显式会话 ID。
- **继续对话**。每一轮明确提交父节点。成功后前进到结果节点，失败或取消时维持原位置。`--resume [ID]` 恢复成功祖先路径，有多个候选分支或活动 Run 时提供选择，脚本可用 `--parent NODE` 或 `--parent root`。恢复活动 Run 只观察原运行。`--continue` 使用当前配置、实例和项目上次选择的 CLI 会话，书签只含会话和位置的摘要，保存在配置目录的私有 `recent-*` 文件。找不到原会话时用 `--resume` 重新选择。
- 恢复时先读完[分支摘要](modules/web/harness-http.md#会话历史分页)，再从选定节点向前按每段至多 50 轮读取，核对每一段的会话和父子关系后按正序打印。旧服务返回的完整数组仍可读取。重复游标、断链和错误会话会阻止提交，单次 JSON 响应仍受 8 MiB 上限保护。
- **终端操作**。用 `/help`、`/status`、`/new`、`/resume [ID]`、`/model [ID]` 和 `/agent [ID]`。切换 Agent 会新建会话。反斜杠加回车可换行，方向键调出本次输入历史，`//` 输入字面斜杠。终端只展示白名单视图中的回复文本与工具摘要，按事件序号补读工具轨迹。临时视图会被替换，最终回复取服务端 Run 结果。SSE 提示丢失时继续查询，临时网络断开时有限次恢复读取。
- **排队与引导**。交互模式连接支持 `inbox.v1` 的服务时，运行中按 Enter 将消息排到下一轮，`/steer 文本` 引导本轮。等待回答时 Enter 用于答题，`/queue 文本` 仍可排队。其他设备已答或本轮已结束时，旧回答草稿必须重新输入。终端按提交键跟随自己排队的后续轮次。退出终端会保留服务端队列，暂停、编辑、撤回和恢复规则见[会话输入框](modules/web/web-frontend.md#排队立即引导与回答提问)。
- **回答提问**。服务声明 `user-questions.v1` 时，交互模式提交的 Run 会声明自己能回答。Agent 调用 `ask_user` 后，终端打印问题和编号选项，状态行显示正在等待回答。这时输入的下一行就是回答，单独输入编号会选中对应选项，`//` 开头输入字面斜杠。终端会记住每行开始输入时显示的问题。换题时，已排队或尚未输入完的行不会交给新问题，终端会提示重新输入。`/cancel` 和 `/exit` 仍然生效。终端按[提问事件中的操作编号](modules/web/harness-http.md#api项目会话与-run)提交并核对确认。旧服务缺少操作编号且调用编号已复用时，终端提示升级并停止提交。回答保存后 Run 继续。已在别处回答或不再等待时，终端会给出提示。单次执行和 `--json` 无法交互，不声明这项能力，模型也就不会收到这个工具。
- **退出和取消**。`/exit`、空输入 Ctrl+D 和 Ctrl+C 结束本地观察，已接受的 Run 继续；Ctrl+C 退出码 130。`/cancel` 请求取消并继续观察到实际退出。终端关闭时释放订阅、输入与原始模式。输出中的远端终端控制序列会被清理。
- **单次执行**。`-p` 等同 `--print`，`--stdin` 可单独用，也可用换行把管道输入附在提示词后。普通模式 stdout 只写答案，stderr 先给出会话与请求 ID。`--json` 沿用 v1 NDJSON，`--detach` 返回接受凭证。请用原会话和请求 ID 执行 `run find` 查回未知结果。幂等键属于会话，重新创建会话会改变幂等范围。

## 受管本机服务

```sh
anybox-harness server status
anybox-harness server start
anybox-harness server restart
anybox-harness server stop
```

`status` 只读。启动时复用当前用户的实例；并发启动、实例身份、停止和清理见[独立服务监听手册](modules/web/harness-listener.md)。进程使用独立的业务、图片和 Models 数据。Linux 默认为 `$XDG_DATA_HOME/Anybox/harness-cli`，未设绝对路径时使用 `~/.local/share/Anybox/harness-cli`。macOS 默认为 `~/Library/Application Support/Anybox/harness-cli`。可用 `ANYBOX_HARNESS_CLI_HOME` 指定绝对私有目录。服务使用回环临时端口，管理套接字需要 Unix 支持。Windows 的本地服务和目标管理仍待适配。

Web 或 Desktop 启动时设置 `ANYBOX_HARNESS_CLI_PAIR=1` 可显式接入同一服务。默认桌面执行端保持私有。共享模式使用后缀为 `.harness-cli` 的独立客户端数据库，切换回默认模式可见原有连接与应用状态。首次需在客户端打开 Harness。配对过程见[连接手册](modules/web/client-connections.md)。关闭客户端不会关闭这台受管服务，停止服务会影响所有已连接客户端。

## 显式配置 Harness 目标

已有的独立或远程 harness server 通过原服务访问管理取得令牌。CLI 通过 HTTP/SSE 使用服务，客户端不打开执行数据库。

```sh
# 交互式终端隐藏输入令牌；令牌不放在命令参数中。
anybox harness target add local --endpoint http://127.0.0.1:3001

# 自动化时从安全输入来源提供一行令牌；输入到 EOF 后完成。
# 不把真实令牌写入脚本、命令参数或 shell 历史。
secure-token-source | anybox harness target add remote --endpoint https://harness.example --token-stdin --json

anybox harness target list
anybox harness target use remote
anybox harness target check
anybox harness target check local
anybox harness target remove local
anybox harness --target remote agents list --json
```

只接受隐藏终端输入或 `--token-stdin`，没有 `--token` 参数、令牌环境变量或令牌输出。非终端且未指定 `--token-stdin` 时拒绝添加。stdin 要求一行非空的 ASCII token，可带一个末尾换行。目标名最长 64 字符，只允许字母、数字、点、下划线和连字符，首字符为字母或数字。

端点必须是完整 HTTPS origin，或 `localhost` / `127.0.0.1` / `[::1]` 上的 HTTP origin，不含用户信息、路径、query 或 fragment。不跟随 HTTP 重定向。添加时认证查询 `/api/v1/instance`，成功后固定 instanceId 才保存；每个业务调用先复核实例，后续请求携带固定的 `X-Anybox-Instance-Id`。实例改变返回冲突，需要显式移除并重新添加。名称重复不覆盖。添加第一个目标时选中；移除选中目标后清空选择，不自动切换其他设备。

默认配置文件：

| 平台 | 路径及支持情况 |
| --- | --- |
| Linux | `$XDG_CONFIG_HOME/Anybox/harness-cli/targets.json`；未设置绝对 XDG 路径时用 `~/.config/Anybox/harness-cli/targets.json` |
| macOS | `~/Library/Application Support/Anybox/harness-cli/targets.json`；尚未实机验收 |
| Windows | 预留 `%APPDATA%/Anybox/harness-cli/targets.json`；目标存储暂拒绝操作，等待 Windows ACL 适配 |

`ANYBOX_HARNESS_CLI_CONFIG` 可覆盖配置文件路径，相对路径以本次 cwd 解析。v2 保存目标名称、地址、实例和选中项，凭据由系统 Vault 的 `anybox.harness.cli` 命名空间管理，绑定配置绝对路径和目标身份。移动文件后需重新添加目标。`target list` 读取 v2 不联网也不打开 Vault。目录和文件分别为 `0700` 和 `0600`，核对所有者并拒绝直接父目录或文件为符号链接。更新采用独占锁、同目录私有临时文件、sync 和原子替换。未知锁的归属不按 PID 或时间推断。

首次读取 v1 时在锁内逐项查验并迁入 Vault，回读全部通过才替换为 v2。迁入失败或遇到未知字段时保留原文件，不降级写入凭据。添加和移除使用只含目标元数据的 `pendingCleanup` 记录中断点，下一次编辑先查询并清理该槽位。凭据不可用时明确失败。

## Harness 命令

| 命令 | 参数与行为 |
| --- | --- |
| `target add <name>` | 必填 `--endpoint`；可选 `--token-stdin`；认证成功才保存 |
| `target list/use <name>/check [name]/remove <name>` | `list` 无位置参数；`check` 可使用 `--target` 或位置目标名 |
| `agents list` | 查询目标 Agent 列表 |
| `models list` | 查询可运行模型配置，不刷新目录、不调用模型 |
| `projects list` | 查询服务器已有项目；不创建本机项目 |
| `session list --project <id>` | 查询指定项目的未归档会话 |
| `session show <id>` | 查询会话元数据；不输出完整对话树 |
| `session create --project <id> --agent <id> [--model <id>]` | 创建会话；服务端当前没有创建幂等键，未知结果不能盲目重试 |
| `run start <sessionId>` | 必填 `--parent <nodeId或root>`、`--request-id <key>`；`--input <text>` 和 `--stdin` 二选一，可选 `--model`、`--detach` |
| `run show <runId>` | 查询 Run 快照；即便业务状态失败，成功查询仍退出 0 |
| `run watch <runId>` | 观察到终态；completed 退出 0，其他终态退出 8 |
| `run cancel <runId>` | 显式请求取消，返回当前状态；用 watch 等实际退出 |
| `run find <sessionId> --request-id <key>` | 通过原幂等键查询服务器已接受的 Run |

`session create` 和 `run start` 只提交到已有服务器；Agent 工具配置和会话工具快照继续由服务器既有规则决定。`session create`、`run start`、`run cancel` 均不自动重试写入。

```sh
anybox harness session create --project PROJECT --agent assistant --json
printf '%s' '解释这个项目的结构' | anybox harness run start SESSION \
  --parent root --request-id first-question --stdin --json
anybox harness run start SESSION --parent NODE --request-id second-question \
  --input '继续说明这个节点' --detach --json
anybox harness run find SESSION --request-id first-question --json
anybox harness run watch RUN --json
anybox harness run cancel RUN --json
```

`root` 明确映射为可空父节点 `null`；不猜测会话 head，不隐式接续最新成功节点。输入保留服务端既有文本规则。stdin 最多读取 1 MiB，序列化后的 JSON 请求仍必须满足服务器现有 65,536 字节限制；过大时本地拒绝，不发送请求。

`run start` 先输出带 sessionId/requestId 的 `request` 信封，再发送唯一一次 POST。`request` 不表示服务器已接受。`--detach` 成功后输出 `accepted` 并退出；未 detach 则观察权威 Run 快照。请求丢失、超时或成功写入的响应损坏均返回 `unknown-outcome` / 退出 7；保留原 request-id，用 `run find` 查询，不生成新键或自动重发。显式再次 start 仍由服务端既有同键同输入幂等规则判定。

watch 查询初始快照，以 SSE 的连接、数据和断开为查询提示，并每秒兜底查询；连续提示最多约每 100 ms 一次查询。SSE 正文不被当作 Run 状态、不使用 Last-Event-ID、不拼接 token delta 为历史，不消费可重放日志。订阅每 10 秒续建；每次重连/EOF 都触发查询。订阅失败仍通过查询补齐；权威查询失败则退出，之后可重新 watch。HTTP JSON 请求超时 15 秒，响应最多 8 MiB。退出观察会取消并等待本 CLI 的订阅、查询及输入清理，不取消服务器已接受的 Run；只有显式 cancel 请求业务取消。

## 参数、输出和退出码

全局 `--help` / `-h`、`help <path>`、`--version`、`--json` 都只依赖静态目录，help、版本和补全不加载应用执行模块。字符串选项支持 `--name value` 与 `--name=value`；布尔选项不接受值；重复/未知选项、缺失必填参数、额外位置参数返回 usage 错误。`--` 后按位置参数读取，避免把以 `-` 开头的字面量误认为选项。错误信息不回显原始参数。

补全提供与 shell 无关的静态候选，一行一个；`--json` 则返回字符串数组。输入为已完整输入的命令路径，不提供磁盘/网络查询或动态资源 ID 补全，shell 可在本地过滤当前前缀：

```sh
anybox completion
anybox completion harness run
anybox completion harness run start --json
anybox-harness completion run
```

`--json` 下 stdout 为 UTF-8 NDJSON，每行独立 JSON，固定 `schemaVersion: 1`。只读命令通常一行，start/watch 可以多行。错误信封写 stderr；业务终态失败已写出快照，退出 8 不再虚构一份 HTTP 错误。交互隐藏输入的提示仍写 stderr，自动化使用 `--token-stdin` 避免提示混入。

```json
{"schemaVersion":1,"type":"result","data":[]}
{"schemaVersion":1,"type":"request","data":{"sessionId":"s1","requestId":"k1"}}
{"schemaVersion":1,"type":"accepted","data":{"id":"r1","sessionId":"s1","status":"running","revision":1}}
{"schemaVersion":1,"type":"snapshot","data":{"id":"r1","sessionId":"s1","status":"completed","revision":2,"output":"answer"}}
{"schemaVersion":1,"type":"error","error":{"code":"target-not-found","message":"Configure or select a CLI target first","exitCode":4}}
```

| 退出码 | 含义 |
| --- | --- |
| 0 | 命令成功；detach 只表示提交已获确认 |
| 1 | 内部/未分类错误；不输出原始异常或堆栈 |
| 2 | 参数、输入或已知请求格式错误 |
| 3 | 认证或权限拒绝（HTTP 401/403） |
| 4 | 目标或远端资源不存在 |
| 5 | 配置写锁、实例更换或服务器冲突 |
| 6 | 网络、服务、重定向、限流、损坏响应或不支持的平台存储 |
| 7 | 写入结果未知；不自动重试 |
| 8 | start/watch 观察到 failed、cancelled 或 interrupted |
| 130 | SIGINT/SIGTERM 或输入取消；已接受 Run 继续 |

显式资源命令在非 JSON 模式以格式化 JSON 展示业务数据。交互和单次模式使用上文的终端输出约定。

## 应用接入契约

命令组可用 `defaultCommand` 指定直接子级中的叶命令，显式子命令优先。选项可声明单字母 `short`，同一作用域的别名不能冲突，`-h` 保留给帮助。

应用导出一个轻量 `ApplicationCliRegistration`，静态元数据不能间接导入业务模块。`contractVersion: 1` 固定协议代次，`appId` 为应用身份，`command` 为名称/描述/参数/选项/子命令树，`load()` 只在最终叶命令执行时调用。目录拒绝重复 appId、命令名、子命令和继承选项冲突，并冻结元数据快照。distribution 对旧角色名另作保留。

```ts
import type { ApplicationCliRegistration } from '@anybox/application-api/cli'
export const cli: ApplicationCliRegistration = {
  contractVersion: 1,
  appId: 'miao',
  command: {
    name: 'miao', description: 'Miao application',
    commands: [{ name: 'status', description: 'Read application status' }],
  },
  load: () => import('./cli/commands.js'),
}
```

执行模块导出 `execute(invocation, context)`，收到规范命令路径、解析后的选项和位置参数。context 提供异步 stdout/stderr 写入、可迭代 stdin、只读 env/cwd、取消 signal、可选隐藏输入和 `emit(data, text?, type?)`。结构化数据必须为 JSON 值；用 emit 遵守信封，不能在 JSON 模式夹入自由文本。执行函数 resolve 表示所属资源确实退出；框架不假定 Promise 结束能代替应用清理。

预期错误使用 `cliFailure(code, safeMessage, cliExit.*, safeDetails?)`，只放安全信息；未知错误被框架统一脱敏。显式失败码来自 `cliExit`；不能返回任意整数。应用负责 HTTP、凭据、业务取消与实际退出；框架只传播信号。standalone 入口调用同一 `runNodeCli(args, registrations, { name, version, application: 'miao' })` 即可挂载单应用，无需复制命令实现。

新增应用需要同时把轻量注册加入 distribution 的 `applicationClis`；未注册的应用不列出。宿主包、Products 和应用安装服务不需要知道其业务命令。

## 验证与后续

测试入口：`packages/application-api/tests/cli.test.mjs`、`packages/app-harness/tests/cli.test.mjs`、`packages/app-harness/tests/cli-server.test.mjs`、`packages/distribution/tests/cli-framework.test.mjs`。真实服务集成使用临时 SQLite/Models JSON、内存凭据、禁用目录联网和受控假模型；无 keychain 或真实模型调用。完整检查为 `npm run check`，实际结果和环境限制见[框架记录](../.agents/notes/implemented/architecture/2026-11-16-cli-framework.md)与[应用记录](../.agents/notes/implemented/feature/2026-11-16-harness-cli.md)。

2026-11-16 已在 Linux Node v24.16.0 跑通真实 HTTP/SSE 集成，包括幂等提交与分支、显式取消等待模型退出、实际 SSE 字节读取，以及中断观察后 Run 继续并可再次观察到完成。单机共根、两侧存储/Models 独立和关闭排空也已通过回归。当前源码需要相邻 NyaCore 同时支持 `ComponentInstallOptions.bindings` 与 `Context.resolveServiceName()`；这是同根装配的框架能力，不能仅添加类型声明。依赖衔接及上述验证见[后续修复记录](../.agents/notes/implemented/bug-fix/2026-11-16-restore-nya-bindings-and-cli-integration.md)。

终端测试见[交互](../packages/app-harness/tests/cli-chat-terminal.test.mjs)、[脚本与恢复](../packages/app-harness/tests/cli-chat.test.mjs)、[真实 PTY](../packages/app-harness/tests/cli-terminal.test.mjs)、[独立服务管理](../packages/app-harness/tests/cli-managed.test.mjs)和[跨客户端配对](../packages/distribution/tests/cli-pairing.test.mjs)。平台验收、向用户提问、工具环境与发行范围见[CLI 实施计划](harness-cli-plan.md)。
