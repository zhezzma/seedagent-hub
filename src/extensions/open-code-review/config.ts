// src/extensions/open-code-review/config.ts
import type { ExtensionConfigDomain } from "@seedagent/sdk";

let configuredConfig: Pick<ExtensionConfigDomain, "get" | "update"> | undefined;

export function configureOcrConfig(config: Pick<ExtensionConfigDomain, "get" | "update">): void {
    configuredConfig = config;
}

function getSetting(key: string): unknown {
    return configuredConfig?.get<Record<string, unknown>>()?.[key];
}

/**
 * 审查模型默认用当前会话的 ctx.model（零配置开箱即用），可在扩展设置面板显式指定
 * reviewModel（"provider/model" 合串）；其余字段为 ocr CLI 调优参数的持久化
 * （并发数 / 成本上限 / 排除规则 / scan 管线开关），未配置 = 用 ocr 自身默认。
 */
export interface OpenCodeReviewConfig {
    /** 单次审查超时（分钟）。ocr 内部有自己的 budget，这里是工具层兜底。 */
    readonly timeoutMinutes: number;
    /** 显式审查模型（"provider/model"）。缺省 = 跟随当前会话模型。 */
    readonly reviewModel?: string;
    /** 最大并发 subtask 数（--concurrency）。默认 DEFAULT_CONCURRENCY。 */
    readonly concurrency: number;
    /** git 并发子进程数（--max-git-procs）。缺省 = ocr 默认 16。 */
    readonly maxGitProcs?: number;
    /** 单组/单文件 prompt token 上限（--max-tokens）。缺省 = ocr 模板默认。 */
    readonly maxTokens?: number;
    /** 总 token 预算（--max-tokens-budget，input+output）。缺省 = 不限。 */
    readonly maxTokensBudget?: number;
    /** 每子任务工具调用轮数上限（--max-tools）。缺省 = ocr 模板默认。 */
    readonly maxTools?: number;
    /** ocr 并发任务预算（--timeout，分钟，超时产出部分结果）。缺省 = ocr 默认 15。 */
    readonly budgetMinutes?: number;
    /** 排除模式（--exclude，gitignore 风格逗号分隔）。缺省 = 不排除。 */
    readonly exclude?: string;
    /** 审查规则 JSON 文件路径（--rule）。缺省 = ocr 内置规则。 */
    readonly ruleFile?: string;
    /** 保留全部评论不做 LLM 后过滤（--no-filter，仅 review）。 */
    readonly noFilter?: boolean;
    /** scan 批处理策略（--batch）。缺省 = ocr 默认。 */
    readonly batch?: OcrBatchStrategy;
    /** scan 跳过逐文件 PLAN 预处理（--no-plan）。 */
    readonly noPlan?: boolean;
    /** scan 跳过逐批 DEDUP（--no-dedup）。 */
    readonly noDedup?: boolean;
    /** scan 跳过收尾 PROJECT_SUMMARY（--no-summary）。 */
    readonly noSummary?: boolean;
}

export const DEFAULT_TIMEOUT_MINUTES = 15;
/** 单次审查超时上限（分钟）：防误配超大值导致长时间占用与失控 token 消耗。 */
export const MAX_TIMEOUT_MINUTES = 120;

/** 并发 subtask 默认值：保守起步（ocr CLI 默认 8 对个人网关偏激进）。 */
export const DEFAULT_CONCURRENCY = 2;
/** 并发上限：防误配超大值导致失控 LLM 并发与限流雪崩。 */
export const MAX_CONCURRENCY = 32;

const TIMEOUT_KEY = "timeoutMinutes";
const REVIEW_MODEL_KEY = "reviewModel";
const CONCURRENCY_KEY = "concurrency";
const MAX_GIT_PROCS_KEY = "maxGitProcs";
const MAX_TOKENS_KEY = "maxTokens";
const MAX_TOKENS_BUDGET_KEY = "maxTokensBudget";
const MAX_TOOLS_KEY = "maxTools";
const BUDGET_MINUTES_KEY = "budgetMinutes";
const EXCLUDE_KEY = "exclude";
const RULE_FILE_KEY = "ruleFile";
const NO_FILTER_KEY = "noFilter";
const BATCH_KEY = "batch";
const NO_PLAN_KEY = "noPlan";
const NO_DEDUP_KEY = "noDedup";
const NO_SUMMARY_KEY = "noSummary";

/** scan 批处理策略（--batch 的合法取值）。 */
export const BATCH_STRATEGIES = ["none", "by-language", "by-directory"] as const;
export type OcrBatchStrategy = (typeof BATCH_STRATEGIES)[number];
/** scanBatch 表单项的「跟随 ocr 默认」占位值（ChoicePicker 不适合空串选项）。 */
export const BATCH_DEFAULT_VALUE = "default";

function clampTimeout(raw: unknown): number {
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return DEFAULT_TIMEOUT_MINUTES;
    return Math.min(raw, MAX_TIMEOUT_MINUTES);
}

function clampConcurrency(raw: unknown): number {
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return DEFAULT_CONCURRENCY;
    return Math.min(Math.floor(raw), MAX_CONCURRENCY);
}

/** 正整数归一化：非法/非正 → undefined（用 ocr 默认）。0 在 ocr 语义里也是"默认"，归并处理。 */
function normalizePositiveInt(raw: unknown): number | undefined {
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return undefined;
    return Math.floor(raw);
}

/**
 * 归一化 reviewModel：只接受 "provider/model"（斜杠居中）的字符串，其余形态
 * （无斜杠/斜杠在首尾/非字符串）一律视为未配置——防手改配置让工具整体报错，
 * 静默回退会话模型（与 goal 的 judgeModel 同规则）。
 */
function normalizeReviewModel(raw: unknown): string | undefined {
    if (typeof raw !== "string") return undefined;
    const slash = raw.indexOf("/");
    return slash > 0 && slash < raw.length - 1 ? raw : undefined;
}

/** 非空文本归一化（exclude / ruleFile）：trim 后为空 → undefined。 */
function normalizeNonEmptyText(raw: unknown): string | undefined {
    if (typeof raw !== "string") return undefined;
    const trimmed = raw.trim();
    return trimmed === "" ? undefined : trimmed;
}

function normalizeBatch(raw: unknown): OcrBatchStrategy | undefined {
    return typeof raw === "string" && (BATCH_STRATEGIES as readonly string[]).includes(raw)
        ? (raw as OcrBatchStrategy)
        : undefined;
}

/**
 * 读 extensions["open-code-review"] 区块。未配置/字段类型不符 → 回退默认
 * （审查模型默认跟随会话，配置永远可选，不存在"未配置完整"的状态）；
 * application.json 本身的损坏由 ConfigManager 兜底，这里不重复处理。
 */
export function loadConfig(): OpenCodeReviewConfig {
    // 局部可变形状避免对 readonly 字段赋值，返回时即最终配置
    const config: { -readonly [K in keyof OpenCodeReviewConfig]: OpenCodeReviewConfig[K] } = {
        timeoutMinutes: clampTimeout(getSetting(TIMEOUT_KEY)),
        concurrency: clampConcurrency(getSetting(CONCURRENCY_KEY)),
    };
    const reviewModel = normalizeReviewModel(getSetting(REVIEW_MODEL_KEY));
    if (reviewModel) config.reviewModel = reviewModel;
    const maxGitProcs = normalizePositiveInt(getSetting(MAX_GIT_PROCS_KEY));
    if (maxGitProcs) config.maxGitProcs = maxGitProcs;
    const maxTokens = normalizePositiveInt(getSetting(MAX_TOKENS_KEY));
    if (maxTokens) config.maxTokens = maxTokens;
    const maxTokensBudget = normalizePositiveInt(getSetting(MAX_TOKENS_BUDGET_KEY));
    if (maxTokensBudget) config.maxTokensBudget = maxTokensBudget;
    const maxTools = normalizePositiveInt(getSetting(MAX_TOOLS_KEY));
    if (maxTools) config.maxTools = maxTools;
    const budgetMinutes = normalizePositiveInt(getSetting(BUDGET_MINUTES_KEY));
    if (budgetMinutes) config.budgetMinutes = budgetMinutes;
    const exclude = normalizeNonEmptyText(getSetting(EXCLUDE_KEY));
    if (exclude) config.exclude = exclude;
    const ruleFile = normalizeNonEmptyText(getSetting(RULE_FILE_KEY));
    if (ruleFile) config.ruleFile = ruleFile;
    if (getSetting(NO_FILTER_KEY) === true) config.noFilter = true;
    const batch = normalizeBatch(getSetting(BATCH_KEY));
    if (batch) config.batch = batch;
    if (getSetting(NO_PLAN_KEY) === true) config.noPlan = true;
    if (getSetting(NO_DEDUP_KEY) === true) config.noDedup = true;
    if (getSetting(NO_SUMMARY_KEY) === true) config.noSummary = true;
    return config;
}

/** saveConfig 的输入形状：可选字段传 null/undefined/空 = 清除（恢复 ocr 默认）。 */
export interface OpenCodeReviewSaveInput {
    timeoutMinutes?: number;
    reviewModel?: string | null;
    concurrency?: number;
    maxGitProcs?: number | null;
    maxTokens?: number | null;
    maxTokensBudget?: number | null;
    maxTools?: number | null;
    budgetMinutes?: number | null;
    exclude?: string | null;
    ruleFile?: string | null;
    noFilter?: boolean | null;
    batch?: string | null;
    noPlan?: boolean | null;
    noDedup?: boolean | null;
    noSummary?: boolean | null;
}

/**
 * 写配置：与 loadConfig 用同一套归一化（写前即净化，读侧可信任）；
 * 可选字段空值 = 删除键。表单 save 期已做业务校验（模型存在性等），这里不重复。
 */
export function saveConfig(next: OpenCodeReviewSaveInput): void {
    if (!configuredConfig) {
        throw new Error("[open-code-review] config domain not configured");
    }
    configuredConfig.update((current) => {
        const rest = { ...current } as Record<string, unknown>;
        // 固有字段：永远有值
        rest[TIMEOUT_KEY] = clampTimeout(next.timeoutMinutes);
        rest[CONCURRENCY_KEY] = clampConcurrency(next.concurrency);
        // 可选字段：有效值写入，空值清除（不砸掉区块内无关键）
        const setOrClear = (key: string, value: string | number | boolean | undefined): void => {
            if (value === undefined) delete rest[key];
            else rest[key] = value;
        };
        setOrClear(REVIEW_MODEL_KEY, normalizeReviewModel(next.reviewModel));
        setOrClear(MAX_GIT_PROCS_KEY, normalizePositiveInt(next.maxGitProcs));
        setOrClear(MAX_TOKENS_KEY, normalizePositiveInt(next.maxTokens));
        setOrClear(MAX_TOKENS_BUDGET_KEY, normalizePositiveInt(next.maxTokensBudget));
        setOrClear(MAX_TOOLS_KEY, normalizePositiveInt(next.maxTools));
        setOrClear(BUDGET_MINUTES_KEY, normalizePositiveInt(next.budgetMinutes));
        setOrClear(EXCLUDE_KEY, normalizeNonEmptyText(next.exclude));
        setOrClear(RULE_FILE_KEY, normalizeNonEmptyText(next.ruleFile));
        setOrClear(BATCH_KEY, normalizeBatch(next.batch));
        setOrClear(NO_FILTER_KEY, next.noFilter === true ? true : undefined);
        setOrClear(NO_PLAN_KEY, next.noPlan === true ? true : undefined);
        setOrClear(NO_DEDUP_KEY, next.noDedup === true ? true : undefined);
        setOrClear(NO_SUMMARY_KEY, next.noSummary === true ? true : undefined);
        return rest;
    });
}
