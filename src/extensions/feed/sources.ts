import { createHash } from "node:crypto";
import { htmlToPlainText, parsePublicTarget, publicHttpsUrl, readPublic } from "./article.js";
import type { FeedSource, SourceItem } from "./types.js";

const DAY = 86_400_000;
const MAX_BYTES = 2 * 1024 * 1024;
const REPO = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/;
const fields = (v: unknown): Record<string, unknown> => {
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("Invalid source record");
    return v as Record<string, unknown>;
};
const string = (v: unknown, max: number) => {
    if (typeof v !== "string" || !v.trim() || v.length > max) throw new Error("Invalid source value");
    return v.trim();
};
const compact = (v: string, max = 12_000) => v.replace(/\s+/gu, " ").trim().slice(0, max);
const key = (v: string) => createHash("sha256").update(v).digest("hex");

function repository(raw: string): string {
    if (REPO.test(raw) && !raw.endsWith("/.") && !raw.endsWith("/..")) return raw.toLowerCase();
    const u = parsePublicTarget(raw);
    const repo = u.pathname.replace(/^\//, "").replace(/\/$/, "");
    if (u.hostname !== "github.com" || u.search || u.hash || !REPO.test(repo) || repo.endsWith("/.") || repo.endsWith("/.."))
        throw new Error("Expected a GitHub owner/repository");
    return repo.toLowerCase();
}

export function validateSource(raw: unknown): FeedSource {
    const v = fields(raw);
    const id = string(v.id, 100), name = string(v.name, 120);
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error("Invalid source id");
    if (v.kind !== "rss" && v.kind !== "github-releases" && v.kind !== "github-search" && v.kind !== "hn")
        throw new Error("Invalid source type");
    if (typeof v.enabled !== "boolean") throw new Error("Invalid source enabled");
    if (v.lastSuccessAt !== null && (typeof v.lastSuccessAt !== "number" || !Number.isSafeInteger(v.lastSuccessAt) || v.lastSuccessAt < 0))
        throw new Error("Invalid successful collection timestamp");
    let target = string(v.target, v.kind === "rss" ? 4096 : 300);
    if (v.kind === "rss") target = parsePublicTarget(target).href;
    else if (v.kind === "github-releases") target = repository(target);
    else if (/[^\x20-\x7e]/.test(target)) throw new Error("Use English source queries");
    return { id, name, kind: v.kind, target, enabled: v.enabled, lastSuccessAt: v.lastSuccessAt };
}

// Exact URL/repository identities and conservative same-provider English query matching.
// Quoted phrases, qualifiers, boolean operators and syntax are compared exactly after case/space normalization.
function queryIdentity(query:string){
    const normalized=query.trim().replace(/\s+/g," ").toLowerCase();
    if(!/^[a-z0-9 ]+$/.test(normalized)||/\b(?:and|or|not)\b/i.test(normalized))return {normalized};
    const words=new Set(normalized.split(" ").filter(word=>!["a","an","the"].includes(word)).map(word=>
        /^[a-z]{4,}s$/.test(word)&&!/(ss|us|is)$/.test(word)?word.slice(0,-1):word));
    return {normalized,words};
}
export function sameRecommendationSource(a:Pick<FeedSource,"kind"|"target">,b:Pick<FeedSource,"kind"|"target">):boolean{
    if(a.kind!==b.kind)return false;
    if(a.target===b.target)return true;
    if(a.kind==="rss"||a.kind==="github-releases"){
        try{const canonical=a.kind==="rss"?publicHttpsUrl:repository;return canonical(a.target)===canonical(b.target);}catch{return false;}
    }
    const x=queryIdentity(a.target),y=queryIdentity(b.target);
    if(x.normalized===y.normalized)return true;
    if(!x.words||!y.words||!x.words.size||!y.words.size)return false;
    return x.words.size===y.words.size&&[...x.words].every(word=>y.words!.has(word));
}
export function distinctRecommendations(candidates:readonly FeedSource[],existing:readonly FeedSource[]):FeedSource[]{
    const accepted:FeedSource[]=[];
    for(const source of candidates)if(!existing.some(item=>sameRecommendationSource(item,source))&&!accepted.some(item=>sameRecommendationSource(item,source)))accepted.push(source);
    return accepted;
}
/** Require an actual original publication timestamp with an explicit date and timezone. */
function publication(v: unknown): number | undefined {
    if (typeof v !== "string") return;
    const raw = v.trim();
    const iso = /^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i.exec(raw);
    const rfc = /^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),?\s+)?(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{4})\s+(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?\s+(?:GMT|UTC|[+-](?:[01]\d|2[0-3])[0-5]\d)$/i.exec(raw);
    if (!iso && !rfc) return;
    const year = Number(iso?.[1] ?? rfc?.[3]);
    const month = iso ? Number(iso[2]) : "jan feb mar apr may jun jul aug sep oct nov dec".split(" ").indexOf(rfc![2]!.toLowerCase()) + 1;
    const day = Number(iso?.[3] ?? rfc?.[1]);
    const calendar = new Date(Date.UTC(year, month - 1, day));
    if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day) return;
    const date = Date.parse(raw);
    return Number.isFinite(date) ? date : undefined;
}

type Xml = { name: string; attrs: Record<string, string>; parts: (Xml | string)[] };
function xmlText(raw: string): string {
    return raw.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|apos|quot);|&/gi, (entity, value: string | undefined) => {
        if (!value) throw new Error("Invalid XML entity");
        const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", apos: "'", quot: '"' };
        if (Object.hasOwn(named, value)) return named[value]!;
        const cp = value.startsWith("#x") ? Number.parseInt(value.slice(2), 16) : Number(value.slice(1));
        if (!Number.isSafeInteger(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) throw new Error("Invalid XML character");
        return String.fromCodePoint(cp);
    });
}

/** Read only XML data, no DTD/entity expansion or external XML resolution. */
function xml(raw: string): Xml {
    let root: Xml | undefined, pos = raw.charCodeAt(0) === 0xfeff ? 1 : 0, count = 0;
    const stack: Xml[] = [];
    const append = (value: string) => {
        if (!stack.length) { if (value.trim()) throw new Error("Invalid XML outside root"); }
        else stack.at(-1)!.parts.push(value);
    };
    const namePattern = /^[A-Za-z_][\w.:-]*/;
    while (pos < raw.length) {
        if (raw[pos] !== "<") {
            const end = raw.indexOf("<", pos);
            append(xmlText(raw.slice(pos, end < 0 ? raw.length : end)));
            pos = end < 0 ? raw.length : end; continue;
        }
        if (raw.startsWith("<!--", pos) || raw.startsWith("<?", pos) || raw.startsWith("<![CDATA[", pos)) {
            const isComment = raw.startsWith("<!--", pos), cdata = raw.startsWith("<![CDATA[", pos);
            const start = pos + (isComment ? 4 : cdata ? 9 : 2), closer = isComment ? "-->" : cdata ? "]]>" : "?>";
            const end = raw.indexOf(closer, start);
            if (end < 0) throw new Error("Incomplete XML");
            if (cdata) append(raw.slice(start, end));
            pos = end + closer.length; continue;
        }
        if (raw.startsWith("<!", pos)) throw new Error("XML declarations are not supported");
        if (raw.startsWith("</", pos)) {
            const end = raw.indexOf(">", pos + 2);
            if (end < 0 || stack.pop()?.name !== raw.slice(pos + 2, end).trim()) throw new Error("Unbalanced XML");
            pos = end + 1; continue;
        }
        const tag = namePattern.exec(raw.slice(pos + 1));
        if (!tag || ++count > 20_000 || stack.length > 48) throw new Error("Invalid or oversized XML");
        const node: Xml = { name: tag[0], attrs: Object.create(null), parts: [] };
        pos += 1 + tag[0].length;
        while (pos < raw.length && /\s/.test(raw[pos]!)) pos++;
        while (raw[pos] !== ">" && !raw.startsWith("/>", pos)) {
            const attr = namePattern.exec(raw.slice(pos));
            if (!attr || Object.hasOwn(node.attrs, attr[0])) throw new Error("Invalid XML attribute");
            pos += attr[0].length;
            while (/\s/.test(raw[pos] ?? "")) pos++;
            if (raw[pos++] !== "=") throw new Error("Invalid XML attribute");
            while (/\s/.test(raw[pos] ?? "")) pos++;
            const quote = raw[pos++];
            if (quote !== '"' && quote !== "'") throw new Error("Invalid XML attribute");
            const end = raw.indexOf(quote, pos);
            if (end < 0) throw new Error("Incomplete XML attribute");
            node.attrs[attr[0]] = xmlText(raw.slice(pos, end));
            pos = end + 1;
            while (/\s/.test(raw[pos] ?? "")) pos++;
        }
        const selfClose = raw.startsWith("/>", pos);
        pos += selfClose ? 2 : 1;
        if (stack.length) stack.at(-1)!.parts.push(node);
        else { if (root) throw new Error("Multiple XML roots"); root = node; }
        if (!selfClose) stack.push(node);
    }
    if (!root || stack.length) throw new Error("Incomplete XML document");
    return root;
}
const local = (name: string) => name.split(":").at(-1)!.toLowerCase();
const children = (node: Xml, name: string): Xml[] => node.parts.filter((v): v is Xml => typeof v !== "string" && local(v.name) === name);
const child = (node: Xml, name: string) => children(node, name)[0];
const content = (node: Xml): string => node.parts.map(v => typeof v === "string" ? v : content(v)).join(" ");
const value = (node: Xml, name: string) => { const item = child(node, name); return item ? compact(content(item)) : ""; };
const cleanMarkup = (text: string) => compact(htmlToPlainText(text));

function item(source: FeedSource, data: Omit<SourceItem, "sourceId">, now: number): SourceItem | undefined {
    const window = source.kind === "rss" || data.kind === "technical" ? 7 * DAY : 2 * DAY;
    if (data.publishedAt > now || data.publishedAt < now - window || !data.title.trim()) return;
    return { sourceId: source.id, ...data, title: compact(data.title, 300), text: compact(data.text, 12_000) };
}
async function download(url: string, fetcher?: typeof fetch, signal?: AbortSignal) {
    const result = await readPublic(url, MAX_BYTES, fetcher, signal);
    if (!result) throw new Error("Source request failed or response exceeded limit");
    return result;
}
async function json(url: URL, fetcher?: typeof fetch, signal?: AbortSignal): Promise<unknown> {
    const data = await download(url.href, fetcher, signal);
    // Structured source evidence must come from the actual provider, not a third-party redirect.
    if (new URL(data.url).origin !== url.origin) throw new Error("Unexpected source provider redirect");
    return JSON.parse(data.bytes.toString("utf8"));
}
function add(items: SourceItem[], source: FeedSource, data: Omit<SourceItem, "sourceId">, now: number) {
    const next = item(source, data, now); if (next) items.push(next);
}

async function rss(source: FeedSource, now: number, fetcher?: typeof fetch, signal?: AbortSignal): Promise<SourceItem[]> {
    const data = await download(source.target, fetcher, signal);
    const root = xml(data.bytes.toString("utf8")), atom = local(root.name) === "feed";
    const channel = local(root.name) === "rss" ? child(root, "channel") : undefined;
    const rdf = local(root.name) === "rdf";
    if (!atom && !channel && !rdf) throw new Error("Expected RSS or Atom");
    const rows = atom ? children(root, "entry") : children(channel ?? root, "item");
    if (rows.length > 1000) throw new Error("Too many feed entries");
    const items: SourceItem[] = [];
    for (const row of rows) {
        const publishedAt = publication(atom ? value(row, "published") : value(row, "pubdate"));
        if (publishedAt === undefined) continue;
        const linkNode = atom ? children(row, "link").find(l => !l.attrs.rel || l.attrs.rel === "alternate") : child(row, "link");
        const link = atom ? linkNode?.attrs.href : value(row, "link");
        if (!link) continue;
        let url: string;
        try {
            let base = data.url;
            for (const node of [root, channel, row, linkNode]) if (node?.attrs["xml:base"])
                base = parsePublicTarget(new URL(node.attrs["xml:base"]!, base).href).href;
            url = publicHttpsUrl(new URL(link, base).href);
        } catch { continue; }
        const title = cleanMarkup(value(row, "title"));
        const summary = cleanMarkup(atom ? value(row, "summary") || value(row, "content") : value(row, "description") || value(row, "encoded"));
        const id = key(url);
        add(items, source, { id, url, title, text: [title, summary].filter(Boolean).join("\n"), publishedAt, eventKey: "source-url-" + id, kind: "news", feedUrl: data.url }, now);
    }
    return items;
}

const GITHUB = "https://api.github.com";
function releaseTarget(raw: string): { repo: string; tag: string; url: string } | undefined {
    try {
        const url = publicHttpsUrl(raw), u = parsePublicTarget(url);
        const match = /^\/([^/]+)\/([^/]+)\/releases\/tag\/(.+)$/.exec(u.pathname);
        if (u.hostname !== "github.com" || u.search || !match) return;
        const repo = repository(match[1] + "/" + match[2]);
        const tag = decodeURIComponent(match[3]!);
        if (!tag || tag.length > 300 || /[\u0000-\u001f\u007f]/.test(tag)) return;
        return { repo, tag, url };
    } catch { return; }
}
export function isGitHubReleaseUrl(raw: string): boolean { return releaseTarget(raw) !== undefined; }
function releaseRecord(repo: string, raw: unknown): Omit<SourceItem, "sourceId"> | undefined {
    const row = fields(raw);
    if (row.draft === true) return;
    const publishedAt = publication(row.published_at);
    if (publishedAt === undefined) return;
    const tag = string(row.tag_name, 300);
    if (typeof row.id !== "number" || !Number.isSafeInteger(row.id) || row.id <= 0) throw new Error("Invalid GitHub release identity");
    const target = releaseTarget(string(row.html_url, 4096));
    if (!target || target.repo !== repo || target.tag !== tag) throw new Error("Invalid GitHub release URL");
    const title = typeof row.name === "string" && row.name.trim() ? row.name : tag;
    const id = "github-release-" + row.id;
    return { id, url: target.url, title, text: [title, tag, typeof row.body === "string" ? row.body : ""].join("\n"),
        publishedAt, eventKey: id, eventRevision: tag, kind: "technical" };
}
/** Active search can verify a release without relying on an HTML timestamp.
 * Only the exact GitHub release URL may select this fixed provider endpoint. */
export async function fetchGitHubRelease(raw: string, fetcher?: typeof fetch, signal?: AbortSignal): Promise<SourceItem | undefined> {
    const target = releaseTarget(raw);
    if (!target) return;
    try {
        const response = await json(new URL(`/repos/${target.repo}/releases/tags/${encodeURIComponent(target.tag)}`, GITHUB), fetcher, signal);
        const release = releaseRecord(target.repo, response);
        if (!release || release.url !== target.url || release.eventRevision !== target.tag) return;
        return { ...release, sourceId: "github-release", title: compact(release.title, 300), text: compact(release.text) };
    } catch { signal?.throwIfAborted(); return; }
}
async function releases(source: FeedSource, repo: string, now: number, fetcher?: typeof fetch, signal?: AbortSignal): Promise<SourceItem[]> {
    const items: SourceItem[] = [];
    // Release lists are not guaranteed to be sorted by published_at. Read full pages within the bound;
    // never stop at one old release and lose a delayed publication.
    for (let page = 1; page <= 4; page++) {
        const response = await json(new URL(`/repos/${repo}/releases?per_page=100&page=${page}`, GITHUB), fetcher, signal);
        if (!Array.isArray(response) || response.length > 100) throw new Error("Invalid GitHub releases response");
        for (const raw of response) {
            // Do not parse or retain historical release bodies outside the relevant window.
            const row = fields(raw), publishedAt = publication(row.published_at);
            if (publishedAt === undefined || publishedAt < now - 7 * DAY || publishedAt > now) continue;
            const data = releaseRecord(repo, row);
            if (data) add(items, source, data, now);
        }
        if (response.length < 100) return items;
    }
    throw new Error("GitHub release list exceeds collection limit");
}
async function githubSearch(source: FeedSource, now: number, fetcher?: typeof fetch, signal?: AbortSignal): Promise<SourceItem[]> {
    const url = new URL("/search/repositories", GITHUB);
    url.search = new URLSearchParams({ q: source.target, per_page: "3" }).toString();
    const response = fields(await json(url, fetcher, signal));
    if (response.incomplete_results !== false || !Array.isArray(response.items) || response.items.length > 3) throw new Error("Incomplete GitHub search response");
    const items: SourceItem[] = [];
    for (const raw of response.items) {
        const repo = repository(string(fields(raw).full_name, 140));
        items.push(...await releases(source, repo, now, fetcher, signal));
    }
    return items;
}
async function hn(source: FeedSource, now: number, fetcher?: typeof fetch, signal?: AbortSignal): Promise<SourceItem[]> {
    const items: SourceItem[] = [];
    for (let page = 0; page < 3; page++) {
        const url = new URL("https://hn.algolia.com/api/v1/search_by_date");
        url.search = new URLSearchParams({ query: source.target, tags: "story", numericFilters: "created_at_i>=" + Math.floor((now - 2 * DAY) / 1000), hitsPerPage: "100", page: String(page) }).toString();
        const response = fields(await json(url, fetcher, signal));
        if (!Array.isArray(response.hits) || response.hits.length > 100 || typeof response.nbPages !== "number" || !Number.isSafeInteger(response.nbPages) || response.nbPages < 0)
            throw new Error("Invalid Hacker News search response");
        for (const raw of response.hits) {
            const row = fields(raw), publishedAt = publication(row.created_at);
            if (publishedAt === undefined || typeof row.title !== "string" || !row.title.trim()) continue;
            const storyId = string(row.objectID, 24);
            if (!/^\d+$/.test(storyId)) throw new Error("Invalid Hacker News story identity");
            const id = "hn-story-" + storyId;
            const storyUrl = "https://news.ycombinator.com/item?id=" + storyId;
            add(items, source, { id, url: storyUrl, title: cleanMarkup(row.title), text: [cleanMarkup(row.title), typeof row.story_text === "string" ? cleanMarkup(row.story_text) : ""].join("\n"),
                publishedAt, eventKey: id, kind: "news" }, now);
        }
        if (page + 1 >= response.nbPages) return items;
    }
    throw new Error("Hacker News recent results exceed collection limit");
}

export async function collectSource(source: FeedSource, now: number, fetcher?: typeof fetch, signal?: AbortSignal): Promise<SourceItem[]> {
    const s = validateSource(source);
    signal?.throwIfAborted();
    const items = s.kind === "rss" ? await rss(s, now, fetcher, signal)
        : s.kind === "github-releases" ? await releases(s, s.target, now, fetcher, signal)
        : s.kind === "github-search" ? await githubSearch(s, now, fetcher, signal)
        : await hn(s, now, fetcher, signal);
    const unique = new Map<string, SourceItem>();
    for (const entry of items) if (!unique.has(entry.eventKey)) unique.set(entry.eventKey, entry);
    return [...unique.values()].sort((a, b) => b.publishedAt - a.publishedAt);
}

/** HN search is an index, not the original story. Confirm selected stories
 * directly against the public official HN item record before publication. */
export async function verifySourceItem(item: SourceItem, fetcher?: typeof fetch, signal?: AbortSignal): Promise<SourceItem | undefined> {
    if (!item.id.startsWith("hn-story-")) return item; // RSS and GitHub are collected from their original feeds/APIs.
    try {
        const id = item.id.slice("hn-story-".length);
        if (!/^\d{1,20}$/.test(id) || item.eventKey !== item.id || item.url !== "https://news.ycombinator.com/item?id=" + id || item.kind !== "news") return;
        const row = fields(await json(new URL("https://hacker-news.firebaseio.com/v0/item/" + id + ".json"), fetcher, signal));
        if (String(row.id) !== id || row.type !== "story" || row.deleted === true || row.dead === true ||
            typeof row.time !== "number" || !Number.isSafeInteger(row.time) || row.time * 1000 !== item.publishedAt ||
            typeof row.title !== "string") return;
        const title = cleanMarkup(row.title), text = compact([title, typeof row.text === "string" ? cleanMarkup(row.text) : ""].join("\n"));
        if (compact(title, 300) !== item.title || text !== item.text) return;
        return { ...item, title: compact(title, 300), text };
    } catch { signal?.throwIfAborted(); return; }
}