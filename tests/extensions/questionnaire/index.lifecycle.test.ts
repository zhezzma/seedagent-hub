import { afterEach, describe, expect, it, vi } from "vitest";
import { createRegistry, type ToolExecutionApi } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Hono } from "hono";
import { activate } from "@/extensions/questionnaire/index.js";
import { createMockExtensionContext } from "../../helpers/mock-ctx.js";

const roots:string[]=[];
afterEach(()=>{for(const root of roots.splice(0))rmSync(root,{recursive:true,force:true});});

function setup() {
    const root=mkdtempSync(join(tmpdir(),"questionnaire-panel-test-"));roots.push(root);
    mkdirSync(join(root,"ui"));writeFileSync(join(root,"ui","panel.mjs"),"fixture");
    let disabled=false,view=true,branch=7;
    const steer=vi.fn(async(_sessionId:string,_text:string,_opts:{requestId?:string})=>{}),ensure=vi.fn(async()=>({})),warn=vi.fn();
    const entries:{kind:string;data:any}[]=[];
    const harness={conversation:async()=>({entries:async()=>({items:[...entries].reverse()})})};
    let beforeAdmission: (()=>void) | undefined;
    const guardedSteer=vi.fn(async (sessionId:string,text:string,opts:{requestId?:string;beforeSubmit?:(h:any,b:any)=>Promise<void>})=>{
        beforeAdmission?.();beforeAdmission=undefined;
        await opts.beforeSubmit?.(harness,branch);
        return steer(sessionId,text,{requestId:opts.requestId});
    });
    const ctx=createMockExtensionContext({id:"questionnaire",dataRoot:root,overrides:{
        onDispose:()=>()=>{},
        agents:{isExtensionDisabled:()=>disabled,getExtensionCatalogGlobal:()=>view?[{id:"questionnaire",dirPath:root,views:[{slot:"message-block",match:{customTypes:["questionnaire:panel"]},entry:"ui/panel.mjs"}]}]:[]},
        log:{warn},sessions:{readAgentId:async()=>"agent",resolveSessionScopeId:async()=>7,exists:async(s:string)=>s==="agent-7",withDockedBranchDocs:async(_id:string,fn:Function)=>fn(harness,branch),ensure,steer:guardedSteer,
            postCustomEntry:async(_agent:string,_branch:number,kind:string,data:unknown)=>{entries.push({kind,data});}},
        events:{broadcast:vi.fn()},
    }});
    function instance(){
        const activation=activate(ctx),registry=createRegistry();registry.install(activation.extension);
        const app=new Hono();activation.server?.mountRoutes?.(app,"/");
        const tool=registry.snapshot().tools().map(x=>x.tool).find(t=>t.name==="show_questionnaire")!;
        const call=(args:unknown,fail=false)=>tool.execute(args as never,{
            conversationId:7,taskId:1,callId:"show",
            commit:async(fn:Function)=>{if(fail)throw Error("append failed");return fn({appendEntry:async(_id:unknown,row:any)=>{entries.push(row);return {id:entries.length}}})}
        } as unknown as ToolExecutionApi,{} as Context);
        const req=(id:string,body?:unknown,auth=true,session="agent-7")=>app.request(`/panels/${id}?sessionId=${session}`,{method:body===undefined?"GET":"POST",headers:{"Content-Type":"application/json",...(auth?{Authorization:"Bearer test-token"}:{})},body:body===undefined?undefined:JSON.stringify(body)});
        return {activation,call,req};
    }
    return {...instance(),instance,entries,steer,guardedSteer,ensure,warn,disable:()=>disabled=true,hideView:()=>view=false,changeBranch:()=>branch=8,beforeAdmission:(fn:()=>void)=>beforeAdmission=fn};
}
const questions=[
    {id:"q1",type:"single",text:"Single",options:[{label:"A",value:"a"}]},
    {id:"q2",type:"multi",text:"Multi",options:[{label:"A",value:"a"},{label:"B"}]},
    {id:"q3",type:"judge",text:"Judge",options:[{label:"Yes",value:"yes"}]},
    {id:"q4",type:"fill",text:"Fill"},
    {id:"q5",type:"essay",text:"Essay"},
];
const fresh={title:"Quiz",questions,submitted:false};
const answers={q1:["a"],q2:["a","B"],q3:["yes"],q4:"fill",q5:"essay"};
const graded={title:"Quiz",questions:questions.map(q=>({...q,result:"Correct"})),summaryText:"All correct",submitted:true};
describe("questionnaire message-block lifecycle",()=>{
    it("appends typed questions and supports every input type with omitted option value",async()=>{
        const f=setup(),res=await f.call(fresh);
        expect(res.control).toEqual({terminate:true});expect(f.activation.contributions?.displayableKinds).toEqual(["questionnaire:panel"]);
        expect(f.entries).toMatchObject([{kind:"questionnaire:panel",data:{title:"Quiz",sessionId:"agent-7",questions:[questions[0],{...questions[1],options:[{label:"A",value:"a"},{label:"B",value:"B"}]},...questions.slice(2)]}}]);
    });
    it("validates owner, effective authorization, answer options and replay before steering",async()=>{
        const f=setup();await f.call(fresh);const id=f.entries[0].data.id;
        expect((await f.req(id,{answers},false)).status).toBe(403);
        expect((await f.req(id,{answers},true,"other-7")).status).toBe(410);
        expect((await f.req(id,{answers:{...answers,q1:["a","b"]}})).status).toBe(400);
        expect((await f.req(id,{answers:{...answers,q2:["unknown"]}})).status).toBe(400);
        expect((await f.req(id,{answers})).status).toBe(200);
        expect((await f.req(id,{answers})).status).toBe(200);
        expect(f.steer).toHaveBeenCalledTimes(1);
        expect(f.steer).toHaveBeenCalledWith("agent-7",expect.stringContaining(JSON.stringify({answers})),{requestId:`questionnaire:${id}`});
    });
    it("grades one original panel in place and reads completed status after new activation from history",async()=>{
        const f=setup();await f.call(fresh);const id=f.entries[0].data.id;
        await f.req(id,{answers});const res=await f.call(graded);
        expect(res.control).toBeUndefined();expect(res.details).toMatchObject({graded:true});
        expect(f.entries.filter(e=>e.kind==="questionnaire:panel")).toHaveLength(1);
        expect(f.entries.filter(e=>e.kind==="questionnaire:graded")[0].data.id).toBe(id);
        const reloaded=f.instance(),status=(await (await reloaded.req(id)).json()).payload;
        expect(status).toMatchObject({state:"graded",answers,grade:{summaryText:"All correct"}});
        expect((await reloaded.req(id,{answers})).status).toBe(410);
    });
    it("refuses grade before submission, stale branch or replaced/deleted card",async()=>{
        const f=setup();await f.call(fresh);const old=f.entries[0].data.id;
        expect((await f.call(graded)).details).toMatchObject({graded:false});
        await f.call(fresh);const id=f.entries[1].data.id;
        expect((await f.req(old,{answers})).status).toBe(410);
        f.changeBranch();expect((await f.req(id,{answers})).status).toBe(410);
        await f.activation.hooks?.["session.delete"]?.({sessionId:"agent-7"} as never);
        expect((await f.req(id,{answers})).status).toBe(410);
        await f.call(fresh);const third=f.entries[2].data.id;f.disable();expect((await f.req(third,{answers})).status).toBe(410);
        expect(f.steer).not.toHaveBeenCalled();
    });
    it("rejects submissions to older cards after an ordinary input or reset",async()=>{
        const f=setup();await f.call(fresh);const id=f.entries[0].data.id;
        f.entries.push({kind:"pi.user",data:{}});
        expect((await f.req(id,{answers})).status).toBe(410);
        f.entries.pop();f.entries.push({kind:"seed.message",data:{role:"user",content:[{type:"image",url:"/fixture.png"}],hostMedia:{body:"",images:[{url:"/fixture.png",mimeType:"image/png"}],attachments:[]}}});
        expect((await f.req(id,{answers})).status).toBe(410);
        f.entries.pop();f.entries.push({kind:"pi.reset",data:{}});
        expect((await f.req(id,{answers})).status).toBe(410);
        expect(f.steer).not.toHaveBeenCalled();
        expect(f.guardedSteer).not.toHaveBeenCalled();
    });
    it("does not terminate when view or append unavailable, rejects malformed question IDs and duplicate IDs",async()=>{
        const f=setup();
        expect((await f.call({...fresh,questions:[questions[0],questions[0]]})).control).toBeUndefined();
        expect((await f.call({...fresh,questions:[{...questions[0],id:"__proto__"}]})).control).toBeUndefined();
        expect((await f.call(fresh,true)).control).toBeUndefined();
        f.hideView();expect((await f.call(fresh)).control).toBeUndefined();
    });
    it("rejects a branch switch or user-media input at the admission boundary",async()=>{
        const f=setup();await f.call(fresh);const id=f.entries[0].data.id;
        f.beforeAdmission(()=>f.entries.push({kind:"seed.message",data:{role:"user",hostMedia:{body:"",images:[{url:"/fixture.png",mimeType:"image/png"}],attachments:[]}}}));
        expect((await f.req(id,{answers})).status).toBe(410);
        expect(f.guardedSteer).toHaveBeenCalledTimes(1);
        f.entries.pop();f.beforeAdmission(f.changeBranch);
        expect((await f.req(id,{answers})).status).toBe(410);
        expect(f.steer).not.toHaveBeenCalled();
        expect(f.guardedSteer).toHaveBeenCalledTimes(2);
    });
    it("does not admit concurrent submissions",async()=>{
        const f=setup();await f.call(fresh);const id=f.entries[0].data.id;
        const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
        f.steer.mockImplementationOnce(async()=>{entered.resolve();await release.promise;});
        const first=f.req(id,{answers});await entered.promise;
        expect((await f.req(id,{answers})).status).toBe(409);
        release.resolve();expect((await first).status).toBe(200);expect(f.steer).toHaveBeenCalledTimes(1);
    });
    it("retries the same idempotent request without allowing answer substitution after uncertain failure",async()=>{
        const f=setup();await f.call(fresh);const id=f.entries[0].data.id;
        f.steer.mockRejectedValueOnce(Error("failure"));
        expect((await f.req(id,{answers})).status).toBe(500);
        expect((await f.req(id,{answers:{...answers,q4:"changed"}})).status).toBe(409);
        expect((await f.req(id,{answers})).status).toBe(200);
        expect(f.steer.mock.calls[0]).toEqual(f.steer.mock.calls[1]);
    });
});