import { describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "@seedagent/sdk";
import { buildTasklistToolRegistration, TasklistSessionDoc, TOOL_NAME, TASKLIST_GUIDELINES } from "@/extensions/tasklist/tasklist.js";

function makeCtx(): ExtensionContext {
	return {
		id: "tasklist",
		log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
		sessions: {
			resolveSessionScopeId: async (_api: unknown, convId: number) => convId,
			readAgentId: async () => "default",
		},
		events: { emit: vi.fn() },
	} as unknown as ExtensionContext;
}

/** 最小 ToolExecutionApi 桩：commit 直接落在内存文档（防别名拷贝同生产语义）。 */
function fakeApi(conversationId = 1) {
	let state: { tasks: Array<Record<string, unknown>>; nextId: number; rev?: number } = { tasks: [], nextId: 1 };
	const doc = {
		get tasks() {
			return state.tasks;
		},
		set tasks(value: Array<Record<string, unknown>>) {
			state.tasks = value;
		},
		get nextId() {
			return state.nextId;
		},
		set nextId(value: number) {
			state.nextId = value;
		},
		get rev() {
			return state.rev;
		},
		set rev(value: number | undefined) {
			state.rev = value;
		},
	};
	const context = { abortSignal: undefined, value: () => undefined, toString: () => "tasklist-test" };
	let commits = 0;
	const api = {
		conversationId,
		callId: "tc",
		snapshot: async (token: unknown) =>
			token === TasklistSessionDoc ? { ...state, tasks: state.tasks.map((t) => ({ ...t })) } : undefined,
		commit: async (change: (tx: unknown) => unknown) => {
			commits += 1;
			return change({ doc: async () => (token => doc)(TasklistSessionDoc) });
		},
	};
	return { api: api as never, context: context as never, read: () => state, commitCount: () => commits };
}

function tool() {
	return buildTasklistToolRegistration(makeCtx());
}

describe("tasklist tool", () => {
	it("注册名为 tasklist 的工具，规约并入 description 进入模型工具面（7 条）", () => {
		expect(TASKLIST_GUIDELINES).toHaveLength(7);
		// 零残留守卫：本扩展与外部待办类工具（任务清单）彻底分家，措辞只用「步骤/工作」，
		// 旧名 todo 与「任务」字样都不得再出现
		expect(TASKLIST_GUIDELINES.join("\n")).not.toContain("todo");
		expect(TASKLIST_GUIDELINES.join("\n")).not.toContain("任务");
		expect(TASKLIST_GUIDELINES.join("\n")).not.toContain("blockedBy");
		// update_plan 已从系统移除，规约不得再引导模型去找它
		expect(TASKLIST_GUIDELINES.join("\n")).not.toContain("update_plan");
		expect(tool().description).toContain("会话工作步骤");
		// 负向围栏必须存在：防止描述被改宽后「待办/任务清单」类请求又落回本工具
		expect(tool().description).toContain("不替用户记事");
		expect(tool().description).toContain("待办事项");
		// description 与 schema 参数描述都独立进入模型工具面，同守措辞约定
		expect(tool().description).not.toContain("任务");
		expect(JSON.stringify(tool().parameters)).not.toContain("任务");
		// 逐字样本钉住（反引号/弯引号曾被抹平为纯文本）：措辞回归会静默通过
		expect(TASKLIST_GUIDELINES[0]).toContain("不要用 `tasklist`。");
		expect(TASKLIST_GUIDELINES[4]).toContain("`{\"action\":\"update\",\"id\":3,\"status\":\"completed\"}`");
		expect(TASKLIST_GUIDELINES[6]).toContain("“调研现有方案”");
		// durable 体系 description 是唯一进入模型的通道：规约必须逐条并入
		for (const g of TASKLIST_GUIDELINES) {
			expect(tool().description).toContain(g);
		}
		// durable 注册面：同名；不得声明 executionMode:sequential（否则含它的整轮工具调用被 pi-durable
		// 转串行——并行 subagent 排队等前一个跑完；execute 已在 api.commit 内串行 read-modify-write）
		expect(tool().name).toBe(TOOL_NAME);
		expect(tool().executionMode).toBeUndefined();
	});

	it("execute：create 成功 → content 摘要 + details 全量快照", async () => {
		const h = fakeApi();
		const result = await tool().execute({ action: "create", subject: "A" }, h.api, h.context);
		expect(result.isError).toBeFalsy();
		expect(result.output[0].text).toBe("Created #1: A (pending)");
		expect(result.details).toEqual({
			action: "create",
			params: { action: "create", subject: "A" },
			tasks: [{ id: 1, subject: "A", status: "pending" }],
			nextId: 2,
			rev: 1,
		});
		// 文档已落（durable doc 写回）
		expect(h.read()).toEqual({ tasks: [{ id: 1, subject: "A", status: "pending" }], nextId: 2, rev: 1 });
	});

	it("execute：错误带内返回（isError + details.error），不产生快照", async () => {
		const h = fakeApi();
		const result = await tool().execute({ action: "create", subject: "" }, h.api, h.context);
		expect(result.isError).toBe(true);
		expect(result.output[0].text).toBe("Error: subject required for create");
		expect((result.details as Record<string, unknown>).error).toBe("subject required for create");
		expect((result.details as Record<string, unknown>).tasks).toBeUndefined();
		// 失败事务不落文档
		expect(h.read().tasks).toEqual([]);
	});

	it("execute：create 可预填 activeForm（模型常把开工标签并入 create 的回归）", async () => {
		const h = fakeApi();
		const result = await tool().execute({ action: "create", subject: "A", activeForm: "正在做 A" }, h.api, h.context);
		expect(result.isError).toBeFalsy();
		expect(result.output[0].text).toBe("Created #1: A (pending)");
		expect((result.details as { tasks: Array<Record<string, unknown>> }).tasks).toEqual([
			{ id: 1, subject: "A", status: "pending", activeForm: "正在做 A" },
		]);
	});

	it("execute：per-conversation 隔离（同进程两个会话计数独立）", async () => {
		const s1 = fakeApi(1);
		const s2 = fakeApi(2);
		await tool().execute({ action: "create", subject: "A" }, s1.api, s1.context);
		const r2 = await tool().execute({ action: "create", subject: "B" }, s2.api, s2.context);
		expect(r2.output[0].text).toBe("Created #1: B (pending)");
	});

	it("execute：list/get 只读走 snapshot 不触发 commit 写事务", async () => {
		const h = fakeApi();
		await tool().execute({ action: "create", subject: "A" }, h.api, h.context);
		expect(h.commitCount()).toBe(1);
		const listed = await tool().execute({ action: "list" }, h.api, h.context);
		expect(listed.isError).toBeFalsy();
		expect((listed.details as { rev?: number }).rev).toBe(1);
		// list 前 nextId 已是 2（create 落档）；再执行 list/get 不改文档也不触发 commit
		const before = JSON.stringify(h.read());
		const got = await tool().execute({ action: "get", id: 1 }, h.api, h.context);
		expect(got.isError).toBeFalsy();
		expect(JSON.stringify(h.read())).toBe(before);
		expect(h.commitCount()).toBe(1);
	});

	it("execute：rev 跨 create/update/clear 严格单调递增（clear 不归零，防并发乱序 settle 旧快照覆盖）", async () => {
		const h = fakeApi();
		const r1 = await tool().execute({ action: "create", subject: "A" }, h.api, h.context);
		const r2 = await tool().execute({ action: "update", id: 1, status: "completed" }, h.api, h.context);
		const r3 = await tool().execute({ action: "clear" }, h.api, h.context);
		const r4 = await tool().execute({ action: "create", subject: "B" }, h.api, h.context);
		expect((r1.details as { rev?: number }).rev).toBe(1);
		expect((r2.details as { rev?: number }).rev).toBe(2);
		expect((r3.details as { rev?: number }).rev).toBe(3);
		expect((r4.details as { rev?: number }).rev).toBe(4);
	});
});
