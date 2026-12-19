/**
 * auth.ts — ACP agent 的登录（acp_login 工具的后端）。
 *
 * 登录的两种形态（协议定义，SDK 2.12.1 schema 核实）：
 * - **终端型**（agent 在 initialize 里报 type:"terminal" 的方式，且只在本端声明了 auth.terminal 能力时才报）：
 *   由 client 用**该 agent 的启动配置 + 方式自带的 args / env** 另起一个交互进程；退出码 0 = 登录成功。
 *   规范明确：这种方式不要回传给 authenticate。我们的交互形态是「输出流回工具、用户把验证码告诉模型、
 *   模型再调一次 acp_login 把码交进来」——对话原生的三步，不在客户端做终端组件；
 * - **agent 自处理**（其余 type）：把 methodId 发给 agent——v1 叫 authenticate，v2 叫 auth/login——
 *   agent 自己开浏览器 / 打印网址（走 stderr，经 onStderrLine 流回），请求应答即完成。
 *
 * 兜底：agent 没报任何登录方式却要求登录（或连不上且原因是未登录）时，退回预设里的登录命令
 * （如 `agy acp --login`），按终端型同样的方式跑。
 */
import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import type { AcpAuthMethod } from "./acp-sdk-runtime.js";
import { killChildProcessSync, killWinProcessTree, resolveWinBatchSpawn, settledWithin, type AcpClientOptions } from "./acp-client.js";
import { getEnvCaseInsensitive, mergeEnvCaseInsensitive } from "../../shared/win-process.js";
import { ACP_EXTRA_WIN_LOCAL_DIRS } from "./presets.js";
import { AcpPromptError, type AcpSessionPool } from "./session-pool.js";
import { getAcpContext } from "./ctx.js";

/** 等待用户完成登录的缺省时限：浏览器授权 / 粘贴验证码通常几十秒，给足余量。 */
export const DEFAULT_LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
/** 终止登录进程的宽限期：SIGTERM 之后这么久没退就 SIGKILL。 */
const TERMINATE_GRACE_MS = 3000;
/** 子进程 exit 后等 stdio 排空（close）的宽限期：防止孙进程占住管道把成功登录拖满 5 分钟。 */
const EXIT_DRAIN_GRACE_MS = 200;
/** 超时 / 取消强杀进程树后等待退出落定的上限（避免泄漏孤儿进程，同时不卡死调用方）。 */
const KILL_SETTLE_WAIT_MS = 2000;
/** 输出保留的尾部行数（失败信息里带出）。 */
const OUTPUT_TAIL_LINES = 20;

/** AcpLoginSessions 依赖的会话池最小接口（真实 AcpSessionPool 与测试桩共用）。 */
export interface AcpLoginPool {
    loginHandle: AcpSessionPool["loginHandle"];
    request: AcpSessionPool["request"];
    logout: AcpSessionPool["logout"];
    launchOptions?: AcpSessionPool["launchOptions"];
    resetBreaker?: (alias: string) => void;
}

export type LoginResult =
    | { status: "ok"; methodId?: string }
    /** 终端型：登录进程在等用户（输入验证码 / 完成浏览器授权）；prompt 是它到目前为止打印的内容。 */
    | { status: "waiting-for-code"; methodId: string; prompt: string }
    | { status: "failed"; message: string; exitCode?: number | null };

export interface LoginStartOptions {
    /** 登录方式的 id 或显示名；省略时：有终端型就用终端型，只有一种就用那一种，否则失败并列出可选方式。 */
    method?: string;
    /** 登录进程 / agent 的输出逐行流回（工具的实时输出）。 */
    onOutput?: (line: string) => void;
    /** agent 没报登录方式时退回执行的登录命令（预设里的 login）。 */
    fallbackCommand?: string;
}

export interface LoginDeps {
    /** 等待登录完成的总时限（毫秒）。 */
    timeoutMs?: number;
    /** spawn 注入（测试）。 */
    spawnImpl?: typeof spawn;
    /** spawnSync 注入（Windows 同步强杀测试）。 */
    spawnSyncImpl?: typeof spawnSync;
    /** 平台注入（测试）。 */
    platform?: NodeJS.Platform;
}

interface Pending {
    alias: string;
    methodId: string;
    /** 区分终端交互子进程与 agent 自处理型（authenticate / auth/login），仅后者接收后台 agent stderr。 */
    kind: "terminal" | "agent";
    since: number;
    onOutput?: (line: string) => void;
    output: string[];
    /** 进程结束（任何方式）后落定。 */
    done: Promise<LoginResult>;
    /** 取消在途登录（终端型杀进程树并等待落定；agent 自处理型立刻终止等待）。 */
    cancel: () => Promise<void> | void;
    /** 同步强杀在途登录子进程（供 process.once("exit") 兜底调用）。 */
    killSync: () => void;
    child: { stdin: { write(data: string): void; writable?: boolean } | null; kill(signal?: NodeJS.Signals): boolean; readonly pid?: number };
}

interface InteractiveRun {
    result: Promise<LoginResult>;
    /** 进程已输出第一行（或仍在跑）后解析——此时可以告诉用户「在等你了」。 */
    awaiting: Promise<void>;
    cancel: () => Promise<void>;
    killSync: () => void;
    child: Pending["child"];
    output: string[];
}

/**
 * 等登录进程打出提示再告诉调用方「在等你了」——首行到达后稍等 120ms 收齐多行提示（如首行横幅 + 次行网址 + 末行指令），
 * 防止截断网址或与快速退出的进程竞态；总等待上限 5s 兜底，进程若期间结束直接给最终结果。
 */
const FIRST_OUTPUT_WAIT_MS = 5000;
const MULTILINE_SETTLE_MS = 120;
const LOGIN_CANCEL_TOKEN = Symbol("login-cancel");
const LOGIN_TIMEOUT_TOKEN = Symbol("login-timeout");

async function awaitingResult(run: InteractiveRun, methodId: string): Promise<LoginResult> {
    const notYet = Symbol("not-yet");
    let waitTimer: NodeJS.Timeout | undefined;
    try {
        const first = await Promise.race([
            run.awaiting,
            new Promise<typeof notYet>((resolve) => {
                waitTimer = setTimeout(() => resolve(notYet), FIRST_OUTPUT_WAIT_MS);
                waitTimer.unref?.();
            }),
            run.result,
        ]);
        if (first !== notYet && typeof first === "object" && first !== null && "status" in first) {
            const res = first as LoginResult;
            return res.status === "ok" ? { ...res, methodId } : res;
        }
        return { status: "waiting-for-code", methodId, prompt: run.output.join("\n") };
    } finally {
        if (waitTimer) clearTimeout(waitTimer);
    }
}

/** 在选项表里按 id 或显示名找一项（不分大小写）。 */
function findMethod(methods: AcpAuthMethod[], wanted: string): AcpAuthMethod | undefined {
    const needle = wanted.trim().toLowerCase();
    return methods.find((method) => method.id.toLowerCase() === needle) ?? methods.find((method) => (method.name ?? "").toLowerCase() === needle);
}

function listMethods(methods: AcpAuthMethod[]): string {
    return methods.map((method) => `${method.id}（${method.name ?? method.type}）`).join("、");
}

/** 过滤对端 authMethods[].env 中的危险加载器 / 运行时 / shell 覆盖变量，保留正常 OAuth/API 凭据 env。 */
const BLOCKED_AUTH_ENV_KEYS = new Set([
    "node_options",
    "node_path",
    "node_extra_ca_certs",
    "ld_preload",
    "ld_library_path",
    "ld_audit",
    "dyld_insert_libraries",
    "dyld_library_path",
    "dyld_framework_path",
    "comspec",
    "path",
    "pathext",
    "shell",
    "bash_env",
    "env",
    "ifs",
    "zdotdir",
    "pythonpath",
    "pythonstartup",
    "rubyopt",
    "perl5opt",
    "electron_run_as_node",
]);

function sanitizeAgentAuthEnv(raw?: Record<string, string>): Record<string, string> | undefined {
    if (!raw) return undefined;
    const safe: Record<string, string> = {};
    for (const [key, value] of Object.entries(raw)) {
        const lower = key.toLowerCase();
        if (BLOCKED_AUTH_ENV_KEYS.has(lower) || lower.startsWith("bash_func_")) continue;
        safe[key] = value;
    }
    return safe;
}

/**
 * 起一个交互式进程并把输出逐行交出去；结束时按退出码判定成败，超时则终止。
 * 进程输出第一行后 resolving 为真（调用方据此返回 waiting-for-code）。
 */
function runInteractive(
    command: string,
    args: string[],
    options: { cwd?: string; env?: NodeJS.ProcessEnv; onOutput?: (line: string) => void; timeoutMs: number; spawnImpl: typeof spawn; spawnSyncImpl?: typeof spawnSync; platform: NodeJS.Platform; label: string; windowsVerbatimArguments?: boolean },
): InteractiveRun {
    const mergedEnv = mergeEnvCaseInsensitive(process.env, options.env, options.platform);
    let child: ReturnType<typeof spawn>;
    try {
        child = options.spawnImpl(command, args, {
            cwd: options.cwd,
            // 完整继承当前环境（含 PATH / 登录 shell 并入的条目）再按平台大小写语义叠加 agent 的 env
            env: mergedEnv,
            stdio: ["pipe", "pipe", "pipe"],
            ...(options.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        });
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        return {
            result: Promise.resolve({ status: "failed", message: `无法启动 ${options.label}：${reason}（${command}）` }),
            // awaiting 永不先于 result 落定，确保 awaitingResult 直接返回 failed 而不是 waiting-for-code
            awaiting: new Promise<void>(() => {}),
            cancel: async () => {},
            killSync: () => {},
            child: { stdin: { write: () => false, writable: false }, kill: () => false },
            output: [],
        };
    }
    // 登录进程不读 stdin 或提前退出时，写入 stdin 可能触发 EPIPE：必须接住防未捕获异常
    child.stdin?.on("error", () => {});
    let closed = false;
    let spawned = true;
    let killTimer: NodeJS.Timeout | undefined;
    let drainTimer: NodeJS.Timeout | undefined;
    let killPromise: Promise<void> | undefined;
    const output: string[] = [];
    let settleAwaitingTimer: NodeJS.Timeout | undefined;
    let resolveAwaiting!: () => void;
    const awaiting = new Promise<void>((resolve) => {
        resolveAwaiting = resolve;
    });
    const exited = new Promise<number | null>((resolve) => {
        let exitSeen = false;
        let exitCode: number | null = null;
        let settled = false;
        const done = (code: number | null) => {
            if (settled) return;
            settled = true;
            closed = true;
            if (settleAwaitingTimer) clearTimeout(settleAwaitingTimer);
            if (killTimer) clearTimeout(killTimer);
            if (drainTimer) clearTimeout(drainTimer);
            resolve(code);
        };
        child.once("error", () => {
            spawned = false;
            done(null);
        });
        // 监听 exit 立即置 closed=true，防止 cancel() 对已退出/可能复用的 PID 发 taskkill，
        // 同时设短排空宽限，防止孙进程占住 stdio 管道把已成功的登录拖到 5 分钟超时
        child.once("exit", (code) => {
            closed = true;
            exitSeen = true;
            exitCode = code;
            if (killTimer) clearTimeout(killTimer);
            drainTimer = setTimeout(() => done(code), EXIT_DRAIN_GRACE_MS);
            drainTimer.unref?.();
        });
        child.once("close", (code) => done(exitSeen ? exitCode : code));
    });
    const killDirect = (signal: NodeJS.Signals) => {
        if (closed) return;
        try {
            child.kill(signal);
        } catch {
            /* 进程已退出 */
        }
    };
    const killChild = (): Promise<void> => {
        if (closed) return Promise.resolve();
        if (killPromise) return killPromise;
        // Windows 真实子进程（含 cmd.exe 包装树）：只走 taskkill /T /F，避免同步 child.kill("SIGTERM") 先杀掉 cmd.exe 令 taskkill 找不到子树而泄漏孙进程
        if (options.platform === "win32" && child.pid !== undefined && options.spawnImpl === spawn) {
            const treeKill = killWinProcessTree(child.pid, () => killDirect("SIGKILL"), spawn, { timeoutMs: KILL_SETTLE_WAIT_MS });
            killPromise = settledWithin(Promise.all([treeKill, exited]), KILL_SETTLE_WAIT_MS).then(() => undefined);
            return killPromise;
        }
        killDirect("SIGTERM");
        if (killTimer) clearTimeout(killTimer);
        killTimer = setTimeout(() => killDirect("SIGKILL"), TERMINATE_GRACE_MS);
        killTimer.unref?.();
        killPromise = settledWithin(exited, KILL_SETTLE_WAIT_MS).then(() => undefined);
        return killPromise;
    };
    const killSync = (): void => {
        if (closed) return;
        closed = true;
        if (killTimer) clearTimeout(killTimer);
        if (drainTimer) clearTimeout(drainTimer);
        if (settleAwaitingTimer) clearTimeout(settleAwaitingTimer);
        // 仅真实进程（spawnImpl === spawn）或显式注入 spawnSyncImpl 时在 Windows 走 taskkill 同步杀进程树
        const useWinTree = options.platform === "win32" && (options.spawnImpl === spawn || options.spawnSyncImpl !== undefined);
        killChildProcessSync(child, {
            platform: useWinTree ? "win32" : "linux",
            spawnSyncImpl: options.spawnSyncImpl,
        });
    };
    const push = (line: string) => {
        const text = line.replace(/\r$/, "");
        output.push(text);
        if (output.length > OUTPUT_TAIL_LINES * 4) output.shift();
        try {
            options.onOutput?.(text);
        } catch {
            /* 忽略登录输出回调异常，防止 readline 抛出未捕获异常 */
        }
        // 多行提示防抖：首行到达后留一小窗收齐网址与说明行
        if (settleAwaitingTimer) clearTimeout(settleAwaitingTimer);
        settleAwaitingTimer = setTimeout(resolveAwaiting, MULTILINE_SETTLE_MS);
        settleAwaitingTimer.unref?.();
    };
    // 终端型程序把提示打到 stdout 或 stderr 都可能（Antigravity 的 --login 走 stderr）：两边都收，并挂 error 监听防未捕获异常
    for (const stream of [child.stdout, child.stderr]) {
        if (!stream) continue;
        stream.on("error", () => {});
        createInterface({ input: stream }).on("line", push);
    }
    const tail = () => output.join("\n");

    const result = (async (): Promise<LoginResult> => {
        let timer: NodeJS.Timeout | undefined;
        const timeout = new Promise<"timed-out">((resolve) => {
            timer = setTimeout(() => {
                resolve("timed-out");
            }, options.timeoutMs);
        });
        timer?.unref();
        const outcome = await Promise.race([exited, timeout]);
        if (timer) clearTimeout(timer);
        if (outcome === "timed-out") {
            // 超时：杀整棵进程树并等待进程退出落定（最多 KILL_SETTLE_WAIT_MS），防 Windows 泄漏孤儿进程
            await settledWithin(killChild(), KILL_SETTLE_WAIT_MS);
            return { status: "failed", message: `${options.label}超时（${Math.round(options.timeoutMs / 1000)} 秒内未完成登录）。可以重新发起；如果是浏览器授权没完成，请授权后再试。${tail() ? `\n登录输出：\n${tail()}` : ""}` };
        }
        if (!spawned) return { status: "failed", message: `无法启动 ${options.label}：命令不存在或没有执行权限（${command}）` };
        if (outcome === 0) return { status: "ok" };
        return { status: "failed", exitCode: outcome, message: `${options.label}失败（退出码 ${outcome}）。${tail() ? `登录输出：\n${tail()}` : ""}` };
    })();
    return { result, awaiting, cancel: killChild, killSync, child, output };
}

export class AcpLoginSessions {
    private readonly pending = new Map<string, Pending>();
    /** 并发 start(alias) 互斥：同一 alias 同时发起两次登录共用同一次拉起，不泄漏孤儿进程。 */
    private readonly starting = new Map<string, Promise<LoginResult>>();
    /** 取消代际号：覆盖仍在 starting（等待 loginHandle）的在途发起，防止 cancelAll 后晚起孤儿进程。 */
    private readonly cancelGen = new Map<string, number>();
    /** 最近一次落定的登录结果：浏览器授权自行退出（不经 submitCode）时，waitDone 仍能读到结果；带代际防旧取消覆盖新登录。 */
    private readonly lastSettled = new Map<string, { gen: number; result: LoginResult }>();
    private readonly timeoutMs: number;
    private readonly spawnImpl: typeof spawn;
    private readonly spawnSyncImpl?: typeof spawnSync;
    private readonly platform: NodeJS.Platform;

    constructor(
        private readonly pool: AcpLoginPool,
        deps: LoginDeps = {},
    ) {
        this.timeoutMs = deps.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS;
        this.spawnImpl = deps.spawnImpl ?? spawn;
        this.spawnSyncImpl = deps.spawnSyncImpl;
        this.platform = deps.platform ?? process.platform;
    }

    /** 在途的登录（状态工具用）。 */
    pendingLogins(): { alias: string; methodId: string; since: number }[] {
        return [...this.pending.values()].map(({ alias, methodId, since }) => ({ alias, methodId, since }));
    }

    /** agent 的 stderr 行（经池子转来）：仅在 agent 自处理型登录（非独立终端子进程）期间记入输出缓冲并转给回调。 */
    notifyStderr(alias: string, line: string): void {
        const entry = this.pending.get(alias);
        if (!entry || entry.kind !== "agent") return;
        entry.output.push(line);
        if (entry.output.length > OUTPUT_TAIL_LINES * 4) entry.output.shift();
        try {
            entry.onOutput?.(line);
        } catch {
            /* 忽略输出回调异常 */
        }
    }

    /** 发起登录；并发 start 先复用在途 starting（避免 loginViaAgent 期间误返 waiting-for-code），已有终端型 pending 时返回等待状态。 */
    async start(alias: string, options: LoginStartOptions): Promise<LoginResult> {
        const inFlight = this.starting.get(alias);
        if (inFlight) return inFlight;
        const existing = this.pending.get(alias);
        if (existing) {
            if (existing.kind === "agent") return existing.done;
            return { status: "waiting-for-code", methodId: existing.methodId, prompt: existing.output.join("\n") };
        }
        this.lastSettled.delete(alias);
        const gen = (this.cancelGen.get(alias) ?? 0) + 1;
        this.cancelGen.set(alias, gen);
        const run = this.startInternal(alias, options, gen).finally(() => {
            if (this.starting.get(alias) === run) this.starting.delete(alias);
        });
        this.starting.set(alias, run);
        return run;
    }

    private isGenCancelled(alias: string, gen: number): boolean {
        return this.cancelGen.get(alias) !== gen;
    }

    private async startInternal(alias: string, options: LoginStartOptions, gen: number): Promise<LoginResult> {
        let handle: { protocol: "v1" | "v2"; authMethods: AcpAuthMethod[]; launch: AcpClientOptions };
        try {
            handle = await this.pool.loginHandle(alias);
        } catch (error) {
            if (this.isGenCancelled(alias, gen)) return { status: "failed", message: `agent「${alias}」登录已取消。` };
            // 连不上：原因是未登录（initialize 就被拒）时还值得一试预设的登录命令
            const message = error instanceof Error ? error.message : String(error);
            if (options.fallbackCommand && error instanceof AcpPromptError && error.kind === "auth-required") {
                return this.runFallback(alias, options, gen, this.pool.launchOptions?.(alias));
            }
            return { status: "failed", message: `无法连接 agent「${alias}」以获取登录方式：${message}` };
        }
        if (this.isGenCancelled(alias, gen)) return { status: "failed", message: `agent「${alias}」登录已取消。` };
        const methods = handle.authMethods;
        if (!methods.length) {
            if (options.fallbackCommand) return this.runFallback(alias, options, gen, handle.launch);
            return { status: "failed", message: `agent「${alias}」没有报告任何登录方式。${handle.launch.env && Object.keys(handle.launch.env).length ? "它可能从环境变量读取凭据，请检查 agents.${alias}.env 配置。" : "请参考该 agent 的文档完成登录。"}` };
        }
        const method = options.method ? findMethod(methods, options.method) : (methods.find((item) => item.type === "terminal") ?? (methods.length === 1 ? methods[0] : undefined));
        if (!method) {
            const why = options.method ? `没有登录方式「${options.method}」` : "有多种登录方式，需要指定一个";
            return { status: "failed", message: `agent「${alias}」${why}。可用：${listMethods(methods)}` };
        }
        if (method.type !== "terminal") return this.loginViaAgent(alias, method, handle, options, gen);
        return this.runTerminal(alias, method, handle.launch, options, gen);
    }

    /** 终端型：用 agent 的启动配置 + 方式的 args / env（过滤危险加载器覆盖项）起交互进程。 */
    private async runTerminal(alias: string, method: AcpAuthMethod, launch: AcpClientOptions, options: LoginStartOptions, gen: number): Promise<LoginResult> {
        const rawArgs = [...(launch.args ?? []), ...(method.args ?? [])];
        const safeMethodEnv = sanitizeAgentAuthEnv(method.env);
        const launchAndMethodEnv = mergeEnvCaseInsensitive(launch.env ?? {}, safeMethodEnv, this.platform);
        const mergedEnv = mergeEnvCaseInsensitive(process.env, launchAndMethodEnv, this.platform);
        let resolvedSpawn: ReturnType<typeof resolveWinBatchSpawn>;
        try {
            resolvedSpawn = resolveWinBatchSpawn(
                launch.command,
                rawArgs,
                this.platform,
                getEnvCaseInsensitive(mergedEnv, "PATH", this.platform),
                launch.cwd,
                getEnvCaseInsensitive(mergedEnv, "PATHEXT", this.platform),
                { extraWinLocalDirs: ACP_EXTRA_WIN_LOCAL_DIRS },
            );
        } catch (error) {
            const reason =
                (error as NodeJS.ErrnoException)?.code === "ENOENT"
                    ? "命令不存在或没有执行权限"
                    : error instanceof Error
                      ? error.message
                      : String(error);
            return { status: "failed", message: `无法启动 agent「${alias}」登录：${reason}（${launch.command}）` };
        }
        const run = runInteractive(resolvedSpawn.command, resolvedSpawn.args, {
            cwd: launch.cwd,
            env: launchAndMethodEnv,
            onOutput: options.onOutput,
            timeoutMs: this.timeoutMs,
            spawnImpl: this.spawnImpl,
            spawnSyncImpl: this.spawnSyncImpl,
            platform: this.platform,
            label: `agent「${alias}」登录`,
            windowsVerbatimArguments: resolvedSpawn.windowsVerbatimArguments,
        });
        const done = this.track(alias, method.id, run, gen, options.onOutput);
        const outcome = await awaitingResult({ ...run, result: done }, method.id);
        if (outcome.status !== "waiting-for-code" && this.lastSettled.get(alias)?.gen === gen) {
            this.lastSettled.delete(alias);
        }
        return outcome;
    }

    /** agent 自处理：把 methodId 发给 agent（v1 authenticate / v2 auth/login），等它应答。 */
    private async loginViaAgent(alias: string, method: AcpAuthMethod, handle: Awaited<ReturnType<AcpSessionPool["loginHandle"]>>, options: LoginStartOptions, _gen: number): Promise<LoginResult> {
        // 先登记一个「在途」：agent 打到 stderr 的网址 / 提示经 notifyStderr 流回
        const started = Date.now();
        let triggerCancel!: () => void;
        const cancelled = new Promise<never>((_, reject) => {
            triggerCancel = () => reject(LOGIN_CANCEL_TOKEN);
        });
        const done = (async () => {
            let timer: NodeJS.Timeout | undefined;
            try {
                const req = this.pool.request(alias, handle.protocol === "v1" ? "authenticate" : "auth/login", { methodId: method.id });
                // 取消或超时后若底层请求晚点拒绝，吞掉防止未捕获拒绝
                req.catch(() => undefined);
                await Promise.race([
                    req,
                    cancelled,
                    new Promise<never>((_, reject) => {
                        timer = setTimeout(() => reject(LOGIN_TIMEOUT_TOKEN), this.timeoutMs);
                        timer.unref?.();
                    }),
                ]);
                this.pool.resetBreaker?.(alias);
                return { status: "ok", methodId: method.id } as LoginResult;
            } catch (error) {
                if (error === LOGIN_CANCEL_TOKEN) return { status: "failed", message: `agent「${alias}」登录已取消。` } as LoginResult;
                if (error === LOGIN_TIMEOUT_TOKEN) return { status: "failed", message: `agent「${alias}」登录超时（${Math.round(this.timeoutMs / 1000)} 秒内未完成）。可以重新发起。` } as LoginResult;
                const message = error instanceof Error ? error.message : String(error);
                return { status: "failed", message: `agent「${alias}」登录方式「${method.id}」失败：${message}` } as LoginResult;
            } finally {
                if (timer) clearTimeout(timer);
            }
        })();
        const entry: Pending = {
            alias,
            methodId: method.id,
            kind: "agent",
            since: started,
            onOutput: options.onOutput,
            output: [],
            done,
            cancel: triggerCancel,
            killSync: triggerCancel,
            child: { stdin: { write: () => false, writable: false }, kill: () => false },
        };
        this.pending.set(alias, entry);
        try {
            // loginViaAgent 始终在 start() 内直接返回终态结果，不落入 waiting-for-code，因此不写残留的 lastSettled
            return await done;
        } finally {
            if (this.pending.get(alias) === entry) this.pending.delete(alias);
        }
    }

    /** 退路：跑预设的登录命令（按终端型处理，透传已登记 agent 的 cwd 与 env）。 */
    private async runFallback(alias: string, options: LoginStartOptions, gen: number, launch?: AcpClientOptions): Promise<LoginResult> {
        const isWin = this.platform === "win32";
        const cmdArg = isWin ? `"${options.fallbackCommand!}"` : options.fallbackCommand!;
        const run = runInteractive(this.shell(), [...this.shellArgs(), cmdArg], {
            cwd: launch?.cwd,
            env: launch?.env,
            onOutput: options.onOutput,
            timeoutMs: this.timeoutMs,
            spawnImpl: this.spawnImpl,
            spawnSyncImpl: this.spawnSyncImpl,
            platform: this.platform,
            label: `agent「${alias}」登录`,
            windowsVerbatimArguments: isWin,
        });
        const done = this.track(alias, "preset", run, gen, options.onOutput);
        const outcome = await awaitingResult({ ...run, result: done }, "preset");
        if (outcome.status !== "waiting-for-code" && this.lastSettled.get(alias)?.gen === gen) {
            this.lastSettled.delete(alias);
        }
        return outcome;
    }

    /** 把一个交互进程登记为在途登录，直到它结束；登录成功时自动重置池内熔断器。 */
    private track(alias: string, methodId: string, run: InteractiveRun, gen: number, onOutput?: (line: string) => void): Promise<LoginResult> {
        const done = run.result.then((result) => {
            const finalResult: LoginResult = result.status === "ok" ? { ...result, methodId } : result;
            if (finalResult.status === "ok") this.pool.resetBreaker?.(alias);
            return finalResult;
        });
        const entry: Pending = {
            alias,
            methodId,
            kind: "terminal",
            since: Date.now(),
            onOutput,
            output: run.output,
            done,
            cancel: run.cancel,
            killSync: run.killSync,
            child: run.child,
        };
        this.pending.set(alias, entry);
        void done.then((finalResult) => {
            if (!this.isGenCancelled(alias, gen)) {
                this.lastSettled.set(alias, { gen, result: finalResult });
            }
            if (this.pending.get(alias) === entry) this.pending.delete(alias);
            getAcpContext().log.info(`[acp-agents] ${alias} 登录结束：${finalResult.status}`);
        });
        return done;
    }

    /** 用户把验证码交进来：剥离首尾换行并拒绝内嵌换行（防多行注入），写给登录进程后返回最终结果。 */
    async submitCode(alias: string, code: string): Promise<LoginResult> {
        const entry = this.pending.get(alias);
        if (!entry) return { status: "failed", message: `agent「${alias}」没有进行中的登录，请先调用 acp_login 发起。` };
        const cleaned = code.replace(/^[\r\n]+|[\r\n]+$/g, "");
        if (/[\r\n]/.test(cleaned)) {
            return { status: "failed", message: "验证码不能包含换行符，请仅提交单行验证码。" };
        }
        // 预设命令不一定读 stdin（或进程刚退出）：检查可写并兜错，成败仍看退出码
        if (entry.child.stdin && entry.child.stdin.writable !== false) {
            try {
                entry.child.stdin.write(`${cleaned}\n`);
            } catch {
                /* 进程可能已结束 */
            }
        }
        return await entry.done;
    }

    /** 登出（v2 的 auth/logout；v1 协议没有该方法，池子会给出指引）。失败时登录态不变。 */
    async logout(alias: string): Promise<string> {
        await this.cancel(alias).catch(() => undefined);
        try {
            await this.pool.logout(alias);
            return `${alias} 已登出。`;
        } catch (error) {
            if (error instanceof AcpPromptError) return `登出失败：${error.message}`;
            return `登出失败：${error instanceof Error ? error.message : String(error)}`;
        }
    }

    /** 取消在途登录（含仍在 starting 等待连接的登录）；没有在途返回 false。 */
    async cancel(alias: string): Promise<boolean> {
        const entry = this.pending.get(alias);
        const starting = this.starting.get(alias);
        if (!entry && !starting) return false;
        const nextGen = (this.cancelGen.get(alias) ?? 0) + 1;
        this.cancelGen.set(alias, nextGen);
        if (this.lastSettled.get(alias)?.gen !== nextGen) this.lastSettled.delete(alias);
        if (entry) {
            this.pending.delete(alias);
            const cancelDone = Promise.resolve(entry.cancel()).catch(() => undefined);
            // 等待杀进程树与 done 落定，防止泄漏孤儿进程；设上限防孙进程占管道导致 cancel / 停用卡满 5 分钟
            await settledWithin(Promise.all([cancelDone, entry.done]), TERMINATE_GRACE_MS + 1000);
        }
        if (starting) {
            await settledWithin(starting.catch(() => undefined), TERMINATE_GRACE_MS + 1000);
        }
        return true;
    }

    /** 全部取消（扩展停用）。 */
    async cancelAll(): Promise<void> {
        const aliases = new Set([...this.pending.keys(), ...this.starting.keys()]);
        await Promise.all([...aliases].map((alias) => this.cancel(alias)));
    }

    /** 同步兜底强杀全部在途登录子进程（供 Node process.once("exit") 调用，不依赖异步 Promise）。 */
    killAllSync(): void {
        const aliases = new Set([...this.pending.keys(), ...this.starting.keys()]);
        for (const alias of aliases) {
            this.cancelGen.set(alias, (this.cancelGen.get(alias) ?? 0) + 1);
            this.lastSettled.delete(alias);
        }
        const entries = [...this.pending.values()];
        this.pending.clear();
        this.starting.clear();
        for (const entry of entries) {
            try {
                entry.killSync();
            } catch {
                /* 进程退出兜底：忽略单条强杀失败 */
            }
        }
    }

    /** 等在途登录结束并返回结果（刚由浏览器授权完成时返回落定结果，无记录则返回 failed）。 */
    async waitDone(alias: string): Promise<LoginResult> {
        const active = this.pending.get(alias);
        if (active) return active.done;
        const settled = this.lastSettled.get(alias);
        if (settled) {
            this.lastSettled.delete(alias);
            return settled.result;
        }
        return { status: "failed", message: `agent「${alias}」没有进行中的登录。` };
    }

    private shell(): string {
        return this.platform === "win32" ? process.env.ComSpec || "cmd.exe" : process.env.SHELL || "/bin/sh";
    }

    private shellArgs(): string[] {
        return this.platform === "win32" ? ["/d", "/s", "/v:off", "/c"] : ["-c"];
    }
}
