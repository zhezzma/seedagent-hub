/**
 * external-links 存储层测试。
 *
 * links.ts 是纯 Node 文件 IO + 文本解析，无 agent 依赖：用真实 tmpdir +
 * paths mock 走真实读写（同 image-gen storage 测试惯例），不 mock node:fs。
 * 覆盖：结构化校验（validateExternalLinkEntry / validateExternalLinks，含名称带 `|` 回归）、
 * 落盘 roundtrip、损坏文件防御、合并保留 id/createdAt。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// vi.mock 工厂被提升到文件最顶部，不能用尚未初始化的顶层变量。
// vi.hoisted 同步在提升阶段执行，保证 tempRoot 在 mock 工厂引用时已就绪
// （image-storage 测试同款惯例）。
const tempRoot = vi.hoisted(() => {
    const fs = require("node:fs");
    const os = require("node:os");
    const path = require("node:path");
    return fs.mkdtempSync(path.join(os.tmpdir(), "external-links-test-"));
});

import {
    MAX_LINKS,
    MAX_LINK_NAME_LENGTH,
    MAX_LINK_URL_LENGTH,
    appendExternalLink,
    configureExternalLinks,
    externalLinksFile,
    loadExternalLinks,
    loadExternalLinksStrict,
    mergeWithExistingLinks,
    saveExternalLinks,
    validateExternalLinkEntry,
    validateExternalLinks,
} from "@/extensions/external-links/links.js";

const linksDir = join(tempRoot, "extension-data", "external-links");
const linksFile = join(linksDir, "external-links.json");
configureExternalLinks({ dataDir: linksDir, warn: vi.fn() });

beforeEach(() => {
    if (existsSync(linksFile)) rmSync(linksFile);
});

afterEach(() => {
    vi.clearAllMocks();
});

afterAll(() => {
    rmSync(tempRoot, { recursive: true, force: true });
});

describe("validateExternalLinkEntry", () => {
    it("合法名称与 URL：两侧空白被 trim，允许名称与 URL 包含 | 字符", () => {
        const result = validateExternalLinkEntry({
            name: "  生产 | 监控面板  ",
            url: "  https://example.com/a?b=1|c  ",
        });
        expect(result).toEqual({
            ok: true,
            link: { name: "生产 | 监控面板", url: "https://example.com/a?b=1|c" },
        });
    });

    it("名称可省略或非字符串（归一化为空串）", () => {
        expect(validateExternalLinkEntry({ url: "https://example.com" })).toEqual({
            ok: true,
            link: { name: "", url: "https://example.com" },
        });
    });

    it("缺失或非法 URL 拒收", () => {
        for (const entry of [
            { name: "X", url: "" },
            { name: "X", url: "   " },
            { name: "X", url: "ftp://example.com" },
            { name: "X", url: "javascript:alert(1)" },
            { name: "X", url: "不是链接" },
        ]) {
            expect(validateExternalLinkEntry(entry).ok).toBe(false);
        }
    });

    it(`名称超 ${MAX_LINK_NAME_LENGTH} 字符 / URL 超 ${MAX_LINK_URL_LENGTH} 字符拒收`, () => {
        expect(validateExternalLinkEntry({ name: "名".repeat(MAX_LINK_NAME_LENGTH + 1), url: "https://a.com" }).ok).toBe(false);
        expect(validateExternalLinkEntry({ name: "", url: `https://a.com/?q=${"x".repeat(MAX_LINK_URL_LENGTH)}` }).ok).toBe(false);
    });
});

describe("validateExternalLinks", () => {
    it("空列表或全空条目解析为空列表", () => {
        expect(validateExternalLinks([])).toEqual({ ok: true, links: [] });
        expect(validateExternalLinks([{ name: "", url: "" }, { name: "   ", url: "  " }])).toEqual({
            ok: true,
            links: [],
        });
    });

    it("混合条目（含名称带 |、无名称、全空跳过）直接结构化校验通过", () => {
        const result = validateExternalLinks([
            { name: "A | B", url: "https://a.com" },
            { name: "", url: "" },
            { name: "", url: "https://b.com" },
            { name: "C|D|E", url: "https://c.com" },
        ]);
        expect(result).toEqual({
            ok: true,
            links: [
                { name: "A | B", url: "https://a.com" },
                { name: "", url: "https://b.com" },
                { name: "C|D|E", url: "https://c.com" },
            ],
        });
    });

    it("非法 URL 整批拒收并带序号", () => {
        const result = validateExternalLinks([
            { name: "A", url: "https://a.com" },
            { name: "B", url: "javascript:alert(1)" },
        ]);
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.message).toContain("第 2 条");
    });

    it("仅填名称缺 URL 拒收并带序号", () => {
        const result = validateExternalLinks([{ name: "只有名称", url: "" }]);
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.message).toContain("第 1 条");
    });

    it(`超过 ${MAX_LINKS} 条拒收（拒绝而非静默截断）`, () => {
        const entries = Array.from({ length: MAX_LINKS + 1 }, (_, i) => ({ name: "", url: `https://example.com/${i}` }));
        const result = validateExternalLinks(entries);
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.message).toContain(String(MAX_LINKS));
    });

    it("重复 URL 拒收（带两处序号）：同名同 URL 会造成重复身份/重复 v-for key", () => {
        const result = validateExternalLinks([
            { name: "A", url: "https://a.com" },
            { name: "", url: "https://b.com" },
            { name: "B", url: "https://a.com" },
        ]);
        expect(result.ok).toBe(false);
        if (!result.ok) {
            expect(result.message).toContain("第 3 条");
            expect(result.message).toContain("第 1 条");
        }
    });
});

describe("loadExternalLinks / saveExternalLinks", () => {
    it("externalLinksFile() 落在 <DATA_DIR>/extension-data/external-links/external-links.json 且 save 自动建目录 (B29-B2)", () => {
        expect(externalLinksFile()).toBe(linksFile);
        rmSync(join(tempRoot, "extension-data"), { recursive: true, force: true });
        saveExternalLinks([{ id: "id-dir", name: "Dir", url: "https://dir.example.com", createdAt: 1 }]);
        expect(existsSync(linksFile)).toBe(true);
    });

    it("文件不存在时返回空列表", () => {
        expect(loadExternalLinks()).toEqual([]);
    });

    it("save 后 load roundtrip 返回同一份链接（含 id/createdAt）", () => {
        const links = [
            { id: "id-1", name: "A", url: "https://a.com", createdAt: 111 },
            { id: "id-2", name: "", url: "https://b.com", createdAt: 222 },
        ];
        saveExternalLinks(links);
        expect(loadExternalLinks()).toEqual(links);
        expect(JSON.parse(readFileSync(linksFile, "utf8")).links).toEqual(links);
    });

    it("损坏文件 / 形状不对按空列表防御（不抛错）", () => {
        mkdirSync(dirname(linksFile), { recursive: true });
        writeFileSync(linksFile, "{ not json", "utf8");
        expect(loadExternalLinks()).toEqual([]);

        writeFileSync(linksFile, JSON.stringify({ links: "nope" }), "utf8");
        expect(loadExternalLinks()).toEqual([]);
    });

    it("加载时过滤 url 非法/类型不对的条目（手改文件容错）", () => {
        mkdirSync(dirname(linksFile), { recursive: true });
        writeFileSync(linksFile, JSON.stringify({
            links: [
                { id: "ok", name: "A", url: "https://a.com", createdAt: 1 },
                { id: "bad-scheme", name: "B", url: "javascript:alert(1)", createdAt: 2 },
                { id: "bad-type", name: 3, url: "https://c.com", createdAt: 3 },
                { not: "an object" },
            ],
        }), "utf8");
        expect(loadExternalLinks()).toEqual([
            { id: "ok", name: "A", url: "https://a.com", createdAt: 1 },
            { id: "bad-type", name: "", url: "https://c.com", createdAt: 3 },
        ]);
    });

    it("加载侧同样执行长度上限（手改文件超长条目过滤，防响应脓肿）", () => {
        mkdirSync(dirname(linksFile), { recursive: true });
        writeFileSync(linksFile, JSON.stringify({
            links: [
                { id: "ok", name: "A", url: "https://a.com", createdAt: 1 },
                { id: "long-name", name: "名".repeat(MAX_LINK_NAME_LENGTH + 1), url: "https://b.com", createdAt: 2 },
                { id: "long-url", name: "", url: `https://c.com/?q=${"x".repeat(MAX_LINK_URL_LENGTH)}`, createdAt: 3 },
            ],
        }), "utf8");
        expect(loadExternalLinks()).toEqual([{ id: "ok", name: "A", url: "https://a.com", createdAt: 1 }]);
    });

    it("F-08：ENOENT 时 loadExternalLinksStrict 返回 []，appendExternalLink 正常创建文件", () => {
        expect(existsSync(linksFile)).toBe(false);
        expect(loadExternalLinksStrict()).toEqual([]);

        const created = appendExternalLink({ name: "Docs", url: "https://docs.example.com" });
        expect(created).toMatchObject({ name: "Docs", url: "https://docs.example.com" });
        expect(existsSync(linksFile)).toBe(true);
        expect(loadExternalLinksStrict()).toEqual([created]);
    });

    it("F-08：损坏 JSON 或结构非法时 appendExternalLink 直接抛错且磁盘原文件字节不变", () => {
        mkdirSync(dirname(linksFile), { recursive: true });

        const corruptRaw = "{ not valid json — keep my bytes! }";
        writeFileSync(linksFile, corruptRaw, "utf8");
        expect(() => appendExternalLink({ name: "New", url: "https://new.example.com" })).toThrow(/JSON 损坏/);
        expect(readFileSync(linksFile, "utf8")).toBe(corruptRaw);

        const badShapeRaw = JSON.stringify({ links: "not-an-array", precious: [1, 2, 3] });
        writeFileSync(linksFile, badShapeRaw, "utf8");
        expect(() => appendExternalLink({ name: "New", url: "https://new.example.com" })).toThrow(/结构非法/);
        expect(readFileSync(linksFile, "utf8")).toBe(badShapeRaw);

        const arrayRootRaw = JSON.stringify([{ url: "https://a.com" }]);
        writeFileSync(linksFile, arrayRootRaw, "utf8");
        expect(() => loadExternalLinksStrict()).toThrow(/结构非法/);
        expect(readFileSync(linksFile, "utf8")).toBe(arrayRootRaw);
    });

    it("F-08：非 ENOENT I/O 错误（如目标路径是目录导致 EISDIR）时严格读盘直接抛错", () => {
        mkdirSync(linksFile, { recursive: true });
        try {
            expect(() => loadExternalLinksStrict()).toThrow(/读取外部链接文件失败/);
        } finally {
            rmSync(linksFile, { recursive: true, force: true });
        }
    });
});

describe("mergeWithExistingLinks", () => {
    it("同 URL 保留原 id/createdAt（改名不换身份），新 URL 生成新 id/createdAt", () => {
        const existing = [
            { id: "old-1", name: "A", url: "https://a.com", createdAt: 111 },
        ];
        const merged = mergeWithExistingLinks([
            { name: "A-改名", url: "https://a.com" },
            { name: "", url: "https://new.com" },
        ], existing);

        expect(merged).toHaveLength(2);
        expect(merged[0]).toEqual({ id: "old-1", name: "A-改名", url: "https://a.com", createdAt: 111 });

        expect(merged[1].id).not.toBe("");
        expect(merged[1].createdAt).toBeGreaterThan(0);
        // 新 id 互不相同（randomUUID）
        expect(merged[1].id).not.toBe("old-1");
    });

    it("旧列表中未出现在新输入里的条目被移除", () => {
        const existing = [
            { id: "old-1", name: "A", url: "https://a.com", createdAt: 111 },
            { id: "old-2", name: "B", url: "https://b.com", createdAt: 222 },
        ];
        const merged = mergeWithExistingLinks([{ name: "", url: "https://a.com" }], existing);
        // 文本是权威源：清空名称同样生效（显示层回退域名），仅身份（id/createdAt）保留
        expect(merged).toEqual([{ id: "old-1", name: "", url: "https://a.com", createdAt: 111 }]);
    });
});
