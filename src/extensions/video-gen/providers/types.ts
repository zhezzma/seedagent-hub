/**
 * video-gen 渠道契约（预留接口）。
 *
 * 每家视频生成渠道的 REST API 各不相同（端点、认证头、请求体形状、模型档位），
 * 本文件定义渠道无关的统一面：扩展配置的 providers.<id> 切片原样传入，各适配器
 * 自行解析缺省值并完成自家 API 的请求组装与业务校验。
 *
 * 新增渠道三步：
 *   1. 新建 providers/<id>.ts：导出渠道常量（baseUrl / 模型 / 档位 / 素材规格）与
 *      VideoTaskProvider 实现；
 *   2. 在 providers/index.ts 的 REGISTRY 登记一行；
 *   3. settings-routes.ts / ui-src/SettingsPanel.vue 为其加一个 Tab，并加该渠道切片的校验与合并写
 *      （表单是手写声明的，见 audio-gen 同款）。
 * 工具（generate_video）、后台轮询任务与配置读取层零改动——provider 参数枚举、
 * 工具描述、模型/分辨率/比例枚举并集、默认渠道候选都从注册表动态派生。
 */

/** 扩展配置 providers.<id> 切片的原始形状；渠道专属字段由各适配器自行解析 */
export interface VideoProviderSettings {
    /** API 基础地址（留空回退各渠道的默认 baseUrl） */
    baseUrl?: string;
    /** API 密钥 */
    apiKey?: string;
    [key: string]: unknown;
}

/** 素材类别（resolveMaterial 的校验维度：扩展名白名单 + 单文件上限） */
export type MaterialKind = "image" | "video" | "audio";

/** 素材白名单与单文件上限（渠道各自声明，resolveMaterial 按调用方传入的 limits 校验）。
 *  未声明的类别 = 该渠道不支持此类素材：工具描述写「不支持」，resolveMaterial 直接拒绝。 */
export type MaterialLimits = Partial<Record<MaterialKind, { exts: readonly string[]; maxBytes: number }>>;

/** 本地素材（resolveMaterial 产物）：绝对路径 / 文件名 / 字节数 */
export interface LocalMaterial { absPath: string; filename: string; bytes: number }

/** 按 content 顺序分槽的本地素材（validate 归一后的地址逐个 resolve 得到） */
export interface LocalMaterials {
    firstFrame?: LocalMaterial;
    lastFrame?: LocalMaterial;
    referenceImages: LocalMaterial[];
    referenceVideos: LocalMaterial[];
    referenceAudios: LocalMaterial[];
}

/** generate_video 工具的原始输入（LLM 产出；defineTool 不做运行时 schema 校验，
 *  类型/形状防御全部在各渠道 validate 内完成） */
export interface VideoRequestInput {
    prompt: string;
    model?: string;
    resolution?: string;
    duration?: number;
    ratio?: string;
    firstFrame?: string;
    lastFrame?: string;
    referenceImages?: string[];
    referenceVideos?: string[];
    referenceAudios?: string[];
    /** 提示词扩写模式——渠道专属字段（minimax 消费），照 audio-gen 惯例留在公共形状 */
    promptExpansionMode?: string;
}

/** 校验归一后的请求（渠道 submit / buildCreateBody 的直接输入） */
export interface NormalizedVideoRequest {
    prompt: string;
    model: string;
    resolution: string;
    duration: number;
    mode: "t2v" | "i2v" | "r2v";
    /** t2v = 具体比例（缺省 16:9）；i2v = 恒 undefined（比例由输入图片决定，不发送）；
     *  r2v = 缺省 undefined（上游 adaptive），Lite 必须显式指定具体比例 */
    ratio?: string;
    promptExpansionMode?: string;
    firstFrame?: string;
    lastFrame?: string;
    referenceImages: string[];
    referenceVideos: string[];
    referenceAudios: string[];
    /** 图生视频时 LLM 显式传了 ratio 为 true：工具结果文本据此提示「ratio 已忽略」 */
    ratioIgnored: boolean;
}

/** 查询结果归一形状（video-task 轮询面只消费本类型，不感知各渠道上游 JSON 细节） */
export type VideoQueryResult =
    | { status: "queued" | "running" }
    | { status: "succeeded"; url: string }
    | { status: "failed" | "cancelled"; message: string };

/** 视频生成渠道契约（统一注册面，见文件头「新增渠道三步」说明） */
export interface VideoTaskProvider {
    /** 渠道 id：providers.<id> 的键 + 工具 provider 参数取值 + 任务输入 provider。
     *  须匹配 [a-z0-9]+（进成片文件名 video-<id>-<taskId> 与投递 requestId，不含连字符保证拆分无歧义） */
    readonly id: string;
    /** 展示名（设置表单 Tab 标题 / 报错文案 / 提交文本） */
    readonly label: string;
    /** 能力描述（工具描述里展示给 LLM，引导按需选择渠道：模型差异、比例规则、取消语义等） */
    readonly description: string;
    /** 模型清单（并入工具 model 枚举；未指定 provider 时按 model 反查渠道） */
    readonly models: readonly string[];
    /** 分辨率清单（并入工具 resolution 枚举） */
    readonly resolutions: readonly string[];
    /** 宽高比清单（并入工具 ratio 枚举） */
    readonly ratios: readonly string[];
    /** 各生成参数的渠道说明（拼进对应工具参数描述，渠道无关的公共前缀在公共层拼） */
    readonly paramNotes: { prompt: string; model: string; resolution: string; duration: string; ratio: string };
    /** 素材数量/互斥等渠道规则（拼进工具描述该渠道的素材规格行） */
    readonly materialRules: string;
    /** 素材白名单与单文件上限（resolveMaterial 消费；工具描述据此生成格式说明） */
    readonly materialLimits: MaterialLimits;
    /** 配置是否可用（通常 = apiKey 已填）；决定该渠道能否被工具选中 */
    isConfigured(settings: VideoProviderSettings | undefined): boolean;
    /** 渠道全部业务校验 + 缺省值回落，返回归一请求；不合法抛中文 Error。
     *  对本渠道不消费的渠道专属字段（如 promptExpansionMode）须报错，不得静默忽略 */
    validate(input: VideoRequestInput, settings: VideoProviderSettings | undefined): NormalizedVideoRequest;
    /** 上传素材（方式由渠道决定）+ 创建上游任务，返回上游 taskId；可被 signal 中止。
     *  taskId 约束：须匹配 [A-Za-z0-9_-]+（成片落盘文件名，下载时 video-storage 校验，
     *  不合规按不可重试的保存失败收口）。投递 requestId 与落盘名按「渠道 + taskId」
     *  隔离；stop 路由与状态面仍以裸 taskId 寻址，同一会话内跨渠道撞号时停止只命中
     *  其一（客户端未带 provider） */
    submit(
        request: NormalizedVideoRequest,
        materials: LocalMaterials,
        settings: VideoProviderSettings | undefined,
        signal?: AbortSignal,
    ): Promise<{ taskId: string }>;
    /** 只读查询，可安全重放；非业务异常 reject（轮询方重试） */
    query(settings: VideoProviderSettings | undefined, taskId: string, signal?: AbortSignal): Promise<VideoQueryResult>;
    /** 可选：上游取消。whileStatus = 允许取消的上游状态；request 返回 action（日志用） */
    readonly cancel?: {
        whileStatus: readonly ("queued" | "running")[];
        request(settings: VideoProviderSettings | undefined, taskId: string, signal?: AbortSignal): Promise<string | undefined>;
    };
}
