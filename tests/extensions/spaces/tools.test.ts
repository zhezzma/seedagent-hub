import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
});
