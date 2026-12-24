/**
 * index.ts — voice-call 扩展入口：
 * - GenerationTask.beforeRequest 零污染运行时提示注入（仅当前正通话会话生效，不落盘、不破坏 Prompt Cache）
 * - end_voice_call 工具（开启 AI 语义挂断时，允许模型在自然告别语播报完毕后优雅挂断）
 * - REST 路由：GET/PUT /settings、POST /test/asr/ticket、POST /test/tts、POST /ticket
 * - 扩展私有 WS：/ws/extensions/voice-call/call（实时通话）与 /test-asr（设置页实时识别测试）
 * - sessionObserver 实时捕获 Agent 流式输出并推送给可插拔 TTS 引擎
 */
import { Hono } from "hono";
import type { Context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import {
    defineExtension,
    defineTool,
    GenerationTask,
    hook,
    type Extension,
    type HookApi,
    type ToolExecutionApi,
} from "@earendil-works/pi-durable";
import {
    definePlugin,
    encodeSessionId,
    fail,
    reply,
    type ExtensionActivation,
    type ExtensionContext,
} from "@seedagent/sdk";
import { Type } from "typebox";
import { maskSecret, parseJsonBody, resolveMaskedSecret } from "../../shared/model-selection.js";
import { VoiceCallManager } from "./call-session.js";
import {
    clampInt,
    DEFAULT_VOICE_PROMPT,
    isVoiceDisplayMode,
    normalizeVoicePromptText,
    readConfig,
    type VoiceCallConfig,
} from "./config.js";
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

const AI_TOOL_HANGUP_HINT =
    "挂断能力：当用户明确表示要结束通话、挂断或告别离开时，先调用 end_voice_call 工具，再用简短自然的一句告别语回复；系统会在告别语播报完成后自动挂断。";

let activeManager: VoiceCallManager | undefined;
let activeCtx: ExtensionContext | undefined;

async function resolveSessionId(
    ctx: ExtensionContext,
    api: HookApi | ToolExecutionApi,
    context: Context,
): Promise<string> {
    const agentId = await ctx.sessions.readAgentId(api, context);
    if (!agentId) return "";
    const scopeId = await ctx.sessions.resolveSessionScopeId(api, api.conversationId, context);
    return encodeSessionId(agentId, scopeId);
}

/** 组装单次 LLM 请求的临时语音提示文本（仅在通话期间生效，不写入持久化历史）。 */
export function buildRuntimeVoiceInstruction(cfg: Pick<VoiceCallConfig, "voicePrompt" | "voicePromptText" | "aiToolHangup">): string {
    const parts: string[] = [];
    if (cfg.voicePrompt) {
        const promptText = cfg.voicePromptText.trim();
        if (promptText) parts.push(promptText);
    }
    if (cfg.aiToolHangup) {
        parts.push(AI_TOOL_HANGUP_HINT);
    }
    return parts.join("\n\n");
}

/**
 * 将运行时语音提示临时附加到最后一条 user 消息尾部（拷贝修改，不污染原数组与落库内容）。
 * 附加在末尾 user 消息而非修改 system prompt，可保持前面所有历史消息与系统段的 Prompt Cache 完整命中。
 */
export function injectVoiceInstructionIntoMessages(messages: readonly Message[], instruction: string): Message[] | undefined {
    const trimmed = instruction.trim();
    if (!trimmed || messages.length === 0) return undefined;

    let lastUserIdx = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i]?.role === "user") {
            lastUserIdx = i;
            break;
        }
    }
    if (lastUserIdx < 0) return undefined;

    const target = messages[lastUserIdx];
    if (!target || target.role !== "user") return undefined;

    const block = `<voice_call_runtime_instructions>\n${trimmed}\n</voice_call_runtime_instructions>`;
    const nextContent = typeof target.content === "string"
        ? `${target.content}\n\n${block}`
        : Array.isArray(target.content)
            ? [...target.content, { type: "text" as const, text: `\n\n${block}` }]
            : target.content;

    const nextMessages = messages.slice();
    nextMessages[lastUserIdx] = { ...target, content: nextContent };
    return nextMessages;
}

const voiceCallPromptHook = hook(GenerationTask, {
    beforeRequest(request: { messages: readonly Message[] }, api: HookApi, context: Context) {
        // 同步快路径：无活跃通话时 0 异步开销、0 内存分配
        if (!activeCtx || !activeManager || !activeManager.hasActiveCalls()) return undefined;
        const ctx = activeCtx;
        const manager = activeManager;
        return (async () => {
            try {
                const sessionId = await resolveSessionId(ctx, api, context);
                if (!sessionId || !manager.isSessionInCall(sessionId)) return undefined;
                const instruction = buildRuntimeVoiceInstruction(readConfig(ctx));
                if (!instruction) return undefined;
                const nextMessages = injectVoiceInstructionIntoMessages(request.messages, instruction);
                return nextMessages ? { messages: nextMessages } : undefined;
            } catch (err) {
                ctx.log.warn(
                    `voice-call beforeRequest prompt injection failed: ${err instanceof Error ? err.message : String(err)}`,
                );
                return undefined;
            }
        })();
    },
});

const endVoiceCallTool = defineTool({
    name: "end_voice_call",
    description:
        "结束当前会话正在进行的实时语音通话。仅当当前处于语音通话中且用户明确表达要挂断、结束通话或告别离开时调用；调用后请用一句简短的告别语回复，系统会在播报完毕后自动挂断。",
    parameters: Type.Object({
        reason: Type.Optional(Type.String({ description: "简短说明挂断原因（可选）" })),
    }),
    async execute(_params, api, context) {
        if (!activeCtx || !activeManager) {
            return {
                output: [{ type: "text" as const, text: "语音通话服务当前未就绪，无需挂断。" }],
            };
        }
        const cfg = readConfig(activeCtx);
        if (!cfg.aiToolHangup) {
            return {
                output: [{ type: "text" as const, text: "当前设置未启用 AI 语义挂断，请提醒用户手动挂断或使用语音挂断口令。" }],
            };
        }
        const sessionId = await resolveSessionId(activeCtx, api, context);
        if (!sessionId || !activeManager.requestHangupAfterPlayback(sessionId)) {
            return {
                output: [{ type: "text" as const, text: "当前会话未处于实时语音通话中，无需挂断。" }],
            };
        }
        return {
            output: [
                {
                    type: "text" as const,
                    text: "已安排在本次回复语音播报结束后自动挂断通话。请用简短自然的一句告别语结束（不要再展开长内容）。",
                },
            ],
        };
    },
});

export const extension: Extension = defineExtension({
    name: "voice-call",
    tools: [endVoiceCallTool],
    hooks: [voiceCallPromptHook],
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
        defaultDisplayMode: cfg.defaultDisplayMode,
        autoInterrupt: cfg.autoInterrupt,
        voiceCommandHangup: cfg.voiceCommandHangup,
        aiToolHangup: cfg.aiToolHangup,
        voicePrompt: cfg.voicePrompt,
        voicePromptText: cfg.voicePromptText,
        defaultVoicePrompt: DEFAULT_VOICE_PROMPT,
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
        if (body.defaultDisplayMode !== undefined && !isVoiceDisplayMode(body.defaultDisplayMode)) {
            return fail(c, `不支持的默认显示形态：${String(body.defaultDisplayMode)}`, 400);
        }
        if (body.voicePromptText !== undefined && typeof body.voicePromptText !== "string") {
            return fail(c, "voicePromptText 必须为字符串", 400);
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
            defaultDisplayMode: isVoiceDisplayMode(body.defaultDisplayMode)
                ? body.defaultDisplayMode
                : prev.defaultDisplayMode,
            autoInterrupt: typeof body.autoInterrupt === "boolean" ? body.autoInterrupt : prev.autoInterrupt,
            voiceCommandHangup: typeof body.voiceCommandHangup === "boolean"
                ? body.voiceCommandHangup
                : prev.voiceCommandHangup,
            aiToolHangup: typeof body.aiToolHangup === "boolean" ? body.aiToolHangup : prev.aiToolHangup,
            voicePrompt: typeof body.voicePrompt === "boolean" ? body.voicePrompt : prev.voicePrompt,
            voicePromptText: body.voicePromptText !== undefined
                ? normalizeVoicePromptText(body.voicePromptText, "")
                : prev.voicePromptText,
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
        c.header("Cache-Control", "no-store");
        const principal = ctx.host.authPrincipal(c.req.raw);
        if (!principal || !ctx.host.isAuthPrincipalActive(principal)) return fail(c, "Unauthorized", 401);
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
        const res = manager.issueAsrTestTicket(engine, probeCfg, principal);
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
        c.header("Cache-Control", "no-store");
        const principal = ctx.host.authPrincipal(c.req.raw);
        if (!principal || !ctx.host.isAuthPrincipalActive(principal)) return fail(c, "Unauthorized", 401);
        const parsed = await parseJsonBody(c);
        if (!parsed.ok) return parsed.response;
        const sessionId = typeof parsed.body.sessionId === "string" ? parsed.body.sessionId.trim() : "";
        if (!sessionId) return fail(c, "sessionId 必填", 400);
        const res = await manager.issueTicket(sessionId, principal);
        if (!res.ok) return fail(c, res.error, res.status);
        return reply(c, {
            ticket: res.ticket,
            wsPath: res.wsPath,
            defaultDisplayMode: res.defaultDisplayMode,
        });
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
