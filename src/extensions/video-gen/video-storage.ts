/**
 * 视频存储写路径（video-gen 扩展专有）：把上游生成成片流式下载持久化到
 * <agentDir>/sessions/<sessionId>/video/（session 里只存 /assets url）。
 * 会话级物理清除（purge）与启动期孤儿对账已统一收敛到核心 session-attachments.ts
 * 整体管理 <agentDir>/sessions/<sessionId>/，本扩展不再重复注册 purge/sweep。
 *
 * 下载失败分两类（VideoSaveError.retryable，video-task 轮询面据此决定重试或
 * 终态）：网络抖动 / HTTP 非 2xx / 流中断 → 可重试（下一轮重新查询拿新地址，
 * 签名 URL 过期自愈）；sessionId 非法 / 超限 / 文件头不符 → 确定性失败（重试
 * 无意义）。已计费的视频不能因瞬时下载失败被丢弃，重试预算（10 次）独立于
 * 30 分钟生成硬顶，由调用方管理。
 */

import { mkdir, open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { parseSafeSessionId, type ExtensionPathsDomain } from "@seedagent/sdk";
import { withFetchTimeout } from "../../shared/fetch-timeout.js";

export type VideoStoragePaths = Pick<ExtensionPathsDomain, "sessionMediaDir" | "assetUrl">;

/** 视频下载落盘上限：与 /assets 公开端点的音视频硬顶一致（256MB，见 assets.ts） */
export const VIDEO_MAX_BYTES = 256 * 1024 * 1024;

/** 单次成片下载超时（毫秒）：覆盖大视频流式传输并防止静默挂死无限悬挂；
 *  内部超时触发时外部 signal 未中止，会被 catch 归类为可重试 VideoSaveError。 */
const VIDEO_DOWNLOAD_TIMEOUT_MS = 300_000;

/** 保存失败错误：retryable = 调用方（video-task）是否应下一轮重试 */
export class VideoSaveError extends Error {
    readonly retryable: boolean;
    constructor(message: string, retryable: boolean) {
        super(message);
        this.name = "VideoSaveError";
        this.retryable = retryable;
    }
}

export async function downloadSessionVideo(
    paths: VideoStoragePaths,
    url: string,
    sessionId: string,
    providerId: string,
    taskId: string,
    signal?: AbortSignal,
): Promise<{ absPath: string; url: string; bytes: number }> {
    // ── 确定性校验先行（retryable:false），不发起 fetch ──
    try {
        parseSafeSessionId(sessionId);
    } catch {
        throw new VideoSaveError(`非法 sessionId，无法落盘视频：${JSON.stringify(sessionId.slice(0, 50))}`, false);
    }
    // taskId 直接作文件名，只接受 [A-Za-z0-9_-]+（不清洗：清洗会让 a.b / a_b 撞成同名
    // 文件，叠加 /assets/agents/<agentId>/sessions/<sessionId>/video/ 的 immutable 强缓存，浏览器会一直拿旧字节）
    if (!/^[A-Za-z0-9_-]+$/.test(taskId)) {
        throw new VideoSaveError(`上游 taskId 含文件名不允许的字符，无法落盘：${JSON.stringify(taskId.slice(0, 50))}`, false);
    }
    // 渠道 id 同进文件名（注册表不变量保证合规；任务输入被手改时按确定性失败收口）
    if (!/^[a-z0-9]+$/.test(providerId)) {
        throw new VideoSaveError(`视频提供商 id 含文件名不允许的字符，无法落盘：${JSON.stringify(providerId.slice(0, 50))}`, false);
    }
    try {
        return await downloadVideoInner(paths, url, sessionId, `${providerId}-${taskId}`, signal);
    } catch (error) {
        // 中止：原样抛出（不包装），交由调用方按 abort 协议处理
        if (signal?.aborted) throw error;
        if (error instanceof VideoSaveError) throw error;
        // fetch 抛错（网络抖动）/ 流中断等未分类异常：按可重试处理
        throw new VideoSaveError(error instanceof Error ? error.message : String(error), true);
    }
}

async function downloadVideoInner(
    paths: VideoStoragePaths,
    url: string,
    sessionId: string,
    safeName: string,
    signal?: AbortSignal,
): Promise<{ absPath: string; url: string; bytes: number }> {
    const dir = paths.sessionMediaDir(sessionId, "video");
    const absPath = join(dir, `video-${safeName}.mp4`);

    const response = await fetch(url, { signal: withFetchTimeout(signal, VIDEO_DOWNLOAD_TIMEOUT_MS) });
    if (!response.ok) {
        throw new VideoSaveError(`下载视频失败 (HTTP ${response.status})`, true);
    }
    // Content-Length 虚报/缺失的提前拒；流式累计检查兑底
    const contentLength = Number(response.headers.get("content-length") ?? 0);
    if (contentLength > VIDEO_MAX_BYTES) {
        throw new VideoSaveError(`视频超过 ${VIDEO_MAX_BYTES} 字节上限（content-length: ${contentLength}）`, false);
    }

    await mkdir(dir, { recursive: true });
    // 先写同名 .part（open "w" 覆盖残留），完成后 rename：崩溃重跑覆盖同名文件不留孤儿
    const partPath = `${absPath}.part`;
    let renamed = false;
    let bytes = 0;
    try {
        const handle = await open(partPath, "w");
        try {
            const body = response.body;
            if (!body) {
                throw new VideoSaveError("下载视频失败：响应无内容流", true);
            }
            const reader = body.getReader();
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                bytes += value.byteLength;
                if (bytes > VIDEO_MAX_BYTES) {
                    // 流式累计超限：中断读流并删 .part（确定性失败）
                    await reader.cancel().catch(() => {});
                    throw new VideoSaveError(`视频超过 ${VIDEO_MAX_BYTES} 字节上限（实际累计 ${bytes} 字节）`, false);
                }
                // 短写（磁盘满等）必须报错：截断的 MP4 仍带 ftyp 头，会被当成功交付
                const { bytesWritten } = await handle.write(value);
                if (bytesWritten !== value.byteLength) {
                    throw new VideoSaveError(`写入视频文件不完整（${bytesWritten}/${value.byteLength} 字节）`, true);
                }
            }
        } finally {
            await handle.close();
        }
        await rename(partPath, absPath);
        renamed = true;
    } finally {
        if (!renamed) await rm(partPath, { force: true }).catch(() => {});
    }

    // 魔数校验：MP4 头第 4~8 字节必须是 ftyp（200 + HTML 错误页/截断响应的闸）。
    // 不符删文件——确定性失败，重试也不会变好
    const head = Buffer.alloc(12);
    const headHandle = await open(absPath, "r");
    try {
        await headHandle.read(head, 0, 12, 0);
    } finally {
        await headHandle.close();
    }
    if (head.subarray(4, 8).toString("ascii") !== "ftyp") {
        await rm(absPath, { force: true });
        throw new VideoSaveError("下载内容文件头不是 MP4（ftyp），已丢弃", false);
    }
    return { absPath, url: paths.assetUrl(absPath), bytes };
}
