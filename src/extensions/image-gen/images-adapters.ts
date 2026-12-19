/**
 * image-gen 的 pi-ai ProviderImages 薄壳适配器 + 模型层注册（含协议类型与工具函数）。
 *
 * 适配器只做 (model, context, options) → 现有 generate-*.ts 函数签名的转换与
 * AssistantImages 包装，HTTP 细节（generations/edits、multipart、URL 下载、站点变体、
 * 网关 providerOptions、默认值）全部留在既有函数内——本文件零业务逻辑。
 *
 * 接线形态：扩展自持条目/适配器注册表，经 modelBridge.registerImagesCapability（窄面：
 * 只提交纯函数，扩展结构性摸不到 provider 对象/目录）把 generateImages 分派挂到目录
 * provider 上（能力注入，不是目录注入），dispatchGenerate 自持构造 ImageModel
 * （findRegisteredImageEntry + buildImageModel，见 model-resolve.ts）直调
 * api.models.generateImages（pi-ai 按 model.provider 查注册表并自带错配防护，
 * auth 自动解析）。image 配置变更需重启生效（与 models.json 同款语义）。
 *
 * 治本约束：能力面只收 appliesTo/resolve 纯函数，包装/回落/error result 由
 * ModelBridge 内部完成（applyImagesCapabilities）——全局目录（GET /api/models 数据源）
 * 对扩展结构性不可写。旧通用 ProviderDecorator 曾允许覆盖 getAllModels 注入条目，
 * 与 models.json 同 id 用户条目叠加成两条，管理页 v-for :key 撞车出幽灵卡片
 * （2026-10 gpt-image-2.5-sunburst 重复事件）。
 * 扩展条目只在生图调用期经 findRegisteredImageEntry + buildImageModel 解析。
 */

import type { AssistantImages, ImageApi, ImageModel, ImagesContext, ImagesFunction, ImagesOptions } from "@earendil-works/pi-ai";
import { getImageGenContext } from "./ctx.js";
import { generateOpenai } from "./generate-openai.js";
import { generateGeminiChat } from "./generate-gemini-chat.js";
import { generateOpenaiChat } from "./generate-openai-chat.js";
import type { ImageCompressionConfig } from "./image-compress.js";
import { getModels, getDefaultContextTurns, type GenerateType, type ImageSizeFormat, type ResponseFormat, type ToolParams } from "./types.js";

export interface ImagesCapability {
    appliesTo(providerId: string): boolean;
    resolve(api: string): ImagesFunction | undefined;
}

// ============================================================
// 目录注册表（扩展自持：模型层只过手 provider 装饰器，领域状态零上交）
// ============================================================

/** image 模型条目（扩展配置 ModelEntry 的目录投影；baseUrl/cost 等由装饰器从 provider 配置解析）。 */
export interface ImageModelEntry {
    id: string;
    api: ImageGenImageApi;
    editable?: boolean;
}

/** providerId → image 模型条目。装饰器每次 build 读此表（配置变更需重启生效）。 */
const imageModelEntries = new Map<string, ImageModelEntry[]>();

/**
 * 生图调用期查扩展注册表：该 provider 下已注册的 image 条目（id/api/editable）。
 * dispatchGenerate 用它 + buildImageModel 自持构造 ImageModel——扩展条目不进全局目录。
 */
export function findRegisteredImageEntry(providerId: string, modelId: string): ImageModelEntry | undefined {
    return imageModelEntries.get(providerId)?.find((entry) => entry.id === modelId);
}
// ============================================================
// images 能力（窄面注册体：纯函数，扩展结构性摸不到 provider 对象）
// ============================================================

/**
 * image-gen 的 images 能力（窄面）：appliesTo = 该 provider 在扩展注册表有条目
 * （且 api 实现表非空）；resolve = api → 适配器直查（Object.hasOwn 守卫：注册期已拦
 * 未知 generateType，此处再拦原型链键（"constructor" 等），与桥侧非函数真值守卫
 * 双保险；api 名带 image-gen/ 前缀不会命中内置表）。
 * 包装/回落/error result 全部由 ModelBridge.applyImagesCapabilities 内部完成。
 */
export const imageGenImagesCapability: ImagesCapability = {
    appliesTo: (providerId) =>
        Object.keys(IMAGE_API_IMPLEMENTATIONS).length > 0 &&
        (imageModelEntries.get(providerId)?.length ?? 0) > 0,
    resolve: (api) =>
        Object.hasOwn(IMAGE_API_IMPLEMENTATIONS, api)
            ? (IMAGE_API_IMPLEMENTATIONS as Record<string, ImagesFunction>)[api]
            : undefined,
};

// ============================================================
// 协议类型：generateType → 自定义 ImageApi（唯一真相，注册与组装共用）
// ============================================================

/**
 * 本扩展注册的三个自定义 ImageApi 名（image-gen/ 前缀：进程级注册表按 api 全局唯一，
 * 无前缀名有被上游 KnownImageApi 收编冲突的风险；不得与 pi-ai 内置 openrouter-images 冲突）。
 */
export type ImageGenImageApi =
    | "image-gen/openai-images"
    | "image-gen/gemini-chat-images"
    | "image-gen/openai-chat-images";

/**
 * generateType → ImageApi 映射。
 * Record<GenerateType, ...> + satisfies：GenerateType 新增值时编译期兜底（原 dispatchGenerate
 * switch 的 exhaustive check 语义由该定义承接）。
 */
export const IMAGE_API_BY_GENERATE_TYPE = {
    "openai": "image-gen/openai-images",
    "gemini-chat": "image-gen/gemini-chat-images",
    "openai-chat": "image-gen/openai-chat-images",
} as const satisfies Record<GenerateType, ImageGenImageApi>;

/**
 * image-gen 自定义 ImageApi 的 options 扩展契约（与 pi-ai ImagesOptions 交集使用，
 * 见 ImageGenCallOptions）。工具生成参数直接派生自 ToolParams（Partial<Omit<...>>），
 * 消除与 types/index/generate-openai-chat 的 15+ 字段重复声明。
 * apiKey/signal 由交集 ImagesOptions（ProviderRequestOptions）承载：apiKey 在 Models 路径由
 * applyAuth 自动注入，直调适配器的消费方必须显式提供（适配器内运行时守卫双保险）。
 */
export type ImageGenAdapterOptions = Partial<Omit<ToolParams, "prompt" | "images" | "model">> & {
    // ---- 模型条目站点变体（来自 ModelEntry，非 ToolParams）----
    responseFormat?: ResponseFormat;
    sizeFormat?: ImageSizeFormat;
    // ---- 会话上下文通道（仅 gemini-chat / openai-chat 消费）----
    /** pi-durable 分支条目（原 dispatchGenerate 的 branch 参数原样透传） */
    branchEntries?: readonly unknown[];
    /** 当前调用方 agent 的上游图片压缩配置（由调用点自 AgentConfig 解析后显式传入） */
    imageCompression?: ImageCompressionConfig;
};

/** 适配器调用 options：扩展契约 + pi-ai 通用 images options（apiKey/signal 等重叠字段语义一致）。 */
export type ImageGenCallOptions = ImageGenAdapterOptions & ImagesOptions;

// ============================================================
// ImagesContext 拆分
// ============================================================

/**
 * 把 pi-ai ImagesContext 拆回现有 generate-*.ts 函数的 (prompt, inputImages) 签名。
 * 必须用标准 TextContent/ImageContent 形态分派（item.type）——裸字符串会落到 image 分支。
 * 多个 Text 拼接为一个 prompt（换行连接）；零 Text 抛错（无 prompt 可生成）。
 */
export function splitContextInput(context: ImagesContext): { prompt: string; inputImages: Array<{ data: string; mimeType: string }> } {
    const texts: string[] = [];
    const inputImages: Array<{ data: string; mimeType: string }> = [];
    for (const item of context.input) {
        if (item.type === "text") {
            texts.push(item.text);
        } else if (item.type === "image") {
            inputImages.push({ data: item.data, mimeType: item.mimeType });
        }
    }
    if (texts.length === 0) {
        throw new Error("ImagesContext.input 缺少文本 prompt");
    }
    return { prompt: texts.join("\n"), inputImages };
}

// ============================================================
// AssistantImages 骨架（对齐 pi-ai openrouter-images 范本）
// ============================================================

/**
 * 适配器公共骨架：拆 context → apiKey 守卫 → 调底层函数 → 图片包装；
 * 上游契约：错误经 stopReason/errorMessage 返回，绝不向上 throw。
 * （catch 刻意不用 openrouter-images 范本的 formatProviderError——原文 error.message
 * 保证迁移前后 LLM 看到的失败原因逐字一致，见功能核对表 #20。）
 */
async function runAdapter(
    model: ImageModel<ImageApi>,
    context: ImagesContext,
    options: ImageGenCallOptions | undefined,
    call: (opts: ImageGenCallOptions & { apiKey: string }, prompt: string, inputImages: Array<{ data: string; mimeType: string }>) => Promise<Array<{ data: string; mimeType: string }>>,
): Promise<AssistantImages> {
    const output: AssistantImages = {
        api: model.api,
        provider: model.provider,
        model: model.id,
        output: [],
        stopReason: "stop",
        timestamp: Date.now(),
    };
    try {
        const { prompt, inputImages } = splitContextInput(context);
        // apiKey 双保险（守卫同时收窄）：Models.applyAuth 已自动注入；
        // 此处再挡未来其他消费方绕过 Models 直调适配器的情况
        if (!options?.apiKey) {
            throw new Error(`No API key for provider: ${model.provider}`);
        }
        const apiKey: string = options.apiKey;
        output.output = toImageContent(await call({ ...options, apiKey }, prompt, inputImages));
    } catch (error) {
        output.stopReason = options?.signal?.aborted ? "aborted" : "error";
        output.errorMessage = error instanceof Error ? error.message : String(error);
    }
    return output;
}

function toImageContent(images: Array<{ data: string; mimeType: string }>): AssistantImages["output"] {
    return images.map((img) => ({ type: "image" as const, data: img.data, mimeType: img.mimeType }));
}

// ============================================================
// 三个薄壳适配器（参数透传对照表见实施计划 Task 2）
// ============================================================

/** openai 生成类型：透传 ToolParams 显式值（不填默认）+ 官方可选生成参数 + responseFormat/sizeFormat 模型条目变体 */
export function generateOpenaiImages(model: ImageModel<ImageApi>, context: ImagesContext, options?: ImageGenCallOptions): Promise<AssistantImages> {
    return runAdapter(model, context, options, (opts, prompt, inputImages) =>
        generateOpenai(
            { baseUrl: model.baseUrl, apiKey: opts.apiKey },
            {
                prompt,
                n: opts.n,
                quality: opts.quality,
                aspectRatio: opts.aspectRatio,
                safetyFilterLevel: opts.safetyFilterLevel,
                outputFormat: opts.outputFormat,
                safetyTolerance: opts.safetyTolerance,
                background: opts.background,
                complexity: opts.complexity,
                moderation: opts.moderation,
                inputFidelity: opts.inputFidelity,
                outputCompression: opts.outputCompression,
                size: opts.size,
                frameCount: opts.frameCount,
                frameDurationMs: opts.frameDurationMs,
            },
            model.id,
            undefined, // openai 类型不消费分支（保持现函数占位语义）
            opts.signal,
            opts.responseFormat,
            inputImages,
            opts.sizeFormat,
        ));
}

/** gemini-chat 生成类型：branchEntries 原样透传；contextTurns 缺省解析对齐原 dispatchGenerate */
export function generateGeminiChatImages(model: ImageModel<ImageApi>, context: ImagesContext, options?: ImageGenCallOptions): Promise<AssistantImages> {
    return runAdapter(model, context, options, (opts, prompt, inputImages) =>
        generateGeminiChat(
            { baseUrl: model.baseUrl, apiKey: opts.apiKey },
            prompt,
            model.id,
            opts.branchEntries,
            opts.contextTurns ?? getDefaultContextTurns(),
            opts.signal,
            inputImages,
            opts.imageCompression,
        ));
}

/** openai-chat 生成类型：quality/aspectRatio/官方可选生成参数/n 进 options 对象；contextTurns 在适配器解析默认 */
export function generateOpenaiChatImages(model: ImageModel<ImageApi>, context: ImagesContext, options?: ImageGenCallOptions): Promise<AssistantImages> {
    return runAdapter(model, context, options, (opts, prompt, inputImages) =>
        generateOpenaiChat(
            { baseUrl: model.baseUrl, apiKey: opts.apiKey },
            prompt,
            model.id,
            opts.branchEntries,
            {
                quality: opts.quality,
                aspectRatio: opts.aspectRatio,
                contextTurns: opts.contextTurns ?? getDefaultContextTurns(),
                responseFormat: opts.responseFormat,
                sizeFormat: opts.sizeFormat,
                n: opts.n,
                size: opts.size,
                background: opts.background,
                complexity: opts.complexity,
                moderation: opts.moderation,
                inputFidelity: opts.inputFidelity,
                outputFormat: opts.outputFormat,
                outputCompression: opts.outputCompression,
                frameCount: opts.frameCount,
                frameDurationMs: opts.frameDurationMs,
                imageCompression: opts.imageCompression,
            },
            opts.signal,
            inputImages,
        ));
}

// ============================================================
// 模型层注册（api 名唯一真相：IMAGE_API_BY_GENERATE_TYPE）
// ============================================================

// 三个薄壳适配器接收更窄的 ImageGenCallOptions（含 ToolParams 字面量联合），
// pi-ai ImagesFunction 接口仅声明宽泛的 ImagesOptions（aspectRatio?: string）；
// 在注册边界统一适配，既保留导出函数的精确参数约束，又满足 strictFunctionTypes 逆变检查。
const toImagesFunction = (
    fn: (model: ImageModel<ImageApi>, context: ImagesContext, options?: ImageGenCallOptions) => Promise<AssistantImages>,
): ImagesFunction => (model, context, options) => fn(model, context, options as ImageGenCallOptions | undefined);

const IMAGE_API_IMPLEMENTATIONS: Record<ImageGenImageApi, ImagesFunction> = {
    [IMAGE_API_BY_GENERATE_TYPE["openai"]]: toImagesFunction(generateOpenaiImages),
    [IMAGE_API_BY_GENERATE_TYPE["gemini-chat"]]: toImagesFunction(generateGeminiChatImages),
    [IMAGE_API_BY_GENERATE_TYPE["openai-chat"]]: toImagesFunction(generateOpenaiChatImages),
};

/**
 * 把三个 api 实现 + 当前配置的 image 模型条目注册进 modelBridge。
 * 模块顶层调用一次；image 配置变更需重启生效（与 models.json 同款语义）。
 * generateType 非法的条目跳过并告警（Object.hasOwn 封原型链键），不让坏条目混入目录；
 * disabled: true 的条目静默跳过（临时禁用语义，见 ModelEntry.disabled，配置保留）。
 * 注：过滤在调用侧内联（不经 getEnabledModels）——保持 getModels 导入缝稳定，
 * 外部测试部分 mock types.js 时 override getModels 即可控制注册面。
 */
export function registerImageGenAdapters(): ImagesCapability {
    const byProvider = new Map<string, ImageModelEntry[]>();
    for (const entry of getModels()) {
        if (entry.disabled === true) continue;
        // Object.hasOwn 封原型链键（如 generateType:"constructor" 会命中 Object.prototype）
        const api = Object.hasOwn(IMAGE_API_BY_GENERATE_TYPE, entry.generateType)
            ? IMAGE_API_BY_GENERATE_TYPE[entry.generateType as GenerateType]
            : undefined;
        if (!api) {
            getImageGenContext().log.warn(`[image-gen] imageModels 条目 "${entry.provider}/${entry.model}" 的 generateType "${String(entry.generateType)}" 非法（应为 openai / gemini-chat / openai-chat），已跳过`);
            continue;
        }
        const list = byProvider.get(entry.provider) ?? [];
        list.push({ id: entry.model, api, editable: entry.editable });
        byProvider.set(entry.provider, list);
    }
    imageModelEntries.clear();
    for (const [providerId, entries] of byProvider) {
        imageModelEntries.set(providerId, entries);
    }
    return imageGenImagesCapability;
}
