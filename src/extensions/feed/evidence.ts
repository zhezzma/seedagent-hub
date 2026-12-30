import { createHash } from "node:crypto";
import { fetchArticle, fetchArticleEvidence, fetchImage, publicHttpsUrl } from "./article.js";
import { fetchGitHubRelease,isGitHubReleaseUrl } from "./sources.js";
import { sourceItemKey, pageKey, type FeedCandidate, type FeedReadImage, type SourceItem, type SourcePage, type VerifiedCandidate, type VerifiedSubmission } from "./types.js";
export { publicHttpsUrl } from "./article.js";

const normal = (v: string) => v.normalize("NFKC").replace(/\s+/gu, " ").trim();
const normKey = (v: string) => normal(v).toLocaleLowerCase().replace(/[\p{P}\p{S}\s]+/gu, "");
function publicationDate(raw:string):{date:number;day:string;dateOnly:boolean}|undefined{
    const match=/^(\d{4}-\d{2}-\d{2})(?:T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d))?$/.exec(raw);
    if(!match)return;
    const day=match[1]!,dayKey=Date.parse(day+"T00:00:00Z"),date=Date.parse(raw);
    if(!Number.isFinite(dayKey)||new Date(dayKey).toISOString().slice(0,10)!==day||!Number.isFinite(date))return;
    return {date,day,dateOnly:raw===day};
}
function text(v: unknown, label: string, max: number, min = 1): string {
    if (typeof v !== "string") throw new Error("Invalid " + label);
    const s = v.trim();
    if (s.length < min || s.length > max) throw new Error("Invalid " + label);
    return s;
}
function row(v: unknown): Record<string, unknown> {
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("Invalid submission");
    return v as Record<string, unknown>;
}
/** Topic labels are optional presentation metadata, never evidence or event identity. */
function parseTags(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    const tags = new Map<string, string>();
    for (const raw of value) {
        if (typeof raw !== "string") continue;
        const tag = normal(raw.replace(/\p{Cf}/gu, "")).replace(/^[# ]+/u, "");
        if (tag.length > 20 || !/[\p{L}\p{N}]/u.test(tag) || /\p{Cc}/u.test(tag)) continue;
        const key = tag.toLowerCase();
        if (key === "全部" || key === "all" || tags.has(key)) continue;
        tags.set(key, tag);
        if (tags.size === 3) break;
    }
    return [...tags.values()];
}
function parseCandidate(raw: unknown): FeedCandidate {
    const v = row(raw);
    if (v.kind !== "news" && v.kind !== "technical" && v.kind !== "observation" && v.kind !== "resource") throw new Error("Invalid content kind");
    if (!Array.isArray(v.proof) || v.proof.length < 1 || v.proof.length > 3) throw new Error("Missing source proof");
    const proof = v.proof.map(p => {
        const q = row(p);
        return { quote: text(q.quote, "original quote", 500, 12) };
    });
    const publishedAt = v.publishedAt === null || v.publishedAt === undefined ? null : text(v.publishedAt, "publication date", 40);
    const imageUrls: string[] = [];
    if ("imageUrl" in v) throw new Error("Use imageUrls");
    if (v.imageUrls !== undefined) {
        if (!Array.isArray(v.imageUrls) || v.imageUrls.length > 8) throw new Error("Invalid image URLs");
        for (const raw of v.imageUrls) imageUrls.push(text(raw, "image URL", 4096));
    }
    return {
        title: text(v.title, "title", 200), summary: text(v.summary, "summary", 1800),
        reason: text(v.reason, "reason", 600), source: text(v.source, "source name", 120),
        url: text(v.url, "URL", 4096), publishedAt,
        ...(v.dateQuote !== undefined ? { dateQuote: text(v.dateQuote, "date proof", 200, 4) } : {}),
        eventKey: text(v.eventKey, "event identity", 240, v.kind==="observation"?1:4),
        ...(v.eventRevision !== undefined ? { eventRevision: text(v.eventRevision, "changed fact/version", 180, 3) } : {}),
        kind: v.kind, proof, tags: parseTags(v.tags),
        ...(v.sourceItemId!==undefined?{sourceItemId:text(v.sourceItemId,"source item identity",300)}:{}),
        ...(imageUrls.length ? { imageUrls: [...new Set(imageUrls)] } : {}),
    };
}
/** Verify against this run’s captured sources or a freshly read original; model text alone is never proof. */
export async function verifySubmission(raw: unknown, now: number, limit: number, fetcher?: typeof globalThis.fetch,signal?:AbortSignal, sourceItems:readonly SourceItem[]=[], pages:readonly SourcePage[]=[]): Promise<VerifiedSubmission> {
    const value = row(raw);
    if (value.coverage !== "complete" && value.coverage !== "partial" && value.coverage !== "failed") throw new Error("Invalid coverage");
    if (!Array.isArray(value.candidates) || value.candidates.length > Math.min(16, limit)) throw new Error("Too many candidates");
    const message = value.message === undefined ? undefined : text(value.message, "coverage message", 500);
    if (value.coverage !== "complete" && !message) throw new Error("Partial/failed coverage requires a reason");
    if (value.coverage === "failed" && value.candidates.length) throw new Error("Failed coverage cannot publish candidates");
    const candidates: VerifiedCandidate[] = [];
    let remainingImageBytes = 16 * 1024 * 1024,remainingImageRequests=32;
    const downloadImages = async (urls: readonly string[] = []) => {
        // The Agent chooses the pictures; the feed downloads each URL it submitted, in order.
        const images: FeedReadImage[] = [];
        for (const imageUrl of urls) {
            signal?.throwIfAborted();
            if (remainingImageBytes <= 0||remainingImageRequests<=0) break;
            remainingImageRequests--;
            const image = await fetchImage(imageUrl, fetcher,signal);
            if (image) {
                const size=Buffer.byteLength(image.base64,"base64");
                if(size<=remainingImageBytes){images.push(image);remainingImageBytes-=size;}
            }
        }
        return images;
    };
    for (const input of value.candidates) {
        signal?.throwIfAborted();
        try {
            const c = parseCandidate(input);
            const description = { title: c.title, summary: c.summary, reason: c.reason, ...(c.tags?.length ? { tags: c.tags } : {}) };
            const url = publicHttpsUrl(c.url);
            const page=pages.find(item=>pageKey(item)===c.sourceItemId);
            if(c.kind==="observation"){
                // Never infer a publication date or consult a different page to rescue an unproven observation.
                if(!page||c.publishedAt||c.dateQuote)throw new Error("Expected an undated AI page observation");
                const onPage=url===page.url;
                const revision=c.eventRevision?normal(c.eventRevision):"";
                const identity=onPage?normal(c.eventKey):url;
                const section=page.sections.find(section=>{
                    if(!onPage&&!section.links.includes(url))return false;
                    const text=normal(section.text);
                    return (!onPage||text.includes(identity))&&c.proof.every(p=>text.includes(normal(p.quote)))&&(!revision||text.includes(revision));
                });
                if(!section)throw new Error("Observation identity or proof not found in the captured section");
                // Changing quote boundaries or the model's wording does not create a new event.
                // For a list without item links, the same page may contain several independent rows.
                const eventKey="observation"+createHash("sha256").update(JSON.stringify([url,identity,revision])).digest("hex");
                // A row without a detail link needs its literal name as the discriminator,
                // not a hash of its fluctuating counters or surrounding text.
                const fingerprint=createHash("sha256").update(JSON.stringify(["observation",url,identity,revision])).digest("hex");
                const images=await downloadImages(c.imageUrls);
                candidates.push({...description,source:new URL(page.url).hostname,url,
                    publishedAt:null,dateOnly:false,canonicalUrl:url,kind:c.kind,eventKey,
                    eventRevision:onPage||revision?fingerprint:null,fingerprint,...(images.length?{images}:{})});
                continue;
            }
            const named=c.sourceItemId?sourceItems.find(item=>sourceItemKey(item)===c.sourceItemId):undefined;
            if(page){
                if(page.url!==url&&!page.sections.some(section=>section.links.includes(url)))throw new Error("Unknown page link");
            }else if(c.sourceItemId&&(!named||publicHttpsUrl(named.url)!==url))throw new Error("Unknown subscription item");
            if(!named&&!page&&sourceItems.some(item=>publicHttpsUrl(item.url)===url))throw new Error("Use the verified subscription item identity");
            if(c.kind==="resource"){
                // A newly discovered practical resource is not a newly published news event.
                // Stable original URL is the identity; never manufacture a date or a revision.
                if(c.sourceItemId||c.publishedAt!==null||c.dateQuote||c.eventRevision||isGitHubReleaseUrl(url))
                    throw new Error("Expected an undated independent practical resource, not a release or subscription item");
                const original=await fetchArticle(url,fetcher,signal);
                if(!original||isGitHubReleaseUrl(original.url)||c.proof.some(p=>!normal(original.text).includes(normal(p.quote))))throw new Error("Original resource quote not found");
                const identity=createHash("sha256").update(original.url).digest("hex");
                const images=await downloadImages(c.imageUrls);
                candidates.push({...description,source:new URL(original.url).hostname,url:original.url,
                    publishedAt:null,dateOnly:false,canonicalUrl:original.url,kind:c.kind,eventKey:"resource"+identity,
                    eventRevision:null,fingerprint:identity,...(images.length?{images}:{})});
                continue;
            }
            const release=isGitHubReleaseUrl(url);
            const sourceItem=named??(release?await fetchGitHubRelease(url,fetcher,signal):undefined);
            if((named||release)&&!sourceItem)throw new Error("Original source item could not be verified");
            const syndicated=!!sourceItem?.feedUrl&&new URL(sourceItem.feedUrl).hostname!==new URL(url).hostname;
            let original;
            const structured=normal([sourceItem?.title,sourceItem?.text].filter(Boolean).join(" "));
            if(!sourceItem||syndicated||c.proof.some(proof=>!structured.includes(normal(proof.quote)))){
                try{original=await fetchArticleEvidence(url,fetcher,signal);}catch{/* Source record itself may be the exact original. */}
            }
            const body=syndicated?normal(original?.text??""):normal([structured,original?.text].filter(Boolean).join(" "));
            if(!body)continue;
            for(const p of c.proof)if(!body.includes(normal(p.quote)))throw new Error("Original quote not found");
            let publishedAt:number,dateOnly=false;
            const kind=sourceItem&&!sourceItem.feedUrl?sourceItem.kind:c.kind;
            if(sourceItem){
                publishedAt=sourceItem.publishedAt;
                // A syndicated RSS date identifies the feed publication, not automatically the external article.
                if(syndicated&&!(original?.publishedDates??[]).some(raw=>{const date=publicationDate(raw);return !!date&&(date.date===publishedAt||date.dateOnly&&date.day===new Date(publishedAt).toISOString().slice(0,10));}))throw new Error("Syndicated article publication date was not confirmed by its original publisher");
                if(c.publishedAt&&publicationDate(c.publishedAt)?.date!==publishedAt)throw new Error("Subscription publication date differs from original record");
            }else{
                if(!c.publishedAt||!c.dateQuote)throw new Error("Publication date required");
                const raw=c.publishedAt;
                const parsed=publicationDate(raw);
                if(!parsed)throw new Error("Invalid source date");
                const {date,day}=parsed,dayKey=Date.parse(day+"T00:00:00Z");
                const metadata=(original?.publishedDates??[]).filter(value=>!!publicationDate(value));
                if(metadata.length){
                    const verified=metadata.find(value=>normal(c.dateQuote!)===normal(value)&&(Date.parse(value)===date||(raw===day&&value.slice(0,10)===day)));
                    if(!verified)throw new Error("Unverified original publication date");
                    publishedAt=Date.parse(verified);dateOnly=/^\d{4}-\d{2}-\d{2}$/.test(verified);
                }else{
                    const quote=normal(c.dateQuote),at=body.indexOf(quote);
                    if(at<0)throw new Error("Unverified source date");
                    const context=normal(body.slice(Math.max(0,at-35),at+quote.length));
                    if(!/(?:published|publication date|posted|released|release date|发布日期|发布于|发表时间)\s*[:：]?\s*[\s\S]{0,90}$/i.test(context)||/(?:updated|last modified|created|pushed)\s*[:：]?\s*[^.]{0,35}$/i.test(context))throw new Error("Date is not identified as original publication");
                    const [year,month,dayOfMonth]=day.split("-");
                    const dateText=quote.toLowerCase(),monthDate=new Date(Date.UTC(2000,Number(month)-1,1));
                    const months=["short","long"].map(month=>monthDate.toLocaleString("en",{month:month as "short"|"long",timeZone:"UTC"}).toLowerCase()).join("|");
                    const d="0?"+Number(dayOfMonth),m="0?"+Number(month);
                    const numeric=new RegExp("(?<!\\d)"+year+"[-/.\\u5e74]"+m+"[-/.\\u6708]"+d+"(?:\\u65e5|T|\\b|$)","i");
                    const english=new RegExp("\\b(?:(?:"+months+")\\s+"+d+"(?:,)?\\s+"+year+"|"+d+"\\s+(?:"+months+")\\s+"+year+")\\b","i");
                    if(!numeric.test(dateText)&&!english.test(dateText)&&!quote.includes(raw))throw new Error("Invalid source date");
                    dateOnly=raw===day||!quote.includes(raw);publishedAt=dateOnly?dayKey:date;
                }
            }
            if(publishedAt>now||publishedAt<now-(kind==="news"?2:7)*86_400_000)throw new Error("Publication outside current Feed window");
            if(!sourceItem&&c.eventRevision&&!body.includes(normal(c.eventRevision)))throw new Error("Unverified new revision");
            const eventKey=normKey(sourceItem?.eventKey??c.eventKey);
            if(eventKey.length<4)throw new Error("Invalid event identity");
            const fingerprint = createHash("sha256").update(sourceItem?eventKey:normKey(c.title)+"\n"+normKey(c.summary)).digest("hex");
            const images=await downloadImages(c.imageUrls);
            candidates.push({ ...description, source: sourceItem?new URL(sourceItem.url).hostname:c.source, url,
                publishedAt, canonicalUrl: url, eventKey, kind, dateOnly,
                eventRevision: sourceItem?.eventRevision?normKey(sourceItem.eventRevision):!sourceItem&&c.eventRevision?normKey(c.eventRevision):null, fingerprint, ...(images.length ? { images } : {}) });
        } catch { /* Unverifiable candidates are never staged. */ }
    }
    signal?.throwIfAborted();
    return { coverage: value.coverage, ...(message ? { message } : {}), candidates, rejected: value.candidates.length - candidates.length };
}
