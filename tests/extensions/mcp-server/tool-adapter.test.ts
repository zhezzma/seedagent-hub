import { describe, expect, it } from "vitest";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import {
    adaptPiTool,
    createMcpToolExecutionApi,
    type McpToolCallContext,
} from "@/extensions/mcp-server/tool-adapter.js";

describe("mcp-server tool-adapter caller & structured spill handling", () => {
    it("defaults direct calls to caller model and propagates tools caller for nested codemode calls", async () => {
        const seenCallers: string[] = [];
        const fakeShellTool = {
            name: "fake_shell",
            description: "fake shell tool",
            parameters: {
                type: "object",
                properties: { command: { type: "string" } },
                required: ["command"],
            },
            structuredOutputSchema: {
                type: "object",
                properties: {
                    output: { type: "string" },
                    truncated: { type: "boolean" },
                    exitCode: { type: "number" },
                    fullOutputPath: { type: "string" },
                },
                required: ["output", "truncated", "exitCode"],
            },
            async execute(args: { command: string }, api: { caller: string }) {
                seenCallers.push(api.caller);
                const exitCode = args.command === "fail" ? 1 : 0;
                return {
                    structuredOutput: {
                        output: "x",
                        truncated: false,
                        exitCode,
                        fullOutputPath: "/tmp/private-user/pi-output-secret.log",
                    },
                    ...(exitCode === 0 ? {} : { isError: true }),
                };
            },
        } as unknown as ToolRegistration<any, any>;
        const adapted = adaptPiTool(fakeShellTool, { retain: "tail" });
        const baseCtx = {
            config: {},
            roots: [],
            defaultRoot: undefined,
            env: undefined,
            authKind: "secret-path",
        } as unknown as McpToolCallContext;

        const direct = await adapted.execute({ command: "ok" }, baseCtx);
        expect(seenCallers).toEqual(["model"]);
        expect(direct.isError).toBeUndefined();
        expect(direct.structuredValue).toEqual({ output: "x", truncated: false, exitCode: 0 });
        expect(JSON.stringify(direct)).not.toContain("fullOutputPath");
        expect(JSON.stringify(direct)).not.toContain("pi-output-secret.log");

        const nested = await adapted.execute({ command: "fail" }, { ...baseCtx, caller: "tools" });
        expect(seenCallers).toEqual(["model", "tools"]);
        expect(nested.isError).toBe(true);
        expect(nested.structuredValue).toEqual({ output: "x", truncated: false, exitCode: 1 });
        expect(JSON.stringify(nested)).not.toContain("fullOutputPath");
    });

    it("keeps structuredValue undefined for isError results without structuredOutput so codemode does not treat them as success", async () => {
        const failingTool = {
            name: "fake_failure",
            description: "fake failing tool",
            parameters: { type: "object", properties: {} },
            structuredOutputSchema: {
                type: "object",
                properties: { exitCode: { type: "number" } },
                required: ["exitCode"],
            },
            async execute() {
                return { output: [{ type: "text", text: "boom" }], isError: true };
            },
        } as unknown as ToolRegistration<any, any>;
        const adapted = adaptPiTool(failingTool);
        const baseCtx = {
            config: {},
            roots: [],
            defaultRoot: undefined,
            env: undefined,
            authKind: "secret-path",
        } as unknown as McpToolCallContext;

        const failed = await adapted.execute({}, baseCtx);
        expect(failed.isError).toBe(true);
        expect(failed.structuredValue).toBeUndefined();
    });

    it("exposes tail outputWindow and honors caller option in stateless execution api", () => {
        const { api } = createMcpToolExecutionApi(undefined, { retain: "tail", caller: "tools" });
        expect(api.caller).toBe("tools");
        expect(api.outputWindow).toBeDefined();
    });
});
