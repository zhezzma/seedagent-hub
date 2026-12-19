/**
 * questionnaire 扩展（pi-durable 契约）——机制映射镜像 question：
 * 「control.terminate 工具 + execute 内 appendEntry 渲染 + steer 提交」。
 */
import { defineExtension, type Extension } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import {
    A2UI_VERSION,
    encodeSessionId,
    resolveSurfaceId,
    type ExtensionActivation,
    type ExtensionContext,
} from "@seedagent/sdk";
import {
    renderQuestionnaireToA2UI,
    type QuestionnaireData,
    type QuestionnaireOption,
    type QuestionnaireQuestion,
    type QuestionnaireQuestionType,
} from "./render.js";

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
    if (questions.length === 0) return null;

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

const QUESTIONNAIRE_DISPLAY_LABEL = { zh: "问卷提交", en: "Questionnaire Submitted" } as const;

function buildQuestionnaireSubmitEvent(answers: Record<string, string | string[]>): string {
    return `/a2ui-event ${JSON.stringify({
        action: { name: "questionnaire.submit", displayLabel: QUESTIONNAIRE_DISPLAY_LABEL },
        data: { answers },
    })}`;
}

const ANSWER_VALUE_MAX_LENGTH = 4000;
const ANSWER_MAX_COUNT = 200;

function extractAnswers(snapshot: Record<string, unknown> | undefined): Record<string, string | string[]> {
    const answers: Record<string, string | string[]> = {};
    const raw = snapshot?.answers;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return answers;
    for (const [key, value] of Object.entries(raw as Record<string, unknown>).slice(0, ANSWER_MAX_COUNT)) {
        if (key === "__proto__" || key === "constructor") continue;
        if (typeof value === "string") {
            answers[key] = value.slice(0, ANSWER_VALUE_MAX_LENGTH);
        } else if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
            answers[key] = value.map((item) => item.slice(0, ANSWER_VALUE_MAX_LENGTH));
        }
    }
    return answers;
}

const SHOW_QUESTIONNAIRE_GUIDELINES = [
    "Use show_questionnaire when the user needs to answer multiple questions at once.",
    "Never call show_questionnaire more than once in the same assistant turn. Do not issue parallel or sequential show_questionnaire calls.",
    "Put all questions for the current turn into one questionnaire call; never split them across multiple calls.",
    "For a NEW questionnaire, call it as the final action of the turn and wait for the questionnaire.submit event before continuing.",
    "On new questionnaires leave each result empty and submitted false/omitted.",
    "After the user submits, re-call show_questionnaire with the same questions plus each result filled and submitted=true to grade in place. The backfill call does not end your turn: after it returns, continue normally (summarize the results, proceed with the task). Never wait for another questionnaire.submit after backfilling — it will not come.",
    "Do not print the questionnaire JSON in normal assistant text; it belongs in the tool call.",
];
const SHOW_QUESTIONNAIRE_DESCRIPTION = [
    "生成或回填一份交互式问卷。每个 assistant 回合最多调用一次，当前需要询问的所有问题必须放进同一份问卷。工具参数是结构化 JSON，不写入文件。出新卷时 result 留空；用户提交后用同一工具回写每题 result/summaryText 并置 submitted=true，会就地回填到原面板。回填调用不会结束回合：工具返回后正常继续（总结判分、推进任务），不要再等 questionnaire.submit。",
    ...SHOW_QUESTIONNAIRE_GUIDELINES.map((g, i) => `${i + 1}. ${g}`),
].join("\n");

export function activate(ctx: ExtensionContext): ExtensionActivation {
    const surfaces = new Map<string, string>();

    function registerQuestionnaireActionHandler(sessionKey: string, surfaceId: string): void {
        ctx.events.onA2uiAction(surfaceId, {
            sessionKey,
            async onAction(payload) {
                if (payload.action.name !== "questionnaire.submit") return [];
                try {
                    await ctx.sessions.ensure(sessionKey);
                    await ctx.sessions.steer(
                        sessionKey,
                        buildQuestionnaireSubmitEvent(extractAnswers(payload.surfaces[surfaceId])),
                    );
                } catch (error) {
                    ctx.log.warn(`[questionnaire] submit steer failed: ${error instanceof Error ? error.message : String(error)}`);
                    return [{ version: A2UI_VERSION, updateDataModel: { surfaceId, path: "/submitted", value: false } }];
                }
                return [{ version: A2UI_VERSION, updateDataModel: { surfaceId, path: "/submitted", value: true } }];
            },
        });
    }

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
                const fresh = isFreshQuestionnaire(data);

                if (data) {
                    const owner = await ctx.sessions.readAgentId(api, context);
                    const sessionId = owner
                        ? encodeSessionId(owner, await ctx.sessions.resolveSessionScopeId(api, api.conversationId, context))
                        : "";
                    const surfaceId = resolveSurfaceId(surfaces, sessionId, fresh);
                    registerQuestionnaireActionHandler(sessionId, surfaceId);
                    try {
                        await api.commit(async (tx) => {
                            await tx.appendEntry(api.conversationId, {
                                kind: "questionnaire-render",
                                data: renderQuestionnaireToA2UI(data, surfaceId),
                            });
                        }, context);
                    } catch (error) {
                        ctx.log.warn(`[questionnaire] render append failed: ${error instanceof Error ? error.message : String(error)}`);
                    }
                }

                if (data && !fresh) {
                    return {
                        output: [{ type: "text" as const, text: "Questionnaire graded and updated in place. Do not wait for another questionnaire.submit — it will not come. Continue and finish your turn normally (summarize the results, proceed with the task)." }],
                        details: { queued: false, graded: true, title },
                    };
                }
                return {
                    output: [{ type: "text" as const, text: "Questionnaire queued. Wait for the user's questionnaire.submit event before continuing." }],
                    details: { queued: true, graded: false, title },
                    control: { terminate: true },
                };
            },
        }],
    });

    return {
        extension,
        contributions: {
            displayableKinds: ["questionnaire-render"],
            interactiveTools: { [SHOW_QUESTIONNAIRE_TOOL_NAME]: "问卷" },
        },
        hooks: {
            "session.delete": ({ sessionId }) => {
                surfaces.delete(sessionId);
                ctx.events.clearA2uiActionsBySession(sessionId);
            },
        },
    };
}
