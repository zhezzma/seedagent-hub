interface StreamBufferOptions {
    minChars: number;
    idleMs: number;
    idleMinChars?: number;
    onFlush: (text: string) => Promise<void>;
}

// 单个换行常出现在标题/正文之间，不应被视为可立即外发的强断句，
// 否则会把“汇款单\n正文”这类内容拆成极短首段。
const HARD_BOUNDARIES = new Set(['。', '！', '？', '!', '?', ';', '；']);

function findLastBoundaryIndex(text: string, boundarySet: Set<string>, maxExclusive: number): number {
    for (let index = Math.min(maxExclusive, text.length) - 1; index >= 0; index -= 1) {
        if (boundarySet.has(text[index])) {
            return index;
        }
    }
    return -1;
}

function splitStreamingChunk(text: string, minChars: number): { head: string; tail: string } {
    if (text.length < minChars) {
        return { head: '', tail: text };
    }

    const hardBoundaryIndex = findLastBoundaryIndex(text, HARD_BOUNDARIES, minChars);
    if (hardBoundaryIndex >= 0) {
        return {
            head: text.slice(0, hardBoundaryIndex + 1),
            tail: text.slice(hardBoundaryIndex + 1),
        };
    }

    return { head: '', tail: text };
}

function splitIdleChunk(text: string, idleMinChars: number): { head: string; tail: string } {
    if (text.length < idleMinChars) {
        return { head: '', tail: text };
    }

    const hardBoundaryIndex = findLastBoundaryIndex(text, HARD_BOUNDARIES, text.length);
    if (hardBoundaryIndex >= 0) {
        return {
            head: text.slice(0, hardBoundaryIndex + 1),
            tail: text.slice(hardBoundaryIndex + 1),
        };
    }

    return { head: '', tail: text };
}

function splitFinalChunk(text: string): { head: string; tail: string } {
    return { head: text, tail: '' };
}

export function createStreamBuffer({ minChars, idleMs, idleMinChars = 0, onFlush }: StreamBufferOptions) {
    let buffer = '';
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let flushChain = Promise.resolve();
    let cancelled = false;

    const clearIdleTimer = () => {
        if (idleTimer) {
            clearTimeout(idleTimer);
            idleTimer = null;
        }
    };

    const flush = async ({ mode = 'stream' }: { mode?: 'stream' | 'idle' | 'final' } = {}) => {
        if (cancelled || !buffer) {
            return;
        }

        while (buffer.length > 0) {
            const next = mode === 'final'
                ? splitFinalChunk(buffer)
                : mode === 'idle'
                    ? splitIdleChunk(buffer, idleMinChars)
                    : splitStreamingChunk(buffer, minChars);
            if (!next.head) {
                break;
            }
            buffer = next.tail;
            await onFlush(next.head);
            if (mode === 'stream') {
                break;
            }
        }
    };

    const enqueueFlush = (mode: 'stream' | 'idle' | 'final'): Promise<void> => {
        const run = flushChain.then(() => flush({ mode }));
        // 将串行链保活与单次错误传播解耦：前一次 onFlush 失败不会永久毒化后续 flush / cancel。
        flushChain = run.catch(() => undefined);
        return run;
    };

    const scheduleIdleFlush = () => {
        clearIdleTimer();
        idleTimer = setTimeout(() => {
            if (cancelled) {
                return;
            }
            void enqueueFlush('idle').catch(() => undefined);
        }, idleMs);
    };

    return {
        async push(chunk: string) {
            if (cancelled || !chunk) {
                return;
            }
            buffer += chunk;
            if (buffer.length >= minChars) {
                clearIdleTimer();
                await enqueueFlush('stream');
                if (!cancelled && buffer.length > 0) {
                    // 达到最小流式长度后若仍留有尾巴，需要重新挂 idle timer，
                    // 否则尾巴会一直悬在 buffer 中，直到下一个 chunk 或 finish 才能发出。
                    scheduleIdleFlush();
                }
                return;
            }
            scheduleIdleFlush();
        },
        /** 丢弃未外发的缓冲余量（流被整体替换/重试换稿时作废旧稿），不清除 cancelled 状态。 */
        clear() {
            clearIdleTimer();
            buffer = '';
        },
        async finish() {
            if (cancelled) {
                return;
            }
            clearIdleTimer();
            await enqueueFlush('final');
        },
        async cancel() {
            cancelled = true;
            buffer = '';
            clearIdleTimer();
            await flushChain;
        },
    };
}
