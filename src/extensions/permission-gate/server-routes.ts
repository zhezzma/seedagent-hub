/**
 * permission-gate 会话模式 HTTP 路由（Task 3）+ 创建期应用器 + 共享读写缝。
 *
 * 挂载点：/api/extensions/permission-gate/:sessionId/mode（GET 读 / POST 写）；
 * 注册入口见本目录 routes.ts（goal 控制路由同款 mountRoutes）。
 *
 * 设计要点：
 * - POST **无 busy 门禁**（2026-10-20 拍板）：运行中切到 full 解卡是主用例。
 * - 会话存在性先验 SeedMeta（tx.doc 访回即创建，不能作存在判据——
 *   updateSessionFlags 同款）；缺失 → 404。
 * - mode doc 锚定会话根：URL sessionId 即根（decodeSessionId 直出根 cid），
 *   与子代理父链读（index.ts）落在同一份 doc。
 * - 一切写经 sessionOps.withAgentDocs（HTTP 侧），hook 上下文零写（形态红线）。
 * - `applySessionPermissionMode`：新会话首条消息体（POST /chat 携带
 *   permissionMode，模型/思考级别覆盖同款链路）在 prompt 前落账——
 *   首轮 tool call 即读到所选档，无「创建后补切」竞态窗口。
 * - `readSessionPermissionMode`：GET /mode 与 /permission 命令（index.ts 的
 *   commands 导出）共读的会话档快照（无 doc → autonomous）。
 */
import { Hono, type Context } from "hono";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { decodeSessionId, fail, reply, type ExtensionSessionsDomain } from "@seedagent/sdk";
import { handlePermissionSubmit, pendingPermissionIds, permissionStatus } from "./pending.js";
import { PERMISSION_MODES, PermissionModeDoc, type PermissionMode } from "./mode.js";

let configuredSessions: Pick<ExtensionSessionsDomain, "withAgentDocs" | "readMeta"> | undefined;

export function configurePermissionServerRoutes(
    sessions: Pick<ExtensionSessionsDomain, "withAgentDocs" | "readMeta">,
): void {
    configuredSessions = sessions;
}

export type ApplyModeResult = "ok" | "invalid" | "no-session" | "no-agent";

/** 读结果：档位对象，或与 ApplyModeResult 同词的失败态。 */
export type ReadModeResult = { mode: PermissionMode } | "invalid" | "no-session" | "no-agent";

/**
 * 会话模式读取器（GET /:sessionId/mode 与 /permission 命令共用）：
 * SeedMeta 存在性先验 + mode doc 快照；无 doc / 旧库 → autonomous。
 */
export async function readSessionPermissionMode(sessionId: string): Promise<ReadModeResult> {
    const ref = decodeSessionId(sessionId);
    if (!ref) return "invalid";
    if (!configuredSessions) return "no-agent";
    let mode: PermissionMode = "autonomous";
    const result = await configuredSessions.withAgentDocs(ref.agentId, async harness => {
        if (!(await configuredSessions!.readMeta(harness, ref.conversationId as ConversationId, BACKGROUND_CONTEXT))) {
            return "no-session" as const;
        }
        const doc = await harness.snapshot(PermissionModeDoc, ref.conversationId as ConversationId, BACKGROUND_CONTEXT);
        mode = PERMISSION_MODES.includes(doc?.mode as PermissionMode) ? (doc!.mode as PermissionMode) : "autonomous";
        return "ok" as const;
    });
    if (result === "no-session") return "no-session";
    if (result === undefined) return "no-agent";
    return { mode };
}

/**
 * 会话模式应用器（HTTP 侧唯一写路径）：
 * 三档白名单校验 + SeedMeta 存在性先验 + mode doc 落账。
 * 供本文件 POST 路由、/chat 首条消息体覆盖、/permission 命令共用。
 */
export async function applySessionPermissionMode(sessionId: string, mode: string): Promise<ApplyModeResult> {
    const ref = decodeSessionId(sessionId);
    if (!ref || !PERMISSION_MODES.includes(mode as PermissionMode)) return "invalid";
    if (!configuredSessions) return "no-agent";
    const result = await configuredSessions.withAgentDocs(ref.agentId, async harness => {
        if (!(await configuredSessions!.readMeta(harness, ref.conversationId as ConversationId, BACKGROUND_CONTEXT))) {
            return "no-session" as const;
        }
        await harness.commit(async tx => {
            const doc = await tx.doc(PermissionModeDoc, ref.conversationId as ConversationId);
            doc.mode = mode as PermissionMode;
        }, BACKGROUND_CONTEXT);
        return "ok" as const;
    });
    return result ?? "no-agent";
}

export function createPermissionModeRoutes(): Hono {
    const app = new Hono();

    /** GET /:sessionId/mode — 当前模式（无 doc / 旧库 → autonomous）；读链经
     *  readSessionPermissionMode（与 /permission 命令共读）。 */
    app.get("/:sessionId/mode", async (c: Context) => {
        const sessionId = c.req.param("sessionId")!;
        try {
            const result = await readSessionPermissionMode(sessionId);
            if (result === "invalid") return fail(c, "Invalid session id", 400);
            if (result === "no-session") return fail(c, "Session not found", 404);
            if (result === "no-agent") return fail(c, "Agent not available", 404);
            return reply(c, { mode: result.mode });
        } catch (error) {
            return fail(c, error instanceof Error ? error.message : String(error), 500);
        }
    });

    /** POST /:sessionId/mode — 切档（body: { mode }；三档白名单，无 busy 门禁）。 */
    app.post("/:sessionId/mode", async (c: Context) => {
        const sessionId = c.req.param("sessionId")!;
        let mode: PermissionMode | undefined;
        try {
            const body = (await c.req.json()) as { mode?: unknown };
            mode = PERMISSION_MODES.find(m => m === body.mode);
        } catch {
            return fail(c, "Invalid JSON body", 400);
        }
        if (!mode) return fail(c, "mode must be one of: careful, autonomous, full", 400);
        try {
            const result = await applySessionPermissionMode(sessionId, mode);
            if (result === "invalid") return fail(c, "mode must be one of: careful, autonomous, full", 400);
            if (result === "no-session" || result === "no-agent") return fail(c, "Session not found", 404);
            return reply(c, { mode });
        } catch (error) {
            return fail(c, error instanceof Error ? error.message : String(error), 500);
        }
    });

    return app;
}

/** Host scope middleware resolves /sessions/:sessionId; the pending map also binds each request to that session. */
export function createPermissionRequestRoutes(): Hono {
    const app = new Hono();
    app.get("/sessions/:sessionId/interactions", c => {
        const sessionId = c.req.param("sessionId");
        if (!decodeSessionId(sessionId)) return fail(c, "Invalid session id", 400);
        return reply(c, { pending: pendingPermissionIds(sessionId) });
    });
    const path = "/sessions/:sessionId/permissions/:requestId";
    app.get(path, c => {
        const sessionId = c.req.param("sessionId");
        if (!decodeSessionId(sessionId)) return fail(c, "Invalid session id", 400);
        return reply(c, permissionStatus(sessionId, c.req.param("requestId")));
    });
    app.post(path, async c => {
        const sessionId = c.req.param("sessionId");
        if (!decodeSessionId(sessionId)) return fail(c, "Invalid session id", 400);
        let body: Record<string, unknown>;
        try {
            const value: unknown = await c.req.json();
            if (!value || typeof value !== "object" || Array.isArray(value)) return fail(c, "Invalid JSON body", 400);
            body = value as Record<string, unknown>;
        } catch { return fail(c, "Invalid JSON body", 400); }
        const decision = body.decision;
        if (decision !== "allow-once" && decision !== "allow-session" && decision !== "deny" && decision !== "cancel") {
            return fail(c, "Invalid permission decision", 400);
        }
        return reply(c, await handlePermissionSubmit(sessionId, c.req.param("requestId"), decision, body.note));
    });
    return app;
}