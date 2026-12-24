import { defineExtension } from "@earendil-works/pi-durable";
import { definePlugin, fail, reply } from "@seedagent/sdk";
import { Hono } from "hono";
import { AgentMessagingStore } from "./store.js";
import { agentIdentity } from "./scope.js";
import { createAgentMessagingTools } from "./tools.js";
export const activate=definePlugin(ctx=>{
    const store=new AgentMessagingStore(ctx);
    return {
        extension:defineExtension({name:"agent-to-agent",tools:createAgentMessagingTools(ctx,store)}),
        contributions:{noSubsession:true},
        server:{extractPathAgents:false,maxJsonBytes:4096,mountRoutes:(app,basePath)=>{
            const routes=new Hono();
            routes.get("/settings",c=>reply(c,{agents:ctx.agents.list().map(id=>agentIdentity(ctx,id)).filter(agent=>agent!==undefined).map(agent=>({
                agentId:agent.agentId,name:agent.name,disabled:agent.disabled,inboxEnabled:agent.acceptsMessages,historyEnabled:agent.sharesHistory,
            }))}));
            routes.put("/agents/:agentId/:kind",async c=>{
                const body=await c.req.json().catch(()=>undefined);
                const agent=agentIdentity(ctx,c.req.param("agentId"));
                if(!agent)return fail(c,"Agent not found",404);
                const kind=c.req.param("kind");if(kind!=="inbox"&&kind!=="history")return fail(c,"Unknown permission",404);
                if(!body||typeof body.enabled!=="boolean")return fail(c,"Expected enabled boolean",400);
                if(body.enabled&&agent.disabled)return fail(c,"Enable the extension for this Agent first",409);
                const cfg=ctx.agents.load(agent.agentId);
                if(cfg.createdAt!==agent.agentCreatedAt)return fail(c,"Agent changed; refresh settings",409);
                ctx.agents.save(agent.agentId,{...cfg,[kind==="inbox"?"acceptAgentMessages":"shareHistoryWithOtherAgents"]:body.enabled});
                return reply(c,{enabled:body.enabled});
            });
            routes.onError((_err,c)=>fail(c,"Agent messaging settings unavailable",503));
            app.route(basePath,routes);
        }},
    };
});
