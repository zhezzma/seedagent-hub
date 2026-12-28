import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { defineTask, type Cursor, type TaskRecord } from "@earendil-works/pi-durable";
import { decodeSessionId } from "@seedagent/sdk";
import { hasFeedInput } from "./types.js";
import type { FeedService } from "./service.js";
const KIND="seed.feed.wake";
const BUSY_RETRY=60_000;
type Input={sessionId:string;scheduleId:string};
type State={phase:"wait"};
type Result={disposition:"finished"};
export function createWakeTask(service:FeedService){
    return defineTask<Input,State,Result>({
        name:KIND,version:1,initial:()=>({phase:"wait"}),
        abort:async(_task,runtime,ctx)=>{await runtime.commit(()=>({status:"terminal",outcome:{status:"aborted"}}),ctx);},
        phases:{
            wait:async(task,runtime,ctx)=>{
                const sleep=(until:number)=>runtime.commit(()=>({status:"sleeping",until,checkpoint:{phase:"wait"}}),ctx);
                const terminate=()=>runtime.commit(()=>({status:"terminal",outcome:task.abortRequested?{status:"aborted"}:{status:"completed",result:{disposition:"finished"}}}),ctx);
                const valid=()=>{const s=service.store.state();return s.enabled&&hasFeedInput(s)&&s.nextRunAt!==null&&s.clockSessionId===task.input.sessionId&&s.scheduleId===task.input.scheduleId&&decodeSessionId(s.clockSessionId)?.conversationId===runtime.conversationId;};
                if(task.abortRequested||runtime.signal.aborted||!valid()){await terminate();return;}
                const s=service.store.state(),now=runtime.now();
                if(s.nextRunAt===null){await terminate();return;}
                if(s.nextRunAt>now){await sleep(s.nextRunAt);return;}
                try{await service.scheduled(task.input.sessionId,task.input.scheduleId,now);}
                catch(err){service.ctx.log.warn("[feed] wake failed: "+(err instanceof Error?err.message:"unknown"));}
                if(runtime.signal.aborted||!valid()){await terminate();return;}
                const next=service.store.state().nextRunAt,after=runtime.now();
                if(next===null){await terminate();return;}
                await sleep(next>after?next:after+BUSY_RETRY);
            },
        },
    });
}
export function installReconciliation(service:FeedService,task:ReturnType<typeof createWakeTask>){
    let chain:Promise<unknown>=Promise.resolve();
    service.setReconcile((explicit,cancelAll=false)=>{
        const job=chain.catch(()=>undefined).then(async()=>{
            const s=service.store.state(),sessionId=explicit??s.clockSessionId;
            if(!sessionId)return;
            const rec=await service.sessions.withSessionDocs(sessionId,async(harness,conversationId)=>{
                const conv=await harness.conversation(conversationId,BACKGROUND_CONTEXT);
                if(!conv)return;
                const obsolete=await conv.commit(async tx=>{
                    const records:TaskRecord<JsonValue,JsonValue,JsonValue>[]=[];
                    for(const status of ["pending","running","sleeping"] as const){
                        let cursor:Cursor|undefined;
                        do{const page=await tx.scanTasks({conversationId,kind:KIND,status},100,cursor);records.push(...page.items);cursor=page.next;}while(cursor);
                    }
                    const latest=service.store.state(),wanted=!cancelAll&&latest.enabled&&hasFeedInput(latest)&&latest.nextRunAt!==null&&latest.clockSessionId===sessionId;
                    const stale:typeof records=[];let kept=false;
                    for(const record of records){
                        const input=record.input as Input|null;
                        if(!wanted||record.abortRequested||kept||input?.sessionId!==sessionId||input?.scheduleId!==latest.scheduleId)stale.push(record);
                        else kept=true;
                    }
                    if(wanted&&!kept)await tx.createTask(task,{sessionId,scheduleId:latest.scheduleId},{ownership:{kind:"conversation"},background:true});
                    return stale.map(r=>r.id);
                },BACKGROUND_CONTEXT);
                harness.resume();return {harness,obsolete};
            });
            if(rec)for(const id of rec.obsolete)await rec.harness.abortTask(id,BACKGROUND_CONTEXT);
        });
        chain=job.catch(()=>undefined);return job;
    });
}
