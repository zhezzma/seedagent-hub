import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@seedagent/sdk";
import { setMemoryContext } from "@/extensions/memory/ctx.js";
import { createMockExtensionContext } from "../../helpers/mock-ctx.js";

export interface MemoryTestCtxHandle {
    root: string;
    ctx: ExtensionContext;
    getConfig: () => Record<string, unknown>;
}

export function initMemoryTestContext(overrides: Record<string, unknown> = {}): MemoryTestCtxHandle {
    const root = mkdtempSync(join(tmpdir(), "seedagent-hub-memory-test-"));
    const dataDir = join(root, "extension-data", "memory");
    const vendorDir = join(root, "vendor", "memory");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(vendorDir, { recursive: true });

    let cfg: Record<string, unknown> = {};
    const overridePaths = (overrides.paths as Record<string, unknown> | undefined) ?? {};
    const overrideConfig = (overrides.config as Record<string, unknown> | undefined) ?? {};

    const ctx = createMockExtensionContext({
        id: "memory",
        dataRoot: root,
        overrides: {
            onDispose: () => () => {},
            ...overrides,
            paths: {
                dataDir,
                vendorDir: () => vendorDir,
                logsDir: join(root, "logs"),
                agentDir: (agentId: string) => join(root, "agents", agentId),
                agentWorkspaceDir: (agentId: string) => join(root, "agents", agentId, "workspace"),
                agentSessionsDir: (agentId: string) => join(root, "agents", agentId, "sessions"),
                executionCwd: () => root,
                sessionMediaDir: (sid: string) => join(root, "media", sid),
                assetUrl: (p: string) => `/assets/${encodeURIComponent(p)}`,
                assetPath: () => undefined,
                ...overridePaths,
            },
            config: {
                get: () => cfg,
                update: (updater: (current: Record<string, unknown>) => Record<string, unknown>) => {
                    cfg = updater(cfg);
                    return cfg;
                },
                ...overrideConfig,
            },
        },
    });
    setMemoryContext(ctx);
    return { root, ctx, getConfig: () => cfg };
}
