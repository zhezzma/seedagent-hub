/**
 * codemode 扩展入口（pi-durable 官方 createCodemodeExtension 扩展形态）。
 *
 * 通过 SeedAgent Extension Hub v16 `ctx.host.codemode` 使用宿主提供的
 * Worker FIFO 准入池、worker 入口 URL 与 QuickJS WASM 加载器。
 */
import type { Extension } from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import {
    CodemodeSandbox,
    type CodemodeResult,
    type CodemodeRun,
    type CodemodeRunOptions,
    type CodemodeWasmModule,
} from "@earendil-works/pi-codemode";
import type { ExtensionActivation, ExtensionContext } from "@seedagent/sdk";

import {
    configureCodemodeAssets,
    loadCodemodeWasm,
    resolveCodemodeWorkerUrl,
} from "./runtime-assets.js";

/**
 * QuickJS VM 堆上限。超限在脚本内表现为可捕获的 InternalError: out of memory。
 */
const CODEMODE_MEMORY_LIMIT_BYTES = 256 * 1024 * 1024;

// ── worker 准入（同步上游 v1.4.0 coding-agent codemode/execute.ts，#11184）──────

/** 存活 worker 上限默认值（模块级计数，跨调用/会话共享）。 */
const DEFAULT_MAX_CODEMODE_WORKERS = 2;
/**
 * 脚本等待空闲 worker 的上限（毫秒）。兜住「每个 worker 都被等待另一脚本的脚本
 * 持有」的死等（例如使用 codemode 的进程内 subagent 嵌套等待）。
 */
const CODEMODE_WORKER_WAIT_MS = 60_000;

/** `PI_CODEMODE_MAX_WORKERS` 为正整数时生效；每次调用活读，宿主可运行时调整。 */
function maxCodemodeWorkers(): number {
    const value = Number(process.env.PI_CODEMODE_MAX_WORKERS);
    return Number.isInteger(value) && value > 0 ? value : DEFAULT_MAX_CODEMODE_WORKERS;
}

type CodemodeWorkerAdmission = "reserved" | "aborted" | "timeout";

interface CodemodeWorkerPool {
    reserve(signal: AbortSignal | undefined, timeoutMs: number): Promise<CodemodeWorkerAdmission>;
    release(): void;
    maxWorkers(): number;
}

export interface WorkerGatedCodemodeSandboxDeps {
    workerPool: CodemodeWorkerPool;
    workerUrl?: URL;
    loadWasm?: () => Promise<CodemodeWasmModule>;
}

/**
 * worker 准入门面沙箱。pi-durable 的 CodemodeCall 持共享 sandbox 实例、按调用走
 * start(code, options)。
 */
class WorkerGatedCodemodeSandbox extends CodemodeSandbox {
    readonly #workerPool: CodemodeWorkerPool;
    readonly #workerUrl: URL | undefined;
    readonly #loadWasm: () => Promise<CodemodeWasmModule>;

    constructor(deps: WorkerGatedCodemodeSandboxDeps) {
        super();
        this.#workerPool = deps.workerPool;
        this.#workerUrl = deps.workerUrl;
        this.#loadWasm = deps.loadWasm ?? loadCodemodeWasm;
    }

    override start(code: string, options: CodemodeRunOptions): CodemodeRun {
        let inner: CodemodeRun | undefined;
        let reserved = false;
        const deadline = options.timeoutMs;
        const waitStartedAt = performance.now();
        const result = this.#workerPool.reserve(
            options.signal,
            Math.min(deadline ?? Number.POSITIVE_INFINITY, CODEMODE_WORKER_WAIT_MS),
        ).then(async (admission): Promise<CodemodeResult> => {
            if (admission !== "reserved") {
                const reason = options.signal?.reason;
                const message =
                    admission === "aborted"
                        ? reason instanceof Error
                            ? reason.message
                            : "Execution aborted"
                        : deadline !== undefined && deadline <= CODEMODE_WORKER_WAIT_MS
                          ? `Execution timed out after ${deadline} ms while waiting for a free codemode worker`
                          : `No codemode worker became free within ${CODEMODE_WORKER_WAIT_MS / 1000} seconds. All ${maxCodemodeWorkers()} workers, shared by every session in this process, are held by other scripts. Retry after they finish.`;
                return {
                    ok: false,
                    error: { kind: admission === "aborted" ? "aborted" : "timeout", message },
                    output: [],
                    calls: [],
                };
            }
            reserved = true;
            const waitedMs = performance.now() - waitStartedAt;
            let perRun: CodemodeSandbox | undefined;
            try {
                const wasm = this.#loadWasm();
                wasm.catch(() => {});
                perRun = new CodemodeSandbox({
                    wasm,
                    workerUrl: this.#workerUrl,
                    memoryLimitBytes: CODEMODE_MEMORY_LIMIT_BYTES,
                    acquireWorker: () => {
                        if (!reserved) throw new Error("The script already settled");
                        reserved = false;
                        return this.#workerPool.release;
                    },
                });
                const run = perRun.start(code, {
                    ...options,
                    ...(deadline === undefined
                        ? {}
                        : { timeoutMs: Math.max(1, Math.round(deadline - waitedMs)) }),
                });
                inner = run;
                return await run.result;
            } catch (error) {
                return {
                    ok: false,
                    error: { kind: "sandbox", message: error instanceof Error ? error.message : String(error) },
                    output: [],
                    calls: [],
                };
            } finally {
                try {
                    await perRun?.close();
                } catch {
                    // close 失败不改变已产生的结果
                }
                if (reserved) {
                    reserved = false;
                    this.#workerPool.release();
                }
            }
        });
        return {
            result,
            deliver: (seq, now, id, outcome) => {
                if (inner === undefined) throw new Error("codemode run has not started (waiting for a worker)");
                inner.deliver(seq, now, id, outcome);
            },
            get finished() {
                return inner?.finished ?? false;
            },
        };
    }
}

export function activate(ctx: ExtensionContext): ExtensionActivation {
    configureCodemodeAssets(ctx.host.codemode);
    const workerPool = ctx.host.codemode.createWorkerPool(maxCodemodeWorkers) as CodemodeWorkerPool;
    const workerUrl = resolveCodemodeWorkerUrl();
    const extension: Extension = createCodemodeExtension({
        sandbox: new WorkerGatedCodemodeSandbox({
            workerPool,
            workerUrl,
            loadWasm: loadCodemodeWasm,
        }),
    });
    return { extension };
}

export { WorkerGatedCodemodeSandbox };
