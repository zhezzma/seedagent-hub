import {defineTool,type ToolExecutionApi} from "@earendil-works/pi-durable";
import type {Context} from "@earendil-works/chord/context";
import type {ExtensionContext} from "@seedagent/sdk";
import {encodeSessionId} from "@seedagent/sdk";
import {Type} from "typebox";
import type {BrowserManager} from "./manager.js";
import {BrowserLogin,LoginSignal} from "./login.js";
import {BrowserError,finished,terminal,type LoginRequest,type Task} from "./types.js";
const id=Type.String({minLength:1,maxLength:120});
const str=Type.String({maxLength:2048});
const tabId=Type.Optional(id);
const schema=Type.Union([
 Type.Object({action:Type.Literal("open"),profileId:Type.Optional(id),url:Type.Optional(str)},{additionalProperties:false}),
 Type.Object({action:Type.Literal("navigate"),taskId:id,tabId,url:str},{additionalProperties:false}),
 Type.Object({action:Type.Literal("snapshot"),taskId:id,tabId},{additionalProperties:false}),
 Type.Object({action:Type.Literal("click"),taskId:id,tabId,ref:id,epoch:Type.Integer()},{additionalProperties:false}),
 Type.Object({action:Type.Literal("fill"),taskId:id,tabId,ref:id,epoch:Type.Integer(),text:Type.String({maxLength:2000})},{additionalProperties:false}),
 Type.Object({action:Type.Literal("scroll"),taskId:id,tabId,deltaX:Type.Optional(Type.Number()),deltaY:Type.Optional(Type.Number())},{additionalProperties:false}),
 Type.Object({action:Type.Literal("wait"),taskId:id,mode:Type.Union([Type.Literal("login"),Type.Literal("manual"),Type.Literal("page")]),tabId,timeoutMs:Type.Optional(Type.Integer({minimum:100,maximum:10000})),condition:Type.Optional(Type.Union([Type.Literal("loaded"),Type.Literal("navigation")]))},{additionalProperties:false}),
 Type.Object({action:Type.Literal("tab"),taskId:id,operation:Type.Union([Type.Literal("list"),Type.Literal("new"),Type.Literal("select"),Type.Literal("close")]),tabId,url:Type.Optional(str)},{additionalProperties:false}),
 Type.Object({action:Type.Literal("list")},{additionalProperties:false}),
 Type.Object({action:Type.Literal("stop"),taskId:id},{additionalProperties:false})
]);
const text=(value:unknown,isError=false)=>({output:[{type:"text" as const,text:JSON.stringify(value).slice(0,16000)}],...(isError?{isError:true}:{})});
const safeTask=(t:Task,lastDenial?:Task["lastDenial"])=>({taskId:t.id,state:t.state,control:t.control,tabId:t.tabId,tabs:t.tabs.map(x=>({id:x.id,epoch:x.epoch})),...(lastDenial?{lastDenial}:{})});
async function scope(ctx:ExtensionContext,api:ToolExecutionApi,context:Context){
 const agentId=await ctx.sessions.readAgentId(api,context);
 if(!agentId||ctx.agents.isExtensionDisabled("browser",agentId))throw new BrowserError("Browser unavailable to this Agent",403);
 const root=await ctx.sessions.resolveSessionScopeId(api,api.conversationId,context);
 const branchId=Number(api.conversationId);
 const sessionId=encodeSessionId(agentId,root);
 const meta=await ctx.sessions.readMeta(api,root,context);
 if(!meta||meta.deleted||Number(meta.activeConversationId??root)!==branchId)throw new BrowserError("Browser requires active session branch",409);
 return {agentId,sessionId,branchId}
}
export function createBrowserTool(ctx:ExtensionContext,manager:BrowserManager,login:BrowserLogin){
 function loginResult(row:LoginRequest){
  if(row.state!=="completed")return text({requestId:row.id,outcome:row.state,taskId:row.taskId},true);
  const control=manager.task(row.taskId).control;
  if(row.mode==="manual")return text({requestId:row.id,outcome:row.state,taskId:row.taskId,control,meaning:"user_confirmed_manual_release",filled:true,submitted:true,verified:false,next:"snapshot_to_verify_login",message:"用户已确认在网站完成登录并交还控制权。请 snapshot 核验登录状态。"});
  // The model cannot see values in a snapshot. State explicitly that the fields
  // (including the password) are already filled, so it can continue to submit
  // instead of asking the user for a password or waiting again.
  const returned=control==="agent";
  return text({requestId:row.id,outcome:row.state,taskId:row.taskId,control,filled:true,submitted:false,verified:false,meaning:"fields_filled_not_submitted_or_verified",next:returned?"snapshot_and_click_submit":"user_submit_in_viewer",message:returned?"浏览器已把账号和密码填入登录表单（未提交），控制权已交还。请重新 snapshot 后点击登录/提交按钮，不要等待用户输入密码。":"浏览器已把账号和密码填入登录表单（未提交），当前由用户控制，请在查看器内提交。"});
 }
 return defineTool({
  name:"browser",description:"操作服务器专用浏览器。登录用扩展自己的加密账号库（独立于 secret-vault，GITHUB_TOKEN 等 API 令牌不能当网站密码，也不代表没有已保存账号）：open 登录页 → snapshot → wait login；有已保存自动账号会立即填入用户名和密码并返回 filled=true、submitted=false、next=snapshot_and_click_submit、control=agent（需开启模型凭据权限），此时重新 snapshot 并点击登录/提交按钮（如 Sign in），不要等待用户输入密码；没有自动账号时 wait login 挂起并显示浏览器登录卡（继续/手动登录），由用户通过可信宿主表单或查看器输入，不要向用户索要密码。\n新建浏览器使用 open（可省略 profileId，使用已验证的默认资料；若需要其他资料，先使用 list 获得资料名称和 ID）。list 同时返回当前会话的任务。\n其他操作包括 navigate、snapshot、click/fill 页面元素、scroll、tab、wait login/manual、stop。必须遵循用户对真实操作的授权。禁止任意脚本、Cookie、原始 CDP 和文件访问。\n登录细节：\n- 有匹配的已保存自动账号时：wait login 立即填入用户名和密码，并返回 outcome=completed、filled=true、submitted=false、verified=false、next=snapshot_and_click_submit、message；若已开启模型凭据权限且原会话有效，control=agent。此时应重新 snapshot 并 click 页面上的登录/提交按钮（例如 Sign in），不要等待用户输入密码，不要向用户索要密码；填充不等于已提交或登录成功。\n- 没有自动账号或控制权未交还时：wait login 会挂起，并在会话中显示浏览器登录卡（标题「添加密码」/「使用已保存账号」/「等待手动登录」，按钮「继续」和「手动登录」）。用户在卡片里通过可信宿主表单输入用户名和密码（可保存账号或设为自动填写），或点「手动登录」进入查看器自己操作；不要向用户索要密码或让用户在聊天中发送密码，用户完成并交还后 wait 会返回结果，再按 next 字段继续。\n- wait login 忽略 timeoutMs：有自动账号立即返回，没有则挂起直到用户处理或请求过期；账号密码用它（显示登录卡，挂起等用户填写）。\n- 2FA / 邮箱验证码 / 手机验证码 / 任何一次性验证码：不要用 wait login 或 wait manual（它们会挂起阻塞）。先 snapshot 确认页面需要验证码，然后直接在回复里告诉用户「页面需要 XX 验证码，请提供」并结束本轮；用户回复验证码后，用 fill 填入对应输入框（ref/epoch 先 snapshot 取），再继续后续操作。\n- wait manual 仅用于必须用户亲自操作浏览器的步骤（Passkey、硬件密钥、需要直接点击/输入的弹窗），会挂起直到用户在查看器完成并交还，不显示密码输入表单。\n- snapshot 的输入元素带 filled:true/false（只表示是否已有内容，不含具体值），可确认字段是否已填入。\n- 若操作返回「页面元素已失效或页面已跳转」，请重新 snapshot 查看当前页面后再操作，不要重复旧 ref/epoch。\n未经明确授权，不得将敏感浏览内容复制到共享文件或其他会话。",
  parameters:schema,callers:["model"],deferred:true,executionMode:"sequential",replay:"unsafe",
  async execute(args,api,context){
   try{
    const s=await scope(ctx,api,context);
    if(api.checkpoint&&typeof api.checkpoint==="object"&&"requestId" in api.checkpoint&&typeof api.checkpoint.requestId==="string"){
     let row=login.row(api.checkpoint.requestId);if(row.sessionId!==s.sessionId||row.branchId!==s.branchId||row.nativeTaskId!==Number(api.taskId))return text({state:"stale"},true);
     const signal=await api.readSignal(LoginSignal,row.id,context);
     if(!finished(row.state)){if(signal?.kind==="expired"||Date.now()>=row.expiresAt)row=login.finish(row.id,"expired");else return {kind:"sleep" as const,until:row.expiresAt,signals:[LoginSignal.key(row.id)],checkpoint:{requestId:row.id}}}
     return loginResult(row)
    }
    if(!manager.settings().modelEnabled)throw new BrowserError("Owner has not enabled browser model control",403);
    if(args.action==="list"){
     const profiles=manager.modelProfiles(),tasks=[];
     for(const t of manager.tasks().filter(t=>t.sessionId===s.sessionId&&!terminal(t.state))){
      // Same branch, or an orphaned task left by a branch switch in this session.
      if(t.branchId===s.branchId||!await manager.scopeCurrent(t))tasks.push(safeTask(t));
     }
     return text({profiles,defaultProfileId:profiles[0]?.id,modelCredentials:manager.settings().modelCredentials===true,tasks});
    }
    if(args.action==="open"){
     const profiles=manager.modelProfiles(),profileId=args.profileId??profiles[0]?.id;
     if(!profileId)throw new BrowserError("No valid browser profile; ask the owner to initialize a profile (初始化资料) or check existing profiles in Browser Settings",503);
     if(!profiles.some(p=>p.id===profileId))throw new BrowserError("Browser profile unavailable; check dedicated profiles in Settings",404);
     const task=await ctx.host.runMaintenanceWork(()=>manager.open({...s,profileId},args.url,"tool:"+api.callId));
     // Public card is only a stable resource identity, no page/credential data.
     await api.commit(async tx=>{await tx.appendEntry(api.conversationId,{kind:"browser:task",data:{taskId:task.id}})},context);
     // Until actual page access, retain only opaque task identity in chat.
     return text(args.url?safeTask(task,manager.lastDenial(task.id)):{taskId:task.id,state:task.state,control:task.control})
    }
    const task=await manager.adopt(args.taskId,s);
    if(args.action==="stop"){const stopped=await manager.stop(task.id);return text({taskId:stopped.id,state:stopped.state,cleanupUncertain:stopped.cleanupUncertain!==false},!terminal(stopped.state)||stopped.cleanupUncertain!==false)}
    // A persistent profile may be signed in. Treat every model access as private,
    // irrespective of URL, login form or the previous blank task.
    if(!await manager.scopeCurrent(task))throw new BrowserError("Browser session changed",409);
    if(args.action==="wait"&&args.mode!=="page"){
     let row=await login.create(task,Number(api.taskId),api.callId,args.mode);
     try{await api.commit(async tx=>{await tx.appendEntry(api.conversationId,{kind:"browser:login",data:{taskId:task.id,requestId:row.id}})},context)}catch(error){
      const current=login.row(row.id);login.finish(current.id,current.state==="intent"?"uncertain":"cancelled");throw error
     }
     if(row.mode==="login")row=await login.autoFill(row.id);
     if(finished(row.state))return loginResult(row);
     return {kind:"sleep" as const,until:row.expiresAt,signals:[LoginSignal.key(row.id)],checkpoint:{requestId:row.id}}
    }
    if(args.action==="snapshot"){
     return text(await manager.agent(task.id,s,"snapshot",{tabId:args.tabId}))
    }
    if(args.action==="navigate")await manager.agent(task.id,s,"navigate",{tabId:args.tabId,url:args.url,action:"goto"});
    else if(args.action==="click")await manager.agent(task.id,s,"action",{type:"click",ref:args.ref,epoch:args.epoch,tabId:args.tabId});
    else if(args.action==="fill")await manager.agent(task.id,s,"action",{type:"fill",ref:args.ref,epoch:args.epoch,tabId:args.tabId,text:args.text});
    else if(args.action==="scroll")await manager.agent(task.id,s,"action",{type:"scroll",deltaX:args.deltaX,deltaY:args.deltaY,tabId:args.tabId});
    else if(args.action==="tab"&&args.operation!=="list")await manager.agent(task.id,s,"tab",{action:args.operation,tabId:args.tabId,url:args.url});
    else if(args.action==="wait")return text(await manager.agent(task.id,s,"waitPage",{tabId:args.tabId,condition:args.condition??"loaded",timeoutMs:args.timeoutMs??5000}));
    return text(safeTask(manager.task(task.id),manager.lastDenial(task.id)))
   }catch(err){
    const denial="taskId" in args&&typeof args.taskId==="string"?manager.lastDenial(args.taskId):undefined;
    const error=err instanceof BrowserError?err.message:"Browser operation unavailable";
    return text({error,...(denial?{lastDenial:denial}:{})},true)
   }
  },
  async cancel(_args,api){const cp=api.checkpoint;if(cp&&typeof cp==="object"&&"requestId" in cp&&typeof cp.requestId==="string"){try{const r=login.row(cp.requestId);if(r.nativeTaskId===Number(api.taskId))login.finish(r.id,r.state==="intent"?"uncertain":"cancelled")}catch{}}}
 })
}
