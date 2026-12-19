/**
 * video-gen 扩展的公共层：配置读取、渠道选择、工具参数 schema 派生；渠道事实
 * 见 ./providers/（模型档位、校验链、HTTP 适配全在渠道适配器内，枚举与描述从
 * 注册表动态派生）。唯一的渠道耦合：promptExpansionMode 的枚举取自 MiniMax 渠道
 * （渠道专属参数照 audio-gen「仅 StepMusic」惯例留在公共 schema）。
 *
 * 配置形状（extensions.video-gen，示例见 config.example.json）：
 *   {
 *     "defaultProvider": "minimax",
 *     "providers": {
 *       "minimax": { "baseUrl": "...", "apiKey": "...", "defaultModel": "MiniMax-H3",
 *                    "defaultResolution": "768P", "defaultDuration": 5, "aigcWatermark": false }
 *     }
 *   }
 * v1 扁平键（顶层 apiKey 等）不再读取（无兼容层）；渠道切片的渠道专属字段由
 * 各适配器自行解析（如 providers/minimax.ts 的 resolveMiniMaxSettings）。
 */

import { type Static, Type } from "typebox";
import type { ExtensionConfigDomain } from "@seedagent/sdk";
import { getVideoProviders } from "./providers/index.js";
import type { VideoProviderSettings, VideoTaskProvider } from "./providers/types.js";
import { PROMPT_EXPANSION_MODES } from "./providers/minimax.js";

// ============================================================
// 配置类型与读取
// ============================================================

/** 扩展配置结构（extensions.video-gen；示例见 config.example.json） */
export interface VideoGenConfig {
    /** 默认渠道 id：generate_video 未指定 provider（且 model 反查不中）时使用；
     *  显式配置但未注册或未配置密钥时直接报错（不静默随机换渠道）；留空时从已配置渠道随机 */
    defaultProvider?: string;
    /** 各渠道配置切片（键 = 渠道 id；切片形状由各渠道适配器解析） */
    providers?: Record<string, unknown>;
}

export type VideoGenConfigReader = Pick<ExtensionConfigDomain, "get">;

/** 从 ExtensionContext.config 读取扩展配置 */
export function loadConfig(configApi: VideoGenConfigReader): VideoGenConfig {
    const raw = configApi.get<VideoGenConfig>();
    return raw ?? {};
}

/** 读取默认渠道 id：trim 口径与设置页 save 一致（手改配置可能带空白）；非字符串或
 *  空白返回 undefined（= 随机）。是否已注册由调用方判定 */
export function getDefaultProviderId(configApi: VideoGenConfigReader): string | undefined {
    const raw = loadConfig(configApi).defaultProvider;
    const id = typeof raw === "string" ? raw.trim() : "";
    return id || undefined;
}

/** 读取某渠道的原始配置切片：切片是非数组对象才返回（字符串/数组/null 均视为未配置） */
export function getProviderSettings(configApi: VideoGenConfigReader, id: string): VideoProviderSettings | undefined {
    const raw = loadConfig(configApi).providers?.[id];
    return raw != null && typeof raw === "object" && !Array.isArray(raw) ? (raw as VideoProviderSettings) : undefined;
}

// ============================================================
// 渠道选择（generate_video 的 provider / model 参数 → 渠道 + 配置切片）
// ============================================================

/** 渠道未配置密钥的报错文案（显式 provider 与按 model 反查命中共用） */
function throwNotConfigured(provider: VideoTaskProvider): never {
    throw new Error(
        `${provider.label}（${provider.id}）未配置 API 密钥。请在「扩展管理 → 视频生成 → 设置」中填写。`,
    );
}

/**
 * 选择视频渠道：返回渠道与其配置切片，不可用时抛中文错误引导纠正。
 *
 * 三步规则：
 * 1. 显式 provider（undefined / null / trim 后为空均视为未指定；其余非字符串报错）：必须是已注册 id，
 *    否则报「未知的视频提供商」列出可用 id；同时传了 model 且该模型登记在别的渠道
 *    时报错配（指明模型属于哪家，先于未配置检查——这是可自行纠正的参数错误）；
 *    命中渠道未配置密钥直接报该渠道；
 * 2. 未指定 provider 但传了 model：在全部已注册渠道里按 models 反查（模型名跨
 *    渠道唯一）。命中即视同显式指定——该渠道未配置时报「未配置 API 密钥」，不落
 *    到第 3 步（否则合法模型会被别的渠道报成「未知模型」，误导 LLM 换模型而不是
 *    提示配置）；查不到交给第 3 步，由选中渠道的 validate 报「未知模型」；
 * 3. 兜底：若显式配置了 defaultProvider（非空），必须已注册且已配置密钥，否则直接报错
 *    引导前往设置页修正（绝不静默随机换别家付费渠道）；defaultProvider 留空时从已配置渠道
 *    随机；一个都没有报「未配置任何可用的视频提供商」，引导设置页。
 */
export function selectVideoProvider(
    configApi: VideoGenConfigReader,
    requested: { provider?: unknown; model?: unknown },
): {
    provider: VideoTaskProvider;
    settings: VideoProviderSettings | undefined;
} {
    // ── 1. 显式 provider ──
    const providerRaw = requested.provider;
    // null 与 undefined 同义：LLM 产出的 JSON 常把可选参数写成 null
    if (providerRaw !== undefined && providerRaw !== null) {
        if (typeof providerRaw !== "string") {
            throw new Error('provider 必须是字符串（如 "minimax"）。');
        }
        const id = providerRaw.trim();
        if (id) {
            const provider = getVideoProviders().find((p) => p.id === id);
            if (!provider) {
                const ids = getVideoProviders().map((p) => p.id).join(" / ");
                throw new Error(`未知的视频提供商：${id}。可用：${ids}。`);
            }
            // provider 与 model 错配：模型登记在别的渠道时直接指明归属（否则所选渠道的
            // validate 只会报「未知的视频模型」，LLM 看不出是渠道选错了）
            const model = typeof requested.model === "string" ? requested.model.trim() : "";
            const owner = model ? getVideoProviders().find((p) => p.models.includes(model)) : undefined;
            if (owner && owner.id !== provider.id) {
                throw new Error(
                    `模型 ${model} 属于 ${owner.label}（${owner.id}），与 provider="${id}" 不匹配。请改用 provider="${owner.id}"，或省略 provider 按模型自动选择。`,
                );
            }
            const settings = getProviderSettings(configApi, id);
            if (!provider.isConfigured(settings)) throwNotConfigured(provider);
            return { provider, settings };
        }
    }

    // ── 2. 按 model 反查渠道 ──
    const modelRaw = requested.model;
    if (typeof modelRaw === "string" && modelRaw.trim()) {
        const model = modelRaw.trim();
        const byModel = getVideoProviders().find((p) => p.models.includes(model));
        if (byModel) {
            const settings = getProviderSettings(configApi, byModel.id);
            if (!byModel.isConfigured(settings)) throwNotConfigured(byModel);
            return { provider: byModel, settings };
        }
    }

    // ── 3. 默认渠道 / 已配置渠道随机 ──
    const defaultId = getDefaultProviderId(configApi);
    if (defaultId) {
        const registered = getVideoProviders().find((p) => p.id === defaultId);
        if (!registered) {
            const ids = getVideoProviders().map((p) => p.id).join(" / ");
            throw new Error(
                `配置的默认视频提供商（${defaultId}）未注册（可用：${ids}）。请前往「扩展管理 → 视频生成 → 设置」修正默认视频提供商或改回「随机选择」。`,
            );
        }
        const settings = getProviderSettings(configApi, registered.id);
        if (!registered.isConfigured(settings)) {
            throw new Error(
                `配置的默认视频提供商 ${registered.label}（${registered.id}）未配置 API 密钥。请前往「扩展管理 → 视频生成 → 设置」填写其 API 密钥，或将默认视频提供商改回「随机选择」。`,
            );
        }
        return { provider: registered, settings };
    }
    const configured = getVideoProviders().filter((p) => p.isConfigured(getProviderSettings(configApi, p.id)));
    if (configured.length === 0) {
        throw new Error("未配置任何可用的视频提供商。请在「扩展管理 → 视频生成 → 设置」中填写 API 密钥。");
    }
    const provider = configured[Math.floor(Math.random() * configured.length)];
    return { provider, settings: getProviderSettings(configApi, provider.id) };
}

/** 回执 caption：prompt 按码点截前 200 个字符（不切断代理对）。 */
export function truncateCaption(prompt: string): string {
    return [...prompt].slice(0, 200).join("");
}

// ============================================================
// 工具参数 schema（枚举与描述从注册表派生）
// ============================================================

/**
 * 字符串枚举 schema。与 pi-ai 的 StringEnum 等价，但绑定本项目顶层 typebox，
 * 避免推断类型引用其他包嵌套副本（typebox）导致声明 emit 不可移植（TS2883）
 * ——同 audio-gen / image-gen types.ts 的处理。
 */
function StringEnum<T extends readonly string[]>(values: T, options?: { description?: string }) {
    return Type.Unsafe<T[number]>({
        type: "string",
        enum: values,
        ...(options?.description && { description: options.description }),
    });
}

/** 各渠道清单的并集：保序（注册序 + 渠道内原序）去重 */
function unionOf(lists: readonly (readonly string[])[]): string[] {
    const out: string[] = [];
    for (const list of lists) {
        for (const value of list) {
            if (!out.includes(value)) out.push(value);
        }
    }
    return out;
}

/** 参数描述 = 渠道无关公共前缀 + 各渠道 `{label}：{paramNotes.x}`（注册序） */
function joinParamNotes(prefix: string, pick: (notes: VideoTaskProvider["paramNotes"]) => string): string {
    return [prefix, ...getVideoProviders().map((p) => `${p.label}：${pick(p.paramNotes)}`)].join("");
}

export function buildToolParams() {
    const providers = getVideoProviders();
    return Type.Object({
        provider: Type.Optional(
            StringEnum(providers.map((p) => p.id), {
                description: [
                    "视频提供商 ID。未指定时：传了 model 则按 model 反查渠道（模型名跨渠道唯一）；否则使用配置的默认渠道（defaultProvider；失效或未配置密钥时直接报错），留空则从已配置渠道随机；全部渠道都未配置密钥时报错引导设置页。可用提供商：",
                    ...providers.map((p) => `  ${p.id}（${p.label}）：${p.description}`),
                ].join("\n"),
            }),
        ),
        prompt: Type.String({
            description: joinParamNotes(
                "视频内容描述（提示词，必填）。",
                (n) => n.prompt,
            ),
        }),
        model: Type.Optional(
            StringEnum(unionOf(providers.map((p) => p.models)), {
                description: joinParamNotes(
                    "模型。",
                    (n) => n.model,
                ),
            }),
        ),
        resolution: Type.Optional(
            StringEnum(unionOf(providers.map((p) => p.resolutions)), {
                description: joinParamNotes(
                    "分辨率。",
                    (n) => n.resolution,
                ),
            }),
        ),
        duration: Type.Optional(
            Type.Number({
                description: joinParamNotes(
                    "视频时长（整数秒）。",
                    (n) => n.duration,
                ),
            }),
        ),
        ratio: Type.Optional(
            StringEnum(unionOf(providers.map((p) => p.ratios)), {
                description: joinParamNotes(
                    "宽高比。",
                    (n) => n.ratio,
                ),
            }),
        ),
        // 素材参数描述渠道无关（用途 + 地址形式；格式/数量/互斥规则统一写在工具
        // 描述里每个渠道的素材规格行，按各渠道 materialLimits 生成）
        firstFrame: Type.Optional(
            Type.String({
                description:
                    "首帧图片地址（图生视频，让该画面动起来）。支持 /assets/... 地址、磁盘绝对路径或工作区相对路径；与参考素材互斥。格式/数量规则见工具描述。",
            }),
        ),
        lastFrame: Type.Optional(
            Type.String({
                description:
                    "尾帧图片地址（控制结束画面；通常与 firstFrame 成对使用，单独使用以上游校验为准）。地址形式同 firstFrame；与参考素材互斥。格式/数量规则见工具描述。",
            }),
        ),
        referenceImages: Type.Optional(
            Type.Array(Type.String(), {
                description:
                    "参考图片地址列表（多模态参考生视频，保持角色/风格一致性）。与首尾帧互斥；地址形式同 firstFrame。格式/数量规则见工具描述。",
            }),
        ),
        referenceVideos: Type.Optional(
            Type.Array(Type.String(), {
                description:
                    "参考视频地址列表（多模态参考生视频，参考动作/镜头/剪辑节奏；之前生成的 /assets/agents/<agentId>/sessions/<sid>/video/... 地址可直接传入）。与首尾帧互斥；地址形式同 firstFrame。格式/数量规则见工具描述。",
            }),
        ),
        referenceAudios: Type.Optional(
            Type.Array(Type.String(), {
                description:
                    "参考音频地址列表（多模态参考生视频，参考音色/口型）。与首尾帧互斥；地址形式同 firstFrame。格式/数量规则见工具描述。",
            }),
        ),
        // 渠道专属字段照 audio-gen 惯例留在公共 schema（minimax 消费；仅 Max 支持）
        promptExpansionMode: Type.Optional(
            StringEnum(PROMPT_EXPANSION_MODES, {
                description:
                    "仅 MiniMax-H3-Max：提示词扩写模式。disabled=关闭扩写；balanced=均衡（上游默认）；quality=质量优先扩写。",
            }),
        ),
    });
}

export type ToolParams = Static<ReturnType<typeof buildToolParams>>;
