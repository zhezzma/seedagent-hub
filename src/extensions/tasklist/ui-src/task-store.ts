import { computed, ref } from "vue";

export interface TaskBarTask {
	id: number;
	subject: string;
	description?: string;
	activeForm?: string;
	status: "pending" | "in_progress" | "completed" | "deleted";
}

interface TaskBarPanelMemory {
	seen: number[];
	dismissed: boolean;
	clearEpoch?: number;
}

interface SessionTaskSnapshot {
	tasks: TaskBarTask[];
	rev: number;
	nextId?: number;
	clearEpoch?: number;
}

export interface TaskSnapshotPayload {
	tasks?: unknown;
	rev?: unknown;
	nextId?: unknown;
	clearEpoch?: unknown;
	action?: unknown;
	authoritative?: unknown;
}

const VALID_STATUSES = new Set<string>(["pending", "in_progress", "completed", "deleted"]);

function sanitizeTasks(raw: unknown): TaskBarTask[] | null {
	if (!Array.isArray(raw)) return null;
	const out: TaskBarTask[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object" || Array.isArray(item)) return null;
		const rec = item as Record<string, unknown>;
		if (
			typeof rec.id !== "number"
			|| !Number.isSafeInteger(rec.id)
			|| rec.id <= 0
			|| typeof rec.subject !== "string"
			|| typeof rec.status !== "string"
			|| !VALID_STATUSES.has(rec.status)
		) {
			return null;
		}
		out.push({
			id: rec.id,
			subject: rec.subject,
			...(typeof rec.description === "string" ? { description: rec.description } : {}),
			...(typeof rec.activeForm === "string" ? { activeForm: rec.activeForm } : {}),
			status: rec.status as TaskBarTask["status"],
		});
	}
	return out;
}

function parseNonNegInt(val: unknown): number | undefined {
	return typeof val === "number" && Number.isSafeInteger(val) && val >= 0 ? val : undefined;
}

const MAX_CACHED_SESSIONS = 64;
const PANEL_STORAGE_KEY = "taskbar-panel:v2";
const LEGACY_PANEL_PREFIX = "taskbar-panel:";

function parseTaskBarPanelMemory(raw: unknown): TaskBarPanelMemory | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const rec = raw as Record<string, unknown>;
	if (!Array.isArray(rec.seen)) return null;
	const clearEpoch = parseNonNegInt(rec.clearEpoch);
	return {
		seen: rec.seen.filter((n): n is number => typeof n === "number" && Number.isSafeInteger(n)),
		dismissed: !!rec.dismissed,
		...(clearEpoch !== undefined ? { clearEpoch } : {}),
	};
}

/**
 * 读取聚合记忆字典。返回 `undefined` 为哨兵：localStorage 存在 raw 但解析失败（非法 JSON /
 * 非对象）。旧 per-key 形态下坏数据只影响单个 key；单键字典下若把坏 blob 当 `{}`，下一次
 * saveMem 整体覆写会把所有会话的 seen/dismissed 记忆一次性抹掉——调用方必须遇哨兵只读不写。
 * 注意：读取本身失败（环境无 localStorage / 访问被拒）不是坏数据，仍按旧语义返回 `{}`。
 */
function readMemDict(): Record<string, TaskBarPanelMemory> | undefined {
	let raw: string | null;
	try {
		raw = localStorage.getItem(PANEL_STORAGE_KEY);
	} catch {
		return {};
	}
	if (!raw) return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw) as unknown;
	} catch {
		return undefined;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
	const out: Record<string, TaskBarPanelMemory> = {};
	for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
		const mem = parseTaskBarPanelMemory(v);
		if (mem) out[k] = mem;
	}
	return out;
}

let corruptMemWarned = false;
/** 损坏 blob 上放弃写入时留痕（进程内仅一次，避免高频 applySnapshot 刷屏）。 */
function warnCorruptMemOnce(): void {
	if (corruptMemWarned) return;
	corruptMemWarned = true;
	console.warn(`[taskbar-panel] persisted memory blob "${PANEL_STORAGE_KEY}" is corrupt; keeping it untouched and skipping writes`);
}

function writeMemDict(dict: Record<string, TaskBarPanelMemory>): boolean {
	try {
		localStorage.setItem(PANEL_STORAGE_KEY, JSON.stringify(dict));
		return true;
	} catch {
		return false;
	}
}

function trimMemDict(dict: Record<string, TaskBarPanelMemory>): void {
	const keys = Object.keys(dict);
	const overflow = keys.length - MAX_CACHED_SESSIONS;
	for (let i = 0; i < overflow; i++) {
		delete dict[keys[i]!];
	}
}

function loadMem(key: string): TaskBarPanelMemory {
	if (!key) return { seen: [], dismissed: false };
	try {
		const dict = readMemDict();
		// 损坏 blob：只读不写（不覆写、不迁移 legacy key），按无记忆处理
		if (dict === undefined) return { seen: [], dismissed: false };
		if (Object.hasOwn(dict, key)) {
			const hit = dict[key]!;
			delete dict[key];
			dict[key] = hit;
			writeMemDict(dict);
			return { ...hit, seen: [...hit.seen] };
		}
		const legacyKey = LEGACY_PANEL_PREFIX + key;
		if (legacyKey !== PANEL_STORAGE_KEY) {
			const legacyRaw = localStorage.getItem(legacyKey);
			if (legacyRaw) {
				const migrated = parseTaskBarPanelMemory(JSON.parse(legacyRaw));
				if (migrated) {
					delete dict[key];
					dict[key] = migrated;
					trimMemDict(dict);
					if (writeMemDict(dict)) {
						localStorage.removeItem(legacyKey);
					}
					return { ...migrated, seen: [...migrated.seen] };
				}
			}
		}
	} catch {
		// ignore
	}
	return { seen: [], dismissed: false };
}

function saveMem(key: string, mem: TaskBarPanelMemory): void {
	if (!key) return;
	try {
		const dict = readMemDict();
		// 损坏 blob：放弃本次写入并保留坏 blob（绝不以残缺字典整体覆写），仅留痕一次
		if (dict === undefined) {
			warnCorruptMemOnce();
			return;
		}
		delete dict[key];
		dict[key] = { ...mem, seen: [...mem.seen] };
		trimMemDict(dict);
		const legacyKey = LEGACY_PANEL_PREFIX + key;
		if (writeMemDict(dict) && legacyKey !== PANEL_STORAGE_KEY) {
			localStorage.removeItem(legacyKey);
		}
	} catch {
		// ignore
	}
}

function filterActiveTasks(list: TaskBarTask[]): TaskBarTask[] {
	return list.filter((t) => t.status === "pending" || t.status === "in_progress" || t.status === "completed");
}

const currentSessionKey = ref("");
const snapshotsBySession = ref<Record<string, SessionTaskSnapshot>>({});
const panelMem = ref<TaskBarPanelMemory>({ seen: [], dismissed: false });
const expandRequest = ref(0);

const tasks = computed(() => {
	const key = currentSessionKey.value;
	if (!key) return [];
	return filterActiveTasks(snapshotsBySession.value[key]?.tasks ?? []);
});

const counts = computed(() => ({
	done: tasks.value.filter((t) => t.status === "completed").length,
	total: tasks.value.length,
	inProgress: tasks.value.filter((t) => t.status === "in_progress").length,
	pending: tasks.value.filter((t) => t.status === "pending").length,
}));

const inProgress = computed(() => tasks.value.find((t) => t.status === "in_progress"));
const allDone = computed(() => counts.value.total > 0 && counts.value.done === counts.value.total);
const visibleBar = computed(() => counts.value.total > 0 && !panelMem.value.dismissed);

function setSessionKey(key: string) {
	if (currentSessionKey.value === key) return;
	currentSessionKey.value = key;
	panelMem.value = loadMem(key);
}

function applySnapshot(payload: TaskSnapshotPayload, key?: string) {
	const targetKey = key || currentSessionKey.value;
	if (!targetKey || !payload || typeof payload !== "object") return;

	const nextRaw = sanitizeTasks(payload.tasks);
	if (!nextRaw) return;

	const prev = snapshotsBySession.value[targetKey];
	const parsedRev = parseNonNegInt(payload.rev);
	const authoritative = payload.authoritative === true;
	const rev = parsedRev ?? (authoritative ? 0 : (prev?.rev ?? 0));
	// 仅在流内增量事件拦截乱序旧 rev；attach / 分支切换的全量权威快照允许重锚 rev
	if (!authoritative && prev && parsedRev !== undefined && parsedRev < prev.rev) return;

	const nextId = parseNonNegInt(payload.nextId);
	const clearEpoch = parseNonNegInt(payload.clearEpoch);

	const nextMap: Record<string, SessionTaskSnapshot> = { ...snapshotsBySession.value };
	delete nextMap[targetKey];
	nextMap[targetKey] = {
		tasks: nextRaw,
		rev,
		...(nextId !== undefined ? { nextId } : {}),
		...(clearEpoch !== undefined ? { clearEpoch } : {}),
	};
	const keys = Object.keys(nextMap);
	if (keys.length > MAX_CACHED_SESSIONS) {
		let size = keys.length;
		for (const oldKey of keys) {
			if (oldKey === targetKey || oldKey === currentSessionKey.value) continue;
			delete nextMap[oldKey];
			if (--size <= MAX_CACHED_SESSIONS) break;
		}
	}
	snapshotsBySession.value = nextMap;

	const activeIds = filterActiveTasks(nextRaw).map((t) => t.id);
	const currentMem = targetKey === currentSessionKey.value ? panelMem.value : loadMem(targetKey);
	let nextMem: TaskBarPanelMemory | null = null;

	// 精确识别 clear 重置（而非逐条 delete 全部步骤或分支切换）：
	// 1) action === "clear"
	// 2) clearEpoch 递增（覆盖离线期间 clear + create 场景；无 clearEpoch 的存量记忆按 0 基线升级）
	const effectivePrevEpoch = currentMem.clearEpoch
		?? ((currentMem.seen.length > 0 || currentMem.dismissed) ? 0 : undefined);
	const wasCleared =
		payload.action === "clear"
		|| (clearEpoch !== undefined && effectivePrevEpoch !== undefined && clearEpoch > effectivePrevEpoch);

	if (wasCleared) {
		nextMem = {
			seen: activeIds,
			dismissed: false,
			...(clearEpoch !== undefined ? { clearEpoch } : {}),
		};
	} else if (activeIds.length > 0) {
		const seenSet = new Set(currentMem.seen);
		const hasNew = activeIds.some((id) => !seenSet.has(id));
		if (hasNew || (clearEpoch !== undefined && currentMem.clearEpoch === undefined)) {
			nextMem = {
				seen: hasNew ? [...new Set([...currentMem.seen, ...activeIds])] : currentMem.seen,
				dismissed: hasNew ? false : currentMem.dismissed,
				...(clearEpoch !== undefined ? { clearEpoch } : currentMem.clearEpoch !== undefined ? { clearEpoch: currentMem.clearEpoch } : {}),
			};
		}
	} else if (clearEpoch !== undefined && currentMem.clearEpoch === undefined) {
		nextMem = {
			...currentMem,
			clearEpoch,
		};
	}

	if (nextMem) {
		if (targetKey === currentSessionKey.value) {
			panelMem.value = nextMem;
		}
		saveMem(targetKey, nextMem);
	}
}

function dismiss() {
	panelMem.value = {
		...panelMem.value,
		seen: [...new Set([...panelMem.value.seen, ...tasks.value.map((t) => t.id)])],
		dismissed: true,
	};
	saveMem(currentSessionKey.value, panelMem.value);
}

function restore(): boolean {
	if (counts.value.total === 0) return false;
	panelMem.value = { ...panelMem.value, dismissed: false };
	saveMem(currentSessionKey.value, panelMem.value);
	expandRequest.value++;
	return true;
}

function reset() {
	currentSessionKey.value = "";
	snapshotsBySession.value = {};
	panelMem.value = { seen: [], dismissed: false };
}

export const taskBarStore = {
	tasks,
	counts,
	inProgress,
	allDone,
	visibleBar,
	expandRequest,
	setSessionKey,
	applySnapshot,
	dismiss,
	restore,
	reset,
};
