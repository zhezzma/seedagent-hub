/**
 * voice-commands.ts — 通话中轻量级本地语音口令判定（0ms、0 Token、不经过 LLM）。
 *
 * 严格采用整句标准化匹配：只有整句话就是单纯的停播词或明确挂断口令时才拦截，
 * 只要用户后面跟着真实指令（如「停一下，帮我查下日志」或「不要挂断电话」），绝不误拦。
 */

const STRIP_PUNCT_RE = /[\s\u3000,.!?;:'"`~，。！？；：、…—\-·()（）【】[\]]+/g;

/** 纯打断/停播口令（仅在 AI 正在播报或刚被打断窗口内生效，静默吞掉不让 AI 回嘴）。 */
const PURE_STOP_COMMANDS = new Set([
    "闭嘴",
    "闭嘴吧",
    "快闭嘴",
    "停",
    "停下",
    "停下来",
    "停一下",
    "停一停",
    "暂停",
    "停止",
    "停止播报",
    "停止说话",
    "别说了",
    "别讲了",
    "不要说了",
    "不要再说了",
    "别再说了",
    "安静",
    "安静一下",
    "住口",
    "行了行了",
    "好了好了",
    "嘘",
    "stop",
    "shutup",
    "bequiet",
    "quiet",
    "hush",
    "pause",
    "stoptalking",
]);

/** 明确挂断口令（零延迟直接结束当前语音通话）。 */
const HANGUP_COMMANDS = new Set([
    "挂断",
    "挂断电话",
    "挂电话",
    "挂了吧",
    "挂断吧",
    "结束通话",
    "结束语音",
    "结束语音通话",
    "关闭通话",
    "关闭语音",
    "关闭语音通话",
    "退出通话",
    "退出语音",
    "退出语音通话",
    "hangup",
    "endcall",
    "endthecall",
    "closecall",
    "stopcall",
    "disconnect",
]);

function normalizeCommandText(raw: string): string {
    return raw.trim().toLowerCase().replace(STRIP_PUNCT_RE, "");
}

export function isPureStopCommand(transcript: string): boolean {
    const normalized = normalizeCommandText(transcript);
    return normalized.length > 0 && PURE_STOP_COMMANDS.has(normalized);
}

export function isVoiceHangupCommand(transcript: string): boolean {
    const normalized = normalizeCommandText(transcript);
    return normalized.length > 0 && HANGUP_COMMANDS.has(normalized);
}
