// 纯 reducer：接受当前快照与动作参数，返回新快照 + 人读摘要，或带内错误。
// 错误路径绝不改动传入状态 —— 调用方（工具 execute）只在 ok 时 commit。
import { MAX_TASKS, freshState, isTransitionValid, type Task, type TaskState, type TaskStatus } from "./state.js";

// 便捷 re-export：测试与调用方可统一从本模块导入
export { freshState } from "./state.js";

export type TaskAction = "create" | "update" | "list" | "get" | "delete" | "clear";

export interface TaskMutationParams {
	action: TaskAction;
	subject?: string;
	description?: string;
	activeForm?: string;
	id?: number;
	status?: TaskStatus;
	includeDeleted?: boolean;
}

export type MutationOutcome =
	| { kind: "ok"; state: TaskState; contentText: string }
	| { kind: "error"; state: TaskState; error: string };

const ok = (state: TaskState, contentText: string): MutationOutcome => ({ kind: "ok", state, contentText });
const fail = (state: TaskState, error: string): MutationOutcome => ({ kind: "error", state, error });

function formatTaskLine(t: Task): string {
	const active = t.status === "in_progress" && t.activeForm ? ` (${t.activeForm})` : "";
	return `[${t.status}] #${t.id} ${t.subject}${active}`;
}

export function applyTaskMutation(current: TaskState, params: TaskMutationParams): MutationOutcome {
	switch (params.action) {
		case "create": {
			// 参数类错误先于容量错误：模型改参数即可自纠，容量错误需要重规划
			const subject = params.subject?.trim();
			if (!subject) return fail(current, "subject required for create");
			// 写入侧同守上限（含墓碑：delete 不释放容量，需 clear 重置）
			if (current.tasks.length >= MAX_TASKS)
				return fail(current, `step list is full (max ${MAX_TASKS} steps; tombstones count too, use clear to reset)`);
			// create 恒为 pending：对非 pending status 带内报错，且明确「步骤未创建」——
			// 否则模型会按错误提示直接 update 不存在的 id（2026-09-15 真实事故：5 连败后
			// update #1 → not found → 弃用工具）。activeForm 则接受并预填：它只是标签，
			// pending 期间客户端渲染层不显示（面板只对 in_progress 渲染），无误导风险。
			if (params.status !== undefined && params.status !== "pending") {
				return fail(
					current,
					"create always starts as pending; the step was NOT created — retry create without status, then use update to set status",
				);
			}
			const task: Task = { id: current.nextId, subject, status: "pending" };
			if (params.description !== undefined) task.description = params.description;
			if (params.activeForm !== undefined) {
				// 与 update 同强度：空白 activeForm 渲染近空行且模型收到成功摘要无法察觉
				const trimmed = params.activeForm.trim();
				if (!trimmed) return fail(current, "activeForm cannot be blank");
				task.activeForm = trimmed;
			}
			const next: TaskState = { tasks: [...current.tasks, task], nextId: current.nextId + 1 };
			return ok(next, `Created #${task.id}: ${subject} (pending)`);
		}

		case "update": {
			if (params.id === undefined) return fail(current, "id required for update");
			const task = current.tasks.find((t) => t.id === params.id);
			if (!task) return fail(current, `#${params.id} not found`);
			if (task.status === "deleted") return fail(current, `#${params.id} is already deleted`);

			const hasField =
				params.subject !== undefined ||
				params.description !== undefined ||
				params.activeForm !== undefined ||
				params.status !== undefined;
			if (!hasField) {
				return fail(
					current,
					"update requires at least one mutable field: subject, description, activeForm, or status",
				);
			}

			// 同状态 update 视为 no-op：让模型知道没变化，而不是误以为发生了转换。
			if (params.status !== undefined && params.status === task.status) {
				const onlyStatus =
					params.subject === undefined && params.description === undefined && params.activeForm === undefined;
				if (onlyStatus) {
					return ok(
						current,
						`No change: #${task.id} already matches the requested values (status: ${task.status})`,
					);
				}
			}

			if (params.status !== undefined && !isTransitionValid(task.status, params.status)) {
				return fail(current, `illegal transition ${task.status} → ${params.status}`);
			}

			const prevStatus = task.status;
			const updated: Task = { ...task };
			if (params.subject !== undefined) {
				const trimmed = params.subject.trim();
				// 与 create 同强度：空白标题会渲染出空行且模型收到成功摘要无法察觉
				if (!trimmed) return fail(current, "subject cannot be blank");
				updated.subject = trimmed;
			}
			if (params.description !== undefined) updated.description = params.description;
			if (params.activeForm !== undefined) {
				// 与 subject 同强度：空白 activeForm 渲染近空行且模型收到成功摘要无法察觉
				const trimmed = params.activeForm.trim();
				if (!trimmed) return fail(current, "activeForm cannot be blank");
				updated.activeForm = trimmed;
			}
			if (params.status !== undefined) updated.status = params.status;

			const tasks = current.tasks.map((t) => (t.id === updated.id ? updated : t));
			const next: TaskState = { tasks, nextId: current.nextId };
			const contentText =
				params.status !== undefined && params.status !== prevStatus
					? `Updated #${task.id} (${prevStatus} → ${params.status})`
					: `Updated #${task.id}`;
			return ok(next, contentText);
		}

		case "list": {
			// status 过滤显式指定 deleted 时隐式放行墓碑：否则该组合恒空，与用户意图自相矛盾。
			const includeDeleted = params.includeDeleted || params.status === "deleted";
			const visible = current.tasks.filter(
				(t) => (includeDeleted || t.status !== "deleted") && (!params.status || t.status === params.status),
			);
			const contentText = visible.length === 0 ? "No steps" : visible.map(formatTaskLine).join("\n");
			return ok(current, contentText);
		}

		case "get": {
			if (params.id === undefined) return fail(current, "id required for get");
			const task = current.tasks.find((t) => t.id === params.id);
			if (!task) return fail(current, `#${params.id} not found`);
			const lines = [`#${task.id} ${task.subject} (${task.status})`];
			// get 有意不按 status 门控 activeForm（与 formatTaskLine 的 in_progress 门控不同）：
			// 这是模型可见输出，供其确认预填已落地；首行已显式标注当前状态，无误导面。
			if (task.activeForm) lines.push(`  activeForm: ${task.activeForm}`);
			if (task.description) lines.push(`  description: ${task.description}`);
			return ok(current, lines.join("\n"));
		}

		case "delete": {
			if (params.id === undefined) return fail(current, "id required for delete");
			const task = current.tasks.find((t) => t.id === params.id);
			if (!task) return fail(current, `#${params.id} not found`);
			if (task.status === "deleted") return fail(current, `#${params.id} is already deleted`);
			// 墓碑而非移除：历史 list/get 引用仍可解析，重放语义稳定。
			const tasks = current.tasks.map((t) => (t.id === task.id ? { ...t, status: "deleted" as const } : t));
			return ok({ tasks, nextId: current.nextId }, `Deleted #${task.id}: ${task.subject}`);
		}

		case "clear": {
			// 只统计活步骤：墓碑对模型不可见，计入会虚报（如刚 delete 过就多报）。
			const count = current.tasks.filter((t) => t.status !== "deleted").length;
			return ok(freshState(), `Cleared ${count} ${count === 1 ? "step" : "steps"}`);
		}

		default: {
			// schema 校验（pi validateToolArguments）挡住常规脏值；此分支兜住绕过 schema 的直接调用，
			// 否则返回 undefined 会在 execute 层炸成 TypeError，击穿「错误带内返回」。
			return fail(current, `unknown action: ${String((params as { action?: unknown }).action)}`);
		}
	}
}
