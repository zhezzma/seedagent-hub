# 会话工作步骤（tasklist）扩展

以会话消息流为状态真相的会话内工作步骤追踪扩展：`tasklist` 工具 + Web 客户端会话工作步骤面板（从消息流快照渲染）。

> 命名约定：本扩展是**会话工作步骤**（追踪当前会话的多步骤工作，条目称「步骤」，全链路不出现「任务」字样）；外部待办类扩展（微软 To Do 等）的中文身份是**任务清单**，两者在模型工具面与 UI 面均不混用。

## 使用

- **工具 `tasklist`**（模型调用）：`create` / `update` / `list` / `get` / `delete`（墓碑） / `clear` 六个动作；状态机 `pending → in_progress → completed`，外加 `deleted` 墓碑终态。
- **Web 客户端**：由消息流快照渲染会话工作步骤面板，随分支重放保持与树状态一致。

## 配置

无需配置。扩展目录被自动发现（`package.json` 清单 + `index.ts` 默认导出）。

## 状态真相

每次成功调用的 `toolResult.details` 携带全量快照并随会话持久化；会话级文档
`tasklist.state.session`（latest + fork:"initial"）锚定源会话——切分支/重试不随
分支漂移，跨进程重启经 storage 恢复。Web 宿主（seedcode）的面板直接从消息流提取
同一快照格式（`seedcode/src/utils/tasklist-snapshot.ts`）。

## 测试

```bash
npx vitest run tests/extensions/tasklist/
```

## 在线压缩（opt-in，默认关）

工作步骤完成边界上的经济性上下文压缩，移植自 [SoL-Pi](https://github.com/NVlabs/SoL-Pi)（NVIDIA，MIT；[论文 arXiv:2609.20519](https://arxiv.org/abs/2609.20519)）的 **Online Context Compact** 机制（源码路径 `src/sol-pi/extensions/online-context-compact/`，开发环境 `vendor/SoL-Pi/` 有 gitignore 副本）。

### 设计思路

**为什么宿主是 tasklist 而不是独立扩展**：OCC 的信号源是「计划步骤完成」的精确时刻。tasklist 的事务里改前/改后状态都在手（diff 零竞态）；计划列表本体就是 `TasklistSessionDoc`（会话级文档，fork 不漂移、重启可恢复）——SoL-Pi 原版需要自建 `update_plan` 工具，这里整个不用抄（再建一个计划工具会造成模型面「不知道更新哪个」的真实冲突）。

**为什么用 wrapTool 而不是改 execute**：压缩关注点经官方 `wrapTool` 包裹 tasklist 工具从外部观察，`tasklist.ts` 本体保持纯进度追踪（与 HEAD 零差异）。包裹层仅在改前快照 `TasklistSessionDoc`、改后与 `result.details.tasks` 做差量判界，命中新完成步骤时异步触发 `processBoundary`（fail-open，不写第二事务；偶发丢失观察只让间距样本跨边界合并，无害）。关闭时包裹层只做一次内存读后直通原工具，零开销。

**缓存经济学**：压缩不是无条件省钱——压缩会打爆前缀缓存（写比读贵 ~12.5 倍），一次 compaction 的真实成本是「重写整个前缀」，收益是后续每轮少付差价。只有「回本请求数 ≤ 预期剩余请求数」（从历史边界间距均值外推，首压 2× 放宽、后续 1.5× 安全边际）时才压；窗口保护由原生 threshold/overflow 压缩兜底（本实现只做纯经济性压缩）。

**durable 的架构红利**：SoL-Pi 原版要 abort 当前 turn、压缩、重启续跑（三段葬步）；durable 的 `Conversation.compact()` 天生后台化——摘要自动落下一边界，模型不停。压缩后视图截断会伪化间距样本（assistant 计数骤降），以「计数回落」为信号清空样本重建（对齐原版 `recordCompaction` 语义）。

**memory 共存保护**：`hooks.each` 是「首个 decision 胜出后后续钩子不再调用」，若本扩展先于 memory 等前置扩展注册且返回 `{summary}`，前置压缩钩子会被静默跳过——而扩展发现顺序无排序。解法：`beforeCompact` 单一权威源查 `sharedCompactPreHooks().getExtensionOrder(agentId)`（由 `registry-assembly` 在装配与收敛时同步登记），未登记或顺序不利时严格 fail-closed 让位原生路径。

### 参考来源对照

| SoL-Pi 原版 | 本实现落点 | 差异 |
|---|---|---|
| `update_plan` 工具 + prompt 教学 | 不移植 | tasklist 就是计划列表，避免模型面撞车 |
| `economics.ts` decideCompaction | `compact/economics.ts` 精简回本判据（MIT/NVIDIA 归属保留） | 剔除 durable 下恒 `null`/`0` 不可达的窗口上限、方差下界与缓存债务分支 |
| abort → 压缩 → 重启续跑 | `ActiveSession.compact()` 后台任务 | 架构性替换：模型不停 |
| 每请求采样上下文增量 | 边界时刻从分支条目现算 | 零每请求状态，重启/恢复天然正确 |
| 精确缓存债务记账 | v1 近似为 0 | 首压 2× 放宽承担保守性；后续优化 |
| 自带摘要器 | durable 原生 compaction | `beforeCompact` 可选接管为自定义便宜模型 |

### 配置（设置面板：「扩展管理 → Tasklist → 设置」）

- 启用在线压缩（默认关）；缓存写读价比（默认 12.5）
- 压缩摘要模型：默认勾选「使用当前 session 模型」（原生路径由会话主模型出摘要）；取消勾选可指定便宜模型（接管失败自动回落原生路径）

统计口径：边界间距 = 两次边界间 assistant 条目数；上下文规模 = 最近 assistant 回复的 usage（input + cacheRead + cacheWrite）；压缩次数 = `pi.compaction` 条目计数。全部在边界时刻现算。
