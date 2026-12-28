import { defineExtension, type Extension, type ConversationId, type Harness } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import {
    reply, fail,
    encodeSessionId,

    type ExtensionActivation,
    type ExtensionContext,
} from "@seedagent/sdk";
import type { QuestionData, QuestionOption, QuestionPanel } from "./types.js";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Hono, type Context as RouteContext } from "hono";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";

const QuestionOptionSchema = Type.Object({
    label: Type.String({ description: "显示给用户看的选项标题。" }),
    // value 不强制必填：模型经常漏传，必填会导致整次 ask_question 调用被 schema 校验拦下。
    // 省略时由 normalizeQuestionOption 回退用 label 作为 value。
    value: Type.Optional(Type.String({ description: "用户选择该选项后回传给模型的稳定值（建议提供简短英文标识符）；省略时自动使用 label 作为 value。" })),
    description: Type.Optional(Type.String({ description: "选项下方的简短说明。" })),
});

const AskQuestionParamsSchema = Type.Object({
    question: Type.String({ minLength: 1, pattern: "\\S", description: "要问用户的单个问题。一次只问一个问题。" }),
    options: Type.Optional(Type.Array(QuestionOptionSchema, { description: "用户可选择的候选项；省略或空数组表示纯文本作答。" })),
    allowCustom: Type.Optional(Type.Boolean({ description: "是否允许用户输入自定义答案；默认 true。" })),
    customLabel: Type.Optional(Type.String({ description: "自定义输入区标签。" })),
});

function normalizeQuestionOption(value: unknown): QuestionOption | null {
    if (!value || typeof value !== "object") return null;
    const option = value as { label?: unknown; value?: unknown; description?: unknown };
    if (typeof option.label !== "string" || option.label.trim() === "") return null;
    const resolvedValue = typeof option.value === "string" && option.value.trim() !== ""
        ? option.value
        : option.label;
    const normalized: QuestionOption = {
        label: option.label,
        value: resolvedValue,
    };
    if (typeof option.description === "string" && option.description.trim() !== "") {
        normalized.description = option.description;
    }
    return normalized;
}

function normalizeQuestionData(value: unknown): QuestionData | null {
    if (!value || typeof value !== "object") return null;
    const input = value as {
        question?: unknown;
        options?: unknown;
        allowCustom?: unknown;
        customLabel?: unknown;
    };
    if (typeof input.question !== "string" || input.question.trim() === "") return null;

    const data: QuestionData = { question: input.question };
    if (Array.isArray(input.options)) {
        const options = input.options
            .map(normalizeQuestionOption)
            .filter((option): option is QuestionOption => option !== null);
        if (options.length > 0) {
            data.options = options;
        }
    }
    if (typeof input.allowCustom === "boolean") {
        data.allowCustom = input.allowCustom;
    }
    if (typeof input.customLabel === "string" && input.customLabel.trim() !== "") {
        data.customLabel = input.customLabel;
    }
    // 退化保护：既无有效选项、又禁用自定义输入 → 强制放开自定义输入。
    if (!data.options && data.allowCustom === false) {
        data.allowCustom = true;
    }
    return data;
}

const ASK_QUESTION_TOOL_NAME = "ask_question";
const ASK_QUESTION_TOOL_DESCRIPTION = "向用户提出一个需要交互回答的问题。每个 assistant 回合最多调用一次；若环境提供批量问卷类交互工具且需要同时询问多个问题时，优先一次性发起。工具参数是隐藏的结构化 JSON，不会写入文件。";

const KIND = "question:panel";
type Pending = QuestionPanel & { owner: string; branch: string; state: "pending" | "submitting" | "submitted"; answer?: string; attempt?: string };

export function activate(ctx: ExtensionContext): ExtensionActivation {
    const panels = new Map<string, Pending>();
    const allowed = (owner: string) => !ctx.agents.isExtensionDisabled(ctx.id) && !ctx.agents.isExtensionDisabled(ctx.id, owner);
    const available = () => {
        const own = ctx.agents.getExtensionCatalogGlobal().find(item => item.id === ctx.id);
        return own?.views.some(view => view.slot === "message-block" && view.match?.customTypes?.includes(KIND) && !!view.entry && existsSync(join(own.dirPath, view.entry)));
    };
    const current = (c: RouteContext) => {
        const session = c.req.query("sessionId");
        const row = session ? panels.get(session) : undefined;
        return row?.id === c.req.param("id") ? row : undefined;
    };
    const authenticated = (c: RouteContext) => {
        const principal = ctx.host.authPrincipal(c.req.raw);
        return Boolean(principal && ctx.host.isAuthPrincipalActive(principal));
    };
    const matchesCard = async (row: Pending, harness: Harness, branch: ConversationId, pending = false) => {
        if (String(branch) !== row.branch) return false;
        const conversation = await harness.conversation(branch, BACKGROUND_CONTEXT);
        if (!conversation) return false;
        let cursor: Parameters<typeof conversation.entries>[2];
        do {
            const page = await conversation.entries({}, 100, cursor, BACKGROUND_CONTEXT);
            for (const entry of page.items) {
                if (entry.kind === "pi.reset" || (pending && (entry.kind === "pi.user" || (entry.kind === "seed.message" && entry.data && typeof entry.data === "object" && !Array.isArray(entry.data) && entry.data.role === "user")))) return false;
                if (entry.kind === KIND && entry.data && typeof entry.data === "object" && !Array.isArray(entry.data)) {
                    const card = entry.data as Record<string, unknown>;
                    if (card.id === row.id && card.sessionId === row.sessionId) return true;
                }
            }
            cursor = page.next;
        } while (cursor !== undefined);
        return false;
    };
    const docked = (row: Pending) => ctx.sessions.withDockedBranchDocs(row.sessionId, (harness, branch) => matchesCard(row, harness, branch));
    const routes = new Hono();
    routes.get("/panels/:id", async c => {
        if (!authenticated(c)) return fail(c, "Unauthorized", 403);
        const row = current(c);
        if (!row || !available() || !(await docked(row)) || !authenticated(c) || !allowed(row.owner)) return reply(c, { state: "closed" });
        return reply(c, { state: row.state, answer: row.state === "submitted" ? row.answer : undefined });
    });
    routes.post("/panels/:id", async c => {
        if (!authenticated(c)) return fail(c, "Unauthorized", 403);
        const row = current(c);
        if (!row || !allowed(row.owner) || !available()) return fail(c, "Question has closed", 410);
        if (row.state === "submitted") return reply(c, { state: row.state, answer: row.answer });
        if (row.state !== "pending") return fail(c, "Question is being submitted", 409);
        let body: unknown;
        try { body = await c.req.json(); } catch { return fail(c, "Invalid answer", 400); }
        if (!body || typeof body !== "object" || Array.isArray(body)) return fail(c, "Invalid answer", 400);
        const input = body as { value?: unknown; customAnswer?: unknown };
        const option = typeof input.value === "string" ? row.options?.find(item => item.value === input.value) : undefined;
        const custom = typeof input.customAnswer === "string" && row.allowCustom !== false ? input.customAnswer.trim().slice(0, 4000) : "";
        if ((!option && !custom) || (option && custom)) return fail(c, "Select one answer", 400);
        const answer = option ? option.label : custom;
        const text = option ? `Question answered: Selected: ${option.label}${option.value === option.label ? "" : ` (${option.value})`}` : `Question answered: ${custom}`;
        // The idempotency key binds retries to the exact same answer.
        if (row.attempt && row.attempt !== text) return fail(c, "Retry the original answer", 409);
        if (current(c) !== row || row.state !== "pending") return fail(c, "Question has closed", 409);
        row.state = "submitting";
        const stale = new Error("Panel has closed");
        const canSubmit = async (harness: Harness, branch: ConversationId) =>
            await matchesCard(row, harness, branch, true) && authenticated(c) && allowed(row.owner) && available() && current(c) === row;
        try {
            if (!(await ctx.sessions.withDockedBranchDocs(row.sessionId, canSubmit))) throw stale;
            await ctx.sessions.steer(row.sessionId, text, {
                requestId: `question:${row.id}`,
                beforeSubmit: async (harness, branch) => {
                    if (!(await canSubmit(harness, branch))) throw stale;
                    row.answer = answer; row.attempt = text;
                },
            });
            row.state = "submitted";
            ctx.events.broadcast({ sessionId: row.sessionId, event: "ext.question_state", refreshMessages: "always", data: { id: row.id } });
            return reply(c, { state: row.state, answer });
        } catch (error) {
            if (error === stale) return fail(c, "Panel has closed", 410);
            ctx.log.warn(`[question] submit steer failed: ${error instanceof Error ? error.message : String(error)}`);
            return fail(c, "Could not submit answer", 500);
        } finally {
            if (row.state === "submitting") row.state = "pending";
        }
    });

    const extension: Extension = defineExtension({
        name: "question",
        tools: [{
            name: ASK_QUESTION_TOOL_NAME,
            description: ASK_QUESTION_TOOL_DESCRIPTION,
            parameters: AskQuestionParamsSchema,
            callers: ["model"],
            async execute(args, api, context) {
                const data = normalizeQuestionData(args);
                const owner = await ctx.sessions.readAgentId(api, context);
                if (!data || !owner || !allowed(owner) || !available()) {
                    return { output: [{ type: "text" as const, text: "Question could not be displayed. Ask in the normal conversation instead." }], details: { queued: false, question: data?.question ?? "" } };
                }
                const sessionId = encodeSessionId(owner, await ctx.sessions.resolveSessionScopeId(api, api.conversationId, context));
                const panel: QuestionPanel = { ...data, id: randomUUID(), sessionId };
                const row: Pending = { ...panel, owner, branch: String(api.conversationId), state: "pending" };
                try {
                    await api.commit(async tx => {
                        await tx.appendEntry(api.conversationId, { kind: KIND, data: JSON.parse(JSON.stringify(panel)) });
                    }, context);
                    panels.delete(sessionId);
                    panels.set(sessionId, row);
                    if (panels.size > 2048) panels.delete(panels.keys().next().value!);
                } catch (error) {
                    ctx.log.warn(`[question] panel append failed: ${error instanceof Error ? error.message : String(error)}`);
                    return { output: [{ type: "text" as const, text: "Question could not be displayed. Ask in the normal conversation instead." }], details: { queued: false, question: data.question } };
                }
                return {
                    output: [{ type: "text" as const, text: "Question queued. Wait for the user's answer before continuing." }],
                    details: { queued: true, question: data.question },
                    control: { terminate: true },
                };
            },
        }],
    });
    ctx.onDispose(() => panels.clear());
    return {
        extension,
        contributions: {
            displayableKinds: [KIND],
            interactiveTools: { [ASK_QUESTION_TOOL_NAME]: "提问" },
            toolCapabilities: { "interactive-single-choice": [ASK_QUESTION_TOOL_NAME] },
            eventNames: ["ext.question_state"],
        },
        server: { mountRoutes(app, basePath) { app.route(basePath, routes); } },
        hooks: { "session.delete": ({ sessionId }) => { panels.delete(sessionId); } },
    };
}
