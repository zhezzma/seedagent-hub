# 记忆系统（memory）

SeedAgent 唯一的持久化记忆扩展，集成开源 **TencentDB Agent Memory**（`@tencentdb-agent-memory/memory-tencentdb`，MIT 协议），提供 **L0 原始对话 → L1 原子事实 → L2 场景知识块 → L3 用户画像** 四层渐进记忆体系。

## 存储布局（人机分离）

| 归属 | 路径 | 内容 |
|---|---|---|
| **白盒 Markdown** | `<agentDir>/memory/` | `persona.md`（L3 画像）、`scene_blocks/*.md`（L2 场景块），前端 agent 配置树直接可看可手改，随 agent 迁移/删除 |
| **机器索引与流水** | `<DATA_DIR>/extension-data/memory/agents/<agentId>/` | `vectors.db`（SQLite + FTS5/vec）、L0/L1 JSONL、`.metadata/`、`.backup/`，对配置树隐形 |
| **开源引擎依赖** | `<DATA_DIR>/vendor/memory-tencentdb/` | 按需安装的开源包，零污染桌面单文件打包 |

## Agent 工具

| 工具 | 作用 |
|---|---|
| `memory_search` | 检索 L1 结构化记忆（引擎未安装时自动降级检索白盒 Markdown） |
| `memory_conversations` | 检索 L0 原始对话记录（下钻核对具体原话与上下文细节） |
| `memory_read` | 白盒读取 `persona.md`、列出或读取 `scene_blocks/*.md` |
| `memory_remember` | 显式记住用户要求沉淀的长期事实、偏好或约束 |

## 快速开始与设置

打开 **「扩展管理 → 记忆系统 → 设置」**：

1. **安装引擎**：点击「安装 / 更新依赖」将 `@tencentdb-agent-memory/memory-tencentdb` 安装到 vendor 目录（未安装前仍可用白盒读写与降级检索）。
2. **模型选择**：默认勾选「使用当前 session 模型」；取消勾选后可从已配置凭据的任意提供商中指定专用轻量模型执行记忆提取与画像整理。
3. **前缀缓存与低内存保护**：会话启动后冻结注入的画像与场景导航，避免打爆 KV Prefix Cache；长时间无活动的 agent 实例按配置自动回收释放 SQLite 句柄。

## 更换 Embedding 模型/维度的处理流程（重要）

换 embedding 模型/供应商时**不需要删 `vectors.db`**（整个删库会把 L1/L0 原文一起删掉）：上游 `sqlite.ts` 启动时读 `embedding_meta` 表检测 provider/model/dimensions 变化，自动 drop 向量表、保留全部原文。但 **1.0.3 的 `needsReindex` / `reindexAll()` 在主链路零调用方（上游死代码）**——自动重建向量表后没人重嵌，历史条目会永久只剩 FTS5 关键词检索。官方已确认该缺陷：[Issue #2071](https://github.com/TencentCloud/TencentDB-Agent-Memory/issues/2071)（Backlog，未修复）。

以后换模型时按以下顺序处理：

1. **先查证上游是否已解决**：检查 npm 上 `@tencentdb-agent-memory/memory-tencentdb` 是否发布 >1.0.3 的新版本，并到 [TencentCloud/TencentDB-Agent-Memory](https://github.com/TencentCloud/TencentDB-Agent-Memory) 仓库确认 #2071 是否已修复（changelog/commit 是否在主链路接上了 `reindexAll()`）。若已修复：升级版本即可（升级前复核 `tdai-core.ts`，避免宿主与上游双重触发重嵌）。
2. **未解决则先用脚本手动重建**（不动扩展代码）：写一次性脚本，经 jiti 装载 vendor 目录的 `src/utils/pipeline-factory.ts`（`initStores()` 按 dataDir 单例缓存 init 结果，含 `needsReindex` 标志），再用 `core.getVectorStore().reindexAll(embedFn=core.getEmbeddingService())` 对各 agent 的机器目录执行一次全量重嵌；脚本跑完核对日志中的 L1/L0 计数即可。
3. **是否把重嵌入进扩展代码，届时再评估**：若上游长期不修且换模型频繁，再考虑在 `getOrCreateAgentCore` 初始化后检测 `needsReindex` 并后台调 `reindexAll()`（需受 activeOps 保护、支持 reset 中止、失败仅告警——方案已论证过可行性）；若上游修复了或换模型只是偶发，保持现状零侵入。
