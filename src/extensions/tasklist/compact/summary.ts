/**
 * 压缩模型接管：beforeCompact 钩子用配置的模型产出摘要，返回 { kind: "summary", summary } 直接落盘，
 * 替代原生「会话主模型摘要」路径。对应 SoL-Pi EPR 的 reducer 模型理念——主模型
 * 干重活，压缩这种机械活交给便宜模型。
 *
 * 安全边界（两条，缺一不可）：
 * 1. 装载顺序裁决：由宿主 ExtensionRuntime.activeRecords() 按 compactPreHook 自动排序，
 *    前置副作用扩展先于 tasklist 执行，本钩子无需再手工裁决顺序。
 * 2. 错误边界分治：
 *    - 未配置专用压缩模型 → 返回 undefined，走原生摘要路径（会话主模型）；
 *    - 显式配置了专用压缩模型但 getModel() 不可解析（provider/model 已删或不存在）→
 *      直接抛出清晰错误（绝不静默偷换主模型）；
 *    - 运行期临时超时/API 报错/摘要为空 → fail-open 返回 undefined，回落原生摘要
 *      （防瞬时网络抖动卡死会话）。
 *
 * 摘要 prompt 与序列化自 pi-durable compaction.js 移植（保持与原生同形——摘要
 * 质量口径一致，模型换便宜的但输出契约不换）。
 */
import { CompactionTask, hook } from "@earendil-works/pi-durable";
import type { HookApi } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { contentText } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@seedagent/sdk";
import { readCompactModelConfig } from "./config.js";

/** 序列化文本里单条工具结果的上限（与原生 compaction.js 同值）。 */
const TOOL_RESULT_MAX_CHARS = 2000;
/** 压缩摘要请求超时（毫秒）：防上游 TCP 挂死锁住压缩流程；超时后按 fail-open 回落原生摘要。 */
export const COMPACT_SUMMARY_TIMEOUT_MS = 60_000;
/** 摘要输出 token 上限的 reserveTokens 基础。锚定 durable 默认值（settings.compaction
 * 的 reserveTokens 可被宿主调整，调整后此处静默偏离——接受：压缩模型 maxTokens 钳制
 * 偏保守仅影响摘要长度上限，不影响正确性；接宿主设置属后续优化（审核 Minor#2））。 */
const RESERVE_TOKENS = 16_384;

const SUMMARIZATION_SYSTEM_PROMPT = `You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.

Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.`;

const SUMMARIZATION_PROMPT = `The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work. If the conversation starts with an earlier summary, preserve its information and fold the newer messages into it.

Use this EXACT format:

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

function truncate(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	return `${text.slice(0, maxChars)}\n\n[... ${text.length - maxChars} more characters truncated]`;
}

/** 对话 → 纯文本 transcript（与原生 serializeConversation 同形；thinking 省略）。 */
function serializeConversation(messages: readonly Message[]): string {
	const parts: string[] = [];
	for (const message of messages) {
		if (message.role === "user") {
			const text = contentText(message.content);
			if (text.length > 0) parts.push(`[User]: ${text}`);
		} else if (message.role === "assistant") {
			const text = message.content.flatMap((content) => (content.type === "text" ? [content.text] : []));
			const calls = message.content.flatMap((content) =>
				content.type === "toolCall"
					? [
							`${content.name}(${Object.entries(content.arguments)
								.map(([key, value]) => `${key}=${JSON.stringify(value)}`)
								.join(", ")})`,
						]
					: [],
			);
			if (text.length > 0) parts.push(`[Assistant]: ${text.join("\n")}`);
			if (calls.length > 0) parts.push(`[Assistant tool calls]: ${calls.join("; ")}`);
		} else if (message.role === "toolResult") {
			const text = contentText(message.content);
			if (text.length > 0) parts.push(`[Tool result]: ${truncate(text, TOOL_RESULT_MAX_CHARS)}`);
		}
	}
	return parts.join("\n\n");
}

/** AssistantMessage → 摘要文本（仅干净 stop、带文本且无 toolCall 才认，与原生
 * summaryText 同判据——compaction.js:273「clean stop with text and no tool call」）。
 * completeSimple 无工具面实际发不出 toolCall，判据补齐为文档一致性。 */
function summaryText(message: AssistantMessage): string | undefined {
	if (message.stopReason !== "stop") return undefined;
	if (message.content.some((block) => block.type === "toolCall")) return undefined;
	const text = message.content
		.flatMap((block) => (block.type === "text" ? [block.text] : []))
		.join("\n")
		.trim();
	return text || undefined;
}

/**
 * beforeCompact 处理器：顺序由 ExtensionRuntime.activeRecords() 根据 compactPreHook 保证。
 */
async function beforeCompact(
	ctx: Pick<ExtensionContext, "config" | "log">,
	compaction: { messages: readonly Message[]; instructions?: string },
	api: HookApi,
	context: Context,
): Promise<{ kind: "summary"; summary: string } | undefined> {
	const config = readCompactModelConfig(ctx.config);
	if (!config) return undefined;

	const model = api.models.getModel(config.provider, config.model);
	if (!model) {
		const message = `[tasklist-compact] 配置的专用压缩模型不可解析: ${config.provider}/${config.model}（provider 或 model 不存在或已被删除），请前往「扩展管理 → 任务列表 → 设置」修正或取消专用压缩模型配置`;
		ctx.log.error(message);
		throw new Error(message);
	}

	try {
		const focus = compaction.instructions === undefined ? "" : `\n\nAdditional focus: ${compaction.instructions}`;
		const prompt = `<conversation>\n${serializeConversation(compaction.messages)}\n</conversation>\n\n${SUMMARIZATION_PROMPT}${focus}`;
		// 合并上游取消信号与本地超时上限，避免上游流/TCP 挂死锁住压缩流程
		const timeoutSignal = AbortSignal.timeout(COMPACT_SUMMARY_TIMEOUT_MS);
		const signal = context?.abortSignal
			? AbortSignal.any([context.abortSignal, timeoutSignal])
			: timeoutSignal;
		const message = await api.models.completeSimple(
			model,
			{
				systemPrompt: SUMMARIZATION_SYSTEM_PROMPT,
				messages: [
					{ role: "user" as const, content: [{ type: "text" as const, text: prompt }], timestamp: Date.now() },
				],
			},
			{
				maxTokens: Math.min(Math.floor(0.8 * RESERVE_TOKENS), model.maxTokens > 0 ? model.maxTokens : Number.POSITIVE_INFINITY),
				signal,
			},
		);
		const summary = summaryText(message);
		if (!summary) {
			// 上游用户主动取消时直接静默让位，不误打模型异常告警
			if (context?.abortSignal?.aborted) return undefined;
			ctx.log.warn("[tasklist-compact] 压缩模型未产出有效摘要（回落原生摘要）");
			return undefined;
		}
		ctx.log.info(
			`[tasklist-compact] 压缩模型 ${config.provider}/${config.model} 产出摘要（${summary.length} 字符，${compaction.messages.length} 条消息源）`,
		);
		return { kind: "summary", summary };
	} catch (error) {
		// 区分正常用户取消（context.abortSignal.aborted）与超时/模型故障：取消直接返回 undefined，不误报 logger.warn
		if (context?.abortSignal?.aborted) {
			return undefined;
		}
		ctx.log.warn(`[tasklist-compact] 压缩模型调用失败（回落原生摘要）: ${error}`);
		return undefined;
	}
}

/** 扩展 hook 工厂（activate(ctx) 挂载进 hooks 数组）。 */
export function createCompactionHook(ctx: Pick<ExtensionContext, "config" | "log">) {
	return hook(CompactionTask, {
		beforeCompact: (compaction: { messages: readonly Message[]; instructions?: string }, api, context) =>
			beforeCompact(ctx, compaction, api, context),
	});
}
