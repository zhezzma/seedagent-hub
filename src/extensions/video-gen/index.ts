/**
 * video-gen 扩展（pi-durable 官方形态）：generate_video 工具按注册表渠道路由。
 *
 * 「provider/model 参数 → 渠道 + 配置切片」由 selectVideoProvider（./types.ts）
 * 完成，校验与提交委托所选渠道（./providers/），素材按渠道 materialLimits 本地
 * 预校验。当前注册渠道：MiniMax 视频生成 V2（MiniMax-H3 系列）。generate_video
 * 同步上传素材并创建上游任务后立即返回；durable 轮询任务 VideoGenTask
 * （seed.video.video-gen，见 ./video-task.ts）每 10 秒按 input.provider 找渠道
 * 查询上游，成功后流式下载存盘并把 [视频生成完成] 回执注入会话。
 *
 * 生成视频持久化到 <agentDir>/sessions/<sessionId>/video/（与 audio-gen 的
 * <agentDir>/sessions/<sessionId>/audio/ 平行），session 里只存 /assets url；session 物理清除
 * （purge）时级联删除视频目录，软删可恢复不删盘。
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
    buildToolParams,
    selectVideoProvider,
    truncateCaption,
} from "./types.js";
import type { ToolParams } from "./types.js";
import { getVideoProviders } from "./providers/index.js";
import type { LocalMaterial, LocalMaterials, MaterialKind } from "./providers/types.js";
import { resolveMaterial } from "./materials.js";
import {
    createVideoTaskSupport,
    VIDEO_REPORT_EVENT,
    VIDEO_REPORT_KIND,
    VIDEO_REPORT_QUEUE_PREFIX,
    VIDEO_STATE_EVENT,
} from "./video-task.js";
import { createVideoStopRoutes } from "./video-routes.js";
import { createVideoGenSettingsRoutes } from "./settings-routes.js";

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
// 工具描述
// ============================================================

/** 工具描述：公共段（三种模式 / 素材地址形式 / 用户附图标注 / /assets/agents/<agentId>/sessions/<sid>/video/
 *  复用 / 后台异步语义，渠道无关）+ 可用提供商逐行能力说明 + 按各渠道
 *  materialLimits 与 materialRules 生成的素材规格行。
 *  不烘焙「已配置/未配置」状态：描述在扩展装载时生成，热改配置后重启前会陈旧；
 *  apiKey 缺失时 execute 阶段有清晰的报错引导。 */
function buildToolDescription(): string {
    const providers = getVideoProviders();
    const providerLines = providers.map((p) => `  - ${p.id}（${p.label}）：${p.description}`);
    // 素材规格行：格式白名单与单文件上限由 materialLimits 生成（MB = maxBytes / 1024 / 1024），
    // 未声明的类别写「不支持」；数量/互斥规则用渠道自己的 materialRules
    const materialLines = providers.map((p) => {
        const fmt = (kind: MaterialKind, label: string): string => {
            const limit = p.materialLimits[kind];
            return limit ? `${label} ${limit.exts.join("/")} ≤${limit.maxBytes / 1024 / 1024}MB` : `不支持${label}素材`;
        };
        return `  - ${p.label}：${fmt("image", "图片")}；${fmt("video", "视频")}；${fmt("audio", "音频")}；${p.materialRules}`;
    });
    return [
        "生成视频并返回可访问的 /assets 播放地址。三种模式：",
        "  - 文生视频：只给 prompt；",
        "  - 图生视频：firstFrame（可加 lastFrame）让指定画面动起来；",
        "  - 多模态参考生视频：referenceImages / referenceVideos / referenceAudios 组合，保持角色、风格、动作或声音一致性。",
        "",
        "素材地址支持三种形式：/assets/... 地址、磁盘绝对路径、工作区相对路径（与 @相对路径 语义一致）。用户发在输入框的附图会以 [用户附图：/assets/...] 标注出现在消息里，需要把该图交给本工具时直接使用标注里的地址；之前生成的 /assets/agents/<agentId>/sessions/<sid>/video/... 成片也可直接作为参考视频传入。",
        "",
        "可用提供商：",
        ...providerLines,
        "",
        "素材格式与数量（按提供商）：",
        ...materialLines,
        "",
        "后台异步：提交后立即返回（分钟级任务，不必等待）；完成后把回执中的播放链接以 Markdown 链接嵌入回复交付给用户；未收到后台完成回执前，不要声称视频已生成或已失败。",
    ].join("\n");
}

// ============================================================
// 工具定义（官方 defineTool 直出）
// ============================================================

/**
 * generate_video 工具：会话面延迟解析——sessionId 自 api.conversationId（身份
 * 文档解析）；进度经 api.output；中止经 context.abortSignal 透传给渠道提交。
 * 提交流程：渠道选择（含未注册/未配置报错）→ 渠道校验归一 → 素材本地解析
 * （全部先于联网）→ 渠道提交（上传 + 创建任务）→ 登记 durable 后台任务 →
 * 推 working → 立即返回。
 */
export function createGenerateVideoTool(
    ctx: ExtensionContext,
    video: ReturnType<typeof createVideoTaskSupport>,
): ToolRegistration<ReturnType<typeof buildToolParams>> {
    return defineTool({
        name: "generate_video",
        deferred: true,
        description: buildToolDescription(),
        parameters: buildToolParams(),
        async execute(params: ToolParams, api: ToolExecutionApi, context: Context) {
            // 1. sessionId 是后台存盘的锚（下载落盘目录 <agentDir>/sessions/<id>/video/）：
            //    提交前缺失直接报错——上游任务计费生成后存盘必失败
            const sessionId = await resolveSessionId(ctx, api, context);
            if (!sessionId) {
                throw new Error("会话身份缺失，无法锚定视频存盘目录，未提交生成任务。");
            }

            // 2. 渠道选择（provider 显式 → model 反查 → 默认渠道/已配置渠道随机；
            //    未注册与未配置密钥在此报中文错，不发请求）
            const { provider, settings } = selectVideoProvider(ctx.config, params);

            // 3. 渠道业务校验 + 归一（模型档位/比例规则/数量上限/字段类型，中文报错）
            const request = provider.validate(params, settings);

            // 4. 素材本地解析：全部地址先过本地校验（按渠道 materialLimits 校验
            //    扩展名/存在性/大小上限），任一无效整体报错——不产生半截上传。
            //    工作区相对路径按会话 cwd 解析（与客户端 @相对路径 语义一致）；
            //    /assets/... 与绝对路径按各自规则。
            const cwd = api.env?.cwd ?? process.cwd();
            const materials: LocalMaterials = {
                referenceImages: [],
                referenceVideos: [],
                referenceAudios: [],
            };
            const resolveSingle = (kind: MaterialKind, address: string | undefined): LocalMaterial | undefined => {
                if (address === undefined) return undefined;
                return resolveMaterial(ctx.host.media, address, kind, cwd, provider.materialLimits);
            };
            materials.firstFrame = resolveSingle("image", request.firstFrame);
            materials.lastFrame = resolveSingle("image", request.lastFrame);
            for (const address of request.referenceImages) {
                materials.referenceImages.push(resolveMaterial(ctx.host.media, address, "image", cwd, provider.materialLimits));
            }
            for (const address of request.referenceVideos) {
                materials.referenceVideos.push(resolveMaterial(ctx.host.media, address, "video", cwd, provider.materialLimits));
            }
            for (const address of request.referenceAudios) {
                materials.referenceAudios.push(resolveMaterial(ctx.host.media, address, "audio", cwd, provider.materialLimits));
            }
            const materialCount =
                (materials.firstFrame !== undefined ? 1 : 0) + (materials.lastFrame !== undefined ? 1 : 0) +
                materials.referenceImages.length + materials.referenceVideos.length + materials.referenceAudios.length;

            // 5. 渠道提交：素材逐个上传（方式由渠道决定）→ 创建上游任务（可被用户中止）
            if (materialCount > 0) {
                api.output(`正在上传 ${materialCount} 个素材...`);
            }
            const { taskId } = await provider.submit(request, materials, settings, context.abortSignal);

            // 6. durable 后台任务登记（轮询 + 下载 + 回执注入全在任务相内，重启可续跑；
            //    输入含 provider：后台任务据此找渠道查询/取消）。
            //    上游任务已创建（可能已计费）：登记失败必须带上游 taskId 重新抛出，
            //    便于人工按 taskId 向上游追查已计费任务
            try {
                await api.commit(
                    (tx) =>
                        tx.createTask(
                            video.VideoGenTask,
                            {
                                taskId,
                                sessionId,
                                caption: truncateCaption(request.prompt),
                                model: request.model,
                                provider: provider.id,
                            },
                            { ownership: { kind: "conversation" }, background: true },
                        ),
                    context,
                );
            } catch (error) {
                throw new Error(
                    `上游任务 ${taskId} 已创建但本地登记失败：${error instanceof Error ? error.message : String(error)}`,
                );
            }

            // 7. 提交成功即推 working（推送线；快线在主 run SSE 内必达，终态时任务相内再推）
            try {
                const videos = await api.commit(
                    async (tx) => await video.collectVideoStatusFromTx(tx, api.conversationId),
                    context,
                );
                video.emitVideoState(sessionId, videos);
            } catch {
                // 展示面增强，best effort：attach 快照线兑底
            }

            // 8. 提交文本：后台异步语义（LLM 据此不阻塞、不提前声称完成）
            const text = [
                `视频生成任务已提交到 ${provider.label}（${request.model}，${request.resolution}，${request.duration} 秒）。视频生成通常需要几分钟到十几分钟；后台完成后会自动把视频链接注入本会话，期间正常回应用户、不必等待；用户询问进度时如实说明在后台生成中，并告知可在输入框上方的视频状态条查看进度或停止任务（能否在上游取消取决于提供商，见工具描述）。未收到后台完成消息前，不要声称视频已生成或已失败。`,
                // 图生视频显式传了 ratio：提示已忽略，避免 LLM 误以为比例生效
                ...(request.ratioIgnored ? ["图生视频比例由输入图片决定，ratio 已忽略。"] : []),
            ].join("\n");

            return {
                output: [{ type: "text" as const, text }],
                details: {
                    taskId,
                    model: request.model,
                    resolution: request.resolution,
                    duration: request.duration,
                    mode: request.mode,
                    background: true,
                    provider: provider.id,
                } as never,
            };
        },
    });
}

// 视频目录（<agentDir>/sessions/<id>/video/）随核心会话目录统一在 purge 时由
// 核心 session-attachments.ts 的 session-data-cleanup 钩子整删，此处不再重复注册。

export function activate(ctx: ExtensionContext): ExtensionActivation {
    const video = createVideoTaskSupport(ctx);
    return {
        extension: defineExtension({
            name: "video-gen",
            tools: [createGenerateVideoTool(ctx, video)],
            tasks: [video.VideoGenTask],
        }),
        contributions: {
            displayableKinds: [VIDEO_REPORT_KIND],
            protectedQueuePrefixes: [VIDEO_REPORT_QUEUE_PREFIX],
            eventSources: [video.snapshotSource],
            eventNames: [VIDEO_STATE_EVENT, VIDEO_REPORT_EVENT],
        },
        server: {
            mountRoutes: (app, basePath) => {
                app.route(basePath, createVideoGenSettingsRoutes(ctx));
                app.route(basePath, createVideoStopRoutes(video.stopVideoTask));
            },
        },
    };
}
