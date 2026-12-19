/**
 * codemode worker 准入测试（同步上游 v1.4.0 #11184 排队语义）。
 *
 * 通过 WorkerGatedCodemodeSandbox.start() 直测准入契约——pi-durable 层只透传
 * CodemodeResult，无需拉起 Harness。手法与上游
 * coding-agent/test/codemode-worker-admission.test.ts 同构：mock
 * Worker.prototype.terminate 扣住 worker 的「实际退出」，使结果已落定但槽位仍被
 * 占用（速完脚本即可构造满员），覆盖：
 * 1. 槽位保留到 worker 实际退出（#10748 回归面）；
 * 2. 满员时脚本 FIFO 排队等待而非立即失败；
 * 3. 等待计入脚本 deadline：deadline 小于等待上限的先超时，报错指向
 *    「等待空闲 worker」而非脚本本身；
 * 4. 等待期 abort → aborted 结果，脚本不起动；
 * 5. 释放一个真实 worker（terminate 真执行 + exit 事件）→ 恰好放行队首等待者；
 * 6. PI_CODEMODE_MAX_WORKERS 正整数提升上限（每次调用活读），非法值回落默认 2。
 */
import { readFileSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CodemodeResult, CodemodeRunOptions } from "@earendil-works/pi-codemode";

import { WorkerGatedCodemodeSandbox } from "@/extensions/codemode/index.js";
import { resolveCodemodeWasmPath } from "@/extensions/codemode/runtime-assets.js";

function createTestWorkerPool(getMax: () => number) {
    let active = 0;
    const waiters: Array<{ grant: () => void; cancel: () => void }> = [];
    const drain = () => {
        while (waiters.length > 0 && active < getMax()) {
            const w = waiters.shift()!;
            active++;
            w.grant();
        }
    };
    return {
        maxWorkers: getMax,
        reserve(signal: AbortSignal | undefined, timeoutMs: number): Promise<"reserved" | "aborted" | "timeout"> {
            if (signal?.aborted) return Promise.resolve("aborted");
            if (active < getMax()) {
                active++;
                return Promise.resolve("reserved");
            }
            return new Promise((resolve) => {
                let done = false;
                const finish = (res: "reserved" | "aborted" | "timeout") => {
                    if (done) return;
                    done = true;
                    clearTimeout(timer);
                    signal?.removeEventListener("abort", onAbort);
                    resolve(res);
                };
                const entry = {
                    grant: () => finish("reserved"),
                    cancel: () => {
                        const i = waiters.indexOf(entry);
                        if (i >= 0) waiters.splice(i, 1);
                    },
                };
                const onAbort = () => {
                    entry.cancel();
                    finish("aborted");
                };
                const timer = Number.isFinite(timeoutMs)
                    ? setTimeout(() => {
                          entry.cancel();
                          finish("timeout");
                      }, timeoutMs)
                    : undefined;
                signal?.addEventListener("abort", onAbort, { once: true });
                waiters.push(entry);
            });
        },
        release() {
            active = Math.max(0, active - 1);
            drain();
        },
    };
}

let cachedWasm: Promise<WebAssembly.Module> | undefined;
const loadWasm = () => (cachedWasm ??= WebAssembly.compile(readFileSync(resolveCodemodeWasmPath()!)));

const terminate = Worker.prototype.terminate;
const terminations = new Map<Worker, (code: number) => void>();

beforeEach(() => {
    vi.spyOn(Worker.prototype, "terminate").mockImplementation(function (this: Worker) {
        // 扣住实际退出：stop() 里的 terminate() 挂起不 resolve，worker 不触发
        // exit 事件 → 准入槽位保持占用（「释放看 exit 而非结果」的受控模拟）。
        this.ref();
        return new Promise<number>((resolve) => {
            terminations.set(this, resolve);
        });
    });
});

afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await Promise.all(
        [...terminations].map(async ([worker, resolve]) => {
            resolve(await terminate.call(worker));
        }),
    );
    terminations.clear();
    // exit 事件（槽位释放钩子）在 terminate resolve 之后的宏任务里触发，清场补一拍
    await new Promise((resolve) => setTimeout(resolve, 0));
});

const sandbox = new WorkerGatedCodemodeSandbox({
    workerPool: createTestWorkerPool(() => {
        const v = Number(process.env.PI_CODEMODE_MAX_WORKERS);
        return Number.isInteger(v) && v > 0 ? v : 2;
    }),
    loadWasm,
});

interface RunOptions {
    signal?: AbortSignal;
    timeoutMs?: number;
}

function run(code: string, options: RunOptions = {}): Promise<CodemodeResult> {
    const runOptions: CodemodeRunOptions = {
        startedAt: Date.now(),
        seed: 42,
        onCall: () => {},
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    };
    return sandbox.start(code, runOptions).result;
}

/** 放行第一个被扣住的 worker：真正 terminate + 等 exit 钩子释放槽位。 */
async function releaseOne(): Promise<void> {
    const [worker, resolve] = [...terminations][0];
    terminations.delete(worker);
    resolve(await terminate.call(worker));
}

describe("codemode worker 准入（上游 v1.4.0 #11184 排队语义）", () => {
    // #10748 回归面：结果落定但 worker 未退出（terminate 被扣）时槽位仍占用。
    it.each(["timeout", "abort", "success"] as const)("结果落定后槽位保留到 worker 实际退出（%s）", async (how) => {
        for (let i = 0; i < 2; i++) {
            const controller = new AbortController();
            const pending = run(
                how === "success" ? "return 1" : "while (true) {}",
                how === "timeout"
                    ? { timeoutMs: 200 }
                    : how === "abort"
                      ? { signal: controller.signal }
                      : {},
            );
            if (how === "abort") {
                // 给 worker 起动留时间再中止
                await new Promise((resolve) => setTimeout(resolve, 50));
                controller.abort();
            }
            const result = await pending;
            if (how === "success") {
                expect(result.ok).toBe(true);
                expect(result.ok && result.value).toBe(1);
            } else {
                expect(result.ok).toBe(false);
                expect(result.ok === false && result.error.kind).toBe(
                    how === "timeout" ? "timeout" : "aborted",
                );
            }
            // 结果已落定，但 terminate 仍被扣住：槽位未被释放
            expect(terminations.size).toBe(i + 1);
        }

        // #11184：满员时排队等待而非立即失败
        let waitingSettled = false;
        const waiting = run("return 3").finally(() => {
            waitingSettled = true;
        });

        // 等待期 abort → aborted 结果，脚本不起动（不新增被扣 worker）
        const abortWhileWaiting = new AbortController();
        const aborted = run("while (true) {}", { signal: abortWhileWaiting.signal });
        await new Promise((resolve) => setTimeout(resolve, 50));
        abortWhileWaiting.abort();
        const abortedResult = await aborted;
        expect(abortedResult.ok).toBe(false);
        expect(abortedResult.ok === false && abortedResult.error.kind).toBe("aborted");

        // 等待计入脚本 deadline：50ms deadline 先于 60s 等待上限耗尽
        const timedOut = await run("return 1", { timeoutMs: 50 });
        expect(timedOut.ok).toBe(false);
        expect(timedOut.ok === false && timedOut.error.message).toContain(
            "Execution timed out after 50 ms while waiting for a free codemode worker",
        );

        expect(waitingSettled).toBe(false);
        expect(terminations.size).toBe(2);

        // 释放一个真实 worker → 恰好放行队首等待者（不是它的结果放行）
        await releaseOne();
        const admitted = await waiting;
        expect(admitted.ok).toBe(true);
        expect(admitted.ok && admitted.value).toBe(3);
        expect(terminations.size).toBe(2);
    }, 30_000);

    it("FIFO：按到达顺序放行等待的脚本", async () => {
        // 两个速完脚本扣满默认 2 个 worker（结果落定、terminate 被扣 → 槽位占用）
        await run("return 1");
        await run("return 1");
        expect(terminations.size).toBe(2);

        let firstSettled = false;
        let secondSettled = false;
        const first = run("return 3").finally(() => {
            firstSettled = true;
        });
        const second = run("return 4").finally(() => {
            secondSettled = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(firstSettled).toBe(false);
        expect(secondSettled).toBe(false);

        // 释放一个 → 只有队首（first）获准
        await releaseOne();
        const firstResult = await first;
        expect(firstResult.ok && firstResult.value).toBe(3);
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(secondSettled).toBe(false);

        // 再释放一个 → second 获准
        await releaseOne();
        const secondResult = await second;
        expect(secondResult.ok && secondResult.value).toBe(4);
    }, 30_000);

    it("PI_CODEMODE_MAX_WORKERS 正整数提升上限（活读），非法值回落默认 2", async () => {
        // 两个速完脚本扣满默认 2 个 worker
        await run("return 1");
        await run("return 1");
        expect(terminations.size).toBe(2);

        // 提升到 3：active=2 < 3，第三个脚本立即获准
        vi.stubEnv("PI_CODEMODE_MAX_WORKERS", "3");
        const admitted = await run("return 7");
        expect(admitted.ok && admitted.value).toBe(7);
        expect(terminations.size).toBe(3);

        // 非法值（0）回落默认 2：active=3 满员，新脚本排队不失败
        vi.stubEnv("PI_CODEMODE_MAX_WORKERS", "0");
        let queuedSettled = false;
        const queued = run("return 8").finally(() => {
            queuedSettled = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(queuedSettled).toBe(false);

        // 释放两个（active=3→1 < 2）→ 排队脚本获准
        await releaseOne();
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(queuedSettled).toBe(false);
        await releaseOne();
        const queuedResult = await queued;
        expect(queuedResult.ok && queuedResult.value).toBe(8);
    }, 30_000);
});
