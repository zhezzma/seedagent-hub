import { describe, expect, it } from "vitest";
import { buildImageReplyPolicy, buildImageToolResultText } from "@/extensions/image-gen/tool-result.js";

describe("buildImageToolResultText", () => {
    it("结果只含摘要与地址，不含展示指令（指令常驻 system prompt section，不随每次生成重复）", () => {
        const text = buildImageToolResultText(
            "通过测试模型生成了 1 张图片。",
            ["/assets/images/session/test/image.png"],
        );

        expect(text).toContain("/assets/images/session/test/image.png");
        // toolResult 中不能出现任何 ![](...)——否则 Markdown 渲染器会产生图片节点，
        // 实际图片只应在 assistant 回复中展示一次。
        expect(text).not.toMatch(/!\[[^\]]*\]\([^)]*\)/);
        // 展示指令已上移到 image-gen-reply-policy section，结果里不再啰嗦
        expect(text).not.toContain("Markdown");
        expect(text).not.toContain("不要再次调用");
        expect(text).not.toContain("图片已保存到以下地址");
    });

    it("多图时列出所有地址", () => {
        const text = buildImageToolResultText("生成了 3 张，保存了 2 张。", [
            "/assets/one.png",
            "/assets/two.png",
        ]);

        expect(text).toContain("/assets/one.png");
        expect(text).toContain("/assets/two.png");
        expect(text).not.toMatch(/!\[[^\]]*\]\([^)]*\)/);
    });

    it("没有已保存地址时给出失败提示", () => {
        const text = buildImageToolResultText("生成了 1 张图片。", []);

        expect(text).toContain("图片未保存");
        expect(text).not.toMatch(/!\[[^\]]*\]\([^)]*\)/);
    });
});

describe("buildImageReplyPolicy", () => {
    it("常驻 section：说明图片地址要以 Markdown 图片写入回复，路径即生成的图片地址", () => {
        const policy = buildImageReplyPolicy();

        expect(policy).toContain("Markdown");
        // 核心指令：工具结果给出的地址要嵌入回复正文，不能只报地址
        expect(policy).toMatch(/嵌入.*回复|回复.*嵌入/);
        // 地址即图片路径（不要求模型自行拼 URL）
        expect(policy).toContain("地址");
    });

    it("常驻 section：不含不重复调用政策（用户裁决删除——指令只管嵌入展示）", () => {
        const policy = buildImageReplyPolicy();

        expect(policy).not.toContain("不要再次调用");
        expect(policy).not.toContain("除非用户明确要求");
    });
});
