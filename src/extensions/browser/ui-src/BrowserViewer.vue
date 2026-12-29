<script setup lang="ts">
import { computed, ref, onBeforeUnmount, onMounted, watch, nextTick } from "vue";
import { useHostContext } from "@seedagent/sdk/ui";
import BrowserFrame from "./BrowserFrame.vue";
import BrowserStartPage from "./BrowserStartPage.vue";
import { type Task, type PendingLogin, useTask, get, post, taskPath, requestId, alive } from "./api";
const props=defineProps<{taskId:string;loginRequestId?:string;purpose?:PendingLogin["purpose"]}>();const ctx=useHostContext();
const verification=computed(()=>!!props.loginRequestId&&props.purpose==="human_verification");
const {task,error,refresh}=useTask(ctx,()=>props.taskId);
const loginClaim=ref("");const loginRevision=ref<number>();const address=ref("");const lease=ref("");const failure=ref("");const busy=ref(false);const keyboard=ref(false);const surface=ref<HTMLElement>();const typing=ref<HTMLInputElement>();
const frame=ref<{generation:string;epoch:number;tabId:string;width:number;height:number}>();const gateway=ctx.api.getBaseUrl();let stopped=false;let composingFor:string|null=null;let lastCommit="";let committing:ReturnType<typeof setTimeout>|undefined;let focusSequence=0;let focusPending=false;let inputChain=Promise.resolve();let lastMoveAt=0;let layoutEpoch=0;let inputEpoch=0;let reacquireBlocked=false;let resizeObserver:ResizeObserver|undefined;let activePointer:{id:number;x:number;y:number;lastX:number;lastY:number;touch:boolean;moved:boolean;button:"left"|"right"}|undefined;
type HeldTakeover={requestId:string;generation:string;gateway:string};
const heldKey=(id:string)=>"browser.heldTakeover:"+id;
function readHeld(id:string):HeldTakeover|undefined{const raw=ctx.shared.get(heldKey(id));if(!raw||typeof raw!=="object")return undefined;const v=raw as Partial<HeldTakeover>;return typeof v.requestId==="string"&&typeof v.generation==="string"&&v.gateway===gateway?v as HeldTakeover:undefined;}
function saveHeld(id:string,generation:string,reqId:string){ctx.shared.set(heldKey(id),{requestId:reqId,generation,gateway});}
function clearHeld(id:string){ctx.shared.delete(heldKey(id));}
const activeTab=computed(()=>task.value?.tabs.find(t=>t.id===task.value?.tabId));
const online=ref(navigator.onLine);const clipboardBusy=ref(false);const clipboardStatus=ref("");
const controlled=computed(()=>!error.value&&!!lease.value&&task.value?.control==="human"&&task.value.canControl&&alive(task.value)&&online.value&&!document.hidden);
const canType=computed(()=>controlled.value);
const canClipboard=computed(()=>canType.value&&!props.loginRequestId&&task.value?.canView===true&&!activeTab.value?.startPage);
const startPage=computed(()=>online.value&&!error.value&&!!task.value?.canView&&alive(task.value)&&activeTab.value?.startPage===true);
const viewerStatus=computed(()=>{const t=task.value;if(!online.value||error.value||t?.state==="lost")return "连接丢失";if(!t||t.state==="starting")return "正在连接";if(t.state==="stopping")return "正在停止";if(t.state==="stopped")return "已停止";if(controlled.value)return "你已接管";if(t.needsObservation)return "待人工确认";if(t.control==="human")return t.hasControlLease&&!t.holdsControl?"已被其他设备接管":"正在观看";return "AI 控制"});
const canFocusTyping=computed(()=>canType.value&&!startPage.value&&!!task.value?.editTarget);
watch(canType,allowed=>{if(!allowed){resetTyping();keyboard.value=false;clipboardStatus.value="";}});
watch([()=>task.value?.id,()=>task.value?.tabId,()=>task.value?.generation],()=>{focusSequence++;focusPending=false;resetTyping();});
// A changed epoch invalidates coordinates, not a still-verified input element.
watch(()=>task.value?.editTarget,(target,previous)=>{if(previous&&target!==previous&&!focusPending)resetTyping();else clearTyping();});
watch(canFocusTyping,allowed=>{if(!allowed)resetTyping();});
watch(()=>task.value?.tabId,()=>{clipboardStatus.value="";address.value=activeTab.value?.url??"";});
const aligned=computed(()=>Boolean(frame.value&&task.value&&frame.value.generation===task.value.generation&&frame.value.epoch===task.value.viewport.epoch&&frame.value.tabId===task.value.tabId));
// Touch-first or narrow viewers get a phone-sized page; otherwise the desktop 1280×800 page.
const mobileDevice=navigator.maxTouchPoints>0&&matchMedia("(pointer:coarse)").matches||window.innerWidth<=640;
const deviceSize=ref<{wide:boolean;mobile:boolean;width:number;height:number}>();
// The IME shrinks the visible surface, not the phone. Only a change of layout
// width can signal rotation; height-only resizes just rescale the local image.
let deviceLayoutWidth=0;
function planDevice(){
    const w=surface.value?.clientWidth,h=surface.value?.clientHeight;
    if(!w||!h)return;
    if(deviceSize.value&&Math.abs(window.innerWidth-deviceLayoutWidth)<8)return;
    deviceLayoutWidth=window.innerWidth;
    const wide=mobileDevice&&screen.width===window.innerWidth?screen.width>screen.height:window.innerWidth>window.innerHeight;
    if(deviceSize.value?.wide===wide)return;
    const width=wide?915:412;
    deviceSize.value={wide,mobile:mobileDevice,...(mobileDevice?{width,height:Math.min(915,Math.max(wide?360:400,Math.round(width*h/w)))}:{width:1280,height:800})};
}
let deviceRequest="";
function syncDevice(){const t=task.value,d=deviceSize.value;if(!d||!t||!controlled.value||!aligned.value)return;if(t.viewport.width===d.width&&t.viewport.height===d.height){deviceRequest="";return;}const key=lease.value+"|"+t.tabId+"|"+t.viewport.epoch+"|"+d.mobile+"|"+d.width+"x"+d.height;if(key===deviceRequest)return;deviceRequest=key;input({type:"device",mobile:d.mobile,width:d.width,height:d.height},false);}
watch([controlled,deviceSize,aligned,()=>task.value?.viewport.width,()=>task.value?.viewport.height,()=>task.value?.tabId],syncDevice);
watch(()=>activeTab.value?.url,(v)=>{if(document.activeElement?.getAttribute("data-browser-address")!=="1")address.value=v??"";},{immediate:true});
function tryAutoReacquire(){
    const t=task.value;if(!t||error.value||!current()||document.hidden||busy.value||lease.value||reacquireBlocked)return;
    if(!alive(t)||!t.canControl||t.control!=="human")return;
    const held=readHeld(t.id);if(!held||held.generation!==t.generation)return;
    void control("takeover",false,held.requestId);
}
watch(()=>props.taskId,()=>{reacquireBlocked=false;});
watch([()=>task.value?.id,()=>task.value?.generation,()=>task.value?.control,()=>task.value?.canControl,()=>task.value?.state,()=>error.value],()=>{const t=task.value;if(!t)return;if(!t.canControl||t.control!=="human"||!alive(t)){invalidateLease();clearHeld(t.id);return;}tryAutoReacquire();},{immediate:true});
watch(()=>task.value?.state,state=>{if(state==="stopped")ctx.ui.closeSelf?.();else if(state==="lost"){invalidateLease();clearHeld(props.taskId);failure.value="浏览器连接已丢失（异常退出）";}},{immediate:true});
function invalidateLease(){if(activePointer?.touch)touchStage("lease-cleared");lease.value="";activePointer=undefined;frame.value=undefined;keyboard.value=false;deviceRequest="";focusSequence++;focusPending=false;resetTyping();}
function current(){return !stopped&&ctx.api.getBaseUrl()===gateway;}
function body(t:Task,reqId=requestId()){return {generation:t.generation,requestId:reqId,leaseId:lease.value,tabId:t.tabId};}
function controlFailure(error:unknown):string{
    const code=typeof error==="object"&&error&&"code" in error?Number(error.code):0;
    const errorCode=typeof error==="object"&&error&&"errorCode" in error&&typeof error.errorCode==="string"?error.errorCode:undefined;
    const reason=typeof error==="object"&&error&&"message" in error&&typeof error.message==="string"?error.message:undefined;
    if(errorCode==="browser_controlled_by_other"||reason==="Browser is already controlled by another device")return "该浏览器已被其他设备接管，请等待对方交还或租约过期后重试";
    switch(reason){
        case "Control lease expired":return "接管租约已过期，请重新点击接管";
        case "Browser task changed":return "浏览器任务状态已变化，请刷新后重试";
        case "Browser unavailable":return "浏览器已停止或不可用";
        case "Browser permission denied":return "当前设备没有此浏览器的控制权限";
        case "Login request changed":
        case "Login request changed or expired":return (verification.value?"人机验证":"登录")+"请求状态已变化或已过期，请返回刷新";
    }
    if(code===403)return "没有控制权限或安全连接不满足";
    if(code===409)return reason?`操作冲突：${reason}`:"操作状态已变化，请刷新后重试";
    if(code===410)return "浏览器已停止或连接丢失";
    if(code===429)return "操作过于频繁，请稍后重试";
    return "操作未确认，请刷新任务状态后重试";
}
async function control(action:"takeover"|"release"|"stop",loginDone=false,reuseRequestId?:string){
    const t=task.value;if(!t?.canControl||error.value||busy.value||!current()||!online.value)return;
    if(action==="stop"&&!await ctx.ui.confirm({message:"停止此浏览器任务？",danger:true}))return;
    if(loginDone&&!props.loginRequestId)return;
    if(loginDone&&!await ctx.ui.confirm({message:verification.value?"确认已在原网页手动处理人机验证，并将控制权交还给 AI？":"确认已经在实际网站完成登录，并把任务交还给 AI？"}))return;
    busy.value=true;failure.value="";
    const reqId=action==="takeover"?(reuseRequestId??requestId()):requestId();
    try{
        if(action==="takeover"&&props.loginRequestId){const req=(await get<{request:PendingLogin}>(ctx,"/login-requests/"+encodeURIComponent(props.loginRequestId))).request;if(!req.canClaim||req.taskId!==t.id)throw new Error("login unavailable");const c=await post<{claimId:string;request:PendingLogin}>(ctx,"/login-requests/"+encodeURIComponent(req.id)+"/claim",{revision:req.revision,requestId:requestId()}); loginClaim.value=c.claimId;loginRevision.value=c.request.revision;}
        const res=await post<{leaseId?:string;task:Task}>(ctx,taskPath(t.id,"/"+action),{...body(t,reqId),...(loginDone?{loginDone:true,requestId:props.loginRequestId,claimId:loginClaim.value,revision:loginRevision.value}:{})});
        if(!current())return;
        if(action==="takeover"&&res.leaseId){lease.value=res.leaseId;saveHeld(t.id,res.task.generation,reqId);reacquireBlocked=false;deviceRequest="";planDevice();task.value=res.task;}else {clearHeld(t.id);invalidateLease();if(res.task)task.value=res.task;}
        await refresh();
    }catch(err){if(action==="takeover")clearHeld(t.id);if(reuseRequestId)reacquireBlocked=true;invalidateLease();failure.value=controlFailure(err);await refresh();}finally{busy.value=false;}
}
let heartbeat:ReturnType<typeof setInterval>|undefined;
async function beat(){const t=task.value,expected=lease.value;if(!expected||!t||!current())return;if(document.hidden){suspendOnHide();return;}
    const sameLease=()=>current()&&lease.value===expected&&task.value?.id===t.id&&task.value.generation===t.generation;
    try{const res=await post<{task:Task}>(ctx,taskPath(t.id,"/heartbeat"),body(t));if(sameLease()&&task.value&&res.task.generation===t.generation&&res.task.revision>=task.value.revision)task.value=res.task;}
    catch{if(!sameLease())return;clearHeld(t.id);invalidateLease();failure.value="接管连接已中断";void refresh();}
}
function suspendOnHide(){invalidateLease(); /* Stop heartbeats; the server lease expires and control returns to AI. */}
function onHidden(){if(document.hidden){suspendOnHide();frame.value=undefined;}else if(online.value)void refresh().then(()=>tryAutoReacquire());}
function onOffline(){online.value=false;suspendOnHide();}
function onOnline(){online.value=true;onHidden();}
onMounted(()=>{ctx.shared.set("browser.activeViewerTask",props.taskId);if(surface.value){let width=surface.value.clientWidth,height=surface.value.clientHeight;resizeObserver=new ResizeObserver(()=>{const nextWidth=surface.value?.clientWidth??0,nextHeight=surface.value?.clientHeight??0;if(width===nextWidth&&height===nextHeight)return;width=nextWidth;height=nextHeight;layoutEpoch++;planDevice();const old=activePointer;if(old?.touch)touchStage("layout-changed");activePointer=undefined;if(old)focusPending=false;if(old&&!old.touch)input({type:"up",x:old.lastX,y:old.lastY,button:old.button});});resizeObserver.observe(surface.value);}heartbeat=setInterval(()=>void beat(),3000);document.addEventListener("visibilitychange",onHidden);window.addEventListener("offline",onOffline);window.addEventListener("online",onOnline);});
onBeforeUnmount(()=>{resizeObserver?.disconnect();if(ctx.shared.get("browser.activeViewerTask")===props.taskId)ctx.shared.delete("browser.activeViewerTask");stopped=true;clearInterval(heartbeat);invalidateLease();document.removeEventListener("visibilitychange",onHidden);window.removeEventListener("offline",onOffline);window.removeEventListener("online",onOnline);});
function coordinates(e:{clientX:number;clientY:number},target?:EventTarget|null){if(startPage.value)return;const el=target instanceof HTMLElement?target:surface.value,m=frame.value,t=task.value;if(!el){touchStage("missing-surface");return;}if(!m){touchStage("missing-frame");return;}if(!t||!aligned.value){touchStage("stale-frame");return;}if(m.width!==t.viewport.width||m.height!==t.viewport.height){touchStage("size-mismatch");return;}const r=el.getBoundingClientRect();const fit=Math.min(r.width/m.width,r.height/m.height);if(!Number.isFinite(fit)||fit<=0){touchStage("invalid-fit");return;}const x=(e.clientX-r.left-(r.width-m.width*fit)/2)/fit,y=(e.clientY-r.top-(r.height-m.height*fit)/2)/fit;if(!Number.isFinite(x)||!Number.isFinite(y)||x<0||y<0||x>=m.width||y>=m.height){touchStage("out-of-bounds");return;}return {x:Math.min(m.width-1,Math.round(x)),y:Math.min(m.height-1,Math.round(y))};}
let queuedWheel:{x:number;y:number;deltaX:number;deltaY:number;layout:number;epoch:number;lease:string;tab?:string}|undefined;
watch(error,message=>{
    if(!message)return;
    const mouseHeld=activePointer&&!activePointer.touch;
    activePointer=undefined;queuedWheel=undefined;inputEpoch++;focusSequence++;focusPending=false;frame.value=undefined;
    // Do not replay a mouse release into an uncertain document. Require an
    // explicit fresh takeover if the old gesture may have been dispatched.
    if(mouseHeld){clearHeld(props.taskId);reacquireBlocked=true;invalidateLease();}
},{flush:"sync"});
function scrollAt(p:{x:number;y:number},deltaX:number,deltaY:number){
    const t=task.value;if(!t||!controlled.value||!aligned.value)return;
    const last=queuedWheel;
    if(last&&last.layout===layoutEpoch&&last.epoch===t.viewport.epoch&&last.tab===t.tabId&&last.lease===lease.value){
        last.x=p.x;last.y=p.y;last.deltaX+=deltaX;last.deltaY+=deltaY;return;
    }
    queuedWheel={...p,deltaX,deltaY,layout:layoutEpoch,epoch:t.viewport.epoch,lease:lease.value,tab:t.tabId};
    input({type:"wheel"});
}
function input(data:Record<string,unknown>,needsFrame=true,syncFocus=false){
    const wheel=data.type==="wheel"?queuedWheel:undefined;
    if(!wheel)queuedWheel=undefined;
    const keyInput=data.type==="text"||data.type==="key",t=task.value;
    if(!t||t.id!==props.taskId||!controlled.value||!current()||keyInput&&!canType.value||needsFrame&&!aligned.value){if(syncFocus)focusPending=false;return;}
    const expected=lease.value,layout=layoutEpoch,focus=focusSequence,connection=inputEpoch;
    const payload={...body(t),viewportEpoch:needsFrame?frame.value!.epoch:t.viewport.epoch,...data};
    inputChain=inputChain.then(async()=>{
        if(wheel){
            if(wheel===queuedWheel)queuedWheel=undefined;
            const {x,y,deltaX,deltaY}=wheel;Object.assign(payload,{x,y,deltaX,deltaY});
        }
        try{
            if(connection!==inputEpoch||!current()||!controlled.value||props.taskId!==t.id||keyInput&&!canType.value||("editTarget" in data&&(!data.editTarget||task.value?.editTarget!==data.editTarget))||data.clipboard===true&&!canClipboard.value||expected!==lease.value||(needsFrame&&layout!==layoutEpoch)||task.value?.generation!==t.generation||task.value?.viewport.epoch!==payload.viewportEpoch||task.value?.tabId!==t.tabId)return;
            const res=await post<{task:Task}>(ctx,taskPath(t.id,"/input"),payload);
            if(current()&&props.taskId===t.id&&lease.value===expected&&res.task){
                if(!task.value||res.task.revision>=task.value.revision)task.value=res.task;
                if(syncFocus)await syncInputFocus(res.task,expected,focus);
                failure.value="";

            }
        }catch(err){
            if(!current()||lease.value!==expected)return;
            if(err&&typeof err==="object"&&"errorCode" in err&&err.errorCode==="browser_input_stale"){
                if(data.type==="device")deviceRequest="";
                frame.value=undefined;await refresh();return;
            }
            if(err&&typeof err==="object"&&"errorCode" in err&&err.errorCode==="browser_input_rejected"){
                failure.value=err instanceof Error?err.message:"输入未执行";
                await refresh();return;
            }
            clearHeld(t.id);invalidateLease();failure.value="输入未确认，接管已中断";void refresh();
        }
        finally{if(syncFocus&&focusSequence===focus)focusPending=false;}
    });
}
function pointerDown(e:PointerEvent){if(e.pointerType==="touch"||!controlled.value)return;const p=coordinates(e);if(!p)return;e.preventDefault();focusSequence++;focusPending=true;surface.value?.focus({preventScroll:true});surface.value?.setPointerCapture(e.pointerId);activePointer={id:e.pointerId,x:p.x,y:p.y,lastX:p.x,lastY:p.y,touch:false,moved:false,button:e.button===2?"right":"left"};input({type:"down",...p,button:activePointer.button});}
function pointerMove(e:PointerEvent){if(e.pointerType==="touch")return;const p=coordinates(e);if(!p)return;const a=activePointer;if(a?.touch)return;if(!a||a.id!==e.pointerId){if(e.pointerType==="mouse"&&controlled.value&&performance.now()-lastMoveAt>45){lastMoveAt=performance.now();input({type:"move",...p});}return;}if(Math.abs(p.x-a.x)+Math.abs(p.y-a.y)>5)a.moved=true;if(performance.now()-lastMoveAt>30){lastMoveAt=performance.now();input({type:"move",...p});}a.lastX=p.x;a.lastY=p.y;}
function pointerUp(e:PointerEvent){if(e.pointerType==="touch")return;const a=activePointer;if(!a||a.touch||a.id!==e.pointerId)return;activePointer=undefined;const p=coordinates(e)??{x:a.lastX,y:a.lastY};const click=!a.moved&&a.button==="left";if(!click)focusPending=false;input({type:"up",...p,button:a.button},true,click);}
function pointerCancel(e:PointerEvent){if(e.pointerType==="touch")return;const a=activePointer;if(a?.touch)return;activePointer=undefined;focusPending=false;if(a)input({type:"up",x:a.lastX,y:a.lastY,button:a.button});}
// Touch events are used directly for touch devices. Keep mouse PointerEvents separate
// so browsers cannot cancel a tap during compatibility-mouse/focus dispatch.
function touchStage(stage:string){if(surface.value){surface.value.dataset.touchStage=[...(surface.value.dataset.touchStage??"").split("|").filter(Boolean).slice(-5),stage].join("|");}}
function touchStart(e:TouchEvent){touchStage("start");if(!controlled.value||e.touches.length!==1){touchStage("not-ready");activePointer=undefined;return;}const finger=e.changedTouches[0],p=coordinates(finger,e.currentTarget);if(!p){touchStage("outside-frame");return;}touchStage("tracking");e.preventDefault();activePointer={id:finger.identifier,x:p.x,y:p.y,lastX:p.x,lastY:p.y,touch:true,moved:false,button:"left"};}
function touchMove(e:TouchEvent){const a=activePointer;if(!a?.touch)return;const finger=Array.from(e.changedTouches).find(t=>t.identifier===a.id);if(!finger)return;const p=coordinates(finger,e.currentTarget);if(!p)return;e.preventDefault();if(Math.abs(p.x-a.x)+Math.abs(p.y-a.y)>7)a.moved=true;if(a.moved)scrollAt(p,a.lastX-p.x,a.lastY-p.y);a.lastX=p.x;a.lastY=p.y;}
function touchEnd(e:TouchEvent){const a=activePointer;if(!a?.touch){touchStage("no-active-touch");return;}const finger=Array.from(e.changedTouches).find(t=>t.identifier===a.id);if(!finger){touchStage("wrong-touch");return;}activePointer=undefined;e.preventDefault();const p=coordinates(finger,e.currentTarget);if(p&&!a.moved){touchStage("queued");focusSequence++;focusPending=true;if(!ownsInputFocus())surface.value?.focus({preventScroll:true});input({type:"click",...p,button:"left"},true,true);}else touchStage(p?"swipe":"outside-frame");}
function touchCancel(){touchStage("cancelled");if(activePointer?.touch)activePointer=undefined;}
function wheel(e:WheelEvent){const p=coordinates(e);if(!p||!controlled.value)return;e.preventDefault();scrollAt(p,e.deltaX,e.deltaY);}
function ownsInputFocus(){const r=surface.value?.getRootNode();const focused=r instanceof ShadowRoot?r.activeElement:document.activeElement;return focused===surface.value||focused===typing.value;}
async function syncInputFocus(t:Task,expected:string,focus:number){
    if(!t.editTarget||!ownsInputFocus())return;
    await nextTick();
    if(current()&&focusSequence===focus&&canFocusTyping.value&&ownsInputFocus()&&lease.value===expected&&task.value?.id===t.id&&task.value.generation===t.generation&&task.value.tabId===t.tabId&&task.value.editTarget===t.editTarget)typing.value?.focus({preventScroll:true});
}
function clearTyping(){composingFor=null;lastCommit="";clearTimeout(committing);if(typing.value)typing.value.value="";}
function resetTyping(){clearTyping();typing.value?.blur();}
function directText(text:string,fromClipboard=false){
    if(focusPending||!canFocusTyping.value||!text||fromClipboard&&!canClipboard.value)return;
    if(text.length>3000){clipboardStatus.value="一次最多输入 3000 个字符";keyboard.value=true;return;}
    input({type:"text",text,editTarget:task.value!.editTarget,...(fromClipboard?{clipboard:true}:{})},false);
}
function keydown(e:KeyboardEvent){
    if(!canType.value||e.isComposing||composingFor||e.key==="Process"||e.key==="Escape"||e.keyCode===229)return;
    const proxy=e.currentTarget===typing.value,modifier=e.ctrlKey||e.metaKey||e.altKey;
    if(proxy){lastCommit="";if((e.key.length===1&&(!modifier||e.getModifierState("AltGraph")))||e.key==="Dead"||(e.ctrlKey||e.metaKey)&&/^[cvx]$/i.test(e.key))return;}
    if(["Control","Shift","Meta","Alt","AltGraph","Unidentified"].includes(e.key))return;
    if(modifier&&/^[lohusr]$/i.test(e.key))return;
    const mods=[...(e.ctrlKey?["Control"]:[]),...(e.metaKey?["Meta"]:[]),...(e.altKey?["Alt"]:[]),...(e.shiftKey?["Shift"]:[])];
    const keys=[...mods,e.key].join("+");
    if(keys.length>32||/F12|Control\+Shift\+[IJC]|Meta\+Alt\+[IJC]|Alt\+F4|Control\+[LOUS]|Meta\+[LOUS]/i.test(keys))return;
    e.preventDefault();if(focusPending||proxy&&!canFocusTyping.value)return;
    if(!proxy&&e.key.length===1&&!modifier){if(canFocusTyping.value){typing.value?.focus({preventScroll:true});directText(e.key);}else input({type:"text",text:e.key},false);return;}
    // Focus may move; hold typing until the remote focus is known again.
    if(e.key==="Tab"||e.key==="Enter")focusPending=true;
    input({type:"key",key:keys,...(proxy?{editTarget:task.value!.editTarget}:{})},false,e.key==="Tab"||e.key==="Enter");
}
function directBeforeInput(e:InputEvent){
    if(e.isComposing||composingFor)return;
    const key=e.inputType==="deleteContentBackward"?"Backspace":e.inputType==="deleteContentForward"?"Delete":["insertLineBreak","insertParagraph"].includes(e.inputType)?"Enter":"";
    if(key){e.preventDefault();if(!focusPending&&canFocusTyping.value)input({type:"key",key,editTarget:task.value!.editTarget},false,key==="Enter");}
}
function directInput(e:InputEvent){
    const el=e.currentTarget as HTMLInputElement;if(e.isComposing||composingFor)return;
    const value=el.value;el.value="";if(e.inputType==="insertCompositionText"||e.inputType==="insertFromComposition"||lastCommit&&value===lastCommit){lastCommit="";return;}
    directText(value,e.inputType==="insertFromPaste"||e.inputType==="insertFromDrop");
}
function compositionStart(){composingFor=canFocusTyping.value&&!focusPending?task.value!.editTarget??null:null;}
function compositionEnd(e:CompositionEvent){
    const target=composingFor;clearTyping();if(!e.data)return;
    // Engines can deliver a trailing input event immediately after compositionend.
    lastCommit=e.data;committing=setTimeout(()=>{lastCommit="";},0);
    if(!target||target!==task.value?.editTarget)return;
    directText(e.data);
}
function directPaste(e:ClipboardEvent){directText(e.clipboardData?.getData("text/plain")??"",true);}
function toggleKeyboard(){
    if(!canType.value)return;keyboard.value=!keyboard.value;clipboardStatus.value="";resetTyping();
    // An explicit gesture also works on platforms that disallow opening the IME after the remote click response.
    if(keyboard.value&&canFocusTyping.value)typing.value?.focus({preventScroll:true});
}
// The explicit paste button uses the host clipboard on mobile and desktop;
// the typing proxy also accepts the normal system paste event.
async function clipboard(action:"copy"|"paste",event?:MouseEvent){
    const t=task.value,expected=lease.value;if(!t||action==="paste"&&!t.editTarget||!canClipboard.value||!keyboard.value||clipboardBusy.value||!current())return;
    const usable=()=>current()&&canClipboard.value&&keyboard.value&&(action!=="paste"||task.value?.editTarget===t.editTarget)&&lease.value===expected&&task.value?.generation===t.generation&&task.value.tabId===t.tabId&&task.value.viewport.epoch===t.viewport.epoch;
    clipboardBusy.value=true;clipboardStatus.value="";let empty=false;
    try{
        if(action==="paste"){
            if(!event)return;
            const text=await ctx.ui.readClipboard(event);if(!usable())return;
            if(!text){clipboardStatus.value="剪贴板没有文本";return;}
            if(text.length>3000){clipboardStatus.value="一次最多粘贴 3000 个字符";return;}
            input({type:"text",text,clipboard:true,editTarget:t.editTarget},false);return;
        }
        const selection=(async()=>{await inputChain;if(!usable())throw new Error();const r=await post<{text:string}>(ctx,taskPath(t.id,"/copy-selection"),{...body(t),viewportEpoch:t.viewport.epoch});if(!usable())throw new Error();if(!r.text){empty=true;throw new Error();}return r.text;})();
        if(typeof ClipboardItem!=="undefined"&&typeof navigator.clipboard?.write==="function"){
            try{
                const blob=selection.then(text=>new Blob([text],{type:"text/plain"}));void blob.catch(()=>{});
                await Promise.all([navigator.clipboard.write([new ClipboardItem({"text/plain":blob})]),selection]);
                if(usable())clipboardStatus.value="已复制到剪贴板";return;
            }catch{}
        }
        if(!await ctx.ui.writeClipboard(await selection))throw new Error("clipboard unavailable");
        if(usable())clipboardStatus.value="已复制到剪贴板";
    }catch{if(usable())clipboardStatus.value=empty?"请先选择网页中的可见文字":action==="paste"?"无法读取剪贴板，请在网页输入焦点使用系统粘贴":"无法复制，请检查剪贴板权限或安全连接";}finally{clipboardBusy.value=false;}
}

async function navigate(action:"navigate"|"tab",data:Record<string,unknown>){const t=task.value;if(!t||!controlled.value||busy.value)return;focusSequence++;focusPending=false;resetTyping();busy.value=true;frame.value=undefined;try{const r=await post<{task:Task}>(ctx,taskPath(t.id,"/"+action),{...body(t),...data});if(current()&&r.task)task.value=r.task;await refresh();}catch(err){clearHeld(t.id);failure.value=controlFailure(err);invalidateLease();await refresh();}finally{busy.value=false;}}
</script>
<template>
<div class="browser-viewer" :class="{'on-start':startPage}" data-testid="browser-viewer">
  <header class="browser-viewer-header">
    <button class="viewer-close" type="button" aria-label="关闭浏览器查看" title="关闭浏览器查看" @click="ctx.ui.closeSelf?.()">×</button>
    <div class="heading"><h2>{{verification?'人机验证':'你的浏览器'}}</h2><p role="status" data-testid="browser-viewer-status">{{viewerStatus}}</p></div>
    <button class="viewer-stop" type="button" :disabled="!online||!!error||!task?.canControl||!alive(task)||busy" @click="control('stop')">停止</button>
  </header>
  <div class="tab-row">
    <div class="tab-strip" aria-label="浏览器标签页">
      <div v-for="t in task?.tabs??[]" :key="t.id" class="tab" :class="{'current-tab':t.id===task?.tabId}">
        <button class="tab-label" type="button" :aria-current="t.id===task?.tabId?'page':undefined" :disabled="!controlled||busy" @click="navigate('tab',{action:'select',tabId:t.id})">{{t.startPage?'起始页':t.title||t.url||'标签页'}}</button>
        <button class="tab-close" type="button" aria-label="关闭标签页" :disabled="!controlled||busy" @click="navigate('tab',{action:'close',tabId:t.id})">×</button>
      </div>
    </div>
    <button class="chrome-icon" type="button" :disabled="!controlled||busy" aria-label="新建标签页" @click="navigate('tab',{action:'new'})">＋</button>
  </div>
  <div class="nav-row">
    <button class="chrome-icon" type="button" :disabled="!controlled||busy" aria-label="后退" title="后退" @click="navigate('navigate',{action:'back'})">←</button>
    <button class="chrome-icon" type="button" :disabled="!controlled||busy" aria-label="前进" title="前进" @click="navigate('navigate',{action:'forward'})">→</button>
    <button class="chrome-icon" type="button" :disabled="!controlled||busy" aria-label="刷新" title="刷新" @click="navigate('navigate',{action:'reload'})">↻</button>
    <form class="address" @submit.prevent="navigate('navigate',{action:'goto',url:address.trim()})">
      <input v-model="address" data-browser-address="1" aria-label="地址" :disabled="!controlled||busy" inputmode="url" enterkeyhint="go" placeholder="输入网页地址" autocomplete="off" spellcheck="false" />
      <button class="chrome-icon go" :disabled="!controlled||busy||!address.trim()">前往</button>
    </form>
  </div>
  <div v-if="failure||error" class="notices">
    <p role="alert">{{failure||error}}</p>
  </div>
  <div ref="surface" :tabindex="startPage?-1:0" class="surface" :class="{'interactive':controlled&&!startPage}" @pointerdown.capture="pointerDown" @pointermove.capture="pointerMove" @pointerup.capture="pointerUp" @pointercancel.capture="pointerCancel" @touchstart.capture="touchStart" @touchmove.capture="touchMove" @touchend.capture="touchEnd" @touchcancel.capture="touchCancel" @wheel.capture.stop="wheel" @contextmenu.prevent @keydown="keydown" :data-input-ready="controlled&&aligned&&!startPage?'true':'false'" aria-label="实际网页画面">
    <BrowserFrame :task="task" :interval="controlled?84:650" :reset-key="lease" dark @frame="frame=$event" @invalid="frame=undefined" @stale="refresh" />
    <BrowserStartPage v-if="startPage" :profile-name="task?.profileName" />
  </div>
  <footer class="viewer-footer">
    <input v-if="canType&&!startPage" ref="typing" class="typing-proxy" :type="props.loginRequestId||task?.credentialFocus ? 'password' : 'text'" tabindex="-1" aria-label="网页直输" autocomplete="off" autocapitalize="off" spellcheck="false" @keydown="keydown" @beforeinput="directBeforeInput" @input="directInput" @compositionstart="compositionStart" @compositionend="compositionEnd" @paste.prevent="directPaste" @drop.prevent @blur="clearTyping" />
    <p v-if="keyboard&&clipboardStatus" class="clipboard-status" role="status">{{clipboardStatus}}</p>
    <div class="controls">
      <button v-if="!controlled" class="takeover" type="button" :disabled="busy||!online||!task?.canControl||!alive(task)" @click="control('takeover')">{{verification?'接管并手动验证':'获取控制权'}}</button>
      <button v-else class="takeover release" type="button" :disabled="busy" @click="control('release',!!props.loginRequestId)">{{props.loginRequestId?(verification?'完成验证并交还':'完成登录并交还'):'交还控制权'}}</button>
      <div v-if="canType" class="tools" aria-label="输入工具">
        <button class="tool" type="button" aria-label="键盘" title="键盘" :aria-expanded="keyboard" @click="toggleKeyboard">
          <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2" y="5" width="20" height="14" rx="3"/><path d="M6 9h1m4 0h1m4 0h1M6 12h1m4 0h1m4 0h1M7 15h10"/></svg>
        </button>
        <template v-if="keyboard&&!props.loginRequestId">
          <button class="tool" type="button" aria-label="复制选中文字" title="复制选中文字" :disabled="!canClipboard||clipboardBusy" @click="clipboard('copy')">
            <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="8" width="13" height="13" rx="3"/><path d="M8 8V6a3 3 0 0 1 3-3h7a3 3 0 0 1 3 3v7a3 3 0 0 1-3 3h-2"/></svg>
          </button>
          <button class="tool" type="button" aria-label="粘贴" title="粘贴" :disabled="!canClipboard||!canFocusTyping||clipboardBusy" @click="clipboard('paste',$event)">
            <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="4" width="14" height="17" rx="3"/><path d="M9 4V3h6v4H9zM9 12h6m-6 4h6"/></svg>
          </button>
        </template>
      </div>
    </div>
  </footer>
</div>
</template>
<style scoped>
.browser-viewer{display:flex;flex-direction:column;width:100%;height:100%;min-height:0;min-width:0;overflow:hidden;background:#101114;color:#f9fafc}
.browser-viewer button{cursor:pointer;font:inherit;white-space:nowrap}
.browser-viewer button:disabled{cursor:default}
.browser-viewer :focus-visible{outline:2px solid #568ed1;outline-offset:-2px}
.browser-viewer-header{display:grid;grid-template-columns:3.6rem minmax(0,1fr) 3.6rem;align-items:center;gap:.4rem;padding:.7rem clamp(.75rem,2vw,1.2rem);flex:none;background:#121316}
.heading{text-align:center;min-width:0}.heading h2{font-size:1.1rem;font-weight:700;line-height:1.25;margin:0}.heading p{color:#b3b6bf;font-size:.83rem;line-height:1.25;margin:.28rem 0 0}
.viewer-close,.viewer-stop{height:2.35rem;border:0;color:inherit}.viewer-close{width:2.35rem;border-radius:50%;background:#28292d;font-size:1.55rem!important;line-height:1}.viewer-stop{border-radius:999px;background:transparent;color:#c8cbd2;font-size:.8rem!important}.viewer-stop:disabled{opacity:.4}
.tab-row,.nav-row{display:flex;align-items:center;flex:none;gap:.18rem;padding-inline:.4rem;color:#243344}
.tab-row{background:#d8e5f7;align-items:flex-end;min-height:2.2rem;padding-top:.2rem}
.tab-strip{display:flex;overflow-x:auto;min-width:0;scrollbar-width:thin;gap:.14rem;align-items:flex-end}
.tab{display:flex;flex-direction:row;flex-wrap:nowrap;align-items:center;align-self:flex-end;height:1.95rem;flex:0 0 auto;min-width:4.5rem;max-width:10rem;background:transparent;border-radius:.65rem .65rem 0 0;overflow:hidden}
.tab.current-tab{background:#fbfcfe}.tab-label,.tab-close{color:#243344!important;-webkit-text-fill-color:#243344}.tab-label{display:block;flex:0 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:2.5rem;max-width:7.5rem;padding:0 .65rem;border:0;background:transparent;height:1.95rem;text-align:left;font-size:.82rem!important}.tab-label:disabled,.tab-close:disabled{opacity:.55}
.tab-close,.chrome-icon{flex:0 0 auto;background:transparent;border:0;min-width:1.95rem;height:1.95rem;border-radius:.48rem}.tab-close{flex:0 0 1.55rem;width:1.55rem;min-width:1.55rem}.tab-close:disabled,.chrome-icon:disabled{opacity:.43}
.nav-row{background:#fbfcfe;border-bottom:1px solid #e2e7e6;min-height:2.6rem}
.address{display:flex;align-items:center;flex:1;gap:.15rem;min-width:0}
.address input{flex:1;min-width:0;height:1.95rem;border:0;border-radius:999px;padding:0 .75rem;background:#e9eff5;color:#25384e;font-size:.85rem}
.address input::placeholder{color:#5a6a7c}.address .go{padding-inline:.45rem;font-size:.8rem!important}
.notices{flex:0 0 auto;max-height:25%;overflow:auto;padding:.35rem .7rem;color:#ffe3a6;background:#28231b;font-size:.78rem}.notices p{margin:.15rem 0}
.surface{position:relative;min-height:0;flex:1;overflow:hidden;container-type:size}.surface.interactive{touch-action:none;user-select:none}
.viewer-footer{position:relative;flex:none;display:grid;gap:.35rem;padding:.6rem clamp(.65rem,5vw,2rem) max(.65rem,env(safe-area-inset-bottom));background:#101114}
.on-start .viewer-footer{background:#f8f9f2;color:#28384a}
.controls{display:flex;align-items:center;gap:.55rem;width:min(100%,38rem);margin-inline:auto;min-width:0}
.takeover{flex:1;min-width:0;min-height:3rem;padding:.42rem .72rem;border:1px solid #c6c9cd;border-radius:999px;background:#fcfcfd;color:#161922;box-shadow:0 .2rem .75rem #0001;font-weight:700!important}
.takeover.release{border-color:#4e5158;background:#3b3e44;color:#fff}.on-start .takeover.release,.on-start .tools{background:#565c5a;border-color:#565c5a}
.takeover:disabled{opacity:.55}
.tools{display:flex;flex:none;align-items:center;border-radius:999px;background:#30333b;color:#fff;padding:0 .16rem}
.tool{display:grid;place-items:center;min-width:2.55rem;height:2.6rem;padding:0 .42rem;color:inherit;border:0;background:transparent;border-radius:999px}.tool:disabled{opacity:.45}
.tool svg{width:1.25rem;height:1.25rem;fill:none;stroke:currentColor;stroke-width:1.9;stroke-linecap:round;stroke-linejoin:round}
/* Focusable for the platform IME, never a second visible field. */
.typing-proxy{position:absolute;inset:auto auto 0 50%;width:1px;height:1px;margin:0;padding:0;border:0;opacity:0;font-size:16px;pointer-events:none}
.clipboard-status{margin:0 auto;font-size:.75rem}.browser-viewer button:not(:disabled):hover{filter:brightness(.92)}
@media (max-width:640px){.browser-viewer-header{padding:.58rem .7rem}.tab{max-width:8rem}.viewer-footer{padding-inline:max(.7rem,env(safe-area-inset-left)) max(.7rem,env(safe-area-inset-right));}.address input{font-size:1rem}}
@media (max-height:500px){.browser-viewer-header{padding-block:.35rem}.viewer-footer{padding-block:.28rem max(.3rem,env(safe-area-inset-bottom));}.takeover{min-height:2.35rem}.tool{height:2.2rem}}
@media (orientation:landscape) and (max-height:500px){.on-start .viewer-footer{background:#101114;color:#fff}.surface :deep(.start-page){width:min(100%,160cqh);margin-inline:auto}}
</style>
