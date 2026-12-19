import { describe, expect, it, vi } from "vitest";

// types.ts 模块顶层导入 configManager，需要 mock 隔离本机配置
vi.mock("@/config/config.js", () => ({
    configManager: {
        getExtensionConfig: () => ({}),
    },
}));

import { aspectRatioToImageSize } from "@/extensions/image-gen/types.js";

describe("aspectRatioToImageSize（aspectRatio → 官方 WIDTHxHEIGHT 三档）", () => {
    it("官方三档映射", () => {
        expect(aspectRatioToImageSize("1:1")).toBe("1024x1024");
        expect(aspectRatioToImageSize("16:9")).toBe("1536x1024");
        expect(aspectRatioToImageSize("21:9")).toBe("1536x1024");
        expect(aspectRatioToImageSize("2:3")).toBe("1024x1536");
        expect(aspectRatioToImageSize("9:16")).toBe("1024x1536");
    });

    it("缺省/非法输入返回 undefined（请求不带 size）", () => {
        expect(aspectRatioToImageSize(undefined)).toBeUndefined();
        expect(aspectRatioToImageSize("")).toBeUndefined();
        expect(aspectRatioToImageSize("abc")).toBeUndefined();
        expect(aspectRatioToImageSize("0:9")).toBeUndefined();
        expect(aspectRatioToImageSize("1:")).toBeUndefined();
        // 多余段宽松忽略（工具 schema 的 StringEnum 保证 AI 侧传不出这类值，此处钉住实际行为）
        expect(aspectRatioToImageSize("1:1:1")).toBe("1024x1024");
    });
});
