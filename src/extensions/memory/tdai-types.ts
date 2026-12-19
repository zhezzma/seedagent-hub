/**
 * tdai-types.ts — @tencentdb-agent-memory/memory-tencentdb 消费面的结构化类型。
 *
 * 上游包按需安装到 <DATA_DIR>/vendor/memory，不进入宿主根 package.json
 * （桌面单文件打包零负担，经 ctx.host.createVendorTsLoader 按需加载）。
 * 此处仅声明本扩展实际调用的最小稳定契约面。
 */

export interface TdaiLogger {
    debug?: (message: string) => void;
    info: (message: string) => void;
    warn: (message: string) => void;
    error: (message: string) => void;
}

export interface TdaiPutObjectOptions {
    contentType?: string;
    metadata?: Record<string, string>;
}

export interface TdaiStorageObject {
    key: string;
    content: Buffer;
    contentType?: string;
    metadata?: Record<string, string>;
    lastModified?: Date;
    size?: number;
}

export interface TdaiListObjectsOptions {
    maxKeys?: number;
    marker?: string;
    recursive?: boolean;
}

export interface TdaiListEntry {
    key: string;
    size: number;
    lastModified: Date;
    isDirectory: boolean;
}

export interface TdaiListResult {
    entries: TdaiListEntry[];
    nextMarker?: string;
    total?: number;
}

export interface TdaiStorageBackend {
    readonly type: "local" | "cos";
    putObject(key: string, content: string | Buffer, opts?: TdaiPutObjectOptions): Promise<void>;
    appendObject(key: string, content: string | Buffer): Promise<void>;
    getObject(key: string): Promise<TdaiStorageObject | null>;
    exists(key: string): Promise<boolean>;
    listObjects(prefix: string, opts?: TdaiListObjectsOptions): Promise<TdaiListResult>;
    deleteObject(key: string): Promise<void>;
    deleteByPrefix(prefix: string): Promise<number>;
}

export interface TdaiStorageAdapter {
    readonly type: "local" | "cos";
    readFile(key: string): Promise<string | null>;
    writeFile(key: string, content: string | Buffer): Promise<void>;
    appendFile(key: string, content: string): Promise<void>;
    exists(key: string): Promise<boolean>;
    unlink(key: string): Promise<void>;
    readdir(prefix: string, suffix?: string): Promise<TdaiListEntry[]>;
    readdirNames(prefix: string, suffix?: string): Promise<string[]>;
}

export interface TdaiLLMRunParams {
    prompt: string;
    systemPrompt?: string;
    taskId: string;
    timeoutMs?: number;
    maxTokens?: number;
    workspaceDir?: string;
    storage?: TdaiStorageAdapter;
    storagePrefix?: string;
    instanceId?: string;
    abortSignal?: AbortSignal;
}

export interface TdaiLLMRunner {
    run(params: TdaiLLMRunParams): Promise<string>;
}

export interface TdaiLLMRunnerCreateOptions {
    modelRef?: string;
    enableTools?: boolean;
}

export interface TdaiLLMRunnerFactory {
    createRunner(opts?: TdaiLLMRunnerCreateOptions): TdaiLLMRunner;
}

export interface TdaiRuntimeContext {
    userId: string;
    sessionId: string;
    sessionKey: string;
    platform: string;
    agentIdentity?: string;
    agentContext?: "primary" | "subagent" | "cron" | "flush";
    workspaceDir: string;
    dataDir: string;
}

export interface TdaiHostAdapter {
    readonly hostType: string;
    getRuntimeContext(): TdaiRuntimeContext;
    getLogger(): TdaiLogger;
    getLLMRunnerFactory(): TdaiLLMRunnerFactory;
    resolveAgentId(): string;
}

export interface TdaiCompletedTurn {
    messages: unknown[];
    sessionKey: string;
    sessionId?: string;
    userText?: string;
    originalUserMessageCount?: number;
    startedAt?: number;
}

export interface TdaiCaptureResult {
    schedulerNotified: boolean;
    l0RecordedCount: number;
    l0VectorsWritten?: number;
}

export interface TdaiRecallResult {
    prependContext?: string;
    appendSystemContext?: string;
    recallStrategy?: string;
    error?: { code?: number; message?: string };
}

export interface TdaiMemorySearchResult {
    text: string;
    total: number;
    strategy: string;
}

export interface TdaiConversationSearchResult {
    text: string;
    total: number;
}

export interface TdaiCoreInstance {
    initialize(): Promise<void>;
    destroy(): Promise<void>;
    handleBeforeRecall(userText: string, sessionKey: string): Promise<TdaiRecallResult>;
    handleTurnCommitted(turn: TdaiCompletedTurn): Promise<TdaiCaptureResult>;
    searchMemories(params: {
        query: string;
        limit?: number;
        type?: string;
        scene?: string;
    }): Promise<TdaiMemorySearchResult>;
    searchConversations(params: {
        query: string;
        limit?: number;
        sessionKey?: string;
    }): Promise<TdaiConversationSearchResult>;
    handleSessionEnd(sessionKey: string): Promise<void>;
}

export interface LoadedTdaiModules {
    TdaiCore: new (opts: {
        hostAdapter: TdaiHostAdapter;
        config: unknown;
        sessionFilter?: unknown;
        instanceId?: string;
        storage?: TdaiStorageAdapter;
    }) => TdaiCoreInstance;
    parseConfig: (raw: Record<string, unknown> | undefined) => unknown;
    StorageAdapter: new (backend: TdaiStorageBackend) => TdaiStorageAdapter;
    SessionFilter: new (excludeAgents: string[]) => unknown;
}
