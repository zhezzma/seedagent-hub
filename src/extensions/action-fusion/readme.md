# Action Fusion（动作融合）

SoL-Pi Action Fusion 的 seedagent 移植 + 通用化：把「改文件 → 跑验证」的两次模型往返合并为一次工具调用。

## 设计思路

### 融合的经济学：消灭无信息量的决策轮

编码 agent 的成本由三部分构成：每轮的全前缀输入（缓存读价）、模型输出、以及轮次本身的延迟。其中有一类轮次是纯开销——**后继动作近乎确定**时的「决策」。edit/write 后跟验证命令（测试/构建/重启）是高频且后继近乎确定的固定两连拍（上游观察为 "often followed by a predictable validation command"）。把这对动作合并进一次工具调用，每次省一整轮模型往返（上游 SoL-Pi Visual 例子——Blender 3D 场景重建，四机制整体栈——较 Codex **每场景**成本 -37%、模型调用数 -13%，见上游仓库 README News 2026-10-13；非本单项的独立数据）。

关键取舍：融合只对「确定后继」有效，因此只适配**突变类工具**（改完即验）；bash 自带 `&&` 链、read 的后继依赖读到的内容，都不属于此类。参数做成可选——模型不带 `then_run` 时行为与内建工具完全一致，零回归风险，融合只在模型主动选择时发生。

### 安全模型：借 harness 的路，不自己修路

fused 命令不直接 spawn 子进程，而是经 `api.executeTool("bash", ...)` 嵌套调用：嵌套调用与模型直发调用走同一条 ToolTask hooks 管线（`call.parent` 指向 edit 调用），shell-gate / permission-gate 的拦截与审批对它照常生效。这是与 SoL-Pi 原版的关键分叉——原版直接构造 bash 工具定义执行，绕过了 harness 门禁（已修复的安全面缺口）。

### 失败语义：状态可分，责任不混

一次融合调用里有两个可独立成败的动作，合并后必须让模型读得懂各自的状态：

- 突变与命令的成败**分别标记**（SUCCEEDED / FAILED exit=N / SKIPPED），不合并成一个 isError；
- 命令失败不翻转结果的 isError——突变是已发生的事实，测试失败是需要模型继续处理的文本信号，两者混淆会让模型误判「编辑失败」而回滚正确修改；
- 突变失败（throw 或 isError-result 两种形态）一律跳过命令——不在坏状态上跑验证，也不产生级联副作用。

### 并发安全：队列 + 守卫双保险

同文件并行融合操作用 per-canonical-path promise 链串行（realpath 归一，含不存在尾段回溯）；突变完成后 hash → yield 一个宏任务 → 再 hash，检测外部并发修改，检测到则让路跳过。两者都移植自 SoL-Pi 原版并保持其语义。

### 通用化：包装器而非特例

`withThenRun(tool)` 是纯变换包装器（不改名、不抛错、spread 保留宿主工具全部字段），经 pi-durable 官方 `wraps` 机制应用——包装后的工具定义即模型可见定义。任何突变类工具（将来自研写工具、MCP deploy/restart 类）可直接复用，`getAbsolutePath` 选项支持非 `path` 参数形态的接入。

## 参考来源

- **[NVlabs/SoL-Pi](https://github.com/NVlabs/SoL-Pi)**（MIT）：Action Fusion 机制的原创——「SoL-Pi: Recursively Scaling Auto-Research Loops for Efficient Agent Harness」研究（论文 [arXiv:2609.20519](https://arxiv.org/abs/2609.20519)）筛出的四个效率机制之一。开发环境 `vendor/SoL-Pi/`（gitignore，未入库）有源码副本可供比对；移植部分：`then_run` 参数与失败标记体系、文件队列（vendor `file-queue.ts` 的 `withFusedFileQueue`）与干扰守卫（vendor `then-run.ts` 的 `assertUnchangedBeforeCommand`）；
- **pi-durable 的 `wraps` 机制与嵌套调用契约**（`@earendil-works/pi-durable`，harness/types.d.ts + agent.js）：包装器应用面、`executeTool` 嵌套调用过 hooks 的语义，是本扩展安全模型的基础设施。

与原版的主要差异（详见「安全设计」）：嵌套执行过门禁（原版绕过）、失败语义显式三分并覆盖 isError-result 形态（原版 throw 收场，0.85.x/1.x 形态差异见安全设计第 2 条）、通用包装器定位（原版绑定 edit/write 工厂）。

## 它解决什么

编码 agent 的固定两连拍：

```
第 1 轮：模型 → edit(file.ts)        「改这个文件」
第 2 轮：模型 → bash(vitest run)     「改完了，我该跑下测试」← 这次决策没有信息量
第 3 轮：模型 ← 读测试输出，继续
```

第 2 轮是一次完整模型请求（全前缀缓存读 + 输出 + 延迟），换来一个近乎确定性的决策。Action Fusion 把它消灭。

## 机制

- `withThenRun(tool)` 包装器：给任意**突变类**工具扩展可选 `then_run: { command, timeout? }` 参数；
- 扩展经 pi-durable 官方 `wraps` 机制应用——包装后的工具定义就是模型看到的定义（then_run 模型可见）；
- 突变成功 → **同轮**经 `api.executeTool("bash", ...)` 嵌套执行命令，合并返回两者观察；
- 突变失败 → 命令跳过（不在坏状态上验证）。

## 失败语义

| 场景 | 行为 |
|---|---|
| 突变失败 | `[then_run:skipped]` + 原因，命令不执行 |
| 命令非零退出 | `[then_run:failed] exit=N` + 输出；**突变保留**，结果 isError 不翻转 |
| 命令被门禁拦截 | `[then_run:skipped]` + 拦截原因（shell-gate/permission-gate 照常生效） |
| 执行前文件被并发修改 | `[then_run:skipped]` + 原因（hash 守卫），重新评估 |

## 安全设计

1. **门禁合规**：嵌套 bash 调用走 ToolTask hooks（`call.parent` 指向 edit 调用），shell-gate/permission-gate 对 fused 命令**天然生效**——这是与 SoL-Pi 原版的关键差异（原版直接构造 bash 执行，绕过 harness 门禁）；
2. **失败语义显式三分**：SoL-Pi 原版把命令失败作为整个调用的 throw 收场（isError 混淆突变成功性；在 pi 1.x 的 bash result 形态下非零退出还会被误标 succeeded，0.85.x throw 形态下则标 failed）；这里显式区分 SUCCEEDED（exit 0）/ FAILED exit=N（执行了但失败，突变保留、isError 不翻转）/ SKIPPED（没执行）；
3. **isError-result 突变同样跳过命令**：突变失败有两种形态——throw（内建 edit/write）与 isError-result（MCP 写语义工具常态），通用包装器对两者都执行「突变失败则命令跳过」；

4. **文件队列**：同一 canonical 路径的融合操作串行（realpath 归一 + promise 链），命令看到自己那次突变的状态；
5. **干扰守卫**：突变完成后 hash → yield → 再 hash，外部并发修改者插队则跳过命令；
6. **纯变换 wrapper**：不改名（框架对改名 wrapper 会丢弃目标工具）、不抛错、展开保留内建工具全部字段（schema/渲染/`replay` 策略）。

### 已知限制

- 本扩展的路径归一（~ / file://）未做内建工具的 UNICODE 空白折叠（如 macOS 窄空格文件名）——影响仅限队列/守卫锚定退化（fail-open 仅融合），不影响工具本身行为；
- 并行场景下守卫只覆盖同一事件循环内的融合/内建突变；外部进程直接改文件的竞态不在承诺内（与 SoL-Pi 同边界）。

## 适用范围

融合的前提是「后继动作近乎确定」。所以只有**突变类工具**适配：

- ✅ `edit` / `write`（本扩展已接入）
- ❌ `bash`（命令自带 `&&` 链，无需参数）
- ❌ `read`（读是为了决定下一步，无确定后继）
- 🔌 将来：自研写类工具、MCP 写语义工具（deploy/restart 类）——`withThenRun` 通用包装器直接复用

## 配置

零配置。`then_run` 可选，模型不带则行为与内建工具完全一致；开关走管理面「扩展管理」的启用/禁用。

## 数据

不落盘、不建状态文件、不影响会话历史。
