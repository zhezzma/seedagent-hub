/**
 * call-store.ts — 跨视图共享的实时语音通话状态机（经 `useExtensionStore` 绑定扩展作用域）。
 *
 * 协调：
 * - CallHeaderButton（顶栏通话入口）与全局 CallOverlay（贴边悬浮竖胶囊 / 全屏沉浸声波球）
 * - 一次性 ticket 申请 + 服务端 WS 全双工音视频流
 * - 与宿主聊天录音 / TTS 的互斥（`ctx.ui.takeAudioControl`）
 * - 移动端屏幕常亮（best-effort WakeLock）与按住静音键/空格临时插话（Push-to-Talk）
 */
import { computed, ref, type ComputedRef, type Ref } from "vue";
import { pickLocaleText, useExtensionStore, type ExtensionHostContext } from "@seedagent/sdk/ui";
import { VoiceAudioIO } from "./audio-io";

export type UiCallState =
    | "idle"
    | "connecting"
    | "listening"
    | "user_speaking"
    | "thinking"
    | "tool_running"
    | "speaking";

export interface SubtitleState {
    role: "user" | "assistant" | "";
    text: string;
}

export interface VoiceCallStore {
    state: Ref<UiCallState>;
    activeSessionId: Ref<string>;
    activeAgentName: Ref<string>;
    activeAgentAvatar: Ref<string>;
    activeAgentEmoji: Ref<string>;
    toolName: Ref<string>;
    muted: Ref<boolean>;
    pttActive: Ref<boolean>;
    fullscreen: Ref<boolean>;
    aiPlaying: Ref<boolean>;
    micLevel: Ref<number>;
    aiLevel: Ref<number>;
    subtitle: Ref<SubtitleState>;
    elapsedSec: Ref<number>;
    errorMessage: Ref<string>;
    isActive: ComputedRef<boolean>;
    startCall(sessionId: string): Promise<void>;
    hangup(silent?: boolean): void;
    toggleMute(): void;
    beginPushToTalk(): void;
    endPushToTalk(): void;
    interrupt(): void;
    setFullscreen(full: boolean): void;
    jumpToCallSession(): void;
    dispose(): void;
}

interface WakeLockSentinelLike {
    release?: () => Promise<void>;
}

export function getVoiceCallStore(ctx: ExtensionHostContext): VoiceCallStore {
    return useExtensionStore<VoiceCallStore>(ctx, "voice-call-store", () => {
        const state = ref<UiCallState>("idle");
        const activeSessionId = ref("");
        const activeAgentName = ref("");
        const activeAgentAvatar = ref("");
        const activeAgentEmoji = ref("");
        const toolName = ref("");
        const muted = ref(false);
        const pttActive = ref(false);
        const fullscreen = ref(false);
        const aiPlaying = ref(false);
        const micLevel = ref(0);
        const aiLevel = ref(0);
        const subtitle = ref<SubtitleState>({ role: "", text: "" });
        const elapsedSec = ref(0);
        const errorMessage = ref("");

        const isActive = computed(() => state.value !== "idle");

        let ws: WebSocket | null = null;
        let audio: VoiceAudioIO | null = null;
        let releaseAudioCtrl: (() => void) | null = null;
        let wakeLock: WakeLockSentinelLike | null = null;
        let visibilityHandler: (() => void) | null = null;
        let elapsedTimer: ReturnType<typeof setInterval> | null = null;
        let callStartedAt = 0;
        let callToken = 0;
        let lastDisplayMode: "capsule" | "fullscreen" = "capsule";
        let userToggledDisplay = false;

        const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

        const clearTimersAndWakeLock = () => {
            if (elapsedTimer) {
                clearInterval(elapsedTimer);
                elapsedTimer = null;
            }
            callStartedAt = 0;
            if (visibilityHandler && typeof document !== "undefined") {
                document.removeEventListener("visibilitychange", visibilityHandler);
                visibilityHandler = null;
            }
            if (wakeLock?.release) {
                void wakeLock.release().catch(() => {});
                wakeLock = null;
            }
        };

        const cleanupCall = (keepError = false) => {
            callToken++;
            clearTimersAndWakeLock();
            if (ws) {
                const sock = ws;
                ws = null;
                sock.onopen = null;
                sock.onmessage = null;
                sock.onerror = null;
                sock.onclose = null;
                try {
                    if (sock.readyState === WebSocket.OPEN) {
                        sock.send(JSON.stringify({ type: "hangup" }));
                    }
                    sock.close(1000, "hangup");
                } catch {
                    // ignore
                }
            }
            if (audio) {
                audio.dispose();
                audio = null;
            }
            if (releaseAudioCtrl) {
                const rel = releaseAudioCtrl;
                releaseAudioCtrl = null;
                try { rel(); } catch { /* ignore */ }
            }
            state.value = "idle";
            activeSessionId.value = "";
            activeAgentAvatar.value = "";
            activeAgentEmoji.value = "";
            toolName.value = "";
            muted.value = false;
            pttActive.value = false;
            fullscreen.value = false;
            aiPlaying.value = false;
            micLevel.value = 0;
            aiLevel.value = 0;
            subtitle.value = { role: "", text: "" };
            elapsedSec.value = 0;
            if (!keepError) errorMessage.value = "";
        };

        const requestWakeLock = async (token: number) => {
            try {
                const wl = (navigator as unknown as { wakeLock?: { request?: (t: string) => Promise<WakeLockSentinelLike> } }).wakeLock;
                if (!wl?.request) return;
                const sentinel = await wl.request("screen");
                if (token !== callToken) {
                    void sentinel.release?.().catch(() => {});
                    return;
                }
                wakeLock = sentinel;
            } catch {
                // 不支持的浏览器或后台标签静默忽略
            }
        };

        const bindWakeLockReacquire = (token: number) => {
            if (typeof document === "undefined") return;
            if (visibilityHandler) document.removeEventListener("visibilitychange", visibilityHandler);
            visibilityHandler = () => {
                if (token === callToken && document.visibilityState === "visible" && state.value !== "idle") {
                    void requestWakeLock(token);
                }
            };
            document.addEventListener("visibilitychange", visibilityHandler);
        };

        const startElapsedTimer = () => {
            callStartedAt = Date.now();
            elapsedSec.value = 0;
            if (elapsedTimer) clearInterval(elapsedTimer);
            elapsedTimer = setInterval(() => {
                elapsedSec.value = Math.floor((Date.now() - callStartedAt) / 1000);
            }, 1000);
        };

        /** 保留反向代理子路径（如 https://host/seedagent → wss://host/seedagent/ws/...）。 */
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

        const startCall = async (sessionId: string) => {
            if (!sessionId) return;
            if (state.value !== "idle") {
                if (activeSessionId.value === sessionId) {
                    // 同一会话点击顶栏按钮：切换展开/收起全屏
                    fullscreen.value = !fullscreen.value;
                    return;
                }
                cleanupCall();
            }

            const token = ++callToken;
            errorMessage.value = "";
            subtitle.value = { role: "", text: "" };
            toolName.value = "";
            muted.value = false;
            pttActive.value = false;
            activeSessionId.value = sessionId;

            // 填充当前 Agent 名称与头像（区分图片 URL 与 Emoji，避免把 Emoji 拼成 404 图片地址）
            const snap = ctx.state.get();
            const matchedAgent = snap.agents.find((a) => a.id === snap.agentId);
            activeAgentName.value = matchedAgent?.name || snap.session?.agentName || snap.agentId || "Agent";
            const rawAvatar = (matchedAgent?.avatar ?? "").trim();
            if (rawAvatar && (rawAvatar.startsWith("http://") || rawAvatar.startsWith("https://") || rawAvatar.startsWith("data:") || rawAvatar.startsWith("/"))) {
                activeAgentAvatar.value = ctx.api.resolveMediaUrl(rawAvatar);
                activeAgentEmoji.value = "";
            } else {
                activeAgentAvatar.value = "";
                activeAgentEmoji.value = rawAvatar;
            }

            // 先按上次记忆的默认形态（首次默认侧边胶囊）展示连接态，拿回票据后再按后端设置精确对齐
            userToggledDisplay = false;
            fullscreen.value = lastDisplayMode === "fullscreen";
            state.value = "connecting";

            // 同步解锁 Web Audio（必须在点击手势同步栈内执行）
            const io = new VoiceAudioIO({
                onMicFrame: (pcm16k) => {
                    // 等服务端 ready 后再上传语音帧，避免 connecting 阶段白耗流量
                    if (ws && ws.readyState === WebSocket.OPEN && state.value !== "connecting" && state.value !== "idle") {
                        ws.send(pcm16k);
                    }
                },
                onMicLevel: (lv) => { micLevel.value = lv; },
                onAiLevel: (lv) => { aiLevel.value = lv; },
                onPlaybackProgress: (playedMs) => {
                    if (ws && ws.readyState === WebSocket.OPEN) {
                        ws.send(JSON.stringify({ type: "playback_progress", playedMs }));
                    }
                },
                onPlaybackIdle: () => {
                    aiPlaying.value = false;
                    if (ws && ws.readyState === WebSocket.OPEN) {
                        ws.send(JSON.stringify({ type: "playback_ended" }));
                    }
                },
            });
            audio = io;

            try {
                io.unlockAudio();
            } catch (err) {
                const msg = err instanceof Error ? err.message : tr("音频初始化失败", "Audio init failed");
                ctx.ui.toast.error(msg);
                cleanupCall();
                return;
            }

            // 申请全局音频控制权（自动停掉宿主聊天单次录音或消息朗读；被他人抢占时自动挂断）
            if (ctx.ui.takeAudioControl) {
                releaseAudioCtrl = ctx.ui.takeAudioControl(() => {
                    if (state.value !== "idle") {
                        cleanupCall();
                    }
                });
            }

            try {
                // 并行申请麦克风权限与服务端一次性通话票据，缩短接通耗时
                const [, ticketRes] = await Promise.all([
                    io.startCapture(),
                    ctx.api.ext<{ ticket: string; wsPath: string; defaultDisplayMode?: "capsule" | "fullscreen" }>("/ticket", {
                        method: "POST",
                        body: { sessionId },
                        silent: true,
                    }),
                ]);
                if (token !== callToken) return;
                if (ticketRes.defaultDisplayMode === "fullscreen" || ticketRes.defaultDisplayMode === "capsule") {
                    lastDisplayMode = ticketRes.defaultDisplayMode;
                    if (!userToggledDisplay) {
                        fullscreen.value = ticketRes.defaultDisplayMode === "fullscreen";
                    }
                }

                const wsUrl = buildWsUrl(ticketRes.wsPath, ticketRes.ticket);
                const sock = new WebSocket(wsUrl);
                sock.binaryType = "arraybuffer";
                ws = sock;

                sock.onmessage = (ev) => {
                    if (token !== callToken) return;
                    if (ev.data instanceof ArrayBuffer) {
                        audio?.enqueuePcm24k(new Uint8Array(ev.data));
                        aiPlaying.value = Boolean(audio?.isPlaying);
                        return;
                    }
                    if (typeof ev.data !== "string") return;
                    let msg: Record<string, unknown>;
                    try {
                        msg = JSON.parse(ev.data) as Record<string, unknown>;
                    } catch {
                        return;
                    }
                    handleServerMessage(msg);
                };

                sock.onerror = () => {
                    if (token !== callToken) return;
                    if (!errorMessage.value) {
                        const msg = tr("语音通话连接中断", "Voice call connection error");
                        errorMessage.value = msg;
                        ctx.ui.toast.error(msg);
                    }
                };

                sock.onclose = (ev) => {
                    if (token !== callToken) return;
                    const abnormal = ev.code !== 1000 && ev.code !== 1005;
                    if (abnormal && !errorMessage.value) {
                        ctx.ui.toast.warning(ev.reason || tr("语音通话已断开", "Voice call disconnected"));
                    }
                    cleanupCall();
                };

                void requestWakeLock(token);
                bindWakeLockReacquire(token);
            } catch (err) {
                if (token !== callToken) return;
                const msg = err instanceof Error ? err.message : tr("无法开启语音通话", "Failed to start voice call");
                ctx.ui.toast.error(msg);
                cleanupCall();
            }
        };

        const handleServerMessage = (msg: Record<string, unknown>) => {
            const type = typeof msg.type === "string" ? msg.type : "";
            if (type === "ready") {
                state.value = "listening";
                startElapsedTimer();
                return;
            }
            if (type === "state") {
                const next = typeof msg.state === "string" ? (msg.state as UiCallState) : "listening";
                state.value = next;
                toolName.value = typeof msg.toolName === "string" ? msg.toolName : "";
                if (next === "listening" && callStartedAt === 0) startElapsedTimer();
                return;
            }
            if (type === "transcript") {
                const role = msg.role === "user" || msg.role === "assistant" ? msg.role : "";
                const text = typeof msg.text === "string" ? msg.text : "";
                if (!role) return;
                if (!text) {
                    if (subtitle.value.role === role) subtitle.value = { role: "", text: "" };
                    return;
                }
                if (role === "assistant" && subtitle.value.role === "assistant" && msg.final !== true) {
                    const combined = `${subtitle.value.text}${text}`;
                    // 保留最新 160 字供 2~3 行字幕流畅滚屏
                    subtitle.value = { role, text: combined.length > 160 ? combined.slice(-160) : combined };
                } else {
                    subtitle.value = { role, text };
                }
                return;
            }
            if (type === "clear_audio") {
                aiPlaying.value = false;
                audio?.clearPlayback();
                return;
            }
            if (type === "turn_submitted") {
                const sid = typeof msg.sessionId === "string" && msg.sessionId ? msg.sessionId : activeSessionId.value;
                // 通知宿主附着当前会话的聊天 SSE，使语音发起的对话实时上屏
                if (sid) ctx.ui.attachToSession(sid);
                return;
            }
            if (type === "notice") {
                if (typeof msg.message === "string" && msg.message) {
                    ctx.ui.toast.info(msg.message);
                }
                return;
            }
            if (type === "error") {
                const text = typeof msg.message === "string" && msg.message
                    ? msg.message
                    : tr("语音服务异常", "Voice service error");
                errorMessage.value = text;
                ctx.ui.toast.error(text);
            }
        };

        const hangup = () => {
            cleanupCall();
        };

        const toggleMute = () => {
            if (state.value === "idle") return;
            pttActive.value = false;
            muted.value = !muted.value;
            audio?.setMuted(muted.value);
        };

        const beginPushToTalk = () => {
            if (state.value === "idle" || !muted.value || pttActive.value) return;
            pttActive.value = true;
            audio?.setMuted(false);
        };

        const endPushToTalk = () => {
            if (!pttActive.value) return;
            pttActive.value = false;
            audio?.setMuted(true);
            if (ws && ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ type: "force_end_turn" }));
            }
        };

        const interrupt = () => {
            if (state.value === "idle") return;
            aiPlaying.value = false;
            const playedMs = audio?.clearPlayback() ?? 0;
            if (ws && ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ type: "interrupt", playedMs }));
            }
        };

        const setFullscreen = (full: boolean) => {
            if (state.value === "idle") return;
            userToggledDisplay = true;
            fullscreen.value = full;
        };

        const jumpToCallSession = () => {
            if (!activeSessionId.value) return;
            const targetPath = `/chat/${encodeURIComponent(activeSessionId.value)}`;
            const currentPath = typeof window !== "undefined" ? window.location.pathname : "";
            const currentKey = ctx.state.get().sessionKey;
            // 解析末尾 /chat/:id 并解码，兼容反代子路径、尾斜杠与 Vue Router 未编码字符
            const match = /\/chat\/([^/]+)\/?$/.exec(currentPath);
            let routeSessionId = "";
            if (match?.[1]) {
                try {
                    routeSessionId = decodeURIComponent(match[1]);
                } catch {
                    routeSessionId = match[1];
                }
            }
            if (currentKey !== activeSessionId.value || routeSessionId !== activeSessionId.value) {
                ctx.ui.navigate(targetPath);
            } else {
                ctx.ui.attachToSession(activeSessionId.value);
            }
        };

        return {
            state,
            activeSessionId,
            activeAgentName,
            activeAgentAvatar,
            activeAgentEmoji,
            toolName,
            muted,
            pttActive,
            fullscreen,
            aiPlaying,
            micLevel,
            aiLevel,
            subtitle,
            elapsedSec,
            errorMessage,
            isActive,
            startCall,
            hangup,
            toggleMute,
            beginPushToTalk,
            endPushToTalk,
            interrupt,
            setFullscreen,
            jumpToCallSession,
            dispose: () => cleanupCall(),
        };
    });
}
