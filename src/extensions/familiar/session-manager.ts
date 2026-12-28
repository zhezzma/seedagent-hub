/** Dedicated Familiar session lifecycle; profile, memory, activities and files remain in extension data. */
import type { Message } from "@earendil-works/pi-ai";
import type { ConversationId } from "@earendil-works/pi-durable";
import { decodeSessionId, encodeSessionId, type ExtensionContext } from "@seedagent/sdk";
import { listAuthorizedModelGroups } from "../../shared/model-selection.js";
import { countActivities, readActivitiesStateSync, sortActivities } from "./activity-store.js";
import { canSetInitialFamiliarName, readFamiliarConfig, writeFamiliarConfig } from "./config.js";
import { readFamiliarDocument } from "./document-store.js";
import { dedicatedAgentExists, getFamiliarContext } from "./ctx.js";
import { readFileLedgerSync } from "./file-store.js";
import { cancelFamiliarSessionWakeTasks, pauseFamiliarWakesForAgent, reconcileFamiliarWakes } from "./wake.js";
import { pauseEventSourcesForAgent } from "./event-inbox.js";
import { buildFamiliarActivityPromptBlock, buildFamiliarCuratedPromptBlock, buildFamiliarMemoryPromptBlock, readMemoryOverview } from "./memory-store.js";
import {
    FAMILIAR_ORIGIN_KEY,
    FAMILIAR_AGENT_ID,
    FAMILIAR_EXTENSION_ID,
    hasFamiliarOrigin,
    FAMILIAR_STATE_EVENT,
    type FamiliarActivity,
    type FamiliarCapabilitiesSummary,
    type FamiliarConfig,
    type FamiliarFileItem,
    type FamiliarStatePayload,
} from "./types.js";

/** 串行化会话创建/换绑操作，避免并发点击导致建出两条重复隐藏会话。 */
let sessionOpChain: Promise<unknown> = Promise.resolve();

function serializeSessionOp<T>(fn: () => Promise<T>): Promise<T> {
    const next = sessionOpChain.catch(() => undefined).then(fn);
    sessionOpChain = next.catch(() => undefined);
    return next;
}

async function ensureDedicatedAgent(selection: string | undefined, needsModel: boolean, ctx: ExtensionContext): Promise<void> {
    if (ctx.agents.has(FAMILIAR_AGENT_ID) && !dedicatedAgentExists(ctx)) throw new Error("Familiar Agent ID is already in use by another Agent");
    let model: { defaultProvider: string; defaultModel: string } | undefined;
    if (selection !== undefined) {
        const groups = await listAuthorizedModelGroups(ctx.models, { type: "chat" });
        model = groups.flatMap(group => group.models.map(item => ({ defaultProvider: group.provider, defaultModel: item.id })))
            .find(item => selection === `${item.defaultProvider}/${item.defaultModel}`);
        if (!model) throw new Error("Select an authorized chat model");
    }
    if (needsModel && !model) throw new Error("Select a chat model before starting Familiar");
    if (!ctx.agents.has(FAMILIAR_AGENT_ID)) {
        await ctx.agents.create(FAMILIAR_AGENT_ID, { name: "陪伴精灵", internal:false, managedBy:FAMILIAR_EXTENSION_ID, steeringMode:"all", ...model });
        return;
    }
    if (!dedicatedAgentExists(ctx)) throw new Error("Familiar Agent ID is already in use by another Agent");
    const config = ctx.agents.load(FAMILIAR_AGENT_ID);
    if (config.internal === true || model) {
        ctx.agents.save(FAMILIAR_AGENT_ID, { ...config, ...(config.internal === true ? { internal:false } : {}), ...model });
        await ctx.agents.reload(FAMILIAR_AGENT_ID);
    }
}

type FamiliarSessionInfo = { name?: string; titleSet?: boolean; deleted?: boolean; origin?: unknown; provider?: string; model?: string };

async function readFamiliarSessionInfo(sessionId: string, expectedAgentId: string, ctx: ExtensionContext): Promise<FamiliarSessionInfo | undefined> {
    if (!sessionId || !expectedAgentId || decodeSessionId(sessionId)?.agentId !== expectedAgentId) return;
    try {
        const info = await ctx.sessions.info(sessionId) as FamiliarSessionInfo | undefined;
        if (info && !info.deleted && hasFamiliarOrigin(info.origin, expectedAgentId)) return info;
    } catch { /* Unavailable sessions are not owned live sessions. */ }
}

export async function isFamiliarSessionAlive(
    sessionId: string,
    expectedAgentId: string,
    ctx: ExtensionContext = getFamiliarContext(),
): Promise<boolean> {
    return Boolean(await readFamiliarSessionInfo(sessionId, expectedAgentId, ctx));
}

/** 销毁旧陪伴精灵隐藏会话（先尝试中止在飞回合，再软删清空旧聊天记录）。 */
async function teardownSession(sessionId: string, agentId: string, ctx: ExtensionContext): Promise<void> {
    if (!await isFamiliarSessionAlive(sessionId, agentId, ctx)) return;
    try {
        await ctx.sessions.abort(sessionId);
    } catch {
        // best effort
    }
    try {
        await ctx.sessions.delete(sessionId);
    } catch (err) {
        ctx.log.warn(
            `[familiar] delete old session ${sessionId} failed: ${err instanceof Error ? err.message : String(err)}`,
        );
    }
}

async function createBoundHiddenSession(
    agentId: string,
    name: string,
    ctx: ExtensionContext,
): Promise<string> {
    const sessionId = await ctx.sessions.new(agentId);
    try {
        await ctx.sessions.setOrigin(sessionId, FAMILIAR_ORIGIN_KEY, {
            mode: "companion",
            agentId,
            createdAt: Date.now(),
        });
    } catch (err) {
        // Only this just-created session is known to belong to this attempt.
        await ctx.sessions.delete(sessionId).catch(() => {});
        throw err;
    }
    try { await ctx.sessions.updateMeta(sessionId, { title: name, titleSet: true }); }
    catch (err) { ctx.log.warn(`[familiar] sync session title failed: ${String(err)}`); }
    return sessionId;
}

/** Project the extension-owned identity to its dedicated chat title. */
async function syncFamiliarTitle(config: FamiliarConfig, info: FamiliarSessionInfo, ctx: ExtensionContext): Promise<void> {
    if (info.name !== config.name || info.titleSet !== true) {
        await ctx.sessions.updateMeta(config.sessionId, { title: config.name, titleSet: true });
    }
}

export async function refreshFamiliarIdentity(ctx: ExtensionContext = getFamiliarContext(), projectionOnly = false): Promise<void> {
    return serializeSessionOp(async () => {
        const cfg = projectionOnly ? readFamiliarConfig(ctx) : writeFamiliarConfig({}, ctx);
        const info = cfg.boundAgentId === FAMILIAR_AGENT_ID && dedicatedAgentExists(ctx) ? await readFamiliarSessionInfo(cfg.sessionId, cfg.boundAgentId, ctx) : undefined;
        if (info) {
            const latest = readFamiliarConfig(ctx);
            if (latest.sessionId === cfg.sessionId && latest.boundAgentId === cfg.boundAgentId) {
                await syncFamiliarTitle(latest, info, ctx);
            }
        }
        if (!projectionOnly) await broadcastFamiliarState(ctx);
    });
}
export async function ensureFamiliarSession(
    opts?: {
        confirmDedicated?: boolean;
        model?: string;
        name?: string;
        avatarId?: FamiliarConfig["avatarId"];
        customAvatar?: string;
        instructions?: string;
    },
    ctx: ExtensionContext = getFamiliarContext(),
): Promise<{ sessionId: string; config: FamiliarConfig; created: boolean }> {
    return serializeSessionOp(async () => {
        let cfg = readFamiliarConfig(ctx);
        const legacy = Boolean(cfg.boundAgentId && cfg.boundAgentId !== FAMILIAR_AGENT_ID);
        if (legacy && opts?.confirmDedicated !== true) {
            throw new Error("Confirm starting a dedicated Familiar Agent; previous chat will be preserved");
        }
        const patch: Partial<FamiliarConfig> = {};
        if (opts?.name !== undefined && canSetInitialFamiliarName(ctx)) patch.name = opts.name;
        if (opts?.avatarId !== undefined) patch.avatarId = opts.avatarId;
        if (opts?.customAvatar !== undefined) patch.customAvatar = opts.customAvatar;
        if (opts?.instructions !== undefined) patch.instructions = opts.instructions;
        const info = !legacy && cfg.boundAgentId === FAMILIAR_AGENT_ID
            ? await readFamiliarSessionInfo(cfg.sessionId, FAMILIAR_AGENT_ID, ctx) : undefined;
        const agent = dedicatedAgentExists(ctx) ? ctx.agents.load(FAMILIAR_AGENT_ID) : undefined;
        const needsModel = info ? !info.provider || !info.model : !agent?.defaultProvider || !agent?.defaultModel;
        await ensureDedicatedAgent(opts?.model, needsModel, ctx);
        if (info) {
            if (Object.keys(patch).length) cfg = writeFamiliarConfig(patch, ctx);
            await syncFamiliarTitle(cfg, info, ctx);
            return { sessionId: cfg.sessionId, config: cfg, created: false };
        }
        const previousAgentId = cfg.boundAgentId;
        const previousSessionId = cfg.sessionId;
        const newSessionId = await createBoundHiddenSession(FAMILIAR_AGENT_ID, patch.name ?? cfg.name, ctx);
        try {
            cfg = writeFamiliarConfig({ ...patch, boundAgentId:FAMILIAR_AGENT_ID, sessionId:newSessionId }, ctx);
        } catch (err) {
            await teardownSession(newSessionId,FAMILIAR_AGENT_ID,ctx).catch(()=>{});
            throw err;
        }
        if (legacy) {
            pauseFamiliarWakesForAgent(previousAgentId,ctx);
            pauseEventSourcesForAgent(ctx,previousAgentId);
            if (await isFamiliarSessionAlive(previousSessionId, previousAgentId, ctx)) {
                await cancelFamiliarSessionWakeTasks(previousSessionId,ctx).catch(err=>ctx.log.warn(`[familiar] obsolete wake cleanup: ${String(err)}`));
            }
        }
        await reconcileFamiliarWakes(ctx);
        await broadcastFamiliarState(ctx);
        return { sessionId: newSessionId, config: cfg, created: true };
    });
}

export async function clearFamiliarSessionHistory(
    expectedSessionId: string,
    ctx: ExtensionContext = getFamiliarContext(),
): Promise<{ sessionId: string; config: FamiliarConfig }> {
    return serializeSessionOp(async () => {
        const config = readFamiliarConfig(ctx);
        if (expectedSessionId !== config.sessionId || config.boundAgentId !== FAMILIAR_AGENT_ID || !dedicatedAgentExists(ctx) || !await isFamiliarSessionAlive(config.sessionId, config.boundAgentId, ctx)) {
            throw new Error("Familiar chat changed or is unavailable");
        }
        await ctx.sessions.reset(config.sessionId);
        try {
            await broadcastFamiliarState(ctx, { refreshMessages: "always" });
        } catch (err) {
            ctx.log.warn(`[familiar] clear state broadcast failed: ${String(err)}`);
        }
        return { sessionId: config.sessionId, config };
    });
}

/** Explicitly replace only the current owned root; keep the dedicated Agent and its assets. */
export async function rebuildFamiliarSession(
    expectedSessionId: string,
    ctx: ExtensionContext = getFamiliarContext(),
): Promise<{ sessionId: string; config: FamiliarConfig; previousSessionDeleted: boolean; wakePlansRestored: boolean }> {
    return serializeSessionOp(async () => {
        let config = readFamiliarConfig(ctx);
        const previousSessionId = config.sessionId;
        if (expectedSessionId !== previousSessionId || config.boundAgentId !== FAMILIAR_AGENT_ID
            || !dedicatedAgentExists(ctx) || !await isFamiliarSessionAlive(previousSessionId, FAMILIAR_AGENT_ID, ctx)) {
            throw new Error("Familiar chat changed or is unavailable");
        }
        const agent = ctx.agents.load(FAMILIAR_AGENT_ID);
        if (!agent.defaultProvider || !agent.defaultModel) throw new Error("Select a chat model before rebuilding Familiar");
        const sessionId = await createBoundHiddenSession(FAMILIAR_AGENT_ID, config.name, ctx);
        try {
            config = writeFamiliarConfig({ sessionId }, ctx);
        } catch (err) {
            await teardownSession(sessionId,FAMILIAR_AGENT_ID,ctx);
            throw err;
        }
        // The old root is no longer authorized for wake input. Use standard soft deletion
        // (including native abort/cleanup) rather than touching the conversation database.
        let previousSessionDeleted = false;
        try {
            previousSessionDeleted = await ctx.sessions.delete(previousSessionId);
        } catch (err) {
            ctx.log.warn(`[familiar] old session deletion failed: ${String(err)}`);
        }
        let wakePlansRestored = true;
        try {
            await cancelFamiliarSessionWakeTasks(previousSessionId, ctx);
        } catch (err) {
            wakePlansRestored = false;
            ctx.log.warn(`[familiar] old wake cleanup failed: ${String(err)}`);
        }
        try {
            await reconcileFamiliarWakes(ctx);
        } catch (err) {
            wakePlansRestored = false;
            ctx.log.warn(`[familiar] wake restoration failed: ${String(err)}`);
        }
        try {
            await broadcastFamiliarState(ctx);
        } catch (err) {
            ctx.log.warn(`[familiar] rebuild state broadcast failed: ${String(err)}`);
        }
        return { sessionId, config, previousSessionDeleted, wakePlansRestored };
    });
}

export function readFamiliarActivities(
    ctx: ExtensionContext = getFamiliarContext(),
): { activities: FamiliarActivity[]; rev: number } {
    const state = readActivitiesStateSync(ctx);
    return { activities: sortActivities(state.activities), rev: state.rev };
}

export async function buildCapabilitiesSummary(
    agentId: string,
    ctx: ExtensionContext = getFamiliarContext(),
): Promise<FamiliarCapabilitiesSummary | undefined> {
    if (!agentId || !ctx.agents.has(agentId)) return undefined;
    try {
        const cfg = ctx.agents.load(agentId);
        const [skills, tools] = await Promise.all([
            ctx.agents.getSkills(agentId).catch(() => []),
            ctx.agents.getTools(agentId).catch(() => []),
        ]);
        return {
            agentId,
            agentName: ctx.agents.getDisplayName(agentId) || agentId,
            workspaceDir: ctx.paths.resolveWorkspaceDir(cfg),
            skillsCount: skills.length,
            toolsCount: tools.length,
        };
    } catch {
        return undefined;
    }
}

export async function buildFamiliarStatePayload(
    opts?: { includeMemory?: boolean; includeCapabilities?: boolean },
    ctx: ExtensionContext = getFamiliarContext(),
): Promise<FamiliarStatePayload> {
    const config = readFamiliarConfig(ctx);
    const legacyBinding = Boolean(config.boundAgentId && config.boundAgentId !== FAMILIAR_AGENT_ID);
    const boundAgentMissing = config.boundAgentId === FAMILIAR_AGENT_ID && !dedicatedAgentExists(ctx);
    const info = !legacyBinding && !boundAgentMissing && config.sessionId
        ? await readFamiliarSessionInfo(config.sessionId, config.boundAgentId, ctx) : undefined;
    const sessionExists = Boolean(info);
    const agent = dedicatedAgentExists(ctx) ? ctx.agents.load(FAMILIAR_AGENT_ID) : undefined;
    const needsModel = info ? !info.provider || !info.model : !agent?.defaultProvider || !agent?.defaultModel;
    const { activities, rev } = readFamiliarActivities(ctx);

    const memory = opts?.includeMemory ? readMemoryOverview(ctx) : undefined;

    const capabilities =
        opts?.includeCapabilities && config.boundAgentId && !legacyBinding && !boundAgentMissing
            ? await buildCapabilitiesSummary(config.boundAgentId, ctx)
            : undefined;

    return {
        initialized: Boolean(config.boundAgentId && !legacyBinding && !boundAgentMissing),
        canSetInitialName: canSetInitialFamiliarName(ctx),
        config,
        sessionExists,
        needsModel,
        boundAgentMissing,
        legacyBinding,
        activities,
        counts: countActivities(activities),
        ...(memory ? { memory } : {}),
        ...(capabilities ? { capabilities } : {}),
        rev,
    };
}

export async function broadcastFamiliarState(
    ctx: ExtensionContext = getFamiliarContext(),
    opts?: { includeMemory?: boolean; refreshMessages?: "always" },
): Promise<FamiliarStatePayload> {
    const payload = await buildFamiliarStatePayload({ includeMemory: opts?.includeMemory }, ctx);
    const sid = payload.config.sessionId;
    if (sid) {
        try {
            ctx.events.emit(sid, FAMILIAR_STATE_EVENT, payload, { agentId: payload.config.boundAgentId || undefined });
        } catch {
            // best effort
        }
    }
    try {
        ctx.events.broadcast({
            event: FAMILIAR_STATE_EVENT,
            data: payload,
            ...(opts?.refreshMessages ? { refreshMessages: opts.refreshMessages } : {}),
            ...(payload.config.sessionId ? { sessionId: payload.config.sessionId } : {}),
            ...(payload.config.boundAgentId ? { agentId: payload.config.boundAgentId } : {}),
        });
    } catch {
        // best effort
    }
    return payload;
}

/** 独立成果库不自动吸收代码变更和活动引用。 */
export function collectFamiliarFiles(ctx: ExtensionContext = getFamiliarContext()): FamiliarFileItem[] {
    return readFileLedgerSync(ctx);
}

/**
 * 拼装单轮陪伴精灵运行时上下文（仅在陪伴精灵隐藏会话通过 beforeRequest 注入最后一条 user 消息，
 * 零污染落盘历史，保护主前缀 Prompt Cache）。
 */
export async function buildFamiliarRuntimeInstruction(
    sessionId: string,
    ctx: ExtensionContext = getFamiliarContext(),
    query = "",
): Promise<string | undefined> {
    const cfg = readFamiliarConfig(ctx);
    if (!cfg.sessionId || cfg.sessionId !== sessionId || cfg.boundAgentId !== FAMILIAR_AGENT_ID || !dedicatedAgentExists(ctx)) return undefined;

    const lines: string[] = [
        "Reply naturally and briefly. Delegate complex tasks to background subagents when available: acknowledge briefly in the main conversation, do not wait for them to finish before responding or continuing the conversation, and proactively report completed results.",
        `你是用户的常驻陪伴精灵「${cfg.name}」（单线持续协作模式）。`,
        "工作方式：",
        "- 保持像长期默契搭档一样自然、直白、有上下文连贯性的沟通，不官僚不废话；",
        "- 凡跨步骤、需要后台推进、等待验收或待用户拍板的事项，主动调用 familiar_activity 工具建档、按节点追加进度（append_step）并维护状态（in_progress / needs_attention / completed），让用户在陪伴精灵面板随时掌握进展；",
        "- 同一目标的多个执行步骤用 upsert_task 关联到原活动，记录真实子代理/宿主会话/唤醒计划 ID、检查点与下一步；实际成果确认后才标记任务完成，宿主 idle/已触发不是完成。",
        "- 用户明确安排未来工作或提醒时用 familiar_wake 创建一次或重复唤醒并写明范围、触发条件、通知标准，尽量关联已有活动；仅按授权执行，唤醒回合不自行建新计划。",
        "- 文件页仅登记真正交付给用户的成果（文档、图片、演示、报告等）。用 familiar_activity publish_file 提供实际绝对路径、名称和说明；不要登记工作目录、源码改动清单或中间文件。",
    ];

    for (const id of ["identity", "soul"] as const) {
        const content = readFamiliarDocument(id,ctx).content;
        const chars = Array.from(content);
        if (content.trim()) lines.push("", `[${id.toUpperCase()}.md]\n${chars.slice(0,8000).join("")}${chars.length > 8000 ? "\n[截断；使用 familiar_memory read_document 继续读取 offset=8000]" : ""}`);
    }

    const curated = buildFamiliarCuratedPromptBlock(ctx);
    if (curated) lines.push("", curated);
    if (cfg.memorySyncEnabled) {
        lines.push("", buildFamiliarMemoryPromptBlock(ctx, query));
    } else {
        const activity = buildFamiliarActivityPromptBlock(ctx, query);
        if (activity) lines.push("", activity);
    }

    return lines.join("\n");
}

/**
 * 将运行时陪伴精灵上下文临时附加到最后一条 user 消息尾部（不修改原数组、不落盘、保留系统前缀 KV Cache）。
 */
export function injectFamiliarContextIntoMessages(
    messages: readonly Message[],
    instruction: string,
): Message[] | undefined {
    const trimmed = instruction.trim();
    if (!trimmed || messages.length === 0) return undefined;

    let lastUserIdx = -1;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (messages[i]?.role === "user") {
            lastUserIdx = i;
            break;
        }
    }
    if (lastUserIdx < 0) return undefined;

    const target = messages[lastUserIdx];
    if (!target || target.role !== "user") return undefined;

    const block = `<familiar_runtime_context>\n${trimmed}\n</familiar_runtime_context>`;
    const nextContent =
        typeof target.content === "string"
            ? `${target.content}\n\n${block}`
            : Array.isArray(target.content)
                ? [...target.content, { type: "text" as const, text: `\n\n${block}` }]
                : target.content;

    const nextMessages = messages.slice();
    nextMessages[lastUserIdx] = { ...target, content: nextContent };
    return nextMessages;
}

/** 供测试/钩子解析当前 sessionId。 */
export async function resolveCurrentSessionId(
    api: { conversationId: ConversationId } & Parameters<ExtensionContext["sessions"]["readAgentId"]>[0],
    context: Parameters<ExtensionContext["sessions"]["readAgentId"]>[1],
    ctx: ExtensionContext = getFamiliarContext(),
): Promise<string> {
    const agentId = await ctx.sessions.readAgentId(api, context);
    if (!agentId) return "";
    const scopeId = await ctx.sessions.resolveSessionScopeId(api, api.conversationId, context);
    const sessionId = encodeSessionId(agentId, scopeId);
    if (readFamiliarConfig(ctx).sessionId !== sessionId) return sessionId;
    // Already within the host run: read metadata through the current durable reader,
    // not a nested session API that could reacquire the agent lock.
    const meta = await ctx.sessions.readMeta(api, scopeId, context);
    return hasFamiliarOrigin(meta?.origin, agentId) ? sessionId : "";
}
