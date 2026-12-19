/**
 * options-cache.ts — 各 ACP agent 已探测到的会话选项缓存（模型 / 思考深度 / 模式）。
 *
 * 为什么需要落盘缓存：
 * - ACP 协议只有在 `session/new` 应答里才返回模型/思考深度/模式清单（`initialize` 不带）；
 * - 没落盘的话，每次重启服务后设置页下拉框和 `acp_status` 都会重新变成空的，用户和主模型又得盲跑一轮。
 *
 * 写入契约：
 * - 落在 `<DATA_DIR>/extension-data/acp-agents/options-cache.json`；
 * - 原子替换（同目录临时文件 + rename），读/写异常一律静默降级，绝不影响 ACP 主流程；
 * - 仅当新选项至少包含一项模型/思考深度/模式时才覆盖旧缓存（避免未登录或异常空响应抹掉已有清单）。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomicSync } from "../../shared/atomic-write.js";
import { getAcpContext } from "./ctx.js";
import type { AcpOptionChoice, AcpSessionOptions } from "./session-pool.js";

export interface CachedAgentOptions {
    models: AcpOptionChoice[];
    currentModel?: string;
    thoughtLevels: AcpOptionChoice[];
    currentThoughtLevel?: string;
    modes: AcpOptionChoice[];
    currentModeId?: string;
    updatedAt: number;
}

export type OptionsCacheStore = Record<string, CachedAgentOptions>;

/** 选项缓存落盘路径。 */
export function optionsCachePath(): string {
    return join(getAcpContext().paths.dataDir, "options-cache.json");
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const RESERVED_ALIAS_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const isSafeAliasKey = (alias: string): boolean => alias.trim().length > 0 && !RESERVED_ALIAS_KEYS.has(alias);
const emptyStore = (): OptionsCacheStore => Object.create(null) as OptionsCacheStore;

function sanitizeChoices(raw: unknown): AcpOptionChoice[] {
    if (!Array.isArray(raw)) return [];
    const seen = new Set<string>();
    const out: AcpOptionChoice[] = [];
    for (const item of raw) {
        if (!isPlainObject(item) || typeof item.id !== "string" || !item.id.trim()) continue;
        const id = item.id;
        if (seen.has(id)) continue;
        seen.add(id);
        const name = typeof item.name === "string" && item.name.trim() ? item.name : id;
        out.push({ id, name });
    }
    return out;
}

function sanitizeEntry(raw: unknown): CachedAgentOptions | undefined {
    if (!isPlainObject(raw)) return undefined;
    const models = sanitizeChoices(raw.models);
    const thoughtLevels = sanitizeChoices(raw.thoughtLevels);
    const modes = sanitizeChoices(raw.modes);
    if (!models.length && !thoughtLevels.length && !modes.length) return undefined;
    return {
        models,
        ...(typeof raw.currentModel === "string" && raw.currentModel ? { currentModel: raw.currentModel } : {}),
        thoughtLevels,
        ...(typeof raw.currentThoughtLevel === "string" && raw.currentThoughtLevel ? { currentThoughtLevel: raw.currentThoughtLevel } : {}),
        modes,
        ...(typeof raw.currentModeId === "string" && raw.currentModeId ? { currentModeId: raw.currentModeId } : {}),
        updatedAt: typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
    };
}

/** 读取全部缓存条目（文件缺失或损坏返回空对象，绝不抛错）。 */
export function readOptionsCache(filePath: string = optionsCachePath()): OptionsCacheStore {
    const store = emptyStore();
    try {
        if (!existsSync(filePath)) return store;
        const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
        if (!isPlainObject(parsed)) return store;
        for (const [alias, rawEntry] of Object.entries(parsed)) {
            if (!isSafeAliasKey(alias)) continue;
            const entry = sanitizeEntry(rawEntry);
            if (entry) store[alias] = entry;
        }
        return store;
    } catch {
        return store;
    }
}

/** 读取单个 alias 的缓存选项。 */
export function readCachedAgentOptions(alias: string, filePath: string = optionsCachePath()): CachedAgentOptions | undefined {
    if (!isSafeAliasKey(alias)) return undefined;
    const store = readOptionsCache(filePath);
    return Object.hasOwn(store, alias) ? store[alias] : undefined;
}

function sameChoices(a: AcpOptionChoice[], b: AcpOptionChoice[]): boolean {
    return a.length === b.length && a.every((item, idx) => item.id === b[idx].id && item.name === b[idx].name);
}

function sameCachedOptions(a: CachedAgentOptions | undefined, b: CachedAgentOptions): boolean {
    return (
        !!a &&
        a.currentModel === b.currentModel &&
        a.currentThoughtLevel === b.currentThoughtLevel &&
        a.currentModeId === b.currentModeId &&
        sameChoices(a.models, b.models) &&
        sameChoices(a.thoughtLevels, b.thoughtLevels) &&
        sameChoices(a.modes, b.modes)
    );
}

/** 把会话选项写入缓存（三项均为空或 alias 为原型保留键时不覆盖已有缓存；内容与当前缓存一致时跳过写盘）；写盘失败静默忽略。 */
export function writeCachedAgentOptions(
    alias: string,
    options: Pick<AcpSessionOptions, "models" | "currentModel" | "thoughtLevels" | "currentThoughtLevel" | "modes" | "currentModeId">,
    filePath: string = optionsCachePath(),
    now: () => number = () => Date.now(),
): CachedAgentOptions | undefined {
    if (!isSafeAliasKey(alias)) return undefined;
    const models = sanitizeChoices(options.models);
    const thoughtLevels = sanitizeChoices(options.thoughtLevels);
    const modes = sanitizeChoices(options.modes);
    if (!models.length && !thoughtLevels.length && !modes.length) return undefined;
    const entry: CachedAgentOptions = {
        models,
        ...(options.currentModel ? { currentModel: options.currentModel } : {}),
        thoughtLevels,
        ...(options.currentThoughtLevel ? { currentThoughtLevel: options.currentThoughtLevel } : {}),
        modes,
        ...(options.currentModeId ? { currentModeId: options.currentModeId } : {}),
        updatedAt: now(),
    };
    try {
        const current = readOptionsCache(filePath);
        if (sameCachedOptions(current[alias], entry)) return current[alias];
        current[alias] = entry;
        writeFileAtomicSync(filePath, JSON.stringify(current, null, 2));
        return entry;
    } catch {
        return undefined;
    }
}
