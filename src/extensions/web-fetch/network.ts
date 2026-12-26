import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { raceWithAbortSignal } from "@earendil-works/pi-ai/utils/abort";

export class FetchFailure extends Error {}
export type Address = { address: string; family: 4 | 6 };
export type ResolveHost = (hostname: string) => Promise<Address[]>;
const resolveHost: ResolveHost = async hostname => (await lookup(hostname, { all: true, verbatim: true }))
    .map(value => ({ address: value.address, family: value.family === 6 ? 6 : 4 }));

// Node's BlockList also matches IPv4-mapped IPv6 against IPv4 subnets.
function blockList(v4: Array<[string,number]>, v6: Array<[string,number]> = []) {
    const list = new BlockList();
    for (const [ip, prefix] of v4) list.addSubnet(ip, prefix, "ipv4");
    for (const [ip, prefix] of v6) list.addSubnet(ip, prefix, "ipv6");
    return list;
}
const loopback = blockList([["127.0.0.0", 8]], [["::1", 128]]);
const local = blockList([["10.0.0.0",8],["172.16.0.0",12],["192.168.0.0",16]], [["fc00::",7]]);
const fake = blockList([["198.18.0.0",15]]);
const special = blockList([
    ["0.0.0.0",8], ["100.64.0.0",10], ["169.254.0.0",16], ["192.0.0.0",24],
    ["192.0.2.0",24], ["192.88.99.0",24], ["198.51.100.0",24], ["203.0.113.0",24],
    ["224.0.0.0",4], ["240.0.0.0",4],
], [
    ["::",96], ["64:ff9b::",96], ["64:ff9b:1::",48], ["2001::",32], ["2001:db8::",32],
    ["2001:2::",48], ["2001:10::",28], ["2001:20::",28], ["2002::",16], ["3fff::",20], ["fe80::",10], ["fec0::",10], ["ff00::",8], ["fd00:ec2::254",128],
]);

const globalV6 = blockList([], [["2000::",3], ["::ffff:0:0",96]]);

function matches(list: BlockList, ip: string, family: 4 | 6) {
    return list.check(ip, family === 4 ? "ipv4" : "ipv6");
}
function permitted(ip: string, allowLocal: boolean, literal: boolean): boolean {
    const family = isIP(ip);
    if (family !== 4 && family !== 6) return false;
    // ::1 is included in the broader IPv4-compatible blocked range.
    if (matches(loopback, ip, family)) return allowLocal;
    if (matches(special, ip, family)) return false;
    if (matches(local, ip, family)) return allowLocal;
    // Real domains may map to a TUN proxy's Fake-IP pool, never a bare Fake-IP URL.
    if (matches(fake, ip, family)) return !literal;
    return family === 4 || matches(globalV6, ip, family);
}
export function bareHostname(url: URL): string {
    return url.hostname.replace(/^\[|\]$/g, "");
}
export function parseTarget(value: string | URL): URL {
    let url: URL;
    try { url = new URL(value); } catch { throw new FetchFailure("Invalid URL"); }
    if (!["http:", "https:"].includes(url.protocol)) throw new FetchFailure("Unsupported protocol");
    if (url.username || url.password) throw new FetchFailure("URL credentials are not allowed");
    url.hash = "";
    return url;
}
export async function validateTarget(url: URL, allowLocal: boolean, signal: AbortSignal,
    resolve: ResolveHost = resolveHost): Promise<Address[]> {
    const host = bareHostname(url).toLowerCase().replace(/\.$/, "");
    const ipFamily = isIP(host);
    if (ipFamily === 4 || ipFamily === 6) {
        if (!permitted(host, allowLocal, true)) throw new FetchFailure("Target address is blocked");
        return [{ address: host, family: ipFamily }];
    }
    // Refuse private/local names in the default and proxy modes before any DNS request.
    if (!allowLocal && (!host.includes(".") || /\.(localhost|localdomain|local|lan|home|internal|onion|test|invalid)$/.test(host)))
        throw new FetchFailure("Private or local target is blocked");
    if (host === "metadata.google.internal" || host === "instance-data.ec2.internal")
        throw new FetchFailure("Metadata target is blocked");
    let addresses: Address[];
    try { addresses = await raceWithAbortSignal(resolve(host), signal); }
    catch { if (signal.aborted) throw signal.reason; throw new FetchFailure("Target DNS resolution failed"); }
    if (!addresses.length || addresses.some(rec => isIP(rec.address) !== rec.family || !permitted(rec.address, allowLocal, false)))
        throw new FetchFailure("Target DNS resolved to a blocked address");
    return addresses;
}
