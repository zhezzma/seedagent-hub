/**
 * openai-chat 生成类型：优先通过 /images/edits 编辑图片；若处理后的上下文里没有输入图，则回退到 /images/generations。
 *
 * 这里必须先经过 buildContextMessages() 的上下文清洗与裁剪，再从“处理后的消息”里取图片：
 *   - prompt：仍取当前 session 中最后一条 user 文本消息
 *   - image：取处理后上下文中最后一条带图片的 user 消息里的全部图片
 *
 * 这两者可能不是同一条消息：
 *   - 最后一条 user 消息可能只有文本（例如“把它改成蓝色”）
 *   - 最后一条带图 user 消息可能更早（例如上一轮上传的原图）
 */

import { DEFAULT_RESPONSE_FORMAT, DEFAULT_SIZE_FORMAT, DEFAULT_IMAGE_COUNT, getDefaultQuality, type ImageSizeFormat, type ResponseFormat, type ToolParams } from "./types.js";
import { buildOfficialOptions, callImagesEdits, callImagesGenerations, extractImages, resolveUpstreamSize } from "./images-api.js";
import type { ImageCompressionConfig } from "./image-compress.js";
import { buildContextMessages, mergePromptIntoTrailingImageMessage, compressContextImages, type ChatMessage, type ChatContentPart } from "./context-builder.js";

// ============================================================
// 内容提取工具
// ============================================================

function parseDataUrl(url: string): { data: string; mimeType: string } | null {
    const match = url.match(/^data:([^;]+);base64,(.+)$/);
    if (!match) {
        return null;
    }
    return {
        mimeType: match[1] || "image/png",
        data: match[2],
    };
}

// ============================================================
// 上下文解析
// ============================================================

/**
 * 从 buildContextMessages() 的结果里，找到最后一条带图片的 user 消息，并取出其中全部图片。
 *
 * 这里用处理后的上下文而不是原始 branch，目的是复用已有的上下文裁剪逻辑：
 * - 它会自动跳过尾部纯文本触发消息
 * - 它会保留上一轮真正作为“原图”的 user 图片消息
 */
function resolveLastUserTextMessage(messages: ChatMessage[]): ChatMessage | null {
    for (let i = messages.length - 1; i >= 0; i--) {
        const message = messages[i];
        if (message.role !== "user") {
            continue;
        }

        if (typeof message.content === "string") {
            if (message.content.trim()) {
                return message;
            }
            continue;
        }

        if (message.content.some((part): part is Extract<ChatContentPart, { type: "text" }> => part.type === "text" && part.text.trim().length > 0)) {
            return message;
        }
    }

    return null;
}

function resolveLastUserImageMessage(messages: ChatMessage[]): ChatMessage | null {
    for (let i = messages.length - 1; i >= 0; i--) {
        const message = messages[i];
        if (message.role !== "user" || !Array.isArray(message.content)) {
            continue;
        }

        const hasDataImage = message.content.some(
            (part) => part.type === "image_url" && parseDataUrl(part.image_url?.url || "") !== null,
        );
        if (hasDataImage) {
            return message;
        }
    }

    return null;
}

function extractImagesFromMessage(message: ChatMessage): Array<{ data: string; mimeType: string }> {
    if (!Array.isArray(message.content)) {
        return [];
    }

    return message.content
        .filter((part): part is Extract<ChatContentPart, { type: "image_url" }> => part.type === "image_url")
        .map((part) => parseDataUrl(part.image_url?.url || ""))
        .filter((image): image is { data: string; mimeType: string } => !!image);
}

function extractPromptFromMessage(message: ChatMessage | null): string {
    if (!message) {
        return "";
    }

    if (typeof message.content === "string") {
        return message.content.trim();
    }

    return message.content
        .filter((part): part is Extract<ChatContentPart, { type: "text" }> => part.type === "text")
        .map((part) => part.text.trim())
        .filter(Boolean)
        .join("\n")
        .trim();
}

// ============================================================
// 导出执行函数
// ============================================================

/**
 * openai-chat 图片生成入口：
 *
 * - 先用 buildContextMessages() 构建上下文
 * - inputImages（generate_image 的 images 参数）追加为尾部纯图片 user 消息
 * - 再用 mergePromptIntoTrailingImageMessage() 复用与 chat-completions 一致的尾部处理语义
 * - prompt 取 merge 结果里最后一条有文本的 user 消息
 * - 输入图取 merge 结果里最后一条带图的 user 消息中的全部图片（显式 images 优先）
 * - 这两者可能不是同一条消息
 * - 有输入图时走 /images/edits
 * - 无输入图时回退 /images/generations
 * - options.quality 透传为上游 quality（未提供时用扩展配置 defaultQuality）；options.size（官方 WIDTHxHEIGHT/auto，
 *   优先）或 options.aspectRatio 按 options.sizeFormat 映射为上游 size（official → WIDTHxHEIGHT；ratio → 原样传值如 "16:9"）
 * - 官方可选生成参数（n/background/complexity/moderation/inputFidelity/outputFormat/outputCompression/frameCount/
 *   frameDurationMs）显式提供时透传；inputFidelity 仅 edits 分支携带（官方 generations 无此参数）
 * - options.contextTurns 必填，由调用方解析默认值（index.ts 兜底扩展配置 defaultContextTurns，缺省 1）
 */
/** openai-chat 生成选项（派生自 ToolParams，消除与 images-adapters/index 的字段重复声明）。 */
export type OpenaiChatOptions = Partial<
    Omit<ToolParams, "prompt" | "images" | "model" | "contextTurns" | "safetyFilterLevel" | "safetyTolerance">
> & {
    contextTurns: number;
    responseFormat?: ResponseFormat;
    sizeFormat?: ImageSizeFormat;
    imageCompression?: ImageCompressionConfig;
};

export async function generateOpenaiChat(
    apiConfig: { baseUrl: string; apiKey: string },
    prompt: string,
    modelId: string,
    branch: readonly unknown[] | undefined,
    options: OpenaiChatOptions,
    signal?: AbortSignal,
    inputImages: Array<{ data: string; mimeType: string }> = [],
): Promise<Array<{ data: string; mimeType: string }>> {
    let effectivePrompt: string;
    let resolvedImages: Array<{ data: string; mimeType: string }>;

    if (inputImages.length > 0) {
        // 显式 inputImages 在 index.ts 入口已压缩，且优先于 session 历史图：
        // 不再对历史图片读盘/压缩，仅走文本投影取 effectivePrompt，直接使用 inputImages
        const textContext = await buildContextMessages(branch, options.contextTurns, { includeImages: false });
        const mergedMessages = mergePromptIntoTrailingImageMessage(textContext, prompt);
        effectivePrompt = extractPromptFromMessage(resolveLastUserTextMessage(mergedMessages));
        resolvedImages = inputImages;
    } else {
        const contextMessages = await buildContextMessages(branch, options.contextTurns);
        const mergedMessages = mergePromptIntoTrailingImageMessage(contextMessages, prompt);
        effectivePrompt = extractPromptFromMessage(resolveLastUserTextMessage(mergedMessages));
        // 先定位最后一条带图 user 消息，仅压缩该条消息里的图片（更早轮次的历史图无需压缩）
        const lastImageMessage = resolveLastUserImageMessage(mergedMessages);
        if (lastImageMessage) {
            const [compressedMessage] = await compressContextImages([lastImageMessage], options.imageCompression);
            resolvedImages = extractImagesFromMessage(compressedMessage);
        } else {
            resolvedImages = [];
        }
    }

    if (!effectivePrompt) {
        throw new Error("merge 后未找到最后一条有效的用户文本消息，无法生成图片。");
    }

    // quality 同名透传（未显式提供时用扩展配置 defaultQuality，缺省 high，保证上游始终收到 quality）；
    // size 取显式 size（官方 WIDTHxHEIGHT/auto，优先）或 aspectRatio 按 sizeFormat 映射，都未提供时不发送；
    // n 缺省 1（官方 1-10；openai-chat 模型为 gpt-image 系中转站，非网关模型族，官方顶层参数直接透传）；
    // responseFormat 为模型条目配置（缺省 b64_json）：generations 与 edits 均仅 "url" 时携带
    // （images-api 内控制，官方 GPT image 模型不支持该 legacy 参数）
    const upstreamOptions = {
        quality: options.quality ?? getDefaultQuality(),
        size: resolveUpstreamSize(options, options.sizeFormat ?? DEFAULT_SIZE_FORMAT),
        responseFormat: options.responseFormat ?? DEFAULT_RESPONSE_FORMAT,
        n: options.n ?? DEFAULT_IMAGE_COUNT,
    };

    const result = resolvedImages.length > 0
        ? await callImagesEdits(
            apiConfig,
            {
                prompt: effectivePrompt,
                model: modelId,
                images: resolvedImages,
                n: upstreamOptions.n,
                quality: upstreamOptions.quality,
                size: upstreamOptions.size,
                responseFormat: upstreamOptions.responseFormat,
                official: buildOfficialOptions(options, true),
            },
            signal,
        )
        : await callImagesGenerations(
            apiConfig,
            {
                prompt: effectivePrompt,
                model: modelId,
                n: upstreamOptions.n,
                quality: upstreamOptions.quality,
                size: upstreamOptions.size,
                responseFormat: upstreamOptions.responseFormat,
                official: buildOfficialOptions(options, false),
            },
            signal,
        );

    return extractImages(result, signal);
}
