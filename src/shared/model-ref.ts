/** 解析 "provider/model" 引用（首个斜杠分隔；模型 id 可含斜杠）。 */
export function parseModelRef(raw: unknown): { provider: string; model: string } | undefined {
    if (typeof raw !== "string") return undefined;
    const trimmed = raw.trim();
    const slash = trimmed.indexOf("/");
    if (slash <= 0 || slash === trimmed.length - 1) return undefined;
    const provider = trimmed.slice(0, slash).trim();
    const model = trimmed.slice(slash + 1).trim();
    return provider && model ? { provider, model } : undefined;
}
