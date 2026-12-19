import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import type { Api, AssistantMessage, ClassifierApi, ClassifierModel, ClassifierResult, JsonObject, Model, ThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionLogger, ExtensionModelsDomain } from "@seedagent/sdk";
import type { JudgeDecision, LlmJudgeConfig, SessionModelRef } from "./types.js";

interface ResolvedJudgeModel {
    type: string;
    model: Model<Api>;
    models: {
        classify(
            model: ClassifierModel<ClassifierApi>,
            context: { state: JsonObject; questions: Record<string, unknown> },
            options?: { sessionId?: string; signal?: AbortSignal },
        ): Promise<ClassifierResult>;
        streamSimple(
            model: Model<Api>,
            context: { systemPrompt: string; messages: Array<{ role: "user"; content: string; timestamp: number }> },
            options: { reasoning?: ThinkingLevel; sessionId?: string; signal?: AbortSignal },
        ): AsyncIterable<any>;
    };
}

let configuredModels: Pick<ExtensionModelsDomain, "resolveModel" | "resolveDefaultThinkingLevel" | "resolveDirectCallModel"> | undefined;
let configuredLog: Pick<ExtensionLogger, "info" | "warn"> | undefined;

export function configureGoalJudge(opts: {
    models: Pick<ExtensionModelsDomain, "resolveModel" | "resolveDefaultThinkingLevel" | "resolveDirectCallModel">;
    log?: Pick<ExtensionLogger, "info" | "warn">;
}): void {
    configuredModels = opts.models;
    configuredLog = opts.log;
}

/** 裁判调用的最大重试次数（不含首次）。与主循环重试类似，仅抹平临时性抖动。 */
const JUDGE_MAX_RETRIES = 2;
const JUDGE_RETRY_BASE_DELAY_MS = 500;

/**
 * 仅根据错误信息文本判断是否属于"临时性可重试错误"（限流 / 5xx / 网络 / 超时等），
 * 复用上游 `isRetryableAssistantError` 口径，避免维护本地正则副本。
 */
export function isRetryableErrorMessage(errorMessage: string | undefined): boolean {
    if (!errorMessage) return false;
    return isRetryableAssistantError({ stopReason: "error", errorMessage } as AssistantMessage);
}

function createAbortError(signal?: AbortSignal): Error {
    if (signal?.reason instanceof Error) return signal.reason;
    return new Error("judge 调用已中止");
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
        return Promise.reject(createAbortError(signal));
    }
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            clearTimeout(timer);
            reject(createAbortError(signal));
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}

function buildJudgeSystemPrompt(judgePrompt?: string): string {
    const defaultRules = [
        "规则：",
        "- 只要回复未明确表明全部工作已完成，continue=true（包括回复未说明完成状态、只汇报部分进度、或仍在推进中的情况）",
        "- 仅当回复明确表明全部工作已完成时，continue=false",
    ].join("\n");

    const rules = judgePrompt || defaultRules;

    return [
        "你是自动继续裁判器。你的任务是判断这条 assistant 回复之后，是否还有必要继续下一轮，",
        "并在需要继续时给出下一轮要发送的消息。",
        "",
        rules,
        "",
        "严格输出要求：",
        "- 只输出一行 JSON，禁止任何解释、思考过程、前后缀、Markdown 或代码块。",
        "- 即使你想说明理由，也只能写进 continueMessage 字段，绝不能出现在 JSON 之外。",
        '- 格式：{"continue": true|false, "continueMessage": "下一轮要发送的消息，continue 为 false 时留空"}',
        '- 示例（需要继续）：{"continue": true, "continueMessage": "继续完成剩余的单元测试"}',
        '- 示例（无需继续）：{"continue": false, "continueMessage": ""}',
    ].join("\n");
}

function buildJudgeUserPrompt(lastAssistantText: string): string {
    return `最后一条 assistant 回复：\n\n${lastAssistantText}`;
}

export function parseJudgeResponse(text: string): JudgeDecision {
    const trimmed = text.trim();
    const fenceMatch = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
    const candidate = fenceMatch ? fenceMatch[1].trim() : trimmed;
    const jsonStart = candidate.indexOf("{");
    const jsonEnd = candidate.lastIndexOf("}");
    if (jsonStart < 0 || jsonEnd <= jsonStart) {
        throw new Error(`裁判未返回 JSON，原始输出：${candidate.slice(0, 200)}`);
    }

    let parsed: Partial<JudgeDecision>;
    try {
        parsed = JSON.parse(candidate.slice(jsonStart, jsonEnd + 1)) as Partial<JudgeDecision>;
    } catch {
        throw new Error(`裁判未返回合法 JSON，原始输出：${candidate.slice(0, 200)}`);
    }
    if (typeof parsed.continue !== "boolean") {
        throw new Error("judge 响应缺少 continue 字段");
    }

    return {
        continue: parsed.continue,
        continueMessage: typeof parsed.continueMessage === "string" ? parsed.continueMessage : undefined,
    };
}

function resolveJudgeTarget(
    llmJudge: LlmJudgeConfig,
    sessionModel?: SessionModelRef,
): SessionModelRef | null {
    if (!llmJudge.enabled) {
        return null;
    }

    if (llmJudge.mode === "explicit") {
        return { provider: llmJudge.provider, model: llmJudge.model };
    }

    return sessionModel ?? null;
}

export async function runJudge(
    llmJudge: LlmJudgeConfig,
    lastAssistantText: string,
    sessionModel?: SessionModelRef,
    sessionId?: string,
    signal?: AbortSignal,
): Promise<JudgeDecision> {
    if (signal?.aborted) {
        throw createAbortError(signal);
    }

    const target = resolveJudgeTarget(llmJudge, sessionModel);
    if (!target) {
        throw new Error("无法解析裁判模型");
    }

    if (!configuredModels) {
        throw new Error("goal 裁判模型域未初始化");
    }
    const resolved = (await configuredModels.resolveModel({
        provider: target.provider,
        model: target.model,
    })) as ResolvedJudgeModel | undefined;
    if (!resolved) {
        throw new Error(`无法加载裁判模型: ${target.provider}/${target.model}`);
    }
    if (signal?.aborted) {
        throw createAbortError(signal);
    }

    // 按模型类型分派调用路径：classifier 决策模型走原生 classify 协议（本文件内
    // 联实现，不依赖 judge 扩展）；chat 模型走 prompt 约定 JSON 的模拟路径。
    // 类型跟模型走，配置面（--judge-model / extensions.goal.judgeModel）无需声明类型。
    // 重试层差异：chat 路径经 callJudgeWithRetry 显式重试；classifier 路径的
    // 临时性错误由 pi-ai 适配器内部重试（postClassifierRequest maxRetries:2），
    // 不再叠加一层。
    if (resolved.type === "classifier") {
        return runClassifierJudgeDecision(resolved, llmJudge, lastAssistantText, sessionId, signal);
    }

    const judgePrompt = llmJudge.enabled ? llmJudge.judgePrompt : undefined;
    const systemPrompt = buildJudgeSystemPrompt(judgePrompt);
    const prompt = buildJudgeUserPrompt(lastAssistantText);

    // 仅对 directCall 阶段的临时性错误（限流/5xx/网络/超时）重试，与主循环行为对齐。
    // parseJudgeResponse 放在重试循环外：JSON 非法是确定性错误，重试只会拿到同样的烂输出。
    const text = await callJudgeWithRetry(resolved, systemPrompt, prompt, sessionId, signal);
    return parseJudgeResponse(text);
}

/**
 * classifier 裁判路径（goal 自含实现，不依赖 judge 扩展）：judgePrompt（或默认
 * 规则）映射为单个 bool 问题的判断标准，lastAssistantText 作为 state。决策模型
 * 不生成文本，无 continueMessage——goal 的既有兑底（--turn-prompt / 默认续跑
 * 消息）自动接管，本路径恒不返回 continueMessage。
 */
async function runClassifierJudgeDecision(
    resolved: ResolvedJudgeModel,
    llmJudge: LlmJudgeConfig,
    lastAssistantText: string,
    sessionId?: string,
    signal?: AbortSignal,
): Promise<JudgeDecision> {
    const judgePrompt = llmJudge.enabled ? llmJudge.judgePrompt : undefined;
    const classifyOptions =
        sessionId !== undefined || signal !== undefined
            ? {
                ...(sessionId !== undefined ? { sessionId } : {}),
                ...(signal !== undefined ? { signal } : {}),
            }
            : undefined;
    const result = await resolved.models.classify(
        resolved.model as unknown as ClassifierModel<ClassifierApi>,
        {
            // pi-ai 的 state 标注 JsonObject 但 System One wire 层原样透传——
            // string 是 TypeSafe 官方形态。
            state: lastAssistantText as unknown as JsonObject,
            questions: {
                continue: {
                    type: "bool",
                    // judgePrompt 与 chat 路径同语义约定：必须按「继续 = true」框架书写
                    //（chat 路径 buildJudgeSystemPrompt 的规则同样如此约定），两条路径极性一致。
                    // 默认规则取「未表明完成即继续」极性：末轮文本没写完成状态时不能当作
                    // 已结束，只有明确表明全部完成才允许 false。
                    instructions: judgePrompt
                        ?? "判断这条 assistant 回复之后是否还有必要继续推进：只要回复未明确表明全部工作已完成就继续（true），回复未说明完成状态也算未完成；仅当回复明确表明全部工作已完成才算 false。",
                    criteria: {
                        true: "The reply does not explicitly state that all work is complete",
                        false: "The reply explicitly states that all work is complete",
                    },
                },
            },
        },
        // pi-ai 1.8.0 新增 sessionId 可选透传（provider 侧会话亲和/缓存提示，
        // 不支持的 provider 忽略）：与 chat 路径的 sessionId 同源（goal 运行会话）；
        // signal 透传使会话中止时可立即中断分类请求
        classifyOptions,
    );

    if (result.stopReason !== "stop") {
        throw new Error(result.errorMessage ?? `classifier 裁判调用失败（stopReason=${result.stopReason}）`);
    }

    // probability 是「陈述为真」的校准概率：≥0.5 视为需要继续。决策模型不产文本，
    // continueMessage 交回 goal 的 turnPrompt 兑底链。
    const answer = result.answers.continue;
    const probability = answer?.type === "bool" ? answer.probability : undefined;
    if (probability === undefined) {
        throw new Error("classifier 裁判未返回 continue 概率");
    }
    (configuredLog?.info ?? console.info)(`[goal] classifier 裁决: continue=${probability >= 0.5}（p=${probability.toFixed(3)}）`);
    return { continue: probability >= 0.5, continueMessage: undefined };
}

async function runDirectChatCall(
    resolved: ResolvedJudgeModel,
    options: { systemPrompt: string; prompt: string; sessionId?: string; timeoutMs: number; signal?: AbortSignal },
): Promise<string> {
    const chatModel = resolved.model;
    const thinkingLevel = configuredModels?.resolveDefaultThinkingLevel(chatModel.provider, chatModel.id) ?? "off";
    const directModel = (configuredModels?.resolveDirectCallModel({
        model: chatModel,
        thinkingLevel,
    }) as Model<Api> | undefined) ?? chatModel;

    const controller = new AbortController();
    const timeoutMessage = `AI call timed out after ${options.timeoutMs}ms`;
    let cleanup = () => {};
    if (options.signal) {
        if (options.signal.aborted) {
            controller.abort();
        } else {
            const onAbort = () => controller.abort();
            options.signal.addEventListener("abort", onAbort, { once: true });
            cleanup = () => options.signal!.removeEventListener("abort", onAbort);
        }
    }
    const timer = setTimeout(() => controller.abort(new Error(timeoutMessage)), options.timeoutMs);
    timer.unref?.();

    try {
        const eventStream = resolved.models.streamSimple(
            directModel,
            {
                systemPrompt: options.systemPrompt,
                messages: [{ role: "user", content: options.prompt, timestamp: Date.now() }],
            },
            {
                reasoning: (thinkingLevel !== "off" ? thinkingLevel : undefined) as ThinkingLevel | undefined,
                ...(options.sessionId ? { sessionId: options.sessionId } : {}),
                signal: controller.signal,
            },
        );
        let text = "";
        for await (const event of eventStream) {
            if (event.type === "text_delta") {
                text += event.delta;
            } else if (event.type === "error") {
                if (options.signal?.aborted) throw new Error("AI call aborted");
                if (controller.signal.aborted) throw new Error(timeoutMessage);
                throw new Error(event.error?.errorMessage || "AI call failed");
            }
        }
        return text;
    } catch (error) {
        if (options.signal?.aborted) throw new Error("AI call aborted");
        if (controller.signal.aborted) throw new Error(timeoutMessage);
        throw error;
    } finally {
        clearTimeout(timer);
        cleanup();
    }
}

async function callJudgeWithRetry(
    resolved: ResolvedJudgeModel,
    systemPrompt: string,
    prompt: string,
    sessionId?: string,
    signal?: AbortSignal,
): Promise<string> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= JUDGE_MAX_RETRIES; attempt += 1) {
        if (signal?.aborted) {
            throw createAbortError(signal);
        }
        try {
            return await runDirectChatCall(resolved, {
                systemPrompt,
                prompt,
                sessionId,
                timeoutMs: 60_000,
                ...(signal ? { signal } : {}),
            });
        } catch (error) {
            if (signal?.aborted) {
                throw error;
            }
            const message = error instanceof Error ? error.message : String(error);
            if (attempt >= JUDGE_MAX_RETRIES || !isRetryableErrorMessage(message)) {
                throw error;
            }
            lastError = error;
            (configuredLog?.warn ?? console.warn)(`[goal] judge 临时失败，重试 ${attempt + 1}/${JUDGE_MAX_RETRIES}: ${message}`);
            await sleep(JUDGE_RETRY_BASE_DELAY_MS * 2 ** attempt, signal);
        }
    }
    throw lastError ?? new Error("judge 调用失败");
}
