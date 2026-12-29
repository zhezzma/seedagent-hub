import {defineTool,type ToolExecutionApi} from "@earendil-works/pi-durable";
import type {Context} from "@earendil-works/chord/context";
import type {ExtensionContext} from "@seedagent/sdk";
import {encodeSessionId} from "@seedagent/sdk";
import {Type} from "typebox";
import type {BrowserManager} from "./manager.js";
import {BrowserLogin,LoginSignal} from "./login.js";
import {BrowserError,finished,terminal,type LoginFieldIssue,type LoginRequest,type Task} from "./types.js";
const id=Type.String({minLength:1,maxLength:120});
const str=Type.String({maxLength:2048});
const tabId=Type.Optional(id);
const schema=Type.Union([
 Type.Object({action:Type.Literal("open"),profileId:Type.Optional(id),url:Type.Optional(str),headed:Type.Optional(Type.Boolean())},{additionalProperties:false}),
 Type.Object({action:Type.Literal("navigate"),taskId:id,tabId,url:str},{additionalProperties:false}),
 Type.Object({action:Type.Literal("snapshot"),taskId:id,tabId},{additionalProperties:false}),
 Type.Object({action:Type.Literal("click"),taskId:id,tabId,ref:id,epoch:Type.Integer()},{additionalProperties:false}),
 Type.Object({action:Type.Literal("fill"),taskId:id,tabId,ref:id,epoch:Type.Integer(),text:Type.String({maxLength:2000})},{additionalProperties:false}),
 Type.Object({action:Type.Literal("scroll"),taskId:id,tabId,deltaX:Type.Optional(Type.Number()),deltaY:Type.Optional(Type.Number())},{additionalProperties:false}),
 Type.Object({action:Type.Literal("wait"),taskId:id,mode:Type.Literal("login"),tabId:id,epoch:Type.Integer({description:"Numeric epoch from the same current snapshot as the refs, not a string"}),usernameRef:Type.Optional(Type.String({minLength:1,maxLength:120,description:"Editable username input ref. Omit on password-only steps; never pass the selected account label or link."})),passwordRef:Type.Optional(Type.String({minLength:1,maxLength:120,description:"Current password input ref from snapshot.loginTargets.passwordRefs, not a button, OTP or new-password input."}))},{additionalProperties:false}),
 Type.Object({action:Type.Literal("wait"),taskId:id,mode:Type.Literal("manual")},{additionalProperties:false}),
 Type.Object({action:Type.Literal("wait"),taskId:id,mode:Type.Literal("verification"),tabId:id,epoch:Type.Integer()},{additionalProperties:false}),
 Type.Object({action:Type.Literal("wait"),taskId:id,mode:Type.Literal("page"),tabId,timeoutMs:Type.Optional(Type.Integer({minimum:100,maximum:10000})),condition:Type.Optional(Type.Union([Type.Literal("loaded"),Type.Literal("navigation")]))},{additionalProperties:false}),
 Type.Object({action:Type.Literal("tab"),taskId:id,operation:Type.Union([Type.Literal("list"),Type.Literal("new"),Type.Literal("select"),Type.Literal("close")]),tabId,url:Type.Optional(str)},{additionalProperties:false}),
 Type.Object({action:Type.Literal("list")},{additionalProperties:false}),
 Type.Object({action:Type.Literal("stop"),taskId:id},{additionalProperties:false})
]);
const text=(value:unknown,isError=false)=>({output:[{type:"text" as const,text:JSON.stringify(value).slice(0,16000)}],...(isError?{isError:true}:{})});
const safeTask=(t:Task,lastDenial?:Task["lastDenial"])=>({taskId:t.id,state:t.state,control:t.control,tabId:t.tabId,tabs:t.tabs.map(x=>({id:x.id,epoch:x.epoch})),...(lastDenial?{lastDenial}:{})});
const FIELD_HINTS:Record<LoginFieldIssue["reason"],string>={
 missing_ref:"没有传入登录字段。只传当前页面需要填写的字段。",
 duplicate_ref:"账号和密码不能引用同一个控件。分步登录只传当前字段。",
 wrong_type:"所选控件不是对应的可填写账号框或密码框。已选账号标签、按钮和‘显示密码’都不是输入框。",
 unavailable:"所选控件未就绪、已移除、不可见、禁用或只读。仅在页面仍在加载时先 wait page；新快照中出现合适候选才重试。",
 different_form:"两个控件不属于同一个表单。不要把账号选择器、旧账号框或其他表单和当前密码框一起传。",
 one_time_code:"这是一次性验证码框，不是登录密码框；如确为验证页，走网站原生验证，不要调用 wait login。",
 new_password:"这是设置新密码的字段，不要向其中回填已保存的登录密码。",
};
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
  if(row.state!=="completed")return text({requestId:row.id,outcome:row.state,taskId:row.taskId,...(row.state==="stale"?{next:"snapshot"}:{})},true);
  const control=manager.task(row.taskId).control;
  if(row.mode==="manual"&&row.purpose==="human_verification"){
   const prompt=control==="agent"?"请先用 snapshot 核对原页，不要重复提交。":"浏览器仍由用户控制，请等交还后再核对原页。";
   return text({requestId:row.id,outcome:row.state,taskId:row.taskId,control,meaning:"user_confirmed_manual_release",purpose:"human_verification",verified:false,next:control==="agent"?"snapshot":"user_continue_in_viewer",message:prompt});
  }
  if(row.mode==="manual")return text({requestId:row.id,outcome:row.state,taskId:row.taskId,control,meaning:"user_confirmed_manual_release",filled:true,submitted:true,verified:false,next:"snapshot_to_verify_login",message:"用户已确认在网站完成登录并交还控制权。请 snapshot 核验登录状态。"});
  const filled=row.fields==="both"?["username","password"]:row.fields?[row.fields]:[];
  return text({requestId:row.id,outcome:row.state,taskId:row.taskId,control,filled,submitted:false,verified:false,next:control==="agent"?"snapshot":"user_continue_in_viewer",...(row.fields==="username"?{message:"仅填了账号，未点击提交。先 snapshot 判断是否需点击本步‘下一步’；翻页后重新 snapshot。若已选账号且只需填写密码，从 loginTargets.passwordRefs 选当前密码框，只传 passwordRef。Browser 按账号设置自动用或询问，别让用户重输。"}:{})});
 }
 return defineTool({
  name:"browser",description:`操作服务器专用浏览器。open 可省略 profileId；list 返回当前会话任务和资料。open 带 headed:true 时用有头窗口（需要宿主有图形显示，Linux 需先配置 DISPLAY），用于人工验证等需要看到真实窗口的场景；仅在设置为“自动”时生效，设置为无头或有头时所有任务强制该模式。同一 Profile 不能混用有头与无头任务。其他操作：navigate、snapshot、click/fill、scroll、tab、wait、stop。禁止任意脚本、Cookie、原始 CDP 和文件访问。未经授权，不得复制敏感浏览内容到共享文件或其他会话。
登录：先 snapshot，判断是账号步、密码步还是账号密码同页。loginTargets 只列本快照可作为账号/密码输入的候选 ref（不是发送凭据的授权）；结合 elements 的标签、type、name、autocomplete 判断语义，不猜测。账号已选中且只需填密码时，从 loginTargets.passwordRefs 选实际密码输入框；不要选显示账号的文字/按钮，也不要选“显示密码”按钮。新密码和验证码不是登录密码。
调用 {action:"wait", mode:"login", taskId, tabId, epoch, usernameRef?, passwordRef?}，原样使用同一份最新 snapshot 的 tabId、epoch、ref；从 snapshot 到调用之间不要点击、再次拍快照或换标签。账号步仅传 usernameRef，密码步仅传 passwordRef（完全省略 usernameRef）；只有本步确实要填同一表单的两个输入框才同时传。没有明确候选时不要猜；页面若正在加载，wait page 后重新 snapshot。
Browser 用扩展自己的加密账号库，不是 secret-vault。已保存的「自动使用」且当前页面通过校验才直接填；否则通过浏览器登录卡打开可信宿主表单确认。仅本次填写的分步登录，在账号页输入后，密码页可能需要确认使用本次已输入的密码，不代表需要重新输入。快照不返回输入值；filled:true/false 只表示网页输入框有无内容，不表示密码有没有保存或暂存。不要在聊天或工具参数中索要、传递密码或验证码，也不要通过网页普通 fill 传递。只有确有登录卡时才说“请在浏览器安全登录卡继续”，不要让用户重输。
失败时按具体 error、issue 和 next 行动：browser_login_stale 才表示快照引用/页面可能已失效；browser_login_fields 表示字段选择或状态不符，刷新后必须修正选择，不要对同一控件原样重试；browser_login_unsafe 不重试同一页。最多修正重试一次，再失败说明缺少的目标或校验原因；没有卡就不要让用户找卡，也不自动降级为手动。Passkey、2FA 等非人机验证的登录步骤确需用户接管且用户同意时，使用 wait manual；人机验证使用下面专用流程。
人机验证：仅当网页明确要求用户操作、阻碍当前任务且用户同意接管时，用最新 snapshot 的 tabId、epoch 调用 {action:"wait", mode:"verification", taskId, tabId, epoch}。仅加载、自动检查或有验证徽标时不调用。当前人机验证由用户在原网页手动处理。页面已变化时按 next 重新 snapshot。交还只表示用户已交回控制权，不代表网站已放行；按 next 核对原页，不重复提交。
成功时 filled 只列已填字段；submitted:false 表示 Browser 未点提交，verified:false 表示尚未核验登录。按 next 重新 snapshot，再判断实际页面是否需要“下一步”或“登录”。`,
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
     const task=await ctx.host.runMaintenanceWork(()=>manager.open({...s,profileId,...(args.headed===undefined?{}:{headed:args.headed})},args.url,"tool:"+api.callId));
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
     const request=(()=>{
      if(args.mode==="manual")return {mode:"manual"} as const;
      if(args.mode==="verification")return {mode:"verification",tabId:args.tabId,epoch:args.epoch} as const;
      const {tabId,epoch,usernameRef,passwordRef}=args;
      if(usernameRef)return {mode:"login",target:{tabId,epoch,usernameRef,passwordRef}} as const;
      if(passwordRef)return {mode:"login",target:{tabId,epoch,passwordRef}} as const;
      throw new BrowserError("Select at least one credential field",409,"browser_login_fields",{reason:"missing_ref"});
     })();
     const created=await login.create(task,Number(api.taskId),api.callId,request);
     if("resolved" in created)return text({taskId:task.id,verification:"resolved",next:"snapshot",message:"验证码已自动处理。请 snapshot 核对当前页面后继续任务。"});
     let row:LoginRequest=created;
     try{
      if(row.mode==="login")row=await login.autoFill(row.id);
      if(finished(row.state))return loginResult(row);
      await api.commit(async tx=>{await tx.appendEntry(api.conversationId,{kind:"browser:login",data:{taskId:task.id,requestId:row.id}})},context)
     }catch(error){
      const current=login.row(row.id);login.finish(current.id,current.state==="intent"?"uncertain":"cancelled");throw error
     }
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
    const code=err instanceof BrowserError?err.code:undefined;
    if(args.action==="wait"&&args.mode==="verification"){
     const changed=code==="browser_verification_page_changed";
     return text({error:code??"browser_verification_unavailable",taskId:args.taskId,next:changed?"snapshot":"stop_verification",message:err instanceof BrowserError?err.message:"无法确认验证页面状态，请停止本次验证。"},true);
    }
    if(err instanceof BrowserError&&code==="browser_login_fields"){
     const issue=err.loginFieldIssue;
     const next=issue?.reason==="one_time_code"||issue?.reason==="new_password"?"check_page_step":"snapshot_and_reselect";
     const splitHint=issue?.field==="username"&&issue.reason==="wrong_type"&&args.action==="wait"&&args.mode==="login"&&args.passwordRef?"如果已进入密码页，完全省略 usernameRef，只传新快照中当前密码框的 passwordRef。 ":"";
     return text({error:code,issue,next,loginCardOpened:false,message:`${issue?FIELD_HINTS[issue.reason]:"所选控件未通过字段校验，不等于 ref 过期。"} ${splitHint}如仍在登录步骤，按新快照的 loginTargets 修正，最多重试一次；没有合格字段就停止，不要让用户重输密码。`},true);
    }
    if(code==="browser_login_stale")return text({error:code,next:"snapshot",loginCardOpened:false,message:"页面或引用已变化。只重新 snapshot 当前标签一次，立即使用返回的 tabId、epoch 和对应 ref；若仍旧失效，停止并说明。"},true);
    if(code==="browser_login_unsafe"||code==="browser_login_disabled")return text({error:code,next:"stop_login_attempt",loginCardOpened:false,message:code==="browser_login_unsafe"?"登录页或提交目标未通过安全检查，不要在同一页重试或要求用户重输密码。":"可信登录未启用，未打开登录卡。"},true);
    const error=err instanceof BrowserError?err.message:"Browser operation unavailable";
    return text({error,...(denial?{lastDenial:denial}:{})},true)
   }
  },
  async cancel(_args,api){const cp=api.checkpoint;if(cp&&typeof cp==="object"&&"requestId" in cp&&typeof cp.requestId==="string"){try{const r=login.row(cp.requestId);if(r.nativeTaskId===Number(api.taskId))login.finish(r.id,r.state==="intent"?"uncertain":"cancelled")}catch{}}}
 })
}
