/**
 * options-cache.ts 单元测试：落盘读写、损坏容错、去重与空选项不覆盖已有缓存。
 */
import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCachedAgentOptions, readOptionsCache, writeCachedAgentOptions } from "@/extensions/acp-agents/options-cache.js";

describe("acp-agents options-cache", () => {
    const tempDirs: string[] = [];
    const makeFile = () => {
        const dir = mkdtempSync(join(tmpdir(), "acp-options-cache-"));
        tempDirs.push(dir);
        return join(dir, "nested", "options-cache.json");
    };

    afterEach(() => {
        for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    });

    it("文件不存在或内容损坏时安全返回空对象，不抛错", () => {
        const file = makeFile();
        expect(readOptionsCache(file)).toEqual({});
        expect(readCachedAgentOptions("agy", file)).toBeUndefined();

        const badDir = mkdtempSync(join(tmpdir(), "acp-options-bad-"));
        tempDirs.push(badDir);
        const badFile = join(badDir, "options-cache.json");
        writeFileSync(badFile, "{not-valid-json", "utf8");
        expect(readOptionsCache(badFile)).toEqual({});
    });

    it("写入模型 / 思考深度 / 模式后可完整回读，自动去重并保留其他 alias", () => {
        const file = makeFile();
        writeCachedAgentOptions(
            "agy",
            {
                models: [
                    { id: "gemini-4-neon", name: "Gemini 4 Neon" },
                    { id: "claude-opus-5-5", name: "Claude Opus 5.5" },
                    { id: "claude-opus-5-5", name: "Duplicate" },
                ],
                currentModel: "gemini-4-neon",
                thoughtLevels: [
                    { id: "low", name: "Low" },
                    { id: "high", name: "High" },
                ],
                currentThoughtLevel: "high",
                modes: [{ id: "auto", name: "Auto" }],
                currentModeId: "auto",
            },
            file,
            () => 1_700_000_000_000,
        );
        writeCachedAgentOptions(
            "claude",
            {
                models: [{ id: "sonnet", name: "Claude Sonnet" }],
                thoughtLevels: [],
                modes: [],
            },
            file,
            () => 1_700_000_001_000,
        );

        expect(readCachedAgentOptions("agy", file)).toEqual({
            models: [
                { id: "gemini-4-neon", name: "Gemini 4 Neon" },
                { id: "claude-opus-5-5", name: "Claude Opus 5.5" },
            ],
            currentModel: "gemini-4-neon",
            thoughtLevels: [
                { id: "low", name: "Low" },
                { id: "high", name: "High" },
            ],
            currentThoughtLevel: "high",
            modes: [{ id: "auto", name: "Auto" }],
            currentModeId: "auto",
            updatedAt: 1_700_000_000_000,
        });
        expect(readCachedAgentOptions("claude", file)?.models).toEqual([{ id: "sonnet", name: "Claude Sonnet" }]);
    });

    it("写入全空选项不会覆盖已有健康缓存", () => {
        const file = makeFile();
        writeCachedAgentOptions(
            "agy",
            {
                models: [{ id: "gemini-4-neon", name: "Gemini 4 Neon" }],
                thoughtLevels: [],
                modes: [],
            },
            file,
        );
        const skipped = writeCachedAgentOptions("agy", { models: [], thoughtLevels: [], modes: [] }, file);
        expect(skipped).toBeUndefined();
        expect(readCachedAgentOptions("agy", file)?.models).toEqual([{ id: "gemini-4-neon", name: "Gemini 4 Neon" }]);
    });

    it("防原型链污染：store 使用 Object.create(null)，读写均拒绝 __proto__/constructor/prototype 等保留键", () => {
        const file = makeFile();
        const empty = readOptionsCache(file);
        expect(Object.getPrototypeOf(empty)).toBeNull();
        expect(readCachedAgentOptions("toString", file)).toBeUndefined();
        expect(readCachedAgentOptions("valueOf", file)).toBeUndefined();
        expect(readCachedAgentOptions("__proto__", file)).toBeUndefined();
        expect(readCachedAgentOptions("constructor", file)).toBeUndefined();
        expect(readCachedAgentOptions("prototype", file)).toBeUndefined();

        const sample = { models: [{ id: "m1", name: "M1" }], thoughtLevels: [], modes: [] };
        for (const badKey of ["__proto__", "constructor", "prototype", "", "   "]) {
            expect(writeCachedAgentOptions(badKey, sample, file)).toBeUndefined();
        }

        // 磁盘上被篡改含 __proto__ / constructor / prototype 时，仅保留合法 alias 且不污染原型
        const badDir = mkdtempSync(join(tmpdir(), "acp-options-proto-"));
        tempDirs.push(badDir);
        const poisonedFile = join(badDir, "options-cache.json");
        writeFileSync(
            poisonedFile,
            `{"__proto__":{"models":[{"id":"evil","name":"Evil"}]},"constructor":{"models":[{"id":"c","name":"C"}]},"prototype":{"models":[{"id":"p","name":"P"}]},"agy":{"models":[{"id":"ok","name":"OK"}]}}`,
            "utf8",
        );
        const store = readOptionsCache(poisonedFile);
        expect(Object.getPrototypeOf(store)).toBeNull();
        expect(Object.keys(store)).toEqual(["agy"]);
        expect(readCachedAgentOptions("agy", poisonedFile)?.models).toEqual([{ id: "ok", name: "OK" }]);
        expect(readCachedAgentOptions("__proto__", poisonedFile)).toBeUndefined();
        expect(readCachedAgentOptions("constructor", poisonedFile)).toBeUndefined();
        expect(readCachedAgentOptions("prototype", poisonedFile)).toBeUndefined();
        expect(readCachedAgentOptions("toString", poisonedFile)).toBeUndefined();
        expect(({} as Record<string, unknown>).models).toBeUndefined();
    });
});
