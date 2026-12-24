import * as http from "node:http";
import * as https from "node:https";
import * as tls from "node:tls";
import { isIP, type Socket } from "node:net";
import { once } from "node:events";
import { Readable } from "node:stream";
import { createGunzip, createInflate, createBrotliDecompress } from "node:zlib";
import type { FetchConfig } from "./config.js";
import { bareHostname, FetchFailure, parseTarget, validateTarget, type ResolveHost } from "./network.js";

const MAX_REDIRECTS = 5;
const HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    Accept: "text/html,application/xhtml+xml,application/json,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.7",
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    "Accept-Encoding": "gzip, deflate, br",
};
export type PageResponse = { response: Response; finalUrl: string };
export type FetchPage = (url: URL, config: FetchConfig, signal: AbortSignal) => Promise<PageResponse>;

function request(url: URL, options: https.RequestOptions): Promise<http.IncomingMessage> {
    const client = url.protocol === "https:" ? https : http;
    return new Promise((resolve, reject) => {
        const req = client.request(url, options, resolve);
        req.once("error", reject);
        req.once("close", () => reject(new FetchFailure("Connection closed before response")));
        req.once("upgrade", (_response, socket) => { socket.destroy(); reject(new FetchFailure("Protocol upgrade is not supported")); });
        req.end();
    });
}

function proxyAuth(proxy: URL): Record<string,string> {
    if (!proxy.username && !proxy.password) return {};
    const credentials = decodeURIComponent(proxy.username) + ":" + decodeURIComponent(proxy.password);
    return { "Proxy-Authorization": "Basic " + Buffer.from(credentials).toString("base64") };
}
function tieSocketToAbort(socket: Socket, signal: AbortSignal): void {
    const abort = () => socket.destroy();
    if (signal.aborted) { abort(); return; }
    signal.addEventListener("abort", abort, { once: true });
    socket.once("close", () => signal.removeEventListener("abort", abort));
}

/** CONNECT is only used for an HTTPS target; the proxy may itself use TLS. */
function openTunnel(proxy: URL, authority: string, signal: AbortSignal): Promise<Socket> {
    const client = proxy.protocol === "https:" ? https : http;
    return new Promise((resolve, reject) => {
        const req = client.request(new URL(proxy.origin), {
            method: "CONNECT", path: authority, agent: false, signal, rejectUnauthorized: true,
            headers: { Host: authority, ...proxyAuth(proxy) },
        });
        req.once("error", reject);
        req.once("close", () => reject(new FetchFailure("Proxy connection closed")));
        req.once("connect", (response, socket, head) => {
            if (response.statusCode !== 200) {
                socket.destroy();
                reject(new FetchFailure(`Proxy CONNECT failed (HTTP ${response.statusCode ?? 502})`));
                return;
            }
            // CONNECT has detached this socket from ClientRequest's AbortSignal.
            // Explicitly tear it down on cancellation, including during the origin TLS handshake.
            tieSocketToAbort(socket, signal);
            if (head.length) socket.unshift(head);
            socket.once("error", () => {});
            resolve(socket);
        });
        // A non-CONNECT HTTP response from a malformed proxy must not leave a request waiting indefinitely.
        req.once("response", response => { response.destroy(); reject(new FetchFailure("Invalid proxy CONNECT response")); });
        req.end();
    });
}

async function viaProxy(target: URL, proxy: URL, signal: AbortSignal): Promise<http.IncomingMessage> {
    if (target.protocol === "http:") {
        // Conventional absolute-form request, including the real target Host. No
        // origin Authorization/Cookie is ever supplied by this extension.
        return request(new URL(proxy.origin), {
            method: "GET", path: target.href, headers: { ...HEADERS, Host: target.host, ...proxyAuth(proxy) },
            agent: false, signal, rejectUnauthorized: true,
        });
    }
    const hostname = bareHostname(target);
    const authority = target.hostname + ":" + (target.port || "443");
    const tunnel = await openTunnel(proxy, authority, signal);
    try {
        const secure = tls.connect({
            socket: tunnel, servername: isIP(hostname) ? undefined : hostname,
            rejectUnauthorized: true,
            checkServerIdentity: (_name, cert) => tls.checkServerIdentity(hostname, cert),
        });
        tieSocketToAbort(secure, signal);
        try {
            await once(secure, "secureConnect", { signal });
            // No Agent is supplied: ClientRequest uses this verified, already-encrypted socket.
            return await request(target, {
                method: "GET", headers: HEADERS, signal,
                createConnection: () => secure, rejectUnauthorized: true,
            });
        } catch (error) {
            secure.destroy();
            throw error;
        }
    } catch (error) {
        tunnel.destroy();
        throw error;
    }
}

function toResponse(raw: http.IncomingMessage): Response {
    const status = raw.statusCode ?? 502;
    const headers = new Headers();
    for (const [key, value] of Object.entries(raw.headers)) {
        if (Array.isArray(value)) for (const item of value) headers.append(key, item);
        else if (typeof value === "string") headers.set(key, value);
    }
    const init = { status, statusText: http.STATUS_CODES[status] ?? "", headers };
    if ([204, 205, 304].includes(status)) { raw.destroy(); return new Response(null, init); }
    // Node HTTP clients do not automatically decompress. Bound the decoded body in
    // readBoundedBody, and destroy the raw socket when the consumer cancels.
    let stream: Readable = raw;
    if (status >= 200 && status < 300) {
        const encoding = (headers.get("content-encoding") ?? "identity").trim().toLowerCase();
        const decoder = encoding === "gzip" || encoding === "x-gzip" ? createGunzip()
            : encoding === "deflate" ? createInflate()
            : encoding === "br" ? createBrotliDecompress() : undefined;
        if (decoder) {
            stream = raw.pipe(decoder);
            raw.once("error", error => decoder.destroy(error));
            decoder.once("close", () => raw.destroy());
        } else if (encoding !== "identity" && encoding !== "") {
            raw.destroy();
            throw new FetchFailure("Unsupported content encoding");
        }
    }
    const body = Readable.toWeb(stream, { strategy: {
        highWaterMark: 64 * 1024, size: (chunk: Uint8Array) => chunk.byteLength,
    } }) as ReadableStream<Uint8Array>;
    return new Response(body, init);
}

async function requestHop(target: URL, config: FetchConfig, signal: AbortSignal, resolve?: ResolveHost): Promise<Response> {
    const addresses = await validateTarget(target, config.mode === "direct" && config.allowPrivateNetwork, signal, resolve);
    if (signal.aborted) throw signal.reason;
    let raw: http.IncomingMessage;
    try {
        if (config.mode === "proxy") {
            // A deliberately configured, trusted proxy resolves the target hostname
            // itself. Local DNS preflight does not guarantee that remote answer;
            // no private/local target option is available in proxy mode.
            if (!config.proxyUrl) throw new FetchFailure("Proxy is not configured");
            raw = await viaProxy(target, new URL(config.proxyUrl), signal);
        } else {
            const pinned = addresses[0]!;
            raw = await request(target, {
                method: "GET", headers: HEADERS, agent: false, signal, rejectUnauthorized: true,
                lookup: (_hostname, opts, callback) => {
                    if (typeof opts === "object" && opts.all) callback(null, addresses);
                    else callback(null, pinned.address, pinned.family);
                },
            });
        }
    } catch (error) {
        if (signal.aborted || error instanceof FetchFailure) throw error;
        // Do not include raw socket/TLS errors, which can contain proxy configuration.
        throw new FetchFailure(config.mode === "proxy" ? "Proxy request failed" : "Network request failed");
    }
    try { return toResponse(raw); }
    catch (error) { raw.destroy(); throw error; }
}

export function createPageFetcher(resolve?: ResolveHost): FetchPage {
    return async (url, config, signal) => {
        let target = parseTarget(url);
        for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
            const response = await requestHop(target, config, signal, resolve);
            if (![301, 302, 303, 307, 308].includes(response.status)) return { response, finalUrl: target.href };
            // Never consume a redirect body; close the hop, validate the next URL and DNS independently.
            void response.body?.cancel().catch(() => {});
            if (hop === MAX_REDIRECTS) throw new FetchFailure("Too many redirects");
            const location = response.headers.get("location");
            if (!location) throw new FetchFailure("Redirect location missing");
            let next: URL;
            try { next = new URL(location, target); }
            catch { throw new FetchFailure("Invalid redirect URL"); }
            target = parseTarget(next);
        }
        throw new FetchFailure("Too many redirects");
    };
}
export const fetchPage = createPageFetcher();
