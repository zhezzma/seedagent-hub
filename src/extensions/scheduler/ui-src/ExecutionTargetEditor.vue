<script setup lang="ts">
import { computed, nextTick, onUnmounted, ref, watch } from "vue";
import { ChevronDownIcon, XMarkIcon } from "@heroicons/vue/24/outline";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import {
    formatSessionCandidateDisplay,
    mergeExecutionTargetCandidates,
    type SessionSearchCandidate,
    type TaskExecutionTarget,
} from "./cron-utils";

const props = defineProps<{
    modelValue: TaskExecutionTarget;
    agents: Array<{ id: string; name: string }>;
    cachedCandidates: SessionSearchCandidate[];
    remoteSearch: (query: string, limit?: number) => Promise<SessionSearchCandidate[]>;
}>();

const emit = defineEmits<{
    "update:modelValue": [value: TaskExecutionTarget];
    validityChange: [valid: boolean];
}>();

const ctx = useHostContext();
const L = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

const remoteCandidates = ref<SessionSearchCandidate[]>([]);
const loading = ref(false);
const inputText = ref("");
const dropdownOpen = ref(false);
const editingText = ref(false);
const inputRef = ref<HTMLInputElement | null>(null);
let searchToken = 0;

const mode = computed({
    get: () => props.modelValue.type,
    set: (value: "newSession" | "existingSession") => {
        remoteCandidates.value = [];
        inputText.value = "";
        dropdownOpen.value = false;
        editingText.value = false;
        if (value === "newSession") {
            emit("update:modelValue", { type: "newSession", agentId: props.agents[0]?.id || "" });
            emit("validityChange", true);
            return;
        }
        emit("update:modelValue", { type: "existingSession", sessionId: "" });
        emit("validityChange", false);
    },
});

const allKnownCandidates = computed(() =>
    mergeExecutionTargetCandidates(
        props.cachedCandidates,
        remoteCandidates.value,
        editingText.value ? inputText.value : "",
        Math.max(props.cachedCandidates.length + remoteCandidates.value.length, 10),
    ),
);
const mergedCandidates = computed(() => allKnownCandidates.value.slice(0, 10));

const findById = (list: SessionSearchCandidate[], id: string) => {
    const n = id.trim();
    return n ? list.find((c) => c.id === n) : undefined;
};

const selectedCandidate = computed(() => {
    if (props.modelValue.type !== "existingSession") return undefined;
    return (
        findById(allKnownCandidates.value, props.modelValue.sessionId) ||
        findById(props.cachedCandidates, props.modelValue.sessionId) ||
        findById(remoteCandidates.value, props.modelValue.sessionId)
    );
});

const hasValue = computed(() => {
    if (mode.value !== "existingSession") return false;
    return Boolean(
        inputText.value.trim() || (props.modelValue.type === "existingSession" && props.modelValue.sessionId.trim()),
    );
});

const selectedSessionValid = computed(() => {
    if (props.modelValue.type !== "existingSession") return true;
    return Boolean(findById(allKnownCandidates.value, props.modelValue.sessionId));
});

const showInlineError = computed(() => !loading.value && Boolean(inputText.value.trim()) && !selectedSessionValid.value);

const syncInputText = () => {
    if (mode.value !== "existingSession" || editingText.value) return;
    inputText.value = formatSessionCandidateDisplay(selectedCandidate.value);
};

const syncValidity = () => emit("validityChange", selectedSessionValid.value);

watch(
    () => props.modelValue,
    () => {
        syncInputText();
        syncValidity();
    },
    { immediate: true, deep: true },
);

watch(
    mergedCandidates,
    () => {
        syncInputText();
        syncValidity();
    },
);

watch(
    () => [mode.value, props.modelValue.type === "existingSession" ? props.modelValue.sessionId : ""] as const,
    async ([value, targetSessionId]) => {
        if (value !== "existingSession" || editingText.value) return;
        loading.value = true;
        const token = ++searchToken;
        try {
            const needLookupTarget =
                Boolean(targetSessionId.trim())
                && !findById(allKnownCandidates.value, targetSessionId);
            const [recent, exact] = await Promise.all([
                props.remoteSearch("", 10),
                needLookupTarget ? props.remoteSearch(targetSessionId, 10) : Promise.resolve([]),
            ]);
            if (token === searchToken) {
                const merged: SessionSearchCandidate[] = [];
                const seen = new Set<string>();
                for (const item of [...exact, ...recent]) {
                    if (!seen.has(item.id)) {
                        seen.add(item.id);
                        merged.push(item);
                    }
                }
                remoteCandidates.value = merged;
            }
        } finally {
            if (token === searchToken) {
                loading.value = false;
                syncInputText();
                syncValidity();
            }
        }
    },
    { immediate: true },
);

let inputSearchTimer: ReturnType<typeof setTimeout> | null = null;

watch(inputText, (value) => {
    if (inputSearchTimer) {
        clearTimeout(inputSearchTimer);
        inputSearchTimer = null;
    }
    if (mode.value !== "existingSession" || !editingText.value) return;
    loading.value = true;
    const token = ++searchToken;
    inputSearchTimer = setTimeout(async () => {
        inputSearchTimer = null;
        try {
            const results = await props.remoteSearch(value, 10);
            if (token === searchToken) remoteCandidates.value = results;
        } finally {
            if (token === searchToken) {
                loading.value = false;
                syncValidity();
            }
        }
    }, 250);
});

onUnmounted(() => {
    if (inputSearchTimer) {
        clearTimeout(inputSearchTimer);
        inputSearchTimer = null;
    }
});

const updateAgentId = (agentId: string) => {
    emit("update:modelValue", { type: "newSession", agentId });
    emit("validityChange", true);
};

const applySessionCandidate = (candidate?: SessionSearchCandidate) => {
    emit("update:modelValue", {
        type: "existingSession",
        sessionId: candidate?.id || "",
        sessionName: candidate?.name,
        sessionCategory: candidate?.sessionCategory,
    });
    editingText.value = false;
    inputText.value = formatSessionCandidateDisplay(candidate);
    dropdownOpen.value = false;
    syncValidity();
};

let blurTimer: number | null = null;
const cancelBlurTimer = () => {
    if (blurTimer !== null) {
        window.clearTimeout(blurTimer);
        blurTimer = null;
    }
};

const handleInputFocus = async () => {
    cancelBlurTimer();
    if (mode.value !== "existingSession") return;
    dropdownOpen.value = true;
    if (props.modelValue.type === "existingSession" && props.modelValue.sessionId) {
        editingText.value = true;
        inputText.value = props.modelValue.sessionId;
        await nextTick();
        const isTouch =
            (typeof navigator !== "undefined" && navigator.maxTouchPoints > 0) ||
            (typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)").matches);
        if (!isTouch) inputRef.value?.select();
        return;
    }
    editingText.value = true;
};

const handleInput = (event: Event) => {
    const value = (event.target as HTMLInputElement).value;
    editingText.value = true;
    dropdownOpen.value = true;
    inputText.value = value;
    const exact = findById(mergedCandidates.value, value);
    if (exact) {
        emit("update:modelValue", {
            type: "existingSession",
            sessionId: exact.id,
            sessionName: exact.name,
            sessionCategory: exact.sessionCategory,
        });
    } else {
        emit("update:modelValue", { type: "existingSession", sessionId: value.trim() });
    }
    syncValidity();
};

const handleInputBlur = () => {
    cancelBlurTimer();
    blurTimer = window.setTimeout(() => {
        blurTimer = null;
        dropdownOpen.value = false;
        editingText.value = false;
        syncInputText();
    }, 120);
};

const clearSelection = async () => {
    cancelBlurTimer();
    applySessionCandidate(undefined);
    editingText.value = true;
    dropdownOpen.value = true;
    await nextTick();
    inputRef.value?.focus();
};

onUnmounted(() => {
    cancelBlurTimer();
});
</script>

<template>
    <div class="space-y-4">
        <div class="flex flex-col gap-1">
            <label class="label"><span class="label-text">{{ L("执行目标", "Execution Target") }}</span></label>
            <div class="join w-full">
                <button
                    type="button"
                    class="join-item btn flex-1"
                    :class="mode === 'newSession' ? 'btn-primary' : 'btn-outline'"
                    @click="mode = 'newSession'"
                >
                    {{ L("新建会话", "New Session") }}
                </button>
                <button
                    type="button"
                    class="join-item btn flex-1"
                    :class="mode === 'existingSession' ? 'btn-primary' : 'btn-outline'"
                    @click="mode = 'existingSession'"
                >
                    {{ L("复用会话", "Existing Session") }}
                </button>
            </div>
        </div>

        <div v-if="mode === 'newSession'" class="flex flex-col gap-1 w-full">
            <label class="label"><span class="label-text">Agent</span></label>
            <select
                class="select select-bordered w-full"
                :value="modelValue.type === 'newSession' ? modelValue.agentId : ''"
                @change="updateAgentId(($event.target as HTMLSelectElement).value)"
            >
                <option value="">{{ L("选择 Agent", "Select Agent") }}</option>
                <option v-for="agent in agents" :key="agent.id" :value="agent.id">{{ agent.name }}</option>
            </select>
        </div>

        <div v-else class="space-y-2">
            <div class="flex flex-col gap-1 w-full">
                <label class="label"><span class="label-text">Session ID</span></label>
                <div class="relative">
                    <input
                        ref="inputRef"
                        class="input input-bordered w-full pr-20"
                        :class="{ 'input-error': showInlineError }"
                        :value="inputText"
                        :placeholder="L('输入 sessionId 搜索并选择', 'Search and select a session')"
                        autocomplete="off"
                        @focus="handleInputFocus"
                        @click="handleInputFocus"
                        @input="handleInput"
                        @blur="handleInputBlur"
                    />
                    <div class="absolute inset-y-0 right-0 flex items-center gap-1 pr-2">
                        <button
                            v-if="hasValue"
                            type="button"
                            class="btn btn-ghost btn-xs btn-circle"
                            @mousedown.prevent
                            @click="clearSelection"
                        >
                            <XMarkIcon class="w-4 h-4" />
                        </button>
                        <span v-if="loading" class="loading loading-spinner loading-xs opacity-60"></span>
                        <ChevronDownIcon v-else class="w-4 h-4 opacity-50 pointer-events-none" />
                    </div>
                </div>
                <label v-if="showInlineError" class="label">
                    <span class="label-text-alt text-error">
                        {{ L("请选择列表中的有效 Session ID", "Select a valid session from the list") }}
                    </span>
                </label>
            </div>

            <div v-if="dropdownOpen" class="rounded-lg border border-base-300 divide-y divide-base-300 overflow-hidden">
                <button
                    v-for="candidate in mergedCandidates"
                    :key="candidate.id"
                    type="button"
                    class="w-full px-3 py-2 text-left hover:bg-base-200"
                    @mousedown.prevent
                    @click="applySessionCandidate(candidate)"
                >
                    <div class="font-medium truncate">{{ candidate.name || candidate.id }}</div>
                    <div class="text-xs opacity-60 truncate">{{ candidate.id }}</div>
                </button>
                <div v-if="mergedCandidates.length === 0" class="px-3 py-2 text-sm opacity-60">
                    {{ L("暂无候选会话", "No candidate sessions") }}
                </div>
            </div>
        </div>
    </div>
</template>
