import { defineExtension, type Extension, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { encodeSessionId, type ExtensionActivation, type ExtensionContext } from "@seedagent/sdk";
import { randomUUID } from "node:crypto";
import { createInteractionPanels } from "../../shared/interaction-panels.js";
import { isRecord } from "../../shared/record.js";
import type { QuestionnaireData, QuestionnaireOption, QuestionnaireQuestion, QuestionnaireQuestionType, QuestionnairePanel } from "./types.js";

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
    panelId: Type.Optional(Type.String({ minLength: 1, description: "回填必填，取自 Questionnaire submitted 的 panelId。新问卷不要传。" })),
    revokePanelId: Type.Optional(Type.String({ minLength: 1, description: "仅撤销未提交的问卷时传入其 panelId，不要传其他参数。" })),
    title: Type.Optional(Type.String({ minLength: 1, pattern: "\\S", description: "新建或回填必填：问卷标题。" })),
    questions: Type.Optional(Type.Array(QuestionnaireQuestionSchema, { minItems: 1, description: "新建或回填必填：题目列表，至少一题。" })),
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
    "After the user submits, re-call show_questionnaire with the exact panelId from Questionnaire submitted, the same questions plus each result filled and submitted=true to grade in place. The backfill call does not end your turn: after it returns, continue normally (summarize the results, proceed with the task). Never wait for another questionnaire submission after backfilling — it will not come.",
    "Do not print the questionnaire JSON in normal assistant text; it belongs in the tool call.",
];
const SHOW_QUESTIONNAIRE_DESCRIPTION = [
    "生成或回填一份交互式问卷。每个 assistant 回合最多调用一次，当前需要询问的所有问题必须放进同一份问卷。工具参数是结构化 JSON，不写入文件。出新卷时 result 留空；消息穿插不代表已回答。用户提交后用同一工具带上原 panelId 回写每题 result/summaryText 并置 submitted=true，会就地回填到原面板。回填调用不会结束回合：工具返回后正常继续（总结判分、推进任务），不要再等 用户提交。",
    ...SHOW_QUESTIONNAIRE_GUIDELINES.map((g, i) => `${i + 1}. ${g}`),
].join("\n");

const KIND = "questionnaire:panel";
const SUBMITTED = "questionnaire:submitted";
const GRADE = "questionnaire:graded";
type Answers = Record<string, string | string[]>;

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
    const event = "ext.questionnaire_state";
    const panels = createInteractionPanels<QuestionnairePanel>(ctx, {
        kind: KIND, event, title: panel => panel.title,
        answer(panel, input) {
            const answers = readAnswers(input.answers, panel.questions);
            if (!answers) return;
            const questions = panel.questions.map(({ id, text, type, options }) => ({ id, text, type, options }));
            const text = "Questionnaire submitted: " + JSON.stringify({ panelId: panel.id, title: panel.title, questions, answers });
            const count = Object.values(answers).filter(value => value.length > 0).length;
            return { text, content: `已提交问卷 · 已答 ${count}/${questions.length} 题`, receipt: { answers } };
        },
        legacyStatus(kind, data) {
            if (kind === SUBMITTED) return { state: "submitted", receipt: { answers: data.answers } };
            if (kind === GRADE) return { state: "graded", grade: data.grade, receipt: { answers: data.answers } };
            return undefined;
        },
    });
    const extension: Extension = defineExtension({
        name: "questionnaire",
        tools: [{
            name: SHOW_QUESTIONNAIRE_TOOL_NAME, description: SHOW_QUESTIONNAIRE_DESCRIPTION,
            parameters: ShowQuestionnaireParamsSchema, callers: ["model"],
            async execute(args, api, context): Promise<ToolExecutionResult> {
                const data = normalizeQuestionnaireData(args);
                const title = data?.title ?? "";
                const owner = await ctx.sessions.readAgentId(api, context);
                const unavailable = () => ({ output: [{ type: "text" as const, text: "Questionnaire unavailable. For grading, supply the submitted panelId and original questions. Do not create a replacement questionnaire." }], details: { queued: false, graded: false, title } });
                if (!owner || !panels.allowed(owner) || !isRecord(args)) return unavailable();
                const sessionId = encodeSessionId(owner, await ctx.sessions.resolveSessionScopeId(api, api.conversationId, context));
                if (args.revokePanelId !== undefined) {
                    const revoked = Object.keys(args).length === 1 && typeof args.revokePanelId === "string" && await panels.revoke(api, context, sessionId, args.revokePanelId);
                    return { output: [{ type: "text" as const, text: revoked ? "Questionnaire revoked." : "Not revoked. Specify only the pending questionnaire's panelId." }], details: { queued: false, revoked } };
                }
                if (!data) return unavailable();
                if (!isFreshQuestionnaire(data) || args.panelId !== undefined) {
                    const id = args.panelId;
                    if (typeof id !== "string" || !id || !data.submitted) return unavailable();
                    try {
                        const graded = await api.commit(async tx => {
                            const [card] = await panels.cards(tx, api.conversationId, sessionId, id);
                            if (!card || (card.status.state !== "submitted" && card.status.state !== "graded")) return false;
                            const { panel, status } = card;
                            if (!isRecord(status.receipt) || !isRecord(status.receipt.answers)) return false;
                            const results = new Map(data.questions.map(q => [q.id, q]));
                            if (title !== panel.title || results.size !== panel.questions.length ||
                                panel.questions.some(q => results.get(q.id)?.text !== q.text)) return false;
                            const grade: QuestionnaireData = {
                                title, submitted: true, summaryText: data.summaryText,
                                questions: panel.questions.map(q => ({ ...q, result: results.get(q.id)?.result ?? "" })),
                            };
                            await tx.appendEntry(api.conversationId, { kind: GRADE, data: JSON.parse(JSON.stringify({ id, grade, answers: status.receipt.answers })) });
                            return true;
                        }, context);
                        if (!graded) return unavailable();
                        panels.changed(sessionId, id);
                    } catch (error) { ctx.log.warn(`[questionnaire] grade append failed: ${String(error)}`); return unavailable(); }
                    return { output: [{ type: "text" as const, text: "Questionnaire graded in place. Continue normally." }], details: { queued: false, graded: true, title, panelId: id } };
                }
                // 旧宿主没有带引用的交互回复（hasPendingInteraction 缺失），新卡片无法作答，直接拒绝。
                if (ctx.sessions.hasPendingInteraction === undefined) return unavailable();
                const panel: QuestionnairePanel = { ...data, id: randomUUID(), sessionId };
                try { await panels.publish(api, context, panel); }
                catch (error) { ctx.log.warn(`[questionnaire] panel append failed: ${String(error)}`); return unavailable(); }
                return {
                    output: [{ type: "text" as const, text: `Questionnaire queued. panelId=${panel.id}. Wait for this submission before grading. Other messages may be unrelated.` }],
                    details: { queued: true, graded: false, title, panelId: panel.id }, control: { terminate: true },
                };
            },
        }],
    });
    return {
        extension,
        contributions: {
            displayableKinds: [KIND], eventNames: [event],
            interactiveTools: { [SHOW_QUESTIONNAIRE_TOOL_NAME]: "问卷" },
        },
        server: { mountRoutes(app, basePath) { app.route(basePath, panels.routes); } },
    };
}
