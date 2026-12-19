/**
 * image-gen 扩展的共享类型、配置与常量。
 */

import { type Static, Type } from "typebox";
import { getImageGenContext } from "./ctx.js";

// ============================================================
// 模型与配置类型
// ============================================================

/**
 * 模型生成类型。
 *
 * - "openai":      走 /images/generations；模型配置 editable 后支持 images 参数走 /images/edits 图生图
 * - "gemini-chat": 走 /chat/completions，响应图片位于 choices[].message.images[]
 * - "openai-chat": 优先走 /images/edits；若当前上下文里没有可编辑输入图，则回退到 /images/generations
 */
export type GenerateType = "openai" | "gemini-chat" | "openai-chat";

/** 识图模型条目（当主对话模型不支持图片输入时自动 fallback） */
export interface VisionModelEntry {
    /** 模型 ID（如 google/gemini-3-pro） */
    model: string;
    /** 对应 modelRegistry 中的 provider，用于查找 API 配置 */
    provider: string;
    /** 模型描述 */
    description?: string;
}

/** 配置中的模型条目 */
export interface ModelEntry {
    /** 模型 ID（如 google/imagen-4.0-fast-generate-001） */
    model: string;
    /** 对应 modelRegistry 中的 provider，用于查找 API 配置 */
    provider: string;
    /** 模型描述 */
    description?: string;
    /**
     * 生成类型：
     *   - "openai":      走 /images/generations（文生图）；模型配置 editable 后支持 images 参数走 /images/edits 图生图
     *   - "gemini-chat": 走 /chat/completions 端点，响应格式为 choices[].message.images[]
     *   - "openai-chat": 面向 OpenAI 风格图片编辑接口：
     *                     有输入图时走 /images/edits，
     *                     无输入图时回退到 /images/generations，
     *                     响应格式由 responseFormat 配置决定（缺省 b64_json；url 时返回 url 条目并下载转 base64）
     */
    generateType: GenerateType;
    /** 是否支持图片编辑（可传入上下文、接受输入图片） */
    editable?: boolean;
    /**
     * /images/generations 与 /images/edits 的 response_format（仅 openai / openai-chat 生成类型使用）。
     * 缺省 "b64_json"（响应内联 base64），此时 edits 不携带该参数（保官方 gpt-image-1 兼容）；
     * 仅支持 URL 出图的轻量中转站需配 "url"（generations 与 edits 均显式携带），
     * 扩展会把返回的图片 URL 下载转 base64 后走统一存盘链路（中转站 URL 多带过期签名，不可直接引用）。
     */
    responseFormat?: ResponseFormat;
    /**
     * size 参数的传值格式（仅 openai / openai-chat 生成类型使用），缺省 "official"：
     *   - "official": 官方 API 语义，aspectRatio 映射为 WIDTHxHEIGHT（1:1 → 1024x1024，横向 → 1536x1024，纵向 → 1024x1536）
     *   - "ratio":    原样传宽高比语法（如 "16:9"），适配只认比例、不认非方 WxH 的中转站
     * 站点差异由配置区分，不在代码里按站点硬编码。
     */
    sizeFormat?: ImageSizeFormat;
    /**
     * 是否临时禁用该条目（缺省 false = 启用；宽语义：仅显式 true 才禁用）。
     * 场景：额度用完暂不充值、上游维护——配置原样保留，但条目不注册、不出现在
     * 工具提示词、不参与随机/默认选择，显式指定时按未知模型报错（错误信息会提示全部被禁用）。
     * 重新启用：删除该字段或改为 false。
     */
    disabled?: boolean;
}

/** 扩展配置结构 */
export interface ImageGenConfig {
    /** 生图模型列表 */
    imageModels?: ModelEntry[];
    /** 识图模型列表（当主对话模型不支持图片输入时自动 fallback） */
    visionModels?: VisionModelEntry[];
    /** 默认生图模型 ID（provider/model 复合格式）；未在工具调用中显式指定 model 时优先使用，否则随机 */
    defaultModel?: string;
    /** 默认识图模型 ID（provider/model 复合格式）；主模型不支持图片输入时 view_image 的 fallback 优先使用，否则随机 */
    defaultVisionModel?: string;
    /** 默认图片质量（auto/high/medium/low）；未在工具调用中显式指定 quality 时向上游发送，缺省 high */
    defaultQuality?: ImageQuality;
    /** 默认附带上下文轮数；未在工具调用中显式指定 contextTurns 时使用，缺省 1 */
    defaultContextTurns?: number;
}

// ============================================================
// 常量
// ============================================================

/** 支持的宽高比 */
export const ASPECT_RATIOS = ["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"] as const;
export type AspectRatio = (typeof ASPECT_RATIOS)[number];

/** Google Imagen 安全过滤级别 */
export const SAFETY_FILTER_LEVELS = ["block_none", "block_few", "block_some", "block_most"] as const;
export type SafetyFilterLevel = (typeof SAFETY_FILTER_LEVELS)[number];

/** 图片背景（官方 background，GPT image 模型用；transparent 时输出格式须为 png/webp） */
export const IMAGE_BACKGROUNDS = ["transparent", "opaque", "auto"] as const;
export type ImageBackground = (typeof IMAGE_BACKGROUNDS)[number];

/** 内容审核级别（官方 moderation，GPT image 模型用；low 为更宽松过滤） */
export const MODERATION_LEVELS = ["low", "auto"] as const;
export type ModerationLevel = (typeof MODERATION_LEVELS)[number];

/** 图像规划复杂度（官方 complexity，GPT image 模型用；独立于渲染质量） */
export const IMAGE_COMPLEXITIES = ["low", "medium", "high"] as const;
export type ImageComplexity = (typeof IMAGE_COMPLEXITIES)[number];

/** 编辑输入保真度（官方 /images/edits 的 input_fidelity；gpt-image-1.5 支持 high/low，gpt-image-2 应省略） */
export const INPUT_FIDELITIES = ["high", "low"] as const;
export type InputFidelity = (typeof INPUT_FIDELITIES)[number];

/** 图片质量档位（openai / openai-chat 生成类型使用，对应官方 quality 全集：GPT image 模型 auto/high/medium/low，
 *  gpt-image-2.5 sunburst/flare 另支持 xhigh/max；standard/hd 为 dall-e-3 旧值（仅官方 /images/generations 接受）） */
export const IMAGE_QUALITIES = ["auto", "high", "medium", "low", "xhigh", "max", "standard", "hd"] as const;
export type ImageQuality = (typeof IMAGE_QUALITIES)[number];

/** generations 与 edits 的响应格式：b64_json（默认，edits 不携带该参数）或 url（仅支持 URL 出图的轻量中转站，两类请求均显式携带） */
export const RESPONSE_FORMATS = ["b64_json", "url"] as const;
export type ResponseFormat = (typeof RESPONSE_FORMATS)[number];

/**
 * size 传值格式（模型条目 sizeFormat，缺省 official）：
 *   - "official": 官方 API 语义，aspectRatio 映射为 WIDTHxHEIGHT
 *   - "ratio":    原样传宽高比语法（如 "16:9"，部分中转站私有扩展）
 */
export const IMAGE_SIZE_FORMATS = ["official", "ratio"] as const;
export type ImageSizeFormat = (typeof IMAGE_SIZE_FORMATS)[number];

/** 输出格式（openai / openai-chat 生成类型透传为官方 output_format；bfl 网关模型族走 providerOptions 且仅支持 png/jpeg。
 *  官方另有 svg，但 /assets 媒体白名单出于同源脚本安全不收 svg（见 media-whitelist），生成结果无法被服务，故不开放） */
export const IMAGE_OUTPUT_FORMATS = ["png", "webp", "jpeg", "gif"] as const;
export type ImageOutputFormat = (typeof IMAGE_OUTPUT_FORMATS)[number];

/** 默认值 */
export const DEFAULT_ASPECT_RATIO: AspectRatio = "1:1";
export const DEFAULT_SAFETY_FILTER: SafetyFilterLevel = "block_some";
export const DEFAULT_IMAGE_COUNT = 1;
export const DEFAULT_RESPONSE_FORMAT: ResponseFormat = "b64_json";
export const DEFAULT_SIZE_FORMAT: ImageSizeFormat = "official";
export const MAX_CONTEXT_TURNS = 20;

/**
 * aspectRatio → 官方 /images/edits 与 /images/generations 的 size（WIDTHxHEIGHT）。
 * gpt-image 系列标准三档：1:1 → 1024x1024，横向 → 1536x1024，纵向 → 1024x1536。
 * 未提供或无法解析时返回 undefined（请求不带 size，走上游默认）。
 */
export function aspectRatioToImageSize(ratio?: string): string | undefined {
    if (!ratio) return undefined;
    const [w, h] = ratio.split(":").map(Number);
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return undefined;
    if (w === h) return "1024x1024";
    return w > h ? "1536x1024" : "1024x1536";
}

// ============================================================
// 配置读取
// ============================================================

export function loadConfig(): ImageGenConfig {
    const raw = getImageGenContext().config.get<ImageGenConfig>();
    return raw ?? {};
}

/** 获取配置中的全部生图模型（含 disabled 条目；启用过滤见 getEnabledModels） */
export function getModels(): ModelEntry[] {
    const config = loadConfig();
    return config.imageModels ?? [];
}

/**
 * 获取启用中的生图模型（过滤 disabled !== true 的条目）。
 * 仅 types.ts 内部使用（findModelEntry / pickRandomModel / buildModelDescription）。
 *
 * 注意（mock 缝约束，勿改为跨模块导入）：消费侧（images-adapters 注册面、index.ts
 * 工具描述与错误信息、settings-routes.ts 下拉/校验）刻意在调用处内联同款过滤而不导入
 * 本函数——本函数内部词法绑定真实 getModels，外部测试部分 mock types.js
 * （override getModels）时会绕过 mock 断掉注册面数据缝；内联过滤保持 getModels
 * 导入缝稳定。过滤语义若变更，各内联点需同步（grep "disabled !== true"）。
 */
export function getEnabledModels(): ModelEntry[] {
    return getModels().filter((m) => m.disabled !== true);
}

/** 获取所有识图模型 */
export function getVisionModels(): VisionModelEntry[] {
    const config = loadConfig();
    return config.visionModels ?? [];
}

/**
 * 从识图模型中选一个：
 * - 显式配置了 defaultVisionModel（provider/model，非空）时必须命中 visionModels 中条目，
 *   否则直接抛出明确错误提示去设置页修正（绝不静默随机换别家付费渠道）；
 * - 未配置 defaultVisionModel（留空）时从 visionModels 中随机选择；列表为空返回 undefined。
 */
export function pickVisionModel(): VisionModelEntry | undefined {
    const config = loadConfig();
    const models = config.visionModels ?? [];
    const defaultVisionModel = typeof config.defaultVisionModel === "string" ? config.defaultVisionModel.trim() : "";
    if (defaultVisionModel) {
        const parsed = parseModelEntryId(defaultVisionModel);
        const entry = parsed
            ? models.find((m) => m.provider === parsed.provider && m.model === parsed.model)
            : undefined;
        if (entry) return entry;
        throw new Error(
            `配置的默认识图模型（${defaultVisionModel}）不可用或未在 visionModels 中配置。请前往「扩展管理 → 图片生成 → 设置」修正默认识图模型或改回「随机选择」。`,
        );
    }
    if (models.length === 0) return undefined;
    return models[Math.floor(Math.random() * models.length)];
}

/**
 * 模型条目的复合标识：provider/model（对 AI 与配置暴露的唯一 ID，解决同名 model 遮蔽）。
 * model 本身可含 "/"（如 google/imagen-4.0-fast-generate-001），
 * 因此解析时取第一个 "/" 作为 provider 与 model 的分隔符。
 */
export function getModelEntryId(entry: Pick<ModelEntry, "provider" | "model">): string {
    return `${entry.provider}/${entry.model}`;
}

/** 解析复合模型标识（provider/model）；格式非法时返回 undefined */
export function parseModelEntryId(id: string): { provider: string; model: string } | undefined {
    const idx = id.indexOf("/");
    if (idx <= 0 || idx === id.length - 1) return undefined;
    return { provider: id.slice(0, idx), model: id.slice(idx + 1) };
}

/** 根据复合模型标识（provider/model）查找 ModelEntry（仅启用中的条目；disabled 条目视为不存在，显式指定时按未知模型报错） */
export function findModelEntry(modelId: string): ModelEntry | undefined {
    const parsed = parseModelEntryId(modelId);
    if (!parsed) return undefined;
    return getEnabledModels().find(m => m.provider === parsed.provider && m.model === parsed.model);
}

/** 默认图片质量：未配置 defaultQuality 时回退 high */
export function getDefaultQuality(): ImageQuality {
    return loadConfig().defaultQuality ?? "high";
}

/** 默认上下文轮数：未配置 defaultContextTurns 时回退 1（消费侧 buildContextMessages 会钳制到 0..MAX_CONTEXT_TURNS） */
export function getDefaultContextTurns(): number {
    return loadConfig().defaultContextTurns ?? 1;
}

/**
 * 选择默认或随机生图模型，返回复合标识（provider/model）：
 * - 显式配置了 defaultModel（非空）时必须命中启用中的模型，否则直接抛出明确错误
 *   引导去设置页修正（绝不静默随机换别家付费渠道）；
 * - 未配置 defaultModel（留空）时从启用中的模型列表随机选择；无可用模型返回 undefined。
 */
export function pickRandomModel(): string | undefined {
    const config = loadConfig();
    const allModels = getModels();
    const enabledModels = allModels.filter((m) => m.disabled !== true);
    const defaultModel = typeof config.defaultModel === "string" ? config.defaultModel.trim() : "";
    if (defaultModel) {
        const parsed = parseModelEntryId(defaultModel);
        const rawEntry = parsed
            ? allModels.find((m) => m.provider === parsed.provider && m.model === parsed.model)
            : undefined;
        if (rawEntry && rawEntry.disabled !== true) {
            return getModelEntryId(rawEntry);
        }
        if (rawEntry?.disabled === true) {
            throw new Error(
                `配置的默认生图模型（${defaultModel}）已被禁用（disabled: true）。请前往「扩展管理 → 图片生成 → 设置」更换默认模型或改回「随机选择」，或在配置中重新启用该模型。`,
            );
        }
        throw new Error(
            `配置的默认生图模型（${defaultModel}）不可用或未在 imageModels 中配置。请前往「扩展管理 → 图片生成 → 设置」修正默认模型或改回「随机选择」。`,
        );
    }
    if (enabledModels.length === 0) return undefined;
    return getModelEntryId(enabledModels[Math.floor(Math.random() * enabledModels.length)]);
}

// ============================================================
// 工具参数 schema
// ============================================================

/**
 * 字符串枚举 schema。与 pi-ai 的 StringEnum 等价，但绑定本项目顶层 typebox，
 * 避免推断类型引用其他包嵌套副本（typebox）导致声明 emit 不可移植（TS2883）。
 */
function StringEnum<T extends readonly string[]>(values: T, options?: { description?: string }) {
    return Type.Unsafe<T[number]>({
        type: "string",
        enum: values,
        ...(options?.description && { description: options.description }),
    });
}

/** 根据模型列表动态生成 model 参数描述（复合标识 provider/model） */
export function buildModelDescription(): string {
    const config = loadConfig();
    const models = getEnabledModels();
    const defaultModel = typeof config.defaultModel === "string" ? config.defaultModel.trim() : "";
    const parsedDefault = defaultModel ? parseModelEntryId(defaultModel) : undefined;
    const rawDefault = parsedDefault
        ? getModels().find((m) => m.provider === parsedDefault.provider && m.model === parsedDefault.model)
        : undefined;
    let defaultLine: string;
    if (!defaultModel) {
        defaultLine = "图片模型 ID（provider/model）。未指定时从可用模型中随机选择一个。";
    } else if (rawDefault && rawDefault.disabled !== true) {
        defaultLine = `图片模型 ID（provider/model）。未指定时使用配置的默认模型（${getModelEntryId(rawDefault)}）。`;
    } else if (rawDefault?.disabled === true) {
        defaultLine = `图片模型 ID（provider/model）。注意：配置的默认模型（${defaultModel}）已被禁用，未指定 model 时将直接报错，请前往设置页更换默认模型或改回「随机选择」。`;
    } else {
        defaultLine = `图片模型 ID（provider/model）。注意：配置的默认模型（${defaultModel}）不可用，未指定 model 时将直接报错，请前往设置页修正默认模型或改回「随机选择」。`;
    }
    const lines = [defaultLine];
    for (const m of models) {
        lines.push(m.description ? `  ${getModelEntryId(m)}：${m.description}` : `  ${getModelEntryId(m)}`);
    }
    return lines.join("\n");
}

export function buildToolParams() {
    return Type.Object({
        prompt: Type.String({ description: "图片描述（提示词）。" }),
        images: Type.Optional(
            Type.Array(Type.String(), {
                minItems: 1,
                maxItems: 4,
                description: "基于指定图片作画（图生图/编辑/风格转换，最多 4 张）。元素为图片地址：generate_image 返回的 /assets/... 地址、data 目录下相对路径，或磁盘绝对路径（Windows 如 D:\\pics\\img.png，Linux 如 /home/user/img.png）。提供时 prompt 写清要对该图片做什么。仅 editable 模型支持。",
            }),
        ),
        contextTurns: Type.Optional(
            Type.Number({
                description: "仅对 gemini-chat / openai-chat 的 editable 模型生效，附带当前 session 的最近 N 轮上下文；openai 类型的 editable 模型不消费上下文，须显式传 images。默认取扩展配置 defaultContextTurns（缺省 1）。",
                minimum: 0,
                maximum: MAX_CONTEXT_TURNS,
            }),
        ),
        model: Type.Optional(
            Type.String({
                description: buildModelDescription(),
            }),
        ),
        aspectRatio: Type.Optional(
            StringEnum(ASPECT_RATIOS, {
                description: "图片宽高比。默认：1:1。提供 size 时以 size 为准。",
            }),
        ),
        size: Type.Optional(
            Type.String({
                description: "官方 size 语义：精确分辨率 WIDTHxHEIGHT（如 1536x864；宽高均需为 16 的倍数，比例 1:3~3:1，最大 3840x2160）或 auto。提供时优先于 aspectRatio 原样透传。仅 openai / openai-chat 生成类型的 GPT image 系列模型消费（网关模型族 google/imagen、bfl/ 不发顶层 size）。",
                pattern: "^(auto|[0-9]{1,4}x[0-9]{1,4})$",
            }),
        ),
        quality: Type.Optional(
            StringEnum(IMAGE_QUALITIES, {
                description: "图片质量（GPT image：auto/high/medium/low，2.5 sunburst/flare 另支持 xhigh/max；standard/hd 为 dall-e-3 旧值）。默认不传时发送扩展配置 defaultQuality（缺省 high；openai 纯文生图不发 quality，走上游缺省 auto）。",
            }),
        ),
        n: Type.Optional(
            Type.Number({
                description: "生成图片数量（1-10，官方上限）。默认：1。仅 openai / openai-chat 生成类型消费。",
                minimum: 1,
                maximum: 10,
            }),
        ),
        background: Type.Optional(
            StringEnum(IMAGE_BACKGROUNDS, {
                description: "图片背景（GPT image 模型用）。transparent 时输出格式须为 png/webp。默认不传（auto）。仅 openai / openai-chat 生成类型消费。",
            }),
        ),
        complexity: Type.Optional(
            StringEnum(IMAGE_COMPLEXITIES, {
                description: "图像规划复杂度，独立于渲染质量（GPT image 模型用）。默认不传走模型缺省。仅 openai / openai-chat 生成类型消费。",
            }),
        ),
        moderation: Type.Optional(
            StringEnum(MODERATION_LEVELS, {
                description: "内容审核级别（GPT image 模型用）。low 为更宽松过滤。默认不传（auto）。仅 openai / openai-chat 生成类型消费。",
            }),
        ),
        inputFidelity: Type.Optional(
            StringEnum(INPUT_FIDELITIES, {
                description: "编辑输入图保真度（仅图生图/编辑路径生效；gpt-image-1.5 支持 high/low，gpt-image-2 应省略）。默认不传。仅 openai / openai-chat 生成类型消费。",
            }),
        ),
        outputFormat: Type.Optional(
            StringEnum(IMAGE_OUTPUT_FORMATS, {
                description: "输出格式。openai / openai-chat 生成类型透传为官方 output_format（png/webp/jpeg/gif）；gif 为多帧动画格式，GPT image 系列（如 gpt-image-2.6）支持生成 GIF 动画，配合 frameCount/frameDurationMs 控制帧数与帧间隔。BFL Flux 网关模型族仅支持 png/jpeg（走 providerOptions）。默认不传（png）。svg 因服务端媒体白名单安全约束不开放。",
            }),
        ),
        outputCompression: Type.Optional(
            Type.Number({
                description: "输出压缩级别 0-100（仅 webp/jpeg 输出格式生效）。默认不传（100）。仅 openai / openai-chat 生成类型消费。",
                minimum: 0,
                maximum: 100,
            }),
        ),
        frameCount: Type.Optional(
            Type.Number({
                description: "GIF 动画帧数 2-16（仅 outputFormat=gif 时生效）。默认不传（9）。仅 openai / openai-chat 生成类型消费。",
                minimum: 2,
                maximum: 16,
            }),
        ),
        frameDurationMs: Type.Optional(
            Type.Number({
                description: "GIF 动画每帧间隔毫秒（仅 outputFormat=gif 时生效，最小 20，上游按 10ms 取整）。默认不传（200）。仅 openai / openai-chat 生成类型消费。",
                minimum: 20,
            }),
        ),
        safetyFilterLevel: Type.Optional(
            StringEnum(SAFETY_FILTER_LEVELS, {
                description: "安全过滤级别（Google Imagen 使用）。默认：block_some。",
            }),
        ),
        safetyTolerance: Type.Optional(
            Type.Number({
                description: "安全容忍度 0-6（BFL Flux 使用）。数值越高限制越少。默认：2。",
                minimum: 0,
                maximum: 6,
            }),
        ),
    });
}

export type ToolParams = Static<ReturnType<typeof buildToolParams>>;

// ============================================================
// 共享响应类型
// ============================================================

/** /images/generations 与 /images/edits 共用的响应格式（openai/openai-chat 共用） */
export interface ImageGenerationResponse {
    data: Array<{
        b64_json?: string;
        url?: string;
        revised_prompt?: string;
    }>;
}
