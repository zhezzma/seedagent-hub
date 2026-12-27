import {existsSync,lstatSync,mkdirSync,readdirSync,readFileSync,realpathSync,rmSync} from "node:fs";
import {isAbsolute,join,parse,relative,resolve,sep} from "node:path";
import {randomUUID} from "node:crypto";
import {homedir} from "node:os";
import {writeFileAtomicSync} from "../../shared/atomic-write.js";
import {BrowserError,type Profile} from "./types.js";
const MARKER=".seed-browser-profile.json";
function same(a:string,b:string){return process.platform==="win32"?a.toLowerCase()===b.toLowerCase():a===b}
function inside(root:string,p:string){const r=relative(root,p);return r===""||(!isAbsolute(r)&&r!==".."&&!r.startsWith(".."+sep))}
export function plainPath(raw:string,allowMissing=false):string {
 if(raw.split(/[\\/]+/).includes("..")||!isAbsolute(raw)||raw.startsWith("\\")||raw.includes("\0")||raw.length>2048)throw new BrowserError("Use an absolute local path");
 const p=resolve(raw),root=parse(p).root;let cursor=root;
 for(const segment of p.slice(root.length).split(sep).filter(Boolean)){if(segment==="."||segment===".."||/[ .]$/.test(segment))throw new BrowserError("Unsafe path segment");cursor=join(cursor,segment);if(!existsSync(cursor)){if(allowMissing)continue;throw new BrowserError("Path does not exist")}const st=lstatSync(cursor);if(st.isSymbolicLink())throw new BrowserError("Links and junctions are not allowed")}
 if(existsSync(p)&&!same(realpathSync(p),p))throw new BrowserError("Path is not canonical");
 return p;
}
export function createProfile(root:string,name:string,requested:string|undefined,protectedRoots:string[],existing:Profile[]):Profile {
 if(typeof name!=="string"||!name.trim()||name.length>80)throw new BrowserError("Invalid profile name");
 const id=randomUUID(),marker=randomUUID(),defaultRoot=join(root,"profiles");
 const path=plainPath(requested||join(defaultRoot,id),true);
 const defaultChild=!requested&&inside(defaultRoot,path);
 if(!defaultChild&&[homedir(),...protectedRoots].some(r=>inside(r,path)||inside(path,r)))throw new BrowserError("Profile directory must be separate from host, home and workspace");
 if(/(?:^|[\\/])(?:User Data|Chrome|Chromium|Microsoft Edge|Edge|\.config|AppData)(?:[\\/]|$)/i.test(path)&&!defaultChild)throw new BrowserError("Daily browser profile location is forbidden");
 if(existing.some(p=>inside(p.path,path)||inside(path,p.path)))throw new BrowserError("Profile directory already assigned",409);
 if(existsSync(path)){if(!lstatSync(path).isDirectory()||readdirSync(path).length)throw new BrowserError("Choose a new empty dedicated directory")}else mkdirSync(path,{recursive:true,mode:0o700});
 const p={id,name:name.trim(),path,marker};
 writeFileAtomicSync(join(path,MARKER),JSON.stringify({id,marker}),{windowsRetry:{}});return p;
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
