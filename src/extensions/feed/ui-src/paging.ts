import type { FeedPost, PostPage } from "./api";

const PAGE_SIZE=20;

export function approachingFeedEnd(el: Pick<HTMLElement,"scrollTop"|"scrollHeight"|"clientHeight">, previousTop:number):boolean {
    return el.scrollTop>Math.max(0,previousTop) && el.clientHeight>0 && el.scrollHeight-el.clientHeight-el.scrollTop<=300;
}

// Same ordering as the server: latest collection time, then stable ID.
function newer(a:FeedPost,b:FeedPost):boolean{
    return a.collectedAt>b.collectedAt||(a.collectedAt===b.collectedAt&&a.id>b.id);
}
export function appendPosts(first:readonly FeedPost[],more:readonly FeedPost[]):FeedPost[]{
    const seen=new Set(first.map(p=>p.id));
    return [...first,...more.filter(p=>{
        if(seen.has(p.id))return false;
        seen.add(p.id);return true;
    })];
}
export async function reloadPostRange(previous:readonly FeedPost[],pending:readonly FeedPost[],fetchPage:(cursor:string|null)=>Promise<PostPage>,alive:()=>boolean):Promise<PostPage|undefined>{
    const oldest=previous.at(-1);
    const count=Math.max(PAGE_SIZE,previous.length+pending.length);
    let posts:FeedPost[]=[],nextCursor:string|null=null;
    do{
        if(!alive())return;
        const from:string|null=nextCursor;
        const page=await fetchPage(from);
        if(!alive())return;
        posts=appendPosts(posts,page.posts);
        nextCursor=page.nextCursor;
        // A refreshed leading page can contain entirely new posts. Continue
        // until the previous oldest position has been reached, even if deleted.
        if(!nextCursor)break;
        if(nextCursor===from||!page.posts.length)throw new Error("Invalid page continuation");
    }while(posts.length<count||!!oldest&&newer(posts.at(-1)!,oldest));
    return {posts,nextCursor};
}
export function partitionRefresh(fresh:FeedPost[],previous:readonly FeedPost[],hold:boolean):{posts:FeedPost[];pending:FeedPost[]}{
    const newest=previous[0];
    if(!hold||!newest)return {posts:fresh,pending:[]};
    const ids=new Set(previous.map(p=>p.id));
    if(!fresh.some(p=>ids.has(p.id)))return {posts:fresh,pending:[]};
    const pending=fresh.filter(p=>newer(p,newest));
    return {posts:fresh.filter(p=>!newer(p,newest)),pending};
}
