import {fork,execFile,type ChildProcess} from "node:child_process";
import {promisify} from "node:util";
import {accessSync,constants,existsSync,readFileSync,readdirSync,mkdirSync,statSync,readlinkSync,lstatSync,realpathSync} from "node:fs";
import {basename,isAbsolute,join} from "node:path";
import {randomUUID} from "node:crypto";
import type {ExtensionContext} from "@seedagent/sdk";
import {writeFileAtomicSync} from "../../shared/atomic-write.js";
import {killProcessTree} from "../../shared/process-tree.js";
import {resolveDriver,minimalEnv,packagePath,runtimePath} from "./installer.js";
import {WORKER_SOURCE} from "./worker-source.js";
import {BrowserError,LOGIN_FIELD_REASONS,type BrowserDriver,type Settings,type Profile,type Task} from "./types.js";
import {prepareWorkerDirectory,profileWorker,verifyProfile} from "./profiles.js";
const pexec=promisify(execFile);
type Proc={pid:number;parent:number;created:number;rss:number;cmd:string;argv?:string[];exe:string};
async function processes():Promise<Proc[]>{
 if(process.platform==="win32"){
  const exe=join(process.env.SystemRoot||"C:\Windows","System32","WindowsPowerShell","v1.0","powershell.exe");
  const {stdout}=await pexec(exe,["-NoProfile","-NonInteractive","-Command","@(Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{pid=$_.ProcessId;parent=$_.ParentProcessId;created=if($_.CreationDate){([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()}else{0};rss=[double]$_.WorkingSetSize;cmd=$_.CommandLine;exe=$_.ExecutablePath} }) | ConvertTo-Json -Compress"],{windowsHide:true,timeout:8000,maxBuffer:8*1024*1024,env:minimalEnv()});
  const raw=JSON.parse(stdout);return Array.isArray(raw)?raw:[raw];
 }
 if(process.platform==="linux"){
  const out:Proc[]=[];for(const id of readdirSync("/proc").filter(n=>/^\d+$/.test(n))){
   try{const stat=readFileSync("/proc/"+id+"/stat","utf8"),f=stat.slice(stat.lastIndexOf(")")+2).split(" "),status=readFileSync("/proc/"+id+"/status","utf8"),rss=Number(/VmRSS:\s*(\d+)/.exec(status)?.[1]||0)*1024;const argv=readFileSync("/proc/"+id+"/cmdline","utf8").split("\0").filter(Boolean),cmd=argv.join(" ");
   out.push({pid:Number(id),parent:Number(f[1]),created:Number(f[19]),rss,cmd,argv,exe:readlinkSync("/proc/"+id+"/exe")});}
   catch{}
  }return out
 }
 throw new BrowserError("Unsupported process inspection platform",503);
}
async function identity(pid:number){return (await processes()).find(p=>p.pid===pid)}
const matchArg=(cmd:string,arg:string)=>!!cmd&&((cmd.match(/"[^"]*"|[^\s"]+/g)||[]).map(s=>s.replace(/^"|"$/g,"")).includes(arg));
const arg=(p:Proc,value:string)=>p.argv?p.argv.includes(value):matchArg(p.cmd,value);
const hasProfile=(p:Proc,path:string)=>arg(p,"--user-data-dir="+path);
const sameExe=(a?:string,b?:string)=>!!a&&!!b&&(process.platform==="win32"?a.toLowerCase()===b.toLowerCase():a===b);
const ownProcess=(p:Proc,t:Task)=>p.created===t.workerStart&&sameExe(p.exe,t.workerExe)&&arg(p,t.launchKey)&&!!t.workerScript&&arg(p,t.workerScript);
const BROWSER_EXES=new Set(["chrome.exe","msedge.exe","chrome","chromium","chromium-browser","google-chrome","microsoft-edge","microsoft-edge-stable","google chrome","microsoft edge"]);
const expectedBrowserExe=(p:Proc)=>!!p.exe&&BROWSER_EXES.has(basename(p.exe).toLowerCase());
const hasWorkerScriptArg=(p:Proc,t:Task)=>t.workerScript?arg(p,t.workerScript):(p.argv?p.argv.some(a=>basename(a).toLowerCase()==="seed-browser-worker.cjs"):(p.cmd.match(/"[^"]*"|[^\s"]+/g)||[]).some(s=>basename(s.replace(/^"|"$/g,"")).toLowerCase()==="seed-browser-worker.cjs"));

export async function cleanupOrphan(task:Task,ops?:{listProcesses?:()=>Promise<Proc[]>;killTree?:(pid:number)=>Promise<void>}):Promise<boolean>{
 const list=ops?.listProcesses??processes;
 const kill=ops?.killTree??((pid:number)=>killProcessTree(pid,{detachedGroup:process.platform!=="win32"}));
 try{
  if(task.workerPid&&task.workerStart){
   const rows=await list();const p=rows.find(x=>x.pid===task.workerPid);
   if(p){if(!ownProcess(p,task))return false;await kill(p.pid)}
   let after=await list();
   if(after.some(x=>x.pid===task.workerPid&&x.created===task.workerStart))return false;
   const leftover=after.filter(x=>hasProfile(x,task.profilePath));
   if(leftover.some(x=>!expectedBrowserExe(x)))return false;
   for(const b of leftover)await kill(b.pid);
   if(leftover.length)after=await list();
   return !after.some(x=>(x.pid===task.workerPid&&x.created===task.workerStart)||hasProfile(x,task.profilePath));
  }
  // Missing PID proof (e.g. crash during starting before onProof): match only by
  // unique task launchKey + workerScript and dedicated --user-data-dir=<profilePath>,
  // verifying executable identity before killing.
  if(!task.launchKey||!task.profilePath||!isAbsolute(task.profilePath))return false;
  let rows=await list();
  const workers=rows.filter(p=>arg(p,task.launchKey));
  if(workers.some(w=>!sameExe(w.exe,task.workerExe||process.execPath)||!hasWorkerScriptArg(w,task)))return false;
  for(const w of workers)await kill(w.pid);
  if(workers.length)rows=await list();
  const browsers=rows.filter(p=>hasProfile(p,task.profilePath));
  if(browsers.some(b=>!expectedBrowserExe(b)))return false;
  for(const b of browsers)await kill(b.pid);
  if(browsers.length)rows=await list();
  return !rows.some(p=>arg(p,task.launchKey)||hasProfile(p,task.profilePath));
 }catch{return false}
}
export async function profileAvailable(profilePath:string):Promise<boolean>{
 try{const rows=await processes();return !rows.some(x=>hasProfile(x,profilePath))}
 catch{return false}
}
export function sanitizeWorkerError(raw:unknown,extraPaths:readonly (string|undefined)[]=[]):string{
 let text=String(typeof raw==="string"?raw:raw&&typeof raw==="object"&&"message" in raw?(raw as {message?:unknown}).message:"").split(/\r?\n/)[0]||"";
 const strip=[process.env.USERPROFILE,process.env.HOME,process.env.LOCALAPPDATA,process.env.APPDATA,process.env.TEMP,process.env.TMP,...extraPaths].filter((v):v is string=>typeof v==="string"&&v.length>2);
 for(const p of strip){const esc=p.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");text=text.replace(new RegExp(esc,"gi"),"<path>")}
 text=text.replace(/[A-Za-z]:[\\/][^\s"'<>|]+/g,"<path>").replace(/\\\\[^\s"'<>|]+/g,"<path>").replace(/(^|[\s(:="'])\/(?:[^\s"'<>|:,)]+\/)+[^\s"'<>|:,)]*/g,"$1<path>").replace(/https?:\/\/[^\s"'<>|]+/gi,"<url>").replace(/\s+/g," ").trim();
 return text.slice(0,200);
}
export class IpcDriver implements BrowserDriver {
 private child:ChildProcess;private dead=false;
 private pending=new Map<string,{resolve:(v:unknown)=>void;reject:(e:Error)=>void;timer:ReturnType<typeof setTimeout>}>();
 startTime:number;
 constructor(child:ChildProcess,created:number,onStage?:(stage:string)=>void,private readonly extraStripPaths:readonly (string|undefined)[]=[]){
  this.child=child;this.startTime=created;
  child.on("message",(raw:unknown)=>{if(!raw||typeof raw!=="object")return;const row=raw as {id?:string;ok?:boolean;result?:unknown;stage?:string;error?:unknown;status?:unknown;code?:unknown;loginFieldIssue?:{reason?:unknown;field?:unknown}};if(row.stage&&["driver-loading","chromium-starting","chromium-started","page-ready","navigating","ready"].includes(row.stage)){onStage?.(row.stage);return;}const p=typeof row.id==="string"?this.pending.get(row.id):undefined;if(!p)return;this.pending.delete(row.id!);clearTimeout(p.timer);if(row.ok){if(JSON.stringify(row.result??null).length>2*1024*1024)p.reject(new BrowserError("Browser response too large",503));else p.resolve(row.result)}else{
   const status=typeof row.status==="number"&&[400,403,409,429,503].includes(row.status)?row.status:409;
   const code=typeof row.code==="string"&&/^[a-z0-9_]{1,64}$/.test(row.code)?row.code:undefined;
   const msg=status===503&&code==="browser_launch_failed"?(sanitizeWorkerError(row.error,this.extraStripPaths)||"Browser startup failed"):(typeof row.error==="string"&&(status===400||(status===409&&(code==="browser_stale_element"||code==="browser_input_rejected")))?(sanitizeWorkerError(row.error,this.extraStripPaths)||"Invalid browser request"):"Browser operation changed, was blocked, or failed");
   const issue=code==="browser_login_fields"?row.loginFieldIssue:undefined;
   const reason=LOGIN_FIELD_REASONS.find(value=>value===issue?.reason);
   const field=issue?.field==="username"||issue?.field==="password"?issue.field:undefined;
   p.reject(new BrowserError(msg,status,code,reason?{reason,field}:undefined));
  }});
  const end=()=>{this.dead=true;for(const p of this.pending.values()){clearTimeout(p.timer);p.reject(new BrowserError("Browser worker disconnected",503))}this.pending.clear()};
  child.once("exit",end);child.once("error",end);child.once("disconnect",end)
 }
 get pid(){return this.child.pid}
 health(){return !this.dead&&this.child.connected}
 call<T>(op:string,args:Record<string,unknown>={},timeout=12000):Promise<T>{
  if(!this.health())return Promise.reject(new BrowserError("Browser worker not available",503));
  if(this.pending.size>=2||JSON.stringify(args).length>30000)return Promise.reject(new BrowserError("Browser command limit",429));
  const id=randomUUID();
  return new Promise<T>((resolve,reject)=>{
   const timer=setTimeout(()=>{this.pending.delete(id);reject(new BrowserError("Browser operation timed out; result unknown",409))},timeout);
   this.pending.set(id,{resolve:v=>resolve(v as T),reject,timer});
   this.child.send({id,op,args},err=>{if(!err)return;const p=this.pending.get(id);if(p){clearTimeout(p.timer);this.pending.delete(id);p.reject(new BrowserError("Browser worker disconnected",503))}})
  })
 }
 async close(){
  if(this.health()){try{await this.call("close",{},8000)}catch{}}
  const child=this.child;if(child.exitCode!==null||child.signalCode!==null)return;
  await new Promise<void>(resolve=>{const timer=setTimeout(resolve,1200);child.once("exit",()=>{clearTimeout(timer);resolve()})});
  if(child.exitCode===null&&child.signalCode===null&&child.pid){await killProcessTree(child.pid,{detachedGroup:process.platform!=="win32"})}
 }
 async rssMb():Promise<number|null>{
  if(!this.pid)return null;
  try{const rows=await processes();const ids=new Set([this.pid]);let added=true;
   while(added){added=false;for(const p of rows)if(ids.has(p.parent)&&!ids.has(p.pid)){ids.add(p.pid);added=true}}
   if(!rows.some(p=>p.pid===this.pid))return null;
   return Math.round(rows.filter(p=>ids.has(p.pid)).reduce((n,p)=>n+(p.rss||0),0)/1048576)
  }catch{return null}
 }
}
export function browserDisplayEnv(headless:boolean,platform:NodeJS.Platform=process.platform,env:NodeJS.ProcessEnv=process.env):Record<string,string>{
 if(headless||platform!=="linux")return {};
 // This extension never starts a display server. A headed manual browser only
 // reuses a DISPLAY the host process already has, so the X cookie is readable
 // by the same account (or the configured worker account) that runs Chromium.
 if(!env.DISPLAY?.trim())throw new BrowserError("Headed browser requires a graphical display: configure DISPLAY for the host process (for example start Xvfb as the administrator and set DISPLAY in the service environment), or switch to headless mode",503,"browser_display_required");
 return {DISPLAY:env.DISPLAY,...(env.XAUTHORITY?{XAUTHORITY:env.XAUTHORITY}:{})};
}
// A configured display can belong to another login account. Check the actual
// worker credentials (not the privileged host) when the X11 diagnostic exists.
const executableOnPath=(env:NodeJS.ProcessEnv,name:string)=>(env.PATH??"").split(":").filter(Boolean).map(dir=>join(dir,name)).find(file=>{try{accessSync(file,constants.X_OK);return statSync(file).isFile()}catch{return false}});
export async function verifyBrowserDisplay(display:Record<string,string>,env:NodeJS.ProcessEnv,worker?:{uid:number;gid:number}){
 if(!display.DISPLAY)return;
 const command=executableOnPath(env,"xdpyinfo");
 // Do not add a mandatory diagnostic dependency. Chromium also checks display
 // authentication itself when it opens a window.
 if(!command)return;
 try{await pexec(command,[],{env,...worker,timeout:3000,maxBuffer:1024*1024})}
 catch{throw new BrowserError("The browser worker cannot connect to the configured graphical display; check DISPLAY and XAUTHORITY for the worker account",503,"browser_display_unreachable")}
}
export async function launchDriver(ctx:ExtensionContext,settings:Settings,profile:Profile,task:Task,proxy:{server:string;username:string;password:string},url?:string,onProof?:(proof:Pick<Task,"workerPid"|"workerStart"|"workerExe"|"workerScript">)=>void,onStage?:(stage:string)=>void,beforeStart?:()=>Promise<void>):Promise<IpcDriver>{
 const headless=settings.headless!==false||!!task.sessionId;
 const displayEnv=browserDisplayEnv(headless);
 const {runtime,executable}=await resolveDriver(ctx,settings);
 const profilePath=verifyProfile(profile);
 if(!await profileAvailable(profilePath))throw new BrowserError("Profile may already be running",409);
 const worker=profileWorker(settings),downloadsPath=join(profilePath,".seed-downloads");
 if(!existsSync(downloadsPath)){
  if(worker)prepareWorkerDirectory(worker,profilePath);
  else mkdirSync(downloadsPath,{mode:0o700});
 }
 const downloads=lstatSync(downloadsPath);
 if(!downloads.isDirectory()||realpathSync(downloadsPath)!==downloadsPath)throw new BrowserError("Dedicated download path changed",403);
 if(worker&&(statSync(profilePath).uid!==worker.uid||downloads.uid!==worker.uid))throw new BrowserError("Worker must own the profile and download directory",403,"browser_profile_unreachable");
 const script=join(runtime,"seed-browser-worker.cjs");
 // This exact audited source is bundled into the extension. The SDK builder
 // does not copy cjs static assets; materialize the fixed source, no eval/user code.
 writeFileAtomicSync(script,WORKER_SOURCE,{windowsRetry:{}});
 const env=minimalEnv({...displayEnv,PLAYWRIGHT_BROWSERS_PATH:join(runtimePath(ctx),"browsers"),...(worker?{HOME:profilePath,XDG_RUNTIME_DIR:profilePath}:{})});
 await verifyBrowserDisplay(displayEnv,env,worker);
 const child=fork(script,[task.launchKey],{execPath:process.execPath,execArgv:[],env,stdio:["ignore","ignore","ignore","ipc"],detached:process.platform!=="win32",windowsHide:true,...worker});
 if(!child.pid)throw new BrowserError("Browser worker failed to launch",503);
 const driver=new IpcDriver(child,0,onStage,[profilePath,downloadsPath,runtime,executable]);
 const proof=await identity(child.pid).catch(()=>undefined);
 if(!proof?.created||!proof.exe||!arg(proof,task.launchKey)||!arg(proof,script)){await driver.close();throw new BrowserError("Browser worker identity unavailable",503)}
 driver.startTime=proof.created;
 try{onProof?.({workerPid:child.pid,workerStart:proof.created,workerExe:proof.exe,workerScript:script});await beforeStart?.();await driver.call("start",{taskId:task.id,packagePath:packagePath(runtime),executable,settings:{...settings,headless},profilePath,downloadsPath,generation:task.generation,proxy,url},35000);return driver}
 catch(e){await driver.close();throw e}
}
