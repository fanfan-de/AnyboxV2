# Models 配置库与停机编辑

[返回 Models 模块](README.md) · [部署、备份和回退](../../harness-server-deployment.md#模型配置升级与备份)

## 定位与装配

[组件入口](../../../packages/models/src/json-store.ts) `createModelsConfigStoreComponent(options)` 在同一 Nya 根上提供 [`models.store: ModelsStore`](../../../packages/models/src/types.ts)，组件名为 `models-config-store`，无注入依赖。Anybox Harness 和 Personal Agent 各自安装一个独立的存储。原有 `createModelsJsonStoreComponent` 和 `ModelsJsonStoreOptions` 是同一实现的兼容别名。独立宿主也可选择[独立 SQLite 提供方](store.md)，每次只安装其一。

`ModelsConfigStoreOptions` 接受必填 `path`，可选 `legacyPath`、`reservedPaths` 和 `legacyParameterConverters`。配置库以 SQLite schema 6 为唯一持久依据。它与独立提供方共用 [SQLite 表、查询与事务](store.md#接口与保存内容)，增加一行 `models_config` 管理库身份与尚未完成的文件写入。目录缓存、业务数据库和 [Vault](vault.md) 保持各自的所有权。Key 值只进入 Vault。

| 路径 | 内容和约束 |
| --- | --- |
| `${path}.sqlite` | 全部定义、设置和不可变版本，含已退休身份、来源账本、同步状态、凭据引用和清理意图 |
| `path` | schema 4 停机编辑文件，只包含当前提供方设置和模型设置的可见字段 |
| `${path}.v3.bak` | 首次从任一旧 JSON 版本迁入时保存的逐字节备份，正常启动不加载 |
| `legacyPath` | 更早的独立 SQLite 导入源，升级后保留 |
| `${path}.lock`、`${path}.lock.recovery` | 进程所有权和旧锁回收互斥门 |

[路径清单](../../../packages/models/src/config-paths.ts) `modelsConfigStoragePaths(path)` 同时预留 SQLite 的 journal、WAL、SHM 路径。该纯函数可从 `@anybox/models/config-paths` 单独导入。装配检查业务库、两款应用、客户端和公共目录缓存的路径冲突。组件规范化父目录、拒绝自有文件的符号链接或多重硬链接，并核对 `reservedPaths` 和旧库的实际路径。

## 文件与管理契约

停机后打开 `path`。下例展示尚未保存任何设置的文件结构，实际 `storeId` 由组件生成。

```json
{
  "schemaVersion": 4,
  "storeId": "fe1d2754-56f8-4608-9c72-6095939c2dc7",
  "providerSettings": [],
  "modelSettings": []
}
```

[编辑校验](../../../packages/models/src/config-edits.ts)按库身份和每条记录的 `id`、`revision`、`versionId` 核对整份文件。保留所有记录、协议、`runtimeModelId`、提供方、远端模型及固定定义版本。管理界面负责增删设置和管理 Key。可修改名称、启用状态、地址、认证方式、超时、能力和原生参数。能力示例见[模型 JSON 配置](../../harness-server-deployment.md#模型-json-配置)。不要在原生参数内填写凭据或认证头。

重新装配时，合法变更一次性生成新修订，地址或认证方式变化时轮换 `historyScopeEpoch`。跨库、旧版本、缺失记录、未知字段或结构错误会保留输入并拒绝启动，任一设置校验失败都不会提交其他编辑。已完成导出的文件丢失时，可由完整配置库重新生成。文件不包含时间、凭据引用、恢复身份、epoch、目录和历史，单独复制它无法恢复整个库。运行中没有文件监听，刷新浏览器不会应用修改。已打开的 execution 和 Session/Run 历史继续使用原快照。

维护旧的固定迁入定义时，先停止所属 Agent 并确认当前设置不再引用目标，再由受信维护过程独占存储，通过 `ModelsStore.commit()` 以预期修订写入 `state: "missing"`。普通查询隐藏这些定义，显式包含缺失项时仍可读取，历史和固定身份保留。

## SQLite 导入与兼容

首次打开时，已有目标库必须能以正确的 schema 和库身份打开。仅当目标库不存在、没有孤立备份或 SQLite 辅助文件时，组件才尝试导入。已有 JSON 优先，损坏或孤立的 schema 4 文件会阻止导入。没有 JSON 才读取旧 SQLite，旧库中的转换在读取完成后回滚。两者都没有时创建空库。

1. [流式读取器](../../../packages/models/src/json-record-reader.ts) 按块解码 UTF-8 并计算原文件 SHA-256。[迁入逻辑](../../../packages/models/src/config-migration.ts) 在同目录私有临时库的事务中逐条写入提供方和模型定义历史，内存保留每个 ID 的最新定义以及当前数据、设置和账本。相同内容的不同修订全部保留。
2. [旧格式校验](../../../packages/models/src/json-store-domain.ts) 处理 schema 1、2、3，校验不可变身份、当前版本、删除账本和关联。按固定 `versionId` 查询较早的模型定义。合法的旧文件手改形成新修订。版本表与当前记录的差集继续标识已退休提供方和可执行模型 ID。
3. 按写入顺序复读每个导入表，核对记录数和内容摘要，执行外键检查与 SQLite `quick_check`。关闭临时库后再次核对原文件摘要，再发布目标库。新库记录尚未完成的备份和编辑文件写入。原 JSON 的副本同步并通过摘要校验后才替换原路径。此前失败会保留原始文件。再次启动遇到已发布的库会按记录继续完成写入，避免重复导入。

同一提供方有多条当前账户时报告冲突 ID，需用上一版保留唯一账户。模型只有一套旧设置时直接沿用，有多套时必须恰好一套启用。其余历史仍可查回。保留运行 ID、`restoreScopeId`、epoch、凭据引用及原生参数。无法无损转换的参数以 `formatVersion: 0` 保留，后续提供转换器时新增修订。升级不重写任何会话记录。

## 原子保存、所有权与失败

[共用事务队列](../../../packages/models/src/store.ts) 验证并复制输入，按预期修订、身份及来源守卫提交变更。只有设置变化或删除会触发[轻量文件导出](../../../packages/models/src/config-projection.ts)。只更新定义、同步状态或凭据意图时无需改写 JSON。管理接口读写按库中当前版本执行。

设置写入前核对文件摘要，外部修改会引发冲突。SQLite 提交是生效点，同一事务记录待替换文件的旧摘要。导出使用同目录临时文件，刷盘并复核摘要后原子替换。提交后发生导出故障时保留待写状态，避免把已生效的凭据引用当作失败并错误清理 Key。下次设置写入、关闭或重启时重试。只有文件仍与原输入或已提交的导出内容一致时才完成恢复，第三种内容会保留现场并报告冲突。

[所有权管理](../../../packages/models/src/config-files.ts) 同时使用文件锁和 SQLite 排他连接。只在确认旧进程已退出、锁内容与文件身份未变化后，才回收该代锁和对应 token 的临时文件。无法确认的锁或回收互斥门需停机核实。Effect 关闭停止准入，等待初始化、已接纳事务与导出实际结束，再关闭数据库和释放本代锁。清理失败向宿主报告。

## 验证与关联文档

[旧格式与事务测试](../../../packages/models/tests/json-storage.test.mjs)、[流式读取](../../../packages/models/tests/json-record-reader.test.mjs)、[编辑校验](../../../packages/models/tests/config-edits.test.mjs)、[中断和恢复](../../../packages/models/tests/config-recovery.test.mjs) 和[应用装配](../../../tests/harness-server-models.test.mjs) 覆盖旧版本、原文件备份、固定引用、写入中断和重启。完整验证运行 `npm run check`。
