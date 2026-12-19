import { execFile } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
/** runGit 默认 maxBuffer */
const GIT_MAX_BUFFER = 32 * 1024 * 1024;

/** 单次 git 命令超时 */
const GIT_TIMEOUT_MS = 10_000;


class GitTimeoutError extends Error {
    name = "GitTimeoutError";
}

class GitExecError extends Error {
    name = "GitExecError";
    constructor(message: string, public stderr: string, public code: number) {
        super(message);
    }
}

export interface GitResult {
    stdout: string;
    stderr: string;
    code: number;
}

export interface RepoTarget {
    /** 展示用短名（主仓库 = 目录名，worktree = worktree 目录名）。 */
    name: string;
    /** 相对 workspaceDir 的路径（根仓库为 "."，客户端作为 key 与 ?repo= 参数）。 */
    relPath: string;
    absPath: string;
}

/**
 * 发现 workspace 下所有 git 仓库：
 * - 绑定根自身有 `.git` → relPath `"."`（排最前）；
 * - 一级子目录有 `.git` → relPath 为子目录名；
 * - 每个主仓库之后紧跟其 `.worktrees/*` 子目录内含 `.git` 的 worktree（`.git` 可为 gitdir 指针文件）。
 */
export function discoverRepos(workspaceDir: string): RepoTarget[] {
    const targets: RepoTarget[] = [];
    const collect = (absPath: string, relPath: string): void => {
        targets.push({ name: relPath === "." ? basename(absPath) : relPath, relPath, absPath });
        const worktreesDir = join(absPath, ".worktrees");
        if (!existsSync(worktreesDir)) return;
        let worktrees;
        try {
            worktrees = readdirSync(worktreesDir, { withFileTypes: true });
        } catch {
            return; // 不是目录或无权限：忽略
        }
        for (const entry of worktrees) {
            if (!entry.isDirectory()) continue;
            const worktreeAbs = join(worktreesDir, entry.name);
            if (!existsSync(join(worktreeAbs, ".git"))) continue;
            targets.push({
                name: entry.name,
                // relPath "."（根仓库）不带 "./" 前缀，保持干净路径
                relPath: relPath === "." ? `.worktrees/${entry.name}` : `${relPath}/.worktrees/${entry.name}`,
                absPath: worktreeAbs,
            });
        }
    };

    if (existsSync(join(workspaceDir, ".git"))) collect(workspaceDir, ".");
    let topLevel;
    try {
        topLevel = readdirSync(workspaceDir, { withFileTypes: true });
    } catch {
        return targets;
    }
    for (const entry of topLevel) {
        if (!entry.isDirectory()) continue;
        const abs = join(workspaceDir, entry.name);
        if (existsSync(join(abs, ".git"))) collect(abs, entry.name);
    }
    return targets;
}

/**
 * 调用 git CLI；强制 utf8 编码 + 固定环境变量。
 * - 超时 → 抛 GitTimeoutError
 * - 退出码非 0 但 stderr 为空 → 视为成功（覆盖 git diff --no-index 等场景）
 * - 退出码非 0 且 stderr 非空 → 抛 GitExecError
 */
export async function runGit(
    repoDir: string,
    args: string[],
    opts?: { timeoutMs?: number; maxBuffer?: number }
): Promise<GitResult> {
    return new Promise((resolve, reject) => {
        execFile(
            "git",
            args,
            {
                cwd: repoDir,
                env: {
                    ...process.env,
                    GIT_TERMINAL_PROMPT: "0",
                    LC_ALL: "C",
                    GIT_OPTIONAL_LOCKS: "0",
                },
                encoding: "utf8",
                timeout: opts?.timeoutMs ?? GIT_TIMEOUT_MS,
                maxBuffer: opts?.maxBuffer ?? GIT_MAX_BUFFER,
            },
            (err, stdout, stderr) => {
                if (err) {
                    const anyErr = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
                    // Node 在 timeout 触发时会 kill 子进程并设置 signal=SIGTERM 或 code=ETIMEDOUT
                    if (
                        anyErr.killed === true ||
                        anyErr.signal === "SIGTERM" ||
                        anyErr.code === "ETIMEDOUT"
                    ) {
                        return reject(new GitTimeoutError(`git ${args.join(" ")} timed out`));
                    }
                    const code = typeof anyErr.code === "number" ? anyErr.code : 1;
                    if (!stderr || String(stderr).trim() === "") {
                        // 退出码非 0 但 stderr 空 → 按成功返回
                        return resolve({ stdout: String(stdout ?? ""), stderr: "", code });
                    }
                    return reject(new GitExecError(`git ${args.join(" ")} failed`, String(stderr), code));
                }
                resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), code: 0 });
            }
        );
    });
}
