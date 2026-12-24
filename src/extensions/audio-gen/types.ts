/**
 * audio-gen 扩展的共享类型、配置与工具参数 schema。
 *
 * 模型与 provider 配置由 ConfigManager（extensions.audio-gen）驱动，结构参考
 * 本目录 config.example.json：
 *   {
 *     "defaultProvider": "elevenlabs",
 *     "defaultMusicProvider": "stepmusic",
 *     "defaultSpeechProvider": "fishaudio",
 *     "providers": {
 *       "elevenlabs": { "baseUrl": "...", "apiKey": "...", "model": "...", "outputFormat": "wav_44100", "enableLogging": true },
 *       "stepaudio":   { "baseUrl": "...", "apiKey": "...", "model": "...", "responseFormat": "wav", "sampleRate": 24000, "textNormalization": "standard" },
 *       "stepmusic":   { "baseUrl": "...", "apiKey": "...", "model": "...", "responseFormat": "wav" },
 *       "fishaudio":   { "baseUrl": "...", "apiKey": "...", "model": "s3-pro-free", "defaultVoice": "", "format": "mp3", "mp3Bitrate": 128, "normalize": true }
 *     }
 *   }
 * provider 契约与注册表见 ./providers/（新增提供商不动本文件）。
 */

import { type Static, Type } from "typebox";
import type { ExtensionConfigDomain } from "@seedagent/sdk";
import { getMusicTaskProviders, getSoundProviders, getSpeechProviders } from "./providers/index.js";
import type { MusicTaskProvider, SoundProvider, SoundProviderSettings, SpeechProvider } from "./providers/types.js";

// ============================================================
// 配置类型
// ============================================================

/** 扩展配置结构 */
export interface AudioGenConfig {
    /** 默认声效提供商 id；generate_sound 未显式指定 provider 时使用，
     *  显式配置但失效/未配置密钥时直接报错；留空则在已配置的声效提供商中随机 */
    defaultProvider?: string;
    /** 默认音乐提供商 id；generate_music 未显式指定 provider 时使用，
     *  显式配置但失效/未配置密钥时直接报错；留空则在已配置的音乐提供商中随机（异步后台任务面） */
    defaultMusicProvider?: string;
    /** 默认语音提供商 id；generate_speech 未显式指定 provider 时使用，
     *  显式配置但失效/未配置密钥时直接报错；留空则在已配置的语音提供商中随机 */
    defaultSpeechProvider?: string;
    /** 各提供商配置切片（键 = provider id） */
    providers?: Record<string, SoundProviderSettings>;
}

// ============================================================
// 配置读取
// ============================================================

export type AudioGenConfigReader = Pick<ExtensionConfigDomain, "get">;

/** 从 ExtensionContext.config 读取扩展配置 */
export function loadConfig(configApi: AudioGenConfigReader): AudioGenConfig {
    const raw = configApi.get<AudioGenConfig>();
    return raw ?? {};
}

/** 读取某 provider 的原始配置切片（无则 undefined） */
export function getProviderSettings(configApi: AudioGenConfigReader, id: string): SoundProviderSettings | undefined {
    const raw = loadConfig(configApi).providers?.[id];
    return raw != null && typeof raw === "object" && !Array.isArray(raw) ? (raw as SoundProviderSettings) : undefined;
}

interface ConfigurableProvider {
    readonly id: string;
    readonly label: string;
    isConfigured(settings: SoundProviderSettings | undefined): boolean;
}

/** AudioGenConfig 中所有「默认提供商 id」配置键（全部为 string | undefined） */
type DefaultProviderKey = keyof Pick<
    AudioGenConfig,
    "defaultProvider" | "defaultMusicProvider" | "defaultSpeechProvider"
>;

type ProviderRoleLabel = "声效" | "音乐" | "语音";

/**
 * 统一默认/随机提供商选型（声效、音乐与语音共用）：
 * - 显式配置了 defaultId（非空）时必须命中已注册且已配置密钥的提供商，
 *   否则直接抛出明确错误引导前往设置页修正（绝不静默随机换别家付费渠道）；
 * - 留空时在已配置的同族提供商中随机选择；无可用 provider 返回 undefined。
 */
function pickConfiguredProvider<T extends ConfigurableProvider>(
    configApi: AudioGenConfigReader,
    list: readonly T[],
    defaultKey: DefaultProviderKey,
    roleLabel: ProviderRoleLabel,
): T | undefined {
    // 单次读配置：isConfigured 直接吃 providers 切片（与 getProviderSettings 同
    // 样的对象判定），避免每个 provider 各自再触发一次配置读取
    const config = loadConfig(configApi);
    const providers = config.providers ?? {};
    const sliceOf = (id: string): SoundProviderSettings | undefined => {
        const raw = providers[id];
        return raw != null && typeof raw === "object" && !Array.isArray(raw) ? (raw as SoundProviderSettings) : undefined;
    };
    const rawDefault = config[defaultKey];
    const defaultId = typeof rawDefault === "string" ? rawDefault.trim() : "";
    if (defaultId) {
        const registered = list.find((p) => p.id === defaultId);
        if (!registered) {
            const available = list.map((p) => p.id).join(" / ");
            throw new Error(
                `配置的默认${roleLabel}提供商（${defaultId}）未注册或不可用于${roleLabel}生成（可用：${available}）。请前往「扩展管理 → 声音生成 → 设置」修正默认${roleLabel}提供商或改回「随机选择」。`,
            );
        }
        if (!registered.isConfigured(sliceOf(registered.id))) {
            throw new Error(
                `配置的默认${roleLabel}提供商 ${registered.label}（${registered.id}）未配置 API 密钥。请前往「扩展管理 → 声音生成 → 设置」填写其 API 密钥，或将默认${roleLabel}提供商改回「随机选择」。`,
            );
        }
        return registered;
    }
    const configured = list.filter((p) => p.isConfigured(sliceOf(p.id)));
    if (configured.length === 0) return undefined;
    return configured[Math.floor(Math.random() * configured.length)];
}

/** 选择默认声效提供商（generate_sound 未显式指定 provider 时调用）。 */
export function pickProvider(configApi: AudioGenConfigReader): SoundProvider | undefined {
    return pickConfiguredProvider(configApi, getSoundProviders(), "defaultProvider", "声效");
}

/** 选择默认音乐提供商（generate_music 未显式指定 provider 时调用）。 */
export function pickMusicProvider(configApi: AudioGenConfigReader): MusicTaskProvider | undefined {
    return pickConfiguredProvider(configApi, getMusicTaskProviders(), "defaultMusicProvider", "音乐");
}

/** 选择默认语音提供商（generate_speech 未显式指定 provider 时调用）。 */
export function pickSpeechProvider(configApi: AudioGenConfigReader): SpeechProvider | undefined {
    return pickConfiguredProvider(configApi, getSpeechProviders(), "defaultSpeechProvider", "语音");
}

// ============================================================
// 工具参数 schema（generate_sound 同步声效 + generate_music 异步音乐 + generate_speech 同步语音）
// ============================================================

/**
 * 字符串枚举 schema。与 pi-ai 的 StringEnum 等价，但绑定本项目顶层 typebox，
 * 避免推断类型引用其他包嵌套副本（typebox）导致声明 emit 不可移植（TS2883）
 * ——同 image-gen types.ts 的处理。
 */
function StringEnum<T extends readonly string[]>(values: T, options?: { description?: string }) {
    return Type.Unsafe<T[number]>({
        type: "string",
        enum: values,
        ...(options?.description && { description: options.description }),
    });
}

/** generate_sound 的 provider 参数描述：仅从同步声效注册表动态派生（不烘焙配置状态）。 */
export function buildSoundProviderParamDescription(): string {
    const lines = [
        "同步声效提供商 ID。未指定时使用配置的默认声效提供商（defaultProvider，失效或未配置密钥时直接报错），留空则从已配置的声效提供商中随机选择。",
    ];
    for (const provider of getSoundProviders()) {
        lines.push(`  ${provider.id}（${provider.label}）：${provider.description}`);
    }
    return lines.join("\n");
}

/** generate_music 的 provider 参数描述：仅从异步音乐注册表动态派生（不烘焙配置状态）。 */
export function buildMusicProviderParamDescription(): string {
    const lines = [
        "异步音乐提供商 ID。未指定时使用配置的默认音乐提供商（defaultMusicProvider，失效或未配置密钥时直接报错），留空则从已配置的音乐提供商中随机选择。",
    ];
    for (const provider of getMusicTaskProviders()) {
        lines.push(`  ${provider.id}（${provider.label}）：${provider.description}`);
    }
    return lines.join("\n");
}

/** generate_sound 参数 schema：仅保留同步音效与人声台词所需参数（ElevenLabs / StepAudio）。 */
export function buildSoundToolParams() {
    return Type.Object({
        prompt: Type.Optional(
            Type.String({
                description:
                    "声音描述（提示词）。描述想要的音效、环境音、人声台词或简短背景音，越具体越好。StepAudio 提供商可用 [方括号] 标记音效/BGM 描述、（圆括号）描述说话语气；台词类内容总长上限约 1000 字符，超长会被拒绝。使用 scripts 结构化台词（StepAudio 多角色场景）时可省略。",
            }),
        ),
        provider: Type.Optional(
            StringEnum(getSoundProviders().map((p) => p.id), {
                description: buildSoundProviderParamDescription(),
            }),
        ),
        durationSeconds: Type.Optional(
            Type.Number({
                description: "仅 ElevenLabs：音效时长（秒），0.5-30；不传由模型根据描述自动决定。",
                minimum: 0.5,
                maximum: 30,
            }),
        ),
        promptInfluence: Type.Optional(
            Type.Number({
                description: "仅 ElevenLabs：提示词影响度（0-1），越高越贴合描述但变化越少。默认 0.3。",
                minimum: 0,
                maximum: 1,
            }),
        ),
        loop: Type.Optional(
            Type.Boolean({
                description: "仅 ElevenLabs：生成可无缝循环的音效（适合背景氛围音）。",
            }),
        ),
        instruction: Type.Optional(
            Type.String({
                description: "仅 StepAudio：全局自然语言指导（环境、BGM 与情绪基调），最多 500 字符。",
                maxLength: 500,
            }),
        ),
        roles: Type.Optional(
            Type.Array(
                Type.Object({
                    name: Type.Optional(
                        Type.String({ description: "角色或音色名称（如「主唱」）；scripts 条目的 speaker 引用该名" }),
                    ),
                    description: Type.Optional(
                        Type.String({ description: "角色或音色描述（如「二十多岁的青年男性，嗓音略带沙哑」）；与 name 必须同时填写" }),
                    ),
                }),
                {
                    description:
                        "仅 StepAudio：多角色音色设定；所有 name 与 description 合计最多 500 字符。配合 scripts 的 speaker 字段组织多角色对白。",
                },
            ),
        ),
        scripts: Type.Optional(
            Type.Array(
                Type.Object({
                    speaker: Type.Optional(
                        Type.String({ description: "台词对应的 roles[].name；纯音效或 BGM 描述不传" }),
                    ),
                    text: Type.String({
                        description: "台词、音效或 BGM 描述；台词用（）描述语气，音效/BGM 用[]包裹。全部条目合计最多 1000 字符",
                    }),
                }),
                {
                    description:
                        "仅 StepAudio：结构化台词/音效序列（时间顺序排列）；提供时替代 prompt 作为生成内容，适合多角色对白与音效交织的场景。",
                },
            ),
        ),
        pronunciationMap: Type.Optional(
            Type.Array(Type.String(), {
                description:
                    "仅 StepAudio：发音替换规则，每条「文字/发音」格式，中文声调用数字 1-5 表示（如 \"绯闻/fei1闻\"、\"扁舟/偏舟\"）；仅在明确需要纠正特定文字读音（如多音字）时使用。",
            }),
        ),
        speed: Type.Optional(
            Type.Number({
                description: "仅 StepAudio：语速（0.5-2），1 为正常。",
                minimum: 0.5,
                maximum: 2,
            }),
        ),
        volume: Type.Optional(
            Type.Number({
                description: "仅 StepAudio：音量（0.1-2.0），1 为正常。",
                minimum: 0.1,
                maximum: 2,
            }),
        ),
    });
}

export type SoundToolParams = Static<ReturnType<typeof buildSoundToolParams>>;

/** generate_music 参数 schema：仅保留异步音乐生成所需参数（StepMusic 等）。 */
export function buildMusicToolParams() {
    return Type.Object({
        prompt: Type.String({
            description:
                "音乐风格描述（caption，必填），支持中英文，建议覆盖六个维度：①曲风（如国风民谣、lo-fi、R&B、city pop——不要只写“流行”这种泛词）；②人声（男声/女声、年龄感、气声/顿音/颤音、克制或敞开）；③律动（缓慢/中速/轻快，可写 BPM）；④音色质感（温暖/朦胧/颗粒感/开阔）；⑤情绪（怀旧、惆怅、振奋等，也可以写“不要什么”，如“不要宏大史诗编曲”）；⑥调式（如 E 小调、D 大调）。描述越具体越可控；调风格时建议分轮只改一两个变量，便于比较版本。",
        }),
        provider: Type.Optional(
            StringEnum(getMusicTaskProviders().map((p) => p.id), {
                description: buildMusicProviderParamDescription(),
            }),
        ),
        lyrics: Type.Optional(
            Type.String({
                description:
                    "歌词。段落结构标签独占一行，常用：[Intro]/[Verse 1]/[Pre-Chorus]/[Chorus 1]/[Bridge]/[Hook]/[Break]/[Drop]/[Ad-lib]/[Outro]；[Instrumental] 表示段落间的局部器乐段。注意：①[Instrumental] 只是局部器乐，不能代替顶层的 instrumental=true；②不传 lyrics 时由服务端自动写词（自定歌词质量不可控，有打磨好的歌词务必传入）；③与 instrumental 互斥（同传会被拒绝）。",
            }),
        ),
        instrumental: Type.Optional(
            Type.Boolean({
                description: "生成纯器乐（无人声）背景音乐；与 lyrics 互斥（同传会被拒绝）。",
            }),
        ),
        temperature: Type.Optional(
            Type.Number({
                description:
                    "采样温度，官方默认 0.85。低（如 0.1-0.7）= 更贴 prompt、风格漂移小；高 = 更自由。不支持 0（会被本地拒绝）。",
                minimum: 0.05,
                maximum: 2,
            }),
        ),
        topP: Type.Optional(
            Type.Number({ description: "nucleus 采样上限，官方默认 0.92。", minimum: 0, maximum: 1 }),
        ),
        topK: Type.Optional(
            Type.Integer({ description: "top-k 采样，官方默认 80。", minimum: 1 }),
        ),
        repetitionPenalty: Type.Optional(
            Type.Number({
                description: "重复惩罚，官方默认 1.08。调低可让段落重复更守规矩，调高鼓励变化。",
                minimum: 1,
                maximum: 2,
            }),
        ),
        maxTokens: Type.Optional(
            Type.Integer({
                description: "生成 token 上限，官方默认 16000（约对应 1-3 分钟歌曲）。调大可期望更长的歌。",
                minimum: 1000,
            }),
        ),
        lyricsRewrite: Type.Optional(
            Type.Boolean({
                description: "是否让服务端改写传入歌词，官方默认 false。有精心打磨的歌词时保持缺省/false。",
            }),
        ),
        disableCaptionRewrite: Type.Optional(
            Type.Boolean({
                description:
                    "跳过服务端把 caption 改写为英文 style prompt（默认会改写）。中文 caption 里的细腻语感（如“少年感”“夜谈质地”）想原样生效时传 true；与 lyricsRewrite=true 互斥。",
            }),
        ),
        referenceAudioPath: Type.Optional(
            Type.String({
                description:
                    "参考音频文件路径（wav/flac/opus/mp3，磁盘直读）。配合 referenceTask 使用：music_cover 跟参考歌曲旋律翻唱，vocal_to_music 保留干声音色配乐（旋律跟干声）。两任务 lyrics 必填。",
            }),
        ),
        referenceTask: Type.Optional(
            StringEnum(["music_cover", "vocal_to_music"], {
                description:
                    "参考任务类型，与 referenceAudioPath 成对提供。music_cover = 跟参考歌曲旋律翻唱（caption 控制风格/音色/编曲）；vocal_to_music = 干声配乐（保留输入音色，旋律跟干声；干声演唱内容需是歌词的子集或全集）。",
            }),
        ),
    });
}

export type MusicToolParams = Static<ReturnType<typeof buildMusicToolParams>>;

/** generate_speech 的 provider 参数描述：仅从同步语音合成注册表动态派生（不烘焙配置状态）。 */
export function buildSpeechProviderParamDescription(): string {
    const lines = [
        "同步语音提供商 ID。未指定时使用配置的默认语音提供商（defaultSpeechProvider，失效或未配置密钥时直接报错），留空则从已配置的语音提供商中随机选择。",
    ];
    for (const provider of getSpeechProviders()) {
        lines.push(`  ${provider.id}（${provider.label}）：${provider.description}`);
    }
    return lines.join("\n");
}

/** generate_speech 参数 schema：仅保留同步文字转语音（TTS）所需参数。 */
export function buildSpeechToolParams() {
    return Type.Object({
        text: Type.String({
            description:
                "要合成为语音的文本内容。Fish Audio 支持在文本中内联 [laughter]、[whispering] 等方括号语气提示，S3 Pro 另支持 <whisper>...</whisper> 局部作用域标签。",
        }),
        provider: Type.Optional(
            StringEnum(getSpeechProviders().map((p) => p.id), {
                description: buildSpeechProviderParamDescription(),
            }),
        ),
        voice: Type.Optional(
            Type.String({
                description:
                    "音色 ID。Fish Audio 对应模型/音色的 reference_id（32 位 ID）；不传时使用设置页配置的默认音色，若也未配置则使用服务端默认音色。Deepgram 使用 Flux voice model（例如 flux-lijuan-zh）。",
            }),
        ),
        speed: Type.Optional(
            Type.Number({
                description: "仅 Fish Audio：语速倍率（0.5-2.0），1.0 为正常语速。",
                minimum: 0.5,
                maximum: 2,
            }),
        ),
        volumeDb: Type.Optional(
            Type.Number({
                description: "仅 Fish Audio：音量偏移（分贝 dB，-20 到 20），0 为默认音量。",
                minimum: -20,
                maximum: 20,
            }),
        ),
        temperature: Type.Optional(
            Type.Number({
                description:
                    "仅 Fish Audio：采样温度（0-1，官方默认 0.7），越高表现力越强、越低越稳定（s3-pro 可能由服务端自动托管）。",
                minimum: 0,
                maximum: 1,
            }),
        ),
        topP: Type.Optional(
            Type.Number({
                description: "仅 Fish Audio：nucleus 采样上限（0-1，官方默认 0.7）。",
                minimum: 0,
                maximum: 1,
            }),
        ),
    });
}

export type SpeechToolParams = Static<ReturnType<typeof buildSpeechToolParams>>;
