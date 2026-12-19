/**
 * presets.ts — 内置 ACP agent 预设：三个主流 agent 的启动方式、安装来源与登录提示。
 *
 * 「内置」的含义：**装好就自动可用**——PATH 上探测到可执行文件，无需配置就进工具表；
 * 没装的可以在设置卡一键装（npm 型装进受管目录；agy 走官方脚本），或在对话里让主 agent 帮忙装。
 * 受管安装只在用户点了按钮 / 主 agent 明确调用时发生——不静默往环境里装第三方 CLI。
 *
 * 启动命令一律用「装好后在 PATH 上的可执行文件名」，不用 npx：npx 永远在 PATH 上，
 * 拿它探测等于永远「已安装」，首次连接还会静默触发大包下载。
 *
 * 事实（2026-12-08 对照官方文档 / npm 包元数据）：
 * - agy（Antigravity CLI）：`agy acp` 是 ACP server，协议 v1；单文件二进制，官方脚本装到 ~/.local/bin/agy
 *   （也有 brew cask / winget）；`agy acp --login` 终端登录；取代了 Gemini CLI（免费档 2026-06-18 起）。
 * - claude：npm 包 @agentclientprotocol/claude-agent-acp，bin claude-agent-acp。
 * - codex：npm 包 @agentclientprotocol/codex-acp，bin codex-acp。
 */
import { findExecutable as baseFindExecutable, type FindExecutableDeps } from "../../shared/win-process.js";

export type { FindExecutableDeps };

/** Windows agy 官方 install.ps1 默认落点 %LOCALAPPDATA%\agy\bin，由 acp-agents 注入，不污染通用 win-process 工具。 */
export const ACP_EXTRA_WIN_LOCAL_DIRS: readonly (readonly string[])[] = [["agy", "bin"]];

/** acp-agents 专用可执行文件探测：在通用 findExecutable 基础上追加 agy Windows 兜底目录。 */
export function findExecutable(name: string, deps: FindExecutableDeps = {}): string | undefined {
    return baseFindExecutable(name, {
        ...deps,
        extraWinLocalDirs: deps.extraWinLocalDirs
            ? [...ACP_EXTRA_WIN_LOCAL_DIRS, ...deps.extraWinLocalDirs]
            : ACP_EXTRA_WIN_LOCAL_DIRS,
    });
}

/** 安装来源：npm 包（受管安装到 vendor 目录）或官方安装脚本（仅 posix，装到用户目录；Windows 给手动指引）。 */
export type AcpInstallSource =
    | { readonly kind: "npm"; readonly package: string; readonly bin: string }
    | { readonly kind: "script"; readonly posix: string; readonly verifyBin: string; readonly winHint?: string };

export interface AcpAgentPreset {
    /** 预设 id，同时是默认别名（工具名 acp_<id>）。 */
    readonly id: string;
    readonly displayName: string;
    /** 启动命令：装好后在 PATH 上的可执行文件名。 */
    readonly command: string;
    readonly args: readonly string[];
    /** 官方安装命令（设置卡展示；不含登录步骤）。 */
    readonly install: string;
    /** 对话内登录用的命令（acp_login 的缺省；agent 自报的终端型登录方式优先）。 */
    readonly login?: string;
    /** 安装来源（设置卡一键安装 / 更新用）。 */
    readonly source: AcpInstallSource;
}

export const AGENT_PRESETS: readonly AcpAgentPreset[] = [
    {
        id: "agy",
        displayName: "Antigravity",
        command: "agy",
        args: ["acp"],
        install: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
        login: "agy acp --login",
        source: {
            kind: "script",
            posix: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
            verifyBin: "agy",
            winHint: "irm https://antigravity.google/cli/install.ps1 | iex",
        },
    },
    {
        id: "claude",
        displayName: "Claude Code",
        command: "claude-agent-acp",
        args: [],
        install: "npm install -g @agentclientprotocol/claude-agent-acp",
        source: { kind: "npm", package: "@agentclientprotocol/claude-agent-acp", bin: "claude-agent-acp" },
    },
    {
        id: "codex",
        displayName: "Codex",
        command: "codex-acp",
        args: [],
        install: "npm install -g @agentclientprotocol/codex-acp",
        source: { kind: "npm", package: "@agentclientprotocol/codex-acp", bin: "codex-acp" },
    },
];


