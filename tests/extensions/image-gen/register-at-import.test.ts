/**
 * image-gen 扩展激活期的注册契约测试（v16 activate(ctx) 形态）：
 * activate(ctx) 返回 contributions.imagesCapability、contributions.toolCapabilities
 * 以及 extension.sections 中的 image-gen-reply-policy。
 */
import { describe, expect, it } from "vitest";
import { activate } from "@/extensions/image-gen/index.js";
import { initImageGenTestContext } from "./setup-ctx.js";

describe("image-gen activate(ctx) 目录与能力注册", () => {
    it("activate(ctx) 返回 imagesCapability 窄面纯函数对象", async () => {
        const ctx = initImageGenTestContext({
            config: {
                imageModels: [
                    { model: "img-a", provider: "p1", generateType: "openai" },
                    { model: "img-b", provider: "p2", generateType: "gemini-chat" },
                ],
            },
        });
        const activation = await activate(ctx);
        const capability = activation.contributions?.imagesCapability as { appliesTo?: unknown; resolve?: unknown } | undefined;
        expect(capability).toEqual(expect.objectContaining({
            appliesTo: expect.any(Function),
            resolve: expect.any(Function),
        }));
    });

    it("extension.sections 含 image-gen-reply-policy（展示指令唯一载体）", async () => {
        const ctx = initImageGenTestContext({ config: { imageModels: [] } });
        const activation = await activate(ctx);
        const sectionKeys = ((activation.extension as { sections?: Array<{ key?: string }> }).sections ?? [])
            .map((s) => s.key);
        expect(sectionKeys).toContain("image-gen-reply-policy");
    });

    it("contributions.toolCapabilities 注册 image-generation 通用工具能力（generate_image）", async () => {
        const ctx = initImageGenTestContext({ config: { imageModels: [] } });
        const activation = await activate(ctx);
        const caps = activation.contributions?.toolCapabilities as Record<string, string[]> | undefined;
        expect(caps?.["image-generation"]).toContain("generate_image");
    });
});
