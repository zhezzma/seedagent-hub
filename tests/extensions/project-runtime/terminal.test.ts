import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, copyFileSync, chmodSync, existsSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionContext } from "@seedagent/sdk";
import { localDaemon, type RemoteTerminal, type TerminalOptions, type KeptTerminal } from "@earendil-works/pi-env";
import { TerminalStore, type TerminalRow } from "@/extensions/project-runtime/terminal-store.js";
import { createTerminalRoutes } from "@/extensions/project-runtime/terminal-routes.js";
import type { TerminalEngine } from "@/extensions/project-runtime/terminal-engine.js";

let dir: string;
let cwd: string;
let ctx: ExtensionContext;
let stores:TerminalStore[];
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
            resolveExecutionCwd:()=>cwd},
        agents:{has:(id:string)=>["coder","other"].includes(id),load:()=>({createdAt:"fixture1"}),isExtensionDisabled:()=>false},
        sessions:{getSessionDetail:async(sid:string)=>sid==="coder-1"?{agentId:"coder",deleted:false}:undefined},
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
        status:()=>({available:true,supported:true,installing:false,version:"1.11.0"}),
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
    it("cleans old native holders at startup without re-running interrupted commands",async()=>{
        const fake=fakeEngine(),first=build(fake.engine);
        const row=await first.open("coder",{requestId:"old",sessionId:"coder-1"});
        fake.emit(Buffer.from("old log"),0);
        // Simulate a crash: persist an active row and leave its native holder running.
        const saved=join(dir,"data","terminals",row.id+".json");
        await delay(1100);
        expect(JSON.parse(readFileSync(saved,"utf8")).row.status).toBe("running");
        const restarted=build(fake.engine);
        expect(restarted.list("coder")[0].status).toBe("interrupted");
        expect((await restarted.output("coder",row.id)).terminal.status).toBe("interrupted");
        expect(fake.handles.size).toBe(0);
        expect((await restarted.open("coder",{requestId:"old",sessionId:"coder-1"})).status).toBe("interrupted");
        expect(fake.opens()).toBe(1);
        expect(Buffer.from((await restarted.output("coder",row.id)).dataBase64,"base64").toString()).toBe("old log");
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
        const vendor=join(dir,"vendor","1.11.0");mkdirSync(vendor,{recursive:true});
        const bin=join(vendor,process.platform==="win32"?"pi-env.exe":"pi-env");
        copyFileSync(localDaemon(),bin);if(process.platform!=="win32")chmodSync(bin,0o755);
        const store=build();
        const cmd=process.platform==="win32"?"Write-Output ('PTY-' + 'READY')":"printf 'PTY-%s\\n' READY";
        const row=await store.open("coder",{sessionId:"coder-1",requestId:"native",command:cmd});
        const read=()=>store.output("coder",row.id);
        const output=await until(read,o=>Buffer.from(o.dataBase64,"base64").toString().includes("PTY-READY"));
        expect(output.terminal.status).toBe("running");
        await store.resize("coder",row.id,96,32);
        await store.input("coder",row.id,(process.platform==="win32"?"Write-Output ('PTY-'+'SECOND')":"printf 'PTY-%s\\n' SECOND")+"\r");
        await until(read,o=>Buffer.from(o.dataBase64,"base64").toString().includes("PTY-SECOND"));
        expect((await store.engine.list(store.scope))[0]).toMatchObject({pid:row.pid,cols:96,rows:32});
        expect((await store.stop("coder",row.id)).status).toBe("stopped");
        expect(await store.engine.list(store.scope)).toHaveLength(0);
    },25000);
});
