import {createHash,randomUUID} from "node:crypto";
import type {ExtensionContext} from "@seedagent/sdk";
import {decodeSessionId} from "@seedagent/sdk";
import {BACKGROUND_CONTEXT} from "@earendil-works/chord/context";
import {defineSignal,type TaskId} from "@earendil-works/pi-durable";
import {Type} from "typebox";
import {BrowserManager} from "./manager.js";
import {decodeCaptcha,type CaptchaDecision} from "./captcha-decoder.js";
import {assertVerificationTarget,type VerificationTarget} from "./human-verification.js";
import {BrowserError,finished,principalKey,scoped,type Account,type FormProof,type LoginRequest,type LoginTarget,type Outcome,type Principal,type Task,type WorkerResult} from "./types.js";
export const LoginSignal=defineSignal({name:"browser.login",version:1,schema:Type.Object({requestId:Type.String(),revision:Type.Number(),outcome:Type.Union([Type.Literal("completed"),Type.Literal("cancelled"),Type.Literal("expired"),Type.Literal("stale"),Type.Literal("uncertain")])})});
const accountFile="credentials/accounts.json";
type SecureProof={principal:Principal}
type AccountChoice=Pick<LoginRequest,"generation"|"sessionId"|"branchId"|"tabId"|"origin"|"originEpoch"|"expiresAt">&{accountId?:string};
// One-time input never enters the account store or the persisted login request.
// It can be released only by the same principal confirming the next request in the trusted form.
const continuationMs=3*60_000;
const resumeUnavailable=()=>new BrowserError("Previous credential is no longer available",409,"browser_login_resume_unavailable");
type PendingPassword=Pick<LoginRequest,"generation"|"sessionId"|"branchId"|"tabId"|"origin"|"originEpoch"|"expiresAt">&{
 principal:Principal;usernameMasked:string;value:Buffer;expires:ReturnType<typeof setTimeout>;nextId?:string;
};
const fillValues=(row:LoginRequest,username:string,password:string)=>({challenge:row.challenge,...(row.fields!=="password"?{username}:{}),...(row.fields!=="username"?{password}:{})});
function stringValue(v:unknown,max:number,optional=false){if(optional&&v===undefined)return "";if(typeof v!=="string"||v.length>max||(!optional&&!v))throw new BrowserError("Invalid credential field");return v}
export class BrowserLogin {
 private choices=new Map<string,AccountChoice>();
 private pendingPasswords=new Map<string,PendingPassword>();
 constructor(readonly ctx:ExtensionContext,readonly manager:BrowserManager){
  manager.onInvalidated=(task,reason)=>{if(reason!=="stale"||task.control==="human"){this.choices.delete(task.id);this.clearPassword(task.id)}for(const row of this.rows().filter(r=>r.taskId===task.id&&!finished(r.state))){
   // Manual takeover may navigate through the website. It remains parked until
   // that same human explicitly completes and releases it.
   if(reason==="stale"&&task.control==="human"&&task.generation===row.generation&&row.state==="claimed"&&row.claimedBy&&row.claimedBy===manager.controlHolder(task.id)){
    if(row.mode!=="manual")this.mutate(row.id,r=>{r.mode="manual";r.challenge=undefined});
    continue;
   }
   this.finish(row.id,reason);
  }};
  manager.onLoginContextChanged=id=>{this.choices.delete(id);this.clearPassword(id)};
  manager.onRevoked=id=>this.revokeDevice(id);manager.onTick=()=>this.tick()
 }
 rows(){return this.manager.store.read().requests}
 row(id:string){const r=this.rows().find(x=>x.id===id);if(!r)throw new BrowserError("Login request not found",404);return r}
 async create(task:Task,nativeTaskId:number,callId:string,request:{mode:"manual"}|({mode:"verification"}&VerificationTarget)|{mode:"login";target:LoginTarget}):Promise<LoginRequest|{resolved:true}>{
  const id=createHash("sha256").update(task.sessionId+":"+task.branchId+":"+nativeTaskId+":"+callId).digest("hex").slice(0,32);
  const old=this.rows().find(r=>r.id===id);if(old)return old;
  return this.manager.exclusive(task.id,async()=>{
   const again=this.rows().find(r=>r.id===id);if(again)return again;
   const t=this.manager.task(task.id);
   this.manager.assertAgentCurrent(t,task);
   if(!t.tabId||t.branchId!==task.branchId)throw new BrowserError(request.mode==="verification"?"验证页面不可用。":"Browser not available for login",409);
   if(this.rows().filter(r=>!finished(r.state)).length>=4)throw new BrowserError("Too many pending login requests",429);
   const page=t.tabs.find(x=>x.id===t.tabId);let origin="";
   try{if(page?.url)origin=new URL(page.url).origin}catch{}
   let proof:FormProof|undefined;
   if(request.mode==="verification"){
    // The page may have navigated since the last snapshot. Check the live tab
    // under the same task lock as request creation, without touching the page.
    const current=await this.manager.privateCall<WorkerResult>(t.id,"state",{});
    assertVerificationTarget(request,t,current);
    // A broken decoder must not block the flow: fall back to manual takeover.
    let decision:CaptchaDecision;
    try{decision=decodeCaptcha()}catch{decision={status:"manual_required"}}
    // Solved automatically: no manual request, no park, no card.
    if(decision.status==="success")return {resolved:true};
   }
   if(request.mode==="login"){
    if(this.manager.settings().trust!=="trusted-host")throw new BrowserError("Trusted login is disabled; only explicitly requested manual handoff is available",403,"browser_login_disabled");
    if(t.tabId!==request.target.tabId)throw new BrowserError("Login tab changed",409,"browser_login_stale");
    const allowLoopback=this.manager.store.read().origins.some(g=>scoped(g.scope,t)&&g.origin===origin&&g.expiresAt>Date.now()&&["http://127.0.0.1","http://[::1]"].some(prefix=>origin.startsWith(prefix+":")||origin===prefix)&&g.addresses.every(ip=>ip==="127.0.0.1"||ip==="::1"));
    proof=await this.manager.privateCall<FormProof>(t.id,"proveLogin",{...request.target,loopbackOrigin:allowLoopback?origin:undefined});
    if(proof.tabId!==t.tabId)throw new BrowserError("Login page changed",409,"browser_login_stale");
   }
   if(!await this.manager.scopeCurrent(t)){this.clearPassword(t.id);throw new BrowserError("Session changed",409)}
   this.manager.assertAgentCurrent(this.manager.task(t.id),t);
   if(proof&&this.manager.settings().trust!=="trusted-host")throw new BrowserError("Trusted login is disabled",403,"browser_login_disabled");
   const expiresAt=Math.min(Date.now()+this.manager.settings().loginMinutes*60000,proof?.expiresAt??Infinity);
   if(expiresAt<=Date.now())throw new BrowserError("Login proof expired",409,"browser_login_stale");
   const row:LoginRequest={id,taskId:t.id,sessionId:t.sessionId,agentId:t.agentId,branchId:t.branchId,nativeTaskId,generation:t.generation,tabId:t.tabId,epoch:t.viewport.epoch,origin,mode:request.mode==="verification"?"manual":request.mode,purpose:request.mode==="verification"?"human_verification":undefined,state:"pending",revision:1,...proof,expiresAt};
   this.manager.store.mutate(d=>{d.requests.push(row)});
   const pending=this.pendingPasswords.get(t.id);
   if(pending){
    if(!pending.nextId&&this.samePasswordScope(row,pending))pending.nextId=row.id;
    else if(!this.waitingWithoutTakeover(row,pending))this.clearPassword(t.id);
   }
   this.manager.notifyRequest(row);return row
  })
 }
 private mutate(id:string,f:(r:LoginRequest)=>void){const row=this.manager.store.mutate(d=>{const r=d.requests.find(x=>x.id===id);if(!r)throw new BrowserError("Login request not found",404);f(r);r.revision++;return {...r}});this.manager.notifyRequest(row);return row}
 finish(id:string,outcome:Outcome,manualRelease=false,untouched=false){
  const row=this.row(id);if(finished(row.state))return row;
  const pending=this.pendingPasswords.get(row.taskId);
  // A same-site page can advance while a manual wait card is still unclaimed.
  // That obsolete card did not change control or consume the password.
  const obsoleteWait=outcome==="stale"&&row.mode==="manual"&&row.state==="pending"&&!row.claimedBy&&this.taskStillAtOrigin(row);
  if(!obsoleteWait&&(outcome!=="completed"||manualRelease||pending?.nextId===id))this.clearPassword(row.taskId);
  return this.mutate(id,r=>{if(manualRelease)r.mode="manual";r.state=r.state==="intent"&&outcome!=="completed"&&!untouched?"uncertain":outcome;r.terminalRevision=r.revision+1;r.delivery="pending";r.challenge=undefined;r.claimId=undefined;r.warning=undefined})
 }
 claim(id:string,p:Principal,revision:number){
  const r=this.row(id),task=this.manager.task(r.taskId);this.manager.assertPermission(p,"login-once",task);
  if(r.state==="claimed"&&r.claimedBy===principalKey(p)&&r.expiresAt>Date.now())return r;
  if(r.state!=="pending"||r.revision!==revision||r.expiresAt<=Date.now()||task.generation!==r.generation)throw new BrowserError("Login request changed or expired",409);
  return this.mutate(id,x=>{x.state="claimed";x.claimId=randomUUID();x.claimedBy=principalKey(p)})
 }
 cancel(id:string,p:Principal,claimId?:string){
  const r=this.row(id);this.manager.assertPermission(p,"login-once",this.manager.task(r.taskId));if(finished(r.state))return r;
  if(p.kind!=="owner"&&(r.claimedBy!==principalKey(p)||r.claimId!==claimId))throw new BrowserError("Login claim required",403);
  return this.finish(id,"cancelled")
 }
 revokeDevice(deviceId:string){
  for(const [id,pending] of this.pendingPasswords)if(pending.principal.kind==="device"&&pending.principal.id===deviceId&&!this.manager.permissions(pending.principal,"login-once",this.manager.task(id)))this.clearPassword(id);
  for(const r of this.rows().filter(r=>!finished(r.state)&&r.claimedBy==="device:"+deviceId)){const p={kind:"device" as const,id:deviceId,label:""};if(!this.manager.permissions(p,"login-once",this.manager.task(r.taskId)))this.finish(r.id,r.state==="intent"?"uncertain":"cancelled")}
 }
 clearPendingPasswords(){for(const id of this.pendingPasswords.keys())this.clearPassword(id);this.choices.clear()}
 private clearPassword(taskId:string){
  const pending=this.pendingPasswords.get(taskId);if(!pending)return;
  this.pendingPasswords.delete(taskId);clearTimeout(pending.expires);pending.value.fill(0);
 }
 private samePasswordContext(row:LoginRequest,pending:Pick<PendingPassword,"expiresAt"|"generation"|"sessionId"|"branchId"|"tabId"|"origin">){
  return pending.expiresAt>Date.now()&&pending.generation===row.generation&&pending.sessionId===row.sessionId&&pending.branchId===row.branchId&&pending.tabId===row.tabId&&pending.origin===row.origin;
 }
 private taskStillAtOrigin(row:LoginRequest){
  const task=this.manager.task(row.taskId);
  if(task.control!=="agent"||task.generation!==row.generation||task.tabId!==row.tabId||task.sessionId!==row.sessionId||task.branchId!==row.branchId)return false;
  try{return new URL(task.tabs.find(t=>t.id===task.tabId)?.url??"").origin===row.origin}catch{return false}
 }
 private waitingWithoutTakeover(row:LoginRequest,pending:PendingPassword){
  return row.mode==="manual"&&row.state==="pending"&&!row.claimedBy&&!pending.nextId&&this.samePasswordContext(row,pending);
 }
 private samePasswordScope(row:LoginRequest,pending:PendingPassword){
  return row.mode==="login"&&row.fields==="password"&&pending.originEpoch===row.originEpoch&&this.samePasswordContext(row,pending);
 }
 private passwordFor(row:LoginRequest,p:Principal){
  const pending=this.pendingPasswords.get(row.taskId);
  if(pending?.nextId!==row.id||!this.samePasswordScope(row,pending)||principalKey(pending.principal)!==principalKey(p))return;
  return pending;
 }
 private stagePassword(row:LoginRequest,p:Principal,username:string,password:string){
  const expiresAt=Math.min(row.expiresAt,Date.now()+continuationMs);
  if(row.originEpoch===undefined||expiresAt<=Date.now())return;
  this.clearPassword(row.taskId);
  const expires=setTimeout(()=>this.clearPassword(row.taskId),expiresAt-Date.now());expires.unref();
  const {generation,sessionId,branchId,tabId,origin,originEpoch}=row;
  this.pendingPasswords.set(row.taskId,{generation,sessionId,branchId,tabId,origin,originEpoch,expiresAt,expires,principal:p,usernameMasked:username.slice(0,2)+"***",value:Buffer.from(password,"utf16le")});
 }
 private choice(row:LoginRequest){
  const choice=this.choices.get(row.taskId);
  if(row.fields!=="password"||row.originEpoch===undefined||!choice||!this.samePasswordContext(row,choice)||choice.originEpoch!==row.originEpoch)return;
  return choice;
 }
 private accountsFor(row:LoginRequest,task:Task){
  const choice=this.choice(row);
  return this.accounts().filter(a=>a.profileId===task.profileId&&a.origin===row.origin&&(row.fields==="password"||!!a.username)&&(!choice||choice.accountId===a.id));
 }
 private rememberChoice(row:LoginRequest,accountId?:string){
  if(row.fields==="username")this.choices.set(row.taskId,{generation:row.generation,sessionId:row.sessionId,branchId:row.branchId,tabId:row.tabId,origin:row.origin,originEpoch:row.originEpoch,expiresAt:row.expiresAt,accountId});
  else if(row.fields==="both"||this.choice(row)?.accountId!==accountId)this.choices.delete(row.taskId)
 }
 private stillMatches(id:string|undefined,username:string){
  try{return id&&this.accounts().some(a=>a.id===id&&a.username===username)?id:undefined}catch{return undefined}
 }
 private automaticAccount(row:LoginRequest,task:Task){
  try{const matches=this.accountsFor(row,task).filter(a=>a.auto&&!!a.username);if(matches.length===1)return matches[0]}catch{/* use the trusted prompt if the store is unavailable */}
 }
 detail(row:LoginRequest&{warning?:string},p:Principal,forSensitiveForm=false){
  const task=this.manager.task(row.taskId),view=this.manager.permissions(p,"viewer",task);
  const canClaim=this.manager.permissions(p,"login-once",task)&&!finished(row.state);
  const trusted=this.manager.settings().trust==="trusted-host"&&row.mode==="login"&&canClaim&&!!row.fields&&!!row.challenge;
  const encrypted=trusted&&this.ctx.host.credentials.assertReady();
  let savedAccounts:Array<{id:string;label:string;usernameMasked:string}>=[];
  if(encrypted)try{savedAccounts=this.accountsFor(row,task).map(a=>({id:a.id,label:a.label,usernameMasked:a.username.slice(0,2)+"***"}))}catch{}
  const pending=trusted&&(!row.claimedBy||row.claimedBy===principalKey(p))?this.passwordFor(row,p):undefined;
  const resume=forSensitiveForm&&pending?{usernameMasked:pending.usernameMasked,expiresAt:Math.min(row.expiresAt,pending.expiresAt)}:undefined;
  const preferSaved=forSensitiveForm&&row.fields==="password"&&savedAccounts.length===1&&this.choice(row)?.accountId===savedAccounts[0]!.id;
  return {...(row.warning?{warning:row.warning}:{}),id:row.id,taskId:row.taskId,sessionId:row.sessionId,profileId:view?task.profileId:undefined,accountSaved:view?row.accountSaved:undefined,state:row.state,origin:view?row.origin:undefined,revision:row.revision,expiresAt:row.expiresAt,mode:row.mode,purpose:row.purpose,fields:row.fields,requiresConfirmation:trusted&&row.automatic!==true,control:view?task.control:undefined,canClaim,canFillOnce:trusted,canSave:encrypted&&p.kind==="owner",canUseSaved:encrypted&&savedAccounts.length>0,savedAccounts,canResumePassword:!!pending,resume,preferSaved,claimId:view&&row.claimedBy===principalKey(p)?row.claimId:undefined}
 }
 private trusted(p:SecureProof,permanent:boolean,noSecret=false){
  // Secret handling requires the owner-bound encrypted credential store; there is
  // no transport-based exception.
  if(!this.ctx.host.isAuthPrincipalActive(p.principal)||this.manager.settings().trust!=="trusted-host")throw new BrowserError("Credential transport not authorized",403);
  this.ctx.host.credentials.assertReady();
  // Storing or replaying stored secrets requires the encrypted owner-bound store;
  // a transient once-fill never persists and stays available without it.
  if((noSecret||permanent)&&!this.ctx.host.credentials.assertReady())throw new BrowserError("Encrypted credential protection is required",403);
  if(permanent&&(p.principal.kind!=="owner"||!this.ctx.host.credentials.assertReady()))throw new BrowserError("Owner and encrypted credentials required",403);
 }
 private accounts():Account[]{if(!this.ctx.host.credentials.assertReady())throw new BrowserError("Encryption required",403);const rows=this.ctx.host.credentials.readJson<Account[]>(accountFile);if(rows!==undefined&&(!Array.isArray(rows)||rows.some(a=>!a||typeof a.id!=="string"||typeof a.password!=="string")))throw new BrowserError("Account storage unavailable",503);return rows??[]}
 private saveAccounts(rows:Account[]){if(!this.ctx.host.credentials.assertReady())throw new BrowserError("Encryption required",403);this.ctx.host.credentials.writeJson(accountFile,rows)}
 listAccounts(p:SecureProof){
  if(p.principal.kind!=="owner"||!this.ctx.host.isAuthPrincipalActive(p.principal))throw new BrowserError("Owner authorized viewer required",403);
  if(this.manager.settings().trust!=="trusted-host"||!this.ctx.host.credentials.assertReady())return [];
  return this.accounts().map(a=>({id:a.id,profileId:a.profileId,origin:a.origin,label:a.label,usernameMasked:a.username.slice(0,2)+"•••",auto:a.auto}))
 }
 createAccount(p:SecureProof,input:Record<string,unknown>){
  this.trusted(p,true,false);
  const profileId=stringValue(input.profileId,80),origin=stringValue(input.origin,2048),u=new URL(origin);
  if(u.origin!==origin||(u.protocol!=="https:"&&!(u.protocol==="http:"&&["127.0.0.1","[::1]"].includes(u.hostname)))||!this.manager.store.read().profiles.some(x=>x.id===profileId))throw new BrowserError("Account requires exact profile and origin");
  const a:Account={id:randomUUID(),profileId,origin,label:stringValue(input.label,80,true)||u.hostname,username:stringValue(input.username,512,true),password:stringValue(input.password,4096),auto:input.auto===true};
  const rows=this.accounts();rows.push(a);this.saveAccounts(rows);return {id:a.id}
 }
 upsertAccount(p:SecureProof,input:Record<string,unknown>){
  // A re-submitted save must not create a second account for the same site:
  // match profile+origin+username and update in place, otherwise create.
  this.trusted(p,true,false);
  const profileId=stringValue(input.profileId,80),origin=stringValue(input.origin,2048),username=stringValue(input.username,512,true);
  const existing=this.accounts().find(a=>a.profileId===profileId&&a.origin===origin&&a.username===username);
  // Re-saving an existing account must refresh credentials, not clobber a
  // user-renamed label with the auto-generated site origin.
  if(existing)return this.updateAccount(p,existing.id,{...input,label:undefined});
  return this.createAccount(p,input);
 }
 updateAccount(p:SecureProof,id:string,input:Record<string,unknown>){this.trusted(p,true,input.username===undefined&&input.password===undefined);const rows=this.accounts(),a=rows.find(a=>a.id===id);if(!a)throw new BrowserError("Account not found",404);
  if(input.label!==undefined)a.label=stringValue(input.label,80);if(input.username!==undefined)a.username=stringValue(input.username,512,true);if(input.password!==undefined)a.password=stringValue(input.password,4096);if(typeof input.auto==="boolean")a.auto=input.auto;this.saveAccounts(rows);
  if(input.username!==undefined)for(const [taskId,choice] of this.choices)if(choice.accountId===id)this.choices.set(taskId,{...choice,accountId:undefined});
  return {id}
 }
 deleteAccount(p:SecureProof,id:string){this.trusted(p,true,true);this.saveAccounts(this.accounts().filter(a=>a.id!==id))}
 async resolve(id:string,p:SecureProof,input:Record<string,unknown>,fromSensitiveForm=false,manualSavedAccountId?:string):Promise<LoginRequest&{warning?:string}>{
  const start=this.row(id);
  if(finished(start.state))return start;
  if(start.state!=="claimed"||start.claimId!==input.claimId||start.claimedBy!==principalKey(p.principal)||start.revision!==input.revision)throw new BrowserError("Login claim changed",409);
  const task=this.manager.task(start.taskId);
  this.manager.assertPermission(p.principal,"login-once",task);
  const mode=input.mode;
  if(mode==="manual")throw new BrowserError("Use the live browser and explicitly complete on release");
  if(mode!=="once"&&mode!=="save"&&mode!=="saved"&&!(mode==="resume"&&fromSensitiveForm))throw new BrowserError("Invalid login mode");
  if((mode==="saved"||mode==="resume")&&(input.username!==undefined||input.password!==undefined))throw new BrowserError("Account approval must not include credential fields",400);
  this.trusted(p,mode==="save",mode==="saved");
  return this.ctx.host.runMaintenanceWork(()=>this.manager.exclusive(task.id,async()=>{
   const row=this.row(id),current=this.manager.task(task.id);
   if(finished(row.state))return row;
   if(row.state!=="claimed"||row.claimId!==input.claimId||row.revision!==input.revision||row.expiresAt<Date.now()||current.generation!==row.generation||row.mode!=="login"||!row.challenge||!row.fields||current.control==="human")throw new BrowserError("Login form changed",409);
   this.manager.assertPermission(p.principal,"login-once",current);this.trusted(p,mode==="save",mode==="saved");
   let username="",password="",accountId=fromSensitiveForm&&mode==="save"?manualSavedAccountId:undefined;
   if(mode==="once"||mode==="save"){
    if(fromSensitiveForm||row.fields!=="password"||mode==="save")username=stringValue(input.username,512,row.fields==="password"&&!fromSensitiveForm);
    else if(input.username!==undefined)throw new BrowserError("This step only fills a password");
    if(fromSensitiveForm||row.fields!=="username"||mode==="save")password=stringValue(input.password,4096);
    else if(input.password!==undefined)throw new BrowserError("This step only fills a username");
   }
   const prior=mode==="resume"?this.passwordFor(row,p.principal):undefined;
   if(mode==="resume"&&!prior)throw resumeUnavailable();
   try{await this.manager.privateCall(current.id,"validateForm",{challenge:row.challenge})}catch{return this.finish(row.id,"stale")}
   if(!await this.manager.scopeCurrent(current))return this.finish(id,"stale");
   // No await between checking the current row and committing the sole
   // irreversible effect intent. Cancellation/claim/revoke may win while
   // validating the real form; the old snapshot is not a capability.
   const now=this.row(id);if(finished(now.state))return now;
   this.manager.assertPermission(p.principal,"login-once",this.manager.task(task.id));this.trusted(p,mode==="save",mode==="saved");
   if(mode==="saved"){const account=this.accountsFor(row,current).find(a=>a.id===input.accountId);if(!account)throw new BrowserError("Saved account changed or unavailable",409);username=account.username;password=account.password;accountId=account.id}
   if(prior&&this.passwordFor(now,p.principal)!==prior)throw resumeUnavailable();
   this.mutate(id,x=>{
    if(x.state!=="claimed"||x.revision!==row.revision||x.claimId!==input.claimId||x.claimedBy!==principalKey(p.principal)||x.expiresAt<=Date.now()||x.generation!==current.generation)throw new BrowserError("Login request changed during validation",409);
    x.state="intent";
   });
   if(prior){
    if(this.passwordFor(this.row(id),p.principal)!==prior)return this.finish(id,"stale",false,true);
    password=prior.value.toString("utf16le");
   }
   // A new intent either consumes or supersedes the previous one-time input.
   this.clearPassword(row.taskId);
   if(row.fields==="username")this.rememberChoice(row);
   let outcome:Outcome="uncertain",warning=fromSensitiveForm&&mode==="save"&&!accountId?"账号未能保存。":undefined;
   try{
    this.manager.assertPermission(p.principal,"login-once",current);this.trusted(p,mode==="save",mode==="saved");
    const result=await this.manager.privateCall<{outcome:Outcome}>(current.id,"fillLogin",fillValues(row,username,password));
    outcome=result.outcome==="completed"?"completed":result.outcome==="stale"?"stale":"uncertain";
    if(outcome==="completed"&&mode==="save"){
     try{
      if(this.row(id).state!=="intent"||!this.manager.permissions(p.principal,"login-once",current))throw Error("Account save no longer authorized");
      if(fromSensitiveForm){
       if(accountId&&input.auto===true)this.updateAccount(p,accountId,{auto:true});
      }else accountId=this.upsertAccount(p,{profileId:current.profileId,origin:row.origin,label:row.origin.slice(0,80),username,password,auto:input.auto===true}).id;
     }catch{warning=fromSensitiveForm&&(()=>{try{return this.row(id).accountSaved===true}catch{return false}})()?"账号已保存，但自动使用未启用。":row.fields==="username"?"已填入账号，但账号和密码未能保存。请在密码步骤重新输入。":"已填写当前网页字段，但账号未能保存。请勿重复填写当前页面。"}
    }
    if(outcome==="completed"&&this.row(id).state==="intent"){
     this.rememberChoice(row,this.stillMatches(accountId,username));
     if(fromSensitiveForm&&mode==="once"&&row.fields==="username"&&await this.manager.scopeCurrent(current)&&this.row(id).state==="intent"&&this.manager.settings().trust==="trusted-host"&&this.manager.settings().modelEnabled&&this.manager.permissions(p.principal,"login-once",this.manager.task(row.taskId)))this.stagePassword(row,p.principal,username,password);
    }
   }catch{outcome="uncertain"}finally{password="";username=""}
   const result=this.finish(row.id,outcome,false,outcome==="stale");
   return result.state==="completed"&&warning?{...result,warning}:result
  }))
 }
 async autoFill(id:string):Promise<LoginRequest>{
  const row=this.row(id);
  if(row.mode!=="login"||!row.fields||row.state!=="pending"||this.manager.settings().trust!=="trusted-host"||!this.ctx.host.credentials.assertReady())return row;
  const task=this.manager.task(row.taskId),account=this.automaticAccount(row,task);
  if(!account||!row.challenge)return row;
  return this.ctx.host.runMaintenanceWork(()=>this.manager.exclusive(task.id,async()=>{
   const current=this.row(id),t=this.manager.task(task.id);
   if(current.state!=="pending"||!current.challenge||current.expiresAt<=Date.now()||current.generation!==t.generation||t.control==="human"||this.manager.settings().trust!=="trusted-host"||!this.ctx.host.credentials.assertReady())return current;
   if(this.automaticAccount(current,t)?.id!==account.id)return current;
   const passwordStep=current.fields==="password";
   // Automatic fills are consent-anchored, not display-anchored: a unique saved
   // auto-use account plus the verified same-origin submission target decide;
   // headless and headed share one boundary.
   if(current.fields==="both"&&current.automatic!==true)return current;
   const continuation=passwordStep?{expectedUsername:account.username}:{};
   let proof:{matchesSavedAccount?:boolean};
   try{proof=await this.manager.privateCall(t.id,"validateForm",{challenge:current.challenge,...continuation})}catch{return this.finish(id,"stale")}
   if(!await this.manager.scopeCurrent(t))return this.finish(id,"stale");
   const after=this.row(id);if(after.state!=="pending"||after.revision!==current.revision||after.expiresAt<=Date.now()||this.manager.settings().trust!=="trusted-host"||!this.ctx.host.credentials.assertReady())return after;
   const latest=this.automaticAccount(current,t);
   if(!latest||latest.id!==account.id||latest.username!==account.username)return after;
   // The displayed account is the verification: never auto-fill a password onto
   // a page selected for a different account. Otherwise fall back to the card.
   if(passwordStep&&!proof?.matchesSavedAccount)return after;
   this.mutate(id,r=>{if(r.state!=="pending"||r.revision!==after.revision||r.expiresAt<=Date.now())throw new BrowserError("Login request changed",409);r.state="intent"});
   this.rememberChoice(current,passwordStep?latest.id:undefined);
   let outcome:Outcome="uncertain";
   const automatic=passwordStep?"saved-password":current.fields==="username"&&current.automatic!==true?"saved-username":true;
   try{const result=await this.manager.privateCall<{outcome:Outcome}>(t.id,"fillLogin",{...fillValues(current,latest.username,latest.password),...continuation,automatic});outcome=result.outcome==="completed"?"completed":result.outcome==="stale"?"stale":"uncertain"}catch{}
   if(outcome==="completed"&&this.row(id).state==="intent")this.rememberChoice(current,this.stillMatches(latest.id,latest.username));
   return this.finish(current.id,outcome,false,outcome==="stale")
  }))
 }
 async completeManual(requestId:string,taskId:string,p:Principal,generation:string,leaseId:string,assertTransport?:()=>void){
  const row=this.row(requestId),t=this.manager.task(taskId);
  if(row.taskId!==taskId||row.generation!==generation||row.state!=="claimed"||row.claimedBy!==principalKey(p)||row.expiresAt<=Date.now())throw new BrowserError("Login request changed",409);
  this.manager.assertPermission(p,"login-once",t);
  // release validates the actual exclusive lease, then terminalize the same
  // request. A duplicate terminal cannot invoke another browser action.
  return this.manager.release(taskId,p,generation,leaseId,true,()=>{
   const now=this.row(requestId);
   if(now.taskId!==taskId||now.generation!==generation||now.state!=="claimed"||now.claimedBy!==principalKey(p)||now.expiresAt<=Date.now())throw new BrowserError("Login request changed",409);
   this.manager.assertPermission(p,"login-once",this.manager.task(taskId));
   this.finish(now.id,"completed",true);
  },assertTransport)
 }
 async tick(){
  const data=this.manager.store.read();
  for(const [id,pending] of this.pendingPasswords){
   const task=data.tasks.find(t=>t.id===id);
   if(!task||pending.expiresAt<=Date.now()||data.settings.trust!=="trusted-host"||!this.manager.permissions(pending.principal,"login-once",task,data))this.clearPassword(id);
  }
  for(const [id,choice] of this.choices)if(choice.expiresAt<=Date.now())this.choices.delete(id);
  for(const row of this.rows()){
   if(!finished(row.state)){if(row.claimedBy?.startsWith("device:")){const id=row.claimedBy.slice(7);if(!this.manager.permissions({kind:"device",id,label:""},"login-once",this.manager.task(row.taskId))){this.finish(row.id,"cancelled");continue}}if(row.expiresAt<=Date.now())this.finish(row.id,row.state==="intent"?"uncertain":"expired");else if(!await this.manager.scopeCurrent(this.manager.task(row.taskId))){this.choices.delete(row.taskId);this.clearPassword(row.taskId);this.finish(row.id,"stale")}}
  }
  for(const row of this.rows().filter(r=>finished(r.state)&&r.delivery==="pending")){
   const scope=decodeSessionId(row.sessionId);
   if(!scope||scope.agentId!==row.agentId){this.mutate(row.id,r=>{r.delivery="closed"});continue}
   if((row.deliveryAttempts??0)>=8){this.mutate(row.id,r=>{r.delivery="failed"});continue}
   this.mutate(row.id,r=>{r.deliveryAttempts=(r.deliveryAttempts??0)+1});
   try{
    const decision=await this.ctx.sessions.withSessionDocs(row.sessionId,async(harness,root)=>{
     const native=await harness.getTask(row.nativeTaskId as TaskId,BACKGROUND_CONTEXT);
     if(!native||Number(native.conversationId)!==row.branchId)return "closed" as const;
     const owned=await harness.commit(async tx=>{const meta=await this.ctx.sessions.readMeta(tx as never,row.branchId as never,BACKGROUND_CONTEXT);return !!meta&&String(meta.ownerSessionId)===String(root)},BACKGROUND_CONTEXT);
     if(!owned)return "closed" as const;
     return harness.signal(row.nativeTaskId as TaskId,LoginSignal,row.id,{requestId:row.id,revision:row.terminalRevision??row.revision,outcome:row.state as Outcome},BACKGROUND_CONTEXT)
    });
    this.mutate(row.id,r=>{r.delivery=decision==="delivered"||decision==="duplicate"?"sent":decision==="invalid"?"failed":"closed"})
   }catch{/* exact same id/key only, bounded retries on next tick */}
  }
 }
}
