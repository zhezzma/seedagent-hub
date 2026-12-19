import type {
    CreateCronJobRequest,
    DeliveryTarget,
    ScheduledTask,
    TaskExecutionTarget as BaseTaskExecutionTarget,
} from "../types.js";

export type { DeliveryTarget };

export type TaskExecutionTarget =
    | Extract<BaseTaskExecutionTarget, { type: "newSession" }>
    | (Extract<BaseTaskExecutionTarget, { type: "existingSession" }> & {
          sessionName?: string;
          sessionCategory?: "default" | "task";
      });

export interface SessionSearchCandidate {
    id: string;
    name?: string;
    agentId?: string;
    agentName?: string;
    sessionCategory?: "default" | "task";
    modified?: string;
}

export type TaskJob = Omit<ScheduledTask, "executionTarget"> & {
    executionTarget: TaskExecutionTarget;
};

export interface CronRunLogEntry {
    logTimestamp: string;
    status: string;
    start: string;
    durationMs: number;
    agentId: string;
    executionTarget?: TaskExecutionTarget;
    kind: string;
    cron: string;
    prompt: string;
    sessionId: string;
    result: string;
    error?: string;
}

export type CronFormState = Omit<CreateCronJobRequest, "executionTarget"> & {
    executionTarget: TaskExecutionTarget;
};

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function normalizeRecipients(input: string[]): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of input) {
        const trimmed = raw.trim();
        if (!trimmed || seen.has(trimmed)) continue;
        seen.add(trimmed);
        out.push(trimmed);
    }
    return out;
}

export function parseEmailRecipients(text: string): string[] {
    return normalizeRecipients(text.split(/[\n,]/));
}

export function stringifyEmailRecipients(input: string[]): string {
    return input.map((r) => r.trim()).filter(Boolean).join("\n");
}

export function sanitizeDeliveryTargets(input: DeliveryTarget[]): DeliveryTarget[] {
    let hasNone = false;
    let hasNotification = false;
    const emails: string[] = [];
    for (const target of input || []) {
        if (!target || typeof target !== "object") continue;
        if (target.type === "none") hasNone = true;
        else if (target.type === "notification") hasNotification = true;
        else if (target.type === "email") {
            emails.push(...normalizeRecipients(Array.isArray(target.to) ? target.to : []));
        }
    }
    const uniqueEmails = normalizeRecipients(emails);
    const out: DeliveryTarget[] = [];
    if (hasNone) out.push({ type: "none" });
    if (hasNotification) out.push({ type: "notification" });
    if (uniqueEmails.length > 0) out.push({ type: "email", to: uniqueEmails });
    return out;
}

function isZhLocale(locale?: string): boolean {
    return typeof locale === "string" && locale.toLowerCase().startsWith("zh");
}

export function validateDeliveryTargets(input: DeliveryTarget[], locale?: string): string[] {
    const isZh = isZhLocale(locale);
    const errors: string[] = [];
    const sanitized = sanitizeDeliveryTargets(input);
    const hasNone = sanitized.some((t) => t.type === "none");
    if (hasNone && sanitized.length > 1) {
        errors.push(isZh ? "“不投递”不能与其他投递目标同时使用" : "No delivery must be used by itself");
    }
    for (const target of input || []) {
        if (target?.type !== "email") continue;
        const recipients = normalizeRecipients(Array.isArray(target.to) ? target.to : []);
        if (recipients.length === 0) {
            errors.push(isZh ? "邮件投递至少需要一个收件人" : "Email delivery requires at least one recipient");
            continue;
        }
        for (const recipient of recipients) {
            if (!EMAIL_PATTERN.test(recipient)) {
                errors.push(isZh ? `无效的邮箱地址：${recipient}` : `Invalid email recipient: ${recipient}`);
            }
        }
    }
    return [...new Set(errors)];
}

export function summarizeDeliveryTargets(input: DeliveryTarget[], locale?: string): string {
    const isZh = isZhLocale(locale);
    if (!input || input.length === 0) return isZh ? "不投递" : "No delivery";
    const sanitized = sanitizeDeliveryTargets(input);
    if (validateDeliveryTargets(input, locale).length > 0) return isZh ? "投递配置无效" : "Invalid delivery targets";
    if (sanitized.length === 0) return isZh ? "不投递" : "No delivery";
    return sanitized
        .map((t) => {
            if (t.type === "none") return isZh ? "不投递" : "No delivery";
            if (t.type === "notification") return isZh ? "系统通知" : "Notification";
            return isZh ? `邮件 (${t.to.join(", ")})` : `Email (${t.to.join(", ")})`;
        })
        .join(" + ");
}

export function buildDeliveryEmission(input: DeliveryTarget[], locale?: string): {
    modelValue: DeliveryTarget[];
    validation: { valid: boolean; errors: string[] };
} {
    const sanitized = sanitizeDeliveryTargets(input);
    const errors = validateDeliveryTargets(input, locale);
    const value = sanitized.length === 1 && sanitized[0]?.type === "none" ? [] : sanitized;
    return { modelValue: value, validation: { valid: errors.length === 0, errors } };
}

export function summarizeExecutionTarget(target: TaskExecutionTarget, agentName?: string) {
    if (target.type === "newSession") {
        return { mode: "newSession" as const, primaryText: agentName || target.agentId };
    }
    return {
        mode: "existingSession" as const,
        primaryText: target.sessionName || target.sessionId,
        fallbackId: target.sessionId,
    };
}

export function mergeExecutionTargetCandidates(
    cached: SessionSearchCandidate[],
    remote: SessionSearchCandidate[] = [],
    query = "",
    limit = 10,
): SessionSearchCandidate[] {
    const q = query.trim().toLowerCase();
    const byId = new Map<string, SessionSearchCandidate>();
    const rank = (c: SessionSearchCandidate) => {
        if (!q) return 0;
        const id = (c.id || "").toLowerCase();
        const name = (c.name || "").toLowerCase();
        if (id.startsWith(q)) return 1;
        if (name.startsWith(q)) return 2;
        if (id.includes(q)) return 3;
        if (name.includes(q)) return 4;
        return Number.POSITIVE_INFINITY;
    };
    for (const c of [...cached, ...remote]) {
        const prev = byId.get(c.id);
        if (!prev) {
            byId.set(c.id, c);
            continue;
        }
        const prevMs = new Date(prev.modified || 0).getTime();
        const nextMs = new Date(c.modified || 0).getTime();
        byId.set(c.id, {
            ...prev,
            ...c,
            sessionCategory: prev.sessionCategory === "task" || c.sessionCategory === "task" ? "task" : "default",
            modified: new Date(Math.max(prevMs, nextMs)).toISOString(),
            name: c.name || prev.name,
            agentId: nextMs >= prevMs ? c.agentId : prev.agentId,
            agentName: nextMs >= prevMs ? c.agentName : prev.agentName,
        });
    }
    return Array.from(byId.values())
        .filter((c) => !q || Number.isFinite(rank(c)))
        .sort((a, b) => {
            const rd = rank(a) - rank(b);
            if (rd !== 0) return rd;
            const td = new Date(b.modified || 0).getTime() - new Date(a.modified || 0).getTime();
            if (td !== 0) return td;
            return a.id.localeCompare(b.id);
        })
        .slice(0, limit);
}

export function formatSessionCandidateDisplay(candidate?: Pick<SessionSearchCandidate, "id" | "name"> | null): string {
    if (!candidate?.id) return "";
    const trimmed = candidate.name?.trim();
    return trimmed ? `${trimmed} / ${candidate.id}` : candidate.id;
}

export function validateCronForm(
    input: CronFormState,
    deliveryValid: boolean,
    existingSessionValid = true,
    locale?: string,
): string[] {
    const isZh = isZhLocale(locale);
    const errors: string[] = [];
    if (!input.name?.trim()) errors.push(isZh ? "请输入任务名称" : "Name is required");
    if (input.executionTarget?.type === "newSession" && !input.executionTarget.agentId?.trim()) {
        errors.push(isZh ? "请选择 Agent" : "Agent is required");
    }
    if (input.executionTarget?.type === "existingSession" && !input.executionTarget.sessionId?.trim()) {
        errors.push(isZh ? "请选择或输入会话 ID" : "Session ID is required");
    }
    if (input.executionTarget?.type === "existingSession" && !existingSessionValid) {
        errors.push(isZh ? "会话 ID 无效" : "Session ID is invalid");
    }
    if (input.scheduleKind === "cron" && !input.cronExpr?.trim()) {
        errors.push(isZh ? "请输入 Cron 表达式" : "Cron expression is required");
    }
    if (input.scheduleKind === "every" && (!String(input.everyAmount ?? "").trim() || !String(input.everyUnit ?? "").trim())) {
        errors.push(isZh ? "请填写周期时间间隔" : "Interval details required");
    }
    if (input.scheduleKind === "at" && !input.scheduleAt?.trim()) {
        errors.push(isZh ? "请选择触发时间" : "Schedule time is required");
    }
    if (!deliveryValid) errors.push(isZh ? "投递目标配置无效" : "Delivery targets are invalid");
    return errors;
}
