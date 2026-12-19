/**
 * provider HTTP 响应的统一读取与音频格式识别（ElevenLabs / StepAudio 共用）。
 *
 * 两家 API 的成功响应都是「响应体即音频字节」，但部分中转/网关会返回 JSON
 * （音频 URL 形态，如 StepAudio 的 return_url）——统一在这里兜底：JSON 里提取
 * 音频 URL 再下载一次。字节内容做容器魔数校验（防 200 + HTML 错误页被当成
 * 音频落盘），与 image-gen 的下载中转同款信任模型：URL 来自运营者显式配置
 * 的上游 API 响应，属受信来源。
 */

import { withFetchTimeout } from "../../../shared/fetch-timeout.js";

/** 单次生成音频的接收上限（字节）。音效类内容秒级时长，25MB 已远超正常值；
 *  上限防上游异常响应（如误配的长内容 wav）撑爆内存。 */
export const AUDIO_MAX_BYTES = 25 * 1024 * 1024;

/** JSON 中转音频 URL 下载单次超时（毫秒）：防远端链接静默挂死 */
const AUDIO_DOWNLOAD_TIMEOUT_MS = 60_000;

export { withFetchTimeout };

/** 容器格式 → 扩展名 + MIME（扩展名进 /assets 白名单语义，MIME 进存盘元数据） */
const SOUND_FORMAT_META: Readonly<Record<string, { ext: string; mimeType: string }>> = {
    mp3: { ext: "mp3", mimeType: "audio/mpeg" },
    wav: { ext: "wav", mimeType: "audio/wav" },
    flac: { ext: "flac", mimeType: "audio/flac" },
    ogg: { ext: "ogg", mimeType: "audio/ogg" },
    opus: { ext: "opus", mimeType: "audio/opus" },
    m4a: { ext: "m4a", mimeType: "audio/mp4" },
    aac: { ext: "aac", mimeType: "audio/aac" },
};

/**
 * 解析格式标识 → 容器元信息。接受两种形态：
 *   - 裸容器名（StepAudio response_format，如 "mp3"）；
 *   - codec_采样率[_比特率] 前缀形式（ElevenLabs output_format，如 "mp3_44100_128"），
 *     取首个 "_" 前的 codec 部分识别。
 * 裸流格式（pcm / ulaw）无容器头、浏览器不可直接播放，不在表内——配置后会在
 * 生成期报错引导改用容器格式。
 */
export function soundFormatMeta(format: string): { ext: string; mimeType: string } | undefined {
    const codec = format.trim().toLowerCase().split("_", 1)[0];
    return SOUND_FORMAT_META[codec];
}

/** 容器魔数校验：字节内容是否真为对应 MIME 的音频（防扩展名/声明伪造）。
 *  未覆盖的 MIME（调用方扩展新格式时）返回 true 放行。 */
function looksLikeAudio(buf: Buffer, mimeType: string): boolean {
    const head = (n: number) => buf.subarray(0, n).toString("ascii");
    if (mimeType === "audio/mpeg") {
        return buf.length >= 3 && (head(3) === "ID3" || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0));
    }
    if (mimeType === "audio/wav") {
        return buf.length >= 12 && head(4) === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WAVE";
    }
    if (mimeType === "audio/flac") {
        return buf.length >= 4 && head(4) === "fLaC";
    }
    if (mimeType === "audio/ogg" || mimeType === "audio/opus") {
        return buf.length >= 4 && head(4) === "OggS";
    }
    if (mimeType === "audio/mp4") {
        return buf.length >= 8 && buf.subarray(4, 8).toString("ascii") === "ftyp";
    }
    if (mimeType === "audio/aac") {
        return buf.length >= 2 && buf[0] === 0xff && (buf[1] & 0xf0) === 0xf0;
    }
    return true;
}

/** JSON 里优先级查找音频 URL 的键名（大小写不敏感、snake/camel 归一，递归一层 data/output 包装） */
/** JSON 里优先级查找音频 URL 的键名（大小写不敏感、snake/camel 归一，递归一层 data/output 包装）。
 *  return_url：StepAudio 开关式响应键名（中转站兼容），一并覆盖。 */
const AUDIO_URL_KEYS = ["url", "audio_url", "file_url", "return_url"] as const;

/** 从 JSON 响应里提取音频 URL（return_url / 中转站形态）；找不到返回 undefined */
export function extractAudioUrlFromJson(json: unknown): string | undefined {
    if (!json || typeof json !== "object") return undefined;
    const record = json as Record<string, unknown>;
    // 键名归一：小写化 + 去下划线，使 audio_url / audioUrl / Audio_Url 同义
    const norm = (s: string): string => s.toLowerCase().replace(/_/g, "");
    for (const key of AUDIO_URL_KEYS) {
        for (const [k, v] of Object.entries(record)) {
            if (norm(k) === norm(key) && typeof v === "string" && /^https?:\/\//i.test(v)) return v;
        }
    }
    for (const container of ["data", "output", "result"]) {
        for (const [k, v] of Object.entries(record)) {
            if (k.toLowerCase() === container) {
                const found = extractAudioUrlFromJson(v);
                if (found) return found;
            }
        }
    }
    return undefined;
}

/**
 * 读取生成响应 → SoundGenerationResult。
 *
 * - 非 2xx：抛错（HTTP 状态 + 响应正文摘录，LLM 可见可纠正）；
 * - application/json：提取音频 URL 再下载（仅允许一层跳转，防意外循环）；
 * - 其余：响应体即音频字节，做大小上限 + 魔数校验。
 */
export async function readSoundResponse(
    response: Response,
    meta: { ext: string; mimeType: string; provider: string },
    options?: { signal?: AbortSignal; depth?: number },
): Promise<{ data: Buffer; ext: string; mimeType: string }> {
    if (!response.ok) {
        // 错误正文也限流读（64KB）：中转/网关的巨型错误页不应整段读入内存才切片
        const bodyText = await readBodyCapped(response, 64 * 1024, meta.provider, "错误正文")
            .then((buf) => buf.toString("utf8"))
            .catch(() => "");
        throw new Error(
            `${meta.provider} 生成失败 (HTTP ${response.status})${bodyText ? `：${bodyText.slice(0, 300)}` : ""}`,
        );
    }

    // JSON 形态（return_url / 中转站）：提取 URL 后下载音频字节
    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
        const depth = options?.depth ?? 0;
        if (depth >= 1) {
            throw new Error(`${meta.provider} 返回了嵌套的 JSON 音频地址，无法解析。`);
        }
        // JSON 同样限流读（256KB）：正常中转响应远小于此，巨型 JSON 不应整段进内存
        let json: unknown = null;
        try {
            const raw = await readBodyCapped(response, 256 * 1024, meta.provider, "JSON 响应");
            json = JSON.parse(raw.toString("utf8"));
        } catch {
            json = null;
        }
        const url = extractAudioUrlFromJson(json);
        if (!url) {
            throw new Error(
                `${meta.provider} 返回 JSON 但未找到音频地址：${JSON.stringify(json)?.slice(0, 300) ?? "null"}`,
            );
        }
        const download = await fetch(url, { signal: withFetchTimeout(options?.signal, AUDIO_DOWNLOAD_TIMEOUT_MS) });
        return readSoundResponse(download, meta, { ...options, depth: depth + 1 });
    }

    // 字节上限预检（content-length 缺失/虚报时以实际字节数兜底）
    const declaredLength = Number(response.headers.get("content-length") ?? 0);
    if (declaredLength > AUDIO_MAX_BYTES) {
        await response.body?.cancel?.().catch(() => {});
        throw new Error(`${meta.provider} 返回的音频过大（content-length ${declaredLength} 字节，上限 ${AUDIO_MAX_BYTES} 字节）。`);
    }
    // 限流读：边读边累计，超限即断（cancel 上游流）——无 content-length 的超大
    // 响应不会先把进程内存打满才被发现；无 body 的合成 Response 兑底 arrayBuffer。
    const buf = await readBodyCapped(response, AUDIO_MAX_BYTES, meta.provider);
    if (buf.length === 0) {
        throw new Error(`${meta.provider} 返回了空音频。`);
    }
    if (!looksLikeAudio(buf, meta.mimeType)) {
        throw new Error(
            `${meta.provider} 返回的内容不是有效的 ${meta.ext} 音频 (content-type: ${contentType || "未知"})。`,
        );
    }
    return { data: buf, ext: meta.ext, mimeType: meta.mimeType };
}

/** 边读边限流的响应体读取：累计超 maxBytes 即 cancel 上游并抛错（内存上限而非落盘上限）。
 *  content-length 预检只拦截诚实上报的响应；伪造/缺失时这里是唯一防线。 */
export async function readBodyCapped(
    response: Response,
    maxBytes: number,
    provider: string,
    subject = "音频",
): Promise<Buffer> {
    const body = response.body;
    if (!body) {
        // 测试合成的 Response 可能无 body 流；走 arrayBuffer 一次性兑底
        const whole = Buffer.from(await response.arrayBuffer());
        if (whole.length > maxBytes) {
            throw new Error(`${provider} 返回的${subject}过大（${whole.length} 字节，上限 ${maxBytes} 字节）。`);
        }
        return whole;
    }
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value) continue;
            total += value.length;
            if (total > maxBytes) {
                await reader.cancel().catch(() => undefined);
                throw new Error(`${provider} 返回的${subject}过大（超过 ${maxBytes} 字节上限）。`);
            }
            chunks.push(value);
        }
        return Buffer.concat(chunks);
    } finally {
        reader.releaseLock();
    }
}

/** baseUrl 拼接端点路径（容忍尾部斜杠） */
export function joinUrl(baseUrl: string, path: string): string {
    return `${baseUrl.replace(/\/+$/, "")}${path}`;
}
