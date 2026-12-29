import {BrowserError,type Task,type WorkerResult,type WorkerSnapshot} from "./types.js";

export type VerificationTarget = Pick<WorkerSnapshot,"tabId"|"epoch">;

// Validate the original snapshot against both the stored task and the live page.
export function assertVerificationTarget(target:VerificationTarget,task:Task,current:WorkerResult){
 const page=current.tabs.find(tab=>tab.id===target.tabId);
 if(task.tabId!==target.tabId||task.viewport.epoch!==target.epoch||current.tabId!==target.tabId||page?.epoch!==target.epoch)
  throw new BrowserError("网页已变化，请重新 snapshot 判断是否还需要人工验证。",409,"browser_verification_page_changed");
 if(page.startPage||!/^https?:\/\//i.test(page.url))
  throw new BrowserError("当前页面不支持人工验证。",409,"browser_verification_unavailable");
}
