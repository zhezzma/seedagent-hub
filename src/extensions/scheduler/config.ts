/**
 * scheduler 扩展配置读写：extensions.scheduler.{every, sessionMode, deliveryTargets} 与
 * extensions.scheduler.smtp（email 投递的 SMTP 凭据）。
 * 心跳配置从 per-agent（AgentConfig.heartbeat，已删）收敛为全局——spec 2026-10-01。
 * readTunnelConfig 同模式：缺字段逐项回退默认，非法值不抛错（表单 render 与心跳解析共用）。
 */
import { getSchedulerContext } from "./ctx.js";
import { canonicalizeDeliveryTargets } from "./delivery-targets.js";
import type { HeartbeatConfig, HeartbeatSessionMode } from "./types.js";

export const DEFAULT_SCHEDULER_CONFIG: HeartbeatConfig = {
    every: "30m",
    sessionMode: "singleSession",
    deliveryTargets: [{ type: "none" }],
    newBranchEachRun: true,
};

function normalizeSessionMode(value: unknown): HeartbeatSessionMode {
    return value === "newSession" ? "newSession" : value === "singleSession" ? "singleSession" : DEFAULT_SCHEDULER_CONFIG.sessionMode;
}

function normalizeEvery(value: unknown): string {
    return typeof value === "string" && value.trim() !== "" ? value.trim() : DEFAULT_SCHEDULER_CONFIG.every;
}

function normalizeDeliveryTargets(value: unknown): HeartbeatConfig["deliveryTargets"] {
    if (value === undefined) {
        return canonicalizeDeliveryTargets(DEFAULT_SCHEDULER_CONFIG.deliveryTargets);
    }
    try {
        return canonicalizeDeliveryTargets(value);
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        getSchedulerContext().log.error(`[scheduler] Invalid extensions.scheduler.deliveryTargets config (${message}); falling back to default`);
        return canonicalizeDeliveryTargets(DEFAULT_SCHEDULER_CONFIG.deliveryTargets);
    }
}

function normalizeNewBranchEachRun(value: unknown): boolean {
    return typeof value === "boolean" ? value : DEFAULT_SCHEDULER_CONFIG.newBranchEachRun!;
}

export function readSchedulerConfig(): HeartbeatConfig {
    const raw = getSchedulerContext().config.get<Record<string, unknown>>() ?? {};
    return {
        every: normalizeEvery(raw.every),
        sessionMode: normalizeSessionMode(raw.sessionMode),
        deliveryTargets: normalizeDeliveryTargets(raw.deliveryTargets),
        newBranchEachRun: normalizeNewBranchEachRun(raw.newBranchEachRun),
    };
}

export function writeSchedulerConfig(config: HeartbeatConfig): void {
    // 保留命名空间内其他键（如 smtp）：心跳表单只负责自己的字段，不能整体覆盖。
    getSchedulerContext().config.update((current) => ({
        ...current,
        every: config.every,
        sessionMode: config.sessionMode,
        deliveryTargets: config.deliveryTargets,
        newBranchEachRun: normalizeNewBranchEachRun(config.newBranchEachRun),
    }));
}

// ─── SMTP（email 投递）──────────────────────────────────────────

export interface SchedulerSmtpConfig {
    host: string;
    port: number;
    secure: boolean;
    user: string;
    pass: string;
    from: string;
}

function normalizeSmtp(raw: unknown): SchedulerSmtpConfig | null {
    if (!raw || typeof raw !== "object") return null;
    const r = raw as Record<string, unknown>;
    const host = typeof r.host === "string" ? r.host.trim() : "";
    const user = typeof r.user === "string" ? r.user.trim() : "";
    const pass = typeof r.pass === "string" ? r.pass : "";
    const from = typeof r.from === "string" ? r.from.trim() : "";
    const port = typeof r.port === "number" && Number.isFinite(r.port) && r.port > 0 && r.port <= 65535 ? Math.floor(r.port) : 0;
    if (!host || !user || !pass || !from || !port) return null;
    return { host, port, secure: r.secure === true, user, pass, from };
}

/** 读取 SMTP 配置；缺失或不完整（任一字段为空）返回 null（投递侧据此返回 FAILED）。 */
export function readSchedulerSmtpConfig(): SchedulerSmtpConfig | null {
    const raw = getSchedulerContext().config.get<Record<string, unknown>>() ?? {};
    return normalizeSmtp(raw.smtp);
}

/** 写入/清除 SMTP 配置（保留命名空间内其他键）。cfg 为 null 即清除。 */
export function writeSchedulerSmtpConfig(cfg: SchedulerSmtpConfig | null): void {
    getSchedulerContext().config.update((current) => ({
        ...current,
        smtp: cfg ? { host: cfg.host, port: cfg.port, secure: cfg.secure, user: cfg.user, pass: cfg.pass, from: cfg.from } : undefined,
    }));
}

// ─── cronTz（任务级时区）────────────────────────────────────────

/**
 * 校验并解析任务 cronTz："local"（或缺省/空串）= 服务器本地时区（返回 undefined，
 * 不传给 node-cron）；IANA 时区名按该时区计算触发时间。无效时区名抛错（写入路径
 * 直接拒绝，不静默回退 local）。
 */
export function resolveCronTimezone(cronTz: unknown): string | undefined {
    const tz = typeof cronTz === "string" ? cronTz.trim() : "";
    if (!tz || tz === "local") return undefined;
    try {
        new Intl.DateTimeFormat("en-US", { timeZone: tz });
    } catch {
        throw new Error(`无效的 cronTz 时区名: ${tz}（应为 "local" 或 IANA 时区名，如 Asia/Shanghai）`);
    }
    return tz;
}
