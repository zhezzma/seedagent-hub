/**
 * judge 扩展的配置读取（薄模块）。
 *
 * judge 是通用工具层：只消费模型注册表里的 classifier 模型（ResolvedModel.type
 * 分派调用路径），不负责端点接入——模型接入是模型层（pi-ai 内置目录 /
 * models.json）的职责。
 */
import type { ExtensionConfigDomain } from "@seedagent/sdk";
import { parseModelRef } from "../../shared/model-selection.js";

export const JUDGE_EXTENSION_NAME = "judge";

let configuredConfig: Pick<ExtensionConfigDomain, "get" | "update"> | undefined;

export function configureJudgeConfig(config: Pick<ExtensionConfigDomain, "get" | "update">): void {
    configuredConfig = config;
}

/**
 * 默认裁判模型（"provider/model"，斜杠必须在中间）。
 * 非法值静默忽略（等价于未配置），工具调用期会给出明确的配置指引错误。
 */
export function loadJudgeDefaultModel(config: Pick<ExtensionConfigDomain, "get" | "update"> | undefined = configuredConfig): string | undefined {
    const raw = config?.get<Record<string, unknown>>()?.defaultModel;
    const ref = parseModelRef(raw);
    return ref ? `${ref.provider}/${ref.model}` : undefined;
}
