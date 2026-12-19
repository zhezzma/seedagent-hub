/**
 * debug-log.ts — agent 协议帧的落盘日志（设置卡里每个 agent 一个开关、一个文件）。
 *
 * 用途只有一个：排障。agent 行为诡异时能看到最后一段与 client 的真实往来——请求发了没有、
 * 应答长什么样、stdout 里混了什么。所以做成「有界、够用就好」：
 * - 一帧一行、紧凑 JSON，超长帧截断并标注省略了多少字符（流式文本一帧可以很大）；
 * - 文件超过上限就轮转成 .1（只留一代），新文件从空开始——磁盘占用恒定，不需要清理任务；
 * - 没给路径 = 关闭状态，所有写入是空操作（不用在每个调用点判空）。
 * 同步追加：每帧一次小写入，量级在每秒几百帧以内，比异步队列简单且不会在进程退出时丢尾部。
 */
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAcpContext } from "./ctx.js";

/** 帧的方向：send = client → agent 的请求/通知，recv = agent → client 的应答/通知，noise = stdout 里混入的非 JSON 行。 */
export type AcpFrameDir = "send" | "recv" | "noise";

export interface DebugLog {
    /** 落盘路径；关闭状态为 null。 */
    readonly path: string | null;
    /** 追加一行（自动补时间戳与换行）。 */
    write(line: string): void;
    /** 记一条帧：send/recv 是 JSON-RPC 帧（紧凑序列化后截断），noise 是原始文本行。 */
    frame(dir: AcpFrameDir, payload: unknown): void;
    /** 文件末尾最多 maxBytes 字节（默认 64KB），原样返回——给设置卡预览用，不整文件读入。 */
    readTail(maxBytes?: number): string;
    /** 清空当前文件与轮转文件。 */
    clear(): void;
}

export const DEFAULT_DEBUG_LOG_MAX_BYTES = 1024 * 1024;

const WIN_RESERVED_DEVICE_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const SENSITIVE_KEY_RE =
    /(?:^|[-_])(?:api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|auth[-_]?token|bearer(?:[-_]?token)?|x[-_]?token|session[-_]?token|api[-_]?token|secret|password|passwd|authorization|cookies?|credentials?|private[-_]?key)(?:$|[-_])|^token$/i;
const MAX_REDACT_DEPTH = 20;

/** 判断字段名是否敏感（拆分 camelCase 后按词边界匹配，覆盖 X-Api-Key / x_api_key / geminiApiKey / clientSecret，同时不误伤 maxTokens / tokenCount）。 */
function isSensitiveKey(key: string): boolean {
    const normalized = key.replace(/([a-z0-9])([A-Z])/g, "$1-$2");
    return SENSITIVE_KEY_RE.test(normalized);
}

/** 转义行内换行符，防止自由文本或 noise 行伪造带时间戳的日志记录。 */
function sanitizeLogLine(text: string): string {
    return text.replace(/\r/g, "\\r").replace(/\n/g, "\\n");
}

/**
 * 构建 `JSON.stringify` replacer 原地脱敏敏感字段（token / apiKey / authorization / secret / password / env 值等）：
 * 避免对每帧做整棵对象树的深拷贝；借助祖先栈精准区分「共享非循环引用」与「真实环引用 / 超过深度上限」。
 * 注意脱敏边界：只按敏感键名、`env` 字段与 `Bearer ` 值前缀脱敏；协议帧正文中的提示词、文件内容、
 * 工具 diff、终端输出及 `noise` 原始行会以明文落盘（单帧截断、1MB 轮转），故调试日志仅限排障时临时开启。
 */
function createRedactReplacer(): (this: unknown, key: string, value: unknown) => unknown {
    const ancestors: object[] = [];
    return function redactReplacer(this: unknown, key: string, value: unknown): unknown {
        while (ancestors.length > 0 && ancestors.at(-1) !== this) ancestors.pop();
        if (key && isSensitiveKey(key)) return "[REDACTED]";
        if (value === null || value === undefined || typeof value !== "object") {
            if (typeof value === "string" && /^Bearer\s+\S+/i.test(value)) return "Bearer [REDACTED]";
            return value;
        }
        if (ancestors.length >= MAX_REDACT_DEPTH || ancestors.includes(value)) return "[Circular]";
        if (key === "env") {
            const redacted = Array.isArray(value)
                ? value.map((item) =>
                      item && typeof item === "object" && "name" in (item as Record<string, unknown>)
                          ? { ...(item as Record<string, unknown>), value: "[REDACTED]" }
                          : "[REDACTED]",
                  )
                : Object.fromEntries(Object.keys(value as Record<string, unknown>).map((k) => [k, "[REDACTED]"]));
            ancestors.push(redacted);
            return redacted;
        }
        ancestors.push(value);
        return value;
    };
}

/** 某个 agent 的调试日志路径（index.ts 的写入与 HTTP 路由的读取共用同一处，防漂移）。 */
export function debugLogPath(alias: string): string {
    let safe = alias.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "_");
    if (!safe || WIN_RESERVED_DEVICE_RE.test(safe)) safe = `_${safe || "agent"}`;
    return join(getAcpContext().paths.dataDir, "logs", `${safe}.log`);
}
export const DEFAULT_DEBUG_FRAME_CHARS = 4000;
const DEFAULT_TAIL_BYTES = 64 * 1024;

export interface DebugLogOptions {
    /** 单文件上限（字节），超过就轮转。 */
    readonly maxBytes?: number;
    /** 单帧最多保留多少字符，其余截断。 */
    readonly truncateFrameChars?: number;
    /** 时间源（测试注入）；缺省 new Date()。 */
    readonly now?: () => Date;
}

export function createDebugLog(filePath: string | null | undefined, options: DebugLogOptions = {}): DebugLog {
    const maxBytes = options.maxBytes ?? DEFAULT_DEBUG_LOG_MAX_BYTES;
    const truncateFrameChars = options.truncateFrameChars ?? DEFAULT_DEBUG_FRAME_CHARS;
    const now = options.now ?? (() => new Date());
    if (!filePath) {
        return { path: null, write: () => {}, frame: () => {}, readTail: () => "", clear: () => {} };
    }

    let dirEnsured = false;
    let writtenBytes: number | null = null;
    const ensureDir = () => {
        if (dirEnsured) return;
        mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
        dirEnsured = true;
    };
    const currentSize = (): number => {
        if (writtenBytes !== null) return writtenBytes;
        try {
            writtenBytes = statSync(filePath).size;
        } catch {
            writtenBytes = 0;
        }
        return writtenBytes;
    };
    const append = (line: string) => {
        // 调试日志是排障旁路：Windows 并发读/轮转（EBUSY）或磁盘满绝不能抛错打断 ACP 协议流
        try {
            ensureDir();
            const entry = `${line}\n`;
            const entryBytes = Buffer.byteLength(entry);
            // 轮转：只留一代。单行本身就超过上限时也照写（截断规则已把帧限住，自由文本不指望它撑爆）
            const size = currentSize();
            if (size > 0 && size + entryBytes > maxBytes) {
                let realSize: number;
                try {
                    realSize = statSync(filePath).size;
                } catch {
                    realSize = 0;
                }
                writtenBytes = realSize;
                if (realSize > 0 && realSize + entryBytes > maxBytes) {
                    const previous = `${filePath}.1`;
                    try {
                        unlinkSync(previous);
                    } catch {
                        /* .1 不存在时忽略 */
                    }
                    renameSync(filePath, previous);
                    writtenBytes = 0;
                }
            }
            appendFileSync(filePath, entry, { mode: 0o600 });
            writtenBytes = (writtenBytes ?? 0) + entryBytes;
        } catch {
            // 外部删除目录/文件或轮转竞态时失效缓存，下次写入重新探测
            dirEnsured = false;
            writtenBytes = null;
        }
    };
    const stamp = () => now().toISOString();
    /** 帧体：JSON 紧凑序列化（经 replacer 原地脱敏敏感字段）；noise 是原始文本（转义换行）。超长就按 UTF-16 代理对安全截断。 */
    const frameBody = (dir: AcpFrameDir, payload: unknown): string => {
        let body: string;
        if (dir === "noise") body = sanitizeLogLine(String(payload));
        else {
            try {
                body = JSON.stringify(payload, createRedactReplacer()) ?? sanitizeLogLine(String(payload));
            } catch {
                body = sanitizeLogLine(String(payload));
            }
        }
        if (body.length <= truncateFrameChars) return body;
        let cut = truncateFrameChars;
        if (cut > 0 && cut < body.length) {
            const code = body.charCodeAt(cut - 1);
            if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
        }
        return `${body.slice(0, cut)}…[+${body.length - cut} 字符]`;
    };
    return {
        path: filePath,
        write: (line) => append(`${stamp()} ${sanitizeLogLine(line)}`),
        frame: (dir, payload) => append(`${stamp()} ${dir} ${frameBody(dir, payload)}`),
        readTail: (maxBytes = DEFAULT_TAIL_BYTES) => {
            const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : DEFAULT_TAIL_BYTES;
            let fd: number;
            try {
                fd = openSync(filePath, "r");
            } catch (error) {
                const code = (error as NodeJS.ErrnoException)?.code;
                if (code === "ENOENT" || code === "EBUSY" || code === "EPERM" || code === "EACCES") return "";
                throw error;
            }
            try {
                const size = fstatSync(fd).size;
                if (size <= 0) return "";
                const length = Math.min(limit, size);
                const offset = size - length;
                const buffer = Buffer.alloc(length);
                const bytesRead = readSync(fd, buffer, 0, length, offset);
                const slice = buffer.subarray(0, bytesRead);
                // 从文件中间截断时跳过开头的 UTF-8 续字节（0b10xxxxxx），避免把多字节字符腰斩成 \uFFFD
                let start = 0;
                if (offset > 0) {
                    while (start < slice.length && (slice[start] & 0xc0) === 0x80) start += 1;
                }
                return slice.subarray(start).toString("utf8");
            } catch {
                return "";
            } finally {
                try {
                    closeSync(fd);
                } catch {
                    /* ignore */
                }
            }
        },
        clear: () => {
            try {
                if (existsSync(filePath)) {
                    writeFileSync(filePath, "", { mode: 0o600 });
                }
                writtenBytes = 0;
            } catch {
                writtenBytes = null;
                /* Windows 并发读写 EBUSY 或并发删 ENOENT 时忽略 */
            }
            try {
                if (existsSync(`${filePath}.1`)) unlinkSync(`${filePath}.1`);
            } catch {
                /* 忽略并发删除或占用 */
            }
        },
    };
}
