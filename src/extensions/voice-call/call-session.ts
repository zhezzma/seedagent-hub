/**
 * call-session.ts — 实时语音通话核心编排器与一次性 WS 票据管理。
 *
 * 职责：
 * 1. 签发/核销 15 秒一次性 256-bit WS 票据（避免把宿主 BEARER_TOKEN 暴露给前端或 URL）
 * 2. 维护活跃通话注册表（同会话单活，供 beforeRequest 钩子、挂断工具与 session.purge 清理查询）
 * 3. 单条客户端 WS ↔ 可插拔 ASR/TTS Provider ↔ SeedAgent 会话（sessionObserver / prompt / steer / abort）
 */
import { randomBytes } from "node:crypto";
import {
    agentIdForSession,
    type ExtensionContext,
    type ExtensionWebSocketHandler,
    type ExtensionWebSocketSocket,
    type SessionObserverHandle,
    type HostAuthPrincipal,
} from "@seedagent/sdk";
import {
    getActiveAsrConfig,
    getActiveTtsConfig,
    readConfig,
    validateActiveCallConfig,
    type VoiceCallConfig,
    type VoiceDisplayMode,
} from "./config.js";
import { getAsrProvider, getTtsProvider } from "./providers/registry.js";
import type { AsrEngineConfig, AsrEngineId, AsrSessionHandle, TtsSessionHandle } from "./providers/types.js";
import { StreamSpeechSanitizer } from "./speech-sanitizer.js";
import { isPureStopCommand, isVoiceHangupCommand } from "./voice-commands.js";

export type CallState =
    | "connecting"
    | "listening"
    | "user_speaking"
    | "thinking"
    | "tool_running"
    | "speaking";

interface WsTicket {
    principal: HostAuthPrincipal;
    sessionId: string;
    agentId: string;
    expiresAt: number;
}

interface AsrTestTicket {
    principal: HostAuthPrincipal;
    engine: AsrEngineId;
    cfg: AsrEngineConfig;
    expiresAt: number;
}

const TICKET_TTL_MS = 15_000;
const CONNECT_TIMEOUT_MS = 15_000;
const ASR_TEST_MAX_DURATION_MS = 30_000;
const ASR_TEST_STOP_GRACE_MS = 2_000;
const PURE_STOP_WINDOW_MS = 6_000;
const HANGUP_AFTER_PLAYBACK_TIMEOUT_MS = 15_000;
const MAX_TICKETS = 128;

export class VoiceCallManager {
    private disposed = false;
    private readonly tickets = new Map<string, WsTicket>();
    private readonly asrTestTickets = new Map<string, AsrTestTicket>();
    private readonly callsBySession = new Map<string, ActiveVoiceCall>();
    private readonly asrTestSessions = new Set<ActiveAsrTestSession>();

    constructor(private readonly ctx: ExtensionContext) {}

    hasActiveCalls(): boolean {
        return this.callsBySession.size > 0;
    }

    /** 判断某会话是否正处于语音通话中（供 beforeRequest 钩子与挂断工具查询）。 */
    isSessionInCall(sessionId: string): boolean {
        return this.callsBySession.has(sessionId);
    }

    /** 由 AI `end_voice_call` 工具触发：安排在本轮告别语音播报结束后自动挂断。 */
    requestHangupAfterPlayback(sessionId: string): boolean {
        const call = this.callsBySession.get(sessionId);
        if (!call) return false;
        call.scheduleHangupAfterPlayback();
        return true;
    }

    /** 登记 sessionObserver 提供的实时会话句柄，返回退订函数。 */
    attachSessionObserver(agentId: string, session: SessionObserverHandle): () => void {
        const unsub = session.observe((event) => {
            this.callsBySession.get(session.id)?.onAgentEvent(event);
        });
        return () => {
            unsub();
            // 若该智能体在通话中被禁用扩展，立即结束对应活跃通话
            if (this.ctx.agents.isExtensionDisabled(this.ctx.id, agentId)) {
                this.endSessionCall(session.id, "extension_disabled");
            }
        };
    }

    /** 签发一次性 WS 连接票据（仅允许未禁用扩展的普通 Agent 会话）。 */
    async issueTicket(sessionId: string, principal: HostAuthPrincipal): Promise<
        { ok: true; ticket: string; wsPath: string; defaultDisplayMode: VoiceDisplayMode }
        | { ok: false; error: string; status: number }
    > {
        if (this.disposed || !this.ctx.host.isAuthPrincipalActive(principal)) return { ok: false, error: "Unauthorized", status: 401 };
        const cfg = readConfig(this.ctx);
        const cfgErr = validateActiveCallConfig(cfg);
        if (cfgErr) {
            return { ok: false, error: cfgErr, status: 400 };
        }
        const agentId = agentIdForSession(sessionId);
        if (!agentId) {
            return { ok: false, error: "无效的会话 ID", status: 400 };
        }
        if (this.ctx.agents.isExtensionDisabled(this.ctx.id, agentId)) {
            return { ok: false, error: "当前智能体已禁用实时语音通话扩展", status: 403 };
        }
        const detail = await this.ctx.sessions.getSessionDetail(sessionId);
        if (this.disposed || !this.ctx.host.isAuthPrincipalActive(principal)) return { ok: false, error: "Unauthorized", status: 401 };
        if (!detail) {
            return { ok: false, error: "会话不存在", status: 404 };
        }
        if (typeof detail.ownerExtensionId === "string" && detail.ownerExtensionId.trim()) {
            return { ok: false, error: "暂不支持在群聊或特殊托管会话中进行实时语音通话", status: 400 };
        }

        this.sweepExpiredTickets();
        if (this.tickets.size >= MAX_TICKETS) {
            const oldest = this.tickets.keys().next().value;
            if (oldest !== undefined) this.tickets.delete(oldest);
        }

        const ticket = randomBytes(24).toString("base64url");
        this.tickets.set(ticket, {
            principal,
            sessionId,
            agentId,
            expiresAt: Date.now() + TICKET_TTL_MS,
        });
        return {
            ok: true,
            ticket,
            wsPath: `/ws/extensions/${encodeURIComponent(this.ctx.id)}/call`,
            defaultDisplayMode: cfg.defaultDisplayMode,
        };
    }

    /** 签发设置页 ASR 实时识别测试的一次性 WS 票据（支持未保存草稿直测）。 */
    issueAsrTestTicket(
        engine: AsrEngineId,
        cfg: AsrEngineConfig,
        principal: HostAuthPrincipal,
    ): { ok: true; ticket: string; wsPath: string } | { ok: false; error: string; status: number } {
        if (this.disposed || !this.ctx.host.isAuthPrincipalActive(principal)) return { ok: false, error: "Unauthorized", status: 401 };
        const provider = getAsrProvider(engine);
        const cfgErr = provider.validateConfig(cfg);
        if (cfgErr) {
            return { ok: false, error: cfgErr, status: 400 };
        }
        this.sweepExpiredTickets();
        if (this.asrTestTickets.size >= MAX_TICKETS) {
            const oldest = this.asrTestTickets.keys().next().value;
            if (oldest !== undefined) this.asrTestTickets.delete(oldest);
        }
        const ticket = randomBytes(24).toString("base64url");
        this.asrTestTickets.set(ticket, {
            principal,
            engine,
            cfg: { ...cfg },
            expiresAt: Date.now() + TICKET_TTL_MS,
        });
        return {
            ok: true,
            ticket,
            wsPath: `/ws/extensions/${encodeURIComponent(this.ctx.id)}/test-asr`,
        };
    }

    /** 处理 `/ws/extensions/voice-call/call` 与 `/test-asr` 入站连接。 */
    createWebSocketHandler(subPath: string, ticketRaw: string | null): ExtensionWebSocketHandler {
        if (subPath === "/test-asr") {
            return this.createAsrTestWebSocketHandler(ticketRaw);
        }
        if (subPath !== "/call") {
            return {
                onOpen(ws) {
                    ws.close(4404, "Unknown voice-call WebSocket path");
                },
            };
        }
        this.sweepExpiredTickets();
        const entry = ticketRaw ? this.tickets.get(ticketRaw) : undefined;
        if (ticketRaw) this.tickets.delete(ticketRaw);

        if (this.disposed || !entry || entry.expiresAt <= Date.now() || !this.ctx.host.isAuthPrincipalActive(entry.principal)) {
            return {
                onOpen(ws) {
                    ws.close(4401, "Invalid or expired voice ticket");
                },
            };
        }
        if (this.ctx.agents.isExtensionDisabled(this.ctx.id, entry.agentId)) {
            return {
                onOpen(ws) {
                    ws.close(4403, "Extension disabled for agent");
                },
            };
        }

        const cfg = readConfig(this.ctx);
        const cfgErr = validateActiveCallConfig(cfg);
        if (cfgErr) {
            return {
                onOpen(ws) {
                    ws.close(4400, truncateUtf8(cfgErr, 110));
                },
            };
        }

        let call: ActiveVoiceCall | null = null;
        let opened = false;
        let detach = () => {};
        return {
            onOpen: async (ws) => {
                if (opened || this.disposed || entry.expiresAt <= Date.now() || !this.ctx.host.isAuthPrincipalActive(entry.principal)) {
                    ws.close(4401, "Invalid or expired voice ticket");
                    return;
                }
                opened = true;
                if (this.ctx.agents.isExtensionDisabled(this.ctx.id, entry.agentId)) {
                    ws.close(4403, "Extension disabled for agent");
                    return;
                }
                // A revoked ticket cannot replace an existing, independently authorized call.
                const existing = this.callsBySession.get(entry.sessionId);
                if (existing) existing.end("replaced");
                const activeCall = new ActiveVoiceCall(this.ctx, entry.sessionId, cfg, ws, () => {
                    detach();
                    if (this.callsBySession.get(entry.sessionId) === activeCall) this.callsBySession.delete(entry.sessionId);
                });
                call = activeCall;
                this.callsBySession.set(entry.sessionId, activeCall);
                detach = this.ctx.host.onAuthPrincipalRevoked(entry.principal, () => activeCall.end("device_revoked", 4401));
                // The watcher may run immediately if revocation preceded registration.
                if (!this.ctx.host.isAuthPrincipalActive(entry.principal)) {
                    activeCall.end("device_revoked", 4401);
                    detach();
                    return;
                }
                await activeCall.start();
            },
            onMessage: (data) => {
                if (!this.ctx.host.isAuthPrincipalActive(entry.principal)) { call?.end("device_revoked", 4401); return; }
                call?.onClientMessage(data);
            },
            onClose: () => {
                call?.end("client_closed");
                call = null;
                detach();
            },
            onError: () => {
                call?.end("client_error");
                call = null;
                detach();
            },
        };
    }

    private createAsrTestWebSocketHandler(ticketRaw: string | null): ExtensionWebSocketHandler {
        this.sweepExpiredTickets();
        const entry = ticketRaw ? this.asrTestTickets.get(ticketRaw) : undefined;
        if (ticketRaw) this.asrTestTickets.delete(ticketRaw);

        if (this.disposed || !entry || entry.expiresAt <= Date.now() || !this.ctx.host.isAuthPrincipalActive(entry.principal)) {
            return {
                onOpen(ws) {
                    ws.close(4401, "Invalid or expired ASR test ticket");
                },
            };
        }

        let session: ActiveAsrTestSession | null = null;
        let opened = false;
        let detach = () => {};
        return {
            onOpen: (ws) => {
                if (opened || this.disposed || entry.expiresAt <= Date.now() || !this.ctx.host.isAuthPrincipalActive(entry.principal)) {
                    ws.close(4401, "Invalid or expired ASR test ticket");
                    return;
                }
                opened = true;
                const activeTest = new ActiveAsrTestSession(this.ctx, entry.engine, entry.cfg, ws, () => {
                    detach();
                    this.asrTestSessions.delete(activeTest);
                });
                session = activeTest;
                this.asrTestSessions.add(activeTest);
                detach = this.ctx.host.onAuthPrincipalRevoked(entry.principal, () => activeTest.close(4401, "device_revoked"));
                if (!this.ctx.host.isAuthPrincipalActive(entry.principal)) {
                    activeTest.close(4401, "device_revoked");
                    detach();
                    return;
                }
                activeTest.start();
            },
            onMessage: (data) => {
                if (!this.ctx.host.isAuthPrincipalActive(entry.principal)) { session?.close(4401, "device_revoked"); return; }
                session?.onClientMessage(data);
            },
            onClose: () => {
                session?.close();
                session = null;
                detach();
            },
            onError: () => {
                session?.close();
                session = null;
                detach();
            },
        };
    }

    endSessionCall(sessionId: string, reason = "session_ended"): void {
        this.callsBySession.get(sessionId)?.end(reason);
    }

    disposeAll(): void {
        this.disposed = true;
        this.tickets.clear();
        this.asrTestTickets.clear();
        for (const call of [...this.callsBySession.values()]) {
            call.end("extension_disposed");
        }
        this.callsBySession.clear();
        for (const test of [...this.asrTestSessions]) {
            test.close();
        }
        this.asrTestSessions.clear();
    }

    private sweepExpiredTickets(): void {
        const now = Date.now();
        for (const [k, v] of this.tickets) {
            if (v.expiresAt <= now || !this.ctx.host.isAuthPrincipalActive(v.principal)) this.tickets.delete(k);
        }
        for (const [k, v] of this.asrTestTickets) {
            if (v.expiresAt <= now || !this.ctx.host.isAuthPrincipalActive(v.principal)) this.asrTestTickets.delete(k);
        }
    }
}

class ActiveVoiceCall {
    private stt: AsrSessionHandle | null = null;
    private tts: TtsSessionHandle | null = null;
    private readonly sanitizer: StreamSpeechSanitizer;
    private state: CallState = "connecting";
    private closed = false;
    private sttReady = false;
    private ttsReady = false;
    private activeRun = false;
    private userSpeaking = false;
    /** 打断当前 run 后置 true，丢弃被中止 run 的迟到事件，直到下次 run_start 复位。 */
    private suppressCurrentRun = false;
    private pendingAbort: Promise<void> | null = null;
    private runningTools = new Set<string>();
    /** TTS 服务端是否仍在本轮合成中（Speak 已发、尚未 SpeechEnd/Interrupted）。 */
    private ttsGenerating = false;
    /** 浏览器端 AudioBufferSourceNode 播放队列是否仍有余音在播（由客户端 playback_ended 收敛）。 */
    private clientPlaying = false;
    /** 本轮已送达浏览器的 24kHz PCM 字节数（用于推算最大播完兜底时长，防手机切后台挂起 AudioContext 永不超时）。 */
    private streamedPcmBytes = 0;
    private playbackGuardTimer: ReturnType<typeof setTimeout> | null = null;
    private lastPlayedMs = 0;
    /** 记录最近一次 Barge-in 打断时间，用于静默吸收“闭嘴/停”等纯停播口令。 */
    private recentlyInterruptedAt = 0;
    /** AI 调用 `end_voice_call` 工具后置 true，待告别语播报结束自动挂断。 */
    private hangupAfterPlayback = false;
    private hangupFallbackTimer: ReturnType<typeof setTimeout> | null = null;
    private connectTimer: ReturnType<typeof setTimeout> | null = null;
    private idleTimer: ReturnType<typeof setTimeout> | null = null;

    // 对齐 pi-durable 事件流（message_start 首批 + message_update 增量/覆写 + message_end 末批）
    private textBlocks = new Map<number, string>();
    private pushedAssistantText = "";

    constructor(
        private readonly ctx: ExtensionContext,
        private readonly sessionId: string,
        private readonly cfg: VoiceCallConfig,
        private readonly clientWs: ExtensionWebSocketSocket,
        private readonly onEnded: () => void,
    ) {
        this.sanitizer = new StreamSpeechSanitizer({ maxChars: cfg.maxSpeakChars });
    }

    async start(): Promise<void> {
        if (this.closed) return;
        this.resetIdleTimer();
        // 15 秒建连兜底：防止 ensure() 或上游 WS 在 TCP 建连后长期挂起
        this.connectTimer = setTimeout(() => {
            if (!this.closed && this.connectTimer) {
                this.failAndClose("连接语音服务超时，请检查网络或配置");
            }
        }, CONNECT_TIMEOUT_MS);

        // 确保会话已激活，使 sessionObserver 就位
        try {
            const session = await this.ctx.sessions.ensure(this.sessionId) as unknown as SessionObserverHandle;
            const snapshot = session.snapshot();
            if (this.closed) return;
            const tools = Array.isArray(snapshot.runningTools) ? snapshot.runningTools : [];
            this.runningTools = new Set(tools.map(tool => tool.toolCallId));
            this.activeRun = snapshot.busy === true && snapshot.compacting !== true || this.runningTools.size > 0;
            this.resetMessageAssembly();
            this.seedBlocksFromMessage({ content: snapshot.streamingContent ?? snapshot.streamingText });
            this.pushedAssistantText = this.assembleTextBlocks();
        } catch (err) {
            this.failAndClose(`激活会话失败：${err instanceof Error ? err.message : String(err)}`);
            return;
        }
        if (this.closed) return;

        try {
            const asrProvider = getAsrProvider(this.cfg.asrEngine);
            const asrCfg = getActiveAsrConfig(this.cfg);
            this.stt = asrProvider.connect(this.ctx.host.createWebSocket, asrCfg, {
                onReady: () => {
                    this.sttReady = true;
                    this.maybeMarkListening();
                },
                onSpeechStart: (transcript) => {
                    this.resetIdleTimer();
                    this.handleUserSpeechStart(transcript);
                },
                onTranscriptUpdate: (transcript) => {
                    this.resetIdleTimer();
                    this.sendJson({ type: "transcript", role: "user", text: transcript, final: false });
                },
                onTurnEnd: (transcript) => {
                    this.resetIdleTimer();
                    void this.handleUserTurnEnd(transcript);
                },
                onError: (msg) => {
                    this.failAndClose(`语音识别连接异常：${msg}`);
                },
                onClose: () => {
                    if (!this.closed) this.failAndClose("语音识别连接已断开");
                },
            });

            this.openTts();
        } catch (err) {
            this.failAndClose(`初始化语音连接失败：${err instanceof Error ? err.message : String(err)}`);
        }
    }

    onClientMessage(data: string | Uint8Array): void {
        if (this.closed) return;
        if (data instanceof Uint8Array) {
            this.stt?.sendAudio(data);
            return;
        }
        let msg: Record<string, unknown>;
        try {
            msg = JSON.parse(data) as Record<string, unknown>;
        } catch {
            return;
        }
        const type = typeof msg.type === "string" ? msg.type : "";
        if (type === "interrupt") {
            const playedMs = typeof msg.playedMs === "number" ? msg.playedMs : this.lastPlayedMs;
            this.lastPlayedMs = playedMs;
            // 用户主动点击打断（如轻点声波球）：连同工具执行中的 run 一并中止
            void this.performInterrupt(true, playedMs);
        } else if (type === "force_end_turn") {
            this.resetIdleTimer();
            this.stt?.forceEndTurn();
        } else if (type === "playback_progress") {
            if (typeof msg.playedMs === "number" && Number.isFinite(msg.playedMs) && msg.playedMs >= 0) {
                this.lastPlayedMs = msg.playedMs;
            }
        } else if (type === "playback_ended") {
            this.clearClientPlaybackState();
            this.lastPlayedMs = 0;
            this.maybeReturnToListening();
        } else if (type === "hangup") {
            this.end("client_hangup");
        }
    }

    /**
     * 消费 SeedAgent（pi-durable）实时会话事件，完整拼接首/中/末批 assistant 文本：
     * - message_start.message.content：首批文本（约首 100ms 窗口）
     * - message_update.changes：text_delta / text_start / block / message
     * - message_end.entry.model[0].content：末批补齐或短回复全文
     * 严格只取 `type === "text"`，彻底跳过 thinking 与 toolCall。
     */
    onAgentEvent(event: Record<string, unknown>): void {
        if (this.closed) return;
        const type = typeof event.type === "string" ? event.type : "";

        if (type === "run_start") {
            // 若新 run 开始时上一轮仍有残余播报（例如用户在聊天框手动发消息），先清旧音防混播
            if (this.ttsGenerating || this.clientPlaying) {
                if (this.ttsGenerating) this.tts?.interrupt(this.lastPlayedMs);
                this.ttsGenerating = false;
                this.clearClientPlaybackState();
                this.sendJson({ type: "clear_audio" });
            }
            this.activeRun = true;
            this.suppressCurrentRun = false;
            this.recentlyInterruptedAt = 0;
            this.cancelPendingHangup();
            this.pendingAbort = null;
            this.runningTools.clear();
            this.resetMessageAssembly();
            this.sanitizer.reset();
            this.lastPlayedMs = 0;
            if (!this.userSpeaking || !this.cfg.autoInterrupt) this.setState("thinking");
            // 通知前端附着主聊天流（此时服务端 run 已启动，/attach 可立即接入实时流）
            this.sendJson({ type: "turn_submitted", sessionId: this.sessionId });
            this.resetIdleTimer();
            return;
        }

        if (this.suppressCurrentRun) {
            if (type === "run_end") {
                this.activeRun = false;
                this.suppressCurrentRun = false;
                this.runningTools.clear();
                this.resetMessageAssembly();
                if (this.state !== "user_speaking") {
                    this.setState("listening");
                }
            }
            return;
        }

        if (type === "auto_retry_start") {
            // 模型中途失败自动重试：取消旧半截朗读并重置清洗器，避免拼出带洞语音
            if (this.ttsGenerating || this.clientPlaying) {
                if (this.ttsGenerating) this.tts?.interrupt(this.lastPlayedMs);
                this.ttsGenerating = false;
                this.clearClientPlaybackState();
                this.lastPlayedMs = 0;
                this.sendJson({ type: "clear_audio" });
            }
            this.resetMessageAssembly();
            this.sanitizer.reset();
            this.setState("thinking");
            return;
        }

        if (type === "tool_execution_start") {
            const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId : "tool";
            const toolName = typeof event.toolName === "string" ? event.toolName : "tool";
            // 工具开跑前立即把前面的口头预告（如"好的，我查一下"）排空并 Flush 念出，避免工具期间干等静音
            const preTool = this.sanitizer.markSegmentBoundary();
            if (preTool) this.speakChunk(preTool);
            if (this.ttsGenerating) this.tts?.flush();
            this.runningTools.add(toolCallId);
            this.setState("tool_running", toolName);
            this.resetIdleTimer();
            return;
        }

        if (type === "tool_execution_end") {
            const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId : "tool";
            this.runningTools.delete(toolCallId);
            if (this.runningTools.size === 0 && this.activeRun && this.state === "tool_running") {
                this.setState("thinking");
            }
            this.resetIdleTimer();
            return;
        }

        if (type === "message_start") {
            const message = event.message as { role?: string; content?: unknown } | undefined;
            if (message?.role !== "assistant") return;
            this.resetMessageAssembly();
            this.seedBlocksFromMessage(message);
            this.syncAssembledText(this.assembleTextBlocks());
            return;
        }

        if (type === "message_update") {
            const changes = Array.isArray(event.changes) ? event.changes : [];
            for (const rawChange of changes) {
                if (!rawChange || typeof rawChange !== "object") continue;
                const change = rawChange as Record<string, unknown>;
                const idx = typeof change.contentIndex === "number" ? change.contentIndex : 0;
                if (change.type === "text_delta" && typeof change.delta === "string") {
                    this.textBlocks.set(idx, (this.textBlocks.get(idx) ?? "") + change.delta);
                } else if (change.type === "text_start" || change.type === "block") {
                    const block = change.block as { type?: string; text?: unknown } | undefined;
                    this.textBlocks.set(idx, block?.type === "text" && typeof block.text === "string" ? block.text : "");
                } else if (change.type === "message") {
                    const msg = change.message as { role?: string; content?: unknown } | undefined;
                    if (msg?.role !== "assistant") break;
                    const text = extractRawAssistantText(msg);
                    this.textBlocks.clear();
                    if (text) this.textBlocks.set(0, text);
                    this.syncAssembledText(text);
                    return;
                }
            }
            this.syncAssembledText(this.assembleTextBlocks());
            return;
        }

        if (type === "message_end") {
            const entry = event.entry as { model?: Array<{ role?: string; content?: unknown }> } | undefined;
            const message = entry?.model?.[0];
            if (message?.role !== "assistant") return;
            const fullText = extractRawAssistantText(message);
            this.syncAssembledText(fullText);
            // 单条 assistant 消息结束后复位组装缓冲，并把未带句末标点的过渡语排空以便及时播报
            this.resetMessageAssembly();
            const seg = this.sanitizer.markSegmentBoundary();
            if (seg) this.speakChunk(seg);
            // pi-durable 同帧里 tool_execution_start 可能早于 message_end，此时立刻补 Flush 让工具前预告马上念出
            if (this.runningTools.size > 0 && this.ttsGenerating) {
                this.tts?.flush();
            }
            return;
        }

        if (type === "run_end") {
            this.activeRun = false;
            this.runningTools.clear();
            this.resetMessageAssembly();
            const tail = this.sanitizer.finish();
            if (tail.text) this.speakChunk(tail.text);
            if (tail.codeBlockSeen) {
                this.sendJson({ type: "code_hint" });
            }
            if (this.ttsGenerating) {
                this.tts?.flush();
                if (this.hangupAfterPlayback) {
                    this.armHangupTtsGuardTimer();
                }
            } else {
                this.maybeReturnToListening();
            }
            this.resetIdleTimer();
        }
    }

    private resetMessageAssembly(): void {
        this.textBlocks.clear();
        this.pushedAssistantText = "";
    }

    private seedBlocksFromMessage(message: { content?: unknown }): void {
        if (typeof message.content === "string") {
            this.textBlocks.set(0, message.content);
            return;
        }
        if (!Array.isArray(message.content)) return;
        message.content.forEach((part, idx) => {
            if (part && typeof part === "object" && (part as { type?: string }).type === "text") {
                const text = (part as { text?: unknown }).text;
                if (typeof text === "string") this.textBlocks.set(idx, text);
            }
        });
    }

    private assembleTextBlocks(): string {
        if (this.textBlocks.size === 0) return "";
        const keys = [...this.textBlocks.keys()].sort((a, b) => a - b);
        return keys.map((k) => this.textBlocks.get(k) ?? "").join("");
    }

    private syncAssembledText(assembled: string): void {
        if (!assembled || assembled.length <= this.pushedAssistantText.length) return;
        if (!assembled.startsWith(this.pushedAssistantText)) return;
        const delta = assembled.slice(this.pushedAssistantText.length);
        this.pushedAssistantText = assembled;
        const res = this.sanitizer.push(delta);
        if (res.text) this.speakChunk(res.text);
        if (res.codeBlockSeen) {
            this.sendJson({ type: "code_hint" });
        }
    }

    end(reason: string, closeCode = 1000): void {
        if (this.closed) return;
        this.closed = true;
        if (this.connectTimer) {
            clearTimeout(this.connectTimer);
            this.connectTimer = null;
        }
        this.clearPlaybackGuardTimer();
        this.cancelPendingHangup();
        if (this.idleTimer) {
            clearTimeout(this.idleTimer);
            this.idleTimer = null;
        }
        this.stt?.close();
        this.stt = null;
        this.tts?.close();
        this.tts = null;
        this.onEnded();
        try {
            // RFC 6455 close reason 上限 123 字节
            const safeReason = truncateUtf8(reason, 110);
            this.clientWs.close(closeCode, safeReason);
        } catch {
            // ignore
        }
    }

    private openTts(): void {
        const ttsProvider = getTtsProvider(this.cfg.ttsEngine);
        const ttsCfg = getActiveTtsConfig(this.cfg);
        this.tts = ttsProvider.connect(this.ctx.host.createWebSocket, ttsCfg, {
            onReady: () => {
                this.ttsReady = true;
                this.maybeMarkListening();
            },
            onSpeechStart: () => {
                if (this.cfg.autoInterrupt && this.userSpeaking) return;
                this.lastPlayedMs = 0;
                // 工具正在执行时保持 tool_running 展示，不覆盖正在运行的工具名
                if (this.runningTools.size === 0) {
                    this.setState("speaking");
                }
            },
            onAudio: (pcm24k) => {
                if (this.closed || (this.cfg.autoInterrupt && this.userSpeaking)) return;
                this.resetIdleTimer();
                // 背压保护：客户端缓冲超 512KB 时跳过旧包防内存堆积；仅在真正发出音频时置 clientPlaying
                if (this.clientWs.bufferedAmount < 512 * 1024) {
                    this.clientPlaying = true;
                    this.streamedPcmBytes += pcm24k.byteLength;
                    this.clearPlaybackGuardTimer();
                    this.clientWs.send(pcm24k);
                }
            },
            onSpeechEnd: () => {
                // Deepgram 合成完成（通常远快于实际扬声器播完）：仅标记服务端合成结束，
                // 清除 TTS 合成挂起兜底并交棒给按 PCM 实际时长估算的 playbackGuardTimer
                this.ttsGenerating = false;
                this.clearHangupFallbackTimer();
                this.schedulePlaybackGuardTimer();
                this.maybeReturnToListening();
            },
            onInterrupted: () => {
                this.ttsGenerating = false;
                this.lastPlayedMs = 0;
            },
            onError: (msg) => {
                this.ctx.log.warn(`[voice-call] TTS error (${this.sessionId}): ${msg}`);
                this.ttsGenerating = false;
                this.lastPlayedMs = 0;
                if (!this.ttsReady && this.state === "connecting") {
                    this.failAndClose(`语音合成连接异常：${msg}`);
                    return;
                }
                this.schedulePlaybackGuardTimer();
                this.sendJson({ type: "notice", message: `语音合成波动：${msg}` });
            },
            onClose: () => {
                const wasConnecting = !this.ttsReady && this.state === "connecting";
                this.tts = null;
                this.ttsReady = false;
                this.ttsGenerating = false;
                this.lastPlayedMs = 0;
                if (wasConnecting && !this.closed) {
                    this.failAndClose("语音合成连接已断开");
                    return;
                }
                this.schedulePlaybackGuardTimer();
                this.maybeReturnToListening();
            },
        });
    }

    private clearPlaybackGuardTimer(): void {
        if (this.playbackGuardTimer) {
            clearTimeout(this.playbackGuardTimer);
            this.playbackGuardTimer = null;
        }
    }

    private clearClientPlaybackState(): void {
        this.clientPlaying = false;
        this.streamedPcmBytes = 0;
        this.clearPlaybackGuardTimer();
    }

    /** 服务端合成完毕后，按 24kHz 16-bit PCM 估算剩余播放上限 + 4s 裕量兜底收敛，避免手机切后台挂起 AudioContext 永不超时。 */
    private schedulePlaybackGuardTimer(): void {
        this.clearPlaybackGuardTimer();
        if (!this.clientPlaying || this.closed) return;
        const audioMs = Math.ceil((this.streamedPcmBytes / (24000 * 2)) * 1000);
        const guardMs = Math.min(90_000, Math.max(4_000, audioMs + 4_000));
        this.playbackGuardTimer = setTimeout(() => {
            this.playbackGuardTimer = null;
            if (this.closed || this.ttsGenerating) return;
            this.clearClientPlaybackState();
            this.maybeReturnToListening();
        }, guardMs);
    }

    scheduleHangupAfterPlayback(): void {
        if (this.closed) return;
        this.hangupAfterPlayback = true;
        // 若工具调用时已无进行中的 run/TTS/播放，立即收尾；否则等待 run_end 与播报完成自然收敛
        if (!this.activeRun && this.ttsGenerating) {
            this.armHangupTtsGuardTimer();
        }
        this.maybeReturnToListening();
    }

    /** 仅在 run_end 后 TTS 仍在合成时挂载兜底，避免上游 TTS 异常永不发 SpeechMetadata 导致无法挂断。 */
    private armHangupTtsGuardTimer(): void {
        this.clearHangupFallbackTimer();
        this.hangupFallbackTimer = setTimeout(() => {
            this.hangupFallbackTimer = null;
            if (!this.closed && this.hangupAfterPlayback && !this.activeRun && this.ttsGenerating) {
                this.sendJson({ type: "notice", message: "通话已结束" });
                this.end("ai_tool_hangup");
            }
        }, HANGUP_AFTER_PLAYBACK_TIMEOUT_MS);
    }

    private clearHangupFallbackTimer(): void {
        if (this.hangupFallbackTimer) {
            clearTimeout(this.hangupFallbackTimer);
            this.hangupFallbackTimer = null;
        }
    }

    private cancelPendingHangup(): void {
        this.hangupAfterPlayback = false;
        this.clearHangupFallbackTimer();
    }

    private maybeReturnToListening(): void {
        if (this.closed) return;
        if (this.hangupAfterPlayback && !this.activeRun && !this.ttsGenerating && !this.clientPlaying) {
            this.sendJson({ type: "notice", message: "通话已结束" });
            this.end("ai_tool_hangup");
            return;
        }
        if (
            !this.activeRun
            && !this.ttsGenerating
            && !this.clientPlaying
            && (this.state === "speaking" || this.state === "thinking")
        ) {
            this.setState("listening");
        }
    }

    private ensureTtsConnected(): TtsSessionHandle | null {
        if (this.closed) return null;
        if (!this.tts || !this.tts.isOpen) {
            this.openTts();
        }
        return this.tts;
    }

    private speakChunk(text: string): void {
        if (!text.trim() || (this.cfg.autoInterrupt && this.userSpeaking)) return;
        const tts = this.ensureTtsConnected();
        if (!tts) return;
        this.ttsGenerating = true;
        this.sendJson({ type: "transcript", role: "assistant", text, final: false });
        tts.speak(text);
    }

    private maybeMarkListening(): void {
        if (this.closed || !this.connectTimer) return;
        if (this.sttReady && this.ttsReady) {
            if (this.connectTimer) {
                clearTimeout(this.connectTimer);
                this.connectTimer = null;
            }
            if (this.state !== "user_speaking") {
                this.setState(this.runningTools.size > 0 ? "tool_running" : this.activeRun ? "thinking" : "listening");
            }
            this.sendJson({ type: "ready" });
        }
    }

    private handleUserSpeechStart(transcript: string): void {
        this.userSpeaking = true;
        const aiBusySpeaking = this.state === "speaking" || this.ttsGenerating || this.clientPlaying;
        // AI 正在朗读（含浏览器余音）或纯文本生成中 + 开启自动打断 → 立即停播并中止旧回复；
        // 若 AI 正在执行工具（tool_running），绝不强杀工具，只停播残余语音，等 EndOfTurn 自动 steer；
        // 若用户明确关闭 autoInterrupt，则不自动打断 AI 播报（仍可手动轻点声波球打断）。
        if (this.cfg.autoInterrupt && (aiBusySpeaking || (this.activeRun && this.runningTools.size === 0))) {
            const abortRun = this.runningTools.size === 0;
            void this.performInterrupt(abortRun, this.lastPlayedMs, true);
        }
        if (this.runningTools.size === 0 && (this.cfg.autoInterrupt || (!this.activeRun && !aiBusySpeaking))) {
            this.setState("user_speaking");
        }
        this.sendJson({ type: "transcript", role: "user", text: transcript, final: false });
    }

    private async performInterrupt(abortAgentRun: boolean, playedMs: number, keepUserSpeaking = false): Promise<void> {
        if (this.closed) return;
        // 打断告别语时立即取消待挂断标记，避免用户反悔插话却在清空播放队列瞬间被误挂
        if (this.hangupAfterPlayback) {
            this.cancelPendingHangup();
        }
        const needAbort = abortAgentRun && this.activeRun && !this.suppressCurrentRun;
        const hadActiveOutput = this.ttsGenerating || this.clientPlaying || needAbort;
        if (hadActiveOutput) {
            this.recentlyInterruptedAt = Date.now();
        }
        this.sendJson({ type: "clear_audio" });
        this.clearClientPlaybackState();
        if (this.ttsGenerating) {
            this.tts?.interrupt(playedMs);
            this.ttsGenerating = false;
        }
        this.lastPlayedMs = 0;
        this.sanitizer.reset();
        this.resetMessageAssembly();
        if (needAbort) {
            // 立即封锁被中止 run 的迟到流式片段，并记录 pendingAbort 防止下一句话被 steer 进垂死 run
            this.suppressCurrentRun = true;
            const abortPromise: Promise<void> = Promise.resolve(this.ctx.sessions.abort(this.sessionId, { preservePendingMessages: true }))
                .then(() => undefined, () => undefined)
                .finally(() => {
                    if (this.pendingAbort === abortPromise) this.pendingAbort = null;
                });
            this.pendingAbort = abortPromise;
            await abortPromise;
        }
        if (!this.closed && this.runningTools.size === 0 && (!keepUserSpeaking || this.state !== "user_speaking")) {
            this.setState("listening");
        }
    }

    private async handleUserTurnEnd(transcript: string): Promise<void> {
        this.userSpeaking = false;
        const text = transcript.trim();
        if (this.closed) return;
        if (!text) {
            if (this.state === "user_speaking") this.setState(this.activeRun ? "thinking" : "listening");
            return;
        }

        // 1. 口令快捷挂断（0ms 响应、0 Token、不进入聊天上下文）
        if (this.cfg.voiceCommandHangup && isVoiceHangupCommand(text)) {
            this.sendJson({ type: "notice", message: "已通过语音口令挂断通话" });
            this.end("voice_command_hangup");
            return;
        }

        // 2. 纯停播口令静默吸收：
        // - 工具运行中且当前无语音播报时，绝不吞掉“停止/暂停”，让其正常 steer 给 Agent；
        // - 关闭 autoInterrupt 时，仅在手动打断后的短窗口内静默吸收，不主动打断 AI。
        const inManualInterruptWindow = Date.now() - this.recentlyInterruptedAt <= PURE_STOP_WINDOW_MS;
        const hasAudioOrTextOutput =
            this.state === "speaking"
            || this.ttsGenerating
            || this.clientPlaying
            || (this.activeRun && !this.suppressCurrentRun && this.runningTools.size === 0);
        const toolOnlyWithoutAudio = this.runningTools.size > 0 && !this.ttsGenerating && !this.clientPlaying;
        const canAbsorbPureStop =
            !toolOnlyWithoutAudio
            && (inManualInterruptWindow || (this.cfg.autoInterrupt && hasAudioOrTextOutput));
        if (canAbsorbPureStop && isPureStopCommand(text)) {
            if (this.hangupAfterPlayback) {
                this.cancelPendingHangup();
            }
            const shouldInterrupt =
                this.ttsGenerating
                || this.clientPlaying
                || (this.activeRun && !this.suppressCurrentRun && this.runningTools.size === 0);
            if (shouldInterrupt) {
                await this.performInterrupt(this.runningTools.size === 0, this.lastPlayedMs);
            } else if (this.runningTools.size === 0) {
                this.setState("listening");
            }
            // 清零窗口放在 performInterrupt 之后，防止二次写回导致窗口再延长 6 秒
            this.recentlyInterruptedAt = 0;
            // 清空用户临时字幕，避免“闭嘴”残留挂在屏幕上
            this.sendJson({ type: "transcript", role: "user", text: "", final: true });
            return;
        }

        // 用户继续提出新问题时，清除停播窗口与待挂断标记
        this.recentlyInterruptedAt = 0;
        if (this.hangupAfterPlayback) {
            this.cancelPendingHangup();
        }

        this.sendJson({ type: "transcript", role: "user", text, final: true });

        // 若打断刚触发 abort 仍在收尾，等 abort 落定后再提交新 prompt，避免被误 steer 进垂死 run 丢话
        if (this.pendingAbort) {
            await this.pendingAbort;
            if (this.closed) return;
        }

        // 工具运行中，或关闭自动打断时 AI 仍在执行中 → 走 steer 平稳补充，不覆盖当前状态
        if (this.runningTools.size > 0 || (this.activeRun && !this.cfg.autoInterrupt)) {
            try {
                await this.ctx.sessions.steer(this.sessionId, text);
                this.sendJson({ type: "turn_submitted", sessionId: this.sessionId });
                return;
            } catch (err) {
                if (this.closed) return;
                this.ctx.log.warn(`[voice-call] steer failed, falling back to prompt: ${err instanceof Error ? err.message : String(err)}`);
            }
        }

        if (!this.activeRun) this.setState("thinking");
        try {
            const receipt = await this.ctx.sessions.prompt(this.sessionId, text);
            if (receipt.submission.status === "unanswered" && receipt.submission.reason !== "aborted") {
                throw new Error(receipt.submission.reason);
            }
        } catch (err) {
            if (this.closed) return;
            if (err instanceof this.ctx.sessions.SessionBusyError) {
                try {
                    await this.ctx.sessions.steer(this.sessionId, text);
                    this.sendJson({ type: "turn_submitted", sessionId: this.sessionId });
                    return;
                } catch (steerErr) {
                    this.sendJson({
                        type: "error",
                        message: `会话正忙：${steerErr instanceof Error ? steerErr.message : String(steerErr)}`,
                    });
                }
            } else {
                this.sendJson({
                    type: "error",
                    message: err instanceof Error ? err.message : String(err),
                });
            }
            if (!this.activeRun) this.setState("listening");
        }
    }

    private setState(next: CallState, toolName?: string): void {
        if (this.closed) return;
        this.state = next;
        this.sendJson({ type: "state", state: next, ...(toolName ? { toolName } : {}) });
    }

    private failAndClose(message: string): void {
        this.sendJson({ type: "error", message });
        this.end(message, 4500);
    }

    private sendJson(payload: Record<string, unknown>): void {
        if (this.closed) return;
        try {
            this.clientWs.send(JSON.stringify(payload));
        } catch {
            // ignore
        }
    }

    private resetIdleTimer(): void {
        if (this.idleTimer) {
            clearTimeout(this.idleTimer);
            this.idleTimer = null;
        }
        if (this.cfg.idleTimeoutSec <= 0 || this.closed) return;
        this.idleTimer = setTimeout(() => {
            if (this.closed) return;
            // Agent 正在干活或播报时自动续命，避免长任务中途断线
            if (this.activeRun || this.ttsGenerating || this.clientPlaying) {
                this.resetIdleTimer();
                return;
            }
            this.sendJson({ type: "notice", message: "长时间未说话，通话已自动挂断" });
            this.end("idle_timeout");
        }, this.cfg.idleTimeoutSec * 1000);
    }
}

function truncateUtf8(text: string, maxBytes: number): string {
    const buf = Buffer.from(text, "utf8");
    if (buf.byteLength <= maxBytes) return text;
    let end = maxBytes;
    // 避开 UTF-8 多字节续字节（10xxxxxx），防止截断半个汉字
    while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
    return buf.subarray(0, end).toString("utf8");
}

function extractRawAssistantText(message: { content?: unknown } | undefined): string {
    const content = message?.content;
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content
        .filter((part): part is { type: string; text: string } =>
            Boolean(part && typeof part === "object" && (part as { type?: string }).type === "text" && typeof (part as { text?: unknown }).text === "string"),
        )
        .map((part) => part.text)
        .join("");
}

/**
 * 设置页 ASR 实时语音识别测试会话：
 * 将浏览器 16kHz PCM 实时送入当前表单选中的 ASR Provider，实时回传识别字幕并在停止后收尾。
 */
class ActiveAsrTestSession {
    private asr: AsrSessionHandle | null = null;
    private closed = false;
    private ready = false;
    private stopping = false;
    private connectTimer: ReturnType<typeof setTimeout> | null = null;
    private maxDurationTimer: ReturnType<typeof setTimeout> | null = null;
    private stopTimer: ReturnType<typeof setTimeout> | null = null;

    constructor(
        private readonly ctx: ExtensionContext,
        private readonly engine: AsrEngineId,
        private readonly cfg: AsrEngineConfig,
        private readonly clientWs: ExtensionWebSocketSocket,
        private readonly onClosed: () => void,
    ) {}

    start(): void {
        if (this.closed) return;
        this.connectTimer = setTimeout(() => {
            if (!this.ready && !this.closed) {
                this.failAndClose("ASR 连接超时，请检查 API Key、节点或网络");
            }
        }, CONNECT_TIMEOUT_MS);

        this.maxDurationTimer = setTimeout(() => {
            if (!this.closed) {
                this.requestStop();
            }
        }, ASR_TEST_MAX_DURATION_MS);

        try {
            const provider = getAsrProvider(this.engine);
            this.asr = provider.connect(this.ctx.host.createWebSocket, this.cfg, {
                onReady: () => {
                    if (this.closed) return;
                    this.ready = true;
                    if (this.connectTimer) {
                        clearTimeout(this.connectTimer);
                        this.connectTimer = null;
                    }
                    this.sendJson({ type: "ready" });
                },
                onTranscriptUpdate: (transcript) => {
                    if (this.closed) return;
                    this.sendJson({ type: "transcript", text: transcript, final: false });
                },
                onTurnEnd: (transcript) => {
                    if (this.closed) return;
                    this.sendJson({ type: "transcript", text: transcript, final: true });
                    if (this.stopping) {
                        this.finishAndClose();
                    }
                },
                onError: (msg) => {
                    this.failAndClose(`ASR 识别异常：${msg}`);
                },
                onClose: () => {
                    if (!this.closed) {
                        if (this.stopping) this.finishAndClose();
                        else this.failAndClose("ASR 连接已断开");
                    }
                },
            });
        } catch (err) {
            this.failAndClose(`初始化 ASR 测试失败：${err instanceof Error ? err.message : String(err)}`);
        }
    }

    onClientMessage(data: string | Uint8Array): void {
        if (this.closed) return;
        if (data instanceof Uint8Array) {
            if (!this.ready || this.stopping) return;
            try {
                this.asr?.sendAudio(data);
            } catch {
                // ignore
            }
            return;
        }
        let msg: Record<string, unknown>;
        try {
            msg = JSON.parse(data) as Record<string, unknown>;
        } catch {
            return;
        }
        if (msg.type === "stop") {
            this.requestStop();
        }
    }

    private requestStop(): void {
        if (this.closed || this.stopping) return;
        this.stopping = true;
        try {
            this.asr?.forceEndTurn();
        } catch {
            // ignore
        }
        if (this.closed) return;
        this.stopTimer = setTimeout(() => {
            this.finishAndClose();
        }, ASR_TEST_STOP_GRACE_MS);
    }

    private finishAndClose(): void {
        if (this.closed) return;
        this.sendJson({ type: "done" });
        this.close();
    }

    private failAndClose(message: string): void {
        if (this.closed) return;
        this.sendJson({ type: "error", message });
        this.close();
    }

    close(code = 1000, reason = "ASR test ended"): void {
        if (this.closed) return;
        this.closed = true;
        if (this.connectTimer) {
            clearTimeout(this.connectTimer);
            this.connectTimer = null;
        }
        if (this.maxDurationTimer) {
            clearTimeout(this.maxDurationTimer);
            this.maxDurationTimer = null;
        }
        if (this.stopTimer) {
            clearTimeout(this.stopTimer);
            this.stopTimer = null;
        }
        this.asr?.close();
        this.asr = null;
        try {
            this.clientWs.close(code, reason);
        } catch {
            // ignore
        }
        this.onClosed();
    }

    private sendJson(payload: Record<string, unknown>): void {
        if (this.closed) return;
        try {
            this.clientWs.send(JSON.stringify(payload));
        } catch {
            // ignore
        }
    }
}
