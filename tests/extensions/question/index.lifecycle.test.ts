import { describe, expect, it } from "vitest";
import { activate } from "@/extensions/question/index.js";
import { panelFixture } from "../../helpers/interaction-fixture.js";

const setup=()=>panelFixture("question","ask_question",activate);
const args={question:"Choose",options:[{label:"A",value:"a"},{label:"B",description:"Description"}],allowCustom:false};
describe("question message-block lifecycle",()=>{
    it("appends typed panel, normalizes omitted option value and waits only on a displayed question",async()=>{
        const f=setup(),res=await f.call(args);
        expect(res.control).toEqual({terminate:true});expect(f.activation.contributions?.displayableKinds).toEqual(["question:panel"]);
        expect(f.entries).toMatchObject([{kind:"question:panel",data:{sessionId:"agent-7",question:"Choose",options:[{label:"A",value:"a"},{label:"B",value:"B",description:"Description"}]}}]);
    });
    it("uses one authenticated, bound submission and ignores repeats",async()=>{
        const f=setup();await f.call(args);const id=f.entries[0].data.id;
        expect((await f.req(id,{value:"a"},false)).status).toBe(403);
        expect((await f.req(id,{value:"a"},true,"other-7")).status).toBe(410);
        expect((await f.req(id,{customAnswer:"forbidden"})).status).toBe(400);
        expect((await f.req(id,{value:"not-offered"})).status).toBe(400);
        expect((await f.req(id,{value:"a"})).status).toBe(200);
        expect((await f.req(id,{value:"a"})).status).toBe(200);
        expect(f.steer).toHaveBeenCalledTimes(1);expect(f.steer).toHaveBeenCalledWith("agent-7",`Question answered: ${JSON.stringify({panelId:id,question:"Choose",answer:"A",value:"a"})}`,{requestId:`question:${id}`});
        expect((await (await f.req(id)).json()).payload).toEqual({state:"submitted",answer:"A"});
    });
    it("permits multiple cards but rejects stale branches, disabled extensions and deleted sessions",async()=>{
        const f=setup();await f.call(args);const first=f.entries[0].data.id;
        await f.call(args);const second=f.entries[1].data.id;
        expect(await f.pending()).toEqual([second,first]);
        f.changeBranch();expect((await f.req(second,{value:"a"})).status).toBe(410);
        f.deleteSession();
        expect((await f.req(second,{value:"a"})).status).toBe(410);
        await f.call(args);const third=f.entries[2].data.id;
        f.disable();expect((await f.req(third,{value:"a"})).status).toBe(410);expect(f.steer).not.toHaveBeenCalled();
    });
    it("replays a placed request id and returns the current state without a second delivery",async()=>{
        const f=setup();await f.call(args);const id=f.entries[0].data.id;
        f.steer.mockRejectedValueOnce(Error("failure"));
        expect((await f.req(id,{value:"a"})).status).toBe(500);
        expect((await f.req(id,{value:"a"})).status).toBe(200);
        // 原生按 requestId 幂等：已投递后重放不同答案不产生第二次投递，返回当前状态。
        expect((await f.req(id,{value:"B"})).status).toBe(200);
        expect(f.steer).toHaveBeenCalledTimes(2);
        expect((await (await f.req(id,{value:"B"})).json()).payload).toEqual({state:"submitted",answer:"A"});
    });
    it("retries an aborted placement by request id and ignores a different answer once placed",async()=>{
        const f=setup();await f.call(args);const id=f.entries[0].data.id;
        f.queue(true);await f.req(id,{value:"a"});
        const first=[...f.receipts.values()][0]!;first.status="unanswered";f.queue(false);
        expect((await f.req(id,{value:"a"})).status).toBe(200);
        const retryId=`question:${id}:retry:${first.id}`;
        expect(f.steer.mock.calls[1]?.[2]).toEqual({requestId:retryId});
        // 原生按 requestId 幂等：重试链投递后重放不同答案不产生第二次投递，返回当前状态。
        expect((await f.req(id,{value:"B"})).status).toBe(200);
        expect(f.steer).toHaveBeenCalledTimes(2);
        expect((await (await f.req(id,{value:"B"})).json()).payload).toEqual({state:"submitted",answer:"A"});
    });
    it("keeps interrupted cards available after reactivation, including older pages, and rejects reset",async()=>{
        const f=setup();await f.call(args);const id=f.entries[0].data.id;
        for(let n=0;n<130;n++)f.entries.push({kind:"pi.user",data:{}});
        f.entries.push({kind:"seed.message",data:{role:"user",hostMedia:{body:"image"}}},{kind:"subagents:report",data:{}});
        const reloaded=f.instance();
        expect(await reloaded.pending()).toEqual([id]);
        expect((await reloaded.req(id,{value:"a"})).status).toBe(200);
        expect(f.guardedSteer.mock.calls[0][2].replyTo).toMatchObject({entryId:"1",quote:"Choose"});
        expect((await f.instance().status(id)).state).toBe("submitted");
        f.entries.push({kind:"pi.reset",data:{}});
        expect((await f.req(id,{value:"a"})).status).toBe(410);
        expect(await f.pending()).toEqual([]);
    });
    it("admits intervening messages but rechecks reset and branch under admission",async()=>{
        const f=setup();await f.call(args);const id=f.entries[0].data.id;
        f.beforeAdmission(()=>f.entries.push({kind:"seed.message",data:{role:"user",hostMedia:{body:"image"}}}));
        expect((await f.req(id,{value:"a"})).status).toBe(200);
        await f.call(args);const next=f.entries.at(-1)!.data.id;
        f.beforeAdmission(()=>f.entries.push({kind:"pi.reset",data:{}}));
        expect((await f.req(next,{value:"a"})).status).toBe(410);
        f.entries.pop();f.beforeAdmission(f.changeBranch);
        expect((await f.req(next,{value:"a"})).status).toBe(410);
        expect(f.guardedSteer).toHaveBeenCalledTimes(3);expect(f.steer).toHaveBeenCalledTimes(1);
    });
    it("closes or revokes only the specified pending panel without steering",async()=>{
        const f=setup();await f.call(args);await f.call(args);
        const [a,b]=f.entries.map(e=>e.data.id);
        expect((await f.req(a,{action:"close"})).status).toBe(200);
        expect(await f.pending()).toEqual([b]);
        expect((await f.call({revokePanelId:b})).details).toMatchObject({revoked:true});
        expect((await f.instance().status(a)).state).toBe("closed");
        expect((await f.instance().status(b)).state).toBe("revoked");
        expect((await f.req(b,{value:"a"})).status).toBe(410);
        expect(f.steer).not.toHaveBeenCalled();
    });
    it("does not lose a card when an accepted steer is aborted before placement",async()=>{
        const f=setup();await f.call(args);const id=f.entries[0].data.id;
        f.queue(true);await f.req(id,{value:"a"});
        expect((await f.status(id)).state).toBe("queued");expect(await f.pending()).toEqual([]);
        const receipt=[...f.receipts.values()][0];receipt.status="unanswered";
        f.queue(false);expect(await f.pending()).toEqual([id]);
        const reload=f.instance();await reload.req(id,{value:"a"});
        expect((await reload.status(id)).state).toBe("submitted");
        expect(f.receipts.size).toBe(2);
    });
    it("does not admit concurrent submissions",async()=>{
        const f=setup();await f.call(args);const id=f.entries[0].data.id;
        const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
        f.steer.mockImplementationOnce(async()=>{entered.resolve();await release.promise;});
        const first=f.req(id,{value:"a"});await entered.promise;
        expect((await f.req(id,{value:"a"})).status).toBe(409);
        release.resolve();expect((await first).status).toBe(200);expect(f.steer).toHaveBeenCalledTimes(1);
    });
    it("broadcasts released submission state after a failed admission",async()=>{
        const f=setup();await f.call(args);const id=f.entries[0].data.id;
        const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
        f.steer.mockImplementationOnce(async()=>{entered.resolve();await release.promise;throw Error("admission failed");});
        const first=f.req(id,{value:"a"});await entered.promise;
        expect((await f.status(id)).state).toBe("submitting");
        let observed: Promise<any> | undefined;
        f.broadcast.mockImplementation(()=>{observed=f.status(id);});
        release.resolve();expect((await first).status).toBe(500);
        expect(f.broadcast).toHaveBeenCalledTimes(1);
        expect(await observed).toEqual({state:"pending"});
    });
    it("allows custom answer when no effective choice exists",async()=>{
        const f=setup();await f.call({question:"Free text",allowCustom:false});
        expect(f.entries[0].data.allowCustom).toBe(true);
        expect((await f.req(f.entries[0].data.id,{customAnswer:" Hello "})).status).toBe(200);
        expect(f.steer).toHaveBeenCalledWith("agent-7",`Question answered: ${JSON.stringify({panelId:f.entries[0].data.id,question:"Free text",answer:"Hello"})}`,expect.anything());
    });
    it("refuses to submit on a host without quoted-reply support instead of losing the receipt",async()=>{
        const f=setup();await f.call(args);const id=f.entries[0].data.id;
        f.legacyHost();
        expect(await f.status(id)).toMatchObject({state:"pending"});
        expect((await f.req(id,{value:"a"})).status).toBe(501);
        expect(f.steer).not.toHaveBeenCalled();
        expect((await f.req(id,{action:"close"})).status).toBe(501);
    });
    it("does not terminate the run on invalid input, missing view or append failure",async()=>{
        const f=setup();expect((await f.call({question:""})).control).toBeUndefined();
        expect((await f.call(args,true)).control).toBeUndefined();expect(f.entries).toEqual([]);
        f.hideView();expect((await f.call(args)).control).toBeUndefined();
    });
    it("refuses a new card on a host without quoted-reply support but keeps reading and revoking existing cards",async()=>{
        const f=setup();await f.call(args);const id=f.entries[0].data.id;
        f.legacyHost();
        const res=await f.call(args);
        expect(res.control).toBeUndefined();expect(res.details).toMatchObject({queued:false});
        expect(f.entries).toHaveLength(1);
        expect((await f.status(id)).state).toBe("pending");
        expect((await f.req(id,{value:"a"})).status).toBe(501);
        expect((await f.call({revokePanelId:id})).details).toMatchObject({revoked:true});
    });
    it("does not expose questionnaire answers/grade on a question card",async()=>{
        const f=setup();await f.call(args);const id=f.entries[0].data.id;
        await f.req(id,{value:"a"});
        expect((await (await f.req(id)).json()).payload).toEqual({state:"submitted",answer:"A"});
    });
});