# codemode（代码模式）

薄适配层：把上游 `@earendil-works/pi-durable/codemode`（v1.2.0 起的官方实现）装配进本 agent，并补上打包部署下必需的资产解析与本地化指引。

- 上游：`createCodemodeExtension`（`@earendil-works/pi-durable/codemode`）+ `CodemodeSandbox`（`@earendil-works/pi-codemode`，QuickJS wasm 沙箱）。嵌套工具调用走原生 `executeTool`，ToolTask 钩子（审批/脱敏）原生生效，重启后脚本从落盘调用日志确定性重放续跑，1.11 起纯等待嵌套调用的脚本可 park（deadline task 随扩展自动安装），`store/load` 按会话持久、fork 各持快照，`models.*` 全局可用。脚本语义、可用全局、嵌套结果压平规则均见上游文档，不在此复述。
- 本扩展只做三件事（见下）。
- 安装形态：发现式扩展（`index.ts` 导出 `extension` const），随引擎一起装配；可在全局/agent 级按 id `codemode` 禁用。

## 本扩展在做什么

1. **Worker 准入门面沙箱**（`WorkerGatedCodemodeSandbox`，同步上游 v1.4.0 worker FIFO 准入）：进程级 worker 池默认 2（`PI_CODEMODE_MAX_WORKERS` 活读），等待空闲 worker 上限 60s；命中后包装上游 per-run `CodemodeSandbox`（VM 堆 256 MiB），超时预算扣减等待耗时。脚本级超时只来自首行 `@options` 的 `timeout_ms`（上游语义）。
2. **资产解析**（`runtime-assets.ts`，经 Hub `ctx.host.codemode`）：上游沙箱默认从自己所在包读 `quickjs.wasm` 并起包旁 worker；esbuild 内联进桌面 bundle 或精简部署裁掉 node_modules 后该默认路径失效。这里按「扩展自带资产优先、宿主兜底」解析 wasm 与 worker 入口，两者都拿不到时让沙箱抛可读错误（落到 isError 结果）。
3. **官方扩展形态直出**：`createCodemodeExtension`（上游英文 description + codemode 声明段 + parking/deadline task），不覆盖不裁剪。

## 模型看到什么

- 工具：`codemode`，参数只有 `code`（一段 async 函数体，可直接 `return` 与顶层 `await`）。
- `codemode` 声明段（上游 createCodemodeExtension 自带）：列出脚本可调用的工具与命名空间。
- 调用形式的不可约事实全在工具 description（上游 1.11 起含「沙箱无 Node/browser API」提示句）里，写错工具名时沙箱报相近名字提示兜底。

## 不进沙箱的工具

- `codemode` 自身：防自递归（上游原生）。
- 交互挂起类工具（`ask_question` / `show_questionnaire` 等）：上游机制 = 工具声明 `callers: ["model"]`（见 question/questionnaire 扩展），脚本侧 callable 表天然排除，不再依赖硬编码名单。

## 运维与限制

- 超时：单次脚本 120s（含嵌套工具耗时）；`context.abortSignal`（用户点停止 / `Conversation.abort()`）一并中止沙箱。
- 内存：QuickJS VM 堆上限 256 MiB，超限在脚本内表现为可捕获的 `InternalError: out of memory`。
- 每轮 `execute` 起一个 worker（约 20ms，含 VM 创建），并发多会话即多 worker，无共享状态；进程级无总闸。
- **关机预算**：本工具超时 120s，而 `graceful-shutdown.ts` 关机预算 30s 硬超时；关机时正在跑的 codemode 会被硬杀，嵌套 bash 子进程同样没机会清理。
- **桌面 bundle**：`scripts/build.ts` 把 `quickjs.wasm` 拷进 `dist/extensions/codemode/assets/`，`scripts/build-desktop.mjs` 的 staging 白名单保留 `@earendil-works/pi-codemode` 与 `quickjs-wasi`——裁掉它们 worker 起不来。

## 历史

本扩展曾是自研实现（`codemode-tool` / `tool-binding` / `nested-hooks`，~650 行，自建钩子重放与结果压平）。pi 上游 v1.2.0 提供官方 `createCodemodeTool` 后自研版退役，本模块缩为上述薄适配层。
