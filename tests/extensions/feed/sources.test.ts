import { describe, expect, it, vi } from "vitest";
import { collectRss, validateSource, collectPage, fetchGitHubRelease, isGitHubReleaseUrl, sameRecommendationSource, distinctRecommendations } from "../../../src/extensions/feed/sources.js";
import { fetchArticleEvidence, fetchResearchArticle } from "../../../src/extensions/feed/article.js";
import type { FeedSource } from "../../../src/extensions/feed/types.js";

const now = Date.parse("2026-12-27T12:00:00Z");
const source = (kind: FeedSource["kind"], target: string): FeedSource => {
    const base = { id: "test", name: "Example", target, enabled: true, lastSuccessAt: null };
    return kind === "rss" ? {...base,kind} : {...base,kind,instruction:"提取热门游戏项目"};
};
const xml = (body: string) => new Response(body, { headers: { "Content-Type": "application/rss+xml" } });
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
const fetcher = (f: (url: URL) => Response | Promise<Response>): typeof fetch => vi.fn(async url => f(new URL(String(url)))) as unknown as typeof fetch;
const freshRelease = { id: 123, name: "New engine", tag_name: "v2.1", body: "Original release notes", draft: false, published_at: "2026-12-22T12:00:00Z", html_url: "https://github.com/owner/repo/releases/tag/v2.1" };

describe("Feed subscription sources", () => {
    it("deduplicates canonical URLs against the batch and even disabled subscriptions",()=>{
        const match=(kind:FeedSource["kind"],a:string,b:string)=>sameRecommendationSource(source(kind,a),source(kind,b));
        expect(match("rss","https://EXAMPLE.org:443/feed.xml?topic=games&x=1#old","https://example.org/feed.xml?utm_source=test&x=1&topic=games")).toBe(true);
        expect(match("rss","https://example.org/feed.xml?topic=games","https://example.org/feed.xml?topic=music")).toBe(false);
        expect(match("rss","https://example.org/engine.xml","https://example.org/tool.xml")).toBe(false);
        const prior={...source("ai","https://example.org/ranking"),enabled:false};
        const daily=source("ai","https://example.org/ranking?since=daily");
        const weekly=source("ai","https://example.org/ranking?since=weekly");
        expect(distinctRecommendations([source("ai","https://example.org/ranking#top"),daily,weekly,{...daily,name:"Another name"}],[prior])).toEqual([daily,weekly]);
    });
    it("requires an explicit type and instructions only on AI pages, with no legacy conversions", () => {
        const page=source("ai","https://example.org/list");
        for(const kind of ["github-releases","github-search","hn","github-trending",undefined])expect(()=>validateSource({...page,kind})).toThrow("Invalid source type");
        for(const instruction of [undefined,"   ",null,"a".repeat(2001)])expect(()=>validateSource({...page,instruction})).toThrow();
        for(const target of ["http://example.org/","https://localhost/","https://user@example.org/"])expect(()=>validateSource({...page,target})).toThrow();
        expect(()=>validateSource({...page,kind:"rss"})).toThrow();
        expect(validateSource({...page,instruction:"  排行榜  "})).toMatchObject({instruction:"排行榜"});
        expect(() => validateSource(source("rss", "http://news.example.com/rss"))).toThrow();
        const unicodeFeed = validateSource(source("rss", "https://news.example.com/\u56fd"));
        expect(validateSource(unicodeFeed)).toEqual(unicodeFeed);
        // URL normalization can expand a short Unicode path past the persisted URL limit.
        expect(() => validateSource(source("rss", "https://news.example.com/" + "\u56fd".repeat(500)))).toThrow();
        expect(() => validateSource({ ...page, lastSuccessAt: -1 })).toThrow();
    });
    it("reads fresh visible rows and relative links, ignoring menus, scripts and invalid URLs",async()=>{
        const page=source("ai","https://example.org/list"),get=fetcher(()=>new Response(`<nav>${"menu".repeat(8000)}</nav>
            <details><a href="/filter">${"filter".repeat(8000)}</a></details><script>ignore</script>
            <main><article><a href="/game?a=1&amp;utm_source=test">Game</a> 123 stars today <span hidden>secret</span></article>
            <article><a href="/ai">AI</a> 45 stars today<a href="http://example.com/">insecure</a></article></main>`,{headers:{"content-type":"text/html; charset=utf-8"}}));
        const snapshot=await collectPage(page,get,undefined,6000);
        expect(snapshot.sections).toEqual([{text:"Game 123 stars today",links:["https://example.org/game?a=1"]},{text:"AI 45 stars today insecure",links:["https://example.org/ai"]}]);
        expect(snapshot.truncated).toBe(false);expect(get).toHaveBeenCalledOnce();
        const capped=await collectPage(page,fetcher(()=>new Response("x".repeat(5000))),undefined,256);
        expect(capped.truncated).toBe(true);expect(capped.sections[0].text.length).toBeLessThanOrEqual(256);
    });
    it("keeps evidence local to nested rows and resolves the first valid document base",async()=>{
        const html=`<head><base href="http://["><base href="/posts/"><base href="/wrong/"></head><article>
            <ul><li><a href="one">Game One</a> 123 stars today</li><li><a href="two">Game Two</a> 50 stars today</li></ul>
            <table><tr><td><a href="three">Game Three</a></td><td>20 stars today</td></tr></table></article>`;
        const page=await collectPage(source("ai","https://example.org/board"),fetcher(()=>new Response(html,{headers:{"content-type":"text/html"}})));
        expect(page.sections).toEqual([
            {text:"Game One 123 stars today",links:["https://example.org/posts/one"]},
            {text:"Game Two 50 stars today",links:["https://example.org/posts/two"]},
            {text:"Game Three 20 stars today",links:["https://example.org/posts/three"]},
        ]);
    });
    it("keeps ordinary div cards and wrapped article destinations local",async()=>{
        const html=`<main><div><div><a href="/one">Game One</a></div><div>123 stars today</div></div>
            <div><div><a href="/two">Game Two</a></div><div>50 stars today</div></div>
            <a href="/three"><article><h2>Game Three</h2><p>20 stars today</p></article></a></main>`;
        const page=await collectPage(source("ai","https://example.org/board"),fetcher(()=>new Response(html,{headers:{"content-type":"text/html"}})));
        expect(page.sections).toEqual([
            {text:"Game One 123 stars today",links:["https://example.org/one"]},
            {text:"Game Two 50 stars today",links:["https://example.org/two"]},
            {text:"Game Three 20 stars today",links:["https://example.org/three"]},
        ]);
    });
    it("keeps image-only card links with the adjacent title and description",async()=>{
        const html=`<main><article><a href="/project"><img alt="Project"></a><h2>Project</h2><p>123 stars today</p></article>
            <article><a href="/other"><img alt="Other"></a><h2>Other</h2><p>9 stars today</p></article></main>`;
        const page=await collectPage(source("ai","https://example.org/board"),fetcher(()=>new Response(html,{headers:{"content-type":"text/html"}})));
        expect(page.sections).toEqual([
            {text:"Project 123 stars today",links:["https://example.org/project"]},
            {text:"Other 9 stars today",links:["https://example.org/other"]},
        ]);
    });
    it("keeps embedded section content with its article while separating nested list items",async()=>{
        const html=`<main><article><h2><a href="/engine">Engine</a></h2><section>123 stars today</section></article>
            <section><ul><li><a href="/one">First item</a></li><li><a href="/two">Second item</a></li></ul></section></main>`;
        const page=await collectPage(source("ai","https://example.org/board"),fetcher(()=>new Response(html,{headers:{"content-type":"text/html"}})));
        expect(page.sections).toEqual([
            {text:"Engine 123 stars today",links:["https://example.org/engine"]},
            {text:"First item",links:["https://example.org/one"]},
            {text:"Second item",links:["https://example.org/two"]},
        ]);
    });
    it("keeps an article row whole when its parts are linked divs",async()=>{
        const html=`<main><article><div><a href="/login">Star</a></div><h2><a href="/one">Game One</a></h2><p>Runtime tools</p><div><a href="/one/stargazers">1,234</a> 2,086 stars today</div></article>
            <article><div><a href="/login">Star</a></div><h2><a href="/two">Game Two</a></h2><p>Toolkit</p><div><a href="/two/stargazers">987</a> 50 stars today</div></article></main>`;
        const page=await collectPage(source("ai","https://example.org/board"),fetcher(()=>new Response(html,{headers:{"content-type":"text/html"}})));
        expect(page.sections).toEqual([
            {text:"Star Game One Runtime tools 1,234 2,086 stars today",links:["https://example.org/login","https://example.org/one","https://example.org/one/stargazers"]},
            {text:"Star Game Two Toolkit 987 50 stars today",links:["https://example.org/login","https://example.org/two","https://example.org/two/stargazers"]},
        ]);
    });
    it("keeps later sections within the whole-page budget and reports omissions",async()=>{
        const html=`<main><section>${"introduction ".repeat(3000)}</section><article><a href="/target">Later ranking</a> 123 stars today</article></main>`;
        const get=fetcher(()=>new Response(html,{headers:{"content-type":"text/html"}}));
        const budget=512,page=await collectPage(source("ai","https://example.org/board"),get,undefined,budget);
        expect(page.truncated).toBe(true);
        expect(page.sections.at(-1)).toEqual({text:"Later ranking 123 stars today",links:["https://example.org/target"]});
        expect(page.sections.reduce((sum, section)=>sum+section.text.length+24+section.links.reduce((size,url)=>size+url.length+4,0),0)).toBeLessThanOrEqual(budget);
        const rows=Array.from({length:200},(_,i)=>`<li><a href="/${i}">Entry ${i}</a></li>`).join("");
        // A page that fits the budget is kept whole and in reading order.
        const whole=await collectPage(source("ai","https://example.org/board"),fetcher(()=>new Response(`<ul>${rows}</ul>`,{headers:{"content-type":"text/html"}})));
        expect(whole.truncated).toBe(false);expect(whole.sections).toHaveLength(200);
        expect(whole.sections.at(-1)).toEqual({text:"Entry 199",links:["https://example.org/199"]});
        // A page over the budget keeps its leading rows instead of sampling across the whole list.
        const leading=await collectPage(source("ai","https://example.org/board"),fetcher(()=>new Response(`<ul>${rows}</ul>`,{headers:{"content-type":"text/html"}})),undefined,2048);
        expect(leading.truncated).toBe(true);expect(leading.sections).toHaveLength(32);
        expect(leading.sections.slice(0,3).map(section=>section.text)).toEqual(["Entry 0","Entry 1","Entry 2"]);
        expect(leading.sections.at(-1)).toEqual({text:"Entry 31",links:["https://example.org/31"]});
        expect(get).toHaveBeenCalledOnce();
    });
    it("fails an unreadable AI page without another request or parser",async()=>{
        for(const response of [xml("<rss><channel/></rss>"),new Response(null,{status:503}),new Response("<script>only script</script>",{headers:{"content-type":"text/html"}})]){
            const get=fetcher(()=>response);
            await expect(collectPage(source("ai","https://example.org/feed"),get)).rejects.toThrow();
            expect(get).toHaveBeenCalledOnce();
        }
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
        const items = await collectRss(source("rss", "https://news.example.com/rss"), now, get);
        expect(items).toHaveLength(2);
        expect(items[1]).toMatchObject({url:"https://news.example.com/tutorial",feedUrl:"https://news.example.com/rss"});
        expect(items[0]).toMatchObject({ url: "https://news.example.com/article?x=1", title: "New & relevant", text: "New & relevant Original article excerpt.", publishedAt: Date.parse("2026-12-27T08:30:00Z"), kind: "news" });
        expect((await collectRss(source("rss", "https://news.example.com/rss"), now, get))[0]?.id).toBe(items[0]?.id);
    });

    it("Atom uses published, not updated, and resolves alternate links", async () => {
        const body = `<feed xmlns="http://www.w3.org/2005/Atom">
          <entry><title>First</title><published>2026-12-27T07:00:00+02:00</published><updated>2026-12-27T08:00:00Z</updated><link rel="self" href="/api/1"/><link rel="alternate" href="/story"/><summary>Exact source summary</summary></entry>
          <entry><title>Updated only</title><updated>2026-12-27T09:00:00Z</updated><link href="/updated"/></entry>
        </feed>`;
        const items = await collectRss(source("rss", "https://example.com/feed"), now, fetcher(() => xml(body)));
        expect(items).toHaveLength(1);
        expect(items[0]).toMatchObject({url:"https://example.com/story",publishedAt:Date.parse("2026-12-27T05:00:00Z")});
    });

    it("rejects malformed or oversized source retrieval and external XML declarations", async () => {
        const s = source("rss", "https://example.com/feed");
        for (const body of ["<rss><channel>", "<!DOCTYPE rss SYSTEM 'https://example.com/other'><rss/>", "<html>not a feed</html>"]) {
            await expect(collectRss(s, now, fetcher(() => xml(body)))).rejects.toThrow();
        }
        await expect(collectRss(s, now, fetcher(() => new Response("error", {status:503})))).rejects.toThrow();
        await expect(collectRss(s, now, fetcher(() => new Response("too large", {headers:{"Content-Length":"99999999"}})))).rejects.toThrow();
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
