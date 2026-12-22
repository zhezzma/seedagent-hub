/**
 * index.ts — voice-call 扩展入口：
 * - 动态语音口语化 prompt section（仅在当前正通话的会话注入，非通话 0 开销）
 * - REST 路由：GET/PUT /settings、POST /test、POST /ticket
 * - 扩展私有 WS：/ws/extensions/voice-call/call?ticket=...（wsAuth: "custom"）
 * - sessionObserver 实时捕获 Agent 流式输出并推送给 Flux TTS
 */
import { Hono } from "hono";
import { defineExtension, section, type Extension } from "@earendil-works/pi-durable";
import {
    definePlugin,
    encodeSessionId,
    fail,
    reply,
    type ExtensionActivation,
    type ExtensionContext,
} from "@seedagent/sdk";
import { maskSecret, parseJsonBody, resolveMaskedSecret } from "../../shared/model-selection.js";
import { VoiceCallManager } from "./call-session.js";
import {
    clampInt,
    DEEPGRAM_ENDPOINTS,
    normalizeEndpoint,
    readConfig,
    strOr,
    validateApiKeyFormat,
    VOICE_PRESETS,
    type VoiceCallConfig,
} from "./config.js";
import { probeDeepgramConnection } from "./deepgram-client.js";

const VOICE_MODE_PROMPT = [
    "## 实时语音通话模式",
    "当前会话正在进行实时语音通话，你的文本回复会被实时合成为语音播报给用户：",
    "- 请使用自然、简洁的口语风格，先给核心结论，再按需补充要点；",
    "- 不要逐字念出代码、长路径、URL 或 Markdown 格式符号；需要展示的代码、命令、链接或表格仍照常写在回复中供用户看屏幕，口头只需简短概括即可。",
].join("\n");

let activeManager: VoiceCallManager | undefined;
let activeCtx: ExtensionContext | undefined;

export const extension: Extension = defineExtension({
    name: "voice-call",
    sections: [
        section(
            "voice-call-mode",
            async (input, context) => {
                if (!activeCtx || !activeManager) return undefined;
                if (!readConfig(activeCtx).voicePrompt) return undefined;
                const agentId = await activeCtx.sessions.readAgentId(input.read, context);
                if (!agentId) return undefined;
                const scopeId = await activeCtx.sessions.resolveSessionScopeId(
                    input.read,
                    input.conversationId,
                    context,
                );
                const sessionId = encodeSessionId(agentId, scopeId);
                return activeManager.isSessionInCall(sessionId) ? VOICE_MODE_PROMPT : undefined;
            },
            { tag: false },
        ),
    ],
});

function serializeSettings(cfg: VoiceCallConfig) {
    return {
        apiKey: maskSecret(cfg.apiKey),
        hasApiKey: Boolean(cfg.apiKey),
        endpoint: cfg.endpoint,
        listenModel: cfg.listenModel,
        language: cfg.language,
        voice: cfg.voice,
        autoInterrupt: cfg.autoInterrupt,
        voicePrompt: cfg.voicePrompt,
        idleTimeoutSec: cfg.idleTimeoutSec,
        maxSpeakChars: cfg.maxSpeakChars,
        presets: {
            endpoints: DEEPGRAM_ENDPOINTS,
            voices: VOICE_PRESETS,
        },
    };
}

export function createVoiceCallRoutes(ctx: ExtensionContext, manager: VoiceCallManager): Hono {
    const app = new Hono();

    app.get("/settings", (c) => reply(c, serializeSettings(readConfig(ctx))));

    app.put("/settings", async (c) => {
        const parsed = await parseJsonBody(c);
        if (!parsed.ok) return parsed.response;
        const prev = readConfig(ctx);
        const body = parsed.body;
        const nextApiKey = resolveMaskedSecret(body.apiKey, prev.apiKey);
        if (nextApiKey) {
            const keyErr = validateApiKeyFormat(nextApiKey);
            if (keyErr) return fail(c, keyErr, 400);
        }
        ctx.config.update((current) => ({
            ...current,
            apiKey: nextApiKey,
            endpoint: body.endpoint !== undefined ? normalizeEndpoint(body.endpoint) : prev.endpoint,
            listenModel: strOr(body.listenModel, prev.listenModel),
            language: strOr(body.language, prev.language),
            voice: strOr(body.voice, prev.voice),
            autoInterrupt: typeof body.autoInterrupt === "boolean" ? body.autoInterrupt : prev.autoInterrupt,
            voicePrompt: typeof body.voicePrompt === "boolean" ? body.voicePrompt : prev.voicePrompt,
            idleTimeoutSec: body.idleTimeoutSec !== undefined
                ? clampInt(body.idleTimeoutSec, prev.idleTimeoutSec, 0, 3600)
                : prev.idleTimeoutSec,
            maxSpeakChars: body.maxSpeakChars !== undefined
                ? clampInt(body.maxSpeakChars, prev.maxSpeakChars, 100, 4000)
                : prev.maxSpeakChars,
        }));
        return reply(c, serializeSettings(readConfig(ctx)));
    });

    app.post("/test", async (c) => {
        const prev = readConfig(ctx);
        let probeCfg = prev;
        // 允许在未点保存前直接拿当前表单草稿测试连通性
        if (c.req.header("content-type")?.includes("application/json")) {
            const parsed = await parseJsonBody(c);
            if (!parsed.ok) return parsed.response;
            const body = parsed.body;
            probeCfg = {
                ...prev,
                apiKey: body.apiKey !== undefined ? resolveMaskedSecret(body.apiKey, prev.apiKey) : prev.apiKey,
                endpoint: body.endpoint !== undefined ? normalizeEndpoint(body.endpoint) : prev.endpoint,
                listenModel: strOr(body.listenModel, prev.listenModel),
                language: strOr(body.language, prev.language),
                voice: strOr(body.voice, prev.voice),
            };
        }
        const result = await probeDeepgramConnection(ctx.host.createWebSocket, probeCfg);
        if (!result.ok) return fail(c, result.error, 400);
        return reply(c, { latencyMs: result.latencyMs });
    });

    app.post("/ticket", async (c) => {
        const parsed = await parseJsonBody(c);
        if (!parsed.ok) return parsed.response;
        const sessionId = typeof parsed.body.sessionId === "string" ? parsed.body.sessionId.trim() : "";
        if (!sessionId) return fail(c, "sessionId 必填", 400);
        const res = await manager.issueTicket(sessionId);
        if (!res.ok) return fail(c, res.error, res.status);
        return reply(c, { ticket: res.ticket, wsPath: res.wsPath });
    });

    return app;
}

export const activate = definePlugin((ctx: ExtensionContext): ExtensionActivation => {
    const manager = new VoiceCallManager(ctx);
    activeCtx = ctx;
    activeManager = manager;

    ctx.onDispose(() => {
        manager.disposeAll();
        if (activeManager === manager) activeManager = undefined;
        if (activeCtx === ctx) activeCtx = undefined;
    });

    return {
        extension,
        hooks: {
            "session.purge": ({ sessionId }) => {
                manager.endSessionCall(sessionId, "session_purged");
            },
            "server.stop": () => {
                manager.disposeAll();
            },
        },
        sessionObserver: (agentId, session) => manager.attachSessionObserver(agentId, session),
        server: {
            wsAuth: "custom",
            mountRoutes: (app, basePath) => {
                app.route(basePath, createVoiceCallRoutes(ctx, manager));
            },
            handleWebSocket: (upgradeCtx) =>
                manager.createWebSocketHandler(upgradeCtx.subPath, upgradeCtx.query.get("ticket")),
            onStop: async () => {
                manager.disposeAll();
            },
        },
    };
});
