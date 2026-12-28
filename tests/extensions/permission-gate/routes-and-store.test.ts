import { beforeEach, describe, expect, it, vi } from "vitest";
import { activate } from "@/extensions/permission-gate/index.js";
import { createMockExtensionContext } from "../../helpers/mock-ctx.js";
import {
    consumePendingPermissionMode,
    currentMode,
    pendingMode,
    refreshSessionPermissionMode,
    resetPermissionStore,
    setSessionPermissionMode,
} from "@/extensions/permission-gate/ui-src/permission-store.js";

describe("permission-gate routes resolveScopeTargets", () => {
    it("extracts sessionId from /:sessionId/mode and ignores unrelated paths", async () => {
        const activation = activate(createMockExtensionContext({ id: "permission-gate", overrides: { onDispose: () => () => {} } }));
        expect(activation.server?.resolveScopeTargets).toBeTypeOf("function");
        const resolve = activation.server!.resolveScopeTargets!;

        expect(await resolve({ req: { path: "/api/extensions/permission-gate/coder-42/mode" } } as any)).toEqual({
            sessionIds: ["coder-42"],
        });
        expect(await resolve({ req: { path: "/api/extensions/permission-gate/my%20agent-7/mode" } } as any)).toEqual({
            sessionIds: ["my agent-7"],
        });
        expect(await resolve({ req: { path: "/api/extensions/permission-gate/status" } } as any)).toEqual({});
    });
});

describe("permission-store /new -> /chat/:id double-mount race", () => {
    beforeEach(() => {
        resetPermissionStore();
    });

    function makeCtx(extImpl: (subPath: string, init?: any) => Promise<any>) {
        return {
            locale: "en",
            api: { ext: vi.fn(extImpl) },
            ui: { toast: { error: vi.fn() } },
        } as any;
    }

    it("skips GET on both welcome update and bottom remount for the newly created session, then fetches fresh state after switching away and back", async () => {
        const ctx = makeCtx(async () => ({ mode: "autonomous" }));

        // On /new: user picks "careful"
        await refreshSessionPermissionMode(ctx, undefined);
        await setSessionPermissionMode(ctx, undefined, "careful");
        expect(pendingMode.value).toBe("careful");

        // Prompt send consumes pending mode
        expect(consumePendingPermissionMode()).toBe("careful");
        expect(currentMode.value).toBe("careful");

        // Mount #1: welcome PermissionToggle receives new sessionKey before unmounting
        await refreshSessionPermissionMode(ctx, "coder-100");
        expect(ctx.api.ext).not.toHaveBeenCalled();
        expect(currentMode.value).toBe("careful");

        // Mount #2: bottom PermissionToggle mounts with immediate: true for the same sessionKey
        await refreshSessionPermissionMode(ctx, "coder-100");
        expect(ctx.api.ext).not.toHaveBeenCalled();
        expect(currentMode.value).toBe("careful");

        // Switch away to another session -> must fetch server state
        ctx.api.ext.mockResolvedValueOnce({ mode: "full" });
        await refreshSessionPermissionMode(ctx, "coder-200");
        expect(ctx.api.ext).toHaveBeenCalledWith("/coder-200/mode", { silent: true });
        expect(currentMode.value).toBe("full");

        // Switch back to coder-100 -> must fetch fresh server state (no stale pending cache)
        ctx.api.ext.mockResolvedValueOnce({ mode: "careful" });
        await refreshSessionPermissionMode(ctx, "coder-100");
        expect(ctx.api.ext).toHaveBeenCalledWith("/coder-100/mode", { silent: true });
        expect(currentMode.value).toBe("careful");
    });

    it("clears cached pending mode when user explicitly updates mode on the session", async () => {
        const ctx = makeCtx(async () => ({ mode: "full" }));
        await refreshSessionPermissionMode(ctx, undefined);
        await setSessionPermissionMode(ctx, undefined, "careful");
        consumePendingPermissionMode();

        await refreshSessionPermissionMode(ctx, "coder-101");
        expect(ctx.api.ext).not.toHaveBeenCalled();

        await setSessionPermissionMode(ctx, "coder-101", "full");
        expect(ctx.api.ext).toHaveBeenCalledWith("/coder-101/mode", {
            method: "POST",
            body: { mode: "full" },
            silent: true,
        });
        expect(currentMode.value).toBe("full");

        // Subsequent refresh should not revert to old "careful"
        ctx.api.ext.mockClear();
        ctx.api.ext.mockResolvedValueOnce({ mode: "full" });
        await refreshSessionPermissionMode(ctx, "coder-101");
        expect(ctx.api.ext).toHaveBeenCalledWith("/coder-101/mode", { silent: true });
        expect(currentMode.value).toBe("full");
    });
});
