/**
 * familiar 扩展共享类型与常量（前后端零 Node 依赖共享）。
 */

export const FAMILIAR_EXTENSION_ID = "familiar";
export const FAMILIAR_ORIGIN_KEY = "familiar";
/** A truthy marker alone cannot establish the hidden companion's identity. */
export function hasFamiliarOrigin(origin: unknown, agentId: string): boolean {
    const marker = origin && typeof origin === "object" ? (origin as Record<string, unknown>)[FAMILIAR_ORIGIN_KEY] : undefined;
    return Boolean(marker && typeof marker === "object"
        && (marker as { mode?: string }).mode === "companion" && (marker as { agentId?: string }).agentId === agentId);
}
export const FAMILIAR_STATE_EVENT = "ext.familiar_state";

export const FAMILIAR_NAME_MAX_CHARS = 32;
export const FAMILIAR_INSTRUCTIONS_MAX_CHARS = 8000;
export const FAMILIAR_CUSTOM_AVATAR_MAX_CHARS = 400_000;
export const FAMILIAR_MAX_ACTIVITIES = 120;
export const FAMILIAR_MAX_STEPS_PER_ACTIVITY = 60;
export const FAMILIAR_MAX_EPISODES = 500;

export const AVATAR_PRESET_IDS = [
    "owl",
    "flame",
    "sprout",
    "bot",
    "stone",
    "cat",
    "star",
    "null",
] as const;

export type AvatarPresetId = (typeof AVATAR_PRESET_IDS)[number];
export type FamiliarAvatarId = AvatarPresetId | "custom";

export interface FamiliarConfig {
    /** 绑定的宿主 Agent ID（空串表示尚未初始化，待引导或默认挑选） */
    boundAgentId: string;
    /** 当前活跃的陪伴精灵隐藏原生会话 ID */
    sessionId: string;
    /** A committed replacement whose previous authorized session still needs retirement. */
    pendingRetirement?: { sessionId: string; agentId: string };
    /** 陪伴精灵显示名称 */
    name: string;
    /** 形象预设 ID 或 custom */
    avatarId: FamiliarAvatarId;
    /** 自定义上传头像 dataURL（仅 avatarId === "custom" 时有效） */
    customAvatar?: string;
    /** 常设行为说明与验收红线（仅陪伴精灵会话生效，不污染该 Agent 普通会话） */
    instructions: string;
    /** 是否启用陪伴精灵独立长期记忆自动捕获与注入（默认 true） */
    memorySyncEnabled: boolean;
    /** 最近配置更新时间（Unix ms） */
    updatedAt: number;
}

export type ActivityStatus = "in_progress" | "needs_attention" | "completed" | "paused";
export type ActivityStepKind = "started" | "progress" | "blocked" | "completed" | "note";

export type ActivityStep = {
    id: string;
    title: string;
    detail?: string;
    kind: ActivityStepKind;
    ts: number;
};

export type ActivityFileRef = {
    path: string;
    label?: string;
    addedAt: number;
};

export type ActivityTaskStatus = "queued" | "in_progress" | "needs_attention" | "completed" | "failed" | "paused";
export type ActivityTaskSource = {
    kind: "session" | "subagent" | "schedule";
    id: string;
    agentId?: string;
    parentSessionId?: string;
};
export type ActivityTaskObservation = {
    /** Host state, not a verdict that the user's task is complete. */
    state: string;
    observedAt: number;
};
export type FamiliarActivityTask = {
    id: string;
    title: string;
    status: ActivityTaskStatus;
    checkpoint?: string;
    nextStep?: string;
    source?: ActivityTaskSource;
    hostObserved?: ActivityTaskObservation;
    createdAt: number;
    updatedAt: number;
};
export type FamiliarActivity = {
    id: string;
    title: string;
    status: ActivityStatus;
    summary: string;
    attentionReason?: string;
    subagentIds?: string[];
    tasks?: FamiliarActivityTask[];
    files?: ActivityFileRef[];
    steps: ActivityStep[];
    createdAt: number;
    updatedAt: number;
    completedAt?: number;
};

export type FamiliarActivitiesState = {
    activities: FamiliarActivity[];
    nextSeq: number;
    rev: number;
};

export interface FamiliarAgentOption {
    id: string;
    name: string;
    avatar?: string;
    description?: string;
    workspaceDir?: string;
}

export interface FamiliarMemorySceneSummary {
    filename: string;
    title: string;
    excerpt: string;
    updatedAt?: string;
    sizeBytes: number;
}

export interface FamiliarEpisode {
    id: string;
    ts: number;
    agentId: string;
    sessionId: string;
    user: string;
    assistant: string;
}

export const FAMILIAR_MEMORY_KINDS = ["preference", "decision", "project", "commitment", "fact"] as const;
export type FamiliarMemoryKind = (typeof FAMILIAR_MEMORY_KINDS)[number];
export interface FamiliarMemoryRecord {
    id: string;
    kind: FamiliarMemoryKind;
    topic: string;
    key: string;
    content: string;
    createdAt: number;
    updatedAt: number;
    source: { kind: "session" | "manual"; ts: number; sessionId?: string; agentId?: string; episodeId?: string };
}

export interface FamiliarMemorySearchHit {
    source: "persona" | "document" | "scene" | "episode" | "record";
    recordId?: string;
    recordKind?: FamiliarMemoryKind;
    label: string;
    snippet: string;
    score: number;
    ts?: number;
}

export interface FamiliarMemoryOverview {
    storageScope: "extension-data";
    hasPersona: boolean;
    personaExcerpt: string;
    personaUpdatedAt?: string;
    sceneCount: number;
    scenes: FamiliarMemorySceneSummary[];
    episodeCount: number;
    recentEpisodes: FamiliarEpisode[];
    recordCount: number;
    records: FamiliarMemoryRecord[];
}

export interface FamiliarFileItem {
    path: string;
    label: string;
    source: "published";
    description: string;
    activityId?: string;
    activityTitle?: string;
    addedAt: number;
}

export interface FamiliarCapabilitiesSummary {
    agentId: string;
    agentName: string;
    workspaceDir: string;
    subagentsEnabled: boolean;

    voiceCallEnabled: boolean;
    skillsCount: number;
    toolsCount: number;
}

export interface FamiliarStatePayload {
    initialized: boolean;
    canSetInitialName?: boolean;
    config: FamiliarConfig;
    sessionExists: boolean;
    boundAgentMissing: boolean;
    agents: FamiliarAgentOption[];
    activities: FamiliarActivity[];
    counts: {
        inProgress: number;
        needsAttention: number;
        completed: number;
        paused: number;
    };
    memory?: FamiliarMemoryOverview;
    capabilities?: FamiliarCapabilitiesSummary;
    rev: number;
    rebound?: boolean;
}
