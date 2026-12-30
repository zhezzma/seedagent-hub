import { readFileSync } from "node:fs";
import ts from "typescript";
import { expect, it, vi } from "vitest";
import { computed, ref } from "vue";
import type { ProfileList, Status } from "../../../src/extensions/browser/ui-src/api.js";

const ui=(name:string)=>readFileSync(new URL("../../../src/extensions/browser/ui-src/"+name,import.meta.url),"utf8");
function section(s:string,start:string,end:string){const a=s.indexOf(start),b=s.indexOf(end,a);if(a<0||b<0)throw Error("Missing source section");return s.slice(a,b);}
function compile(source:string,deps:Record<string,unknown>,result:string){
 const js=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
 return new Function(...Object.keys(deps),js+"\nreturn "+result)(...Object.values(deps));
}
function deferred<T>(){let resolve!:(v:T)=>void,reject!:(err:unknown)=>void;const promise=new Promise<T>((a,b)=>{resolve=a;reject=b});return {promise,resolve,reject};}

it("settings follow another device's untouched fields and send only actual edited fields",async()=>{
 const s=ui("BrowserSettings.vue"),draft={value:{maxTasks:3,maxTabs:8,trust:"manual-only"}},dirty={value:new Set(["maxTasks"])},status={value:{settings:{maxTasks:2,maxTabs:4,trust:"manual-only"}}};
 const put=vi.fn(async(_ctx,_path,patch)=>({settings:{...status.value.settings,...patch}}));
 const f=compile(section(s,"function applySettings(","async function refresh(")+section(s,"async function saveSettings(","function editAccount("),
 {draft,dirty,status,ctx:{ui:{confirm:vi.fn()}},put,mutate:async(fn:()=>Promise<void>)=>fn()},"({applySettings,saveSettings})");
 f.applySettings(status.value.settings);
 expect(draft.value).toEqual({maxTasks:3,maxTabs:4,trust:"manual-only",headless:"auto"});
 await f.saveSettings();
 expect(put).toHaveBeenCalledWith(expect.anything(),"/settings",{maxTasks:3});
 expect(dirty.value.size).toBe(0);
 dirty.value.add("maxTabs");await f.saveSettings();expect(put).toHaveBeenCalledOnce();expect(dirty.value.size).toBe(0);
});

function profileSettings(){
 const status={vendor:{installed:true,installing:false},capabilities:{owner:true,workerRequired:false},settings:{} as Partial<Status["settings"]>};
 const list=vi.fn<()=>Promise<ProfileList>>().mockResolvedValue({profiles:[]});
 const get=async(_ctx:unknown,path:string)=>path==="/profiles"?list():path==="/status"?structuredClone(status):{tasks:[]};
 const post=vi.fn(),put=async(_ctx:unknown,_path:string,patch:Partial<Status["settings"]>)=>({settings:Object.assign(status.settings,patch)});
 const confirm=vi.fn(async()=>true);
 const ctx={api:{getBaseUrl:()=>"fixture"},ui:{confirm}};
 const f=compile(section(ui("BrowserSettings.vue"),"const ctx=","</script>"),
 {useHostContext:()=>ctx,computed,ref,watch:vi.fn(),onBeforeUnmount:vi.fn(),useRefresh:vi.fn(),get,post,put},
 "({refresh,initializeProfile,needsProfile,initializeHint,workerRequired,draft,dirty,saveSettings,selectedProfile,message,launchFailure})");
 return {f,list,post,confirm,status,ctx};
}

it("initializes only on request, selects the returned profile and ignores an older empty poll",async()=>{
 const {f,list,post,ctx}=profileSettings();
 await f.refresh();expect(f.needsProfile.value).toBe(true);expect(f.workerRequired.value).toBe(false);expect(post).not.toHaveBeenCalled();
 const late=deferred<ProfileList>();list.mockReturnValueOnce(late.promise);const poll=f.refresh();
 const profile={id:"new",name:"默认",path:"fixture"};
 post.mockResolvedValue({profile});list.mockResolvedValue({profiles:[{id:"other",name:"Other"},profile],defaultProfileId:"other"});
 await Promise.all([f.initializeProfile(),f.initializeProfile()]);
 late.resolve({profiles:[]});await poll;
 expect(f.selectedProfile.value).toBe("new");expect(f.needsProfile.value).toBe(false);
 await f.initializeProfile();expect(post).toHaveBeenCalledExactlyOnceWith(ctx,"/profiles/initialize",{});
});

it("confirms auto-creating a dedicated worker only when root and none is configured",async()=>{
 const {f,status,post,confirm,list,ctx}=profileSettings();
 status.capabilities.workerRequired=true;status.vendor.installed=false;
 await f.refresh();expect(f.initializeHint.value).toContain("安装");await f.initializeProfile();
 expect(post).not.toHaveBeenCalled();expect(confirm).not.toHaveBeenCalled();
 status.vendor.installed=true;
 await f.refresh();expect(f.workerRequired.value).toBe(true);expect(f.initializeHint.value).toBe("");
 confirm.mockResolvedValueOnce(false);await f.initializeProfile();
 expect(confirm).toHaveBeenCalledTimes(1);expect(post).not.toHaveBeenCalled();
 const profile={id:"p",name:"默认",path:"fixture"};
 post.mockResolvedValue({profile});list.mockResolvedValue({profiles:[profile],defaultProfileId:"p"});
 confirm.mockResolvedValueOnce(true);await f.initializeProfile();
 expect(post).toHaveBeenCalledExactlyOnceWith(ctx,"/profiles/initialize",{createWorker:true});
 expect(f.selectedProfile.value).toBe("p");
});

it("skips the worker popup when a worker is already configured",async()=>{
 const {f,status,post,confirm,ctx}=profileSettings();
 status.capabilities.workerRequired=true;status.settings.workerUid=1001;status.settings.workerGid=1001;
 post.mockResolvedValue({profile:{id:"p",name:"默认"}});
 await f.refresh();await f.initializeProfile();
 expect(confirm).not.toHaveBeenCalled();expect(post).toHaveBeenCalledExactlyOnceWith(ctx,"/profiles/initialize",{});
});

it("still blocks initialization on unsaved settings",async()=>{
 const {f,status,post}=profileSettings();
 status.capabilities.workerRequired=true;
 await f.refresh();f.draft.value.profileDir="edited";f.dirty.value.add("profileDir");
 await f.refresh();expect(f.initializeHint.value).toContain("保存");await f.initializeProfile();
 expect(post).not.toHaveBeenCalled();
});

it("does not treat a failed profile read, existing profiles or a paired device as an empty owner library",async()=>{
 const {f,list,status,post}=profileSettings();
 await f.refresh();list.mockRejectedValueOnce(Error("untrusted detail"));
 await f.refresh();expect(f.needsProfile.value).toBe(false);await f.initializeProfile();
 list.mockResolvedValueOnce({profiles:[{id:"existing",name:"Work"}],profileError:"untrusted detail"});
 await f.refresh();expect(f.needsProfile.value).toBe(false);await f.initializeProfile();
 status.capabilities.owner=false;status.capabilities.workerRequired=true;
 await f.refresh();expect(f.workerRequired.value).toBe(false);expect(f.needsProfile.value).toBe(false);await f.initializeProfile();
 expect(post).not.toHaveBeenCalled();
});

it("only displays known setup diagnostics, never raw exception text",async()=>{
 const {f,post}=profileSettings();await f.refresh();
 for(const [errorCode,hint] of Object.entries({browser_worker_required:"UID",browser_worker_unavailable:"账号不可用",browser_runtime_unreachable:"无法访问引擎",browser_profile_unreachable:"无法访问资料目录",browser_profile_unavailable:"资料不可用",browser_driver_required:"安装浏览器引擎",browser_profile_invalid_path:"绝对路径",browser_profile_setup_failed:"资料准备失败",unknown:"状态已变更"})){
  const error={errorCode,code:409,message:"untrusted detail"};post.mockRejectedValueOnce(error);
  await f.initializeProfile();expect(f.message.value).toContain(hint);expect(f.message.value).not.toContain(error.message);
  expect(f.launchFailure(error)).not.toContain(error.message);
 }
});

it("a late heartbeat cannot clear or overwrite a newly acquired lease",async()=>{
 const s=ui("BrowserViewer.vue"),task={value:{id:"t",generation:"g",revision:1}},lease={value:"old"},failure={value:""};
 let pending=deferred<{task:typeof task.value}>();
 const invalidateLease=vi.fn(()=>{lease.value=""}),clearHeld=vi.fn(),refresh=vi.fn();
 const beat=compile(section(s,"async function beat(","function suspendOnHide("),
 {task,lease,failure,current:()=>true,document:{hidden:false},suspendOnHide:vi.fn(),post:()=>pending.promise,ctx:{},taskPath:(id:string,action:string)=>id+action,body:()=>({}),invalidateLease,clearHeld,refresh},"beat");
 const first=beat();lease.value="new";pending.reject(Error("old request"));await first;
 expect(lease.value).toBe("new");expect(invalidateLease).not.toHaveBeenCalled();expect(clearHeld).not.toHaveBeenCalled();
 pending=deferred();const second=beat();lease.value="newer";pending.resolve({task:{id:"t",generation:"g",revision:99}});await second;
 expect(task.value.revision).toBe(1);
 pending=deferred();const third=beat();pending.reject(Error("current request"));await third;expect(invalidateLease).toHaveBeenCalledOnce();expect(refresh).toHaveBeenCalledOnce();
});

it("accepts a valid JPEG that takes longer than 2500ms but less than the worker screenshot budget",async()=>{
 const s=ui("BrowserFrame.vue"),url={value:"previous"},interrupted={value:true};
 const props={task:{id:"t",generation:"g",tabId:"tab",viewport:{epoch:2,width:100,height:80}},interval:125};
 const revoked=vi.fn(),stale=vi.fn(),decode=vi.fn(async()=>{});
 const headers=new Headers({"X-Browser-Generation":"g","X-Browser-Tab-Id":"tab","X-Browser-Viewport-Epoch":"2","X-Browser-Viewport-Width":"100","X-Browser-Viewport-Height":"80"});
 const fetch=vi.fn((_path:string,options:{signal:AbortSignal})=>new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>resolve({ok:true,status:200,headers,blob:async()=>new Blob(["fixture"],{type:"image/jpeg"})}),3500);
  options.signal.addEventListener("abort",()=>{clearTimeout(timer);reject(Error("aborted"))},{once:true});
 }));
 vi.useFakeTimers();
 try{
  const f=compile(section(s,"const FRAME_TIMEOUT=","const props=")+"let stopped=false,polling=false,seq=0,ctrl,timer,lastFrameAt=0,meta;"+section(s,"async function poll(","function loaded("),
   {props,visible:()=>true,ctx:{api:{fetch}},apiPrefix:"",taskPath:()=>"/frame",setTimeout,clearTimeout,
    url,interrupted,unreachable:{value:false},stale,sameFrame:(_t:unknown,h:Headers)=>h.get("X-Browser-Viewport-Epoch")==="2",
    URL:{createObjectURL:()=>"new-frame",revokeObjectURL:revoked},Image:class {src="";decode=decode}},"({poll})");
  const pending=f.poll();
  await vi.advanceTimersByTimeAsync(2600);
  expect(decode).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(900);
  await pending;
  expect(url.value).toBe("new-frame");
  expect(interrupted.value).toBe(false);
  expect(revoked).toHaveBeenCalledWith("previous");
  expect(stale).not.toHaveBeenCalled();
 }finally{vi.clearAllTimers();vi.useRealTimers()}
});

it("drops queued input and clears any old pointer gesture across a transient state failure",async()=>{
 const s=ui("BrowserViewer.vue"),wait=deferred<void>(),post=vi.fn();
 const task={value:{id:"t",generation:"g",tabId:"tab",viewport:{epoch:1}}},frame={value:{epoch:1}},lease={value:"held"},controlled={value:true};
 let onError!:(message:string)=>void;
 const clearHeld=vi.fn(),invalidateLease=vi.fn();
 const f=compile("let inputEpoch=0,layoutEpoch=0,focusSequence=0,focusPending=true,reacquireBlocked=false,activePointer={touch:false},queuedWheel;let inputChain=wait.promise;"+
  section(s,"watch(error,message=>","function scrollAt(")+section(s,"function input(","function pointerDown("),
  {wait,task,frame,lease,controlled,error:{value:""},watch:(_source:unknown,fn:(message:string)=>void)=>{onError=fn},props:{taskId:"t"},
   clearHeld,invalidateLease,post,current:()=>true,aligned:{value:true},canType:{value:true},body:()=>({})},"({input,settled:()=>inputChain,gesture:()=>activePointer})");
 f.input({type:"move",x:1,y:1});
 onError("transient");expect(f.gesture()).toBeUndefined();expect(clearHeld).toHaveBeenCalledWith("t");expect(invalidateLease).toHaveBeenCalledOnce();
 // Even if state recovers before an older queued handler starts, it cannot send.
 wait.resolve();await f.settled();expect(post).not.toHaveBeenCalled();
});
it("retains last authorized task for a transient refresh failure, but clears explicit denial and target switches",async()=>{
 const source=ui("api.ts").slice(ui("api.ts").indexOf("export function useTask(")).replace("export function","function");
 let key="t",gateway="fixture",watchTarget!:()=>void;
 const authorized={id:"t",generation:"g",revision:1,canView:true};
 const get=vi.fn().mockResolvedValue({tasks:[authorized]});
 const useTask=compile(source,{ref,get,useRefresh:vi.fn(),watch:(_source:unknown,fn:()=>void)=>{watchTarget=fn},onBeforeUnmount:vi.fn()},"useTask");
 const f=useTask({api:{getBaseUrl:()=>gateway}},()=>key);
 await f.refresh();
 expect(f.task.value).toEqual(authorized);
 get.mockRejectedValueOnce(new TypeError("network timeout"));await f.refresh();
 expect(f.task.value).toEqual(authorized);expect(f.error.value).not.toBe("");
 get.mockResolvedValueOnce({tasks:[{...authorized,revision:2}]});await f.refresh();
 expect(f.task.value.revision).toBe(2);expect(f.error.value).toBe("");
 get.mockRejectedValueOnce(Object.assign(Error("permission denied"),{code:403}));await f.refresh();
 expect(f.task.value).toBeUndefined();expect(f.error.value).not.toBe("");
 get.mockResolvedValueOnce({tasks:[authorized]});await f.refresh();
 const old=deferred<{tasks:unknown[]}>();get.mockReturnValueOnce(old.promise);
 const pending=f.refresh();key="other";watchTarget();
 expect(f.task.value).toBeUndefined();old.resolve({tasks:[authorized]});await pending;
 expect(f.task.value).toBeUndefined();
 key="t";get.mockResolvedValueOnce({tasks:[authorized]});await f.refresh();
 gateway="other-gateway";watchTarget();expect(f.task.value).toBeUndefined();
});
it("clears previously decoded frame as soon as its next response is unauthorized",async()=>{
 const s=ui("BrowserFrame.vue"),clear=vi.fn(),emit=vi.fn(),fetch=vi.fn().mockResolvedValue({status:403,ok:false});
 const handles=new Set<object>(),setTimeout=()=>{const h={};handles.add(h);return h;},clearTimeout=(h:object)=>{handles.delete(h);};
 const f=compile(section(s,"const FRAME_TIMEOUT=","const props=")+"let stopped=false,polling=false,seq=0,ctrl,timer,lastFrameAt=0,meta;"+section(s,"async function poll(","function loaded("),
  {props:{task:{id:"t"},interval:84},visible:()=>true,unreachable:{value:false},ctx:{api:{fetch}},apiPrefix:"",taskPath:()=>"/frame",setTimeout,clearTimeout,clear,emit},"({poll})");
 await f.poll();
 expect(clear).toHaveBeenCalledOnce();expect(emit).toHaveBeenCalledWith("stale");
 expect(handles.size).toBe(1);
});

it("connectivity follows real frame requests, not the navigator.onLine flag",async()=>{
 const s=ui("BrowserFrame.vue"),unreachable={value:false},offline=deferred<unknown>();
 const handles=new Set<object>(),fakeSetTimeout=()=>{const h={};handles.add(h);return h;},fakeClearTimeout=(h:object)=>{handles.delete(h);};
 const fetch=vi.fn().mockReturnValueOnce(offline.promise).mockReturnValueOnce(Promise.resolve({status:503}));
 const f=compile(section(s,"const FRAME_TIMEOUT=","const props=")+"let stopped=false,polling=false,seq=0,ctrl,timer,lastFrameAt=0,meta;"+section(s,"async function poll(","function loaded("),
 {props:{task:{id:"t"},interval:125},visible:()=>true,unreachable,ctx:{api:{fetch}},apiPrefix:"",taskPath:()=>"/frame",setTimeout:fakeSetTimeout,clearTimeout:fakeClearTimeout},"({poll})");
 const first=f.poll();offline.reject(new TypeError("network down"));await first;
 expect(unreachable.value).toBe(true);expect(fetch).toHaveBeenCalledOnce();expect(handles.size).toBe(1);
 await f.poll();
 expect(unreachable.value).toBe(false);expect(fetch).toHaveBeenCalledTimes(2);
});

it("treats our own FRAME_TIMEOUT abort as an interrupted update, not a dead network",async()=>{
 const s=ui("BrowserFrame.vue"),url={value:"previous"},interrupted={value:false},unreachable={value:false};
 const props={task:{id:"t",generation:"g",tabId:"tab",viewport:{epoch:2,width:100,height:80}},interval:125};
 const fetch=vi.fn((_path:string,options:{signal:AbortSignal})=>new Promise<never>((_resolve,reject)=>{
  options.signal.addEventListener("abort",()=>reject(new Error("aborted")),{once:true});
 }));
 vi.useFakeTimers();
 try{
  const f=compile(section(s,"const FRAME_TIMEOUT=","const props=")+"let stopped=false,polling=false,seq=0,ctrl,timer,lastFrameAt=0,meta;"+section(s,"async function poll(","function loaded("),
   {props,visible:()=>true,ctx:{api:{fetch}},apiPrefix:"",taskPath:()=>"/frame",setTimeout,clearTimeout,
    url,interrupted,unreachable},"({poll})");
  const pending=f.poll();
  await vi.advanceTimersByTimeAsync(12499);
  expect(fetch).toHaveBeenCalledOnce();
  expect(interrupted.value).toBe(false);expect(unreachable.value).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await pending;
  expect(fetch).toHaveBeenCalledOnce();
  expect(interrupted.value).toBe(true);expect(unreachable.value).toBe(false);
  expect(url.value).toBe("previous");
 }finally{vi.clearAllTimers();vi.useRealTimers()}
});

it("times out a stalled JPEG decode and resumes polling without replacing the last good frame",async()=>{
 const s=ui("BrowserFrame.vue"),url={value:"previous"},interrupted={value:false},unreachable={value:false};
 const props={task:{id:"t",generation:"g",tabId:"tab",viewport:{epoch:2,width:100,height:80}},interval:125};
 const slowDecode=deferred<void>(),removed=vi.fn(),revoked=vi.fn();
 const decode=vi.fn().mockReturnValueOnce(slowDecode.promise).mockResolvedValue(undefined);
 const fetch=vi.fn().mockResolvedValue({ok:true,status:200,headers:new Headers(),blob:async()=>new Blob(["fixture"],{type:"image/jpeg"})});
 const createObjectURL=vi.fn().mockReturnValueOnce("slow").mockReturnValue("fresh");
 vi.useFakeTimers();
 try{
  const f=compile(section(s,"const FRAME_TIMEOUT=","const props=")+"let stopped=false,polling=false,seq=0,ctrl,timer,lastFrameAt=0,meta;"+section(s,"async function poll(","function loaded("),
   {props,visible:()=>true,ctx:{api:{fetch}},apiPrefix:"",taskPath:()=>"/frame",setTimeout,clearTimeout,
    url,interrupted,unreachable,sameFrame:()=>true,URL:{createObjectURL,revokeObjectURL:revoked},
    Image:class {src="";decode=decode;removeAttribute=removed}},"({poll})");
  void f.poll();
  await vi.advanceTimersByTimeAsync(12500);
  expect(decode).toHaveBeenCalledOnce();
  expect(interrupted.value).toBe(true);expect(unreachable.value).toBe(false);
  expect(url.value).toBe("previous");expect(revoked).toHaveBeenCalledWith("slow");
  expect(removed).toHaveBeenCalledWith("src");
  await vi.advanceTimersByTimeAsync(12);
  expect(fetch).toHaveBeenCalledTimes(2);expect(url.value).toBe("fresh");
  slowDecode.resolve();await Promise.resolve();
  expect(url.value).toBe("fresh");expect(interrupted.value).toBe(false);
 }finally{vi.clearAllTimers();vi.useRealTimers()}
});

it("clear() and invalidate() drop a stale unreachable notice when the task switches or stops",async()=>{
 const s=ui("BrowserFrame.vue"),unreachable={value:false},interrupted={value:false},url={value:""};
 const props={task:{id:"t",canView:true,generation:"g",tabId:"tab",viewport:{epoch:1,width:100,height:80}},interval:125};
 const handles=new Set<object>(),fakeSetTimeout=()=>{const h={};handles.add(h);return h;},fakeClearTimeout=(h:object)=>{handles.delete(h);};
 const offline=deferred<unknown>(),offline2=deferred<unknown>();
 const fetch=vi.fn().mockReturnValueOnce(offline.promise).mockReturnValueOnce(offline2.promise);
 const emit=vi.fn();
 const f=compile(section(s,"const FRAME_TIMEOUT=","const props=")+"let stopped=false,polling=false,seq=0,ctrl,timer,lastFrameAt=0,meta;"+section(s,"function clear(","async function poll(")+section(s,"async function poll(","function loaded("),
  {props,alive:()=>true,gateway:"fixture",document:{hidden:false},ctx:{api:{fetch,getBaseUrl:()=>"fixture"},shared:{get:()=>"other"}},
   apiPrefix:"",taskPath:()=>"/frame",setTimeout:fakeSetTimeout,clearTimeout:fakeClearTimeout,
   url,interrupted,unreachable,emit,URL:{createObjectURL:vi.fn(),revokeObjectURL:vi.fn()}},"({clear,invalidate,poll})");
 const first=f.poll();offline.reject(new TypeError("network down"));await first;
 expect(unreachable.value).toBe(true);
 f.invalidate();
 expect(unreachable.value).toBe(false);expect(url.value).toBe("");expect(emit).toHaveBeenCalledWith("invalid");
 const second=f.poll();offline2.reject(new TypeError("network down"));await second;
 expect(unreachable.value).toBe(true);
 f.clear();
 expect(unreachable.value).toBe(false);expect(emit).toHaveBeenCalledTimes(2);
});

it("login card does not show finished while loading or act on the old request after switching cards",async()=>{
 const s=ui("BrowserLoginCard.vue"),props={data:{requestId:"a"}},pending={value:undefined as undefined|{id:string;canClaim:boolean;taskId:string;mode:string}},loading={value:true},error={value:""},openViewer=vi.fn();
 let reply=deferred<unknown>();
 const f=compile("let disposed=false;const gateway='fixture';"+section(s,"function current(","useRefresh(ctx,")+section(s,"async function proceed(","const note="),
 {props,pending,loading,error,ctx:{api:{getBaseUrl:()=>"fixture"},ui:{openSensitiveForm:vi.fn()}},get:()=>reply.promise,openViewer,computed:(get:()=>string)=>({get value(){return get()}})},"({refresh,proceed,title})");
 const first=f.refresh();expect(f.title.value).toContain("加载");
 props.data.requestId="b";reply.resolve({requests:[{id:"a",canClaim:true,taskId:"old"}]});await first;
 expect(pending.value).toBeUndefined();expect(loading.value).toBe(true);
 reply=deferred();const second=f.refresh();reply.resolve({requests:[{id:"b",canClaim:true,taskId:"b",mode:"manual"}]});await second;
 expect(loading.value).toBe(false);expect(f.title.value).toContain("手动登录");
 reply=deferred();const proceed=f.proceed(true);props.data.requestId="c";reply.resolve({request:{id:"b",canClaim:true,taskId:"b",mode:"manual"}});await proceed;
 expect(openViewer).not.toHaveBeenCalled();
});

it("opens the original task for human verification without claiming that the website accepted it",async()=>{
 const request={id:"verify",taskId:"original",mode:"manual",purpose:"human_verification",state:"pending",canClaim:true};
 const pending=ref(request),openViewer=vi.fn(),ctx={ui:{openSensitiveForm:vi.fn()}};
 const f=compile(section(ui("BrowserLoginCard.vue"),"async function proceed(","</script>"),
  {pending,ctx,openViewer,current:()=>true,get:async()=>({request}),computed},"({title,note,proceed})");
 expect(f.title.value).toContain("人机验证");
 await f.proceed(true);
 expect(openViewer).toHaveBeenCalledExactlyOnceWith(ctx,request.taskId,request.id,request.purpose);
 expect(ctx.ui.openSensitiveForm).not.toHaveBeenCalled();
 pending.value={...request,state:"completed",canClaim:false};
 expect(f.title.value).toContain("交还");
 expect(f.title.value+f.note.value).not.toMatch(/登录|验证成功|验证通过/);
});

it("clear all only dismisses confirmed terminal records and reports partial failure",async()=>{
 const s=ui("BrowserSettings.vue"),owner={value:true},busy={value:false};
 const rows=[
    {id:"stopped",state:"stopped",cleanupUncertain:false},{id:"lost",state:"lost",cleanupUncertain:false},
    {id:"running",state:"running",cleanupUncertain:false},{id:"stopping",state:"stopping",cleanupUncertain:false},
    {id:"unknown",state:"stopped"},{id:"uncertain",state:"lost",cleanupUncertain:true},
    {id:"dismissed",state:"stopped",cleanupUncertain:false,dismissed:true}
 ];
 const post=vi.fn(async(_ctx,path)=>{if(path==="lost/dismiss")throw Error("fixture failure")});
 const ctx={};
 const f=compile(section(s,"function canDismiss(","const capable=")+section(s,"async function clearAll(","function isDefaultProfile("),
 {owner,busy,ctx,post,taskPath:(id:string,action:string)=>id+action,tasks:{value:rows},computed:(get:()=>unknown)=>({get value(){return get()}}),mutate:async(fn:()=>Promise<void>)=>fn()},"({clearAll,clearableTasks})");
 expect(f.clearableTasks.value.map((t:{id:string})=>t.id)).toEqual(["stopped","lost"]);
 await expect(f.clearAll()).rejects.toThrow("Some records could not be cleared");
 expect(post.mock.calls.map(call=>call[1])).toEqual(["stopped/dismiss","lost/dismiss"]);
 owner.value=false;await f.clearAll();expect(post).toHaveBeenCalledTimes(2);
});
