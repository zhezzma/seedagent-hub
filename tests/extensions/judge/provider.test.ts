import { beforeEach, describe, expect, it } from "vitest";
import { configureJudgeConfig, loadJudgeDefaultModel, JUDGE_EXTENSION_NAME } from "@/extensions/judge/provider.js";

const state = { extensionConfig: {} as Record<string, unknown> };

describe("judge defaultModel 配置读取", () => {
    beforeEach(() => {
        state.extensionConfig = {};
        configureJudgeConfig({
            get: () => state.extensionConfig[JUDGE_EXTENSION_NAME],
            update: (updater) => {
                const next = updater(state.extensionConfig[JUDGE_EXTENSION_NAME] ?? {});
                state.extensionConfig[JUDGE_EXTENSION_NAME] = next;
                return next;
            },
        } as never);
    });

    it("斜杠在中间的合串通过", () => {
        state.extensionConfig[JUDGE_EXTENSION_NAME] = { defaultModel: "my-provider/my-classifier" };
        expect(loadJudgeDefaultModel()).toBe("my-provider/my-classifier");
    });

    it("空段/无斜杠/非字符串静默忽略（等价未配置）", () => {
        for (const defaultModel of ["no-slash", "/leading", "trailing/", 42, undefined]) {
            state.extensionConfig[JUDGE_EXTENSION_NAME] = { defaultModel };
            expect(loadJudgeDefaultModel()).toBeUndefined();
        }
    });

    it("模型 id 含斜杠时按首个斜杠切分仍合法", () => {
        state.extensionConfig[JUDGE_EXTENSION_NAME] = { defaultModel: "vercel-ai-gateway/typesafe/jev" };
        expect(loadJudgeDefaultModel()).toBe("vercel-ai-gateway/typesafe/jev");
    });
});
