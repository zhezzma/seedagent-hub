import {existsSync,lstatSync,readFileSync} from "node:fs";
import {join} from "node:path";
import {writeFileAtomicSync} from "../../shared/atomic-write.js";
import {DEFAULT_SETTINGS,BrowserError,type Settings,type Profile,type Grant,type OriginGrant,type Task,type LoginRequest} from "./types.js";
import {isRecord} from "../../shared/record.js";
export interface BrowserData {settings:Settings;profiles:Profile[];grants:Grant[];origins:OriginGrant[];tasks:Task[];requests:LoginRequest[];revision:number}
export class BrowserStore {
 readonly path:string;
 constructor(root:string){this.path=join(root,"browser-state.json")}
 read():BrowserData {
  if(!existsSync(this.path))return {settings:{...DEFAULT_SETTINGS},profiles:[],grants:[],origins:[],tasks:[],requests:[],revision:0};
  if(!lstatSync(this.path).isFile())throw new BrowserError("Browser state unavailable",503);
  try{
   const value:unknown=JSON.parse(readFileSync(this.path,"utf8"));
   if(!isRecord(value)||!isRecord(value.settings)||!Number.isSafeInteger(value.revision)||!["profiles","grants","origins","tasks","requests"].every(k=>Array.isArray(value[k])&&(value[k] as unknown[]).every(isRecord)))throw Error("bad store");
   const data=value as unknown as BrowserData;
   if(data.tasks.some(t=>t.control!=="agent"&&t.control!=="human"))throw Error("bad task control");
   return data;
  }catch{throw new BrowserError("Browser state unavailable; not overwritten",503)}
 }
 // Read the latest state once and publish only a real telemetry change.
 mutateIfChanged(f:(data:BrowserData)=>boolean):BrowserData {
  const data=this.read();
  if(f(data)){data.revision++;writeFileAtomicSync(this.path,JSON.stringify(data,null,2)+"\n",{windowsRetry:{}})}
  return data;
 }
 mutate<T>(f:(data:BrowserData)=>T):T {
  const data=this.read(); const result=f(data); data.revision++;
  writeFileAtomicSync(this.path,JSON.stringify(data,null,2)+"\n",{windowsRetry:{}}); return result;
 }
}
export function validatedSettings(raw:unknown,old:Settings):Settings {
 if(!isRecord(raw))throw new BrowserError("Invalid settings");
 const next={...old};
 if("driver" in raw){if(raw.driver!=="managed"&&raw.driver!=="system")throw new BrowserError("Invalid driver");next.driver=raw.driver}
 for(const k of ["executablePath","profileDir"] as const)if(k in raw){const value=raw[k];if(typeof value!=="string"||value.length>2048||value.includes("\0"))throw new BrowserError("Invalid path");next[k]=value}
 for(const [k,min,max] of [["maxTasks",1,4],["maxTabs",1,8],["idleMinutes",1,60],["loginMinutes",1,30],["memoryMb",256,4096],["workerUid",1,2**31-1],["workerGid",1,2**31-1]] as const)if(k in raw){const n=raw[k];if((k==="workerUid"||k==="workerGid")&&(n===null||n==="")){delete next[k];continue}if(typeof n!=="number"||!Number.isInteger(n)||n<min||n>max)throw new BrowserError("Invalid numeric setting");next[k]=n}
 if("headless" in raw){
  // Accept the three-way display mode; store as true/false/undefined (auto).
  if(raw.headless===null||raw.headless==="auto"||raw.headless===undefined)delete next.headless;
  else if(raw.headless===true||raw.headless==="headless")next.headless=true;
  else if(raw.headless===false||raw.headless==="headed")next.headless=false;
  else throw new BrowserError("Invalid browser display mode");
 }
 if("modelEnabled" in raw){if(typeof raw.modelEnabled!=="boolean")throw new BrowserError("Invalid model permission");next.modelEnabled=raw.modelEnabled}
 if("modelCredentials" in raw){if(typeof raw.modelCredentials!=="boolean")throw new BrowserError("Invalid model credential permission");next.modelCredentials=raw.modelCredentials}
 if("trust" in raw){if(raw.trust!=="manual-only"&&raw.trust!=="trusted-host")throw new BrowserError("Invalid trust mode");if(raw.trust==="trusted-host"&&old.trust!=="trusted-host"&&raw.acknowledgeRisk!==true)throw new BrowserError("Explicit acknowledgement of same-user/root risk required",403);next.trust=raw.trust}
 return next;
}
