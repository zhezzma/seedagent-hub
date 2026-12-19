// vendor 资产安装核心：tarball 下载（SSRF 防护 + 校验和防线）→ staging 暂存构建 → 原子顶替。
// 供 open-code-review / agent-desktop / sol-pi / superpowers 等按需安装器共用。
//
// 原子性约定：staging 固定放在 installDir 内（同卷 rename 才原子；放系统 tmp 可能
// 跨卷），载荷构建在 staging/<payloadName>，全部成功后同卷 rename 让位旧载荷 + 换入新载荷。
// 进程被杀会在 installDir 留下 .staging-* / .backup-* 残留，下次安装前统一清扫。
import { createHash, randomBytes } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import {
    chmodSync,
    createReadStream,
    createWriteStream,
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { writeFile } from "node:fs/promises";
import * as http from "node:http";
import * as https from "node:https";
import { BlockList, isIP } from "node:net";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import tar from "tar-stream";
import { renameWithWindowsRetryAsync } from "./atomic-write.js";
import { DEFAULT_NPM_REGISTRY, encodeNpmPackageName } from "./npm-spawn.js";

export { DEFAULT_NPM_REGISTRY, encodeNpmPackageName };

let configuredVendorRoot: string | undefined;
let configuredWarn: (msg: string) => void = (msg) => console.warn(msg);

/** Configure vendor root and logger from host ExtensionContext (`ctx.paths.vendorDir()` & `ctx.log`). */
export function configureVendorInstall(opts: { vendorRoot?: string; warn?: (msg: string) => void }): void {
    if (opts.vendorRoot) configuredVendorRoot = opts.vendorRoot;
    if (opts.warn) configuredWarn = opts.warn;
}

/** 元数据查询超时。 */
export const META_TIMEOUT_MS = 30_000;
/** tarball 下载超时（平台二进制可到几十 MB，放宽到 10 分钟）。 */
export const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
/** v16 §4.7.1: vendor 归档默认最大下载体积（150 MB 压缩）。 */
export const VENDOR_DOWNLOAD_MAX_BYTES = 150 * 1024 * 1024;
/** v16 §4.7.1: vendor 归档默认最大解压体积（400 MB 解压）。 */
export const VENDOR_DECOMPRESS_MAX_BYTES = 400 * 1024 * 1024;
/** vendor 归档默认最大文件条目数。 */
export const VENDOR_MAX_FILES = 20_000;
/** 下载重定向最大跳数。 */
const MAX_REDIRECTS = 5;

const BLOCKED_IPV4 = new BlockList();
for (const [net, prefix] of [
    ["0.0.0.0", 8],
    ["10.0.0.0", 8],
    ["100.64.0.0", 10], // CGNAT
    ["127.0.0.0", 8], // loopback
    ["169.254.0.0", 16], // link-local / cloud metadata
    ["172.16.0.0", 12], // RFC1918
    ["192.0.0.0", 24],
    ["192.0.2.0", 24], // TEST-NET-1
    ["192.168.0.0", 16], // RFC1918
    ["198.51.100.0", 24], // TEST-NET-2
    ["203.0.113.0", 24], // TEST-NET-3
    ["224.0.0.0", 4], // multicast
    ["240.0.0.0", 4], // reserved / broadcast
] as const) {
    BLOCKED_IPV4.addSubnet(net, prefix, "ipv4");
}

const BLOCKED_IPV6 = new BlockList();
for (const [net, prefix] of [
    ["::", 128], // unspecified
    ["::1", 128], // loopback
    ["::", 96], // IPv4-compatible IPv6
    ["64:ff9b:1::", 48], // NAT64 local-use
    ["2001:db8::", 32], // documentation
    ["fc00::", 7], // ULA
    ["fe80::", 10], // link-local
    ["ff00::", 8], // multicast
] as const) {
    BLOCKED_IPV6.addSubnet(net, prefix, "ipv6");
}

// RFC 2544 benchmarking range (198.18.0.0/15), commonly used as Fake-IP pool by TUN proxies.
// Blocked for raw IP literals, permitted only when returned by DNS for a real domain name.
const TUN_FAKE_IP_V4 = new BlockList();
TUN_FAKE_IP_V4.addSubnet("198.18.0.0", 15, "ipv4");

function parseIpv6Hextets(ip: string): number[] | undefined {
    const clean = ip.split("%")[0]!.toLowerCase();
    // Handle trailing dotted-quad IPv4 form (e.g. ::ffff:127.0.0.1)
    let work = clean;
    const lastColon = work.lastIndexOf(":");
    if (lastColon !== -1 && work.slice(lastColon + 1).includes(".")) {
        const v4 = work.slice(lastColon + 1).split(".").map(Number);
        if (v4.length !== 4 || v4.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return undefined;
        const hi = ((v4[0]! << 8) | v4[1]!).toString(16);
        const lo = ((v4[2]! << 8) | v4[3]!).toString(16);
        work = `${work.slice(0, lastColon)}:${hi}:${lo}`;
    }
    const halves = work.split("::");
    if (halves.length > 2) return undefined;
    const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
    const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
    const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
    if (missing < 0 || (halves.length === 1 && left.length !== 8)) return undefined;
    const parts = [...left, ...Array<string>(missing).fill("0"), ...right];
    if (parts.length !== 8) return undefined;
    const out: number[] = [];
    for (const part of parts) {
        if (!/^[0-9a-f]{1,4}$/.test(part)) return undefined;
        out.push(Number.parseInt(part, 16));
    }
    return out;
}

function hextetsToIpv4(hi: number, lo: number): string {
    return `${(hi >>> 8) & 0xff}.${hi & 0xff}.${(lo >>> 8) & 0xff}.${lo & 0xff}`;
}

/**
 * 判断 IP 地址是否属于禁止下载的内网/保留/回环/链路本地/CGNAT 地址段；
 * 会自动解包 IPv4-mapped (`::ffff:0:0/96`)、NAT64 (`64:ff9b::/96` & `64:ff9b:1::/48`)、
 * 6to4 (`2002::/16`)、Teredo (`2001:0::/32`) 与 IPv4-compatible (`::/96`)。
 */
export function isBlockedVendorIp(rawIp: string, opts?: { allowTunFakeIp?: boolean }): boolean {
    const trimmed = rawIp.trim().replace(/^\[|\]$/g, "").split("%")[0]!;
    const isBlockedV4 = (addr: string) =>
        BLOCKED_IPV4.check(addr, "ipv4") || (!opts?.allowTunFakeIp && TUN_FAKE_IP_V4.check(addr, "ipv4"));
    const family = isIP(trimmed);
    if (family === 4) {
        return isBlockedV4(trimmed);
    }
    if (family === 6) {
        if (BLOCKED_IPV6.check(trimmed, "ipv6")) return true;
        const h = parseIpv6Hextets(trimmed);
        if (!h) return true;
        // ::ffff:0:0/96 (IPv4-mapped)
        if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
            return isBlockedV4(hextetsToIpv4(h[6]!, h[7]!));
        }
        // ::/96 (IPv4-compatible)
        if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
            return isBlockedV4(hextetsToIpv4(h[6]!, h[7]!));
        }
        // 64:ff9b::/96 (NAT64 well-known)
        if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
            return isBlockedV4(hextetsToIpv4(h[6]!, h[7]!));
        }
        // 64:ff9b:1::/48 (NAT64 local-use — already blocked above, unwrap defensively)
        if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0x0001) {
            return true;
        }
        // 2002::/16 (6to4)
        if (h[0] === 0x2002) {
            return isBlockedV4(hextetsToIpv4(h[1]!, h[2]!));
        }
        // 2001:0::/32 (Teredo — client IPv4 is bitwise inverted in last 32 bits)
        if (h[0] === 0x2001 && h[1] === 0x0000) {
            return isBlockedV4(hextetsToIpv4(h[6]! ^ 0xffff, h[7]! ^ 0xffff));
        }
        return false;
    }
    return true;
}

interface ResolvedAddress {
    address: string;
    family: 4 | 6;
}

/** 校验下载 URL 的协议与目标 IP（含 DNS 解析全记录校验，防 SSRF 与 DNS rebinding）。 */
export async function assertSafeVendorUrl(
    urlStr: string,
    opts: { allowInsecureLoopback?: boolean } = {},
): Promise<{ url: URL; addresses: ResolvedAddress[] }> {
    let url: URL;
    try {
        url = new URL(urlStr);
    } catch {
        throw new Error(`无效的下载 URL: ${urlStr}`);
    }
    const bareHost = url.hostname.replace(/^\[|\]$/g, "");
    const ipFamily = isIP(bareHost);
    const isLoopbackLiteral =
        bareHost.toLowerCase() === "localhost" ||
        bareHost === "127.0.0.1" ||
        bareHost === "::1";

    if (url.protocol !== "https:") {
        if (!(opts.allowInsecureLoopback && url.protocol === "http:" && isLoopbackLiteral)) {
            throw new Error(`下载仅允许 HTTPS 协议: ${urlStr}`);
        }
    }
    if (url.username || url.password) {
        throw new Error(`下载 URL 不允许包含凭据: ${urlStr}`);
    }

    if (ipFamily === 4 || ipFamily === 6) {
        if (isBlockedVendorIp(bareHost) && !(opts.allowInsecureLoopback && isLoopbackLiteral)) {
            throw new Error(`下载目标 IP 被安全策略拒绝（禁止访问内网或保留地址）: ${bareHost}`);
        }
        return { url, addresses: [{ address: bareHost, family: ipFamily }] };
    }

    const records = await dnsLookup(bareHost, { all: true, verbatim: true });
    if (records.length === 0) {
        throw new Error(`下载域名 DNS 解析为空: ${bareHost}`);
    }
    const addresses: ResolvedAddress[] = [];
    for (const rec of records) {
        const fam: 4 | 6 = rec.family === 6 ? 6 : 4;
        if (isBlockedVendorIp(rec.address, { allowTunFakeIp: true }) && !(opts.allowInsecureLoopback && isLoopbackLiteral)) {
            throw new Error(`下载目标域名 ${bareHost} 解析到被拒绝的地址 ${rec.address}`);
        }
        addresses.push({ address: rec.address, family: fam });
    }
    return { url, addresses };
}

function stripSensitiveHeaders(headers: Record<string, string>): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers)) {
        const lower = k.toLowerCase();
        if (lower === "authorization" || lower === "cookie" || lower === "proxy-authorization") continue;
        out[k] = v;
    }
    return out;
}

async function secureHttpDownload(
    initialUrl: string,
    opts: {
        maxBytes: number;
        timeoutMs: number;
        label: string;
        headers?: Record<string, string>;
        allowInsecureLoopback?: boolean;
    },
): Promise<Buffer> {
    const deadline = Date.now() + opts.timeoutMs;
    let currentUrl = initialUrl;
    let reqHeaders: Record<string, string> = { ...(opts.headers ?? {}) };

    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
            throw new Error(`${opts.label} 下载超时（>${opts.timeoutMs}ms）`);
        }

        const { url, addresses } = await assertSafeVendorUrl(currentUrl, {
            allowInsecureLoopback: opts.allowInsecureLoopback,
        });
        const pinned = addresses[0]!;
        const client = url.protocol === "https:" ? https : http;

        const result = await new Promise<{ kind: "redirect"; location: string } | { kind: "body"; buf: Buffer }>(
            (resolvePromise, reject) => {
                let settled = false;
                const failOnce = (err: unknown) => {
                    if (settled) return;
                    settled = true;
                    reject(err);
                };

                const req = client.request(
                    url,
                    {
                        method: "GET",
                        headers: reqHeaders,
                        timeout: remainingMs,
                        // 固定使用已通过 SSRF 校验的解析结果，防止 DNS rebinding TOCTOU
                        lookup: (_hostname, lookupOpts, cb) => {
                            if (typeof lookupOpts === "object" && lookupOpts && lookupOpts.all) {
                                cb(null, addresses);
                            } else {
                                cb(null, pinned.address, pinned.family);
                            }
                        },
                    },
                    (res) => {
                        const status = res.statusCode ?? 0;
                        if (status >= 300 && status < 400 && status !== 304) {
                            const loc = res.headers.location;
                            res.resume();
                            if (!loc) {
                                failOnce(new Error(`下载重定向缺少 Location 头（HTTP ${status}）: ${currentUrl}`));
                                return;
                            }
                            if (settled) return;
                            settled = true;
                            resolvePromise({ kind: "redirect", location: loc });
                            return;
                        }
                        if (status < 200 || status >= 300) {
                            res.resume();
                            failOnce(new Error(`下载失败（HTTP ${status}）: ${currentUrl}`));
                            return;
                        }
                        const cl = res.headers["content-length"];
                        if (typeof cl === "string") {
                            const declared = Number(cl);
                            if (Number.isFinite(declared) && declared > opts.maxBytes) {
                                res.destroy();
                                failOnce(new Error(`${opts.label} 体积超出限制（${declared} > ${opts.maxBytes} 字节）`));
                                return;
                            }
                        }
                        const chunks: Buffer[] = [];
                        let total = 0;
                        res.on("data", (chunk: Buffer) => {
                            total += chunk.byteLength;
                            if (total > opts.maxBytes) {
                                res.destroy();
                                failOnce(new Error(`${opts.label} 体积超出限制（>${opts.maxBytes} 字节）`));
                                return;
                            }
                            chunks.push(chunk);
                        });
                        res.on("end", () => {
                            if (settled) return;
                            settled = true;
                            resolvePromise({ kind: "body", buf: Buffer.concat(chunks, total) });
                        });
                        res.on("error", failOnce);
                    },
                );

                req.on("timeout", () => {
                    req.destroy();
                    failOnce(new Error(`${opts.label} 下载超时（>${opts.timeoutMs}ms）`));
                });
                req.on("error", failOnce);
                req.end();
            },
        );

        if (result.kind === "body") return result.buf;
        if (hop === MAX_REDIRECTS) {
            throw new Error(`${opts.label} 重定向次数超过上限（${MAX_REDIRECTS}）: ${initialUrl}`);
        }
        const nextUrl = new URL(result.location, url);
        if (nextUrl.origin !== url.origin) {
            reqHeaders = stripSensitiveHeaders(reqHeaders);
        }
        currentUrl = nextUrl.toString();
    }

    throw new Error(`${opts.label} 重定向次数超过上限（${MAX_REDIRECTS}）: ${initialUrl}`);
}

/** SRI（integrity）字符串 → hash 算法名与期望 hex 值；支持 sha512（npm registry）与 sha256（GitHub 资产钉值）。 */
export function parseSri(integrity: string): { algorithm: "sha512" | "sha256"; expected: string } | undefined {
    const m = /^(sha512|sha256)-([A-Za-z0-9+/=]+)$/.exec(integrity);
    if (!m) return undefined;
    // sha512/256 的 SRI 值是 base64 编码的摘要，统一转 hex 比对
    return { algorithm: m[1] as "sha512" | "sha256", expected: Buffer.from(m[2]!, "base64").toString("hex") };
}

/** 直接给 hex 摘要的校验和（GitHub codeload 钉值场景，无 SRI base64 包装）。 */
export function hexToIntegrity(algorithm: "sha512" | "sha256", hex: string): string {
    return `${algorithm}-${Buffer.from(hex, "hex").toString("base64")}`;
}

/**
 * 下载 URL 为 Buffer。带 integrity 时按 SRI 校验字节，不匹配绝不返回（更不会落盘
 * 解压）——供应链防线，与来源（npm registry / GitHub codeload）无关。
 * 默认生产路径（`fetchImpl === fetch`）走内置 SSRF 防护下载器（HTTPS、手动重定向剥离
 * Authorization/Cookie、DNS 全记录校验 + IP 钉定、总超时与体积限制）；单元测试可注入
 * 自定义 `fetchImpl` 旁路网络。
 */
export async function downloadToBuffer(
    fetchImpl: typeof fetch,
    url: string,
    opts: {
        integrity?: string;
        timeoutMs?: number;
        maxBytes?: number;
        label: string;
        headers?: Record<string, string>;
        allowInsecureLoopback?: boolean;
    },
): Promise<Buffer> {
    const maxBytes = opts.maxBytes ?? VENDOR_DOWNLOAD_MAX_BYTES;
    const timeoutMs = opts.timeoutMs ?? DOWNLOAD_TIMEOUT_MS;
    let buf: Buffer;

    if (fetchImpl === globalThis.fetch) {
        buf = await secureHttpDownload(url, {
            maxBytes,
            timeoutMs,
            label: opts.label,
            headers: opts.headers,
            allowInsecureLoopback: opts.allowInsecureLoopback,
        });
    } else {
        const res = await fetchImpl(url, {
            headers: opts.headers,
            signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) throw new Error(`下载失败（HTTP ${res.status}）: ${url}`);
        const contentLengthHeader = res.headers?.get?.("content-length");
        if (contentLengthHeader) {
            const declared = Number(contentLengthHeader);
            if (Number.isFinite(declared) && declared > maxBytes) {
                await res.body?.cancel?.().catch(() => {});
                throw new Error(`${opts.label} 体积超出限制（${declared} > ${maxBytes} 字节）`);
            }
        }
        if (res.body && typeof res.body.getReader === "function") {
            const reader = res.body.getReader();
            const chunks: Uint8Array[] = [];
            let total = 0;
            try {
                while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    if (value) {
                        total += value.byteLength;
                        if (total > maxBytes) {
                            await reader.cancel().catch(() => {});
                            throw new Error(`${opts.label} 体积超出限制（>${maxBytes} 字节）`);
                        }
                        chunks.push(value);
                    }
                }
            } finally {
                reader.releaseLock?.();
            }
            buf = Buffer.concat(chunks, total);
        } else {
            const raw = Buffer.from(await res.arrayBuffer());
            if (raw.byteLength > maxBytes) {
                throw new Error(`${opts.label} 体积超出限制（${raw.byteLength} > ${maxBytes} 字节）`);
            }
            buf = raw;
        }
    }

    if (opts.integrity) {
        const sri = parseSri(opts.integrity);
        if (!sri) throw new Error(`${opts.label} 的 integrity 字段无法解析（仅支持 sha512/sha256 SRI）`);
        const actual = createHash(sri.algorithm).update(buf).digest("hex");
        if (actual !== sri.expected) throw new Error(`${opts.label} 校验失败（SRI ${sri.algorithm} 不匹配），已中止安装`);
    }
    return buf;
}

/** 下载并落盘到 dest（供 tar 解压使用；staging 内的临时文件，随 finally 清理）。 */
export async function downloadTarballToFile(
    fetchImpl: typeof fetch,
    url: string,
    dest: string,
    integrity: string | undefined,
    label: string,
): Promise<void> {
    const buf = await downloadToBuffer(fetchImpl, url, { integrity, label });
    await writeFile(dest, buf);
}

const WIN_RESERVED_DEVICE_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

function normalizeTarPath(raw: string): string[] {
    if (raw.includes("\0")) throw new Error(`tar 路径包含非法空字节: ${JSON.stringify(raw)}`);
    if (raw.includes("\\")) throw new Error(`tar 路径包含非法反斜杠: ${raw}`);
    if (raw.startsWith("/")) throw new Error(`tar 路径不允许绝对路径: ${raw}`);
    if (/^[A-Za-z]:/.test(raw)) throw new Error(`tar 路径不允许盘符前缀: ${raw}`);

    const parts = raw.split("/");
    while (parts.length > 0 && parts[0] === ".") parts.shift();
    const cleaned: string[] = [];
    for (const seg of parts) {
        if (seg === "" || seg === ".") continue;
        if (seg === "..") throw new Error(`tar 路径包含非法父目录跳转 "..": ${raw}`);
        if (seg.includes(":")) throw new Error(`tar 路径包含非法字符 ":"（拒绝 ADS/盘符）: ${raw}`);
        if (WIN_RESERVED_DEVICE_RE.test(seg)) throw new Error(`tar 路径包含 Windows 保留设备名: ${raw}`);
        if (/[. ]$/.test(seg)) throw new Error(`tar 路径段不允许以点或空格结尾: ${raw}`);
        cleaned.push(seg);
    }
    return cleaned;
}

function normalizeFilterPrefix(prefix: string | undefined): string[] | undefined {
    if (!prefix) return undefined;
    const segs = normalizeTarPath(prefix);
    return segs.length > 0 ? segs : undefined;
}

function matchesPrefixSegments(entrySegs: readonly string[], prefixSegs: readonly string[]): boolean {
    if (entrySegs.length < prefixSegs.length) return false;
    for (let i = 0; i < prefixSegs.length; i++) {
        if (entrySegs[i] !== prefixSegs[i]) return false;
    }
    return true;
}

export interface ExtractTarballOptions {
    stripComponents?: number;
    /** 限定仅解压匹配该前缀的子树（与 `subpath` 等价）。 */
    include?: string;
    /** 限定仅解压匹配该前缀的子树（与 `include` 等价）。 */
    subpath?: string;
    maxBytes?: number;
    maxFiles?: number;
}

/**
 * 纯 JS 安全解压 `.tar.gz` 到 `dest`（`tar-stream` + `createGunzip` + 字节限流）。
 *
 * 安全不变量：
 * - 总解压字节上限 400 MB、文件条目上限 20,000（防 gzip bomb / inode 耗尽）
 * - 拒绝符号链接、硬链接、设备节点、FIFO 等非普通文件/目录条目（应用 subpath 过滤后判定）
 * - 拒绝反斜杠、`..`、绝对路径、盘符、NTFS ADS (`:`)、Windows 保留设备名及尾部点/空格
 * - 检测大小写冲突与文件↔目录同名冲突（跨平台一致性）
 * - 严格校验目标路径不越界 `dest`
 */
export async function extractTarball(
    tarball: string | Buffer,
    dest: string,
    opts: ExtractTarballOptions = {},
): Promise<void> {
    if (!existsSync(dest) || !statSync(dest).isDirectory()) {
        throw new Error(`tar 解压目标目录不存在: ${dest}`);
    }
    const strip = opts.stripComponents ?? 1;
    const maxBytes = opts.maxBytes ?? VENDOR_DECOMPRESS_MAX_BYTES;
    const maxFiles = opts.maxFiles ?? VENDOR_MAX_FILES;
    const filterPrefix = normalizeFilterPrefix(opts.subpath ?? opts.include);
    const destResolved = resolve(dest);

    let streamBytes = 0;
    const byteLimiter = new Transform({
        transform(chunk: Buffer, _enc, cb) {
            streamBytes += chunk.byteLength;
            if (streamBytes > maxBytes) {
                cb(new Error(`tar 解压体积超出限制（>${maxBytes} 字节）`));
                return;
            }
            cb(null, chunk);
        },
    });

    const seenEntries = new Map<string, { kind: "file" | "dir"; exact: string }>();
    let fileCount = 0;
    const extract = tar.extract();

    const assertNoCollision = (relSegs: readonly string[], entryKind: "file" | "dir") => {
        // 先校验所有祖先目录段（防 file <-> dir 冲突与目录大小写冲突）
        for (let i = 0; i < relSegs.length - 1; i++) {
            const prefix = relSegs.slice(0, i + 1).join("/");
            const lower = prefix.toLowerCase();
            const existing = seenEntries.get(lower);
            if (existing) {
                if (existing.kind === "file") {
                    throw new Error(`tar 路径冲突（文件与目录同名）: ${prefix}`);
                }
                if (existing.exact !== prefix) {
                    throw new Error(`tar 路径大小写冲突: ${existing.exact} vs ${prefix}`);
                }
            } else {
                seenEntries.set(lower, { kind: "dir", exact: prefix });
            }
        }
        const fullRel = relSegs.join("/");
        const lower = fullRel.toLowerCase();
        const existing = seenEntries.get(lower);
        if (existing) {
            if (existing.kind !== entryKind) {
                throw new Error(`tar 路径冲突（文件与目录同名）: ${fullRel}`);
            }
            if (existing.exact !== fullRel) {
                throw new Error(`tar 路径大小写冲突: ${existing.exact} vs ${fullRel}`);
            }
            if (entryKind === "file") {
                throw new Error(`tar 重复文件条目: ${fullRel}`);
            }
        } else {
            seenEntries.set(lower, { kind: entryKind, exact: fullRel });
        }
    };

    extract.on("entry", (header, stream, next) => {
        let entrySegs: string[];
        try {
            entrySegs = normalizeTarPath(header.name);
        } catch (err) {
            stream.resume();
            next(err instanceof Error ? err : new Error(String(err)));
            return;
        }

        if (filterPrefix && !matchesPrefixSegments(entrySegs, filterPrefix)) {
            stream.resume();
            next();
            return;
        }

        const entryType = header.type ?? "file";
        if (entryType !== "file" && entryType !== "directory") {
            stream.resume();
            next(new Error(`tar 拒绝不安全条目类型 "${entryType}": ${header.name}`));
            return;
        }

        const relSegs = entrySegs.slice(strip);
        if (relSegs.length === 0) {
            stream.resume();
            next();
            return;
        }

        const targetPath = resolve(destResolved, ...relSegs);
        const relCheck = relative(destResolved, targetPath);
        if (!relCheck || relCheck.startsWith("..") || isAbsolute(relCheck)) {
            stream.resume();
            next(new Error(`tar 目标路径越界: ${header.name}`));
            return;
        }

        if (entryType === "directory") {
            try {
                assertNoCollision(relSegs, "dir");
                mkdirSync(targetPath, { recursive: true });
                stream.resume();
                next();
            } catch (err) {
                stream.resume();
                next(err instanceof Error ? err : new Error(String(err)));
            }
            return;
        }

        fileCount += 1;
        if (fileCount > maxFiles) {
            stream.resume();
            next(new Error(`tar 文件条目数量超出限制（>${maxFiles}）`));
            return;
        }

        try {
            assertNoCollision(relSegs, "file");
            mkdirSync(dirname(targetPath), { recursive: true });
        } catch (err) {
            stream.resume();
            next(err instanceof Error ? err : new Error(String(err)));
            return;
        }

        const out = createWriteStream(targetPath, { flags: "wx" });
        let done = false;
        const finish = (err?: Error | null) => {
            if (done) return;
            done = true;
            if (err) {
                out.destroy();
                next(err);
                return;
            }
            if (typeof header.mode === "number" && (header.mode & 0o111) !== 0 && process.platform !== "win32") {
                try {
                    chmodSync(targetPath, 0o755);
                } catch {
                    /* best-effort */
                }
            }
            next();
        };
        stream.on("error", finish);
        out.on("error", finish);
        out.on("finish", () => finish(null));
        stream.pipe(out);
    });

    try {
        const source = Buffer.isBuffer(tarball) ? Readable.from(tarball) : createReadStream(tarball);
        await pipeline(source, createGunzip(), byteLimiter, extract);
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.startsWith("tar ")) throw err instanceof Error ? err : new Error(msg);
        throw new Error(`tar 解压失败: ${msg}`, { cause: err });
    }
}

/**
 * 清扫 dir 下的 .staging-* 与 .backup-* 残留。
 * 单条删除失败仅记 warn 告警而不中断后续清扫与新安装，避免 Windows 下残留
 * `.backup-*` 被杀毒软件或旧进程短暂占用时阻断整次安装。
 */
export function sweepStaging(dir: string, rmImpl: typeof rmSync = rmSync): void {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir)) {
        if (entry.startsWith(".staging-") || entry.startsWith(".backup-")) {
            const target = join(dir, entry);
            try {
                rmImpl(target, { recursive: true, force: true });
            } catch (err) {
                configuredWarn(`[vendor-install] 清理残留目录失败（不阻断安装）: ${target}: ${err}`);
            }
        }
    }
}

/**
 * 技能载荷结构哨兵（superpowers / hallmark / diagram-design / mattpocock-skills
 * 四个 skills 子树安装器共用）：解压产物至少 1 个 SKILL.md，且不存在浅位 SKILL.md
 * （相对 skills/ 深度 < minSegments）。
 */
export function assertSkillsPayloadLayout(skillsDir: string, minSegments: number): void {
    if (!existsSync(skillsDir)) {
        throw new Error(`技能载荷异常：${skillsDir} 不存在（解压未产出 skills 目录？），已中止安装并保留旧载荷`);
    }
    let count = 0;
    const shallow: string[] = [];
    const walk = (dir: string, depth: number) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            const full = join(dir, entry.name);
            if (entry.isDirectory()) walk(full, depth + 1);
            else if (entry.isFile() && entry.name.toLowerCase() === "skill.md") {
                count += 1;
                if (depth < minSegments) shallow.push(relative(skillsDir, full));
            }
        }
    };
    walk(skillsDir, 1);
    if (count === 0) {
        throw new Error(`技能载荷异常：${skillsDir} 下未发现任何 SKILL.md（上游清空/重构 skills 目录？），已中止安装并保留旧载荷`);
    }
    if (shallow.length > 0) {
        throw new Error(
            `技能载荷异常：浅位 SKILL.md（${shallow.slice(0, 3).join("; ")}）会触发装载器「命中即止」塌缩其下全部子目录，已中止安装并保留旧载荷`,
        );
    }
}

export interface VendorPayloadInstallOptions {
    /** 安装根（如 <DATA_DIR>/vendor/open-code-review），不存在则创建。 */
    installDir: string;
    /** 载荷目录名：installDir 下的顶层条目，即原子顶替单位（open-code-review 为 node_modules，sol-pi 为 install）。 */
    payloadName: string;
    /**
     * 在 staging 载荷目录内构建完整载荷。build(payloadDir, scratchDir)：
     * payloadDir 已存在；scratchDir（staging 根）放 tarball 等临时文件，随 finally 清理。
     * 抛错则整体放弃且旧载荷原样保留。
     */
    build: (payloadDir: string, scratchDir: string) => Promise<void> | void;
}

/**
 * 通用按需安装：staging 内构建载荷 → 同卷 rename 原子顶替 installDir/<payloadName>。
 */
export async function installVendorPayload(opts: VendorPayloadInstallOptions): Promise<string> {
    const { installDir, payloadName, build } = opts;
    mkdirSync(installDir, { recursive: true });
    sweepStaging(installDir);
    const suffix = `${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`;
    const staging = join(installDir, `.staging-${suffix}`);
    const payloadDir = join(staging, payloadName);
    const finalPayload = join(installDir, payloadName);
    try {
        mkdirSync(payloadDir, { recursive: true });
        await build(payloadDir, staging);
        const backup = join(installDir, `.backup-${suffix}`);
        const hadOld = existsSync(finalPayload);
        if (hadOld) await renameWithWindowsRetryAsync(finalPayload, backup);
        try {
            await renameWithWindowsRetryAsync(payloadDir, finalPayload);
        } catch (error) {
            if (hadOld && existsSync(backup)) await renameWithWindowsRetryAsync(backup, finalPayload);
            throw error;
        } finally {
            try {
                rmSync(backup, { recursive: true, force: true });
            } catch {
                /* best-effort，残留由下次 sweepStaging 清理 */
            }
        }
    } finally {
        try {
            rmSync(staging, { recursive: true, force: true });
        } catch {
            /* best-effort，残留由下次 sweepStaging 清理 */
        }
    }
    return finalPayload;
}

// ---------------------------------------------------------------------------
// 通用 npm registry 闭包安装器（纯 fetch + tar-stream，刻意不依赖 npm CLI）：
// 供 vercel-labs-skills/installer 使用。
// ---------------------------------------------------------------------------

export interface NpmVersionMeta {
    dependencies?: Record<string, string>;
    dist?: { tarball?: unknown; integrity?: unknown };
}

export interface NpmPackument {
    versions?: Record<string, NpmVersionMeta>;
    "dist-tags"?: Record<string, unknown>;
}

export interface NpmResolvedPackage {
    readonly name: string;
    readonly version: string;
    readonly tarball: string;
    readonly integrity?: string;
}

const NPM_ABBREVIATED_PACKUMENT_ACCEPT = "application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8, */*";
const META_MAX_BYTES = 16 * 1024 * 1024;

/** SSRF-safe JSON metadata fetch (uses `secureHttpDownload` on default `globalThis.fetch`). */
export async function fetchJsonSafe<T>(
    fetchImpl: typeof fetch,
    url: string,
    opts: { headers?: Record<string, string>; label: string; timeoutMs?: number } = { label: "metadata" },
): Promise<T> {
    if (fetchImpl === globalThis.fetch) {
        const buf = await secureHttpDownload(url, {
            maxBytes: META_MAX_BYTES,
            timeoutMs: opts.timeoutMs ?? META_TIMEOUT_MS,
            label: opts.label,
            headers: opts.headers,
        });
        return JSON.parse(buf.toString("utf8")) as T;
    }
    const res = await fetchImpl(url, {
        headers: opts.headers,
        signal: AbortSignal.timeout(opts.timeoutMs ?? META_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`查询 ${opts.label} 失败：HTTP ${res.status}`);
    return (await res.json()) as T;
}

export function normalizeRegistryBase(registryBase: string): string {
    return registryBase.replace(/\/+$/, "");
}

export async function fetchNpmPackument(
    fetchImpl: typeof fetch,
    registryBase: string,
    name: string,
): Promise<NpmPackument> {
    const url = `${normalizeRegistryBase(registryBase)}/${encodeNpmPackageName(name)}`;
    return fetchJsonSafe<NpmPackument>(fetchImpl, url, {
        headers: { Accept: NPM_ABBREVIATED_PACKUMENT_ACCEPT },
        label: `${name} 包元数据`,
    });
}

export async function fetchNpmVersionMeta(
    fetchImpl: typeof fetch,
    registryBase: string,
    name: string,
    version: string,
): Promise<NpmVersionMeta> {
    // Prefer packument lookup so scoped packages (`@scope/pkg`) work reliably on registry.npmjs.org & proxies.
    const packument = await fetchNpmPackument(fetchImpl, registryBase, name);
    const tagCandidate = version === "latest"
        ? packument["dist-tags"]?.latest
        : packument["dist-tags"]?.[version];
    const resolvedVer = typeof tagCandidate === "string" && tagCandidate
        ? tagCandidate
        : version;
    const meta = packument.versions?.[resolvedVer];
    if (meta && typeof meta.dist?.tarball === "string" && meta.dist.tarball) {
        return meta;
    }
    const encodedName = encodeNpmPackageName(name);
    const fallbackUrl = `${normalizeRegistryBase(registryBase)}/${encodedName}/${encodeURIComponent(resolvedVer)}`;
    return fetchJsonSafe<NpmVersionMeta>(fetchImpl, fallbackUrl, {
        label: `${name}@${version} 元数据`,
    });
}

/** 解析 npm 包的最新稳定版本（dist-tags.latest）。 */
export async function fetchNpmLatestVersion(
    fetchImpl: typeof fetch,
    registryBase: string,
    name: string,
): Promise<string> {
    const packument = await fetchNpmPackument(fetchImpl, registryBase, name);
    const latest = packument["dist-tags"]?.latest;
    if (typeof latest !== "string" || !latest) {
        throw new Error(`${name} 的包元数据缺少 dist-tags.latest`);
    }
    return latest;
}

export interface GithubVendorInstallStatus {
    readonly installed: boolean;
    readonly commit?: string;
}

export interface GithubVendorInstallDeps {
    readonly fetchImpl?: typeof fetch;
    readonly installDir?: string;
    /** 覆盖“最新 commit”解析结果（测试注入）。 */
    readonly commit?: string;
}

export interface GithubVendorInstallResult {
    readonly commit: string;
    readonly installDir: string;
}

export interface GithubVendorExtractStep {
    /** 相对 tarball 根目录（`<repoName>-<commit>/`）的子树路径。 */
    readonly subpath: string;
    /** 传递给 tar 解压的 `stripComponents`（默认 1）。 */
    readonly stripComponents?: number;
    /** 相对载荷根（默认 `content/`）的目标子目录；指定时自动 mkdirSync。 */
    readonly destSubdir?: string;
}

export interface GithubVendorInstallerSpec {
    /** GitHub 仓库（`owner/repo`，安装时实时解析默认分支最新 commit）。 */
    readonly repo: string;
    /** `<DATA_DIR>/vendor/<vendorDir>` 目录名。 */
    readonly vendorDir: string;
    /** 可选环境变量名，设置时覆盖默认安装目录（如 `SUPERPOWERS_INSTALL_DIR`）。 */
    readonly envDirVar?: string;
    /** 下载提示/报错标签（如 `"superpowers 技能包"`）。 */
    readonly label: string;
    /** 载荷目录名（默认 `"content"`）。 */
    readonly payloadName?: string;
    /** GitHub API 请求的 `User-Agent`（默认 `seedagent-<vendorDir>-extension`）。 */
    readonly userAgent?: string;
    /** 按顺序从 tarball 抽取的一组子树步骤。 */
    readonly extracts: readonly GithubVendorExtractStep[];
    /** 解压完成、写 status.json 前的载荷校验回调（抛错走原子顶替回滚）。 */
    readonly validate?: (payloadDir: string, commit: string) => void | Promise<void>;
    /** 可选的额外安装态判定回调（与 status.json 读取取交集）。 */
    readonly isInstalled?: (contentDir: string) => boolean;
}

export interface GithubVendorInstaller {
    readonly repo: string;
    installDir(): string;
    contentDir(installDir?: string): string;
    readStatus(installDir?: string): GithubVendorInstallStatus;
    fetchLatestCommit(fetchImpl?: typeof fetch): Promise<string>;
    install(deps?: GithubVendorInstallDeps): Promise<GithubVendorInstallResult>;
}

/**
 * 声明式 GitHub codeload tarball 按需安装器工厂。
 */
export function createGithubVendorInstaller(spec: GithubVendorInstallerSpec): GithubVendorInstaller {
    const parts = spec.repo.split("/");
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
        throw new Error(`无效的 GitHub 仓库名：${spec.repo}`);
    }
    const repoName = parts[1];

    const payloadName = spec.payloadName ?? "content";
    const userAgent = spec.userAgent ?? `seedagent-${spec.vendorDir}-extension`;

    const installDir = (): string =>
        (spec.envDirVar ? process.env[spec.envDirVar] : undefined) ??
        (() => {
            if (!configuredVendorRoot) throw new Error("vendor-install: vendorRoot not configured for " + spec.vendorDir);
            return join(configuredVendorRoot, spec.vendorDir);
        })();

    const contentDir = (dir = installDir()): string => join(dir, payloadName);

    const readStatus = (dir = installDir()): GithubVendorInstallStatus => {
        try {
            const cDir = contentDir(dir);
            const statusPath = join(cDir, "status.json");
            if (!existsSync(statusPath)) return { installed: false };
            if (spec.isInstalled && !spec.isInstalled(cDir)) return { installed: false };
            const parsed = JSON.parse(readFileSync(statusPath, "utf8")) as { commit?: unknown };
            return { installed: true, commit: typeof parsed.commit === "string" ? parsed.commit : undefined };
        } catch {
            return { installed: false };
        }
    };

    const fetchLatestCommit = async (fetchImpl: typeof fetch = fetch): Promise<string> => {
        const commits = await fetchJsonSafe<Array<{ sha?: unknown }>>(
            fetchImpl,
            `https://api.github.com/repos/${spec.repo}/commits?per_page=1`,
            {
                headers: { Accept: "application/vnd.github+json", "User-Agent": userAgent },
                label: `${spec.repo} 最新 commit`,
            },
        );
        const sha = commits[0]?.sha;
        if (typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha)) {
            throw new Error(`查询 ${spec.repo} 最新 commit 失败：响应缺少有效 sha`);
        }
        return sha;
    };

    const install = async (deps: GithubVendorInstallDeps = {}): Promise<GithubVendorInstallResult> => {
        const fetchImpl = deps.fetchImpl ?? fetch;
        const targetDir = deps.installDir ?? installDir();
        const commit = deps.commit ?? (await fetchLatestCommit(fetchImpl));
        const tarballUrl = `https://codeload.github.com/${spec.repo}/tar.gz/${commit}`;

        await installVendorPayload({
            installDir: targetDir,
            payloadName,
            build: async (payload, scratch) => {
                const tgz = join(scratch, `${spec.vendorDir}.tgz`);
                await downloadTarballToFile(fetchImpl, tarballUrl, tgz, undefined, spec.label);
                for (const step of spec.extracts) {
                    const dest = step.destSubdir ? join(payload, step.destSubdir) : payload;
                    if (step.destSubdir) mkdirSync(dest, { recursive: true });
                    await extractTarball(tgz, dest, {
                        stripComponents: step.stripComponents ?? 1,
                        subpath: `${repoName}-${commit}/${step.subpath}`,
                    });
                }
                await spec.validate?.(payload, commit);
                writeFileSync(
                    join(payload, "status.json"),
                    JSON.stringify({ commit, installedAt: new Date().toISOString() }, null, 2),
                );
            },
        });

        return { commit, installDir: targetDir };
    };

    return {
        repo: spec.repo,
        installDir,
        contentDir,
        readStatus,
        fetchLatestCommit,
        install,
    };
}
