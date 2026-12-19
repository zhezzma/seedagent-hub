/**
 * index.ts — action-fusion 扩展入口（durable 1.0.0 官方形态）。
 *
 * SoL-Pi Action Fusion 的 seedagent 移植 + 通用化：用官方 wraps 机制给内建
 * edit/write 扩展可选 then_run 参数——突变成功后同轮执行验证命令，消灭
 * 「编辑 → 跑测试」两连拍的第二次模型往返。
 *
 * 关键机制（与直接同名替换相比）：
 * - wraps 在 resolveAgent 的 composed Map 上应用，包装后的工具（含扩展后的
 *   parameters）就是模型看到的定义——then_run 参数模型可见；
 * - wrapper 必须纯变换且不改名（applyWrap 对改名 wrapper 丢弃目标工具，
 *   对抛错 wrapper 删除工具——这里只是对象展开 + execute 覆写，无风险）；
 * - 后继命令经 api.executeTool("bash", ...) 嵌套执行，过 ToolTask hooks，
 *   shell-gate/permission-gate 门禁对 fused 命令照常生效。
 *
 * 零配置：then_run 是可选参数，模型不带则行为与内建工具完全一致；
 * 开关走管理面的扩展启用/禁用（extension-gating 结构级过滤）。
 */
import { defineExtension, wrapTool, type Extension, type ToolRegistration } from "@earendil-works/pi-durable";
import { createEditTool, createWriteTool } from "@earendil-works/pi-durable/tools";
import { type ExtensionActivation, type ExtensionContext } from "@seedagent/sdk";
import { withThenRun } from "./then-run.js";

export const extension: Extension = defineExtension<ToolRegistration>({
    name: "action-fusion",
    // 官方 wrapTool 构造（与 secret-vault 同款）：目标名取自内建工具对象本身；
    // 1.6.1 的 Wrap 是 tagged 并集（{ kind: "tool", tool, wrap } / { kind: "section", section, wrap }），
    // tag 由 wrapTool 负责。显式 ToolRegistration 宽泛型：edit/write 的 parameters
    // 具体类型不同，wrapTool 按首个实参各自实例化 Wrap<具体工具>，靠推断会让
    // 数组两元素互相冲突（TS2322）；宽泛型 + wrap 方法的双变兼容各自收敛
    wraps: [wrapTool(createEditTool(), withThenRun), wrapTool(createWriteTool(), withThenRun)],
});

export function activate(_ctx: ExtensionContext): ExtensionActivation {
    return { extension };
}
