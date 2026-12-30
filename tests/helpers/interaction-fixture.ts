import { afterEach, vi } from "vitest";
import { createRegistry, type ToolExecutionApi } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import type { ExtensionActivation, ExtensionContext } from "@seedagent/sdk";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Hono } from "hono";
import { createMockExtensionContext } from "./mock-ctx.js";

const roots:string[]=[];
afterEach(()=>{for(const root of roots.splice(0))rmSync(root,{recursive:true,force:true});});

type Row = {kind:string; data:any; id?:number; conversationId?:number};
type Delivery = {type:"input";id:number;status:"queued"|"unanswered"|"placed";entry?:number};
export function panelFixture(id:string, name:string, activate:(ctx:ExtensionContext)=>ExtensionActivation) {
    const root=mkdtempSync(join(tmpdir(),`${id}-panel-test-`));roots.push(root);
    mkdirSync(join(root,"ui"));writeFileSync(join(root,"ui","panel.mjs"),"fixture");
    let disabled=false,view=true,branch=7,deleted=false,queue=false;
    const steer=vi.fn(async(_sessionId:string,_text:string,_opts:{requestId:string})=>{}), warn=vi.fn();
    const entries:Row[]=[];
    const broadcast=vi.fn();
    const receipts=new Map<string, Delivery>();
    const tx={
        appendEntry:async (conversationId:number,row:Row)=>{
            const record={...row,conversationId,id:entries.length+1};entries.push(record);return record;
        },
        entry:async(n:number)=>entries[n-1],
        scanEntries:async(_:unknown,limit:number,cursor=0)=>({
            items:entries.map(row=>({conversationId:7,...row})).reverse().slice(cursor,cursor+limit),
            next:cursor+limit<entries.length?cursor+limit:undefined,
        }),
        submissionByRequest:async (_branch:number,key:string)=>receipts.get(key),
    };
    const harness={commit:async(fn:Function)=>fn(tx)};
    let beforeAdmission: (()=>void) | undefined;
    const guardedSteer=vi.fn(async (sessionId:string,text:string,opts:{requestId:string;replyTo:{entryId:string;quote:string;data:unknown};beforeSubmit:(h:unknown,b:number)=>Promise<void>})=>{
        beforeAdmission?.();beforeAdmission=undefined;
        await opts.beforeSubmit(harness,branch);
        await steer(sessionId,text,{requestId:opts.requestId});
        const {entryId,quote,data}=opts.replyTo;
        const entry=queue ? undefined : (await tx.appendEntry(branch,{kind:"seed.message",data:{role:"user",meta:{replyTo:{entryId,quote}},replyData:data}})).id;
        receipts.set(opts.requestId,{type:"input",id:receipts.size+1,status:queue?"queued":"placed",entry});
    });
    const ctx=createMockExtensionContext({id,dataRoot:root,overrides:{
        onDispose:()=>()=>{},
        agents:{isExtensionDisabled:()=>disabled,getExtensionCatalogGlobal:()=>view?[{id,dirPath:root,views:[{slot:"message-block",match:{customTypes:[`${id}:panel`]},entry:"ui/panel.mjs"}]}]:[]},
        log:{warn},sessions:{readAgentId:async()=>"agent",resolveSessionScopeId:async()=>7,exists:async(s:string)=>s==="agent-7"&&!deleted,
            readMeta:async()=>({deleted}),withDockedBranchDocs:async(_id:string,fn:Function)=>fn(harness,branch),steer:guardedSteer,
            hasPendingInteraction:()=>false},
        events:{broadcast},
    }});
    function instance(){
        const activation=activate(ctx),registry=createRegistry();registry.install(activation.extension);
        const app=new Hono();activation.server?.mountRoutes?.(app,"/");
        const tool=registry.snapshot().tools().map(x=>x.tool).find(t=>t.name===name)!;
        const call=(args:unknown,fail=false)=>tool.execute(args as never,{
            conversationId:branch,taskId:1,callId:`call-${entries.length}`,
            commit:async(fn:Function)=>{if(fail)throw Error("append failed");return fn(tx);},
        } as unknown as ToolExecutionApi,{} as Context);
        const req=(panelId:string,body?:unknown,auth=true,session="agent-7")=>app.request(`/panels/${panelId}?sessionId=${session}`,{method:body===undefined?"GET":"POST",headers:{"Content-Type":"application/json",...(auth?{Authorization:"Bearer test-token"}:{})},body:body===undefined?undefined:JSON.stringify(body)});
        const pending=async()=> (await (await app.request("/sessions/agent-7/interactions", {headers:{Authorization:"Bearer test-token"}})).json()).payload.pending;
        const status=async(panelId:string)=>(await (await req(panelId)).json()).payload;
        return {activation,call,req,pending,status};
    }
    return {...instance(),instance,entries,receipts,steer,guardedSteer,warn,broadcast,disable:()=>disabled=true,hideView:()=>view=false,
        changeBranch:()=>branch=8,deleteSession:()=>deleted=true,queue:(v:boolean)=>queue=v,beforeAdmission:(fn:()=>void)=>beforeAdmission=fn,
        legacyHost:()=>{delete (ctx.sessions as {hasPendingInteraction?:unknown}).hasPendingInteraction;}};
}
