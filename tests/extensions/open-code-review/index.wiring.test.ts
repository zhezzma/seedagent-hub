/**
 * open-code-review 契约接线测试（pi-durable 官方形态，T11-B 复活）。
 *
 * 钉住的布线（runner/ModelBridge 均文件级 mock，行为面另见 index.test.ts）：
 * - `export const extension` 官方五字段形态：name + tools（code_review 单工具）；
 * - 模型/思考档位自 api.agent（model ref → ModelBridge 解析）；配置 reviewModel
 *   时优先于会话 model ref；
 * - 凭据解析直接经 modelBridge.models.getAuth；
 * - cwd = params.path（必填，不再回退 api.env.cwd）。
 * 技能接线：skills/ 子目录由 ResourceLayer 扩展技能层静态发现（旧 appendSkillPaths
 * 的 durable 对位），不再有 setup 期接线面。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { activate, extension, createCodeReviewTool } from "@/extensions/open-code-review/index.js";
import { createMockExtensionContext } from "../../helpers/mock-ctx.js";

const bridgeState = vi.hoisted(() => ({
    getModel: vi.fn(() => ({ api: "openai-completions", provider: "p", id: "m" })),
    getAuth: vi.fn(async () => ({ auth: { apiKey: "sk", baseUrl: "https://api.example.com" } })),
}));
const runnerState = vi.hoisted(() => ({
    runOcr: vi.fn(async () => ({
        status: "success" as const,
        sessionId: "s-wiring",
        summary: undefined,
        findings: [],
        warnings: [],
    })),
    resolveOcrLauncher: vi.fn(() => ({ command: "node", args: ["/fake/ocr.js"] })),
}));

vi.mock("@/extensions/open-code-review/runner.js", async (importOriginal) => {
    const original = await importOriginal<typeof import("@/extensions/open-code-review/runner.js")>();
    return { ...original, runOcr: runnerState.runOcr, resolveOcrLauncher: runnerState.resolveOcrLauncher };
});

// 模块级闭包供动态 mock（默认空 = 未配置，跟随会话模型）
let extensionSettings: Record<string, unknown> | undefined;

/** 官方 ToolExecutionApi 桩（模型/思考档位的解析面；工具不再消费 api.env.cwd，仅保留真实形状）。 */
function makeApi(overrides: Partial<{ thinkingLevel: string; model?: { provider: string; modelId: string } | null }> = {}) {
    return {
        conversationId: 1,
        env: { cwd: "/workspace/project-a" },
        output: vi.fn(),
        details: vi.fn(async () => {}),
        agent: vi.fn(async () => ({
            model: overrides.model === undefined ? { provider: "p", modelId: "m" } : overrides.model,
            thinkingLevel: overrides.thinkingLevel ?? "high",
        })),
    } as never;
}

describe("open-code-review 契约接线（pi-durable 官方形态）", () => {
    beforeEach(() => {
        extensionSettings = undefined;
        activate(createMockExtensionContext({
            id: "open-code-review",
            overrides: {
                config: {
                    get: () => extensionSettings,
                    update: (updater: (cur: Record<string, unknown>) => Record<string, unknown>) => {
                        extensionSettings = updater(extensionSettings ?? {});
                        return extensionSettings;
                    },
                },
                models: {
                    getModel: bridgeState.getModel,
                    getAuth: bridgeState.getAuth,
                    listAuthorizedCatalog: async () => [],
                    listCatalog: async () => [],
                },
            },
        }));
    });

    it("extension 官方形态：name + tools（code_review 单工具 defineTool 直出）", () => {
        expect(extension.name).toBe("open-code-review");
        expect(extension.tools).toHaveLength(1);
        const tool = extension.tools![0] as unknown as { name: string; execute: unknown };
        expect(tool.name).toBe("code_review");
        expect(typeof tool.execute).toBe("function");
        // 五字段外零自造
        const keys = Object.keys(extension).sort();
        expect(keys).toEqual(["hooks", "name", "sections", "tasks", "tools"].filter((k) => k in extension));
    });

    it("模型自 api.agent → ModelBridge 解析；凭据经 getAuth；effort 跟随思考档位；cwd = params.path", async () => {
        bridgeState.getModel.mockClear();
        bridgeState.getAuth.mockClear();
        runnerState.runOcr.mockClear();

        const api = makeApi({ thinkingLevel: "high" });
        await createCodeReviewTool().execute({ mode: "review", path: "/workspace/project-a" } as never, api, {} as never);

        // 模型解析链：api.agent 的 model ref → ModelBridge.models.getModel
        expect(bridgeState.getModel).toHaveBeenCalledWith("p", "m");
        // 凭据：ModelBridge.models.getAuth(会话模型) → resolveOcrAuth → OCR_LLM_TOKEN 通道
        expect(bridgeState.getAuth).toHaveBeenCalledWith(expect.objectContaining({ id: "m", provider: "p" }));
        expect(runnerState.runOcr).toHaveBeenCalled();
        expect(runnerState.runOcr.mock.calls[0][0]).toMatchObject({
            model: "m",
            mode: "review",
            effort: "high",
            cwd: "/workspace/project-a",
            auth: { llmToken: "sk", llmUrl: "https://api.example.com", useAnthropic: false },
        });
    });

    it("会话无模型（api.agent 无 model ref）→ isError 提示，不触达 runner", async () => {
        runnerState.runOcr.mockClear();
        const result = await createCodeReviewTool().execute(
            { mode: "review" } as never,
            makeApi({ model: null }),
            {} as never,
        ) as { isError?: boolean; content: Array<{ text: string }> };
        expect(result.isError).toBe(true);
        expect(result.output[0].text).toContain("没有可用模型");
        expect(runnerState.runOcr).not.toHaveBeenCalled();
    });

    it("配置 reviewModel → 优先于会话模型（模型/凭据均按配置模型解析）", async () => {
        extensionSettings = { reviewModel: "openai/gpt-4o" };
        // 本用例内让 getModel 按入参回显 provider/id（默认 mock 固定回 p/m），验证拆串链路
        const defaultImpl = bridgeState.getModel.getMockImplementation()!;
        bridgeState.getModel.mockImplementation(
            (provider: string, id: string) => ({ api: "openai-completions", provider, id }),
        );
        bridgeState.getModel.mockClear();
        bridgeState.getAuth.mockClear();
        runnerState.runOcr.mockClear();
        try {
            const api = makeApi({ model: { provider: "p", modelId: "m" } });
            await createCodeReviewTool().execute({ mode: "review", path: "/workspace/project-a" } as never, api, {} as never);

            // 按配置拆串解析，不读会话 model ref
            expect(bridgeState.getModel).toHaveBeenCalledWith("openai", "gpt-4o");
            expect(bridgeState.getModel).not.toHaveBeenCalledWith("p", "m");
            expect(bridgeState.getAuth).toHaveBeenCalledWith(expect.objectContaining({ id: "gpt-4o", provider: "openai" }));
            expect(runnerState.runOcr.mock.calls[0][0]).toMatchObject({ model: "gpt-4o", mode: "review" });
        } finally {
            bridgeState.getModel.mockImplementation(defaultImpl);
        }
    });

    it("配置 reviewModel 但不在注册表 → isError 显式报错，不静默回退会话模型", async () => {
        extensionSettings = { reviewModel: "ghost/no-such" };
        runnerState.runOcr.mockClear();
        const defaultImpl = bridgeState.getModel.getMockImplementation()!;
        bridgeState.getModel.mockImplementation(() => undefined);
        try {
            const result = await createCodeReviewTool().execute(
                { mode: "review" } as never,
                makeApi(),
                {} as never,
            ) as { isError?: boolean; content: Array<{ text: string }> };
            expect(result.isError).toBe(true);
            expect(result.output[0].text).toContain("ghost/no-such");
            expect(result.output[0].text).toContain("不在模型注册表");
            expect(runnerState.runOcr).not.toHaveBeenCalled();
        } finally {
            bridgeState.getModel.mockImplementation(defaultImpl);
        }
    });
});
