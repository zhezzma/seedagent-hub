import type { ExtensionHostDomain } from "@seedagent/sdk";

/**
 * 声音生成 provider 契约（预留接口）。
 *
 * 每家提供商的 REST API 各不相同（端点、认证头、请求体形状），本文件定义
 * provider 无关的统一面：扩展配置的 providers.<id> 切片原样传入，各适配器
 * 自行解析缺省值并完成自家 API 的请求组装。
 *
 * 新增一家提供商的步骤：
 *   1. 同步声效/人声：新建 providers/<id>.ts 实现 SoundProvider，在 providers/index.ts 的 REGISTRY 登记；
 *   2. 异步音乐：新建 providers/<id>.ts 实现 MusicTaskProvider，在 MUSIC_TASK_REGISTRY 登记；
 *   3. 同步语音合成（TTS）：新建 providers/<id>.ts 实现 SpeechProvider，在 SPEECH_REGISTRY 登记；
 *   4. settings-routes.ts / ui-src/SettingsPanel.vue 为其加一个 Tab（见 tunnel 同款）。
 * 工具（generate_sound / generate_music / generate_speech）与配置读取层零改动——provider 参数枚举、
 * 工具描述、默认提供商候选都从注册表动态派生。
 */

/**
 * 工具层 → provider 的通用生成请求。
 * 字段与具体 provider 的对应关系（LLM 可见面，写在工具参数描述里）：
 *   - prompt：           全部 provider 消费的主提示词（StepAudio 提供 scripts 时可省略；
 *                        StepMusic 下作为风格描述 caption 消费）；
 *   - durationSeconds / promptInfluence / loop：ElevenLabs 消费；
 *   - instruction / speed / volume / roles / scripts / pronunciationMap：StepAudio 消费；
 *   - lyrics / instrumental：StepMusic 消费（互斥，见字段注释）。
 */
export interface SoundGenerationRequest {
    /** 声音描述（主提示词）；StepAudio 使用 scripts 结构化台词时可省略；StepMusic 下作为风格描述（caption） */
    prompt: string;
    /** 全局自然语言指导（环境/情绪基调，≤500 字符）——StepAudio 消费 */
    instruction?: string;
    /** 音效时长（秒，0.5-30）——ElevenLabs 消费；缺省由上游按描述自行决定 */
    durationSeconds?: number;
    /** 提示词影响度（0-1，越高越贴合描述）——ElevenLabs 消费 */
    promptInfluence?: number;
    /** 是否生成可无缝循环的音效（v2/v3 均支持）——ElevenLabs 消费 */
    loop?: boolean;
    /** 语速（0.5-2）——StepAudio 消费 */
    speed?: number;
    /** 音量（0.1-2.0）——StepAudio 消费 */
    volume?: number;
    /** 多角色音色设定（name 与 description 同填，合计 ≤500 字符）——StepAudio 消费 */
    roles?: SoundRole[];
    /** 结构化台词/音效序列（speaker 引用 roles[].name；合计 ≤1000 字符）——StepAudio 消费 */
    scripts?: SoundScript[];
    /** 发音替换规则（如 {tone: ["绯闻/fei1闻"]}，声调 1-5 数字）——StepAudio 消费 */
    pronunciationMap?: { tone: string[] };
    /** 歌词——StepMusic 消费；段落标签 [Intro]/[Verse]/[Chorus] 等独占一行；缺省由上游自动写词；与 instrumental 互斥 */
    lyrics?: string;
    /** 纯器乐（无人声）——StepMusic 消费；与 lyrics 互斥（同传上游 400） */
    instrumental?: boolean;
    // ── 以下均为 StepMusic 消费的生成控制参数（官方默认生效，缺省不携带）──
    /** 采样温度（官方默认 0.85；低 = 更贴 prompt、风格漂移小；官方暂不支持 0） */
    temperature?: number;
    /** nucleus 采样上限（官方默认 0.92） */
    topP?: number;
    /** top-k 采样（官方默认 80） */
    topK?: number;
    /** 重复惩罚（官方默认 1.08） */
    repetitionPenalty?: number;
    /** 生成 token 上限（官方默认 16000；时长随之粗粒度增减） */
    maxTokens?: number;
    /** 服务端改写传入歌词（官方默认 false） */
    lyricsRewrite?: boolean;
    /** 跳过 caption 自动改写为英文 style prompt（官方默认 false）——中文 caption 的细腻语感
     *  （如“少年感”“夜谈质地”）想原样生效时打开；与 lyricsRewrite=true 互斥（官方约束） */
    disableCaptionRewrite?: boolean;
    /** 参考音频文件路径（wav/flac/opus/mp3，磁盘直读）——StepMusic 消费：
     *  music_cover = 跟随参考歌曲旋律翻唱；vocal_to_music = 干声配乐（保留输入音色，旋律跟干声） */
    referenceAudioPath?: string;
    /** 参考任务类型，与 referenceAudioPath 成对提供（缺一报错） */
    referenceTask?: "music_cover" | "vocal_to_music";
}

/** StepAudio roles[] 条目：自定义角色与音色描述（name 与 description 需同填） */
export interface SoundRole {
    /** 角色或音色名称，如「主唱」；scripts 条目的 speaker 引用该名 */
    name?: string;
    /** 角色或音色描述，如「二十多岁的青年男性，嗓音略带沙哑」 */
    description?: string;
}

/** StepAudio scripts[] 条目：台词、音效或 BGM 描述（合计 ≤1000 字符） */
export interface SoundScript {
    /** 台词对应的 roles[].name；纯音效或 BGM 描述不传 */
    speaker?: string;
    /** 台词、音效或 BGM 描述（台词用（）描述语气，音效用[]包裹） */
    text: string;
}

/** 扩展配置 providers.<id> 切片的原始形状；provider 专属字段由各适配器自行解析 */
export interface SoundProviderSettings {
    /** API 基础地址（留空回退各 provider 的 defaultBaseUrl） */
    baseUrl?: string;
    /** API 密钥 */
    apiKey?: string;
    [key: string]: unknown;
}

/** 生成结果：音频字节 + 容器格式标识（存盘扩展名与 HTTP mime 用） */
export interface SoundGenerationResult {
    /** 音频容器扩展名（不含点，如 mp3 / wav；已通过白名单校验） */
    ext: string;
    /** MIME（audio/mpeg 等） */
    mimeType: string;
    /** 音频字节 */
    data: Buffer;
}

/** 声音生成 provider 契约（统一注册面，见文件头「新增提供商」说明） */
export interface SoundProvider {
    /** provider id：扩展配置 providers.<id> 的键 + 工具 provider 参数的取值 */
    readonly id: string;
    /** 展示名（设置表单 Tab 标题 + 工具描述） */
    readonly label: string;
    /** 默认 baseUrl：表单预填 + 配置留空回退 */
    readonly defaultBaseUrl: string;
    /** 能力描述（工具描述里展示给 LLM，引导按需选择 provider） */
    readonly description: string;
    /** 配置是否可用（通常 = apiKey 已填）；决定该 provider 能否被工具选中 */
    isConfigured(settings: SoundProviderSettings | undefined): boolean;
    /**
     * 执行生成。错误一律 reject 且 message 面向用户可读（HTTP 状态 + 上游
     * 错误正文摘录），由工具层直接抛给 LLM 纠正。
     * 注：StepMusic 走异步后台任务（见 music-task.ts），不实现本接口。
     */
    generate(
        request: SoundGenerationRequest,
        settings: SoundProviderSettings | undefined,
        signal?: AbortSignal,
    ): Promise<SoundGenerationResult>;
}

// ============================================================
// 异步音乐生成 provider 契约（分钟级后台任务面）
// ============================================================

/** 音乐任务查询结果（判别联合，各异步音乐 provider 归一化到同一形状）：
 *  进行中 / 成功（音频字节）/ 失败（业务终态）。轮询方（music-task.ts 的
 *  durable 任务）只认本形状，不感知各家上游 API。 */
export type MusicTaskQueryResult =
    | { status: "PENDING" | "RUNNING" }
    | { status: "SUCCESS"; data: Buffer; ext: string; mimeType: string }
    | { status: "FAILED"; stage?: string; message: string };

/** 异步音乐生成 provider 契约：提交即返回（上游任务 id），分钟级生成由
 *  music-task.ts 的 durable 轮询任务驱动到终态。
 *  与 SoundProvider（同步生成）并列而非合一：音乐生成天然异步，同步 HTTP 面
 *  不适用。新增提供商（如 DoubaoMusic）：新建 providers/<id>.ts 实现本接口 +
 *  在 providers/index.ts 的 MUSIC_TASK_REGISTRY 登记一行——轮询任务、状态条
 *  （ext.music_state）、stop 路由、回执气泡全部零改动。 */
export interface MusicTaskProvider {
    /** provider id：扩展配置 providers.<id> 的键 + 工具 provider 参数的取值 */
    readonly id: string;
    /** 展示名（工具描述；状态条 provider 徽标用 id） */
    readonly label: string;
    /** 能力描述（工具描述里展示给 LLM，引导按需选择 provider） */
    readonly description: string;
    /** 配置是否可用（= apiKey 已填）；决定该 provider 能否被 generate_music 选中
     *  ——同 SoundProvider.isConfigured */
    isConfigured(settings: SoundProviderSettings | undefined): boolean;
    /** 提交生成任务：本地预校验（中文错误）+ 上游错误中文化；返回上游任务 id
     *  （轮询锚 + 排障凭据 + 回执幂等键）。 */
    submit(
        request: SoundGenerationRequest,
        settings: SoundProviderSettings | undefined,
        signal?: AbortSignal,
    ): Promise<{ taskId: string }>;
    /** 查询任务状态（只读，可安全重放——轮询方崩溃后重查无副作用）；
 *      非业务性异常（网络/鉴权/限流）reject 并抛用户可读中文错误。 */
    query(
        settings: SoundProviderSettings | undefined,
        taskId: string,
        signal?: AbortSignal,
    ): Promise<MusicTaskQueryResult>;
}

// ============================================================
// 同步语音合成（TTS）provider 契约
// ============================================================

/**
 * 工具层 → SpeechProvider 的语音合成请求。
 * 通用字段：text / voice / speed（跨提供商语义与取值一致）；
 * 厂商专属字段显式归属，避免单位冲突（如 Fish 音量用 dB，不与倍率制混用）。
 */
export interface SpeechRequest {
    /** 待合成为语音的文本（必填；内联语气标签由各家模型按文本内容解释） */
    text: string;
    /** 音色 ID（可选；Fish Audio 对应 reference_id，缺省回退 provider 默认音色或服务端默认） */
    voice?: string;
    /** 语速倍率（0.5-2.0，1.0 为正常语速） */
    speed?: number;
    // ── Fish Audio 专属控制参数（缺省不携带）──
    /** 音量偏移（分贝 dB，-20 到 20，0 为默认）——Fish Audio 消费 */
    volumeDb?: number;
    /** 采样温度（0-1，官方默认 0.7）——Fish Audio 消费 */
    temperature?: number;
    /** nucleus 采样上限（0-1，官方默认 0.7）——Fish Audio 消费 */
    topP?: number;
}

/** 同步语音合成（TTS）provider 契约（与 SoundProvider / MusicTaskProvider 并列） */
export interface SpeechProvider {
    /** provider id：扩展配置 providers.<id> 的键 + generate_speech 的 provider 取值 */
    readonly id: string;
    /** 展示名（设置表单 Tab 标题 + 工具描述） */
    readonly label: string;
    /** 默认 baseUrl：表单预填 + 配置留空回退 */
    readonly defaultBaseUrl: string;
    /** 能力描述（工具描述里展示给 LLM，引导按需选择） */
    readonly description: string;
    /** 配置是否可用（通常 = apiKey 已填）；决定该 provider 能否被 generate_speech 选中 */
    isConfigured(settings: SoundProviderSettings | undefined): boolean;
    /** 执行同步 TTS 合成，直接复用 SoundGenerationResult（ext / mimeType / data） */
    generate(
        request: SpeechRequest,
        settings: SoundProviderSettings | undefined,
        signal?: AbortSignal,
        createWebSocket?: ExtensionHostDomain["createWebSocket"],
    ): Promise<SoundGenerationResult>;
}
