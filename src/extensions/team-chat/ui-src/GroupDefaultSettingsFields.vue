<script setup lang="ts">
import {
    useHostContext,
    pickLocaleText,
    ModelPicker,
    ThinkingLevelPicker,
    THINKING_LEVELS,
} from "@seedagent/sdk/ui";
import {
    type AvailableModelGroup,
    type GroupResponderKind,
} from "./group-form";

withDefaults(
    defineProps<{
        bulletin: string;
        executionMode: "sequential" | "parallel";
        defaultResponderKind: GroupResponderKind;
        defaultResponderMemberKey?: string;
        memberOptions?: Array<{ key: string; name: string }>;
        selectedDefaultModel: string;
        defaultThinkingLevel: string;
        availableModels: AvailableModelGroup[];
        mode: "create" | "manage";
    }>(),
    {
        defaultResponderMemberKey: "",
        memberOptions: () => [],
    },
);

const emit = defineEmits<{
    (e: "update:bulletin", value: string): void;
    (e: "update:executionMode", value: "sequential" | "parallel"): void;
    (e: "update:defaultResponderKind", value: GroupResponderKind): void;
    (e: "update:defaultResponderMemberKey", value: string): void;
    (e: "update:defaultThinkingLevel", value: string): void;
    (e: "selectModel", value: string): void;
}>();

const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });
</script>

<template>
    <div :class="mode === 'create' ? 'space-y-4' : 'space-y-3'">
        <label class="flex flex-col gap-1 w-full" :for="mode === 'create' ? 'team-chat-group-bulletin' : undefined">
            <span class="text-xs font-medium text-base-content/75">
                {{ mode === "create" ? tr("群公告（可选）", "Bulletin (optional)") : tr("群公告", "Bulletin") }}
            </span>
            <textarea
                :id="mode === 'create' ? 'team-chat-group-bulletin' : undefined"
                :value="bulletin"
                rows="3"
                class="textarea textarea-bordered w-full"
                :class="mode === 'create' ? 'text-sm' : 'text-xs'"
                :placeholder="mode === 'create' ? tr('说明本群目标、背景或协作规则，所有成员均可见...', 'Shared context and collaboration rules visible to all members...') : undefined"
                @input="emit('update:bulletin', ($event.target as HTMLTextAreaElement).value)"
            />
        </label>

        <div class="grid grid-cols-1 sm:grid-cols-2" :class="mode === 'create' ? 'gap-4' : 'gap-3'">
            <label class="flex flex-col gap-1 w-full" :for="mode === 'create' ? 'team-chat-exec-mode' : undefined">
                <span class="text-xs font-medium text-base-content/75">{{ tr("多成员协作方式", "Execution Mode") }}</span>
                <select
                    :id="mode === 'create' ? 'team-chat-exec-mode' : undefined"
                    :value="executionMode"
                    class="select select-bordered select-sm w-full"
                    @change="emit('update:executionMode', ($event.target as HTMLSelectElement).value as 'sequential' | 'parallel')"
                >
                    <option value="sequential">
                        {{ mode === "create" ? tr("串行发言（后者可见前者回复）", "Sequential (see prior replies)") : tr("串行发言", "Sequential") }}
                    </option>
                    <option value="parallel">
                        {{ mode === "create" ? tr("并行发言（同时独立作答）", "Parallel (independent replies)") : tr("并行发言", "Parallel") }}
                    </option>
                </select>
            </label>
            <label class="flex flex-col gap-1 w-full" :for="mode === 'create' ? 'team-chat-default-responder' : undefined">
                <span class="text-xs font-medium text-base-content/75">{{ tr("无 @ 时默认应答", "Default Responder") }}</span>
                <select
                    :id="mode === 'create' ? 'team-chat-default-responder' : undefined"
                    :value="defaultResponderKind"
                    class="select select-bordered select-sm w-full"
                    @change="emit('update:defaultResponderKind', ($event.target as HTMLSelectElement).value as GroupResponderKind)"
                >
                    <option value="member">
                        {{ mode === "create" ? tr("默认群主（首位成员）", "Group lead (first member)") : tr("指定成员", "Specific member") }}
                    </option>
                    <option value="auto">{{ tr("智能路由选人", "Auto router") }}</option>
                    <option value="everyone">{{ tr("全体成员", "Everyone") }}</option>
                    <option value="mentions">{{ tr("仅被 @ 时应答", "Mentions only") }}</option>
                </select>
            </label>
        </div>

        <label v-if="mode === 'manage' && defaultResponderKind === 'member'" class="flex flex-col gap-1 w-full">
            <span class="text-xs font-medium text-base-content/75">{{ tr("指定默认应答成员", "Default Member") }}</span>
            <select
                :value="defaultResponderMemberKey"
                class="select select-bordered select-sm w-full"
                @change="emit('update:defaultResponderMemberKey', ($event.target as HTMLSelectElement).value)"
            >
                <option v-for="m in memberOptions" :key="m.key" :value="m.key">{{ m.name }}</option>
            </select>
        </label>

        <div class="grid grid-cols-1 sm:grid-cols-2" :class="mode === 'create' ? 'gap-4' : 'gap-3'">
            <div class="flex flex-col gap-1 w-full">
                <span class="text-xs font-medium text-base-content/75">{{ tr("群默认模型", "Default Model") }}</span>
                <ModelPicker
                    :model-value="selectedDefaultModel"
                    :models="availableModels"
                    allow-empty
                    :empty-label="tr('跟随系统默认', 'Follow system default')"
                    variant="panel"
                    @select="emit('selectModel', $event)"
                />
            </div>
            <label class="flex flex-col gap-1 w-full" :for="mode === 'create' ? 'team-chat-thinking' : undefined">
                <span class="text-xs font-medium text-base-content/75">{{ tr("群默认思考档位", "Default Thinking") }}</span>
                <ThinkingLevelPicker
                    :id="mode === 'create' ? 'team-chat-thinking' : undefined"
                    :model-value="defaultThinkingLevel"
                    :levels="THINKING_LEVELS"
                    allow-empty
                    :empty-label="tr('跟随系统默认', 'Follow system default')"
                    variant="select"
                    @update:model-value="emit('update:defaultThinkingLevel', $event)"
                />
            </label>
        </div>
    </div>
</template>
