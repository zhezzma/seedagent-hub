/**
 * shell-env.ts — 抓一次登录 shell 的 PATH，补服务进程拿不到的那部分。
 *
 * 背景：agent 可执行文件常装在 ~/.local/bin、/opt/homebrew/bin 这类只有交互登录 shell 才有的目录里
 * （agy 的官方脚本就装在 ~/.local/bin）；由 systemd / pm2 / 桌面启动器拉起的服务进程看不到。
 * Zed 的做法是启动时 `util::shell_env::capture` 抓登录 shell 的全部环境变量；这里只取 PATH，
 * 并入 process.env.PATH（原有条目保留在前，新条目追加）。
 *
 * 只在 POSIX 做；shell 挂住（比如 rc 文件里等输入）到超时就放弃——探测 PATH 是优化，不是命脉。
 */
import { spawn as nodeSpawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { getAcpContext } from "./ctx.js";
import { resolveWinSystemExe } from "../../shared/win-process.js";

export interface CaptureLoginShellPathDeps {
    /** 登录 shell 路径（缺省 $SHELL）；没有就不做。 */
    readonly shell?: string;
    /** spawn 注入（测试）；缺省 node:child_process 的 spawn。 */
    readonly spawnImpl?: typeof nodeSpawn;
    /** 平台注入（测试）；缺省 process.platform。Windows 不做。 */
    readonly platform?: NodeJS.Platform;
    /** 超时（缺省 10s）。 */
    readonly timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const PATH_START = "__ACP_PATH_START__";
const PATH_END = "__ACP_PATH_END__";
/** 打印 PATH 的命令：-i 交互、-l 登录、-c 执行；用起止哨兵包住，避免 ~/.zshrc / ~/.bashrc 横幅污染 PATH；fish 单独用 string join 拼冒号。 */
const PRINT_PATH_POSIX = `printf '${PATH_START}%s${PATH_END}' "$PATH"`;
const PRINT_PATH_FISH = `printf '${PATH_START}%s${PATH_END}' (string join : -- $PATH)`;

function printPathCommand(shell: string): string {
    return /(?:^|[/\\])fish$/i.test(shell.trim()) ? PRINT_PATH_FISH : PRINT_PATH_POSIX;
}

/** 从登录 shell stdout 中提取 PATH：优先截取哨兵之间内容（过滤 rc 横幅）；无哨兵时仅接受单行有效 PATH（兼容简单桩）。 */
function extractCapturedPath(stdout: string): string | undefined {
    const start = stdout.indexOf(PATH_START);
    const end = start >= 0 ? stdout.indexOf(PATH_END, start + PATH_START.length) : -1;
    const raw = start >= 0 && end > start ? stdout.slice(start + PATH_START.length, end).trim() : stdout.includes("\n") ? "" : stdout.trim();
    if (!raw || raw.includes("\n") || raw.includes("\r")) return undefined;
    return raw.includes(":") && raw.split(":").filter(Boolean).length >= 2 ? raw : undefined;
}

/**
 * 在登录 shell 里打印 PATH 并返回；拿不到（没有 shell / Windows / 超时 / 输出不像 PATH）返回 undefined。
 * 结果必须是冒号分隔的至少两段——单段或空白都不采用，宁可少一个目录也不污染 PATH。
 */
export async function captureLoginShellPath(deps: CaptureLoginShellPathDeps = {}): Promise<string | undefined> {
    const platform = deps.platform ?? process.platform;
    const shell = "shell" in deps ? deps.shell : process.env.SHELL;
    if (platform === "win32" || !shell) return undefined;
    const spawnImpl = deps.spawnImpl ?? nodeSpawn;
    const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    return new Promise((resolve) => {
        let settled = false;
        let timer: NodeJS.Timeout | undefined;
        const finish = (value: string | undefined) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            resolve(value);
        };
        let child: ReturnType<typeof nodeSpawn>;
        try {
            child = spawnImpl(shell, ["-ilc", printPathCommand(shell)], { stdio: ["ignore", "pipe", "ignore"] });
        } catch (error) {
            getAcpContext().log.info(`[acp-agents] 登录 shell PATH 捕获失败（忽略）: ${error instanceof Error ? error.message : String(error)}`);
            return finish(undefined);
        }
        timer = setTimeout(() => {
            // rc 文件卡住（等输入/联网）：杀掉放弃，不能拖慢启动
            try {
                child.kill("SIGKILL");
            } catch {
                /* 进程已退出 */
            }
            getAcpContext().log.info(`[acp-agents] 登录 shell PATH 捕获超时（${timeoutMs}ms），忽略`);
            finish(undefined);
        }, timeoutMs);
        timer.unref?.();
        const decoder = new StringDecoder("utf8");
        let out = "";
        child.stdout?.on("error", () => {});
        child.stdout?.on("data", (chunk: Buffer | string) => {
            if (out.length >= 65_536) return;
            const piece = typeof chunk === "string" ? chunk : decoder.write(chunk);
            out += piece.slice(0, 65_536 - out.length);
        });
        child.once("error", () => finish(undefined));
        child.once("close", (code) => {
            if (out.length < 65_536) out += decoder.end().slice(0, 65_536 - out.length);
            finish(code === 0 ? extractCapturedPath(out) : undefined);
        });
    });
}

/**
 * 把登录 shell 的 PATH 并入 process.env.PATH（调用一次，启动期）：原条目在前、缺失的追加。
 * 返回是否发生了变更（测试 / 日志用）。
 */
export async function mergeLoginShellPath(deps: CaptureLoginShellPathDeps & { currentPath?: string } = {}): Promise<boolean> {
    const captured = await captureLoginShellPath(deps);
    if (!captured) return false;
    const current = deps.currentPath ?? process.env.PATH ?? "";
    const known = new Set(current.split(":").filter(Boolean));
    const missing = captured.split(":").filter((dir) => dir && !known.has(dir));
    if (!missing.length) return false;
    const merged = [current, ...missing].filter(Boolean).join(":");
    if (deps.currentPath === undefined) process.env.PATH = merged;
    getAcpContext().log.info(`[acp-agents] 已并入登录 shell 的 PATH 条目: ${missing.join(" ")}`);
    return true;
}

const WIN_REG_TIMEOUT_MS = 5_000;
const WIN_PATH_REG_KEYS = [
    "HKCU\\Environment",
    "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment",
] as const;

export interface CaptureWindowsPathDeps {
    /** spawn 注入（测试）；缺省 node:child_process 的 spawn。 */
    readonly spawnImpl?: typeof nodeSpawn;
    /** 平台注入（测试）；缺省 process.platform。非 win32 直接返回 undefined。 */
    readonly platform?: NodeJS.Platform;
    /** 单次 reg query 超时（缺省 5s）。 */
    readonly timeoutMs?: number;
    /** 展开 %VAR% 使用的环境变量表（测试注入）；缺省 process.env。 */
    readonly env?: NodeJS.ProcessEnv;
}

/** 大小写不敏感展开 Windows REG_EXPAND_SZ 里的 %VAR%（如 %LOCALAPPDATA%\agy\bin）。 */
function expandWinEnvVars(raw: string, env: NodeJS.ProcessEnv): string {
    const byLower = new Map<string, string>();
    for (const [k, v] of Object.entries(env)) {
        if (typeof v === "string") byLower.set(k.toLowerCase(), v);
    }
    return raw.replace(/%([^%]+)%/g, (full, name: string) => byLower.get(name.toLowerCase()) ?? full);
}

/** 解析 `reg query <key> /v Path` 的输出，提取 REG_SZ / REG_EXPAND_SZ 的值。 */
function parseRegPathOutput(stdout: string): string | undefined {
    const match = stdout.match(/^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/im);
    return match?.[1]?.trim() || undefined;
}

/** PowerShell 强制 UTF-8 输出读取 HKCU + HKLM 原始 Path（不展开 %VAR%，避免中文/非 ASCII 路径受 OEM 代码页乱码）。 */
const WIN_PS_READ_REG_PATH =
    "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;" +
    "$k1=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment');" +
    "$u=if($k1){$k1.GetValue('Path','',[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)}else{''};" +
    "$k2=[Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment');" +
    "$m=if($k2){$k2.GetValue('Path','',[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)}else{''};" +
    "[Console]::Write($u + ';' + $m)";

function runAndCollectUtf8(
    command: string,
    args: string[],
    spawnImpl: typeof nodeSpawn,
    timeoutMs: number,
): Promise<string | undefined> {
    return new Promise((resolve) => {
        let settled = false;
        let timer: NodeJS.Timeout | undefined;
        const finish = (value: string | undefined) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            resolve(value);
        };
        let child: ReturnType<typeof nodeSpawn>;
        try {
            child = spawnImpl(command, args, { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
        } catch {
            return finish(undefined);
        }
        timer = setTimeout(() => {
            try {
                child.kill("SIGKILL");
            } catch {
                /* 已退 */
            }
            finish(undefined);
        }, timeoutMs);
        timer.unref?.();
        const decoder = new StringDecoder("utf8");
        let out = "";
        child.stdout?.on("error", () => {});
        child.stdout?.on("data", (chunk: Buffer | string) => {
            if (out.length >= 65_536) return;
            const piece = typeof chunk === "string" ? chunk : decoder.write(chunk);
            out += piece.slice(0, 65_536 - out.length);
        });
        child.once("error", () => finish(undefined));
        child.once("close", (code) => {
            if (out.length < 65_536) out += decoder.end().slice(0, 65_536 - out.length);
            finish(code === 0 ? out : undefined);
        });
    });
}

function queryWinRegPath(
    key: string,
    spawnImpl: typeof nodeSpawn,
    timeoutMs: number,
    env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
    const regCmd = resolveWinSystemExe("System32\\reg.exe", "reg", env);
    return runAndCollectUtf8(regCmd, ["query", key, "/v", "Path"], spawnImpl, timeoutMs).then((out) =>
        out !== undefined ? parseRegPathOutput(out) : undefined,
    );
}

function queryWinPowerShellPath(
    spawnImpl: typeof nodeSpawn,
    timeoutMs: number,
    env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
    const psCmd = resolveWinSystemExe("System32\\WindowsPowerShell\\v1.0\\powershell.exe", "powershell.exe", env);
    return runAndCollectUtf8(psCmd, ["-NoProfile", "-NonInteractive", "-Command", WIN_PS_READ_REG_PATH], spawnImpl, timeoutMs).then((out) => {
        const trimmed = out?.trim();
        return trimmed ? trimmed : undefined;
    });
}

/**
 * 读取 Windows 注册表里的最新 User + Machine Path（并展开 %VAR%）：
 * 运行中的 Node 服务收不到新终端 install.ps1 / winget / npm -g 写入注册表的 PATH 更新，
 * 优先走 PowerShell 显式 UTF-8 读注册表（避免中文等非 ASCII 用户名受 OEM 代码页污染），
 * 不可用时回退原生 reg.exe（并过滤含 \uFFFD 的乱码段）。
 */
export async function captureWindowsRegistryPath(deps: CaptureWindowsPathDeps = {}): Promise<string | undefined> {
    const platform = deps.platform ?? process.platform;
    if (platform !== "win32") return undefined;
    const spawnImpl = deps.spawnImpl ?? nodeSpawn;
    const timeoutMs = deps.timeoutMs ?? WIN_REG_TIMEOUT_MS;
    const env = deps.env ?? process.env;
    const psRaw = await queryWinPowerShellPath(spawnImpl, timeoutMs, env);
    const rawValues =
        psRaw !== undefined
            ? [psRaw]
            : await Promise.all(WIN_PATH_REG_KEYS.map((key) => queryWinRegPath(key, spawnImpl, timeoutMs, env)));
    const segments = rawValues
        .filter((v): v is string => Boolean(v))
        .flatMap((v) => expandWinEnvVars(v, env).split(";"))
        .map((s) => s.trim())
        .filter((s) => Boolean(s) && !s.includes("\uFFFD"));
    return segments.length ? segments.join(";") : undefined;
}

const normalizeWinDir = (dir: string) => dir.trim().replace(/^"(.*)"$/, "$1").replace(/[\\/]+$/, "").toLowerCase();

/** 把 Windows 注册表里的最新 Path 增量并入 process.env.PATH（保留原条目在前、大小写不敏感去重）。 */
export async function mergeWindowsRegistryPath(deps: CaptureWindowsPathDeps & { currentPath?: string } = {}): Promise<boolean> {
    const captured = await captureWindowsRegistryPath(deps);
    if (!captured) return false;
    const current = deps.currentPath ?? process.env.PATH ?? "";
    const known = new Set(current.split(";").map(normalizeWinDir).filter(Boolean));
    const missing: string[] = [];
    for (const dir of captured.split(";")) {
        const cleaned = dir.trim();
        const key = normalizeWinDir(cleaned);
        if (!key || known.has(key)) continue;
        known.add(key);
        missing.push(cleaned);
    }
    if (!missing.length) return false;
    const merged = [current, ...missing].filter(Boolean).join(";");
    if (deps.currentPath === undefined) process.env.PATH = merged;
    getAcpContext().log.info(`[acp-agents] 已并入 Windows 注册表的 PATH 条目: ${missing.join("; ")}`);
    return true;
}

/** 跨平台刷新当前进程 PATH：Windows 读注册表，POSIX 抓登录 shell。 */
export async function refreshSystemPath(): Promise<boolean> {
    return process.platform === "win32" ? mergeWindowsRegistryPath() : mergeLoginShellPath();
}
