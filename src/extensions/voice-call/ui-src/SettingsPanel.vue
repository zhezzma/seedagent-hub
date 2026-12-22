<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from "vue";
import {
    EyeIcon,
    EyeSlashIcon,
    MicrophoneIcon,
    SpeakerWaveIcon,
    StopIcon,
} from "@heroicons/vue/24/outline";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import ExtensionSettingsShell from "../../../shared/ui/ExtensionSettingsShell.vue";
import { VoiceAudioIO } from "./audio-io";

interface PresetOption {
    value: string;
    labelZh: string;
    labelEn: string;
}

interface AsrProviderMeta {
    id: string;
    labelZh: string;
    labelEn: string;
    endpoints: string[];
    models: PresetOption[];
}

interface TtsProviderMeta {
    id: string;
    labelZh: string;
    labelEn: string;
    endpoints: string[];
    voices: PresetOption[];
}

interface AsrEngineForm {
    engine: string;
    apiKey: string;
    endpoint: string;
    model: string;
    language: string;
}

interface TtsEngineForm {
    engine: string;
    apiKey: string;
    endpoint: string;
    model: string;
    voice: string;
}

type VoiceDisplayMode = "capsule" | "fullscreen";

interface SettingsPayload {
    asrEngine: string;
    ttsEngine: string;
    asrConfigs: Record<string, AsrEngineForm>;
    ttsConfigs: Record<string, TtsEngineForm>;
    defaultDisplayMode: VoiceDisplayMode;
    autoInterrupt: boolean;
    voiceCommandHangup: boolean;
    aiToolHangup: boolean;
    voicePrompt: boolean;
    voicePromptText: string;
    defaultVoicePrompt: string;
    idleTimeoutSec: number;
    maxSpeakChars: number;
    providers: {
        asr: AsrProviderMeta[];
        tts: TtsProviderMeta[];
    };
}

type SettingsTab = "asr" | "tts";
type AsrTestState = "idle" | "connecting" | "recording" | "stopping";
type TtsTestState = "idle" | "synthesizing" | "playing";

const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

const activeTab = ref<SettingsTab>("asr");
const loading = ref(true);
const saving = ref(false);
const error = ref("");
const statusMessage = ref("");
const statusKind = ref<"info" | "success" | "error" | "warning">("info");

const showAsrKey = ref(false);
const showTtsKey = ref(false);

const asrEngine = ref("deepgram");
const ttsEngine = ref("deepgram");
const asrConfigs = ref<Record<string, AsrEngineForm>>({});
const ttsConfigs = ref<Record<string, TtsEngineForm>>({});
const asrProviders = ref<AsrProviderMeta[]>([]);
const ttsProviders = ref<TtsProviderMeta[]>([]);

const defaultDisplayMode = ref<VoiceDisplayMode>("capsule");
const autoInterrupt = ref(true);
const voiceCommandHangup = ref(true);
const aiToolHangup = ref(true);
const voicePrompt = ref(true);
const voicePromptText = ref("");
const defaultVoicePrompt = ref("");
const idleTimeoutSec = ref<number | string>(180);
const maxSpeakChars = ref<number | string>(800);
const savedSnapshot = ref("");

// ---------- ASR 真实录音识别测试状态 ----------
const asrTestState = ref<AsrTestState>("idle");
const asrTestResult = ref("");
const asrTestError = ref("");
let asrTestToken = 0;
let asrTestWs: WebSocket | null = null;
let asrTestAudio: VoiceAudioIO | null = null;
let asrStopFallbackTimer: ReturnType<typeof setTimeout> | null = null;
let asrCommittedTurns: string[] = [];
let asrLiveInterim = "";

// ---------- TTS 真实语音合成试听状态 ----------
const ttsTestState = ref<TtsTestState>("idle");
const ttsTestText = ref("");
const ttsTestTextTouched = ref(false);
const ttsTestError = ref("");
let ttsTestToken = 0;
let ttsPreviewAudio: HTMLAudioElement | null = null;
let ttsPreviewObjectUrl: string | null = null;

const activeAsrMeta = computed(
    () => asrProviders.value.find((p) => p.id === asrEngine.value) ?? asrProviders.value[0],
);
const activeTtsMeta = computed(
    () => ttsProviders.value.find((p) => p.id === ttsEngine.value) ?? ttsProviders.value[0],
);
const activeAsrForm = computed<AsrEngineForm | undefined>(() => asrConfigs.value[asrEngine.value]);
const activeTtsForm = computed<TtsEngineForm | undefined>(() => ttsConfigs.value[ttsEngine.value]);

const hasCustomAsrModel = computed(() => {
    const model = activeAsrForm.value?.model;
    const models = activeAsrMeta.value?.models ?? [];
    return Boolean(model) && !models.some((m) => m.value === model);
});

const hasCustomTtsVoice = computed(() => {
    const voice = activeTtsForm.value?.voice;
    const voices = activeTtsMeta.value?.voices ?? [];
    return Boolean(voice) && !voices.some((v) => v.value === voice);
});

const asrReady = computed(() => Boolean(activeAsrForm.value?.apiKey.trim()));
const ttsReady = computed(() => Boolean(activeTtsForm.value?.apiKey.trim()));

const normalizeNumInput = (val: number | string, fallback: number): number => {
    if (val === "" || val === null || val === undefined) return fallback;
    const n = Number(val);
    return Number.isFinite(n) ? n : fallback;
};

const getDefaultTtsSampleText = (): string => {
    const voice = (activeTtsForm.value?.voice ?? "").toLowerCase();
    if (voice.endsWith("-en") || voice.startsWith("en-")) {
        return "Hello, this is a voice synthesis preview test for real-time voice calling.";
    }
    return tr(
        "你好，这是一段语音合成试听测试，欢迎使用实时语音通话。",
        "Hello, this is a voice synthesis preview test for real-time voice calling.",
    );
};

const syncDefaultTtsTestText = (): void => {
    if (!ttsTestTextTouched.value) {
        ttsTestText.value = getDefaultTtsSampleText();
    }
};

/** 保留反向代理子路径构建扩展 WS 地址。 */
const buildWsUrl = (wsPath: string, ticket: string): string => {
    const rawBase = ctx.api.getBaseUrl() || window.location.origin;
    const url = new URL(rawBase, window.location.origin);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const basePath = url.pathname.replace(/\/+$/, "");
    const normalizedWsPath = wsPath.startsWith("/") ? wsPath : `/${wsPath}`;
    url.pathname = `${basePath}${normalizedWsPath}`;
    url.search = "";
    url.hash = "";
    url.searchParams.set("ticket", ticket);
    return url.toString();
};

const currentSnapshot = () =>
    JSON.stringify({
        asrEngine: asrEngine.value,
        ttsEngine: ttsEngine.value,
        asrConfigs: asrConfigs.value,
        ttsConfigs: ttsConfigs.value,
        defaultDisplayMode: defaultDisplayMode.value,
        autoInterrupt: autoInterrupt.value,
        voiceCommandHangup: voiceCommandHangup.value,
        aiToolHangup: aiToolHangup.value,
        voicePrompt: voicePrompt.value,
        voicePromptText: voicePromptText.value.trim(),
        idleTimeoutSec: normalizeNumInput(idleTimeoutSec.value, 180),
        maxSpeakChars: normalizeNumInput(maxSpeakChars.value, 800),
    });

const dirty = computed(() => !loading.value && savedSnapshot.value !== "" && currentSnapshot() !== savedSnapshot.value);

function applyPayload(data: SettingsPayload): void {
    asrProviders.value = data.providers?.asr ?? [];
    ttsProviders.value = data.providers?.tts ?? [];
    asrEngine.value = data.asrEngine || asrProviders.value[0]?.id || "deepgram";
    ttsEngine.value = data.ttsEngine || ttsProviders.value[0]?.id || "deepgram";

    const nextAsr: Record<string, AsrEngineForm> = {};
    for (const [id, entry] of Object.entries(data.asrConfigs ?? {})) {
        nextAsr[id] = {
            engine: id,
            apiKey: entry.apiKey ?? "",
            endpoint: entry.endpoint ?? "",
            model: entry.model ?? "",
            language: entry.language ?? "",
        };
    }
    asrConfigs.value = nextAsr;

    const nextTts: Record<string, TtsEngineForm> = {};
    for (const [id, entry] of Object.entries(data.ttsConfigs ?? {})) {
        nextTts[id] = {
            engine: id,
            apiKey: entry.apiKey ?? "",
            endpoint: entry.endpoint ?? "",
            model: entry.model ?? "",
            voice: entry.voice ?? "",
        };
    }
    ttsConfigs.value = nextTts;

    defaultDisplayMode.value = data.defaultDisplayMode === "fullscreen" ? "fullscreen" : "capsule";
    autoInterrupt.value = data.autoInterrupt ?? true;
    voiceCommandHangup.value = data.voiceCommandHangup ?? true;
    aiToolHangup.value = data.aiToolHangup ?? true;
    voicePrompt.value = data.voicePrompt ?? true;
    defaultVoicePrompt.value = data.defaultVoicePrompt ?? "";
    voicePromptText.value = data.voicePromptText ?? defaultVoicePrompt.value;
    idleTimeoutSec.value = data.idleTimeoutSec ?? 180;
    maxSpeakChars.value = data.maxSpeakChars ?? 800;
    syncDefaultTtsTestText();
    savedSnapshot.value = currentSnapshot();
}

function resetVoicePromptToDefault(): void {
    if (defaultVoicePrompt.value) {
        voicePromptText.value = defaultVoicePrompt.value;
    }
}

function cleanupAsrTestResources(): void {
    if (asrStopFallbackTimer) {
        clearTimeout(asrStopFallbackTimer);
        asrStopFallbackTimer = null;
    }
    if (asrTestAudio) {
        asrTestAudio.dispose();
        asrTestAudio = null;
    }
    if (asrTestWs) {
        const ws = asrTestWs;
        asrTestWs = null;
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        try {
            if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
                ws.close(1000, "ASR test cancelled");
            }
        } catch {
            // ignore
        }
    }
}

function cancelAsrTest(): void {
    asrTestToken++;
    cleanupAsrTestResources();
    asrTestState.value = "idle";
}

function stopTtsPreview(): void {
    ttsTestToken++;
    if (ttsPreviewAudio) {
        ttsPreviewAudio.onended = null;
        ttsPreviewAudio.onerror = null;
        try {
            ttsPreviewAudio.pause();
            ttsPreviewAudio.src = "";
        } catch {
            // ignore
        }
        ttsPreviewAudio = null;
    }
    if (ttsPreviewObjectUrl) {
        URL.revokeObjectURL(ttsPreviewObjectUrl);
        ttsPreviewObjectUrl = null;
    }
    ttsTestState.value = "idle";
}

function switchTab(tab: SettingsTab): void {
    if (activeTab.value === tab) return;
    cancelAsrTest();
    stopTtsPreview();
    activeTab.value = tab;
}

function onAsrEngineChange(): void {
    cancelAsrTest();
    asrTestError.value = "";
    asrTestResult.value = "";
}

function onTtsEngineChange(): void {
    stopTtsPreview();
    ttsTestError.value = "";
    syncDefaultTtsTestText();
}

function onTtsVoiceChange(): void {
    stopTtsPreview();
    ttsTestError.value = "";
    syncDefaultTtsTestText();
}

function renderAsrTranscript(): void {
    const parts = asrLiveInterim
        ? [...asrCommittedTurns, asrLiveInterim]
        : asrCommittedTurns;
    asrTestResult.value = parts.join(" ").trim();
}

async function toggleAsrTest(): Promise<void> {
    if (asrTestState.value === "recording") {
        // 停止采集，通知服务端 ForceEndTurn 收尾最后一句，并加 4s 前端兜底防半开连接卡死
        asrTestState.value = "stopping";
        if (asrTestAudio) {
            asrTestAudio.dispose();
            asrTestAudio = null;
        }
        try {
            if (asrTestWs && asrTestWs.readyState === WebSocket.OPEN) {
                const stopToken = asrTestToken;
                asrTestWs.send(JSON.stringify({ type: "stop" }));
                asrStopFallbackTimer = setTimeout(() => {
                    if (stopToken !== asrTestToken) return;
                    const empty = !asrTestResult.value.trim();
                    cancelAsrTest();
                    if (empty && !asrTestError.value) {
                        asrTestError.value = tr(
                            "未检测到有效语音，请靠近麦克风说话后重试",
                            "No speech detected. Please speak into the microphone and try again.",
                        );
                    }
                }, 4_000);
            } else {
                cancelAsrTest();
            }
        } catch {
            cancelAsrTest();
        }
        return;
    }

    if (asrTestState.value !== "idle") {
        cancelAsrTest();
        return;
    }

    const form = activeAsrForm.value;
    if (!form) return;
    stopTtsPreview();
    asrTestError.value = "";
    asrTestResult.value = "";
    asrCommittedTurns = [];
    asrLiveInterim = "";

    const token = ++asrTestToken;
    asrTestState.value = "connecting";

    let wsReady = false;
    let receivedError = false;

    const audio = new VoiceAudioIO({
        onMicFrame: (pcm16k) => {
            if (token !== asrTestToken || !wsReady) return;
            if (asrTestWs && asrTestWs.readyState === WebSocket.OPEN && asrTestState.value === "recording") {
                asrTestWs.send(pcm16k);
            }
        },
        onMicLevel: () => {},
        onAiLevel: () => {},
    });
    asrTestAudio = audio;

    try {
        // 先解锁音频并完成麦克风授权，再申请 15s 一次性票据，避免用户在权限弹窗停留导致票据过期
        audio.unlockAudio();
        await audio.startCapture();
        if (token !== asrTestToken) return;

        const ticketRes = await ctx.api.ext<{ ticket: string; wsPath: string }>("/test/asr/ticket", {
            method: "POST",
            body: { engine: asrEngine.value, config: form },
            silent: true,
        });
        if (token !== asrTestToken) return;

        const ws = new WebSocket(buildWsUrl(ticketRes.wsPath, ticketRes.ticket));
        ws.binaryType = "arraybuffer";
        asrTestWs = ws;

        ws.onmessage = (ev) => {
            if (token !== asrTestToken || typeof ev.data !== "string") return;
            let msg: Record<string, unknown>;
            try {
                msg = JSON.parse(ev.data) as Record<string, unknown>;
            } catch {
                return;
            }
            const type = typeof msg.type === "string" ? msg.type : "";
            if (type === "ready") {
                wsReady = true;
                if (asrTestState.value === "connecting") {
                    asrTestState.value = "recording";
                }
            } else if (type === "transcript") {
                const text = typeof msg.text === "string" ? msg.text.trim() : "";
                if (!text) return;
                if (msg.final === true) {
                    asrCommittedTurns.push(text);
                    asrLiveInterim = "";
                } else {
                    asrLiveInterim = text;
                }
                renderAsrTranscript();
            } else if (type === "error") {
                receivedError = true;
                asrTestError.value = typeof msg.message === "string"
                    ? msg.message
                    : tr("ASR 识别测试失败", "ASR test failed");
                cancelAsrTest();
            } else if (type === "done") {
                renderAsrTranscript();
                const empty = !asrTestResult.value.trim();
                cancelAsrTest();
                if (empty && !receivedError) {
                    asrTestError.value = tr(
                        "未检测到有效语音，请靠近麦克风说话后重试",
                        "No speech detected. Please speak into the microphone and try again.",
                    );
                }
            }
        };

        ws.onerror = () => {
            if (token !== asrTestToken) return;
            receivedError = true;
            asrTestError.value = tr("ASR 测试连接失败", "Failed to connect ASR test stream");
            cancelAsrTest();
        };

        ws.onclose = (ev) => {
            if (token !== asrTestToken) return;
            cleanupAsrTestResources();
            asrTestState.value = "idle";
            if (!receivedError && ev.code !== 1000) {
                asrTestError.value = ev.reason || tr("ASR 测试连接已断开", "ASR test connection closed");
            } else if (!receivedError && !asrTestResult.value.trim()) {
                asrTestError.value = tr(
                    "未检测到有效语音，请靠近麦克风说话后重试",
                    "No speech detected. Please speak into the microphone and try again.",
                );
            }
        };
    } catch (err) {
        if (token !== asrTestToken) return;
        asrTestError.value = err instanceof Error ? err.message : String(err);
        cancelAsrTest();
    }
}

function decodeBase64ToBlob(base64: string, mimeType: string): Blob {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    return new Blob([bytes], { type: mimeType });
}

async function toggleTtsTest(): Promise<void> {
    if (ttsTestState.value !== "idle") {
        stopTtsPreview();
        return;
    }

    const form = activeTtsForm.value;
    if (!form) return;
    cancelAsrTest();
    ttsTestError.value = "";

    const sample = ttsTestText.value.trim() || getDefaultTtsSampleText();
    if (!ttsTestText.value.trim()) {
        ttsTestText.value = sample;
    }

    const token = ++ttsTestToken;
    ttsTestState.value = "synthesizing";
    // 在用户点击同步调用栈内预创建 Audio 实例，减少移动端手势策略拦截
    const audio = new Audio();
    ttsPreviewAudio = audio;

    try {
        const res = await ctx.api.ext<{ audioBase64: string; mimeType: string; latencyMs: number }>("/test/tts", {
            method: "POST",
            body: { engine: ttsEngine.value, config: form, text: sample },
            silent: true,
        });
        if (token !== ttsTestToken) return;

        const blob = decodeBase64ToBlob(res.audioBase64, res.mimeType || "audio/wav");
        const url = URL.createObjectURL(blob);
        ttsPreviewObjectUrl = url;

        audio.src = url;
        ttsTestState.value = "playing";

        audio.onended = () => {
            if (token === ttsTestToken) stopTtsPreview();
        };
        audio.onerror = () => {
            if (token === ttsTestToken) {
                ttsTestError.value = tr("试听音频播放失败", "Failed to play preview audio");
                stopTtsPreview();
            }
        };
        await audio.play();
    } catch (err) {
        if (token !== ttsTestToken) return;
        ttsTestError.value = err instanceof Error ? err.message : String(err);
        stopTtsPreview();
    }
}

async function loadSettings(): Promise<void> {
    loading.value = true;
    error.value = "";
    statusMessage.value = "";
    try {
        const data = await ctx.api.ext<SettingsPayload>("/settings", { silent: true });
        applyPayload(data);
    } catch (err) {
        error.value = err instanceof Error ? err.message : String(err);
    } finally {
        loading.value = false;
    }
}

async function saveSettings(): Promise<void> {
    if (saving.value) return;
    cancelAsrTest();
    stopTtsPreview();
    saving.value = true;
    statusMessage.value = "";
    try {
        const data = await ctx.api.ext<SettingsPayload>("/settings", {
            method: "PUT",
            body: {
                asrEngine: asrEngine.value,
                ttsEngine: ttsEngine.value,
                asrConfigs: asrConfigs.value,
                ttsConfigs: ttsConfigs.value,
                defaultDisplayMode: defaultDisplayMode.value,
                autoInterrupt: autoInterrupt.value,
                voiceCommandHangup: voiceCommandHangup.value,
                aiToolHangup: aiToolHangup.value,
                voicePrompt: voicePrompt.value,
                voicePromptText: voicePromptText.value,
                idleTimeoutSec: normalizeNumInput(idleTimeoutSec.value, 180),
                maxSpeakChars: normalizeNumInput(maxSpeakChars.value, 800),
            },
            silent: true,
        });
        applyPayload(data);
        statusKind.value = "success";
        statusMessage.value = tr("配置已保存", "Settings saved");
    } catch (err) {
        statusKind.value = "error";
        statusMessage.value = err instanceof Error ? err.message : String(err);
    } finally {
        saving.value = false;
    }
}

onMounted(() => {
    void loadSettings();
});

onUnmounted(() => {
    cancelAsrTest();
    stopTtsPreview();
});
</script>

<template>
    <ExtensionSettingsShell
        :loading="loading"
        :error="error"
        :dirty="dirty"
        :saving="saving"
        :status-message="statusMessage"
        :status-kind="statusKind"
        @retry="loadSettings"
        @save="saveSettings"
    >
        <!-- 1. 通话行为（置顶） -->
        <div class="rounded-box border border-base-300 bg-base-200/40 p-4 flex flex-col gap-3">
            <div class="text-xs font-medium text-base-content/65">
                {{ tr("通话行为", "Call Behavior") }}
            </div>

            <div class="flex items-center justify-between gap-4">
                <div class="flex flex-col">
                    <span class="text-xs font-medium text-base-content/85">
                        {{ tr("默认打开形态", "Default Call View") }}
                    </span>
                    <span class="text-[11px] text-base-content/55">
                        {{ tr("点击顶部电话按钮接通后，默认以侧边胶囊还是全屏声波球展示", "Choose capsule or fullscreen orb when starting a call from the top phone button") }}
                    </span>
                </div>
                <select
                    v-model="defaultDisplayMode"
                    class="select select-bordered select-sm w-36 shrink-0"
                    :disabled="saving"
                >
                    <option value="capsule">{{ tr("侧边胶囊", "Side Capsule") }}</option>
                    <option value="fullscreen">{{ tr("全屏声波球", "Fullscreen Orb") }}</option>
                </select>
            </div>

            <label class="flex items-center justify-between gap-4 cursor-pointer">
                <div class="flex flex-col">
                    <span class="text-xs font-medium text-base-content/85">
                        {{ tr("开口自动打断（Barge-in）", "Auto Interrupt (Barge-in)") }}
                    </span>
                    <span class="text-[11px] text-base-content/55">
                        {{ tr("AI 播报时直接开口即自动停播；仅说「闭嘴 / 停 / 别说了」会静默停播不回嘴", "Stop AI speech on barge-in; pure stop commands like 'stop' or 'shut up' stay silent") }}
                    </span>
                </div>
                <input
                    v-model="autoInterrupt"
                    type="checkbox"
                    class="toggle toggle-sm toggle-primary shrink-0"
                    :disabled="saving"
                />
            </label>

            <label class="flex items-center justify-between gap-4 cursor-pointer">
                <div class="flex flex-col">
                    <span class="text-xs font-medium text-base-content/85">
                        {{ tr("口令快捷挂断", "Voice Command Hangup") }}
                    </span>
                    <span class="text-[11px] text-base-content/55">
                        {{ tr("整句说出「挂断 / 结束通话 / 关闭语音」时由服务端零延迟直接挂断，不经 AI", "Hang up immediately on exact voice commands like 'hang up' or 'end call' without LLM round-trip") }}
                    </span>
                </div>
                <input
                    v-model="voiceCommandHangup"
                    type="checkbox"
                    class="toggle toggle-sm toggle-primary shrink-0"
                    :disabled="saving"
                />
            </label>

            <label class="flex items-center justify-between gap-4 cursor-pointer">
                <div class="flex flex-col">
                    <span class="text-xs font-medium text-base-content/85">
                        {{ tr("AI 语义挂断（end_voice_call 工具）", "AI Semantic Hangup (Tool)") }}
                    </span>
                    <span class="text-[11px] text-base-content/55">
                        {{ tr("自然告别语由 AI 理解并调用挂断工具，待告别语音播报结束后自动挂断", "Let the Agent call end_voice_call on natural goodbyes and hang up after farewell playback") }}
                    </span>
                </div>
                <input
                    v-model="aiToolHangup"
                    type="checkbox"
                    class="toggle toggle-sm toggle-primary shrink-0"
                    :disabled="saving"
                />
            </label>

            <div class="flex flex-col gap-2">
                <label class="flex items-center justify-between gap-4 cursor-pointer">
                    <div class="flex flex-col">
                        <span class="text-xs font-medium text-base-content/85">
                            {{ tr("语音模式临时提示词", "Voice Mode Prompt Injection") }}
                        </span>
                        <span class="text-[11px] text-base-content/55">
                            {{ tr("仅在通话期间于请求前临时注入，不落盘、不污染对话历史", "Injected transiently before LLM requests during calls without polluting chat history") }}
                        </span>
                    </div>
                    <input
                        v-model="voicePrompt"
                        type="checkbox"
                        class="toggle toggle-sm toggle-primary shrink-0"
                        :disabled="saving"
                    />
                </label>

                <div v-if="voicePrompt" class="flex flex-col gap-1.5 pl-0.5">
                    <div class="flex items-center justify-between gap-2">
                        <span class="text-[11px] text-base-content/60">
                            {{ tr("注入内容（自定义）", "Prompt Content") }}
                        </span>
                        <button
                            v-if="defaultVoicePrompt && voicePromptText.trim() !== defaultVoicePrompt.trim()"
                            type="button"
                            class="btn btn-ghost btn-xs text-[11px] h-6 min-h-6 px-2"
                            :disabled="saving"
                            @click="resetVoicePromptToDefault"
                        >
                            {{ tr("恢复默认", "Reset Default") }}
                        </button>
                    </div>
                    <textarea
                        v-model="voicePromptText"
                        rows="3"
                        maxlength="2000"
                        class="textarea textarea-bordered textarea-sm w-full text-xs leading-relaxed"
                        :placeholder="tr('输入通话期间注入给 AI 的临时指引...', 'Enter transient voice-mode instructions...')"
                        :disabled="saving"
                    />
                </div>
            </div>

            <div class="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
                <label class="flex flex-col gap-1.5">
                    <span class="text-xs font-medium text-base-content/85">
                        {{ tr("静默自动挂断（秒，0 表示不限）", "Idle Auto-Hangup (sec, 0 = off)") }}
                    </span>
                    <input
                        v-model="idleTimeoutSec"
                        type="number"
                        min="0"
                        max="3600"
                        class="input input-bordered input-sm w-full"
                        :disabled="saving"
                    />
                </label>

                <label class="flex flex-col gap-1.5">
                    <span class="text-xs font-medium text-base-content/85">
                        {{ tr("单轮朗读上限（字符）", "Max Spoken Chars / Turn") }}
                    </span>
                    <input
                        v-model="maxSpeakChars"
                        type="number"
                        min="100"
                        max="4000"
                        class="input input-bordered input-sm w-full"
                        :disabled="saving"
                    />
                </label>
            </div>
        </div>

        <!-- 2. 模型选择（ASR / TTS 双 Tab） -->
        <div class="flex flex-col gap-3">
            <div role="tablist" class="tabs tabs-box tabs-sm w-fit">
                <button
                    type="button"
                    role="tab"
                    class="tab gap-1.5"
                    :class="{ 'tab-active': activeTab === 'asr' }"
                    @click="switchTab('asr')"
                >
                    <MicrophoneIcon class="h-3.5 w-3.5" />
                    <span>{{ tr("语音识别 (ASR)", "Speech Recognition (ASR)") }}</span>
                    <span
                        class="h-1.5 w-1.5 rounded-full"
                        :class="asrReady ? 'bg-success' : 'bg-warning'"
                        :title="asrReady ? tr('已配置密钥', 'Key configured') : tr('未配置密钥', 'Key missing')"
                    />
                </button>
                <button
                    type="button"
                    role="tab"
                    class="tab gap-1.5"
                    :class="{ 'tab-active': activeTab === 'tts' }"
                    @click="switchTab('tts')"
                >
                    <SpeakerWaveIcon class="h-3.5 w-3.5" />
                    <span>{{ tr("语音合成 (TTS)", "Speech Synthesis (TTS)") }}</span>
                    <span
                        class="h-1.5 w-1.5 rounded-full"
                        :class="ttsReady ? 'bg-success' : 'bg-warning'"
                        :title="ttsReady ? tr('已配置密钥', 'Key configured') : tr('未配置密钥', 'Key missing')"
                    />
                </button>
            </div>

            <!-- Tab 1: ASR 语音识别 -->
            <div
                v-if="activeTab === 'asr' && activeAsrForm && activeAsrMeta"
                class="rounded-box border border-base-300 bg-base-200/40 p-4 flex flex-col gap-3.5"
            >
                <label class="flex flex-col gap-1.5">
                    <span class="text-xs font-medium text-base-content/85">
                        {{ tr("识别引擎", "ASR Engine") }}
                    </span>
                    <select
                        v-model="asrEngine"
                        class="select select-bordered select-sm w-full"
                        :disabled="saving"
                        @change="onAsrEngineChange"
                    >
                        <option v-for="p in asrProviders" :key="p.id" :value="p.id">
                            {{ tr(p.labelZh, p.labelEn) }}
                        </option>
                    </select>
                </label>

                <label class="flex flex-col gap-1.5">
                    <span class="text-xs font-medium text-base-content/85">
                        {{ tr("API Key（ASR 专用）", "API Key (ASR)") }}
                    </span>
                    <div class="relative">
                        <input
                            v-model="activeAsrForm.apiKey"
                            :type="showAsrKey ? 'text' : 'password'"
                            autocomplete="off"
                            spellcheck="false"
                            :placeholder="tr(`填写 ${activeAsrMeta.labelZh} 的 API Key`, `Enter API Key for ${activeAsrMeta.labelEn}`)"
                            class="input input-bordered input-sm w-full pr-9"
                            :disabled="saving"
                        />
                        <button
                            type="button"
                            class="btn btn-ghost btn-xs btn-square absolute right-1 top-1/2 -translate-y-1/2 text-base-content/60 hover:text-base-content"
                            :aria-label="showAsrKey ? tr('隐藏密钥', 'Hide key') : tr('显示密钥', 'Show key')"
                            @click="showAsrKey = !showAsrKey"
                        >
                            <EyeSlashIcon v-if="showAsrKey" class="h-3.5 w-3.5" />
                            <EyeIcon v-else class="h-3.5 w-3.5" />
                        </button>
                    </div>
                </label>

                <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
                    <label class="flex flex-col gap-1.5">
                        <span class="text-xs font-medium text-base-content/85">
                            {{ tr("识别模型", "Recognition Model") }}
                        </span>
                        <select
                            v-model="activeAsrForm.model"
                            class="select select-bordered select-sm w-full"
                            :disabled="saving"
                            @change="cancelAsrTest()"
                        >
                            <option v-if="hasCustomAsrModel" :value="activeAsrForm.model">
                                {{ activeAsrForm.model }}（{{ tr("自定义", "Custom") }}）
                            </option>
                            <option v-for="m in activeAsrMeta.models" :key="m.value" :value="m.value">
                                {{ tr(m.labelZh, m.labelEn) }}
                            </option>
                        </select>
                    </label>

                    <label class="flex flex-col gap-1.5">
                        <span class="text-xs font-medium text-base-content/85">
                            {{ tr("语言提示", "Language Hints") }}
                        </span>
                        <input
                            v-model="activeAsrForm.language"
                            type="text"
                            placeholder="zh-CN,en"
                            class="input input-bordered input-sm w-full"
                            :disabled="saving"
                        />
                    </label>
                </div>

                <label class="flex flex-col gap-1.5">
                    <span class="text-xs font-medium text-base-content/85">
                        {{ tr("服务节点", "API Endpoint") }}
                    </span>
                    <select
                        v-model="activeAsrForm.endpoint"
                        class="select select-bordered select-sm w-full"
                        :disabled="saving"
                        @change="cancelAsrTest()"
                    >
                        <option v-for="ep in activeAsrMeta.endpoints" :key="ep" :value="ep">{{ ep }}</option>
                    </select>
                </label>

                <!-- 参照客户端：独立语音识别测试区块 -->
                <div class="divider text-xs text-base-content/50 my-0.5">
                    {{ tr("语音识别测试", "ASR Test") }}
                </div>
                <div class="flex flex-col gap-1.5">
                    <div class="flex items-center gap-2">
                        <input
                            :value="asrTestResult"
                            type="text"
                            readonly
                            class="input input-bordered input-sm flex-1 min-w-0 bg-base-100/80"
                            :placeholder="asrTestState === 'recording'
                                ? tr('正在聆听，请对着麦克风说话…', 'Listening, please speak into the mic...')
                                : tr('点击右侧按钮说话，实时查看识别结果', 'Click test and speak to see live transcript')"
                        />
                        <button
                            type="button"
                            class="btn btn-sm gap-1.5 shrink-0"
                            :class="asrTestState === 'recording'
                                ? 'btn-success'
                                : asrTestState === 'connecting' || asrTestState === 'stopping'
                                    ? 'btn-outline'
                                    : 'btn-primary btn-outline'"
                            :disabled="saving || asrTestState === 'stopping'"
                            @click="toggleAsrTest"
                        >
                            <span
                                v-if="asrTestState === 'connecting' || asrTestState === 'stopping'"
                                class="loading loading-spinner loading-xs"
                            />
                            <StopIcon v-else-if="asrTestState === 'recording'" class="h-3.5 w-3.5" />
                            <MicrophoneIcon v-else class="h-3.5 w-3.5" />
                            <span>
                                {{
                                    asrTestState === 'recording'
                                        ? tr("停止", "Stop")
                                        : asrTestState === 'connecting'
                                            ? tr("连接中", "Connecting")
                                            : asrTestState === 'stopping'
                                                ? tr("识别中", "Finalizing")
                                                : tr("开始测试", "Start Test")
                                }}
                            </span>
                        </button>
                    </div>
                    <p v-if="asrTestError" class="text-xs text-error break-all">
                        {{ asrTestError }}
                    </p>
                </div>
            </div>

            <!-- Tab 2: TTS 语音合成 -->
            <div
                v-if="activeTab === 'tts' && activeTtsForm && activeTtsMeta"
                class="rounded-box border border-base-300 bg-base-200/40 p-4 flex flex-col gap-3.5"
            >
                <label class="flex flex-col gap-1.5">
                    <span class="text-xs font-medium text-base-content/85">
                        {{ tr("合成引擎", "TTS Engine") }}
                    </span>
                    <select
                        v-model="ttsEngine"
                        class="select select-bordered select-sm w-full"
                        :disabled="saving"
                        @change="onTtsEngineChange"
                    >
                        <option v-for="p in ttsProviders" :key="p.id" :value="p.id">
                            {{ tr(p.labelZh, p.labelEn) }}
                        </option>
                    </select>
                </label>

                <label class="flex flex-col gap-1.5">
                    <span class="text-xs font-medium text-base-content/85">
                        {{ tr("API Key（TTS 专用）", "API Key (TTS)") }}
                    </span>
                    <div class="relative">
                        <input
                            v-model="activeTtsForm.apiKey"
                            :type="showTtsKey ? 'text' : 'password'"
                            autocomplete="off"
                            spellcheck="false"
                            :placeholder="tr(`填写 ${activeTtsMeta.labelZh} 的 API Key`, `Enter API Key for ${activeTtsMeta.labelEn}`)"
                            class="input input-bordered input-sm w-full pr-9"
                            :disabled="saving"
                        />
                        <button
                            type="button"
                            class="btn btn-ghost btn-xs btn-square absolute right-1 top-1/2 -translate-y-1/2 text-base-content/60 hover:text-base-content"
                            :aria-label="showTtsKey ? tr('隐藏密钥', 'Hide key') : tr('显示密钥', 'Show key')"
                            @click="showTtsKey = !showTtsKey"
                        >
                            <EyeSlashIcon v-if="showTtsKey" class="h-3.5 w-3.5" />
                            <EyeIcon v-else class="h-3.5 w-3.5" />
                        </button>
                    </div>
                </label>

                <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
                    <label class="flex flex-col gap-1.5">
                        <span class="text-xs font-medium text-base-content/85">
                            {{ tr("朗读音色", "Voice") }}
                        </span>
                        <select
                            v-model="activeTtsForm.voice"
                            class="select select-bordered select-sm w-full"
                            :disabled="saving"
                            @change="onTtsVoiceChange"
                        >
                            <option v-if="hasCustomTtsVoice" :value="activeTtsForm.voice">
                                {{ activeTtsForm.voice }}（{{ tr("自定义", "Custom") }}）
                            </option>
                            <option v-for="v in activeTtsMeta.voices" :key="v.value" :value="v.value">
                                {{ tr(v.labelZh, v.labelEn) }}
                            </option>
                        </select>
                    </label>

                    <label class="flex flex-col gap-1.5">
                        <span class="text-xs font-medium text-base-content/85">
                            {{ tr("服务节点", "API Endpoint") }}
                        </span>
                        <select
                            v-model="activeTtsForm.endpoint"
                            class="select select-bordered select-sm w-full"
                            :disabled="saving"
                            @change="stopTtsPreview()"
                        >
                            <option v-for="ep in activeTtsMeta.endpoints" :key="ep" :value="ep">{{ ep }}</option>
                        </select>
                    </label>
                </div>

                <!-- 参照客户端：独立语音合成试听区块 -->
                <div class="divider text-xs text-base-content/50 my-0.5">
                    {{ tr("语音合成测试", "TTS Test") }}
                </div>
                <div class="flex flex-col gap-1.5">
                    <div class="flex items-center gap-2">
                        <input
                            v-model="ttsTestText"
                            type="text"
                            maxlength="300"
                            class="input input-bordered input-sm flex-1 min-w-0"
                            :placeholder="tr('输入一段要试听的文本', 'Enter text to preview speech')"
                            :disabled="saving"
                            @input="ttsTestTextTouched = true"
                        />
                        <button
                            type="button"
                            class="btn btn-sm gap-1.5 shrink-0"
                            :class="ttsTestState === 'playing'
                                ? 'btn-error btn-outline'
                                : ttsTestState === 'synthesizing'
                                    ? 'btn-outline'
                                    : 'btn-primary btn-outline'"
                            :disabled="saving"
                            @click="toggleTtsTest"
                        >
                            <span
                                v-if="ttsTestState === 'synthesizing'"
                                class="loading loading-spinner loading-xs"
                            />
                            <StopIcon v-else-if="ttsTestState === 'playing'" class="h-3.5 w-3.5" />
                            <SpeakerWaveIcon v-else class="h-3.5 w-3.5" />
                            <span>
                                {{
                                    ttsTestState === 'playing'
                                        ? tr("停止", "Stop")
                                        : ttsTestState === 'synthesizing'
                                            ? tr("合成中", "Synthesizing")
                                            : tr("试听", "Preview")
                                }}
                            </span>
                        </button>
                    </div>
                    <p v-if="ttsTestError" class="text-xs text-error break-all">
                        {{ ttsTestError }}
                    </p>
                </div>
            </div>
        </div>
    </ExtensionSettingsShell>
</template>
