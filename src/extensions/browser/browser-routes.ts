import {Hono,type Context} from "hono";
import {bodyLimit} from "hono/body-limit";
import {randomUUID} from "node:crypto";
import {join,resolve,sep} from "node:path";
import {rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {reply,fail,type ExtensionContext} from "@seedagent/sdk";
import {createVendorInstallController,createVendorInstallRoutes,formatNpmVendorStatusText} from "../../shared/vendor-status-routes.js";
import {isRecord} from "../../shared/record.js";
import {BrowserManager} from "./manager.js";
import {BrowserLogin} from "./login.js";
import {mountBrowserSensitiveForms} from "./sensitive-forms.js";
import {BrowserError,finished,terminal,type Principal,type Task,type GrantScope,type Permission,type Scope} from "./types.js";
import {validatedSettings,type BrowserData} from "./store.js";
import {install,latestVersion,status} from "./installer.js";
import {createOriginGrant,createProxy} from "./network.js";
import {createProfile,profileWorker,workerRequired} from "./profiles.js";
import {launchDriver} from "./driver.js";
type Auth={principal:Principal};
function str(v:unknown,label:string,max=256){if(typeof v!=="string"||!v||v.length>max)throw new BrowserError("Invalid "+label);return v}
function number(v:unknown,label:string){if(typeof v!=="number"||!Number.isFinite(v))throw new BrowserError("Invalid "+label);return v}
async function body(c:Context){let input:unknown;try{input=await c.req.json()}catch{throw new BrowserError("Invalid JSON")}if(!isRecord(input))throw new BrowserError("Invalid request");return input}
function scope(v:unknown):GrantScope{
 if(!isRecord(v))throw new BrowserError("Invalid scope");
 const out:GrantScope={};if(v.all===true)out.all=true;
 for(const k of ["taskId","agentId","profileId"] as const)if(v[k]!==undefined&&v[k]!=="")out[k]=str(v[k],k);
 if(!out.all&&!out.agentId&&!out.profileId&&!out.taskId)throw new BrowserError("Specify scope");
 if(out.all&&(out.agentId||out.profileId||out.taskId))throw new BrowserError("Ambiguous scope");return out
}
function grants(v:unknown):Permission[]{if(!Array.isArray(v)||!v.length||v.some(x=>!["viewer","control","login-once"].includes(x)))throw new BrowserError("Invalid permissions");return [...new Set(v)] as Permission[]}
function expiry(v:unknown){const n=number(v,"expiry");if(n<=Date.now()||n>Date.now()+30*86400000)throw new BrowserError("Invalid expiry");return n}
export function createBrowserRoutes(ctx:ExtensionContext,manager:BrowserManager,login:BrowserLogin){
 const app=new Hono();
 const auth=(c:Context,owner=false):Auth=>{
  const principal=ctx.host.authPrincipal(c.req.raw);
  if(!principal||!ctx.host.isAuthPrincipalActive(principal)||owner&&principal.kind!=="owner")throw new BrowserError("Browser permission denied",403);
  return {principal}
 };
 const taskDto=(t:Task,a:Auth,data:BrowserData=manager.store.read())=>{
  const visible=manager.permissions(a.principal,"viewer",t,data),control=manager.permissions(a.principal,"control",t,data),canLoginOnce=manager.permissions(a.principal,"login-once",t,data);
  const {profilePath,launchKey,workerPid,workerStart,workerExe,workerScript,requestHash,requestId,credentialFocus,...publicTask}=t;
  const lastDenial=visible?manager.lastDenial(t.id):undefined;
  const profileName=visible?data.profiles.find(p=>p.id===t.profileId)?.name:undefined;
  return {...publicTask,tabs:visible?t.tabs:t.tabs.map(tab=>({id:tab.id,epoch:tab.epoch})),profileName,hasControlLease:visible&&manager.controlHolder(t.id)!==undefined,holdsControl:control&&manager.holdsControl(t.id,a.principal),canView:visible,canControl:control,canLoginOnce,credentialFocus:visible?credentialFocus:undefined,editTarget:control&&manager.holdsControl(t.id,a.principal)?manager.editTarget(t.id):undefined,...(lastDenial?{lastDenial}:{})}
 };
 const owner=(c:Context)=>auth(c,true);
 const id=(c:Context)=>str(c.req.param("id"),"id");
 app.onError((err,c)=>fail(c,err instanceof BrowserError?err.message:"Browser operation failed",(err instanceof BrowserError?err.status:500) as never,err instanceof BrowserError?err.code:undefined));
 app.use("*",bodyLimit({maxSize:48*1024,onError:c=>fail(c,"Browser request exceeds limit",413)}));
 app.use("*",async(c,next)=>{await next();c.header("Cache-Control","no-store");c.header("Vary","Authorization")});
 const vendor=createVendorInstallController({title:"Browser Chromium",statusText:(state,latest)=>state.incompatible?"已安装驱动与本扩展支持的版本不匹配，请更新 / 重新安装。":formatNpmVendorStatusText("Playwright","Install the selected browser driver.")(state,latest),installingText:"Installing browser driver",failPrefix:"Browser install failed",readStatus:()=>status(ctx,manager.settings()),fetchLatest:latestVersion,install:async()=>{if(manager.busy())throw new BrowserError("Stop all browsers before installing",409);manager.setMaintenance(true);try{return await ctx.host.runMaintenanceWork(async()=>{
  const settings=manager.settings(),result=await install(ctx,settings);
  if(!status(ctx,settings).installed)throw new BrowserError("Browser driver installation could not be verified",503);
  return result
 })}finally{manager.setMaintenance(false)}}});
 app.use("/vendor/*",async(c,next)=>{owner(c);await next()});app.route("/",createVendorInstallRoutes(vendor,"/vendor"));
 app.get("/status",async c=>{
  const vendorState=await vendor.getState(),a=auth(c),data=manager.store.read(),p=a.principal;
  const settings=p.kind==="owner"?data.settings:{...data.settings,executablePath:"",profileDir:undefined,workerUid:undefined,workerGid:undefined};
  const allowed=(permission:"viewer"|"control"|"login-once",t:Scope)=>p.kind==="owner"||manager.permissions(p,permission,t,data);
  const visible=data.tasks.filter(t=>allowed("viewer",t)||allowed("control",t));
  const lastDenial=p.kind==="owner"?manager.latestDenial():undefined;
  return reply(c,{vendor:{...vendorState,...status(ctx,data.settings)},settings,capabilities:{owner:p.kind==="owner",workerRequired:p.kind==="owner"&&workerRequired(),encrypted:ctx.host.credentials.assertReady(),canInstall:p.kind==="owner",canView:visible.some(t=>allowed("viewer",t)),canControl:visible.some(t=>allowed("control",t)),canLoginOnce:visible.some(t=>allowed("login-once",t))},running:visible.filter(t=>!terminal(t.state)).length,rssMb:visible.filter(t=>!terminal(t.state)).reduce((n,t)=>n+(t.rssMb||0),0),...(lastDenial?{lastDenial}:{})})
 });
 app.get("/settings",c=>{owner(c);return reply(c,{settings:manager.settings()})});
 app.put("/settings",async c=>{owner(c);const input=await body(c);owner(c);const old=manager.settings(),next=validatedSettings(input,old);
  if(manager.busy()&&(next.headless!==old.headless||next.driver!==old.driver||next.executablePath!==old.executablePath||next.workerUid!==old.workerUid||next.workerGid!==old.workerGid))throw new BrowserError("Stop browsers before changing driver or display mode",409);
  const trustDisabled=next.trust!==old.trust&&next.trust==="manual-only",modelDisabled=old.modelEnabled&&!next.modelEnabled;
  if(trustDisabled||modelDisabled){
   login.clearPendingPasswords();
   for(const r of login.rows().filter(r=>!finished(r.state)&&(trustDisabled||r.mode==="login"&&r.sessionId)))login.finish(r.id,r.state==="intent"?"uncertain":"cancelled");
  }
  manager.store.mutate(d=>{d.settings=next});return reply(c,{settings:next})
 });
 app.post("/settings/launch-test",async c=>{owner(c);if(manager.busy())throw new BrowserError("Stop browsers before launch test",409);
  const settings=manager.settings(),worker=profileWorker(settings);
  const root=join(tmpdir(),"seed-browser-launch-test-"+randomUUID());manager.setMaintenance(true);let proxy:Awaited<ReturnType<typeof createProxy>>|undefined;
  let driver:Awaited<ReturnType<typeof launchDriver>>|undefined;
  try{const profile=createProfile(root,"Launch test",undefined,[],[],worker),scope={taskId:randomUUID(),profileId:profile.id,agentId:"",sessionId:""},task:Task={...scope,id:scope.taskId,branchId:0,generation:randomUUID(),revision:1,state:"starting",control:"human",tabs:[],viewport:{width:1280,height:800,epoch:0},rssMb:null,lastActivity:Date.now(),createdAt:Date.now(),profilePath:profile.path,launchKey:randomUUID()};
   proxy=await createProxy(scope,()=>[],manager.forbiddenPorts);driver=await launchDriver(ctx,settings,profile,task,proxy);owner(c);return reply(c,{ok:true,version:status(ctx,settings).version,driver:settings.driver})
  }finally{await driver?.close().catch(()=>{});proxy?.close();manager.setMaintenance(false);if(resolve(root).startsWith(resolve(tmpdir())+sep+"seed-browser-launch-test-"))rmSync(root,{recursive:true,force:true})}
 });
 app.get("/profiles",c=>{const a=auth(c);const data=manager.store.read();return reply(c,{profiles:data.profiles.filter(p=>a.principal.kind==="owner"||data.tasks.some(t=>t.profileId===p.id&&manager.permissions(a.principal,"viewer",t,data))).map(p=>({id:p.id,name:p.name,...(a.principal.kind==="owner"?{path:p.path}:{})})),...(a.principal.kind==="owner"?manager.profileStatus(data):{})})});
 app.post("/profiles/initialize",async c=>{
  owner(c);
  let createWorker=false;
  const raw=await c.req.text();
  if(raw.trim()){
   let b:unknown;
   try{b=JSON.parse(raw)}catch{throw new BrowserError("Invalid JSON")}
   if(!isRecord(b))throw new BrowserError("Invalid request");
   createWorker=b.createWorker===true;
  }
  owner(c);
  try{const {id,name,path}=await ctx.host.runMaintenanceWork(()=>{owner(c);return manager.initializeProfile(createWorker)});return reply(c,{profile:{id,name,path}})}
  catch(error){
   if(error instanceof BrowserError&&error.code)throw error;
   if(error instanceof BrowserError&&error.status===400)throw new BrowserError(error.message,400,"browser_profile_invalid_path");
   throw new BrowserError("Could not initialize profile",503,"browser_profile_setup_failed");
  }
 });
 app.post("/profiles",async c=>{owner(c);const input=await body(c);owner(c);const p=manager.newProfile(str(input.name,"name",80),typeof input.path==="string"&&input.path?input.path:undefined);return reply(c,{profile:{id:p.id,name:p.name,path:p.path}})});
 app.put("/profiles/:id",async c=>{owner(c);const b=await body(c);owner(c);const profileId=id(c);const profile=manager.store.mutate(d=>{const p=d.profiles.find(x=>x.id===profileId);if(!p)throw new BrowserError("Profile not found",404);p.name=str(b.name,"name",80);return p});return reply(c,{profile:{id:profile.id,name:profile.name,path:profile.path}})});
 app.delete("/profiles/:id",async c=>{owner(c);const profileId=id(c);const result=await ctx.host.runMaintenanceWork(()=>{owner(c);return manager.deleteProfile(profileId)});owner(c);return reply(c,result)});
 app.get("/tasks",c=>{const a=auth(c),d=manager.store.read();return reply(c,{tasks:d.tasks.filter(t=>a.principal.kind==="owner"||manager.permissions(a.principal,"viewer",t,d)||manager.permissions(a.principal,"control",t,d)||manager.permissions(a.principal,"login-once",t,d)).map(t=>taskDto(t,a,d)),revision:d.revision})});
 app.post("/tasks",async c=>{owner(c);const b=await body(c);let sessionId=typeof b.sessionId==="string"?b.sessionId:"",agentId="",branchId=0;
  if(sessionId){const info=await ctx.sessions.getSessionDetail(sessionId);if(!info||typeof info.agentId!=="string")throw new BrowserError("Session not found",404);agentId=info.agentId;branchId=Number(info.activeConversationId??0)}
  owner(c);const task=await ctx.host.runMaintenanceWork(()=>{owner(c);return manager.open({agentId,sessionId,profileId:str(b.profileId,"profile"),branchId},typeof b.url==="string"&&b.url?b.url:undefined,str(b.requestId,"requestId"))});
  return reply(c,{task:taskDto(task,owner(c))})
 });
 app.post("/tasks/stop-all",async c=>{owner(c);const stopped=await manager.stopAll();owner(c);if(!stopped)throw new BrowserError("Some browser cleanup has not been confirmed",409);return reply(c,{ok:true})});
 app.post("/tasks/:id/stop",async c=>{const a=auth(c);const t=manager.task(id(c));manager.assertPermission(a.principal,"control",t);return reply(c,{task:taskDto(await manager.stop(t.id),auth(c))})});
 app.post("/tasks/:id/dismiss",async c=>{owner(c);return reply(c,{task:taskDto(await manager.dismiss(id(c)),owner(c))})});
 app.post("/tasks/:id/retry-cleanup",async c=>{owner(c);const t=await ctx.host.runMaintenanceWork(()=>{owner(c);return manager.retryCleanup(id(c))});owner(c);if(t.cleanupUncertain)throw new BrowserError("Browser cleanup has not been confirmed",409);return reply(c,{task:taskDto(t,owner(c))})});
 app.get("/tasks/:id/frame",async c=>{const a=auth(c);const f=await manager.frame(id(c),a.principal);const fresh=auth(c),data=manager.store.read();manager.assertPermission(fresh.principal,"viewer",manager.task(id(c),data),data);return new Response(new Uint8Array(f.bytes),{headers:{"Content-Type":"image/jpeg","Cache-Control":"no-store","X-Browser-Generation":f.generation,"X-Browser-Tab-Id":f.tabId,"X-Browser-Viewport-Epoch":String(f.viewport.epoch),"X-Browser-Viewport-Width":String(f.viewport.width),"X-Browser-Viewport-Height":String(f.viewport.height),"Access-Control-Expose-Headers":"X-Browser-Generation, X-Browser-Tab-Id, X-Browser-Viewport-Epoch, X-Browser-Viewport-Width, X-Browser-Viewport-Height"}})});
 app.post("/tasks/:id/takeover",async c=>{auth(c);const b=await body(c),a=auth(c);const r=await manager.takeover(id(c),a.principal,str(b.generation,"generation"),b.revision===undefined?undefined:number(b.revision,"revision"),str(b.requestId,"requestId"),()=>{auth(c)});return reply(c,{leaseId:r.leaseId,task:taskDto(r.task,auth(c))})});
 app.post("/tasks/:id/heartbeat",async c=>{auth(c);const b=await body(c),a=auth(c);return reply(c,{task:taskDto(await manager.heartbeat(id(c),a.principal,str(b.generation,"generation"),str(b.leaseId,"lease"),()=>{auth(c)}),auth(c))})});
 app.post("/tasks/:id/release",async c=>{auth(c);const b=await body(c),a=auth(c),taskId=id(c),gen=str(b.generation,"generation"),lease=str(b.leaseId,"lease");
  const t=b.loginDone===true?await login.completeManual(str(b.requestId,"login request"),taskId,a.principal,gen,lease,()=>{auth(c)}):await manager.release(taskId,a.principal,gen,lease,false,undefined,()=>{auth(c)});return reply(c,{task:taskDto(t,auth(c))})
 });
 app.post("/tasks/:id/copy-selection",async c=>{
  auth(c);const b=await body(c);const text=await ctx.host.runMaintenanceWork(()=>manager.copySelection(id(c),auth(c).principal,str(b.generation,"generation"),str(b.leaseId,"lease"),str(b.tabId,"tab"),number(b.viewportEpoch,"viewport epoch"),()=>{auth(c)}));return reply(c,{text});
 });
 for(const [path,op] of [["input","manual"],["navigate","navigate"],["tab","tab"]] as const)app.post("/tasks/:id/"+path,async c=>{auth(c);const b=await body(c),a=auth(c);
  const args={...b};delete args.generation;delete args.leaseId;delete args.requestId;delete args.revision;delete args.loginAllowed;
  const t=await ctx.host.runMaintenanceWork(()=>{auth(c);return manager.manual(id(c),a.principal,str(b.generation,"generation"),str(b.leaseId,"lease"),op,args,str(b.requestId,"requestId"),()=>{auth(c)})});return reply(c,{task:taskDto(t,auth(c))})
 });
 mountBrowserSensitiveForms(app,ctx,manager,login,c=>auth(c),body);
 app.get("/login-requests",c=>{const a=auth(c),d=manager.store.read();return reply(c,{requests:d.requests.filter(r=>a.principal.kind==="owner"||manager.permissions(a.principal,"viewer",manager.task(r.taskId))||manager.permissions(a.principal,"login-once",manager.task(r.taskId))).map(r=>login.detail(r,a.principal)),revision:d.revision})});
 app.get("/login-requests/:id",c=>{const a=auth(c),r=login.row(id(c));if(a.principal.kind!=="owner"&&!manager.permissions(a.principal,"viewer",manager.task(r.taskId))&&!manager.permissions(a.principal,"login-once",manager.task(r.taskId)))throw new BrowserError("Browser permission denied",403);return reply(c,{request:login.detail(r,a.principal)})});
 app.post("/login-requests/:id/claim",async c=>{auth(c);const b=await body(c),a=auth(c),r=login.claim(id(c),a.principal,number(b.revision,"revision"));return reply(c,{claimId:r.claimId,request:login.detail(r,a.principal)})});
 app.post("/login-requests/:id/resolve",async c=>{auth(c);const b=await body(c),a=auth(c),r=await login.resolve(id(c),a,b),fresh=auth(c);return reply(c,{request:login.detail(r,fresh.principal)})});
 app.post("/login-requests/:id/cancel",async c=>{auth(c);const b=await body(c),a=auth(c),r=login.cancel(id(c),a.principal,typeof b.claimId==="string"?b.claimId:undefined);return reply(c,{request:login.detail(r,a.principal)})});
 app.get("/accounts",c=>reply(c,{accounts:login.listAccounts(owner(c))}));
 app.post("/accounts",async c=>{owner(c);const input=await body(c),a=owner(c);const result=await ctx.host.runMaintenanceWork(()=>{owner(c);return login.createAccount(a,input)});owner(c);return reply(c,result)});
 app.put("/accounts/:id",async c=>{owner(c);const input=await body(c),a=owner(c);const result=await ctx.host.runMaintenanceWork(()=>{owner(c);return login.updateAccount(a,id(c),input)});owner(c);return reply(c,result)});
 app.delete("/accounts/:id",async c=>{const a=owner(c);await ctx.host.runMaintenanceWork(()=>{owner(c);return login.deleteAccount(a,id(c))});return reply(c,{ok:true})});
 app.get("/device-grants",c=>{owner(c);return reply(c,{grants:manager.store.read().grants})});
 app.post("/device-grants",async c=>{owner(c);const b=await body(c);owner(c);const deviceId=str(b.deviceId,"deviceId");if(!ctx.host.isAuthPrincipalActive({kind:"device",id:deviceId,label:""}))throw new BrowserError("Device unavailable",404);
  const grant={id:randomUUID(),deviceId,scope:scope(b.scope),permissions:grants(b.permissions),expiresAt:expiry(b.expiresAt),revision:1};manager.store.mutate(d=>{d.grants.push(grant)});return reply(c,{grant})
 });
 app.put("/device-grants/:id",async c=>{owner(c);const b=await body(c);owner(c);const grantId=id(c);const grant=manager.store.mutate(d=>{const g=d.grants.find(g=>g.id===grantId);if(!g)throw new BrowserError("Grant missing",404);if(g.revision!==b.expectedRevision)throw new BrowserError("Grant changed",409);if(b.scope!==undefined)g.scope=scope(b.scope);if(b.permissions!==undefined)g.permissions=grants(b.permissions);if(b.expiresAt!==undefined)g.expiresAt=expiry(b.expiresAt);g.revision++;return g});login.revokeDevice(grant.deviceId);await manager.revokeDevice(grant.deviceId);owner(c);return reply(c,{grant})});
 app.delete("/device-grants/:id",async c=>{owner(c);const b=await body(c);owner(c);const grant=manager.store.mutate(d=>{const g=d.grants.find(g=>g.id===id(c));if(g&&g.revision!==b.expectedRevision)throw new BrowserError("Grant changed",409);if(g)d.grants=d.grants.filter(x=>x.id!==g.id);return g});if(grant){login.revokeDevice(grant.deviceId);await manager.revokeDevice(grant.deviceId)}return reply(c,{ok:true})});
 app.get("/internal-origin-grants",c=>{owner(c);return reply(c,{origins:manager.store.read().origins})});
 app.post("/internal-origin-grants/preview",async c=>{owner(c);const b=await body(c);owner(c);const r=await createOriginGrant(str(b.origin,"origin",2048),{all:true},Date.now()+60000,manager.forbiddenPorts);owner(c);return reply(c,{origin:r.origin,addresses:r.addresses})});
 app.post("/internal-origin-grants",async c=>{owner(c);const b=await body(c);const r=await createOriginGrant(str(b.origin,"origin",2048),scope(b.scope),expiry(b.expiresAt),manager.forbiddenPorts);
  if(!Array.isArray(b.expectedAddresses)||JSON.stringify([...b.expectedAddresses].sort())!==JSON.stringify([...r.addresses].sort()))throw new BrowserError("Origin addresses changed; preview again",409);
  owner(c);const grant={...r,id:randomUUID(),revision:1};manager.store.mutate(d=>{d.origins.push(grant)});return reply(c,{grant})
 });
 app.delete("/internal-origin-grants/:id",async c=>{owner(c);const b=await body(c);owner(c);const removed=manager.store.mutate(d=>{const g=d.origins.find(g=>g.id===id(c));if(g&&g.revision!==b.expectedRevision)throw new BrowserError("Origin grant changed",409);d.origins=d.origins.filter(x=>x.id!==id(c));return g});if(removed)manager.recheckNetwork();return reply(c,{ok:true})});
 return app
}
