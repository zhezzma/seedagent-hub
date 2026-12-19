/**
 * 子代理扩展全局配置（application.json 的 config.extensions["subagents"] 区块）：
 * - defaultExtensions：动态子代理默认扩展集（白名单语义，空集 = 基线零扩展）。
 * - backgroundDeliveryMode：后台子代理报告交付模式（"steer" 立即插入 / "followUp" 排队等待，缺省 "steer"）。
 * - stallTimeoutMinutes：子代理无进展看门狗超时（分钟，0 = 禁用；缺省 DEFAULT_STALL_TIMEOUT_MINUTES）。
 *
 * 与全部扩展同惯例（file-memory / channel-wechat / image-gen 等）：读走
 * getExtensionSetting，写走 updateExtensionConfig，原子持久化与变更通知由 ConfigManager 负责。
 */
import { getSubagentContext } from "./ctx.js";
import { normalizeExtensionIdList } from "./subagent-config-loader.js";

const EXTENSION_ID = "subagents";
const SETTING_KEY = "defaultExtensions";
const DELIVERY_MODE_SETTING_KEY = "backgroundDeliveryMode";
const STALL_TIMEOUT_MINUTES_SETTING_KEY = "stallTimeoutMinutes";

/** 后台子代理报告交付模式：
 *  - "steer"（默认）：立即插入——主会话当前工具轮结束后（postTools 边界）立刻注入报告；
 *  - "followUp"：排队等待——等主会话本轮全部完成（final 边界）再交付。 */
export type BackgroundDeliveryMode = "steer" | "followUp";

export const DEFAULT_BACKGROUND_DELIVERY_MODE: BackgroundDeliveryMode = "steer";

/** 归一化后台交付模式；未配置或非法值回退默认值（steer）。 */
export function normalizeBackgroundDeliveryMode(value: unknown): BackgroundDeliveryMode {
    if (value === "followUp") return "followUp";
    if (value === "steer") return "steer";
    return DEFAULT_BACKGROUND_DELIVERY_MODE;
}

/** 读取动态子代理默认扩展集；未配置/非法形态一律归一化为 []（基线零扩展）。 */
export function getSubagentDefaultExtensions(): string[] {
    return normalizeExtensionIdList(getSubagentContext().config.get()?.[SETTING_KEY]);
}

/** 保存动态子代理默认扩展集（写入前归一化；非数组输入归一化为空集）。 */
export function setSubagentDefaultExtensions(ids: unknown): void {
    const normalized = normalizeExtensionIdList(ids);
    getSubagentContext().config.update((current) => ({
        ...current,
        [SETTING_KEY]: normalized,
    }));
    getSubagentContext().log.info(`Subagent default extensions updated: [${normalized.join(", ")}]`);
}

/** 读取后台子代理报告交付模式；未配置/非法值/配置尚未就绪时回退 "steer"（立即插入）。 */
export function getSubagentBackgroundDeliveryMode(): BackgroundDeliveryMode {
    try {
        return normalizeBackgroundDeliveryMode(
            getSubagentContext().config.get()?.[DELIVERY_MODE_SETTING_KEY],
        );
    } catch {
        return DEFAULT_BACKGROUND_DELIVERY_MODE;
    }
}

/** 保存后台子代理报告交付模式，保留同区块其余扩展配置键。 */
export function setSubagentBackgroundDeliveryMode(mode: BackgroundDeliveryMode): void {
    const normalized = normalizeBackgroundDeliveryMode(mode);
    getSubagentContext().config.update((current) => ({
        ...current,
        [DELIVERY_MODE_SETTING_KEY]: normalized,
    }));
    getSubagentContext().log.info(`Subagent background delivery mode updated: ${normalized}`);
}

/** 无进展看门狗默认超时（分钟）。 */
export const DEFAULT_STALL_TIMEOUT_MINUTES = 10;

/** 读取看门狗超时（分钟）；未配置/非法值回退 undefined（交由 env / 默认值兜底）。
 *  configManager 尚未就绪时（如单测直连 executor）同样回退 undefined。 */
export function getSubagentStallTimeoutMinutes(): number | undefined {
    try {
        const raw = getSubagentContext().config.get()?.[STALL_TIMEOUT_MINUTES_SETTING_KEY];
        const n = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
        return Number.isFinite(n) && n >= 0 ? n : undefined;
    } catch {
        return undefined;
    }
}

/** 保存看门狗超时（分钟）；undefined = 清除配置回默认值。 */
export function setSubagentStallTimeoutMinutes(minutes: number | undefined): void {
    getSubagentContext().config.update((current) => ({
        ...current,
        [STALL_TIMEOUT_MINUTES_SETTING_KEY]: minutes,
    }));
    getSubagentContext().log.info(`Subagent stall timeout updated: ${minutes === undefined ? "(default)" : `${minutes} min`}`);
}
