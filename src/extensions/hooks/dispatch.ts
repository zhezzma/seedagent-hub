/**
 * 事件分发（Task 4，spec §5.3「执行」编排线）：
 * listHooks → candidatesFor →（零候选即返回，resolve 不被调用）→ ctx.resolve()
 * → inScope 过滤 → 组装 HookInput → 逐字符串值过 createSessionRedactor 脱敏
 * （值级，非整体 JSON）→ 组装 env → Promise.all 并行 runHook →
 * 仅 PreToolUse 汇总 exit 2 / script 模式的 block 为拦截原因。
 *
 * 日志：每条钩子开始记 info（hook 名 = statusMessage || command，截到 100 字）；
 * 结束经 runner 的 onFinish 记——ok 用 info，其余（非零退出/超时/spawn-error/
 * 中止）用 warn 并附退出码、耗时与 stderr 首 500 字。
 * 日志与拦截决策都只读 outcome，不触碰进程——进程生死归 runner 管。
 */
import type { ExtensionContext } from "@seedagent/sdk";
import { candidatesFor, inScope } from "./matcher.js";
import { runHook, type HookOutcome } from "./runner.js";
import { listHooks } from "./store.js";
import type { HookConfig, HookEvent, HookInput } from "./types.js";

export type DispatchDeps = Pick<ExtensionContext, "config" | "log" | "host">;

/** dispatch 单次调用的上下文：resolve 由调用方惰性求作用域与 payload 字段。 */
export interface DispatchContext {
    event: HookEvent;
    toolName?: string;
    /** 有候选时才调用，用来求作用域和 payload（工具钩子里要读 doc，避开零钩子路径） */
    resolve: () => Promise<{ agentId?: string; sessionId?: string; cwd: string; fields: Partial<HookInput> }>;
    /** 中止类诊断码、ServerStart */
    forceBackground?: boolean;
    /** ServerStop */
    forceWait?: boolean;
    signal?: AbortSignal;
}

const HOOK_NAME_MAX = 100;
/** 拦截原因：stderr 去首尾空白后取前 2000 字符（spec §5.3）。 */
const STDERR_BLOCK_MAX = 2000;
/** warn 日志附带的 stderr 首 500 字符。 */
const STDERR_LOG_MAX = 500;

/** deep-walk：对每个字符串值并发过 redact 闭包（值级，非整体 JSON 替换），
 *  使单次 dispatchHooks 的全部脱敏自然命中 secret-vault 的在飞合并，且复用同一份可见性解析。 */
async function redactDeep(value: unknown, redactText: (text: string) => Promise<string>): Promise<unknown> {
    if (typeof value === "string") {
        return redactText(value);
    }
    if (Array.isArray(value)) {
        return Promise.all(value.map((item) => redactDeep(item, redactText)));
    }
    if (value !== null && typeof value === "object") {
        const entries = Object.entries(value);
        const values = await Promise.all(entries.map(([, item]) => redactDeep(item, redactText)));
        const out: Record<string, unknown> = {};
        for (let i = 0; i < entries.length; i++) {
            out[entries[i]![0]] = values[i];
        }
        return out;
    }
    return value;
}

/** hook 展示名：statusMessage 优先（它就是给服务端日志看的），缺省用 command；截到 100 字。 */
function hookName(hook: HookConfig): string {
    const name = hook.statusMessage || hook.command;
    return name.length > HOOK_NAME_MAX ? name.slice(0, HOOK_NAME_MAX) : name;
}

/** 拦截原因缺省文案（exit 2 无 stderr / block 空 reason 共用）。 */
function defaultBlockReason(hook: HookConfig): string {
    return `钩子拦截了此操作：${(hook.statusMessage || hook.command).slice(0, STDERR_BLOCK_MAX)}`;
}

/** wait 判定：forceWait 恒等；forceBackground 次之；否则按条目（仅 shell 模式的 background 生效）。 */
function waitFlag(hook: HookConfig, ctx: DispatchContext): boolean {
    if (ctx.forceWait) return true;
    if (ctx.forceBackground) return false;
    return !(hook.runMode === "shell" && hook.background);
}

/** 钩子结束日志（经 runner 的 onFinish 回调，wait 与否都会被调一次；
 *  background outcome 只出现在 dispatch 的返回值上，onFinish 收到的恒是进程真实收尾）。 */
function logFinish(
    log: DispatchDeps["log"],
    event: HookEvent,
    hook: HookConfig,
    agentId: string | undefined,
    wait: boolean,
    outcome: HookOutcome,
): void {
    const name = hookName(hook);
    if (outcome.kind === "ok") {
        log.info(`[hooks] ${event} 完成：${name}（${outcome.durationMs}ms）`, agentId);
        return;
    }
    if (outcome.kind === "background") return; // 理论不可达：onFinish 只在进程真实收尾时调
    if (outcome.kind === "block") {
        if (event === "PreToolUse" && wait) {
            const trimmed = outcome.reason.trim().slice(0, STDERR_BLOCK_MAX);
            const reason = trimmed !== "" ? trimmed : defaultBlockReason(hook);
            log.info(`[hooks] ${event} 已拦截：${reason}（${name}，${outcome.durationMs}ms）`, agentId);
        } else if (event !== "PreToolUse") {
            log.warn(`[hooks] ${event} 该事件不支持拦截，已忽略：${name}（${outcome.durationMs}ms）`, agentId);
        } else {
            log.warn(`[hooks] ${event} 后台运行不支持拦截，已忽略：${name}（${outcome.durationMs}ms）`, agentId);
        }
        return;
    }
    if (outcome.kind === "script-error") {
        const rawDetail = outcome.stack
            ? (outcome.stack.includes(outcome.message) ? outcome.stack : `${outcome.message}\n${outcome.stack}`)
            : outcome.message;
        const detail = rawDetail.slice(0, STDERR_LOG_MAX);
        log.warn(`[hooks] ${event} 脚本错误：${name}（${outcome.durationMs}ms）：${detail}`, agentId);
        return;
    }
    const detail = outcome.kind === "exit" ? `退出码 ${outcome.exitCode}` : outcome.kind;
    const stderr = outcome.kind === "exit" && outcome.stderr ? `：${outcome.stderr.slice(0, STDERR_LOG_MAX)}` : "";
    log.warn(`[hooks] ${event} 异常结束：${name}（${detail}，${outcome.durationMs}ms）${stderr}`, agentId);
}

/**
 * 分发一次钩子事件。
 */
export async function dispatchHooks(deps: DispatchDeps, ctx: DispatchContext): Promise<string | undefined> {
    const candidates = candidatesFor(listHooks(deps.config, deps.log), ctx.event, ctx.toolName);
    if (candidates.length === 0) return undefined;

    const { agentId, sessionId, cwd, fields } = await ctx.resolve();
    const scoped = candidates.filter((hook) => inScope(hook, agentId));
    if (scoped.length === 0) return undefined;

    const rawBase: {
        hook_event_name: HookEvent;
        cwd: string;
        session_id?: string;
        agent_id?: string;
    } = {
        hook_event_name: ctx.event,
        cwd,
        ...(sessionId !== undefined ? { session_id: sessionId } : {}),
        ...(agentId !== undefined ? { agent_id: agentId } : {}),
    };
    const rawEnv: Record<string, string> = {
        SEEDAGENT_HOOK_EVENT: ctx.event,
        ...(ctx.toolName !== undefined ? { SEEDAGENT_TOOL_NAME: ctx.toolName } : {}),
        ...(agentId !== undefined ? { SEEDAGENT_AGENT_ID: agentId } : {}),
        ...(sessionId !== undefined ? { SEEDAGENT_SESSION_ID: sessionId } : {}),
    };

    // 同一事件共享的元信息/fields/env 仅脱敏 1 次，且与每条 hook 独有的 hook_id/custom
    // 同批并发——先解析一次 agentId 的扩展可见性，避免每个字符串叶子重复查 extensionVisibility，
    // 同时所有 redact 落入同一在飞窗口，自然合并为单次凭据新鲜度检查。
    const redactText = await deps.host.contracts.createSessionRedactor(agentId);
    const [redactedBase, redactedFields, redactedEnv, perHookRedacted] = await Promise.all([
        redactDeep(rawBase, redactText) as Promise<typeof rawBase>,
        redactDeep(fields, redactText) as Promise<Partial<HookInput>>,
        redactDeep(rawEnv, redactText) as Promise<Record<string, string>>,
        Promise.all(scoped.map(async (hook) => {
            const [hookId, custom] = await Promise.all([
                redactText(hook.id),
                hook.custom !== undefined ? redactDeep(hook.custom, redactText) as Promise<Record<string, unknown>> : Promise.resolve(undefined),
            ]);
            return { hookId, custom };
        })),
    ]);

    const outcomes = await Promise.all(scoped.map((hook, index) => {
        const { hookId, custom } = perHookRedacted[index]!;
        const input: HookInput = {
            hook_event_name: redactedBase.hook_event_name,
            hook_id: hookId,
            cwd: redactedBase.cwd,
            ...(custom !== undefined ? { custom } : {}),
            ...(redactedBase.session_id !== undefined ? { session_id: redactedBase.session_id } : {}),
            ...(redactedBase.agent_id !== undefined ? { agent_id: redactedBase.agent_id } : {}),
            ...redactedFields,
        };

        const wait = waitFlag(hook, ctx);
        deps.log.info(`[hooks] ${ctx.event} 开始：${hookName(hook)}`, agentId);
        return runHook({
            hook,
            cwd,
            input,
            env: { ...redactedEnv },
            wait,
            signal: ctx.signal,
            onFinish: (outcome) => logFinish(deps.log, ctx.event, hook, agentId, wait, outcome),
        });
    }));

    if (ctx.event !== "PreToolUse") return undefined;

    // Promise.all 保序：outcomes[i] 对应 scoped[i]
    const reasons: string[] = [];
    for (const [index, outcome] of outcomes.entries()) {
        const hook = scoped[index]!;
        if (outcome.kind === "block") {
            const trimmed = outcome.reason.trim().slice(0, STDERR_BLOCK_MAX);
            reasons.push(trimmed !== "" ? trimmed : defaultBlockReason(hook));
            continue;
        }
        if (outcome.kind !== "exit" || outcome.exitCode !== 2) continue;
        const trimmed = outcome.stderr.trim().slice(0, STDERR_BLOCK_MAX);
        reasons.push(trimmed !== "" ? trimmed : defaultBlockReason(hook));
    }
    if (reasons.length === 0) return undefined;
    return reasons.join("\n");
}
