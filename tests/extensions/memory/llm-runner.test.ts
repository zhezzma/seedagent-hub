/**
 * llm-runner.test.ts — pi-ai 记忆模型解析优先级、directCall 路径与 L2/L3 沙箱工具循环测试。
 */
import { initMemoryTestContext } from "./setup-ctx.js";
initMemoryTestContext();
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
    createSeedMemoryRunnerFactory,
    resolveTargetMemoryModel,
    type ResolvedModel,
} from "@/extensions/memory/llm-runner.js";
import type { TdaiStorageAdapter } from "@/extensions/memory/tdai-types.js";

function makeResolvedModel(provider: string, id: string, completeSimple?: ReturnType<typeof vi.fn>): ResolvedModel {
    return {
        type: "chat",
        model: { provider, id, api: "openai-completions", reasoning: false } as never,
        models: {
            completeSimple: completeSimple ?? vi.fn(),
        } as never,
    };
}

function makeMemoryStorage(): { storage: TdaiStorageAdapter; files: Map<string, string> } {
    const files = new Map<string, string>();
    const storage: TdaiStorageAdapter = {
        type: "local",
        async readFile(key) {
            return files.has(key) ? files.get(key)! : null;
        },
        async writeFile(key, content) {
            files.set(key, typeof content === "string" ? content : content.toString("utf8"));
        },
        async appendFile(key, content) {
            const prev = files.get(key) ?? "";
            files.set(key, prev + (typeof content === "string" ? content : content.toString("utf8")));
        },
        async exists(key) {
            return files.has(key);
        },
        async unlink(key) {
            files.delete(key);
        },
        async readdir() {
            return [];
        },
        async readdirNames() {
            return [];
        },
    };
    return { storage, files };
}

describe("memory llm-runner", () => {
    it("模型解析优先级：显式配置 memoryModel > 当前会话模型 > runnerModelRef > 系统默认", async () => {
        const resolveModelImpl = vi.fn(async (opts: { provider?: string; model?: string }) => {
            if (opts.provider && opts.model) return makeResolvedModel(opts.provider, opts.model);
            return makeResolvedModel("default-provider", "default-model");
        });

        // 1. 有显式配置 → 优先显式配置，忽略 session 模型与 runnerModelRef
        const r1 = await resolveTargetMemoryModel(
            {
                getSessionModel: () => ({ provider: "anthropic", modelId: "claude-sonnet-4" }),
                getConfiguredMemoryModel: () => "openai/gpt-4o-mini",
                resolveModelImpl,
            },
            "deepseek/deepseek-chat",
        );
        expect((r1.model as { provider: string; id: string })).toMatchObject({ provider: "openai", id: "gpt-4o-mini" });

        // 2. 无显式配置（勾选跟随 session 模型）→ 当前会话模型优先于上游 runnerModelRef
        const r2 = await resolveTargetMemoryModel(
            {
                getSessionModel: () => ({ provider: "anthropic", modelId: "claude-sonnet-4" }),
                getConfiguredMemoryModel: () => "",
                resolveModelImpl,
            },
            "deepseek/deepseek-chat",
        );
        expect((r2.model as { provider: string; id: string })).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4" });

        // 3. 无显式配置且无 session 模型，有 runnerModelRef → 使用 runnerModelRef
        const r3 = await resolveTargetMemoryModel(
            {
                getSessionModel: () => undefined,
                getConfiguredMemoryModel: () => "",
                resolveModelImpl,
            },
            "deepseek/deepseek-chat",
        );
        expect((r3.model as { provider: string; id: string })).toMatchObject({ provider: "deepseek", id: "deepseek-chat" });

        // 4. 均无 → 回退系统默认
        const r4 = await resolveTargetMemoryModel({
            getSessionModel: () => undefined,
            getConfiguredMemoryModel: () => "",
            resolveModelImpl,
        });
        expect((r4.model as { provider: string; id: string })).toMatchObject({ provider: "default-provider", id: "default-model" });
    });

    it("显式配置模型不可用或非 chat 类型时显式报错，不静默偷换模型", async () => {
        await expect(
            resolveTargetMemoryModel({
                getSessionModel: () => ({ provider: "anthropic", modelId: "claude-sonnet-4" }),
                getConfiguredMemoryModel: () => "missing/model-x",
                resolveModelImpl: vi.fn(async () => null),
            }),
        ).rejects.toThrow("missing/model-x");

        await expect(
            resolveTargetMemoryModel({
                getSessionModel: () => undefined,
                getConfiguredMemoryModel: () => "google/imagen",
                resolveModelImpl: vi.fn(async () => ({ type: "image", model: {} as never, models: {} as never })),
            }),
        ).rejects.toThrow("不是对话模型");
    });

    it("enableTools=false（L1 提取/去重）：走 directCall 返回清洗后文本", async () => {
        const directCallImpl = vi.fn(async () => ({ text: '  [{"content":"偏好中文"}]  ' }));
        const resolved = makeResolvedModel("openai", "gpt-4o-mini");
        const factory = createSeedMemoryRunnerFactory({
            getSessionModel: () => ({ provider: "openai", modelId: "gpt-4o-mini" }),
            getConfiguredMemoryModel: () => "",
            resolveModelImpl: vi.fn(async () => resolved),
            directCallImpl,
        });

        const runner = factory.createRunner({ enableTools: false });
        const output = await runner.run({
            taskId: "l1-extract",
            systemPrompt: "extract facts",
            prompt: "user: I prefer Chinese",
            timeoutMs: 15_000,
        });

        expect(output).toBe('[{"content":"偏好中文"}]');
        expect(directCallImpl).toHaveBeenCalledTimes(1);
        expect(directCallImpl).toHaveBeenCalledWith(
            resolved,
            expect.objectContaining({
                systemPrompt: "extract facts",
                prompt: "user: I prefer Chinese",
                timeoutMs: 15_000,
            }),
        );
    });

    it("enableTools=true（L2/L3 场景与画像）：执行 read/write/edit 沙箱工具循环并阻止路径穿越", async () => {
        const { storage, files } = makeMemoryStorage();
        files.set("scene_blocks/existing.md", "# Existing\nOld line");

        let step = 0;
        const completeSimple = vi.fn(async (_model: unknown, ctx: { messages: unknown[] }) => {
            step += 1;
            if (step === 1) {
                // 第一轮：读文件 + 写新文件 + 尝试越界读取
                return {
                    role: "assistant",
                    stopReason: "toolUse",
                    content: [
                        { type: "toolCall", id: "tc-1", name: "read", arguments: { path: "existing.md" } },
                        { type: "toolCall", id: "tc-2", name: "write", arguments: { path: "new_scene.md", content: "# New\nInitial" } },
                        { type: "toolCall", id: "tc-3", name: "read", arguments: { path: "../../etc/passwd" } },
                    ],
                } as unknown as AssistantMessage;
            }
            if (step === 2) {
                // 校验上一轮工具结果已作为 toolResult 回传（含越界错误）
                const toolResults = (ctx.messages as Array<{ role: string; toolCallId?: string; isError?: boolean; content?: Array<{ text: string }> }>)
                    .filter((m) => m.role === "toolResult");
                expect(toolResults).toHaveLength(3);
                expect(toolResults[0]!.content?.[0]?.text).toContain("Old line");
                expect(toolResults[2]!.isError).toBe(true);
                expect(toolResults[2]!.content?.[0]?.text).toContain("escapes sandbox boundary");

                // 第二轮：edit 刚写的文件
                return {
                    role: "assistant",
                    stopReason: "toolUse",
                    content: [
                        {
                            type: "toolCall",
                            id: "tc-4",
                            name: "edit",
                            arguments: {
                                path: "new_scene.md",
                                edits: [{ oldText: "Initial", newText: "Price $100 ($& / $$)" }],
                            },
                        },
                    ],
                } as unknown as AssistantMessage;
            }
            return {
                role: "assistant",
                stopReason: "stop",
                content: [{ type: "text", text: "Scene updated successfully." }],
            } as unknown as AssistantMessage;
        });

        const resolved = makeResolvedModel("anthropic", "claude-sonnet-4", completeSimple);
        const factory = createSeedMemoryRunnerFactory({
            getSessionModel: () => ({ provider: "anthropic", modelId: "claude-sonnet-4" }),
            getConfiguredMemoryModel: () => "",
            resolveModelImpl: vi.fn(async () => resolved),
        });

        const runner = factory.createRunner({ enableTools: true });
        const result = await runner.run({
            taskId: "l2-scene",
            systemPrompt: "organize scenes",
            prompt: "update scene blocks",
            storage,
            storagePrefix: "scene_blocks/",
        });

        expect(result).toBe("Scene updated successfully.");
        expect(completeSimple).toHaveBeenCalledTimes(3);
        expect(files.get("scene_blocks/new_scene.md")).toBe("# New\nPrice $100 ($& / $$)");
    });

    it("storagePrefix 未带尾斜杠时自动补齐，文件名不与前缀粘连", async () => {
        const { storage, files } = makeMemoryStorage();
        const completeSimple = vi.fn()
            .mockResolvedValueOnce({
                role: "assistant",
                stopReason: "toolUse",
                content: [
                    { type: "toolCall", id: "p1", name: "write", arguments: { path: "work.md", content: "ok" } },
                ],
            } as unknown as AssistantMessage)
            .mockResolvedValue({
                role: "assistant",
                stopReason: "stop",
                content: [{ type: "text", text: "done" }],
            } as unknown as AssistantMessage);

        const resolved = makeResolvedModel("openai", "gpt-4o", completeSimple);
        const factory = createSeedMemoryRunnerFactory({
            getSessionModel: () => ({ provider: "openai", modelId: "gpt-4o" }),
            getConfiguredMemoryModel: () => "",
            resolveModelImpl: vi.fn(async () => resolved),
        });

        const runner = factory.createRunner({ enableTools: true });
        await runner.run({
            taskId: "l2-prefix",
            prompt: "write scene",
            storage,
            // 上游若传不带尾斜杠的目录前缀，必须拼成 scene_blocks/work.md 而非 scene_blockswork.md
            storagePrefix: "scene_blocks",
        });
        expect(files.has("scene_blocks/work.md")).toBe(true);
    });

    it("enableTools=true 无 storage 时兜底 workspaceDir 本地沙箱写入", async () => {
        const wsDir = mkdtempSync(join(tmpdir(), "memory-llm-ws-"));
        try {
            let step = 0;
            const completeSimple = vi.fn(async () => {
                step += 1;
                if (step === 1) {
                    return {
                        role: "assistant",
                        stopReason: "toolUse",
                        content: [
                            { type: "toolCall", id: "w1", name: "write", arguments: { path: "persona.md", content: "# Persona\nTest" } },
                        ],
                    } as unknown as AssistantMessage;
                }
                return {
                    role: "assistant",
                    stopReason: "stop",
                    content: [{ type: "text", text: "done" }],
                } as unknown as AssistantMessage;
            });

            const resolved = makeResolvedModel("openai", "gpt-4o", completeSimple);
            const factory = createSeedMemoryRunnerFactory({
                getSessionModel: () => ({ provider: "openai", modelId: "gpt-4o" }),
                getConfiguredMemoryModel: () => "",
                resolveModelImpl: vi.fn(async () => resolved),
            });

            const runner = factory.createRunner({ enableTools: true });
            const out = await runner.run({
                taskId: "l3-persona",
                prompt: "write persona",
                workspaceDir: wsDir,
            });
            expect(out).toBe("done");
            expect(readFileSync(join(wsDir, "persona.md"), "utf8")).toBe("# Persona\nTest");
        } finally {
            rmSync(wsDir, { recursive: true, force: true });
        }
    });

    it("enableTools=true：多步工具循环共享总 deadline，每步硬超时按剩余时间收紧", async () => {
        const { storage } = makeMemoryStorage();
        let step = 0;
        const completeSimple = vi.fn(async () => {
            step += 1;
            if (step === 1) {
                // 第一步耗时 55ms 返回 toolCall
                await new Promise((r) => setTimeout(r, 55));
                return {
                    role: "assistant",
                    stopReason: "toolUse",
                    content: [
                        { type: "toolCall", id: "t1", name: "write", arguments: { path: "a.md", content: "x" } },
                    ],
                } as unknown as AssistantMessage;
            }
            // 第二步模拟底层静默挂死（忽略 AbortSignal）
            return new Promise<AssistantMessage>(() => {});
        });

        const resolved = makeResolvedModel("openai", "gpt-4o", completeSimple);
        const factory = createSeedMemoryRunnerFactory({
            getSessionModel: () => ({ provider: "openai", modelId: "gpt-4o" }),
            getConfiguredMemoryModel: () => "",
            resolveModelImpl: vi.fn(async () => resolved),
        });

        const runner = factory.createRunner({ enableTools: true });
        const started = Date.now();
        await expect(
            runner.run({
                taskId: "l2-deadline",
                prompt: "hang on step 2",
                storage,
                timeoutMs: 80,
            }),
        ).rejects.toThrow("硬超时");
        // 若未扣减第一步消耗的 55ms，总耗时将 >= 135ms；共享总 deadline 应在 ~80ms 左右即落定
        expect(Date.now() - started).toBeLessThan(125);
    });
});
