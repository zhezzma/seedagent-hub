import { describe, expect, it } from "vitest";
import { activate } from "@/extensions/questionnaire/index.js";
import { panelFixture } from "../../helpers/interaction-fixture.js";

const setup=()=>panelFixture("questionnaire","show_questionnaire",activate);
const questions=[
    {id:"q1",type:"single",text:"Single",options:[{label:"A",value:"a"}]},
    {id:"q2",type:"multi",text:"Multi",options:[{label:"A",value:"a"},{label:"B"}]},
    {id:"q3",type:"judge",text:"Judge",options:[{label:"Yes",value:"yes"}]},
    {id:"q4",type:"fill",text:"Fill"},
    {id:"q5",type:"essay",text:"Essay"},
];
const fresh={title:"Quiz",questions,submitted:false};
const answers={q1:["a"],q2:["a","B"],q3:["yes"],q4:"fill",q5:"essay"};
const graded={title:"Quiz",questions:questions.map(q=>({...q,result:"Correct"})),summaryText:"All correct",submitted:true};
describe("questionnaire message-block lifecycle",()=>{
    it("appends typed questions and supports every input type with omitted option value",async()=>{
        const f=setup(),res=await f.call(fresh);
        expect(res.control).toEqual({terminate:true});expect(f.activation.contributions?.displayableKinds).toEqual(["questionnaire:panel"]);
        expect(f.entries).toMatchObject([{kind:"questionnaire:panel",data:{title:"Quiz",sessionId:"agent-7",questions:[questions[0],{...questions[1],options:[{label:"A",value:"a"},{label:"B",value:"B"}]},...questions.slice(2)]}}]);
    });
    it("validates owner, effective authorization, answer options and replay before steering",async()=>{
        const f=setup();await f.call(fresh);const id=f.entries[0].data.id;
        expect((await f.req(id,{answers},false)).status).toBe(403);
        expect((await f.req(id,{answers},true,"other-7")).status).toBe(410);
        expect((await f.req(id,{answers:{...answers,q1:["a","b"]}})).status).toBe(400);
        expect((await f.req(id,{answers:{...answers,q2:["unknown"]}})).status).toBe(400);
        expect((await f.req(id,{answers})).status).toBe(200);
        expect((await f.req(id,{answers})).status).toBe(200);
        expect(f.steer).toHaveBeenCalledTimes(1);
        expect(f.steer).toHaveBeenCalledWith("agent-7",expect.stringContaining(`"panelId":"${id}","title":"Quiz"`),{requestId:`questionnaire:${id}`});
    });
    it("grades one original panel in place and reads completed status after new activation from history",async()=>{
        const f=setup();await f.call(fresh);const id=f.entries[0].data.id;
        await f.req(id,{answers});const res=await f.call({...graded,panelId:id});
        expect(res.control).toBeUndefined();expect(res.details).toMatchObject({graded:true});
        expect(f.entries.filter(e=>e.kind==="questionnaire:panel")).toHaveLength(1);
        expect(f.entries.filter(e=>e.kind==="questionnaire:graded")[0].data.id).toBe(id);
        const reloaded=f.instance(),status=(await (await reloaded.req(id)).json()).payload;
        expect(status).toMatchObject({state:"graded",answers,grade:{summaryText:"All correct"}});
        expect((await reloaded.req(id,{answers})).status).toBe(200);expect(f.steer).toHaveBeenCalledTimes(1);
    });
    it("refuses grade before submission or on stale branches or deleted cards",async()=>{
        const f=setup();await f.call(fresh);const old=f.entries[0].data.id;
        expect((await f.call({...graded,panelId:old})).details).toMatchObject({graded:false});
        await f.call(fresh);const id=f.entries[1].data.id;
        expect(await f.pending()).toEqual([id,old]);
        f.changeBranch();expect((await f.req(id,{answers})).status).toBe(410);
        f.deleteSession();
        expect((await f.req(id,{answers})).status).toBe(410);
        await f.call(fresh);const third=f.entries[2].data.id;f.disable();expect((await f.req(third,{answers})).status).toBe(410);
        expect(f.steer).not.toHaveBeenCalled();
    });
    it("keeps interrupted cards available after reactivation, including older pages, and rejects reset",async()=>{
        const f=setup();await f.call(fresh);const id=f.entries[0].data.id;
        for(let n=0;n<130;n++)f.entries.push({kind:"pi.user",data:{}});
        f.entries.push({kind:"seed.message",data:{role:"user",hostMedia:{body:"image"}}},{kind:"subagents:report",data:{}});
        const reloaded=f.instance();
        expect(await reloaded.pending()).toEqual([id]);
        expect((await reloaded.req(id,{answers})).status).toBe(200);
        expect(f.guardedSteer.mock.calls[0][2].replyTo).toMatchObject({entryId:"1",quote:"Quiz"});
        expect((await f.instance().status(id)).state).toBe("submitted");
        f.entries.push({kind:"pi.reset",data:{}});
        expect((await f.req(id,{answers})).status).toBe(410);
        expect(await f.pending()).toEqual([]);
    });
    it("admits intervening messages but rechecks reset and branch under admission",async()=>{
        const f=setup();await f.call(fresh);const id=f.entries[0].data.id;
        f.beforeAdmission(()=>f.entries.push({kind:"seed.message",data:{role:"user",hostMedia:{body:"image"}}}));
        expect((await f.req(id,{answers})).status).toBe(200);
        await f.call(fresh);const next=f.entries.at(-1)!.data.id;
        f.beforeAdmission(()=>f.entries.push({kind:"pi.reset",data:{}}));
        expect((await f.req(next,{answers})).status).toBe(410);
        f.entries.pop();f.beforeAdmission(f.changeBranch);
        expect((await f.req(next,{answers})).status).toBe(410);
        expect(f.guardedSteer).toHaveBeenCalledTimes(3);expect(f.steer).toHaveBeenCalledTimes(1);
    });
    it("closes or revokes only the specified pending panel without steering",async()=>{
        const f=setup();await f.call(fresh);await f.call(fresh);
        const [a,b]=f.entries.map(e=>e.data.id);
        expect((await f.req(a,{action:"close"})).status).toBe(200);
        expect(await f.pending()).toEqual([b]);
        expect((await f.call({revokePanelId:b})).details).toMatchObject({revoked:true});
        expect((await f.instance().status(a)).state).toBe("closed");
        expect((await f.instance().status(b)).state).toBe("revoked");
        expect((await f.req(b,{answers})).status).toBe(410);
        expect(f.steer).not.toHaveBeenCalled();
    });
    it("does not lose a card when an accepted steer is aborted before placement",async()=>{
        const f=setup();await f.call(fresh);const id=f.entries[0].data.id;
        f.queue(true);await f.req(id,{answers});
        expect((await f.status(id)).state).toBe("queued");expect(await f.pending()).toEqual([]);
        const receipt=[...f.receipts.values()][0];receipt.status="unanswered";
        f.queue(false);expect(await f.pending()).toEqual([id]);
        const reload=f.instance();await reload.req(id,{answers});
        expect((await reload.status(id)).state).toBe("submitted");
        expect(f.receipts.size).toBe(2);
    });
    it("retains legacy receipts and grades but never reopens unverifiable pre-upgrade panels",async()=>{
        const f=setup();
        const legacy = { ...fresh, id:"legacy", sessionId:"agent-7" };
        f.entries.push({kind:"questionnaire:panel",data:legacy});
        expect((await f.status(legacy.id)).state).toBe("unavailable");
        expect((await f.req(legacy.id,{answers})).status).toBe(410);
        f.entries.push({kind:"questionnaire:submitted",data:{id:legacy.id,answers}});
        expect(await f.status(legacy.id)).toMatchObject({state:"submitted",answers});
        f.entries.push({kind:"questionnaire:graded",data:{id:legacy.id,answers,grade:graded}});
        expect(await f.instance().status(legacy.id)).toMatchObject({state:"graded",answers,grade:graded});
        expect(await f.pending()).toEqual([]);
    });
    it("grades two identical questionnaires out of order by exact ID, never by latest",async()=>{
        const f=setup();await f.call(fresh);await f.call(fresh);
        const [a,b]=f.entries.map(e=>e.data.id);
        await f.req(b,{answers});await f.req(a,{answers:{...answers,q4:"older"}});
        const reload=f.instance();
        expect((await reload.call(graded)).details).toMatchObject({graded:false});
        expect((await reload.call({...graded,panelId:b,title:"wrong"})).details).toMatchObject({graded:false});
        expect((await reload.call({...graded,panelId:b})).details).toMatchObject({graded:true});
        expect(await reload.status(a)).toMatchObject({state:"submitted",answers:{q4:"older"}});
        expect(await reload.status(b)).toMatchObject({state:"graded",answers:{q4:"fill"}});
        expect((await reload.call({...graded,panelId:a})).details).toMatchObject({graded:true});
    });
    it("does not terminate when view or append unavailable, rejects malformed question IDs and duplicate IDs",async()=>{
        const f=setup();
        expect((await f.call({...fresh,questions:[questions[0],questions[0]]})).control).toBeUndefined();
        expect((await f.call({...fresh,questions:[{...questions[0],id:"__proto__"}]})).control).toBeUndefined();
        expect((await f.call(fresh,true)).control).toBeUndefined();
        f.hideView();expect((await f.call(fresh)).control).toBeUndefined();
    });
    it("does not admit concurrent submissions",async()=>{
        const f=setup();await f.call(fresh);const id=f.entries[0].data.id;
        const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
        f.steer.mockImplementationOnce(async()=>{entered.resolve();await release.promise;});
        const first=f.req(id,{answers});await entered.promise;
        expect((await f.req(id,{answers})).status).toBe(409);
        release.resolve();expect((await first).status).toBe(200);expect(f.steer).toHaveBeenCalledTimes(1);
    });
    it("replays a placed request id and returns the current state without a second delivery",async()=>{
        const f=setup();await f.call(fresh);const id=f.entries[0].data.id;
        f.steer.mockRejectedValueOnce(Error("failure"));
        expect((await f.req(id,{answers})).status).toBe(500);
        expect((await f.req(id,{answers})).status).toBe(200);
        // 原生按 requestId 幂等：已投递后重放不同答案不产生第二次投递，返回当前状态。
        expect((await f.req(id,{answers:{...answers,q4:"changed"}})).status).toBe(200);
        expect(f.steer).toHaveBeenCalledTimes(2);
        expect((await (await f.req(id,{answers:{...answers,q4:"changed"}})).json()).payload).toMatchObject({state:"submitted",answers});
    });
    it("refuses a new card on a host without quoted-reply support but keeps reading, grading and revoking existing cards",async()=>{
        const f=setup();await f.call(fresh);const submitted=f.entries[0].data.id;
        await f.req(submitted,{answers});
        await f.call(fresh);const pending=f.entries.filter(e=>e.kind==="questionnaire:panel")[1]!.data.id;
        f.legacyHost();
        const res=await f.call(fresh);
        expect(res.control).toBeUndefined();expect(res.details).toMatchObject({queued:false});
        expect(f.entries.filter(e=>e.kind==="questionnaire:panel")).toHaveLength(2);
        expect((await f.status(submitted)).state).toBe("submitted");
        expect((await f.call({...graded,panelId:submitted})).details).toMatchObject({graded:true});
        expect((await f.status(submitted)).state).toBe("graded");
        expect((await f.status(pending)).state).toBe("pending");
        expect((await f.req(pending,{answers})).status).toBe(501);
        expect((await f.call({revokePanelId:pending})).details).toMatchObject({revoked:true});
    });
    it("reads its own legacy submitted/graded entries through the extension hook and grades in place",async()=>{
        const f=setup();
        const legacy={...fresh,id:"legacy",sessionId:"agent-7"};
        f.entries.push({kind:"questionnaire:panel",data:legacy});
        f.entries.push({kind:"questionnaire:submitted",data:{id:"legacy",answers}});
        expect(await f.status("legacy")).toMatchObject({state:"submitted",answers});
        f.entries.push({kind:"questionnaire:graded",data:{id:"legacy",answers,grade:graded}});
        expect(await f.instance().status("legacy")).toMatchObject({state:"graded",answers,grade:graded});
        expect((await f.call({...graded,panelId:"legacy"})).details).toMatchObject({graded:true});
        expect(f.entries.filter(e=>e.kind==="questionnaire:graded").at(-1)?.data.id).toBe("legacy");
    });
});