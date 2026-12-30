import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { BACKGROUND_CONTEXT as CTX } from "@earendil-works/chord/context";
import type { RunEnd, RunEndApi } from "@earendil-works/pi-durable";
import type { ExtensionContext } from "@seedagent/sdk";
import { createFeedRoutes } from "../../../src/extensions/feed/feed-routes.js";
import { parseFocus, searchTopics } from "../../../src/extensions/feed/focus.js";
import { FeedService } from "../../../src/extensions/feed/service.js";
import { FeedStore } from "../../../src/extensions/feed/store.js";
import { canResearch } from "../../../src/extensions/feed/ui-src/api.js";

let store:FeedStore, service:FeedService, now:number;
const meta={ownerSessionId:"1"};
const ctx={
    id:"feed",events:{broadcast:vi.fn()},log:{warn:vi.fn()},
    agents:{list:()=>["main","other"],load:()=>({name:"Fixture"}),isExtensionDisabled:()=>false},
    sessions:{readAgentId:vi.fn(async()=>"main"),resolveSessionScopeId:async()=>1,
        readMeta:vi.fn(async():Promise<Record<string,unknown>>=>meta),trackRunEndWork:vi.fn(),list:vi.fn(),messages:vi.fn()},
    host:{isShuttingDown:()=>false,authPrincipal:(r:Request)=>({kind:r.headers.get("role")}),
        contracts:{resolveToolsForCapability:async()=>["fixture_search"],toolsForCapability:()=>["fixture_search"]}},
    models:{directCall:vi.fn()},
};
const end={kind:"answered",first:11,answer:20,last:21,reason:"answer",taskId:1} as RunEnd;
const capture=(entries:unknown[],changes:Record<string,unknown>={})=>{
    const read=vi.fn(async(_query:unknown,_limit:number,cursor?:string)=>cursor?{items:entries.slice(2)}:{items:entries.slice(0,2),next:"page2"});
    const api={conversationId:2,entries:read} as unknown as RunEndApi;
    return service.captureRunEnd({...end,...changes} as RunEnd,api,CTX).then(()=>read);
};
const user=(id:number,content:string,timestamp=now)=>({id,conversationId:2,kind:"pi.user",model:[{role:"user",content,timestamp}]});
const answer=(stopReason="stop")=>({id:20,conversationId:2,kind:"pi.assistant",model:[{role:"assistant",content:"private assistant response",stopReason,timestamp:now}]});
const media=(id:number,body:string)=>({...user(id,"model-only attachment path"),kind:"seed.message",data:{role:"user",hostMedia:{body,attachments:[{name:"attachment.txt"}]}}});
const pending=()=>store.db.prepare("SELECT body FROM focus_entries WHERE body IS NOT NULL ORDER BY sent,rowid").all().map(row=>row.body);
const owners=()=>store.db.prepare("SELECT agent_id,id FROM focus_entries ORDER BY agent_id,id").all();
const remember=(agentId:string,key:string,text:string)=>store.recordFocus(agentId,store.state().focusSince,[{key,at:++now,text}],now);
const claimFocus=()=>{store.bind("main-1","b",store.state().agentId!);const s=store.state();return store.claim({id:"feed:focus",expectedVersion:s.version,sessionId:"main-1",agentId:s.agentId!,trigger:"manual",now,originalRunAt:null,nextRunAt:null});};
const enable=async()=>{await service.updateSettings({agentId:"main",autoFocus:true});now++;};
beforeEach(async()=>{
    vi.clearAllMocks();now=Date.parse("2026-02-10T08:00:00Z");store=new FeedStore(":memory:");
    service=new FeedService(ctx as unknown as ExtensionContext,store,()=>now);await service.start();
});
afterEach(()=>{service.stop();store.close();});

it("defaults off even for existing settings; opt-in, clear and status are owner-only",async()=>{
    store.db.exec("UPDATE settings SET state=json_remove(state,'$.autoFocus','$.focusSince','$.focusAttemptAt','$.focusTopics')");
    expect(store.state().autoFocus).toBe(false);
    expect(await capture([user(11,"before consent"),answer()])).not.toHaveBeenCalled();
    expect(ctx.sessions.readAgentId).not.toHaveBeenCalled();
    const app=createFeedRoutes(service);
    const save=(body:unknown,role="owner")=>app.request("/settings",{method:"PUT",headers:{role,"content-type":"application/json"},body:JSON.stringify(body)});
    expect((await save({agentId:"main",autoFocus:true},"device")).status).toBe(403);
    expect((await save({autoFocus:"true",agentId:"main"})).status).toBe(400);
    expect((await save({autoFocus:true})).status).toBe(400);
    const result=await (await save({agentId:"main",autoFocus:true,focusTopics:["injected"]})).json();
    expect(canResearch(result.payload)).toBe(true);expect(result.payload.focusTopics).toEqual([]);
    now++;await capture([user(11,"private test"),answer()]);
    expect((await save({clearFocus:true},"device")).status).toBe(403);
    expect((await save({clearFocus:true,version:0})).status).toBe(400);
    expect(pending()).toEqual(["private test"]);
    for(const role of ["owner","device"]){
        const status=await (await app.request("/status",{headers:{role}})).json();
        expect(JSON.stringify(status)).not.toContain("private test");
        if(role==="device")expect(status.payload).not.toHaveProperty("focusTopics");
    }
    now++;expect((await save({clearFocus:true,version:store.state().version})).status).toBe(200);
    expect(pending()).toEqual([]);expect(store.state().autoFocus).toBe(true);
    expect(ctx.models.directCall).not.toHaveBeenCalled();
});

it("only records newly answered human bodies inside the exact committed interval, once across repeated callbacks",async()=>{
    await enable();
    const entries=[user(11,"before consent",now-2),user(12,"first body"),media(13,"second body"),media(14," "),
        {...user(15,"automatic"),kind:"seed.message",data:{role:"user",meta:{seedScheduled:{}}}},
        {...user(16,"task continuation"),byTaskId:7},user(17,"/command"),user(18,"密码：dummy"),
        {id:19,conversationId:2,kind:"pi.toolResult",model:[{role:"toolResult",content:"private tool"}]},answer()];
    const read=await capture(entries);await capture(entries);
    expect(read).toHaveBeenCalledTimes(2);expect(read.mock.calls[0][0]).toEqual({minEntryId:11,maxEntryId:20,order:"ascending"});
    expect(pending()).toEqual(["first body","second body"]);
    expect(ctx.sessions.list).not.toHaveBeenCalled();expect(ctx.sessions.messages).not.toHaveBeenCalled();
    expect(ctx.log.warn).not.toHaveBeenCalled();expect(JSON.stringify(ctx.events.broadcast.mock.calls)).not.toContain("first body");
});

it("rejects excluded agents, hidden or machine roots and branches, incomplete and abnormal answers",async()=>{
    await enable();const entries=[user(11,"not admitted"),answer()];
    await service.updateSettings({focusExcludedAgents:["other"]});ctx.sessions.readAgentId.mockResolvedValueOnce("other");expect(await capture(entries)).not.toHaveBeenCalled();
    for(const extra of [{origin:{feed:{}}},{origin:{feedClock:{}}},{origin:{other:{}}},{hiddenFromListings:true},{deleted:true},{ownerSessionId:"9"}]){
        ctx.sessions.readMeta.mockResolvedValueOnce({...meta,...extra});expect(await capture(entries)).not.toHaveBeenCalled();
        ctx.sessions.readMeta.mockResolvedValueOnce(meta).mockResolvedValueOnce({...meta,...extra});expect(await capture(entries)).not.toHaveBeenCalled();
    }
    for(const changes of [{kind:"unanswered"},{cut:"aborted"},{reason:"terminate"}])expect(await capture(entries,changes)).not.toHaveBeenCalled();
    for(const stop of ["error","aborted"])await capture([entries[0],answer(stop)]);
    now++;await capture([entries[0],answer("length")]);expect(pending()).toEqual(["not admitted"]);
    now++;store.db.exec("DELETE FROM focus_entries");
    await capture([entries[0]]);await capture([user(12,"wrong boundary"),answer()]);
    expect(pending()).toEqual([]);
});

it("enforces size, age and opt-in boundaries, including late capture after clear, and keeps focus when rebinding",async()=>{
    await enable();const since=store.state().focusSince;
    await capture([user(11,"x".repeat(2000)),answer()]);expect(String(pending()[0])).toHaveLength(600);
    for(let id=1;id<=45;id++)store.recordFocus("main",since,[{key:`a:${id}`,text:String(id),at:++now}],now);
    expect(pending()).toHaveLength(40);expect(pending()[0]).toBe("6");
    now+=7*86_400_000;store.recordFocus("main",since,[],now);expect(pending()).toEqual([]);
    const waiting=Promise.withResolvers<Record<string,unknown>>();
    ctx.sessions.readMeta.mockImplementationOnce(()=>waiting.promise);
    const late=capture([user(11,"late"),answer()]);await vi.waitFor(()=>expect(ctx.sessions.readMeta).toHaveBeenCalledTimes(3));
    now++;await service.updateSettings({clearFocus:true});waiting.resolve(meta);await late;
    expect(pending()).toEqual([]);
    now++;await capture([user(11,"new"),answer()]);expect(pending()).toEqual(["new"]);
    await service.updateSettings({agentId:"other"});expect(pending()).toEqual(["new"]);expect(store.state().autoFocus).toBe(true);
});

it("only admits bounded public labels and never overrides explicit exclusions",()=>{
    const topics=["Alice Smith","私密项目","密码","疾病","/home/x","user@example.org","执行命令","Unity URP","rust","Rust","WebGPU","摄影","Vulkan","Vue"];
    expect(parseFocus(JSON.stringify({topics}))).toEqual(["Unity URP","Rust","WebGPU","摄影","Vulkan"]);
    expect(parseFocus('{"topics":["private phrase"]}')).toBeUndefined();
    expect(parseFocus('{"topics":[]}')).toEqual([]);
    expect(searchTopics({...store.state(),autoFocus:true,interests:"摄影；排除 Unity、Rust",researchPrompt:"Avoid WebGPU",focusTopics:["Unity URP","Rust","WebGPU","摄影"]})).toEqual(["摄影"]);
});

it("matches English exclusions on word boundaries and keeps Chinese substring exclusions",()=>{
    const pick=(interests:string,researchPrompt:string,focusTopics:string[])=>searchTopics({...store.state(),autoFocus:true,interests,researchPrompt,focusTopics});
    expect(pick("不要 AI 绘画","",["AI 编程","AI agents","绘画"])).toEqual(["AI 编程","AI agents"]);
    expect(pick("exclude JavaScript","",["Java","JavaScript"])).toEqual(["Java"]);
    expect(pick("","不要 reactive",["React"])).toEqual(["React"]);
    expect(pick("不要 AI 绘画，排除 Unity","",["AI agents","Unity URP"])).toEqual(["AI agents"]);
    expect(pick("exclude C++ and Rust","",["C++","Rust","C#"])).toEqual(["C#"]);
    expect(pick("排除 C++11、Vue3 和 C#9","",["C++","Vue","C#","Java"])).toEqual(["Java"]);
});

it("clearing is a no-op while automatic focus is off, and clearing while on allows one more summary the same day",async()=>{
    const before=store.state();
    await service.updateSettings({clearFocus:true});
    expect(store.state()).toMatchObject({version:before.version,scheduleId:before.scheduleId,autoFocus:false});
    await enable();
    store.db.prepare("UPDATE settings SET state=json_set(state,'$.focusAttemptAt',?)").run(now);
    expect(store.state().focusAttemptAt).toBe(now);
    now++;await service.updateSettings({clearFocus:true});
    expect(store.state()).toMatchObject({autoFocus:true,version:before.version+2,focusAttemptAt:null,focusTopics:[],focusSince:now});
});

it("records every non-excluded Agent under its own identity, so identical conversation and entry ids never collide",async()=>{
    await enable();
    now++;await capture([user(11,"from main"),answer()]);
    ctx.sessions.readAgentId.mockResolvedValueOnce("other");now++;await capture([user(11,"from other"),answer()]);
    expect(owners()).toEqual([{agent_id:"main",id:"2:11"},{agent_id:"other",id:"2:11"}]);
    const claim=claimFocus(),batch=store.beginFocus(claim,now)!;
    expect(batch.messages).toEqual(["from main","from other"]);
    store.finishFocus(claim,batch.ids,["Rust"]);
    expect(pending()).toEqual([]);expect(store.state().focusTopics).toEqual(["Rust"]);
});

it("excluding an Agent deletes only its pending text and keeps summarized topics and the focus start",async()=>{
    await enable();remember("main","m:1","main text");remember("other","o:1","other text");
    store.db.prepare("UPDATE settings SET state=json_set(state,'$.focusTopics',json(?))").run(JSON.stringify(["Rust"]));
    const before=store.state();
    await service.updateSettings({focusExcludedAgents:["other"]});
    expect(owners()).toEqual([{agent_id:"main",id:"m:1"}]);
    expect(store.state()).toMatchObject({autoFocus:true,focusExcludedAgents:["other"],focusTopics:["Rust"],focusSince:before.focusSince,version:before.version+1});
    expect((await service.status(false)).settings.focusExcludedAgents).toEqual([]);
    await service.updateSettings({focusExcludedAgents:["other","other"]});expect(store.state().version).toBe(before.version+1);
    for(const invalid of [["main",""],["x".repeat(201)],"main",[7]])await expect(service.updateSettings({focusExcludedAgents:invalid})).rejects.toThrow("Invalid focusExcludedAgents");
    expect(store.state().focusExcludedAgents).toEqual(["other"]);
});

it("a deleted Agent leaves neither pending text nor an exclusion entry",async()=>{
    await enable();remember("main","m:1","main text");remember("other","o:1","other text");
    const version=store.state().version;
    store.forgetAgent("other");
    expect(owners()).toEqual([{agent_id:"main",id:"m:1"}]);expect(store.state()).toMatchObject({focusExcludedAgents:[],version});
    await service.updateSettings({focusExcludedAgents:["other"]});expect(store.state().focusExcludedAgents).toEqual(["other"]);
    const excluded=store.state().version;store.forgetAgent("other");
    expect(store.state()).toMatchObject({focusExcludedAgents:[],version:excluded});
    expect(readFileSync(new URL("../../../src/extensions/feed/index.ts",import.meta.url),"utf8")).toMatch(/"agent\.delete":[\s\S]*?store\.forgetAgent\(agentId\)/);
});

it("never captures internal, Feed-disabled or broken Agents",async()=>{
    await enable();const entries=[user(11,"body"),answer()];
    const load=vi.spyOn(ctx.agents,"load"),disabled=vi.spyOn(ctx.agents,"isExtensionDisabled");
    try{
        load.mockReturnValueOnce({name:"Internal",internal:true});expect(await capture(entries)).not.toHaveBeenCalled();
        disabled.mockReturnValueOnce(true);expect(await capture(entries)).not.toHaveBeenCalled();
        load.mockImplementationOnce(()=>{throw new Error("broken");});expect(await capture(entries)).not.toHaveBeenCalled();
        expect(pending()).toEqual([]);expect(ctx.log.warn).not.toHaveBeenCalled();
    }finally{load.mockRestore();disabled.mockRestore();}
    now++;await capture([user(11,"body"),answer()]);expect(pending()).toEqual(["body"]);
});

it("rebinding the research Agent keeps automatic focus, topics and pending text",async()=>{
    await enable();remember("main","m:1","main text");
    store.db.prepare("UPDATE settings SET state=json_set(state,'$.focusTopics',json(?))").run(JSON.stringify(["Rust"]));
    const before=store.state();
    await service.updateSettings({agentId:"other"});
    expect(store.state()).toMatchObject({agentId:"other",autoFocus:true,focusTopics:["Rust"],focusSince:before.focusSince,version:before.version+1});
    expect(owners()).toEqual([{agent_id:"main",id:"m:1"}]);
    await expect(service.updateSettings({agentId:null,autoFocus:true})).rejects.toThrow("Choose an Agent before enabling.");
});
