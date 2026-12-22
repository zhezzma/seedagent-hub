/**
 * index.ts — voice-call 扩展入口：
 * - 动态语音口语化 prompt section（仅在当前正通话的会话注入，非通话 0 开销）
 * - REST 路由：GET/PUT /settings、POST /test/asr/ticket、POST /test/tts、POST /ticket
 * - 扩展私有 WS：/ws/extensions/voice-call/call（实时通话）与 /test-asr（设置页实时识别测试）
 * - sessionObserver 实时捕获 Agent 流式输出并推送给可插拔 TTS 引擎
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
import { clampInt, readConfig, type VoiceCallConfig } from "./config.js";
import {
    ASR_ENGINE_IDS,
    getAsrProvider,
    getTtsProvider,
    isAsrEngineId,
    isTtsEngineId,
    listAsrProviderMetas,
    listTtsProviderMetas,
    TTS_ENGINE_IDS,
} from "./providers/registry.js";
import type { AsrEngineConfig, AsrEngineId, TtsEngineConfig, TtsEngineId } from "./providers/types.js";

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

function asRecord(value: unknown): Record<string, unknown> | undefined {
    return value && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
}

function serializeSettings(cfg: VoiceCallConfig) {
    const asrConfigs = {} as Record<AsrEngineId, AsrEngineConfig & { hasApiKey: boolean }>;
    for (const id of ASR_ENGINE_IDS) {
        const entry = cfg.asrConfigs[id];
        asrConfigs[id] = {
            ...entry,
            apiKey: maskSecret(entry.apiKey),
            hasApiKey: Boolean(entry.apiKey),
        };
    }

    const ttsConfigs = {} as Record<TtsEngineId, TtsEngineConfig & { hasApiKey: boolean }>;
    for (const id of TTS_ENGINE_IDS) {
        const entry = cfg.ttsConfigs[id];
        ttsConfigs[id] = {
            ...entry,
            apiKey: maskSecret(entry.apiKey),
            hasApiKey: Boolean(entry.apiKey),
        };
    }

    return {
        asrEngine: cfg.asrEngine,
        ttsEngine: cfg.ttsEngine,
        asrConfigs,
        ttsConfigs,
        autoInterrupt: cfg.autoInterrupt,
        voicePrompt: cfg.voicePrompt,
        idleTimeoutSec: cfg.idleTimeoutSec,
        maxSpeakChars: cfg.maxSpeakChars,
        providers: {
            asr: listAsrProviderMetas(),
            tts: listTtsProviderMetas(),
        },
    };
}

/** 将单声道 16-bit signed linear PCM 封装为标准 RIFF WAV 字节流。 */
function encodePcm16ToWav(pcm: Uint8Array, sampleRate: number): Uint8Array {
    const numChannels = 1;
    const bitsPerSample = 16;
    const byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
    const blockAlign = (numChannels * bitsPerSample) / 8;
    const headerSize = 44;
    const out = new Uint8Array(headerSize + pcm.byteLength);
    const view = new DataView(out.buffer);

    const writeAscii = (offset: number, text: string) => {
        for (let i = 0; i < text.length; i++) out[offset + i] = text.charCodeAt(i);
    };
    writeAscii(0, "RIFF");
    view.setUint32(4, 36 + pcm.byteLength, true);
    writeAscii(8, "WAVE");
    writeAscii(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); // PCM
    view.setUint16(22, numChannels, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, byteRate, true);
    view.setUint16(32, blockAlign, true);
    view.setUint16(34, bitsPerSample, true);
    writeAscii(36, "data");
    view.setUint32(40, pcm.byteLength, true);
    out.set(pcm, headerSize);
    return out;
}

const MAX_TTS_PREVIEW_CHARS = 300;

export function createVoiceCallRoutes(ctx: ExtensionContext, manager: VoiceCallManager): Hono {
    const app = new Hono();

    app.get("/settings", (c) => reply(c, serializeSettings(readConfig(ctx))));

    app.put("/settings", async (c) => {
        const parsed = await parseJsonBody(c);
        if (!parsed.ok) return parsed.response;
        const prev = readConfig(ctx);
        const body = parsed.body;

        if (body.asrEngine !== undefined && !isAsrEngineId(body.asrEngine)) {
            return fail(c, `不支持的 ASR 引擎：${String(body.asrEngine)}`, 400);
        }
        if (body.ttsEngine !== undefined && !isTtsEngineId(body.ttsEngine)) {
            return fail(c, `不支持的 TTS 引擎：${String(body.ttsEngine)}`, 400);
        }

        const nextAsrEngine: AsrEngineId = isAsrEngineId(body.asrEngine) ? body.asrEngine : prev.asrEngine;
        const nextTtsEngine: TtsEngineId = isTtsEngineId(body.ttsEngine) ? body.ttsEngine : prev.ttsEngine;

        const submittedAsrMap = asRecord(body.asrConfigs);
        const nextAsrConfigs = {} as Record<AsrEngineId, AsrEngineConfig>;
        for (const id of ASR_ENGINE_IDS) {
            const provider = getAsrProvider(id);
            const prevEntry = prev.asrConfigs[id];
            const rawEntry = asRecord(submittedAsrMap?.[id]);
            if (rawEntry && rawEntry.apiKey !== undefined && typeof rawEntry.apiKey !== "string") {
                return fail(c, `ASR(${id}) apiKey 必须为字符串`, 400);
            }
            const resolvedKey = rawEntry && typeof rawEntry.apiKey === "string"
                ? resolveMaskedSecret(rawEntry.apiKey, prevEntry.apiKey)
                : prevEntry.apiKey;
            const normalized = provider.normalizeConfig(
                rawEntry ? { ...rawEntry, apiKey: resolvedKey } : undefined,
                prevEntry,
            );
            // 允许留空清空密钥，但填了非空密钥时严格校验格式
            if (normalized.apiKey) {
                const err = provider.validateConfig(normalized);
                if (err) return fail(c, err, 400);
            }
            nextAsrConfigs[id] = normalized;
        }

        const submittedTtsMap = asRecord(body.ttsConfigs);
        const nextTtsConfigs = {} as Record<TtsEngineId, TtsEngineConfig>;
        for (const id of TTS_ENGINE_IDS) {
            const provider = getTtsProvider(id);
            const prevEntry = prev.ttsConfigs[id];
            const rawEntry = asRecord(submittedTtsMap?.[id]);
            if (rawEntry && rawEntry.apiKey !== undefined && typeof rawEntry.apiKey !== "string") {
                return fail(c, `TTS(${id}) apiKey 必须为字符串`, 400);
            }
            const resolvedKey = rawEntry && typeof rawEntry.apiKey === "string"
                ? resolveMaskedSecret(rawEntry.apiKey, prevEntry.apiKey)
                : prevEntry.apiKey;
            const normalized = provider.normalizeConfig(
                rawEntry ? { ...rawEntry, apiKey: resolvedKey } : undefined,
                prevEntry,
            );
            if (normalized.apiKey) {
                const err = provider.validateConfig(normalized);
                if (err) return fail(c, err, 400);
            }
            nextTtsConfigs[id] = normalized;
        }

        // 直接写规范化后的新结构，不保留旧扁平字段
        const nextConfig: VoiceCallConfig = {
            asrEngine: nextAsrEngine,
            ttsEngine: nextTtsEngine,
            asrConfigs: nextAsrConfigs,
            ttsConfigs: nextTtsConfigs,
            autoInterrupt: typeof body.autoInterrupt === "boolean" ? body.autoInterrupt : prev.autoInterrupt,
            voicePrompt: typeof body.voicePrompt === "boolean" ? body.voicePrompt : prev.voicePrompt,
            idleTimeoutSec: body.idleTimeoutSec !== undefined
                ? clampInt(body.idleTimeoutSec, prev.idleTimeoutSec, 0, 3600)
                : prev.idleTimeoutSec,
            maxSpeakChars: body.maxSpeakChars !== undefined
                ? clampInt(body.maxSpeakChars, prev.maxSpeakChars, 100, 4000)
                : prev.maxSpeakChars,
        };
        ctx.config.update(() => nextConfig as unknown as Record<string, unknown>);
        return reply(c, serializeSettings(readConfig(ctx)));
    });

    app.post("/test/asr/ticket", async (c) => {
        const parsed = await parseJsonBody(c);
        if (!parsed.ok) return parsed.response;
        const prev = readConfig(ctx);
        const body = parsed.body;
        const engine = body.engine !== undefined ? body.engine : prev.asrEngine;
        if (!isAsrEngineId(engine)) {
            return fail(c, `不支持的 ASR 引擎：${String(engine)}`, 400);
        }
        const provider = getAsrProvider(engine);
        const prevEntry = prev.asrConfigs[engine];
        const rawEntry = asRecord(body.config);
        if (rawEntry && rawEntry.apiKey !== undefined && typeof rawEntry.apiKey !== "string") {
            return fail(c, `ASR(${engine}) apiKey 必须为字符串`, 400);
        }
        const resolvedKey = rawEntry && typeof rawEntry.apiKey === "string"
            ? resolveMaskedSecret(rawEntry.apiKey, prevEntry.apiKey)
            : prevEntry.apiKey;
        const probeCfg = provider.normalizeConfig(
            rawEntry ? { ...rawEntry, apiKey: resolvedKey } : undefined,
            prevEntry,
        );
        const res = manager.issueAsrTestTicket(engine, probeCfg);
        if (!res.ok) return fail(c, res.error, res.status);
        return reply(c, { ticket: res.ticket, wsPath: res.wsPath });
    });

    app.post("/test/tts", async (c) => {
        const parsed = await parseJsonBody(c);
        if (!parsed.ok) return parsed.response;
        const prev = readConfig(ctx);
        const body = parsed.body;
        const engine = body.engine !== undefined ? body.engine : prev.ttsEngine;
        if (!isTtsEngineId(engine)) {
            return fail(c, `不支持的 TTS 引擎：${String(engine)}`, 400);
        }
        const text = typeof body.text === "string" ? body.text.trim() : "";
        if (!text) return fail(c, "试听文本不能为空", 400);
        if (text.length > MAX_TTS_PREVIEW_CHARS) {
            return fail(c, `试听文本不能超过 ${MAX_TTS_PREVIEW_CHARS} 个字符`, 400);
        }

        const provider = getTtsProvider(engine);
        const prevEntry = prev.ttsConfigs[engine];
        const rawEntry = asRecord(body.config);
        if (rawEntry && rawEntry.apiKey !== undefined && typeof rawEntry.apiKey !== "string") {
            return fail(c, `TTS(${engine}) apiKey 必须为字符串`, 400);
        }
        const resolvedKey = rawEntry && typeof rawEntry.apiKey === "string"
            ? resolveMaskedSecret(rawEntry.apiKey, prevEntry.apiKey)
            : prevEntry.apiKey;
        const synthCfg = provider.normalizeConfig(
            rawEntry ? { ...rawEntry, apiKey: resolvedKey } : undefined,
            prevEntry,
        );
        const result = await provider.synthesize(ctx.host.createWebSocket, synthCfg, text);
        if (!result.ok) return fail(c, result.error, 400);

        const wav = encodePcm16ToWav(result.pcm, result.sampleRate);
        return reply(c, {
            audioBase64: Buffer.from(wav.buffer, wav.byteOffset, wav.byteLength).toString("base64"),
            mimeType: "audio/wav",
            latencyMs: result.latencyMs,
        });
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
