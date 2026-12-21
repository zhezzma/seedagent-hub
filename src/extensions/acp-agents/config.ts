/**
 * config.ts — acp-agents 扩展配置。
 *
 * 配置落在 configManager 的 extensions.acp-agents 段；agents 是「别名 → 启动
 * 命令」的清单。命令一律 stdio 子进程（ACP 本地 agent 的唯一成熟传输，
 * 官方 introduction：「Local agents run as sub-processes ... JSON-RPC over
 * stdio」）。
 *
 * 清单 = 显式配置 + 内置预设（presets.ts）：agy / claude / codex 三个预设（受管安装位或 PATH 上探测到）
 * 探测到就自动启用，配置里的同别名条目是覆盖。没启用的原因（未安装 / 已禁用 / 配置
 * 无效）由 resolveAgents 一并给出——工具表、启动日志、设置卡都只认这一处。
 */
import { getAcpContext } from "./ctx.js";
import { AGENT_PRESETS, findExecutable, type AcpAgentPreset } from "./presets.js";
import { readAdapterStatus, type AdapterStatus } from "./installers/adapter-installer.js";
import type { AcpProtocol } from "./acp-sdk-runtime.js";

export const EXTENSION_NAME = "acp-agents";

/** 单个 ACP agent 的启动配置。 */
export interface AcpAgentConfig {
    /** 基于哪个内置预设（agy / claude / codex）：借它的启动命令与展示名，其余字段可覆盖。 */
    preset?: string;
    /**
     * 启动命令。缺省取预设的（别名是内置预设、或写了 preset）；写了就以它为准、不再做 PATH 探测。
     */
    command?: string;
    /** 命令参数。 */
    args?: string[];
    /** 额外环境变量（与 seedagent 进程环境合并）。 */
    env?: Record<string, string>;
    /** 缺省工作目录；工具未传 cwd 时使用。 */
    cwd?: string;
    /** 禁用该 agent（不进工具表）。 */
    disabled?: boolean;
    /**
     * 强制协议版本。缺省由 client 协商（优先 v2，对端不是 v2 时回退 v1）。
     * 双栈 agent 的 v2 模式出问题（v2 还是 Preview）时写 "v1" 绕开——不用改代码。
     */
    protocol?: AcpProtocol;
    /** 新开会话的默认模型 id 或显示名（单次调用显式传 model 时覆盖）；留空沿用 agent 自身默认。 */
    model?: string;
    /** 新开会话的默认思考深度 id 或显示名（如 low / medium / high / xhigh）；留空沿用 agent 自身默认。 */
    thoughtLevel?: string;
    /** 新开会话的默认模式 id 或显示名（如 default / accept-edits / plan，具体以 acp_status 探测结果为准）；留空沿用 agent 自身默认。 */
    mode?: string;
}

export interface AcpAgentsConfig {
    agents?: Record<string, AcpAgentConfig>;
    /** 单次 prompt 的墙钟上限（毫秒，默认 10 分钟）；超时发 session/cancel。 */
    promptTimeoutMs?: number;
    /** agent 会话闲置回收（毫秒，默认 30 分钟）：回收时向 agent 发 session/close；0 表示不回收。 */
    idleTimeoutMs?: number;
    /** 握手（拉起到 initialize 应答）的墙钟上限（毫秒，默认 60 秒）：agent 起来了却不应答（典型：等交互式登录）时不再挂死。 */
    handshakeTimeoutMs?: number;
    /** 一轮里多久没有任何更新算卡住（毫秒，默认 5 分钟）：超时发 session/cancel 并在结果里说明；0 表示不检测。 */
    stallTimeoutMs?: number;
    /** 别名组：同名工具把一个 prompt 交给组里的多个 agent（failover 按顺序换 / race 并行首个成功者胜）。 */
    groups?: Record<string, { agents: string[]; strategy?: AcpGroupStrategy }>;
    /** 记录每个 agent 的协议帧到 <DATA_DIR>/extension-data/acp-agents/logs/<alias>.log（排障用；默认关）。 */
    debugLog?: boolean;
    /** 权限请求策略：ask（默认，等价 reject_once——工具执行期间发不了 ask_question）/ allow（放行）/ reject（拒绝）。 */
    permission?: "ask" | "allow" | "reject";
}

export const DEFAULT_PROMPT_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 60 * 1000;
export const DEFAULT_STALL_TIMEOUT_MS = 5 * 60 * 1000;
export type AcpGroupStrategy = "failover" | "race";

/** 归一化超时配置：handshakeTimeoutMs 必须 > 0（<=0 或非法值回退默认）；其余超时非负有效数字才生效（0 表示关闭）。 */
export function resolveTimeouts(config: AcpAgentsConfig): {
    promptTimeoutMs: number;
    idleTimeoutMs: number;
    handshakeTimeoutMs: number;
    stallTimeoutMs: number;
} {
    const positive = (value: unknown, fallback: number): number =>
        typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
    const nonNegative = (value: unknown, fallback: number): number =>
        typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
    return {
        promptTimeoutMs: nonNegative(config.promptTimeoutMs, DEFAULT_PROMPT_TIMEOUT_MS),
        idleTimeoutMs: nonNegative(config.idleTimeoutMs, DEFAULT_IDLE_TIMEOUT_MS),
        handshakeTimeoutMs: positive(config.handshakeTimeoutMs, DEFAULT_HANDSHAKE_TIMEOUT_MS),
        stallTimeoutMs: nonNegative(config.stallTimeoutMs, DEFAULT_STALL_TIMEOUT_MS),
    };
}

/** 从 ConfigManager 读取扩展配置（缺省段返回空对象；超时归一化统一走 resolveTimeouts）。 */
export function loadConfig(): AcpAgentsConfig {
    const raw = getAcpContext().config.get<AcpAgentsConfig>();
    if (!isPlainObject(raw)) return {};
    return raw;
}

/** 解析后的启用项：连接池与工具的输入（command 必有）。 */
export interface ResolvedAcpAgent {
    command: string;
    args: string[];
    env?: Record<string, string>;
    cwd?: string;
    /** 展示名（来自预设；纯自定义命令没有）。 */
    displayName?: string;
    /** 强制协议版本（配置透传；缺省由 client 协商）。 */
    protocol?: AcpProtocol;
    /** 新开会话的默认模型（配置项，热生效）。 */
    model?: string;
    /** 新开会话的默认思考深度（配置项，热生效）。 */
    thoughtLevel?: string;
    /** 新开会话的默认模式（配置项，热生效）。 */
    mode?: string;
}

/** 没启用的 agent 与原因：disabled（配置关掉，不算问题）/ missing（预设的可执行文件不在 PATH 上）/ invalid（配置写错）。 */
export interface SkippedAgent {
    alias: string;
    reason: "disabled" | "missing" | "invalid";
    detail: string;
}

export interface ResolvedAgents {
    agents: Array<{ alias: string; config: ResolvedAcpAgent }>;
    skipped: SkippedAgent[];
}

/** 解析过程的日志出口：没装的预设走 info，配置写错走 warn。 */
export type ResolveAgentsLog = (level: "info" | "warn", line: string) => void;

export interface ResolveAgentsDeps {
    /** PATH 探测注入（测试）；缺省 findExecutable（读 process.env.PATH）。也用于安装状态探测的兜底。 */
    readonly findExecutable?: (name: string) => string | undefined;
    /** 安装状态探测注入（测试）；缺省 readAdapterStatus（受管安装位优先，其次 PATH）。 */
    readonly readAdapterStatus?: (preset: AcpAgentPreset) => AdapterStatus;
    /** 日志注入（测试）；缺省走 logger。 */
    readonly log?: ResolveAgentsLog;
}

// 类型写具名函数类型而不是 ResolveAgentsDeps["log"]：后者是可选字段，含 undefined，调用处会报「可能未定义」
const DEFAULT_LOG: ResolveAgentsLog = (level, line) => getAcpContext().log[level](line);

/**
 * 解析 agent 清单（按别名排序，工具表稳定）：
 * - 内置预设没有配置条目也参与探测（装了即启用）；同别名条目是覆盖；
 * - 命令继承自预设 → 必须在 PATH 上探测得到，否则 skipped(missing) 并记安装指引；
 *   显式写了 command 不探测（用户自己负责命令存在）；
 * - 自定义别名可写 preset: "<id>" 借预设的启动方式；既无 command 也无 preset、或 preset
 *   不存在 → skipped(invalid)。
 */
const RESERVED_TOOL_IDS = new Set(["status", "fanout", "login"]);
/** 别名 / 组名 → 工具名后缀清洗规则：所有非 `[a-zA-Z0-9_]` 字符统一替换为 `_`（例如 `front-end` → `acp_front_end`）。 */
export const sanitizeToolId = (id: string): string => id.replace(/[^a-zA-Z0-9_]/g, "_");
const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** 根据 alias 与扩展配置查找对应内置预设（内置同名预设优先，其次自定义别名配置的 preset 字段）。 */
export function findPresetForAlias(alias: string, config: AcpAgentsConfig = loadConfig()): AcpAgentPreset | undefined {
    const direct = AGENT_PRESETS.find((item) => item.id === alias);
    if (direct) return direct;
    const rawAgents = isPlainObject(config?.agents) ? config.agents : undefined;
    const entry = rawAgents?.[alias];
    if (isPlainObject(entry) && typeof entry.preset === "string") {
        return AGENT_PRESETS.find((item) => item.id === entry.preset);
    }
    return undefined;
}

export function resolveAgents(config: AcpAgentsConfig, deps: ResolveAgentsDeps = {}): ResolvedAgents {
    const find = deps.findExecutable ?? ((name: string) => findExecutable(name));
    const log = deps.log ?? DEFAULT_LOG;
    const presetById = new Map(AGENT_PRESETS.map((preset) => [preset.id, preset]));
    const rawAgents = isPlainObject(config?.agents) ? config.agents : {};
    const entries = new Map<string, { entry: unknown; preset?: AcpAgentPreset }>();
    for (const preset of AGENT_PRESETS) entries.set(preset.id, { entry: preset.id in rawAgents ? rawAgents[preset.id] : {}, preset });
    for (const [alias, entry] of Object.entries(rawAgents)) {
        if (entries.has(alias)) continue; // 与内置预设同名的条目已按覆盖处理
        const presetName = isPlainObject(entry) && typeof entry.preset === "string" ? entry.preset : undefined;
        entries.set(alias, { entry, preset: presetName !== undefined ? presetById.get(presetName) : undefined });
    }

    const usedToolIds = new Set<string>(RESERVED_TOOL_IDS);
    const result: ResolvedAgents = { agents: [], skipped: [] };
    for (const [alias, { entry: rawEntry, preset }] of [...entries].sort(([a], [b]) => a.localeCompare(b))) {
        if (!isPlainObject(rawEntry)) {
            const detail = "配置项必须是对象";
            result.skipped.push({ alias, reason: "invalid", detail });
            log("warn", `[acp-agents] agent「${alias}」配置无效：${detail}`);
            continue;
        }
        const entry = rawEntry as AcpAgentConfig;
        if (entry.disabled === true) {
            result.skipped.push({ alias, reason: "disabled", detail: "已禁用" });
            continue;
        }
        if (!alias.trim()) {
            const detail = "别名不能为空";
            result.skipped.push({ alias, reason: "invalid", detail });
            log("warn", `[acp-agents] agent「${alias}」配置无效：${detail}`);
            continue;
        }
        const sanitized = sanitizeToolId(alias);
        if (usedToolIds.has(sanitized)) {
            const detail = `工具名 acp_${sanitized} 与内置工具或其它别名冲突`;
            result.skipped.push({ alias, reason: "invalid", detail });
            log("warn", `[acp-agents] agent「${alias}」配置无效：${detail}`);
            continue;
        }
        if (entry.preset !== undefined && !preset) {
            const detail = `未知的 preset "${String(entry.preset)}"（可选：${AGENT_PRESETS.map((item) => item.id).join(" / ")}）`;
            result.skipped.push({ alias, reason: "invalid", detail });
            log("warn", `[acp-agents] agent「${alias}」配置无效：${detail}`);
            continue;
        }
        const explicitCommand = entry.command !== undefined ? (typeof entry.command === "string" ? entry.command.trim() : "") : undefined;
        if (entry.command !== undefined && !explicitCommand) {
            const detail = "command 必须是非空字符串";
            result.skipped.push({ alias, reason: "invalid", detail });
            log("warn", `[acp-agents] agent「${alias}」配置无效：${detail}`);
            continue;
        }
        const command = explicitCommand ?? preset?.command;
        if (!command) {
            const detail = "既没有 command 也没有 preset";
            result.skipped.push({ alias, reason: "invalid", detail });
            log("warn", `[acp-agents] agent「${alias}」配置无效：${detail}`);
            continue;
        }
        // 预设的探测：受管版本优先，其次 PATH / POSIX 兜底目录；保留探测到的绝对路径（Windows .cmd / ~/.local/bin 不再丢路径 ENOENT）
        let resolvedCommand = command;
        if (!explicitCommand && preset) {
            const status = (deps.readAdapterStatus ?? ((item: AcpAgentPreset) => readAdapterStatus(item, { findExecutable: find })))(preset);
            if (!status.installed) {
                const detail = `找不到 ${command}（${preset.displayName} 未安装？安装：${preset.install}）`;
                result.skipped.push({ alias, reason: "missing", detail });
                log("info", `[acp-agents] 内置 agent「${preset.displayName}」未启用：${detail}`);
                continue;
            }
            if (status.path) resolvedCommand = status.path;
        }
        usedToolIds.add(sanitized);
        // 自定义命令（无预设）没写 args 就是空参——不能对 preset 用非空断言；非数组安全回退并过滤非字符串项
        let resolvedArgs: string[];
        if (entry.args !== undefined) {
            if (Array.isArray(entry.args)) {
                resolvedArgs = entry.args.filter((item): item is string => typeof item === "string");
            } else {
                log("warn", `[acp-agents] agent「${alias}」的 args 必须是字符串数组，已忽略非数组配置`);
                resolvedArgs = preset ? [...preset.args] : [];
            }
        } else {
            resolvedArgs = preset ? [...preset.args] : [];
        }
        let resolvedEnv: Record<string, string> | undefined;
        if (entry.env !== undefined) {
            if (isPlainObject(entry.env)) {
                const filtered: Record<string, string> = {};
                let dropped = 0;
                for (const [key, value] of Object.entries(entry.env)) {
                    if (typeof value === "string") filtered[key] = value;
                    else dropped += 1;
                }
                if (dropped > 0) log("warn", `[acp-agents] agent「${alias}」的 env 含非字符串项，已忽略 ${dropped} 项`);
                if (Object.keys(filtered).length > 0) resolvedEnv = filtered;
            } else {
                log("warn", `[acp-agents] agent「${alias}」的 env 必须是键值对对象，已忽略非法配置`);
            }
        }
        let resolvedCwd: string | undefined;
        if (entry.cwd !== undefined) {
            if (typeof entry.cwd === "string" && entry.cwd.trim()) {
                resolvedCwd = entry.cwd.trim();
            } else {
                log("warn", `[acp-agents] agent「${alias}」的 cwd 必须是非空字符串，已忽略非法配置`);
            }
        }
        let resolvedProtocol: AcpProtocol | undefined;
        if (entry.protocol !== undefined) {
            if (entry.protocol === "v1" || entry.protocol === "v2") {
                resolvedProtocol = entry.protocol;
            } else {
                log("warn", `[acp-agents] agent「${alias}」的 protocol 只支持 "v1" 或 "v2"，已忽略 "${String(entry.protocol)}"`);
            }
        }
        const nonEmpty = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value.trim() : undefined);
        const defaultModel = nonEmpty(entry.model);
        const defaultThoughtLevel = nonEmpty(entry.thoughtLevel);
        const defaultMode = nonEmpty(entry.mode);
        result.agents.push({
            alias,
            config: {
                command: resolvedCommand,
                args: resolvedArgs,
                env: resolvedEnv,
                cwd: resolvedCwd,
                displayName: preset?.displayName,
                protocol: resolvedProtocol,
                ...(defaultModel ? { model: defaultModel } : {}),
                ...(defaultThoughtLevel ? { thoughtLevel: defaultThoughtLevel } : {}),
                ...(defaultMode ? { mode: defaultMode } : {}),
            },
        });
    }
    return result;
}

/** 启用中的 agent 清单（resolveAgents().agents，按别名排序）。 */
export function enabledAgents(config: AcpAgentsConfig = loadConfig(), deps: ResolveAgentsDeps = {}): ResolvedAgents["agents"] {
    return resolveAgents(config, deps).agents;
}

/** 解析后的别名组（按组名排序）。 */
export interface ResolvedGroup {
    name: string;
    agents: string[];
    strategy: AcpGroupStrategy;
}

/**
 * 解析别名组：成员必须都在启用清单里（没装的 agent 不能进组——否则组工具一调用就缺人），
 * 任一成员缺失或组为空 → 整组丢弃并 warn；组名与已有 agent 别名撞名 → 组丢弃（agent 条目优先）。
 */
export function resolveGroups(
    config: AcpAgentsConfig,
    resolved: Pick<ResolvedAgents, "agents" | "skipped">,
    log: (level: "info" | "warn", line: string) => void = (level, line) => getAcpContext().log[level](line),
): ResolvedGroup[] {
    const enabled = new Set(resolved.agents.map((agent) => agent.alias));
    const usedToolIds = new Set<string>([...RESERVED_TOOL_IDS, ...resolved.agents.map((agent) => sanitizeToolId(agent.alias))]);
    const skippedByAlias = new Map(resolved.skipped.map((item) => [item.alias, item.reason]));
    const rawGroups = isPlainObject(config?.groups) ? config.groups : {};
    const result: ResolvedGroup[] = [];
    for (const [name, group] of Object.entries(rawGroups).sort(([a], [b]) => a.localeCompare(b))) {
        if (!name.trim()) {
            log("warn", `[acp-agents] 别名组名称不能为空，组已忽略`);
            continue;
        }
        const sanitized = sanitizeToolId(name);
        if (enabled.has(name) || usedToolIds.has(sanitized)) {
            log("warn", `[acp-agents] 别名组「${name}」与已有工具名（acp_${sanitized}）冲突，组已忽略`);
            continue;
        }
        const rawMembers = isPlainObject(group) && Array.isArray(group.agents) ? group.agents.filter((alias): alias is string => typeof alias === "string") : [];
        const members = [...new Set(rawMembers)];
        const missing = members.filter((alias) => !enabled.has(alias));
        if (!members.length || missing.length) {
            const why = members.length
                ? `成员未启用：${missing.map((alias) => `「${alias}」（${skippedByAlias.get(alias) ?? "未配置"}）`).join("、")}`
                : "没有成员";
            log("warn", `[acp-agents] 别名组「${name}」已忽略：${why}`);
            continue;
        }
        usedToolIds.add(sanitized);
        const strategy = isPlainObject(group) && (group.strategy === "race" || group.strategy === "failover") ? group.strategy : "failover";
        result.push({ name, agents: members, strategy });
    }
    return result;
}
