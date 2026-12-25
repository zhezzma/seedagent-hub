import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineExtension, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import { configureSpacesEvents } from "@/extensions/spaces/events.js";
import { createSpacesStore, type SpacesStore } from "@/extensions/spaces/store.js";
import { createSpaceAppTool, createSpaceDataTool } from "@/extensions/spaces/tools.js";

describe("space_app 与 space_data Agent 工具", () => {
    let dir: string;
    let store: SpacesStore;
    let events: Array<{ event: string; data: any }>;

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), "spaces-tools-test-"));
        store = createSpacesStore({ dataDir: dir });
        events = [];
        configureSpacesEvents({
            broadcast: (input) => {
                events.push({ event: input.event, data: input.data });
            },
        });
    });

    afterEach(() => {
        rmSync(dir, { recursive: true, force: true });
    });

    it("AI 可通过 space_app 创建/局部修改空间，并通过 space_data 读写与批量操作", async () => {
        const appTool = createSpaceAppTool(() => store);
        const dataTool = createSpaceDataTool(() => store);

        const listRes: any = await appTool.execute({ action: "list" }, {} as any, {} as any);
        expect(listRes.isError).toBe(false);
        const listed = JSON.parse(listRes.output[0].text);
        expect(listed).toEqual({ apps: [] });

        const createRes: any = await appTool.execute(
            {
                action: "create",
                appId: "sprint",
                name: "冲刺看板",
                html: "<!DOCTYPE html><html><body><input placeholder='搜索卡片...' /></body></html>",
            },
            {} as any,
            {} as any,
        );
        expect(createRes.isError).toBe(false);
        expect(createRes.details).toMatchObject({ action: "create", appId: "sprint", appName: "冲刺看板" });

        const patchRes: any = await appTool.execute(
            {
                action: "patch",
                appId: "sprint",
                edits: [{ oldText: "搜索卡片...", newText: "按标题或标签搜索..." }],
            },
            {} as any,
            {} as any,
        );
        expect(patchRes.isError).toBe(false);
        expect(patchRes.details.uiUpdated).toBe(true);
        expect(store.getApp("sprint").html).toContain("按标题或标签搜索...");
        const stale: any = await appTool.execute({ action: "update", appId: "sprint", expectedRevision: 1, html: "<p>stale</p>" }, {} as any, {} as any);
        expect(stale.isError).toBe(true);
        expect(store.getApp("sprint").html).toContain("按标题或标签搜索...");

        const batchRes: any = await dataTool.execute(
            {
                action: "batch",
                appId: "sprint",
                ops: [
                    {
                        op: "create",
                        collection: "cards",
                        id: "card_ai_1",
                        data: {
                            boardId: "board_default",
                            columnId: "col_doing",
                            title: "接入 spaces 扩展",
                            priority: "high",
                            order: 0,
                        },
                    },
                ],
            },
            {} as any,
            {} as any,
        );
        expect(batchRes.isError).toBe(false);
        expect(batchRes.details).toMatchObject({ action: "batch", appId: "sprint", applied: 1 });

        const queryRes: any = await dataTool.execute(
            {
                action: "query",
                appId: "sprint",
                collection: "cards",
                where: { columnId: "col_doing" },
            },
            {} as any,
            {} as any,
        );
        const queried = JSON.parse(queryRes.output[0].text);
        expect(queried.count).toBe(1);
        expect(queried.records[0].id).toBe("card_ai_1");

        await dataTool.execute({ action: "kv_set", appId: "sprint", key: "view", value: "compact" }, {} as any, {} as any);
        expect(events.at(-1)?.data).toMatchObject({ appId: "sprint", kind: "data_changed", collection: "_kv" });
        const kvRes: any = await dataTool.execute({ action: "kv_get", appId: "sprint", key: "view" }, {} as any, {} as any);
        expect(JSON.parse(kvRes.output[0].text).value).toBe("compact");

        await dataTool.execute({ action: "kv_delete", appId: "sprint", key: "view" }, {} as any, {} as any);
        expect(events.at(-1)?.data).toMatchObject({ appId: "sprint", kind: "data_changed", collection: "_kv" });

        const badRes: any = await appTool.execute({ action: "get", appId: "ghost" }, {} as any, {} as any);
        expect(badRes.isError).toBe(true);

        expect(events.some((e) => e.data.kind === "app_created" && e.data.appId === "sprint")).toBe(true);
        expect(events.some((e) => e.data.kind === "ui_updated" && e.data.appId === "sprint")).toBe(true);
        expect(events.some((e) => e.data.kind === "data_changed" && e.data.appId === "sprint")).toBe(true);
    });

    it("real harness discovers and calls a deferred space tool without loading denied tools", async () => {
        const ctx = BACKGROUND_CONTEXT;
        const models = createModels();
        const faux = fauxProvider();
        models.setProvider(faux.provider);
        faux.setResponses([
            fauxAssistantMessage([fauxToolCall("tool_search", { query: "space_data" }, { id: "denied-search" })], { stopReason: "toolUse" }),
            fauxAssistantMessage([fauxToolCall("tool_search", { query: "space_app", limit: 1 }, { id: "allowed-search" })], { stopReason: "toolUse" }),
            fauxAssistantMessage([fauxToolCall("space_app", { action: "list" }, { id: "list-apps" })], { stopReason: "toolUse" }),
            fauxAssistantMessage([fauxText("Listed apps")]),
        ]);
        const registry = createRegistry();
        const app = createSpaceAppTool(() => store);
        const data = createSpaceDataTool(() => store);
        registry.install(defineExtension({ name: "spaces", tools: [app, data] }));
        registry.install(createToolSearchExtension());
        const harness = await Harness.open(new MemoryStorage(), { models, registry }, ctx);
        try {
            const root = await harness.root(ctx, { agent: { model: { provider: "faux", modelId: "faux-1" }, tools: { remove: [data] } } });
            const before = await root.agent(ctx);
            expect(before.tools.map(t => t.name)).toEqual(["tool_search"]);
            expect(before.deferred.map(t => t.name)).toEqual(["space_app"]);
            expect(before.callable.map(t => t.name)).not.toContain("space_data");
            const outcome = await (await root.submit({ type: "input", content: "List my spaces" }, ctx)).wait(ctx);
            expect(outcome.status).toBe("done");
            const after = await root.agent(ctx);
            expect(after.tools.map(t => t.name)).toContain("space_app");
            expect(after.tools.map(t => t.name)).not.toContain("space_data");
            const entries = await root.entries({}, 50, undefined, ctx);
            const results = entries.items.flatMap(entry => entry.model ?? []).filter(m => m.role === "toolResult");
            const searches = results.filter(m => m.toolName === "tool_search");
            expect(searches).toHaveLength(2);
            expect(searches.map(m => m.details)).toContainEqual({ loaded: ["space_app"] });
            expect(searches.map(m => m.details)).toContainEqual({ loaded: [] });
            expect(results.find(m => m.toolName === "space_app")).toMatchObject({ isError: false, details: { action: "list", count: 0 } });
        } finally {
            await harness.close(ctx);
        }
    });
});
