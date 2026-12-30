import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { normalizeTimes, sameLocalDay, sameTimes } from "./calendar.js";
import { MAX_FOCUS_ENTRIES, publicTopics, type FocusEntry } from "./focus.js";
import { hasFeedInput, isSourceMode, sourceItemKey } from "./types.js";

import type { FeedClaim, FeedPost, FeedReadImage, FeedRun, FeedSettings, FeedState, VerifiedSubmission, RunStatus, SourceBatch, SourceItem } from "./types.js";

type SqlRow = Record<string, string | number | bigint | null | Uint8Array>;
type SeenSourceItem = Pick<SourceItem,"sourceId"|"id"|"publishedAt">;
type InternalState = FeedState & { focusSince: number; focusAttemptAt: number | null; focusTopics: string[]; sourceSeen: SeenSourceItem[]; bindingId: string | null; clockSessionId: string | null; clockBindingId: string | null };
export const DEFAULT_RESEARCH_PROMPT = "Write every search query in English only: translate Chinese interests into precise English technical terms before searching, never use Chinese search keywords. For software, game development, tools and open-source topics, actively search GitHub (use site:github.com where supported); prioritize the actual repository, Releases, changelog, README and official documentation or original research over reposts. For other topics, prefer their relevant primary sources; do not force an unrelated GitHub result. Use distinct high-signal queries for different projects, features, versions, releases or recent changes; avoid repeated or near-identical searches and low-value marketing, SEO aggregators and unverified reposts. Within the existing budget, cross-check dates, versions and practical relevance to the interests against the original source and an authoritative corroborating source where useful. Prefer a small set of verifiable, useful findings over filling the quota. Start with specific needs expressed in the interests, not broad topics. Identify actionable resources from their actual README or documentation, verify platforms, versions, prerequisites and a concrete first step when documented. Keep current news separate from newly discovered useful resources.";
const defaults: FeedSettings = { sources: [], interests: "", autoFocus: false, researchPrompt: DEFAULT_RESEARCH_PROMPT, enabled: false, times: ["08:00"], timeZone: "Asia/Shanghai", maxPosts: 8, researchTimeoutMinutes: 5, agentId: null, model: null, focusExcludedAgents: [] };
const json = (v: unknown) => JSON.stringify(v);
const recommendationKey=(s:FeedSettings)=>createHash("sha256").update(json([s.agentId,s.interests,s.model])).digest("hex");
function parse<T>(v: unknown): T { if (typeof v !== "string") throw new Error("Invalid Feed storage row"); return JSON.parse(v) as T; }

export class FeedStore {
    readonly db: DatabaseSync;
    constructor(path: string) {
        if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
        this.db = new DatabaseSync(path);
        this.db.exec(`
            PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
            CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY CHECK(id=1), state TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS focus_entries (agent_id TEXT NOT NULL, id TEXT NOT NULL, sent INTEGER NOT NULL, body TEXT, PRIMARY KEY(agent_id,id));
            CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, status TEXT NOT NULL, started INTEGER NOT NULL, claim TEXT NOT NULL, staged TEXT);
            CREATE TABLE IF NOT EXISTS tool_calls (run_id TEXT NOT NULL REFERENCES runs(id), name TEXT NOT NULL, task_id TEXT NOT NULL, PRIMARY KEY(run_id,name,task_id));
            CREATE UNIQUE INDEX IF NOT EXISTS one_active_run ON runs((1)) WHERE status IN ('claimed','running');
            CREATE TABLE IF NOT EXISTS posts (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), collected INTEGER NOT NULL, favorite INTEGER NOT NULL DEFAULT 0,
                url TEXT NOT NULL, event_key TEXT NOT NULL UNIQUE, revision TEXT, fingerprint TEXT NOT NULL UNIQUE, data TEXT NOT NULL);
            CREATE INDEX IF NOT EXISTS post_url ON posts(url);
            CREATE TABLE IF NOT EXISTS post_images_multi (post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
                position INTEGER NOT NULL, source_url TEXT NOT NULL, content_type TEXT NOT NULL, bytes BLOB NOT NULL,
                PRIMARY KEY (post_id, position));
            CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, binding_id TEXT NOT NULL, retired INTEGER NOT NULL DEFAULT 0, cleanup_pending INTEGER NOT NULL DEFAULT 0);
            CREATE TABLE IF NOT EXISTS clocks (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, binding_id TEXT NOT NULL, retired INTEGER NOT NULL DEFAULT 0, cleanup_pending INTEGER NOT NULL DEFAULT 0);
        `);
        this.db.prepare("INSERT OR IGNORE INTO settings(id,state) VALUES(1,?)").run(json({
            ...defaults, focusSince: 0, focusAttemptAt: null, focusTopics: [], sourceSeen: [], version: 1, scheduleId: randomUUID(), sessionId: null, bindingId: null, clockSessionId:null, clockBindingId:null,
            nextRunAt: null, lastSuccessAt: null,
        } satisfies InternalState));
    }
    close(): void { this.db.close(); }
    transaction<T>(fn: () => T): T {
        this.db.exec("BEGIN IMMEDIATE");
        try { const result = fn(); this.db.exec("COMMIT"); return result; }
        catch (err) { this.db.exec("ROLLBACK"); throw err; }
    }
    state(): InternalState {
        const state = parse<InternalState>(this.db.prepare("SELECT state FROM settings WHERE id=1").get()?.state);
        if(!state||!Array.isArray(state.times)||!Array.isArray(state.sources)||!Array.isArray(state.sourceSeen)||typeof state.researchPrompt!=="string"||"time" in state)throw new Error("Unsupported Feed settings format");
        if(!state.sources.every(isSourceMode))throw new Error("Invalid source type or extraction instruction in Feed settings");
        if(state.researchTimeoutMinutes===undefined)state.researchTimeoutMinutes=defaults.researchTimeoutMinutes;
        state.autoFocus=state.autoFocus===true && !!state.agentId && Number.isSafeInteger(state.focusSince);
        state.focusSince??=0;
        state.focusAttemptAt??=null;
        state.focusExcludedAgents=Array.isArray(state.focusExcludedAgents)?state.focusExcludedAgents.filter(id=>typeof id==="string"):[];
        state.focusTopics=state.autoFocus?publicTopics(state.focusTopics):[];
        return state;
    }
    private saveState(s: InternalState): void { this.db.prepare("UPDATE settings SET state=? WHERE id=1").run(json(s)); }
    saveSettings(patch: FeedSettings, nextRunAt: number | null, now=Date.now(), clearFocus=false): { state: InternalState; cancelled: FeedClaim | null } {
        return this.transaction(() => {
            const old = this.state();
            const bindingChanged = old.agentId !== patch.agentId;
            const interestChanged = old.interests !== patch.interests;
            const sourcesChanged = json(old.sources)!==json(patch.sources);
            const retainedSources = new Set(patch.sources.filter(source=>old.sources.some(previous=>previous.id===source.id&&previous.kind===source.kind&&previous.target===source.target)).map(source=>source.id));
            const times = normalizeTimes(patch.times);
            const model = patch.model ?? null;
            // Clearing is a no-op while automatic focus is already off; rebinding the research Agent never clears captured focus.
            const resetFocus = (clearFocus && old.autoFocus) || old.autoFocus !== patch.autoFocus;
            // Newly excluded Agents lose their pending text in this transaction; summarized topics are kept.
            const newlyExcluded=patch.focusExcludedAgents.filter(id=>!old.focusExcludedAgents.includes(id));
            const exclusionsChanged=!!newlyExcluded.length||!old.focusExcludedAgents.every(id=>patch.focusExcludedAgents.includes(id));
            const changed = bindingChanged || resetFocus || exclusionsChanged || interestChanged || sourcesChanged || old.researchPrompt !== patch.researchPrompt || old.enabled !== patch.enabled || old.maxPosts !== patch.maxPosts || old.researchTimeoutMinutes !== patch.researchTimeoutMinutes ||
                old.timeZone !== patch.timeZone || old.model !== model || !sameTimes(old.times, times);
            if (!changed) return { state: old, cancelled: null };
            const active = this.active();
            if (active) this.finishInternal(active, "cancelled", 0, "Settings changed.");
            if (bindingChanged && old.sessionId) this.db.prepare("UPDATE sessions SET retired=1 WHERE id=?").run(old.sessionId);
            const retireClock=(bindingChanged||!patch.enabled)&&old.clockSessionId;
            if(retireClock)this.db.prepare("UPDATE clocks SET retired=1,cleanup_pending=1 WHERE id=?").run(retireClock);
            if(resetFocus)this.db.exec("DELETE FROM focus_entries");
            else if(newlyExcluded.length){const forget=this.db.prepare("DELETE FROM focus_entries WHERE agent_id=?");for(const id of newlyExcluded)forget.run(id);}
            const state: InternalState = { ...old, ...patch, times, model, version: old.version + 1, scheduleId: randomUUID(),
                ...(resetFocus?{focusSince:patch.autoFocus?now:0,focusTopics:[],focusAttemptAt:null}:{}),
                nextRunAt, sourceSeen:interestChanged?[]:old.sourceSeen.filter(item=>retainedSources.has(item.sourceId)),
                ...(bindingChanged ? { sessionId: null, bindingId: null } : {}), ...(retireClock?{clockSessionId:null,clockBindingId:null}:{}) };
            this.saveState(state);
            return { state, cancelled: active };
        });
    }
    pruneFocus(now:number):void {
        this.db.prepare("DELETE FROM focus_entries WHERE sent<=?").run(now-7*86_400_000);
    }
    recordFocus(agentId:string,since:number,entries:FocusEntry[],now:number):void {
        this.transaction(()=>{
            const s=this.state();
            if(!s.autoFocus||s.focusExcludedAgents.includes(agentId)||s.focusSince!==since)return;
            const add=this.db.prepare("INSERT OR IGNORE INTO focus_entries(agent_id,id,sent,body) VALUES(?,?,?,?)");
            for(const entry of entries)if(entry.at>since&&entry.at<=now)add.run(agentId,entry.key,entry.at,entry.text);
            this.pruneFocus(now);
            this.db.prepare("DELETE FROM focus_entries WHERE rowid NOT IN (SELECT rowid FROM focus_entries ORDER BY sent DESC,rowid DESC LIMIT ?)").run(MAX_FOCUS_ENTRIES);
        });
    }
    beginFocus(claim:FeedClaim,now:number){
        return this.transaction(()=>{
            const s=this.state();
            if(!s.autoFocus||s.version!==claim.version||this.active()?.id!==claim.id)return;
            this.pruneFocus(now);
            if(s.focusAttemptAt!==null&&sameLocalDay(s.focusAttemptAt,now,s.timeZone))return;
            const rows=this.db.prepare("SELECT agent_id,id,body FROM focus_entries WHERE body IS NOT NULL ORDER BY sent,rowid").all();
            if(!rows.length)return;
            // Reserve the local day before any await, including failures and process interruption.
            this.saveState({...s,focusAttemptAt:now});
            return {ids:rows.map(r=>({agentId:String(r.agent_id),id:String(r.id)})),messages:rows.map(r=>String(r.body)),previous:s.focusTopics};
        });
    }
    finishFocus(claim:FeedClaim,ids:ReadonlyArray<{agentId:string;id:string}>,topics:string[]):void {
        this.transaction(()=>{
            const s=this.state();
            if(!s.autoFocus||s.version!==claim.version||this.active()?.id!==claim.id)return;
            this.saveState({...s,focusTopics:topics});
            // Keep only bounded entry identities for duplicate callbacks, never the consumed text.
            const forget=this.db.prepare("UPDATE focus_entries SET body=NULL WHERE agent_id=? AND id=?");
            for(const {agentId,id} of ids)forget.run(agentId,id);
        });
    }
    /** A deleted Agent leaves neither pending text nor an exclusion entry; the settings version is unchanged. */
    forgetAgent(agentId:string):void {
        this.transaction(()=>{
            this.db.prepare("DELETE FROM focus_entries WHERE agent_id=?").run(agentId);
            const s=this.state();
            if(s.focusExcludedAgents.includes(agentId))this.saveState({...s,focusExcludedAgents:s.focusExcludedAgents.filter(id=>id!==agentId)});
        });
    }
    bind(sessionId: string, bindingId: string, agentId: string, cleanupIds:readonly string[]=[]): InternalState {
        return this.transaction(() => {
            const current = this.state();
            if (current.agentId !== agentId || this.active()) throw new Error("Feed binding changed or busy");
            if (current.sessionId && current.sessionId !== sessionId) this.db.prepare("UPDATE sessions SET retired=1 WHERE id=?").run(current.sessionId);
            this.db.prepare("INSERT INTO sessions(id,agent_id,binding_id,retired) VALUES(?,?,?,0)").run(sessionId, agentId, bindingId);
            const s = { ...current, sessionId, bindingId, version: current.version + 1 };
            this.saveState(s);
            this.markCleanupPendingInternal(cleanupIds);
            return s;
        });
    }
    detach(cleanupIds:readonly string[]=[]): void {
        this.transaction(() => {
            const s = this.state();
            if (this.active()) throw new Error("Feed busy");
            if (s.sessionId) this.db.prepare("UPDATE sessions SET retired=1 WHERE id=?").run(s.sessionId);
            this.saveState({ ...s, sessionId: null, bindingId: null, version: s.version + 1 });
            this.markCleanupPendingInternal(cleanupIds);
        });
    }
    bindClock(sessionId:string,bindingId:string,agentId:string){
        this.transaction(()=>{
            const s=this.state();
            if(!s.enabled||s.agentId!==agentId)throw new Error("Feed clock authorization changed");
            if(s.clockSessionId)this.db.prepare("UPDATE clocks SET retired=1,cleanup_pending=1 WHERE id=?").run(s.clockSessionId);
            this.db.prepare("INSERT INTO clocks(id,agent_id,binding_id) VALUES(?,?,?)").run(sessionId,agentId,bindingId);
            this.saveState({...s,clockSessionId:sessionId,clockBindingId:bindingId});
        });
    }
    retiredClocks():Array<{id:string;agentId:string;bindingId:string}>{
        return (this.db.prepare("SELECT * FROM clocks WHERE retired=1 AND cleanup_pending=1").all() as SqlRow[]).map(r=>({id:String(r.id),agentId:String(r.agent_id),bindingId:String(r.binding_id)}));
    }
    clearClockRetirement(id:string){this.db.prepare("UPDATE clocks SET cleanup_pending=0 WHERE id=? AND retired=1").run(id);}
    rollScheduledDeadline(scheduleId: string, previous: number, next: number, sharing?: FeedClaim): boolean {
        return this.transaction(() => {
            const s = this.state(), active = this.active();
            if (!s.enabled || s.scheduleId !== scheduleId || s.nextRunAt !== previous || active?.id !== sharing?.id) return false;
            if (sharing && (sharing.scheduleId !== scheduleId || sharing.sessionId !== s.sessionId || sharing.version !== s.version)) return false;
            this.saveState({ ...s, nextRunAt: next });
            return true;
        });
    }
    ownedSessions(): Array<{ id: string; agentId: string; bindingId: string; retired: boolean; cleanupPending:boolean }> {
        return (this.db.prepare("SELECT * FROM sessions ORDER BY id").all() as SqlRow[]).map(r => ({
            id: String(r.id), agentId: String(r.agent_id), bindingId: String(r.binding_id), retired: r.retired === 1, cleanupPending:r.cleanup_pending===1,
        }));
    }
    private markCleanupPendingInternal(ids:readonly string[]):void{
        for(const id of ids)this.db.prepare("UPDATE sessions SET cleanup_pending=1 WHERE id=? AND retired=1").run(id);
    }
    markCleanupPending(ids:readonly string[]):void{this.transaction(()=>this.markCleanupPendingInternal(ids));}
    clearCleanupPending(id:string):void{this.db.prepare("UPDATE sessions SET cleanup_pending=0 WHERE id=? AND retired=1").run(id);}
    active(): FeedClaim | null {
        const r = this.db.prepare("SELECT claim FROM runs WHERE status IN ('claimed','running')").get();
        return r ? parse<FeedClaim>(r.claim) : null;
    }
    run(id: string): FeedClaim | null {
        const r = this.db.prepare("SELECT claim FROM runs WHERE id=?").get(id);
        return r ? parse<FeedClaim>(r.claim) : null;
    }
    latest(): FeedRun | null {
        const row=this.db.prepare("SELECT claim FROM runs WHERE json_extract(claim,'$.trigger')!='recommend' ORDER BY started DESC,id DESC LIMIT 1").get();
        return row?publicRun(parse<FeedClaim>(row.claim)):null;
    }
    recommendationStatus(){
        const run=this.db.prepare("SELECT claim FROM runs WHERE json_extract(claim,'$.trigger')='recommend' ORDER BY started DESC,id DESC LIMIT 1").get();
        const result=this.db.prepare("SELECT claim FROM runs WHERE json_extract(claim,'$.trigger')='recommend' AND status IN ('success','no-results','partial') ORDER BY started DESC,id DESC LIMIT 1").get();
        const latest=run?parse<FeedClaim>(run.claim):null, previous=result?parse<FeedClaim>(result.claim):null;
        const sources=previous?.recommendations??[];
        const unsupported=!sources.every(isSourceMode);
        return {run:latest?publicRun(latest):null,sources:unsupported?[]:sources,stale:unsupported||!!previous&&previous.recommendationKey!==recommendationKey(this.state())};
    }
    runs(limit = 100): FeedRun[] {
        return (this.db.prepare("SELECT claim FROM runs WHERE json_extract(claim,'$.trigger')!='recommend' ORDER BY started DESC,id DESC LIMIT ?").all(limit) as SqlRow[]).map(r => publicRun(parse<FeedClaim>(r.claim)));
    }
    claim(args: { id: string; expectedVersion: number; sessionId: string; agentId: string; trigger: FeedRun["trigger"]; now: number; originalRunAt: number | null; expectedNextRunAt?: number; nextRunAt: number | null }): FeedClaim {
        return this.transaction(() => {
            const active = this.active();
            if (active) return active;
            const existing = this.run(args.id);
            if (existing) return existing;
            const s = this.state();
            if (s.version !== args.expectedVersion || s.sessionId !== args.sessionId || s.agentId !== args.agentId ||
                !hasFeedInput(s) || (args.originalRunAt !== null && (!s.enabled || s.nextRunAt !== (args.expectedNextRunAt ?? args.originalRunAt)))) throw new Error("Feed settings changed");
            const r: FeedClaim = {
                id: args.id, version: s.version, scheduleId: s.scheduleId, agentId: args.agentId, sessionId: args.sessionId,
                status: "claimed", trigger: args.trigger, startedAt: args.now, finishedAt: null,
                publishedCount: 0, originalRunAt: args.originalRunAt,
                ...(args.trigger==="recommend"?{recommendationKey:recommendationKey(s)}:{}),
            };
            this.db.prepare("INSERT INTO runs(id,status,started,claim) VALUES(?,?,?,?)").run(r.id, r.status, r.startedAt, json(r));
            if (args.originalRunAt !== null) this.saveState({ ...s, nextRunAt: args.nextRunAt });
            return r;
        });
    }
    admitToolCall(runId:string,name:string,taskId:string,limit:number):boolean{
        return this.transaction(()=>{
            if(this.active()?.id!==runId)return false;
            if(this.db.prepare("SELECT 1 FROM tool_calls WHERE run_id=? AND name=? AND task_id=?").get(runId,name,taskId))return true;
            const count=Number(this.db.prepare("SELECT COUNT(*) AS n FROM tool_calls WHERE run_id=? AND name=?").get(runId,name)?.n??0);
            if(count>=limit)return false;
            this.db.prepare("INSERT INTO tool_calls(run_id,name,task_id) VALUES(?,?,?)").run(runId,name,taskId);
            return true;
        });
    }
    hasToolCall(runId:string,name:string):boolean { return !!this.db.prepare("SELECT 1 FROM tool_calls WHERE run_id=? AND name=? LIMIT 1").get(runId,name); }
    markRunning(id: string): void {
        const r = this.run(id);
        if (r?.status === "claimed") this.db.prepare("UPDATE runs SET status='running',claim=? WHERE id=? AND status='claimed'").run(json({ ...r, status: "running" }), id);
    }
    seenSourceKeys():Set<string> {
        return new Set(this.state().sourceSeen.map(sourceItemKey));
    }
    recordSourceBatch(id:string,batch:SourceBatch,collectedAt:number):boolean{
        return this.transaction(()=>{
            const r=this.run(id),s=this.state();
            if(!r||r.status!=="running"||r.version!==s.version||r.sessionId!==s.sessionId||r.sourceBatch)return false;
            if(this.db.prepare("UPDATE runs SET claim=? WHERE id=? AND status='running'").run(json({...r,sourceBatch:batch}),id).changes!==1)return false;
            const successful=new Set(batch.successfulSourceIds);
            if(successful.size)this.saveState({...s,sources:s.sources.map(source=>successful.has(source.id)?{...source,lastSuccessAt:collectedAt}:source)});
            return true;
        });
    }
    stage(id: string, submission: VerifiedSubmission, stagedSubmissionId?: number): boolean {
        const r = this.run(id), s = this.state();
        if (!r || !["running","claimed"].includes(r.status) || r.version !== s.version || r.sessionId !== s.sessionId) return false;
        return Number(this.db.prepare("UPDATE runs SET staged=?,claim=? WHERE id=? AND staged IS NULL AND status IN ('running','claimed')").run(json(submission), json({...r,stagedSubmissionId}), id).changes) === 1;
    }
    staged(id: string): VerifiedSubmission | null {
        const r = this.db.prepare("SELECT staged FROM runs WHERE id=?").get(id);
        return r?.staged ? parse<VerifiedSubmission>(r.staged) : null;
    }
    cancel(): FeedClaim | null {
        return this.transaction(() => {
            const r = this.active();
            if (r) this.finishInternal(r, "cancelled", 0, "Cancelled by user.");
            return r;
        });
    }
    fail(id: string, message: string): void {
        this.transaction(() => {
            const r = this.run(id);
            if (r && ["claimed","running"].includes(r.status)) this.finishInternal(r, "failed", 0, message.slice(0, 300));
        });
    }
    private finishInternal(r: FeedClaim, status: RunStatus, count: number, message?: string, now = Date.now()): void {
        const {sourceBatch:_,...claim}=r;
        const settled = { ...claim, status, publishedCount: count, finishedAt: now, ...(message ? { message } : {}) };
        this.db.prepare("UPDATE runs SET status=?,claim=?,staged=NULL WHERE id=?").run(status, json(settled), r.id);
    }
    publish(id: string, now: number): FeedRun | null {
        return this.transaction(() => {
            const r = this.run(id), s = this.state();
            if (!r || !["running","claimed"].includes(r.status)) return r ? publicRun(r) : null;
            if (r.version !== s.version || r.sessionId !== s.sessionId || r.scheduleId !== s.scheduleId) {
                this.finishInternal(r, "cancelled", 0, "Authorization changed.", now); return publicRun(this.run(id)!);
            }
            const staged = this.staged(id);
            if (!staged || staged.coverage === "failed" || (staged.rejected > 0 && (r.trigger==="recommend"?!staged.recommendations?.length:staged.candidates.length===0))) {
                this.finishInternal(r, "failed", 0, staged?.message ?? "No verified submission.", now); return publicRun(this.run(id)!);
            }
            if(r.trigger==="recommend"){
                if(!staged.recommendations){this.finishInternal(r,"failed",0,"No verified recommendations.",now);return publicRun(this.run(id)!);}
                const status=staged.rejected>0?"partial":staged.recommendations.length?"success":"no-results";
                this.finishInternal({...r,recommendations:staged.recommendations},status,0,staged.message,now);
                return publicRun(this.run(id)!);
            }
            let count = 0;
            for (const c of staged.candidates) {
                if (count >= s.maxPosts) break;
                if (c.kind === "observation") {
                    // A recorded page state is not a publication and never gets an invented date.
                    if (c.publishedAt !== null || !r.sourceBatch?.pages.length) continue;
                } else if (c.kind === "resource") {
                    if (c.publishedAt !== null) continue;
                } else if (c.publishedAt === null || c.publishedAt > now || c.publishedAt < r.startedAt-(c.kind==="news"?2:7)*86_400_000) continue;
                const duplicate = this.db.prepare("SELECT id FROM posts WHERE event_key=? OR fingerprint=?").get(c.eventKey, c.fingerprint);
                if (duplicate) continue;
                const prior = this.db.prepare("SELECT revision FROM posts WHERE url=? ORDER BY collected DESC LIMIT 1").get(c.canonicalUrl);
                if (prior && (!c.eventRevision || prior.revision === c.eventRevision ||
                    this.db.prepare("SELECT id FROM posts WHERE url=? AND revision=?").get(c.canonicalUrl,c.eventRevision))) continue;
                const postId = randomUUID();
                const stored: Array<{credit?: string; sourceUrl: string; contentType: string; bytes: Buffer}> = [];
                for (const image of c.images ?? []) {
                    const bytes = Buffer.from(image.base64, "base64");
                    if (!bytes.length) continue;
                    let credit: string | undefined;
                    try { credit = new URL(image.sourceUrl).hostname; } catch {}
                    stored.push({ ...(credit ? { credit } : {}), sourceUrl: image.sourceUrl, contentType: image.contentType, bytes });
                }
                const images = stored.map(({ credit }) => ({ ...(credit ? { credit } : {}) }));
                const post: FeedPost = { id: postId, kind:c.kind, title: c.title, summary: c.summary, reason: c.reason, url: c.url,
                    source: c.source, publishedAt: c.publishedAt, dateOnly:c.dateOnly, collectedAt: now, favorite: false,
                    ...(c.tags?.length ? { tags: c.tags } : {}), ...(images.length ? { images } : {}) };
                this.db.prepare("INSERT INTO posts(id,run_id,collected,url,event_key,revision,fingerprint,data) VALUES(?,?,?,?,?,?,?,?)")
                    .run(post.id, id, now, c.canonicalUrl,c.eventKey,c.eventRevision,c.fingerprint,json(post));
                stored.forEach((image, position) => this.db.prepare("INSERT INTO post_images_multi(post_id,position,source_url,content_type,bytes) VALUES(?,?,?,?,?)")
                    .run(postId, position, image.sourceUrl, image.contentType, image.bytes));
                count++;
            }
            const status = staged.coverage === "partial" || staged.rejected > 0 || !!r.sourceBatch?.failed ? "partial" : count ? "success" : "no-results";
            this.finishInternal(r,status,count,staged.message??(r.sourceBatch?.failed?"Some subscription sources could not be fully collected or reviewed.":undefined),now);
            // Source cursor/seen identities advance only with verified complete research; failed or
            // unpresented sources retain their old cursor. Existing events also dedupe publications.
            if(staged.sourcesResearched&&r.sourceBatch){
                const examined=new Map(s.sourceSeen.filter(item=>item.publishedAt>=now-8*86_400_000).map(item=>[sourceItemKey(item),item]));
                for(const {sourceId,id,publishedAt} of r.sourceBatch.items)examined.set(sourceItemKey({sourceId,id}),{sourceId,id,publishedAt});
                const sourceIds=new Set(s.sources.map(source=>source.id));
                const sourceSeen=[...examined.values()].filter(item=>sourceIds.has(item.sourceId));
                this.saveState({...s,sourceSeen,...(status!=="partial"?{lastSuccessAt:now}:{})});
            }else if(status!=="partial")this.saveState({...s,lastSuccessAt:now});
            return publicRun(this.run(id)!);
        });
    }
    recentEvents(limit=30):Array<{title:string;url:string;eventKey:string;revision:string|null}> {
        return (this.db.prepare("SELECT data,event_key,revision FROM posts ORDER BY collected DESC,id DESC LIMIT ?").all(limit) as SqlRow[]).map(r=>{
            const post=parse<FeedPost>(r.data);
            return {title:post.title,url:post.url,eventKey:String(r.event_key),revision:r.revision===null?null:String(r.revision)};
        });
    }
    posts(limit: number, before?: string, favoriteOnly = false): { posts: FeedPost[]; nextCursor: string | null } {
        const clauses: string[] = [], args: Array<string|number> = [];
        if (before) {
            // Encode the sort key itself, so deleting the last item of a page never invalidates its cursor.
            const match = /^(\d+)\.([0-9a-f-]{36})$/i.exec(before);
            const collected = Number(match?.[1]);
            if (!match || !Number.isSafeInteger(collected)) throw new Error("Invalid cursor");
            clauses.push("(collected < ? OR (collected = ? AND id < ?))");
            args.push(collected,collected,match[2]!);
        }
        if (favoriteOnly) clauses.push("favorite=1");
        const rows = this.db.prepare("SELECT data,favorite FROM posts" + (clauses.length ? " WHERE " + clauses.join(" AND ") : "") + " ORDER BY collected DESC,id DESC LIMIT ?").all(...args,limit+1) as SqlRow[];
        const posts = rows.slice(0,limit).map(r => {
            const post = parse<FeedPost>(r.data);
            return { ...post, favorite: r.favorite === 1 };
        });
        const last = posts.at(-1);
        return { posts, nextCursor: rows.length > limit && last ? String(last.collectedAt)+"."+last.id : null };
    }
    image(postId: string, index = 0): {contentType: string; bytes: Uint8Array<ArrayBuffer>} | undefined {
        const row = this.db.prepare("SELECT content_type,bytes FROM post_images_multi WHERE post_id=? AND position=?").get(postId, index);
        if (row?.bytes instanceof Uint8Array && typeof row.content_type === "string")
            return { contentType: row.content_type, bytes: new Uint8Array(row.bytes) };
    }
    deletePost(id: string): boolean {
        return Number(this.db.prepare("DELETE FROM posts WHERE id=?").run(id).changes) === 1;
    }
    favorite(id: string, favorite: boolean): {post:FeedPost;changed:boolean} {
        return this.transaction(()=>{
            const row=this.db.prepare("SELECT data,favorite FROM posts WHERE id=?").get(id);
            if(!row)throw new Error("Post not found");
            const changed=(row.favorite===1)!==favorite;
            if(changed)this.db.prepare("UPDATE posts SET favorite=? WHERE id=?").run(favorite?1:0,id);
            return {post:{...parse<FeedPost>(row.data),favorite},changed};
        });
    }
}
export function publicRun(r: FeedClaim): FeedRun {
    const { id,status,trigger,startedAt,finishedAt,publishedCount,message } = r;
    return { id,status,trigger,startedAt,finishedAt,publishedCount,...(message ? { message } : {}) };
}
