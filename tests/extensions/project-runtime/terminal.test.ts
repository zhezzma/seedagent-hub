import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, copyFileSync, chmodSync, existsSync, rmSync, readFileSync, writeFileSync, realpathSync, symlinkSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionContext } from "@seedagent/sdk";
import { localDaemon, type RemoteTerminal, type TerminalOptions, type KeptTerminal } from "@earendil-works/pi-env";
import { TerminalStore, type TerminalRow } from "@/extensions/project-runtime/terminal-store.js";
import { selectProjectPorts } from "@/extensions/project-runtime/ports.js";
import { createTerminalRoutes } from "@/extensions/project-runtime/terminal-routes.js";
import { TERMINAL_ENGINE_VERSION, type TerminalEngine } from "@/extensions/project-runtime/terminal-engine.js";

let dir: string;
let cwd: string;
let ctx: ExtensionContext;
let stores:TerminalStore[];
const sessionPath=(sid="coder-1")=>join(dir,"agents",sid.split("-")[0],"sessions",sid);
beforeEach(()=>{
    dir=mkdtempSync(join(tmpdir(),"seed-project-runtime-"));cwd=join(dir,"project");
    mkdirSync(cwd);
    mkdirSync(join(dir,"data"));
    mkdirSync(join(dir,"local"));
    mkdirSync(join(dir,"temp"));
    stores=[];
    vi.stubEnv("TEMP",join(dir,"temp"));vi.stubEnv("TMP",join(dir,"temp"));
    vi.stubEnv("LOCALAPPDATA",join(dir,"local"));vi.stubEnv("XDG_DATA_HOME",join(dir,"local"));
    vi.stubEnv("BEARER_TOKEN","never-in-shell");
    ctx={
        id:"project-runtime",
        paths:{rootDir:dir,dataDir:join(dir,"data"),vendorDir:()=>join(dir,"vendor"),
            resolveExecutionCwd:()=>cwd,sessionDataDir:sessionPath},
        agents:{has:(id:string)=>["coder","other"].includes(id),load:()=>({createdAt:"fixture1"}),isExtensionDisabled:()=>false},
        sessions:{getSessionDetail:async(sid:string)=>["coder-1","coder-2"].includes(sid)?{agentId:"coder",deleted:false}:sid==="coder-3"?{agentId:"coder",archived:true}:sid==="coder-4"?{agentId:"coder",deleted:true}:undefined},
        host:{isShuttingDown:()=>false},
        log:{warn:vi.fn(),error:vi.fn()},events:{broadcast:vi.fn()},
    } as unknown as ExtensionContext;
});
afterEach(async()=>{
    for(const s of stores.reverse()) await s.shutdown();
    vi.unstubAllEnvs();
    rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});
});
function fakeEngine(){
    let count=0;
    let opts:TerminalOptions|undefined;
    const handles=new Map<string,{native:KeptTerminal;resolve:(code:number)=>void}>();
    const writes:Array<string|Uint8Array>=[];
    const engine:TerminalEngine={
        status:()=>({available:true,supported:true,installing:false,version:TERMINAL_ENGINE_VERSION}),
        install:async()=>engine.status(),
        open:async(input)=>{
            opts=input;const id="native"+(++count);
            let end!:(code:number)=>void;
            const exited=new Promise<number>(resolve=>end=resolve);
            const native={id,pid:1234+count,startedAt:Date.now(),tag:input.keep?.tag,cols:input.cols,rows:input.rows,end:0,exitCode:null};
            handles.set(id,{native,resolve:end});
            return {kept:id,pid:native.pid,exited,write:(value:string|Uint8Array)=>writes.push(value),resize:(cols:number,rows:number)=>{native.cols=cols;native.rows=rows;}} as RemoteTerminal;
        },
        attach:vi.fn(async()=>{throw new Error("unexpected attach")}),
        list:async()=>[...handles.values()].map(h=>h.native),
        close:async(_scope,id)=>{handles.get(id)?.resolve(0);handles.delete(id);},
        disconnect:async()=>{},
    };
    return {engine,handles,writes,emit:(bytes:Buffer,offset:number)=>opts!.onData(bytes,offset),options:()=>opts!,opens:()=>count};
}
function build(engine?:TerminalEngine){const store=new TerminalStore(ctx,engine); stores.push(store);store.start();return store;}
async function until<T>(read:()=>Promise<T>,accept:(v:T)=>boolean,ms=10000){
    const end=Date.now()+ms;
    while(Date.now()<end){const v=await read();if(accept(v))return v;await delay(35);}
    throw new Error("Timed out");
}
describe("Project runtime terminals",()=>{
    it("reports maintenance busy for pending, running and unconfirmed PTYs across agents",async()=>{
        const fake=fakeEngine(),store=build(fake.engine);
        const gate=Promise.withResolvers<void>(),entered=Promise.withResolvers<void>();
        const original=fake.engine.open;
        fake.engine.open=async input=>{entered.resolve();await gate.promise;return original(input);};
        const opening=store.open("other",{requestId:"maintenance"});
        await entered.promise;
        expect(store.maintenanceBusy()).toBe(true);
        gate.resolve();const row=await opening;
        expect(store.maintenanceBusy()).toBe(true);
        await store.stop("other",row.id);
        expect(store.maintenanceBusy()).toBe(false);
    });
    it("bounds raw output, enforces ownership/workspace/limits, and does not rerun requests",async()=>{
        const fake=fakeEngine(),store=build(fake.engine);
        const app=createTerminalRoutes(ctx,store);
        const request=(path:string,body?:object,method="POST")=>app.request(path,body?{method,headers:{"Content-Type":"application/json"},body:JSON.stringify(body)}:undefined);
        const base="/agents/coder/terminals";
        expect((await request(base,{requestId:"bad",sessionId:"other-1"})).status).toBe(404);
        expect((await request(base,{requestId:"bad2",cwd:dir})).status).toBe(400);
        expect((await request(base,{requestId:"blank",name:""})).status).toBe(400);
        const response=await request(base,{requestId:"one",sessionId:"coder-1",command:"echo safe"});
        expect(response.status).toBe(201);
        const row=(await response.json()).payload as TerminalRow;
        expect(row).toMatchObject({agentId:"coder",sessionId:"coder-1",status:"running",pid:1235,cwd});
        expect(fake.options().inheritEnv).toBe(false);
        expect(fake.options().env).not.toHaveProperty("BEARER_TOKEN");
        expect(fake.writes).toEqual(["echo safe\r"]);
        expect((await (await request(base,{requestId:"one",sessionId:"coder-1",command:"must not replay"})).json()).payload.id).toBe(row.id);
        expect(fake.opens()).toBe(1);
        expect((await request(`/agents/other/terminals/${row.id}/input`,{data:"bad"})).status).toBe(404);
        expect((await request(`${base}/${row.id}/input`,{data:"a",dataBase64:"Yg=="})).status).toBe(400);
        expect((await request(`${base}/${row.id}/input`,{dataBase64:"/w=="})).status).toBe(200);
        expect(Buffer.from(fake.writes.at(-1) as Uint8Array)).toEqual(Buffer.from([255]));
        fake.emit(Buffer.alloc(256*1024,65),0);
        fake.emit(Buffer.from("end"),256*1024);
        const output=await store.output("coder",row.id);
        expect(output.from).toBe(128*1024+3);
        expect(output.skipped).toBe(output.from);expect(Buffer.from(output.dataBase64,"base64").length).toBe(64*1024);
        const second=await store.output("coder",row.id,output.end);
        expect(Buffer.from(second.dataBase64,"base64").subarray(-3).toString()).toBe("end");
        expect(await store.listRunningProcesses("coder")).toHaveLength(1);
        cwd=join(dir,"new-workspace");mkdirSync(cwd);
        expect(await store.listRunningProcesses("coder")).toHaveLength(0);
        expect(store.list("coder")).toHaveLength(1);
        expect((await request(`${base}/${row.id}/input`,{data:"must not send"})).status).toBe(409);
        expect((await request(`${base}/${row.id}/resize`,{cols:90,rows:25})).status).toBe(409);
        expect((await store.output("coder",row.id)).terminal.status).toBe("running");
        expect((await request(`${base}/${row.id}/stop`,{})).status).toBe(200);
        expect(fake.handles.size).toBe(0);
        expect((await store.output("coder",row.id,second.end)).terminal.status).toBe("stopped");
        expect(readFileSync(join(dir,"data","terminals",row.id+".json"),"utf8").length).toBeLessThan(192*1024);
        expect((await app.request(`${base}/${row.id}`,{method:"DELETE"})).status).toBe(200);
        fake.emit(Buffer.from("late native output"),256*1024+3);
        await delay(1100);
        expect(existsSync(join(dir,"data","terminals",row.id+".json"))).toBe(false);
    });
    it("opens a new session root or an existing subdirectory and keeps it across workspace rebind",async()=>{
        const fake=fakeEngine(),store=build(fake.engine);
        const root=sessionPath(),relativeChild="demo";
        expect(existsSync(root)).toBe(false);
        const row=await store.open("coder",{sessionId:"coder-1",requestId:"session-root",cwdScope:"session"});
        expect(row).toMatchObject({cwd:realpathSync(root),cwdScope:"session",sessionId:"coder-1",status:"running"});
        expect(fake.options().cwd).toBe(row.cwd);
        mkdirSync(join(root,relativeChild));
        const sub=await store.open("coder",{sessionId:"coder-1",requestId:"subdir",cwdScope:"session",cwd:relativeChild});
        expect(sub.cwd).toBe(realpathSync(join(root,relativeChild)));
        const auto=await store.open("coder",{sessionId:"coder-1",requestId:"auto",cwd:join(root,relativeChild)});
        expect(auto.cwdScope).toBe("session");
        const other=await store.open("coder",{sessionId:"coder-2",requestId:"session-root",cwdScope:"session"});
        expect(other.id).not.toBe(row.id);
        expect(other.cwd).toBe(realpathSync(sessionPath("coder-2")));
        const workspace=await store.open("coder",{sessionId:"coder-1",requestId:"workspace"});
        expect(workspace.cwdScope).toBe("workspace");
        cwd=join(dir,"rebound");mkdirSync(cwd);
        expect(store.listRunningProcesses("coder").map(p=>p.id)).toEqual([row.id,sub.id,auto.id,other.id]);
        await expect(store.input("coder",workspace.id,"blocked")).rejects.toThrow(/previous workspace/);
        await expect(store.input("coder",sub.id,"ok")).resolves.toMatchObject({cwdScope:"session"});
        // Port ownership stays tied to the managed shell/process tree, not directory scope.
        const process=store.listRunningProcesses("coder").find(p=>p.id===sub.id)!;
        const native={pid:process.pid,parentPid:1,startedAt:process.startedAt};
        const foreign={pid:999999,parentPid:1,startedAt:process.startedAt};
        const snapshot={before:[native,foreign],after:[native,foreign],lanAddresses:[],netstat:
            `TCP 127.0.0.1:8123 0.0.0.0:0 LISTENING ${native.pid}\nTCP 127.0.0.1:8124 0.0.0.0:0 LISTENING ${foreign.pid}`};
        expect(selectProjectPorts([process],snapshot,18789)).toMatchObject([{terminalId:sub.id,sessionId:"coder-1",port:8123}]);
        await store.removeOwned("coder","coder-1");
        expect(store.list("coder").map(r=>r.id)).toEqual([other.id]);
    });
    it("rejects missing, other, deleted and archived sessions and never creates requested child paths",async()=>{
        const fake=fakeEngine(),store=build(fake.engine),base="/agents/coder/terminals",app=createTerminalRoutes(ctx,store);
        const request=(body:object)=>app.request(base,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
        for(const sessionId of ["other-1","coder-3","coder-4","coder-999"]){
            expect((await request({sessionId,requestId:"bad",cwdScope:"session"})).status).toBe(404);
        }
        for(const body of [
            {cwdScope:"session"},{sessionId:"coder-1",cwdScope:"bogus"},{sessionId:"coder-1",cwdScope:"session",cwd:"child"},
            {sessionId:"coder-1",cwdScope:"session",cwd:"../coder-2"},{sessionId:"coder-1",cwdScope:"session",cwd:sessionPath("coder-2")},
            {sessionId:"coder-1",cwd:sessionPath("coder-2")},{sessionId:"coder-1",cwdScope:"session",name:""},
            {sessionId:"coder-1",cwdScope:"session",cols:0},
        ]){
            expect((await request({requestId:"bad",...body})).status).toBe(400);
        }
        expect(existsSync(sessionPath())).toBe(false);
        expect(existsSync(sessionPath("coder-2"))).toBe(false);
        expect(fake.opens()).toBe(0);
    });
    it("keeps existing workspace opens usable with an older host path surface",async()=>{
        const fake=fakeEngine(),store=build(fake.engine);
        Reflect.deleteProperty(ctx.paths,"sessionDataDir");
        const open=await store.open("coder",{sessionId:"coder-1",requestId:"old-host",cwd});
        expect(open.cwdScope).toBe("workspace");
        await expect(store.open("coder",{sessionId:"coder-1",requestId:"requires-update",cwdScope:"session"})).rejects.toThrow(/Update SeedAgent/);
        expect(fake.opens()).toBe(1);
    });
    it("rejects linked session roots, ancestors and children; drops stale port/writes after retargeting",async()=>{
        const fake=fakeEngine(),store=build(fake.engine),root=sessionPath(),outside=join(dir,"outside");
        mkdirSync(outside);mkdirSync(join(dir,"agents","coder","sessions"),{recursive:true});
        const linkType=process.platform==="win32"?"junction":"dir";
        symlinkSync(outside,root,linkType);
        await expect(store.open("coder",{sessionId:"coder-1",cwdScope:"session",requestId:"link"})).rejects.toThrow(/Linked/);
        rmSync(root);mkdirSync(root);
        symlinkSync(outside,join(root,"alias"),linkType);
        await expect(store.open("coder",{sessionId:"coder-1",cwdScope:"session",cwd:"alias",requestId:"link-child"})).rejects.toThrow(/Linked/);
        const row=await store.open("coder",{sessionId:"coder-1",cwdScope:"session",requestId:"valid"});
        expect(store.listRunningProcesses("coder")).toHaveLength(1);
        renameSync(root,root+"-old");symlinkSync(outside,root,linkType);
        expect(store.listRunningProcesses("coder")).toHaveLength(0);
        await expect(store.input("coder",row.id,"blocked")).rejects.toThrow(/session directory/);
        expect((await store.stop("coder",row.id)).status).toBe("stopped");
        const sessions=join(dir,"agents","coder","sessions");
        renameSync(sessions,sessions+"-old");symlinkSync(outside,sessions,linkType);
        await expect(store.open("coder",{sessionId:"coder-2",cwdScope:"session",requestId:"ancestor"})).rejects.toThrow(/Linked/);
        expect(existsSync(join(outside,"coder-2"))).toBe(false);
    });
    it("cleans old native holders at startup without re-running interrupted commands",async()=>{
        const fake=fakeEngine(),first=build(fake.engine);
        const row=await first.open("coder",{requestId:"old",sessionId:"coder-1",cwdScope:"session"});
        fake.emit(Buffer.from("old log"),0);
        // Simulate a crash: persist an active row and leave its native holder running.
        const saved=join(dir,"data","terminals",row.id+".json");
        await delay(1100);
        expect(JSON.parse(readFileSync(saved,"utf8")).row.status).toBe("running");
        const restarted=build(fake.engine);
        expect(restarted.list("coder")[0]).toMatchObject({status:"interrupted",cwdScope:"session",cwd:row.cwd});
        expect((await restarted.output("coder",row.id)).terminal.status).toBe("interrupted");
        expect(fake.handles.size).toBe(0);
        expect((await restarted.open("coder",{requestId:"old",sessionId:"coder-1"})).status).toBe("interrupted");
        expect(fake.opens()).toBe(1);
        expect(Buffer.from((await restarted.output("coder",row.id)).dataBase64,"base64").toString()).toBe("old log");
    });
    it("keeps pre-scope persisted workspace records readable without replay",async()=>{
        const fake=fakeEngine(),store=build(fake.engine);
        const row=await store.open("coder",{requestId:"legacy"});
        await store.stop("coder",row.id);
        const file=join(dir,"data","terminals",row.id+".json");
        const saved=JSON.parse(readFileSync(file,"utf8"));delete saved.row.cwdScope;
        writeFileSync(file,JSON.stringify(saved));
        const restart=build(fake.engine);
        expect(restart.list("coder")[0]).toMatchObject({id:row.id,status:"stopped",cwd:row.cwd});
        expect((await restart.open("coder",{requestId:"legacy"})).id).toBe(row.id);
        expect(fake.opens()).toBe(1);
    });
    it("purge can acquire the terminal line while host session preflight holds an agent lock",async()=>{
        const fake=fakeEngine(),store=build(fake.engine);
        const gate=Promise.withResolvers<void>(),entered=Promise.withResolvers<void>();
        ctx.sessions.getSessionDetail=async()=>{
            entered.resolve();await gate.promise;return {agentId:"coder",deleted:false};
        };
        const opening=store.open("coder",{sessionId:"coder-1",requestId:"purge-precheck",command:"must not run"});
        void opening.catch(()=>{});
        await entered.promise;
        try {
            expect(await Promise.race([store.removeOwned("coder","coder-1").then(()=>true),delay(250).then(()=>false)])).toBe(true);
        } finally { gate.resolve(); }
        await expect(opening).rejects.toThrow("owner was deleted");
        expect(fake.opens()).toBe(0);
    });
    it("deletion during native open cancels initial input and closes the exact holder",async()=>{
        const fake=fakeEngine(),store=build(fake.engine);
        const nativeOpen=fake.engine.open;
        const gate=Promise.withResolvers<void>(), entered=Promise.withResolvers<void>();
        fake.engine.open=async options=>{
            const handle=await nativeOpen(options);entered.resolve();await gate.promise;return handle;
        };
        const opening=store.open("coder",{sessionId:"coder-1",requestId:"purge-native",command:"must not run"});
        void opening.catch(()=>{});
        await entered.promise;
        const deleting=store.removeOwned("coder","coder-1");
        gate.resolve();
        await expect(opening).rejects.toThrow("owner is closing");
        await deleting;
        expect(fake.writes).toHaveLength(0);
        expect(fake.handles.size).toBe(0);
        expect(store.list("coder")).toHaveLength(0);
    });
    it("owner hook propagates incomplete close and retries only retained records after reload",async()=>{
        const fake=fakeEngine(),store=build(fake.engine);
        const failed=await store.open("coder",{sessionId:"coder-1",requestId:"failed-owner"});
        const healthy=await store.open("coder",{sessionId:"coder-1",requestId:"healthy-owner"});
        const unrelated=await store.open("coder",{sessionId:"coder-2",requestId:"unrelated-owner"});
        const failedHolder=[...fake.handles.values()].find(h=>(h.native.tag as {id?:string})?.id===failed.id)!.native.id;
        const nativeClose=fake.engine.close;
        fake.engine.close=async(scope,id)=>{if(id===failedHolder)throw Error("uncertain");await nativeClose(scope,id);};
        await expect(store.removeOwned("coder","coder-1")).rejects.toThrow("Owner terminal cleanup not confirmed");
        expect(store.list("coder").find(r=>r.id===failed.id)).toMatchObject({needsCleanup:true});
        expect(store.list("coder").some(r=>r.id===healthy.id)).toBe(false);
        expect(store.list("coder").some(r=>r.id===unrelated.id)).toBe(true);
        expect(existsSync(join(dir,"data","terminals",failed.id+".json"))).toBe(true);
        fake.engine.close=nativeClose;
        await store.removeOwned("coder","coder-1");
        expect(store.list("coder").map(r=>r.id)).toEqual([unrelated.id]);
        expect(existsSync(join(dir,"data","terminals",failed.id+".json"))).toBe(false);
        await store.stop("coder",unrelated.id);
        // A fresh extension instance's compensation may run before onStart.
        const restart=new TerminalStore(ctx,fake.engine);stores.push(restart);
        await restart.removeOwned("coder","coder-2");
        restart.start(); // normal server.onStart must not reload retired rows
        expect(restart.list("coder")).toEqual([]);
        expect(existsSync(join(dir,"data","terminals",unrelated.id+".json"))).toBe(false);
    });
    it("does not report shutdown success while native scope cleanup is unconfirmed",async()=>{
        const fake=fakeEngine(),store=build(fake.engine);
        const failed=await store.open("coder",{requestId:"shutdown-failed"});
        const healthy=await store.open("other",{requestId:"shutdown-healthy"});
        const failedHolder=[...fake.handles.values()].find(h=>(h.native.tag as {id?:string})?.id===failed.id)!.native.id;
        const nativeClose=fake.engine.close;
        const disconnected=vi.fn(async()=>{});
        fake.engine.disconnect=disconnected;
        fake.engine.close=async(scope,id)=>{if(id===failedHolder)throw Error("synthetic close uncertain");await nativeClose(scope,id);};
        try {
            await expect(store.shutdown()).rejects.toThrow("Native scope cleanup not confirmed at shutdown");
            expect(disconnected).toHaveBeenCalledOnce();
            expect(store.maintenanceBusy()).toBe(true);
            expect(fake.handles.size).toBe(1);
            expect(store.list("coder").find(r=>r.id===failed.id)).toMatchObject({needsCleanup:true});
            expect(store.list("other").find(r=>r.id===healthy.id)).toMatchObject({status:"interrupted"});
            expect(existsSync(join(dir,"data","terminals",failed.id+".json"))).toBe(true);
        } finally {fake.engine.close=nativeClose;}
        const restart=new TerminalStore(ctx,fake.engine);stores.push(restart);restart.start();
        await until(async()=>restart.maintenanceBusy(),busy=>!busy);
        expect(fake.handles.size).toBe(0);
        expect(restart.list("coder").find(r=>r.id===failed.id)?.needsCleanup).toBeUndefined();
        await store.shutdown();
    });

    it("lost native open acknowledgement and failed close retain a retryable cleanup record",async()=>{
        const fake=fakeEngine(),store=build(fake.engine);
        const nativeOpen=fake.engine.open,nativeClose=fake.engine.close;
        fake.engine.open=async options=>{await nativeOpen(options);throw new Error("lost acknowledgement");};
        fake.engine.close=async()=>{throw new Error("close uncertain");};
        await expect(store.open("coder",{sessionId:"coder-1",requestId:"uncertain",command:"must not run"})).rejects.toThrow();
        const row=store.list("coder")[0];
        expect(row).toMatchObject({status:"failed",needsCleanup:true});
        expect(store.maintenanceBusy()).toBe(true);
        expect(fake.handles.size).toBe(1);
        await expect(store.delete("coder",row.id)).rejects.toThrow("Stop terminal");
        await expect(store.input("coder",row.id,"must not send")).rejects.toThrow("not running");
        fake.engine.close=nativeClose;
        expect(await store.stop("coder",row.id)).toMatchObject({status:"stopped"});
        expect(store.list("coder")[0].needsCleanup).toBeUndefined();
        expect(store.maintenanceBusy()).toBe(false);
        expect(fake.handles.size).toBe(0);expect(fake.writes).toHaveLength(0);
    });
    it("opens the actual Windows ConPTY, sends text, resizes and closes it",async()=>{
        const vendor=join(dir,"vendor",TERMINAL_ENGINE_VERSION);mkdirSync(vendor,{recursive:true});
        const bin=join(vendor,process.platform==="win32"?"pi-env.exe":"pi-env");
        copyFileSync(localDaemon(),bin);if(process.platform!=="win32")chmodSync(bin,0o755);
        const store=build();
        const cmd=process.platform==="win32"?"Write-Output ('PTY-' + 'READY')":"printf 'PTY-%s\\n' READY";
        const row=await store.open("coder",{sessionId:"coder-1",requestId:"native",cwdScope:"session",command:cmd});
        expect(row.cwd).toBe(realpathSync(sessionPath()));
        const read=()=>store.output("coder",row.id);
        const output=await until(read,o=>Buffer.from(o.dataBase64,"base64").toString().includes("PTY-READY"));
        expect(output.terminal.status).toBe("running");
        await store.resize("coder",row.id,96,32);
        await store.input("coder",row.id,(process.platform==="win32"?"Write-Output ('PTY-'+'SECOND')":"printf 'PTY-%s\\n' SECOND")+"\r");
        await until(read,o=>Buffer.from(o.dataBase64,"base64").toString().includes("PTY-SECOND"));
        await store.input("coder",row.id,(process.platform==="win32"?"Write-Output ('SCOPE-' + (Split-Path -Leaf (Get-Location).Path))":"printf 'SCOPE-%s\\n' \"$(basename \"$PWD\")\"")+"\r");
        await until(read,o=>Buffer.from(o.dataBase64,"base64").toString().includes("SCOPE-coder-1"));
        expect((await store.engine.list(store.scope))[0]).toMatchObject({pid:row.pid,cols:96,rows:32});
        expect((await store.stop("coder",row.id)).status).toBe("stopped");
        expect(await store.engine.list(store.scope)).toHaveLength(0);
    },25000);
});
