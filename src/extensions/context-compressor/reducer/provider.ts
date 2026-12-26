/**
 * EPR 回执模型调用（SoL-Pi evidence-preserving-reducer/provider.ts 对位）：
 * 经 pi-ai Models 注册表调用配置的小模型生成回执，validateReceipt 全套对账
 * 通过才交付；任何失败（未配置/模型缺失/超时/网络/验证不过）都返回 undefined
 * 由调用方回退启发式或原文——fail-open 贯穿。
 *
 * 安全守卫（移植 SoL-Pi）：
 * - LIKELY_SECRET 命中的日志拒绝送远程模型；
 * - 超 maxChars（600k）的日志不送（回执上下文经济性）；
 * - 90s 超时（AbortSignal.timeout）。
 */
import type { Models } from "@earendil-works/pi-ai";
import { contentText } from "@earendil-works/pi-ai";
import { parseModelRef } from "../../../shared/model-ref.js";
import { storeOriginal } from "../ccr-store.js";
import { appendEvent } from "../ledger.js";
import {
    LIKELY_SECRET,
    reducerInstructions,
    reducerInput,
    receiptText,
    validateReceipt,
} from "./receipt.js";

let configuredWarn: (msg: string) => void = (msg) => console.warn(msg);

export function configureReducerLogger(warn: (msg: string) => void): void {
    configuredWarn = warn;
}

/** 送远程模型的日志字符上限（SoL-Pi DEFAULT_MAX_CHARS）。 */
const MAX_SOURCE_CHARS = 600_000;
/** 回执生成超时。 */
const REDUCER_TIMEOUT_MS = 90_000;

export interface ReduceOutcome {
    receipt: string;
    hash: string;
}

/**
 * 尝试 LLM 回执压缩。返回 undefined = 放弃（调用方保持原样/启发式路径）。
 * 原文在本函数内先行归档（证据纪律：无论回执成败，原文可分页取回）。
 */
export async function reduceWithLlm(
    models: Models,
    reducerModel: string,
    toolName: string,
    body: string,
    isError: boolean,
    maxTokens = 2048,
): Promise<ReduceOutcome | undefined> {
    try {
        const ref = parseModelRef(reducerModel);
        if (!ref) return undefined;
        const model = models.getModel(ref.provider, ref.model);
        if (!model) {
            configuredWarn(`[context-compressor] 回执模型 ${reducerModel} 不在模型目录中，EPR 跳过`);
            return undefined;
        }

        // 安全/经济守卫：疑似密钥与超大日志不送远程
        if (LIKELY_SECRET.test(body)) {
            configuredWarn(`[context-compressor] 日志疑似包含密钥，EPR 跳过（原文不外送）`);
            return undefined;
        }
        if (body.length > MAX_SOURCE_CHARS) return undefined;

        // 证据纪律：先归档（无论回执成败，原文可经 headroom_retrieve 分页取回）
        const hash = await storeOriginal(body, { toolName, kind: "epr" });
        if (!hash) return undefined;

        const bytes = Buffer.byteLength(body, "utf8");
        const lines = body.length === 0 ? 0 : body.split("\n").length;
        const assistant = await models.completeSimple(
            model,
            {
                systemPrompt: reducerInstructions(),
                messages: [
                    {
                        role: "user",
                        content: reducerInput(body, { sourceHash: hash, bytes, lines, isError }),
                        timestamp: Date.now(),
                    },
                ],
            },
            { maxTokens, signal: AbortSignal.timeout(REDUCER_TIMEOUT_MS) },
        );
        if (assistant.stopReason === "error") {
            appendEvent({ event: "epr_reject", hash, reason: "provider-error" });
            return undefined;
        }

        const raw = contentText(assistant.content).trim();
        const validation = validateReceipt(raw, { hash, body, isError });
        if (!validation.ok) {
            configuredWarn(`[context-compressor] EPR 回执验证失败（${validation.reason}），回退原样`);
            appendEvent({ event: "epr_reject", hash, reason: validation.reason });
            return undefined;
        }

        const totalTokens = assistant.usage ? assistant.usage.input + assistant.usage.output : undefined;
        const receipt = receiptText(
            { hash, bytes, lines },
            validation.value,
            { provider: ref.provider, model: ref.model, totalTokens },
        );
        return { receipt, hash };
    } catch (error) {
        configuredWarn(`[context-compressor] EPR 回执生成失败（fail-open）: ${error}`);
        return undefined;
    }
}
