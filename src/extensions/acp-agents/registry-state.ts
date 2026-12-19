/**
 * registry-state.ts — 运行态登记处：把 index.ts 建好的池子 / 登录会话交给 HTTP 路由与设置卡。
 *
 * 为什么要多这一层：HTTP 路由模块与工具入口（index.ts）解耦，避免路由直接 import index.ts 会把工具表、池子、进程钩子再建一份。这里只放一个进程级的
 * 「取运行态」的入口：index.ts 装载时登记，路由按需取；取不到（工具入口没加载 / 被禁用）
 * 时路由仍能给出安装状态与安装操作——那些不依赖池子。
 */
import type { AcpLoginSessions } from "./auth.js";
import type { AcpAgentInfo, AcpAuthMethod, AcpProtocol } from "./acp-sdk-runtime.js";
import { connectAcpAgent } from "./acp-client.js";
import { probeConnectionOptions, type AcpSessionOptions, type AcpSessionPool, type AcpSlotInfo } from "./session-pool.js";
import { writeCachedAgentOptions } from "./options-cache.js";
import { AGENT_PRESETS, type AcpAgentPreset } from "./presets.js";
import {
    findPresetForAlias,
    loadConfig,
    resolveAgents,
    resolveTimeouts,
    type AcpAgentsConfig,
    type ResolvedAgents,
    type ResolvedGroup,
} from "./config.js";
import { readAdapterStatus, type AdapterStatus, fetchAdapterLatest } from "./installers/adapter-installer.js";

export interface AcpRuntime {
    /** 取池子（异步：留给「工具入口晚于路由加载」的余量）。 */
    pool: () => Promise<AcpSessionPool>;
    /** 同步取已就绪池子（供同步渲染的设置表单读取当前连接/熔断态）。 */
    poolSync?: () => AcpSessionPool | undefined;
    loginSessions: () => Promise<AcpLoginSessions>;
}

let currentRuntime: AcpRuntime | undefined;

/** index.ts 装载时登记；传 undefined 清除（测试 / 卸载）。 */
export function setAcpRuntime(next: AcpRuntime | undefined): void {
    currentRuntime = next;
}

/** 取运行态；工具入口未加载时为 undefined。 */
export function getAcpRuntime(): AcpRuntime | undefined {
    return currentRuntime;
}

/** 一个内置预设（或同名配置）的完整状态：安装、是否启用、连接 / 会话。 */
export interface AcpAgentState {
    id: string;
    displayName: string;
    /** 启动命令（启用后池子实际用的；受管安装是绝对路径）。 */
    command?: string;
    args: string[];
    install: AdapterStatus & { source: AcpAgentPreset["source"]["kind"]; installCommand: string; loginCommand?: string };
    /** 远程最新版本（查询失败或缺省不查时缺省）。 */
    latest?: string;
    /** 没启用的原因（没装 / 已禁用 / 配置写错）。 */
    skippedReason?: string;
    /** 运行态（未连接过时缺省）。 */
    slot?: AcpSlotInfo;
    /** 调试日志是否开启（配置开关，全局）。 */
    debugLog: boolean;
}

export interface AcpRegistryState {
    agents: AcpAgentState[];
    groups: ResolvedGroup[];
    generatedAt: number;
}

export interface ReadRegistryStateDeps {
    readonly resolved?: ResolvedAgents;
    readonly groups?: ResolvedGroup[];
    readonly readStatus?: (preset: AcpAgentPreset) => AdapterStatus;
    readonly fetchLatest?: boolean;
    readonly slots?: () => AcpSlotInfo[];
    readonly debugLog?: boolean;
}

/** 汇总全部内置预设的状态（设置卡 / GET /state 共用）。fetchLatest 为真时逐个查 npm registry（慢，只在显式刷新时用）。 */
export async function readRegistryState(deps: ReadRegistryStateDeps = {}): Promise<AcpRegistryState> {
    const config = loadConfig();
    const resolved = deps.resolved ?? resolveAgents(config, { log: () => {} });
    const groups = deps.groups ?? [];
    const slotsByAlias = new Map((deps.slots ?? (() => []))().map((slot) => [slot.alias, slot]));
    const readStatus = deps.readStatus ?? ((preset: AcpAgentPreset) => readAdapterStatus(preset));
    // fetchLatest 开启时并行查询 npm registry，避免多个预设串行叠加超时
    const agents = await Promise.all(
        AGENT_PRESETS.map(async (preset): Promise<AcpAgentState> => {
            const status = readStatus(preset);
            const enabled = resolved.agents.find((agent) => agent.alias === preset.id);
            const skipped = resolved.skipped.find((item) => item.alias === preset.id);
            let latest: string | undefined;
            if (deps.fetchLatest && preset.source.kind === "npm") latest = await fetchAdapterLatest(preset.source.package);
            return {
                id: preset.id,
                displayName: preset.displayName,
                ...(enabled ? { command: enabled.config.command, args: enabled.config.args } : { args: [...preset.args] }),
                install: { ...status, source: preset.source.kind, installCommand: preset.install, ...(preset.login ? { loginCommand: preset.login } : {}) },
                ...(latest ? { latest } : {}),
                ...(skipped ? { skippedReason: skipped.detail } : {}),
                slot: slotsByAlias.get(preset.id),
                debugLog: deps.debugLog ?? config.debugLog === true,
            };
        }),
    );
    return { agents, groups, generatedAt: Date.now() };
}

/** 连通性测试结果：协议版本、agent 自述、可用登录方式与探测到的会话选项（模型 / 思考深度 / 模式）。 */
export interface AcpConnectionTestResult {
    protocol: AcpProtocol;
    agentInfo: AcpAgentInfo;
    authMethods: AcpAuthMethod[];
    needsAuth: boolean;
    options?: AcpSessionOptions;
}

/**
 * 测试指定 alias 的 ACP 连通性并顺带探测可用模型 / 思考深度 / 模式：
 * - 已登记在池子里 → 直接走 pool.testConnection（同时重置熔断、复用长连接并探测选项）；
 * - 未登记（例如刚在设置页装好、尚未重启服务）→ 对已安装的预设/配置做一次一次性握手 + 轻量 session/new 探测后立刻关闭子进程。
 */
export async function probeAcpAgentConnection(alias: string): Promise<AcpConnectionTestResult> {
    const config = loadConfig();
    const resolved = resolveAgents(config, { log: () => {} });
    let entry = resolved.agents.find((item) => item.alias === alias);
    // 被配置为 disabled: true 的预设或自定义别名：临时解除 disabled 后再解析，保留用户配置的 command / args / env / cwd / protocol
    if (!entry) {
        const rawAgents = config.agents && typeof config.agents === "object" && !Array.isArray(config.agents) ? config.agents : undefined;
        const rawEntry = rawAgents?.[alias];
        if (rawEntry && typeof rawEntry === "object" && !Array.isArray(rawEntry) && rawEntry.disabled === true) {
            const unmaskedConfig: AcpAgentsConfig = {
                ...config,
                agents: {
                    ...rawAgents,
                    [alias]: { ...rawEntry, disabled: false },
                },
            };
            entry = resolveAgents(unmaskedConfig, { log: () => {} }).agents.find((item) => item.alias === alias);
        }
    }
    const probeCwd = entry?.config.cwd || process.cwd();
    const runtime = getAcpRuntime();
    const pool = runtime ? await runtime.pool().catch(() => undefined) : undefined;
    if (pool?.has(alias)) {
        const info = await pool.testConnection(alias, { probeOptions: true, cwd: probeCwd });
        if (info.options) writeCachedAgentOptions(alias, info.options);
        // session/new 明确返回 -32000 → 必定需要登录；session/new 成功 → 已登录就绪；未探测出结果时退回 authMethods 非空提示
        const needsAuth = info.authRequired === true ? true : info.options !== undefined ? false : info.authMethods.length > 0;
        return {
            protocol: info.protocol,
            agentInfo: info.agentInfo,
            authMethods: info.authMethods,
            needsAuth,
            ...(info.options ? { options: info.options } : {}),
        };
    }
    let command = entry?.config.command;
    let args = entry?.config.args;
    const env = entry?.config.env;
    const cwd = entry?.config.cwd;
    const protocol = entry?.config.protocol;
    if (!command) {
        const preset = findPresetForAlias(alias, config);
        if (preset) {
            const status = readAdapterStatus(preset);
            if (!status.installed) {
                throw new Error(`${preset.displayName} 尚未安装，无法测试连接`);
            }
            command = status.path ?? preset.command;
            args = [...preset.args];
        }
    }
    if (!command) {
        throw new Error(`找不到 ${alias} 的启动命令，请先确认已安装`);
    }
    const { handshakeTimeoutMs } = resolveTimeouts(config);
    const connection = await connectAcpAgent({
        command,
        args: args ?? [],
        env,
        cwd,
        protocol,
        handshakeTimeoutMs,
    });
    try {
        const probe = await probeConnectionOptions(connection, probeCwd, Math.min(handshakeTimeoutMs, 15_000));
        if (probe.options) writeCachedAgentOptions(alias, probe.options);
        const needsAuth = probe.authRequired === true ? true : probe.options !== undefined ? false : connection.authMethods.length > 0;
        return {
            protocol: connection.protocol,
            agentInfo: connection.agentInfo,
            authMethods: connection.authMethods,
            needsAuth,
            ...(probe.options ? { options: probe.options } : {}),
        };
    } finally {
        await connection.close().catch(() => {});
    }
}

/** 重启指定 alias 的运行时连接并重置熔断。 */
export async function restartAcpAgentSlot(alias: string): Promise<{ ok: true } | { ok: false; status: 400 | 503; message: string }> {
    const runtime = getAcpRuntime();
    const pool = runtime ? await runtime.pool().catch(() => undefined) : undefined;
    if (!pool) {
        return { ok: false, status: 503, message: "ACP 运行时尚未启动，无法重启连接。" };
    }
    if (!pool.has(alias)) {
        return { ok: false, status: 400, message: `${alias} 尚未加载到当前运行时（如刚安装或刚启用，请重启服务后生效）。` };
    }
    await pool.restartSlot(alias);
    return { ok: true };
}
