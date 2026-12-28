import { describe,expect,it,vi } from "vitest";
import type { ExtensionContext } from "@seedagent/sdk";
import { FeedStore } from "../../../src/extensions/feed/store.js";
import { FeedService } from "../../../src/extensions/feed/service.js";
import { createFeedRoutes } from "../../../src/extensions/feed/feed-routes.js";
import { verifySubmission } from "../../../src/extensions/feed/evidence.js";
import type { FeedSource,SourceItem } from "../../../src/extensions/feed/types.js";
const now=Date.parse("2026-12-27T08:00:00Z");
const source:FeedSource={id:"source-a",name:"Original feed",kind:"rss",target:"https://example.com/feed.xml",enabled:true,lastSuccessAt:null};
const other:FeedSource={...source,id:"source-b",target:"https://example.org/feed.xml"};
const item:SourceItem={sourceId:source.id,id:"stable-version",title:"Original release version 2",text:"Original release version 2 has measurable rendering gains.",url:"https://example.com/release",publishedAt:now-3600000,eventKey:"source-release-v2",eventRevision:"version 2",kind:"technical"};
const candidate={title:"Renderer v2",summary:"New rendering improvement",reason:"Useful technical release",source:"Example",url:item.url,kind:"technical",sourceItemId:source.id+":"+item.id,eventKey:"model invented event identity",proof:[{quote:"has measurable rendering gains"}]};
const failFetch=vi.fn(async()=>new Response(null,{status:404})) as typeof fetch;
function claim(store:FeedStore,id:string){const s=store.state();const r=store.claim({id,sessionId:"main-1",agentId:"main",expectedVersion:s.version,trigger:"manual",now,originalRunAt:null,nextRunAt:null});store.markRunning(r.id);return r;}
function fixture(){const s=new FeedStore(":memory:");s.saveSettings({...s.state(),sources:[source,other],agentId:"main"},null);s.bind("main-1","binding","main");return s;}
describe("Feed source batches",()=>{
    it("does not accept fabricated source identity, dates, proof or mismatched URLs; uses true source identity",async()=>{
        const ok=await verifySubmission({coverage:"complete",candidates:[candidate]},now,8,failFetch,undefined,[item]);
        expect(ok.rejected).toBe(0);expect(ok.candidates[0]).toMatchObject({eventKey:"sourcereleasev2",eventRevision:"version2",publishedAt:item.publishedAt,kind:"technical"});
        expect(failFetch).not.toHaveBeenCalled();
        for(const invalid of [{...candidate,sourceItemId:"invented"},{...candidate,sourceItemId:undefined},{...candidate,url:"https://example.com/elsewhere"},{...candidate,publishedAt:new Date(now).toISOString()},{...candidate,proof:[{quote:"Invented original evidence"}]}]){
            const result=await verifySubmission({coverage:"complete",candidates:[invalid]},now,8,failFetch,undefined,[item]);expect(result.rejected).toBe(1);
        }
    });
    it("does not pass off a syndicated RSS date as an external article's publication",async()=>{
        const syndicated={...item,feedUrl:"https://syndicator.example.org/feed.xml"};
        const original=(date:string)=>(async()=>new Response(`<meta property="article:published_time" content="${date}"><article>Original release version 2 has measurable rendering gains.</article>`,{headers:{"content-type":"text/html"}})) as typeof fetch;
        expect((await verifySubmission({coverage:"complete",candidates:[candidate]},now,8,original("2026-12-01T00:00:00Z"),undefined,[syndicated])).rejected).toBe(1);
        expect((await verifySubmission({coverage:"complete",candidates:[candidate]},now,8,original(new Date(item.publishedAt).toISOString()),undefined,[syndicated])).rejected).toBe(0);
        const unrelated=(async()=>new Response(`<meta property="article:published_time" content="${new Date(item.publishedAt).toISOString()}"><article>Original article does not contain the aggregator claim.</article>`,{headers:{"content-type":"text/html"}})) as typeof fetch;
        expect((await verifySubmission({coverage:"complete",candidates:[candidate]},now,8,unrelated,undefined,[syndicated])).rejected).toBe(1);
        const past={...item,feedUrl:"https://example.com/feed.xml",publishedAt:now-3*86400000};
        expect((await verifySubmission({coverage:"complete",candidates:[{...candidate,kind:"news"}]},now,8,failFetch,undefined,[past])).rejected).toBe(1);
        expect((await verifySubmission({coverage:"complete",candidates:[candidate]},now,8,failFetch,undefined,[past])).rejected).toBe(0);
    });
    it("uses the actual article identity, not a recent related article's date, and rejects conflicting unbound metadata",async()=>{
        const oldDate="2026-12-01T00:00:00Z",newDate=new Date(item.publishedAt).toISOString();
        const original=(linked:boolean)=>(async()=>new Response(`<script type="application/ld+json">${JSON.stringify({"@graph":[{"@type":"NewsArticle",...(linked?{url:item.url}:{}),datePublished:oldDate},{"@type":"NewsArticle",...(linked?{url:"https://example.com/related"}:{}),datePublished:newDate}]})}</script><article>${item.text}</article>`,{headers:{"content-type":"text/html"}})) as typeof fetch;
        const search={...candidate,sourceItemId:undefined,kind:"news",publishedAt:newDate,dateQuote:newDate};
        expect((await verifySubmission({coverage:"complete",candidates:[search]},now,8,original(true))).rejected).toBe(1);
        expect((await verifySubmission({coverage:"complete",candidates:[search]},now,8,original(false))).rejected).toBe(1);
    });
    it("records collection independently of research, retries unresearched items and avoids duplicate posts",async()=>{
        const s=fixture();try{
            const first=claim(s,"first");expect(s.recordSourceBatch(first.id,{items:[item],successfulSourceIds:[source.id],failed:1},now-1000)).toBe(true);
            expect(s.state().sources.map(source=>source.lastSuccessAt)).toEqual([now-1000,null]);
            s.stage(first.id,{coverage:"failed",message:"interrupted research",candidates:[],rejected:0});expect(s.publish(first.id,now)?.status).toBe("failed");
            expect(s.state().sources.map(source=>source.lastSuccessAt)).toEqual([now-1000,null]);expect(s.seenSourceKeys().size).toBe(0);
            const next=claim(s,"next");s.recordSourceBatch(next.id,{items:[item],successfulSourceIds:[source.id],failed:1},now);
            const verified=await verifySubmission({coverage:"complete",candidates:[candidate]},now,8,failFetch,undefined,[item]);
            s.stage(next.id,{...verified,sourcesResearched:true});expect(s.publish(next.id,now)?.status).toBe("partial");
            expect(s.state().sources.map(source=>source.lastSuccessAt)).toEqual([now,null]);expect(s.seenSourceKeys().has(source.id+":"+item.id)).toBe(true);expect(s.posts(10).posts).toHaveLength(1);
            expect(s.run(next.id)).not.toHaveProperty("sourceBatch");
            const overlap=claim(s,"overlap");const repeated={...item,sourceId:other.id};s.recordSourceBatch(overlap.id,{items:[repeated],successfulSourceIds:[other.id],failed:0},now);
            const again=await verifySubmission({coverage:"complete",candidates:[{...candidate,sourceItemId:other.id+":"+item.id}]},now,8,failFetch,undefined,[repeated]);
            s.stage(overlap.id,{...again,sourcesResearched:true});expect(s.publish(overlap.id,now)?.status).toBe("no-results");expect(s.posts(10).posts).toHaveLength(1);expect(s.seenSourceKeys().size).toBe(2);
        }finally{s.close();}
    });
    it("keeps more than 512 processed identities within the overlapping window instead of starving newer entries",()=>{
        const s=fixture();try{
            for(let batch=0;batch<14;batch++){
                const r=claim(s,"bulk-"+batch),items=Array.from({length:40},(_,i)=>({...item,id:`entry-${batch*40+i}`}));
                expect(s.recordSourceBatch(r.id,{items,successfulSourceIds:[source.id],failed:0},now)).toBe(true);
                s.stage(r.id,{coverage:"complete",candidates:[],rejected:0,sourcesResearched:true});s.publish(r.id,now);
            }
            expect(s.seenSourceKeys().size).toBe(560);expect(s.seenSourceKeys().has(source.id+":entry-0")).toBe(true);expect(s.seenSourceKeys().has(source.id+":entry-559")).toBe(true);
            const expired=claim(s,"expired");s.recordSourceBatch(expired.id,{items:[],successfulSourceIds:[source.id],failed:0},now);s.stage(expired.id,{coverage:"complete",candidates:[],rejected:0,sourcesResearched:true});s.publish(expired.id,now+9*86400000);expect(s.seenSourceKeys().size).toBe(0);
        }finally{s.close();}
    });
    it("does not migrate an obsolete settings document",()=>{
        const s=new FeedStore(":memory:");try{const {sources:_sources,sourceSeen:_seen,...old}=s.state();s.db.prepare("UPDATE settings SET state=? WHERE id=1").run(JSON.stringify(old));expect(()=>s.state()).toThrow("Unsupported Feed settings format");}finally{s.close();}
    });
    it("requires owner selection, previews sources and refuses stale source settings; never trusts client timestamps",async()=>{
        const store=fixture();
        const sourceDoc=`<?xml version="1.0"?><rss version="2.0"><channel><title>Example</title><item><title>Real original release</title><link>https://example.com/real</link><guid>real</guid><pubDate>${new Date(now-1000).toUTCString()}</pubDate><description>Original real article content for review.</description></item></channel></rss>`;
        const fetcher=vi.fn(async(raw:string|URL)=>String(raw)==="https://example.net/real.xml"?new Response(sourceDoc,{headers:{"content-type":"application/rss+xml"}}):new Response(null,{status:404})) as typeof fetch;
        const directCall=vi.fn(async()=>({text:JSON.stringify([{name:"Real",kind:"rss",target:"https://example.net/real.xml"},{name:"Invented",kind:"rss",target:"https://example.net/absent.xml"}])}));
        store.saveSettings({...store.state(),interests:"rendering"},null);
        const ctx={id:"feed",agents:{list:()=>["main"],load:()=>({name:"Main"}),getDisplayName:()=>"Main",isExtensionDisabled:()=>false},host:{authPrincipal:(request:Request)=>request.headers.get("x-role")==="owner"?{kind:"owner"}: {kind:"device"},isShuttingDown:()=>false,contracts:{resolveToolsForCapability:async()=>[],toolsForCapability:()=>[]}},models:{resolveModel:async()=>({type:"chat",model:{provider:"faux",id:"source-model"}}),directCall},events:{broadcast(){}},sessions:{}} as unknown as ExtensionContext;
        const service=new FeedService(ctx,store,()=>now,fetcher),app=createFeedRoutes(service);
        const req=(route:string,method:string,body:unknown,role="owner")=>app.request(route,{method,headers:{"content-type":"application/json","x-role":role},body:JSON.stringify(body)});
        try{
            expect((await req("/sources/recommend","POST",{},"device")).status).toBe(403);expect(directCall).not.toHaveBeenCalled();
            expect((await req("/sources/recommend","POST",{})).status).toBe(400);
            expect(store.state().sources).toEqual([source,other]);expect(directCall).not.toHaveBeenCalled();
            const suggested={...source,id:"real",name:"Real",target:"https://example.net/real.xml"};const preview=await (await req("/sources/preview","POST",{source:suggested})).json();expect(preview.payload.items).toHaveLength(1);expect(store.state().sources).toHaveLength(2);
            const version=store.state().version;expect((await req("/settings","PUT",{version,sources:[{...suggested,lastSuccessAt:now}]})).status).toBe(200);expect(store.state().sources[0]?.lastSuccessAt).toBeNull();
            expect((await req("/settings","PUT",{version,sources:[]})).status).toBe(400);expect(store.state().sources).toHaveLength(1);
        }finally{store.close();}
    });
    it("stores successful recommendation results separately from Feed publications, preserves them after failure and marks changed interests stale",()=>{
        const s=fixture();try{
            function recommend(id:string,at:number){const state=s.state(),r=s.claim({id,sessionId:"main-1",agentId:"main",expectedVersion:state.version,trigger:"recommend",now:at,originalRunAt:null,nextRunAt:null});s.markRunning(r.id);return r;}
            const before=s.state(),first=recommend("recommend-1",now),suggested={...source,id:"recommended",target:"https://example.org/recommended.xml"};
            expect(s.stage(first.id,{coverage:"complete",candidates:[],rejected:1,recommendations:[suggested]})).toBe(true);
            expect(s.publish(first.id,now)?.status).toBe("partial");expect(s.recommendationStatus()).toMatchObject({run:{id:first.id,status:"partial"},sources:[suggested],stale:false});
            expect(s.state()).toEqual(before);expect(s.latest()).toBeNull();expect(s.runs()).toHaveLength(0);expect(s.posts(10).posts).toHaveLength(0);
            const failed=recommend("recommend-2",now+1);s.fail(failed.id,"search unavailable");
            expect(s.recommendationStatus()).toMatchObject({run:{id:failed.id,status:"failed"},sources:[suggested],stale:false});
            const late=recommend("recommend-3",now+2);s.saveSettings({...s.state(),interests:"new interests"},null);
            expect(s.stage(late.id,{coverage:"complete",candidates:[],rejected:0,recommendations:[]})).toBe(false);
            expect(s.recommendationStatus()).toMatchObject({run:{id:late.id,status:"cancelled"},sources:[suggested],stale:true});
        }finally{s.close();}
    });
});
