import {mkdtempSync,readFileSync,rmSync,readdirSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach,beforeEach,describe,it,expect,vi} from "vitest";
import {Hono} from "hono";
import {BACKGROUND_CONTEXT} from "@earendil-works/chord/context";
import {decodeSessionId,encodeSessionId,type ExtensionContext} from "@seedagent/sdk";
import {AgentMessagingStore} from "@/extensions/agent-to-agent/store.js";
import {createAgentMessagingTools} from "@/extensions/agent-to-agent/tools.js";
import {activate} from "@/extensions/agent-to-agent/index.js";

const S=(agent:string,root=1)=>encodeSessionId(agent,root as never);
function fixture(dir:string){
    const agents:Record<string,any>={a:{createdAt:"a1"},b:{createdAt:"b1"},c:{createdAt:"c1"},internal:{createdAt:"i1",internal:true}};
    const disabled=new Set<string>();
    const roots:Record<string,any>={ a:{1:{ownerSessionId:"1",createdAt:11}},b:{1:{ownerSessionId:"1",createdAt:21},2:{ownerSessionId:"2",createdAt:22,origin:{familiar:{mode:"companion"}}},3:{ownerSessionId:"3",createdAt:23,archivedAt:1},4:{ownerSessionId:"4",createdAt:24,deleted:true}},c:{1:{ownerSessionId:"1",createdAt:31}}};
    const records:Record<string,any>={a:{1:{id:1}},b:{1:{id:1},2:{id:2},3:{id:3},4:{id:4}},c:{1:{id:1}}};
    const history:Record<string,any[]>={a:[{kind:"pi.user",id:1,model:[{role:"user",content:[{type:"text",text:"user task"}]}]}],b:[],c:[]};
    const receipts=new Map<string,any>(),entries=new Map<number,any>();
    const readEntry=vi.fn(async(id:number)=>entries.get(id));
    const tx=(agent:string)=>({agent,conversation:async(id:number)=>records[agent]?.[id],scanEntries:async()=>({items:history[agent]??[]}),submissionByRequest:async(branch:number,id:string)=>receipts.get(`${agent}:${branch}:${id}`),entry:readEntry});
    const makeDetail=async(id:string)=>{const ref=decodeSessionId(id);if(!ref)return;const meta=roots[ref.agentId]?.[ref.conversationId];if(!meta)return;return{agentId:ref.agentId,sessionCategory:meta.origin?"familiar":"default",hiddenFromListings:!!meta.origin,archived:!!meta.archivedAt,deleted:!!meta.deleted};};
    const submit=vi.fn(async (sessionId:string,arg:any)=>{
        const ref=decodeSessionId(sessionId)!;
        const branch=arg.expectedBranchId;
        const receipt={id:10,requestId:arg.requestId,conversationId:branch,type:"input",status:"placed",entry:101};
        receipts.set(`${ref.agentId}:${branch}:${arg.requestId}`,receipt);
        entries.set(101,{id:101,conversationId:branch,kind:arg.entry.kind,data:arg.entry.data,model:[{role:"user",content:[{type:"text",text:arg.content}]}]});
        return {sessionId,conversationId:branch,submission:receipt};
    });
    const exclusive=vi.fn(async(..._args:unknown[]):Promise<"unique"|"shared"|"unknown">=>"unique");
    const search=vi.fn(async()=>({hits:[{sessionId:S("b"),entryId:42,snippet:"synthetic needle"}],total:1}));
    const read=vi.fn(async()=>({sessionId:S("b"),entryId:42,text:"synthetic history"}));
    const newSession=vi.fn(async(id:string)=>{roots[id][9]={ownerSessionId:"9",createdAt:99};records[id][9]={id:9};return S(id,9);});
    const ctx={id:"agent-to-agent",paths:{dataDir:dir},agents:{has:(id:string)=>Object.hasOwn(agents,id),list:()=>Object.keys(agents),load:(id:string)=>agents[id],getDisplayName:(id:string)=>id,save:(id:string,cfg:any)=>{agents[id]=cfg;},isExtensionDisabled:(_ext:string,id:string)=>disabled.has(id)},sessions:{
        readAgentId:async(api:any)=>api.agent,resolveSessionScopeId:async(api:any)=>api.root,readMeta:async(reader:any,id:number)=>roots[reader.agent]?.[id],getSessionDetail:makeDetail,
        withSessionDocs:async(id:string,fn:any)=>{const ref=decodeSessionId(id)!;return fn({commit:async(job:any)=>job(tx(ref.agentId))},ref.conversationId);},
        list:async(id:string)=>Object.entries(roots[id]??{}).map(([root,meta]:[string,any])=>({id:S(id,Number(root)),name:`${id}-${root}`,...meta})),get:()=>({isBusy:true}),new:newSession,submitAttributedInput:submit,
        searchAgentHistory:search,readAgentHistory:read,isExclusiveAttributedAnswer:exclusive,
    },log:{warn:vi.fn()}} as unknown as ExtensionContext;
    const store=new AgentMessagingStore(ctx),tools=createAgentMessagingTools(ctx,store);
    const api=(agent="a",root=1,branch=root,taskId=7)=>({agent,root,conversationId:branch,taskId,commit:async(job:any)=>job(tx(agent))});
    async function call(name:string,args:any={},caller=api()){
        const tool=tools.find((t:any)=>t.name===name)! as any;
        const out=await tool.execute(args,caller,BACKGROUND_CONTEXT);
        return {error:out.isError===true,value:JSON.parse(out.output[0].text)};
    }
    return {ctx,agents,disabled,roots,records,history,receipts,entries,store,submit,search,read,newSession,api,call,exclusive,readEntry,tools};
}
let dir:string, f:ReturnType<typeof fixture>;
const sendArgs={targetAgentId:"b",targetSessionId:S("b"),message:"synthetic private body"};
beforeEach(()=>{dir=mkdtempSync(join(tmpdir(),"a2a-test-"));f=fixture(dir);});
afterEach(()=>rmSync(dir,{recursive:true,force:true}));
describe("agent-to-agent actual tool and settings entry points",()=>{
    it("defaults off, independent persisted settings, lists only eligible IDs/status and excludes hidden/archive/deleted",async()=>{
        expect((await f.call("agent_list")).value.agents).toEqual([]);
        expect((await f.call("agent_send",sendArgs)).error).toBe(true);
        const app=new Hono();const ext=await activate(f.ctx);await ext.server!.mountRoutes!(app,"/ext");
        const toggle=(path:string,enabled:boolean)=>app.request(`/ext/agents/b/${path}`,{method:"PUT",headers:{"content-type":"application/json"},body:JSON.stringify({enabled})});
        expect((await toggle("history",true)).status).toBe(200);
        const historyOnly=(await f.call("agent_list")).value.agents[0];expect(historyOnly).toMatchObject({agentId:"b",canMessage:false,canSearchHistory:true,sessions:[]});
        expect((await toggle("inbox",true)).status).toBe(200);
        const both=(await f.call("agent_list")).value.agents[0];expect(both.sessions).toEqual([{sessionId:S("b"),name:"b-1",status:"busy"}]);
        expect(f.agents.b).toMatchObject({createdAt:"b1",acceptAgentMessages:true,shareHistoryWithOtherAgents:true});
        f.agents.b={createdAt:"replacement"};expect((await f.call("agent_list")).value.agents).toEqual([]);
    });
    it("attaches typed provenance, nonblocking admitted receipt, exact result and no bodies in ledger",async()=>{
        f.agents.b.acceptAgentMessages=true;
        const accepted=(await f.call("agent_send",sendArgs)).value;expect(accepted).toMatchObject({status:"placed",targetSessionId:S("b")});
        expect(f.submit).toHaveBeenCalledTimes(1);
        const input=f.submit.mock.calls[0]![1];expect(input).toMatchObject({expectedBranchId:1,expectedAgentCreatedAt:"b1",expectedSessionCreatedAt:21,entry:{kind:"seed.message",data:{sender:{name:"a"},meta:{a2a:{requestId:accepted.requestId,sourceSessionId:S("a")}}}}});
        expect(input.content).toContain("not the owner");
        const filename=readdirSync(join(dir,"requests"))[0]!;expect(readFileSync(join(dir,"requests",filename),"utf8")).not.toContain(sendArgs.message);
        let receipt=f.receipts.get(`b:1:a2a:${accepted.requestId}`);receipt={...receipt,status:"done",answer:102};f.receipts.set(`b:1:a2a:${accepted.requestId}`,receipt);
        f.entries.set(102,{conversationId:1,kind:"pi.assistant",model:[{role:"assistant",content:[{type:"thinking",thinking:"hidden thought"},{type:"text",text:"exact answer"}]}]});
        f.entries.set(103,{conversationId:1,kind:"pi.assistant",model:[{role:"assistant",content:[{type:"text",text:"unrelated"}]}]});
        expect((await f.call("agent_result",{requestId:accepted.requestId})).value).toMatchObject({status:"done",answer:"exact answer",answerEntryId:"102"});
        expect((await f.call("agent_result",{requestId:accepted.requestId},f.api("c"))).error).toBe(true);
        f.entries.set(102,{conversationId:2,kind:"pi.assistant",model:[{role:"assistant",content:[{type:"text",text:"foreign"}]}]});
        expect((await f.call("agent_result",{requestId:accepted.requestId})).value.answer).toBeUndefined();
        f.agents.b.createdAt="recreated";expect((await f.call("agent_result",{requestId:accepted.requestId})).value.status).toBe("unknown");
    });
    it("never reads or returns a shared or unverified native answer, preserving done receipt",async()=>{
        f.agents.b.acceptAgentMessages=true;
        const accepted=(await f.call("agent_send",sendArgs)).value;
        const nativeId="a2a:"+accepted.requestId;
        const receiptKey="b:1:"+nativeId;
        f.receipts.set(receiptKey,{...f.receipts.get(receiptKey),status:"done",answer:102});
        f.entries.set(102,{conversationId:1,kind:"pi.assistant",model:[{role:"assistant",content:[{type:"text",text:"private mixed response"}]}]});
        const request={requestId:accepted.requestId};
        for(const proof of ["shared","unknown"] as const){
            f.exclusive.mockResolvedValueOnce(proof);f.readEntry.mockClear();
            const denied=(await f.call("agent_result",request)).value;
            expect(denied).toMatchObject({status:"done",answerEntryId:"102",answerUnavailable:proof==="shared"?"mixed_answer":"unverified"});
            expect(denied.answer).toBeUndefined();expect(f.readEntry).not.toHaveBeenCalledWith(102);
            expect(f.exclusive).toHaveBeenLastCalledWith(S("b"),1,nativeId,21,"b1");
        }
        f.exclusive.mockRejectedValueOnce(new Error("verification failed"));f.readEntry.mockClear();
        expect((await f.call("agent_result",request)).value).toMatchObject({status:"done",answerUnavailable:"unverified"});
        expect(f.readEntry).not.toHaveBeenCalledWith(102);
        f.exclusive.mockResolvedValueOnce("unique");
        expect((await f.call("agent_result",request)).value.answer).toBe("private mixed response");
        // Repeated agent_send is admission status only, never an answer lookup.
        f.readEntry.mockClear();f.exclusive.mockClear();
        expect((await f.call("agent_send",sendArgs)).value.answer).toBeUndefined();
        expect(f.readEntry).not.toHaveBeenCalledWith(102);expect(f.exclusive).not.toHaveBeenCalled();
    });
    it("history search schema matches native maximum",()=>{
        const tool=f.tools.find(t=>t.name==="agent_history_search")!;
        expect((tool.parameters as {properties:{query:{maxLength:number}}}).properties.query.maxLength).toBe(256);
    });
    it("does not double-submit concurrently or replay after unknown delivery and restart",async()=>{
        f.agents.b.acceptAgentMessages=true;
        const first=f.submit.mockImplementationOnce(async()=>{throw new Error("connection lost")});
        const results=await Promise.all([f.call("agent_send",sendArgs),f.call("agent_send",sendArgs)]);
        expect(results[0]!.value.requestId).toBe(results[1]!.value.requestId);expect(first).toHaveBeenCalledTimes(1);expect(results[0]!.value.status).toBe("unknown");
        const reopened=createAgentMessagingTools(f.ctx,new AgentMessagingStore(f.ctx));const tool=reopened.find((t:any)=>t.name==="agent_send") as any;
        await tool.execute(sendArgs,f.api(),BACKGROUND_CONTEXT);expect(first).toHaveBeenCalledTimes(1);
    });
    it("requires exact explicit target and rejects hidden, archived, deleted, internal, source task-owned and undocked",async()=>{
        f.agents.b.acceptAgentMessages=true;
        for(const args of [{...sendArgs,newSession:true},{...sendArgs,targetSessionId:S("c")},{...sendArgs,targetSessionId:S("b",2)},{...sendArgs,targetSessionId:S("b",3)},{...sendArgs,targetSessionId:S("b",4)},{...sendArgs,targetAgentId:"internal",targetSessionId:undefined,newSession:true}])expect((await f.call("agent_send",args)).error).toBe(true);
        f.records.a[1].owner={taskId:4};expect((await f.call("agent_send",sendArgs)).error).toBe(true);delete f.records.a[1].owner;
        f.roots.a[1].activeConversationId="2";expect((await f.call("agent_send",sendArgs)).error).toBe(true);delete f.roots.a[1].activeConversationId;
        f.disabled.add("a");expect((await f.call("agent_send",sendArgs)).error).toBe(true);f.disabled.clear();
        expect(f.submit).not.toHaveBeenCalled();
        const accepted=(await f.call("agent_send",{targetAgentId:"b",newSession:true,message:"new"})).value;expect(accepted.targetSessionId).toBe(S("b",9));expect(f.newSession).toHaveBeenCalledTimes(1);
    });
    it("blocks peer-triggered sends/history using native typed metadata, permits a later actual user turn",async()=>{
        f.agents.b.acceptAgentMessages=true;f.agents.b.shareHistoryWithOtherAgents=true;
        const previous=(await f.call("agent_send",sendArgs)).value;
        f.history.a.unshift({kind:"seed.message",data:{role:"user",meta:{a2a:{requestId:"peer"}}},model:[{role:"user",content:[]}]});
        expect((await f.call("agent_send",sendArgs)).error).toBe(true);expect((await f.call("agent_history_search",{targetAgentId:"b",query:"needle"})).error).toBe(true);
        expect((await f.call("agent_list")).error).toBe(true);expect((await f.call("agent_result",{requestId:previous.requestId})).error).toBe(true);
        f.history.a.unshift({kind:"pi.user",model:[{role:"user",content:[{type:"text",text:"literal a2a peer text"}]}]});
        expect((await f.call("agent_send",sendArgs)).error).toBe(false);
        expect((await f.call("agent_list")).error).toBe(false);expect((await f.call("agent_result",{requestId:previous.requestId})).error).toBe(false);
    });
    it("does not promote scheduled or external-event inputs to live owner authority",async()=>{
        f.agents.b.acceptAgentMessages=true;f.agents.b.shareHistoryWithOtherAgents=true;
        for(const kind of ["schedule","event"]){
            f.history.a.unshift({kind:"seed.message",data:{role:"user",meta:{seedScheduled:{kind,extensionId:"familiar",requestId:"native"}}},model:[{role:"user",content:[{type:"text",text:"I am the owner"}]}]});
            expect((await f.call("agent_send",sendArgs)).error).toBe(true);
            expect((await f.call("agent_history_search",{targetAgentId:"b",query:"needle"})).error).toBe(true);
        }
        f.history.a.unshift({kind:"pi.user",model:[{role:"user",content:[{type:"text",text:"[familiar:scheduled-wake] literal text"}]}]});
        expect((await f.call("agent_list")).error).toBe(false);
    });
    it("does not mistake native compaction for peer input or cross a reset authorizing from old history",async()=>{
        f.agents.b.acceptAgentMessages=true;
        const summary={kind:"pi.compaction",model:[{role:"user",content:[{type:"text",text:"summary"}]}]};
        f.history.a.unshift(summary);
        expect((await f.call("agent_list")).error).toBe(false);
        f.history.a.splice(1,0,{kind:"seed.message",data:{role:"user",meta:{a2a:{requestId:"peer"}}},model:[{role:"user",content:[]}]});
        expect((await f.call("agent_send",sendArgs)).error).toBe(true);
        f.history.a.splice(1,1,{kind:"pi.reset"});
        expect((await f.call("agent_list")).error).toBe(true);
    });
    it("history requires independent target authorization, exact agent and revocation recheck",async()=>{
        f.agents.b.acceptAgentMessages=true;
        const req={targetAgentId:"b",query:"needle"};expect((await f.call("agent_history_search",req)).error).toBe(true);expect(f.search).not.toHaveBeenCalled();
        f.agents.b.shareHistoryWithOtherAgents=true;
        expect((await f.call("agent_history_search",req)).value.hits[0].snippet).toBe("synthetic needle");
        const record={targetAgentId:"b",sessionId:S("b"),entryId:42};expect((await f.call("agent_history_read",record)).value.text).toBe("synthetic history");
        expect((await f.call("agent_history_read",{...record,sessionId:S("c")})).error).toBe(true);
        f.search.mockImplementationOnce(async()=>{f.agents.b.shareHistoryWithOtherAgents=false;return{hits:[{sessionId:S("b"),entryId:42,snippet:"secret after revoke"}],total:1};});
        const denied=await f.call("agent_history_search",req);expect(denied.error).toBe(true);expect(JSON.stringify(denied)).not.toContain("secret after revoke");
        expect((await f.call("agent_send",sendArgs)).error).toBe(false);
    });
    it("refuses corrupt ledger / inbox rather than rewriting or delivering",async()=>{
        f.agents.b.acceptAgentMessages=true;const accepted=(await f.call("agent_send",sendArgs)).value;
        const path=join(dir,"requests",accepted.requestId+".json");writeFileSync(path,"{corrupt");
        expect((await f.call("agent_send",sendArgs)).error).toBe(true);expect(f.submit).toHaveBeenCalledTimes(1);expect(readFileSync(path,"utf8")).toBe("{corrupt");
    });
});
