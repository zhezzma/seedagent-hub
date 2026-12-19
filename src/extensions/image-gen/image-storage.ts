/**
 * 图片存储写路径（image-gen 扩展专有）：把生成图片异步持久化到
 * <agentDir>/sessions/<sessionId>/image/（session 里只存 /assets url，消除 base64
 * token 黑洞）与远端图下载中转。
 *
 * 跨扩展公共的读路径/校验链/文本工具（sessionImageDir、路径解析、魔数校验、
 * loadInputImage、statImageAsync、readImageBytesAsync、readImageToBase64Async）
 * 在 @/agent/extension/image-assets.ts；
 * 会话级物理清除（purge）与启动期孤儿对账已统一收敛到核心 session-attachments.ts
 * 整体管理 <agentDir>/sessions/<sessionId>/，本扩展不再重复注册 purge/sweep。
 */

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { formatTimestamp } from "../../shared/date-format.js";
import { withFetchTimeout } from "../../shared/fetch-timeout.js";
import { getImageGenContext } from "./ctx.js";

/** 磁盘绝对路径 → /assets 访问 url（跨平台 sep 处理） */
export const filePathToUrl = (filePath: string): string => getImageGenContext().paths.assetUrl(filePath);

/** mime → 文件扩展名 */
function mimeToExt(mimeType: string): string {
    const lower = mimeType.toLowerCase();
    if (lower.includes("jpeg") || lower.includes("jpg")) return "jpg";
    if (lower.includes("gif")) return "gif";
    if (lower.includes("webp")) return "webp";
    return "png";
}

/**
 * 存盘到 <agentDir>/sessions/<sessionId>/image/，返回磁盘路径 + /assets url。
 */
export async function saveSessionImage(
    base64Data: string,
    mimeType: string,
    sessionId: string,
): Promise<{ absPath: string; url: string }> {
    const ctx = getImageGenContext();
    const dir = ctx.paths.sessionMediaDir(sessionId, "image");
    const maxBytes = ctx.host.media.maxImageBytes;
    const buf = Buffer.from(base64Data, "base64");
    if (buf.length > maxBytes) {
        throw new Error(`图片过大（${buf.length} 字节，上限 ${maxBytes} 字节）：拒绝落盘`);
    }
    await mkdir(dir, { recursive: true });
    // 时间戳部分只保留 [0-9-]：丢弃尾部时区偏移，T/:/. 归一为 -，
    // 整个文件名不含需 URL 编码的特殊字符。
    const timestamp = formatTimestamp()
        .replace(/[+-]\d{2}:\d{2}$/, "")
        .replace(/[^0-9]/g, "-");
    const ext = mimeToExt(mimeType);
    const filename = `image-${timestamp}-${randomUUID().slice(0, 8)}.${ext}`;
    const absPath = join(dir, filename);
    await writeFile(absPath, buf);
    return { absPath, url: filePathToUrl(absPath) };
}

/** 远端图片下载单次超时（毫秒）：防 CDN / 中转站签名链接静默挂死 */
const IMAGE_DOWNLOAD_TIMEOUT_MS = 60_000;

/**
 * 下载远端图片 URL → base64（responseFormat=url 的中转站用）。
 */
export async function downloadImageAsBase64(
    url: string,
    signal?: AbortSignal,
): Promise<{ data: string; mimeType: string }> {
    const response = await fetch(url, { signal: withFetchTimeout(signal, IMAGE_DOWNLOAD_TIMEOUT_MS) });
    if (!response.ok) {
        const bodyText = await response.text().catch(() => "");
        throw new Error(`下载图片失败 (${response.status}): ${url}${bodyText ? ` - ${bodyText.slice(0, 200)}` : ""}`);
    }
    const ctx = getImageGenContext();
    const maxBytes = ctx.host.media.maxImageBytes;
    const contentLength = Number(response.headers.get("content-length") ?? 0);
    if (contentLength > maxBytes) {
        throw new Error(`下载图片过大（content-length ${contentLength} 字节，上限 ${maxBytes} 字节）：${url}`);
    }
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.length > maxBytes) {
        throw new Error(`下载图片过大（${buf.length} 字节，上限 ${maxBytes} 字节）：${url}`);
    }
    const declaredMime = response.headers.get("content-type")?.split(";")[0]?.trim() || "image/png";
    const sniffedMime = (["image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp", "image/x-icon"] as const)
        .find((m) => ctx.host.media.looksLikeImage(buf, m));
    const mimeType = sniffedMime ?? declaredMime;
    if (!ctx.host.media.looksLikeImage(buf, mimeType)) {
        throw new Error(`下载的内容不是有效图片 (content-type: ${declaredMime}): ${url}`);
    }
    return { data: buf.toString("base64"), mimeType };
}
