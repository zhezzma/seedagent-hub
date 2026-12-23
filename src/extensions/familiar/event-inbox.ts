import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionContext } from "@seedagent/sdk";
import { writeFileAtomicSync } from "../../shared/atomic-write.js";
import { readFamiliarConfig } from "./config.js";
import { readActivitiesStateSync } from "./activity-store.js";
import { isUnsafeMemoryText } from "./memory-records.js";

const EXTERNAL_KINDS = ["message", "task_update", "file_ready"] as const;
type ExternalKind = typeof EXTERNAL_KINDS[number];
type EventPolicy = "record" | "notify" | "wake";
export type FamiliarEventDisposition = "recorded" | "accepted" | "notification_requested" | "wake_scheduled" | "skipped" | "failed";
export interface FamiliarEventSource {
    id: string;
    title: string;
    kind: ExternalKind;
    activityId?: string;
    policy: EventPolicy;
    enabled: boolean;
    agentId: string;
    authorizationId: string;
    wakePrompt?: string;
    /** Last claimed automatic action, independent of the recent-events retention window. */
    lastActionAt?: number;
}
export interface FamiliarEvent {
    id: string;
    sourceId: string;
    kind: ExternalKind | "session_state" | "subagent_state" | "wake_state";
    summary: string;
    activityId?: string;
    occurredAt: number;
    receivedAt: number;
    disposition: FamiliarEventDisposition;
    wakePlanId?: string;
    authorizationId?: string;
}
interface EventState {
    sources: FamiliarEventSource[];
    events: FamiliarEvent[];
    seen: ExternalReceipt[];
}
interface ExternalReceipt { id: string; sourceId: string; receivedAt: number }
const MAX_RECORDS = 300;
const MAX_DEDUP_IDS = 10_000;
const MAX_SOURCE_DEDUP_IDS = 1_000;
const DEDUP_WINDOW_MS = 30 * 24 * 60 * 60_000;
const MAX_AUTO_EVENT_AGE_MS = 24 * 60 * 60_000;
const EVENT_NAME = "ext.familiar_events";

function file(ctx: ExtensionContext): string { return join(ctx.paths.dataDir, "events.json"); }
function read(ctx: ExtensionContext): EventState {
    if (!existsSync(file(ctx))) return { sources: [], events: [], seen: [] };
    const state = JSON.parse(readFileSync(file(ctx), "utf8")) as EventState;
    if (!Array.isArray(state?.sources) || !Array.isArray(state.events) || !Array.isArray(state.seen)) {
        throw new Error("Invalid familiar events storage");
    }
    return state;
}
function save(ctx: ExtensionContext, state: EventState): void {
    writeFileAtomicSync(file(ctx), JSON.stringify(state, null, 2) + "\n", { windowsRetry: {} });
    const cfg = readFamiliarConfig(ctx);
    try {
        ctx.events.broadcast({ sessionId: cfg.sessionId || undefined, agentId: cfg.boundAgentId || undefined, event: EVENT_NAME, data: {} });
    } catch { /* durable record already saved */ }
}
function text(value: unknown, name: string, max: number): string {
    if (typeof value !== "string" || !value.trim() || value.length > max) throw new Error(`Invalid ${name}`);
    if (isUnsafeMemoryText(value)) throw new Error(`Do not include secrets in ${name}`);
    return value.trim();
}
function eventKey(sourceId: string, externalId: string): string {
    return createHash("sha256").update(JSON.stringify([sourceId, externalId])).digest("hex");
}
export function listFamiliarEvents(ctx: ExtensionContext) {
    const { sources, events } = read(ctx);
    return { sources, events: [...events].reverse() };
}
export function createFamiliarEventSource(ctx: ExtensionContext, body: Record<string, unknown>): FamiliarEventSource {
    const cfg = readFamiliarConfig(ctx);
    if (!cfg.boundAgentId || !cfg.sessionId) throw new Error("Familiar is not bound");
    const kind = body.kind as ExternalKind;
    if (!EXTERNAL_KINDS.includes(kind)) throw new Error("Unknown event kind");
    const policy = body.policy as EventPolicy;
    if (!["record", "notify", "wake"].includes(policy)) throw new Error("Unknown event policy");
    const activityId = body.activityId === undefined || body.activityId === "" ? undefined : text(body.activityId, "activity ID", 200);
    if (activityId && !readActivitiesStateSync(ctx).activities.some(a => a.id === activityId)) throw new Error("Activity not found");
    const source: FamiliarEventSource = {
        id: randomUUID(), title: text(body.title, "title", 120), kind, policy,
        enabled: true, agentId: cfg.boundAgentId, authorizationId: randomUUID(),
        ...(activityId ? { activityId } : {}),
        ...(policy === "wake" ? { wakePrompt: text(body.wakePrompt, "authorized wake instruction", 4000) } : {}),
    };
    const state = read(ctx);
    if (state.sources.length >= 100) throw new Error("Event source limit reached");
    state.sources.push(source);
    save(ctx, state);
    return source;
}
export function setFamiliarEventSourceEnabled(ctx: ExtensionContext, id: string, enabled: boolean): FamiliarEventSource {
    const state = read(ctx);
    const source = state.sources.find(s => s.id === id);
    if (!source) throw new Error("Event source not found");
    const cfg = readFamiliarConfig(ctx);
    if (enabled && (!cfg.sessionId || cfg.boundAgentId !== source.agentId)) throw new Error("Source belongs to a previous agent binding");
    if (enabled && !source.enabled) source.authorizationId = randomUUID();
    source.enabled = enabled;
    save(ctx, state);
    return source;
}
export function isEventWakeAuthorized(ctx: ExtensionContext, sourceId: string, authorizationId?: string): boolean {
    const cfg = readFamiliarConfig(ctx);
    return Boolean(cfg.sessionId && read(ctx).sources.some(s => s.id === sourceId && s.agentId === cfg.boundAgentId &&
        s.enabled && s.policy === "wake" && s.wakePrompt && (authorizationId === undefined || s.authorizationId === authorizationId) &&
        (!s.activityId || readActivitiesStateSync(ctx).activities.some(a => a.id === s.activityId))));
}
function appendEvent(ctx: ExtensionContext, state: EventState, event: FamiliarEvent): void {
    state.events = [...state.events, event].slice(-MAX_RECORDS);
    save(ctx, state);
}
/** External input can supply only event identity, time, kind and inert summary. */
export function acceptExternalFamiliarEvent(ctx: ExtensionContext, body: Record<string, unknown>, now = Date.now()) {
    const cfg = readFamiliarConfig(ctx);
    const sourceId = text(body.sourceId, "source ID", 200);
    const externalId = text(body.eventId, "event ID", 256);
    const state = read(ctx);
    const source = state.sources.find(s => s.id === sourceId);
    if (!source || !source.enabled || !cfg.sessionId || source.agentId !== cfg.boundAgentId) throw new Error("Event source is not authorized");
    if (body.kind !== source.kind) throw new Error("Event kind not authorized by source");
    if (["agentId", "sessionId", "activityId", "prompt", "policy", "wakePrompt"].some(k => k in body)) throw new Error("Event cannot override authorization");
    if (source.activityId && !readActivitiesStateSync(ctx).activities.some(a => a.id === source.activityId)) throw new Error("Linked activity no longer exists");
    if (source.policy !== "record" && body.occurredAt === undefined) throw new Error("Automatic events require occurredAt");
    const occurredAt = body.occurredAt === undefined ? now : typeof body.occurredAt === "number" ? body.occurredAt : NaN;
    if (!Number.isFinite(occurredAt) || occurredAt < 0 || occurredAt > now + 60_000) throw new Error("Invalid event time");
    if (source.policy !== "record" && now - occurredAt > MAX_AUTO_EVENT_AGE_MS) throw new Error("Automatic event is too old");
    const event: FamiliarEvent = {
        id: eventKey(sourceId, externalId), sourceId, kind: source.kind, authorizationId: source.authorizationId,
        summary: text(body.summary, "event summary", 1000), occurredAt, receivedAt: now,
        ...(source.activityId ? { activityId: source.activityId } : {}),
        disposition: source.policy === "record" ? "recorded" :
            source.lastActionAt !== undefined &&
                now - source.lastActionAt < (source.policy === "wake" ? 300_000 : 60_000) ? "skipped" : "accepted",
    };
    // External replay receipts expire only after a window much longer than the maximum age of an automatic event.
    // Never evict a live receipt to accept a new event; host observations do not consume this pool.
    state.seen = state.seen.filter(receipt => now - receipt.receivedAt < DEDUP_WINDOW_MS);
    if (state.seen.some(receipt => receipt.id === event.id)) {
        return { event: state.events.find(e => e.id === event.id), source, duplicate: true };
    }
    if (state.seen.length >= MAX_DEDUP_IDS || state.seen.filter(receipt => receipt.sourceId === sourceId).length >= MAX_SOURCE_DEDUP_IDS) {
        throw new Error("External event replay receipt limit reached; retry after the 30-day window");
    }
    state.seen.push({ id: event.id, sourceId, receivedAt: now });
    // Claim both event and rate-limit slot in one write. Failed/uncertain actions also consume the slot.
    if (event.disposition === "accepted") source.lastActionAt = now;
    appendEvent(ctx, state, event);
    return { event, source, duplicate: false };
}
export function finishFamiliarEvent(ctx: ExtensionContext, id: string, disposition: FamiliarEventDisposition, wakePlanId?: string): void {
    const state = read(ctx);
    const event = state.events.find(e => e.id === id);
    if (!event || event.disposition !== "accepted") return;
    event.disposition = disposition;
    if (wakePlanId) event.wakePlanId = wakePlanId;
    save(ctx, state);
}
export function recordFamiliarHostEvent(ctx: ExtensionContext, input: {
    sourceId: string; key: string; kind: "session_state" | "subagent_state" | "wake_state";
    summary: string; activityId?: string; observedAt: number;
}): void {
    const state = read(ctx);
    const event: FamiliarEvent = {
        id: eventKey(input.sourceId, input.key), sourceId: input.sourceId, kind: input.kind,
        summary: isUnsafeMemoryText(input.summary) ? "Host state changed" : input.summary.slice(0, 1000), activityId: input.activityId,
        occurredAt: input.observedAt, receivedAt: Date.now(), disposition: "recorded",
    };
    if (!state.events.some(existing => existing.id === event.id)) appendEvent(ctx, state, event);
}
export const FAMILIAR_EVENT_INBOX_CHANGED = EVENT_NAME;

/** On rebind, previous authorization must never reactivate just by returning to that Agent. */
export function pauseEventSourcesForAgent(ctx: ExtensionContext, agentId: string): void {
    const state = read(ctx);
    const enabled = state.sources.filter(s => s.agentId === agentId && s.enabled);
    if (!enabled.length) return;
    for (const source of enabled) source.enabled = false;
    save(ctx, state);
}

/** Expose only inert event metadata available under the current authorization epoch. */
export function readAuthorizedFamiliarEvent(ctx: ExtensionContext, id: string) {
    const cfg = readFamiliarConfig(ctx);
    const state = read(ctx);
    const event = state.events.find(e => e.id === id);
    const source = state.sources.find(s => s.id === event?.sourceId);
    if (!event || !source || !cfg.sessionId || cfg.boundAgentId !== source.agentId || !source.enabled ||
        !source.authorizationId || event.authorizationId !== source.authorizationId ||
        (source.activityId && !readActivitiesStateSync(ctx).activities.some(a => a.id === source.activityId))) return undefined;
    return {
        id: event.id, source: { id: source.id, title: source.title }, kind: event.kind,
        summary: event.summary, receivedAt: event.receivedAt, occurredAt: event.occurredAt,
        ...(event.activityId ? { activityId: event.activityId } : {}),
    };
}
