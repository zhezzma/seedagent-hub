/**
 * status 扩展的系统指标采集面：CPU / 内存 / 磁盘使用率（进程所在主机的即时快照）。
 *
 * 采样时点跟随三路推送线（afterResponse / attach 快照 / run_end·compaction_end
 * 观察者）——无周期采样（用户裁决：tooltip 数据跟随消息节奏刷新即可）。
 *
 * 口径：
 * - CPU：os.cpus() 时间片差分。模块级保存上次采样，两次之间算区间使用率；
 *   进程首采（无上次采样）该段缺席（null），第二次起即区间真值；
 * - 内存：os.totalmem/freemem（Windows 含待机缓存的口径差异不修正，tooltip 级足够）；
 * - 磁盘：fs.statfs(dataDir) —— 数据目录所在分区（账本所在盘，不列全部分区），
 *   占比用 bavail 口径（与 df 一致：Linux root 保留块计为已用）；
 *   Node ≥ 19.6 稳定 API，Windows/Linux 均可用；失败（路径不存在等）→ null 该段缺席。
 * 各段独立容错：单项失败不影响其余段（null → 拼接侧跳过该段）。
 */
import { statfs } from "node:fs/promises";
import os from "node:os";
import type { ExtensionLogger } from "@seedagent/sdk";

/** 三项系统指标快照（null = 采集失败/不可用，拼接侧跳过该段）。 */
export interface SystemMetrics {
    cpuPercent: number | null;
    memPercent: number | null;
    diskPercent: number | null;
}

/** os.cpus() 时间片合计（CPU 差分的纯函数输入/输出形状）。 */
export interface CpuTimes {
    idle: number;
    total: number;
}

/** cpu 时间片列表 → 合计（idle / total；纯函数，导出直测）。 */
export function sumCpuTimes(cpus: readonly { times: { user: number; nice: number; sys: number; idle: number; irq: number } }[]): CpuTimes {
    let idle = 0;
    let total = 0;
    for (const cpu of cpus) {
        idle += cpu.times.idle;
        total += cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.idle + cpu.times.irq;
    }
    return { idle, total };
}

/** 两次时间片合计 → 区间 CPU 使用率（0-100 四舍五入；无流量/首采前置差分为零 → null）。 */
export function cpuUsageBetween(prev: CpuTimes, next: CpuTimes): number | null {
    const totalDelta = next.total - prev.total;
    if (totalDelta <= 0) return null;
    const idleDelta = next.idle - prev.idle;
    return Math.min(100, Math.max(0, Math.round(((totalDelta - idleDelta) / totalDelta) * 100)));
}

/** 最小 CPU 采样间隔（ms）：低于该窗口不推进差分锚点并复用上次有效值，
 *  避免单轮 afterResponse + run_end 毫秒级双采导致 totalDelta 为 0 闪现 null。 */
export const MIN_CPU_SAMPLE_INTERVAL_MS = 500;

/** 模块级上次 CPU 采样（差分锚点；进程生命周期内演进，跨会话共享一份）。 */
let lastCpuTimes: CpuTimes | null = null;
let lastCpuSampleAt: number | null = null;
let lastCpuPercent: number | null = null;

/** 采一次 CPU 使用率并滚动差分锚点（非线程安全但单进程事件循环下串行调用）。 */
export function sampleCpuUsage(): number | null {
    const now = Date.now();
    if (lastCpuTimes !== null && lastCpuSampleAt !== null) {
        const elapsed = now - lastCpuSampleAt;
        if (elapsed >= 0 && elapsed < MIN_CPU_SAMPLE_INTERVAL_MS) {
            return lastCpuPercent;
        }
    }
    const next = sumCpuTimes(os.cpus());
    const prev = lastCpuTimes;
    if (!prev) {
        lastCpuTimes = next;
        lastCpuSampleAt = now;
        return null;
    }
    const usage = cpuUsageBetween(prev, next);
    if (usage === null) {
        // totalDelta === 0 时保持原锚点等待后续有效推进；仅在计数回绕时重置锚点
        if (next.total < prev.total) {
            lastCpuTimes = next;
            lastCpuSampleAt = now;
        }
        return lastCpuPercent;
    }
    lastCpuTimes = next;
    lastCpuSampleAt = now;
    lastCpuPercent = usage;
    return usage;
}

/** 测试注入：重置 CPU 差分锚点。 */
export function resetCpuSamplerForTest(): void {
    lastCpuTimes = null;
    lastCpuSampleAt = null;
    lastCpuPercent = null;
}

/** 内存使用率（0-100 四舍五入；totalmem 为零的病态环境 → null）。 */
export function memoryUsagePercent(): number | null {
    const total = os.totalmem();
    if (total <= 0) return null;
    return Math.min(100, Math.round(((total - os.freemem()) / total) * 100));
}

/** 分区使用率（statfs blocks/bavail 口径，与 df 一致：root 保留块计为已用；blocks 为零 → null）。 */
export function diskUsagePercent(stats: { blocks: number; bavail: number }): number | null {
    if (stats.blocks <= 0) return null;
    return Math.min(100, Math.max(0, Math.round(((stats.blocks - stats.bavail) / stats.blocks) * 100)));
}

/**
 * 采集三项系统指标（dataDir = 磁盘分区的锚定路径，见 paths.root）。
 * disk 是唯一异步项（statfs）；整段 try/catch 不抛——指标采集失败只让对应段缺席，
 * 绝不让 status 推送线失败（磁盘项 warn 留排障线索，同「推送失败只告警」的扩展惯例）。
 * includeDisk = false 时跳过磁盘 statfs 系统调用（CPU 差分锚点仍无条件推进）。
 */
export async function readSystemMetrics(
    dataDir: string,
    options?: { includeDisk?: boolean; log?: Pick<ExtensionLogger, "warn"> },
): Promise<SystemMetrics> {
    let diskPercent: number | null = null;
    if (options?.includeDisk !== false) {
        try {
            diskPercent = diskUsagePercent(await statfs(dataDir));
        } catch (error) {
            // 数据目录不可 statfs → 磁盘段缺席；warn 留排障线索（真异态才触发，采样只在推送时点无循环噪音）
            (options?.log?.warn ?? console.warn)(
                `[status] 磁盘指标采集失败（${dataDir}）: ${error instanceof Error ? error.message : String(error)}`,
            );
        }
    }
    return {
        cpuPercent: sampleCpuUsage(),
        memPercent: memoryUsagePercent(),
        diskPercent,
    };
}
