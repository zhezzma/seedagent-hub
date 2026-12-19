/**
 * deliverables 纯函数层：候选抽取（shell 命令文本；引号区间感知）、git 状态归并、
 * 路径归一、仓发现。零重型依赖（node:fs/path + parse-status 纯解析），
 * 独立可测；接线与 git 调用在 index.ts。
 */
import { statSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { isAbsolute, join, normalize } from "node:path";
// win32 判定与规范化不随平台：Windows 部署的盘符/UNC 路径在 Linux 会话里也会出现
// （模型输出的路径、跨平台同步的工作区清单）；node:path 的 isAbsolute/normalize 是
// 平台本位判定，单独引入 win32 视图补盲（修复：Linux 上 "D:/x/y.ts" 被当相对路径
// 拼接，以及 "D:\a\b\..\c.ts" 在 Linux 上未按 win32 折叠 ".."）
import { isAbsolute as isAbsoluteWin32, join as joinWin32, normalize as normalizeWin32 } from "node:path/win32";

import { parsePorcelainV1Z, type ParsedStatus } from "./parse-status.js";

function stripWindowsExtendedPrefix(p: string): string {
    return p.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "");
}

// ─── 路径工具 ──────────────────────────────────────────────────────────

/** 跨平台绝对路径判定：POSIX 绝对路径或 Windows 盘符/UNC 路径。 */
const isAnyAbsolute = (p: string): boolean => isAbsolute(p) || isAbsoluteWin32(p);

/** 判定是否为 Windows 风格路径（盘符 / 双斜杠 UNC 含正斜杠归一化后的 //server/share /
 *  单反斜杠根相对 \foo——POSIX 路径不会以 \ 开头）：这些路径必须走 win32 归一化，
 *  否则 \foo\..\bar 这类根相对路径在 POSIX normalize 下 .. 不被折叠（audit P2）。
 *  取舍：`//a/b` 在 POSIX 是手误双斜杠、在 Windows 是 UNC，字典上不可区分——本仓选择
 *  「跨平台 UNC 优先」（Windows 部署的 UNC 路径也会出现在 Linux 会话里），因此
 *  `//tmp/foo` 按 UNC 处理、`..` 不上溯共享根。改为 POSIX 优先会破坏该既有不变量。 */
const isWin32StylePath = (p: string): boolean =>
    /^(?:[A-Za-z]:[\\/]|(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+|\\[^\\])/.test(p);

/** 候选路径 → 绝对路径（统一正斜杠）。相对路径按调用方传入的 cwd 解析——
 *  调用方保证与工具 resolveToolPath 同一不变量（agent 级 cwd）。 */
export function toAbsPath(raw: string, cwd: string): string {
    const trimmed = raw.trim().replace(/^["']|["']$/g, "");
    if (!trimmed) return "";
    const stripped = stripWindowsExtendedPrefix(trimmed);
    let abs: string;
    if (isAnyAbsolute(stripped)) {
        abs = isWin32StylePath(stripped) ? normalizeWin32(stripped) : normalize(stripped);
    } else {
        const cleanCwd = stripWindowsExtendedPrefix(cwd);
        abs = isWin32StylePath(cleanCwd)
            ? normalizeWin32(joinWin32(cleanCwd, stripped))
            : normalize(join(cleanCwd, stripped));
    }
    return stripWindowsExtendedPrefix(abs).replace(/\\/g, "/");
}

export const toFwd = (p: string): string => p.replace(/\\/g, "/");

// ─── 候选抽取（工具输入侧：shell 命令文本） ────────────────────────────

/** 引号感知空白切分 + 剥引号 + 跳过 flag token */
export function tokenize(tail: string): string[] {
    const tokens: string[] = [];
    for (const match of tail.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) {
        const token = match[1] ?? match[2] ?? match[3] ?? "";
        if (!token || token.startsWith("-")) continue;
        tokens.push(token);
    }
    return tokens;
}

/** 单行引号区间（含首尾引号位置）：命令词/重定向符号落在区间内 → 是
 *  数据不是语法。引号串是 echo/sed 的操作文本——`echo "use > bar.md"`
 *  的 > 与 `echo "please rm foo.md"` 的 rm 不构成写目标/命令；不拦的话
 *  幻影候选以写语法等级（mention=false）绕过提及级并行让位门，证据
 *  等级倒挂。与引号包真目标 `> "my file.txt"` 的区别：真重定向的 >
 *  在引号外。未闭合引号算到段尾。 */
function quotedRanges(segment: string): Array<[number, number]> {
    const ranges: Array<[number, number]> = [];
    let quote: string | null = null;
    let start = -1;
    for (let i = 0; i < segment.length; i++) {
        const ch = segment[i];
        if (quote === null) {
            if (ch === '"' || ch === "'") {
                quote = ch;
                start = i;
            }
        } else if (ch === quote) {
            ranges.push([start, i]);
            quote = null;
        }
    }
    if (quote !== null) ranges.push([start, segment.length - 1]);
    return ranges;
}

const inQuotedRange = (pos: number, ranges: ReadonlyArray<[number, number]>): boolean =>
    ranges.some(([start, end]) => pos >= start && pos <= end);

/** 命令文本中的写语法目标（低置信候选）：删除命令目标、双操作数命令的
 *  末操作数（mv/cp 类）、tee/Out-File 目标、> / >> 重定向目标。
 *  只读命令（cat/ls/grep）不收——误报由 git 关卡兜底过滤。
 *
 *  cd 线程化：按 &&/||/;/换行 分段，cd/Set-Location 段更新虚拟 cwd（相对段
 *  累积、绝对段替换、cd -/~ 不可解跳过），后续段的相对目标挂 hint 前缀
 *  ——`cd sub && rm a.log` 的目标不再错位到调用 cwd。
 *  git commit 段守卫：未加引号的 -m 消息里出现 rm/del 等命令词会误配，
 *  该段跳过命令词族抽取（重定向仍算——未加引号的 > 是真 shell 语义）。 */
export function extractShellWriteTargets(command: string): Array<{ path: string; deleted: boolean }> {
    const out: Array<{ path: string; deleted: boolean }> = [];
    if (!command) return out;
    // heredoc 体整段摘除（在引号剥离之前）：<<MARK/<<'MARK' 后到结束标记间的
    // 文本是纯数据（体内引号无 shell 语义），不摘的话引号剥离会把 cd 路径
    // 引号与体内引号链式错配成「多行引号串」，把 `cat > gen.py <<'EOF'` 的
    // 写目标所在段整段剥掉（实测 main-3816/3774 并行会话：gen.py 零抽取）。
    // 摘体不摘头：写目标在头部段（cat > gen.py），残留的 << 不匹配重定向
    // 正则（只认 >）；未加引号标记（<<EOF）同样摘——体不是命令语法。
    // 尾部换行一并吞掉（替换为 <<MARK + 空格）：残留换行会让后续引号剥离把
    // cd 引号与下一段 echo "..." 的引号错配成多行串，再次吃掉头部写目标
    //（实测 main-3816 重测：体后跟 echo "--- gen.py ---" 的命令全军覆没）
    command = stripHeredocBodies(command);
    // 多行引号串整体剥离（git commit -m 的多行消息 / node -e 脚本体）：引号内
    // 换行几乎必然是消息/脚本文本而非文件路径，而段落切分（含 \n）会把正文
    // 碎片当命令语法解析——commit 信息里文档化的「rm a.log」「cd sub」字样
    // 变成幻影删除候选，还经 cd 线程化挂上正文当目录前缀（实测）。单行引号
    // 串保留（含空格的路径如 "a b.txt" 靠它）
    command = command.replace(/"[^"]*\n[^"]*"/g, '""').replace(/'[^']*\n[^']*'/g, "''");
    const unquote = (token: string): string => token.replace(/^["']|["']$/g, "");
    let cwdHint: string | undefined;
    for (const segment of command.split(/&&|\|\||;|\n/)) {
        const cd = segment.match(/(?:^|[\s&|()])(?:cd|Set-Location|sl)\s+("[^"]+"|'[^']+'|[^\s;&|)]+)/);
        // 引号区间先行：段内命令词/重定向符号落在区间内即数据不是语法
        const quotes = quotedRanges(segment);
        if (cd && !inQuotedRange((cd.index ?? 0) + (cd[0].match(/^[\s;&|()]+/)?.[0].length ?? 0), quotes)) {
            const target = unquote(cd[1]).replace(/\\/g, "/");
            if (target && target !== "-" && !target.startsWith("~")) {
                cwdHint = isAnyAbsolute(target) ? target : cwdHint ? `${cwdHint}/${target}` : target;
            }
        }
        const push = (raw: string, deleted: boolean): void => {
            const clean = unquote(raw);
            if (!clean || /^\d+$/.test(clean)) return; // 空串 / fd 数字（2>&1 的 "1"）
            // Windows 特殊设备名（含经典「带扩展名仍是设备」如 NUL.txt）：existsSync 恒真，
            // `npm test > NUL` 之类会变成永真候选
            if (/^(?:NUL|CON|PRN|AUX|COM[1-9]|LPT[1-9])(\.[^.]*)?$/i.test(clean) || clean === "/dev/null") return;
            out.push({ path: cwdHint && !isAnyAbsolute(clean) ? `${cwdHint}/${clean}` : clean, deleted });
        };
        for (const match of segment.matchAll(/(?:^|[\s;&|()])(?:\d)?&?>{1,2}\s*("[^"]+"|'[^']+'|[^\s;&|]+)/g)) {
            if (inQuotedRange(match.index! + match[0].indexOf(">"), quotes)) continue;
            push(match[1], false);
        }
        if (/^\s*git\s+commit\b/.test(segment)) continue; // -m 消息文本里的命令词是噪声
        for (const match of segment.matchAll(/(?:^|[\s;&|()])(rm|Remove-Item|ri|del|erase)\s+([^;&|]+)/gi)) {
            if (inQuotedRange(match.index! + match[0].indexOf(match[1]), quotes)) continue;
            for (const token of tokenize(match[2])) push(token, true);
        }
        for (const match of segment.matchAll(/(?:^|[\s;&|()])(mv|move|Move-Item|cp|copy|Copy-Item)\s+([^;&|]+)/gi)) {
            if (inQuotedRange(match.index! + match[0].indexOf(match[1]), quotes)) continue;
            const tokens = tokenize(match[2]);
            if (tokens.length < 2) continue;
            // mv 家族（mv/move/Move-Item/git mv）源操作数也被删除（移走）；cp 源不删。
            // 源作候选后 git D/ rename 由下游分派，mv 源不再漏报
            const isMove = /^m/i.test(match[1]);
            if (isMove) for (let i = 0; i < tokens.length - 1; i++) push(tokens[i], true);
            push(tokens[tokens.length - 1], false);
        }
        for (const match of segment.matchAll(/(?:^|[\s;&|()])(tee|Out-File)\s+([^;&|]+)/gi)) {
            if (inQuotedRange(match.index! + match[0].indexOf(match[1]), quotes)) continue;
            const tokens = tokenize(match[2]);
            if (tokens.length >= 1) push(tokens[0], false);
        }
    }
    return out;
}

/** 引擎缓存/构建产物剪枝目录（tools/grep.ts 的 rg glob 黑名单同源，
 *  定位扫描不进这些目录——Unity Library/node_modules 动辄几十万条目） */
const PRUNE_DIRS = new Set([".git", ".svn", "Library", "Temp", "DerivedDataCache", "Intermediate", "Build", "Binaries", "node_modules", "__pycache__", ".cache"]);

/** 无引号裸 token 只认的常见源文档扩展（压噪：os.path.join/io.open 等
 *  代码标识符的点后缀不在此列，不进候选；带引号的字符串信号更强，
 *  任意字母扩展都收，误报由 git/mtime 门淘汰） */
const KNOWN_EXTS = new Set("md markdown txt rst py cs js ts tsx jsx mjs cjs json yaml yml toml xml html htm css scss less sql sh bash zsh ps1 go rs java c cpp cc cxx h hpp hh lua vue svelte kt swift rb php dart ini cfg conf log csv lock tex proto gradle cmake".split(" "));

const DEVICE_OR_NULL = /^(?:NUL|CON|PRN|AUX|COM[1-9]|LPT[1-9])(\.[^.]*)?$/i;

export interface ShellMentions {
    /** 像文件名/路径的字符串（原样形态：可能裸名/相对/绝对） */
    paths: string[];
    /** 命令里最后一个 cd 的目标（相对名解析基准；相对 cd 累积） */
    cdHint: string | undefined;
}

/** 命令全文（含 heredoc 脚本体）里的路径提及（宽收集，低置信）。
 *
 *  动机：python/node 脚本的写动作在代码里（io.open(p,'w')），shell 写
 *  语法抽取结构性看不见（gamer-50134 实测：python3 - <<EOF 改 spec 文档
 *  整轮零候选）。收集撒大网、验证做裁决——提及 ≠ 动作，但 git status /
 *  mtime 门会把没真改过的全部淘汰。
 *
 *  收什么：带引号的字符串（任意字母扩展或含 /）+ 无引号裸 token（仅
 *  KNOWN_EXTS 扩展或含 /）。排除：flag（- 开头）、URL（://）、纯数字、
 *  Windows 设备名、/dev/null、含空白的串。bare token 的扩展白名单把
 *  io.open/os.path.join/path.replace 这类代码标识符挡在门外。 */
/** heredoc 体整段摘除（extractShellWriteTargets / extractShellMentionedPaths
 *  共用）：体是纯数据不是命令语法，体内文本不参与 cd 线程化/引号剥离 */
function stripHeredocBodies(command: string): string {
    return command.replace(/<<-?\s*(["']?)([\w.-]+)\1\r?\n[\s\S]*?\r?\n[ \t]*\2(?=\s|;|&|\||\)|$)\r?\n?/g, "<<$2 ");
}

export function extractShellMentionedPaths(command: string): ShellMentions {
    if (!command) return { paths: [], cdHint: undefined };
    // 最后一个 cd 生效目标（与 extractShellWriteTargets 同一累积语义）。
    // 在【摘体后】的命令上累积：体内 `cd /opt/app`/注释里的 cd 文本是数据
    // 不是语法，会覆盖头部真实 cd（评审 #1）——提及仍在全文上收，仅 hint
    // 用干净命令
    let cdHint: string | undefined;
    for (const segment of stripHeredocBodies(command).split(/&&|\|\||;|\n/)) {
        const cd = segment.match(/(?:^|[\s&|()])(?:cd|Set-Location|sl)\s+("[^"]+"|'[^']+'|[^\s;&|)]+)/);
        // 引号区间先行：段内命令词/重定向符号落在区间内即数据不是语法
        const quotes = quotedRanges(segment);
        if (cd && !inQuotedRange((cd.index ?? 0) + (cd[0].match(/^[\s;&|()]+/)?.[0].length ?? 0), quotes)) {
            const target = cd[1].replace(/^["']|["']$/g, "").replace(/\\/g, "/");
            if (target && target !== "-" && !target.startsWith("~")) {
                cdHint = isAnyAbsolute(target) ? target : cdHint ? `${cdHint}/${target}` : target;
            }
        }
    }
    const seen = new Set<string>();
    const paths: string[] = [];
    const accept = (raw: string, quoted: boolean): void => {
        const s = raw.trim().replace(/\\/g, "/");
        if (s.length < 2 || /\s/.test(s) || s.startsWith("-")) return;
        if (s.includes("://") || s === "/dev/null" || DEVICE_OR_NULL.test(s)) return;
        if (/^\d+$/.test(s)) return; // 纯数字（行号/fd）
        const dot = s.lastIndexOf(".");
        const ext = dot >= 0 ? s.slice(dot + 1) : "";
        const extOk = dot >= 0 && /^[a-z][a-z0-9]{0,7}$/i.test(ext) && (quoted || KNOWN_EXTS.has(ext.toLowerCase()));
        if (!s.includes("/") && !extOk) return;
        if (!seen.has(s)) {
            seen.add(s);
            paths.push(s);
        }
    };
    for (const match of command.matchAll(/"([^"\n]+)"|'([^'\n]+)'/g)) accept(match[1] ?? match[2] ?? "", true);
    for (const match of command.matchAll(/[^\s'"`;|&<>(){}\[\]=,]+/g)) accept(match[0], false);
    return { paths, cdHint };
}

/** 按文件名在目录树里定位真实路径（剪枝引擎缓存目录，有界并发 + 条目/时间预算截断）。
 *  裸文件名（无目录线索）的兜底定位：cd 线索拼不出/existence 落空时，
 *  用文件名在 workspace 全树搜出候选实路径，交给 git/mtime 门裁决。 */
export async function locateByBasenames(
    root: string,
    names: ReadonlySet<string>,
    maxMatchesPerName = 10,
    maxEntries = 200_000,
    maxDurationMs = 1500,
): Promise<Map<string, string[]>> {
    const out = new Map<string, string[]>();
    for (const name of names) out.set(name, []);
    if (names.size === 0) return out;

    const CONCURRENCY = 16;
    const deadline = Date.now() + maxDurationMs;
    const queue: string[] = [root];
    let head = 0;
    let entries = 0;
    let active = 0;
    let stopped = false;

    const budgetExceeded = (): boolean => {
        if (stopped) return true;
        if (entries >= maxEntries || Date.now() >= deadline) {
            stopped = true;
            return true;
        }
        return false;
    };

    await new Promise<void>((resolve) => {
        const pump = (): void => {
            while (!budgetExceeded() && active < CONCURRENCY && head < queue.length) {
                const dir = queue[head++]!;
                active += 1;
                void readdir(dir, { withFileTypes: true })
                    .then(
                        (list) => {
                            if (budgetExceeded()) return;
                            for (const entry of list) {
                                if (++entries > maxEntries || Date.now() >= deadline) {
                                    stopped = true;
                                    break;
                                }
                                const abs = join(dir, entry.name);
                                if (entry.isDirectory()) {
                                    if (!PRUNE_DIRS.has(entry.name)) queue.push(abs);
                                } else if (entry.isFile() && names.has(entry.name)) {
                                    const hits = out.get(entry.name)!;
                                    if (hits.length < maxMatchesPerName) hits.push(toFwd(abs));
                                }
                            }
                        },
                        () => {
                            /* 不可读/不存在目录静默跳过 */
                        },
                    )
                    .finally(() => {
                        active -= 1;
                        pump();
                    });
            }
            if (active === 0) resolve();
        };
        pump();
    });
    return out;
}

// ─── git 仓发现与状态解析 ──────────────────────────────────────────────

export { discoverRepos, type RepoTarget } from "./git.js";

/** 单文件 git 状态：X=暂存区字母，Y=工作区字母（" "=无） */
export interface GitChange {
    x: string;
    y: string;
    oldPath?: string;
    mode: "unstaged" | "staged" | "untracked";
}

/** ParsedStatus 三列表 → 路径→GitChange（staged+unstaged 并存合并 XY） */
export function buildStatusMap(parsed: ParsedStatus): Map<string, GitChange> {
    const map = new Map<string, GitChange>();
    const upsert = (path: string, slot: "x" | "y" | "u", letter: string, oldPath?: string): void => {
        const current = map.get(path) ?? { x: " ", y: " ", mode: "untracked" as const };
        if (slot === "x") current.x = letter;
        else if (slot === "y") current.y = letter;
        else {
            current.x = "?";
            current.y = "?";
        }
        if (oldPath) current.oldPath = oldPath;
        map.set(path, current);
    };
    for (const file of parsed.staged) upsert(file.path, "x", file.status, file.oldPath);
    for (const file of parsed.unstaged) upsert(file.path, "y", file.status, file.oldPath);
    for (const file of parsed.untracked) upsert(file.path, "u", "?");
    for (const change of map.values()) {
        if (change.y === "?") change.mode = "untracked";
        else if (change.y !== " ") change.mode = "unstaged";
        else if (change.x !== " ") change.mode = "staged";
    }
    return map;
}

/** XY 字母 → 变更分类（D > R > A/? > M） */
export function changeOf(change: GitChange): "created" | "modified" | "renamed" | "deleted" {
    const letters = change.x + change.y;
    if (letters.includes("D")) return "deleted";
    if (letters.includes("R")) return "renamed";
    if (letters.includes("A") || letters.includes("?")) return "created";
    return "modified";
}

/** 常规文件判定（目录/设备不足为据——cd 目标目录也是合法提及形态，
 *  但目录不是产出物；existsSync 对目录同样恒真，必须 stat 区分） */
export function isRegularFile(abs: string): boolean {
    try {
        return statSync(abs).isFile();
    } catch {
        return false;
    }
}

export function mtimeMs(abs: string): number | null {
    try {
        return statSync(abs).mtimeMs;
    } catch {
        return null;
    }
}
