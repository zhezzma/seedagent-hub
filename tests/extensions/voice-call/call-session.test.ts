import { describe, expect, it, vi } from "vitest";
import type {
    ExtensionContext,
    HostAuthPrincipal,
    ExtensionWebSocketSocket,
    OutboundWebSocketClient,
    SessionObserverHandle,
} from "@seedagent/sdk";
import { VoiceCallManager } from "@/extensions/voice-call/call-session.js";
import { readConfig } from "@/extensions/voice-call/config.js";
import {
    buildRuntimeVoiceInstruction,
    createVoiceCallRoutes,
    injectVoiceInstructionIntoMessages,
} from "@/extensions/voice-call/index.js";
import { isPureStopCommand, isVoiceHangupCommand } from "@/extensions/voice-call/voice-commands.js";
import {
    buildDeepgramAsrUrl,
    buildDeepgramTtsUrl,
    parseDeepgramLanguageHints,
} from "@/extensions/voice-call/providers/deepgram.js";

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

function createDefaultVoiceConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        asrEngine: "deepgram",
        ttsEngine: "deepgram",
        asrConfigs: {
            deepgram: {
                engine: "deepgram",
                apiKey: "dg-asr-secret-123456",
                endpoint: "api.deepgram.com",
                model: "flux-general-multi-v1.5",
                language: "zh-CN,en",
            },
        },
        ttsConfigs: {
            deepgram: {
                engine: "deepgram",
                apiKey: "dg-tts-secret-654321",
                endpoint: "api.deepgram.com",
                model: "",
                voice: "flux-lijuan-zh",
            },
        },
        ...overrides,
    };
}

const OWNER: HostAuthPrincipal = { kind: "owner" };
const DEVICE_A: HostAuthPrincipal = { kind: "device", id: "phone-a", label: "Phone A" };
const DEVICE_B: HostAuthPrincipal = { kind: "device", id: "phone-b", label: "Phone B" };

function createVoiceTestCtx(configInit?: Record<string, unknown>, rawConfig = false) {
    let cfg: Record<string, unknown> = rawConfig
        ? { ...(configInit ?? {}) }
        : createDefaultVoiceConfig(configInit);
    const outbound: FakeOutboundWs[] = [];
    const promptSpy = vi.fn(async (sessionId: string) => ({ sessionId, submission: { type: "input", status: "done", id: 1, conversationId: 1, entry: 2, answer: 3 } }));
    const steerSpy = vi.fn(async () => undefined);
    const abortSpy = vi.fn(async () => undefined);
    const ensureSpy = vi.fn(async () => ({ snapshot: () => ({ busy: false, runningTools: [], compacting: false }) }));
    const sessionDetails = new Map<string, { id: string; ownerExtensionId?: string }>([
        ["coder-1", { id: "coder-1" }],
        ["coder-2", { id: "coder-2" }],
        ["coder-3", { id: "coder-3" }],
        ["coder-team", { id: "coder-team", ownerExtensionId: "team-chat" }],
    ]);

    const revoked = new Set<string>();
    const watchers = new Map<string, Set<() => void>>();
    const isActive = (principal: HostAuthPrincipal) => principal.kind === "owner" || !revoked.has(principal.id);
    const revoke = (principal: HostAuthPrincipal) => {
        if (principal.kind === "owner") return;
        revoked.add(principal.id);
        for (const fn of [...(watchers.get(principal.id) ?? [])]) fn();
        watchers.delete(principal.id);
    };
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
            authPrincipal: (request: Request) => {
                const header = request.headers.get("authorization");
                const principal = header === "Bearer owner-fixture" ? OWNER : header === "Bearer device-a" ? DEVICE_A : header === "Bearer device-b" ? DEVICE_B : undefined;
                return principal && isActive(principal) ? principal : undefined;
            },
            isAuthPrincipalActive: isActive,
            onAuthPrincipalRevoked: (principal: HostAuthPrincipal, fn: () => void) => {
                if (principal.kind === "owner") return () => {};
                if (!isActive(principal)) { fn(); return () => {}; }
                const set = watchers.get(principal.id) ?? new Set();
                watchers.set(principal.id, set);
                set.add(fn);
                return () => { set.delete(fn); if (!set.size) watchers.delete(principal.id); };
            },
            createWebSocket: (url: string, opts?: { headers?: Record<string, string> }) => {
                const ws = new FakeOutboundWs(url, opts?.headers);
                outbound.push(ws);
                return ws;
            },
        },
    } as unknown as ExtensionContext;

    return { ctx, outbound, promptSpy, steerSpy, abortSpy, ensureSpy, revoke, watchers };
}

describe("voice tickets bind to authenticated, revocable device principals", () => {
    it("requires a real REST principal and rejects unused/redeemed tickets after revoke without disturbing the owner", async () => {
        const { ctx, revoke, watchers, outbound } = createVoiceTestCtx();
        const manager = new VoiceCallManager(ctx);
        const app = createVoiceCallRoutes(ctx, manager);
        const mint = (token?: string) => app.request("/ticket", {
            method: "POST", headers: { "content-type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) },
            body: JSON.stringify({ sessionId: "coder-1" }),
        });
        expect((await mint()).status).toBe(401);
        const ownerResponse = await mint("owner-fixture");
        expect(ownerResponse.status).toBe(200);
        expect(ownerResponse.headers.get("cache-control")).toBe("no-store");
        const owner = (await ownerResponse.json()).payload.ticket;
        const ownerWs = createFakeClientWs();
        await manager.createWebSocketHandler("/call", owner).onOpen?.(ownerWs.ws);
        const unused = (await (await mint("device-a")).json()).payload.ticket;
        const consumed = (await (await mint("device-b")).json()).payload.ticket;
        const late = manager.createWebSocketHandler("/call", consumed);
        revoke(DEVICE_A);
        revoke(DEVICE_B);
        expect((await mint("device-a")).status).toBe(401);
        const revokedWs = createFakeClientWs();
        await manager.createWebSocketHandler("/call", unused).onOpen?.(revokedWs.ws);
        expect(revokedWs.closed[0]?.code).toBe(4401);
        const lateWs = createFakeClientWs();
        await late.onOpen?.(lateWs.ws);
        expect(lateWs.closed[0]?.code).toBe(4401);
        expect(ownerWs.closed).toHaveLength(0);
        expect(manager.isSessionInCall("coder-1")).toBe(true);
        expect(outbound).toHaveLength(2);
        expect(watchers.size).toBe(0);
        manager.disposeAll();
    });

    it("checks authorization again after the awaited session lookup before minting", async () => {
        const { ctx, revoke } = createVoiceTestCtx();
        const deferred = Promise.withResolvers<Record<string, unknown> | undefined>();
        ctx.sessions.getSessionDetail = () => deferred.promise;
        const manager = new VoiceCallManager(ctx);
        const pending = manager.issueTicket("coder-1", DEVICE_A);
        revoke(DEVICE_A);
        deferred.resolve({ id: "coder-1" });
        expect(await pending).toMatchObject({ ok: false, status: 401 });
        manager.disposeAll();
    });

    it("revokes exactly that device's active call and ASR test, not other devices or shared Agent runs", async () => {
        const { ctx, revoke, watchers, abortSpy } = createVoiceTestCtx();
        const manager = new VoiceCallManager(ctx);
        const open = async (sid: string, principal: HostAuthPrincipal) => {
            const ticket = await manager.issueTicket(sid, principal);
            if (!ticket.ok) throw Error("fixture ticket failed");
            const client = createFakeClientWs();
            await manager.createWebSocketHandler("/call", ticket.ticket).onOpen?.(client.ws);
            return client;
        };
        const owner = await open("coder-1", OWNER);
        const phoneA = await open("coder-2", DEVICE_A);
        const phoneB = await open("coder-3", DEVICE_B);
        const app = createVoiceCallRoutes(ctx, manager);
        const asr = async (token: string) => {
            const response = await app.request("/test/asr/ticket", {
                method: "POST", headers: { "content-type": "application/json", Authorization: "Bearer " + token },
                body: JSON.stringify({}),
            });
            expect(response.status).toBe(200);
            return (await response.json()).payload.ticket as string;
        };
        const testA = createFakeClientWs();
        const activeA = manager.createWebSocketHandler("/test-asr", await asr("device-a"));
        await activeA.onOpen?.(testA.ws);
        const unusedA = await asr("device-a");
        const testB = createFakeClientWs();
        const activeB = manager.createWebSocketHandler("/test-asr", await asr("device-b"));
        await activeB.onOpen?.(testB.ws);
        expect(watchers.get("phone-a")?.size).toBe(2);
        expect(watchers.get("phone-b")?.size).toBe(2);
        revoke(DEVICE_A);
        expect(phoneA.closed[0]?.code).toBe(4401);
        expect(testA.closed[0]?.code).toBe(4401);
        expect(owner.closed).toHaveLength(0);
        expect(phoneB.closed).toHaveLength(0);
        expect(testB.closed).toHaveLength(0);
        expect(manager.isSessionInCall("coder-2")).toBe(false);
        expect(manager.isSessionInCall("coder-1")).toBe(true);
        expect(manager.isSessionInCall("coder-3")).toBe(true);
        expect(abortSpy).not.toHaveBeenCalled();
        const invalid = createFakeClientWs();
        await manager.createWebSocketHandler("/test-asr", unusedA).onOpen?.(invalid.ws);
        expect(invalid.closed[0]?.code).toBe(4401);
        expect(watchers.has("phone-a")).toBe(false);
        await activeB.onClose?.(1000, "", testB.ws);
        expect(watchers.get("phone-b")?.size).toBe(1);
        manager.disposeAll();
        expect(watchers.size).toBe(0);
    });
});

describe("voice-call config & Deepgram provider URL builders", () => {
    it("normalizes bare zh to zh-CN and builds Flux v2 ASR/TTS URLs", () => {
        expect(parseDeepgramLanguageHints("zh, en, auto")).toEqual(["zh-CN", "en"]);
        const stt = buildDeepgramAsrUrl({
            engine: "deepgram",
            apiKey: "k-asr",
            endpoint: "api.deepgram.com",
            model: "flux-general-multi-v1.5",
            language: "zh,en",
        });
        expect(stt.isFlux).toBe(true);
        expect(stt.url).toContain("wss://api.deepgram.com/v2/listen?");
        expect(stt.url).toContain("model=flux-general-multi-v1.5");
        expect(stt.url).toContain("language_hint=zh-CN");
        expect(stt.url).toContain("language_hint=en");

        const ttsUrl = buildDeepgramTtsUrl({
            engine: "deepgram",
            apiKey: "k-tts",
            endpoint: "api.deepgram.com",
            model: "",
            voice: "flux-lijuan-zh",
        });
        expect(ttsUrl).toBe("wss://api.deepgram.com/v2/speak?model=flux-lijuan-zh&encoding=linear16&sample_rate=24000");
    });

    it("ignores legacy flat apiKey and enforces separate ASR & TTS keys without fallback", async () => {
        // 仅存在旧扁平字段 apiKey：必须视为未配置，不兼容不回落
        const legacy = createVoiceTestCtx({ apiKey: "legacy-key-only", voice: "flux-haoran-zh" }, true);
        const parsed = readConfig(legacy.ctx);
        expect(parsed.asrConfigs.deepgram.apiKey).toBe("");
        expect(parsed.ttsConfigs.deepgram.apiKey).toBe("");
        const legacyMgr = new VoiceCallManager(legacy.ctx);
        const legacyTicket = await legacyMgr.issueTicket("coder-1", OWNER);
        expect(legacyTicket.ok).toBe(false);

        // 仅配了 ASR Key、未配 TTS Key：必须拒绝签发，不借用 ASR Key
        const partial = createVoiceTestCtx(
            {
                asrEngine: "deepgram",
                ttsEngine: "deepgram",
                asrConfigs: { deepgram: { engine: "deepgram", apiKey: "dg-asr-only" } },
                ttsConfigs: { deepgram: { engine: "deepgram", apiKey: "" } },
            },
            true,
        );
        const partialMgr = new VoiceCallManager(partial.ctx);
        const partialTicket = await partialMgr.issueTicket("coder-1", OWNER);
        expect(partialTicket.ok).toBe(false);
        if (!partialTicket.ok) {
            expect(partialTicket.error).toContain("TTS");
        }

        // 仅配了 TTS Key、未配 ASR Key：同样拒绝签发，不借用 TTS Key
        const ttsOnly = createVoiceTestCtx(
            {
                asrEngine: "deepgram",
                ttsEngine: "deepgram",
                asrConfigs: { deepgram: { engine: "deepgram", apiKey: "" } },
                ttsConfigs: { deepgram: { engine: "deepgram", apiKey: "dg-tts-only" } },
            },
            true,
        );
        const ttsOnlyMgr = new VoiceCallManager(ttsOnly.ctx);
        const ttsOnlyTicket = await ttsOnlyMgr.issueTicket("coder-1", OWNER);
        expect(ttsOnlyTicket.ok).toBe(false);
        if (!ttsOnlyTicket.ok) {
            expect(ttsOnlyTicket.error).toContain("ASR");
        }

        // ASR 有 Key、TTS 为空时调 /test/tts 必须 400（绝不跨侧借用 ASR Key）
        const partialApp = createVoiceCallRoutes(partial.ctx, partialMgr);
        const crossTestRes = await partialApp.request("/test/tts", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ engine: "deepgram", config: {}, text: "你好试听" }),
        });
        expect(crossTestRes.status).toBe(400);
    });
});

describe("VoiceCallManager full-duplex orchestration", () => {
    it("rejects custom-driver sessions and enforces single-use ticket", async () => {
        const { ctx } = createVoiceTestCtx();
        const mgr = new VoiceCallManager(ctx);

        const groupRes = await mgr.issueTicket("coder-team", OWNER);
        expect(groupRes.ok).toBe(false);

        const okRes = await mgr.issueTicket("coder-1", OWNER);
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

    it("uses isolated ASR/TTS keys, streams STT EndOfTurn to prompt, filters thinking, and protects running tools on barge-in", async () => {
        const { ctx, outbound, promptSpy, steerSpy, abortSpy } = createVoiceTestCtx();
        const mgr = new VoiceCallManager(ctx);

        let emitAgentEvent: (ev: Record<string, unknown>) => void = () => {};
        const observerHandle = {
            id: "coder-1",
            observe: (fn: (ev: Record<string, unknown>) => void) => {
                emitAgentEvent = fn;
                return () => {};
            },
        } as unknown as SessionObserverHandle;
        mgr.attachSessionObserver("coder", observerHandle);

        const ticketRes = await mgr.issueTicket("coder-1", OWNER);
        expect(ticketRes.ok).toBe(true);
        if (!ticketRes.ok) return;

        const handler = mgr.createWebSocketHandler("/call", ticketRes.ticket);
        const client = createFakeClientWs();
        await handler.onOpen?.(client.ws);

        expect(outbound).toHaveLength(2);
        const [sttWs, ttsWs] = outbound as [FakeOutboundWs, FakeOutboundWs];
        expect(sttWs.headers?.Authorization).toBe("Token dg-asr-secret-123456");
        expect(ttsWs.headers?.Authorization).toBe("Token dg-tts-secret-654321");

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
        expect(abortSpy).toHaveBeenCalledWith("coder-1", { preservePendingMessages: true });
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

        const ticketRes = await mgr.issueTicket("coder-1", OWNER);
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

    it("times out incomplete handshake even if the agent starts running", async () => {
        vi.useFakeTimers();
        const { ctx } = createVoiceTestCtx();
        const mgr = new VoiceCallManager(ctx);
        try {
            let emitAgentEvent: (ev: Record<string, unknown>) => void = () => {};
            mgr.attachSessionObserver("coder", {
                id: "coder-1",
                observe: (fn: typeof emitAgentEvent) => { emitAgentEvent = fn; return () => {}; },
            } as unknown as SessionObserverHandle);
            const ticketRes = await mgr.issueTicket("coder-1", OWNER);
            if (!ticketRes.ok) throw new Error("expected ticket");
            const client = createFakeClientWs();
            await mgr.createWebSocketHandler("/call", ticketRes.ticket).onOpen?.(client.ws);
            emitAgentEvent({ type: "run_start" });
            emitAgentEvent({ type: "tool_execution_start", toolCallId: "t1", toolName: "example" });
            await vi.advanceTimersByTimeAsync(15_000);
            expect(client.closed).toHaveLength(1);
            expect(client.sent.some(s => typeof s === "string" && s.includes("连接语音服务超时"))).toBe(true);
        } finally {
            mgr.disposeAll();
            vi.useRealTimers();
        }
    });

    it("preserves speaking state if ASR becomes ready and speech starts before TTS readiness", async () => {
        const { ctx, outbound } = createVoiceTestCtx();
        const mgr = new VoiceCallManager(ctx);
        try {
            const ticketRes = await mgr.issueTicket("coder-1", OWNER);
            if (!ticketRes.ok) throw new Error("expected ticket");
            const client = createFakeClientWs();
            await mgr.createWebSocketHandler("/call", ticketRes.ticket).onOpen?.(client.ws);
            const [sttWs, ttsWs] = outbound as [FakeOutboundWs, FakeOutboundWs];
            sttWs.emitOpen();
            sttWs.emitMessage(JSON.stringify({ type: "Connected" }));
            sttWs.emitMessage(JSON.stringify({ type: "TurnInfo", event: "StartOfTurn", transcript: "Hello" }));
            const beforeReady = client.sent.length;
            ttsWs.emitOpen();
            ttsWs.emitMessage(JSON.stringify({ type: "Connected" }));
            expect(client.sent.slice(beforeReady).some(s => typeof s === "string" && s.includes('"type":"ready"'))).toBe(true);
            const states = client.sent.filter((s): s is string => typeof s === "string" && s.includes('"type":"state"'));
            expect(JSON.parse(states.at(-1)!).state).toBe("user_speaking");
        } finally {
            mgr.disposeAll();
        }
    });

    it("uses running tool snapshot at connect and does not replay prior assistant text", async () => {
        const { ctx, outbound, abortSpy, steerSpy, ensureSpy } = createVoiceTestCtx();
        ensureSpy.mockResolvedValue({snapshot: () => ({busy: true, runningTools: [{toolCallId:"existing",toolName:"task"}], compacting: false, streamingText:"Already displayed."})} as any);
        const mgr = new VoiceCallManager(ctx);
        const ticketRes = await mgr.issueTicket("coder-1", OWNER);
        if (!ticketRes.ok) throw new Error("expected ticket");
        const handler = mgr.createWebSocketHandler("/call", ticketRes.ticket);
        const client = createFakeClientWs();
        await handler.onOpen?.(client.ws);
        const [sttWs,ttsWs] = outbound as [FakeOutboundWs,FakeOutboundWs];
        sttWs.emitOpen(); sttWs.emitMessage(JSON.stringify({type:"Connected"}));
        ttsWs.emitOpen(); ttsWs.emitMessage(JSON.stringify({type:"Connected"}));
        expect(client.sent.some(s=>typeof s==="string" && s.includes('"state":"tool_running"'))).toBe(true);
        expect(ttsWs.sent.some(s=>typeof s==="string" && s.includes("Already displayed."))).toBe(false);
        sttWs.emitMessage(JSON.stringify({type:"TurnInfo",event:"StartOfTurn",transcript:"new question"}));
        sttWs.emitMessage(JSON.stringify({type:"TurnInfo",event:"EndOfTurn",transcript:"new question"}));
        await Promise.resolve();
        expect(abortSpy).not.toHaveBeenCalled();
        expect(steerSpy).toHaveBeenCalledWith("coder-1","new question");
        mgr.disposeAll();
    });

    it("does not play a new run started while the user is speaking", async () => {
        const { ctx, outbound } = createVoiceTestCtx();
        const mgr = new VoiceCallManager(ctx);
        let emitAgentEvent: (ev: Record<string, unknown>) => void = () => {};
        mgr.attachSessionObserver("coder", {id:"coder-1",observe:(fn:typeof emitAgentEvent)=>{emitAgentEvent=fn;return ()=>{};}} as unknown as SessionObserverHandle);
        const ticketRes = await mgr.issueTicket("coder-1", OWNER);
        if (!ticketRes.ok) throw new Error("expected ticket");
        const handler = mgr.createWebSocketHandler("/call", ticketRes.ticket);
        const client = createFakeClientWs();
        await handler.onOpen?.(client.ws);
        const [sttWs,ttsWs] = outbound as [FakeOutboundWs,FakeOutboundWs];
        sttWs.emitOpen(); sttWs.emitMessage(JSON.stringify({type:"Connected"}));
        ttsWs.emitOpen(); ttsWs.emitMessage(JSON.stringify({type:"Connected"}));
        sttWs.emitMessage(JSON.stringify({type:"TurnInfo",event:"StartOfTurn",transcript:"Wait"}));
        emitAgentEvent({type:"run_start"});
        emitAgentEvent({type:"message_end",entry:{model:[{role:"assistant",content:[{type:"text",text:"Do not speak yet."}]}]}});
        expect(ttsWs.sent.some(s=>typeof s==="string" && s.includes("Do not speak yet."))).toBe(false);
        expect(client.sent.some(s=>typeof s==="string" && s.includes('"state":"user_speaking"'))).toBe(true);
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

        const ticketRes = await mgr.issueTicket("coder-1", OWNER);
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

        await handler.onMessage?.(JSON.stringify({ type: "interrupt", playedMs: 0 }), client.ws);
        await Promise.resolve();
        expect(abortSpy).toHaveBeenCalledWith("coder-1", { preservePendingMessages: true });

        const sentBeforeRunEnd = client.sent.length;
        emitAgentEvent({ type: "run_end" });
        const stateAfterRunEnd = client.sent
            .slice(sentBeforeRunEnd)
            .filter((x): x is string => typeof x === "string")
            .find((s) => s.includes('"state":"listening"'));
        expect(stateAfterRunEnd).toBeDefined();
        mgr.disposeAll();
    });

    it("stays in speaking & honors barge-in after SpeechMetadata until browser reports playback_ended", async () => {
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

        const ticketRes = await mgr.issueTicket("coder-1", OWNER);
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

        const countBeforeMeta = client.sent.length;
        ttsWs.emitMessage(JSON.stringify({ type: "SpeechMetadata" }));
        const listeningEarly = client.sent
            .slice(countBeforeMeta)
            .filter((x): x is string => typeof x === "string")
            .some((s) => s.includes('"state":"listening"'));
        expect(listeningEarly).toBe(false);

        const countBeforeBarge = client.sent.length;
        sttWs.emitMessage(JSON.stringify({ type: "TurnInfo", event: "StartOfTurn", transcript: "停一下" }));
        const cleared = client.sent
            .slice(countBeforeBarge)
            .filter((x): x is string => typeof x === "string")
            .some((s) => s.includes('"type":"clear_audio"'));
        expect(cleared).toBe(true);
        sttWs.emitMessage(JSON.stringify({ type: "TurnInfo", event: "EndOfTurn", transcript: "停一下" }));
        await Promise.resolve();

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

        const ticketRes = await mgr.issueTicket("coder-1", OWNER);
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

        emitAgentEvent({ type: "tool_execution_end", toolCallId: "t1" });
        sttWs.emitMessage(JSON.stringify({ type: "TurnInfo", event: "StartOfTurn", transcript: "换个问题" }));
        sttWs.emitMessage(JSON.stringify({ type: "TurnInfo", event: "EndOfTurn", transcript: "换个问题" }));
        await Promise.resolve();
        expect(promptSpy).not.toHaveBeenCalled();
        expect(steerSpy).not.toHaveBeenCalled();

        resolveAbort();
        await new Promise((r) => setTimeout(r, 10));
        expect(promptSpy).toHaveBeenCalledWith("coder-1", "换个问题");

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

    it("masks ASR/TTS apiKeys independently in GET/PUT /settings and supports separate /test/asr & /test/tts", async () => {
        const { ctx, outbound } = createVoiceTestCtx();
        const mgr = new VoiceCallManager(ctx);
        const app = createVoiceCallRoutes(ctx, mgr);

        const getRes = await app.request("/settings");
        const getEnv = (await getRes.json()) as {
            ok: boolean;
            payload: {
                asrEngine: string;
                ttsEngine: string;
                asrConfigs: { deepgram: { apiKey: string; hasApiKey: boolean } };
                ttsConfigs: { deepgram: { apiKey: string; hasApiKey: boolean } };
                providers: { asr: Array<{ id: string }>; tts: Array<{ id: string }> };
            };
        };
        expect(getEnv.ok).toBe(true);
        const p = getEnv.payload;
        expect(p.asrEngine).toBe("deepgram");
        expect(p.ttsEngine).toBe("deepgram");
        expect(p.asrConfigs.deepgram.hasApiKey).toBe(true);
        expect(p.ttsConfigs.deepgram.hasApiKey).toBe(true);
        expect(p.asrConfigs.deepgram.apiKey).toContain("•");
        expect(p.ttsConfigs.deepgram.apiKey).toContain("•");
        expect(p.providers.asr.map((x) => x.id)).toEqual(["deepgram"]);
        expect(p.providers.tts.map((x) => x.id)).toEqual(["deepgram"]);

        // 回传脱敏值并修改音色与模型 → 各自密钥互不覆盖
        const putRes = await app.request("/settings", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                asrEngine: "deepgram",
                ttsEngine: "deepgram",
                asrConfigs: {
                    deepgram: {
                        apiKey: p.asrConfigs.deepgram.apiKey,
                        model: "nova-3",
                    },
                },
                ttsConfigs: {
                    deepgram: {
                        apiKey: p.ttsConfigs.deepgram.apiKey,
                        voice: "flux-haoran-zh",
                    },
                },
            }),
        });
        expect(putRes.status).toBe(200);
        const saved = readConfig(ctx);
        expect(saved.asrConfigs.deepgram.apiKey).toBe("dg-asr-secret-123456");
        expect(saved.asrConfigs.deepgram.model).toBe("nova-3");
        expect(saved.ttsConfigs.deepgram.apiKey).toBe("dg-tts-secret-654321");
        expect(saved.ttsConfigs.deepgram.voice).toBe("flux-haoran-zh");

        // 非法 API Key、非字符串 apiKey 或未知引擎应 400 拒绝
        const badAsrPut = await app.request("/settings", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ asrConfigs: { deepgram: { apiKey: "测试123456" } } }),
        });
        expect(badAsrPut.status).toBe(400);

        const nonStringKeyPut = await app.request("/settings", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ asrConfigs: { deepgram: { apiKey: null } } }),
        });
        expect(nonStringKeyPut.status).toBe(400);
        expect(readConfig(ctx).asrConfigs.deepgram.apiKey).toBe("dg-asr-secret-123456");

        const badEnginePut = await app.request("/settings", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ ttsEngine: "unknown-engine" }),
        });
        expect(badEnginePut.status).toBe(400);

        // 独立测试 ASR（签发一次性测试票据 + 实时流式识别 + stop 收尾）
        const testAsrTicketRes = await app.request("/test/asr/ticket", {
            method: "POST",
            headers: { "content-type": "application/json", Authorization: "Bearer owner-fixture" },
            body: JSON.stringify({
                engine: "deepgram",
                config: { apiKey: p.asrConfigs.deepgram.apiKey, model: "flux-general-multi-v1.5" },
            }),
        });
        expect(testAsrTicketRes.status).toBe(200);
        const asrTicketEnv = (await testAsrTicketRes.json()) as {
            ok: boolean;
            payload: { ticket: string; wsPath: string };
        };
        expect(asrTicketEnv.payload.wsPath).toBe("/ws/extensions/voice-call/test-asr");

        const asrTestHandler = mgr.createWebSocketHandler("/test-asr", asrTicketEnv.payload.ticket);
        const asrClient = createFakeClientWs();
        await asrTestHandler.onOpen?.(asrClient.ws);

        const asrTestWs = outbound.at(-1)!;
        expect(asrTestWs.headers?.Authorization).toBe("Token dg-asr-secret-123456");
        asrTestWs.emitOpen();
        asrTestWs.emitMessage(JSON.stringify({ type: "Connected" }));
        expect(asrClient.sent.some((s) => typeof s === "string" && s.includes('"type":"ready"'))).toBe(true);

        const sampleMic = new Uint8Array([10, 20, 30, 40]);
        await asrTestHandler.onMessage?.(sampleMic, asrClient.ws);
        expect(asrTestWs.sent.some((x) => x instanceof Uint8Array && x.byteLength === 4)).toBe(true);

        asrTestWs.emitMessage(JSON.stringify({ type: "TurnInfo", event: "Update", transcript: "你好测试" }));
        expect(asrClient.sent.some((s) => typeof s === "string" && s.includes('"text":"你好测试"') && s.includes('"final":false'))).toBe(true);

        await asrTestHandler.onMessage?.(JSON.stringify({ type: "stop" }), asrClient.ws);
        expect(asrTestWs.sent.some((s) => typeof s === "string" && s.includes('"type":"ForceEndTurn"'))).toBe(true);
        asrTestWs.emitMessage(JSON.stringify({ type: "TurnInfo", event: "EndOfTurn", transcript: "你好测试成功" }));
        expect(asrClient.sent.some((s) => typeof s === "string" && s.includes('"text":"你好测试成功"') && s.includes('"final":true'))).toBe(true);
        expect(asrClient.sent.some((s) => typeof s === "string" && s.includes('"type":"done"'))).toBe(true);
        expect(asrClient.closed[0]?.code).toBe(1000);

        // 测试票据用完即焚，再次复用必须 4401 拒绝
        const reuseClient = createFakeClientWs();
        await mgr.createWebSocketHandler("/test-asr", asrTicketEnv.payload.ticket).onOpen?.(reuseClient.ws);
        expect(reuseClient.closed[0]?.code).toBe(4401);

        // 独立测试 TTS（使用新填草稿密钥真正合成音频并返回标准 WAV Base64）
        const testTtsPromise = app.request("/test/tts", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                engine: "deepgram",
                config: { apiKey: "dg-draft-tts-key", voice: "flux-wenjing-zh" },
                text: "你好，这是试听测试。",
            }),
        });
        await new Promise((r) => setTimeout(r, 0));
        const ttsSynthWs = outbound.at(-1)!;
        expect(ttsSynthWs.headers?.Authorization).toBe("Token dg-draft-tts-key");
        expect(ttsSynthWs.url).toContain("model=flux-wenjing-zh");
        ttsSynthWs.emitOpen();
        ttsSynthWs.emitMessage(JSON.stringify({ type: "Connected" }));
        expect(ttsSynthWs.sent.some((s) => typeof s === "string" && s.includes("你好，这是试听测试。"))).toBe(true);
        expect(ttsSynthWs.sent.some((s) => typeof s === "string" && s.includes('"type":"Flush"'))).toBe(true);
        ttsSynthWs.emitMessage(new Uint8Array([1, 2, 3, 4, 5, 6]));
        ttsSynthWs.emitMessage(JSON.stringify({ type: "SpeechMetadata" }));
        const testTtsRes = await testTtsPromise;
        expect(testTtsRes.status).toBe(200);
        const testTtsEnv = (await testTtsRes.json()) as {
            ok: boolean;
            payload: { audioBase64: string; mimeType: string; latencyMs: number };
        };
        expect(testTtsEnv.ok).toBe(true);
        expect(testTtsEnv.payload.mimeType).toBe("audio/wav");
        const wavBuf = Buffer.from(testTtsEnv.payload.audioBase64, "base64");
        expect(wavBuf.subarray(0, 4).toString("ascii")).toBe("RIFF");
        expect(wavBuf.readUInt32LE(4)).toBe(36 + 6);
        expect(wavBuf.subarray(8, 12).toString("ascii")).toBe("WAVE");
        expect(wavBuf.subarray(12, 16).toString("ascii")).toBe("fmt ");
        expect(wavBuf.readUInt16LE(20)).toBe(1); // PCM
        expect(wavBuf.readUInt16LE(22)).toBe(1); // mono
        expect(wavBuf.readUInt32LE(24)).toBe(24000); // sampleRate
        expect(wavBuf.readUInt16LE(34)).toBe(16); // bitsPerSample
        expect(wavBuf.subarray(36, 40).toString("ascii")).toBe("data");
        expect(wavBuf.readUInt32LE(40)).toBe(6);
        expect(Array.from(wavBuf.subarray(44))).toEqual([1, 2, 3, 4, 5, 6]);

        // Nova-3 ASR 测试：stop 发送 Finalize，不提前丢尾字，收到 speech_final 才返回 done
        const novaTicketRes = await app.request("/test/asr/ticket", {
            method: "POST",
            headers: { "content-type": "application/json", Authorization: "Bearer owner-fixture" },
            body: JSON.stringify({
                engine: "deepgram",
                config: { apiKey: p.asrConfigs.deepgram.apiKey, model: "nova-3" },
            }),
        });
        expect(novaTicketRes.status).toBe(200);
        const novaTicket = ((await novaTicketRes.json()) as { payload: { ticket: string } }).payload.ticket;
        const novaHandler = mgr.createWebSocketHandler("/test-asr", novaTicket);
        const novaClient = createFakeClientWs();
        await novaHandler.onOpen?.(novaClient.ws);
        const novaWs = outbound.at(-1)!;
        novaWs.emitOpen();
        novaWs.emitMessage(JSON.stringify({
            type: "Results",
            is_final: true,
            speech_final: false,
            channel: { alternatives: [{ transcript: "前半句" }] },
        }));
        await novaHandler.onMessage?.(JSON.stringify({ type: "stop" }), novaClient.ws);
        // 发 Finalize 后不应同步关闭，等待上游返回尾字
        expect(novaWs.sent.some((s) => typeof s === "string" && s.includes('"type":"Finalize"'))).toBe(true);
        expect(novaClient.closed.length).toBe(0);
        novaWs.emitMessage(JSON.stringify({
            type: "Results",
            is_final: true,
            speech_final: true,
            channel: { alternatives: [{ transcript: "后半句" }] },
        }));
        expect(novaClient.sent.some((s) => typeof s === "string" && s.includes("前半句 后半句") && s.includes('"final":true'))).toBe(true);
        expect(novaClient.sent.some((s) => typeof s === "string" && s.includes('"type":"done"'))).toBe(true);
        expect(novaClient.closed[0]?.code).toBe(1000);

        // Flux TTS 返回 NO_AUDIO_GENERATED 警告时快速失败，不空等超时
        const noAudioPromise = app.request("/test/tts", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ engine: "deepgram", config: { apiKey: "dg-draft-tts-key" }, text: "..." }),
        });
        await new Promise((r) => setTimeout(r, 0));
        const noAudioWs = outbound.at(-1)!;
        noAudioWs.emitOpen();
        noAudioWs.emitMessage(JSON.stringify({ type: "Connected" }));
        noAudioWs.emitMessage(JSON.stringify({ type: "Warning", code: "NO_AUDIO_GENERATED" }));
        expect((await noAudioPromise).status).toBe(400);

        // 0 字节音频（收到 SpeechMetadata 但无音频帧）应报 400
        const zeroAudioPromise = app.request("/test/tts", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ engine: "deepgram", config: { apiKey: "dg-draft-tts-key" }, text: "你好" }),
        });
        await new Promise((r) => setTimeout(r, 0));
        const zeroAudioWs = outbound.at(-1)!;
        zeroAudioWs.emitOpen();
        zeroAudioWs.emitMessage(JSON.stringify({ type: "Connected" }));
        zeroAudioWs.emitMessage(JSON.stringify({ type: "SpeechMetadata" }));
        expect((await zeroAudioPromise).status).toBe(400);

        // 空文本、超 300 字与非法密钥测试直接 400
        const emptyTextTts = await app.request("/test/tts", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ engine: "deepgram", config: { apiKey: "dg-draft-tts-key" }, text: "   " }),
        });
        expect(emptyTextTts.status).toBe(400);

        const tooLongTts = await app.request("/test/tts", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ engine: "deepgram", config: { apiKey: "dg-draft-tts-key" }, text: "测".repeat(301) }),
        });
        expect(tooLongTts.status).toBe(400);

        const badTtsTest = await app.request("/test/tts", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ engine: "deepgram", config: { apiKey: "含空格 123" }, text: "测试" }),
        });
        expect(badTtsTest.status).toBe(400);

        // disposeAll 正确关闭未结束的活跃 ASR 测试会话，且不影响其他隔离状态
        const danglingTicketRes = await app.request("/test/asr/ticket", {
            method: "POST",
            headers: { "content-type": "application/json", Authorization: "Bearer owner-fixture" },
            body: JSON.stringify({ engine: "deepgram", config: { apiKey: p.asrConfigs.deepgram.apiKey } }),
        });
        const danglingTicket = ((await danglingTicketRes.json()) as { payload: { ticket: string } }).payload.ticket;
        const danglingClient = createFakeClientWs();
        await mgr.createWebSocketHandler("/test-asr", danglingTicket).onOpen?.(danglingClient.ws);
        mgr.disposeAll();
        expect(danglingClient.closed.length).toBe(1);
    });

    it("matches pure stop & hangup voice commands strictly without false positives", () => {
        expect(isPureStopCommand("闭嘴！")).toBe(true);
        expect(isPureStopCommand("停一下。")).toBe(true);
        expect(isPureStopCommand("Stop!")).toBe(true);
        expect(isPureStopCommand("停一下，帮我查一下日志")).toBe(false);
        expect(isPureStopCommand("别说了，直接给代码")).toBe(false);

        expect(isVoiceHangupCommand("挂断电话。")).toBe(true);
        expect(isVoiceHangupCommand("结束通话")).toBe(true);
        expect(isVoiceHangupCommand("hang up!")).toBe(true);
        expect(isVoiceHangupCommand("hang-up")).toBe(true);
        expect(isVoiceHangupCommand("先不要挂断电话")).toBe(false);
    });

    it("injects voice instructions transiently into last user message without mutating original messages", () => {
        const instruction = buildRuntimeVoiceInstruction({
            voicePrompt: true,
            voicePromptText: "请用极简口语回答。",
            aiToolHangup: true,
        });
        expect(instruction).toContain("请用极简口语回答。");
        expect(instruction).toContain("end_voice_call");

        const originalString = [
            { role: "user", content: "第一句", timestamp: 1 },
            { role: "assistant", content: [{ type: "text", text: "好的" }], timestamp: 2 },
            { role: "user", content: "现在几点", timestamp: 3 },
        ] as unknown as Parameters<typeof injectVoiceInstructionIntoMessages>[0];

        const nextString = injectVoiceInstructionIntoMessages(originalString, instruction);
        expect(nextString).toBeDefined();
        expect(nextString).not.toBe(originalString);
        expect((originalString[2] as { content: string }).content).toBe("现在几点");
        expect((nextString![2] as { content: string }).content).toContain("<voice_call_runtime_instructions>");
        expect((nextString![2] as { content: string }).content).toContain("请用极简口语回答。");

        const originalBlocks = [
            { role: "user", content: [{ type: "text", text: "帮我看下" }], timestamp: 4 },
            { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: {} }], timestamp: 5 },
            { role: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 6 },
        ] as unknown as Parameters<typeof injectVoiceInstructionIntoMessages>[0];
        const nextBlocks = injectVoiceInstructionIntoMessages(originalBlocks, instruction);
        expect(nextBlocks).toBeDefined();
        expect((originalBlocks[0] as { content: unknown[] }).content.length).toBe(1);
        expect((nextBlocks![0] as { content: unknown[] }).content.length).toBe(2);
        expect(nextBlocks![2]).toBe(originalBlocks[2]);
    });

    it("silently absorbs pure stop commands during barge-in without invoking prompt, while forwarding real follow-ups", async () => {
        const { ctx, outbound, promptSpy } = createVoiceTestCtx();
        const mgr = new VoiceCallManager(ctx);
        let emitAgentEvent: (ev: Record<string, unknown>) => void = () => {};
        mgr.attachSessionObserver("coder", {
            id: "coder-1",
            observe: (fn: (ev: Record<string, unknown>) => void) => {
                emitAgentEvent = fn;
                return () => {};
            },
        } as unknown as SessionObserverHandle);

        const ticketRes = await mgr.issueTicket("coder-1", OWNER);
        if (!ticketRes.ok) throw new Error("expected ticket");
        const handler = mgr.createWebSocketHandler("/call", ticketRes.ticket);
        const client = createFakeClientWs();
        await handler.onOpen?.(client.ws);

        const [sttWs, ttsWs] = outbound as [FakeOutboundWs, FakeOutboundWs];
        sttWs.emitOpen();
        sttWs.emitMessage(JSON.stringify({ type: "Connected" }));
        ttsWs.emitOpen();
        ttsWs.emitMessage(JSON.stringify({ type: "Connected" }));

        // AI 正在朗读
        emitAgentEvent({ type: "run_start" });
        emitAgentEvent({
            type: "message_end",
            entry: { model: [{ role: "assistant", content: [{ type: "text", text: "下面为你详细展开说明。" }] }] },
        });
        emitAgentEvent({ type: "run_end" });
        ttsWs.emitMessage(JSON.stringify({ type: "SpeechStarted" }));
        ttsWs.emitMessage(new Uint8Array([1, 2, 3, 4]));

        // 用户打断并说“闭嘴” → 静默吸收，绝不调用 prompt
        sttWs.emitMessage(JSON.stringify({ type: "TurnInfo", event: "StartOfTurn", transcript: "闭嘴" }));
        sttWs.emitMessage(JSON.stringify({ type: "TurnInfo", event: "EndOfTurn", transcript: "闭嘴！" }));
        await new Promise((r) => setTimeout(r, 0));
        expect(promptSpy).not.toHaveBeenCalled();

        // 紧接着说真实指令 → 正常调用 prompt
        sttWs.emitMessage(JSON.stringify({ type: "TurnInfo", event: "EndOfTurn", transcript: "停一下，帮我查日志" }));
        await new Promise((r) => setTimeout(r, 0));
        expect(promptSpy).toHaveBeenCalledWith("coder-1", "停一下，帮我查日志");
        mgr.disposeAll();
    });

    it("supports direct voice-command hangup and AI tool hangup after farewell playback", async () => {
        // 1) 口令快捷挂断（0 LLM 往返）
        const t1 = createVoiceTestCtx({ voiceCommandHangup: true });
        const mgr1 = new VoiceCallManager(t1.ctx);
        const tk1 = await mgr1.issueTicket("coder-1", OWNER);
        if (!tk1.ok) throw new Error("expected ticket");
        const h1 = mgr1.createWebSocketHandler("/call", tk1.ticket);
        const c1 = createFakeClientWs();
        await h1.onOpen?.(c1.ws);
        const [stt1, tts1] = t1.outbound as [FakeOutboundWs, FakeOutboundWs];
        stt1.emitOpen();
        stt1.emitMessage(JSON.stringify({ type: "Connected" }));
        tts1.emitOpen();
        tts1.emitMessage(JSON.stringify({ type: "Connected" }));

        stt1.emitMessage(JSON.stringify({ type: "TurnInfo", event: "EndOfTurn", transcript: "挂断电话。" }));
        await new Promise((r) => setTimeout(r, 0));
        expect(t1.promptSpy).not.toHaveBeenCalled();
        expect(c1.closed.length).toBe(1);
        expect(c1.closed[0]?.reason).toBe("voice_command_hangup");

        // 2) 关闭口令挂断后，说“挂断电话”应正常发给 AI
        const t2 = createVoiceTestCtx({ voiceCommandHangup: false });
        const mgr2 = new VoiceCallManager(t2.ctx);
        let emit2: (ev: Record<string, unknown>) => void = () => {};
        mgr2.attachSessionObserver("coder", {
            id: "coder-1",
            observe: (fn: (ev: Record<string, unknown>) => void) => {
                emit2 = fn;
                return () => {};
            },
        } as unknown as SessionObserverHandle);
        const tk2 = await mgr2.issueTicket("coder-1", OWNER);
        if (!tk2.ok) throw new Error("expected ticket");
        const h2 = mgr2.createWebSocketHandler("/call", tk2.ticket);
        const c2 = createFakeClientWs();
        await h2.onOpen?.(c2.ws);
        const [stt2, tts2] = t2.outbound as [FakeOutboundWs, FakeOutboundWs];
        stt2.emitOpen();
        stt2.emitMessage(JSON.stringify({ type: "Connected" }));
        tts2.emitOpen();
        tts2.emitMessage(JSON.stringify({ type: "Connected" }));

        stt2.emitMessage(JSON.stringify({ type: "TurnInfo", event: "EndOfTurn", transcript: "挂断电话" }));
        await new Promise((r) => setTimeout(r, 0));
        expect(t2.promptSpy).toHaveBeenCalledWith("coder-1", "挂断电话");
        expect(c2.closed.length).toBe(0);

        // 3) AI 调用 end_voice_call 后：等告别语播放完毕再自动挂断
        emit2({ type: "run_start" });
        expect(mgr2.requestHangupAfterPlayback("coder-1")).toBe(true);
        emit2({
            type: "message_end",
            entry: { model: [{ role: "assistant", content: [{ type: "text", text: "好的，随时叫我，再见。" }] }] },
        });
        emit2({ type: "run_end" });
        tts2.emitMessage(JSON.stringify({ type: "SpeechStarted" }));
        tts2.emitMessage(new Uint8Array([9, 9, 9, 9]));
        tts2.emitMessage(JSON.stringify({ type: "SpeechMetadata" }));
        // 浏览器还在播放告别语，尚未挂断
        expect(c2.closed.length).toBe(0);

        // 浏览器播完上报 playback_ended → 立刻优雅挂断
        await h2.onMessage?.(JSON.stringify({ type: "playback_ended" }), c2.ws);
        expect(c2.closed.length).toBe(1);
        expect(c2.closed[0]?.reason).toBe("ai_tool_hangup");
        mgr2.disposeAll();
    });

    it("persists defaultDisplayMode, hangup toggles, and custom voicePromptText in /settings and exposes defaultDisplayMode in /ticket", async () => {
        const { ctx } = createVoiceTestCtx();
        const mgr = new VoiceCallManager(ctx);
        const app = createVoiceCallRoutes(ctx, mgr);

        const putRes = await app.request("/settings", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                defaultDisplayMode: "fullscreen",
                voiceCommandHangup: false,
                aiToolHangup: true,
                voicePrompt: true,
                voicePromptText: "请用一句话回复主人。",
            }),
        });
        expect(putRes.status).toBe(200);
        const saved = ((await putRes.json()) as {
            payload: {
                defaultDisplayMode: string;
                voiceCommandHangup: boolean;
                aiToolHangup: boolean;
                voicePromptText: string;
                defaultVoicePrompt: string;
            };
        }).payload;
        expect(saved.defaultDisplayMode).toBe("fullscreen");
        expect(saved.voiceCommandHangup).toBe(false);
        expect(saved.aiToolHangup).toBe(true);
        expect(saved.voicePromptText).toBe("请用一句话回复主人。");
        expect(saved.defaultVoicePrompt.length).toBeGreaterThan(10);

        const ticketRes = await app.request("/ticket", {
            method: "POST",
            headers: { "content-type": "application/json", Authorization: "Bearer owner-fixture" },
            body: JSON.stringify({ sessionId: "coder-1" }),
        });
        expect(ticketRes.status).toBe(200);
        const ticketBody = ((await ticketRes.json()) as { payload: { defaultDisplayMode: string } }).payload;
        expect(ticketBody.defaultDisplayMode).toBe("fullscreen");

        const badMode = await app.request("/settings", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ defaultDisplayMode: "popup" }),
        });
        expect(badMode.status).toBe(400);

        const badPrompt = await app.request("/settings", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ voicePromptText: 123 }),
        });
        expect(badPrompt.status).toBe(400);
    });

    it("cancels pending AI hangup when user interrupts farewell, deduplicates abort on pure stop, and forwards stop to steer during tool execution", async () => {
        const { ctx, outbound, abortSpy, steerSpy } = createVoiceTestCtx();
        const mgr = new VoiceCallManager(ctx);
        let emitAgentEvent: (ev: Record<string, unknown>) => void = () => {};
        mgr.attachSessionObserver("coder", {
            id: "coder-1",
            observe: (fn: (ev: Record<string, unknown>) => void) => {
                emitAgentEvent = fn;
                return () => {};
            },
        } as unknown as SessionObserverHandle);

        const tk = await mgr.issueTicket("coder-1", OWNER);
        if (!tk.ok) throw new Error("expected ticket");
        const h = mgr.createWebSocketHandler("/call", tk.ticket);
        const c = createFakeClientWs();
        await h.onOpen?.(c.ws);
        const [stt, tts] = outbound as [FakeOutboundWs, FakeOutboundWs];
        stt.emitOpen();
        stt.emitMessage(JSON.stringify({ type: "Connected" }));
        tts.emitOpen();
        tts.emitMessage(JSON.stringify({ type: "Connected" }));

        // 1) AI 安排播完告别语自动挂断，用户开口反悔插话 → 取消挂断，playback_ended 后仍保持通话
        emitAgentEvent({ type: "run_start" });
        expect(mgr.requestHangupAfterPlayback("coder-1")).toBe(true);
        emitAgentEvent({
            type: "message_end",
            entry: { model: [{ role: "assistant", content: [{ type: "text", text: "好的再见。" }] }] },
        });
        emitAgentEvent({ type: "run_end" });
        tts.emitMessage(JSON.stringify({ type: "SpeechStarted" }));
        tts.emitMessage(new Uint8Array([1, 2, 3, 4]));
        tts.emitMessage(JSON.stringify({ type: "SpeechMetadata" }));

        stt.emitMessage(JSON.stringify({ type: "TurnInfo", event: "StartOfTurn", transcript: "等等" }));
        await h.onMessage?.(JSON.stringify({ type: "playback_ended" }), c.ws);
        expect(c.closed.length).toBe(0);

        // 2) AI 文本生成中被“闭嘴”打断 → 只触发一次 abort，不重复 abort
        emitAgentEvent({ type: "run_start" });
        stt.emitMessage(JSON.stringify({ type: "TurnInfo", event: "StartOfTurn", transcript: "闭嘴" }));
        stt.emitMessage(JSON.stringify({ type: "TurnInfo", event: "EndOfTurn", transcript: "闭嘴" }));
        await new Promise((r) => setTimeout(r, 0));
        expect(abortSpy).toHaveBeenCalledTimes(1);
        emitAgentEvent({ type: "run_end" });

        // 3) 工具运行中且无语音播报时，用户说“停止” → 正常 steer 给 Agent，不静默吞掉
        emitAgentEvent({ type: "run_start" });
        emitAgentEvent({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash" });
        stt.emitMessage(JSON.stringify({ type: "TurnInfo", event: "EndOfTurn", transcript: "停止" }));
        await new Promise((r) => setTimeout(r, 0));
        expect(steerSpy).toHaveBeenCalledWith("coder-1", "停止");
        mgr.disposeAll();
    });
});
