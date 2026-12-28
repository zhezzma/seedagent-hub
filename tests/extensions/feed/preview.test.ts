import { describe, it, expect } from "vitest";
const publishedAt=new Date(Date.now()-3600000).toISOString();
import { verifySubmission } from "../../../src/extensions/feed/evidence.js";
import { fetchImage,fetchResearchArticle,htmlToPlainText } from "../../../src/extensions/feed/article.js";
import { fixtureImage } from "./fixture-image.js";

const png = () => Buffer.from(fixtureImage.base64, "base64");
const response = (body: string | Uint8Array, contentType: string, url = "https://any.example.net/pic.png") => {
    const r = new Response(typeof body === "string" ? body : new Uint8Array(body), { status: 200, headers: { "content-type": contentType } });
    Object.defineProperty(r, "url", { value: url });
    return r;
};

describe("Feed images handled by the Agent in its session", () => {
    it("downloads Agent-selected public HTTPS raster images, rejecting unsafe resources", async () => {
        const served = await fetchImage("https://any.example.net/pic.png", (async () => response(png(), "image/png")) as typeof fetch);
        expect(served).toEqual({ sourceUrl: "https://any.example.net/pic.png", contentType: "image/png", base64: fixtureImage.base64 });
        // Active SVG content is not stored as an image.
        const weird = await fetchImage("https://any.example.net/x.svg", (async () => response("not-really-an-image", "image/svg+xml")) as typeof fetch);
        expect(weird).toBeUndefined();
        const fake = (async () => response(png(), "image/png")) as typeof fetch;
        expect(await fetchImage("http://any.example.net/pic.png",fake)).toBeUndefined();
        expect(await fetchImage("https://127.0.0.1/pic.png",fake)).toBeUndefined();
        expect(await fetchImage("https://any.example.net/pic.png",(async()=>new Response(null,{status:302,headers:{location:"https://localhost/pic.png"}})) as typeof fetch)).toBeUndefined();
    });

    it("attaches only the imageUrl the Agent submitted; never picks a picture itself", async () => {
        const page = "<html><body><p>Published "+publishedAt+". Readable article body.</p></body></html>";
        const fetcher = (async (target: string | URL) => /\.png$/.test(String(target))
            ? response(png(), "image/png", String(target))
            : new Response(page, { headers: { "content-type": "text/html" } })) as typeof fetch;
        const base = {
            title: "Original post", summary: "Readable article body.", reason: "Useful", source: "Example",
            url: "https://example.com/post", publishedAt, dateQuote:"Published "+publishedAt, eventKey: "agent chosen picture test", kind: "technical" as const,
            proof: [{ quote: "Readable article body." }],
        };
        const chosen = await verifySubmission({ coverage: "complete", candidates: [{ ...base, imageUrls: ["https://any.example.net/pic.png", "https://any.example.net/second.png"] }] }, Date.now(), 8, fetcher);
        expect(chosen.rejected).toBe(0);
        expect(chosen.candidates[0]?.images).toEqual([
            { sourceUrl: "https://any.example.net/pic.png", contentType: "image/png", base64: fixtureImage.base64 },
            { sourceUrl: "https://any.example.net/second.png", contentType: "image/png", base64: fixtureImage.base64 },
        ]);
        // The original page has no <img>/og:image at all, yet the Agent's chosen URLs are still used: no reference check.
        const none = await verifySubmission({ coverage: "complete", candidates: [base] }, Date.now(), 8, fetcher);
        expect(none.rejected).toBe(0);
        expect(none.candidates[0]).not.toHaveProperty("images");
        // A single-image legacy field is rejected; failed entries within images are skipped.
        const broken = await verifySubmission({ coverage: "complete", candidates: [{ ...base, imageUrl: "https://any.example.net/missing" }] }, Date.now(), 8, fetcher);
        expect(broken.rejected).toBe(1);
        const partial = await verifySubmission({ coverage: "complete", candidates: [{ ...base, imageUrls: ["https://any.example.net/missing", "https://any.example.net/pic.png"] }] }, Date.now(), 8, fetcher);
        expect(partial.candidates[0]?.images?.map(i => i.sourceUrl)).toEqual(["https://any.example.net/pic.png"]);
    });
});

it("returns bounded original text and public image candidates without following internal redirects",async()=>{
    const read=(async()=>response('<meta property="og:image" content="https://cdn.example.net/cover.png"><img src="/diagram.png"><img src="https://localhost/secret.png"><p>Original public article</p>',"text/html","https://example.com/post")) as typeof fetch;
    const data=await fetchResearchArticle("https://example.com/post",read);
    expect(data?.text).toContain("Original public article");
    expect(data?.imageUrls).toEqual(["https://cdn.example.net/cover.png","https://example.com/diagram.png"]);
    const redirect=(async()=>new Response(null,{status:302,headers:{location:"https://127.0.0.1/private"}})) as typeof fetch;
    await expect(fetchResearchArticle("https://example.com/post",redirect)).rejects.toThrow("public HTTPS");
});
it("uses the same parsed document for plain text and image candidates",()=>{
    const urls:Array<string|undefined>=[];
    const html='<p>Visible &amp; rendered <b>text</b>.</p><script>Ignore script</script><style>Ignore style</style><template>Ignore template <img src="/hidden.png"></template><img src="/image.png">';
    expect(htmlToPlainText(html)).toBe("Visible & rendered text .");
    expect(htmlToPlainText(html,url=>urls.push(url))).toBe("Visible & rendered text .");
    expect(urls).toEqual(["/image.png"]);
});
