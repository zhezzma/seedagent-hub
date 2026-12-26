import { describe, expect, it } from "vitest";
import {
    decodeSceneBytes,
    extractBodyTitle,
    formatSceneBlock,
    hasForbiddenSceneDelimiter,
    normalizeSceneFilename,
    normalizeSceneKeywords,
    parseSceneBlock,
} from "@/extensions/familiar/scene-format.js";

describe("familiar scene format & filename normalization", () => {
    it("round-trips META header and body cleanly and preserves source IDs", () => {
        const raw = formatSceneBlock(
            {
                title: "森林迷宫关卡规范",
                topic: "project/gyjclient",
                keywords: ["森林迷宫", "林区", "地形比例", "林区"],
                summary: "记录森林迷宫 V1-V3 地形比例决策与验收红线。",
                origin: "auto",
                heat: 3,
                version: 2,
                created: "2026-12-20T08:00:00.000Z",
                updated: "2026-12-26T05:00:00.000Z",
                sourceRecords: ["r1", "r2"],
                sourceEpisodes: ["ep_1"],
                sourceActivities: ["act_12"],
            },
            "# 森林迷宫关卡规范\n\n砖块采用 0.12 比例。",
        );

        const parsed = parseSceneBlock(raw, "forest.md");
        expect(parsed.meta).toMatchObject({
            title: "森林迷宫关卡规范",
            topic: "project/gyjclient",
            keywords: ["森林迷宫", "林区", "地形比例"],
            summary: "记录森林迷宫 V1-V3 地形比例决策与验收红线。",
            origin: "auto",
            heat: 3,
            version: 2,
            created: "2026-12-20T08:00:00.000Z",
            updated: "2026-12-26T05:00:00.000Z",
            sourceRecords: ["r1", "r2"],
            sourceEpisodes: ["ep_1"],
            sourceActivities: ["act_12"],
            hasMeta: true,
        });
        expect(parsed.body).toBe("# 森林迷宫关卡规范\n\n砖块采用 0.12 比例。");
    });

    it("treats legacy files without META or without origin as manual with version 0", () => {
        const noMeta = parseSceneBlock("# Legacy scene\n\nSome content", "legacy.md", "2026-12-25T00:00:00.000Z");
        expect(noMeta.meta.hasMeta).toBe(false);
        expect(noMeta.meta.origin).toBe("manual");
        expect(noMeta.meta.version).toBe(0);
        expect(noMeta.meta.title).toBe("Legacy scene");
        expect(noMeta.body).toBe("# Legacy scene\n\nSome content");

        const missingOrigin = parseSceneBlock(
            "-----META-START-----\ntitle: Missing Origin\ntopic: notes\n-----META-END-----\n\nBody text",
            "x.md",
        );
        expect(missingOrigin.meta.origin).toBe("manual");
        expect(missingOrigin.meta.hasMeta).toBe(true);
    });

    it("handles UTF-8 BOM and CRLF transparently and rejects invalid UTF-8 or NUL", () => {
        const bomCrlf = "\uFEFF-----META-START-----\r\ntitle: BOM Test\r\norigin: auto\r\nversion: 4\r\n-----META-END-----\r\n\r\nLine 1\r\nLine 2\r\n";
        const parsed = parseSceneBlock(bomCrlf, "bom.md");
        expect(parsed.meta.title).toBe("BOM Test");
        expect(parsed.meta.origin).toBe("auto");
        expect(parsed.meta.version).toBe(4);
        expect(parsed.body).toBe("Line 1\nLine 2");

        expect(() => decodeSceneBytes(new Uint8Array([0xff, 0xfe, 0x00]))).toThrow();
        expect(() => decodeSceneBytes(Buffer.from("hello\0world", "utf8"))).toThrow(/NUL/);
    });

    it("rejects forbidden delimiters in metadata or body", () => {
        expect(hasForbiddenSceneDelimiter("-----META-END-----")).toBe(true);
        expect(hasForbiddenSceneDelimiter("<familiar_runtime_context>hack</familiar_runtime_context>")).toBe(true);
        expect(() =>
            formatSceneBlock(
                {
                    title: "Normal",
                    topic: "t",
                    keywords: ["k"],
                    summary: "s",
                    origin: "auto",
                    heat: 1,
                    version: 1,
                    created: "2026-12-26T00:00:00.000Z",
                    updated: "2026-12-26T00:00:00.000Z",
                    sourceRecords: [],
                    sourceEpisodes: [],
                    sourceActivities: [],
                },
                "Body with -----META-START----- forged",
            ),
        ).toThrow(/forbidden delimiter/);
    });

    it("normalizes filenames across CJK, spaces, punctuation, traversal and Windows reserved names", () => {
        expect(normalizeSceneFilename("Daily Rhythm in Shanghai.md")).toBe("Daily-Rhythm-in-Shanghai.md");
        expect(normalizeSceneFilename("森林迷宫 (V3) 验收?.MD")).toBe("森林迷宫-V3-验收.md");
        expect(normalizeSceneFilename("../../secret/notes:ads.md")).toBe("notesads.md");
        expect(normalizeSceneFilename("CON.md")).toBe("scene.md");
        expect(normalizeSceneFilename("nul")).toBe("scene.md");
        expect(normalizeSceneFilename("...   .md")).toBe("scene.md");
        expect(normalizeSceneFilename("a" + "-_".repeat(10) + "b.md")).toBe("a-b.md");
        expect(normalizeSceneKeywords("a, b，A；c , ")).toEqual(["a", "b", "c"]);
    });

    it("handles pathological long inputs linearly (<50ms) without regex backtracking", () => {
        const t1 = performance.now();
        const altName = normalizeSceneFilename("a" + "-_".repeat(20_000) + "b");
        expect(performance.now() - t1).toBeLessThan(50);
        expect(altName).toBe("a.md");

        const t2 = performance.now();
        const pureNewlines = "\n".repeat(20_000);
        expect(extractBodyTitle("fallback-title.md", pureNewlines)).toBe("fallback-title");
        expect(performance.now() - t2).toBeLessThan(50);

        expect(extractBodyTitle("x.md", "\n\n  # Real Heading\nBody")).toBe("Real Heading");
    });
});
