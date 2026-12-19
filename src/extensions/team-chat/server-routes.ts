/**
 * team-chat HTTP 端点（/api/extensions/team-chat/*）。
 *
 * 端点面（群寻址键=壳会话 sessionId，共享库形态：群=hub 库内会话）：
 * - POST   /groups                                  建群（支持 defaultResponder / executionMode）
 * - GET    /groups/:sessionId                       群详情（doc+queue busy 投影+executionMode）
 * - PATCH  /groups/:sessionId                       改群设置（单事务原子读写，含 executionMode）
 * - POST   /groups/:sessionId/messages              发消息（幂等记账→路由→资源展开→回投→建任务）
 * - POST   /groups/:sessionId/stop                  停止回合（支持 scope:"current"|"all" / 指定 taskId）
 * - POST   /groups/:sessionId/members/:memberKey/reset  重置 persistent 成员记忆与水位
 * - GET    /groups/:sessionId/tasks                 任务列表
 * - GET    /groups/:sessionId/tasks/:taskId         任务详情
 * - GET    /groups/:sessionId/tasks/:taskId/trace/:memberKey  成员执行轨迹
 * - DELETE /groups/:sessionId                       解散
 */
import { Hono, type Context } from "hono";

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, Cursor, TaskId } from "@earendil-works/pi-durable";

import { ALL_THINKING_LEVELS, encodeSessionId, fail, reply } from "@seedagent/sdk";
import { formatTimestamp } from "../../shared/date-format.js";
import { getTeamChatContext, normalizeExtensionId } from "./ctx.js";

// ALL_THINKING_LEVELS imported from @seedagent/sdk

import { TeamGroupDoc, normalizeGroupDoc, type TeamGroupState } from "./group-doc.js";
import {
    createGroupSpace,
    destroyGroupSpace,
    ensureHubAgent,
    HUB_AGENT_ID,
    invalidSessionId,
    normalizeMembers,
    readGroupDetail,
    readGroupDoc,
} from "./group-space.js";
import {
    BULLETIN_MAX_CHARS,
    GROUP_ICON_MAX_CHARS,
    GROUP_NAME_MAX_CHARS,
    MEMBER_DESCRIPTION_MAX_CHARS,
    MEMBER_NAME_MAX_CHARS,
    type DefaultResponder,
    type GroupExecutionMode,
    type GroupMemberDoc,
    type GroupMemberInput,
} from "./types.js";
import { dispatchGroupMessage } from "./dispatch.js";
import { mountTaskHistoryRoutes } from "./task-history-routes.js";

const CTX = BACKGROUND_CONTEXT;

/** inline 成员子代理级配置校验。 */
function invalidMemberConfigReason(member: GroupMemberInput): string | null {
    if (member.source.type !== "inline") return null;
    const src = member.source;
    const hasProvider = typeof src.provider === "string" && src.provider.trim() !== "";
    const hasModel = typeof src.model === "string" && src.model.trim() !== "";
    if (hasProvider !== hasModel) return `成员 ${member.name} 的 provider/model 必须成对设置`;
    if (src.thinkingLevel !== undefined && src.thinkingLevel !== ""
        && !(ALL_THINKING_LEVELS as readonly string[]).includes(src.thinkingLevel)) {
        return `成员 ${member.name} 的 thinkingLevel 非法（合法：${ALL_THINKING_LEVELS.join("/")} 或留空）`;
    }
    if (src.disabledTools !== undefined
        && (!Array.isArray(src.disabledTools) || src.disabledTools.some((t) => typeof t !== "string"))) {
        return `成员 ${member.name} 的 disabledTools 必须是字符串数组`;
    }
    if (src.extensions !== undefined
        && (!Array.isArray(src.extensions) || src.extensions.some((t) => typeof t !== "string" || !t.trim()))) {
        return `成员 ${member.name} 的 extensions 必须是非空字符串数组`;
    }
    if (src.skills !== undefined) {
        const s = src.skills;
        const ok = s.type === "inherit" || s.type === "none"
            || (s.type === "custom"
                && (s.disabledSkills === undefined
                    || (Array.isArray(s.disabledSkills) && s.disabledSkills.every((x) => typeof x === "string"))));
        if (!ok) return `成员 ${member.name} 的 skills 配置非法`;
    }
    return null;
}

/** 成员清单校验（POST 与 PATCH 共用）：必填名字、不可重名、description 合法、
 *  agent 引用存在且不引用 hub、inline 须有 systemPrompt 与合法子代理级配置。 */
function invalidDefaultModelPairReason(rawProvider: unknown, rawModel: unknown): string | null {
    if (rawProvider !== undefined && rawProvider !== null && typeof rawProvider !== "string") {
        return "defaultProvider 必须是字符串";
    }
    if (rawModel !== undefined && rawModel !== null && typeof rawModel !== "string") {
        return "defaultModel 必须是字符串";
    }
    const hasProvider = typeof rawProvider === "string" && rawProvider.trim() !== "";
    const hasModel = typeof rawModel === "string" && rawModel.trim() !== "";
    if (hasProvider !== hasModel) {
        return "defaultProvider 与 defaultModel 必须成对设置";
    }
    if (typeof rawProvider === "string" && rawProvider !== "" && !hasProvider) {
        return "defaultProvider 不能为空白";
    }
    if (typeof rawModel === "string" && rawModel !== "" && !hasModel) {
        return "defaultModel 不能为空白";
    }
    return null;
}

function invalidThinkingLevelReason(raw: unknown, fieldName: string): string | null {
    if (raw === undefined || raw === null) return null;
    if (typeof raw !== "string") return `${fieldName} 必须是字符串`;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (!(ALL_THINKING_LEVELS as readonly string[]).includes(trimmed)) {
        return `${fieldName} 非法（合法：${ALL_THINKING_LEVELS.join("/")} 或留空）`;
    }
    return null;
}

function invalidMembersReason(members: GroupMemberInput[]): string | null {
    const seenNames = new Set<string>();
    const seenAgentIds = new Set<string>();
    for (const member of members) {
        if (member?.source?.type === "agent") {
            const agentId = member.source.agentId;
            if (typeof agentId !== "string" || !agentId.trim()) {
                return `成员 ${member.name ?? "?"} 缺少有效的 agentId`;
            }
            if (agentId === HUB_AGENT_ID) {
                return `成员 ${member.name ?? "?"} 不能引用群聊 hub 自身`;
            }
            if (!getTeamChatContext().agents.has(agentId)) {
                return `成员 ${member.name ?? "?"} 引用的 agent "${agentId}" 不存在`;
            }
            const normalizedAgentId = agentId.trim();
            if (seenAgentIds.has(normalizedAgentId)) {
                return `群内不能重复添加同一智能体：${normalizedAgentId}`;
            }
            seenAgentIds.add(normalizedAgentId);
        } else if (member?.source?.type !== "inline"
            || typeof member.source.systemPrompt !== "string") {
            // 业务契约：inline 成员须携带字符串类型 systemPrompt，允许空串（人格可空，仅名字必填）
            return `inline 成员 ${member.name ?? "?"} 缺少 systemPrompt`;
        }
        if (typeof member?.name !== "string" || !member.name.trim()) {
            return "成员名不能为空（须非空字符串）";
        }
        const trimmedName = member.name.trim();
        if (trimmedName.length > MEMBER_NAME_MAX_CHARS) {
            return `成员名超长（上限 ${MEMBER_NAME_MAX_CHARS} 字符）`;
        }
        const lowerName = trimmedName.toLowerCase();
        if (lowerName === "everyone") {
            return `成员名不能使用保留词：“${trimmedName}”`;
        }
        if (seenNames.has(lowerName)) {
            return `成员名重复：“${trimmedName}”（群内成员名必须唯一，以便 @ 提及）`;
        }
        seenNames.add(lowerName);
        if (member.description !== undefined) {
            if (typeof member.description !== "string") {
                return `成员 ${trimmedName} 的 description 必须是字符串`;
            }
            if (member.description.trim().length > MEMBER_DESCRIPTION_MAX_CHARS) {
                return `成员 ${trimmedName} 的简介超长（上限 ${MEMBER_DESCRIPTION_MAX_CHARS} 字符）`;
            }
        }
        const configReason = invalidMemberConfigReason(member);
        if (configReason) return configReason;
    }
    return null;
}

/** 校验并归一化 defaultResponder 输入；非法返回错误文案。 */
function parseDefaultResponder(
    raw: unknown,
    members: readonly GroupMemberDoc[],
): { responder: DefaultResponder } | { error: string } {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        return { error: "未知 defaultResponder 模式" };
    }
    const candidate = raw as { kind?: unknown; memberKey?: unknown };
    if (candidate.kind === "member") {
        const key = typeof candidate.memberKey === "string" ? candidate.memberKey : "";
        if (!key || !members.some((m) => m.key === key)) {
            return { error: "defaultResponder.memberKey 不在成员清单" };
        }
        return { responder: { kind: "member", memberKey: key } };
    }
    if (candidate.kind === "everyone" || candidate.kind === "mentions" || candidate.kind === "auto") {
        return { responder: { kind: candidate.kind } };
    }
    return { error: "未知 defaultResponder 模式" };
}

/** 校验 executionMode（sequential / parallel）。 */
function invalidExecutionModeReason(raw: unknown): string | null {
    if (raw === undefined) return null;
    if (raw !== "sequential" && raw !== "parallel") {
        return "executionMode 必须是 sequential 或 parallel";
    }
    return null;
}

export function createTeamChatRoutes(): Hono {
    const app = new Hono();
    mountTaskHistoryRoutes(app);

    // ── 群聊 hub 工具开关（绕开 /api/agents/:id/tools 对 internal agent 的通用 403 写保护）──
    app.patch("/hub/tools", async (c: Context) => {
        let body: unknown;
        try {
            body = await c.req.json();
        } catch {
            return fail(c, "请求体必须是合法 JSON", 400);
        }
        if (typeof body !== "object" || body === null || Array.isArray(body)) {
            return fail(c, "请求体必须是 JSON 对象", 400);
        }
        const { enable, disable } = body as { enable?: unknown; disable?: unknown };
        const isNonEmptyStringArray = (v: unknown): v is string[] =>
            Array.isArray(v) && v.every((item) => typeof item === "string" && item.trim() !== "");
        if (enable !== undefined && !isNonEmptyStringArray(enable)) {
            return fail(c, "enable 必须是非空字符串数组", 400);
        }
        if (disable !== undefined && !isNonEmptyStringArray(disable)) {
            return fail(c, "disable 必须是非空字符串数组", 400);
        }

        try {
            const ctx = getTeamChatContext();
            await ensureHubAgent();
            const config = ctx.agents.load(HUB_AGENT_ID) as { disabledTools?: string[]; [key: string]: unknown };
            let disabledTools = [...(config.disabledTools ?? [])];

            if (enable && enable.length > 0) {
                disabledTools = disabledTools.filter((t) => !enable.includes(t));
            }
            if (disable && disable.length > 0) {
                for (const name of disable) {
                    if (!disabledTools.includes(name)) {
                        disabledTools.push(name);
                    }
                }
            }

            ctx.agents.save(HUB_AGENT_ID, {
                ...config,
                disabledTools,
                updatedAt: formatTimestamp(),
            });
            await ctx.agents.reload(HUB_AGENT_ID);
            await ctx.sessions.refreshAgentTooling(HUB_AGENT_ID);

            return reply(c, { disabledTools });
        } catch (error) {
            return fail(c, error instanceof Error ? error.message : String(error), 500);
        }
    });

    // ── 显式初始化群聊 hub（仅在用户进入 Hub 工具/技能配置等需要 hub 实例的场景由 POST 触发）──
    app.post("/hub/init", async (c: Context) => {
        try {
            const agentId = await ensureHubAgent();
            return reply(c, { ok: true, agentId });
        } catch (error) {
            return fail(c, error instanceof Error ? error.message : String(error), 500);
        }
    });

    // ── 群聊能力目录（纯只读，不落盘建 hub；返回 inline 成员可选的工具/技能/扩展清单）──
    app.get("/catalog", async (c: Context) => {
        try {
            const ctx = getTeamChatContext();
            const hubExists = ctx.agents.has(HUB_AGENT_ID);
            const disabled = new Set(
                ctx.config.host().disabledExtensions.map(normalizeExtensionId),
            );
            const [toolsCatalog, skills, extensions] = hubExists
                ? await Promise.all([
                    ctx.agents.getTools(HUB_AGENT_ID)
                        .then((tools) => ({ tools: tools as Array<{ name: string; description?: string; extensionId?: string }> }))
                        .catch(() => ({
                            tools: [] as Array<{ name: string; description?: string; extensionId?: string }>,
                        })),
                    ctx.agents.getSkills(HUB_AGENT_ID).catch(() => []),
                    Promise.resolve(ctx.agents.getExtensionCatalogGlobal()),
                ])
                : await (async () => {
                    const [cold, globalExtensions] = await Promise.all([
                        ctx.agents.getGlobalCatalogSnapshot(),
                        Promise.resolve(ctx.agents.getExtensionCatalogGlobal()),
                    ]);
                    const coldTools = Array.isArray(cold.tools) ? (cold.tools as Array<{ name: string; description?: string; extensionId?: string }>) : [];
                    const coldSkills = Array.isArray(cold.skills) ? (cold.skills as Array<{ id?: string; name: string }>) : [];
                    return [{ tools: coldTools }, coldSkills, globalExtensions] as const;
                })();
            const noSubsessionExtIds = new Set(
                (extensions ?? [])
                    .filter((e) => (e.tags ?? []).includes("no-subsession"))
                    .map((e) => normalizeExtensionId(e.id)),
            );
            return reply(c, {
                tools: (toolsCatalog.tools ?? [])
                    .filter((t) => !t.extensionId || !noSubsessionExtIds.has(normalizeExtensionId(t.extensionId)))
                    .map((t) => ({ name: t.name, description: t.description ?? "" })),
                skills: (skills ?? []).map((s: any) => ({ id: s.id ?? s.name, name: s.name })),
                extensions: (extensions ?? [])
                    .filter((e) => !disabled.has(normalizeExtensionId(e.id)) && !(e.tags ?? []).includes("no-subsession"))
                    .map((e) => ({ id: e.id, name: e.name })),
                noSubsessionExtensionIds: [...noSubsessionExtIds],
            });
        } catch (error) {
            return fail(c, error instanceof Error ? error.message : String(error), 500);
        }
    });

    // ── 群聊列表（单次 withAgentDocs 批量读 hub 全部非删除群会话 + TeamGroupDoc 摘要，消除 N+1 锁竞争）──
    app.get("/groups", async (c: Context) => {
        try {
            const ctx = getTeamChatContext();
            if (!ctx.agents.has(HUB_AGENT_ID)) {
                return reply(c, { groups: [] });
            }
            const groups = (await ctx.sessions.withAgentDocs(HUB_AGENT_ID, async (harness) => {
                const roots: ConversationId[] = [];
                let cursor: Cursor | undefined = undefined;
                for (;;) {
                    const page = await harness.commit((tx) => tx.scanConversations({}, 100, cursor), CTX);
                    for (const record of page.items) {
                        if (record.owner) continue;
                        roots.push(record.id);
                    }
                    cursor = page.next;
                    if (cursor === undefined) break;
                }
                const items: Array<{
                    shellSessionId: string;
                    name: string;
                    icon?: string;
                    memberCount: number;
                    members: Array<{ key: string; name: string; type: string }>;
                    executionMode: "sequential" | "parallel";
                    busy: boolean;
                    queueLength: number;
                    archived: boolean;
                    updatedAt: string;
                    _updatedMs: number;
                }> = [];
                for (const conversationId of roots) {
                    const meta = await ctx.sessions.readMeta(harness, conversationId, CTX);
                    if (!meta || meta.deleted) continue;
                    if (ctx.sessions.getOwnerSessionId(meta as { ownerSessionId?: string }, conversationId) !== String(conversationId)) continue;
                    const rawDoc = await harness.snapshot(TeamGroupDoc, conversationId, CTX);
                    if (!rawDoc) continue;
                    const state = normalizeGroupDoc(rawDoc as TeamGroupState);
                    const shellSessionId = encodeSessionId(HUB_AGENT_ID, conversationId);
                    const title = (typeof meta.title === "string" ? meta.title : "").trim();
                    const updatedMs = typeof meta.updatedAt === "number" ? meta.updatedAt : 0;
                    items.push({
                        shellSessionId,
                        name: title || shellSessionId,
                        ...(state.icon ? { icon: state.icon } : {}),
                        memberCount: state.members.length,
                        members: state.members.map((m) => ({ key: m.key, name: m.name, type: m.source.type })),
                        executionMode: state.executionMode === "parallel" ? "parallel" : "sequential",
                        busy: state.queue.length > 0,
                        queueLength: state.queue.length,
                        archived: Boolean(meta.archivedAt),
                        updatedAt: new Date(updatedMs).toISOString(),
                        _updatedMs: updatedMs,
                    });
                }
                return items
                    .sort((a, b) => b._updatedMs - a._updatedMs)
                    .map(({ _updatedMs: _, ...rest }) => rest);
            })) ?? [];
            return reply(c, { groups });
        } catch (error) {
            return fail(c, error instanceof Error ? error.message : String(error), 500);
        }
    });

    // ── 建群 ──
    app.post("/groups", async (c: Context) => {
        try {
            const body = await c.req.json<{
                name?: string;
                icon?: string | null;
                members?: GroupMemberInput[];
                bulletin?: string;
                defaultResponder?: { kind: string; memberKey?: string };
                executionMode?: GroupExecutionMode;
                defaultProvider?: string;
                defaultModel?: string;
                defaultThinkingLevel?: string;
            }>();
            if (body.name !== undefined && typeof body.name !== "string") return fail(c, "name 必须是字符串");
            if (body.bulletin !== undefined && typeof body.bulletin !== "string") return fail(c, "bulletin 必须是字符串");
            let parsedIcon: string | undefined;
            if (body.icon !== undefined && body.icon !== null && body.icon !== "") {
                if (typeof body.icon !== "string") return fail(c, "icon 必须是字符串或 null");
                const trimmedIcon = body.icon.trim();
                if (!trimmedIcon.startsWith("data:image/")) {
                    return fail(c, "icon 必须是 data:image/ 格式的 Data URL");
                }
                if (trimmedIcon.length > GROUP_ICON_MAX_CHARS) {
                    return fail(c, `群头像过大（上限 ${GROUP_ICON_MAX_CHARS} 字符）`);
                }
                parsedIcon = trimmedIcon;
            }
            const name = (body.name ?? "").trim();
            if (!name) return fail(c, "群名不能为空");
            if (name.length > GROUP_NAME_MAX_CHARS) {
                return fail(c, `群名超长（上限 ${GROUP_NAME_MAX_CHARS} 字符）`);
            }
            if (!Array.isArray(body.members) || body.members.length === 0) {
                return fail(c, "至少需要一个成员（members[0]=群主）");
            }
            if ((body.bulletin ?? "").length > BULLETIN_MAX_CHARS) {
                return fail(c, `群公告超长（上限 ${BULLETIN_MAX_CHARS} 字符）`);
            }
            const membersReason = invalidMembersReason(body.members);
            if (membersReason) return fail(c, membersReason);

            const modeReason = invalidExecutionModeReason(body.executionMode);
            if (modeReason) return fail(c, modeReason);

            let parsedResponder: DefaultResponder | undefined;
            if (body.defaultResponder !== undefined) {
                const normalized = normalizeMembers(body.members);
                const checked = parseDefaultResponder(body.defaultResponder, normalized);
                if ("error" in checked) return fail(c, checked.error);
                parsedResponder = checked.responder;
            }
            const defaultModelReason = invalidDefaultModelPairReason(body.defaultProvider, body.defaultModel);
            if (defaultModelReason) return fail(c, defaultModelReason);
            const thinkingReason = invalidThinkingLevelReason(body.defaultThinkingLevel, "defaultThinkingLevel");
            if (thinkingReason) return fail(c, thinkingReason);
            const result = await createGroupSpace({
                name,
                ...(parsedIcon !== undefined ? { icon: parsedIcon } : {}),
                members: body.members,
                bulletin: body.bulletin,
                ...(parsedResponder !== undefined ? { defaultResponder: parsedResponder } : {}),
                ...(body.executionMode !== undefined ? { executionMode: body.executionMode } : {}),
                defaultProvider: body.defaultProvider,
                defaultModel: body.defaultModel,
                defaultThinkingLevel: body.defaultThinkingLevel,
            });
            return reply(c, result);
        } catch (error) {
            return fail(c, error instanceof Error ? error.message : String(error), 500);
        }
    });

    // ── 群详情 ──
    app.get("/groups/:sessionId", async (c: Context) => {
        try {
            const sessionId = c.req.param("sessionId") ?? "";
            if (invalidSessionId(sessionId)) return fail(c, `群不存在: ${sessionId}`, 404);
            const detail = await readGroupDetail(sessionId);
            if (!detail) return fail(c, `群不存在: ${sessionId}`, 404);
            return reply(c, {
                shellSessionId: sessionId,
                name: detail.title,
                icon: detail.state.icon,
                members: detail.state.members,
                bulletin: detail.state.bulletin,
                defaultResponder: detail.state.defaultResponder,
                executionMode: detail.state.executionMode ?? "sequential",
                defaultProvider: detail.state.defaultProvider,
                defaultModel: detail.state.defaultModel,
                defaultThinkingLevel: detail.state.defaultThinkingLevel,
                queue: detail.state.queue,
            });
        } catch (error) {
            return fail(c, error instanceof Error ? error.message : String(error), 500);
        }
    });

    // ── 群设置变更（单事务原子读改写，防并发 PATCH 竞态覆盖）──
    app.patch("/groups/:sessionId", async (c: Context) => {
        try {
            const sessionId = c.req.param("sessionId") ?? "";
            if (invalidSessionId(sessionId)) return fail(c, `群不存在: ${sessionId}`, 404);
            const body = await c.req.json<{
                name?: string;
                members?: GroupMemberInput[];
                bulletin?: string;
                defaultResponder?: { kind: string; memberKey?: string };
                executionMode?: GroupExecutionMode;
                defaultProvider?: string | null;
                defaultModel?: string | null;
                defaultThinkingLevel?: string | null;
                icon?: string | null;
            }>();
            // 存在性门：snapshot 零写入确认群存在，防 tx.doc 凭空建幽灵 doc
            const exists = await readGroupDoc(sessionId);
            if (!exists) return fail(c, `群不存在: ${sessionId}`, 404);

            // 纯入参静态校验
            if (body.name !== undefined) {
                if (typeof body.name !== "string") return fail(c, "name 必须是字符串");
                const trimmedGroupName = body.name.trim();
                if (!trimmedGroupName) return fail(c, "群名不能为空");
                if (trimmedGroupName.length > GROUP_NAME_MAX_CHARS) {
                    return fail(c, `群名超长（上限 ${GROUP_NAME_MAX_CHARS} 字符）`);
                }
            }
            if (body.bulletin !== undefined && typeof body.bulletin !== "string") return fail(c, "bulletin 必须是字符串");
            if ((body.bulletin ?? "").length > BULLETIN_MAX_CHARS) {
                return fail(c, `群公告超长（上限 ${BULLETIN_MAX_CHARS} 字符）`);
            }
            if (body.icon !== undefined && body.icon !== null
                && (typeof body.icon !== "string"
                    || !body.icon.startsWith("data:image/")
                    || body.icon.length > GROUP_ICON_MAX_CHARS)) {
                return fail(c, `icon 必须是 data:image/ 前缀且 ≤${GROUP_ICON_MAX_CHARS} 字符的 dataURL（null 清除）`);
            }
            const modeReason = invalidExecutionModeReason(body.executionMode);
            if (modeReason) return fail(c, modeReason);
            const defaultModelReason = invalidDefaultModelPairReason(body.defaultProvider, body.defaultModel);
            if (defaultModelReason) return fail(c, defaultModelReason);
            const thinkingReason = invalidThinkingLevelReason(body.defaultThinkingLevel, "defaultThinkingLevel");
            if (thinkingReason) return fail(c, thinkingReason);
            if (Array.isArray(body.members)) {
                if (body.members.length === 0) return fail(c, "至少需要一个成员");
                const membersReason = invalidMembersReason(body.members);
                if (membersReason) return fail(c, membersReason);
            }

            // 单事务内读取最新状态 + 校验 responder + 应用全部变更
            let validationError: string | undefined;
            const removedPersistentConvIds: string[] = [];
            await getTeamChatContext().sessions.withSessionDocs(sessionId, async (harness, conversationId) => {
                await harness.commit(async (tx) => {
                    const gdoc = await tx.doc(TeamGroupDoc, conversationId);
                    const current = normalizeGroupDoc(gdoc);
                    const nextMembers = Array.isArray(body.members)
                        ? normalizeMembers(body.members)
                        : current.members;

                    let responder: DefaultResponder = current.defaultResponder;
                    if (body.defaultResponder !== undefined) {
                        const checked = parseDefaultResponder(body.defaultResponder, nextMembers);
                        if ("error" in checked) {
                            validationError = checked.error;
                            return undefined;
                        }
                        responder = checked.responder;
                    }
                    // 移除成员导致 responder 悬空 → 回退至新群主
                    if (responder.kind === "member") {
                        const targetKey = responder.memberKey;
                        if (!targetKey || !nextMembers.some((m) => m.key === targetKey)) {
                            responder = { kind: "member", memberKey: nextMembers[0]!.key };
                        }
                    }

                    const nextMemberKeys = new Set(nextMembers.map((m) => m.key));
                    const removedKeys = current.members.map((m) => m.key).filter((key) => !nextMemberKeys.has(key));

                    if (body.name !== undefined && body.name.trim()) {
                        await getTeamChatContext().sessions.patchMeta(tx, conversationId, {
                            title: body.name.trim(),
                            titleSet: true,
                        });
                    }
                    if (body.bulletin !== undefined) gdoc.bulletin = body.bulletin;
                    if (body.executionMode !== undefined) gdoc.executionMode = body.executionMode;
                    if (body.defaultProvider === null || body.defaultModel === null) {
                        delete gdoc.defaultProvider;
                        delete gdoc.defaultModel;
                    } else if (typeof body.defaultProvider === "string" && typeof body.defaultModel === "string") {
                        const p = body.defaultProvider.trim();
                        const m = body.defaultModel.trim();
                        if (p && m) {
                            gdoc.defaultProvider = p;
                            gdoc.defaultModel = m;
                        } else {
                            delete gdoc.defaultProvider;
                            delete gdoc.defaultModel;
                        }
                    }
                    if (body.defaultThinkingLevel === null) {
                        delete gdoc.defaultThinkingLevel;
                    } else if (typeof body.defaultThinkingLevel === "string") {
                        const t = body.defaultThinkingLevel.trim();
                        if (t) gdoc.defaultThinkingLevel = t;
                        else delete gdoc.defaultThinkingLevel;
                    }
                    if (body.icon === null) delete gdoc.icon;
                    else if (body.icon !== undefined) gdoc.icon = body.icon;
                    if (Array.isArray(body.members)) gdoc.members = nextMembers;
                    gdoc.defaultResponder = responder;
                    for (const key of removedKeys) {
                        const oldConv = gdoc.persistentSessions?.[key];
                        if (typeof oldConv === "string" && oldConv) {
                            removedPersistentConvIds.push(oldConv);
                        }
                        if (gdoc.persistentSessions) delete gdoc.persistentSessions[key];
                        if (gdoc.persistentWatermarks) delete gdoc.persistentWatermarks[key];
                    }
                    return undefined;
                }, CTX);
            });
            if (validationError) return fail(c, validationError);
            for (const convId of removedPersistentConvIds) {
                try {
                    await getTeamChatContext().sessions.abort(encodeSessionId(HUB_AGENT_ID, convId));
                } catch { /* best effort */ }
            }
            return reply(c, { ok: true });
        } catch (error) {
            return fail(c, error instanceof Error ? error.message : String(error), 500);
        }
    });

    // ── 重置单个 persistent 成员的长记忆与水位 ──
    app.post("/groups/:sessionId/members/:memberKey/reset", async (c: Context) => {
        try {
            const sessionId = c.req.param("sessionId") ?? "";
            const memberKey = c.req.param("memberKey") ?? "";
            if (invalidSessionId(sessionId) || !memberKey) return fail(c, `群不存在: ${sessionId}`, 404);
            const state = await readGroupDoc(sessionId);
            if (!state) return fail(c, `群不存在: ${sessionId}`, 404);
            if (!state.members.some((m) => m.key === memberKey)) {
                return fail(c, `成员不存在: ${memberKey}`, 404);
            }

            let oldConvId: string | undefined;
            await getTeamChatContext().sessions.withSessionDocs(sessionId, async (harness, conversationId) => {
                await harness.commit(async (tx) => {
                    const gdoc = await tx.doc(TeamGroupDoc, conversationId);
                    const prev = gdoc.persistentSessions?.[memberKey];
                    if (typeof prev === "string" && prev) {
                        oldConvId = prev;
                    }
                    if (gdoc.persistentSessions) delete gdoc.persistentSessions[memberKey];
                    if (gdoc.persistentWatermarks) delete gdoc.persistentWatermarks[memberKey];
                    return undefined;
                }, CTX);
            });

            if (oldConvId) {
                try {
                    await getTeamChatContext().sessions.abort(encodeSessionId(HUB_AGENT_ID, oldConvId));
                } catch { /* best effort */ }
            }
            return reply(c, { ok: true, memberKey, hadSession: Boolean(oldConvId) });
        } catch (error) {
            return fail(c, error instanceof Error ? error.message : String(error), 500);
        }
    });

    // ── 发消息：共享 dispatchGroupMessage（与 SessionDriver 同源）──
    app.post("/groups/:sessionId/messages", async (c: Context) => {
        try {
            const sessionId = c.req.param("sessionId") ?? "";
            if (invalidSessionId(sessionId)) return fail(c, `群不存在: ${sessionId}`, 404);
            const body = await c.req.json<{ text?: string; speaker?: string; requestId?: string }>();
            if (body.text !== undefined && typeof body.text !== "string") return fail(c, "text 必须是字符串");
            if (body.speaker !== undefined && typeof body.speaker !== "string") return fail(c, "speaker 必须是字符串");
            if (body.requestId !== undefined && typeof body.requestId !== "string") return fail(c, "requestId 必须是字符串");
            const result = await dispatchGroupMessage({
                sessionId,
                text: body.text ?? "",
                speaker: body.speaker,
                requestId: body.requestId,
            });
            if (!result.ok) return fail(c, result.error, result.status as never);
            if ("deduped" in result && result.deduped) return reply(c, { dispatched: true, deduped: true });
            if (!result.dispatched) return reply(c, { dispatched: false, reason: result.reason });
            return reply(c, {
                dispatched: true,
                taskId: result.taskId,
                shellSessionId: result.shellSessionId,
                picks: result.picks,
            });
        } catch (error) {
            getTeamChatContext().log.error(`[team-chat] POST messages failed: ${error}`);
            return fail(c, error instanceof Error ? error.message : String(error), 500);
        }
    });

    // ── 停止回合：支持默认停队首 / scope:"all" 清空全部队列 / 指定 taskId 取消单条 ──
    app.post("/groups/:sessionId/stop", async (c: Context) => {
        try {
            const sessionId = c.req.param("sessionId") ?? "";
            if (invalidSessionId(sessionId)) return fail(c, `群不存在: ${sessionId}`, 404);
            const state = await readGroupDoc(sessionId);
            if (!state) return fail(c, `群不存在: ${sessionId}`, 404);

            let scope: "current" | "all" = "current";
            let targetTaskId: string | undefined;
            const rawText = await c.req.text();
            if (rawText.trim()) {
                let parsed: { scope?: unknown; taskId?: unknown };
                try {
                    parsed = JSON.parse(rawText) as { scope?: unknown; taskId?: unknown };
                } catch {
                    return fail(c, "请求体必须是合法 JSON");
                }
                if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
                    return fail(c, "请求体必须是 JSON 对象");
                }
                if (parsed.scope !== undefined) {
                    if (parsed.scope !== "current" && parsed.scope !== "all") {
                        return fail(c, "scope 必须是 current 或 all");
                    }
                    scope = parsed.scope;
                }
                if (parsed.taskId !== undefined) {
                    if (typeof parsed.taskId !== "string" || !/^\d+$/.test(parsed.taskId.trim())) {
                        return fail(c, "taskId 必须是数字字符串");
                    }
                    targetTaskId = parsed.taskId.trim();
                }
            }

            if (state.queue.length === 0) return reply(c, { stopped: false, reason: "队列为空" });

            if (targetTaskId !== undefined) {
                const target = state.queue.find((item) => item.taskId === targetTaskId);
                if (!target) return reply(c, { stopped: false, reason: "任务不在队列中" });
                await getTeamChatContext().sessions.withSessionDocs(sessionId, async (harness) => {
                    await harness.abortTask(Number(target.taskId) as TaskId, CTX);
                });
                return reply(c, { stopped: true, taskId: target.taskId });
            }

            if (scope === "all") {
                // 倒序 abort：先停排队的后继任务再停队首，防止队首终态唤醒后继多跑一轮
                const taskIds = state.queue.map((item) => item.taskId);
                await getTeamChatContext().sessions.withSessionDocs(sessionId, async (harness) => {
                    for (let i = taskIds.length - 1; i >= 0; i -= 1) {
                        try {
                            await harness.abortTask(Number(taskIds[i]) as TaskId, CTX);
                        } catch (err) {
                            getTeamChatContext().log.warn(`[team-chat] stop all: abort ${taskIds[i]} failed: ${err}`, sessionId);
                        }
                    }
                });
                return reply(c, { stopped: true, taskId: taskIds[0], stoppedTaskIds: taskIds, count: taskIds.length });
            }

            const head = state.queue[0]!;
            await getTeamChatContext().sessions.withSessionDocs(sessionId, async (harness) => {
                await harness.abortTask(Number(head.taskId) as TaskId, CTX);
            });
            return reply(c, { stopped: true, taskId: head.taskId });
        } catch (error) {
            return fail(c, error instanceof Error ? error.message : String(error), 500);
        }
    });

    // ── 解散 ──
    app.delete("/groups/:sessionId", async (c: Context) => {
        try {
            const sessionId = c.req.param("sessionId") ?? "";
            if (invalidSessionId(sessionId)) return fail(c, `群不存在: ${sessionId}`, 404);
            const state = await readGroupDoc(sessionId);
            if (!state) return fail(c, `群不存在: ${sessionId}`, 404);
            await destroyGroupSpace(sessionId);
            return reply(c, { ok: true });
        } catch (error) {
            return fail(c, error instanceof Error ? error.message : String(error), 500);
        }
    });

    return app;
}
