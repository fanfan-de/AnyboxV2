# Agent Note: 在执行链上排队并引导当前 Run

Status: implemented

## 问题

运行中继续发送容易从同一父节点意外开出并行分支。用户需要区分“下一轮再做”和“现在调整方向”，在切换设备或服务重启后也能确认消息去了哪里。

## 决策

Session 按需为一条执行链保存 Inbox。成功节点推进时保留队列身份，独立分支分别调度。普通 Enter 在空闲时请求服务端复核，忙时入队。轮到队头后才按最新成功节点准入，登记 Run 时一同交接消息和附件。

Steer 绑定指定 Run。在模型请求之间保留真实工具结果，给尚未登记的调用配对明确的跳过结果，再加入用户文字。模型提交意图与引导绑定在同一事务内。候选终答与新引导的竞争由 Session 决定，避免客户端收到接受回执后该轮已经正常结束却没有处理引导。

## 备选方案

浏览器本地队列无法跨设备协调。每个叶节点创建一个 Inbox 会让目标随着节点新增而改变。入队时先创建 Run 又会过早固定父节点和权限。强行取消并重发整轮可能重复已经发生的外部操作。

## 影响与代价

新增消息、归属和跳过记录，待发附件也占用存储。已登记的调用继续到安全边界，长调用会延迟引导。没有可信退出证明时阻止自动接续。显式并行发送与旧客户端的直接 Run 入口继续可用，答题单独处理。

## 验证

已运行 `node --test tests/harness-inbox.test.mjs tests/inbox-ledger.test.mjs` 和 `node --test tests/tool-scripts.test.mjs`，共 36 项通过。其中 15 项 Inbox 测试连续复跑五轮全部通过。macOS 上将 `TMPDIR` 解析为真实目录后运行 `npm run check`，3116 项通过，26 项跳过，无失败或取消。验证覆盖受控模型响应、真实 SQLite 与 HTTP、终端交互和脚本进程。未调用真实供应商，未做浏览器视觉验收。

## 关联

[Session 账本](../../../../docs/modules/sessions/session.md#排队与引导) · [Run 调度](../../../../docs/modules/execution/run.md#inbox-调度) · [RunRuntime 引导](../../../../docs/modules/execution/run-runtime.md#运行中引导) · [Web 交互](../../../../docs/modules/web/web-frontend.md#排队立即引导与回答提问) · [终端](../../../../docs/cli.md)
