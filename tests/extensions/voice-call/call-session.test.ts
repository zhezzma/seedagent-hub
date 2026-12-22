import { describe, expect, it, vi } from "vitest";
import type {
    ExtensionContext,
    ExtensionWebSocketSocket,
    OutboundWebSocketClient,
    SessionObserverHandle,
} from "@seedagent/sdk";
import { VoiceCallManager } from "@/extensions/voice-call/call-session.js";
import { buildSttUrl, buildTtsUrl } from "@/extensions/voice-call/deepgram-client.js";
import { createVoiceCallRoutes } from "@/extensions/voice-call/index.js";
import { parseLanguageHints, type VoiceCallConfig } from "@/extensions/voice-call/config.js";

class FakeOutboundWs implements OutboundWebSocketClient {
    readyState = 1;
    readonly sent: Array<string | Uint8Array | ArrayBuffer> = [];
    pingCount = 0;
    closed = false;

    private openFns = new Set<() => void>();
    private msgFns = new Set<(d: string | Uint8Array) => void>();
    private closeFns = new Set<(code: number, reason: string) => void>();
    private errFns = new Set<(err: Error) => void>();

    constructor(public readonly url: string, public readonly headers?: Record<string, string>) {}

    send(data: string | Uint8Array | ArrayBuffer): void {
        this.sent.push(data);
    }
    ping(): void {
        this.pingCount++;
    }
    close(code = 1000, reason = ""): void {
        if (this.closed) return;
        this.closed = true;
        this.readyState = 3;
        for (const fn of this.closeFns) fn(code, reason);
    }
    onOpen(fn: () => void) { this.openFns.add(fn); return () => { this.openFns.delete(fn); }; }
    onMessage(fn: (d: string | Uint8Array) => void) { this.msgFns.add(fn); return () => { this.msgFns.delete(fn); }; }
    onClose(fn: (c: number, r: string) => void) { this.closeFns.add(fn); return () => { this.closeFns.delete(fn); }; }
    onError(fn: (e: Error) => void) { this.errFns.add(fn); return () => { this.errFns.delete(fn); }; }

    emitOpen() { for (const fn of this.openFns) fn(); }
    emitMessage(d: string | Uint8Array) { for (const fn of this.msgFns) fn(d); }
}

function createFakeClientWs() {
    const sent: Array<string | Uint8Array | ArrayBuffer> = [];
    const closed: Array<{ code?: number; reason?: string }> = [];
    const ws: ExtensionWebSocketSocket = {
        readyState: 1,
        bufferedAmount: 0,
        send(data) { sent.push(data); },
        close(code, reason) { closed.push({ code, reason }); },
    };
    return { ws, sent, closed };
}

class MockBusyError extends Error {}

function createVoiceTestCtx(configInit: Record<string, unknown> = {}) {
    let cfg: Record<string, unknown> = { apiKey: "dg-secret-123456", ...configInit };
    const outbound: FakeOutboundWs[] = [];
    const promptSpy = vi.fn(async () => undefined);
    const steerSpy = vi.fn(async () => undefined);
    const abortSpy = vi.fn(async () => undefined);
    const ensureSpy = vi.fn(async () => undefined);
    const sessionDetails = new Map<string, { id: string; ownerExtensionId?: string }>([
        ["coder-1", { id: "coder-1" }],
        ["coder-team", { id: "coder-team", ownerExtensionId: "team-chat" }],
    ]);

    const ctx = {
        id: "voice-call",
        log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
        config: {
            get: () => ({ ...cfg }),
            update: (updater: (cur: Record<string, unknown>) => Record<string, unknown>) => {
                cfg = updater({ ...cfg });
                return cfg;
            },
        },
        agents: {
            isExtensionDisabled: () => false,
        },
        sessions: {
            SessionBusyError: MockBusyError,
            getSessionDetail: async (sid: string) => sessionDetails.get(sid),
            ensure: ensureSpy,
            prompt: promptSpy,
            steer: steerSpy,
            abort: abortSpy,
        },
        host: {
            createWebSocket: (url: string, opts?: { headers?: Record<string, string> }) => {
                const ws = new FakeOutboundWs(url, opts?.headers);
                outbound.push(ws);
                return ws;
            },
        },
    } as unknown as ExtensionContext;

    return { ctx, outbound, promptSpy, steerSpy, abortSpy, ensureSpy };
}

describe("voice-call config & Deepgram URL builders", () => {
    it("normalizes bare zh to zh-CN and builds Flux v2 STT/TTS URLs", () => {
        expect(parseLanguageHints("zh, en, auto")).toEqual(["zh-CN", "en"]);
        const cfg: VoiceCallConfig = {
            apiKey: "k",
            endpoint: "api.deepgram.com",
            listenModel: "flux-general-multi-v1.5",
            language: "zh,en",
            voice: "flux-lijuan-zh",
            autoInterrupt: true,
            voicePrompt: true,
            idleTimeoutSec: 180,
            maxSpeakChars: 800,
        };
        const stt = buildSttUrl(cfg);
        expect(stt.isFlux).toBe(true);
        expect(stt.url).toContain("wss://api.deepgram.com/v2/listen?");
        expect(stt.url).toContain("model=flux-general-multi-v1.5");
        expect(stt.url).toContain("language_hint=zh-CN");
        expect(stt.url).toContain("language_hint=en");

        const ttsUrl = buildTtsUrl(cfg);
        expect(ttsUrl).toBe("wss://api.deepgram.com/v2/speak?model=flux-lijuan-zh&encoding=linear16&sample_rate=24000");
    });
});

describe("VoiceCallManager full-duplex orchestration", () => {
    it("rejects custom-driver sessions and enforces single-use ticket", async () => {
        const { ctx } = createVoiceTestCtx();
        const mgr = new VoiceCallManager(ctx);

        const groupRes = await mgr.issueTicket("coder-team");
        expect(groupRes.ok).toBe(false);

        const okRes = await mgr.issueTicket("coder-1");
        expect(okRes.ok).toBe(true);
        if (!okRes.ok) return;

        // 非 /call 子路径应被 4404 拒绝（且不消耗有效票据）
        const wrongPath = mgr.createWebSocketHandler("/other", okRes.ticket);
        const cWrong = createFakeClientWs();
        await wrongPath.onOpen?.(cWrong.ws);
        expect(cWrong.closed).toEqual([{ code: 4404, reason: "Unknown voice-call WebSocket path" }]);

        // 第一次使用成功
        const h1 = mgr.createWebSocketHandler("/call", okRes.ticket);
        const c1 = createFakeClientWs();
        await h1.onOpen?.(c1.ws);
        expect(c1.closed).toEqual([]);
        expect(mgr.isSessionInCall("coder-1")).toBe(true);

        // 第二次复用同一票据被 4401 拒绝
        const h2 = mgr.createWebSocketHandler("/call", okRes.ticket);
        const c2 = createFakeClientWs();
        await h2.onOpen?.(c2.ws);
        expect(c2.closed).toEqual([{ code: 4401, reason: "Invalid or expired voice ticket" }]);
        mgr.disposeAll();
    });

    it("streams STT EndOfTurn to prompt, assembles message_start + message_update + message_end while filtering thinking, and protects running tools on barge-in", async () => {
        const { ctx, outbound, promptSpy, steerSpy, abortSpy } = createVoiceTestCtx();
        const mgr = new VoiceCallManager(ctx);

        // 挂载 sessionObserver
        let emitAgentEvent: (ev: Record<string, unknown>) => void = () => {};
        const observerHandle = {
            id: "coder-1",
            observe: (fn: (ev: Record<string, unknown>) => void) => {
                emitAgentEvent = fn;
                return () => {};
            },
        } as unknown as SessionObserverHandle;
        mgr.attachSessionObserver("coder", observerHandle);

        const ticketRes = await mgr.issueTicket("coder-1");
        expect(ticketRes.ok).toBe(true);
        if (!ticketRes.ok) return;

        const handler = mgr.createWebSocketHandler("/call", ticketRes.ticket);
        const client = createFakeClientWs();
        await handler.onOpen?.(client.ws);

        expect(outbound).toHaveLength(2);
        const [sttWs, ttsWs] = outbound as [FakeOutboundWs, FakeOutboundWs];
        expect(sttWs.headers?.Authorization).toBe("Token dg-secret-123456");

        // STT & TTS 握手就绪 → 通知客户端 ready
        sttWs.emitOpen();
        sttWs.emitMessage(JSON.stringify({ type: "Connected" }));
        ttsWs.emitOpen();
        ttsWs.emitMessage(JSON.stringify({ type: "Connected" }));
        expect(client.sent.some((m) => typeof m === "string" && m.includes('"type":"ready"'))).toBe(true);

        // 客户端上传 PCM 音频 → 透传至 STT
        const micFrame = new Uint8Array([1, 2, 3, 4]);
        await handler.onMessage?.(micFrame, client.ws);
        expect(sttWs.sent).toContain(micFrame);

        // STT 判定 EndOfTurn → 投递至 SeedAgent prompt
        sttWs.emitMessage(JSON.stringify({ type: "TurnInfo", event: "EndOfTurn", transcript: "帮我检查日志" }));
        await Promise.resolve();
        expect(promptSpy).toHaveBeenCalledWith("coder-1", "帮我检查日志");

        // Agent 回复：覆盖 pi-durable 的 message_start 首批 + message_update 增量 + message_end 末批
        emitAgentEvent({ type: "run_start" });
        expect(client.sent.some((m) => typeof m === "string" && m.includes('"type":"turn_submitted"'))).toBe(true);
        emitAgentEvent({
            type: "message_start",
            message: {
                role: "assistant",
                content: [
                    { type: "thinking", thinking: "内心思考不应该被念出来。" },
                    { type: "text", text: "好的，" },
                ],
            },
        });
        emitAgentEvent({
            type: "message_update",
            changes: [
                { type: "thinking_delta", contentIndex: 0, delta: "继续思考" },
                { type: "text_delta", contentIndex: 1, delta: "这就帮你查一下。" },
            ],
        });
        emitAgentEvent({
            type: "message_end",
            entry: {
                model: [
                    {
                        role: "assistant",
                        content: [{ type: "text", text: "好的，这就帮你查一下。马上好。" }],
                    },
                ],
            },
        });
        const ttsSentText = ttsWs.sent.filter((x): x is string => typeof x === "string");
        expect(ttsSentText.some((s) => s.includes("好的，这就帮你查一下。"))).toBe(true);
        expect(ttsSentText.some((s) => s.includes("马上好。"))).toBe(true);
        expect(ttsSentText.some((s) => s.includes("内心思考"))).toBe(false);

        // AI 播报期间，TTS 下发二进制音频 → 透传客户端
        ttsWs.emitMessage(JSON.stringify({ type: "SpeechStarted" }));
        const aiAudio = new Uint8Array([10, 20, 30, 40]);
        ttsWs.emitMessage(aiAudio);
        expect(client.sent).toContain(aiAudio);

        // 上报播放进度后打断，验证 playback_offset 使用当前进度且后续被中止 run 的迟到事件不会再喂 TTS
        await handler.onMessage?.(JSON.stringify({ type: "playback_progress", playedMs: 1200 }), client.ws);
        sttWs.emitMessage(JSON.stringify({ type: "TurnInfo", event: "StartOfTurn", transcript: "等一下" }));
        await Promise.resolve();
        expect(abortSpy).toHaveBeenCalledWith("coder-1");
        const interruptFrame = ttsWs.sent.find((s): s is string => typeof s === "string" && s.includes('"type":"Interrupt"'));
        expect(interruptFrame).toContain('"value":1200');

        // 迟到的旧 run 文本不得绕过 suppressCurrentRun 触发 Speak
        const ttsCountAfterInterrupt = ttsWs.sent.length;
        emitAgentEvent({
            type: "message_update",
            changes: [{ type: "text_delta", contentIndex: 1, delta: "迟到的尾巴。" }],
        });
        expect(ttsWs.sent.length).toBe(ttsCountAfterInterrupt);

        // Interrupt 后尚未收到 SpeechInterrupted 前的残帧应被拦截
        const staleAudio = new Uint8Array([99, 99]);
        ttsWs.emitMessage(staleAudio);
        expect(client.sent).not.toContain(staleAudio);
        ttsWs.emitMessage(JSON.stringify({ type: "SpeechInterrupted" }));

        // 工具执行中（tool_running）用户说话：绝不 abort，而是 EndOfTurn 走 steer
        abortSpy.mockClear();
        emitAgentEvent({ type: "run_start" });
        emitAgentEvent({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash" });
        sttWs.emitMessage(JSON.stringify({ type: "TurnInfo", event: "StartOfTurn", transcript: "顺便看下 nginx" }));
        expect(abortSpy).not.toHaveBeenCalled();
        sttWs.emitMessage(JSON.stringify({ type: "TurnInfo", event: "EndOfTurn", transcript: "顺便看下 nginx" }));
        await Promise.resolve();
        expect(steerSpy).toHaveBeenCalledWith("coder-1", "顺便看下 nginx");

        mgr.disposeAll();
        expect(mgr.isSessionInCall("coder-1")).toBe(false);
    });

    it("respects autoInterrupt: false by not interrupting TTS on StartOfTurn", async () => {
        const { ctx, outbound, abortSpy } = createVoiceTestCtx({ autoInterrupt: false });
        const mgr = new VoiceCallManager(ctx);
        let emitAgentEvent: (ev: Record<string, unknown>) => void = () => {};
        mgr.attachSessionObserver("coder", {
            id: "coder-1",
            observe: (fn: (ev: Record<string, unknown>) => void) => {
                emitAgentEvent = fn;
                return () => {};
            },
        } as unknown as SessionObserverHandle);

        const ticketRes = await mgr.issueTicket("coder-1");
        if (!ticketRes.ok) throw new Error("expected ticket");
        const handler = mgr.createWebSocketHandler("/call", ticketRes.ticket);
        const client = createFakeClientWs();
        await handler.onOpen?.(client.ws);

        const [sttWs, ttsWs] = outbound as [FakeOutboundWs, FakeOutboundWs];
        sttWs.emitOpen();
        sttWs.emitMessage(JSON.stringify({ type: "Connected" }));
        ttsWs.emitOpen();
        ttsWs.emitMessage(JSON.stringify({ type: "Connected" }));

        emitAgentEvent({ type: "run_start" });
        emitAgentEvent({
            type: "message_end",
            entry: { model: [{ role: "assistant", content: [{ type: "text", text: "这是一条短回复。" }] }] },
        });
        ttsWs.emitMessage(JSON.stringify({ type: "SpeechStarted" }));

        sttWs.emitMessage(JSON.stringify({ type: "TurnInfo", event: "StartOfTurn", transcript: "嗯" }));
        await Promise.resolve();
        expect(abortSpy).not.toHaveBeenCalled();
        expect(ttsWs.sent.some((s) => typeof s === "string" && s.includes('"type":"Interrupt"'))).toBe(false);
        expect(client.sent.some((s) => typeof s === "string" && s.includes('"type":"clear_audio"'))).toBe(false);
        mgr.disposeAll();
    });

    it("returns to listening after manual interrupt during tool_running when run_end arrives", async () => {
        const { ctx, outbound, abortSpy } = createVoiceTestCtx();
        const mgr = new VoiceCallManager(ctx);
        let emitAgentEvent: (ev: Record<string, unknown>) => void = () => {};
        mgr.attachSessionObserver("coder", {
            id: "coder-1",
            observe: (fn: (ev: Record<string, unknown>) => void) => {
                emitAgentEvent = fn;
                return () => {};
            },
        } as unknown as SessionObserverHandle);

        const ticketRes = await mgr.issueTicket("coder-1");
        if (!ticketRes.ok) throw new Error("expected ticket");
        const handler = mgr.createWebSocketHandler("/call", ticketRes.ticket);
        const client = createFakeClientWs();
        await handler.onOpen?.(client.ws);

        const [sttWs, ttsWs] = outbound as [FakeOutboundWs, FakeOutboundWs];
        sttWs.emitOpen();
        sttWs.emitMessage(JSON.stringify({ type: "Connected" }));
        ttsWs.emitOpen();
        ttsWs.emitMessage(JSON.stringify({ type: "Connected" }));

        emitAgentEvent({ type: "run_start" });
        emitAgentEvent({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash" });

        // 手动点声波球打断（abort 先 resolve，随后 run_end 才到达）
        await handler.onMessage?.(JSON.stringify({ type: "interrupt", playedMs: 0 }), client.ws);
        await Promise.resolve();
        expect(abortSpy).toHaveBeenCalledWith("coder-1");

        const sentBeforeRunEnd = client.sent.length;
        emitAgentEvent({ type: "run_end" });
        const stateAfterRunEnd = client.sent
            .slice(sentBeforeRunEnd)
            .filter((x): x is string => typeof x === "string")
            .find((s) => s.includes('"state":"listening"'));
        expect(stateAfterRunEnd).toBeDefined();
        mgr.disposeAll();
    });

    it("stays in speaking & honors barge-in after Deepgram SpeechMetadata until browser reports playback_ended", async () => {
        const { ctx, outbound } = createVoiceTestCtx();
        const mgr = new VoiceCallManager(ctx);
        let emitAgentEvent: (ev: Record<string, unknown>) => void = () => {};
        mgr.attachSessionObserver("coder", {
            id: "coder-1",
            observe: (fn: (ev: Record<string, unknown>) => void) => {
                emitAgentEvent = fn;
                return () => {};
            },
        } as unknown as SessionObserverHandle);

        const ticketRes = await mgr.issueTicket("coder-1");
        if (!ticketRes.ok) throw new Error("expected ticket");
        const handler = mgr.createWebSocketHandler("/call", ticketRes.ticket);
        const client = createFakeClientWs();
        await handler.onOpen?.(client.ws);

        const [sttWs, ttsWs] = outbound as [FakeOutboundWs, FakeOutboundWs];
        sttWs.emitOpen();
        sttWs.emitMessage(JSON.stringify({ type: "Connected" }));
        ttsWs.emitOpen();
        ttsWs.emitMessage(JSON.stringify({ type: "Connected" }));

        emitAgentEvent({ type: "run_start" });
        emitAgentEvent({
            type: "message_end",
            entry: { model: [{ role: "assistant", content: [{ type: "text", text: "好的，这就为你详细介绍。" }] }] },
        });
        emitAgentEvent({ type: "run_end" });
        ttsWs.emitMessage(JSON.stringify({ type: "SpeechStarted" }));
        ttsWs.emitMessage(new Uint8Array([1, 2, 3, 4]));

        // Deepgram 合成完毕早于浏览器播放完毕：此时不得切回 listening
        const countBeforeMeta = client.sent.length;
        ttsWs.emitMessage(JSON.stringify({ type: "SpeechMetadata" }));
        const listeningEarly = client.sent
            .slice(countBeforeMeta)
            .filter((x): x is string => typeof x === "string")
            .some((s) => s.includes('"state":"listening"'));
        expect(listeningEarly).toBe(false);

        // 在浏览器余音播放期间用户开口 → 必须立即发 clear_audio 停播
        const countBeforeBarge = client.sent.length;
        sttWs.emitMessage(JSON.stringify({ type: "TurnInfo", event: "StartOfTurn", transcript: "停一下" }));
        const cleared = client.sent
            .slice(countBeforeBarge)
            .filter((x): x is string => typeof x === "string")
            .some((s) => s.includes('"type":"clear_audio"'));
        expect(cleared).toBe(true);

        // 下一轮播完且收到 playback_ended 后，正常收敛回 listening
        emitAgentEvent({ type: "run_start" });
        emitAgentEvent({
            type: "message_end",
            entry: { model: [{ role: "assistant", content: [{ type: "text", text: "好的。" }] }] },
        });
        emitAgentEvent({ type: "run_end" });
        ttsWs.emitMessage(JSON.stringify({ type: "SpeechStarted" }));
        ttsWs.emitMessage(new Uint8Array([5, 6]));
        ttsWs.emitMessage(JSON.stringify({ type: "SpeechMetadata" }));
        const countBeforeEnded = client.sent.length;
        await handler.onMessage?.(JSON.stringify({ type: "playback_ended" }), client.ws);
        const listeningAfterEnded = client.sent
            .slice(countBeforeEnded)
            .filter((x): x is string => typeof x === "string")
            .some((s) => s.includes('"state":"listening"'));
        expect(listeningAfterEnded).toBe(true);

        mgr.disposeAll();
    });

    it("flushes pre-tool narration before tool starts and waits for pending abort before submitting next prompt", async () => {
        let resolveAbort!: () => void;
        const { ctx, outbound, promptSpy, steerSpy } = createVoiceTestCtx();
        (ctx.sessions as unknown as { abort: () => Promise<void> }).abort = vi.fn(
            () => new Promise<void>((r) => { resolveAbort = r; }),
        );

        const mgr = new VoiceCallManager(ctx);
        let emitAgentEvent: (ev: Record<string, unknown>) => void = () => {};
        mgr.attachSessionObserver("coder", {
            id: "coder-1",
            observe: (fn: (ev: Record<string, unknown>) => void) => {
                emitAgentEvent = fn;
                return () => {};
            },
        } as unknown as SessionObserverHandle);

        const ticketRes = await mgr.issueTicket("coder-1");
        if (!ticketRes.ok) throw new Error("expected ticket");
        const handler = mgr.createWebSocketHandler("/call", ticketRes.ticket);
        const client = createFakeClientWs();
        await handler.onOpen?.(client.ws);

        const [sttWs, ttsWs] = outbound as [FakeOutboundWs, FakeOutboundWs];
        sttWs.emitOpen();
        sttWs.emitMessage(JSON.stringify({ type: "Connected" }));
        ttsWs.emitOpen();
        ttsWs.emitMessage(JSON.stringify({ type: "Connected" }));

        // 工具开跑前的无标点预告应立即送 TTS 并 Flush，同时不让 SpeechStarted 覆盖 tool_running
        emitAgentEvent({ type: "run_start" });
        emitAgentEvent({
            type: "message_start",
            message: { role: "assistant", content: [{ type: "text", text: "好的我先查下日志" }] },
        });
        emitAgentEvent({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash" });
        const ttsStrings = ttsWs.sent.filter((x): x is string => typeof x === "string");
        expect(ttsStrings.some((s) => s.includes("好的我先查下日志"))).toBe(true);
        expect(ttsStrings.some((s) => s.includes('"type":"Flush"'))).toBe(true);

        const countBeforeSpeechStart = client.sent.length;
        ttsWs.emitMessage(JSON.stringify({ type: "SpeechStarted" }));
        const overwroteTool = client.sent
            .slice(countBeforeSpeechStart)
            .filter((x): x is string => typeof x === "string")
            .some((s) => s.includes('"state":"speaking"'));
        expect(overwroteTool).toBe(false);

        // 工具结束后打断：abort 尚未 resolve 时用户立刻 EndOfTurn，应等待 abort 落定再调 prompt（不误走 steer）
        emitAgentEvent({ type: "tool_execution_end", toolCallId: "t1" });
        sttWs.emitMessage(JSON.stringify({ type: "TurnInfo", event: "StartOfTurn", transcript: "换个问题" }));
        sttWs.emitMessage(JSON.stringify({ type: "TurnInfo", event: "EndOfTurn", transcript: "换个问题" }));
        await Promise.resolve();
        expect(promptSpy).not.toHaveBeenCalled();
        expect(steerSpy).not.toHaveBeenCalled();

        resolveAbort();
        await new Promise((r) => setTimeout(r, 10));
        expect(promptSpy).toHaveBeenCalledWith("coder-1", "换个问题");

        // 同帧顺序：tool_execution_start 先于 message_end 到达时，message_end 应补发 Flush 并在 playback_ended 后从 thinking 收敛到 listening
        emitAgentEvent({ type: "run_start" });
        emitAgentEvent({ type: "tool_execution_start", toolCallId: "t2", toolName: "grep" });
        const flushCountBeforeMsgEnd = ttsWs.sent.filter((x) => typeof x === "string" && x.includes('"type":"Flush"')).length;
        emitAgentEvent({
            type: "message_end",
            entry: { model: [{ role: "assistant", content: [{ type: "text", text: "好的马上搜" }] }] },
        });
        const flushCountAfterMsgEnd = ttsWs.sent.filter((x) => typeof x === "string" && x.includes('"type":"Flush"')).length;
        expect(flushCountAfterMsgEnd).toBe(flushCountBeforeMsgEnd + 1);
        ttsWs.emitMessage(JSON.stringify({ type: "SpeechStarted" }));
        ttsWs.emitMessage(new Uint8Array([1, 2, 3, 4]));
        ttsWs.emitMessage(JSON.stringify({ type: "SpeechMetadata" }));
        emitAgentEvent({ type: "tool_execution_end", toolCallId: "t2" });
        emitAgentEvent({ type: "run_end" });
        const countBeforeDrain = client.sent.length;
        await handler.onMessage?.(JSON.stringify({ type: "playback_ended" }), client.ws);
        const recoveredFromThinking = client.sent
            .slice(countBeforeDrain)
            .filter((x): x is string => typeof x === "string")
            .some((s) => s.includes('"state":"listening"'));
        expect(recoveredFromThinking).toBe(true);

        mgr.disposeAll();
    });

    it("masks apiKey in GET/PUT /settings and preserves existing secret when masked value is sent back", async () => {
        const { ctx } = createVoiceTestCtx({ apiKey: "dg-super-secret-value" });
        const mgr = new VoiceCallManager(ctx);
        const app = createVoiceCallRoutes(ctx, mgr);

        const getRes = await app.request("/settings");
        const getEnv = (await getRes.json()) as { ok: boolean; payload: { apiKey: string; hasApiKey: boolean } };
        expect(getEnv.ok).toBe(true);
        const getJson = getEnv.payload;
        expect(getJson.hasApiKey).toBe(true);
        expect(getJson.apiKey).not.toBe("dg-super-secret-value");
        expect(getJson.apiKey).toContain("•");

        // 回传脱敏值修改音色 → 不覆盖原密钥
        const putRes = await app.request("/settings", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ apiKey: getJson.apiKey, voice: "flux-haoran-zh" }),
        });
        expect(putRes.status).toBe(200);
        expect((ctx.config.get<Record<string, unknown>>() ?? {}).apiKey).toBe("dg-super-secret-value");
        expect((ctx.config.get<Record<string, unknown>>() ?? {}).voice).toBe("flux-haoran-zh");

        // 含中文/空白的非法 API Key 应被 400 拦截，避免落盘后报 HTTP Authorization header 错误
        const badPut = await app.request("/settings", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ apiKey: "测试123456" }),
        });
        expect(badPut.status).toBe(400);
        const badTest = await app.request("/test", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ apiKey: "测试123456" }),
        });
        expect(badTest.status).toBe(400);
    });
});
