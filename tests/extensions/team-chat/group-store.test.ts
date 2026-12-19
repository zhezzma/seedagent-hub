import { describe, expect, it, vi } from "vitest";

vi.mock("@seedagent/sdk/ui", () => ({
    useExtensionStore: (ctx: { shared?: Map<string, unknown> }, key: string, factory: () => unknown) => {
        if (!ctx.shared) ctx.shared = new Map();
        if (!ctx.shared.has(key)) ctx.shared.set(key, factory());
        return ctx.shared.get(key);
    },
}));

import {
    applyTeamState,
    loadGroupDetail,
    resetGroupStore,
    useGroupStore,
    type GroupDetail,
} from "@/extensions/team-chat/ui-src/group-store.js";

function makeDetail(queue: GroupDetail["queue"]): GroupDetail {
    return {
        shellSessionId: "g1",
        name: "测试群",
        members: [],
        bulletin: "",
        defaultResponder: { kind: "mentions" },
        executionMode: "sequential",
        queue,
    };
}

describe("team-chat group-store queue recovery", () => {
    it("首屏 GET 在途收到无 queue 进度帧：GET 返回后保留实时进度并用 res.queue 补齐 queue/queueLength/headTaskId", async () => {
        let resolveGet!: (val: GroupDetail) => void;
        const extMock = vi.fn(
            () => new Promise<GroupDetail>((resolve) => { resolveGet = resolve; }),
        );
        const ctx = {
            shared: new Map(),
            state: { get: () => ({ session: { ownerExtensionId: "team-chat" } }) },
            api: { ext: extMock },
        } as any;
        resetGroupStore(ctx);
        const store = useGroupStore(ctx);
        store.activeSessionKey.value = "g1";

        const loadPromise = loadGroupDetail(ctx, "g1");

        // GET 在途期间收到不含 queue 的进度帧（seq 推进导致 currentSeq !== startSeq）
        applyTeamState(ctx, "g1", {
            busy: true,
            activeMemberKeys: ["m1"],
            activeMemberNames: ["Alice"],
            statusText: "Alice 正在回复",
        });
        // in-flight 去重：不重复发起第二次 GET
        expect(extMock).toHaveBeenCalledTimes(1);
        expect(store.currentTurnState.value?.queue).toBeUndefined();

        const queue = [
            { taskId: "t1", message: "任务1", picks: ["m1"] },
            { taskId: "t2", message: "任务2", picks: ["m2"] },
        ];
        resolveGet(makeDetail(queue));
        await loadPromise;

        expect(store.currentTurnState.value).toMatchObject({
            busy: true,
            activeMemberKeys: ["m1"],
            activeMemberNames: ["Alice"],
            statusText: "Alice 正在回复",
            queue,
            queueLength: 2,
            headTaskId: "t1",
        });
    });

    it("GET 在途收到含完整 queue 或 busy=false 的更新鲜推送时，不以旧 GET 快照覆盖", async () => {
        let resolveGet!: (val: GroupDetail) => void;
        const extMock = vi.fn(
            () => new Promise<GroupDetail>((resolve) => { resolveGet = resolve; }),
        );
        const ctx = {
            shared: new Map(),
            state: { get: () => ({ session: { ownerExtensionId: "team-chat" } }) },
            api: { ext: extMock },
        } as any;
        resetGroupStore(ctx);
        const store = useGroupStore(ctx);
        store.activeSessionKey.value = "g1";

        const loadPromise = loadGroupDetail(ctx, "g1");
        const freshQueue = [{ taskId: "t9", message: "最新任务", picks: ["m1"] }];
        applyTeamState(ctx, "g1", {
            busy: true,
            headTaskId: "t9",
            queueLength: 1,
            queue: freshQueue,
        });

        resolveGet(makeDetail([{ taskId: "t1", message: "旧任务", picks: ["m1"] }]));
        await loadPromise;

        expect(store.currentTurnState.value?.queue).toEqual(freshQueue);
        expect(store.currentTurnState.value?.headTaskId).toBe("t9");
        // detailBySession.queue 也不得回滚成旧 GET 快照（否则与 turnState 分叉）
        expect(store.detailBySession.value.g1?.queue).toEqual(freshQueue);
    });

    it("在途收到带 queue 的 team_state：detailBySession.queue 不回滚成旧 GET 快照，其余字段仍取 GET", async () => {
        let resolveGet!: (val: GroupDetail) => void;
        const extMock = vi.fn(
            () => new Promise<GroupDetail>((resolve) => { resolveGet = resolve; }),
        );
        const ctx = {
            shared: new Map(),
            state: { get: () => ({ session: { ownerExtensionId: "team-chat" } }) },
            api: { ext: extMock },
        } as any;
        resetGroupStore(ctx);
        const store = useGroupStore(ctx);
        store.activeSessionKey.value = "g1";

        const loadPromise = loadGroupDetail(ctx, "g1");
        const freshQueue = [{ taskId: "t7", message: "实时队列", picks: ["m1"] }];
        applyTeamState(ctx, "g1", { busy: true, headTaskId: "t7", queueLength: 1, queue: freshQueue });

        const stale = { ...makeDetail([{ taskId: "t1", message: "旧任务", picks: ["m1"] }]), name: "GET 快照群名" };
        resolveGet(stale);
        await loadPromise;

        expect(store.detailBySession.value.g1?.queue).toEqual(freshQueue);
        expect(store.detailBySession.value.g1?.name).toBe("GET 快照群名");
        expect(store.currentTurnState.value?.queue).toEqual(freshQueue);
    });

    it("空闲期旧 GET 在途 + 新回合进度帧：不以空队列毒化 turnState，收尾后补发新 GET 补齐队列", async () => {
        const resolvers: Array<(val: GroupDetail) => void> = [];
        const extMock = vi.fn(
            () => new Promise<GroupDetail>((resolve) => { resolvers.push(resolve); }),
        );
        const ctx = {
            shared: new Map(),
            state: { get: () => ({ session: { ownerExtensionId: "team-chat" } }) },
            api: { ext: extMock },
        } as any;
        resetGroupStore(ctx);
        const store = useGroupStore(ctx);
        store.activeSessionKey.value = "g1";

        // 1) 空闲期首屏 GET（将返回早于新回合的空队列快照）
        const firstLoad = loadGroupDetail(ctx, "g1");
        expect(extMock).toHaveBeenCalledTimes(1);

        // 2) 在途期间群聊启动新回合：无 queue 进度帧触发补拉，但命中在途去重复用了旧 GET
        applyTeamState(ctx, "g1", { busy: true, headTaskId: "t20", activeMemberNames: ["Carol"], statusText: "Carol 正在回复" });
        expect(extMock).toHaveBeenCalledTimes(1);
        expect(store.currentTurnState.value?.queue).toBeUndefined();

        // 3) 旧 GET 返回空队列：turnState 不得被写入过期 queue: []，且收尾后补发一次新 GET
        resolvers[0](makeDetail([]));
        await firstLoad;
        expect(extMock).toHaveBeenCalledTimes(2);
        expect(store.currentTurnState.value?.busy).toBe(true);
        expect(store.currentTurnState.value?.queue).toBeUndefined();

        // 4) 新 GET 返回新回合的真实队列 → 补齐 queue 且保留最新进度
        const queue = [{ taskId: "t20", message: "新回合任务", picks: ["m3"] }];
        resolvers[1](makeDetail(queue));
        await vi.waitFor(() => expect(store.currentTurnState.value?.queue).toEqual(queue));
        expect(store.currentTurnState.value).toMatchObject({
            busy: true,
            queueLength: 1,
            headTaskId: "t20",
            statusText: "Carol 正在回复",
        });
        expect(store.detailBySession.value.g1?.queue).toEqual(queue);
    });

    it("补发防循环：补发的 GET 仍返回空队列时不再继续补发", async () => {
        const resolvers: Array<(val: GroupDetail) => void> = [];
        const extMock = vi.fn(
            () => new Promise<GroupDetail>((resolve) => { resolvers.push(resolve); }),
        );
        const ctx = {
            shared: new Map(),
            state: { get: () => ({ session: { ownerExtensionId: "team-chat" } }) },
            api: { ext: extMock },
        } as any;
        resetGroupStore(ctx);
        const store = useGroupStore(ctx);
        store.activeSessionKey.value = "g1";

        const firstLoad = loadGroupDetail(ctx, "g1");
        applyTeamState(ctx, "g1", { busy: true, activeMemberNames: ["Dan"] });
        resolvers[0](makeDetail([]));
        await firstLoad;
        expect(extMock).toHaveBeenCalledTimes(2);

        // 补发的 GET 在途期间又来进度帧：去重；补发 GET 仍为空 → 不再发起第三次
        applyTeamState(ctx, "g1", { busy: true, statusText: "Dan 正在输入" });
        expect(extMock).toHaveBeenCalledTimes(2);
        resolvers[1](makeDetail([]));
        await vi.waitFor(() => expect(store.inflightDetailLoads.has("g1")).toBe(false));
        expect(extMock).toHaveBeenCalledTimes(2);
        expect(store.currentTurnState.value?.queue).toBeUndefined();
        expect(store.currentTurnState.value?.busy).toBe(true);
    });

    it("断线重连或从非 busy 进入 busy 收到无 queue 进度帧：自动触发一次 loadGroupDetail 补拉队列快照且去重不风暴", async () => {
        const queue = [
            { taskId: "t10", message: "首条", picks: ["m1"] },
            { taskId: "t11", message: "排队", picks: ["m2"] },
        ];
        let resolveGet!: (val: GroupDetail) => void;
        const extMock = vi.fn(
            () => new Promise<GroupDetail>((resolve) => { resolveGet = resolve; }),
        );
        const ctx = {
            shared: new Map(),
            state: { get: () => ({ session: { ownerExtensionId: "team-chat" } }) },
            api: { ext: extMock },
        } as any;
        resetGroupStore(ctx);
        const store = useGroupStore(ctx);
        store.activeSessionKey.value = "g1";

        // 1) 从空闲进入 busy 但无 queue → 触发一次 GET
        applyTeamState(ctx, "g1", {
            busy: true,
            activeMemberNames: ["Bob"],
        });
        expect(extMock).toHaveBeenCalledTimes(1);

        // 2) 在途又连发进度帧 → in-flight 去重不会风暴
        applyTeamState(ctx, "g1", {
            busy: true,
            activeMemberNames: ["Bob"],
            statusText: "Bob 正在输入",
        });
        expect(extMock).toHaveBeenCalledTimes(1);

        // 3) GET 返回后补齐队列快照且保留最新进度文本
        resolveGet(makeDetail(queue));
        await vi.waitFor(() => expect(store.currentTurnState.value?.queue).toEqual(queue));
        expect(store.currentTurnState.value).toMatchObject({
            busy: true,
            statusText: "Bob 正在输入",
            queue,
            queueLength: 2,
            headTaskId: "t10",
        });

        // 4) 队列已就绪后同轮再收到无 queue 进度帧：保留已有 queue，不再重复拉 GET
        applyTeamState(ctx, "g1", {
            busy: true,
            headTaskId: "t10",
            statusText: "Bob 即将完成",
        });
        expect(extMock).toHaveBeenCalledTimes(1);
        expect(store.currentTurnState.value?.queue).toEqual(queue);
    });
});
