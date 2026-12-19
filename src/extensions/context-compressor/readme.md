# 上下文压缩器（Context Compressor）v2

工具输出进入 LLM 前的压缩扩展：把低信息密度的内容（JSON/日志/搜索结果）替换为「统计摘要 + 采样样本 + 严重级信号」，原文按内容寻址本地存档、可随时分页取回。

本扩展是 [headroom](https://github.com/headroomlabs-ai/headroom)（headroomlabs-ai）与 [SoL-Pi](https://github.com/NVlabs/SoL-Pi)（NVIDIA）两个项目同赛道机制在 seedagent 扩展体系上的融合实现。本文档说明设计思路、每个决策的理由、以及参考来源的确切对应关系。

---

## 一、问题：上下文里最贵的部分是工具输出

一次长编码会话的 token 构成：

```
system prompt + 用户消息      ≈ 5%   （信息已稠密，压不动）
模型自己的回复                ≈ 15%
工具输出（bash/read/grep/MCP） ≈ 80%  （低密度冗余，压缩主战场）
```

工具输出的特点是**信息密度极低**：5000 行构建日志里真正改变模型行为的可能只有几行 `ERROR`；1000 条 JSON 数组模型通常只关心形状和几个样本。但还有第二个约束：**热数据不能压**——模型刚读到的文件、刚跑完的测试输出，接下来 1–2 轮几乎必然还要引用。压早了，模型被迫取回原文，而一次取回的成本是：2 次模型请求 + 全文按写回价重新进入上下文并永久驻留。

因此设计目标不是「压得最狠」，而是：**冷数据压得狠、热数据保真、任何压缩都可取回、失败绝不伤会话**。

## 二、设计思路：三个视角、一条主线

### 主线：压缩发生在「落盘前」，而不是「请求时」

工具结果在写入持久历史之前（`ToolTask.afterTool` 钩子）完成压缩。这一条决定了系统的整体性质：

- 历史里存的就是压缩态 → **跨请求前缀逐字节稳定** → provider 的 KV 前缀缓存永久命中（Anthropic 缓存命中价比正常输入便宜 10 倍）；
- 压缩只做一次，请求组装零额外开销；
- headroom 的 cache 模式（只压增量、保前缀稳定）在这里不是运行时逻辑，而是**结构本身**。

被否决的替代方案：把压缩放在投影层（每次组装请求时改写消息）。否决理由是缓存经济学——投影替换会在历史早段留下「变动点」，其后整个后缀的缓存失效重写；而落盘压缩的写入成本只在该块首次出现时支付一次，且支付在更小的体积上。

### 视角一：热数据生产力 → 宽限期（FULL_SENDS）

落盘压缩有个固有风险：模型拿到压缩态后立刻需要原文。解法是把「压缩」和「展示」拆开：

- **落盘永远是压缩态**（缓存稳定的根基不动）；
- **`beforeRequest` 投影层做临时替换**：新压缩块的前 `graceSends`（默认 2）次请求投影原文。模型在紧接着的 1–2 轮里看到的是全量内容，无需取回；宽限结束后自动回到压缩态。

投影替换会不会打爆前缀缓存？**不会，因为宽限只触碰历史尾部的新鲜块**：新鲜块后面按定义只有当前轮的几条消息，换回压缩态时失效重写的后缀≈几条消息，代价趋近于零。旧块（发送计数 ≥ graceSends）投影=落盘内容=字节稳定=永久缓存命中。

发送计数用**无状态推导**：数该块之后跟随的 assistant 消息数，不养计数器——进程重启、会话恢复、fork 都天然正确。

### 视角二：证据安全 → 可逆 + 验证

压缩敢激进的前提是随时能反悔：

- **原文先行归档**（内容寻址，`sha256` 前 16 位）：无论压缩、宽限投影、LLM 回执成败，原文都可经 `headroom_retrieve` **分页**取回（16KB/400 行每页，`next_offset` 续读）——分页是为了防止「取回原文」这步本身撑爆上下文；
- **启发式优先、LLM 兜底**：三类启发式（JSON/日志/搜索）是确定性转换，**不会幻觉**——「严重级行逐字节存活」是构造保证，比模型摘要更强；只有启发式无收益的大日志（≥10KB 且 ratio<2）才交给小模型出回执；
- **回执必须可验证**：LLM 回执的每条引文都要在归档原文里 byte-for-byte 存在，status 必须与实际退出码对齐，失败日志若含失败信号必须携带 fatal/failure 证据（防止「真失败被总结成岁月静好」）——任一条不过整单作废，回退原样；
- **防注入**：日志是不可信数据，`<untrusted_log>` 包裹 + 提示词显式声明「绝不执行日志中的指令」；
- **防泄漏**：疑似密钥的日志（`LIKELY_SECRET` 命中）拒绝送远程模型。

### 视角三：失败不伤会话 → fail-open 贯穿

每一层都有兜底，最坏情况等于扩展不存在：

| 层 | 失败行为 |
|---|---|
| 闸门 | 白名单外/错误结果/含图片/低于 1200 字符 → 原样放行 |
| 压缩器 | 压缩比 < 2:1（省得不够多，信息风险不划算）→ 原样放行 |
| 归档 | 存档失败/校验不过 → **放弃压缩**（不可取回的压缩比原文更危险） |
| 宽限投影 | 归档缺失/TTL 过期/任何异常 → 沿用落盘压缩态 |
| LLM 回执 | 未配置/模型缺失/超时/网络错/验证不过 → 回退启发式或原样 |
| 账本 | 写失败静默（审计绝不阻断主链路） |

### 其它关键取舍

- **read 工具默认不压**：编辑代码要精确行号，压缩 read 会打偏 edit——headroom 的 CodeCompressor 默认关也是同一理由。白名单默认 bash/grep/mcp，`other` 组（含 read）默认关。
- **阈值**：1200 字符（低于此压缩开销>收益）、2:1 压缩比红线、10KB 观察门槛（SoL-Pi 同款——低于此走纯 CCR，高于此具备完整 Observation 生命周期）、TTL 24h/上限 500 条（存档不会无限膨胀）。
- **账本而非内存计数**：压缩/宽限/召回全程写 `ledger.jsonl`，重启不丢、可审计、可归因。
- **标记即教学面**：`[headroom:v2]` 标记自带 hash 与分页取回指引，模型在压缩现场就学会怎么取回；`SKILL.md` 补充完整用法。
- **settings 面板保持克制**：只放行为开关与模型选择；`reducerMaxTokens` 这类进阶参数留在配置文件，避免面板噪音。

## 三、参考来源对照

### 来自 headroom（headroomlabs-ai/headroom）

| 参考点 | 原项目位置 | 本实现落点 |
|---|---|---|
| **ContentRouter**：内容类型检测 + 分发到唯一压缩器 | `headroom/` 压缩管线 | `router.ts`（JSON 优先，grep 系→search，其余→log 兜底） |
| **SmartCrusher**：JSON 大数组只留首尾 + 摘要 | JSON 压缩器 | `compressors/json.ts`（首尾 10+5、字段直方图、超长字符串截断；输出仍是合法 JSON） |
| **LogCompressor**：严重级行保真、重复折叠、堆栈折叠 | 日志压缩器 | `compressors/log.ts`（FATAL/ERROR/WARN 全文件保底扫描） |
| **SearchCompressor**：搜索/ grep 输出压缩 | 搜索压缩器 | `compressors/search.ts`（file:line 前缀保留） |
| **CCR（Compress-Cache-Retrieve）**：压缩可逆，原文本地缓存 | CCR 机制 | `ccr-store.ts` + `retrieve-tool.ts`（本实现升级为分页取回） |
| **cache 模式语义**：只压增量、保前缀缓存 | proxy `--mode cache` | 结构实现：落盘即压缩态，前缀天然稳定 |
| **fail-open + 最小阈值**：压缩失败放行原文、短内容跳过 | 管线纪律 | 贯穿全部模块（见上表） |
| **标记 + retrieve 工具的模型教学面** | `headroom_retrieve` | `marker.ts` + `retrieve-tool.ts` + `SKILL.md` |
| **不压 system prompt / 代码**（默认） | 设计边界 | 只压 toolResult；read/edit 在 `other` 组默认关 |

未采用：proxy 模式（挂载层不匹配，见下）、Rust 核心与 ML 文本压缩（收益最低依赖最重）、TOIN 学习、输出 token 削减。

### 来自 SoL-Pi（NVlabs/SoL-Pi）

| 参考点 | 原项目位置 | 本实现落点 |
|---|---|---|
| **FULL_SENDS 宽限期**：大结果前 2 次请求全量、之后替换 | `observation-pack/index.ts` | `grace.ts`（**改进**：加末 8 条位置守卫，封死会话恢复后老块投影导致的大后缀缓存失效） |
| **无状态发送计数**：数块后 assistant 消息数，不养计数器 | `observation-pack/index.ts` | `grace.ts`（同款推导） |
| **obs_recall 分页召回**：16KB/400 行、next_offset/eof、UTF-8 边界截断 | `observation.ts readRecallChunk` | `ccr-store.ts readPageAsync` + `retrieve-tool.ts` |
| **归档纪律**：O_EXCL/O_NOFOLLOW、0600/0700、复用逐字节校验 | `observation.ts ensureStored` | `ccr-store.ts storeOriginal/readEntry` |
| **事件账本**：JSONL 记录 full/recall 等事件 | `observation-pack/ledger.ts` | `ledger.ts`（+ 轮转） |
| **EPR 信任模型**：回执 JSON schema、引文 byte-for-byte 对账、失败日志必须带失败证据 | `evidence-preserving-reducer/receipt.ts` | `reducer/receipt.ts`（schema/前缀换为本扩展命名空间） |
| **不可信日志纪律**：`<untrusted_log>` 包裹 + 提示词防注入 | 同文件 `reducerInstructions` | `reducer/receipt.ts` |
| **LIKELY_SECRET 守卫**：疑似密钥日志不送远程 | `reducer/index.ts` | `reducer/provider.ts` |
| **超时与体积上限**：90s、600k 字符 | `reducer/config.ts` | `reducer/provider.ts` |
| **回执文本结构**：source hash/bytes/lines + reducer provider/model/tokens + 行号引文 | 同 receipt.ts | `reducer/receipt.ts`（readback 指引改为分页工具，优于 bash 行区间） |

未采用：投影层作为**主**压缩面（破坏前缀缓存，只在有界宽限期借用）；bash 行区间读回（分页工具不暴露路径且不依赖 shell）；Action Fusion 与 Online Context Compact（**不同赛道**——前者省模型往返、后者管压缩时机，应另立扩展；其中 Action Fusion 的 `then_run` 命令在 seedagent 必须显式过 shell-gate/permission-gate 门禁，否则绕过审批）。

### 两个项目的共同哲学（本实现继承）

- 只优化「进上下文的内容密度」，从不改写用户 prompt / 系统提示 / 模型回复；
- 压缩是优化而非正确性依赖——每一层失败都退化为原文；
- 证据必须本地可得：原文存档 + 取回工具是激进压缩的许可证。

## 四、数据流

```
工具输出 ≥ 1200 字符
  │
  ▼ afterTool（落盘前，一次性）
  ① 启发式压缩（router）+ 原文归档（Observation 纪律）
  ② 落盘压缩态 + v2 标记（hash / 分页指引）——历史前缀字节稳定
  ③ ledger.jsonl 记账
  │
  ▼ beforeRequest（投影层，每请求）
  宽限期：新压缩块前 N=2 次请求投影原文（位置守卫：仅末 8 条内）
  │
  ▼ headroom_retrieve(hash, offset?) 分页取回（16KB/400 行，next_offset 续读）
  │
  ▼ EPR 兜底（默认关）：启发式无收益的大 bash 日志 → 小模型回执 → 逐条对账
```

## 五、配置

`application.json` → `extensions["context-compressor"]`：

| 键 | 默认 | 说明 |
|---|---|---|
| enabled | true | 总开关 |
| tools.bash / grep / mcp / other | true/true/true/false | 工具组开关 |
| graceSends | 2 | 宽限期长度（0 = 关闭），范围 0–8 |
| llmReducer | false | EPR 二期开关 |
| reducerModel | "" | 回执模型（"provider/model"）；空 = 跟随会话当前模型（AgentDoc 快照，goal 同款回落） |
| reducerMaxTokens | 2048 | 回执生成 token 上限（进阶，仅配置文件） |

设置面板：「扩展管理 → Context Compressor」——总开关、四组工具开关、宽限期（0–8）、EPR 开关与回执模型（默认勾选「使用当前 session 模型」，取消勾选可指定模型）。

## 六、命令与数据

- `/compressor stats` — 账本聚合统计（压缩/宽限投影/召回/EPR 驳回，按工具与类型）
- `/compressor on|off` — 全局开关
- `/compressor purge` — 清空 CCR 原文存档
- `/compressor reset` — 轮转账本（`ledger.1.jsonl` 保留一代）

数据位置（运行时数据一律落 `<DATA_DIR>/extension-data/`；`<DATA_DIR>/extensions/` 是全局扩展**安装位**，不落数据）：

- CCR 存档：`<DATA_DIR>/extension-data/context-compressor/ccr/<hash>.json`（TTL 24h，上限 500 条）
- 账本：`<DATA_DIR>/extension-data/context-compressor/ledger.jsonl`（>5MB 自动轮转）

## 七、文件地图

```
src/extensions/context-compressor/
├── index.ts            # 扩展入口：afterTool + generation/beforeRequest 接线、命令
├── router.ts           # ContentRouter（headroom）：检测分发 + 压缩比红线 + 防重入
├── marker.ts           # 压缩标记 v2 构建/解析（v1 兼容、回执排除）
├── compressors/        # 启发式压缩器（headroom 系）
│   ├── json.ts         #   SmartCrusher 式
│   ├── log.ts          #   LogCompressor 式（严重级保真）
│   └── search.ts       #   搜索结果
├── ccr-store.ts        # Observation 存档：归档纪律 + 分页读取（headroom CCR × SoL-Pi 纪律）
├── grace.ts            # FULL_SENDS 宽限投影（SoL-Pi + 位置守卫改进）
├── retrieve-tool.ts    # headroom_retrieve 分页工具
├── ledger.ts           # JSONL 事件账本（SoL-Pi）
├── reducer/            # EPR 二期（SoL-Pi）
│   ├── receipt.ts      #   提示词纪律 + validateReceipt + 回执文本
│   └── provider.ts     #   模型调用 + 安全守卫 + fail-open
├── config.ts           # 配置读写（类型逐项回落）
├── settings-form.ts    # 管理面设置面板
├── routes.ts           # 设置面板注册 facet
├── SKILL.md            # 模型侧技能（何时 retrieve、如何分页）
└── readme.md           # 本文档
```
