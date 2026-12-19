/**
 * tunnel 扩展入口功能测试（v16 activate(ctx) 形态）。
 */
import { describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "@seedagent/sdk";
import { activate } from "@/extensions/tunnel/index.js";

function makeCtx(): ExtensionContext {
    return {
        id: "tunnel",
        onDispose: vi.fn(() => () => {}),
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
        paths: { vendorDir: () => "/tmp/vendor/tunnel" },
        config: { get: () => ({}), update: vi.fn(), host: () => ({ serverPort: 3000 }) },
        host: { isShuttingDown: () => false, requireBearerToken: () => "test-token" },
    } as unknown as ExtensionContext;
}

describe("tunnel extension entry", () => {
    it("导出 activate 返回官方 extension（装配身份）", () => {
        const activation = activate(makeCtx());
        expect(activation.extension.name).toBe("tunnel");
    });

    it("会话级零接线：无工具、无 section、无钩子；无 sessionObserver/sessionTeardown 声明", () => {
        const activation = activate(makeCtx());
        expect(activation.extension.tools ?? []).toEqual([]);
        expect(activation.extension.sections ?? []).toEqual([]);
        expect(activation.extension.hooks ?? []).toEqual([]);
        expect(activation.sessionObserver).toBeUndefined();
        expect(activation.sessionTeardown).toBeUndefined();
    });
});
