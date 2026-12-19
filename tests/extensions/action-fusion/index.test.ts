/**
 * action-fusion 扩展级测试：wraps 目标 + 包装后工具的模型可见面
 * （schema 扩展 / 描述教学 / 内建字段保留）。
 */
import { describe, expect, it } from "vitest";
import { createEditTool, createWriteTool } from "@earendil-works/pi-durable/tools";

import { extension } from "@/extensions/action-fusion/index.js";

/** 从 wraps 取指定目标名的包装函数（类型收窄辅助）。 */
function wrapOf(toolName: string): ((tool: never) => never) | undefined {
    const wrap = (extension.wraps ?? []).find((w) => w.kind === "tool" && w.tool === toolName);
    return wrap && wrap.kind === "tool" ? (wrap.wrap as (tool: never) => never) : undefined;
}

describe("action-fusion extension", () => {
    it("wraps 目标为内建 edit 与 write", () => {
        const targets = (extension.wraps ?? []).map((w) => (w.kind === "tool" ? w.tool : undefined));
        expect(targets).toEqual(["edit", "write"]);
    });

    it("包装真实内建 edit：不改名、then_run 参数模型可见、原参数保留", () => {
        const wrapped = wrapOf("edit")!(createEditTool() as never) as {
            name: string;
            description: string;
            parameters: { properties: Record<string, unknown> };
            execute: unknown;
        };

        expect(wrapped.name).toBe("edit");
        expect(wrapped.parameters.properties.then_run).toBeDefined();
        // 内建参数原样保留
        expect(wrapped.parameters.properties.path).toBeDefined();
        expect(wrapped.parameters.properties.edits).toBeDefined();
        expect(wrapped.description).toContain("then_run");
        expect(typeof wrapped.execute).toBe("function");
    });

    it("包装真实内建 write：同上", () => {
        const wrapped = wrapOf("write")!(createWriteTool() as never) as {
            name: string;
            parameters: { properties: Record<string, unknown> };
        };

        expect(wrapped.name).toBe("write");
        expect(wrapped.parameters.properties.then_run).toBeDefined();
        expect(wrapped.parameters.properties.path).toBeDefined();
        expect(wrapped.parameters.properties.content).toBeDefined();
    });
});
