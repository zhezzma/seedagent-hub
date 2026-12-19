/**
 * 交互式命令检测（纯函数，无副作用）——自 src/extensions/interactive-shell/commands.ts（2026-10 更名 shell-gate）
 * 上提为共享 utils（2026-10，master 裁决：补齐 `!` 命令路径守门；agent 核心不得反向
 * import 扩展实现，扩展与宿主 `!` 处理器共用本模块）。
 *
 * 两个消费方：
 * - shell-gate 扩展（ToolTask.beforeTool）：拦截模型经 bash 工具发起的交互命令；
 * - CommandHandler.handleBashCommand：拦截用户 `!` 命令（旧实现完全绕过守门）。
 */

/** 拒绝占位文案（旧 user_bash 契约同款，逐字保留）。 */
export const INTERACTIVE_BLOCKED_REASON = "(interactive commands are not supported by this host)";

export interface InteractiveShellCommandEnv {
    additional?: string;
    exclude?: string;
}

export interface ParsedInteractiveShellCommand {
    command: string;
    forceInteractive: boolean;
}

// 默认交互命令覆盖编辑器、pager、git 交互操作与常见 TUI。
const DEFAULT_INTERACTIVE_COMMANDS = [
    "vim",
    "nvim",
    "vi",
    "nano",
    "emacs",
    "pico",
    "micro",
    "helix",
    "hx",
    "kak",
    "less",
    "more",
    "most",
    // git commit/rebase/merge 等基础命令不在此列：前缀匹配过宽，
    // 会误拦 git commit -m / git rebase --abort / git merge --no-edit 等非交互变体。
    // 需要交互终端时用 `!i git commit` 强制触发。
    "git add -p",
    "git add --patch",
    "git add -i",
    "git add --interactive",
    "git stash -p",
    "git stash --patch",
    "git reset -p",
    "git reset --patch",
    "git checkout -p",
    "git checkout --patch",
    "git difftool",
    "git mergetool",
    "htop",
    "top",
    "btop",
    "glances",
    "ranger",
    "nnn",
    "lf",
    "mc",
    "vifm",
    "tig",
    "lazygit",
    "gitui",
    "fzf",
    "sk",
    "ssh",
    "telnet",
    "mosh",
    "psql",
    "mysql",
    "sqlite3",
    "mongosh",
    "redis-cli",
    "kubectl edit",
    "kubectl exec -it",
    "docker exec -it",
    "docker run -it",
    "tmux",
    "screen",
    "ncdu",
];

function splitCommandList(value: string | undefined): string[] {
    return value?.split(",").map((item) => item.trim()).filter(Boolean) ?? [];
}

function getDefaultEnv(): InteractiveShellCommandEnv {
    return {
        additional: process.env.INTERACTIVE_COMMANDS,
        exclude: process.env.INTERACTIVE_EXCLUDE,
    };
}

function commandMatchesPrefix(command: string, candidate: string): boolean {
    return command === candidate || command.startsWith(`${candidate} `) || command.startsWith(`${candidate}\t`);
}

// 按 shell 连接符与换行切分，使 `cd x && vim a`、`echo hi; htop`、`cat x | less`、
// 多行粘贴的 `echo hi\nvim file` 这类命令的每个子命令都能被独立识别。
// 切分时感知单/双引号，避免把 `echo "done && less foo"` 这类引号内的连接符或
// 命令名误切误判；引号内的真实换行同理不切分（\r 随段尾 trim 清除）。
function splitShellSegments(command: string): string[] {
    const segments: string[] = [];
    let current = "";
    let quote: "'" | '"' | null = null;

    for (let i = 0; i < command.length; i++) {
        const char = command[i];

        if (quote) {
            current += char;
            if (char === quote) {
                quote = null;
            }
            continue;
        }

        if (char === "'" || char === '"') {
            quote = char;
            current += char;
            continue;
        }

        const two = command.slice(i, i + 2);
        if (two === "||" || two === "&&") {
            segments.push(current);
            current = "";
            i++;
            continue;
        }

        // \n 同为分隔符：多行粘贴输入的每个子命令都要过守门，否则换行成逃逸口
        // （2026-10 审核 Minor 1；\r 随段尾 trim 清除）。
        if (char === ";" || char === "|" || char === "&" || char === "\n") {
            segments.push(current);
            current = "";
            continue;
        }

        current += char;
    }

    segments.push(current);

    return segments.map((segment) => segment.trim()).filter(Boolean);
}

export function getInteractiveCommands(env: InteractiveShellCommandEnv = getDefaultEnv()): string[] {
    const excluded = new Set(splitCommandList(env.exclude).map((command) => command.toLowerCase()));
    return [...DEFAULT_INTERACTIVE_COMMANDS, ...splitCommandList(env.additional)]
        .filter((command) => !excluded.has(command.toLowerCase()));
}

export function isInteractiveCommand(command: string, env?: InteractiveShellCommandEnv): boolean {
    const segments = splitShellSegments(command.toLowerCase());
    const candidates = getInteractiveCommands(env).map((candidate) => candidate.toLowerCase());

    return segments.some((segment) => candidates.some((candidate) => commandMatchesPrefix(segment, candidate)));
}

export function parseInteractiveShellCommand(command: string): ParsedInteractiveShellCommand {
    if (command.startsWith("i ") || command.startsWith("i\t")) {
        return { command: command.slice(2).trim(), forceInteractive: true };
    }

    return { command, forceInteractive: false };
}
