import { afterEach, describe, expect, it, vi } from "vitest";
import { createRegistry, type ToolExecutionApi } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Hono } from "hono";
import { activate } from "@/extensions/question/index.js";
import { createMockExtensionContext } from "../../helpers/mock-ctx.js";

const roots:string[]=[];
afterEach(()=>{for(const root of roots.splice(0))rmSync(root,{recursive:true,force:true});});

function setup() {
    const root=mkdtempSync(join(tmpdir(),"question-panel-test-"));roots.push(root);
    const ui=join(root,"ui");mkdirSync(ui);writeFileSync(join(ui,"panel.mjs"),"fixture");
    let disabled=false,view=true,branch=7;
    const steer=vi.fn(async(_sessionId:string,_text:string,_opts:{requestId?:string})=>{}), ensure=vi.fn(async()=>({})), warn=vi.fn();
    const entries:{kind:string;data:any}[]=[];
    const harness={conversation:async()=>({entries:async()=>({items:[...entries].reverse()})})};
    let beforeAdmission: (()=>void) | undefined;
    const guardedSteer=vi.fn(async (sessionId:string,text:string,opts:{requestId?:string;beforeSubmit?:(h:any,b:any)=>Promise<void>})=>{
        beforeAdmission?.();beforeAdmission=undefined;
        await opts.beforeSubmit?.(harness,branch);
        return steer(sessionId,text,{requestId:opts.requestId});
    });
    const ctx=createMockExtensionContext({id:"question",dataRoot:root,overrides:{
        onDispose:()=>()=>{},
        agents:{isExtensionDisabled:()=>disabled,getExtensionCatalogGlobal:()=>view?[{id:"question",dirPath:root,views:[{slot:"message-block",match:{customTypes:["question:panel"]},entry:"ui/panel.mjs"}]}]:[]},
        log:{warn},sessions:{readAgentId:async()=>"agent",resolveSessionScopeId:async()=>7,withDockedBranchDocs:async(_id:string,fn:Function)=>fn(harness,branch),ensure,steer:guardedSteer},
        events:{broadcast:vi.fn()},
    }});
    const activation=activate(ctx),registry=createRegistry();registry.install(activation.extension);
    const app=new Hono();activation.server?.mountRoutes?.(app,"/");
    const tool=registry.snapshot().tools().map(x=>x.tool).find(t=>t.name==="ask_question")!;
    const call=(args:unknown, fail=false)=>tool.execute(args as never,{
        conversationId:7,taskId:1,callId:"ask",
        commit:async(fn:Function)=>{if(fail)throw Error("append failed");return fn({appendEntry:async(_id:unknown,row:any)=>{entries.push(row);return {id:entries.length}}})}
    } as unknown as ToolExecutionApi,{} as Context);
    const req=(id:string,body?:unknown,auth=true,session="agent-7")=>app.request(`/panels/${id}?sessionId=${session}`,{method:body===undefined?"GET":"POST",headers:{"Content-Type":"application/json",...(auth?{Authorization:"Bearer test-token"}:{})},body:body===undefined?undefined:JSON.stringify(body)});
    return {activation,call,req,entries,steer,guardedSteer,ensure,warn,disable:()=>disabled=true,hideView:()=>view=false,changeBranch:()=>branch=8,beforeAdmission:(fn:()=>void)=>beforeAdmission=fn};
}
const args={question:"Choose",options:[{label:"A",value:"a"},{label:"B",description:"Description"}],allowCustom:false};
describe("question message-block lifecycle",()=>{
    it("appends typed panel, normalizes omitted option value and waits only on a displayed question",async()=>{
        const f=setup(),res=await f.call(args);
        expect(res.control).toEqual({terminate:true});expect(f.activation.contributions?.displayableKinds).toEqual(["question:panel"]);
        expect(f.entries).toMatchObject([{kind:"question:panel",data:{sessionId:"agent-7",question:"Choose",options:[{label:"A",value:"a"},{label:"B",value:"B",description:"Description"}]}}]);
    });
    it("uses one authenticated, bound submission and ignores repeats",async()=>{
        const f=setup();await f.call(args);const id=f.entries[0].data.id;
        expect((await f.req(id,{value:"a"},false)).status).toBe(403);
        expect((await f.req(id,{value:"a"},true,"other-7")).status).toBe(410);
        expect((await f.req(id,{customAnswer:"forbidden"})).status).toBe(400);
        expect((await f.req(id,{value:"not-offered"})).status).toBe(400);
        expect((await f.req(id,{value:"a"})).status).toBe(200);
        expect((await f.req(id,{value:"a"})).status).toBe(200);
        expect(f.steer).toHaveBeenCalledTimes(1);expect(f.steer).toHaveBeenCalledWith("agent-7",expect.stringContaining("Selected: A (a)"),{requestId:`question:${id}`});
        expect((await (await f.req(id)).json()).payload).toEqual({state:"submitted",answer:"A"});
    });
    it("rejects stale branch, replaced card, disabled extension and deleted session",async()=>{
        const f=setup();await f.call(args);const first=f.entries[0].data.id;
        await f.call(args);const second=f.entries[1].data.id;
        expect((await f.req(first,{value:"a"})).status).toBe(410);
        f.changeBranch();expect((await f.req(second,{value:"a"})).status).toBe(410);
        await f.activation.hooks?.["session.delete"]?.({sessionId:"agent-7"} as never);
        expect((await f.req(second,{value:"a"})).status).toBe(410);
        await f.call(args);const third=f.entries[2].data.id;
        f.disable();expect((await f.req(third,{value:"a"})).status).toBe(410);expect(f.steer).not.toHaveBeenCalled();
    });
    it("uses the same request ID on a failed submission and forbids a different answer",async()=>{
        const f=setup();await f.call(args);const id=f.entries[0].data.id;
        f.steer.mockRejectedValueOnce(Error("failure"));
        expect((await f.req(id,{value:"a"})).status).toBe(500);
        expect((await f.req(id,{value:"B"})).status).toBe(409);
        expect((await f.req(id,{value:"a"})).status).toBe(200);
        expect(f.steer.mock.calls[0]).toEqual(f.steer.mock.calls[1]);
    });
    it("rejects an old card after a same-branch human message or reset",async()=>{
        const f=setup();await f.call(args);const id=f.entries[0].data.id;
        f.entries.push({kind:"pi.user",data:{}});
        expect((await f.req(id,{value:"a"})).status).toBe(410);
        f.entries.pop();f.entries.push({kind:"seed.message",data:{role:"user",content:[{type:"image",url:"/fixture.png"}],hostMedia:{body:"",images:[{url:"/fixture.png",mimeType:"image/png"}],attachments:[]}}});
        expect((await f.req(id,{value:"a"})).status).toBe(410);
        f.entries.pop();f.entries.push({kind:"pi.reset",data:{}});
        expect((await f.req(id,{value:"a"})).status).toBe(410);
        expect(f.steer).not.toHaveBeenCalled();
        expect(f.guardedSteer).not.toHaveBeenCalled();
    });
    it("rejects a branch switch or user-media input at the admission boundary",async()=>{
        const f=setup();await f.call(args);const id=f.entries[0].data.id;
        f.beforeAdmission(()=>f.entries.push({kind:"seed.message",data:{role:"user",hostMedia:{body:"",images:[{url:"/fixture.png",mimeType:"image/png"}],attachments:[]}}}));
        expect((await f.req(id,{value:"a"})).status).toBe(410);
        expect(f.guardedSteer).toHaveBeenCalledTimes(1);
        f.entries.pop();f.beforeAdmission(f.changeBranch);
        expect((await f.req(id,{value:"a"})).status).toBe(410);
        expect(f.steer).not.toHaveBeenCalled();
        expect(f.guardedSteer).toHaveBeenCalledTimes(2);
    });
    it("does not admit concurrent submissions",async()=>{
        const f=setup();await f.call(args);const id=f.entries[0].data.id;
        const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
        f.steer.mockImplementationOnce(async()=>{entered.resolve();await release.promise;});
        const first=f.req(id,{value:"a"});await entered.promise;
        expect((await f.req(id,{value:"a"})).status).toBe(409);
        release.resolve();expect((await first).status).toBe(200);expect(f.steer).toHaveBeenCalledTimes(1);
    });
    it("allows custom answer when no effective choice exists",async()=>{
        const f=setup();await f.call({question:"Free text",allowCustom:false});
        expect(f.entries[0].data.allowCustom).toBe(true);
        expect((await f.req(f.entries[0].data.id,{customAnswer:" Hello "})).status).toBe(200);
        expect(f.steer).toHaveBeenCalledWith("agent-7","Question answered: Hello",expect.anything());
    });
    it("does not terminate the run on invalid input, missing view or append failure",async()=>{
        const f=setup();expect((await f.call({question:""})).control).toBeUndefined();
        expect((await f.call(args,true)).control).toBeUndefined();expect(f.entries).toEqual([]);
        f.hideView();expect((await f.call(args)).control).toBeUndefined();
    });
});