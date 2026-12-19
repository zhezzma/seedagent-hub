// tests/extensions/rea/config.test.ts
import { beforeEach, describe, expect, it, vi } from "vitest";
import { configureReaConfig, loadConfig, parseAgentsInput, REA_MANAGED_BY, REA_SERVER_ID, saveConfig } from "@/extensions/rea/config.js";

let extensionConfig: Record<string, unknown> | undefined;
let savedExtensionConfig: Record<string, unknown> | undefined;
let errorSpy: ReturnType<typeof vi.fn>;

describe("rea config", () => {
    beforeEach(() => {
        extensionConfig = undefined;
        savedExtensionConfig = undefined;
        errorSpy = vi.fn();
        configureReaConfig({
            config: {
                get: () => extensionConfig,
                update: (updater) => {
                    const next = updater(extensionConfig ?? {});
                    savedExtensionConfig = next;
                    extensionConfig = next;
                    return next;
                },
            } as never,
            log: { error: errorSpy },
        });
    });

    it("未配置 → 默认配置（agents=*，nodePath=process.execPath，无上限）", () => {
        const config = loadConfig();
        expect(config).toEqual({ agents: "*", nodePath: process.execPath, maxResponseBytes: undefined });
    });

    it("读路径：agents 非法值按 fail-closed 降级为 [] 并记 log.error（绝不静默放宽回退 *）；数组清洗空串并去重", () => {
        for (const bad of ["coder", null, 123, 0, {}, true, "a, b", "  ", [123]]) {
            errorSpy.mockClear();
            extensionConfig = { agents: bad };
            expect(loadConfig().agents).toEqual([]);
            expect(errorSpy).toHaveBeenCalledTimes(1);
        }

        errorSpy.mockClear();
        extensionConfig = { agents: "*" };
        expect(loadConfig().agents).toBe("*");
        extensionConfig = { agents: ["a", "", " a ", "b"] };
        expect(loadConfig().agents).toEqual(["a", "b"]);
        extensionConfig = { agents: [] };
        expect(loadConfig().agents).toEqual([]);
        expect(errorSpy).not.toHaveBeenCalled();
    });

    it("nodePath 空白回退 process.execPath；合法值原样读出", () => {
        extensionConfig = { nodePath: "   " };
        expect(loadConfig().nodePath).toBe(process.execPath);
        extensionConfig = { nodePath: "/usr/local/bin/node24" };
        expect(loadConfig().nodePath).toBe("/usr/local/bin/node24");
    });

    it("maxResponseBytes 非正数/NaN 回退 undefined；正数向下取整", () => {
        for (const bad of [0, -1, "abc", Number.NaN]) {
            extensionConfig = { maxResponseBytes: bad };
            expect(loadConfig().maxResponseBytes).toBeUndefined();
        }
        extensionConfig = { maxResponseBytes: 1500.9 };
        expect(loadConfig().maxResponseBytes).toBe(1500);
    });

    it("saveConfig 清洗后整体写入 extensions['rea'] 区块", () => {
        const saved = saveConfig({ agents: ["x", "y", "x", ""], nodePath: " /n ", maxResponseBytes: 10.4 });
        expect(saved).toEqual({ agents: ["x", "y"], nodePath: "/n", maxResponseBytes: 10 });
        expect(savedExtensionConfig).toEqual({ agents: ["x", "y"], nodePath: "/n", maxResponseBytes: 10 });
    });

    it("saveConfig 未传 maxResponseBytes 时不落该键（清除语义）", () => {
        saveConfig({ agents: "*" });
        expect(savedExtensionConfig).toEqual({ agents: "*", nodePath: process.execPath });
    });

    it("写路径：saveConfig 收到显式非法 agents 时 fail-fast 抛错并拒绝落盘", () => {
        for (const bad of ["coder", null, 123, {}, true, [123]]) {
            savedExtensionConfig = undefined;
            expect(() => saveConfig({ agents: bad as unknown as "*" })).toThrow(/agents 非法/);
            expect(savedExtensionConfig).toBeUndefined();
        }
        // undefined 保持默认 "*"
        expect(parseAgentsInput(undefined)).toBe("*");
        expect(saveConfig({}).agents).toBe("*");
    });

    it("P2-4：agents 字符串数组包含 '*' 时归一返回 '*'（对齐 MCP validateAgents 语义）", () => {
        expect(parseAgentsInput(["*"])).toBe("*");
        expect(parseAgentsInput(["coder", "*"])).toBe("*");
        expect(parseAgentsInput([" * ", "a", ""])).toBe("*");

        extensionConfig = { agents: ["*"] };
        expect(loadConfig().agents).toBe("*");
        extensionConfig = { agents: ["coder", " * "] };
        expect(loadConfig().agents).toBe("*");

        const saved = saveConfig({ agents: ["coder", "*"] });
        expect(saved.agents).toBe("*");
        expect(savedExtensionConfig?.agents).toBe("*");
    });

    it("常量契约：条目 id 与托管标记", () => {
        expect(REA_SERVER_ID).toBe("rea");
        expect(REA_MANAGED_BY).toBe("extension:rea");
    });
});
