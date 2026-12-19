// src/extensions/open-code-review/runner.ts
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { killProcessTree } from "../../shared/process-tree.js";
import { OCR_RESERVED_HEADERS, type OcrAuth } from "./auth.js";
import { ocrInstallDir, ocrLauncherPath } from "./installer.js";
import { parseOcrJson, type OcrRunOutput } from "./output.js";

export interface OcrLauncher {
    readonly command: string;
    readonly args: readonly string[];
}

export type SpawnImpl = typeof spawn;

/**
 * 定位 ocr：
 * 1) OCR_BIN 环境变量（指向本地构建的二进制/启动器，调试用）；
 * 2) 数据目录按需安装位置（paths.vendorRoot/ocr，扩展设置面板「安装」按钮的产物），
 *    用 `node bin/ocr.js` 方式跑（对 Windows 友好，且绕过可执行位问题）。
 */
export function resolveOcrLauncher(
    env: NodeJS.ProcessEnv = process.env,
    installDir: string = ocrInstallDir(),
): OcrLauncher | undefined {
    const override = env.OCR_BIN?.trim();
    if (override) return { command: override, args: [] };
    const installedLauncher = ocrLauncherPath(installDir);
    if (existsSync(installedLauncher)) return { command: process.execPath, args: [installedLauncher] };
    return undefined;
}

/**
 * 序列化附加头为 OCR_LLM_EXTRA_HEADERS 格式：key=value 逗号分隔；
 * 值含逗号/引号时用双引号包裹（ocr 的 splitHeaderPairs 尊重引号内逗号，解析端会剥外层引号）。
 */
export function serializeExtraHeaders(headers: Record<string, string> | undefined): string | undefined {
    if (!headers) return undefined;
    const pairs: string[] = [];
    for (const [key, value] of Object.entries(headers)) {
        if (!key.trim() || value === undefined || value === null || String(value).trim() === "") continue;
        if (OCR_RESERVED_HEADERS.has(key.toLowerCase())) continue;
        const v = String(value);
        pairs.push(v.includes(",") || v.includes('"') ? `${key}="${v}"` : `${key}=${v}`);
    }
    return pairs.length > 0 ? pairs.join(",") : undefined;
}

/**
 * 允许透传给 ocr 子进程的宿主环境变量白名单（精确名与前缀均大小写不敏感匹配），
 * 剥离 BEARER_TOKEN / API KEY / 其他宿主凭据，仅保留运行与代理必需变量及 OCR_*。
 */
const OCR_SAFE_ENV_EXACT = new Set([
    "PATH",
    "HOME",
    "USER",
    "USERNAME",
    "SHELL",
    "TMPDIR",
    "TEMP",
    "TMP",
    "SYSTEMROOT",
    "COMSPEC",
    "PATHEXT",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "HOMEDRIVE",
    "HOMEPATH",
    "WINDIR",
    "SYSTEMDRIVE",
    "PROGRAMDATA",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "COMMONPROGRAMFILES",
    "OS",
    "NUMBER_OF_PROCESSORS",
    "PROCESSOR_ARCHITECTURE",
    "LANG",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "NODE_EXTRA_CA_CERTS",
    "XDG_CONFIG_HOME",
    "XDG_CACHE_HOME",
    "XDG_DATA_HOME",
]);

function isSafeOcrBaseEnvKey(key: string): boolean {
    const upper = key.toUpperCase();
    if (OCR_SAFE_ENV_EXACT.has(upper)) return true;
    return upper.startsWith("LC_") || upper.startsWith("NODE_") || upper.startsWith("OCR_");
}

function pickSafeOcrBaseEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const out: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(base)) {
        if (value !== undefined && isSafeOcrBaseEnvKey(key)) {
            out[key] = value;
        }
    }
    return out;
}

/** ocr 需要的全部环境变量；凭据只进子进程 env，宿主环境经安全白名单过滤。 */
export function buildOcrEnv(auth: OcrAuth, model: string, base: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = pickSafeOcrBaseEnv(base);
    if (auth.llmUrl) env.OCR_LLM_URL = auth.llmUrl;
    if (auth.llmToken) env.OCR_LLM_TOKEN = auth.llmToken;
    env.OCR_LLM_MODEL = model;
    // 恒显式设置：ocr 的 OCR_USE_ANTHROPIC 默认 true，OpenAI 模型不显式置 0 会被按 Anthropic 协议打请求
    env.OCR_USE_ANTHROPIC = auth.useAnthropic ? "1" : "0";
    const extraHeaders = serializeExtraHeaders(auth.extraHeaders);
    if (extraHeaders) env.OCR_LLM_EXTRA_HEADERS = extraHeaders;
    env.OCR_ENABLE_TELEMETRY = "0";
    // launcher 在冷却期（默认 18 分钟）过后会 detached 外呼更新检查；审查子进程不需要该行为
    env.OCR_NO_UPDATE = "1";
    // registry 解析出的附加环境变量（如自定义网关要求），一并注入
    if (auth.extraEnv) Object.assign(env, auth.extraEnv);
    return env;
}

/**
 * 透传给 ocr 的可选 flags（与 CLI 一一对应；未给出的用 ocr 自身默认）。
 * 两类来源：
 * - 每次调用由工具参数/会话态决定：范围/提交/业务上下文 + 自动映射的 effort；
 * - 扩展设置面板持久化的调优参数（config.ts → index.ts）：并发数、成本上限、
 *   排除规则、--rule 规则文件、scan 管线开关与批处理策略。
 * 不透传的 CLI 参数：--audience/--format/--output（工具输出协议固定）、
 * --provider/--model（审查模型由会话/扩展配置面决定，见 index.ts）、--repo（与 path 重复）、
 * --resume（需跨调用状态）、--tools（需按 ocr 内嵌 schema 手写 JSON，暴露易配坏）。
 */
export interface OcrRunFlags {
    /** scan：仓库内相对路径逗号分隔清单（--path）。 */
    readonly scanPath?: string;
    /** review：单提交审查（vs 其父提交，--commit），如 "HEAD" 审最后一个提交。 */
    readonly commit?: string;
    /** review：范围起点 ref（--from，与 to 成对）。 */
    readonly from?: string;
    /** review：范围终点 ref（--to，与 from 成对）。 */
    readonly to?: string;
    /** review：审查力度 low|medium|high（--effort），自动跟随会话思考程度。 */
    readonly effort?: string;
    /** 共用：需求/业务上下文文本，引导审查重点（--background）。 */
    readonly background?: string;
    /** 共用：最大并发 subtask 数（--concurrency），设置面板持久化，默认 2。 */
    readonly concurrency?: number;
    /** 共用：git 并发子进程数（--max-git-procs）。 */
    readonly maxGitProcs?: number;
    /** 共用：单组/单文件 prompt token 上限（--max-tokens）。 */
    readonly maxTokens?: number;
    /** 共用：总 token 预算 input+output（--max-tokens-budget）。 */
    readonly maxTokensBudget?: number;
    /** 共用：每子任务工具调用轮数上限（--max-tools）。 */
    readonly maxTools?: number;
    /** 共用：ocr 并发任务预算分钟（--timeout），超时产出部分结果。 */
    readonly budgetMinutes?: number;
    /** 共用：gitignore 风格排除模式，逗号分隔（--exclude）。 */
    readonly exclude?: string;
    /** 共用：审查规则 JSON 文件路径（--rule）。 */
    readonly ruleFile?: string;
    /** review：保留全部评论不做 LLM 后过滤（--no-filter）。 */
    readonly noFilter?: boolean;
    /** scan：批处理策略 none|by-language|by-directory（--batch）。 */
    readonly batch?: string;
    /** scan：跳过逐文件 PLAN 预处理（--no-plan）。 */
    readonly noPlan?: boolean;
    /** scan：跳过逐批 DEDUP（--no-dedup）。 */
    readonly noDedup?: boolean;
    /** scan：跳过收尾 PROJECT_SUMMARY（--no-summary）。 */
    readonly noSummary?: boolean;
}

export function buildOcrArgs(mode: "review" | "scan", flags: OcrRunFlags = {}): string[] {
    // --audience human + --format json：JSON 独占 stdout，[ocr] 进度行实时走 stderr
    // （ocr 文档明确：agent 会「完全抑制进度行」，之前误传 agent 导致 stderr 静默、
    //  执行期流式进度永远不出现；JSON 文档内容与 audience 无关，仅控制进度去向）
    const args: string[] = [mode, "--format", "json", "--audience", "human"];
    const push = (flag: string, value: string | number | boolean | undefined): void => {
        if (value === undefined || value === null) return;
        if (typeof value === "boolean") {
            if (value) args.push(`--${flag}`);
            return;
        }
        const s = typeof value === "number" ? (Number.isFinite(value) ? String(value) : "") : value.trim();
        if (s !== "") args.push(`--${flag}`, s);
    };

    if (mode === "scan") {
        push("path", flags.scanPath);
        push("batch", flags.batch);
        push("no-plan", flags.noPlan);
        push("no-dedup", flags.noDedup);
        push("no-summary", flags.noSummary);
    }
    if (mode === "review") {
        push("commit", flags.commit);
        push("from", flags.from);
        push("to", flags.to);
        push("effort", flags.effort);
        push("no-filter", flags.noFilter);
    }
    // 共用：每次调用的上下文 + 设置面板持久化的调优参数（未配置字段为 undefined，push 自动跳过）
    push("background", flags.background);
    push("concurrency", flags.concurrency);
    push("max-git-procs", flags.maxGitProcs);
    push("max-tokens", flags.maxTokens);
    push("max-tokens-budget", flags.maxTokensBudget);
    push("max-tools", flags.maxTools);
    push("timeout", flags.budgetMinutes);
    push("exclude", flags.exclude);
    push("rule", flags.ruleFile);
    return args;
}

export class OcrRunError extends Error {
    override readonly name = "OcrRunError";

    constructor(
        message: string,
        readonly stderrTail?: string,
        readonly exitCode?: number | null,
    ) {
        super(message);
    }
}

/** 进度回调：一批（≥1 条）已脱敏的 ocr stderr 进度行。 */
export type OcrProgressHandler = (lines: readonly string[]) => void;

export interface RunOcrOptions extends OcrRunFlags {
    readonly cwd: string;
    readonly mode: "review" | "scan";
    readonly auth: OcrAuth;
    readonly model: string;
    readonly timeoutMs: number;
    readonly signal?: AbortSignal;
    /** 审查进度回调：stderr 进度行按批透传（脱敏后），供工具层 onUpdate 实时展示。 */
    readonly onProgress?: OcrProgressHandler;
}

export interface RunOcrDeps {
    readonly spawnImpl?: SpawnImpl;
    readonly launcher?: OcrLauncher;
}

/** stdout 累积硬上限（32MB）：防异常子进程刷爆宿主内存。 */
export const STDOUT_MAX_BYTES = 32 * 1024 * 1024;
const STDERR_TAIL_BYTES = 4096;
/** stderr 尾部滚动缓冲上限（2 × 4KB）：超限时截留最后 4KB，避免海量 stderr 内存膨胀且摊还 O(1)。 */
const STDERR_BUFFER_MAX_BYTES = STDERR_TAIL_BYTES * 2;
/** SIGTERM 后留给 launcher 转发并让 Go 子进程优雅退出的宽限期。 */
const TERM_GRACE_MS = 2000;

/** 截断字节起点可能落在多字节 UTF-8 字符中间，跳过首部残留 continuation byte（10xxxxxx）避免 U+FFFD。 */
function trimLeadingUtf8Continuation(buf: Buffer): Buffer {
    let offset = 0;
    while (offset < buf.length && (buf[offset]! & 0xc0) === 0x80) offset += 1;
    return offset === 0 ? buf : buf.subarray(offset);
}

/** 进度行透传上限（字符）：超长行按噪音丢弃（如失败时 stderr dump 的 JSON 长行）。 */
const PROGRESS_MAX_LINE_CHARS = 500;
/** stderr 进度回调节流窗：窗口内的行合并成一批，防高频输出淹没 onUpdate 通道（对齐 subagents）。 */
const PROGRESS_THROTTLE_MS = 300;
/** JSON dump 行形态（{、}、"、] 开头）：ocr 失败时会把 stdout JSON 原样 dump 到 stderr，对进度展示无价值。
 *  注意不含 `[`：ocr 正常进度行全是 `[ocr] ` 前缀，不能误杀。 */
const JSON_DUMP_LINE_RE = /^[{}"\]]/;

/** 行内 `\r` 刷新帧（进度条）只保留最后一帧；帧之前的内容永远不会被透传。 */
function foldCrFrames(text: string): string {
    const lastCr = text.lastIndexOf("\r");
    return lastCr === -1 ? text : text.slice(lastCr + 1);
}

/** 是否为可透传的进度行：非空白、非 JSON dump 形态、未超长。 */
function isProgressLine(line: string): boolean {
    return line !== "" && !JSON_DUMP_LINE_RE.test(line) && line.length <= PROGRESS_MAX_LINE_CHARS;
}

/**
 * 从 stderr 累积文本中提取可透传的进度行。
 * - 按换行切分，无换行的尾部作为 rest 返回，与下个 chunk 拼接后再解析；
 * - rest 折叠掉 `\r` 旧帧，防高频刷新无换行时 rest 无界增长；
 * - 过滤空白行、JSON dump 形态行与超长行。
 */
export function parseStderrProgress(buffer: string): { lines: string[]; rest: string } {
    const lastNewline = buffer.lastIndexOf("\n");
    const complete = lastNewline === -1 ? "" : buffer.slice(0, lastNewline);
    const rest = lastNewline === -1 ? buffer : buffer.slice(lastNewline + 1);

    const lines: string[] = [];
    for (const raw of complete === "" ? [] : complete.split("\n")) {
        const line = foldCrFrames(raw).trim();
        if (isProgressLine(line)) lines.push(line);
    }
    return { lines, rest: foldCrFrames(rest) };
}

/**
 * 诊断片段脱敏：LLM 网关报错可能夹带 key 片段（如 "invalid key sk-xxx"），
 * 片段会进入工具结果/异常消息，纵深防御统一掩码。
 */
export function redactDiagnostics(text: string): string {
    return text
        .replace(/sk-[A-Za-z0-9_-]{6,}/g, "sk-***")
        .replace(/Bearer\s+\S+/gi, "Bearer ***");
}

/**
 * 尽力而为直杀：进程可能已退出/句柄失效，吞掉同步异常；返回 kill() 的送达结果
 * （false = 未送达，通常是已退出）。
 */
function tryKill(child: ChildProcess, signal: NodeJS.Signals = "SIGKILL"): boolean {
    try {
        return child.kill(signal);
    } catch {
        return false; // 进程已退出
    }
}

/**
 * POSIX 下优先向整个进程组（`-child.pid`）发信号以覆盖 Go 孙进程；
 * 进程组不存在/非组长/测试伪 pid 时回退 `child.kill(signal)`。
 */
function tryKillPosix(
    child: ChildProcess,
    signal: NodeJS.Signals = "SIGKILL",
    processKill: typeof process.kill = process.kill,
): boolean {
    if (child.pid !== undefined) {
        try {
            processKill(-child.pid, signal);
            return true;
        } catch {
            // 回退直接向 child 发信号（进程组不存在或测试注入伪 pid）
        }
    }
    return tryKill(child, signal);
}

/** 安全销毁子进程 stdio 管道，防止逃逸孙进程持续占用 fd 导致 close 永不触发、runOcr 永久挂死。 */
function destroyStdio(child: ChildProcess): void {
    for (const stream of [child.stdout, child.stderr]) {
        try {
            (stream as { destroy?: () => void } | null | undefined)?.destroy?.();
        } catch {
            /* 尽力而为：流可能已关闭或是测试替身 */
        }
    }
}

/**
 * 分级终止（平台分治）：
 * - POSIX：spawn 以 detached:true 建独立进程组，先向 `-child.pid` 发 SIGTERM
 *   （失败回退 child.kill），监听 `close` 事件作为唯一退出完成信号；宽限期到达仍未
 *   `close` 时（含 launcher 已退出但 Go 孙进程仍占用管道的场景）无条件升级 SIGKILL
 *   并销毁 stdout/stderr 管道兜底，防止孙进程孤儿化继续烧 token 或 `runOcr` 永久挂死。
 * - Windows：Node 的 kill() 一律映射为无条件 TerminateProcess，且 launcher 只在 POSIX
 *   安装 SIGTERM 转发（bin/ocr.js installSignalHandlers 的 win32 分支只装空 SIGINT）——
 *   杀 launcher 会把 Go 孙进程留成孤儿继续烧 token，改用 taskkill /T /F 树杀整棵进程树。
 * platform/graceMs/processKill 仅测试注入用，生产走默认值。
 */
export function terminateChild(
    child: ChildProcess,
    spawnImpl: SpawnImpl = spawn,
    platform: NodeJS.Platform = process.platform,
    graceMs: number = TERM_GRACE_MS,
    processKill: typeof process.kill = process.kill,
): void {
    // pid 为 undefined 说明 spawn 本身失败（error 事件随后触发），没有进程树可杀，兜底直杀
    if (child.pid === undefined) {
        tryKill(child);
        return;
    }
    if (platform === "win32") {
        void killProcessTree(child.pid, {
            platform: "win32",
            spawnImpl,
            unref: true,
            onNonZeroExit: (code) => console.warn(`[ocr] taskkill 树杀失败 exit=${code} pid=${child.pid}`),
            onFallback: () => tryKill(child),
        });
        return;
    }
    let closed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onClose = (): void => {
        closed = true;
        if (timer !== undefined) {
            clearTimeout(timer);
            timer = undefined;
        }
    };
    child.once("close", onClose);
    if (!tryKillPosix(child, "SIGTERM", processKill)) {
        child.off("close", onClose);
        return; // 进程组与主进程均已退出
    }
    if (closed) return; // 同步 close（测试替身等）已到达，无需挂 SIGKILL 定时器
    timer = setTimeout(() => {
        timer = undefined;
        if (closed) return;
        tryKillPosix(child, "SIGKILL", processKill);
        destroyStdio(child);
    }, graceMs);
    // 不阻止进程正常退出
    timer.unref?.();
}

/**
 * 跑 ocr 子进程：stdout 收 JSON（硬上限 32MB），stderr 留尾部 4KB 诊断（脱敏后进异常消息）；
 * 外部 tool 信号或超时任一触发 → 终止子进程（POSIX 先 SIGTERM 宽限再 SIGKILL 进程组；
 * Windows taskkill 树杀）并抛 OcrRunError。
 */
export async function runOcr(options: RunOcrOptions, deps: RunOcrDeps = {}): Promise<OcrRunOutput> {
    const launcher = deps.launcher ?? resolveOcrLauncher();
    if (!launcher) {
        throw new OcrRunError(
            "找不到 ocr 可执行文件：请在扩展设置面板点击「安装」安装 ocr（首次使用需联网），或设置 OCR_BIN 指向本地构建产物",
        );
    }

    // 外部 tool 信号与超时兜底二合一
    const timeoutSignal = AbortSignal.timeout(options.timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;

    // pre-aborted 信号（如凭据解析期间用户已取消）：AbortSignal.any 返回已 aborted 的信号时
    // addEventListener 的 abort 事件不会再触发，不在此拦截会导致子进程照常启动且永不终止
    if (signal.aborted) {
        throw new OcrRunError(`ocr 审查在启动前已被中止（timeoutMs=${options.timeoutMs}）`);
    }

    const spawnImpl = deps.spawnImpl ?? spawn;
    const child = spawnImpl(launcher.command, [...launcher.args, ...buildOcrArgs(options.mode, options)], {
            cwd: options.cwd,
            env: buildOcrEnv(options.auth, options.model, process.env),
            stdio: ["ignore", "pipe", "pipe"],
            ...(process.platform !== "win32" ? { detached: true } : {}),
        },
    );

    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stdoutOverflow = false;
    let stderrChunks: Buffer[] = [];
    let stderrBytes = 0;

    const appendStderr = (chunk: Buffer): void => {
        if (chunk.length === 0) return;
        if (chunk.length >= STDERR_BUFFER_MAX_BYTES) {
            const tail = Buffer.from(chunk.subarray(chunk.length - STDERR_TAIL_BYTES));
            stderrChunks = [tail];
            stderrBytes = tail.length;
            return;
        }
        stderrChunks.push(chunk);
        stderrBytes += chunk.length;
        if (stderrBytes > STDERR_BUFFER_MAX_BYTES) {
            const tail = Buffer.concat(stderrChunks, stderrBytes).subarray(stderrBytes - STDERR_TAIL_BYTES);
            stderrChunks = [tail];
            stderrBytes = tail.length;
        }
    };

    // ── 进度透传：行缓冲 + 节流（工具层接到 onUpdate，执行期间实时展示）──
    // 多字节 UTF-8 字符可能跨 chunk 边界，逐 chunk toString 会切成 U+FFFD；
    // StringDecoder 缓存残缺字节序列，下个 chunk 补齐后输出完整字符
    const stderrDecoder = new StringDecoder("utf8");
    let stderrRemainder = "";
    let progressPending: string[] = [];
    let progressTimer: ReturnType<typeof setTimeout> | null = null;
    let progressLastEmit = 0;

    /** 立即发出 pending 批（无内容时仅清定时器）；节流窗外的首批直接走这里。 */
    const flushProgress = (): void => {
        if (progressTimer) {
            clearTimeout(progressTimer);
            progressTimer = null;
        }
        if (progressPending.length === 0) return;
        progressLastEmit = Date.now();
        const batch = progressPending;
        progressPending = [];
        options.onProgress?.(batch);
    };

    child.stdout?.on("data", (chunk: Buffer) => {
        if (stdoutOverflow) return;
        stdoutBytes += chunk.length;
        if (stdoutBytes > STDOUT_MAX_BYTES) {
            stdoutOverflow = true;
            stdoutChunks.length = 0;
            terminateChild(child, spawnImpl);
            return;
        }
        stdoutChunks.push(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
        appendStderr(chunk);
        if (!options.onProgress) return;
        const parsed = parseStderrProgress(stderrRemainder + stderrDecoder.write(chunk));
        stderrRemainder = parsed.rest;
        if (parsed.lines.length === 0) return;
        progressPending.push(...parsed.lines.map(redactDiagnostics));
        if (Date.now() - progressLastEmit >= PROGRESS_THROTTLE_MS) {
            flushProgress();
        } else if (progressTimer === null) {
            // 节流窗内：等窗到后合批发出，避免高频 stderr 逐行打 onUpdate
            progressTimer = setTimeout(flushProgress, PROGRESS_THROTTLE_MS);
        }
    });

    const stderrTail = (): string => {
        const raw = Buffer.concat(stderrChunks, stderrBytes);
        const bounded =
            raw.length > STDERR_TAIL_BYTES
                ? trimLeadingUtf8Continuation(raw.subarray(raw.length - STDERR_TAIL_BYTES))
                : trimLeadingUtf8Continuation(raw);
        return redactDiagnostics(bounded.toString("utf8"));
    };

    const abortListener = (): void => terminateChild(child, spawnImpl);
    signal.addEventListener("abort", abortListener, { once: true });
    // 窄窗兜底：spawn 与 addEventListener 之间 signal 可能恰好 abort
    if (signal.aborted) terminateChild(child, spawnImpl);

    try {
        const exit = await new Promise<{ code: number | null; signalName: NodeJS.Signals | null }>(
            (resolve, reject) => {
                // 启动失败（如 ENOENT）包装成 OcrRunError，与运行期错误同构，工具层统一处理
                child.on("error", (error) =>
                    reject(new OcrRunError(`ocr 进程启动失败: ${error.message}`, undefined, null)),
                );
                child.on("close", (code, signalName) => resolve({ code, signalName }));
            },
        );
        if (stdoutOverflow) {
            throw new OcrRunError(
                `ocr stdout 输出超过上限（${STDOUT_MAX_BYTES} 字节），已中止子进程`,
                stderrTail(),
                exit.code,
            );
        }
        if (signal.aborted) {
            throw new OcrRunError(`ocr 审查超时或被中止（timeoutMs=${options.timeoutMs}）`, stderrTail(), exit.code);
        }
        if (exit.code !== 0) {
            // code 为 null 表示被信号终止（如外部 kill），与正常非零退出区分展示
            const detail = exit.signalName ? `，被信号 ${exit.signalName} 终止` : "";
            throw new OcrRunError(`ocr 进程异常退出（exit=${exit.code}${detail}）`, stderrTail(), exit.code);
        }
        return parseOcrJson(Buffer.concat(stdoutChunks).toString("utf8"));
    } finally {
        // 所有退出路径（成功/失败/超时/spawn error）统一收尾：decoder 残余字节 + 未换行半行
        // 补换行走同一套过滤，与节流 pending 合并成最后一批（失败前的进度不丢）；
        // 同时清 timer，防拒绝后 ≤300ms 内迟到的 onProgress 回调
        if (options.onProgress) {
            const tail = parseStderrProgress(`${stderrRemainder}${stderrDecoder.end()}\n`);
            progressPending.push(...tail.lines.map(redactDiagnostics));
        }
        flushProgress();
        signal.removeEventListener("abort", abortListener);
    }
}
