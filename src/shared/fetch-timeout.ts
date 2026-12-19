/**
 * 为上游 fetch 叠加单次超时（保留外部 AbortSignal 中止传导，防 TCP 半开/静默挂死）。
 */
export function withFetchTimeout(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}
