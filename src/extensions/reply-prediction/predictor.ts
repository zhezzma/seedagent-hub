import type { EntryRecord } from "@earendil-works/pi-durable";
import type { ExtensionContext } from "@seedagent/sdk";
import type { ReplyPredictionConfigStore } from "./config.js";
import { distillVoiceProfile, loadVoiceProfile, shouldDistillVoice } from "./voice.js";

/**
 * 回复预测器：run_end 旁路观察触发，轻量模型预测用户下一条消息。
 *
 * 调度与投递（fire-and-forget，不经 run-end-work 契约——LLM 调用秒级起步，
 * 塞进 done 前排空要么拖住 done 要么被短超时掐死）：
 * - WS 广播线：预测完成后 wsManager 广播 ext_event（常驻 WS，两仓同步
 *   契约），客户端转发回扩展事件总线——唯一活跃投递线。SSE 快线已删：
 *   run_end 后流 ~3s 内关闭，LLM 不可能在 3s 内回，emit 恒为空投的无用功；
 * - 快照线：刷新/切会话 attach 时恢复现态（TTL 内存缓存）。
 *
 * 模型解析（goal 裁判同款双模式）：显式配置（defaultProvider/defaultModel
 * 成对）优先；未配置 → 会话当前模型（观察者传入 SessionSnapshot.config）。
 *
 * 拟人 prompt（两段式输出契约 + 单一对话流）：
 * - 约束层（system）：先 <thoughts> 推断任务状态/对上条回复的反应/下一步
 *   意图，再 <message> 输出消息原文；铁律禁空洞应付句（好的/谢谢/继续），
 *   消息必须带从上下文推出的具体对象（ThoughtTrace：纯历史预测语义相
 *   似度仅 21.6/100，加 thoughts 推断 +41.7%）；
 * - 注入层：injectText（用户手写自我说明）+ 语气画像（跨会话蒸馏）；
 * - 上下文层：最近 N 回合对话流（N=tailTurns 可配，默认 6；回合 = 连发
 *   user 块 + 一条 assistant 回复），用户与助手消息同流渲染统一截断，
 *   用户原文进 prompt 兼作风格锚点。
 *
 * 失败静默只记日志，绝不干扰主线（预测是纯旁路增益）。
 */

/** 事件名（ext. 前缀 = 两仓扩展事件契约；seedcode useReplySuggestion 按同值订阅）。 */
export const REPLY_SUGGESTION_EVENT = "ext.reply_suggestion";

/** 预测思考档：ghost 是 UI 增益，只值得轻思考预算。实测 glm-5.3-flash
 *  minimal≈26s / low≈9.8s / 默认 high 60s 超时——low 是唯一可用档；无 low
 *  档的模型由 clampThinkingLevel 向上取整（最坏退回慢路径，不会更差）。 */
const PREDICT_THINKING_LEVEL = "low";

/** LLM 调用挂死防护（预测与蒸馏共用）：abort 不省 token（上游照烧、结果
 *  还丢——被 abort 杀掉的调用才是真浪费），唯一职责是防连接悬挂泄漏
 *  promise。任何真实回答都远小于此值，正常路径永不触发。 */
const LLM_CALL_HANG_GUARD_MS = 60_000;

/** 内存缓存的建议有效期（快照线恢复用；过期视为陈旧不再恢复）。24h：
 *  建议只随会话尾语境变化，每轮 run_end 都会重预测覆盖，旧值本身不会
 *  变得“错误”——真正让它失效的是新 run（predictOnRunEnd 同会话覆盖写）。
 *  陈旧防线不靠 TTL，靠写入侧：同会话新一轮 run_end 预测成功即覆盖。 */
const SUGGESTION_TTL_MS = 24 * 60 * 60_000;

/** 单条消息进 prompt 的截断上限：保头 150 + …… + 保尾 150（用户与助手
 *  统一——旧版 assistant 截头 400 会丢掉尾部的结论；与展示无关：建议
 *  输出不截断，超长垃圾靠 system prompt 约束 + 用户 Tab 前自己判断）。 */
const DIALOG_MAX_CHARS = 300;

/** ─── 会话内建议缓存（推送线未达时快照线兜底） ─────────────────────── */

export interface CachedSuggestion {
    text: string;
    issuedAt: number;
}

interface PredictorSharedState {
    suggestionCache: Map<string, CachedSuggestion>;
    predictionEpoch: Map<string, number>;
    unresolvedModelWarnings: Set<string>;
}

// 模块级共享状态（单模块宇宙）。
const MAX_SUGGESTION_CACHE_ENTRIES = 256;
const MAX_PREDICTION_EPOCH_ENTRIES = 1024;
const MAX_UNRESOLVED_MODEL_WARNINGS = 256;
const suggestionCache = new Map<string, CachedSuggestion>();
const predictionEpoch = new Map<string, number>();
const unresolvedModelWarnings = new Set<string>();

/** 递增会话级预测代际（LRU 软上限防长跑泄漏）：旧预测完成时比对 epoch，过期直接丢弃。 */
function bumpPredictionEpoch(sessionId: string): number {
    const next = (predictionEpoch.get(sessionId) ?? 0) + 1;
    predictionEpoch.delete(sessionId);
    predictionEpoch.set(sessionId, next);
    if (predictionEpoch.size > MAX_PREDICTION_EPOCH_ENTRIES) {
        const oldest = predictionEpoch.keys().next().value;
        if (oldest !== undefined) predictionEpoch.delete(oldest);
    }
    return next;
}

function isEpochCurrent(sessionId: string, epoch: number): boolean {
    return predictionEpoch.get(sessionId) === epoch;
}

/** 快照线取现态：无缓存/已过期返回 undefined（不进 attach 流）。 */
export function snapshotSuggestion(sessionId: string): CachedSuggestion | undefined {
    const cached = suggestionCache.get(sessionId);
    if (!cached) return undefined;
    if (Date.now() - cached.issuedAt > SUGGESTION_TTL_MS) {
        suggestionCache.delete(sessionId);
        return undefined;
    }
    return cached;
}

/** 会话删除/清除时递增 epoch 并清缓存（内存态随会话消亡，且防在飞迟到预测复活 ghost text）。 */
export function clearSuggestion(sessionId: string): void {
    bumpPredictionEpoch(sessionId);
    suggestionCache.delete(sessionId);
}

/** ─── 分支条目 → 消息抽取 ──────────────────────────────────────────── */

interface BranchMessage {
    role: string;
    text: string;
}

function textOfContent(content: unknown): string {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content
        .map((block) => (block as { type?: string; text?: unknown }))
        .filter((block) => block?.type === "text" && typeof block.text === "string")
        .map((block) => (block as { text: string }).text)
        .join("\n")
        .trim();
}

/** 分支条目 → user/assistant 文本消息（toolResult/空文本跳过；命令调用 / 开头不算用户风格样本）。 */
function branchTextMessages(entries: readonly EntryRecord[]): BranchMessage[] {
    const messages: BranchMessage[] = [];
    for (const entry of entries) {
        const message = entry.model?.[0] as { role?: string; content?: unknown } | undefined;
        if (!message || (message.role !== "user" && message.role !== "assistant")) continue;
        const text = textOfContent(message.content);
        if (!text) continue;
        messages.push({ role: message.role, text });
    }
    return messages;
}

/** 用户风格样本（蒸馏专用）：剔除命令调用与空文本后的 user 消息全文。 */
function userStyleSamples(messages: readonly BranchMessage[]): string[] {
    return messages.filter((message) => message.role === "user" && !message.text.startsWith("/")).map((message) => message.text);
}

// ─── prompt 组装 ───────────────────────────────────────────────────

export function buildSystemPrompt(injectText?: string, voiceProfile?: string): string {
    const parts: string[] = [
        [
            "你是「回复预测器」：预测用户接下来最可能发送的一条消息。你的输出会作为灰色建议直接显示在用户的聊天输入框里（按 Tab 即填入发送），所以必须像用户本人打出来的话，而不是助手的话。",
            "",
            "## 推理要求",
            "先在 <thoughts> 标签里推断（不展示给用户）：",
            "- 当前任务进行到哪一步：从最近对话提取具体对象（在改什么文件/什么功能/聊什么话题）；",
            "- 用户对助手上一条回复最可能的反应：满意继续推进 / 不满意要求改 / 追问细节 / 简单回应；",
            "- 用户下一条消息的意图，以及它指向的具体对象。",
            "然后在 <message> 标签里输出那条消息的原文。",
            "",
            "## 铁律",
            "- <message> 里只写一条消息的原文：不加引号、不加解释、不加任何前后缀、不输出多个候选。",
            "- 完全模仿这位用户的语气、用词、句式和长度。用户平时怎么打字，你就怎么打字。",
            "- 禁止 AI 味：不用「请问」「很抱歉」「感谢您」这类客服腔，不写工整完整的书面句。",
            "- 允许口语、省略、不完整句——如果这是用户的风格。",
            "- 长度贴近用户习惯：用户发短句你就输出短句，不要长篇大论。",
            "- 禁止空洞应付句：「好的」「谢谢」「继续」「嗯」「没问题」「可以」这类不带具体对象的消息直接禁止——消息必须带上从上下文推出的具体对象（做什么/问什么/改什么）。",
        ].join("\n"),
    ];

    if (injectText) {
        parts.push(["## 用户自我说明（用户手写）", injectText].join("\n"));
    }

    if (voiceProfile) {
        parts.push(["## 用户语气画像（从历史消息蒸馏）", voiceProfile].join("\n"));
    }

    return parts.join("\n\n");
}

export function buildUserPrompt(messages: readonly BranchMessage[], turns: number): string {
    const dialog = dialogWindow(messages, turns)
        .map((message) => `${message.role === "user" ? "用户" : "助手"}：${edgeTruncate(message.text)}`)
        .join("\n\n");

    return [
        dialog ? ["## 最近对话（从旧到新）", dialog].join("\n") : "",
        "## 任务",
        "预测这位用户接下来最可能发送的一条消息。先在 <thoughts> 里推断任务状态与意图，再把消息原文写进 <message>，不要输出其他任何内容。",
    ]
        .filter(Boolean)
        .join("\n\n");
}

/** 对话流窗口的消息条数硬上限：回合不足回全量时兜底（assistant 稀疏的
 *  工具密集会话里，无界全量会把几百条消息 × 每条 300 字符灌进 prompt）。 */
const DIALOG_MAX_MESSAGES = 40;

/** 对话流窗口：从尾部取 turns 个回合（回合 = 一条 assistant 回复 + 其前面
 *  紧邻的连发 user 块；连发 user 不挤掉 assistant 回复）。回合不足时取尾部
 *  有界窗口（上限 DIALOG_MAX_MESSAGES 条）。 */
export function dialogWindow(messages: readonly BranchMessage[], turns: number): BranchMessage[] {
    if (turns <= 0 || messages.length === 0) return [];
    let assistantCount = 0;
    let start = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].role === "assistant") {
            assistantCount++;
            if (assistantCount === turns) {
                start = i;
                break;
            }
        }
    }
    if (start === -1) return messages.slice(-DIALOG_MAX_MESSAGES);
    // 回合头：assistant 前面紧邻的 user 连发块并入同一回合
    while (start > 0 && messages[start - 1].role === "user") start--;
    return messages.slice(start);
}

/** 头尾截断：短文直通，超限保头尾丢中间（尾部是结论所在）。 */
export function edgeTruncate(text: string): string {
    if (text.length <= DIALOG_MAX_CHARS) return text;
    const half = DIALOG_MAX_CHARS / 2;
    return `${text.slice(0, half)}……${text.slice(-half)}`;
}

// ─── 输出解析（反 AI 味清洗） ───────────────────────────────────────

const LEADING_LABEL_PATTERN = /^(?:用户|我|预测|建议|下一条消息|user|reply)\s*[：:]\s*/i;
const QUOTE_PAIRS: Array<[string, string]> = [
    ["「", "」"],
    ["“", "”"],
    ["‘", "’"],
    ["\"", "\""],
    ["'", "'"],
];

/** 剥代码围栏包裹（多行安全，不动其余行结构）：首行 ``` 与尾部围栏行。 */
function stripFence(raw: string): string {
    if (!raw.startsWith("```")) return raw;
    const lines = raw.split(/\r?\n/);
    lines.shift();
    if (lines.length > 0 && lines.at(-1)!.trim().startsWith("```")) lines.pop();
    return lines.join("\n").trim();
}

/** 装饰清洗（多行安全）：剥代码围栏、引导前缀标签、整体首尾配对引号；
 *  不动行结构，多行内容完整保留。清洗后为空串时由调用方放弃。 */
function stripDecorations(raw: string): string {
    let text = stripFence(raw.trim());
    text = text.replace(LEADING_LABEL_PATTERN, "").trim();

    for (const [open, close] of QUOTE_PAIRS) {
        if (text.startsWith(open) && text.endsWith(close) && text.length >= open.length + close.length) {
            text = text.slice(open.length, text.length - close.length).trim();
            break;
        }
    }
    return text;
}

/** 旧输出路径（无标签降级）清洗：先剥整段围栏，再首行折叠（砍首行后的
 *  尾随闲话）+ 装饰清洗。 */
function cleanSuggestion(raw: string): string | undefined {
    const firstLine = stripFence(raw.trim())
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.length > 0);
    if (!firstLine) return undefined;
    return stripDecorations(firstLine) || undefined;
}

/** 末道纯标记壳防线：候选剥掉全部 <...> 标签后无正文 → 输出只是标签壳
 *  （空内容/契约外标签变体/失败形态），放弃——宁可无建议，标签字面量
 *  绝不进输入框。 */
function rejectMarkupShell(text: string | undefined): string | undefined {
    if (!text) return undefined;
    return text.replace(/<[^>]*>/g, "").trim() ? text : undefined;
}

/** 模型输出 → 一条建议：两段式 <thoughts>/<message> 输出契约。
 *  防泄漏五道防线：① 剥闭合 <thoughts> 块（推断内容无论如何不得进建议，
 *  也免 thoughts 内复述 <message> 字样误触提取）；② 提取最后一个闭合
 *  <message> 标签（严格单数优先，保契约本义与嵌套容错）——标签内已是
 *  精确边界，走多行安全的装饰清洗（多行建议完整保留，不首行折叠）；
 *  ③ 无严格匹配时标签族容错：模型会把 <message> 写成复数 <messages>、
 *  漏/多字母（<messsages>）甚至开闭拼写不一致——mes 起头的标签名全认
 *  （误伤为零：解析对象是模型输出，正文里无合法 mes* 标签）；④ 降级路径
 *  剥未闭合 <thoughts> 尾巴（输出被截断时推断后面的一切一并放弃）与
 *  孤立标签残留（含多发 </thoughts> 与变体）后走旧清洗链（首行折叠，兼容
 *  无格式输出）；⑤ 末道纯标记壳防线 rejectMarkupShell——失败/空输出
 *  宁可不显示，任何标签字面量绝不进输入框。 */
export function parseSuggestion(raw: string): string | undefined {
    const stripped = raw.replace(/<thoughts>[\s\S]*?<\/thoughts>/gi, "").trim();
    const matches = [...stripped.matchAll(/<message>([\s\S]*?)<\/message>/gi)];
    if (matches.length > 0) {
        return rejectMarkupShell(stripDecorations(matches.at(-1)![1]));
    }
    const familyMatches = [...stripped.matchAll(/<mes+[a-z]*>([\s\S]*?)<\/mes+[a-z]*>/gi)];
    if (familyMatches.length > 0) {
        return rejectMarkupShell(stripDecorations(familyMatches.at(-1)![1]));
    }
    // 降级：此时已无闭合 message，未闭合 thoughts 之后的一切视为截断残渣剥掉
    return rejectMarkupShell(cleanSuggestion(stripped.replace(/<thoughts>[\s\S]*$/i, "").replace(/<\/?(?:mes+[a-z]*|thoughts)>/gi, "")));
}

// ─── 轻量模型调用（预测与蒸馏共用一条解析链） ──────────────────────

interface ResolvedCallTarget {
    call(systemPrompt: string, prompt: string, timeoutMs: number): Promise<string>;
}

async function resolveCallTarget(
    ctx: ExtensionContext,
    provider: string,
    model: string,
    sessionId: string,
): Promise<ResolvedCallTarget | undefined> {
    const resolved = await ctx.models.resolveModel({ provider, model });
    if (!resolved) {
        const key = `${provider}/${model}`;
        if (!unresolvedModelWarnings.has(key)) {
            if (unresolvedModelWarnings.size >= MAX_UNRESOLVED_MODEL_WARNINGS) {
                const oldest = unresolvedModelWarnings.keys().next().value;
                if (oldest !== undefined) unresolvedModelWarnings.delete(oldest);
            }
            unresolvedModelWarnings.add(key);
            ctx.log.warn(`[reply-prediction] 无法加载预测模型 ${key}（配置或鉴权失效），预测跳过`);
        }
        return undefined;
    }
    return {
        call: async (systemPrompt, prompt, timeoutMs) => {
            // NOTE: host src/sdk/create-extension-context.ts:506 currently forwards only 1 arg to directCall(resolved, options).
            const callDirect = ctx.models.directCall as unknown as (
                resolvedModel: unknown,
                options: Record<string, unknown>,
            ) => Promise<{ text: string }>;
            const result = await callDirect(resolved, {
                systemPrompt,
                prompt,
                sessionId,
                timeoutMs,
                thinkingLevel: PREDICT_THINKING_LEVEL,
            });
            return result.text;
        },
    };
}

// ─── run_end 主入口（观察者调用；全程吞错） ─────────────────────────

/** 会话当前模型（观察者从 SessionSnapshot.config 传入；goal SessionModelRef 同形状）。 */
export interface SessionModelRef {
    provider: string;
    modelId: string;
}

/** 目标解析：显式配置优先，未配置回落 session 模型。 */
function resolveTarget(
    cfg: ReplyPredictionConfigStore,
    sessionModel: SessionModelRef | undefined,
): { provider: string; model: string } | undefined {
    const explicit = cfg.readModelConfig();
    if (explicit.provider && explicit.model) return { provider: explicit.provider, model: explicit.model };
    if (sessionModel?.provider && sessionModel.modelId) return { provider: sessionModel.provider, model: sessionModel.modelId };
    return undefined;
}

async function runPrediction(
    ctx: ExtensionContext,
    cfg: ReplyPredictionConfigStore,
    sessionId: string,
    agentId: string,
    entries: readonly EntryRecord[],
    sessionModel: SessionModelRef | undefined,
    epoch: number,
): Promise<void> {
    const target = resolveTarget(cfg, sessionModel);
    if (!target) {
        ctx.log.warn("[reply-prediction] 无可用预测模型（显式配置缺失且会话无当前模型），预测跳过");
        return;
    }
    const { provider, model } = target;

    const messages = branchTextMessages(entries);
    if (messages.length === 0) return;

    const callTarget = await resolveCallTarget(ctx, provider, model, sessionId);
    if (!callTarget || !isEpochCurrent(sessionId, epoch)) return;

    const dataDir = ctx.paths.dataDir;
    const voiceProfile = loadVoiceProfile(dataDir, agentId);
    const styleSamples = userStyleSamples(messages);
    if (shouldDistillVoice(dataDir, agentId, styleSamples.length, voiceProfile ?? null)) {
        void distillVoiceProfile(
            dataDir,
            agentId,
            styleSamples,
            (systemPrompt, prompt) => callTarget.call(systemPrompt, prompt, LLM_CALL_HANG_GUARD_MS),
            voiceProfile?.body ?? null,
            ctx.log,
        ).catch((error) => {
            ctx.log.warn(`[reply-prediction] voice distill failed: ${error instanceof Error ? error.message : String(error)}`);
        });
    }

    const systemPrompt = buildSystemPrompt(cfg.readInjectText(), voiceProfile?.body);
    const prompt = buildUserPrompt(messages, cfg.readTailTurns());
    const raw = await callTarget.call(systemPrompt, prompt, LLM_CALL_HANG_GUARD_MS);
    if (!isEpochCurrent(sessionId, epoch)) return;
    const text = parseSuggestion(raw);
    if (!text) return;

    suggestionCache.delete(sessionId);
    suggestionCache.set(sessionId, { text, issuedAt: Date.now() });
    if (suggestionCache.size > MAX_SUGGESTION_CACHE_ENTRIES) {
        const oldest = suggestionCache.keys().next().value;
        if (oldest !== undefined) suggestionCache.delete(oldest);
    }

    try {
        ctx.events.broadcast({
            sessionId,
            event: REPLY_SUGGESTION_EVENT,
            data: { text },
        });
    } catch (error) {
        ctx.log.warn(`[reply-prediction] WS 广播失败: ${error instanceof Error ? error.message : String(error)}`);
    }
}

function lastModelMessage(entries: readonly EntryRecord[]): { role?: string; stopReason?: string } | undefined {
    for (let i = entries.length - 1; i >= 0; i--) {
        const message = entries[i]?.model?.[0] as { role?: string; stopReason?: string } | undefined;
        if (message !== undefined) return message;
    }
    return undefined;
}

export async function predictOnRunEnd(
    ctx: ExtensionContext,
    cfg: ReplyPredictionConfigStore,
    sessionId: string,
    agentId: string,
    entries: readonly EntryRecord[],
    aborted: boolean,
    sessionModel?: SessionModelRef,
): Promise<void> {
    try {
        const epoch = bumpPredictionEpoch(sessionId);
        if (!cfg.shouldPredictForTarget(sessionId, agentId)) return;
        if (aborted) return;

        const lastMessage = lastModelMessage(entries);
        if (lastMessage?.role === "assistant" && lastMessage.stopReason === "aborted") return;

        const interactiveTools = await ctx.host.contracts.getInteractiveTools(agentId);
        if (ctx.sessions.isInteractiveHang(entries, new Set(Object.keys(interactiveTools)))) return;
        if (!isEpochCurrent(sessionId, epoch)) return;

        suggestionCache.delete(sessionId);
        await runPrediction(ctx, cfg, sessionId, agentId, entries, sessionModel, epoch);
    } catch (error) {
        ctx.log.warn(`[reply-prediction] predict failed: ${error instanceof Error ? error.message : String(error)}`);
    }
}
