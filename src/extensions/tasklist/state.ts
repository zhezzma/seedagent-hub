// tasklist 扩展的纯状态定义与状态机不变量。无任何 pi/运行时依赖，保持可独立测试。

export type TaskStatus = "pending" | "in_progress" | "completed" | "deleted";

export type Task = {
	id: number;
	subject: string;
	description?: string;
	/** in_progress 期间人读标签（现在进行时），客户端面板显示用 */
	activeForm?: string;
	status: TaskStatus;
}

export type TaskState = {
	tasks: Task[];
	nextId: number;
}

export const EMPTY_STATE: TaskState = { tasks: [], nextId: 1 };

/** 快照规模上限（写入与读取两侧同值，客户端 tasklist-snapshot.ts 硬编码同值并注释锚定）。 */
export const MAX_TASKS = 1000;

// 状态机：pending → in_progress → completed，deleted 为墓碑终态。
// completed 不允许复活：防模型随手重开已完成步骤。
// 用 Map 而非对象字面量：免疫原型链键（手编数据的 status:"__proto__" 会从对象字面量
// 原型链上取到 Object.prototype，使 ?? 兜底失效并导致 includes throw）。
const ALLOWED = new Map<TaskStatus, TaskStatus[]>([
	["pending", ["in_progress", "completed", "deleted"]],
	["in_progress", ["pending", "completed", "deleted"]],
	["completed", ["deleted"]],
	["deleted", []],
]);

/** 同状态转换恒合法（no-op）；否则查转换表。 */
export function isTransitionValid(from: TaskStatus, to: TaskStatus): boolean {
	// 枚举外 status（手编/旧版数据）：查无转换表即非法，不 throw，维持「错误带内返回」基调。
	return from === to || (ALLOWED.get(from)?.includes(to) ?? false);
}

// 生成全新空快照（内容恒为空态）；防别名的逐步骤拷贝由 store/commit、replay、客户端提取器各自实现。
export function freshState(): TaskState {
	return { tasks: EMPTY_STATE.tasks.map((t) => ({ ...t })), nextId: EMPTY_STATE.nextId };
}
