/**
 * acp-agents 的 HTTP 端点（挂载约定 /api/extensions/acp-agents/*，沿用后台已有的鉴权）：
 *   GET    /state                 → { agents: 内置预设的安装 / 启用 / 连接 / 会话状态, groups, generatedAt }
 *   GET    /state?latest=1        → 同上，并逐个查 npm registry 的最新版本（慢，刷新按钮用）
 *   POST   /agents/:id/install    → 一键安装 / 更新到受管位（npm 型装包；agy 跑官方脚本）。幂等：已装即更新
 *   POST   /agents/:id/test       → 测试与该 agent 的连通性（握手返回协议版本、自述与可用登录方式；顺带重置熔断）
 *   POST   /agents/:id/restart    → 重启该 agent 的子进程连接并重置熔断
 *   GET    /agents/:id/log        → 调试日志尾部（?bytes= 限制字节数；没开调试日志 → 404 说明怎么开）
 *   DELETE /agents/:id/log        → 清空调试日志
 *   未知 id → 404；安装 / 连通性测试失败 → 500 带原因
 *
 * 安装是用户点了才发生（与 Zed 的 managed_resources「询问」档同义）：没有任何后台自动安装。
 * 装完要重启 seedagent 工具表才更新——响应里如实说明。
 */
import { Hono, type Context } from "hono";
import { createReadStream, existsSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { fail, reply } from "@seedagent/sdk";
import { getAcpContext } from "./ctx.js";
import { acpTraceSessionsDir, getLiveAcpTraceStatus } from "./trace-writer.js";
import { AGENT_PRESETS, type AcpAgentPreset } from "./presets.js";
import { AdapterInstallError, fetchAdapterLatest, installAdapter, isAdapterInstalling } from "./installers/adapter-installer.js";
import { createDebugLog, debugLogPath } from "./debug-log.js";
import {
    getAcpRuntime,
    probeAcpAgentConnection,
    readRegistryState,
    restartAcpAgentSlot,
    type AcpConnectionTestResult,
    type AcpRegistryState,
} from "./registry-state.js";
import { resolveGroups, loadConfig, resolveAgents } from "./config.js";

/** 依赖注入面（测试：不起真实安装、不联网）。 */
export interface AcpServerRoutesDeps {
    readonly installAdapter?: (preset: AcpAgentPreset) => Promise<{ version: string; installDir: string; binPath: string }>;
    readonly fetchLatest?: (packageName: string) => Promise<string | undefined>;
    readonly readState?: (opts: { fetchLatest: boolean }) => Promise<AcpRegistryState>;
    readonly logPath?: (alias: string) => string;
    readonly testAgent?: (alias: string) => Promise<AcpConnectionTestResult>;
    readonly restartAgent?: (alias: string) => Promise<void>;
}

export function createAcpAgentsRoutes(deps: AcpServerRoutesDeps = {}): Hono {
    const app = new Hono();
    /** 本路由实例内的按预设安装/测试互斥。 */
    const routeInstalling = new Set<string>();
    const routeTesting = new Set<string>();
    /** 取路径里的预设；未知 id 直接给出 404 响应（调用方原样返回——fail 只构造响应，不会结束处理）。 */
    const presetOr404 = (c: Context): AcpAgentPreset | Response => {
        const preset = AGENT_PRESETS.find((item) => item.id === c.req.param("id"));
        return preset ?? fail(c, `未知的 agent「${c.req.param("id")}」（可选：${AGENT_PRESETS.map((item) => item.id).join("、")}）`, 404);
    };
    const readState =
        deps.readState ??
        (async ({ fetchLatest }: { fetchLatest: boolean }) => {
            const runtime = getAcpRuntime();
            const pool = runtime ? await runtime.pool().catch(() => undefined) : undefined;
            const config = loadConfig();
            const resolved = resolveAgents(config, { log: () => {} });
            return readRegistryState({ resolved, groups: resolveGroups(config, resolved, () => {}), slots: () => pool?.listSlots() ?? [], fetchLatest, debugLog: config.debugLog === true });
        });

    app.get("/state", async (c) => {
        try {
            return reply(c, await readState({ fetchLatest: c.req.query("latest") === "1" }));
        } catch (error) {
            return fail(c, `读取状态失败：${error instanceof Error ? error.message : String(error)}`, 500);
        }
    });

    app.post("/agents/:id/install", async (c) => {
        const preset = presetOr404(c);
        if (preset instanceof Response) return preset;
        if (routeInstalling.has(preset.id) || isAdapterInstalling(preset.id)) {
            return fail(c, `${preset.displayName} 安装正在进行中，请稍候。`, 409);
        }
        routeInstalling.add(preset.id);
        try {
            const result = await (deps.installAdapter ?? ((item: AcpAgentPreset) => installAdapter(item)))(preset);
            let latest: string | undefined;
            if (preset.source.kind === "npm") latest = await (deps.fetchLatest ?? fetchAdapterLatest)(preset.source.package).catch(() => undefined);
            getAcpContext().log.info(`[acp-agents] ${preset.displayName} 已安装到受管位 v${result.version}`);
            return reply(c, { ...result, latest, note: "安装完成。重启 seedagent 后 acp_* 工具表才会更新。" }, 201);
        } catch (error) {
            const reason = error instanceof AdapterInstallError ? `${error.message}${error.stderrTail ? `\n${error.stderrTail}` : ""}` : error instanceof Error ? error.message : String(error);
            getAcpContext().log.warn(`[acp-agents] ${preset.displayName} 安装失败：${reason}`);
            return fail(c, reason, 500);
        } finally {
            routeInstalling.delete(preset.id);
        }
    });

    const logFile = deps.logPath ?? debugLogPath;
    /** 已知 alias 白名单：内置预设 + 已配置或已登记的自定义 alias（防任意路径遍历与未知目标）。 */
    const resolveKnownAlias = async (c: Context): Promise<string | Response> => {
        const id = c.req.param("id") ?? "";
        if (!id) return fail(c, "缺少 agent id", 404);
        if (AGENT_PRESETS.some((item) => item.id === id)) return id;
        const rawAgents = loadConfig().agents;
        const configured = rawAgents && typeof rawAgents === "object" && !Array.isArray(rawAgents) ? Object.keys(rawAgents) : [];
        if (configured.includes(id)) return id;
        const runtime = getAcpRuntime();
        const pool = runtime ? await runtime.pool().catch(() => undefined) : undefined;
        if (pool?.has(id)) return id;
        const choices = [...new Set([...AGENT_PRESETS.map((item) => item.id), ...configured, ...(pool?.aliases() ?? [])])];
        return fail(c, `未知的 agent「${id}」（可选：${choices.join("、")}）`, 404);
    };

    app.post("/agents/:id/test", async (c) => {
        const alias = await resolveKnownAlias(c);
        if (alias instanceof Response) return alias;
        if (routeTesting.has(alias)) {
            return fail(c, `${alias} 正在测试连接中，请稍候。`, 409);
        }
        routeTesting.add(alias);
        try {
            const result = await (deps.testAgent ?? probeAcpAgentConnection)(alias);
            return reply(c, result);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            getAcpContext().log.warn(`[acp-agents] ${alias} 连通性测试失败：${message}`);
            return fail(c, message, 500);
        } finally {
            routeTesting.delete(alias);
        }
    });

    app.post("/agents/:id/restart", async (c) => {
        const alias = await resolveKnownAlias(c);
        if (alias instanceof Response) return alias;
        try {
            if (deps.restartAgent) {
                await deps.restartAgent(alias);
                return reply(c, { restarted: true, alias });
            }
            const res = await restartAcpAgentSlot(alias);
            if (!res.ok) return fail(c, res.message, res.status);
            return reply(c, { restarted: true, alias });
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            getAcpContext().log.warn(`[acp-agents] ${alias} 重启连接失败：${message}`);
            return fail(c, message, 500);
        }
    });

    app.get("/agents/:id/log", async (c) => {
        const alias = await resolveKnownAlias(c);
        if (alias instanceof Response) return alias;
        const path = logFile(alias);
        const parsedBytes = Number(c.req.query("bytes"));
        const bytes = Math.min(Math.max(Number.isFinite(parsedBytes) && parsedBytes > 0 ? Math.floor(parsedBytes) : 64 * 1024, 256), 1024 * 1024);
        try {
            const tail = createDebugLog(path).readTail(bytes);
            if (!tail) return fail(c, `还没有日志内容。日志需要先打开：在扩展配置里设 "debugLog": true，然后调用一次该 agent。`, 404);
            return reply(c, { path, tail });
        } catch (error) {
            return fail(c, `读取调试日志失败：${error instanceof Error ? error.message : String(error)}`, 500);
        }
    });

    app.delete("/agents/:id/log", async (c) => {
        const alias = await resolveKnownAlias(c);
        if (alias instanceof Response) return alias;
        try {
            createDebugLog(logFile(alias)).clear();
            return reply(c, { cleared: true });
        } catch (error) {
            return fail(c, `清空调试日志失败：${error instanceof Error ? error.message : String(error)}`, 500);
        }
    });

    /**
     * GET /sessions/:sessionId/traces/:subId?offset=N — 只读读取 ACP 轨迹侧车（独立于 subagents 扩展启用状态）
     */
    app.get("/sessions/:sessionId/traces/:subId", async (c) => {
        try {
            const sessionId = c.req.param("sessionId")!;
            const subId = c.req.param("subId")!;
            const dir = acpTraceSessionsDir(sessionId);
            if (!dir) return fail(c, "No ACP traces for this session", 404);
            const metaOnly = c.req.query("metaOnly") === "1";
            const rawLive = getLiveAcpTraceStatus(subId);
            const live = rawLive && (!rawLive.sessionId || rawLive.sessionId === sessionId) ? rawLive : undefined;
            const runtimeMeta = {
                ...(live?.model ? { model: live.model } : {}),
                ...(live?.thoughtLevel ? { thoughtLevel: live.thoughtLevel } : {}),
                ...(live?.mode ? { mode: live.mode } : {}),
            };
            if (metaOnly && live?.sessionId === sessionId) {
                return reply(c, {
                    subagentSessionId: subId,
                    status: live.status,
                    done: live.done,
                    ...runtimeMeta,
                });
            }
            if (!existsSync(dir)) return fail(c, "No ACP traces for this session", 404);

            const findTraceFile = (): string | undefined => {
                let names: string[];
                try {
                    names = readdirSync(dir);
                } catch {
                    return undefined;
                }
                const escapedSubId = subId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
                const exactPattern = new RegExp(`^\\d+_${escapedSubId}\\.jsonl$`);
                const found = names
                    .filter((f) => exactPattern.test(f))
                    .sort()
                    .pop();
                return found ? join(dir, found) : undefined;
            };
            const tracePath = findTraceFile();
            if (!tracePath) return fail(c, "ACP trace not found", 404);

            if (metaOnly && live) {
                return reply(c, {
                    subagentSessionId: subId,
                    status: live.status,
                    done: live.done,
                    ...runtimeMeta,
                });
            }

            const offset = metaOnly ? 0 : Math.max(0, parseInt(c.req.query("offset") || "0", 10) || 0);
            const entries: unknown[] = [];
            let total = 0;
            let lastAssistantStopReason: string | undefined;
            try {
                const rl = createInterface({
                    input: createReadStream(tracePath, { encoding: "utf-8" }),
                    crlfDelay: Infinity,
                });
                for await (const line of rl) {
                    if (!line.trim()) continue;
                    let parsed: unknown;
                    try {
                        parsed = JSON.parse(line);
                    } catch {
                        continue;
                    }
                    if (parsed && typeof parsed === "object" && (parsed as { kind?: unknown }).kind === "entry") {
                        const msg = (parsed as { message?: { role?: unknown; stopReason?: unknown } }).message;
                        if (msg?.role === "assistant" && typeof msg.stopReason === "string") {
                            lastAssistantStopReason = msg.stopReason;
                        }
                        if (metaOnly) continue;
                        if (total++ < offset) continue;
                        entries.push(parsed);
                    }
                }
            } catch (err) {
                if ((err as NodeJS.ErrnoException).code === "ENOENT") return fail(c, "ACP trace not found", 404);
                throw err;
            }
            const fallbackStatus =
                lastAssistantStopReason === "error"
                    ? "error"
                    : lastAssistantStopReason === "aborted"
                      ? "aborted"
                      : "completed";
            if (metaOnly) {
                return reply(c, {
                    subagentSessionId: subId,
                    status: fallbackStatus,
                    done: true,
                });
            }
            return reply(c, {
                sessionId,
                subagentSessionId: subId,
                file: basename(tracePath),
                total,
                entries,
                status: live?.status ?? fallbackStatus,
                done: live ? live.done : true,
                ...runtimeMeta,
            });
        } catch (err: unknown) {
            return fail(c, err instanceof Error ? err.message : String(err), 500);
        }
    });

    return app;
}
