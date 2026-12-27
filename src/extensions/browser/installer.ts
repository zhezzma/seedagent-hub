import {spawn,execFile} from "node:child_process";
import {promisify} from "node:util";
import {existsSync,readFileSync,statSync,lstatSync,realpathSync} from "node:fs";
import {join,basename,relative,isAbsolute,sep} from "node:path";
import type {ExtensionContext} from "@seedagent/sdk";
import {installNpmClosure} from "../../shared/npm-closure-install.js";
import {installVendorPayload} from "../../shared/vendor-install.js";
import {killProcessTree} from "../../shared/process-tree.js";
import {writeFileAtomicSync} from "../../shared/atomic-write.js";
import {BrowserError,type Settings} from "./types.js";
import {plainPath} from "./profiles.js";
export const PLAYWRIGHT="1.61.0", CHROMIUM_REVISION="1228";
export const runtimePath=(ctx:ExtensionContext)=>join(ctx.paths.vendorDir(),"runtime");
export const packagePath=(runtime:string)=>join(runtime,"node_modules","playwright-core");
export function minimalEnv(extra:Record<string,string>={}):NodeJS.ProcessEnv {
 const allowed=["PATH","Path","SystemRoot","WINDIR","TEMP","TMP","HOME","USERPROFILE","LOCALAPPDATA","APPDATA","LANG","LC_ALL","TZ","XDG_RUNTIME_DIR"];
 const result:NodeJS.ProcessEnv={};for(const k of allowed)if(process.env[k])result[k]=process.env[k];
 return {...result,...extra};
}
export function status(ctx:ExtensionContext,settings:Settings){
 try{
  const root=runtimePath(ctx),pkg=JSON.parse(readFileSync(join(packagePath(root),"package.json"),"utf8"));
  const meta=JSON.parse(readFileSync(join(root,"manifest.json"),"utf8"));
  if(pkg.version!==PLAYWRIGHT||meta.version!==PLAYWRIGHT||meta.platform!==process.platform||meta.arch!==process.arch)return {installed:false,incompatible:true,version:typeof pkg.version==="string"?pkg.version:undefined};
  if(settings.driver==="managed"&&(meta.revision!==CHROMIUM_REVISION||!existsSync(join(root,"browsers"))))return {installed:false,incompatible:true,version:pkg.version as string,chromiumRevision:typeof meta.revision==="string"?meta.revision:undefined};
  return {installed:true,version:pkg.version as string,chromiumRevision:meta.revision as string|undefined};
 }catch{return {installed:false}}
}
// A browser runtime is released as a reviewed pair, not an upstream npm upgrade.
export async function latestVersion(){return PLAYWRIGHT}
function runNode(path:string,args:string[],env:NodeJS.ProcessEnv,timeout=600_000):Promise<void>{
 return new Promise((resolve,reject)=>{
  const child=spawn(process.execPath,[path,...args],{env,stdio:"ignore",windowsHide:true,detached:process.platform!=="win32"});let settled=false;
  const finish=(err?:Error)=>{if(settled)return;settled=true;clearTimeout(timer);err?reject(err):resolve()};
  const timer=setTimeout(()=>{if(child.pid)void killProcessTree(child.pid,{detachedGroup:process.platform!=="win32"}).finally(()=>finish(new BrowserError("Chromium install timed out",503)));else finish(new BrowserError("Chromium install timed out",503))},timeout);
  child.once("error",()=>finish(new BrowserError("Chromium installer failed",503)));
  child.once("exit",code=>finish(code===0?undefined:new BrowserError("Chromium installer failed",503)));
 })
}
export async function install(ctx:ExtensionContext,settings:Settings){
 const dest=ctx.paths.vendorDir();
 await installVendorPayload({installDir:dest,payloadName:"runtime",build:async(payload)=>{
  await installNpmClosure({installDir:payload,packageName:"playwright-core",version:PLAYWRIGHT,validate(dir){
   const pkg=JSON.parse(readFileSync(join(dir,"playwright-core","package.json"),"utf8"));
   const list=JSON.parse(readFileSync(join(dir,"playwright-core","browsers.json"),"utf8"));
   if(pkg.version!==PLAYWRIGHT||!list.browsers?.some((b:{name:string;revision:string})=>b.name==="chromium"&&b.revision===CHROMIUM_REVISION))throw new BrowserError("Unexpected driver pair");
  }});
  if(settings.driver==="managed"){
   await runNode(join(packagePath(payload),"cli.js"),["install","chromium","--no-shell","--no-progress"],minimalEnv({PLAYWRIGHT_BROWSERS_PATH:join(payload,"browsers"),PLAYWRIGHT_SKIP_BROWSER_GC:"1"}));
   await managedExecutable(payload); // Validate exact staged binary before swapping the runtime.
  }else await validateExecutable(settings.executablePath);
  writeFileAtomicSync(join(payload,"manifest.json"),JSON.stringify({version:PLAYWRIGHT,revision:settings.driver==="managed"?CHROMIUM_REVISION:undefined,platform:process.platform,arch:process.arch}));
 }});
 return {version:PLAYWRIGHT}
}
export async function validateExecutable(raw:string):Promise<string>{
 const p=plainPath(raw),base=basename(p).toLowerCase();
 if(!lstatSync(p).isFile()||!["chrome.exe","msedge.exe","chrome","chromium","chromium-browser","google-chrome","microsoft-edge","microsoft-edge-stable","google chrome","microsoft edge"].includes(base))throw new BrowserError("Select the real Chrome/Edge executable");
 if(process.platform==="win32"){
  const cmd=join(process.env.SystemRoot||"C:\Windows","System32","WindowsPowerShell","v1.0","powershell.exe");
  const {stdout}=await promisify(execFile)(cmd,["-NoProfile","-NonInteractive","-Command","$x=Get-AuthenticodeSignature -LiteralPath $env:SEED_BROWSER_EXE;if($x.Status -eq 'Valid' -and $x.SignerCertificate.Subject -match '(^|,\s*)(CN|O)=(Google LLC|Microsoft Corporation)(,|$)'){Write-Output OK}"],{env:minimalEnv({SEED_BROWSER_EXE:p}),windowsHide:true,timeout:10000,maxBuffer:4096});
  if(stdout.trim()!=="OK")throw new BrowserError("Executable publisher validation failed");
 }else{
  const st=statSync(p);if(!(st.mode&0o111)||(st.mode&0o022)||st.uid!==0)throw new BrowserError("Executable must be a trusted system-owned binary");
 }
 return realpathSync(p)
}
async function managedExecutable(runtime:string):Promise<string>{
 const {stdout}=await promisify(execFile)(process.execPath,["-e","process.stdout.write(require(process.argv[1]).chromium.executablePath())",packagePath(runtime)],{env:minimalEnv({PLAYWRIGHT_BROWSERS_PATH:join(runtime,"browsers")}),windowsHide:true,timeout:10000,maxBuffer:4096});
 const executable=stdout.trim();
 if(!existsSync(executable)||!statSync(executable).isFile())throw new BrowserError("Managed Chromium unavailable",503);
 const root=realpathSync(join(runtime,"browsers")),actual=realpathSync(executable),rel=relative(root,actual);
 if(!rel||isAbsolute(rel)||rel===".."||rel.startsWith(".."+sep)||!rel.split(sep)[0]?.startsWith("chromium-"+CHROMIUM_REVISION))throw new BrowserError("Managed Chromium pair unavailable",503);
 return actual;
}
export async function resolveDriver(ctx:ExtensionContext,settings:Settings){
 if(!status(ctx,settings).installed)throw new BrowserError("Install browser driver in Settings",503);
 const runtime=runtimePath(ctx);
 if(settings.driver==="system")return {runtime,executable:await validateExecutable(settings.executablePath)};
 return {runtime,executable:await managedExecutable(runtime)};
}
