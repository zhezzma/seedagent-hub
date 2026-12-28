import {existsSync,lstatSync,mkdirSync,readdirSync,readFileSync,realpathSync,rmSync,chownSync,chmodSync} from "node:fs";
import {dirname,isAbsolute,join,parse,relative,resolve,sep} from "node:path";
import {randomUUID} from "node:crypto";
import {homedir} from "node:os";
import {spawnSync} from "node:child_process";
import {writeFileAtomicSync} from "../../shared/atomic-write.js";
import {BrowserError,type Profile,type Settings} from "./types.js";
const MARKER=".seed-browser-profile.json";
export const workerRequired=()=>process.platform==="linux"&&process.getuid?.()===0;
export function profileWorker({workerUid:uid,workerGid:gid}:Settings){
 if(!workerRequired())return;
 if(!uid||!gid||![uid,gid].every(n=>Number.isInteger(n)&&n>0&&n<2**31))throw new BrowserError("Set a non-root worker UID and GID",409,"browser_worker_required");
 return {uid,gid};
}
export const WORKER_USERNAME="seedagent-browser";
function readPasswdEntry(username:string):{uid:number;gid:number}|undefined{
 try{
  for(const line of readFileSync("/etc/passwd","utf8").split("\n")){
   const f=line.split(":");
   if(f[0]===username){const uid=Number(f[2]),gid=Number(f[3]);if(Number.isInteger(uid)&&Number.isInteger(gid))return {uid,gid}}
  }
 }catch{}
 return undefined;
}
// Create the dedicated non-root worker only after the owner confirms. Reuses the
// account if it already exists; never touches an arbitrary existing user.
export function ensureWorkerUser():{uid:number;gid:number;created:boolean}{
 const existing=readPasswdEntry(WORKER_USERNAME);
 if(existing)return {...existing,created:false};
 const shell=existsSync("/usr/sbin/nologin")?"/usr/sbin/nologin":existsSync("/sbin/nologin")?"/sbin/nologin":"/bin/false";
 const useradd=existsSync("/usr/sbin/useradd")?"/usr/sbin/useradd":existsSync("/sbin/useradd")?"/sbin/useradd":"useradd";
 const result=spawnSync(useradd,["--system","--user-group","--no-create-home","--no-mail","--no-log-init","--shell",shell,WORKER_USERNAME],{encoding:"utf8",timeout:15000});
 if(result.error||result.status!==0){
  // A concurrent request may have won the create race; reuse it instead of failing.
  const raced=readPasswdEntry(WORKER_USERNAME);
  if(raced)return {...raced,created:false};
  throw new BrowserError("Could not create the dedicated browser worker user",503,"browser_worker_create_failed");
 }
 const created=readPasswdEntry(WORKER_USERNAME);
 if(!created)throw new BrowserError("Worker user was created but could not be read",503,"browser_worker_create_failed");
 return {...created,created:true};
}
// Run only the filesystem setup as the target user (create .seed-downloads and
// the marker). Ownership of the leaf is prepared by createProfile before this.
type Worker={uid:number;gid:number;packageDir?:string};
export function prepareWorkerDirectory(worker:Worker,path:string,marker?:string){
 const result=spawnSync(process.execPath,["-e",`
  const fs=require('node:fs'),join=require('node:path').join;
  const {path,marker,filename,packageDir}=JSON.parse(fs.readFileSync(0,'utf8'));
  try { if(require('node:os').userInfo().gid!==process.getgid())process.exit(10) } catch { process.exit(10) }
  if(packageDir)try { fs.accessSync(join(packageDir,'package.json'),fs.constants.R_OK) } catch { process.exit(11) }
  if(marker)fs.mkdirSync(path,{recursive:true,mode:0o700});
  const dir=fs.lstatSync(path);
  if(!dir.isDirectory()||dir.uid!==process.getuid())process.exit(12);
  fs.mkdirSync(join(path,'.seed-downloads'),{mode:0o700});
  if(marker)fs.writeFileSync(join(path,filename),marker,{flag:'wx',mode:0o600});
 `],{uid:worker.uid,gid:worker.gid,cwd:"/",env:{},timeout:3000,input:JSON.stringify({path,marker,filename:MARKER,packageDir:worker.packageDir})});
 if(result.status===10)throw new BrowserError("Worker account or primary group unavailable",409,"browser_worker_unavailable");
 if(result.status===11||result.error)throw new BrowserError("Worker cannot access Node or Playwright",409,"browser_runtime_unreachable");
 if(result.status!==0)throw new BrowserError("Choose a dedicated directory writable by the worker",409,"browser_profile_unreachable");
}
function same(a:string,b:string){return process.platform==="win32"?a.toLowerCase()===b.toLowerCase():a===b}
function inside(root:string,p:string){const r=relative(root,p);return r===""||(!isAbsolute(r)&&r!==".."&&!r.startsWith(".."+sep))}
export function plainPath(raw:string,allowMissing=false):string {
 if(raw.split(/[\\/]+/).includes("..")||!isAbsolute(raw)||raw.startsWith("\\")||raw.includes("\0")||raw.length>2048)throw new BrowserError("Use an absolute local path");
 const p=resolve(raw),root=parse(p).root;let cursor=root;
 for(const segment of p.slice(root.length).split(sep).filter(Boolean)){if(segment==="."||segment===".."||/[ .]$/.test(segment))throw new BrowserError("Unsafe path segment");cursor=join(cursor,segment);if(!existsSync(cursor)){if(allowMissing)continue;throw new BrowserError("Path does not exist")}const st=lstatSync(cursor);if(st.isSymbolicLink())throw new BrowserError("Links and junctions are not allowed")}
 if(existsSync(p)&&!same(realpathSync(p),p))throw new BrowserError("Path is not canonical");
 return p;
}
export function createProfile(root:string,name:string,requested:string|undefined,protectedRoots:string[],existing:Profile[],worker?:Worker):Profile {
 if(typeof name!=="string"||!name.trim()||name.length>80)throw new BrowserError("Invalid profile name");
 const id=randomUUID(),marker=randomUUID(),defaultRoot=join(root,"profiles");
 const path=plainPath(requested||join(defaultRoot,id),true);
 const defaultChild=!requested&&inside(defaultRoot,path);
 if(!defaultChild&&[homedir(),...protectedRoots].some(r=>inside(r,path)||inside(path,r)))throw new BrowserError("Profile directory must be separate from host, home and workspace");
 if(/(?:^|[\\/])(?:User Data|Chrome|Chromium|Microsoft Edge|Edge|\.config|AppData)(?:[\\/]|$)/i.test(path)&&!defaultChild)throw new BrowserError("Daily browser profile location is forbidden");
 if(existing.some(p=>inside(p.path,path)||inside(path,p.path)))throw new BrowserError("Profile directory already assigned",409);
 if(existsSync(path)&&(!lstatSync(path).isDirectory()||readdirSync(path).length))throw new BrowserError("Choose a new empty dedicated directory");
 const p={id,name:name.trim(),path,marker},contents=JSON.stringify({id,marker});
 if(worker){
  // Dirs this call creates, from the leaf up to the first existing ancestor.
  const created:string[]=[];
  for(let cur=path;!existsSync(cur);cur=dirname(cur))created.push(cur);
  if(created.length)mkdirSync(path,{recursive:true,mode:0o700});
  // The worker owns the leaf and every dir we created, so it can traverse and
  // manage its own profile tree. Pre-existing ancestors are left untouched.
  chownSync(path,worker.uid,worker.gid);
  for(const d of created)if(d!==path)chownSync(d,worker.uid,worker.gid);
  if(defaultChild&&existsSync(defaultRoot))chmodSync(defaultRoot,0o701);
  try{prepareWorkerDirectory(worker,path,contents);verifyProfile(p)}
  catch(e){if(created.length)rmSync(created[created.length-1],{recursive:true,force:true});throw e}
 }
 else{
  mkdirSync(path,{recursive:true,mode:0o700});
  writeFileAtomicSync(join(path,MARKER),contents,{windowsRetry:{}});
 }
 return p;
}
export function verifyProfile(p:Profile):string {
 const path=plainPath(p.path);
 if(!lstatSync(path).isDirectory())throw new BrowserError("Invalid profile");
 const f=join(path,MARKER);if(!lstatSync(f).isFile()||lstatSync(f).nlink!==1)throw new BrowserError("Profile marker missing");
 const saved=JSON.parse(readFileSync(f,"utf8")) as {id?:string;marker?:string};
 if(saved.id!==p.id||saved.marker!==p.marker)throw new BrowserError("Profile identity changed");
 return path;
}
export function removeProfileDirectory(p:Profile):boolean {
 // Only remove directories carrying this profile's verified marker.
 let verified:string;
 try{verified=verifyProfile(p)}catch{return false}
 rmSync(verified,{recursive:true,force:true});
 return true;
}
