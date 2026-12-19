import { describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "@seedagent/sdk";
import { activate } from "@/extensions/audio-gen/index.js";

describe("audio-gen 会话清理钩子注册面（接线钉）", () => {
    it("activate(ctx) 不注册 session.delete / session.purge 钩子（由核心 session-attachments 统一清理）", () => {
        const activation = activate({
            config: { get: () => ({}), update: (fn: (c: Record<string, unknown>) => Record<string, unknown>) => fn({}), host: () => ({ disabledExtensions: [], serverPort: 3000 }), onChange: () => () => {} },
            log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
            paths: {
                sessionMediaDir: () => "/tmp/audio",
                assetUrl: () => "/assets/audio.mp3",
            },
            sessions: {
                readAgentId: async () => "a",
                resolveSessionScopeId: async (_r: unknown, id: unknown) => id,
                getSessionId: (a: string, id: unknown) => `${a}-${id}`,
                withDockedBranchDocs: async () => undefined,
            },
            events: { emit: vi.fn(), broadcast: vi.fn() },
        } as unknown as ExtensionContext);

        expect(activation.hooks?.["session.delete"]).toBeUndefined();
        expect(activation.hooks?.["session.purge"]).toBeUndefined();
    });
});
