/**
 * 实时语音通话状态与 Deepgram 连接。状态放 ctx.shared（useExtensionStore），
 * 切会话卸载按钮/状态条视图时连接不断。
 */
import { ref } from "vue";
import { useExtensionStore, type ExtensionHostContext } from "@seedagent/sdk/ui";

export type VoiceState = "idle" | "connecting" | "listening" | "speaking" | "processing";

const IDLE_DISCONNECT_MS = 60_000;
const OUTPUT_SAMPLE_RATE = 24_000;

const PROMPT = [
    "你是语音通话前台，用中文和用户聊天，回复简短口语化，一两句话。",
    "凡是需要查信息、读文件、跑命令、改东西、做任何实际工作的事，一律调用 delegate_to_seedagent 函数，把用户的要求原样传过去，不要自己编答案。",
    "纯闲聊、打招呼、简单常识可以直接回答。",
    "函数返回的结果就是最终答复，用口语转述给用户，不要提函数名。",
].join("\n");

interface VoiceConfig {
    apiKey: string;
    voice: string;
    language: string;
    listenModel: string;
}

export function useVoiceStore(ctx: ExtensionHostContext) {
    return useExtensionStore(ctx, "voice-call", () => createVoiceStore(ctx));
}

function createVoiceStore(ctx: ExtensionHostContext) {
    const state = ref<VoiceState>("idle");
    const lastLine = ref("");
    let ws: WebSocket | null = null;
    let mic: MediaStream | null = null;
    let audioCtx: AudioContext | null = null;
    let micNode: ScriptProcessorNode | null = null;
    let playAt = 0;
    let sources: AudioBufferSourceNode[] = [];
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let sessionId = "";
    let generation = 0;
    let pendingSpeak = "";
    let pendingRefused = false;
    let awaitingSpeak = false;
    const cancelledCalls = new Set<string>();

    ctx.events.on<{ text: string; sessionId?: string }>("ext.voice_speak", (data) => {
        // delegate 超时后的补播：只念当前通话会话的，防串会话
        if (data?.text && data.sessionId === sessionId) injectSpeak(data.text);
    });

    // pendingSpeak 只在 ConversationText 确认念了（或 stop）时清；重发只在被拒过时
    function injectSpeak(text: string) {
        if (ws?.readyState !== WebSocket.OPEN) return;
        pendingSpeak = text;
        pendingRefused = false;
        ws.send(JSON.stringify({ type: "InjectAgentMessage", message: text, behavior: "queue" }));
    }

    function resendPending() {
        if (pendingSpeak && pendingRefused) injectSpeak(pendingSpeak);
    }

    let idleRenewals = 0;
    function touch() {
        const busy = state.value === "processing" || awaitingSpeak;
        if (!busy) idleRenewals = 0;
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
            // processing/等补播续命最多 10 次，防 delegate 卡死时连接无限挂着烧钱
            if ((state.value === "processing" || awaitingSpeak) && idleRenewals < 10) { idleRenewals++; touch(); return; }
            void stop();
        }, IDLE_DISCONNECT_MS);
    }

    function stopPlayback() {
        for (const s of sources) {
            try { s.stop(); } catch { /* 已停 */ }
        }
        sources = [];
        playAt = 0;
    }

    function playPcm(buf: ArrayBuffer) {
        if (!audioCtx) return;
        const pcm = new Int16Array(buf);
        const audio = audioCtx.createBuffer(1, pcm.length, OUTPUT_SAMPLE_RATE);
        const ch = audio.getChannelData(0);
        for (let i = 0; i < pcm.length; i++) ch[i] = pcm[i] / 32768;
        const src = audioCtx.createBufferSource();
        src.buffer = audio;
        src.connect(audioCtx.destination);
        const now = audioCtx.currentTime;
        playAt = Math.max(playAt, now);
        src.start(playAt);
        playAt += audio.duration;
        sources.push(src);
        src.onended = () => { sources = sources.filter((s) => s !== src); };
    }

    async function handleFunctionCall(msg: {
        functions?: Array<{ id: string; name: string; arguments: string; thought_signature?: string }>;
    }) {
        const gen = generation;
        const current = () => gen === generation;
        for (const fn of msg.functions ?? []) {
            if (!current()) return;
            state.value = "processing";
            let content: string;
            try {
                const args = JSON.parse(fn.arguments || "{}") as { task?: string };
                const res = await ctx.api.ext<{ text: string; pending?: boolean }>("/delegate", {
                    method: "POST",
                    body: { sessionId, task: args.task ?? "" },
                    silent: true,
                });
                content = res.text;
                if (res.pending) awaitingSpeak = true;
            } catch (e) {
                content = `处理失败：${e instanceof Error ? e.message : String(e)}`;
            }
            if (!current()) return;
            if (cancelledCalls.delete(fn.id)) { state.value = "listening"; touch(); continue; }
            ws?.send(JSON.stringify({
                type: "FunctionCallResponse",
                id: fn.id,
                name: fn.name,
                content,
                ...(fn.thought_signature ? { thought_signature: fn.thought_signature } : {}),
            }));
            state.value = "listening";
            touch();
        }
    }

    async function start() {
        if (state.value !== "idle") return;
        sessionId = ctx.session.key ?? "";
        if (!sessionId) {
            ctx.ui.toast.error("先打开一个会话再开始语音通话");
            return;
        }
        state.value = "connecting";
        touch();
        const gen = ++generation;
        try {
            const cfg = await ctx.api.ext<VoiceConfig>("/config", { silent: true });
            if (gen !== generation) return;
            const stream = await navigator.mediaDevices.getUserMedia({
                audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
            });
            if (gen !== generation) { stream.getTracks().forEach((t) => t.stop()); return; }
            mic = stream;
            audioCtx = new AudioContext();
            ws = new WebSocket("wss://agent.deepgram.com/v1/agent/converse", ["token", cfg.apiKey]);
            ws.binaryType = "arraybuffer";
            ws.onmessage = (ev) => onMessage(ev, cfg);
            ws.onclose = () => void stop();
            ws.onerror = () => ctx.ui.toast.error("语音连接出错");
        } catch (e) {
            ctx.ui.toast.error(e instanceof Error ? e.message : String(e));
            await stop();
        }
    }

    function onMessage(ev: MessageEvent, cfg: VoiceConfig) {
        if (ev.data instanceof ArrayBuffer) {
            touch();
            playPcm(ev.data);
            return;
        }
        const msg = JSON.parse(ev.data as string) as { type: string; [k: string]: unknown };
        touch();
        switch (msg.type) {
            case "Welcome":
                ws?.send(JSON.stringify(buildSettings(cfg)));
                break;
            case "SettingsApplied":
                state.value = "listening";
                startMic();
                break;
            case "UserStartedSpeaking":
                stopPlayback();
                state.value = "listening";
                break;
            case "AgentStartedSpeaking":
                state.value = "speaking";
                break;
            case "AgentAudioDone":
                if (state.value === "speaking") state.value = "listening";
                resendPending();
                break;
            case "InjectionRefused":
                // 补播被拒（多半用户正在说话）：标记后等用户说完再重发
                pendingRefused = true;
                break;
            case "ConversationText":
                lastLine.value = `${msg.role === "user" ? "你" : "它"}：${msg.content as string}`;
                if (msg.role === "assistant" && pendingSpeak && msg.content === pendingSpeak) {
                    pendingSpeak = "";
                    pendingRefused = false;
                    awaitingSpeak = false;
                }
                if (msg.role === "user") resendPending();
                break;
            case "FunctionCallCancelled":
                for (const fn of (msg.functions as Array<{ id: string }> | undefined) ?? []) cancelledCalls.add(fn.id);
                break;
            case "Warning":
                ctx.ui.toast.warning(`语音提醒：${(msg.description as string) ?? msg.code ?? ""}`);
                break;
            case "FunctionCallRequest":
                void handleFunctionCall(msg as never);
                break;
            case "Error":
                ctx.ui.toast.error(`语音出错：${(msg.description as string) ?? msg.code}`);
                void stop();
                break;
        }
    }

    function buildSettings(cfg: VoiceConfig) {
        const flux = cfg.listenModel.startsWith("flux");
        return {
            type: "Settings",
            experimental: true,
            audio: {
                input: { encoding: "linear16", sample_rate: 16000 },
                output: { encoding: "linear16", sample_rate: OUTPUT_SAMPLE_RATE, container: "none" },
            },
            agent: {
                listen: {
                    provider: flux
                        ? { type: "deepgram", version: "v2", model: cfg.listenModel, ...(cfg.listenModel === "flux-general-multi" ? { language_hints: [cfg.language] } : {}) }
                        : { type: "deepgram", version: "v1", model: cfg.listenModel, language: cfg.language.split("-")[0], smart_format: true },
                },
                think: {
                    provider: { type: "open_ai", model: "gpt-4o-mini", temperature: 0.5 },
                    prompt: PROMPT,
                    functions: [{
                        name: "delegate_to_seedagent",
                        description: "把需要查信息或实际干活的任务交给后台 agent 执行，返回结果文本",
                        parameters: {
                            type: "object",
                            properties: { task: { type: "string", description: "用户的完整要求" } },
                            required: ["task"],
                        },
                        defer_until_eot: true,
                    }],
                },
                speak: { provider: { type: "deepgram", version: cfg.voice.startsWith("flux-") ? "v2" : "v1", model: cfg.voice } },
                greeting: "你好，我在听。",
            },
        };
    }

    function startMic() {
        if (!audioCtx || !mic || micNode) return;
        void audioCtx.resume();
        const source = audioCtx.createMediaStreamSource(mic);
        micNode = audioCtx.createScriptProcessor(4096, 1, 1);
        const inputRate = audioCtx.sampleRate;
        let lastMicTouch = 0;
        micNode.onaudioprocess = (ev) => {
            if (ws?.readyState !== WebSocket.OPEN) return;
            const input = ev.inputBuffer.getChannelData(0);
            const ratio = inputRate / 16000;
            const out = new Int16Array(Math.floor(input.length / ratio));
            let peak = 0;
            for (let i = 0; i < out.length; i++) {
                const v = input[Math.floor(i * ratio)];
                peak = Math.max(peak, Math.abs(v));
                out[i] = Math.max(-32768, Math.min(32767, v * 32768));
            }
            // 用户在说话就续命（节流 5 秒），防长句被闲置断开
            const now = Date.now();
            if (peak > 0.03 && now - lastMicTouch > 5000) { lastMicTouch = now; touch(); }
            ws.send(out.buffer);
        };
        source.connect(micNode);
        const mute = audioCtx.createGain();
        mute.gain.value = 0;
        micNode.connect(mute);
        mute.connect(audioCtx.destination);
    }

    async function stop() {
        generation++;
        pendingSpeak = "";
        pendingRefused = false;
        awaitingSpeak = false;
        cancelledCalls.clear();
        sessionId = "";
        clearTimeout(idleTimer);
        stopPlayback();
        micNode?.disconnect();
        micNode = null;
        mic?.getTracks().forEach((t) => t.stop());
        mic = null;
        if (ws) {
            ws.onclose = null;
            ws.close();
            ws = null;
        }
        await audioCtx?.close().catch(() => undefined);
        audioCtx = null;
        state.value = "idle";
        lastLine.value = "";
    }

    return { state, lastLine, start, stop };
}
