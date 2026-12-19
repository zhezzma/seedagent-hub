import { ref } from "vue";
import type { ExtensionHostContext } from "@seedagent/sdk/ui";

export type PermissionMode = "careful" | "autonomous" | "full";
export const PERM_MODES: readonly PermissionMode[] = ["careful", "autonomous", "full"];

export function isPermissionMode(value: unknown): value is PermissionMode {
    return typeof value === "string" && (PERM_MODES as readonly string[]).includes(value);
}

export const currentMode = ref<PermissionMode>("autonomous");
export const pendingMode = ref<PermissionMode | null>(null);

interface PendingAppliedState {
    mode: PermissionMode;
    appliedAt: number;
    appliedSessionKey: string | null;
}

const PENDING_SKIP_TTL_MS = 10_000;
let pendingApplied: PendingAppliedState | null = null;
let activeSessionKey: string | undefined;
let fetchSeq = 0;

function clearPendingApplied(): void {
    pendingApplied = null;
}

export function consumePendingPermissionMode(): PermissionMode | undefined {
    const next = pendingMode.value;
    if (!next) return undefined;
    pendingMode.value = null;
    pendingApplied = {
        mode: next,
        appliedAt: Date.now(),
        appliedSessionKey: null,
    };
    currentMode.value = next;
    return next;
}

export async function refreshSessionPermissionMode(ctx: ExtensionHostContext, sessionKey: string | undefined): Promise<void> {
    if (!sessionKey) {
        if (activeSessionKey !== undefined) {
            clearPendingApplied();
        }
        activeSessionKey = undefined;
        return;
    }
    const switched = activeSessionKey !== sessionKey;
    const fromNewSession = activeSessionKey === undefined;
    activeSessionKey = sessionKey;
    if (pendingApplied !== null) {
        const fresh = Date.now() - pendingApplied.appliedAt <= PENDING_SKIP_TTL_MS;
        const canReuse =
            fresh
            && ((fromNewSession && pendingApplied.appliedSessionKey === null)
                || pendingApplied.appliedSessionKey === sessionKey);
        if (canReuse) {
            pendingApplied.appliedSessionKey = sessionKey;
            currentMode.value = pendingApplied.mode;
            return;
        }
        clearPendingApplied();
    }
    if (switched) {
        currentMode.value = "autonomous";
    }
    const seq = ++fetchSeq;
    try {
        const res = await ctx.api.ext<{ mode?: unknown }>(`/${encodeURIComponent(sessionKey)}/mode`, { silent: true });
        if (seq !== fetchSeq || activeSessionKey !== sessionKey) return;
        currentMode.value = isPermissionMode(res?.mode) ? res.mode : "autonomous";
    } catch {
        if (seq !== fetchSeq || activeSessionKey !== sessionKey) return;
        currentMode.value = "autonomous";
    }
}

export function resetPermissionStore(): void {
    fetchSeq += 1;
    currentMode.value = "autonomous";
    pendingMode.value = null;
    clearPendingApplied();
    activeSessionKey = undefined;
}

export async function setSessionPermissionMode(
    ctx: ExtensionHostContext,
    sessionKey: string | undefined,
    next: PermissionMode,
): Promise<void> {
    if (!isPermissionMode(next)) return;
    if (!sessionKey) {
        pendingMode.value = next;
        return;
    }
    if (next === currentMode.value) return;
    clearPendingApplied();
    const prev = currentMode.value;
    // 递增 fetchSeq，使在途的旧 GET 快照落盘时不会覆盖刚刚提交的新模式
    const seq = ++fetchSeq;
    currentMode.value = next;
    try {
        await ctx.api.ext(`/${encodeURIComponent(sessionKey)}/mode`, {
            method: "POST",
            body: { mode: next },
            silent: true,
        });
    } catch {
        if (seq === fetchSeq && activeSessionKey === sessionKey) {
            currentMode.value = prev;
        }
        ctx.ui.toast.error(
            ctx.locale.toLowerCase().startsWith("zh") ? "切换权限模式失败" : "Failed to update permission mode",
            5000,
        );
    }
}
