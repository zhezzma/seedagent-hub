import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * dispatch 测试：mock store/runner 边界，驱动真实 dispatchHooks——
 * 候选筛选（真实 matcher）→ resolve → 作用域过滤 → payload 组装与脱敏 →
 * 并行执行 → PreToolUse exit 2 拦截汇总。
 * mock 走 @/ 别名（与 dispatch.ts 的相对 import 解析到同一模块 id，
 * vitest 按解析后的文件路径匹配，jiti 双宇宙下测试进程单宇宙直连不受影响）。
 */
const storeMock = vi.hoisted(() => ({ hooks: [] as unknown[] }));
const runnerMock = vi.hoisted(() => ({
    calls: [] as Array<{
        hook: unknown;
        cwd: string;
        input: unknown;
        env: Record<string, string>;
        wait: boolean;
        onFinish?: (outcome: unknown) => void;
    }>,
    outcomes: [] as unknown[],
}));

vi.mock("@/extensions/hooks/store.js", () => ({
    listHooks: () => storeMock.hooks,
}));
vi.mock("@/extensions/hooks/runner.js", () => ({
    runHook: async (opts: (typeof runnerMock.calls)[number]) => {
        runnerMock.calls.push(opts);
        const outcome = (runnerMock.outcomes.shift() ?? { kind: "ok", exitCode: 0, durationMs: 0 }) as { kind?: string };
        if (outcome.kind !== "background") {
            opts.onFinish?.(outcome);
        }
        return outcome;
    },
}));

import { dispatchHooks as _dispatchHooks, type DispatchContext, type DispatchDeps } from "@/extensions/hooks/dispatch.js";
import type { HookConfig } from "@/extensions/hooks/types.js";

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
let redactorFactory: (agentId?: string) => Promise<(text: string) => Promise<string>> = async () => async (t) => t;
const createSessionRedactor = vi.fn((agentId?: string) => redactorFactory(agentId));

const deps: DispatchDeps = {
    config: { get: () => ({ hooks: storeMock.hooks }) } as never,
    log: logger as never,
    host: { contracts: { createSessionRedactor } } as never,
};

const dispatchHooks = (ctx: DispatchContext) => _dispatchHooks(deps, ctx);
const sharedTextRedactors = () => ({
    register: (_name: string, fn: (t: string) => string | Promise<string>) => {
        redactorFactory = async () => async (t) => fn(t);
        return () => {
            redactorFactory = async () => async (t) => t;
        };
    },
    createSessionRedactor,
});

function makeHook(overrides: Partial<HookConfig> = {}): HookConfig {
    return {
        id: "h1",
        enabled: true,
        event: "PreToolUse",
        runMode: "process",
        command: "echo hi",
        args: [],
        shell: "",
        matcher: "",
        background: false,
        timeoutSec: 5,
        statusMessage: "",
        agents: "*",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        ...overrides,
    };
}

function makeCtx(overrides: Partial<DispatchContext> = {}): DispatchContext & {
    resolve: ReturnType<typeof vi.fn>;
} {
    const resolve = vi.fn(async () => ({
        agentId: undefined,
        sessionId: undefined,
        cwd: "/w",
        fields: {} as Record<string, unknown>,
    }));
    return { event: "PreToolUse", toolName: "bash", resolve, ...overrides } as never;
}

beforeEach(() => {
    storeMock.hooks = [];
    runnerMock.calls.length = 0;
    runnerMock.outcomes.length = 0;
    redactorFactory = async () => async (t) => t;
    vi.clearAllMocks();
});

describe("dispatchHooks", () => {
    it("零候选：resolve 不被调用，runHook 不被调用", async () => {
        storeMock.hooks = [];
        const ctx = makeCtx();
        await expect(dispatchHooks(ctx)).resolves.toBeUndefined();
        expect(ctx.resolve).not.toHaveBeenCalled();
        expect(runnerMock.calls).toHaveLength(0);
    });

    it("作用域外：不运行", async () => {
        storeMock.hooks = [makeHook({ agents: ["a1"] })];
        const ctx = makeCtx({
            resolve: vi.fn(async () => ({ agentId: "a2", sessionId: undefined, cwd: "/w", fields: {} })),
        });
        await expect(dispatchHooks(ctx)).resolves.toBeUndefined();
        expect(ctx.resolve).toHaveBeenCalledTimes(1);
        expect(runnerMock.calls).toHaveLength(0);
    });

    it("PreToolUse 一条 exit 2 + 一条超时 → 返回原因，只含 exit 2 的 stderr", async () => {
        storeMock.hooks = [makeHook({ id: "h1" }), makeHook({ id: "h2", command: "echo two" })];
        runnerMock.outcomes = [
            { kind: "exit", exitCode: 2, stderr: "  no  ", durationMs: 1 },
            { kind: "timeout", durationMs: 1 },
        ];
        const ctx = makeCtx();
        await expect(dispatchHooks(ctx)).resolves.toBe("no");
        expect(runnerMock.calls).toHaveLength(2);
    });

    it("exit 2 且 stderr 为空时用默认原因：statusMessage 优先，为空时用 command", async () => {
        storeMock.hooks = [makeHook({ id: "h1", statusMessage: "检查" })];
        runnerMock.outcomes = [{ kind: "exit", exitCode: 2, stderr: "   ", durationMs: 1 }];
        const ctx = makeCtx();
        await expect(dispatchHooks(ctx)).resolves.toBe("钩子拦截了此操作：检查");

        storeMock.hooks = [makeHook({ id: "h2", statusMessage: "", command: "echo hi" })];
        runnerMock.outcomes = [{ kind: "exit", exitCode: 2, stderr: "", durationMs: 1 }];
        const ctx2 = makeCtx();
        await expect(dispatchHooks(ctx2)).resolves.toBe("钩子拦截了此操作：echo hi");
    });

    it("两条 exit 2 → 原因换行拼接", async () => {
        storeMock.hooks = [makeHook({ id: "h1" }), makeHook({ id: "h2" })];
        runnerMock.outcomes = [
            { kind: "exit", exitCode: 2, stderr: "first", durationMs: 1 },
            { kind: "exit", exitCode: 2, stderr: "second", durationMs: 1 },
        ];
        const ctx = makeCtx();
        await expect(dispatchHooks(ctx)).resolves.toBe("first\nsecond");
    });

    it("原因截断到 2000 字", async () => {
        storeMock.hooks = [makeHook()];
        runnerMock.outcomes = [
            { kind: "exit", exitCode: 2, stderr: "x".repeat(2500), durationMs: 1 },
        ];
        const ctx = makeCtx();
        const reason = await dispatchHooks(ctx);
        expect(reason).toHaveLength(2000);
    });

    it("exit 1、spawn-error、timeout 都不拦截 → undefined", async () => {
        storeMock.hooks = [makeHook({ id: "h1" }), makeHook({ id: "h2" }), makeHook({ id: "h3" })];
        runnerMock.outcomes = [
            { kind: "exit", exitCode: 1, stderr: "boom", durationMs: 1 },
            { kind: "spawn-error", message: "not found", durationMs: 1 },
            { kind: "timeout", durationMs: 1 },
        ];
        const ctx = makeCtx();
        await expect(dispatchHooks(ctx)).resolves.toBeUndefined();
    });

    it("非 PreToolUse 的 exit 2 不拦截", async () => {
        storeMock.hooks = [makeHook({ event: "PostToolUse" })];
        runnerMock.outcomes = [{ kind: "exit", exitCode: 2, stderr: "no", durationMs: 1 }];
        const ctx = makeCtx({ event: "PostToolUse" });
        await expect(dispatchHooks(ctx)).resolves.toBeUndefined();
    });

    describe("wait 规则", () => {
        it("shell 模式 background: true 时，runHook 收到 wait: false", async () => {
            storeMock.hooks = [makeHook({ runMode: "shell", background: true })];
            const ctx = makeCtx();
            await dispatchHooks(ctx);
            expect(runnerMock.calls[0]!.wait).toBe(false);
        });

        it("forceBackground 时 wait: false", async () => {
            storeMock.hooks = [makeHook({ runMode: "shell", background: false })];
            const ctx = makeCtx({ forceBackground: true });
            await dispatchHooks(ctx);
            expect(runnerMock.calls[0]!.wait).toBe(false);
        });

        it("forceWait 时 wait: true，即使条目里 background 为 true", async () => {
            storeMock.hooks = [makeHook({ runMode: "shell", background: true })];
            const ctx = makeCtx({ forceWait: true });
            await dispatchHooks(ctx);
            expect(runnerMock.calls[0]!.wait).toBe(true);
        });

        it("script 模式 forceBackground: true 时 wait: false；否则即使 background: true 也 wait: true", async () => {
            storeMock.hooks = [makeHook({ runMode: "script", command: "/scripts/guard.ts", background: true })];
            await dispatchHooks(makeCtx());
            expect(runnerMock.calls[0]!.wait).toBe(true);

            await dispatchHooks(makeCtx({ forceBackground: true }));
            expect(runnerMock.calls[1]!.wait).toBe(false);
        });
    });

    describe("script 模式 block / script-error 处理", () => {
        it("block 与 exit 2 混合并行按序换行拼接", async () => {
            storeMock.hooks = [
                makeHook({ id: "h1", runMode: "script", command: "/scripts/a.ts" }),
                makeHook({ id: "h2", runMode: "process", command: "guard" }),
                makeHook({ id: "h3", runMode: "script", command: "/scripts/b.ts" }),
            ];
            runnerMock.outcomes = [
                { kind: "block", reason: "script-first", durationMs: 5 },
                { kind: "exit", exitCode: 2, stderr: "exit-second", durationMs: 6 },
                { kind: "block", reason: "script-third", durationMs: 7 },
            ];
            await expect(dispatchHooks(makeCtx())).resolves.toBe("script-first\nexit-second\nscript-third");
        });

        it("block 空 reason 回退默认文案（statusMessage 优先，缺省 command），且正常拦截记 info", async () => {
            storeMock.hooks = [makeHook({ id: "h1", runMode: "script", command: "/scripts/a.ts", statusMessage: "安全脚本" })];
            runnerMock.outcomes = [{ kind: "block", reason: "", durationMs: 3 }];
            await expect(dispatchHooks(makeCtx())).resolves.toBe("钩子拦截了此操作：安全脚本");
            expect(logger.info).toHaveBeenCalledWith(
                expect.stringContaining("已拦截：钩子拦截了此操作：安全脚本"),
                undefined,
            );
            expect(logger.warn).not.toHaveBeenCalled();

            vi.clearAllMocks();
            storeMock.hooks = [makeHook({ id: "h2", runMode: "script", command: "/scripts/b.ts", statusMessage: "" })];
            runnerMock.outcomes = [{ kind: "block", reason: "", durationMs: 4 }];
            await expect(dispatchHooks(makeCtx())).resolves.toBe("钩子拦截了此操作：/scripts/b.ts");
            expect(logger.info).toHaveBeenCalledWith(
                expect.stringContaining("已拦截：钩子拦截了此操作：/scripts/b.ts"),
                undefined,
            );
        });

        it("非 PreToolUse 的 block 记 warn 且返回 undefined", async () => {
            storeMock.hooks = [makeHook({ event: "PostToolUse", runMode: "script", command: "/scripts/a.ts" })];
            runnerMock.outcomes = [{ kind: "block", reason: "尝试拦截", durationMs: 2 }];
            await expect(dispatchHooks(makeCtx({ event: "PostToolUse" }))).resolves.toBeUndefined();
            expect(logger.warn).toHaveBeenCalledWith(
                expect.stringContaining("该事件不支持拦截，已忽略"),
                undefined,
            );
        });

        it("script-error 记 warn（附 message/stack 首 500 字）且返回 undefined", async () => {
            storeMock.hooks = [makeHook({ runMode: "script", command: "/scripts/bad.ts" })];
            const longStack = `Error: boom\n    at guard.ts:3:1\n${"x".repeat(700)}`;
            runnerMock.outcomes = [{ kind: "script-error", message: "boom", stack: longStack, durationMs: 8 }];
            await expect(dispatchHooks(makeCtx())).resolves.toBeUndefined();
            expect(logger.warn).toHaveBeenCalledTimes(1);
            const warnMsg = vi.mocked(logger.warn).mock.calls[0]![0] as string;
            expect(warnMsg).toContain("boom");
            expect(warnMsg).toContain("guard.ts:3:1");
            expect(warnMsg.length).toBeLessThan(650);
        });
    });

    it("payload 脱敏：fields 嵌套对象里的每个字符串值单独过 redact，不做整体 JSON 替换", async () => {
        const dispose = sharedTextRedactors().register("dispatch-test", async (text) =>
            text.replaceAll("SECRET", "***"),
        );
        try {
            storeMock.hooks = [makeHook()];
            const ctx = makeCtx({
                resolve: vi.fn(async () => ({
                    agentId: "a1",
                    sessionId: undefined,
                    cwd: "/w",
                    fields: { tool_input: { command: "echo SECRET", nested: { deep: "SECRET too" } } },
                })),
            });
            await dispatchHooks(ctx);
            const input = runnerMock.calls[0]!.input as { tool_input: { command: string; nested: { deep: string } } };
            expect(input.tool_input.command).toBe("echo ***");
            expect(input.tool_input.nested.deep).toBe("*** too");
        } finally {
            dispose();
        }
    });

    it("env 注入：事件与工具名恒有，agentId/sessionId 缺席时不含对应键，有值时注入", async () => {
        storeMock.hooks = [makeHook()];
        const ctx = makeCtx();
        await dispatchHooks(ctx);
        const env = runnerMock.calls[0]!.env;
        expect(env.SEEDAGENT_HOOK_EVENT).toBe("PreToolUse");
        expect(env.SEEDAGENT_TOOL_NAME).toBe("bash");
        expect("SEEDAGENT_AGENT_ID" in env).toBe(false);
        expect("SEEDAGENT_SESSION_ID" in env).toBe(false);

        // 有值时注入（spec §5.3：SEEDAGENT_SESSION_ID 承诺变量）
        const ctx2 = makeCtx({
            resolve: vi.fn(async () => ({ agentId: "a1", sessionId: "s1", cwd: "/w", fields: {} })),
        });
        await dispatchHooks(ctx2);
        const env2 = runnerMock.calls.at(-1)!.env;
        expect(env2.SEEDAGENT_AGENT_ID).toBe("a1");
        expect(env2.SEEDAGENT_SESSION_ID).toBe("s1");

        // cwd 与 signal 透传
        expect(runnerMock.calls[0]!.cwd).toBe("/w");
    });

    it("并发脱敏：多层嵌套 fields + 多条命中 hook 共享脱敏且仅触发 1 次在飞扫盘（零放大）", async () => {
        // 模拟 secret-vault 的 ensureCredentialsLoaded 在飞合并语义（无 TTL，完成后即清空）
        let scanCount = 0;
        let inFlight: Promise<void> | undefined;
        const ensureLoaded = (): Promise<void> => {
            if (!inFlight) {
                scanCount++;
                inFlight = (async () => {
                    try {
                        await new Promise((r) => setTimeout(r, 15));
                    } finally {
                        inFlight = undefined;
                    }
                })();
            }
            return inFlight;
        };

        const seenTexts: string[] = [];
        const dispose = sharedTextRedactors().register("coalesce-test", async (text) => {
            seenTexts.push(text);
            await ensureLoaded();
            return text.replaceAll("SECRET", "[REDACTED]");
        });

        try {
            storeMock.hooks = [
                makeHook({ id: "h1-SECRET", custom: { tag: "c1-SECRET", arr: ["x-SECRET", { k: "y-SECRET" }] } }),
                makeHook({ id: "h2", custom: { tag: "c2-SECRET" } }),
                makeHook({ id: "h3" }),
            ];
            const ctx = makeCtx({
                resolve: vi.fn(async () => ({
                    agentId: "agent-SECRET",
                    sessionId: "sess-SECRET",
                    cwd: "/w/SECRET",
                    fields: {
                        tool_name: "bash",
                        tool_input: {
                            command: "echo SECRET",
                            nested: {
                                deep: "deep-SECRET",
                                list: ["item0-SECRET", { leaf: "item1-SECRET" }, 42, null],
                            },
                        },
                    },
                })),
            });

            await dispatchHooks(ctx);

            // 所有多层嵌套字段、env、以及 3 条 hook 的独有字段同批并发 → 合并为 1 次扫盘
            expect(scanCount).toBe(1);
            expect(runnerMock.calls).toHaveLength(3);

            // 共享的 fields 与基础元信息只脱敏 1 次，不随 3 条 hook 重复 3 次
            expect(seenTexts.filter((t) => t === "deep-SECRET")).toHaveLength(1);
            expect(seenTexts.filter((t) => t === "item0-SECRET")).toHaveLength(1);
            expect(seenTexts.filter((t) => t === "item1-SECRET")).toHaveLength(1);
            expect(seenTexts.filter((t) => t === "/w/SECRET")).toHaveLength(1);

            // 每条 hook 都拿到完整脱敏后的共享 input/env 以及各自的 hook_id/custom
            const inputs = runnerMock.calls.map((c) => c.input as Record<string, unknown>);
            expect(inputs[0]).toMatchObject({
                hook_event_name: "PreToolUse",
                hook_id: "h1-[REDACTED]",
                cwd: "/w/[REDACTED]",
                agent_id: "agent-[REDACTED]",
                session_id: "sess-[REDACTED]",
                custom: { tag: "c1-[REDACTED]", arr: ["x-[REDACTED]", { k: "y-[REDACTED]" }] },
                tool_input: {
                    command: "echo [REDACTED]",
                    nested: {
                        deep: "deep-[REDACTED]",
                        list: ["item0-[REDACTED]", { leaf: "item1-[REDACTED]" }, 42, null],
                    },
                },
            });
            expect(inputs[1]).toMatchObject({
                hook_id: "h2",
                custom: { tag: "c2-[REDACTED]" },
                tool_input: { command: "echo [REDACTED]" },
            });
            expect(inputs[2]).toMatchObject({ hook_id: "h3" });
            expect("custom" in inputs[2]!).toBe(false);

            for (const call of runnerMock.calls) {
                expect(call.env.SEEDAGENT_AGENT_ID).toBe("agent-[REDACTED]");
                expect(call.env.SEEDAGENT_SESSION_ID).toBe("sess-[REDACTED]");
            }
        } finally {
            dispose();
        }
    });

    it("透传 agentId 给 sharedTextRedactors().createSessionRedactor（单次解析，覆盖 fields / base / env / hook.id / custom）", async () => {
        const seenTexts: string[] = [];
        const createSpy = createSessionRedactor;
        const dispose = sharedTextRedactors().register("spy-ext", (s) => {
            seenTexts.push(s);
            return s;
        });
        try {
            storeMock.hooks = [makeHook({ id: "h-agent", custom: { key: "val" } })];
            const ctx = makeCtx({
                resolve: vi.fn(async () => ({
                    agentId: "agent-42",
                    sessionId: "s-1",
                    cwd: "/w",
                    fields: { tool_input: { command: "echo ok" } },
                })),
            });
            await dispatchHooks(ctx);

            // 单次 dispatch 只解析 1 次 agentId 可见性（避免逐字符串叶子重复查 extensionVisibility）
            expect(createSpy).toHaveBeenCalledTimes(1);
            expect(createSpy).toHaveBeenCalledWith("agent-42");
            expect(seenTexts).toContain("h-agent");
            expect(seenTexts).toContain("echo ok");
            expect(seenTexts).toContain("val");
            expect(seenTexts).toContain("agent-42");
            expect(seenTexts).toContain("s-1");
        } finally {
            dispose();
        }
    });
});
