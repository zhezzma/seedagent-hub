/** Agent-owned real PTYs with bounded persistent output. Never replay a process after service restart. */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, unlinkSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ExtensionContext } from "@seedagent/sdk";
import { decodeSessionId } from "@seedagent/sdk";
import type { RemoteTerminal } from "@earendil-works/pi-env";
import { writeFileAtomicSync } from "../../shared/atomic-write.js";
import { PiTerminalEngine, type TerminalEngine } from "./terminal-engine.js";

const MAX_TAIL = 128 * 1024;
export const MAX_INPUT_BYTES = 64 * 1024;
const MAX_OUTPUT = 64 * 1024;
const MAX_RECORD_BYTES = Math.ceil(MAX_TAIL/3)*4+16*1024;
const MAX_RUNNING_PER_AGENT = 8;
const MAX_RUNNING_TOTAL = 16;
const MAX_RECORDS = 64;
const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REQUEST_RE = /^[\w:-]{1,128}$/;
export type TerminalCwdScope = "workspace" | "session";
type TerminalStatus = "opening" | "running" | "exited" | "stopped" | "interrupted" | "failed";
export interface TerminalRow {
    id: string; agentId: string; sessionId?: string; name: string; cwd: string; cwdScope?: TerminalCwdScope;
    status: TerminalStatus; pid?: number; startedAt: number; exitCode?: number;
    cols: number; rows: number; reason?: string; needsCleanup?: true;
}
export interface TerminalOpenInput {
    sessionId?: string; name?: string; cwd?: string; cwdScope?: TerminalCwdScope; command?: string;
    cols?: number; rows?: number; requestId: string;
}
interface RecordData {
    // Existing persisted field: canonical selected root (workspace, or session when row.cwdScope says so).
    row: TerminalRow; requestId: string; workspaceRoot: string; holderId?: string; tail: Buffer; end: number;
    handle?: RemoteTerminal;
}
interface SavedRecord {
    row: TerminalRow; requestId: string; workspaceRoot: string; holderId?: string; dataBase64: string; end: number;
}
export interface TerminalOutput { from: number; end: number; skipped: number; dataBase64: string; terminal: TerminalRow; }
export class TerminalError extends Error {
    constructor(message: string, readonly status: 400 | 404 | 409 | 503 = 400) { super(message); }
}
const active = (r: TerminalRow) => r.status === "opening" || r.status === "running";
const needsClose = (r: TerminalRow) => active(r) || r.needsCleanup === true;
const size = (value: number | undefined, fallback: number, min: number, max: number) => {
    const n = value ?? fallback;
    if (!Number.isInteger(n) || n < min || n > max) throw new TerminalError("Invalid terminal dimensions");
    return n;
};
function isMissing(error: unknown) { return (error as { code?: string })?.code === "ENOENT"; }
function safeName(value: string | undefined) {
    if (value === undefined) return "Terminal";
    if (typeof value !== "string" || !value.trim() || value.length > 80 || /[\0-\x1f\x7f]/.test(value))
        throw new TerminalError("Invalid terminal name");
    return value.trim();
}
function shellEnv(): Record<string,string> {
    // Neither host tokens nor arbitrary model-provided environment enter the shell.
    const allowed = new Set(["path","home","userprofile","appdata","localappdata","temp","tmp","systemroot","windir","systemdrive","comspec","pathext","shell","lang","language","lc_all","lc_ctype","username","user","logname"]);
    return { ...Object.fromEntries(Object.entries(process.env).filter(([k,v]) => allowed.has(k.toLowerCase()) && v !== undefined) as [string,string][]),
        TERM: "xterm-256color", COLORTERM: "truecolor" };
}
function shellArgv() { return process.platform === "win32"
    ? [join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), "-NoLogo", "-NoProfile"]
    : ["/bin/bash", "--noprofile", "--norc"]; }

export class TerminalStore {
    readonly scope: string;
    readonly engine: TerminalEngine;
    private readonly dir: string;
    private records = new Map<string, RecordData>();
    private dirty = new Set<RecordData>();
    private timer?: ReturnType<typeof setTimeout>;
    private line: Promise<unknown> = Promise.resolve();
    private stopped = false;
    private retiredAgents = new Map<string,unknown>();
    private removingSessions = new Set<string>();
    private pendingOpens = new Set<{agentId:string;sessionId?:string;cancelled:boolean}>();
    private ready: Promise<void> = Promise.resolve();
    private started = false;
    private cleanupFailed = false;
    private reconciling = false;

    constructor(private readonly ctx: ExtensionContext, engine: TerminalEngine = new PiTerminalEngine(ctx)) {
        this.engine = engine;
        this.dir = join(ctx.paths.dataDir, "terminals");
        const root = realpathSync(ctx.paths.rootDir);
        const identity = process.platform === "win32" ? root.toLowerCase() : root;
        this.scope = "seedagent:project-runtime:" + createHash("sha256").update(identity).digest("hex");
    }
    private serialize<T>(job: () => T | Promise<T>): Promise<T> {
        const result = this.line.then(job);
        this.line = result.catch(() => {});
        return result;
    }
    private persist(record: RecordData) {
        const saved: SavedRecord = { row: record.row, requestId: record.requestId, workspaceRoot: record.workspaceRoot, holderId: record.holderId,
            dataBase64: record.tail.toString("base64"), end: record.end };
        writeFileAtomicSync(join(this.dir, record.row.id + ".json"), JSON.stringify(saved), { mode: 0o600, dirMode: 0o700, windowsRetry: {} });
        this.dirty.delete(record);
    }
    private markDirty(record: RecordData) {
        this.dirty.add(record);
        if (!this.timer) {
            this.timer = setTimeout(() => { this.timer = undefined; this.flush(); }, 1000);
            this.timer.unref?.();
        }
    }
    private flush() {
        for (const record of this.dirty) {
            try { this.persist(record); }
            catch { this.ctx.log.warn("[project-runtime] Could not persist terminal output"); }
        }
    }
    private append(record: RecordData, bytes: Uint8Array, offset: number) {
        if (this.records.get(record.row.id) !== record || !bytes.length || !Number.isSafeInteger(offset) || offset < 0) return;
        const skip = Math.max(0, record.end - offset);
        if (skip >= bytes.length) return;
        if (offset > record.end) record.tail = Buffer.alloc(0);
        const added = bytes.subarray(skip);
        record.end = offset + bytes.length;
        record.tail = added.byteLength >= MAX_TAIL
            ? Buffer.from(added.subarray(-MAX_TAIL))
            : Buffer.concat([record.tail.subarray(Math.max(0,record.tail.length-(MAX_TAIL-added.byteLength))), added]);
        this.markDirty(record);
    }
    private changed(agentId:string) {
        try {this.ctx.events.broadcast({agentId,event:"ext.project_runtime_changed",data:{agentId}});}
        catch { /* notification does not change native state */ }
    }
    private finish(record: RecordData, status: TerminalStatus, reason?: string, exitCode?: number, needsCleanup = false) {
        record.row.status = status;
        if(needsCleanup) record.row.needsCleanup=true; else delete record.row.needsCleanup;
        if (reason === undefined) delete record.row.reason; else record.row.reason = reason;
        if (exitCode !== undefined) record.row.exitCode = exitCode;
        record.handle = undefined;
        this.persist(record);
        this.changed(record.row.agentId);
    }
    /** Startup owns only this installation's native scope. Never re-open old commands. */
    start() {
        if(this.started)return;
        mkdirSync(this.dir, { recursive: true, mode: 0o700 });
        for (const file of readdirSync(this.dir)) {
            if (!file.endsWith(".json") || !ID_RE.test(file.slice(0,-5))) continue;
            try {
                const path = join(this.dir,file);
                if (statSync(path).size>MAX_RECORD_BYTES) continue;
                const saved = JSON.parse(readFileSync(path, "utf8")) as SavedRecord;
                if (saved.row.id !== file.slice(0,-5) || typeof saved.row.agentId !== "string"
                    || typeof saved.workspaceRoot !== "string" || (saved.row.cwdScope!==undefined&&saved.row.cwdScope!=="session"&&saved.row.cwdScope!=="workspace") || !Number.isSafeInteger(saved.end) || saved.end < 0 || typeof saved.dataBase64 !== "string") continue;
                const tail = Buffer.from(Buffer.from(saved.dataBase64,"base64").subarray(-MAX_TAIL));
                const record: RecordData = {row:saved.row,requestId:saved.requestId,workspaceRoot:saved.workspaceRoot,holderId:saved.holderId,
                    tail:tail.subarray(Math.max(0,tail.length-saved.end)),end:saved.end};
                this.records.set(record.row.id,record);
                if (active(record.row)) this.finish(record,"interrupted","Service restarted; command was not replayed",undefined,true);
            } catch { this.ctx.log.warn("[project-runtime] Invalid stored terminal record"); }
        }
        // Native holders can survive a standalone server restart; first reconcile them and kill
        // this exact scope, then allow a new command. Do not block listening on daemon startup.
        this.started = true;
        this.reconciling = true;
        this.ready = this.serialize(() => this.cleanupScope())
            .catch(() => { this.cleanupFailed = true; })
            .finally(() => { this.reconciling = false; });
    }
    private async cleanupScope() {
        if (!this.engine.status().available) {
            if(this.cleanupFailed||[...this.records.values()].some(record=>needsClose(record.row)))
                throw new TerminalError("Native scope cleanup not confirmed",503);
            return;
        }
        const holders=await this.engine.list(this.scope);
        const results=await Promise.allSettled(holders.map(async holder=>{
            try {await this.engine.close(this.scope,holder.id);}
            catch(error){if(!isMissing(error))throw error;}
        }));
        if(results.some(result=>result.status==="rejected"))throw new TerminalError("Native scope cleanup not confirmed",503);
        for(const record of this.records.values()) if(record.row.needsCleanup) {
            delete record.row.needsCleanup; this.persist(record); this.changed(record.row.agentId);
        }
    }
    private async closeExact(record:RecordData) {
        if(record.holderId) {
            try { await this.engine.close(this.scope,record.holderId); }
            catch(e){if(!isMissing(e))throw e;}
        } else {
            const holders=await this.engine.list(this.scope);
            for(const holder of holders) if((holder.tag as {id?:unknown}|undefined)?.id===record.row.id) {
                try {await this.engine.close(this.scope,holder.id);}
                catch(e){if(!isMissing(e))throw e;}
            }
        }
    }
    async install() {
        if (this.stopped) throw new TerminalError("Service is stopping",503);
        const result = await this.engine.install();
        if (!this.stopped) await this.serialize(async () => {
            if (![...this.records.values()].some(r=>active(r.row))) {
                await this.cleanupScope();
                this.cleanupFailed = false;
            }
        });
        return result;
    }
    checkAgent(agentId: string) {
        if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(agentId) || !this.ctx.agents.has(agentId))
            throw new TerminalError("Agent not found",404);
        if(this.retiredAgents.has(agentId)) {
            if(this.retiredAgents.get(agentId)===this.ctx.agents.load(agentId).createdAt) throw new TerminalError("Agent is being deleted",409);
            this.retiredAgents.delete(agentId);
        }
        if (this.ctx.agents.isExtensionDisabled(this.ctx.id,agentId)) throw new TerminalError("Project runtime is disabled for this agent",409);
    }
    private async checkSession(agentId:string, sessionId?:string) {
        if (sessionId === undefined) return;
        if (typeof sessionId !== "string" || decodeSessionId(sessionId)?.agentId !== agentId)
            throw new TerminalError("Session does not belong to this agent",404);
        const info = await this.ctx.sessions.getSessionDetail(sessionId);
        if (this.removingSessions.has(sessionId) || !info || info.agentId !== agentId || info.deleted === true || info.archived === true) throw new TerminalError("Session not found",404);
    }
    private workspace(agentId:string) {
        return realpathSync(this.ctx.paths.resolveExecutionCwd(this.ctx.agents.load(agentId)));
    }
    private samePath(left:string,right:string):boolean {
        return process.platform==="win32"?left.toLowerCase()===right.toLowerCase():left===right;
    }
    private within(root:string,path:string):boolean {
        const rel=relative(root,path);
        return rel!==".."&&!rel.startsWith(".."+sep)&&!isAbsolute(rel);
    }
    private validateCwd(cwd: unknown): asserts cwd is string|undefined {
        if (cwd !== undefined && (typeof cwd !== "string" || cwd.length > 1024 || cwd.includes("\0")))
            throw new TerminalError("Invalid terminal directory");
    }
    private sessionPath(sessionId:string):string {
        if(typeof this.ctx.paths.sessionDataDir!=="function")throw new TerminalError("Update SeedAgent to use a session terminal",503);
        const dir=this.ctx.paths.sessionDataDir(sessionId),base=resolve(this.ctx.paths.rootDir);
        if(!isAbsolute(dir)||!this.within(base,resolve(dir))||this.samePath(base,resolve(dir)))
            throw new TerminalError("Session directory is outside the host data root");
        return resolve(dir);
    }
    /** Session directories are host-owned, not arbitrary user-selected roots.
     * Inspect every component from the canonical data root, including junctions.
     * Only create the exact session root (and its host-owned parents), never a requested child. */
    private resolveSessionCwd(sessionId:string,cwd?:string,allowCreate=false) {
        const logical=this.sessionPath(sessionId);
        const target=resolve(logical,cwd||".");
        if(!this.within(logical,target)) throw new TerminalError("Terminal directory must be inside the current session directory");
        const base=realpathSync(this.ctx.paths.rootDir);
        const relativeRoot=relative(resolve(this.ctx.paths.rootDir),logical);
        const requested=relative(logical,target);
        const root=join(base,relativeRoot),dir=join(root,requested);
        const create=allowCreate&&!requested;
        let current=base;
        for(const part of relative(base,dir).split(sep)){
            // On Windows, reject reserved/alias components even before mkdir.
            if(!part||part==="."||part===".."||/[\0-\x1f\x7f]/.test(part)||
                process.platform==="win32"&&(/[<>:"|?*]/.test(part)||/[. ]$/.test(part)||/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)))
                throw new TerminalError("Invalid session directory");
            current=join(current,part);
            let stat;
            try {stat=lstatSync(current);}
            catch(error){
                if(!isMissing(error)||!create)throw new TerminalError("Terminal session directory does not exist");
                try {mkdirSync(current,{mode:0o700});stat=lstatSync(current);}
                catch {throw new TerminalError("Cannot create terminal session directory");}
            }
            if(stat.isSymbolicLink()||!stat.isDirectory()||!this.samePath(realpathSync(current),current))
                throw new TerminalError("Linked or non-regular session directory");
        }
        return {root,cwd:dir};
    }
    private assertCurrentRoot(record:RecordData) {
        if(record.row.cwdScope==="session"){
            if(!record.row.sessionId)throw new TerminalError("Terminal session is unavailable",409);
            try{
                // Revalidate both the exact session root and retained cwd.
                const session=this.resolveSessionCwd(record.row.sessionId);
                if(!this.samePath(session.root,record.workspaceRoot)||!this.within(session.root,record.row.cwd))
                    throw new TerminalError("Terminal session directory changed",409);
                const resolved=this.resolveSessionCwd(record.row.sessionId,relative(session.root,record.row.cwd));
                if(!this.samePath(resolved.cwd,record.row.cwd))throw new TerminalError("Terminal session directory changed",409);
            }catch{throw new TerminalError("Terminal session directory is unavailable; stop the terminal",409);}
            return;
        }
        const current=this.workspace(record.row.agentId);
        if(!this.samePath(current,record.workspaceRoot)) throw new TerminalError("Terminal belongs to the previous workspace; stop it before opening another",409);
    }
    private resolveCwd(root: string, cwd?: string) {
        this.validateCwd(cwd);
        let dir: string;
        try { dir = realpathSync(resolve(root,cwd || ".")); }
        catch { throw new TerminalError("Terminal directory does not exist"); }
        if (!this.within(root,dir)|| !statSync(dir).isDirectory())
            throw new TerminalError("Terminal directory must be inside the agent workspace");
        return dir;
    }
    private resolveOpenDirectory(agentId:string,input:TerminalOpenInput):{scope:TerminalCwdScope;root:string;cwd:string}{
        const scope=input.cwdScope??(input.sessionId&&input.cwd&&isAbsolute(input.cwd)&&typeof this.ctx.paths.sessionDataDir==="function"&&this.within(this.sessionPath(input.sessionId),resolve(input.cwd))?"session":"workspace");
        if(scope==="session"){
            if(!input.sessionId)throw new TerminalError("Current session is required for a session terminal");
            return {scope,...this.resolveSessionCwd(input.sessionId,input.cwd,true)};
        }
        const root=this.workspace(agentId);
        return {scope,root,cwd:this.resolveCwd(root,input.cwd)};
    }
    private record(agentId: string,id: string): RecordData {
        this.checkAgent(agentId);
        const record = this.records.get(id);
        if (!record || record.row.agentId !== agentId) throw new TerminalError("Terminal not found",404);
        return record;
    }
    private remove(record: RecordData) {
        this.dirty.delete(record);
        try { unlinkSync(join(this.dir,record.row.id+".json")); }
        catch (e) { if (!isMissing(e)) throw e; }
        this.records.delete(record.row.id);
        this.changed(record.row.agentId);
    }
    private trimEnded() {
        if (this.records.size < MAX_RECORDS) return;
        const ended = [...this.records.values()].filter(r=>!needsClose(r.row)).sort((a,b)=>a.row.startedAt-b.row.startedAt);
        for (const r of ended) { this.remove(r); if (this.records.size < MAX_RECORDS) break; }
        if (this.records.size >= MAX_RECORDS) throw new TerminalError("Terminal record limit reached",409);
    }
    private watch(record: RecordData, handle: RemoteTerminal) {
        record.handle = handle;
        void handle.exited.then(code => this.serialize(async () => {
            if (record.handle !== handle || !active(record.row)) return;
            this.finish(record,"exited",undefined,code);
            if (record.holderId) {
                try { await this.engine.close(this.scope,record.holderId); }
                catch { /* already ended; startup reconciles retained holder */ }
            }
        }), () => {
            if (record.handle !== handle || !active(record.row)) return;
            record.handle = undefined;
        }).catch(() => {});
    }
    private async ensureHandle(record: RecordData) {
        if (record.row.status !== "running") throw new TerminalError("Terminal is not running",409);
        if (record.handle) return record.handle;
        if (!record.holderId) throw new TerminalError("Terminal attachment is unavailable",503);
        try {
            const handle = await this.engine.attach({scope:this.scope,id:record.holderId,from:record.end,
                onData:(bytes,offset)=>this.append(record,bytes,offset)});
            this.watch(record,handle);
            return handle;
        } catch(e) {
            if (isMissing(e)) { this.finish(record,"interrupted","Native terminal no longer exists"); throw new TerminalError("Terminal was interrupted",409); }
            throw new TerminalError("Terminal connection is unavailable",503);
        }
    }
    async open(agentId: string,input: TerminalOpenInput): Promise<TerminalRow> {
        const guard={agentId,sessionId:input?.sessionId,cancelled:false};
        this.pendingOpens.add(guard);
        try {
            await this.ready;
            this.checkAgent(agentId);
            // SessionInfo may acquire the host agent lock. Never await it inside
            // our serialize line: purge hooks hold that lock while removing PTYs.
            await this.checkSession(agentId,input?.sessionId);
            return await this.serialize(async () => {
                this.checkAgent(agentId);
                if(guard.cancelled) throw new TerminalError("Terminal owner was deleted",409);
                if (this.stopped || this.ctx.host.isShuttingDown()) throw new TerminalError("Service is stopping",503);
                if (typeof input?.requestId !== "string" || !REQUEST_RE.test(input.requestId)) throw new TerminalError("Invalid requestId");
                this.validateCwd(input.cwd);
                if(input.cwdScope!==undefined&&input.cwdScope!=="workspace"&&input.cwdScope!=="session")throw new TerminalError("Invalid terminal directory scope");
                if(input.cwdScope==="session"&&!input.sessionId)throw new TerminalError("Current session is required for a session terminal");
                const existing = [...this.records.values()].find(r=>r.row.agentId===agentId && r.row.sessionId===input.sessionId && r.requestId===input.requestId);
                if (existing) return {...existing.row};
                if (this.cleanupFailed) {
                    try { await this.cleanupScope(); this.cleanupFailed = false; }
                    catch { throw new TerminalError("Previous terminal cleanup is not confirmed",503); }
                }
                if (!this.engine.status().available) throw new TerminalError("Install the terminal engine first",503);
                const running = [...this.records.values()].filter(r=>needsClose(r.row));
                if (running.length>=MAX_RUNNING_TOTAL || running.filter(r=>r.row.agentId===agentId).length>=MAX_RUNNING_PER_AGENT)
                    throw new TerminalError("Running terminal limit reached",409);
                const name=safeName(input.name);
                const cols=size(input.cols,80,10,400),rows=size(input.rows,24,5,200);
                if (input.command!==undefined && (typeof input.command!=="string" || Buffer.byteLength(input.command)>MAX_INPUT_BYTES || input.command.includes("\0")))
                    throw new TerminalError("Invalid terminal command");
                const selected=this.resolveOpenDirectory(agentId,input);
                this.trimEnded();
                const row:TerminalRow={id:randomUUID(),agentId,sessionId:input.sessionId,name,cwd:selected.cwd,cwdScope:selected.scope,status:"opening",startedAt:Date.now(),cols,rows};
                const record:RecordData={row,requestId:input.requestId,workspaceRoot:selected.root,tail:Buffer.alloc(0),end:0};
                this.persist(record); this.records.set(row.id,record); this.changed(row.agentId);
                try {
                    const handle=await this.engine.open({cwd:row.cwd,argv:shellArgv(),inheritEnv:false,env:shellEnv(),cols,rows,
                        keep:{scope:this.scope,tag:{id:row.id,agentId,sessionId:input.sessionId??null}},
                        onData:(bytes,offset)=>this.append(record,bytes,offset)});
                    record.holderId=handle.kept;
                    this.watch(record,handle);
                    if (!record.holderId) throw new Error("The daemon did not keep the terminal");
                    const native=(await this.engine.list(this.scope)).find(t=>t.id===record.holderId);
                    if (!native) throw new Error("Native terminal identity is unavailable");
                    row.pid=native.pid; row.startedAt=native.startedAt; row.status="running";
                    if (native.exitCode !== null) {
                        this.finish(record,"exited",undefined,native.exitCode);
                        try { await this.engine.close(this.scope,record.holderId); } catch { /* ended */ }
                        return {...row};
                    }
                    // Deletion/shutdown can begin while the native open is in flight.
                    this.checkAgent(agentId);
                    this.assertCurrentRoot(record);
                    if(guard.cancelled||this.stopped||this.ctx.host.isShuttingDown()||(input.sessionId&&this.removingSessions.has(input.sessionId)))
                        throw new TerminalError("Terminal owner is closing",409);
                    this.persist(record);
                    this.changed(row.agentId);
                    if (input.command) handle.write(input.command+"\r");
                    return {...row};
                } catch(e) {
                    let unconfirmed=false;
                    try { await this.closeExact(record); }
                    catch { unconfirmed=true; } // Do not pretend an unknown native side effect was stopped.
                    this.finish(record,"failed",unconfirmed?"Terminal open failed; native close not confirmed":"Terminal could not be opened",undefined,unconfirmed);
                    this.ctx.log.warn("[project-runtime] Native terminal open failed");
                    if(e instanceof TerminalError && !unconfirmed) throw e;
                    throw new TerminalError("Terminal could not be opened",503);
                }
            });
        } finally { this.pendingOpens.delete(guard); }
    }
    /** Maintenance can never silently kill an active/uncertain PTY, even for retired Agents. */
    maintenanceBusy(): boolean {
        return this.reconciling || this.cleanupFailed || this.pendingOpens.size > 0 ||
            [...this.records.values()].some(record => needsClose(record.row));
    }
    list(agentId: string) {
        this.checkAgent(agentId);
        return [...this.records.values()].filter(r=>r.row.agentId===agentId).map(r=>({...r.row}));
    }
    async output(agentId:string,id:string,requested=0):Promise<TerminalOutput> {
        await this.ready;
        return this.serialize(async()=>{
            const record=this.record(agentId,id);
            if (!Number.isSafeInteger(requested)||requested<0||requested>record.end) throw new TerminalError("Invalid output cursor");
            if(record.row.status==="running"&&!record.handle) {
                try { await this.ensureHandle(record); } catch (e) { if(record.row.status==="running") throw e; }
            }
            const oldest=record.end-record.tail.length,from=Math.max(oldest,requested);
            const data=record.tail.subarray(from-oldest,from-oldest+MAX_OUTPUT);
            return {from,end:from+data.length,skipped:from-requested,dataBase64:data.toString("base64"),terminal:{...record.row}};
        });
    }
    private assertWritable(record:RecordData) {
        this.checkAgent(record.row.agentId);
        this.assertCurrentRoot(record);
        if (this.stopped || this.ctx.host.isShuttingDown()) throw new TerminalError("Service is stopping",503);
        if (record.row.sessionId && this.removingSessions.has(record.row.sessionId)) throw new TerminalError("Terminal owner is closing",409);
    }
    async input(agentId:string,id:string,data:string|Uint8Array) {
        if ((typeof data!=="string" && !(data instanceof Uint8Array)) ||
            (typeof data==="string"?Buffer.byteLength(data):data.length)>MAX_INPUT_BYTES)
            throw new TerminalError("Invalid terminal input");
        await this.ready;
        return this.serialize(async()=>{
            const r=this.record(agentId,id);
            this.assertWritable(r);
            const h=await this.ensureHandle(r);
            this.assertWritable(r);
            h.write(data); // Native API sends input; it does not assert command completion.
            return {...r.row};
        });
    }
    async resize(agentId:string,id:string,cols:number,rows:number) {
        const c=size(cols,80,10,400),r=size(rows,24,5,200);
        await this.ready;
        return this.serialize(async()=>{
            const record=this.record(agentId,id);
            this.assertWritable(record);
            const h=await this.ensureHandle(record);
            this.assertWritable(record);
            h.resize(c,r);record.row.cols=c;record.row.rows=r;this.markDirty(record);
            return {...record.row};
        });
    }
    private async closeRecord(record:RecordData,status:TerminalStatus) {
        if(!needsClose(record.row)) return;
        try { await this.closeExact(record); }
        catch {
            this.finish(record,"interrupted","Native close not confirmed; retry Stop",undefined,true);
            throw new TerminalError("Native close not confirmed; retry Stop",503);
        }
        this.finish(record,status,status==="interrupted"?"Service stopped; command was not replayed":undefined);
    }
    async stop(agentId:string,id:string) {
        await this.ready;
        return this.serialize(async()=>{const r=this.record(agentId,id);await this.closeRecord(r,"stopped");return {...r.row};});
    }
    async delete(agentId:string,id:string) {
        return this.serialize(()=>{const r=this.record(agentId,id);if(needsClose(r.row))throw new TerminalError("Stop terminal before deleting it",409);this.remove(r);});
    }
    async removeOwned(agentId:string,sessionId?:string) {
        // Startup compensation may reach this hook before server.onStart.
        // Load the persisted records exactly once before reporting success.
        this.start();
        for(const guard of this.pendingOpens) if(guard.agentId===agentId&&(sessionId===undefined||guard.sessionId===sessionId)) guard.cancelled=true;
        if (sessionId) this.removingSessions.add(sessionId);
        else if (this.ctx.agents.has(agentId)) this.retiredAgents.set(agentId,this.ctx.agents.load(agentId).createdAt);
        try {
            await this.serialize(async()=>{
                let failed=false;
                for(const r of [...this.records.values()]) if(r.row.agentId===agentId&&(sessionId===undefined||r.row.sessionId===sessionId)) {
                    try {await this.closeRecord(r,"stopped");this.remove(r);}
                    catch {
                        failed=true;
                        this.ctx.log.warn("[project-runtime] Owner deletion terminal close not confirmed");
                    }
                }
                // Never drop the durable owner-cleanup intent when a holder or
                // its persisted record could not be removed. Other holders
                // have already been attempted; retry is exact/idempotent.
                if(failed)throw new TerminalError("Owner terminal cleanup not confirmed",503);
            });
        } finally { if(sessionId)this.removingSessions.delete(sessionId); }
    }
    listRunningProcesses(agentId:string) {
        this.checkAgent(agentId);
        return [...this.records.values()].filter(r=>{
            if(r.row.agentId!==agentId||r.row.status!=="running"||!r.handle||r.row.pid===undefined)return false;
            try { this.assertCurrentRoot(r); return true; }
            catch { return false; } // Old workspace terminals remain visible for manual stop, not port attribution.
        }).map(r=>({id:r.row.id,agentId,sessionId:r.row.sessionId,cwd:r.row.cwd,pid:r.row.pid!,startedAt:r.row.startedAt}));
    }
    async shutdown() {
        this.stopped=true;
        for(const guard of this.pendingOpens) guard.cancelled=true;
        await this.serialize(async()=>{
            await Promise.all([...this.records.values()].filter(r=>needsClose(r.row)).map(async record=>{
                try { await this.closeRecord(record,"interrupted"); }
                catch { /* closeRecord retains the unconfirmed close state */ }
            }));
            try {
                await this.cleanupScope();
                this.cleanupFailed=false;
            } catch {
                this.cleanupFailed=true;
                throw new TerminalError("Native scope cleanup not confirmed at shutdown",503);
            } finally {
                if(this.timer){clearTimeout(this.timer);this.timer=undefined;}
                try { this.flush(); } finally { await this.engine.disconnect(); }
            }
        });
    }
}
let store: TerminalStore | undefined;
export function bindTerminalStore(value: TerminalStore) { store=value; }
export async function listRunningProcesses(agentId: string) { return store?.listRunningProcesses(agentId) ?? []; }
