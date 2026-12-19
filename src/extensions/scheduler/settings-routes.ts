/**
 * scheduler 扩展设置 REST 路由（替换原 A2UI settings-form.ts）：
 * - GET /settings：读取心跳全局配置 + SMTP 配置（密码经 maskSecret 脱敏）
 * - PUT /settings：校验并写入心跳配置（保留非 notification/none 额外投递目标）+ SMTP 配置
 *   （密码收到 SECRET_FIELD_MASK 时经 resolveMaskedSecret 保留已存原值，不 trim）
 */
import { fail, reply } from "@seedagent/sdk";
import { Hono, type Context } from "hono";
import {
    maskSecret,
    parseJsonBody,
    resolveMaskedSecret,
    SECRET_FIELD_MASK,
} from "../../shared/model-selection.js";
import {
    DEFAULT_SCHEDULER_CONFIG,
    readSchedulerConfig,
    readSchedulerSmtpConfig,
    writeSchedulerConfig,
    writeSchedulerSmtpConfig,
    type SchedulerSmtpConfig,
} from "./config.js";
import type { DeliveryTarget, HeartbeatConfig, HeartbeatSessionMode } from "./types.js";

/** SMTP 密码的掩码占位（复用共享 SECRET_FIELD_MASK）。 */
export const SMTP_PASS_MASK = SECRET_FIELD_MASK;

export interface SchedulerSettingsPayload {
    every: string;
    defaultEvery: string;
    sessionMode: HeartbeatSessionMode;
    newBranchEachRun: boolean;
    deliveryTarget: "none" | "notification";
    extraDeliveryTargets: string[];
    smtpHost: string;
    smtpPort: string;
    smtpSecure: boolean;
    smtpUser: string;
    smtpPass: string;
    smtpFrom: string;
}

const INTERVAL_EVERY_RE = /^(?:0|0m|(?:\d+h)(?:\d+m)?|\d+m|\d+)$/i;
const MAX_TIMEOUT_MS = 2_147_483_647;

function parseIntervalMs(every: string): number {
    if (!every || every === "0" || every.toLowerCase() === "0m") return 0;

    let totalMs = 0;
    const hourMatch = every.match(/(\d+)h/i);
    const minMatch = every.match(/(\d+)m/i);

    if (hourMatch) totalMs += parseInt(hourMatch[1], 10) * 60 * 60 * 1000;
    if (minMatch) totalMs += parseInt(minMatch[1], 10) * 60 * 1000;

    if (totalMs === 0) {
        const num = parseInt(every, 10);
        if (!Number.isNaN(num) && num > 0) totalMs = num * 60 * 1000;
    }

    return totalMs;
}

function normalizeEvery(value: unknown): string {
    return typeof value === "string" ? value.trim() : "";
}

function formatExtraTarget(t: DeliveryTarget): string {
    return t.type === "email" && Array.isArray(t.to) && t.to.length > 0
        ? `email (${t.to.join(", ")})`
        : t.type;
}

function buildPayload(): SchedulerSettingsPayload {
    const cfg = readSchedulerConfig();
    const smtp = readSchedulerSmtpConfig();
    const extraTargets = cfg.deliveryTargets.filter((t) => t.type !== "none" && t.type !== "notification");
    return {
        every: cfg.every,
        defaultEvery: DEFAULT_SCHEDULER_CONFIG.every,
        sessionMode: cfg.sessionMode,
        newBranchEachRun: cfg.newBranchEachRun !== false,
        deliveryTarget: cfg.deliveryTargets.some((t) => t.type === "notification") ? "notification" : "none",
        extraDeliveryTargets: extraTargets.map(formatExtraTarget),
        smtpHost: smtp?.host ?? "",
        smtpPort: smtp ? String(smtp.port) : "",
        smtpSecure: smtp ? smtp.secure : false,
        smtpUser: smtp?.user ?? "",
        smtpPass: maskSecret(smtp?.pass),
        smtpFrom: smtp?.from ?? "",
    };
}

function buildConfig(
    body: Record<string, unknown>,
    existingTargets: DeliveryTarget[],
): HeartbeatConfig | { error: string } {
    const every = normalizeEvery(body.every);
    if (!every) return { error: "every 不能为空（0m 表示禁用心跳）" };
    if (!INTERVAL_EVERY_RE.test(every)) {
        return { error: "every 格式无效（支持如 30m、1h、2h30m、90 或 0m 禁用）" };
    }
    const intervalMs = parseIntervalMs(every);
    if (!Number.isFinite(intervalMs) || intervalMs > MAX_TIMEOUT_MS) {
        return { error: `every 间隔超过最大值（最大 ${MAX_TIMEOUT_MS}ms）` };
    }
    const sessionMode = body.sessionMode;
    if (sessionMode !== "singleSession" && sessionMode !== "newSession") {
        return { error: "sessionMode 必须是 singleSession 或 newSession" };
    }
    const deliveryTarget = body.deliveryTarget;
    if (deliveryTarget !== "none" && deliveryTarget !== "notification") {
        return { error: "deliveryTarget 必须是 none 或 notification" };
    }
    const newBranchEachRun = body.newBranchEachRun;
    if (newBranchEachRun !== undefined && typeof newBranchEachRun !== "boolean") {
        return { error: "newBranchEachRun 必须是布尔值" };
    }
    // 表单只暴露 notification 开关：保留既有非 notification/none 投递目标（如手工配置的 email），
    // 防止保存心跳设置时静默抹掉已有邮件投递配置。
    const preservedTargets = existingTargets.filter((t) => t.type !== "none" && t.type !== "notification");
    const deliveryTargets: DeliveryTarget[] = deliveryTarget === "notification"
        ? [{ type: "notification" }, ...preservedTargets]
        : (preservedTargets.length > 0 ? preservedTargets : [{ type: "none" }]);
    return {
        every,
        sessionMode,
        deliveryTargets,
        newBranchEachRun: newBranchEachRun !== false,
    };
}

function buildSmtpConfig(body: Record<string, unknown>): SchedulerSmtpConfig | null | { error: string } {
    const fields = ["smtpHost", "smtpPort", "smtpUser", "smtpPass", "smtpFrom"] as const;
    // 非密钥字段统一 trim；smtpPass 保持原样不 trim（合法密码可含首尾空白，与 config 读侧口径一致）。
    const raw = Object.fromEntries(
        fields.map((key) => {
            const value = typeof body[key] === "string" ? (body[key] as string) : "";
            return [key, key === "smtpPass" ? value : value.trim()];
        }),
    ) as Record<(typeof fields)[number], string>;
    const allEmpty = fields.every((key) => !raw[key]);
    if (allEmpty) return null;

    // 掩码语义：在完整性校验之前解析 smtpPass，收到 SECRET_FIELD_MASK 时保留已存明文（不 trim）。
    // 若本地无已存密码却提交掩码，显式 400 拒绝而非静默落空。
    const storedSmtp = readSchedulerSmtpConfig();
    if (raw.smtpPass === SECRET_FIELD_MASK && !storedSmtp?.pass) {
        return { error: "SMTP 密码未保存，请重新输入密码" };
    }
    const resolvedPass = resolveMaskedSecret(raw.smtpPass, storedSmtp?.pass, { trim: false });
    const checkValues = { ...raw, smtpPass: resolvedPass };

    const missing = fields.filter((key) => !checkValues[key]);
    if (missing.length > 0) {
        return { error: `SMTP 配置不完整，缺少: ${missing.join(", ")}（清除 SMTP 配置请将所有 SMTP 字段留空保存）` };
    }
    const port = Number(raw.smtpPort);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
        return { error: "smtpPort 必须是 1~65535 的整数" };
    }
    const secure = body.smtpSecure;
    if (secure !== undefined && typeof secure !== "boolean") {
        return { error: "smtpSecure 必须是布尔值" };
    }
    return {
        host: raw.smtpHost,
        port,
        secure: secure === true,
        user: raw.smtpUser,
        pass: resolvedPass,
        from: raw.smtpFrom,
    };
}

export function createSchedulerSettingsRoutes(): Hono {
    const app = new Hono();

    app.get("/settings", (c: Context) => {
        return reply(c, buildPayload());
    });

    app.put("/settings", async (c: Context) => {
        const parsed = await parseJsonBody(c);
        if (!parsed.ok) return parsed.response;
        const body = parsed.body;

        const existingTargets = readSchedulerConfig().deliveryTargets;
        const cfg = buildConfig(body, existingTargets);
        if ("error" in cfg) return fail(c, cfg.error, 400);

        const smtp = buildSmtpConfig(body);
        if (smtp !== null && "error" in smtp) return fail(c, smtp.error, 400);

        writeSchedulerConfig(cfg);
        writeSchedulerSmtpConfig(smtp);
        return reply(c, buildPayload());
    });

    return app;
}
