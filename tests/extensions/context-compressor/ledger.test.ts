/**
 * 账本专项测试：>5MB 自动轮转分支（LEDGER_ROTATE_BYTES）。
 */
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { aggregateLedger, appendEvent, configureLedger, flushLedger, rotateLedger } from "@/extensions/context-compressor/ledger.js";

const dataDir = mkdtempSync(join(tmpdir(), "seedagent-cc-ledger-"));
configureLedger({ dataDir, log: { warn: vi.fn() } });

function ledgerFile(): string {
    return join(dataDir, "ledger.jsonl");
}

function rotatedFile(): string {
    return join(dataDir, "ledger.1.jsonl");
}

describe("ledger 轮转与异步写队列", () => {
    it("超过 5MB 时追加前自动轮转（保留一代）", async () => {
        // 直接铺一个 >5MB 的账本文件，触发 appendEvent 内的轮转分支
        mkdirSync(dataDir, { recursive: true });
        const bigLine = JSON.stringify({ event: "full", hash: "a".repeat(16), sendNumber: 1 }) + "\n";
        const chunk = bigLine.repeat(1000); // ≈ 56KB/千行
        for (let i = 0; i < 100; i += 1) appendFileSync(ledgerFile(), chunk, "utf8"); // ≈ 5.6MB > 5MB

        appendEvent({ event: "recall", hash: "b".repeat(16), offset: 0, bytes: 10, eof: true });
        await flushLedger();

        expect(existsSync(rotatedFile())).toBe(true);
        expect(statSync(rotatedFile()).size).toBeGreaterThan(5 * 1024 * 1024);
        // 新账本只含刚追加的一条
        const stats = aggregateLedger();
        expect(stats.recalls).toBe(1);
        expect(stats.compressCalls).toBe(0);
    });

    it("缓存目录被外部删除后，appendEvent 遇 ENOENT 自动清缓存并重建目录", async () => {
        appendEvent({ event: "full", hash: "c".repeat(16), sendNumber: 1 });
        await flushLedger();

        // 模拟外部删掉整个 extension-data 目录
        rmSync(dataDir, { recursive: true, force: true });
        expect(existsSync(dataDir)).toBe(false);

        appendEvent({ event: "recall", hash: "d".repeat(16), offset: 0, bytes: 42, eof: true });
        await flushLedger();

        const stats = aggregateLedger();
        expect(stats.recalls).toBe(1);
    });

    it("rotateLedger 串行等待在飞 appendEvent 完成后再轮转，无竞态", async () => {
        await rotateLedger();
        appendEvent({ event: "full", hash: "e".repeat(16), sendNumber: 1 });
        appendEvent({ event: "full", hash: "f".repeat(16), sendNumber: 2 });
        const rotated = await rotateLedger();
        expect(rotated).toBe(true);
        // 轮转后紧跟新写入只进新账本
        appendEvent({ event: "recall", hash: "1".repeat(16), offset: 0, bytes: 5, eof: true });
        await flushLedger();

        const stats = aggregateLedger();
        expect(stats.graceSends).toBe(0);
        expect(stats.recalls).toBe(1);
    });
});
