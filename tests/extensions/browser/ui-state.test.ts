import { readFileSync } from "node:fs";
import ts from "typescript";
import { expect, it, vi } from "vitest";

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
 expect(draft.value).toEqual({maxTasks:3,maxTabs:4,trust:"manual-only"});
 await f.saveSettings();
 expect(put).toHaveBeenCalledWith(expect.anything(),"/settings",{maxTasks:3});
 expect(dirty.value.size).toBe(0);
 dirty.value.add("maxTabs");await f.saveSettings();expect(put).toHaveBeenCalledOnce();expect(dirty.value.size).toBe(0);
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

it("frame reconnect keeps one request and one next poll",async()=>{
 const s=ui("BrowserFrame.vue"),pending=deferred<{status:number}>(),fetch=vi.fn(()=>pending.promise);
 const handles=new Set<object>(),fakeSetTimeout=()=>{const h={};handles.add(h);return h;},fakeClearTimeout=(h:object)=>{handles.delete(h);};
 const f=compile("let stopped=false,polling=false,seq=0,ctrl,timer,lastFrameAt=0,meta;"+section(s,"async function poll(","function loaded(")+section(s,"const onOnline=","const notice="),
 {props:{task:{id:"t"},interval:125},visible:()=>true,online:{value:true},ctx:{api:{fetch}},apiPrefix:"",taskPath:()=>"/frame",setTimeout:fakeSetTimeout,clearTimeout:fakeClearTimeout},"({poll,onOnline})");
 const first=f.poll();f.onOnline();f.onOnline();expect(fetch).toHaveBeenCalledOnce();
 pending.resolve({status:503});await first;
 expect(handles.size).toBe(1);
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
 expect(loading.value).toBe(false);
 reply=deferred();const proceed=f.proceed(true);props.data.requestId="c";reply.resolve({request:{id:"b",canClaim:true,taskId:"b",mode:"manual"}});await proceed;
 expect(openViewer).not.toHaveBeenCalled();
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
