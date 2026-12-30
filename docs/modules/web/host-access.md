# Host Access 组件

[宿主与客户端模块](README.md)

`packages/host/src/access.ts` 的 `createHostAccessComponent(name?)` 创建 `host-access`，通过 `host.access: HostAccessPort` 提供实例信息、认证、令牌发行/元数据/撤销与离线身份重置。只 inject `local-storage`，复用执行端业务连接；`apply` 登记 `host-access` v2 后读取稳定 UUID 与有效摘要并返回，不运行长期循环。v2 为令牌增加可空 `managed_owner` 与索引，原 v1 令牌保持普通令牌，不根据名称推断归属。

此组件仍归 Anybox 托管组合。应用独立入口由应用自己的 [Harness Access](harness-access.md) 实现相同持久兼容规则，不导入宿主实现，也不新增公共认证模块。不同运行方式只允许一个持有者打开同一数据文件；同一根不并列安装两个对原表负责的访问组件。

独占 `host_identity`、`host_access_tokens` 表和内存认证索引；随机令牌由 UUID 和 256 位随机秘密组成，仅发行返回完整值，持久化 SHA-256 摘要。使用常量时间比较；普通日志、元数据、历史不含完整令牌。`resetIdentity()` 是受信离线入口，HTTP 不暴露该方法。设备令牌均为拥有者权限，不作为新的业务用户。

受信桌面配对通过 `issueManaged(owner,name)` 明确登记令牌归属，完整令牌只返回本次调用，不写明文文件；公开 HTTP 发行仍调用普通 `issue(name)`。`reconcileManaged(owner,retainedToken)` 在同一业务事务中验证保留令牌的完整秘密、有效状态与 owner，再撤销该 owner 的其余有效令牌；传 `undefined` 撤销该 owner 全部令牌。错误保留值返回 `invalid-managed-token`，整个事务不改变任何令牌；普通令牌和其他 owner 不受影响。启动器每次启动都会为本机连接发行新的 managed token，因此同一事务还删除该 owner 在以前对账中已撤销的行，账本只保留有效令牌和本次撤销的记录，不随启动次数增长；普通令牌的撤销历史保留。普通 `list()` DTO 不暴露 owner、摘要或秘密。这两个管理方法没有公开 HTTP 路由，只供受信控制面使用。

按需服务使用独立数据库，所有者固定为 `managed-local-service`。新服务代次先收敛旧的启动器授权，再报告就绪。不同应用或服务即使选用相同的名称，仍各自发行和核验访问凭据。应用 HTTP 接口不能设置受管所有者。

离线迁移可以通过 `existingHostInstanceId(storage)` 只读核对旧身份。`createHostAccessComponent(name, { inheritIdentity })` 只在目标库没有身份时接纳迁入的 UUID，已有身份必须一致。旧版桌面共用的实例因此可保留连接身份，无须复制密钥、令牌摘要或设备授权。[迁移范围与限制](../../unified-application-host-migration.md)由发行组合维护。

认证拒绝返回 `authentication-failed`，实例校验在 API 边界；关闭后拒绝新操作。撤销先提交并移除认证索引，再同步通知全部监听者；`onRevoked` 可返回 `Promise<void>`，`revoke()` 等待全部观察者实际退出后返回。`resetIdentity()` 同样先固定新身份并清空认证索引，再等待全部旧令牌观察者。API 关闭对应观察响应，harness server HTTP 取消并等待该 actor 的目录请求与游标清理，但不取消已接受 Run。观察者失败不能撤销已提交的认证变更，也不能阻止其他观察者清理；失败记录固定日志，不暴露底层错误。Effect 停止准入并等待在途数据库写入及撤销观察者退出，最后清除索引和观察者。Nya 在 API 退出后才卸载该依赖。

实例 HTTP DTO 继续使用 API v1；Application API 对稳定产品控制入口宣告 `products.v2`，并根据实际 Projects 浏览支持动态添加 `projects.browse`；这两项由 HTTP 宿主判断，不由 Access 无条件宣称。浏览会话绑定认证令牌；设备拥有者权限仍受执行进程操作系统账户限制，不提供提权。

托管令牌收敛同样先提交和移除索引，再等待撤销观察者实际退出；Effect 等待该操作完成。Session 格式和其他业务迁移域不变。`init`、`recover-access`、`new-identity` 均须取得数据库锁；复制为独立实例使用后者。行为测试见 `tests/desktop-host-boundaries.test.mjs`、`tests/host-access-lifecycle.test.mjs`、`tests/project-file-tree-http.test.mjs`、`tests/remote-harness-server.test.mjs`、`tests/deployment-boundaries.test.mjs`，执行 `npm run check`。
