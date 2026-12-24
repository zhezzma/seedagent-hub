import { parse, serialize, type DefaultTreeAdapterMap } from "parse5";
import { init, parse as parseImports } from "es-module-lexer";
import postcss from "postcss";
import valueParser from "postcss-value-parser";

export interface PreviewRewriteContext {
    /** Actual upstream browser address, not the numeric transport address. */
    upstreamUrl: URL;
    /** Absolute public URL for this preview, ending with a slash. */
    prefix: string;
    /** Original and numeric loopback authorities both refer to this preview. */
    origins: ReadonlySet<string>;
    budget?: { count:number; extra:number };
}

class PreviewRewriteLimitError extends Error {}
export function rewritePreviewUrl(value: string, ctx: PreviewRewriteContext): string {
    const raw = value.trim();
    if (!raw || raw.startsWith("#") || /^(?:data|blob|mailto|tel):/i.test(raw)) return value;
    try {
        const url = new URL(raw, ctx.upstreamUrl);
        if (!ctx.origins.has(url.origin)) return value; // CSP blocks other network origins.
        const mapped=ctx.prefix+url.pathname.slice(1)+url.search+url.hash;
        const budget=ctx.budget??(ctx.budget={count:0,extra:0});
        budget.count++;budget.extra+=Math.max(0,mapped.length-value.length);
        if(budget.count>50000||budget.extra>8*1024**2)throw new PreviewRewriteLimitError("Preview resource rewrite limit exceeded");
        return mapped;
    } catch(error) { if(error instanceof PreviewRewriteLimitError)throw error;return value; }
}

function rewriteValues(value: string, ctx: PreviewRewriteContext, isImport = false): string {
    const parsed = valueParser(value);
    if (isImport) {
        const first = parsed.nodes.find(n => n.type !== "space" && n.type !== "comment");
        if (first?.type === "string") first.value = rewritePreviewUrl(first.value, ctx);
    }
    parsed.walk(n => {
        if (n.type !== "function" || n.value.toLowerCase() !== "url") return;
        const first = n.nodes.find(x => x.type === "word" || x.type === "string");
        if (first) first.value = rewritePreviewUrl(first.value, ctx);
        return false;
    });
    return parsed.toString();
}
export function rewritePreviewCss(text: string, ctx: PreviewRewriteContext): string {
    try {
        const root = postcss.parse(text);
        root.walkDecls(decl => { decl.value = rewriteValues(decl.value, ctx); });
        root.walkAtRules("import", rule => { rule.params = rewriteValues(rule.params, ctx, true); });
        return root.toString();
    } catch(error) { if(error instanceof PreviewRewriteLimitError)throw error;return text; } // Invalid CSS is not interpreted by the proxy; CSP still restricts loads.
}
export async function rewritePreviewJs(text: string, ctx: PreviewRewriteContext): Promise<string> {
    await init;
    try {
        const [imports] = parseImports(text);
        let result = text;
        for (const item of [...imports].reverse()) {
            const value = item.n;
            if (!value || !/^(?:[./]|https?:\/\/)/i.test(value)) continue;
            const replacement = rewritePreviewUrl(value, ctx);
            if (replacement === value) continue;
            const encoded = item.d >= 0 ? JSON.stringify(replacement) : replacement.replace(/["']/g, char=>char==="'"?"%27":"%22");
            result = result.slice(0, item.s) + encoded + result.slice(item.e);
        }
        return result;
    } catch(error) { if(error instanceof PreviewRewriteLimitError)throw error;return text; } // Do not corrupt ordinary JS when it is not a parseable module.
}

// The frame is an opaque, sandboxed origin. Only requests to the selected
// preview can pass CSP; this small bridge fixes common root-relative application
// fetch/XHR calls. It never receives or reads the host's bearer credential.
function clientBridge(ctx: PreviewRewriteContext): string {
    const config = JSON.stringify({ prefix: ctx.prefix, origins: [...ctx.origins], origin: new URL(ctx.prefix).origin }).replace(/</g, "\\u003c");
    return `(()=>{const c=${config};const map=(input)=>{const u=new URL(String(input),document.baseURI);if(u.href.startsWith(c.prefix))return u.href;if(c.origins.includes(u.origin)||u.origin===c.origin)return c.prefix+u.pathname.slice(1)+u.search+u.hash;return u.href;};
const f=window.fetch.bind(window);window.fetch=function(input,init){try{if(input instanceof Request){const url=map(input.url);return f(url===input.url?input:new Request(url,input),init)}return f(map(input),init)}catch(e){return Promise.reject(e)}};
const open=XMLHttpRequest.prototype.open;XMLHttpRequest.prototype.open=function(method,url,...rest){return open.call(this,method,map(url),...rest)};
const attrs=new Set(["src","href","action","formaction","poster","data"]);
const mapAttr=(name,value)=>{try{return attrs.has(String(name).toLowerCase())?map(value):value}catch{return value}};
const oldSet=Element.prototype.setAttribute;Element.prototype.setAttribute=function(name,value){return oldSet.call(this,name,mapAttr(name,value))};
for(const [klass,key] of [[HTMLImageElement,"src"],[HTMLScriptElement,"src"],[HTMLLinkElement,"href"],[HTMLAnchorElement,"href"],[HTMLFormElement,"action"],[HTMLSourceElement,"src"],[HTMLVideoElement,"src"],[HTMLVideoElement,"poster"],[HTMLAudioElement,"src"],[HTMLIFrameElement,"src"]]){
 try{let p=klass.prototype,d;while(p&&!(d=Object.getOwnPropertyDescriptor(p,key)))p=Object.getPrototypeOf(p);if(d?.set&&d.configurable)Object.defineProperty(klass.prototype,key,{configurable:true,enumerable:d.enumerable,get:d.get,set(v){d.set.call(this,mapAttr(key,v))}})}catch{}
}
})();`;
}
type Node = DefaultTreeAdapterMap["node"];
type Element = DefaultTreeAdapterMap["element"];
const TEXT = "#text";
function isElement(node: Node): node is Element { return "tagName" in node; }
function children(node: Node): Node[] { return "childNodes" in node ? node.childNodes : []; }
const urlAttributes = new Set(["src", "href", "action", "formaction", "poster", "data", "xlink:href"]);
export async function rewritePreviewHtml(text: string, ctx: PreviewRewriteContext): Promise<string> {
    const doc = parse(text);
    ctx.budget??={count:0,extra:0};
    let head: Element | undefined;
    // Preserve original document-relative URLs, including an upstream <base>.
    let effective = ctx;
    function scan(node: Node) {
        if (isElement(node)) {
            if (node.tagName === "head") head = node;
            if (node.tagName === "base") {
                const href = node.attrs.find(a=>a.name==="href")?.value;
                if (href) try { const u = new URL(href, ctx.upstreamUrl); if (ctx.origins.has(u.origin)) effective={ ...ctx, upstreamUrl:u }; } catch {}
            }
        }
        for (const child of children(node)) scan(child);
    }
    scan(doc);
    let nodes=0;
    async function walk(node: Node) {
        if(++nodes>150000)throw new PreviewRewriteLimitError("Preview document node limit exceeded");
        if (isElement(node)) {
            // Upstream restrictions must not be silently relaxed. Existing CSP
            // meta elements remain, but meta refresh is transformed like links.
            for (const attr of node.attrs) {
                if (urlAttributes.has(attr.name)) attr.value = rewritePreviewUrl(attr.value, node.tagName==="base"?ctx:effective);
                else if (attr.name === "style") attr.value = rewriteValues(attr.value, effective);
                else if (attr.name === "srcset") {
                    // URI tokens are whitespace-separated from their descriptor;
                    // do not split the comma inside a data URI.
                    if (!attr.value.includes("data:")) attr.value = attr.value.split(",").map(part=>{
                        const match=/^(\s*)(\S+)(.*)$/.exec(part);return match?match[1]+rewritePreviewUrl(match[2]!,effective)+match[3]:part;
                    }).join(",");
                }
            }
            if (node.tagName==="meta" && node.attrs.some(a=>a.name==="http-equiv"&&a.value.toLowerCase()==="refresh")) {
                const content=node.attrs.find(a=>a.name==="content");
                if(content)content.value=content.value.replace(/(url\s*=\s*)(.+)$/i,(_,a:string,b:string)=>a+rewritePreviewUrl(b.replace(/^['"]|['"]$/g,""),effective));
            }
            if(node.tagName==="style" || (node.tagName==="script"&&node.attrs.some(a=>a.name==="type"&&a.value==="module")&&!node.attrs.some(a=>a.name==="src"))) {
                for(const child of node.childNodes)if(child.nodeName===TEXT&&"value" in child){
                    child.value=node.tagName==="style"?rewritePreviewCss(child.value,effective):await rewritePreviewJs(child.value,effective);
                }
            }
        }
        for(const child of children(node))await walk(child);
    }
    await walk(doc);
    if(head) {
        const fragment=parse(`<!doctype html><html><head><script>${clientBridge(ctx)}</script></head><body></body></html>`);
        const html=fragment.childNodes.find(isElement);
        const script=html?.childNodes.find(n=>isElement(n)&&n.tagName==="head");
        if(script&&isElement(script)){
            const bridge=script.childNodes.find(n=>isElement(n)&&n.tagName==="script");
            if(bridge){bridge.parentNode=head;head.childNodes.unshift(bridge);}
        }
    }
    return serialize(doc);
}
