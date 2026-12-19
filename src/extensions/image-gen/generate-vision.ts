/**
 * vision 识图：通过框架的 directCall 调用识图模型，发送图片 + prompt，返回文本描述。
 *
 * 当主对话模型不支持图片输入时，view_image 工具自动 fallback 到识图模型。
 * 使用 resolveModel + directCall 复用框架的 provider 适配和鉴权，
 * 不需要在扩展内手动管理 baseUrl/apiKey。
 */

import { getImageGenContext } from "./ctx.js";

/** 默认识图 prompt */
const DEFAULT_VISION_PROMPT = "请详细描述这张图片的内容。";

/**
 * 调用识图模型识别图片内容。
 *
 * @param provider     识图模型的 provider ID（对应 modelRegistry 中已注册的 provider）
 * @param modelId      识图模型 ID
 * @param imageBase64  图片的 base64 编码（不含 data: 前缀）
 * @param mimeType     图片 MIME 类型（如 image/png）
 * @param prompt       识图指令；为空时使用默认描述 prompt
 * @param signal       AbortSignal
 * @returns 识图模型的文本描述
 */
export async function describeImage(
    provider: string,
    modelId: string,
    imageBase64: string,
    mimeType: string,
    prompt?: string,
    signal?: AbortSignal,
): Promise<string> {
    const ctx = getImageGenContext();
    const resolved = await ctx.models.resolveModel({ provider, model: modelId });
    if (!resolved) {
        throw new Error(`无法解析识图模型：${provider}/${modelId}`);
    }

    const actualPrompt = prompt?.trim() || DEFAULT_VISION_PROMPT;

    const result = (await ctx.models.directCall(resolved, {
        messages: [
            {
                role: "user",
                content: [
                    { type: "text", text: actualPrompt },
                    { type: "image", data: imageBase64, mimeType },
                ],
                timestamp: Date.now(),
            },
        ],
        timeoutMs: 300_000,
        ...(signal ? { signal } : {}),
    })) as { text: string };

    return result.text.trim();
}
