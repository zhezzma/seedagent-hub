<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref } from "vue";
import {
    ArrowLeftIcon,
    ArrowPathIcon,
    CheckIcon,
    ClipboardDocumentIcon,
    EyeIcon,
    EyeSlashIcon,
    KeyIcon,
    PlusIcon,
    TrashIcon,
} from "@heroicons/vue/24/outline";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import {
    createEmptyDraft,
    createEmptyParamRow,
    createEmptySecretRow,
    draftFromRecord,
    draftToPayload,
    normalizeSecretNameInput,
    serializeDraftForDirtyCheck,
    slugifyServiceDir,
    validateDraftClient,
    type SecretRowDraft,
    type ServiceFormDraft,
    type VaultServiceRecord,
} from "./vault-logic";

const ctx = useHostContext();
const locale = ref(ctx.env.get().locale);
const unsubEnv = ctx.env.onChange((e) => {
    locale.value = e.locale;
});
const tr = (zh: string, en: string) => pickLocaleText(locale.value, { zh, en });

const services = ref<VaultServiceRecord[]>([]);
const credentialsPath = ref("");
const loading = ref(false);
const loadError = ref("");
const searchQuery = ref("");

/** null = 未选中（空态）；"__new__" = 新建草稿；其余为已有服务的 dir */
const NEW_MODE = "__new__";
const activeDir = ref<string | null>(null);
const mobileDetailOpen = ref(false);
const dirManuallyEdited = ref(false);

const draft = ref<ServiceFormDraft>(createEmptyDraft());
const baselineSnapshot = ref("");
const revealed = reactive<Record<string, boolean>>({});
const copiedKey = ref<string | null>(null);
let copiedTimer: ReturnType<typeof setTimeout> | null = null;

const saving = ref(false);
const deleting = ref(false);
const formError = ref("");
const isMutating = computed(() => saving.value || deleting.value);
/** 单调请求序号：防止并发/慢速列表拉取乱序回写旧数据。 */
let loadSeq = 0;

const isCreating = computed(() => activeDir.value === NEW_MODE);
const hasSelection = computed(() => activeDir.value !== null);
const isDirty = computed(
    () => hasSelection.value && serializeDraftForDirtyCheck(draft.value) !== baselineSnapshot.value,
);

const filteredServices = computed(() => {
    const q = searchQuery.value.trim().toLowerCase();
    if (!q) return services.value;
    return services.value.filter(
        (s) =>
            s.name.toLowerCase().includes(q) ||
            s.dir.toLowerCase().includes(q) ||
            s.description.toLowerCase().includes(q) ||
            s.secrets.some((sec) => sec.name.toLowerCase().includes(q)),
    );
});

function clearRevealed() {
    for (const key of Object.keys(revealed)) {
        delete revealed[key];
    }
}

function loadDraftFromRecord(record: VaultServiceRecord) {
    clearRevealed();
    formError.value = "";
    dirManuallyEdited.value = true;
    const next = draftFromRecord(record);
    draft.value = next;
    baselineSnapshot.value = serializeDraftForDirtyCheck(next);
    activeDir.value = record.dir;
}

function enterNewDraft() {
    clearRevealed();
    formError.value = "";
    dirManuallyEdited.value = false;
    const next = createEmptyDraft();
    draft.value = next;
    baselineSnapshot.value = serializeDraftForDirtyCheck(next);
    activeDir.value = NEW_MODE;
    mobileDetailOpen.value = true;
}

async function confirmDiscardIfDirty(): Promise<boolean> {
    if (!isDirty.value) return true;
    return ctx.ui.confirm({
        title: tr("未保存的修改", "Unsaved Changes"),
        message: tr("当前账号有未保存的修改，放弃修改并继续？", "Discard unsaved changes to the current account?"),
        confirmText: tr("放弃修改", "Discard"),
        cancelText: tr("继续编辑", "Keep Editing"),
        danger: true,
    });
}

async function selectService(record: VaultServiceRecord) {
    if (isMutating.value) return;
    if (activeDir.value === record.dir) {
        mobileDetailOpen.value = true;
        return;
    }
    if (!(await confirmDiscardIfDirty())) return;
    if (isMutating.value) return;
    loadDraftFromRecord(record);
    mobileDetailOpen.value = true;
}

async function startCreate() {
    if (isMutating.value) return;
    if (isCreating.value) {
        mobileDetailOpen.value = true;
        return;
    }
    if (!(await confirmDiscardIfDirty())) return;
    if (isMutating.value) return;
    enterNewDraft();
}

async function goBackToList() {
    if (isMutating.value) return;
    if (!(await confirmDiscardIfDirty())) return;
    if (isMutating.value) return;
    clearRevealed();
    formError.value = "";
    activeDir.value = null;
    baselineSnapshot.value = "";
    mobileDetailOpen.value = false;
}

async function refreshServices() {
    if (isMutating.value || loading.value) return;
    if (!(await confirmDiscardIfDirty())) return;
    if (isMutating.value) return;
    await loadServices({ selectDir: isCreating.value ? null : activeDir.value });
}

async function loadServices(opts?: { selectDir?: string | null; silent?: boolean }) {
    const seq = ++loadSeq;
    if (!opts?.silent) {
        loading.value = true;
        loadError.value = "";
    }
    try {
        const res = await ctx.api.ext<{ services?: VaultServiceRecord[]; credentialsDir?: string }>("/services", {
            silent: Boolean(opts?.silent),
        });
        if (seq !== loadSeq) return;
        const list = Array.isArray(res?.services) ? res.services : [];
        services.value = list;
        if (typeof res?.credentialsDir === "string") {
            credentialsPath.value = res.credentialsDir;
        }
        loadError.value = "";

        const desired = opts?.selectDir !== undefined ? opts.selectDir : activeDir.value;
        if (desired && desired !== NEW_MODE) {
            const match = list.find((s) => s.dir === desired);
            if (match) {
                loadDraftFromRecord(match);
                return;
            }
        }
        if (desired === NEW_MODE) {
            return;
        }
        if (list.length > 0 && window.matchMedia("(min-width: 768px)").matches) {
            loadDraftFromRecord(list[0]!);
        } else {
            activeDir.value = null;
            baselineSnapshot.value = "";
            mobileDetailOpen.value = false;
        }
    } catch (e: unknown) {
        if (seq !== loadSeq) return;
        loadError.value = e instanceof Error ? e.message : tr("加载凭据列表失败", "Failed to load credentials");
    } finally {
        if (seq === loadSeq) {
            loading.value = false;
        }
    }
}

function onNameInput() {
    if (isCreating.value && !dirManuallyEdited.value) {
        draft.value.dir = slugifyServiceDir(draft.value.name);
    }
}

function onDirInput() {
    dirManuallyEdited.value = true;
}

function onSecretNameInput(row: SecretRowDraft, event: Event) {
    const input = event.target as HTMLInputElement | null;
    const selStart = input?.selectionStart ?? null;
    const selEnd = input?.selectionEnd ?? null;
    const normalized = normalizeSecretNameInput(row.name);
    if (normalized !== row.name) {
        row.name = normalized;
        if (input && selStart !== null && selEnd !== null) {
            queueMicrotask(() => {
                input.setSelectionRange(selStart, selEnd);
            });
        }
    }
    if (!row.customField) {
        row.field = row.name.toLowerCase();
    }
}

function addSecretRow() {
    draft.value.secrets.push(createEmptySecretRow());
}

function removeSecretRow(index: number) {
    const [removed] = draft.value.secrets.splice(index, 1);
    if (removed) delete revealed[removed.uid];
}

function toggleReveal(uid: string) {
    revealed[uid] = !revealed[uid];
}

function addParamRow() {
    draft.value.params.push(createEmptyParamRow());
}

function removeParamRow(index: number) {
    draft.value.params.splice(index, 1);
}

function formatPlaceholder(name: string): string {
    return `{{secret:${name.trim()}}}`;
}

const emptyStateHint = computed(() =>
    tr(
        "在此管理各平台账号的 API Key 与访问令牌。Agent 执行命令时通过 {{secret:名称}} 占位符安全注入，真实值永不进入对话上下文。",
        "Manage API keys and tokens per account. Commands reference {{secret:NAME}} placeholders so real values never enter LLM context.",
    ),
);

const secretsSectionHint = computed(() =>
    tr(
        "命令中使用 {{secret:密钥名}} 引用，保存后立即参与注入与脱敏",
        "Reference via {{secret:NAME}} in commands; takes effect immediately after saving",
    ),
);

async function copyText(key: string, text: string, successMsg: string) {
    if (!text) return;
    const ok = await ctx.ui.writeClipboard(text);
    if (ok) {
        copiedKey.value = key;
        if (copiedTimer) clearTimeout(copiedTimer);
        copiedTimer = setTimeout(() => {
            if (copiedKey.value === key) copiedKey.value = null;
        }, 1600);
        ctx.ui.toast.success(successMsg, 1800);
    } else {
        ctx.ui.toast.error(tr("复制失败", "Copy failed"), 2000);
    }
}

async function saveCurrent() {
    if (saving.value || deleting.value || !hasSelection.value) return;
    formError.value = "";

    const err = validateDraftClient(draft.value, isCreating.value, tr);
    if (err) {
        formError.value = err;
        return;
    }

    saving.value = true;
    try {
        const creating = isCreating.value;
        const payload = draftToPayload(draft.value, creating);
        const res = creating
            ? await ctx.api.ext<{ service: VaultServiceRecord }>("/services", {
                method: "POST",
                body: payload,
                silent: true,
            })
            : await ctx.api.ext<{ service: VaultServiceRecord }>(
                `/services/${encodeURIComponent(activeDir.value!)}`,
                {
                    method: "PUT",
                    body: payload,
                    silent: true,
                },
            );
        const saved = res.service;
        ctx.ui.toast.success(
            creating ? tr("账号已添加并立即生效", "Account created and active") : tr("已保存并立即生效", "Saved and active"),
            2200,
        );
        await loadServices({ selectDir: saved.dir, silent: true });
        mobileDetailOpen.value = true;
    } catch (e: unknown) {
        formError.value = e instanceof Error ? e.message : tr("保存失败", "Save failed");
    } finally {
        saving.value = false;
    }
}

async function deleteCurrent() {
    if (deleting.value || saving.value || !activeDir.value || isCreating.value) return;
    const targetDir = activeDir.value;
    const targetName = draft.value.name.trim() || targetDir;
    const confirmed = await ctx.ui.confirm({
        title: tr("删除凭据账号", "Delete Account"),
        message: tr(
            `确定删除账号「${targetName}」（${targetDir}）及其下全部密钥吗？此操作不可撤销。`,
            `Delete account "${targetName}" (${targetDir}) and all its secrets? This cannot be undone.`,
        ),
        confirmText: tr("删除", "Delete"),
        cancelText: tr("取消", "Cancel"),
        danger: true,
    });
    if (!confirmed) return;

    deleting.value = true;
    formError.value = "";
    try {
        await ctx.api.ext(`/services/${encodeURIComponent(targetDir)}`, {
            method: "DELETE",
            silent: true,
        });
        ctx.ui.toast.success(tr("账号已删除", "Account deleted"), 2000);
        const remaining = services.value.filter((s) => s.dir !== targetDir);
        const nextDir = remaining.length > 0 && window.matchMedia("(min-width: 768px)").matches
            ? remaining[0]!.dir
            : null;
        await loadServices({ selectDir: nextDir, silent: true });
        if (!nextDir) {
            mobileDetailOpen.value = false;
        }
    } catch (e: unknown) {
        formError.value = e instanceof Error ? e.message : tr("删除失败", "Delete failed");
    } finally {
        deleting.value = false;
    }
}

function onKeydown(e: KeyboardEvent) {
    if (e.defaultPrevented || e.altKey) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        if (ctx.ui.hasOpenDialog()) return;
        const isDesktop = window.matchMedia("(min-width: 768px)").matches;
        if (hasSelection.value && (isDesktop || mobileDetailOpen.value)) {
            e.preventDefault();
            void saveCurrent();
        }
    }
}

onMounted(() => {
    window.addEventListener("keydown", onKeydown);
    void loadServices();
});

onBeforeUnmount(() => {
    window.removeEventListener("keydown", onKeydown);
    if (copiedTimer) clearTimeout(copiedTimer);
    unsubEnv();
});
</script>

<template>
    <div class="flex flex-1 min-h-0 w-full overflow-hidden">
        <!-- 左侧：账号列表 + 底部添加按钮 -->
        <aside
            class="flex flex-col min-h-0 border-r border-base-300 bg-base-200/40 shrink-0"
            :class="mobileDetailOpen ? 'hidden md:flex md:w-64 lg:w-72' : 'flex w-full md:w-64 lg:w-72'"
        >
            <div class="px-3 py-2.5 border-b border-base-300/80 flex items-center justify-between gap-2 shrink-0">
                <span class="text-xs font-medium text-base-content/60">
                    {{ tr(`账号列表 (${services.length})`, `Accounts (${services.length})`) }}
                </span>
                <button
                    type="button"
                    class="btn btn-ghost btn-xs btn-square"
                    :title="tr('刷新', 'Refresh')"
                    :disabled="loading || isMutating"
                    @click="refreshServices"
                >
                    <ArrowPathIcon class="w-3.5 h-3.5" :class="{ 'animate-spin': loading }" />
                </button>
            </div>

            <div v-if="services.length >= 5" class="px-2.5 pt-2 shrink-0">
                <input
                    v-model="searchQuery"
                    type="text"
                    class="input input-bordered input-xs w-full"
                    :placeholder="tr('搜索账号或密钥名…', 'Filter accounts or secrets…')"
                />
            </div>

            <div class="flex-1 min-h-0 overflow-y-auto p-2 space-y-1">
                <div v-if="loading && services.length === 0" class="flex justify-center py-8">
                    <span class="loading loading-spinner loading-sm text-primary"></span>
                </div>

                <div v-else-if="loadError" class="alert alert-error text-xs p-2.5">
                    <span>{{ loadError }}</span>
                </div>

                <template v-else>
                    <button
                        v-if="isCreating"
                        type="button"
                        class="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-xl border text-left transition-colors cursor-pointer bg-primary/12 border-primary/40 text-primary"
                    >
                        <span class="w-8 h-8 rounded-lg bg-primary/15 text-primary flex items-center justify-center text-xs font-bold shrink-0">
                            <PlusIcon class="w-4 h-4" />
                        </span>
                        <span class="min-w-0 flex-1">
                            <span class="block text-sm font-semibold truncate">
                                {{ draft.name.trim() || tr("新建账号", "New Account") }}
                            </span>
                            <span class="block text-[11px] font-mono opacity-70 truncate">
                                {{ draft.dir.trim() || tr("未保存草稿", "Unsaved draft") }}
                            </span>
                        </span>
                    </button>

                    <button
                        v-for="svc in filteredServices"
                        :key="svc.dir"
                        type="button"
                        :disabled="isMutating"
                        class="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-xl border text-left transition-colors cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
                        :class="
                            activeDir === svc.dir
                                ? 'bg-primary/12 border-primary/40 text-base-content shadow-xs'
                                : 'border-transparent hover:bg-base-300/60 text-base-content/80'
                        "
                        @click="selectService(svc)"
                    >
                        <span
                            class="w-8 h-8 rounded-lg flex items-center justify-center text-xs font-bold shrink-0"
                            :class="activeDir === svc.dir ? 'bg-primary text-primary-content' : 'bg-base-300 text-base-content/70'"
                        >
                            {{ Array.from(svc.name.trim() || svc.dir)[0]?.toUpperCase() ?? "?" }}
                        </span>
                        <span class="min-w-0 flex-1">
                            <span class="block text-sm font-medium truncate">{{ svc.name }}</span>
                            <span class="block text-[11px] font-mono text-base-content/50 truncate">{{ svc.dir }}/</span>
                        </span>
                        <span
                            class="badge badge-xs shrink-0 gap-0.5 font-mono"
                            :class="activeDir === svc.dir ? 'badge-primary badge-soft' : 'badge-ghost'"
                            :title="tr(`${svc.secrets.length} 个密钥`, `${svc.secrets.length} secret(s)`)"
                        >
                            <KeyIcon class="w-2.5 h-2.5" />
                            {{ svc.secrets.length }}
                        </span>
                    </button>

                    <div
                        v-if="filteredServices.length === 0 && !isCreating"
                        class="text-center py-8 px-3 text-xs text-base-content/50"
                    >
                        {{
                            searchQuery.trim()
                                ? tr("未找到匹配的账号", "No matching accounts")
                                : tr("暂无已配置账号", "No accounts yet")
                        }}
                    </div>
                </template>
            </div>

            <div class="p-3 border-t border-base-300 shrink-0 bg-base-200/60">
                <button
                    type="button"
                    class="btn btn-primary btn-sm w-full gap-1.5"
                    :disabled="isMutating"
                    @click="startCreate"
                >
                    <PlusIcon class="w-4 h-4" />
                    <span>{{ tr("添加账号", "Add Account") }}</span>
                </button>
            </div>
        </aside>

        <!-- 右侧：选中账号的详情与密钥编辑区 -->
        <section
            class="flex-1 min-w-0 min-h-0 flex flex-col bg-base-100"
            :class="mobileDetailOpen ? 'flex' : 'hidden md:flex'"
        >
            <!-- 未选中空态 -->
            <div
                v-if="!hasSelection"
                class="flex-1 flex flex-col items-center justify-center p-6 text-center gap-3 text-base-content/60"
            >
                <div class="w-14 h-14 rounded-2xl bg-base-200 flex items-center justify-center text-primary/80">
                    <KeyIcon class="w-7 h-7" />
                </div>
                <div class="space-y-1 max-w-sm">
                    <p class="font-semibold text-base text-base-content">
                        {{ tr("凭据保险库", "Secret Vault") }}
                    </p>
                    <p class="text-xs leading-relaxed">
                        {{ emptyStateHint }}
                    </p>
                </div>
                <button type="button" class="btn btn-primary btn-sm gap-1.5 mt-1" @click="startCreate">
                    <PlusIcon class="w-4 h-4" />
                    <span>{{ tr("添加账号", "Add Account") }}</span>
                </button>
            </div>

            <!-- 账号与密钥编辑区 -->
            <template v-else>
                <div class="px-4 md:px-5 py-3 border-b border-base-300 flex items-center justify-between gap-3 shrink-0">
                    <div class="flex items-center gap-2 min-w-0">
                        <button
                            type="button"
                            class="btn btn-ghost btn-sm btn-square md:hidden shrink-0"
                            :title="tr('返回列表', 'Back to list')"
                            @click="goBackToList"
                        >
                            <ArrowLeftIcon class="w-4 h-4" />
                        </button>
                        <div class="min-w-0">
                            <div class="flex items-center gap-2">
                                <h4 class="font-bold text-base truncate">
                                    {{
                                        isCreating
                                            ? tr("新建账号", "New Account")
                                            : draft.name.trim() || activeDir
                                    }}
                                </h4>
                                <span v-if="!isCreating" class="badge badge-ghost badge-xs font-mono shrink-0 max-w-28 sm:max-w-44 truncate" :title="`${activeDir}/`">
                                    {{ activeDir }}/
                                </span>
                                <span v-if="isDirty" class="badge badge-warning badge-xs shrink-0">
                                    {{ tr("未保存", "Unsaved") }}
                                </span>
                            </div>
                        </div>
                    </div>

                    <div class="flex items-center gap-1.5 shrink-0">
                        <button
                            v-if="!isCreating"
                            type="button"
                            class="btn btn-ghost btn-sm text-error gap-1"
                            :disabled="deleting || saving"
                            @click="deleteCurrent"
                        >
                            <span v-if="deleting" class="loading loading-spinner loading-xs"></span>
                            <TrashIcon v-else class="w-4 h-4" />
                            <span class="hidden sm:inline">{{ tr("删除", "Delete") }}</span>
                        </button>
                        <button
                            type="button"
                            class="btn btn-primary btn-sm gap-1.5"
                            :disabled="saving || deleting"
                            @click="saveCurrent"
                        >
                            <span v-if="saving" class="loading loading-spinner loading-xs"></span>
                            <CheckIcon v-else class="w-4 h-4" />
                            <span>{{ isCreating ? tr("创建并生效", "Create") : tr("保存", "Save") }}</span>
                        </button>
                    </div>
                </div>

                <div class="flex-1 min-h-0 overflow-y-auto px-4 md:px-5 py-4 space-y-5">
                    <div v-if="formError" class="alert alert-error text-xs py-2.5 px-3">
                        <span>{{ formError }}</span>
                    </div>

                    <!-- 基本信息 -->
                    <div class="space-y-3">
                        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                            <label class="form-control w-full">
                                <div class="label py-1">
                                    <span class="label-text text-xs font-medium">
                                        {{ tr("账号名称", "Account Name") }}
                                        <span class="text-error">*</span>
                                    </span>
                                </div>
                                <input
                                    v-model="draft.name"
                                    type="text"
                                    class="input input-bordered input-sm w-full"
                                    :placeholder="tr('例如 GitHub、Cloudflare', 'e.g. GitHub, Cloudflare')"
                                    @input="onNameInput"
                                />
                            </label>

                            <label class="form-control w-full">
                                <div class="label py-1">
                                    <span class="label-text text-xs font-medium">
                                        {{ tr("目录标识（ID）", "Directory ID") }}
                                        <span v-if="isCreating" class="text-error">*</span>
                                    </span>
                                </div>
                                <input
                                    v-model="draft.dir"
                                    type="text"
                                    class="input input-bordered input-sm w-full font-mono text-xs"
                                    :disabled="!isCreating"
                                    :placeholder="tr('小写字母/数字/-/_，如 github', 'lowercase slug, e.g. github')"
                                    @input="onDirInput"
                                />
                            </label>
                        </div>

                        <label class="form-control w-full">
                            <div class="label py-1">
                                <span class="label-text text-xs font-medium">{{ tr("账号描述", "Description") }}</span>
                            </div>
                            <input
                                v-model="draft.description"
                                type="text"
                                class="input input-bordered input-sm w-full"
                                :placeholder="tr('向 Agent 说明该账号用途（可选）', 'Describe what this account is used for (optional)')"
                            />
                        </label>
                    </div>

                    <!-- 密钥列表 -->
                    <div class="space-y-2.5">
                        <div class="flex items-center justify-between gap-2">
                            <div>
                                <h5 class="text-sm font-semibold flex items-center gap-1.5">
                                    <KeyIcon class="w-4 h-4 text-primary" />
                                    <span>{{ tr(`密钥 (${draft.secrets.length})`, `Secrets (${draft.secrets.length})`) }}</span>
                                </h5>
                                <p class="text-[11px] text-base-content/50">
                                    {{ secretsSectionHint }}
                                </p>
                            </div>
                            <button
                                type="button"
                                class="btn btn-outline btn-xs gap-1 shrink-0"
                                @click="addSecretRow"
                            >
                                <PlusIcon class="w-3.5 h-3.5" />
                                <span>{{ tr("添加密钥", "Add Secret") }}</span>
                            </button>
                        </div>

                        <div
                            v-if="draft.secrets.length === 0"
                            class="rounded-xl border border-dashed border-base-300 p-4 text-center text-xs text-base-content/50"
                        >
                            {{ tr("暂无密钥，点击右上角「添加密钥」新增", 'No secrets yet. Click "Add Secret" to add one.') }}
                        </div>

                        <div v-else class="space-y-2.5">
                            <div
                                v-for="(row, idx) in draft.secrets"
                                :key="row.uid"
                                class="rounded-xl border border-base-300 bg-base-200/35 p-3 space-y-2.5"
                            >
                                <div class="flex items-center gap-2 min-w-0">
                                    <input
                                        v-model="row.name"
                                        type="text"
                                        autocomplete="off"
                                        spellcheck="false"
                                        class="input input-bordered input-sm flex-1 min-w-0 font-mono text-xs uppercase"
                                        :placeholder="tr('密钥名，如 GITHUB_TOKEN', 'SECRET_NAME, e.g. GITHUB_TOKEN')"
                                        @input="onSecretNameInput(row, $event)"
                                    />
                                    <button
                                        v-if="row.name.trim()"
                                        type="button"
                                        class="btn btn-ghost btn-xs font-mono text-[11px] gap-1 shrink-0 max-w-48"
                                        :title="`${tr('复制占位符语法', 'Copy placeholder')}: ${formatPlaceholder(row.name)}`"
                                        @click="
                                            copyText(
                                                `ph:${row.uid}`,
                                                formatPlaceholder(row.name),
                                                tr('已复制占位符', 'Placeholder copied'),
                                            )
                                        "
                                    >
                                        <CheckIcon v-if="copiedKey === `ph:${row.uid}`" class="w-3.5 h-3.5 text-success shrink-0" />
                                        <ClipboardDocumentIcon v-else class="w-3.5 h-3.5 shrink-0" />
                                        <span class="hidden sm:inline truncate">{{ formatPlaceholder(row.name) }}</span>
                                    </button>
                                    <button
                                        type="button"
                                        class="btn btn-ghost btn-xs btn-square text-base-content/50 hover:text-error shrink-0"
                                        :title="tr('移除该密钥', 'Remove secret')"
                                        @click="removeSecretRow(idx)"
                                    >
                                        <TrashIcon class="w-4 h-4" />
                                    </button>
                                </div>

                                <div class="flex items-center gap-1.5">
                                    <input
                                        v-model="row.value"
                                        :type="revealed[row.uid] ? 'text' : 'password'"
                                        autocomplete="new-password"
                                        spellcheck="false"
                                        class="input input-bordered input-sm flex-1 font-mono text-xs"
                                        :placeholder="tr('输入密钥值', 'Enter secret value')"
                                    />
                                    <button
                                        type="button"
                                        class="btn btn-ghost btn-sm btn-square shrink-0"
                                        :title="revealed[row.uid] ? tr('隐藏明文', 'Hide value') : tr('显示明文', 'Show value')"
                                        @click="toggleReveal(row.uid)"
                                    >
                                        <EyeSlashIcon v-if="revealed[row.uid]" class="w-4 h-4" />
                                        <EyeIcon v-else class="w-4 h-4" />
                                    </button>
                                    <button
                                        type="button"
                                        class="btn btn-ghost btn-sm btn-square shrink-0"
                                        :disabled="!row.value.trim()"
                                        :title="tr('复制密钥值', 'Copy value')"
                                        @click="
                                            copyText(
                                                `val:${row.uid}`,
                                                row.value.trim(),
                                                tr('已复制密钥值', 'Secret value copied'),
                                            )
                                        "
                                    >
                                        <CheckIcon v-if="copiedKey === `val:${row.uid}`" class="w-4 h-4 text-success" />
                                        <ClipboardDocumentIcon v-else class="w-4 h-4" />
                                    </button>
                                </div>

                                <input
                                    v-model="row.description"
                                    type="text"
                                    class="input input-bordered input-xs w-full"
                                    :placeholder="tr('用途说明（注入给 Agent 参考，可选）', 'Usage description for the agent (optional)')"
                                />
                            </div>
                        </div>
                    </div>

                    <!-- 公开参数 -->
                    <div class="space-y-2.5 pt-1 border-t border-base-300/70">
                        <div class="flex items-center justify-between gap-2 pt-2">
                            <div>
                                <h5 class="text-sm font-semibold">
                                    {{ tr(`公开参数 (${draft.params.length})`, `Public Params (${draft.params.length})`) }}
                                </h5>
                                <p class="text-[11px] text-base-content/50">
                                    {{
                                        tr(
                                            "非敏感元信息（如用户名、组织名、区域），不脱敏，直接写入 manifest.json",
                                            "Non-sensitive metadata (username, org, region); not redacted, stored in manifest.json",
                                        )
                                    }}
                                </p>
                            </div>
                            <button
                                type="button"
                                class="btn btn-outline btn-xs gap-1 shrink-0"
                                @click="addParamRow"
                            >
                                <PlusIcon class="w-3.5 h-3.5" />
                                <span>{{ tr("添加参数", "Add Param") }}</span>
                            </button>
                        </div>

                        <div v-if="draft.params.length > 0" class="space-y-2">
                            <div
                                v-for="(param, idx) in draft.params"
                                :key="param.uid"
                                class="rounded-xl border border-base-300 bg-base-200/25 p-2.5 space-y-2"
                            >
                                <div class="flex flex-col sm:flex-row sm:items-center gap-2">
                                    <div class="flex items-center gap-2 flex-1 min-w-0">
                                        <input
                                            v-model="param.name"
                                            type="text"
                                            class="input input-bordered input-xs flex-1 min-w-0 font-mono"
                                            :placeholder="tr('参数名，如 GITHUB_USERNAME', 'Param name, e.g. GITHUB_USERNAME')"
                                        />
                                        <button
                                            type="button"
                                            class="btn btn-ghost btn-xs btn-square text-base-content/50 hover:text-error shrink-0 sm:hidden"
                                            :title="tr('移除参数', 'Remove param')"
                                            @click="removeParamRow(idx)"
                                        >
                                            <TrashIcon class="w-3.5 h-3.5" />
                                        </button>
                                    </div>
                                    <input
                                        v-model="param.value"
                                        type="text"
                                        class="input input-bordered input-xs flex-1 min-w-0 font-mono"
                                        :placeholder="tr('参数值', 'Param value')"
                                    />
                                    <button
                                        type="button"
                                        class="btn btn-ghost btn-xs btn-square text-base-content/50 hover:text-error shrink-0 hidden sm:inline-flex"
                                        :title="tr('移除参数', 'Remove param')"
                                        @click="removeParamRow(idx)"
                                    >
                                        <TrashIcon class="w-3.5 h-3.5" />
                                    </button>
                                </div>
                                <input
                                    v-model="param.description"
                                    type="text"
                                    class="input input-bordered input-xs w-full"
                                    :placeholder="tr('参数说明（可选）', 'Description (optional)')"
                                />
                            </div>
                        </div>
                    </div>

                    <div v-if="credentialsPath" class="pt-2 text-[11px] font-mono text-base-content/40 break-all">
                        {{ tr("存储目录：", "Storage: ") }}{{ credentialsPath }}
                    </div>
                </div>
            </template>
        </section>
    </div>
</template>
