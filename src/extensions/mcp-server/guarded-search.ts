/**
 * 受控目录枚举与递归搜索防护（ls / find / grep）。
 *
 * 覆盖两类穿透面：
 * 1. 当白名单包含 DATA_DIR 的祖先目录时，防止枚举/检索 DATA_DIR 下的凭据与配置；
 * 2. 任意白名单目录内若存在指向 DATA_DIR 或白名单之外的符号链接，防止通过 ls/find/grep
 *    跟随或暴露其条目（isForbiddenSearchEntry 统一执行 lstat + realpath 校验）。
 *
 * 底层执行全部委托给 src/tools/{ls,find,grep}.ts 的共享执行器（runLs / runFind / runGrep），
 * 本文件仅负责白名单路径解析、前置/后置安全过滤、并发槽位限流与安全环境注入。
 */
import { stat } from "node:fs/promises";
import path from "node:path";
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import { createSlotLimiter } from "./slot-limiter.js";
import { getMcpServerContext } from "./ctx.js";
import { resolveDataRootReal } from "./config.js";
import { buildSanitizedShellEnv } from "./guarded-env.js";
import { getDataDirRelUnder, isForbiddenSearchEntry, resolveAllowedPath } from "./path-guard.js";
import type { McpToolCallContext, McpToolDefinition, McpToolResult } from "./tool-adapter.js";

type ScanEntryType = "file" | "dir" | "symlink" | "other";

const FIND_MAX_VISITED_ENTRIES = 50_000;
const MAX_CONCURRENT_FINDS = 4;
const FIND_WAIT_TIMEOUT_MS = 30_000;
const MAX_CONCURRENT_GREPS = 4;
const GREP_WAIT_TIMEOUT_MS = 30_000;
const GREP_MAX_TIMEOUT_SEC = 60;

const findSlotLimiter = createSlotLimiter(MAX_CONCURRENT_FINDS, FIND_WAIT_TIMEOUT_MS);
const grepSlotLimiter = createSlotLimiter(MAX_CONCURRENT_GREPS, GREP_WAIT_TIMEOUT_MS);

/** 将 scanTree 透出的 ScanEntryType 安全映射为 isForbiddenSearchEntry 的 knownType：
 *  仅确定为常规文件/目录时透传以跳过冗余 lstatSync；symlink 或未知类型一律返回 undefined，
 *  交由 isForbiddenSearchEntry 执行 lstat + realpath 越界符号链接防护（零退化）。 */
function mapScanEntryKnownType(entryType: ScanEntryType | undefined): "file" | "directory" | undefined {
    if (entryType === "file") return "file";
    if (entryType === "dir") return "directory";
    return undefined;
}

/**
 * 将相对 POSIX 路径中的 ripgrep/globset 元字符转义为字面量匹配。
 * 采用字符类包裹（`[[]`/`[]]`/`[{]`/`[}]`/`[*]`/`[?]`），在 POSIX 与 Windows 下均可靠
 * （Windows 上 globset 关闭反斜杠转义，不能依赖 `\[`）；POSIX 下的字面反斜杠转义为 `\\`。
 */
export function escapeRgGlobLiteral(relPosix: string): string {
    return relPosix.replace(/[[\]{}*?\\]/g, (ch) => (ch === "\\" ? "\\\\" : `[${ch}]`));
}

function resolveSearchDir(args: Record<string, unknown>, ctx: McpToolCallContext): string {
    const rawPath = typeof args.path === "string" && args.path.trim() !== "" ? args.path : ".";
    return resolveAllowedPath(rawPath, ctx.roots, {
        defaultRoot: ctx.defaultRoot,
        allowRootSelf: true,
    }).absPath;
}

function validateAgainstToolSchema(
    tool: McpToolDefinition,
    rawArgs: Record<string, unknown>,
): Record<string, unknown> {
    return validateToolArguments(
        { name: tool.name, description: tool.description, parameters: tool.inputSchema as never },
        { type: "toolCall", id: `mcp-${Date.now()}`, name: tool.name, arguments: (rawArgs ?? {}) as never },
    ) as Record<string, unknown>;
}

/** 构造派生 McpToolDefinition（非 pi-durable ToolRegistration）。 */
function overrideMcpExecute(
    base: McpToolDefinition,
    handler: McpToolDefinition["execute"],
): McpToolDefinition {
    const wrapped: McpToolDefinition = { ...base };
    wrapped.execute = handler;
    return wrapped;
}

function textResult(text: string): McpToolResult {
    return { content: [{ type: "text", text }], structuredValue: text };
}

/**
 * 包装 ls：先剔除受保护 DATA_DIR 与越界符号链接条目，再套用 limit 与 50KB 截断，
 * 避免暴露越界符号链接，并消除「先 limit 再过滤导致条数不足却报 limit reached」的偏差。
 */
export function wrapGuardedLs(baseLs: McpToolDefinition): McpToolDefinition {
    return overrideMcpExecute(baseLs, async (rawArgs: Record<string, unknown>, ctx: McpToolCallContext): Promise<McpToolResult> => {
        const validated = validateAgainstToolSchema(baseLs, rawArgs);
        if (ctx.signal?.aborted) {
            throw new Error("Operation aborted");
        }
        const dirPath = resolveSearchDir(validated, ctx);
        const dataRootReal = resolveDataRootReal();
        const { text } = getMcpServerContext().host.builtinTools.ls.run({
            dirPath,
            limit: typeof validated.limit === "number" ? validated.limit : undefined,
            signal: ctx.signal,
            noFollowSymlinks: true,
            filterEntry: (fullPath: string, knownType: "file" | "directory" | undefined) => !isForbiddenSearchEntry(fullPath, ctx.roots, dataRootReal, knownType),
        });
        return textResult(text);
    });
}

/** 包装 find：始终先按 isForbiddenSearchEntry 过滤（含 DATA_DIR 与越界符号链接）再截断 limit。 */
export function wrapGuardedFind(baseFind: McpToolDefinition): McpToolDefinition {
    return overrideMcpExecute(baseFind, async (rawArgs: Record<string, unknown>, ctx: McpToolCallContext): Promise<McpToolResult> => {
        const validated = validateAgainstToolSchema(baseFind, rawArgs);
        if (ctx.signal?.aborted) {
            throw new Error("Operation aborted");
        }
        const searchAbs = resolveSearchDir(validated, ctx);
        const dataRootReal = resolveDataRootReal();

        const slot = await findSlotLimiter.acquire(ctx.signal);
        if (slot !== "acquired") {
            throw new Error(
                slot === "aborted"
                    ? "Operation aborted"
                    : `Timed out waiting for a free find execution slot (max ${MAX_CONCURRENT_FINDS} concurrent scans)`,
            );
        }

        try {
            const { text } = await getMcpServerContext().host.builtinTools.find.run({
                searchPath: searchAbs,
                pattern: String(validated.pattern ?? ""),
                limit: typeof validated.limit === "number" ? validated.limit : undefined,
                signal: ctx.signal,
                maxVisitedEntries: FIND_MAX_VISITED_ENTRIES,
                exactLimitCheck: true,
                reportVisitedLimit: false,
                shouldSkipDir: (abs: string, _rel: string, entryType: ScanEntryType | undefined) =>
                    isForbiddenSearchEntry(abs, ctx.roots, dataRootReal, mapScanEntryKnownType(entryType)),
                filterEntry: (entry: { isDirectory: boolean; absolutePath: string; entryType?: ScanEntryType }) =>
                    entry.isDirectory ||
                    !isForbiddenSearchEntry(
                        entry.absolutePath,
                        ctx.roots,
                        dataRootReal,
                        mapScanEntryKnownType(entry.entryType),
                    ),
                filterSingleFile: (abs: string) => !isForbiddenSearchEntry(abs, ctx.roots, dataRootReal),
            });
            return textResult(text);
        } finally {
            findSlotLimiter.release();
        }
    });
}

/** 对 rg --heading 分块输出做二次防线过滤（DATA_DIR 与越界符号链接均剔除）。 */
export function filterGrepHeadingOutput(
    outputText: string,
    searchAbs: string,
    roots: McpToolCallContext["roots"],
    preResolvedDataRoot: string | null,
): string {
    const blocks = outputText.split(/\r?\n\r?\n/);
    const kept: string[] = [];
    for (const block of blocks) {
        const trimmed = block.trim();
        if (!trimmed) continue;
        // 仅放行 grep 自身附加的两类截断提示，避免 `[id]/secret.ts` 这类路径绕过守卫
        if (trimmed.startsWith("[已达到 ") || trimmed.startsWith("[输出已截断至 ")) {
            kept.push(block);
            continue;
        }
        const firstLine = trimmed.split(/\r?\n/, 1)[0]?.trim() ?? "";
        if (!firstLine) continue;
        const candidateAbs = path.resolve(searchAbs, firstLine);
        if (isForbiddenSearchEntry(candidateAbs, roots, preResolvedDataRoot)) {
            continue;
        }
        kept.push(block);
    }
    return kept.join("\n\n").trim();
}

/** 包装 grep：统一以搜索目标目录为 cwd 运行 rg，消除基准目录差异导致二次过滤双拼；
 *  同时对 DATA_DIR 仅注入锚定搜索根的负向 glob，并施加并发上限。 */
export function wrapGuardedGrep(baseGrep: McpToolDefinition): McpToolDefinition {
    return overrideMcpExecute(baseGrep, async (rawArgs: Record<string, unknown>, ctx: McpToolCallContext): Promise<McpToolResult> => {
        const validated = validateAgainstToolSchema(baseGrep, rawArgs);
        if (ctx.signal?.aborted) {
            throw new Error("操作已中止");
        }
        const searchAbs = resolveSearchDir(validated, ctx);

        let searchStat;
        try {
            searchStat = await stat(searchAbs);
        } catch {
            throw new Error(`Path not found: ${searchAbs}`);
        }

        const dataRootReal = resolveDataRootReal();

        // 若搜索单个文件本身位于禁区或非法符号链接，直接空结果
        if (!searchStat.isDirectory() && isForbiddenSearchEntry(searchAbs, ctx.roots, dataRootReal)) {
            return textResult("未找到匹配项");
        }

        const rgCwd = searchStat.isDirectory() ? searchAbs : path.dirname(searchAbs);
        const searchArg = searchStat.isDirectory() ? "." : path.basename(searchAbs);
        const dataDirRel = searchStat.isDirectory() ? getDataDirRelUnder(searchAbs, dataRootReal) : null;

        // 仅使用锚定搜索根的负向 glob（!/<rel> 与 !/<rel>/**），避免 !data 误伤子目录如 src/data/**
        const extraGlobs = dataDirRel
            ? (() => {
                  const escaped = escapeRgGlobLiteral(dataDirRel);
                  return [`!/${escaped}`, `!/${escaped}/**`];
              })()
            : undefined;

        // 在占用并发槽位之前先确保 rg 已就绪，防止冷启动下载 rg 占满并饿死全部并发槽位
        const rgPath = await getMcpServerContext().host.builtinTools.ensureBinary("rg");
        if (!rgPath) {
            throw new Error("ripgrep (rg) is not available and could not be downloaded");
        }
        if (ctx.signal?.aborted) {
            throw new Error("操作已中止");
        }

        const slot = await grepSlotLimiter.acquire(ctx.signal);
        if (slot !== "acquired") {
            throw new Error(
                slot === "aborted"
                    ? "操作已中止"
                    : `Timed out waiting for a free grep execution slot (max ${MAX_CONCURRENT_GREPS} concurrent searches)`,
            );
        }

        const rawTimeoutSec = Number.isFinite(ctx.config.defaultShellTimeoutSec)
            ? ctx.config.defaultShellTimeoutSec
            : 30;
        const grepTimeoutSec = Math.min(GREP_MAX_TIMEOUT_SEC, Math.max(1, rawTimeoutSec));

        let rawText: string;
        try {
            rawText = await getMcpServerContext().host.builtinTools.grep.run({
                pattern: String(validated.pattern ?? ""),
                cwd: rgCwd,
                searchArg,
                glob: typeof validated.glob === "string" ? validated.glob : undefined,
                ignoreCase: validated.ignoreCase === true,
                literal: validated.literal === true,
                context: typeof validated.context === "number" ? validated.context : 0,
                limit: typeof validated.limit === "number" && validated.limit > 0 ? validated.limit : 100,
                extraGlobs,
                env: buildSanitizedShellEnv(process.env),
                timeoutMs: grepTimeoutSec * 1000,
                signal: ctx.signal,
            });
        } finally {
            grepSlotLimiter.release();
        }

        const safeText =
            rawText === "未找到匹配项"
                ? rawText
                : filterGrepHeadingOutput(rawText, rgCwd, ctx.roots, dataRootReal) || "未找到匹配项";
        return textResult(safeText);
    });
}
