export interface PortLinkRow { port: number; localUrl: string | null; lanUrls: string[] }
function validatedUrl(value: string | null, port: number): URL | undefined {
    if (!value) return;
    try {
        const url = new URL(value);
        if (url.protocol === "http:" && !url.username && !url.password && !url.search && !url.hash && url.pathname === "/" && Number(url.port || 80) === port) return url;
    } catch { /* skip malformed URL */ }
}
function numericHost(host: string) { return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || /^\[[0-9a-f:]+\]$/i.test(host); }
function loopback(host: string) {
    // URL normalizes mapped IPv4 to canonical IPv6 hex segments.
    return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) || host === "localhost" || host === "localhost."
        || host === "[::1]" || /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/i.test(host);
}

/** Never invent a URL from an arbitrary gateway hostname. Only exact verified listener addresses. */
export function portAccessUrl(row: PortLinkRow, baseUrl: string, mobile: boolean): string | undefined {
    let gateway: URL;
    try { gateway = new URL(baseUrl); } catch { return; }
    const verifiedLan = row.lanUrls.map(value => validatedUrl(value, row.port)).filter((url): url is URL => Boolean(url && numericHost(url.hostname) && !loopback(url.hostname)));
    if (!mobile && loopback(gateway.hostname)) {
        const local = validatedUrl(row.localUrl, row.port);
        if (local && loopback(local.hostname)) return local.href;
        return verifiedLan[0]?.href;
    }
    const local = validatedUrl(row.localUrl, row.port);
    if (local && loopback(local.hostname)) return local.href;
    if (!numericHost(gateway.hostname)) return;
    return verifiedLan.find(url => url.hostname === gateway.hostname)?.href;
}
export type PreviewAddress = { url: string; relay?: true } | { error: "invalid" | "gateway" };

/** Browser navigation only. No request is made by the host/server. */
export function previewAddress(input: string, baseUrl: string, mobile: boolean): PreviewAddress {
    const text = input.trim();
    if (!text || /[\u0000-\u0020\u007f\\]/.test(text)) return { error: "invalid" };
    // A conventional bare host:port is convenient; anything with a scheme must
    // explicitly be HTTP(S). Never reinterpret javascript:, file:, data:, etc.
    const address = /^(?:localhost|\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:]+\]):\d+(?:[/?#]|$)/i.test(text)
        ? "http://" + text : text;
    if (!/^https?:\/\//i.test(address)) return { error: "invalid" };
    try {
        const url = new URL(address);
        if (!url.hostname || url.username || url.password) return { error: "invalid" };
        const gateway = new URL(baseUrl);
        if (url.origin === gateway.origin || (url.protocol === gateway.protocol && url.port === gateway.port
            && loopback(url.hostname) && loopback(gateway.hostname))) return { error: "gateway" };
        if (loopback(url.hostname) && (mobile || !loopback(gateway.hostname))) return { url: url.href, relay: true };
        return { url: url.href };
    } catch { return { error: "invalid" }; }
}
