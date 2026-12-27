import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe,it,expect,vi } from "vitest";
import { DEFAULT_RESEARCH_PROMPT, FeedStore } from "../../../src/extensions/feed/store.js";
import { verifySubmission,publicHttpsUrl } from "../../../src/extensions/feed/evidence.js";
import { localDeadline,nextDeadline,normalizeTimes,dailyWindow,newsWindowStart } from "../../../src/extensions/feed/calendar.js";
import type { ExtensionContext } from "@seedagent/sdk";
import { FeedService } from "../../../src/extensions/feed/service.js";
import { createFeedRoutes } from "../../../src/extensions/feed/feed-routes.js";
import { fixtureImage } from "./fixture-image.js";
const now=Date.parse("2026-12-26T08:00:00Z"),start=now-1000;
const candidate={title:"New tool v2",summary:"Version 2 improves the renderer",reason:"Useful for graphics",source:"Example project",
    url:"https://example.com/release?utm_source=test",publishedAt:"2026-12-26",dateQuote:"Published 2026-12-26",eventKey:"example tool v2",eventRevision:"Version 2",kind:"news",
    proof:[{quote:"Version 2 improves the renderer"}]};
const body="Published 2026-12-26. Version 2 improves the renderer.", body3="Published 2026-12-26. Version 3 improves the renderer.";
const page=(text:string)=>async()=>new Response("<html><body>"+text+"</body></html>",{headers:{"content-type":"text/html"}});
function fixture(){
    const store=new FeedStore(":memory:");
    store.saveSettings({interests:"renderer",agentId:"main",researchPrompt:DEFAULT_RESEARCH_PROMPT,enabled:false,times:["08:00"],timeZone:"Asia/Shanghai",maxPosts:8},null);
    store.bind("main-1","b","main");return store;
}
function claim(store:FeedStore,id:string){
    const s=store.state();
        return store.claim({id,expectedVersion:s.version,sessionId:"main-1",agentId:"main",trigger:"manual",now:start,originalRunAt:null,nextRunAt:null});
}
describe("Feed independent evidence and store",()=>{
    it("refuses private/sensitive URLs and unverifiable quotes",async()=>{
        for(const url of ["http://example.com/a","https://127.0.0.1/","https://a:b@example.com/","https://foo.internal/a"])expect(()=>publicHttpsUrl(url)).toThrow();
        const r=await verifySubmission({coverage:"complete",candidates:[candidate]},now,8,page(body));
        expect(r.rejected).toBe(0);expect(r.candidates[0]?.url).toBe("https://example.com/release");
        expect((await verifySubmission({coverage:"complete",candidates:[{...candidate,proof:[{quote:"Fabricated source sentence"}]}]},now,8,page(body))).rejected).toBe(1);
        expect((await verifySubmission({coverage:"complete",candidates:[candidate]},now,8,page(""))).rejected).toBe(1);
    });
    it("requires real calendar dates and never invents precision from a date-only quote",async()=>{
        const dated=await verifySubmission({coverage:"complete",candidates:[{...candidate,publishedAt:"2026-12-26T05:30:00Z"}]},now,8,page(body));
        expect(dated.candidates[0]).toMatchObject({dateOnly:true,publishedAt:Date.parse("2026-12-26")});
        const exact=await verifySubmission({coverage:"complete",candidates:[{...candidate,publishedAt:"2026-12-26T05:30:00Z",dateQuote:"Published 2026-12-26T05:30:00Z"}]},now,8,page("Published 2026-12-26T05:30:00Z. Version 2 improves the renderer."));
        expect(exact.candidates[0]).toMatchObject({dateOnly:false,publishedAt:Date.parse("2026-12-26T05:30:00Z")});
        const invalid=await verifySubmission({coverage:"complete",candidates:[{...candidate,publishedAt:"2026-02-30",dateQuote:"Published 2026-02-30"}]},now,8,page("Published 2026-02-30. Version 2 improves the renderer."));
        expect(invalid.rejected).toBe(1);
    });
    it("uses the selected natural day for date-only news and exact instants for timed news",async()=>{
        const s=fixture();
        try{
            const at=Date.parse("2026-12-27T01:00:00Z");
            s.saveSettings({...s.state(),interests:"from 2026-12-27"},null);
            const settings=s.state();
            const run=s.claim({id:"date-boundary",expectedVersion:settings.version,sessionId:"main-1",agentId:"main",trigger:"manual",now:at,originalRunAt:null,nextRunAt:null});
            const dated=(suffix:string,publishedAt:string)=>({
                ...candidate,title:suffix,eventKey:"release "+suffix,url:"https://example.com/"+suffix,publishedAt,
                dateQuote:"Published "+publishedAt
            });
            const verified=await verifySubmission({coverage:"complete",candidates:[
                dated("old-date","2026-12-26"),
                dated("today-date","2026-12-27"),
                dated("old-timed","2026-12-26T23:59:59+08:00"),
                dated("today-timed","2026-12-27T00:00:00+08:00")
            ]},at,8,page("Published 2026-12-26. Published 2026-12-27. Published 2026-12-26T23:59:59+08:00. Published 2026-12-27T00:00:00+08:00. Version 2 improves the renderer."));
            expect(verified.rejected).toBe(0);
            expect(s.stage(run.id,verified)).toBe(true);
            expect(s.publish(run.id,at)?.publishedCount).toBe(2);
            expect(s.posts(10).posts.map(p=>p.title).sort()).toEqual(["today-date","today-timed"]);
        }finally{s.close();}
    });
    it("stores the image URL the Agent submitted and serves it to an authenticated reader",async()=>{
        const store=fixture();
        const ctx={events:{broadcast(){}},host:{authPrincipal:(r:Request)=>r.headers.get("x-fixture")==="owner"?{kind:"owner"}:undefined}} as unknown as ExtensionContext;
        const app=createFeedRoutes(new FeedService(ctx,store));
        const headers={"x-fixture":"owner"};
        const html=(text:string)=>new Response(text,{headers:{"content-type":"text/html"}});
        const png=()=>new Response(new Uint8Array(Buffer.from(fixtureImage.base64,"base64")),{headers:{"content-type":"image/png"}});
        const fetcher=(image:()=>Response=png)=>(async(target:string|URL)=>/\.png$/.test(String(target))?image():html(body)) as typeof fetch;
        try{
            const second={...fixtureImage,sourceUrl:"https://cdn.example.net/second.png"};
            const input={coverage:"complete",candidates:[{...candidate,imageUrls:[fixtureImage.sourceUrl,second.sourceUrl]}]};
            // No image URL means no image; the feed never picks a picture itself.
            expect((await verifySubmission({coverage:"complete",candidates:[candidate]},now,8,fetcher())).candidates[0]).not.toHaveProperty("images");
            const verified=await verifySubmission(input,now,8,fetcher());
            expect(verified.rejected).toBe(0);
            expect(verified.candidates[0]?.images).toEqual([fixtureImage,second]);
            // A failed or non-image response keeps the text-only candidate.
            const broken=await verifySubmission(input,now,8,fetcher(()=>new Response("nope")));
            expect(broken.rejected).toBe(0);
            expect(broken.candidates[0]).not.toHaveProperty("images");
            const r=claim(store,"image");
            store.markRunning(r.id);
            expect(store.stage(r.id,verified)).toBe(true);
            expect(store.posts(10).posts).toHaveLength(0);
            expect(store.publish(r.id,now)?.status).toBe("success");
            const [post]=store.posts(10).posts;
            expect(post?.images).toEqual([{credit:"example.com"},{credit:"cdn.example.net"}]);
            expect(post).not.toHaveProperty("image");expect(post?.dateOnly).toBe(true);
            expect(JSON.stringify(post)).not.toContain(fixtureImage.sourceUrl);
            const path=`/posts/${post!.id}/images/0`;
            expect((await app.request(path)).status).toBe(401);
            expect((await app.request("/posts/missing/images/0",{headers})).status).toBe(404);
            expect((await app.request(`/posts/${post!.id}/images/2`,{headers})).status).toBe(404);
            expect((await app.request(`/posts/${post!.id}/images/x`,{headers})).status).toBe(400);
            const image=await app.request(`/posts/${post!.id}/images/0`,{headers});
            expect(image.headers.get("content-type")).toBe("image/png");
            expect(image.headers.get("x-content-type-options")).toBe("nosniff");
            expect(Buffer.from(await image.arrayBuffer()).toString("base64")).toBe(fixtureImage.base64);
            const image2=await app.request(`/posts/${post!.id}/images/1`,{headers});
            expect(Buffer.from(await image2.arrayBuffer()).toString("base64")).toBe(fixtureImage.base64);
            expect(store.favorite(post!.id,true)).toMatchObject({changed:true,post:{images:post?.images}});
            expect(store.favorite(post!.id,true).changed).toBe(false);
            expect((await app.request(`/posts/${post!.id}`,{method:"DELETE"})).status).toBe(401);
            expect((await app.request(`/posts/${post!.id}`,{method:"DELETE",headers})).status).toBe(200);
            expect(store.posts(10).posts).toHaveLength(0);
            expect((await app.request(`/posts/${post!.id}/images/0`,{headers})).status).toBe(404);
        }finally{store.close();}
    });
    it("verifies against the fetched original; exact claim settles once; dedupe, favorite and subsequent same URL revision",async()=>{
        const s=fixture();
        try{
            const first=claim(s,"r1");expect(claim(s,"r2").id).toBe(first.id);
            const v=await verifySubmission({coverage:"complete",candidates:[candidate]},now,8,page(body));
            expect(s.stage(first.id,v)).toBe(true);expect(s.stage(first.id,v)).toBe(false);expect(s.posts(10).posts).toEqual([]);
            expect(s.publish(first.id,now)?.publishedCount).toBe(1);expect(s.publish(first.id,now)?.publishedCount).toBe(1);
            const p=s.posts(10).posts[0]!;expect(s.favorite(p.id,true).post.favorite).toBe(true);expect(s.posts(10,undefined,true).posts).toHaveLength(1);
            const second=claim(s,"r2");s.stage(second.id,v);expect(s.publish(second.id,now)?.status).toBe("no-results");
            const third=claim(s,"r3");
            const changed={...candidate,eventKey:"example tool v3",eventRevision:"Version 3",title:"New tool v3",summary:"Version 3 improves the renderer",proof:[{quote:"Version 3 improves the renderer"}]};
            const v2=await verifySubmission({coverage:"complete",candidates:[changed]},now,8,page(body3));
            s.stage(third.id,v2);expect(s.publish(third.id,now)?.publishedCount).toBe(1);expect(s.posts(10).posts).toHaveLength(2);
        }finally{s.close();}
    });
    it("changing interests or cancel never publishes stale staged candidates; an empty complete batch is a no-result run",async()=>{
        const s=fixture();try{
            const r=claim(s,"r1"),v=await verifySubmission({coverage:"complete",candidates:[candidate]},now,8,page(body));s.stage(r.id,v);
            s.saveSettings({interests:"new topic",agentId:"main",researchPrompt:DEFAULT_RESEARCH_PROMPT,enabled:false,times:["08:00"],timeZone:"Asia/Shanghai",maxPosts:8},null);
            expect(s.publish(r.id,now)?.status).toBe("cancelled");expect(s.posts(10).posts).toHaveLength(0);
            const empty={coverage:"complete" as const,candidates:[],rejected:0};
            s.stage(claim(s,"r2").id,empty);expect(s.publish("r2",now)?.status).toBe("no-results");
            s.stage(claim(s,"r3").id,{coverage:"failed",candidates:[],rejected:0,message:"Search unavailable"});expect(s.publish("r3",now)?.status).toBe("failed");
        }finally{s.close();}
    });
    it("continues pagination after deleting the last post in a page, including identical collection times",async()=>{
        const s=fixture();
        try{
            const verified=await verifySubmission({coverage:"complete", candidates:[1,2,3,4].map(i=>({
                ...candidate,url:"https://example.com/release"+i,title:"Release "+i,eventKey:"release "+i
            }))},now,8,page(body));
            expect(verified.candidates).toHaveLength(4);
            const r=claim(s,"cursor");
            expect(s.stage(r.id,verified)).toBe(true);
            expect(s.publish(r.id,now)?.publishedCount).toBe(4);
            const expected=s.posts(10).posts;
            const first=s.posts(2);
            expect(first.posts).toEqual(expected.slice(0,2));
            expect(first.nextCursor).toBeTruthy();
            expect(s.deletePost(first.posts[1]!.id)).toBe(true);
            const next=s.posts(2,first.nextCursor!);
            expect(next.posts).toEqual(expected.slice(2));
            expect(next.nextCursor).toBeNull();
            expect(()=>s.posts(2,"invalid")).toThrow("Invalid cursor");
        }finally{s.close();}
    });
    it("uses the selected time zone for an explicit local starting date",()=>{
        const at=Date.parse("2026-12-27T01:00:00Z");
        expect(new Date(newsWindowStart(at,"Asia/Shanghai","from 2026-12-27",null)).toISOString()).toBe("2026-12-26T16:00:00.000Z");
        expect(newsWindowStart(at,"Asia/Shanghai","from 2026-02-30",null)).toBe(at-86400000);
        expect(new Date(newsWindowStart(at,"America/New_York","from 2026-12-26",null)).toISOString()).toBe("2026-12-26T05:00:00.000Z");
    });
    it("does not create or migrate the old single-image table",()=>{
        const dir=mkdtempSync(join(tmpdir(),"feed-images-")),file=join(dir,"feed.sqlite");
        let s=new FeedStore(file);
        try{
            expect(s.db.prepare("SELECT 1 FROM sqlite_master WHERE name='post_images'").get()).toBeUndefined();
            s.db.exec("CREATE TABLE post_images (post_id TEXT PRIMARY KEY,bytes BLOB NOT NULL)");
            s.db.prepare("INSERT INTO post_images VALUES('old',?)").run(Buffer.from([1,2,3]));
            s.close();s=new FeedStore(file);
            expect(Array.from(s.db.prepare("SELECT bytes FROM post_images WHERE post_id='old'").get()!.bytes as Uint8Array)).toEqual([1,2,3]);
            expect(s.image("old")).toBeUndefined();
        }finally{s.close();rmSync(dir,{recursive:true,force:true});}
    });
    it("schedules local calendar days across DST",()=>{
        expect(new Date(localDeadline(now,"Asia/Shanghai","08:00")).toISOString()).toBe("2026-12-26T00:00:00.000Z");
        expect(new Date(nextDeadline(now,"Asia/Shanghai",["08:00"])).toISOString()).toBe("2026-12-27T00:00:00.000Z");
        expect(new Date(nextDeadline(Date.parse("2026-03-07T14:00:00Z"),"America/New_York",["08:00"])).toISOString()).toBe("2026-03-08T12:00:00.000Z");
    });
    it("normalizes multiple daily times: sorted, deduplicated and validated",()=>{
        expect(normalizeTimes(["20:00","08:00","12:00","08:00"])).toEqual(["08:00","12:00","20:00"]);
        expect(normalizeTimes(["08:00"])).toEqual(["08:00"]);
        for(const bad of [[],["8:00"],["24:00"],["08:60"],["08:00",8],null,"08:00"])expect(()=>normalizeTimes(bad)).toThrow();
    });
    it("selects the latest elapsed slot and the next slot across days and DST",()=>{
        const zone="Asia/Shanghai",times=["08:00","12:00","20:00"],at=(s:string)=>Date.parse(s);
        expect(dailyWindow(at("2026-02-07T23:59:00Z"),zone,times)).toEqual({latest:null,next:at("2026-02-08T00:00:00Z")});
        expect(dailyWindow(at("2026-02-08T00:00:00Z"),zone,times)).toEqual({latest:at("2026-02-08T00:00:00Z"),next:at("2026-02-08T04:00:00Z")});
        expect(dailyWindow(at("2026-02-08T04:30:00Z"),zone,times)).toEqual({latest:at("2026-02-08T04:00:00Z"),next:at("2026-02-08T12:00:00Z")});
        expect(dailyWindow(at("2026-02-08T12:00:00Z"),zone,times)).toEqual({latest:at("2026-02-08T12:00:00Z"),next:at("2026-02-09T00:00:00Z")});
        expect(dailyWindow(at("2026-02-08T15:00:00Z"),zone,times)).toEqual({latest:at("2026-02-08T12:00:00Z"),next:at("2026-02-09T00:00:00Z")});
        // Fall fold: 01:30 happens twice; it resolves to the first instant and never re-fires at the second.
        const ny="America/New_York",fall=["01:30","08:00"];
        expect(new Date(localDeadline(at("2026-11-01T04:00:00Z"),ny,"01:30")).toISOString()).toBe("2026-11-01T05:30:00.000Z");
        expect(dailyWindow(at("2026-11-01T05:30:00Z"),ny,fall)).toEqual({latest:at("2026-11-01T05:30:00Z"),next:at("2026-11-01T13:00:00Z")});
        expect(dailyWindow(at("2026-11-01T06:30:00Z"),ny,fall)).toEqual({latest:at("2026-11-01T05:30:00Z"),next:at("2026-11-01T13:00:00Z")});
        // Spring gap: 02:00 and 02:30 do not exist and coalesce at 03:00 EDT (07:00Z).
        const spring=["02:00","02:30","08:00"];
        expect(new Date(localDeadline(at("2026-03-08T05:00:00Z"),ny,"02:30")).toISOString()).toBe("2026-03-08T07:00:00.000Z");
        expect(dailyWindow(at("2026-03-08T06:59:00Z"),ny,spring)).toEqual({latest:null,next:at("2026-03-08T07:00:00Z")});
        expect(dailyWindow(at("2026-03-08T07:00:00Z"),ny,spring)).toEqual({latest:at("2026-03-08T07:00:00Z"),next:at("2026-03-08T12:00:00Z")});
    });
    it("rejects a legacy settings format without rewriting the synthetic row",()=>{
        const s=new FeedStore(":memory:");
        try{
            const row=JSON.stringify({time:"09:15",scheduleId:"old"});
            s.db.prepare("UPDATE settings SET state=? WHERE id=1").run(row);
            expect(()=>s.state()).toThrow("Unsupported Feed settings format");
            expect(s.db.prepare("SELECT state FROM settings WHERE id=1").get()?.state).toBe(row);
        }finally{s.close();}
    });

});
