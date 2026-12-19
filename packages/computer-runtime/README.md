# Computer Runtime

从仓库根目录运行 `npm run build`。构建只选当前操作系统的 [macOS](../computer-macos/src/index.ts)、[Linux](../computer-linux/src/index.ts) 或 [Windows](../computer-windows/src/index.ts) 实现，产物包含一个静态入口及平台、架构和摘要记录。各实现自行选择通用能力和专用工具。

`createWorkerToolset` 一次生成本机执行入口和可发布的目录。显式传入自定义工具数组时跳过默认探测。运行行为和验证见 [Worker 执行器](../../docs/modules/computers/worker-executor.md#发行版按系统选择工具)。
