/**
 * MCP 服务端调用审计环形缓冲（最近 100 条，进程内存态，递归脱敏嵌套敏感键与字符串值中的凭据）。
 */
export interface McpAuditEntry {
    readonly id: number;
    readonly timestamp: number;
    readonly tool: string;
    readonly argsSummary: string;
    readonly ok: boolean;
    readonly durationMs: number;
    readonly error?: string;
    readonly authKind: "secret-path" | "secret-query" | "secret-header" | "oauth";
}

const MAX_AUDIT_ENTRIES = 100;
const MAX_SUMMARY_CHARS = 240;
const SENSITIVE_KEY_RE = /secret|token|password|api[_-]?key|authorization|credential/i;
const VALUE_SECRET_RE = /(Bearer\s+[^\s'"]+|[?&]key=[^\s&'"]+|(?:--?)?(?:token|secret|password|api[_-]?key|secret-key|access_token|refresh_token)\s*[=:]\s*[^\s&'"]+)/gi;
const MCP_CAPABILITY_PATH_RE = /(\/mcp\/)([A-Za-z0-9_-]{16,})/g;

/** 脱敏字符串中的能力 URL、Bearer Token、查询参数 `?key=` 与常见凭据键值对；仅在显式提供 maxChars 时截断。 */
export function redactSecrets(text: string, maxChars?: number): string {
    const redacted = text
        .replace(MCP_CAPABILITY_PATH_RE, "$1***")
        .replace(VALUE_SECRET_RE, (match) => {
            if (/^Bearer\s+/i.test(match)) return "Bearer ***";
            const sepIdx = match.search(/[=:]/);
            return sepIdx >= 0 ? `${match.slice(0, sepIdx + 1)}***` : "***";
        });
    if (maxChars !== undefined && redacted.length > maxChars) {
        return `${redacted.slice(0, maxChars)}…(${redacted.length} chars)`;
    }
    return redacted;
}

function redactStringValue(raw: string): string {
    return redactSecrets(raw, 120);
}

function sanitizeValue(value: unknown, depth: number): unknown {
    if (value === null || value === undefined) return value;
    if (typeof value === "string") return redactStringValue(value);
    if (typeof value !== "object") return value;
    if (depth >= 3) return "[Object]";
    if (Array.isArray(value)) {
        return value.slice(0, 10).map((item) => sanitizeValue(item, depth + 1));
    }
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
        if (SENSITIVE_KEY_RE.test(key)) {
            out[key] = "***";
        } else {
            out[key] = sanitizeValue(entry, depth + 1);
        }
    }
    return out;
}

function sanitizeSummary(args: Record<string, unknown> | undefined): string {
    if (!args || Object.keys(args).length === 0) return "{}";
    try {
        const cleaned = sanitizeValue(args, 0);
        const json = JSON.stringify(cleaned);
        return json.length > MAX_SUMMARY_CHARS ? `${json.slice(0, MAX_SUMMARY_CHARS - 1)}…` : json;
    } catch {
        return "{...}";
    }
}

export class McpAuditLog {
    private nextId = 1;
    private readonly entries: McpAuditEntry[] = [];

    record(input: {
        tool: string;
        args?: Record<string, unknown>;
        ok: boolean;
        durationMs: number;
        error?: string;
        authKind: McpAuditEntry["authKind"];
    }): McpAuditEntry {
        const entry: McpAuditEntry = {
            id: this.nextId++,
            timestamp: Date.now(),
            tool: input.tool,
            argsSummary: sanitizeSummary(input.args),
            ok: input.ok,
            durationMs: Math.max(0, Math.round(input.durationMs)),
            ...(input.error ? { error: redactSecrets(input.error, 300) } : {}),
            authKind: input.authKind,
        };
        this.entries.push(entry);
        if (this.entries.length > MAX_AUDIT_ENTRIES) {
            this.entries.shift();
        }
        return entry;
    }

    list(limit = MAX_AUDIT_ENTRIES): McpAuditEntry[] {
        const count = Math.max(1, Math.min(MAX_AUDIT_ENTRIES, limit));
        return this.entries.slice(-count).reverse();
    }

    clear(): void {
        this.entries.length = 0;
    }
}

export const mcpAuditLog = new McpAuditLog();
