import { defineVueExtensionView, type ExtensionHostContext } from "@seedagent/sdk/ui";
import BrowserViewer from "./BrowserViewer.vue";
const view=defineVueExtensionView(BrowserViewer);
export function openViewer(ctx:ExtensionHostContext,taskId:string,loginRequestId?:string){ctx.ui.openModal({id:"browser-viewer-"+taskId,title:"浏览器",size:"full",view,props:{taskId,loginRequestId}});}
