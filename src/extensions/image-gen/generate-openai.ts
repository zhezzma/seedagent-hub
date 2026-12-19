/**
 * openai 生成类型：
 * - 无输入图：/images/generations（文生图；providerOptions 按 Imagen/BFL 模型族注入）
 * - 有输入图（模型需配置 editable）：/images/edits（multipart 图生图/编辑，gpt-image 系列中转站格式）
 *
 * 响应格式由模型条目的 responseFormat 配置决定（缺省 b64_json；url 时返回 url 条目并下载转 base64）。
 */

import type { ToolParams, ResponseFormat, ImageSizeFormat } from "./types.js";
import {
    DEFAULT_ASPECT_RATIO,
    DEFAULT_SAFETY_FILTER,
    DEFAULT_IMAGE_COUNT,
    DEFAULT_RESPONSE_FORMAT,
    DEFAULT_SIZE_FORMAT,
    getDefaultQuality,
} from "./types.js";
import {
    buildOfficialOptions,
    callImagesEdits,
    callImagesGenerations,
    extractImages,
    resolveUpstreamSize,
} from "./images-api.js";

// ============================================================
// provider 参数注入
// ============================================================

/** 根据模型 ID 前缀判断需要哪些 providerOptions */
function buildProviderOptions(modelId: string, params: ToolParams): Record<string, unknown> | undefined {
    // Google Imagen 系列
    if (modelId.startsWith("google/imagen")) {
        return {
            googleVertex: {
                aspectRatio: params.aspectRatio || DEFAULT_ASPECT_RATIO,
                safetyFilterLevel: params.safetyFilterLevel || DEFAULT_SAFETY_FILTER,
            },
        };
    }

    // BFL Flux 系列
    if (modelId.startsWith("bfl/")) {
        const opts: Record<string, unknown> = {};
        if (params.outputFormat) opts.outputFormat = params.outputFormat;
        if (params.safetyTolerance !== undefined) opts.safetyTolerance = params.safetyTolerance;
        return Object.keys(opts).length > 0 ? { blackForestLabs: opts } : undefined;
    }

    return undefined;
}

/** 网关模型族：宽高比不走官方顶层 size（imagen 走 googleVertex.aspectRatio；bfl 当前未接 aspectRatio，保持旧行为）；
 *  官方 GPT image 顶层参数（quality/background/output_format 等）同理不发——网关模型族只认 providerOptions */
function isGatewayModelFamily(modelId: string): boolean {
    return modelId.startsWith("google/imagen") || modelId.startsWith("bfl/");
}

// ============================================================
// 导出执行函数
// ============================================================

/**
 * 通过 /images/generations（文生图）或 /images/edits（有输入图时的图生图）生成图片。
 * responseFormat：模型条目配置的 response_format（缺省 b64_json；仅支持 URL 出图的中转站配 "url"）。
 */
export async function generateOpenai(
    apiConfig: { baseUrl: string; apiKey: string },
    params: ToolParams,
    modelId: string,
    /** 占位对齐：openai 类型不消费会话上下文（与 gemini-chat/openai-chat 的 branch 参数同位）。 */
    _branch: readonly unknown[] | undefined,
    signal?: AbortSignal,
    responseFormat: ResponseFormat = DEFAULT_RESPONSE_FORMAT,
    inputImages: Array<{ data: string; mimeType: string }> = [],
    sizeFormat: ImageSizeFormat = DEFAULT_SIZE_FORMAT,
): Promise<Array<{ data: string; mimeType: string }>> {
    if (inputImages.length > 0) {
        // 图生图/编辑：quality 未显式提供时用扩展配置 defaultQuality（与 openai-chat 对齐）；
        // size 取显式 size（优先）或 aspectRatio 按 sizeFormat 映射；
        // 官方可选参数全量透传（edits 有 input_fidelity；editable 模型为 gpt-image 系中转站，非网关模型族）
        const result = await callImagesEdits(
            apiConfig,
            {
                prompt: params.prompt,
                model: modelId,
                images: inputImages,
                n: params.n || DEFAULT_IMAGE_COUNT,
                quality: params.quality ?? getDefaultQuality(),
                size: resolveUpstreamSize(params, sizeFormat),
                responseFormat,
                official: buildOfficialOptions(params, true),
            },
            signal,
        );
        return extractImages(result, signal);
    }

    // 纯文生图：quality 仅显式提供时发送（不发配置默认——网关模型族的 imagen/bfl 不认官方顶层 quality；
    // 官方缺省 auto）；size 取显式 size（优先）或 aspectRatio 按 sizeFormat 映射。
    // 网关模型族（imagen/flux）不发官方顶层 size 与 OfficialImageOptions——
    // imagen 的宽高比走 googleVertex.aspectRatio 专用通道，bfl 的 outputFormat/safetyTolerance 走
    // blackForestLabs（buildProviderOptions），保持旧行为
    const isGateway = isGatewayModelFamily(modelId);
    const result = await callImagesGenerations(
        apiConfig,
        {
            prompt: params.prompt,
            model: modelId,
            n: params.n || DEFAULT_IMAGE_COUNT,
            responseFormat,
            quality: isGateway ? undefined : params.quality,
            size: isGateway ? undefined : resolveUpstreamSize(params, sizeFormat),
            providerOptions: buildProviderOptions(modelId, params),
            official: isGateway ? undefined : buildOfficialOptions(params),
        },
        signal,
    );
    return extractImages(result, signal);
}
