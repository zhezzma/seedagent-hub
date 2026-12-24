/** Private development previews. An authenticated caller explicitly opens one
 * loopback port; an ephemeral capability serves only that port. It is not an
 * unrestricted network proxy and never supplies host authorization to a page. */
import { Hono, type Context } from "hono";
import { reply, fail, type ExtensionContext, type HostAuthPrincipal } from "@seedagent/sdk";
import { rewritePreviewCss, rewritePreviewHtml, rewritePreviewJs, rewritePreviewUrl } from "./preview-rewrite.js";

export const PREVIEW_PREFIX = "/extension-private/project-runtime";
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const MAX_PREVIEWS = 32;
const MAX_IN_FLIGHT = 16;
const MAX_REQUEST = 2 * 1024 ** 2;
const MAX_TEXT = 8 * 1024 ** 2;
const MAX_REWRITE_OUTPUT = 16 * 1024 ** 2;
const MAX_BODY = 48 * 1024 ** 2;
const TIMEOUT = 20_000;
const METHODS = new Set(["GET","HEAD","POST","PUT","PATCH","DELETE","OPTIONS"]);
class PreviewError extends Error {
    constructor(message: string, readonly status = 400) { super(message); }
}
export interface PreviewTarget { display: URL; transportOrigin: string; origins: Set<string> }
export function validatePreviewTarget(input: unknown, serverPort: number): PreviewTarget {
    if (typeof input!=="string" || input.length>4096 || /[\u0000-\u0020\u007f\\]/.test(input) || !/^https?:\/\//i.test(input)) throw new PreviewError("Enter a valid HTTP(S) loopback URL");
    let url: URL;
    try { url=new URL(input); } catch { throw new PreviewError("Invalid preview URL"); }
    const port=Number(url.port || (url.protocol==="https:"?443:80));
    const hostname=url.hostname.toLowerCase();
    const mapped=/^\[::ffff:(7f[0-9a-f]{2}):([0-9a-f]{1,4})\]$/i.exec(hostname);
    const host=hostname==="localhost"||hostname==="localhost."?"127.0.0.1":mapped
        ? [parseInt(mapped[1]!,16)>>>8,parseInt(mapped[1]!,16)&255,parseInt(mapped[2]!,16)>>>8,parseInt(mapped[2]!,16)&255].join("."):hostname;
    // Only numeric loopback addresses. DNS aliases, LAN hosts, link-local and
    // cloud metadata are never resolved; user must explicitly choose a dev port.
    if(url.username||url.password||(!/^127(?:\.\d{1,3}){3}$/.test(host)&&host!=="[::1]")||
        !Number.isInteger(port)||port<1024||port>65535||port===serverPort)throw new PreviewError("Only explicit loopback development ports are allowed");
    const transportOrigin=url.protocol+"//"+host+":"+port;
    const origins=new Set([url.origin,transportOrigin]);
    if(host==="127.0.0.1")origins.add(url.protocol+"//localhost:"+port);
    return {display:url,transportOrigin,origins};
}
function gatewayOrigin(raw: unknown):string {
    if(typeof raw!=="string"||raw.length>512)throw new PreviewError("Invalid gateway origin");
    try { const u=new URL(raw);if(!["http:","https:"].includes(u.protocol)||u.username||u.password||u.pathname!=="/"||u.search||u.hash)throw 0;return u.origin; }
    catch{throw new PreviewError("Invalid gateway origin");}
}
function samePrincipal(a:HostAuthPrincipal,b:HostAuthPrincipal) {
    return a.kind===b.kind&&(a.kind==="owner"||b.kind==="device"&&a.id===b.id);
}
interface Entry {
    id:string; agentId:string; principal:HostAuthPrincipal; target:PreviewTarget;
    publicOrigin:string; expiresAt:number; requests:Set<AbortController>; detach:()=>void;
}
function capPath(id:string){return PREVIEW_PREFIX+"/"+id+"/";}
function safeHeaders(entry?:Entry):Headers {
    const h=new Headers({"Cache-Control":"no-store","Referrer-Policy":"no-referrer","X-Content-Type-Options":"nosniff","Cross-Origin-Resource-Policy":"cross-origin","Access-Control-Allow-Origin":"null","Vary":"Origin"});
    const source=entry ? entry.publicOrigin+capPath(entry.id) : "'none'";
    // Even if the capability is opened as a top-level URL rather than an
    // iframe, CSP gives it an opaque origin. No host localStorage or cookies.
    h.set("Content-Security-Policy",[
        "sandbox allow-scripts allow-forms",
        "default-src 'none'",
        "script-src 'unsafe-inline' 'unsafe-eval' "+source,
        "style-src 'unsafe-inline' "+source,
        "img-src data: blob: "+source,
        "media-src data: blob: "+source,
        "font-src data: "+source,
        "connect-src "+source,
        "worker-src blob: "+source,
        "frame-src "+source,
        "form-action "+source,
        "base-uri "+source,
        "object-src 'none'",
    ].join("; "));
    return h;
}
function errorResponse(message:string,status:number,entry?:Entry){
    const headers=safeHeaders(entry);headers.set("Content-Type","text/plain; charset=utf-8");
    return new Response(message,{status,headers});
}
async function limitedBytes(stream:ReadableStream<Uint8Array>|null,limit:number,signal:AbortSignal):Promise<Uint8Array<ArrayBuffer>> {
    if(!stream)return new Uint8Array(0);
    const reader=stream.getReader(),parts:Uint8Array[]=[];let size=0;
    const cancel=()=>{void reader.cancel().catch(()=>{});};
    signal.addEventListener("abort",cancel,{once:true});if(signal.aborted)cancel();
    try{
        for(;;){
            const {done,value}=await reader.read();if(signal.aborted)throw new PreviewError("Preview request stopped or timed out",502);if(done)break;
            size+=value.byteLength;
            if(size>limit){void reader.cancel().catch(()=>{});throw new PreviewError("Preview payload exceeds the size limit",413);}
            parts.push(value);
        }
        const all=new Uint8Array(size);let offset=0;
        for(const part of parts){all.set(part,offset);offset+=part.byteLength;}
        return all;
    }finally{signal.removeEventListener("abort",cancel);reader.releaseLock();}
}

// Large game textures and media use backpressure rather than buffering a
// complete asset per concurrent browser request. Timeout/revocation also
// releases an unread response (e.g. navigating away before it loads).
function limitedStream(source:ReadableStream<Uint8Array>,limit:number,signal:AbortSignal,finish:()=>void):ReadableStream<Uint8Array>{
    const reader=source.getReader();let total=0,done=false,detach=()=>{};
    const complete=()=>{if(done)return;done=true;detach();finish();};
    return new ReadableStream<Uint8Array>({
        start(controller){
            const abort=()=>{if(done)return;complete();controller.error(new Error("Preview stopped"));void reader.cancel().catch(()=>{});};
            signal.addEventListener("abort",abort,{once:true});detach=()=>signal.removeEventListener("abort",abort);
            if(signal.aborted)abort();
        },
        async pull(controller){
            if(done)return;
            try{
                const next=await reader.read();if(done)return;
                if(next.done){complete();controller.close();return;}
                total+=next.value.byteLength;
                if(total>limit){complete();controller.error(new Error("Preview asset exceeds the size limit"));void reader.cancel().catch(()=>{});return;}
                controller.enqueue(next.value);
            }catch(error){if(!done){complete();controller.error(error);}}
        },
        cancel(reason){complete();return reader.cancel(reason);},
    });
}

export class PrivatePreviews {
    private entries=new Map<string,Entry>();
    private timer:ReturnType<typeof setInterval>|undefined;
    private inflight=0;
    constructor(private ctx:ExtensionContext,private now=Date.now,private fetcher:typeof fetch=fetch){}
    start(){this.timer??=setInterval(()=>this.sweep(),30_000);this.timer.unref?.();}
    shutdown(){clearInterval(this.timer);this.timer=undefined;for(const id of this.entries.keys())this.drop(id);}
    removeAgent(agentId:string){for(const entry of this.entries.values())if(entry.agentId===agentId)this.drop(entry.id);}
    private available(agentId:string){
        return !!agentId&&!/[\\/:\u0000]/.test(agentId)&&agentId!=="."&&agentId!==".."&&!/[. ]$/.test(agentId)
            &&this.ctx.agents.has(agentId)&&!this.ctx.agents.isExtensionDisabled(this.ctx.id,agentId);
    }
    private valid(e:Entry){return e.expiresAt>this.now()&&!this.ctx.host.isShuttingDown()&&this.available(e.agentId)&&this.ctx.host.isAuthPrincipalActive(e.principal);}
    private sweep(){for(const e of this.entries.values())if(!this.valid(e))this.drop(e.id);}
    private drop(id:string){
        const e=this.entries.get(id);if(!e)return;
        this.entries.delete(id);e.detach();
        for(const request of e.requests)request.abort();
    }
    private requirePrincipal(req:Request,agentId:string) {
        const principal=this.ctx.host.authPrincipal(req);
        if(!principal||!this.ctx.host.isAuthPrincipalActive(principal))throw new PreviewError("Authorization required",401);
        if(!this.available(agentId))throw new PreviewError("Project runtime unavailable",404);
        if(this.ctx.host.isShuttingDown())throw new PreviewError("Server is shutting down",503);
        return principal;
    }
    open(req:Request,agentId:string,input:unknown,origin:unknown) {
        const principal=this.requirePrincipal(req,agentId);
        const target=validatePreviewTarget(input,this.ctx.config.host().serverPort),publicOrigin=gatewayOrigin(origin);
        this.sweep();
        if(this.entries.size>=MAX_PREVIEWS)throw new PreviewError("Too many previews; close an existing preview",429);
        const {id,expiresAt}=this.ctx.host.privateRoutes.issue(req,agentId);
        const e:Entry={id,agentId,principal,target,publicOrigin,expiresAt,requests:new Set(),detach:()=>{}};
        this.entries.set(id,e);
        e.detach=this.ctx.host.onAuthPrincipalRevoked(principal,()=>this.drop(id));
        if(!this.valid(e)){this.drop(id);throw new PreviewError("Authorization expired",401);}
        const path=capPath(id)+target.display.pathname.slice(1)+target.display.search+target.display.hash;
        return {id,path,expiresAt:e.expiresAt};
    }
    private own(req:Request,agentId:string,id:string) {
        const p=this.requirePrincipal(req,agentId),entry=this.entries.get(id);
        if(!entry||entry.agentId!==agentId||!samePrincipal(p,entry.principal))throw new PreviewError("Preview not found",404);
        if(!this.valid(entry)){this.drop(id);throw new PreviewError("Preview expired",410);}
        return entry;
    }
    renew(req:Request,agentId:string,id:string){
        const e=this.own(req,agentId,id);e.expiresAt=this.ctx.host.privateRoutes.renew(req,agentId,id).expiresAt;return {expiresAt:e.expiresAt};
    }
    close(req:Request,agentId:string,id:string){const e=this.own(req,agentId,id);this.ctx.host.privateRoutes.close(req,agentId,id);this.drop(e.id);return {closed:true};}
    async serve(req:Request,id:string):Promise<Response>{
        const e=TOKEN.test(id)?this.entries.get(id):undefined;
        if(!e||!this.valid(e)){if(e)this.drop(e.id);return errorResponse("Preview expired or unavailable",404);}
        if(!METHODS.has(req.method))return errorResponse("Method not allowed",405,e);
        const rawUrl=new URL(req.url),prefix=capPath(id);
        if(!rawUrl.pathname.startsWith(prefix))return errorResponse("Invalid preview path",404,e);
        if(req.method==="OPTIONS"){
            const h=safeHeaders(e);h.set("Access-Control-Allow-Methods","GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS");
            h.set("Access-Control-Allow-Headers","content-type, accept, range");
            return new Response(null,{status:204,headers:h});
        }
        if(this.inflight>=MAX_IN_FLIGHT||e.requests.size>=8)return errorResponse("Preview is busy",429,e);
        const tail=rawUrl.pathname.slice(prefix.length);
        // Concatenate to a fixed transport authority; a //evil or encoded
        // slash can never choose another upstream origin.
        const upstream=new URL(e.target.transportOrigin+"/"+tail+rawUrl.search);
        if(upstream.origin!==e.target.transportOrigin)return errorResponse("Invalid preview path",400,e);
        const display=new URL(e.target.display.origin+"/"+tail+rawUrl.search);
        const rewrite={upstreamUrl:display,prefix:e.publicOrigin+prefix,origins:e.target.origins};
        const controller=new AbortController(),abort=()=>controller.abort();
        req.signal.addEventListener("abort",abort,{once:true});if(req.signal.aborted)abort();
        const timer=setTimeout(abort,TIMEOUT);timer.unref?.();
        e.requests.add(controller);this.inflight++;
        let streaming=false,finished=false;
        const finish=()=>{if(finished)return;finished=true;clearTimeout(timer);req.signal.removeEventListener("abort",abort);e.requests.delete(controller);this.inflight--;};
        try{
            const headers=new Headers();
            for(const name of ["accept","content-type","range"]){const value=req.headers.get(name);if(value)headers.set(name,value);}
            const bytes=req.method==="GET"||req.method==="HEAD"?undefined:await limitedBytes(req.body,MAX_REQUEST,controller.signal);
            if(controller.signal.aborted||!this.valid(e))return errorResponse("Preview unavailable",404,e);
            const upstreamResponse=await this.fetcher(upstream,{method:req.method,headers,body:bytes,redirect:"manual",signal:controller.signal,credentials:"omit"});
            const h=safeHeaders(e);
            // Never forward cookies, upstream authentication, cross-origin policy,
            // transfer encodings, nor arbitrary response headers.
            const contentType=upstreamResponse.headers.get("content-type")||"application/octet-stream";
            h.set("Content-Type",contentType);
            const csp=upstreamResponse.headers.get("content-security-policy");if(csp)h.append("Content-Security-Policy",csp);
            const frame=upstreamResponse.headers.get("x-frame-options");if(frame)h.set("X-Frame-Options",frame);
            const location=upstreamResponse.headers.get("location");
            if(upstreamResponse.status>=300&&upstreamResponse.status<400&&location){
                const mapped=rewritePreviewUrl(new URL(location,display).href,rewrite);
                void upstreamResponse.body?.cancel().catch(()=>{});
                if(!mapped.startsWith(rewrite.prefix))return errorResponse("Redirect outside this development port blocked",403,e);
                h.set("Location",mapped);
                return new Response(null,{status:upstreamResponse.status,headers:h});
            }
            if(req.method==="HEAD"||[204,205,304].includes(upstreamResponse.status)){void upstreamResponse.body?.cancel().catch(()=>{});return new Response(null,{status:upstreamResponse.status,headers:h});}
            const mime=contentType.split(";")[0]!.trim().toLowerCase();
            const html=mime==="text/html"||mime==="application/xhtml+xml";
            const css=mime==="text/css",js=/^(?:text|application)\/(?:javascript|ecmascript|x-javascript)$/.test(mime);
            if(!this.valid(e)||controller.signal.aborted){void upstreamResponse.body?.cancel().catch(()=>{});return errorResponse("Preview unavailable",404,e);}
            if(html||css||js){
                const body=await limitedBytes(upstreamResponse.body,MAX_TEXT,controller.signal);
                if(!this.valid(e)||controller.signal.aborted)return errorResponse("Preview unavailable",404,e);
                if(upstreamResponse.status===206)return errorResponse("Partial text response cannot be previewed",502,e);
                const charset=/charset\s*=\s*["']?([^;"'\s]+)/i.exec(contentType)?.[1]||"utf-8";
                let text:string;
                try{text=new TextDecoder(charset).decode(body);}catch{return errorResponse("Unsupported text encoding",502,e);}
                text=html?await rewritePreviewHtml(text,rewrite):css?rewritePreviewCss(text,rewrite):await rewritePreviewJs(text,rewrite);
                if(!this.valid(e)||controller.signal.aborted)return errorResponse("Preview unavailable",404,e);
                if(Buffer.byteLength(text,"utf8")>MAX_REWRITE_OUTPUT)return errorResponse("Rewritten page exceeds preview size limit",413,e);
                h.set("Content-Type",(html?"text/html":mime)+"; charset=utf-8");
                return new Response(text,{status:upstreamResponse.status,headers:h});
            }
            for(const name of ["content-range","accept-ranges"]){const value=upstreamResponse.headers.get(name);if(value)h.set(name,value);}
            const size=Number(upstreamResponse.headers.get("content-length")||0);
            if(size>MAX_BODY){void upstreamResponse.body?.cancel().catch(()=>{});return errorResponse("Preview asset exceeds size limit",413,e);}
            if(!upstreamResponse.body)return new Response(null,{status:upstreamResponse.status,headers:h});
            streaming=true;
            return new Response(limitedStream(upstreamResponse.body,MAX_BODY,controller.signal,finish),{status:upstreamResponse.status,headers:h});
        }catch(err){
            return errorResponse(err instanceof PreviewError?err.message:controller.signal.aborted?"Preview request stopped or timed out":"Cannot reach the local development server",err instanceof PreviewError?err.status:502,e);
        }finally{
            if(!streaming)finish();
        }
    }
}
export function createPreviewAdminRoutes(previews:PrivatePreviews){
    const app=new Hono();
    app.onError((err,c)=>fail(c,err instanceof PreviewError?err.message:"Preview operation failed",err instanceof PreviewError?err.status:503));
    app.use("*",async(c,next)=>{c.header("Cache-Control","no-store");await next();});
    app.post("/agents/:agentId/previews",async c=>{
        const body=await c.req.json().catch(()=>null);
        if(!body||typeof body!=="object")return fail(c,"Invalid preview request",400);
        return reply(c,previews.open(c.req.raw,c.req.param("agentId"),body.url,body.gatewayOrigin),201);
    });
    app.post("/agents/:agentId/previews/:id/renew",c=>reply(c,previews.renew(c.req.raw,c.req.param("agentId"),c.req.param("id"))));
    app.delete("/agents/:agentId/previews/:id",c=>reply(c,previews.close(c.req.raw,c.req.param("agentId"),c.req.param("id"))));
    return app;
}
export function mountPreviewRoutes(app:Hono,previews:PrivatePreviews){
    app.all(PREVIEW_PREFIX+"/:id/*",(c:Context)=>previews.serve(c.req.raw,c.req.param("id")??""));
    app.all(PREVIEW_PREFIX+"/*",()=>errorResponse("Preview unavailable",404));
    app.all(PREVIEW_PREFIX,()=>errorResponse("Preview unavailable",404));
}
