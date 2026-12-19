/**
 * permission-gate 策略面（Task 1）：类型 + 默认策略 + 两份 durable doc +
 * glob 匹配 + 消毒。
 *
 * 数据归属（设计 §3 拍板）：扩展自管 doc，不碰 agent 配置。
 * - `permission-gate.policy`：session 级单例（每 agent SQLite 库一份，
 *   scheduler.tasks 同款先例）；per-agent 四面三态 + 有序规则。
 * - `permission-gate.approvals`：conversation 级 latest + fork:"initial"
 *   （tasklist.state.session 同款：锚定会话根，独立 fork 不继承批准）。
 *
 * glob 语义（含含匹配）：`*` → 跨一切字符（含路径分隔符），其余按字面转义；
 * 匹配**不锚定**——预填 `sudo *` / `rm -rf *` 才能覆盖 `sudo rm -rf x` 这类
 * 带前缀的真实命令；大小写不敏感、`\` 与 `/` 等价（Windows 环境）。
 */
import { defineDoc } from "@earendil-works/pi-durable";

// ─── 类型 ──────────────────────────────────────────────

export type PermissionAction = "allow" | "ask" | "deny";
export type PermissionSurface = "read" | "write" | "delete" | "execute";

export type PermissionRule = {
    /** glob 模式：`*` 跨一切字符；匹配命令文本或文件路径（含含、大小写不敏感）。 */
    pattern: string;
    action: PermissionAction;
};

export type SurfacePolicy = {
    /** 无规则命中时的面默认动作。 */
    default: PermissionAction;
    /** 有序规则，最后一个命中者胜（先广后细叠加例外）。 */
    rules: PermissionRule[];
};

export type AgentPolicy = {
    version: 1;
    surfaces: Record<PermissionSurface, SurfacePolicy>;
};

// ─── 标签（面板/表单/拒绝文案共用单一源）──────────────────

export const SURFACES: readonly PermissionSurface[] = ["read", "write", "delete", "execute"];

export const SURFACE_LABELS: Record<PermissionSurface, string> = {
    read: "读",
    write: "写",
    delete: "删",
    execute: "执行",
};

export const ACTION_LABELS: Record<PermissionAction, string> = {
    allow: "允许",
    ask: "询问",
    deny: "拒绝",
};

// ─── 默认策略（2026-10-20 拍板：全放行 + 删面仅预填 sudo 一条）───

export const DEFAULT_POLICY: AgentPolicy = {
    version: 1,
    surfaces: {
        read: { default: "allow", rules: [] },
        write: { default: "allow", rules: [] },
        // 预填仅 1 条：sudo 提权类一律过目；递归删等其余危险形态不在默认拦截面，
        // 可在面板自配（表单可见可改，升级不丢已保存配置）
        delete: {
            default: "allow",
            rules: [{ pattern: "sudo *", action: "ask" }],
        },
        execute: { default: "allow", rules: [] },
    },
};

// ─── 两份 durable doc ─────────────────────────────────

/** 每 agent 一份策略（session 级单例）。 */
export const PermissionPolicy = defineDoc<AgentPolicy>({
    kind: "permission-gate.policy",
    version: 1,
    scope: "session",
    initial: () => DEFAULT_POLICY,
    // 上游 1.4.0 起 checkpointWhen 必填：策略编辑低频重写，() => false = 永存 delta
    //（1.3.0 缺省行为等价；规则集整体重写量级，无需基线）。
    checkpointWhen: () => false,
});

/** 每会话一份批准记忆（锚定会话根；fork:"initial"——独立 fork 不继承批准）。 */
export const SessionApprovals = defineDoc<{ approvals: string[] }>({
    kind: "permission-gate.approvals",
    version: 1,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({ approvals: [] }),
    // 上游 1.4.0 起 checkpointWhen 必填：逐条追加的批准记忆，每 64 个 delta 写一次
    // 完整基线，链长有界（上游 codemode store 同款策略）。
    checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 64,
});

// ─── 归一化与 glob 匹配 ────────────────────────────────

/** 主体归一化（匹配前/批准键）：小写 + `\`→`/` + 去尾斜杠。 */
export function normalizeSubject(subject: string): string {
    let out = subject.toLowerCase().replaceAll("\\", "/");
    while (out.length > 1 && out.endsWith("/")) out = out.slice(0, -1);
    return out;
}

/** 线性 O(N) 子序列字面段推进匹配（`*` 跨一切字符，不锚定、大小写不敏感，免疫 ReDoS）。 */
export function ruleMatches(rule: PermissionRule, subject: string): boolean {
    const normalizedSubject = normalizeSubject(subject);
    const segments = normalizeSubject(rule.pattern).split("*").filter(Boolean);
    let cursor = 0;
    for (const segment of segments) {
        const idx = normalizedSubject.indexOf(segment, cursor);
        if (idx === -1) return false;
        cursor = idx + segment.length;
    }
    return true;
}

/**
 * 会话批准记忆键 = 规则身份（设计 §5.1）：命中规则时 `surface:pattern`，
 * 走面默认值时 `surface:归一化主体`。同键再次出现即静默放行。
 */
export function approvalKeyFor(
    surface: PermissionSurface,
    matchedRule: PermissionRule | undefined,
    subject: string,
): string {
    return matchedRule
        ? `${surface}:${matchedRule.pattern.toLowerCase()}`
        : `${surface}:${normalizeSubject(subject)}`;
}

// ─── 消毒 ──────────────────────────────────────────────

export function isPermissionAction(value: unknown): value is PermissionAction {
    return value === "allow" || value === "ask" || value === "deny";
}

/** 规则数上限（save 与消毒同限，防「保存成功但读回被截断」）。 */
export const MAX_RULES_PER_SURFACE = 100;

function sanitizeRules(raw: unknown): PermissionRule[] {
    if (!Array.isArray(raw)) return [];
    const out: PermissionRule[] = [];
    for (const item of raw) {
        if (!item || typeof item !== "object") continue;
        const rule = item as { pattern?: unknown; action?: unknown };
        if (typeof rule.pattern !== "string" || rule.pattern.length === 0) continue;
        if (!isPermissionAction(rule.action)) continue;
        out.push({ pattern: rule.pattern, action: rule.action });
        if (out.length >= MAX_RULES_PER_SURFACE) break;
    }
    return out;
}

/**
 * 消毒：doc 手改/损坏/缺面时以 DEFAULT_POLICY 深拷贝为基线（保留 sudo * 等预填规则），
 * 对存在但非法的 cfg.default 保守回退 "ask"（绝不 fail-open 静默放行）。
 * 返回深拷贝，调用方可安全变异。
 */
export function sanitizePolicy(raw: unknown): AgentPolicy {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return structuredClone(DEFAULT_POLICY);
    }
    const surfaces = (raw as { surfaces?: unknown }).surfaces;
    const source = surfaces && typeof surfaces === "object" && !Array.isArray(surfaces)
        ? surfaces as Record<string, unknown>
        : {};
    const out: AgentPolicy = structuredClone(DEFAULT_POLICY);
    for (const surface of SURFACES) {
        const entry = source[surface];
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
        const cfg = entry as { default?: unknown; rules?: unknown };
        out.surfaces[surface] = {
            default: isPermissionAction(cfg.default) ? cfg.default : "ask",
            rules: sanitizeRules(cfg.rules),
        };
    }
    return out;
}
