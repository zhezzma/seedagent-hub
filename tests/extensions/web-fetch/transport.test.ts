import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as http from "node:http";
import * as https from "node:https";
import * as tls from "node:tls";
import { connect, type Socket } from "node:net";
import { gzipSync, brotliCompressSync } from "node:zlib";
import { once } from "node:events";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Hono } from "hono";
import { activate, createWebFetchTool } from "../../../src/extensions/web-fetch/index.js";
import { createPageFetcher } from "../../../src/extensions/web-fetch/transport.js";
import { parseTarget, validateTarget } from "../../../src/extensions/web-fetch/network.js";
import { defaultConfig, CONFIG_FILE, type FetchConfig } from "../../../src/extensions/web-fetch/config.js";
import { createMockExtensionContext } from "../../helpers/mock-ctx.js";

const fixtures = join(import.meta.dirname, "fixtures");
const tlsOptions = { key: readFileSync(join(fixtures, "test-key.pem")), cert: readFileSync(join(fixtures, "test-cert.pem")) };
const fixtureCA = readFileSync(join(fixtures, "test-ca.pem"), "utf8");
const allRoots = tls.getCACertificates("default");
const textOf = (r: { output?: Array<{type:string; text?:string}> }) => (r.output ?? []).map(x => x.text ?? "").join("\n");
const resolvePublic = async () => [{ address: "93.184.216.34", family: 4 as const }];
const resolveLocal = async () => [{ address: "127.0.0.1", family: 4 as const }];
type TestServer = http.Server | https.Server;

describe("web-fetch native extension and actual HTTP/TLS proxy transport", () => {
    let servers: TestServer[];
    let sockets: Set<Socket>;
    let originPort: number, tlsPort: number, proxyPort: number, secureProxyPort: number;
    let originHits: Array<{ url: string; host?: string; proxyAuth?: string; servername?: string }>;
    let proxyHits: Array<{ method: string; url: string; host?: string; auth?: string }>;
    let root: string;
    let ctx: ReturnType<typeof createMockExtensionContext>;
    const direct = (allowPrivateNetwork = true): FetchConfig => ({ ...defaultConfig(), allowPrivateNetwork });
    const proxied = (secure = false): FetchConfig => ({ mode: "proxy", allowPrivateNetwork: false,
        proxyUrl: `${secure ? "https" : "http"}://fixture-user:fixture-password@127.0.0.1:${secure ? secureProxyPort : proxyPort}` });

    const track = (socket: Socket) => { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); };
    async function listen(server: TestServer): Promise<number> {
        servers.push(server);
        server.on("connection", track);
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        return (server.address() as {port:number}).port;
    }
    function origin(req: http.IncomingMessage, res: http.ServerResponse): void {
        originHits.push({ url: req.url ?? "", host: req.headers.host, proxyAuth: req.headers["proxy-authorization"],
            servername: (req.socket as tls.TLSSocket).servername || undefined });
        if (req.url === "/big") {
            res.writeHead(200, { "Content-Type": "text/plain", "Content-Encoding": "gzip" });
            res.end(gzipSync(Buffer.alloc(5 * 1024 * 1024, 0x78))); return;
        }
        if (req.url === "/gbk") {
            res.writeHead(200, { "Content-Type": "text/html; charset=GB18030" });
            res.end(Buffer.concat([Buffer.from("<p>"), Buffer.from([0xc4,0xe3,0xba,0xc3]), Buffer.from("</p>")])); return;
        }
        if (req.url === "/binary") {
            res.writeHead(200, { "Content-Type": "application/pdf" }); res.end("%PDF-fixture"); return;
        }
        if (req.url === "/stall") {
            res.writeHead(200, { "Content-Type": "text/plain" }); res.write("partial"); return;
        }
        if (req.url === "/upgrade") {
            res.writeHead(101, { Connection: "Upgrade", Upgrade: "fixture" }); res.end(); return;
        }
        if (req.url === "/redirect") {
            res.writeHead(302,{Location:"/folder/final"}); res.end(); return;
        }
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Encoding":"br" });
        res.end(brotliCompressSync(Buffer.from('<html><head><title>Fixture</title></head><body><p>Hello <a href="../next?q=1">Next</a> <a href="javascript:bad()">Bad</a></p></body></html>')));
    }
    function proxy(req: http.IncomingMessage, res: http.ServerResponse): void {
        proxyHits.push({method:req.method ?? "",url:req.url ?? "",host:req.headers.host,auth:req.headers["proxy-authorization"]});
        const url = new URL(req.url!);
        if (url.pathname === "/blocked") {res.writeHead(302,{Location:"http://169.254.169.254/latest/meta-data"});res.end();return;}
        if (url.pathname === "/loop") {res.writeHead(302,{Location:"/loop"});res.end();return;}
        if (url.pathname === "/to-tls") {
            res.writeHead(302,{Location:`https://public.example:${tlsPort}/folder/final`});res.end();return;
        }
        res.writeHead(200,{"Content-Type":"text/plain"});res.end("proxy body");
    }
    function proxyConnect(req: http.IncomingMessage, socket: Socket, head: Buffer) {
        proxyHits.push({method:req.method ?? "",url:req.url ?? "",host:req.headers.host,auth:req.headers["proxy-authorization"]});
        track(socket);
        if (req.url?.startsWith("stall.example:")) return;
        if (req.url?.startsWith("deny.example:")) {socket.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");return;}
        // Real TCP CONNECT to the fixture, not to public.example or any external host.
        const upstream = connect(tlsPort,"127.0.0.1");track(upstream);
        upstream.once("connect", () => {
            socket.write("HTTP/1.1 200 Connection established\r\n\r\n");
            if(head.length)upstream.write(head);
            socket.pipe(upstream).pipe(socket);
        });
        upstream.on("error",()=>socket.destroy());
        socket.on("error",()=>upstream.destroy());
        socket.once("close",()=>upstream.destroy());
        upstream.once("close",()=>socket.destroy());
    }
    beforeEach(async () => {
        servers = []; sockets = new Set(); originHits = []; proxyHits = [];
        // Trust only the synthetic test CA in addition to normal defaults; TLS
        // certificate / hostname verification is deliberately not disabled.
        tls.setDefaultCACertificates([...allRoots, fixtureCA]);
        root = mkdtempSync(join(tmpdir(), "web-fetch-test-"));
        ctx = createMockExtensionContext({ id: "web-fetch", dataRoot: root });
        originPort = await listen(http.createServer(origin));
        tlsPort = await listen(https.createServer(tlsOptions,origin));
        const plainProxy = http.createServer(proxy).on("connect",proxyConnect);
        const encryptedProxy = https.createServer(tlsOptions,proxy).on("connect",proxyConnect);
        proxyPort = await listen(plainProxy);
        secureProxyPort = await listen(encryptedProxy);
    });
    afterEach(async () => {
        tls.setDefaultCACertificates(allRoots);
        for (const socket of sockets) socket.destroy();
        for (const server of servers) await new Promise<void>(resolve => server.close(() => resolve()));
        if (root) rmSync(root,{recursive:true,force:true});
    });
    async function execute(url: string, config: FetchConfig, resolveHost = resolvePublic,
        timeoutMs = 3000, abortSignal?: AbortSignal, maxLength?: number) {
        ctx.host.credentials.writeJson(CONFIG_FILE,config);
        return createWebFetchTool({ credentials: ctx.host.credentials, timeoutMs, fetchPage: createPageFetcher(resolveHost) })
            .execute({url,maxLength},{} as never,{abortSignal} as never);
    }

    it("rejects private literals by default, validates all DNS answers; explicit direct dev pins the validated DNS result", async () => {
        const denied = await execute(`http://127.0.0.1:${originPort}/`,direct(false));
        expect(denied.details).toMatchObject({error:"Target address is blocked"});
        expect(originHits).toHaveLength(0);
        const mixed = await execute("http://public.example/",direct(false),async()=>[
            {address:"93.184.216.34",family:4},{address:"127.0.0.1",family:4},
        ]);
        expect(mixed.details).toMatchObject({error:"Target DNS resolved to a blocked address"});
        const url = `http://public.example:${originPort}/redirect`;
        const ok = await execute(url,direct(),resolveLocal);
        expect(ok.details).toMatchObject({url,finalUrl:`http://public.example:${originPort}/folder/final`,status:200,title:"Fixture",truncated:false});
        expect(textOf(ok)).toContain(`[Next](http://public.example:${originPort}/next?q=1)`);
        expect(textOf(ok)).not.toContain("javascript:");
        expect(originHits.map(x=>x.host)).toEqual([`public.example:${originPort}`,`public.example:${originPort}`]);
        expect(proxyHits).toHaveLength(0);
    });

    it("supports conventional absolute-form HTTP via both HTTP and HTTPS proxies", async () => {
        for (const secure of [false,true]) {
            const result = await execute("http://public.example/article?q=1",proxied(secure));
            expect(textOf(result)).toContain("proxy body");
        }
        const auth = "Basic "+Buffer.from("fixture-user:fixture-password").toString("base64");
        expect(proxyHits).toEqual([0,1].map(()=>({method:"GET",url:"http://public.example/article?q=1",host:"public.example",auth})));
        expect(originHits).toHaveLength(0);
    });

    it("uses a real CONNECT tunnel with authenticated proxy and verifies target certificate/SNI for both proxy protocols", async () => {
        for (const secure of [false,true]) {
            const result = await execute("http://public.example/to-tls",proxied(secure));
            expect(result.details).toMatchObject({finalUrl:`https://public.example:${tlsPort}/folder/final`,status:200,title:"Fixture"});
            expect(textOf(result)).toContain(`[Next](https://public.example:${tlsPort}/next?q=1)`);
            expect(textOf(result)).not.toContain("fixture-password");
        }
        expect(proxyHits.filter(x=>x.method==="CONNECT").map(x=>x.url)).toEqual([
            `public.example:${tlsPort}`,`public.example:${tlsPort}`,
        ]);
        expect(originHits).toEqual([0,1].map(()=>({url:"/folder/final",host:`public.example:${tlsPort}`,proxyAuth:undefined,servername:"public.example"})));
        const invalidCert = await execute(`https://mismatch.example:${tlsPort}/`,proxied());
        expect(invalidCert.details).toMatchObject({error:"Proxy request failed"});
        expect(originHits).toHaveLength(2); // cert mismatch never writes origin HTTP.
        // Removing only the test CA must reject the proxy certificate, even on
        // hosts whose ambient TLS environment is permissive.
        tls.setDefaultCACertificates(allRoots);
        const untrustedProxy = await execute("http://public.example/article",proxied(true));
        expect(untrustedProxy.details).toMatchObject({error:"Proxy request failed"});
        expect(originHits).toHaveLength(2);
    });

    it("does not send blocked destinations through proxy and independently validates redirects", async () => {
        for (const url of ["http://2130706433/","http://[::ffff:127.0.0.1]/","http://localhost/","http://metadata.google.internal/","http://[fd00:ec2::254]/","http://198.18.0.1/"]) {
            expect((await execute(url,proxied())).details).toHaveProperty("error");
        }
        expect(proxyHits).toHaveLength(0);
        const blocked = await execute("http://public.example/blocked",proxied());
        expect(blocked.details).toMatchObject({error:"Target address is blocked"});
        expect(proxyHits).toHaveLength(1);
        proxyHits = [];
        const loop = await execute("http://public.example/loop",proxied());
        expect(loop.details).toMatchObject({error:"Too many redirects"});
        expect(proxyHits).toHaveLength(6);
    });

    it("allows domain DNS Fake-IP for TUN, rejects literal/translated/special values and even dev metadata", async () => {
        const signal=new AbortController().signal;
        expect(await validateTarget(parseTarget("https://public.example/"),false,signal,async()=>[{address:"198.18.1.2",family:4}]))
            .toEqual([{address:"198.18.1.2",family:4}]);
        for (const input of ["http://198.18.1.2/","http://[::ffff:0:7f00:1]/","http://[64:ff9b::7f00:1]/",
            "http://[2002:7f00:1::]/","http://169.254.169.254/","http://[fd00:ec2::254]/"]) {
            await expect(validateTarget(parseTarget(input),true,signal)).rejects.toThrow();
        }
    });

    it("bounds decoded gzip bytes, decodes GB18030, and does not parse binary as text", async () => {
        const base=`http://127.0.0.1:${originPort}`;
        const big=await execute(base+"/big",direct(),resolveLocal);
        expect(big.details).toMatchObject({originalLength:2*1024*1024,textLength:20000,truncated:true});
        const gbk=await execute(base+"/gbk",direct(),resolveLocal);
        expect(textOf(gbk)).toContain("你好");
        expect(gbk.details).toMatchObject({charset:"gb18030"});
        const binary=await execute(base+"/binary",direct(),resolveLocal);
        expect(binary.details).toMatchObject({error:"Unsupported content type"});
        expect(textOf(binary)).not.toContain("%PDF");
    });

    it("times out/cancels actual streams, CONNECT and upgrade without leaving pending requests", async () => {
        const base=`http://127.0.0.1:${originPort}`;
        expect((await execute(base+"/stall",direct(),resolveLocal,80)).details).toMatchObject({error:"Request timeout"});
        const controller=new AbortController();
        const pending=execute(base+"/stall",direct(),resolveLocal,1000,controller.signal);
        setTimeout(()=>controller.abort(),30);
        expect((await pending).details).toMatchObject({error:"Request aborted"});
        const stall=await execute("https://stall.example/",proxied(),resolvePublic,80);
        expect(stall.details).toMatchObject({error:"Request timeout"});
        const denied=await execute("https://deny.example/",proxied());
        expect(denied.details).toMatchObject({error:"Proxy CONNECT failed (HTTP 407)"});
        const upgrade=await execute(base+"/upgrade",direct(),resolveLocal,500);
        expect(upgrade.details).toHaveProperty("error");
        expect(upgrade.details).not.toMatchObject({error:"Request timeout"});
    });

    it("rejects URL credentials without echoing userinfo on errors or cancellation", async () => {
        const raw = "https://fixture-user:fixture-secret@public.example/";
        const blocked = await execute(raw,direct(false));
        expect(blocked.details).toMatchObject({url:"https://public.example/",error:"URL credentials are not allowed"});
        expect(JSON.stringify(blocked)).not.toContain("fixture-secret");
        const controller=new AbortController(); controller.abort();
        const cancelled=await execute(raw,direct(false),resolvePublic,1000,controller.signal);
        expect(cancelled.details).toMatchObject({url:"https://public.example/",error:"Request aborted"});
        expect(JSON.stringify(cancelled)).not.toContain("fixture-secret");
        expect(originHits).toHaveLength(0);
        expect(proxyHits).toHaveLength(0);
    });

    it("registers native tool and owner-only settings with safe credential projection", async () => {
        const authPrincipal=ctx.host.authPrincipal;
        ctx.host.authPrincipal=request=>request.headers.get("Authorization")==="Bearer paired"
            ? {kind:"device",id:"fixture-device",label:"Fixture"} : authPrincipal(request);
        let declared:readonly string[]=[];
        ctx.host.credentials.declareFiles=paths=>{declared=paths};
        const activation=activate(ctx);
        expect(declared).toEqual(["config.json"]);
        expect(activation.extension?.tools?.map(t=>t.name)).toEqual(["web_fetch"]);
        expect(activation.contributions?.toolCapabilities?.["public-web-fetch"]).toEqual(["web_fetch"]);
        const app=new Hono();
        activation.server!.mountRoutes!(app,"/api/extensions/web-fetch");
        const path="/api/extensions/web-fetch/settings";
        const request=(token:string|undefined,method="GET",body?:unknown)=>app.request(path,{method,headers:{
            ...(token?{Authorization:"Bearer "+token}:{}),"Content-Type":"application/json"},...(body?{body:JSON.stringify(body)}:{})});
        expect((await request(undefined)).status).toBe(401);
        const initial=(await(await request("test-token")).json()).payload;
        expect(initial).toEqual({mode:"direct",allowPrivateNetwork:false,hasProxy:false,proxyAddress:"",canEdit:true});
        const config=proxied();
        const saved=await request("test-token","PUT",config);
        expect(saved.status).toBe(200);
        const text=await saved.text();
        expect(text).not.toContain("fixture-password");
        expect(text).not.toContain("fixture-user");
        expect(JSON.parse(text).payload).toEqual({mode:"proxy",allowPrivateNetwork:false,hasProxy:true,proxyAddress:`http://127.0.0.1:${proxyPort}`,canEdit:true});
        const device=(await(await request("paired")).json()).payload;
        expect(device.canEdit).toBe(false);
        expect((await request("paired","PUT",direct())).status).toBe(403);
        expect((await request("test-token","PUT",{mode:"proxy",allowPrivateNetwork:true})).status).toBe(400);
        expect((await request("test-token","PUT",{...direct(),proxyUrl:"socks5://localhost:7890"})).status).toBe(400);
        expect(ctx.host.credentials.readJson(CONFIG_FILE)).toEqual({ ...config, proxyUrl: new URL(config.proxyUrl!).href });
        expect((await request("test-token","PUT",{mode:"direct",allowPrivateNetwork:true,proxyUrl:null})).status).toBe(200);
        expect(ctx.host.credentials.readJson(CONFIG_FILE)).toEqual(direct());
        expect(proxyHits).toHaveLength(0);
    });
});
