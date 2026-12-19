/**
 * goal 自有会话文档（P4 收敛项 3）：此前借引擎层 seed.state 的 `goal` 键存
 * 运行状态——现拆为扩展自有 defineDoc（上游示例 11-extension-state 同款
 * 「扩展状态归扩展自有文档」形态），引擎层通用键值容器随之删除。
 *
 * 语义沿用旧 SeedState 槽位：latest + fork "initial"（fork 分叉不携带运行
 * 状态，避免行为漂移）；`tx.doc()` 首写即建，无需 conversationCreated 预建。
 * 独立模块（只依赖 pi-durable 与本地 types）：goal/index.ts 的 HookApi 写入
 * 路径与测试均可直连，不经引擎装配链。
 */
import { defineDoc } from "@earendil-works/pi-durable";
import type { GoalStore } from "./types.js";

export const GoalDoc = defineDoc<GoalStore>({
    kind: "seed.goal",
    version: 1,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({}),
    // 上游 1.4.0 起 checkpointWhen 必填：goal 状态反复更新，每 64 个 delta 写一次
    // 完整基线，链长有界（上游 codemode store 同款策略）。
    checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 64,
});
