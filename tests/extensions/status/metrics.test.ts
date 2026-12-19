/**
 * metrics 系统指标采集面单测：CPU 差分纯函数 / 磁盘分区占比纯函数 / readSystemMetrics
 * 集成形状（os.tmpdir() 真实分区；各段独立容错）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import os from "node:os";

// metrics 现支持传入 log（磁盘失败 warn）
import {
    MIN_CPU_SAMPLE_INTERVAL_MS,
    cpuUsageBetween,
    diskUsagePercent,
    readSystemMetrics,
    resetCpuSamplerForTest,
    sampleCpuUsage,
    sumCpuTimes,
} from "@/extensions/status/metrics.js";

describe("sumCpuTimes", () => {
    it("多核时间片累加（idle / total 五项合计）", () => {
        expect(sumCpuTimes([
            { times: { user: 10, nice: 1, sys: 2, idle: 7, irq: 0 } },
            { times: { user: 20, nice: 2, sys: 3, idle: 15, irq: 0 } },
        ])).toEqual({ idle: 22, total: 60 });
    });

    it("空核列表归零", () => {
        expect(sumCpuTimes([])).toEqual({ idle: 0, total: 0 });
    });
});

describe("cpuUsageBetween", () => {
    it("区间使用率 = (totalΔ - idleΔ) / totalΔ 四舍五入", () => {
        expect(cpuUsageBetween({ idle: 100, total: 200 }, { idle: 150, total: 300 })).toBe(50);
        expect(cpuUsageBetween({ idle: 100, total: 200 }, { idle: 160, total: 500 })).toBe(80);
    });

    it("零差分（同刻采样）返回 null 而非 NaN", () => {
        expect(cpuUsageBetween({ idle: 100, total: 200 }, { idle: 100, total: 200 })).toBeNull();
    });
});

describe("diskUsagePercent", () => {
    it("(blocks - bavail) / blocks 四舍五入（bavail 口径与 df 一致：保留块计为已用）", () => {
        expect(diskUsagePercent({ blocks: 100, bavail: 25 })).toBe(75);
        expect(diskUsagePercent({ blocks: 3, bavail: 1 })).toBe(67);
    });

    it("blocks 为零返回 null", () => {
        expect(diskUsagePercent({ blocks: 0, bavail: 0 })).toBeNull();
    });
});

describe("sampleCpuUsage 差分锚点", () => {
    beforeEach(() => {
        resetCpuSamplerForTest();
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    it("进程首采无锚点 → null；二次起有区间值", () => {
        expect(sampleCpuUsage()).toBeNull();
        const second = sampleCpuUsage();
        expect(second === null || (second >= 0 && second <= 100)).toBe(true);
    });

    it("间隔 <500ms 重采（afterResponse + run_end 双采）：不重置锚点且复用上次有效百分比，不闪现 null", () => {
        vi.useFakeTimers();
        vi.setSystemTime(10_000);
        const cpu = (user: number, idle: number) => [
            { model: "mock", speed: 1000, times: { user, nice: 0, sys: 0, idle, irq: 0 } },
        ];
        const cpusSpy = vi.spyOn(os, "cpus");

        // t=10000 首采建锚：total=200, idle=100
        cpusSpy.mockReturnValueOnce(cpu(100, 100) as never);
        expect(sampleCpuUsage()).toBeNull();

        // t=10600（>=500ms）正常采样：Δtotal=200, Δidle=100 → 50%
        vi.setSystemTime(10_000 + MIN_CPU_SAMPLE_INTERVAL_MS + 100);
        cpusSpy.mockReturnValueOnce(cpu(200, 200) as never);
        expect(sampleCpuUsage()).toBe(50);

        // t=10620（仅隔 20ms <500ms，模拟 afterResponse 紧接 run_end）：
        // 复用 50% 不闪现 null，且不滚动锚点（不额外采 os.cpus()）
        vi.setSystemTime(10_000 + MIN_CPU_SAMPLE_INTERVAL_MS + 120);
        expect(sampleCpuUsage()).toBe(50);
        expect(cpusSpy).toHaveBeenCalledTimes(2);

        // t=11200（距 t=10600 满 600ms）：仍相对 t=10600 锚点计算：Δtotal=200, Δidle=40 → 80%
        vi.setSystemTime(10_000 + MIN_CPU_SAMPLE_INTERVAL_MS + 700);
        cpusSpy.mockReturnValueOnce(cpu(360, 240) as never);
        expect(sampleCpuUsage()).toBe(80);
    });

    it("超过最小间隔但 totalDelta === 0 时保持锚点并复用上次有效百分比", () => {
        vi.useFakeTimers();
        vi.setSystemTime(20_000);
        const cpu = (user: number, idle: number) => [
            { model: "mock", speed: 1000, times: { user, nice: 0, sys: 0, idle, irq: 0 } },
        ];
        const cpusSpy = vi.spyOn(os, "cpus");

        cpusSpy.mockReturnValueOnce(cpu(100, 100) as never);
        expect(sampleCpuUsage()).toBeNull();

        vi.setSystemTime(21_000);
        cpusSpy.mockReturnValueOnce(cpu(160, 140) as never); // Δtotal=100, Δidle=40 → 60%
        expect(sampleCpuUsage()).toBe(60);

        // 下次采样时间推进 >=500ms 但 os.cpus() 未推进（totalDelta=0）→ 复用 60%，不覆盖锚点
        vi.setSystemTime(22_000);
        cpusSpy.mockReturnValueOnce(cpu(160, 140) as never);
        expect(sampleCpuUsage()).toBe(60);

        // 随后时间片推进 → 相对原锚点正常出新值：Δtotal=100, Δidle=80 → 20%
        vi.setSystemTime(23_000);
        cpusSpy.mockReturnValueOnce(cpu(180, 220) as never);
        expect(sampleCpuUsage()).toBe(20);
    });
});

describe("readSystemMetrics", () => {
    beforeEach(() => {
        resetCpuSamplerForTest();
    });

    it("真实环境采集：内存/磁盘为 0-100 整数，CPU 首采 null，单段失败不抛", async () => {
        const metrics = await readSystemMetrics(os.tmpdir());
        expect(metrics.memPercent).not.toBeNull();
        expect(metrics.memPercent!).toBeGreaterThanOrEqual(0);
        expect(metrics.memPercent!).toBeLessThanOrEqual(100);
        expect(metrics.diskPercent).not.toBeNull();
        expect(metrics.diskPercent!).toBeGreaterThanOrEqual(0);
        expect(metrics.diskPercent!).toBeLessThanOrEqual(100);
        expect(metrics.cpuPercent).toBeNull(); // 首采无锚点
    });

    it("磁盘锚定路径不存在 → 磁盘段 null + warn 排障线索，其余段照常", async () => {
        const warn = vi.fn();
        const metrics = await readSystemMetrics("Z:/definitely-not-exists-`-`", { log: { warn } });
        expect(metrics.diskPercent).toBeNull();
        expect(typeof metrics.memPercent).toBe("number");
        expect(warn).toHaveBeenCalledTimes(1);
    });

    it("includeDisk: false 时跳过 statfs（不触发告警、diskPercent 为 null，CPU/内存仍采样）", async () => {
        const warn = vi.fn();
        const metrics = await readSystemMetrics("Z:/definitely-not-exists-`-`", { includeDisk: false, log: { warn } });
        expect(metrics.diskPercent).toBeNull();
        expect(typeof metrics.memPercent).toBe("number");
        expect(warn).not.toHaveBeenCalled();
    });
});
