# Agent Note: 模型 API 请求统一拒绝自动重定向

Status: implemented

## 问题

原先只有受管发送会阻止跳转。发现和检查请求在跨源跳转时可能继续携带 Anthropic 或 Gemini 的自定义认证头。独立使用 Models 时，未经受管发送的 307、308 还可能把模型输入转发到新地址。

## 决策

四种内置驱动共用的 HTTP 传输层始终设置 `redirect: 'error'`。这样无需在每条调用路径上单独选择保护策略，后续重试和分页也受同一限制。工具准入和传输资源归属保持原样。

## 备选方案

只允许同源跳转仍可能将请求交给网关下的其他后端。按名称移除认证头既要追踪各协议的认证方式，也无法保护请求正文。两种做法都允许目标收到请求。

## 影响与代价

依赖跳转的提供方需要改用最终 API 根地址。沿用既有失败分类，避免依赖 Undici 内部错误文本，代价是界面没有重定向专用提示。

## 验证

在 Linux、Node.js v24.23.0 上使用回环 HTTP 服务和内存 Vault。首次运行 `node --test packages/models/tests/request-redirect.test.mjs` 的 36 项用例中，旧实现有 32 项因目标收到请求而失败。修复后增加一项后续连接取消测试，37 项全部通过。未使用真实密钥或外部提供方。

本机首次全量构建未找到 `rustc`，将已有的 `$HOME/.cargo/bin` 加入当次命令的 `PATH` 后，根目录 `npm run check` 通过。共 2769 项测试，2747 项通过，22 项跳过，0 项失败或取消。

## 关联

- [Models 提供方地址与重定向](../../../../docs/modules/models/models.md#提供方地址与重定向)
- [共用传输层](../../../../packages/models/src/protocols/transport.ts)与[重定向回归测试](../../../../packages/models/tests/request-redirect.test.mjs)
- [模型请求重发与失败分类](2026-12-22-model-request-retry.md)
