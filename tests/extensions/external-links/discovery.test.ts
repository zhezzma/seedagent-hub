/**
 * external-links 扩展发现完整性测试（v16 契约）。
 */
import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { activate } from "@/extensions/external-links/index.js";

const extensionsDir = resolve(import.meta.dirname, "../../../src/extensions");

describe("extension discovery completeness", () => {
    it("external-links 含 index.ts 入口且导出 activate(ctx)", () => {
        const entry = join(extensionsDir, "external-links", "index.ts");
        expect(existsSync(entry)).toBe(true);
        expect(statSync(entry).isFile()).toBe(true);
        expect(typeof activate).toBe("function");
    });
});
