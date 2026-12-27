import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { fetchArticle, fetchImage } from "./article.js";
import type { FeedCandidate, FeedReadImage, VerifiedCandidate, VerifiedSubmission } from "./types.js";

const tracking = /^(utm_.+|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|_ga|ref_src)$/i;
export function publicHttpsUrl(raw: string): string {
    if (raw.length > 4096) throw new Error("Invalid source URL");
    const u = new URL(raw);
    const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    // URL-level checks; the original page is read through Feed's own reader.
    if (u.protocol !== "https:" || u.username || u.password || (u.port && u.port !== "443") ||
        !host.includes(".") || isIP(host) || /(?:^|\.)(?:localhost|local|internal|test|invalid|onion|lan)$/.test(host)) {
        throw new Error("Only public HTTPS source URLs are accepted");
    }
    u.hash = "";
    for (const key of [...u.searchParams.keys()]) if (tracking.test(key)) u.searchParams.delete(key);
    u.searchParams.sort();
    return u.href;
}
const normal = (v: string) => v.normalize("NFKC").replace(/\s+/gu, " ").trim();
const normKey = (v: string) => normal(v).toLocaleLowerCase().replace(/[\p{P}\p{S}\s]+/gu, "");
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
function parseCandidate(raw: unknown): FeedCandidate {
    const v = row(raw);
    if (v.kind !== "news" && v.kind !== "reference") throw new Error("Invalid content kind");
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
        eventKey: text(v.eventKey, "event identity", 240, 4),
        ...(v.eventRevision !== undefined ? { eventRevision: text(v.eventRevision, "changed fact/version", 180, 3) } : {}),
        kind: v.kind, proof,
        ...(imageUrls.length ? { imageUrls: [...new Set(imageUrls)] } : {}),
    };
}
/** Verify every candidate against the public original page fetched now; model text alone is never proof. */
export async function verifySubmission(raw: unknown, now: number, limit: number, fetcher?: typeof globalThis.fetch,signal?:AbortSignal): Promise<VerifiedSubmission> {
    const value = row(raw);
    if (value.coverage !== "complete" && value.coverage !== "partial" && value.coverage !== "failed") throw new Error("Invalid coverage");
    if (!Array.isArray(value.candidates) || value.candidates.length > Math.min(16, limit)) throw new Error("Too many candidates");
    const message = value.message === undefined ? undefined : text(value.message, "coverage message", 500);
    if (value.coverage !== "complete" && !message) throw new Error("Partial/failed coverage requires a reason");
    if (value.coverage === "failed" && value.candidates.length) throw new Error("Failed coverage cannot publish candidates");
    const candidates: VerifiedCandidate[] = [];
    let remainingImageBytes = 16 * 1024 * 1024,remainingImageRequests=32;
    for (const input of value.candidates) {
        signal?.throwIfAborted();
        try {
            const c = parseCandidate(input);
            const url = publicHttpsUrl(c.url);
            let text;
            try { text = await fetchArticle(url, fetcher,signal); } catch { text = undefined; }
            if (!text) continue;
            const body = normal(text);
            for (const p of c.proof) {
                if (!body.includes(normal(p.quote))) throw new Error("Original quote not found");
            }
            let publishedAt:number|null=null,dateOnly=false;
            if(c.publishedAt){
                const raw=c.publishedAt;
                const match=/^(\d{4}-\d{2}-\d{2})(?:T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d))?$/.exec(raw);
                if(!match||!c.dateQuote||!body.includes(normal(c.dateQuote)))throw new Error("Unverified source date");
                const day=match[1]!,dayKey=Date.parse(day+"T00:00:00Z"),date=Date.parse(raw);
                if(!Number.isFinite(dayKey)||new Date(dayKey).toISOString().slice(0,10)!==day||!Number.isFinite(date))throw new Error("Invalid source date");
                const [year,month,dayOfMonth]=day.split("-");
                const dateText=normal(c.dateQuote).toLowerCase(),monthDate=new Date(Date.UTC(2000,Number(month)-1,1));
                const months=["short","long"].map(month=>monthDate.toLocaleString("en",{month:month as "short"|"long",timeZone:"UTC"}).toLowerCase()).join("|");
                const d="0?"+Number(dayOfMonth),m="0?"+Number(month);
                const numeric=new RegExp("(?<!\\d)"+year+"[-/.\\u5e74]"+m+"[-/.\\u6708]"+d+"(?:\\u65e5|T|\\b|$)","i");
                const english=new RegExp("\\b(?:(?:"+months+")\\s+"+d+"(?:,)?\\s+"+year+"|"+d+"\\s+(?:"+months+")\\s+"+year+")\\b","i");
                if(!numeric.test(dateText)&&!english.test(dateText)&&!normal(c.dateQuote).includes(raw))throw new Error("Invalid source date");
                // Only a complete exact timestamp quoted in the verified text has time precision.
                dateOnly=raw===day||!normal(c.dateQuote).includes(raw);
                publishedAt=dateOnly?dayKey:date;
                if(publishedAt>now+86_400_000)throw new Error("Invalid source date");
            }
            if(c.kind==="news"&&publishedAt===null)throw new Error("News needs a verified date");
            if(c.eventRevision&&!body.includes(normal(c.eventRevision)))throw new Error("Unverified new revision");
            const eventKey = normKey(c.eventKey);
            if (eventKey.length < 4) throw new Error("Invalid event identity");
            const fingerprint = createHash("sha256").update(normKey(c.title) + "\n" + normKey(c.summary)).digest("hex");
            // The Agent chooses the pictures; the feed downloads each URL it submitted, in order.
            const images: FeedReadImage[] = [];
            for (const imageUrl of c.imageUrls ?? []) {
                signal?.throwIfAborted();
                if (remainingImageBytes <= 0||remainingImageRequests<=0) break;
                remainingImageRequests--;
                const image = await fetchImage(imageUrl, fetcher,signal);
                if (image) {
                    const size=Buffer.byteLength(image.base64,"base64");
                    if(size<=remainingImageBytes){images.push(image);remainingImageBytes-=size;}
                }
            }
            candidates.push({ title: c.title, summary: c.summary, reason: c.reason, source: c.source, url,
                publishedAt, canonicalUrl: url, eventKey, kind: c.kind, dateOnly,
                eventRevision: c.eventRevision ? normKey(c.eventRevision) : null, fingerprint, ...(images.length ? { images } : {}) });
        } catch { /* Unverifiable candidates are never staged. */ }
    }
    signal?.throwIfAborted();
    return { coverage: value.coverage, ...(message ? { message } : {}), candidates, rejected: value.candidates.length - candidates.length };
}
