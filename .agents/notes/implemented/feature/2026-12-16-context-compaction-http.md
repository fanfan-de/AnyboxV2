# Agent Note: 上下文压缩的 HTTP 接口与通知

Status: implemented

## 问题

[上下文压缩计划](2026-12-16-context-compaction-plan.md)的第 5 步：手动压缩、状态查询、取消和摘要读取需要拥有者侧的 HTTP 接口，并能经客户端网关访问；多个客户端需要看到状态变化。

## 决策

四条路由的路径来自计划，是协作者的建议；以下为实施时的具体决定。

- harness server 增加四条路由：`POST` 和 `GET /sessions/:id/nodes/:nodeId/compaction`、`POST …/compaction/cancel`、`GET /sessions/:id/compactions/:compactionId`。它们与其他会话路由使用相同的应用前缀和兼容别名。
- 状态响应的 `completed` 只带摘要元数据，正文只由读取路由返回；内部的上下文引用不出现在响应中。
- `failed` 状态带 `code: context-compaction-failed` 和固定的 `category`。启动被拒绝时：未知节点 404，归档或旧版会话 409，组件关闭 503。
- 取消在模型调用实际退出后才响应；已完成的摘要不删除。
- 状态变化通过已有的 `/changes` SSE 以 `compaction-changed` 事件提示，内容为会话、节点和状态。同一节点未发出的提示被最新状态取代，超过 128 个待发节点时关闭该连接，与协议视图帧的处理一致。
- 客户端网关白名单增加这四条路径，沿用固定连接版本与实例的请求绑定。
- 公开的 Run 响应带 `compactionId`。`HarnessServerApi` 增加 `startContextCompaction`、`getContextCompactionStatus`、`cancelContextCompaction`。

## 备选方案

- **状态响应直接带摘要正文**。计划要求正文通过单独的接口读取，状态接口会被频繁调用，未采用。
- **为压缩状态另开一条 SSE**。计划要求经现有通知通道，未采用。
- **保证每次状态变化都送达**。SSE 没有回放游标，现有约定是提示加查询补齐，沿用。

## 影响与代价

- 旧的客户端网关不转发这些路径，旧的执行设备没有这些路由，两种情形客户端都收到 404，Web 按“不提供压缩”处理。
- 错误响应可带可选的 `category` 字段，仅随 `context-compaction-failed` 出现。

## 验证

- `tests/context-compaction-http.test.mjs`：白名单只放行这四条路径；启动、加入、取消、失败、完成和读取的状态与响应字段；两个 SSE 客户端都收到提示，顺序正确且以最终状态结束；会话、节点、方法和请求体的校验，另一会话的节点和摘要返回 404，归档后拒绝启动但仍可读取；未带令牌和令牌无效时四条路由返回 401；经网关调用成功，连接版本过期返回 `connection-changed`，实例不符返回 `instance-mismatch`，且都没有到达执行端。
- 既有的 HTTP、远端网关、变更流和应用 API 测试重跑通过，结果见[文档与收尾](../process/2026-12-16-context-compaction-docs.md#验证)。
- 未验证：真实跨机器的远端 harness server，以及 HTTPS 反向代理下的 SSE。

## 关联

- [harness HTTP](../../../../docs/modules/web/harness-http.md)、[客户端网关](../../../../docs/modules/web/client-gateway.md)
- 前项：[Run 准入接入](2026-12-16-context-compaction-admission.md)；后续：[Web](2026-12-16-context-compaction-web.md)
