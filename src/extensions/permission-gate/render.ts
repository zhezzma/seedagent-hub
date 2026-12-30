import type { PermissionAction, PermissionRule, PermissionSurface } from "./policy.js";
import type { OpaquePermissionScope } from "./classify.js";
import { ACTION_LABELS, SURFACE_LABELS } from "./policy.js";

export interface PermissionAskView {
    surface: PermissionSurface;
    /** 例："rm -rf * → 询问"（matchedRule）或 "默认策略 → 询问"。 */
    ruleText: string;
    /** 命中的规则（决定批准记忆粒度：有规则按规则记，无规则按目标记）。 */
    matchedRule?: PermissionRule;
}

export interface PermissionPanelData {
    /** "bash" | "read" | "write" | "edit" */
    tool: string;
    /** 命令文本或路径。 */
    subject: string;
    asks: PermissionAskView[];
    opaque?: OpaquePermissionScope;
}

export const RESULT_ALLOWED_ONCE = "✅ 已允许（仅这一次）";
export const RESULT_ALLOWED_SESSION = "✅ 已允许（本会话内同规则/同目标不再询问）";
export const RESULT_DENIED = "❌ 已拒绝";
export const RESULT_STALE = "⚠️ 该请求已失效";

/** 面板规则行文案：命中规则展示规则自身；走默认展示传入动作。 */
export function buildRuleText(matchedRule: PermissionRule | undefined, action: PermissionAction): string {
    return matchedRule
        ? `${matchedRule.pattern} → ${ACTION_LABELS[matchedRule.action]}`
        : `默认策略 → ${ACTION_LABELS[action]}`;
}

/** 「本会话总是允许」副标题按本次询问的记忆粒度生成：
 *  命中规则 → 按规则记（同规则覆盖的所有命令都放行）；
 *  走面默认（如 careful 模式）→ 按目标记（只这个文件/命令，其他仍会问）。
 *  静态的「相同操作不再询问」会被误读成整类操作都放行。 */
function sessionAllowDesc(asks: PermissionAskView[], opaque?: OpaquePermissionScope): string {
    if (opaque) {
        const descriptions: Record<OpaquePermissionScope, string> = {
            "terminal-shell": "本会话放行任意终端 shell 能力（创建/输入）的本次询问面；拒绝规则仍生效",
            "terminal-output": "本会话放行终端输出读取；拒绝规则仍生效",
            "agent-delegate": "本会话放行跨智能体委派能力（任意目标）的本次询问面；拒绝规则仍生效",
            "agent-result": "本会话放行委派结果读取；拒绝规则仍生效",
            "agent-history": "本会话放行已授权目标的跨智能体历史读取；各目标授权和拒绝规则仍生效",
            "capability-docs": "本会话放行当前可见能力文档读取；拒绝规则仍生效",
        };
        return descriptions[opaque];
    }
    const fromRule = asks.filter(ask => ask.matchedRule).length;
    if (fromRule === asks.length) return "命中相同规则时不再询问";
    if (fromRule === 0) return "完全相同的文件/命令不再询问，其他仍会询问";
    return "相同的规则或文件/命令不再询问";
}

export const PERMISSION_BLOCK_KIND = "permission-gate:request";
export const PERMISSION_BLOCK_ENTRY = "./ui/permission-panel.mjs";

/** Only display data, not approval keys or a model-defined component tree. */
export function renderPermissionPanel(data: PermissionPanelData, requestId: string, sessionId: string) {
    return {
        requestId,
        sessionId,
        interaction: { id: requestId, kind: "approval", label: `${data.tool} · ${data.subject.slice(0, 96)}` },
        tool: data.tool,
        subject: data.subject,
        surfaces: data.asks.map(ask => SURFACE_LABELS[ask.surface]),
        rules: data.asks.map(ask => ask.ruleText),
        sessionAllowDescription: sessionAllowDesc(data.asks, data.opaque),
    };
}