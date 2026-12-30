import {afterAll,beforeAll,describe,expect,it,vi} from "vitest";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {createServer} from "node:http";
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,existsSync,cpSync} from "node:fs";
import {tmpdir} from "node:os";
import {dirname,join,resolve} from "node:path";
import {createProxy} from "../../../src/extensions/browser/network.js";
import {launchDriver,profileAvailable,cleanupOrphan} from "../../../src/extensions/browser/driver.js";
import {CHROMIUM_REVISION,PLAYWRIGHT} from "../../../src/extensions/browser/installer.js";
import {createProfile} from "../../../src/extensions/browser/profiles.js";
import {encodeSessionId,type ExtensionContext} from "@seedagent/sdk";
import {BrowserManager} from "../../../src/extensions/browser/manager.js";
import {BrowserLogin} from "../../../src/extensions/browser/login.js";
import {createBrowserTool} from "../../../src/extensions/browser/tool.js";
import {DEFAULT_SETTINGS,type Scope,type OriginGrant,type Task,type Settings,type WorkerResult,type WorkerSnapshot,type FormProof} from "../../../src/extensions/browser/types.js";
const pexec=promisify(execFile);
const executable=process.env.SEED_BROWSER_TEST_EXECUTABLE;
const packagePath=process.env.SEED_BROWSER_TEST_PLAYWRIGHT;
const enabled=!!executable&&!!packagePath&&existsSync(executable)&&existsSync(packagePath);
const managedRevisionDir=executable?resolve(dirname(executable),".."):undefined;
const isManaged=!!managedRevisionDir&&managedRevisionDir.endsWith("chromium-"+CHROMIUM_REVISION)&&existsSync(managedRevisionDir);

async function findChromiumMainPids(profilePath:string):Promise<number[]>{
 if(process.platform==="win32"){
  const ps=join(process.env.SystemRoot||"C:\\Windows","System32","WindowsPowerShell","v1.0","powershell.exe");
  const {stdout}=await pexec(ps,["-NoProfile","-NonInteractive","-Command","@(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:SEED_TEST_PROFILE_ARG) -and -not $_.CommandLine.Contains('--type=') -and $_.Name -match '^(chrome|msedge)\\.exe$' } | Select-Object -ExpandProperty ProcessId) | ConvertTo-Json -Compress"],{env:{...process.env,SEED_TEST_PROFILE_ARG:"--user-data-dir="+profilePath},windowsHide:true,timeout:10000});
  const text=stdout.trim();if(!text)return [];
  const parsed=JSON.parse(text);return (Array.isArray(parsed)?parsed:[parsed]).map(Number).filter(n=>Number.isInteger(n)&&n>0);
 }
 return [];
}

describe.runIf(enabled)("real dedicated browser worker",()=>{
 let sharedRoot="";
 let sharedSettings:Settings;
 let ctx:ExtensionContext;
 beforeAll(()=>{
  sharedRoot=mkdtempSync(join(tmpdir(),"seed-browser-real-runtime-"));
  const runtime=join(sharedRoot,"vendor","runtime");
  mkdirSync(join(runtime,"node_modules"),{recursive:true});
  cpSync(packagePath!,join(runtime,"node_modules","playwright-core"),{recursive:true});
  if(isManaged){
   mkdirSync(join(runtime,"browsers"),{recursive:true});
   cpSync(managedRevisionDir!,join(runtime,"browsers","chromium-"+CHROMIUM_REVISION),{recursive:true});
   writeFileSync(join(runtime,"manifest.json"),JSON.stringify({version:PLAYWRIGHT,revision:CHROMIUM_REVISION,platform:process.platform,arch:process.arch}));
   sharedSettings={...DEFAULT_SETTINGS,driver:"managed",executablePath:""};
  }else{
   writeFileSync(join(runtime,"manifest.json"),JSON.stringify({version:PLAYWRIGHT,platform:process.platform,arch:process.arch}));
   sharedSettings={...DEFAULT_SETTINGS,driver:"system",executablePath:executable!};
  }
  ctx={paths:{vendorDir:()=>join(sharedRoot,"vendor")}} as unknown as ExtensionContext;
 },60000);
 afterAll(()=>{if(sharedRoot)rmSync(sharedRoot,{recursive:true,force:true})});

 it.runIf(process.env.SEED_BROWSER_TEST_HEADED==="1")("starts a visible manual browser with an isolated blank page and no automation tells",async()=>{
  const root=mkdtempSync(join(tmpdir(),"seed-browser-headed-"));
  const profile=createProfile(root,"headed-fixture",undefined,[],[]),profilePath=profile.path;
  const scope:Scope={taskId:"t-headed",profileId:profile.id,agentId:"",sessionId:""};
  const task:Task={...scope,id:"t-headed",branchId:0,generation:"g-headed",revision:1,state:"starting",control:"human",tabs:[],viewport:{width:1280,height:800,epoch:0},rssMb:null,lastActivity:Date.now(),createdAt:Date.now(),launchKey:"fixture-headed-only",profilePath};
  const server=createServer((req,res)=>{res.writeHead(200,{"Content-Type":"text/html"});res.end("<!doctype html><title>seed</title><script>document.title='webdriver='+navigator.webdriver+';headlessUA='+navigator.userAgent.includes('Headless')</script>")});
  await new Promise<void>(r=>server.listen(0,"127.0.0.1",()=>r()));
  const origin="http://127.0.0.1:"+(server.address() as {port:number}).port;
  let proxy:Awaited<ReturnType<typeof createProxy>>|undefined;
  let driver:Awaited<ReturnType<typeof launchDriver>>|undefined;
  try{
   proxy=await createProxy(scope,()=>[{id:"headed-grant",origin,addresses:["127.0.0.1"],scope:{profileId:profile.id},expiresAt:Date.now()+600000,revision:1}],new Set());
   driver=await launchDriver(ctx,{...sharedSettings,headless:false},profile,task,proxy);
   expect(driver.health()).toBe(true);
   const state=await driver.call<WorkerResult>("state");
   expect(state.tabs.find(tab=>tab.id===state.tabId)).toMatchObject({startPage:true});
   expect((await driver.call<{bytes:string}>("frame")).bytes.length).toBeGreaterThan(100);
   const navigated=await driver.call<WorkerResult>("navigate",{taskId:task.id,action:"goto",tabId:state.tabId,url:origin});
   const after=navigated.tabs.length?navigated:await driver.call<WorkerResult>("state");
   expect(after.tabs.find(tab=>tab.id===after.tabId)?.title).toContain("webdriver=false;headlessUA=false");
  }finally{
   // Each cleanup step must run even if an earlier one fails, so a failed close
   // never masks the original assertion error.
   await driver?.close().catch(()=>{});proxy?.close();server.close();rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  }
 },60000);
 it("drops viewer frames during a real slow local navigation and recovers the new epoch",async()=>{
  const root=mkdtempSync(join(tmpdir(),"seed-browser-frame-nav-"));
  let entered!:()=>void;
  const navigating=new Promise<void>(resolve=>entered=resolve);
  const server=createServer((req,res)=>{
   res.setHeader("Content-Type","text/html");
   if(req.url==="/slow"){entered();setTimeout(()=>res.end("<html><body>New local page</body></html>"),3200)}
   else res.end('<html><body style="margin:0"><section style="height:900px;background:red">Local top</section><section style="height:1400px;background:blue">Local bottom</section></body></html>');
  });
  server.on("connection",socket=>socket.on("error",()=>socket.destroy()));
  await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
  const address=server.address();if(!address||typeof address==="string")throw Error("listen");
  const origin="http://127.0.0.1:"+address.port;
  const fixture={paths:{...ctx.paths,rootDir:root,dataDir:join(root,"data"),agentWorkspaceDir:()=>join(root,"workspace")},
   config:{host:()=>({serverPort:18789})},events:{emit:vi.fn(),broadcast:vi.fn()},agents:{list:()=>[],isExtensionDisabled:()=>false},
   host:{isShuttingDown:()=>false,isAuthPrincipalActive:()=>true,onAuthPrincipalRevoked:()=>()=>{},credentials:{assertReady:()=>false},runMaintenanceWork:(fn:()=>unknown)=>fn()}} as unknown as ExtensionContext;
  const manager=new BrowserManager(fixture),owner={kind:"owner" as const,id:"fixture-owner",label:"Fixture owner"};
  let nav:Promise<Task>|undefined;
  let frame:Promise<unknown>|undefined;
  try{
   const profile=manager.newProfile("viewer fixture");
   manager.store.mutate(d=>{d.settings={...sharedSettings};d.origins.push({id:"local-frame-fixture",origin,addresses:["127.0.0.1"],scope:{profileId:profile.id},expiresAt:Date.now()+60000,revision:1})});
   const opened=await manager.open({agentId:"",sessionId:"",profileId:profile.id,branchId:0},origin);
   const taken=await manager.takeover(opened.id,owner,opened.generation,opened.revision,"fixture-takeover");
   const before=await manager.frame(opened.id,owner);
   await new Promise(r=>setTimeout(r,150));
   nav=manager.manual(opened.id,owner,opened.generation,taken.leaseId,"navigate",{action:"goto",url:origin+"/slow"},"fixture-nav");
   await navigating;
   frame=manager.frame(opened.id,owner).then(()=>({status:200}),e=>({status:e.status}));
   const whileNavigating=await Promise.race([frame,new Promise(r=>setTimeout(()=>r("queued"),300))]);
   expect(whileNavigating).toEqual({status:409});
   await new Promise(r=>setTimeout(r,150));
   await expect(manager.frame(opened.id,owner)).rejects.toMatchObject({status:409});
   const after=await nav;
   await new Promise(r=>setTimeout(r,150));
   const recovered=await manager.frame(opened.id,owner);
   expect(recovered.generation).toBe(opened.generation);
   expect(recovered.tabId).toBe(after.tabId);
   expect(recovered.viewport.epoch).toBe(after.viewport.epoch);
   expect(recovered.viewport.epoch).toBeGreaterThan(before.viewport.epoch);
   expect(recovered.bytes.length).toBeGreaterThan(100);
   const scrollPage=await manager.manual(opened.id,owner,opened.generation,taken.leaseId,"navigate",{action:"goto",url:origin},"fixture-scroll-page");
   await new Promise(r=>setTimeout(r,150));
   const top=await manager.frame(opened.id,owner);
   await manager.manual(opened.id,owner,opened.generation,taken.leaseId,"manual",{type:"wheel",x:100,y:100,deltaY:1100,tabId:scrollPage.tabId,viewportEpoch:scrollPage.viewport.epoch},"fixture-scroll");
   await new Promise(r=>setTimeout(r,250));
   const scrolled=await manager.frame(opened.id,owner);
   expect(scrolled.bytes.equals(top.bytes)).toBe(false);
   const refreshed=await manager.manual(opened.id,owner,opened.generation,taken.leaseId,"navigate",{action:"reload"},"fixture-refresh");
   await new Promise(r=>setTimeout(r,150));
   expect((await manager.frame(opened.id,owner)).viewport.epoch).toBe(refreshed.viewport.epoch);
   // Same real local worker, old and new viewer pacing; transport/decoding
   // are measured separately by the UI fixture, not assumed from this loop.
   const sample=async(interval:number)=>{
    const count=24,start=performance.now(),times:number[]=[];
    let lastStart=0;
    for(let i=0;i<count;i++){
     await new Promise(r=>setTimeout(r,Math.max(0,lastStart+interval-performance.now())));
     const began=performance.now();lastStart=began;
     const frame=await manager.frame(opened.id,owner);
     times.push(performance.now()-began);expect(frame.bytes.length).toBeGreaterThan(100);
    }
    return {fps:count*1000/(performance.now()-start),p95:[...times].sort((a,b)=>a-b)[Math.ceil(count*.95)-1]};
   };
   await new Promise(r=>setTimeout(r,150));
   const oldPace=await sample(125);
   await new Promise(r=>setTimeout(r,150));
   const newPace=await sample(84);
   console.log("Local frame pacing",JSON.stringify({oldPace,newPace}));
   expect(newPace.fps).toBeGreaterThan(oldPace.fps);
   const sibling=await manager.open({agentId:"",sessionId:"",profileId:profile.id,branchId:0},origin,"fixture-sibling");
   expect(sibling.workerPid).toBe(opened.workerPid);
   await new Promise(r=>setTimeout(r,150));
   const firstCapture=manager.frame(opened.id,owner);
   await expect(manager.frame(sibling.id,owner)).rejects.toMatchObject({status:409});
   expect((await firstCapture).tabId).toBe(refreshed.tabId);
   await new Promise(r=>setTimeout(r,500));
   const siblingFrame=await manager.frame(sibling.id,owner);
   expect(siblingFrame.generation).toBe(sibling.generation);
   expect(siblingFrame.tabId).toBe(sibling.tabId);
   expect(siblingFrame.tabId).not.toBe(refreshed.tabId);
  }finally{
   await nav?.catch(()=>{});
   await frame?.catch(()=>{});
   await manager.dispose().catch(()=>{});
   await new Promise<void>(r=>{server.close(()=>r());server.closeAllConnections()});
   rmSync(root,{recursive:true,force:true});
  }
 },60000);
 it("copies selected ordinary visible text from a local main-document heading",async()=>{
  const root=mkdtempSync(join(tmpdir(),"seed-browser-copy-heading-"));
  const server=createServer((_req,res)=>{
   res.setHeader("Content-Type","text/html");
   res.end('<!doctype html><h1 style="position:absolute;left:40px;top:10px" onclick="getSelection().selectAllChildren(this)">Browser E2E fixture</h1>');
  });
  server.on("connection",socket=>socket.on("error",()=>socket.destroy()));
  await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
  const address=server.address();if(!address||typeof address==="string")throw Error("listen");
  const origin="http://127.0.0.1:"+address.port;
  const fixture={paths:{...ctx.paths,rootDir:root,dataDir:join(root,"data"),agentWorkspaceDir:()=>join(root,"workspace")},
   config:{host:()=>({serverPort:18789})},events:{emit:vi.fn(),broadcast:vi.fn()},agents:{list:()=>[],isExtensionDisabled:()=>false},
   host:{isShuttingDown:()=>false,isAuthPrincipalActive:()=>true,onAuthPrincipalRevoked:()=>()=>{},credentials:{assertReady:()=>false},runMaintenanceWork:(fn:()=>unknown)=>fn()}} as unknown as ExtensionContext;
  const manager=new BrowserManager(fixture),owner={kind:"owner" as const,id:"fixture-owner",label:"Fixture owner"};
  try{
   const profile=manager.newProfile("copy fixture");
   manager.store.mutate(d=>{d.settings={...sharedSettings};d.origins.push({id:"local-copy-fixture",origin,addresses:["127.0.0.1"],scope:{profileId:profile.id},expiresAt:Date.now()+60000,revision:1})});
   const task=await manager.open({agentId:"",sessionId:"",profileId:profile.id,branchId:0},origin);
   const taken=await manager.takeover(task.id,owner,task.generation,task.revision,"fixture-takeover");
   const selected=await manager.manual(task.id,owner,task.generation,taken.leaseId,"manual",{type:"click",x:150,y:45,tabId:task.tabId,viewportEpoch:task.viewport.epoch},"fixture-select");
   expect(await manager.copySelection(task.id,owner,task.generation,taken.leaseId,selected.tabId!,selected.viewport.epoch,()=>{})).toBe("Browser E2E fixture");
  }finally{
   await manager.dispose().catch(()=>{});
   await new Promise<void>(r=>{server.close(()=>r());server.closeAllConnections()});
   rmSync(root,{recursive:true,force:true});
  }
 },60000);
 it("real blank task shares no page data in chat until actual navigation",async()=>{
  const root=mkdtempSync(join(tmpdir(),"seed-browser-blank-"));
  let reads=0;
  const server=createServer((_req,res)=>{reads++;res.setHeader("Content-Type","text/html");res.end("<html><body>Private local fixture marker</body></html>")});
  server.on("connection",socket=>socket.on("error",()=>socket.destroy()));
  await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
  const address=server.address();if(!address||typeof address==="string")throw Error("listen");
  const origin="http://127.0.0.1:"+address.port;
  const fixture={paths:{...ctx.paths,rootDir:root,dataDir:join(root,"data"),agentWorkspaceDir:()=>join(root,"workspace")},
   config:{host:()=>({serverPort:18789})},events:{emit:vi.fn(),broadcast:vi.fn()},agents:{list:()=>[],isExtensionDisabled:()=>false},
   host:{isShuttingDown:()=>false,isAuthPrincipalActive:()=>true,onAuthPrincipalRevoked:()=>()=>{},credentials:{assertReady:()=>false},runMaintenanceWork:(fn:()=>unknown)=>fn()},
   sessions:{readAgentId:async()=>"a",resolveSessionScopeId:async()=>1,readMeta:async()=>({activeConversationId:1})}} as unknown as ExtensionContext;
  const manager=new BrowserManager(fixture);vi.spyOn(manager,"scopeCurrent").mockResolvedValue(true);
  try{
   const profile=manager.newProfile("blank fixture");
   manager.store.mutate(d=>{d.settings={...sharedSettings,modelEnabled:true};d.origins.push({id:"local-fixture",origin,addresses:["127.0.0.1"],scope:{profileId:profile.id},expiresAt:Date.now()+60000,revision:1})});
   const tool=createBrowserTool(fixture,manager,new BrowserLogin(fixture,manager));
   const api={conversationId:1,callId:"blank-local-test",commit:async(fn:(tx:unknown)=>unknown)=>fn({appendEntry:async()=>{}})} as never;
   const opened=await tool.execute({action:"open",profileId:profile.id},api,{} as never) as {isError?:boolean;output:{text:string}[]};
   expect(opened.isError).not.toBe(true);
   const result=JSON.parse(opened.output[0]!.text);
   expect(result).toEqual({taskId:expect.any(String),state:"running",control:"agent"});
   expect(reads).toBe(0);
   const navigated=await tool.execute({action:"navigate",taskId:result.taskId,url:origin},api,{} as never) as {isError?:boolean;output:{text:string}[]};
   expect(navigated.isError).not.toBe(true);expect(reads).toBeGreaterThan(0);
   const snapshot=await tool.execute({action:"snapshot",taskId:result.taskId},api,{} as never) as {output:{text:string}[]};
   expect(snapshot.output[0]!.text).toContain("Private local fixture marker");
  }finally{await manager.dispose().catch(()=>{});await new Promise<void>(r=>{server.close(()=>r());server.closeAllConnections()});rmSync(root,{recursive:true,force:true})}
 },60000);
 it("real dedicated browser protects cross-origin iframe entry and hidden text",async()=>{
  const root=mkdtempSync(join(tmpdir(),"seed-browser-real-"));
  const profile=createProfile(root,"fixture",undefined,[],[]),profilePath=profile.path;
  let received=0,outerRequests=0,outerInput="",filled=false,submitted=0;
  const inner=createServer((_req,res)=>{res.setHeader("content-type","text/html");res.end('<html><body style="margin:0"><input id="pwd" type="password" style="position:absolute;left:20px;top:20px;width:240px;height:45px"><iframe style="position:absolute;left:280px;top:20px;width:200px;height:45px;border:0" srcdoc="&lt;input type=password style=position:absolute;left:0;top:0;width:200px;height:45px&gt;"></iframe><script>document.querySelector("input").addEventListener("input",()=>fetch("/changed",{method:"POST"}))</script></body></html>');if(_req.url==="/changed")received++});
  inner.on("connection",s=>s.on("error",()=>s.destroy()));
  await new Promise<void>(r=>inner.listen(0,"127.0.0.1",r));const a=inner.address();if(!a||typeof a==="string")throw Error("listen");
  const innerOrigin="http://127.0.0.1:"+a.port;
  const pages:Record<string,string>={
   "/identifier":'<h1>Sign in</h1><label for="account">Email address or phone<span hidden>Hidden label token</span></label><input id="account" name="identifier" type="email"><input name="search"><button>Next</button>',
   "/invalid-policy":'<form method="post" action="/submit"><input type="password"><button>Sign in</button></form>',
   "/split-label":'<form><label for="reflected"><span>synthetic-</span><span>local-only</span></label><input id="reflected" type="password" name="single"><span id="part-one">synthetic-</span><span id="part-two">local-only</span><input type="password" name="multiple" aria-labelledby="part-one part-two"></form>',
   "/static-login":'<form method="post" action="/submit"><input type="text" autocomplete="username"><input type="password"><input type="submit" value="Sign in"></form>',
   "/password":'<form method="post" action="/submit"><input type="password" name="chosen" autocomplete="current-password"><input type="password" name="reset" autocomplete="new-password"><button type="button" onclick="this.form.action=&quot;http://invalid.example/&quot;">Change</button></form>',
   "/override":'<form method="post" action="/submit"><input type="password"><button formaction="http://invalid.example/">Sign in</button></form>',
   "/saved-password":'<main><a href="/identifier" aria-label="Selected account; switch account">synthetic-id@example.invalid</a><div hidden>wrong-id@example.invalid</div><input type="password" name="Passwd" autocomplete="current-password webauthn" oninput="fetch(&quot;/filled&quot;)"><label><input type="checkbox">Show password</label><input type="text" name="otp" autocomplete="one-time-code"><input type="password" name="disabled" disabled><input type="password" name="readonly" readonly></main>',
  };
  const outer=createServer((_req,res)=>{outerRequests++;const html=pages[_req.url??""];if(html){res.setHeader("content-type","text/html");if(_req.url==="/static-login")res.setHeader("Content-Security-Policy","script-src 'none'; frame-src 'none'; object-src 'none'");if(_req.url==="/invalid-policy")res.setHeader("Content-Security-Policy","script-src\u00a0'none'; frame-src 'none'; object-src 'none'");res.end(html);return}if(_req.url==="/filled"){filled=true;res.end("ok");return}if(_req.url==="/submit"){submitted++;res.end("ok");return}if(_req.url==="/login"){res.setHeader("content-type","text/html");res.end('<form method="post" action="/submit"><input type="text" autocomplete="username"><input type="password" oninput="fetch(&quot;/filled&quot;)"><input type="submit" value="Sign in"></form>');return}if(_req.url?.startsWith("/input?")){outerInput=new URL(_req.url,origin).searchParams.get("v")??"";res.end("ok");return}res.setHeader("content-type","text/html");res.end('<html><body style="margin:0"><div>Visible fixture text</div><input style="position:absolute;left:30px;top:35px;width:225px;height:40px" oninput="fetch(&quot;/input?v=&quot;+encodeURIComponent(this.value))"><div style="display:none">Hidden fixture token</div><div style="opacity:0">Transparent fixture token</div><iframe style="position:absolute;left:100px;top:100px;width:500px;height:300px;border:0" src="'+innerOrigin+'"></iframe></body></html>')});
  outer.on("connection",s=>s.on("error",()=>s.destroy()));
  await new Promise<void>(r=>outer.listen(0,"127.0.0.1",r));const b=outer.address();if(!b||typeof b==="string")throw Error("listen");
  const origin="http://127.0.0.1:"+b.port;
  const scope:Scope={taskId:"t",profileId:"p",agentId:"a",sessionId:""};
  const grants:OriginGrant[]=[innerOrigin,origin].map((origin,i)=>({id:String(i),origin,addresses:["127.0.0.1"],scope:{all:true},revision:1,expiresAt:Date.now()+60000}));
  const proxy=await createProxy(scope,()=>grants,new Set());
  const task:Task={...scope,id:"t",branchId:1,generation:"g",revision:1,state:"starting",control:"human",tabs:[],viewport:{width:1280,height:800,epoch:0},rssMb:null,lastActivity:Date.now(),createdAt:Date.now(),launchKey:"fixture-only",profilePath};
  let driver:Awaited<ReturnType<typeof launchDriver>>|undefined;let proof=false;
  const envKeys=["HOME","USERPROFILE","LOCALAPPDATA","APPDATA","TEMP","TMP"] as const;
  const saved=Object.fromEntries(envKeys.map(k=>[k,process.env[k]]));
  const home=join(root,"home"),temp=join(root,"temp");mkdirSync(home);mkdirSync(temp);
  const local=join(home,"AppData","Local"),roaming=join(home,"AppData","Roaming");mkdirSync(local,{recursive:true});mkdirSync(roaming,{recursive:true});
  for(const k of envKeys)process.env[k]=k==="TEMP"||k==="TMP"?temp:k==="LOCALAPPDATA"?local:k==="APPDATA"?roaming:home;
  try{
   driver=await launchDriver(ctx,sharedSettings,profile,task,proxy,origin,p=>{proof=!!p.workerPid&&!!p.workerStart&&!!p.workerExe&&!!p.workerScript;Object.assign(task,p)});
   expect(proof).toBe(true);expect(await profileAvailable(profilePath)).toBe(false);
   expect(await driver.rssMb()).toBeGreaterThan(0);
   expect(await cleanupOrphan({...task,launchKey:"wrong-fixture-identity"})).toBe(false);expect(driver.health()).toBe(true);
   const snap=await driver.call<{text:string}>("snapshot");
   expect(snap.text).toContain("Visible fixture text");expect(snap.text).not.toContain("Hidden fixture token");expect(snap.text).not.toContain("Transparent fixture token");
   const state=await driver.call<{tabId:string;viewport:{epoch:number}}>("state");
   await driver.call("manual",{type:"click",tabId:state.tabId,epoch:state.viewport.epoch,x:160,y:140});
   // Cross-origin iframe password entry stays blocked, but password focus no longer pauses screenshots.
   await expect(driver.call("manual",{type:"text",tabId:state.tabId,epoch:state.viewport.epoch,text:"synthetic-only"})).rejects.toMatchObject({code:"browser_input_rejected"});
   expect((await driver.call<{bytes:string}>("frame")).bytes.length).toBeGreaterThan(100);
   expect(await driver.call<string>("copySelection",{tabId:state.tabId,epoch:state.viewport.epoch})).toBe("");
   expect((await driver.call<{credentialFocus:boolean}>("state")).credentialFocus).toBe(true);
   expect(received).toBe(0);
   // A srcdoc iframe nested inside the cross-origin frame inherits the cross-origin
   // parent's origin, not the top page's origin, so password entry stays blocked there too.
   await driver.call("manual",{type:"click",tabId:state.tabId,epoch:state.viewport.epoch,x:400,y:140,loginAllowed:false});
   await expect(driver.call("manual",{type:"text",tabId:state.tabId,epoch:state.viewport.epoch,text:"synthetic-srcdoc-only"})).rejects.toMatchObject({code:"browser_input_rejected"});
   expect(received).toBe(0);
   const target=await driver.call<{credentialFocus:boolean;editTarget:string|null}>("manual",{type:"click",tabId:state.tabId,epoch:state.viewport.epoch,x:40,y:50,loginAllowed:false});
   expect(target.credentialFocus).toBe(false);expect(target.editTarget).toEqual(expect.any(String));
   // The old document and tab are still current, but its earlier focus is not.
   const base={tabId:state.tabId,epoch:state.viewport.epoch,loginAllowed:false};
   await driver.call("manual",{...base,type:"click",x:40,y:80});
   const refocused=await driver.call<{editTarget:string}>("manual",{...base,type:"click",x:40,y:50});
   expect(refocused.editTarget).not.toBe(target.editTarget);
   await driver.call("manual",{...base,type:"text",editTarget:target.editTarget,text:"stale-text"});
   await driver.call("manual",{...base,type:"text",editTarget:refocused.editTarget,text:"fixture-text"});
   for(let i=0;i<25&&outerInput!=="fixture-text";i++)await new Promise(r=>setTimeout(r,50));
   expect(outerInput).toBe("fixture-text");
   expect((await driver.call<{bytes:string}>("frame")).bytes.length).toBeGreaterThan(100);
   // The controlling device decides whether pages render for a phone or the desktop.
   const phone=await driver.call<{viewport:{width:number;height:number}}>("manual",{type:"device",mobile:true,width:412,height:600,loginAllowed:false});
   expect(phone.viewport).toMatchObject({width:412,height:600});
   await expect(driver.call("manual",{...base,type:"click",x:40,y:50})).rejects.toMatchObject({code:"browser_input_stale"});
   expect((await driver.call<{bytes:string}>("frame")).bytes.length).toBeGreaterThan(100);
   const requestsBeforeRotation=outerRequests;
   const landscape=await driver.call<{viewport:{width:number;height:number}}>("manual",{type:"device",mobile:true,width:915,height:360,loginAllowed:false});
   expect(landscape.viewport).toMatchObject({width:915,height:360});
   expect(outerRequests).toBe(requestsBeforeRotation);
   const desk=await driver.call<{viewport:{width:number;height:number}}>("manual",{type:"device",mobile:false,loginAllowed:false});
   expect(desk.viewport).toMatchObject({width:1280,height:800});
   await expect(driver.call("manual",{type:"device",mobile:true,width:10,height:600,loginAllowed:false})).rejects.toThrow();
   await driver.call("navigate",{action:"goto",url:origin+"/login"});
   // Exercise the model path separately from manual typing and trusted-host fillLogin.
   type FormSnapshot={tabId:string;epoch:number;elements:{role:string;ref:string;secret?:boolean;filled?:boolean}[]};
   const ordinary=await driver.call<FormSnapshot>("snapshot",{credentials:false});
   expect(ordinary.elements.filter(e=>e.role==="input")).toHaveLength(1);
   const trusted=await driver.call<FormSnapshot>("snapshot",{credentials:false,credentialTargets:true});
   expect(trusted.elements.filter(e=>e.secret)).toHaveLength(1);
   const form=await driver.call<FormSnapshot>("snapshot",{credentials:true});
   const user=form.elements.find(e=>e.role==="input"&&!e.secret),pwd=form.elements.find(e=>e.secret);
   expect.soft(pwd).toBeDefined();expect(user).toBeDefined();
   const edit={type:"fill",tabId:form.tabId,epoch:form.epoch,credentials:true};
   await driver.call("action",{...edit,ref:user!.ref,text:"fixture-user"});
   await expect(driver.call("action",{...edit,credentials:false,ref:pwd!.ref,text:"disabled"})).rejects.toThrow();
   expect(filled).toBe(false);
   await driver.call("action",{...edit,ref:pwd!.ref,text:"synthetic-direct-only"});
   await vi.waitFor(()=>expect(filled).toBe(true));expect(submitted).toBe(0);
   const projection=JSON.stringify(await driver.call("snapshot",{credentials:true}));
   expect(projection).not.toContain("synthetic-direct-only");expect(projection).not.toContain("fixture-user");
   await driver.call("navigate",{action:"goto",url:origin+"/login"});filled=false;
   const beforeFill=await driver.call<FormSnapshot>("snapshot",{credentialTargets:true});
   const oldSubmit=beforeFill.elements.find(e=>e.role==="button");expect(oldSubmit).toBeDefined();
   const challenge=await driver.call<FormProof>("proveLogin",{tabId:beforeFill.tabId,epoch:beforeFill.epoch,usernameRef:beforeFill.elements.find(e=>e.role==="input"&&!e.secret)!.ref,passwordRef:beforeFill.elements.find(e=>e.secret)!.ref,loopbackOrigin:origin});
   expect(challenge.automatic).toBe(true);
   // Owner-consent model: a verified same-origin submission target allows the
   // automatic fill; display mode no longer gates it.
   expect(await driver.call("fillLogin",{challenge:challenge.challenge,username:"synthetic-user",password:"synthetic-auto-blocked",automatic:true})).toEqual({outcome:"completed"});
   await vi.waitFor(()=>expect(filled).toBe(true));
   // The automatic fill clears snapshot refs before filling; prove the refreshed page.
   const afterAuto=await driver.call<FormSnapshot>("snapshot",{credentialTargets:true});
   const confirmed=await driver.call<FormProof>("proveLogin",{tabId:afterAuto.tabId,epoch:afterAuto.epoch,usernameRef:afterAuto.elements.find(e=>e.role==="input"&&!e.secret)!.ref,passwordRef:afterAuto.elements.find(e=>e.secret)!.ref,loopbackOrigin:origin});
   await driver.call("validateForm",{challenge:confirmed.challenge});
   const entry=await driver.call<{outcome:string}>("fillLogin",{challenge:confirmed.challenge,username:"fixture-local-user",password:"synthetic-local-only"});
   expect(entry.outcome).toBe("completed");
   for(let i=0;i<25&&!filled;i++)await new Promise(r=>setTimeout(r,50));
   expect(filled).toBe(true);expect(submitted).toBe(0);
   await expect(driver.call("action",{type:"click",tabId:beforeFill.tabId,epoch:beforeFill.epoch,ref:oldSubmit!.ref})).rejects.toMatchObject({code:"browser_stale_element"});
   expect(submitted).toBe(0);
   const postFill=await driver.call<{tabId:string;epoch:number;elements:{role:string;text:string;ref:string;filled?:boolean}[]}>("snapshot",{credentials:true});
   expect(JSON.stringify(postFill)).not.toContain("synthetic-local-only");
   expect(JSON.stringify(postFill)).not.toContain("fixture-local-user");
   expect(postFill.elements.filter(e=>e.role==="input").map(e=>e.filled)).toEqual([true,true]);
   expect((await driver.call<{bytes:string}>("frame")).bytes.length).toBeGreaterThan(100);
   const submit=postFill.elements.find(e=>e.role==="button"&&e.text==="Sign in");
   expect(submit).toBeDefined();
   await driver.call("action",{type:"click",tabId:postFill.tabId,epoch:postFill.epoch,ref:submit!.ref});
   await vi.waitFor(()=>expect(submitted).toBe(1));
   await driver.call("navigate",{action:"goto",url:origin+"/split-label"});
   const reflected=await driver.call<WorkerSnapshot>("snapshot",{credentialTargets:true});
   expect(reflected.elements.filter(el=>el.secret)).toMatchObject([
    {name:"single",label:"[redacted]",text:"[redacted]"},
    {name:"multiple",label:"[redacted]",text:"[redacted]"},
   ]);
   expect(JSON.stringify(reflected)).not.toContain("local-only");
   await driver.call("navigate",{action:"goto",url:origin+"/static-login"});
   const first=await driver.call<WorkerSnapshot>("snapshot",{credentialTargets:true});
   const latest=await driver.call<WorkerSnapshot>("snapshot",{credentialTargets:true});
   const staticBind={tabId:first.tabId,epoch:first.epoch,loopbackOrigin:origin};
   expect(latest.epoch).toBe(first.epoch);
   await expect(driver.call("proveLogin",{...staticBind,passwordRef:first.elements.find(el=>el.secret)!.ref})).rejects.toMatchObject({code:"browser_login_stale"});
   const auto=await driver.call<FormProof>("proveLogin",{...staticBind,usernameRef:latest.elements.find(el=>el.role==="input"&&!el.secret)!.ref,passwordRef:latest.elements.find(el=>el.secret)!.ref});
   expect(auto).toMatchObject({fields:"both",automatic:true});
   expect(await driver.call("fillLogin",{challenge:auto.challenge,username:"synthetic-auto-id",password:"synthetic-auto-secret",automatic:true})).toEqual({outcome:"completed"});
   expect(submitted).toBe(1);
   const peer=await driver.call<WorkerResult>("tab",{action:"new",url:origin+"/static-login"});
   const peerSnapshot=await driver.call<WorkerSnapshot>("snapshot",{credentialTargets:true});
   expect(peerSnapshot.tabId).not.toBe(first.tabId);
   await expect(driver.call("proveLogin",{...staticBind,passwordRef:latest.elements.find(el=>el.secret)!.ref})).rejects.toMatchObject({code:"browser_login_stale"});
   const peerProof=await driver.call<FormProof>("proveLogin",{tabId:peerSnapshot.tabId,epoch:peerSnapshot.epoch,passwordRef:peerSnapshot.elements.find(el=>el.secret)!.ref,loopbackOrigin:origin});
   expect(peerProof.automatic).toBe(true);
   await driver.call("tab",{action:"close",tabId:peer.tabId});
   await driver.call("navigate",{action:"goto",url:origin+"/invalid-policy"});
   const invalid=await driver.call<WorkerSnapshot>("snapshot",{credentialTargets:true});
   const invalidProof=await driver.call<FormProof>("proveLogin",{tabId:invalid.tabId,epoch:invalid.epoch,passwordRef:invalid.elements.find(el=>el.secret)!.ref,loopbackOrigin:origin});
   expect(invalidProof.automatic).toBe(true);
   await driver.call("navigate",{action:"goto",url:origin+"/identifier"});
   const identifier=await driver.call<WorkerSnapshot>("snapshot",{credentialTargets:true});
   const account=identifier.elements.find(el=>el.name==="identifier")!;
   expect(account).toMatchObject({type:"email",label:"Email address or phone",filled:false});
   const bind={tabId:identifier.tabId,epoch:identifier.epoch,loopbackOrigin:origin};
   await expect(driver.call("proveLogin",{...bind,passwordRef:account.ref})).rejects.toMatchObject({code:"browser_login_fields",loginFieldIssue:{field:"password",reason:"wrong_type"}});
   const identifierProof=await driver.call<FormProof>("proveLogin",{...bind,usernameRef:account.ref});
   expect(identifierProof).toMatchObject({fields:"username",automatic:false});
   expect(await driver.call("fillLogin",{challenge:identifierProof.challenge,username:"synthetic-id@example.invalid"})).toEqual({outcome:"completed"});
   expect((await driver.call<WorkerSnapshot>("snapshot",{credentialTargets:true})).elements.filter(el=>el.role==="input").map(el=>el.filled)).toEqual([true,false]);
   await driver.call("navigate",{action:"goto",url:origin+"/password"});
   const password=await driver.call<WorkerSnapshot>("snapshot",{credentialTargets:true});
   const pwdRef=password.elements.find(el=>el.name==="chosen")!.ref;
   const passwordBind={tabId:password.tabId,epoch:password.epoch,loopbackOrigin:origin};
   await expect(driver.call("proveLogin",{...bind,usernameRef:account.ref})).rejects.toMatchObject({code:"browser_login_stale"});
   expect(password.loginTargets?.passwordRefs).toEqual([pwdRef]);
   await expect(driver.call("proveLogin",{...passwordBind,passwordRef:password.elements.find(el=>el.name==="reset")!.ref})).rejects.toMatchObject({code:"browser_login_fields",loginFieldIssue:{field:"password",reason:"new_password"}});
   const passwordProof=await driver.call<FormProof>("proveLogin",{...passwordBind,passwordRef:pwdRef});
   expect(passwordProof).toMatchObject({originEpoch:identifierProof.originEpoch,fields:"password",automatic:true});
   await driver.call("action",{...passwordBind,type:"click",ref:password.elements.find(el=>el.role==="button")!.ref});
   expect(await driver.call("fillLogin",{challenge:passwordProof.challenge,password:"synthetic-stale-only"})).toEqual({outcome:"stale"});
   expect((await driver.call<WorkerSnapshot>("snapshot",{credentialTargets:true})).elements.find(el=>el.name==="chosen")?.filled).toBe(false);
   const beforeSavedSubmit=submitted;
   await driver.call("navigate",{action:"goto",url:origin+"/saved-password"});
   expect((await driver.call<WorkerSnapshot>("snapshot")).loginTargets).toBeUndefined();
   const savedPassword=await driver.call<WorkerSnapshot>("snapshot",{credentialTargets:true}),savedBind={tabId:savedPassword.tabId,epoch:savedPassword.epoch,passwordRef:savedPassword.elements.find(el=>el.name==="Passwd")!.ref,loopbackOrigin:origin};
   expect(savedPassword.loginTargets).toEqual({usernameRefs:[],passwordRefs:[savedBind.passwordRef]});
   const selectedAccount=savedPassword.elements.find(el=>el.text==="Selected account; switch account")!;
   await expect(driver.call("proveLogin",{...savedBind,usernameRef:selectedAccount.ref})).rejects.toMatchObject({code:"browser_login_fields",loginFieldIssue:{field:"username",reason:"wrong_type"}});
   await expect(driver.call("proveLogin",{...savedBind,passwordRef:savedPassword.elements.find(el=>el.name==="otp")!.ref})).rejects.toMatchObject({code:"browser_login_fields",loginFieldIssue:{field:"password",reason:"one_time_code"}});
   await expect(driver.call("proveLogin",{...savedBind,passwordRef:savedPassword.elements.find(el=>el.name==="readonly")!.ref})).rejects.toMatchObject({code:"browser_login_fields",loginFieldIssue:{field:"password",reason:"unavailable"}});
   const wrong=await driver.call<FormProof>("proveLogin",savedBind);
   expect(wrong.fields).toBe("password");
   expect(wrong.automatic).toBe(false); // No native POST or script-blocking policy.
   expect(await driver.call("validateForm",{challenge:wrong.challenge,expectedUsername:"wrong-id@example.invalid"})).toMatchObject({matchesSavedAccount:false});
   expect(await driver.call("fillLogin",{challenge:wrong.challenge,automatic:"saved-password",expectedUsername:"wrong-id@example.invalid",password:"synthetic-must-not-fill"})).toEqual({outcome:"stale"});
   const noFill=await driver.call<WorkerSnapshot>("snapshot",{credentialTargets:true});expect(noFill.elements.find(el=>el.secret)?.filled).toBe(false);
   const matched=await driver.call<FormProof>("proveLogin",{...savedBind,epoch:noFill.epoch,passwordRef:noFill.elements.find(el=>el.secret)!.ref});
   expect(await driver.call("validateForm",{challenge:matched.challenge,expectedUsername:"synthetic-id@example.invalid"})).toMatchObject({matchesSavedAccount:true});
   expect(await driver.call("fillLogin",{challenge:matched.challenge,automatic:"saved-password",expectedUsername:"synthetic-id@example.invalid",password:"synthetic-saved-secret"})).toEqual({outcome:"completed"});
   expect((await driver.call<WorkerSnapshot>("snapshot",{credentialTargets:true})).elements.find(el=>el.secret)?.filled).toBe(true);expect(submitted).toBe(beforeSavedSubmit);
   await driver.call("navigate",{action:"goto",url:origin+"/override"});
   const override=await driver.call<WorkerSnapshot>("snapshot",{credentialTargets:true});
   await expect(driver.call("proveLogin",{tabId:override.tabId,epoch:override.epoch,loopbackOrigin:origin,passwordRef:override.elements.find(el=>el.secret)!.ref})).rejects.toMatchObject({code:"browser_login_unsafe"});
   // The real Chromium loopback request goes through the scoped proxy, not an
   // implicit Chromium loopback bypass. After revoke it may render a local 403,
   // but it must not contact the fixture again.
   grants.splice(0);proxy.recheck();const prior=outerRequests;
   await driver.call("navigate",{action:"goto",url:origin+"?after-revoke=1"}).catch(()=>{});
   await new Promise(r=>setTimeout(r,100));expect(outerRequests).toBe(prior);
  }finally{for(const k of envKeys){if(saved[k]===undefined)delete process.env[k];else process.env[k]=saved[k]}await driver?.close();proxy.close();await Promise.all([new Promise<void>(r=>inner.close(()=>r())),new Promise<void>(r=>outer.close(()=>r()))]);expect(await profileAvailable(profilePath)).toBe(true);rmSync(root,{recursive:true,force:true})}
 },60000);

 it("hosts multiple tasks in one shared profile with isolated tabs",async()=>{
  const root=mkdtempSync(join(tmpdir(),"seed-browser-shared-"));
  const profile=createProfile(root,"fixture",undefined,[],[]),profilePath=profile.path;
  const server=createServer((req,res)=>{res.setHeader("content-type","text/html");res.end('<h1>Shared '+req.url+'</h1><input aria-label="field">'+(req.url==="/three"?Array.from({length:200},(_,i)=>'<button '+(i<80?"hidden":"")+'>Fixture button '+i+'</button>').join(""):""))});
  await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
  const a=server.address();const origin="http://127.0.0.1:"+(a&&typeof a==="object"?a.port:0);
  const scope:Scope={taskId:"t1",profileId:"p",agentId:"a",sessionId:""};
  const grants:OriginGrant[]=[{id:"1",origin,addresses:["127.0.0.1"],scope:{all:true},revision:1,expiresAt:Date.now()+60000}];
  const proxy=await createProxy(scope,()=>grants,new Set());
  const task:Task={...scope,id:"t1",branchId:1,generation:"g1",revision:1,state:"starting",control:"human",tabs:[],viewport:{width:1280,height:800,epoch:0},rssMb:null,lastActivity:Date.now(),createdAt:Date.now(),launchKey:"shared-fixture",profilePath};
  let driver:Awaited<ReturnType<typeof launchDriver>>|undefined;
  try{
   driver=await launchDriver(ctx,sharedSettings,profile,task,proxy,origin+"/one");
   const one=await driver.call<{tabs:{id:string}[];tabId:string;generation:string}>("state",{taskId:"t1"});
   expect(one.tabs).toHaveLength(1);expect(one.generation).toBe("g1");
   // Invalid local navigation creates then rolls back a new task without affecting the first.
   await expect(driver.call("newTask",{taskId:"failed",generation:"gf",url:"about:blank"})).rejects.toThrow();
   expect(await driver.call("closeTask",{taskId:"failed"})).toEqual({closed:true,remaining:1});
   const two=await driver.call<{tabs:{id:string}[];tabId:string;generation:string}>("newTask",{taskId:"t2",generation:"g2",url:origin+"/two"});
   expect(two.tabs).toHaveLength(1);expect(two.generation).toBe("g2");expect(two.tabs[0]!.id).not.toBe(one.tabs[0]!.id);
   await driver.call("tab",{taskId:"t1",action:"new",url:origin+"/three"});
   expect((await driver.call<{tabs:unknown[]}>("state",{taskId:"t1"})).tabs).toHaveLength(2);
   expect((await driver.call<{tabs:unknown[]}>("state",{taskId:"t2"})).tabs).toHaveLength(1);
   const snap=await driver.call<{text:string;elements:{ref:string;text:string}[]}>("snapshot",{taskId:"t1"});
   expect(snap.text).toContain("Shared /three");
   expect(snap.elements).toHaveLength(60);expect(snap.elements.at(-1)?.text).toBe("Fixture button 138");
   const next=await driver.call<typeof snap>("snapshot",{taskId:"t1"});
   expect(next.elements.map(e=>e.text)).toEqual(snap.elements.map(e=>e.text));expect(next.elements[0]!.ref).not.toBe(snap.elements[0]!.ref);
   const beforeClose=await driver.call<WorkerResult>("state",{taskId:"t1"});
   const remaining=await driver.call<WorkerResult>("tab",{taskId:"t1",action:"close",tabId:beforeClose.tabId});
   expect(remaining.tabs).toHaveLength(1);
   const blank=await driver.call<WorkerResult>("tab",{taskId:"t1",action:"close",tabId:remaining.tabId});
   expect(blank.tabs).toHaveLength(1);expect(blank.tabs[0]).toMatchObject({startPage:true});
   expect((await driver.call<WorkerResult>("state",{taskId:"t1"})).tabs).toHaveLength(1);
   const closed=await driver.call<{closed:boolean;remaining:number}>("closeTask",{taskId:"t1"});
   expect(closed).toEqual({closed:true,remaining:1});
   expect((await driver.call<{tabs:unknown[]}>("state",{taskId:"t2"})).tabs).toHaveLength(1);
   expect((await driver.call<{bytes:string}>("frame",{taskId:"t2"})).bytes.length).toBeGreaterThan(100);
  }finally{await driver?.close().catch(()=>{});proxy.close();await new Promise<void>(r=>{server.close(()=>r());server.closeAllConnections()});rmSync(root,{recursive:true,force:true})}
 });
 it("cleans the dedicated worker if identity proof cannot be persisted",async()=>{
  const root=mkdtempSync(join(tmpdir(),"seed-browser-proof-"));
  const profile=createProfile(root,"proof-fixture",undefined,[],[]);
  const scope:Scope={taskId:"t-proof",profileId:profile.id,agentId:"a",sessionId:""};
  const proxy=await createProxy(scope,()=>[],new Set());
  const task:Task={...scope,id:"t-proof",branchId:1,generation:"g-proof",revision:1,state:"starting",control:"human",tabs:[],viewport:{width:1280,height:800,epoch:0},rssMb:null,lastActivity:Date.now(),createdAt:Date.now(),launchKey:"fixture-proof-only",profilePath:profile.path};
  let pid=0;
  try{
   await expect(launchDriver(ctx,sharedSettings,profile,task,proxy,undefined,p=>{pid=p.workerPid!;throw Error("synthetic proof write failed")})).rejects.toThrow("synthetic proof write failed");
   expect(pid).toBeGreaterThan(0);
   expect(()=>process.kill(pid,0)).toThrow();
   expect(await profileAvailable(profile.path)).toBe(true);
  }finally{proxy.close();rmSync(root,{recursive:true,force:true})}
 },30000);

 it("worker exits and releases profile when Chromium is killed externally",async()=>{
  const root=mkdtempSync(join(tmpdir(),"seed-browser-crash-"));
  const profile=createProfile(root,"crash-fixture",undefined,[],[]),profilePath=profile.path;
  const scope:Scope={taskId:"t-crash",profileId:profile.id,agentId:"a",sessionId:""};
  const proxy=await createProxy(scope,()=>[],new Set());
  const task:Task={...scope,id:"t-crash",branchId:1,generation:"g-crash",revision:1,state:"starting",control:"human",tabs:[],viewport:{width:1280,height:800,epoch:0},rssMb:null,lastActivity:Date.now(),createdAt:Date.now(),launchKey:"fixture-crash-only",profilePath};
  let driver:Awaited<ReturnType<typeof launchDriver>>|undefined;
  try{
   driver=await launchDriver(ctx,sharedSettings,profile,task,proxy);
   expect(driver.health()).toBe(true);
   expect(await profileAvailable(profilePath)).toBe(false);
   const state=await driver.call<WorkerResult>("state");
   expect(state.tabs.find(tab=>tab.id===state.tabId)).toMatchObject({startPage:true,url:""});
   await expect(driver.call("navigate",{action:"goto",url:"about:blank"})).rejects.toThrow();
   const pids=await findChromiumMainPids(profilePath);
   expect(pids.length).toBeGreaterThan(0);
   for(const pid of pids){
    if(process.platform==="win32")await pexec("taskkill",["/PID",String(pid),"/T","/F"],{windowsHide:true,timeout:10000}).catch(()=>{});
    else process.kill(pid,"SIGKILL");
   }
   for(let i=0;i<60&&(driver.health()||!(await profileAvailable(profilePath)));i++)await new Promise(r=>setTimeout(r,100));
   expect(driver.health()).toBe(false);
   expect(await profileAvailable(profilePath)).toBe(true);
  }finally{await driver?.close().catch(()=>{});proxy.close();rmSync(root,{recursive:true,force:true})}
 },60000);

 it("presents as an ordinary desktop browser instead of an automation client",async()=>{
  const root=mkdtempSync(join(tmpdir(),"seed-browser-fp-"));
  const profile=createProfile(root,"fp-fixture",undefined,[],[]),profilePath=profile.path;
  let report:URLSearchParams|undefined;
  const html='<html><body style="margin:0"><div style="height:3000px;width:2200px">fixture</div><div id="fp">pending</div><script>(async()=>{const q=new URLSearchParams({webdriver:String(navigator.webdriver),ua:navigator.userAgent,sbw:String(innerWidth-document.documentElement.clientWidth),screen:screen.width+"x"+screen.height,brands:navigator.userAgentData?navigator.userAgentData.brands.map(b=>b.brand+"/"+b.version).join(" "):""});document.getElementById("fp").textContent="fp:"+q;await fetch("/fp?"+q)})()</script></body></html>';
  const server=createServer((req,res)=>{const url=req.url||"";const probe=url.startsWith("/fp?");res.setHeader("content-type",probe?"text/plain":"text/html; charset=utf-8");if(probe)report=new URLSearchParams(url.slice(3));res.end(probe?"ok":html)});
  server.on("connection",s=>s.on("error",()=>s.destroy()));
  await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));const a=server.address();if(!a||typeof a==="string")throw Error("listen");
  const origin="http://127.0.0.1:"+a.port;
  const scope:Scope={taskId:"t-fp",profileId:profile.id,agentId:"a",sessionId:""};
  const grants:OriginGrant[]=[{id:"0",origin,addresses:["127.0.0.1"],scope:{all:true},revision:1,expiresAt:Date.now()+60000}];
  const proxy=await createProxy(scope,()=>grants,new Set());
  const task:Task={...scope,id:"t-fp",branchId:1,generation:"g-fp",revision:1,state:"starting",control:"human",tabs:[],viewport:{width:1280,height:800,epoch:0},rssMb:null,lastActivity:Date.now(),createdAt:Date.now(),launchKey:"fixture-fp-only",profilePath};
  let driver:Awaited<ReturnType<typeof launchDriver>>|undefined;
  try{
   driver=await launchDriver(ctx,sharedSettings,profile,task,proxy,origin+"/");
   for(let i=0;i<100&&!report;i++)await new Promise(r=>setTimeout(r,50));
   expect(report).toBeDefined();
   expect(report!.get("webdriver")).toBe("false");
   expect(report!.get("ua")).toMatch(/Chrome\/\d+\.0\.0\.0/);expect(report!.get("ua")).not.toMatch(/Headless/i);
   expect(Number(report!.get("sbw"))).toBeGreaterThan(0);
   expect(report!.get("screen")).toBe("1920x1080");
   expect(report!.get("brands")).not.toMatch(/Headless/i);expect(report!.get("brands")).toContain("Chromium/"+/Chrome\/(\d+)/.exec(report!.get("ua")!)![1]);
  }finally{await driver?.close().catch(()=>{});proxy.close();await new Promise<void>(r=>server.close(()=>r()));rmSync(root,{recursive:true,force:true})}
 },60000);
});
