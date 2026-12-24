import { describe, expect, it, afterEach } from "vitest";
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { Hono } from "hono";
import { PrivatePreviews, createPreviewAdminRoutes, mountPreviewRoutes, validatePreviewTarget } from "@/extensions/project-runtime/private-previews.js";
import type { ExtensionContext, HostAuthPrincipal } from "@seedagent/sdk";

const servers:Server[]=[];
afterEach(async()=>{for(const server of servers.splice(0)){server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}});
async function fixture() {
    const seen:{url:string;headers:Record<string,unknown>;body:string}[]=[];
    const server=createServer(async(req,res)=>{
        let body="";for await(const chunk of req)body+=chunk;
        seen.push({url:req.url!,headers:req.headers,body});
        const path=req.url?.split("?")[0];
        if(path==="/slow"){
            res.writeHead(200,{"Content-Type":"application/octet-stream"});
            res.write(Buffer.alloc(4096,7));
            const timer=setInterval(()=>res.write(Buffer.alloc(4096,7)),100);
            res.once("close",()=>clearInterval(timer));return;
        }
        if(path==="/outside"){res.writeHead(302,{Location:"http://169.254.169.254/metadata"});res.end();return;}
        if(path==="/inside"){res.writeHead(302,{Location:"/app?x=1"});res.end();return;}
        if(path==="/app"){
            res.writeHead(200,{"Content-Type":"text/html","Set-Cookie":"secret=upstream","X-Example":"hidden"});
            res.end('<!DOCTYPE html><html><head><link rel="stylesheet" href="/style.css"><script type="module" src="/main.js"></script></head><body><img src="/image.png"><form action="/submit"><input name="name"></form></body></html>');return;
        }
        if(path==="/main.js"){res.writeHead(200,{"Content-Type":"application/javascript"});res.end('import x from "/src/module.js";export const later=()=>import("/dynamic.js");');return;}
        if(path==="/style.css"){res.writeHead(200,{"Content-Type":"text/css"});res.end('@import "/abc.css";.a {background:url(/image.png)}');return;}
        res.writeHead(200,{"Content-Type":"application/json"});res.end(JSON.stringify({path:req.url,body}));
    });
    servers.push(server);await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
    const port=(server.address() as {port:number}).port,owner:HostAuthPrincipal={kind:"owner"},device:HostAuthPrincipal={kind:"device",id:"a",label:"A"},other:HostAuthPrincipal={kind:"device",id:"b",label:"B"};
    let now=100,enabled=true,revoked=false;const listeners=new Set<()=>void>();
    const ctx={
        id:"project-runtime",config:{host:()=>({serverPort:18789})},
        agents:{has:(id:string)=>id==="alpha"||id==="other",isExtensionDisabled:()=>!enabled},
        host:{
            privateRoutes:{issue:()=>({id:randomBytes(32).toString("base64url"),expiresAt:now+180000}),renew:()=>({expiresAt:now+180000}),close:()=>{}},
            authPrincipal:(req:Request)=>({"Bearer owner":owner,"Bearer device":device,"Bearer other":other} as Record<string,HostAuthPrincipal>)[req.headers.get("Authorization")||""],
            isAuthPrincipalActive:(p:HostAuthPrincipal)=>p.kind!=="device"||p.id!=="a"||!revoked,
            onAuthPrincipalRevoked:(p:HostAuthPrincipal,cb:()=>void)=>{if(p.kind==="device"&&p.id==="a")listeners.add(cb);return()=>{listeners.delete(cb);};},
            isShuttingDown:()=>false,
        }
    } as unknown as ExtensionContext;
    const previews=new PrivatePreviews(ctx,()=>now);
    const app=new Hono();app.route("/private",createPreviewAdminRoutes(previews));mountPreviewRoutes(app,previews);
    const headers=(identity="device")=>({Authorization:"Bearer "+identity,"Content-Type":"application/json"});
    async function open(identity="device",path="/app",agent="alpha",url?:string){
        return app.request("/private/agents/"+agent+"/previews",{method:"POST",headers:headers(identity),
            body:JSON.stringify({gatewayOrigin:"https://tunnel.example",url:url??"http://localhost:"+port+path})});
    }
    return {app,previews,seen,port,headers,open,disable:()=>{enabled=false;},advance:()=>{now+=181000;},revoke:()=>{revoked=true;for(const cb of [...listeners])cb();}};
}
describe("private preview target restriction",()=>{
    it("allows only explicit numeric loopback development ports, never host gateway or DNS targets",()=>{
        for(const raw of ["http://example.com:8080","http://192.168.0.2:8080","http://169.254.169.254:8080","http://0.0.0.0:8080","http://localhost:80","http://localhost:18789","http://user:key@localhost:8080","file:///C:/foo","http://localhost:8080\\@evil.test","http://[::ffff:192.168.1.1]:8080"])expect(()=>validatePreviewTarget(raw,18789)).toThrow();
        expect(validatePreviewTarget("http://localhost:8080/a#b",18789).transportOrigin).toBe("http://127.0.0.1:8080");
        expect(validatePreviewTarget("http://[::1]:8080",18789).transportOrigin).toBe("http://[::1]:8080");
        expect(validatePreviewTarget("http://[::ffff:127.0.0.1]:8080",18789).transportOrigin).toBe("http://127.0.0.1:8080");
    });
});
describe("private project preview real HTTP gateway",()=>{
    it("requires host authorization and blocks cross-device lifecycle operations",async()=>{
        const f=await fixture();
        expect((await f.open("missing")).status).toBe(401);
        expect((await f.open("device","/","unknown")).status).toBe(404);
        const opened=await f.open();expect(opened.status).toBe(201);
        const {id,path}=(await opened.json()).payload;
        expect(path).toBe("/extension-private/project-runtime/"+id+"/app");
        expect((await f.app.request("/private/agents/alpha/previews/"+id,{method:"DELETE",headers:f.headers("other")})).status).toBe(404);
        expect((await f.app.request("/private/agents/other/previews/"+id+"/renew",{method:"POST",headers:f.headers()})).status).toBe(404);
        expect((await f.app.request(path)).status).toBe(200);
        expect((await f.app.request("/private/agents/alpha/previews/"+id,{method:"DELETE",headers:f.headers()})).status).toBe(200);
        expect((await f.app.request(path)).status).toBe(404);
        f.previews.shutdown();
    });
    it("isolates active documents, rewrites real HTML/CSS/module URLs and forwards no host credentials",async()=>{
        const f=await fixture();
        const {id,path}=(await (await f.open()).json()).payload;const prefix="https://tunnel.example/extension-private/project-runtime/"+id+"/";
        const result=await f.app.request(path,{headers:{Authorization:"Bearer synthetic-owner",Cookie:"secret=host",Origin:"null"}});
        expect(result.status).toBe(200);
        expect(result.headers.get("Content-Security-Policy")).toContain("sandbox allow-scripts allow-forms");
        expect(result.headers.get("Content-Security-Policy")).not.toContain("allow-same-origin");
        expect(result.headers.get("Content-Security-Policy")).toContain("connect-src "+prefix);
        expect(result.headers.get("Referrer-Policy")).toBe("no-referrer");
        expect(result.headers.get("Cache-Control")).toBe("no-store");
        expect(result.headers.get("Access-Control-Allow-Origin")).toBe("null");
        expect(result.headers.get("Set-Cookie")).toBeNull();
        expect(f.seen[0]!.headers.authorization).toBeUndefined();
        expect(f.seen[0]!.headers.cookie).toBeUndefined();
        const html=await result.text();
        expect(html).toContain(prefix+"style.css");expect(html).toContain(prefix+"main.js");expect(html).toContain(prefix+"image.png");expect(html).toContain(prefix+"submit");
        expect(html).toContain("window.fetch");
        const css=await(await f.app.request("/extension-private/project-runtime/"+id+"/style.css")).text();
        expect(css).toContain(prefix+"abc.css");expect(css).toContain(prefix+"image.png");
        const js=await(await f.app.request("/extension-private/project-runtime/"+id+"/main.js")).text();
        expect(js).toContain(prefix+"src/module.js");expect(js).toContain(prefix+"dynamic.js");
        const post=await f.app.request("/extension-private/project-runtime/"+id+"/submit?q=1",{method:"POST",headers:{"Content-Type":"application/json","Authorization":"Bearer synthetic-owner"},body:'{"hello":1}'});
        expect(await post.json()).toEqual({path:"/submit?q=1",body:'{"hello":1}'});
        expect(f.seen.at(-1)!.headers.authorization).toBeUndefined();
        expect((await f.app.request("/extension-private/project-runtime/"+id+"/outside")).status).toBe(403);
        const internal=await f.app.request("/extension-private/project-runtime/"+id+"/inside");expect(internal.status).toBe(302);expect(internal.headers.get("Location")).toBe(prefix+"app?x=1");
        f.previews.shutdown();
    });
    it("streams assets with backpressure and stops an already-open binary response on device revocation",async()=>{
        const f=await fixture();
        const {id}=(await(await f.open()).json()).payload;
        const res=await f.app.request("/extension-private/project-runtime/"+id+"/slow");
        expect(res.status).toBe(200);
        const reader=res.body!.getReader();const first=await reader.read();expect(first.done).toBe(false);expect(first.value![0]).toBe(7);
        f.revoke();
        await expect(reader.read()).rejects.toThrow();
        f.previews.shutdown();
    });
    it("invalidates capabilities on device revocation, agent disable, and TTL",async()=>{
        const f=await fixture();
        const a=(await(await f.open()).json()).payload,b=(await(await f.open("other")).json()).payload;
        f.revoke();
        expect((await f.app.request(a.path)).status).toBe(404);
        expect((await f.app.request(b.path)).status).toBe(200);
        f.advance();
        expect((await f.app.request(b.path)).status).toBe(404);
        const c=(await(await f.open("owner")).json()).payload;
        f.disable();expect((await f.app.request(c.path)).status).toBe(404);
        f.previews.shutdown();
    });
});
