// tests/extensions/open-code-review/auth.test.ts
import { describe, expect, it } from "vitest";
import type { AuthResult, Model } from "@earendil-works/pi-ai";

import { OcrModelError, resolveOcrAuth } from "@/extensions/open-code-review/auth.js";

function fakeModel(overrides: Record<string, unknown> = {}): Model<"openai-completions"> {
    return {
        api: "openai-completions",
        provider: "p",
        id: "m",
        ...overrides,
    } as unknown as Model<"openai-completions">;
}

function fakeModels(result: AuthResult | undefined) {
    return {
        getAuth: async () => result,
    };
}

describe("resolveOcrAuth", () => {
    it("getAuth 返回 undefined（未配置凭据）→ OcrModelError", async () => {
        const models = fakeModels(undefined);
        await expect(resolveOcrAuth(models, fakeModel())).rejects.toThrow(OcrModelError);
        await expect(resolveOcrAuth(models, fakeModel())).rejects.toThrow(/未配置/);
    });

    it("getAuth 抛错（oauth 刷新失败等）→ OcrModelError 带原因", async () => {
        const models = {
            getAuth: async () => {
                throw new Error("oauth refresh failed");
            },
        };
        await expect(resolveOcrAuth(models, fakeModel())).rejects.toThrow(OcrModelError);
        await expect(resolveOcrAuth(models, fakeModel())).rejects.toThrow(/oauth refresh failed/);
    });

    it("F03 keyless（authMode: none）provider → OcrModelError，绝不把占位符 keyless 当 token", async () => {
        const models = fakeModels({ auth: { apiKey: "keyless" }, source: "keyless" });
        await expect(resolveOcrAuth(models, fakeModel())).rejects.toThrow(OcrModelError);
        await expect(resolveOcrAuth(models, fakeModel())).rejects.toThrow(/authMode: none/);
    });

    it("成功解析：baseUrl/apiKey 透传；anthropic-messages api → useAnthropic=true", async () => {
        const models = fakeModels({ auth: { apiKey: "sk-test", baseUrl: "https://api.example.com" } });
        const auth = await resolveOcrAuth(models, fakeModel({ api: "anthropic-messages" }));
        expect(auth).toEqual({
            llmUrl: "https://api.example.com",
            llmToken: "sk-test",
            useAnthropic: true,
            extraHeaders: undefined,
            extraEnv: undefined,
        });
    });

    it("auth 无 baseUrl 时回退模型自带 baseUrl（自定义 provider 常态）", async () => {
        const models = fakeModels({ auth: { apiKey: "k" } });
        const auth = await resolveOcrAuth(models, fakeModel({ baseUrl: "http://gw:18004/v1" }));
        expect(auth.llmUrl).toBe("http://gw:18004/v1");
    });

    it("auth baseUrl 优先于模型自带 baseUrl", async () => {
        const models = fakeModels({ auth: { apiKey: "k", baseUrl: "https://auth-wins.example.com" } });
        const auth = await resolveOcrAuth(models, fakeModel({ baseUrl: "http://model.example.com" }));
        expect(auth.llmUrl).toBe("https://auth-wins.example.com");
    });

    it("自定义 headers → extraHeaders（滤保留头/null/空值）；token 走专用通道", async () => {
        const models = fakeModels({
            auth: {
                apiKey: "k",
                baseUrl: "http://gw/v1",
                headers: {
                    "x-refresh-token": "jwt-value",
                    "x-null": null,
                    "x-empty": "  ",
                    Authorization: "Bearer should-be-dropped",
                    "X-API-Key": "should-be-dropped",
                    "Content-Type": "dropped",
                    "User-Agent": "dropped",
                },
            },
        });
        const auth = await resolveOcrAuth(models, fakeModel());
        expect(auth.extraHeaders).toEqual({ "x-refresh-token": "jwt-value" });
        expect(auth.llmToken).toBe("k");
    });

    it("headers 全为保留头/null → extraHeaders undefined", async () => {
        const models = fakeModels({ auth: { apiKey: "k", headers: { Authorization: "Bearer x" } } });
        const auth = await resolveOcrAuth(models, fakeModel());
        expect(auth.extraHeaders).toBeUndefined();
    });

    it("headers 型认证（apiKey 为空且仅 headers 携带凭据）→ OcrModelError，不静默裸跑", async () => {
        const models = fakeModels({ auth: { headers: { Authorization: "Bearer xxx" } } });
        await expect(resolveOcrAuth(models, fakeModel())).rejects.toThrow(OcrModelError);
        await expect(resolveOcrAuth(models, fakeModel())).rejects.toThrow(/headers 型认证/);
    });

    it("getAuth 返回 env → 并入 extraEnv 供子进程注入", async () => {
        const models = fakeModels({ auth: { apiKey: "k" }, env: { AWS_PROFILE: "ocr" } });
        const auth = await resolveOcrAuth(models, fakeModel());
        expect(auth.extraEnv).toEqual({ AWS_PROFILE: "ocr" });
    });
});
