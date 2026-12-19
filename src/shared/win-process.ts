/**
 * win-process.ts — Windows 子进程安全转义、可执行文件 PATH 探测与系统路径解析的共享底层工具。
 *
 * 独立成零业务依赖模块，供 `src/utils/process-tree.ts`、`src/agent/extension/npm-spawn.ts`
 * 及各扩展共用，避免跨扩展导入、循环依赖与安全修补漂移。
 */
import { accessSync, constants as fsConstants, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve, win32 } from "node:path";

/** PATH 之外总要看的兜底目录：服务进程常拿不到登录 shell 或新装 CLI 写入注册表的 PATH。 */
const FALLBACK_DIRS_POSIX = [".local/bin"] as const;
const FALLBACK_DIRS_ABSOLUTE_POSIX = ["/opt/homebrew/bin", "/usr/local/bin"] as const;
/** Windows winget 默认落点 WinGet\Links（扩展自有目录由调用方经 extraWinLocalDirs 注入）。 */
const FALLBACK_DIRS_WIN_LOCAL = [["Microsoft", "WinGet", "Links"]] as const;
const FALLBACK_DIRS_WIN_HOME = [[".local", "bin"]] as const;

export interface FindExecutableDeps {
    /** PATH 值注入（测试）；缺省 process.env.PATH。 */
    readonly pathEnv?: string;
    /** 平台注入（测试）；缺省 process.platform。 */
    readonly platform?: NodeJS.Platform;
    /** PATHEXT 注入（测试，仅 win32 分支用）；缺省 process.env.PATHEXT。 */
    readonly pathext?: string;
    /** 用户目录注入（测试，兜底目录用）；缺省 os.homedir()。传空串可禁用。 */
    readonly homeDir?: string;
    /** Windows LOCALAPPDATA 注入（测试，兜底目录用）；缺省 process.env.LOCALAPPDATA。传空串可禁用。 */
    readonly localAppData?: string;
    /** Windows LOCALAPPDATA 下额外兜底子目录（调用方扩展注入，如 acp-agents 的 `[["agy", "bin"]]`）。 */
    readonly extraWinLocalDirs?: readonly (readonly string[])[];
}

/**
 * 在 PATH 上找可执行文件，返回绝对路径；找不到返回 undefined。
 * PATH 上没有时再查兜底目录（POSIX：~/.local/bin、/opt/homebrew/bin、/usr/local/bin；
 * Windows：extraWinLocalDirs、%LOCALAPPDATA%\Microsoft\WinGet\Links、%USERPROFILE%\.local\bin）——
 * PATH 上的优先，用户自己的安装不被覆盖。POSIX 要求是普通文件且有执行位；win32 按 PATHEXT 补扩展名、只要求文件存在。
 * 空 PATH 段（POSIX 语义是「当前目录」）一律跳过——不拿 cwd 里的同名文件充数。
 */
export function findExecutable(name: string, deps: FindExecutableDeps = {}): string | undefined {
    const platform = deps.platform ?? process.platform;
    const pathEnv = deps.pathEnv ?? process.env.PATH ?? "";
    // Windows 宿主机上注入 platform:"linux" 跑测试时，pathEnv 可能是 Windows 路径（含 ";" 或盘符 "C:\"），
    // 也可能是显式传入的 POSIX 路径（如 "/usr/bin:/usr/local/bin"）：按路径形态判断分隔符，两者兼顾
    const isWinStylePath =
        platform === "win32" ||
        (process.platform === "win32" && (pathEnv.includes(";") || /^"?[A-Za-z]:[\\/]/.test(pathEnv.trim())));
    const pathSep = isWinStylePath ? ";" : ":";
    let home = deps.homeDir;
    if (home === undefined) {
        try {
            home = homedir();
        } catch {
            home = "";
        }
    }
    let fallback: string[] = [];
    if (platform !== "win32") {
        fallback = [...(home ? [join(home, ...FALLBACK_DIRS_POSIX)] : []), ...FALLBACK_DIRS_ABSOLUTE_POSIX];
    } else {
        const localAppData = deps.localAppData !== undefined ? deps.localAppData : (process.env.LOCALAPPDATA ?? "");
        const winLocalDirs: readonly (readonly string[])[] = [
            ...(deps.extraWinLocalDirs ?? []),
            ...FALLBACK_DIRS_WIN_LOCAL,
        ];
        fallback = [
            ...(localAppData ? winLocalDirs.map((segments) => join(localAppData, ...segments)) : []),
            ...(home ? FALLBACK_DIRS_WIN_HOME.map((segments) => join(home, ...segments)) : []),
        ];
    }
    const searchDirs = [...pathEnv.split(pathSep), ...fallback];
    const pathext = platform === "win32" ? (deps.pathext ?? process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD") : "";
    // Windows 下优先按 PATHEXT 补扩展名再试裸名：全局 npm 会在同目录放无后缀 POSIX sh 脚本与 .cmd，
    // 裸名排前面会误命中无法由 CreateProcess 执行的 sh 脚本；若 name 自身已带扩展名则裸名优先。
    // 仅保留 CreateProcess / cmd.exe 可直接执行的 .com/.exe/.bat/.cmd，过滤 .vbs/.js/.msc 等脚本后缀。
    const exts = pathext
        ? pathext
              .split(";")
              .map((ext) => ext.trim())
              .filter(Boolean)
              .map((ext) => (ext.startsWith(".") ? ext : `.${ext}`))
              .filter((ext) => /^\.(com|exe|bat|cmd)$/i.test(ext))
        : [];
    const hasKnownExt = exts.some((ext) => name.toLowerCase().endsWith(ext.toLowerCase()));
    const names = exts.length
        ? hasKnownExt
            ? [name, ...exts.map((ext) => name + ext)]
            : [...exts.map((ext) => name + ext), name]
        : [name];
    for (const rawDir of searchDirs) {
        // Windows PATH 常见含空格目录被双引号包裹（如 "C:\Program Files\nodejs"），需去外层引号再拼接
        const dir = platform === "win32" ? rawDir.trim().replace(/^"(.*)"$/, "$1") : rawDir;
        if (!dir) continue;
        for (const candidate of names) {
            const full = join(dir, candidate);
            try {
                if (!statSync(full).isFile()) continue;
                if (platform !== "win32") accessSync(full, fsConstants.X_OK);
                return full;
            } catch {
                // 不存在 / 无执行位：试下一个
            }
        }
    }
    return undefined;
}

/**
 * Windows `cmd.exe /d /s /v:off /c` 用的单参数安全转义（防 BatBadBut / CVE-2024-27980 命令注入）：
 * 1. 先将参数中的 CR/LF（`\r`/`\n`）有损替换为单个空格（`cmd.exe` 单行命令无法安全承载字面换行，避免截断或注入新命令），
 *    再按 MSVCRT CommandLineToArgvW 规则转义引号与反斜杠并包外层引号；
 * 2. 再用 cmd 脱字符 `^` 转义所有 cmd.exe 元字符 `[()%!^"<>&|]`（含引号本身，令 cmd.exe 全程处于非引号态逐字透传）；
 * 3. `forBatch = true`（调用标准 `%*` 原样转发型 `.cmd`/`.bat` shim，如 npm / cmd-shim / corepack 生成的 claude-agent-acp / codex-acp）
 *    时做两层 `^` 转义：外层 `cmd /c` 消耗第一层，`.cmd` 内直接转发 `%*` 消耗第二层，下游可执行文件收到除 CR/LF 外无损的原参数。
 *    安全前提：无注入语义仅对原样转发 `%*` 的标准 shim 成立；若目标批处理内部使用 `CALL ... %*`、`SET "ARGS=%*"`、
 *    `enabledelayedexpansion` 或对 `%*`/`%1` 做二次展开重解析，cmd.exe 会再次解释元字符，不可将本函数视作对任意批处理脚本的通用无注入保证。
 */
export function quoteWinCmdArg(arg: string, forBatch = false): string {
    const msvcrt = `"${arg
        .replace(/[\r\n]+/g, " ")
        .replace(/(\\*)"/g, '$1$1\\"')
        .replace(/(\\+)$/, "$1$1")}"`;
    const once = msvcrt.replace(/[()%!^"<>&|]/g, "^$&");
    return forBatch ? once.replace(/[()%!^"<>&|]/g, "^$&") : once;
}

/**
 * 剥离 Windows 文件名末段尾随空格与点（NTFS/Win32 会静默忽略如 `shim.cmd ` / `shim.cmd.` 的尾部点/空格，
 * 避免 `/\.(cmd|bat)$/i` 被绕过导致 BatBadBut 命令注入）。保留 `.` 与 `..`。
 */
export function stripWinTrailingDotsAndSpaces(target: string): string {
    const lastSep = Math.max(target.lastIndexOf("\\"), target.lastIndexOf("/"));
    const dir = lastSep >= 0 ? target.slice(0, lastSep + 1) : "";
    const base = lastSep >= 0 ? target.slice(lastSep + 1) : target;
    if (base === "." || base === "..") return target;
    const cleaned = base.replace(/[. ]+$/, "");
    return cleaned ? `${dir}${cleaned}` : target;
}

/** Windows `cmd.exe /d /s /v:off /c` 可执行文件路径包装（路径本身不含引号，剥离尾随空格/点并隔离 `%` 防环境变量展开）。 */
export function quoteWinCmdExecutable(target: string): string {
    const cleaned = stripWinTrailingDotsAndSpaces(target.replace(/[\r\n"]+/g, ""));
    return `"${cleaned.replace(/%/g, '"^%"')}"`;
}

/** 读取环境变量值：Windows 下大小写不敏感匹配（后者覆盖前者），POSIX 下精确匹配。 */
export function getEnvCaseInsensitive(
    env: Record<string, string | undefined>,
    key: string,
    platform: NodeJS.Platform = process.platform,
): string | undefined {
    if (platform !== "win32") return env[key];
    const target = key.toLowerCase();
    let matched: string | undefined;
    for (const [k, v] of Object.entries(env)) {
        if (k.toLowerCase() === target) matched = v;
    }
    return matched;
}

/**
 * 合并环境变量：Windows 下按大小写不敏感去重（后者覆盖前者并移除不同大小写的旧键），
 * 消除 `{ ...process.env, PATH: ... }` 产生 `Path` + `PATH` / `Pathext` + `PATHEXT` 双键漂移。
 */
export function mergeEnvCaseInsensitive(
    base: Record<string, string | undefined>,
    overrides?: Record<string, string | undefined>,
    platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
    if (platform !== "win32") {
        return overrides ? { ...base, ...overrides } : { ...base };
    }
    const out: NodeJS.ProcessEnv = {};
    const keyByLower = new Map<string, string>();
    const apply = (source: Record<string, string | undefined>) => {
        for (const [k, v] of Object.entries(source)) {
            const lower = k.toLowerCase();
            const prevKey = keyByLower.get(lower);
            if (v === undefined) {
                if (prevKey !== undefined) {
                    delete out[prevKey];
                    keyByLower.delete(lower);
                }
                continue;
            }
            if (prevKey !== undefined && prevKey !== k) {
                delete out[prevKey];
            }
            out[k] = v;
            keyByLower.set(lower, k);
        }
    };
    apply(base);
    if (overrides) apply(overrides);
    return out;
}

function isExistingFile(filePath: string): boolean {
    try {
        return statSync(filePath).isFile();
    } catch {
        return false;
    }
}

function winSearchExts(pathext?: string): string[] {
    const raw = pathext ?? process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD";
    const exts: string[] = [];
    for (const part of raw.split(";")) {
        const ext = part.trim().toLowerCase();
        if (/^\.(exe|com|bat|cmd)$/.test(ext) && !exts.includes(ext)) exts.push(ext);
    }
    for (const fallback of [".com", ".exe", ".bat", ".cmd"]) {
        if (!exts.includes(fallback)) exts.push(fallback);
    }
    return exts;
}

/**
 * 优先通过 `SystemRoot` / `WINDIR` 拼接 Windows 系统可执行文件的绝对路径（防裸名命中不可信 PATH/cwd）；
 * 两者均未设置时退回裸名。
 */
export function resolveWinSystemExe(
    relativePath: string,
    fallback: string,
    env: Record<string, string | undefined> = process.env,
): string {
    const sysRoot = getEnvCaseInsensitive(env, "SystemRoot", "win32") || getEnvCaseInsensitive(env, "WINDIR", "win32");
    return sysRoot ? win32.join(sysRoot, relativePath) : fallback;
}

/**
 * Windows 下解析命令目标：
 * - 含路径分隔符的绝对/相对路径始终相对 `cwd`（缺省 `process.cwd()`）解析并按需补全 .com/.exe/.bat/.cmd；
 * - 裸命令名（无论是否自带 .exe/.com/.bat/.cmd 后缀）默认只查 `PATH` 与受信任兜底目录（`searchCwd = false`），
 *   未命中时在调用 `spawn` 前直接抛出 ENOENT 错误，防止 libuv/CreateProcess 回退搜索不可信工作区 `cwd` 引发劫持；
 * - 仅在模拟 `cmd.exe` 终端行为时显式传 `searchCwd: true` 令 `cwd` 优先于 `PATH`（未命中时原样返回以支持内置命令/shell 透传）。
 */
export function resolveWinCommandTarget(
    command: string,
    options: {
        platform?: NodeJS.Platform;
        pathEnv?: string;
        cwd?: string;
        pathext?: string;
        searchCwd?: boolean;
        /** Windows LOCALAPPDATA 下额外兜底子目录（透传给 findExecutable，如 acp-agents 传入 `[["agy", "bin"]]`） */
        extraWinLocalDirs?: FindExecutableDeps["extraWinLocalDirs"];
    } = {},
): string {
    const platform = options.platform ?? process.platform;
    if (platform !== "win32") return command;
    const normalized = stripWinTrailingDotsAndSpaces(command);
    const hasWinExecExt = /\.(cmd|bat|exe|com)$/i.test(normalized);
    const isBare = !normalized.includes("\\") && !normalized.includes("/");
    const exts = winSearchExts(options.pathext);
    const baseDir = options.cwd ? resolve(options.cwd) : process.cwd();
    if (!isBare) {
        if (hasWinExecExt) return normalized;
        // 含路径分隔符的无后缀绝对/相对路径（如 ./gradlew、.\bin\tool、C:\...\npm\claude-agent-acp）：相对 cwd 解析
        const basePath = isAbsolute(normalized) ? normalized : resolve(baseDir, normalized);
        for (const ext of exts) {
            const candidate = `${basePath}${ext}`;
            if (isExistingFile(candidate)) return candidate;
        }
        return normalized;
    }
    if (options.searchCwd) {
        // cmd.exe 终端语义：裸命令 cwd 优先于 PATH
        if (hasWinExecExt) {
            const local = join(baseDir, normalized);
            if (isExistingFile(local)) return local;
        } else {
            for (const ext of exts) {
                const local = join(baseDir, `${normalized}${ext}`);
                if (isExistingFile(local)) return local;
            }
        }
    }
    const resolved = normalized
        ? findExecutable(normalized, {
              platform,
              ...(options.pathEnv !== undefined ? { pathEnv: options.pathEnv } : {}),
              ...(options.pathext !== undefined ? { pathext: options.pathext } : {}),
              ...(options.extraWinLocalDirs !== undefined ? { extraWinLocalDirs: options.extraWinLocalDirs } : {}),
          })
        : undefined;
    if (resolved) return stripWinTrailingDotsAndSpaces(resolved);
    if (options.searchCwd) return normalized;
    throw Object.assign(new Error(`spawn ${command} ENOENT`), { code: "ENOENT" });
}

/**
 * Windows 下解析命令是否需要走 cmd.exe 包装（.cmd/.bat、相对/绝对无后缀路径或 PATH/cwd 上解析为 .cmd/.bat 的裸命令名）。
 * 批处理双层转义面向 npm / cmd-shim / corepack 这类 `%*` 原样转发型 shim（安全前提见 `quoteWinCmdArg`）。
 */
export function resolveWinBatchSpawn(
    command: string,
    args: readonly string[],
    platform: NodeJS.Platform = process.platform,
    pathEnv?: string,
    cwd?: string,
    pathext?: string,
    options: {
        searchCwd?: boolean;
        /** Windows LOCALAPPDATA 下额外兜底子目录（透传给 resolveWinCommandTarget → findExecutable） */
        extraWinLocalDirs?: FindExecutableDeps["extraWinLocalDirs"];
    } = {},
): { command: string; args: string[]; windowsVerbatimArguments?: boolean; isBatch: boolean } {
    if (platform !== "win32") return { command, args: [...args], isBatch: false };
    const target = stripWinTrailingDotsAndSpaces(
        resolveWinCommandTarget(command, {
            platform,
            pathEnv,
            cwd,
            pathext,
            searchCwd: options.searchCwd,
            extraWinLocalDirs: options.extraWinLocalDirs,
        }),
    );
    if (/\.(cmd|bat)$/i.test(target)) {
        const line = [quoteWinCmdExecutable(target), ...args.map((arg) => quoteWinCmdArg(arg, true))].join(" ");
        return {
            command: getEnvCaseInsensitive(process.env, "ComSpec", "win32") || resolveWinSystemExe("System32\\cmd.exe", "cmd.exe"),
            args: ["/d", "/s", "/v:off", "/c", `"${line}"`],
            windowsVerbatimArguments: true,
            isBatch: true,
        };
    }
    return { command: target, args: [...args], isBatch: false };
}
