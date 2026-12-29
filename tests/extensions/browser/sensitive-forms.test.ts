import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { type ExtensionContext } from "@seedagent/sdk";
import { BrowserManager } from "../../../src/extensions/browser/manager.js";
import { BrowserLogin } from "../../../src/extensions/browser/login.js";
import { mountBrowserSensitiveForms } from "../../../src/extensions/browser/sensitive-forms.js";
import { WORKER_SOURCE } from "../../../src/extensions/browser/worker-source.js";
import { BrowserError, type Principal, type Task, type LoginRequest } from "../../../src/extensions/browser/types.js";

const roots:string[]=[],logins:BrowserLogin[]=[];
afterEach(()=>{for(const login of logins.splice(0))login.clearPendingPasswords();for(const p of roots.splice(0))rmSync(p,{recursive:true,force:true})});
function fixture(encrypted=false){
 const dir=mkdtempSync(join(tmpdir(),"seed-form-test-"));roots.push(dir);
 const readJson=vi.fn(()=>[]),writeJson=vi.fn(),log={info:vi.fn(),warn:vi.fn()};
 const ctx={log,paths:{dataDir:dir},config:{host:()=>({serverPort:18789})},events:{emit:vi.fn(),broadcast:vi.fn()},host:{isAuthPrincipalActive:()=>true,isShuttingDown:()=>false,credentials:{assertReady:()=>encrypted,readJson,writeJson},runMaintenanceWork:(f:()=>unknown)=>f(),onAuthPrincipalRevoked:()=>()=>{}},agents:{isExtensionDisabled:()=>false}} as unknown as ExtensionContext;
 const manager=new BrowserManager(ctx),login=new BrowserLogin(ctx,manager);logins.push(login);
 const task:Task={id:"t",taskId:"t",agentId:"a",sessionId:"",profileId:"p",branchId:1,generation:"g",revision:1,state:"running",control:"agent",tabs:[],tabId:"tab",viewport:{width:100,height:100,epoch:1},rssMb:null,lastActivity:Date.now(),createdAt:Date.now(),profilePath:"unused",launchKey:"key"};
 const row:LoginRequest={id:"r",taskId:"t",sessionId:"",agentId:"a",branchId:1,nativeTaskId:1,generation:"g",tabId:"tab",epoch:1,origin:"https://fixture.example",challenge:"challenge",fields:"both",automatic:true,originEpoch:1,mode:"login",state:"pending",revision:1,expiresAt:Date.now()+60000};
 task.tabs.push({id:row.tabId,url:row.origin+"/username",title:"fixture",epoch:1});
 manager.store.mutate(d=>{d.settings.trust="trusted-host";d.settings.modelEnabled=true;d.tasks.push(task);d.requests.push(row);d.profiles.push({id:"p",name:"fixture",path:"unused",marker:"m"})});
 const scope=vi.spyOn(manager,"scopeCurrent").mockResolvedValue(true);
 let fills=0,steps=0;
 let proof={origin:row.origin,originEpoch:row.originEpoch,epoch:2,tabId:row.tabId};
 let matchesSavedAccount=true;
 vi.spyOn(manager,"privateCall").mockImplementation(async(_id,op)=>{
  if(op==="proveLogin")return {...proof,challenge:"password-"+steps,fields:"password",automatic:false,expiresAt:Date.now()+60000} as never;
  if(op==="validateForm")return {valid:true,matchesSavedAccount} as never;
  if(op==="fillLogin")fills++;
  return {outcome:"completed"} as never;
 });
 let principal:Principal={kind:"owner"},viewer=true;
 const app=new Hono();
 app.onError((e,c)=>c.json({ok:false},(e instanceof BrowserError?e.status:500) as never));
 mountBrowserSensitiveForms(app,ctx,manager,login,()=>{if(!viewer)throw new BrowserError("Denied",403);return {principal}},async c=>c.req.json());
 const post=(id:string,action:string,data:object={})=>app.request("/sensitive-forms/"+encodeURIComponent(id)+"/"+action,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(data)});
 const next=async(changes:Partial<typeof proof>={})=>{
  proof={...proof,...changes};const current=manager.touch(task.id,t=>{t.tabId=proof.tabId;t.viewport.epoch=proof.epoch});
  return login.create(current,2,String(++steps),{mode:"login",target:{tabId:proof.tabId,epoch:proof.epoch,passwordRef:"pwd"}});
 };
 return {login,manager,row,post,scope,writeJson,next,log,get fills(){return fills},setIdentityMatch(v:boolean){matchesSavedAccount=v},setPrincipal(p:Principal){principal=p},setViewer(v:boolean){viewer=v}};
}
const values={mode:"once",username:"synthetic-user",password:"synthetic-only"};
describe("browser sensitive-form adapter",()=>{
 it.each(["once","save"] as const)("closes the consumed form on an uncertain %s result while leaving card state unchanged",async mode=>{
  const f=fixture(mode==="save");
  const submitted={...values,mode,...(mode==="save"?{auto:false}:{})};
  const opened=await f.post("login:r","open"),{ticket}=(await opened.json()).payload;
  const resolve=vi.spyOn(f.login,"resolve").mockImplementation(async()=>{
   f.manager.store.mutate(d=>{d.requests[0]!.state="uncertain"});
   return f.login.row("r");
  });
  const response=await f.post("login:r","submit",{ticket,values:submitted});
  expect(response.status).toBe(200);
  expect((await response.json()).payload).toMatchObject({close:true,message:expect.stringContaining("不会自动重试")});
  expect(f.login.row("r").state).toBe("uncertain");
  expect((await f.post("login:r","submit",{ticket,values})).status).toBe(409);
  expect(resolve).toHaveBeenCalledTimes(1);
  expect(f.fills).toBe(0);
  expect(f.log.warn).toHaveBeenCalledExactlyOnceWith(`[browser] Credential form result=uncertain; account save=${mode==="save"?"confirmed":"not-requested"}.`);
  expect(JSON.stringify(f.log.warn.mock.calls)).not.toContain(values.password);
  expect(JSON.stringify(f.log.warn.mock.calls)).not.toContain(values.username);
 });
 it.each(["uncertain","completed"] as const)("stores explicitly approved credentials before a %s result, with automatic use off",async outcome=>{
  const f=fixture(true);
  const worker=vi.mocked(f.manager.privateCall);
  const opened=await f.post("login:r","open"),{ticket}=(await opened.json()).payload;
  worker.mockImplementation(async(_id,op)=>{
   if(op==="validateForm")return {valid:true} as never;
   if(op==="fillLogin"){expect(f.writeJson).toHaveBeenCalledTimes(1);return {outcome} as never}
   throw Error("Unexpected fixture operation");
  });
  const response=await f.post("login:r","submit",{ticket,values:{...values,mode:"save",auto:outcome==="uncertain"}});
  expect(response.status).toBe(200);
  expect((await response.json()).payload.close).toBe(true);
  expect(f.writeJson).toHaveBeenCalledTimes(1);
  expect(f.writeJson.mock.calls[0]?.[1]).toEqual([expect.objectContaining({auto:false})]);
  expect(f.login.row("r")).toMatchObject({state:outcome,accountSaved:true});
  expect(f.login.detail(f.login.row("r"),{kind:"owner"})).toMatchObject({state:outcome,accountSaved:true});
  expect(outcome==="uncertain"?f.log.warn:f.log.info).toHaveBeenCalledExactlyOnceWith(`[browser] Credential form result=${outcome}; account save=confirmed.`);
 });
 it.each(["during validation","already stale"] as const)("saves an explicitly approved account even when the form becomes stale %s",async where=>{
  const f=fixture(true);
  const {ticket}=(await (await f.post("login:r","open")).json()).payload;
  const worker=vi.mocked(f.manager.privateCall);
  worker.mockImplementation(async()=>{throw Error("Synthetic unavailable form")});
  if(where==="already stale")f.login.finish("r","stale");
  const response=await f.post("login:r","submit",{ticket,values:{...values,mode:"save",auto:true}});
  expect(response.status).toBe(200);expect((await response.json()).payload.close).toBe(true);
  expect(f.writeJson).toHaveBeenCalledTimes(1);
  expect(f.writeJson.mock.calls[0]?.[1]).toEqual([expect.objectContaining({auto:false})]);
  expect(f.login.row("r")).toMatchObject({state:"stale",accountSaved:true});
  expect(worker.mock.calls.some(call=>call[1]==="fillLogin")).toBe(false);
  expect((await f.post("login:r","submit",{ticket,values:{...values,mode:"save",auto:true}})).status).toBe(409);
  expect(f.writeJson).toHaveBeenCalledTimes(1);
 });
 it.each(["stale","cancelled","expired","completed"] as const)("closes the submitted input dialog for terminal %s",async state=>{
  const f=fixture();const {ticket}=(await (await f.post("login:r","open")).json()).payload;
  vi.spyOn(f.login,"resolve").mockImplementation(async()=>{
   f.manager.store.mutate(d=>{d.requests[0]!.state=state});
   return f.login.row("r");
  });
  const response=await f.post("login:r","submit",{ticket,values});
  expect(response.status).toBe(200);expect((await response.json()).payload.close).toBe(true);
  expect(f.login.row("r").state).toBe(state);expect(f.fills).toBe(0);
 });
 it("saved login option uses the checkbox for automatic use without changing its value or default",async()=>{
  const f=fixture(),detail=f.login.detail.bind(f.login);
  vi.spyOn(f.login,"detail").mockImplementation((...args)=>({...detail(...args),canSave:true}));
  const response=await f.post("login:r","open");expect(response.status).toBe(200);
  const {form}= (await response.json()).payload;
  expect(form.fields.find((field:{id:string})=>field.id==="mode")).toMatchObject({defaultValue:"save",options:expect.arrayContaining([{value:"save",label:"保存并填写"}])});
  expect(form.fields.find((field:{id:string})=>field.id==="auto")).toMatchObject({label:"自动使用此登录信息",defaultValue:true,showWhen:{field:"mode",values:["save"]}});
 });
 it("uses current actual origin, binds a single use ticket, and never returns field values",async()=>{
  const f=fixture();
  const open=await f.post("login:r","open");
  expect(open.status).toBe(200);
  const data=await open.json();
  const {ticket,form}=data.payload;
  expect(form.info).toContain("https://fixture.example");
  expect(form.fields.find((x:{type:string})=>x.type==="password").defaultValue).toBeUndefined();
  const submission=await f.post("login:r","submit",{ticket,values});
  expect(submission.status).toBe(200);
  expect(JSON.stringify(await submission.json())).not.toContain(values.password);
  expect(f.fills).toBe(1);
  expect((await f.post("login:r","submit",{ticket,values})).status).toBe(409);
  expect(f.fills).toBe(1);
 });
 it("once fills the real worker path without submitting, saving credentials or enabling later automatic fill",async()=>{
  const f=fixture(true),create=vi.spyOn(f.login,"createAccount"),update=vi.spyOn(f.login,"updateAccount");
  const fillUser=vi.fn(async()=>{}),fillPassword=vi.fn(async()=>{}),validate=vi.fn(async()=>{}),forms=new Map([["challenge",{user:{fill:fillUser},pwd:{fill:fillPassword}}]]);
  const start=WORKER_SOURCE.indexOf("async function fillLogin("),end=WORKER_SOURCE.indexOf("async function operation(",start);
  expect(start).toBeGreaterThanOrEqual(0);expect(end).toBeGreaterThan(start);
  // Execute only the existing fill routine with fake controls; never start or connect a browser.
  const fill=new Function("session","validateForm","clearRefs","rememberSecret","disposeProof",WORKER_SOURCE.slice(start,end)+"\nreturn fillLogin")(()=>({forms}),validate,vi.fn(),vi.fn(),vi.fn());
  const worker=vi.mocked(f.manager.privateCall);
  worker.mockImplementation(async(_id,op,args)=>{
   if(op==="validateForm")return {valid:true} as never;
   if(op==="fillLogin")return await fill(args) as never;
   throw Error("Unexpected worker operation "+op);
  });
  const opened=await f.post("login:r","open"),{ticket,form}= (await opened.json()).payload;
  expect(form.fields.find((x:{id:string})=>x.id==="mode").options).toContainEqual({value:"once",label:"仅本次填写"});
  expect(form.fields.find((x:{id:string})=>x.id==="mode").defaultValue).toBe("save"); // select once explicitly even when saving is available
  const submitted=await f.post("login:r","submit",{ticket,values});expect(submitted.status).toBe(200);
  expect((await submitted.json()).payload.close).toBe(true);
  expect(fillUser).toHaveBeenCalledExactlyOnceWith(values.username,{timeout:3000});
  expect(fillPassword).toHaveBeenCalledExactlyOnceWith(values.password,{timeout:3000});
  expect(worker.mock.calls.map(call=>call[1])).toEqual(["validateForm","fillLogin"]);
  expect(f.login.row("r").state).toBe("completed");
  expect(create).not.toHaveBeenCalled();expect(update).not.toHaveBeenCalled();expect(f.writeJson).not.toHaveBeenCalled();
  expect(f.login.listAccounts({principal:{kind:"owner"}})).toEqual([]);
  f.manager.store.mutate(d=>d.requests.push({...f.row,id:"later",challenge:"later-challenge"}));
  expect((await f.login.autoFill("later")).state).toBe("pending");
  expect(worker.mock.calls.map(call=>call[1])).toEqual(["validateForm","fillLogin"]);
  expect(f.writeJson).not.toHaveBeenCalled();
 });
 it.each(["username","password"] as const)("collects a complete pair even though this page only receives %s",async field=>{
  const f=fixture();
  f.manager.store.mutate(d=>{d.requests[0]!.fields=field;d.requests[0]!.automatic=false});
  const submit=await f.post("login:r","open"),{ticket,form}=(await submit.json()).payload;
  expect(form.fields.find((x:{id:string})=>x.id==="mode").defaultValue).toBe("once");
  for(const key of ["username","password"])expect(form.fields.find((x:{id:string})=>x.id===key)).toMatchObject({required:true,showWhen:{values:["once"]}});
  expect(form.note).toContain("网页脚本可能在填写时立即处理输入");
  expect((await f.post("login:r","submit",{ticket,values:{mode:"once",[field]:values[field]}})).status).toBe(400);
  expect((await f.post("login:r","submit",{ticket,values})).status).toBe(200);
  expect(vi.mocked(f.manager.privateCall).mock.calls[1]?.[2]).toEqual({challenge:"challenge",[field]:values[field]});
  expect(f.writeJson).not.toHaveBeenCalled();
 });
 async function beginSplit(expiresAt?:number){
  const f=fixture();
  f.manager.store.mutate(d=>{const row=d.requests[0]!;row.fields="username";row.automatic=false;if(expiresAt!==undefined)row.expiresAt=expiresAt});
  const opened=await f.post("login:r","open"),{ticket}=(await opened.json()).payload;
  expect((await f.post("login:r","submit",{ticket,values})).status).toBe(200);
  return f;
 }
 it("requires fresh trusted confirmation, then consumes the staged password without sending it to the UI",async()=>{
  const f=await beginSplit(),call=vi.mocked(f.manager.privateCall);
  f.manager.onInvalidated?.(f.manager.task("t"),"stale"); // same-origin navigation can be observed before the next request
  const next=await f.next(),id="login:"+next.id;
  expect((await f.login.autoFill(next.id)).state).toBe("pending");expect(f.fills).toBe(1);
  const opened=await f.post(id,"open"),data=await opened.json(),{ticket,form}=data.payload;
  expect(form.fields.find((x:{id:string})=>x.id==="mode").defaultValue).toBe("resume");
  expect(form.info).toContain("sy***");
  expect(JSON.stringify(data)).not.toContain(values.password);
  expect(JSON.stringify(f.manager.store.read())).not.toContain(values.password);
  const claim=f.login.row(next.id);
  await expect(f.login.resolve(next.id,{principal:{kind:"owner"}},{mode:"resume",claimId:claim.claimId,revision:claim.revision})).rejects.toThrow(/Invalid login mode/);
  const submit=await f.post(id,"submit",{ticket,values:{mode:"resume"}});
  expect(submit.status).toBe(200);
  expect(JSON.stringify(await submit.json())).not.toContain(values.password);
  expect((await f.post(id,"submit",{ticket,values:{mode:"resume"}})).status).toBe(409);
  expect(call.mock.calls.filter(c=>c[1]==="fillLogin").map(c=>c[2])).toEqual([
   {challenge:"challenge",username:values.username},{challenge:next.challenge,password:values.password},
  ]);
  const retry=await f.next(),retryForm=(await (await f.post("login:"+retry.id,"open")).json()).payload.form;
  expect(retryForm.fields[0].defaultValue).toBe("once");
  expect(f.writeJson).not.toHaveBeenCalled();
 });
 async function parkForVerification(f:ReturnType<typeof fixture>){
  const t=f.manager.touch("t",task=>{task.tabs[0]!.url=f.row.origin+"/verification";task.viewport.epoch=2});
  return f.login.create(t,2,"verify",{mode:"manual"});
 }
 it("keeps the one-time password when an unclaimed verification wait becomes stale on the same site",async()=>{
  const f=await beginSplit(),wait=await parkForVerification(f),owner={kind:"owner"} as const;
  expect(wait.state).toBe("pending");expect(f.fills).toBe(1);
  await expect(f.next()).rejects.toThrow(); // A pending handoff still blocks model control.
  const advanced=f.manager.touch("t",t=>{t.tabs[0]!.url=f.row.origin+"/password";t.viewport.epoch=3});
  f.manager.onInvalidated?.(advanced,"stale");
  expect(f.login.row(wait.id).state).toBe("stale");
  const next=await f.next({epoch:3}),id="login:"+next.id;
  const card=f.login.detail(next,owner);
  expect(card.canResumePassword).toBe(true);expect(card.resume).toBeUndefined();
  const {ticket,form}=(await (await f.post(id,"open")).json()).payload;
  expect(form.fields[0].defaultValue).toBe("resume");expect(form.fields.find((x:{id:string})=>x.id==="password").showWhen.values).not.toContain("resume");
  expect(f.fills).toBe(1);
  expect((await f.post(id,"submit",{ticket,values:{mode:"resume"}})).status).toBe(200);
  expect(f.fills).toBe(2);expect(f.writeJson).not.toHaveBeenCalled();
 });
 it.each(["takeover","claim","cancel","tab leaves origin","origin epoch changes","scope lost"] as const)("does not keep a verification wait's password after %s",async change=>{
  const f=await beginSplit(),wait=await parkForVerification(f);
  const owner={kind:"owner"} as const;
  if(change==="takeover")f.manager.onLoginContextChanged?.("t");
  if(change==="claim")f.login.claim(wait.id,owner,wait.revision);
  if(change==="cancel")f.login.cancel(wait.id,owner);
  if(change==="scope lost"){
   f.scope.mockResolvedValue(false);await f.login.tick();f.scope.mockResolvedValue(true);
  }else{
   const t=f.manager.touch("t",t=>{t.viewport.epoch=3;if(change==="tab leaves origin")t.tabs[0]!.url="https://different.example/"});
   f.manager.onInvalidated?.(t,"stale");
  }
  const next=await f.next({epoch:3,...(change==="origin epoch changes"?{originEpoch:3}:{})}),id="login:"+next.id;
  expect(f.login.detail(next,owner).canResumePassword).toBe(false);
  const {form}=(await (await f.post(id,"open")).json()).payload;
  expect(form.fields[0].defaultValue).toBe("once");expect(f.fills).toBe(1);
 });
 it.each(["origin","tab","left and returned","takeover","expired","different principal"] as const)("does not offer the one-time password after %s",async change=>{
  const f=await beginSplit();
  if(change==="takeover")f.manager.onLoginContextChanged?.("t");
  if(change==="different principal"){
   f.manager.store.mutate(d=>d.grants.push({id:"grant",deviceId:"peer",scope:{taskId:"t"},permissions:["viewer","control","login-once"],expiresAt:Date.now()+20000,revision:1}));
   f.setPrincipal({kind:"device",id:"peer",label:"Peer"});
  }
  const changed=change==="origin"?{origin:"https://different.example"}:change==="tab"?{tabId:"other"}:change==="left and returned"?{originEpoch:3}:{};
  const clock=change==="expired"?vi.spyOn(Date,"now").mockReturnValue(f.row.expiresAt+1):undefined;
  try{
   const next=await f.next(changed),id="login:"+next.id,opened=await f.post(id,"open");expect(opened.status).toBe(200);
   const {ticket,form}=(await opened.json()).payload;
   expect(form.fields[0].options.some((o:{value:string})=>o.value==="resume")).toBe(false);
   expect((await f.post(id,"submit",{ticket,values:{mode:"resume"}})).status).toBe(400);
   expect(f.fills).toBe(1);
  }finally{clock?.mockRestore()}
 });
 it("does not stage a password when the browser loses its session scope during the username fill",async()=>{
  const f=fixture();
  f.manager.store.mutate(d=>{d.requests[0]!.fields="username"});
  f.scope.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  const {ticket}=(await (await f.post("login:r","open")).json()).payload;
  expect((await f.post("login:r","submit",{ticket,values})).status).toBe(200);
  const next=await f.next(),{form}=(await (await f.post("login:"+next.id,"open")).json()).payload;
  expect(form.fields[0].defaultValue).toBe("once");expect(f.fills).toBe(1);
 });
 it("does not fill an expired staged password even from a still-valid ticket, and allows fresh entry",async()=>{
  const expiresAt=Date.now()+15000,f=await beginSplit(expiresAt),next=await f.next(),id="login:"+next.id;
  const {ticket,form}=(await (await f.post(id,"open")).json()).payload;
  expect(form.fields[0].defaultValue).toBe("resume");
  const clock=vi.spyOn(Date,"now").mockReturnValue(expiresAt+1);
  try{
   const submitted=await f.post(id,"submit",{ticket,values:{mode:"resume"}});
   expect(submitted.status).toBe(200);
   expect((await submitted.json()).payload).toMatchObject({close:true,message:expect.stringContaining("请重新打开表单")});
   expect(f.fills).toBe(1);
   const fresh=(await (await f.post(id,"open")).json()).payload;
   expect(fresh.form.fields[0].defaultValue).toBe("once");
   expect((await f.post(id,"submit",{ticket:fresh.ticket,values})).status).toBe(200);
   expect(f.fills).toBe(2);
  }finally{clock.mockRestore()}
 });
 it("clears the staged password when the password-step form is cancelled",async()=>{
  const f=await beginSplit(),next=await f.next(),id="login:"+next.id,{ticket}=(await (await f.post(id,"open")).json()).payload;
  expect((await f.post(id,"cancel",{ticket})).status).toBe(200);
  const retry=await f.next(),form=(await (await f.post("login:"+retry.id,"open")).json()).payload.form;
  expect(form.fields[0].defaultValue).toBe("once");expect(f.fills).toBe(1);
 });
 it.each(["ask","auto","account mismatch","off before password"] as const)("saves both fields and honors the setting at the password step: %s",async mode=>{
  const f=fixture(true);
  let accounts:unknown[]=[];
  vi.mocked(f.manager.ctx.host.credentials.readJson).mockImplementation(()=>accounts as never);
  f.writeJson.mockImplementation((_path,rows)=>{accounts=rows});
  f.manager.store.mutate(d=>{d.requests[0]!.fields="username"});
  const opened=await f.post("login:r","open"),{ticket}=(await opened.json()).payload;
  const auto=mode!=="ask";
  expect((await f.post("login:r","submit",{ticket,values:{...values,mode:"save",auto}})).status).toBe(200);
  const call=vi.mocked(f.manager.privateCall);
  expect(call.mock.calls[1]?.[2]).toEqual({challenge:"challenge",username:values.username});
  expect(accounts).toMatchObject([{username:values.username,password:values.password,auto}]);
  const wait=await parkForVerification(f);
  f.manager.onInvalidated?.(f.manager.task("t"),"stale");
  expect(f.login.row(wait.id).state).toBe("stale");
  const next=await f.next(),id="login:"+next.id;
  if(mode==="account mismatch")f.setIdentityMatch(false);
  if(mode==="off before password")(accounts[0] as {auto:boolean}).auto=false;
  const result=await f.login.autoFill(next.id);
  if(mode==="auto"){
   expect(result.state).toBe("completed");expect(f.fills).toBe(2);
   expect(call.mock.calls.at(-1)?.[2]).toEqual({challenge:next.challenge,password:values.password,expectedUsername:values.username,automatic:"saved-password"});
   expect((await f.post(id,"open")).status).toBe(409);
   expect((await f.login.autoFill(next.id)).state).toBe("completed");expect(f.fills).toBe(2);
   return;
  }
  if(mode==="account mismatch"){
   expect(result.state).toBe("pending");expect(f.fills).toBe(1);
   expect((await f.post(id,"open")).status).toBe(200);
   return;
  }
  expect(result.state).toBe("pending");expect(f.fills).toBe(1);
  const second=(await (await f.post(id,"open")).json()).payload;
  expect(second.form.fields[0].defaultValue).toBe("saved");
  const accountId=second.form.fields.find((x:{id:string})=>x.id==="accountId").defaultValue;
  expect((await f.post(id,"submit",{ticket:second.ticket,values:{mode:"saved",accountId}})).status).toBe(200);
  expect(call.mock.calls.at(-1)?.[2]).toEqual({challenge:next.challenge,password:values.password});
  expect(f.writeJson).toHaveBeenCalledTimes(auto?2:1);
 });
 it("uses an already-saved automatic account for a script-driven username step and its matched password step",async()=>{
  const f=fixture(true),call=vi.mocked(f.manager.privateCall);
  vi.mocked(f.manager.ctx.host.credentials.readJson).mockReturnValue([{id:"stored",profileId:"p",origin:f.row.origin,username:values.username,password:values.password,auto:true}] as never);
  f.manager.store.mutate(d=>{d.requests[0]!.fields="username";d.requests[0]!.automatic=false});
  expect((await f.login.autoFill("r")).state).toBe("completed");
  expect(call.mock.calls.at(-1)?.[2]).toEqual({challenge:f.row.challenge,username:values.username,automatic:"saved-username"});
  const next=await f.next();expect((await f.login.autoFill(next.id)).state).toBe("completed");
  expect(call.mock.calls.at(-1)?.[2]).toEqual({challenge:next.challenge,password:values.password,expectedUsername:values.username,automatic:"saved-password"});
  expect(f.fills).toBe(2);expect(f.writeJson).not.toHaveBeenCalled();
 });
 it("cannot submit across principal, form identity, closed transport, or refreshed ticket",async()=>{
  const f=fixture();
  const a=(await (await f.post("login:r","open")).json()).payload.ticket;
  const b=(await (await f.post("login:r","open")).json()).payload.ticket;
  expect((await f.post("login:r","submit",{ticket:a,values})).status).toBe(409);
  expect((await f.post("account:new","submit",{ticket:b,values})).status).toBe(409);
  f.setPrincipal({kind:"device",id:"other",label:"Other"});
  expect((await f.post("login:r","submit",{ticket:b,values})).status).toBe(409);
  f.setPrincipal({kind:"owner"});f.setViewer(false);
  expect((await f.post("login:r","submit",{ticket:b,values})).status).toBe(403);
  expect(f.fills).toBe(0);
 });
 it("rejects unknown fields and cancellation invalidates the live claim",async()=>{
  const f=fixture();
  const ticket=(await (await f.post("login:r","open")).json()).payload.ticket;
  expect((await f.post("login:r","submit",{ticket,values:{...values,redirect:"https://irrelevant.invalid"}})).status).toBe(400);
  expect((await f.post("login:r","cancel",{ticket})).status).toBe(200);
  expect(f.login.row("r").state).toBe("cancelled");
  expect((await f.post("login:r","submit",{ticket,values})).status).toBe(409);
  expect(f.fills).toBe(0);
 });
});
