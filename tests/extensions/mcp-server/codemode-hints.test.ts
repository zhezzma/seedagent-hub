import { describe, expect, it } from "vitest";

import { renderCodemodeToolHints } from "@/extensions/mcp-server/codemode-tool.js";
import type { McpToolDefinition } from "@/extensions/mcp-server/tool-adapter.js";

const tool = (name: string, outputSchema?: Record<string, unknown>): McpToolDefinition => ({
    name,
    description: `${name} 的说明`,
    inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    ...(outputSchema ? { outputSchema } : {}),
});

describe("renderCodemodeToolHints（复审 P2-5：offeredToolsLine + codemodeSection 收敛）", () => {
    it("空工具集返回空串", () => {
        expect(renderCodemodeToolHints([])).toBe("");
    });

    it("含返回值摘要行（offeredToolsLine）与工具名清单，不内联声明（预算 0）", () => {
        const hints = renderCodemodeToolHints([
            tool("read.file", { type: "object", properties: { text: { type: "string" } } }),
            tool("list.dir"),
        ]);
        // offeredToolsLine：非文本返回值工具单独点名（标识符化 read.file→read_file）
        expect(hints).toContain("tools.read_file()");
        // 预算 0：只列名，不展开 TS 声明（### 标题）
        expect(hints).toContain("Tools scripts can call:");
        expect(hints).toContain("list_dir");
        expect(hints).not.toContain("###");
    });
});
