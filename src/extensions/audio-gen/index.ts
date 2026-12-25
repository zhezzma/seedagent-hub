/**
 * 通用多提供商声音生成扩展（三工具形态）：
 *
 * - `generate_sound`：同步生成音效、环境音、人声台词与简短背景音（ElevenLabs
 *   /v1/sound-generation、StepAudio /v1/audio/generate，契约见 ./providers/types.ts），
 *   秒级返回 /assets 音频地址；
 * - `generate_music`：异步后台生成完整歌曲与纯器乐音乐（StepMusic 等
 *   MusicTaskProvider），提交即返回，durable 轮询任务完成后注入 [音乐生成…] 回执
 *   （见 ./music-task.ts）；
 * - `generate_speech`：同步文字转语音（TTS，Fish Audio /v1/tts 等 SpeechProvider），
 *   秒级返回 /assets 音频地址。
 *
 * 生成音频持久化到 <agentDir>/sessions/<sessionId>/audio/
 * （与 image-gen / video-gen 平行），session 里只存 /assets url；session 物理清除
 * （purge）时级联删除音频目录，软删可恢复不删盘。无 image-gen 的漏图补发
 * 安全网（generated_image custom 面板是客户端图片专用面）：工具结果文本
 * 明确要求 LLM 把 /assets 地址以 Markdown 链接嵌入回复，交付面收敛在
 * assistant 文本里。
 */

import {
    defineExtension,
    defineTool,
    type ToolExecutionApi,
    type ToolRegistration,
} from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import { encodeSessionId, type ExtensionActivation, type ExtensionContext } from "@seedagent/sdk";

import {
    findMusicTaskProvider,
    findSoundProvider,
    findSpeechProvider,
    getMusicTaskProviders,
    getSoundProviders,
    getSpeechProviders,
} from "./providers/index.js";
import type { MusicTaskProvider, SoundGenerationRequest, SoundProvider, SpeechProvider } from "./providers/types.js";
import {
    buildMusicToolParams,
    buildSoundToolParams,
    buildSpeechToolParams,
    getProviderSettings,
    pickMusicProvider,
    pickProvider,
    pickSpeechProvider,
} from "./types.js";
import type { MusicToolParams, SoundToolParams, SpeechToolParams } from "./types.js";
import { saveSessionAudio } from "./audio-storage.js";
import {
    createMusicTaskSupport,
    MUSIC_REPORT_EVENT,
    MUSIC_REPORT_KIND,
    MUSIC_REPORT_QUEUE_PREFIX,
    MUSIC_STATE_EVENT,
} from "./music-task.js";
import { createMusicStopRoutes } from "./music-routes.js";
import { createAudioGenSettingsRoutes } from "./settings-routes.js";

async function resolveSessionId(
    ctx: ExtensionContext,
    api: ToolExecutionApi,
    context: Context,
): Promise<string> {
    const agentId = await ctx.sessions.readAgentId(api, context);
    if (!agentId) return "";
    const scopeId = await ctx.sessions.resolveSessionScopeId(api, api.conversationId, context);
    return encodeSessionId(agentId, scopeId);
}

// ============================================================
// 动态工具描述
// ============================================================

/** generate_sound 工具描述：仅列出同步声效/人声提供商（不烘焙配置状态）。 */
function buildSoundToolDescription(): string {
    const lines = [
        "通过配置的同步声音生成提供商生成音效、环境音、人声台词或简短背景音，同步保存音频并返回可访问的 /assets 地址。需要生成完整歌曲或纯器乐长音乐时请使用 generate_music 工具。",
        "",
        "可用提供商：",
    ];
    for (const provider of getSoundProviders()) {
        lines.push(`  - ${provider.id}（${provider.label}）：${provider.description}`);
    }
    lines.push("");
    lines.push("生成成功后，把返回的音频地址以 Markdown 链接（如 [🔊 播放](地址)）嵌入回复，让用户直接点击播放。");
    return lines.join("\n");
}

/** generate_music 工具描述：仅列出异步音乐提供商（不烘焙配置状态）。 */
function buildMusicToolDescription(): string {
    const lines = [
        "通过配置的异步音乐生成提供商生成结构化完整音乐（整首歌曲或纯器乐 BGM）。提交后台任务后立即返回（通常 1-3 分钟），生成完成后自动把 /assets 音频链接以 [音乐生成完成] 回执注入本会话。",
        "",
        "可用提供商：",
    ];
    for (const provider of getMusicTaskProviders()) {
        lines.push(`  - ${provider.id}（${provider.label}）：${provider.description}`);
    }
    lines.push("");
    lines.push("提交后不必等待，正常回应用户；收到后台 [音乐生成完成] 回执后，把回执中的音频地址以 Markdown 链接（如 [🔊 播放](地址)）嵌入回复，让用户直接点击播放。");
    return lines.join("\n");
}

/** generate_speech 工具描述：仅列出同步语音合成（TTS）提供商（不烘焙配置状态）。 */
function buildSpeechToolDescription(): string {
    const lines = [
        "通过配置的同步语音合成（TTS）提供商将文字合成为自然语音朗读，同步保存音频并返回可访问的 /assets 地址。需要生成音效/环境音/多角色剧本对白时请使用 generate_sound 工具；需要生成完整歌曲或纯器乐长音乐时请使用 generate_music 工具。",
        "",
        "可用提供商：",
    ];
    for (const provider of getSpeechProviders()) {
        lines.push(`  - ${provider.id}（${provider.label}）：${provider.description}`);
    }
    lines.push("");
    lines.push("合成成功后，把返回的音频地址以 Markdown 链接（如 [🔊 播放](地址)）嵌入回复，让用户直接点击播放。");
    return lines.join("\n");
}

/** 构造供 LLM 消费的声音生成结果：只报 provider 与地址；交付指引（Markdown 链接
 * 嵌入回复）常驻工具描述，不随每次结果重复——客户端会把回复里的音频链接就地
 * 升级为原生播放器。 */
function buildSoundToolResultText(summary: string, url: string | undefined): string {
    if (!url) {
        return `${summary} 音频未保存，无法向用户提供音频地址。`;
    }
    return [summary, url].join("\n");
}

// ============================================================
// 工具定义（官方 defineTool 直出）
// ============================================================

/**
 * generate_sound 工具（同步声效/人声）：会话面延迟解析——sessionId 自 api.conversationId
 * （身份文档解析，见 seed-docs.ts）；进度经 api.output/api.details；
 * 中止经 context.abortSignal 透传给上游 fetch。
 */
export function createGenerateSoundTool(ctx: ExtensionContext): ToolRegistration<ReturnType<typeof buildSoundToolParams>> {
    return defineTool({
        name: "generate_sound",
        deferred: true,
        description: buildSoundToolDescription(),
        parameters: buildSoundToolParams(),
        async execute(params: SoundToolParams, api: ToolExecutionApi, context: Context) {
            const signal = context.abortSignal;
            // prompt 与 scripts 至少其一（StepAudio 多角色场景可只交 scripts；ElevenLabs 只吃 prompt）
            // scripts / roles 逐条防御：defineTool 不做运行时 schema 校验，LLM 产出 null
            // 条目时不能让适配器抛晦涩的 TypeError（与 roles 侧的 filter 对称）
            const prompt = (params.prompt ?? "").trim();
            const scripts = (params.scripts ?? []).filter((s) => s && typeof s.text === "string" && s.text.trim());
            const roles = (params.roles ?? []).filter(
                (r): r is NonNullable<typeof r> => r != null && typeof r === "object",
            );
            if (!prompt && scripts.length === 0) {
                throw new Error("声音描述（prompt）或结构化台词（scripts）至少提供其一。");
            }
            // 对外 sessionId = 会话身份（存盘目录锚定 <agentDir>/sessions/<id>/audio/）；
            // 身份缺失回退空串，由 saveSessionAudio 的注入校验兜住（按保存失败反馈）
            const sessionId = await resolveSessionId(ctx, api, context);

            // ── 同步声效 provider 解析：显式指定优先；缺省走默认/随机（显式默认失效直接报错）──
            let provider: SoundProvider | undefined;
            const requestedProvider = typeof params.provider === "string" ? params.provider.trim() : "";
            if (requestedProvider) {
                provider = findSoundProvider(requestedProvider);
                if (!provider) {
                    const musicHint = findMusicTaskProvider(requestedProvider)
                        ? "（该提供商仅用于异步音乐生成，请改用 generate_music 工具）"
                        : "";
                    throw new Error(
                        `未知的声音提供商：${requestedProvider}${musicHint}。可用提供商：${getSoundProviders().map((p) => p.id).join(", ")}`,
                    );
                }
            } else {
                provider = pickProvider(ctx.config);
                if (!provider) {
                    throw new Error(
                        "未配置任何可用的声音提供商。请在「扩展管理 → 声音生成 → 设置」中为至少一个声效提供商（ElevenLabs / StepAudio）填写 API 密钥。",
                    );
                }
            }
            const settings = getProviderSettings(ctx.config, provider.id);
            if (!provider.isConfigured(settings)) {
                throw new Error(
                    `${provider.label}（${provider.id}）未配置 API 密钥，无法生成。请在「扩展管理 → 声音生成 → 设置」的 ${provider.label} 页填写。`,
                );
            }

            api.output(`正在通过 ${provider.label} 生成声音...`);
            await api.details({
                provider: provider.id,
                durationSeconds: params.durationSeconds,
                instruction: params.instruction,
            } as never, context);

            // ── 生成（provider 适配器负责请求组装与响应校验，错误面向用户可读）──
            const result = await provider.generate(
                {
                    prompt,
                    instruction: params.instruction,
                    durationSeconds: params.durationSeconds,
                    promptInfluence: params.promptInfluence,
                    loop: params.loop,
                    speed: params.speed,
                    volume: params.volume,
                    roles: roles.length > 0 ? roles : undefined,
                    scripts: scripts.length > 0 ? scripts : undefined,
                    pronunciationMap:
                        params.pronunciationMap && params.pronunciationMap.length > 0
                            ? { tone: params.pronunciationMap }
                            : undefined,
                },
                settings,
                signal,
            );

            // ── 存盘到 <agentDir>/sessions/<sessionId>/audio/，拿到 /assets url ──
            // 保存失败不中断工具（音频已生成，浪费可计），但错误原因透传给 LLM/用户
            // ——sessionId 非法（如 agent id 以 -/_ 开头拼出的会话 id 过不了注入校验）
            // 与磁盘写入异常的排障方向完全不同，笼统归因会误导。
            let saved: { absPath: string; url: string } | undefined;
            let saveError = "";
            try {
                saved = await saveSessionAudio(ctx.paths, result.data, result.ext, sessionId);
            } catch (error) {
                saveError = error instanceof Error ? error.message : String(error);
                ctx.log.warn(`[audio-gen] 音频保存失败: ${saveError}`);
            }

            const summary = saved
                ? `通过 ${provider.label} 生成声音成功。`
                : `通过 ${provider.label} 生成声音成功，但音频保存失败（${saveError}）。`;
            const toolResultText = buildSoundToolResultText(summary, saved?.url);

            return {
                output: [{ type: "text" as const, text: toolResultText }],
                details: {
                    provider: provider.id,
                    url: saved?.url,
                    mimeType: result.mimeType,
                    bytes: result.data.length,
                } as never,
            };
        },
    });
}

/**
 * generate_music 工具（异步音乐）：provider.submit 提交上游异步任务（同步 fetch，
 * 可被用户中止）→ 创建 MusicGenTask 后台任务（background:true，主会话 Esc/idle 不级联）
 * → 推送状态 → 立即返回。后台任务轮询到终态后把音频链接（或失败原因）以 [音乐生成…] 回执注入本会话。
 */
export function createGenerateMusicTool(
    ctx: ExtensionContext,
    music: ReturnType<typeof createMusicTaskSupport>,
): ToolRegistration<ReturnType<typeof buildMusicToolParams>> {
    return defineTool({
        name: "generate_music",
        deferred: true,
        description: buildMusicToolDescription(),
        parameters: buildMusicToolParams(),
        async execute(params: MusicToolParams, api: ToolExecutionApi, context: Context) {
            const prompt = (params.prompt ?? "").trim();
            if (!prompt) {
                throw new Error("音乐风格描述（prompt）不能为空。");
            }

            // ── 异步音乐 provider 解析：显式指定优先；缺省走默认/随机（显式默认失效直接报错）──
            let provider: MusicTaskProvider | undefined;
            const requestedProvider = typeof params.provider === "string" ? params.provider.trim() : "";
            if (requestedProvider) {
                provider = findMusicTaskProvider(requestedProvider);
                if (!provider) {
                    const soundHint = findSoundProvider(requestedProvider)
                        ? "（该提供商用于同步声效/人声生成，请改用 generate_sound 工具）"
                        : "";
                    throw new Error(
                        `未知的音乐提供商：${requestedProvider}${soundHint}。可用提供商：${getMusicTaskProviders().map((p) => p.id).join(", ")}`,
                    );
                }
            } else {
                provider = pickMusicProvider(ctx.config);
                if (!provider) {
                    throw new Error(
                        "未配置任何可用的音乐提供商。请在「扩展管理 → 声音生成 → 设置」中为音乐提供商（StepMusic）填写 API 密钥。",
                    );
                }
            }
            const settings = getProviderSettings(ctx.config, provider.id);
            if (!provider.isConfigured(settings)) {
                throw new Error(
                    `${provider.label}（${provider.id}）未配置 API 密钥。请在「扩展管理 → 声音生成 → 设置」的 ${provider.label} 页填写。`,
                );
            }

            // sessionId 是后台存盘的锚：提交前缺失直接报错（否则任务计费生成后存盘必失败）
            const sessionId = await resolveSessionId(ctx, api, context);
            if (!sessionId) {
                throw new Error("会话身份缺失，无法锚定音乐音频存盘目录，未提交生成任务。");
            }

            // 提交（同步）：本地预校验（lyrics/instrumental 互斥、采样参数、参考音频等，provider 自带中文错误）
            const { taskId } = await provider.submit(
                {
                    prompt,
                    lyrics: params.lyrics,
                    instrumental: params.instrumental,
                    temperature: params.temperature,
                    topP: params.topP,
                    topK: params.topK,
                    repetitionPenalty: params.repetitionPenalty,
                    maxTokens: params.maxTokens,
                    lyricsRewrite: params.lyricsRewrite,
                    disableCaptionRewrite: params.disableCaptionRewrite,
                    referenceAudioPath: params.referenceAudioPath,
                    referenceTask: params.referenceTask as SoundGenerationRequest["referenceTask"],
                },
                settings,
                context.abortSignal,
            );

            // durable 后台任务：轮询 + 存盘 + 回执注入全在任务相内（重启可续跑）
            await api.commit(
                (tx) =>
                    tx.createTask(
                        music.MusicGenTask,
                        { provider: provider.id, taskId, sessionId, caption: prompt },
                        { ownership: { kind: "conversation" }, background: true },
                    ),
                context,
            );

            // 提交成功即推 working（推送线；快线在主 run SSE 内必达，终态时任务相内再推）
            try {
                const musics = await api.commit(
                    async (tx) => await music.collectMusicStatusFromTx(tx, api.conversationId),
                    context,
                );
                music.emitMusicState(sessionId, musics);
            } catch {
                // 展示面增强，best effort：attach 快照线兑底
            }

            return {
                output: [
                    {
                        type: "text" as const,
                        text: [
                            `音乐生成任务已提交到 ${provider.label} 后台（完整歌曲通常 1-3 分钟）。`,
                            "后台完成后会自动把音频链接注入本会话；期间正常回应用户、聊其他话题，不必等待；用户询问进度时如实说明在后台生成中，并告知可在输入框上方的音乐状态条查看进度或停止任务。",
                            "未收到后台完成消息前，不要声称音乐已生成或已失败。",
                        ].join(""),
                    },
                ],
                details: { provider: provider.id, taskId, background: true },
            };
        },
    });
}

/**
 * generate_speech 工具（同步语音合成 TTS）：会话面延迟解析、进度经 api.output/api.details、
 * 中止经 context.abortSignal 透传给上游 fetch，复用 saveSessionAudio 与结果文本。
 */
export function createGenerateSpeechTool(ctx: ExtensionContext): ToolRegistration<ReturnType<typeof buildSpeechToolParams>> {
    return defineTool({
        name: "generate_speech",
        deferred: true,
        description: buildSpeechToolDescription(),
        parameters: buildSpeechToolParams(),
        async execute(params: SpeechToolParams, api: ToolExecutionApi, context: Context) {
            const text = typeof params.text === "string" ? params.text.trim() : "";
            if (!text) {
                throw new Error("要合成语音的文本（text）不能为空。");
            }
            if (params.voice !== undefined && params.voice !== null && typeof params.voice !== "string") {
                throw new Error("音色 ID（voice）必须是字符串。");
            }
            const voice = typeof params.voice === "string" ? params.voice.trim() || undefined : undefined;
            const sessionId = await resolveSessionId(ctx, api, context);

            // ── 同步语音 provider 解析（与 generate_sound 对称；未知时给跨工具提示）──
            let provider: SpeechProvider | undefined;
            const requestedProvider = typeof params.provider === "string" ? params.provider.trim() : "";
            if (requestedProvider) {
                provider = findSpeechProvider(requestedProvider);
                if (!provider) {
                    const hint = findSoundProvider(requestedProvider)
                        ? "（该提供商用于同步声效/人声生成，请改用 generate_sound 工具）"
                        : findMusicTaskProvider(requestedProvider)
                          ? "（该提供商用于异步音乐生成，请改用 generate_music 工具）"
                          : "";
                    throw new Error(
                        `未知的语音提供商：${requestedProvider}${hint}。可用提供商：${getSpeechProviders().map((p) => p.id).join(", ")}`,
                    );
                }
            } else {
                provider = pickSpeechProvider(ctx.config);
                if (!provider) {
                    const labels = getSpeechProviders().map((p) => p.label).join(" / ");
                    throw new Error(
                        `未配置任何可用的语音提供商。请在「扩展管理 → 声音生成 → 设置」中为至少一个语音提供商（${labels}）填写 API 密钥。`,
                    );
                }
            }

            const settings = getProviderSettings(ctx.config, provider.id);
            if (!provider.isConfigured(settings)) {
                throw new Error(
                    `${provider.label}（${provider.id}）未配置 API 密钥，无法生成。请在「扩展管理 → 声音生成 → 设置」的 ${provider.label} 页填写。`,
                );
            }

            api.output(`正在通过 ${provider.label} 合成语音...`);
            await api.details({ provider: provider.id, voice } as never, context);

            const result = await provider.generate(
                {
                    text,
                    voice,
                    speed: params.speed,
                    volumeDb: params.volumeDb,
                    temperature: params.temperature,
                    topP: params.topP,
                },
                settings,
                context.abortSignal,
                (...args) => ctx.host.createWebSocket(...args),
            );

            let saved: { absPath: string; url: string } | undefined;
            let saveError = "";
            try {
                saved = await saveSessionAudio(ctx.paths, result.data, result.ext, sessionId);
            } catch (error) {
                saveError = error instanceof Error ? error.message : String(error);
                ctx.log.warn(`[audio-gen] 语音保存失败: ${saveError}`);
            }

            const summary = saved
                ? `通过 ${provider.label} 合成语音成功。`
                : `通过 ${provider.label} 合成语音成功，但音频保存失败（${saveError}）。`;
            return {
                output: [{ type: "text" as const, text: buildSoundToolResultText(summary, saved?.url) }],
                details: {
                    provider: provider.id,
                    url: saved?.url,
                    mimeType: result.mimeType,
                    bytes: result.data.length,
                } as never,
            };
        },
    });
}

// 音频目录（<agentDir>/sessions/<id>/audio/）随核心会话目录统一在 purge 时由
// 核心 session-attachments.ts 的 session-data-cleanup 钩子整删，此处不再重复注册。

export function activate(ctx: ExtensionContext): ExtensionActivation {
    const music = createMusicTaskSupport(ctx);
    return {
        extension: defineExtension({
            name: "audio-gen",
            tools: [
                createGenerateSoundTool(ctx),
                createGenerateMusicTool(ctx, music),
                createGenerateSpeechTool(ctx),
            ],
            tasks: [music.MusicGenTask],
        }),
        contributions: {
            displayableKinds: [MUSIC_REPORT_KIND],
            protectedQueuePrefixes: [MUSIC_REPORT_QUEUE_PREFIX],
            eventSources: [music.snapshotSource],
            eventNames: [MUSIC_STATE_EVENT, MUSIC_REPORT_EVENT],
        },
        server: {
            mountRoutes: (app, basePath) => {
                app.route(basePath, createAudioGenSettingsRoutes(ctx));
                app.route(basePath, createMusicStopRoutes(music.stopMusicTask));
            },
        },
    };
}
