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

const roots:string[]=[];
afterEach(()=>{for(const p of roots.splice(0))rmSync(p,{recursive:true,force:true})});
function fixture(encrypted=false){
 const dir=mkdtempSync(join(tmpdir(),"seed-form-test-"));roots.push(dir);
 const readJson=vi.fn(()=>[]),writeJson=vi.fn();
 const ctx={paths:{dataDir:dir},config:{host:()=>({serverPort:18789})},events:{emit:vi.fn(),broadcast:vi.fn()},host:{isAuthPrincipalActive:()=>true,isShuttingDown:()=>false,credentials:{assertReady:()=>encrypted,readJson,writeJson},runMaintenanceWork:(f:()=>unknown)=>f(),onAuthPrincipalRevoked:()=>()=>{}},agents:{isExtensionDisabled:()=>false}} as unknown as ExtensionContext;
 const manager=new BrowserManager(ctx),login=new BrowserLogin(ctx,manager);
 const task:Task={id:"t",taskId:"t",agentId:"a",sessionId:"",profileId:"p",branchId:1,generation:"g",revision:1,state:"running",control:"agent",tabs:[],tabId:"tab",viewport:{width:100,height:100,epoch:1},rssMb:null,lastActivity:Date.now(),createdAt:Date.now(),profilePath:"unused",launchKey:"key"};
 const row:LoginRequest={id:"r",taskId:"t",sessionId:"",agentId:"a",branchId:1,nativeTaskId:1,generation:"g",tabId:"tab",epoch:1,origin:"https://fixture.example",challenge:"challenge",mode:"login",state:"pending",revision:1,expiresAt:Date.now()+60000};
 manager.store.mutate(d=>{d.settings.trust="trusted-host";d.tasks.push(task);d.requests.push(row)});
 const scope=vi.spyOn(manager,"scopeCurrent").mockResolvedValue(true);
 let fills=0;
 vi.spyOn(manager,"privateCall").mockImplementation(async(_id,op)=>{
  if(op==="validateForm")return {valid:true} as never;
  if(op==="fillLogin")fills++;
  return {outcome:"completed"} as never;
 });
 let principal:Principal={kind:"owner"},viewer=true;
 const app=new Hono();
 app.onError((e,c)=>c.json({ok:false},(e instanceof BrowserError?e.status:500) as never));
 mountBrowserSensitiveForms(app,ctx,manager,login,()=>{if(!viewer)throw new BrowserError("Denied",403);return {principal}},async c=>c.req.json());
 const post=(id:string,action:string,data:object={})=>app.request("/sensitive-forms/"+encodeURIComponent(id)+"/"+action,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(data)});
 return {login,manager,row,post,scope,writeJson,get fills(){return fills},setPrincipal(p:Principal){principal=p},setViewer(v:boolean){viewer=v}};
}
const values={mode:"once",username:"synthetic-user",password:"synthetic-only"};
describe("browser sensitive-form adapter",()=>{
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
  const fill=new Function("session","validateForm","clearRefs","rememberSecret",WORKER_SOURCE.slice(start,end)+"\nreturn fillLogin")(()=>({forms}),validate,vi.fn(),vi.fn());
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
