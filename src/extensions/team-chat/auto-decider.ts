/**
 * auto 模式决选器：无 @ 的人消息由决策模型按成员名册与职责简介选出应答者。
 *
 * 故障语义拆分（配置/解析期 vs 运行期推理）：
 *   1. 优先读 `extensions["team-chat"].deciderModel`（"provider/model"，fromExplicit=true）：
 *      凡显式配置了 deciderModel，若格式非法（非字符串/缺 "/"）、模型不存在/已删或类型非
 *      classifier/chat，直接 fail-fast 抛出 DeciderConfigError（引导修正 application.json 或用 @成员 指定）；
 *   2. 缺省时回落 `team-chat-hub` agent 的默认模型（fromExplicit=false，开箱可用，缺失/不兼容时 warn 降级）；
 *   3. 运行期瞬态超时、网络异常或模型输出无法解析时，保留安全降级至 members[0] 并记清晰 getTeamChatContext().log.warn，不卡死群聊。
 *
 * 按模型类型双轨分派：
 *   - `classifier`：走 `models.classify`（1.5s 超时、0.6 置信阈值、单选）；
 *   - `chat`：走轻量 `directCall`（不硬编码 thinkingLevel，由 directCall 自动适配始终思考模型；
 *     8s 超时、结构化 JSON 支持选 1~2 位成员）。
 * 显式 @ 路由不经 decider（resolvePostResponders 前置 parseMentions 分流）。
 */
import type { ClassifierApi, ClassifierModel, JsonObject } from "@earendil-works/pi-ai";
import { getTeamChatContext } from "./ctx.js";
import { HUB_AGENT_ID } from "./group-constants.js";
import { readAgentBriefPrompt } from "./member-config.js";
import type { GroupMemberDoc } from "./types.js";
import { parseMentions } from "./mentions.js";
import { resolveResponders, type ResponderResolution, type RouterDoc } from "./router.js";

export const DECIDER_TIMEOUT_MS = 1_500;
export const DECIDER_CHAT_TIMEOUT_MS = 8_000;
export const DECIDER_MIN_PROBABILITY = 0.6;
export const DECIDER_MAX_PICKS = 2;

const BRIEF_MAX = 80;
const DECIDER_CONFIG_FIX_HINT = '请在 application.json 中修正 extensions["team-chat"].deciderModel，或改用 @成员 指定应答者。';

/** 显式配置的 deciderModel 非法、不可解析或类型不符时抛出的配置错误（供 dispatch 层统一映射为 HTTP 400）。 */
export class DeciderConfigError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "DeciderConfigError";
    }
}

interface ResolvedModel {
    type: string;
    model: unknown;
    models: {
        classify: (
            model: ClassifierModel<ClassifierApi>,
            input: Record<string, unknown>,
            opts: Record<string, unknown>,
        ) => Promise<{
            stopReason: string;
            answers: Record<string, { type: string; choice: string; probabilities: Record<string, number>; confidence: number } | undefined>;
        }>;
    };
    [key: string]: unknown;
}

/** 读 deciderModel 配置；未配置时可选回落 hub agent 默认模型。
 *  凡用户显式配置了 deciderModel 且格式非法（非字符串或缺少 "provider/model" 斜杠分隔），立即 fail-fast 抛 DeciderConfigError。 */
function readDeciderModelRef(): { provider: string; model: string; fromExplicit: boolean } | undefined {
    const ctx = getTeamChatContext();
    const raw = ctx.config.get<{ deciderModel?: unknown }>();
    const explicitRaw = raw?.deciderModel;
    if (explicitRaw !== undefined && explicitRaw !== null) {
        if (typeof explicitRaw !== "string") {
            throw new DeciderConfigError(
                `群聊路由模型 deciderModel 配置非法（期望 "provider/model" 字符串，实际为 ${typeof explicitRaw}）。${DECIDER_CONFIG_FIX_HINT}`,
            );
        }
        const value = explicitRaw.trim();
        if (value !== "") {
            const slash = value.indexOf("/");
            const provider = slash > 0 ? value.slice(0, slash).trim() : "";
            const model = slash > 0 ? value.slice(slash + 1).trim() : "";
            if (!provider || !model) {
                throw new DeciderConfigError(
                    `群聊路由模型 deciderModel "${value}" 格式非法（应为 "provider/model"）。${DECIDER_CONFIG_FIX_HINT}`,
                );
            }
            return { provider, model, fromExplicit: true };
        }
    }
    try {
        if (ctx.agents.has(HUB_AGENT_ID)) {
            const cfg = ctx.agents.load(HUB_AGENT_ID) as { defaultProvider?: string; defaultModel?: string };
            const provider = cfg.defaultProvider?.trim();
            const model = cfg.defaultModel?.trim();
            if (provider && model) {
                return { provider, model, fromExplicit: false };
            }
        }
    } catch {
        // 读 hub 配置失败：静默降级
    }
    return undefined;
}

/** 成员简述（供路由模型理解每位成员的职责，支持 agent 引用读 SYSTEM.md 摘要）。 */
function deciderMemberBrief(member: GroupMemberDoc): string {
    const desc = member.description?.replace(/\s+/g, " ").trim();
    if (desc) return desc.length > BRIEF_MAX ? `${desc.slice(0, BRIEF_MAX)}…` : desc;
    if (member.source.type !== "inline") {
        const flat = readAgentBriefPrompt(member.source.agentId).replace(/\s+/g, " ").trim();
        if (flat) {
            const clipped = flat.length > BRIEF_MAX ? `${flat.slice(0, BRIEF_MAX)}…` : flat;
            return `agent ${member.source.agentId}：${clipped}`;
        }
        return `agent ${member.source.agentId}`;
    }
    const flat = member.source.systemPrompt.replace(/\s+/g, " ").trim();
    if (!flat) return "未指定职责";
    return flat.length > BRIEF_MAX ? `${flat.slice(0, BRIEF_MAX)}…` : flat;
}

/** 决选上下文：可选近期对话 + 本条群消息 + 成员名册与职责简介。 */
function rosterState(
    text: string,
    speaker: string,
    members: readonly GroupMemberDoc[],
    recentLines?: readonly { speaker: string; text: string }[],
    briefByKey?: ReadonlyMap<string, string>,
): string {
    const roster = members
        .map((m, i) => `${i + 1}. ${m.name}（key: ${m.key}；职责：${briefByKey?.get(m.key) ?? deciderMemberBrief(m)}）`)
        .join("\n");
    const recent = (recentLines ?? []).slice(-6);
    const contextBlock = recent.length > 0
        ? `近期群聊摘要：\n${recent.map((l) => `- ${l.speaker}: ${l.text.replace(/\s+/g, " ").slice(0, 120)}`).join("\n")}\n\n`
        : "";
    return `${contextBlock}当前群消息（发送者：${speaker}）：\n${text}\n\n群成员名册：\n${roster}`;
}

/** 从一段文本中提取顶层平衡花括号 JSON 对象切片（避免贪婪正则跨越多个 `{...}`）。 */
function extractJsonObjects(text: string): string[] {
    const slices: string[] = [];
    let depth = 0;
    let start = -1;
    let inString = false;
    let escape = false;
    for (let i = 0; i < text.length; i += 1) {
        const ch = text[i]!;
        if (inString) {
            if (escape) {
                escape = false;
            } else if (ch === "\\") {
                escape = true;
            } else if (ch === "\"") {
                inString = false;
            }
            continue;
        }
        if (ch === "\"") {
            inString = true;
        } else if (ch === "{") {
            if (depth === 0) start = i;
            depth += 1;
        } else if (ch === "}") {
            if (depth > 0) {
                depth -= 1;
                if (depth === 0 && start >= 0) {
                    slices.push(text.slice(start, i + 1));
                    start = -1;
                }
            }
        }
    }
    return slices;
}

/** 从 chat 模型输出中提取有效成员 key 列表（容忍 markdown 围栏、解释文本含花括号、以及单字符串 picks）。 */
export function parseChatDeciderPicks(rawText: string, validKeys: ReadonlySet<string>): string[] | undefined {
    const stripped = rawText.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
    const candidates = [stripped, ...extractJsonObjects(stripped)];
    for (const candidate of candidates) {
        try {
            const parsed = JSON.parse(candidate) as { picks?: unknown; pick?: unknown };
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
            const rawList = Array.isArray(parsed.picks)
                ? parsed.picks
                : (typeof parsed.picks === "string"
                    ? [parsed.picks]
                    : (typeof parsed.pick === "string" ? [parsed.pick] : []));
            const out: string[] = [];
            for (const item of rawList) {
                if (typeof item !== "string") continue;
                const key = item.trim();
                if (validKeys.has(key) && !out.includes(key)) {
                    out.push(key);
                    if (out.length >= DECIDER_MAX_PICKS) break;
                }
            }
            if (out.length > 0) return out;
        } catch {
            // 尝试下一候选 JSON 片段
        }
    }
    return undefined;
}

async function decideWithClassifier(
    resolved: ResolvedModel,
    text: string,
    speaker: string,
    members: readonly GroupMemberDoc[],
    recentLines?: readonly { speaker: string; text: string }[],
    sessionId?: string,
): Promise<string[] | undefined> {
    const briefByKey = new Map(members.map((m) => [m.key, deciderMemberBrief(m)] as const));
    const result = await resolved.models.classify(
        resolved.model as ClassifierModel<ClassifierApi>,
        {
            state: rosterState(text, speaker, members, recentLines, briefByKey) as unknown as JsonObject,
            questions: {
                pick: {
                    type: "choice",
                    instructions:
                        "选出最适合回应这条群消息的成员（结合成员职责、近期上下文与消息内容决选；无法判断时选名册第 1 位）",
                    criteria: Object.fromEntries(
                        members.map((m) => [m.key, `成员「${m.name}」（${briefByKey.get(m.key)!}）适合回应这条消息的情形`]),
                    ),
                },
            },
        },
        { signal: AbortSignal.timeout(DECIDER_TIMEOUT_MS), ...(sessionId === undefined ? {} : { sessionId }) },
    );
    if (result.stopReason !== "stop") return undefined;
    const answer = result.answers.pick;
    const keys = new Set(members.map((m) => m.key));
    if (!answer || answer.type !== "choice" || !keys.has(answer.choice)) return undefined;
    const probability = answer.probabilities[answer.choice] ?? answer.confidence;
    if (probability < DECIDER_MIN_PROBABILITY) return undefined;
    getTeamChatContext().log.info(`[team-chat] auto decider (classifier) → ${answer.choice}（p=${probability.toFixed(2)}）`, undefined);
    return [answer.choice];
}

async function decideWithChatModel(
    resolved: ResolvedModel,
    text: string,
    speaker: string,
    members: readonly GroupMemberDoc[],
    recentLines?: readonly { speaker: string; text: string }[],
    sessionId?: string,
): Promise<string[] | undefined> {
    const systemPrompt = [
        "你是群聊路由器。根据成员名册、职责简介和当前群消息，选出最适合回应的 1 位成员（仅在消息明确需要多位分工协作时选 2 位）。",
        "只输出严格 JSON，不要解释：{\"picks\":[\"<member_key>\"]}",
        "注意：picks 中必须使用名册里的精确 key，不要填成员名字；若无法判断请选择第 1 位成员的 key。",
    ].join("\n");
    // 不硬编码 thinkingLevel：由 directCall.resolveDefaultThinkingLevel 自动为普通模型选 off、
    // 为始终思考模型避开 off，避免收到上游 400
    const response = (await getTeamChatContext().models.directCall(resolved, {
        systemPrompt,
        prompt: rosterState(text, speaker, members, recentLines),
        timeoutMs: DECIDER_CHAT_TIMEOUT_MS,
        ...(sessionId === undefined ? {} : { sessionId }),
    })) as { text: string };
    const keys = new Set(members.map((m) => m.key));
    const picks = parseChatDeciderPicks(response.text, keys);
    if (picks) {
        getTeamChatContext().log.info(`[team-chat] auto decider (chat) → ${picks.join(",")}`, undefined);
    }
    return picks;
}

/**
 * 决选应答成员 key 列表（1~2 位）；undefined=降级（调用方回落 auto 原语义 members[0]）。
 * 显式配置 deciderModel（fromExplicit=true）若格式非法、模型不存在或类型不支持，直接 fail-fast 抛错；
 * 运行期推理超时/异常/输出无法解析则记录 warn 并安全降级至 members[0]。
 */
export async function decideAutoResponders(
    text: string,
    speaker: string,
    members: readonly GroupMemberDoc[],
    sessionId?: string,
    recentLines?: readonly { speaker: string; text: string }[],
): Promise<string[] | undefined> {
    if (members.length === 1) return [members[0]!.key];
    if (members.length === 0) return undefined;

    // ── 配置与模型解析期：显式配置错误 fail-fast，hub 回落故障 warn 降级 ──
    const ref = readDeciderModelRef();
    if (!ref) return undefined;

    let resolved: ResolvedModel | null | undefined;
    try {
        resolved = (await getTeamChatContext().models.resolveModel({ provider: ref.provider, model: ref.model })) as ResolvedModel | null | undefined;
    } catch (error) {
        if (ref.fromExplicit) {
            throw new DeciderConfigError(
                `群聊路由模型 deciderModel "${ref.provider}/${ref.model}" 解析失败：${error instanceof Error ? error.message : String(error)}。${DECIDER_CONFIG_FIX_HINT}`,
            );
        }
        getTeamChatContext().log.warn(
            `[team-chat] hub fallback decider model ${ref.provider}/${ref.model} resolve failed (fallback members[0]): ${error instanceof Error ? error.message : String(error)}`,
            undefined,
        );
        return undefined;
    }

    if (!resolved) {
        if (ref.fromExplicit) {
            throw new DeciderConfigError(
                `群聊路由模型 deciderModel "${ref.provider}/${ref.model}" 不存在或已被删除。${DECIDER_CONFIG_FIX_HINT}`,
            );
        }
        getTeamChatContext().log.warn(
            `[team-chat] hub fallback decider model ${ref.provider}/${ref.model} 未找到，auto 降级 members[0]`,
            undefined,
        );
        return undefined;
    }

    if (resolved.type !== "classifier" && resolved.type !== "chat") {
        if (ref.fromExplicit) {
            throw new DeciderConfigError(
                `群聊路由模型 deciderModel "${ref.provider}/${ref.model}" 类型为 "${resolved.type}"，不支持路由决选（仅支持 classifier / chat）。${DECIDER_CONFIG_FIX_HINT}`,
            );
        }
        getTeamChatContext().log.warn(
            `[team-chat] deciderModel ${ref.provider}/${ref.model} 类型 ${resolved.type} 不支持路由决选，auto 降级 members[0]`,
            undefined,
        );
        return undefined;
    }

    // ── 运行期推理期：瞬态超时、异常或输出无法解析安全降级 members[0] 并打清晰 warn ──
    try {
        const picks = resolved.type === "classifier"
            ? await decideWithClassifier(resolved, text, speaker, members, recentLines, sessionId)
            : await decideWithChatModel(resolved, text, speaker, members, recentLines, sessionId);
        if (!picks || picks.length === 0) {
            getTeamChatContext().log.warn(
                `[team-chat] auto decider (${resolved.type} ${ref.provider}/${ref.model}) 输出无法解析或置信不足，降级 members[0]`,
                undefined,
            );
            return undefined;
        }
        return picks;
    } catch (error) {
        getTeamChatContext().log.warn(
            `[team-chat] auto decider runtime failed (fallback members[0]): ${error instanceof Error ? error.message : String(error)}`,
            undefined,
        );
        return undefined;
    }
}

/**
 * POST messages 的路由入口（纯路由的 async 装饰）：非 auto 模式 / 显式 @（含
 * @everyone）直通纯路由；auto+无 @ 的人消息先 decider 决选（支持 1~2 位）；
 * 未决出保持 auto 原语义（members[0]）。接力链不走此入口。
 */
export async function resolvePostResponders(
    text: string,
    doc: RouterDoc,
    speaker: string,
    sessionId?: string,
    recentLines?: readonly { speaker: string; text: string }[],
): Promise<ResponderResolution> {
    if (doc.defaultResponder.kind !== "auto") return resolveResponders(text, doc, 0, []);
    const parsed = parseMentions(text, doc.members);
    if (parsed.everyone || parsed.picks.length > 0) return resolveResponders(text, doc, 0, []);
    const picks = await decideAutoResponders(text, speaker, doc.members, sessionId, recentLines);
    if (picks && picks.length > 0) {
        const aliveKeys = new Set(doc.members.map((m) => m.key));
        const valid = picks.filter((k) => aliveKeys.has(k));
        if (valid.length > 0) return { kind: "dispatch", picks: valid };
    }
    return resolveResponders(text, doc, 0, []);
}
