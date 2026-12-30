# harness server 独立部署与多设备连接

[应用模块化分发与按需安装](application-packages-design.md)已确定最小宿主、可选公共能力与具体应用独立安装的方向；SQL 业务存储、设备连接和目录能力按实际消费者选择；客户端服务、harness server 与 Computer worker 继续遵守[运行角色和生命周期约定](runtime-roles-and-distribution.md)。Linux 最小宿主可使用本地签名包或应用中心安装后启动执行端。本文也保留静态组合和独立业务服务的部署方式。自包含运行时及三平台正式发行仍待完成。

harness server 是 Anybox Harness 的通用服务端核心，可部署在本地设备或远端服务器。静态组合执行端支持 macOS / Linux，要求 Node.js >=22.13.0。命名与客户端边界见 [命名规范](naming.md)。每台设备独立运行一个应用宿主，在同一个根上按 Anybox Harness 打开目标装配内部 Models、Prompt 和 Agent 能力，并独立保存配置、业务数据库与附件目录。本机客户端拥有独立 `client.sqlite` 与系统凭据命名空间，不需要本机 harness server 在线。

## 用空宿主部署到无桌面的 Linux

可使用[携带独立 Node 的宿主目录](desktop-packaging.md#linux-自包含预览)，也可给[普通目录](modules/package-management/archives.md#构建与使用)提供 Node ≥22.15。每个服务目录运行一个已安装应用的执行端，无需客户端、桌面会话、源码或 npm 安装。用户级 systemd 管理另需可用的用户 D-Bus。

**安装和配置。** 将匹配平台的 `host/`、签名应用包和已独立核对发布者公钥及别名的信任策略放在固定发行目录。示例从该目录执行，使用全新私有数据目录，信任策略需保留。按实际文件名替换版本和架构。

```sh
umask 077
root="$HOME/.local/share/Anybox/primary"
trust="$PWD/host/application-trust.json"
anybox() { "$PWD/host/anybox" "$@"; }
anybox install agent-0.1.18-linux-x64.anybox-app --directory "$root" --trust "$trust" --request-id first-install
anybox server setup --directory "$root" --app agent --trust "$trust" --port 3001
```

上例使用包含管理员策略的 `--bundle-node` 产物。普通目录使用 `node "$PWD/host/anybox.mjs"` 作为命令入口，并把 `trust` 设为独立核验过的策略路径。

若信任文件已配置[应用中心](modules/package-management/installation.md#应用中心)，可省去手工复制应用包，将上面的文件安装命令替换为以下两行，再运行同一个 `server setup`。这些命令在服务器上执行，桌面业务连接没有远程安装权限。

```sh
anybox catalog --directory "$root" --trust "$trust"
anybox install --from-catalog agent --directory "$root" --trust "$trust" --request-id first-install
```

宿主只监听 `127.0.0.1`。同机反向代理已就绪时，可在 setup 传入 `--url https://agent.example.com` 检查外部地址，代理要求见[HTTPS 和进程服务](#https-和进程服务)。首次启动前地址可能尚无响应。查看 [Harness 检查结果](modules/web/harness-http.md#无界面服务器的安装检查)，特别注意默认凭据集合是否锁定。仅有进程或开机启动成功，不能证明模型密钥可用。密钥由应用写入系统 Vault，禁止写入命令行、服务文件或配置文件。

**授权和启动。** 在停服时运行下列授权命令，标准输出只显示一次设备令牌，标准错误输出实例与设备 ID。仅在私有终端查看或直接传给受信客户端，避免录屏、日志和重定向到文件。每台设备使用不同名称。已运行时可通过[访问令牌管理](#令牌管理与恢复)增发、撤销。

```sh
anybox server issue-token --directory "$root" --name laptop
anybox server start --directory "$root"
anybox server enable --directory "$root"
anybox server status --directory "$root"
```

在桌面 Harness 的「添加连接」中填写 HTTPS 地址并完成设备授权。也可在本地电脑使用 `ssh -NT -L 127.0.0.1:13001:127.0.0.1:3001 user@server`，连接 `http://127.0.0.1:13001`。重启后用同一设备和会话再次调用模型。需在无人登录时运行的机器还要确认服务账户的 Linger 和凭据库可用，宿主不替管理员更改这两项设置。

**维护。** 将上述动作替换为 `stop`、`restart` 或 `disable`。开机设置与当前启停分开。前台调试可用 `anybox server run --directory "$root"`，先停掉同目录后台服务。安装或修改设置前也要停服。注册库独占、启动恢复和适用边界见[无界面执行端](modules/package-management/registry.md#无界面执行端)。

## 只运行一个应用的业务服务

[D0a.1](application-standalone-services.md)为 Anybox Harness 提供自己的服务入口 `anybox-harness-server`，支持 `serve`、`init`、`recover-access`、`new-identity`。只安装该应用及其声明依赖即可运行，无需 host、distribution 或另一应用；它自己负责 HTTP、设备认证、流式和信号关闭。CLI 默认回环端口为 3001，配置与工厂见 [Harness README](../packages/app-harness/README.md)。

原 `anybox harness-server` / `npm run harness:server` 保留两个正式应用的 Anybox 默认组合，桌面和客户端入口不变。应用独立运行沿用 `ANYBOX_HARNESS_DATABASE` 与默认 `./data/harness.sqlite`、原实例身份、令牌和迁移；先停止原持有者再切换入口。同一文件不能由托管或两个独立服务并发打开，单独更换端口不足以并行运行。独立服务不提供宿主应用管理页面或独立客户端界面，下文默认命令仍描述原兼容组合。

## 开发仓库启动

```sh
npm run web:local
```

`web:local` 显式启动本机 harness server 与客户端，打开 Anybox Harness 或 Personal Agent 后，各应用自动建立自己的「本机」连接，无需初始化命令或手工复制令牌。本机默认服务地址 `http://127.0.0.1:3001`，客户端页面 `http://127.0.0.1:3000`。客户端与执行端共用一个 Node.js 进程及一个 Nya 根；两侧 HTTP 监听地址保留，本机配对通过进程内私有回调完成，应用各自持有连接；本机令牌由启动器在每次启动时重新发行，只保存在客户端连接组件内存中，不进入系统 Vault、SQLite、环境变量、日志或浏览器。重启复用原实例与连接，以前启动发行的本机令牌被撤销，端口改变时更新原连接。配对不自动打开执行端 Agent 或配置模型，仍通过原有运行目标和模型设置显式启用。

本机连接不需要系统凭据库：凭据库锁定、不可用或无法弹出解锁窗口（例如无图形会话的后台启动）时，本机连接仍自动就绪，用户无须配置。远端连接的令牌仍只保存在系统凭据库，凭据库不可用时保存或使用远端连接报告 `credential-unavailable`，不会改用文件或 SQLite。harness server 启动失败时仍保留客户端供管理远端连接。该自动配对仅授予当前组合启动器实际创建的本机执行端，不按环境变量中的地址或实例 ID 接管其他服务。

独立部署的执行端继续先运行 `npm run harness:server:init`，初始化命令只在本次终端输出完整设备令牌。在 Anybox Harness 的「设置 → 这台电脑 → 客户端」打开「Agent 服务连接」，填写地址与令牌，配对后仅保存到客户端系统凭据库。执行端已运行时不能再通过初始化命令并发打开同一业务库。

`npm run client` 与 `npm run web` 都只启动客户端，连接远端时无需运行本机 harness server。`npm run harness:server` 单独启动执行端；`npm run computer:worker -- <独立数据目录>` 单独启动 Computer worker。旧 `npm run harness` 和 `npm run harness:init` 保留为服务端兼容别名。显式 `npm run web:local` 将客户端与 harness server 组合在同一进程及根中；配置或监听初始化失败且清理已确认时，客户端仍可启动并连接远端，清理未知则整个启动失败。停止该命令会关闭两侧准入并由唯一根完成资源退出。关闭浏览器或单独客户端服务不会取消任何远端 Run；重新连接通过原实例和幂等键补查。取消 Run 是单独的显式操作，关闭远端进程仅由其宿主负责；Anybox Harness 连接管理通过「启动 Agent」「停止 Agent」显式控制对应设备的执行组件。

共享构建后，开发目录和 Node 发行物均可使用以下入口；分派器只动态加载选中的角色。`--help` 和未知角色不装配任何服务。原角色 main 保留独立调用能力，已有 systemd 与 worker 进程入口无需迁移。

```sh
node packages/distribution/dist/entrypoints/anybox-main.js client
node packages/distribution/dist/entrypoints/anybox-main.js harness-server
node packages/distribution/dist/entrypoints/anybox-main.js harness-server init
node packages/distribution/dist/entrypoints/anybox-main.js computer-worker /absolute/worker-data
```

这些命令使用当前 Node 运行时；Anybox Harness 0.1.2 已接入 Windows 原生 Computer，命令和可选工具运行时见[原生平台支持](native-platform-support.md)。Computer 独立附着管理 CLI 已补齐，见 [独立管理](computer-worker-management.md)；系统服务安装器仍待实现。

新安装显示代码注册的应用目录，正式目录提供 Anybox Harness 与 Personal Agent。打开 Anybox Harness，从项目侧栏底部进入「设置 → 这台电脑 → 客户端」，配对本地或远程服务并启动对应 Agent。多连接时在项目侧栏顶部切换[工作区服务](modules/web/client-connections.md#工作区服务)。如需更改新项目的默认电脑，在[设置侧栏](modules/web/web-frontend.md#anybox-harness-设置)打开对应服务的「工作电脑」，选中目标后点击「设为默认」。选择服务不会自动启动 Agent 或本机执行服务。已有 run-state 的安装在首次迁移时保留 Agent 运行目标。

添加项目时先确认主工作区所在电脑和项目目录。目录浏览、系统窗口的可用条件和旧服务兼容规则见[项目目录选择](project-directory-picker.md)。`ANYBOX_PROJECTS='["/srv/my-project"]'` 在 Agent 能力每次成功装配时幂等登记项目，包括首次在运行中启用。

## 可独立安装的发行物

仓库开发可使用相邻 NyaCore；发行物将构建后的 Nya、Models（含离线目录快照）和 api-key-manager 打成固定 tarball，不保留相邻目录依赖。

```sh
npm run release -- /tmp/anybox-app-release
# 复制整个发行目录到目标机器，再在目标机器执行：
npm ci --omit=dev --include=optional
npm run harness:server:init
npm run harness:server
```

每个 Node 发行包只适用于构建机的操作系统和 CPU 架构。请分别在目标环境构建，按 `release.json` 中的 `platform` 和 `arch` 分发。构建和发行都会验证登记的浏览器入口、相对依赖、MIME 与全部资源文件。输出目录必须为空。`package-lock.json` 固定全部直接、间接与平台可选依赖，`release.json` 记录内置包完整性和锁文件 SHA-256。目标机器运行 `npm ci --omit=dev --include=optional` 准备匹配平台和架构的 keyring、sharp、随包 ripgrep 等原生依赖；不要直接复制另一种平台的 node_modules。目录快照随 Models 包携带，普通构建与测试不更新快照。

## 配置与持久目录

| 环境变量 | 默认值 / 用途 |
| --- | --- |
| `ANYBOX_HARNESS_BIND` | `127.0.0.1`，推荐由同机反向代理接入 |
| `ANYBOX_HARNESS_PORT` | `3001`，执行 API 端口，0 为临时端口 |
| `ANYBOX_HARNESS_NAME` | `harness server`，新实例显示名称；已有实例名保留 |
| `ANYBOX_HARNESS_DATABASE` | `./data/harness.sqlite`，含 `host-access`、`app-products` 与各业务迁移域 |
| `ANYBOX_MODELS_CONFIG` | 停机编辑文件，默认 `./data/models.json`。配置库在该路径后追加 `.sqlite` |
| `ANYBOX_MODELS_DATABASE` | 旧配置导入源，默认 `./data/models.sqlite`。仅首次装配且没有 JSON 时读取 |
| `ANYBOX_MODELS_CATALOG_DATABASE` | 旧 Models 路径旁的 `models-catalog.sqlite`；独立覆盖 JSON 路径不移动它 |
| `ANYBOX_IMAGE_ASSETS_DIRECTORY` | `${harnessDatabasePath}.images`，原字节 |
| `ANYBOX_PROJECTS` | `[]`，JSON 绝对路径数组 |
| `ANYBOX_MODELS_NAMESPACE` | `anybox.models`，模型凭据 |
| `ANYBOX_COMPUTER_WORKER_NAMESPACE` | `anybox.computer-worker`，本机 worker 附着到远端 harness server 时保存单元凭证的系统凭据命名空间；由本机 harness server 拉起的 worker 继承环境 |
| 旧 `ANYBOX_COMPUTER_UNIT` / `ANYBOX_COMPUTER_ATTACHMENT` | 已移除；非空配置启动时报错，请删除并在创建项目时显式选择执行环境 |
| `ANYBOX_CLIENT_DATABASE` | `./data/client.sqlite`，客户端连接记录 |
| `ANYBOX_CLIENT_NAMESPACE` | `anybox.client`，客户端访问凭据 |
| `ANYBOX_WEB_PORT` | `3000`，回环客户端页面端口 |

harness server 的端口规范变量为 `ANYBOX_HARNESS_PORT`；配置解析保留旧 `ANYBOX_WEB_PORT` 入口作为兼容回退。客户端继续使用 `ANYBOX_WEB_PORT` 配置自己的页面端口。

接入远端电脑无需重启服务。通过目标服务的“工作电脑 → 接入另一台电脑”或 `POST /units/attach-codes` 生成 `computer` 附着码。在提供工具的电脑上通过[本机工具服务或 CLI](computer-worker-management.md)填写目标 harness server 的 HTTPS 地址和附着码，设定目录与工具上限。worker 以 `Unit` 凭证拨出。刷新电脑列表后，可以将这台电脑设为[默认工作电脑](modules/computers/environments.md#默认工作电脑)，也可在添加项目时单独选择。通过 API 创建项目时，`POST /projects` 传 `computerAttachmentId` 指定目标，省略时仍使用服务所在电脑。远端单元已离线且项目不可用时，新 Run 在准入阶段以 `project-unavailable` 拒绝；已接受操作仍保留原单元与操作身份，重连后按原 ID 查回，不切换环境或重放未知副作用。

本机 harness server 使用服务器 Computer 的实测形态（2026-10-15）：服务器上的 Anybox Harness 执行目标与 worker unit 保持运行（它是该 worker 的附着控制面），本机 harness server 只监听回环，因此由本机建立 SSH 反向隧道 `ssh -N -R 127.0.0.1:3101:127.0.0.1:3001 <user>@<server>`，服务器 worker 以 `harnessUrl=http://127.0.0.1:3101` 拨出：拨出规则只对回环放行明文 HTTP，加密由 SSH 负责；隧道端口只在服务器回环可达，拥有者路由仍要设备令牌、单元路由仍要附着凭证。附着后在本机 `POST /projects` 传服务器目录路径与 `computerAttachmentId` 即可，同时仍可服务本机项目；隧道由本机终端或 launchd 保持，断开期间该单元离线。

执行端 Models 配置库、编辑文件、迁移备份、旧 SQLite 导入源、目录缓存、业务数据库与客户端数据库必须分开，不能共用文件或文件别名。客户端配置中只有令牌引用，没有完整令牌。业务库只存设备令牌 SHA-256 摘要；这些令牌均代表实例拥有者，Prompt 仍映射 `local-web-user`。不使用 dotenv。

Linux 的 Models 凭据和客户端凭据要求用户 D-Bus 会话中可用且已解锁的 Secret Service；禁止退回内核 keyring、文件或 SQLite。无桌面服务器需由运维准备 Secret Service 和解锁过程。凭据库不可用时仍可查看非秘密元数据，但不能读取 Key 或保存、使用远端连接的令牌；启动器自动建立的本机连接不依赖凭据库。macOS 使用当前用户 Keychain。

### 模型配置升级与备份

Anybox Harness 和 [Personal Agent](modules/personal-agent/runtime.md#数据与凭据) 分别在执行端首次打开应用时升级。只启动客户端不会迁移数据。以下用 Anybox Harness 的默认文件名说明。

| 文件 | 用途 |
| --- | --- |
| `models.json.sqlite` | 当前配置库，保存定义、全部版本、设置、来源同步状态、凭据引用和清理意图 |
| `models.json` | 与配置库配套的小型 JSON，供停机编辑当前设置 |
| `models.json.v3.bak` | 从 JSON 升级时保留的原文件，旧版 schema 1、2、3 均使用此后缀 |
| `models.sqlite` | 更早版本的导入源，可能已落后于现有配置。升级后继续保留 |
| `models-catalog.sqlite` | 公开目录缓存，单独管理 |

1. **升级前**，正常停止使用同一数据目录的服务，等待进程和存储实际退出。备份原配置、旧库、业务数据库和附件，给新库、原文件副本以及事务临时文件留足磁盘空间。密钥始终由所属用户的系统 Vault 保管。
2. **首次打开应用**，新库不存在时优先导入原 JSON，校验通过后保留原文件的逐字节备份，在原路径生成编辑文件。原 JSON 不存在时才尝试导入旧 SQLite。若迁移中断，用同一版本和路径重启，系统会核对已提交的状态并尝试补齐文件。遇到文件损坏、身份冲突或备份不匹配时，保留现场并排查，避免删除文件后回退到过期配置。
3. **升级后备份或迁机**，先正常停服，将同一时间点的配置库、编辑文件和已有的迁移备份一起复制。业务数据和附件按原有归属一并备份。变更 `ANYBOX_MODELS_CONFIG` 时也要按新前缀迁移配套文件。单独复制编辑文件无法恢复历史或凭据引用，跨设备还需让目标账户能够使用相应的系统凭据。
4. **回退旧代码**，停服并另存当前数据，在单独的恢复目录使用升级前对应版本的完整备份。旧程序无法使用新的编辑文件。自动生成的 `.v3.bak` 只包含升级时的 JSON，后续修改不会写回旧文件或旧库。若期间更换或删除过 Key，还要核对原有凭据是否仍可用。

### 模型 JSON 配置

`ANYBOX_MODELS_CONFIG` 指定编辑文件。未设置时，系统将 `ANYBOX_MODELS_DATABASE` 路径的 `.sqlite`、`.sqlite3` 或 `.db` 后缀换成 `.json`，其他路径则追加 `.json`。目录缓存的默认位置仍取旧 Models 路径所在目录。配置库、备份和锁文件都随编辑文件路径确定，具体见 [Models 配置存储](modules/models/json-store.md)。

没有已有模型配置时，启动只加载 models.dev 目录，不自动创建“迁入”连接或默认模型。在设置中打开目标服务的“模型管理”，在左列选中提供方，在右列填写 API 设置与 Key。保存并完成认证后，左列打开该提供方的模型列表，系统自动准备适用模型。旧 `ANYBOX_LLM_*` 已停止解析与导入，也不读取或复制旧模型凭据；已有连接、模型配置、Key 引用及历史保留。

模型设置只读展示工具、流式、图片输入、服务端搜索与推理能力，包括推理档位、模式和预算范围。推理能力为“支持”表示模型可以使用推理；实际启用方式和档位由可编辑的原生生成参数与提供方默认行为决定。

人工修正能力时，先等活动 Run 结束，再在「设置 → 这台电脑 → 客户端 → Agent 服务连接」中停止对应服务的 Agent。确认已停止后打开 JSON，在 `modelSettings` 数组中按 `id`、`providerId` 和名称定位模型配置，只修改该项的 `capabilities`。下面示例展示 `capabilities.reasoning` 的写法。

```json
{
  "support": "supported",
  "efforts": ["low", "high"],
  "modes": ["enabled", "disabled"]
}
```

实际模式与档位须符合模型和协议。`support` 只接受 `supported`、`unsupported`、`unknown`，预算声明使用 `budget: {"min": ..., "max": ...}`。保留 `storeId`、记录 ID、关联、协议和版本字段。通过管理界面增删连接和管理 Key，不要直接增删数组项或将 Key 写入文件。目录刷新不覆盖已保存配置能力。

保存后重新启动该设备的 Agent，或重启 harness server。启动时校验修改并生成新配置版本，地址或认证方式变化还会更新 `historyScopeEpoch`。格式、关联或身份错误会保留文件并拒绝启动。与原生参数冲突的能力不能用于执行。运行中外部编辑会使后续保存报告冲突，刷新浏览器不会重新加载文件。后续执行使用重新加载的配置，历史保持原快照。

## HTTPS 和进程服务

远端地址必须是 HTTPS。显式 `127.0.0.1` / `[::1]` 可使用 HTTP；不按域名解析或转发头推断本机身份。TLS 证书由外部反向代理管理，参考发行物中的 `deploy/harness-server.nginx.conf.example`。SSE 必须关闭缓冲、缓存并保持长连接，图片请求大小不能小于 10 MiB。API 不信任代理注入的业务用户身份。

`deploy/harness-server.service.example` 为 Linux 用户级 systemd 示例。按实际 Node 路径和安装目录修改，准备凭据服务后以 `harness-server.service` 安装到 `~/.config/systemd/user/`，再用 `systemctl --user daemon-reload` 和 `systemctl --user enable --now harness-server` 启用。`KillMode=control-group` 保留该服务范围内的强制清理。正常停止先关闭应用准入，持久取消已接受 Run，等待所属 Run 的工具/scope 实际退出和结算；独立 idle worker 保持运行，停止 worker 服务才关闭其根。连接管理中的「停止 Agent」仍保守拒绝忙碌；宿主悬浮菜单及应用管理中的「停止应用」控制 Anybox Harness 客户端，其生命周期保持独立。

Computer worker 默认独占 `${harnessDatabasePath}.computer-worker`，内含 worker.sqlite、身份、私有回环 endpoint 和图片/结果资料。它与 Authority 业务库分别使用排他连接，不能共用数据库或目录。运行进程被 SIGKILL 后，业务库 OS 锁释放，新进程从同一目录查回原 worker、声明和结果；模型响应尚未保存或没有新恢复信封的旧 Run 仍 interrupted，不自动重发。

worker 目录固定给一个 Authority，不与其他业务库或设备实例共享。升级/完整备份先正常关闭应用并等所属 Run 实际退出，再明确停止独立 worker 服务及等待它的根清理；分别备份 Authority 业务库/图片目录和 worker 目录。应用关闭失败时入口以退出码 1 结束，并把错误链（AggregateError 成员与 cause）逐行打印到 stderr，systemd 下可在 journal 中查看。应用关闭本身不会停止 idle worker，不能将此误认为 worker.sqlite 已可按停机文件复制。

开发启动按需 detached 创建 worker，保证只强杀 Runtime 进程时 worker 继续。detached 不脱离 systemd cgroup；生产部署需安装独立的 [computer-worker.service.example](../deploy/computer-worker.service.example)，先启动 worker unit 并确认该目录 endpoint 已就绪，再启动 harness server。两份 unit 的目录必须与同一业务库匹配，且不能通过 PartOf/BindsTo 或共同停止范围把 worker 绑到 Runtime。Authority 的代理会认证并复用该目录已有 endpoint，无须重新执行工具。缺少现有 endpoint 而由 harness server 自动启动的 worker 会留在其 cgroup，不能据此承诺整个 Runtime 服务的重启接续。

独立 worker 自己的 unit 仍用 `KillMode=control-group` 管理其进程组；应用正常关闭会取消并排空所属 Run，停止 worker unit 或共同 cgroup 还会终止执行服务，这些都与 Runtime 进程异常退出不同。worker 永久丢失后 starting/running 操作只能 outcome-unknown，保留已知事实并拒绝重放，不能把这个场景宣传为接续成功。worker 异常退出后由下一次本地调用重新启动（例如旧服务端附着 API 或新的本机 Run；新版独立管理需明确点击启动），没有本地调用就不会重启：只作为远端 harness server 单元使用的设备（U1 的 Mac 等）必须由 systemd、launchd 等外部监督 worker，否则 worker 崩溃后该单元一直离线，远端 Run 保持 running 直到单元回来或被取消。升级或重启远端 harness server 时，远端单元的拨出循环在产品 `applying` 期间收到 `product-unavailable` 而 offline，并按最长 15 秒的退避自动重连，不需要重新附着；绑定该单元的项目在此期间不可用，新 Run 准入被拒绝。当前故障注入实测的是 Runtime PID 的 SIGKILL 与存活 worker 身份；systemd 服务和真实 macOS 部署需按实际运维环境另行验收。

独立 worker 已使用 Anybox Harness 包内的原生进程适配，支持 Windows 的 Job Object 与 Unix 进程组；Windows 通用命令默认 PowerShell 7，固定 Bash 契约使用原生 Git Bash，文件工具安装在同一 worker 根。此能力不依赖其他应用。Windows 需要匹配的 helper 和 shell；普通 Node 默认本机运行时，Electron 需独立 Node 或已有 launch 适配。当前宿主包管理 prepare 与独立角色在 Windows 的限制仍保留，不能把原生 worker 支持扩大为宿主安装、系统服务或成品发行验收。具体配置与历史/本轮记录见[原生平台支持](native-platform-support.md)。

## 令牌管理与恢复

所有执行接口要求 Bearer。`GET /api/v1/instance` 返回身份、名称、API 版本和能力；后续业务请求还必须携带 `X-Anybox-Instance-Id`，在处理业务前核对身份。

认证后的 `POST /api/v1/access/tokens {"name":"Laptop"}` 发行设备令牌并只返回一次完整值；GET 同路径只列元数据；`POST /api/v1/access/tokens/:id/revoke {}` 幂等撤销，关闭该令牌的观察连接、拒绝后续请求，保留已接受 Run。客户端「连接管理 → 访问令牌」提供同样操作。

丢失全部有效令牌时停止服务，再执行 `node packages/distribution/dist/entrypoints/harness-server-main.js recover-access "Recovery device"`。命令必须取得数据库排他锁，在线服务仍运行时拒绝恢复。正常重启、同一实例的备份恢复保留 instanceId；复制数据创建另一台独立实例时，停机执行 `node packages/distribution/dist/entrypoints/harness-server-main.js new-identity "New owner"`，生成新身份并撤销全部继承令牌，然后按新实例配对。

## 旧数据与异常恢复

Session、Models 与附件原有格式不因部署拆分或产品停用改变。只读 Anybox Harness 应用定义来自代码，打开目标保存在各进程业务库 app-products v2 独立迁移域。停用保留全部领域数据；重新启用时重新建立组件运行代。执行端 Models 配置和系统凭据仅在打开所选 Agent 时初始化；两个客户端应用各自在打开时安装私有连接组件，凭据仅在该应用连接管理、租约或本机配对需要时访问；应用停止等待自己的连接操作退出，基础目录适配的按需装配留 D0b。空应用外壳不启动 Models 目录刷新或图片目录。业务 SQLite 使用实际取得且跨事务保留的 `locking_mode=EXCLUSIVE` 锁；进程退出即由 OS 释放。若存在旧版无所有者 `.lock` 目录，**在打开数据库前拒绝启动**。停止所有旧宿主、离线确认没有持有者、备份数据库后，由运维显式移走该旧目录；应用不会猜测并自动删除。

浏览器新状态以 instanceId 限定项目、会话、资源和模型；连接 ID 只负责本机路由。旧键完整保留。只有组合启动器确认本机身份，且旧会话与项目在该实例验证匹配后，才复制旧布局、草稿、位置和 pending 到新命名空间；无法确认时保留待确认提示，不重发旧 pending。未知请求结果始终向原实例查询。

## 验证入口与验收限制

运行 `npm run check`。新增测试覆盖身份持久化、摘要、撤销、凭据写入失败、实例替换、网关认证覆盖、客户端退出后任务继续、幂等查回、多实例同 ID、四面板布局、旧状态迁移、进程强杀锁释放、失败启动释放资源和模块依赖方向。

`ANYBOX_KEYRING_TESTS=1` 执行真实系统凭据测试；`ANYBOX_DEPLOYMENT_TESTS=1` 执行当前 macOS/Linux 进程、图片和客户端/执行端凭据实际操作验收。应分别在 macOS 与无桌面 Linux 运行并保存结果。普通检查跳过的真实平台或真实模型联网测试不代表已通过；模拟三个实例也不能替代真实跨机器 HTTPS 与系统服务部署验收。

## 多应用宿主

源码中 `packages/host/src/` 是不依赖具体应用的 Anybox 宿主，`packages/app-harness/src/` 是完整 Anybox Harness 应用。`packages/distribution/src/entrypoints/` 组合正式目录，服务端规范命令为 `harness:server` / `harness:server:init`，保留 `harness` / `harness:init` 兼容别名以及 `client` / `web` 命令；通用宿主工厂显式接收应用目录。目录调整不改变 API 路径、稳定应用 ID、数据库迁移或浏览器持久格式，当前结构见[目录边界](harness-module-boundary.md)。

客户端与执行端分别通过受信目录注册应用，详见[接入说明](application-development.md)。应用默认关闭，按 ID 分别保存和恢复目标；移出目录不删除数据。Web 标签状态只保存在当前浏览器 sessionStorage。关闭标签不停止后台应用，显式“停止应用”成功后才卸载组件并清理标签。Anybox Harness 连接与目标控制在自身页面，修改连接不重载其他应用。服务端清理失败禁止本应用重装，需重启进程；其他应用保留自己的状态。

## Computer worker 独立管理

[操作说明](computer-worker-management.md)列出客户端入口与 `computer-worker serve/start/status/attach/permissions/revoke/stop` 命令。客户端可用 `ANYBOX_COMPUTER_WORKER_DIRECTORY` 指定管理目标，默认沿用本机业务库路径附加 `.computer-worker`；仅指定路径不会创建它。上述实测记录中的 harness server 管理依赖属于当时流程，现在可直接通过独立 CLI 管理服务器 worker。独立 worker 应由自己的 systemd/launchd unit 监督。
