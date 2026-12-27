/** Evenly spread N daily runs from local midnight; minute precision, 1–24 runs. */
export function timesForCount(count: number): string[] {
    const n = Number.isFinite(count) ? Math.max(1, Math.min(24, Math.trunc(count))) : 1;
    const times: string[] = [];
    for (let i = 0; i < n; i++) {
        const minutes = Math.round(i * 1440 / n);
        times.push(String(Math.floor(minutes / 60)).padStart(2, "0") + ":" + String(minutes % 60).padStart(2, "0"));
    }
    return times;
}

/** Preserve explicitly stored times unless the owner changes the daily count. */
export function plannedTimes(count: number, stored: readonly string[]): string[] {
    return count===stored.length&&stored.length ? [...stored] : timesForCount(count);
}
