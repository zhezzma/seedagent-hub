/**
 * MiniMax 视频生成渠道适配器（video-gen 渠道注册表的第一个实现）。
 *
 * 渠道事实（模型档位 / 分辨率 / 时长区间 / 比例清单 / 素材规格 / 7000 字符上限 /
 * 扩写模式）集中在本文件并在本地预校验，中文报错引导 LLM 纠正，不把明显非法的
 * 请求发给上游。HTTP 接口事实（端点 / 响应形状 / 错误结构 / int64 file_id）来自
 * 官方 OpenAPI，快照见 docs/superpowers/specs/2026-11-14-video-gen-design.md。
 * 查询层抛错由调用方（video-task 轮询）重试。
 *
 * 信任模型：baseUrl 与 apiKey 来自运营者显式配置（同 audio-gen 各 provider 适配器），
 * 不做 SSRF 过滤；绝对路径素材的读取信任与 view_image 同一模型（readme 注明）。
 */

import { openAsBlob } from "node:fs";
import { extname } from "node:path";
import { withFetchTimeout } from "../../../shared/fetch-timeout.js";
import { normalizeMaterialList, normalizeSingleMaterial } from "./request.js";
import type {
    LocalMaterial,
    MaterialLimits,
    NormalizedVideoRequest,
    VideoProviderSettings,
    VideoQueryResult,
    VideoRequestInput,
    VideoTaskProvider,
} from "./types.js";

// ============================================================
// 渠道常量（模型档位表：上游接口事实的唯一出处，validateMiniMaxRequest / 设置表单共用）
// ============================================================

export const MINIMAX_PROVIDER_ID = "minimax";

/** 上游请求单次超时（毫秒）：防 TCP 静默挂死穿透 video-task 30 分钟硬顶 */
const MINIMAX_UPLOAD_TIMEOUT_MS = 120_000;
const MINIMAX_SUBMIT_TIMEOUT_MS = 120_000;
const MINIMAX_QUERY_TIMEOUT_MS = 30_000;
const MINIMAX_CANCEL_TIMEOUT_MS = 30_000;

/** MiniMax 视频生成 V2 当前可用模型 */
export const MINIMAX_MODELS = ["MiniMax-H3", "MiniMax-H3-Highspeed", "MiniMax-H3-Lite", "MiniMax-H3-Max"] as const;
export type MiniMaxModel = (typeof MINIMAX_MODELS)[number];

/** 全量分辨率档位（各模型的可用子集见 supportedResolutions） */
export const MINIMAX_RESOLUTIONS = ["480P", "768P", "2K"] as const;

/** 全量宽高比（adaptive = 由输入自适应决定） */
export const MINIMAX_RATIOS = ["adaptive", "21:9", "16:9", "4:3", "1:1", "3:4", "9:16"] as const;

/** 提示词扩写模式（仅 MiniMax-H3-Max 消费；上游默认 balanced） */
export const PROMPT_EXPANSION_MODES = ["disabled", "balanced", "quality"] as const;

export const MINIMAX_DEFAULT_BASE_URL = "https://api.minimax.cn";
export const MINIMAX_DEFAULT_MODEL: MiniMaxModel = "MiniMax-H3";
export const MINIMAX_DEFAULT_RESOLUTION = "768P";
export const MINIMAX_DEFAULT_DURATION = 5;
/** 全量合法时长区间（所有 MiniMax 模型的时长并集：4~15 整数秒；各模型子区间见 durationRange） */
export const MINIMAX_MIN_DURATION = 4;
export const MINIMAX_MAX_DURATION = 15;
/** prompt 上限：MiniMax 按字符数计（单字符 = 一个码点） */
export const MINIMAX_PROMPT_MAX_CHARS = 7000;

// 素材数量上限（上游内容规则：首尾帧各 ≤1；参考图 ≤9 / 参考视频 ≤3 / 参考音频 ≤3；混合总数 ≤12）
const MAX_REFERENCE_IMAGES = 9;
const MAX_REFERENCE_VIDEOS = 3;
const MAX_REFERENCE_AUDIOS = 3;
const MAX_TOTAL_MATERIALS = 12;

/** 上传素材的格式白名单与单文件上限（MiniMax video_generation_input 官方规格；
 *  图片不含 gif）。as const satisfies 而非类型注解：契约类型各类别可选（未声明 =
 *  不支持），这里保留三类必有的具体类型（调用方直接取 .audio 等无需判空），as const
 *  保持只读（与 minimaxProvider.materialLimits 同一对象，外部不得改写白名单） */
export const MINIMAX_MATERIAL_LIMITS = {
    image: { exts: ["jpg", "jpeg", "png", "webp", "heic", "heif"], maxBytes: 30 * 1024 * 1024 },
    video: { exts: ["mp4", "mov"], maxBytes: 50 * 1024 * 1024 },
    audio: { exts: ["wav", "mp3"], maxBytes: 15 * 1024 * 1024 },
} as const satisfies MaterialLimits;

// ============================================================
// 配置切片 → 有效设置
// ============================================================

/** 解析后的渠道有效设置（缺省填默认；非法 defaultModel / defaultResolution / defaultDuration 原样保留供设置表单标失效与生成期显式报错，绝不静默洗值） */
export interface MiniMaxSettings {
    baseUrl: string;
    apiKey: string;
    defaultModel: string;
    defaultResolution: string;
    defaultDuration: number | string;
    aigcWatermark: boolean;
}

function resolveDefaultModel(raw: unknown): string {
    if (raw === undefined || raw === null) return MINIMAX_DEFAULT_MODEL;
    if (typeof raw === "string") return raw.trim() || MINIMAX_DEFAULT_MODEL;
    return String(raw).trim() || MINIMAX_DEFAULT_MODEL;
}

function resolveDefaultResolution(raw: unknown): string {
    if (raw === undefined || raw === null) return MINIMAX_DEFAULT_RESOLUTION;
    if (typeof raw === "string") return raw.trim() || MINIMAX_DEFAULT_RESOLUTION;
    return String(raw).trim() || MINIMAX_DEFAULT_RESOLUTION;
}

function resolveDefaultDuration(raw: unknown): number | string {
    if (raw === undefined || raw === null) return MINIMAX_DEFAULT_DURATION;
    if (typeof raw === "number") return raw;
    if (typeof raw === "string") return raw.trim() || MINIMAX_DEFAULT_DURATION;
    return String(raw).trim() || MINIMAX_DEFAULT_DURATION;
}

/** 配置切片 → 有效设置：trim；缺省填默认；非空非法 defaultModel / defaultResolution / defaultDuration 原样保留不静默洗值。 */
export function resolveMiniMaxSettings(raw?: VideoProviderSettings): MiniMaxSettings {
    const r = raw ?? {};
    return {
        baseUrl: (typeof r.baseUrl === "string" ? r.baseUrl.trim() : "") || MINIMAX_DEFAULT_BASE_URL,
        apiKey: typeof r.apiKey === "string" ? r.apiKey.trim() : "",
        defaultModel: resolveDefaultModel(r.defaultModel),
        defaultResolution: resolveDefaultResolution(r.defaultResolution),
        defaultDuration: resolveDefaultDuration(r.defaultDuration),
        aigcWatermark: r.aigcWatermark === true,
    };
}

// ============================================================
// 模型档位表
// ============================================================

/** 各模型支持的分辨率：H3 → 768P/2K；Highspeed/Lite/Max → 480P/768P（不支持 2K） */
export function supportedResolutions(model: MiniMaxModel): readonly string[] {
    return model === "MiniMax-H3" ? ["768P", "2K"] : ["480P", "768P"];
}

/** 各模型的时长区间（秒）：Max 最短 5（不支持 4 秒），其余 4；上限恒 15 */
export function durationRange(model: MiniMaxModel): { min: number; max: number } {
    return { min: model === "MiniMax-H3-Max" ? 5 : 4, max: 15 };
}

// ============================================================
// 请求校验与归一
// ============================================================

/**
 * 校验并归一视频生成请求（不合法抛中文 Error）。
 *
 * 校验链（与上游内容规则一一对应）：
 * 1. 素材字段类型/空白防御 → 2. 首尾帧与参考素材互斥 → 3. mode 判定 →
 * 4. 数量上限 → 5. 模型 → 6. 分辨率/时长（显式传值严格校验；缺省用配置默认，
 * 配置默认对所选模型非法时静默回落 768P / 5 秒）→ 7. 比例（按 mode 分治）→
 * 8. prompt 长度（码点计）→ 9. 扩写模式（仅 Max）。
 */
export function validateMiniMaxRequest(input: VideoRequestInput, settings: MiniMaxSettings): NormalizedVideoRequest {
    // ── 1. 素材地址归一 ──
    const firstFrame = normalizeSingleMaterial(input.firstFrame, "firstFrame（首帧图片地址）");
    const lastFrame = normalizeSingleMaterial(input.lastFrame, "lastFrame（尾帧图片地址）");
    const referenceImages = normalizeMaterialList(input.referenceImages, "referenceImages（参考图）");
    const referenceVideos = normalizeMaterialList(input.referenceVideos, "referenceVideos（参考视频）");
    const referenceAudios = normalizeMaterialList(input.referenceAudios, "referenceAudios（参考音频）");

    // ── 2. 互斥（先于 mode 判定）：上游 content 规则，混用必被 400 ──
    const hasFrame = firstFrame !== undefined || lastFrame !== undefined;
    const hasReference = referenceImages.length + referenceVideos.length + referenceAudios.length > 0;
    if (hasFrame && hasReference) {
        throw new Error("首尾帧（firstFrame/lastFrame）与参考素材（referenceImages/referenceVideos/referenceAudios）互斥，二者不可混用。");
    }

    // ── 3. mode 判定 ──
    const mode: NormalizedVideoRequest["mode"] = hasFrame ? "i2v" : hasReference ? "r2v" : "t2v";

    // ── 4. 数量上限 ──
    if (referenceImages.length > MAX_REFERENCE_IMAGES) {
        throw new Error(`参考图最多 ${MAX_REFERENCE_IMAGES} 张，收到 ${referenceImages.length} 张。`);
    }
    if (referenceVideos.length > MAX_REFERENCE_VIDEOS) {
        throw new Error(`参考视频最多 ${MAX_REFERENCE_VIDEOS} 段，收到 ${referenceVideos.length} 段。`);
    }
    if (referenceAudios.length > MAX_REFERENCE_AUDIOS) {
        throw new Error(`参考音频最多 ${MAX_REFERENCE_AUDIOS} 段，收到 ${referenceAudios.length} 段。`);
    }
    const totalMaterials =
        (firstFrame !== undefined ? 1 : 0) + (lastFrame !== undefined ? 1 : 0) +
        referenceImages.length + referenceVideos.length + referenceAudios.length;
    if (totalMaterials > MAX_TOTAL_MATERIALS) {
        throw new Error(`混合素材总数最多 ${MAX_TOTAL_MATERIALS} 个，收到 ${totalMaterials} 个。`);
    }

    // ── 5. 模型 ──
    // null / undefined 均视为未指定（LLM 可显式传 null），此时消费配置默认并校验其合法性；
    // 显式传合法 model 不受坏配置默认阻塞，空串按未知模型报错。
    const modelFromConfig = input.model == null;
    const modelRaw = modelFromConfig ? settings.defaultModel : input.model;
    if (typeof modelRaw !== "string" || !(MINIMAX_MODELS as readonly string[]).includes(modelRaw.trim())) {
        if (modelFromConfig) {
            throw new Error(
                `配置的默认视频模型（${String(modelRaw)}）不可用（可用：${MINIMAX_MODELS.join(" / ")}）。请前往「扩展管理 → 视频生成 → 设置」修正 MiniMax 默认模型。`,
            );
        }
        throw new Error(
            `未知的视频模型：${String(modelRaw)}。可用模型：${MINIMAX_MODELS.join(" / ")}。`,
        );
    }
    const model = modelRaw.trim() as MiniMaxModel;

    // ── 6. 分辨率/时长：显式传值严格校验（非法报错不静默改写）；缺省用配置默认：
    //      配置默认本身非法（不在全局合法集合内）直接报错，不再静默洗值；
    //      配置默认属于全局合法值但与当次切换的模型不兼容时（配置在先、模型选在后的合法组合），兼容回落 768P / 5 秒 ──
    let resolution: string;
    if (input.resolution !== undefined) {
        if (typeof input.resolution !== "string") {
            throw new Error("resolution 必须是字符串。");
        }
        const r = input.resolution.trim();
        if (!(MINIMAX_RESOLUTIONS as readonly string[]).includes(r)) {
            throw new Error(`未知的分辨率：${r}。可用分辨率：${MINIMAX_RESOLUTIONS.join(" / ")}。`);
        }
        if (!supportedResolutions(model).includes(r)) {
            throw new Error(`${model} 不支持 ${r} 分辨率（支持：${supportedResolutions(model).join(" / ")}）。`);
        }
        resolution = r;
    } else {
        const fallback = settings.defaultResolution;
        if (typeof fallback !== "string" || !(MINIMAX_RESOLUTIONS as readonly string[]).includes(fallback)) {
            throw new Error(
                `配置的默认视频分辨率（${String(fallback)}）无效（可用：${MINIMAX_RESOLUTIONS.join(" / ")}）。请前往「扩展管理 → 视频生成 → 设置」修正 MiniMax 默认分辨率。`,
            );
        }
        resolution = supportedResolutions(model).includes(fallback) ? fallback : MINIMAX_DEFAULT_RESOLUTION;
    }

    let duration: number;
    if (input.duration !== undefined) {
        // defineTool 不做运行时 schema 校验：LLM 产出 "5"（字符串）/ 4.5（小数）时
        // 在这里拦下，不能让上游抛晦涩的 400
        if (typeof input.duration !== "number" || !Number.isFinite(input.duration) || !Number.isInteger(input.duration)) {
            throw new Error("duration 必须是整数秒。");
        }
        const range = durationRange(model);
        if (input.duration < range.min || input.duration > range.max) {
            throw new Error(`${model} 支持 ${range.min}~${range.max} 秒，收到 ${input.duration} 秒。`);
        }
        duration = input.duration;
    } else {
        const fallback = settings.defaultDuration;
        if (
            typeof fallback !== "number" ||
            !Number.isInteger(fallback) ||
            fallback < MINIMAX_MIN_DURATION ||
            fallback > MINIMAX_MAX_DURATION
        ) {
            throw new Error(
                `配置的默认视频时长（${String(fallback)}）无效（必须是 ${MINIMAX_MIN_DURATION}~${MINIMAX_MAX_DURATION} 的整数秒）。请前往「扩展管理 → 视频生成 → 设置」修正 MiniMax 默认时长。`,
            );
        }
        const range = durationRange(model);
        duration = fallback >= range.min && fallback <= range.max ? fallback : MINIMAX_DEFAULT_DURATION;
    }

    // ── 7. 比例（按 mode 分治）──
    // 非字符串的 ratio（如 LLM 误传数字 1.77）显式报错：不能静默按「未传」处理
    if (input.ratio !== undefined && typeof input.ratio !== "string") {
        throw new Error("ratio 必须是字符串（如 \"16:9\"）。");
    }
    let ratio: string | undefined;
    let ratioIgnored = false;
    if (mode === "t2v") {
        const raw = typeof input.ratio === "string" ? input.ratio.trim() : undefined;
        if (raw === "adaptive") {
            throw new Error("文生视频的 ratio 不能为 adaptive：请指定具体比例（21:9 / 16:9 / 4:3 / 1:1 / 3:4 / 9:16）。");
        }
        ratio = raw ?? "16:9";
        if (!(MINIMAX_RATIOS as readonly string[]).includes(ratio)) {
            throw new Error(`未知的宽高比：${ratio}。可用值：21:9 / 16:9 / 4:3 / 1:1 / 3:4 / 9:16。`);
        }
    } else if (mode === "i2v") {
        // 图生视频比例由输入图片决定，恒 adaptive 不发送；显式传了 ratio 仅记标记
        // （工具结果据此提示「ratio 已忽略」，避免 LLM 误以为比例生效）
        if (typeof input.ratio === "string" && input.ratio.trim()) {
            ratioIgnored = true;
        }
        ratio = undefined;
    } else {
        const raw = typeof input.ratio === "string" ? input.ratio.trim() : undefined;
        if (model === "MiniMax-H3-Lite") {
            // Lite 暂不支持 adaptive：参考生视频必须显式指定具体比例
            if (!raw || raw === "adaptive") {
                throw new Error("MiniMax-H3-Lite 的参考生视频必须显式指定具体比例（21:9 / 16:9 / 4:3 / 1:1 / 3:4 / 9:16），不支持 adaptive。");
            }
            if (!(MINIMAX_RATIOS as readonly string[]).includes(raw)) {
                throw new Error(`未知的宽高比：${raw}。可用值：21:9 / 16:9 / 4:3 / 1:1 / 3:4 / 9:16。`);
            }
            ratio = raw;
        } else {
            // 其余模型可选：缺省/adaptive 都按上游默认处理（不发送），非法值本地拦
            if (raw !== undefined && raw !== "adaptive" && !(MINIMAX_RATIOS as readonly string[]).includes(raw)) {
                throw new Error(`未知的宽高比：${raw}。可用值：adaptive / 21:9 / 16:9 / 4:3 / 1:1 / 3:4 / 9:16。`);
            }
            ratio = raw && raw !== "adaptive" ? raw : undefined;
        }
    }

    // ── 8. prompt：非空 + 码点长度上限（MiniMax 按字符数计，与码点一致）──
    if (typeof input.prompt !== "string") {
        throw new Error("prompt 必须是字符串。");
    }
    const prompt = input.prompt;
    const promptChars = [...prompt.trim()].length;
    if (promptChars === 0) {
        throw new Error("prompt 不能为空。");
    }
    if (promptChars > MINIMAX_PROMPT_MAX_CHARS) {
        throw new Error(`prompt 超过 ${MINIMAX_PROMPT_MAX_CHARS} 字符上限（当前 ${promptChars} 字符）。`);
    }

    // ── 9. 扩写模式（仅 Max 消费）──
    let promptExpansionMode: string | undefined;
    if (input.promptExpansionMode !== undefined) {
        if (model !== "MiniMax-H3-Max") {
            throw new Error("promptExpansionMode 仅 MiniMax-H3-Max 支持，其余模型不接受该参数。");
        }
        const raw = typeof input.promptExpansionMode === "string" ? input.promptExpansionMode.trim() : "";
        if (!(PROMPT_EXPANSION_MODES as readonly string[]).includes(raw)) {
            throw new Error(`promptExpansionMode 必须是 ${PROMPT_EXPANSION_MODES.join(" / ")} 之一，收到：${String(input.promptExpansionMode)}。`);
        }
        promptExpansionMode = raw;
    }

    return {
        prompt,
        model,
        resolution,
        duration,
        mode,
        ratio,
        promptExpansionMode,
        firstFrame,
        lastFrame,
        referenceImages,
        referenceVideos,
        referenceAudios,
        ratioIgnored,
    };
}

// ============================================================
// HTTP 适配层（素材上传 / 创建任务 / 查询任务 / 取消任务）
// ============================================================

/** 去重斜杠拼 URL：baseUrl 尾部斜杠与路径头部斜杠叠加不会出现 //（不跨扩展
 *  导入 audio-gen 的同名函数，扩展间不互相引用） */
function joinUrl(base: string, path: string): string {
    return `${base.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
}

/** 素材扩展名 → MIME（MINIMAX_MATERIAL_LIMITS 白名单全集）。openAsBlob 的 type 恒为空串，
 *  不补则 multipart 的 file part 无 Content-Type，heic/heif 这类格式全靠服务端猜 */
const MATERIAL_MIME: Record<string, string> = {
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    png: "image/png",
    webp: "image/webp",
    heic: "image/heic",
    heif: "image/heif",
    mp4: "video/mp4",
    mov: "video/quicktime",
    wav: "audio/wav",
    mp3: "audio/mpeg",
};

/** apiKey 前置校验：为空时直接抛错（不发请求，避免上游 401 混淆排障方向） */
function requireApiKey(settings: MiniMaxSettings): string {
    const apiKey = settings.apiKey?.trim() ?? "";
    if (!apiKey) {
        throw new Error("未配置 API 密钥。请在「扩展管理 → 视频生成 → 设置」中填写 MiniMax API 密钥。");
    }
    return apiKey;
}

/**
 * 非 2xx 响应的统一错误透出：优先读 OpenAI 风格 error.type / error.message，
 * 有 request_id 追加（排障锚点）；非 JSON 错误页保留原文前 300 字符。
 * 错误文案形状：`{主题} (HTTP {status})：{error.type}：{error.message}`。
 */
function throwHttpError(theme: string, response: Response, rawText: string): never {
    let parsed: unknown;
    try {
        parsed = JSON.parse(rawText);
    } catch {
        parsed = undefined;
    }
    if (parsed && typeof parsed === "object") {
        const err = (parsed as { error?: { type?: unknown; message?: unknown } }).error;
        const requestId = (parsed as { request_id?: unknown }).request_id;
        const type = typeof err?.type === "string" ? err.type : "";
        const message = typeof err?.message === "string" ? err.message : "";
        const detail = type || message ? `${type || "unknown_error"}：${message || "上游未返回错误详情"}` : rawText.slice(0, 300);
        const suffix = typeof requestId === "string" && requestId ? `（request_id: ${requestId}）` : "";
        throw new Error(`${theme} (HTTP ${response.status})：${detail}${suffix}`);
    }
    throw new Error(`${theme} (HTTP ${response.status})：${rawText.slice(0, 300)}`);
}

/** 解析响应 JSON；非 JSON（网关错误页等）抛带原文摘录的错误（调用方重试）。 */
function parseJsonResponse(theme: string, status: number, text: string): unknown {
    try {
        return JSON.parse(text);
    } catch {
        throw new Error(`${theme}：响应不是合法 JSON（HTTP ${status}）：${text.slice(0, 300)}`);
    }
}

/** 尽力解析 JSON，失败返回 undefined（上传的非 2xx 分支要先看 base_resp 再决定是否报错） */
function tryParseJson(text: string): { file?: unknown; base_resp?: { status_code?: unknown; status_msg?: unknown } } | undefined {
    try {
        return JSON.parse(text);
    } catch {
        return undefined;
    }
}

/**
 * 上传视频生成输入素材（POST /v1/files/upload，multipart），返回
 * `mm_file://<file_id>` 引用（有效期 7 天；上传即校验规格，不合格 400）。
 *
 * - file 用 openAsBlob 惰性读盘（大素材不必先整读进内存）；不手动设
 *   Content-Type——fetch 会按 FormData 自动生成带 boundary 的头，手动覆盖会丢 boundary；
 * - file_id 是 int64：JSON.parse 超 2^53 丢精度，mm_file:// 引用错一位就是别人的
 *   文件或 404——从响应原文用正则提取数字串，不经 Number 往返；
 * - base_resp.status_code ≠ 0 为业务失败（官方把业务态放 body）；非 2xx 同样
 *   优先读 base_resp.status_msg（1004 鉴权失败等也走该形状）。
 */
export async function uploadVideoMaterial(
    settings: MiniMaxSettings,
    material: { absPath: string; filename: string },
    signal?: AbortSignal,
): Promise<string> {
    const apiKey = requireApiKey(settings);
    const form = new FormData();
    form.append("purpose", "video_generation_input");
    const ext = extname(material.filename).slice(1).toLowerCase();
    form.append("file", await openAsBlob(material.absPath, { type: MATERIAL_MIME[ext] ?? "" }), material.filename);

    const response = await fetch(joinUrl(settings.baseUrl, "/v1/files/upload"), {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}` },
        body: form,
        signal: withFetchTimeout(signal, MINIMAX_UPLOAD_TIMEOUT_MS),
    });
    const text = await response.text();
    const json = tryParseJson(text);
    const statusMsg = typeof json?.base_resp?.status_msg === "string" ? json.base_resp.status_msg : "";
    if (!response.ok) {
        // 非 2xx 优先透出 base_resp.status_msg（比 HTML 错误页可读）
        throw new Error(`上传视频素材 (HTTP ${response.status})：${statusMsg || text.slice(0, 300)}`);
    }
    // status_code 兼容字符串形态（"2013"）：只认数字会把业务失败当成功放行
    const statusCode = Number(json?.base_resp?.status_code ?? 0);
    if (Number.isFinite(statusCode) && statusCode !== 0) {
        throw new Error(`上传视频素材失败：${statusMsg || "上游未返回详情"}（status_code: ${statusCode}）`);
    }
    const match = /"file_id"\s*:\s*"?(\d+)"?/.exec(text);
    if (!match) {
        throw new Error(`上传视频素材失败：响应缺少 file_id（HTTP ${response.status}）：${text.slice(0, 300)}`);
    }
    return `mm_file://${match[1]}`;
}

/**
 * 组装创建任务的请求体：content 顺序 = text → first_frame → last_frame →
 * reference_image* → reference_video* → reference_audio*（官方示例同序）；
 * ratio 仅在归一请求带值时发送（i2v 恒无值；r2v 缺省 adaptive 不发送）；
 * extra 仅 Max 且显式传了扩写模式；aigc_watermark 仅配置开启时发送 true。
 */
export function buildCreateBody(
    request: NormalizedVideoRequest,
    fileRefs: { firstFrame?: string; lastFrame?: string; referenceImages: string[]; referenceVideos: string[]; referenceAudios: string[] },
    settings: MiniMaxSettings,
): Record<string, unknown> {
    const content: Record<string, unknown>[] = [{ type: "text", text: request.prompt }];
    if (fileRefs.firstFrame) {
        content.push({ type: "image_url", image_url: { url: fileRefs.firstFrame }, role: "first_frame" });
    }
    if (fileRefs.lastFrame) {
        content.push({ type: "image_url", image_url: { url: fileRefs.lastFrame }, role: "last_frame" });
    }
    for (const url of fileRefs.referenceImages) {
        content.push({ type: "image_url", image_url: { url }, role: "reference_image" });
    }
    for (const url of fileRefs.referenceVideos) {
        content.push({ type: "video_url", video_url: { url }, role: "reference_video" });
    }
    for (const url of fileRefs.referenceAudios) {
        content.push({ type: "audio_url", audio_url: { url }, role: "reference_audio" });
    }
    return {
        model: request.model,
        content,
        resolution: request.resolution,
        duration: request.duration,
        ...(request.ratio !== undefined ? { ratio: request.ratio } : {}),
        ...(request.model === "MiniMax-H3-Max" && request.promptExpansionMode !== undefined
            ? { extra: { prompt_expansion_mode: request.promptExpansionMode } }
            : {}),
        ...(settings.aigcWatermark === true ? { aigc_watermark: true } : {}),
    };
}

/** 创建视频生成任务（POST /v2/video_generation），返回 task_id（字符串化）。 */
export async function createVideoTask(
    settings: MiniMaxSettings,
    body: Record<string, unknown>,
    signal?: AbortSignal,
): Promise<string> {
    const apiKey = requireApiKey(settings);
    const response = await fetch(joinUrl(settings.baseUrl, "/v2/video_generation"), {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: withFetchTimeout(signal, MINIMAX_SUBMIT_TIMEOUT_MS),
    });
    const text = await response.text();
    if (!response.ok) throwHttpError("创建视频任务", response, text);
    const json = parseJsonResponse("创建视频任务", response.status, text) as { task_id?: unknown };
    if (json.task_id === undefined || json.task_id === null || json.task_id === "") {
        throw new Error(`创建视频任务：响应缺少 task_id（HTTP ${response.status}）：${text.slice(0, 300)}`);
    }
    // task_id 若以数字形态返回且超 2^53，JSON.parse 已丢精度：与 file_id 同法从原文提取
    if (typeof json.task_id === "number") {
        const match = /"task_id"\s*:\s*(\d+)/.exec(text);
        if (match) return match[1];
    }
    return String(json.task_id);
}

/**
 * 查询任务状态（GET /v2/query/video_generation/{task_id}）。
 *
 * - succeeded 缺 content.url（异常响应）按 failed 处理：静默按 running 重试会
 *   死循环到硬顶，明确报「生成成功但响应缺少视频地址」；
 * - failed/cancelled 的 message = error.message（带（code）后缀；无 error 时
 *   「上游未返回失败原因」）；
 * - 未知 status 按 running 处理（保守继续轮询，30 分钟硬顶兜底）；
 * - 非 2xx / 非 JSON 抛错（调用方重试，签名 URL 过期等瞬时问题下一轮自愈）。
 */
export async function queryVideoTask(
    settings: MiniMaxSettings,
    taskId: string,
    signal?: AbortSignal,
): Promise<VideoQueryResult> {
    const apiKey = requireApiKey(settings);
    const response = await fetch(joinUrl(settings.baseUrl, `/v2/query/video_generation/${encodeURIComponent(taskId)}`), {
        method: "GET",
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: withFetchTimeout(signal, MINIMAX_QUERY_TIMEOUT_MS),
    });
    const text = await response.text();
    if (!response.ok) throwHttpError("查询视频任务", response, text);
    const json = parseJsonResponse("查询视频任务", response.status, text) as {
        task?: { status?: unknown; content?: { url?: unknown }; error?: { code?: unknown; message?: unknown } };
    };
    const task = json.task ?? {};
    const status = typeof task.status === "string" ? task.status : "";
    if (status === "succeeded") {
        const url = task.content?.url;
        return typeof url === "string" && url
            ? { status: "succeeded", url }
            : { status: "failed", message: "生成成功但响应缺少视频地址" };
    }
    if (status === "failed" || status === "cancelled") {
        const message = typeof task.error?.message === "string" && task.error.message
            ? task.error.message
            : "上游未返回失败原因";
        const rawCode = task.error?.code;
        const code = (typeof rawCode === "string" && rawCode) || typeof rawCode === "number" ? `（${rawCode}）` : "";
        return { status, message: `${message}${code}` };
    }
    if (status === "queued") return { status: "queued" };
    // running / 未知状态一律按 running 继续轮询（硬顶兑底）
    return { status: "running" };
}

/**
 * 取消/删除任务（DELETE /v2/video_generation/{task_id}）：只有 queued 能取消，
 * running 返回错误（照常计费）；对已完成任务该接口是删除记录而非取消——返回的
 * action（cancelled / deleted）由调用方记日志区分。非 2xx 抛错。
 */
export async function cancelVideoTask(
    settings: MiniMaxSettings,
    taskId: string,
    signal?: AbortSignal,
): Promise<string | undefined> {
    const apiKey = requireApiKey(settings);
    const response = await fetch(joinUrl(settings.baseUrl, `/v2/video_generation/${encodeURIComponent(taskId)}`), {
        method: "DELETE",
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: withFetchTimeout(signal, MINIMAX_CANCEL_TIMEOUT_MS),
    });
    const text = await response.text();
    if (!response.ok) throwHttpError("取消视频任务", response, text);
    try {
        const json = parseJsonResponse("取消视频任务", response.status, text) as { action?: unknown };
        return typeof json.action === "string" ? json.action : undefined;
    } catch {
        // 2xx 但无 JSON body：取消语义已达成，action 缺失只影响日志
        return undefined;
    }
}

// ============================================================
// 渠道实现（登记进 providers/index.ts 的 REGISTRY）
// ============================================================

/**
 * MiniMax 渠道（VideoTaskProvider 实现）。方法体不使用 this：测试会展开本对象
 * 派生替身渠道，展开后 this 引用兄弟成员会断裂。
 */
export const minimaxProvider: VideoTaskProvider = {
    id: MINIMAX_PROVIDER_ID,
    label: "MiniMax",
    description: [
        "通过 MiniMax 视频生成 V2（MiniMax-H3 系列）生成视频，支持文生视频、图生视频（首/尾帧）与多模态参考生视频（参考图/视频/音频）。",
        "模型差异：MiniMax-H3（768P/2K，4~15 秒）；MiniMax-H3-Highspeed / Lite（480P/768P，4~15 秒，Lite 的参考生视频必须显式指定比例）；MiniMax-H3-Max（480P/768P，5~15 秒，不支持 4 秒，支持 promptExpansionMode 提示词扩写）。",
        "文生视频 ratio 必为具体比例（缺省 16:9）；图生视频比例由输入图片决定。",
        "只有排队中的任务能在上游取消，已开始生成的照常计费。",
    ].join(""),
    models: MINIMAX_MODELS,
    resolutions: MINIMAX_RESOLUTIONS,
    ratios: MINIMAX_RATIOS,
    paramNotes: {
        // 各项 = v1 工具参数描述去掉渠道无关公共前缀后的 MiniMax 部分
        prompt: "描述镜头、主体、动作、氛围；关键描述后可加 [运镜] 指令引导镜头调度。按字符数计最长 7000 字符。",
        model: "MiniMax-H3：高品质版（768P/2K，4~15 秒）；MiniMax-H3-Highspeed：速度与质量均衡（480P/768P，4~15 秒）；MiniMax-H3-Lite：轻量版（480P/768P，4~15 秒，参考生视频必须显式指定比例）；MiniMax-H3-Max：极速版（480P/768P，5~15 秒，不支持 4 秒，支持提示词扩写）。缺省用配置默认。",
        resolution: "MiniMax-H3 支持 768P/2K；Highspeed/Lite/Max 仅 480P/768P（不支持 2K）。缺省用配置默认；配置默认对所选模型非法时回落 768P。",
        duration: "MiniMax-H3 / Highspeed / Lite：4~15；Max：5~15（不支持 4 秒）。缺省用配置默认；配置默认对所选模型非法时回落 5。",
        ratio: "文生视频必填且不能为 adaptive（缺省 16:9）；图生视频（首/尾帧）比例由输入图片决定，传了也会被忽略；参考生视频可选（缺省 adaptive），但 MiniMax-H3-Lite 必须显式指定具体比例。",
    },
    materialRules: "图片不含 gif；首尾帧各 ≤1，参考图 ≤9 / 参考视频 ≤3 / 参考音频 ≤3，混合总数 ≤12；首尾帧与参考素材互斥",
    materialLimits: MINIMAX_MATERIAL_LIMITS,

    isConfigured(settings) {
        return typeof settings?.apiKey === "string" && settings.apiKey.trim().length > 0;
    },

    validate(input, settings) {
        return validateMiniMaxRequest(input, resolveMiniMaxSettings(settings));
    },

    async submit(request, materials, settings, signal) {
        // 上传顺序 = content 顺序（首帧 → 尾帧 → 参考图 → 参考视频 → 参考音频），引用按同序回填
        const mm = resolveMiniMaxSettings(settings);
        const ordered: LocalMaterial[] = [];
        if (materials.firstFrame) ordered.push(materials.firstFrame);
        if (materials.lastFrame) ordered.push(materials.lastFrame);
        ordered.push(...materials.referenceImages, ...materials.referenceVideos, ...materials.referenceAudios);
        const refs: string[] = [];
        for (const material of ordered) {
            refs.push(await uploadVideoMaterial(mm, material, signal));
        }
        let cursor = 0;
        const firstFrameRef = materials.firstFrame !== undefined ? refs[cursor++] : undefined;
        const lastFrameRef = materials.lastFrame !== undefined ? refs[cursor++] : undefined;
        const refImageRefs = materials.referenceImages.map(() => refs[cursor++]);
        const refVideoRefs = materials.referenceVideos.map(() => refs[cursor++]);
        const refAudioRefs = materials.referenceAudios.map(() => refs[cursor++]);
        const body = buildCreateBody(
            request,
            {
                firstFrame: firstFrameRef,
                lastFrame: lastFrameRef,
                referenceImages: refImageRefs,
                referenceVideos: refVideoRefs,
                referenceAudios: refAudioRefs,
            },
            mm,
        );
        const taskId = await createVideoTask(mm, body, signal);
        return { taskId };
    },

    query(settings, taskId, signal) {
        return queryVideoTask(resolveMiniMaxSettings(settings), taskId, signal);
    },

    cancel: {
        // 只有 queued 能上游取消：DELETE 对 running 报错（照常计费）；对已完成
        // （succeeded）任务该接口是删除记录而非取消，调用方须按 lastStatus !==
        // "succeeded" 收窄后再交给 whileStatus 白名单判定
        whileStatus: ["queued"],
        request(settings, taskId, signal) {
            return cancelVideoTask(resolveMiniMaxSettings(settings), taskId, signal);
        },
    },
};
