// tests/extensions/open-code-review/index.test.ts
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configureOcrConfig } from "@/extensions/open-code-review/config.js";
import {
    createCodeReviewTool,
    effortFromThinkingLevel,
    type CodeReviewToolDeps,
} from "@/extensions/open-code-review/index.js";
import type { SpawnImpl } from "@/extensions/open-code-review/runner.js";

let extensionConfig: Record<string, unknown> | undefined;

beforeEach(() => {
    configureOcrConfig({
        get: () => extensionConfig,
        update: (updater) => {
            extensionConfig = updater(extensionConfig ?? {});
            return extensionConfig;
        },
    } as never);
});

// 计划代码块里的 require 写法在 ESM 下不可用：EventEmitter 改为顶部导入，
// fake spawn 抽成文件内 helper（同 runner.test.ts 的 fakeSpawn 形态，多包一层 options.cwd/env 捕获回调），语义不变。
function fakeSpawn(
    script: (child: ChildProcess) => void,
    onSpawn?: (options: { cwd: string; env: Record<string, string> }) => void,
): SpawnImpl {
    return ((_command: string, _args: readonly string[], options: { cwd: string; env: Record<string, string> }) => {
        onSpawn?.(options);
        const child = new EventEmitter() as ChildProcess;
        (child as unknown as { stdout: EventEmitter }).stdout = new EventEmitter();
        (child as unknown as { stderr: EventEmitter }).stderr = new EventEmitter();
        (child as unknown as { kill: () => boolean }).kill = () => {
            child.emit("close", null, "SIGKILL");
            return true;
        };
        queueMicrotask(() => script(child));
        return child;
    }) as unknown as SpawnImpl;
}

const AUTH_OK = async () => ({ auth: { apiKey: "sk", baseUrl: "https://api.example.com" } });

// duck-typed 会话模型（resolveModel 的最小形态）
const SESSION_MODEL = { api: "openai-completions", provider: "p", id: "m" };

const LAUNCHER = { command: "node", args: ["/fake/ocr.js"] };

/** deps 注入缝（T11-B 官方形态：模型/凭据/思考档位缺省自 api.agent + ModelBridge，测试全部注入覆盖）。 */
function makeDeps(overrides: Partial<CodeReviewToolDeps> = {}): CodeReviewToolDeps {
    return {
        resolveModel: async () => SESSION_MODEL as never,
        resolveAuth: AUTH_OK as never,
        ...overrides,
    };
}

/** 官方 ToolExecutionApi 桩（工具不再消费 api.env.cwd，仅保留真实形状）；流式进度经 api.output / api.details 捕获。 */
function makeApi(overrides: Partial<{ thinkingLevel: string }> = {}) {
    const outputs: string[] = [];
    const detailsList: Array<Record<string, unknown>> = [];
    const api = {
        conversationId: 1,
        env: { cwd: "/session-cwd" },
        output: vi.fn((chunk: string) => { outputs.push(chunk); }),
        details: vi.fn(async (value: Record<string, unknown>) => { detailsList.push(value); }),
        agent: vi.fn(async () => ({
            model: { provider: "p", modelId: "m" },
            thinkingLevel: overrides.thinkingLevel ?? "off",
        })),
    };
    return { api: api as never, outputs, detailsList };
}

function runTool(
    tool: ReturnType<typeof createCodeReviewTool>,
    params: { mode: string; path: string; scanPath?: string },
    api?: unknown,
) {
    const stub = api ?? makeApi().api;
    return tool.execute(params as never, stub, {} as never);
}

describe("effortFromThinkingLevel", () => {
    it("会话思考程度 → ocr 审查力度三档映射", () => {
        expect(effortFromThinkingLevel("minimal")).toBe("low");
        expect(effortFromThinkingLevel("low")).toBe("low");
        expect(effortFromThinkingLevel("medium")).toBe("medium");
        expect(effortFromThinkingLevel("high")).toBe("high");
        expect(effortFromThinkingLevel("xhigh")).toBe("high");
        expect(effortFromThinkingLevel("max")).toBe("high");
    });

    it("off/undefined → 不传 effort（用 ocr 默认 medium）", () => {
        expect(effortFromThinkingLevel(undefined)).toBeUndefined();
    });
});

describe("effort 自动跟随会话思考程度（execute 透传）", () => {
    it("resolveThinkingLevel=high → ocr argv 带 --effort high", async () => {
        const capturedArgs: string[] = [];
        const spawnImpl = fakeSpawn(
            (child) => {
                (child as unknown as { stdout: EventEmitter }).stdout.emit(
                    "data",
                    Buffer.from(JSON.stringify({ status: "success", comments: [] })),
                );
                child.emit("close", 0);
            },
            () => {},
        );
        const wrapped = ((_command: string, args: readonly string[], options: unknown) => {
            capturedArgs.push(...(args as string[]).slice(LAUNCHER.args.length));
            return (spawnImpl as (c: string, a: readonly string[], o: unknown) => ChildProcess)(_command, args, options);
        }) as unknown as SpawnImpl;

        const tool = createCodeReviewTool(makeDeps({ launcher: LAUNCHER, spawnImpl: wrapped, resolveThinkingLevel: async () => "high" }));
        await runTool(tool, { mode: "review", path: "/repo" }, makeApi().api);
        // 并发数默认 2（loadConfig 兑底），恒透传
        expect(capturedArgs).toEqual(["review", "--format", "json", "--audience", "human", "--effort", "high", "--concurrency", "2"]);
    });

    it("无 resolveThinkingLevel（api.agent.thinkingLevel=off）→ argv 不带 effort", async () => {
        const capturedArgs: string[] = [];
        const spawnImpl = fakeSpawn(
            (child) => {
                (child as unknown as { stdout: EventEmitter }).stdout.emit(
                    "data",
                    Buffer.from(JSON.stringify({ status: "success", comments: [] })),
                );
                child.emit("close", 0);
            },
            () => {},
        );
        const wrapped = ((_command: string, args: readonly string[], options: unknown) => {
            capturedArgs.push(...(args as string[]).slice(LAUNCHER.args.length));
            return (spawnImpl as (c: string, a: readonly string[], o: unknown) => ChildProcess)(_command, args, options);
        }) as unknown as SpawnImpl;

        const tool = createCodeReviewTool(makeDeps({ launcher: LAUNCHER, spawnImpl: wrapped }));
        await runTool(tool, { mode: "review", path: "/repo" }, makeApi({ thinkingLevel: "off" }).api);
        expect(capturedArgs).toEqual(["review", "--format", "json", "--audience", "human", "--concurrency", "2"]);
    });
});

describe("code_review tool", () => {
    // 注入配置的用例靠这里兑底清理：中途断言失败也不泄漏到后续精确 argv 断言
    afterEach(() => {
        extensionConfig = undefined;
    });

    it("设置面板调优参数透传 ocr argv（scan/review 专属项按 mode 分组）", async () => {
        extensionConfig = {
            concurrency: 4,
            maxGitProcs: 8,
            maxTokens: 12000,
            maxTokensBudget: 500000,
            maxTools: 80,
            budgetMinutes: 10,
            exclude: "**/dist/**",
            ruleFile: "/rules/team.json",
            noFilter: true,
            batch: "by-language",
            noPlan: true,
            noDedup: true,
            noSummary: true,
        };
        const capturedArgs: string[] = [];
        const spawnImpl = fakeSpawn(
            (child) => {
                (child as unknown as { stdout: EventEmitter }).stdout.emit(
                    "data",
                    Buffer.from(JSON.stringify({ status: "success", comments: [] })),
                );
                child.emit("close", 0);
            },
            () => {},
        );
        const wrapped = ((_command: string, args: readonly string[], options: unknown) => {
            capturedArgs.push(...(args as string[]).slice(LAUNCHER.args.length));
            return (spawnImpl as (c: string, a: readonly string[], o: unknown) => ChildProcess)(_command, args, options);
        }) as unknown as SpawnImpl;

        const tool = createCodeReviewTool(makeDeps({ launcher: LAUNCHER, spawnImpl: wrapped }));
        await runTool(tool, { mode: "scan", path: "/repo" }, makeApi().api);
        expect(capturedArgs).toEqual([
            "scan", "--format", "json", "--audience", "human",
            "--batch", "by-language", "--no-plan", "--no-dedup", "--no-summary",
            "--concurrency", "4", "--max-git-procs", "8", "--max-tokens", "12000",
            "--max-tokens-budget", "500000", "--max-tools", "80", "--timeout", "10",
            "--exclude", "**/dist/**", "--rule", "/rules/team.json",
        ]);

        // scan 模式：review 专属项不出现（scan CLI 无 --no-filter，误传会 unknown flag 报错）
        expect(capturedArgs).not.toContain("--no-filter");

        // review 模式：scan 专属项不出现，review 专属 --no-filter 出现
        capturedArgs.length = 0;
        await runTool(tool, { mode: "review", path: "/repo" }, makeApi().api);
        expect(capturedArgs).toContain("--no-filter");
        expect(capturedArgs).not.toContain("--batch");
        expect(capturedArgs).not.toContain("--no-plan");
    });

    it("注册元数据：名称/参数 schema 含 mode 与必填 path", () => {
        const tool = createCodeReviewTool(makeDeps());
        expect(tool.name).toBe("code_review");
        const schema = tool.parameters as unknown as { required?: string[] };
        expect(schema.required).toContain("mode");
        expect(schema.required).toContain("path");
    });

    it("会话无模型 → isError 结果（审查模型来自 resolveModel）", async () => {
        const tool = createCodeReviewTool(makeDeps({ launcher: LAUNCHER, resolveModel: async () => undefined }));
        const result = (await runTool(tool, { mode: "review", path: "/repo" })) as {
            isError: boolean;
            content: Array<{ text: string }>;
        };
        expect(result.isError).toBe(true);
        expect(result.output[0].text).toContain("没有可用模型");
    });

    it("launcher 缺失 → isError 结果，提示安装方式", async () => {
        const tool = createCodeReviewTool(makeDeps({
            // 注入解析必失败的 resolver：真实环境里包可能已安装（装包后 resolveOcrLauncher 会成功），
            // 缺失分支必须可确定性触发，不能依赖安装状态
            launcherResolver: () => undefined,
        }));
        const result = (await runTool(tool, { mode: "review", path: "/repo" })) as {
            isError: boolean;
            content: Array<{ text: string }>;
        };
        expect(result.isError).toBe(true);
        expect(result.output[0].text).toMatch(/OCR_BIN|open-code-review/);
    });

    it("模型凭据解析失败（OcrModelError）→ isError 结果", async () => {
        const tool = createCodeReviewTool(makeDeps({
            launcher: LAUNCHER,
            resolveAuth: async () => undefined,
        }));
        const result = (await runTool(tool, { mode: "review", path: "/repo" })) as {
            isError: boolean;
            content: Array<{ text: string }>;
        };
        expect(result.isError).toBe(true);
        expect(result.output[0].text).toContain("模型解析失败");
    });

    it("零配置（无配置文件）也能执行：模型/凭据来自会话，超时用默认值", async () => {
        let captured: { env: Record<string, string> } | undefined;
        const spawnImpl = fakeSpawn(
            (child) => {
                (child as unknown as { stdout: EventEmitter }).stdout.emit(
                    "data",
                    Buffer.from(JSON.stringify({ status: "success", comments: [] })),
                );
                child.emit("close", 0);
            },
            (options) => {
                captured = { env: options.env };
            },
        );

        const tool = createCodeReviewTool(makeDeps({ launcher: LAUNCHER, spawnImpl }));
        const result = (await runTool(tool, { mode: "review", path: "/repo" })) as { isError?: boolean };
        expect(result.isError).toBeUndefined();
        expect(captured?.env.OCR_LLM_TOKEN).toBe("sk");
        expect(captured?.env.OCR_LLM_MODEL).toBe("m");
    });

    it("正常执行：cwd 取 path 参数；结果含格式化发现与 details", async () => {
        let captured: { cwd: string; env: Record<string, string> } | undefined;
        const spawnImpl = fakeSpawn(
            (child) => {
                (child as unknown as { stdout: EventEmitter }).stdout.emit(
                    "data",
                    Buffer.from(
                        JSON.stringify({
                            status: "success",
                            session_id: "s1",
                            summary: { files_reviewed: 1, comments: 1, total_tokens: 10, elapsed: "1s" },
                            comments: [{ path: "a.ts", content: "问题", start_line: 1, end_line: 1, severity: "high" }],
                        }),
                    ),
                );
                child.emit("close", 0);
            },
            (options) => {
                captured = { cwd: options.cwd, env: options.env };
            },
        );

        const tool = createCodeReviewTool(makeDeps({ launcher: LAUNCHER, spawnImpl }));
        const result = (await runTool(tool, { mode: "review", path: "/target-repo" })) as {
            isError?: boolean;
            content: Array<{ text: string }>;
            details: { sessionId?: string; findings: number };
        };
        expect(captured?.cwd).toBe("/target-repo");
        expect(captured?.env.OCR_LLM_TOKEN).toBe("sk");
        expect(result.isError).toBeUndefined();
        expect(result.output[0].text).toContain("1 条发现");
        expect(result.details).toMatchObject({ sessionId: "s1", findings: 1 });
    });

    it("scan 模式：scanPath 透传为 --path；review 模式忽略 scanPath", async () => {
        const capturedArgs: string[] = [];
        const spawnImpl = fakeSpawn(
            (child) => {
                (child as unknown as { stdout: EventEmitter }).stdout.emit(
                    "data",
                    Buffer.from(JSON.stringify({ status: "success", comments: [] })),
                );
                child.emit("close", 0);
            },
            () => {},
        );
        // 包一层捕获最终 argv（含 launcher args 之后的 ocr 参数）
        const wrapped = ((_command: string, args: readonly string[], options: unknown) => {
            capturedArgs.push(...(args as string[]).slice(LAUNCHER.args.length));
            return (spawnImpl as (c: string, a: readonly string[], o: unknown) => ChildProcess)(_command, args, options);
        }) as unknown as SpawnImpl;

        const tool = createCodeReviewTool(makeDeps({ launcher: LAUNCHER, spawnImpl: wrapped }));

        await runTool(tool, { mode: "scan", path: "/repo", scanPath: "src,lib" });
        expect(capturedArgs).toEqual(["scan", "--format", "json", "--audience", "human", "--path", "src,lib", "--concurrency", "2"]);

        capturedArgs.length = 0;
        await runTool(tool, { mode: "review", path: "/repo", scanPath: "src,lib" });
        expect(capturedArgs).toEqual(["review", "--format", "json", "--audience", "human", "--concurrency", "2"]);
    });

    describe("实时进度透传（api.output / api.details）", () => {
        const runWithUpdates = async (stderrScript: (emit: (text: string) => void) => void) => {
            const spawnImpl = fakeSpawn((child) => {
                const stderr = (child as unknown as { stderr: EventEmitter }).stderr;
                stderrScript((text) => stderr.emit("data", Buffer.from(text)));
                (child as unknown as { stdout: EventEmitter }).stdout.emit(
                    "data",
                    Buffer.from(
                        JSON.stringify({
                            status: "success",
                            comments: [],
                            summary: { files_reviewed: 2, comments: 0, total_tokens: 10, elapsed: "3s" },
                            session_id: "s-1",
                        }),
                    ),
                );
                child.emit("close", 0);
            });
            const tool = createCodeReviewTool(makeDeps({ launcher: LAUNCHER, spawnImpl }));
            const stub = makeApi();
            const result = await tool.execute({ mode: "review", path: "/repo" } as never, stub.api, {} as never);
            return { outputs: stub.outputs, detailsList: stub.detailsList, result };
        };

        it("启动即推启动消息；stderr 进度行随进度推送，details 带滚动窗口", async () => {
            const { outputs, detailsList, result } = await runWithUpdates((emit) => {
                emit("[ocr] 2 file(s) changed, reviewing 2 in 1 group\n");
                emit("[ocr] estimated cost: $0.03\n");
            });

            // 第一条：启动消息（含 mode 与 cwd）
            expect(outputs.length).toBeGreaterThanOrEqual(1);
            expect(outputs[0]).toContain("正在启动 ocr");
            expect(outputs[0]).toContain("review");
            expect(detailsList[0]).toMatchObject({ cwd: "/repo", mode: "review", progressTail: [] });

            // 进度行推送：output 带本批最新一行，details.progressTail 是已见行窗口
            expect(outputs.some((t) => t.includes("2 file(s) changed"))).toBe(true);
            expect(outputs.some((t) => t.includes("estimated cost"))).toBe(true);
            const tails = detailsList.map((d) => (d.progressTail as string[]) ?? []);
            expect(tails.some((tail) => tail.includes("[ocr] estimated cost: $0.03"))).toBe(true);

            // 最终 toolResult 不受影响
            expect(result).toMatchObject({ details: { sessionId: "s-1", findings: 0 } });
        });

        it("progressTail 滚动窗口只保留最近 20 行", async () => {
            const { detailsList } = await runWithUpdates((emit) => {
                emit(Array.from({ length: 30 }, (_, i) => `[ocr] step ${i}\n`).join(""));
            });
            const last = detailsList[detailsList.length - 1];
            const tail = last.progressTail as string[];
            expect(tail).toHaveLength(20);
            expect(tail[0]).toBe("[ocr] step 10");
            expect(tail[19]).toBe("[ocr] step 29");
        });

        it("ocr 失败时进度仍透传，错误结果不受影响", async () => {
            const spawnImpl = fakeSpawn((child) => {
                (child as unknown as { stderr: EventEmitter }).stderr.emit(
                    "data",
                    Buffer.from("[ocr] Plan completed for group \"a.js\"\n"),
                );
                child.emit("close", 1);
            });
            const tool = createCodeReviewTool(makeDeps({ launcher: LAUNCHER, spawnImpl }));
            const stub = makeApi();
            const result = await tool.execute({ mode: "review", path: "/repo" } as never, stub.api, {} as never);
            expect((result as { isError?: boolean }).isError).toBe(true);
            const tails = stub.detailsList.map((d) => (d.progressTail as string[]) ?? []);
            expect(tails.some((tail) => tail.includes('[ocr] Plan completed for group "a.js"'))).toBe(true);
        });
    });
});
