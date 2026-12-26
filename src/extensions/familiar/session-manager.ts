/**
 * session-manager.ts — 陪伴精灵隐藏原生会话管理、换绑清空聊天记录、文件聚合与运行时上下文拼装。
 *
 * 架构边界：
 * - 隐藏会话仅承担「当前聊天流与底层 Agent 执行上下文」（工具、模型、子代理、定时任务、语音通话）；
 * - 陪伴精灵的活动时间线、独立记忆与文件账本全部持久化在扩展专属目录 <DATA_DIR>/extension-data/familiar/，
 *   彻底脱离具体会话与 Agent：换绑 Agent 会销毁旧聊天会话并开启全新对话，但独立资产完整保留。
 */
import type { Message } from "@earendil-works/pi-ai";
import type { ConversationId } from "@earendil-works/pi-durable";
import { decodeSessionId, encodeSessionId, type ExtensionContext } from "@seedagent/sdk";
import { countActivities, readActivitiesStateSync, sortActivities } from "./activity-store.js";
import { canSetInitialFamiliarName, readFamiliarConfig, writeFamiliarConfig } from "./config.js";
import { readFamiliarDocument } from "./document-store.js";
import { getFamiliarContext } from "./ctx.js";
import { readFileLedgerSync } from "./file-store.js";
import { cancelFamiliarSessionWakeTasks, pauseFamiliarWakesForAgent, reconcileFamiliarWakes } from "./wake.js";
import { pauseEventSourcesForAgent } from "./event-inbox.js";
import { buildFamiliarCuratedPromptBlock, buildFamiliarMemoryPromptBlock, readMemoryOverview } from "./memory-store.js";
import {
    FAMILIAR_ORIGIN_KEY,
    hasFamiliarOrigin,
    FAMILIAR_STATE_EVENT,
    type FamiliarActivity,
    type FamiliarAgentOption,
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

/** 列出所有面向用户的可用 Agent（排除 internal:true 托管宿主）。 */
export function listUserFacingAgents(ctx: ExtensionContext = getFamiliarContext()): FamiliarAgentOption[] {
    const out: FamiliarAgentOption[] = [];
    for (const id of ctx.agents.list()) {
        try {
            const cfg = ctx.agents.load(id) as {
                internal?: boolean;
                name?: string;
                avatar?: string;
                description?: string;
            };
            if (cfg?.internal) continue;
            out.push({
                id,
                name: (typeof cfg?.name === "string" && cfg.name.trim()) || ctx.agents.getDisplayName(id) || id,
                ...(typeof cfg?.avatar === "string" && cfg.avatar.trim() ? { avatar: cfg.avatar.trim() } : {}),
                ...(typeof cfg?.description === "string" && cfg.description.trim()
                    ? { description: cfg.description.trim() }
                    : {}),
                workspaceDir: ctx.paths.resolveWorkspaceDir(cfg as Record<string, unknown>),
            });
        } catch {
            // ignore broken agent entry
        }
    }
    return out;
}

export function pickDefaultAgentId(agents: readonly FamiliarAgentOption[]): string {
    const main = agents.find((a) => a.id === "main");
    if (main) return main.id;
    return agents[0]?.id ?? "";
}

export async function isFamiliarSessionAlive(
    sessionId: string,
    expectedAgentId: string,
    ctx: ExtensionContext = getFamiliarContext(),
): Promise<boolean> {
    if (!sessionId || !expectedAgentId) return false;
    const decoded = decodeSessionId(sessionId);
    if (!decoded || decoded.agentId !== expectedAgentId) return false;
    try {
        const exists = await ctx.sessions.exists(sessionId);
        if (!exists) return false;
        const info = (await ctx.sessions.info(sessionId)) as { deleted?: boolean } | undefined;
        if (!info || info.deleted) return false;
        return hasFamiliarOrigin(await ctx.sessions.getOrigin(sessionId), expectedAgentId);
    } catch {
        return false;
    }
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

/**
 * 确保陪伴精灵隐藏会话就绪：
 * - 若未配置 boundAgentId，可传 targetAgentId 或回落默认 agent（main / 首个可用）；
 * - 若已有存活会话直接复用并同步名称；
 * - 若会话不存在或已被删除，自动重建新隐藏会话。
 */
/** Complete a previous, already committed binding change. Never erase an ordinary session. */
async function finishPendingRetirement(ctx: ExtensionContext): Promise<boolean> {
    const config = readFamiliarConfig(ctx);
    const pending = config.pendingRetirement;
    if (!pending) return false;
    if (pending.sessionId && pending.sessionId === config.sessionId) throw new Error("Invalid familiar retirement target");
    if (pending.agentId !== config.boundAgentId) {
        pauseFamiliarWakesForAgent(pending.agentId, ctx);
        pauseEventSourcesForAgent(ctx, pending.agentId);
    }
    if (pending.sessionId && ctx.agents.has(pending.agentId)) {
        const info = await ctx.sessions.info(pending.sessionId) as { deleted?: boolean } | undefined;
        if (info && !info.deleted) {
            if (decodeSessionId(pending.sessionId)?.agentId !== pending.agentId ||
                !hasFamiliarOrigin(await ctx.sessions.getOrigin(pending.sessionId), pending.agentId)) {
                throw new Error("Previous session origin cannot be verified; it was preserved");
            }
            await cancelFamiliarSessionWakeTasks(pending.sessionId, ctx);
            // A failed cancellation or abort must not delete the old transcript.
            await ctx.sessions.abort(pending.sessionId);
            if (!await ctx.sessions.delete(pending.sessionId)) throw new Error("Previous chat deletion failed");
        }
    }
    writeFamiliarConfig({ pendingRetirement: undefined }, ctx);
    return true;
}

/** Restore pending cleanup on startup without creating or switching any session. */
export function recoverFamiliarRetirement(ctx: ExtensionContext): Promise<void> {
    return serializeSessionOp(async () => { await finishPendingRetirement(ctx); });
}

async function finishCommittedRetirement(ctx: ExtensionContext): Promise<boolean> {
    try { return await finishPendingRetirement(ctx); }
    catch (err) {
        // Profile already points to the new session; clients must not mistake cleanup
        // failure for a rollback. Keep the durable pending marker for the next retry.
        await broadcastFamiliarState(ctx, { rebound: true }).catch(() => {});
        throw new Error("新会话已切换，旧会话收尾待重试或确认：" + String(err));
    }
}
/** Identity is authoritative; serialize title projection with ensure/rebind/clear. */
export async function refreshFamiliarIdentity(ctx: ExtensionContext = getFamiliarContext()): Promise<void> {
    return serializeSessionOp(async () => {
        const cfg = writeFamiliarConfig({},ctx);
        if (cfg.sessionId && cfg.boundAgentId && await isFamiliarSessionAlive(cfg.sessionId,cfg.boundAgentId,ctx)) {
            const latest = readFamiliarConfig(ctx);
            if (latest.sessionId === cfg.sessionId && latest.boundAgentId === cfg.boundAgentId) {
                await ctx.sessions.updateMeta(cfg.sessionId,{title:latest.name,titleSet:true});
            }
        }
        await broadcastFamiliarState(ctx);
    });
}
export async function ensureFamiliarSession(
    opts?: {
        agentId?: string;
        name?: string;
        avatarId?: FamiliarConfig["avatarId"];
        customAvatar?: string;
        instructions?: string;
    },
    ctx: ExtensionContext = getFamiliarContext(),
): Promise<{ sessionId: string; config: FamiliarConfig; created: boolean }> {
    return serializeSessionOp(async () => {
        if (await finishCommittedRetirement(ctx)) await reconcileFamiliarWakes(ctx);
        let cfg = readFamiliarConfig(ctx);
        const agents = listUserFacingAgents(ctx);
        const requestedAgent = opts?.agentId?.trim();
        if (cfg.boundAgentId && requestedAgent && requestedAgent !== cfg.boundAgentId) {
            throw new Error("更换绑定智能体需要确认，请使用换绑功能。");
        }
        let targetAgentId = cfg.boundAgentId || requestedAgent || pickDefaultAgentId(agents);
        if (targetAgentId && !agents.some((a) => a.id === targetAgentId)) {
            throw new Error("绑定智能体不存在，请显式选择并确认新的智能体。");
        }
        if (!targetAgentId) {
            throw new Error("当前没有可用的智能体，请先创建一个智能体后再唤醒陪伴精灵。");
        }

        const patch: Partial<FamiliarConfig> = {};
        if (opts?.name !== undefined && canSetInitialFamiliarName(ctx)) patch.name = opts.name;
        if (opts?.avatarId !== undefined) patch.avatarId = opts.avatarId;
        if (opts?.customAvatar !== undefined) patch.customAvatar = opts.customAvatar;
        if (opts?.instructions !== undefined) patch.instructions = opts.instructions;
        if (targetAgentId !== cfg.boundAgentId) {
            if (cfg.boundAgentId) pauseEventSourcesForAgent(ctx, cfg.boundAgentId);
            patch.boundAgentId = targetAgentId;
        }
        if (Object.keys(patch).length > 0) {
            cfg = writeFamiliarConfig(patch, ctx);
        }

        const alive = await isFamiliarSessionAlive(cfg.sessionId, targetAgentId, ctx);
        if (alive) {
            try {

                await ctx.sessions.updateMeta(cfg.sessionId, {
                    title: cfg.name,
                    titleSet: true,
                });
            } catch {
                // ignore best-effort metadata sync
            }
            return { sessionId: cfg.sessionId, config: cfg, created: false };
        }

        const newSessionId = await createBoundHiddenSession(targetAgentId, cfg.name, ctx);
        cfg = writeFamiliarConfig({ boundAgentId: targetAgentId, sessionId: newSessionId }, ctx);
        await reconcileFamiliarWakes(ctx);
        await broadcastFamiliarState(ctx, { rebound: false });
        return { sessionId: newSessionId, config: cfg, created: true };
    });
}

/**
 * 换绑宿主 Agent：销毁旧隐藏会话（清空聊天对话记录），在新 Agent 下建立全新隐藏会话；
 * 扩展数据目录中的独立记忆、活动时间线与文件账本完整保留。
 */
export async function rebindFamiliarAgent(
    newAgentId: string,
    extraPatch?: Partial<FamiliarConfig>,
    ctx: ExtensionContext = getFamiliarContext(),
): Promise<{ sessionId: string; config: FamiliarConfig; oldSessionId: string }> {
    return serializeSessionOp(async () => {
        if (await finishCommittedRetirement(ctx)) await reconcileFamiliarWakes(ctx);
        const target = newAgentId.trim();
        const agents = listUserFacingAgents(ctx);
        if (!target || !agents.some((a) => a.id === target)) {
            throw new Error(`目标智能体不存在或不可绑定：${newAgentId}`);
        }

        const prevCfg = readFamiliarConfig(ctx);
        const oldSessionId = prevCfg.sessionId;
        const oldOwned = await isFamiliarSessionAlive(oldSessionId, prevCfg.boundAgentId, ctx);
        // Do not destroy the existing transcript if provisioning the replacement fails.
        const nextName = extraPatch?.name !== undefined ? extraPatch.name : prevCfg.name;
        const nextSessionId = await createBoundHiddenSession(target, nextName, ctx);
        const pendingRetirement = prevCfg.boundAgentId && (oldOwned || prevCfg.boundAgentId !== target)
            ? { agentId: prevCfg.boundAgentId, sessionId: oldOwned ? oldSessionId : "" } : undefined;
        try {
            // The profile is the commit point. Before it succeeds no old plan, source
            // or native task is changed. The marker persists through restarts.
            writeFamiliarConfig({ ...extraPatch, boundAgentId: target, sessionId: nextSessionId, pendingRetirement }, ctx);
        } catch (err) {
            await teardownSession(nextSessionId, target, ctx).catch(() => {});
            throw err;
        }
        await finishCommittedRetirement(ctx);
        const nextCfg = readFamiliarConfig(ctx);

        await reconcileFamiliarWakes(ctx);
        await broadcastFamiliarState(ctx, { rebound: true, extraSessionIds: oldOwned ? [oldSessionId] : [] });
        return { sessionId: nextSessionId, config: nextCfg, oldSessionId };
    });
}

/**
 * 清空当前陪伴精灵聊天记录（保留绑定 Agent 与扩展目录内的独立记忆、活动进度、文件账本与人设）。
 */
export async function clearFamiliarSessionHistory(
    ctx: ExtensionContext = getFamiliarContext(),
): Promise<{ sessionId: string; config: FamiliarConfig; oldSessionId: string }> {
    return serializeSessionOp(async () => {
        if (await finishCommittedRetirement(ctx)) await reconcileFamiliarWakes(ctx);
        const prevCfg = readFamiliarConfig(ctx);
        if (!prevCfg.boundAgentId) {
            throw new Error("陪伴精灵尚未绑定智能体。");
        }
        const agents = listUserFacingAgents(ctx);
        if (!agents.some((a) => a.id === prevCfg.boundAgentId)) {
            throw new Error(`当前绑定的智能体不存在：${prevCfg.boundAgentId}`);
        }

        const oldSessionId = prevCfg.sessionId;
        const oldOwned = await isFamiliarSessionAlive(oldSessionId, prevCfg.boundAgentId, ctx);
        const nextSessionId = await createBoundHiddenSession(prevCfg.boundAgentId, prevCfg.name, ctx);
        try {
            writeFamiliarConfig({
                sessionId: nextSessionId,
                pendingRetirement: oldOwned ? { agentId: prevCfg.boundAgentId, sessionId: oldSessionId } : undefined,
            }, ctx);
        } catch (err) {
            await teardownSession(nextSessionId, prevCfg.boundAgentId, ctx).catch(() => {});
            throw err;
        }
        await finishCommittedRetirement(ctx);
        const nextCfg = readFamiliarConfig(ctx);
        await reconcileFamiliarWakes(ctx);
        await broadcastFamiliarState(ctx, { rebound: true, extraSessionIds: oldOwned ? [oldSessionId] : [] });
        return { sessionId: nextSessionId, config: nextCfg, oldSessionId };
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
        const catalog = ctx.agents.getExtensionCatalogGlobal();
        const isExtActive = (id: string) =>
            catalog.some((e) => e.id === id) && !ctx.agents.isExtensionDisabled(id, agentId);
        const [skills, tools] = await Promise.all([
            ctx.agents.getSkills(agentId).catch(() => []),
            ctx.agents.getTools(agentId).catch(() => []),
        ]);
        return {
            agentId,
            agentName: ctx.agents.getDisplayName(agentId) || agentId,
            workspaceDir: ctx.paths.resolveWorkspaceDir(cfg),
            subagentsEnabled: isExtActive("subagents"),

            voiceCallEnabled: isExtActive("voice-call"),
            skillsCount: skills.length,
            toolsCount: tools.length,
        };
    } catch {
        return undefined;
    }
}

export async function buildFamiliarStatePayload(
    opts?: { includeMemory?: boolean; includeCapabilities?: boolean; rebound?: boolean },
    ctx: ExtensionContext = getFamiliarContext(),
): Promise<FamiliarStatePayload> {
    const config = readFamiliarConfig(ctx);
    const agents = listUserFacingAgents(ctx);
    const boundAgentMissing = Boolean(config.boundAgentId) && !agents.some((a) => a.id === config.boundAgentId);
    const sessionExists = !boundAgentMissing && Boolean(config.sessionId)
        ? await isFamiliarSessionAlive(config.sessionId, config.boundAgentId, ctx)
        : false;
    const { activities, rev } = readFamiliarActivities(ctx);

    const memory = opts?.includeMemory ? readMemoryOverview(ctx) : undefined;

    const capabilities =
        opts?.includeCapabilities && config.boundAgentId && !boundAgentMissing
            ? await buildCapabilitiesSummary(config.boundAgentId, ctx)
            : undefined;

    return {
        initialized: Boolean(config.boundAgentId && !boundAgentMissing),
        canSetInitialName: canSetInitialFamiliarName(ctx),
        config,
        sessionExists,
        boundAgentMissing,
        agents,
        activities,
        counts: countActivities(activities),
        ...(memory ? { memory } : {}),
        ...(capabilities ? { capabilities } : {}),
        rev,
        ...(opts?.rebound ? { rebound: true } : {}),
    };
}

export async function broadcastFamiliarState(
    ctx: ExtensionContext = getFamiliarContext(),
    opts?: { rebound?: boolean; extraSessionIds?: string[]; includeMemory?: boolean },
): Promise<FamiliarStatePayload> {
    const payload = await buildFamiliarStatePayload({ rebound: opts?.rebound, includeMemory: opts?.includeMemory }, ctx);
    const targetSessionIds = new Set<string>();
    if (payload.config.sessionId) targetSessionIds.add(payload.config.sessionId);
    for (const extra of opts?.extraSessionIds ?? []) {
        if (extra) targetSessionIds.add(extra);
    }
    for (const sid of targetSessionIds) {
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
    if (!cfg.sessionId || cfg.sessionId !== sessionId || !cfg.boundAgentId) return undefined;

    const lines: string[] = [
        `你是用户的常驻陪伴精灵「${cfg.name}」（单线持续协作模式）。`,
        "工作方式：",
        "- 保持像长期默契搭档一样自然、直白、有上下文连贯性的沟通，不官僚不废话；",
        "- 凡跨步骤、需要后台推进、等待验收或待用户拍板的事项，主动调用 familiar_activity 工具建档、按节点追加进度（append_step）并维护状态（in_progress / needs_attention / completed），让用户在陪伴精灵面板随时掌握进展；",
        "- 同一目标的多个执行步骤用 upsert_task 关联到原活动，记录真实子代理/宿主会话/唤醒计划 ID、检查点与下一步；实际成果确认后才标记任务完成，宿主 idle/已触发不是完成。",
        "- 用户明确安排未来工作或提醒时用 familiar_wake 创建一次或重复唤醒并写明范围、触发条件、通知标准，尽量关联已有活动；仅按授权执行，唤醒回合不自行建新计划。",
        "- 文件页仅登记真正交付给用户的成果（文档、图片、演示、报告等）。用 familiar_activity publish_file 提供实际绝对路径、名称和说明；不要登记工作目录、源码改动清单或中间文件。",
        "- 仅允许后台子代理（subagent，必须显式指定 mode=background；续跑使用 send）。复杂任务委派后台执行，保持主会话可随时交流，验收通过后再汇报。",
    ];

    for (const id of ["identity", "soul"] as const) {
        const content = readFamiliarDocument(id,ctx).content;
        const chars = Array.from(content);
        if (content.trim()) lines.push("", `[${id.toUpperCase()}.md]\n${chars.slice(0,8000).join("")}${chars.length > 8000 ? "\n[截断；使用 familiar_memory read_document 继续读取 offset=8000]" : ""}`);
    }

    // 独立活动面板摘要（跨会话、跨压缩、跨换绑永久可见）
    const { activities } = readFamiliarActivities(ctx);
    const active = activities.filter((a) => a.status === "needs_attention" || a.status === "in_progress");
    if (active.length > 0) {
        const boardLines = active.slice(0, 10).map((a) => {
            const tag = a.status === "needs_attention" ? "[需要关注]" : "[进行中]";
            const reason = a.attentionReason ? `（${a.attentionReason}）` : "";
            const sum = a.summary ? `：${a.summary}` : "";
            const tasks = (a.tasks ?? []).filter(t => t.status !== "completed").slice(0, 4).map(t => `  · ${t.id} [${t.status}] ${t.title}${t.nextStep ? `；下一步：${t.nextStep.slice(0, 120)}` : ""}`);
            return [`- ${tag} ${a.id} ${a.title}${reason}${sum}`, ...tasks].join("\n");
        });
        lines.push("", `当前未完成活动面板：\n${boardLines.join("\n")}`);
    }

    const curated = buildFamiliarCuratedPromptBlock(ctx);
    if (curated) lines.push("", curated);
    if (cfg.memorySyncEnabled) {
        lines.push("", buildFamiliarMemoryPromptBlock(ctx, query));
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
