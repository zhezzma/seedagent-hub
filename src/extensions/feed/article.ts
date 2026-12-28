import { parse, type DefaultTreeAdapterMap } from "parse5";
import { isIP } from "node:net";
import type { FeedReadImage } from "./types.js";

const MAX_ARTICLE_BYTES = 2 * 1024 * 1024;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
type Fetch = typeof globalThis.fetch;

/** Extract text and optional image candidates from one parsed document. */
export function htmlToPlainText(html: string, onImage?: (raw: string|undefined)=>void): string {
    return plainDocument(parse(html), onImage);
}
function plainDocument(document:DefaultTreeAdapterMap["node"], onImage?: (raw:string|undefined)=>void):string {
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
    walk(document);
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
export function parsePublicTarget(raw: string): URL {
    const u = new URL(raw);
    const host = u.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
    if (u.protocol !== "https:" || u.username || u.password || (u.port && u.port !== "443") ||
        !host.includes(".") || isIP(host) || /(?:^|\.)(localhost|localdomain|local|lan|home|internal|test|invalid|onion)$/.test(host)) {
        throw new Error("Expected a public HTTPS URL");
    }
    return u;
}

/** Canonical public original URL for matching source and post identities. */
export function publicHttpsUrl(raw: string): string {
    if (raw.length > 4096) throw new Error("Invalid source URL");
    const url = parsePublicTarget(raw);
    const tracking = /^(utm_.+|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|_ga|ref_src)$/i;
    url.hash = "";
    for (const name of [...url.searchParams.keys()]) if (tracking.test(name)) url.searchParams.delete(name);
    url.searchParams.sort();
    return url.href;
}
export async function readPublic(raw: string, limit: number, fetcher?: Fetch, cancellation?:AbortSignal): Promise<{ bytes: Buffer; contentType: string; url: string } | undefined> {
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

/** Explicit publication fields only. Generic dates, dateModified and unrelated events do not prove publication. */
function publicationMetadata(document: DefaultTreeAdapterMap["node"],url:string): string[]|undefined {
    const matched=new Set<string>(),unbound=new Set<string>();
    const add=(dates:Set<string>,v:unknown)=>{
        if(typeof v==="string"&&v.trim()&&v.length<=100&&dates.size<12)dates.add(v.trim());
    };
    const text=(node:DefaultTreeAdapterMap["node"]):string=>
        "value" in node&&node.nodeName==="#text"?node.value:"childNodes" in node?node.childNodes.map(text).join(""):"";
    const articleType=/^(?:https?:\/\/schema\.org\/)?(?:Article|NewsArticle|BlogPosting|TechArticle|ScholarlyArticle|Report)$/;
    const target=publicHttpsUrl(url);
    const urls=(v:unknown):string[]=>{
        if(typeof v==="string")try{return [publicHttpsUrl(new URL(v,url).href)];}catch{return [];}
        if(v&&typeof v==="object"&&!Array.isArray(v)){
            const row=v as Record<string,unknown>;
            return [row.url,row["@id"]].flatMap(value=>typeof value==="string"?urls(value):[]);
        }
        return [];
    };
    const article=(raw:unknown)=>{
        if(!raw||typeof raw!=="object"||Array.isArray(raw))return;
        const row=raw as Record<string,unknown>,types=Array.isArray(row["@type"])?row["@type"]:[row["@type"]];
        if(!types.some(t=>typeof t==="string"&&articleType.test(t)))return;
        const identities=[row.mainEntityOfPage,row.url,row["@id"]].flatMap(urls);
        if(identities.includes(target)&&identities.every(identity=>identity===target))add(matched,row.datePublished);
        else if(!identities.length)add(unbound,row.datePublished);
    };
    const structured=(raw:unknown)=>{
        for(const record of Array.isArray(raw)?raw:[raw]){
            article(record);
            if(record&&typeof record==="object"&&!Array.isArray(record)){
                const graph=(record as Record<string,unknown>)["@graph"];
                if(Array.isArray(graph))for(const node of graph)article(node);
            }
        }
    };
    const walk=(node:DefaultTreeAdapterMap["node"])=>{
        if("tagName" in node){
            const a=new Map(node.attrs.map(attr=>[attr.name.toLowerCase(),attr.value]));
            const property=(a.get("property")??a.get("name")??"").toLowerCase();
            const itemprop=a.get("itemprop")?.toLowerCase().split(/\s+/)??[];
            if(node.tagName==="meta"&&property==="article:published_time")add(matched,a.get("content"));
            else if(node.tagName==="meta"&&(property==="datepublished"||itemprop.includes("datepublished")))add(unbound,a.get("content"));
            if(node.tagName==="time"&&itemprop.includes("datepublished"))add(unbound,a.get("datetime")??text(node));
            if(node.tagName==="script"&&a.get("type")?.toLowerCase()==="application/ld+json")try{structured(JSON.parse(text(node)));}catch{/* malformed metadata is not evidence */}
        }
        if("childNodes" in node)for(const child of node.childNodes)walk(child);
    };
    walk(document);
    // Prefer page-level metadata or an Article explicitly tied to the final URL.
    // Without that identity, conflicting dates are not publication evidence at all.
    const dates=matched.size?matched:unbound;
    const distinct=new Set([...dates].map(value=>Number.isFinite(Date.parse(value))?String(Date.parse(value)):value));
    return distinct.size>1?undefined:[...dates];
}

export async function fetchArticleEvidence(articleUrl: string, fetcher?: Fetch, signal?: AbortSignal): Promise<{text: string; publishedDates: string[]} | undefined> {
    try {
        const downloaded = await readPublic(articleUrl, MAX_ARTICLE_BYTES, fetcher, signal);
        if (!downloaded) return;
        const document = parse(downloaded.bytes.toString("utf8")), text = plainDocument(document);
        if (!text) return;
        const publishedDates=publicationMetadata(document,downloaded.url);
        if(!publishedDates)return;
        return {text,publishedDates};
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
    const document=parse(result.bytes.toString("utf8")),images=new Set<string>();
    const add=(raw:string|undefined)=>{
        if(!raw||images.size>=24)return;
        try{images.add(parsePublicTarget(new URL(raw,result.url).href).href);}catch{/* not a public image URL */}
    };
    const text=plainDocument(document,result.contentType.includes("html")?add:undefined);
    const publishedDates=publicationMetadata(document,result.url);
    if(!publishedDates)return;
    return {url:result.url,text:text.slice(0,24_000),imageUrls:[...images],publishedDates};
}