/**
 * permission-gate 设置 REST 路由（替换原 A2UI settings-form.ts）：
 * 每 agent 独立的四面三态策略编辑。
 *
 * 严格无状态实现：不在进程级单例闭包中持有 failedAgents / loadedPolicies 等可变状态，
 * 杜绝多标签页/并发请求交叉 GET/PUT 时产生状态串台、绕过只读防护或误拒合法保存。
 */
import { Hono, type Context } from "hono";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
    fail,
    reply,
    type ExtensionAgentsDomain,
    type ExtensionLogger,
    type ExtensionSessionsDomain,
} from "@seedagent/sdk";
import { parseJsonBody } from "../../shared/model-selection.js";
import {
    MAX_RULES_PER_SURFACE,
    PermissionPolicy,
    SURFACES,
    SURFACE_LABELS,
    isPermissionAction,
    sanitizePolicy,
    type AgentPolicy,
    type PermissionAction,
    type PermissionRule,
    type PermissionSurface,
} from "./policy.js";

const CTX = BACKGROUND_CONTEXT;

/** agentId 安全校验：排除含路径分隔符与原型成员名的 id。 */
function agentIdSafe(id: string): boolean {
    return (
        !!id &&
        !id.includes("/") &&
        !id.includes("~") &&
        id !== "__proto__" &&
        id !== "constructor" &&
        id !== "prototype"
    );
}

function rulesToText(rules: PermissionRule[]): string {
    return rules.map((r) => `${r.pattern} => ${r.action}`).join("\n");
}

/** `a => b => allow` 以最后一个 => 分割（贪婪 pattern 不炸）。 */
const RULE_LINE = /^(.*)=>\s*(allow|ask|deny)\s*$/;

function parseRules(text: string): { ok: true; rules: PermissionRule[] } | { ok: false; message: string } {
    const rules: PermissionRule[] = [];
    for (const rawLine of text.split("\n")) {
        const line = rawLine.trim();
        if (!line) continue;
        const match = RULE_LINE.exec(line);
        const pattern = match?.[1]?.trim() ?? "";
        if (!match || !pattern) {
            return { ok: false, message: `规则格式错误（每行：pattern => allow|ask|deny）：${rawLine}` };
        }
        rules.push({ pattern, action: match[2] as PermissionAction });
    }
    return { ok: true, rules };
}

/** 两个规范化 AgentPolicy 深度相等比较（逐面比对 default 与 rules，不依赖对象键序）。 */
function policiesEqual(a: AgentPolicy, b: AgentPolicy): boolean {
    if (a.version !== b.version) return false;
    for (const surface of SURFACES) {
        const sa = a.surfaces[surface];
        const sb = b.surfaces[surface];
        if (sa.default !== sb.default) return false;
        if (sa.rules.length !== sb.rules.length) return false;
        for (let i = 0; i < sa.rules.length; i += 1) {
            if (sa.rules[i]!.pattern !== sb.rules[i]!.pattern || sa.rules[i]!.action !== sb.rules[i]!.action) {
                return false;
            }
        }
    }
    return true;
}

export interface PermissionSurfaceView {
    default: PermissionAction;
    rules: string;
}

export interface AgentPolicyEntry {
    agentId: string;
    policy: Record<PermissionSurface, PermissionSurfaceView> | null;
    error?: string;
}

export interface PermissionGateSettingsPayload {
    agents: AgentPolicyEntry[];
    maxRulesPerSurface: number;
}

export function createPermissionGateSettingsRoutes(deps?: {
    agents?: Pick<ExtensionAgentsDomain, "list">;
    sessions?: Pick<ExtensionSessionsDomain, "withAgentDocs">;
    log?: Pick<ExtensionLogger, "warn">;
}): Hono {
    const app = new Hono();
    const listAgents = () => deps?.agents?.list() ?? [];
    const withAgentDocs = deps?.sessions
        ? <T>(agentId: string, job: (harness: any) => Promise<T>) => deps.sessions!.withAgentDocs(agentId, job)
        : async <T>() => undefined as T | undefined;
    const warn = (msg: string) => (deps?.log?.warn ?? console.warn)(msg);

    async function buildSettingsPayload(): Promise<PermissionGateSettingsPayload> {
        const agentIds = listAgents().filter(agentIdSafe);
        const agents: AgentPolicyEntry[] = [];

        for (const agentId of agentIds) {
            try {
                const raw = await withAgentDocs(agentId, async (harness) => harness.snapshot(PermissionPolicy, CTX));
                const policy = sanitizePolicy(raw ?? undefined);
                agents.push({
                    agentId,
                    policy: Object.fromEntries(
                        SURFACES.map((surface) => [
                            surface,
                            {
                                default: policy.surfaces[surface].default,
                                rules: rulesToText(policy.surfaces[surface].rules),
                            },
                        ]),
                    ) as Record<PermissionSurface, PermissionSurfaceView>,
                });
            } catch (error) {
                const loadError = error instanceof Error ? error.message : String(error);
                warn(`权限门禁设置：读取 agent "${agentId}" 策略失败，已锁定只读防止覆写：${loadError}`);
                // 读取失败时不回填 DEFAULT_POLICY，仅返回只读错误标记
                agents.push({
                    agentId,
                    policy: null,
                    error: `读取 ${agentId} 的权限策略失败（${loadError}）。为防止覆毁既有规则，该 Agent 当前不可编辑，请修复后刷新重试。`,
                });
            }
        }

        return {
            agents,
            maxRulesPerSurface: MAX_RULES_PER_SURFACE,
        };
    }

    app.get("/settings", async (c: Context) => {
        return reply(c, await buildSettingsPayload());
    });

    app.put("/settings", async (c: Context) => {
        const parsedBody = await parseJsonBody(c);
        if (!parsedBody.ok) return parsedBody.response;

        const rawPolicies = parsedBody.body.policies;
        if (!rawPolicies || typeof rawPolicies !== "object" || Array.isArray(rawPolicies)) {
            return fail(c, "policies 必须是对象", 400);
        }

        const known = new Set(listAgents().filter(agentIdSafe));
        const validated: Array<{ agentId: string; policy: AgentPolicy }> = [];

        // 第一阶段：完整校验所有已提交 Agent 的 4 个 surface（缺面/非法动作/非法规则/超限均零落盘拒收）
        for (const [agentId, value] of Object.entries(rawPolicies as Record<string, unknown>)) {
            if (!known.has(agentId)) continue;
            if (!value || typeof value !== "object" || Array.isArray(value)) {
                return fail(c, `${agentId} 的策略配置必须是对象`, 400);
            }

            const surfaces: Partial<Record<PermissionSurface, { default: PermissionAction; rules: PermissionRule[] }>> = {};
            for (const surface of SURFACES) {
                const surfaceRaw = (value as Record<string, unknown>)[surface];
                if (!surfaceRaw || typeof surfaceRaw !== "object" || Array.isArray(surfaceRaw)) {
                    return fail(c, `${agentId} 缺少${SURFACE_LABELS[surface]}策略配置，已拒绝覆写`, 400);
                }
                const defaultRaw = (surfaceRaw as Record<string, unknown>).default;
                if (!isPermissionAction(defaultRaw)) {
                    return fail(c, `${agentId} 的${SURFACE_LABELS[surface]}默认动作无效`, 400);
                }
                const rulesText = (surfaceRaw as Record<string, unknown>).rules;
                if (typeof rulesText !== "string") {
                    return fail(c, `${agentId} 的${SURFACE_LABELS[surface]}规则必须是字符串`, 400);
                }
                const parsedRules = parseRules(rulesText);
                if (!parsedRules.ok) return fail(c, parsedRules.message, 400);
                if (parsedRules.rules.length > MAX_RULES_PER_SURFACE) {
                    return fail(c, `${agentId} 的${SURFACE_LABELS[surface]}规则超过 ${MAX_RULES_PER_SURFACE} 条上限`, 400);
                }
                surfaces[surface] = { default: defaultRaw, rules: parsedRules.rules };
            }

            validated.push({
                agentId,
                policy: {
                    version: 1,
                    surfaces: {
                        read: surfaces.read!,
                        write: surfaces.write!,
                        delete: surfaces.delete!,
                        execute: surfaces.execute!,
                    },
                },
            });
        }

        // 第二阶段：当场实时读取每个提交 Agent 的当前盘面策略快照，再决定拒绝 / 跳过 / 落盘
        const toWrite: Array<{ agentId: string; policy: AgentPolicy }> = [];
        for (const { agentId, policy } of validated) {
            let current: AgentPolicy;
            try {
                const raw = await withAgentDocs(agentId, async (harness) => harness.snapshot(PermissionPolicy, CTX));
                current = sanitizePolicy(raw ?? undefined);
            } catch (error) {
                const reason = error instanceof Error ? error.message : String(error);
                return fail(
                    c,
                    `Agent "${agentId}" 策略读取失败，已拒绝覆写以防清空既有规则（${reason}），请刷新后重试`,
                    409,
                );
            }
            // 与当前盘面策略深度一致时跳过写盘，避免无谓写盘与多标签页互相覆盖回滚
            if (policiesEqual(current, policy)) continue;
            toWrite.push({ agentId, policy });
        }

        try {
            for (const { agentId, policy } of toWrite) {
                await withAgentDocs(agentId, async (harness) => {
                    await harness.commit(async (tx: any) => {
                        const doc = await tx.doc(PermissionPolicy);
                        Object.assign(doc, policy);
                    }, CTX);
                });
            }
        } catch (error) {
            return fail(c, `保存失败：${error}`, 500);
        }

        const refreshed = await buildSettingsPayload();
        return reply(c, {
            ...refreshed,
            updated: toWrite.map((entry) => entry.agentId),
        });
    });

    return app;
}
