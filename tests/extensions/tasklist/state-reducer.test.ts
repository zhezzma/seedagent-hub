import { describe, expect, it } from "vitest";
import { applyTaskMutation, freshState } from "@/extensions/tasklist/state-reducer.js";

const ok = (r: ReturnType<typeof applyTaskMutation>) => {
	expect(r.kind).toBe("ok");
	return r as Extract<typeof r, { kind: "ok" }>;
};
const err = (r: ReturnType<typeof applyTaskMutation>) => {
	expect(r.kind).toBe("error");
	return r as Extract<typeof r, { kind: "error" }>;
};

describe("tasklist reducer", () => {
	it("create 生成 pending 步骤并推进 nextId，摘要含 id/subject/status", () => {
		const r = ok(applyTaskMutation(freshState(), { action: "create", subject: "Write the parser" }));
		expect(r.state.tasks).toEqual([{ id: 1, subject: "Write the parser", status: "pending" }]);
		expect(r.state.nextId).toBe(2);
		expect(r.contentText).toBe("Created #1: Write the parser (pending)");
	});

	it("create 拒绝空白 subject", () => {
		expect(err(applyTaskMutation(freshState(), { action: "create", subject: "  " })).error).toBe(
			"subject required for create",
		);
	});

	it("create 接受 activeForm 预填（pending 期间仅存储不渲染，消除 create+开工合并调用的失败类）", () => {
		const r = ok(applyTaskMutation(freshState(), { action: "create", subject: "A", activeForm: "正在解析" }));
		expect(r.state.tasks[0]).toMatchObject({ id: 1, subject: "A", status: "pending", activeForm: "正在解析" });
		expect(r.contentText).toBe("Created #1: A (pending)");
	});

	it("create 拒绝空白 activeForm（与 update 同强度，防成功摘要掩盖近空行）", () => {
		const r = err(applyTaskMutation(freshState(), { action: "create", subject: "A", activeForm: "   " }));
		expect(r.error).toBe("activeForm cannot be blank");
	});

	it("create 仍拒绝非 pending status，错误注明步骤未创建并引导重试（防模型误跳 update）", () => {
		const r = err(applyTaskMutation(freshState(), { action: "create", subject: "A", status: "in_progress" }));
		expect(r.error).toBe(
			"create always starts as pending; the step was NOT created — retry create without status, then use update to set status",
		);
	});

	it("回归（2026-09-15 事故序列）：create 带 activeForm 后紧接 update #1 开工全程自洽", () => {
		// 真实事故：create 带 activeForm 被 5 连拒 → 模型直接 update #1 → not found → 弃用工具。
		// 修复后同一调用序列必须一次走通。
		let s = ok(
			applyTaskMutation(freshState(), {
				action: "create",
				subject: "useChatState: compacting 状态机",
				activeForm: "实现压缩瞬态尾行状态机",
			}),
		).state;
		const r = ok(applyTaskMutation(s, { action: "update", id: 1, status: "in_progress" }));
		// 预填标签在开工后自然生效（update 只改传入字段，未传 activeForm 则保留）
		expect(r.state.tasks[0]).toMatchObject({ status: "in_progress", activeForm: "实现压缩瞬态尾行状态机" });
		expect(r.contentText).toBe("Updated #1 (pending → in_progress)");
	});

	it("create 显式传 status:\"pending\" 合法通过（仅拒绝非 pending）", () => {
		const r = ok(applyTaskMutation(freshState(), { action: "create", subject: "A", status: "pending" }));
		expect(r.contentText).toBe("Created #1: A (pending)");
	});

	it("update 状态变更：转换合法时生效，摘要含旧→新", () => {
		const s = ok(applyTaskMutation(freshState(), { action: "create", subject: "A" })).state;
		const r = ok(applyTaskMutation(s, { action: "update", id: 1, status: "in_progress", activeForm: "parsing" }));
		expect(r.state.tasks[0]).toMatchObject({ status: "in_progress", activeForm: "parsing" });
		expect(r.contentText).toBe("Updated #1 (pending → in_progress)");
	});

	it("create 在步骤数达上限时带内报错并引导 clear（墓碑占用容量）", () => {
		let s = freshState();
		for (let i = 0; i < 1000; i++) s = ok(applyTaskMutation(s, { action: "create", subject: `t${i}` })).state;
		const r = err(applyTaskMutation(s, { action: "create", subject: "overflow" }));
		expect(r.error).toBe("step list is full (max 1000 steps; tombstones count too, use clear to reset)");
		// delete 不释放容量：墓碑后 create 仍满
		s = ok(applyTaskMutation(s, { action: "delete", id: 1 })).state;
		expect(err(applyTaskMutation(s, { action: "create", subject: "x" })).error).toContain("step list is full");
		// clear 重置后恢复
		s = ok(applyTaskMutation(s, { action: "clear" })).state;
		expect(ok(applyTaskMutation(s, { action: "create", subject: "x" })).contentText).toBe("Created #1: x (pending)");
	});

	it("未知 action 带内报错（switch 兜底，防 execute 层 TypeError）", () => {
		const r = err(applyTaskMutation(freshState(), { action: "hacked" as never }));
		expect(r.error).toBe("unknown action: hacked");
	});

	it("update 拒绝空白 activeForm（渲染近空行且模型无法察觉）", () => {
		let s = ok(applyTaskMutation(freshState(), { action: "create", subject: "A" })).state;
		s = ok(applyTaskMutation(s, { action: "update", id: 1, status: "in_progress" })).state;
		const r = err(applyTaskMutation(s, { action: "update", id: 1, activeForm: "   " }));
		expect(r.error).toBe("activeForm cannot be blank");
		expect(r.state.tasks[0].activeForm).toBeUndefined();
	});

	it("update 拒绝空白 subject（与 create 同强度，防静默清空标题）", () => {
		const s = ok(applyTaskMutation(freshState(), { action: "create", subject: "A" })).state;
		const r = err(applyTaskMutation(s, { action: "update", id: 1, subject: "   " }));
		expect(r.error).toBe("subject cannot be blank");
		expect(r.state.tasks[0].subject).toBe("A"); // 错误路径不改动状态
	});

	it("update 无状态字段变更：摘要为 Updated #N", () => {
		const s = ok(applyTaskMutation(freshState(), { action: "create", subject: "A" })).state;
		const r = ok(applyTaskMutation(s, { action: "update", id: 1, description: "detail" }));
		expect(r.contentText).toBe("Updated #1");
	});

	it("update 只传相同 status：No change 且状态不变", () => {
		const s = ok(applyTaskMutation(freshState(), { action: "create", subject: "A" })).state;
		const r = ok(applyTaskMutation(s, { action: "update", id: 1, status: "pending" }));
		expect(r.contentText).toBe("No change: #1 already matches the requested values (status: pending)");
		expect(r.state.tasks[0].status).toBe("pending");
	});

	it("update 同 status + 其他可变字段：绕过 No-change、正常应用字段", () => {
		const s = ok(applyTaskMutation(freshState(), { action: "create", subject: "A" })).state;
		const r = ok(applyTaskMutation(s, { action: "update", id: 1, status: "pending", description: "detail" }));
		expect(r.contentText).toBe("Updated #1");
		expect(r.state.tasks[0]).toMatchObject({ status: "pending", description: "detail" });
		// in_progress 期间改 activeForm（面板标签刷新的真实路径）
		let s2 = ok(applyTaskMutation(s, { action: "update", id: 1, status: "in_progress", activeForm: "a" })).state;
		const r2 = ok(applyTaskMutation(s2, { action: "update", id: 1, activeForm: "b" }));
		expect(r2.state.tasks[0]).toMatchObject({ activeForm: "b", status: "in_progress" });
	});

	it("update 缺可变字段被拒", () => {
		const s = ok(applyTaskMutation(freshState(), { action: "create", subject: "A" })).state;
		expect(err(applyTaskMutation(s, { action: "update", id: 1 })).error).toContain(
			"update requires at least one mutable field",
		);
	});

	it("update 非法转换被拒且状态不变", () => {
		let s = ok(applyTaskMutation(freshState(), { action: "create", subject: "A" })).state;
		s = ok(applyTaskMutation(s, { action: "update", id: 1, status: "completed" })).state;
		const r = err(applyTaskMutation(s, { action: "update", id: 1, status: "in_progress" }));
		expect(r.error).toBe("illegal transition completed → in_progress");
	});

	it("update/get/delete 引用不存在或已删步骤被拒", () => {
		const s = freshState();
		expect(err(applyTaskMutation(s, { action: "update", id: 9, status: "completed" })).error).toBe("#9 not found");
		expect(err(applyTaskMutation(s, { action: "get", id: 1 })).error).toBe("#1 not found");
		const withTask = ok(applyTaskMutation(s, { action: "create", subject: "A" })).state;
		const deleted = ok(applyTaskMutation(withTask, { action: "delete", id: 1 })).state;
		expect(deleted.tasks[0].status).toBe("deleted"); // 墓碑保留
		expect(err(applyTaskMutation(deleted, { action: "delete", id: 1 })).error).toBe("#1 is already deleted");
	});

	it("list 默认隐藏墓碑，includeDeleted 可见，支持 status 过滤", () => {
		let s = ok(applyTaskMutation(freshState(), { action: "create", subject: "A" })).state;
		s = ok(applyTaskMutation(s, { action: "create", subject: "B" })).state;
		s = ok(applyTaskMutation(s, { action: "delete", id: 1 })).state;
		const all = ok(applyTaskMutation(s, { action: "list" }));
		expect(all.contentText).toBe("[pending] #2 B");
		s = ok(applyTaskMutation(s, { action: "update", id: 2, status: "in_progress" })).state;
		const filtered = ok(applyTaskMutation(s, { action: "list", status: "in_progress" }));
		expect(filtered.contentText).toBe("[in_progress] #2 B");
		const withTomb = ok(applyTaskMutation(s, { action: "list", includeDeleted: true }));
		expect(withTomb.contentText).toContain("#1 A");
		expect(withTomb.contentText).toContain("[deleted] #1 A");
	});

	it("list status:\"deleted\" 隐式放行墓碑（否则该组合恒空、与意图自相矛盾）", () => {
		let s = ok(applyTaskMutation(freshState(), { action: "create", subject: "A" })).state;
		s = ok(applyTaskMutation(s, { action: "delete", id: 1 })).state;
		expect(ok(applyTaskMutation(s, { action: "list", status: "deleted" })).contentText).toBe("[deleted] #1 A");
	});

	it("list 空列表返回 No steps", () => {
		expect(ok(applyTaskMutation(freshState(), { action: "list" })).contentText).toBe("No steps");
	});

	it("get 输出步骤详情", () => {
		const s = ok(applyTaskMutation(freshState(), { action: "create", subject: "A", description: "long detail" })).state;
		const r = ok(applyTaskMutation(s, { action: "get", id: 1 }));
		expect(r.contentText).toContain("#1 A (pending)");
		expect(r.contentText).toContain("long detail");
	});

	it("delete 摘要含 subject；clear 清空并重置计数", () => {
		let s = ok(applyTaskMutation(freshState(), { action: "create", subject: "A" })).state;
		s = ok(applyTaskMutation(s, { action: "create", subject: "B" })).state;
		expect(ok(applyTaskMutation(s, { action: "delete", id: 1 })).contentText).toBe("Deleted #1: A");
		s = ok(applyTaskMutation(s, { action: "delete", id: 1 })).state; // #1 落地墓碑
		const cleared = ok(applyTaskMutation(s, { action: "clear" }));
		// 墓碑（#1 已删）不计入：模型视角只清了 1 个活步骤
		expect(cleared.contentText).toBe("Cleared 1 step");
		expect(cleared.state).toEqual({ tasks: [], nextId: 1 });
	});

	it("错误路径不改动传入状态（防脏写）", () => {
		const s = freshState();
		err(applyTaskMutation(s, { action: "create", subject: "" }));
		expect(s).toEqual({ tasks: [], nextId: 1 });
	});
});
