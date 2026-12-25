import { Hono, type Context } from "hono";
import { fail, reply } from "@seedagent/sdk";
import { groupsFromEntries, listAuthorizedModelGroups, parseJsonBody, type ModelGroupOption } from "../../shared/model-selection.js";
import { builtinTags, getAvailablePool, modelRefs, parsePoolSettings, readPoolSettings } from "./model-pool.js";
import { normalizeExtensionIdList } from "./subagent-config-loader.js";
import { getSubagentContext, normalizeExtensionIdSet } from "./ctx.js";
import {
    getSubagentBackgroundDeliveryMode,
    getSubagentDefaultExtensions,
    getSubagentStallTimeoutMinutes,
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

    const authorized = () => listAuthorizedModelGroups(getSubagentContext().models, { type: "chat" });
    async function settings(groups: ModelGroupOption[]) {
        const models = getSubagentContext().models;
        const allowed = modelRefs(groups);
        const catalog = await models.listCatalog({ type: "chat" }).then(groupsFromEntries).catch(() => []);
        const unavailableGroups = catalog.map(({ provider, models }) => ({
            provider, models: models.filter(m => !allowed.has(`${provider}/${m.id}`)),
        })).filter(group => group.models.length);
        const stallTimeoutMinutes = getSubagentStallTimeoutMinutes();
        return {
            ...readPoolSettings(), builtinTags, modelGroups: groups, unavailableGroups,
            availableExtensions: await listMountableExtensions(),
            defaultExtensions: getSubagentDefaultExtensions(),
            backgroundDeliveryMode: getSubagentBackgroundDeliveryMode(),
            stallTimeoutMinutes: stallTimeoutMinutes ?? null,
            defaultStallTimeoutMinutes: DEFAULT_STALL_TIMEOUT_MINUTES,
        };
    }

    app.get("/settings", async c => reply(c, await settings(await authorized())));
    app.get("/model-pool", async c => {
        const pool = await getAvailablePool();
        return reply(c, { models: pool.map(({ provider, model, alias }) => ({ provider, model, alias })) });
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

        const groups = await authorized();
        const patch: Record<string, unknown> = {};
        if (rawExtensions !== undefined) patch.defaultExtensions = normalizeExtensionIdList(rawExtensions);
        if (parsedMode !== undefined) patch.backgroundDeliveryMode = parsedMode;
        if (parsedStall?.ok) patch.stallTimeoutMinutes = parsedStall.value;

        // Await the host before reading current bindings, then validate and commit without yielding.
        const previous = readPoolSettings();
        if (Object.keys(previous).some(key => Object.hasOwn(body, key))) {
            const next = parsePoolSettings({ ...previous, ...body });
            if (!next.ok) return fail(c, next.message, 400);
            const allowed = modelRefs(groups);
            for (const row of next.value.modelPool) {
                if (allowed.has(`${row.provider}/${row.model}`)) continue;
                const old = previous.modelPool.find(m => m.provider === row.provider && m.model === row.model);
                if (!old || (row.enabled && !old.enabled)) return fail(c, `模型不可用：${row.provider}/${row.model}`, 400);
            }
            Object.assign(patch, next.value);
        }
        if (Object.keys(patch).length) getSubagentContext().config.update(current => ({ ...current, ...patch }));
        return reply(c, await settings(groups));
    });

    return app;
}
