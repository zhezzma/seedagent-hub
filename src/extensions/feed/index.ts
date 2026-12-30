import { join } from "node:path";
import { defineExtension, defineTool, hook, ToolTask, GenerationTask, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { definePlugin, type ExtensionContext } from "@seedagent/sdk";
import { Type } from "typebox";
import { FeedStore } from "./store.js";
import { FeedService, FEED_CHANGED } from "./service.js";
import { createWakeTask,installReconciliation } from "./wake.js";
import { createFeedRoutes } from "./feed-routes.js";
import { FEED_MAX_JSON_BYTES, type FeedSubmission } from "./types.js";

export const activate = definePlugin((ctx:ExtensionContext)=>{
    const store=new FeedStore(join(ctx.paths.dataDir,"feed.sqlite"));
    const service=new FeedService(ctx,store),task=createWakeTask(service);
    installReconciliation(service,task);
    const candidate=Type.Object({
        title:Type.String(),summary:Type.String(),reason:Type.String(),source:Type.String(),url:Type.String(),
        publishedAt:Type.Optional(Type.Union([Type.String(),Type.Null()])),dateQuote:Type.Optional(Type.String()),
        sourceItemId:Type.Optional(Type.String()),eventKey:Type.String(),eventRevision:Type.Optional(Type.String()),kind:Type.Union([Type.Literal("news"),Type.Literal("technical"),Type.Literal("observation"),Type.Literal("resource")]),
        proof:Type.Array(Type.Object({quote:Type.String()}),{minItems:1,maxItems:3}),
        tags:Type.Optional(Type.Array(Type.String(),{description:"1-3 concise topic labels for this post, without #, up to 20 characters each."})),
        imageUrls:Type.Optional(Type.Array(Type.String(),{maxItems:8})),
    });
    const feedRead=defineTool({
        name:"feed_read",deferred:true,description:"Read a public HTTPS original for this Feed run. Returns bounded visible text and image URL candidates. No access to local networks, user browser sessions or credentials.",
        parameters:Type.Object({url:Type.String({maxLength:4096})}),
        async execute(args,api,context):Promise<ToolExecutionResult>{
            const result=await service.readArticle(args.url,api,context.abortSignal);
            return {output:[{type:"text",text:JSON.stringify(result)}]};
        },
    });
    const feedSubmit=defineTool({
        name:"feed_submit",deferred:true,description:"Submit one batch of Feed candidates. Each candidate quotes the original public page or its captured verified subscription record verbatim (copy sourceItemId for subscription items) and may include imageUrls: an ordered array of URLs of relevant pictures you chose from that original page (og:image, twitter:image, or main img). Submit as many as illustrate the post; the feed verifies original evidence and downloads every imageUrls entry in order. Call once per research run.",
        parameters:Type.Object({coverage:Type.Union([Type.Literal("complete"),Type.Literal("partial"),Type.Literal("failed")]),message:Type.Optional(Type.String()),candidates:Type.Array(candidate,{maxItems:16})}),
        prepareArguments(raw){
            // Pi validates the entire batch before execute. Ignore malformed labels without losing valid posts.
            const batch=raw as FeedSubmission;
            if(!Array.isArray(batch?.candidates))return batch;
            return {...batch,candidates:batch.candidates.map(c=>c?.tags===undefined?c:{...c,
                tags:Array.isArray(c.tags)?c.tags.filter(tag=>typeof tag==="string"):[]})};
        },
        async execute(args,api,context):Promise<ToolExecutionResult>{
            const result=await service.submit(args,api,context.abortSignal);
            return {output:[{type:"text",text:JSON.stringify(result)}],details:result};
        },
    });
    const recommendSources=defineTool({
        name:"feed_recommend_sources",deferred:true,description:"Submit actual sources discovered through English public web search: RSS/Atom feeds or readable AI pages with extraction instructions. Server checks each URL; does not subscribe. Only call in a recommendation run.",
        parameters:Type.Object({sources:Type.Array(Type.Union([
            Type.Object({name:Type.String(),kind:Type.Literal("rss"),target:Type.String()}),
            Type.Object({name:Type.String(),kind:Type.Literal("ai"),target:Type.String(),instruction:Type.String({minLength:1,maxLength:2000})}),
        ]),{maxItems:8})}),
        async execute(args,api,context):Promise<ToolExecutionResult>{
            const result=await service.submitRecommendations(args,api,context.abortSignal);
            return {output:[{type:"text",text:JSON.stringify(result)}],details:result};
        },
    });
    ctx.onDispose(()=>{service.dispose();});
    return {
        extension:defineExtension({name:"feed",tools:[feedRead,feedSubmit,recommendSources],tasks:[task],hooks:[hook(ToolTask,{beforeTool:(call,api,context)=>service.gateTool(call,api,context),afterTool:async(call,result,api,context)=>{await service.observeSearch(call,result,api,context);return undefined;}}),hook(GenerationTask,{
            beforeRequest:(request,api,context)=>service.gateGeneration(api,context,request.messages),
            onRunEnd:(end,api,context)=>service.captureRunEnd(end,api,context),
        })]}),
        contributions:{noSubsession:true,eventNames:[FEED_CHANGED],toolCapabilities:{"feed-research-local":[feedRead.name,feedSubmit.name,recommendSources.name]}},
        hooks:{
            "agent.delete":async({agentId})=>{const s=store.state();try{if(s.agentId===agentId)await service.updateSettings({enabled:false,agentId:null,...(s.autoFocus?{autoFocus:false}:{})});}finally{store.forgetAgent(agentId);}},
        },
        server:{
            onStart:async()=>{try{await service.start();}catch(err){ctx.log.warn("[feed] restore failed: "+(err instanceof Error?err.message:"unknown"));}},
            onStop:async()=>{service.stop();},
            maxJsonBytes:FEED_MAX_JSON_BYTES,
            mountRoutes:(app,basePath)=>{app.route(basePath,createFeedRoutes(service));},
        },
    };
});
