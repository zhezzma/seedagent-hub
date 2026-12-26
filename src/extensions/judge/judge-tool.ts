/**
 * judge 工具：主 agent 的结构化决策入口。给模型一个「不生成文本、直接出
 * 类型化判断」的通道——分类/评分/判断类问题走本工具比让 chat 模型生成
 * JSON 再解析可靠得多（原生概率/置信度，无解析失败面）。
 *
 * 模型解析优先级：参数 model（"provider/model"）→ 扩展配置 defaultModel →
 * 报错（提示配置方法）。resolveModel 对显式指定的 provider+model 默认 fail-fast：找不到
 * 直接失败，不静默回退到 chat 模型——judge 语义下拿 chat 模型冒充裁判是
 * 协议级错误（stream 不支持 classify）。
 */
import { Type, type Static } from "typebox";
import { defineTool, type ToolExecutionResult, type ToolRegistration } from "@earendil-works/pi-durable";
import type { JsonValue } from "@earendil-works/chord/json";
import type { Api, ImageContent, Model } from "@earendil-works/pi-ai";
import { imageLimits } from "@earendil-works/pi-durable/tools";
import { encodeSessionId, type ExtensionContext } from "@seedagent/sdk";

import { compressImageForUpstream } from "./image-upstream.js";
import { parseModelRef } from "../../shared/model-ref.js";
import { runClassifierJudge, type JudgeQuestions, type ResolvedModelLike } from "./core.js";
import { loadJudgeDefaultModel } from "./provider.js";

let configuredCtx: Pick<ExtensionContext, "models" | "sessions" | "host" | "log"> | undefined;

export function configureJudgeTool(ctx: Pick<ExtensionContext, "models" | "sessions" | "host" | "log">): void {
    configuredCtx = ctx;
}

const BoolQuestionSchema = Type.Object({
    type: Type.Literal("bool"),
    instructions: Type.String({ description: "判断标准描述（陈述什么算真）。" }),
    criteria: Type.Optional(Type.Object({
        true: Type.String({ description: "什么情况算 true。" }),
        false: Type.String({ description: "什么情况算 false。" }),
    })),
});

const ChoiceQuestionSchema = Type.Object({
    type: Type.Literal("choice"),
    instructions: Type.String({ description: "选择标准描述。" }),
    criteria: Type.Record(Type.String(), Type.String(), {
        description: "选项 → 描述。每个选项一个 key。",
    }),
});

const ScoreQuestionSchema = Type.Object({
    type: Type.Literal("score"),
    instructions: Type.String({ description: "评分标准描述。" }),
    criteria: Type.Array(Type.String(), {
        description: "等级数组，从低到高（如 [\"平静\", \"不满\", \"暴怒\"]）。返回分值为 0 起点的位置。",
    }),
});

const JudgeParamsSchema = Type.Object({
    state: Type.String({ description: "要评判的状态文本（上下文、请求、代码片段等）。" }),
    questions: Type.Record(
        Type.String(),
        Type.Union([BoolQuestionSchema, ChoiceQuestionSchema, ScoreQuestionSchema]),
        {
            description:
                "问题表：id → {type: bool|choice|score, instructions, criteria}。每个问题只问一个明确、小范围的判断；" +
                "复杂决策拆成多个原子问题（并行评估，一次请求全返回）。",
        },
    ),
    model: Type.Optional(Type.String({
        description: '裁判模型 "provider/model"（必须是 classifier 决策模型，如 opencode/jev-1.13-free）。缺省用扩展配置的 defaultModel。',
    })),
    images: Type.Optional(Type.Array(
        Type.String({
            description: "图片引用：磁盘绝对路径、data 目录相对路径或 /assets/... 地址（png/jpg/gif/webp/bmp/ico，单张 ≤ 32MB）。发往裁判模型前会自动压缩到 2000px / 4.5MB 内，4K master 可直接传。",
        }),
        { maxItems: 4, description: "随 state 一起交给裁判模型评判的图片（最多 4 张）。仅 input 含 image 的裁判模型接受；其余模型会报错。" },
    )),
});

type JudgeArgs = Static<typeof JudgeParamsSchema>;

/** judge 工具的结构化输出（嵌套调用方/程序消费；模型看 output 文本同内容）。 */
const JudgeOutputSchema = Type.Object({
    model: Type.String(),
    provider: Type.String(),
    answers: Type.Record(Type.String(), Type.Unknown()),
    usage: Type.Optional(Type.Object({
        input: Type.Optional(Type.Number()),
        output: Type.Optional(Type.Number()),
    })),
});

export function buildJudgeToolRegistration(): ToolRegistration {
    return defineTool({
        name: "judge",
        deferred: true,
        description: [
            "结构化决策（裁判模型）：把 state 交给 classifier 决策模型（如 jev-1.13-free）评判，",
            "返回每个问题的类型化答案——bool（概率 0-1）/ choice（选项+概率+置信度）/ score（分值+概率）。",
            "不生成文本，不会幻觉；适合分类、评分、路由、是非判断这类「代码要消费的判断」。",
            "可选 images 参数（路径或 /assets 地址，最多 4 张）把图片随 state 一起交给支持图片输入的裁判模型评判。",
            "需要生成文本时不要用本工具（用普通对话）。",
        ].join(" "),
        parameters: JudgeParamsSchema,
        structuredOutputSchema: JudgeOutputSchema,

        // 显式返回类型：逐 return 独立检查（推断联合会被归一化出 error?: undefined 形状，
        // 与 details?: JsonValue 索引签名冲突——每个分支的 details 本身都是合法 JsonValue）。
        async execute(args, api, context): Promise<ToolExecutionResult> {
            const params = args as JudgeArgs;

            // 模型引用：参数显式 > 扩展配置 defaultModel；均无则报配置指引错误。
            const modelRef = params.model ?? loadJudgeDefaultModel();
            if (!modelRef) {
                return {
                    isError: true,
                    output: [{
                        type: "text" as const,
                        text: "未指定裁判模型：请在参数 model 传 \"provider/model\"，或在服务端 config.json 配置 extensions.judge.defaultModel。",
                    }],
                    details: { reason: "no_model" },
                };
            }
            const ref = parseModelRef(modelRef);
            if (!ref) {
                return {
                    isError: true,
                    output: [{ type: "text" as const, text: `model 格式必须是 "provider/model"：收到 "${modelRef}"` }],
                    details: { reason: "bad_model_ref" },
                };
            }

            if (!configuredCtx) {
                return {
                    isError: true,
                    output: [{ type: "text" as const, text: "judge 扩展未初始化（缺少 ExtensionContext）。" }],
                    details: { reason: "not_activated" },
                };
            }
            const resolved = (await configuredCtx.models.resolveModel({ provider: ref.provider, model: ref.model })) as
                | ResolvedModelLike
                | undefined;
            if (!resolved) {
                return {
                    isError: true,
                    output: [{
                        type: "text" as const,
                        text: `裁判模型不可用：${modelRef}（未注册或无凭据）。检查模型目录与对应 provider 的 API key。`,
                    }],
                    details: { reason: "model_unavailable" },
                };
            }

            try {
                // v1.4.0 classifier 图片输入：预检裁判模型模态（省一次注定失败的请求），
                // 再逐张走公共层的 loadInputImageBytesAsync 完整校验链（@/agent/extension/image-assets.js，
                // 异步读盘 + 白名单→路径→大小(IMAGE_MAX_BYTES)→魔数，错误信息带原始地址供模型自行纠正）。
                // 原始字节直喂 compressImageForUpstream 跳过 Buffer → base64 → Buffer 双重编解码；
                // 加载后必须压缩：judge 不经 context-hook / generate_image 的压缩链，
                // 32MB 磁盘原件直发 classifier 会撞 provider 请求限（Anthropic 5MB 等）。
                // 压缩器收口在 judge 扩展内（./image-upstream），避免扩展间互相 import。
                let images: ImageContent[] | undefined;
                if (params.images?.length) {
                    const modelInput = resolved.model.input ?? [];
                    if (!modelInput.includes("image")) {
                        return {
                            isError: true,
                            output: [{
                                type: "text" as const,
                                text: `裁判模型 ${ref.provider}/${ref.model} 不支持图片输入（input 仅 ${modelInput.join("/")}）。换用 input 含 image 的 classifier 模型，或仅用 state 文本评判。`,
                            }],
                            details: { reason: "model_no_image_input", model: `${ref.provider}/${ref.model}` },
                        };
                    }
                    images = await Promise.all(params.images.map(async (url) => {
                        const { data, mimeType } = await configuredCtx!.host.media.loadInputImageBytesAsync(url);
                        const limits = imageLimits(resolved.model as Model<Api>);
                        const compressed = await compressImageForUpstream({ data, mimeType }, limits);
                        return { type: "image" as const, data: compressed.data, mimeType: compressed.mimeType };
                    }));
                }

                // pi-ai 1.8.0 sessionId 可选透传（provider 侧会话亲和/缓存提示，不支持
                // 的 provider 忽略）：对外命名空间 id（agentId-根分支），身份缺失不传
                const owner = await configuredCtx.sessions.readAgentId(api, context);
                const scopeId = owner !== undefined
                    ? await configuredCtx.sessions.resolveSessionScopeId(api, api.conversationId, context)
                    : undefined;
                const sessionId = owner !== undefined && scopeId !== undefined
                    ? encodeSessionId(owner, scopeId)
                    : undefined;

                const result = await runClassifierJudge(
                    resolved,
                    params.state,
                    params.questions as JudgeQuestions,
                    {
                        signal: context.abortSignal,
                        ...(images === undefined ? {} : { images }),
                        ...(sessionId === undefined ? {} : { sessionId }),
                    },
                );

                const structured = {
                    model: result.model,
                    provider: result.provider,
                    // ClassifierAnswer（pi-ai interface）无隐式索引签名，不满足 JsonValue——
                    // 运行时本就是 classifier 协议的纯 JSON，断言只补类型面
                    answers: result.answers as unknown as Record<string, JsonValue>,
                    ...(result.usage
                        ? { usage: { ...(result.usage.input !== undefined ? { input: result.usage.input } : {}), ...(result.usage.output !== undefined ? { output: result.usage.output } : {}) } }
                        : {}),
                };
                return {
                    output: [{ type: "text" as const, text: JSON.stringify(structured) }],
                    structuredOutput: structured,
                    details: structured,
                };
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                configuredCtx.log.warn(`[judge] 评判失败: ${message}`);
                // 声明了 structuredOutputSchema 的工具：错误结果必须带 isError，否则触发
                // pi-durable 的 structuredOutput 契约破坏上报（structuredOutputError）
                return {
                    isError: true,
                    output: [{ type: "text" as const, text: `judge 调用失败：${message}` }],
                    details: { reason: "classify_error", error: message },
                };
            }
        },
    });
}
