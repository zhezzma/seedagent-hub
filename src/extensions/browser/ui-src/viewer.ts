import { defineVueExtensionView, type ExtensionHostContext } from "@seedagent/sdk/ui";
import type { PendingLogin } from "./api";
import BrowserViewer from "./BrowserViewer.vue";
const view=defineVueExtensionView(BrowserViewer);
export function openViewer(ctx:ExtensionHostContext,taskId:string,loginRequestId?:string,purpose?:PendingLogin["purpose"]){ctx.ui.openModal({id:"browser-viewer-"+taskId,title:"浏览器",size:"full",view,props:{taskId,loginRequestId,purpose}});}
