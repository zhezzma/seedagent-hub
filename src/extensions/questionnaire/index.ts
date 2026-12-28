/**
 * questionnaire 扩展（pi-durable 契约）——机制映射镜像 question：
 * 「control.terminate 工具 + execute 内 appendEntry 渲染 + steer 提交」。
 */
import { defineExtension, type Extension, type ConversationId, type Harness } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import {
    reply, fail,
    encodeSessionId, agentIdForSession,

    type ExtensionActivation,
    type ExtensionContext,
} from "@seedagent/sdk";
import {

    type QuestionnaireData,
    type QuestionnaireOption,
    type QuestionnaireQuestion,
    type QuestionnaireQuestionType,
    type QuestionnairePanel,
} from "./types.js";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Hono, type Context as RouteContext } from "hono";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";

const SHOW_QUESTIONNAIRE_TOOL_NAME = "show_questionnaire";

const QUESTION_TYPES: QuestionnaireQuestionType[] = ["single", "multi", "judge", "fill", "essay"];

const QuestionnaireOptionSchema = Type.Object({
    label: Type.String({ minLength: 1, description: "显示给用户看的选项标题。" }),
    value: Type.Optional(Type.String({ description: "用户选择该选项后回传给模型的稳定值（建议提供简短英文标识符）；省略时自动使用 label 作为 value。" })),
});

const QuestionnaireQuestionSchema = Type.Object({
    id: Type.String({ minLength: 1, pattern: "\\S", description: "题目唯一标识，answers/results 按它索引。" }),
    type: Type.String({
        enum: [...QUESTION_TYPES],
        description: "题型：single 单选、multi 多选、judge 判断（两个选项）、fill 短文本、essay 长文本。",
    }),
    text: Type.String({ minLength: 1, pattern: "\\S", description: "题干文本。" }),
    options: Type.Optional(Type.Array(QuestionnaireOptionSchema, { description: "single/multi/judge 必填；fill/essay 不需要。" })),
    result: Type.Optional(Type.String({ description: "判分回填文本；出新卷时留空，提交后写回判定结果。" })),
});

const ShowQuestionnaireParamsSchema = Type.Object({
    title: Type.String({ minLength: 1, pattern: "\\S", description: "问卷标题。" }),
    questions: Type.Array(QuestionnaireQuestionSchema, { minItems: 1, description: "题目列表，至少一题。" }),
    summaryText: Type.Optional(Type.String({ description: "问卷底部的处理摘要；判分后可填。" })),
    submitted: Type.Optional(Type.Boolean({ description: "提交后回写判分时置 true；出新卷时留空或 false。" })),
});

function normalizeQuestionnaireOption(value: unknown): QuestionnaireOption | null {
    if (!value || typeof value !== "object") return null;
    const option = value as { label?: unknown; value?: unknown };
    if (typeof option.label !== "string" || option.label.trim() === "") return null;
    const resolvedValue = typeof option.value === "string" && option.value.trim() !== ""
        ? option.value
        : option.label;
    return { label: option.label, value: resolvedValue };
}

function normalizeQuestion(value: unknown): QuestionnaireQuestion | null {
    if (!value || typeof value !== "object") return null;
    const input = value as {
        id?: unknown;
        type?: unknown;
        text?: unknown;
        options?: unknown;
        result?: unknown;
    };
    if (typeof input.id !== "string" || input.id.trim() === "") return null;
    if (typeof input.text !== "string" || input.text.trim() === "") return null;
    if (typeof input.type !== "string" || !QUESTION_TYPES.includes(input.type as QuestionnaireQuestionType)) return null;

    const question: QuestionnaireQuestion = {
        id: input.id,
        type: input.type as QuestionnaireQuestionType,
        text: input.text,
    };
    if (Array.isArray(input.options)) {
        const options = input.options
            .map(normalizeQuestionnaireOption)
            .filter((option): option is QuestionnaireOption => option !== null);
        if (options.length > 0) {
            question.options = options;
        }
    }
    if ((question.type === "single" || question.type === "multi" || question.type === "judge") && !question.options) {
        question.type = "fill";
    }
    if (typeof input.result === "string") {
        question.result = input.result;
    }
    return question;
}

function normalizeQuestionnaireData(value: unknown): QuestionnaireData | null {
    if (!value || typeof value !== "object") return null;
    const input = value as {
        title?: unknown;
        questions?: unknown;
        summaryText?: unknown;
        submitted?: unknown;
    };
    if (typeof input.title !== "string" || input.title.trim() === "") return null;
    if (!Array.isArray(input.questions)) return null;

    const questions = input.questions
        .map(normalizeQuestion)
        .filter((question): question is QuestionnaireQuestion => question !== null);
    if (questions.length === 0 || questions.length > 200 || new Set(questions.map(q => q.id)).size !== questions.length || questions.some(q => ["__proto__", "constructor", "prototype"].includes(q.id))) return null;

    const data: QuestionnaireData = { title: input.title, questions };
    if (typeof input.summaryText === "string") {
        data.summaryText = input.summaryText;
    }
    if (typeof input.submitted === "boolean") {
        data.submitted = input.submitted;
    }
    return data;
}

function isFreshQuestionnaire(data: QuestionnaireData | null): boolean {
    if (!data) return false;
    if (data.submitted) return false;
    return data.questions.every((question) => !question.result || question.result.trim() === "");
}

const SHOW_QUESTIONNAIRE_GUIDELINES = [
    "Use show_questionnaire when the user needs to answer multiple questions at once.",
    "Never call show_questionnaire more than once in the same assistant turn. Do not issue parallel or sequential show_questionnaire calls.",
    "Put all questions for the current turn into one questionnaire call; never split them across multiple calls.",
    "For a NEW questionnaire, call it as the final action of the turn and wait for the questionnaire submission before continuing.",
    "On new questionnaires leave each result empty and submitted false/omitted.",
    "After the user submits, re-call show_questionnaire with the same questions plus each result filled and submitted=true to grade in place. The backfill call does not end your turn: after it returns, continue normally (summarize the results, proceed with the task). Never wait for another questionnaire submission after backfilling — it will not come.",
    "Do not print the questionnaire JSON in normal assistant text; it belongs in the tool call.",
];
const SHOW_QUESTIONNAIRE_DESCRIPTION = [
    "生成或回填一份交互式问卷。每个 assistant 回合最多调用一次，当前需要询问的所有问题必须放进同一份问卷。工具参数是结构化 JSON，不写入文件。出新卷时 result 留空；用户提交后用同一工具回写每题 result/summaryText 并置 submitted=true，会就地回填到原面板。回填调用不会结束回合：工具返回后正常继续（总结判分、推进任务），不要再等 用户提交。",
    ...SHOW_QUESTIONNAIRE_GUIDELINES.map((g, i) => `${i + 1}. ${g}`),
].join("\n");

const KIND = "questionnaire:panel";
const RECEIPT = "questionnaire:submitted";
const GRADE = "questionnaire:graded";
type Answers = Record<string, string | string[]>;
type Pending = QuestionnairePanel & { owner: string; branch: string; state: "pending" | "submitting" | "submitted" | "graded"; answers?: Answers; grade?: QuestionnaireData };

function readAnswers(value: unknown, questions: QuestionnaireQuestion[]): Answers | undefined {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const raw = value as Record<string, unknown>, answers: Answers = Object.create(null);
    for (const q of questions) {
        if (q.id === "__proto__" || q.id === "constructor" || q.id === "prototype") return;
        const answer = raw[q.id];
        if (q.type === "fill" || q.type === "essay") {
            if (answer !== undefined && typeof answer !== "string") return;
            answers[q.id] = typeof answer === "string" ? answer.slice(0, 4000) : "";
        } else {
            const values = answer === undefined ? [] : Array.isArray(answer) ? answer : [answer];
            if (values.length > 200 || (q.type !== "multi" && values.length > 1) || !values.every(v => typeof v === "string" && q.options?.some(o => o.value === v))) return;
            answers[q.id] = [...new Set(values as string[])];
        }
    }
    return answers;
}

export function activate(ctx: ExtensionContext): ExtensionActivation {
    const panels = new Map<string, Pending>();
    const allowed = (owner: string) => !ctx.agents.isExtensionDisabled(ctx.id) && !ctx.agents.isExtensionDisabled(ctx.id, owner);
    const available = () => {
        const own = ctx.agents.getExtensionCatalogGlobal().find(item => item.id === ctx.id);
        return own?.views.some(view => view.slot === "message-block" && view.match?.customTypes?.includes(KIND) && !!view.entry && existsSync(join(own.dirPath, view.entry)));
    };
    const authenticated = (c: RouteContext) => {
        const principal = ctx.host.authPrincipal(c.req.raw);
        return Boolean(principal && ctx.host.isAuthPrincipalActive(principal));
    };
    const current = (c: RouteContext) => {
        const session = c.req.query("sessionId");
        const row = session ? panels.get(session) : undefined;
        return row?.id === c.req.param("id") ? row : undefined;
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
    const payload = (row: Pending) => ({
        state: row.state,
        answers: row.state === "submitted" || row.state === "graded" ? row.answers : undefined,
        grade: row.grade,
    });

    // Existing session transcript is authoritative for completed cards after restart.
    // Read only the requested card's own status/grade entries on the docked branch.
    async function historical(sessionId: string, id: string) {
        return ctx.sessions.withDockedBranchDocs(sessionId, async (harness, branch) => {
            const conversation = await harness.conversation(branch, BACKGROUND_CONTEXT);
            if (!conversation) return;
            let cursor: Parameters<typeof conversation.entries>[2];
            let grade: QuestionnaireData | undefined, answers: Answers | undefined;
            do {
                const page = await conversation.entries({}, 100, cursor, BACKGROUND_CONTEXT);
                for (const entry of page.items) {
                    if (entry.kind === "pi.reset") return;
                    if (!entry.data || typeof entry.data !== "object" || Array.isArray(entry.data)) continue;
                    const record = entry.data as Record<string, unknown>;
                    if (record.id !== id) continue;
                    if (entry.kind === GRADE && !grade) { grade = record.grade as QuestionnaireData; answers ??= record.answers as Answers; }
                    if (entry.kind === RECEIPT && !answers) answers = record.answers as Answers;
                    if (entry.kind === KIND && record.sessionId === sessionId) {
                        return { state: grade ? "graded" : answers ? "submitted" : "closed", grade, answers };
                    }
                }
                cursor = page.next;
            } while (cursor !== undefined);
        });
    }

    const routes = new Hono();
    routes.get("/panels/:id", async c => {
        if (!authenticated(c)) return fail(c, "Unauthorized", 403);
        const sessionId = c.req.query("sessionId") ?? "";
        const owner = agentIdForSession(sessionId);
        if (!owner || !allowed(owner) || !(await ctx.sessions.exists(sessionId))) return fail(c, "Questionnaire unavailable", 404);
        const row = current(c);
        if (row && available() && await docked(row) && authenticated(c) && allowed(row.owner)) return reply(c, payload(row));
        const found = await historical(sessionId, c.req.param("id"));
        if (!authenticated(c) || !allowed(owner)) return fail(c, "Questionnaire unavailable", 403);
        return reply(c, found ?? { state: "closed" });
    });
    routes.post("/panels/:id", async c => {
        if (!authenticated(c)) return fail(c, "Unauthorized", 403);
        const row = current(c);
        if (!row || !allowed(row.owner) || !available()) return fail(c, "Questionnaire has closed", 410);
        if (row.state === "submitted" || row.state === "graded") return reply(c, payload(row));
        if (row.state !== "pending") return fail(c, "Questionnaire is being submitted", 409);
        let body: unknown;
        try { body = await c.req.json(); } catch { return fail(c, "Invalid answers", 400); }
        const answers = readAnswers((body as {answers?:unknown})?.answers, row.questions);
        if (!answers) return fail(c, "Invalid answers", 400);
        if (row.answers && JSON.stringify(row.answers) !== JSON.stringify(answers)) return fail(c, "Retry the original answers", 409);
        if (current(c) !== row || row.state !== "pending") return fail(c, "Questionnaire has closed", 409);
        row.state = "submitting";
        const stale = new Error("Panel has closed");
        const canSubmit = async (harness: Harness, branch: ConversationId) =>
            await matchesCard(row, harness, branch, true) && authenticated(c) && allowed(row.owner) && available() && current(c) === row;
        try {
            if (!(await ctx.sessions.withDockedBranchDocs(row.sessionId, canSubmit))) throw stale;
            await ctx.sessions.steer(row.sessionId, `Questionnaire submitted: ${JSON.stringify({ answers })}`, {
                requestId: `questionnaire:${row.id}`,
                beforeSubmit: async (harness, branch) => {
                    if (!(await canSubmit(harness, branch))) throw stale;
                    // An immediate grading call can address this submitted panel.
                    row.answers = answers;
                },
            });
            if (!row.grade) row.state = "submitted";
            try {
                await ctx.sessions.postCustomEntry(row.owner, Number(row.branch) as ConversationId, RECEIPT, JSON.parse(JSON.stringify({ id: row.id, answers })));
            } catch (error) {
                ctx.log.warn(`[questionnaire] receipt append failed: ${String(error)}`);
            }
            ctx.events.broadcast({ sessionId: row.sessionId, event: "ext.questionnaire_state", refreshMessages: "always", data: { id: row.id } });
            return reply(c, payload(row));
        } catch (error) {
            if (error === stale) return fail(c, "Panel has closed", 410);
            ctx.log.warn(`[questionnaire] submit steer failed: ${String(error)}`);
            return fail(c, "Could not submit questionnaire", 500);
        } finally {
            if (row.state === "submitting") row.state = "pending";
        }
    });

    const extension: Extension = defineExtension({
        name: "questionnaire",
        tools: [{
            name: SHOW_QUESTIONNAIRE_TOOL_NAME,
            description: SHOW_QUESTIONNAIRE_DESCRIPTION,
            parameters: ShowQuestionnaireParamsSchema,
            callers: ["model"],
            async execute(args, api, context) {
                const data = normalizeQuestionnaireData(args);
                const title = data?.title ?? "";
                const owner = await ctx.sessions.readAgentId(api, context);
                const unavailable = () => ({ output: [{ type: "text" as const, text: "Questionnaire panel unavailable. Continue in the normal conversation." }], details: { queued: false, graded: false, title } });
                if (!data || !owner || !allowed(owner) || !available()) return unavailable();
                const sessionId = encodeSessionId(owner, await ctx.sessions.resolveSessionScopeId(api, api.conversationId, context));
                if (!isFreshQuestionnaire(data)) {
                    const row = panels.get(sessionId);
                    if (!row || row.branch !== String(api.conversationId) || !row.answers || (row.state !== "submitted" && row.state !== "submitting" && row.state !== "graded")) return unavailable();
                    // Do not replace questions or available options during grading.
                    const grade: QuestionnaireData = {
                        title: row.title, submitted: true, summaryText: data.summaryText,
                        questions: row.questions.map(q => ({ ...q, result: data.questions.find(item => item.id === q.id)?.result ?? "" })),
                    };
                    try {
                        await api.commit(async tx => {
                            await tx.appendEntry(api.conversationId, { kind: GRADE, data: JSON.parse(JSON.stringify({ id: row.id, grade, answers: row.answers })) });
                        }, context);
                        row.grade = grade; row.state = "graded";
                        ctx.events.broadcast({ sessionId, event: "ext.questionnaire_state", refreshMessages: "always", data: { id: row.id } });
                    } catch (error) { ctx.log.warn(`[questionnaire] grade append failed: ${String(error)}`); return unavailable(); }
                    return { output: [{ type: "text" as const, text: "Questionnaire graded and updated in place. Do not wait for another submission; continue normally." }], details: { queued: false, graded: true, title } };
                }
                const panel: QuestionnairePanel = { ...data, id: randomUUID(), sessionId };
                const row: Pending = { ...panel, owner, branch: String(api.conversationId), state: "pending" };
                try {
                    await api.commit(async tx => { await tx.appendEntry(api.conversationId, { kind: KIND, data: JSON.parse(JSON.stringify(panel)) }); }, context);
                    panels.delete(sessionId); panels.set(sessionId, row);
                    if (panels.size > 2048) panels.delete(panels.keys().next().value!);
                } catch (error) { ctx.log.warn(`[questionnaire] panel append failed: ${String(error)}`); return unavailable(); }
                return { output: [{type:"text" as const,text:"Questionnaire queued. Wait for the user's submission before continuing."}], details:{queued:true,graded:false,title}, control:{terminate:true} };
            },
        }],
    });
    ctx.onDispose(() => panels.clear());
    return {
        extension,
        contributions: {
            displayableKinds: [KIND],
            eventNames: ["ext.questionnaire_state"],
            interactiveTools: { [SHOW_QUESTIONNAIRE_TOOL_NAME]: "问卷" },
        },
        server: { mountRoutes(app, basePath) { app.route(basePath, routes); } },
        hooks: { "session.delete": ({ sessionId }) => { panels.delete(sessionId); } },
    };
}
