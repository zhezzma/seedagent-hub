/**
 * 钩子匹配：工具名 matcher（spec §5.2）与候选筛选、作用域判断。
 * 纯函数模块，无 IO。筛选路径的第一步（spec §5.3「开销」）——没有候选时
 * 调用方不得做任何额外工作。
 */

import { TOOL_EVENTS, type HookConfig, type HookEvent } from "./types.js";

const MATCHER_CACHE_LIMIT = 256;
/** matcher 字符串 → 预编译正则（null 表示空项，匹配所有工具）。 */
const compiledMatcherCache = new Map<string, RegExp | null>();

function compileMatcher(matcher: string): RegExp | null {
    const cached = compiledMatcherCache.get(matcher);
    if (cached !== undefined) return cached;
    const items = matcher.split(/[,|]/)
        .map((item) => item.trim())
        .filter((item) => item !== "");
    const compiled = items.length === 0
        ? null
        : new RegExp(
            `^(?:${items.map((item) =>
                // 先转义全部正则特殊字符，再把转义后的 \* 还原成 .*
                item.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\\\*/g, ".*"),
            ).join("|")})$`,
            "i",
        );
    if (compiledMatcherCache.size >= MATCHER_CACHE_LIMIT) {
        compiledMatcherCache.clear();
    }
    compiledMatcherCache.set(matcher, compiled);
    return compiled;
}

/**
 * matcher 与工具名匹配：按逗号或竖线拆分，去首尾空白，丢空项；
 * 每项整词匹配（^…$），不区分大小写，`*` 匹配任意字符（如 `mcp__github__*`）。
 * 拆完没有剩余项（含空串）视为匹配所有工具。
 */
export function matchesTool(matcher: string, toolName: string): boolean {
    const regex = compileMatcher(matcher);
    return regex === null || regex.test(toolName);
}

/**
 * 按事件筛候选：只看 enabled、event、matcher（spec §5.3 第 1 步，不看作用域）。
 * 工具事件按 toolName 过滤 matcher；非工具事件忽略 matcher 和 toolName。
 */
export function candidatesFor(
    hooks: readonly HookConfig[],
    event: HookEvent,
    toolName?: string,
): HookConfig[] {
    const isToolEvent = TOOL_EVENTS.has(event);
    return hooks.filter((hook) =>
        hook.enabled
        && hook.event === event
        && (!isToolEvent || matchesTool(hook.matcher, toolName ?? ""))
    );
}

/**
 * 作用域：agents 为 "*" 或包含当前 agentId（spec §5.2）。
 * agentId 为 undefined 时只有 "*" 在作用域内。
 */
export function inScope(hook: HookConfig, agentId: string | undefined): boolean {
    if (hook.agents === "*") {
        return true;
    }
    if (agentId === undefined) {
        return false;
    }
    return hook.agents.includes(agentId);
}
