import { randomUUID } from "node:crypto";
import type { Context, Hono } from "hono";
import { reply, type ExtensionContext } from "@seedagent/sdk";
import { isRecord } from "../../shared/record.js";
import type { BrowserManager } from "./manager.js";
import type { BrowserLogin } from "./login.js";
import { BrowserError, principalKey, type Principal } from "./types.js";

type Auth = { principal: Principal };
type Condition = {field:string;values:string[]};
type Field = {
 id:string;type:"text"|"password"|"select"|"checkbox";label:string;required?:boolean;disabled?:boolean;
 defaultValue?:string|boolean;options?:{value:string;label:string}[];showWhen?:Condition;maxLength?:number;placeholder?:string;
};
type Form = {title:string;description?:string;info?:string;note?:string;submitLabel:string;fields:Field[]};
type Claim = {kind:"login";id:string;claimId:string;revision:number}|{kind:"account";id?:string};
type Ticket = {id:string;principal:string;expiresAt:number;form:Form;claim:Claim};
const autoLabel="自动使用此登录信息";
const when=(...values:string[]):Condition=>({field:"mode",values});
const credentialFields=(condition?:Condition):Field[]=>[
 {id:"username",type:"text",label:"用户名",maxLength:512,showWhen:condition},
 {id:"password",type:"password",label:"密码",required:true,maxLength:4096,showWhen:condition},
];

/**
 * Browser-only protocol adapter for the host's plain sensitive-form renderer.
 * Tickets are transient and one-use, not a credential store. Underlying login
 * challenge/permission/real-page validation remains in BrowserLogin.
 */
export function mountBrowserSensitiveForms(app:Hono,ctx:ExtensionContext,manager:BrowserManager,login:BrowserLogin,auth:(c:Context)=>Auth,body:(c:Context)=>Promise<Record<string,unknown>>) {
 const tickets=new Map<string,Ticket>();
 function requireAccount(a:Auth){
  if(a.principal.kind!=="owner"||manager.settings().trust!=="trusted-host"||!ctx.host.credentials.assertReady())throw new BrowserError("Account modification requires owner and protected credentials",403);
 }
 function findTicket(c:Context,a:Auth,input:Record<string,unknown>){
  const id=c.req.param("formId"),key=input.ticket;
  if(typeof key!=="string")throw new BrowserError("Invalid form ticket",400);
  const t=tickets.get(key);
  if(!t||t.id!==id||t.principal!==principalKey(a.principal)||t.expiresAt<=Date.now())throw new BrowserError("Form expired or no longer current",409);
  return {key,t};
 }
 function readValues(t:Ticket,input:Record<string,unknown>){
  if(!isRecord(input.values))throw new BrowserError("Invalid form values");
  const values=input.values;
  const out:Record<string,unknown>={};
  for(const key of Object.keys(values)){
   const f=t.form.fields.find(x=>x.id===key);
   if(!f||f.disabled||f.showWhen&&!f.showWhen.values.includes(String(values[f.showWhen.field])))throw new BrowserError("Invalid form field");
  }
  for(const f of t.form.fields){
   if(f.disabled||f.showWhen&&!f.showWhen.values.includes(String(values[f.showWhen.field])))continue;
   const v=values[f.id];
   if(f.required&&(v===undefined||v===""))throw new BrowserError("Missing required field");
   if(f.type==="checkbox"&&typeof v!=="boolean"||f.type==="select"&&!f.options?.some(o=>o.value===v)|| (f.type==="text"||f.type==="password")&&(typeof v!=="string"||v.length>(f.maxLength??4096)))throw new BrowserError("Invalid form value");
   out[f.id]=v;
  }
  return out;
 }
 app.post("/sensitive-forms/:formId/open",async c=>{
  auth(c);await body(c);const a=auth(c),id=c.req.param("formId");
  const match=/^(login|account):([A-Za-z0-9_-]{1,128})$/.exec(id);
  if(!match)throw new BrowserError("Invalid form",404);
  const scope=principalKey(a.principal),now=Date.now();
  for(const [key,t] of tickets)if(t.expiresAt<=now)tickets.delete(key);
  // Refresh invalidates an earlier ticket even if the login claim itself is unchanged.
  for(const [key,t] of tickets)if(t.id===id&&t.principal===scope)tickets.delete(key);
  if(tickets.size>=128)throw new BrowserError("Too many open forms",429);
  const rowId=match[2]!;
  let form:Form,claim:Claim,expiresAt=now+10*60_000;
  if(match[1]==="login"){
   const row=login.row(rowId),d=login.detail(row,a.principal);
   if(!d.canClaim||!d.origin||d.mode!=="login"||(!d.canFillOnce&&!d.canUseSaved)||d.expiresAt<=now)throw new BrowserError("Login request no longer available",409);
   const r=login.claim(rowId,a.principal,d.revision),current=login.detail(r,a.principal);
   if(!current.origin||current.origin!==d.origin||!r.claimId)throw new BrowserError("Login request changed",409);
   const options:{value:string;label:string}[]=[];
   if(current.canFillOnce)options.push({value:"once",label:"仅本次填写"});
   if(current.canSave)options.push({value:"save",label:"保存并填写"});
   if(current.canUseSaved&&current.savedAccounts.length)options.push({value:"saved",label:"使用已保存账号"});
   if(!options.length)throw new BrowserError("Login request no longer available",409);
   const preferred=options.find(x=>x.value==="save")?.value??options.find(x=>x.value==="saved")?.value??options[0]!.value;
   const modeField:Field={id:"mode",type:"select",label:"登录方式",required:true,options,defaultValue:preferred};
   const fields:Field[]=[modeField];
   if(current.canUseSaved&&current.savedAccounts.length)fields.push({id:"accountId",type:"select",label:"选择账号",required:true,showWhen:when("saved"),options:current.savedAccounts.map(x=>({value:x.id,label:x.label+" · "+x.usernameMasked})),defaultValue:current.savedAccounts.length===1?current.savedAccounts[0]!.id:""});
   if(current.canSave)fields.push({id:"auto",type:"checkbox",label:autoLabel,defaultValue:true,showWhen:when("save")});
   const secretModes=options.filter(x=>x.value!=="saved").map(x=>x.value);
   if(current.canFillOnce)fields.push(...credentialFields(when(...secretModes)));
   form={title:current.canFillOnce?"添加密码":"使用服务器已保存账号",info:"实际网站\n"+current.origin,submitLabel:"确认填写",fields,note:"填写密码不等于批准提交表单、付款或其他操作。",...(!current.canFillOnce?{description:"当前请求只允许批准服务器使用已保存的匹配账号。"}:{}),};
   claim={kind:"login",id:rowId,claimId:r.claimId,revision:r.revision};
   expiresAt=Math.min(expiresAt,r.expiresAt);
  }else{
   requireAccount(a);
   const account=rowId==="new"?undefined:login.listAccounts(a).find(x=>x.id===rowId);
   if(rowId!=="new"&&!account)throw new BrowserError("Account not found",404);
   const profiles=manager.store.read().profiles.map(x=>({value:x.id,label:x.name}));
   if(!profiles.length||account&&!profiles.some(x=>x.value===account.profileId))throw new BrowserError("Profile unavailable",409);
   form={title:"网站账号密码",submitLabel:"保存",fields:[
    {id:"profileId",type:"select",label:"Profile",required:true,disabled:!!account,options:profiles,defaultValue:account?.profileId??profiles[0]!.value},
    {id:"origin",type:"text",label:"精确网站 Origin",required:true,disabled:!!account,defaultValue:account?.origin??"",maxLength:2048,placeholder:"https://example.com"},
    {id:"label",type:"text",label:"账号名称",required:true,defaultValue:account?.label??"",maxLength:80},
    {id:"auto",type:"checkbox",label:autoLabel,defaultValue:account?.auto??true},
    ...credentialFields()
   ],...(account?{info:"原账号："+account.usernameMasked+"（不显示原密码）"}:{}),};
   claim={kind:"account",id:account?.id};
  }
  const ticket=randomUUID();tickets.set(ticket,{id,principal:scope,expiresAt,form,claim});
  return reply(c,{ticket,form});
 });
 app.post("/sensitive-forms/:formId/submit",async c=>{
  auth(c);const input=await body(c),a=auth(c),{key,t}=findTicket(c,a,input);
  const values=readValues(t,input);tickets.delete(key);
  if(t.claim.kind==="login"){
   const claim=t.claim,row=login.row(claim.id);
   if(row.state!=="claimed"||row.claimId!==claim.claimId||row.revision!==claim.revision)throw new BrowserError("Login claim changed",409);
   const r=await login.resolve(claim.id,a,{...values,claimId:claim.claimId,revision:claim.revision,requestId:randomUUID()});
   auth(c);
   if(r.state==="completed")return reply(c,r.warning?{message:r.warning,close:false}:{close:true});
   const message=r.state==="stale"?"真实页面或登录表单已变化，未继续填写。":r.state==="uncertain"?"浏览器无法确认填写效果；请检查实际页面，不会自动重试。":"登录请求已结束，请查看当前任务。";
   return reply(c,{message,close:false});
  }
  const accountId=t.claim.id;
  await ctx.host.runMaintenanceWork(()=>{
   const fresh=auth(c);requireAccount(fresh);
   if(accountId)return login.updateAccount(fresh,accountId,{label:values.label,...(values.username?{username:values.username}:{}),password:values.password,auto:values.auto});
   return login.createAccount(fresh,{...values,origin:String(values.origin).trim(),label:String(values.label).trim()});
  });
  auth(c);return reply(c,{message:"账号已保存。",close:false});
 });
 app.post("/sensitive-forms/:formId/cancel",async c=>{
  auth(c);const input=await body(c),a=auth(c),{key,t}=findTicket(c,a,input);
  tickets.delete(key);
  if(t.claim.kind==="login"){
   const row=login.row(t.claim.id);
   // Even an owner ticket cannot cancel a replaced claim or later intent.
   if(row.state==="claimed"&&row.claimId===t.claim.claimId&&row.revision===t.claim.revision)login.cancel(row.id,a.principal,t.claim.claimId);
  }
  return reply(c,{ok:true});
 });
}
