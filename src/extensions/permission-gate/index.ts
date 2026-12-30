/**
 * 权限门禁扩展 (Permission Gate Extension)
 *
 * 四面（读/写/删/执行）三态（deny > ask > allow）的 per-agent 策略门禁 +
 * 扩展自有审批消息块。
 */

import { statSync } from "node:fs";
import { join } from "node:path";
import { ToolTask, defineExtension, hook, type ConversationId, type Extension } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import {
    decodeSessionId,
    definePlugin,
    encodeSessionId,
    type ExtensionActivation,
    type ExtensionCommandDeclaration,
    type ExtensionContext,
} from "@seedagent/sdk";
import { classifyToolCall, consultedEntries } from "./classify.js";
import { decide } from "./decide.js";
import { DEFAULT_POLICY, PermissionPolicy, SessionApprovals, sanitizePolicy } from "./policy.js";
import { PERMISSION_MODES, PermissionModeDoc, applyMode, type PermissionMode } from "./mode.js";
import { buildRuleText, PERMISSION_BLOCK_ENTRY, PERMISSION_BLOCK_KIND, renderPermissionPanel } from "./render.js";
import { awaitPermissionDecision, cancelPermissionRequest, cleanupPermissionSession, configurePermissionPending, disposePermissionPending, permissionStatus } from "./pending.js";
import {
    applySessionPermissionMode,
    configurePermissionServerRoutes,
    createPermissionModeRoutes,
    createPermissionRequestRoutes,
    readSessionPermissionMode,
} from "./server-routes.js";
import { createPermissionGateSettingsRoutes } from "./settings-routes.js";

const PERMISSION_GATE_BASE_PATH = "/api/extensions/permission-gate";

let configuredCtx: ExtensionContext | undefined;

function permissionViewAvailable(ctx: ExtensionContext, sessionId: string): boolean {
    const ref = decodeSessionId(sessionId);
    if (!ref || ctx.agents.isExtensionDisabled(ctx.id) || ctx.agents.isExtensionDisabled(ctx.id, ref.agentId)) return false;
    const view = ctx.agents.getExtensionCatalogGlobal().find(item => item.id === ctx.id)?.views
        .find(item => item.slot === "message-block" && item.mode === "bundle"
            && item.entry === PERMISSION_BLOCK_ENTRY && item.match?.customTypes?.includes(PERMISSION_BLOCK_KIND));
    try { return Boolean(view && statSync(join(ctx.paths.extDir, PERMISSION_BLOCK_ENTRY)).isFile()); }
    catch { return false; }
}

const MODE_LABELS: Record<PermissionMode, string> = {
    careful: "变更前确认",
    autonomous: "自主模式",
    full: "完全访问",
};

export const commands: ExtensionCommandDeclaration[] = [
    {
        name: "permission",
        description: "查看或切换当前会话的权限模式（用法: /permission [careful|autonomous|full]）",
        handler: async (sessionId, args) => {
            const raw = args.trim().toLowerCase();
            try {
                if (!raw) {
                    const read = await readSessionPermissionMode(sessionId);
                    if (typeof read !== "object") {
                        return { handled: true, error: "会话不存在或代理不可用", statusCode: 404 };
                    }
                    const lines = [
                        `当前权限模式: ${MODE_LABELS[read.mode]}（${read.mode}）`,
                        ``,
                        `可用模式:`,
                        `  careful      变更前确认（写/删/执行默认先询问）`,
                        `  autonomous   自主模式（按 agent 基线策略，默认档）`,
                        `  full         完全访问（放开询问；显式拒绝仍是硬底）`,
                        ``,
                        `用法: /permission <careful|autonomous|full>`,
                    ];
                    return { handled: true, message: lines.join("\n"), data: { mode: read.mode } };
                }

                const requested = PERMISSION_MODES.find(m => m === raw);
                if (!requested) {
                    return {
                        handled: true,
                        error: `无效的权限模式: ${raw}（可用: careful / autonomous / full）`,
                        statusCode: 400,
                    };
                }
                const result = await applySessionPermissionMode(sessionId, requested);
                if (result === "invalid") return { handled: true, error: "会话 ID 无效", statusCode: 400 };
                if (result === "no-session" || result === "no-agent") {
                    return { handled: true, error: "会话不存在或代理不可用", statusCode: 404 };
                }
                return {
                    handled: true,
                    message: `权限模式已切换: ${MODE_LABELS[requested]}（${requested}）`,
                    data: { mode: requested },
                };
            } catch (error) {
                const note = error instanceof Error ? error.message : String(error);
                return { handled: true, error: `权限模式命令失败: ${note}`, statusCode: 500 };
            }
        },
    },
];

export const extension: Extension = defineExtension({
    name: "permission-gate",
    hooks: [
        hook(ToolTask, {
            beforeTool: async (call, api, context: Context) => {
                const classification = classifyToolCall(call.name, call.arguments as Record<string, unknown>);
                if (!classification) return undefined;

                const warn = (msg: string) => (configuredCtx?.log.warn ?? console.warn)(msg);
                if (!configuredCtx) {
                    warn("权限门禁：扩展未初始化");
                    return { block: "权限检查失败：扩展未初始化。" };
                }

                const [policyRes, rootRes] = await Promise.allSettled([
                    api.snapshot(PermissionPolicy, context),
                    configuredCtx.sessions.resolveSessionScopeId(api, api.conversationId, context),
                ]);
                if (policyRes.status === "rejected") {
                    warn(`权限门禁：策略文档读取失败：${policyRes.reason}`);
                    return { block: "权限检查失败：策略文档读取失败。" };
                }
                const policy = policyRes.value ? sanitizePolicy(policyRes.value) : DEFAULT_POLICY;

                if (rootRes.status === "rejected") {
                    warn(`权限门禁：会话归属解析失败：${rootRes.reason}`);
                    return { block: "权限检查失败：会话归属解析失败。" };
                }
                const rootId: ConversationId = rootRes.value;

                const [approvalsRes, modeRes] = await Promise.allSettled([
                    api.snapshot(SessionApprovals, rootId, context),
                    api.snapshot(PermissionModeDoc, rootId, context),
                ]);
                if (modeRes.status === "rejected") {
                    warn(`权限门禁：会话模式读取失败：${modeRes.reason}`);
                    return { block: "权限检查失败：会话模式读取失败。" };
                }
                if (approvalsRes.status === "rejected") {
                    warn(`权限门禁：批准记忆读取失败，按无记忆处理：${approvalsRes.reason}`);
                }
                const approvalsDoc = approvalsRes.status === "fulfilled" ? approvalsRes.value : undefined;
                const modeDoc = modeRes.value;
                const approvals = new Set<string>(approvalsDoc?.approvals ?? []);
                const mode: PermissionMode =
                    modeDoc?.mode === "careful" || modeDoc?.mode === "full" ? modeDoc.mode : "autonomous";

                const decision = decide(applyMode(policy, mode), approvals, consultedEntries(classification), classification.opaque);

                if (decision.action === "allow") return undefined;

                if (decision.action === "deny") {
                    const rules = decision.denyVerdicts.map(v => buildRuleText(v.matchedRule, "deny")).join("、");
                    return { block: `权限门禁已拒绝：${classification.subject}。命中策略：${rules}。` };
                }

                let sessionId: string | undefined;
                try {
                    const owner = await configuredCtx.sessions.readAgentId(api, context);
                    sessionId = owner ? encodeSessionId(owner, rootId) : undefined;
                } catch (error) {
                    warn(`权限门禁：会话身份链路失败：${error}`);
                }
                const ref = sessionId ? decodeSessionId(sessionId) : undefined;
                if (!ref) {
                    warn("权限门禁：会话身份不可得，无法渲染审批面板");
                    return { block: "权限检查失败：会话身份不可得。" };
                }

                if (context.abortSignal?.aborted) {
                    return { block: "会话已中止，操作未执行。" };
                }

                const asks = decision.askVerdicts.map(v => ({
                    surface: v.surface,
                    ruleText: buildRuleText(v.matchedRule, "ask"),
                    matchedRule: v.matchedRule,
                }));
                const requestId = crypto.randomUUID();
                const result = awaitPermissionDecision(
                    requestId, sessionId!,
                    {
                        agentId: ref.agentId,
                        rootConversationId: ref.conversationId as ConversationId,
                        keys: decision.askVerdicts.map(v => v.approvalKey),
                    },
                    context.abortSignal,
                );
                if (!permissionStatus(sessionId!, requestId).pending) {
                    return { block: "权限审批面板不可用，操作未执行。" };
                }
                try {
                    await configuredCtx.sessions.postCustomEntry(
                        ref.agentId,
                        api.conversationId,
                        PERMISSION_BLOCK_KIND,
                        renderPermissionPanel({ tool: call.name, subject: classification.subject, asks, opaque: classification.opaque }, requestId, sessionId!),
                    );
                } catch (error) {
                    cancelPermissionRequest(sessionId!, requestId);
                    warn(`权限闸门面板发布失败：${error}`);
                    return { block: "权限审批面板发布失败，操作未执行。" };
                }
                const outcome = await result;
                if (outcome.kind === "allow-once" || outcome.kind === "allow-session") return undefined;
                if (outcome.kind === "session-deleted") return { block: "会话已删除，操作未执行。" };
                if (outcome.kind === "aborted") return { block: "会话已中止，操作未执行。" };
                return { block: outcome.note ? `用户拒绝执行该操作，附言：${outcome.note}` : "用户拒绝执行该操作。" };
            },
        }),
    ],
});

export const activate = definePlugin((ctx: ExtensionContext): ExtensionActivation => {
    configuredCtx = ctx;
    configurePermissionServerRoutes(ctx.sessions);
    configurePermissionPending(ctx, sessionId => permissionViewAvailable(ctx, sessionId));
    ctx.onDispose(disposePermissionPending);

    return {
        extension,
        commands,
        contributions: {
            displayableKinds: [PERMISSION_BLOCK_KIND],
            eventNames: ["ext.permission_state"],
        },
        hooks: {
            "session.delete": ({ sessionId }) => cleanupPermissionSession(sessionId),
            "chat.prompt.body": async ({ sessionId, body }) => {
                const mode = body?.permissionMode;
                if (typeof mode !== "string" || mode.length === 0) return;
                const result = await applySessionPermissionMode(sessionId, mode);
                if (result !== "ok") {
                    ctx.log.warn(`permission-gate：忽略随消息的 permissionMode 覆盖（${result}）：${mode}`);
                }
            },
        },
        server: {
            mountRoutes: (app, basePath) => {
                app.route(
                    basePath,
                    createPermissionGateSettingsRoutes({
                        agents: ctx.agents,
                        sessions: ctx.sessions,
                        log: ctx.log,
                    }),
                );
                app.route(basePath, createPermissionModeRoutes());
                app.route(basePath, createPermissionRequestRoutes());
            },
            resolveScopeTargets: (c) => {
                const relPath = c.req.path.startsWith(PERMISSION_GATE_BASE_PATH)
                    ? c.req.path.slice(PERMISSION_GATE_BASE_PATH.length)
                    : c.req.path;
                const match = /^\/([^/]+)\/mode$/.exec(relPath);
                return match?.[1] ? { sessionIds: [decodeURIComponent(match[1])] } : {};
            },
        },
    };
});
