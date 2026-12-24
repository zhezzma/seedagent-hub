/**
 * permission-gate 分类器（Task 2）：纯函数，无 node 内置依赖。
 *
 * 文件工具固定面；bash/powershell 按 `&&`/`||`/`;`/`|` 切段后逐段做词表/信号
 * 分类（PS 语句分隔符同为 `;`/`|`，同一刀切），效果并集（SURFACES 序去重）。
 * **不做完整 shell 解析**——`echo rm -rf` 类拼接绕过属 v1 边界（设计 §7：
 * execute 面可自配规则收紧）。
 */
import type { PermissionSurface } from "./policy.js";
import { SURFACES } from "./policy.js";

/** Opaque capabilities cannot prove the concrete file or command before the operation. */
export type OpaquePermissionScope = "terminal-shell" | "terminal-output" | "agent-delegate" | "agent-result" | "agent-history" | "capability-docs";

export interface Classification {
    opaque?: OpaquePermissionScope;
    /** 文件工具固定面（read→read；write/edit→write）；bash 缺省。 */
    surface?: PermissionSurface;
    /** bash：各段效果并集（SURFACES 序、去重）。 */
    effects: PermissionSurface[];
    /** 文件工具 = path 原样；bash = 整条命令文本。 */
    subject: string;
    /** 任一段无信号命中（execute 面 fail-closed 兜底）。 */
    unproven: boolean;
}

// ─── 词表（改词表必须连着改 classify.test.ts）────────────

export const READ_WORDS: readonly string[] = [
    // POSIX/cmd 读
    "cat", "head", "tail", "ls", "grep", "rg", "find", "wc", "stat", "file",
    "du", "df", "pwd", "which", "whoami", "env", "printenv", "date", "uname",
    // PowerShell 读（Get-* 家族与别名；cat/type/dir 在 PS 里也是读）
    "get-content", "gc", "type", "get-childitem", "gci", "dir", "get-item", "gi", "select-string",
];

export const READ_GIT_SUBCOMMANDS: readonly string[] = ["log", "status", "diff"];

/** sudo/doas 本身即删信号：预填 `sudo *` 规则才能被咨询到（Win11 24H2+ 的 PS 也有 sudo）。 */
export const DELETE_WORDS: readonly string[] = [
    // POSIX/cmd 删
    "rm", "rmdir", "unlink", "del", "rd", "trash", "sudo", "doas",
    // PowerShell 删（Remove-Item 家族与别名）
    "remove-item", "ri", "erase", "clear-content",
];

export const WRITE_WORDS: readonly string[] = [
    // POSIX 写
    "tee", "mv", "cp", "mkdir", "touch", "chmod", "chown", "ln", "dd", "patch",
    // PowerShell 写（Set-/Copy-/Move-/New-* 家族与别名）
    "set-content", "add-content", "copy-item", "ci", "move-item", "mi", "new-item", "ni", "out-file",
];

/** 内联脚本删除惯用法（对段原文匹配；python os.* / shutil.* + node fs API）。 */
export const SCRIPT_DELETE_PATTERNS: readonly RegExp[] = [
    /\brm\b/,
    /\brmdir\b/,
    /\bunlink\b/,
    /os\.remove/,
    /os\.unlink/,
    /os\.rmdir/,
    /shutil\.rmtree/,
    /rmSync/i,
    /unlinkSync/i,
];

// ─── 分段 ──────────────────────────────────────────────

/** 按 shell 组合符切段（最小引号感知：引号内的 ; | && || 不切；不做完整 shell 解析）。 */
export function splitCommandSegments(command: string): string[] {
    const segments: string[] = [];
    let current = "";
    let quote: '"' | "'" | undefined;
    let i = 0;
    while (i < command.length) {
        const ch = command[i]!;
        if (quote) {
            if (ch === quote) quote = undefined;
            current += ch;
            i++;
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            current += ch;
            i++;
            continue;
        }
        const two = command.slice(i, i + 2);
        if (two === "&&" || two === "||") {
            segments.push(current);
            current = "";
            i += 2;
            continue;
        }
        if (ch === ";" || ch === "|") {
            segments.push(current);
            current = "";
            i++;
            continue;
        }
        current += ch;
        i++;
    }
    segments.push(current);
    return segments;
}

// ─── 段分类 ────────────────────────────────────────────

const FD_DUP = /\d*>&\d+/g;
const SED_IN_PLACE = /^--[a-z-]*i|^-[a-z]*i/;
const PYTHON_HEAD = /^python[23]?$/;

function segmentEffects(segment: string): PermissionSurface[] {
    const effects: PermissionSurface[] = [];
    const tokens = segment.trim().split(/\s+/).filter(Boolean);
    const head = tokens[0]?.toLowerCase();

    if (head) {
        if (DELETE_WORDS.includes(head)) effects.push("delete");
        else if (WRITE_WORDS.includes(head)) effects.push("write");
        else if (READ_WORDS.includes(head)) effects.push("read");
        else if (head === "git") {
            const sub = tokens[1]?.toLowerCase();
            if (sub && READ_GIT_SUBCOMMANDS.includes(sub)) effects.push("read");
            if (sub === "checkout" && segment.includes("--")) effects.push("write");
            if (sub === "reset" && segment.includes("--hard")) effects.push("write");
        } else if (head === "sed") {
            if (tokens.some(t => SED_IN_PLACE.test(t))) effects.push("write");
        } else if (head === "node") {
            if ((tokens.includes("-e") || tokens.includes("--eval"))
                && SCRIPT_DELETE_PATTERNS.some(re => re.test(segment))) {
                effects.push("delete");
            }
        } else if (PYTHON_HEAD.test(head)) {
            if (tokens.includes("-c") && SCRIPT_DELETE_PATTERNS.some(re => re.test(segment))) {
                effects.push("delete");
            }
        }
    }

    // 重定向：先剥纯 fd 复制（2>&1 / >&2），剩余含 > / >> 即写
    const withoutFdDup = segment.replace(FD_DUP, " ");
    if (withoutFdDup.includes(">")) effects.push("write");

    return effects;
}

// ─── 工具调用分类 ───────────────────────────────────────

/**
 * 非五件套（read/write/edit/bash/powershell）或 path/command 非字符串 → undefined
 * （直通）。
 */
export function classifyToolCall(name: string, args: Record<string, unknown>): Classification | undefined {
    // Terminal input can be a single byte, control sequence or a complete command. Never infer lesser permissions from it.
    // Deliberately omit raw input from the approval subject; it may contain a password.
    const terminalId = typeof args?.id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(args.id) ? ` ${args.id}` : "";
    if (name === "terminal_open" || name === "terminal_send") {
        return { effects: [...SURFACES], subject: `${name}${terminalId}（任意交互式 shell 能力，可能读/写/删/执行）`,
            unproven: false, opaque: "terminal-shell" };
    }
    if (name === "terminal_read") {
        return { surface: "read", effects: ["read"], subject: `${name}${terminalId}（终端输出，无法证明具体文件来源）`,
            unproven: false, opaque: "terminal-output" };
    }
    if (name === "terminal_list") return { surface: "read", effects: ["read"], subject: name, unproven: false };
    if (name === "terminal_resize" || name === "terminal_stop") {
        return { surface: "execute", effects: ["execute"], subject: name + terminalId, unproven: false };
    }
    if (name === "capability_read" && args?.kind !== "tool") {
        // Tool schemas are already visible metadata. Extension README and skill content are actual document reads.
        // Unknown/malformed kinds conservatively consult read; native validation still rejects invalid inputs.
        const kind = args?.kind === "extension" || args?.kind === "skill" ? args.kind : "invalid";
        const id = typeof args?.id === "string" && /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/.test(args.id) ? ` ${args.id}` : "";
        return { surface: "read", effects: ["read"], subject: `capability_read ${kind}${id}（能力文档读取）`,
            unproven: false, opaque: "capability-docs" };
    }
    if (name === "agent_list") return { surface: "read", effects: ["read"], subject: name, unproven: false };
    const target = typeof args?.targetAgentId === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(args.targetAgentId) ? ` ${args.targetAgentId}` : "";
    if (name === "agent_history_search" || name === "agent_history_read") {
        return { surface: "read", effects: ["read"], subject: `${name}${target}（跨智能体历史读取，无法证明具体内容来源）`,
            unproven: false, opaque: "agent-history" };
    }
    if (name === "agent_send") {
        // A receiving Agent may use arbitrary tools. Check the caller's full capability without
        // copying its message into the permission UI or treating message fragments as proof of safety.

        return { effects: [...SURFACES], subject: `${name}${target}（跨智能体委派能力，可能读/写/删/执行）`,
            unproven: false, opaque: "agent-delegate" };
    }
    if (name === "agent_result") {
        return { surface: "read", effects: ["read"], subject: "agent_result（委派结果，无法证明具体文件来源）",
            unproven: false, opaque: "agent-result" };
    }
    if (name === "terminal_delete") {
        return { effects: ["delete", "execute"], subject: name + terminalId, unproven: false };
    }
    if (name === "read" || name === "write" || name === "edit") {
        const path = args?.path;
        if (typeof path !== "string") return undefined;
        const surface: PermissionSurface = name === "read" ? "read" : "write";
        return { surface, effects: [surface], subject: path, unproven: false };
    }
    // bash 与 powershell 参数同名（command），同一信号分类通道（词表已含 PS 家族）
    if (name === "bash" || name === "powershell") {
        const command = args?.command;
        if (typeof command !== "string") return undefined;
        const found = new Set<PermissionSurface>();
        let unproven = false;
        for (const segment of splitCommandSegments(command)) {
            const effects = segmentEffects(segment);
            if (effects.length === 0) unproven = true;
            for (const e of effects) found.add(e);
        }
        return { effects: SURFACES.filter(s => found.has(s)), subject: command, unproven };
    }
    return undefined;
}

// ─── 咨询条目 ──────────────────────────────────────────

/**
 * 决策面条目：文件工具固定面单条；bash 效果并集逐面 + unproven 时
 * execute 面兜底（同命令文本作主体）。
 */
export function consultedEntries(c: Classification): Array<{ surface: PermissionSurface; subject: string }> {
    if (c.surface) return [{ surface: c.surface, subject: c.subject }];
    const entries = c.effects.map(surface => ({ surface, subject: c.subject }));
    if (c.unproven) entries.push({ surface: "execute" as const, subject: c.subject });
    return entries;
}
