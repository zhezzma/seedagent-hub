import { describe,it,expect } from "vitest";
import type { ExtensionContext } from "@seedagent/sdk";
import { FeedStore } from "../../../src/extensions/feed/store.js";
import { FeedService } from "../../../src/extensions/feed/service.js";
import { createFeedRoutes } from "../../../src/extensions/feed/feed-routes.js";
import { vi } from "vitest";
const contracts={toolsForCapability:(capability:string)=>capability==="public-web-search"?["fixture_search"]:[],resolveToolsForCapability:async(capability:string)=>capability==="public-web-search"?["fixture_search"]:[]};
describe("Feed REST boundary",()=>{
    it("creates a hidden root with ownership stamped in the native creating transaction",async()=>{
        const db=new FeedStore(":memory:");
        let origin:unknown;
        const create=vi.fn(async(_agentId:string,ownedOrigin:unknown,init:(tx:unknown,id:number)=>Promise<void>)=>{
            await init({doc:async()=>({})},1);origin=ownedOrigin;return "main-1";
        });
        const mark=vi.fn();
        const ctx={
            id:"feed",agents:{list:()=>["main"],load:()=>({name:"Main"}),getDisplayName:()=>"Main",isExtensionDisabled:()=>false},
            events:{broadcast:vi.fn()},host:{isShuttingDown:()=>false,contracts},
            sessions:{createScheduledSession:create,patchMeta:mark,delete:async()=>true,getOrigin:async()=>origin,info:async()=>({deleted:false}),getScheduledInputIdentity:async()=>({expectedBranchId:1})}
        } as unknown as ExtensionContext;
        try{
            const service=new FeedService(ctx,db);
            await service.updateSettings({interests:"topic",agentId:"main",enabled:false});
            expect(await service.ensureBound()).toBe("main-1");
            expect(create).toHaveBeenCalledTimes(1);expect(mark).toHaveBeenCalledTimes(1);
            expect(create.mock.calls[0]?.[1]).toMatchObject({feed:{mode:"research",agentId:"main",bindingId:expect.any(String)}});
            expect(db.state().bindingId).toEqual(expect.any(String));
            expect(await service.ensureBound()).toBe("main-1");expect(create).toHaveBeenCalledTimes(1);expect(mark).toHaveBeenCalledTimes(1);
        }finally{db.close();}
    });
    it("checks only the selected Agent for a disabled plan binding, preserving all availability checks",async()=>{
        const db=new FeedStore(":memory:");
        const load=vi.fn((id:string)=>({name:id,internal:id==="internal"}));
        const disabled=vi.fn((_extension:string,id:string)=>id==="disabled");
        const ctx={
            id:"feed",agents:{list:()=>["main","internal","disabled","no-search"],load,getDisplayName:(id:string)=>id,isExtensionDisabled:disabled},
            events:{broadcast:vi.fn()},host:{isShuttingDown:()=>false,contracts:{toolsForCapability:(_cap:string,opts:{agentId:string})=>opts.agentId==="no-search"?[]:["fixture_search"],resolveToolsForCapability:async(_cap:string,agentId:string)=>agentId==="no-search"?[]:["fixture_search"]}},
            sessions:{}
        } as unknown as ExtensionContext;
        try{
            const service=new FeedService(ctx,db);
            await service.updateSettings({interests:"test",agentId:"main",enabled:false});
            expect(load.mock.calls.map(args=>args[0])).toEqual(["main"]);
            expect(disabled.mock.calls).toEqual([["feed","main"]]);
            for(const agentId of ["internal","disabled","missing"])await expect(service.updateSettings({agentId})).rejects.toThrow("Agent unavailable");
            expect(db.state().agentId).toBe("main");
            expect((await service.agents()).map(agent=>agent.id)).toEqual(["main","no-search"]);
            await service.updateSettings({agentId:"no-search"});expect(db.state().agentId).toBe("no-search");
        }finally{db.close();}
    });
    it("authenticated owner settings save is non-billable; device management is denied",async()=>{
        const db=new FeedStore(":memory:");
        const notify=vi.fn();
        const ctx={
            id:"feed",agents:{list:()=>["main"],load:()=>({name:"Main"}),getDisplayName:()=>"Main",isExtensionDisabled:()=>false},
            host:{authPrincipal:(req:Request)=>req.headers.get("x-fixture") === "owner"?{kind:"owner"}:req.headers.get("x-fixture")==="device"?{kind:"device",id:"d",label:"test"}:undefined,isShuttingDown:()=>false,contracts},
            events:{broadcast:notify},
            sessions:{}
        } as unknown as ExtensionContext;
        const app=createFeedRoutes(new FeedService(ctx,db));
        const get=(path:string,fixture="owner",method="GET",body?:unknown)=>app.request(path,{method,headers:{"x-fixture":fixture,...(body?{"content-type":"application/json"}:{})},...(body?{body:JSON.stringify(body)}:{})});
        try{
            // Existing settings without the new field use the same default as a fresh store.
            const row=JSON.parse(String(db.db.prepare("SELECT state FROM settings WHERE id=1").get()?.state));
            delete row.researchTimeoutMinutes;
            const stored=JSON.stringify(row);db.db.prepare("UPDATE settings SET state=? WHERE id=1").run(stored);
            const initial=await (await get("/status")).json();expect(initial.payload.settings.interests).toBe("");expect(initial.payload.settings.researchTimeoutMinutes).toBe(5);expect(db.db.prepare("SELECT state FROM settings WHERE id=1").get()?.state).toBe(stored);expect(initial.payload.canManage).toBe(true);
            expect(initial.payload.settings.researchPrompt).toBe(initial.payload.defaultResearchPrompt);expect(initial.payload.settingsVersion).toBe(db.state().version);expect((await get("/refresh","owner","POST",{})).status).toBe(400);
            const custom = "Prefer original fixture release notes.";
            expect((await (await get("/settings","owner","PUT",{researchPrompt:custom})).json()).payload.settings.researchPrompt).toBe(custom);
            expect(db.state().interests).toBe("");
            expect(db.runs()).toEqual([]);
            expect((await get("/settings","owner","PUT",{researchPrompt:7})).status).toBe(400);
            expect((await get("/settings","owner","PUT",{researchPrompt:"x".repeat(6001)})).status).toBe(400);
            expect((await get("/status","none")).status).toBe(401);
            const waiting=await get("/settings","owner","PUT",{enabled:true,agentId:"main",times:["08:00","12:00"],model:"fixture/model"});
            expect(waiting.status).toBe(200);
            const waitingStatus=(await waiting.json()).payload;
            expect(waitingStatus).toMatchObject({settings:{enabled:true,agentId:"main",interests:"",times:["08:00","12:00"],model:"fixture/model"},nextRunAt:null,blockedReason:"Choose interests or enable a source before the plan can run."});
            expect(db.state().clockSessionId).toBeNull();
            expect(db.runs()).toEqual([]);

            const save=await get("/settings","owner","PUT",{interests:"A private topic",agentId:"main",enabled:false});
            expect(save.status).toBe(200);expect((await save.json()).payload.settings.interests).toBe("A private topic");
            const interests="\u56fd".repeat(8000),researchPrompt="\u5174".repeat(6000);
            const sources=Array.from({length:12},(_,i)=>{
                const prefix="https://news.example.com/"+i+"/";
                return {id:"source-"+i,name:"\u6e90".repeat(120),kind:"rss",target:prefix+"x".repeat(4096-prefix.length),enabled:false,lastSuccessAt:null};
            });
            const multilingual=await get("/settings","owner","PUT",{interests,researchPrompt,sources});
            expect(multilingual.status).toBe(200);
            expect((await multilingual.json()).payload.settings).toMatchObject({interests,researchPrompt,sources});
            expect(db.state()).toMatchObject({interests,researchPrompt,sources});
            expect((await get("/settings","owner","PUT",{interests:interests+"x"})).status).toBe(400);
            expect(notify).toHaveBeenCalled();
            const device=await (await get("/status","device")).json();expect(device.payload.settings.interests).toBe("");expect(device.payload.settings.researchPrompt).toBe("");expect(device.payload).not.toHaveProperty("defaultResearchPrompt");expect(device.payload).not.toHaveProperty("settingsVersion");expect(device.payload.canManage).toBe(false);
            const reset=(await (await get("/settings","owner","PUT",{researchPrompt:"  "})).json()).payload;
            expect(reset.settings.researchPrompt).toBe(reset.defaultResearchPrompt);
            expect(db.runs()).toEqual([]);
            for(const [path,method] of [["/settings","PUT"],["/refresh","POST"],["/cancel","POST"],["/cleanup","POST"],["/posts/abc/favorite","PUT"]])expect((await get(path!,"device",method!,{})).status).toBe(403);
            expect((await get("/cleanup/preview","device")).status).toBe(403);
            expect((await get("/posts","device")).status).toBe(200);
            expect((await get("/settings","owner","PUT",{maxPosts:100})).status).toBe(400);
            for(const invalid of [0,-1,1.5,"12",null,35792])expect((await get("/settings","owner","PUT",{researchTimeoutMinutes:invalid})).status).toBe(400);
            const timeoutSave=await get("/settings","owner","PUT",{researchTimeoutMinutes:12});
            expect(timeoutSave.status).toBe(200);expect((await timeoutSave.json()).payload.settings.researchTimeoutMinutes).toBe(12);
            expect(db.state().researchTimeoutMinutes).toBe(12);
            expect((await get("/settings","owner","PUT",{time:"09:30"})).status).toBe(400);
            const multi=await (await get("/settings","owner","PUT",{times:["20:00","08:00","08:00"]})).json();
            expect(multi.payload.settings).toMatchObject({times:["08:00","20:00"]});
            expect(multi.payload.settings).not.toHaveProperty("time");
            expect((await get("/settings","owner","PUT",{time:"08:00",maxPosts:6})).status).toBe(400);
            expect((await get("/settings","owner","PUT",{time:"09:00",times:["18:00","07:00"]})).status).toBe(400);
            for(const bad of [{times:[]},{times:["24:00"]},{times:"08:00"},{times:["08:00",null]},{time:"8:00"}])
                expect((await get("/settings","owner","PUT",bad)).status,JSON.stringify(bad)).toBe(400);
            const daily24=Array.from({length:24},(_,hour)=>String(hour).padStart(2,"0")+":00");
            const accepted24=await get("/settings","owner","PUT",{times:[...daily24,daily24[0]]});
            expect(accepted24.status).toBe(200);
            expect((await accepted24.json()).payload.settings.times).toEqual(daily24);
            expect((await get("/settings","owner","PUT",{times:[...daily24,"00:01"]})).status).toBe(400);
            expect(db.state().times).toEqual(daily24);
            expect((await get("/settings","owner","PUT",{times:["20:00","08:00"]})).status).toBe(200);
            const modelSave=await (await get("/settings","owner","PUT",{model:"openai-codex/gpt-6.2-sol"})).json();
            expect(modelSave.payload.settings.model).toBe("openai-codex/gpt-6.2-sol");
            expect((await (await get("/settings","owner","PUT",{model:""})).json()).payload.settings.model).toBeNull();
            expect((await get("/settings","owner","PUT",{model:"bad"})).status).toBe(400);
            expect((await get("/models","device")).status).toBe(403);
            const models=await get("/models","owner");
            expect(models.status).toBe(200);
            expect(Array.isArray((await models.json()).payload.groups)).toBe(true);
            const deviceAfter=await (await get("/status","device")).json();
            expect(deviceAfter.payload.settings).toMatchObject({times:["08:00","20:00"],interests:"",agentId:null});
        }finally{db.close();}
    });
});
