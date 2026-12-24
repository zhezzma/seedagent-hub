/** Passive listener inspection for the current project's live, managed terminals.
 * Never connects to a port, starts a proxy, changes a bind address, or kills a process. */
import { execFile } from "node:child_process";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

export interface ManagedPortProcess {
    id: string;
    agentId: string;
    sessionId?: string;
    cwd: string;
    pid: number;
    startedAt: number;
}
export interface ProcessIdentity {
    pid: number;
    parentPid: number;
    startedAt: number;
}
export interface ListenerSnapshot {
    before: readonly ProcessIdentity[];
    after: readonly ProcessIdentity[];
    netstat: string;
    lanAddresses: readonly string[];
}
export interface ProjectPort {
    terminalId: string;
    sessionId?: string;
    port: number;
    addresses: string[];
    localUrl: string | null;
    lanUrls: string[];
}
export type ProjectPorts = {
    available: true;
    ports: ProjectPort[];
} | {
    available: false;
    reason: "unsupported_platform" | "inspection_unavailable";
    ports: [];
};

const ROOT_START_SKEW_MS = 10_000;
const execFileAsync = promisify(execFile);

function validPid(pid: number): boolean {
    return Number.isSafeInteger(pid) && pid > 0 && pid <= 0xffffffff;
}
function validProcess(p: ProcessIdentity): boolean {
    return validPid(p.pid) && Number.isSafeInteger(p.parentPid) && p.parentPid >= 0
        && Number.isFinite(p.startedAt) && p.startedAt > 0;
}
function sameProcess(a: ProcessIdentity, b: ProcessIdentity): boolean {
    return a.pid === b.pid && a.parentPid === b.parentPid && a.startedAt === b.startedAt;
}
function stableProcesses(snapshot: ListenerSnapshot): Map<number, ProcessIdentity> {
    const before = new Map(snapshot.before.filter(validProcess).map(p => [p.pid, p]));
    const after = new Map<number, ProcessIdentity>();
    for (const p of snapshot.after) {
        const old = before.get(p.pid);
        if (validProcess(p) && old && sameProcess(old, p)) after.set(p.pid, p);
    }
    return after;
}
function resolveOwner(pid: number, processes: Map<number, ProcessIdentity>, roots: Map<number, ManagedPortProcess>): ManagedPortProcess | undefined {
    const visited = new Set<number>();
    let p = processes.get(pid);
    while (p && !visited.has(p.pid)) {
        const terminal = roots.get(p.pid);
        if (terminal) return terminal;
        visited.add(p.pid);
        const parent = processes.get(p.parentPid);
        // Windows retains parent PIDs of exited processes; a newer process reusing
        // that PID is not an ancestor. Equal millisecond timestamps can be legitimate.
        if (!parent || parent.startedAt > p.startedAt) return undefined;
        p = parent;
    }
    return undefined;
}

function numericAddress(raw: string): string | undefined {
    const address = raw.replace(/^\[|\]$/g, "").toLowerCase();
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(address)?.[1];
    if (mapped && isIP(mapped) === 4) return mapped;
    // Zone-scoped addresses are not opened automatically.
    return !address.includes("%") && isIP(address) ? address : undefined;
}
function listeners(netstat: string): { address: string; port: number; pid: number }[] {
    const result: { address: string; port: number; pid: number }[] = [];
    for (const line of netstat.split(/\r?\n/)) {
        const match = /^\s*TCP\s+(\S+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i.exec(line);
        if (!match) continue;
        const endpoint = match[1]!;
        const at = endpoint.lastIndexOf(":");
        if (at < 1) continue;
        const address = numericAddress(endpoint.slice(0, at));
        const port = Number(endpoint.slice(at + 1));
        const pid = Number(match[2]);
        if (address && Number.isInteger(port) && port >= 1024 && port <= 65535 && validPid(pid)) result.push({ address, port, pid });
    }
    return result;
}
function isPrivateLan(address: string): boolean {
    if (isIP(address) !== 4) return false;
    const [a, b] = address.split(".").map(Number);
    return a === 10 || a === 172 && b! >= 16 && b! <= 31 || a === 192 && b === 168;
}
function localHost(address: string): string | undefined {
    if (address === "0.0.0.0") return "127.0.0.1";
    if (address === "::") return "::1";
    if (address.startsWith("127.") || address === "::1") return address;
    return undefined;
}
function httpUrl(host: string, port: number): string {
    return "http://" + (isIP(host) === 6 ? "[" + host + "]" : host) + ":" + port;
}

/** Pure selection: the process table never leaves this boundary; only owned listener rows do. */
export function selectProjectPorts(
    terminals: readonly ManagedPortProcess[], snapshot: ListenerSnapshot, serverPort: number,
): ProjectPort[] {
    const processes = stableProcesses(snapshot);
    const roots = new Map<number, ManagedPortProcess>();
    for (const terminal of terminals) {
        const root = processes.get(terminal.pid);
        // pi-env measures startedAt immediately after creating the shell process.
        // A newer process with this PID is not the terminal; fail closed on unknown clocks.
        if (root && Number.isFinite(terminal.startedAt) && root.startedAt <= terminal.startedAt
            && terminal.startedAt - root.startedAt <= ROOT_START_SKEW_MS) {
            roots.set(root.pid, terminal);
        }
    }
    const lan = [...new Set(snapshot.lanAddresses.filter(isPrivateLan))].sort();
    const rows = new Map<string, ProjectPort>();
    for (const { address, port, pid } of listeners(snapshot.netstat)) {
        if (port === serverPort) continue;
        const owner = resolveOwner(pid, processes, roots);
        if (!owner) continue;
        const key = owner.id + ":" + port;
        let row = rows.get(key);
        if (!row) {
            row = { terminalId: owner.id, ...(owner.sessionId ? { sessionId: owner.sessionId } : {}),
                port, addresses: [], localUrl: null, lanUrls: [] };
            rows.set(key, row);
        }
        if (!row.addresses.includes(address)) row.addresses.push(address);
        const local = localHost(address);
        if (local && (!row.localUrl || isIP(local) === 4)) row.localUrl = httpUrl(local, port);
        // Concrete interfaces must be verified on this host. An IPv6 wildcard
        // does not prove IPv4 support; only advertise known IPv4 LAN bindings.
        for (const ip of lan) {
            if (address === "0.0.0.0" || address === ip) {
                const url = httpUrl(ip, port);
                if (!row.lanUrls.includes(url)) row.lanUrls.push(url);
            }
        }
    }
    return [...rows.values()].map(row => ({
        ...row, addresses: row.addresses.sort(), lanUrls: row.lanUrls.sort(),
    })).sort((a,b) => a.port - b.port || a.terminalId.localeCompare(b.terminalId));
}

const WINDOWS_SNAPSHOT = /* PowerShell */ String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
function Read-Processes {
    Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate | ForEach-Object {
        if ($_.CreationDate) {
            [PSCustomObject]@{
                pid = [long]$_.ProcessId
                parentPid = [long]$_.ParentProcessId
                startedAt = ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()
            }
        }
    }
}
$before = @(Read-Processes)
$lines = @(& (Join-Path $env:SystemRoot 'System32\netstat.exe') -ano)
if ($LASTEXITCODE -ne 0) { throw 'Listener inspection failed' }
$after = @(Read-Processes)
[PSCustomObject]@{before=$before;after=$after;netstat=($lines -join [Environment]::NewLine)} | ConvertTo-Json -Depth 4 -Compress
`;

async function inspectWindows(): Promise<ListenerSnapshot> {
    const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const { stdout } = await execFileAsync(powershell,
        ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_SNAPSHOT],
        { windowsHide: true, encoding: "utf8", timeout: 8000, maxBuffer: 4 * 1024 ** 2 });
    const snapshot = JSON.parse(stdout) as Omit<ListenerSnapshot, "lanAddresses">;
    if (!Array.isArray(snapshot.before) || !Array.isArray(snapshot.after) || typeof snapshot.netstat !== "string"
        || !snapshot.before.every(p => p && typeof p === "object") || !snapshot.after.every(p => p && typeof p === "object")) {
        throw new Error("Listener inspection unavailable");
    }
    const lanAddresses = Object.values(networkInterfaces()).flatMap(entries =>
        (entries ?? []).filter(address => !address.internal && address.family === "IPv4").map(address => address.address));
    return { ...snapshot, lanAddresses };
}

// Share overlapping native inspection calls only; no persistent host-wide cache.
let inspecting: Promise<ListenerSnapshot> | undefined;
export function windowsListenerSnapshot(): Promise<ListenerSnapshot> {
    return inspecting ??= inspectWindows().finally(() => { inspecting = undefined; });
}

export async function listProjectPorts(
    terminals: readonly ManagedPortProcess[], serverPort: number,
    inspect: () => Promise<ListenerSnapshot> = windowsListenerSnapshot,
    platform: NodeJS.Platform = process.platform,
): Promise<ProjectPorts> {
    if (platform !== "win32") return { available: false, reason: "unsupported_platform", ports: [] };
    if (!terminals.length) return { available: true, ports: [] };
    try {
        return { available: true, ports: selectProjectPorts(terminals, await inspect(), serverPort) };
    } catch {
        // No fallback enumeration, arbitrary probes, or raw process details in the response.
        return { available: false, reason: "inspection_unavailable", ports: [] };
    }
}
