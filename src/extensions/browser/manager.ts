import {randomUUID,randomBytes,createHmac} from "node:crypto";
import {join} from "node:path";
import {type ExtensionContext,decodeSessionId} from "@seedagent/sdk";
import {BACKGROUND_CONTEXT} from "@earendil-works/chord/context";
import {BrowserStore,type BrowserData} from "./store.js";
import {createProfile,ensureWorkerUser,profileWorker,removeProfileDirectory,verifyProfile,workerRequired} from "./profiles.js";
import {packagePath,runtimePath,status as runtimeStatus} from "./installer.js";
import {normalizeAddress,createProxy,parseOrigin,authorizeOrigin} from "./network.js";
import {launchDriver,cleanupOrphan,profileAvailable} from "./driver.js";
import {taskHeadless,BrowserError,finished,permitted,principalKey,terminal,type BrowserDriver,type Frame,type LoginRequest,type NetworkDenial,type Permission,type Principal,type Profile,type Scope,type Task,type WorkerResult,type Settings} from "./types.js";
async function ctxBranch(ctx:ExtensionContext,tx:import("@earendil-works/pi-durable").Tx,branchId:number,rootId:import("@earendil-works/pi-durable").ConversationId){const meta=await ctx.sessions.readMeta(tx as never,branchId as never,BACKGROUND_CONTEXT);return !!meta&&!meta.deleted&&String(meta.ownerSessionId)===String(rootId)}
type Lease={id:string;requestId:string;principal:Principal;expiresAt:number;receipts:Map<string,{hash:string;task?:Task}>};
type Shared={driver:BrowserDriver;proxy:{close():void;recheck():void};tasks:Set<string>;hostTaskId:string;capturing?:boolean};
type Live={driver:BrowserDriver;proxy:{close():void;recheck():void};lease?:Lease;editTarget?:string|null;group?:Shared};
export class BrowserManager {
 readonly store:BrowserStore;
 readonly forbiddenPorts:Set<number>;
 private live=new Map<string,Live>();
 private groups=new Map<string,Shared>();
 private denials=new Map<string,NetworkDenial>();
 private latestNetworkDenial?:NetworkDenial;
 private locks=new Map<string,Promise<unknown>>();
 private timer?:ReturnType<typeof setInterval>;
 private maintenance=false;
 private receiptKey=randomBytes(32);
 private ticking=false;
 onInvalidated?:(task:Task,reason:"stale"|"cancelled"|"uncertain")=>void;
 onLoginContextChanged?:(taskId:string)=>void;
 onTick?:()=>Promise<void>;
 constructor(readonly ctx:ExtensionContext,private readonly launcher=launchDriver,private readonly cleaner:(t:Task)=>Promise<boolean>=cleanupOrphan,private readonly available:(p:string)=>Promise<boolean>=profileAvailable){
  this.store=new BrowserStore(ctx.paths.dataDir);
  this.forbiddenPorts=new Set([ctx.config.host().serverPort,9222,9223]);
 }
 settings(){return this.store.read().settings}
 tasks(){return this.store.read().tasks}
 lastDenial(taskId:string):NetworkDenial|undefined{return this.denials.get(taskId)}
 latestDenial():NetworkDenial|undefined{return this.latestNetworkDenial}
 recordDenial(taskId:string,denial:NetworkDenial){this.denials.set(taskId,denial);this.latestNetworkDenial=denial}
 task(id:string,data:BrowserData=this.store.read()):Task{const t=data.tasks.find(t=>t.id===id);if(!t)throw new BrowserError("Browser task not found",404);return t}
 private revocations=new Map<string,()=>void>();
 watchPrincipal(p:Principal){if(p.kind!=="device"||this.revocations.has(p.id))return;
 const dispose=this.ctx.host.onAuthPrincipalRevoked(p,()=>{this.revocations.delete(p.id);this.onRevoked?.(p.id);void this.revokeDevice(p.id)});this.revocations.set(p.id,dispose)}
 onRevoked?:(deviceId:string)=>void;
 // Callers that already hold a store snapshot pass it; permissions never needs a fresh read of its own.
 permissions(p:Principal,permission:Permission,t:Scope,data:BrowserData=this.store.read()){if(!this.ctx.host.isAuthPrincipalActive(p))return false;this.watchPrincipal(p);const grants=data.grants;return permitted(grants,p,permission,t)&&(permission!=="login-once"||(permitted(grants,p,"viewer",t)&&permitted(grants,p,"control",t)))}
 assertPermission(p:Principal,permission:Permission,t:Scope,data?:BrowserData){if(!this.permissions(p,permission,t,data))throw new BrowserError("Browser permission denied",403)}
 assertOwner(p:Principal){if(p.kind!=="owner"||!this.ctx.host.isAuthPrincipalActive(p))throw new BrowserError("Owner required",403)}
 busy(){return this.maintenance||this.tasks().some(t=>!terminal(t.state)||t.cleanupUncertain!==false)}
 setMaintenance(value:boolean){this.maintenance=value}
 touch(id:string,change?:(t:Task)=>void):Task{
  const next=this.store.mutate(d=>{const t=d.tasks.find(x=>x.id===id);if(!t)throw new BrowserError("Task not found",404);change?.(t);t.revision++;t.lastActivity=Date.now();return {...t}});
  this.emit(next);return next;
 }
 emit(t:Task){if(t.sessionId)this.ctx.events.emit(t.sessionId,"ext.browser_state",{taskId:t.id,revision:t.revision,changed:true},{agentId:t.agentId});else this.ctx.events.broadcast({event:"ext.browser_state",data:{taskId:t.id,revision:t.revision,changed:true}})}
 notifyRequest(row:LoginRequest){this.ctx.events.emit(row.sessionId,"ext.browser_state",{taskId:row.taskId,requestId:row.id,revision:row.revision,changed:true},{agentId:row.agentId})}
 async start(){for(const t of this.tasks().filter(t=>!terminal(t.state))){const clean=await this.cleaner(t);this.touch(t.id,x=>{x.state="lost";x.cleanupUncertain=!clean});this.onInvalidated?.(t,"stale")}
  await this.clearFinished();
  this.timer=setInterval(()=>{if(this.ticking)return;this.ticking=true;void this.tick().catch(()=>{}).finally(()=>{this.ticking=false})},5000);this.timer.unref?.()
 }
 async dispose(){for(const drop of this.revocations.values())drop();this.revocations.clear();if(this.timer)clearInterval(this.timer);if(!await this.stopAll())throw new BrowserError("Some browser cleanup has not been confirmed",409)}
 private async tick(){
  const initial=this.store.read(),active=initial.tasks.filter(t=>!terminal(t.state));
  if(!active.length){
   await this.clearFinished(initial.tasks);
   if(initial.requests.some(r=>!finished(r.state)||r.delivery==="pending"))await this.onTick?.();
   return;
  }
  const samples=new Map<string,{live:Live;host:boolean;rss:number|null}>();
  for(const t of active){
   const live=this.live.get(t.id);if(!live||!live.driver.health()){if(t.state==="starting")continue;await this.stop(t.id,"lost");continue}
   if(live.lease&&(live.lease.expiresAt<=Date.now()||!this.permissions(live.lease.principal,"control",t))){await this.exclusive(t.id,async()=>{const current=this.live.get(t.id);if(current)current.lease=undefined;this.touch(t.id,x=>{x.control=x.sessionId?"agent":"human"});this.onInvalidated?.(t,"cancelled")});continue}
   if(t.control==="agent"&&t.sessionId&&!await this.scopeCurrent(t)){await this.exclusive(t.id,async()=>{this.onLoginContextChanged?.(t.id);this.onInvalidated?.(t,"stale")});continue}
   const host=!live.group||live.group.hostTaskId===t.id;
   const rss=host?await live.driver.rssMb():0;
   samples.set(t.id,{live,host,rss});
  }
  // Publish all changed samples once, using current state rather than the snapshot
  // from before asynchronous driver calls. A stopped/transferred task is not updated.
  const data=this.store.mutateIfChanged(current=>{
   let changed=false;
   for(const t of current.tasks){
    const sample=samples.get(t.id);
    if(!sample||terminal(t.state)||t.state==="stopping"||this.live.get(t.id)!==sample.live||
       (!sample.live.group||sample.live.group.hostTaskId===t.id)!==sample.host||t.rssMb===sample.rss)continue;
    t.rssMb=sample.rss;changed=true;
   }
   return changed;
  });
  const waiting=(d:BrowserData,id:string)=>d.requests.some(r=>r.taskId===id&&!finished(r.state));
  const idle=(d:BrowserData,t:Task)=>this.live.has(t.id)&&Date.now()-t.lastActivity>d.settings.idleMinutes*60000&&!waiting(d,t.id)&&t.control!=="human";
  for(const t of data.tasks.filter(t=>!terminal(t.state)&&idle(data,t)))await this.stop(t.id,"stopped",idle);
  const overBudget=(d:BrowserData)=>d.tasks.filter(t=>!terminal(t.state)).reduce((n,t)=>n+(t.rssMb??0),0)>d.settings.memoryMb;
  const latest=this.store.read();
  if(overBudget(latest)){
   const candidate=latest.tasks.filter(t=>!terminal(t.state)&&t.control==="agent"&&!waiting(latest,t.id)).sort((a,b)=>a.lastActivity-b.lastActivity)[0];
   if(candidate)await this.stop(candidate.id,"stopped",(d,t)=>overBudget(d)&&t.control==="agent"&&!waiting(d,t.id)&&t.lastActivity===candidate.lastActivity);
  }
  await this.clearFinished();
  await this.onTick?.()
 }
 private async clearFinished(tasks=this.tasks()){
  for(const t of tasks.filter(t=>terminal(t.state)&&!t.dismissed)){
   try{
    const settled=t.cleanupUncertain===false?t:await this.retryCleanup(t.id);
    if(settled.cleanupUncertain===false)await this.dismiss(t.id);
   }catch{/* Unconfirmed cleanup or active siblings remain visible for the next tick. */}
  }
 }
 exclusive<T>(id:string,op:()=>Promise<T>):Promise<T>{
  const current=this.locks.get(id)||Promise.resolve();const next=current.catch(()=>{}).then(op);const tail=next.catch(()=>{});this.locks.set(id,tail);void tail.finally(()=>{if(this.locks.get(id)===tail)this.locks.delete(id)});return next
 }
 private verifiedProfiles(profiles:Profile[]):Profile[]{
  const named=profiles.filter(p=>p.name==="默认"),others=profiles.filter(p=>p.name!=="默认");
  return [...named,...others].filter(p=>{try{verifyProfile(p);return true}catch{return false}});
 }
 modelProfiles():Array<Pick<Profile,"id"|"name">>{
  return this.verifiedProfiles(this.store.read().profiles).map(p=>({id:p.id,name:p.name}));
 }
 profileStatus(data:BrowserData=this.store.read()):{defaultProfileId?:string;profileError?:string}{
  const profiles=data.profiles,profile=this.verifiedProfiles(profiles)[0];
  if(profile)return {defaultProfileId:profile.id};
  return profiles.length?{profileError:"Saved browser profiles are unavailable; check their dedicated directories"}:{};
 }
 initializeProfile(createWorker=false):Profile{
  const data=this.store.read(),existing=this.verifiedProfiles(data.profiles)[0];
  if(existing)return existing;
  if(data.profiles.length)throw new BrowserError("Saved browser profiles are unavailable",409,"browser_profile_unavailable");
  if(!runtimeStatus(this.ctx,data.settings).installed)throw new BrowserError("Install browser driver in Settings",409,"browser_driver_required");
  const hasUid=!!data.settings.workerUid,hasGid=!!data.settings.workerGid;
  if(createWorker&&workerRequired()){
   if(!hasUid&&!hasGid){const w=ensureWorkerUser();this.store.mutate(d=>{d.settings.workerUid=w.uid;d.settings.workerGid=w.gid});}
   else if(hasUid!==hasGid)throw new BrowserError("Set both worker UID and GID, or leave both empty to auto-create",409,"browser_worker_required");
  }
  return this.newProfile("默认");
 }
 newProfile(name:string,path?:string):Profile{
  const data=this.store.read(),worker=profileWorker(data.settings);
  const protectedRoots=[this.ctx.paths.rootDir,...this.ctx.agents.list().map(a=>this.ctx.paths.agentWorkspaceDir(a)).filter(Boolean)];
  const configured=data.settings.profileDir;
  const requested=path||(configured?join(configured,randomUUID()):undefined);
  const p=createProfile(this.ctx.paths.dataDir,name,requested,protectedRoots,data.profiles,worker&&{...worker,packageDir:packagePath(runtimePath(this.ctx))});
  this.store.mutate(d=>{d.profiles.push(p)});return p
 }
 async deleteProfile(id:string):Promise<{id:string;directoryRemoved:boolean}>{
  return this.exclusive("profile:"+id,async()=>{
   const data=this.store.read(),profile=data.profiles.find(p=>p.id===id);
   if(!profile)throw new BrowserError("Profile not found",404);
   const defaultId=this.profileStatus().defaultProfileId;
   if(profile.name==="默认"||profile.id===defaultId)throw new BrowserError("Default browser profile cannot be deleted",409);
   if(data.tasks.some(t=>(!terminal(t.state)||t.cleanupUncertain!==false)&&t.profileId===id))throw new BrowserError("Stop active tasks using this profile before deleting",409);
   if(!await this.available(profile.path))throw new BrowserError("Profile is currently in use",409);
   this.store.mutate(d=>{
    const current=d.profiles.find(p=>p.id===id);
    if(!current)throw new BrowserError("Profile not found",404);
    if(current.name==="默认"||current.id===this.verifiedProfiles(d.profiles)[0]?.id)throw new BrowserError("Default browser profile cannot be deleted",409);
    if(d.tasks.some(t=>(!terminal(t.state)||t.cleanupUncertain!==false)&&t.profileId===id))throw new BrowserError("Stop active tasks using this profile before deleting",409);
    if(!removeProfileDirectory(current))throw new BrowserError("Profile directory could not be verified; profile retained",409);
    d.profiles=d.profiles.filter(p=>p.id!==id);
   });
   return {id,directoryRemoved:true};
  })
 }
 async open(scope:Omit<Scope,"taskId"> & {branchId:number;headed?:boolean},url?:string,requestId?:string):Promise<Task>{
  if(this.maintenance||this.ctx.host.isShuttingDown())throw new BrowserError("Browser unavailable",503);
  if(scope.sessionId&&!await this.scopeCurrent(scope))throw new BrowserError("Browser session changed",409);
  const assertAgentEnabled=()=>{
   if(scope.agentId&&this.ctx.agents.isExtensionDisabled("browser",scope.agentId))throw new BrowserError("Browser disabled for Agent",403);
  };
  const requestHash=createHmac("sha256","browser-open-v1").update(JSON.stringify({scope,url})).digest("hex");
  const receipt=(data:BrowserData)=>{
   const prior=requestId?data.tasks.find(t=>t.requestId===requestId):undefined;
   if(prior&&prior.requestHash!==requestHash)throw new BrowserError("Open request identity mismatch",409);
   return prior;
  };
  const checkProfile=(data:BrowserData)=>{
   const profile=data.profiles.find(p=>p.id===scope.profileId);if(!profile)throw new BrowserError("Profile not found",404);
   const {settings}=data,active=data.tasks.filter(t=>!terminal(t.state));
   if(active.length>=settings.maxTasks||active.reduce((n,t)=>n+(t.rssMb??0),0)>=settings.memoryMb)throw new BrowserError("Browser resource limit",429);
   const group=this.groups.get(profile.id);
   // One shared Chromium process serves a profile, so every task on it must use the same display mode.
   const headless=taskHeadless(settings,{sessionId:scope.sessionId,headed:scope.headed});
   if(active.some(t=>t.profileId===profile.id&&(t.headless??true)!==headless))throw new BrowserError("Stop the existing browser before switching this profile between headed and headless",409);
   if(data.tasks.some(t=>terminal(t.state)&&t.cleanupUncertain!==false&&t.profileId===profile.id)||(active.some(t=>t.profileId===profile.id)&&!group?.driver.health()))throw new BrowserError("Profile already running",409);
   return {profile,settings,headless};
  };
  assertAgentEnabled();
  const initial=this.store.read(),prior=receipt(initial);
  if(prior)return prior;
  // Pure URL/profile checks happen before any mark or task reservation, so a
  // rejected attempt cannot permanently protect an otherwise ordinary session.
  const selected=checkProfile(initial),id=randomUUID(),now=Date.now();
  const provisional:Task={...scope,taskId:id,id,headless:selected.headless,profilePath:selected.profile.path,generation:randomUUID(),revision:1,state:"starting",control:scope.sessionId?"agent":"human",tabs:[],viewport:{width:1280,height:800,epoch:0},rssMb:null,lastActivity:now,createdAt:now,launchKey:randomUUID(),requestId,requestHash};
  if(scope.sessionId){
   if(!await this.scopeCurrent(scope))throw new BrowserError("Browser session changed",409);
   const current=this.store.read(),prior=receipt(current);if(prior)return prior;
   const checked=checkProfile(current);
   if(checked.profile.path!==selected.profile.path)throw new BrowserError("Profile changed",409);
   verifyProfile(checked.profile);
  }
  if(url){url=normalizeAddress(url);await authorizeOrigin(url,provisional,()=>this.store.read().origins,this.forbiddenPorts);}
  const previousGroup=this.groups.get(selected.profile.id);
  const profileFree=previousGroup?.driver.health()||await this.available(selected.profile.path);
  if(scope.sessionId&&!await this.scopeCurrent(scope))throw new BrowserError("Browser session changed",409);
  if(this.maintenance||this.ctx.host.isShuttingDown())throw new BrowserError("Browser unavailable",503);
  assertAgentEnabled();
  const reserved=receipt(this.store.read());if(reserved)return reserved;
  if(!profileFree)throw new BrowserError("Profile in use",409);
  // Re-read every synchronous limit after yielding. Mark before publishing the
  // task: starting tasks may participate in an already-running profile proxy.
  const {task,profile,settings}=this.store.mutate(current=>{
   const {profile,settings}=checkProfile(current);
   if(profile.path!==selected.profile.path)throw new BrowserError("Profile changed",409);
   current.tasks.push(provisional);
   return {task:provisional,profile,settings};
  });
  this.emit(task);
  return this.exclusive(id,async()=>{
   let proxy:Awaited<ReturnType<typeof createProxy>>|undefined;let driver:BrowserDriver|undefined;let forked=false,attaching:Shared|undefined;
   try{
    if(url){url=normalizeAddress(url);await authorizeOrigin(url,task,()=>this.store.read().origins,this.forbiddenPorts);}
    const assertAdmitted=async()=>{
     if(this.maintenance||this.ctx.host.isShuttingDown()||this.task(id).state!=="starting")throw new BrowserError("Browser no longer admitted",409);
     assertAgentEnabled();
    };
    await assertAdmitted();
    const group=this.groups.get(profile.id);
    if(group&&group.driver.health()){
     driver=group.driver;
     // Reserve membership and persist the shared process proof before dispatch.
     // A lost newTask acknowledgement may still have created a real page.
     const host=group.hostTaskId?this.task(group.hostTaskId):undefined;
     this.touch(id,t=>{t.workerPid=driver!.pid;t.workerStart=driver!.startTime;if(host){t.workerExe=host.workerExe;t.workerScript=host.workerScript;t.launchKey=host.launchKey}});
     attaching=group;
     group.tasks.add(id);
     const info=await driver.call<WorkerResult>("newTask",{taskId:id,generation:task.generation,url},35000);
     if(task.sessionId&&!await this.scopeCurrent(task))throw new BrowserError("Browser session changed before launch completed",409);
     this.live.set(id,{driver,proxy:group.proxy,group});
     return this.touch(id,t=>{this.applyWorker(t,info);t.state="running";t.rssMb=0});
    }
    if(!await this.available(profile.path))throw new BrowserError("Profile in use",409);
    await assertAdmitted();
    proxy=await createProxy(()=>this.profileScopes(profile.id),()=>this.store.read().origins,this.forbiddenPorts,denial=>this.recordDenial(id,denial));
    forked=true;
    driver=await this.launcher(this.ctx,settings,profile,task,proxy,url,proof=>this.touch(id,x=>Object.assign(x,proof)),stage=>this.touch(id,x=>{x.startStage=stage}),assertAdmitted);
    const created:Shared={driver,proxy,tasks:new Set([id]),hostTaskId:id};
    this.groups.set(profile.id,created);
    this.live.set(id,{driver,proxy,group:created});
    const info=await driver.call<WorkerResult>("state",{taskId:id});
    if(task.sessionId&&!await this.scopeCurrent(task))throw new BrowserError("Browser session changed before launch completed",409);
    return this.touch(id,t=>{this.applyWorker(t,info);t.state="running";t.workerPid=driver!.pid;t.workerStart=driver!.startTime})
   }catch(error){
    this.live.delete(id);
    if(attaching){
     attaching.tasks.delete(id);
     if(attaching.hostTaskId===id)attaching.hostTaskId=attaching.tasks.values().next().value??"";
     const last=attaching.tasks.size===0;
     if(last&&this.groups.get(profile.id)===attaching)this.groups.delete(profile.id);
     let clean=false;
     try{
      if(last){await attaching.driver.close();clean=await this.available(profile.path)}
      else clean=(await attaching.driver.call<{closed:boolean}>("closeTask",{taskId:id},8000))?.closed===true;
     }catch{/* lost newTask or closeTask acknowledgement is uncertain */}
     finally{if(last)attaching.proxy.close()}
     if(clean){
      this.store.mutate(d=>{d.tasks=d.tasks.filter(x=>x.id!==id)});
      this.emit({...task,state:"stopped",revision:task.revision+1});
     }else this.touch(id,t=>{t.state="lost";t.cleanupUncertain=true;t.rssMb=null});
     throw error instanceof BrowserError?error:new BrowserError("Browser startup failed; check installed driver, profile and sandbox",503);
    }
    if(!forked){
     proxy?.close();
     this.store.mutate(d=>{d.tasks=d.tasks.filter(x=>x.id!==id)});
     this.emit({...task,state:"stopped",revision:task.revision+1});
     throw error instanceof BrowserError?error:new BrowserError("Browser startup failed; check installed driver, profile and sandbox",503);
    }
    let clean=true;if(driver){try{await driver.close();clean=await this.available(profile.path)}catch{clean=false}}else if(this.task(id).workerPid)clean=await this.cleaner(this.task(id));
    const g=this.groups.get(profile.id);if(g&&g.hostTaskId===id){g.proxy.close();this.groups.delete(profile.id)}
    this.touch(id,t=>{t.state="lost";t.cleanupUncertain=!clean});
    throw error instanceof BrowserError?error:new BrowserError("Browser startup failed; check installed driver, profile and sandbox",503)
   }
  })
 }
 private liveDriver(id:string):Live{const l=this.live.get(id);if(!l||!l.driver.health())throw new BrowserError("Browser unavailable",410);return l}
 private match(t:Task,generation:string,revision?:number){if(t.generation!==generation||revision!==undefined&&t.revision!==revision||terminal(t.state)||t.state==="stopping")throw new BrowserError("Browser task changed",409)}
 owns(t:Task,scope:{agentId:string;sessionId:string;branchId:number}){if(t.agentId!==scope.agentId||t.sessionId!==scope.sessionId||t.branchId!==scope.branchId)throw new BrowserError("Task belongs to a different session/branch",403)}
 // A branch switch (for example changing model in the same chat) orphans the
 // previous branch's task and keeps its profile locked. The currently active
 // branch of that same session may adopt the orphaned task; active sibling
 // branches and subagents cannot.
 private async adoptLocked(t:Task,scope:{agentId:string;sessionId:string;branchId:number}):Promise<Task>{
  if(t.agentId!==scope.agentId||t.sessionId!==scope.sessionId)throw new BrowserError("Task belongs to a different session/branch",403);
  if(t.branchId===scope.branchId)return t;
  if(!scope.sessionId||t.state==="starting")throw new BrowserError("Task belongs to a different session/branch",403);
  const lease=this.live.get(t.id)?.lease;
  if(lease&&lease.expiresAt>Date.now())throw new BrowserError("Browser is currently controlled by a user",409);
  if(await this.scopeCurrent(t))throw new BrowserError("Task belongs to a different session/branch",403);
  if(!await this.scopeCurrent(scope))throw new BrowserError("Browser session changed",409);
  this.onLoginContextChanged?.(t.id);this.onInvalidated?.(t,"stale");
  return this.touch(t.id,x=>{x.branchId=scope.branchId;x.control="agent"});
 }
 async adopt(id:string,scope:{agentId:string;sessionId:string;branchId:number}):Promise<Task>{
  return this.exclusive(id,async()=>this.adoptLocked(this.task(id),scope));
 }
 private profileScopes(profileId:string):Scope[]{
  return this.tasks().filter(t=>!terminal(t.state)&&t.profileId===profileId).map(t=>({taskId:t.id,agentId:t.agentId,sessionId:t.sessionId,profileId:t.profileId}));
 }
 async scopeCurrent(task:{sessionId:string;agentId:string;branchId:number}):Promise<boolean>{
  if(!task.sessionId)return true;
  if(!this.settings().modelEnabled||this.ctx.host.isShuttingDown()||this.ctx.agents.isExtensionDisabled("browser",task.agentId))return false;
  const root=decodeSessionId(task.sessionId);if(!root||root.agentId!==task.agentId)return false;
  try{
   return (await this.ctx.sessions.withSessionDocs(task.sessionId,async(harness,rootId)=>harness.commit(async tx=>{
    const meta=await this.ctx.sessions.readMeta(tx as never,rootId,BACKGROUND_CONTEXT);
    const branch=await ctxBranch(this.ctx,tx,task.branchId,rootId);
    return !!meta&&!meta.deleted&&!meta.archivedAt&&Number(meta.activeConversationId??rootId)===task.branchId&&branch;
   },BACKGROUND_CONTEXT)))===true;
  }catch{return false}
 }
 assertAgentCurrent(t:Task,original:Task){
  if(t.needsObservation||t.generation!==original.generation||t.control!=="agent"||terminal(t.state)||!this.settings().modelEnabled||this.ctx.host.isShuttingDown()||this.ctx.agents.isExtensionDisabled("browser",t.agentId)||this.store.read().requests.some(r=>r.taskId===t.id&&!finished(r.state)))throw new BrowserError("Browser session or authorization changed",409);
 }
 async agent<T>(id:string,scope:{agentId:string;sessionId:string;branchId:number},op:string,args:Record<string,unknown>):Promise<T>{
  return this.exclusive(id,async()=>{const t=await this.adoptLocked(this.task(id),scope);
   if(t.needsObservation)throw new BrowserError("上次浏览器操作结果未确认，请接管检查页面后交还控制权。",409,"browser_observation_required");
   if(this.store.read().requests.some(r=>r.taskId===id&&!finished(r.state)))throw new BrowserError("浏览器正在等待登录或人工操作完成",409,"browser_request_pending");
   if(t.control==="human")throw new BrowserError("浏览器已由用户接管",409);
   if(op==="navigate"&&typeof args.url==="string"){args.url=normalizeAddress(String(args.url));await authorizeOrigin(args.url as string,t,()=>this.store.read().origins,this.forbiddenPorts);}
   if(op==="tab"&&typeof args.url==="string"){args.url=normalizeAddress(String(args.url));await authorizeOrigin(args.url as string,t,()=>this.store.read().origins,this.forbiddenPorts);}
   if(!await this.scopeCurrent(t)){this.onLoginContextChanged?.(id);throw new BrowserError("Browser session or authorization changed",409)}this.assertAgentCurrent(this.task(id),t);
   if(op==="snapshot"||op==="action")args={...args,credentials:this.settings().modelCredentials===true};
   if(op==="snapshot")args={...args,credentialTargets:this.settings().trust==="trusted-host"};
   const driver=this.liveDriver(id).driver;let result:T,info:WorkerResult|undefined;
   if(op==="navigate"||op==="tab"||op==="action"&&args.type==="fill")this.onLoginContextChanged?.(id);
   try{result=await driver.call<T>(op,{...args,taskId:id},op==="navigate"?35000:12000)}
   catch(err){
    // Element/frame checks happen before dispatch: nothing was clicked or typed,
    // so refresh the page state and let the model retry instead of pausing.
    if(err instanceof BrowserError&&err.code==="browser_stale_element"){await this.refreshFrameState(t,driver).catch(()=>{});throw err}
    // Only click/fill can have an irreversible effect whose outcome is unknown.
    // Read-only operations (snapshot/waitPage), navigation, tabs and scroll errors
    // are safe to report and retry after observing fresh state.
    if(op!=="action"||args.type==="scroll"){
     await this.refreshFrameState(t,driver).catch(()=>{});
     if(op==="snapshot")throw new BrowserError("页面正在变化或暂时无法读取，请稍后重新 snapshot。",409,"browser_observation_failed");
     throw err instanceof BrowserError?err:new BrowserError("Browser operation failed",409);
    }
    this.touch(id,x=>{x.needsObservation=true});this.onInvalidated?.(t,"uncertain");throw err
   }
   // The action already succeeded. A failed follow-up state refresh must not
   // turn it into an uncertain task.
   try{info=await driver.call<WorkerResult>("state",{taskId:id})}catch{info=result&&typeof result==="object"&&"viewport" in result&&"tabs" in result?result as unknown as WorkerResult:undefined}
   if(!await this.scopeCurrent(t)){if(info)this.touch(id,x=>this.applyWorker(x,info));this.touch(id,x=>{x.needsObservation=true});this.onLoginContextChanged?.(id);this.onInvalidated?.(t,"stale");throw new BrowserError("Session changed; browser action result uncertain",409)}
   if(info)this.touch(id,x=>this.applyWorker(x,info));return result
  })
 }
 async takeover(id:string,p:Principal,generation:string,revision:number|undefined,requestId:string,assertTransport?:()=>void){
  return this.exclusive(id,async()=>{assertTransport?.();const t=this.task(id);this.match(t,generation,revision);this.assertPermission(p,"control",t);
   const l=this.liveDriver(id);
   if(l.lease&&l.lease.expiresAt>Date.now()){
    if(principalKey(l.lease.principal)!==principalKey(p))throw new BrowserError("Browser is already controlled by another device",409,"browser_controlled_by_other");
    if(l.lease.requestId===requestId){l.lease.expiresAt=Date.now()+30000;return {leaseId:l.lease.id,task:t}}
   }
   if(t.needsObservation){
    const info=await l.driver.call<WorkerResult>("state",{taskId:id});assertTransport?.();this.assertPermission(p,"control",this.task(id));this.match(this.task(id),generation);
    this.touch(id,x=>{this.applyWorker(x,info);x.needsObservation=false});
   }
   const lease:Lease={id:randomUUID(),requestId,principal:p,expiresAt:Date.now()+30000,receipts:new Map()};
   l.lease=lease;this.onLoginContextChanged?.(id);const task=this.touch(id,x=>{x.control="human"});return {leaseId:lease.id,task}
  })
 }
 private verifyLease(t:Task,p:Principal,generation:string,leaseId:string,data?:BrowserData){
  this.match(t,generation);this.assertPermission(p,"control",t,data);const l=this.liveDriver(t.id);
  if(!l.lease||l.lease.id!==leaseId||l.lease.expiresAt<Date.now()||principalKey(l.lease.principal)!==principalKey(p))throw new BrowserError("Control lease expired",409);
  return l
 }
 controlHolder(id:string){const lease=this.live.get(id)?.lease;return lease&&lease.expiresAt>Date.now()?principalKey(lease.principal):undefined}
 holdsControl(id:string,p:Principal){return this.controlHolder(id)===principalKey(p)}
 editTarget(id:string){return this.live.get(id)?.editTarget}
 private applyWorker(t:Task,{editTarget,...info}:WorkerResult){const live=this.live.get(t.id);if(live)live.editTarget=editTarget;Object.assign(t,info)}
 async copySelection(id:string,p:Principal,generation:string,leaseId:string,tabId:string,epoch:number,assertTransport:()=>void){
  return this.exclusive(id,async()=>{
   const check=()=>{
    assertTransport();const t=this.task(id),l=this.verifyLease(t,p,generation,leaseId);this.assertPermission(p,"viewer",t);
    if(t.tabId!==tabId||t.viewport.epoch!==epoch)throw new BrowserError("Frame is stale",409);
    if(this.store.read().requests.some(r=>r.taskId===id&&!finished(r.state)))throw new BrowserError("Clipboard unavailable during login",409);
    return l;
   };
   const l=check(),task=this.task(id);
   const text=await l.driver.call<string>("copySelection",{tabId,epoch,taskId:id},5000);check();return text;
  })
 }
 async heartbeat(id:string,p:Principal,generation:string,leaseId:string,assertTransport?:()=>void){return this.exclusive(id,async()=>{assertTransport?.();const t=this.task(id),l=this.verifyLease(t,p,generation,leaseId);l.lease!.expiresAt=Date.now()+30000;return t})}
 async release(id:string,p:Principal,generation:string,leaseId:string,pendingCompleted=false,beforeRelease?:()=>void,assertTransport?:()=>void){
  return this.exclusive(id,async()=>{assertTransport?.();const t=this.task(id),l=this.verifyLease(t,p,generation,leaseId);beforeRelease?.();l.lease=undefined;
   return this.touch(id,x=>{x.control=x.sessionId?"agent":"human"})
  })
 }
 async manual(id:string,p:Principal,generation:string,leaseId:string,op:string,args:Record<string,unknown>,requestId:string,assertTransport?:()=>void){
  return this.exclusive(id,async()=>{assertTransport?.();const initial=this.store.read(),t=this.task(id,initial),l=this.verifyLease(t,p,generation,leaseId,initial);
   if((op==="navigate"||op==="tab")&&typeof args.url==="string"){
    args.url=normalizeAddress(String(args.url));await authorizeOrigin(args.url as string,t,()=>this.store.read().origins,this.forbiddenPorts);
    assertTransport?.();const fresh=this.store.read();this.verifyLease(this.task(id,fresh),p,generation,leaseId,fresh);
   }
   const before=t.viewport.epoch;
   const receipt=l.lease!.receipts.get(requestId);const hash=createHmac("sha256",this.receiptKey).update(JSON.stringify({op,args})).digest("hex");if(receipt){if(receipt.hash!==hash)throw new BrowserError("Input identity mismatch",409);if(!receipt.task)throw new BrowserError("Earlier browser operation result unknown; observe fresh state before reacquiring",409);return receipt.task}if(l.lease!.receipts.size>=4096)throw new BrowserError("Control lease command limit; reacquire control",429);
   if(op==="manual"&&(args.viewportEpoch!==before||args.tabId!==t.tabId))throw new BrowserError("Frame is stale",409,"browser_input_stale");
   l.lease!.expiresAt=Date.now()+30000;
   // Mark attempted before IPC. A timeout cannot replay a click or text.
   l.lease!.receipts.set(requestId,{hash});
   let result:WorkerResult;
    try{result=await l.driver.call<WorkerResult>(op,{...args,epoch:op==="manual"?before:undefined,taskId:id},op==="navigate"?35000:12000);assertTransport?.()}
    catch(e){
     if(op==="manual"&&e instanceof BrowserError&&(e.code==="browser_input_stale"||e.code==="browser_input_rejected")){
      // Confirmed pre-dispatch rejection: don't replay it or revoke a valid lease.
      if(e.code==="browser_input_rejected")l.lease!.receipts.delete(requestId);
      await this.refreshFrameState(t,l.driver).catch(()=>{});throw e;
     }
     l.lease=undefined;this.touch(id,x=>{x.control=x.sessionId?"agent":"human";x.needsObservation=true});this.onInvalidated?.(t,"uncertain");throw e
    }
    const currentData=this.store.read(),current=this.task(id,currentData);
    if(!l.lease||l.lease.expiresAt<=Date.now()||!this.permissions(p,"control",current,currentData)){l.lease=undefined;this.touch(id,x=>{this.applyWorker(x,result);x.control=x.sessionId?"agent":"human";x.needsObservation=true});this.onInvalidated?.(t,"uncertain");throw new BrowserError("Control revoked; result uncertain",409)}
   // Motion still receives full worker state; write any real change immediately,
   // but coalesce unchanged activity updates to one per second.
   const {editTarget,...info}=result;
   const unchangedMotion=op==="manual"&&(args.type==="move"||args.type==="wheel")&&Date.now()-current.lastActivity<1000&&
    this.editTarget(id)===editTarget&&Object.entries(info).every(([key,value])=>JSON.stringify((current as unknown as Record<string,unknown>)[key])===JSON.stringify(value));
   const updated=unchangedMotion?current:this.touch(id,x=>this.applyWorker(x,result));l.lease!.receipts.set(requestId,{hash,task:updated});if(updated.viewport.epoch!==before)this.onInvalidated?.(updated,"stale");return updated
  })
 }
 private async refreshFrameState(t:Task,driver:BrowserDriver){
  const info=await driver.call<WorkerResult>("state",{taskId:t.id});
  const changed=t.viewport.epoch!==info.viewport.epoch||t.tabId!==info.tabId;
  if(!changed&&t.credentialFocus===info.credentialFocus&&this.editTarget(t.id)===info.editTarget)return;
  const updated=this.touch(t.id,x=>this.applyWorker(x,info));
  if(changed)this.onInvalidated?.(updated,"stale");
 }
 private frames=new Map<string,{last:number;lastPassive?:number}>();
 async frame(id:string,p:Principal):Promise<Frame>{
  const viewerTask=()=>{const data=this.store.read(),t=this.task(id,data);this.assertPermission(p,"viewer",t,data);return t};
  viewerTask();
  const now=Date.now(),last=this.frames.get(id),controller=this.controlHolder(id),controlled=controller===principalKey(p);
  // Limit active viewing to about 12 frames per second. Passive clients share a
  // separate 480ms allowance, so an active controller cannot starve them.
  const interval=controller?80:480;
  if(last&&(now-last.last<interval||!controlled&&last.lastPassive!==undefined&&now-last.lastPassive<480))throw new BrowserError("Frame rate limited",429);
  this.frames.set(id,{last:now,lastPassive:controlled?last?.lastPassive:now});
  // Frames are disposable; do not queue them or occupy both shared IPC slots.
  const group=this.live.get(id)?.group;
  if(this.locks.has(id)||group?.capturing)throw new BrowserError("Frame temporarily unavailable",409);
  if(group)group.capturing=true;
  try{return await this.exclusive(id,async()=>{const t=viewerTask(),driver=this.liveDriver(id).driver;
   const f=await driver.call<{bytes:string;generation:string;tabId:string;epoch:number;viewport:{width:number;height:number}}>("frame",{taskId:id});
   if(t.viewport.epoch!==f.epoch||t.tabId!==f.tabId||t.credentialFocus)await this.refreshFrameState(t,driver);
   viewerTask();
   return {bytes:Buffer.from(f.bytes,"base64"),generation:f.generation,tabId:f.tabId,viewport:{...f.viewport,epoch:f.epoch}}
  })}finally{if(group)group.capturing=false}
 }
 async privateCall<T>(id:string,op:string,args:Record<string,unknown>){return this.liveDriver(id).driver.call<T>(op,{...args,taskId:id})}
 async revokeDevice(deviceId:string){for(const t of this.tasks().filter(t=>!terminal(t.state))){const l=this.live.get(t.id);if(l?.lease?.principal.kind==="device"&&l.lease.principal.id===deviceId&&!this.permissions(l.lease.principal,"control",t)){await this.exclusive(t.id,async()=>{l.lease=undefined;this.touch(t.id,x=>{x.control=x.sessionId?"agent":"human"});this.onInvalidated?.(t,"cancelled")})}}}
 recheckNetwork(){for(const live of this.live.values())live.proxy.recheck()}
 async stop(id:string,state:"lost"|"stopped"="stopped",shouldStop?:(data:BrowserData,task:Task)=>boolean){
  return this.exclusive(id,async()=>{const data=this.store.read(),t=data.tasks.find(x=>x.id===id);if(!t)throw new BrowserError("Browser task not found",404);
   if(terminal(t.state)||shouldStop&&!shouldStop(data,t))return t;
   this.touch(id,x=>{x.state="stopping"});const l=this.live.get(id);this.live.delete(id);this.frames.delete(id);this.onInvalidated?.(t,"cancelled");
   // A missing worker or unacknowledged close is not proof of cleanup.
   let clean=false;
   if(l){
    const group=l.group;
    if(group){
     group.tasks.delete(id);
     if(group.hostTaskId===id)group.hostTaskId=group.tasks.values().next().value??"";
    }
    const last=!group||group.tasks.size===0;
    // Block another startup from attaching to a worker whose close is in flight.
    if(last&&group&&this.groups.get(t.profileId)===group)this.groups.delete(t.profileId);
    try{
     if(last){await l.driver.close();clean=await this.available(t.profilePath)}
     else clean=(await l.driver.call<{closed:boolean}>("closeTask",{taskId:id},8000))?.closed===true;
    }catch{/* unconfirmed cleanup remains visible */}
    finally{if(last&&group){group.proxy.close();if(this.groups.get(t.profileId)===group)this.groups.delete(t.profileId)}}
   }
   return this.touch(id,x=>{x.state=clean?state:"lost";x.cleanupUncertain=!clean;x.rssMb=null})
  })
 }
 // Dismiss management-list records only. Keep task identity, history and
 // request receipts intact; never hide an unconfirmed cleanup.
 async dismiss(id:string){
  return this.exclusive(id,async()=>{const t=this.task(id);
   if(!terminal(t.state)||t.cleanupUncertain!==false||this.live.has(id))throw new BrowserError("Browser cleanup has not been confirmed",409);
   return t.dismissed?t:this.touch(id,x=>{x.dismissed=true});
  })
 }
 async retryCleanup(id:string){
  return this.exclusive(id,async()=>{const t=this.task(id);
   if(!terminal(t.state)||this.live.has(id))throw new BrowserError("Browser task is still active",409);
   if(t.cleanupUncertain===false)return t;
   // A shared worker may still serve healthy siblings. Never run process-level
   // orphan cleanup until every task on its profile has stopped.
   if(this.tasks().some(other=>other.id!==id&&other.profileId===t.profileId&&!terminal(other.state)))throw new BrowserError("Other browser tasks are still active",409);
   // Existing identity-verified orphan cleanup. Missing or mismatched
   // process proof must remain uncertain, not be silently dismissed.
   const clean=await this.cleaner(t);
   if(!clean&&t.cleanupUncertain===true&&t.rssMb===null)return t;
   return this.touch(id,x=>{x.cleanupUncertain=!clean;x.rssMb=null})
  })
 }
 async stopAll(){await Promise.all(this.tasks().filter(t=>!terminal(t.state)).map(t=>this.stop(t.id).catch(()=>{})));return this.tasks().every(t=>terminal(t.state)&&t.cleanupUncertain===false)}
}
