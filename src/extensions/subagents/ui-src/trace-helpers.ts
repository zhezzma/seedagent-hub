import { reactive } from "vue";
import {
    defineVueExtensionView,
    extractTraceTarget,
    extractTraceTask,
    pickLocaleText,
    type AgentRowLike,
    type ExtensionHostContext,
    type TraceDrawerTab,
} from "@seedagent/sdk/ui";
import TraceHeaderConfig from "./TraceHeaderConfig.vue";
import BackgroundChildComposer from "./BackgroundChildComposer.vue";
import { advanceTraceModelCursor, type TraceModelCursor } from "./trace-model-cursor";

export {
    effectiveAgentStatus,
    extractAgentTraceResults,
    formatAgentCardStatusText,
    formatElapsed,
    getStatusIcon,
    getStatusLabel,
    isAbortErrorMessage,
    isActiveRowStatus,
    isToolCardAborted,
    normalizeAgentTraceRows,
    normalizeToolArgs,
    sortAgentRows,
    type AgentRowLike,
    type ToolCardState,
} from "@seedagent/sdk/ui";

export const extractSubagentTarget = extractTraceTarget;
export const extractSubagentTask = extractTraceTask;

const traceHeaderModule = defineVueExtensionView(TraceHeaderConfig);
const traceFooterModule = defineVueExtensionView(BackgroundChildComposer);

export function openSubagentTraceDrawer(
    ctx: ExtensionHostContext,
    sessionKey: string,
    rows: AgentRowLike[],
    activeSubId?: string,
    allowConfigEdit = true,
    allowInteraction = false,
): void {
    const valid = rows.filter((r) => typeof r.subagentSessionId === "string" && r.subagentSessionId.trim());
    if (!valid.length) return;

    // Per drawer, per child: the model of the newest assistant message the drawer is showing.
    const observed = reactive(new Map<string, TraceModelCursor>());
    const fetchSeq = new Map<string, number>();
    function observe(tabId: string, offset: number, entries: unknown[], total?: number, reset = false) {
        if (!valid.some(r => r.subagentSessionId === tabId)) return;
        const seen = observed.get(tabId);
        const next = advanceTraceModelCursor(seen, offset, entries, total, reset);
        if (next !== seen && next) observed.set(tabId, next);
    }
    const tabs: TraceDrawerTab[] = valid.map((r) => ({
        id: r.subagentSessionId!,
        label: r.bgName || r.agent || r.subagentSessionId!,
        subtitle: r.task,
        status: r.status,
        agentName: r.agent,
        turns: typeof r.usage?.turns === "number" ? r.usage.turns : undefined,
        meta: { sessionKey, subId: r.subagentSessionId!, get actualModelRef() { return observed.get(r.subagentSessionId!)?.ref; }, ...(allowInteraction && r.bgName ? { background: true } : {}) },
    }));

    ctx.ui.openTraceDrawer({
        title: pickLocaleText(ctx.locale, { zh: "子代理执行轨迹", en: "Subagent Trace" }),
        tabs,
        activeTabId: activeSubId || tabs[0].id,
        fetchEntries: async (tabId, offset) => {
            // Same rules as the host drawer: a reload from 0 clears the projection at once and only the newest fetch may apply.
            const seq = (fetchSeq.get(tabId) ?? 0) + 1;
            fetchSeq.set(tabId, seq);
            if (offset === 0) observed.delete(tabId);
            const res = await ctx.api.ext<{ entries?: unknown[]; total?: number; status?: string; done?: boolean; turns?: number }>(
                `/sessions/${encodeURIComponent(sessionKey)}/subagents/${encodeURIComponent(tabId)}?offset=${offset}`,
                { silent: true },
            );
            if (seq === fetchSeq.get(tabId) && Array.isArray(res?.entries)) observe(tabId, offset, res.entries, res.total, offset === 0);
            return {
                entries: Array.isArray(res?.entries) ? res.entries : [],
                total: typeof res?.total === "number" ? res.total : undefined,
                status: typeof res?.status === "string" ? res.status : undefined,
                done: typeof res?.done === "boolean" ? res.done : undefined,
                turns: typeof res?.turns === "number" ? res.turns : undefined,
            };
        },
        subscribeDelta: (onDelta, drawerCtx) => {
            const eventHost = drawerCtx ?? ctx;
            const offTrace = eventHost.events.on("ext.subagent_trace", (payload: unknown, eventSessionKey?: string) => {
                if (eventSessionKey && eventSessionKey !== sessionKey) return;
                const p = payload as {
                    subId?: string;
                    entries?: unknown[];
                    baseOffset?: number;
                    total?: number;
                    status?: string;
                    done?: boolean;
                    turns?: number;
                } | undefined;
                const subId = p?.subId;
                if (!subId) return;
                if (Array.isArray(p.entries) && typeof p.baseOffset === "number") observe(subId, p.baseOffset, p.entries, p.total);
                onDelta(subId, {
                    entries: Array.isArray(p?.entries) ? p.entries : undefined,
                    baseOffset: typeof p?.baseOffset === "number" ? p.baseOffset : undefined,
                    total: typeof p?.total === "number" ? p.total : undefined,
                    status: typeof p?.status === "string" ? p.status : undefined,
                    done: typeof p?.done === "boolean" ? p.done : undefined,
                    turns: typeof p?.turns === "number" ? p.turns : undefined,
                });
            });
            const offState = eventHost.events.on("ext.subagent_state", (payload: unknown, eventSessionKey?: string) => {
                if (eventSessionKey && eventSessionKey !== sessionKey) return;
                const data = payload as {
                    agents?: Array<{
                        conversationId?: string;
                        status?: string;
                    }>;
                } | undefined;
                if (!Array.isArray(data?.agents)) return;
                for (const agent of data.agents) {
                    const id = agent.conversationId;
                    if (!id) continue;
                    const terminal =
                        agent.status === "idle" ||
                        agent.status === "completed" ||
                        agent.status === "error" ||
                        agent.status === "aborted" ||
                        agent.status === "interrupted";
                    onDelta(id, {
                        status: agent.status,
                        done: terminal ? true : (agent.status ? false : undefined),
                    });
                }
            });
            return () => {
                offTrace();
                offState();
            };
        },
        ...(allowConfigEdit ? { headerView: traceHeaderModule } : {}),
        ...(allowInteraction && valid.some(row => row.bgName) ? { footerView: traceFooterModule } : {}),
    });
}
