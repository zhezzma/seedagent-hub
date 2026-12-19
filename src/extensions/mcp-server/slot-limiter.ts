/**
 * 轻量 FIFO 并发槽位限制器（供 mcp-server 的 shell/find/grep/ask_agent 与 codemode worker 池复用）。
 *
 * - 严格按排队顺序放行（FIFO），无排队且有空槽时走零分配快路径；
 * - 支持静态或动态并发上限（如 env 运行时调整）；
 * - 支持 AbortSignal 立即退出排队与等待超时（返回 "acquired" | "aborted" | "timeout"）；
 * - 排队计时器调用 `timer.unref?.()`，避免等待队列拖住进程退出。
 */

export type SlotAcquireOutcome = "acquired" | "aborted" | "timeout";

export interface SlotLimiter {
    acquire(signal?: AbortSignal, timeoutMs?: number): Promise<SlotAcquireOutcome>;
    release(): void;
    maxConcurrent(): number;
}

export function createSlotLimiter(
    maxConcurrent: number | (() => number),
    defaultWaitTimeoutMs: number = Number.POSITIVE_INFINITY,
): SlotLimiter {
    let active = 0;
    const waiters: Array<() => void> = [];

    const effectiveLimit = (): number => {
        const raw = typeof maxConcurrent === "function" ? maxConcurrent() : maxConcurrent;
        return Number.isFinite(raw) ? Math.max(1, Math.floor(raw)) : 1;
    };

    const admit = (): void => {
        const limit = effectiveLimit();
        while (waiters.length > 0 && active < limit) {
            active++;
            waiters.shift()?.();
        }
    };

    return {
        acquire(signal?: AbortSignal, timeoutMs: number = defaultWaitTimeoutMs): Promise<SlotAcquireOutcome> {
            if (signal?.aborted) return Promise.resolve("aborted");
            if (Number.isNaN(timeoutMs) || timeoutMs <= 0) {
                return Promise.resolve("timeout");
            }
            // 无排队且有空槽：零分配快路径直接授予，避免无谓创建 Promise/Timer/Listener
            if (waiters.length === 0 && active < effectiveLimit()) {
                active++;
                return Promise.resolve("acquired");
            }
            return new Promise((resolve) => {
                let settled = false;
                let timer: ReturnType<typeof setTimeout> | undefined;
                const settle = (outcome: SlotAcquireOutcome) => {
                    if (settled) return;
                    settled = true;
                    if (timer !== undefined) clearTimeout(timer);
                    signal?.removeEventListener("abort", onAbort);
                    const idx = waiters.indexOf(grant);
                    if (idx >= 0) waiters.splice(idx, 1);
                    resolve(outcome);
                };
                const grant = () => settle("acquired");
                const onAbort = () => settle("aborted");
                if (Number.isFinite(timeoutMs)) {
                    // Node setTimeout 超出 32 位有符号整数上限会静默回绕为 1ms，必须夹紧
                    const clampedMs = Math.min(Math.max(1, Math.round(timeoutMs)), 2_147_483_647);
                    timer = setTimeout(() => settle("timeout"), clampedMs);
                    // 后台排队不得拖住进程退出
                    timer.unref?.();
                }
                waiters.push(grant);
                signal?.addEventListener("abort", onAbort, { once: true });
                admit();
            });
        },
        release(): void {
            active = Math.max(0, active - 1);
            admit();
        },
        maxConcurrent: effectiveLimit,
    };
}
