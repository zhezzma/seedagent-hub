import {dirname} from "node:path";
import {defineExtension,type Extension} from "@earendil-works/pi-durable";
import type {ExtensionContext,ExtensionActivation} from "@seedagent/sdk";
import {configureVendorInstall} from "../../shared/vendor-install.js";
import {BrowserManager} from "./manager.js";
import {BrowserLogin} from "./login.js";
import {createBrowserRoutes} from "./browser-routes.js";
import {createBrowserTool} from "./tool.js";
import {terminal} from "./types.js";
export function activate(ctx:ExtensionContext):ExtensionActivation{
 configureVendorInstall({vendorRoot:dirname(ctx.paths.vendorDir()),warn:()=>{}});
 const manager=new BrowserManager(ctx),login=new BrowserLogin(ctx,manager);
 const extension:Extension=defineExtension({name:"browser",tools:[createBrowserTool(ctx,manager,login)]});
 return {extension,contributions:{displayableKinds:["browser:task","browser:login"],eventNames:["ext.browser_state"],eventSources:[{ownerExtensionId:"browser",events:["ext.browser_state"],snapshot(_agentId,sessionId){
  return manager.tasks().filter(t=>t.sessionId===sessionId).map(t=>({event:"ext.browser_state",data:{taskId:t.id,revision:t.revision,changed:true}}))
 }}]},hooks:{"session.delete":async({sessionId})=>{for(const t of manager.tasks().filter(t=>t.sessionId===sessionId&&!terminal(t.state)))await manager.stop(t.id)},"agent.delete":async({agentId})=>{for(const t of manager.tasks().filter(t=>t.agentId===agentId&&!terminal(t.state)))await manager.stop(t.id)}},server:{
  mountRoutes(app,basePath){app.route(basePath,createBrowserRoutes(ctx,manager,login))},
  maintenanceBusy:()=>manager.busy(),
  async onStart(){await manager.start()},
  async onStop(){await manager.dispose()}
 }}
}
