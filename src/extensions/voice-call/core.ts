/** voice-call 纯逻辑：配置、朗读文本清洗、回复聚合。 */
import type { ExtensionContext } from "@seedagent/sdk";

export interface VoiceCallConfig {
    apiKey: string;
    voice: string;
    language: string;
    listenModel: string;
}

export const DEFAULT_VOICE = "flux-chiaying-zh";
export const DEFAULT_LANGUAGE = "zh-CN";
export const DEFAULT_LISTEN_MODEL = "flux-general-multi";

export const str = (v: unknown, fallback: string): string =>
    typeof v === "string" && v.trim() ? v.trim() : fallback;

export function readConfig(ctx: ExtensionContext): VoiceCallConfig {
    const raw = ctx.config.get<Record<string, unknown>>() ?? {};
    return {
        apiKey: str(raw.apiKey, ""),
        voice: str(raw.voice, DEFAULT_VOICE),
        language: str(raw.language, DEFAULT_LANGUAGE),
        listenModel: str(raw.listenModel, DEFAULT_LISTEN_MODEL),
    };
}

/** 把 agent 回复清洗成适合朗读的短文本：去代码块/markdown、截断。 */
export function cleanForSpeech(text: string, maxChars = 300): string {
    let out = text
        .replace(/```[\s\S]*?```/g, "（代码略）")
        .replace(/`([^`]*)`/g, "$1")
        .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
        .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/^#{1,6}\s+/gm, "")
        .replace(/[*_>]/g, "")
        .replace(/^\s*[-+]\s+/gm, "")
        .replace(/\s+/g, " ")
        .trim();
    if (out.length > maxChars) out = `${out.slice(0, maxChars)}……后面还有，详情看聊天界面。`;
    return out;
}

/**
 * 聚合 observe 事件流里的最终 assistant 文本。
 * 只认 message_end 的权威全文；流式 delta 不拼（防重试换稿拼出带洞文本）。
 */
export class ReplyCollector {
    private finalText = "";

    handle(event: Record<string, unknown>): void {
        if (event.type !== "message_end") return;
        const message = (event.entry as { model?: unknown[] } | undefined)?.model?.[0] as
            | { role?: string; content?: unknown }
            | undefined;
        if (message?.role === "assistant") {
            const text = extractText(message.content);
            if (text) this.finalText = text;
        }
    }

    get text(): string {
        return this.finalText;
    }
}

function extractText(content: unknown): string {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content
        .filter(
            (part): part is { type: string; text: string } =>
                !!part && typeof part === "object" && (part as { type?: unknown }).type === "text"
                && typeof (part as { text?: unknown }).text === "string",
        )
        .map((part) => part.text)
        .join("");
}
