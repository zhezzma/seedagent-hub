import {afterEach,describe,expect,it,vi} from "vitest";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createServer,connect} from "node:net";
import {encodeSessionId,type ExtensionContext} from "@seedagent/sdk";
import {latestVersion,PLAYWRIGHT} from "../../../src/extensions/browser/installer.js";
import {createProfile} from "../../../src/extensions/browser/profiles.js";
import {BrowserManager} from "../../../src/extensions/browser/manager.js";
import {BrowserLogin} from "../../../src/extensions/browser/login.js";
import * as captchaDecoder from "../../../src/extensions/browser/captcha-decoder.js";
import {createBrowserRoutes} from "../../../src/extensions/browser/browser-routes.js";
import {createBrowserTool} from "../../../src/extensions/browser/tool.js";
import {EventEmitter} from "node:events";
import {cleanupOrphan,IpcDriver,sanitizeWorkerError} from "../../../src/extensions/browser/driver.js";
import {authorizeOrigin,createOriginGrant,createProxy} from "../../../src/extensions/browser/network.js";
import {BrowserError,type LoginRequest,type Task,type Principal,type Scope,type OriginGrant} from "../../../src/extensions/browser/types.js";
const roots:string[]=[];
afterEach(()=>{for(const p of roots.splice(0))rmSync(p,{recursive:true,force:true})});
const owner={kind:"owner",id:"owner",label:"owner"} as Principal;
const scope:Scope={taskId:"t",agentId:"a",sessionId:"",profileId:"p"};
// Lifecycle tests start with an existing profile, independent of the host UID.
function savedProfile(manager:BrowserManager){
 const profile=createProfile(manager.ctx.paths.dataDir,"默认",undefined,[],[]);
 manager.store.mutate(d=>d.profiles.push(profile));
 return profile;
}
function fixture(){
 const dir=mkdtempSync(join(tmpdir(),"seed-browser-test-"));roots.push(dir);
 const ctx={paths:{dataDir:dir},config:{host:()=>({serverPort:18789})},events:{emit:vi.fn(),broadcast:vi.fn()},host:{isAuthPrincipalActive:()=>true,isShuttingDown:()=>false,credentials:{assertReady:()=>false},runMaintenanceWork:(f:()=>unknown)=>f(),onAuthPrincipalRevoked:()=>()=>{}},agents:{isExtensionDisabled:()=>false}} as unknown as ExtensionContext;
 const manager=new BrowserManager(ctx),login=new BrowserLogin(ctx,manager);
 const task:Task={...scope,id:"t",branchId:1,generation:"g",revision:1,state:"running",control:"agent",tabs:[],tabId:"tab",viewport:{width:100,height:100,epoch:1},rssMb:null,lastActivity:Date.now(),createdAt:Date.now(),profilePath:"unused",launchKey:"key"};
 const row:LoginRequest={id:"r",taskId:"t",sessionId:"",agentId:"a",branchId:1,nativeTaskId:1,generation:"g",tabId:"tab",epoch:1,origin:"https://fixture.example",challenge:"challenge",fields:"password",automatic:true,originEpoch:1,mode:"login",state:"claimed",revision:1,claimId:"claim",claimedBy:"owner",expiresAt:Date.now()+60000};
 manager.store.mutate(d=>{d.settings.trust="trusted-host";d.tasks.push(task);d.requests.push(row)});
 return {manager,login,task,row};
}
describe("browser lifecycle and telemetry",()=>{
 it("does not spend both shared worker command slots on simultaneous viewer frames",async()=>{
  const {manager,task}=fixture();manager.store.mutate(d=>d.tasks.push({...task,id:"sibling",taskId:"sibling"}));
  let release!:(v:unknown)=>void;
  const held=new Promise(resolve=>release=resolve);
  const reply={bytes:"Zml4dHVyZQ==",generation:"g",tabId:"tab",epoch:1,viewport:{width:100,height:100}};
  const call=vi.fn(async()=>held),driver={health:()=>true,call},group={driver,tasks:new Set(["t","sibling"]),hostTaskId:"t"};
  const live=(manager as unknown as {live:Map<string,unknown>}).live;
  live.set("t",{driver,group});live.set("sibling",{driver,group});
  const first=manager.frame("t",owner);
  await vi.waitFor(()=>expect(call).toHaveBeenCalledOnce());
  const second=manager.frame("sibling",owner).then(()=>({status:200}),e=>({status:e.status}));
  try{
   const response=await Promise.race([second,new Promise(r=>setTimeout(()=>r("capture occupies second slot"),50))]);
   expect(response).toEqual({status:409});
   expect(call).toHaveBeenCalledOnce();
  }finally{release(reply);await first;await second}
 });
 it("reads one fresh state snapshot per frame authorization stage and rechecks after capture",async()=>{
  const {manager,login,task}=fixture();
  manager.ctx.host.authPrincipal=()=>owner;
  let resolveFrame!:(value:unknown)=>void;
  const result={bytes:"Zml4dHVyZQ==",generation:"g",tabId:"tab",epoch:1,viewport:{width:100,height:100}};
  const call=vi.fn().mockResolvedValue(result);
  (manager as unknown as {live:Map<string,unknown>}).live.set(task.id,{driver:{health:()=>true,call}});
  const routes=createBrowserRoutes(manager.ctx,manager,login),read=vi.spyOn(manager.store,"read");
  const clock=vi.spyOn(Date,"now").mockReturnValue(Date.now());
  try{
   const response=await routes.request("/tasks/t/frame");expect(response.status).toBe(200);
   expect(read).toHaveBeenCalledTimes(4);
   read.mockClear();
   clock.mockReturnValue(Date.now()+500);
   call.mockImplementationOnce(()=>new Promise(resolve=>{resolveFrame=resolve}));
   const pending=routes.request("/tasks/t/frame");
   await vi.waitFor(()=>expect(resolveFrame).toBeTypeOf("function"));
   manager.ctx.host.isAuthPrincipalActive=()=>false;
   resolveFrame(result);
   expect((await pending).status).toBe(403);
  }finally{clock.mockRestore();read.mockRestore()}
 });
 it("coalesces unchanged motion activity while preserving worker changes and idempotent input receipts",async()=>{
  const {manager,task}=fixture();
  const clock=vi.spyOn(Date,"now").mockReturnValue(Date.now());
  let result={generation:task.generation,tabs:task.tabs,tabId:task.tabId,viewport:task.viewport,credentialFocus:undefined as boolean|undefined,editTarget:undefined as string|undefined};
  const call=vi.fn(async()=>structuredClone(result));
  (manager as unknown as {live:Map<string,unknown>}).live.set(task.id,{driver:{health:()=>true,call}});
  try{
   const taken=await manager.takeover("t",owner,task.generation,task.revision,"motion-lease");
   const emit=vi.mocked(manager.ctx.events.broadcast);emit.mockClear();
   const before=manager.store.read(),args={type:"wheel",x:1,y:1,deltaY:20,tabId:"tab",viewportEpoch:1};
   for(let i=0;i<12;i++)await manager.manual("t",owner,task.generation,taken.leaseId,"manual",args,"motion-"+i);
   expect(manager.store.read()).toEqual(before);expect(emit).not.toHaveBeenCalled();
   const calls=call.mock.calls.length;
   await manager.manual("t",owner,task.generation,taken.leaseId,"manual",args,"motion-0");
   expect(call).toHaveBeenCalledTimes(calls);
   clock.mockReturnValue(Date.now()+1001);
   const active=await manager.manual("t",owner,task.generation,taken.leaseId,"manual",args,"activity");
   expect(active.lastActivity).toBe(Date.now());expect(active.revision).toBe(taken.task.revision+1);
   result={...result,editTarget:"new-focus"};
   const focused=await manager.manual("t",owner,task.generation,taken.leaseId,"manual",args,"focus-change");
   expect(focused.revision).toBe(active.revision+1);expect(manager.editTarget("t")).toBe("new-focus");
   result={...result,viewport:{...result.viewport,epoch:2}};
   const navigated=await manager.manual("t",owner,task.generation,taken.leaseId,"manual",args,"epoch-change");
   expect(navigated.revision).toBe(focused.revision+1);expect(navigated.viewport.epoch).toBe(2);
   await expect(manager.manual("t",owner,task.generation,taken.leaseId,"manual",args,"stale-frame")).rejects.toMatchObject({code:"browser_input_stale"});
  }finally{clock.mockRestore()}
 });
 it("hides confirmed terminal records during startup but preserves history and receipts",async()=>{
  const {manager:initial,task}=fixture(),cleaner=vi.fn(async()=>true);
  const manager=new BrowserManager(initial.ctx,undefined,cleaner);
  const profile=savedProfile(manager);
  manager.store.mutate(d=>{
   d.tasks[0]!.profileId=profile.id;d.tasks[0]!.profilePath=profile.path;d.tasks[0]!.requestId="original";
   d.tasks.push({...task,id:"old-lost",state:"lost",cleanupUncertain:false},
    {...task,id:"stopped",state:"stopped",cleanupUncertain:false});
  });
  try{
   await manager.start();
   expect(cleaner).toHaveBeenCalledTimes(1);
   expect(manager.task("t")).toMatchObject({state:"lost",cleanupUncertain:false,dismissed:true,requestId:"original",profileId:profile.id});
   expect(manager.task("old-lost")).toMatchObject({dismissed:true});
   expect(manager.task("stopped")).toMatchObject({state:"stopped",cleanupUncertain:false,dismissed:true});
   expect(manager.store.read().profiles).toEqual([profile]);
  }finally{await manager.dispose()}
 });
 it("retries lost cleanup on the existing tick, never hides uncertainty or rewrites unchanged failure",async()=>{
  const {manager:initial}=fixture(),cleaner=vi.fn(async()=>false);
  const manager=new BrowserManager(initial.ctx,undefined,cleaner);
  const tick=()=> (manager as unknown as {tick():Promise<void>}).tick();
  await tick(); // Missing live worker: normal stop marks lost, then verifier tries cleanup.
  expect(manager.task("t")).toMatchObject({state:"lost",cleanupUncertain:true});
  expect(manager.task("t")).not.toHaveProperty("dismissed");
  const before=manager.store.read();
  const emit=vi.mocked(manager.ctx.events.broadcast);emit.mockClear();
  await tick();
  expect(cleaner).toHaveBeenCalledTimes(2);
  expect(manager.store.read()).toEqual(before);
  expect(emit).not.toHaveBeenCalled();
  cleaner.mockResolvedValueOnce(true);
  await tick();
  expect(manager.task("t")).toMatchObject({state:"lost",cleanupUncertain:false,dismissed:true});
  const settled=manager.store.read();
  await tick();expect(cleaner).toHaveBeenCalledTimes(3);
  expect(manager.store.read()).toEqual(settled);
 });
 it("keeps uncertain stopped records visible until cleanup is confirmed, without cleaning already stopped records",async()=>{
  const {manager:initial,task}=fixture(),cleaner=vi.fn(async(_task:Task)=>false);
  const manager=new BrowserManager(initial.ctx,undefined,cleaner);
  manager.store.mutate(d=>{d.tasks=[{...task,state:"stopped",cleanupUncertain:true},{...task,id:"confirmed",state:"stopped",cleanupUncertain:false}];d.requests=[]});
  const tick=()=> (manager as unknown as {tick():Promise<void>}).tick();
  try{
   await manager.start();
   expect(cleaner).toHaveBeenCalledOnce();
   expect(cleaner.mock.calls[0]?.[0]).toMatchObject({id:"t"});
   expect(manager.task("t")).not.toHaveProperty("dismissed");
   expect(manager.task("confirmed")).toMatchObject({dismissed:true,cleanupUncertain:false});
   await tick();expect(cleaner).toHaveBeenCalledTimes(2);
   expect(manager.task("t")).not.toHaveProperty("dismissed");
   cleaner.mockResolvedValueOnce(true);
   await tick();expect(manager.task("t")).toMatchObject({state:"stopped",dismissed:true,cleanupUncertain:false});
   await tick();expect(cleaner).toHaveBeenCalledTimes(3);
  }finally{await manager.dispose()}
 });
 it("does not retry an uncertain lost sibling while a human-controlled profile remains active",async()=>{
  const {manager:initial,task}=fixture(),cleaner=vi.fn(async()=>true);
  const manager=new BrowserManager(initial.ctx,undefined,cleaner);
  manager.store.mutate(d=>{
   Object.assign(d.tasks[0]!,{state:"lost",cleanupUncertain:true});
   d.tasks.push({...task,id:"active",taskId:"active",control:"human",rssMb:10});
  });
  const live=(manager as unknown as {live:Map<string,unknown>}).live;
  const close=vi.fn(async()=>{});
  live.set("active",{driver:{health:()=>true,rssMb:async()=>10,close}});
  const tick=()=> (manager as unknown as {tick():Promise<void>}).tick();
  await tick();
  expect(cleaner).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
  expect(manager.task("active")).toMatchObject({state:"running",control:"human"});
  expect(manager.task("t")).not.toHaveProperty("dismissed");
  live.delete("active");manager.touch("active",t=>{t.state="stopped";t.cleanupUncertain=false});
  await tick();
  expect(cleaner).toHaveBeenCalledTimes(1);
  expect(manager.task("t")).toMatchObject({dismissed:true,cleanupUncertain:false});
  expect(manager.task("active")).toMatchObject({state:"stopped",dismissed:true});
 });
 it("idle tick reads once and preserves unrelated pending terminal notification delivery",async()=>{
  const {manager,task,row}=fixture();
  manager.store.mutate(d=>{d.tasks=[{...task,state:"lost",dismissed:true,cleanupUncertain:false}];d.requests=[]});
  manager.onTick=vi.fn(async()=>{});
  const read=vi.spyOn(manager.store,"read"),tick=()=> (manager as unknown as {tick():Promise<void>}).tick();
  await tick();
  expect(read).toHaveBeenCalledTimes(1);
  expect(manager.onTick).not.toHaveBeenCalled();
  manager.store.mutate(d=>{d.requests.push({...row,state:"cancelled",delivery:"pending"})});read.mockClear();
  await tick();
  expect(read).toHaveBeenCalledTimes(1);
  expect(manager.onTick).toHaveBeenCalledTimes(1);
  read.mockRestore();
 });
 it.each([false,true])("retains failed shared launch unless close acknowledgement is confirmed (%s)",async(closed)=>{
  const {manager:initial}=fixture();
  const close=vi.fn(async()=>{});
  const call=vi.fn(async(op:string)=>{if(op==="newTask")throw Error("newTask acknowledgement lost");if(op==="closeTask")return {closed};return {tabs:[],tabId:"tab",viewport:{width:100,height:100,epoch:1}}});
  const driver={health:()=>true,call,close,pid:123,startTime:1,rssMb:async()=>1};
  const manager=new BrowserManager(initial.ctx,async()=>driver as never,async()=>true,async()=>true);
  manager.store.mutate(d=>{d.tasks=[];d.requests=[];d.profiles=[{id:"p",name:"fixture",path:"unused",marker:"m"}]});
  const manual={sessionId:"",agentId:"",profileId:"p",branchId:0};
  const first=await manager.open(manual);
  try{
   await expect(manager.open(manual,undefined,"second")).rejects.toThrow();
   expect(manager.task(first.id).state).toBe("running");
   expect(close).not.toHaveBeenCalled();
   const failed=manager.tasks().find(t=>t.requestId==="second");
   if(closed)expect(failed).toBeUndefined();
   else {
    expect(failed).toMatchObject({state:"lost",cleanupUncertain:true,workerPid:123,launchKey:first.launchKey});
    await expect(manager.retryCleanup(failed!.id)).rejects.toThrow();
    await expect(manager.dismiss(failed!.id)).rejects.toThrow();
   }
  }finally{await manager.stop(first.id)}
 });

 it.each([false,true])("requires affirmative shared-task close acknowledgement (reject=%s)",async(reject)=>{
  const {manager,task}=fixture();
  manager.store.mutate(d=>d.tasks.push({...task,id:"sibling",taskId:"sibling"}));
  const close=vi.fn(async()=>{}),call=vi.fn(async()=>{if(reject)throw Error("close timeout");return {closed:false}});
  const driver={health:()=>true,call,close,rssMb:async()=>10},proxy={close:vi.fn(),recheck:vi.fn()};
  const group={driver,proxy,tasks:new Set(["t","sibling"]),hostTaskId:"t"};
  const live=(manager as unknown as {live:Map<string,unknown>}).live;
  live.set("t",{driver,group,proxy});live.set("sibling",{driver,group,proxy});
  expect(await manager.stop("t")).toMatchObject({state:"lost",cleanupUncertain:true});
  expect(call).toHaveBeenCalledWith("closeTask",{taskId:"t"},8000);
  expect(close).not.toHaveBeenCalled();
  expect(manager.task("sibling").state).toBe("running");
  await expect(manager.dismiss("t")).rejects.toThrow();
  await expect(manager.retryCleanup("t")).rejects.toThrow("Other browser tasks are still active");
  // An uncertain terminal record continues to block maintenance even with no active task.
  manager.store.mutate(d=>{d.tasks.find(t=>t.id==="sibling")!.state="stopped"});
  expect(manager.busy()).toBe(true);
 });
 it("accepts confirmed shared close without shutting the sibling worker",async()=>{
  const {manager,task}=fixture();
  manager.store.mutate(d=>d.tasks.push({...task,id:"sibling",taskId:"sibling"}));
  const close=vi.fn(async()=>{}),call=vi.fn(async()=>({closed:true}));
  const driver={health:()=>true,call,close,rssMb:async()=>10},proxy={close:vi.fn(),recheck:vi.fn()};
  const group={driver,proxy,tasks:new Set(["t","sibling"]),hostTaskId:"t"};
  const live=(manager as unknown as {live:Map<string,unknown>}).live;
  live.set("t",{driver,group,proxy});live.set("sibling",{driver,group,proxy});
  expect(await manager.stop("t")).toMatchObject({state:"stopped",cleanupUncertain:false});
  expect(close).not.toHaveBeenCalled();expect(group.hostTaskId).toBe("sibling");
  expect(await manager.dismiss("t")).toMatchObject({dismissed:true});
 });
 it("shares capture budget across authorized viewers and still rejects an ungranted viewer",async()=>{
  const {manager,task}=fixture();
  const phone={kind:"device",id:"phone",label:"phone"} as Principal;
  const other={kind:"device",id:"other",label:"other"} as Principal;
  manager.store.mutate(d=>d.grants.push({id:"phone-grant",deviceId:phone.id,scope:{taskId:"t"},permissions:["viewer"],expiresAt:Date.now()+60000,revision:1}));
  const call=vi.fn(async()=>({bytes:"Zml4dHVyZQ==",generation:"g",tabId:"tab",epoch:1,viewport:{width:100,height:100}}));
  (manager as unknown as {live:Map<string,unknown>}).live.set(task.id,{driver:{health:()=>true,call}});
  const now=Date.now(),clock=vi.spyOn(Date,"now").mockReturnValue(now);
  try{
   await expect(manager.frame("t",owner)).resolves.toHaveProperty("generation","g");
   await expect(manager.frame("t",phone)).rejects.toMatchObject({status:429});
   await expect(manager.frame("t",other)).rejects.toMatchObject({status:403});
   clock.mockReturnValue(now+480);
   await expect(manager.frame("t",phone)).resolves.toHaveProperty("generation","g");
   expect(call).toHaveBeenCalledTimes(2);
  }finally{clock.mockRestore()}
 });
 it("does not starve passive viewers while a controller continuously consumes the total frame budget",async()=>{
  const {manager,task}=fixture();
  const phone={kind:"device",id:"phone",label:"phone"} as Principal;
  manager.store.mutate(d=>d.grants.push({id:"phone-grant",deviceId:phone.id,scope:{taskId:"t"},permissions:["viewer"],expiresAt:Date.now()+60000,revision:1}));
  const call=vi.fn(async()=>({bytes:"Zml4dHVyZQ==",generation:"g",tabId:"tab",epoch:1,viewport:{width:100,height:100}}));
  const now=Date.now(),clock=vi.spyOn(Date,"now").mockReturnValue(now);
  (manager as unknown as {live:Map<string,unknown>}).live.set(task.id,{driver:{health:()=>true,call},lease:{principal:owner,expiresAt:now+60000}});
  try{
   await manager.frame("t",owner);
   clock.mockReturnValue(now+50);
   await expect(manager.frame("t",phone)).rejects.toMatchObject({status:429});
   clock.mockReturnValue(now+100);
   await manager.frame("t",phone);
   clock.mockReturnValue(now+150);
   await expect(manager.frame("t",owner)).rejects.toMatchObject({status:429});
   clock.mockReturnValue(now+200);
   await manager.frame("t",owner);
   clock.mockReturnValue(now+300);
   await expect(manager.frame("t",phone)).rejects.toMatchObject({status:429});
   clock.mockReturnValue(now+400);
   await manager.frame("t",owner);
   clock.mockReturnValue(now+500);
   await manager.frame("t",owner);
   clock.mockReturnValue(now+600);
   await manager.frame("t",phone);
   expect(call).toHaveBeenCalledTimes(6);
  }finally{clock.mockRestore()}
 });
 it("batches changing telemetry, skips unchanged writes, preserves task activity",async()=>{
  const {manager,task}=fixture();
  manager.store.mutate(d=>d.tasks.push({...task,id:"sibling",taskId:"sibling"}));
  const driver={health:()=>true,rssMb:async()=>35};
  const live=(manager as unknown as {live:Map<string,unknown>}).live;
  live.set("t",{driver});live.set("sibling",{driver});
  const tick=()=> (manager as unknown as {tick():Promise<void>}).tick();
  const before=manager.store.read();
  await tick();
  const after=manager.store.read();
  expect(after.revision).toBe(before.revision+1);
  expect(after.tasks.map(t=>t.rssMb)).toEqual([35,35]);
  expect(after.tasks.map(t=>[t.lastActivity,t.revision])).toEqual(before.tasks.map(t=>[t.lastActivity,t.revision]));
  await tick();
  expect(manager.store.read().revision).toBe(after.revision);
 });
 it("does not publish a telemetry sample into a concurrently stopped task or evict recently active session",async()=>{
  const {manager,task}=fixture();
  manager.store.mutate(d=>{
   d.tasks[0]!.lastActivity=0;d.requests=[];
   d.tasks.push({...task,id:"sibling",taskId:"sibling",lastActivity:0});
  });
  let release!:(rss:number)=>void,entered!:()=>void;
  const started=new Promise<void>(r=>entered=r),sample=new Promise<number>(r=>release=r);
  const live=(manager as unknown as {live:Map<string,unknown>}).live;
  live.set("t",{driver:{health:()=>true,rssMb:()=>{entered();return sample}}});
  live.set("sibling",{driver:{health:()=>true,rssMb:async()=>10}});
  const ticking=(manager as unknown as {tick():Promise<void>}).tick();
  await started;
  manager.touch("t",t=>{t.state="stopped";t.rssMb=null});live.delete("t");
  manager.touch("sibling");
  release(99);
  await ticking;
  expect(manager.task("t")).toMatchObject({state:"stopped",rssMb:null});
  expect(manager.task("sibling")).toMatchObject({state:"running",rssMb:10});
 });
});

describe("browser safety boundaries",()=>{
 it("update checks select only the reviewed supported driver pair",async()=>{expect(await latestVersion()).toBe(PLAYWRIGHT)});
 it("cancel wins while real form validation is pending, no fill",async()=>{
  const {manager,login}=fixture();
  let unblock!:()=>void,started!:()=>void;const entered=new Promise<void>(r=>started=r),gate=new Promise<void>(r=>unblock=r);
  let fills=0;
  vi.spyOn(manager,"privateCall").mockImplementation(async (_id,op)=>{if(op==="validateForm"){started();await gate;return {valid:true} as never}fills++;return {outcome:"completed"} as never});
  const resolving=login.resolve("r",{principal:owner},{mode:"once",claimId:"claim",revision:1,password:"synthetic-only"});
  await entered;login.cancel("r",owner);unblock();
  expect((await resolving).state).toBe("cancelled");expect(fills).toBe(0);expect(login.row("r").state).toBe("cancelled");
 });
 it("late cancellation after intent is uncertain and cannot be reexecuted",async()=>{
  const {manager,login}=fixture();let unblock!:()=>void,started!:()=>void;
  const entered=new Promise<void>(r=>started=r),gate=new Promise<void>(r=>unblock=r);let fills=0;
  vi.spyOn(manager,"privateCall").mockImplementation(async (_id,op)=>{if(op==="validateForm")return {valid:true} as never;fills++;started();await gate;return {outcome:"completed"} as never});
  const args={mode:"once",claimId:"claim",revision:1,password:"synthetic-only"};
  const p=login.resolve("r",{principal:owner},args);await entered;login.cancel("r",owner);unblock();
  expect((await p).state).toBe("uncertain");
  expect((await login.resolve("r",{principal:owner},args)).state).toBe("uncertain");expect(fills).toBe(1);
 });
 it.each([
  {code:"browser_login_stale",next:"snapshot"},
  {code:"browser_login_fields",next:"snapshot_and_reselect",issue:{field:"username",reason:"wrong_type"} as const},
  {code:"browser_login_fields",next:"snapshot_and_reselect",issue:{field:"password",reason:"unavailable"} as const},
  {code:"browser_login_fields",next:"check_page_step",issue:{field:"password",reason:"one_time_code"} as const},
  {code:"browser_login_unsafe",next:"stop_login_attempt"},
 ])("reports $code/$next without opening a login card",async({code,next,issue})=>{
  const {manager,login,row}=fixture(),sessionId=encodeSessionId("a",1 as never);
  manager.store.mutate(d=>{d.requests=[];d.settings.modelEnabled=true;Object.assign(d.tasks[0]!,{sessionId,tabs:[{id:"tab",url:row.origin,title:"",epoch:1}]})});
  Object.assign(manager.ctx,{sessions:{readAgentId:async()=>"a",resolveSessionScopeId:async()=>1,readMeta:async()=>({activeConversationId:1})}});
  vi.spyOn(manager,"scopeCurrent").mockResolvedValue(true);
  vi.spyOn(manager,"privateCall").mockRejectedValue(new BrowserError("Target rejected",409,code,issue));
  const commit=vi.fn(),tool=createBrowserTool(manager.ctx,manager,login);
  const api={conversationId:1,callId:"changed",taskId:9,commit} as never;
  const result=await tool.execute({action:"wait",mode:"login",taskId:"t",tabId:"tab",epoch:1,usernameRef:"account-link",passwordRef:"pwd"},api,{} as never) as {isError:boolean;output:{text:string}[]};
  expect(result.isError).toBe(true);
  const report=JSON.parse(result.output[0]!.text);
  expect(report).toMatchObject({error:code,next,loginCardOpened:false,...(issue?{issue}:{})});
  if(issue?.reason==="wrong_type")expect(report.message).toContain("完全省略 usernameRef");
  expect(commit).not.toHaveBeenCalled();expect(login.rows()).toEqual([]);
 });
 it.each([false,true])("manual takeover of a trusted form releases explicitly (navigation: %s)",async navigate=>{
  const {manager,login,task}=fixture();
  manager.touch(task.id,t=>{t.sessionId=encodeSessionId("a",1 as never)});
  const driver={health:()=>true,call:async()=>({tabs:[],tabId:"tab",viewport:{...task.viewport,epoch:2}})};
  (manager as unknown as {live:Map<string,unknown>}).live.set(task.id,{driver});
  const lease=await manager.takeover(task.id,owner,task.generation,undefined,"manual");
  if(navigate)await manager.manual(task.id,owner,task.generation,lease.leaseId,"manual",{type:"click",tabId:"tab",viewportEpoch:1},"nav");
  expect(login.row("r").state).toBe("claimed");
  expect((await login.completeManual("r",task.id,owner,task.generation,lease.leaseId)).control).toBe("agent");
  expect(login.row("r")).toMatchObject({state:"completed",mode:"manual"});
  expect(login.row("r").challenge).toBeUndefined();
 });
 it.each(["auto","once","saved","save"] as const)("%s fill returns control to the authorized model, without submitting or replaying",async mode=>{
  const {manager,login}=fixture();
  manager.store.mutate(d=>{
   d.settings.modelEnabled=d.settings.modelCredentials=true;
   d.tasks[0]!.sessionId=d.requests[0]!.sessionId=encodeSessionId("a",1 as never);
   if(mode==="auto")Object.assign(d.requests[0]!,{state:"pending",fields:"both"});
  });
  Object.assign(manager.ctx.host.credentials,{assertReady:()=>true,writeJson:vi.fn(),readJson:()=>[{id:"local",profileId:"p",origin:"https://fixture.example",username:"fixture",password:"synthetic-only",auto:true}]});
  vi.spyOn(manager,"scopeCurrent").mockResolvedValue(true);
  manager.store.mutate(d=>d.profiles.push({id:"p",name:"fixture",path:"unused",marker:"m"}));
  const call=vi.spyOn(manager,"privateCall").mockImplementation(async(_id,op)=>{
   if(op==="state")return {tabId:"tab",tabs:[],viewport:manager.task("t").viewport} as never;
   return (op==="validateForm"?{valid:true}:{outcome:"completed"}) as never;
  });
  const resolve=()=>mode==="auto"?login.autoFill("r"):login.resolve("r",{principal:owner},{mode,claimId:"claim",revision:1,...(mode!=="saved"?{password:"synthetic-only"}:{accountId:"local"})});
  expect((await resolve()).state).toBe("completed");
  expect(manager.task("t").control).toBe("agent");
  manager.touch("t",t=>{t.control="human"});
  await resolve();expect(manager.task("t").control).toBe("human");
  expect(call.mock.calls.map(c=>c[1])).toEqual(["validateForm","fillLogin"]);
 });
 it.each(["saved","once"] as const)("split login never switches to another automatic account after %s username choice",async mode=>{
  const {manager,login,row}=fixture();
  const accounts=[
   {id:"selected",profileId:"p",origin:row.origin,label:"Selected",username:"chosen-example",password:"synthetic-selected",auto:false},
   {id:"other",profileId:"p",origin:row.origin,label:"Other",username:"other-example",password:"synthetic-other",auto:true},
  ];
  manager.store.mutate(d=>{d.requests[0]!.fields="username";d.requests[0]!.automatic=false});
  Object.assign(manager.ctx.host.credentials,{assertReady:()=>true,readJson:()=>accounts});
  const call=vi.spyOn(manager,"privateCall").mockImplementation(async(_id,op)=>(op==="validateForm"?{valid:true}:{outcome:"completed"}) as never);
  expect((await login.resolve("r",{principal:owner},{mode,claimId:"claim",revision:1,...(mode==="saved"?{accountId:"selected"}:{username:"chosen-example"})})).state).toBe("completed");
  expect(call.mock.calls[1]?.[2]).toEqual({challenge:"challenge",username:"chosen-example"});
  manager.store.mutate(d=>d.requests.push({...row,id:"step2",epoch:2,state:"pending",challenge:"second",claimId:undefined,claimedBy:undefined}));
  expect((await login.autoFill("step2")).state).toBe("pending");
  expect(login.detail(login.row("step2"),owner).savedAccounts.map(a=>a.id)).toEqual(mode==="saved"?["selected"]:[]);
  const claim=login.claim("step2",owner,1),confirm={mode:"saved",claimId:claim.claimId,revision:claim.revision};
  await expect(login.resolve("step2",{principal:owner},{...confirm,accountId:"other"})).rejects.toThrow(/Saved account/);
  if(mode==="saved"){
   expect((await login.resolve("step2",{principal:owner},{...confirm,accountId:"selected"})).state).toBe("completed");
   expect(call.mock.calls.at(-1)?.[2]).toEqual({challenge:"second",password:"synthetic-selected"});
  }
 });
 it("does not auto-fill a saved password when the page cannot verify the account; the trusted card takes over",async()=>{
  const {manager,login,row,task}=fixture();
  const accounts=[
   {id:"selected",profileId:"p",origin:row.origin,username:"selected-example",password:"synthetic-selected",auto:true},
   {id:"other",profileId:"p",origin:row.origin,username:"other-example",password:"synthetic-other",auto:true},
  ];
  Object.assign(manager.ctx.host.credentials,{assertReady:()=>true,readJson:()=>accounts});
  const invoke=vi.spyOn(manager,"privateCall").mockImplementation(async(_id,op)=>(op==="validateForm"?{valid:true}:{outcome:"completed"}) as never);
  const expiresAt=Date.now()+60000;
  manager.store.mutate(d=>Object.assign(d.requests[0]!,{fields:"username",expiresAt}));
  await login.resolve("r",{principal:owner},{mode:"saved",accountId:"selected",claimId:"claim",revision:1});
  manager.onInvalidated?.(task,"stale"); // a background state refresh can observe same-origin navigation
  const put=(id:string,originEpoch=1)=>manager.store.mutate(d=>d.requests.push({...row,id,state:"pending",claimId:undefined,claimedBy:undefined,originEpoch,expiresAt:Date.now()+10000}));
  put("password1");
  expect((await login.autoFill("password1"))).toMatchObject({state:"pending"});
  expect(login.detail(login.row("password1"),owner).canClaim).toBe(true);
  put("retry");
  expect((await login.autoFill("retry"))).toMatchObject({state:"pending"});
  expect(login.detail(login.row("retry"),owner).canClaim).toBe(true);
  put("different-origin-epoch",3);
  expect(login.detail(login.row("different-origin-epoch"),owner).savedAccounts.map(a=>a.id)).toEqual(["selected","other"]);
  const freeze=vi.spyOn(Date,"now").mockReturnValue(expiresAt+1);
  try{put("expired");expect(login.detail(login.row("expired"),owner).savedAccounts.map(a=>a.id)).toEqual(["selected","other"])}finally{freeze.mockRestore()}
  expect(invoke.mock.calls.filter(c=>c[1]==="fillLogin")).toHaveLength(1);
 });
 it("uses the shorter live host timeout rather than the worker launch-time deadline",async()=>{
  const {manager,login,task,row}=fixture();
  manager.store.mutate(d=>{d.requests=[];d.settings.loginMinutes=1;d.settings.modelEnabled=true});
  vi.spyOn(manager,"scopeCurrent").mockResolvedValue(true);
  vi.spyOn(manager,"privateCall").mockResolvedValue({challenge:"updated",tabId:row.tabId,origin:row.origin,epoch:1,originEpoch:1,fields:"password",automatic:false,expiresAt:Date.now()+900000} as never);
  const value=await login.create(task,1,"shorter",{mode:"login",target:{tabId:"tab",epoch:1,passwordRef:"pwd"}});
  expect(value.expiresAt).toBeLessThanOrEqual(Date.now()+60000);
 });
 it("parks automatic replay on a JS-only destination even with a unique matching account",async()=>{
  const {manager,login,row}=fixture();
  manager.store.mutate(d=>Object.assign(d.requests[0]!,{state:"pending",automatic:false,fields:"both"}));
  Object.assign(manager.ctx.host.credentials,{assertReady:()=>true,readJson:()=>[{id:"local",profileId:"p",origin:row.origin,username:"fixture",password:"synthetic-only",auto:true}]});
  const call=vi.spyOn(manager,"privateCall");
  expect(await login.autoFill("r")).toMatchObject({state:"pending"});
  expect(login.detail(login.row("r"),owner)).toMatchObject({canClaim:true});
  expect(call).not.toHaveBeenCalled();
 });
 it("keeps confirmed form fill completed when optional account save fails",async()=>{
  const {manager,login}=fixture();
  manager.store.mutate(d=>{d.settings.modelEnabled=d.settings.modelCredentials=true;d.tasks[0]!.sessionId=d.requests[0]!.sessionId=encodeSessionId("a",1 as never);d.profiles.push({id:"p",name:"fixture",path:"unused",marker:"m"})});
  const save=vi.fn(()=>{throw Error("synthetic storage failure")});
  Object.assign(manager.ctx.host.credentials,{assertReady:()=>true,readJson:()=>[],writeJson:save});
  vi.spyOn(manager,"scopeCurrent").mockResolvedValue(true);
  const call=vi.spyOn(manager,"privateCall").mockImplementation(async(_id,op)=>(op==="validateForm"?{valid:true}:{outcome:"completed"}) as never);
  const args={mode:"save",claimId:"claim",revision:1,password:"synthetic-only"};
  const result=await login.resolve("r",{principal:owner},args);
  expect(result).toMatchObject({state:"completed",warning:expect.any(String)});
  expect(login.detail(result,owner)).toHaveProperty("warning");
  expect(login.row("r")).not.toHaveProperty("warning");
  expect((await login.resolve("r",{principal:owner},args)).state).toBe("completed");
  expect(call.mock.calls.map(c=>c[1])).toEqual(["validateForm","fillLogin"]);expect(save).toHaveBeenCalledTimes(1);
 });
 it("waiting for login keeps control agent while the pending request blocks model actions",async()=>{
  const {manager,login,row}=fixture();
  const sessionId=encodeSessionId("a",1 as never);
  manager.store.mutate(d=>{d.requests=[];d.settings.modelEnabled=true;Object.assign(d.tasks[0]!,{sessionId,agentId:"a",branchId:1,control:"agent",tabs:[{id:"tab",url:"https://fixture.example",title:"",epoch:1}]})});
  vi.spyOn(manager,"scopeCurrent").mockResolvedValue(true);
  vi.spyOn(manager,"privateCall").mockImplementation(async(_id,op)=>op==="proveLogin"?{challenge:"challenge",expiresAt:Date.now()+60000,origin:"https://fixture.example",tabId:"tab",epoch:1,originEpoch:1,fields:"both",automatic:true} as never:{valid:true} as never);
  const pending=await login.create(manager.task("t"),1,"wait-call",{mode:"login",target:{tabId:"tab",epoch:1,passwordRef:"pwd"}});
  expect(pending.state).toBe("pending");
  expect(manager.task("t").control).toBe("agent");
  await expect(manager.agent("t",{agentId:"a",sessionId,branchId:1},"snapshot",{tabId:"tab"})).rejects.toMatchObject({code:"browser_request_pending"});
 });
 it("login wait result tells the model fields are filled and it can submit",async()=>{
  const {manager,login}=fixture();
  const sessionId=encodeSessionId("a",1 as never);
  manager.store.mutate(d=>{
   d.requests=[];d.profiles.push({id:"p",name:"fixture",path:"unused",marker:"m"});
   d.settings.modelEnabled=d.settings.modelCredentials=true;
   Object.assign(d.tasks[0]!,{sessionId,control:"agent",tabs:[{id:"tab",url:"https://fixture.example/login",title:"",epoch:1}]});
  });
  Object.assign(manager.ctx.host.credentials,{assertReady:()=>true,readJson:()=>[{id:"local",profileId:"p",origin:"https://fixture.example",username:"fixture",password:"synthetic-only",auto:true}],writeJson:()=>{}});
  Object.assign(manager.ctx as unknown as {sessions:unknown},{sessions:{readAgentId:async()=>"a",resolveSessionScopeId:async()=>1,readMeta:async()=>({activeConversationId:1})}});
  vi.spyOn(manager,"scopeCurrent").mockResolvedValue(true);
  vi.spyOn(manager,"privateCall").mockImplementation(async(_id,op)=>{
   if(op==="proveLogin")return {challenge:"challenge",expiresAt:Date.now()+60000,origin:"https://fixture.example",tabId:"tab",epoch:1,originEpoch:1,fields:"both",automatic:true} as never;
   if(op==="state")return {tabId:"tab",tabs:[],viewport:{width:100,height:100,epoch:1}} as never;
   return (op==="validateForm"?{valid:true}:{outcome:"completed"}) as never;
  });
  const api={conversationId:1,callId:"login-call",taskId:9,commit:async(fn:(tx:unknown)=>unknown)=>fn({appendEntry:async()=>{}})} as never;
  const tool=createBrowserTool(manager.ctx,manager,login);
  expect(tool.description).toContain("secret-vault");
  expect(tool.description).toContain("不要在聊天或工具参数中索要、传递密码或验证码");
  expect(tool.description).toContain("浏览器登录卡");
  expect(tool.description).toContain("可信宿主表单");
  expect(tool.description).toContain("filled:true/false");
  const result=await tool.execute({action:"wait",mode:"login",taskId:"t",tabId:"tab",epoch:1,usernameRef:"user",passwordRef:"pwd"},api,{} as never) as {output:{text:string}[]};
  const value=JSON.parse(result.output[0]!.text);
  expect(value).toMatchObject({outcome:"completed",control:"agent",filled:["username","password"],submitted:false,verified:false,next:"snapshot"});
  expect(JSON.stringify(value)).not.toContain("synthetic-only");
 });
 function handoffFixture(){
  const {manager,login,task,row}=fixture();
  const sessionId=encodeSessionId("a",1 as never);
  manager.store.mutate(d=>{
   d.requests=[];d.settings.modelEnabled=true;d.settings.trust="manual-only";
   Object.assign(d.tasks[0]!,{sessionId,tabs:[{id:"tab",url:row.origin,title:"",epoch:1}]});
  });
  Object.assign(manager.ctx,{sessions:{readAgentId:async()=>"a",resolveSessionScopeId:async()=>1,readMeta:async()=>({activeConversationId:1})}});
  vi.spyOn(manager,"scopeCurrent").mockResolvedValue(true);
  const current=manager.task(task.id);
  const driver={health:()=>true,call:vi.fn().mockResolvedValue(current)};
  (manager as unknown as {live:Map<string,unknown>}).live.set(task.id,{driver});
  const tool=createBrowserTool(manager.ctx,manager,login),appendEntry=vi.fn();
  const api={conversationId:1,callId:"manual",taskId:9,commit:async(fn:(tx:unknown)=>unknown)=>fn({appendEntry})};
  const verification={action:"wait",mode:"verification",taskId:task.id,tabId:"tab",epoch:1} as const;
  return {manager,login,task,current,driver,tool,appendEntry,api,verification};
 }
 it.each(["verification","manual"] as const)("parks and resumes %s without confusing verification with login",async mode=>{
  const {manager,login,task,driver,tool,appendEntry,api,verification}=handoffFixture();
  const args=mode==="verification"?verification:{action:"wait",mode,taskId:task.id} as const;
  const purpose=mode==="verification"?"human_verification":undefined;
  const parked=await tool.execute(args,api as never,{} as never);
  const [request]=login.rows();
  const checkpoint={requestId:request!.id};
  expect(parked).toMatchObject({kind:"sleep",checkpoint});
  expect(appendEntry).toHaveBeenCalledExactlyOnceWith(1,{kind:"browser:login",data:{taskId:task.id,...checkpoint}});
  expect(login.detail(request!,owner)).toMatchObject({mode:"manual",purpose,canFillOnce:false,canUseSaved:false});
  login.claim(request!.id,owner,request!.revision);
  const lease=await manager.takeover(task.id,owner,task.generation,undefined,"manual");
  await login.completeManual(request!.id,task.id,owner,task.generation,lease.leaseId);
  const resumed=await tool.execute(args,{...api,checkpoint,readSignal:async()=>undefined} as never,{} as never) as {output:{text:string}[]};
  if(purpose){
   expect(JSON.parse(resumed.output[0]!.text)).toMatchObject({...checkpoint,outcome:"completed",taskId:task.id,control:"agent",purpose:"human_verification",meaning:"user_confirmed_manual_release",verified:false,next:"snapshot",message:"请先用 snapshot 核对原页，不要重复提交。"});
   expect(driver.call).toHaveBeenCalledExactlyOnceWith("state",{taskId:task.id});
  }else{
   expect(JSON.parse(resumed.output[0]!.text)).toMatchObject({...checkpoint,outcome:"completed",control:"agent",verified:false,
    meaning:"user_confirmed_manual_release",next:"snapshot_to_verify_login",filled:true,submitted:true});
   expect(driver.call).not.toHaveBeenCalled();
  }
  expect(appendEntry).toHaveBeenCalledOnce();
 });
 it("resolves automatically when the decoder reports success, without any card or park",async()=>{
  const {manager,login,task,driver,tool,appendEntry,api,verification}=handoffFixture();
  const stub=vi.spyOn(captchaDecoder,"decodeCaptcha").mockReturnValueOnce({status:"success"});
  try{
   const result=await tool.execute(verification,api as never,{} as never) as {isError?:boolean;output:{text:string}[]};
   expect(result.isError).toBeUndefined();
   expect(JSON.parse(result.output[0]!.text)).toMatchObject({taskId:task.id,verification:"resolved",next:"snapshot"});
   expect(driver.call).toHaveBeenCalledExactlyOnceWith("state",{taskId:task.id});
   expect(appendEntry).not.toHaveBeenCalled();expect(login.rows()).toEqual([]);
   expect(manager.task(task.id).control).toBe("agent");
  }finally{stub.mockRestore()}
 });
 it("falls back to a manual request when the decoder itself fails",async()=>{
  const {login,tool,appendEntry,api,verification}=handoffFixture();
  const stub=vi.spyOn(captchaDecoder,"decodeCaptcha").mockImplementationOnce(()=>{throw Error("internal details")});
  try{
   const parked=await tool.execute(verification,api as never,{} as never);
   expect(stub).toHaveBeenCalledOnce();
   expect(parked).toMatchObject({kind:"sleep"});
   expect(appendEntry).toHaveBeenCalledOnce();
   expect(login.rows()).toHaveLength(1);
   expect(login.rows()[0]).toMatchObject({mode:"manual",purpose:"human_verification",state:"pending"});
  }finally{stub.mockRestore()}
 });
 it.each(["changed tab","navigation","start page","read failed"])('does not create a verification card on %s',async reason=>{
  const {login,current,driver,tool,appendEntry,api,verification}=handoffFixture();
  if(reason==="changed tab")current.tabId="other";
  if(reason==="navigation")current.tabs[0]!.epoch++;
  if(reason==="start page")current.tabs[0]!.startPage=true;
  if(reason==="read failed")driver.call.mockRejectedValueOnce(Error("private driver details"));
  const response=await tool.execute(verification,api as never,{} as never) as {isError?:boolean;output:{text:string}[]};
  expect(response.isError).toBe(true);
  const changed=reason==="changed tab"||reason==="navigation";
  expect(JSON.parse(response.output[0]!.text)).toMatchObject({
   error:changed?"browser_verification_page_changed":"browser_verification_unavailable",next:changed?"snapshot":"stop_verification"});
  expect(response.output[0]!.text).not.toContain("private driver details");
  expect(appendEntry).not.toHaveBeenCalled();expect(login.rows()).toEqual([]);
 });
 it("cancelling or expiring a login wait keeps control agent and clears the pending block",async()=>{
  const {manager,login,task,row}=fixture();
  const sessionId=encodeSessionId("a",1 as never);
  manager.store.mutate(d=>{d.requests=[];d.settings.modelEnabled=true;Object.assign(d.tasks[0]!,{sessionId,agentId:"a",branchId:1,control:"agent",tabs:[{id:"tab",url:"https://fixture.example",title:"",epoch:1}]})});
  vi.spyOn(manager,"scopeCurrent").mockResolvedValue(true);
  manager.store.mutate(d=>{d.requests.push({...row,id:"pending",state:"pending",challenge:undefined})});
  login.cancel("pending",owner);
  expect(manager.task("t").control).toBe("agent");
  expect(login.row("pending").state).toBe("cancelled");
  manager.store.mutate(d=>{d.requests.push({...row,id:"expired",state:"pending",challenge:undefined,expiresAt:Date.now()-1})});
  await login.tick();
  expect(manager.task("t").control).toBe("agent");
  expect(login.row("expired").state).toBe("expired");
 });
 it("cancels the exact login request when its conversation card cannot commit",async()=>{
  const {manager,login}=fixture();const sessionId=encodeSessionId("a",1 as never);
  manager.store.mutate(d=>{d.settings.modelEnabled=true;d.requests=[];Object.assign(d.tasks[0]!,{sessionId,agentId:"a",branchId:1,control:"agent",tabs:[{id:"tab",url:"https://fixture.example",title:"",epoch:1}]})});
  Object.assign(manager.ctx as unknown as {sessions:unknown},{sessions:{readAgentId:async()=>"a",resolveSessionScopeId:async()=>1,readMeta:async()=>({activeConversationId:1})}});
  vi.spyOn(manager,"scopeCurrent").mockResolvedValue(true);
  const tool=createBrowserTool(manager.ctx,manager,login);
  const api={conversationId:1,callId:"failed-card",taskId:9,commit:async()=>{throw Error("Synthetic commit cancellation")}} as never;
  const result=await tool.execute({action:"wait",mode:"manual",taskId:"t"},api,{} as never);
  expect(result).toMatchObject({isError:true});
  expect(login.rows().find(r=>r.nativeTaskId===9)).toMatchObject({state:"cancelled",sessionId,branchId:1,taskId:"t"});
  expect(login.rows()).toHaveLength(1);
  expect(manager.task("t").control).toBe("agent");
 });
 it.each(["pending","intent"] as const)("closes the exact login request when automatic filling throws in %s",async(state)=>{
  const {manager,login}=fixture();
  const sessionId=encodeSessionId("a",1 as never);
  manager.store.mutate(d=>{d.settings.modelEnabled=true;d.requests=[];Object.assign(d.tasks[0]!,{sessionId,agentId:"a",branchId:1,control:"agent",tabs:[{id:"tab",url:"https://fixture.example",title:"",epoch:1}]})});
  Object.assign(manager.ctx as unknown as {sessions:unknown},{sessions:{readAgentId:async()=>"a",resolveSessionScopeId:async()=>1,readMeta:async()=>({activeConversationId:1})}});
  vi.spyOn(manager,"scopeCurrent").mockResolvedValue(true);
  vi.spyOn(manager,"privateCall").mockResolvedValue({challenge:"challenge",expiresAt:Date.now()+60000,origin:"https://fixture.example",tabId:"tab",epoch:1,originEpoch:1,fields:"both",automatic:true} as never);
  vi.spyOn(login,"autoFill").mockImplementation(async id=>{
   if(state==="intent")manager.store.mutate(d=>{d.requests.find(r=>r.id===id)!.state="intent"});
   throw Error("Synthetic automatic fill failure");
  });
  const commit=vi.fn();
  const tool=createBrowserTool(manager.ctx,manager,login);
  const result=await tool.execute({action:"wait",mode:"login",taskId:"t",tabId:"tab",epoch:1,usernameRef:"user",passwordRef:"pwd"},{conversationId:1,callId:"failed-auto",taskId:9,commit} as never,{} as never);
  expect(result).toMatchObject({isError:true});
  expect(commit).not.toHaveBeenCalled();
  expect(login.rows()).toHaveLength(1);
  expect(login.rows()[0]).toMatchObject({state:state==="intent"?"uncertain":"cancelled",sessionId,taskId:"t"});
 });
 it("model stop returns actual unconfirmed cleanup instead of stopped",async()=>{
  const {manager,login}=fixture();const sessionId=encodeSessionId("a",1 as never);
  manager.store.mutate(d=>{d.settings.modelEnabled=true;Object.assign(d.tasks[0]!,{sessionId,agentId:"a",branchId:1})});
  Object.assign(manager.ctx as unknown as {sessions:unknown},{sessions:{readAgentId:async()=>"a",resolveSessionScopeId:async()=>1,readMeta:async()=>({activeConversationId:1})}});
  const tool=createBrowserTool(manager.ctx,manager,login);
  const result=await tool.execute({action:"stop",taskId:"t"},{conversationId:1,callId:"stop-call",taskId:9} as never,{} as never) as {isError?:boolean;output:{text:string}[]};
  expect(result.isError).toBe(true);expect(JSON.parse(result.output[0]!.text)).toEqual({taskId:"t",state:"lost",cleanupUncertain:true});
 });
 it("aborting a parked wait leaves control agent and cancels the request",async()=>{
  const {manager,login,row}=fixture();
  const sessionId=encodeSessionId("a",1 as never);
  const pending={...row,id:"manual-wait",mode:"manual" as const,state:"pending" as const,challenge:undefined,claimId:undefined,claimedBy:undefined,nativeTaskId:9};
  manager.store.mutate(d=>{d.requests=[pending];d.settings.modelEnabled=true;Object.assign(d.tasks[0]!,{sessionId,agentId:"a",branchId:1,control:"agent",tabs:[{id:"tab",url:"https://fixture.example",title:"",epoch:1}]})});
  vi.spyOn(manager,"scopeCurrent").mockResolvedValue(true);
  const tool=createBrowserTool(manager.ctx,manager,login);
  await tool.cancel!({action:"wait",mode:"manual",taskId:"t"},{taskId:9,checkpoint:{requestId:"manual-wait"}} as never,{} as never);
  expect(login.row("manual-wait").state).toBe("cancelled");
  expect(manager.task("t").control).toBe("agent");
 });
 it("login-once never grants viewer/control",()=>{
  const {manager,task}=fixture();const p={kind:"device",id:"phone",label:"phone"} as Principal;
  manager.store.mutate(d=>d.grants.push({id:"g",deviceId:p.id,scope:{all:true},permissions:["login-once"],expiresAt:Date.now()+60000,revision:1}));
  expect(manager.permissions(p,"login-once",task)).toBe(false);expect(manager.permissions(p,"viewer",task)).toBe(false);
 });
 it("rejects changed or deleted active branch before browser admission",async()=>{
  const {manager}=fixture();manager.store.mutate(d=>{d.settings.modelEnabled=true});
  let active=1,deleted=false;
  Object.assign(manager.ctx,{sessions:{withSessionDocs:async(_s:string,f:(h:unknown,r:number)=>unknown)=>f({commit:(cb:(tx:unknown)=>unknown)=>cb({})},1),readMeta:async()=>({ownerSessionId:"1",activeConversationId:active,deleted})}});
  const t={sessionId:encodeSessionId("a",1 as never),agentId:"a",branchId:1};
  expect(await manager.scopeCurrent(t)).toBe(true);active=2;expect(await manager.scopeCurrent(t)).toBe(false);active=1;deleted=true;expect(await manager.scopeCurrent(t)).toBe(false);
 });
 it("rejects same open request identity with altered scope or URL",async()=>{
  const {manager,task}=fixture();
  const input={sessionId:"",agentId:"a",profileId:"p",branchId:1};
  const {createHmac}=await import("node:crypto");
  const url="https://example.test/a";
  manager.store.mutate(d=>{d.tasks[0]!.requestId="same";d.tasks[0]!.requestHash=createHmac("sha256","browser-open-v1").update(JSON.stringify({scope:input,url})).digest("hex")});
  expect((await manager.open(input,url,"same")).id).toBe(task.id);
  await expect(manager.open(input,"https://example.test/b","same")).rejects.toThrow("identity mismatch");
  await expect(manager.open({...input,branchId:2},url,"same")).rejects.toThrow("identity mismatch");
 });
 it("bound open preflight failures never reserve or launch; a blank task stays opaque until page access",async()=>{
  const dir=mkdtempSync(join(tmpdir(),"seed-browser-bugb-"));roots.push(dir);
  const dataDir=join(dir,"data");
  let available=true;
  const ctx={paths:{rootDir:dir,dataDir,vendorDir:()=>join(dir,"vendor"),agentWorkspaceDir:()=>join(dir,"ws")},config:{host:()=>({serverPort:18789})},events:{emit:vi.fn(),broadcast:vi.fn()},host:{isAuthPrincipalActive:()=>true,isShuttingDown:()=>false,credentials:{assertReady:()=>false},runMaintenanceWork:(f:()=>unknown)=>f(),onAuthPrincipalRevoked:()=>()=>{}},agents:{list:()=>[],isExtensionDisabled:()=>false},sessions:{readAgentId:async()=>"a",resolveSessionScopeId:async()=>1,readMeta:async()=>({activeConversationId:1})}} as unknown as ExtensionContext;
  const fakeDriver={call:async()=>({tabs:[],tabId:"tab1",viewport:{width:1280,height:800,epoch:1}}),close:async()=>{},pid:1234,startTime:1,health:()=>true,rssMb:async()=>10};
  const launcher=vi.fn(async()=>fakeDriver as never);
  const manager=new BrowserManager(ctx,launcher,async()=>true,async()=>available);
  vi.spyOn(manager,"scopeCurrent").mockResolvedValue(true);
  const profile=savedProfile(manager);
  manager.store.mutate(d=>{d.settings.modelEnabled=true});
  const sessionId=encodeSessionId("a",1 as never);
  // Standalone manual open (no sessionId) is unaffected by session binding.
  const manualTask=await manager.open({sessionId:"",agentId:"",profileId:profile.id,branchId:0},undefined,"req-manual");
  expect(manualTask.state).toBe("running");
  await manager.stop(manualTask.id);
  // A rejected pure preflight never dispatches a worker.
  launcher.mockClear();
  const scope={sessionId,agentId:"a",profileId:profile.id,branchId:1};
  await expect(manager.open(scope,"http://","bad-url")).rejects.toMatchObject({status:400});
  available=false;
  await expect(manager.open(scope,undefined,"occupied-profile")).rejects.toMatchObject({status:409});
  expect(launcher).not.toHaveBeenCalled();expect(manager.tasks().filter(t=>t.state==="starting")).toHaveLength(0);
  available=true;
  const tool=createBrowserTool(ctx,manager,new BrowserLogin(ctx,manager));
  const appendEntry=vi.fn(async()=>{});
  const api={conversationId:1,callId:"call-bound",commit:async(fn:(tx:unknown)=>unknown)=>fn({appendEntry})} as never;
  const boundTask=await manager.open(scope,"https://93.184.216.34/","req-bound");
  expect(boundTask.state).toBe("running");
  manager.touch(boundTask.id,t=>{t.needsObservation=true});
  const uncertain=await tool.execute({action:"snapshot",taskId:boundTask.id},api,{} as never) as {isError?:boolean;output:{text:string}[]};
  expect(uncertain.isError).toBe(true);
  expect(JSON.parse(uncertain.output[0]!.text).error).toContain("上次浏览器操作结果未确认");
  await manager.stop(boundTask.id);
  // An actual blank browser creation is visible only as opaque task identity.
  const blank=await tool.execute({action:"open",profileId:profile.id},api,{} as never) as {isError?:boolean;output:{text:string}[]};
  expect(blank.isError).not.toBe(true);
  const blankResult=JSON.parse(blank.output[0]!.text);
  expect(blankResult).toEqual({taskId:expect.any(String),state:"running",control:"agent"});
  manager.recordDenial(blankResult.taskId,{host:"private-fixture.example",reason:"private metadata",at:1});
  const listing=await tool.execute({action:"list"},api,{} as never) as {output:{text:string}[]};
  expect(listing.output[0]!.text).not.toContain("private-fixture.example");
  const snapshot=await tool.execute({action:"snapshot",taskId:blankResult.taskId},api,{} as never) as {isError?:boolean;output:{text:string}[]};
  expect(snapshot.isError).not.toBe(true);
  await manager.stop(blankResult.taskId);
 });
 it("same principal can reacquire an active takeover lease with same or new requestId while another principal gets 409",async()=>{
  const {manager,task}=fixture();
  const driver={health:()=>true,call:async()=>({tabs:[],tabId:"tab",viewport:{width:100,height:100,epoch:1}})};
  (manager as unknown as {live:Map<string,unknown>}).live.set(task.id,{driver,proxy:{close(){},recheck(){}}});
  const phone={kind:"device",id:"phone",label:"phone"} as Principal;
  manager.store.mutate(d=>d.grants.push({id:"g-phone",deviceId:phone.id,scope:{all:true},permissions:["viewer","control"],expiresAt:Date.now()+60000,revision:1}));
  // Owner takes over
  const first=await manager.takeover(task.id,owner,task.generation,undefined,"req-1");
  expect(first.task.control).toBe("human");
  // Same principal + same requestId -> idempotent lease returned and refreshed
  const same=await manager.takeover(task.id,owner,task.generation,undefined,"req-1");
  expect(same.leaseId).toBe(first.leaseId);
  // Same principal + new requestId -> allowed, rotates lease and invalidates old leaseId
  const rotated=await manager.takeover(task.id,owner,task.generation,undefined,"req-2");
  expect(rotated.leaseId).not.toBe(first.leaseId);
  expect(rotated.task.control).toBe("human");
  await expect(manager.heartbeat(task.id,owner,task.generation,first.leaseId)).rejects.toMatchObject({status:409,message:"Control lease expired"});
  await expect(manager.heartbeat(task.id,owner,task.generation,rotated.leaseId)).resolves.toMatchObject({id:task.id,control:"human"});
  // Different principal while active -> still 409 browser_controlled_by_other
  await expect(manager.takeover(task.id,phone,task.generation,undefined,"phone-1")).rejects.toMatchObject({status:409,code:"browser_controlled_by_other",message:"Browser is already controlled by another device"});
  // Owner's lease remains intact after rejected attempt
  await expect(manager.heartbeat(task.id,owner,task.generation,rotated.leaseId)).resolves.toMatchObject({id:task.id,control:"human"});
  // After owner releases, phone takes over; phone can reacquire, owner gets 409
  await manager.release(task.id,owner,task.generation,rotated.leaseId);
  const phoneLease=await manager.takeover(task.id,phone,task.generation,undefined,"phone-2");
  const phoneAgain=await manager.takeover(task.id,phone,task.generation,undefined,"phone-3");
  expect(phoneAgain.leaseId).not.toBe(phoneLease.leaseId);
  await expect(manager.takeover(task.id,owner,task.generation,undefined,"owner-steal")).rejects.toMatchObject({status:409,code:"browser_controlled_by_other",message:"Browser is already controlled by another device"});
 });
 it("rejects pre-dispatch stale coordinates without revoking control or replaying the input",async()=>{
  const {manager,task}=fixture();let attempts=0;
  const driver={health:()=>true,call:async(op:string)=>{
   if(op==="state")return {tabs:[],tabId:"tab",viewport:{width:100,height:100,epoch:2}};
   attempts++;throw new BrowserError("Frame is stale",409,"browser_input_stale");
  }};
  (manager as unknown as {live:Map<string,unknown>}).live.set(task.id,{driver,proxy:{close(){},recheck(){}}});
  const {leaseId}=await manager.takeover(task.id,owner,task.generation,undefined,"first");
  const args={type:"click",viewportEpoch:1,tabId:"tab",x:10,y:10};
  for(const request of ["before-sync","after-sync"])await expect(manager.manual(task.id,owner,task.generation,leaseId,"manual",args,request)).rejects.toMatchObject({code:"browser_input_stale"});
  expect(attempts).toBe(1);
  expect(await manager.heartbeat(task.id,owner,task.generation,leaseId)).toMatchObject({control:"human",viewport:{epoch:2}});
 });
 it("rejected manual input keeps human control and lease",async()=>{
  const {manager,task}=fixture();let attempts=0;
  const driver={health:()=>true,call:async(op:string)=>{
   if(op==="state")return {tabs:[],tabId:"tab",viewport:{width:100,height:100,epoch:1}};
   attempts++;throw new BrowserError("坐标超出页面范围",409,"browser_input_rejected");
  }};
  (manager as unknown as {live:Map<string,unknown>}).live.set(task.id,{driver,proxy:{close(){},recheck(){}}});
  const {leaseId}=await manager.takeover(task.id,owner,task.generation,undefined,"first");
  await expect(manager.manual(task.id,owner,task.generation,leaseId,"manual",{type:"click",viewportEpoch:1,tabId:"tab",x:999,y:10},"rejected")).rejects.toMatchObject({code:"browser_input_rejected"});
  expect(attempts).toBe(1);
  expect(manager.task(task.id)).toMatchObject({control:"human"});
  expect(manager.task(task.id).needsObservation).toBeUndefined();
  await expect(manager.heartbeat(task.id,owner,task.generation,leaseId)).resolves.toMatchObject({control:"human"});
 });
 it("snapshot and navigation errors do not pause model control",async()=>{
  const {manager,task}=fixture();
  const sessionId=encodeSessionId("a",1 as never);
  manager.store.mutate(d=>{d.requests=[];d.settings.modelEnabled=true;Object.assign(d.tasks[0]!,{sessionId,agentId:"a",branchId:1,control:"agent",tabs:[{id:"tab",url:"https://fixture.example",title:"",epoch:1}]})});
  vi.spyOn(manager,"scopeCurrent").mockResolvedValue(true);
  const driver={health:()=>true,call:async(op:string)=>{
   if(op==="state")return {tabs:[],tabId:"tab",viewport:{width:100,height:100,epoch:1}};
   throw new BrowserError("Browser operation changed, was blocked, or failed",409,"browser_operation_failed");
  }};
  (manager as unknown as {live:Map<string,unknown>}).live.set(task.id,{driver,proxy:{close(){},recheck(){}}});
  const scope={agentId:"a",sessionId,branchId:1};
  await expect(manager.agent(task.id,scope,"snapshot",{tabId:"tab"})).rejects.toMatchObject({code:"browser_observation_failed"});
  expect(manager.task(task.id)).toMatchObject({control:"agent"});
  expect(manager.task(task.id).needsObservation).toBeUndefined();
  await expect(manager.agent(task.id,scope,"navigate",{url:"https://fixture.example/next",action:"goto"})).rejects.toThrow();
  expect(manager.task(task.id)).toMatchObject({control:"agent"});
  expect(manager.task(task.id).needsObservation).toBeUndefined();
 });
 it("a timed-out control action cannot be replayed or reacquired before fresh worker observation",async()=>{
  const {manager,task}=fixture();let calls=0,observations=0,canObserve=false;
  const driver={health:()=>true,call:async(op:string)=>{if(op==="state"){observations++;if(!canObserve)throw Error("not yet observed");return {tabs:[],tabId:"tab",viewport:{width:100,height:100,epoch:2}}}calls++;throw Error("unknown effect")}};
  (manager as unknown as {live:Map<string,unknown>}).live.set(task.id,{driver,proxy:{close(){},recheck(){}}});
  const first=await manager.takeover(task.id,owner,task.generation,undefined,"first");
  const args={type:"click",viewportEpoch:1,tabId:"tab",x:10,y:10};
  await expect(manager.manual(task.id,owner,task.generation,first.leaseId,"manual",args,"effect")).rejects.toThrow("unknown effect");
  expect(manager.task(task.id).needsObservation).toBe(true);
  await expect(manager.manual(task.id,owner,task.generation,first.leaseId,"manual",args,"effect")).rejects.toThrow();expect(calls).toBe(1);
  await expect(manager.takeover(task.id,owner,task.generation,undefined,"again")).rejects.toThrow("not yet observed");
  canObserve=true;const recovered=await manager.takeover(task.id,owner,task.generation,undefined,"recover");
  expect(observations).toBe(2);expect(recovered.task.viewport.epoch).toBe(2);expect(recovered.task.needsObservation).toBe(false);
 });
 it("stale element rejection before dispatch keeps model control and refreshes page state",async()=>{
  const {manager,task}=fixture();
  const sessionId=encodeSessionId("a",1 as never);
  manager.store.mutate(d=>{d.requests=[];d.settings.modelEnabled=true;Object.assign(d.tasks[0]!,{sessionId,agentId:"a",branchId:1,control:"agent",tabs:[{id:"tab",url:"https://fixture.example",title:"",epoch:1}]})});
  vi.spyOn(manager,"scopeCurrent").mockResolvedValue(true);
  const driver={health:()=>true,call:async(op:string)=>{
   if(op==="state")return {tabs:[],tabId:"tab",viewport:{width:100,height:100,epoch:2}};
   throw new BrowserError("页面元素已失效或页面已跳转，请重新 snapshot 查看当前页面。",409,"browser_stale_element");
  }};
  (manager as unknown as {live:Map<string,unknown>}).live.set(task.id,{driver,proxy:{close(){},recheck(){}}});
  await expect(manager.agent(task.id,{agentId:"a",sessionId,branchId:1},"action",{type:"click",tabId:"tab",epoch:1,ref:"old"})).rejects.toMatchObject({code:"browser_stale_element"});
  expect(manager.task(task.id)).toMatchObject({control:"agent",viewport:{epoch:2}});
  expect(manager.task(task.id).needsObservation).toBeUndefined();
 });
 it("active branch adopts an orphaned same-session task after a model switch, but not an active sibling branch",async()=>{
  const {manager,task}=fixture();
  const sessionId=encodeSessionId("a",1 as never);
  manager.store.mutate(d=>{d.requests=[];d.settings.modelEnabled=true;Object.assign(d.tasks[0]!,{sessionId,agentId:"a",branchId:1,control:"agent",tabs:[{id:"tab",url:"https://fixture.example",title:"",epoch:1}]})});
  const driver={health:()=>true,call:async(op:string)=>op==="snapshot"?{tabId:"tab",epoch:1,origin:"https://fixture.example",title:"",elements:[],text:""}:{tabs:[],tabId:"tab",viewport:{width:100,height:100,epoch:1}}};
  (manager as unknown as {live:Map<string,unknown>}).live.set(task.id,{driver,proxy:{close(){},recheck(){}}});
  const scopeCurrent=vi.spyOn(manager,"scopeCurrent").mockImplementation(async (t:{branchId:number})=>t.branchId===2);
  const scope={agentId:"a",sessionId,branchId:2};
  await manager.agent(task.id,scope,"snapshot",{tabId:"tab"});
  expect(manager.task(task.id)).toMatchObject({branchId:2,control:"agent"});
  expect(manager.task(task.id).needsObservation).toBeUndefined();
  // A task whose own branch is still active must not be taken over.
  manager.store.mutate(d=>{Object.assign(d.tasks[0]!,{branchId:1,control:"agent"})});
  scopeCurrent.mockImplementation(async (t:{branchId:number})=>t.branchId===1);
  await expect(manager.agent(task.id,scope,"snapshot",{tabId:"tab"})).rejects.toThrow("different session/branch");
  // A non-active branch (for example a subagent) cannot adopt an orphaned task.
  manager.store.mutate(d=>{Object.assign(d.tasks[0]!,{branchId:1,control:"agent"})});
  scopeCurrent.mockImplementation(async (t:{branchId:number})=>t.branchId===3);
  await expect(manager.agent(task.id,scope,"snapshot",{tabId:"tab"})).rejects.toThrow("Browser session changed");
 });
 it("restart cannot replay a durable in-flight credential intent or reopen unknown process identity",async()=>{
  const {manager}=fixture();manager.store.mutate(d=>{d.requests[0]!.state="intent";d.requests[0]!.revision++});
  const restarted=new BrowserManager(manager.ctx),login=new BrowserLogin(manager.ctx,restarted);
  try{await restarted.start();expect(restarted.task("t").state).toBe("lost");expect(restarted.task("t").cleanupUncertain).toBe(true);
   expect(login.row("r").state).toBe("uncertain");expect(login.row("r").delivery).toBe("pending");expect(login.row("r").challenge).toBeUndefined();
  }finally{await expect(restarted.dispose()).rejects.toMatchObject({message:"Some browser cleanup has not been confirmed",status:409})}
 });
 it("cleanupOrphan without workerPid recovers starting task by launchKey/profilePath and blocks mismatched exe",async()=>{
  const dir=mkdtempSync(join(tmpdir(),"seed-browser-orphan-"));roots.push(dir);
  const task:Task={...scope,id:"s",branchId:1,generation:"g",revision:1,state:"starting",control:"human",tabs:[],viewport:{width:100,height:100,epoch:0},rssMb:null,lastActivity:Date.now(),createdAt:Date.now(),profilePath:dir,launchKey:"launch-uuid-1"};
  const worker=join(dir,"runtime","seed-browser-worker.cjs");
  const browser=join(dir,"chromium",process.platform==="win32"?"chrome.exe":"chrome");
  const rogueWorker=join(dir,"other","evil.exe");
  const rogueBrowserExe=join(dir,"other","unknown.exe");
  const killed:number[]=[];
  // No matching process -> confirmed clean
  expect(await cleanupOrphan(task,{listProcesses:async()=>[],killTree:async pid=>{killed.push(pid)}})).toBe(true);
  expect(killed).toEqual([]);
  // Matching worker + chromium with expected executables -> killed and confirmed clean
  let live=[
   {pid:101,parent:1,created:100,rss:100,cmd:`"${process.execPath}" "${worker}" launch-uuid-1`,exe:process.execPath},
   {pid:102,parent:101,created:101,rss:100,cmd:`"${browser}" "--user-data-dir=${dir}"`,exe:browser}
  ];
  expect(await cleanupOrphan(task,{listProcesses:async()=>live,killTree:async pid=>{killed.push(pid);live=live.filter(x=>x.pid!==pid)}})).toBe(true);
  expect(killed).toEqual([101,102]);
  // Mismatched worker exe -> refuses to kill and remains uncertain
  killed.length=0;
  const rogue=[{pid:201,parent:1,created:100,rss:100,cmd:`"${rogueWorker}" "seed-browser-worker.cjs" launch-uuid-1`,exe:rogueWorker}];
  expect(await cleanupOrphan(task,{listProcesses:async()=>rogue,killTree:async pid=>{killed.push(pid)}})).toBe(false);
  expect(killed).toEqual([]);
  // Mismatched browser exe holding profile -> refuses to kill and remains uncertain
  const rogueBrowser=[{pid:202,parent:1,created:100,rss:100,cmd:`"${rogueBrowserExe}" "--user-data-dir=${dir}"`,exe:rogueBrowserExe}];
  expect(await cleanupOrphan(task,{listProcesses:async()=>rogueBrowser,killTree:async pid=>{killed.push(pid)}})).toBe(false);
  expect(killed).toEqual([]);
 });
 it("precheck failure removes task reservation without leaving a lost record, while post-fork launch failure propagates sanitized 503",async()=>{
  const dir=mkdtempSync(join(tmpdir(),"seed-browser-f4-"));roots.push(dir);
  const dataDir=join(dir,"data");const ctx={paths:{rootDir:dir,dataDir,vendorDir:()=>join(dir,"vendor"),agentWorkspaceDir:()=>join(dir,"ws")},config:{host:()=>({serverPort:18789})},events:{emit:vi.fn(),broadcast:vi.fn()},host:{isAuthPrincipalActive:()=>true,isShuttingDown:()=>false,credentials:{assertReady:()=>false},runMaintenanceWork:(f:()=>unknown)=>f(),onAuthPrincipalRevoked:()=>()=>{}},agents:{list:()=>[],isExtensionDisabled:()=>false}} as unknown as ExtensionContext;
  const launcher=vi.fn(async()=>{throw new BrowserError(sanitizeWorkerError(`Executable missing at ${dataDir}\\profiles\\p1\\chrome.exe and /home/alice/secret/bin`),503,"browser_launch_failed")});
  const manager=new BrowserManager(ctx,launcher as never,async()=>true,async()=>true);
  const profile=savedProfile(manager);
  // Precheck invalid URL fails before fork -> no dirty lost record remains
  // A bare host such as "invalid-url" is a valid address now; only malformed input fails here.
  await expect(manager.open({agentId:"",sessionId:"",profileId:profile.id,branchId:0},"http://","req-precheck")).rejects.toMatchObject({status:400,message:"Invalid URL"});
  expect(launcher).not.toHaveBeenCalled();
  expect(manager.tasks()).toHaveLength(0);
  // Worker IPC structured 503 error strips paths and propagates status/code
  const child=Object.assign(new EventEmitter(),{pid:12345,connected:true,exitCode:null,signalCode:null,send(msg:{id:string},cb?:(e:Error|null)=>void){cb?.(null);setImmediate(()=>child.emit("message",{id:msg.id,ok:false,status:503,code:"browser_launch_failed",error:`browserType.launchPersistentContext: Executable doesn't exist at C:\\Users\\alice\\AppData\\chrome.exe\nCall log:\n  - launching /opt/secret/chrome`}))}});
  const ipc=new IpcDriver(child as never,1,undefined,[profile.path]);
  await expect(ipc.call("start")).rejects.toMatchObject({status:503,code:"browser_launch_failed"});
  await ipc.call("start").catch((err:Error)=>{
   expect(err.message).not.toContain("C:\\Users\\alice");
   expect(err.message).not.toContain("/opt/secret");
   expect(err.message).not.toContain("Call log");
   expect(err.message).toContain("<path>");
  });
  // Post-fork failure propagates 503 + code and marks lost cleanly
  await expect(manager.open({agentId:"",sessionId:"",profileId:profile.id,branchId:0},undefined,"req-postfork")).rejects.toMatchObject({status:503,code:"browser_launch_failed"});
  expect(manager.tasks()).toHaveLength(1);
  expect(manager.tasks()[0]).toMatchObject({state:"lost",cleanupUncertain:false});
 });
 it("starting task without workerPid recovers on restart so same profile can reopen and record can dismiss",async()=>{
  const dir=mkdtempSync(join(tmpdir(),"seed-browser-recover-"));roots.push(dir);
  const dataDir=join(dir,"data");const ctx={paths:{rootDir:dir,dataDir,vendorDir:()=>join(dir,"vendor"),agentWorkspaceDir:()=>join(dir,"ws")},config:{host:()=>({serverPort:18789})},events:{emit:vi.fn(),broadcast:vi.fn()},host:{isAuthPrincipalActive:()=>true,isShuttingDown:()=>false,credentials:{assertReady:()=>false},runMaintenanceWork:(f:()=>unknown)=>f(),onAuthPrincipalRevoked:()=>()=>{}},agents:{list:()=>[],isExtensionDisabled:()=>false}} as unknown as ExtensionContext;
  const fakeDriver={call:async()=>({tabs:[],tabId:"tab1",viewport:{width:1280,height:800,epoch:1}}),close:async()=>{},pid:999999,startTime:1,health:()=>true,rssMb:async()=>10};
  const manager=new BrowserManager(ctx,async()=>fakeDriver as never);
  const profile=savedProfile(manager);
  const stuck:Task={taskId:"stuck",id:"stuck",agentId:"",sessionId:"",branchId:0,profileId:profile.id,profilePath:profile.path,generation:"g1",revision:1,state:"starting",control:"human",tabs:[],viewport:{width:1280,height:800,epoch:0},rssMb:null,lastActivity:Date.now(),createdAt:Date.now(),launchKey:"launch-missing-pid"};
  manager.store.mutate(d=>d.tasks.push(stuck));
  const restarted=new BrowserManager(ctx,async()=>fakeDriver as never,t=>cleanupOrphan(t,{listProcesses:async()=>[]}),async()=>true);
  try{
   await restarted.start();
   expect(restarted.task("stuck")).toMatchObject({state:"lost",cleanupUncertain:false});
   expect((await restarted.dismiss("stuck")).dismissed).toBe(true);
   const opened=await restarted.open({agentId:"",sessionId:"",profileId:profile.id,branchId:0},undefined,"reopen-after-recover");
   expect(opened.state).toBe("running");
   await restarted.stop(opened.id);
  }finally{await restarted.dispose()}
 });
 it("credential handling requires encryption and owner for permanent accounts",async()=>{
  const {manager,login}=fixture();
  let stored:unknown[]=[];
  Object.assign(manager.ctx.host.credentials,{readJson:()=>stored,writeJson:(_f:string,v:unknown[])=>{stored=structuredClone(v)},assertReady:()=>false});
  manager.store.mutate(d=>d.profiles.push({id:"p",name:"fixture",path:"unused",marker:"m"}));
  const proof={principal:owner};
  const args={mode:"once",claimId:"claim",revision:1,password:"synthetic-http-only"};
  const call=vi.spyOn(manager,"privateCall").mockImplementation(async(_id,op)=>op==="validateForm"?{valid:true} as never:{outcome:"completed"} as never);
  // A transient once-fill never persists, so it stays available without at-rest encryption.
  expect((await login.resolve("r",proof,args)).state).toBe("completed");
  expect(call.mock.calls.filter(x=>x[1]==="fillLogin")).toHaveLength(1);
  const account={profileId:"p",origin:"https://fixture.example",label:"fixture",username:"fixture-user",password:"fixture-only"};
  expect(()=>login.createAccount(proof,{...account})).toThrow(/protection|Encryption/i);
  const device={kind:"device",id:"phone",label:"phone"} as Principal;
  Object.assign(manager.ctx.host.credentials,{assertReady:()=>true});
  const created=login.createAccount(proof,{...account});
  expect(()=>login.createAccount({principal:device},{...account})).toThrow();
  expect(created.id).toBeTruthy();expect(stored).toHaveLength(1);
  expect(JSON.stringify(login.listAccounts(proof))).not.toContain("fixture-only");
 });
 it("credential permission revoked during form validation prevents credential effect",async()=>{
  const {manager,login}=fixture();Object.assign(manager.ctx.host.credentials,{assertReady:()=>true});
  Object.assign(manager.ctx.host,{isAuthPrincipalActive:()=>allowed});
  let allowed=true,unblock!:()=>void,started!:()=>void;const entered=new Promise<void>(r=>started=r),gate=new Promise<void>(r=>unblock=r);
  let fills=0;vi.spyOn(manager,"privateCall").mockImplementation(async(_id,op)=>{if(op==="validateForm"){started();await gate;return {valid:true} as never}fills++;return {outcome:"completed"} as never});
  const running=login.resolve("r",{principal:owner},{mode:"once",claimId:"claim",revision:1,password:"synthetic-only"});
  await entered;allowed=false;unblock();await expect(running).rejects.toThrow();expect(fills).toBe(0);
 });
 it("denies metadata and host ports even with owner preview",async()=>{
  const ports=new Set([18789]);
  for(const u of ["http://[fd00:0ec2:0:0:0:0:0:0254]","http://169.254.169.254","http://100.100.100.200","http://127.0.0.1:18789"]){
   await expect(createOriginGrant(u,{all:true},Date.now()+60000,ports)).rejects.toThrow();
  }
  await expect(authorizeOrigin("https://example.test:18789",scope,[],ports,async()=>["1.1.1.1"])).rejects.toThrow();
 });
 it("rechecks grant after DNS instead of retaining revoked snapshot",async()=>{
  const origin="http://example.test";let current:OriginGrant[]=[{id:"g",revision:1,origin,scope:{all:true},addresses:["127.0.0.1"],expiresAt:Date.now()+60000}];
  await expect(authorizeOrigin(origin,scope,()=>current,new Set(),async()=>{current=[];return ["127.0.0.1"]})).rejects.toThrow();
 });
 it("real local tunnel closes upon expiration",async()=>{
  const server=createServer(s=>s.pipe(s));await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
  const addr=server.address();if(!addr||typeof addr==="string")throw Error("listener");
  const origin="https://127.0.0.1:"+addr.port;
  const grants:OriginGrant[]=[{id:"g",revision:1,origin,scope:{all:true},addresses:["127.0.0.1"],expiresAt:Date.now()+700}];
  const proxy=await createProxy(scope,()=>grants,new Set());
  const sock=connect(Number(new URL(proxy.server).port),"127.0.0.1");
  try{
   await new Promise<void>((resolve,reject)=>{sock.once("connect",resolve);sock.once("error",reject)});
   const closed=new Promise<void>(resolve=>sock.once("close",()=>resolve()));
   const response=new Promise<string>(r=>sock.once("data",b=>r(b.toString())));
   sock.write("CONNECT 127.0.0.1:"+addr.port+" HTTP/1.1\r\nHost: 127.0.0.1:"+addr.port+"\r\nProxy-Authorization: Basic "+Buffer.from(proxy.username+":"+proxy.password).toString("base64")+"\r\n\r\n");
   expect(await response).toContain("200");
   await Promise.race([closed,new Promise((_,reject)=>setTimeout(()=>reject(Error("expired tunnel remained open")),2500))]);
  }finally{sock.destroy();proxy.close();await new Promise<void>(r=>server.close(()=>r()))}
 },5000);
});
