import { defineExtension, type Extension } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import {
    A2UI_VERSION,
    encodeSessionId,
    resolveSurfaceId,
    type ExtensionActivation,
    type ExtensionContext,
} from "@seedagent/sdk";
import { renderQuestionToA2UI, type QuestionData, type QuestionOption } from "./render.js";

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

const QUESTION_DISPLAY_LABEL = { zh: "问题回答", en: "Question Answered" } as const;

function buildWebSubmitEvent(surfaceId: string, value: string, label: string, customAnswer: string): string {
    const choice = (label || value).trim();
    const custom = customAnswer.trim();
    const displaySummary = choice
        ? { zh: `已选择：${choice}`, en: `Selected: ${choice}` }
        : custom
            ? { zh: `自定义回答：${custom}`, en: `Custom answer: ${custom}` }
            : undefined;
    return `/a2ui-event ${JSON.stringify({
        version: A2UI_VERSION,
        action: {
            name: "question.submit",
            displayLabel: QUESTION_DISPLAY_LABEL,
            ...(displaySummary ? { displaySummary } : {}),
            surfaceId,
            context: { value, label, customAnswer },
        },
    })}`;
}

const CUSTOM_ANSWER_MAX_LENGTH = 4000;
const CONTEXT_VALUE_MAX_LENGTH = 2000;

function extractSubmitAnswers(
    context: Record<string, unknown>,
    snapshot: Record<string, unknown> | undefined,
): { value: string; label: string; customAnswer: string } {
    const value = typeof context.value === "string" ? context.value.slice(0, CONTEXT_VALUE_MAX_LENGTH) : "";
    const label = typeof context.label === "string" ? context.label.slice(0, CONTEXT_VALUE_MAX_LENGTH) : "";
    const raw = typeof snapshot?.customAnswer === "string" ? snapshot.customAnswer.trim() : "";
    return { value, label, customAnswer: raw.slice(0, CUSTOM_ANSWER_MAX_LENGTH) };
}

function buildSubmitResultText(answers: { value: string; label: string; customAnswer: string }): string {
    if (answers.value) return `✅ 已选择：${answers.label || answers.value}`;
    if (answers.customAnswer) return `✅ 已收到：${answers.customAnswer}`;
    return "✅ 已提交";
}

export function activate(ctx: ExtensionContext): ExtensionActivation {
    const surfaces = new Map<string, string>();

    function registerQuestionActionHandler(sessionKey: string, surfaceId: string): void {
        ctx.events.onA2uiAction(surfaceId, {
            sessionKey,
            async onAction(payload) {
                if (payload.action.name !== "question.submit") return [];
                const answers = extractSubmitAnswers(payload.action.context, payload.surfaces[surfaceId]);
                try {
                    await ctx.sessions.ensure(sessionKey);
                    await ctx.sessions.steer(
                        sessionKey,
                        buildWebSubmitEvent(surfaceId, answers.value, answers.label, answers.customAnswer),
                    );
                    return [{ version: A2UI_VERSION, updateDataModel: { surfaceId, path: "/result", value: buildSubmitResultText(answers) } }];
                } catch (error) {
                    ctx.log.warn(`[question] submit steer failed: ${error instanceof Error ? error.message : String(error)}`);
                    return [{ version: A2UI_VERSION, updateDataModel: { surfaceId, path: "/result", value: "⚠️ 提交失败，请重试" } }];
                }
            },
        });
    }

    const extension: Extension = defineExtension({
        name: "question",
        tools: [{
            name: ASK_QUESTION_TOOL_NAME,
            description: ASK_QUESTION_TOOL_DESCRIPTION,
            parameters: AskQuestionParamsSchema,
            callers: ["model"],
            async execute(args, api, context) {
                const data = normalizeQuestionData(args);
                const question = data?.question ?? "";

                if (data) {
                    const owner = await ctx.sessions.readAgentId(api, context);
                    const sessionId = owner
                        ? encodeSessionId(owner, await ctx.sessions.resolveSessionScopeId(api, api.conversationId, context))
                        : "";
                    const surfaceId = resolveSurfaceId(surfaces, sessionId, true);
                    registerQuestionActionHandler(sessionId, surfaceId);
                    try {
                        await api.commit(async (tx) => {
                            await tx.appendEntry(api.conversationId, {
                                kind: "question-render",
                                data: renderQuestionToA2UI(data, surfaceId),
                            });
                        }, context);
                    } catch (error) {
                        ctx.log.warn(`[question] render append failed: ${error instanceof Error ? error.message : String(error)}`);
                    }
                }

                return {
                    output: [{ type: "text" as const, text: "Question queued. Wait for the user's question.submit event before continuing." }],
                    details: { queued: data !== null, question },
                    control: { terminate: true },
                };
            },
        }],
    });

    return {
        extension,
        contributions: {
            displayableKinds: ["question-render"],
            interactiveTools: { [ASK_QUESTION_TOOL_NAME]: "问题" },
            toolCapabilities: { "interactive-single-choice": [ASK_QUESTION_TOOL_NAME] },
        },
        hooks: {
            "session.delete": ({ sessionId }) => {
                surfaces.delete(sessionId);
                ctx.events.clearA2uiActionsBySession(sessionId);
            },
        },
    };
}
