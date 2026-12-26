import { execPath } from "node:process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    _resetWarnedShellPathsForTests,
    getDetectedBashPath,
    resolveBashShellPath,
} from "@/shared/shell-detect.js";

describe("resolveBashShellPath", () => {
    beforeEach(() => {
        _resetWarnedShellPathsForTests();
        vi.spyOn(console, "warn").mockImplementation(() => {});
    });

    afterEach(() => {
        vi.restoreAllMocks();
        _resetWarnedShellPathsForTests();
    });

    it("用户配置存在 → 返回 trim 后路径（不做探测、不告警）", () => {
        // execPath 必然存在，作为「存在的自定义 shell 路径」替身
        expect(resolveBashShellPath(execPath)).toBe(execPath);
        expect(resolveBashShellPath(`  ${execPath}\t`)).toBe(execPath);
        expect(console.warn).not.toHaveBeenCalled();
    });

    it("未配置或仅空白 → 强探测结果（探测不到时归一为 undefined），不告警", () => {
        const detected = getDetectedBashPath();
        expect(resolveBashShellPath(undefined)).toBe(detected ?? undefined);
        expect(resolveBashShellPath("")).toBe(detected ?? undefined);
        expect(resolveBashShellPath("   ")).toBe(detected ?? undefined);
        expect(console.warn).not.toHaveBeenCalled();
    });

    it("显式配置不存在的 shellPath → 不抛错、回退自动探测，且同一路径仅 warn 一次（log-once）", () => {
        const missing = "Z:/definitely/not/here/bash.exe";
        const expected = getDetectedBashPath() ?? undefined;

        let firstResult: string | undefined;
        expect(() => {
            firstResult = resolveBashShellPath(missing);
        }).not.toThrow();
        expect(firstResult).toBe(expected);
        expect(console.warn).toHaveBeenCalledTimes(1);
        expect(console.warn).toHaveBeenCalledWith(
            `[shell-detect] Configured shellPath does not exist: "${missing}"; falling back to auto-detection`,
        );

        // 同一路径连续调用多次（含前后空白形态）均回退自动探测且不再重复 warn
        expect(resolveBashShellPath(missing)).toBe(expected);
        expect(resolveBashShellPath(`  ${missing}  `)).toBe(expected);
        expect(console.warn).toHaveBeenCalledTimes(1);
    });

    it("不同缺失路径各自只告警一次，不互相吞掉", () => {
        const first = "Z:/missing/first.exe";
        const second = "Z:/missing/second.exe";
        resolveBashShellPath(first);
        resolveBashShellPath(first);
        resolveBashShellPath(second);
        resolveBashShellPath(` ${second} `);
        expect(console.warn).toHaveBeenCalledTimes(2);
    });
});
