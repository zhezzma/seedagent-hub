import { Hono, type Context } from "hono";
import { fail, reply } from "@seedagent/sdk";
import { parseJsonBody } from "../../shared/model-selection.js";
import { getSubagentContext, normalizeExtensionIdSet } from "./ctx.js";
import {
    getSubagentBackgroundDeliveryMode,
    getSubagentDefaultExtensions,
    getSubagentStallTimeoutMinutes,
    setSubagentBackgroundDeliveryMode,
    setSubagentDefaultExtensions,
    setSubagentStallTimeoutMinutes,
    DEFAULT_STALL_TIMEOUT_MINUTES,
    type BackgroundDeliveryMode,
} from "./extension-mounts.js";

const SELF_EXTENSION_ID = "subagents";
const NO_SUBSESSION_TAG = "no-subsession";

/**
 * 可挂载扩展清单：读全局视角扩展发现目录（排除全局已禁用项、带有 `no-subsession` 标签的扩展与自身）。
 */
async function listMountableExtensions(): Promise<Array<{ id: string; name: string }>> {
    const ctx = getSubagentContext();
    const extensions = ctx.agents.getExtensionCatalogGlobal();
    const disabled = normalizeExtensionIdSet(ctx.config.host().disabledExtensions);
    return extensions
        .filter((item) => !disabled.has(item.id) && item.id !== SELF_EXTENSION_ID && !(item.tags ?? []).includes(NO_SUBSESSION_TAG))
        .map((item) => ({ id: item.id, name: item.name }))
        .sort((a, b) => a.id.localeCompare(b.id));
}

function parseStallTimeoutMinutes(
    raw: unknown,
): { ok: true; value: number | undefined } | { ok: false; message: string } {
    if (raw === undefined || raw === null) {
        return { ok: true, value: undefined };
    }
    if (typeof raw === "string" && raw.trim() === "") {
        return { ok: true, value: undefined };
    }
    if (typeof raw !== "number" && typeof raw !== "string") {
        return {
            ok: false,
            message: `无进展判定必须是 0-1440 的分钟数（0 = 禁用，留空 = 默认 ${DEFAULT_STALL_TIMEOUT_MINUTES} 分钟）`,
        };
    }
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0 || n > 1440) {
        return {
            ok: false,
            message: `无进展判定必须是 0-1440 的分钟数（0 = 禁用，留空 = 默认 ${DEFAULT_STALL_TIMEOUT_MINUTES} 分钟）`,
        };
    }
    return { ok: true, value: n };
}

/**
 * subagents 全局设置路由：GET /settings、PUT /settings。
 * 配置项：defaultExtensions（动态子代理白名单）、backgroundDeliveryMode（steer/followUp）、
 * stallTimeoutMinutes（无进展看门狗超时，分钟，0 = 禁用，null/留空 = 默认 10）。
 */
export function createSubagentSettingsRoutes(): Hono {
    const app = new Hono();

    app.get("/settings", async (c: Context) => {
        const availableExtensions = await listMountableExtensions();
        const stallTimeoutMinutes = getSubagentStallTimeoutMinutes();
        return reply(c, {
            availableExtensions,
            defaultExtensions: getSubagentDefaultExtensions(),
            backgroundDeliveryMode: getSubagentBackgroundDeliveryMode(),
            stallTimeoutMinutes: stallTimeoutMinutes ?? null,
            defaultStallTimeoutMinutes: DEFAULT_STALL_TIMEOUT_MINUTES,
        });
    });

    app.put("/settings", async (c: Context) => {
        const parsed = await parseJsonBody(c);
        if (!parsed.ok) return parsed.response;
        const body = parsed.body;

        const hasDefaultExtensions = "defaultExtensions" in body;
        let rawExtensions: string[] | undefined;
        if (hasDefaultExtensions) {
            if (!Array.isArray(body.defaultExtensions) || !body.defaultExtensions.every((item): item is string => typeof item === "string")) {
                return fail(c, "defaultExtensions 必须是字符串数组", 400);
            }
            rawExtensions = body.defaultExtensions;
        }

        let parsedMode: BackgroundDeliveryMode | undefined;
        if (body.backgroundDeliveryMode !== undefined) {
            if (body.backgroundDeliveryMode !== "steer" && body.backgroundDeliveryMode !== "followUp") {
                return fail(c, "backgroundDeliveryMode 只支持 steer（立即插入）或 followUp（排队等待）", 400);
            }
            parsedMode = body.backgroundDeliveryMode;
        }

        const hasStallTimeout = "stallTimeoutMinutes" in body;
        const parsedStall = hasStallTimeout ? parseStallTimeoutMinutes(body.stallTimeoutMinutes) : undefined;
        if (parsedStall && !parsedStall.ok) {
            return fail(c, parsedStall.message, 400);
        }

        // 所有校验通过后再原子写入，避免非法字段导致部分变更落盘
        if (rawExtensions !== undefined) {
            setSubagentDefaultExtensions(rawExtensions);
        }
        if (parsedMode !== undefined) {
            setSubagentBackgroundDeliveryMode(parsedMode);
        }
        if (parsedStall?.ok) {
            setSubagentStallTimeoutMinutes(parsedStall.value);
        }

        const availableExtensions = await listMountableExtensions();
        const updatedStall = getSubagentStallTimeoutMinutes();
        return reply(c, {
            availableExtensions,
            defaultExtensions: getSubagentDefaultExtensions(),
            backgroundDeliveryMode: getSubagentBackgroundDeliveryMode(),
            stallTimeoutMinutes: updatedStall ?? null,
            defaultStallTimeoutMinutes: DEFAULT_STALL_TIMEOUT_MINUTES,
        });
    });

    return app;
}
