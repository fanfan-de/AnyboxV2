# Agent Note: 本机连接令牌只在内存，不依赖系统凭据库

Status: implemented

## 问题

2026-12-16 在一台 Linux 远程桌面主机上以 `web:local` 后台启动 Anybox，首次打开 Anybox Harness 显示“本机连接未能完成”。`GET /api/client/v1/apps/agent/local` 返回 `state: failed`、`credential-unavailable`。Secret Service 在线，但默认 `login` 密钥环处于锁定状态，后台进程没有图形会话，写入时的解锁窗口被直接关闭（`Secret Service: unlock prompt was dismissed`）。

原因在设计上：本机连接与远端连接共用同一条“设备连接”路径。启动器当场发行的 managed token 被当作普通远端凭据写入系统 Vault，而凭据规则禁止退回文件或 SQLite，于是凭据库不可用时本机连接无法建立，即使客户端与执行端在同一进程。用户的要求是：客户端与执行端在逻辑上保持解耦，但本机环境不应存在任何需要用户再配置的环节。

## 决策

本机信任来自把客户端与执行端组合在一起的启动器，不来自保存的秘密。随本变更发布 Anybox Harness 0.1.15、Claude Agent 0.1.12、Personal Agent 0.2.7。

- 三个应用各自的 `src/client/connections.ts`（Anybox Harness、Claude Agent、Personal Agent）中，启动器提供的本机连接不再持有 `credentialRef`。令牌由既有 `localPairing.issue` 私有回调在每代组件重新发行，只保存在该代组件内存的 `localTokens` 中，不读取或写入系统 Vault、SQLite 或文件；组件关闭时清空。
- 每代首次配对：`reconcile(undefined)` 撤销本 owner 以前各代的令牌 → `issue` → 校验实例并保存记录 → `reconcile(token)` 保留它。同一代内的重试优先复用仍有效的内存令牌，仅明确认证失败或非 managed token 才发行替代。
- 记录的 revision 只跟随公开字段：名称和地址未变时，更换令牌或清理旧凭据引用都不改变 revision；端口变化仍加一。连接表结构与迁移版本不变。
- 传输路径不变：本机仍走回环 HTTP 与原有网关、白名单和转发实现，只有凭据来源不同。远端连接的保存、读取、意图日志及“只存系统 Vault、无后备”的规则完全不变。
- 执行端 `reconcileManaged`（`packages/host/src/access.ts` 及两个应用独立入口的 `server-access.ts`）在同一事务中删除该 owner 在以前对账中已撤销的行。每次启动都会发行新令牌，否则账本和“访问令牌”列表会随启动次数增长；普通令牌的撤销历史保留。

兼容：旧版本存入 Vault 的本机令牌不再读取；首次配对沿用原记录的 ID、名称、归属与 revision，去掉凭据引用并登记既有清理意图，旧令牌由对账撤销。按 instanceId 匹配到的用户自建连接沿用原有“被接管”语义。用户在本机连接上显式填写令牌时按远端规则保存并立即生效，下一次配对重新接管。

## 备选方案

- 解锁密钥环或配置登录时自动解锁：不改代码，但正是用户要去掉的配置环节，且无图形会话的后台启动仍会失败。
- 把 Harness 的本机目标改为 Claude Agent 正式安装所用的同包角色私有通道：不需要令牌，但该通道只提供给受管宿主加载的角色，旧 distribution 默认组合（`web:local`、桌面）不具备，属于 D3；还需为图片等大请求设计分块协议，并维护本机与远端两套转发白名单。当前问题发生在默认组合上，此方案解决不了。
- 尽力写入 Vault，失败时退回内存：保留跨重启复用，但图形会话下锁定的密钥环每次启动都会弹出解锁窗口，仍是配置环节，并留下两条难以充分测试的路径。未采用。
- 本机目标完全不进入连接表：需要改动设备选择、项目归属引用与界面，范围过大。保留记录只改变凭据来源即可满足要求。

## 影响与代价

- 本机连接在凭据库锁定、缺失或无法弹窗时自动就绪，用户无须配置。
- 令牌不再跨重启复用：每次启动（及应用停止后重新打开）发行新令牌并撤销旧令牌。已接受的 Run 不受影响，连接 ID、名称与 revision 保持，已打开页面不因此收到 `connection-changed`。
- 没有启动器配对的入口（独立 `client`/`web`）仍列出遗留的本机连接，但它不持有凭据，使用时返回 `connection-unavailable`。此前这种组合可以借 Vault 中的旧令牌连接单独启动的同一执行端；现在需编辑该连接并填写令牌。
- 降级到旧版本后，旧代码读不到本机凭据，会停在 `credential-unavailable`；需移除该本机连接后重试配对。
- 明文令牌只存在于进程内存；执行端仍只保存 SHA-256 摘要。取消与关闭语义不变：关闭停止准入、取消并等待在途配对与凭据操作实际退出。
- 三个应用的连接模块仍各自独立实现，同一改动维护三份；宿主与两个独立入口的访问组件同步一行清理语句。

## 验证

2026-12-16，Linux x64、Node 24.22.3：

- 真实环境：系统 `login` 密钥环全程保持锁定（`Locked = true`），以独立数据目录和随机端口启动 `packages/distribution/dist/entrypoints/serve.js`。打开后 Anybox Harness、Claude Agent、Personal Agent 的本机状态均为 `ready`，经本机连接的 `check` 返回执行端实例信息。手工写入一条遗留凭据清理意图后重启，本机连接约 58 毫秒就绪，意图被清除，记录不含 `credentialRef`；执行端令牌表每个 owner 只有一条有效记录。
- `tests/desktop-local-pairing.test.mjs`（14 项）：每代签发且不写凭据库、凭据库不可用时本机就绪、遗留本机连接在无配对入口返回 `connection-unavailable`、旧格式本机记录接管且不读旧凭据、孤儿令牌回收、撤销后恢复、显式填写令牌、并发与取消实际退出。
- `tests/web-local-pairing.test.mjs`：真实组合子进程两次启动，配对期间对测试凭据库零次访问，数据库与输出不含令牌；凭据库不可用时本机就绪而远端连接保存返回 `credential-unavailable`，关闭等待已接受的远端凭据写入。
- `tests/desktop-host-boundaries.test.mjs`：以前对账撤销的 managed 行被清理，普通令牌撤销历史与其他 owner 不受影响。
- `packages/app-personal-agent/tests/http.test.mjs`：单机组合下两个应用的本机连接各自独立且都不写入客户端凭据。

未验证：macOS Keychain 与 Windows Credential Manager 的真实平台、真实 Electron 桌面（`desktop:smoke` 由 `ANYBOX_KEYRING_TESTS=1` 门控，未运行）、图形会话下锁定密钥环的实际弹窗行为。

完整检查：`npm run check` 的类型检查与构建通过。全量测试在本机没有得到零失败的一次运行，本机同时有另一个项目的测试在占用 CPU。

- 第一次（版本号提升前）：2593 项，2567 通过、22 跳过、2 失败、2 取消。其中 `packages/app-personal-agent/tests/http.test.mjs` 的一项由本变更引起（原断言要求本机配对写入凭据库），已改为断言不写入；其余是 `tests/mcp-execution-environment.test.mjs` 的 stdio 进程树用例超时和 `tests/native-protocol-agents.test.mjs` 的 chat-completions 空闲超时用例超时。
- 第二次（含版本号提升与上述修正）：2593 项，2566 通过、22 跳过、3 失败、2 取消，全部是超时类：Personal Agent 连续历史用例超过 60 秒，以及 `tests/mcp-execution-environment.test.mjs` 两个用例的 personal-agent 子项（Run 以 `tool-cleanup-failure` 结束、请求被对端关闭）。
- 这些文件单独运行全部通过（`tests/mcp-execution-environment.test.mjs` 连续 4 次通过）。把该文件与另外两个重型文件以并发 4 同时运行时，本变更 2 次中失败 1 次；暂存本变更后用未改动的 `5e3abcd` 重新构建，同样条件 4 次中失败 2 次，失败的是同一个 stdio 进程树用例的同一种超时。据此判断这是该用例在本机并发负载下原有的不稳定，不由本变更引入；本变更没有修复它。
- 恢复变更并重新构建后，连接、配对、访问令牌与 Personal Agent 相关的 45 项测试通过，`git diff --check` 通过。

## 关联

- [Harness 连接组件](../../../../docs/modules/web/client-connections.md)
- [Claude Agent 连接组件](https://github.com/fanfan-de/AnyboxV2/blob/5e3abcd7c980d8ed1d099e071c75a967e8120d16/docs/modules/claude-agent/client-connections.md)
- [Host Access 组件](../../../../docs/modules/web/host-access.md)
- [部署说明](../../../../docs/harness-server-deployment.md)
- [桌面运行边界](../../../../docs/desktop-runtime.md)
- [应用客户端业务独立归属](../../../../docs/application-client-isolation.md)
- [本机配对回调](../../../../packages/distribution/src/entrypoints/local-pairing.ts)
- [配对行为测试](../../../../tests/desktop-local-pairing.test.mjs)、[单机组合测试](../../../../tests/web-local-pairing.test.mjs)
