/**
 * permission-gate 会话模式（两层权限模型的上层）：类型 + durable doc +
 * `applyMode` 纯函数叠加。
 *
 * 设计（docs/superpowers/specs/2026-10-20-permission-mode-design.md）：
 * - 长期基线 = per-agent 精细策略（policy.ts）；当下语境 = 会话模式三档粗调，
 *   叠加在基线之上。新会话默认 autonomous（= 基线行为，零回归）。
 * - **单调性红线：模式只在 ask ↔ allow 之间移动，永不触碰 deny**
 *   （默认值与规则同理）——careful 不得把显式 deny 默认值放宽成 ask，
 *   full 不赦免显式 deny（默认值与规则）。deny 是用户明令禁止的硬底。
 * - 模式 doc 锚定会话根（fork:"initial"）；任务子会话是独立新建根，读自身根
 *   无 doc → autonomous（扩展互不感知：门禁不读其他扩展的 doc）。
 */
import { defineDoc } from "@earendil-works/pi-durable";
import type { AgentPolicy, PermissionAction, PermissionSurface, SurfacePolicy } from "./policy.js";

// ─── 类型 ──────────────────────────────────────────────

export type PermissionMode = "careful" | "autonomous" | "full";

export const PERMISSION_MODES: readonly PermissionMode[] = ["careful", "autonomous", "full"];

// ─── durable doc ──────────────────────────────────────

/** 每会话一份模式（锚定会话根；fork:"initial"——同 approvals 归属逻辑）。 */
export const PermissionModeDoc = defineDoc<{ mode: PermissionMode }>({
    kind: "permission-gate.mode",
    version: 1,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({ mode: "autonomous" }),
    // 上游 1.4.0 起 checkpointWhen 必填：可反复切换的小文档，() => false = 永存
    // delta（1.3.0 缺省行为等价；每次切换本身就是一次完整重写量级，无需基线）。
    checkpointWhen: () => false,
});

// ─── 叠加变换 ──────────────────────────────────────────

/** 单调映射：ask→allow（full）；deny 永远原样。careful 只改默认值，不动规则。 */
function loosenAction(action: PermissionAction): PermissionAction {
    return action === "ask" ? "allow" : action;
}

/** careful：只收紧面默认值（allow→ask），规则原样（显式 allow 仍放行、deny 仍拒）。 */
function tightenDefault(surface: SurfacePolicy): SurfacePolicy {
    return { default: surface.default === "allow" ? "ask" : surface.default, rules: surface.rules };
}

/** full：默认与规则的 ask→allow；deny 一律原样（硬底）。 */
function loosenSurface(surface: SurfacePolicy): SurfacePolicy {
    return {
        default: loosenAction(surface.default),
        rules: surface.rules.map(rule => ({ ...rule, action: loosenAction(rule.action) })),
    };
}

/** careful 只收紧写/删/执行三面（读面不动）；full 放开四面且抑制 ask。 */
const CAREFUL_SURFACES: readonly PermissionSurface[] = ["write", "delete", "execute"];

/**
 * 会话模式叠加在 agent 策略上（decide 之前的一次性纯变换）。
 *
 * - autonomous：原样返回入参（别名，非拷贝——恒等档零开销）。
 * - careful：write/delete/execute 三面默认 allow→ask；规则原样。
 * - full：四面默认与规则的 ask→allow；deny 一律原样（硬底）。
 */
export function applyMode(policy: AgentPolicy, mode: PermissionMode): AgentPolicy {
    if (mode === "autonomous") return policy;
    if (mode === "careful") {
        // 只收紧写/删/执行三面的默认值；读面与全部规则原样（别名）
        const surfaces = { ...policy.surfaces };
        for (const name of CAREFUL_SURFACES) {
            surfaces[name] = tightenDefault(surfaces[name]);
        }
        return { version: 1, surfaces };
    }
    // full：四面默认与 ask 规则全放开，deny 原样
    const surfaces = {} as Record<PermissionSurface, SurfacePolicy>;
    for (const name of Object.keys(policy.surfaces) as PermissionSurface[]) {
        surfaces[name] = loosenSurface(policy.surfaces[name]);
    }
    return { version: 1, surfaces };
}
