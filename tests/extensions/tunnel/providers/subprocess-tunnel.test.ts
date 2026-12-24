/**
 * SubprocessTunnelService 多实例并发隔离测试：
 * 验证零模块级共享可变状态——两条隧道实例并发拉起/停止/退避重连互不干扰。
 */
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "@seedagent/sdk";
import { configureTunnelRuntime } from "@/extensions/tunnel/runtime.js";

vi.mock("@/extensions/tunnel/process-guard.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@/extensions/tunnel/process-guard.js")>();
    return { ...actual, killProcessTree: vi.fn(async () => undefined) };
});

import {
    SubprocessTunnelService,
    URL_PROBE_RETRY_DELAY_MS,
    URL_PROBE_TIMEOUT_MS,
    type SubprocessRuntimeDeps,
} from "@/extensions/tunnel/providers/subprocess-tunnel.js";

type FakeChild = EventEmitter & {
    pid: number;
    stdout: EventEmitter;
    stderr: EventEmitter;
    kill: ReturnType<typeof vi.fn>;
};

function makeChild(pid: number): FakeChild {
    const child = new EventEmitter() as FakeChild;
    child.pid = pid;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = vi.fn();
    return child;
}

describe("SubprocessTunnelService 多实例隔离", () => {
    let dir: string;
    let credentialsLocked = false;
    beforeAll(() => {
        dir = mkdtempSync(join(tmpdir(), "subproc-tunnel-"));
        configureTunnelRuntime({
            id: "tunnel",
            log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
            paths: { vendorDir: () => dir },
            config: {
                get: () => ({}),
                update: () => {},
                host: () => ({ serverHost: "0.0.0.0", serverPort: 18789 }),
            },
            host: { isShuttingDown: () => false, credentials: { assertReady: () => { if(credentialsLocked)throw Error("locked"); } } },
        } as unknown as ExtensionContext);
    });
    afterAll(() => {
        rmSync(dir, { recursive: true, force: true });
    });

    it("does not spawn cached tunnel credentials if protection locks during preparation", async () => {
        const spawn=vi.fn();
        const service=new SubprocessTunnelService<{key:string},SubprocessRuntimeDeps>({
            id:"locked",defaultGuardPath:join(dir,"locked.guard.json"),startFailedPrefix:"locked",
            isConfigured:()=>true,sameConfig:()=>true,preflight:async()=>({key:"fixture"}),
            beforeSpawn:async()=>{credentialsLocked=true;},
            buildSpawnSpec:()=>({argv:["fixture","--token","cached"],processLabel:"fixture",parseReady:()=>null,formatReadyTimeout:()=>"timeout"}),
        });
        service.setRuntime({spawnImpl:spawn as unknown as typeof import("node:child_process").spawn});
        try {
            const state=await service.start();
            expect(state.status).toBe("failed");
            expect(state.error).toContain("Credential storage is locked or unreadable");
            expect(spawn).not.toHaveBeenCalled();
        } finally {service.stop();credentialsLocked=false;}
    });

    it("两条独立实例并发启动并停止其一，另一条状态/子进程/公网探测完全不受影响", async () => {
        const children: Record<string, FakeChild> = {};
        const makeService = (id: string, url: string, pid: number) => {
            const service = new SubprocessTunnelService<{ key: string }, SubprocessRuntimeDeps>({
                id,
                defaultGuardPath: join(dir, `${id}.guard.json`),
                startFailedPrefix: `${id} 启动失败`,
                isConfigured: () => true,
                sameConfig: (a, b) => a.key === b.key,
                preflight: async () => ({ key: id }),
                buildSpawnSpec: () => ({
                    argv: [id, "run"],
                    processLabel: id,
                    parseReady: (clean) => (clean.includes("READY") ? url : null),
                    formatReadyTimeout: (s, tail) => `${id} ${s}s timeout ${tail}`,
                }),
            });
            service.setRuntime({
                spawnImpl: (() => {
                    const child = makeChild(pid);
                    children[id] = child;
                    queueMicrotask(() => child.stdout.emit("data", Buffer.from("READY\n", "utf8")));
                    return child;
                }) as unknown as typeof import("node:child_process").spawn,
                fetchImpl: vi.fn(async () => ({ ok: true, status: 200, body: { cancel: vi.fn(async () => {}) } }) as unknown as Response),
                guardPath: join(dir, `${id}.guard.json`),
            });
            return service;
        };

        const tunnelA = makeService("tunnel-a", "https://a.example.com", 61001);
        const tunnelB = makeService("tunnel-b", "https://b.example.com", 61002);

        const [stateA, stateB] = await Promise.all([tunnelA.start(), tunnelB.start()]);
        expect(stateA).toMatchObject({ status: "ready", url: "https://a.example.com" });
        expect(stateB).toMatchObject({ status: "ready", url: "https://b.example.com" });

        // 停止 A 不应影响 B 的运行态与子进程
        expect(tunnelA.stop().status).toBe("idle");
        expect(children["tunnel-a"]!.kill).toHaveBeenCalledTimes(1);
        expect(children["tunnel-b"]!.kill).not.toHaveBeenCalled();
        expect(tunnelB.getState()).toMatchObject({ status: "ready", url: "https://b.example.com" });

        tunnelB.stop();
        expect(children["tunnel-b"]!.kill).toHaveBeenCalledTimes(1);
    });

    it("afterReady await 期间调用 stop()：绝不以 null/过期 URL 触发公网探测", async () => {
        let releaseAfterReady!: () => void;
        let afterReadyStarted!: () => void;
        const startedPromise = new Promise<void>((resolve) => { afterReadyStarted = resolve; });
        const afterReadyGate = new Promise<void>((resolve) => { releaseAfterReady = resolve; });

        const fetchMock = vi.fn(async () => ({
            ok: true,
            status: 200,
            body: { cancel: vi.fn(async () => {}) },
        }) as unknown as Response);

        const service = new SubprocessTunnelService<{ key: string }, SubprocessRuntimeDeps>({
            id: "tunnel-after-ready",
            defaultGuardPath: join(dir, "after-ready.guard.json"),
            startFailedPrefix: "after-ready 启动失败",
            isConfigured: () => true,
            sameConfig: (a, b) => a.key === b.key,
            preflight: async () => ({ key: "k1" }),
            buildSpawnSpec: () => ({
                argv: ["tunnel-after-ready", "run"],
                processLabel: "tunnel-after-ready",
                parseReady: (clean) => (clean.includes("READY") ? "https://after-ready.example.com" : null),
                formatReadyTimeout: (s, tail) => `${s}s ${tail}`,
            }),
            afterReady: async () => {
                afterReadyStarted();
                await afterReadyGate;
            },
        });

        service.setRuntime({
            spawnImpl: (() => {
                const child = makeChild(61099);
                queueMicrotask(() => child.stdout.emit("data", Buffer.from("READY\n", "utf8")));
                return child;
            }) as unknown as typeof import("node:child_process").spawn,
            fetchImpl: fetchMock,
            guardPath: join(dir, "after-ready.guard.json"),
        });

        const startPromise = service.start();
        await startedPromise;
        // afterReady await 期间用户停止隧道：this.url 被清空、epoch 自增
        service.stop();
        releaseAfterReady();
        const finalState = await startPromise;

        expect(finalState.status).toBe("idle");
        expect(finalState.url).toBeNull();
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("stop() 立即 abort 在飞公网探测请求并清理探测句柄", async () => {
        let capturedSignal: AbortSignal | undefined;
        let probeStarted!: () => void;
        const probeStartedPromise = new Promise<void>((resolve) => { probeStarted = resolve; });
        const fetchMock = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
            capturedSignal = init?.signal ?? undefined;
            probeStarted();
            return new Promise<Response>((_resolve, reject) => {
                init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
            });
        });

        const service = new SubprocessTunnelService<{ key: string }, SubprocessRuntimeDeps>({
            id: "tunnel-abort-probe",
            defaultGuardPath: join(dir, "abort-probe.guard.json"),
            startFailedPrefix: "abort-probe 启动失败",
            isConfigured: () => true,
            sameConfig: (a, b) => a.key === b.key,
            preflight: async () => ({ key: "k1" }),
            buildSpawnSpec: () => ({
                argv: ["tunnel-abort-probe", "run"],
                processLabel: "tunnel-abort-probe",
                parseReady: (clean) => (clean.includes("READY") ? "https://abort-probe.example.com" : null),
                formatReadyTimeout: (s, tail) => `${s}s ${tail}`,
            }),
        });
        service.setRuntime({
            spawnImpl: (() => {
                const child = makeChild(61100);
                queueMicrotask(() => child.stdout.emit("data", Buffer.from("READY\n", "utf8")));
                return child;
            }) as unknown as typeof import("node:child_process").spawn,
            fetchImpl: fetchMock as unknown as typeof fetch,
            guardPath: join(dir, "abort-probe.guard.json"),
        });

        const state = await service.start();
        expect(state.status).toBe("ready");
        await probeStartedPromise;
        expect(capturedSignal).toBeDefined();
        expect(capturedSignal!.aborted).toBe(false);

        service.stop();
        expect(capturedSignal!.aborted).toBe(true);
    });

    it("子进程意外退出进入 fail() 时立即 cancelProbe() 中止在飞公网探测", async () => {
        let capturedSignal: AbortSignal | undefined;
        let probeStarted!: () => void;
        const probeStartedPromise = new Promise<void>((resolve) => { probeStarted = resolve; });
        let spawnedChild!: FakeChild;
        const fetchMock = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
            capturedSignal = init?.signal ?? undefined;
            probeStarted();
            return new Promise<Response>((_resolve, reject) => {
                init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
            });
        });

        const service = new SubprocessTunnelService<{ key: string }, SubprocessRuntimeDeps>({
            id: "tunnel-fail-probe",
            defaultGuardPath: join(dir, "fail-probe.guard.json"),
            startFailedPrefix: "fail-probe 启动失败",
            isConfigured: () => true,
            sameConfig: (a, b) => a.key === b.key,
            preflight: async () => ({ key: "k1" }),
            buildSpawnSpec: () => ({
                argv: ["tunnel-fail-probe", "run"],
                processLabel: "tunnel-fail-probe",
                parseReady: (clean) => (clean.includes("READY") ? "https://fail-probe.example.com" : null),
                formatReadyTimeout: (s, tail) => `${s}s ${tail}`,
            }),
        });
        service.setRuntime({
            spawnImpl: (() => {
                spawnedChild = makeChild(61101);
                queueMicrotask(() => spawnedChild.stdout.emit("data", Buffer.from("READY\n", "utf8")));
                return spawnedChild;
            }) as unknown as typeof import("node:child_process").spawn,
            fetchImpl: fetchMock as unknown as typeof fetch,
            guardPath: join(dir, "fail-probe.guard.json"),
        });

        const state = await service.start();
        expect(state.status).toBe("ready");
        await probeStartedPromise;
        expect(capturedSignal!.aborted).toBe(false);

        // 子进程退出触发 fail() → 立即中止在飞探测
        spawnedChild.emit("close", 1);
        expect(service.getState().status).toBe("failed");
        expect(capturedSignal!.aborted).toBe(true);
        service.stop();
    });

    it("probeUrl 单次 fetch 失败后在 2s 重试休眠前即清理超时定时器与 probeController", async () => {
        vi.useFakeTimers();
        try {
            const signals: AbortSignal[] = [];
            let callCount = 0;
            const fetchMock = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
                callCount += 1;
                if (init?.signal) signals.push(init.signal);
                if (callCount === 1) {
                    return Promise.reject(new Error("ECONNRESET"));
                }
                return Promise.resolve({
                    ok: true,
                    status: 200,
                    body: { cancel: vi.fn(async () => {}) },
                } as unknown as Response);
            });

            const service = new SubprocessTunnelService<{ key: string }, SubprocessRuntimeDeps>({
                id: "tunnel-probe-timer",
                defaultGuardPath: join(dir, "probe-timer.guard.json"),
                startFailedPrefix: "probe-timer 启动失败",
                isConfigured: () => true,
                sameConfig: (a, b) => a.key === b.key,
                preflight: async () => ({ key: "k1" }),
                buildSpawnSpec: () => ({
                    argv: ["tunnel-probe-timer", "run"],
                    processLabel: "tunnel-probe-timer",
                    parseReady: (clean) => (clean.includes("READY") ? "https://probe-timer.example.com" : null),
                    formatReadyTimeout: (s, tail) => `${s}s ${tail}`,
                }),
            });
            service.setRuntime({
                spawnImpl: (() => {
                    const child = makeChild(61102);
                    queueMicrotask(() => child.stdout.emit("data", Buffer.from("READY\n", "utf8")));
                    return child;
                }) as unknown as typeof import("node:child_process").spawn,
                fetchImpl: fetchMock as unknown as typeof fetch,
                guardPath: join(dir, "probe-timer.guard.json"),
            });

            await service.start();
            // 冲刷微任务让第 1 次 fetch 失败并进入 2s 重试休眠
            await Promise.resolve();
            await Promise.resolve();
            expect(callCount).toBe(1);
            expect(signals).toHaveLength(1);
            // 推进超过重试间隔但足以触发未清理的超时定时器（若未在休眠前 clearTimeout）：
            // 第 1 次的 controller.signal 绝不能被超时定时器事后 abort
            await vi.advanceTimersByTimeAsync(URL_PROBE_RETRY_DELAY_MS);
            expect(callCount).toBe(2);
            expect(service.getState().urlVerified).toBe(true);
            await vi.advanceTimersByTimeAsync(URL_PROBE_TIMEOUT_MS);
            expect(signals[0]!.aborted).toBe(false);
            service.stop();
        } finally {
            vi.useRealTimers();
        }
    });
});
