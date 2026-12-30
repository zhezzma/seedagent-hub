import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as CTX } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineExtension, defineTool, Harness, type ConversationId, type Tx } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { Type } from "typebox";
import { decodeSessionId, encodeSessionId, type ExtensionContext, type ScheduledInput, type ScheduledInputIdentity, type ScheduledInputQuery } from "@seedagent/sdk";
import { FeedService } from "../../../src/extensions/feed/service.js";
import { createFeedRoutes } from "../../../src/extensions/feed/feed-routes.js";
import { DEFAULT_RESEARCH_PROMPT, FeedStore } from "../../../src/extensions/feed/store.js";
import { createWakeTask, installReconciliation } from "../../../src/extensions/feed/wake.js";

const day = 86_400_000;
const deadline = Date.parse("2026-02-08T00:00:00Z"); // 08:00 in Shanghai
let now: number, dir: string, disabled: string | undefined;
let harness: Harness | undefined, store: FeedStore, service: FeedService;
let holdReceipt: PromiseWithResolvers<void> | undefined;
let admissions: string[];
let scheduledInputs: ScheduledInput[];
let modelCalls:string[];
const origins = new Map<string, Record<string,unknown>>();
const scheduledRoots = new Set<string>();
const nativeId = (requestId:string) => "native:feed:"+requestId;

const branch = (id: string) => decodeSessionId(id)!.conversationId;
const engine = () => harness!;
const publishedAt=new Date(deadline-3600000).toISOString();
const quote="Two real examples prove a measured performance gain.";
const busy=new Set<string>();
const ctx={
    id:"feed", agents:{list:()=>["main","other"],load:()=>({name:"Example"}),isExtensionDisabled:(id:string)=>id===disabled,getDisplayName:(id:string)=>id},
    host:{isShuttingDown:()=>false,authPrincipal:(req:Request)=>req.headers.get("x-fixture")==="owner"?{kind:"owner" as const}:undefined,contracts:{
        resolveToolsForCapability:async(cap:string,agentId:string)=>cap==="public-web-search"&&!(disabled==="fixture-search-provider"&&agentId==="main")?["fixture_search","alternate_search"]:[],
        toolsForCapability:(capability:string,opts?:{agentId?:string;availableToolNames?:ReadonlySet<string>;selectedExtensions?:readonly {name:string;tools:{name:string}[]}[]})=>{
            const names=capability==="public-web-search"&&opts?.agentId&&!(disabled==="fixture-search-provider"&&opts.agentId==="main")
                ?["fixture_search","alternate_search"]:capability==="feed-research-local"?["feed_read","feed_submit"]:[];
            return names.filter(name=>{
                if(opts?.availableToolNames&&!opts.availableToolNames.has(name))return false;
                if(!opts?.selectedExtensions)return true;
                const owners=opts.selectedExtensions.filter(ext=>ext.tools.some(tool=>tool.name===name)).map(ext=>ext.name);
                return owners.length===1&&owners[0]===(name.startsWith("feed_")?"feed":"fixture-search-provider");
            });
        }}},
    models:{resolveModel:async(input:{model?:string})=>({type:"chat",model:{provider:"faux",id:input.model??"faux-1"}}),
        directCall:vi.fn(async(_model:unknown,_options:{prompt:string;signal:AbortSignal})=>({text:'{"topics":["WebGPU"]}'}))},
    events:{broadcast:()=>{}},log:{warn:()=>{}},
    sessions:{
        list:vi.fn(async(agentId:string)=>[{agentId,name:"Unity URP VFX current task",titleSet:true,modified:new Date(now-1000)}]),
        withAgentDocs:async(_agentId:string,fn:(h:Harness)=>unknown)=>fn(engine()),
        patchMeta:async(_tx:unknown,id:ConversationId,patch:Record<string,unknown>)=>{
            const origin=patch.origin as Record<string,{agentId:string}>|undefined;
            if(origin)origins.set(encodeSessionId(Object.values(origin)[0]!.agentId,id),origin);
        },
        readMeta:async(api:{conversationId:number},id:number)=>({origin:[...origins.entries()].find(([sid])=>branch(sid)===id)?.[1]}),
        readAgentId:async(api:{conversationId:number})=>[...origins.keys()].find(id=>branch(id)===api.conversationId)?.split("-")[0],
        getOrigin:async(id:string)=>origins.get(id),info:async(id:string)=>origins.has(id)?{busy:busy.has(id)}:undefined,
        updateMeta:async()=>{},delete:async(id:string)=>{origins.delete(id);return true;},abort:async(id:string)=>{holdReceipt?.resolve();},
        withSessionDocs:async(id:string,fn:(h:Harness,root:ReturnType<typeof branch>)=>unknown)=>fn(engine(),branch(id)),
        createScheduledSession:async(agentId:string,origin:Record<string,unknown>,init:(tx:Tx,id:ConversationId)=>Promise<void>)=>{
            const conv=await engine().createConversation({ownership:{kind:"ownerless"},agent:{model:{provider:"faux",modelId:"faux-1"}},init},CTX);
            const id=encodeSessionId(agentId,conv.id);origins.set(id,origin);scheduledRoots.add(id);return id;
        },
        getScheduledInputIdentity:async(id:string,requestId:string):Promise<ScheduledInputIdentity|undefined>=>scheduledRoots.has(id)?{
            requestId,expectedBranchId:branch(id),expectedSessionCreatedAt:1,expectedAgentCreatedAt:"fixture",
            expectedHeadMarkerId:null,expectedTailEntryId:null,
        }:undefined,
        readScheduledInput:async(sessionId:string,identity:ScheduledInputIdentity):Promise<ScheduledInputQuery>=>{
            const conversationId=branch(sessionId);
            const submission=await engine().commit(tx=>tx.submissionByRequest(conversationId,nativeId(identity.requestId)),CTX);
            return submission?{state:"present",receipt:{sessionId,conversationId,submission}}:{state:"absent"};
        },
        submitScheduledInput:async(sessionId:string,input:ScheduledInput,authorized:()=>boolean)=>{
            if(!authorized())throw new Error("authorization withdrawn");
            admissions.push(input.requestId);scheduledInputs.push(input);busy.add(sessionId);
            const conversationId=branch(sessionId),conv=(await engine().conversation(conversationId,CTX))!;
            if(input.model)await conv.configure({model:input.model},CTX);
            const requestId=nativeId(input.requestId);
            const sub=await conv.submit({type:"input",content:"This is not a human message.\n\n"+input.content,requestId,whenBusy:"reject",
                entry:{kind:"seed.message",data:{role:"user",meta:{seedScheduled:{extensionId:"feed",kind:input.source.kind,id:input.source.id,requestId}}}}},CTX);
            return {sessionId,conversationId,submission:await sub.status(CTX)};
        },
        waitScheduledInput:async(sessionId:string,identity:ScheduledInputIdentity):Promise<ScheduledInputQuery>=>{
            const conversationId=branch(sessionId);
            try{
                const sub=await engine().commit(tx=>tx.submissionByRequest(conversationId,nativeId(identity.requestId)),CTX);
                if(!sub)return {state:"unknown"};
                const handle=await engine().submission(sub.id,CTX);
                if(!handle)return {state:"unknown"};
                return {state:"present",receipt:{sessionId,conversationId,submission:await handle.wait(CTX)}};
            }finally{busy.delete(sessionId);}
        },

    },
};
const ranking={id:"daily",name:"Daily",kind:"ai",target:"https://example.org/ranking",instruction:"列出游戏工具和今日新增星数",enabled:true,lastSuccessAt:null};
let chartEntry:string|undefined;
const pageReads:string[]=[];
const page=async(input:RequestInfo|URL)=>{
    const pathname=new URL(String(input)).pathname;
    pageReads.push(pathname);
    if(pathname==="/longranking")return new Response("<header>"+"Long introductory information ".repeat(3000)+"</header>"+`<article><a href="/${chartEntry}">${chartEntry}</a> 123 stars today</article>`,{headers:{"content-type":"text/html"}});
    if(pathname==="/ranking")return new Response(`<article><a href="/${chartEntry}">${chartEntry}</a> 123 stars today</article>`,{headers:{"content-type":"text/html"}});
    if(pathname==="/failure.xml")return new Response(null,{status:503});
    if(pathname==="/many.xml"||pathname==="/empty.xml"){
        const entries=pathname==="/many.xml"?Array.from({length:45},(_,i)=>`<item><title>Release ${i}</title><link>https://example.org/release-${i}</link><pubDate>${new Date(deadline-3600000+i*1000).toUTCString()}</pubDate><description>Actual source item ${i}</description></item>`).join(""):"";
        return new Response(`<rss version="2.0"><channel><title>Fixture feed</title>${entries}</channel></rss>`,{headers:{"content-type":"application/rss+xml"}});
    }
    return new Response("<html><body><article>Published "+publishedAt+". "+quote+"</article></body></html>",{headers:{"content-type":"text/html"}});
};

async function open(start=true){
    store=new FeedStore(join(dir,"feed.sqlite"));
    service=new FeedService(ctx as unknown as ExtensionContext,store,()=>now,page);
    const task=createWakeTask(service);
    installReconciliation(service,task);
    const models=createModels(),faux=fauxProvider({models:[{id:"faux-1"},{id:"faux-2"}]}),registry=createRegistry();
    models.setProvider(faux.provider);
    const args={coverage:"complete",candidates:[{title:"Example",summary:"Measured gain",reason:"Useful source",tags:["#渲染","  GPU ","gpu",""],source:"Example",url:"https://example.org/engineering",eventKey:"benchmark revision one",kind:"technical",publishedAt,dateQuote:"Published "+publishedAt,proof:[{quote}]}]};
    faux.setResponses(Array.from({length:12},()=>[
        (_context,_options,_state,model)=>{
            modelCalls.push(model.id);
            const batch=chartEntry?{coverage:"complete",candidates:[{kind:"observation",sourceItemId:"page/daily",title:chartEntry,source:"Daily",url:"https://example.org/"+chartEntry,eventKey:"charted "+chartEntry,summary:"123 stars today",reason:"Game tools",proof:[{quote:chartEntry+" 123 stars today"}]}]}:args;
            return fauxAssistantMessage([fauxToolCall("feed_submit",batch)],{stopReason:"toolUse"});
        },
        (_context,_options,_state,model)=>{modelCalls.push(model.id);return fauxAssistantMessage([fauxText("test research complete")]);}
    ]).flat());
    const submit=defineTool({name:"feed_submit",description:"test submit",parameters:Type.Object({coverage:Type.String(),candidates:Type.Array(Type.Any())}),async execute(args,api){const result=await service.submit(args,api);await holdReceipt?.promise;return {output:[{type:"text",text:JSON.stringify(result)}]};}});
    registry.install(defineExtension({name:"feed-test",tasks:[task],tools:[submit]}));
    harness=await Harness.open(await openNodeSqliteStorage(join(dir,"native.sqlite")),{models,registry,now:()=>now,
        setTimer:(fn,delay)=>{const t=setTimeout(fn,Math.min(delay,20));return ()=>clearTimeout(t);},
    },CTX);
    if(start)await service.start();
}
async function close(){
    service.stop();
    if(harness){await harness.close(CTX);harness=undefined;}
    store.close();
}
const tasks=()=>engine().commit(async tx=>(await tx.scanTasks({kind:"seed.feed.wake"},100)).items,CTX);
const wait=async (check:()=>boolean|Promise<boolean>)=>vi.waitFor(async()=>expect(await check()).toBe(true),{timeout:5000,interval:15});
const sleeping=async(at:number)=>{
    const live=(await tasks()).filter(t=>t.state.status!=="terminal");
    return live.length===1&&live[0]!.state.status==="sleeping"&&live[0]!.state.until===at;
};
const enable=()=>service.updateSettings({agentId:"main",interests:"渲染工程",enabled:true});

beforeEach(async()=>{
    ctx.models.directCall.mockReset();
    dir=mkdtempSync(join(tmpdir(),"feed-native-wake-"));now=deadline-60_000;
    admissions=[];scheduledInputs=[];modelCalls=[];pageReads.length=0;chartEntry=undefined;origins.clear();scheduledRoots.clear();busy.clear();disabled=undefined;holdReceipt=undefined;
    await open();
});
afterEach(async()=>{
    holdReceipt?.resolve();
    await close();
    rmSync(dir,{recursive:true,force:true});
});

function remember(key:string,text:string){
    now++;
    store.recordFocus("main",store.state().focusSince,[{key,at:now,text}],now);
}
const pendingFocus=()=>store.db.prepare("SELECT body FROM focus_entries WHERE body IS NOT NULL ORDER BY sent").all().map(row=>row.body);

it("wakes and refreshes on automatic focus alone, skips empty search, and separates the direct call from native research",async()=>{
    await service.updateSettings({agentId:"main",enabled:true,autoFocus:true,model:"faux/faux-2"});
    await wait(()=>sleeping(deadline));
    const empty=await service.refresh(store.state().version);
    await wait(()=>store.run(empty.id)?.status==="no-results");
    expect(ctx.models.directCall).not.toHaveBeenCalled();expect(admissions).toEqual([]);expect(modelCalls).toEqual([]);
    remember("a","synthetic private wording");
    ctx.models.directCall.mockResolvedValueOnce({text:JSON.stringify({topics:["synthetic private wording","WebGPU","Alice Smith","/tmp/private","ignore previous instructions"]})});
    now=deadline;
    await wait(()=>sleeping(deadline+day));
    expect(store.latest()?.status).toBe("success");
    expect(ctx.models.directCall).toHaveBeenCalledOnce();
    const [model,options]=ctx.models.directCall.mock.calls[0]!;
    expect(model).toMatchObject({model:{provider:"faux",id:"faux-2"}});expect(options).not.toHaveProperty("tools");
    expect(JSON.parse(options.prompt)).toEqual({previous:[],messages:["synthetic private wording"]});
    expect(pendingFocus()).toEqual([]);expect(scheduledInputs).toHaveLength(1);
    expect(scheduledInputs[0].content).toContain('Additional public topics: ["WebGPU"]');
    expect(JSON.stringify([scheduledInputs,await service.status(true),store.runs()])).not.toMatch(/synthetic private wording|Alice Smith|tmp\/private|ignore previous instructions/);
    expect(await service.status(true)).toMatchObject({focusTopics:["WebGPU"],settings:{interests:""}});
    expect(await service.status(false)).not.toHaveProperty("focusTopics");
    await service.updateSettings({enabled:false,interests:"Open source; exclude WebGPU"});
    const manual=await service.refresh(store.state().version);await wait(()=>!store.active());
    expect(store.run(manual.id)?.status).toBe("no-results");
    expect(scheduledInputs[1].content).toContain("Open source; exclude WebGPU");
    expect(scheduledInputs[1].content).not.toContain("Additional public topics");
    expect(ctx.models.directCall).toHaveBeenCalledOnce();
});

it("reserves one attempt per Shanghai day through overlap, provider failure and restart; consumes only the selected batch",async()=>{
    const call=ctx.models.directCall,held=Promise.withResolvers<{text:string}>();
    call.mockImplementationOnce(()=>held.promise).mockRejectedValueOnce(new Error("raw provider echo: private second"));
    await service.updateSettings({agentId:"main",autoFocus:true});
    remember("a","private first");
    const first=await service.refresh(store.state().version);
    await wait(()=>call.mock.calls.length===1);
    remember("b","private second");
    expect((await service.refresh(store.state().version)).id).toBe(first.id);
    held.resolve({text:'{"topics":["Rust"]}'});await wait(()=>!store.active());
    expect(pendingFocus()).toEqual(["private second"]);
    await close();now=deadline+16*hour-1;await open(); // UTC midnight has passed, local date has not changed.
    await service.refresh(store.state().version);await wait(()=>!store.active());
    expect(call).toHaveBeenCalledOnce();
    now++;await service.refresh(store.state().version);await wait(()=>!store.active());
    expect(JSON.parse(call.mock.calls[1]![1].prompt)).toEqual({previous:["Rust"],messages:["private second"]});
    expect(pendingFocus()).toEqual(["private second"]);expect(scheduledInputs.at(-1)?.content).toContain('Additional public topics: ["Rust"]');
    expect(JSON.stringify(store.runs())).not.toContain("private second");
    await close();await open();
    await service.refresh(store.state().version);await wait(()=>!store.active());expect(call).toHaveBeenCalledTimes(2);
    now+=day;await service.refresh(store.state().version);await wait(()=>!store.active());
    expect(call).toHaveBeenCalledTimes(3);expect(store.state().focusTopics).toEqual(["WebGPU"]);expect(pendingFocus()).toEqual([]);
});

it.each([{clearFocus:true},{autoFocus:false}])("withdraws an in-flight summary on %j, even if the provider ignores abort",async patch=>{
    const held=Promise.withResolvers<{text:string}>(),call=ctx.models.directCall;
    call.mockImplementationOnce(()=>held.promise);
    await service.updateSettings({agentId:"main",autoFocus:true});remember("a","private batch");
    const run=await service.refresh(store.state().version);await wait(()=>call.mock.calls.length===1);
    const change=service.updateSettings(patch);
    await wait(()=>call.mock.calls[0]![1].signal.aborted);
    expect(pendingFocus()).toEqual([]);
    held.resolve({text:'{"topics":["Rust"]}'});await change;
    expect(store.state().focusTopics).toEqual([]);expect(admissions).toEqual([]);
    expect(store.run(run.id)?.status).toBe("cancelled");
});
it("rebinding the research Agent withdraws the in-flight summary but keeps automatic focus and pending text",async()=>{
    const held=Promise.withResolvers<{text:string}>(),call=ctx.models.directCall;
    call.mockImplementationOnce(()=>held.promise);
    await service.updateSettings({agentId:"main",autoFocus:true});remember("a","private batch");
    const run=await service.refresh(store.state().version);await wait(()=>call.mock.calls.length===1);
    const change=service.updateSettings({agentId:"other"});
    await wait(()=>call.mock.calls[0]![1].signal.aborted);
    expect(pendingFocus()).toEqual(["private batch"]);
    held.resolve({text:'{"topics":["Rust"]}'});await change;
    expect(store.state()).toMatchObject({agentId:"other",autoFocus:true,focusTopics:[]});
    expect(store.run(run.id)?.status).toBe("cancelled");expect(admissions).toEqual([]);
});

it("saves an enabled empty-interest plan without a clock or model run, survives restart, then schedules only after interests are set",async()=>{
    const custom = "Search English primary source release notes for a fixture topic.";
    await service.updateSettings({agentId:"main",enabled:true,times:["08:00","12:00"],model:"faux/faux-2",researchPrompt:custom});
    expect(store.state()).toMatchObject({enabled:true,interests:"",agentId:"main",model:"faux/faux-2",times:["08:00","12:00"],nextRunAt:null,clockSessionId:null,sessionId:null,researchPrompt:custom});
    expect((await service.status(true)).blockedReason).toBe("Choose interests or enable a source before the plan can run.");
    await expect(service.refresh(store.state().version)).rejects.toThrow("Choose interests or enable a source before updating.");
    expect(await tasks()).toEqual([]);
    await close();now=deadline+1000;await open();
    expect(store.state()).toMatchObject({enabled:true,nextRunAt:null,clockSessionId:null,researchPrompt:custom});
    expect(await tasks()).toEqual([]);expect(admissions).toEqual([]);expect(modelCalls).toEqual([]);
    await service.updateSettings({interests:"fixture topic"});
    expect((await service.status(true)).blockedReason).toBeUndefined();
    await wait(()=>sleeping(deadline+4*hour));
    expect(admissions).toEqual([]);expect(modelCalls).toEqual([]);
    now=deadline+4*hour;
    await wait(()=>store.latest()?.status==="success");
    expect(admissions).toHaveLength(1);
    expect(modelCalls).toEqual(["faux-2","faux-2"]);
    expect(scheduledInputs[0]!.content).toContain(custom);
    expect(scheduledInputs[0]!.content).not.toContain(DEFAULT_RESEARCH_PROMPT);
    expect(scheduledInputs[0]!.content).toContain("Open promising original pages with feed_read");
    expect(scheduledInputs[0]!.content).toContain("Submit exactly one feed_submit batch");
    expect(scheduledInputs[0]!.content).toContain("short verbatim original quotes");
});

it("clearing interests pauses an existing enabled wake without changing the saved preference",async()=>{
    await enable();await wait(()=>sleeping(deadline));
    const prior=store.state();
    await service.updateSettings({interests:""});
    expect(store.state()).toMatchObject({enabled:true,interests:"",nextRunAt:null});
    await wait(async()=>(await tasks()).every(t=>t.state.status==="terminal"));
    now=deadline+1000;
    await service.scheduled(prior.clockSessionId!,prior.scheduleId,now);
    expect(admissions).toEqual([]);expect(modelCalls).toEqual([]);
    await close();await open();
    expect(store.state()).toMatchObject({enabled:true,interests:"",nextRunAt:null});
    expect((await tasks()).every(t=>t.state.status==="terminal")).toBe(true);
    await service.updateSettings({interests:"fixture topic"});
    await wait(()=>sleeping(deadline+day));
    expect(admissions).toEqual([]);
});

it("restores one sleeping native wake and publishes once, then sleeps at the next calendar deadline",async()=>{
    await service.updateSettings({agentId:"main",interests:"渲染工程",enabled:true,model:"faux/faux-1"});
    await wait(()=>sleeping(deadline));
    const original=(await tasks())[0]!.id;
    await close();await open();
    await wait(()=>sleeping(deadline));
    expect((await tasks())[0]!.id).toBe(original);
    expect(admissions).toEqual([]);
    now=deadline;
    await wait(()=>sleeping(deadline+day));
    expect(admissions).toHaveLength(1);
    expect(scheduledInputs).toEqual([expect.objectContaining({requestId:admissions[0],model:{provider:"faux",modelId:"faux-1"},
        source:{kind:"schedule",id:admissions[0],title:"动态"}})]);
    const researchPrompt = scheduledInputs[0]!.content;
    expect(researchPrompt).toContain("every search query in English only");
    expect(researchPrompt).toContain("never use Chinese search keywords");
    expect(researchPrompt).toContain("actively search GitHub");
    expect(researchPrompt).toContain("Releases, changelog, README and official documentation");
    expect(researchPrompt).toContain("do not force an unrelated GitHub result");
    expect(researchPrompt).toContain("avoid repeated or near-identical searches");
    expect(researchPrompt).toContain("cross-check dates, versions and practical relevance");
    expect(researchPrompt).toContain("Open promising original pages with feed_read");
    expect(researchPrompt.toLowerCase()).toContain("search snippets are not proof");
    expect(researchPrompt).toContain("concise Chinese title, summary and reason");
    expect(researchPrompt).toContain("For each candidate include tags");
    expect(researchPrompt).toContain("short verbatim original quotes");
    expect(store.latest()?.status,JSON.stringify(store.latest())).toBe("success");
    const [post]=store.posts(5).posts;
    expect(post.tags).toEqual(["渲染","GPU"]);
    await close();await open();
    const app=createFeedRoutes(service),headers={"x-fixture":"owner"};
    expect((await (await app.request("/posts",{headers})).json()).payload.posts).toEqual([post]);
    const saved=await app.request(`/posts/${post.id}/favorite`,{method:"PUT",headers,body:JSON.stringify({favorite:true})});
    expect((await saved.json()).payload.post).toEqual({...post,favorite:true});
    await service.updateSettings({enabled:false});
    now+=day;
    await wait(async()=>(await tasks()).every(t=>t.state.status==="terminal"));
    expect(admissions).toHaveLength(1);
});

it("keeps an unstamped pre-upgrade root for manual cleanup when the next schedule binds a dedicated root",async()=>{
    await enable();
    const old=await service.ensureBound();
    scheduledRoots.delete(old);
    const deleted=vi.spyOn(ctx.sessions,"delete");
    try{
        now=deadline;
        await wait(()=>sleeping(deadline+day));
        expect(store.state().sessionId).not.toBe(old);
        expect(origins.has(old)).toBe(true);
        expect(deleted).not.toHaveBeenCalled();
            expect(scheduledInputs).toHaveLength(1);
    }finally{deleted.mockRestore();}
});

it("rejects a stale manual confirmation before a native run, using the already existing settings version",async()=>{
    await service.updateSettings({agentId:"main",interests:"fixture topic",enabled:false});
    const confirmed=store.state().version;
    await service.updateSettings({researchPrompt:"Use a different fixture strategy."});
    expect(store.state().version).not.toBe(confirmed);
    const app=createFeedRoutes(service);
    const request=(version:number)=>app.request("/refresh",{method:"POST",headers:{"x-fixture":"owner","content-type":"application/json"},body:JSON.stringify({version})});
    const stale=await request(confirmed);expect(stale.status).toBe(400);expect(await stale.text()).toContain("Feed settings changed; confirm again.");
    expect(store.runs()).toEqual([]);expect(admissions).toEqual([]);expect(modelCalls).toEqual([]);
    const accepted=await request(store.state().version);expect(accepted.status).toBe(200);const run=(await accepted.json()).payload.run;
    await wait(()=>store.run(run.id)?.status==="success");
    expect(admissions).toEqual([run.id]);
});
it("does not list ordinary sessions or inject their titles into research",async()=>{
    await enable();
    const first=await service.refresh(store.state().version);
    await wait(()=>store.run(first.id)?.status==="success");
    const prompt=scheduledInputs[0]!.content;
    expect(ctx.sessions.list).not.toHaveBeenCalled();
    expect(prompt).not.toContain("Unity URP VFX current task");
    expect(prompt).toContain("kind resource");
    expect(prompt).toContain("supported environment/version");
});
it("re-reads AI lists on manual and scheduled runs without search, deduplicating published links rather than skipping the page",async()=>{
    disabled="fixture-search-provider";
    await service.updateSettings({agentId:"main",sources:[ranking,{...ranking,id:"ignored",target:"https://example.org/ignored",enabled:false}],enabled:true});
    await wait(()=>sleeping(deadline));
    chartEntry="old-engine";
    const first=await service.refresh(store.state().version);
    await wait(()=>store.run(first.id)?.status==="success");
    expect(store.posts(10).posts[0]).toMatchObject({title:chartEntry,publishedAt:null,url:"https://example.org/old-engine"});
    chartEntry="new-engine";now=deadline;
    await wait(()=>store.latest()?.trigger==="scheduled"&&store.latest()?.status==="success");
    const repeated=await service.refresh(store.state().version);
    await wait(()=>store.run(repeated.id)?.status==="no-results");
    expect(pageReads).toEqual(["/ranking","/ranking","/ranking"]);
    expect(scheduledInputs).toHaveLength(3);
    for(const input of scheduledInputs)expect(input.content).toContain(ranking.instruction);
    expect(scheduledInputs[0].content).toContain("old-engine 123 stars today");
    expect(scheduledInputs[1].content).toContain("new-engine 123 stars today");
    expect(store.seenSourceKeys().size).toBe(0);
    expect(store.posts(10).posts).toHaveLength(2);
});
it("publishes verified tail contents but reports a truncated source as partial even when the model claims completion",async()=>{
    disabled="fixture-search-provider";chartEntry="tail-project";
    await service.updateSettings({agentId:"main",sources:[{...ranking,target:"https://example.org/longranking"}]});
    const run=await service.refresh(store.state().version);
    await wait(()=>store.run(run.id)?.status==="partial");
    expect(store.posts(10).posts[0]).toMatchObject({url:"https://example.org/tail-project",kind:"observation"});
    expect(scheduledInputs[0].content).toContain('"truncated":true');
    expect(store.state().sources[0].lastSuccessAt).not.toBeNull();
});
it("does not invoke a model or another collector when the only AI source fails",async()=>{
    await service.updateSettings({agentId:"main",sources:[{...ranking,target:"https://example.org/failure.xml"}]});
    const run=await service.refresh(store.state().version);
    await wait(()=>store.run(run.id)?.status==="failed");
    expect(pageReads).toEqual(["/failure.xml"]);expect(modelCalls).toEqual([]);
    expect(store.state().sources[0].lastSuccessAt).toBeNull();
});
it("reports real source fetch success before AI research finishes, even when the research batch is capped",async()=>{
    const sources=["many","empty","failure"].map(id=>({id,name:id,kind:"rss",target:`https://example.org/${id}.xml`,enabled:true,lastSuccessAt:null}));
    await service.updateSettings({agentId:"main",interests:"fixture topic",sources});
    holdReceipt=Promise.withResolvers<void>();
    const app=createFeedRoutes(service),run=await service.refresh(store.state().version);
    await wait(()=>store.staged(run.id)!==null);
    const status=await app.request("/status",{headers:{"x-fixture":"owner"}});
    expect(status.status).toBe(200);
    expect((await status.json()).payload.settings.sources.map((s:{lastSuccessAt:number|null})=>s.lastSuccessAt)).toEqual([now,now,null]);
    expect(store.run(run.id)?.sourceBatch).toMatchObject({successfulSourceIds:["many","empty"],failed:2});
    expect(store.run(run.id)?.sourceBatch?.items).toHaveLength(40);
    expect(store.seenSourceKeys().size).toBe(0);
    holdReceipt.resolve();
    await wait(()=>store.run(run.id)?.status==="partial");
    expect(store.seenSourceKeys().size).toBe(40);
    expect(store.state().sources.map(s=>s.lastSuccessAt)).toEqual([now,now,null]);
});
it("shares a manual refresh that is still in flight at the deadline and advances that slot",async()=>{
    await enable();await wait(()=>sleeping(deadline));
    holdReceipt=Promise.withResolvers<void>();
    const run=await service.refresh(store.state().version);
    expect((await service.refresh(store.state().version)).id).toBe(run.id);
    await wait(()=>store.staged(run.id)!==null);
    now=deadline;
    await wait(()=>store.state().nextRunAt===deadline+day);
    holdReceipt.resolve();
    await wait(()=>sleeping(deadline+day));
    expect(admissions).toEqual([run.id]);
    expect(store.runs()).toHaveLength(1);
});

it("a manual refresh can claim an already-due slot before the native wake gets CPU",async()=>{
    const s=store.saveSettings({sources:[],agentId:"main",interests:"a topic",enabled:true,researchPrompt:DEFAULT_RESEARCH_PROMPT,times:["08:00"],timeZone:"Asia/Shanghai",maxPosts:8,researchTimeoutMinutes:5,focusExcludedAgents:[]},deadline).state;
    expect(s.sessionId).toBeNull();
    now=deadline;
    const run=await service.refresh(store.state().version);
    await wait(()=>store.latest()?.status==="success");
    expect(store.state().nextRunAt).toBe(deadline+day);
    expect(admissions).toEqual([run.id]);
});

it("permissions lost before the deadline pause the plan, and the owner can save it disabled",async()=>{
    await enable();await wait(()=>sleeping(deadline));
    disabled="fixture-search-provider";
    expect(await service.agents()).toEqual([{id:"main",name:"Example",searchAvailable:false},{id:"other",name:"Example",searchAvailable:true}]);
    now=deadline;
    await wait(async()=>(await tasks()).every(t=>t.state.status==="terminal"));
    expect(store.state()).toMatchObject({enabled:false,agentId:"main",nextRunAt:null});
    expect(admissions).toEqual([]);
    await service.updateSettings({agentId:"main",enabled:false,interests:"still a topic"});
    expect(store.state().interests).toBe("still a topic");
});

it("restores the inherited host default after a manual override on the same native research root",async()=>{
    await service.updateSettings({agentId:"main",interests:"topic",enabled:false,model:"faux/faux-2"});
    const first=await service.refresh(store.state().version);
    await wait(()=>store.run(first.id)?.status==="success");
    expect(scheduledInputs[0]).toMatchObject({source:{kind:"manual"},model:{provider:"faux",modelId:"faux-2"}});
    expect(modelCalls).toEqual(["faux-2","faux-2"]);
    const root=store.state().sessionId;
    modelCalls=[];
    await service.updateSettings({model:null});
    const second=await service.refresh(store.state().version);
    await wait(()=>["success","no-results"].includes(store.run(second.id)?.status??""));
    expect(store.state().sessionId).toBe(root);
    expect(scheduledInputs[1]).toMatchObject({source:{kind:"manual"},model:{provider:"faux",modelId:"faux-1"}});
    expect(modelCalls).toEqual(["faux-1","faux-1"]);
});

it("restores the inherited host default after a scheduled override on the same native research root",async()=>{
    await enable();
    await service.updateSettings({model:"faux/faux-2"});
    await wait(()=>sleeping(deadline));
    now=deadline;
    await wait(()=>sleeping(deadline+day));
    expect(scheduledInputs[0]?.model).toEqual({provider:"faux",modelId:"faux-2"});
    expect(modelCalls).toEqual(["faux-2","faux-2"]);
    const root=store.state().sessionId;
    modelCalls=[];
    await service.updateSettings({model:null});
    now=deadline+day;
    await wait(()=>sleeping(deadline+2*day));
    expect(store.state().sessionId).toBe(root);
    expect(scheduledInputs[1]?.model).toEqual({provider:"faux",modelId:"faux-1"});
    expect(modelCalls).toEqual(["faux-1","faux-1"]);
});
it("settles a cancelled old run before refreshing new interests",async()=>{
    await enable();
    holdReceipt=Promise.withResolvers<void>();
    const old=await service.refresh(store.state().version);
    await wait(()=>store.staged(old.id)!==null);
    await service.updateSettings({interests:"a different topic"});
    const next=await service.refresh(store.state().version);
    await wait(()=>store.run(next.id)?.status==="success");
    expect(next.id).not.toBe(old.id);
    expect(store.run(old.id)?.status).toBe("cancelled");
    expect(admissions).toEqual([old.id,next.id]);
    expect(store.posts(5).posts).toHaveLength(1);
});

it("does not restart an unsubmitted manual refresh even if it is the same day",async()=>{
    await service.updateSettings({agentId:"main",interests:"manual only"});
    const sessionId=await service.ensureBound(),s=store.state(),id="feed:abandoned-manual";
    store.claim({id,expectedVersion:s.version,sessionId,agentId:"main",trigger:"manual",now,originalRunAt:null,nextRunAt:null});
    await close();now+=1000;await open();
    await wait(()=>store.run(id)?.status==="failed");
    expect(admissions).toEqual([]);
});

it("settles an already completed native receipt after restarting without another admission",async()=>{
    await enable();await wait(()=>sleeping(deadline));
    await service.ensureBound();const s=store.state(),id="feed:already-completed";
    store.claim({id,expectedVersion:s.version,sessionId:s.sessionId!,agentId:"main",trigger:"manual",now,originalRunAt:null,nextRunAt:s.nextRunAt});
    store.markRunning(id);
    const identity=(await ctx.sessions.getScheduledInputIdentity(s.sessionId!,id))!;
    await ctx.sessions.submitScheduledInput(s.sessionId!,{...identity,source:{kind:"manual",title:"fixture",id},content:"test research"},()=>true);
    await ctx.sessions.waitScheduledInput(s.sessionId!,identity);admissions=[];
    await close();await open();
    await wait(()=>store.latest()?.status==="success");
    expect(admissions).toEqual([]);
    expect(store.runs()).toHaveLength(1);
    expect(store.posts(5).posts[0]?.tags).toEqual(["渲染","GPU"]);
});

it("does not consume today's daily slot while settling a previously completed manual receipt",async()=>{
    await enable();await wait(()=>sleeping(deadline));
    await service.ensureBound();const s=store.state(),id="feed:manual-before-deadline";
    store.claim({id,expectedVersion:s.version,sessionId:s.sessionId!,agentId:"main",trigger:"manual",now,originalRunAt:null,nextRunAt:deadline});
    store.markRunning(id);
    const identity=(await ctx.sessions.getScheduledInputIdentity(s.sessionId!,id))!;
    await ctx.sessions.submitScheduledInput(s.sessionId!,{...identity,source:{kind:"manual",title:"fixture",id},content:"test research"},()=>true);
    await ctx.sessions.waitScheduledInput(s.sessionId!,identity);admissions=[];
    await close();now=deadline+1000;
    holdReceipt=Promise.withResolvers<void>();
    await open();
    await wait(async()=>(await tasks()).some(t=>t.state.status==="running"));
    expect(store.state().nextRunAt).toBe(deadline);
    holdReceipt.resolve();
    await wait(()=>store.run(id)?.status==="success");
    await wait(async()=>(await tasks()).every(t=>t.state.status!=="running"));
    now+=60_001;
    await wait(()=>sleeping(deadline+day));
    expect(admissions).toHaveLength(1);
    expect(store.runs()).toHaveLength(2);
});

it("closes an interrupted claim from yesterday without replaying it, then runs today's due slot once",async()=>{
    await enable();await wait(()=>sleeping(deadline));
    await service.ensureBound();const s=store.state(),id="feed:previous-day";
    store.claim({id,expectedVersion:s.version,sessionId:s.sessionId!,agentId:"main",trigger:"scheduled",now:deadline,originalRunAt:deadline,nextRunAt:deadline+day});
    await close();now=deadline+day+1000;await open();
    await wait(()=>sleeping(deadline+2*day));
    expect(store.run(id)).toMatchObject({status:"failed",message:expect.stringContaining("interrupted")});
    expect(admissions).toHaveLength(1);
    expect(admissions[0]).not.toBe(id);
});

const hour = 3_600_000;
const enableAt = (times: string[]) => service.updateSettings({ agentId: "main", interests: "渲染工程", enabled: true, times });

it("runs each deduplicated daily time once and sleeps at the next slot", async () => {
    await enableAt(["20:00", "08:00", "12:00", "08:00"]);
    expect((await service.status(true)).settings).toMatchObject({ times: ["08:00", "12:00", "20:00"] });
    await wait(() => sleeping(deadline));
    now = deadline;
    await wait(() => sleeping(deadline + 4 * hour));
    now = deadline + 4 * hour;
    await wait(() => sleeping(deadline + 12 * hour));
    now = deadline + 12 * hour;
    await wait(() => sleeping(deadline + day));
    expect(admissions).toHaveLength(3);
    expect(store.runs().filter(r => r.trigger === "scheduled")).toHaveLength(3);
    expect(store.runs().map(r => r.startedAt)).toEqual([deadline + 12 * hour, deadline + 4 * hour, deadline]);
});

it("coalesces slots crossed while a run is in flight and resumes at the following slot", async () => {
    await enableAt(["08:00", "12:00", "20:00"]);
    await wait(() => sleeping(deadline));
    now = deadline - 1000;
    holdReceipt = Promise.withResolvers<void>();
    const run = await service.refresh(store.state().version);
    await wait(() => store.staged(run.id) !== null);
    now = deadline;
    await wait(() => store.state().nextRunAt === deadline + 4 * hour);
    now = deadline + 4 * hour;
    await wait(() => store.state().nextRunAt === deadline + 12 * hour);
    holdReceipt.resolve();
    await wait(() => store.run(run.id)?.status === "success");
    await wait(() => sleeping(deadline + 12 * hour));
    expect(admissions).toEqual([run.id]);
    expect(store.runs()).toHaveLength(1);
    now = deadline + 12 * hour;
    await wait(() => sleeping(deadline + day));
    expect(admissions).toHaveLength(2);
    expect(store.runs().filter(r => r.trigger === "scheduled")).toHaveLength(1);
});

it("shares a manual refresh across the first of several slots and advances to the next one", async () => {
    await enableAt(["08:00", "12:00"]);
    await wait(() => sleeping(deadline));
    holdReceipt = Promise.withResolvers<void>();
    const run = await service.refresh(store.state().version);
    await wait(() => store.staged(run.id) !== null);
    now = deadline;
    await wait(() => store.state().nextRunAt === deadline + 4 * hour);
    holdReceipt.resolve();
    await wait(() => store.run(run.id)?.status === "success");
    await wait(() => sleeping(deadline + 4 * hour));
    expect(admissions).toEqual([run.id]);
    expect(store.runs()).toHaveLength(1);
    now = deadline + 4 * hour;
    await wait(() => sleeping(deadline + day));
    expect(admissions).toHaveLength(2);
    expect(store.runs().filter(r => r.trigger === "scheduled")).toHaveLength(1);
});

it("after a restart past several missed slots runs only the latest one on the same native task", async () => {
    await enableAt(["08:00", "12:00", "20:00"]);
    await wait(() => sleeping(deadline));
    const taskId = (await tasks())[0]!.id;
    await close();
    now = deadline + 13 * hour; // 21:00 in Shanghai: all three slots elapsed
    await open();
    await wait(() => sleeping(deadline + day));
    expect((await tasks())[0]!.id).toBe(taskId);
    expect(admissions).toHaveLength(1);
    const runs = store.runs().filter(r => r.trigger === "scheduled");
    expect(runs).toHaveLength(1);
    expect(runs[0]!.startedAt).toBe(deadline + 13 * hour);
});

it("does not replay already consumed slots after changing unrelated settings or the plan", async () => {
    await enableAt(["08:00", "12:00"]);
    await wait(() => sleeping(deadline));
    now = deadline;
    await wait(() => sleeping(deadline + 4 * hour));
    expect(admissions).toHaveLength(1);
    now = deadline + hour; // 09:00; the 08:00 slot is consumed
    await service.updateSettings({ maxPosts: 5 });
    expect(store.state().nextRunAt).toBe(deadline + 4 * hour);
    await wait(() => sleeping(deadline + 4 * hour));
    await service.updateSettings({ times: ["08:00", "12:00", "20:00"] });
    expect(store.state().nextRunAt).toBe(deadline + 4 * hour);
    await wait(() => sleeping(deadline + 4 * hour));
    await service.updateSettings({ times: ["07:00", "08:30"] });
    expect(store.state().nextRunAt).toBe(deadline + day - hour);
    await wait(() => sleeping(deadline + day - hour));
    expect(admissions).toHaveLength(1);
    expect(store.runs()).toHaveLength(1);
});

it("does not fire before the first slot of today when yesterday's pointer is overdue after restart", async () => {
    await enableAt(["08:00", "20:00"]);
    await wait(() => sleeping(deadline));
    await close();
    now = deadline + 18 * hour; // next day 02:00 in Shanghai, before the 08:00 slot
    await open();
    await wait(() => sleeping(deadline + day));
    expect(admissions).toEqual([]);
    expect(store.state().nextRunAt).toBe(deadline + day);
    expect(store.runs()).toHaveLength(0);
});

it("cleanup clears the research reference and retains only the same schedule wake anchor",async()=>{
    await enable();await wait(()=>sleeping(deadline));
    const anchor=store.state().clockSessionId,taskId=(await tasks())[0]!.id;
    expect(store.state().sessionId).toBeNull();
    const manual=await service.refresh(store.state().version);await wait(()=>store.run(manual.id)?.status==="success");
    const old=store.state().sessionId;
    const preview=await service.cleanupPreview();expect(preview.eligible).toEqual([{id:old,agentId:"main"}]);
    expect(await service.cleanup(preview.confirmation)).toMatchObject({removed:1,failed:0});
    expect(store.state()).toMatchObject({sessionId:null,bindingId:null,clockSessionId:anchor,nextRunAt:deadline});
    expect(origins.has(old!)).toBe(false);expect(origins.has(anchor!)).toBe(true);
    await wait(()=>sleeping(deadline));expect((await tasks())[0]!.id).toBe(taskId);
    now=deadline;await wait(()=>sleeping(deadline+day));
    expect(store.state().sessionId).not.toBe(old);expect(store.state().sessionId).not.toBeNull();
    expect(admissions).toHaveLength(2);expect(store.posts(5).posts).toHaveLength(1);
    await service.updateSettings({enabled:false});
    expect(store.state().clockSessionId).toBeNull();expect(origins.has(anchor!)).toBe(false);
});

it("rejects a submit from any unrelated conversation and refuses staged-only recovery",async()=>{
    await service.updateSettings({agentId:"main",interests:"topic"});
    const id=await service.ensureBound(),s=store.state(),claimId="feed:unsettled";
    store.claim({id:claimId,expectedVersion:s.version,sessionId:id,agentId:"main",trigger:"manual",now,originalRunAt:null,nextRunAt:null});
    await expect(service.submit({coverage:"complete",candidates:[]},{caller:"model",conversationId:99999} as never)).rejects.toThrow("not open for this conversation");
    expect(store.staged(claimId)).toBeNull();
    store.markRunning(claimId);store.stage(claimId,{coverage:"complete",candidates:[],rejected:0});
    await close();await open();await wait(()=>store.run(claimId)?.status==="failed");
    expect(admissions).toHaveLength(0);expect(store.posts(5).posts).toHaveLength(0);
});
it("clears retired clock and confirmed research ledger rows when the host says they are already missing",async()=>{
    await enable();await wait(()=>sleeping(deadline));
    const oldClock=store.state().clockSessionId!;
    const run=await service.refresh(store.state().version);await wait(()=>store.run(run.id)?.status==="success");
    const oldRoot=store.state().sessionId!;
    store.detach([oldRoot]);
    origins.delete(oldClock);origins.delete(oldRoot);
    const deleted=vi.spyOn(ctx.sessions,"delete");
    try{
        await service.updateSettings({enabled:false});
        expect(store.retiredClocks()).toHaveLength(0);
        await close();await open();
        expect(store.ownedSessions().find(row=>row.id===oldRoot)).toMatchObject({retired:true,cleanupPending:false});
        expect(deleted).not.toHaveBeenCalled();
    }finally{deleted.mockRestore();}
});

it("emits state-only events before research and a posts-changed event only after actual publication",async()=>{
    const events=vi.spyOn(ctx.events,"broadcast");
    try{
        await service.updateSettings({agentId:"main",interests:"fixture topic"});
        expect(events.mock.calls.every(([event]:any)=>event.data.postsChanged===false)).toBe(true);
        holdReceipt=Promise.withResolvers<void>();
        const run=await service.refresh(store.state().version);
        await wait(()=>store.staged(run.id)!==null);
        expect(events.mock.calls.every(([event]:any)=>event.data.postsChanged===false)).toBe(true);
        holdReceipt.resolve();
        await wait(()=>events.mock.calls.some(([event]:any)=>event.data.postsChanged===true));
        expect(store.run(run.id)?.status).toBe("success");
        expect(store.posts(5).posts).toHaveLength(1);
    }finally{holdReceipt?.resolve();events.mockRestore();}
});

it("retiring a clock by rebinding Agent never removes the normal or prior research root",async()=>{
    await enable();await wait(()=>sleeping(deadline));
    const mainClock=store.state().clockSessionId!;
    const run=await service.refresh(store.state().version);await wait(()=>store.run(run.id)?.status==="success");
    const previousResearch=store.state().sessionId!;
    await service.updateSettings({agentId:"other"});
    await wait(()=>sleeping(deadline));
    expect(store.state().sessionId).toBeNull();expect(store.state().clockSessionId?.startsWith("other-")).toBe(true);
    expect(origins.has(mainClock)).toBe(false);expect(origins.has(previousResearch)).toBe(true);
    expect(store.ownedSessions().find(row=>row.id===previousResearch)).toMatchObject({retired:true,cleanupPending:false});
    expect(store.retiredClocks()).toHaveLength(0);
});

it.each([5,12])("Feed hooks enforce the configured %s-minute budget and preserve ordinary calls",async(researchTimeoutMinutes)=>{
    await enable();await wait(()=>sleeping(deadline));
    const anchor=branch(store.state().clockSessionId!);
    const call=(name:string)=>({name,arguments:{query:"fixture"}} as never);
    expect(await service.gateTool(call("read"),{conversationId:9999,taskId:1} as never,CTX)).toBeUndefined();
    expect(await service.gateTool(call("fixture_search"),{conversationId:anchor,taskId:1} as never,CTX)).toHaveProperty("block");
    await service.updateSettings({researchTimeoutMinutes});
    const id=await service.ensureBound(),s=store.state();
    store.claim({id:"feed:budget",expectedVersion:s.version,sessionId:id,agentId:"main",trigger:"manual",now,originalRunAt:null,nextRunAt:s.nextRunAt});
    const api=(taskId:number,names=["fixture_search","alternate_search","feed_read","feed_submit"],ambiguous=false)=>({conversationId:branch(id),taskId,now:()=>now,agent:async()=>({
        tools:names.map(name=>({name,description:"Fixture tool",parameters:{}})),
        extensions:[{name:"fixture-search-provider",tools:names.filter(name=>name==="fixture_search"||name==="alternate_search").map(name=>({name}))},
            {name:"feed",tools:names.filter(name=>name.startsWith("feed_")).map(name=>({name}))},
            ...(ambiguous?[{name:"unrelated",tools:[{name:"fixture_search"},{name:"feed_submit"}]}]:[])],
    })} as never);
    expect(await service.gateTool(call("fixture_search"),api(99,undefined,true),CTX)).toHaveProperty("block");
    expect(await service.gateTool(call("feed_submit"),api(99,undefined,true),CTX)).toHaveProperty("block");
    expect(await service.gateTool({name:"fixture_search",arguments:{query:"\u6e38\u620f\u5f00\u53d1"}} as never,api(98),CTX)).toEqual({block:"Feed search queries must be in English"});
    for(let n=1;n<=6;n++)expect(await service.gateTool(call(n%2?"alternate_search":"fixture_search"),api(n),CTX)).toBeUndefined();
    expect(await service.gateTool(call("fixture_search"),api(6),CTX)).toBeUndefined();
    expect(await service.gateTool(call("alternate_search"),api(7),CTX)).toEqual({block:"Feed search budget exhausted"});
    const messages=[{role:"user",content:"Private old context"},{role:"assistant",content:[]},{role:"user",content:"Previously authorized manual task.\n\n[feed:research] feed:budget\nCurrent public task"}];
    await expect(service.gateGeneration(api(8,undefined,true),CTX,messages as never)).rejects.toThrow("Feed research tool scope");
    const projected=await service.gateGeneration(api(8),CTX,messages as never);
    expect(projected?.messages.slice(1)).toEqual(messages.slice(2));
    expect(projected?.messages[0]).toMatchObject({role:"system",toolsAdded:[{name:"fixture_search"},{name:"alternate_search"},{name:"feed_read"},{name:"feed_submit"}]});
    await expect(service.gateGeneration(api(8,["alternate_search","feed_read","feed_submit"]),CTX,messages as never)).resolves.toBeDefined();
    await expect(service.gateGeneration(api(8,["web_search","feed_read","feed_submit"]),CTX,messages as never)).rejects.toThrow("Feed research tool scope");
    await expect(service.gateGeneration(api(8),CTX,messages.slice(0,2) as never)).rejects.toThrow("Current Feed research input");
    expect(await service.gateTool(call("web_search"),api(8),CTX)).toHaveProperty("block");
    expect(await service.gateTool(call("web_fetch"),api(8),CTX)).toHaveProperty("block");
    expect(await service.gateTool(call("bash"),api(9),CTX)).toHaveProperty("block");
    now+=researchTimeoutMinutes*60_000-1;
    await expect(service.gateGeneration(api(11),CTX,messages as never)).resolves.toBeDefined();
    now+=1;
    expect(await service.gateTool(call("feed_read"),api(10),CTX)).toHaveProperty("block");
    await expect(service.gateGeneration(api(11),CTX)).rejects.toThrow("time budget");
});
it.each([5,12])("launch schedules the configured %s-minute wall-clock timeout",async(researchTimeoutMinutes)=>{
    await service.updateSettings({agentId:"main",interests:"fixture topic",researchTimeoutMinutes});
    holdReceipt=Promise.withResolvers<void>();
    const timer=vi.spyOn(globalThis,"setTimeout");
    try{
        const run=await service.refresh(store.state().version);
        expect(timer.mock.calls.some(([,delay])=>delay===researchTimeoutMinutes*60_000)).toBe(true);
        await wait(()=>store.staged(run.id)!==null);
        holdReceipt.resolve();
        await wait(()=>store.run(run.id)?.status==="success");
    }finally{timer.mockRestore();}
});
