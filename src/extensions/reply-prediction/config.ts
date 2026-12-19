import type { ExtensionConfigDomain, ExtensionLogger } from "@seedagent/sdk";
import {
    createTieredToggleConfig,
    type TieredToggleConfig,
    type TieredToggleMutationResult,
} from "../../shared/tiered-toggle-config.js";

/**
 * reply-prediction 扩展配置读写。
 */

const INVALID_CONFIG_MESSAGE =
    "[reply-prediction] Invalid extensions.reply-prediction.enabled config; expected { default: boolean, agents: Record<string, boolean>, sessions: Record<string, boolean> }.";

export type PredictionEnabledConfig = TieredToggleConfig;
export type SessionPredictionMutationResult = TieredToggleMutationResult;

/** 预测模型显式配置（设置表单写入；两键成对）。 */
export interface PredictionModelConfig {
    provider?: string;
    model?: string;
}

/** 回合数旋钮的单一事实源：读取侧 clamp 与设置表单校验共用，防双写漂移。 */
export const TAIL_TURNS_DEFAULT = 6;
export const TAIL_TURNS_MIN = 2;
export const TAIL_TURNS_MAX = 20;

export function createReplyPredictionConfig(deps: {
    config: Pick<ExtensionConfigDomain, "get" | "update">;
    log?: Pick<ExtensionLogger, "warn">;
}) {
    const predictionToggle = createTieredToggleConfig({
        extensionId: "reply-prediction",
        fieldName: "enabled",
        defaultEnabled: true,
        invalidMessage: INVALID_CONFIG_MESSAGE,
        config: deps.config,
        log: deps.log,
    });

    return {
        readEnabledConfig(): PredictionEnabledConfig | null {
            return predictionToggle.readOrDefault();
        },
        shouldPredictForTarget(sessionId?: string | null, agentId?: string | null): boolean {
            return predictionToggle.isEnabledForTarget(sessionId, agentId);
        },
        enableSessionPrediction(sessionId: string): SessionPredictionMutationResult {
            return predictionToggle.enableSession(sessionId);
        },
        disableSessionPrediction(sessionId: string): SessionPredictionMutationResult {
            return predictionToggle.disableSession(sessionId);
        },
        removeSessionFromPrediction(sessionId: string): SessionPredictionMutationResult {
            return predictionToggle.removeSession(sessionId);
        },
        readModelConfig(): PredictionModelConfig {
            const raw = deps.config.get<{
                defaultProvider?: unknown;
                defaultModel?: unknown;
            }>();
            const provider = typeof raw?.defaultProvider === "string" && raw.defaultProvider.trim()
                ? raw.defaultProvider.trim()
                : undefined;
            const model = typeof raw?.defaultModel === "string" && raw.defaultModel.trim()
                ? raw.defaultModel.trim()
                : undefined;
            return { provider, model };
        },
        readInjectText(): string | undefined {
            const raw = deps.config.get<{ injectText?: unknown }>();
            if (typeof raw?.injectText !== "string") return undefined;
            const trimmed = raw.injectText.trim();
            return trimmed || undefined;
        },
        readTailTurns(): number {
            const raw = deps.config.get<{ tailTurns?: unknown }>();
            const value = typeof raw?.tailTurns === "number" && Number.isInteger(raw.tailTurns) && raw.tailTurns > 0
                ? raw.tailTurns
                : TAIL_TURNS_DEFAULT;
            return Math.min(TAIL_TURNS_MAX, Math.max(TAIL_TURNS_MIN, value));
        },
    };
}

export type ReplyPredictionConfigStore = ReturnType<typeof createReplyPredictionConfig>;
