import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionLogger } from "@seedagent/sdk";
import { writeFileAtomicSync } from "../../shared/atomic-write.js";

/**
 * 语气画像：用户说话习惯的持久蒸馏（拟人三层设计的持久层）。
 *
 * 每 20 条用户消息触发一次轻量模型蒸馏（句长、标点、口头禅、中英混排等
 * + 3~5 条例句），落 <DATA_DIR>/extension-data/reply-prediction/voice-<agent>.md，
 * 每次预测注入 prompt。已有旧画像时增量合并（老习惯不随最近话题漂移
 * 丢失），落盘前行数/字符双上限治理。画像按 agent 持久（跨会话），与对话流（会话内最近消息原文）
 * 互补：对话流跟得上当前话题与专有名词，画像沉淀跨会话稳定的说话习惯。
 *
 * 触发口径（无状态可跨会话）：frontmatter 记 distilledCount = 触发蒸馏时的
 * 分支用户消息总数；本次分支消息数比它多出 ≥20（或尚无画像且已满 20）时
 * 重蒸馏。同一 agent 的多会话共用一份画像——哪个会话先攒够 20 条增量，
 * 就用哪个会话的消息刷新画像（last-write-wins，可接受）。
 */

/** 两次蒸馏之间的用户消息增量。 */
const DISTILL_INTERVAL = 20;

/** 蒸馏输入的消息样本上限（取最近的）。 */
const DISTILL_SAMPLE_LIMIT = 40;

/** 单条样本的长度截断（蒸馏只看风格，不需要全文）。 */
const DISTILL_SAMPLE_MAX_CHARS = 120;

// 模块级单飞锁（单模块宇宙）。
const distillingAgents = new Set<string>();

/** 文件名安全化：agentId 恒为安全字符集，防御性收敛非 [a-zA-Z0-9_-] 段。 */
function safeAgentId(agentId: string): string {
    return agentId.replace(/[^a-zA-Z0-9_-]/g, "_") || "default";
}

function voiceProfilePath(dataDir: string, agentId: string): string {
    return join(dataDir, `voice-${safeAgentId(agentId)}.md`);
}

export interface VoiceProfileMeta {
    distilledCount: number;
    body: string;
}

/** frontmatter 解析：`---\nkey: value\n---\n正文`；损坏/缺失按无画像处理。 */
function parseVoiceProfile(content: string): VoiceProfileMeta | undefined {
    const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
    if (!match) return undefined;
    let distilledCount = 0;
    for (const line of match[1]!.split(/\r?\n/)) {
        const pair = line.match(/^(\w+):\s*(.*)$/);
        if (pair?.[1] === "distilledCount") {
            distilledCount = Number.parseInt(pair[2]!, 10);
            if (!Number.isInteger(distilledCount) || distilledCount < 0) distilledCount = 0;
        }
    }
    const body = (match[2] ?? "").trim();
    if (!body) return undefined;
    return { distilledCount, body };
}

/** 读取完整画像（元信息 + 正文）；无画像/损坏返回 undefined。 */
export function loadVoiceProfile(dataDir: string, agentId: string): VoiceProfileMeta | undefined {
    try {
        return parseVoiceProfile(readFileSync(voiceProfilePath(dataDir, agentId), "utf-8"));
    } catch {
        return undefined;
    }
}

/** 读取画像正文（无画像/损坏返回 undefined，调用方降级为无画像预测）。 */
export function readVoiceProfile(dataDir: string, agentId: string): string | undefined {
    return loadVoiceProfile(dataDir, agentId)?.body;
}

/** 是否到达重蒸馏门槛：尚无画像且满 20 条，或本次分支比上次蒸馏多出 ≥20 条。 */
export function shouldDistillVoice(
    dataDir: string,
    agentId: string,
    userMessageCount: number,
    loadedProfile?: VoiceProfileMeta | null,
): boolean {
    if (userMessageCount < DISTILL_INTERVAL) return false;
    const profile = loadedProfile === undefined ? loadVoiceProfile(dataDir, agentId) : loadedProfile;
    if (profile) return userMessageCount >= profile.distilledCount + DISTILL_INTERVAL;
    return true;
}

/** 画像落盘治理：行数/字符双上限，超限截断防模型抽风撑爆预测 prompt。 */
const PROFILE_MAX_LINES = 24;
const PROFILE_MAX_CHARS = 2000;

/** 落盘前治理：超限截断（截断记 warn，不重试——防御性收口）。 */
function sanitizeProfileBody(agentId: string, body: string, warn: (msg: string) => void): string {
    let sanitized = body;
    if (sanitized.split("\n").length > PROFILE_MAX_LINES) {
        sanitized = sanitized.split("\n").slice(0, PROFILE_MAX_LINES).join("\n");
        warn(`[reply-prediction] voice profile truncated to ${PROFILE_MAX_LINES} lines for agent ${agentId}`);
    }
    if (sanitized.length > PROFILE_MAX_CHARS) {
        // 对齐最后完整行再截：半行残句会随增量蒸馏的合并长期残留在画像里
        const cut = sanitized.slice(0, PROFILE_MAX_CHARS);
        const lastBreak = cut.lastIndexOf("\n");
        sanitized = lastBreak > 0 ? cut.slice(0, lastBreak) : cut;
        warn(`[reply-prediction] voice profile truncated to ${PROFILE_MAX_CHARS} chars for agent ${agentId}`);
    }
    return sanitized;
}

function buildDistillSystemPrompt(hasExistingProfile: boolean): string {
    return [
        "你是「语气画像蒸馏器」。根据用户的历史消息原文，总结这位用户的说话习惯，供下游系统模仿其语气。",
        ...(hasExistingProfile
            ? ["已有一份现有画像（见输入）。把它与新样本合并：保留仍成立的老习惯、吸收新观察、剔除明显过时项，输出合并后的完整画像（不要只输出增量）。"]
            : []),
        "",
        "输出要求：",
        "- 用紧凑的要点列表（不超过 12 行），只描述可观察的语言习惯，例如：",
        "  句子长度（短句为主/长短混杂）、标点习惯（句号省略/波浪号/省略号/感叹号）、",
        "  口头禅与高频词、中英混排程度、语气（随意/正式/简短干脆/情绪化）、emoji 使用、错别字或不完整句。",
        "- 要点部分不猜测身份，不评价内容。",
        "- 末尾另附 3~5 条最能代表语气的真实原句（逐字摘录样本，每行以 `- 例：` 开头）——例句是下游模仿语气的最强信号。",
        "- 直接输出要点与例句，无前言无结尾。",
    ].join("\n");
}

function buildDistillUserPrompt(userMessages: string[], existingProfile: string | undefined): string {
    const samples = userMessages
        .slice(-DISTILL_SAMPLE_LIMIT)
        .map((message) => `- ${message.length > DISTILL_SAMPLE_MAX_CHARS ? `${message.slice(0, DISTILL_SAMPLE_MAX_CHARS)}…` : message}`);
    return [
        `以下是该用户的历史消息（按时间先后）：`,
        "",
        samples.join("\n"),
        ...(existingProfile ? ["", "## 现有画像（继续维护，与新样本合并）", "", existingProfile] : []),
    ].join("\n");
}

/**
 * 蒸馏并落盘画像。fire-and-forget 调用：失败只记日志（画像缺失时预测自动
 * 降级为对话流原文锚点，下个 20 条增量会再触发）。写入走 tmp + rename 原子
 * 换名，并发蒸馏（同 agent 双会话）last-write-wins，不留半截文件。
 */
export async function distillVoiceProfile(
    dataDir: string,
    agentId: string,
    userMessages: string[],
    callModel: (systemPrompt: string, prompt: string) => Promise<string>,
    existingBody?: string | null,
    log?: Pick<ExtensionLogger, "warn">,
): Promise<void> {
    if (userMessages.length === 0) return;
    if (distillingAgents.has(agentId)) return;
    distillingAgents.add(agentId);
    const warn = (msg: string) => (log?.warn ?? console.warn)(msg);

    try {
        // 增量蒸馏：旧画像进 prompt 与新样本合并，长期习惯不随最近话题漂移丢失
        const existingProfile = existingBody === undefined ? readVoiceProfile(dataDir, agentId) : (existingBody ?? undefined);
        const text = await callModel(buildDistillSystemPrompt(existingProfile !== undefined), buildDistillUserPrompt(userMessages, existingProfile));
        const body = sanitizeProfileBody(agentId, text.trim(), warn);
        if (!body) {
            warn(`[reply-prediction] voice distill returned empty output for agent ${agentId}`);
            return;
        }

        const file = voiceProfilePath(dataDir, agentId);
        const content = [
            "---",
            `distilledCount: ${userMessages.length}`,
            `distilledAt: ${new Date().toISOString()}`,
            "---",
            "",
            body,
            "",
        ].join("\n");
        writeFileAtomicSync(file, content);
    } finally {
        distillingAgents.delete(agentId);
    }
}
