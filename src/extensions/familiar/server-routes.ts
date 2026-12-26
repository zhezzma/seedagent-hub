/**
 * server-routes.ts — familiar 扩展 REST API（挂载于 /api/extensions/familiar/*）。
 */
import { manageFamiliarWake, refreshActivityTaskObservations } from "./activity-integration.js";
import { createFamiliarEventSource, listFamiliarEvents } from "./event-inbox.js";
import { changeEventSourceEnabled, handleExternalFamiliarEvent } from "./event-integration.js";
import { applyUpsertActivityTask, applyDeleteActivityTask } from "./activity-tasks.js";
import { readFamiliarWakePlans, type FamiliarWakeInput } from "./wake.js";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { FamiliarDocumentConflict,isFamiliarDocumentId,readFamiliarDocument,writeFamiliarDocument } from "./document-store.js";
import { fail, reply } from "@seedagent/sdk";
import { listAuthorizedModelGroups } from "../../shared/model-selection.js";
import {
    applyAppendStep,
    applyCreateActivity,
    applyDeleteActivity,
    applyUpdateActivity,
    mutateActivitiesState,
    sortActivities,
} from "./activity-store.js";
import {
    normalizeAvatarId,
    normalizeFamiliarName,
    normalizeMemoryModel,
    readFamiliarConfig,
    sanitizeCustomAvatar,
    writeFamiliarConfig,
} from "./config.js";
import { getFamiliarContext } from "./ctx.js";
import { removeFileFromLedger, resolveRegisteredFamiliarFile } from "./file-store.js";
import {
    listFamiliarMemoryRecords,
    readMemoryDoc,
    readMemoryOverview,
    searchFamiliarMemory,
} from "./memory-store.js";
import {
    createManualScene,
    deleteSceneToArchive,
    FamiliarSceneConflict,
    FamiliarSceneValidationError,
    listArchivedScenes,
    restoreArchivedScene,
    setSceneOrigin,
    updateManualScene,
} from "./scene-store.js";
import {
    enqueueSceneFromActivity,
    noteManualSceneDelete,
    triggerManualSceneOrganization,
} from "./scene-organizer.js";
import {
    broadcastFamiliarState,
    buildFamiliarStatePayload,
    clearFamiliarSessionHistory,
    collectFamiliarFiles,
    ensureFamiliarSession,
    isFamiliarSessionAlive,
    listUserFacingAgents,
    rebindFamiliarAgent,
    refreshFamiliarIdentity,
} from "./session-manager.js";
import type { ActivityStatus, ActivityStepKind, ActivityTaskStatus, ActivityTaskSource, FamiliarActivity, FamiliarConfig } from "./types.js";

async function readJsonBody(c: Context): Promise<Record<string, unknown>> {
    try {
        const parsed = await c.req.json();
        return parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : {};
    } catch {
        return {};
    }
}

function buildProfilePatch(body: Record<string, unknown>): Partial<FamiliarConfig> {
    const patch: Partial<FamiliarConfig> = {};
    if (typeof body.avatarId === "string") {
        patch.avatarId = normalizeAvatarId(body.avatarId);
    }
    if ("customAvatar" in body) {
        if (body.customAvatar === null || body.customAvatar === "") {
            patch.customAvatar = "";
            if (patch.avatarId === "custom") patch.avatarId = "owl";
        } else {
            const cleaned = sanitizeCustomAvatar(body.customAvatar);
            if (!cleaned) {
                throw new Error("自定义头像格式无效或超过 400KB 限制（须为 data:image/*）。");
            }
            patch.customAvatar = cleaned;
        }
    }
    if (typeof body.memorySyncEnabled === "boolean") {
        patch.memorySyncEnabled = body.memorySyncEnabled;
    }
    if ("memoryModel" in body) {
        patch.memoryModel = normalizeMemoryModel(body.memoryModel);
    }
    return patch;
}

export function createFamiliarRoutes(): Hono {
    const app = new Hono();

    /** GET /state — 完整状态快照（配置、独立活动、独立记忆概览、能力概览、可用 Agent 列表）。 */
    app.get("/state", async (c) => {
        try {
            const ctx = getFamiliarContext();
            await refreshActivityTaskObservations(ctx).catch(err => ctx.log.warn(`[familiar] task observation: ${String(err)}`));
            const payload = await buildFamiliarStatePayload({
                includeMemory: true,
                includeCapabilities: true,
            });
            return reply(c, payload);
        } catch (err) {
            return fail(c, err instanceof Error ? err.message : String(err), 500);
        }
    });

    /** POST /ensure — 唤醒或首次初始化陪伴精灵隐藏会话。 */
    app.post("/ensure", async (c) => {
        try {
            const body = await readJsonBody(c);
            const patch = buildProfilePatch(body);
            const agentId = typeof body.agentId === "string" ? body.agentId.trim() : undefined;
            const ensured = await ensureFamiliarSession({
                ...(agentId ? { agentId } : {}),
                ...(typeof body.name === "string" ? { name: normalizeFamiliarName(body.name) } : {}),
                ...(patch.avatarId !== undefined ? { avatarId: patch.avatarId } : {}),
                ...(patch.customAvatar !== undefined ? { customAvatar: patch.customAvatar } : {}),
            });
            const state = await buildFamiliarStatePayload({
                includeMemory: true,
                includeCapabilities: true,
            });
            return reply(c, {
                sessionId: ensured.sessionId,
                created: ensured.created,
                state,
            });
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            return fail(c, msg, 400);
        }
    });

    /** PATCH /profile — 更新名称、形象、行为准则或独立记忆开关（不改变绑定 Agent）。 */
    app.patch("/profile", async (c) => {
        try {
            const ctx = getFamiliarContext();
            const body = await readJsonBody(c);
            const patch = buildProfilePatch(body);
            const next = writeFamiliarConfig(patch, ctx);
            const state = await broadcastFamiliarState(ctx);
            return reply(c, { config: next, state });
        } catch (err) {
            return fail(c, err instanceof Error ? err.message : String(err), 400);
        }
    });

    /** POST /rebind — 显式换绑宿主 Agent（清空旧聊天会话并新建；独立记忆与活动保留）。 */
    app.post("/rebind", async (c) => {
        try {
            const body = await readJsonBody(c);
            const agentId = typeof body.agentId === "string" ? body.agentId.trim() : "";
            if (!agentId) {
                return fail(c, "请选择要绑定的目标智能体。", 400);
            }
            if (body.confirmClear !== true) {
                return fail(c, "切换绑定智能体会清空当前陪伴精灵聊天记录，请确认后再操作。", 400);
            }
            const extraPatch = buildProfilePatch(body);
            const result = await rebindFamiliarAgent(agentId, extraPatch);
            const state = await buildFamiliarStatePayload({
                includeMemory: true,
                includeCapabilities: true,
                rebound: true,
            });
            return reply(c, {
                sessionId: result.sessionId,
                oldSessionId: result.oldSessionId,
                config: result.config,
                state,
            });
        } catch (err) {
            return fail(c, err instanceof Error ? err.message : String(err), 400);
        }
    });

    /** POST /clear — 清空当前陪伴精灵聊天记录（保留绑定 Agent 及独立记忆与活动）。 */
    app.post("/clear", async (c) => {
        try {
            const body = await readJsonBody(c);
            if (body.confirmClear !== true) {
                return fail(c, "清空陪伴精灵聊天记录需要显式确认。", 400);
            }
            const result = await clearFamiliarSessionHistory();
            const state = await buildFamiliarStatePayload({
                includeMemory: true,
                includeCapabilities: true,
                rebound: true,
            });
            return reply(c, {
                sessionId: result.sessionId,
                oldSessionId: result.oldSessionId,
                config: result.config,
                state,
            });
        } catch (err) {
            return fail(c, err instanceof Error ? err.message : String(err), 400);
        }
    });

    /** GET /settings — 扩展设置弹窗读取。 */
    app.get("/settings", async (c) => {
        try {
            const ctx = getFamiliarContext();
            const config = readFamiliarConfig(ctx);
            const agents = listUserFacingAgents(ctx);
            const sessionExists = Boolean(config.boundAgentId && config.sessionId)
                ? await isFamiliarSessionAlive(config.sessionId, config.boundAgentId, ctx)
                : false;
            const memory = readMemoryOverview(ctx);
            const modelGroups = await listAuthorizedModelGroups(ctx.models, { type: "chat" });
            return reply(c, {
                config,
                agents,
                sessionExists,
                memory,
                modelGroups,
            });
        } catch (err) {
            return fail(c, err instanceof Error ? err.message : String(err), 500);
        }
    });

    /** PUT /settings — 扩展设置弹窗保存（若修改 boundAgentId，强制确认后清空旧聊天记录并换绑）。 */
    app.put("/settings", async (c) => {
        try {
            const ctx = getFamiliarContext();
            const body = await readJsonBody(c);
            const prev = readFamiliarConfig(ctx);
            const patch = buildProfilePatch(body);
            const requestedAgentId = typeof body.boundAgentId === "string" ? body.boundAgentId.trim() : prev.boundAgentId;

            const isSwitchingAgent = Boolean(requestedAgentId && prev.boundAgentId && requestedAgentId !== prev.boundAgentId);
            const isFirstBind = Boolean(requestedAgentId && !prev.boundAgentId);

            if (isSwitchingAgent) {
                if (body.confirmRebind !== true) {
                    return fail(c, "切换绑定智能体将清空陪伴精灵当前的聊天记录，请先确认。", 400);
                }
                const rebound = await rebindFamiliarAgent(requestedAgentId, patch, ctx);
                const state = await buildFamiliarStatePayload({ includeMemory: true, includeCapabilities: true, rebound: true }, ctx);
                const modelGroups = await listAuthorizedModelGroups(ctx.models, { type: "chat" });
                return reply(c, {
                    rebound: true,
                    sessionId: rebound.sessionId,
                    oldSessionId: rebound.oldSessionId,
                    config: rebound.config,
                    agents: state.agents,
                    sessionExists: state.sessionExists,
                    memory: state.memory,
                    modelGroups,
                });
            }

            if (isFirstBind) {
                const ensured = await ensureFamiliarSession(
                    {
                        agentId: requestedAgentId,
                        ...(patch.avatarId !== undefined ? { avatarId: patch.avatarId } : {}),
                        ...(patch.customAvatar !== undefined ? { customAvatar: patch.customAvatar } : {}),
                    },
                    ctx,
                );
                const extraConfigPatch: Partial<FamiliarConfig> = {};
                if (patch.memorySyncEnabled !== undefined) extraConfigPatch.memorySyncEnabled = patch.memorySyncEnabled;
                if ("memoryModel" in patch) extraConfigPatch.memoryModel = patch.memoryModel;
                if (Object.keys(extraConfigPatch).length > 0) {
                    writeFamiliarConfig(extraConfigPatch, ctx);
                }
                await broadcastFamiliarState(ctx);
                const full = await buildFamiliarStatePayload({ includeMemory: true, includeCapabilities: true }, ctx);
                const modelGroups = await listAuthorizedModelGroups(ctx.models, { type: "chat" });
                return reply(c, {
                    rebound: false,
                    sessionId: ensured.sessionId,
                    config: full.config,
                    agents: full.agents,
                    sessionExists: full.sessionExists,
                    memory: full.memory,
                    modelGroups,
                });
            }

            const updated = writeFamiliarConfig(patch, ctx);
            await broadcastFamiliarState(ctx);
            const full = await buildFamiliarStatePayload({ includeMemory: true, includeCapabilities: true }, ctx);
            const modelGroups = await listAuthorizedModelGroups(ctx.models, { type: "chat" });
            return reply(c, {
                rebound: false,
                sessionId: updated.sessionId,
                config: full.config,
                agents: full.agents,
                sessionExists: full.sessionExists,
                memory: full.memory,
                modelGroups,
            });
        } catch (err) {
            return fail(c, err instanceof Error ? err.message : String(err), 400);
        }
    });

    // ─── 独立活动面板 REST CRUD（脱离具体会话，随时可读写）────────────────────

    app.get("/activities", async (c) => {
        try {
            const ctx = getFamiliarContext();
            await refreshActivityTaskObservations(ctx).catch(err => ctx.log.warn(`[familiar] task observation: ${String(err)}`));
            const payload = await buildFamiliarStatePayload();
            return reply(c, {
                activities: payload.activities,
                counts: payload.counts,
                rev: payload.rev,
            });
        } catch (err) {
            return fail(c, err instanceof Error ? err.message : String(err), 500);
        }
    });

    app.post("/activities", async (c) => {
        try {
            const body = await readJsonBody(c);
            const title = typeof body.title === "string" ? body.title.trim() : "";
            if (!title) return fail(c, "活动标题不能为空。", 400);

            const ctx = getFamiliarContext();
            const { result: created } = await mutateActivitiesState((current) => {
                const { nextState, activity } = applyCreateActivity(current, {
                    title,
                    summary: typeof body.summary === "string" ? body.summary : undefined,
                    status: body.status as ActivityStatus | undefined,
                    attentionReason: typeof body.attentionReason === "string" ? body.attentionReason : undefined,
                    files: Array.isArray(body.files) ? (body.files as string[]) : undefined,
                    initialStepTitle: typeof body.stepTitle === "string" ? body.stepTitle : undefined,
                    initialStepDetail: typeof body.stepDetail === "string" ? body.stepDetail : undefined,
                });
                return { nextState, result: activity, changed: true };
            }, ctx);
            const state = await broadcastFamiliarState(ctx);
            return reply(c, { activity: created, activities: state.activities, counts: state.counts });
        } catch (err) {
            return fail(c, err instanceof Error ? err.message : String(err), 500);
        }
    });

    app.patch("/activities/:id", async (c) => {
        try {
            const id = c.req.param("id");
            const body = await readJsonBody(c);
            const ctx = getFamiliarContext();
            const { result: updated } = await mutateActivitiesState<FamiliarActivity | undefined>((current) => {
                const attentionReason =
                    body.attentionReason === null || body.attentionReason === ""
                        ? null
                        : typeof body.attentionReason === "string"
                            ? body.attentionReason
                            : undefined;
                const { nextState, activity } = applyUpdateActivity(current, {
                    id,
                    title: typeof body.title === "string" ? body.title : undefined,
                    status: body.status as ActivityStatus | undefined,
                    summary: typeof body.summary === "string" ? body.summary : undefined,
                    attentionReason,
                    files: Array.isArray(body.files) ? (body.files as string[]) : undefined,
                });
                return { nextState, result: activity, changed: Boolean(activity) };
            }, ctx);
            if (!updated) return fail(c, `未找到活动：${id}`, 404);
            if (updated.status === "completed") enqueueSceneFromActivity(ctx, updated);
            const state = await broadcastFamiliarState(ctx);
            return reply(c, { activity: updated, activities: sortActivities(state.activities), counts: state.counts });
        } catch (err) {
            return fail(c, err instanceof Error ? err.message : String(err), 500);
        }
    });

    app.post("/activities/:id/steps", async (c) => {
        try {
            const id = c.req.param("id");
            const body = await readJsonBody(c);
            const stepTitle = typeof body.title === "string" ? body.title.trim() : "";
            if (!stepTitle) return fail(c, "进度节点标题不能为空。", 400);

            const ctx = getFamiliarContext();
            const { result: updated } = await mutateActivitiesState<FamiliarActivity | undefined>((current) => {
                const { nextState, activity } = applyAppendStep(current, {
                    id,
                    stepTitle,
                    stepDetail: typeof body.detail === "string" ? body.detail : undefined,
                    stepKind: body.kind as ActivityStepKind | undefined,
                    status: body.status as ActivityStatus | undefined,
                    summary: typeof body.summary === "string" ? body.summary : undefined,
                    files: Array.isArray(body.files) ? (body.files as string[]) : undefined,
                });
                return { nextState, result: activity, changed: Boolean(activity) };
            }, ctx);
            if (!updated) return fail(c, `未找到活动：${id}`, 404);
            if (updated.status === "completed") enqueueSceneFromActivity(ctx, updated);
            const state = await broadcastFamiliarState(ctx);
            return reply(c, { activity: updated, activities: state.activities, counts: state.counts });
        } catch (err) {
            return fail(c, err instanceof Error ? err.message : String(err), 500);
        }
    });

    app.delete("/activities/:id", async (c) => {
        try {
            const id = c.req.param("id");
            const ctx = getFamiliarContext();
            const { result: deleted } = await mutateActivitiesState<boolean>((current) => {
                const r = applyDeleteActivity(current, id);
                return { nextState: r.nextState, result: r.deleted, changed: r.deleted };
            }, ctx);
            if (!deleted) return fail(c, `未找到活动：${id}`, 404);
            const state = await broadcastFamiliarState(ctx);
            return reply(c, { deleted: true, activities: state.activities, counts: state.counts });
        } catch (err) {
            return fail(c, err instanceof Error ? err.message : String(err), 500);
        }
    });

    app.put("/activities/:id/tasks/:taskId", async (c) => {
        try {
            const ctx = getFamiliarContext();
            const body = await readJsonBody(c);
            const { result: task } = await mutateActivitiesState(state => {
                const m = applyUpsertActivityTask(state, {
                    activityId: c.req.param("id"), taskId: c.req.param("taskId"),
                    title: typeof body.title === "string" ? body.title : undefined,
                    status: body.status as ActivityTaskStatus | undefined,
                    checkpoint: typeof body.checkpoint === "string" || body.checkpoint === null ? body.checkpoint : undefined,
                    nextStep: typeof body.nextStep === "string" || body.nextStep === null ? body.nextStep : undefined,
                    source: body.source as ActivityTaskSource | null | undefined,
                });
                return { ...m, result: m.task };
            }, ctx);
            if (!task) return fail(c, "活动不存在", 404);
            await refreshActivityTaskObservations(ctx).catch(err => ctx.log.warn(String(err)));
            const state = await broadcastFamiliarState(ctx);
            return reply(c, { task, activities: state.activities });
        } catch (err) { return fail(c, String(err), 400); }
    });
    app.delete("/activities/:id/tasks/:taskId", async (c) => {
        try {
            const ctx = getFamiliarContext();
            const { result: deleted } = await mutateActivitiesState(state => {
                const m = applyDeleteActivityTask(state, c.req.param("id"), c.req.param("taskId"));
                return { ...m, result: m.changed };
            }, ctx);
            if (!deleted) return fail(c, "任务不存在", 404);
            const state = await broadcastFamiliarState(ctx);
            return reply(c, { deleted, activities: state.activities });
        } catch (err) { return fail(c, String(err), 400); }
    });

    app.get("/events", (c) => {
        try { return reply(c, listFamiliarEvents(getFamiliarContext())); }
        catch (err) { return fail(c, String(err), 500); }
    });
    app.post("/event-sources", async (c) => {
        try { return reply(c, createFamiliarEventSource(getFamiliarContext(), await readJsonBody(c))); }
        catch (err) { return fail(c, String(err), 400); }
    });
    app.put("/event-sources/:id", async (c) => {
        try {
            const body = await readJsonBody(c);
            if (typeof body.enabled !== "boolean") return fail(c, "enabled must be boolean", 400);
            return reply(c, await changeEventSourceEnabled(getFamiliarContext(), c.req.param("id"), body.enabled));
        } catch (err) { return fail(c, String(err), 400); }
    });
    // Mounted only under the host-authenticated admin extension API, never publicPrefixes.
    app.post("/events", async (c) => {
        try {
            const body = await readJsonBody(c);
            const result = await handleExternalFamiliarEvent(getFamiliarContext(), body);
            return reply(c, { event: result.event, duplicate: result.duplicate }, result.duplicate ? 200 : 202);
        } catch (err) { return fail(c, String(err), 400); }
    });
    app.get("/wakes", (c) => {
        try { return reply(c, { plans: readFamiliarWakePlans() }); }
        catch (err) { return fail(c, String(err), 500); }
    });
    app.post("/wakes", async (c) => {
        try {
            const ctx = getFamiliarContext();
            const body = await readJsonBody(c);
            if (!["create", "pause", "resume", "cancel"].includes(String(body.action))) return fail(c, "未知唤醒操作", 400);
            const plans = await manageFamiliarWake(body as unknown as FamiliarWakeInput, ctx);
            await refreshActivityTaskObservations(ctx, true);
            await broadcastFamiliarState(ctx);
            return reply(c, { plans });
        } catch (err) { return fail(c, String(err), 400); }
    });

    // ─── 独立文件账本 ─────────────────────────────────────────────────────────

    app.get("/files", async (c) => {
        try {
            const files = await collectFamiliarFiles();
            return reply(c, { files });
        } catch (err) {
            return fail(c, err instanceof Error ? err.message : String(err), 500);
        }
    });

    app.get("/files/resolve", (c) => {
        try {
            return reply(c, resolveRegisteredFamiliarFile(c.req.query("path") ?? "", c.req.query("sessionId") ?? ""));
        } catch (err) {
            return fail(c, err instanceof Error ? err.message : String(err), 500);
        }
    });

    app.delete("/files", async (c) => {
        try {
            const target = c.req.query("path") ?? "";
            if (!target) return fail(c, "缺少文件路径参数。", 400);
            const files = await removeFileFromLedger(target);
            return reply(c, { files });
        } catch (err) {
            return fail(c, err instanceof Error ? err.message : String(err), 500);
        }
    });

    // ─── 独立长期记忆（<DATA_DIR>/extension-data/familiar/memory/）────────────

    app.get("/memory", async (c) => {
        try {
            return reply(c, readMemoryOverview());
        } catch (err) {
            return fail(c, err instanceof Error ? err.message : String(err), 500);
        }
    });

    app.get("/documents/:id", (c) => {
        try {
            const id = c.req.param("id");
            if (!isFamiliarDocumentId(id)) return fail(c,"Unknown familiar document",404);
            readFamiliarConfig();
            return reply(c,readFamiliarDocument(id));
        } catch (err) { return fail(c,err instanceof Error ? err.message : String(err),500); }
    });
    app.put("/documents/:id", bodyLimit({maxSize: 1024 * 1024}), async (c) => {
        try {
            const id = c.req.param("id");
            if (!isFamiliarDocumentId(id)) return fail(c,"Unknown familiar document",404);
            const body = await readJsonBody(c);
            if (typeof body.content !== "string" || typeof body.revision !== "string") return fail(c,"Content and revision are required",400);
            const ctx = getFamiliarContext();
            readFamiliarConfig(ctx);
            const saved = writeFamiliarDocument(id,body.content,body.revision,ctx);
            if (id === "identity") {
                // Document commit is authoritative. A best-effort projection cannot roll back a durable edit.
                try { await refreshFamiliarIdentity(ctx);
                } catch { ctx.log.warn("[familiar] identity saved; state refresh required"); }
            }
            return reply(c,saved);
        } catch (err) {
            return fail(c,err instanceof Error ? err.message : String(err),err instanceof FamiliarDocumentConflict ? 409 : 400);
        }
    });

    app.get("/memory/records", (c) => {
        try { return reply(c, { records: listFamiliarMemoryRecords() }); }
        catch (err) { return fail(c, String(err), 500); }
    });
    app.get("/memory/search", async (c) => {
        try {
            const q = (c.req.query("q") ?? "").trim();
            const limitRaw = Number(c.req.query("limit") ?? 10);
            const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : 10;
            const hits = q ? await searchFamiliarMemory(q, limit) : [];
            return reply(c, { query: q, hits });
        } catch (err) {
            return fail(c, err instanceof Error ? err.message : String(err), 500);
        }
    });

    app.get("/memory/doc", async (c) => {
        try {
            if (c.req.query("target") !== "scene") return fail(c, "Only historical scenes are available here", 400);
            const filename = c.req.query("filename");
            const doc = await readMemoryDoc("scene", filename);
            if (!doc.ok) return fail(c, doc.error, 400);
            return reply(c, doc);
        } catch (err) {
            return fail(c, err instanceof Error ? err.message : String(err), 500);
        }
    });

    // ─── 场景记忆管理（手工新建 / 编辑 / 钉住 / 归档删除 / 归档恢复 / 手动整理）──

    app.get("/memory/scenes/archive", (c) => {
        try {
            const ctx = getFamiliarContext();
            return reply(c, { archives: listArchivedScenes(ctx) });
        } catch (err) {
            return fail(c, err instanceof Error ? err.message : String(err), 500);
        }
    });

    app.post("/memory/scenes/archive/:archiveName/restore", async (c) => {
        try {
            const ctx = getFamiliarContext();
            const archiveName = c.req.param("archiveName");
            const scene = await restoreArchivedScene(archiveName, ctx);
            await broadcastFamiliarState(ctx, { includeMemory: true }).catch(() => {});
            return reply(c, { scene, memory: readMemoryOverview(ctx) });
        } catch (err) {
            const status = err instanceof FamiliarSceneConflict ? 409 : err instanceof FamiliarSceneValidationError ? 400 : 500;
            return fail(c, err instanceof Error ? err.message : String(err), status);
        }
    });

    app.post("/memory/scenes/organize", async (c) => {
        try {
            const ctx = getFamiliarContext();
            const res = await triggerManualSceneOrganization(ctx);
            if (res.started) {
                return reply(c, { started: true, reason: res.reason }, 202);
            }
            const status = res.reason === "already_running"
                ? 409
                : res.reason === "cooldown"
                    ? 429
                    : 400;
            const message = res.reason === "already_running"
                ? "Scene organization is already running"
                : res.reason === "cooldown"
                    ? "Scene organization is cooling down; try again shortly"
                    : res.reason === "no_input"
                        ? "No new memories, turns, or activities to organize"
                        : res.reason === "memory_disabled"
                            ? "Familiar memory sync is disabled"
                            : "No model available for scene organization";
            return fail(c, message, status);
        } catch (err) {
            return fail(c, err instanceof Error ? err.message : String(err), 500);
        }
    });

    app.post("/memory/scenes", bodyLimit({ maxSize: 128 * 1024 }), async (c) => {
        try {
            const ctx = getFamiliarContext();
            const body = await readJsonBody(c);
            const title = typeof body.title === "string" ? body.title : "";
            const content = typeof body.body === "string"
                ? body.body
                : typeof body.content === "string"
                    ? body.content
                    : "";
            const scene = await createManualScene({
                filename: typeof body.filename === "string" ? body.filename : undefined,
                title,
                topic: typeof body.topic === "string" ? body.topic : undefined,
                keywords: Array.isArray(body.keywords)
                    ? body.keywords.filter((x): x is string => typeof x === "string")
                    : typeof body.keywords === "string"
                        ? body.keywords
                        : undefined,
                summary: typeof body.summary === "string" ? body.summary : undefined,
                body: content,
            }, ctx);
            await broadcastFamiliarState(ctx, { includeMemory: true }).catch(() => {});
            return reply(c, { scene, memory: readMemoryOverview(ctx) }, 201);
        } catch (err) {
            const status = err instanceof FamiliarSceneConflict ? 409 : err instanceof FamiliarSceneValidationError ? 400 : 500;
            return fail(c, err instanceof Error ? err.message : String(err), status);
        }
    });

    app.put("/memory/scenes/:filename", bodyLimit({ maxSize: 128 * 1024 }), async (c) => {
        try {
            const ctx = getFamiliarContext();
            const filename = c.req.param("filename");
            const body = await readJsonBody(c);
            const revision = typeof body.revision === "string" ? body.revision : "";
            const content = typeof body.body === "string"
                ? body.body
                : typeof body.content === "string"
                    ? body.content
                    : "";
            const scene = await updateManualScene(filename, {
                revision,
                title: typeof body.title === "string" ? body.title : undefined,
                topic: typeof body.topic === "string" ? body.topic : undefined,
                keywords: Array.isArray(body.keywords)
                    ? body.keywords.filter((x): x is string => typeof x === "string")
                    : typeof body.keywords === "string"
                        ? body.keywords
                        : undefined,
                summary: typeof body.summary === "string" ? body.summary : undefined,
                body: content,
            }, ctx);
            await broadcastFamiliarState(ctx, { includeMemory: true }).catch(() => {});
            return reply(c, { scene, memory: readMemoryOverview(ctx) });
        } catch (err) {
            const status = err instanceof FamiliarSceneConflict ? 409 : err instanceof FamiliarSceneValidationError ? 400 : 500;
            return fail(c, err instanceof Error ? err.message : String(err), status);
        }
    });

    app.patch("/memory/scenes/:filename/origin", async (c) => {
        try {
            const ctx = getFamiliarContext();
            const filename = c.req.param("filename");
            const body = await readJsonBody(c);
            if (body.origin !== "auto" && body.origin !== "manual") {
                return fail(c, "origin must be 'auto' or 'manual'", 400);
            }
            const revision = typeof body.revision === "string" ? body.revision : "";
            const scene = await setSceneOrigin(filename, body.origin, revision, ctx);
            await broadcastFamiliarState(ctx, { includeMemory: true }).catch(() => {});
            return reply(c, { scene, memory: readMemoryOverview(ctx) });
        } catch (err) {
            const status = err instanceof FamiliarSceneConflict ? 409 : err instanceof FamiliarSceneValidationError ? 400 : 500;
            return fail(c, err instanceof Error ? err.message : String(err), status);
        }
    });

    app.delete("/memory/scenes/:filename", async (c) => {
        try {
            const ctx = getFamiliarContext();
            const filename = c.req.param("filename");
            const revision = c.req.query("revision") ?? undefined;
            const res = await deleteSceneToArchive(filename, {
                reason: "user_deleted",
                ...(revision ? { expectedRevision: revision } : {}),
            }, ctx);
            noteManualSceneDelete(ctx);
            await broadcastFamiliarState(ctx, { includeMemory: true }).catch(() => {});
            return reply(c, { deleted: true, archive: res.archive, memory: readMemoryOverview(ctx) });
        } catch (err) {
            const status = err instanceof FamiliarSceneConflict ? 409 : err instanceof FamiliarSceneValidationError ? 400 : 500;
            return fail(c, err instanceof Error ? err.message : String(err), status);
        }
    });

    return app;
}
