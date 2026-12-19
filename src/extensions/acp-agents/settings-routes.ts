/**
 * acp-agents 扩展设置 REST 路由：
 * - GET  /settings
 * - PUT  /settings
 * - POST /agents/:id/refresh
 * - POST /agents/:id/check-update
 *
 * 与现有 server-routes.ts（/state、/agents/:id/{install,test,restart,log}）配合使用。
 */
import { Hono, type Context } from "hono";
import { fail, reply } from "@seedagent/sdk";
import { parseJsonBody } from "../../shared/model-selection.js";
import { getAcpContext } from "./ctx.js";
import { AGENT_PRESETS, type AcpAgentPreset } from "./presets.js";
import { mergeWindowsRegistryPath } from "./shell-env.js";
import {
    fetchAdapterLatest,
    isAdapterInstalling,
    readAdapterStatus,
    type AdapterStatus,
} from "./installers/adapter-installer.js";
import {
    loadConfig,
    resolveAgents,
    resolveTimeouts,
    type AcpAgentsConfig,
    type ResolvedAgents,
} from "./config.js";
import { getAcpRuntime } from "./registry-state.js";
import { readCachedAgentOptions, type CachedAgentOptions } from "./options-cache.js";
import type { AcpOptionChoice, AcpSlotInfo } from "./session-pool.js";

export interface AcpPresetSettingsView {
    id: string;
    displayName: string;
    sourceKind: "npm" | "script";
    winScript: boolean;
    installed: boolean;
    managed: boolean;
    version?: string;
    path?: string;
    installing: boolean;
    disabled: boolean;
    statusText: string;
    buttonLabel: string;
    showRestart: boolean;
    defaults: {
        model: string;
        thoughtLevel: string;
        mode: string;
    };
    options: {
        models: AcpOptionChoice[];
        currentModel?: string;
        thoughtLevels: AcpOptionChoice[];
        currentThoughtLevel?: string;
        modes: AcpOptionChoice[];
        currentModeId?: string;
    };
}

export interface AcpAgentsSettingsPayload {
    platform: NodeJS.Platform;
    overviewText: string;
    presets: AcpPresetSettingsView[];
    advanced: {
        permission: "ask" | "allow" | "reject";
        promptTimeoutMin: number;
        stallTimeoutMin: number;
        idleTimeoutMin: number;
        handshakeTimeoutSec: number;
        debugLog: boolean;
    };
    customAliases: string[];
    groupNames: string[];
}

export interface AcpSettingsRoutesDeps {
    readonly resolveAgents?: () => ResolvedAgents;
    readonly readAgentStatus?: (preset: AcpAgentPreset) => AdapterStatus;
    readonly fetchAgentLatest?: (packageName: string) => Promise<string | undefined>;
    readonly platform?: NodeJS.Platform;
    readonly loadConfig?: () => AcpAgentsConfig;
    readonly updateConfig?: (updater: (current: Record<string, unknown>) => Record<string, unknown>) => void;
    readonly listSlots?: () => AcpSlotInfo[];
    readonly readCachedOptions?: (alias: string) => CachedAgentOptions | undefined;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

function msToMin(ms: number): number {
    return Math.round((ms / 60_000) * 100) / 100;
}

function msToSec(ms: number): number {
    return Math.round((ms / 1000) * 100) / 100;
}

function runtimeSuffix(slot: AcpSlotInfo | undefined): string {
    if (!slot) return "";
    if (slot.breakerOpenUntil && slot.breakerOpenUntil > Date.now()) {
        return " · 连接暂时冷却中，可点击「测试连接」或「重启连接」立即恢复";
    }
    if (slot.state === "ready") {
        const busy = slot.busySessions > 0 ? `，${slot.busySessions} 个执行中` : "";
        return ` · 已连接（${slot.sessions} 个会话${busy}）`;
    }
    if (slot.state === "connecting") {
        return " · 正在建立连接…";
    }
    if (slot.lastError) {
        return ` · 上次连接失败：${slot.lastError.message.replace(/\r?\n+/g, " ")}`;
    }
    return " · 待命（使用时自动连接）";
}

function isWinScriptPreset(preset: AcpAgentPreset, platform: NodeJS.Platform): boolean {
    return platform === "win32" && preset.source.kind === "script";
}

export function agentStatusText(
    preset: AcpAgentPreset,
    status: AdapterStatus,
    latest?: string,
    skippedReason?: string,
    options?: { platform?: NodeJS.Platform; slot?: AcpSlotInfo; disabled?: boolean },
): string {
    const platform = options?.platform ?? process.platform;
    const disabledNote = options?.disabled ? " · 当前已禁用" : "";
    const liveNote = options?.disabled ? "" : runtimeSuffix(options?.slot);
    if (!status.installed) {
        if (isWinScriptPreset(preset, platform)) {
            const cmd = preset.source.kind === "script" && preset.source.winHint ? preset.source.winHint : preset.install;
            return `未安装。Windows 请在终端执行 ${cmd}，完成后点击「重新检测」。${disabledNote}`.trim();
        }
        const extra = skippedReason && !options?.disabled && !skippedReason.startsWith("找不到 ") ? ` ${skippedReason}` : "";
        return `未安装。点击下方「安装」即可一键安装。${disabledNote}${extra}`.trim();
    }
    if (status.managed) {
        const knownVersion = status.version && status.version !== "unknown" ? status.version : undefined;
        const version = knownVersion ? ` v${knownVersion}` : "";
        const base =
            latest && knownVersion && latest !== knownVersion
                ? `已安装（内置管理）${version}，可更新到 v${latest}`
                : latest && !knownVersion
                    ? `已安装（内置管理），远程最新 v${latest}`
                    : `已安装（内置管理）${version}${latest && knownVersion ? "，已是最新" : ""}`;
        return `${base}${liveNote}${disabledNote}`.trim();
    }
    const rawPath = status.path ?? preset.command;
    const latestNote = latest
        ? preset.source.kind === "npm"
            ? `，远程最新 v${latest}（点击「更新」可安装内置管理版）`
            : `，远程最新 v${latest}`
        : "";
    return `已安装（系统命令：${rawPath}）${latestNote}${liveNote}${disabledNote}`.trim();
}

export function agentButtonText(preset: AcpAgentPreset, status: AdapterStatus): string {
    if (!status.installed) return preset.source.kind === "npm" ? "安装" : "安装（官方脚本）";
    return "更新";
}

export function agentsStatusText(resolved: ResolvedAgents): string {
    const enabled = new Set(resolved.agents.map((agent) => agent.alias));
    const skipped = new Map(resolved.skipped.map((item) => [item.alias, item]));
    const parts = AGENT_PRESETS.map((preset) => {
        if (skipped.get(preset.id)?.reason === "disabled") return `${preset.displayName}（已禁用）`;
        if (enabled.has(preset.id)) return `${preset.displayName} ✓`;
        return `${preset.displayName}（未安装）`;
    });
    const custom = resolved.agents
        .map((agent) => agent.alias)
        .filter((alias) => !AGENT_PRESETS.some((preset) => preset.id === alias));
    if (custom.length) parts.push(`自定义助手：${custom.join("、")}`);
    const invalid = resolved.skipped.filter((item) => item.reason === "invalid");
    const invalidNote = invalid.length
        ? `。⚠️ 配置项有误：${invalid.map((item) => `「${item.alias}」${item.detail}`).join("；")}`
        : "";
    return `助手总览：${parts.join(" · ")}${invalidNote}`;
}

function parseNumberField(
    raw: unknown,
    label: string,
    min: number,
    max: number,
    unit: string,
): { ok: true; value: number } | { ok: false; message: string } {
    const text = typeof raw === "number" ? String(raw) : typeof raw === "string" ? raw.trim() : "";
    if (!text) return { ok: false, message: `「${label}」不能为空，请输入 ${min} 到 ${max} 之间的数字。` };
    const value = Number(text);
    if (!Number.isFinite(value) || value < min || value > max) {
        return { ok: false, message: `「${label}」需在 ${min} 到 ${max} ${unit}之间。` };
    }
    return { ok: true, value };
}

function readConfiguredDefault(raw: unknown): string {
    if (typeof raw !== "string") return "";
    return raw.trim();
}

export function createAcpAgentsSettingsRoutes(deps: AcpSettingsRoutesDeps = {}): Hono {
    const app = new Hono();
    const platform = deps.platform ?? process.platform;
    const readConfig = deps.loadConfig ?? (() => loadConfig());
    const writeConfig = deps.updateConfig ?? ((updater) => getAcpContext().config.update(updater));
    const readSlots = deps.listSlots ?? (() => getAcpRuntime()?.poolSync?.()?.listSlots() ?? []);
    const detectAgents = deps.resolveAgents;
    const readAgentStatus = deps.readAgentStatus ?? ((preset: AcpAgentPreset) => readAdapterStatus(preset));
    const fetchAgentLatest = deps.fetchAgentLatest ?? fetchAdapterLatest;
    const readCachedOptions = deps.readCachedOptions ?? readCachedAgentOptions;
    const refreshInFlight = new Set<string>();
    const checkUpdateInFlight = new Set<string>();

    const createCachedStatusReader = () => {
        const cache = new Map<string, AdapterStatus>();
        return (preset: AcpAgentPreset): AdapterStatus => {
            const cached = cache.get(preset.id);
            if (cached) return cached;
            let st: AdapterStatus;
            try {
                st = readAgentStatus(preset);
            } catch {
                st = { installed: false, managed: false };
            }
            cache.set(preset.id, st);
            return st;
        };
    };

    const slotByAlias = (): Map<string, AcpSlotInfo> => {
        try {
            return new Map(readSlots().map((slot) => [slot.alias, slot]));
        } catch {
            return new Map();
        }
    };

    const isPresetDisabled = (config: AcpAgentsConfig, id: string): boolean => {
        const entry = config.agents?.[id];
        return isPlainObject(entry) && entry.disabled === true;
    };

    const buildPresetView = (
        preset: AcpAgentPreset,
        config: AcpAgentsConfig,
        slots: Map<string, AcpSlotInfo>,
        detected?: ResolvedAgents,
        latest?: string,
        statusReader: (preset: AcpAgentPreset) => AdapterStatus = createCachedStatusReader(),
    ): AcpPresetSettingsView => {
        const st = statusReader(preset);
        const slot = slots.get(preset.id);
        const disabled = isPresetDisabled(config, preset.id);
        const busy = isAdapterInstalling(preset.id);
        const skippedDetail = detected?.skipped.find((item) => item.alias === preset.id)?.detail;
        const entry = isPlainObject(config.agents?.[preset.id]) ? config.agents![preset.id] : undefined;
        let cached: CachedAgentOptions | undefined;
        if (st.installed) {
            try {
                cached = readCachedOptions(preset.id);
            } catch {
                cached = undefined;
            }
        }
        const showRestart = slot !== undefined && (
            slot.state === "ready" || (slot.breakerOpenUntil !== undefined && slot.breakerOpenUntil > Date.now())
        );

        return {
            id: preset.id,
            displayName: preset.displayName,
            sourceKind: preset.source.kind,
            winScript: isWinScriptPreset(preset, platform),
            installed: st.installed,
            managed: st.managed,
            ...(st.version ? { version: st.version } : {}),
            ...(st.path ? { path: st.path } : {}),
            installing: busy,
            disabled,
            statusText: busy
                ? `正在安装 ${preset.displayName}…`
                : agentStatusText(preset, st, latest, skippedDetail, { platform, slot, disabled }),
            buttonLabel: busy ? "安装中…" : agentButtonText(preset, st),
            showRestart,
            defaults: {
                model: readConfiguredDefault(entry?.model),
                thoughtLevel: readConfiguredDefault(entry?.thoughtLevel),
                mode: readConfiguredDefault(entry?.mode),
            },
            options: {
                models: cached?.models ?? [],
                ...(cached?.currentModel ? { currentModel: cached.currentModel } : {}),
                thoughtLevels: cached?.thoughtLevels ?? [],
                ...(cached?.currentThoughtLevel ? { currentThoughtLevel: cached.currentThoughtLevel } : {}),
                modes: cached?.modes ?? [],
                ...(cached?.currentModeId ? { currentModeId: cached.currentModeId } : {}),
            },
        };
    };

    const buildOverviewText = (
        config: AcpAgentsConfig,
        statusReader: (preset: AcpAgentPreset) => AdapterStatus,
    ): { detected?: ResolvedAgents; overviewText: string } => {
        try {
            const detected = detectAgents
                ? detectAgents()
                : resolveAgents(config, { log: () => {}, readAdapterStatus: statusReader });
            return { detected, overviewText: agentsStatusText(detected) };
        } catch (error) {
            getAcpContext().log.warn(
                `[acp-agents] 设置内置助手探测失败: ${error instanceof Error ? error.message : String(error)}`,
            );
            return { overviewText: "" };
        }
    };

    const buildSettingsPayload = async (): Promise<AcpAgentsSettingsPayload> => {
        const config = readConfig();
        const slots = slotByAlias();
        const statusReader = createCachedStatusReader();
        const { detected, overviewText } = buildOverviewText(config, statusReader);
        const timeouts = resolveTimeouts(config);
        const permission: "ask" | "allow" | "reject" =
            config.permission === "allow" || config.permission === "reject" || config.permission === "ask"
                ? config.permission
                : "ask";

        const customAliases = Object.keys(isPlainObject(config.agents) ? config.agents : {}).filter(
            (alias) => !AGENT_PRESETS.some((preset) => preset.id === alias),
        );
        const groupNames = Object.keys(isPlainObject(config.groups) ? config.groups : {});

        return {
            platform,
            overviewText,
            presets: AGENT_PRESETS.map((preset) => buildPresetView(preset, config, slots, detected, undefined, statusReader)),
            advanced: {
                permission,
                promptTimeoutMin: msToMin(timeouts.promptTimeoutMs),
                stallTimeoutMin: msToMin(timeouts.stallTimeoutMs),
                idleTimeoutMin: msToMin(timeouts.idleTimeoutMs),
                handshakeTimeoutSec: msToSec(timeouts.handshakeTimeoutMs),
                debugLog: config.debugLog === true,
            },
            customAliases,
            groupNames,
        };
    };

    const presetOr404 = (c: Context): AcpAgentPreset | Response => {
        const preset = AGENT_PRESETS.find((item) => item.id === c.req.param("id"));
        return preset ?? fail(c, `未知的 agent「${c.req.param("id")}」（可选：${AGENT_PRESETS.map((item) => item.id).join("、")}）`, 404);
    };

    app.get("/settings", async (c) => {
        try {
            return reply(c, await buildSettingsPayload());
        } catch (error) {
            getAcpContext().log.error(
                `[acp-agents] 读取设置失败: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
            );
            return fail(c, `读取设置失败：${error instanceof Error ? error.message : String(error)}`, 500);
        }
    });

    app.put("/settings", async (c) => {
        const parsed = await parseJsonBody(c);
        if (!parsed.ok) return parsed.response;
        const body = parsed.body;

        if (body.advanced !== undefined && !isPlainObject(body.advanced)) {
            return fail(c, "advanced 配置必须是对象", 400);
        }
        if (body.presets !== undefined && !isPlainObject(body.presets)) {
            return fail(c, "presets 配置必须是对象", 400);
        }
        const rawAdvanced = body.advanced as Record<string, unknown> | undefined;
        const rawPresets = body.presets as Record<string, unknown> | undefined;

        let nextPermission: "ask" | "allow" | "reject" | undefined;
        let nextPromptTimeoutMs: number | undefined;
        let nextStallTimeoutMs: number | undefined;
        let nextIdleTimeoutMs: number | undefined;
        let nextHandshakeTimeoutMs: number | undefined;
        let nextDebugLog: boolean | undefined;

        const normalizeRawText = (raw: unknown): string =>
            typeof raw === "number" ? String(raw) : typeof raw === "string" ? raw.trim() : "";
        const preserveUnchangedMs = (
            currentVal: unknown,
            rawInput: unknown,
            computedMs: number,
            formatter: (ms: number) => number,
            allowZero: boolean,
        ): number => {
            if (
                typeof currentVal === "number"
                && Number.isFinite(currentVal)
                && (allowZero ? currentVal >= 0 : currentVal >= 1000)
                && normalizeRawText(rawInput) === String(formatter(currentVal))
            ) {
                return currentVal;
            }
            return computedMs;
        };

        if (rawAdvanced) {
            if (rawAdvanced.permission !== undefined) {
                const perm = rawAdvanced.permission;
                if (perm !== "ask" && perm !== "allow" && perm !== "reject") {
                    return fail(c, "请选择有效的权限策略。", 400);
                }
                nextPermission = perm;
            }
            if (rawAdvanced.promptTimeoutMin !== undefined) {
                const r = parseNumberField(rawAdvanced.promptTimeoutMin, "单次任务最长等待", 0, 1440, "分钟");
                if (!r.ok) return fail(c, r.message, 400);
                nextPromptTimeoutMs = Math.round(r.value * 60_000);
            }
            if (rawAdvanced.stallTimeoutMin !== undefined) {
                const r = parseNumberField(rawAdvanced.stallTimeoutMin, "无响应卡住判定", 0, 1440, "分钟");
                if (!r.ok) return fail(c, r.message, 400);
                nextStallTimeoutMs = Math.round(r.value * 60_000);
            }
            if (rawAdvanced.idleTimeoutMin !== undefined) {
                const r = parseNumberField(rawAdvanced.idleTimeoutMin, "会话闲置自动回收", 0, 10_080, "分钟");
                if (!r.ok) return fail(c, r.message, 400);
                nextIdleTimeoutMs = Math.round(r.value * 60_000);
            }
            if (rawAdvanced.handshakeTimeoutSec !== undefined) {
                const r = parseNumberField(rawAdvanced.handshakeTimeoutSec, "连接启动握手上限", 1, 600, "秒");
                if (!r.ok) return fail(c, r.message, 400);
                nextHandshakeTimeoutMs = Math.round(r.value * 1000);
            }
            if (rawAdvanced.debugLog !== undefined) {
                if (typeof rawAdvanced.debugLog !== "boolean") {
                    return fail(c, "debugLog 必须是布尔值", 400);
                }
                nextDebugLog = rawAdvanced.debugLog;
            }
        }

        if (rawPresets) {
            for (const preset of AGENT_PRESETS) {
                const rawEntry = rawPresets[preset.id];
                if (rawEntry === undefined) continue;
                if (!isPlainObject(rawEntry)) {
                    return fail(c, `presets.${preset.id} 必须是对象`, 400);
                }
                if (rawEntry.enabled !== undefined && typeof rawEntry.enabled !== "boolean") {
                    return fail(c, `presets.${preset.id}.enabled 必须是布尔值`, 400);
                }
                for (const field of ["model", "thoughtLevel", "mode"] as const) {
                    if (rawEntry[field] !== undefined && typeof rawEntry[field] !== "string") {
                        return fail(c, `presets.${preset.id}.${field} 必须是字符串`, 400);
                    }
                }
            }
        }

        try {
            writeConfig((current) => {
                const next: Record<string, unknown> = { ...current };
                if (nextPermission !== undefined) next.permission = nextPermission;
                if (nextPromptTimeoutMs !== undefined) {
                    next.promptTimeoutMs = preserveUnchangedMs(current.promptTimeoutMs, rawAdvanced?.promptTimeoutMin, nextPromptTimeoutMs, msToMin, true);
                }
                if (nextStallTimeoutMs !== undefined) {
                    next.stallTimeoutMs = preserveUnchangedMs(current.stallTimeoutMs, rawAdvanced?.stallTimeoutMin, nextStallTimeoutMs, msToMin, true);
                }
                if (nextIdleTimeoutMs !== undefined) {
                    next.idleTimeoutMs = preserveUnchangedMs(current.idleTimeoutMs, rawAdvanced?.idleTimeoutMin, nextIdleTimeoutMs, msToMin, true);
                }
                if (nextHandshakeTimeoutMs !== undefined) {
                    next.handshakeTimeoutMs = preserveUnchangedMs(current.handshakeTimeoutMs, rawAdvanced?.handshakeTimeoutSec, nextHandshakeTimeoutMs, msToSec, false);
                }
                if (nextDebugLog !== undefined) next.debugLog = nextDebugLog;

                if (rawPresets) {
                    const existingAgents = isPlainObject(current.agents) ? { ...current.agents } : {};
                    for (const preset of AGENT_PRESETS) {
                        const rawEntry = rawPresets[preset.id];
                        if (!isPlainObject(rawEntry)) continue;
                        const rawPrev = existingAgents[preset.id];
                        const prev: Record<string, unknown> = isPlainObject(rawPrev) ? { ...rawPrev } : {};

                        if (typeof rawEntry.enabled === "boolean") {
                            if (!rawEntry.enabled) prev.disabled = true;
                            else delete prev.disabled;
                        }
                        for (const field of ["model", "thoughtLevel", "mode"] as const) {
                            if (!(field in rawEntry)) continue;
                            const val = (rawEntry[field] as string).trim();
                            if (val) prev[field] = val;
                            else delete prev[field];
                        }

                        if (Object.keys(prev).length === 0) delete existingAgents[preset.id];
                        else existingAgents[preset.id] = prev;
                    }
                    if (Object.keys(existingAgents).length > 0) next.agents = existingAgents;
                    else delete next.agents;
                }
                return next;
            });

            return reply(c, await buildSettingsPayload());
        } catch (error) {
            getAcpContext().log.error(
                `[acp-agents] 保存设置失败: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
            );
            return fail(c, `保存失败：${error instanceof Error ? error.message : String(error)}`, 500);
        }
    });

    app.post("/agents/:id/refresh", async (c) => {
        const preset = presetOr404(c);
        if (preset instanceof Response) return preset;
        if (isAdapterInstalling(preset.id)) {
            return fail(c, "安装正在进行中，请稍候。", 409);
        }
        if (refreshInFlight.has(preset.id)) {
            return fail(c, `${preset.displayName} 正在重新检测中，请稍候。`, 409);
        }
        refreshInFlight.add(preset.id);
        try {
            if (platform === "win32" && !deps.readAgentStatus) {
                await mergeWindowsRegistryPath({ timeoutMs: 2000 }).catch(() => false);
            }
            const config = readConfig();
            const slots = slotByAlias();
            const statusReader = createCachedStatusReader();
            const { detected, overviewText } = buildOverviewText(config, statusReader);
            const view = buildPresetView(preset, config, slots, detected, undefined, statusReader);
            return reply(c, { id: preset.id, overviewText, preset: view });
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return fail(c, `检测失败：${message}`, 500);
        } finally {
            refreshInFlight.delete(preset.id);
        }
    });

    app.post("/agents/:id/check-update", async (c) => {
        const preset = presetOr404(c);
        if (preset instanceof Response) return preset;
        if (isAdapterInstalling(preset.id)) {
            return fail(c, "安装正在进行中，请稍候。", 409);
        }
        if (checkUpdateInFlight.has(preset.id)) {
            return fail(c, `${preset.displayName} 正在检查更新中，请稍候。`, 409);
        }
        checkUpdateInFlight.add(preset.id);
        try {
            const config = readConfig();
            const slots = slotByAlias();
            const statusReader = createCachedStatusReader();
            if (preset.source.kind !== "npm") {
                const view = buildPresetView(preset, config, slots, undefined, undefined, statusReader);
                return reply(c, {
                    id: preset.id,
                    message: "该助手由官方安装包自行更新。",
                    preset: view,
                });
            }
            const latest = await fetchAgentLatest(preset.source.package);
            const view = buildPresetView(preset, config, slots, undefined, latest, statusReader);
            if (!latest) {
                view.statusText = `${view.statusText} · 暂时无法获取远程最新版本`;
            }
            return reply(c, {
                id: preset.id,
                latest,
                preset: view,
            });
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return fail(c, `检查更新失败：${message}`, 500);
        } finally {
            checkUpdateInFlight.delete(preset.id);
        }
    });

    return app;
}
