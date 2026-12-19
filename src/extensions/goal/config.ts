import type { ExtensionConfigDomain } from "@seedagent/sdk";
import type { GoalDefaults } from "./types.js";

let configuredConfig: Pick<ExtensionConfigDomain, "get" | "update"> | undefined;

export function configureGoalConfig(config: Pick<ExtensionConfigDomain, "get" | "update">): void {
    configuredConfig = config;
}

/**
 * 从扩展配置读取 /goal 默认参数。
 * 仅返回类型合法且非空的字段；非法配置静默忽略（等价于未配置）。
 */
export function loadGoalDefaults(): GoalDefaults {
    const raw = configuredConfig?.get<Record<string, unknown>>() ?? {};
    const defaults: GoalDefaults = {};

    if (typeof raw.turns === "number" && Number.isInteger(raw.turns) && raw.turns > 0) {
        defaults.turns = raw.turns;
    }
    if (typeof raw.turnPrompt === "string" && raw.turnPrompt.trim()) {
        defaults.turnPrompt = raw.turnPrompt;
    }
    // 与 parser 的 parseExplicitJudgeModel 同规则：斜杠必须在中间（i > 0 且非末位），
    // 否则静默忽略——防止手改配置的 "openrouter/"、"/gpt-4o" 让 /goal 整体抛错。
    if (typeof raw.judgeModel === "string") {
        const slash = raw.judgeModel.indexOf("/");
        if (slash > 0 && slash < raw.judgeModel.length - 1) {
            defaults.judgeModel = raw.judgeModel;
        }
    }

    return defaults;
}
