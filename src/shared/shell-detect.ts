/**
 * Windows 平台 Bash Shell 自动探测工具。
 *
 * 约束：
 * - 仅在首次调用时执行一次真实探测
 * - 后续调用始终复用缓存结果，避免反复触发 where / Get-Command / reg query
 * - null 结果也会缓存到当前进程生命周期内，避免重复探测
 *
 * 探测顺序：
 * 1. 通过 `where git` / `Get-Command git` 定位 git.exe，先以
 *    `git var GIT_SHELL_PATH`（Git for Windows 2.47+，任意安装布局，上游
 *    pi-durable 1.6.1 env/node.js #12408 修法本体）取自身 POSIX shell 路径
 *    `<root>\\usr\\bin\\sh.exe` 映射到 `<root>\\bin\\bash.exe` 启动器；旧版
 *    Git 落到 `<root>\\cmd\\git.exe` / `<root>\\bin\\git.exe` 布局推断兑底。
 *    必须先于 `where bash`：后者通常先命中 PATH 里更靠前的
 *    System32\\bash.exe（WSL 启动器）——对齐上游 #12408 的顺序不变量
 *    （git 推导的 Git Bash 排在通用 bash 查找之前）。
 * 2. 通过 `cmd.exe where bash` + `pwsh/powershell Get-Command bash -All` 直接查找
 *    （三条查询源串行短路，命中即返回，避免重复 spawn）。
 * 3. 常见安装路径枚举（Git / MSYS2 / Cygwin / WSL）。
 * 4. 注册表 `HKLM\\SOFTWARE\\GitForWindows` InstallPath 兜底。
 *
 * 关于 WindowsApps 下的 bash.exe：
 * - 路径形如 `C:\\Users\\<user>\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe` 实际是
 *   "App Execution Alias" 重解析点（IO_REPARSE_TAG_APPEXECLINK），不是真实文件。
 * - WindowsApps 目录有严格 ACL，且重解析点需要 Windows shell 跟随；Node 的 `fs.existsSync`
 *   通过 `stat()` 检测时会返回 false，即使 `where` 能列出该路径。
 * - 但 `CreateProcess` 能正确跟随该重解析点执行别名（通常指向 WSL 启动器）。
 *   因此选择策略：**优先选 fs 能验证的真实 bash；若全部候选都是别名，则返回首个别名作为兜底**，
 *   保证 `where bash` 输出唯一时仍能拿到可执行路径。
 * 
 * 
 * 
 * 上游 pi-coding-agent 0.87.x dist/utils/shell.js（移植参考，包已移除）；
 * 1.6.1 起采纳上游 pi-durable env/node.js #12408 的 git var 技术与顺序不变量
 * （git 推导先于通用 bash 查找），探测面为其超集（Get-Command 全候选、常见
 * 路径枚举、注册表、进程级缓存）
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { exec, execFile, execFileSync, execSync, spawnSync } from "node:child_process";
import { promisify } from "node:util";

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

let cachedBashPath: string | null | undefined;
let warmingBashPromise: Promise<string | null> | null = null;
const warnedMissingShellPaths = new Set<string>();

const POWERSHELL_PROBE_TIMEOUT_MS = 5000;
const POWERSHELL_BASH_GETCOMMAND_SCRIPT = [
    "$candidates = Get-Command bash -CommandType Application -All -ErrorAction SilentlyContinue",
    "foreach ($cmd in $candidates) {",
    "  if ($cmd.Path) { $cmd.Path }",
    "  elseif ($cmd.Source) { $cmd.Source }",
    "  else { $cmd.Definition }",
    "}",
].join("; ");

 

function pickFirstUsableBash(candidates: readonly string[]): string | null {
    // 顺序遍历候选路径，返回第一个 fs.existsSync 通过的真实文件。
    for (const candidate of candidates) {
        const normalized = candidate.trim();
        if (!normalized) continue;
        if (fs.existsSync(normalized)) {
            return normalized;
        }
    }
    return null;
}

function detectBashFromCommandLookup(): string | null {
    // 把 `where bash` 与 `Get-Command bash` 合并为一组串行短路查询，命中即返回：
    // 1) `cmd.exe where bash`（最快，仅一次 cmd 进程）
    // 2) `pwsh.exe Get-Command bash -All`（兼容宿主在 pwsh 中执行）
    // 3) `powershell.exe Get-Command bash -All`
    //
    // 候选过滤交给 pickFirstUsableBash —— 跳过 WindowsApps App Execution Alias，
    // 仅在 fs.existsSync 通过时返回。

    // 1) cmd.exe `where bash`
    try {
        const output = execSync("where bash", { stdio: "pipe", encoding: "utf8" }).trim();
        const detected = pickFirstUsableBash(output.split(/\r?\n/));
        if (detected) return detected;
    } catch {
        // PATH 中没有 bash，落到 PowerShell 兜底
    }

    // 2) pwsh / powershell `Get-Command bash -All`
    for (const shellExecutable of ["pwsh.exe", "powershell.exe"]) {
        let stdout: string;
        try {
            const result = spawnSync(
                shellExecutable,
                [
                    "-NoLogo",
                    "-NoProfile",
                    "-NonInteractive",
                    "-Command",
                    POWERSHELL_BASH_GETCOMMAND_SCRIPT,
                ],
                {
                    stdio: ["ignore", "pipe", "ignore"],
                    encoding: "utf8",
                    windowsHide: true,
                    timeout: POWERSHELL_PROBE_TIMEOUT_MS,
                },
            );
            if (result.error || !result.stdout) continue;
            stdout = result.stdout;
        } catch {
            continue;
        }

        const detected = pickFirstUsableBash(stdout.split(/\r?\n/));
        if (detected) return detected;
    }

    return null;
}

const POWERSHELL_GIT_GETCOMMAND_SCRIPT = [
    "$candidates = Get-Command git -CommandType Application -All -ErrorAction SilentlyContinue",
    "foreach ($cmd in $candidates) {",
    "  if ($cmd.Path) { $cmd.Path }",
    "  elseif ($cmd.Source) { $cmd.Source }",
    "  else { $cmd.Definition }",
    "}",
].join("; ");

/** Git for Windows 报告的 POSIX shell 后缀（`git var GIT_SHELL_PATH` 的返回
 *  形态）：`<root>\usr\bin\sh.exe`。上游 env/node.js 同款常量；显式用 win32
 *  语义解析，避免 Windows 路径在跨平台测试/宿主上被 posix normalize 误判。 */
const GIT_FOR_WINDOWS_SHELL_SUFFIX = path.win32.join("usr", "bin", "sh.exe");

function bashPathFromGitShellOutput(stdout: string): string | null {
    const gitShell = path.win32.normalize(stdout.trim());
    if (!gitShell.toLowerCase().endsWith(`\\${GIT_FOR_WINDOWS_SHELL_SUFFIX}`)) return null;
    return path.win32.join(gitShell.slice(0, -GIT_FOR_WINDOWS_SHELL_SUFFIX.length), "bin", "bash.exe");
}

function deriveBashFromGitPath(gitPath: string): string | null {
    const gitDir = path.win32.dirname(gitPath);
    const parentName = path.win32.basename(gitDir).toLowerCase();

    // 兼容 git 的常见目录布局：
    // - <root>\cmd\git.exe  → bash 在 <root>\bin\bash.exe
    // - <root>\bin\git.exe  → bash 同目录 <root>\bin\bash.exe
    // 两种情况安装根都是 git.exe 的祖父目录。
    if (parentName !== "cmd" && parentName !== "bin") {
        return null;
    }

    const gitInstallRoot = path.win32.dirname(gitDir);
    const bashCandidates = [
        path.win32.join(gitInstallRoot, "bin", "bash.exe"),
        // Git for Windows 完整版还会把真实 bash 二进制放在 usr\bin 下
        path.win32.join(gitInstallRoot, "usr", "bin", "bash.exe"),
    ];

    return pickFirstUsableBash(bashCandidates);
}

/** 上游 #12408 修法本体：问 git.exe 自己的 POSIX shell 在哪（Git 2.47+），
 *  任意安装布局（含 shim 目录代理的 git）均成立；bash 启动器取
 *  `<root>\bin\bash.exe`（负责设 MSYSTEM/PATH，上游同款，不取 usr\bin 的真
 *  bash 二进制）。旧版 Git 不认识 GIT_SHELL_PATH（非零退出），返回 null 落到
 *  布局推断 */
function bashFromGitShellPath(gitPath: string): string | null {
    let stdout: unknown;
    try {
        stdout = execFileSync(gitPath, ["var", "GIT_SHELL_PATH"], {
            stdio: ["ignore", "pipe", "ignore"],
            encoding: "utf8",
            windowsHide: true,
            timeout: POWERSHELL_PROBE_TIMEOUT_MS,
        });
    } catch {
        return null;
    }
    if (typeof stdout !== "string") return null;
    const bash = bashPathFromGitShellOutput(stdout);
    return bash && fs.existsSync(bash) ? bash : null;
}

function detectBashFromGitLocation(): string | null {
    // 利用 git.exe 的实际位置反推 Git Bash 安装根目录，适配各种自定义安装位置。
    //
    // 查询源串行尝试，命中即返回；不会重复 spawn：
    // 1) `cmd.exe where git`（最快，仅一次 cmd 进程）
    // 2) `pwsh.exe Get-Command git -All`
    // 3) `powershell.exe Get-Command git -All`
    //
    // seen 集合跨源共享，避免不同源给出同一路径时重复 fs.existsSync。
    const seen = new Set<string>();

    const tryGitPath = (line: string): string | null => {
        const trimmed = line.trim();
        if (!trimmed) return null;
        const key = trimmed.toLowerCase();
        if (seen.has(key)) return null;
        seen.add(key);
        if (!fs.existsSync(trimmed)) return null;
        // 先问 git 自身（任意布局），旧版 Git 落到布局推断
        return bashFromGitShellPath(trimmed) ?? deriveBashFromGitPath(trimmed);
    };

    // 1) cmd.exe `where git`
    try {
        const output = execSync("where git", { stdio: "pipe", encoding: "utf8" }).trim();
        for (const line of output.split(/\r?\n/)) {
            const bash = tryGitPath(line);
            if (bash) return bash;
        }
    } catch {
        // PATH 中没有 git，落到 PowerShell 兜底
    }

    // 2) pwsh / powershell `Get-Command git -All`
    for (const shellExecutable of ["pwsh.exe", "powershell.exe"]) {
        let stdout: string;
        try {
            const result = spawnSync(
                shellExecutable,
                [
                    "-NoLogo",
                    "-NoProfile",
                    "-NonInteractive",
                    "-Command",
                    POWERSHELL_GIT_GETCOMMAND_SCRIPT,
                ],
                {
                    stdio: ["ignore", "pipe", "ignore"],
                    encoding: "utf8",
                    windowsHide: true,
                    timeout: POWERSHELL_PROBE_TIMEOUT_MS,
                },
            );
            if (result.error || !result.stdout) continue;
            stdout = result.stdout;
        } catch {
            continue;
        }

        for (const line of stdout.split(/\r?\n/)) {
            const bash = tryGitPath(line);
            if (bash) return bash;
        }
    }

    return null;
}

function detectBashPathWindows(): string | null {
    // 1. 通过 git.exe 自报 / 布局推断定位 Git Bash（覆盖各种自定义安装路径）。
    //    必须先于 `where bash`：后者通常先命中 PATH 里更靠前的
    //    System32\bash.exe（WSL 启动器）——上游 pi-durable 1.6.1
    //    env/node.js getShellConfig 的 #12408 同款顺序（#12408 场景：Git 装
    //    在非 Program Files + WSL 启用，通用查找会选中 WSL 启动器而非
    //    Git Bash）
    const fromGitLocation = detectBashFromGitLocation();
    if (fromGitLocation) {
        return fromGitLocation;
    }

    // 2. 通过 `where bash` + `Get-Command bash` 直接查找（短路，命中即返回）
    const fromCommandLookup = detectBashFromCommandLookup();
    if (fromCommandLookup) {
        return fromCommandLookup;
    }

    // 3. 定义常见安装路径列表 (覆盖 Git, Cygwin, MSYS2, WSL)
    const systemDrive = process.env.SystemDrive || "C:";
    const programFiles = process.env.ProgramFiles || "C:\\Program Files";
    const programFilesX86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";

    const commonPaths = [
        // Git for Windows (最常见)
        path.win32.join(programFiles, "Git", "bin", "bash.exe"),
        path.win32.join(programFilesX86, "Git", "bin", "bash.exe"),
        // Cygwin
        path.win32.join(systemDrive, "cygwin64", "bin", "bash.exe"),
        path.win32.join(systemDrive, "cygwin", "bin", "bash.exe"),
        // MSYS2 (常用于 MinGW 环境)
        path.win32.join(systemDrive, "msys64", "usr", "bin", "bash.exe"),
        // WSL (Windows Subsystem for Linux - 遗留入口)
        path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "bash.exe"),
    ];

    const fromCommonPaths = pickFirstUsableBash(commonPaths);
    if (fromCommonPaths) {
        return fromCommonPaths;
    }

    // 4. 尝试查询注册表查找 Git for Windows (针对非标准安装路径)
    // 很多时候用户安装 Git 在 D:\Tools\Git 之类的地方，这步很关键
    try {
        const regOutput = execSync('reg query "HKLM\\SOFTWARE\\GitForWindows" /v "InstallPath"', {
            stdio: "pipe",
            encoding: "utf8",
        });

        // 解析输出，例如: InstallPath    REG_SZ    D:\Tools\Git
        const match = regOutput.match(/InstallPath\s+REG_SZ\s+(.*)/i);
        if (match?.[1]) {
            const gitInstallDir = match[1].trim();
            // 与 deriveBashFromGitPath 保持一致：先查 bin\bash.exe，再兜底 usr\bin\bash.exe
            const fromRegistry = pickFirstUsableBash([
                path.win32.join(gitInstallDir, "bin", "bash.exe"),
                path.win32.join(gitInstallDir, "usr", "bin", "bash.exe"),
            ]);
            if (fromRegistry) {
                return fromRegistry;
            }
        }
    } catch {
        // 注册表查询失败或未安装
    }

    return null;
}

async function pickFirstUsableBashAsync(candidates: readonly string[]): Promise<string | null> {
    for (const candidate of candidates) {
        const normalized = candidate.trim();
        if (!normalized) continue;
        try {
            await fs.promises.access(normalized);
            return normalized;
        } catch {
            // 不存在或不可访问
        }
    }
    return null;
}

async function existsAsync(filePath: string): Promise<boolean> {
    try {
        await fs.promises.access(filePath);
        return true;
    } catch {
        return false;
    }
}

async function bashFromGitShellPathAsync(gitPath: string): Promise<string | null> {
    let stdout: string;
    try {
        const res = await execFileAsync(gitPath, ["var", "GIT_SHELL_PATH"], {
            encoding: "utf8",
            windowsHide: true,
            timeout: POWERSHELL_PROBE_TIMEOUT_MS,
        });
        stdout = typeof res.stdout === "string" ? res.stdout : "";
    } catch {
        return null;
    }
    const bash = bashPathFromGitShellOutput(stdout);
    return bash && (await existsAsync(bash)) ? bash : null;
}

async function detectBashFromGitLocationAsync(): Promise<string | null> {
    const seen = new Set<string>();
    const tryGitPath = async (line: string): Promise<string | null> => {
        const trimmed = line.trim();
        if (!trimmed) return null;
        const key = trimmed.toLowerCase();
        if (seen.has(key)) return null;
        seen.add(key);
        if (!(await existsAsync(trimmed))) return null;
        return (await bashFromGitShellPathAsync(trimmed)) ?? deriveBashFromGitPath(trimmed);
    };

    try {
        const { stdout } = await execAsync("where git", { encoding: "utf8", windowsHide: true, timeout: POWERSHELL_PROBE_TIMEOUT_MS });
        for (const line of stdout.trim().split(/\r?\n/)) {
            const bash = await tryGitPath(line);
            if (bash) return bash;
        }
    } catch {
        // PATH 中没有 git，落到 PowerShell 兜底
    }

    for (const shellExecutable of ["pwsh.exe", "powershell.exe"]) {
        let stdout: string;
        try {
            const res = await execFileAsync(
                shellExecutable,
                ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", POWERSHELL_GIT_GETCOMMAND_SCRIPT],
                { encoding: "utf8", windowsHide: true, timeout: POWERSHELL_PROBE_TIMEOUT_MS },
            );
            stdout = typeof res.stdout === "string" ? res.stdout : "";
        } catch {
            continue;
        }
        if (!stdout) continue;
        for (const line of stdout.split(/\r?\n/)) {
            const bash = await tryGitPath(line);
            if (bash) return bash;
        }
    }

    return null;
}

async function detectBashFromCommandLookupAsync(): Promise<string | null> {
    try {
        const { stdout } = await execAsync("where bash", { encoding: "utf8", windowsHide: true, timeout: POWERSHELL_PROBE_TIMEOUT_MS });
        const detected = await pickFirstUsableBashAsync(stdout.trim().split(/\r?\n/));
        if (detected) return detected;
    } catch {
        // PATH 中没有 bash，落到 PowerShell 兜底
    }

    for (const shellExecutable of ["pwsh.exe", "powershell.exe"]) {
        let stdout: string;
        try {
            const res = await execFileAsync(
                shellExecutable,
                ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", POWERSHELL_BASH_GETCOMMAND_SCRIPT],
                { encoding: "utf8", windowsHide: true, timeout: POWERSHELL_PROBE_TIMEOUT_MS },
            );
            stdout = typeof res.stdout === "string" ? res.stdout : "";
        } catch {
            continue;
        }
        if (!stdout) continue;
        const detected = await pickFirstUsableBashAsync(stdout.split(/\r?\n/));
        if (detected) return detected;
    }

    return null;
}

async function detectBashPathWindowsAsync(): Promise<string | null> {
    const fromGitLocation = await detectBashFromGitLocationAsync();
    if (fromGitLocation) return fromGitLocation;

    const fromCommandLookup = await detectBashFromCommandLookupAsync();
    if (fromCommandLookup) return fromCommandLookup;

    const systemDrive = process.env.SystemDrive || "C:";
    const programFiles = process.env.ProgramFiles || "C:\\Program Files";
    const programFilesX86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    const commonPaths = [
        path.win32.join(programFiles, "Git", "bin", "bash.exe"),
        path.win32.join(programFilesX86, "Git", "bin", "bash.exe"),
        path.win32.join(systemDrive, "cygwin64", "bin", "bash.exe"),
        path.win32.join(systemDrive, "cygwin", "bin", "bash.exe"),
        path.win32.join(systemDrive, "msys64", "usr", "bin", "bash.exe"),
        path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "bash.exe"),
    ];
    const fromCommonPaths = await pickFirstUsableBashAsync(commonPaths);
    if (fromCommonPaths) return fromCommonPaths;

    try {
        const { stdout } = await execAsync('reg query "HKLM\\SOFTWARE\\GitForWindows" /v "InstallPath"', {
            encoding: "utf8",
            windowsHide: true,
            timeout: POWERSHELL_PROBE_TIMEOUT_MS,
        });
        const match = stdout.match(/InstallPath\s+REG_SZ\s+(.*)/i);
        if (match?.[1]) {
            const gitInstallDir = match[1].trim();
            const fromRegistry = await pickFirstUsableBashAsync([
                path.win32.join(gitInstallDir, "bin", "bash.exe"),
                path.win32.join(gitInstallDir, "usr", "bin", "bash.exe"),
            ]);
            if (fromRegistry) return fromRegistry;
        }
    } catch {
        // 注册表查询失败或未安装
    }

    return null;
}

/**
 * 异步预热 Bash shell 探测缓存，避免同步子进程探测阻塞事件循环。
 * 并发调用复用同一个 in-flight Promise；结果写入与 getDetectedBashPath() 共享的进程级缓存。
 */
export function warmDetectedShells(): Promise<string | null> {
    if (process.platform !== "win32") {
        return Promise.resolve(null);
    }
    if (cachedBashPath !== undefined) {
        return Promise.resolve(cachedBashPath);
    }
    if (!warmingBashPromise) {
        warmingBashPromise = detectBashPathWindowsAsync()
            .then((result) => {
                if (cachedBashPath === undefined) {
                    cachedBashPath = result;
                }
                return cachedBashPath;
            })
            .finally(() => {
                warmingBashPromise = null;
            });
    }
    return warmingBashPromise;
}

export function getDetectedBashPath(): string | null {
    if (process.platform !== "win32") {
        return null;
    }

    if (cachedBashPath !== undefined) {
        return cachedBashPath;
    }

    cachedBashPath = detectBashPathWindows();
    return cachedBashPath;
}

export function _resetWarnedShellPathsForTests(): void {
    warnedMissingShellPaths.clear();
}

/**
 * shell 选择顺序（用户 `!`/`!!` bash 与 harness 内置 bash 工具共用）：
 * - 用户显式配置了非空 shellPath：trim 后存在则返回 trim 结果；不存在则对同一路径仅
 *   console.warn 一次并回退自动探测（shared 模块不依赖宿主 logger）；
 * - 未配置或仅空白：取强探测结果；探测不到（含非 Windows）→ undefined，由调用方走各自默认分支
 *   （上游 pi 引擎包内 Unix /bin/bash→sh 兜底、用户 bash 报 shell_unavailable）。
 */
export function resolveBashShellPath(configuredShellPath?: string): string | undefined {
    const trimmed = configuredShellPath?.trim();
    if (trimmed) {
        if (fs.existsSync(trimmed)) {
            return trimmed;
        }
        if (!warnedMissingShellPaths.has(trimmed)) {
            warnedMissingShellPaths.add(trimmed);
            console.warn(
                `[shell-detect] Configured shellPath does not exist: "${trimmed}"; falling back to auto-detection`,
            );
        }
    }
    return getDetectedBashPath() ?? undefined;
}

