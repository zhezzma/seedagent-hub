/**
 * status 扩展的载荷组装面（扩展自有模块，不归会话层）。
 *
 * 载荷 = 服务端拼好的展示行数组（lines: string[]），客户端 tooltip 只做纯渲染
 * ——数据拼接（token 统计 / 模型与思考等级 / CPU·内存·磁盘系统行）全部在服务端
 * 完成（用户裁决：客户端零拼接逻辑，文案跟着服务端走）。
 *
 * 三路推送线（ext.status_state 事件：afterResponse 推送线 / attach 快照线 /
 * run_end·compaction_end 观察者线）共用本组装器，防口径分叉。各数据段受
 * extensions.status.display 显示开关控制（config.ts，设置表单可调）。
 *
 * 数据口径（原 usage 扩展逐字保留的部分）：
 * - 总账：官方 pi.usage 文档（UsageDoc）models + tools 两族桶累加（含失败/中止
 *   尝试与压缩摘要尝试）；
 * - 上下文占用：分支内最近一条【有 usage】的 assistant 消息 input+output+cacheRead
 *   （provider 报账口径——官方总账是跨轮累计值，不能当当前上下文；压缩改写分支后
 *   无 assistant 消息 → null，显示 ?/window）；
 * - 窗口：当前会话模型 contextWindow（ModelBridge 查表）；
 * - percent：占用/窗口 四舍五入封顶 100；无窗口或无账时 null；
 * - autoCompactEnabled：agent 配置 compaction.enabled，无配置默认开。
 */
import type { EntryRecord, UsageState } from "@earendil-works/pi-durable";
import type { ExtensionContext } from "@seedagent/sdk";
import { DEFAULT_STATUS_DISPLAY, readStatusDisplayConfig } from "./config.js";
import type { SystemMetrics } from "./metrics.js";

export type StatusPayloadDeps = Pick<ExtensionContext, "config" | "log" | "models" | "agents">;

/** 冻结载荷形状（seedcode SessionStatus 契约，两仓同步）：展示行数组，纯渲染。 */
export interface SessionStatusPayload {
    lines: string[];
}

/** UsageDoc 总账 → 六项累计（models + tools 两族桶，缺省计数归零）。 */
export function sumUsageBuckets(usageState?: UsageState | null): { input: number; output: number; cacheRead: number; cacheWrite: number; reasoning: number; cost: number } {
    let input = 0;
    let output = 0;
    let cacheRead = 0;
    let cacheWrite = 0;
    let reasoning = 0;
    let cost = 0;
    for (const usage of [...Object.values(usageState?.models ?? {}), ...Object.values(usageState?.tools ?? {})]) {
        input += usage.input ?? 0;
        output += usage.output ?? 0;
        cacheRead += usage.cacheRead ?? 0;
        cacheWrite += usage.cacheWrite ?? 0;
        reasoning += usage.reasoning ?? 0;
        cost += usage.cost?.total ?? 0;
    }
    return { input, output, cacheRead, cacheWrite, reasoning, cost };
}

/** 分支条目 → 最近一条【有 usage】的 assistant 消息上下文占用（倒序扫，免全量遍历；
 *  无 usage 的 assistant 跳过不截断——中止 partial 可能无账，与原路由前向扫描口径
 *  逐字一致：最终取值 = 正向序最后一条有账 assistant）。 */
export function pickContextTokens(entries?: readonly EntryRecord[] | null): number | null {
    if (!entries) return null;
    for (let i = entries.length - 1; i >= 0; i--) {
        // EntryRecord.model[0] = 该条目的权威消息（assistant 条目即 AssistantMessage）
        const message = entries[i]?.model?.[0] as { role?: string; usage?: { input?: number; output?: number; cacheRead?: number } } | undefined;
        if (message?.role !== "assistant") continue;
        const usage = message.usage;
        if (!usage) continue;
        return (usage.input ?? 0) + (usage.output ?? 0) + (usage.cacheRead ?? 0);
    }
    return null;
}

/** provider/modelId → 当前会话模型（ModelBridge 查表）。路由侧已有会话感知回退的
 *  resolveSessionModel 不走这里；本 helper 供组装器内部用（无 ActiveSession 上下文）。 */
async function resolveContextWindowModel(
    models: StatusPayloadDeps["models"],
    provider?: string,
    modelId?: string,
): Promise<{ contextWindow: number } | undefined> {
    await models.ensureBuilt();
    if (!provider || !modelId) return undefined;
    return models.getModel(provider, modelId);
}

/** token 数 → 短格式（原 seedcode ChatHeader formatTokens 逐字迁移，服务端拼接口径）。 */
export function formatTokens(count: number): string {
    if (count < 1000) return count.toString();
    if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
    if (count < 1000000) return `${Math.round(count / 1000)}k`;
    if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
    return `${Math.round(count / 1000000)}M`;
}

/** token 统计行（原 seedcode buildUsageTip 逐字迁移；percent 原为整数，去掉无意义的 .0）。 */
function buildTokenLine(totals: ReturnType<typeof sumUsageBuckets>, contextTokens: number | null, contextWindow: number, autoCompactEnabled: boolean): string {
    const parts: string[] = [];
    if (totals.input) parts.push(`↑${formatTokens(totals.input)}`);
    if (totals.output) parts.push(`↓${formatTokens(totals.output)}`);
    // reasoning 是 output 的子集；非 0 时单独展示。仓内扩展：上游 TUI footer
    // 不展示 token 子集，此处维持既有 reasoning 展示口径（imageOutput 同为
    // output 子集，按同一口径不展示）。
    if (totals.reasoning) parts.push(`T${formatTokens(totals.reasoning)}`);
    if (totals.cacheRead) parts.push(`R${formatTokens(totals.cacheRead)}`);
    if (totals.cacheWrite) parts.push(`W${formatTokens(totals.cacheWrite)}`);
    if (totals.cost) parts.push(`$${totals.cost.toFixed(3)}`);

    const auto = autoCompactEnabled ? ` (自动)` : "";
    if (contextTokens !== null && contextWindow > 0) {
        const percent = Math.min(100, Math.round((contextTokens / contextWindow) * 100));
        parts.push(`${percent}%/${formatTokens(contextWindow)}${auto}`);
    } else if (contextWindow > 0) {
        parts.push(`?/${formatTokens(contextWindow)}${auto}`);
    }
    return parts.join(" ");
}

/** 模型与思考等级行（原客户端第二行拼接迁到服务端；off → 中文「关闭思考」）。 */
function buildModelLine(provider?: string, modelId?: string, thinkingLevel?: string): string {
    const modelLabel = provider && modelId ? `${provider}/${modelId}` : modelId || provider || "";
    if (!modelLabel) return "";
    if (thinkingLevel && thinkingLevel !== "off") return `${modelLabel} · ${thinkingLevel}`;
    if (thinkingLevel === "off") return `${modelLabel} · 关闭思考`;
    return modelLabel;
}

/** 系统资源行（启用段以「 · 」连接；采集失败的段缺席，全缺席 → 空行不显示）。 */
function buildSystemLine(metrics: SystemMetrics, display: { cpu: boolean; memory: boolean; disk: boolean }): string {
    const parts: string[] = [];
    if (display.cpu && metrics.cpuPercent !== null) parts.push(`CPU ${metrics.cpuPercent}%`);
    if (display.memory && metrics.memPercent !== null) parts.push(`内存 ${metrics.memPercent}%`);
    if (display.disk && metrics.diskPercent !== null) parts.push(`磁盘 ${metrics.diskPercent}%`);
    return parts.join(" · ");
}

/**
 * 三路共享组装器：gathered 各字段由调用方按各自上下文采集（推送线=钩子消息 +
 * AgentDoc、快照线=零激活读缝 + getSessionInfo、观察者线=ActiveSession 权威面），
 * 本函数做显示开关过滤 + 行拼接。空行（数据全缺席/开关全关）不进 lines。
 */
export async function buildStatusPayload(
    deps: StatusPayloadDeps,
    gathered: {
        usageState?: UsageState | null;
        contextTokens: number | null;
        provider?: string;
        modelId?: string;
        thinkingLevel?: string;
        metrics?: SystemMetrics | null;
        agentId?: string;
    },
): Promise<SessionStatusPayload> {
    const display = readStatusDisplayConfig(deps.config, deps.log) ?? DEFAULT_STATUS_DISPLAY;
    const model = await resolveContextWindowModel(deps.models, gathered.provider, gathered.modelId);
    const contextWindow = model?.contextWindow ?? 0;
    const config = gathered.agentId && deps.agents.has(gathered.agentId)
        ? (deps.agents.load(gathered.agentId) as { compaction?: { enabled?: boolean } })
        : undefined;
    const autoCompactEnabled = config?.compaction?.enabled ?? true;

    const lines: string[] = [];
    if (display.tokens) {
        const line = buildTokenLine(sumUsageBuckets(gathered.usageState), gathered.contextTokens, contextWindow, autoCompactEnabled);
        if (line) lines.push(line);
    }
    if (display.model) {
        const line = buildModelLine(gathered.provider, gathered.modelId, gathered.thinkingLevel);
        if (line) lines.push(line);
    }
    if (gathered.metrics && (display.cpu || display.memory || display.disk)) {
        const line = buildSystemLine(gathered.metrics, display);
        if (line) lines.push(line);
    }
    return { lines };
}
