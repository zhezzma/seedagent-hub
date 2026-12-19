/**
 * disabled 临时禁用 —— generate_image 工具面（index.ts 内联消费点）。
 *
 * 独立文件原因：需要部分 mock types.js（override getModels/findModelEntry/
 * pickRandomModel 数据缝），与 model-disabled.test.ts（真实 types 函数）互斥。
 * 工具描述在 createGenerateImageTool() 构造期读取 getModels → 验证禁用条目
 * 不进描述；execute 的三条错误分支（未知模型/可用列表过滤/全禁用两种文案）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { initImageGenTestContext } from "./setup-ctx.js";

const { state } = vi.hoisted(() => ({
    state: {
        models: [] as Array<Record<string, unknown>>,
        defaultModel: "" as string,
    },
}));

vi.mock("@/extensions/image-gen/generate-openai.js", () => ({ generateOpenai: vi.fn() }));
vi.mock("@/extensions/image-gen/generate-gemini-chat.js", () => ({ generateGeminiChat: vi.fn() }));
vi.mock("@/extensions/image-gen/generate-openai-chat.js", () => ({ generateOpenaiChat: vi.fn() }));
vi.mock("@/extensions/image-gen/types.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@/extensions/image-gen/types.js")>();
    // 复刻真实启用语义（disabled !== true 宽语义 + provider/model 复合 ID 解析），
    // 数据源统一指向 state.models——与生产内联过滤行为同构
    const enabled = () => state.models.filter((m) => m.disabled !== true);
    const byId = (id: string) => {
        const idx = id.indexOf("/");
        if (idx <= 0 || idx === id.length - 1) return undefined;
        return enabled().find(
            (m) => (m as { provider: string }).provider === id.slice(0, idx) && (m as { model: string }).model === id.slice(idx + 1),
        );
    };
    return {
        ...actual,
        getModels: () => state.models,
        findModelEntry: byId,
        pickRandomModel: () => {
            if (state.defaultModel) {
                const entry = byId(state.defaultModel);
                if (entry) return state.defaultModel;
                throw new Error(`配置的默认生图模型（${state.defaultModel}）不可用或已被禁用`);
            }
            const first = enabled()[0] as { provider: string; model: string } | undefined;
            return first ? `${first.provider}/${first.model}` : undefined;
        },
        buildModelDescription: () => "test",
        buildToolParams: actual.buildToolParams,
    };
});

import { createGenerateImageTool } from "@/extensions/image-gen/index.js";

/** 启用条目（openai 文生图） */
const ENABLED = { model: "on-model", provider: "relay-a", generateType: "openai", description: "启用中" };
/** 禁用条目（与启用条目同 provider，验证逐条过滤） */
const DISABLED = { model: "off-model", provider: "relay-a", generateType: "openai", description: "已禁用", disabled: true };

/** execute 最小 api 桩：错误路径在触碰 models 之前抛出（同 agent-end-fallback 的 api 形态） */
const API = {
    conversationId: 7,
    async snapshot(token: unknown) {
        if ((token as { definition?: { kind?: string } })?.definition?.kind === "seed.agentIdentity") {
            return { agentId: "img-agent" };
        }
        return undefined;
    },
    models: {
        getProvider: vi.fn(() => ({ id: "relay-a", baseUrl: "http://localhost" })),
        generateImages: vi.fn(),
    },
} as never;

const CTX = { abortSignal: new AbortController().signal } as never;

describe("generate_image 工具面 —— disabled 过滤（index.ts 内联消费点）", () => {
    beforeEach(() => {
        initImageGenTestContext({ config: {} });
    });

    it("工具描述列出启用条目，不列禁用条目", () => {
        state.models = [ENABLED, DISABLED];
        const tool = createGenerateImageTool();
        expect(tool.description).toContain("relay-a/on-model");
        expect(tool.description).not.toContain("relay-a/off-model");
    });

    it("显式指定禁用条目 → 未知模型报错，可用列表只含启用条目", async () => {
        state.models = [ENABLED, DISABLED];
        const tool = createGenerateImageTool();
        await expect(tool.execute({ prompt: "x", model: "relay-a/off-model" } as never, API, CTX)).rejects.toThrow(
            "未知的图片模型：relay-a/off-model",
        );
        await expect(tool.execute({ prompt: "x", model: "relay-a/off-model" } as never, API, CTX)).rejects.toThrow(
            "可用模型（provider/model）：relay-a/on-model",
        );
    });

    it("全部禁用 + 显式指定 → 未知模型并附带全部禁用提示", async () => {
        state.models = [DISABLED];
        const tool = createGenerateImageTool();
        await expect(tool.execute({ prompt: "x", model: "relay-a/off-model" } as never, API, CTX)).rejects.toThrow(
            "全部模型已被 disabled",
        );
    });

    it("全部禁用 + 未指定 model → 明确的「均已禁用」报错（非误导性的「未配置」文案）", async () => {
        state.models = [DISABLED];
        const tool = createGenerateImageTool();
        await expect(tool.execute({ prompt: "x" } as never, API, CTX)).rejects.toThrow(
            "所有图片模型均已被禁用（disabled: true）",
        );
    });

    it("空配置 + 未指定 model → 保留历史「未配置」文案（存量语义不变）", async () => {
        state.models = [];
        state.defaultModel = "";
        const tool = createGenerateImageTool();
        await expect(tool.execute({ prompt: "x" } as never, API, CTX)).rejects.toThrow("未配置任何图片模型");
    });

    it("显式 defaultModel 失效 + 未指定 model → 直接抛出明确错误，不调用 generateImages", async () => {
        state.models = [ENABLED, DISABLED];
        state.defaultModel = "relay-a/off-model";
        try {
            const tool = createGenerateImageTool();
            await expect(tool.execute({ prompt: "x" } as never, API, CTX)).rejects.toThrow(
                "配置的默认生图模型（relay-a/off-model）不可用或已被禁用",
            );
            expect((API as any).models.generateImages).not.toHaveBeenCalled();
        } finally {
            state.defaultModel = "";
        }
    });
});
