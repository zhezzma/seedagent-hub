import { computed, ref } from "vue";

export interface GoalStatePayload {
	enabled: boolean;
	resumable: boolean;
	turnCount: number;
	maxTurns: number;
	startMessage: string;
	turnMessage: string;
	startedAt: number;
	judgeEnabled: boolean;
	judgeModel?: string;
	judgePrompt?: string;
}

interface GoalPanelMemory {
	seenStartedAt: number | null;
	dismissed: boolean;
}

const MAX_CACHED_SESSIONS = 64;
const PANEL_STORAGE_KEY = "goal-panel:v2";
const LEGACY_PANEL_PREFIX = "goal-panel:";

function parseGoalPanelMemory(raw: unknown): GoalPanelMemory | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const rec = raw as Record<string, unknown>;
	if (typeof rec.dismissed !== "boolean") return null;
	return {
		seenStartedAt: typeof rec.seenStartedAt === "number" ? rec.seenStartedAt : null,
		dismissed: rec.dismissed,
	};
}

/**
 * 读取聚合记忆字典。返回 `undefined` 为哨兵：localStorage 存在 raw 但解析失败（非法 JSON /
 * 非对象）。旧 per-key 形态下坏数据只影响单个 key；单键字典下若把坏 blob 当 `{}`，下一次
 * saveMem 整体覆写会把所有会话的 seen/dismissed 记忆一次性抹掉——调用方必须遇哨兵只读不写。
 * 注意：读取本身失败（环境无 localStorage / 访问被拒）不是坏数据，仍按旧语义返回 `{}`。
 */
function readMemDict(): Record<string, GoalPanelMemory> | undefined {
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
	const out: Record<string, GoalPanelMemory> = {};
	for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
		const mem = parseGoalPanelMemory(v);
		if (mem) out[k] = mem;
	}
	return out;
}

let corruptMemWarned = false;
/** 损坏 blob 上放弃写入时留痕（进程内仅一次，避免高频 applyState 刷屏）。 */
function warnCorruptMemOnce(): void {
	if (corruptMemWarned) return;
	corruptMemWarned = true;
	console.warn(`[goal-panel] persisted memory blob "${PANEL_STORAGE_KEY}" is corrupt; keeping it untouched and skipping writes`);
}

function writeMemDict(dict: Record<string, GoalPanelMemory>): boolean {
	try {
		localStorage.setItem(PANEL_STORAGE_KEY, JSON.stringify(dict));
		return true;
	} catch {
		return false;
	}
}

function trimMemDict(dict: Record<string, GoalPanelMemory>): void {
	const keys = Object.keys(dict);
	const overflow = keys.length - MAX_CACHED_SESSIONS;
	for (let i = 0; i < overflow; i++) {
		delete dict[keys[i]!];
	}
}

function loadMem(key: string): GoalPanelMemory {
	if (!key) return { seenStartedAt: null, dismissed: false };
	try {
		const dict = readMemDict();
		// 损坏 blob：只读不写（不覆写、不迁移 legacy key），按无记忆处理
		if (dict === undefined) return { seenStartedAt: null, dismissed: false };
		if (Object.hasOwn(dict, key)) {
			const hit = dict[key]!;
			delete dict[key];
			dict[key] = hit;
			writeMemDict(dict);
			return { ...hit };
		}
		const legacyKey = LEGACY_PANEL_PREFIX + key;
		if (legacyKey !== PANEL_STORAGE_KEY) {
			const legacyRaw = localStorage.getItem(legacyKey);
			if (legacyRaw) {
				const migrated = parseGoalPanelMemory(JSON.parse(legacyRaw));
				if (migrated) {
					delete dict[key];
					dict[key] = migrated;
					trimMemDict(dict);
					if (writeMemDict(dict)) {
						localStorage.removeItem(legacyKey);
					}
					return { ...migrated };
				}
			}
		}
	} catch {
		// ignore
	}
	return { seenStartedAt: null, dismissed: false };
}

function saveMem(key: string, mem: GoalPanelMemory): void {
	if (!key) return;
	try {
		const dict = readMemDict();
		// 损坏 blob：放弃本次写入并保留坏 blob（绝不以残缺字典整体覆写），仅留痕一次
		if (dict === undefined) {
			warnCorruptMemOnce();
			return;
		}
		delete dict[key];
		dict[key] = { ...mem };
		trimMemDict(dict);
		const legacyKey = LEGACY_PANEL_PREFIX + key;
		if (writeMemDict(dict) && legacyKey !== PANEL_STORAGE_KEY) {
			localStorage.removeItem(legacyKey);
		}
	} catch {
		// ignore
	}
}

const currentSessionKey = ref("");
const stateBySession = ref<Record<string, GoalStatePayload>>({});
const panelMem = ref<GoalPanelMemory>({ seenStartedAt: null, dismissed: false });
const expandRequest = ref(0);

const state = computed<GoalStatePayload | null>(() => {
	const key = currentSessionKey.value;
	return key ? (stateBySession.value[key] ?? null) : null;
});

function setSessionKey(key: string) {
	if (currentSessionKey.value === key) return;
	currentSessionKey.value = key;
	panelMem.value = loadMem(key);
}

function applyState(next: GoalStatePayload | null, key?: string) {
	const targetKey = key || currentSessionKey.value;
	if (!targetKey) return;

	const nextMap: Record<string, GoalStatePayload> = { ...stateBySession.value };
	if (next === null) {
		delete nextMap[targetKey];
	} else {
		delete nextMap[targetKey];
		nextMap[targetKey] = next;
		const keys = Object.keys(nextMap);
		if (keys.length > MAX_CACHED_SESSIONS) {
			let size = keys.length;
			for (const oldKey of keys) {
				if (oldKey === targetKey || oldKey === currentSessionKey.value) continue;
				delete nextMap[oldKey];
				if (--size <= MAX_CACHED_SESSIONS) break;
			}
		}
	}
	stateBySession.value = nextMap;
	if (!next) return;

	const currentMem = targetKey === currentSessionKey.value ? panelMem.value : loadMem(targetKey);
	if (next.enabled && currentMem.seenStartedAt !== next.startedAt) {
		const updated: GoalPanelMemory = { seenStartedAt: next.startedAt, dismissed: false };
		if (targetKey === currentSessionKey.value) {
			panelMem.value = updated;
		}
		saveMem(targetKey, updated);
	}
}

function dismiss() {
	const seenStartedAt = state.value?.startedAt ?? panelMem.value.seenStartedAt;
	panelMem.value = { seenStartedAt, dismissed: true };
	saveMem(currentSessionKey.value, panelMem.value);
}

function restore(): boolean {
	if (!state.value) return false;
	if (panelMem.value.dismissed) {
		panelMem.value = { ...panelMem.value, dismissed: false };
		saveMem(currentSessionKey.value, panelMem.value);
	}
	expandRequest.value++;
	return true;
}

function reset() {
	currentSessionKey.value = "";
	stateBySession.value = {};
	panelMem.value = { seenStartedAt: null, dismissed: false };
}

const visibleBar = computed(() => state.value !== null && !panelMem.value.dismissed);

export const goalBarStore = {
	state,
	visibleBar,
	expandRequest,
	setSessionKey,
	applyState,
	dismiss,
	restore,
	reset,
};
