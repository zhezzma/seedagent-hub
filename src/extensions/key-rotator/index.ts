/**
 * key-rotator 扩展（1.0.0 官方 defineExtension + activate 形态）：
 * - CredentialStore wrapper 通过 `hooks["credential.store.wrap"]` 注册；
 * - 会话内错误上报通过 `GenerationTask.afterResponse` 钩子。
 */
import { join } from "node:path";
import { defineExtension, GenerationTask, hook, type Extension } from "@earendil-works/pi-durable";
import {
    definePlugin,
    type ExtensionActivation,
    type ExtensionContext,
    type ExtensionLogger,
} from "@seedagent/sdk";
import { credentialStoreWithRotation } from "./rotator.js";
import { configureKeyRotatorRuntime, getKeyRotatorRuntime } from "./runtime.js";
import { createKeyRotatorSettingsRoutes } from "./settings-routes.js";

/** afterResponse 错误判定探针面（stopReason 开放枚举防御面，见 shouldReportGenerationError）：
 *  字段保持 unknown——防御判定在本层完成类型收窄。 */
export interface AssistantErrorProbe {
    stopReason?: unknown;
    errorMessage?: unknown;
}

/**
 * afterResponse 是否进入上报路径的判定主体（防御面）：stopReason 是上游开放
 * 演化枚举，严格相等 `!== "error"` 会静默漏报未来拆分的新值（如
 * "rate_limited"）。故取或面：stopReason === "error"、非空 errorMessage、或
 * stopReason 命中错误文本特征（error/limit/rate/quota/auth/forbidden）任一
 * 均进入上报；成功响应（stopReason "stop" 且无 errorMessage）不命中任何一
 * 面，不过度上报。真正的禁用仍由 reportProviderError 的 matchText 把关。
 */
export function shouldReportGenerationError(message: AssistantErrorProbe): boolean {
    if (message.stopReason === "error") return true;
    if (typeof message.errorMessage === "string" && message.errorMessage.length > 0) return true;
    return typeof message.stopReason === "string" && /error|limit|rate|quota|auth|forbidden/i.test(message.stopReason);
}

/** afterResponse 消息的最小消费形状（运行时防御面，见 reportGenerationError）。 */
interface AssistantMessageLike extends AssistantErrorProbe {
    role?: string;
    provider?: unknown;
}

let activeLog: Pick<ExtensionLogger, "info" | "warn"> | undefined;

/**
 * afterResponse 上报主体（导出供机制单测直接驱动）：非 assistant / 防御判定
 * 不命中 / provider/errorMessage 非字符串或为空时静默返回 false；否则上报给
 * rotator.reportProviderError（provider 即组基名）。返回是否触发了禁用。
 */
export function reportGenerationError(message: AssistantMessageLike): boolean {
    if (message.role !== "assistant") return false;
    if (!shouldReportGenerationError(message)) return false;
    if (typeof message.provider !== "string" || typeof message.errorMessage !== "string") return false;
    if (message.provider.length === 0 || message.errorMessage.length === 0) return false;

    const { rotator } = getKeyRotatorRuntime();
    const disabled = rotator.reportProviderError(message.provider, message.errorMessage);
    if (disabled) {
        (activeLog?.info ?? console.info)(`[key-rotator] key disabled for ${message.provider} after provider error`);
    }
    return disabled;
}

/**
 * Extension（1.0.0 官方形态）：仅 GenerationTask.afterResponse 错误上报；
 * 轮换本体在 credential 层（activate 钩子 `credential.store.wrap`）。
 */
export const extension: Extension = defineExtension({
    name: "key-rotator",
    hooks: [
        hook(GenerationTask, {
            afterResponse: async (message) => {
                try {
                    reportGenerationError(message as AssistantMessageLike);
                } catch (error) {
                    (activeLog?.warn ?? console.warn)(`[key-rotator] afterResponse error reporting failed: ${error}`);
                }
            },
        }),
    ],
});

export const activate = definePlugin((ctx: ExtensionContext): ExtensionActivation => {
    ctx.host.credentials.declareFiles(["key-rotator.json"]);
    activeLog = ctx.log;
    configureKeyRotatorRuntime({
        configFile: join(ctx.paths.dataDir, "key-rotator.json"),
        credentials: ctx.host.credentials,
        log: ctx.log,
        isDisabled: () => ctx.agents.isExtensionDisabled("key-rotator"),
    });
    const { config, rotator } = getKeyRotatorRuntime();

    return {
        extension,
        hooks: {
            "credential.store.wrap": ({ store }) => credentialStoreWithRotation(store, rotator, config),
        },
        server: {
            mountRoutes: (app, basePath) => {
                app.route(basePath, createKeyRotatorSettingsRoutes(() => ctx.models.readProviderConfigs()));
            },
        },
    };
});
