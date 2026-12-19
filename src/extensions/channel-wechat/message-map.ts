import { createHash } from 'node:crypto';
import { getWechatContext } from './ctx.js';

export type WechatPromptImage = { type: 'image'; url: string; mimeType: string };

export function buildChannelWechatSessionKey(peerUserId: string, agentId: string): string {
    return `weixin:${peerUserId}:${agentId}`;
}

/**
 * 短 agentId：不再直接用完整 peerUserId（形如 o9cq809uPUT8U1gdKH6Y8ejE-PDM@im.wechat，过长）。
 * 用 sha256 前 8 位稳定派生，同一 peer 恒定，重新登录不会新建 agent。
 */
export function buildWechatAgentId(peerUserId: string): string {
    return `wx-${createHash('sha256').update(peerUserId).digest('hex').slice(0, 8)}`;
}

const SUPPORTED_INBOUND_IMAGE_MIMES: Record<string, string> = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/gif': 'gif',
    'image/webp': 'webp',
    'image/bmp': 'bmp',
    'image/x-icon': 'ico',
};

function normalizeInboundImageMime(rawMime: string): string {
    const base = rawMime.split(';')[0]?.trim().toLowerCase() ?? '';
    return base === 'image/jpg' ? 'image/jpeg' : base;
}

export function assertInboundMediaIsImage(mimeType: string): void {
    // Generic media naming is reserved for future expansion, but the current
    // prompt mapping path only knows how to construct image parts.
    const normalized = normalizeInboundImageMime(mimeType);
    if (!normalized.startsWith('image/')) {
        throw new Error('Only image media is currently supported by channel-wechat prompt mapping');
    }
}

/**
 * 将微信入站图片落盘至 `<agentDir>/sessions/<sessionId>/attachments/`，
 * 返回标准 URL 形态的 `PromptRequest["images"]`（对齐新会话附件硬切契约，不再传 base64）。
 */
export async function saveInboundMediaAsPromptImages(
    sessionId: string,
    buffer: Buffer,
    mimeType: string,
): Promise<WechatPromptImage[]> {
    const ctx = getWechatContext();
    const maxBytes = ctx.host.media.maxImageBytes;
    assertInboundMediaIsImage(mimeType);
    if (buffer.byteLength === 0) {
        throw new Error('Inbound image is empty');
    }
    if (buffer.byteLength > maxBytes) {
        throw new Error(`Inbound image exceeds ${maxBytes} bytes limit`);
    }
    const normalizedMime = normalizeInboundImageMime(mimeType);
    // 优先嗅探真实魔数，避免微信侧上报泛化/错误 MIME（同时拒绝 SVG/非白名单伪装图）
    const sniffedMime = (['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp', 'image/x-icon'] as const)
        .find((m) => ctx.host.media.looksLikeImage(buffer, m));
    const effectiveMime = sniffedMime ?? (SUPPORTED_INBOUND_IMAGE_MIMES[normalizedMime] ? normalizedMime : undefined);
    if (!effectiveMime || !ctx.host.media.looksLikeImage(buffer, effectiveMime)) {
        throw new Error(`Unsupported or invalid inbound image content (${normalizedMime})`);
    }
    const ext = SUPPORTED_INBOUND_IMAGE_MIMES[effectiveMime];
    const saved = (await ctx.sessions.saveAttachment(sessionId, {
        name: `wechat-inbound.${ext}`,
        content: buffer,
        mimeType: effectiveMime,
    })) as { url: string; mimeType: string };
    return [{
        type: 'image',
        url: saved.url,
        mimeType: saved.mimeType,
    }];
}

/**
 * 从入站消息提取内联引用上下文（对齐上游 inbound.ts applyInlineQuoteContext 的文本还原部分）：
 * 遍历全部 item 找 ref_msg，取 title 与内嵌 message_item 拼成可读前缀。
 * 仅 svr_id 无内联内容的引用需要 quote-store（SQLite 旁路存储，规划外特性），降级为占位提示。
 */
export function buildQuotePrefix(rawMessage: any): string {
    const ref = Array.isArray(rawMessage?.item_list)
        ? rawMessage.item_list.find((item: any) => item?.ref_msg)?.ref_msg
        : undefined;
    if (!ref) return '';

    const parts: string[] = [];
    if (typeof ref.title === 'string' && ref.title.trim()) parts.push(ref.title.trim());
    const inner = ref.message_item;
    if (inner) {
        if (typeof inner.text_item?.text === 'string' && inner.text_item.text.trim()) {
            parts.push(inner.text_item.text.trim());
        } else if (inner.image_item) {
            parts.push('[图片]');
        } else if (inner.voice_item) {
            parts.push(typeof inner.voice_item.text === 'string' && inner.voice_item.text.trim()
                ? `语音：${inner.voice_item.text.trim()}`
                : '[语音]');
        } else if (inner.video_item) {
            parts.push('[视频]');
        } else if (inner.file_item) {
            parts.push(`[文件：${inner.file_item.file_name ?? '未知'}]`);
        }
    }
    if (parts.length === 0) return '[引用了一条消息（内容未提供）]\n';
    return `[引用消息：${parts.join(' | ')}]\n`;
}
