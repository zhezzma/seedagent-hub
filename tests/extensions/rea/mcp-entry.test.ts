// tests/extensions/rea/mcp-entry.test.ts
// 托管条目所有权语义：upsert 幂等 + 只删自家标记；同名非托管条目永不被触碰。
import { beforeEach, describe, expect, it, vi } from "vitest";

const store = new Map<string, Record<string, unknown>>();
const removedIds: string[] = [];
const gatingState = { disabled: false };

vi.mock("@/extensions/rea/installer.js", () => ({
    readReaInstallStatus: () => ({ installed: true, version: "6.4.0", entryPath: "/vendor/rea/node_modules/rea-agents/scripts/rea.mjs" }),
    reaEntryPath: () => "/vendor/rea/node_modules/rea-agents/scripts/rea.mjs",
}));

import { configureReaConfig, loadConfig, REA_MANAGED_BY, REA_SERVER_ID } from "@/extensions/rea/config.js";
import {
    buildReaServerConfig,
    configureReaMcpEntry,
    hasForeignEntry,
    hasManagedEntry,
    removeReaEntry,
    upsertReaEntry,
} from "@/extensions/rea/mcp-entry.js";

function setupContext() {
    configureReaConfig({
        config: {
            get: () => undefined,
            update: (updater) => updater({}),
        } as never,
        log: { error: vi.fn() },
    });
    configureReaMcpEntry({
        id: REA_MANAGED_BY,
        agents: {
            isExtensionDisabled: () => gatingState.disabled,
        },
        log: {
            warn: vi.fn(),
        },
        host: {
            mcp: {
                getManagedServerState: (id: string) => {
                    const existing = store.get(id);
                    if (!existing) return { registered: false, foreign: false };
                    const managed = existing.managedBy === REA_MANAGED_BY;
                    return { registered: managed, foreign: !managed };
                },
                upsertManagedServer: async (config: Record<string, unknown>) => {
                    const existing = store.get(config.id as string);
                    if (existing && existing.managedBy !== REA_MANAGED_BY) {
                        return { registered: false, reason: "foreign_entry" };
                    }
                    store.set(config.id as string, config);
                    return { registered: true };
                },
                removeManagedServer: async (id: string) => {
                    const existing = store.get(id);
                    if (!existing || existing.managedBy !== REA_MANAGED_BY) return false;
                    store.delete(id);
                    removedIds.push(id);
                    return true;
                },
            },
        },
    } as never);
}

function seedForeignEntry(): void {
    store.set(REA_SERVER_ID, {
        id: REA_SERVER_ID,
        enabled: false,
        transport: { type: "stdio", command: "/manual/rea" },
        agents: ["agent-a"],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
    });
}

describe("buildReaServerConfig（托管条目形状）", () => {
    beforeEach(() => {
        store.clear();
        removedIds.length = 0;
        gatingState.disabled = false;
        setupContext();
    });

    it("stdio 条目：nodePath + 入口 mcp 子命令 + managedBy 标记 + agents 白名单", () => {
        const config = buildReaServerConfig({
            agents: ["agent-a"],
            nodePath: "/usr/local/bin/node24",
            maxResponseBytes: 1024,
        });
        expect(config.id).toBe(REA_SERVER_ID);
        expect(config.managedBy).toBe(REA_MANAGED_BY);
        expect(config.enabled).toBe(true);
        expect(config.agents).toEqual(["agent-a"]);
        expect(config.transport).toMatchObject({
            type: "stdio",
            command: "/usr/local/bin/node24",
            args: ["/vendor/rea/node_modules/rea-agents/scripts/rea.mjs", "mcp"],
            env: { REA_MCP_MAX_RESPONSE_BYTES: "1024" },
        });
    });

    it("未配置上限时不注入 env；agents='*' 直通", () => {
        const config = buildReaServerConfig(loadConfig());
        expect(config.agents).toBe("*");
        expect((config.transport as { env?: unknown }).env).toBeUndefined();
    });
});

describe("upsertReaEntry / removeReaEntry（所有权语义）", () => {
    beforeEach(() => {
        store.clear();
        removedIds.length = 0;
        gatingState.disabled = false;
        setupContext();
    });

    it("扩展全局禁用 → 拒绝注册（reason=extension_disabled），不碰 store", async () => {
        gatingState.disabled = true;
        expect(await upsertReaEntry()).toEqual({ registered: false, reason: "extension_disabled" });
        expect(store.size).toBe(0);
        expect(await removeReaEntry()).toEqual({ removed: true });
    });

    it("upsert → 注册托管条目", async () => {
        const result = await upsertReaEntry({ agents: ["agent-a"] });
        expect(result).toEqual({ registered: true });
        expect(hasManagedEntry()).toBe(true);
    });

    it("upsert 幂等：重复注册不叠加，按当前配置刷新", async () => {
        await upsertReaEntry({ agents: "*" });
        await upsertReaEntry({ agents: ["agent-b"] });
        expect(store.size).toBe(1);
        expect(store.get(REA_SERVER_ID)?.agents).toEqual(["agent-b"]);
    });

    it("运行时未安装 → 跳过注册（reason=not_installed），不触碰 store", async () => {
        const installer = await import("@/extensions/rea/installer.js");
        const spy = vi.spyOn(installer, "readReaInstallStatus").mockReturnValue({ installed: false });
        try {
            const result = await upsertReaEntry();
            expect(result).toEqual({ registered: false, reason: "not_installed" });
            expect(store.size).toBe(0);
        } finally {
            spy.mockRestore();
        }
    });

    it("同名非托管条目 → 拒绝覆盖（reason=foreign_entry），原条目原样保留", async () => {
        seedForeignEntry();
        expect(hasForeignEntry()).toBe(true);
        const result = await upsertReaEntry();
        expect(result).toEqual({ registered: false, reason: "foreign_entry" });
        expect((store.get(REA_SERVER_ID) as { transport: { command: string } }).transport.command).toBe("/manual/rea");
    });

    it("remove 只删自家标记条目；非托管同名条目保留", async () => {
        seedForeignEntry();
        await removeReaEntry();
        expect(store.has(REA_SERVER_ID)).toBe(true);
        expect(removedIds).toEqual([]);
    });

    it("remove 自家条目：删条目；条目不存在 no-op", async () => {
        await upsertReaEntry({ agents: ["agent-a"] });
        expect(await removeReaEntry()).toEqual({ removed: true });
        expect(store.has(REA_SERVER_ID)).toBe(false);
        expect(removedIds).toEqual([REA_SERVER_ID]);
        expect(await removeReaEntry()).toEqual({ removed: true });
    });
});
