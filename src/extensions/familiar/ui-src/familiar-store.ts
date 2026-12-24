/**
 * familiar-store.ts — 陪伴精灵前端共享响应式状态容器（跨 entry / header / dock 复用）。
 */
import { ref, type Ref } from "vue";
import { mergeFamiliarState } from "./state-merge.js";
import { useExtensionStore, type ExtensionHostContext } from "@seedagent/sdk/ui";
import {
    FAMILIAR_STATE_EVENT,
    type FamiliarFileItem,
    type FamiliarMemoryOverview,
    type FamiliarStatePayload,
} from "../types.js";

const STORE_KEY = "familiar:store";

export interface FamiliarClientStore {
    state: Ref<FamiliarStatePayload | null>;
    files: Ref<FamiliarFileItem[]>;
    loading: Ref<boolean>;
    error: Ref<string>;
    activePanelTab: Ref<"activity" | "plans" | "events" | "files" | "customize">;
    selectedActivityId: Ref<string | null>;
    refreshState: (ctx: ExtensionHostContext, opts?: { silent?: boolean }) => Promise<FamiliarStatePayload | null>;
    refreshFiles: (ctx: ExtensionHostContext) => Promise<FamiliarFileItem[]>;
    refreshMemory: (ctx: ExtensionHostContext) => Promise<FamiliarMemoryOverview | null>;
    applyIncomingState: (payload: unknown) => void;
    ensureSubscribed: (ctx: ExtensionHostContext) => () => void;
    reset: () => void;
}

function isFamiliarStatePayload(raw: unknown): raw is FamiliarStatePayload {
    if (!raw || typeof raw !== "object") return false;
    const obj = raw as Record<string, unknown>;
    return (
        typeof obj.initialized === "boolean"
        && Boolean(obj.config && typeof obj.config === "object")
        && Number.isFinite((obj.config as { updatedAt?: unknown }).updatedAt)
        && Number.isSafeInteger(obj.rev)
        && Array.isArray(obj.activities)
    );
}

export function useFamiliarStore(ctx: ExtensionHostContext): FamiliarClientStore {
    return useExtensionStore<FamiliarClientStore>(ctx, STORE_KEY, () => {
        const state = ref<FamiliarStatePayload | null>(null);
        const files = ref<FamiliarFileItem[]>([]);
        const loading = ref(false);
        const error = ref("");
        const activePanelTab = ref<"activity" | "plans" | "events" | "files" | "customize">("activity");
        const selectedActivityId = ref<string | null>(null);

        let inflightState: Promise<FamiliarStatePayload | null> | null = null;
        let generation = 0;
        let fileRequest = 0;
        let memoryRequest = 0;
        let subCount = 0;
        let unsubEvent: (() => void) | null = null;

        const applyIncomingState = (raw: unknown) => {
            if (!isFamiliarStatePayload(raw)) return;
            state.value = mergeFamiliarState(state.value, raw);
        };

        const refreshState = async (
            hostCtx: ExtensionHostContext,
            opts?: { silent?: boolean },
        ): Promise<FamiliarStatePayload | null> => {
            if (inflightState) return inflightState;
            if (!opts?.silent) loading.value = true;
            error.value = "";
            const epoch = generation;
            const req = Promise.resolve().then(async () => {
                try {
                    const data = await hostCtx.api.ext<FamiliarStatePayload>("/state", { silent: true });
                    if (generation === epoch && isFamiliarStatePayload(data)) {
                        applyIncomingState(data);
                        return state.value;
                    }
                    return null;
                } catch (err) {
                    if (generation === epoch) error.value = err instanceof Error ? err.message : String(err);
                    return null;
                } finally {
                    if (generation === epoch) {
                        loading.value = false;
                        if (inflightState === req) inflightState = null;
                    }
                }
            });
            inflightState = req;
            return req;
        };

        const refreshFiles = async (hostCtx: ExtensionHostContext): Promise<FamiliarFileItem[]> => {
            const requestId = ++fileRequest;
            try {
                const res = await hostCtx.api.ext<{ files?: FamiliarFileItem[] }>("/files", { silent: true });
                const list = Array.isArray(res?.files) ? res.files : [];
                if (requestId === fileRequest) files.value = list;
                return files.value;
            } catch {
                return files.value;
            }
        };

        const refreshMemory = async (hostCtx: ExtensionHostContext): Promise<FamiliarMemoryOverview | null> => {
            const requestId = ++memoryRequest;
            try {
                const overview = await hostCtx.api.ext<FamiliarMemoryOverview>("/memory", { silent: true });
                if (requestId !== memoryRequest) return state.value?.memory ?? null;
                if (overview && state.value) {
                    state.value = { ...state.value, memory: overview };
                }
                return overview ?? null;
            } catch {
                return state.value?.memory ?? null;
            }
        };

        const ensureSubscribed = (hostCtx: ExtensionHostContext): (() => void) => {
            subCount += 1;
            if (!unsubEvent) {
                unsubEvent = hostCtx.events.on(FAMILIAR_STATE_EVENT, (data) => {
                    applyIncomingState(data);
                });
            }
            let disposed = false;
            return () => {
                if (disposed) return;
                disposed = true;
                subCount = Math.max(0, subCount - 1);
                if (subCount === 0 && unsubEvent) {
                    unsubEvent();
                    unsubEvent = null;
                }
            };
        };

        const reset = () => {
            generation += 1;
            fileRequest += 1;
            memoryRequest += 1;
            inflightState = null;
            if (unsubEvent) {
                unsubEvent();
                unsubEvent = null;
            }
            subCount = 0;
            state.value = null;
            files.value = [];
            loading.value = false;
            error.value = "";
            selectedActivityId.value = null;
        };

        return {
            state,
            files,
            loading,
            error,
            activePanelTab,
            selectedActivityId,
            refreshState,
            refreshFiles,
            refreshMemory,
            applyIncomingState,
            ensureSubscribed,
            reset,
        };
    });
}
