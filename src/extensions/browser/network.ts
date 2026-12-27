import {createServer,request as httpRequest,type IncomingMessage,type ServerResponse} from "node:http";
import {connect,isIP,type Socket} from "node:net";
import {lookup} from "node:dns/promises";
import {randomBytes,timingSafeEqual} from "node:crypto";
import {isBlockedVendorIp} from "../../shared/vendor-install.js";
import {BrowserError,scoped,type NetworkDenial,type OriginGrant,type Scope} from "./types.js";
export function parseOrigin(raw:string):URL{
 let u:URL;try{u=new URL(raw)}catch{throw new BrowserError("Invalid URL")}
 if(!["http:","https:"].includes(u.protocol)||u.username||u.password||!u.hostname)throw new BrowserError("Only HTTP(S) sites without URL credentials are allowed");
 return u
}
// Addresses typed by people ("baidu.com", "192.168.2.3", "localhost:3000/x") get HTTP(S); explicit schemes stay as typed.
export function normalizeAddress(raw:string):string{
 const value=raw.trim();if(!value)throw new BrowserError("Invalid URL");
 try{parseOrigin(value);return value}catch{}
 if(/^[a-z][a-z0-9+.-]*:/i.test(value)&&!/^[\w.-]+:\d{1,5}(?:[/?#]|$)/.test(value))return value;
 return "http://"+value;
}
const host=(u:URL)=>u.hostname.replace(/^\[|\]$/g,"");
const port=(u:URL)=>Number(u.port||(u.protocol==="https:"?443:80));
const normalized=(ip:string)=>isIP(ip)===6?new URL("http://["+ip+"]/").hostname.slice(1,-1):ip;
const denied=(ip:string)=>normalized(ip)==="fd00:ec2::254"|| /^(?:169\.254\.|0\.|224\.|240\.|fe[89ab]|ff|::)/i.test(ip)&&ip!=="::1";
const internalIp=(ip:string)=>/^(?:127\.|10\.|192\.168\.|172\.(?:1[6-9]|2[0-9]|3[01])\.|f[cd])/i.test(ip)||ip==="::1";
type Resolver=(hostname:string)=>Promise<string[]>;
const resolveDns:Resolver=async(h)=>isIP(h)?[h]:(await lookup(h,{all:true,verbatim:true})).map(x=>x.address);
export const BROWSER_TUN_DNS_MESSAGE="域名解析到 TUN fake-IP（198.18.0.0/15）时允许访问；裸 IP、内网、元数据与宿主控制端口仍被阻断。";
function denialHost(raw:string,connectMode=false):string{
 try{return host(new URL(connectMode?"https://"+raw:raw)).slice(0,128)}
 catch{return String(raw||"").replace(/^https?:\/\//i,"").replace(/^[^/]*@/,"").split(/[/?#]/)[0]!.slice(0,128)||"unknown"}
}
export async function authorizeOrigin(raw:string,scope:Scope|Scope[],grants:readonly OriginGrant[]|(()=>readonly OriginGrant[]),forbiddenPorts:ReadonlySet<number>,resolver:Resolver=resolveDns):Promise<{url:URL;ip:string}>{
 const scopes=Array.isArray(scope)?scope:[scope];
 const u=parseOrigin(raw),p=port(u);if(!Number.isSafeInteger(p)||p<1||p>65535)throw new BrowserError("Invalid network port");
 if(forbiddenPorts.has(p))throw new BrowserError("Host control port blocked",403);
 const targetHost=host(u),allowTunFakeIp=!isIP(targetHost);
 const ips=await resolver(targetHost);
 if(!ips.length||ips.some(ip=>!isIP(ip)||denied(ip)||(isBlockedVendorIp(ip,{allowTunFakeIp})&&!internalIp(ip))))throw new BrowserError("Destination blocked",403);
 if(forbiddenPorts.has(p))throw new BrowserError("Host control port blocked",403);
 const grant=(typeof grants==="function"?grants():grants).find(g=>g.origin===u.origin&&g.expiresAt>Date.now()&&scopes.some(s=>scoped(g.scope,s)));
 for(const ip of ips){
  if(isBlockedVendorIp(ip,{allowTunFakeIp})){
   if(!internalIp(ip)||forbiddenPorts.has(p)||!grant||!grant.addresses.includes(ip))throw new BrowserError("Private destination blocked",403);
  }
 }
 if(grant&&ips.some(ip=>!grant.addresses.includes(ip)))throw new BrowserError("Authorized origin DNS changed",403);
 return {url:u,ip:ips[0]!};
}
export async function createOriginGrant(raw:string,scope:OriginGrant["scope"],expiresAt:number,forbiddenPorts:ReadonlySet<number>):Promise<Omit<OriginGrant,"id"|"revision">>{
 const u=parseOrigin(raw);if(u.href!==u.origin+"/")throw new BrowserError("Grant requires an exact origin");
 if(forbiddenPorts.has(port(u)))throw new BrowserError("Host control port blocked",403);
 const targetHost=host(u),allowTunFakeIp=!isIP(targetHost);
 const addresses=await resolveDns(targetHost);
 if(!addresses.length||addresses.some(ip=>!isIP(ip)||denied(ip)||(isBlockedVendorIp(ip,{allowTunFakeIp})&&!internalIp(ip))))throw new BrowserError("Metadata or prohibited destination",403);
 if(!scope.all&&!scope.agentId&&!scope.profileId&&!scope.taskId)throw new BrowserError("Specify the authorized scope");
 if(!Number.isFinite(expiresAt)||expiresAt<=Date.now()||expiresAt>Date.now()+30*86400000)throw new BrowserError("Invalid grant expiry");
 return {origin:u.origin,scope,addresses,expiresAt}
}
export async function createProxy(scope:Scope|Scope[]|(()=>Scope[]),grants:()=>readonly OriginGrant[],forbiddenPorts:Set<number>,onDenial?:(denial:NetworkDenial)=>void){
 const scopes=()=>{const value=typeof scope==="function"?scope():scope;return Array.isArray(value)?value:[value]};
 const password=randomBytes(24).toString("base64url"),username="seedbrowser";
 const expected=Buffer.from("Basic "+Buffer.from(username+":"+password).toString("base64"));
 const sockets=new Set<Socket>();
 const active=new Map<()=>void,{url:URL;ip:string}>();
 const allowed=(url:URL,ip:string)=>!forbiddenPorts.has(port(url))&&(!isBlockedVendorIp(ip,{allowTunFakeIp:!isIP(host(url))})||grants().some(g=>g.origin===url.origin&&g.addresses.includes(ip)&&g.expiresAt>Date.now()&&scopes().some(s=>scoped(g.scope,s))));
 const recheck=()=>{for(const [abort,d] of active)if(!allowed(d.url,d.ip)){active.delete(abort);abort()}};
 const timer=setInterval(recheck,100);timer.unref();
 const auth=(req:IncomingMessage)=>{const value=Buffer.from(req.headers["proxy-authorization"]||"");return value.length===expected.length&&timingSafeEqual(value,expected)};
 const reject=(res:ServerResponse,status:number)=>{res.writeHead(status,status===407?{"Proxy-Authenticate":"Basic realm=browser"}:{});res.end()};
 const noteDenial=(raw:string,err:unknown,connectMode=false)=>{onDenial?.({host:denialHost(raw,connectMode),reason:err instanceof BrowserError?err.message:"Destination blocked",at:Date.now()})};
 const server=createServer(async(req,res)=>{
  req.on("error",()=>res.destroy());res.on("error",()=>req.destroy());
  if(!auth(req)){reject(res,407);return}
  try{
   const {url,ip}=await authorizeOrigin(req.url||"",scopes(),grants,forbiddenPorts);
   if(url.protocol!=="http:"){noteDenial(req.url||"",new BrowserError("Destination blocked",403));reject(res,403);return}
   const headers:Record<string,string|string[]|undefined>={...req.headers,host:url.host};delete headers["proxy-authorization"];delete headers["proxy-connection"];
   const up=httpRequest({host:ip,port:port(url),path:url.pathname+url.search,method:req.method,headers,timeout:30000},r=>{r.on("error",()=>res.destroy());res.writeHead(r.statusCode||502,r.headers);r.pipe(res)});
   const abort=()=>{up.destroy();res.destroy()};active.set(abort,{url,ip});res.once("close",()=>{active.delete(abort);up.destroy()});recheck();
   up.on("timeout",()=>up.destroy());up.on("error",()=>{if(!res.headersSent)reject(res,502);else res.destroy()});req.pipe(up);
  }catch(err){noteDenial(req.url||"",err);reject(res,403)}
 });
 server.on("connection",s=>{sockets.add(s);s.on("error",()=>s.destroy());s.on("close",()=>sockets.delete(s))});
 server.on("connect",async(req,client,head)=>{
  if(!auth(req)){client.end("HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=browser\r\n\r\n");return}
  try{
   const {url,ip}=await authorizeOrigin("https://"+(req.url||""),scopes(),grants,forbiddenPorts);
   const upstream=connect(port(url),ip);const abort=()=>{upstream.destroy();client.destroy()};active.set(abort,{url,ip});client.once("close",()=>active.delete(abort));recheck();sockets.add(upstream);upstream.on("close",()=>sockets.delete(upstream));upstream.setTimeout(60000,()=>upstream.destroy());
   upstream.once("connect",()=>{client.write("HTTP/1.1 200 Connection Established\r\n\r\n");if(head.length)upstream.write(head);upstream.pipe(client);client.pipe(upstream)});
   upstream.on("error",()=>client.destroy());client.on("error",()=>upstream.destroy());client.on("close",()=>upstream.destroy());
  }catch(err){noteDenial(req.url||"",err,true);client.end("HTTP/1.1 403 Forbidden\r\n\r\n")}
 });
 await new Promise<void>((resolve,reject)=>{server.once("error",reject);server.listen(0,"127.0.0.1",resolve)});
 const address=server.address();if(!address||typeof address==="string")throw new BrowserError("Proxy unavailable",503);
 forbiddenPorts.add(address.port);
 return {server:"http://127.0.0.1:"+address.port,username,password,recheck,close:()=>{clearInterval(timer);for(const s of sockets)s.destroy();server.close();forbiddenPorts.delete(address.port)}}
}
