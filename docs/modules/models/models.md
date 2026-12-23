# Models 协调服务

[返回 Models 模块](README.md)

## 定位与源码

该组件协调模型定义、账户配置、凭据变更、协议注册代、原生 execution 与单次文本生成。入口是 [component.ts](../../../packages/models/src/component.ts)，execution 状态机在 [execution.ts](../../../packages/models/src/execution.ts)，公共契约见 [types.ts](../../../packages/models/src/types.ts) 与 [native-types.ts](../../../packages/models/src/native-types.ts)。内部 [resources.ts](../../../packages/models/src/resources.ts) 提供资源 URI、引用校验/合并和受信读取的摘要校验；[text-generation.ts](../../../packages/models/src/text-generation.ts) 提供生成编排，均不注册独立组件。

工厂 `createModelsComponent()`，组件名 `models`，注入 `models.store` 与 `models.vault`，一次提供四个服务。它不依赖目录组件、Session、Run、工具或浏览器。

Anybox Harness 在 [server-models.ts](../../../packages/app-harness/src/server-models.ts) 只装配 Responses、标准 Chat Completions、Anthropic Messages 和 Gemini Interactions 四种协议。DeepSeek 使用标准 `chat-completions`。旧 DeepSeek 当前配置由停机时的一次性配置迁移改为标准协议，保留连接与配置 ID、凭据引用、epoch 和不可变历史；运行期不提供旧驱动或协议别名。旧协议历史保留供查看，不能续接执行，需要新建标准协议会话。

通用配置格式迁移不能无损转换参数时，保留原始 `value` 并标记 `formatVersion: 0` 只读待迁移，不能执行或静默丢弃未知字段。受信恢复数据必须与已安装协议、配置、账户、记录格式和执行语义兼容，不转换协议身份。

## 服务接口

| 服务 | 主要接口 | 责任 |
| --- | --- | --- |
| `models` | `list(query?)`、`get(modelId)`、`openNative(input)`、`generateText(input)` | 查询实际配置、开启独立 execution 及生成单次纯文本 |
| `models.settings` | 定义、提供方设置、模型配置、Key、发现与检查接口 | 受控配置管理与非秘密公共视图 |
| `models.protocols` | `register(protocol)`、`acquire(protocolId)` | 协议代及租约 |
| `models.source-data` | `accepted(sourceId)`、`accept(snapshot, options?)` | 受信来源原子接纳 |

`models.list/get` 的 `RunnableModelSummary.limits` 与新 `NativeModelSnapshot.limits` 提供可选、非秘密的上下文/输入/输出限制。按配置固定的 `modelDefinitionVersionId` 读取准确历史；来源刷新不改写已有配置的展示上限，历史缺失则省略，不借用最新定义猜测。此元数据不参与恢复身份比较，旧 schema 3 快照无此字段仍可恢复。验证见 `packages/models/tests/context-limits.test.mjs`。

Settings 的完整操作分组：

- 定义：`providers`、`models`、`providerHistory`、`modelHistory`、`createProvider`、`updateProvider`、`createModel`、`updateModel`。查询支持来源、Provider、文本搜索、缺失/弃用条目和文本契约筛选；用户写入只产生或修改 `user` 定义。
- 提供方设置由 `configuredProviders`、`providerSettingsHistory`、`createProviderSettings`、`updateProviderSettings`、`deleteProviderSettings`、`retryProviderSettings` 和 `providerModels` 管理。每个 `providerId` 最多一套设置。创建后固定协议，名称、启停、地址、认证和超时可更新。
- 模型设置由 `modelSettings`、`modelSettingsHistory`、`createModelSettings` 和 `updateModelSettings` 管理。每个模型定义最多一套设置。创建时固定提供方、模型定义版本与远端 ID，后续可更新名称、启停、能力和原生参数。
- 凭据与协议：`setApiKey`、`deleteApiKey`、`protocols`、`discoverModels`、`checkProvider`。Key 读取只返回 `credentialConfigured`；发现与检查是显式、只读网络请求，不自动创建配置。

版本更新与删除要求 `expectedRevision`，过期编辑返回 `conflict`。协议尚未安装时可保存中性配置，后续注册会触发补齐和验证。`available` 只说明本地配置满足执行条件，不保证远端账户已授权。

两款应用的新增提供方界面都使用 models.dev 目录中的提供方定义。已配置的提供方从列表进入编辑。通用 Settings 和受信 HTTP 管理接口支持用户定义。

## 配置与自动补齐

提供方设置保存、Key 变更、显式重试、启动恢复、来源接纳和协议注册会协调模型配置补齐。每个提供方有独立队列，配置编辑和 execution 初始化按准入顺序执行；定义写入另用 `@definitions` 队列。网络调用不占用配置队列。

补齐只为尚未保存设置的模型创建默认值。适用条件包含定义存在、未弃用、文本输入/输出、已装协议、显式协议提示或 `sourceMappings`，以及模型特殊地址的一致性。未知协议、其他模态和不适用模型仍可通过 `providerModels()` 查看原因。协议 `initialParameters()` 生成保存时默认值，例如 Anthropic 的有界 `max_tokens: 4096`。

模型配置同步以 `pending`、`ready`、`failed` 表示，不增加提供方设置版本。补齐失败不删除已保存的提供方设置或 Key，`retryProviderSettings(id)` 可幂等修复。补齐时按提供方查询定义，按固定版本 ID 查询历史上限。持久同步状态相同且没有新增设置时跳过写入，有新增设置时仍检查来源目标守卫。来源或模型占用变化会重新计算，外部改动编辑文件引发的持续冲突会记为失败，避免阻塞关闭。详见[索引查询与补齐测试](../../../packages/models/tests/provider-model-queries.test.mjs)。当前没有单独删除配置或定义的 Settings 接口。

Anybox Harness 的模型设置只读展示配置的工具、流式、图片、搜索与推理能力，包括可声明的推理档位、模式和预算范围；原生生成参数仍可在界面修改。能力声明表示模型支持什么，生成参数才表达本次执行如何使用该能力。新自定义模型继承定义能力。界面只读展示能力声明。

人工修正能力需停止所属执行设备的 Agent，在 [JSON 配置文件](json-store.md)的 `modelSettings[].capabilities` 中修改，再重新装配 Agent。管理接口提交到专属 SQLite 配置库，设置变化时同步导出可编辑字段。手工变更不影响已打开的 execution 或 Session/Run 历史。生成参数与能力仍由协议分别校验。运行中外部改文件会使后续设置保存返回冲突，避免覆盖人工修改。

## Key 与提供方设置删除

新 Key 先创建随机 Vault 槽及持久清理意图，再写系统凭据，最后事务提交新凭据引用、移除新槽意图并登记旧槽清理。清理失败保留日志，启动或下一次该提供方的凭据变更会重试；历史引用不使旧密钥继续存活。

成功更换/删除 Key、修改地址或认证方式会更新非秘密 `historyScopeEpoch`。名称、超时、启停、目录同步及失败 Key 写入不更新 epoch。读取 Key 与同一提供方的设置编辑串行，`openNative()` 只读取一次；执行之后复用捕获值。

`deleteProviderSettings(id, expectedRevision)` 原子移除当前提供方设置、所属模型配置及同步状态，同时登记旧凭据槽清理。定义和不可变历史保留。重新添加时，使用同一提供方 ID 保存新设置版本，建立独立恢复身份和新的模型配置。已经打开的 execution 继续使用原配置与凭据。

## 来源接纳

`accept()` 只接受已验证的 `SourceSnapshot` schema 2。目录版本变化时，按稳定 ID 比较 [规范化定义内容](../../../packages/models/src/catalog-domain.ts)和状态。新增、内容修改、转为 `missing` 或重新出现才追加相应 Provider 或 Model 的修订。仅抓取时间、目录版本、来源传入的修订元数据或对象键顺序变化，均保留原定义及历史。已保存的模型设置继续固定原定义版本。

定义变更、来源账本和该来源下所有已配置提供方的同步目标在同一事务提交。即使只有模型变化，提供方也先进入 `pending`，随后按提供方队列补齐设置，接纳等待补齐结束。定义查询与历史中的 `source.sourceVersion` 保留该条内容的来源版本。重建 `accepted(sourceId)` 时，所有在场条目在返回的快照中使用账本当前的 `snapshotVersion` 作为 `source.sourceVersion`，使[目录调度](catalog.md)重启与缓存校验能核对完整快照。

旧快照不能覆盖较新的已接纳内容；同时间不同内容默认保留旧值，完整网络响应可用 `{ confirmed: true }` 确认。接纳前捕获并冻结输入与选项。核心关闭后拒绝新接纳，但已准入事务及随后派生的补齐必须完成后才释放存储依赖。

## 原生 execution 流程

1. `models.protocols.acquire(id)` 或注册返回值的 `acquire()` 固定协议版本、代 ID 与撤销信号。外来、已释放、已撤销租约不可用于新准入。
2. `openNative({ modelId, lease, restore?, historyPrefix?, continuation?, captureContinuation?, requirements?, resources?, signal? })` 在提供方队列内检查启停、协议、原生参数及必需的工具/流式/推理/图片能力，构造 schema 3 快照，校验恢复身份，然后读取凭据。
3. `prepareExchange(intent, { resourceRefs?, responseMode? }?)` 校验并捕获本轮精确资源引用集合及传输选择，只准备 immutable 增量意图、请求记录 ID、前驱记录 ID 和私有请求体，不发网络请求。同一 execution 只允许一个待启动或在途交换。
4. 单次 `start(onEvent?)` 返回 `{ result, done, cancel }`。Models 同时观察驱动结果和退出，只有资源实际退出、候选结果校验和上下文提交完成后，公共 `result` 才成功。
5. `close()` 幂等停止准入、取消在途操作并等待实际退出，返回仅本 execution 新增的 `records`、可选 `restoreState` 与 `cleanup`，随后释放私有凭据和上下文引用。

流式默认开启：配置中的 `streaming: 'unknown'` 与 `'supported'` 均允许流式，显式 `'unsupported'` 关闭；驱动返回的有效 `streaming: false` 仍会关闭流式。内置协议按这一规则构造原生 `stream` 字段。目录缺失的流式元数据继续保留为 `unknown`，不改写来源或已保存能力；已有 `unknown` 配置在下次开启 execution 时应用默认，无须刷新目录或迁移配置库。

`NativeResponseMode` 为 `stream | complete`。省略 `responseMode` 保持上述默认；显式 stream 要求有效流式能力，否则返回 `capability-unsupported`；complete 总是使用非流式完整响应，无须流式能力。驱动 descriptor 的可选 `responseModes` 声明显式模式，四种内置驱动均支持两种；旧扩展省略字段时默认调用仍可用，显式模式被拒绝。非法值以 `invalid-config` 拒绝，所有检查发生在请求准备成功前，不创建记录或发网，也不占用 execution 的待交换位置。回调存在与否不改变传输模式；同一 execution 可逐轮切换，选择不进入配置、参数、快照、意图或恢复记录，也不修改有效能力。驱动 `prepare()` 接收可选 mode，Chat 仅在流式时发送 `stream_options`。

提供方设置的 `timeoutMs` 表示提供方没有响应的等待上限，每次 `start()` 独立计时。首个事件到达前的资源读取与网络等待使用初始额度；每个已收到的原生事件都会重新计时，持续输出可超过该时长。计时在调用宿主观察者之前更新，未提供观察者或观察者已因异常脱离都不影响续期。提供方只发[等待信号](#等待信号)时也续期，但有总上限。complete 模式没有增量事件，正文开始后完整响应需在当次等待内到达。驱动 result 结算后停止响应计时，但公共 result 仍等待实际 done、清理与上下文提交；超时只发出取消，不能冒充资源退出。模型发现和连通性检查继续使用独立的总时限。

每次请求记录只保存本轮增量 intent，v2 的 request 顶层附本轮 resourceRefs，响应保存原生结果。NativeImageResourceRef 只含 id、sha256、byteLength、mimeType；NativeResourceResolver 是每个 execution 的受信端口，不持久化 reader、图片 bytes 或路径。Models 私有重建父链资源目录，驱动只可读取当前请求使用的引用。宿主按所选成功父路径提供展开的恢复记录；Models 验证协议、格式、可执行模型 ID、凭据恢复身份、模型定义版本、远端 ID、epoch、参数和执行语义能力，再由协议 codec 重建内存上下文。streaming 仅改变传输方式，不改变增量 intent、完整原生结果或记录 codec，恢复允许双向改变；旧非流式成功父链可继续为流式 execution，并逐轮选择 mode。名称与对象键顺序不影响恢复，跨账户、跨协议及任意参数转换不受支持。四种协议 writer 均为 2.2.0/v2，reader 明确支持 2.0.0/2.1.0/2.2.0 与 v1/v2 混合链；execution.recordFormatVersion 向宿主暴露当前 writer。仅旧文本历史允许 imageInput false→true，工具、搜索和推理能力仍严格匹配；旧 JSON 不重写。

`historyPrefix` 是受信宿主按当前协议准备的初始内存状态，格式为 `{ state, resourceRefs? }`。四种内置驱动都声明 `supportsHistoryPrefix`。宿主也可同时提供同协议的 `restore`，驱动从前缀开始应用后续的原生记录。Models 校验前缀中使用的图片引用及能力，发起请求时继续由受限资源端口读字节。前缀属于宿主历史，增量原生记录只记录本轮交换，恢复时宿主按已接纳的父链重建前缀。

`captureContinuation: true` 允许成功关闭的 execution 返回一个当前 Models 实例和驱动代次专有的内存句柄。其上下文、最后响应记录 ID 和资源引用可用于新 execution。宿主在业务持久结算成功后才可把它绑定到成功节点。传入 `continuation` 时单独开启 execution，核对当前恢复身份、原生参数和能力，读取本轮凭据。句柄失效时可按持久记录恢复。句柄不包含凭据、资源 reader 或取消句柄，生命周期限当前进程。

### Agent 执行端的工具授权

Personal Agent 和 Anybox Harness 使用 `createModelsComponent({ requireManagedTools: true })`。调用 `openNative` 时传入本轮允许的函数、可选搜索目标和逐请求准入回调。Models 根据提供方配置 ID、不可变版本与协议生成搜索目标。设置或 Key 产生新版本后，需要在 Agent 的环境权限里重新确认搜索。模型能力与原生参数仍是搜索可用的前提。

四种内置驱动在图片读取完成后、调用 HTTP 之前核对最终的协议工具数组。回调覆盖响应流及其退出。首次发送、工具续轮、Anthropic 暂停续轮和恢复均经过该检查。空清单会从有效参数中去掉模型预置搜索。单次纯文本生成同样校验空工具清单。已保存的受管绑定指纹参与原生历史与内存续接判断。协议回执能证明本地请求已结束，供应商内部已执行的搜索可能只在完成响应中可见。[实际 HTTP 回归](../../../packages/models/tests/managed-tools.test.mjs)

## 单次纯文本生成

`generateText({ modelId, instruction?, input, responseMode?, admit?, signal? })` 同步返回 `ProtocolOperation<GenerateTextResult>`；验证与业务失败通过 result 拒绝，使用固定 ModelsError.code。modelId 必须指向显式配置，不自动选模或替换；input 与提供时的 instruction 必须是非空白字符串，校验不改写文本。

生成捕获输入与协议代，开启新 execution，使用其初始化时固定的配置、凭据及原生参数构造意图，以 `responseMode`（缺省 complete）进行一次请求，提取文本后关闭 execution、释放租约并清理监听器，最后结算 result。公共结果仅有 `text/modelId/modelRevision/protocolId`，不公开原生响应、诊断、记录或恢复状态。每次调用相互独立，不接收历史、工具、图片、资源或参数覆盖，也不持久化临时历史。用途提示词、用途选模设置、标题和结果持久化归宿主。

`responseMode` 只改变传输方式，返回契约相同。complete 是一次非流式请求，正文之前的[等待信号](#等待信号)可以续期，此后整个响应必须在提供方的无响应超时内到达；stream 使用流式传输，每收到一个事件或等待信号就重置该超时，终态响应按与 complete 相同的方式读取。stream 要求协议声明该模式且模型有效支持流式，否则以 capability-unsupported 拒绝；非法取值为 invalid-config。

`admit(snapshot)` 是可选的受信同步回调，在 execution 打开之后、任何请求准备之前被调用一次，参数是将要服务这次调用的确切模型快照。回调抛出时生成以 `unavailable` 拒绝，不发送任何请求，execution 照常关闭；回调自己的原因留在调用方，不进入错误。Anybox Harness 的[上下文压缩](../execution/context-compaction.md)用它核对历史可以发往的账户范围和端点。

`NativeProtocol.textGeneration` 是可选纯函数适配器，包含 createIntent、validateParameters、readText；注册时捕获并冻结方法，随已有协议代管理，不另建注册中心。扩展同时声明 complete 并提供适配器才可生成，否则返回 capability-unsupported。四种协议分别映射 instructions、system 消息、system 文本块、system_instruction；完成判断和原生输出解释只在相应驱动适配器内进行。

Responses 只接受 completed，Chat 只接受 stop，Anthropic 接受 end_turn/stop_sequence，Gemini 只接受 completed。只提取最终文本，多个文本块按原生顺序以换行连接，格式原样保留，以空白检查判断输出存在。私有 reasoning/thinking 不加入结果。拒绝返回 refused-response；截断、预算耗尽、暂停或其他续轮状态返回 incomplete-response；工具调用返回 capability-unsupported；未知结构或无有效文本返回 invalid-response。Responses/Anthropic 的模型设置启用原生搜索工具时在发网前拒绝，仅声明支持搜索不影响生成。保存参数不改写，不隐式关闭推理、不续轮、不截断文本，超时复用提供方设置。

整次生成在首次异步调用前登记到 Models operations 和固定协议代 pending，所有权覆盖 execution 关闭、租约释放和监听器清理。result 无论成败均等实际清理完成；普通失败、取消和超时的清理成功时 done 成功，清理失败时 result/done 均拒绝 cleanup-failure，并登记现有 runtime/协议代清理失败状态。cancel 与外部 signal 幂等取消，注销和整根关闭取消并等待外层操作。首版不增加生成队列，各 Provider 可并行，宿主按用途控制并发；网络不占提供方设置队列，Key 编辑不被请求阻塞，也不产生队列自等待。

## 生命周期、取消与失败

`apply` 先登记 Effect，再恢复孤立槽清理和模型配置同步，随后提供服务，不在启动中运行长期网络循环。组件关闭同步停止新调用、取消初始化与查询操作，注销全部拥有的协议代，等待 execution、操作以及已准入写入任务。

`unregister()` 同步撤销该代准入和租约，关闭该代 execution，并等待该代的整次生成、凭据初始化、发现和检查退出。旧代不会删除替代代或取消其他协议。该保障只覆盖 Models 拥有的资源，宿主仍需等待 Run 工具与结算。

取消不是退出，超时后仍等待资源 reader 与 transport 清理。各协议的资源读取、摘要/长度验证和 wire 物化都在 start 之后，done 包含两类资源退出。图片缺失/损坏分别报告固定 resource-unavailable/invalid-resource，32 MiB 序列化请求上限报告 request-too-large；不能忽略图片继续发网。提供方以结构化错误码报告请求超出模型上下文窗口时，报告固定 `context-window-exceeded`：Responses 和 Chat Completions 识别错误码 `context_length_exceeded`（被拒绝请求的 4xx 错误体、失败的终态响应和流内错误），单次文本生成另外识别 Anthropic 的停止原因 `model_context_window_exceeded`。分类只看错误码，不解析错误消息；只在消息里说明超窗的提供方（Anthropic 与 Gemini 的 HTTP 400）保持 provider-failure。驱动 `done` 失败时记录 `cleanup-failure` 并终止损坏的待决结果；迟到输出不能改写冻结退出报告。任何交换失败都使该 execution 的完整记录链不可恢复，即使随后重试成功。

四种内置驱动在流式超时、取消、断连或解析失败时，将已接纳的文本、推理/thinking 与工具参数分片按协议原生形状保存为 diagnostic；未通过解析的原始失败帧不写入记录。Models 在 execution 退出前清除诊断中的认证字段与捕获凭据值，再由受信宿主持久化。Anybox Harness 失败结算、后续 HTTP 轨迹读取与重启后均可通过既有白名单投影查看已经收到的内容；诊断不会变成成功节点、可恢复上下文或可执行工具调用。没有已接纳内容时不虚构成功响应。事件观察者抛错或异步拒绝只使该观察者脱离，不改变执行结果。

### 提供方地址与重定向

四种内置驱动的[共用 HTTP 传输层](../../../packages/models/src/protocols/transport.ts)只向配置的 `baseUrl` 加协议路径发送请求。模型发现的每一页、连接检查、受管和非受管模型调用均使用 `redirect: 'error'`，即使无需认证也不跟随同源或跨源重定向，避免转发凭据和请求正文。替换 `fetch` 时也须遵守这一选项。

使用 Node.js 原生 `fetch` 时，重定向按 `provider-failure` 处理，不自动重试。如果原地址依赖跳转，请将提供方地址更新为最终的 API 根地址。[models.dev 公开目录](catalog-source.md)使用独立的匿名请求，不受此规则影响。

### 等待信号

请求排队或模型长时间思考时，有的提供方会持续发送不含内容的信号，表示连接有效、仍在处理。以下信号让 `timeoutMs` 重新计时：

- 流式响应中的 SSE 注释行，例如 DeepSeek 的 `: keep-alive` 和 OpenRouter 的 `: OPENROUTER PROCESSING`。传输层统一识别，四种协议都适用。
- Anthropic 的 `ping` 事件。
- 非流式响应正文之前的空行。

等待信号不是模型内容：不通知观察者，不写入记录，也不妨碍[请求重试](#请求重试与失败分类)。从请求开始或最近一个原生事件起满 10 分钟后，信号不再续期，请求最迟在下一个 `timeoutMs` 内以 `timeout` 结束；重发共用这 10 分钟。没有写完的 SSE 行、事件和正文不算等待信号。驱动经 `ProtocolConnection.onWaiting` 报告信号，发现和检查不使用它。

### 请求重试与失败分类

execution 发出的请求在没有收到任何模型内容时可以自动重发，覆盖普通交换与单次文本生成；发现和检查不重试。规则在 [retry.ts](../../../packages/models/src/retry.ts)：

- 只重发 `rate-limited`、`provider-unavailable`、`connection-failed`。已经收到任一事件、超时、取消、响应无效和其他拒绝都直接失败。
- 缺省等待 1、2、4 秒后各重发一次，每次另加至多四分之一的随机延迟。提供方用 `Retry-After` 要求更长时间时按其等待，超过 20 秒则不等待，直接报告失败。`createModelsComponent({ retryDelaysMs })` 可替换等待表，空数组关闭重试。
- 重发发生在同一次驱动发送之内：exchange、原生请求记录和受管发送准入各只有一份，后一次发送等前一次连接实际退出后才开始，清理失败不再重发。准入被撤销、取消或关闭会立即结束等待。等待时间不计入无响应超时，每次发送重新计时；只收到过[等待信号](#等待信号)的请求仍算没有收到内容。

被拒绝的请求按状态码分类，不读取错误消息：

| 类别 | 条件 |
| --- | --- |
| `authentication` | HTTP 401、403 |
| `insufficient-balance` | HTTP 402；Responses 与 Chat Completions 的 4xx 错误码 `insufficient_quota` |
| `rate-limited` | HTTP 429 |
| `provider-unavailable` | HTTP 408 与 5xx |
| `connection-failed` | 连接无法建立或中途断开，fetch 报告了网络错误码 |
| `provider-failure` | 其他状态码、没有网络错误码的请求失败，以及响应内报告的失败 |

`providerFailure(error)` 返回状态码、网络错误码、`Retry-After` 和发送次数，供受信宿主保存。它们不是错误对象的公开属性，也不含响应正文。

## 限制与扩展

有效图片能力是配置声明与已实现驱动的交集；Responses、Anthropic、Gemini、Chat Completions 均已实现。工具、图片、搜索与推理能力仍要求显式声明，缺失推理模式不猜测；流式采用上述默认开启规则。配置和 Key 修改只影响新 execution。公共错误使用固定 `ModelsError.code`；非秘密查询不因系统凭据不可用而被全部关闭。原生记录和原生事件均属于受信边界，不能原样推送浏览器。

可替换 [配置库与停机编辑](json-store.md)、[SQLite Store](store.md)、[Vault](vault.md) 或注册其他 `NativeProtocol`；协调层保持与协议停止语义无关。`createNativeEventQueue` 是可选有界订阅帮助函数，不是新组件，也不是恢复存储。

## 测试与关联文档

[request-redirect.test.mjs](../../../packages/models/tests/request-redirect.test.mjs) 用本机 HTTP 服务验证提供方返回重定向时，目标地址收到的请求数为零。

[request-retry.test.mjs](../../../packages/models/tests/request-retry.test.mjs) 用真实断线和四种协议验证重发条件、次数、等待期间的取消与关闭、前一次连接的退出顺序、超时计时、受管发送只准入一次，以及各状态码的分类。

[runtime.test.mjs](../../../packages/models/tests/runtime.test.mjs) 验证独立执行、无新事件超时、持续事件续期、观察者隔离、实际退出、恢复身份和 epoch；[lifecycle-review.test.mjs](../../../packages/models/tests/lifecycle-review.test.mjs) 验证注销、清理失败与迟到结果；[unified-models.test.mjs](../../../packages/models/tests/unified-models.test.mjs) 和 [source-definitions.test.mjs](../../../packages/models/tests/source-definitions.test.mjs) 验证补齐与来源并发；[connection-deletion.test.mjs](../../../packages/models/tests/connection-deletion.test.mjs) 验证删除及恢复日志；[boundary.test.mjs](../../../packages/models/tests/boundary.test.mjs) 验证输入边界。

[native-protocol-agents.test.mjs](../../../tests/native-protocol-agents.test.mjs) 覆盖四协议流式超时与缺失终态后的部分内容持久化、HTTP 轨迹读取和重启读取，并验证不创建成功节点、不执行工具分片、不把失败内容带入新根分支。

[stream-failure-diagnostics.test.mjs](../../../packages/models/tests/stream-failure-diagnostics.test.mjs) 验证四协议超时、取消、断流和解析失败时保存已接纳的文本、推理与工具分片，保持固定错误、凭据脱敏及不可恢复边界。

[streaming-defaults.test.mjs](../../../packages/models/tests/streaming-defaults.test.mjs) 覆盖目录省略 streaming、自动基础配置、原生请求默认流式及结果返回前的连续文本增量，并验证显式关闭；runtime 测试同时验证驱动禁用、既有 unknown 配置与双向 streaming 切换的原生恢复。

[response-modes.test.mjs](../../../packages/models/tests/response-modes.test.mjs) 覆盖四协议实际 JSON/SSE 请求、非法/不支持模式准备前拒绝、回调独立、同 execution 切换以及 2.0.0/2.1.0/2.2.0 历史恢复。[text-generation.test.mjs](../../../packages/models/tests/text-generation.test.mjs) 使用内存 Store/Vault 和假 transport 覆盖提示词映射、格式、隔离、配置捕获、取消及清理边界，不调用付费模型。各协议适配与公共错误矩阵见 [Responses/Chat 生成](../../../packages/models/tests/responses-chat-generation.test.mjs)、[Responses/Chat 错误](../../../packages/models/tests/generation-responses-chat-errors.test.mjs)、[Anthropic/Gemini 生成](../../../packages/models/tests/anthropic-gemini-generation.test.mjs)、[Anthropic/Gemini 错误](../../../packages/models/tests/generation-anthropic-gemini-errors.test.mjs)。

[native-images.test.mjs](../../../packages/models/tests/native-images.test.mjs) 验证资源引用、单 execution reader、v1 加法恢复、取消与实际清理和请求体积边界；[multimodal-protocols.test.mjs](../../../packages/models/tests/multimodal-protocols.test.mjs) 覆盖 Responses、Anthropic 和 Gemini 的图片物化、JSON/SSE、混合版本恢复与失败清理。

参见 [原生框架设计](../../native-protocol-agent-framework-design.md) 与 [Models 包使用说明](../../../packages/models/README.md)。
