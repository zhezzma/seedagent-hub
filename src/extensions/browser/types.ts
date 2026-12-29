import type { HostAuthPrincipal } from "@seedagent/sdk";
export type Permission = "viewer" | "control" | "login-once";
export type Trust = "manual-only" | "trusted-host";
export type DisplayMode="auto"|"headless"|"headed";
// headless: true|false forces the mode for every task on this host; undefined (auto)
// lets a model task pick via browser.open headed, and falls back to headless.
export interface Settings { driver: "managed"|"system"; executablePath:string; headless?:boolean; profileDir?:string; workerUid?:number; workerGid?:number; maxTasks:number; maxTabs:number; idleMinutes:number; loginMinutes:number; memoryMb:number; trust:Trust; modelEnabled:boolean; modelCredentials:boolean }
export const DEFAULT_SETTINGS: Settings = {driver:"managed",executablePath:"",maxTasks:4,maxTabs:4,idleMinutes:10,loginMinutes:15,memoryMb:1536,trust:"manual-only",modelEnabled:false,modelCredentials:false};
export interface Scope { taskId:string; agentId:string; sessionId:string; profileId:string }
export interface GrantScope { all?:boolean; taskId?:string; agentId?:string; profileId?:string }
export interface Grant { id:string; deviceId:string; scope:GrantScope; permissions:Permission[]; expiresAt:number; revision:number }
export interface OriginGrant { id:string; origin:string; addresses:string[]; scope:GrantScope; expiresAt:number; revision:number }
export interface Profile { id:string; name:string; path:string; marker:string }
export interface Tab { id:string; url:string; title:string; epoch:number; startPage?:true }
export interface Viewport {width:number;height:number;epoch:number}
export interface NetworkDenial { host:string; reason:string; at:number }
export type TaskState="starting"|"running"|"idle"|"stopping"|"stopped"|"lost";
export interface Task extends Scope {id:string;branchId:number;generation:string;revision:number;state:TaskState;control:"agent"|"human";tabs:Tab[];tabId?:string;viewport:Viewport;rssMb:number|null;lastActivity:number;createdAt:number;workerPid?:number;workerStart?:number;workerExe?:string;workerScript?:string;cleanupUncertain?:boolean;dismissed?:boolean;startStage?:string;needsObservation?:boolean;credentialFocus?:boolean;lastDenial?:NetworkDenial;requestHash?:string;profilePath:string;launchKey:string;requestId?:string;headless?:boolean}
export type Principal = HostAuthPrincipal;
export type RequestState="pending"|"claimed"|"intent"|"completed"|"cancelled"|"expired"|"stale"|"uncertain";
export type Outcome="completed"|"cancelled"|"expired"|"stale"|"uncertain";
export type LoginFields="username"|"password"|"both";
export type LoginTarget={tabId:string;epoch:number;usernameRef:string;passwordRef?:string}|{tabId:string;epoch:number;usernameRef?:string;passwordRef:string};
export const LOGIN_FIELD_REASONS=["missing_ref","duplicate_ref","wrong_type","unavailable","different_form","one_time_code","new_password"] as const;
export interface LoginFieldIssue {field?:"username"|"password";reason:typeof LOGIN_FIELD_REASONS[number]}
export interface FormProof {challenge:string;origin:string;tabId:string;epoch:number;originEpoch:number;expiresAt:number;fields:LoginFields;automatic:boolean}
export interface LoginRequest {id:string;taskId:string;sessionId:string;agentId:string;branchId:number;nativeTaskId:number;generation:string;tabId:string;epoch:number;origin:string;challenge?:string;fields?:LoginFields;automatic?:boolean;originEpoch?:number;mode:"manual"|"login";purpose?:"human_verification";state:RequestState;revision:number;expiresAt:number;claimId?:string;claimedBy?:string;delivery?:"pending"|"sent"|"closed"|"failed";deliveryAttempts?:number;terminalRevision?:number;accountSaved?:boolean;warning?:string}
export interface Account {id:string;profileId:string;origin:string;label:string;username:string;password:string;auto:boolean}
export interface Frame {bytes:Buffer;generation:string;tabId:string;viewport:Viewport}
export interface WorkerSnapshot {tabId:string;epoch:number;origin:string;title:string;text:string;loginTargets?:{usernameRefs:string[];passwordRefs:string[]};elements:Array<{ref:string;role:string;text:string;secret?:true;filled?:boolean;type?:string;name?:string;label?:string;placeholder?:string;autocomplete?:string}>}
export interface WorkerResult {tabs:Tab[];tabId?:string;viewport:Viewport;credentialFocus?:boolean;editTarget?:string|null}
export interface BrowserDriver { call<T>(operation:string,args?:Record<string,unknown>,timeout?:number):Promise<T>; close():Promise<void>; readonly pid?:number; readonly startTime:number; health():boolean; rssMb():Promise<number|null> }
export class BrowserError extends Error { constructor(message:string,readonly status=400,readonly code?:string,readonly loginFieldIssue?:LoginFieldIssue){super(message);this.name="BrowserError"} }
export const principalKey=(p:Principal)=>p.kind==="owner"?"owner":"device:"+p.id;
export function scoped(scope:GrantScope,target:Scope):boolean {return scope.all===true||Boolean((scope.taskId||scope.agentId||scope.profileId)&&(!scope.taskId||scope.taskId===target.taskId)&&(!scope.agentId||scope.agentId===target.agentId)&&(!scope.profileId||scope.profileId===target.profileId))}
export function permitted(grants:readonly Grant[],principal:Principal,permission:Permission,target:Scope,now=Date.now()):boolean {
 return principal.kind==="owner"||grants.some(g=>g.deviceId===principal.id&&g.expiresAt>now&&g.permissions.includes(permission)&&scoped(g.scope,target))
}
export function terminal(state:TaskState):boolean {return state==="stopped"||state==="lost"}
// The single place that decides a task's display mode. A manual task (no
// session) always follows the setting; a model task may override only in auto.
export function taskHeadless(settings:Pick<Settings,"headless">,task:{sessionId?:string;headed?:boolean}):boolean {
 const forced=settings.headless;
 if(forced!==undefined)return forced;
 return task.sessionId&&task.headed===true?false:true;
}
export function finished(state:RequestState):boolean{return ["completed","cancelled","expired","stale","uncertain"].includes(state)}
