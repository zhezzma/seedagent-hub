export type HookEvent =
    | "SessionStart"
    | "UserPromptSubmit"
    | "PreToolUse"
    | "PostToolUse"
    | "PostToolUseFailure"
    | "ServerStart"
    | "ServerStop";

export const HOOK_EVENTS: readonly HookEvent[] = [
    "SessionStart",
    "UserPromptSubmit",
    "PreToolUse",
    "PostToolUse",
    "PostToolUseFailure",
    "ServerStart",
    "ServerStop",
];

export function isToolEvent(e: HookEvent): boolean {
    return e === "PreToolUse" || e === "PostToolUse" || e === "PostToolUseFailure";
}

export function isServerEvent(e: HookEvent): boolean {
    return e === "ServerStart" || e === "ServerStop";
}

export function maxTimeoutFor(e: HookEvent): number {
    return e === "ServerStop" ? 30 : 600;
}

export type HookRunMode = "shell" | "process" | "script";

export interface HookItem {
    id: string;
    enabled: boolean;
    event: HookEvent;
    runMode: HookRunMode;
    command: string;
    args: string[];
    shell: string;
    matcher: string;
    background: boolean;
    timeoutSec: number;
    statusMessage: string;
    custom?: Record<string, unknown>;
    agents: "*" | string[];
    createdAt: string;
    updatedAt: string;
}

export interface HookForm {
    event: HookEvent;
    runMode: HookRunMode;
    command: string;
    argsText: string;
    shell: string;
    matcher: string;
    background: boolean;
    timeoutSec: number;
    statusMessage: string;
    customText: string;
    agentsAll: boolean;
    agents: string[];
    enabled: boolean;
}

export function emptyHookForm(): HookForm {
    return {
        event: "PreToolUse",
        runMode: "shell",
        command: "",
        argsText: "",
        shell: "",
        matcher: "",
        background: false,
        timeoutSec: 60,
        statusMessage: "",
        customText: "",
        agentsAll: true,
        agents: [],
        enabled: true,
    };
}

export function hookFormFromItem(item: HookItem): HookForm {
    return {
        ...emptyHookForm(),
        event: item.event,
        runMode: item.runMode,
        command: item.command,
        argsText: (item.args ?? []).join("\n"),
        shell: item.shell,
        matcher: item.matcher,
        background: item.background,
        timeoutSec: item.timeoutSec,
        statusMessage: item.statusMessage,
        customText: item.custom !== undefined ? JSON.stringify(item.custom, null, 2) : "",
        agentsAll: item.agents === "*",
        agents: item.agents === "*" ? [] : [...item.agents],
        enabled: item.enabled,
    };
}

function parseArgsText(text: string): string[] {
    return text
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== "");
}

export function hookFormToPayload(form: HookForm): Record<string, unknown> {
    const customText = form.customText.trim();
    const server = isServerEvent(form.event);
    return {
        event: form.event,
        runMode: form.runMode,
        command: form.command.trim(),
        args: parseArgsText(form.argsText),
        shell: form.shell.trim(),
        matcher: isToolEvent(form.event) ? form.matcher.trim() : "",
        background: server ? form.event === "ServerStart" : form.runMode === "shell" ? form.background : false,
        timeoutSec: form.timeoutSec,
        statusMessage: form.statusMessage.trim(),
        ...(customText !== "" ? { custom: JSON.parse(customText) } : {}),
        agents: server ? "*" : form.agentsAll ? "*" : [...form.agents],
        enabled: form.enabled,
    };
}

export type HookFormErrorKey =
    | "commandRequired"
    | "scriptPathQuoted"
    | "scriptPathNotAbsolute"
    | "scriptExtInvalid"
    | "timeoutInvalid"
    | "customInvalid"
    | "agentsRequired"
    | "argsMax"
    | "customTooLarge";

function parseCustomText(text: string): Record<string, unknown> | undefined {
    const trimmed = text.trim();
    if (trimmed === "") return undefined;
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("not an object");
    }
    return parsed as Record<string, unknown>;
}

const ARGS_MAX = 100;
const CUSTOM_MAX_BYTES = 16 * 1024;
/** 与 store.ts 同步：Node 按小写扩展名判定模块格式，大写扩展名运行期必败，保存时即拒绝。 */
const SCRIPT_EXT_RE = /\.[cm]?[jt]s$/;
const SCRIPT_QUOTED_EDGE_RE = /^["']|["']$/;
const SCRIPT_ABS_PATH_RE = /^(?:[a-zA-Z]:[\\/]|\\\\|\/|~[\\/]|file:\/\/)/;

export function validateHookForm(form: HookForm): HookFormErrorKey[] {
    const errors: HookFormErrorKey[] = [];
    const cmd = form.command.trim();
    if (cmd === "") {
        errors.push("commandRequired");
    } else if (form.runMode === "script") {
        if (SCRIPT_QUOTED_EDGE_RE.test(cmd)) {
            errors.push("scriptPathQuoted");
        } else {
            if (!SCRIPT_ABS_PATH_RE.test(cmd)) errors.push("scriptPathNotAbsolute");
            if (!SCRIPT_EXT_RE.test(cmd)) errors.push("scriptExtInvalid");
        }
    }
    const max = maxTimeoutFor(form.event);
    if (!Number.isInteger(form.timeoutSec) || form.timeoutSec < 1 || form.timeoutSec > max) {
        errors.push("timeoutInvalid");
    }
    if (parseArgsText(form.argsText).length > ARGS_MAX) errors.push("argsMax");
    try {
        const custom = parseCustomText(form.customText);
        if (custom !== undefined && new TextEncoder().encode(JSON.stringify(custom)).length > CUSTOM_MAX_BYTES) {
            errors.push("customTooLarge");
        }
    } catch {
        errors.push("customInvalid");
    }
    if (!form.agentsAll && form.agents.length === 0 && !isServerEvent(form.event)) {
        errors.push("agentsRequired");
    }
    return errors;
}
