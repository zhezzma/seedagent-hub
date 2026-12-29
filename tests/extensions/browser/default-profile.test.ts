import {afterEach,beforeEach,describe,expect,it,vi} from "vitest";
import {encodeSessionId} from "@seedagent/sdk";
import {chmodSync,existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,statSync,writeFileSync} from "node:fs";
import {homedir,tmpdir} from "node:os";
import {randomUUID} from "node:crypto";
import {spawnSync} from "node:child_process";
import {isAbsolute,join,relative,sep} from "node:path";
import type {ExtensionContext} from "@seedagent/sdk";
import {activate} from "../../../src/extensions/browser/index.js";
import {BrowserManager} from "../../../src/extensions/browser/manager.js";
import {browserDisplayEnv} from "../../../src/extensions/browser/driver.js";
import {BrowserLogin} from "../../../src/extensions/browser/login.js";
import {createBrowserRoutes} from "../../../src/extensions/browser/browser-routes.js";
import {CHROMIUM_REVISION,PLAYWRIGHT,runtimePath,packagePath} from "../../../src/extensions/browser/installer.js";
import {profileWorker,verifyProfile} from "../../../src/extensions/browser/profiles.js";
import {createBrowserTool} from "../../../src/extensions/browser/tool.js";
import {taskHeadless,type Settings,type Task} from "../../../src/extensions/browser/types.js";

const mocked=vi.hoisted(()=>({install:vi.fn(),cleanupOrphan:vi.fn(),profileAvailable:vi.fn()}));
vi.mock("../../../src/extensions/browser/driver.js",async original=>({...await original<typeof import("../../../src/extensions/browser/driver.js")>(),cleanupOrphan:mocked.cleanupOrphan,profileAvailable:mocked.profileAvailable}));
// No network download. The real status reader checks actual local vendor
// metadata, and actual install completion/owner routes/profile store are used.
vi.mock("../../../src/extensions/browser/installer.js",async original=>({
 ...await original<typeof import("../../../src/extensions/browser/installer.js")>(),install:mocked.install,
}));
const ownerHeaders={Authorization:"Bearer synthetic-owner"};
const roots:string[]=[];
const managers:BrowserManager[]=[];
function vendor(ctx:ExtensionContext){
 const root=runtimePath(ctx),pkg=packagePath(root);
 mkdirSync(pkg,{recursive:true});mkdirSync(join(root,"browsers"),{recursive:true});
 writeFileSync(join(pkg,"package.json"),JSON.stringify({version:PLAYWRIGHT}));
 writeFileSync(join(root,"manifest.json"),JSON.stringify({version:PLAYWRIGHT,revision:CHROMIUM_REVISION,platform:process.platform,arch:process.arch}));
}
const linuxRoot=process.platform==="linux"&&process.getuid?.()===0;
function canRunWorker(){
 return spawnSync(process.execPath,["-e","if(require('node:os').userInfo().gid!==process.getgid())process.exit(1)"],{uid:65534,gid:65534,cwd:"/",env:{},timeout:3000}).status===0;
}
function fixture(asRoot=false){
 // Ordinary profile tests do not depend on the UID of the test runner.
 if(linuxRoot&&!asRoot)vi.spyOn(process,"getuid").mockReturnValue(1000);
 const root=mkdtempSync(join(tmpdir(),"seed-browser-default-test-"));roots.push(root);
 const dataDir=join(root,"data");mkdirSync(dataDir);
 const ctx={paths:{rootDir:root,dataDir,vendorDir:()=>join(root,"vendor"),agentWorkspaceDir:()=>join(root,"workspace")},
  config:{host:()=>({serverPort:18789})},agents:{list:()=>[],isExtensionDisabled:()=>false},
  events:{emit:vi.fn(),broadcast:vi.fn()},host:{
   authPrincipal:(request:Request)=>request.headers.get("Authorization")==="Bearer synthetic-owner"?{kind:"owner",id:"owner",label:"Owner"}:undefined,
   isAuthPrincipalActive:()=>true,isShuttingDown:()=>false,
   credentials:{assertReady:()=>false},
   runMaintenanceWork:async(f:()=>unknown)=>f(),onAuthPrincipalRevoked:()=>()=>{},
  }} as unknown as ExtensionContext;
 const manager=new BrowserManager(ctx);managers.push(manager);
 const routes=createBrowserRoutes(ctx,manager,new BrowserLogin(ctx,manager));
 const request=(path:string,method="GET",headers:Record<string,string>=ownerHeaders,data?:object)=>routes.request(path,{method,headers,body:data&&JSON.stringify(data)});
 const rawRequest=(path:string,method:string,body:string)=>routes.request(path,{method,headers:ownerHeaders,body});
 const profiles=async()=>{const res=await request("/profiles");expect(res.status).toBe(200);return (await res.json()).payload};
 return {root,ctx,manager,request,rawRequest,profiles};
}
beforeEach(()=>{mocked.cleanupOrphan.mockResolvedValue(false);mocked.profileAvailable.mockResolvedValue(true);mocked.install.mockImplementation(async(ctx:ExtensionContext)=>{
 vendor(ctx);return {version:PLAYWRIGHT};
})});
afterEach(async()=>{
 vi.restoreAllMocks();
 mocked.install.mockReset();mocked.cleanupOrphan.mockReset();mocked.profileAvailable.mockReset();
 for(const m of managers.splice(0))await m.dispose();
 for(const p of roots.splice(0))rmSync(p,{recursive:true,force:true});
});
describe("browser default profile provisioning",()=>{
 it("preserves headless by default and saves an explicit manual display mode",async()=>{
  const {manager,request}=fixture();
  expect(manager.settings().headless).toBeUndefined();
  expect((await request("/settings","PUT",ownerHeaders,{headless:"auto"})).status).toBe(200);expect(manager.settings().headless).toBeUndefined();
  expect((await request("/settings","PUT",ownerHeaders,{headless:"headed"})).status).toBe(200);expect(manager.settings().headless).toBe(false);
  expect((await request("/settings","PUT",ownerHeaders,{headless:"headless"})).status).toBe(200);expect(manager.settings().headless).toBe(true);
  expect((await request("/settings","PUT",ownerHeaders,{headless:false})).status).toBe(200);
  expect(manager.settings().headless).toBe(false);
  expect((await request("/settings","PUT",ownerHeaders,{headless:"false"})).status).toBe(400);
  expect(manager.settings().headless).toBe(false);
  vi.spyOn(manager,"busy").mockReturnValue(true);
  expect((await request("/settings","PUT",ownerHeaders,{headless:true})).status).toBe(409);
  expect(manager.settings().headless).toBe(false);
  vi.restoreAllMocks();
 });
 it("requires an existing Linux graphical display for a visible browser",()=>{
  expect(browserDisplayEnv(true,"linux",{})).toEqual({});
  expect(browserDisplayEnv(false,"win32",{})).toEqual({});
  expect(browserDisplayEnv(false,"darwin",{})).toEqual({});
  expect(()=>browserDisplayEnv(false,"linux",{})).toThrow("requires a graphical display");
  expect(()=>browserDisplayEnv(false,"linux",{PATH:"/usr/bin"})).toThrow(expect.objectContaining({code:"browser_display_required"}));
  expect(browserDisplayEnv(false,"linux",{DISPLAY:":0",XAUTHORITY:"/test/authority",SECRET:"not forwarded"})).toEqual({DISPLAY:":0",XAUTHORITY:"/test/authority"});
 });
 it.each([
  // [setting, is AI task, headed, expected headless]
  [undefined,false,undefined,true],   // auto: manual defaults headless
  [undefined,true,undefined,true],    // auto: AI defaults headless
  [undefined,true,false,true],        // auto: AI headed:false stays headless
  [undefined,true,true,false],        // auto: AI may pick headed
  [true,true,true,true],              // forced headless ignores headed
  [false,true,undefined,false],       // forced headed
  [false,false,undefined,false],
 ])("resolves display mode (setting=%s, ai=%s, headed=%s)",(headless,ai,headed,expected)=>{
  expect(taskHeadless({headless},{sessionId:ai?"session":"",headed})).toBe(expected);
 });
 it("does not mix headed and headless tasks on one profile",async()=>{
  const {manager}=fixture(),p=manager.newProfile("Default");
  const running:Task={id:"running",taskId:"running",agentId:"",sessionId:"",profileId:p.id,profilePath:p.path,branchId:0,generation:"fixture",revision:1,state:"running",control:"human",tabs:[],viewport:{width:1280,height:800,epoch:0},rssMb:null,lastActivity:0,createdAt:0,headless:false};
  manager.store.mutate(d=>{d.tasks.push(running)});
  vi.spyOn(manager,"scopeCurrent").mockResolvedValue(true);
  try{
   const sid=encodeSessionId("agent",1 as never);
   // Same mode is admitted past the profile check (fails later only because no driver is installed);
   // the opposite mode is rejected before any launch.
   await expect(manager.open({agentId:"agent",sessionId:sid,profileId:p.id,branchId:0,headed:true})).rejects.not.toMatchObject({message:"Stop the existing browser before switching this profile between headed and headless"});
   await expect(manager.open({agentId:"agent",sessionId:sid,profileId:p.id,branchId:0})).rejects.toMatchObject({message:"Stop the existing browser before switching this profile between headed and headless",status:409});
  }finally{manager.store.mutate(d=>{d.tasks=[]})}
 });
 it("defaults to four browser tasks without overwriting an existing saved limit",()=>{
  const {manager}=fixture();expect(manager.settings().maxTasks).toBe(4);
  manager.store.mutate(d=>{d.settings.maxTasks=2});
  expect(manager.settings().maxTasks).toBe(2);
 });
 it("keeps owner-only batch controls unavailable to a registered device",async()=>{
  const {ctx,request}=fixture();
  ctx.host.authPrincipal=()=>({kind:"device",id:"registered-device",label:"Device"});
  expect((await request("/tasks/stop-all","POST")).status).toBe(403);
 });
 it("reports unconfirmed batch cleanup and uses one snapshot per list",async()=>{
  const {manager,request}=fixture(),p=manager.newProfile("Default");
  const task:Task={id:"unconfirmed",taskId:"unconfirmed",agentId:"",sessionId:"",profileId:p.id,profilePath:p.path,branchId:0,generation:"fixture",revision:1,state:"running",control:"human",tabs:[],viewport:{width:1280,height:800,epoch:0},rssMb:null,lastActivity:0,createdAt:0,launchKey:"fixture"};
  manager.store.mutate(d=>d.tasks.push(task));
  const read=vi.spyOn(manager.store,"read");
  expect((await request("/tasks")).status).toBe(200);expect(read).toHaveBeenCalledTimes(1);read.mockClear();
  expect((await request("/profiles")).status).toBe(200);expect(read).toHaveBeenCalledTimes(1);read.mockRestore();
  expect((await request("/tasks/stop-all","POST")).status).toBe(409);
  expect(manager.task(task.id)).toMatchObject({state:"lost",cleanupUncertain:true});
  await expect(manager.dispose()).rejects.toMatchObject({message:"Some browser cleanup has not been confirmed",status:409});
  expect(manager.task(task.id)).toMatchObject({state:"lost",cleanupUncertain:true});
  expect(manager.busy()).toBe(true);
  manager.touch(task.id,t=>{t.cleanupUncertain=false});
  expect((await request("/tasks/stop-all","POST")).status).toBe(200);
  await expect(manager.dispose()).resolves.toBeUndefined();
 });
 it("rejects unsupported stored control values without rewriting state",()=>{
  const {manager}=fixture();manager.newProfile("Default");
  const original=readFileSync(manager.store.path,"utf8");
  const data=JSON.parse(original);data.tasks=[{control:"unsupported"}];
  const invalid=JSON.stringify(data);writeFileSync(manager.store.path,invalid);
  try{
   expect(()=>manager.store.read()).toThrow("Browser state unavailable; not overwritten");
   expect(readFileSync(manager.store.path,"utf8")).toBe(invalid);
  }finally{writeFileSync(manager.store.path,original)}
 });
 it("activates on a plain host context without protection contracts",()=>{
  const {ctx}=fixture();
  ctx.onDispose=vi.fn();
  expect(activate(ctx).server?.mountRoutes).toBeTypeOf("function");
 });
 it("keeps install, update, host startup and reads independent from profile initialization",async()=>{
  const {ctx,manager,request,profiles}=fixture();
  expect((await profiles()).profiles).toEqual([]);
  expect(existsSync(manager.store.path)).toBe(false);
  expect((await request("/vendor/install","POST",{})).status).toBe(403);
  expect(mocked.install).not.toHaveBeenCalled();
  expect((await request("/vendor/install","POST")).status).toBe(200);
  await manager.start();
  expect((await request("/vendor/install","POST")).status).toBe(200);
  expect(mocked.install).toHaveBeenCalledTimes(2);
  expect((await profiles()).profiles).toEqual([]);
  expect(existsSync(manager.store.path)).toBe(false);
  expect(existsSync(join(ctx.paths.dataDir,"profiles"))).toBe(false);
 });
 it("requires the owner and installed driver; duplicate clicks return one stable identity",async()=>{
  const {ctx,manager,request,profiles}=fixture();
  const init="/profiles/initialize";
  expect((await request(init,"POST",{})).status).toBe(403);
  expect(await (await request(init,"POST")).json()).toMatchObject({errorCode:"browser_driver_required"});
  expect(existsSync(manager.store.path)).toBe(false);
  vendor(ctx);
  const [a,b]=await Promise.all([request(init,"POST"),request(init,"POST")]);
  expect([a.status,b.status]).toEqual([200,200]);
  const initial=manager.store.read().profiles;
  expect(initial).toHaveLength(1);expect(initial[0]!.name).toBe("默认");
  for(const response of [a,b])expect((await response.json()).payload.profile).toEqual({id:initial[0]!.id,name:"默认",path:initial[0]!.path});
  expect(verifyProfile(initial[0]!)).toBe(initial[0]!.path);
  const marker=readFileSync(join(initial[0]!.path,".seed-browser-profile.json"),"utf8");
  expect((await profiles()).defaultProfileId).toBe(initial[0]!.id);
  expect((await request("/vendor/install","POST")).status).toBe(200);
  expect(manager.store.read().profiles).toEqual(initial);
  expect(readFileSync(join(initial[0]!.path,".seed-browser-profile.json"),"utf8")).toBe(marker);
  expect(mocked.install).toHaveBeenCalledOnce();
 });
 it.runIf(linuxRoot)("requires the configured Linux worker and does not change a private directory",async t=>{
  const {ctx,request,manager}=fixture(true);vendor(ctx);
  expect((await (await request("/status")).json()).payload.capabilities.workerRequired).toBe(true);
  const init=async()=>await (await request("/profiles/initialize","POST")).json();
  expect(await init()).toMatchObject({errorCode:"browser_worker_required"});
  if(!canRunWorker())t.skip("Requires accessible Node and a non-root test account");
  const dir=mkdtempSync(join(tmpdir(),"seed-browser-worker-test-"));roots.push(dir);
  const settings={profileDir:dir,workerUid:65534,workerGid:65534};
  expect((await request("/settings","PUT",ownerHeaders,settings)).status).toBe(200);
  // The runtime is under the private fixture root; no implicit permission changes.
  expect(await init()).toMatchObject({errorCode:"browser_runtime_unreachable"});
  expect(manager.store.read().profiles).toEqual([]);expect(readdirSync(dir)).toEqual([]);
  expect(statSync(dir).uid).toBe(0);expect(statSync(dir).mode&0o777).toBe(0o700);
 });
 it.runIf(linuxRoot)("creates both profile and downloads as a real unprivileged account in a dedicated directory",async t=>{
  if(!canRunWorker())t.skip("Requires accessible Node and a non-root test account");
  const {ctx,root,manager,request}=fixture(true);vendor(ctx);
  chmodSync(ctx.paths.dataDir,0o700);chmodSync(root,0o711);
  const dir=join(tmpdir(),"seed-browser-worker-write-"+randomUUID());roots.push(dir);
  const settings={profileDir:dir,workerUid:65534,workerGid:65534};
  expect((await request("/settings","PUT",ownerHeaders,settings)).status).toBe(200);
  expect((await request("/profiles/initialize","POST")).status).toBe(200);
  const path=verifyProfile(manager.store.read().profiles[0]!);
  for(const folder of [path,join(path,".seed-downloads")]){
   const st=statSync(folder);expect(st.uid).toBe(settings.workerUid);expect(st.gid).toBe(settings.workerGid);expect(st.mode&0o777).toBe(0o700);
  }
  expect(statSync(dir).uid).toBe(settings.workerUid);
 });
 it.runIf(linuxRoot)("rejects partial worker config without overwriting it",async()=>{
  const {ctx,manager,request}=fixture(true);vendor(ctx);
  manager.store.mutate(d=>{d.settings.workerUid=1000});
  const res=await request("/profiles/initialize","POST",ownerHeaders,{createWorker:true});
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({errorCode:"browser_worker_required"});
  expect(manager.settings().workerUid).toBe(1000);
  expect(manager.settings().workerGid).toBeUndefined();
  expect(manager.store.read().profiles).toEqual([]);
 });
 it.runIf(linuxRoot)("rejects invalid JSON body with 400",async()=>{
  const {ctx,rawRequest}=fixture(true);vendor(ctx);
  const res=await rawRequest("/profiles/initialize","POST","{not-json");
  expect(res.status).toBe(400);
 });
 it.runIf(linuxRoot)("profileWorker validates uid/gid",()=>{
  for(const bad of [{workerUid:0,workerGid:0},{workerUid:-1,workerGid:1},{workerUid:1.5,workerGid:1},{workerUid:2**31,workerGid:1},{workerUid:1,workerGid:0}])
   expect(()=>profileWorker(bad as Settings)).toMatchObject({code:"browser_worker_required"});
  expect(profileWorker({workerUid:1000,workerGid:1000} as Settings)).toEqual({uid:1000,gid:1000});
 });
 it("preserves existing valid profiles, preferring the existing name 默认 without migrating or creating another",async()=>{
  const {ctx,manager,profiles,request}=fixture();vendor(ctx);
  const first=manager.newProfile("Existing custom");
  expect((await profiles()).defaultProfileId).toBe(first.id);
  const preferred=manager.newProfile("默认");
  const initial=manager.store.read().profiles;
  await manager.start();expect((await profiles()).defaultProfileId).toBe(preferred.id);
  expect((await (await request("/profiles/initialize","POST")).json()).payload.profile.id).toBe(preferred.id);
  expect((await request("/vendor/install","POST")).status).toBe(200);
  expect(manager.store.read().profiles).toEqual(initial);
 });
 it("does not create a profile when installation fails",async()=>{
  const {manager,request,profiles}=fixture();mocked.install.mockRejectedValueOnce(new Error("Synthetic install failed"));
  expect((await request("/vendor/install","POST")).status).toBe(500);
  expect((await profiles()).profiles).toEqual([]);
  expect(existsSync(manager.store.path)).toBe(false);
 });
 it("does not overwrite corrupted saved profile marker or blindly create an alternative",async()=>{
  const {ctx,manager,request,profiles}=fixture();vendor(ctx);
  const original=manager.newProfile("Existing custom"),marker=join(original.path,".seed-browser-profile.json");
  writeFileSync(marker,"synthetic-corruption");
  await manager.start();
  expect((await profiles()).profileError).toContain("unavailable");
  expect((await request("/vendor/install","POST")).status).toBe(200);
  expect(await (await request("/profiles/initialize","POST")).json()).toMatchObject({errorCode:"browser_profile_unavailable"});
  expect(manager.store.read().profiles).toEqual([original]);
  expect(readFileSync(marker,"utf8")).toBe("synthetic-corruption");
 });
 it("reports an unsafe configured directory without silently creating a fallback",async()=>{
  const {ctx,manager,request,profiles}=fixture();vendor(ctx);
  manager.store.mutate(d=>{d.settings.profileDir="relative-unsafe"});
  expect(await (await request("/profiles/initialize","POST")).json()).toMatchObject({errorCode:"browser_profile_invalid_path"});
  expect(manager.store.read().profiles).toHaveLength(0);
  expect((await profiles()).profileError).toBeUndefined();
  expect(existsSync(join(ctx.paths.dataDir,"profiles"))).toBe(false);
 });
 it("uses the configured dedicated profile directory and leaves unrelated contents unchanged",async()=>{
  const {ctx,manager,request}=fixture();vendor(ctx);
  // On Windows, the default temp directory sits in the protected daily home.
  // Use an isolated sibling under the checkout only if that is outside home.
  const rel=relative(homedir(),tmpdir()),tempOutside=isAbsolute(rel)||rel===".."||rel.startsWith(".."+sep);
  const base=tempOutside?tmpdir():process.cwd();
  const configured=mkdtempSync(join(base,"seed-browser-configured-fixture-"));roots.push(configured);
  const sentinel=join(configured,"existing.txt");writeFileSync(sentinel,"keep");
  manager.store.mutate(d=>{d.settings.profileDir=configured});
  const res=await request("/profiles/initialize","POST");
  expect(res.status).toBe(200);
  const p=manager.store.read().profiles[0]!;
  expect(p.path).toBe(join(configured,readdirSync(configured).find(x=>x!=="existing.txt")!));
  expect(verifyProfile(p)).toBe(p.path);
  expect(readFileSync(sentinel,"utf8")).toBe("keep");
 });
 it("discovers only verified safe profile identity, uses default on omitted model profileId and preserves authorization",async()=>{
  const {ctx,manager}=fixture();vendor(ctx);
  const first=manager.newProfile("Custom"),preferred=manager.newProfile("默认"),damaged=manager.newProfile("Broken");
  writeFileSync(join(damaged.path,".seed-browser-profile.json"),"corrupted");
  Object.assign(ctx,{sessions:{readAgentId:async()=>"fixture",resolveSessionScopeId:async()=>1,readMeta:async()=>({activeConversationId:1})}});
  const tool=createBrowserTool(ctx,manager,new BrowserLogin(ctx,manager));
  const appendEntry=vi.fn(async()=>{}),api={conversationId:1,callId:"fixture-call",
   commit:async(fn:(tx:unknown)=>unknown)=>fn({appendEntry})} as never;
  const context={} as never;
  const denied=await tool.execute({action:"list"},api,context);
  expect(denied).toMatchObject({isError:true});
  manager.store.mutate(d=>{d.settings.modelEnabled=true});
  const list=await tool.execute({action:"list"},api,context);
  const value=JSON.parse((list as {output:{text:string}[]}).output[0]!.text);
  expect(value.profiles).toEqual([{id:preferred.id,name:preferred.name},{id:first.id,name:first.name}]);
  expect(value.defaultProfileId).toBe(preferred.id);
  expect(value.modelCredentials).toBe(false);
  manager.store.mutate(d=>{d.settings.modelCredentials=true});
  const enabled=await tool.execute({action:"list"},api,context) as {output:{text:string}[]};
  expect(JSON.parse(enabled.output[0]!.text).modelCredentials).toBe(true);
  expect(JSON.stringify(value)).not.toContain(first.path);
  expect(JSON.stringify(value)).not.toContain(first.marker);
  const started={id:"fixture-task",state:"running",control:"agent",tabs:[]} as unknown as Task;
  const open=vi.spyOn(manager,"open").mockResolvedValue(started);
  const invalid=await tool.execute({action:"open",profileId:damaged.id},api,context);
  expect(invalid).toMatchObject({isError:true});expect(open).not.toHaveBeenCalled();
  const result=await tool.execute({action:"open"},api,context);
  expect(open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({profileId:preferred.id,agentId:"fixture",branchId:1}),undefined,"tool:fixture-call");
  expect(appendEntry).toHaveBeenCalledWith(1,{kind:"browser:task",data:{taskId:started.id}});
  expect(JSON.parse((result as {output:{text:string}[]}).output[0]!.text)).toMatchObject({taskId:started.id,state:"running"});
 });

 it("opens multiple tasks on one shared profile and keeps the browser until the last stops",async()=>{
  const {ctx,manager}=fixture();
  const profile=manager.newProfile("共享");
  let launches=0,newTasks=0,closed=0;
  const fake={health:()=>true,pid:1234,startTime:1,rssMb:async()=>12,close:async()=>{closed++},call:async(op:string,args:Record<string,unknown>)=>{
   if(op==="closeTask")return {closed:true,remaining:1};
   if(op==="newTask")newTasks++;
   if(op==="start"||op==="newTask"||op==="state")return {tabs:[{id:"tab-"+args.taskId,url:"https://example.com/",title:"",epoch:1}],tabId:"tab-"+args.taskId,viewport:{width:1280,height:800,epoch:1}};
   return {};
  }};
  const shared=new BrowserManager(ctx,async()=>{launches++;return fake as never},async()=>true,async()=>true);managers.push(shared);
  vi.spyOn(shared,"scopeCurrent").mockResolvedValue(true);
  const a=await shared.open({agentId:"",sessionId:"",profileId:profile.id,branchId:0},undefined,"r1");
  const b=await shared.open({agentId:"",sessionId:"",profileId:profile.id,branchId:0},undefined,"r2");
  expect(launches).toBe(1);expect(newTasks).toBe(1);
  expect(a.state).toBe("running");expect(b.state).toBe("running");
  await shared.stop(a.id);expect(closed).toBe(0);
  expect(shared.task(b.id).state).toBe("running");
  await shared.stop(b.id);expect(closed).toBe(1);
 });
 it.each([undefined,"https://93.184.216.34/"])("reserves only one task and protects only navigated opens when identical model opens overlap (%s)",async url=>{
  const {ctx,manager}=fixture(),profile=manager.newProfile("Shared");
  const call=vi.fn(async(operation:string)=>({tabs:[],viewport:{width:1280,height:800,epoch:1},...(operation==="closeTask"?{closed:true}:{})}));
  const fake={health:()=>true,pid:1234,startTime:1,rssMb:async()=>12,close:async()=>{},call};
  const shared=new BrowserManager(ctx,async()=>fake as never,async()=>true,async()=>true);managers.push(shared);
  vi.spyOn(shared,"scopeCurrent").mockResolvedValue(true);
  await shared.open({agentId:"",sessionId:"",profileId:profile.id,branchId:0});
  const scope={agentId:"agent",sessionId:"agent-1",profileId:profile.id,branchId:1};
  const [a,b]=await Promise.all([shared.open(scope,url,"same-request"),shared.open(scope,url,"same-request")]);
  expect(a.id).toBe(b.id);
  expect(call.mock.calls.filter(args=>args[0]==="newTask")).toHaveLength(1);
  expect(shared.tasks().filter(t=>t.sessionId===scope.sessionId)).toHaveLength(1);
  // Stop the synthetic shared worker through its actual owner before teardown.
  expect(await shared.stopAll()).toBe(true);
 });
 it("revalidates a deleted profile before marking and reserving after model admission yields",async()=>{
  const {ctx,manager}=fixture();manager.newProfile("默认");
  const profile=manager.newProfile("Work");
  const entered=Promise.withResolvers<void>(),allow=Promise.withResolvers<boolean>();
  const shared=new BrowserManager(ctx,async()=>{throw new Error("must not launch")},async()=>true,async()=>true);managers.push(shared);
  vi.spyOn(shared,"scopeCurrent").mockImplementation(async()=>{entered.resolve();return await allow.promise;});
  const pending=shared.open({agentId:"agent",sessionId:"agent-1",profileId:profile.id,branchId:0},undefined,"deleted-during-admission");
  await entered.promise;
  expect((await manager.deleteProfile(profile.id)).id).toBe(profile.id);
  allow.resolve(true);
  await expect(pending).rejects.toMatchObject({message:"Profile not found",status:404});
  expect(shared.tasks()).toEqual([]);
 });
 it("dismisses only confirmed terminal management records while preserving history/profile/idempotent receipt",async()=>{
  const {manager,request}=fixture(),p=manager.newProfile("Default");
  const make=(id:string,state:Task["state"],cleanupUncertain?:boolean):Task=>({
   id,taskId:id,agentId:"",sessionId:"",profileId:p.id,profilePath:p.path,branchId:0,
   generation:"fixture-generation",revision:1,state,control:"human",tabs:[],viewport:{width:1280,height:800,epoch:0},
   rssMb:null,lastActivity:Date.now(),createdAt:Date.now(),launchKey:"fixture-only",cleanupUncertain,
   requestId:"receipt-"+id,requestHash:"fixture-hash"
  });
  const lost=make("lost","lost",false),stopped=make("stopped","stopped",false),uncertain=make("uncertain","lost",true),unknown=make("unknown","lost"),active=make("active","running");
  manager.store.mutate(d=>d.tasks.push(lost,stopped,uncertain,unknown,active));
  expect((await request("/tasks/lost/dismiss","POST",{})).status).toBe(403);
  for(const id of ["uncertain","unknown","active"])expect((await request("/tasks/"+id+"/dismiss","POST")).status).toBe(409);
  expect((await request("/tasks/lost/dismiss","POST")).status).toBe(200);
  expect((await request("/tasks/stopped/dismiss","POST")).status).toBe(200);
  const saved=manager.task("lost");
  expect(saved).toMatchObject({dismissed:true,requestId:lost.requestId,requestHash:lost.requestHash,profileId:p.id});
  expect((await request("/tasks/lost/dismiss","POST")).status).toBe(200);
  expect(manager.task("lost").revision).toBe(saved.revision);
  const rows=(await (await request("/tasks")).json()).payload.tasks;
  expect(rows.find((t:Task)=>t.id==="lost")).toMatchObject({dismissed:true,state:"lost"});
  expect(rows.find((t:Task)=>t.id==="uncertain")).not.toHaveProperty("dismissed");
  expect(manager.store.read().profiles).toEqual([p]);
  expect(verifyProfile(p)).toBe(p.path);
  // Only the existing orphan verifier decides whether retry succeeds.
  expect((await request("/tasks/uncertain/retry-cleanup","POST",{})).status).toBe(403);
  expect(mocked.cleanupOrphan).not.toHaveBeenCalled();
  // A live sibling shares this profile; process-level cleanup must not run.
  expect((await request("/tasks/uncertain/retry-cleanup","POST")).status).toBe(409);
  expect(mocked.cleanupOrphan).not.toHaveBeenCalled();
  expect((await request("/tasks/active/retry-cleanup","POST")).status).toBe(409);
  manager.touch("active",t=>{t.state="stopped";t.cleanupUncertain=false});
  expect((await request("/tasks/uncertain/retry-cleanup","POST")).status).toBe(409);
  expect(manager.task("uncertain").cleanupUncertain).toBe(true);
  mocked.cleanupOrphan.mockResolvedValueOnce(true);
  expect((await request("/tasks/uncertain/retry-cleanup","POST")).status).toBe(200);
  expect(manager.task("uncertain").cleanupUncertain).toBe(false);
  expect((await request("/tasks/uncertain/dismiss","POST")).status).toBe(200);
  mocked.cleanupOrphan.mockResolvedValueOnce(true);
  expect((await request("/tasks/unknown/retry-cleanup","POST")).status).toBe(200);
 });
 it("deletes non-default profiles safely, refuses default/active/in-use, and only deletes verified marker directories",async()=>{
  const {ctx,manager,request}=fixture();vendor(ctx);
  const def=manager.newProfile("默认"),extra=manager.newProfile("Work"),unmarked=manager.newProfile("Unmarked");
  // Default profile cannot be deleted; non-owner rejected
  expect((await request("/profiles/"+def.id,"DELETE",{})).status).toBe(403);
  expect((await request("/profiles/"+def.id,"DELETE")).status).toBe(409);
  expect(existsSync(def.path)).toBe(true);
  // Active or cleanupUncertain task referencing extra refuses delete
  const activeTask:Task={id:"active-extra",taskId:"active-extra",agentId:"",sessionId:"",profileId:extra.id,profilePath:extra.path,branchId:0,generation:"g",revision:1,state:"running",control:"human",tabs:[],viewport:{width:1280,height:800,epoch:0},rssMb:null,lastActivity:Date.now(),createdAt:Date.now(),launchKey:"k"};
  manager.store.mutate(d=>d.tasks.push(activeTask));
  expect((await request("/profiles/"+extra.id,"DELETE")).status).toBe(409);
  manager.store.mutate(d=>{d.tasks[0]!.state="lost";d.tasks[0]!.cleanupUncertain=true});
  expect((await request("/profiles/"+extra.id,"DELETE")).status).toBe(409);
  // Occupied profile (profileAvailable=false) refuses delete
  manager.store.mutate(d=>{d.tasks[0]!.state="stopped";d.tasks[0]!.cleanupUncertain=false});
  mocked.profileAvailable.mockResolvedValueOnce(false);
  expect((await request("/profiles/"+extra.id,"DELETE")).status).toBe(409);
  expect(existsSync(extra.path)).toBe(true);
  // Normal delete removes profile from store and deletes verified marker directory, keeping historical terminal task
  const res=await request("/profiles/"+extra.id,"DELETE");
  expect(res.status).toBe(200);
  expect((await res.json()).payload).toEqual({id:extra.id,directoryRemoved:true});
  expect(existsSync(extra.path)).toBe(false);
  expect(manager.store.read().profiles.map(p=>p.id)).toEqual([def.id,unmarked.id]);
  expect(manager.task("active-extra").state).toBe("stopped");
  // Opening deleted profileId returns 404
  await expect(manager.open({agentId:"",sessionId:"",profileId:extra.id,branchId:0},undefined,"open-deleted")).rejects.toMatchObject({message:"Profile not found",status:404});
  // Directory without valid marker is NOT deleted on disk
  rmSync(join(unmarked.path,".seed-browser-profile.json"));
  const keepFile=join(unmarked.path,"user-keep.txt");writeFileSync(keepFile,"keep");
  const res2=await request("/profiles/"+unmarked.id,"DELETE");
  expect(res2.status).toBe(409);
  expect(existsSync(keepFile)).toBe(true);
  expect(manager.store.read().profiles.map(p=>p.id)).toEqual([def.id,unmarked.id]);
  writeFileSync(join(unmarked.path,".seed-browser-profile.json"),JSON.stringify({id:unmarked.id,marker:unmarked.marker}));
  expect((await request("/profiles/"+unmarked.id,"DELETE")).status).toBe(200);
  expect(existsSync(unmarked.path)).toBe(false);
  expect(manager.store.read().profiles.map(p=>p.id)).toEqual([def.id]);
 });

});
