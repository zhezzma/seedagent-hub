import { describe, expect, it } from "vitest";
import {
	EMPTY_STATE,
	freshState,
	isTransitionValid,
	type TaskStatus,
} from "@/extensions/tasklist/state.js";

describe("tasklist state", () => {
	it("EMPTY_STATE 为空列表且 nextId=1", () => {
		expect(EMPTY_STATE).toEqual({ tasks: [], nextId: 1 });
	});

	it("freshState 返回独立副本，改动互不影响", () => {
		const a = freshState();
		const b = freshState();
		a.tasks.push({ id: 1, subject: "x", status: "pending" });
		a.nextId = 9;
		expect(b).toEqual({ tasks: [], nextId: 1 });
		expect(b.tasks).not.toBe(a.tasks);
	});

	it("状态机：合法转换通过", () => {
		expect(isTransitionValid("pending", "in_progress")).toBe(true);
		expect(isTransitionValid("pending", "completed")).toBe(true);
		expect(isTransitionValid("pending", "deleted")).toBe(true);
		expect(isTransitionValid("in_progress", "pending")).toBe(true);
		expect(isTransitionValid("in_progress", "completed")).toBe(true);
		expect(isTransitionValid("completed", "deleted")).toBe(true);
	});

	it("状态机：非法转换被拒（completed 复活、deleted 终态）", () => {
		expect(isTransitionValid("completed", "in_progress")).toBe(false);
		expect(isTransitionValid("completed", "pending")).toBe(false);
		expect(isTransitionValid("deleted", "pending")).toBe(false);
		expect(isTransitionValid("deleted", "in_progress")).toBe(false);
	});

	it("同状态转换视为合法 no-op", () => {
		expect(isTransitionValid("in_progress", "in_progress")).toBe(true);
	});

	it("枚举外 status 不 throw（手编数据防御），按非法转换处理", () => {
		expect(isTransitionValid("bogus" as TaskStatus, "pending")).toBe(false);
		expect(isTransitionValid("bogus" as TaskStatus, "bogus")).toBe(true); // 同值 no-op 早返
	});

	it("isTransitionValid 对原型链键 status 不 throw（Map 查表免疫 __proto__/toString）", () => {
		expect(isTransitionValid("__proto__" as TaskStatus, "pending")).toBe(false);
		expect(isTransitionValid("toString" as TaskStatus, "pending")).toBe(false);
	});
});
