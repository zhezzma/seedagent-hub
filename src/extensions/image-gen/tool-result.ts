/**
 * 构造供 LLM 消费的图片生成结果与常驻回复纪律文本。
 * 展示指令不随每次生成的 toolResult 重复，常驻 system prompt section
 * （index.ts 注册 image-gen-reply-policy）；客户端展示由最终回复中的
 * Markdown 图片语法承担。
 */

/** 常驻回复纪律（system prompt section 内容）：地址即路径，嵌入回复即可展示。 */
export function buildImageReplyPolicy(): string {
    return [
        "## 图片回复纪律",
        "- generate_image 的工具结果只报模型与图片地址；回复时必须把每个地址以 Markdown 图片语法（`![图片](地址)`）嵌入正文，让用户直接看到——地址就是图片路径，不要只输出地址或描述图片已生成。",
    ].join("\n");
}

/** 工具结果文本：摘要（模型 + 张数）+ 地址列表，仅此而已。 */
export function buildImageToolResultText(summary: string, imageUrls: string[]): string {
    if (imageUrls.length === 0) {
        return `${summary} 图片未保存，无法向用户提供图片地址。`;
    }

    return [summary, imageUrls.join("\n")].join("\n");
}
