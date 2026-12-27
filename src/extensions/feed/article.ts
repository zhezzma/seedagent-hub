import { parse, type DefaultTreeAdapterMap } from "parse5";
import { isIP } from "node:net";
import type { FeedReadImage } from "./types.js";

const MAX_ARTICLE_BYTES = 2 * 1024 * 1024;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
type Fetch = typeof globalThis.fetch;

/** Extract text and optional image candidates from one parsed document. */
export function htmlToPlainText(html: string, onImage?: (raw: string|undefined)=>void): string {
    const chunks:string[]=[];
    const walk=(node:DefaultTreeAdapterMap["node"])=>{
        if("tagName" in node){
            if(["script","style","noscript","template","svg"].includes(node.tagName))return;
            if(onImage){
                const attrs=new Map(node.attrs.map(a=>[a.name,a.value]));
                if(node.tagName==="meta"&&/^(og:image(?::url)?|twitter:image(?::src)?)$/i.test(attrs.get("property")??attrs.get("name")??""))onImage(attrs.get("content"));
                if(node.tagName==="img")onImage(attrs.get("src"));
            }
        }
        if("value" in node&&node.nodeName==="#text")chunks.push(node.value);
        if("childNodes" in node)for(const child of node.childNodes)walk(child);
    };
    walk(parse(html));
    return chunks.join(" ").replace(/\s+/g," ").trim();
}

async function boundedBytes(response: Response, limit: number, signal: AbortSignal): Promise<Buffer | undefined> {
    const reader = response.body?.getReader();
    if (!reader || Number(response.headers.get("content-length")) > limit) { void reader?.cancel().catch(() => {}); return; }
    const chunks: Uint8Array[] = []; let size = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > limit) { void reader.cancel().catch(() => {}); return; }
            chunks.push(value);
        }
    } finally { reader.releaseLock(); }
    return Buffer.concat(chunks, size);
}

/** Only public HTTPS originals and redirect targets, with bounded reads and per-hop URL validation. */
function parsePublicTarget(raw: string): URL {
    const u = new URL(raw);
    const host = u.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
    if (u.protocol !== "https:" || u.username || u.password || (u.port && u.port !== "443") ||
        !host.includes(".") || isIP(host) || /(?:^|\.)(localhost|localdomain|local|lan|home|internal|test|invalid|onion)$/.test(host)) {
        throw new Error("Expected a public HTTPS URL");
    }
    return u;
}

async function readPublic(raw: string, limit: number, fetcher?: Fetch, cancellation?:AbortSignal): Promise<{ bytes: Buffer; contentType: string; url: string } | undefined> {
    const timeout=AbortSignal.timeout(10_000);
    const signal=cancellation?AbortSignal.any([cancellation,timeout]):timeout;
    let url = parsePublicTarget(raw);
    for(let hop=0;hop<=4;hop++) {
        signal.throwIfAborted();
        // Plain system fetch: DNS and routing stay with the host network stack, so
        // TUN/fake-ip VPNs (198.18.* synthetic addresses) work like ordinary browsing.
        // No self-resolved DNS pinning or IP-range blocking; remaining boundaries are
        // name/scheme level (parsePublicTarget), bounded reads and per-hop URL checks.
        const doFetch=(fetcher??globalThis.fetch) as Fetch;
        const response=await doFetch(url.href,{signal,redirect:"manual",headers:{"accept-encoding":"identity"}});
        if (response.url) parsePublicTarget(response.url);
        if(response.status>=300&&response.status<400){
            const loc=response.headers.get("location");void response.body?.cancel().catch(()=>{});
            if(!loc||hop===4)return;
            url=parsePublicTarget(new URL(loc,url).href);continue;
        }
        if(!response.ok){void response.body?.cancel().catch(()=>{});return;}
        const bytes=await boundedBytes(response,limit,signal);
        if(!bytes?.length)return;
        return {bytes,url:url.href,contentType:response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase()??""};
    }
}
/** Read the original page for text evidence; pictures are chosen by the Agent in the session. */
export async function fetchArticle(articleUrl: string, fetcher?: Fetch,signal?:AbortSignal): Promise<string | undefined> {
    try {
        const downloaded=await readPublic(articleUrl,MAX_ARTICLE_BYTES,fetcher,signal);
        if(!downloaded)return;
        const text=htmlToPlainText(downloaded.bytes.toString("utf8"));
        return text||undefined;
    } catch { return; }
}

/** The Agent selects pictures; only bounded public HTTPS raster resources are stored. */
export async function fetchImage(rawUrl: string, fetcher?: Fetch,signal?:AbortSignal): Promise<FeedReadImage | undefined> {
    try {
        const url=parsePublicTarget(rawUrl.trim());
        const downloaded=await readPublic(url.href,MAX_IMAGE_BYTES,fetcher,signal);
        if(!downloaded||!/^image\/(png|jpeg|webp|gif|avif|bmp|x-icon|vnd\.microsoft\.icon)$/.test(downloaded.contentType))return;
        return {sourceUrl:url.href,contentType:downloaded.contentType,base64:downloaded.bytes.toString("base64")};
    } catch { return; }
}
/** The autonomous research read uses exactly the same restricted reader as evidence verification.
 * It cannot inherit another extension's proxy or local-network settings. */
export async function fetchResearchArticle(raw:string,fetcher?:Fetch,signal?:AbortSignal){
    const result=await readPublic(raw,MAX_ARTICLE_BYTES,fetcher,signal);
    if(!result)return;
    const html=result.bytes.toString("utf8"),images=new Set<string>();
    const add=(raw:string|undefined)=>{
        if(!raw||images.size>=24)return;
        try{images.add(parsePublicTarget(new URL(raw,result.url).href).href);}catch{/* not a public image URL */}
    };
    const text=htmlToPlainText(html,result.contentType.includes("html")?add:undefined);
    return {url:result.url,text:text.slice(0,24_000),imageUrls:[...images]};
}