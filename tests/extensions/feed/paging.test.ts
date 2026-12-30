import { describe, expect, it } from "vitest";
import { appendPosts, approachingFeedEnd, partitionRefresh, reloadPostRange } from "../../../src/extensions/feed/ui-src/paging.js";
import type { FeedPost } from "../../../src/extensions/feed/ui-src/api.js";

const post=(n:number,favorite=true):FeedPost=>({ kind:"observation",id:String(n).padStart(4,"0"), collectedAt:n, title:"Test", summary:"Test",
    reason:"Test", source:"Test", url:"https://example.org", publishedAt:null, dateOnly:false, favorite });
const descending=(from:number,to:number)=>Array.from({length:from-to+1},(_,i)=>post(from-i));

it("prefetches only while moving down near the bottom of the Feed scroll container",()=>{
    const container={scrollHeight:2000,clientHeight:700,scrollTop:1000};
    expect(approachingFeedEnd(container,950)).toBe(true);
    expect(approachingFeedEnd({...container,scrollTop:999},950)).toBe(false);
    expect(approachingFeedEnd(container,1000)).toBe(false);
    expect(approachingFeedEnd(container,1100)).toBe(false);
    expect(approachingFeedEnd({...container,scrollHeight:700,scrollTop:0},-30)).toBe(false);
    expect(approachingFeedEnd({...container,scrollTop:1900,clientHeight:0},1100)).toBe(false);
});

describe("Feed authoritative refresh",()=>{
    it("re-fetches old pages after a deletion and retains new pending rows without stale posts",async()=>{
        const previous=descending(40,1);
        const server=[...descending(48,26),...descending(24,1)].map(p=>p.id===post(10).id?{...p,favorite:false}:p);
        const requested:Array<string|null>=[];
        const data=await reloadPostRange(previous,[],async cursor=>{
            requested.push(cursor);const from=cursor?Number(cursor):0;
            const posts=server.slice(from,from+20);
            return {posts,nextCursor:from+20<server.length?String(from+20):null};
        },()=>true);
        expect(requested).toEqual([null,"20","40"]);
        const next=partitionRefresh(data!.posts,previous,true);
        expect(next.pending.map(p=>p.id)).toEqual(descending(48,41).map(p=>p.id));
        expect(next.posts.some(p=>p.id===post(25).id)).toBe(false);
        expect(next.posts.find(p=>p.id===post(10).id)?.favorite).toBe(false);
        expect(appendPosts(next.pending,next.posts)).toEqual(server);
    });
    it("removes entries no longer on the favorite page and keeps opaque continuation",async()=>{
        const previous=descending(60,21),server=descending(60,1).filter(p=>p.id!==post(40).id&&p.id!==post(22).id);
        const data=await reloadPostRange(previous,[],async cursor=>{
            const from=cursor==="next"?20:0;
            return {posts:server.slice(from,from+20),nextCursor:from===0?"next":"remaining"};
        },()=>true);
        expect(data?.posts).toHaveLength(40);
        expect(data?.nextCursor).toBe("remaining");
        expect(data?.posts.some(p=>p.id===post(40).id||p.id===post(22).id)).toBe(false);
    });
    it("refreshes rather than retaining stale content when all shown posts disappear",()=>{
        expect(partitionRefresh([post(10)],[post(1)],true)).toEqual({posts:[post(10)],pending:[]});
    });
    it("does not apply a stale range after navigation or a filter change",async()=>{
        let current=true;
        const data=await reloadPostRange([post(1)],[],async()=>{current=false;return {posts:[post(1)],nextCursor:null};},()=>current);
        expect(data).toBeUndefined();
    });
});
