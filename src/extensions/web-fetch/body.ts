export const DEFAULT_FETCH_TIMEOUT_MS = 30_000;
export const MIN_RAW_BODY_BYTES = 2 * 1024 * 1024;
/** 原始响应体硬封顶（4MB），防止大 maxLength 触发 safeMaxLength * 16 膨胀到 16MB 导致内存与解析压力。 */
export const MAX_RAW_BODY_BYTES = 4 * 1024 * 1024;

export function createAbortError(signal: AbortSignal): unknown {
    return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

export function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) {
        return Promise.reject(createAbortError(signal));
    }
    return new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(createAbortError(signal));
        signal.addEventListener("abort", onAbort, { once: true });
        promise.then(
            (value) => {
                signal.removeEventListener("abort", onAbort);
                resolve(value);
            },
            (err) => {
                signal.removeEventListener("abort", onAbort);
                reject(err);
            }
        );
    });
}

export async function readBoundedBody(
    response: Response,
    maxBytes: number,
    signal: AbortSignal,
    charset = "utf-8",
): Promise<{ text: string; truncated: boolean }> {
    if (signal.aborted) {
        throw createAbortError(signal);
    }

    if (!response.body) {
        const text = await raceWithAbort(response.text(), signal);
        const buf = Buffer.from(text, "utf-8");
        if (buf.byteLength > maxBytes) {
            return { text: buf.subarray(0, maxBytes).toString("utf-8"), truncated: true };
        }
        return { text, truncated: false };
    }

    const reader = response.body.getReader();
    let decoder: TextDecoder;
    try { decoder = new TextDecoder(charset); } catch { decoder = new TextDecoder("utf-8"); }
    let text = "";
    let receivedBytes = 0;
    let truncated = false;

    let onAbort: (() => void) | undefined;
    const abortPromise = new Promise<never>((_, reject) => {
        onAbort = () => {
            const reason = createAbortError(signal);
            reject(reason);
            void reader.cancel(reason).catch(() => {});
        };
        if (signal.aborted) {
            onAbort();
        } else {
            signal.addEventListener("abort", onAbort, { once: true });
        }
    });
    abortPromise.catch(() => {});

    try {
        while (true) {
            const { done, value } = await Promise.race([abortPromise, reader.read()]);
            if (signal.aborted) {
                throw createAbortError(signal);
            }
            if (done) {
                break;
            }
            if (!value || value.byteLength === 0) {
                continue;
            }

            const remaining = maxBytes - receivedBytes;
            if (value.byteLength > remaining) {
                if (remaining > 0) {
                    text += decoder.decode(value.subarray(0, remaining), { stream: true });
                    receivedBytes += remaining;
                }
                truncated = true;
                void reader.cancel().catch(() => {});
                break;
            }

            text += decoder.decode(value, { stream: true });
            receivedBytes += value.byteLength;
        }
        if (signal.aborted) {
            throw createAbortError(signal);
        }
        text += decoder.decode();
        return { text, truncated };
    } catch (err) {
        void reader.cancel(err).catch(() => {});
        throw err;
    } finally {
        if (onAbort) {
            signal.removeEventListener("abort", onAbort);
        }
        try {
            reader.releaseLock();
        } catch {
            // 流已取消或锁已释放时忽略
        }
    }
}
