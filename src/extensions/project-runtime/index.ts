/** Project runtime is one isolated extension: PTYs and read-only process/port discovery. */
import { defineExtension } from "@earendil-works/pi-durable";
import { definePlugin } from "@seedagent/sdk";
import { createTerminalRoutes } from "./terminal-routes.js";
import { createTerminalTools } from "./terminal-tools.js";
import { bindTerminalStore, TerminalStore } from "./terminal-store.js";
import { createPortRoutes } from "./port-routes.js";
import { PrivatePreviews, createPreviewAdminRoutes, mountPreviewRoutes } from "./private-previews.js";

export const activate=definePlugin(ctx=>{
    const store=new TerminalStore(ctx);
    bindTerminalStore(store);
    const previews=new PrivatePreviews(ctx);
    return {
        extension:defineExtension({name:"project-runtime",tools:createTerminalTools(ctx,store)}),
        contributions:{eventNames:["ext.project_runtime_changed"]},
        hooks:{
            "session.delete":({agentId,sessionId})=>store.removeOwned(agentId,sessionId),
            "session.purge":({agentId,sessionId})=>store.removeOwned(agentId,sessionId),
            "agent.delete":async({agentId})=>{previews.removeAgent(agentId);await store.removeOwned(agentId);},
        },
        server:{
            extractPathAgents:true,
            maxJsonBytes:256*1024,
            maintenanceBusy:()=>store.maintenanceBusy(),
            onStart:async()=>{store.start();previews.start();},
            onStop:()=>{previews.shutdown();return store.shutdown();},
            mountPrivateRoutes:(app)=>mountPreviewRoutes(app,previews),
            mountRoutes:(app,basePath)=>{
                app.route(basePath,createTerminalRoutes(ctx,store));
                app.route(basePath,createPortRoutes(ctx));
                app.route(basePath,createPreviewAdminRoutes(previews));
            },
        },
    };
});
