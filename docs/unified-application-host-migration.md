# Anybox 统一应用宿主技术设计与迁移方案

[架构原则](runtime-roles-and-distribution.md) · [发行计划](anybox-distribution-plan.md) · [应用接入](application-development.md) · [决策记录](../.agents/notes/proposed/architecture/2026-12-30-unified-application-host.md)

## 首次使用决定运行需求

用两次安装验证平台边界。首次打开已安装的 Anybox Harness，用户可在本机使用或连接其他设备。用户选择本机后，应用请求同包服务、核对实例、建立本机连接，再通过自己的业务接口确认 Agent 可用。选择远端时只配置远端连接。第二个用例由测试目录里的普通应用自行命名服务，宿主无需修改业务分派。运行环境、角色配置与业务协议均由签名包的注册工厂解释，宿主校验运行时与权限边界。

## 接入路径

1. 包在清单中以 `services` 列出本应用命名的按需服务。共享已校验的 `entries.execution` 注册工厂和运行要求，工厂按 `serviceId` 选择装配。服务名不解析为脚本、路径或命令行。既有无界面入口可直接选择执行工厂，未声明服务的旧包维持原启动计划。
2. 受管界面启动只装配客户端目录与仍需常驻的旧入口。装载器把每个服务句柄绑定到调用方的确切安装身份。查看状态和读取列表不能产生启动副作用。只有活跃的应用运行时可发起操作，运行时关闭时取消并等待在途调用。
3. 首次显式启动由唯一账本写入者复核使用凭证、当前选择和声明，固定单应用、单服务快照。父进程持锁到子进程完成接管。子进程使用独立的根、存储和回环监听。并发请求按同一应用及服务协调，不同应用可复用同一个名字。服务就绪和业务可用分别验证。
4. 同包受信通道传递控制请求与本机配对信息。应用继续用自己的 HTTP、流式接口和恢复机制。浏览器不取得受管令牌，前端不能指定启动路径、包身份或本机访问凭据的目的地。
5. 显式停止、升级、卸载和退出阻止新增请求，检查忙碌与独立占用，等待已接受的调用和进程真实退出。受管进程可以重新按需请求，独立运行者仍由各自所有者管理。旧代退出未知或清理失败时保留证据，不重放应用操作。

## 迁移顺序和验收

| 步骤 | 交付与放行条件 |
| --- | --- |
| 接入契约 | 同时验证无服务旧包、无界面直启、纯 Web、应用自定义服务、非法声明和跨包拒绝。包身份仍按版本、摘要和目标平台固定 |
| 运行与交接 | 真实子进程覆盖并发启动、取消、进程故障、停止、退出检查、更新和移除。验证新目录不提前执行服务，旧目录占用不会被提前释放 |
| 首个应用 | 隔离目录安装签名 Harness，验证本机无需手工填地址或令牌，远端不启动本机服务。用项目、会话、流式运行、工具和重启检查业务链路与持久身份 |
| 第二个应用 | Personal Agent 使用相同机制。两个应用同机运行时数据库、令牌、服务和停止范围相互独立 |
| 发行过渡 | 保留旧静态入口、已有身份、配置和恢复路径。逐个验证已安装包接管、旧数据迁入和升级回退条件，再调整默认发行。三平台签发、系统服务与真实凭据验收分别记录 |

新部署的服务使用独立数据位置。已有共享数据库不能直接按应用拆分或复制，旧实例与新实例不能同时取得同一份数据的所有权。已有用户迁入必须核对实例、应用所有的数据域、Models 配置和 Vault 引用，失败时保留原值与原启动路径。不得把打开空库当作迁移成功。

## 旧桌面离线迁移

适用于原 `distribution` 桌面。全新安装直接使用[空宿主](desktop-packaging.md#从空宿主开始)，不用执行迁移。原组合和空宿主的默认用户目录不同。迁移需要原用户的完整配置目录、原部署类型、独立核验的信任文件，以及同一目标平台上的两份完整签名应用。迁移工具位于[发行组合](../packages/distribution/src/desktop/migration.ts)，纯宿主不依赖这两个应用。

1. 先在旧应用中确认任务已结束，检查独立工作进程及其管理者。需要停止时使用原管理入口，并明确退出旧桌面。单纯关闭 macOS 窗口只会隐藏。保留可核对的原数据和配置，确认系统 Vault 可用。不要移动业务库或单独复制 SQLite 主文件。
2. 在已构建的源码工作区使用以下命令。`PROFILE` 是原桌面配置目录的绝对路径，其中应有 `data/client.sqlite`。开发组合默认使用 `Anybox Development`，已安装的旧桌面选择 `packaged`。两个配置类型使用不同的 Vault 命名空间，须按原环境指定。

```sh
npm run build
node packages/distribution/dist/entrypoints/anybox-main.js migrate-desktop \
  --user-data "$PROFILE" --profile development --trust "$TRUST_POLICY" \
  --harness "$HARNESS_ARCHIVE" --personal-agent "$PERSONAL_ARCHIVE"
```

3. 核对返回的 `configPath` 和两个应用的 `pending` 或 `selected` 状态。在**同一个配置目录**启动统一宿主，首次运行在应用管理中确认“应用更改”。后续启动也要指向该目录。旧应用显式保存的打开目标优先。单纯完成安装不触发业务调用。

```sh
ANYBOX_DESKTOP_USER_DATA="$PROFILE" ANYBOX_APPLICATION_TRUST="$TRUST_POLICY" npm run desktop:dev
```

4. 在两款应用中分别核对原连接和本机身份。在 Harness 选择本机使用，检查项目、会话节点、工具结果、图片与模型配置。对原有远端授权，先检查连接状态，确认任务结果后再决定下一次操作。

### 迁入的内容

- 工具先核验两个包的签名、身份和入口兼容性，再取得本机存储及包管理写锁。未完成的生效批次、应用版本冲突、实例不一致或受管设置文件冲突会阻止继续。空宿主不会代替操作者执行迁移。
- 发行组合通过[各应用的连接读取接口](modules/web/client-connections.md#请求与资源归属)核对原本机绑定。客户端继续使用 `data/client.sqlite`。Harness 沿用 `data/harness.sqlite`。Personal Agent 保留 `data/personal-agent-execution.sqlite` 的业务数据。Models 文件、图片、工作进程目录和系统凭据命名空间沿用原路径。应用自身的组件在打开时负责其迁移域。
- 旧桌面两个应用共用过同一本机实例时，Personal Agent 的独立访问库继承原实例 UUID。[访问授权](modules/web/host-access.md)分别管理，不复制令牌或摘要。旧共享服务的手工设备授权仍留在原访问库，只适用于沿用它的 Harness。其他设备要访问分出的 Personal Agent 服务，需单独授权。旧启动器临时授权由原所有者收敛。
- 新建的 `applications/managed-applications.json` 仅保存非秘密配置。文件独占发布，不覆盖已有不同配置。若设置了 `ANYBOX_APPLICATION_CONFIG`，该显式配置优先，注意核对指向。旧配置中从未启动本机服务时，两款应用首次启动会分别创建自己的身份。

### 失败与恢复

两份安装分别留有回执。迁移不假定多个库和文件可以一起回滚。发生中断时保留原目录、信任文件、签名包和原任务 ID。已完成的同一安装会返回原结果。`migration-install-unconfirmed` 会带上安装 ID 和阶段。遇到 `recovery-required`，在宿主已退出的状态下先查原任务。

```sh
node packages/host/dist/main.js recover "$INSTALL_ID" --directory "$PROFILE/applications" --action inspect
```

完整原归档可按[安装恢复规则](modules/package-management/installation.md)显式选择 `--action resume --trust "$TRUST_POLICY"`。只有确认没有提交且允许清理时才用 `--action discard`。任务确定失败或取消后，显式重跑原迁移命令才会创建新尝试。若已进入生效阶段，则按[原批次恢复](modules/package-management/activation.md)处理。数据兼容性未知时禁止自动降级，也不要为恢复单个应用覆盖整个共享数据库。

## 复验

在仓库完成 `npm run build` 后，可逐项执行[签名包验收脚本](../tests/helpers/installed-harness-smoke.mjs)。每次使用临时配置和项目。除 `--deb` 使用提供的同批预览包外，测试在本地临时签名。模型由本机无密钥的 Chat Completions 测试端点提供，工具实际读取随机文件内容。

| 参数 | 检查内容 |
| --- | --- |
| 不带参数 | 两款应用分别启用、流式 Run、本机文件工具、重开后原会话及无重放、活跃版本占用阻止卸载、空闲停止后卸载 |
| `--electron` | 空宿主窗口导入签名文件并生效，验证默认关闭、远端表单、本机工作区和关窗后独立进程 |
| `--bundled` | 构建 Linux 桌面目录并清空 PATH，先做无驱动冷启动，再在临时副本中执行界面测试 |
| `--deb <deb 文件> <Harness 归档>` | 解包与该归档配套的可信本地预览，走同一桌面用例。仅对自己构建或独立核验的产物执行 |
| `--remote` | Linux 私有 D-Bus 与 Secret Service、两套独立配置、回环远端连接、断开后任务完成、仅授权客户端 Computer |
| `--migrate` | 原静态组合产生数据、占用拒绝、重复迁移、手工生效、两款应用的身份保留与卸载重装 |
| `--headless` | 无桌面和空 PATH、独立 Node、只启用服务、工具、SSE、服务重启后身份和会话保留 |

```sh
node tests/helpers/installed-harness-smoke.mjs
node tests/helpers/installed-harness-smoke.mjs --migrate
node tests/helpers/installed-harness-smoke.mjs --headless
```

桌面用例需要可用的图形会话与 Chromium 沙箱。解包文件不具有系统安装后的所有权。测试机需要已安装的沙箱助手时，可用 `ANYBOX_TEST_CHROME_SANDBOX` 指向本机可信的 root 所有、模式 4755 的助手。测试只替换临时副本的助手，不关闭沙箱。当前验证范围和未覆盖项见[本轮记录](../.agents/notes/proposed/architecture/2026-12-30-unified-application-host.md#验证)。
