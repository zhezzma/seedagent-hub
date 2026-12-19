/**
 * 音频存储写路径（audio-gen 扩展专有）：把生成的音频持久化到
 * <agentDir>/sessions/<sessionId>/audio/（session 里只存 /assets url）。
 * 会话级物理清除（purge）与启动期孤儿对账已统一收敛到核心 session-attachments.ts
 * 整体管理 <agentDir>/sessions/<sessionId>/，本扩展不再重复注册 purge/sweep。
 */

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { ExtensionPathsDomain } from "@seedagent/sdk";
import { formatTimestamp } from "../../shared/date-format.js";

/** 存盘扩展名白名单（provider 侧格式映射产出；拼进文件名前必须过校验） */
const AUDIO_EXT_RE = /^[a-z0-9]{2,5}$/;

export type AudioStoragePaths = Pick<ExtensionPathsDomain, "sessionMediaDir" | "assetUrl">;

/**
 * 存盘到 <agentDir>/sessions/<sessionId>/audio/，返回磁盘路径 + /assets url。
 * 音频文件名沿用 image-gen 的唯一命名约定（timestamp + uuid 片段，无 URL
 * 编码敏感字符），配合 /assets 的 immutable 强缓存语义。
 */
export async function saveSessionAudio(
    paths: AudioStoragePaths,
    data: Buffer,
    ext: string,
    sessionId: string,
): Promise<{ absPath: string; url: string }> {
    if (!AUDIO_EXT_RE.test(ext)) {
        throw new Error(`Invalid audio extension: ${JSON.stringify(ext)}`);
    }
    const dir = paths.sessionMediaDir(sessionId, "audio");
    await mkdir(dir, { recursive: true });
    // 时间戳部分只保留 [0-9-]：丢弃尾部时区偏移，T/:/. 归一为 -，
    // 整个文件名不含需 URL 编码的特殊字符（同 saveSessionImage）。
    const timestamp = formatTimestamp()
        .replace(/[+-]\d{2}:\d{2}$/, "")
        .replace(/[^0-9]/g, "-");
    const filename = `sound-${timestamp}-${randomUUID().slice(0, 8)}.${ext}`;
    const absPath = join(dir, filename);
    await writeFile(absPath, data);
    return { absPath, url: paths.assetUrl(absPath) };
}
