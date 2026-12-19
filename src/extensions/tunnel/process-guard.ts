/**
 * process-guard.ts — 外部隧道子进程守卫。
 *
 * 背景：SSH 之外的 provider（DevBridge/Cloudflare CLI）以独立子进程形式拉起隧道，
 * 若服务端异常退出，子进程会变孤儿继续占用远端端口。守卫机制：
 *   启动时 writeGuardFile 记录 {pid, argv} 快照 → 下次启动时 cleanupStaleGuard
 *   读快照，pid 已死则只删文件；pid 还活着且 cmdline 形状匹配（同一隧道命令，
 *   密钥值已归一化，容忍轮换）则 killProcessTree 收尸 → 再删文件。
 *   PID 复用防护：形状不匹配（活的但不是我们的进程）绝不误杀，只删守卫文件。
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import { killProcessTree as killProcessTreeShared } from "../../shared/process-tree.js";
import { getTunnelLog } from "./runtime.js";

/** 守卫文件 JSON 形状：{"pid": number, "argv": string[]} */
export interface GuardFile {
    pid: number;
    argv: string[];
}

/** readLiveCmdline / killProcessTree 可注入依赖（测试注入 platform/spawnImpl/超时用）。 */
export interface ProcessGuardDeps {
    /** 覆盖平台分支（默认 process.platform），测试在 POSIX 上验证 win32 分支用。 */
    platform?: NodeJS.Platform;
    /** 覆盖 spawn 实现（默认 node:child_process spawn），测试用。 */
    spawnImpl?: typeof spawn;
    /** readLiveCmdline win32 PowerShell 超时毫秒数（默认 5000），测试注入短超时用。 */
    readTimeoutMs?: number;
    /** killProcessTree win32 taskkill 超时毫秒数（默认 10000），测试注入短超时用。 */
    killTimeoutMs?: number;
}

/** 子进程句柄最小形状：只依赖 stdout/stderr/on/kill，测试里用普通对象 mock。 */
interface ChildProcessLike {
    stdout?: { on(event: "data", listener: (chunk: Buffer) => void): unknown } | null;
    stderr?: { on(event: "data", listener: (chunk: Buffer) => void): unknown } | null;
    on(event: "close", listener: (code: number | null) => void): unknown;
    on(event: "error", listener: (error: Error) => void): unknown;
    /** 超时兜底时强杀子进程用；测试 mock 可省略（省略时只走保守 settle）。 */
    kill?(): void;
}

/** cleanupStaleGuard 可注入依赖（测试注入 fake isAlive/liveCmdline/kill 用）。 */
export interface CleanupDeps {
    isAlive?: (pid: number) => boolean;
    liveCmdline?: (pid: number) => Promise<string[] | null>;
    kill?: (pid: number) => Promise<void>;
}

const SECRET_FLAGS = new Set(["--api-key", "--token", "-k", "-t"]);

/**
 * argv[0] 的 basename：同时接受 POSIX（/a/b/c）与 win32（C:\a\b\c.exe）路径，
 * 且 .exe 后缀不参与比较（同一二进制跨平台启动时路径形态不同但语义相同）。
 */
function basenameOf(executable: string): string {
    const segment = executable.split(/[\\/]/).filter(Boolean).pop() ?? executable;
    return segment.toLowerCase().endsWith(".exe") ? segment.slice(0, -4) : segment;
}

/**
 * argv 归一化：扫描数组，SECRET_FLAGS（"--api-key"/"--token"/"-k"/"-t"）的后随值替换为 "<redacted>"，
 * 内联形态（"--api-key=<v>"/"--token=<v>"/"-k=<v>"/"-t=<v>"）同样由 SECRET_FLAGS 驱动替换为 "<flag>=<redacted>"。
 * 目的：密钥轮换后快照与现场的 argv 值不同，但形状（同一隧道命令）相同。
 */
function normalizeArgv(argv: string[]): string[] {
    const out: string[] = [];
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i]!;
        if (SECRET_FLAGS.has(arg) && i + 1 < argv.length) {
            out.push(arg, "<redacted>");
            i++; // 跳过被脱敏的值元素
            continue;
        }
        const eqIdx = arg.indexOf("=");
        if (eqIdx > 0 && SECRET_FLAGS.has(arg.slice(0, eqIdx))) {
            out.push(`${arg.slice(0, eqIdx)}=<redacted>`);
            continue;
        }
        out.push(arg);
    }
    return out;
}

/**
 * 快照 argv 与现场 argv 形状比对：basename(argv[0]) 相等 + 归一化后全数组深相等。
 */
export function matchesShape(snapshotArgv: string[], liveArgv: string[]): boolean {
    if (snapshotArgv.length !== liveArgv.length) return false;
    if (basenameOf(snapshotArgv[0] ?? "") !== basenameOf(liveArgv[0] ?? "")) return false;
    const a = normalizeArgv(snapshotArgv.slice(1));
    const b = normalizeArgv(liveArgv.slice(1));
    return a.length === b.length && a.every((value, index) => value === b[index]);
}

/** 写守卫文件：落盘前先脱敏密钥参数并收紧权限 0o600，绝不明文落盘 API Key / Token。 */
export function writeGuardFile(guardPath: string, guard: GuardFile): void {
    const redactedArgv = guard.argv.length > 0 ? [guard.argv[0]!, ...normalizeArgv(guard.argv.slice(1))] : [];
    fs.writeFileSync(guardPath, JSON.stringify({ pid: guard.pid, argv: redactedArgv }), {
        encoding: "utf8",
        mode: 0o600,
    });
    // writeFileSync 的 mode 仅在新建文件时生效，覆写已有宽松权限文件时需显式 chmodSync 收紧
    if (process.platform !== "win32") {
        fs.chmodSync(guardPath, 0o600);
    }
}

/**
 * 读守卫文件并校验形状：文件不存在 / 坏 JSON / pid 非整数 / argv 非字符串数组
 * 一律返回 null（调用方把 null 当「无有效守卫」处理，不再细分失败原因）。
 */
export function readGuardFile(guardPath: string): GuardFile | null {
    let parsed: unknown;
    try {
        parsed = JSON.parse(fs.readFileSync(guardPath, "utf8"));
    } catch {
        return null;
    }
    if (typeof parsed !== "object" || parsed === null) return null;
    const { pid, argv } = parsed as Record<string, unknown>;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return null;
    if (!Array.isArray(argv) || !argv.every((item) => typeof item === "string")) return null;
    return { pid, argv };
}

/**
 * 进程存活探测（signal 0 语义）：无异常 → 活；ESRCH → 死；
 * EPERM → 活（进程存在但属于其他用户，内核仍应答了探测）；其余异常按死处理。
 */
export function isProcessAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException)?.code === "EPERM";
    }
}

/**
 * 读存活进程的命令行：
 *   - Linux/其他 POSIX：读 /proc/<pid>/cmdline，NUL 分割（末尾 NUL 产生的空串丢弃）。
 *   - macOS（darwin）：无 /proc，改用 `ps -ww -o args= -p <pid>` 查完整命令行并解析。
 *   - win32：PowerShell Get-CimInstance Win32_Process -Filter "ProcessId=<pid>"
 *     取 CommandLine 字符串，按最小 argv 解析规则切分（见 parseCmdlineString）。
 * 任何失败（读不到 / 非零退出 / 输出为空 / spawn error / 超时）返回 null，绝不 reject。
 */
export async function readLiveCmdline(pid: number, deps?: ProcessGuardDeps): Promise<string[] | null> {
    const platform = deps?.platform ?? process.platform;
    if (platform === "win32") {
        return readLiveCmdlineWin32(pid, deps?.spawnImpl ?? spawn, deps?.readTimeoutMs ?? 5_000);
    }
    if (platform === "darwin") {
        return readLiveCmdlineDarwin(pid, deps?.spawnImpl ?? spawn, deps?.readTimeoutMs ?? 5_000);
    }
    try {
        const raw = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
        const argv = raw.split("\0").filter((item) => item !== "");
        return argv.length > 0 ? argv : null;
    } catch {
        return null;
    }
}

/**
 * 通用双引号感知命令行 tokenizer：解析 PowerShell / ps 返回的原始命令行字符串。
 * 识别未被反斜杠转义（前置连续反斜杠为偶数个）的双引号作为引号边界，
 * 引号内的空白保留在当前 token 中（兼顾 argv[0] 与 win32 argv[1..] 带引号空格参数），
 * 引号外按空白切分。返回 string[] 供 matchesShape 比对。
 */
function parseCmdlineString(cmdline: string): string[] {
    const trimmed = cmdline.trim();
    if (trimmed === "") return [];
    const tokens: string[] = [];
    let current = "";
    let inQuotes = false;
    let hasToken = false;

    for (let i = 0; i < trimmed.length; i++) {
        const ch = trimmed[i]!;
        if (ch === '"') {
            let backslashes = 0;
            for (let j = i - 1; j >= 0 && trimmed[j] === "\\"; j--) backslashes++;
            if (backslashes % 2 === 0) {
                inQuotes = !inQuotes;
                hasToken = true;
                continue;
            }
        }
        if (!inQuotes && /\s/.test(ch)) {
            if (hasToken) {
                tokens.push(current);
                current = "";
                hasToken = false;
            }
            continue;
        }
        current += ch;
        hasToken = true;
    }
    if (hasToken) {
        tokens.push(current);
    }
    return tokens;
}

/** 通用子进程原始 stdout 读取（win32 PowerShell 与 darwin ps 共用超时/收尸/保守 settle 逻辑）。 */
function readRawOutputViaSpawn(
    command: string,
    args: string[],
    label: string,
    pid: number,
    spawnImpl: typeof spawn,
    timeoutMs: number,
    spawnOptions?: Parameters<typeof spawn>[2],
): Promise<string | null> {
    return new Promise((resolve) => {
        let stdout = "";
        let settled = false;
        let timer: NodeJS.Timeout | undefined;
        const settle = (result: string | null) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            resolve(result);
        };
        try {
            const child: ChildProcessLike = spawnOptions ? spawnImpl(command, args, spawnOptions) : spawnImpl(command, args);
            timer = setTimeout(() => {
                getTunnelLog().warn(`[tunnel] process-guard ${label} 查询 CommandLine ${pid} 超时（${timeoutMs}ms），强杀子进程并返回 null`);
                child.kill?.();
                settle(null);
            }, timeoutMs);
            timer.unref?.();
            child.stdout?.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
            child.stderr?.on("data", (chunk) => {
                getTunnelLog().info(`[tunnel] process-guard stderr: ${chunk.toString("utf8").trim()}`);
            });
            child.on("close", (code) => {
                const trimmed = stdout.trim();
                settle(code === 0 && trimmed !== "" ? trimmed : null);
            });
            // spawn 异步失败（可执行不存在等）：不监听会让 Promise 永不 settle
            child.on("error", (error) => {
                getTunnelLog().warn(`[tunnel] process-guard ${label} 执行失败: ${String(error)}`);
                settle(null);
            });
        } catch (error) {
            getTunnelLog().warn(`[tunnel] process-guard ${label} 启动失败: ${String(error)}`);
            settle(null);
        }
    });
}

/** win32 分支：PowerShell 查 CommandLine。拿不到（退出码非 0 / 空输出 / error / 超时）→ null。 */
async function readLiveCmdlineWin32(
    pid: number,
    spawnImpl: typeof spawn,
    timeoutMs: number,
): Promise<string[] | null> {
    // pid 只可能是整数（isProcessAlive/cleanupStaleGuard 上游保证），无注入面
    const command = `Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" | Select-Object -ExpandProperty CommandLine`;
    const args = ["-NoProfile", "-NonInteractive", "-Command", command];
    const raw = await readRawOutputViaSpawn("powershell.exe", args, "PowerShell", pid, spawnImpl, timeoutMs, { windowsHide: true });
    if (raw === null) return null;
    const tokens = parseCmdlineString(raw);
    return tokens.length > 0 ? tokens : null;
}

/**
 * darwin（macOS）分支：无 /proc，联合 `ps -ww -o comm= -p <pid>` 与 `ps -ww -o args= -p <pid>` 解析。
 * macOS `ps args=` 不会给含空格的可执行路径（如 `.../Application Support/...`）加引号，直接按空白切分会劈碎 argv[0]；
 * 若 `args` 以 `comm` 开头且其后为空白或串尾，则保留完整 `comm` 作为 argv[0]，仅切分剩余参数。
 */
async function readLiveCmdlineDarwin(
    pid: number,
    spawnImpl: typeof spawn,
    timeoutMs: number,
): Promise<string[] | null> {
    const pidStr = String(pid);
    const [comm, args] = await Promise.all([
        readRawOutputViaSpawn("ps", ["-ww", "-o", "comm=", "-p", pidStr], "ps", pid, spawnImpl, timeoutMs),
        readRawOutputViaSpawn("ps", ["-ww", "-o", "args=", "-p", pidStr], "ps", pid, spawnImpl, timeoutMs),
    ]);
    if (args === null) return null;
    if (comm !== null && args.startsWith(comm) && (args.length === comm.length || /\s/.test(args[comm.length]!))) {
        const rest = args.slice(comm.length).trim();
        return rest === "" ? [comm] : [comm, ...parseCmdlineString(rest)];
    }
    const tokens = parseCmdlineString(args);
    return tokens.length > 0 ? tokens : null;
}

/**
 * 杀进程树：
 *   - POSIX：SIGTERM 主进程（无进程组工具可移植可用，子进程由 CLI 自行收尾）。
 *   - win32：taskkill /T /F（/T 沿 PID 树整棵强杀，参考 rea/installer.ts 先例）。
 * 永不 reject：目标是收尸，失败（含 spawn error / 超时）只记日志并 resolve
 * （进程可能恰好已自行退出，ESRCH 无害）。
 */
export async function killProcessTree(pid: number, deps?: ProcessGuardDeps): Promise<void> {
    const platform = deps?.platform ?? process.platform;
    const killTimeoutMs = deps?.killTimeoutMs ?? 10_000;
    await killProcessTreeShared(pid, {
        platform,
        signal: "SIGTERM",
        detachedGroup: false,
        timeoutMs: killTimeoutMs,
        spawnImpl: deps?.spawnImpl,
        onTimeout: () => {
            getTunnelLog().warn(`[tunnel] process-guard taskkill ${pid} 超时（${killTimeoutMs}ms），强杀子进程并按已完成处理`);
        },
        onError: (error) => {
            if (platform === "win32") {
                getTunnelLog().warn(`[tunnel] process-guard taskkill 执行失败: ${String(error)}`);
            } else {
                // ESRCH：进程已不在（好事）；其余（EPERM 等）也只记日志不冒泡
                getTunnelLog().info(`[tunnel] process-guard SIGTERM ${pid} 未生效: ${String(error)}`);
            }
        },
    });
}

/**
 * 清理陈旧守卫：
 *   读 guard → pid 死则只删文件；
 *   pid 活且 matchesShape（同一隧道命令）→ killProcessTree → 删文件；
 *   pid 活但形状不匹配（PID 复用/无关进程）或 cmdline 读不到 → 只删文件不 kill（绝不误杀）。
 * 读不到有效 guard（文件缺失/坏 JSON）时也顺手删掉残留文件（corrupt 守卫无保留价值）。
 */
export async function cleanupStaleGuard(guardPath: string, deps?: CleanupDeps): Promise<void> {
    const guard = readGuardFile(guardPath);
    const remove = () => {
        try {
            fs.rmSync(guardPath, { force: true });
        } catch (error) {
            getTunnelLog().warn(`[tunnel] process-guard 删除守卫文件失败 ${guardPath}: ${String(error)}`);
        }
    };
    if (!guard) {
        remove();
        return;
    }
    const isAlive = deps?.isAlive ?? isProcessAlive;
    const liveCmdline = deps?.liveCmdline ?? readLiveCmdline;
    const kill = deps?.kill ?? killProcessTree;
    if (!isAlive(guard.pid)) {
        remove();
        return;
    }
    const live = await liveCmdline(guard.pid);
    if (live && matchesShape(guard.argv, live)) {
        await kill(guard.pid);
    }
    remove();
}
