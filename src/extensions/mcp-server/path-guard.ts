/**
 * 多根目录白名单路径守卫。
 *
 * 复用核心 @/server/workspace/path-safety 的 resolveSafe（拒绝 NUL、穿越、
 * 逐段 lstat 禁符号链接），叠加以下安全守卫：
 * - 多根匹配（优先最长根）与相对路径/baseDir 解析；
 * - 逐段安全校验：拒绝 Windows 尾随点/空格变形（如 `.. `、`foo.`）与设备保留名（CON/NUL/COM1 等）；
 * - 逐段 `lstat` 禁符号链接与 Win32 8.3 短名展开校验；
 * - 运行期 DATA_DIR 敏感目录硬隔离（即使白名单根是 DATA_DIR 的祖先目录，也禁止访问 DATA_DIR 内凭据/配置，
 *   除非命中显式授权的 agent 工作区子目录）；
 * - allowRootSelf=false 时拒绝命中任意白名单根目录自身或其祖先（防嵌套白名单下误删/误移子根）。
 */
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { getMcpServerContext, stripWin32ExtendedPrefix } from "./ctx.js";
import { isSameOrSubpath, normalizePathForCompare, resolveDataRootReal, type ResolvedRoot } from "./config.js";

function resolveSafe(rootDir: string, rel: string): string {
    return getMcpServerContext().host.resolveSafePath(rootDir, rel);
}

function toGuardError(error: unknown): McpPathGuardError {
    if (error instanceof McpPathGuardError) return error;
    const status = (error as { httpStatus?: unknown } | null)?.httpStatus;
    const msg = error instanceof Error ? error.message : String(error);
    return new McpPathGuardError(msg, status === 400 ? "INVALID" : "OUTSIDE_ROOTS");
}

export class McpPathGuardError extends Error {
    constructor(message: string, public readonly code: "NO_ROOTS" | "OUTSIDE_ROOTS" | "FORBIDDEN" | "INVALID" = "OUTSIDE_ROOTS") {
        super(message);
        this.name = "McpPathGuardError";
    }
}

export interface ResolvedAllowedPath {
    readonly absPath: string;
    readonly root: ResolvedRoot;
    /** 相对 root.path 的 POSIX 风格路径（根目录自身为 ""）。 */
    readonly relPath: string;
}

export interface ResolveAllowedOptions {
    /** 相对路径基准根；省略时回退 roots[0]。 */
    defaultRoot?: ResolvedRoot;
    /** 可选相对路径基准目录（如 withCwd 派生目录，必须位于某白名单根内）；省略时取 defaultRoot.path。 */
    baseDir?: string;
    /** 是否允许命中根目录自身或其祖先（读/列目录为 true；删除/移动为 false）。 */
    allowRootSelf?: boolean;
}

const WIN_DRIVE_RE = /^[a-zA-Z]:[\\/]/;
const WIN_RESERVED_DEVICE_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

function isAbsoluteInput(p: string): boolean {
    return isAbsolute(p) || WIN_DRIVE_RE.test(p);
}

/** 尽力展开已存在路径的真实磁盘路径（优先 realpathSync.native，兼容符号链接与 Win32 8.3 短名）。 */
function tryRealpath(absPath: string): string | null {
    try {
        const real =
            typeof realpathSync.native === "function"
                ? realpathSync.native(absPath)
                : realpathSync(absPath);
        return stripWin32ExtendedPrefix(real);
    } catch {
        return null;
    }
}

/** 仅做词法判定：单个规范路径是否落在受保护 DATA_DIR 内且不在已授权 agent 工作区子目录内。 */
function isLexicallyForbiddenDataDir(
    absPath: string,
    roots: readonly ResolvedRoot[],
    dataRootReal: string,
): boolean {
    const normTarget = normalizePathForCompare(absPath);
    const normDataRoot = normalizePathForCompare(dataRootReal);
    if (!isSameOrSubpath(normTarget, normDataRoot)) return false;

    for (const root of roots) {
        if (root.source !== "agent") continue;
        const normRoot = normalizePathForCompare(root.path);
        if (normRoot !== normDataRoot && isSameOrSubpath(normRoot, normDataRoot) && isSameOrSubpath(normTarget, normRoot)) {
            return false;
        }
    }
    return true;
}

/** 校验 Win32 相对段中不含 NTFS Alternate Data Stream（`:`）。 */
function assertNoWindowsAds(rel: string): void {
    if (process.platform !== "win32") return;
    if (rel.includes(":")) {
        throw new McpPathGuardError("Path may not contain ':' (Windows ADS is forbidden)", "FORBIDDEN");
    }
}

/**
 * 校验相对路径的每一段不包含危险变形：
 * - 去除尾部 `.` / 空格后变成 `""` / `"."` / `".."`（防 `.. ` / `.. .` 在 Win32 归一化层逃逸）；
 * - Windows 平台上禁止任何段以 `.` 或空格结尾，以及保留设备名（CON/PRN/AUX/NUL/COM1..9/LPT1..9）。
 */
function assertRelativeSegmentsSafe(rel: string): void {
    if (!rel || rel === "." || rel === "./" || rel === ".\\") return;
    const rawSegments = rel.split(/[\\/]+/);
    for (const seg of rawSegments) {
        if (seg === "" || seg === ".") continue;
        if (seg === "..") {
            // 交给 resolveSafe 统一判定是否越界；但若混带空格/点则在下方直接拦截
            continue;
        }
        const stripped = seg.replace(/[. ]+$/, "");
        if (stripped === "" || stripped === "." || stripped === "..") {
            throw new McpPathGuardError(`Unsafe path segment: ${JSON.stringify(seg)}`, "FORBIDDEN");
        }
        if (process.platform === "win32") {
            if (/[. ]$/.test(seg)) {
                throw new McpPathGuardError(`Trailing dots or spaces are forbidden on Windows: ${JSON.stringify(seg)}`, "FORBIDDEN");
            }
            if (WIN_RESERVED_DEVICE_RE.test(seg)) {
                throw new McpPathGuardError(`Reserved Windows device name is forbidden: ${JSON.stringify(seg)}`, "FORBIDDEN");
            }
        }
    }
}

/**
 * 判断目录扫描/搜索条目（ls / find / grep）是否应被剔除：
 * 1. 词法落入受保护 DATA_DIR（显式授权的 agent 工作区除外）；
 * 2. 条目本身是符号链接（含 Windows junction）且真实目标落入 DATA_DIR、越出全部白名单根目录或悬空不可解析。
 *
 * 性能说明：已由 resolveAllowedPath 规范化的搜索根下，非符号链接常规条目仅执行词法检查，
 * 仅对符号链接调用 tryRealpath，避免全树遍历触发数万次 realpath 系统调用。
 * knownType：调用方已知条目类型（来自同一次遍历的权威元数据，如 FileInfo.kind /
 * FileSearchMatch.dir）时传入——非 symlink 直接跳过 lstatSync，大目录扫描
 * 少几千次同步系统调用（audit P2）；未知传 undefined，按旧路径 lstat 判定。
 */
export function isForbiddenSearchEntry(
    entryAbs: string,
    roots: readonly ResolvedRoot[],
    preResolvedDataRoot?: string | null,
    knownType?: "file" | "directory" | "symlink",
): boolean {
    const dataRootReal = preResolvedDataRoot !== undefined ? preResolvedDataRoot : resolveDataRootReal();
    if (dataRootReal && isLexicallyForbiddenDataDir(entryAbs, roots, dataRootReal)) {
        return true;
    }

    // 类型已权威且非 symlink：词法检查通过即放行，无 realpath 面
    if (knownType !== undefined && knownType !== "symlink") return false;

    let st: ReturnType<typeof lstatSync>;
    try {
        st = lstatSync(entryAbs);
    } catch {
        return false;
    }
    if (!st.isSymbolicLink()) return false;

    const real = tryRealpath(entryAbs);
    if (!real) return true;
    if (dataRootReal && isLexicallyForbiddenDataDir(real, roots, dataRootReal)) {
        return true;
    }
    return !roots.some((root) => isSameOrSubpath(real, root.path));
}

/**
 * 若 dirAbs 是 SeedAgent DATA_DIR 的严格祖先目录，返回 DATA_DIR 相对 dirAbs 的 POSIX 路径
 * （例如 "data" 或 ".seedagent"）；否则返回 null。
 */
export function getDataDirRelUnder(dirAbs: string, preResolvedDataRoot?: string | null): string | null {
    const dataRootReal = preResolvedDataRoot !== undefined ? preResolvedDataRoot : resolveDataRootReal();
    if (!dataRootReal) return null;
    const normDir = normalizePathForCompare(dirAbs);
    const normDataRoot = normalizePathForCompare(dataRootReal);
    if (normDir === normDataRoot || !isSameOrSubpath(normDataRoot, normDir)) return null;
    const rel = relative(stripWin32ExtendedPrefix(dirAbs), dataRootReal).replace(/\\/g, "/");
    return rel && !rel.startsWith("..") ? rel : null;
}

/**
 * 校验逐段不存在符号链接、真实磁盘路径（含 Win32 8.3 短名展开）仍落在 rootReal 之内，
 * 且未闯入 SeedAgent 敏感 DATA_DIR（显式勾选的 agent 工作区自身内部除外）。
 *
 * 返回用真实磁盘路径规范化后的绝对路径（已存在的最长前缀以 realpathSync.native 展开，
 * 不存在的尾部段按原样拼接），防止未展开的 8.3 短名逃逸到下游 assertNotRootOrRootAncestor 或文件句柄。
 */
function verifyInsideRootReal(
    matchedRoot: ResolvedRoot,
    absTarget: string,
    roots: readonly ResolvedRoot[],
): string {
    const rootReal = matchedRoot.path;
    const normRoot = normalizePathForCompare(rootReal);
    const normTarget = normalizePathForCompare(absTarget);
    if (!normRoot || !isSameOrSubpath(normTarget, normRoot)) {
        throw new McpPathGuardError(`Path is outside allowed root: ${absTarget}`, "OUTSIDE_ROOTS");
    }

    const dataRootReal = resolveDataRootReal();
    const assertNotForbiddenDataDir = (candidateAbs: string): void => {
        if (!dataRootReal) return;
        if (isLexicallyForbiddenDataDir(candidateAbs, roots, dataRootReal)) {
            throw new McpPathGuardError(
                `Access to SeedAgent data directory is forbidden: ${candidateAbs}`,
                "FORBIDDEN",
            );
        }
    };

    // 先做词法级 DATA_DIR 隔离
    assertNotForbiddenDataDir(absTarget);

    if (normTarget === normRoot) return rootReal;

    const rel = relative(rootReal, absTarget);
    assertNoWindowsAds(rel);
    assertRelativeSegmentsSafe(rel);

    const parts = rel.split(sep).filter(Boolean);
    let cur = rootReal;
    let canonicalPrefix = rootReal;
    let expandedCount = 0;

    for (let i = 0; i < parts.length; i++) {
        const part = parts[i]!;
        cur = cur + sep + part;
        try {
            const st = lstatSync(cur);
            if (st.isSymbolicLink()) {
                throw new McpPathGuardError(`Symlinks are not allowed: ${cur}`, "FORBIDDEN");
            }
            if (process.platform === "win32") {
                const expanded = stripWin32ExtendedPrefix(realpathSync.native(cur));
                const normExp = normalizePathForCompare(expanded);
                if (!isSameOrSubpath(normExp, normRoot)) {
                    throw new McpPathGuardError(`Resolved path escaped root: ${cur}`, "OUTSIDE_ROOTS");
                }
                // 关键（P0-1）：8.3 短名展开后立即复核 DATA_DIR 隔离，防止 SEEDAG~1 绕过词法检查
                assertNotForbiddenDataDir(expanded);
                canonicalPrefix = expanded;
                expandedCount = i + 1;
            }
        } catch (error: unknown) {
            const err = error as { code?: string };
            if (err?.code === "ENOENT") break;
            if (error instanceof McpPathGuardError) throw error;
            throw new McpPathGuardError(
                `Path verification failed: ${error instanceof Error ? error.message : String(error)}`,
                "INVALID",
            );
        }
    }

    const canonicalAbs =
        expandedCount > 0
            ? expandedCount < parts.length
                ? join(canonicalPrefix, ...parts.slice(expandedCount))
                : canonicalPrefix
            : absTarget;

    // 对最终规范化路径（如已展开短名父目录 + 不存在的新文件名）再复核一次边界与 DATA_DIR 隔离
    if (!isSameOrSubpath(canonicalAbs, rootReal)) {
        throw new McpPathGuardError(`Resolved path escaped root: ${canonicalAbs}`, "OUTSIDE_ROOTS");
    }
    assertNotForbiddenDataDir(canonicalAbs);

    return canonicalAbs;
}

/** 破坏性操作（allowRootSelf=false）禁止命中任意白名单根自身、其祖先，以及 DATA_DIR 自身或其严格祖先。 */
function assertNotRootOrRootAncestor(absPath: string, roots: readonly ResolvedRoot[]): void {
    const normTarget = normalizePathForCompare(absPath);
    for (const root of roots) {
        const normRoot = normalizePathForCompare(root.path);
        if (normTarget === normRoot) {
            throw new McpPathGuardError("Operation is not allowed on a root directory itself", "FORBIDDEN");
        }
        if (isSameOrSubpath(normRoot, normTarget)) {
            throw new McpPathGuardError(
                `Operation is not allowed on an ancestor of authorized root "${root.label}"`,
                "FORBIDDEN",
            );
        }
    }

    // 关键（P0-2）：禁止对 DATA_DIR 及其任意严格祖先执行删除/移动/覆写操作，
    // 防止在白名单包含 DATA_DIR 祖先目录时移走整个目录架空 DATA_DIR 隔离或删毁数据目录。
    const dataRootReal = resolveDataRootReal();
    if (dataRootReal && isSameOrSubpath(dataRootReal, normTarget)) {
        throw new McpPathGuardError(
            "Operation is not allowed on SeedAgent data directory or its ancestor",
            "FORBIDDEN",
        );
    }
}

/** 在白名单根中按最长前缀匹配绝对路径。 */
function matchLongestRoot(candidateAbs: string, roots: readonly ResolvedRoot[]): ResolvedRoot | undefined {
    const normCandidate = normalizePathForCompare(candidateAbs);
    const sortedRoots = [...roots].sort((a, b) => b.path.length - a.path.length);
    for (const root of sortedRoots) {
        const normRoot = normalizePathForCompare(root.path);
        if (!normRoot) continue;
        if (isSameOrSubpath(normCandidate, normRoot)) {
            return root;
        }
    }
    return undefined;
}

/**
 * 在白名单根目录集合内安全解析路径（同时支持相对路径和绝对路径）。
 */
export function resolveAllowedPath(
    inputPath: string,
    roots: readonly ResolvedRoot[],
    options: ResolveAllowedOptions = {},
): ResolvedAllowedPath {
    if (roots.length === 0) {
        throw new McpPathGuardError(
            "No allowed roots configured. Add at least one directory or agent workspace in mcp-server settings.",
            "NO_ROOTS",
        );
    }
    if (typeof inputPath !== "string") {
        throw new McpPathGuardError("Path must be a string", "INVALID");
    }
    if (inputPath.includes("\0")) {
        throw new McpPathGuardError("Path contains NUL byte", "INVALID");
    }

    const allowRootSelf = options.allowRootSelf ?? true;
    // 有意裁剪首尾空白（与 Win32 路径归一化保持一致；POSIX 下含首尾空格的极端文件名不作为 MCP 路径开放）
    const trimmed = inputPath.trim();

    // 相对路径（含空串 / "."）
    if (!isAbsoluteInput(trimmed)) {
        assertNoWindowsAds(trimmed);
        assertRelativeSegmentsSafe(trimmed);

        // 若指定了 baseDir（如 withCwd 派生的子目录），以 baseDir 为相对起点解析并复核归属根
        if (options.baseDir) {
            const baseAbs = stripWin32ExtendedPrefix(resolve(options.baseDir));
            const candidateAbs = stripWin32ExtendedPrefix(resolve(baseAbs, trimmed || "."));
            const matchedRoot = matchLongestRoot(candidateAbs, roots);
            if (!matchedRoot) {
                throw new McpPathGuardError(
                    `Path "${inputPath}" escapes authorized roots`,
                    "OUTSIDE_ROOTS",
                );
            }
            const relNative = relative(matchedRoot.path, candidateAbs);
            assertNoWindowsAds(relNative);
            assertRelativeSegmentsSafe(relNative);
            let absPath: string;
            try {
                absPath = stripWin32ExtendedPrefix(resolveSafe(matchedRoot.path, relNative));
            } catch (error) {
                throw toGuardError(error);
            }
            const canonicalAbs = verifyInsideRootReal(matchedRoot, absPath, roots);
            const finalRoot = matchLongestRoot(canonicalAbs, roots) ?? matchedRoot;
            if (!allowRootSelf) {
                assertNotRootOrRootAncestor(canonicalAbs, roots);
            }
            const rel = relative(finalRoot.path, canonicalAbs).replace(/\\/g, "/");
            return { absPath: canonicalAbs, root: finalRoot, relPath: rel };
        }

        const baseRoot = options.defaultRoot ?? roots[0]!;
        let absPath: string;
        try {
            absPath = stripWin32ExtendedPrefix(resolveSafe(baseRoot.path, trimmed));
        } catch (error) {
            const httpStatus = (error as { httpStatus?: unknown } | null)?.httpStatus;
            if ((error as { name?: unknown } | null)?.name === "PathSafetyError" || typeof httpStatus === "number") {
                throw new McpPathGuardError(
                    error instanceof Error ? error.message : String(error),
                    httpStatus === 400 ? "INVALID" : "OUTSIDE_ROOTS",
                );
            }
            throw error;
        }
        const canonicalAbs = verifyInsideRootReal(baseRoot, absPath, roots);
        const finalRoot = matchLongestRoot(canonicalAbs, roots) ?? baseRoot;
        if (!allowRootSelf) {
            assertNotRootOrRootAncestor(canonicalAbs, roots);
        }
        const rel = relative(finalRoot.path, canonicalAbs).replace(/\\/g, "/");
        return { absPath: canonicalAbs, root: finalRoot, relPath: rel };
    }

    // 绝对路径：优先匹配路径最长的白名单根（处理嵌套白名单场景）
    const strippedTrimmed = stripWin32ExtendedPrefix(trimmed);
    const candidateAbs = stripWin32ExtendedPrefix(resolve(strippedTrimmed));
    const matchedRoot = matchLongestRoot(candidateAbs, roots);
    if (!matchedRoot) {
        throw new McpPathGuardError(
            `Path "${inputPath}" is outside all allowed roots (${roots.map((r) => r.path).join(", ")})`,
            "OUTSIDE_ROOTS",
        );
    }

    const relNative = relative(matchedRoot.path, candidateAbs);
    assertNoWindowsAds(relNative);
    assertRelativeSegmentsSafe(relNative);

    // 对原始输入落在 matchedRoot 后的片段也做一次检查（防 resolve() 提前消掉 `.. ` 之前的问题）；
    // 先剥除 Win32 `\\?\` 扩展前缀再切片，避免长路径偏移错位。
    const rawAfterRoot = strippedTrimmed.replace(/[\\/]+/g, sep);
    const rawNorm = normalizePathForCompare(rawAfterRoot);
    const rootNorm = normalizePathForCompare(matchedRoot.path);
    if (rawNorm.startsWith(rootNorm + sep)) {
        const rootPrefixLen = stripWin32ExtendedPrefix(matchedRoot.path).replace(/[\\/]+$/, "").length;
        const rawSuffix = rawAfterRoot.slice(rootPrefixLen + 1);
        assertRelativeSegmentsSafe(rawSuffix);
    }

    let absPath: string;
    try {
        absPath = stripWin32ExtendedPrefix(resolveSafe(matchedRoot.path, relNative));
    } catch (error) {
        const httpStatus = (error as { httpStatus?: unknown } | null)?.httpStatus;
        if ((error as { name?: unknown } | null)?.name === "PathSafetyError" || typeof httpStatus === "number") {
            throw new McpPathGuardError(
                error instanceof Error ? error.message : String(error),
                httpStatus === 400 ? "INVALID" : "OUTSIDE_ROOTS",
            );
        }
        throw error;
    }

    const canonicalAbs = verifyInsideRootReal(matchedRoot, absPath, roots);
    const finalRoot = matchLongestRoot(canonicalAbs, roots) ?? matchedRoot;
    if (!allowRootSelf) {
        assertNotRootOrRootAncestor(canonicalAbs, roots);
    }
    const rel = relative(finalRoot.path, canonicalAbs).replace(/\\/g, "/");
    return { absPath: canonicalAbs, root: finalRoot, relPath: rel };
}
