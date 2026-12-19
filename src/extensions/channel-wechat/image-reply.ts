import { existsSync, statSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import { getWechatContext } from "./ctx.js";

const ASSET_MARKDOWN_IMAGE_SOURCE = String.raw`!\[(?:\\.|[^\]\\])*\]\(\s*(?:<(\/assets\/[^>\s]+)>|(\/assets\/[^\s)]+))(?:\s+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'))?\s*\)`;

function assetMarkdownImageRegex(): RegExp {
    // RegExp 带全局 lastIndex 状态；每次调用新建实例，避免并发消费者互相影响。
    return new RegExp(ASSET_MARKDOWN_IMAGE_SOURCE, "g");
}

/** 去掉紧贴 URL 尾部的中英文标点（模型常把句号/逗号粘在 path 后）。 */
function trimTrailingUrlPunctuation(url: string): string {
    return url.replace(/[.,;:!?。，、；：！？)'"”’]+$/u, "");
}

/**
 * 从文本中提取所有 /assets 开头的 URL（纯文本或 Markdown 图片语法均可）。
 *
 * 用于从 image-generation 能力工具结果中恢复图片地址——
 * toolResult 只含纯文本 URL 列表（不含 ![](url) 以免客户端重复渲染），
 * 所以不能用 extractMarkdownImageUrls。
 */
export function extractAssetUrls(text: string): string[] {
    const urls: string[] = [];
    // 不吞空白与常见 Markdown/括号定界符；尾部标点再二次剥离。
    const re = /\/assets\/[^\s\])>'"”’]+/g;
    let match: RegExpExecArray | null;
    while ((match = re.exec(text)) !== null) {
        const url = trimTrailingUrlPunctuation(match[0]);
        if (url.startsWith("/assets/")) urls.push(url);
    }
    return urls;
}

/** 从文本中移除所有 /assets Markdown 图片，保留周围文字。 */
export function stripMarkdownImages(text: string): string {
    return text.replace(assetMarkdownImageRegex(), "");
}

/** 只移除 URL 已在指定集合中的 /assets Markdown 图片。 */
export function stripMarkdownImagesByUrl(text: string, urls: ReadonlySet<string>): string {
    return text.replace(assetMarkdownImageRegex(), (markdown, angleUrl: string | undefined, plainUrl: string | undefined) => {
        const url = angleUrl ?? plainUrl;
        // 捕获组可能同时缺失（理论上不该发生）；缺失时保留原文，避免把 undefined 传给 Set.has。
        return url && urls.has(url) ? "" : markdown;
    });
}

/**
 * 校验并解析可向外部渠道发送的当前 session 图片。
 * 限制来源目录、图片白名单与公开 assets 相同的大小上限，避免 LLM Markdown
 * 引用 data 根目录内的配置/凭据或其他 session 文件。
 */
export function resolveSessionImageForDelivery(
    url: string,
    sessionId: string,
): { filePath: string; mimeType: string } | null {
    const ctx = getWechatContext();
    const mimeType = ctx.host.media.imageMimeFromPath(url);
    if (!mimeType) return null;

    try {
        const filePath = ctx.host.media.resolveImageUrlToPath(url);
        const sessionDir = ctx.paths.sessionMediaDir(sessionId, "images");
        const rel = relative(sessionDir, filePath);
        if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
        if (!existsSync(filePath)) return null;
        const st = statSync(filePath);
        if (!st.isFile() || st.size > ctx.host.media.maxImageBytes) return null;
        return { filePath, mimeType };
    } catch {
        return null;
    }
}

function messageText(message: any): string {
    if (typeof message?.content === "string") return message.content;
    if (!Array.isArray(message?.content)) return "";
    return message.content
        .filter((part: any) => part?.type === "text" && typeof part.text === "string")
        .map((part: any) => part.text)
        .join("");
}

/** 本回合消息（从最后一条 user 消息（含）开始）——旧 getCurrentTurnMessages 的本地版
 * （@/agent/session/messages.js 已随旧会话层删除；不按消息数 slice，自动 compaction
 * 重建历史后仍能稳定定位 turn 起点，语义与 questionnaire 的 currentTurnOf 同源）。 */
export function getCurrentTurnMessages(messages: any[]): any[] {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
        if (messages[index]?.role === 'user') return messages.slice(index);
    }
    return messages;
}

/** 从本轮具备 "image-generation" 能力的工具结果中恢复 /assets 图片 URL（零工具名硬编码；
 *  仅消费该能力集合内的工具结果，避免 bash/read/grep 打印历史图片路径导致微信误重发旧图）。 */
export function extractGeneratedImageUrlsFromMessages(
    messages: any[],
    _opts?: { agentId?: string },
): string[] {
    const imageGenTools = new Set(
        getWechatContext().host.contracts.toolsForCapability("image-generation"),
    );
    if (imageGenTools.size === 0) return [];
    const urls = new Set<string>();
    for (const message of messages) {
        if (message?.role !== "toolResult") continue;
        if (typeof message.toolName !== "string" || !imageGenTools.has(message.toolName)) continue;
        for (const url of extractAssetUrls(messageText(message))) urls.add(url);
    }
    return [...urls];
}

export function stripSuccessfullySentMarkdownImages(text: string, sentUrls: ReadonlySet<string>): string {
    return stripMarkdownImagesByUrl(text, sentUrls);
}

export function buildDeliveredImageReplyText(
    assistantText: string,
    generatedUrls: readonly string[],
    sentUrls: ReadonlySet<string>,
): string {
    const visibleText = stripSuccessfullySentMarkdownImages(assistantText, sentUrls).trim();
    // 用精确 URL 集合判断，避免 String.includes 对路径前缀/子串的误匹配。
    const visibleUrls = new Set([
        ...getWechatContext().host.media.extractMarkdownImageUrls(visibleText),
        ...extractAssetUrls(visibleText),
    ]);
    const missingUrls = generatedUrls.filter((url) => !sentUrls.has(url) && !visibleUrls.has(url));
    return [visibleText, ...missingUrls].filter(Boolean).join("\n");
}

/**
 * 跨流式 flush 过滤 Markdown 图片。未闭合的 `![...` 尾部会暂存到下一次 push，
 * 防止 `/assets` 图片语法被拆成多个微信文本消息；finish 时释放剩余普通文本。
 */
export function createMarkdownImageStreamFilter(): {
    push(text: string): string;
    finish(): string;
} {
    let pending = "";

    return {
        push(text: string): string {
            const combined = pending + text;
            pending = "";

            const candidateStart = combined.lastIndexOf("![");
            if (candidateStart >= 0) {
                const candidate = combined.slice(candidateStart);
                if (!candidate.includes(")")) {
                    pending = candidate;
                    return stripMarkdownImages(combined.slice(0, candidateStart));
                }
            }

            // stream-buffer 把 ASCII `!` 当强断句边界，可能正好把 `![` 拆开。
            // 暂存末尾单独的 `!`，下一块不是 `[` 时会作为普通文本一起释放。
            if (combined.endsWith("!")) {
                pending = "!";
                return stripMarkdownImages(combined.slice(0, -1));
            }

            return stripMarkdownImages(combined);
        },
        finish(): string {
            const tail = pending;
            pending = "";
            // 单独的 `!` 来自强断句边界暂存，属于正文，必须释放。
            if (tail === "!") return "!";
            // 未闭合的 `![...` 无法判断是否为目标图片；宁可丢弃，也不能把 Markdown
            // 碎片发到微信并破坏与最终完整正文的前缀 reconciliation。
            return "";
        },
    };
}
