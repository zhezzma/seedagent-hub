/**
 * storage-split.test.ts — 人机分离双目录存储与路径安全测试。
 */
import { initMemoryTestContext } from "./setup-ctx.js";
initMemoryTestContext();
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
    isWhiteboxKey,
    normalizeStorageKey,
    SplitLocalStorageBackend,
} from "@/extensions/memory/storage-split.js";
import {
    agentMemoryDataDir,
    agentMemoryDir,
    agentPersonaPath,
    agentSceneBlocksDir,
    resolveSafeSubpath,
    safeAgentId,
} from "@/extensions/memory/paths.js";

describe("memory paths & split storage", () => {
    let tempRoot: string;
    let whiteboxDir: string;
    let machineDir: string;
    let backend: SplitLocalStorageBackend;

    beforeEach(() => {
        tempRoot = mkdtempSync(join(tmpdir(), "memory-split-test-"));
        whiteboxDir = join(tempRoot, "agent", "memory");
        machineDir = join(tempRoot, "extension-data", "memory", "agents", "coder");
        backend = new SplitLocalStorageBackend({ whiteboxDir, machineDir });
    });

    afterEach(() => {
        rmSync(tempRoot, { recursive: true, force: true });
    });

    it("paths：白盒目录落在 <agentDir>/memory/，机器目录落在 extension-data/memory/agents/<agentId>/", () => {
        expect(agentMemoryDir("coder")).toMatch(/agents[\\/]coder[\\/]memory$/);
        expect(agentPersonaPath("coder")).toMatch(/agents[\\/]coder[\\/]memory[\\/]persona\.md$/);
        expect(agentSceneBlocksDir("coder")).toMatch(/agents[\\/]coder[\\/]memory[\\/]scene_blocks$/);
        expect(agentMemoryDataDir("coder")).toMatch(/extension-data[\\/]memory[\\/]agents[\\/]coder$/);
        expect(safeAgentId("a/b..c")).toBe("a_b__c");
        expect(safeAgentId("")).toBe("default");
    });

    it("resolveSafeSubpath 拒绝绝对路径、NUL 与目录穿越", () => {
        expect(resolveSafeSubpath(whiteboxDir, "scene_blocks/work.md")).toBe(join(whiteboxDir, "scene_blocks", "work.md"));
        expect(resolveSafeSubpath(whiteboxDir, "")).toBeNull();
        expect(resolveSafeSubpath(whiteboxDir, "../secret.md")).toBeNull();
        expect(resolveSafeSubpath(whiteboxDir, "a/../../secret.md")).toBeNull();
        expect(resolveSafeSubpath(whiteboxDir, "/etc/passwd")).toBeNull();
        expect(resolveSafeSubpath(whiteboxDir, "C:\\Windows\\win.ini")).toBeNull();
        expect(resolveSafeSubpath(whiteboxDir, "bad\0name.md")).toBeNull();
    });

    it("isWhiteboxKey 准确路由 persona.md 与 scene_blocks/* 到白盒目录，其余进机器目录", () => {
        expect(isWhiteboxKey("persona.md")).toBe(true);
        expect(isWhiteboxKey("scene_blocks/coding.md")).toBe(true);
        expect(isWhiteboxKey("scene_blocks/")).toBe(true);

        expect(isWhiteboxKey("conversations/2026-12-16.jsonl")).toBe(false);
        expect(isWhiteboxKey("records/2026-12-16.jsonl")).toBe(false);
        expect(isWhiteboxKey(".metadata/scene_index.json")).toBe(false);
        expect(isWhiteboxKey(".backup/persona/persona.1.md")).toBe(false);
    });

    it("putObject / getObject / exists：白盒与机器文件物理隔离且互不污染", async () => {
        await backend.putObject("persona.md", "# User Persona\nLikes concise Chinese.");
        await backend.putObject("scene_blocks/seedagent.md", "# SeedAgent\nModular extensions.");
        await backend.putObject(".metadata/scene_index.json", JSON.stringify([{ filename: "seedagent.md", heat: 5 }]));
        await backend.appendObject("conversations/2026-12-16.jsonl", '{"role":"user","content":"hi"}\n');
        await backend.appendObject("conversations/2026-12-16.jsonl", '{"role":"assistant","content":"hello"}\n');

        // 物理落盘位置验证
        expect(existsSync(join(whiteboxDir, "persona.md"))).toBe(true);
        expect(existsSync(join(whiteboxDir, "scene_blocks", "seedagent.md"))).toBe(true);
        expect(existsSync(join(whiteboxDir, ".metadata"))).toBe(false);
        expect(existsSync(join(whiteboxDir, "conversations"))).toBe(false);

        expect(existsSync(join(machineDir, ".metadata", "scene_index.json"))).toBe(true);
        expect(existsSync(join(machineDir, "conversations", "2026-12-16.jsonl"))).toBe(true);
        expect(existsSync(join(machineDir, "persona.md"))).toBe(false);

        // 读取验证
        const persona = await backend.getObject("persona.md");
        expect(persona?.content.toString("utf8")).toContain("Likes concise Chinese.");
        const conv = await backend.getObject("conversations/2026-12-16.jsonl");
        expect(conv?.content.toString("utf8").trim().split("\n")).toHaveLength(2);
        expect(await backend.exists("scene_blocks/seedagent.md")).toBe(true);
        expect(await backend.exists("scene_blocks/missing.md")).toBe(false);
        expect(await backend.getObject("scene_blocks/missing.md")).toBeNull();
    });

    it("白盒目录不写 .meta.json，机器目录对称读写 sidecar，且 listObjects 支持 marker 分页与非目录前缀", async () => {
        await backend.putObject("persona.md", "# Persona", { contentType: "text/markdown" });
        await backend.putObject("scene_blocks/a.md", "A");
        await backend.putObject("scene_blocks/alpha.md", "ALPHA");
        await backend.putObject("scene_blocks/b.md", "B");
        await backend.putObject("records/2026-12-16.jsonl", "{}", {
            contentType: "application/jsonl",
            metadata: { layer: "l1" },
        });

        // 白盒目录保持纯 Markdown 洁净，绝不生成 .meta.json 污染前端配置树
        expect(existsSync(join(whiteboxDir, "persona.md.meta.json"))).toBe(false);
        // 机器目录对称保存并回读 contentType / metadata，但不污染 listObjects
        expect(existsSync(join(machineDir, "records", "2026-12-16.jsonl.meta.json"))).toBe(true);
        const recObj = await backend.getObject("records/2026-12-16.jsonl");
        expect(recObj?.contentType).toBe("application/jsonl");
        expect(recObj?.metadata).toEqual({ layer: "l1" });

        // 非目录文件前缀过滤
        const aPrefixed = await backend.listObjects("scene_blocks/a");
        expect(aPrefixed.entries.map((e) => e.key)).toEqual(["scene_blocks/a.md", "scene_blocks/alpha.md"]);

        // marker 分页与 total
        const page1 = await backend.listObjects("scene_blocks/", { maxKeys: 2 });
        expect(page1.entries.map((e) => e.key)).toEqual(["scene_blocks/a.md", "scene_blocks/alpha.md"]);
        expect(page1.total).toBe(3);
        expect(page1.nextMarker).toBe("scene_blocks/alpha.md");

        const page2 = await backend.listObjects("scene_blocks/", { maxKeys: 2, marker: page1.nextMarker });
        expect(page2.entries.map((e) => e.key)).toEqual(["scene_blocks/b.md"]);
        expect(page2.nextMarker).toBeUndefined();
        expect(page2.total).toBe(3);

        // 空前缀全量合并视图
        const all = await backend.listObjects("", { recursive: true });
        expect(all.entries.map((e) => e.key)).toEqual([
            "persona.md",
            "records/2026-12-16.jsonl",
            "scene_blocks/a.md",
            "scene_blocks/alpha.md",
            "scene_blocks/b.md",
        ]);
    });

    it("deleteObject 与 deleteByPrefix 精准删除对应目录且幂等", async () => {
        await backend.putObject("persona.md", "# Persona", { contentType: "text/markdown" });
        await backend.putObject("scene_blocks/x.md", "X");
        await backend.putObject("scene_blocks/y.md", "Y");
        await backend.putObject("records/r1.jsonl", "1");

        await backend.deleteObject("persona.md");
        expect(await backend.exists("persona.md")).toBe(false);
        expect(existsSync(join(whiteboxDir, "persona.md.meta.json"))).toBe(false);
        // 幂等再删不抛错
        await expect(backend.deleteObject("persona.md")).resolves.toBeUndefined();

        const deletedCount = await backend.deleteByPrefix("scene_blocks/");
        expect(deletedCount).toBe(2);
        expect(await backend.exists("scene_blocks/x.md")).toBe(false);
        // 机器目录不受影响
        expect(readFileSync(join(machineDir, "records", "r1.jsonl"), "utf8")).toBe("1");
    });

    it("deleteByPrefix 对齐 listObjects 支持非目录文件前缀，listObjects 仅过滤精确原子临时文件", async () => {
        await backend.putObject("scene_blocks/a.md", "A");
        await backend.putObject("scene_blocks/alpha.md", "ALPHA");
        await backend.putObject("scene_blocks/b.md", "B");
        await backend.putObject("scene_blocks/my.tmp-notes.md", "USER TMP NOTES");
        // 模拟中断残留的原子写临时文件（应被过滤）
        writeFileSync(join(whiteboxDir, "scene_blocks", "b.md.tmp-12345-deadbeef"), "partial", "utf8");
        await backend.putObject("records/2026-12-16.jsonl", "1", { contentType: "application/jsonl" });
        await backend.putObject("records/2026-11-01.jsonl", "2", { contentType: "application/jsonl" });

        // 用户合法文件名 my.tmp-notes.md 必须可见，真实原子临时文件必须被过滤
        const listed = await backend.listObjects("scene_blocks/");
        expect(listed.entries.map((e) => e.key)).toEqual([
            "scene_blocks/a.md",
            "scene_blocks/alpha.md",
            "scene_blocks/b.md",
            "scene_blocks/my.tmp-notes.md",
        ]);

        // 非目录文件前缀精准删除匹配项，不伤及同目录其他文件
        const deletedScenes = await backend.deleteByPrefix("scene_blocks/a");
        expect(deletedScenes).toBe(2);
        expect(await backend.exists("scene_blocks/a.md")).toBe(false);
        expect(await backend.exists("scene_blocks/alpha.md")).toBe(false);
        expect(await backend.exists("scene_blocks/b.md")).toBe(true);
        expect(await backend.exists("scene_blocks/my.tmp-notes.md")).toBe(true);

        // 机器目录非目录文件前缀删除同时清理对应 .meta.json sidecar
        const deletedRecords = await backend.deleteByPrefix("records/2026-12");
        expect(deletedRecords).toBe(1);
        expect(await backend.exists("records/2026-12-16.jsonl")).toBe(false);
        expect(existsSync(join(machineDir, "records", "2026-12-16.jsonl.meta.json"))).toBe(false);
        expect(await backend.exists("records/2026-11-01.jsonl")).toBe(true);
    });

    it("normalizeStorageKey 与所有操作拒绝路径穿越与非法 key", async () => {
        for (const bad of ["", "../evil.md", "scene_blocks/../../etc/passwd", "/abs/path", "C:\\win", "a\0b"]) {
            expect(() => normalizeStorageKey(bad)).toThrow();
            await expect(backend.putObject(bad, "x")).rejects.toThrow();
            await expect(backend.getObject(bad)).rejects.toThrow();
        }
    });
});
