import { ref, computed, type ComputedRef, type Ref } from "vue";
import { useExtensionStore, type ExtensionHostContext } from "@seedagent/sdk/ui";
import type {
    GroupExecutionMode,
    GroupMemberDoc,
    TeamQueueProjectionItem,
    TeamStateEventData,
} from "../types.js";

export type GroupMember = Omit<GroupMemberDoc, "persistent"> & { persistent?: boolean };

export type GroupQueueItem = TeamQueueProjectionItem;

export interface GroupDetail {
    shellSessionId: string;
    name?: string;
    icon?: string;
    members: GroupMember[];
    bulletin: string;
    defaultResponder: { kind: "mentions" | "everyone" | "auto" | "member"; memberKey?: string };
    executionMode: GroupExecutionMode;
    defaultProvider?: string;
    defaultModel?: string;
    defaultThinkingLevel?: string;
    queue: GroupQueueItem[];
}

export type GroupTurnState = Omit<TeamStateEventData, "refreshMessages">;

export interface SharedGroupStore {
    activeSessionKey: Ref<string | undefined>;
    detailBySession: Ref<Record<string, GroupDetail>>;
    turnStateBySession: Ref<Record<string, GroupTurnState>>;
    currentGroupDetail: ComputedRef<GroupDetail | undefined>;
    currentTurnState: ComputedRef<GroupTurnState | undefined>;
    stateSeqBySession: Map<string, number>;
    inflightDetailLoads: Map<string, Promise<GroupDetail | null>>;
}

/**
 * 跨 bundle 作用域共享响应式 store（挂载在宿主 ctx.shared）：
 * build-ext-ui 将 group-session / group-waiting / group-header / group-hub 分别打包为独立 .mjs，
 * 共享宿主唯一 Vue 实例与扩展级 ctx.shared 容器；热禁用或切网关时随 scope 自动回收，零 globalThis 泄漏。
 */
export function useGroupStore(ctx: ExtensionHostContext): SharedGroupStore {
    return useExtensionStore<SharedGroupStore>(ctx, "group-store", () => {
        const activeSessionKey = ref<string | undefined>(undefined);
        const detailBySession = ref<Record<string, GroupDetail>>({});
        const turnStateBySession = ref<Record<string, GroupTurnState>>({});
        const stateSeqBySession = new Map<string, number>();
        const inflightDetailLoads = new Map<string, Promise<GroupDetail | null>>();
        const currentGroupDetail = computed<GroupDetail | undefined>(() =>
            activeSessionKey.value ? detailBySession.value[activeSessionKey.value] : undefined,
        );
        const currentTurnState = computed<GroupTurnState | undefined>(() =>
            activeSessionKey.value ? turnStateBySession.value[activeSessionKey.value] : undefined,
        );
        return {
            activeSessionKey,
            detailBySession,
            turnStateBySession,
            currentGroupDetail,
            currentTurnState,
            stateSeqBySession,
            inflightDetailLoads,
        };
    });
}

export function resetGroupStore(ctx: ExtensionHostContext): void {
    const store = useGroupStore(ctx);
    store.activeSessionKey.value = undefined;
    store.detailBySession.value = {};
    store.turnStateBySession.value = {};
    store.stateSeqBySession.clear();
    store.inflightDetailLoads.clear();
}

export function syncGroupSession(ctx: ExtensionHostContext, sessionKey: string | undefined): void {
    const store = useGroupStore(ctx);
    store.activeSessionKey.value = sessionKey;
    if (!sessionKey) return;
    const snap = ctx.state.get();
    if (snap.session?.ownerExtensionId !== "team-chat") return;
    void loadGroupDetail(ctx, sessionKey);
}

/**
 * 拉取群详情快照。`staleRefetchBudget` 为内部参数：在途 GET 被证明早于新回合启动
 * （返回空队列但 turnState 已 busy 且缺 queue）时，允许在收尾后再补发一次新 GET 的剩余次数；
 * 首发默认 1 次，补发链上递减，到 0 不再补发，杜绝「空快照 ↔ 进度帧」互相触发的循环。
 */
export async function loadGroupDetail(ctx: ExtensionHostContext, sessionKey: string, staleRefetchBudget = 1): Promise<GroupDetail | null> {
    if (typeof ctx.api?.ext !== "function") return null;
    const store = useGroupStore(ctx);
    const existingInflight = store.inflightDetailLoads.get(sessionKey);
    if (existingInflight) return existingInflight;

    const startSeq = store.stateSeqBySession.get(sessionKey) ?? 0;
    let needsStaleRefetch = false;
    const task = (async (): Promise<GroupDetail | null> => {
        try {
            const res = await ctx.api.ext<GroupDetail>(
                `/groups/${encodeURIComponent(sessionKey)}`,
                { silent: true },
            );
            if (res && typeof res === "object") {
                const currentSeq = store.stateSeqBySession.get(sessionKey) ?? 0;
                const queue = Array.isArray(res.queue) ? res.queue : [];
                const prev = store.turnStateBySession.value[sessionKey];
                const nextHeadTaskId = queue[0]?.taskId;
                // detail 快照：GET 在途期间若已收到带最新 queue 的实时 ext.team_state 推送，
                // 不得把 detailBySession[key].queue 回滚成旧 GET 快照（否则与 turnStateBySession 分叉）。
                store.detailBySession.value = {
                    ...store.detailBySession.value,
                    [sessionKey]: currentSeq !== startSeq && Array.isArray(prev?.queue) ? { ...res, queue: prev.queue } : res,
                };
                // 若在 GET 在途期间已收到更新鲜的实时 ext.team_state 推送，不以旧快照覆盖实时忙态与队列；
                // 但若实时推送是无 queue 的进度帧导致 turnState.busy && turnState.queue === undefined，
                // 仍用 res.queue 补齐 queue / queueLength / headTaskId，避免首屏或重连丢失队列展示。
                if (currentSeq === startSeq) {
                    const sameTurn = Boolean(prev?.busy && queue.length > 0 && (!prev.headTaskId || !nextHeadTaskId || prev.headTaskId === nextHeadTaskId));
                    store.turnStateBySession.value = {
                        ...store.turnStateBySession.value,
                        [sessionKey]: {
                            busy: queue.length > 0,
                            queueLength: queue.length,
                            headTaskId: nextHeadTaskId,
                            queue,
                            ...(sameTurn
                                ? {
                                    taskId: prev?.taskId,
                                    activeMemberKeys: prev?.activeMemberKeys,
                                    activeMemberNames: prev?.activeMemberNames,
                                    completedMemberKeys: prev?.completedMemberKeys,
                                    picks: prev?.picks,
                                    statusText: prev?.statusText,
                                }
                                : {}),
                        },
                    };
                } else if (prev?.busy && prev.queue === undefined) {
                    if (queue.length > 0) {
                        store.turnStateBySession.value = {
                            ...store.turnStateBySession.value,
                            [sessionKey]: {
                                ...prev,
                                queue,
                                queueLength: queue.length,
                                headTaskId: prev.headTaskId ?? nextHeadTaskId,
                            },
                        };
                    } else {
                        // 本条 GET 早于新回合启动（空闲期发出的旧 GET 返回了空队列）：过期 queue: []
                        // 不得写进 turnState（写入后 queue !== undefined 会永久关闭补拉）；标记收尾后补发新 GET。
                        needsStaleRefetch = true;
                    }
                }
                return res;
            }
        } catch { /* ignore */ }
        return null;
    })();
    store.inflightDetailLoads.set(sessionKey, task);
    try {
        return await task;
    } finally {
        if (store.inflightDetailLoads.get(sessionKey) === task) {
            store.inflightDetailLoads.delete(sessionKey);
        }
        // 先删除在途记录再补发：新 GET 不得被已完成的旧 GET 去重吞掉；预算用尽不再补发（防循环）
        if (needsStaleRefetch && staleRefetchBudget > 0 && !store.inflightDetailLoads.has(sessionKey)) {
            void loadGroupDetail(ctx, sessionKey, staleRefetchBudget - 1);
        }
    }
}

export function applyTeamState(ctx: ExtensionHostContext, sessionKey: string | undefined, data: GroupTurnState): void {
    const store = useGroupStore(ctx);
    const key = sessionKey ?? store.activeSessionKey.value;
    if (!key) return;
    store.stateSeqBySession.set(key, (store.stateSeqBySession.get(key) ?? 0) + 1);
    const prev = store.turnStateBySession.value[key];
    const prevTurnId = prev?.headTaskId ?? prev?.taskId;
    const nextTurnId = data.headTaskId ?? data.taskId;
    const sameTurn = Boolean(prev?.busy && (!nextTurnId || !prevTurnId || nextTurnId === prevTurnId));
    const preserveLive = sameTurn && prev;
    const nextState: GroupTurnState = data.busy
        ? {
            ...(preserveLive ? prev : {}),
            ...data,
            ...(preserveLive && data.queue === undefined ? { queue: prev.queue } : {}),
            ...(preserveLive && data.queueLength === undefined ? { queueLength: prev.queueLength } : {}),
            ...(preserveLive && data.activeMemberKeys === undefined ? { activeMemberKeys: prev.activeMemberKeys } : {}),
            ...(preserveLive && data.activeMemberNames === undefined ? { activeMemberNames: prev.activeMemberNames } : {}),
            ...(preserveLive && data.completedMemberKeys === undefined ? { completedMemberKeys: prev.completedMemberKeys } : {}),
            ...(preserveLive && data.picks === undefined ? { picks: prev.picks } : {}),
            ...(preserveLive && data.statusText === undefined ? { statusText: prev.statusText } : {}),
        }
        : {
            ...data,
            busy: false,
            taskId: undefined,
            queueLength: 0,
            headTaskId: undefined,
            activeMemberKeys: undefined,
            activeMemberNames: undefined,
            completedMemberKeys: undefined,
            picks: undefined,
            statusText: undefined,
            queue: Array.isArray(data.queue) ? data.queue : [],
        };
    store.turnStateBySession.value = {
        ...store.turnStateBySession.value,
        [key]: nextState,
    };
    const existingDetail = store.detailBySession.value[key];
    if (existingDetail && Array.isArray(nextState.queue)) {
        store.detailBySession.value = {
            ...store.detailBySession.value,
            [key]: { ...existingDetail, queue: nextState.queue },
        };
    }
    // 断线重连或从空闲刚进入 busy 收到无 queue 的进度帧时，补拉一次群详情快照以恢复队列展示
    // （loadGroupDetail 自带 inflightDetailLoads 去重，不会引发请求风暴）。
    // 补拉条件 = 实时帧不带 queue 且合并后的 turnState 仍缺 queue（非 busy 入 busy 时
    // preserveLive 为 false、nextState.queue 必为 undefined，无需再判 prev?.busy）。
    if (data.busy && data.queue === undefined && nextState.queue === undefined) {
        void loadGroupDetail(ctx, key);
    }
}

export function formatActiveMembersProgress(
    st: GroupTurnState | undefined,
    memberNameByKey: ReadonlyMap<string, string>,
    locale: string,
    mode: "replying" | "typing",
): string {
    if (!st?.busy) return "";
    if (st.statusText) return st.statusText;
    const isZh = locale.toLowerCase().startsWith("zh");
    const tr = (zh: string, en: string) => (isZh ? zh : en);
    const names =
        st.activeMemberNames && st.activeMemberNames.length > 0
            ? st.activeMemberNames
            : st.activeMemberKeys && st.activeMemberKeys.length > 0
                ? st.activeMemberKeys.map((k) => memberNameByKey.get(k) || k)
                : [];
    if (names.length > 0) {
        const joined = names.join(tr("、", ", "));
        const total = st.picks?.length ?? 0;
        const done = st.completedMemberKeys?.length ?? 0;
        if (mode === "typing") {
            return total > 1
                ? tr(`${joined} 正在输入 (${done}/${total})`, `${joined} typing (${done}/${total})`)
                : tr(`${joined} 正在输入`, `${joined} typing`);
        }
        return total > 1
            ? tr(`${joined} 正在回复 (${done}/${total})`, `${joined} replying (${done}/${total})`)
            : tr(`${joined} 正在回复`, `${joined} replying`);
    }
    return mode === "typing"
        ? tr("群成员正在思考...", "Members are thinking...")
        : tr("群成员正在回复中...", "Members are replying...");
}

export function getGroupDetail(ctx: ExtensionHostContext, sessionKey: string | undefined): GroupDetail | undefined {
    const store = useGroupStore(ctx);
    return sessionKey ? store.detailBySession.value[sessionKey] : undefined;
}
