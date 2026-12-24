/**
 * async-media-task 共享基座单测：
 * - createMediaStopRoutes HTTP 路由工厂（audio-gen / video-gen 共用停止端点）；
 * - transitionToDeliver / runDeliverPhase 首次投递哨兵（lastAttemptAt: 0）防停机 ≥ 2 分钟跳过首投。
 */
import { describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import {
    createAsyncMediaTaskSupport,
    MEDIA_DELIVER_WINDOW_MS,
    type MediaDeliverCheckpoint,
} from "@/shared/async-media-task.js";
import { createMediaStopRoutes } from "@/shared/media-stop-routes.js";

describe("createMediaStopRoutes", () => {
    it("成功停止返回 200 + 指定列表键；找不到返回 404；异常返回 500", async () => {
        const stop = vi.fn(async (_sid: string, taskId: string) => {
            if (taskId === "ok-1") {
                return { ok: true as const, musics: [{ taskId: "ok-1", status: "aborted" as const }] };
            }
            if (taskId === "boom") {
                throw new Error("internal failure");
            }
            return { ok: false as const, message: "not found" };
        });

        const app = createMediaStopRoutes({ segment: "music", listKey: "musics", stop });

        const okRes = await app.request("/sessions/s1/music/ok-1/stop", { method: "POST" });
        expect(okRes.status).toBe(200);
        expect(await okRes.json()).toEqual({
            ok: true,
            payload: { ok: true, musics: [{ taskId: "ok-1", status: "aborted" }] },
        });
        expect(stop).toHaveBeenCalledWith("s1", "ok-1");

        const missingRes = await app.request("/sessions/s1/music/missing/stop", { method: "POST" });
        expect(missingRes.status).toBe(404);
        expect(await missingRes.json()).toEqual({ ok: false, error: "not found" });

        const errRes = await app.request("/sessions/s1/music/boom/stop", { method: "POST" });
        expect(errRes.status).toBe(500);
        expect(await errRes.json()).toEqual({ ok: false, error: "internal failure" });
    });
});

describe("createAsyncMediaTaskSupport deliver 首次投递锚点", () => {
    const support = createAsyncMediaTaskSupport({
        extensionId: "test-media",
        label: "测试媒体",
        taskKind: "seed.test.media-gen",
        stateEvent: "ext.test_state",
        reportEvent: "ext.test_report",
        reportKind: "test-media:report",
        requestIdPrefix: "test-report",
        listKey: "items",
        toStatus: () => undefined,
    });

    const sampleInput = {
        provider: "demo",
        taskId: "t-1",
        sessionId: "",
        caption: "demo caption",
    };

    const initial:MediaDeliverCheckpoint<unknown>={phase:"deliver",report:"fixture media report",reportData:{ok:true},
        status:"completed",requestId:"test-report:demo:t-1",attempt:0,lastAttemptAt:0};
    function mockRuntime(options:{available?:boolean;receipt?:any;existing?:any;entryKind?:string;entryData?:unknown;admitFailure?:boolean}={}){
        const commits:any[]=[];
        let now=1_000_000;
        const admit=vi.fn(async(_tx:unknown,_draft:unknown)=>{if(options.admitFailure)throw Error("synthetic admission failure")}),submit=vi.fn(async()=>({wait:async()=>options.receipt}));
        const readSignal=vi.fn(async()=>options.receipt?{kind:"value",value:options.receipt}:undefined);
        const runtime={
            conversationId:1,taskId:99,now:()=>now,signal:new AbortController().signal,
            commit:vi.fn(async(fn:any)=>{
                const next=await fn({submissionByRequest:async()=>options.existing,scanTasks:async()=>({items:[]}),
                    entry:async()=>({kind:options.entryKind??"test-media:report",conversationId:1,data:options.entryData??initial.reportData})});
                if(next!==undefined)commits.push(next);
            }),
            conversation:vi.fn(async()=>options.available===false?undefined:{admit,submit}),readSignal,
        };
        return {runtime,commits,admit,submit,readSignal,advance:(ms:number)=>{now+=ms}};
    }
    const settled=(checkpoint:MediaDeliverCheckpoint<unknown>,extra:object={})=>({
        type:"input",conversationId:1,id:11,requestId:checkpoint.requestId,status:"done",entry:12,answer:13,
        notify:{taskId:99,key:`media-report-settled:${checkpoint.attempt}`},...extra,
    });
    async function run(f:ReturnType<typeof mockRuntime>,checkpoint=initial){
        await support.runDeliverPhase({input:sampleInput,abortRequested:false,state:{checkpoint}},f.runtime as any,BACKGROUND_CONTEXT);
    }

    it("atomically admits the report and waits for exact native settlement after long downtime", async()=>{
        const f=mockRuntime();
        await support.transitionToDeliver(f.runtime as any,BACKGROUND_CONTEXT,sampleInput,1_000_000,initial.report,"completed",initial.reportData);
        expect(f.commits[0].checkpoint.lastAttemptAt).toBe(0);
        f.advance(5*60_000);f.commits.length=0;
        await run(f);
        expect(f.admit).toHaveBeenCalledTimes(1);
        expect(f.submit).not.toHaveBeenCalled();
        expect(f.admit.mock.calls[0]?.[1]).toMatchObject({type:"input",requestId:initial.requestId,
            entry:{kind:"test-media:report",data:{ok:true}},notify:{taskId:99,key:"media-report-settled:0"}});
        const waiting=f.commits[0];
        expect(waiting).toMatchObject({status:"sleeping",checkpoint:{...initial,awaitingSettlement:true,lastAttemptAt:1_300_000}});
        expect(waiting.until).toBeUndefined();
        expect(waiting.signals).toHaveLength(1);
        const resumed=mockRuntime({receipt:settled(waiting.checkpoint)});
        await run(resumed,waiting.checkpoint);
        expect(resumed.admit).not.toHaveBeenCalled();
        expect(resumed.readSignal).toHaveBeenCalledTimes(1);
        expect(resumed.commits.at(-1)).toEqual({status:"terminal",outcome:{status:"completed",result:{disposition:"completed",delivery:{
            status:"delivered",requestId:initial.requestId,conversationId:1,submissionId:11,entryId:12,answerStatus:"done",answerEntryId:13,
        }}}});
    });

    it("only native withdrawal before placement permits the next request; placed-aborted reports never repeat",async()=>{
        const waiting={...initial,awaitingSettlement:true as const};
        const withdrawal=mockRuntime({receipt:settled(waiting,{status:"unanswered",reason:"aborted",entry:undefined,answer:undefined})});
        await run(withdrawal,waiting);
        expect(withdrawal.commits[0]).toMatchObject({status:"running",checkpoint:{requestId:initial.requestId+":re1",attempt:1}});
        expect(withdrawal.commits[0].checkpoint.awaitingSettlement).toBeUndefined();
        expect(withdrawal.admit).not.toHaveBeenCalled();
        const placed=mockRuntime({receipt:settled(waiting,{status:"unanswered",reason:"aborted",answer:undefined})});
        await run(placed,waiting);
        expect(placed.commits.at(-1).outcome.result.delivery).toMatchObject({status:"delivered",entryId:12,answerStatus:"unanswered"});
        expect(placed.admit).not.toHaveBeenCalled();
    });

    it("missing, unrelated or wrong-kind native receipts remain unverified and cannot trigger duplicate delivery",async()=>{
        const waiting={...initial,awaitingSettlement:true as const};
        for(const f of [mockRuntime(),mockRuntime({receipt:settled(waiting,{requestId:"wrong"})}),
            mockRuntime({receipt:settled(waiting,{notify:{taskId:100,key:"media-report-settled:0"}})}),
            mockRuntime({receipt:settled(waiting),entryKind:"pi.user"}),mockRuntime({receipt:settled(waiting),entryData:{ok:false}})]){
            await run(f,waiting);
            expect(f.commits.at(-1).outcome.result).toEqual({disposition:"completed",delivery:{status:"unverified",reason:"receipt-unverified",requestId:initial.requestId}});
            expect(f.admit).not.toHaveBeenCalled();expect(f.submit).not.toHaveBeenCalled();
        }
    });

    it("an admitted legacy queued request waits on the exact existing handle; no second admission",async()=>{
        const f=mockRuntime({existing:{type:"input",conversationId:1,id:11,requestId:initial.requestId,status:"queued"},
            receipt:settled(initial,{notify:undefined})});
        await run(f);
        expect(f.submit).toHaveBeenCalledTimes(1);expect(f.admit).not.toHaveBeenCalled();
        expect(f.commits.at(-1).outcome.result.delivery.status).toBe("delivered");
    });

    it("unavailable conversation anchors the bounded first-attempt window and terminal generation remains distinct",async()=>{
        const f=mockRuntime({available:false});
        await run(f);
        expect(f.commits[0]).toMatchObject({status:"sleeping",checkpoint:{lastAttemptAt:1_000_000}});
        const cp=f.commits[0].checkpoint;f.advance(MEDIA_DELIVER_WINDOW_MS+1000);
        await run(f,cp);
        expect(f.commits.at(-1).outcome.result).toEqual({disposition:"completed",delivery:{status:"undelivered",reason:"delivery-window-expired",requestId:initial.requestId}});
        expect(f.admit).not.toHaveBeenCalled();
    });

    it("failed native admission preserves completed generation without regenerating or guessing a new request",async()=>{
        const f=mockRuntime({admitFailure:true});
        await run(f);
        expect(f.admit).toHaveBeenCalledTimes(1);
        expect(f.submit).not.toHaveBeenCalled();
        expect(f.commits.at(-1).outcome.result).toEqual({disposition:"completed",delivery:{status:"unverified",reason:"receipt-unverified",requestId:initial.requestId}});
    });

    it("definitive withdrawal exhaustion retains the generated result without new admission",async()=>{
        const waiting={...initial,attempt:15,requestId:initial.requestId+":re15",awaitingSettlement:true as const};
        const f=mockRuntime({receipt:settled(waiting,{status:"unanswered",reason:"aborted",entry:undefined,answer:undefined})});
        await run(f,waiting);
        expect(f.commits.at(-1).outcome.result).toEqual({disposition:"completed",delivery:{status:"undelivered",reason:"attempts-exhausted",requestId:waiting.requestId}});
        expect(f.admit).not.toHaveBeenCalled();
    });
});
