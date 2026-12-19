/**
 * GroupStreamHub — team-chat 进程内实时流通知中枢。
 *
 * turn-task 在成员完成/状态变化时推送信号，session-driver 持有的 /chat 或 /attach
 * SSE 流即时收到并将事件转发给客户端，队列排空（busy: false）时关闭流发 done。
 */
import type { TeamStateEventData } from "./types.js";

export type GroupStreamEvent =
    | { kind: "state"; data: TeamStateEventData }
    | { kind: "message"; data: Record<string, unknown> }
    | { kind: "done" };

type Listener = (ev: GroupStreamEvent) => void;

interface HubStore {
    listeners: Map<string, Set<Listener>>;
}

const hubStore: HubStore = { listeners: new Map() };

function getStore(): HubStore {
    return hubStore;
}

export function subscribeGroupStream(sessionId: string, fn: Listener): () => void {
    const store = getStore();
    let set = store.listeners.get(sessionId);
    if (!set) {
        set = new Set();
        store.listeners.set(sessionId, set);
    }
    set.add(fn);
    let active = true;
    return () => {
        if (!active) return;
        active = false;
        set.delete(fn);
        if (set.size === 0 && store.listeners.get(sessionId) === set) {
            store.listeners.delete(sessionId);
        }
    };
}

export function notifyGroupStream(sessionId: string, event: GroupStreamEvent): void {
    const set = getStore().listeners.get(sessionId);
    if (!set || set.size === 0) return;
    for (const fn of [...set]) {
        try {
            fn(event);
        } catch { /* ignore listener error */ }
    }
}
