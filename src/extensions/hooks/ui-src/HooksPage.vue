<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import {
    ComputerDesktopIcon,
    ExclamationTriangleIcon,
    PencilSquareIcon,
    PlusIcon,
    XMarkIcon,
} from "@heroicons/vue/24/outline";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import {
    emptyHookForm,
    HOOK_EVENTS,
    hookFormFromItem,
    hookFormToPayload,
    isServerEvent,
    isToolEvent,
    maxTimeoutFor,
    validateHookForm,
    type HookEvent,
    type HookForm,
    type HookFormErrorKey,
    type HookItem,
    type HookRunMode,
} from "./hooks-logic";

const ctx = useHostContext();
const isZh = computed(() => ctx.locale.toLowerCase().startsWith("zh"));
const L = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

const hooks = ref<HookItem[]>([]);
const agents = ref<Array<{ id: string; name: string }>>(
    (ctx.state.get().agents ?? []).map((a) => ({ id: a.id, name: a.name || a.id })),
);
const loading = ref(false);
const loadError = ref("");

const modalRef = ref<HTMLDialogElement | null>(null);
const editingId = ref<string | null>(null);
/** 编辑中的只读元信息：id/createdAt/updatedAt 不在表单里，单独存一份供底部展示 */
const editingMeta = ref<{ createdAt: string; updatedAt: string } | null>(null);
const form = ref<HookForm>(emptyHookForm());
const saving = ref(false);
const saveError = ref("");
const hasHeaderSlot = ref(false);

const modalTitle = computed(() =>
    editingId.value ? L("编辑钩子", "Edit Hook") : L("新建钩子", "New Hook"),
);

const EVENT_DESCS: Record<HookEvent, { zh: string; en: string }> = {
    SessionStart: { zh: "新建会话时触发（不含历史会话加载或重启恢复）", en: "Triggered when a new session is created (not on load or restart)" },
    UserPromptSubmit: { zh: "用户提交提示词时触发（仅通知，不可修改或拦截）", en: "Triggered on user prompt submission (notification only; cannot modify or block)" },
    PreToolUse: { zh: "工具执行前触发，退出码 2 或脚本返回 { block } 可拦截", en: "Triggered before a tool runs; exit code 2 or script returning { block } blocks execution" },
    PostToolUse: { zh: "工具成功返回后触发", en: "Triggered after a tool succeeds" },
    PostToolUseFailure: { zh: "工具执行失败后触发", en: "Triggered after a tool fails" },
    ServerStart: { zh: "服务端启动完成时触发（默认后台运行）", en: "Triggered on server startup (runs in background)" },
    ServerStop: { zh: "服务端停止前触发（超时上限 30s，同步等待）", en: "Triggered before server shutdown (max 30s timeout)" },
};

async function loadHooks(silent = false) {
    if (!silent) {
        loading.value = true;
        loadError.value = "";
    }
    try {
        const res = await ctx.api.ext<{ hooks?: HookItem[] }>("/", { silent });
        hooks.value = Array.isArray(res?.hooks) ? res.hooks : [];
    } catch {
        if (!silent) {
            hooks.value = [];
            loadError.value = L("加载钩子失败", "Failed to load hooks");
        }
    } finally {
        if (!silent) loading.value = false;
    }
}

async function loadAgents() {
    try {
        const res = await ctx.api.get<Array<{ id: string; name?: string }>>("/api/agents", { silent: true });
        if (Array.isArray(res)) {
            agents.value = res.map((a) => ({ id: a.id, name: a.name || a.id }));
        }
    } catch {
        // Preserve existing agents fallback initialized from ctx.state.get().agents
    }
}

function openModal() {
    modalRef.value?.showModal();
}

function closeModal() {
    modalRef.value?.close();
}

function openNew() {
    editingId.value = null;
    editingMeta.value = null;
    saveError.value = "";
    form.value = emptyHookForm();
    openModal();
}

function openEdit(item: HookItem) {
    editingId.value = item.id;
    editingMeta.value = { createdAt: item.createdAt, updatedAt: item.updatedAt };
    saveError.value = "";
    form.value = hookFormFromItem(item);
    openModal();
}

function setEvent(event: HookEvent) {
    if (form.value.event === event) return;
    form.value.event = event;
    const max = maxTimeoutFor(event);
    if (form.value.timeoutSec > max) form.value.timeoutSec = max;
    if (isServerEvent(event)) form.value.agentsAll = true;
}

function setRunMode(mode: HookRunMode) {
    if (form.value.runMode === mode) return;
    form.value.runMode = mode;
}

function errorText(key: HookFormErrorKey): string {
    switch (key) {
        case "commandRequired":
            return form.value.runMode === "script"
                ? L("请输入脚本路径", "Script path is required")
                : L("请输入命令", "Command is required");
        case "scriptPathQuoted":
            return L("脚本路径首尾不能带引号", "Script path must not be wrapped in quotes");
        case "scriptPathNotAbsolute":
            return L("脚本路径必须是绝对路径（或以 ~/ 开头）", "Script path must be absolute (or start with ~/)");
        case "scriptExtInvalid":
            return L("脚本路径必须以 .js/.cjs/.mjs/.ts/.cts/.mts 结尾", "Script path must end with .js/.cjs/.mjs/.ts/.cts/.mts");
        case "timeoutInvalid":
            return isZh.value
                ? `超时时间须为 1–${maxTimeoutFor(form.value.event)} 的整数`
                : `Timeout must be an integer between 1 and ${maxTimeoutFor(form.value.event)}`;
        case "customInvalid":
            return L("自定义字段必须是合法 JSON 对象", "Custom JSON must be a valid JSON object");
        case "agentsRequired":
            return L("请至少选择一个智能体", "Select at least one agent");
        case "argsMax":
            return L("参数行数不能超过 100 行", "Arguments cannot exceed 100 lines");
        case "customTooLarge":
            return L("自定义 JSON 大小不能超过 16 KB", "Custom JSON cannot exceed 16 KB");
    }
}

const isBatchCommand = computed(() => /\.(cmd|bat)$/i.test(form.value.command.trim()));
const validationErrors = computed(() => validateHookForm(form.value));
const CUSTOM_PLACEHOLDER = '{\n  "customKey": "value"\n}';

/** background 可编辑：仅 shell 模式且非服务端事件；服务端/进程模式由服务端强制 */
const backgroundEditable = computed(
    () => form.value.runMode === "shell" && !isServerEvent(form.value.event),
);
/** 不可编辑时展示的锁定值：ServerStart 恒开，ServerStop/进程模式恒关 */
const backgroundLocked = computed(() => form.value.event === "ServerStart");
const backgroundHint = computed(() => {
    if (form.value.event === "ServerStart") {
        return L("ServerStart 钩子固定后台运行，不阻塞服务启动", "ServerStart hooks always run in background");
    }
    if (form.value.event === "ServerStop") {
        return L("ServerStop 钩子固定同步等待完成（超时上限 30 秒）", "ServerStop hooks always wait for completion (max 30s)");
    }
    if (form.value.runMode === "process") {
        return L("进程模式固定同步执行（等待退出）", "Process mode always runs synchronously");
    }
    if (form.value.runMode === "script") {
        return L("脚本模式固定同步执行（等待返回）", "Script mode always runs synchronously");
    }
    return L(
        "开启：异步执行不阻塞，但无法拦截 PreToolUse；关闭：触发点等钩子结束（最长到超时时间）再继续",
        "On: async, cannot block PreToolUse; off: the trigger waits for the hook (up to its timeout) before continuing",
    );
});

async function submitForm() {
    if (validationErrors.value.length > 0) return;
    saving.value = true;
    saveError.value = "";
    try {
        const payload = hookFormToPayload(form.value);
        if (editingId.value === null) {
            await ctx.api.ext("/", { method: "POST", body: payload });
            ctx.ui.toast.success(L("钩子已创建", "Hook created"));
        } else {
            await ctx.api.ext(`/${encodeURIComponent(editingId.value)}`, { method: "PUT", body: payload });
            ctx.ui.toast.success(L("钩子已更新", "Hook updated"));
        }
        closeModal();
        await loadHooks(true);
    } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err ?? "");
        saveError.value = msg.trim() || L("保存失败", "Failed to save hook");
    } finally {
        saving.value = false;
    }
}

async function removeHook(item: HookItem) {
    const ok = await ctx.ui.confirm({
        message: L("确定删除该钩子吗？", "Delete this hook?"),
        danger: true,
    });
    if (!ok) return;
    try {
        await ctx.api.ext(`/${encodeURIComponent(item.id)}`, { method: "DELETE" });
        ctx.ui.toast.success(L("钩子已删除", "Hook deleted"));
        await loadHooks(true);
    } catch {
        // Error surfaced by host api
    }
}

const togglingIds = ref(new Set<string>());

async function toggleEnabled(item: HookItem) {
    if (togglingIds.value.has(item.id)) return;
    togglingIds.value.add(item.id);
    const previous = item.enabled;
    item.enabled = !previous;
    try {
        await ctx.api.ext(`/${encodeURIComponent(item.id)}`, { method: "PUT", body: item });
    } catch {
        item.enabled = previous;
    } finally {
        togglingIds.value.delete(item.id);
    }
}

function eventLine(item: HookItem): string {
    const matcher = item.matcher.trim();
    return matcher ? `${item.event} · ${matcher}` : item.event;
}

function commandSummary(item: HookItem): string {
    if (item.runMode === "process") return [item.command, ...(item.args ?? [])].join(" ");
    return item.command;
}

function scopeLabel(item: HookItem): string {
    if (item.agents === "*") return L("全部智能体", "All agents");
    return isZh.value ? `${item.agents.length} 个智能体` : `${item.agents.length} agents`;
}

/** 表单内当前选择摘要：平铺卡片丢了原来的 pill，标题下补一行轻量摘要 */
const scopeSummary = computed(() => {
    if (form.value.agentsAll) return L("已选：全部智能体", "Selected: all agents");
    const names = form.value.agents.map((id) => agents.value.find((a) => a.id === id)?.name || id);
    const label = isZh.value ? `${names.length} 个智能体` : `${names.length} agents`;
    return `${L("已选", "Selected")}: ${names.length > 3 ? label : names.join(", ") || L("无", "none")}`;
});

function formatDate(ts: string | undefined): string {
    if (!ts) return "";
    const d = new Date(ts);
    return Number.isNaN(d.getTime()) ? ts : d.toLocaleString();
}

onMounted(() => {
    hasHeaderSlot.value = ctx.ui.hasHeaderSlot();
    void loadHooks();
    void loadAgents();
});
</script>

<template>
    <div class="flex flex-col h-full">
        <Teleport v-if="hasHeaderSlot" to="#seed-ext-route-actions">
            <button
                type="button"
                class="btn btn-ghost btn-circle btn-xs"
                :title="L('新建钩子', 'New Hook')"
                @click="openNew"
            >
                <PlusIcon class="w-5 h-5" />
            </button>
        </Teleport>

        <div class="flex-1 overflow-y-auto p-4 md:p-6">
            <div class="mx-auto space-y-6 w-full">
                <div v-if="!hasHeaderSlot" class="flex items-center justify-end">
                    <button type="button" class="btn btn-primary btn-sm gap-1" @click="openNew">
                        <PlusIcon class="w-4 h-4" />
                        {{ L("新建钩子", "New Hook") }}
                    </button>
                </div>

                <div>
                    <p v-if="loading" class="text-center py-8 opacity-50">
                        {{ L("加载中...", "Loading...") }}
                    </p>
                    <div v-else-if="loadError" class="alert alert-error py-2 text-sm">
                        <ExclamationTriangleIcon class="w-4 h-4" />
                        <span>{{ loadError }}</span>
                        <button type="button" class="btn btn-ghost btn-xs" @click="loadHooks()">
                            {{ L("刷新", "Refresh") }}
                        </button>
                    </div>

                    <div v-else-if="hooks.length === 0" class="text-center py-12 opacity-50">
                        <div class="text-6xl mb-4">🪝</div>
                        <p>{{ L("还没有配置任何钩子", "No hooks configured yet") }}</p>
                        <p class="text-sm mt-1">
                            {{ L("可在工具调用、会话或服务生命周期触发自定义命令", "Run commands on session, tool, or server events") }}
                        </p>
                        <button type="button" class="btn btn-link" @click="openNew">
                            {{ L("立即创建", "Create one") }}
                        </button>
                    </div>

                    <div v-else class="grid gap-4 grid-cols-1 md:grid-cols-2 xl:grid-cols-3">
                        <div
                            v-for="item in hooks"
                            :key="item.id"
                            class="card bg-base-200 shadow-sm border border-base-300 cursor-pointer hover:border-primary transition-colors hover:shadow-md group h-full"
                            @click="openEdit(item)"
                        >
                            <div class="card-body p-3 sm:p-4">
                                <div class="flex items-center justify-between gap-2">
                                    <div class="flex items-center gap-2 min-w-0">
                                        <button
                                            type="button"
                                            class="btn btn-xs btn-ghost tooltip tooltip-top"
                                            :class="item.enabled ? 'text-success' : 'text-base-content opacity-50'"
                                            :disabled="togglingIds.has(item.id)"
                                            :data-tip="item.enabled ? L('点击禁用', 'Click to disable') : L('点击启用', 'Click to enable')"
                                            @click.stop="toggleEnabled(item)"
                                        >
                                            <div
                                                class="w-2 h-2 rounded-full"
                                                :class="item.enabled ? 'bg-success' : 'bg-base-content/30'"
                                            ></div>
                                        </button>
                                        <h4 class="font-bold text-base truncate">{{ eventLine(item) }}</h4>
                                    </div>
                                    <div class="flex items-center gap-1 shrink-0">
                                        <div
                                            class="badge badge-sm font-mono"
                                            :class="{
                                                'badge-neutral': item.runMode === 'shell',
                                                'badge-primary': item.runMode === 'process',
                                                'badge-secondary': item.runMode === 'script',
                                            }"
                                        >
                                            {{ item.runMode === "shell" ? "Shell" : item.runMode === "script" ? L("脚本", "Script") : L("进程", "Process") }}
                                        </div>
                                    </div>
                                </div>

                                <div class="text-xs opacity-60 truncate pl-6 -mt-1">{{ commandSummary(item) }}</div>

                                <div class="flex flex-col gap-2 mt-3 text-xs opacity-70">
                                    <p class="truncate">
                                        <ComputerDesktopIcon class="w-3 h-3 inline -mt-0.5" />
                                        {{ scopeLabel(item) }} · {{ item.timeoutSec }}s
                                        <template v-if="item.background"> · {{ L("后台", "Background") }}</template>
                                    </p>

                                    <div class="flex items-center justify-between pt-2 border-t border-base-300">
                                        <span class="opacity-50">{{ formatDate(item.createdAt) }}</span>
                                        <div class="flex items-center gap-1">
                                            <button
                                                type="button"
                                                class="btn btn-xs btn-ghost"
                                                :title="L('编辑', 'Edit')"
                                                @click.stop="openEdit(item)"
                                            >
                                                <PencilSquareIcon class="w-3.5 h-3.5" />
                                            </button>
                                            <button
                                                type="button"
                                                class="btn btn-xs btn-ghost text-error/50 hover:text-error"
                                                :title="L('删除', 'Delete')"
                                                @click.stop="removeHook(item)"
                                            >
                                                <XMarkIcon class="w-3.5 h-3.5" />
                                            </button>
                                        </div>
                                    </div>
                                </div>
                            </div>
                        </div>
                    </div>
                </div>
            </div>
        </div>

        <dialog ref="modalRef" class="modal">
            <div class="modal-box w-full max-w-2xl">
                <form method="dialog">
                    <button class="btn btn-sm btn-circle btn-ghost absolute right-2 top-2">✕</button>
                </form>
                <h3 class="font-bold text-lg mb-6 text-center">{{ modalTitle }}</h3>

                <div class="space-y-4 max-h-[70vh] overflow-y-auto px-1">
                    <div class="grid grid-cols-2 gap-3">
                        <div class="flex flex-col gap-1 w-full">
                            <label class="label"><span class="label-text">{{ L("事件", "Event") }}</span></label>
                            <select
                                :value="form.event"
                                class="select select-bordered w-full"
                                @change="setEvent(($event.target as HTMLSelectElement).value as HookEvent)"
                            >
                                <option v-for="event in HOOK_EVENTS" :key="event" :value="event">{{ event }}</option>
                            </select>
                        </div>
                        <div class="flex flex-col gap-1 w-full">
                            <label class="label"><span class="label-text">{{ L("运行方式", "Run Mode") }}</span></label>
                            <select
                                :value="form.runMode"
                                class="select select-bordered w-full"
                                @change="setRunMode(($event.target as HTMLSelectElement).value as HookRunMode)"
                            >
                                <option value="shell">Shell</option>
                                <option value="process">{{ L("进程", "Process") }}</option>
                                <option value="script">{{ L("JS/TS 脚本", "JS/TS Script") }}</option>
                            </select>
                        </div>
                    </div>
                    <p class="text-xs opacity-60 -mt-2">{{ pickLocaleText(ctx.locale, EVENT_DESCS[form.event]) }}</p>
                    <div v-if="form.event === 'ServerStop'" class="text-xs space-y-0.5 -mt-2">
                        <p class="flex items-start gap-1 text-warning">
                            <ExclamationTriangleIcon class="w-3.5 h-3.5 mt-0.5 shrink-0" />
                            <span>{{ L("ServerStop 钩子会阻塞停机，超时上限 30 秒", "ServerStop hooks block shutdown (max 30s timeout)") }}</span>
                        </p>
                        <p class="flex items-start gap-1 text-base-content/60">
                            <ExclamationTriangleIcon class="w-3.5 h-3.5 mt-0.5 shrink-0 opacity-70" />
                            <span>{{ L("强杀进程（如 SIGKILL / 任务管理器结束）不会触发 ServerStop 钩子", "Forced termination (e.g. SIGKILL / Task Manager) will not run ServerStop hooks") }}</span>
                        </p>
                    </div>

                    <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
                        <div class="flex flex-col gap-1 w-full">
                            <label class="label cursor-pointer justify-start gap-3">
                                <span class="label-text">{{ L("启用", "Enabled") }}</span>
                                <input v-model="form.enabled" type="checkbox" class="toggle toggle-success" />
                            </label>
                            <span class="text-xs text-base-content/50 px-1">
                                {{ L("禁用的钩子保留配置，但不会被触发", "Disabled hooks keep their config but never fire") }}
                            </span>
                        </div>
                        <div class="flex flex-col gap-1 w-full">
                            <label class="label justify-start gap-3" :class="backgroundEditable ? 'cursor-pointer' : ''">
                                <span class="label-text">{{ L("后台运行", "Background") }}</span>
                                <input
                                    v-if="backgroundEditable"
                                    v-model="form.background"
                                    type="checkbox"
                                    class="toggle toggle-primary"
                                />
                                <input v-else type="checkbox" class="toggle" :checked="backgroundLocked" disabled />
                            </label>
                            <span class="text-xs text-base-content/50 px-1">{{ backgroundHint }}</span>
                        </div>
                    </div>

                    <div v-if="!isServerEvent(form.event)" class="flex flex-col gap-1 w-full">
                        <label class="label"><span class="label-text">{{ L("作用范围", "Scope") }}</span></label>
                        <span class="text-xs text-base-content/50 -mt-2">{{ scopeSummary }}</span>
                        <div class="rounded-lg border border-base-300 p-3 space-y-2">
                            <label class="label cursor-pointer justify-start gap-3">
                                <span class="label-text">{{ L("全部智能体", "All agents") }}</span>
                                <input v-model="form.agentsAll" type="checkbox" class="toggle toggle-primary" />
                            </label>
                            <div v-if="!form.agentsAll" class="space-y-1 max-h-48 overflow-y-auto border-t border-base-300 pt-2">
                                <label
                                    v-for="a in agents"
                                    :key="a.id"
                                    class="label cursor-pointer justify-start gap-2 py-1"
                                >
                                    <input type="checkbox" class="checkbox checkbox-xs" :value="a.id" v-model="form.agents" />
                                    <span class="label-text text-xs">{{ a.name || a.id }}</span>
                                </label>
                                <p v-if="agents.length === 0" class="text-xs opacity-60">
                                    {{ L("暂无可选智能体", "No agents available") }}
                                </p>
                            </div>
                        </div>
                    </div>

                    <div v-if="isToolEvent(form.event)" class="flex flex-col gap-1 w-full">
                        <label class="label"><span class="label-text">{{ L("工具匹配器", "Matcher") }}</span></label>
                        <input
                            v-model="form.matcher"
                            type="text"
                            maxlength="500"
                            class="input input-bordered w-full font-mono"
                            :placeholder="L('例如 Write, Edit, Bash', 'e.g. Write, Edit, Bash')"
                        />
                        <span class="text-xs text-base-content/50">
                            {{ L("支持工具名或正则表达式，留空匹配所有工具；仅工具类事件生效", "Tool name or regex; leave empty to match all tools (tool events only)") }}
                        </span>
                    </div>
                    <div class="flex flex-col gap-1 w-full">
                        <label class="label">
                            <span class="label-text">
                                {{ form.runMode === "script" ? L("脚本路径", "Script Path") : L("命令", "Command") }} <span class="text-error">*</span>
                            </span>
                        </label>
                        <input
                            v-model="form.command"
                            type="text"
                            maxlength="2000"
                            class="input input-bordered w-full font-mono"
                            :placeholder="form.runMode === 'script' ? 'D:\\scripts\\guard.ts' : L('要执行的命令或可执行文件路径', 'Command or executable path')"
                        />
                        <label v-if="form.runMode === 'process'" class="label">
                            <span class="label-text-alt" :class="isBatchCommand ? 'text-warning' : 'opacity-60'">
                                {{
                                    isBatchCommand
                                        ? L(".cmd/.bat 建议改用 Shell 模式", "Use Shell mode for .cmd/.bat scripts")
                                        : L("进程模式：参数写在下方「参数」框里，命令本身不带参数。", "Process mode: put arguments in the Args box below, not in Command.")
                                }}
                            </span>
                        </label>
                        <label v-if="form.runMode === 'script'" class="label">
                            <span class="label-text-alt opacity-60 font-mono">
                                {{ isZh ? 'export default async (input) => ({ block: "原因" })' : 'export default async (input) => ({ block: "reason" })' }}
                            </span>
                        </label>
                    </div>

                    <div v-if="form.runMode === 'process'" class="flex flex-col gap-1 w-full">
                        <label class="label"><span class="label-text">{{ L("参数（每行一个）", "Args (one per line)") }}</span></label>
                        <textarea
                            v-model="form.argsText"
                            class="textarea textarea-bordered h-24 w-full font-mono"
                            placeholder="--flag&#10;value"
                        ></textarea>
                        <label class="label">
                            <span class="label-text-alt opacity-60">{{ L("每行一个 argv 参数。", "One argv argument per line.") }}</span>
                        </label>
                    </div>
                    <div v-if="form.runMode === 'shell'" class="flex flex-col gap-1 w-full">
                        <label class="label"><span class="label-text">{{ L("Shell 路径（可选）", "Shell (optional)") }}</span></label>
                        <input
                            v-model="form.shell"
                            type="text"
                            class="input input-bordered w-full font-mono"
                            :placeholder="L('留空使用系统默认 Shell', 'Leave empty for system default shell')"
                        />
                    </div>
                    <!-- 不用折叠组件：扩展自己的 Tailwind 产物会把与 daisyUI 组件同名的那组工具类
                         生成在最高优先级的 ext-utilities 层，压过宿主 daisyUI 的组件折叠规则
                         （同名工具类与组件类冲突是扩展 UI 的通用地雷）；高级字段与基础字段一样平铺常显 -->
                    <div class="pt-3 border-t border-base-300">
                        <p class="text-sm font-medium mb-3">{{ L("高级设置", "Advanced") }}</p>
                        <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
                            <div class="flex flex-col gap-1 w-full">
                                <label class="label"><span class="label-text">{{ L("超时（秒）", "Timeout (sec)") }}</span></label>
                                <input
                                    v-model.number="form.timeoutSec"
                                    type="number"
                                    min="1"
                                    :max="maxTimeoutFor(form.event)"
                                    class="input input-bordered w-full"
                                />
                            </div>
                            <div class="flex flex-col gap-1 w-full">
                                <label class="label"><span class="label-text">{{ L("状态日志说明", "Status Message") }}</span></label>
                                <input
                                    v-model="form.statusMessage"
                                    type="text"
                                    maxlength="200"
                                    class="input input-bordered w-full"
                                    :placeholder="L('可选：执行时在日志中展示的自定义说明', 'Optional custom message shown in logs')"
                                />
                                <span class="text-xs text-base-content/50">{{ L("仅写入服务端日志，不展示给用户", "Server-side log only; never shown to users") }}</span>
                            </div>
                            <div class="flex flex-col gap-1 w-full md:col-span-2">
                                <label class="label"><span class="label-text">{{ L("自定义 JSON 字段", "Custom JSON") }}</span></label>
                                <textarea
                                    v-model="form.customText"
                                    class="textarea textarea-bordered h-24 w-full font-mono"
                                    :placeholder="CUSTOM_PLACEHOLDER"
                                ></textarea>
                            </div>
                        </div>
                    </div>

                    <div
                        v-if="editingId && editingMeta"
                        class="text-xs opacity-60 flex flex-wrap gap-x-4 gap-y-1 pt-2 border-t border-base-300"
                    >
                        <span class="font-mono truncate max-w-xs">ID: {{ editingId }}</span>
                        <span>{{ L("创建", "Created") }}: {{ formatDate(editingMeta.createdAt) }}</span>
                        <span>{{ L("更新", "Updated") }}: {{ formatDate(editingMeta.updatedAt) }}</span>
                    </div>

                    <div v-if="validationErrors.length > 0" class="alert alert-warning mt-4">
                        <ExclamationTriangleIcon class="w-4 h-4 shrink-0" />
                        <ul class="space-y-0.5 text-sm">
                            <li v-for="key in validationErrors" :key="key">{{ errorText(key) }}</li>
                        </ul>
                    </div>
                    <div v-else-if="saveError" class="alert alert-error mt-4">
                        <ExclamationTriangleIcon class="w-4 h-4 shrink-0" />
                        <span class="text-sm">{{ saveError }}</span>
                    </div>
                </div>

                <div class="modal-action">
                    <button type="button" class="btn" @click="closeModal">{{ L("取消", "Cancel") }}</button>
                    <button
                        type="button"
                        class="btn btn-primary"
                        :disabled="validationErrors.length > 0 || saving"
                        @click="submitForm"
                    >
                        <span v-if="saving" class="loading loading-spinner"></span>
                        {{ L("保存", "Save") }}
                    </button>
                </div>
            </div>
            <form method="dialog" class="modal-backdrop"><button>{{ L("关闭", "Close") }}</button></form>
        </dialog>
    </div>
</template>
