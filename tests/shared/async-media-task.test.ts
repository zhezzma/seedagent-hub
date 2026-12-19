/**
 * async-media-task 共享基座单测：
 * - createMediaStopRoutes HTTP 路由工厂（audio-gen / video-gen 共用停止端点）；
 * - transitionToDeliver / runDeliverPhase 首次投递哨兵（lastAttemptAt: 0）防停机 ≥ 2 分钟跳过首投。
 */
import { describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import {
    createAsyncMediaTaskSupport,
    MEDIA_DELIVER_WINDOW_MS,
    type MediaDeliverCheckpoint,
} from "@/shared/async-media-task.js";
import { createMediaStopRoutes } from "@/shared/media-stop-routes.js";

describe("createMediaStopRoutes", () => {
    it("成功停止返回 200 + 指定列表键；找不到返回 404；异常返回 500", async () => {
        const stop = vi.fn(async (_sid: string, taskId: string) => {
            if (taskId === "ok-1") {
                return { ok: true as const, musics: [{ taskId: "ok-1", status: "aborted" as const }] };
            }
            if (taskId === "boom") {
                throw new Error("internal failure");
            }
            return { ok: false as const, message: "not found" };
        });

        const app = createMediaStopRoutes({ segment: "music", listKey: "musics", stop });

        const okRes = await app.request("/sessions/s1/music/ok-1/stop", { method: "POST" });
        expect(okRes.status).toBe(200);
        expect(await okRes.json()).toEqual({
            ok: true,
            payload: { ok: true, musics: [{ taskId: "ok-1", status: "aborted" }] },
        });
        expect(stop).toHaveBeenCalledWith("s1", "ok-1");

        const missingRes = await app.request("/sessions/s1/music/missing/stop", { method: "POST" });
        expect(missingRes.status).toBe(404);
        expect(await missingRes.json()).toEqual({ ok: false, error: "not found" });

        const errRes = await app.request("/sessions/s1/music/boom/stop", { method: "POST" });
        expect(errRes.status).toBe(500);
        expect(await errRes.json()).toEqual({ ok: false, error: "internal failure" });
    });
});

describe("createAsyncMediaTaskSupport deliver 首次投递锚点", () => {
    const support = createAsyncMediaTaskSupport({
        extensionId: "test-media",
        label: "测试媒体",
        taskKind: "seed.test.media-gen",
        stateEvent: "ext.test_state",
        reportEvent: "ext.test_report",
        reportKind: "test-media:report",
        requestIdPrefix: "test-report",
        listKey: "items",
        toStatus: () => undefined,
    });

    const sampleInput = {
        provider: "demo",
        taskId: "t-1",
        sessionId: "",
        caption: "demo caption",
    };

    it("transitionToDeliver 将 lastAttemptAt 初始写为 0；停机 ≥ 2 分钟后恢复仍先落盘锚点并完成首次投递", async () => {
        const commits: Array<{ status: string; checkpoint?: MediaDeliverCheckpoint<unknown>; outcome?: unknown }> = [];
        let now = 1_000_000;
        const submit = vi.fn(async () => ({
            status: async () => ({ status: "answered", entry: { id: "entry-1" } }),
        }));
        const runtime = {
            conversationId: "conv-1" as ConversationId,
            now: () => now,
            commit: vi.fn(async (fn: any) => {
                const next = await fn({
                    submissionByRequest: async () => undefined,
                    scanTasks: async () => ({ items: [] }),
                });
                if (next !== undefined) commits.push(next);
            }),
            conversation: vi.fn(async () => ({ submit })),
        };

        // 1. poll 终态转入 deliver
        await support.transitionToDeliver(
            runtime as any,
            BACKGROUND_CONTEXT,
            sampleInput,
            now,
            "[完成] demo",
            "completed",
            { ok: true },
        );
        expect(commits).toHaveLength(1);
        const deliverCheckpoint = commits[0]!.checkpoint!;
        expect(deliverCheckpoint.phase).toBe("deliver");
        expect(deliverCheckpoint.lastAttemptAt).toBe(0);

        // 2. 模拟进程停机 5 分钟（> 2 分钟窗口）后恢复执行 deliver
        commits.length = 0;
        now += 5 * 60_000;
        const recoveredAt = now;
        await support.runDeliverPhase(
            {
                input: sampleInput,
                abortRequested: false,
                state: { checkpoint: deliverCheckpoint },
            },
            runtime as any,
            BACKGROUND_CONTEXT,
        );

        // 投递前先将 windowAnchor (= recoveredAt) 落盘，随后成功完成首次投递并进入 terminal completed
        expect(commits[0]).toEqual({
            status: "running",
            checkpoint: { ...deliverCheckpoint, lastAttemptAt: recoveredAt },
        });
        expect(submit).toHaveBeenCalledTimes(1);
        expect(commits[commits.length - 1]).toEqual({
            status: "terminal",
            outcome: { status: "completed", result: { disposition: "completed" } },
        });
    });

    it("首次投递遇到句柄不可达：将 windowAnchor 落盘而非保留 0，后续超 2 分钟正常超窗放弃", async () => {
        const commits: Array<{ status: string; checkpoint?: MediaDeliverCheckpoint<unknown>; outcome?: unknown }> = [];
        let now = 2_000_000;
        const runtime = {
            conversationId: "conv-1" as ConversationId,
            now: () => now,
            commit: vi.fn(async (fn: any) => {
                const next = await fn({
                    submissionByRequest: async () => undefined,
                    scanTasks: async () => ({ items: [] }),
                });
                if (next !== undefined) commits.push(next);
            }),
            conversation: vi.fn(async () => undefined),
        };

        const initialCheckpoint: MediaDeliverCheckpoint<unknown> = {
            phase: "deliver",
            report: "[完成] demo",
            reportData: {},
            status: "completed",
            requestId: "test-report:demo:t-1",
            attempt: 0,
            lastAttemptAt: 0,
        };

        // 第 1 次唤醒：句柄不可达 → 落盘锚点 2_000_000 并 sleeping
        await support.runDeliverPhase(
            { input: sampleInput, abortRequested: false, state: { checkpoint: initialCheckpoint } },
            runtime as any,
            BACKGROUND_CONTEXT,
        );
        const sleepCommit = commits.find((c) => c.status === "sleeping");
        expect(sleepCommit?.checkpoint?.lastAttemptAt).toBe(2_000_000);

        // 推进超过 2 分钟窗口：以已落盘的锚点判定超窗放弃，不再无限重锚
        commits.length = 0;
        runtime.conversation.mockClear();
        now += MEDIA_DELIVER_WINDOW_MS + 1_000;
        await support.runDeliverPhase(
            { input: sampleInput, abortRequested: false, state: { checkpoint: sleepCommit!.checkpoint! } },
            runtime as any,
            BACKGROUND_CONTEXT,
        );
        expect(runtime.conversation).not.toHaveBeenCalled();
        expect(commits).toEqual([
            { status: "terminal", outcome: { status: "completed", result: { disposition: "completed" } } },
        ]);
    });
});
