/**
 * saveExternalLinks 原子写失败路径测试。
 *
 * write→rename 之间 rename 失败时，临时文件必须被清理（不留 .tmp 残渣），
 * 且错误向上抛（调用方转保存失败响应）。真实 links.test.ts 走真 IO，
 * 失败注入需要 fs mock——独立成文件避免互相污染。
 */
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// renameSync 注入失败，其余 fs 函数透传真实现（writeFileSync 需真跑以产出 tmp 路径断言）
vi.mock("node:fs", async (importOriginal) => {
    const actual = await importOriginal<typeof import("node:fs")>();
    return {
        ...actual,
        renameSync: vi.fn(() => {
            throw new Error("EBUSY: rename failed");
        }),
    };
});

import { configureExternalLinks, saveExternalLinks } from "@/extensions/external-links/links.js";

const dataRoot = "/tmp/external-links-atomic-test";
const linksDir = join(dataRoot, "extension-data", "external-links");
const linksFile = join(linksDir, "external-links.json");
configureExternalLinks({ dataDir: linksDir, warn: vi.fn() });

afterEach(() => {
    vi.mocked(renameSync).mockClear();
});

describe("saveExternalLinks atomic write failure path", () => {
    it("rename 失败时清理临时文件并向上抛错", () => {
        // 真实写盘到系统 tmp（不落在仓库），失败注入仅影响 rename
        mkdirSync(dataRoot, { recursive: true });
        try {
            expect(() => saveExternalLinks([{ id: "a", name: "", url: "https://a.com", createdAt: 1 }]))
                .toThrow("rename failed");

            // rename 被调用过（写路径确实走到了交换那一步）
            expect(renameSync).toHaveBeenCalledTimes(1);
            // 临时文件已清理：extension-data 目录下无 .tmp 残渣
            const leftovers = readdirSync(linksDir).filter((n) => n.includes(".tmp"));
            expect(leftovers).toEqual([]);
            // 正式文件未被 rename 覆盖（rename 失败），不存在半写状态
            expect(existsSync(linksFile)).toBe(false);
        } finally {
            rmSync(dataRoot, { recursive: true, force: true });
        }
    });
});
