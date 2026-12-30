import { mkdtempSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe,it,expect } from "vitest";
import { DEFAULT_RESEARCH_PROMPT, FeedStore } from "../../../src/extensions/feed/store.js";
describe("Feed durable recovery state",()=>{
  it("retains exact claim and staged record after reopen; explicit cleanup retirement persists but ordinary binding changes do not delete sessions",()=>{
    const dir=mkdtempSync(join(tmpdir(),"feed-test-")),file=join(dir,"feed.sqlite");
    let s=new FeedStore(file);
    try{
        s.saveSettings({sources:[],interests:"topic",agentId:"main",researchPrompt:DEFAULT_RESEARCH_PROMPT,enabled:true,times:["08:00"],timeZone:"Asia/Shanghai",maxPosts:8,researchTimeoutMinutes:5,focusExcludedAgents:[]},5);
        s.bind("main-1","b1","main");
        const state=s.state();
        const claim=s.claim({id:"feed:test",expectedVersion:state.version,sessionId:"main-1",agentId:"main",trigger:"scheduled",now:5,originalRunAt:5,nextRunAt:8});
        s.markRunning(claim.id);s.stage(claim.id,{coverage:"complete",candidates:[],rejected:0});
        expect(s.admitToolCall(claim.id,"web_search","task-1",1)).toBe(true);
        s.close();s=new FeedStore(file);
        expect(s.admitToolCall(claim.id,"web_search","task-1",1)).toBe(true);expect(s.admitToolCall(claim.id,"web_search","task-2",1)).toBe(false);
        expect(s.active()?.status).toBe("running");expect(s.state().nextRunAt).toBe(8);expect(s.staged(claim.id)?.coverage).toBe("complete");
        expect(s.publish(claim.id,6)?.status).toBe("no-results");
        s.bind("main-2","b2","main",["main-1"]);s.close();s=new FeedStore(file);
        expect(s.ownedSessions()).toContainEqual({id:"main-1",agentId:"main",bindingId:"b1",retired:true,cleanupPending:true});
        expect(s.state().sessionId).toBe("main-2");expect(s.state().nextRunAt).toBe(8);
        s.clearCleanupPending("main-1");
        s.saveSettings({sources:[],interests:"topic",agentId:"other",researchPrompt:DEFAULT_RESEARCH_PROMPT,enabled:false,times:["08:00"],timeZone:"Asia/Shanghai",maxPosts:8,researchTimeoutMinutes:5,focusExcludedAgents:[]},null);
        expect(s.ownedSessions().find(x=>x.id==="main-2")?.cleanupPending).toBe(false);
    }finally{s.close();rmSync(dir,{recursive:true,force:true});}
  });
});
