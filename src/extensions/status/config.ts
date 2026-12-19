import type { ExtensionConfigDomain, ExtensionLogger } from "@seedagent/sdk";

/**
 * status 扩展显示配置：控制服务端拼接 status 行时包含哪些数据段。
 * 存储位置 extensions.status.display（全局配置，ctx.config 持久化）；
 * 读取方 = status-payload 组装器（buildStatusPayload），写入方 = 设置表单 save。
 */

/** 显示段开关全集（五段：token 统计 / 模型与思考等级 / CPU / 内存 / 磁盘）。 */
export interface StatusDisplayConfig {
    tokens: boolean;
    model: boolean;
    cpu: boolean;
    memory: boolean;
    disk: boolean;
}

/** 全段默认开（用户主动关才有静默 tooltip 段）。 */
export const DEFAULT_STATUS_DISPLAY: StatusDisplayConfig = {
    tokens: true,
    model: true,
    cpu: true,
    memory: true,
    disk: true,
};

const INVALID_CONFIG_MESSAGE =
    "[status] Invalid extensions.status.display config; expected { tokens, model, cpu, memory, disk: boolean }.";

function isPlainObject(value: unknown): value is Record<string, unknown> {
    if (typeof value !== "object" || value === null) {
        return false;
    }
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

let lastWarnedInvalidConfig: unknown;

function warnInvalidConfig(rawConfig: unknown, log?: Pick<ExtensionLogger, "warn">): null {
    if (lastWarnedInvalidConfig !== rawConfig) {
        (log?.warn ?? console.warn)(INVALID_CONFIG_MESSAGE);
        lastWarnedInvalidConfig = rawConfig;
    }
    return null;
}

/** 读显示配置；未配置 → 全默认；形状脏（缺键/非布尔/多余键）→ warn 一次 + null（调用方落回默认）。 */
export function readStatusDisplayConfig(
    configApi: Pick<ExtensionConfigDomain, "get">,
    log?: Pick<ExtensionLogger, "warn">,
): StatusDisplayConfig | null {
    const raw = configApi.get<Record<string, unknown>>()?.display;
    if (raw === undefined) {
        lastWarnedInvalidConfig = undefined;
        return { ...DEFAULT_STATUS_DISPLAY };
    }
    if (!isPlainObject(raw)) {
        return warnInvalidConfig(raw, log);
    }
    if (Object.keys(raw).some((key) => !(key in DEFAULT_STATUS_DISPLAY))) {
        return warnInvalidConfig(raw, log);
    }
    const out: StatusDisplayConfig = { ...DEFAULT_STATUS_DISPLAY };
    for (const key of Object.keys(DEFAULT_STATUS_DISPLAY) as (keyof StatusDisplayConfig)[]) {
        const value = raw[key];
        if (typeof value !== "boolean") {
            return warnInvalidConfig(raw, log);
        }
        out[key] = value;
    }
    lastWarnedInvalidConfig = undefined;
    return out;
}

/** 写显示配置（设置表单 save 入口；整体覆盖 display 槽，扩展内其余配置槽不动）。 */
export function writeStatusDisplayConfig(
    configApi: Pick<ExtensionConfigDomain, "update">,
    next: StatusDisplayConfig,
): void {
    configApi.update((current) => ({
        ...current,
        display: next,
    }));
}
