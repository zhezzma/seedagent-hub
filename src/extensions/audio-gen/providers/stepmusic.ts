/**
 * StepMusic（阶跃星辰）音乐生成适配器：StepAudio 3 Music 异步任务 API。
 *
 * 提交 submitMusicTask → POST {baseUrl}/v1/audio/music/submit
 *   - 认证头：Authorization: Bearer <apiKey>
 *   - 请求体：task=text_to_music / model_id / caption / lyrics / instrumental /
 *     response_format（其余官方参数不暴露，保持最小面）
 *   - 成功响应：{task_id}；非 2xx 为 {error:{message,type}}
 *     （400 参数 / 401 鉴权 / 402 余额不足 / 404 模型或任务无效 / 429 限流 /
 *      451 审核 / 503 服务不可用）
 *
 * 查询 queryMusicTask → POST {baseUrl}/v1/audio/music/query
 *   - 请求体：{task_id}；官方建议每 5 秒轮询一次
 *   - 响应恒 HTTP 200（业务失败也是 200）：PENDING/RUNNING 继续；SUCCESS 携带
 *     base64 音频（JSON 通道无需魔数校验）；FAILED 携带 {error:{stage,message}}
 *
 * 两函数是纯 HTTP 面（无轮询循环、无状态机）：提交在 generate_music 工具
 * execute 里同步调用，轮询由 music-task.ts 的 durable 任务（seed.audio.music-gen）
 * 每 5 秒驱动。本适配器实现异步 MusicTaskProvider 契约（types.ts），经
 * providers/index.ts 的 MUSIC_TASK_REGISTRY 注册——工具面与轮询任务按注册表
 * 寻址，不感知 StepFun 具体端点。
 *
 * prompt 映射为 caption（风格描述：曲风/人声/律动/音色质感/情绪/调式）；lyrics /
 * instrumental 透传（互斥，本地预校验）。response_format 默认 wav（与官方默认
 * 一致；3 分钟约 34MB，在 64MB 容量守卫内）。music_cover / vocal_to_music 任务需
 * base64 音频输入，v1 不实现（常量留位）。
 * 文档：https://platform.stepfun.com/docs/zh/api-reference/audio/music
 */
import { readFile, stat } from "node:fs/promises";

import type { MusicTaskProvider, MusicTaskQueryResult, SoundGenerationRequest, SoundProviderSettings } from "./types.js";
import { joinUrl, readBodyCapped, soundFormatMeta, withFetchTimeout } from "./response.js";

/** 提交与查询单次上游超时（毫秒）：防单次 TCP 挂死穿透 music-task 10 分钟硬顶 */
const MUSIC_SUBMIT_TIMEOUT_MS = 120_000;
const MUSIC_QUERY_TIMEOUT_MS = 30_000;

export const STEPMUSIC_PROVIDER_ID = "stepmusic";

/** 工具面能力描述（工具描述/provider 枚举共用；provider 自描述与同步
 *  SoundProvider.description 同位——根 types.ts 从此 re-export） */
export const STEPMUSIC_TOOL_DESCRIPTION =
    "生成结构化完整音乐：整首歌曲（可带歌词）或纯器乐 BGM（instrumental）；prompt 为风格描述（曲风/人声/律动/情绪/调式，可写 BPM）；异步后台生成，提交后立即返回，完成后自动注入会话。可控项：temperature/topP/topK/repetitionPenalty/maxTokens 采样控制；disableCaptionRewrite 保留中文 caption 原文不被改写成英文；lyricsRewrite 改写歌词开关；referenceAudioPath+referenceTask 传参考音频（music_cover 跟原曲旋律翻唱 / vocal_to_music 保留干声音色配乐）";

/** 官方默认端点；可被配置 baseUrl 覆盖 */
export const STEPMUSIC_DEFAULT_BASE_URL = "https://api.stepfun.com";

/** 当前官方支持的模型（限免期模型名，正式版发布后会更换；配置仍接受任意字符串） */
export const STEPMUSIC_SOUND_MODELS = ["stepaudio-3-music-preview"] as const;
export const STEPMUSIC_DEFAULT_MODEL: string = STEPMUSIC_SOUND_MODELS[0];

/** 音乐任务类型：text_to_music（文生音乐，缺省）；music_cover（跟参考歌曲旋律翻唱）/
 *  vocal_to_music（干声配乐，保留输入音色）需 base64 音频输入（referenceAudioPath 直读）。 */
export const STEPMUSIC_TASKS = ["text_to_music", "music_cover", "vocal_to_music"] as const;
const STEPMUSIC_TASK_TEXT_TO_MUSIC: string = STEPMUSIC_TASKS[0];

/** 参考音频允许的容器扩展名（官方输入约束；大小写不敏感） */
const REFERENCE_AUDIO_EXTS = [".wav", ".flac", ".opus", ".mp3"] as const;

/** 单次音乐生成的接收上限（字节，base64 解码后）。完整歌曲 3 分钟 mp3 约 4MB、wav 约
 *  34MB，64MB 已覆盖无损格式的富余；音频来自官方 JSON 通道，无需魔数校验，容量守卫即可。 */
export const MUSIC_MAX_BYTES = 64 * 1024 * 1024;

/** submit JSON 响应体上限（仅返回 {task_id}，256KB 远超正常响应） */
const MUSIC_SUBMIT_JSON_MAX_BYTES = 256 * 1024;

/** query JSON 响应体上限（SUCCESS 含 base64 编码音频 + JSON 外壳；按 MUSIC_MAX_BYTES 的 4/3 膨胀 + 64KB 富余） */
export const MUSIC_QUERY_JSON_MAX_BYTES = Math.ceil((MUSIC_MAX_BYTES * 4) / 3) + 64 * 1024;

/**
 * 读取参考音频文件并转 base64（官方要求原始字节 Base64，不含 data: 前缀）。
 * 扩展名白名单 + stat 预检（普通文件/非空/大小上限，超限直接拒读）+ 读后双检；错误一律面向用户可读。
 */
async function readReferenceAudioBase64(path: string, subject: string): Promise<string> {
    const dot = path.lastIndexOf(".");
    const ext = dot >= 0 ? path.slice(dot).toLowerCase() : "";
    if (!(REFERENCE_AUDIO_EXTS as readonly string[]).includes(ext)) {
        throw new Error(
            `${subject}：仅支持 wav / flac / opus / mp3（收到：${ext || "(无扩展名)"}）。`,
        );
    }
    let st: Awaited<ReturnType<typeof stat>>;
    try {
        st = await stat(path);
    } catch (error) {
        throw new Error(`${subject}：文件读取失败（${error instanceof Error ? error.message : String(error)}）。`);
    }
    if (!st.isFile()) {
        throw new Error(`${subject}：路径不是普通文件。`);
    }
    if (st.size === 0) {
        throw new Error(`${subject}：文件为空。`);
    }
    if (st.size > MUSIC_MAX_BYTES) {
        throw new Error(`${subject}：文件过大（${st.size} 字节，上限 ${MUSIC_MAX_BYTES} 字节）。`);
    }
    let data: Buffer;
    try {
        data = await readFile(path);
    } catch (error) {
        throw new Error(`${subject}：文件读取失败（${error instanceof Error ? error.message : String(error)}）。`);
    }
    if (data.length === 0) {
        throw new Error(`${subject}：文件为空。`);
    }
    if (data.length > MUSIC_MAX_BYTES) {
        throw new Error(`${subject}：文件过大（${data.length} 字节，上限 ${MUSIC_MAX_BYTES} 字节）。`);
    }
    return data.toString("base64");
}

/** 表单可选的响应格式（官方另有 pcm 裸流，浏览器不可播不提供；手改配置会在生成期报错）。
 *  默认 wav（与官方默认一致，无损；3 分钟约 34MB，走 JSON base64 通道仍在 64MB
 *  容量守卫内）。 */
export const STEPMUSIC_RESPONSE_FORMATS = ["mp3", "wav", "flac", "opus"] as const;
export const STEPMUSIC_DEFAULT_RESPONSE_FORMAT: string = "wav";

/** 解析后的有效配置（缺省/非法值回默认，绝不抛错——设置表单与生成共用） */
export interface StepMusicSettings {
    baseUrl: string;
    apiKey: string;
    model: string;
    responseFormat: string;
}

export function resolveStepMusicSettings(raw: SoundProviderSettings | undefined): StepMusicSettings {
    const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
    return {
        baseUrl: str(raw?.baseUrl) || STEPMUSIC_DEFAULT_BASE_URL,
        apiKey: str(raw?.apiKey),
        model: str(raw?.model) || STEPMUSIC_DEFAULT_MODEL,
        responseFormat: str(raw?.responseFormat).toLowerCase() || STEPMUSIC_DEFAULT_RESPONSE_FORMAT,
    };
}

/** 统一错误响应的 error.type → 中文说明（官方错误码表）；未知 type 原样透传 */
const MUSIC_ERROR_TYPE_LABELS: Readonly<Record<string, string>> = {
    request_params_invalid: "请求参数无效",
    not_allowed: "鉴权失败（API 密钥缺失或无效）",
    insufficient_credit: "Credit 余额不足",
    model_invalid: "模型 ID 错误或账号无模型权限",
    task_not_found: "任务不存在或已超过保留期",
    rate_limited: "请求速率或并发超限",
    censor: "内容未通过安全审核",
    service_unavailable: "服务负载过高或暂不可用",
};

/** 音乐 API 请求头（官方要求 Content-Type 显式带 charset） */
function musicHeaders(config: StepMusicSettings): Record<string, string> {
    return {
        Authorization: `Bearer ${config.apiKey}`,
        "Content-Type": "application/json; charset=utf-8",
    };
}

/** 非 2xx 响应 → 用户可读错误串（HTTP 状态 + error.type 中文说明 + 上游 message 摘录） */
async function describeMusicApiError(response: Response, subject: string): Promise<string> {
    const text = await readBodyCapped(response, 64 * 1024, "StepMusic", "错误正文")
        .then((b) => b.toString("utf8"))
        .catch(() => "");
    let detail = text.slice(0, 300);
    try {
        const parsed = text ? (JSON.parse(text) as { error?: { message?: unknown; type?: unknown } }) : null;
        if (parsed?.error && typeof parsed.error === "object") {
            const type = typeof parsed.error.type === "string" ? parsed.error.type : "";
            const label = type ? (MUSIC_ERROR_TYPE_LABELS[type] ?? "") : "";
            const message = typeof parsed.error.message === "string" ? parsed.error.message : "";
            const head = type ? (label ? `${type}（${label}）` : type) : "";
            detail = [head, message].filter(Boolean).join("：") || detail;
        }
    } catch {
        // 非 JSON 错误页（网关/代理兜底页）：保留原文摘录
    }
    return `${subject} (HTTP ${response.status})${detail ? `：${detail}` : ""}`;
}

/** 读取 JSON 响应：先校验 content-length，再经 readBodyCapped 限流读取后 JSON.parse；
 *  非 JSON（HTTP 200 + 网关兜底页）抛用户可读错误；超限错误直接向外传播不被吞为非 JSON。 */
async function readMusicJson(response: Response, subject: string, maxBytes: number): Promise<Record<string, unknown>> {
    const declaredLength = Number(response.headers.get("content-length") ?? 0);
    if (declaredLength > maxBytes) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(`${subject}：响应过大（content-length ${declaredLength} 字节，上限 ${maxBytes} 字节）。`);
    }
    let raw: Buffer | undefined = await readBodyCapped(response, maxBytes, "StepMusic", "JSON 响应");
    try {
        // 先转字符串并释放 Buffer 引用，避免 ~45MB Buffer + UTF-8 字符串 + JSON.parse 结果三份同时驻堆
        const text = raw.toString("utf8");
        raw = undefined;
        const json = JSON.parse(text) as unknown;
        return json != null && typeof json === "object" ? (json as Record<string, unknown>) : {};
    } catch {
        throw new Error(`${subject}：响应不是合法的 JSON。`);
    }
}

/**
 * 提交文生音乐任务（text_to_music）。
 * 本地预校验（中文错误）：prompt 空 / scripts 非空 / lyrics 与 instrumental 同传；
 * 非法 response_format 在此拦截。返回上游 task_id（轮询与排障的锚）。
 */
export async function submitMusicTask(
    request: SoundGenerationRequest,
    settings: SoundProviderSettings | undefined,
    signal?: AbortSignal,
): Promise<{ taskId: string }> {
    const config = resolveStepMusicSettings(settings);
    if (!config.apiKey) {
        throw new Error("StepMusic 未配置 API 密钥。请在「扩展管理 → 声音生成 → 设置」的 StepMusic 页填写。");
    }
    if (request.scripts && request.scripts.length > 0) {
        throw new Error("StepMusic 不支持 scripts 结构化台词，风格描述用 prompt（caption）。");
    }
    if (!request.prompt.trim()) {
        throw new Error("StepMusic 需要用 prompt 提供音乐风格描述（caption：曲风/人声/律动/音色质感/情绪/调式）。");
    }
    const lyrics = request.lyrics?.trim() ?? "";
    if (lyrics && request.instrumental) {
        throw new Error("歌词（lyrics）与纯器乐（instrumental）互斥：纯器乐不携带歌词，请只提供其一。");
    }

    // ── 参考音频任务配对与官方矩阵校验（music_cover / vocal_to_music）──
    const referenceTask = request.referenceTask;
    if (referenceTask && !request.referenceAudioPath) {
        throw new Error("指定 referenceTask 时必须同时提供 referenceAudioPath（参考音频文件路径）。");
    }
    if (request.referenceAudioPath && !referenceTask) {
        throw new Error(
            "提供 referenceAudioPath 时必须指定 referenceTask（music_cover = 跟原曲旋律翻唱 / vocal_to_music = 干声配乐）。",
        );
    }
    if (referenceTask && request.instrumental) {
        throw new Error("参考音频任务（music_cover / vocal_to_music）不支持 instrumental（官方矩阵：instrumental 仅 text_to_music）。");
    }
    const isCover = referenceTask === "music_cover";
    const isVocal = referenceTask === "vocal_to_music";
    if ((isCover || isVocal) && !lyrics) {
        throw new Error(
            isCover
                ? "music_cover（翻唱）必须提供歌词（建议与原曲演唱内容一致）。"
                : "vocal_to_music（干声配乐）必须提供歌词（干声实际演唱内容需是其子集或全集）。",
        );
    }

    // ── 改写开关互斥（官方约束：两者不能同时使用）──
    if (request.disableCaptionRewrite === true && request.lyricsRewrite === true) {
        throw new Error("disableCaptionRewrite 与 lyricsRewrite 不能同时为 true（官方约束）。请只保留其一。");
    }

    const format = soundFormatMeta(config.responseFormat);
    if (!format) {
        throw new Error(
            `StepMusic 响应格式无效：${config.responseFormat}。仅支持 ${STEPMUSIC_RESPONSE_FORMATS.join(" / ")}（pcm 为裸流无法直接播放）。`,
        );
    }

    const body: Record<string, unknown> = {
        task: referenceTask ?? STEPMUSIC_TASK_TEXT_TO_MUSIC,
        model_id: config.model,
        caption: request.prompt.trim(),
        response_format: config.responseFormat,
    };
    if (lyrics) body.lyrics = lyrics;
    if (request.instrumental) body.instrumental = true;
    if (isCover) {
        body.song_audio = await readReferenceAudioBase64(request.referenceAudioPath!, "song_audio（参考歌曲）");
    }
    if (isVocal) {
        body.vocal_audio = await readReferenceAudioBase64(request.referenceAudioPath!, "vocal_audio（干声）");
    }
    // ── 生成控制参数（官方缺省：temperature .85 / top_p .92 / top_k 80 /
    //    repetition_penalty 1.08 / max_tokens 16000；缺省不携带）──
    if (request.temperature !== undefined) {
        if (request.temperature === 0) {
            throw new Error("temperature 暂不支持 0（官方约束）；需要更贴 prompt 请给 0.1-0.7 的小值。");
        }
        body.temperature = request.temperature;
    }
    if (request.topP !== undefined) body.top_p = request.topP;
    if (request.topK !== undefined) body.top_k = request.topK;
    if (request.repetitionPenalty !== undefined) body.repetition_penalty = request.repetitionPenalty;
    if (request.maxTokens !== undefined) body.max_tokens = request.maxTokens;
    if (request.lyricsRewrite !== undefined) body.lyrics_rewrite = request.lyricsRewrite;
    if (request.disableCaptionRewrite !== undefined) body.disable_caption_rewrite = request.disableCaptionRewrite;

    const response = await fetch(joinUrl(config.baseUrl, "/v1/audio/music/submit"), {
        method: "POST",
        headers: musicHeaders(config),
        body: JSON.stringify(body),
        signal: withFetchTimeout(signal, MUSIC_SUBMIT_TIMEOUT_MS),
    });
    if (!response.ok) {
        throw new Error(await describeMusicApiError(response, "StepMusic 音乐任务提交失败"));
    }
    const json = await readMusicJson(response, "StepMusic 音乐任务提交响应异常", MUSIC_SUBMIT_JSON_MAX_BYTES);
    const taskId = typeof json.task_id === "string" ? json.task_id.trim() : "";
    if (!taskId) {
        throw new Error(`StepMusic 任务提交响应缺少 task_id：${JSON.stringify(json).slice(0, 300)}`);
    }
    return { taskId };
}

/**
 * 查询音乐任务状态（只读，可安全重放——轮询方崩溃后重查无副作用）。
 * 响应恒 HTTP 200（业务失败也是 200）；非 2xx（鉴权/限流/网关错误）抛中文错带
 * taskId 便于排查。SUCCESS 解 base64 audio：0 字节 / 超 MUSIC_MAX_BYTES 抛错。
 */
export async function queryMusicTask(
    settings: SoundProviderSettings | undefined,
    taskId: string,
    signal?: AbortSignal,
): Promise<MusicTaskQueryResult> {
    const config = resolveStepMusicSettings(settings);
    if (!config.apiKey) {
        throw new Error(`StepMusic 未配置 API 密钥，无法查询音乐任务（task_id：${taskId}）。`);
    }
    const format = soundFormatMeta(config.responseFormat);
    if (!format) {
        throw new Error(
            `StepMusic 响应格式无效：${config.responseFormat}。仅支持 ${STEPMUSIC_RESPONSE_FORMATS.join(" / ")}（pcm 为裸流无法直接播放）。`,
        );
    }

    const response = await fetch(joinUrl(config.baseUrl, "/v1/audio/music/query"), {
        method: "POST",
        headers: musicHeaders(config),
        body: JSON.stringify({ task_id: taskId }),
        signal: withFetchTimeout(signal, MUSIC_QUERY_TIMEOUT_MS),
    });
    if (!response.ok) {
        throw new Error(await describeMusicApiError(response, `StepMusic 音乐任务查询失败（task_id：${taskId}）`));
    }
    let json: Record<string, unknown> | undefined = await readMusicJson(
        response,
        `StepMusic 音乐任务查询响应异常（task_id：${taskId}）`,
        MUSIC_QUERY_JSON_MAX_BYTES,
    );
    const status = typeof json.status === "string" ? json.status : "";

    if (status === "SUCCESS") {
        let audio: string | undefined = typeof json.audio === "string" ? json.audio : "";
        if (!audio) {
            throw new Error(`StepMusic 返回 SUCCESS 但未携带音频（task_id：${taskId}）：${JSON.stringify(json).slice(0, 200)}`);
        }
        // 及时断开 json 对象引用，缩短 base64 字符串与解码后 Buffer 同时驻堆窗口
        delete json.audio;
        json = undefined;
        // 音频来自官方 JSON 通道（base64），无需魔数校验；容量守卫即可
        const data = Buffer.from(audio, "base64");
        audio = undefined;
        if (data.length === 0) {
            throw new Error("StepMusic 返回了空音频。");
        }
        if (data.length > MUSIC_MAX_BYTES) {
            throw new Error(`StepMusic 返回的音频过大（${data.length} 字节，上限 ${MUSIC_MAX_BYTES} 字节）。`);
        }
        return { status: "SUCCESS", data, ext: format.ext, mimeType: format.mimeType };
    }
    if (status === "FAILED") {
        const error = (json.error ?? {}) as { stage?: unknown; message?: unknown };
        const stage = typeof error.stage === "string" && error.stage ? error.stage : undefined;
        const message =
            typeof error.message === "string" && error.message
                ? error.message
                : JSON.stringify(json).slice(0, 300);
        return { status: "FAILED", ...(stage ? { stage } : {}), message };
    }
    if (status === "PENDING" || status === "RUNNING") {
        return { status };
    }
    throw new Error(
        `StepMusic 返回了未知的任务状态「${status || "(空)"}」（task_id：${taskId}）：${JSON.stringify(json)?.slice(0, 300)}`,
    );
}

/** StepMusic 的异步音乐任务适配器（MusicTaskProvider 契约）：提交/查询纯 HTTP
 *  直连，配置解析与错误中文化内聚在两函数内。 */
export const stepMusicTaskProvider: MusicTaskProvider = {
    id: STEPMUSIC_PROVIDER_ID,
    label: "StepMusic",
    description: STEPMUSIC_TOOL_DESCRIPTION,
    isConfigured: (settings) => Boolean(resolveStepMusicSettings(settings).apiKey),
    submit: submitMusicTask,
    query: queryMusicTask,
};

export type { MusicTaskQueryResult };
