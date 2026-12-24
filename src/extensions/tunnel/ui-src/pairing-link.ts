/** Compose a one-use pairing link only for the actual advertised host. */
export function pairingLink(base: string, code: string): string | undefined {
    if (!/^[A-Za-z0-9_-]{43}$/.test(code)) return undefined;
    try {
        const url = new URL(base);
        if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.hostname || url.username || url.password || url.search || url.hash) return undefined;
        url.hash = new URLSearchParams({ pair: code }).toString();
        return url.href;
    } catch { return undefined; }
}
