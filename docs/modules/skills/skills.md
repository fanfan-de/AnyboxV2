# Skills 组件

[用户级 Skill](README.md) · [Run 准入](../execution/run.md) · [管理接口](../web/harness-http.md#用户级-skill-接口)

## 从第一个 Skill 开始

1. 在 Anybox Harness 的[设置](../web/web-frontend.md#anybox-harness-设置)中打开目标服务的“Skill 管理”，选择“导入 Skill”。可选取本地 [示例 SKILL.md](../../../examples/skills/review-lifecycle/SKILL.md)，也可粘贴全文。导入前检查来源，文件中不要包含密钥、认证头或其他私密数据。
2. 导入后，在消息开头输入 `/`，按名称或描述查找，按 Enter 插入，再输入任务并发送。例如 `/review-lifecycle 审查附件中请求取消后的清理流程`。
3. 也可以直接描述任务。支持函数调用的模型会看到启用项的名称和描述，可以决定调用 `read_skill`。在运行轨迹中查看实际调用。没有工具能力的模型仍可使用显式选择。
4. 在列表中查看原文、确认更新、启停或删除。变更作用于当前服务下所有项目和 Agent，从下一次新 Run 生效。同一个客户端连接多台服务时，各自管理自己的目录。

当前支持 [Agent Skills 格式](https://agentskills.io/specification) 中的单文件指令。只导入 `SKILL.md`，不复制或执行相邻脚本和资源。其他元数据随原文保存，`allowed-tools` 不改变已有权限。项目中的同名目录不会被发现。

## 在对话里创建和编辑

使用支持工具调用的模型，可以直接说“把刚才的检查流程保存为名为 review 的 Skill”。下一轮再说“编辑 review，增加对取消流程的检查”。即使当前列表为空，Agent 也能创建第一个 Skill。可在工具轨迹查看保存结果，下一轮输入 `/review` 即可使用。

工具说明要求模型仅在用户提出请求时写入。调用成功会直接保存，不另弹确认框。内容由当前服务下所有项目和 Agent 共享。工具只支持创建和编辑，停用、启用和删除仍由用户在设置中操作。[工具声明](../execution/run.md#用户级-skill)和[写入限制](../execution/run-runtime.md#用户级-skill)由服务端管理。

## 服务与归属

[工厂](../../../packages/app-harness/src/core/skill/component.ts) `createSkillsComponent({ directory })` 在现有根上登记 `harness-skills`，提供 [SkillsPort](../../../packages/app-harness/src/core/skill/port.ts) 对应的 `harness.skills`。注入本代 `local-storage`。在 apply 中登记迁移域 `skills` v1，表 `harness_disabled_skills` 仅按名称保存停用项。目录内有效文件默认启用。[标准服务](../../../packages/app-harness/src/server-runtime.ts) 使用业务数据库路径追加 `.skills` 作为私有目录，随该数据库由同一服务实例持有。默认相对路径为 `data/harness.sqlite.skills/<name>/SKILL.md`。直接嵌入 [Core](../../../packages/app-harness/src/core/index.ts) 时通过 `skillsDirectory` 指定该实例独占的目录，省略时目录为空，不开放管理接口。不要将目录指向不可信项目或在多个实例间共用。

- `list` 返回按名称排序的摘要，`get` 按名称获取完整原文和指令。手动放入的文件也会在下一次扫描时发现。
- `install` 从原文解析名称，首次安装不覆盖同名文件。更新须提供旧文件 SHA-256 摘要，沿用启用状态。指定 `enabledTarget` 时，在同一队列内检查目标名称和启用状态。`setEnabled` 和 `remove` 也复核摘要。移除只删除目标文件并清除停用记录，保留目录中的其他内容。
- `snapshot` 为 [Run](../execution/run.md#用户级-skill) 取得当前版本的文档，默认只含启用项。未选用的正文不会随目录发送或写入 Run 输入。
- `restore` 只核对已接受目录引用的名称和摘要，跳过停用、缺失或已变化的版本。目录不可用时保留原观察，取消和句柄清理失败仍会传递给调用方。

## 文件规则与退出

[解析](../../../packages/app-harness/src/core/skill/domain.ts)使用 `yaml` 读取 YAML 头的标量字段。名称与父目录一致，使用小写英文字母、数字和单连字符，最多 64 个字符，拒绝保留设备名。描述非空且不超过 1,024 个字符。正文非空，文件为严格 UTF-8，最多 64 KiB，头部最多 16 KiB。拒绝常见认证头和私钥标记，这项检查无法识别所有秘密。一次最多扫描 4,096 个目录项、接受 128 个有效 Skill。手动放入的缺失、无效、超长或读取时变动的文件会跳过。

[文件提供方](../../../packages/app-harness/src/core/skill/directory.ts)只在配置目录下解析合法名称，拒绝符号链接及多硬链接文件，读取前后核对身份。写入使用同目录临时文件，完成后发布。管理调用按序执行，支持取消，已经发布的修改不因取消回滚。Effect 关闭准入、取消在途和排队任务，等待文件句柄关闭及队列排空。清理失败关闭准入并使组件退出失败。操作系统文件目录与 SQLite 之间没有跨介质事务，手动并发修改也不受队列保护。

## 验证

[存储、取消及重启](../../../tests/harness-skills-storage.test.mjs) · [HTTP 与网关](../../../tests/harness-skills-http.test.mjs) · [管理和选择器](../../../tests/harness-skills-web.test.mjs) · [四协议离线运行](../../../tests/native-protocol-agents.test.mjs)。统一执行 `npm run check`，离线模型测试不评价真实模型选择 Skill 的准确率。
