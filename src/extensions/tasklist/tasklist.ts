// 工具定义：schema、execute（reducer + durable doc 提交 + 快照信封）。
// 状态真相：会话级文档 tasklist.state.session（latest + fork:"initial"，锚定源
// 会话，见 TasklistSessionDoc）——切分支/重试不随分支漂移，跨进程重启经 storage
// 恢复；不参与 rewind 回放（会话级语义下会话工作步骤不随 rewind 回滚）。
import { Type } from "typebox";
import { defineDoc, type ToolRegistration } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	encodeSessionId,
	type ExtensionContext,
	type ExtensionEventSource,
} from "@seedagent/sdk";
import { applyTaskMutation, type TaskAction } from "./state-reducer.js";
import type { TaskState } from "./state.js";

export const TOOL_NAME = "tasklist";
export const TASKLIST_STATE_EVENT = "ext.tasklist_state";

// 使用规约（7 条）：durable 体系 description 是唯一进入模型工具面的通道，
// 规约并入其中。措辞约定：本扩展只说「步骤/工作」，不说「任务」——「任务清单」
// 一词留给外部待办类扩展，避免模型面语义撞车。导出供 tasklist.test.ts 逐字钉住。
export const TASKLIST_GUIDELINES: string[] = [
	"仅用于追踪你自己即将执行的多步骤工作（3 步以上）：开工前拆成步骤、随做随更新。单个简单请求或纯对话不要用；用户要求记待办、设提醒或操作外部待办应用时，不要用 `tasklist`。",
	"开始做某个步骤之前，先把它标为 in_progress。干完立刻标 completed——绝不攒批补标。同一时刻只允许一个步骤处于 in_progress。",
	"测试没通过、实现不完整、或还有未解决的错误时，绝不把步骤标为 completed——保持 in_progress，并为阻塞项新建一个步骤。",
	"步骤状态是 4 态状态机：pending → in_progress → completed，外加 deleted 墓碑。标 in_progress 时要传 activeForm（现在进行时短语，如\"正在调研现有方案\"）。",
	"改状态用 update 并带步骤 id 和目标状态，例如 `{\"action\":\"update\",\"id\":3,\"status\":\"completed\"}` 或 `{\"action\":\"update\",\"id\":3,\"status\":\"in_progress\",\"activeForm\":\"正在写测试\"}`。status 是触发状态变更的字段；update 不带任何可变字段会被拒绝。",
	"list 默认隐藏墓碑（已删除）步骤；传 includeDeleted:true 可见。传 status 可只看单一状态。",
	"subject 必须简短、祈使句（如“调研现有方案”）；description 放长篇细节。activeForm 是 in_progress 期间显示的现在进行时标签。",
];

const TasklistParamsSchema = Type.Object({
	action: Type.String({ enum: ["create", "update", "list", "get", "delete", "clear"], description: "动作。" }),
	subject: Type.Optional(Type.String({ description: "create 必填：短祈使句标题。" })),
	description: Type.Optional(Type.String({ description: "长篇细节，可选。" })),
	activeForm: Type.Optional(Type.String({ description: "in_progress 期间显示的现在进行时标签；create 可预填（pending 期间不显示），update 时刷新。空白会被拒绝。" })),
	id: Type.Optional(Type.Number({ description: "update/get/delete 必填：步骤 id。" })),
	status: Type.Optional(Type.String({ enum: ["pending", "in_progress", "completed", "deleted"], description: "update 的目标状态；list 的过滤状态（status:\"deleted\" 时自动可见墓碑）。create 仅接受 pending 或不传。" })),
	includeDeleted: Type.Optional(Type.Boolean({ description: "list 是否包含墓碑步骤，默认 false。" })),
});

/** 会话级文档载荷：在纯 TaskState 外携带单调递增 rev，供客户端抵御同轮并发乱序 settle 的旧快照覆盖。 */
export type TasklistSessionState = TaskState & {
	/** 单调变更序号（历史旧档缺省视作 0；clear 亦递增不归零）。 */
	rev?: number;
	/** clear 重置代际（仅 clear 递增，供客户端准确区分 clear 与逐条 delete 全部步骤）。 */
	clearEpoch?: number;
};

/**
 * 会话级文档（latest + fork:"initial"）：会话工作步骤锚定源会话——切分支/重试后
 * 会话工作步骤不随分支漂移（用户心智：步骤清单是「对这次工作的委托」，重试不该让步骤
 * 消失/回滚）。scope 传源会话 id（ownerSessionId 归属章反查，见 seed-docs.ts
 * resolveSessionScopeId）；fork:"initial" 保证 fork 不复制，单一权威。
 */
export const TasklistSessionDoc = defineDoc<TasklistSessionState>({
	kind: "tasklist.state.session",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ tasks: [], nextId: 1 }),
	// 上游 1.4.0 起 checkpointWhen 必填：随工具调用反复重写，每 64 个 delta 写一次
	// 完整基线，delta 链长有界（上游 codemode store 同款策略）。
	checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 64,
});

export function createTasklistEventSource(ctx: ExtensionContext): ExtensionEventSource {
	return {
		ownerExtensionId: "tasklist",
		events: [TASKLIST_STATE_EVENT],
		snapshot: async (_agentId, sessionId) => {
			if (!sessionId) return undefined;
			try {
				const state = await ctx.sessions.withSessionDocs<TasklistSessionState | undefined>(
					sessionId,
					async (harness, convId) => {
						const scopeId = await ctx.sessions.resolveSessionScopeId(harness, convId, BACKGROUND_CONTEXT);
						return await harness.snapshot(TasklistSessionDoc, scopeId, BACKGROUND_CONTEXT);
					},
				);
				if (!state) return undefined;
				const tasks = Array.isArray(state.tasks) ? state.tasks : [];
				const nextId = typeof state.nextId === "number" && Number.isSafeInteger(state.nextId) && state.nextId >= 1 ? state.nextId : 1;
				const rev = typeof state.rev === "number" && Number.isSafeInteger(state.rev) && state.rev >= 0 ? state.rev : 0;
				const clearEpoch = typeof state.clearEpoch === "number" && Number.isSafeInteger(state.clearEpoch) && state.clearEpoch >= 0 ? state.clearEpoch : 0;
				if (tasks.length === 0 && rev === 0 && clearEpoch === 0) return undefined;
				return [{
					event: TASKLIST_STATE_EVENT,
					data: { tasks, nextId, rev, clearEpoch, authoritative: true },
				}];
			} catch {
				return undefined;
			}
		},
	};
}

/**
 * durable 工具注册：execute 在 ToolExecutionApi.commit 内读改写 TasklistSessionDoc。
 */
export function buildTasklistToolRegistration(ctx: ExtensionContext): ToolRegistration {
	return {
		name: TOOL_NAME,
		description: [
			"追踪你（模型）自己当前会话内的多步骤执行进度（会话工作步骤）：研究、设计、实现这类工作。本工具只记录你自己的执行步骤，不替用户记事——用户要求创建待办事项、提醒，或要操作外部待办应用（微软 To Do 等）时，不要用本工具。动作：create（新建步骤）、update（修改状态/字段）、list（列出全部步骤，可按状态过滤）、get（查看单个步骤详情）、delete（墓碑删除）、clear（清空重置）。状态机：pending → in_progress → completed，外加 deleted 墓碑。",
			...TASKLIST_GUIDELINES.map((g, i) => `${i + 1}. ${g}`),
		].join("\n"),
		parameters: TasklistParamsSchema,
		// 1.11.0 subject 声明：codemode 嵌套调用 details.calls 显示作用对象（动作 + 步骤 id/标题）
		subject: (args: { action: string; id?: number; subject?: string }) => ({
			action: args.action,
			...(args.id !== undefined ? { id: args.id } : {}),
			...(args.subject !== undefined ? { subject: args.subject } : {}),
		}),

		async execute(args, api, context) {
			const params = args as { action: TaskAction };
			// 会话级：文档 scope 锚定源会话（切分支不漂移）
			const scopeId = await ctx.sessions.resolveSessionScopeId(api, api.conversationId, context);
			const isReadOnly = params.action === "list" || params.action === "get";
			const { result: outcome, rev, clearEpoch } = isReadOnly
				? await (async () => {
					// 只读动作直接走 api.snapshot，免开写事务且避免为空会话创建文档
					const doc = await api.snapshot(TasklistSessionDoc, scopeId, context);
					const state: TaskState = {
						tasks: Array.isArray(doc?.tasks) ? doc.tasks.map((t) => ({ ...t })) : [],
						nextId:
							typeof doc?.nextId === "number" && Number.isSafeInteger(doc.nextId) && doc.nextId >= 1
								? doc.nextId
								: 1,
					};
					const currentRev =
						typeof doc?.rev === "number" && Number.isSafeInteger(doc.rev) && doc.rev >= 0 ? doc.rev : 0;
					const currentClearEpoch =
						typeof doc?.clearEpoch === "number" && Number.isSafeInteger(doc.clearEpoch) && doc.clearEpoch >= 0
							? doc.clearEpoch
							: 0;
					return {
						result: applyTaskMutation(state, params),
						rev: currentRev,
						clearEpoch: currentClearEpoch,
					};
				})()
				: await api.commit(async (tx) => {
					const doc = await tx.doc(TasklistSessionDoc, scopeId);
					// Draft 读写间做防别名拷贝（store.commit 同款防御）
					const state: TaskState = { tasks: doc.tasks.map((t) => ({ ...t })), nextId: doc.nextId };
					const currentRev =
						typeof doc.rev === "number" && Number.isSafeInteger(doc.rev) && doc.rev >= 0 ? doc.rev : 0;
					const currentClearEpoch =
						typeof doc.clearEpoch === "number" && Number.isSafeInteger(doc.clearEpoch) && doc.clearEpoch >= 0
							? doc.clearEpoch
							: 0;
					const result = applyTaskMutation(state, params);
					let nextRev = currentRev;
					let nextClearEpoch = currentClearEpoch;
					if (result.kind === "ok") {
						nextRev = currentRev + 1;
						if (params.action === "clear") {
							nextClearEpoch = currentClearEpoch + 1;
						}
						doc.tasks = result.state.tasks.map((t) => ({ ...t }));
						doc.nextId = result.state.nextId;
						doc.rev = nextRev;
						doc.clearEpoch = nextClearEpoch;
					}
					return { result, rev: nextRev, clearEpoch: nextClearEpoch };
				}, context);

			if (outcome.kind === "ok") {
				const tasksCopy = outcome.state.tasks.map((t) => ({ ...t }));
				if (!isReadOnly) {
					const agentId = await ctx.sessions.readAgentId(api, context);
					if (agentId) {
						const sidScope = await ctx.sessions.resolveSessionScopeId(api, scopeId, context);
						const sid = encodeSessionId(agentId, sidScope);
						const payload = {
							tasks: tasksCopy,
							nextId: outcome.state.nextId,
							rev,
							clearEpoch,
							action: params.action,
						};
						ctx.events.emit(sid, TASKLIST_STATE_EVENT, payload);
						try {
							ctx.events.broadcast({
								sessionId: sid,
								event: TASKLIST_STATE_EVENT,
								data: payload,
							});
						} catch {
							// best effort：SSE 与 attach 快照线兜底
						}
					}
				}
				return {
					output: [{ type: "text", text: outcome.contentText }],
					details: {
						action: params.action,
						params: args,
						tasks: tasksCopy,
						nextId: outcome.state.nextId,
						rev,
					} as Record<string, unknown> as import("@earendil-works/chord/json").JsonValue,
				};
			}
			// 错误带内返回：模型可读可自纠；details 不带 tasks（客户端提取器自然跳过）。
			return {
				output: [{ type: "text", text: `Error: ${outcome.error}` }],
				isError: true,
				details: { action: params.action, params: args, error: outcome.error } as Record<string, unknown> as import("@earendil-works/chord/json").JsonValue,
			};
		},
	};
}
