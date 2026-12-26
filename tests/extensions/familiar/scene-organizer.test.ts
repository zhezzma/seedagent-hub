import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "@seedagent/sdk";
import { applyAppendStep, applyCreateActivity, mutateActivitiesState } from "@/extensions/familiar/activity-store.js";
import { writeFamiliarConfig } from "@/extensions/familiar/config.js";
import { recordFamiliarEpisode, upsertFamiliarMemoryRecord } from "@/extensions/familiar/memory-store.js";
import {
    configureSceneOrganizerForTesting,
    enqueueSceneFromActivity,
    enqueueSceneFromEpisode,
    enqueueSceneFromRecords,
    noteManualSceneDelete,
    parsePlanResponse,
    readSceneCursor,
    stopFamiliarSceneOrganization,
    stripJsonFence,
    triggerManualSceneOrganization,
} from "@/extensions/familiar/scene-organizer.js";
import {
    applyAutoSceneBatch,
    listFamiliarScenes,
    readSceneDetailSync,
} from "@/extensions/familiar/scene-store.js";

const roots: string[] = [];
const contexts: ExtensionContext[] = [];
const model = { provider: "demo", modelId: "chosen" };

function createHarness(directCallImpl?: (resolved: unknown, options: Record<string, unknown>) => Promise<unknown>) {
    const root = mkdtempSync(join(tmpdir(), "familiar-scene-org-"));
    roots.push(root);
    const directCall = vi.fn(
        directCallImpl ?? (async () => ({
            text: JSON.stringify({
                operations: [{
                    op: "create",
                    filename: "forest-maze.md",
                    title: "森林迷宫规范",
                    topic: "project/forest",
                    keywords: ["森林迷宫", "林区", "地形比例"],
                    summary: "森林迷宫 V3 地形与角色比例规范",
                    content: "# 森林迷宫规范\n\n地表砖块统一采用 0.12 比例。",
                }],
            }),
        })),
    );
    const resolveModel = vi.fn(async () => ({ demo: true }));
    const ctx = {
        paths: { dataDir: join(root, "familiar") },
        config: { get: () => ({}) },
        log: { info: vi.fn(), warn: vi.fn() },
        models: { directCall, resolveModel },
    } as unknown as ExtensionContext;
    contexts.push(ctx);
    writeFamiliarConfig({ sessionId: "s", boundAgentId: "a" }, ctx);
    configureSceneOrganizerForTesting(ctx, {
        coldRecordThreshold: 3,
        recordThreshold: 6,
        episodeThreshold: 4,
        cooldownMs: 0,
        activityDebounceMs: 20,
        activityMinGapMs: 0,
        maxAutoScenes: 2,
    });
    return { ctx, directCall, resolveModel };
}

afterEach(() => {
    for (const ctx of contexts.splice(0)) stopFamiliarSceneOrganization(ctx);
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("background familiar scene organization", () => {
    it("triggers on cold-start record threshold (3) and creates an auto scene with META", async () => {
        const { ctx, directCall } = createHarness();
        const ids: string[] = [];
        for (let i = 0; i < 3; i += 1) {
            const rec = await upsertFamiliarMemoryRecord(
                { kind: "decision", topic: "森林", key: `k${i}`, content: `森林地形规范第 ${i} 条`, sessionId: "s" },
                ctx,
            );
            ids.push(rec.id);
        }
        enqueueSceneFromRecords(ctx, ids.slice(0, 2), model);
        expect(directCall).not.toHaveBeenCalled();

        enqueueSceneFromRecords(ctx, ids.slice(2), model);
        await vi.waitFor(() => expect(listFamiliarScenes(ctx)).toHaveLength(1));
        expect(directCall).toHaveBeenCalledTimes(1);
        expect(listFamiliarScenes(ctx)[0]).toMatchObject({
            filename: "forest-maze.md",
            origin: "auto",
            version: 1,
            keywords: ["森林迷宫", "林区", "地形比例"],
        });
    });

    it("triggers on episode fallback threshold and on multi-step completed activity", async () => {
        const { ctx, directCall } = createHarness();
        for (let i = 0; i < 4; i += 1) {
            const ep = await recordFamiliarEpisode(
                { agentId: "a", sessionId: "s", user: `讨论森林迷宫第 ${i} 轮`, assistant: "收到" },
                ctx,
            );
            enqueueSceneFromEpisode(ctx, ep!, model);
        }
        await vi.waitFor(() => expect(directCall).toHaveBeenCalledTimes(1));

        // 单步活动不触发；含 ≥2 步骤的已完成活动触发
        const single = await mutateActivitiesState((s) => {
            const c = applyCreateActivity(s, { title: "单步待办", status: "completed" });
            return { nextState: c.nextState, result: c.activity, changed: true };
        }, ctx);
        enqueueSceneFromActivity(ctx, single.result);
        await new Promise((r) => setTimeout(r, 50));
        expect(directCall).toHaveBeenCalledTimes(1);

        const multi = await mutateActivitiesState((s) => {
            const c = applyCreateActivity(s, { title: "森林迷宫验收" });
            const step = applyAppendStep(c.nextState, { id: c.activity.id, stepTitle: "验收完成", status: "completed" });
            return { nextState: step.nextState, result: step.activity!, changed: true };
        }, ctx);
        enqueueSceneFromActivity(ctx, multi.result);
        await vi.waitFor(() => expect(directCall).toHaveBeenCalledTimes(2));
    });

    it("supports two-step needRead merge and enforces maxAutoScenes capacity warning", async () => {
        const { ctx, directCall } = createHarness();
        const guard = { isValid: () => true, batchStartedAt: Date.now(), batchMaxEvidenceTs: Date.now(), getLastManualDeleteAt: () => 0 };
        await applyAutoSceneBatch([
            { op: "create", filename: "a.md", title: "A", topic: "t/a", keywords: ["a"], summary: "sa", content: "Body A" },
        ], guard, ctx);
        await applyAutoSceneBatch([
            { op: "create", filename: "b.md", title: "B", topic: "t/b", keywords: ["b"], summary: "sb", content: "Body B" },
        ], guard, ctx);
        await upsertFamiliarMemoryRecord({ kind: "fact", topic: "t/a", key: "k", content: "merge trigger fact", sessionId: "s" }, ctx);

        directCall
            .mockImplementationOnce(async (_resolved, options) => {
                const payload = JSON.parse(String(options.prompt));
                expect(payload.capacity.warning).toContain("RED_ALERT");
                return { text: JSON.stringify({ needRead: ["a.md", "b.md"] }) };
            })
            .mockImplementationOnce(async (_resolved, options) => {
                const payload = JSON.parse(String(options.prompt));
                const loadedNames = payload.preloadedAutoScenes.map((s: { filename: string }) => s.filename);
                expect(loadedNames).toEqual(expect.arrayContaining(["a.md", "b.md"]));
                return {
                    text: JSON.stringify({
                        operations: [
                            {
                                op: "merge",
                                sources: [{ filename: "a.md", expectedVersion: 1 }, { filename: "b.md", expectedVersion: 1 }],
                                targetFilename: "ab.md",
                                title: "AB 合并",
                                topic: "t/ab",
                                keywords: ["a", "b"],
                                summary: "合并后的 AB",
                                content: "# AB\n\n合并正文。",
                            },
                        ],
                    }),
                };
            });

        const manualRun = await triggerManualSceneOrganization(ctx);
        expect(manualRun.started).toBe(true);
        await manualRun.promise;
        expect(directCall).toHaveBeenCalledTimes(2);
        expect(listFamiliarScenes(ctx).map((s) => s.filename)).toEqual(["ab.md"]);
        expect(readSceneDetailSync("ab.md", ctx)).toMatchObject({ ok: true, detail: { meta: { heat: 3 } } });
    });

    it("blocks in-flight create when user manually deletes a scene or disables/rebinds/stops", async () => {
        const { ctx, directCall } = createHarness();
        let release!: () => void;
        directCall.mockImplementationOnce(
            () => new Promise((resolve) => {
                release = () => resolve({
                    text: JSON.stringify({
                        operations: [{
                            op: "create",
                            filename: "ghost.md",
                            title: "Ghost",
                            topic: "ghost",
                            keywords: ["ghost"],
                            summary: "should be blocked",
                            content: "ghost body",
                        }],
                    }),
                });
            }),
        );
        const ids: string[] = [];
        for (let i = 0; i < 3; i += 1) {
            const rec = await upsertFamiliarMemoryRecord({ kind: "fact", topic: "g", key: `k${i}`, content: `c${i}`, sessionId: "s" }, ctx);
            ids.push(rec.id);
        }
        enqueueSceneFromRecords(ctx, ids, model);
        await vi.waitFor(() => expect(release).toBeDefined());

        // 在飞期间用户手动删除了任意场景，lastManualDeleteAt >= batchStartedAt 必须拦住本批 create
        noteManualSceneDelete(ctx);
        release();
        await new Promise((r) => setTimeout(r, 40));
        expect(listFamiliarScenes(ctx)).toHaveLength(0);
    });

    it("handles pathological unclosed JSON fence in linear time (<50ms) and rejects malformed merge sources", () => {
        const started = performance.now();
        const unclosed = "```json" + " ".repeat(15_000);
        expect(stripJsonFence(unclosed)).toBe(unclosed.trim());
        expect(performance.now() - started).toBeLessThan(50);

        expect(stripJsonFence("```json\n{\"operations\":[]}\n```")).toBe("{\"operations\":[]}");

        const parsed = parsePlanResponse(JSON.stringify({
            operations: [
                {
                    op: "merge",
                    sources: [{ filename: "a.md", expectedVersion: 1 }, { filename: "b.md", expectedVersion: -1 }, { bad: true }],
                    targetFilename: "ab.md",
                    title: "AB",
                    topic: "t",
                    keywords: ["k"],
                    summary: "s",
                    content: "c",
                },
            ],
        }));
        expect(parsed.operations).toHaveLength(0);
        expect(parsed.malformedCount).toBe(1);
    });

    it("filters sensitive activities/steps/tasks before sending to model and broadcasts includeMemory on change", async () => {
        const { ctx, directCall } = createHarness();
        const broadcasted: unknown[] = [];
        Object.assign(ctx, {
            agents: { list: () => ["a"], load: () => ({ id: "a", name: "A" }), has: () => true, getDisplayName: () => "A" },
            sessions: { exists: async () => false, info: async () => undefined, getOrigin: async () => undefined },
            events: {
                emit: vi.fn(),
                broadcast: vi.fn((ev: unknown) => broadcasted.push(ev)),
            },
        });
        configureSceneOrganizerForTesting(ctx, { manualCooldownMs: 60_000, cooldownMs: 0, maxAutoScenes: 5 });

        // 一条活动标题含密钥（应整条过滤）；另一条标题干净但含敏感步骤与敏感任务检查点（仅过滤敏感子项）
        await mutateActivitiesState((s) => {
            const secretAct = applyCreateActivity(s, {
                title: "泄露密钥 api_key: sk-1234567890abcdefghijklmnop",
                summary: "secret",
                status: "completed",
            });
            const mixedAct = applyCreateActivity(secretAct.nextState, {
                title: "森林迷宫安全测试",
                summary: "干净摘要",
            });
            const s1 = applyAppendStep(mixedAct.nextState, {
                id: mixedAct.activity.id,
                stepTitle: "敏感步骤",
                stepDetail: "password: mysecretpassword123",
            });
            const s2 = applyAppendStep(s1.nextState, {
                id: mixedAct.activity.id,
                stepTitle: "安全步骤",
                stepDetail: "完成正常验收",
                status: "completed",
            });
            s2.activity!.tasks = [
                { id: "t_bad", title: "敏感任务", status: "completed", checkpoint: "api_key: sk-aaaaaaaaaaaaaaaaaaaaaaaa", createdAt: 1, updatedAt: 2 },
                { id: "t_ok", title: "安全任务", status: "completed", checkpoint: "截图验收通过", createdAt: 1, updatedAt: 2 },
            ];
            return { nextState: s2.nextState, result: undefined, changed: true };
        }, ctx);
        await upsertFamiliarMemoryRecord({ kind: "fact", topic: "森林迷宫", key: "k", content: "森林迷宫安全测试记录", sessionId: "s" }, ctx);

        const run = await triggerManualSceneOrganization(ctx);
        expect(run.started).toBe(true);
        await run.promise;

        const sentPrompt = String(directCall.mock.calls[0]![1].prompt);
        expect(sentPrompt).not.toContain("sk-1234567890");
        expect(sentPrompt).not.toContain("mysecretpassword123");
        expect(sentPrompt).not.toContain("sk-aaaaaaaaaaaaaaaa");
        expect(sentPrompt).toContain("完成正常验收");
        expect(sentPrompt).toContain("截图验收通过");

        // 变更后广播携带 memory 概览
        expect(broadcasted.length).toBeGreaterThanOrEqual(1);
        expect((broadcasted[0] as { data?: { memory?: { sceneCount?: number } } }).data?.memory?.sceneCount).toBe(1);

        // 冷却期内再次手动触发被拒
        const cooling = await triggerManualSceneOrganization(ctx);
        expect(cooling).toMatchObject({ started: false, reason: "cooldown" });
    });

    it("rejects manual organize when there is no input or model unavailable without clearing pending cursor", async () => {
        const { ctx, resolveModel } = createHarness();
        configureSceneOrganizerForTesting(ctx, { manualCooldownMs: 0, recordThreshold: 10, coldRecordThreshold: 10 });

        // 无任何输入 → no_input
        expect(await triggerManualSceneOrganization(ctx)).toMatchObject({ started: false, reason: "no_input" });

        // 有输入但模型不可用 → model_unavailable 且 pendingRecordIds 不被清空
        const rec = await upsertFamiliarMemoryRecord({ kind: "fact", topic: "t", key: "k", content: "valid fact", sessionId: "s" }, ctx);
        enqueueSceneFromRecords(ctx, [rec.id]);
        resolveModel.mockResolvedValueOnce(undefined as never);
        expect(await triggerManualSceneOrganization(ctx)).toMatchObject({ started: false, reason: "model_unavailable" });
        expect(readSceneCursor(ctx)?.pendingRecordIds).toContain(rec.id);
    });

    it("resolves configured memoryModel first, falls back to session model with warn when unavailable, and defaults to session model", async () => {
        const fixedResolved = { id: "fixed-scene-model" };
        const sessionResolved = { id: "session-scene-model" };
        const sessionModel = { provider: "demo", modelId: "chat-model" };

        // 1. 固定模型可用（自动 + 手动触发均优先使用）
        const h1 = createHarness();
        configureSceneOrganizerForTesting(h1.ctx, { manualCooldownMs: 0, cooldownMs: 0, coldRecordThreshold: 1, recordThreshold: 1 });
        h1.resolveModel.mockImplementation(async (req: unknown) => {
            const r = req as { provider?: string; model?: string };
            if (r.provider === "fixed" && r.model === "scene-pro") return fixedResolved;
            if (r.provider === "demo" && r.model === "chat-model") return sessionResolved;
            return undefined;
        });
        writeFamiliarConfig({ memoryModel: { provider: "fixed", modelId: "scene-pro" } }, h1.ctx);
        const r1 = await upsertFamiliarMemoryRecord({ kind: "fact", topic: "t1", key: "k1", content: "scene fixed model", sessionId: "s" }, h1.ctx);
        enqueueSceneFromRecords(h1.ctx, [r1.id], sessionModel);
        await vi.waitFor(() => expect(h1.directCall).toHaveBeenCalledTimes(1));
        expect(h1.directCall.mock.calls[0]![0]).toBe(fixedResolved);

        // 手动触发同样使用固定模型
        const m1 = await triggerManualSceneOrganization(h1.ctx);
        expect(m1.started).toBe(true);
        await m1.promise;
        expect(h1.directCall.mock.calls[1]![0]).toBe(fixedResolved);

        // 2. 固定模型解析失败 → 记 warn 日志并回退到会话模型（不跳过整理）
        const h2 = createHarness();
        configureSceneOrganizerForTesting(h2.ctx, { manualCooldownMs: 0, cooldownMs: 0, coldRecordThreshold: 1, recordThreshold: 1 });
        h2.resolveModel.mockImplementation(async (req: unknown) => {
            const r = req as { provider?: string; model?: string };
            if (r.provider === "offline" && r.model === "missing") return undefined;
            if (r.provider === "demo" && r.model === "chat-model") return sessionResolved;
            return undefined;
        });
        writeFamiliarConfig({ memoryModel: { provider: "offline", modelId: "missing" } }, h2.ctx);
        const r2 = await upsertFamiliarMemoryRecord({ kind: "fact", topic: "t2", key: "k2", content: "scene fallback model", sessionId: "s" }, h2.ctx);
        enqueueSceneFromRecords(h2.ctx, [r2.id], sessionModel);
        await vi.waitFor(() => expect(h2.directCall).toHaveBeenCalledTimes(1));
        expect(h2.resolveModel).toHaveBeenNthCalledWith(1, { provider: "offline", model: "missing" });
        expect(h2.resolveModel).toHaveBeenNthCalledWith(2, { provider: "demo", model: "chat-model" });
        expect(h2.directCall.mock.calls[0]![0]).toBe(sessionResolved);
        expect(h2.ctx.log.warn).toHaveBeenCalledWith(expect.stringContaining("offline/missing"));

        // 3. 未配置 memoryModel（默认）→ 跟随会话模型
        const h3 = createHarness();
        configureSceneOrganizerForTesting(h3.ctx, { manualCooldownMs: 0, cooldownMs: 0, coldRecordThreshold: 1, recordThreshold: 1 });
        h3.resolveModel.mockImplementation(async (req: unknown) => {
            const r = req as { provider?: string; model?: string };
            if (r.provider === "demo" && r.model === "chat-model") return sessionResolved;
            return undefined;
        });
        const r3 = await upsertFamiliarMemoryRecord({ kind: "fact", topic: "t3", key: "k3", content: "scene session model", sessionId: "s" }, h3.ctx);
        enqueueSceneFromRecords(h3.ctx, [r3.id], sessionModel);
        await vi.waitFor(() => expect(h3.directCall).toHaveBeenCalledTimes(1));
        expect(h3.resolveModel).toHaveBeenCalledTimes(1);
        expect(h3.resolveModel).toHaveBeenCalledWith({ provider: "demo", model: "chat-model" });
        expect(h3.directCall.mock.calls[0]![0]).toBe(sessionResolved);
    });
});
