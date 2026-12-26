/**
 * action-fusion then-run 包装器测试：执行语义（成功/跳过/失败/拦截）、
 * 干扰守卫、文件队列串行、路径归一。
 *
 * 包装器用假突变工具驱动（不触碰真实 FS 突变），api 用最小 fake——
 * 核心断言是「嵌套 bash 调用参数 + 合并输出语义」。
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Type } from "typebox";
import type { ToolRegistration } from "@earendil-works/pi-durable";import {
    assertUnchangedBeforeCommand,
    resolveToolPath,
    THEN_RUN_FAILED,
    THEN_RUN_SKIPPED,
    THEN_RUN_SUCCEEDED,
    withFusedFileQueue,
    withThenRun,
} from "@/extensions/action-fusion/then-run.js";

interface FakeShell {
    isError: boolean;
    structuredOutput?: { output: string; truncated: boolean; fullOutputPath?: string; exitCode: number };
    diagnostics: Array<{ severity: string; message: string; code?: string }>;
}

function fakeApiExecuteTool(result: FakeShell | (() => never)) {
    return vi.fn(async () => {
        if (typeof result === "function") return result();
        return result;
    });
}

function fakeApi(executeTool: ReturnType<typeof fakeApiExecuteTool>, cwd = process.cwd()) {
    return {
        executeTool,
        retainedOutput: () => ({ text: "", truncated: false }),
        agent: async () => ({ cwd }),
    } as never;
}

/** 假突变工具：真的把目标文件写出来（守卫 hash 才有对象），并返回合并前的观察。 */
function fakeMutationTool(cwd: string, options: { name?: string; execute?: (args: never) => Promise<never> } = {}) {
    return {
        name: options.name ?? "edit",
        description: "fake mutation tool",
        parameters: Type.Object({ path: Type.String() }),
        execute: options.execute
            ?? (vi.fn(async (args: { path: string }) => {
                writeFileSync(join(cwd, args.path), "mutated-content");
                return {
                    output: [{ type: "text", text: `mutated ${args.path}` }],
                    isError: false,
                } as never;
            }) as never),
    } as unknown as ToolRegistration;
}

const okShell: FakeShell = {
    isError: false,
    structuredOutput: { output: "16 tests passed", truncated: false, exitCode: 0 },
    diagnostics: [],
};

function outputText(result: { output?: unknown } | undefined): string {
    const blocks = (result?.output ?? []) as Array<{ type: string; text: string }>;
    return blocks.map((block) => block.text).join("\n");
}

describe("withThenRun 包装器", () => {
    it("保持工具名（applyWrap 对改名 wrapper 会丢弃目标）", () => {
        const wrapped = withThenRun(fakeMutationTool());
        expect(wrapped.name).toBe("edit");
    });

    it("扩展出模型可见的 then_run 参数且保留原参数", () => {
        const wrapped = withThenRun(fakeMutationTool());
        const properties = (wrapped.parameters as { properties: Record<string, unknown> }).properties;
        expect(properties.then_run).toBeDefined();
        expect(properties.path).toBeDefined();
        expect(wrapped.description).toContain("then_run");
    });

    it("parameters 基座声明整体保留：required / additionalProperties / $defs 不因重建丢失", () => {
        // pi-schema obj() 产的纯 JSON Schema（上游工具的真实形态）：可选参数无
        // typebox Optional 标记、required 显式声明、open 与 $defs 在顶层。
        // 旧实现用 Type.Object 重建会按 Optional 标记重算 required（可选项误判必填）
        // 且丢失 $defs（令 $ref 悬空）——edit/write 恰好全必填未触雷，本用例钉住
        // 通用包装器对未来可选参数/含 $defs 工具的正确性
        const base = {
            name: "edit",
            description: "d",
            parameters: {
                type: "object",
                properties: {
                    command: { type: "string" },
                    timeout: { type: "number" },
                },
                required: ["command"],
                additionalProperties: true,
                $defs: { extra: { type: "string" } },
            },
            execute: vi.fn(async () => ({ output: [], isError: false }) as never),
        } as unknown as ToolRegistration;
        const wrapped = withThenRun(base);
        const parameters = wrapped.parameters as Record<string, unknown>;
        // required 保持基座数组：timeout 仍是可选；then_run 可选不入列
        expect(parameters.required).toEqual(["command"]);
        expect(parameters.additionalProperties).toBe(true);
        expect(parameters.$defs).toEqual({ extra: { type: "string" } });
        expect((parameters as { properties?: Record<string, unknown> }).properties?.then_run).toBeDefined();
        expect((parameters as { properties?: Record<string, unknown> }).properties?.command).toBeDefined();
    });

    it("基座 parameters 运行时缺省时兜底为合法对象 schema（type:object，非裸 {}）", () => {
        // parameters 类型上必填（pi-ai Tool），但 as 断言可绕过——旧兜底裸 {}
        // 产出畸形 schema（无 type:"object"），工具声明与 harness 参数校验都
        // 消费它，畸形面不可控；兜底给最小合法形态
        const base = {
            name: "minimal",
            description: "d",
            execute: vi.fn(async () => ({ output: [], isError: false }) as never),
        } as unknown as ToolRegistration;
        const wrapped = withThenRun(base);
        const parameters = wrapped.parameters as Record<string, unknown>;
        expect(parameters.type).toBe("object");
        expect((parameters as { properties?: Record<string, unknown> }).properties?.then_run).toBeDefined();
    });

    it("未提供 then_run 且队列空闲：命中快路径直通 base.execute，不调 api.agent", async () => {
        const cwd = mkdtempSync(join(tmpdir(), "action-fusion-wrap-"));
        const executeTool = fakeApiExecuteTool(okShell);
        const agentSpy = vi.fn(async () => ({ cwd }));
        const api = {
            executeTool,
            retainedOutput: () => ({ text: "", truncated: false }),
            agent: agentSpy,
        } as never;
        const wrapped = withThenRun(fakeMutationTool(cwd));
        const result = await wrapped.execute({ path: "a.ts" } as never, api as never, {} as never);

        expect(outputText(result)).toBe("mutated a.ts");
        expect(executeTool).not.toHaveBeenCalled();
        expect(agentSpy).not.toHaveBeenCalled();
    });

    it("突变成功 + 命令 exit 0：合并输出标 SUCCEEDED，嵌套参数正确", async () => {
        const executeTool = fakeApiExecuteTool(okShell);
        const cwd = mkdtempSync(join(tmpdir(), "action-fusion-wrap-"));
        const api = fakeApi(executeTool, cwd);
        const wrapped = withThenRun(fakeMutationTool(cwd));
        const context = { session: "s1" } as never;

        const result = await wrapped.execute(
            { path: "a.ts", then_run: { command: "npm test", timeout: 30 } } as never,
            api as never,
            context,
        );

        const text = outputText(result);
        expect(text).toContain("mutated a.ts");
        expect(text).toContain(THEN_RUN_SUCCEEDED);
        expect(text).toContain("16 tests passed");
        expect((result as { isError?: boolean }).isError).toBe(false);
        expect(executeTool).toHaveBeenCalledWith(
            "bash",
            { command: "npm test", timeout: 30 },
            context,
            { key: "then_run" },
        );
    });

    it("pi-durable base park（sleep）：park 原样返回，then_run 命令不执行（wrapper 契约）", async () => {
        const executeTool = fakeApiExecuteTool(okShell);
        const cwd = mkdtempSync(join(tmpdir(), "action-fusion-wrap-"));
        const api = fakeApi(executeTool, cwd);
        // base 返回 ToolPark：挂起等待信号（例如审批门控），harness 唤醒后会用同参重跑 execute
        // 1.6.1 tagged 平铺形态（旧 1.6.0 嵌套 { sleep: {...} } 已废）
        const park = { kind: "sleep", checkpoint: { n: 1 }, signals: [{ signal: "approval", key: "gate" }] } as never;
        const wrapped = withThenRun(fakeMutationTool(cwd, { execute: vi.fn(async () => park) as never }));

        const result = await wrapped.execute(
            { path: "a.ts", then_run: { command: "npm test" } } as never,
            api as never,
            {} as never,
        );

        // park 原样透传（含 checkpoint），未把 park 误当成功结果跳去执行命令
        expect(result).toBe(park);
        expect(executeTool).not.toHaveBeenCalled();
    });

    it("pi-durable base park（wait）：同款直通，命令不执行", async () => {
        const executeTool = fakeApiExecuteTool(okShell);
        const api = fakeApi(executeTool);
        const park = { kind: "wait", checkpoint: null, on: ["t1", "t2"], policy: "allSettled" } as never;
        const wrapped = withThenRun(fakeMutationTool(process.cwd(), { execute: vi.fn(async () => park) as never }));

        const result = await wrapped.execute(
            { path: "src/a.ts", then_run: { command: "npm test" } } as never,
            api as never,
            {} as never,
        );

        expect(result).toBe(park);
        expect(executeTool).not.toHaveBeenCalled();
    });

    it("突变失败 + 给了 then_run：抛 SKIPPED 且命令不执行", async () => {
        const executeTool = fakeApiExecuteTool(okShell);
        const api = fakeApi(executeTool);
        const wrapped = withThenRun(fakeMutationTool(process.cwd(), {
            execute: vi.fn(async () => {
                throw new Error("edit failed: oldText not found");
            }) as never,
        }));

        await expect(
            wrapped.execute({ path: "src/a.ts", then_run: { command: "npm test" } } as never, api as never, {} as never),
        ).rejects.toThrow(THEN_RUN_SKIPPED);
        expect(executeTool).not.toHaveBeenCalled();
    });

    it("非零退出：突变保留，标 FAILED + exit 码，isError 不翻转", async () => {
        const cwd = mkdtempSync(join(tmpdir(), "action-fusion-wrap-"));
        const api = fakeApi(fakeApiExecuteTool({
            isError: true,
            structuredOutput: { output: "3 tests failed", truncated: false, exitCode: 1 },
            diagnostics: [],
        }), cwd);
        const wrapped = withThenRun(fakeMutationTool(cwd));

        const result = await wrapped.execute(
            { path: "a.ts", then_run: { command: "npm test" } } as never,
            api as never,
            {} as never,
        );

        const text = outputText(result);
        expect(text).toContain(`${THEN_RUN_FAILED} exit=1`);
        expect(text).toContain("3 tests failed");
        expect((result as { isError?: boolean }).isError).toBe(false);
    });

    it("实际执行后超时（tool_error 诊断、无 structuredOutput）：标 FAILED 而非 SKIPPED", async () => {
        const cwd = mkdtempSync(join(tmpdir(), "action-fusion-wrap-"));
        const api = fakeApi(fakeApiExecuteTool({
            isError: true,
            diagnostics: [{ severity: "error", code: "tool_error", message: "Command timed out after 1 seconds" }],
        }), cwd);
        const wrapped = withThenRun(fakeMutationTool(cwd));

        const result = await wrapped.execute(
            { path: "a.ts", then_run: { command: "sleep 10", timeout: 1 } } as never,
            api as never,
            {} as never,
        );

        const text = outputText(result);
        expect(text).toContain(THEN_RUN_FAILED);
        expect(text).toContain("Command timed out after 1 seconds");
        expect(text).not.toContain(THEN_RUN_SKIPPED);
    });

    it("大输出：boundOutput 保留尾部与截断提示（避免外层 head 截掉失败摘要）", async () => {
        const cwd = mkdtempSync(join(tmpdir(), "action-fusion-wrap-"));
        const head = "HEAD-MARKER\n" + "x".repeat(60 * 1024) + "\n";
        const tail = "\nTAIL-MARKER: 1 failed";
        const api = fakeApi(fakeApiExecuteTool({
            isError: true,
            structuredOutput: { output: head + tail, truncated: false, exitCode: 1 },
            diagnostics: [],
        }), cwd);
        const wrapped = withThenRun(fakeMutationTool(cwd));

        const result = await wrapped.execute(
            { path: "a.ts", then_run: { command: "npm test" } } as never,
            api as never,
            {} as never,
        );

        const text = outputText(result);
        expect(text).toContain(THEN_RUN_FAILED);
        expect(text).toContain("TAIL-MARKER: 1 failed");
        expect(text).toContain("output truncated");
        expect(text).not.toContain("HEAD-MARKER");
        expect(text.length).toBeLessThan(50 * 1024);
    });

    it("命令被门禁拦截（无 structuredOutput + 诊断）：标 SKIPPED + 原因", async () => {
        const cwd = mkdtempSync(join(tmpdir(), "action-fusion-wrap-"));
        const api = fakeApi(fakeApiExecuteTool({
            isError: true,
            diagnostics: [{ severity: "error", message: "拦截到危险命令。没有已连接的 UI/客户端进行审批。" }],
        }), cwd);
        const wrapped = withThenRun(fakeMutationTool(cwd));

        const result = await wrapped.execute(
            { path: "a.ts", then_run: { command: "rm -rf /" } } as never,
            api as never,
            {} as never,
        );

        const text = outputText(result);
        expect(text).toContain(THEN_RUN_SKIPPED);
        expect(text).toContain("拦截到危险命令");
        expect(text).toContain("mutated a.ts");
    });

    it("isError-result 突变（MCP 形态失败）：命令跳过，isError 保留，追加 SKIPPED 段", async () => {
        const executeTool = fakeApiExecuteTool(okShell);
        const cwd = mkdtempSync(join(tmpdir(), "action-fusion-wrap-"));
        const api = fakeApi(executeTool, cwd);
        const wrapped = withThenRun(fakeMutationTool(cwd, {
            execute: vi.fn(async (args: { path: string }) => ({
                output: [{ type: "text", text: `deploy failed: ${args.path}` }],
                isError: true,
            })) as never,
        }));

        const result = await wrapped.execute(
            { path: "a.ts", then_run: { command: "npm test" } } as never,
            api as never,
            {} as never,
        );

        const text = outputText(result);
        expect(text).toContain("deploy failed: a.ts");
        expect(text).toContain(THEN_RUN_SKIPPED);
        expect((result as { isError?: boolean }).isError).toBe(true);
        expect(executeTool).not.toHaveBeenCalled();
    });

    it("宿主输出含非文本块（图片）：合并时原样保留", async () => {
        const cwd = mkdtempSync(join(tmpdir(), "action-fusion-wrap-"));
        const api = fakeApi(fakeApiExecuteTool(okShell), cwd);
        const wrapped = withThenRun(fakeMutationTool(cwd, {
            execute: vi.fn(async (args: { path: string }) => {
                writeFileSync(join(cwd, args.path), "mutated-content");
                return {
                    output: [
                        { type: "text", text: `mutated ${args.path}` },
                        { type: "image", data: "base64==", mimeType: "image/png" },
                    ],
                    isError: false,
                } as never;
            }) as never,
        }));

        const result = await wrapped.execute(
            { path: "a.ts", then_run: { command: "npm test" } } as never,
            api as never,
            {} as never,
        );

        const blocks = (result?.output ?? []) as Array<{ type: string }>;
        expect(blocks.some((block) => block.type === "image")).toBe(true);
        expect(outputText(result)).toContain(THEN_RUN_SUCCEEDED);
    });

    it("agent() reject：放弃队列/守卫锚定，仅融合（fail-open）", async () => {
        const executeTool = fakeApiExecuteTool(okShell);
        const cwd = mkdtempSync(join(tmpdir(), "action-fusion-wrap-"));
        const api = {
            executeTool,
            retainedOutput: () => ({ text: "", truncated: false }),
            agent: async () => {
                throw new Error("agent unresolved");
            },
        } as never;
        const wrapped = withThenRun(fakeMutationTool(cwd));

        const result = await wrapped.execute(
            { path: "a.ts", then_run: { command: "npm test" } } as never,
            api as never,
            {} as never,
        );

        expect(outputText(result)).toContain(THEN_RUN_SUCCEEDED);
        expect(executeTool).toHaveBeenCalled();
    });

    it("getAbsolutePath 选项优先于默认 path 推导", async () => {
        const cwd = mkdtempSync(join(tmpdir(), "action-fusion-custom-"));
        writeFileSync(join(cwd, "custom-target.txt"), "v0");
        const api = fakeApi(fakeApiExecuteTool(okShell), cwd);
        const base = {
            name: "custom_mutate",
            description: "custom",
            parameters: Type.Object({ target: Type.String() }),
            execute: vi.fn(async (args: { target: string }) => {
                writeFileSync(join(cwd, args.target), "mutated");
                return { output: [{ type: "text", text: `mutated ${args.target}` }], isError: false } as never;
            }) as never,
        } as unknown as ToolRegistration;
        const wrapped = withThenRun(base, { getAbsolutePath: (args) => (typeof args.target === "string" ? join(cwd, args.target) : undefined) });

        const result = await wrapped.execute(
            { target: "custom-target.txt", then_run: { command: "npm test" } } as never,
            api as never,
            {} as never,
        );

        expect(outputText(result)).toContain(THEN_RUN_SUCCEEDED);
    });

    it("并发竞态 A：融合调用尚在 await api.agent() 阶段时，同文件无 then_run 调用不得走快路径击穿串行", async () => {
        const cwd = mkdtempSync(join(tmpdir(), "action-fusion-race-a-"));
        const order: string[] = [];
        let releaseFusedAgent!: () => void;
        let fusedAgentEntered!: () => void;
        const fusedAgentEnteredP = new Promise<void>((r) => { fusedAgentEntered = r; });
        const fusedAgentGate = new Promise<void>((r) => { releaseFusedAgent = r; });

        let agentCalls = 0;
        const executeTool = vi.fn(async () => {
            order.push("fused-bash");
            return okShell;
        });
        const api = {
            executeTool,
            retainedOutput: () => ({ text: "", truncated: false }),
            agent: vi.fn(async () => {
                agentCalls += 1;
                if (agentCalls === 1) {
                    fusedAgentEntered();
                    await fusedAgentGate;
                }
                return { cwd };
            }),
        } as never;

        let mutateCalls = 0;
        const wrapped = withThenRun(fakeMutationTool(cwd, {
            execute: vi.fn(async (args: { path: string }) => {
                mutateCalls += 1;
                const tag = mutateCalls === 1 ? "first" : "second";
                order.push(`mutate-start:${tag}`);
                writeFileSync(join(cwd, args.path), `content-${tag}`);
                await new Promise((r) => setTimeout(r, 15));
                order.push(`mutate-end:${tag}`);
                return { output: [{ type: "text", text: `mutated ${tag}` }], isError: false } as never;
            }) as never,
        }));

        // 1. 启动带 then_run 的融合调用，停在 api.agent()（此时 queueTails 仍为空）
        const fusedPromise = wrapped.execute(
            { path: "shared.ts", then_run: { command: "echo ok" } } as never,
            api,
            {} as never,
        );
        await fusedAgentEnteredP;

        // 2. 此时启动无 then_run 调用：因 activeFusedCount > 0，不得命中快路径跳过 api.agent / 队列
        const plainPromise = wrapped.execute(
            { path: "shared.ts" } as never,
            api,
            {} as never,
        );

        releaseFusedAgent();
        const [fusedRes, plainRes] = await Promise.all([fusedPromise, plainPromise]);

        // 两者均走 api.agent 并经文件队列严格串行，无交错且 then_run 正常成功
        expect(agentCalls).toBe(2);
        expect(outputText(fusedRes)).toContain(THEN_RUN_SUCCEEDED);
        expect(outputText(plainRes)).toContain("mutated");
        // 不允许两个 mutate 区间重叠
        const s1 = order.indexOf("mutate-start:first");
        const e1 = order.indexOf("mutate-end:first");
        const s2 = order.indexOf("mutate-start:second");
        const e2 = order.indexOf("mutate-end:second");
        expect(e1).toBeLessThan(s2);
        expect(s1).toBeLessThan(e1);
        expect(s2).toBeLessThan(e2);
    });

    it("并发竞态 B：快路径无 then_run 先发且在飞时，后抵达的融合调用必须等待其排空后再突变", async () => {
        const cwd = mkdtempSync(join(tmpdir(), "action-fusion-race-b-"));
        const order: string[] = [];
        let plainStarted!: () => void;
        let releasePlain!: () => void;
        const plainStartedP = new Promise<void>((r) => { plainStarted = r; });
        const plainGate = new Promise<void>((r) => { releasePlain = r; });

        const agentSpy = vi.fn(async () => ({ cwd }));
        const executeTool = vi.fn(async () => {
            order.push("fused-bash");
            return okShell;
        });
        const api = {
            executeTool,
            retainedOutput: () => ({ text: "", truncated: false }),
            agent: agentSpy,
        } as never;

        let callNum = 0;
        const wrapped = withThenRun(fakeMutationTool(cwd, {
            execute: vi.fn(async (args: { path: string }) => {
                const n = ++callNum;
                if (n === 1) {
                    order.push("plain-start");
                    plainStarted();
                    await plainGate;
                    writeFileSync(join(cwd, args.path), "plain-v1");
                    order.push("plain-end");
                    return { output: [{ type: "text", text: "plain done" }], isError: false } as never;
                }
                order.push("fused-mutate-start");
                writeFileSync(join(cwd, args.path), "fused-v2");
                order.push("fused-mutate-end");
                return { output: [{ type: "text", text: "fused done" }], isError: false } as never;
            }) as never,
        }));

        // 1. 先发无 then_run 调用，命中快路径（不调 api.agent）并挂起在 base.execute
        const plainPromise = wrapped.execute({ path: "shared.ts" } as never, api, {} as never);
        await plainStartedP;
        expect(agentSpy).not.toHaveBeenCalled();

        // 2. 在 plain 仍在飞时发起带 then_run 的融合调用
        const fusedPromise = wrapped.execute(
            { path: "shared.ts", then_run: { command: "echo ok" } } as never,
            api,
            {} as never,
        );
        // 让出事件循环确认 fused 确实在等待 inFlightPlainExecs 排空，未抢跑
        await new Promise((r) => setTimeout(r, 20));
        expect(order).toEqual(["plain-start"]);

        // 3. 放行 plain 后，fused 按序执行突变与 then_run
        releasePlain();
        const [plainRes, fusedRes] = await Promise.all([plainPromise, fusedPromise]);
        expect(outputText(plainRes)).toBe("plain done");
        expect(outputText(fusedRes)).toContain(THEN_RUN_SUCCEEDED);
        expect(order).toEqual(["plain-start", "plain-end", "fused-mutate-start", "fused-mutate-end", "fused-bash"]);
    });
});

describe("干扰守卫 assertUnchangedBeforeCommand", () => {
    it("文件未变：通过", async () => {
        const dir = mkdtempSync(join(tmpdir(), "action-fusion-guard-"));
        const file = join(dir, "a.txt");
        writeFileSync(file, "v1");
        await expect(assertUnchangedBeforeCommand(file)).resolves.toBeUndefined();
    });

    it("yield 窗口内被并发修改：抛 SKIPPED", async () => {
        const dir = mkdtempSync(join(tmpdir(), "action-fusion-guard-"));
        const file = join(dir, "a.txt");
        writeFileSync(file, "v1");

        await expect(
            assertUnchangedBeforeCommand(file, async () => {
                writeFileSync(file, "v2");
            }),
        ).rejects.toThrow(THEN_RUN_SKIPPED);
    });
});

describe("withFusedFileQueue", () => {
    it("同一路径串行：后者必须等前者完成", async () => {
        const dir = mkdtempSync(join(tmpdir(), "action-fusion-queue-"));
        const file = join(dir, "a.txt");
        writeFileSync(file, "v1");

        // 确定性保证 a 先占锁：a 入槽后放行 deferred，再启动 b
        // （否则抢锁序取决于 realpath 线程池完成序，测试会 flaky——终审发现）
        let releaseA!: () => void;
        const aStarted = new Promise<void>((resolve) => {
            releaseA = resolve;
        });

        const order: string[] = [];
        const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

        const first = withFusedFileQueue(file, async () => {
            order.push("a-start");
            releaseA();
            await sleep(30);
            order.push("a-end");
        });
        await aStarted;
        const second = withFusedFileQueue(file, async () => {
            order.push("b-start");
            order.push("b-end");
        });
        await Promise.all([first, second]);

        expect(order).toEqual(["a-start", "a-end", "b-start", "b-end"]);
    });

    it("不同路径并行：互不等待", async () => {
        const dir = mkdtempSync(join(tmpdir(), "action-fusion-queue-"));
        const fileA = join(dir, "a.txt");
        const fileB = join(dir, "b.txt");
        writeFileSync(fileA, "a");
        writeFileSync(fileB, "b");

        const order: string[] = [];
        const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

        const first = withFusedFileQueue(fileA, async () => {
            order.push("a-start");
            await sleep(30);
            order.push("a-end");
        });
        const second = withFusedFileQueue(fileB, async () => {
            order.push("b-start");
        });
        await Promise.all([first, second]);

        // b 在 a 完成前就开始了 → 并行
        expect(order.indexOf("b-start")).toBeLessThan(order.indexOf("a-end"));
    });
});

describe("resolveToolPath", () => {
    it("相对路径按 cwd 解析", () => {
        // POSIX: /repo；Windows: 盘符根（如 D:\repo）——输入与期望同源计算，跨平台不假设分隔符
        const cwd = resolve("/repo");
        expect(resolveToolPath(cwd, "src/a.ts")).toBe(resolve(cwd, "src/a.ts"));
    });

    it("绝对路径原样", () => {
        const absolute = resolve("/etc/hosts");
        expect(resolveToolPath(resolve("/repo"), absolute)).toBe(absolute);
    });

    it("~ 前缀展开", () => {
        expect(resolveToolPath(resolve("/repo"), "~/notes.txt")).toBe(join(homedir(), "notes.txt"));
    });
});
