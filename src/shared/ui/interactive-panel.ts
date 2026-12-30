/**
 * useInteractivePanel — 聊天流内「待回答」交互面板的客户端同步层。
 *
 * 可交互只由两件事决定：服务端回显 pending，且当前会话就是面板所属会话（独立 fork 会继承原会话的
 * 面板数据，data.sessionId 仍指向原会话，只能查看，也不读取原会话草稿），
 * 因此同屏多卡、虚拟列表卸载后切回、同会话切分支复用同一 Vue 块都能正确工作。
 *
 * 竞态约束：每个实例同一时刻最多一个 GET、一个 POST，晚到响应按序号丢弃；POST 期间的刷新顺延到
 * POST 结束后，事件/前台/数据变更触发的刷新合并为一次尾随 GET。网络错误不等于关闭：状态未知时进入
 * 可重试的 failed，已知状态则保留。草稿按 sessionId+id 留在扩展作用域内存（LRU 上限），终态即清理。
 */
import { computed, onBeforeUnmount, reactive, ref, shallowRef, watch, type ComputedRef, type Ref, type ShallowRef } from "vue";

export type InteractivePanelState = "pending" | "submitting" | "queued" | "submitted" | "graded" | "closed" | "revoked" | "unavailable";
/** 面板当前呈现：服务端状态，或本地 loading（尚无回显）/ failed（状态未知且刷新失败）/ closing（关闭请求在途）。 */
export type InteractivePanelPhase = InteractivePanelState | "loading" | "failed" | "closing";
export type InteractivePanelAction = "submit" | "close";
export interface InteractivePanelTarget { id: string; sessionId: string }

/**
 * 本模块用到的宿主上下文能力子集。扩展组件传入 SDK 的 ExtensionHostContext（结构兼容）；
 * 这里不直接 import SDK 的 UI 类型：其声明产物按 bundler 模式生成（相对再导出无扩展名），
 * 在仓库根 tsconfig 的 NodeNext 模式下不可解析。
 */
interface PanelHostState { sessionKey?: string; branchId?: number; queueRevision?: number }

export interface InteractivePanelHost {
    /** 按扩展作用域隔离、随禁用/切网关回收的共享容器。 */
    readonly shared: Map<string, unknown>;
    state: {
        get(): PanelHostState;
        onChange(fn: (state: PanelHostState) => void): () => void;
    };
    events: {
        on(eventName: `ext.${string}`, fn: (data: unknown, sessionKey?: string) => void, options?: { replay?: boolean }): () => void;
        onSessionChange(fn: (sessionKey: string | undefined) => void): () => void;
    };
    api: { ext<T>(subPath: string, init?: { method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"; body?: unknown; silent?: boolean }): Promise<T> };
    ui: {
        confirm(opts: { title?: string; message: string; confirmText?: string; cancelText?: string; danger?: boolean }): Promise<boolean>;
        attachToSession(sessionKey: string): void;
    };
}

const PANEL_STATES: readonly InteractivePanelState[] = ["pending", "submitting", "queued", "submitted", "graded", "closed", "revoked", "unavailable"];
const TERMINAL_PANEL_STATES: ReadonlySet<InteractivePanelState> = new Set(["submitted", "graded", "closed", "revoked", "unavailable"]);
/** 定格态：不会再变化。submitted 不算——提交后 agent 仍可能就地更新该面板，切回前台/会话或重连时仍需校验。 */
const SETTLED_PANEL_STATES: ReadonlySet<InteractivePanelState> = new Set(["graded", "closed", "revoked"]);
const POLL_DELAYS_MS = [1000, 2000, 3000];
const POLL_MAX_DELAY_MS = 5000;
const POLL_BUDGET_MS = 90_000;
const DRAFTS_KEY = "interactive-panel-drafts";
const INTERACTIVE_PANEL_MAX_DRAFTS = 64;

function isTerminalPanelState(state: InteractivePanelState): boolean {
    return TERMINAL_PANEL_STATES.has(state);
}

function isPanelState(value: unknown): value is InteractivePanelState {
    return PANEL_STATES.includes(value as InteractivePanelState);
}

function readPanelTarget(value: unknown): InteractivePanelTarget | undefined {
    if (!value || typeof value !== "object") return undefined;
    const { id, sessionId } = value as { id?: unknown; sessionId?: unknown };
    return typeof id === "string" && typeof sessionId === "string" ? { id, sessionId } : undefined;
}

/** 宿主 api 客户端把非 2xx 包装为带数字 code 的 ApiError；网络层失败（fetch reject）没有 code。 */
function httpStatusOf(error: unknown): number | undefined {
    if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
    const { code } = error;
    return typeof code === "number" && Number.isFinite(code) ? code : undefined;
}

function describeActionFailure(error: unknown, action: InteractivePanelAction): string {
    const status = httpStatusOf(error);
    if (status === 410 || status === 404) return "面板已关闭或已失效，正在更新状态";
    if (status === 409) return action === "submit" ? "答案正在提交或已被上一次提交锁定，正在更新状态" : "面板正在提交中，暂不能关闭";
    if (status === 401) return "登录已失效，请重新登录后重试";
    if (status === 403) return "没有权限执行此操作";
    if (status !== undefined && status < 500) return action === "submit" ? "提交内容未被接受，请检查后重试" : "关闭未被接受，请重试";
    return action === "submit" ? "提交失败，请重试" : "关闭失败，请重试";
}

/** 对象草稿包成 reactive 代理：浅 ref 的深度 watch 与模板 v-model 才能命中逐键写入；字符串草稿原样返回。 */
function liveDraft<D>(value: D): D {
    return (value !== null && typeof value === "object" ? reactive(value) : value) as D;
}

/** 与 SDK useExtensionStore 相同的 get-or-create：草稿缓存挂在扩展作用域的 ctx.shared 上，随作用域回收。 */
function sharedDrafts<D>(ctx: InteractivePanelHost): Map<string, D> {
    const existing = ctx.shared.get(DRAFTS_KEY) as Map<string, D> | undefined;
    if (existing) return existing;
    const created = new Map<string, D>();
    ctx.shared.set(DRAFTS_KEY, created);
    return created;
}

type Sync = { kind: "loading" } | { kind: "failed" } | { kind: "ready"; state: InteractivePanelState };

export interface InteractivePanelOptions<S extends { state: string }, D> {
    ctx: InteractivePanelHost;
    /** 响应式读取面板数据（props.data）；同一 id 的新引用只重新校验状态，id 变化才重置并换出草稿。 */
    target: () => unknown;
    eventName: `ext.${string}`;
    /** 草稿工厂：面板首次绑定且缓存无记录时创建；对象草稿会被包成 reactive 代理。 */
    createDraft: () => D;
    /** 用户主动关闭前的确认；确认不发任何消息，取消则保持待回答。 */
    closeConfirm: { title: string; message: string; confirmText: string; cancelText: string };
}

export interface InteractivePanel<S, D> {
    phase: ComputedRef<InteractivePanelPhase>;
    /** 最近一次服务端回显；answer / answers / grade 等字段按扩展契约随 S 透传。 */
    snapshot: Readonly<ShallowRef<S | undefined>>;
    draft: ShallowRef<D>;
    /** 当前会话是否就是面板所属会话；独立 fork、代理轨迹抽屉里为 false，只能查看。 */
    ownSession: ComputedRef<boolean>;
    interactive: ComputedRef<boolean>;
    /** 提交/关闭失败的内联提示；GET 失败由 phase === "failed" 表达。 */
    error: Ref<string>;
    refresh: () => Promise<void>;
    submit: (body: unknown) => Promise<boolean>;
    close: () => Promise<boolean>;
}

export function useInteractivePanel<S extends { state: string }, D>(options: InteractivePanelOptions<S, D>): InteractivePanel<S, D> {
    const { ctx } = options;
    const drafts = sharedDrafts<D>(ctx);
    const keyOf = (target: InteractivePanelTarget) => `${target.sessionId}/${target.id}`;
    const path = (target: InteractivePanelTarget) => `/panels/${encodeURIComponent(target.id)}?sessionId=${encodeURIComponent(target.sessionId)}`;

    let hostState = ctx.state.get();
    const sessionKey = ref(hostState.sessionKey);
    const bound = shallowRef<InteractivePanelTarget>();
    const ownSession = computed(() => bound.value !== undefined && bound.value.sessionId === sessionKey.value);

    const sync = shallowRef<Sync>({ kind: "loading" });
    const snapshot = shallowRef<S>();
    const action = shallowRef<InteractivePanelAction>();
    const error = ref("");
    const draft = shallowRef<D>(liveDraft(options.createDraft()));

    const phase = computed<InteractivePanelPhase>(() => {
        if (action.value === "submit") return "submitting";
        if (action.value === "close") return "closing";
        const current = sync.value;
        return current.kind === "ready" ? current.state : current.kind;
    });
    const terminal = computed(() => { const current = sync.value; return current.kind === "ready" && isTerminalPanelState(current.state); });
    const settled = computed(() => { const current = sync.value; return current.kind === "ready" && SETTLED_PANEL_STATES.has(current.state); });
    const interactive = computed(() => phase.value === "pending" && ownSession.value);

    // 序号隔离晚到响应；GET / POST 各最多一个在途，期间的新刷新请求合并为一次尾随 GET。
    let active = true;
    let seq = 0;
    let fetching: number | undefined;
    let posting: number | undefined;
    let refreshWanted = false;

    let pollTimer: ReturnType<typeof setTimeout> | undefined;
    let pollStartedAt = 0;
    let pollCount = 0;
    /** rebind 后首次 apply 落定前，草稿是占位值：暂停持久化，避免覆盖缓存里的旧草稿。 */
    let restoringDraft = false;
    /** A submission lock from another client may briefly be visible before native admission. */
    function schedulePolling() {
        if (pollTimer !== undefined) clearTimeout(pollTimer);
        pollTimer = undefined;
        const current = sync.value;
        const pollable = active && current.kind === "ready" && current.state === "submitting" && posting === undefined && ownSession.value;
        if (!pollable) { pollStartedAt = 0; pollCount = 0; return; }
        const now = Date.now();
        if (!pollStartedAt) pollStartedAt = now;
        if (now - pollStartedAt > POLL_BUDGET_MS) return;
        const delay = POLL_DELAYS_MS[pollCount] ?? POLL_MAX_DELAY_MS;
        pollCount++;
        pollTimer = setTimeout(() => { pollTimer = undefined; void refresh(); }, delay);
    }

    /** 草稿只属于面板所属会话：独立 fork / 轨迹抽屉里继承的卡片不读取原会话的私有草稿；终态下草稿已无意义，不恢复。 */
    function restoreDraft(target: InteractivePanelTarget | undefined): D {
        const cached = target && target.sessionId === sessionKey.value && !terminal.value ? drafts.get(keyOf(target)) : undefined;
        return liveDraft(cached === undefined ? options.createDraft() : cached);
    }

    function persistDraft() {
        if (restoringDraft) return;
        const target = bound.value;
        if (!target) return;
        const key = keyOf(target);
        if (terminal.value) {
            // unavailable may mean the card belongs to another branch, not that its draft is obsolete.
            if (sync.value.kind === "ready" && sync.value.state !== "unavailable" && ownSession.value) drafts.delete(key);
            return;
        }
        if (!ownSession.value) return;
        drafts.delete(key);
        drafts.set(key, draft.value);
        for (const oldest of drafts.keys()) {
            if (drafts.size <= INTERACTIVE_PANEL_MAX_DRAFTS) break;
            drafts.delete(oldest);
        }
    }
    watch(draft, persistDraft, { deep: true, flush: "sync" });

    function apply(raw: S, state: InteractivePanelState) {
        snapshot.value = raw;
        sync.value = { kind: "ready", state };
        if (state === "unavailable") {
            restoringDraft = true;
            draft.value = liveDraft(options.createDraft());
            error.value = "";
        } else if (isTerminalPanelState(state)) {
            restoringDraft = false;
            error.value = "";
            if (bound.value && ownSession.value) drafts.delete(keyOf(bound.value));
        } else if (restoringDraft) {
            // 首次 apply 已明确非终态：此时 terminal 不再恒为 false，恢复缓存草稿才有意义。
            draft.value = restoreDraft(bound.value);
            restoringDraft = false;
        }
    }

    async function refresh(): Promise<void> {
        if (!active) return;
        if (posting !== undefined || fetching !== undefined) { refreshWanted = true; return; }
        const target = bound.value;
        if (!target) return;
        const token = ++seq;
        fetching = token;
        try {
            const raw = await ctx.api.ext<S>(path(target), { silent: true });
            if (token !== seq) return;
            const state = isPanelState(raw?.state) ? raw.state : undefined;
            if (state === undefined) throw new Error("Invalid panel response");
            apply(raw, state);
        } catch (failure) {
            if (token !== seq) return;
            const status = httpStatusOf(failure);
            // 404 / 410 是服务端明确的「此面板不可用」；网络、5xx 等在状态未知时进入可重试的 failed，已知则保留。
            if (status === 404 || status === 410) apply({ state: "unavailable" } as S, "unavailable");
            else if (sync.value.kind !== "ready") sync.value = { kind: "failed" };
        } finally {
            if (fetching === token) fetching = undefined;
            schedulePolling();
            if (refreshWanted && posting === undefined) { refreshWanted = false; void refresh(); }
        }
    }

    async function post(kind: InteractivePanelAction, body: unknown): Promise<boolean> {
        const target = bound.value;
        if (!active || !target || posting !== undefined || !interactive.value) return false;
        const token = ++seq;
        posting = token;
        action.value = kind;
        error.value = "";
        let accepted = false;
        try {
            const raw = await ctx.api.ext<S>(path(target), { method: "POST", body, silent: true });
            if (token !== seq) return false;
            const state = isPanelState(raw?.state) ? raw.state : undefined;
            if (state === undefined) { error.value = describeActionFailure(undefined, kind); refreshWanted = true; }
            else {
                apply(raw, state);
                accepted = state !== "pending";
                if (!accepted) error.value = kind === "submit" ? "提交未被接受，请重试" : "关闭未成功，请重试";
                else if (kind === "submit" && ownSession.value && (state === "queued" || state === "submitted" || state === "graded")) ctx.ui.attachToSession(target.sessionId);
            }
        } catch (failure) {
            if (token !== seq) return false;
            error.value = describeActionFailure(failure, kind);
            // 以服务端状态为准：410 / 409 / 5xx / 网络失败都可能已被接收，由紧随的 GET 定论。
            refreshWanted = true;
        } finally {
            if (posting === token) posting = undefined;
            if (token === seq) action.value = undefined;
            schedulePolling();
            if (refreshWanted && posting === undefined) { refreshWanted = false; void refresh(); }
        }
        return accepted;
    }

    async function submit(body: unknown): Promise<boolean> {
        return post("submit", body);
    }

    async function close(): Promise<boolean> {
        if (!active || !interactive.value) return false;
        const target = bound.value;
        const { title, message, confirmText, cancelText } = options.closeConfirm;
        const confirmed = await ctx.ui.confirm({ title, message, confirmText, cancelText });
        // 取消、或确认框期间状态已变（他端提交、会话切走、Vue 块复用成另一张卡）都不做任何事，面板保持待回答。
        if (!confirmed || !active || bound.value !== target || !interactive.value) return false;
        return post("close", { action: "close" });
    }

    function rebind(next: InteractivePanelTarget | undefined) {
        seq++; posting = undefined; fetching = undefined; refreshWanted = false;
        bound.value = next;
        snapshot.value = undefined;
        action.value = undefined;
        error.value = "";
        sync.value = { kind: "loading" };
        schedulePolling();
        // 先落新草稿，等首次 apply() 明确非终态后再恢复缓存：terminal 是 sync 的 computed，
        // loading 期间恢复会把已关闭卡片的旧草稿读回来。
        restoringDraft = next !== undefined;
        draft.value = options.createDraft();
        if (next) void refresh();
    }
    watch(options.target, (value) => {
        const next = readPanelTarget(value);
        const current = bound.value;
        if (!next || !current || keyOf(next) !== keyOf(current)) { rebind(next); return; }
        // 同一面板的新数据引用（切分支复用同一 Vue 块、消息列表重建）：保留状态与草稿，只重新校验。
        void refresh();
    }, { immediate: true });

    const offEvents = ctx.events.on(options.eventName, (data) => {
        const target = bound.value;
        if (!target) return;
        // 只响应本面板的事件：同屏多卡时避免每张卡都为同会话的每个事件各发一次 GET。
        const id = data && typeof data === "object" ? (data as { id?: unknown }).id : undefined;
        if (id === target.id) void refresh();
    }, { replay: false });
    const offSession = ctx.events.onSessionChange((key) => {
        const previous = sessionKey.value;
        sessionKey.value = key;
        // 任何会话变化都重新评估轮询：切走后 ownSession 为 false，schedulePolling 会清掉旧定时器，
        // 避免上一个会话的 submitting/queued 轮询继续打本会话的 GET。
        schedulePolling();
        const target = bound.value;
        if (!target || key === previous || key !== target.sessionId) return;
        // 切回时若首次 GET 尚未成功，仍由 apply 确认非终态后恢复。终态不动已采纳的服务器回显。
        if (!restoringDraft && !terminal.value) draft.value = restoreDraft(target);
        if (!settled.value) void refresh();
    });
    const offState = ctx.state.onChange(next => {
        const previous = hostState;
        hostState = next;
        const target = bound.value;
        if (!target || next.sessionKey !== target.sessionId || previous.sessionKey !== next.sessionKey) return;
        if (next.branchId !== previous.branchId) {
            // A previous branch response is no longer authoritative even if the card's props are identical.
            rebind(target);
        } else if (next.queueRevision !== previous.queueRevision && !settled.value) {
            // Placement, withdrawal and abort are native queue changes; do not poll indefinitely.
            void refresh();
        }
    });
    const onForeground = () => { if (!document.hidden && !settled.value) void refresh(); };
    const onOnline = () => { if (!settled.value) void refresh(); };
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onForeground);
    if (typeof window !== "undefined") window.addEventListener("online", onOnline);
    onBeforeUnmount(() => {
        active = false;
        seq++;
        schedulePolling();
        offEvents();
        offSession();
        offState();
        if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onForeground);
        if (typeof window !== "undefined") window.removeEventListener("online", onOnline);
    });

    return { phase, snapshot, draft, ownSession, interactive, error, refresh, submit, close };
}
