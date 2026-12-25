<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import { ExclamationTriangleIcon, SparklesIcon, XMarkIcon } from "@heroicons/vue/24/outline";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import { ASSET_DOCUMENT_PATH_RE, KV_KEY_RE, isSpaceAssetPath } from "../types";
import {
    assembleSpaceHtml,
    askAiWithSpace,
    readHostThemeVars,
    SPACES_CHANGED_EVENT,
    toSpaceEnv,
    type SpaceDetail,
    type SpacesChangedPayload,
} from "./spaces-shared";

const props = defineProps<{
    appId: string;
    reloadNonce?: number;
    routeActive?: boolean;
}>();

const emit = defineEmits<{
    loaded: [detail: SpaceDetail];
    deleted: [appId: string];
}>();

const ctx = useHostContext();
const t = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

const iframeRef = ref<HTMLIFrameElement | null>(null);
const frameKey = ref(0);
const loading = ref(false);
const loadError = ref("");
const runtimeError = ref("");
const detail = ref<SpaceDetail | null>(null);
const assembledHtml = ref("");
const boundAppId = ref("");
const activeInstanceId = ref("");

let loadSeq = 0;
let metaSeq = 0;
let instanceSeq = 0;
let lastExternalOpen = -Infinity;

function makeInstanceId(appId: string): string {
    return `${appId}:${++instanceSeq}:${Math.random().toString(36).slice(2, 10)}`;
}

async function loadApp(targetId: string) {
    const seq = ++loadSeq;
    const metaAtStart = ++metaSeq;
    // 切换或重载瞬间立刻作废旧实例令牌，阻断旧 iframe 在飞 RPC 写回新 iframe
    activeInstanceId.value = "";
    boundAppId.value = "";
    loadError.value = "";
    runtimeError.value = "";
    if (!targetId) {
        detail.value = null;
        assembledHtml.value = "";
        loading.value = false;
        return;
    }
    loading.value = true;
    try {
        const res = await ctx.api.ext<SpaceDetail>(`/apps/${encodeURIComponent(targetId)}`, { silent: true });
        if (seq !== loadSeq) return;
        const nextInstanceId = makeInstanceId(res.manifest.id);
        detail.value = res;
        boundAppId.value = res.manifest.id;
        activeInstanceId.value = nextInstanceId;
        frameKey.value += 1;
        assembledHtml.value = assembleSpaceHtml(res.html, {
            appId: res.manifest.id,
            instanceId: nextInstanceId,
            env: toSpaceEnv(ctx.env.get()),
            themeVars: readHostThemeVars(),
        });
        emit("loaded", res);
    } catch (err: any) {
        if (seq !== loadSeq) return;
        detail.value = null;
        assembledHtml.value = "";
        loadError.value = err?.message || String(err);
    } finally {
        if (seq === loadSeq) {
            loading.value = false;
            if (boundAppId.value === targetId && metaSeq !== metaAtStart) void refreshMetaOnly(targetId);
        }
    }
}

async function refreshMetaOnly(targetId: string) {
    const lSeq = loadSeq;
    const mSeq = ++metaSeq;
    // 当前加载完成后会补刷本次加载期间收到的元信息更新。
    if (loading.value) return;
    try {
        const res = await ctx.api.ext<SpaceDetail>(`/apps/${encodeURIComponent(targetId)}`, { silent: true });
        if (lSeq !== loadSeq || mSeq !== metaSeq || boundAppId.value !== res.manifest.id) return;
        detail.value = res;
        emit("loaded", res);
    } catch {
        // ignore transient metadata refresh errors
    }
}

function encodeKvKey(raw: unknown): string {
    if (typeof raw !== "string" || !KV_KEY_RE.test(raw)) throw new Error("Invalid KV key");
    return encodeURIComponent(raw);
}

async function handleRpc(targetAppId: string, method: string, params: Record<string, any>): Promise<unknown> {
    const base = `/apps/${encodeURIComponent(targetAppId)}`;
    const assetUrl = (path: unknown) => {
        if (!isSpaceAssetPath(path)) throw new Error("Invalid asset path");
        return base + "/" + path;
    };
    const documentId = (path: unknown) => {
        const match = typeof path === "string" && ASSET_DOCUMENT_PATH_RE.exec(path);
        if (!match || match[0] !== path) throw new Error("Invalid document path");
        return match[1];
    };
    const documentUrl = (path: unknown) => base + "/assets/documents/" + documentId(path) + "/document.md";
    switch (method) {
        case "files.list": {
            const res = await ctx.api.ext<{ files: unknown[] }>(base + "/assets", { silent: true });
            return res.files;
        }
        case "files.upload": {
            if (!(params.file instanceof Blob) || params.file.size === 0 || params.file.size > 10 * 1024 * 1024) throw new Error("Invalid image or image exceeds 10 MiB");
            const uploadPath = params.documentPath === undefined
                ? base + "/assets/images"
                : base + "/assets/documents/" + documentId(params.documentPath) + "/images";
            const response = await ctx.api.fetch("/api/extensions/spaces" + uploadPath, {
                method: "POST",
                body: params.file,
                headers: { "Content-Type": "application/octet-stream" },
            });
            const result = await response.json() as { payload?: { file: unknown }; error?: string };
            if (!response.ok || !result.payload?.file) throw new Error(result.error || "Image upload failed");
            return result.payload.file;
        }
        case "files.read": {
            const response = await ctx.api.fetch("/api/extensions/spaces" + assetUrl(params.path));
            if (!response.ok) throw new Error("File read failed: " + response.status);
            return await response.blob();
        }
        case "files.createText": {
            const res = await ctx.api.ext<{ file: unknown }>(base + "/assets/documents", { method: "POST", body: { content: params.content }, silent: true });
            return res.file;
        }
        case "files.readText": {
            const res = await ctx.api.ext<{ file: unknown }>(documentUrl(params.path) + "/text", { silent: true });
            return res.file;
        }
        case "files.writeText": {
            const res = await ctx.api.ext<{ file: unknown }>(documentUrl(params.path) + "/text", {
                method: "PUT", body: { content: params.content, expectedVersion: params.expectedVersion }, silent: true,
            });
            return res.file;
        }
        case "files.remove": {
            await ctx.api.ext(assetUrl(params.path), { method: "DELETE", silent: true });
            return true;
        }
        case "db.list": {
            const col = encodeURIComponent(String(params.collection ?? ""));
            const qs = new URLSearchParams();
            const opts = params.opts ?? {};
            if (opts.where && typeof opts.where === "object") qs.set("where", JSON.stringify(opts.where));
            if (typeof opts.q === "string" && opts.q) qs.set("q", opts.q);
            if (typeof opts.sort === "string" && opts.sort) qs.set("sort", opts.sort);
            if (typeof opts.limit === "number") qs.set("limit", String(opts.limit));
            if (typeof opts.offset === "number") qs.set("offset", String(opts.offset));
            if (Array.isArray(opts.fields)) qs.set("fields", JSON.stringify(opts.fields));
            const suffix = qs.toString() ? `?${qs.toString()}` : "";
            const res = await ctx.api.ext<{ records: unknown[] }>(`${base}/db/${col}${suffix}`, { silent: true });
            return res.records;
        }
        case "db.get": {
            const col = encodeURIComponent(String(params.collection ?? ""));
            const recId = encodeURIComponent(String(params.id ?? ""));
            try {
                const res = await ctx.api.ext<{ record: unknown }>(`${base}/db/${col}/${recId}`, { silent: true });
                return res.record;
            } catch (err: any) {
                if (err?.code === 404) return null;
                throw err;
            }
        }
        case "db.create": {
            const col = encodeURIComponent(String(params.collection ?? ""));
            const res = await ctx.api.ext<{ record: unknown }>(`${base}/db/${col}`, {
                method: "POST",
                body: params.data ?? {},
                silent: true,
            });
            return res.record;
        }
        case "db.update": {
            const col = encodeURIComponent(String(params.collection ?? ""));
            const recId = encodeURIComponent(String(params.id ?? ""));
            const expected = typeof params.opts?.expectedUpdatedAt === "string" ? "?expectedUpdatedAt=" + encodeURIComponent(params.opts.expectedUpdatedAt) : "";
            const res = await ctx.api.ext<{ record: unknown }>(`${base}/db/${col}/${recId}${expected}`, {
                method: "PATCH",
                body: params.patch ?? {},
                silent: true,
            });
            return res.record;
        }
        case "db.remove": {
            const col = encodeURIComponent(String(params.collection ?? ""));
            const recId = encodeURIComponent(String(params.id ?? ""));
            await ctx.api.ext(`${base}/db/${col}/${recId}`, { method: "DELETE", silent: true });
            return true;
        }
        case "db.batch": {
            return await ctx.api.ext(`${base}/db/batch`, {
                method: "POST",
                body: { ops: params.ops ?? [] },
                silent: true,
            });
        }
        case "kv.get": {
            const key = encodeKvKey(params.key);
            const res = await ctx.api.ext<{ value: unknown }>(`${base}/kv/${key}`, { silent: true });
            return res.value ?? null;
        }
        case "kv.set": {
            const key = encodeKvKey(params.key);
            await ctx.api.ext(`${base}/kv/${key}`, {
                method: "PUT",
                body: { value: params.value },
                silent: true,
            });
            return true;
        }
        case "kv.remove": {
            const key = encodeKvKey(params.key);
            await ctx.api.ext(`${base}/kv/${key}`, { method: "DELETE", silent: true });
            return true;
        }
        case "ui.toast": {
            const msg = String(params.message ?? "");
            const type = params.type;
            if (type === "success") ctx.ui.toast.success(msg);
            else if (type === "warning") ctx.ui.toast.warning(msg);
            else if (type === "error") ctx.ui.toast.error(msg);
            else ctx.ui.toast.info(msg);
            return true;
        }
        case "ui.confirm": {
            return await ctx.ui.confirm({
                title: params.opts?.title,
                message: String(params.message ?? ""),
                danger: Boolean(params.opts?.danger),
            });
        }
        case "ui.openExternalLink": {
            // Never grant the opaque frame native IPC or popup permission. A
            // foreground user action is required even for a forged bridge call.
            if (!navigator.userActivation?.isActive || typeof params.url !== "string") return false;
            let url: URL;
            try { url = new URL(params.url.trim()); } catch { return false; }
            if (url.protocol !== "https:" && url.protocol !== "http:") return false;
            // A real transient activation can survive asynchronous messages;
            // prevent a frame from opening many native windows in a single burst.
            const now = performance.now();
            if (now - lastExternalOpen < 500) return false;
            lastExternalOpen = now;
            ctx.ui.openExternalLink(url.href);
            return true;
        }
        case "ui.copy": {
            return await ctx.ui.writeClipboard(String(params.text ?? ""));
        }
        case "ui.renderMarkdown": {
            if (typeof params.content !== "string") throw new Error("Markdown must be a string");
            return await ctx.ui.renderMarkdown(params.content);
        }
        case "ui.getMarkdownEditorAssets": {
            return await ctx.ui.getMarkdownEditorAssets();
        }
        case "ui.askAI": {
            const prompt = typeof params.prompt === "string" ? params.prompt.trim() : "";
            if (!prompt) return false;
            askAiWithSpace(ctx, prompt, targetAppId);
            return true;
        }
        default:
            throw new Error(`Unsupported SeedApp method: ${method}`);
    }
}

function onWindowMessage(ev: MessageEvent) {
    const win = iframeRef.value?.contentWindow;
    const reqInstanceId = activeInstanceId.value;
    const reqAppId = boundAppId.value;
    if (!win || !reqInstanceId || !reqAppId || ev.source !== win) return;
    const msg = ev.data;
    if (!msg || typeof msg !== "object" || msg.instanceId !== reqInstanceId) return;

    if (msg.__seedAppError) {
        runtimeError.value = String(msg.message || "Runtime error").split("\n")[0];
        return;
    }

    if (msg.__seedAppReq && typeof msg.id === "number" && typeof msg.method === "string") {
        const sourceWin = win;
        const reqId = msg.id;
        // A retained page may keep its own data current, but cannot interrupt
        // the foreground with dialogs, navigation, clipboard or notifications.
        const hiddenUi = props.routeActive === false && msg.method.startsWith("ui.")
            && msg.method !== "ui.renderMarkdown" && msg.method !== "ui.getMarkdownEditorAssets";
        void (hiddenUi ? Promise.resolve(false) : handleRpc(reqAppId, msg.method, msg.params ?? {}))
            .then((result) => {
                if (activeInstanceId.value !== reqInstanceId || iframeRef.value?.contentWindow !== sourceWin) return;
                sourceWin.postMessage(
                    { __seedAppRes: true, instanceId: reqInstanceId, id: reqId, ok: true, result },
                    "*",
                );
            })
            .catch((err: any) => {
                if (activeInstanceId.value !== reqInstanceId || iframeRef.value?.contentWindow !== sourceWin) return;
                sourceWin.postMessage(
                    {
                        __seedAppRes: true,
                        instanceId: reqInstanceId,
                        id: reqId,
                        ok: false,
                        error: err?.message || String(err),
                    },
                    "*",
                );
            });
    }
}

function askAiToFix() {
    const name = detail.value?.manifest.name ?? props.appId;
    askAiWithSpace(
        ctx,
        t(
            `修复空间「${name}」(id: ${props.appId}) 的运行报错：${runtimeError.value}`,
            `Fix runtime error in space "${name}" (id: ${props.appId}): ${runtimeError.value}`,
        ),
    );
}

let unsubEnv: (() => void) | null = null;
let unsubEvents: (() => void) | null = null;

onMounted(() => {
    window.addEventListener("message", onWindowMessage);
    unsubEnv = ctx.env.onChange((nextEnv) => {
        const inst = activeInstanceId.value;
        if (!inst) return;
        setTimeout(() => {
            if (activeInstanceId.value !== inst) return;
            iframeRef.value?.contentWindow?.postMessage(
                {
                    __seedAppEvent: "env",
                    instanceId: inst,
                    env: toSpaceEnv(nextEnv),
                    themeVars: readHostThemeVars(),
                },
                "*",
            );
        }, 30);
    });
    unsubEvents = ctx.events.on<SpacesChangedPayload>(
        SPACES_CHANGED_EVENT,
        (ev) => {
            if (!ev || ev.appId !== props.appId) return;
            if (ev.kind === "data_changed") {
                const inst = activeInstanceId.value;
                if (!inst) return;
                iframeRef.value?.contentWindow?.postMessage(
                    { __seedAppEvent: "data", instanceId: inst, event: ev },
                    "*",
                );
            } else if (ev.kind === "ui_updated" || ev.kind === "app_created") {
                void loadApp(props.appId);
            } else if (ev.kind === "app_updated") {
                void refreshMetaOnly(props.appId);
            } else if (ev.kind === "app_deleted") {
                loadSeq += 1;
                loading.value = false;
                activeInstanceId.value = "";
                boundAppId.value = "";
                detail.value = null;
                assembledHtml.value = "";
                loadError.value = t("该空间已被删除", "This space has been deleted");
                emit("deleted", props.appId);
            }
        },
        { replay: false },
    );
});

onBeforeUnmount(() => {
    loadSeq += 1;
    activeInstanceId.value = "";
    boundAppId.value = "";
    window.removeEventListener("message", onWindowMessage);
    unsubEnv?.();
    unsubEvents?.();
});

watch(
    () => [props.appId, props.reloadNonce],
    ([nextId]) => {
        void loadApp(String(nextId ?? ""));
    },
    { immediate: true },
);
</script>

<template>
    <div class="relative flex-1 min-h-0 flex flex-col w-full h-full bg-base-100">
        <!-- 运行期错误轻量横幅 -->
        <div
            v-if="runtimeError"
            class="shrink-0 flex items-center gap-2 px-3 py-1.5 bg-error/10 border-b border-error/25 text-xs text-error"
        >
            <ExclamationTriangleIcon class="w-4 h-4 shrink-0" />
            <span class="truncate flex-1" :title="runtimeError">{{ runtimeError }}</span>
            <button
                type="button"
                class="btn btn-ghost btn-xs btn-circle text-base-content shrink-0"
                :title="t('让 AI 修复', 'Fix with AI')"
                :aria-label="t('让 AI 修复', 'Fix with AI')"
                @click="askAiToFix"
            >
                <SparklesIcon class="w-3.5 h-3.5" aria-hidden="true" />
            </button>
            <button
                type="button"
                class="btn btn-ghost btn-xs btn-circle shrink-0"
                @click="runtimeError = ''"
            >
                <XMarkIcon class="w-3.5 h-3.5" />
            </button>
        </div>

        <div v-if="loading" class="flex-1 flex items-center justify-center">
            <span class="loading loading-spinner loading-md text-primary"></span>
        </div>

        <div
            v-else-if="loadError"
            class="flex-1 flex flex-col items-center justify-center gap-3 p-6 text-center"
        >
            <p class="text-sm text-base-content/70">{{ loadError }}</p>
            <button type="button" class="btn btn-sm btn-primary" @click="loadApp(appId)">
                {{ t("重试", "Retry") }}
            </button>
        </div>

        <iframe
            v-else-if="assembledHtml"
            :key="frameKey"
            ref="iframeRef"
            :srcdoc="assembledHtml"
            sandbox="allow-scripts allow-forms allow-downloads"
            class="flex-1 w-full h-full border-0 bg-base-100"
            :title="detail?.manifest.name || appId"
        />
    </div>
</template>
