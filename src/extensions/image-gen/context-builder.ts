/**
 * 可编辑图片模型的共享上下文构建与 chat completions 调用。
 *
 * 任何走 /chat/completions 端点、需要注入 session 上下文的图片模型
 * 都可以复用这里的逻辑。使用方只需：
 *   1. 调用 buildContextMessages() 构建上下文
 *   2. 调用 callChatCompletions() 发起请求
 *   3. 自行解析响应中的图片数据（不同模型的响应格式可能不同）
 *
 * ============================================================
 *
 * 上下文是怎么构建的：
 *
 * 想象用户和 AI 一直在聊天，中间穿插了一些工具调用和扩展写入的内容。
 * 我们需要从这堆对话记录里，挑出最近几轮有意义的消息，发给图片模型。
 *
 * 整个过程分四步：
 *
 * ── 第一步：拿原始对话记录 ──
 *
 *   从 session 里取出完整的对话分支（branch），里面混杂着两种东西：
 *   - 用户消息 / AI 回复（真正的对话）
 *   - 扩展写入的结构化数据（custom）
 *
 * ── 第二步：统一格式（投影） ──
 *
 *   把上面两种东西都转换成统一的内部格式，方便后续处理：
 *   - 用户消息和 AI 回复 → 直接转换，其中用户消息算作"一轮对话"
 *   - 扩展写入的东西 → 统一按用户角色注入，但不算"一轮对话"
 *
 *   为什么要区分？因为 contextTurns=2 的意思是"保留最近 2 轮用户对话"，
 *   扩展写入的内容不应该吃掉这个名额。
 *
 * ── 第三步：处理最后一条用户消息 ──
 *
 *   这是最关键的一步。问题是：
 *   用户说"把这只猫改成红色" → 触发了图片生成工具 → 工具会把"把这只猫改成红色"
 *   作为 prompt 再次发给图片模型。如果上下文里还保留着这句话，就重复了。
 *
 *   所以要处理最后那条触发消息：
 *   - 如果是纯文字 → 直接删掉（prompt 里已经有了）
 *   - 如果带图片 → 只删文字，保留图片（因为 prompt 里不会自动带上用户的原图）
 *
 *   比如：用户发了 [猫的图片 + "加个帽子"]
 *   处理后变成：[猫的图片]（文字被删掉，由 prompt 补回来）
 *
 * ── 第四步：按轮次截断 ──
 *
 *   contextTurns 表示保留最近几轮用户对话。找到倒数第 N 个真实用户消息的位置，
 *   从那个位置开始，往后的所有内容都保留（包括中间的 AI 回复和扩展写入）。
 *
 * ============================================================
 *
 * 发给模型前的最后一步——尾部合并：
 *
 *   第三步处理完后，上下文最后可能是一条"只有图片"的用户消息。
 *   我们不会把它和 prompt 分开发送，而是合并成一条消息：
 *   [文字("加个帽子") + 图片(猫的图片)]
 *
 *   原因：模型看到"文字和图片在同一条消息里"，会理解为"基于这张图执行这个指令"；
 *   如果分两条发，模型可能把图片当成参考素材而不是要编辑的原图。
 *
 * ============================================================
 *
 * 完整例子（contextTurns=1）：
 *
 *   原始对话：
 *     用户："画一只猫"
 *     AI："好的"
 *     用户：[猫图, "改成红色"]
 *     AI："已改"
 *     工具扩展："调用了画图工具"
 *     用户：[红色猫图, "加个帽子"]          ← 这是触发消息
 *
 *   第二步投影后：（全部保留）
 *
 *   第四步截断后：（只保留最近 1 轮用户对话及之后的内容）
 *     AI："已改"
 *     工具扩展："调用了画图工具"
 *     用户：[红色猫图, "加个帽子"]
 *
 *   第三步处理后：（去掉触发消息中的重复文字）
 *     AI："已改"
 *     工具扩展："调用了画图工具"
 *     用户：[红色猫图]                      ← 文字被删掉
 *
 *   尾部合并后：（把 prompt "加个帽子" 合并回来）
 *     AI："已改"
 *     工具扩展："调用了画图工具"
 *     用户：["加个帽子", 红色猫图]           ← 文字+图片合并成一条
 *
 *   最终发给模型的就是上面这些。
 */

import { getImageGenContext } from "./ctx.js";
import { withFetchTimeout } from "../../shared/fetch-timeout.js";
import { MAX_CONTEXT_TURNS } from "./types.js";
import { compressForUpstream, type ImageCompressionConfig } from "./image-compress.js";

/**
 * 分支入口是 durable EntryRecord 的 unknown[] 投影（P3-A 最小适配）：
 * 先归一到本地视图再谓词判定——message = model[0]，
 * 扩展 kind → custom 条目；内置非消息 kind（pi.compaction 等）不参与上下文。
 */
interface MessageEntryView {
    type: "message";
    message: { role?: string; content?: unknown };
}
interface CustomEntryView {
    type: "custom";
    customType: string;
    data?: unknown;
}
type BranchEntry = MessageEntryView | CustomEntryView;
type MessageBranchEntry = MessageEntryView;
type CustomBranchEntry = CustomEntryView;

function toBranchEntryView(raw: unknown): BranchEntry | null {
    if (typeof raw !== "object" || raw === null) return null;
    const record = raw as { kind?: unknown; model?: unknown; data?: unknown };
    if (typeof record.kind !== "string") return null;
    const message = Array.isArray(record.model)
        ? record.model[0] as MessageEntryView["message"] | undefined
        : undefined;
    if (message !== undefined) return { type: "message", message };
    if (!record.kind.startsWith("pi.")) {
        return { type: "custom", customType: record.kind, data: record.data };
    }
    return null;
}

// ============================================================
// 上下文消息类型
// ============================================================

export type ChatContentPart =
    | { type: "text"; text: string }
    | { type: "image_url"; image_url: { url: string } };

export interface ChatMessage {
    role: "user" | "assistant";
    content: string | ChatContentPart[];
}

type DeferredContentPart =
    | { type: "text"; text: string }
    | { type: "image_file"; url: string; mimeType: string };

interface DeferredMessage {
    role: "user" | "assistant";
    content: string | DeferredContentPart[];
}

interface ContextProjection {
    branchIndex: number;
    isRealUserMessage: boolean;
    hasImageBlocks: boolean;
    countsAsContextTurn: boolean;
    message: DeferredMessage;
}

// ============================================================
// Session 条目类型守卫
// ============================================================

function isSessionMessageEntry(entry: BranchEntry): entry is MessageBranchEntry {
    return entry.type === "message";
}

function isCustomEntry(entry: BranchEntry): entry is CustomBranchEntry {
    return entry.type === "custom";
}

// ============================================================
// 内容提取工具
// ============================================================

function isTextContentBlock(part: unknown): part is { type: "text"; text: string } {
    return !!part && typeof part === "object" && (part as any).type === "text" && typeof (part as any).text === "string";
}

/**
 * image 块仅认 url 引用格式：{ type:"image", url:string, mimeType?:string }。
 * 硬切不兼容历史 base64-only 图片块（旧会话老图不再进入改图模型上下文）。
 */
function isImageContentBlock(part: unknown): part is { type: "image"; url: string; mimeType?: string } {
    if (!part || typeof part !== "object") return false;
    const p = part as Record<string, unknown>;
    return p.type === "image" && typeof p.url === "string" && p.url.length > 0;
}

/**
 * 轻量可读性预检（白名单 + 路径解析 + 异步 stat，绝不读文件内容）：
 * 用于无文本、纯 url 图消息在轮次截断与尾部剥离前判断是否有效，
 * 确保文件已删或超限时轮次计数与读盘过滤 100% 等价，同时避免对出窗历史图读盘。
 */
async function isReadableImageUrl(url: string): Promise<boolean> {
    const meta = await getImageGenContext().host.media.statImageAsync(url);
    return meta !== null && meta.size > 0;
}

function toDeferredImagePart(part: { url: string; mimeType?: string }): Extract<DeferredContentPart, { type: "image_file" }> {
    const mime = typeof part.mimeType === "string" && part.mimeType.length > 0 ? part.mimeType : "image/png";
    // url 块：轻量投影阶段仅保留元信息，延迟到窗口截断后才对存活窗口读盘
    return {
        type: "image_file",
        url: part.url,
        mimeType: mime,
    };
}

/** 校验一组 url 图片块是否至少包含一张磁盘可读图（轻量异步 stat 预检，不读盘） */
async function hasAtLeastOneReadableImage(imageBlocks: DeferredContentPart[]): Promise<boolean> {
    for (const part of imageBlocks) {
        if (part.type === "image_file" && await isReadableImageUrl(part.url)) {
            return true;
        }
    }
    return false;
}

// ============================================================
// Session 消息内容构建
// ============================================================

async function buildSessionMessageContent(content: unknown): Promise<{ content: string | DeferredContentPart[]; hasImageBlocks: boolean } | undefined> {
    if (typeof content === "string") {
        const text = content.trim();
        return text ? { content: text, hasImageBlocks: false } : undefined;
    }

    if (!Array.isArray(content)) {
        return undefined;
    }

    const textBlocks: DeferredContentPart[] = [];
    const imageBlocks: DeferredContentPart[] = [];

    for (const part of content) {
        if (isTextContentBlock(part)) {
            const text = part.text.trim();
            if (text) {
                textBlocks.push({ type: "text", text });
            }
            continue;
        }

        if (isImageContentBlock(part)) {
            imageBlocks.push(toDeferredImagePart(part));
        }
    }

    if (textBlocks.length === 0 && imageBlocks.length === 0) {
        return undefined;
    }

    // 无文本且全为 url 图片块时：按路径合法 + 文件存在 + 体积上限异步 stat 预检（不读文件内容），
    // 确保已删/超限的纯图消息不虚占 contextTurns 名额
    if (textBlocks.length === 0 && !(await hasAtLeastOneReadableImage(imageBlocks))) {
        return undefined;
    }

    return {
        content: [...textBlocks, ...imageBlocks],
        hasImageBlocks: imageBlocks.length > 0,
    };
}

async function keepOnlyReadableImageParts(content: string | DeferredContentPart[]): Promise<DeferredContentPart[] | undefined> {
    if (typeof content === "string") {
        return undefined;
    }

    const imageParts: Array<Extract<DeferredContentPart, { type: "image_file" }>> = [];
    for (const part of content) {
        if (part.type === "image_file" && await isReadableImageUrl(part.url)) {
            imageParts.push(part);
        }
    }
    return imageParts.length > 0 ? imageParts : undefined;
}

function keepOnlyImageParts(content: string | ChatContentPart[]): ChatContentPart[] | undefined {
    if (typeof content === "string") {
        return undefined;
    }

    const imageParts = content.filter((part): part is Extract<ChatContentPart, { type: "image_url" }> => part.type === "image_url");
    return imageParts.length > 0 ? imageParts : undefined;
}

/** v4 custom entry（type="custom"）：data 为任意 JSON，按文本投影。 */
function buildCustomEntryContent(entry: CustomBranchEntry): string {
    const raw: unknown = entry.data;
    const base = typeof raw === "string"
        ? raw.trim()
        : raw === undefined
            ? ""
            : (() => {
                try {
                    return JSON.stringify(raw, null, 2).trim();
                } catch {
                    return String(raw).trim();
                }
            })();

    if (!base) {
        return "";
    }

    const customType = typeof entry.customType === "string" && entry.customType.trim().length > 0
        ? entry.customType.trim()
        : "custom";

    return `[${customType}]\n${base}`;
}

/**
 * 将存活窗口内的延迟消息物化为最终 ChatMessage：
 * 仅对存活窗口内的 image_file 顺序异步调用 readImageToBase64Async 读盘
 * （includeImages=false 时跳过全部图片；顺序读取避免同时把多张 32MB Buffer 拉进堆）。
 */
async function materializeDeferredMessage(entry: ContextProjection, includeImages: boolean): Promise<ChatMessage | null> {
    const { role, content } = entry.message;
    if (typeof content === "string") {
        return { role, content };
    }

    const resolvedParts: ChatContentPart[] = [];

    for (const part of content) {
        if (part.type === "text") {
            resolvedParts.push(part);
            continue;
        }
        if (!includeImages) {
            continue;
        }
        const base64 = await getImageGenContext().host.media.readImageToBase64Async(part.url);
        if (!base64) continue;
        resolvedParts.push({
            type: "image_url",
            image_url: { url: `data:${part.mimeType};base64,${base64}` },
        });
    }

    if (resolvedParts.length === 0) {
        return null;
    }
    return { role, content: resolvedParts };
}

// ============================================================
// 尾部消息合并
// ============================================================

/**
 * 将"尾部仅图片的 user message"与本次 prompt 重新合并成同一条 multimodal user message。
 *
 * 图片编辑场景：模型对"文字指令 + 原图"位于同一条 user message 的理解更稳定。
 * 只在尾消息是 user 且 content 全部由 image_url part 组成时才合并。
 */
export function mergePromptIntoTrailingImageMessage(contextMessages: ChatMessage[], prompt: string): ChatMessage[] {
    if (contextMessages.length === 0) {
        return [{ role: "user", content: prompt }];
    }

    const tail = contextMessages[contextMessages.length - 1];

    // 尾部不是用户消息（比如是 AI 回复或 custom 条目），说明触发消息已被整个移除，
    // 没有需要合并的图片，直接追加 prompt 作为新消息
    if (tail.role !== "user") {
        return [
            ...contextMessages,
            { role: "user", content: prompt },
        ];
    }

    // content 是纯字符串（纯文本消息），不是之前剥离文字后留下的纯图片结构化消息，
    // 直接追加 prompt
    if (typeof tail.content === "string") {
        return [
            ...contextMessages,
            { role: "user", content: prompt },
        ];
    }

    // 到这里 content 是 ChatContentPart[]（结构化消息），提取其中的图片 part
    const imageParts = keepOnlyImageParts(tail.content);

    // 如果没有图片，或者图片数量不等于总 part 数量（说明混杂了文本块），
    // 混杂了文本块，不是纯图片消息，不合并，直接追加 prompt
    if (!imageParts || imageParts.length !== tail.content.length) {
        return [
            ...contextMessages,
            { role: "user", content: prompt },
        ];
    }

    // 确认是剥离文字后留下的纯图片消息：把它和 prompt 合并回同一条 user message
    const mergedContent: ChatContentPart[] = [];
    const trimmedPrompt = prompt.trim();
    if (trimmedPrompt.length > 0) {
        mergedContent.push({ type: "text", text: trimmedPrompt });
    }
    mergedContent.push(...imageParts);

    return [
        ...contextMessages.slice(0, -1),
        { role: "user", content: mergedContent },
    ];
}

// ============================================================
// 上下文消息构建（导出）
// ============================================================

/**
 * 将显式传入的输入图片（generate_image 的 images 参数）追加为尾部纯图片 user 消息。
 *
 * 追加后由 mergePromptIntoTrailingImageMessage 统一处理：prompt 会与这些图片
 * 合并成同一条 multimodal user message（“基于这张图执行这个指令”的稳定形态）。
 * 空 images 时不动上下文。原地修改传入数组。
 */
export function appendInputImages(
    contextMessages: ChatMessage[],
    inputImages: Array<{ data: string; mimeType: string }>,
): void {
    if (inputImages.length === 0) return;
    contextMessages.push({
        role: "user",
        content: inputImages.map((img) => ({
            type: "image_url" as const,
            image_url: { url: `data:${img.mimeType};base64,${img.data}` },
        })),
    });
}

/**
 * 从当前 session 构建上下文消息列表。
 *
 * - 按 contextTurns 保留最近 N 轮真实 user 对话
 * - custom 条目按 user 注入
 * - 尾部纯文本 user 消息移除（避免与 prompt 重复）
 * - 尾部含图片的 user 消息只保留图片（文本由 prompt 补回）
 */
export async function buildContextMessages(
    branch: readonly unknown[] | undefined,
    contextTurns: number,
    options?: { includeImages?: boolean },
): Promise<ChatMessage[]> {
    const includeImages = options?.includeImages ?? true;
    const normalizedTurns = Math.max(0, Math.min(MAX_CONTEXT_TURNS, Math.floor(contextTurns)));
    if (normalizedTurns <= 0) {
        return [];
    }

    if (!Array.isArray(branch) || branch.length === 0) {
        return [];
    }

    // 从分支尾部倒序扫描并早停：凑齐 normalizedTurns 个有效用户回合后立即 break，
    // 窗口外的历史纯图消息完全不触发 statImageAsync，同时 100% 保留「磁盘已删纯图不占名额」
    // 与「尾部连续纯文本 user 移除、尾部带图 user 剥离文字且不占回合名额」语义。
    const reversed: ContextProjection[] = [];
    let strippingTailUsers = true;
    let countedTurns = 0;
    let lastCountableIdx = -1;

    for (let branchIndex = branch.length - 1; branchIndex >= 0; branchIndex--) {
        const entry = toBranchEntryView(branch[branchIndex]);
        if (entry === null) continue;

        if (isSessionMessageEntry(entry)) {
            const role = entry.message?.role;
            if (role !== "user" && role !== "assistant") {
                continue;
            }

            const projectedContent = await buildSessionMessageContent(entry.message?.content);
            if (!projectedContent) {
                continue;
            }

            if (strippingTailUsers) {
                if (role === "user") {
                    if (!projectedContent.hasImageBlocks) {
                        // 尾部纯文本 user（触发消息）：移除并继续检查更早一条
                        continue;
                    }
                    const imageOnlyContent = await keepOnlyReadableImageParts(projectedContent.content);
                    if (!imageOnlyContent) {
                        continue;
                    }
                    // 尾部带图 user：仅保留可读图片，不占 contextTurns 名额，并结束尾部剥离阶段
                    reversed.push({
                        branchIndex,
                        isRealUserMessage: true,
                        hasImageBlocks: true,
                        countsAsContextTurn: false,
                        message: { role: "user", content: imageOnlyContent },
                    });
                    strippingTailUsers = false;
                    continue;
                }
                // 遇到非 user（assistant）→ 尾部剥离阶段结束
                strippingTailUsers = false;
            }

            const countsAsContextTurn = role === "user";
            reversed.push({
                branchIndex,
                isRealUserMessage: countsAsContextTurn,
                hasImageBlocks: projectedContent.hasImageBlocks,
                countsAsContextTurn,
                message: { role, content: projectedContent.content },
            });
            if (countsAsContextTurn) {
                lastCountableIdx = reversed.length - 1;
                countedTurns += 1;
                if (countedTurns >= normalizedTurns) {
                    break;
                }
            }
            continue;
        }

        if (isCustomEntry(entry)) {
            const content = buildCustomEntryContent(entry);
            if (!content) {
                continue;
            }
            strippingTailUsers = false;
            reversed.push({
                branchIndex,
                isRealUserMessage: false,
                hasImageBlocks: false,
                countsAsContextTurn: false,
                message: { role: "user", content },
            });
        }
    }

    if (reversed.length === 0) {
        return [];
    }

    // 0 < countedTurns < normalizedTurns 时裁掉首条有效 user 之前的 assistant/custom 消息，
    // 保持与前向截断（从首条计入轮次的 user 起保留）100% 等价
    if (lastCountableIdx >= 0) {
        reversed.length = lastCountableIdx + 1;
    }

    const surviving = reversed.reverse();

    // 仅对存活窗口内的消息顺序异步物化图片（出窗的历史 url 图绝不触发读盘，且避免多张 32MB Buffer 并发入堆）
    const messages: ChatMessage[] = [];
    for (const entry of surviving) {
        const materialized = await materializeDeferredMessage(entry, includeImages);
        if (materialized) messages.push(materialized);
    }
    return messages;
}

// ============================================================
// 通用 chat completions 调用（导出）
// ============================================================

/**
 * 压缩上下文消息里的全部 image_url data URI（发往生图模型前）。
 *
 * 消费方：generate-gemini-chat / generate-openai-chat——与 buildContextMessages 分离，
 * 以便调用方精确控制历史图与显式 inputImages 的压缩范围（openai-chat 仅压缩最后一条
 * 带图 user 消息；显式 inputImages 在 index.ts 入口已压过，避免重复 wasm 解码）。
 * 非 data URI（http url 等）不动。压缩失败回退原样（compressForUpstream 契约）。
 */
export async function compressContextImages(
    messages: ChatMessage[],
    compressionConfig?: ImageCompressionConfig,
): Promise<ChatMessage[]> {
    let changed = false;
    const out = await Promise.all(messages.map(async (msg) => {
        if (typeof msg.content === "string") return msg;
        const parts = await Promise.all(msg.content.map(async (part): Promise<ChatContentPart[]> => {
            if (part.type !== "image_url") return [part];
            const match = /^data:([^;]+);base64,([A-Za-z0-9+/=]+)$/.exec(part.image_url.url);
            if (!match) return [part];
            const [, mimeType, data] = match;
            const compressed = compressionConfig
                ? await compressForUpstream({ data, mimeType }, compressionConfig)
                : await compressForUpstream({ data, mimeType });
            if (compressed.data === data && compressed.mimeType === mimeType) return [part];
            changed = true;
            return [{ ...part, image_url: { url: `data:${compressed.mimeType};base64,${compressed.data}` } }];
        }));
        const flattened = parts.flat();
        if (flattened.length === msg.content.length && flattened.every((p, i) => p === msg.content[i])) return msg;
        changed = true;
        return { ...msg, content: flattened };
    }));
    return changed ? out : messages;
}

/** chat/completions 生图单次请求超时（毫秒）：防上游静默挂死无限悬挂 */
const CHAT_COMPLETIONS_FETCH_TIMEOUT_MS = 180_000;

/**
 * 通过 /chat/completions 端点发送请求，返回原始响应 JSON。
 *
 * 调用方负责：
 *   1. 用 buildContextMessages() 构建上下文
 *   2. 从返回的 JSON 中提取图片数据（不同模型的响应格式可能不同）
 */
export async function callChatCompletions(
    apiConfig: { baseUrl: string; apiKey: string },
    model: string,
    prompt: string,
    signal?: AbortSignal,
    contextMessages: ChatMessage[] = [],
): Promise<unknown> {
    const response = await fetch(`${apiConfig.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${apiConfig.apiKey}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({
            model,
            stream: false,
            messages: mergePromptIntoTrailingImageMessage(contextMessages, prompt),
        }),
        signal: withFetchTimeout(signal, CHAT_COMPLETIONS_FETCH_TIMEOUT_MS),
    });

    if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`图片生成请求失败 (${response.status}): ${errorText}`);
    }

    return response.json();
}
