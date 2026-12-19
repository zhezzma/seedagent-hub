import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "@seedagent/sdk";

const { logsDir } = await vi.hoisted(async () => {
    const { mkdtempSync: mk } = await import("node:fs");
    const { tmpdir: td } = await import("node:os");
    const { join: j } = await import("node:path");
    return { logsDir: mk(j(td(), "seed-task-logger-")) };
});

import * as atomicWrite from "@/shared/atomic-write.js";
import { setSchedulerContext } from "@/extensions/scheduler/ctx.js";
import { TaskLogger } from "@/extensions/scheduler/task-logger.js";

const warnSpy = vi.fn();

beforeEach(() => {
    warnSpy.mockReset();
    setSchedulerContext({
        id: "scheduler",
        paths: { logsDir },
        log: { info: vi.fn(), warn: warnSpy, error: vi.fn(), debug: vi.fn() },
    } as unknown as ExtensionContext);
});

afterEach(() => {
    rmSync(join(logsDir, "tasks"), { recursive: true, force: true });
});

afterAll(() => {
    rmSync(logsDir, { recursive: true, force: true });
});

describe("TaskLogger (A13 JSONL)", () => {
    it("writes and reads JSONL entries, skips malformed lines, rotates over 50KB, and deletes logs", () => {
        const logger = new TaskLogger();
        logger.log("t1", { status: "OK", durationMs: 120 });
        logger.log("t1", { status: "FAIL", error: "timeout" });

        const entries = logger.read("t1");
        expect(entries).toHaveLength(2);
        expect(entries[0]).toMatchObject({ status: "OK", durationMs: 120 });
        expect(entries[1]).toMatchObject({ status: "FAIL", error: "timeout" });
        expect(typeof entries[0].logTimestamp).toBe("string");

        writeFileSync(
            join(logsDir, "tasks", "t2.log"),
            `not json at all\n{"status":"OK","n":1}\n{bad json\n{"status":"OK","n":2}\n`,
            "utf-8",
        );
        expect(logger.read("t2")).toEqual([
            { status: "OK", n: 1 },
            { status: "OK", n: 2 },
        ]);

        const atomicSpy = vi.spyOn(atomicWrite, "writeFileAtomicSync");
        try {
            const bigPayload = "x".repeat(12_000);
            for (let i = 0; i < 6; i++) {
                logger.log("t3", { idx: i, data: bigPayload });
            }
            const rotated = logger.read("t3");
            expect(rotated.length).toBeLessThan(6);
            expect(rotated[rotated.length - 1]).toMatchObject({ idx: 5 });
            expect(atomicSpy).toHaveBeenCalledWith(
                join(logsDir, "tasks", "t3.log"),
                expect.any(String),
                { encoding: "utf-8", windowsRetry: {} },
            );
            const leftoverTmp = readdirSync(join(logsDir, "tasks")).filter((f) => f.endsWith(".tmp"));
            expect(leftoverTmp).toEqual([]);
        } finally {
            atomicSpy.mockRestore();
        }

        logger.delete("t1");
        expect(logger.read("t1")).toEqual([]);
    });

    it("rejects invalid taskId on read() while log()/delete() warn and skip safely without touching files", () => {
        const taskLog = new TaskLogger();
        const secretPath = join(logsDir, "secret.log");
        writeFileSync(secretPath, "keep-me\n", "utf-8");

        try {
            for (const badId of ["", "../secret", "..\\secret", "a/b", "a\\b", "foo.bar", "a b", ".."]) {
                expect(() => taskLog.read(badId)).toThrow(/Invalid taskId/);
                expect(() => taskLog.log(badId, { status: "OK" })).not.toThrow();
                expect(() => taskLog.delete(badId)).not.toThrow();
            }
            expect(warnSpy).toHaveBeenCalled();
            expect(existsSync(secretPath)).toBe(true);
            expect(readFileSync(secretPath, "utf-8")).toBe("keep-me\n");
        } finally {
            rmSync(secretPath, { force: true });
        }
    });
});
