/**
 * /images/generations 与 /images/edits 的共享调用层（openai 与 openai-chat 两种生成类型复用）。
 *
 * - generations：JSON body；response_format 仅在 responseFormat="url" 时携带
 *   （官方 GPT image 模型不支持该 legacy 参数，缺省 b64_json 靠上游默认行为，与 edits 同款语义）
 * - edits：multipart FormData；response_format 仅在 responseFormat="url" 时携带
 *   （官方 gpt-image-1 的 edits 不接受该参数；仅 URL 出图的中转站需要显式声明）
 * - 官方可选生成参数（OfficialImageOptions，GPT image 模型）：显式提供时才发送，
 *   snake_case 键统一由 officialParamsBody 生成，generations 的 JSON body 与 edits 的 FormData 共用
 * - 响应解析统一支持 b64_json 与 url 两种条目（OpenAI images 规范的两个可选字段），
 *   url 条目经 downloadImageAsBase64 下载转 base64（中转站 URL 多带过期签名，不可直接引用）
 */

import type { ImageGenerationResponse, ImageSizeFormat, ResponseFormat, ToolParams } from "./types.js";
import { aspectRatioToImageSize } from "./types.js";
import { downloadImageAsBase64 } from "./image-storage.js";
import { withFetchTimeout } from "../../shared/fetch-timeout.js";

/** 单次生图/编图上游请求超时（毫秒）：防上游 TCP 半开/静默挂死无限悬挂 */
const IMAGE_API_FETCH_TIMEOUT_MS = 180_000;

// ============================================================
// 内容工具
// ============================================================

function imageExtension(mimeType: string): string {
    const lower = mimeType.toLowerCase();
    if (lower.includes("jpeg") || lower.includes("jpg")) return "jpg";
    if (lower.includes("gif")) return "gif";
    if (lower.includes("webp")) return "webp";
    return "png";
}

/** 按 base64 前缀（即文件魔数）推断图片类型；无法识别时回退 image/png */
function inferMimeTypeFromBase64(base64Data: string): string {
    const normalized = base64Data.trim();
    if (normalized.startsWith("iVBORw0KGgo")) return "image/png";
    if (normalized.startsWith("/9j/")) return "image/jpeg";
    if (normalized.startsWith("R0lGOD")) return "image/gif";
    if (normalized.startsWith("UklGR")) return "image/webp";
    return "image/png";
}

// ============================================================
// 官方可选生成参数
// ============================================================

/**
 * 官方 /images/generations 与 /images/edits 的可选生成参数（GPT image 模型；显式提供时才发送）。
 * 与官方 body 参数同名直译（驼峰 → snake_case 在 officialParamsBody 统一处理）；
 * input_fidelity 仅 edits 请求携带（官方 generations 无此参数，由调用方不填）。
 */
export type OfficialImageOptions = Pick<
    ToolParams,
    | "background"
    | "complexity"
    | "moderation"
    | "inputFidelity"
    | "outputFormat"
    | "outputCompression"
    | "frameCount"
    | "frameDurationMs"
>;

/**
 * 提取官方可选生成参数（GPT image 模型）：工具参数显式提供时才透传；
 * includeInputFidelity 仅在 /images/edits 请求置 true（官方 /images/generations 无此参数）。
 */
export function buildOfficialOptions(
    source: OfficialImageOptions,
    includeInputFidelity = false,
): OfficialImageOptions {
    return {
        background: source.background,
        complexity: source.complexity,
        moderation: source.moderation,
        ...(includeInputFidelity ? { inputFidelity: source.inputFidelity } : {}),
        outputFormat: source.outputFormat,
        outputCompression: source.outputCompression,
        frameCount: source.frameCount,
        frameDurationMs: source.frameDurationMs,
    };
}

/** size 终值：显式 size（官方 WIDTHxHEIGHT/auto 原样透传）优先，其次 aspectRatio 按 sizeFormat 映射 */
export function resolveUpstreamSize(
    source: { size?: string; aspectRatio?: string },
    sizeFormat: ImageSizeFormat,
): string | undefined {
    return source.size ?? (sizeFormat === "ratio" ? source.aspectRatio : aspectRatioToImageSize(source.aspectRatio));
}

/** 官方可选生成参数 → 请求体键值（snake_case；显式提供时才带上）；generations 的 JSON body 与 edits 的 FormData 共用 */
function officialParamsBody(official: OfficialImageOptions | undefined): Record<string, unknown> {
    if (!official) return {};
    const body: Record<string, unknown> = {};
    if (official.background !== undefined) body.background = official.background;
    if (official.complexity !== undefined) body.complexity = official.complexity;
    if (official.moderation !== undefined) body.moderation = official.moderation;
    if (official.inputFidelity !== undefined) body.input_fidelity = official.inputFidelity;
    if (official.outputFormat !== undefined) body.output_format = official.outputFormat;
    if (official.outputCompression !== undefined) body.output_compression = official.outputCompression;
    if (official.frameCount !== undefined) body.frame_count = official.frameCount;
    if (official.frameDurationMs !== undefined) body.frame_duration_ms = official.frameDurationMs;
    return body;
}

// ============================================================
// /images/generations
// ============================================================

export interface ImagesGenerationsRequest {
    prompt: string;
    model: string;
    n: number;
    responseFormat: ResponseFormat;
    quality?: string;
    size?: string;
    /** vercel-ai-gateway 等网关的模型族参数（googleVertex/blackForestLabs），原样并入 JSON body */
    providerOptions?: Record<string, unknown>;
    /** 官方可选生成参数（GPT image 模型），显式提供时才发送 */
    official?: OfficialImageOptions;
}

export async function callImagesGenerations(
    apiConfig: { baseUrl: string; apiKey: string },
    request: ImagesGenerationsRequest,
    signal?: AbortSignal,
): Promise<ImageGenerationResponse> {
    const requestBody: Record<string, unknown> = {
        model: request.model,
        prompt: request.prompt,
        n: request.n,
    };
    // response_format 仅在 responseFormat="url" 时显式携带（与 edits 同款语义）：
    // 官方 GPT image 模型不支持该 legacy 参数，显式发送会 400；缺省 b64_json 靠上游默认行为
    if (request.responseFormat === "url") {
        requestBody.response_format = "url";
    }
    // 可选参数仅在显式提供时透传，避免上游对空值报错
    if (request.quality) requestBody.quality = request.quality;
    if (request.size) requestBody.size = request.size;
    if (request.providerOptions) requestBody.providerOptions = request.providerOptions;
    Object.assign(requestBody, officialParamsBody(request.official));

    const response = await fetch(`${apiConfig.baseUrl}/images/generations`, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${apiConfig.apiKey}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify(requestBody),
        signal: withFetchTimeout(signal, IMAGE_API_FETCH_TIMEOUT_MS),
    });

    if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`图片生成请求失败 (${response.status}): ${errorText}`);
    }

    const result = (await response.json()) as ImageGenerationResponse;
    if (!Array.isArray(result?.data) || result.data.length === 0) {
        throw new Error("API 未返回任何图片数据。");
    }
    return result;
}

// ============================================================
// /images/edits
// ============================================================

export interface ImagesEditsRequest {
    prompt: string;
    model: string;
    images: Array<{ data: string; mimeType: string }>;
    n: number;
    responseFormat: ResponseFormat;
    quality?: string;
    size?: string;
    /** 官方可选生成参数（GPT image 模型，含仅 edits 有的 input_fidelity），显式提供时才发送 */
    official?: OfficialImageOptions;
}

export async function callImagesEdits(
    apiConfig: { baseUrl: string; apiKey: string },
    request: ImagesEditsRequest,
    signal?: AbortSignal,
): Promise<ImageGenerationResponse> {
    const form = new FormData();
    form.set("prompt", request.prompt);
    form.set("model", request.model);
    form.set("n", String(request.n));
    // 可选参数仅在显式提供时透传；size 由工具的 aspectRatio 映射而来
    if (request.quality) form.set("quality", request.quality);
    if (request.size) form.set("size", request.size);
    if (request.responseFormat === "url") {
        // 官方 gpt-image-1 的 edits 不接受 response_format，默认不携带；
        // 仅 URL 出图的中转站需显式声明（实测该参数与 quality/size 可共存）
        form.set("response_format", "url");
    }
    // 官方可选生成参数（snake_case 键；FormData 值统一转字符串）
    for (const [key, value] of Object.entries(officialParamsBody(request.official))) {
        form.set(key, String(value));
    }

    // 多图字段名 image[]：openai-node SDK 语义（internal/uploads.js 对任意数组字段加 "[]" 后缀，官方 curl 示例同款）；
    // 单图字段名 image：官方 curl 文档惯例（注意 SDK 对单元素数组也会变 image[]，这里有意对齐文档而非 SDK）。
    // 中转站兼容性已实测：tomapi/mlgb7 对两种命名均接受。
    const imageField = request.images.length > 1 ? "image[]" : "image";
    request.images.forEach((image, index) => {
        const ext = imageExtension(image.mimeType);
        const blob = new Blob([Buffer.from(image.data, "base64")], { type: image.mimeType });
        form.append(imageField, blob, `image-${index + 1}.${ext}`);
    });

    const response = await fetch(`${apiConfig.baseUrl}/images/edits`, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${apiConfig.apiKey}`,
        },
        body: form,
        signal: withFetchTimeout(signal, IMAGE_API_FETCH_TIMEOUT_MS),
    });

    if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`图片编辑请求失败 (${response.status}): ${errorText}`);
    }

    const result = (await response.json()) as ImageGenerationResponse;
    if (!Array.isArray(result?.data) || result.data.length === 0) {
        throw new Error("API 未返回任何图片数据。");
    }
    return result;
}

// ============================================================
// 响应提取
// ============================================================

/** 从 /images/edits 或 /images/generations 的统一响应中提取图片；url 条目下载转 base64 */
export async function extractImages(
    result: ImageGenerationResponse,
    signal?: AbortSignal,
): Promise<Array<{ data: string; mimeType: string }>> {
    const images: Array<{ data: string; mimeType: string }> = [];

    if (Array.isArray(result?.data)) {
        for (const item of result.data) {
            if (item?.b64_json) {
                images.push({
                    data: item.b64_json,
                    mimeType: inferMimeTypeFromBase64(item.b64_json),
                });
            } else if (item?.url) {
                images.push(await downloadImageAsBase64(item.url, signal));
            }
        }
    }

    if (images.length === 0) {
        throw new Error("API 响应中未包含有效的图片数据。");
    }
    return images;
}
