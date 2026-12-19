/**
 * codemode 扩展装配测试（v16 activate(ctx) 形态）。
 *
 * 验证 activate(ctx) 返回携带 codemode 工具与声明段的 Extension 对象。
 */
import { describe, expect, it } from "vitest";
import { activate } from "@/extensions/codemode/index.js";
import { createMockExtensionContext } from "../../helpers/mock-ctx.js";

describe("codemode 扩展装配", () => {
    it("activate(ctx) 返回携带 codemode 工具与声明段的 Extension", () => {
        const ctx = createMockExtensionContext({ id: "codemode" });
        const activation = activate(ctx);
        expect(activation.extension).toBeDefined();
        const ext = activation.extension!;
        expect(ext.name).toBe("codemode");
        expect(ext.tools?.map((t) => t.name) ?? []).toContain("codemode");
        expect(ext.sections?.map((s) => s.key) ?? []).toContain("codemode");
    });
});
