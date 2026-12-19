/**
 * gemini-chat 生成类型：通过 /chat/completions 端点生成图片。
 *
 * 复用 context-builder 的上下文构建和 API 调用，
 * 只定义 gemini-chat 特有的响应解析逻辑。
 *
 * Gemini Pro Image 的图片在 choices[0].message.images[].image_url.url (data URI) 里。
 */

import { getDefaultContextTurns } from "./types.js";
import type { ImageCompressionConfig } from "./image-compress.js";
import { appendInputImages, buildContextMessages, callChatCompletions, compressContextImages } from "./context-builder.js";

// ============================================================
// 响应结构
// ============================================================

/** Gemini chat completions 图片响应格式 */
interface GeminiImageResponse {
    choices?: Array<{
        message?: {
            images?: Array<{ image_url?: { url?: string } }>;
        };
    }>;
}

// ============================================================
// 图片提取
// ============================================================

/** 从 Gemini 响应中提取图片 */
function extractImages(result: GeminiImageResponse): Array<{ data: string; mimeType: string }> {
    const images: Array<{ data: string; mimeType: string }> = [];
    const msgImages = result?.choices?.[0]?.message?.images;

    if (Array.isArray(msgImages)) {
        for (const img of msgImages) {
            const url: string = img?.image_url?.url || "";
            if (url.startsWith("data:")) {
                const match = url.match(/^data:([^;]+);base64,(.+)$/);
                if (match) {
                    images.push({ data: match[2], mimeType: match[1] });
                }
            }
        }
    }

    if (images.length === 0) {
        throw new Error("API 响应中未包含有效的图片数据。");
    }
    return images;
}

// ============================================================
// 导出执行函数
// ============================================================

/**
 * 通过 /chat/completions 端点生成图片（Gemini Pro Image）。
 * 自动注入 session 上下文，支持图片编辑。
 * inputImages（generate_image 的 images 参数）追加为尾部纯图片 user 消息，
 * 由 mergePromptIntoTrailingImageMessage 与 prompt 合并成同一条 multimodal 消息。
 */
export async function generateGeminiChat(
    apiConfig: { baseUrl: string; apiKey: string },
    prompt: string,
    modelId: string,
    branch: readonly unknown[] | undefined,
    contextTurns: number,
    signal?: AbortSignal,
    inputImages: Array<{ data: string; mimeType: string }> = [],
    compressionConfig?: ImageCompressionConfig,
): Promise<Array<{ data: string; mimeType: string }>> {
    const turns = contextTurns ?? getDefaultContextTurns();
    const contextMessages = await buildContextMessages(branch, turns);
    // 先压缩历史上下文图片，再追加 inputImages：显式 inputImages 在 index.ts 入口已压缩，
    // 避免对其重复 wasm 解码；compressContextImages 未变更时返回原引用，有 inputImages 时浅拷贝后追加
    const compressedMessages = await compressContextImages(contextMessages, compressionConfig);
    const finalMessages = inputImages.length > 0 ? [...compressedMessages] : compressedMessages;
    appendInputImages(finalMessages, inputImages);
    const result = await callChatCompletions(apiConfig, modelId, prompt, signal, finalMessages);
    return extractImages(result as GeminiImageResponse);
}
