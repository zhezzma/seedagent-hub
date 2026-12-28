import { describe, expect, it, vi } from "vitest";
import { collectSource, validateSource, verifySourceItem, fetchGitHubRelease, isGitHubReleaseUrl, sameRecommendationSource, distinctRecommendations } from "../../../src/extensions/feed/sources.js";
import { fetchArticleEvidence, fetchResearchArticle } from "../../../src/extensions/feed/article.js";
import type { FeedSource } from "../../../src/extensions/feed/types.js";

const now = Date.parse("2026-12-27T12:00:00Z");
const source = (kind: FeedSource["kind"], target: string): FeedSource => ({ id: "test", name: "Example", kind, target, enabled: true, lastSuccessAt: null });
const xml = (body: string) => new Response(body, { headers: { "Content-Type": "application/rss+xml" } });
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
const fetcher = (f: (url: URL) => Response | Promise<Response>): typeof fetch => vi.fn(async url => f(new URL(String(url)))) as unknown as typeof fetch;
const freshRelease = { id: 123, name: "New engine", tag_name: "v2.1", body: "Original release notes", draft: false, published_at: "2026-12-22T12:00:00Z", html_url: "https://github.com/owner/repo/releases/tag/v2.1" };

describe("Feed subscription sources", () => {
    it("deduplicates recommendation-only canonical identities and conservative same-provider query variants",()=>{
        const match=(kind:FeedSource["kind"],a:string,b:string)=>sameRecommendationSource(source(kind,a),source(kind,b));
        expect(match("github-releases","Owner/Project","https://github.com/OWNER/PROJECT/")).toBe(true);
        expect(match("github-releases","Owner/Project","Owner/Other")).toBe(false);
        expect(match("rss","https://EXAMPLE.org:443/feed.xml?topic=games&x=1#old","https://example.org/feed.xml?utm_source=test&x=1&topic=games")).toBe(true);
        expect(match("rss","https://example.org/feed.xml?topic=games","https://example.org/feed.xml?topic=music")).toBe(false);
        expect(match("rss","https://example.org/engine.xml","https://example.org/tool.xml")).toBe(false);
        expect(match("hn","game development tools","  TOOLS DEVELOPMENT GAMES ")).toBe(true);
        expect(match("hn","game development tools","free AI models")).toBe(false);
        expect(match("github-search","open source game engine Unity","open source game engine Godot")).toBe(false);
        expect(match("github-search","open source game engine development tools","open source game engine development tools mobile")).toBe(false);
        expect(match("github-search","language:TypeScript game engine","language:Rust game engine")).toBe(false);
        expect(match("github-search","language:TypeScript game engine"," LANGUAGE:typescript game engine ")).toBe(true);
        expect(match("github-search","game engine -unity","game engine unity")).toBe(false);
        const prior={...source("hn","game development tools"),enabled:false};
        const newTopic=source("hn","free AI models"),sameWords=source("hn","FREE AI MODELS"),otherProvider=source("github-search","free AI models");
        expect(distinctRecommendations([source("hn","development game tools"),newTopic,sameWords,otherProvider],[prior])).toEqual([newTopic,otherProvider]);
    });
    it("normalizes repo identity and checks source configuration", () => {
        expect(validateSource(source("github-releases", "https://github.com/Owner/Repo")).target).toBe("owner/repo");
        expect(() => validateSource(source("github-search", "游戏引擎"))).toThrow("English");
        expect(() => validateSource(source("hn", ""))).toThrow();
        expect(() => validateSource(source("rss", "http://news.example.com/rss"))).toThrow();
        expect(() => validateSource({ ...source("hn", "Unity"), lastSuccessAt: -1 })).toThrow();
        expect(() => validateSource(source("github-releases", "https://other.example.com/owner/repo"))).toThrow();
    });

    it("RSS only accepts genuine recent publication dates, decodes XML and deduplicates canonical URLs", async () => {
        const data = `<?xml version="1.0"?><rss version="2.0"><channel>
          <item><title>New &amp; relevant</title><link>https://news.example.com/article?utm_source=rss&amp;x=1</link><description><![CDATA[<p>Original article excerpt.</p>]]></description><pubDate>Sun, 27 Dec 2026 08:30:00 GMT</pubDate></item>
          <item><title>Duplicate</title><link>https://news.example.com/article?x=1</link><pubDate>Sun, 27 Dec 2026 08:30:00 GMT</pubDate></item>
          <item><title>Recent technical tutorial</title><link>https://news.example.com/tutorial</link><pubDate>Thu, 24 Dec 2026 00:00:00 GMT</pubDate></item>
          <item><title>Old</title><link>https://news.example.com/old</link><pubDate>Sat, 19 Dec 2026 00:00:00 GMT</pubDate></item>
          <item><title>No publication</title><link>https://news.example.com/no-date</link><date>2026-12-27T08:00:00Z</date></item>
          <item><title>Future</title><link>https://news.example.com/future</link><pubDate>2026-12-28T08:00:00Z</pubDate></item>
        </channel></rss>`;
        const get = fetcher(() => xml(data));
        const items = await collectSource(source("rss", "https://news.example.com/rss"), now, get);
        expect(items).toHaveLength(2);
        expect(items[1]).toMatchObject({url:"https://news.example.com/tutorial",feedUrl:"https://news.example.com/rss"});
        expect(items[0]).toMatchObject({ url: "https://news.example.com/article?x=1", title: "New & relevant", text: "New & relevant Original article excerpt.", publishedAt: Date.parse("2026-12-27T08:30:00Z"), kind: "news" });
        expect((await collectSource(source("rss", "https://news.example.com/rss"), now, get))[0]?.id).toBe(items[0]?.id);
    });

    it("Atom uses published, not updated, and resolves alternate links", async () => {
        const body = `<feed xmlns="http://www.w3.org/2005/Atom">
          <entry><title>First</title><published>2026-12-27T07:00:00+02:00</published><updated>2026-12-27T08:00:00Z</updated><link rel="self" href="/api/1"/><link rel="alternate" href="/story"/><summary>Exact source summary</summary></entry>
          <entry><title>Updated only</title><updated>2026-12-27T09:00:00Z</updated><link href="/updated"/></entry>
        </feed>`;
        const items = await collectSource(source("rss", "https://example.com/feed"), now, fetcher(() => xml(body)));
        expect(items).toHaveLength(1);
        expect(items[0]).toMatchObject({url:"https://example.com/story",publishedAt:Date.parse("2026-12-27T05:00:00Z")});
    });

    it("rejects malformed or oversized source retrieval and external XML declarations", async () => {
        const s = source("rss", "https://example.com/feed");
        for (const body of ["<rss><channel>", "<!DOCTYPE rss SYSTEM 'https://example.com/other'><rss/>", "<html>not a feed</html>"]) {
            await expect(collectSource(s, now, fetcher(() => xml(body)))).rejects.toThrow();
        }
        await expect(collectSource(s, now, fetcher(() => new Response("error", {status:503})))).rejects.toThrow();
        await expect(collectSource(s, now, fetcher(() => new Response("too large", {headers:{"Content-Length":"99999999"}})))).rejects.toThrow();
    });

    it("uses release published_at and deduplicates the same event across repo and search", async () => {
        const get = fetcher(u => u.pathname === "/search/repositories"
            ? json({ incomplete_results:false, items:[{full_name:"owner/repo",created_at:"2026-12-27T11:00:00Z",pushed_at:"2026-12-27T11:30:00Z"}] })
            : json([freshRelease, {...freshRelease,id:124,published_at:null,created_at:"2026-12-27T11:00:00Z"}, {...freshRelease,id:125,published_at:"2026-12-18T00:00:00Z",created_at:"2026-12-27T11:00:00Z"}]));
        const direct = await collectSource(source("github-releases","owner/repo"),now,get);
        const search = await collectSource(source("github-search","game engine"),now,get);
        expect(direct).toHaveLength(1);
        expect(search).toEqual(direct);
        expect(direct[0]).toMatchObject({id:"github-release-123",eventKey:"github-release-123",eventRevision:"v2.1",kind:"technical",publishedAt:Date.parse(freshRelease.published_at)});
    });

    it("verifies an exact searched GitHub release via its official tag endpoint, never created_at", async () => {
        expect(isGitHubReleaseUrl(freshRelease.html_url)).toBe(true);
        expect(isGitHubReleaseUrl("https://github.com/owner/repo")).toBe(false);
        expect(isGitHubReleaseUrl("https://other.example.com/owner/repo/releases/tag/v2.1")).toBe(false);
        const get = fetcher(u=>{
            expect(u.href).toBe("https://api.github.com/repos/owner/repo/releases/tags/v2.1");
            return json({...freshRelease,created_at:"2026-12-27T11:00:00Z"});
        });
        const result=await fetchGitHubRelease(freshRelease.html_url,get);
        expect(result).toMatchObject({eventKey:"github-release-123",eventRevision:"v2.1",publishedAt:Date.parse(freshRelease.published_at)});
        expect(await fetchGitHubRelease(freshRelease.html_url,fetcher(()=>json({...freshRelease,published_at:null,created_at:"2026-12-27T11:00:00Z"})))).toBeUndefined();
        expect(await fetchGitHubRelease(freshRelease.html_url,fetcher(()=>json({...freshRelease,html_url:"https://github.com/owner/repo/releases/tag/other"})))).toBeUndefined();
        expect(await fetchGitHubRelease("https://other.example.com/owner/repo/releases/tag/v2.1",get)).toBeUndefined();
        const direct=await collectSource(source("github-releases","owner/repo"),now,fetcher(()=>json([freshRelease])));
        expect(result?.eventKey).toBe(direct[0]?.eventKey);
    });
    it("does not stop release pagination at old records or report a truncated range as successful", async () => {
        const old = Array.from({length:100},(_,i)=>({...freshRelease,id:1000+i,published_at:"2026-01-01T00:00:00Z"}));
        const get = fetcher(u => json(u.searchParams.get("page")==="1"?old:[freshRelease]));
        expect(await collectSource(source("github-releases","owner/repo"),now,get)).toHaveLength(1);
        await expect(collectSource(source("github-releases","owner/repo"),now,fetcher(()=>json(old)))).rejects.toThrow("limit");
    });

    it("rejects GitHub incomplete search and failed child release fetch rather than report success", async () => {
        const s = source("github-search","rust game engine");
        await expect(collectSource(s,now,fetcher(()=>json({incomplete_results:true,items:[]})))).rejects.toThrow();
        await expect(collectSource(s,now,fetcher(u=>u.pathname==="/search/repositories"?json({incomplete_results:false,items:[{full_name:"owner/repo"}]}):new Response("",{status:429})))).rejects.toThrow();
    });

    it("HN returns the discussion publication event, never the external article as if dated", async () => {
        const get = fetcher(u=>{
            expect(u.hostname).toBe("hn.algolia.com");
            expect(u.searchParams.get("tags")).toBe("story");
            return json({nbPages:1,hits:[{objectID:"456",title:"Original HN heading",created_at:"2026-12-27T10:00:00Z",url:"https://old.example.com/article",story_text:"<p>HN text</p>"}]});
        });
        const items = await collectSource(source("hn","Unity engine"),now,get);
        expect(items).toEqual([expect.objectContaining({id:"hn-story-456",url:"https://news.ycombinator.com/item?id=456",title:"Original HN heading",text:"Original HN heading HN text",publishedAt:Date.parse("2026-12-27T10:00:00Z")})]);
        await expect(collectSource(source("hn","Unity engine"),now,fetcher(()=>json({hits:[],nbPages:5})))).rejects.toThrow("limit");
    });

    it("confirms selected HN index candidates against the original official story text and date", async () => {
        const [entry] = await collectSource(source("hn","Unity"),now,fetcher(()=>json({nbPages:1,hits:[{objectID:"123",title:"Release discussion",created_at:"2026-12-27T10:00:00Z",story_text:"<p>Real discussion</p>"}]})));
        const original = { id:123,type:"story",time:Date.parse("2026-12-27T10:00:00Z")/1000,title:"Release discussion",text:"<p>Real discussion</p>" };
        const get = fetcher(u=>{ expect(u.href).toBe("https://hacker-news.firebaseio.com/v0/item/123.json"); return json(original); });
        expect(await verifySourceItem(entry!,get)).toEqual(entry);
        expect(await verifySourceItem(entry!,fetcher(()=>json({...original,time:original.time-60})))).toBeUndefined();
        expect(await verifySourceItem(entry!,fetcher(()=>json({...original,text:"Unrelated text"})))).toBeUndefined();
        expect(await verifySourceItem(entry!,fetcher(()=>json({...original,dead:true})))).toBeUndefined();
    });
    it("publisher metadata excludes unrelated dates, generic times and modified timestamps", async () => {
        const html = `<head><meta property="article:published_time" content="2026-12-26T01:00:00Z"><meta property="article:modified_time" content="2026-12-27T01:00:00Z">
        <script type="application/ld+json">{"@graph":[{"@type":"NewsArticle","datePublished":"2026-12-25","dateModified":"2026-12-27"},{"@type":"Event","datePublished":"2026-12-27"}]}</script></head>
        <body><time datetime="2026-12-27">Unrelated date</time><time itemprop="datePublished" datetime="2026-12-24T09:00:00Z">Published</time><p>Actual article text</p></body>`;
        const result=await fetchArticleEvidence("https://example.com/article",fetcher(()=>new Response(html,{headers:{"Content-Type":"text/html"}})));
        expect(result?.text).toContain("Actual article text");
        expect(result?.publishedDates).toEqual(["2026-12-26T01:00:00Z"]);
        const research = await fetchResearchArticle("https://example.com/article",fetcher(()=>new Response(html,{headers:{"Content-Type":"text/html"}})));
        expect(research?.publishedDates).toEqual(result?.publishedDates);
    });
});
