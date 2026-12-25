import { defineExtension, defineTool, GenerationTask, hook, section, type ConversationId, type DocumentReader, type Extension, type HookApi, type ToolExecutionApi, type ToolRegistration } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import type { ImageContent, ImagesContext, Message, Models } from "@earendil-works/pi-ai";
import {
    decodeSessionId,
    definePlugin,
    encodeSessionId,
    type ExtensionActivation,
    type ExtensionContext,
    type SessionObserverHandle,
} from "@seedagent/sdk";

import { getImageGenContext, setImageGenContext } from "./ctx.js";
import {
    buildToolParams,
    findModelEntry,
    getDefaultContextTurns,
    getModelEntryId,
    getModels,
    pickRandomModel,
} from "./types.js";
import type { ToolParams, ModelEntry } from "./types.js";

import { saveSessionImage } from "./image-storage.js";
import {
    compressForUpstream,
    getAgentImageCompressionConfig,
    type ImageCompressionConfig,
} from "./image-compress.js";
import { viewImageToolDefinition, executeViewImage } from "./view-image.js";
import { buildImageToolResultText, buildImageReplyPolicy } from "./tool-result.js";

import { findRegisteredImageEntry, registerImageGenAdapters } from "./images-adapters.js";
import type { ImageGenCallOptions } from "./images-adapters.js";
import { buildImageModel } from "./model-resolve.js";
import { createImageGenSettingsRoutes } from "./settings-routes.js";

async function encodeSessionIdFromConversationId(
    read: DocumentReader,
    conversationId: ConversationId,
    context: Context,
): Promise<string | undefined> {
    const ctx = getImageGenContext();
    const owner = await ctx.sessions.readAgentId(read, context);
    if (!owner) return undefined;
    const scopeId = await ctx.sessions.resolveSessionScopeId(read, conversationId, context);
    return encodeSessionId(owner, scopeId);
}

// ============================================================
// 会话接线面（引擎上下文免锁缝：调度线上下文只消费引擎/文档 API）
// ============================================================

/** 会话分支条目（gemini-chat / openai-chat 的 contextTurns 消费面）。引擎上下文
 *  免锁读缝：api.conversationId 是本次 run 所在分支（权威，免停靠指针解析）；
 *  agentId 经 SeedAgentIdentity 身份文档解析——全程不经 sessionOps.ensure（防
 *  调度线上下文回穿拿激活锁与换柄 close→join 互等成环，2026-10-11 gamer 楔死
 *  根因之二，修复 F2）。 */
async function getBranchEntries(api: ToolExecutionApi, context: Context): Promise<readonly unknown[] | undefined> {
    const ctx = getImageGenContext();
    try {
        const agentId = await ctx.sessions.readAgentId(api, context);
        if (!agentId) return undefined;
        return await ctx.sessions.branchEntries(agentId, api.conversationId);
    } catch (error) {
        ctx.log.warn(`[image-gen] 会话分支条目读取失败（contextTurns 上下文将缺省）: ${error instanceof Error ? error.message : String(error)}`);
        return undefined;
    }
}

async function postGeneratedImageFallback(sessionId: string, conversationId: string, data: unknown): Promise<void> {
    const ref = decodeSessionId(sessionId);
    if (!ref) throw new Error(`[image-gen] 补发收到非法 sessionId: ${sessionId}`);
    await getImageGenContext().sessions.postCustomEntry(ref.agentId, Number(conversationId) as ConversationId, "generated_image", data as never);
}

// ============================================================
// 生成调度（pi-ai Models 正门：目录解析 ImageModel → api.models.generateImages 自动 auth）
// ============================================================

/**
 * 把生成调用发到 pi-ai Models 正门：自持构造 ImageModel（扩展注册表
 * findRegisteredImageEntry + 目录 provider 经 buildImageModel 做 baseUrl 双级解析，
 * 见 model-resolve.ts），组装 ImagesContext/options 契约后调
 * api.models.generateImages——Models.generateImages 只校验 model.type / 按
 * model.provider 查注册表，不依赖目录条目，auth 由 Models.applyAuth 自动解析。
 *
 * 扩展条目不进全局目录（目录注入会与 models.json 同 id 用户条目在 GET /api/models
 * 里叠加成两条，管理页 v-for :key 撞车）；生图调用的模型解析由本扩展自持完成。
 *
 * 错误语义：Models.generateImages never rejects（错误经 stopReason/errorMessage 返回，
 * 上游契约）；本函数对 stopReason !== "stop" 一律 throw——包括 aborted，返回空数组会把
 * “用户中止”变成“成功但 0 图”的语义漂移（框架靠 throw + abortSignal 归类 interrupted）。
 */
async function dispatchGenerate(
    models: Models,
    modelEntry: ModelEntry,
    params: ToolParams,
    branch: readonly unknown[] | undefined,
    signal: AbortSignal | undefined,
    inputImages: Array<{ data: string; mimeType: string }> = [],
    sessionId?: string,
    compressionConfig?: ImageCompressionConfig,
): Promise<Array<{ data: string; mimeType: string }>> {
    const entry = findRegisteredImageEntry(modelEntry.provider, modelEntry.model);
    const provider = entry ? models.getProvider(modelEntry.provider) : undefined;
    const model = entry && provider ? buildImageModel(entry, provider) : undefined;
    if (!model) {
        throw new Error(
            `图片模型 ${modelEntry.provider}/${modelEntry.model} 未注册，或对应 provider 不存在/无 baseUrl。` +
            `请检查 extensions.image-gen.imageModels 配置与对应 provider 的 baseUrl/API 密钥。`,
        );
    }
    const context: ImagesContext = {
        // 必须用标准 TextContent/ImageContent 形态（pi-ai 适配器按 item.type 分派，裸字符串产出坏 payload）
        input: [
            { type: "text", text: params.prompt },
            ...inputImages.map((img) => ({ type: "image" as const, data: img.data, mimeType: img.mimeType })),
        ],
    };
    // 显式白名单提取 ToolParams 允许透传的 15 个字段，并将 signal 置于其后，
    // 防止调用方传入额外 signal / apiKey / headers 覆盖中止信号或越界透传到 ImagesOptions
    const options: ImageGenCallOptions = {
        contextTurns: params.contextTurns,
        aspectRatio: params.aspectRatio,
        size: params.size,
        quality: params.quality,
        n: params.n,
        background: params.background,
        complexity: params.complexity,
        moderation: params.moderation,
        inputFidelity: params.inputFidelity,
        outputFormat: params.outputFormat,
        outputCompression: params.outputCompression,
        frameCount: params.frameCount,
        frameDurationMs: params.frameDurationMs,
        safetyFilterLevel: params.safetyFilterLevel,
        safetyTolerance: params.safetyTolerance,
        // 不传 apiKey：Models.applyAuth 自动解析 provider auth（auth.json / models.json 内联 / 热轮换）
        signal,
        // 模型条目站点变体与会话上下文通道
        responseFormat: modelEntry.responseFormat,
        sizeFormat: modelEntry.sizeFormat,
        branchEntries: branch,
        imageCompression: compressionConfig,
        // pi-ai 1.8.0 新增 sessionId 可选透传（provider 侧会话亲和/缓存提示，不支持
        // 的 provider 忽略）：与存盘目录同一命名空间 id（agentId-conversationId）
        sessionId,
    };
    const result = await models.generateImages(model, context, options);
    if (result.stopReason !== "stop") {
        throw new Error(result.errorMessage ?? `图片生成失败（${result.stopReason}）`);
    }
    return result.output
        .filter((c): c is ImageContent => c.type === "image")
        .map((c) => ({ data: c.data, mimeType: c.mimeType }));
}

// ============================================================
// 动态工具描述
// ============================================================

/** 根据当前配置的模型列表动态生成工具描述 */
function buildToolDescription(): string {
    // 仅展示启用中的模型（disabled 条目不出现在工具描述，避免 LLM 选中后报错）；
    // 内联过滤保持 getModels 导入缝稳定（外部测试部分 mock types.js）
    const models = getModels().filter((m) => m.disabled !== true);
    const lines = [
        "通过 AI Gateway 调用图片生成模型，保存图片并返回可访问的 /assets 地址。",
        "",
        "可用模型：",
    ];
    for (const m of models) {
        // openai 类型的 editable 仅支持显式 images 参数（不消费 session 上下文），
        // 上下文/图片编辑承诺只给真正消费 contextTurns 的 gemini-chat / openai-chat，
        // 否则 LLM 会按描述不传 images 导致静默退化成纯文生图
        const typeHint = m.editable
            ? (m.generateType === "openai" ? "，仅通过 images 参数编辑图片" : "，支持上下文/图片编辑")
            : "";
        lines.push(m.description
            ? `  - ${getModelEntryId(m)}：${m.description}${typeHint}`
            : `  - ${getModelEntryId(m)}${typeHint}`);
    }
    const editableModels = models.filter(m => m.editable);
    if (editableModels.length > 0) {
        lines.push("");
        const ids = editableModels.map(m => getModelEntryId(m)).join("、");
        lines.push(`当用户要求修改、编辑、美化已有图片时，优先使用 ${ids}。`);
    }
    lines.push("");
    lines.push("当用户给出图片路径/地址并要求基于该图片作画（重绘、风格转换、编辑、合成）时，将地址传入 images 参数（仅 editable 模型支持）。图在 session 历史里时也可不传 images、靠 contextTurns 附带上下文（仅 gemini-chat / openai-chat 模型支持；openai 类型的 editable 模型必须显式传 images）。");
    lines.push("");
    lines.push("需要识别或查看已生成图片的内容时，使用 view_image 工具。");
    return lines.join("\n");
}

// ============================================================
// 漏图安全网（GenerationTask 钩子增量记账）
// ============================================================

// 尚未被 assistant Markdown 展示的图片（sessionId → conversationId（分支）→ url → mimeType）。
// generate_image execute 记入 → afterResponse 移出已展示 → onYield 补发剩余。
// retry/continuation 是独立 run，各自过 onYield；pending 跨 run 保留。
// 分支维度隔离：记账/移出/补发都以当次分支（api.conversationId）为子键——
// 中止/失败/补发失败残留的 pending 只会回到产生它的分支，不会经其他分支的
// run 边界漏显（/retry 也不再重复补发旧分支旧图）；session 删除钩子清整棵树。
// 展示移出只记当次分支账：图在他分支被展示不冲本分支账，回本分支仍会补发一次
// （分支 transcript 自洽，非重复 bug）。备选「navigate 切分支清 pending」已否决：
// 会话层零扩展知识不得为扩展态开通知缝，且会丢原分支自己的漏图。
const pendingImagesBySession = new Map<string, Map<string, Map<string, string>>>();

function clearPendingImages(sessionId: string): void {
    pendingImagesBySession.delete(sessionId);
}

/** generate_image 成功产物记入 pending（mime 以生成结果为准；记账在产生它的分支名下）。 */
function addPendingImages(sessionId: string, conversationId: string, images: Array<{ url: string; mimeType: string }>): void {
    if (images.length === 0) return;
    let byBranch = pendingImagesBySession.get(sessionId);
    if (!byBranch) {
        byBranch = new Map();
        pendingImagesBySession.set(sessionId, byBranch);
    }
    let pending = byBranch.get(conversationId);
    if (!pending) {
        pending = new Map();
        byBranch.set(conversationId, pending);
    }
    for (const img of images) {
        pending.set(img.url, img.mimeType || getImageGenContext().host.media.imageMimeFromPath(img.url) || "image/png");
    }
}

/** assistant 消息文本（text 块拼接；content 非数组时为空）。 */
function assistantText(message: unknown): string {
    if (!message || typeof message !== "object") return "";
    const content = (message as { content?: unknown }).content;
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content
        .filter((block: any) => block?.type === "text" && typeof block.text === "string")
        .map((block: any) => block.text)
        .join("");
}

/** 已展示 URL 移出 pending（仅认 Markdown 图片语法）：客户端只把 ![](/assets/..)
 *  渲染成图，裸 URL / [文字](/assets/..) 链接不算展示 → 留在 pending 由补发兜底。
 *  不再用 extractAssetUrls 兜底裸 URL：那是旧机制扫 toolResult 纯文本 URL 列表
 *  的遗留，增量销账面会把「AI 只输出链接」误判成已展示导致漏图。
 *  分支 pending 清空后回收空壳，防空 Map 越积越多。 */
function removeShownUrls(sessionId: string, conversationId: string, text: string): void {
    if (!text) return;
    const pending = pendingImagesBySession.get(sessionId)?.get(conversationId);
    if (!pending || pending.size === 0) return;
    for (const url of getImageGenContext().host.media.extractMarkdownImageUrls(text)) {
        pending.delete(url);
    }
    if (pending.size === 0) {
        const byBranch = pendingImagesBySession.get(sessionId);
        byBranch?.delete(conversationId);
        if (byBranch && byBranch.size === 0) {
            pendingImagesBySession.delete(sessionId);
        }
    }
}

/** 补发写通道：调用方注入（调度线 onYield → sessionOps 免锁写缝；
 *  watch 侧 run_end → active 句柄 postCustomMessage，不回穿 enginePool）。 */
type FallbackPoster = (data: Array<{ type: "image"; url: string; mimeType: string }>) => Promise<void>;

// 同分支在飞结算去重：onYield 与 run_end（或连续两个 run_end）的结算可并发重叠，
// 各自快照同一 pending 会双投同一 URL（快速失败 followUp 的 run_end 紧随中止 run_end
// 即可触发）。在飞则等待复用：pending 反正会被在飞结算处理，新增账等下一边界；
// abort 收线 finalizer 也依赖这个等待——在飞 run_end 结算落盘后才允许 abort 返回
// （/abort 快照读取在其后），跳过会让快照仍可能竞态漏面板。
// 权衡：等待方含调度线 onYield——在飞结算（一次读 + 一次 submit）正常毫秒级；
// 存储层病态挂起时会连带阻塞 onYield/边界提交（彼时全进程已异常，非本语义
// 新增的故障面）。若需隔离，可参数化仅 finalizer 路径等待。
const settlingBranches = new Map<string, Promise<void>>();

/** 补发当前分支的剩余漏图并清账；失败保留 pending，该分支下一边界重试。
 *  清账按本次实际投递的 URL 差集精确销账：post 在飞期间同分支可能新增记账
 *  （run_end 结算与下一 run 的 execute 可重叠），不能整 Map 连带清掉新账。 */
async function settlePendingFallback(sessionId: string, conversationId: string, post: FallbackPoster): Promise<void> {
    const settleKey = `${sessionId}|${conversationId}`;
    // 在飞结算：等待复用而非跳过（finalizer 依赖等待语义，见 settlingBranches 注）
    const inFlight = settlingBranches.get(settleKey);
    if (inFlight) {
        await inFlight.catch(() => {});
        return;
    }
    const pending = pendingImagesBySession.get(sessionId)?.get(conversationId);
    if (!pending || pending.size === 0) return;
    const settle = settlePendingFallbackInner(sessionId, conversationId, post, pending)
        .finally(() => settlingBranches.delete(settleKey));
    settlingBranches.set(settleKey, settle);
    await settle;
}

async function settlePendingFallbackInner(sessionId: string, conversationId: string, post: FallbackPoster, pending: Map<string, string>): Promise<void> {
    const posted = [...pending.entries()].map(([url, mimeType]) => ({
        type: "image" as const,
        url,
        mimeType,
    }));
    try {
        await post(posted);
        // 成功后按投递差集销账（Map 可能已在飞期间被 addPendingImages 原地扩写）
        const byBranch = pendingImagesBySession.get(sessionId);
        const current = byBranch?.get(conversationId);
        if (current) {
            for (const img of posted) {
                current.delete(img.url);
            }
            if (current.size === 0) {
                byBranch?.delete(conversationId);
                if (byBranch && byBranch.size === 0) {
                    pendingImagesBySession.delete(sessionId);
                }
            }
        }
    } catch (error) {
        getImageGenContext().log.warn(`[image-gen] 发送 generated_image fallback 失败: ${error instanceof Error ? error.message : String(error)}`);
    }
}

// ============================================================
// 会话删除/物理清除时清理（A5：逐会话回收只能经宿主钩子——
// own()/facet onDeactivate 只有进程停机粒度；
// 单实例假设由装载链结构保证：本表仅 index.ts（扫描链）读写，
// settings-routes.ts 不触达本模块）
// ============================================================

// pending 补发表是内存态，由 activate(ctx).hooks["session.delete"] 及时回收。

// ============================================================
// 工具定义（官方 defineTool 直出）
// ============================================================

/**
 * generate_image 工具（官方 defineTool）：会话面全延迟解析——sessionId 自
 * api.conversationId；分支上下文经 agentHost 现取；进度经 api.output/api.details。
 */
export function createGenerateImageTool(): ToolRegistration<ReturnType<typeof buildToolParams>> {
    return defineTool({
        name: "generate_image",
        deferred: true,
        get description() {
            return buildToolDescription();
        },
        parameters: buildToolParams(),
        async execute(params: ToolParams, api: ToolExecutionApi, context: Context) {
            const signal = context.abortSignal;
            // 对外 sessionId = 会话身份（归属章解析到根 + 身份文档取 agentId + 编码，
            // 见 seed-docs.ts encodeSessionIdFromConversationId）：pending 表键 /
            // 存盘目录 / ensureSession 路由同源，不随分支漂移；身份缺失回退空串
            const sessionId = (await encodeSessionIdFromConversationId(api, api.conversationId, context)) ?? "";

            const requestedModel = typeof params.model === "string" ? params.model.trim() : "";
            const modelId = requestedModel || pickRandomModel();
            if (!modelId) {
                // 空配置与全禁用分开反馈：有配置但全部 disabled 时指向「重新启用」而非「重新配置」
                if (getModels().length > 0) {
                    throw new Error("所有图片模型均已被禁用（disabled: true）。请在 extensions.image-gen.imageModels 中删除 disabled 或改为 false，重启后生效。");
                }
                throw new Error("未配置任何图片模型。请在 extensions.image-gen.imageModels 中配置至少一个模型。");
            }

            const modelEntry = findModelEntry(modelId);
            if (!modelEntry) {
                // 可用列表只列启用中的条目；「全部禁用」用 all.length > 0 && every 显式判定——
                // 空数组的 every 恒为 true，且 enabled.length===0 会把「条目存在但 generateType 非法」误报成全部禁用
                const all = getModels();
                const enabled = all.filter((m) => m.disabled !== true);
                const hint =
                    all.length > 0 && all.every((m) => m.disabled === true)
                        ? `（全部模型已被 disabled，请在 extensions.image-gen.imageModels 中重新启用）`
                        : "";
                throw new Error(
                    `未知的图片模型：${modelId}。可用模型（provider/model）：${enabled.map(m => getModelEntryId(m)).join(", ")}${hint}`,
                );
            }

            const isEditable = !!modelEntry.editable;
            // contextTurns 仅被 gemini-chat / openai-chat 消费（openai 类型不读 session 上下文）；
            // 遥测/详情里只对真正生效的模型上报，避免给 openai editable 假象
            const consumesContextTurns = isEditable && modelEntry.generateType !== "openai";

            // 加载显式输入图片（基于指定路径的图画图）。校验失败直接抛错，
            // 让 LLM 看到具体原因后自行纠正路径；base64 仅当次请求内联，不落 session。
            const inputImageUrls = (params.images ?? []).map(u => u.trim()).filter(Boolean);
            if ((params.images?.length ?? 0) > 0 && inputImageUrls.length === 0) {
                // 不静默退化成纯文生图：LLM 以为带了图实际没带，生成结果会与预期不符
                throw new Error("images 参数里的图片地址全部无效（空白字符串）。");
            }
            if (inputImageUrls.length > 0 && !isEditable) {
                throw new Error(
                    `${modelId} 未配置为可编辑模型（editable），不支持基于指定图片作画。请改用支持图片编辑的模型。`,
                );
            }
            // 解析当前 agent 的上游图片压缩配置（单一事实源：AgentConfig.imageCompression）
            const agentId = decodeSessionId(sessionId)?.agentId;
            const compressionConfig = getAgentImageCompressionConfig(agentId);

            // 异步读盘直传原始字节进入压缩层（消除 32MB 同步阻塞及 Buffer → base64 → Buffer
            // 双重编解码；限内图逐字节直传，超限图缩到限制内；失败原样回退）。
            // chat 类生成路径的二次压缩是限内直传（多一次解码，无重复重编码）。
            const inputImages = await Promise.all(
                inputImageUrls.map(async (u) => compressForUpstream(await getImageGenContext().host.media.loadInputImageBytesAsync(u), compressionConfig)),
            );

            // 旧 onUpdate 流式进度面 → api.output / api.details
            api.output(`正在通过 ${modelId} ${inputImages.length > 0 ? `基于 ${inputImages.length} 张指定图片` : ""}生成图片...`);
            await api.details({
                provider: modelEntry.provider,
                model: modelId,
                contextTurns: consumesContextTurns ? (params.contextTurns ?? getDefaultContextTurns()) : undefined,
                inputImages: inputImages.length > 0 ? inputImageUrls : undefined,
            } as never, context);

            // 分支上下文仅 chat 类生成消费（openai 不读 session 上下文），惰性现取
            const branch = modelEntry.generateType === "openai" ? undefined : await getBranchEntries(api, context);

            // 生成图片
            const images = await dispatchGenerate(api.models, modelEntry, params, branch, signal, inputImages, sessionId, compressionConfig);

            // 存盘到 <agentDir>/sessions/<sessionId>/image/，拿到 /assets url
            const savedImages: Array<{ url: string; mimeType: string }> = [];
            for (const img of images) {
                try {
                    const saved = await saveSessionImage(img.data, img.mimeType, sessionId);
                    savedImages.push({ url: saved.url, mimeType: img.mimeType });
                } catch (err) {
                    getImageGenContext().log.warn(`图片保存失败: ${err}`);
                }
            }

            // 构建摘要
            const savedCount = savedImages.length;
            const failedCount = images.length - savedCount;
            const summary = images.length === 0
                ? `通过 ${modelId} 未生成任何图片。`
                : failedCount === 0
                    ? `通过 ${modelId} 生成并保存了 ${savedCount} 张图片。`
                    : `通过 ${modelId} 生成了 ${images.length} 张图片，其中 ${savedCount} 张保存成功、${failedCount} 张保存失败。`;
            const imageUrls = savedImages.map((img) => img.url);

            // 主路径不在工具执行窗口旁路发 custom message；展示指令常驻
            // image-gen-reply-policy section，工具结果只报模型与地址。若 LLM
            // 仍漏图，onYield 安全网按差集补发。
            const toolResultText = buildImageToolResultText(summary, imageUrls);

            // 记入漏图安全网候选（assistant 已展示的会在 afterResponse 移出）；
            // 记账在当前分支名下（api.conversationId），切分支不跨账
            addPendingImages(sessionId, String(api.conversationId), savedImages);

            return {
                output: [{ type: "text" as const, text: toolResultText }],
                details: {
                    provider: modelEntry.provider,
                    model: modelId,
                    n: images.length,
                    savedCount,
                    failedCount,
                    contextTurns: consumesContextTurns ? (params.contextTurns ?? getDefaultContextTurns()) : undefined,
                    inputImages: inputImages.length > 0 ? inputImageUrls : undefined,
                    imageUrls: imageUrls.length > 0 ? imageUrls : undefined,
                } as never,
            };
        },
    });
}

/**
 * view_image 工具（官方 defineTool）：主模型按请求期 agent 现取
 * （api.agent → ModelBridge，含运行中 /model 切换）。
 */
export function createViewImageTool(): ToolRegistration<typeof viewImageToolDefinition.parameters> {
    return defineTool({
        name: "view_image",
        description: viewImageToolDefinition.description,
        parameters: viewImageToolDefinition.parameters,
        // 1.11.0 subject 声明：codemode 嵌套调用 details.calls 显示作用对象（图片地址）
        subject: (args: { url: string }) => ({ url: args.url }),
        async execute(params: { url: string; prompt?: string }, api: ToolExecutionApi, context: Context) {
            // 主模型不支持图片输入时，view-image 内部直接请求识图模型（见 view-image.ts）
            const ctx = getImageGenContext();
            const agent = await api.agent(context);
            const ref = agent.model;
            const model = ref
                ? ctx.models.getModel(ref.provider, ref.modelId) as
                    | { input?: ("text" | "image")[]; name?: string; id?: string }
                    | undefined
                : undefined;
            let agentId: string | undefined;
            try {
                agentId = await ctx.sessions.readAgentId(api, context);
            } catch {
                agentId = undefined;
            }
            const compressionConfig = getAgentImageCompressionConfig(agentId);
            const result = await executeViewImage(params, model, context.abortSignal, compressionConfig);
            // 仅断言 output（url 形式 image 块 vs 框架 ImageContent 的 data 字段），
            // 保留 output/details 外层结构的编译期检查；diagnostics（read 式 info
            // 备注，多模态路径防空结果误判）结构同框架 ToolDiagnostic，直接透传。
            return {
                output: result.output as never,
                details: result.details as never,
                ...(result.diagnostics ? { diagnostics: result.diagnostics } : {}),
            };
        },
    });
}

// ============================================================
// GenerationTask 钩子：漏图安全网（上下文图片注入已核心化至 session-media-context）
// ============================================================

const imageGenHooks = hook(GenerationTask, {
    // 每条终态 assistant 消息：已展示 URL 移出 pending（仅认 Markdown 图片语法）
    async afterResponse(message: Message, api: HookApi, context: Context) {
        const sessionId = (await encodeSessionIdFromConversationId(api, api.conversationId, context)) ?? "";
        removeShownUrls(sessionId, String(api.conversationId), assistantText(message));
    },
    // run 最终答案边界（retry/continuation 各自触发）：补发当前分支剩余漏图
    async onYield(_answer: Message, api: HookApi, context: Context) {
        const sessionId = (await encodeSessionIdFromConversationId(api, api.conversationId, context)) ?? "";
        const conversationId = String(api.conversationId);
        await settlePendingFallback(sessionId, conversationId, (data) => postGeneratedImageFallback(sessionId, conversationId, data));
    },
});

// ============================================================
// run_end 观察者：中止/失败收尾的 run 恢复「结算即补发」
// ============================================================

// durable 偏差：abort 路径直接 endRun（不经 answer()），onYield 不触发；aborted
// partial 也非终态 provider 消息，afterResponse 同样不触发——中止/失败 run 的
// 残留 pending 原本只能等同分支下一成功 run 的 onYield（会话不再继续或进程重启
// 则永远漏显）。run_end 由 live.run 差分派生，abort/model_error 收尾同样触发
// （旧 agent_settled「settled 即补发」语义的 watch 侧恢复）。

/** run_end 结算：销账尾部 assistant（正常收尾 = 已由 afterResponse 处理，此处
 *  幂等空转；中止 = aborted partial 未经过 afterResponse，若已流式嵌 Markdown
 *  图则销账防重复面板）→ 补发剩余漏图。写通道用 active 句柄 postCustomMessage
 *  （watch 侧同源 submit({type:"write"})，免二次解析；session-doc-reader 免锁缝
 *  亦可达，非死锁约束面）。
 *  时序依赖：正常收尾时 answer() 先跑完 onYield（含清账）才提交产生 run_end 的
 *  boundary commit——观察者见到的 pending 必为空，不会与 onYield 重复补发；
 *  上游若改此先后序，本函数幂等性需重审。
 *  rebind 漂移守卫：getBranchEntries 的 await 分界期间用户可切分支/换会话身份
 *  （navigate 无 busy 守卫，中止后会话 idle，「中止后马上切分支」是自然操作序列）
 *  ——entries 读盘与 postCustomMessage 都落在「当前停靠」的 this.conversation 上，
 *  漂移则放弃本次结算（pending 保留，该分支下次边界补发），防跨分支冲账/误投。
 *  检查与 post 读取 this.conversation 之间无 await（同一微任务同步链），无 TOCTOU。 */
async function settlePendingOnRunEnd(active: SessionObserverHandle, sessionId: string, conversationId: string): Promise<void> {
    let entries: Awaited<ReturnType<SessionObserverHandle["getBranchEntries"]>> | undefined;
    try {
        entries = await active.getBranchEntries();
    } catch (error) {
        getImageGenContext().log.warn(`[image-gen] run_end 展示销账失败: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (String(active.conversationId) !== conversationId) return;
    if (entries) {
        for (let i = entries.length - 1; i >= 0; i--) {
            const message = entries[i]?.model?.[0];
            if ((message as { role?: string } | undefined)?.role !== "assistant") continue;
            removeShownUrls(sessionId, conversationId, assistantText(message));
            break;
        }
    }
    await settlePendingFallback(sessionId, conversationId, (data) => active.postCustomMessage("generated_image", data));
}

export function sessionObserver(_agentId: string, active: SessionObserverHandle): () => void {
    const disposeAbort = active.registerAbortFinalizer(() => {
        const conversationId = String(active.conversationId);
        const pending = pendingImagesBySession.get(active.id)?.get(conversationId);
        if (!pending || pending.size === 0) return;
        return settlePendingOnRunEnd(active, active.id, conversationId);
    });
    const disposeObserve = active.observe((event) => {
        if (event.type !== "run_end") return;
        const sessionId = active.id;
        const conversationId = String(active.conversationId);
        const pending = pendingImagesBySession.get(sessionId)?.get(conversationId);
        if (!pending || pending.size === 0) return;
        const ctx = getImageGenContext();
        ctx.sessions.trackRunEndWork(
            sessionId,
            settlePendingOnRunEnd(active, sessionId, conversationId).catch((error) => {
                ctx.log.warn(`[image-gen] run_end 漏图补发失败: ${error instanceof Error ? error.message : String(error)}`);
            }),
        );
    });
    return () => {
        disposeAbort();
        disposeObserve();
    };
}

export const activate = definePlugin((ctx: ExtensionContext): ExtensionActivation => {
    setImageGenContext(ctx);
    const imagesCapability = registerImageGenAdapters();
    const ext: Extension = defineExtension({
        name: "image-gen",
        tools: [createGenerateImageTool(), createViewImageTool()],
        hooks: [imageGenHooks],
        sections: [
            section("image-gen-reply-policy", () => buildImageReplyPolicy(), { tag: false }),
        ],
    });
    ctx.onDispose(() => {
        pendingImagesBySession.clear();
    });

    return {
        extension: ext,
        server: {
            mountRoutes: (app, basePath) => {
                app.route(basePath, createImageGenSettingsRoutes());
            },
        },
        hooks: {
            "session.delete": ({ sessionId }) => {
                clearPendingImages(sessionId);
            },
        },
        contributions: {
            displayableKinds: ["generated_image"],
            toolCapabilities: { "image-generation": ["generate_image"] },
            imagesCapability,
        },
        sessionObserver,
    };
});
