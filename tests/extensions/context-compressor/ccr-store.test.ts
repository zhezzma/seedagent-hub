/**
 * CCR 原文存档测试（真实文件系统；本文件经 helpers/isolated-data-dir 独立 DATA_DIR）。
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

import {
    configureCcrStore,
    defaultCcrDir,
    purgeAll,
    purgeExpired,
    readPageAsync,
    retrieveOriginal,
    retrieveOriginalAsync,
    storeOriginal,
} from "@/extensions/context-compressor/ccr-store.js";

const dataDir = mkdtempSync(join(tmpdir(), "seedagent-cc-store-"));
configureCcrStore({ dataDir, log: { warn: vi.fn() } });

describe("ccr-store", () => {
    it("store → retrieve 往返恢复原文", async () => {
        const original = "line of log\n".repeat(200);
        const hash = await storeOriginal(original, { toolName: "bash", kind: "log" });
        expect(hash).toBeDefined();
        expect(hash).toMatch(/^[0-9a-f]{16}$/);
        expect(retrieveOriginal(hash!)).toBe(original);
        expect(await retrieveOriginalAsync(hash!)).toBe(original);
        const entry = JSON.parse(readFileSync(join(defaultCcrDir(), `${hash}.json`), "utf8")) as { lines: number };
        expect(entry.lines).toBe(200);
    });

    it("同内容重复写入复用同一 hash（内容寻址幂等）", async () => {
        const original = `dedup-${Date.now()}`.repeat(100);
        const first = await storeOriginal(original, { toolName: "bash", kind: "log" });
        const second = await storeOriginal(original, { toolName: "bash", kind: "log" });
        expect(first).toBe(second);
    });

    it("非法 hash 一律拒绝（路径穿越防护）", () => {
        expect(retrieveOriginal("../etc/passwd")).toBeUndefined();
        expect(retrieveOriginal("zzzzzzzzzzzzzzzz")).toBeUndefined();
        expect(retrieveOriginal("")).toBeUndefined();
        expect(retrieveOriginal("a1b2c3")).toBeUndefined();
    });

    it("不存在的 hash 返回 undefined", () => {
        expect(retrieveOriginal("0000000000000000")).toBeUndefined();
    });

    it("TTL 过期条目按未找到处理", () => {
        const dir = defaultCcrDir();
        const hash = "deadbeefdeadbeef";
        writeFileSync(
            join(dir, `${hash}.json`),
            JSON.stringify({
                hash,
                createdAt: Date.now() - 25 * 60 * 60 * 1000,
                toolName: "bash",
                kind: "log",
                original: "expired",
            }),
            "utf8",
        );
        expect(retrieveOriginal(hash)).toBeUndefined();
    });

    it("purgeExpired(force) 删除过期文件", async () => {
        const dir = defaultCcrDir();
        const hash = "feedfacefeedface";
        const file = join(dir, `${hash}.json`);
        writeFileSync(
            file,
            JSON.stringify({ hash, createdAt: Date.now(), toolName: "bash", kind: "log", original: "stale" }),
            "utf8",
        );
        // 用 mtime 模拟过期（TTL 清理按文件 mtime 判定）
        const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
        utimesSync(file, old, old);

        await purgeExpired(dir, true);
        expect(existsSync(file)).toBe(false);
    });

    it("条目数超过上限时按 mtime 淘汰最旧", async () => {
        const dir = defaultCcrDir();
        // 直接铺 505 个文件（绕过 storeOriginal，避免每次写触发节流清理）；
        // 前 10 个给不同旧 mtime，mtime 升序——被淘汰的最旧 5 个确定是 i=0..4
        for (let i = 0; i < 505; i += 1) {
            const hash = i.toString(16).padStart(16, "0");
            const file = join(dir, `${hash}.json`);
            writeFileSync(
                file,
                JSON.stringify({ hash, createdAt: Date.now(), toolName: "bash", kind: "log", original: `entry-${i}` }),
                "utf8",
            );
            if (i < 10) utimesSync(file, new Date(Date.now() - 7200_000 + i * 1000), new Date(Date.now() - 7200_000 + i * 1000));
        }

        await purgeExpired(dir, true);
        const remaining = readdirSync(dir).filter((name) => name.endsWith(".json"));
        expect(remaining.length).toBeLessThanOrEqual(500);
        // mtime 最旧的 i=0..4 必然被清
        for (let i = 0; i < 5; i += 1) {
            expect(remaining).not.toContain(`${i.toString(16).padStart(16, "0")}.json`);
        }
    });

    it("总目录字节超过上限时按 mtime 从旧到新淘汰（不改 .json 磁盘格式）", async () => {
        purgeAll();
        const dir = defaultCcrDir();
        const baseTime = Date.now() - 60_000;
        const body = "x".repeat(4_000); // 每个文件 ~4.1KB，5 个文件 ~20.5KB
        for (let i = 0; i < 5; i += 1) {
            const hash = `bbbbbbbbbbbb000${i}`;
            const file = join(dir, `${hash}.json`);
            writeFileSync(
                file,
                JSON.stringify({ hash, createdAt: Date.now(), toolName: "bash", kind: "log", original: body }),
                "utf8",
            );
            const t = new Date(baseTime + i * 1_000);
            utimesSync(file, t, t);
        }

        // 上限 10KB：仅容得下最新 2 个文件（~8.2KB），最旧 3 个（0..2）按 mtime 顺序被清
        await purgeExpired(dir, true, 10_000);
        const remaining = readdirSync(dir).filter((name) => name.endsWith(".json")).sort();
        expect(remaining).toEqual(["bbbbbbbbbbbb0003.json", "bbbbbbbbbbbb0004.json"]);
        const totalBytes = remaining.reduce((sum, name) => sum + statSync(join(dir, name)).size, 0);
        expect(totalBytes).toBeLessThanOrEqual(10_000);
    });

    it("purgeAll 清空全部存档并返回删除条数", async () => {
        const original = `stats-${Date.now()}`.repeat(50);
        await storeOriginal(original, { toolName: "grep", kind: "search" });
        const before = readdirSync(defaultCcrDir()).filter((name) => name.endsWith(".json")).length;
        expect(before).toBeGreaterThan(0);
        const removed = purgeAll();
        expect(removed).toBe(before);
        expect(readdirSync(defaultCcrDir()).filter((name) => name.endsWith(".json"))).toHaveLength(0);
    });

    it("readPageAsync：分页续读拼接还原原文（含 UTF-8 边界）", async () => {
        const original = ("中文字符边界测试。".repeat(3000) + "\n").repeat(3); // ≈ 243KB
        const hash = (await storeOriginal(original, { toolName: "bash", kind: "log" }))!;

        let offset = 0;
        const pages: string[] = [];
        for (let i = 0; i < 40; i += 1) {
            const page = await readPageAsync(hash, offset);
            expect(page).toBeDefined();
            pages.push(page!.text);
            if (page!.eof) break;
            offset = page!.nextOffset;
        }
        expect(pages.join("")).toBe(original);
    });

    it("readPageAsync：行数上限在行边界截断", async () => {
        // 短行（10 字符）：400 行 ≈ 4KB < 16KB，行数上限先于字节上限生效
        const original = Array.from({ length: 1000 }, (_, i) => `l-${String(i).padStart(6, "0")}`.padEnd(9) + "x").join("\n");
        const hash = (await storeOriginal(original, { toolName: "bash", kind: "log" }))!;
        const page = (await readPageAsync(hash, 0))!;
        expect(page.lines).toBeLessThanOrEqual(400);
        // 截断在行边界：文本以换行结尾（未到 eof）
        expect(page.eof).toBe(false);
        expect(page.text.endsWith("\n")).toBe(true);
    });

    it("readPageAsync：越界 offset、负偏移、非法 hash 与 TTL 过期返回 undefined", async () => {
        const hash = (await storeOriginal("small", { toolName: "bash", kind: "log" }))!;
        expect(await readPageAsync(hash, 9999999)).toBeUndefined();
        expect(await readPageAsync(hash, -1)).toBeUndefined();
        expect(await readPageAsync("../evil", 0)).toBeUndefined();

        const expiredHash = "cafebabecafebabe";
        writeFileSync(
            join(defaultCcrDir(), `${expiredHash}.json`),
            JSON.stringify({
                hash: expiredHash,
                createdAt: Date.now() - 25 * 60 * 60 * 1000,
                toolName: "bash",
                kind: "log",
                original: "expired-async",
            }),
            "utf8",
        );
        expect(await readPageAsync(expiredHash, 0)).toBeUndefined();
        expect(await retrieveOriginalAsync(expiredHash)).toBeUndefined();
    });

    it("归档纪律：损坏残留复用时逐字节校验拒绝（fail-open）", async () => {
        const original = `tamper-${Date.now()}`;
        const hash = (await storeOriginal(original, { toolName: "bash", kind: "log" }))!;
        // 篡改存档文件里的原文
        const file = join(defaultCcrDir(), `${hash}.json`);
        const entry = JSON.parse(readFileSync(file, "utf8")) as { original: string };
        entry.original = "corrupted";
        writeFileSync(file, JSON.stringify(entry), "utf8");

        // 同内容再存 → EEXIST → 校验失败 → 返回 undefined（放行原文），且不误删既有文件
        expect(await storeOriginal(original, { toolName: "bash", kind: "log" })).toBeUndefined();
        expect(existsSync(file)).toBe(true);
    });

    it("写盘中途失败时自动清理半截新文件，防后续 EEXIST 校验污染", async () => {
        const original = `partial-write-${Date.now()}`;
        const expectedHash = createHash("sha256").update(original).digest("hex").slice(0, 16);
        const file = join(defaultCcrDir(), `${expectedHash}.json`);

        const stringifySpy = vi.spyOn(JSON, "stringify").mockImplementationOnce(() => {
            throw new Error("simulated write failure");
        });
        try {
            expect(await storeOriginal(original, { toolName: "bash", kind: "log" })).toBeUndefined();
        } finally {
            stringifySpy.mockRestore();
        }

        // open 成功但 writeFile 失败 → 刚创建的空/半截文件已被清理，不存在残留
        expect(existsSync(file)).toBe(false);
        // 后续重试同内容可以干净落盘并正常取回
        const hash = await storeOriginal(original, { toolName: "bash", kind: "log" });
        expect(hash).toBe(expectedHash);
        expect(retrieveOriginal(hash!)).toBe(original);
    });
});
