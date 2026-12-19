/**
 * config.ts — memory 扩展配置读写（application.json → extensions["memory"]）。
 *
 * 字段非法或缺失时逐项回落默认值（fail-open），不阻断会话。
 * memoryModel 约定与 context-compressor/open-code-review 同源：
 * - 空串 "" = 使用当前会话模型（设置表单「使用当前 session 模型」勾选态）
 * - "provider/model" = 使用显式指定的提供商与模型
 */
import { getMemoryContext } from "./ctx.js";

export interface ParsedModelRef {
    provider: string;
    modelId: string;
}

export function parseModelRef(raw: unknown): ParsedModelRef | undefined {
    if (typeof raw !== "string") return undefined;
    const trimmed = raw.trim();
    const slash = trimmed.indexOf("/");
    if (slash <= 0 || slash === trimmed.length - 1) return undefined;
    const provider = trimmed.slice(0, slash).trim();
    const modelId = trimmed.slice(slash + 1).trim();
    if (!provider || !modelId) return undefined;
    return { provider, modelId };
}

export const MEMORY_EXTENSION_ID = "memory";

export type MemoryRecallStrategy = "keyword" | "hybrid" | "embedding";

export interface MemoryEmbeddingConfig {
    enabled: boolean;
    baseUrl: string;
    apiKey: string;
    model: string;
    dimensions: number;
    sendDimensions: boolean;
}

export interface MemoryExtensionConfig {
    /** 总开关：自动捕获对话并调度 L1/L2/L3 沉淀管线（默认 true） */
    enabled: boolean;
    /** 会话启动注入 L3 画像与 L2 场景导航（会话期冻结，保 KV 前缀缓存；默认 true） */
    injectContext: boolean;
    /** 记忆提取/画像模型："provider/model"；空串 = 跟随当前会话模型 */
    memoryModel: string;
    /** 检索策略：keyword（默认纯本地 FTS5 零额外依赖）/ hybrid / embedding */
    recallStrategy: MemoryRecallStrategy;
    /** 每 N 轮对话触发一次 L1 记忆提取（默认 5，范围 1–50） */
    everyNConversations: number;
    /** 空闲自动释放内存时间（分钟，默认 10，范围 1–120） */
    idleEvictMinutes: number;
    /** 可选远程 Embedding 配置（开启后支持向量/混合检索；未配自动回落 keyword） */
    embedding: MemoryEmbeddingConfig;
}

export const DEFAULT_EVERY_N_CONVERSATIONS = 5;
export const MIN_EVERY_N_CONVERSATIONS = 1;
export const MAX_EVERY_N_CONVERSATIONS = 50;

export const DEFAULT_IDLE_EVICT_MINUTES = 10;
export const MIN_IDLE_EVICT_MINUTES = 1;
export const MAX_IDLE_EVICT_MINUTES = 120;

export const DEFAULT_EMBEDDING_DIMENSIONS = 1536;

export const DEFAULT_MEMORY_CONFIG: MemoryExtensionConfig = {
    enabled: true,
    injectContext: true,
    memoryModel: "",
    recallStrategy: "keyword",
    everyNConversations: DEFAULT_EVERY_N_CONVERSATIONS,
    idleEvictMinutes: DEFAULT_IDLE_EVICT_MINUTES,
    embedding: {
        enabled: false,
        baseUrl: "",
        apiKey: "",
        model: "",
        dimensions: DEFAULT_EMBEDDING_DIMENSIONS,
        sendDimensions: true,
    },
};

export type ModelRef = ParsedModelRef;

function coerceString(value: unknown, fallback = ""): string {
    return typeof value === "string" ? value.trim() : fallback;
}

function coerceIntInRange(value: unknown, fallback: number, min: number, max: number): number {
    if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) return fallback;
    if (value < min || value > max) return fallback;
    return value;
}

function coerceStrategy(value: unknown): MemoryRecallStrategy {
    if (value === "keyword" || value === "hybrid" || value === "embedding") return value;
    return DEFAULT_MEMORY_CONFIG.recallStrategy;
}

/** 读取 memory 扩展配置（全字段归一化、fail-open）。 */
export function readMemoryConfig(): MemoryExtensionConfig {
    const raw = getMemoryContext().config.get<Record<string, unknown>>();
    if (!raw || typeof raw !== "object") {
        return {
            ...DEFAULT_MEMORY_CONFIG,
            embedding: { ...DEFAULT_MEMORY_CONFIG.embedding },
        };
    }

    const rawEmb = typeof raw.embedding === "object" && raw.embedding !== null
        ? (raw.embedding as Record<string, unknown>)
        : {};

    const dimensions = coerceIntInRange(rawEmb.dimensions, DEFAULT_EMBEDDING_DIMENSIONS, 64, 8192);
    const embedding: MemoryEmbeddingConfig = {
        enabled: rawEmb.enabled === true,
        baseUrl: coerceString(rawEmb.baseUrl, ""),
        apiKey: coerceString(rawEmb.apiKey, ""),
        model: coerceString(rawEmb.model, ""),
        dimensions,
        sendDimensions: typeof rawEmb.sendDimensions === "boolean" ? rawEmb.sendDimensions : true,
    };

    return {
        enabled: typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_MEMORY_CONFIG.enabled,
        injectContext: typeof raw.injectContext === "boolean" ? raw.injectContext : DEFAULT_MEMORY_CONFIG.injectContext,
        memoryModel: coerceString(raw.memoryModel, ""),
        recallStrategy: coerceStrategy(raw.recallStrategy),
        everyNConversations: coerceIntInRange(
            raw.everyNConversations,
            DEFAULT_EVERY_N_CONVERSATIONS,
            MIN_EVERY_N_CONVERSATIONS,
            MAX_EVERY_N_CONVERSATIONS,
        ),
        idleEvictMinutes: coerceIntInRange(
            raw.idleEvictMinutes,
            DEFAULT_IDLE_EVICT_MINUTES,
            MIN_IDLE_EVICT_MINUTES,
            MAX_IDLE_EVICT_MINUTES,
        ),
        embedding,
    };
}

export interface MemoryConfigPatch {
    enabled?: boolean;
    injectContext?: boolean;
    memoryModel?: string;
    recallStrategy?: MemoryRecallStrategy;
    everyNConversations?: number;
    idleEvictMinutes?: number;
    embedding?: Partial<MemoryEmbeddingConfig>;
}

/** 增量持久化 memory 扩展配置（保留未变更键）。 */
export function updateMemoryConfig(patch: MemoryConfigPatch): void {
    getMemoryContext().config.update((current) => {
        const currentEmb = typeof current.embedding === "object" && current.embedding !== null
            ? (current.embedding as Record<string, unknown>)
            : {};
        const next: Record<string, unknown> = { ...current };

        if (patch.enabled !== undefined) next.enabled = patch.enabled;
        if (patch.injectContext !== undefined) next.injectContext = patch.injectContext;
        if (patch.memoryModel !== undefined) next.memoryModel = patch.memoryModel.trim();
        if (patch.recallStrategy !== undefined) next.recallStrategy = patch.recallStrategy;
        if (patch.everyNConversations !== undefined) next.everyNConversations = patch.everyNConversations;
        if (patch.idleEvictMinutes !== undefined) next.idleEvictMinutes = patch.idleEvictMinutes;
        if (patch.embedding !== undefined) {
            next.embedding = {
                ...currentEmb,
                ...patch.embedding,
            };
        }
        return next;
    });
}

/** 是否具备完整的远程 Embedding 配置（决定是否开启向量检索，否则降级 keyword）。 */
export function hasValidRemoteEmbedding(cfg: MemoryExtensionConfig): boolean {
    return (
        cfg.embedding.enabled &&
        cfg.embedding.baseUrl.length > 0 &&
        cfg.embedding.apiKey.length > 0 &&
        cfg.embedding.model.length > 0 &&
        cfg.embedding.dimensions > 0
    );
}

/** 将 seedagent 配置转换为 TencentDB Agent Memory 的 parseConfig 输入对象。 */
export function buildTdaiRawConfig(cfg: MemoryExtensionConfig): Record<string, unknown> {
    const embeddingReady = hasValidRemoteEmbedding(cfg);
    const effectiveStrategy: MemoryRecallStrategy = embeddingReady ? cfg.recallStrategy : "keyword";

    return {
        storeBackend: "sqlite",
        capture: {
            enabled: cfg.enabled,
            excludeAgents: [],
        },
        extraction: {
            enabled: cfg.enabled,
            enableDedup: true,
        },
        pipeline: {
            everyNConversations: cfg.everyNConversations,
            enableWarmup: true,
        },
        recall: {
            // 固定 true：searchMemories 工具面不随 injectContext 开关联动（injectContext 只控制
            // section("memory") 是否自动注入画像；若绑定 recall.enabled 会连带打残 memory_search）
            enabled: true,
            strategy: effectiveStrategy,
        },
        embedding: embeddingReady
            ? {
                enabled: true,
                provider: "openai",
                baseUrl: cfg.embedding.baseUrl,
                apiKey: cfg.embedding.apiKey,
                model: cfg.embedding.model,
                dimensions: cfg.embedding.dimensions,
                sendDimensions: cfg.embedding.sendDimensions,
            }
            : {
                enabled: false,
                provider: "none",
                dimensions: 0,
            },
        bm25: {
            enabled: true,
            language: "zh",
        },
    };
}
