import { createHash } from "node:crypto";
import { htmlToPlainText, parsePublicTarget, publicHttpsUrl, readPublic } from "./article.js";
import { parse, type DefaultTreeAdapterMap } from "parse5";
import { isSourceMode, type FeedSource, type SourceItem, type SourcePage } from "./types.js";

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

export function validateSource(raw: unknown): FeedSource {
    const v = fields(raw);
    const id = string(v.id, 100), name = string(v.name, 120);
    const { enabled, lastSuccessAt, target: rawTarget } = v;
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error("Invalid source id");
    if (!isSourceMode(v)) throw new Error("Invalid source type or extraction instruction");
    if (typeof enabled !== "boolean") throw new Error("Invalid source enabled");
    if (lastSuccessAt !== null && (typeof lastSuccessAt !== "number" || !Number.isSafeInteger(lastSuccessAt) || lastSuccessAt < 0))
        throw new Error("Invalid successful collection timestamp");
    const target = string(parsePublicTarget(string(rawTarget, 4096)).href, 4096);
    const base = { id, name, target, enabled, lastSuccessAt };
    if (v.kind === "ai") return { ...base, kind: v.kind, instruction: v.instruction.trim() };
    return { ...base, kind: v.kind };
}

export function sameRecommendationSource(a:FeedSource,b:FeedSource):boolean {
    return a.kind===b.kind && publicHttpsUrl(a.target)===publicHttpsUrl(b.target);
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
export async function collectRss(source: FeedSource, now: number, fetcher?: typeof fetch, signal?: AbortSignal): Promise<SourceItem[]> {
    if (source.kind !== "rss") throw new Error("Expected RSS source");
    signal?.throwIfAborted();
    const data = await download(source.target, fetcher, signal);
    const root = xml(data.bytes.toString("utf8")), atom = local(root.name) === "feed";
    const channel = local(root.name) === "rss" ? child(root, "channel") : undefined;
    const rdf = local(root.name) === "rdf";
    if (!atom && !channel && !rdf) throw new Error("Expected RSS or Atom");
    const rows = atom ? children(root, "entry") : children(channel ?? root, "item");
    if (rows.length > 1000) throw new Error("Too many feed entries");
    const items = new Map<string, SourceItem>();
    for (const row of rows) {
        const publishedAt = publication(atom ? value(row, "published") : value(row, "pubdate"));
        if (publishedAt === undefined || publishedAt > now || publishedAt < now - 7 * DAY) continue;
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
        if (title && !items.has(id)) items.set(id, { sourceId: source.id, id, url, title: compact(title, 300),
            text: compact([title, summary].join(" ")), publishedAt, eventKey: "source-url-" + id, kind: "news", feedUrl: data.url });
    }
    return [...items.values()].sort((a,b) => b.publishedAt - a.publishedAt);
}

/** Capture the page once per run. Keep each list entry's own links beside its text so
 * the Agent can cite a destination without borrowing evidence from a different row. */
export async function collectPage(source: FeedSource, fetcher?: typeof fetch, signal?: AbortSignal, budget = 24_000): Promise<SourcePage> {
    if (source.kind !== "ai") throw new Error("Expected AI page source");
    const data = await download(source.target, fetcher, signal);
    if (!["text/html", "application/xhtml+xml", "text/plain"].includes(data.contentType)) throw new Error("Expected a readable web page");
    const page: SourcePage = { sourceId: source.id, url: publicHttpsUrl(data.url), sections: [], truncated: false };
    const sections: SourcePage["sections"] = [];
    const chunks: string[] = [], links = new Set<string>();
    const flush = () => {
        const text = chunks.join(" ").replace(/\s+/gu, " ").trim();
        if (text) sections.push({ text, links: [...links] });
        chunks.length = 0; links.clear();
    };
    type Node = DefaultTreeAdapterMap["node"];
    type Element = DefaultTreeAdapterMap["element"];
    const attr = (node: Element, name: string) => node.attrs.find(a => a.name === name)?.value;
    const hidden = (node: Element) => ["script", "style", "template", "noscript", "svg", "select", "nav", "head"].includes(node.tagName) ||
        attr(node, "hidden") !== undefined || attr(node, "aria-hidden") === "true" ||
        (node.tagName === "details" && attr(node, "open") === undefined) ||
        ["menu", "navigation", "listbox"].includes(attr(node, "role") ?? "");
    // Repeated linked div siblings commonly represent independent cards. Do not
    // split ordinary inner text containers in a card just because they are divs.
    const linked = new WeakMap<Node, boolean>();
    const hasLink = (node: Node): boolean => {
        const cached = linked.get(node);
        if (cached !== undefined) return cached;
        const value = !("tagName" in node && hidden(node)) &&
            ("tagName" in node && node.tagName === "a" && !!attr(node, "href") ||
             "childNodes" in node && node.childNodes.some(hasLink));
        linked.set(node, value);
        return value;
    };
    let base = data.url;
    const walk = (node: Node, inherited?: string, card = false, inItem = false) => {
        if ("value" in node && node.nodeName === "#text") {
            chunks.push(node.value);
            if (inherited && node.value.trim()) links.add(inherited);
            return;
        }
        if (!("childNodes" in node)) return;
        let boundary = card, item = false, href = inherited;
        if ("tagName" in node) {
            if (node.tagName === "head") {
                for (const child of node.childNodes) {
                    if (!("tagName" in child) || child.tagName !== "base") continue;
                    const href = attr(child, "href");
                    // An invalid base is ignored, like browsers do; the first valid one wins.
                    if (href) { try { base = new URL(href, data.url).href; break; } catch { /* Not a usable base URL. */ } }
                }
                return;
            }
            if (hidden(node)) return;
            // Image-only links can be the actual destination of an otherwise textual card.
            if (node.tagName === "img" && inherited) links.add(inherited);
            item = ["article", "li", "tr"].includes(node.tagName) || ["article", "listitem", "row"].includes(attr(node, "role") ?? "");
            boundary ||= item || (!inItem && ["main", "section"].includes(node.tagName));
            if (node.tagName === "a") {
                const target = attr(node, "href");
                href = undefined;
                if (target && !target.startsWith("#")) {
                    try { href = publicHttpsUrl(new URL(target, base).href); } catch { /* Not a public HTTPS destination. */ }
                }
            }
        }
        if (boundary) flush();
        const cards = new Set(node.childNodes.filter(child => "tagName" in child && child.tagName === "div" && hasLink(child)));
        // An article row or card is one entry, including its inner section/div containers.
        const withinItem = inItem || item || card;
        for (const child of node.childNodes) walk(child, href, !withinItem && cards.size > 1 && cards.has(child), withinItem);
        if (boundary) flush();
    };
    const raw = data.bytes.toString("utf8");
    if (data.contentType === "text/plain") chunks.push(raw);
    else walk(parse(raw));
    flush();
    // Keep the page in reading order: a ranking's first rows matter most. Limit the count
    // so every kept section can keep at least 64 characters, then reserve a fair share of
    // the budget for each remaining section instead of exhausting it at the front.
    // Every omission or truncation is explicitly reported.
    const limit = Math.min(Math.floor(budget / 64), sections.length);
    const selected = sections.slice(0, limit);
    page.truncated = selected.length < sections.length;
    const cost = (section: SourcePage["sections"][number]) => section.text.length + 24 + section.links.reduce((sum, url) => sum + url.length + 4, 0);
    let remainingCost = selected.reduce((sum, section) => sum + cost(section), 0);
    for (const [i, section] of selected.entries()) {
        const size = cost(section);
        const allowance = remainingCost <= budget ? size : Math.min(size, Math.floor(budget / (selected.length - i)));
        let textBudget = allowance - 24;
        const retained: string[] = [];
        for (const url of section.links) {
            if (url.length + 4 > textBudget - Math.min(section.text.length, 64)) { page.truncated = true; continue; }
            retained.push(url);
            textBudget -= url.length + 4;
        }
        const text = section.text.slice(0, textBudget);
        if (text.length !== section.text.length) page.truncated = true;
        page.sections.push({ text, links: retained });
        budget -= text.length + 24 + retained.reduce((sum, url) => sum + url.length + 4, 0);
        remainingCost -= size;
    }
    if (!page.sections.length) throw new Error("No readable content on the page");
    return page;
}

// Only active research on a specific release uses its original API record, not a subscription kind.
const GITHUB = "https://api.github.com";
function releaseTarget(raw: string): { repo: string; tag: string; url: string } | undefined {
    try {
        const url = publicHttpsUrl(raw), u = parsePublicTarget(url);
        const match = /^\/([^/]+)\/([^/]+)\/releases\/tag\/(.+)$/.exec(u.pathname);
        if (u.hostname !== "github.com" || u.search || !match) return;
        const repo = (match[1] + "/" + match[2]).toLowerCase();
        if (!REPO.test(repo) || repo.endsWith("/.") || repo.endsWith("/..")) return;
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
