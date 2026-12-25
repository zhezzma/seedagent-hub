/**
 * runtime.ts — 按 agentId 懒加载与托管 TdaiCore 实例、空闲内存回收与白盒降级读写。
 *
 * 内存与稳定性设计（面向 1.7 GiB 宿主机红线）：
 * 1. 懒加载：仅当 agent 实际触发记忆检索或捕获时初始化该 agent 的 TdaiCore；
 * 2. 空闲自动回收：后台低频扫描，超过 idleEvictMinutes 未使用的 agent 自动 destroy() 释放 SQLite 句柄；
 * 3. epoch 防竞态：reset / purge / shutdown 递增全局与 agent 级 epoch，在飞初始化感知过期后立即自毁并放弃落盘/入册；
 * 4. 会话级前缀冻结：section("memory") 首次渲染后按 (agentId, sessionId) 快照（有界 LRU 256 条），保护 KV 前缀缓存；
 * 5. fail-open 降级：vendor 未安装或引擎初始化失败时，白盒读取/显式记住/本地 Markdown 关键词检索照常工作。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { appendFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getMemoryContext } from "./ctx.js";
import { buildTdaiRawConfig, readMemoryConfig } from "./config.js";
import { loadTdaiModules } from "./installer.js";
import { createSeedMemoryRunnerFactory, type SessionModelRef } from "./llm-runner.js";
import {
    agentMemoryDataDir,
    agentMemoryDir,
    agentPersonaPath,
    agentSceneBlocksDir,
    agentSceneIndexPath,
    resolveSafeSubpath,
} from "./paths.js";
import { SplitLocalStorageBackend } from "./storage-split.js";
import type {
    TdaiCompletedTurn,
    TdaiCoreInstance,
    TdaiHostAdapter,
    TdaiLogger,
    TdaiStorageAdapter,
} from "./tdai-types.js";

const SWEEP_INTERVAL_MS = 60_000;
const PERSONA_MAX_CHARS = 5000;
const SCENE_NAV_MAX_CHARS = 2500;
const FALLBACK_SNIPPET_RADIUS = 140;
/** 冻结 section 快照上限（防长跑 cron / subagent 无限累积）。 */
export const MAX_SECTION_SNAPSHOTS = 256;
/** 并发常驻 TdaiCore 实例上限（上游每实例 SQLite cache 64MB + mmap 128MB，严守 1.7 GiB 宿主机红线）。 */
export const MAX_ACTIVE_CORES = 4;

export interface ManagedAgentCore {
    readonly agentId: string;
    readonly core: TdaiCoreInstance;
    readonly storage: TdaiStorageAdapter;
    lastUsedAt: number;
    activeOps: number;
}

interface RuntimeState {
    cores: Map<string, ManagedAgentCore>;
    inFlightInit: Map<string, Promise<ManagedAgentCore | undefined>>;
    pendingCaptures: Map<string, Promise<void>>;
    rememberWriteChains: Map<string, Promise<void>>;
    sessionModels: Map<string, SessionModelRef>;
    sectionSnapshots: Map<string, string>;
    globalEpoch: number;
    agentEpochs: Map<string, number>;
    sweepTimer?: ReturnType<typeof setInterval>;
}

let runtimeState: RuntimeState | undefined;

function getState(): RuntimeState {
    if (!runtimeState) {
        runtimeState = {
            cores: new Map(),
            inFlightInit: new Map(),
            pendingCaptures: new Map(),
            rememberWriteChains: new Map(),
            sessionModels: new Map(),
            sectionSnapshots: new Map(),
            globalEpoch: 0,
            agentEpochs: new Map(),
        };
    }
    return runtimeState;
}

function getAgentEpoch(state: RuntimeState, agentId: string): number {
    return state.agentEpochs.get(agentId) ?? 0;
}

function bumpAgentEpoch(state: RuntimeState, agentId: string): number {
    const next = getAgentEpoch(state, agentId) + 1;
    state.agentEpochs.set(agentId, next);
    return next;
}

function sessionSnapshotKey(agentId: string, sessionId: string): string {
    if (!agentId || !sessionId) return "";
    return `${agentId}:${sessionId}`;
}

function createTdaiLogger(agentId: string): TdaiLogger {
    const prefix = "[memory][tdai]";
    return {
        debug: () => {},
        info: (msg) => getMemoryContext().log.info(`${prefix} ${msg}`, agentId),
        warn: (msg) => getMemoryContext().log.warn(`${prefix} ${msg}`, agentId),
        error: (msg) => getMemoryContext().log.error(`${prefix} ${msg}`, agentId),
    };
}

function ensureSweepTimer(): void {
    const state = getState();
    if (state.sweepTimer) return;
    state.sweepTimer = setInterval(() => {
        void evictIdleCores();
    }, SWEEP_INTERVAL_MS);
    state.sweepTimer.unref?.();
}

function stopSweepTimerIfEmpty(): void {
    const state = getState();
    if (state.cores.size === 0 && state.sweepTimer) {
        clearInterval(state.sweepTimer);
        state.sweepTimer = undefined;
    }
}

/** 回收超过 idleEvictMinutes 未使用的 agent TdaiCore 实例，释放内存与 SQLite 句柄（跳过在飞操作）。 */
export async function evictIdleCores(nowMs = Date.now()): Promise<number> {
    const state = getState();
    const ttlMs = readMemoryConfig().idleEvictMinutes * 60_000;
    let evicted = 0;

    for (const [agentId, entry] of [...state.cores.entries()]) {
        if (entry.activeOps > 0) continue;
        if (nowMs - entry.lastUsedAt < ttlMs) continue;
        state.cores.delete(agentId);
        evicted += 1;
        try {
            await entry.core.destroy();
            getMemoryContext().log.info(`[memory] 空闲回收 agent=${agentId} 的 TdaiCore 实例`);
        } catch (error) {
            getMemoryContext().log.warn(`[memory] 回收 agent=${agentId} TdaiCore 失败: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    stopSweepTimerIfEmpty();
    return evicted;
}

/** 活跃实例达 MAX_ACTIVE_CORES 上限时，淘汰最久未用且无在飞操作的实例，防止多 agent 并发撑爆 RSS。 */
async function evictOverflowCores(state: RuntimeState, excludeAgentId: string): Promise<void> {
    while (state.cores.size >= MAX_ACTIVE_CORES) {
        let victim: ManagedAgentCore | undefined;
        for (const entry of state.cores.values()) {
            if (entry.agentId === excludeAgentId || entry.activeOps > 0) continue;
            if (!victim || entry.lastUsedAt < victim.lastUsedAt) {
                victim = entry;
            }
        }
        if (!victim) return;
        state.cores.delete(victim.agentId);
        try {
            await victim.core.destroy();
            getMemoryContext().log.info(`[memory] 达到实例上限（${MAX_ACTIVE_CORES}），淘汰最久未用 agent=${victim.agentId} 的 TdaiCore 实例`);
        } catch (error) {
            getMemoryContext().log.warn(`[memory] 淘汰 agent=${victim.agentId} TdaiCore 失败: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
}

/** 在活跃操作计数保护下执行 TdaiCore 方法（避免空闲回收或 LRU 淘汰打断在飞查询与写库）。 */
export async function withManagedCoreOp<T>(
    managed: ManagedAgentCore,
    fn: (core: TdaiCoreInstance) => Promise<T>,
): Promise<T> {
    managed.activeOps += 1;
    managed.lastUsedAt = Date.now();
    try {
        return await fn(managed.core);
    } finally {
        managed.activeOps = Math.max(0, managed.activeOps - 1);
        managed.lastUsedAt = Date.now();
    }
}

/** 串行追踪某会话的异步捕获任务，供 beforeCompact / sessionTeardown 在刷新前等待落定。 */
export function trackSessionCapture(
    agentId: string,
    sessionId: string,
    work: () => Promise<void>,
): Promise<void> {
    const key = sessionSnapshotKey(agentId, sessionId);
    if (!key) return work();
    const state = getState();
    const prev = state.pendingCaptures.get(key) ?? Promise.resolve();
    const chained = prev
        .catch(() => {})
        .then(work)
        .finally(() => {
            if (state.pendingCaptures.get(key) === chained) {
                state.pendingCaptures.delete(key);
            }
        });
    state.pendingCaptures.set(key, chained);
    return chained;
}

/** 记录某 agent 最近活跃会话所使用的模型（供“跟随当前 session 模型”模式消费）。 */
export function recordAgentSessionModel(agentId: string, ref: SessionModelRef | undefined): void {
    if (!agentId || !ref?.provider || !ref?.modelId) return;
    getState().sessionModels.set(agentId, { provider: ref.provider, modelId: ref.modelId });
}

export function getAgentSessionModel(agentId: string): SessionModelRef | undefined {
    return getState().sessionModels.get(agentId);
}

/** 获取或懒初始化指定 agent 的 TdaiCore（vendor 未装或失败返回 undefined，fail-open）。 */
export async function getOrCreateAgentCore(agentId: string): Promise<ManagedAgentCore | undefined> {
    if (!agentId) return undefined;
    const state = getState();

    const existing = state.cores.get(agentId);
    if (existing) {
        existing.lastUsedAt = Date.now();
        return existing;
    }

    const inflight = state.inFlightInit.get(agentId);
    if (inflight) return inflight;

    const myGlobalEpoch = state.globalEpoch;
    const myAgentEpoch = getAgentEpoch(state, agentId);
    const isStale = () => state.globalEpoch !== myGlobalEpoch || getAgentEpoch(state, agentId) !== myAgentEpoch;

    // 立即执行异步 IIFE 的 finally 需引用自身 promise；用 holder 在同步赋值后回填，
    // 避免 TS2454 自引用初始化器（finally 仅在首个 await 之后才可能执行，此时 holder 已赋值）
    let initPromiseRef: Promise<ManagedAgentCore | undefined> | undefined;
    const initPromise = (async (): Promise<ManagedAgentCore | undefined> => {
        let createdCore: TdaiCoreInstance | undefined;
        try {
            const loaded = await loadTdaiModules();
            if (!loaded || isStale()) return undefined;

            // 先淘汰超限空闲实例，避免新开 SQLite 连接前 RSS 峰值叠加
            await evictOverflowCores(state, agentId);
            if (isStale()) return undefined;

            const whiteboxDir = agentMemoryDir(agentId);
            const machineDir = agentMemoryDataDir(agentId);
            mkdirSync(whiteboxDir, { recursive: true });
            mkdirSync(machineDir, { recursive: true });

            const tdaiLogger = createTdaiLogger(agentId);
            const backend = new SplitLocalStorageBackend({
                whiteboxDir,
                machineDir,
                logger: tdaiLogger,
            });
            const storage = new loaded.StorageAdapter(backend);

            const runnerFactory = createSeedMemoryRunnerFactory({
                getSessionModel: () => getAgentSessionModel(agentId),
            });

            const hostAdapter: TdaiHostAdapter = {
                hostType: "seedagent",
                getRuntimeContext: () => ({
                    userId: "default_user",
                    sessionId: "",
                    sessionKey: "",
                    platform: "seedagent",
                    agentIdentity: agentId,
                    workspaceDir: whiteboxDir,
                    dataDir: machineDir,
                }),
                getLogger: () => tdaiLogger,
                getLLMRunnerFactory: () => runnerFactory,
                resolveAgentId: () => agentId,
            };

            const cfg = loaded.parseConfig(buildTdaiRawConfig(readMemoryConfig()));
            const core = new loaded.TdaiCore({
                hostAdapter,
                config: cfg,
                sessionFilter: new loaded.SessionFilter([]),
                instanceId: agentId,
                storage,
            });
            createdCore = core;

            await core.initialize();
            // 上游 TdaiCore.initialize() 异步启动 storeReady 但未 await，而 searchMemories/searchConversations
            // 也未等待 storeReady；显式等齐，避免冷启动首次检索读到 vectorStore=undefined 返回空
            const storeReady = (core as unknown as { storeReady?: Promise<void> }).storeReady;
            if (storeReady && typeof storeReady.then === "function") {
                await storeReady.catch(() => {});
            }

            // 并发初始化时再次收敛上限，并复查 epoch 防竞态
            await evictOverflowCores(state, agentId);
            if (isStale()) {
                await core.destroy().catch(() => {});
                return undefined;
            }

            const managed: ManagedAgentCore = {
                agentId,
                core,
                storage,
                lastUsedAt: Date.now(),
                activeOps: 0,
            };
            state.cores.set(agentId, managed);
            ensureSweepTimer();
            return managed;
        } catch (error) {
            if (createdCore) {
                await createdCore.destroy().catch(() => {});
            }
            getMemoryContext().log.warn(
                `[memory] 初始化 agent=${agentId} 的 TencentDB Agent Memory 失败（降级白盒模式）: ${error instanceof Error ? error.message : String(error)}`,
            );
            return undefined;
        } finally {
            if (state.inFlightInit.get(agentId) === initPromiseRef) {
                state.inFlightInit.delete(agentId);
            }
        }
    })();
    initPromiseRef = initPromise;

    state.inFlightInit.set(agentId, initPromise);
    return initPromise;
}

/** 重置全部已装载及在飞初始化中的 TdaiCore 实例（配置变更/更新依赖后调用）。 */
export async function resetAllAgentCores(): Promise<void> {
    const state = getState();
    state.globalEpoch += 1;
    const entries = [...state.cores.values()];
    const inFlights = [...state.inFlightInit.values()];
    state.cores.clear();
    state.inFlightInit.clear();
    stopSweepTimerIfEmpty();

    await Promise.allSettled([
        ...entries.map(async (entry) => {
            try {
                await entry.core.destroy();
            } catch (error) {
                getMemoryContext().log.warn(`[memory] 销毁 agent=${entry.agentId} TdaiCore 失败: ${error instanceof Error ? error.message : String(error)}`);
            }
        }),
        ...inFlights,
    ]);
    stopSweepTimerIfEmpty();
}

/** 关机或扩展停用时彻底释放资源。 */
export async function shutdownAllMemoryRuntimes(): Promise<void> {
    const state = getState();
    await resetAllAgentCores();
    state.pendingCaptures.clear();
    state.sectionSnapshots.clear();
    state.sessionModels.clear();
    state.agentEpochs.clear();
}

/** 清理单个 agent 的运行态与机器索引目录（挂 agent.delete 钩子；白盒目录随 agentDir 一并删除）。 */
export async function purgeAgentMemoryRuntime(agentId: string): Promise<void> {
    if (!agentId) return;
    const state = getState();
    bumpAgentEpoch(state, agentId);

    const existing = state.cores.get(agentId);
    const inflight = state.inFlightInit.get(agentId);
    if (existing) {
        state.cores.delete(agentId);
    }
    state.inFlightInit.delete(agentId);

    await Promise.allSettled([
        existing ? existing.core.destroy().catch(() => {}) : Promise.resolve(),
        inflight ?? Promise.resolve(),
    ]);
    stopSweepTimerIfEmpty();

    state.sessionModels.delete(agentId);
    const snapshotPrefix = `${agentId}:`;
    for (const key of [...state.sectionSnapshots.keys()]) {
        if (key.startsWith(snapshotPrefix)) {
            state.sectionSnapshots.delete(key);
        }
    }
    for (const key of [...state.pendingCaptures.keys()]) {
        if (key.startsWith(snapshotPrefix)) {
            state.pendingCaptures.delete(key);
        }
    }

    const machineDir = agentMemoryDataDir(agentId);
    try {
        await rm(machineDir, { recursive: true, force: true });
    } catch (error) {
        getMemoryContext().log.warn(`[memory] 清理 agent=${agentId} 机器数据目录失败: ${error instanceof Error ? error.message : String(error)}`);
    }
}

/** 清理某会话的冻结 section 快照（会话关闭/删除时调用，双参单点拼键防漂移）。 */
export function clearSessionSectionSnapshot(agentId: string, sessionId: string): void {
    const key = sessionSnapshotKey(agentId, sessionId);
    if (!key) return;
    getState().sectionSnapshots.delete(key);
}

/** 仅测试/诊断观测用：返回当前冻结快照缓存条数。 */
export function getSectionSnapshotCount(): number {
    return getState().sectionSnapshots.size;
}

// ─── 业务操作封装（捕获 / 刷新 / 检索 / 白盒读写） ───────────────────────────

/** 异步捕获一轮对话到 L0 并通知 L1/L2/L3 调度管线（fail-open）。 */
export async function captureSessionTurn(agentId: string, turn: TdaiCompletedTurn): Promise<void> {
    const cfg = readMemoryConfig();
    if (!cfg.enabled) return;
    const managed = await getOrCreateAgentCore(agentId);
    if (!managed) return;
    try {
        await withManagedCoreOp(managed, (core) => core.handleTurnCommitted(turn));
    } catch (error) {
        getMemoryContext().log.warn(`[memory] capture 失败 (agent=${agentId}, session=${turn.sessionKey}): ${error instanceof Error ? error.message : String(error)}`);
    }
}

/** 刷新单个会话的缓冲记忆（beforeCompact / sessionTeardown 调用；先等齐本会话在飞捕获与初始化）。 */
export async function flushSessionMemory(agentId: string, sessionKey: string): Promise<void> {
    if (!agentId || !sessionKey) return;
    const state = getState();
    const captureKey = sessionSnapshotKey(agentId, sessionKey);
    const pendingCapture = captureKey ? state.pendingCaptures.get(captureKey) : undefined;
    if (pendingCapture) {
        await pendingCapture.catch(() => {});
    }

    let managed = state.cores.get(agentId);
    if (!managed) {
        const inflight = state.inFlightInit.get(agentId);
        if (inflight) {
            managed = await inflight.catch(() => undefined);
        }
    }
    if (!managed) return;
    try {
        await withManagedCoreOp(managed, (core) => core.handleSessionEnd(sessionKey));
    } catch (error) {
        getMemoryContext().log.warn(`[memory] flushSession 失败 (agent=${agentId}, session=${sessionKey}): ${error instanceof Error ? error.message : String(error)}`);
    }
}

// ─── 白盒 Markdown 读取、场景导航与降级搜索 ─────────────────────────────────

interface SceneIndexEntry {
    filename: string;
    summary?: string;
    heat?: number;
    updated?: string;
}

const SCENE_NAV_MARKER = "---\n## 🗺️ Scene Navigation (Scene Index)";

function stripSceneNavigation(raw: string): string {
    const idx = raw.indexOf(SCENE_NAV_MARKER);
    return (idx >= 0 ? raw.slice(0, idx) : raw).trim();
}

/** 列出 <agentDir>/memory/scene_blocks/ 下所有 Markdown 场景文件名（按字典序）。 */
export function listWhiteboxSceneFiles(agentId: string): string[] {
    const dir = agentSceneBlocksDir(agentId);
    if (!existsSync(dir)) return [];
    try {
        return readdirSync(dir, { withFileTypes: true })
            .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
            .map((entry) => entry.name)
            .sort((a, b) => a.localeCompare(b));
    } catch {
        return [];
    }
}

function readSceneIndexEntries(agentId: string): SceneIndexEntry[] {
    const indexPath = agentSceneIndexPath(agentId);
    const byName = new Map<string, SceneIndexEntry>();

    if (existsSync(indexPath)) {
        try {
            const parsed = JSON.parse(readFileSync(indexPath, "utf-8")) as unknown;
            const list = Array.isArray(parsed)
                ? parsed
                : (parsed && typeof parsed === "object" && Array.isArray((parsed as { scenes?: unknown }).scenes))
                    ? (parsed as { scenes: unknown[] }).scenes
                    : [];
            for (const item of list) {
                if (!item || typeof item !== "object") continue;
                const rec = item as Record<string, unknown>;
                const filename = typeof rec.filename === "string" ? rec.filename.trim() : "";
                if (!filename) continue;
                byName.set(filename, {
                    filename,
                    summary: typeof rec.summary === "string" ? rec.summary.trim() : undefined,
                    heat: typeof rec.heat === "number" ? rec.heat : undefined,
                    updated: typeof rec.updated === "string" ? rec.updated : undefined,
                });
            }
        } catch {
            // 索引损坏忽略，回退扫描白盒目录
        }
    }

    // 以白盒盘面为准：索引里残留但文件已被手工删除的僵尸条目一律不注入 systemPrompt
    const onDisk = new Set(listWhiteboxSceneFiles(agentId));
    const entries: SceneIndexEntry[] = [];
    for (const file of onDisk) {
        const hit = byName.get(file);
        entries.push(hit ?? { filename: file });
    }

    return entries.sort((a, b) => (b.heat ?? 0) - (a.heat ?? 0) || a.filename.localeCompare(b.filename));
}

const MEMORY_GUIDANCE = [
    "你拥有四层持久化记忆系统（L0 原始对话 / L1 原子事实 / L2 场景知识块 / L3 用户画像），白盒文件存放在当前 agent 的 memory/ 目录。",
    "- 需检索历史偏好、约束或结论时，优先调用 memory_search；需核对原始对话细节时，通过 tool_search 查找并调用 memory_conversations。",
    "- 需查看完整画像或场景文档时，通过 tool_search 查找并调用 memory_read(target=persona|scene|list)。",
    "- 当用户明确要求「记住某事」或确认了重要长期偏好/约束时，调用 memory_remember 立即落盘。",
].join("\n");

function truncateSectionPart(text: string, maxChars: number): string {
    if (text.length <= maxChars) return text;
    return `${text.slice(0, Math.max(0, maxChars - 16)).trimEnd()}\n...[truncated]`;
}

/**
 * 构建并冻结会话期 systemPrompt 注入块（保护 KV 前缀缓存：同一 sessionId 首次渲染后冻结，
 * 受 MAX_SECTION_SNAPSHOTS LRU 上限约束）。若 injectContext=false 返回 undefined。
 */
export function renderFrozenMemorySection(agentId: string, sessionId: string): string | undefined {
    const cfg = readMemoryConfig();
    if (!cfg.injectContext) return undefined;

    const state = getState();
    const cacheKey = sessionSnapshotKey(agentId, sessionId);
    if (cacheKey && state.sectionSnapshots.has(cacheKey)) {
        const hit = state.sectionSnapshots.get(cacheKey)!;
        // 刷新 LRU 热度位置
        state.sectionSnapshots.delete(cacheKey);
        state.sectionSnapshots.set(cacheKey, hit);
        return hit;
    }

    const parts: string[] = ["# Memory", "", MEMORY_GUIDANCE];

    const personaPath = agentPersonaPath(agentId);
    if (existsSync(personaPath)) {
        try {
            const raw = readFileSync(personaPath, "utf-8");
            const persona = stripSceneNavigation(raw);
            if (persona) {
                parts.push("", "## User Persona (L3)", "", truncateSectionPart(persona, PERSONA_MAX_CHARS));
            }
        } catch {
            // 忽略读取异常
        }
    }

    const scenes = readSceneIndexEntries(agentId);
    if (scenes.length > 0) {
        const sceneLines = scenes.slice(0, 20).map((entry) => {
            const meta = [
                entry.heat !== undefined ? `热度 ${entry.heat}` : "",
                entry.updated ? `更新 ${entry.updated}` : "",
            ].filter(Boolean).join(" | ");
            const summary = entry.summary ? ` — ${entry.summary}` : "";
            // 不输出宿主机绝对路径，诱导模型直接调 memory_read(target="scene") 走白盒工具面
            return `- **${entry.filename}**` + (meta ? ` (${meta})` : "") + summary;
        });
        parts.push("", "## Scene Navigation (L2)", "", truncateSectionPart(sceneLines.join("\n"), SCENE_NAV_MAX_CHARS));
    }

    const rendered = parts.join("\n").trim();

    if (cacheKey) {
        if (state.sectionSnapshots.size >= MAX_SECTION_SNAPSHOTS) {
            const oldestKey = state.sectionSnapshots.keys().next().value;
            if (oldestKey !== undefined) {
                state.sectionSnapshots.delete(oldestKey);
            }
        }
        state.sectionSnapshots.set(cacheKey, rendered);
    }
    return rendered;
}

/** 将主题名安全化为 Markdown 文件名（不含路径分隔符）。 */
export function normalizeSceneFilename(topic: string): string {
    const cleaned = topic
        .trim()
        .replace(/\.md$/i, "")
        .replace(/[\\/:*?"<>|\s]+/g, "_")
        .replace(/^_+|_+$/g, "");
    return `${cleaned || "notes"}.md`;
}

/** 按 absFilePath 维度串行化白盒写入，消除 wx 创建后写入完成前并发 EEXIST → appendFile 的非原子窗口。 */
async function withFileWriteChain<T>(absFilePath: string, work: () => Promise<T>): Promise<T> {
    const state = getState();
    const chains = (state.rememberWriteChains ??= new Map());
    const prev = chains.get(absFilePath) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    const tail = prev.then(() => gate);
    chains.set(absFilePath, tail);

    await prev;
    try {
        return await work();
    } finally {
        release();
        if (chains.get(absFilePath) === tail) {
            chains.delete(absFilePath);
        }
    }
}

/**
 * 显式记住一条长期事实/偏好/约束：只写白盒 scene_blocks/<topic>.md（单一真相源）。
 * 不向 TdaiCore 注入伪造对话：那会污染 L0 原始对话（用户从未说过的话入库可被检索），
 * 且自造格式与上游托管的 scene_blocks 结构存在冲突风险；上游管线随 L1/L2 沉淀自行消费白盒变更。
 */
export async function rememberExplicitFact(params: {
    agentId: string;
    content: string;
    topic?: string;
}): Promise<{ filePath: string }> {
    const filename = normalizeSceneFilename(params.topic || "notes");
    const scenesDir = agentSceneBlocksDir(params.agentId);
    const absFilePath = join(scenesDir, filename);
    const stamp = new Date().toISOString().slice(0, 10);
    const cleaned = params.content.trim();
    const line = `- [${stamp}] ${cleaned}\n`;
    const title = filename.replace(/\.md$/i, "");

    await withFileWriteChain(absFilePath, async () => {
        await mkdir(scenesDir, { recursive: true });
        try {
            await writeFile(absFilePath, `# ${title}\n\n${line}`, { encoding: "utf8", flag: "wx" });
        } catch (error) {
            if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") {
                throw error;
            }
            await appendFile(absFilePath, line, "utf-8");
        }
    });

    return { filePath: `scene_blocks/${filename}` };
}

/** 读取白盒记忆文件内容（target: persona | scene | list）。 */
export async function readWhiteboxMemory(
    agentId: string,
    target: "persona" | "scene" | "list",
    sceneName?: string,
): Promise<{ ok: true; text: string; path?: string } | { ok: false; error: string }> {
    if (target === "list") {
        const hasPersona = existsSync(agentPersonaPath(agentId));
        const scenes = listWhiteboxSceneFiles(agentId);
        const lines: string[] = [];
        if (hasPersona) lines.push("persona.md");
        for (const s of scenes) {
            lines.push(`scene_blocks/${s}`);
        }
        return {
            ok: true,
            text: lines.length > 0 ? lines.join("\n") : "当前 agent 尚无白盒记忆文件。",
        };
    }

    if (target === "persona") {
        const p = agentPersonaPath(agentId);
        if (!existsSync(p)) {
            return { ok: true, text: "当前尚无用户画像（persona.md）。", path: "persona.md" };
        }
        const content = await readFile(p, "utf-8");
        return { ok: true, text: content || "当前尚无用户画像（persona.md）。", path: "persona.md" };
    }

    // target === "scene"
    const rawName = (sceneName ?? "").trim();
    if (!rawName) {
        return { ok: false, error: "target=scene 时必须提供 scene 文件名（可先用 target=list 查看）。" };
    }
    const normalized = rawName.endsWith(".md") ? rawName : `${rawName}.md`;
    const resolved = resolveSafeSubpath(agentSceneBlocksDir(agentId), normalized);
    if (!resolved) {
        return { ok: false, error: `非法 scene 名称：${rawName}` };
    }
    if (!existsSync(resolved)) {
        return { ok: false, error: `场景文件不存在：${normalized}` };
    }
    const content = await readFile(resolved, "utf-8");
    return { ok: true, text: content, path: `scene_blocks/${normalized}` };
}

/** 当引擎未安装时，对 <agentDir>/memory/ 下的白盒 Markdown 做轻量多词降级检索。 */
export async function fallbackSearchWhiteboxMarkdown(
    agentId: string,
    query: string,
    limit = 5,
): Promise<Array<{ file: string; snippet: string; score: number }>> {
    const trimmed = query.trim();
    if (!trimmed) return [];
    const tokens = trimmed
        .toLowerCase()
        .split(/\s+/)
        .filter((t) => t.length > 0);
    if (tokens.length === 0) return [];

    const candidates: Array<{ label: string; filePath: string }> = [];
    const personaPath = agentPersonaPath(agentId);
    if (existsSync(personaPath)) {
        candidates.push({ label: "persona.md", filePath: personaPath });
    }
    for (const file of listWhiteboxSceneFiles(agentId)) {
        candidates.push({ label: `scene_blocks/${file}`, filePath: join(agentSceneBlocksDir(agentId), file) });
    }

    const hits: Array<{ file: string; snippet: string; score: number }> = [];
    for (const item of candidates) {
        let content: string;
        try {
            content = await readFile(item.filePath, "utf-8");
        } catch {
            continue;
        }
        const lower = content.toLowerCase();
        let matchedCount = 0;
        let firstIdx = -1;
        for (const token of tokens) {
            const idx = lower.indexOf(token);
            if (idx >= 0) {
                matchedCount += 1;
                if (firstIdx < 0 || idx < firstIdx) firstIdx = idx;
            }
        }
        if (matchedCount === 0) continue;

        const start = Math.max(0, firstIdx - FALLBACK_SNIPPET_RADIUS);
        const end = Math.min(content.length, firstIdx + trimmed.length + FALLBACK_SNIPPET_RADIUS);
        const prefix = start > 0 ? "..." : "";
        const suffix = end < content.length ? "..." : "";
        hits.push({
            file: item.label,
            snippet: `${prefix}${content.slice(start, end).trim()}${suffix}`,
            score: matchedCount / tokens.length,
        });
    }

    return hits
        .sort((a, b) => b.score - a.score || a.file.localeCompare(b.file))
        .slice(0, Math.max(1, limit));
}
