import { Hono, type Context } from "hono";
import { reply,fail } from "@seedagent/sdk";
import { bodyLimit } from "hono/body-limit";
import type { FeedService } from "./service.js";
import { FEED_MAX_JSON_BYTES } from "./types.js";
function body(value:unknown):Record<string,unknown>{
    if(!value||typeof value!=="object"||Array.isArray(value))throw new Error("Invalid request body");
    return value as Record<string,unknown>;
}
export function createFeedRoutes(service:FeedService):Hono{
    const app=new Hono();
    const canManage=(c:Context)=>service.ctx.host.authPrincipal(c.req.raw)?.kind==="owner";
    const authenticated=(c:Context)=>!!service.ctx.host.authPrincipal(c.req.raw);
    app.use("*",async(c,next)=>{if(!authenticated(c))return fail(c,"Unauthorized",401);await next();});
    app.use("*",bodyLimit({maxSize:FEED_MAX_JSON_BYTES,onError:c=>fail(c,"Request too large",413)}));
    app.onError((err,c)=>fail(c,err.message.slice(0,300),400));
    app.get("/status",async c=>reply(c,await service.status(canManage(c))));
    app.get("/models",async c=>{
        if(!canManage(c))return fail(c,"Owner required",403);
        return reply(c,{groups:await service.modelGroups()});
    });
    app.put("/settings",async c=>{
        if(!canManage(c))return fail(c,"Owner required",403);
        await service.updateSettings(await c.req.json());
        return reply(c,await service.status(true));
    });
    app.post("/sources/preview",async c=>{
        if(!canManage(c))return fail(c,"Owner required",403);
        return reply(c,await service.previewSource(body(await c.req.json()).source));
    });
    app.post("/sources/recommend",async c=>{
        if(!canManage(c))return fail(c,"Owner required",403);
        const b=body(await c.req.json());
        if(typeof b.version!=="number"||!Number.isSafeInteger(b.version))return fail(c,"Invalid settings version",400);
        const run=await service.recommendSources(b.version);return reply(c,{run,status:await service.status(true)});
    });
    app.post("/refresh",async c=>{
        if(!canManage(c))return fail(c,"Owner required",403);
        const b=body(await c.req.json());
        if(typeof b.version!=="number"||!Number.isSafeInteger(b.version))return fail(c,"Invalid settings version",400);
        const run=await service.refresh(b.version);return reply(c,{run,status:await service.status(true)});
    });
    app.post("/cancel",async c=>{
        if(!canManage(c))return fail(c,"Owner required",403);
        await service.cancel();return reply(c,await service.status(true));
    });
    app.get("/posts",c=>{
        const l=Number(c.req.query("limit")??50);
        if(!Number.isInteger(l)||l<1||l>100)return fail(c,"Invalid limit",400);
        return reply(c,service.store.posts(l,c.req.query("before"),c.req.query("favorite")==="true"));
    });
    const serveImage=(c:Context,index:number)=>{
        if(!Number.isInteger(index)||index<0)return fail(c,"Invalid image index",400);
        const image=service.store.image(c.req.param("id")!,index);
        if(!image)return fail(c,"Image not found",404);
        return new Response(image.bytes,{headers:{"Content-Type":image.contentType,"X-Content-Type-Options":"nosniff","Cache-Control":"private, no-store"}});
    };
    app.get("/posts/:id/images/:index",c=>serveImage(c,Number(c.req.param("index"))));
    app.delete("/posts/:id",c=>{
        if(!canManage(c))return fail(c,"Owner required",403);
        if(!service.store.deletePost(c.req.param("id")))return fail(c,"Post not found",404);
        service.notify(true);
        return reply(c,{deleted:true});
    });
    app.put("/posts/:id/favorite",async c=>{
        if(!canManage(c))return fail(c,"Owner required",403);
        const b=body(await c.req.json());if(typeof b.favorite!=="boolean")return fail(c,"Invalid favorite",400);
        const {post,changed}=service.store.favorite(c.req.param("id"),b.favorite);if(changed)service.notify(true);return reply(c,{post});
    });
    app.get("/runs",c=>canManage(c)?reply(c,{runs:service.store.runs()}):fail(c,"Owner required",403));
    app.get("/cleanup/preview",async c=>{
        if(!canManage(c))return fail(c,"Owner required",403);
        const {eligible:_,...preview}=await service.cleanupPreview();return reply(c,preview);
    });
    app.post("/cleanup",async c=>{
        if(!canManage(c))return fail(c,"Owner required",403);
        const b=body(await c.req.json());if(typeof b.confirmation!=="string")return fail(c,"Invalid confirmation",400);
        const result=await service.cleanup(b.confirmation);return reply(c,{...result,status:await service.status(true)});
    });
    return app;
}
