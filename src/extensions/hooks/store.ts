/**
 * hooks 扩展配置存储（Task 3）：application.json 的 extensions.hooks 节点
 * （{ version: 1, hooks: HookConfig[] }），经 configManager 读写。
 *
 * 校验规则（spec §5.1 逐字）：
 * - command 非空 ≤2000 字；args ≤100 项；timeoutSec 整数 1–600（ServerStop ≤30）；
 * - statusMessage ≤200 字；matcher ≤500 字；custom 必须是 JSON 对象、序列化 ≤16KB；
 * - agents 是 "*" 或非空字符串数组。
 * 强制规则：ServerStart/ServerStop 的 agents 恒 "*"、matcher 恒空；
 * ServerStart background 恒 true、ServerStop 恒 false；process/script 模式 background 恒 false。
 *
 * listHooks 对每条存量配置跑同一套校验（坏条目跳过 + warn），再补回 id 与时间字段。
 * 另有一道保存校验 windowsPathIssue（命令将由 POSIX shell 解析且含未加引号的盘符路径）：
 * 路由层 POST/PUT 据此 400；listHooks 只 warn 不跳过（不改变存量行为）。注意首次遇到
 * 这种条目时会在 listHooks 内同步触发一次 shell 探测（进程级缓存，之后不再探测）。
 */
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import type { ExtensionConfigDomain, ExtensionLogger } from "@seedagent/sdk";
import { isRecord } from "../../shared/record.js";
import { normalizePath, parsedByPosixShell } from "./runner.js";
import { HOOK_EVENTS, SERVER_EVENTS, type HookConfig, type HookEvent } from "./types.js";
import { findUnquotedWindowsPath } from "./windows-path.js";

export type HookStoreConfig = Pick<ExtensionConfigDomain, "get" | "update">;
export type HookStoreLog = Pick<ExtensionLogger, "warn">;

export const HOOKS_EXTENSION_ID = "hooks";

export type HookInputBody = Omit<HookConfig, "id" | "createdAt" | "updatedAt">;

export type ValidateResult = { ok: true; value: HookInputBody } | { ok: false; message: string };

// ── 上限常量（spec §5.1 逐字）────────────────────────────────────────

const COMMAND_MAX = 2000;
const ARGS_MAX = 100;
const TIMEOUT_MAX = 600;
const TIMEOUT_SERVER_STOP_MAX = 30;
const STATUS_MESSAGE_MAX = 200;
const MATCHER_MAX = 500;
const CUSTOM_MAX_BYTES = 16 * 1024;
/** 脚本扩展名：Node ESM loader 按小写扩展名判定模块格式（大写如 GUARD.TS 会 ERR_UNKNOWN_FILE_EXTENSION），故不加 i 标志。 */
const SCRIPT_EXT_RE = /\.[cm]?[jt]s$/;
const QUOTED_EDGE_RE = /^["']|["']$/;

// ── 存储缝 ───────────────────────────────────────────────────────────

function readRawHooks(configApi: Pick<ExtensionConfigDomain, "get">): unknown[] {
    const raw = configApi.get<Record<string, unknown>>()?.hooks;
    return Array.isArray(raw) ? raw : [];
}

function writeHooks(configApi: Pick<ExtensionConfigDomain, "update">, hooks: unknown[]): void {
    configApi.update((current) => ({ ...current, version: 1, hooks }));
}

// ── 校验 ─────────────────────────────────────────────────────────────

/** 校验 + 补默认值 + 应用强制规则（create/update/list 共用同一套）。 */
export function validateHookInput(raw: unknown): ValidateResult {
    if (!isRecord(raw)) return { ok: false, message: "请求体必须是 JSON 对象" };

    const event = raw.event;
    if (typeof event !== "string" || !HOOK_EVENTS.includes(event as HookEvent)) {
        return { ok: false, message: `event 必须是 ${HOOK_EVENTS.join("/")} 之一` };
    }
    const hookEvent = event as HookEvent;

    const runMode = raw.runMode;
    if (runMode !== "shell" && runMode !== "process" && runMode !== "script") {
        return { ok: false, message: 'runMode 必须是 "shell"、"process" 或 "script"' };
    }

    const command = raw.command;
    if (typeof command !== "string" || command.trim() === "") {
        return { ok: false, message: "command 必填且不能为空白" };
    }
    if (command.length > COMMAND_MAX) {
        return { ok: false, message: `command 不能超过 ${COMMAND_MAX} 字` };
    }
    if (runMode === "script") {
        const trimmed = command.trim();
        if (QUOTED_EDGE_RE.test(trimmed)) {
            return { ok: false, message: "脚本路径首尾不能带引号" };
        }
        let normalized: string;
        try {
            normalized = normalizePath(trimmed);
        } catch {
            return { ok: false, message: "脚本路径必须是绝对路径（或以 ~/ 开头）" };
        }
        if (!isAbsolute(normalized)) {
            return { ok: false, message: "脚本路径必须是绝对路径（或以 ~/ 开头）" };
        }
        if (!SCRIPT_EXT_RE.test(normalized)) {
            return { ok: false, message: "脚本路径必须以 .js/.cjs/.mjs/.ts/.cts/.mts 结尾" };
        }
    }

    const args = raw.args ?? [];
    if (!Array.isArray(args) || args.some((a) => typeof a !== "string")) {
        return { ok: false, message: "args 必须是字符串数组" };
    }
    if (args.length > ARGS_MAX) {
        return { ok: false, message: `args 不能超过 ${ARGS_MAX} 项` };
    }

    const shell = raw.shell ?? "";
    if (typeof shell !== "string") return { ok: false, message: "shell 必须是字符串" };

    const enabled = raw.enabled ?? true;
    if (typeof enabled !== "boolean") return { ok: false, message: "enabled 必须是布尔值" };

    const rawBackground: unknown = raw.background ?? false;
    if (typeof rawBackground !== "boolean") return { ok: false, message: "background 必须是布尔值" };
    let background: boolean = rawBackground;

    const rawMatcher: unknown = raw.matcher ?? "";
    if (typeof rawMatcher !== "string") return { ok: false, message: "matcher 必须是字符串" };
    let matcher: string = rawMatcher;
    if (matcher.length > MATCHER_MAX) {
        return { ok: false, message: `matcher 不能超过 ${MATCHER_MAX} 字` };
    }

    const timeoutSec = raw.timeoutSec ?? 60;
    if (typeof timeoutSec !== "number" || !Number.isInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > TIMEOUT_MAX) {
        return { ok: false, message: `timeoutSec 必须是 1–${TIMEOUT_MAX} 的整数` };
    }
    if (event === "ServerStop" && timeoutSec > TIMEOUT_SERVER_STOP_MAX) {
        return { ok: false, message: `ServerStop 的 timeoutSec 最大 ${TIMEOUT_SERVER_STOP_MAX}` };
    }

    const statusMessage = raw.statusMessage ?? "";
    if (typeof statusMessage !== "string") return { ok: false, message: "statusMessage 必须是字符串" };
    if (statusMessage.length > STATUS_MESSAGE_MAX) {
        return { ok: false, message: `statusMessage 不能超过 ${STATUS_MESSAGE_MAX} 字` };
    }

    let custom: Record<string, unknown> | undefined;
    if (raw.custom !== undefined) {
        if (!isRecord(raw.custom)) return { ok: false, message: "custom 必须是 JSON 对象" };
        if (Buffer.byteLength(JSON.stringify(raw.custom), "utf-8") > CUSTOM_MAX_BYTES) {
            return { ok: false, message: "custom 序列化后不能超过 16KB" };
        }
        custom = raw.custom;
    }

    let agents: "*" | string[] = "*";
    if (raw.agents !== undefined && raw.agents !== "*") {
        const list = raw.agents;
        if (!Array.isArray(list) || list.length === 0 || list.some((a) => typeof a !== "string")) {
            return { ok: false, message: 'agents 必须是 "*" 或非空字符串数组' };
        }
        agents = list;
    }

    // 强制规则：process/script 模式在 shell 之外自行管理生命周期；服务器事件恒全 agent、
    // 无 matcher，ServerStart 一律后台、ServerStop 一律等待（spec §5.1）。
    if (runMode === "process" || runMode === "script") background = false;
    if (SERVER_EVENTS.has(hookEvent)) {
        matcher = "";
        agents = "*";
    }
    if (hookEvent === "ServerStart") background = true;
    if (hookEvent === "ServerStop") background = false;

    const value: HookInputBody = {
        enabled,
        event: hookEvent,
        runMode,
        command,
        args: args as string[],
        shell,
        matcher,
        background,
        timeoutSec,
        statusMessage,
        agents,
        ...(custom !== undefined ? { custom } : {}),
    };
    return { ok: true, value };
}

// ── Windows 路径校验（保存 400 / 加载 warn 共用）──────────────────────

/**
 * 命令将由 POSIX shell 解析且含未加引号的盘符路径时返回错误文案，否则 undefined。
 * 不放进 validateHookInput：listHooks 对存量条目跳过校验失败的项，若混进去会让
 * 本来「跑得起来但会失败」的钩子变成「静默不跑」；路由层单独调用即可 400。
 */
export function windowsPathIssue(body: Pick<HookConfig, "runMode" | "shell" | "command">): string | undefined {
    // 先做纯字符串检查，命中才跑 shell 探测：没有可疑路径不碰 configManager / 探测器
    const path = findUnquotedWindowsPath(body.command);
    if (path === undefined || !parsedByPosixShell(body)) return undefined;
    // 路径含空格时 bash 以空格分词，取到的只是片段（D:\My Files\x.ps1 → D:\My）：
    // 以扩展名结尾才当完整路径给正斜杠写法，否则只给通用建议，避免用户照字面改片段
    const complete = /\.[A-Za-z0-9]+$/.test(path);
    const forward = complete ? `（${path.replace(/\\/g, "/")}）` : "";
    const fragmentHint = complete ? "" : "（检测到的只是路径片段，可能含空格，请给完整路径加引号）";
    return `命令含未加引号的 Windows 路径「${path}」：此钩子的命令经 shell 解析，反斜杠会被当作转义符吞掉（变成 ${path.replace(/\\/g, "")}）。`
        + `请给完整路径加双引号${fragmentHint}、改用正斜杠${forward}，或改用 process 模式`;
}

// ── CRUD ─────────────────────────────────────────────────────────────

let cachedRaw: unknown[] | undefined;
let cachedHooks: HookConfig[] = [];

export function listHooks(
    configApi: Pick<ExtensionConfigDomain, "get">,
    log?: HookStoreLog,
): HookConfig[] {
    const warn = (msg: string) => (log?.warn ?? console.warn)(msg);
    const raw = configApi.get<Record<string, unknown>>()?.hooks;
    if (!Array.isArray(raw)) {
        cachedRaw = undefined;
        cachedHooks = [];
        return [];
    }
    if (raw === cachedRaw) return cachedHooks;

    const hooks: HookConfig[] = [];
    for (const entry of raw) {
        if (!isRecord(entry)) {
            warn("hooks: 跳过非对象钩子条目");
            continue;
        }
        const result = validateHookInput(entry);
        if (!result.ok) {
            const hint = typeof entry.id === "string" ? entry.id : "<no id>";
            warn(`hooks: 跳过无效钩子条目 ${hint}: ${result.message}`);
            continue;
        }
        const id = entry.id;
        if (typeof id !== "string" || id === "") {
            warn(`hooks: 跳过缺少 id 的钩子条目`);
            continue;
        }
        const pathIssue = windowsPathIssue(result.value);
        if (pathIssue) warn(`hooks: ${id}: ${pathIssue}`);
        const now = new Date().toISOString();
        hooks.push({
            ...result.value,
            id,
            createdAt: typeof entry.createdAt === "string" ? entry.createdAt : now,
            updatedAt: typeof entry.updatedAt === "string" ? entry.updatedAt : now,
        });
    }
    cachedRaw = raw;
    cachedHooks = hooks;
    return hooks;
}

export function createHook(configApi: HookStoreConfig, body: HookInputBody): HookConfig {
    const now = new Date().toISOString();
    const entry: HookConfig = { ...body, id: randomUUID(), createdAt: now, updatedAt: now };
    writeHooks(configApi, [...readRawHooks(configApi), entry]);
    return entry;
}

export function updateHook(configApi: HookStoreConfig, id: string, body: HookInputBody): HookConfig | undefined {
    const hooks = readRawHooks(configApi);
    const index = hooks.findIndex((h) => isRecord(h) && h.id === id);
    if (index === -1) return undefined;
    const current = hooks[index] as Record<string, unknown>;
    const createdAt = typeof current.createdAt === "string" ? current.createdAt : new Date().toISOString();
    const entry: HookConfig = { ...body, id, createdAt, updatedAt: new Date().toISOString() };
    const next = [...hooks];
    next[index] = entry;
    writeHooks(configApi, next);
    return entry;
}

export function deleteHook(configApi: HookStoreConfig, id: string): boolean {
    const hooks = readRawHooks(configApi);
    const next = hooks.filter((h) => !(isRecord(h) && h.id === id));
    if (next.length === hooks.length) return false;
    writeHooks(configApi, next);
    return true;
}
