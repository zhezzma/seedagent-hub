/**
 * permission-gate 裁决管线（Task 3）：纯函数。
 *
 * 三态语义（设计 §5.3）：deny > ask > allow；规则有序 last-match-wins；
 * 会话批准只把 ask 升级为 allow（不赦免 deny）；多面取最严。
 */
import type { AgentPolicy, PermissionAction, PermissionRule, PermissionSurface, SurfacePolicy } from "./policy.js";
import { approvalKeyFor, ruleMatches } from "./policy.js";
import type { OpaquePermissionScope } from "./classify.js";

export interface ConsultedEntry {
    surface: PermissionSurface;
    subject: string;
}

export interface SurfaceVerdict {
    surface: PermissionSurface;
    /** 已应用会话批准升级后的最终面裁决。 */
    action: PermissionAction;
    /** 决定该面的规则（last-match-wins）；走默认时缺省。 */
    matchedRule?: PermissionRule;
    /** approvalKeyFor 的结果。 */
    approvalKey: string;
    /** ask 被会话批准升为 allow 时置 true。 */
    approvedBySession?: boolean;
}

export interface PolicyDecision {
    /** 全部 verdicts 最严者。 */
    action: PermissionAction;
    verdicts: SurfaceVerdict[];
    /** action === "ask" 子集（面板展示 + 批准键来源）。 */
    askVerdicts: SurfaceVerdict[];
    /** 拒绝文案来源。 */
    denyVerdicts: SurfaceVerdict[];
}

const SEVERITY: Record<PermissionAction, number> = { allow: 0, ask: 1, deny: 2 };

/** 规则有序遍历、最后一个命中者胜；无命中 → default。 */
export function evaluateSurface(
    policy: SurfacePolicy,
    subject: string,
): { action: PermissionAction; matchedRule?: PermissionRule } {
    let matched: PermissionRule | undefined;
    for (const rule of policy.rules) {
        if (ruleMatches(rule, subject)) matched = rule;
    }
    if (matched) return { action: matched.action, matchedRule: matched };
    return { action: policy.default };
}

/** An opaque capability cannot prove which path or command will be used. No specific rule can
 * prove it safe: conservatively combine the surface default and all restrictions. */
function evaluateOpaqueSurface(policy: SurfacePolicy): { action: PermissionAction; matchedRule?: PermissionRule } {
    const denied = policy.rules.find(rule => rule.action === "deny");
    if (denied) return { action: "deny", matchedRule: denied };
    if (policy.default === "deny") return { action: "deny" };
    const asked = policy.rules.find(rule => rule.action === "ask");
    if (asked) return { action: "ask", matchedRule: asked };
    return { action: policy.default };
}

/**
 * 逐 entry 评估（同面多 entry 取最严 verdict 为代表）；ask 且会话批准命中 →
 * 升级 allow；聚合最严。空 consulted（不该发生）→ allow。
 */
export function decide(
    policy: AgentPolicy,
    approvals: ReadonlySet<string>,
    consulted: ConsultedEntry[],
    opaque?: OpaquePermissionScope,
): PolicyDecision {
    const bySurface = new Map<PermissionSurface, SurfaceVerdict>();
    for (const entry of consulted) {
        const { action, matchedRule } = opaque
            ? evaluateOpaqueSurface(policy.surfaces[entry.surface])
            : evaluateSurface(policy.surfaces[entry.surface], entry.subject);
        // Normal command/path approvals cannot authorize opaque capabilities. Each scope keeps
        // independent approvals: output is not input, and terminal permission is not Agent delegation.
        const approvalKey = opaque ? `opaque:${opaque}:${entry.surface}` : approvalKeyFor(entry.surface, matchedRule, entry.subject);
        let verdict: SurfaceVerdict = { surface: entry.surface, action, matchedRule, approvalKey };
        if (action === "ask" && approvals.has(approvalKey)) {
            verdict = { ...verdict, action: "allow", approvedBySession: true };
        }
        const existing = bySurface.get(entry.surface);
        if (!existing || SEVERITY[verdict.action] > SEVERITY[existing.action]) {
            bySurface.set(entry.surface, verdict);
        }
    }
    const verdicts = [...bySurface.values()];
    let action: PermissionAction = "allow";
    for (const v of verdicts) {
        if (SEVERITY[v.action] > SEVERITY[action]) action = v.action;
    }
    return {
        action,
        verdicts,
        askVerdicts: verdicts.filter(v => v.action === "ask"),
        denyVerdicts: verdicts.filter(v => v.action === "deny"),
    };
}
