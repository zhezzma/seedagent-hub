/**
 * judge 扩展的 classifier 调用与结果归一辅助（由 `judge-tool.ts` 消费）。
 *
 * pi-ai 层契约：Models.classify(model, {state, images?, questions}) → ClassifierResult
 * （answers/usage/stopReason）。stopReason !== "stop" 视为失败（error/aborted），
 * 错误信息取 errorMessage——调用方拿到的是确定性失败，不是需要解析的文本。
 * images（v1.4.0 新增）：与 state 一起交给裁判模型的图片（pi-ai ImageContent
 * 形态）；仅 input 含 "image" 的 classifier 模型接受，其余模型由 provider 层
 * 返回错误结果——预检归调用方（judge 工具面做，见 judge-tool.ts）。
 */
import type { ClassifierApi, ClassifierModel, ClassifierQuestion, ClassifierResult, ImageContent, JsonObject } from "@earendil-works/pi-ai";

export interface ResolvedModelLike {
    type: string;
    model: { provider: string; id: string; type?: string; input?: readonly string[] };
    models: {
        classify(
            model: ClassifierModel<ClassifierApi>,
            context: { state: JsonObject; questions: Record<string, ClassifierQuestion>; images?: ImageContent[] },
            options?: { signal?: AbortSignal; sessionId?: string },
        ): Promise<ClassifierResult>;
    };
}

export type { ClassifierQuestion, ClassifierResult };

/** judge 语义下可用的 questions 表：id → 问题定义（bool/choice/score）。 */
export type JudgeQuestions = Record<string, ClassifierQuestion>;

/**
 * 执行一次结构化评判。模型必须是 classifier 类型（resolveModel type:"classifier"）；
 * state 为被评判的文本（TypeSafe 协议原样透传），questions 的 bool criteria 缺省补
 * 判断标准（pi-ai 类型必填，TypeSafe wire 层 noul 只消费 instructions）。
 */
export async function runClassifierJudge(
    resolved: ResolvedModelLike,
    state: string,
    questions: JudgeQuestions,
    options?: { signal?: AbortSignal; images?: ImageContent[]; sessionId?: string },
): Promise<ClassifierResult> {
    if (resolved.type !== "classifier" || !isClassifierModel(resolved.model)) {
        throw new Error(
            `模型 ${resolved.model.provider}/${resolved.model.id} 不是 classifier 模型，judge 工具只能使用结构化决策模型`,
        );
    }
    if (!Object.keys(questions).length) {
        throw new Error("questions 不能为空：至少提供一个 bool/choice/score 问题");
    }

    const normalized: Record<string, ClassifierQuestion> = {};
    for (const [id, question] of Object.entries(questions)) {
        normalized[id] =
            question.type === "bool" && !question.criteria
                ? { ...question, criteria: { true: "The statement is true", false: "The statement is false" } }
                : question;
    }

    const result = await resolved.models.classify(
        resolved.model as ClassifierModel<ClassifierApi>,
        // pi-ai 的 state 标注 JsonObject 但 System One wire 层原样透传——string 是 TypeSafe 官方形态。
        {
            state: state as unknown as JsonObject,
            questions: normalized,
            // v1.4.0：图片随 state 一起评判（空数组不下发，保持旧 wire 形态）
            ...(options?.images?.length ? { images: options.images } : {}),
        },
        // 只透传 ClassifierOptions 面上的字段（signal/sessionId）；images 已并入 context。
        // sessionId（pi-ai 1.8.0 新增可选透传，provider 侧会话亲和/缓存提示）：
        // 与 goal classifier 裁判、team-chat decider 的接线同源同语义
        options?.signal === undefined && options?.sessionId === undefined
            ? undefined
            : {
                  ...(options?.signal === undefined ? {} : { signal: options.signal }),
                  ...(options?.sessionId === undefined ? {} : { sessionId: options.sessionId }),
              },
    );

    if (result.stopReason !== "stop") {
        throw new Error(result.errorMessage ?? `classifier 调用失败（stopReason=${result.stopReason}）`);
    }
    return result;
}

function isClassifierModel(model: ResolvedModelLike["model"]): boolean {
    return model.type === "classifier";
}

/** 解析 "provider/model" 引用（首个斜杠分隔；modelId 可含斜杠）。 */
export function parseModelRef(value: string): { provider: string; model: string } | undefined {
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    const slash = trimmed.indexOf("/");
    if (slash <= 0 || slash === trimmed.length - 1) return undefined;
    const provider = trimmed.slice(0, slash).trim();
    const model = trimmed.slice(slash + 1).trim();
    return provider && model ? { provider, model } : undefined;
}
